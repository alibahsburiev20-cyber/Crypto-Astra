// Бюджет запросов и режимы бережливости.
//
// Зачем: на бесплатном плане Cloudflare даёт 100 000 запросов в сутки на весь
// аккаунт (и столько же запросов Durable Objects). Когда лимит кончается,
// Cloudflare не берёт денег — он просто отвечает ошибкой 1027, и сайт «лежит»
// до полуночи UTC. Хуже всего, что это происходит без предупреждения.
//
// Поэтому считаем свои лимиты сами и заранее уходим в деградацию.
//
// Считаем ДВА числа, потому что у Cloudflare два разных счётчика:
//
//   * `requests` — HTTP-запросы к Worker'у. Пачка из десяти действий — это ОДИН
//     запрос, и сеть считает его именно так;
//   * `work` — игровые действия. Каждое из них стоит обращение к Durable Object
//     («миру» игрока), а у изолятов Durable Objects свой суточный лимит.
//
// Раньше действие и запрос измерялись одной линейкой, из-за чего `/batch` из
// десяти операций стоил одиннадцать единиц: и обход суточного лимита пачкой это
// не спасало, и деградация наступала раньше, чем кончался настоящий лимит сети.
//
//   full     < 60 %  — работаем как обычно;
//   thrifty  < 80 %  — тяжёлые витрины живут в кэше (заголовок X-Astra-Mode);
//   lite     < 95 %  — витрины и рынок отвечают 503 server_lite;
//   sleep   >= 95 %  — только деньги, вход и админка; остальное 503 server_sleep
//                      с Retry-After до полуночи UTC.
//
// Резерв в 5 % не тратится на игру специально: это вход в админку и денежные
// маршруты, чтобы владелец мог разобраться даже в самый плохой день.
//
// Счётчик приблизительный и сознательно дешёвый: в памяти изолята копится пачка,
// раз в 20 запросов (или 20 секунд) она сбрасывается одним UPDATE в D1. Считать
// каждым запросом отдельную строку нельзя: 100 000 записей в сутки — это ровно
// лимит D1, и счётчик съел бы его целиком.

export type OpsMode = 'full' | 'thrifty' | 'lite' | 'sleep';

/** Сколько запросов в сутки мы разрешаем себе по умолчанию (бесплатный план). */
export const DEFAULT_DAILY_REQUEST_BUDGET = 100_000;

/**
 * Суточный бюджет игровых действий (обращений к Durable Object). По умолчанию
 * равен бюджету запросов: на бесплатном плане оба лимита — 100 000 в сутки.
 */
export const DEFAULT_DAILY_WORK_BUDGET = 100_000;

/** Границы режимов, доля от суточного бюджета. */
export const MODE_THRESHOLDS = { thrifty: 0.6, lite: 0.8, sleep: 0.95 } as const;

/** Класс маршрута: от него зависит, что можно отключить. */
export type RouteClass = 'critical' | 'heavy' | 'normal';

/** Что никогда не отключаем: вход, деньги, здоровье, админка, статус. */
const CRITICAL_PREFIXES = ['/health', '/ops/', '/admin', '/auth', '/pay/'];
/** Что отключаем первым: витрины, которые можно посмотреть позже. */
const HEAVY_PREFIXES = ['/market', '/guild', '/season', '/social', '/ledger', '/pool.json', '/minigame'];

export function routeClass(pathname: string): RouteClass {
  const path = String(pathname ?? '/');
  if (CRITICAL_PREFIXES.some((p) => path === p || path.startsWith(p))) return 'critical';
  if (HEAVY_PREFIXES.some((p) => path === p || path.startsWith(p))) return 'heavy';
  return 'normal';
}

/** Бюджет из конфигурации; мусор — значение по умолчанию. */
export function dailyBudget(raw?: string | number | null): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_DAILY_REQUEST_BUDGET;
  return Math.floor(n);
}

/** Бюджет действий из конфигурации; мусор — значение по умолчанию. */
export function workBudget(raw?: string | number | null): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_DAILY_WORK_BUDGET;
  return Math.floor(n);
}

/**
 * Доля выбранного лимита, использованная на данный момент.
 *
 * Режим определяется по ХУДШЕЙ из двух долей: кончится ли лимит запросов или
 * лимит действий — в обоих случаях смысл один (дальше Cloudflare начнёт
 * отвечать ошибкой 1027), и игрок должен увидеть это заранее.
 */
export function loadRatio(used: number, limit: number): number {
  const safeLimit = limit > 0 ? limit : DEFAULT_DAILY_REQUEST_BUDGET;
  return Number.isFinite(used) && used > 0 ? used / safeLimit : 0;
}

