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
import { getWithdrawal, PayoutError, type WithdrawalRow } from '../payouts';
import { DEFAULT_MAX_GAS_PRICE_WEI } from './broadcast';
import { evmHotWalletState, formatBnb, gasCostWei } from './balances';
import {
  BroadcastError, broadcastPreparedEvm, evmRpcFor, evmSignerClient, payoutGas,
  prepareUsdtEvm, type SendResult,
} from './broadcast';
import type { ChainSpec } from '../chain';
import type { EvmRpc } from './rpc';
import type { EvmSignerClient } from './broadcast';
import type { Env } from '../../env';
import { releaseNonce, reserveNonce } from './payouts';
import { isPayoutsStopped } from '../reconcile';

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

const PAYOUT_SIGNING_LEASE_MS = 5 * 60_000;

function changed(result: unknown): number {
  return Number((result as { meta?: { changes?: number } } | null)?.meta?.changes ?? 0);
}

function newClaimId(id: string, now: number): string {
  const random = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().replace(/-/g, '')
    : `${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
  return `${now.toString(36)}-${id.slice(0, 12)}-${random.slice(0, 16)}`;
}

async function claimPayoutIntent(input: {
  db: D1Database; withdrawalId: string; attempt: number; claimId: string;
  chain: PayChain; chainId: number; owner: string; contract: string; recipient: string;
  amountMicro: number; reserveGasWei: bigint; now: number;
}): Promise<boolean> {
  const result = await input.db.prepare(
    `INSERT OR IGNORE INTO pay_evm_payout_intents
       (withdrawal_id, attempt, claim_id, chain, chain_id, owner, contract, recipient,
        amount_micro, reserved_gas_wei, status, created_at, updated_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'signing', ?, ?
       FROM pay_withdrawals
      WHERE id = ? AND status = 'reserved' AND (txid IS NULL OR txid = '')`,
  ).bind(
    input.withdrawalId, input.attempt, input.claimId, input.chain, input.chainId,
    input.owner.toLowerCase(), input.contract.toLowerCase(), input.recipient.toLowerCase(),
    input.amountMicro, input.reserveGasWei.toString(), input.now, input.now, input.withdrawalId,
  ).run();
  return changed(result) === 1;
}

async function releasePayoutClaim(
  db: D1Database, withdrawalId: string, claimId: string, reservation?: { key: string },
): Promise<void> {
  const reference = `payout:${withdrawalId}:${claimId}`;
  const row = await db.prepare(
    `SELECT nonce_key, status FROM pay_evm_payout_intents
      WHERE withdrawal_id = ? AND claim_id = ?`,
  ).bind(withdrawalId, claimId).first<{ nonce_key: string | null; status: string }>();

  // Delete the signing claim first. If it has already become prepared, or a
  // recovery worker has replaced/removed it, do not release any lock from that
  // state. When the row is gone, a late signer may still own an unpersisted
  // nonce reservation; request_hash scopes that cleanup to this claim only.
  if (row && row.status !== 'signing') return;
  if (row) {
    const deleted = await db.prepare(
      `DELETE FROM pay_evm_payout_intents WHERE withdrawal_id = ? AND claim_id = ? AND status = 'signing'`,
    ).bind(withdrawalId, claimId).run();
    if (changed(deleted) !== 1) return;
  }

  const keys = new Set([reservation?.key, row?.nonce_key].filter((key): key is string => Boolean(key)));
  for (const key of keys) await releaseNonce(db, key, reference);
  await db.prepare('DELETE FROM pay_operations WHERE scope = ? AND request_hash = ?')
    .bind('evm_nonce', reference).run().catch(() => null);
}

async function updatePayoutNonce(
  db: D1Database, withdrawalId: string, claimId: string, reservation: { nonce: number; key: string }, now: number,
): Promise<void> {
  const result = await db.prepare(
    `UPDATE pay_evm_payout_intents SET nonce = ?, nonce_key = ?, updated_at = ?
      WHERE withdrawal_id = ? AND claim_id = ? AND status = 'signing'`,
  ).bind(reservation.nonce, reservation.key, now, withdrawalId, claimId).run();
  if (changed(result) !== 1) throw new PayoutError('payout_claim_lost');
}

async function intentReserves(db: D1Database, chain: PayChain, owner: string): Promise<{ amountMicro: number; gasWei: bigint }> {
  const { results } = await db.prepare(
    `SELECT amount_micro, reserved_gas_wei FROM pay_evm_payout_intents
      WHERE chain = ? AND owner = ? AND status IN ('signing', 'prepared', 'broadcast')`,
  ).bind(chain, owner.toLowerCase()).all<{ amount_micro: number; reserved_gas_wei: string }>();
  let amountMicro = 0;
  let gasWei = 0n;
  for (const row of (results ?? []) as Array<{ amount_micro: number; reserved_gas_wei: string }>) {
    amountMicro += Number(row.amount_micro);
    try { gasWei += BigInt(String(row.reserved_gas_wei ?? '0')); } catch { gasWei += 0n; }
  }
  return { amountMicro, gasWei };
}

async function storePreparedPayout(input: {
  db: D1Database; withdrawalId: string; claimId: string; attempt: number; now: number;
  prepared: SendResult;
}): Promise<void> {
  // D1 `batch` is atomic. Both the signed bytes and the visible withdrawal state
  // commit before any external broadcast request can happen.
  const result = await input.db.batch([
    input.db.prepare(
      `UPDATE pay_evm_payout_intents
          SET txid = ?, raw_tx = ?, reserved_gas_wei = ?, status = 'prepared', updated_at = ?
        WHERE withdrawal_id = ? AND claim_id = ? AND status = 'signing'`,
    ).bind(input.prepared.txid, input.prepared.raw, input.prepared.maxCostWei.toString(), input.now,
      input.withdrawalId, input.claimId),
    input.db.prepare(
      `UPDATE pay_withdrawals SET status = 'broadcasting', txid = ?, decided_at = ?
        WHERE id = ? AND status = 'reserved' AND (txid IS NULL OR txid = '')
          AND EXISTS (SELECT 1 FROM pay_evm_payout_intents
                       WHERE withdrawal_id = ? AND claim_id = ? AND status = 'prepared' AND txid = ?)`,
    ).bind(input.prepared.txid, input.now, input.withdrawalId,
      input.withdrawalId, input.claimId, input.prepared.txid),
    input.db.prepare(
      `INSERT INTO pay_payouts (id, withdrawal_id, attempt, txid, signed_at, broadcast_at, result, error)
       SELECT ?, ?, ?, ?, ?, NULL, 'prepared', ''
        WHERE EXISTS (SELECT 1 FROM pay_withdrawals
                       WHERE id = ? AND status = 'broadcasting' AND txid = ?)
       ON CONFLICT (withdrawal_id, attempt) DO NOTHING`,
    ).bind(`po_${input.withdrawalId}_${input.attempt}`, input.withdrawalId, input.attempt,
      input.prepared.txid, input.now, input.withdrawalId, input.prepared.txid),
  ]);
  if (changed(result[0]) !== 1 || changed(result[1]) !== 1 || changed(result[2]) !== 1) {
    // No network request has happened yet, so this is the one safe rollback path.
    await input.db.batch([
      input.db.prepare(
        `UPDATE pay_withdrawals SET status = 'reserved', txid = NULL
          WHERE id = ? AND status = 'broadcasting' AND txid = ?`,
      ).bind(input.withdrawalId, input.prepared.txid),
      input.db.prepare(
        `DELETE FROM pay_payouts WHERE withdrawal_id = ? AND attempt = ? AND txid = ? AND result = 'prepared'`,
      ).bind(input.withdrawalId, input.attempt, input.prepared.txid),
      input.db.prepare(
        `DELETE FROM pay_evm_payout_intents WHERE withdrawal_id = ? AND claim_id = ? AND status = 'prepared'`,
      ).bind(input.withdrawalId, input.claimId),
    ]).catch(() => null);
    throw new PayoutError('payout_prepare_conflict');
  }
}

async function markPayoutBroadcast(db: D1Database, withdrawalId: string, attempt: number, txid: string, now: number): Promise<void> {
  await db.batch([
    db.prepare(
      `UPDATE pay_evm_payout_intents SET status = 'broadcast', error = '', updated_at = ?
        WHERE withdrawal_id = ? AND txid = ? AND status IN ('prepared', 'broadcast')`,
    ).bind(now, withdrawalId, txid),
    db.prepare(
      `UPDATE pay_payouts SET result = 'broadcast', error = '', broadcast_at = ?
        WHERE withdrawal_id = ? AND attempt = ? AND txid = ? AND result IN ('prepared', 'broadcast')`,
    ).bind(now, withdrawalId, attempt, txid),
  ]);
}

export async function sendOneEvmPayout(
  env: Env,
  spec: ChainSpec,
  input: EvmPayoutInput,
  now = Date.now(),
  flags: PayFlags = payFlags(env),
  deps: PayoutDeps = {},
): Promise<EvmPayoutResult> {
  if (!flags.payments) {
    return { ok: false, kind: 'error', code: 'payments_disabled', http: 503, message: 'payments_disabled' };
  }
  if (!flags.payouts) {
    return { ok: false, kind: 'error', code: 'payouts_disabled', http: 503, message: 'payouts_disabled' };
  }
  if (await isPayoutsStopped(env.DB)) {
    return { ok: false, kind: 'error', code: 'payouts_stopped', http: 409, message: 'payouts_stopped' };
  }

  const owner = String(env.PAY_HOT_ADDRESS ?? '').trim();
  const cap = maxGasPriceWei(spec.chain, env.PAY_MAX_GAS_PRICE_WEI);
  let recipient: string;
  try {
    recipient = spec.normalizeAddress(String(input.address ?? ''));
  } catch {
    recipient = '';
  }
  if (!recipient || !spec.isAddress(recipient)) {
    return await fail(env.DB, input, 'bad_destination_chain', 422, now);
  }
  const rpc = deps.rpc ?? evmRpcFor(env, fetch, spec);
  const chainId = Number(spec.chainId ?? 0);
  if (!chainId) return await fail(env.DB, input, 'chain_id_missing', 503, now);

  let gas: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
  try {
    gas = await payoutGas(rpc, owner, cap);
  } catch (e) {
    return await noteAndReturn(env.DB, input, e, now);
  }

  const claimId = newClaimId(input.id, now);
  const estimatedGas = gasCostWei(gas.maxFeePerGas);
  let claimed = false;
  let reservation: { nonce: number; key: string } | null = null;
  let preparedPersisted = false;
  try {
    claimed = await claimPayoutIntent({
      db: env.DB, withdrawalId: input.id, attempt: input.attempt, claimId,
      chain: spec.chain, chainId, owner, contract: spec.contract, recipient,
      amountMicro: input.amountMicro, reserveGasWei: estimatedGas, now,
    });
    if (!claimed) {
      return { ok: false, kind: 'error', code: 'payout_in_progress', http: 409, message: 'payout_in_progress' };
    }

    // Claims count as commitments before reading balances. Two concurrent sends
    // therefore cannot both see the same unreserved USDT and spend it twice.
    let reserves = await intentReserves(env.DB, spec.chain, owner);
    let wallet = await evmHotWalletState(rpc, spec.contract, owner, reserves.amountMicro, reserves.gasWei, spec.chain);
    if (wallet.error) {
      await releasePayoutClaim(env.DB, input.id, claimId);
      claimed = false;
      await logSendFailure(env.DB, input.id, `wallet_unreadable:${wallet.error}`, now);
      return { ok: false, kind: 'error', code: wallet.error, http: 503, message: `wallet_balance_unreadable:${wallet.error}` };
    }
    if (wallet.blocker) {
      await releasePayoutClaim(env.DB, input.id, claimId);
      claimed = false;
      await logSendFailure(env.DB, input.id, wallet.blocker, now);
      return {
        ok: false, kind: 'blocked', code: wallet.blocker, http: 409,
        wallet: {
          address: wallet.address, usdt: wallet.usdt, shortfall: wallet.shortfall,
          bnb: wallet.bnb, needBnb: formatBnb(reserves.gasWei),
        },
      };
    }

    const nonceReference = `payout:${input.id}:${claimId}`;
    reservation = await reserveNonce(env.DB, rpc, chainId, owner, now, 3, nonceReference);
    await updatePayoutNonce(env.DB, input.id, claimId, reservation, now);

    const signed = await prepareUsdtEvm(rpc, deps.signer ?? evmSignerClient(env), {
      owner, recipient, amountMicro: input.amountMicro, contract: spec.contract,
      chainId, chain: spec.chain, nonce: reservation.nonce, maxGasPriceWei: cap,
    });
    const gasUpdate = await env.DB.prepare(
      `UPDATE pay_evm_payout_intents SET reserved_gas_wei = ?, updated_at = ?
        WHERE withdrawal_id = ? AND claim_id = ? AND status = 'signing'`,
    ).bind(signed.maxCostWei.toString(), now, input.id, claimId).run();
    if (changed(gasUpdate) !== 1) throw new PayoutError('payout_claim_lost');

    // Gas can move between the initial estimate and signing. Recheck the full
    // outstanding commitment against the exact signed transaction before commit.
    reserves = await intentReserves(env.DB, spec.chain, owner);
    wallet = await evmHotWalletState(rpc, spec.contract, owner, reserves.amountMicro, reserves.gasWei, spec.chain);
    if (wallet.error) throw new BroadcastError(wallet.error);
    if (wallet.blocker) {
      await releasePayoutClaim(env.DB, input.id, claimId, reservation);
      claimed = false;
      reservation = null;
      await logSendFailure(env.DB, input.id, wallet.blocker, now);
      return {
        ok: false, kind: 'blocked', code: wallet.blocker, http: 409,
        wallet: {
          address: wallet.address, usdt: wallet.usdt, shortfall: wallet.shortfall,
          bnb: wallet.bnb, needBnb: formatBnb(reserves.gasWei),
        },
      };
    }

    await storePreparedPayout({ db: env.DB, withdrawalId: input.id, claimId, attempt: input.attempt, now, prepared: signed });
    preparedPersisted = true;

    // From here on, never release the nonce or create a new transaction for this
    // withdrawal. A timeout is ambiguous; recovery rebroadcasts these exact bytes.
    await broadcastPreparedEvm(rpc, signed);
    await markPayoutBroadcast(env.DB, input.id, input.attempt, signed.txid, now);
    const withdrawal = await getWithdrawal(env.DB, input.id);
    return {
      ok: true, txid: signed.txid, nonce: signed.nonce, maxCostWei: signed.maxCostWei,
      explorer: spec.txUrl(signed.txid), withdrawal,
    };
  } catch (e) {
    if (claimed && !preparedPersisted) {
      await releasePayoutClaim(env.DB, input.id, claimId, reservation ?? undefined);
      reservation = null;
      return await noteAndReturn(env.DB, input, e, now);
    }
    if (preparedPersisted) {
      await env.DB.prepare(
        `UPDATE pay_evm_payout_intents SET error = ?, updated_at = ?
          WHERE withdrawal_id = ? AND claim_id = ? AND status IN ('prepared', 'broadcast')`,
      ).bind(messageOf(e).slice(0, 200), now, input.id, claimId).run().catch(() => null);
      await logSendFailure(env.DB, input.id, `broadcast_pending:${messageOf(e).slice(0, 160)}`, now);
      const failure = errorResult(e);
      const failureCode = failure.ok ? 'unknown' : failure.code;
      return {
        ok: false, kind: 'error', code: 'broadcast_pending', http: 503,
        message: `broadcast_pending:${failureCode}`,
      };
    }
    return await noteAndReturn(env.DB, input, e, now);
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
 * Довести EVM-отправки после падения isolate/RPC timeout. Безопасно повторяем
 * только сохранённые raw bytes; `signing` без raw никогда не дошёл до сети и
 * снимается по lease, причём старый процесс уже не пройдёт claim_id-проверку.
 */
export async function resumeEvmPayoutIntents(
  db: D1Database,
  rpc: EvmRpc,
  chain: PayChain,
  now = Date.now(),
  limit = 20,
): Promise<{ expired: number; checked: number; rebroadcast: number; pending: number }> {
  const cutoff = now - PAYOUT_SIGNING_LEASE_MS;
  const stale = await db.prepare(
    `SELECT withdrawal_id, claim_id, nonce_key FROM pay_evm_payout_intents
      WHERE chain = ? AND status = 'signing' AND created_at <= ? ORDER BY created_at ASC LIMIT ?`,
  ).bind(chain, cutoff, Math.max(1, Math.min(100, limit))).all<{
    withdrawal_id: string; claim_id: string; nonce_key: string | null;
  }>();
  let expired = 0;
  for (const row of (stale.results ?? []) as Array<{ withdrawal_id: string; claim_id: string; nonce_key: string | null }>) {
    const deleted = await db.prepare(
      `DELETE FROM pay_evm_payout_intents
        WHERE withdrawal_id = ? AND claim_id = ? AND status = 'signing' AND created_at <= ?`,
    ).bind(row.withdrawal_id, row.claim_id, cutoff).run();
    if (changed(deleted) !== 1) continue;

    // Claim deletion wins before releasing its nonce. CAS prevents racing a
    // signer that has already persisted raw bytes; request_hash prevents an old
    // cleanup from removing a reservation subsequently acquired by another claim.
    const reference = `payout:${row.withdrawal_id}:${row.claim_id}`;
    if (row.nonce_key) await releaseNonce(db, String(row.nonce_key), reference);
    await db.prepare('DELETE FROM pay_operations WHERE scope = ? AND request_hash = ?')
      .bind('evm_nonce', reference).run().catch(() => null);
    expired += 1;
    await logSendFailure(db, row.withdrawal_id, 'signing_claim_expired_before_broadcast', now);
  }

  const due = await db.prepare(
    `SELECT i.withdrawal_id, i.attempt, i.claim_id, i.txid, i.raw_tx, i.updated_at,
            w.status AS withdrawal_status, w.txid AS withdrawal_txid
       FROM pay_evm_payout_intents i JOIN pay_withdrawals w ON w.id = i.withdrawal_id
      WHERE i.chain = ? AND i.status IN ('prepared', 'broadcast') AND i.raw_tx <> ''
        AND i.txid IS NOT NULL AND i.updated_at <= ?
      ORDER BY i.updated_at ASC LIMIT ?`,
  ).bind(chain, now - 60_000, Math.max(1, Math.min(100, limit))).all<{
    withdrawal_id: string; attempt: number; claim_id: string; txid: string; raw_tx: string;
    updated_at: number; withdrawal_status: string; withdrawal_txid: string | null;
  }>();
  const result = { expired, checked: 0, rebroadcast: 0, pending: 0 };
  for (const row of (due.results ?? []) as Array<{
    withdrawal_id: string; attempt: number; claim_id: string; txid: string; raw_tx: string;
    updated_at: number; withdrawal_status: string; withdrawal_txid: string | null;
  }>) {
    result.checked += 1;
    let status = row.withdrawal_status;
    let txid = String(row.withdrawal_txid ?? '').toLowerCase();
    // Recovery for a prepared D1 intent is safe: no code is allowed to broadcast
    // before both the raw bytes and the matching withdrawal txid commit.
    if (status === 'reserved' && !txid) {
      const fixed = await db.prepare(
        `UPDATE pay_withdrawals SET status = 'broadcasting', txid = ?, decided_at = ?
          WHERE id = ? AND status = 'reserved' AND (txid IS NULL OR txid = '')
            AND EXISTS (SELECT 1 FROM pay_evm_payout_intents
                         WHERE withdrawal_id = ? AND claim_id = ? AND status IN ('prepared', 'broadcast') AND txid = ?)`,
      ).bind(row.txid, now, row.withdrawal_id, row.withdrawal_id, row.claim_id, row.txid).run();
      if (changed(fixed) === 1) { status = 'broadcasting'; txid = String(row.txid).toLowerCase(); }
    }
    if (status !== 'broadcasting' || txid !== String(row.txid).toLowerCase()) {
      result.pending += 1;
      continue;
    }
    const receipt = await rpc.transactionReceipt(row.txid).catch(() => null);
    if (receipt) {
      // A shallow receipt is already being finalized by the confirmation pass;
      // don't rebroadcast an included transaction (especially a provisional
      // revert). The next cron pass will re-evaluate its depth.
      await db.prepare(
        `UPDATE pay_evm_payout_intents SET updated_at = ?
          WHERE withdrawal_id = ? AND claim_id = ? AND status IN ('prepared', 'broadcast')`,
      ).bind(now, row.withdrawal_id, row.claim_id).run().catch(() => null);
      result.pending += 1;
      continue;
    }
    try {
      await broadcastPreparedEvm(rpc, { txid: row.txid, raw: row.raw_tx });
      await markPayoutBroadcast(db, row.withdrawal_id, Number(row.attempt), row.txid, now);
      result.rebroadcast += 1;
    } catch (e) {
      await db.prepare(
        `UPDATE pay_evm_payout_intents SET error = ?, updated_at = ?
          WHERE withdrawal_id = ? AND claim_id = ? AND status IN ('prepared', 'broadcast')`,
      ).bind(messageOf(e).slice(0, 200), now, row.withdrawal_id, row.claim_id).run().catch(() => null);
      result.pending += 1;
    }
  }
  return result;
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
  opts: { now?: number; limit?: number; flags?: PayFlags; deps?: PayoutDeps; manual?: boolean } = {},
): Promise<PayoutQueueReport> {
  const now = opts.now ?? Date.now();
  const flags = opts.flags ?? payFlags(env);
  const report: PayoutQueueReport = { stopped: '', attempted: 0, sent: 0, blocked: 0, failed: 0, rows: [] };

  if (!flags.payments) return { ...report, stopped: 'payments_disabled' };
  if (!flags.payouts) return { ...report, stopped: 'payouts_disabled' };
  if (!opts.manual && !flags.autorun) return { ...report, stopped: 'autorun_disabled' };
  if (await isPayoutsStopped(env.DB)) return { ...report, stopped: 'payouts_stopped' };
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
      || result.code === 'chain_error' || result.code === 'hot_wallet_missing'
      || result.code === 'payouts_stopped') {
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
