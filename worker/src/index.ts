import { syncArchive } from './archive';
import { cleanupAuthLimits } from './auth/rateLimit';
import { ensureArchiveSchema } from './db/bootstrap';
import { payFlags } from './pay/flags';
import { enabledDepositChains, evmChainSpecs } from './pay/chain';
import { APPLY_PER_PASS, applyEvmDeposits, bscActiveAddresses, scanEvmBlocks } from './pay/evm/deposits';
import { createEvmRpc } from './pay/evm/rpc';
import { applyDeposits, scanAll, trongridFetcher } from './pay/monitor';
import { tronApiBase, usdtContracts } from './pay/tron/contracts';
import { applyEvmPayoutConfirmations } from './pay/evm/payouts';
import {
  applyEvmSweepConfirmations, evmSweepSignerClient, resumeEvmSweepIntents, runEvmSweep, SWEEP_CONFIRM,
} from './pay/evm/sweeps';
import { formatPayoutQueueReport, maxGasPriceWei, resumeEvmPayoutIntents, runEvmPayoutQueue } from './pay/evm/payoutSend';
import { ensurePaySchema } from './pay/schema';
import { pruneChainEvents } from './pay/cleanup';
import { reconcileDaily } from './pay/reconcile';
import { cleanupSessions } from './auth/sessions';
import type { Env } from './env';
import { floodCheck } from './http/floodGuard';
import { PING_BUDGET_MS, pingShifts, runPings, worldsForShift } from './ops/pings';
import { route } from './http/router';
import { staticResponse } from './http/static';
import { withBudget } from './ops/guard';
import { WorldLobby } from './lobby/WorldLobby';
import { World } from './world/World';

export { World, WorldLobby };
export type { Env };

// Набор заголовков один для API и статики — см. http/security.ts. Раньше он был
// продублирован здесь и в client/_headers, и однажды уже разъехался (HSTS жил
// только в _headers, а Pages этот маршрут не отдаёт).

