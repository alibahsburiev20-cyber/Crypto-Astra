// Финансовый Ledger Astra Pay.
//
// Отдельно от игрового Ledger мира: ASTRA и долларовый баланс не смешиваются.
// Записи только добавляются; каждая содержит хеш предыдущей, поэтому задним
// числом незаметно переписать историю не получится — та же схема, что уже
// работает в игре (`world/ledger.ts`), но для денег.
//
// Инварианты:
//   * `delta` — целое и не ноль; сумма всех `delta` игрока и есть его баланс;
//   * `idem_key` уникален: одна и та же операция не может попасть дважды;
//   * зачисление депозита, запись в журнал, метаданные актива и аудит идут одной
//     пачкой (`batch` в D1 атомарен), поэтому «половины» операции не бывает.

import { sha256Hex } from '../shared/sha256';
import { formatMicroUsdt } from './tron/amount';
import type { PayChain } from './units';

export const PAY_GENESIS = '0'.repeat(64);

export type PayReason = 'deposit' | 'purchase' | 'payout' | 'fee' | 'adjust' | 'pool' | 'sweep';

export interface PayLedgerInput {
  userId: string;
  delta: number;
  reason: PayReason;
  sourceRef?: string;
  idemKey: string;
  createdAt: number;
}

/** Каноническая строка для хеша. Порядок полей менять нельзя — сломается сверка. */
export function payCanonical(input: PayLedgerInput, prevHash: string): string {
  // Historical ledger denomination remains USDT for hash/schema compatibility.
  // The actual inbound token/network is recorded in immutable pay_deposit_metadata.
  return prevHash + JSON.stringify([
    input.userId, 'USDT', input.delta, input.reason, input.sourceRef ?? '', input.idemKey, input.createdAt,
  ]);
}

/**
 * Сколько раз пересчитать `prev_hash` при конфликте. Конфликт — это короткая
 * гонка двух параллельных начислений, а не сломанная база: второй вставляющий
 * просто берёт уже занятый хвост и пробует следующий.
 */
const LEDGER_ATTEMPTS = 4;

/**
 * `prev_hash` под уникальным индексом (`ux_pay_ledger_prev`): журнал не может
 * разветвляться. Без индекса два одновременных начисления читали одну и ту же
 * голову и писали две записи с одним `prev_hash` — форк, из-за которого сверка
 * позже давала ложный `deposits_chain_mismatch` и останавливала выплаты.
 */
export function isLedgerForkError(e: unknown): boolean {
  const text = e instanceof Error ? `${e.name}: ${e.message}` : String(e ?? '');
  return /ux_pay_ledger_prev|pay_ledger\.prev_hash/i.test(text);
}