/** Режим по обоим счётчикам. */
export function modeForLoad(
  used: number, limit: number, work: number, workLimit: number,
): OpsMode {
  const ratio = Math.max(loadRatio(used, limit), loadRatio(work, workLimit));
  if (ratio < MODE_THRESHOLDS.thrifty) return 'full';
  if (ratio < MODE_THRESHOLDS.lite) return 'thrifty';
  if (ratio < MODE_THRESHOLDS.sleep) return 'lite';
  return 'sleep';
}

export function modeForUsed(used: number, limit = DEFAULT_DAILY_REQUEST_BUDGET): OpsMode {
  if (!Number.isFinite(used) || used <= 0) return 'full';
  const safeLimit = limit > 0 ? limit : DEFAULT_DAILY_REQUEST_BUDGET;
  const ratio = used / safeLimit;
  if (ratio < MODE_THRESHOLDS.thrifty) return 'full';
  if (ratio < MODE_THRESHOLDS.lite) return 'thrifty';
  if (ratio < MODE_THRESHOLDS.sleep) return 'lite';
  return 'sleep';
}

/**
 * Отключается ли маршрут в этом режиме.
 *
 * `thrifty` не блокирует ничего: в нём только сокращается кэш и количество
 * пересчётов. Блокировки начинаются с `lite`.
 */
export function isBlocked(mode: OpsMode, klass: RouteClass): boolean {
  if (klass === 'critical') return false;
  if (mode === 'full' || mode === 'thrifty') return false;
  if (mode === 'lite') return klass === 'heavy';
  return true; // sleep: всё, кроме critical
}

/** Код ошибки для ответа — клиент показывает по нему понятный текст. */
export function blockedCode(mode: OpsMode): 'server_lite' | 'server_sleep' {
  return mode === 'sleep' ? 'server_sleep' : 'server_lite';
}

/** UTC-день: лимиты Cloudflare сбрасываются в 00:00 UTC, считаем так же. */
export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** Сколько секунд ждать до сброса лимита (не меньше одной). */
export function secondsUntilReset(now: number): number {
  const next = Date.UTC(
    new Date(now).getUTCFullYear(),
    new Date(now).getUTCMonth(),
    new Date(now).getUTCDate() + 1,
  );
  return Math.max(1, Math.ceil((next - now) / 1000));
}

// --- Учёт в D1 ---------------------------------------------------------------

let schemaReady = false;