// Список миров берём у лобби. Если лобби недоступно, падаем на зеркало world_seats в D1:
// cron не должен терять миры из-за одной ошибки.
async function worldIds(env: Env): Promise<string[]> {
  try {
    const seats = await env.LOBBY.get(env.LOBBY.idFromName('main')).seats();
    const ids = seats.map((w) => String(w.world_id)).filter(Boolean);
    if (ids.length) return ids;
  } catch (e) {
    console.error('lobby seats failed', e);
  }
  try {
    const rows = await env.DB.prepare('SELECT world_id FROM world_seats').all<{ world_id: string }>();
    return (rows.results ?? []).map((r) => String(r.world_id)).filter(Boolean);
  } catch (e) {
    console.error('world_seats fallback failed', e);
    return [];
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // Ливень-затвор раньше всего остального — до статики и до бюджета. Смысл в
    // том, чтобы мусор с одного адреса не стоил ни одной записи в D1: и кэш
    // страниц, и счётчик запросов стоят дешевле, чем выжженная база.
    const flooded = floodCheck(request, env, url.pathname);
    if (flooded) return Promise.resolve(flooded);
    if (request.method === 'GET' || request.method === 'HEAD') {
      const file = staticResponse(url.pathname, request.method);
      if (file) return Promise.resolve(file);
    }
    // Считаем бюджет и, если время плохое, отвечаем понятным 503 вместо того,
    // чтобы упереться в лимит Cloudflare и получить ошибку 1027.
    return withBudget(request, env, () => route(request, env));
  },
  // Часовой cron — страховка, если будильник мира не сработал. Сверка и рейсы живут в alarm мира.
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const startedAt = Date.now();
    const ids = await worldIds(env);
    // Обход по сменам и с дедлайном: раньше каждый мир будили подряд и без
    // ожидания — на полной деревне это значило либо съесть весь лимит запросов
    // Durable Objects (и оставить игроков без действий), либо увязнуть в одном
    // зависшем изоляте так, что до денег и архива cron уже не дошёл бы.
    const shifts = pingShifts(env.WORLD_PING_SHIFTS);
    const due = worldsForShift(ids, shifts, new Date(startedAt).getUTCHours());
    const pings = await runPings(
      due,
      (id) => env.WORLD.get(env.WORLD.idFromName(id)).poke(),
      { deadlineAt: startedAt + PING_BUDGET_MS },
    );
    if (pings.failed || pings.skipped) {
      console.log('world pings', { shifts, worlds: ids.length, due: due.length, ...pings });
    }
    // Архив: снимки миров в R2 (если бакет подключён) и историю сезонов в D1.
    // Таблицы создаём сами: деплой идёт из браузера, `wrangler d1 migrations`
    // оттуда не запустить. На мигрированной базе это no-op.
    await ensureArchiveSchema(env.DB);
    // Astra Pay: схему лечим только когда деньги включены. При выключенных флагах
    // cron не тратит CPU на 14 DDL-запросов и не трогает денежные таблицы.
    const pay = payFlags(env);
    if (pay.payments) await ensurePaySchema(env.DB);
    // Приём денег: смотрим блокчейн и превращаем найденное в баланс. Только при
    // включённом флаге и только подтверждённые переводы. Ошибка сети не валит cron.
    if (pay.deposits) {
      if (pay.chainConfigError) {
        // Unknown PAY_CHAIN / EVM list pauses new rails, not recovery of old TRON transfers.
        console.error('pay USDC deposits paused: invalid network configuration', { detail: pay.chainConfigDetail });
      } else {
        const depositConfig = enabledDepositChains(env);
        if (depositConfig.error || !depositConfig.chains.length) {
          console.error('pay USDC deposits paused: no scanned network', { error: depositConfig.error || 'no_network' });
        } else {
          // Each enabled EVM network uses its own exact USDC contract and cursor.
          for (const rail of evmChainSpecs(env, pay).filter((item) => depositConfig.chains.includes(item.chain))) {
            if (!rail.ready.deposits || !rail.contract || rail.asset !== 'USDC') {
              console.error('pay USDC deposits paused', { chain: rail.chain, asset: rail.asset, reason: rail.ready.reason });
              continue;
            }
            try {
              const addresses = await bscActiveAddresses(env.DB, undefined, rail.chain);
              const scanned = await scanEvmBlocks(env.DB, {
                rpc: createEvmRpc({ url: rail.apiBase, fetchImpl: fetch }),
                contract: rail.contract,
                chain: rail.chain,
                confirmations: rail.confirmations,
                addresses,
              }, Date.now());
              const applied = await applyEvmDeposits(
                env.DB, rail.contract, Date.now(), APPLY_PER_PASS, rail.chain, pay.network,
              );
              if (scanned.stored || scanned.error || applied.credited || applied.orphan) {
                console.log('pay monitor evm', { chain: rail.chain, asset: rail.asset }, scanned, applied);
              }
            } catch (e) {
              console.error('pay monitor evm failed', rail.chain, e);
            }
          }
        }
      }

    }

    // Backward compatibility: keep scanning every previously issued TRON
    // address for late USDT transfers. This runs while the payment ledger is
    // available even if new deposits are paused, and never issues TRON addresses.
    if (pay.payments) {
      try {
        const legacyScanned = await scanAll(env.DB, {
          fetchJson: trongridFetcher(env.TRONGRID_API_KEY),
          contracts: usdtContracts(env, pay.network),
          apiBase: tronApiBase(pay.network),
        }, Date.now(), 20);
        const legacyApplied = await applyDeposits(env.DB, Date.now(), 100, { network: pay.network });
        if (legacyScanned.stored || legacyScanned.errors.length || legacyApplied.credited) {
          console.log('pay monitor legacy tron', legacyScanned, legacyApplied);
        }
      } catch (e) {
        console.error('pay legacy TRON monitor failed', e);
      }
    }

    // Подтверждение и восстановление уже начатых EVM-выплат идёт даже при
    // PAYOUTS_ENABLED=off: стоп закрывает НОВЫЕ отправки, но не отменяет
    // транзакцию, которая уже могла попасть в мемпул. Recovery повторяет только
    // raw bytes, сохранённые до первого RPC-вызова; новой выплаты не создаёт.
    // По каждой сети отдельно: Polygon через BNB-RPC означал бы вечный pending.
    for (const rail of evmChainSpecs(env, pay)) {
      if (!rail.ready.payouts || !rail.contract || !rail.apiBase) continue;
      try {
        const rpc = createEvmRpc({ url: rail.apiBase, fetchImpl: fetch });
        const now = Date.now();
        const res = await applyEvmPayoutConfirmations(env.DB, rpc, rail.confirmations, now, rail.chain);
        if (res.checked) console.log('pay payouts confirm', { chain: rail.chain, ...res });
        const resumed = await resumeEvmPayoutIntents(env.DB, rpc, rail.chain, now);
        if (resumed.checked || resumed.expired) console.log('pay payouts recovery', { chain: rail.chain, ...resumed });
      } catch (e) {
        console.error('pay payouts confirm failed', rail.chain, e);
      }
    }

    // Автомат выплат: отправить очередь `reserved`, а не ждать руки оператора.
    // Включается ДВУМЯ флагами: `PAYOUTS_ENABLED` (выплаты разрешены) и
    // `PAY_AUTORUN` (разрешено уходить самим). Без второго cron видит очередь и
    // молчит — «включил выплаты, и деньги пошли без человека» не должно
    // следовать из одной строчки в конфиге.
    if (pay.payouts && pay.autorun) {
      try {
        const report = await runEvmPayoutQueue(env, { flags: pay });
        if (report.attempted || report.stopped) console.log('pay payouts autorun', report, formatPayoutQueueReport(report));
      } catch (e) {
        console.error('pay payouts autorun failed', e);
      }
    }

    // Подтверждение и восстановление EVM-сборов тоже продолжается при
    // SWEEP_ENABLED=off: стоп запрещает новые сборы, но уже подписанный raw tx
    // мог попасть в мемпул. Recovery повторяет только те же сохранённые bytes.
    // Сам запуск нового сбора ниже остаётся закрыт флагами.
    for (const rail of evmChainSpecs(env, pay)) {
      if (!rail.contract || !rail.apiBase) continue;
      try {
        const rpc = createEvmRpc({ url: rail.apiBase, fetchImpl: fetch });
        const now = Date.now();
        const res = await applyEvmSweepConfirmations(env.DB, rpc, rail.confirmations, now, rail.chain);
        if (res.checked) console.log('pay sweeps confirm', { chain: rail.chain, ...res });
        const resumed = await resumeEvmSweepIntents(env.DB, rpc, rail.chain, now);
        if (resumed.checked || resumed.expired) console.log('pay sweeps recovery', { chain: rail.chain, ...resumed });
      } catch (e) {
        console.error('pay sweeps confirm failed', rail.chain, e);
      }
    }

    if (pay.sweep) {
      // Раз в сутки (ночной cron) — и сам сбор, если включён `PAY_AUTORUN`.
      // Ключ идемпотентности привязан к UTC-дню, поэтому повторный проход в тот
      // же день ничего не увели дважды; адрес без нативки на газ пропускается и
      // попадает в отчёт (`no_gas`), а не валит весь обход.
      const destination = String(env.PAY_HOT_ADDRESS ?? '').trim();
      if (pay.autorun && controller.cron === '0 3 * * *' && destination) {
        for (const rail of evmChainSpecs(env, pay)) {
          if (!rail.contract || !rail.apiBase || !rail.chainId) continue;
          try {
            const result = await runEvmSweep({
              db: env.DB,
              rpc: createEvmRpc({ url: rail.apiBase, fetchImpl: fetch }),
              signer: evmSweepSignerClient(env),
              chain: rail.chain,
              chainId: rail.chainId,
              contract: rail.contract,
              network: pay.network,
              destination,
              actor: 'cron',
              idemKey: `auto:${new Date(Date.now()).toISOString().slice(0, 10)}`,
              dryRun: false,
              confirm: SWEEP_CONFIRM,
              maxGasPriceWei: maxGasPriceWei(rail.chain, env.PAY_MAX_GAS_PRICE_WEI),
              now: Date.now(),
            });
            console.log('pay sweep autorun', { chain: rail.chain, total: result.total, rows: result.rows.length, skipped: result.skipped.length });
          } catch (e) {
            console.error('pay sweep autorun failed', rail.chain, e);
          }
        }
      }
    }

    // Сверка — не реже раза в сутки, но без сравнения с текстом расписания:
    // периодичность держит отметка в самой базе (reconcileDaily). Расхождение
    // само поднимает стоп-флаг выплат: лучше остановиться и разобраться, чем
    // продолжать платить по битым данным.
    if (pay.payments) {
      try {
        const report = await reconcileDaily(env.DB, Date.now());
        if (report && !report.ok) console.error('pay reconcile mismatch', report);
      } catch (e) {
        console.error('pay reconcile failed', e);
      }
      // Ротация сырых событий сети: без неё платёжный журнал съедает лимит D1,
      // и обнаруживается это в момент, когда приходят настоящие деньги.
      try {
        const pruned = await pruneChainEvents(env.DB, Date.now());
        if (pruned.deleted) console.log('pay chain events pruned', pruned);
      } catch (e) {
        console.error('pay prune failed', e);
      }
    }
    try {
      const archived = await syncArchive(env, ids);
      if (archived.archived || archived.failed) console.log('archive', archived);
    } catch (e) {
      console.error('archive failed', e);
    }
    // Гигиена D1: истёкшие refresh-сессии и старые счётчики частоты.
    const now = Date.now();
    try {
      await cleanupSessions(env.DB, now);
    } catch (e) {
      console.error('session cleanup failed', e);
    }
    await cleanupAuthLimits(env.DB, now);
  },
};
