// Выплата в EVM — одна реализация на кнопку админа и на cron-автомат.
//
// Почему это вынесено из маршрута. До сих пор «отправить выплату» умел только
// HTTP-маршрут `/admin/pay/send`, и по одной заявке за нажатие. Это два
// отдельных дефекта, и оба про деньги:
//
//   * очередей на 20 заявок в час не существует: при 6 000 игроков в сутки
//     «нажать кнопку 300 раз» — это не процесс, а обещание, которое никто не
//     выполнит; заявки лежат в `reserved` с уже списанными деньгами;
//   * как только автомат появился бы «рядом», в репозитории стало бы два
//     порядка действий: gas → кошелёк → nonce → подпись → отправка. Разъехаться
//     они могут только одним образом — «в кнопке проверка есть, в cron забыли»,
//     и платит за это горячий кошелёк.
//
// Поэтому маршрут и cron вызывают ОДНУ функцию. Никаких решений о том, когда
// деньги начинают уходить сами, здесь нет: это флаги владельца
// (`PAYOUTS_ENABLED` + `PAY_AUTORUN`), и по умолчанию автомат выключен.

import { chainSpecFor, enabledChains } from '../chain';
import { payFlags, type PayFlags } from '../flags';
import type { PayChain } from '../units';
import { markBroadcast, PayoutError, type WithdrawalRow } from '../payouts';
import { DEFAULT_MAX_GAS_PRICE_WEI } from './broadcast';
import { evmHotWalletState, formatBnb, gasCostWei } from './balances';
import { BroadcastError, evmRpcFor, evmSignerClient, payoutGas, sendUsdtEvm } from './broadcast';
import type { ChainSpec } from '../chain';
import type { EvmRpc } from './rpc';
import type { EvmSignerClient } from './broadcast';
import type { Env } from '../../env';
import { releaseNonce, reserveNonce } from './payouts';

/**
 * Сколько заявок автомат отправляет за один проход.
 *
 * Не «сколько есть»: каждое отправление — это подпись в Signer и транзакция в
 * сеть, а `nonce` на горячем кошельке один на все. Упорядочиваем по `decided_at`
 * (старые первыми, чтобы очередь не могла вечно отодвигаться новыми) и
 * ограничиваем проход, чтобы cron не превратился в бесконечную отправку.
 */
export const PAYOUT_RUN_LIMIT = 5;

/**
 * Потолок ставки газа по умолчанию — на цепь, не один на всех.
 *
 * `20 gwei` было верно, пока сеть была одна. Polygon mainnet стоит 30–100 gwei,
 * и с общим лимитом в 20 каждая polygon-выплата падала бы `gas_too_high`: не
 * «дорого», а «мы сами себе отказали». Значение из `PAY_MAX_GAS_PRICE_WEI`,
 * если оно задано, по-прежнему перекрывает обе сети.
 */
export const DEFAULT_MAX_GAS_PRICE_WEI_BY_CHAIN: Record<'bsc' | 'polygon', bigint> = {
  bsc: DEFAULT_MAX_GAS_PRICE_WEI,
  polygon: 300_000_000_000n, // 300 gwei: запас на всплеск, не «платим сколько скажут»
};

export function maxGasPriceWei(chain: PayChain, raw?: string | null): bigint {
  const fallback = chain === 'polygon'
    ? DEFAULT_MAX_GAS_PRICE_WEI_BY_CHAIN.polygon
    : DEFAULT_MAX_GAS_PRICE_WEI_BY_CHAIN.bsc;
  const text = String(raw ?? '').trim();
  if (!/^\d{1,24}$/.test(text)) return fallback;
  const cap = BigInt(text);
  return cap > 0n ? cap : fallback;
}

export interface EvmPayoutInput {
  id: string;
  address: string;
  amountMicro: number;
  attempt: number;
}