export async function ensureOpsSchema(db: D1Database): Promise<void> {
  if (schemaReady) return;
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS ops_usage (
       day        TEXT PRIMARY KEY,
       requests   INTEGER NOT NULL DEFAULT 0,
       work       INTEGER NOT NULL DEFAULT 0,
       updated_at INTEGER NOT NULL
     )`,
  ).run();
  // База, созданная до колонки `work`, чинится здесь: без этого `UPDATE` ниже
  // падал бы на каждой пачке, а деградация — молча не наступала никогда.
  try {
    await db.prepare('ALTER TABLE ops_usage ADD COLUMN work INTEGER NOT NULL DEFAULT 0').run();
  } catch { /* колонка уже есть — норма */ }
  schemaReady = true;
}

export function resetOpsSchemaForTests(): void {
  schemaReady = false;
  counter = null;
}

async function readUsage(db: D1Database, day: string): Promise<{ requests: number; work: number }> {
  // `.first()` без имени колонки: с именем D1 вернул бы одно число, а нам нужны
  // оба счётчика из одной строки.
  const row = await db.prepare('SELECT requests, work FROM ops_usage WHERE day = ?')
    .bind(day).first<{ requests?: number; work?: number }>();
  return { requests: Number(row?.requests ?? 0), work: Number(row?.work ?? 0) };
}

async function addUsage(
  db: D1Database, day: string, requests: number, work: number, now: number,
): Promise<void> {
  if (requests <= 0 && work <= 0) return;
  await db.prepare(
    `INSERT INTO ops_usage (day, requests, work, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (day) DO UPDATE SET
       requests = requests + excluded.requests,
       work     = work + excluded.work,
       updated_at = excluded.updated_at`,
  ).bind(day, Math.max(0, requests), Math.max(0, work), now).run();
}

// --- Счётчик в памяти изолята ------------------------------------------------

interface Counter {
  day: string;
  flushed: number;
  pending: number;
  flushedWork: number;
  pendingWork: number;
  readAt: number;
  writeAt: number;
}

let counter: Counter | null = null;

/** Как часто перечитывать D1 (другой изолят мог успеть записать своё). */
const READ_TTL_MS = 15_000;
/** Сколько запросов копим перед сбросом в D1. */
const FLUSH_EVERY = 20;
/** И раз в столько миллисекунд — даже если запросов мало. */
const FLUSH_EVERY_MS = 20_000;

export interface BudgetState {
  mode: OpsMode;
  used: number;
  limit: number;
  remaining: number;
  /** Игровые действия за сутки и их лимит (см. `workBudget`). */
  work: number;
  workLimit: number;
  day: string;
}

/** Сколько единиц бюджета списать этим вызовом. */
export interface BudgetUnits {
  requests?: number;
  work?: number;
}

/**
 * Учесть один запрос и вернуть текущее состояние бюджета.
 *
 * Ошибка D1 не должна ломать запрос игрока: если счётчик недоступен, считаем,
 * что режим `full`, и продолжаем. Худший случай — мы не заметим лимит; лучший
 * (и частый) — сайт работает, когда база недоступна.
 */
export async function consumeRequest(
  db: D1Database,
  now: number,
  limit = DEFAULT_DAILY_REQUEST_BUDGET,
  workLimit = DEFAULT_DAILY_WORK_BUDGET,
  units: BudgetUnits = {},
): Promise<BudgetState> {
  const day = utcDay(now);
  const addRequests = Math.max(0, Number(units.requests ?? 1) || 0);
  const addWork = Math.max(0, Number(units.work ?? 1) || 0);
  try {
    await ensureOpsSchema(db);
    if (!counter || counter.day !== day) {
      const seen = await readUsage(db, day);
      counter = {
        day, flushed: seen.requests, pending: 0,
        flushedWork: seen.work, pendingWork: 0, readAt: now, writeAt: now,
      };
    } else if (now - counter.readAt > READ_TTL_MS) {
      const seen = await readUsage(db, day);
      // Помним только то, что уже лежало в базе: своё накопленное мы и так видим.
      counter.flushed = seen.requests;
      counter.flushedWork = seen.work;
      counter.readAt = now;
    }

    counter.pending += addRequests;
    counter.pendingWork += addWork;
    const used = counter.flushed + counter.pending;
    const work = counter.flushedWork + counter.pendingWork;

    if (counter.pending + counter.pendingWork >= FLUSH_EVERY || now - counter.writeAt >= FLUSH_EVERY_MS) {
      await flushUsage(db, now);
    }
    return {
      mode: modeForLoad(used, limit, work, workLimit),
      used, limit, remaining: Math.max(0, limit - used),
      work, workLimit, day,
    };
  } catch {
    return {
      mode: 'full', used: 0, limit, remaining: limit, work: 0, workLimit, day,
    };
  }
}

/** Сбросить накопленную пачку в D1. Не бросает: счётчик не важнее запроса. */
export async function flushUsage(db: D1Database, now: number): Promise<void> {
  if (!counter || (counter.pending <= 0 && counter.pendingWork <= 0)) return;
  const requests = counter.pending;
  const work = counter.pendingWork;
  try {
    await addUsage(db, counter.day, requests, work, now);
    counter.flushed += requests;
    counter.flushedWork += work;
    counter.pending = 0;
    counter.pendingWork = 0;
    counter.writeAt = now;
    counter.readAt = now;
  } catch {
    // Оставим в pending: попробуем в следующий раз. Переполнение памяти
    // исключено — значение ограничено размером пачки.
  }
}

/** Текущее состояние без учёта нового запроса (для `/ops/status`). */
export async function peekBudget(
  db: D1Database,
  now: number,
  limit = DEFAULT_DAILY_REQUEST_BUDGET,
  workLimit = DEFAULT_DAILY_WORK_BUDGET,
): Promise<BudgetState> {
  const day = utcDay(now);
  let used = counter && counter.day === day ? counter.flushed + counter.pending : 0;
  let work = counter && counter.day === day ? counter.flushedWork + counter.pendingWork : 0;
  try {
    await ensureOpsSchema(db);
    if (!counter || counter.day !== day) {
      const seen = await readUsage(db, day);
      used = seen.requests;
      work = seen.work;
    }
  } catch {
    used = counter && counter.day === day ? counter.flushed + counter.pending : 0;
    work = counter && counter.day === day ? counter.flushedWork + counter.pendingWork : 0;
  }
  return {
    mode: modeForLoad(used, limit, work, workLimit),
    used, limit, remaining: Math.max(0, limit - used), work, workLimit, day,
  };
}

export function resetCounterForTests(): void {
  counter = null;
}
