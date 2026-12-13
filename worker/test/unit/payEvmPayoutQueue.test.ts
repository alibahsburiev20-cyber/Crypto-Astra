// Автомат выплат: очередь `reserved` → подпись → сеть (`pay/evm/payoutSend.ts`).
//
// Проверяем не «сумма ушла», а три вещи, которые дороже:
//   * автомат включается ДВУМЯ флагами и молчит без `PAY_AUTORUN`;
//   * мёртвый рельс останавливает проход, а не превращает 5 заявок в 5
//     похороненных (заявка в `reserved` — деньги игрока списаны, и `failed` без
//     возвратной проводки означал бы «мы их сами и потеряли»);
//   * «нечем платить» — не остановка: это состояние кошелька, очередь идёт дальше.
import { describe, expect, it } from 'vitest';
import { makeD1 } from '../helpers/d1';
import { ensurePaySchema, resetPaySchemaForTests } from '../../src/pay/schema';
import { payBalanceMicro } from '../../src/pay/ledger';
import { setPayoutsStop } from '../../src/pay/reconcile';
import { chainSpecFor } from '../../src/pay/chain';
import { payFlags } from '../../src/pay/flags';
import {
  PAYOUT_RUN_LIMIT, formatPayoutQueueReport, maxGasPriceWei, pendingPayoutQueue,
  resumeEvmPayoutIntents, runEvmPayoutQueue, sendOneEvmPayout,
} from '../../src/pay/evm/payoutSend';
import { nonceKey, NONCE_SCOPE } from '../../src/pay/evm/payouts';
import { deriveEvmKey } from '../../src/pay/evm/derivation';
import { evmAddressFromPrivateKey } from '../../src/pay/evm/address';
import { signingHash, signingPayload } from '../../src/pay/evm/tx';
import { signDigest } from '../../src/pay/crypto/secp256k1';
import { keccak256 } from '../../src/pay/crypto/keccak';
import { bytesToHex, hexToBytes } from '../../src/pay/crypto/hmac';
import { microToChainValue } from '../../src/pay/units';
import { EvmRpcError } from '../../src/pay/evm/rpc';
import type { EvmRpc } from '../../src/pay/evm/rpc';
import type { EvmSignerClient } from '../../src/pay/evm/broadcast';
import type { Env } from '../../src/env';

const TEST_USDC_CONTRACT = `0x${'aa'.repeat(20)}`;
const GWEI = 1_000_000_000n;
const FEE = 3n * GWEI;
const T0 = 1_700_000_000_000;
const SEED = '11'.repeat(32);
/** chain id BNB-тестнета: `PAY_NETWORK=nile`. */
const CHAIN_ID = 97;

/** hot-кошелёк: адрес из семени по индексу 0 — тогда подпись «от своего ключа» настоящая. */
async function hot(): Promise<{ address: string; privateKey: string }> {
  const derived = await deriveEvmKey(SEED, 0);
  return { address: evmAddressFromPrivateKey(derived.privateKey).toLowerCase(), privateKey: derived.privateKey };
}

/** micro → сырое значение сети. Ноль — законный баланс, а не ошибка (см. `balanceWordToMicro`). */
function raw(micro: number, chain: 'bsc' | 'polygon' = 'bsc'): bigint {
  return micro <= 0 ? 0n : microToChainValue(micro, chain);
}

function word(value: bigint): string {
  return `0x${value.toString(16).padStart(64, '0')}`;
}

interface NodeState {
  /** какой chain id отвечает нода: сверяется перед подписью */
  nodeId?: number;
  /** адрес (lowercase) → USDC в micro */
  usdt?: Record<string, number>;
  /** адрес (lowercase) → нативная монета в wei */
  gas?: Record<string, bigint>;
  nonce?: number;
  /** ставка газа: `null` — нода её не отдаёт, `0` — нода врёт */
  fee?: bigint | null;
  /** шкала USDC в этой ноде: 6 — Polygon */
  decimals?: number;
  /** нода отвечает своим классом ошибки: код обязан дойти до автомата */
  deadCode?: string;
  /** сеть не отвечает вовсе */
  dead?: boolean;
  /** хеш, который нода называет в ответ на приём транзакции */
  lyingHash?: boolean;
}