export async function payLedgerHead(db: D1Database): Promise<string> {
  const row = await db.prepare('SELECT hash FROM pay_ledger ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .first<{ hash: string }>('hash');
  return row ? String(row) : PAY_GENESIS;
}

export interface AppendResult {
  hash: string;
  duplicated: boolean;
}

/**
 * Добавить запись в журнал. Если `idem_key` уже есть — возвращаем `duplicated`
 * и ничего не пишем: повтор запроса от игрока не должен создавать деньги.
 */
export async function appendPayLedger(db: D1Database, input: PayLedgerInput): Promise<AppendResult> {
  if (!Number.isInteger(input.delta) || input.delta === 0) throw new Error('bad_delta');
  if (!input.idemKey) throw new Error('bad_idem_key');

  const existing = await db.prepare('SELECT hash FROM pay_ledger WHERE idem_key = ?')
    .bind(input.idemKey).first<{ hash: string }>('hash');
  if (existing) return { hash: String(existing), duplicated: true };

  let lastError: unknown = null;
  for (let attempt = 0; attempt < LEDGER_ATTEMPTS; attempt += 1) {
    const prev = await payLedgerHead(db);
    const hash = sha256Hex(payCanonical(input, prev));
    const id = `pl_${hash.slice(0, 24)}`;

    let res: unknown;
    try {
      res = await db.prepare(
        `INSERT INTO pay_ledger (id, user_id, asset, delta, reason, source_ref, idem_key, prev_hash, hash, created_at)
         VALUES (?, ?, 'USDT', ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (idem_key) DO NOTHING`,
      ).bind(
        id, input.userId, input.delta, input.reason, input.sourceRef ?? '', input.idemKey, prev, hash, input.createdAt,
      ).run();
    } catch (e) {
      // Кто-то успел встать на это же место цепи: перечитываем голову и пробуем снова.
      if (isLedgerForkError(e)) { lastError = e; continue; }
      throw e;
    }

    const changes = Number((res as { meta?: { changes?: number } }).meta?.changes ?? 0);
    if (!changes) {
      const again = await db.prepare('SELECT hash FROM pay_ledger WHERE idem_key = ?')
        .bind(input.idemKey).first<{ hash: string }>('hash');
      return { hash: again ? String(again) : hash, duplicated: true };
    }
    return { hash, duplicated: false };
  }
  throw new Error(`ledger_busy:${lastError instanceof Error ? lastError.message : 'fork'}`);
}

export async function payBalanceMicro(db: D1Database, userId: string): Promise<number> {
  const total = await db.prepare('SELECT COALESCE(SUM(delta), 0) AS total FROM pay_ledger WHERE user_id = ?')
    .bind(userId).first<number>('total');
  return Number(total ?? 0);
}

export interface DepositCreditInput {
  txid: string;
  eventIndex: number;
  userId: string;
  address: string;
  amountMicro: number;
  confirmations?: number;
  /** Actual on-chain token/network; defaults preserve direct legacy TRON callers. */
  chain?: PayChain;
  asset?: 'USDT' | 'USDC';
  network?: '' | 'nile' | 'mainnet';
}

export interface DepositCreditResult {
  credited: boolean;
  duplicated: boolean;
  hash: string | null;
  balanceMicro: number;
}

/**
 * Зачислить депозит ровно один раз.
 *
 * TRON сохраняет исторический ключ `dep:<txid>:<event_index>`; новые EVM-события
 * получают `dep:<chain>:<txid>:<event_index>`. Депозит, сеть/актив и аудит
 * записываются атомарно, а `source_ref` и алгоритм хеширования не меняются.
 */
export async function creditDeposit(
  db: D1Database,
  input: DepositCreditInput,
  now: number,
): Promise<DepositCreditResult> {
  if (!input.txid || !Number.isInteger(input.eventIndex) || input.eventIndex < 0) throw new Error('bad_event');
  if (!Number.isSafeInteger(input.amountMicro) || input.amountMicro <= 0) throw new Error('bad_amount');

  const chain = input.chain ?? 'tron';
  const asset = input.asset ?? 'USDT';
  const network = input.network ?? '';
  if ((asset === 'USDC' && chain === 'tron') || (asset === 'USDT' && chain !== 'tron')) {
    throw new Error('bad_deposit_asset');
  }
  if (network !== '' && network !== 'nile' && network !== 'mainnet') throw new Error('bad_deposit_network');

  // Keep the exact legacy TRON key forever. New EVM deposits are chain-scoped,
  // so equal transaction hashes/log indexes on BNB and Polygon cannot collide.
  const idemKey = chain === 'tron'
    ? `dep:${input.txid}:${input.eventIndex}`
    : `dep:${chain}:${input.txid}:${input.eventIndex}`;
  let existing = await db.prepare('SELECT hash FROM pay_ledger WHERE idem_key = ?')
    .bind(idemKey).first<{ hash: string }>();
  if (!existing && chain !== 'tron') {
    // Before this migration, EVM deposits used the global legacy key. Match it
    // only through the chain-scoped pay_deposits row, never by hash alone.
    existing = await db.prepare(
      `SELECT l.hash FROM pay_deposits d JOIN pay_ledger l
         ON l.idem_key = 'dep:' || d.txid || ':' || d.event_index
        AND l.user_id = d.user_id
       WHERE d.chain = ? AND d.txid = ? AND d.event_index = ? AND d.user_id = ?`,
    ).bind(chain, input.txid, input.eventIndex, input.userId).first<{ hash: string }>();
  }
  if (existing) {
    return {
      credited: false,
      duplicated: true,
      hash: String(existing.hash),
      balanceMicro: await payBalanceMicro(db, input.userId),
    };
  }

  const entry: PayLedgerInput = {
    userId: input.userId,
    delta: input.amountMicro,
    reason: 'deposit',
    sourceRef: `${input.txid}:${input.eventIndex}`,
    idemKey,
    createdAt: now,
  };
  let hash = '';

  // Голова перечитывается на каждой попытке: если параллельное начисление успело
  // встать в цепь, наша запись обязана встать после него, а не рядом с ним.
  for (let attempt = 0; attempt < LEDGER_ATTEMPTS; attempt += 1) {
    const prev = await payLedgerHead(db);
    hash = sha256Hex(payCanonical(entry, prev));

    try {
      await db.batch([
        db.prepare(
          `INSERT INTO pay_deposits (id, chain, txid, event_index, user_id, address, amount_micro, confirmations, status, credited_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'credited', ?, ?)
           ON CONFLICT (chain, txid, event_index) DO NOTHING`,
        ).bind(
          `dep_${chain}_${input.txid}_${input.eventIndex}`, chain, input.txid, input.eventIndex, input.userId,
          input.address, input.amountMicro, input.confirmations ?? 0, now, now,
        ),
        db.prepare(
          `INSERT INTO pay_deposit_metadata (txid, event_index, chain, asset, network, created_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (chain, txid, event_index) DO NOTHING`,
        ).bind(input.txid, input.eventIndex, chain, asset, network, now),
        db.prepare(
          `INSERT INTO pay_ledger (id, user_id, asset, delta, reason, source_ref, idem_key, prev_hash, hash, created_at)
           VALUES (?, ?, 'USDT', ?, 'deposit', ?, ?, ?, ?, ?)`,
        ).bind(
          `pl_${hash.slice(0, 24)}`, input.userId, input.amountMicro, entry.sourceRef, idemKey, prev, hash, now,
        ),
        db.prepare(
          'INSERT INTO pay_audit_log (id, actor, action, target, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).bind(
          `au_${hash.slice(0, 24)}`, 'monitor', 'deposit_credited', input.userId,
          JSON.stringify({ txid: input.txid, eventIndex: input.eventIndex, amountMicro: input.amountMicro, chain, asset, network }), now,
        ),
      ]);

      return {
        credited: true,
        duplicated: false,
        hash,
        balanceMicro: await payBalanceMicro(db, input.userId),
      };
    } catch (e) {
      // Гонка: параллельный запрос успел зачислить тот же депозит.
      const again = await db.prepare('SELECT hash FROM pay_ledger WHERE idem_key = ?')
        .bind(idemKey).first<{ hash: string }>('hash');
      if (again) {
        return {
          credited: false,
          duplicated: true,
          hash: String(again),
          balanceMicro: await payBalanceMicro(db, input.userId),
        };
      }
      // Депозит другой, а место в цепи занято — пробуем встать после того, кто
      // успел раньше. Всё остальное идёт наверх.
      if (isLedgerForkError(e)) continue;
      throw e;
    }
  }

  throw new Error('ledger_busy:deposit_credit');
}

export interface PayLedgerReport {
  ok: boolean;
  rows: number;
  head: string;
  brokenAt: string | null;
  /** Игроки, у которых сумма журнала не совпала с ожидаемой. */
  mismatches: { userId: string; ledger: number }[];
}

/**
 * Сверка журнала: проверяем хеш-цепочку от начала до конца.
 * `mismatches` остаётся пустым, пока журнал не правили в обход API.
 */
export async function verifyPayLedger(db: D1Database): Promise<PayLedgerReport> {
  const { results } = await db.prepare(
    `SELECT user_id, delta, reason, source_ref, idem_key, prev_hash, hash, created_at
     FROM pay_ledger ORDER BY created_at, rowid`,
  ).all<{
    user_id: string; delta: number; reason: PayReason; source_ref: string;
    idem_key: string; prev_hash: string; hash: string; created_at: number;
  }>();

  let prev = PAY_GENESIS;
  let brokenAt: string | null = null;
  const rows = results ?? [];
  const sums = new Map<string, number>();

  for (const row of rows) {
    if (brokenAt) break;
    const expected = sha256Hex(payCanonical({
      userId: row.user_id,
      delta: Number(row.delta),
      reason: row.reason,
      sourceRef: row.source_ref,
      idemKey: row.idem_key,
      createdAt: Number(row.created_at),
    }, prev));
    if (row.prev_hash !== prev || row.hash !== expected) brokenAt = row.hash;
    prev = row.hash;
    sums.set(row.user_id, (sums.get(row.user_id) ?? 0) + Number(row.delta));
  }

  const mismatches = [...sums.entries()]
    .map(([userId, ledger]) => ({ userId, ledger }))
    .filter((m) => !Number.isSafeInteger(m.ledger));

  return { ok: rows.length === 0 || (!brokenAt && mismatches.length === 0), rows: rows.length, head: prev, brokenAt, mismatches };
}

/** История игрока для кабинета: суммы, причины, без чужих данных. */
/**
 * Обратная операция к ключу идемпотентности депозита (`dep:<txid>:<событие>`):
 * транзакция пополнения по записи журнала. Пустая строка — если это не депозит
 * или идентификатор не похож на txid. Живёт рядом с построителем ключа затем,
 * чтобы формат не разъехался: менять их можно только вместе.
 */
export function depositTxidFromRef(ref: string | null | undefined): string {
  const raw = String(ref ?? '');
  const parts = raw.split(':');
  // Accept the historical `txid:event`, the old `dep:txid:event`, and a
  // chain-scoped `dep:bsc|polygon:txid:event` source_ref without rewriting rows.
  const chainTag = parts[1] === 'tron' || parts[1] === 'bsc' || parts[1] === 'polygon';
  const txid = parts[0] === 'dep' ? (chainTag ? parts[2] ?? '' : parts[1] ?? '') : parts[0] ?? '';
  return /^[0-9a-fA-F]{64}$/.test(txid) ? txid : '';
}

export interface PayHistoryRow {
  delta: number;
  reason: PayReason;
  ref: string;
  amount: string;
  createdAt: number;
  /** Actual deposit metadata; null for non-deposit operations. */
  chain: PayChain | null;
  asset: 'USD' | 'USDT' | 'USDC';
  /** Empty only for historical deposits that predate network metadata. */
  network: '' | 'nile' | 'mainnet';
}

export async function payHistory(db: D1Database, userId: string, limit = 50): Promise<PayHistoryRow[]> {
  const { results } = await db.prepare(
    `SELECT l.delta, l.reason, l.source_ref, l.created_at,
            m.chain AS metadata_chain, m.asset AS metadata_asset, m.network AS metadata_network,
            d.chain AS deposit_chain, a.chain AS address_chain
       FROM pay_ledger l
       LEFT JOIN pay_deposits d
         ON l.reason = 'deposit' AND l.user_id = d.user_id
        AND l.source_ref = d.txid || ':' || d.event_index
        AND l.created_at = d.created_at
        AND (
          l.idem_key = 'dep:' || d.txid || ':' || d.event_index
          OR l.idem_key = 'dep:' || d.chain || ':' || d.txid || ':' || d.event_index
        )
       LEFT JOIN pay_deposit_metadata m
         ON m.chain = d.chain AND m.txid = d.txid AND m.event_index = d.event_index
       LEFT JOIN pay_addresses a ON a.address = d.address
      WHERE l.user_id = ? ORDER BY l.created_at DESC, l.rowid DESC LIMIT ?`,
  ).bind(userId, Math.max(1, Math.min(200, Math.trunc(limit)))).all<{
    delta: number;
    reason: PayReason;
    source_ref: string;
    created_at: number;
    metadata_chain: PayChain | null;
    metadata_asset: 'USDT' | 'USDC' | null;
    metadata_network: '' | 'nile' | 'mainnet' | null;
    deposit_chain: PayChain | null;
    address_chain: PayChain | null;
  }>();
  return (results ?? []).map((row) => {
    const isDeposit = row.reason === 'deposit';
    return {
      delta: Number(row.delta),
      reason: row.reason,
      ref: row.source_ref,
      amount: formatMicroUsdt(Number(row.delta)),
      createdAt: Number(row.created_at),
      chain: isDeposit ? row.metadata_chain ?? row.deposit_chain ?? row.address_chain ?? 'tron' : null,
      asset: isDeposit ? row.metadata_asset ?? 'USDT' : 'USD',
      network: isDeposit ? row.metadata_network ?? '' : '',
    };
  });
}