export type EvmPayoutResult =
  | {
    ok: true;
    txid: string;
    nonce: number;
    maxCostWei: bigint;
    explorer: string;
    withdrawal: WithdrawalRow;
  }
  /** Нечем платить: заявка остаётся `reserved`, денег это не трогает. */
  | {
    ok: false;
    kind: 'blocked';
    code: string;
    http: 409;
    wallet: { address: string; usdt: string; shortfall: string; bnb: string; needBnb: string };
  }
  /** Ошибка сети, Signer'а или состояния заявки. */
  | { ok: false; kind: 'error'; code: string; http: 409 | 422 | 502 | 503; message: string };

/**
 * Отправить одну выплату. Порядок жёсткий и менять его нельзя:
 * газ → «есть чем платить» → замок на nonce → подпись → отправка → запись
 * квитанции. Разрыв между «подписали» и «отправили» — единственное место, где
 * деньги могут застрять, поэтому баланс проверяем ДО подписи, а замок
 * освобождаем только если в сеть ещё ничего не ушло.
 */
/**
 * Подставные узел и Signer — только для тестов. Боевой путь их не передаёт и
 * получает то, что настроено через `PAY_EVM_RPC_*` и привязку сервиса `SIGNER`.
 */
export interface PayoutDeps {
  rpc?: EvmRpc;
  signer?: EvmSignerClient;
}

export async function sendOneEvmPayout(
  env: Env,
  spec: ChainSpec,
  input: EvmPayoutInput,
  now = Date.now(),
  flags: PayFlags = payFlags(env),
  deps: PayoutDeps = {},
): Promise<EvmPayoutResult> {
  const owner = String(env.PAY_HOT_ADDRESS ?? '').trim();
  const cap = maxGasPriceWei(spec.chain, env.PAY_MAX_GAS_PRICE_WEI);
  // `normalizeAddress` бросает на чужом формате (TRON-адрес в `toChecksumAddress`
  // — это `bad_evm_address`, а не «заявка на другую сеть»), поэтому в `try`.
  // Иначе «игрок вписал base58 в polygon-заявку» даёт 500 вместо внятного 422.
  let recipient: string;
  try {
    recipient = spec.normalizeAddress(String(input.address ?? ''));
  } catch {
    recipient = '';
  }
  if (!recipient || !spec.isAddress(recipient)) {
    return await fail(env.DB, input, 'bad_destination_chain', 422, now);
  }
  // Ноду берём СПЕКУ заявки, а не активную цепь: `PAY_CHAIN` может смениться
  // между «игрок подал заявку на Polygon» и «автомат отправляет», и через
  // BNB-RPC мы искали бы квитанцию polygon-перевода.
  const rpc = deps.rpc ?? evmRpcFor(env, fetch, spec);
  const chainId = Number(spec.chainId ?? 0);
  if (!chainId) {
    return await fail(env.DB, input, 'chain_id_missing', 503, now);
  }

  let gas: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
  try {
    gas = await payoutGas(rpc, owner, cap);
  } catch (e) {
    return await noteAndReturn(env.DB, input, e, now);
  }

  // «Нечем платить» говорим сразу и ничего не подписываем.
  const need = gasCostWei(gas.maxFeePerGas);
  const wallet = await evmHotWalletState(rpc, spec.contract, owner, input.amountMicro, need, spec.chain);
  // Отдельно и ДО блокировки: «баланс не прочитан» — не «платить можно».
  // `evmHotWalletState` на отказе ноды возвращает `blocker: null`, и проверка
  // только `blocker` означала бы «подпишим и отправим, не зная, есть ли чем»:
  // ровно тот класс ошибки, где транзакция уходит с пустого адреса, а заявка
  // висит в `broadcasting`. 503 — потому что чинить надо ноду, а не кошелёк.
  if (wallet.error) {
    await logSendFailure(env.DB, input.id, `wallet_unreadable:${wallet.error}`, now);
    return { ok: false, kind: 'error', code: wallet.error, http: 503, message: `wallet_balance_unreadable:${wallet.error}` };
  }
  if (wallet.blocker) {
    await logSendFailure(env.DB, input.id, wallet.blocker, now);
    return {
      ok: false,
      kind: 'blocked',
      code: wallet.blocker,
      http: 409,
      wallet: {
        address: wallet.address, usdt: wallet.usdt, shortfall: wallet.shortfall,
        bnb: wallet.bnb, needBnb: formatBnb(need),
      },
    };
  }

  let reservation: { nonce: number; key: string } | null = null;
  let broadcastStarted = false;
  try {
    reservation = await reserveNonce(env.DB, rpc, chainId, owner, now);
    const sent = await sendUsdtEvm(rpc, deps.signer ?? evmSignerClient(env), {
      owner, recipient, amountMicro: input.amountMicro, contract: spec.contract,
      chainId, chain: spec.chain, nonce: reservation.nonce, maxGasPriceWei: cap,
    });
    broadcastStarted = true;
    const withdrawal = await markBroadcast(env.DB, input.id, { txid: sent.txid, attempt: input.attempt }, now);
    return {
      ok: true, txid: sent.txid, nonce: sent.nonce, maxCostWei: sent.maxCostWei,
      explorer: spec.txUrl(sent.txid), withdrawal,
    };
  } catch (e) {
    // В сеть ничего не ушло — замок освобождаем, иначе этот nonce зарезервирован
    // навечно и следующая отправка уйдёт с номером через один.
    if (reservation && !broadcastStarted) await releaseNonce(env.DB, reservation.key);
    // Ни одну ошибку «до отправки» НЕ записываем как попытку через
    // `markBroadcast`: без txid он переводит заявку в `failed`, а `failed` без
    // возвратной проводки — это «деньги с игрока списаны и похоронены». Возврат
    // делает `failWithdrawal`, и решать «отказ или ждать» должен человек (или
    // сверка по квитанции), а не сорванная подпись. Заявка остаётся
    // `reserved` и будет повторена следующим проходом; здесь только след в
    // журнале, чтобы оператор видел причину.
    if (!broadcastStarted) return await noteAndReturn(env.DB, input, e, now);
    return errorResult(e);
  }
}