function node(state: NodeState = {}) {
  const sent: string[] = [];
  const rpc = {
    chainId: async () => {
      if (state.dead) throw new EvmRpcError(state.deadCode ?? 'rpc_unreachable');
      return state.nodeId ?? CHAIN_ID;
    },
    call: async (_to: string, data: string) => {
      if (state.dead) throw new EvmRpcError(state.deadCode ?? 'rpc_unreachable');
      const who = `0x${data.slice(-40)}`.toLowerCase();
      const micro = state.usdt?.[who] ?? 0;
      return word(raw(micro, state.decimals === 6 ? 'polygon' : 'bsc'));
    },
    balance: async (address: string) => {
      if (state.dead) throw new EvmRpcError(state.deadCode ?? 'rpc_unreachable');
      return state.gas?.[address.toLowerCase()] ?? 0n;
    },
    transactionCount: async () => {
      if (state.dead) throw new EvmRpcError(state.deadCode ?? 'rpc_unreachable');
      return state.nonce ?? 7;
    },
    feeHistory: async () => {
      if (state.dead) throw new EvmRpcError(state.deadCode ?? 'rpc_unreachable');
      if (state.fee === null) throw new Error('no fee history');
      const max = state.fee ?? FEE;
      return { maxFeePerGas: max, maxPriorityFeePerGas: max / 2n };
    },
    gasPrice: async () => {
      if (state.dead) throw new EvmRpcError(state.deadCode ?? 'rpc_unreachable');
      return FEE / 2n;
    },
    sendRawTransaction: async (rawTx: string) => {
      sent.push(rawTx);
      const computed = bytesToHex(keccak256(hexToBytes(rawTx.slice(2))));
      return state.lyingHash ? `0x${'cd'.repeat(32)}` : computed;
    },
    transactionReceipt: async () => null,
    blockNumber: async () => 1_000,
  };
  return { rpc: rpc as unknown as EvmRpc, sent };
}

/** Подписант: ставит настоящий ECDSA-подписной байт тем же ключом, что и кошелёк. */
function signer(privateKey: string, opts: { refuse?: string; wrongFrom?: boolean } = {}): EvmSignerClient & { calls: number } {
  const stub = {
    calls: 0,
    async signEvm(request: Parameters<EvmSignerClient['signEvm']>[0]) {
      stub.calls += 1;
      if (opts.refuse) throw new Error(opts.refuse);
      const tx = {
        chainId: Number(request.tx.chainId),
        nonce: Number(request.tx.nonce),
        maxPriorityFeePerGas: BigInt(String(request.tx.maxPriorityFeePerGas)),
        maxFeePerGas: BigInt(String(request.tx.maxFeePerGas)),
        gasLimit: BigInt(String(request.tx.gasLimit)),
        to: String(request.tx.to),
        value: 0n,
        data: String(request.tx.data),
      };
      if (request.signingHash !== signingHash(tx)) throw new Error('hash_mismatch');
      const signed = signDigest(keccak256(signingPayload(tx)), privateKey);
      return { signature: signed.signature, from: opts.wrongFrom ? `0x${'7'.repeat(40)}` : undefined };
    },
  };
  return stub;
}

/** env сборки: две EVM-рельсы, деньги включены, автомат включён/выключен по тесту. */
function envWith(vars: Record<string, string> = {}, db?: D1Database): Env {
  return {
    DB: db,
    PAYMENTS_ENABLED: 'on',
    PAYOUTS_ENABLED: 'on',
    PAY_AUTORUN: 'on',
    PAY_NETWORK: 'nile',
    PAY_CHAIN: 'tron',
    PAY_EVM_CHAINS: 'bsc,polygon',
    PAY_EVM_RPC_BNB: 'https://rpc.test/bsc',
    PAY_USDC_CONTRACT_BNB: TEST_USDC_CONTRACT,
    PAY_EVM_RPC_POL: 'https://rpc.test/pol',
    PAY_USDC_CONTRACT_POL: TEST_USDC_CONTRACT,
    // кошелёк по умолчанию: тесты, которым он не нужен, просто не доходят до отправки
    PAY_HOT_ADDRESS: '0x' + '99'.repeat(20),
    SIGNER: { fetch: async () => new Response('{}') },
    SIGNER_TOKEN: 'token',
    ...vars,
  } as unknown as Env;
}

async function freshDb() {
  resetPaySchemaForTests();
  const { db } = makeD1();
  await ensurePaySchema(db);
  return db;
}

/**
 * Заявка, доведённая до `reserved` честно: зачисление, `requestWithdrawal`,
 * `approve`, `reserve`. Прямой INSERT оставил бы автомат «на честном слове»:
 * очередь обязана видеть ровно те строки, которые создаёт игровой контур.
 */
// Цепочка `pay_ledger` — глобальная и по `prev_hash` уникальная: два первых
// журнала разных игроков с одной и той же меткой времени сталкиваются. Поэтому
// метку выдаём монотонно на всю файл-сессию.
let seq = 0;
function tick(step = 1): number {
  seq += step;
  return T0 + seq;
}

