// Смены обхода миров в часовом cron.
//
// Зачем это существует. Каждый час воркер будит КАЖДЫЙ мир: `poke()` — это запрос
// к Durable Object, а их на бесплатном плане 100 000 в сутки на аккаунт. 4 200
// миров уже съедают весь лимит одними пингами, и на игровые действия (которых на
// одного игрока в сессии их два-три десятка) не остаётся ничего. То есть потолок
// по числу игроков определяли не лимиты сети, а наш собственный будильник.
//
// Что делаем. Миры делятся на `WORLD_PING_SHIFTS` смен по устойчивому хешу id; за
// один проход будим только ту смену, чей черёд по номеру часа в UTC. При 4 сменах
// каждый мир получает 6 пробуждений в сутки вместо 24 — ровно в 4 раза больше миров
// влезает в тот же лимит.
//
// Почему это безопасно. Смысл пинга — догнать СЛУЖЕБНЫЕ задачи: регенерацию
// топлива, сверку журнала, уборку ключей идемпотентности (см. `world/scheduler.ts`,
// `decideWakeAt`: у спящего мира будильник стоит только на критичные задачи).
// Ни одна из них не зависит от того, что она случится ровно в этот час:
//
//   * топливо считается «сколько тиков прошло с прошлого run_at» (`regenPlan`),
//     поэтому просроченная регенерация начисляет всё, что накопилось, одним разом;
//   * `ledger_verify` и `idem_cleanup` — внутренняя гигиена мира;
//   * всё, что игрок видит прямо сейчас (конец рейса, готовое крафтовое изделие),
//     в списке критичных задач и будит мир САМ, по будильнику, а не по cron.
//
// Плюс параллельность и дедлайн: раньше миры будили подряд, одним циклом, и один
// зависший изолят утаскивал за собой всё остальное расписание.

/** Сколько миров будим одновременно. Больше — риск упереться в очередь DO. */
export const PING_CONCURRENCY = 12;

/** Сколько ждём одного мира: зависший изолят не должен есть время всего обхода. */
export const PING_TIMEOUT_MS = 10_000;

/** Сколько всего времени cron отдаёт под обход миров. */
export const PING_BUDGET_MS = 60_000;

/**
 * Гонка с таймером. `AbortSignal.timeout` тут не подходит: у нас не fetch, а
 * вызов метода Durable Object, и отменить его нельзя — можно только перестать
 * ждать и пойти дальше.
 */
export function withTimeout<T>(ms: number, task: Promise<T>, onTimeout: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms);
  });
  return Promise.race([task, guard]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  }) as Promise<T>;
}

/** На сколько смен делить обход (1 = будить каждый час, как раньше). */
export const DEFAULT_PING_SHIFTS = 4;
export const MAX_PING_SHIFTS = 24;

export function pingShifts(raw?: string | number | null): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 1) return n === 1 ? 1 : DEFAULT_PING_SHIFTS;
  return Math.min(MAX_PING_SHIFTS, Math.floor(n));
}

/** Устойчивая смена мира. Тот же мир обязан попадать в одну и ту же смену. */
export function shiftOf(worldId: string, shifts: number): number {
  if (shifts <= 1) return 0;
  const id = String(worldId ?? '');
  let h = 2166136261;
  for (let i = 0; i < id.length; i += 1) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % shifts;
}

/**
 * Какие миры будить в этом проходе: у каждой смены свой час.
 *
 * `hour` — номер часа в UTC (0..23). При `shifts = 4` смена 0 просыпается в
 * 0, 4, 8 … часов, смена 1 — в 1, 5, 9 … и так далее.
 */
export function worldsForShift(ids: readonly string[], shifts: number, hour: number): string[] {
  if (shifts <= 1) return [...ids];
  const wanted = ((Math.floor(hour) % shifts) + shifts) % shifts;
  return ids.filter((id) => shiftOf(id, shifts) === wanted);
}

export interface PingRunResult {
  ok: number;
  failed: number;
  /** Сколько миров не успели получить пинг из-за дедлайна. */
  skipped: number;
}

/**
 * Будить пачками по `PING_CONCURRENCY` и остановиться по дедлайну.
 *
 * Ошибка одного мира не отменяет остальные: `poke` может не ответить на зависшем
 * изоляте, и это не повод терять всю остальную деревню.
 */
export async function runPings(
  ids: readonly string[],
  poke: (id: string) => Promise<unknown>,
  opts: {
    concurrency?: number;
    deadlineAt?: number;
    timeoutMs?: number;
    now?: () => number;
  } = {},
): Promise<PingRunResult> {
  const limit = Math.max(1, opts.concurrency ?? PING_CONCURRENCY);
  const timeoutMs = opts.timeoutMs ?? PING_TIMEOUT_MS;
  const deadlineAt = opts.deadlineAt ?? Number.POSITIVE_INFINITY;
  const now = opts.now ?? (() => Date.now());
  const out: PingRunResult = { ok: 0, failed: 0, skipped: 0 };
  let next = 0;

  const worker = async () => {
    for (;;) {
      if (now() >= deadlineAt) break;
      const i = next;
      next += 1;
      if (i >= ids.length) return;
      try {
        await withTimeout(timeoutMs, Promise.resolve(poke(ids[i])), () => new Error('ping_timeout'));
        out.ok += 1;
      } catch (e) {
        out.failed += 1;
        console.error('ping failed', ids[i], e);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, ids.length) }, () => worker()));
  out.skipped = Math.max(0, ids.length - out.ok - out.failed);
  return out;
}