/**
 * След в `pay_audit_log`: попытка не состоялась, но «почему выплаты нет» должно
 * быть где-то, кроме лога изолята — автомат работает без оператора и молча.
 *
 * Ключ строки привязан к причине и UTC-суткам, а `INSERT OR IGNORE` делает её
 * однократной на сутки: почасовой проход с пустым кошельком иначе оставил бы 24
 * одинаковые строки на заявку и журнал перестал бы читаться. Падать из-за
 * журнала нечем: запись о причине важнее, чем сама причина.
 */
async function logSendFailure(db: D1Database, id: string, reason: string, now: number): Promise<void> {
  const day = new Date(now).toISOString().slice(0, 10);
  const tag = reason.replace(/[^a-z0-9_]/gi, '_').slice(0, 48);
  try {
    await db.prepare(
      'INSERT OR IGNORE INTO pay_audit_log (id, actor, action, target, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(`au_send_${id}_${day}_${tag}`, 'payout-send', 'payout_send_failed', id, JSON.stringify({ reason }), now).run();
  } catch {
    // журнал не должен стоить ответа оператору
  }
}

/** Отказ до подписи: пишем причину в журнал и отдаём тот же результат, что и `errorResult`. */
async function noteAndReturn(db: D1Database, input: EvmPayoutInput, e: unknown, now: number): Promise<EvmPayoutResult> {
  const result = errorResult(e);
  if (!result.ok) {
    const reason = result.kind === 'error' ? `${result.code}:${result.message}` : result.code;
    await logSendFailure(db, input.id, reason.slice(0, 240), now);
  }
  return result;
}

async function fail(db: D1Database, input: EvmPayoutInput, code: string, http: 422 | 503, now: number): Promise<EvmPayoutResult> {
  await logSendFailure(db, input.id, code, now);
  return { ok: false, kind: 'error', code, http, message: code };
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function errorResult(e: unknown): EvmPayoutResult {
  // Клиент RPC (`EvmRpcError`) и Signer несут свой `code`, и он точнее любого
  // нашего догадывания: `rpc_unreachable` обязано остаться `rpc_unreachable`,
  // потому что по этому коду автомат решает «остановить проход».
  const carried = (e as { code?: unknown } | null)?.code;
  if (typeof carried === 'string' && /^[a-z][a-z0-9_]{2,40}$/.test(carried)) {
    const transient = carried === 'rpc_unreachable' || carried === 'rpc_timeout' || carried === 'signer_unreachable';
    return { ok: false, kind: 'error', code: carried, http: transient ? 503 : 502, message: messageOf(e) };
  }
  if (e instanceof BroadcastError) {
    // 502 для всех сетевых и подписных отказов — как до выноса логики в эту
    // функцию: кошельки и админка смотрят на код ошибки, а не на статус.
    return { ok: false, kind: 'error', code: e.code, http: 502, message: messageOf(e) };
  }
  if (e instanceof PayoutError) {
    return { ok: false, kind: 'error', code: e.code, http: 409, message: messageOf(e) };
  }
  // `reserveNonce` кидает обычную `Error('nonce_busy')`, и превращать её в
  // `internal` значит оставить оператора с надписью «внутренняя ошибка» там,
  // где ответ один: «предыдущая отправка ещё не разобрана, подожди».
  const text = messageOf(e);
  const code = /^[a-z][a-z0-9_]{2,40}$/.test(text) ? text : 'internal';
  return { ok: false, kind: 'error', code, http: 502, message: text };
}

export interface PayoutQueueRow {
  id: string;
  user_id: string;
  address: string;
  chain: string | null;
  amount_micro: number;
}

/**
 * Очередь на отправку: заявки в `reserved` без `txid`.
 *
 * `reserved`, а не `approved`: резерв — это момент, когда деньги уже списаны с
 * баланса игрока проводкой `payout`. Промежуток «списали — не отправили» и есть
 * то, за что отвечает очередь; `approved` в автомат мы не берём, иначе отказ
 * сети снимал бы деньги с игрока без решения оператора.
 */
export async function pendingPayoutQueue(
  db: D1Database, chains: readonly PayChain[], limit = PAYOUT_RUN_LIMIT,
): Promise<PayoutQueueRow[]> {
  const list = chains.filter(Boolean);
  if (!list.length) return [];
  const marks = list.map(() => '?').join(', ');
  const { results } = await db.prepare(
    `SELECT id, user_id, address, chain, amount_micro
       FROM pay_withdrawals
      WHERE status = 'reserved' AND (txid IS NULL OR txid = '')
        AND (chain IS NULL OR chain IN (${marks}))
      ORDER BY decided_at ASC
      LIMIT ?`,
  ).bind(...list, Math.max(1, Math.min(50, limit))).all<PayoutQueueRow>();
  return results ?? [];
}

export interface PayoutQueueReport {
  /** Причина, по которой автомат не начал работать вовсе. */
  stopped: string;
  attempted: number;
  sent: number;
  blocked: number;
  failed: number;
  rows: Array<{ id: string; chain: string; status: string; code?: string }>;
}

/**
 * Один проход автомата выплат.
 *
 * Правила, которые здесь принципиальны:
 *
 *   * работает только когда включены ДВА флага: `PAYOUTS_ENABLED` (деньги
 *     вообще разрешены) и `PAY_AUTORUN` (разрешено уходить без нажатия кнопки);
 *   * нода или Signer отказали — проход останавливается, а не перебирает
 *     очередь: 5 заявок на мёртвом рельсе означали бы 5 записей `failed` и 5
 *     возврата резерва за одну минуту, то есть «автомат сам себя сжёг»;
 *   * `blocked` (нечем платить) — не остановка: это состояние кошелька, его
 *     надо видеть в отчёте, а очередь — дальше;
 *   * ничего не списывается и не возвращается здесь: за это отвечает машина
 *     состояний `pay_withdrawals` со своим идемпотентным ключом на заявку.
 */
export async function runEvmPayoutQueue(
  env: Env,
  opts: { now?: number; limit?: number; flags?: PayFlags; deps?: PayoutDeps } = {},
): Promise<PayoutQueueReport> {
  const now = opts.now ?? Date.now();
  const flags = opts.flags ?? payFlags(env);
  const report: PayoutQueueReport = { stopped: '', attempted: 0, sent: 0, blocked: 0, failed: 0, rows: [] };

  if (!flags.payouts) return { ...report, stopped: 'payouts_disabled' };
  if (!flags.autorun) return { ...report, stopped: 'autorun_disabled' };
  if (!String(env.PAY_HOT_ADDRESS ?? '').trim()) return { ...report, stopped: 'hot_wallet_missing' };
  if (!env.SIGNER || !String(env.SIGNER_TOKEN ?? '').trim()) return { ...report, stopped: 'signer_not_configured' };

  const { chains, error } = enabledChains(env);
  if (error) return { ...report, stopped: `chains:${error}` };
  const evm = chains.filter((c) => c === 'bsc' || c === 'polygon');
  if (!evm.length) return { ...report, stopped: 'no_evm_chain' };

  const queue = await pendingPayoutQueue(env.DB, evm, opts.limit ?? PAYOUT_RUN_LIMIT);
  for (const row of queue) {
    const chain = (row.chain === 'polygon' ? 'polygon' : 'bsc') as PayChain;
    const spec = chainSpecFor(env, chain, flags);
    if (!spec.ready.payouts || !spec.contract) {
      report.rows.push({ id: row.id, chain, status: 'skipped', code: spec.ready.reason || 'payouts_unavailable' });
      continue;
    }
    const attemptRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM pay_payouts WHERE withdrawal_id = ?')
      .bind(row.id).first<number>('c');
    report.attempted += 1;
    const result = await sendOneEvmPayout(env, spec, {
      id: row.id, address: row.address, amountMicro: Number(row.amount_micro),
      attempt: Number(attemptRow ?? 0) + 1,
    }, now, flags, opts.deps ?? {});
    if (result.ok) {
      report.sent += 1;
      report.rows.push({ id: row.id, chain, status: 'broadcasting', code: result.txid.slice(0, 12) });
      continue;
    }
    if (result.kind === 'blocked') {
      report.blocked += 1;
      report.rows.push({ id: row.id, chain, status: 'reserved', code: result.code });
      continue;
    }
    report.failed += 1;
    // `error`, а не `failed`: состояние заявки автомат не менял (см.комментария ниже в
    // `sendOneEvmPayout`), и врать в отчёте про «заявку похоронили» нельзя — по
    // этой строке оператор решает, нажимать ли повтор.
    report.rows.push({ id: row.id, chain, status: 'error', code: result.code });
    // Сеть или Signer не отвечают, или комиссия зашкаливает — дальше тот же
    // рельс, та же ошибка и те же деньги в риске. Останавливаем проход и
    // говорим причину в отчёте.
    if (result.code === 'signer_unreachable' || result.code === 'signer_not_configured'
      || result.code === 'rpc_unreachable' || result.code === 'rpc_timeout' || result.code === 'rpc_rate_limited'
      || result.code === 'rpc_limited' || result.code === 'gas_price_too_high'
      // «не прочитали баланс»/«нет кошелька» — состояние рельса, а не заявки:
      // перебирать очередь вслепую нельзя — первые пять строк просто встанут в
      // `error` и закроют проход с тем же результатом.
      || result.code === 'chain_error' || result.code === 'hot_wallet_missing') {
      report.stopped = `rail:${result.code}`;
      break;
    }
  }
  return report;
}

/** Для человека в логах и в ответе админки: одна строка на заявка-статус. */
export function formatPayoutQueueReport(report: PayoutQueueReport): string {
  const head = report.stopped ? `остановлен: ${report.stopped}` : `проход завершён`;
  const sums = `отправлено ${report.sent}, нечем платить ${report.blocked}, ошибок ${report.failed}`;
  const detail = report.rows.map((r) => `${r.id} [${r.chain}] ${r.status}${r.code ? ` ${r.code}` : ''}`).join('; ');
  return `${head} — ${sums}${detail ? ` · ${detail}` : ''}`;
}