async function reservedWithdrawal(db: D1Database, id: string, user: string, chain: string, micro = 10_000_000) {
  const { appendPayLedger } = await import('../../src/pay/ledger');
  const { requestWithdrawal, approveWithdrawal, reserveWithdrawal } = await import('../../src/pay/payouts');
  await appendPayLedger(db, {
    userId: user, delta: micro * 3, reason: 'deposit', sourceRef: `dep:${user}`, idemKey: `depk-${user}-${id}`, createdAt: tick(),
  });
  const { withdrawal } = await requestWithdrawal(db, {
    userId: user, chain: chain as 'bsc', address: RECIPIENT, amountMicro: micro, idemKey: `wd-${user}-${id}`,
  }, tick(2));
  await approveWithdrawal(db, withdrawal.id, tick());
  await reserveWithdrawal(db, withdrawal.id, tick());
  return withdrawal.id;
}

const RECIPIENT = `0x${'bb'.repeat(20)}`;

describe('очередь выплат на отправку', () => {
  it('берёт только `reserved` без txid и только свои сети', async () => {
    const db = await freshDb();
    const bsc = await reservedWithdrawal(db, 'w_bsc', 'u1', 'bsc');
    const pol = await reservedWithdrawal(db, 'w_pol', 'u2', 'polygon');
    // TRON-заявку вставляем напрямую: путь у неё другой (`pay/sweep.ts`), а нам
    // важно только то, что в EVM-очередь она не попадает.
    const tron = 'w_tron';
    await db.prepare(
      `INSERT INTO pay_withdrawals (id, user_id, address, chain, amount_micro, fee_micro, status, idem_key, created_at, decided_at)
       VALUES (?, 'u3', 'TJustATronAddressThatNeverGotSent1', 'tron', 10000000, 0, 'reserved', ?, ?, ?)`,
    ).bind(tron, 'wd-u3-manual', T0 - 9, T0 - 7).run();
    // отправленная (broadcasting) и подтверждённая — не очередь
    await db.prepare(`UPDATE pay_withdrawals SET status = 'broadcasting', txid = ? WHERE id = ?`)
      .bind('ab'.repeat(32), bsc).run();
    await db.prepare(`UPDATE pay_withdrawals SET status = 'confirmed' WHERE id = ?`).bind(pol).run();

    expect((await pendingPayoutQueue(db, ['bsc', 'polygon'])).map((r) => r.id)).toEqual([]);
    // заявка TRON в EVM-очередь не попадает: у неё другой транспорт
    const reopen = (id: string) => db.prepare(`UPDATE pay_withdrawals SET status = 'reserved', txid = NULL WHERE id = ?`).bind(id).run();
    await reopen(tron);
    expect((await pendingPayoutQueue(db, ['bsc', 'polygon'])).map((r) => r.id)).toEqual([]);
    await reopen(bsc);
    expect((await pendingPayoutQueue(db, ['bsc', 'polygon'])).map((r) => r.id)).toEqual([bsc]);
    await reopen(pol);
    expect((await pendingPayoutQueue(db, ['bsc'])).map((r) => r.id)).toEqual([bsc]);
  });

  it('лимит прохода не обойти: 7 заявок, потолок — `limit`', async () => {
    const db = await freshDb();
    for (let i = 0; i < 7; i += 1) {
      await reservedWithdrawal(db, `w${i}`, `p${i}`, 'bsc');
    }
    expect((await pendingPayoutQueue(db, ['bsc'])).length).toBe(PAYOUT_RUN_LIMIT);
    expect((await pendingPayoutQueue(db, ['bsc'], 3)).length).toBe(3);
    // потолок запроса: `limit: 1000` превращается в 50, а не в «сколько есть»;
    // нулевой и отрицательный лимит не превращаются в «бесконечно» и в SQL-ошибку
    expect((await pendingPayoutQueue(db, ['bsc'], 1000)).length).toBe(7);
    expect((await pendingPayoutQueue(db, ['bsc'], 0)).length).toBe(1);
    expect((await pendingPayoutQueue(db, ['bsc'], -5)).length).toBe(1);
  });

  it('порядок — старые первыми, чтобы очередь нельзя было вечно отодвигать', async () => {
    const db = await freshDb();
    const old = await reservedWithdrawal(db, 'w_old', 'u1', 'bsc');
    const fresh = await reservedWithdrawal(db, 'w_new', 'u2', 'bsc');
    await db.prepare('UPDATE pay_withdrawals SET decided_at = ? WHERE id = ?').bind(T0 - 10_000, old).run();
    await db.prepare('UPDATE pay_withdrawals SET decided_at = ? WHERE id = ?').bind(T0, fresh).run();
    expect((await pendingPayoutQueue(db, ['bsc'], 2)).map((r) => r.id)).toEqual([old, fresh]);
  });
});

describe('потолок ставки газа по цепям', () => {
  it('Polygon стоит дороже: общий лимит в 20 gwei убивал бы каждую выплату', () => {
    expect(maxGasPriceWei('bsc', '')).toBe(20n * GWEI);
    expect(maxGasPriceWei('polygon', '')).toBe(300n * GWEI);
  });

  it(`значения из \`PAY_MAX_GAS_PRICE_WEI\` перекрывают обе сети, мусор — нет`, () => {
    expect(maxGasPriceWei('polygon', '45000000000')).toBe(45n * GWEI);
    for (const junk of ['0', '', '-5', '1e9', 'on', '  ', '1.5', 'x'.repeat(30)]) {
      expect(maxGasPriceWei('polygon', junk)).toBe(300n * GWEI);
      expect(maxGasPriceWei('bsc', junk)).toBe(20n * GWEI);
    }
  });
});

describe('автомат выплат: флаги и отказы', () => {
  it('без `PAY_AUTORUN` очередь стоит, хотя выплаты включены', async () => {
    const db = await freshDb();
    const id = await reservedWithdrawal(db, 'w1', 'u1', 'bsc');
    const env = envWith({ PAY_AUTORUN: 'off' }, db);
    const report = await runEvmPayoutQueue(env, { now: T0 });
    expect(report.stopped).toBe('autorun_disabled');
    expect(report.attempted).toBe(0);
    const row = await db.prepare('SELECT status FROM pay_withdrawals WHERE id = ?').bind(id).first<{ status: string }>();
    expect(row?.status).toBe('reserved');
  });

  it('подтверждённый вручную проход может отправлять при PAY_AUTORUN=off', async () => {
    const hotWallet = await hot();
    const db = await freshDb();
    const id = await reservedWithdrawal(db, 'w-manual', 'u-manual', 'bsc');
    const env = envWith({ PAY_AUTORUN: 'off', PAY_HOT_ADDRESS: hotWallet.address }, db);
    const n = node({ usdt: { [hotWallet.address]: 100_000_000 }, gas: { [hotWallet.address]: 10n ** 18n } });

    const report = await runEvmPayoutQueue(env, {
      now: T0, manual: true, deps: { rpc: n.rpc, signer: signer(hotWallet.privateKey) },
    });
    expect(report).toMatchObject({ stopped: '', attempted: 1, sent: 1, failed: 0 });
    expect(n.sent).toHaveLength(1);
    expect((await db.prepare('SELECT status FROM pay_withdrawals WHERE id = ?').bind(id)
      .first<{ status: string }>())?.status).toBe('broadcasting');
  });

  it('стоп-флаг блокирует direct EVM send и весь проход без RPC/подписи', async () => {
    const hotWallet = await hot();
    const db = await freshDb();
    const id = await reservedWithdrawal(db, 'w-stop', 'u-stop', 'bsc');
    await setPayoutsStop(db, true, 'operator stop', T0);
    const env = envWith({ PAY_HOT_ADDRESS: hotWallet.address }, db);
    const n = node({ usdt: { [hotWallet.address]: 100_000_000 }, gas: { [hotWallet.address]: 10n ** 18n } });
    const stub = signer(hotWallet.privateKey);

    const direct = await sendOneEvmPayout(env, chainSpecFor(env, 'bsc', payFlags(env)), {
      id, address: RECIPIENT, amountMicro: 10_000_000, attempt: 1,
    }, T0, payFlags(env), { rpc: n.rpc, signer: stub });
    expect(direct).toMatchObject({ ok: false, code: 'payouts_stopped', http: 409 });
    const report = await runEvmPayoutQueue(env, { now: T0, deps: { rpc: n.rpc, signer: stub } });
    expect(report).toMatchObject({ stopped: 'payouts_stopped', attempted: 0, sent: 0 });
    expect(stub.calls).toBe(0);
    expect(n.sent).toHaveLength(0);
    expect((await db.prepare('SELECT status FROM pay_withdrawals WHERE id = ?').bind(id)
      .first<{ status: string }>())?.status).toBe('reserved');
  });

  it('выключенные выплаты и отсутствие кошелька/Signer называются отдельно', async () => {
    const db = await freshDb();
    await reservedWithdrawal(db, 'w1', 'u1', 'bsc');
    expect((await runEvmPayoutQueue(envWith({ PAYOUTS_ENABLED: 'off' }, db))).stopped).toBe('payouts_disabled');
    expect((await runEvmPayoutQueue(envWith({ PAY_HOT_ADDRESS: '' }, db))).stopped).toBe('hot_wallet_missing');
    expect((await runEvmPayoutQueue(envWith({ SIGNER_TOKEN: '' }, db))).stopped).toBe('signer_not_configured');
    // опечатка в списке сетей: «половина рельса живая» не означает «платим по живой»
    expect((await runEvmPayoutQueue(envWith({ PAY_EVM_CHAINS: 'bnb,polygn' }, db))).stopped).toContain('chains:');
  });

  it('мёртвая сеть останавливает проход, а не хоронит заявки', async () => {
    const hotWallet = await hot();
    const db = await freshDb();
    const a = await reservedWithdrawal(db, 'w_a', 'u1', 'bsc');
    const b = await reservedWithdrawal(db, 'w_b', 'u2', 'bsc');
    const env = envWith({ PAY_HOT_ADDRESS: hotWallet.address }, db);
    const n = node({ dead: true });

    const report = await runEvmPayoutQueue(env, {
      now: T0, deps: { rpc: n.rpc, signer: signer(hotWallet.privateKey) },
    });
    expect(report.stopped).toBe('rail:rpc_unreachable');
    expect(report.attempted).toBe(1);
    expect(report.sent).toBe(0);
    // вторая заявка даже не тронута
    const status = async (id: string) => (await db.prepare('SELECT status, txid FROM pay_withdrawals WHERE id = ?')
      .bind(id).first<{ status: string; txid: string | null }>());
    expect(await status(a)).toMatchObject({ status: 'reserved', txid: null });
    expect(await status(b)).toMatchObject({ status: 'reserved', txid: null });
    // попыток нет: `failed` без возврата — это потерянные деньги, их не плодим
    expect((await db.prepare('SELECT COUNT(*) AS c FROM pay_payouts').first<number>('c')) ?? 0).toBe(0);
    // след в журнале есть
    expect((await db.prepare("SELECT COUNT(*) AS c FROM pay_audit_log WHERE action = 'payout_send_failed'").first<number>('c'))).toBe(1);
  });

  it('пустой кошелёк — не остановка: очередь идёт дальше и ждёт пополнения', async () => {
    const hotWallet = await hot();
    const db = await freshDb();
    await reservedWithdrawal(db, 'w1', 'u1', 'bsc');
    await reservedWithdrawal(db, 'w2', 'u2', 'bsc');
    const env = envWith({ PAY_HOT_ADDRESS: hotWallet.address }, db);
    // USDC на кошельке нет вовсе
    const n = node({ usdt: {}, gas: { [hotWallet.address]: 10n ** 18n } });

    const report = await runEvmPayoutQueue(env, { now: T0, deps: { rpc: n.rpc, signer: signer(hotWallet.privateKey) } });
    expect(report.stopped).toBe('');
    expect(report.attempted).toBe(2);
    expect(report.blocked).toBe(2);
    expect(report.sent).toBe(0);
    expect(report.rows.map((r) => r.code)).toEqual(['hot_wallet_insufficient_usdt', 'hot_wallet_insufficient_usdt']);
    expect((await signer(hotWallet.privateKey)).calls).toBe(0);
    const statuses = await db.prepare('SELECT status, txid FROM pay_withdrawals').all<{ status: string; txid: string | null }>();
    expect((statuses.results ?? []).map((r) => r.status)).toEqual(['reserved', 'reserved']);
  });

  it('Signer не ответил — подписи нет, nonce освобождён, проход встанет', async () => {
    const hotWallet = await hot();
    const db = await freshDb();
    const id = await reservedWithdrawal(db, 'w1', 'u1', 'bsc', 20_000_000);
    const env = envWith({ PAY_HOT_ADDRESS: hotWallet.address }, db);
    const n = node({ usdt: { [hotWallet.address]: 100_000_000 }, gas: { [hotWallet.address]: 10n ** 18n } });

    const report = await runEvmPayoutQueue(env, {
      now: T0, deps: { rpc: n.rpc, signer: signer(hotWallet.privateKey, { refuse: 'signer_unreachable' }) },
    });
    expect(report.failed).toBe(1);
    expect(report.stopped).toBe('rail:signer_unreachable');
    expect((await db.prepare('SELECT status FROM pay_withdrawals WHERE id = ?').bind(id).first<{ status: string }>())?.status).toBe('reserved');
    // замок снят: следующая отправка не встанет на занятый nonce
    expect(await db.prepare('SELECT idem_key FROM pay_operations WHERE scope = ?').bind(NONCE_SCOPE).first()).toBeNull();
  });
});

describe('отправка одной выплаты', () => {
  it('успех: txid в заявке, попытка в журнале, резерв не задваивается', async () => {
    const hotWallet = await hot();
    const db = await freshDb();
    const id = await reservedWithdrawal(db, 'w1', 'u1', 'bsc', 20_000_000);
    const before = await payBalanceMicro(db, 'u1');
    const env = envWith({ PAY_HOT_ADDRESS: hotWallet.address }, db);
    const n = node({ usdt: { [hotWallet.address]: 100_000_000 }, gas: { [hotWallet.address]: 10n ** 18n }, nonce: 41 });
    const stub = signer(hotWallet.privateKey);

    const result = await sendOneEvmPayout(env, chainSpecFor(env, 'bsc', payFlags(env)), {
      id, address: RECIPIENT, amountMicro: 20_000_000, attempt: 1,
    }, T0, payFlags(env), { rpc: n.rpc, signer: stub });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.nonce).toBe(41);
    // txid у нас без `0x`: `pay_payouts.txid` сверяется с `bytesToHex(keccak256(...))`,
  // и `markBroadcast` принимает ровно 64 шестнадцатеричных символа.
  expect(result.txid).toMatch(/^[0-9a-f]{64}$/);
    expect(result.withdrawal.status).toBe('broadcasting');
    expect(result.explorer).toContain(result.txid);
    // подпись ставилась один раз, и тело ушло в сеть тоже один раз
    expect(stub.calls).toBe(1);
    expect(n.sent.length).toBe(1);
    // списание было одним (на `reserve`), отправка ничего не списывает повторно
    expect(await payBalanceMicro(db, 'u1')).toBe(before);
    const attempt = await db.prepare('SELECT attempt, txid, result FROM pay_payouts WHERE withdrawal_id = ?').bind(id).first<{ attempt: number; txid: string; result: string }>();
    expect(attempt?.attempt).toBe(1);
    expect(attempt?.result).toBe('broadcast');
    // Замок на nonce НЕ снимается после успешной отправки: `nonce` в EVM — число
    // монотонное и не повторяется, поэтому строка в `pay_operations` это журнал
    // «этот номер уже занят», а не блокировка на будущее (следующая выплата
    // возьмёт 42, и конфликтовать ей не с чем). Снимаем замок только при отказе —
    // там номер реально не ушёл и его отдадут повтору.
    expect((await db.prepare('SELECT idem_key FROM pay_operations WHERE scope = ?').bind(NONCE_SCOPE).first<{ idem_key: string }>())?.idem_key)
      .toBe(nonceKey(CHAIN_ID, hotWallet.address, 41));
  });

  it('чужой хеш-ответ RPC не теряет intent: попытка остаётся в безопасном broadcasting', async () => {
    const hotWallet = await hot();
    const db = await freshDb();
    const id = await reservedWithdrawal(db, 'w1', 'u1', 'bsc', 20_000_000);
    const env = envWith({ PAY_HOT_ADDRESS: hotWallet.address }, db);
    const n = node({ usdt: { [hotWallet.address]: 100_000_000 }, gas: { [hotWallet.address]: 10n ** 18n }, lyingHash: true });

    const result = await sendOneEvmPayout(env, chainSpecFor(env, 'bsc', payFlags(env)), {
      id, address: RECIPIENT, amountMicro: 20_000_000, attempt: 1,
    }, T0, payFlags(env), { rpc: n.rpc, signer: signer(hotWallet.privateKey) });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('broadcast_pending');
    if (!result.ok) expect(result.message).toContain('tx_hash_mismatch');
    // Сеть могла принять транзакцию, хотя ответила чужим хешем: сохраняем наш
    // вычисленный txid и raw bytes, чтобы cron мог повторить только тот же tx.
    const intent = await db.prepare('SELECT status, txid, raw_tx FROM pay_evm_payout_intents WHERE withdrawal_id = ?')
      .bind(id).first<{ status: string; txid: string; raw_tx: string }>();
    expect(intent?.status).toBe('prepared');
    expect(intent?.txid).toMatch(/^[0-9a-f]{64}$/);
    expect(intent?.raw_tx).toMatch(/^0x/);
    expect((await db.prepare('SELECT status, txid FROM pay_withdrawals WHERE id = ?').bind(id).first<{ status: string; txid: string | null }>()))
      .toMatchObject({ status: 'broadcasting', txid: intent?.txid });
  });

  it('при неопределённом RPC-ответе cron повторяет тот же raw tx и тот же nonce', async () => {
    const hotWallet = await hot();
    const db = await freshDb();
    const id = await reservedWithdrawal(db, 'w-timeout', 'u-timeout', 'bsc', 20_000_000);
    const env = envWith({ PAY_HOT_ADDRESS: hotWallet.address }, db);
    const n = node({ usdt: { [hotWallet.address]: 100_000_000 }, gas: { [hotWallet.address]: 10n ** 18n }, nonce: 41 });
    const uncertainRpc = {
      ...n.rpc,
      sendRawTransaction: async (rawTx: string) => {
        n.sent.push(rawTx);
        throw new EvmRpcError('rpc_timeout');
      },
    } as EvmRpc;
    const first = await sendOneEvmPayout(env, chainSpecFor(env, 'bsc', payFlags(env)), {
      id, address: RECIPIENT, amountMicro: 20_000_000, attempt: 1,
    }, T0, payFlags(env), { rpc: uncertainRpc, signer: signer(hotWallet.privateKey) });
    expect(first).toMatchObject({ ok: false, code: 'broadcast_pending' });
    if (!first.ok) expect(first.message).toContain('rpc_timeout');
    const intent = await db.prepare('SELECT txid, raw_tx, status FROM pay_evm_payout_intents WHERE withdrawal_id = ?')
      .bind(id).first<{ txid: string; raw_tx: string; status: string }>();
    expect(intent?.status).toBe('prepared');
    expect(n.sent).toHaveLength(1);

    // Даже provisional receipt (в том числе status=0) означает «не отправлять
    // повторно сейчас»: confirmation pass должен дождаться глубины/reorg.
    const includedRpc = { ...n.rpc, transactionReceipt: async () => ({ status: false, blockNumber: 100 }) } as EvmRpc;
    const included = await resumeEvmPayoutIntents(db, includedRpc, 'bsc', T0 + 61_000);
    expect(included).toMatchObject({ checked: 1, rebroadcast: 0, pending: 1 });
    expect(n.sent).toHaveLength(1);

    // Если receipt пропал из-за reorg, cron снова отправляет только сохранённые
    // байты — тот же txid и nonce, подпись не вызывается повторно.
    const recovered = await resumeEvmPayoutIntents(db, n.rpc, 'bsc', T0 + 122_000);
    expect(recovered).toMatchObject({ checked: 1, rebroadcast: 1, pending: 0 });
    expect(n.sent).toHaveLength(2);
    expect(n.sent[1]).toBe(n.sent[0]);
    expect((await db.prepare('SELECT status FROM pay_evm_payout_intents WHERE withdrawal_id = ?')
      .bind(id).first<{ status: string }>())?.status).toBe('broadcast');
    expect((await db.prepare('SELECT status, txid FROM pay_withdrawals WHERE id = ?')
      .bind(id).first<{ status: string; txid: string }>())).toMatchObject({ status: 'broadcasting', txid: intent?.txid });
  });

  it('две параллельные отправки одной заявки получают одну подпись и одну транзакцию', async () => {
    const hotWallet = await hot();
    const db = await freshDb();
    const id = await reservedWithdrawal(db, 'w-race', 'u-race', 'bsc', 20_000_000);
    const env = envWith({ PAY_HOT_ADDRESS: hotWallet.address }, db);
    const n = node({ usdt: { [hotWallet.address]: 100_000_000 }, gas: { [hotWallet.address]: 10n ** 18n }, nonce: 41 });
    const stub = signer(hotWallet.privateKey);
    const [a, b] = await Promise.all([1, 2].map((attempt) => sendOneEvmPayout(
      env, chainSpecFor(env, 'bsc', payFlags(env)), { id, address: RECIPIENT, amountMicro: 20_000_000, attempt },
      T0 + attempt, payFlags(env), { rpc: n.rpc, signer: stub },
    )));
    expect([a, b].filter((r) => r.ok)).toHaveLength(1);
    expect([a, b].filter((r) => !r.ok && r.code === 'payout_in_progress')).toHaveLength(1);
    expect(stub.calls).toBe(1);
    expect(n.sent).toHaveLength(1);
  });

  it('зависший signing claim истекает до broadcast и освобождает nonce', async () => {
    const hotWallet = await hot();
    const db = await freshDb();
    const id = await reservedWithdrawal(db, 'w-stale', 'u-stale', 'bsc');
    const claimId = 'old-claim';
    const nonce = 41;
    const key = nonceKey(CHAIN_ID, hotWallet.address, nonce);
    await db.prepare(
      `INSERT INTO pay_evm_payout_intents
         (withdrawal_id, attempt, claim_id, chain, chain_id, owner, contract, recipient,
          amount_micro, reserved_gas_wei, nonce, nonce_key, status, created_at, updated_at)
       VALUES (?, 1, ?, 'bsc', ?, ?, ?, ?, 10000000, '1', ?, ?, 'signing', ?, ?)`
    ).bind(id, claimId, CHAIN_ID, hotWallet.address, TEST_USDC_CONTRACT, RECIPIENT, nonce, key, T0, T0).run();
    await db.prepare(
      `INSERT INTO pay_operations (scope, idem_key, request_hash, created_at)
       VALUES (?, ?, ?, ?)`
    ).bind(NONCE_SCOPE, key, `payout:${id}:${claimId}`, T0).run();

    const recovered = await resumeEvmPayoutIntents(db, node().rpc, 'bsc', T0 + 5 * 60_000 + 1);
    expect(recovered.expired).toBe(1);
    expect(await db.prepare('SELECT withdrawal_id FROM pay_evm_payout_intents WHERE withdrawal_id = ?').bind(id).first()).toBeNull();
    expect(await db.prepare('SELECT idem_key FROM pay_operations WHERE scope = ? AND idem_key = ?')
      .bind(NONCE_SCOPE, key).first()).toBeNull();
    expect((await db.prepare('SELECT status FROM pay_withdrawals WHERE id = ?').bind(id).first<{ status: string }>())?.status)
      .toBe('reserved');
  });

  it('занятый nonce = 502 `nonce_busy`, а не `internal`, и заявка цела', async () => {
    const hotWallet = await hot();
    const db = await freshDb();
    const id = await reservedWithdrawal(db, 'w1', 'u1', 'bsc', 20_000_000);
    const env = envWith({ PAY_HOT_ADDRESS: hotWallet.address }, db);
    const n = node({ usdt: { [hotWallet.address]: 100_000_000 }, gas: { [hotWallet.address]: 10n ** 18n }, nonce: 41 });
    // занимаем все три номера, которые автомат пробует (41, 42, 43)
    for (let i = 0; i < 3; i += 1) {
      await db.prepare(
        `INSERT INTO pay_operations (scope, idem_key, user_id, request_hash, response, created_at)
         VALUES (?, ?, NULL, '', '', ?)`,
      ).bind(NONCE_SCOPE, nonceKey(CHAIN_ID, hotWallet.address, 41 + i), T0).run();
    }

    const result = await sendOneEvmPayout(env, chainSpecFor(env, 'bsc', payFlags(env)), {
      id, address: RECIPIENT, amountMicro: 20_000_000, attempt: 1,
    }, T0, payFlags(env), { rpc: n.rpc, signer: signer(hotWallet.privateKey) });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('nonce_busy');
    expect(result.http).toBe(502);
    expect((await db.prepare('SELECT status FROM pay_withdrawals WHERE id = ?').bind(id).first<{ status: string }>())?.status)
      .toBe('reserved');
  });

  it('дорогой газ отсекается до подписи', async () => {
    const hotWallet = await hot();
    const db = await freshDb();
    await reservedWithdrawal(db, 'w1', 'u1', 'bsc', 20_000_000);
    const env = envWith({ PAY_HOT_ADDRESS: hotWallet.address }, db);
    const n = node({ fee: 21n * GWEI });
    const stub = signer(hotWallet.privateKey);

    const report = await runEvmPayoutQueue(env, { now: T0, deps: { rpc: n.rpc, signer: stub } });
    expect(report.rows[0]?.code).toBe('gas_price_too_high');
    expect(report.stopped).toBe('rail:gas_price_too_high');
    expect(stub.calls).toBe(0);
    // Polygon с тем же лимитом по умолчанию платит: 30–100 gwei для него норма,
    // и 20 gwei на обе сети означали бы «мы сами себе отказали» на каждой заявке.
    const polId = await reservedWithdrawal(db, 'w_pol', 'u2', 'polygon', 20_000_000);
    const pol = node({
      nodeId: 80_002, decimals: 6, fee: 60n * GWEI,
      usdt: { [hotWallet.address]: 100_000_000 }, gas: { [hotWallet.address]: 10n ** 18n },
    });
    const envPol = envWith({ PAY_HOT_ADDRESS: hotWallet.address, PAY_CHAIN: 'polygon' }, db);
    const res = await sendOneEvmPayout(envPol, chainSpecFor(envPol, 'polygon', payFlags(envPol)), {
      id: polId, address: RECIPIENT, amountMicro: 20_000_000, attempt: 1,
    }, T0, payFlags(envPol), { rpc: pol.rpc, signer: signer(hotWallet.privateKey) });
    expect(res.ok ? { ok: true, status: res.withdrawal.status } : { ok: false, code: res.code }).toEqual({ ok: true, status: 'broadcasting' });
  });

  it('чужой адрес получателя — 422, и до сети не дошло', async () => {
    const hotWallet = await hot();
    const db = await freshDb();
    const id = await reservedWithdrawal(db, 'w1', 'u1', 'bsc', 20_000_000);
    const env = envWith({ PAY_HOT_ADDRESS: hotWallet.address }, db);
    const n = node({ usdt: { [hotWallet.address]: 100_000_000 } });
    const stub = signer(hotWallet.privateKey);

    const result = await sendOneEvmPayout(env, chainSpecFor(env, 'bsc', payFlags(env)), {
      id, address: 'TQ8f1n2k3m4n5o6p7q8r9s0t1u2v3w4x5y', amountMicro: 20_000_000, attempt: 1,
    }, T0, payFlags(env), { rpc: n.rpc, signer: stub });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('bad_destination_chain');
    expect(result.http).toBe(422);
    expect(stub.calls).toBe(0);
    expect(n.sent.length).toBe(0);
  });
});

describe('отчёт прохода', () => {
  it('одна строка на заявку и причина остановки — то, что читает оператор', async () => {
    const hotWallet = await hot();
    const db = await freshDb();
    await reservedWithdrawal(db, 'w1', 'u1', 'bsc');
    const env = envWith({ PAY_HOT_ADDRESS: hotWallet.address }, db);
    const report = await runEvmPayoutQueue(env, {
      now: T0, deps: { rpc: node({ usdt: {} }).rpc, signer: signer(hotWallet.privateKey) },
    });
    const text = formatPayoutQueueReport(report);
    expect(text).toContain('проход завершён');
    expect(text).toContain('нечем платить 1');
    expect(text).toContain('bsc');
  });
});
