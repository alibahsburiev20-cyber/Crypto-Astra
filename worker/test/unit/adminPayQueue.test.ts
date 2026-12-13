// Маршрут «отправить очередь выплат» и сеть в плане сбора.
//
// Здесь проверяется не арифметика выплат (её покрывает `payEvmPayoutQueue`), а
// права, порядок гейтов и обещания интерфейса: помощник не должен подходить к
// подписи, пустая очередь — не выглядеть как «успех», а план сбора — не
// строиться на ноде другой цепи, чем та, что выбрал оператор.
import { beforeEach, describe, expect, it } from 'vitest';
import { adminTestDb } from '../helpers/adminDb';
import { adminPaySend, adminPaySendQueue, adminPaySweepPlan, adminPayWithdrawal } from '../../src/routes/pay';
import { errorResponse } from '../../src/http/response';
import { createAdminInvite } from '../../src/admin/accounts';
import { resetAdminSchemaForTests } from '../../src/admin/schema';
import { ensurePaySchema, resetPaySchemaForTests } from '../../src/pay/schema';
import { PAYOUT_RUN_LIMIT } from '../../src/pay/evm/payoutSend';
import { setPayoutsStop } from '../../src/pay/reconcile';
import type { Env } from '../../src/env';

const ADMIN_TOKEN = 'test-admin-token-for-unit-32ch';
const T0 = Date.now();
const HOT = '0x1111111111111111111111111111111111111111';

function build(opts: { payouts?: boolean; payments?: boolean; chain?: string } = {}) {
  const { db } = adminTestDb([{ id: 'player-1', email: 'pilot@example.com', worldId: 'w1' }], [], T0);
  const env = {
    DB: db,
    ADMIN_TOKEN,
    PAYMENTS_ENABLED: opts.payments === false ? 'off' : 'on',
    PAYOUTS_ENABLED: opts.payouts === false ? 'off' : 'on',
    PAY_AUTORUN: 'off',
    PAY_HOT_ADDRESS: HOT,
    PAY_NETWORK: 'nile',
    PAY_CHAIN: opts.chain ?? 'tron',
    PAY_EVM_CHAINS: 'bsc,polygon',
  } as unknown as Env;
  return { env, db };
}

const req = (path: string, init: RequestInit = {}) => new Request(`https://astra.example${path}`, init);
const ownerHeaders = (extra: Record<string, string> = {}) => ({ 'X-Admin-Token': ADMIN_TOKEN, ...extra });

async function call(handler: (request: Request, env: Env) => Promise<Response>, request: Request, env: Env) {
  try {
    return await handler(request, env);
  } catch (e) {
    return errorResponse(e);
  }
}

const post = (env: Env, body: Record<string, unknown>, headers: Record<string, string> = ownerHeaders()) =>
  call(adminPaySendQueue, req('/admin/pay/send/queue', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }), env);
const sendOne = (env: Env, body: Record<string, unknown> = { id: 'wd_missing' }) =>
  call(adminPaySend, req('/admin/pay/send', {
    method: 'POST', headers: { ...ownerHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }), env);
const withdrawalAction = (env: Env, body: Record<string, unknown>) =>
  call(adminPayWithdrawal, req('/admin/pay/withdrawal', {
    method: 'POST', headers: { ...ownerHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }), env);

beforeEach(() => { resetAdminSchemaForTests(); resetPaySchemaForTests(); });

describe('доступ к очереди выплат', () => {
  it('помощнику — 403 owner_only: очередь двигает только владелец', async () => {
    const { env, db } = build();
    await ensurePaySchema(db);
    const invite = await createAdminInvite(db, {
      label: 'Помощник', grantLimit: 5000, days: 7, note: 'тест', actor: 'owner', now: T0,
    });
    const res = await post(env, { dryRun: true }, { 'X-Admin-Key': invite.key });
    expect(res.status).toBe(403);
    expect((await res.json() as { error: string }).error).toBe('owner_only');
  });

  it('выключенные выплаты — 503 payouts_disabled, и это после общего флага', async () => {
    expect((await post(build({ payments: false }).env, { dryRun: true })).status).toBe(503);
    const res = await post(build({ payouts: false }).env, { dryRun: true });
    expect(res.status).toBe(503);
    expect((await res.json() as { error: string }).error).toBe('payouts_disabled');
  });

  it('одиночная ручная отправка подчиняется общему и payout-флагам', async () => {
    const { env, db } = build({ payments: false });
    await ensurePaySchema(db);
    const overallOff = await sendOne(env);
    expect(overallOff.status).toBe(503);
    expect((await overallOff.json() as { error: string }).error).toBe('payments_disabled');

    const second = build({ payouts: false });
    resetPaySchemaForTests();
    await ensurePaySchema(second.db);
    // Оба отказа возвращаются до чтения заявки/обращения к RPC.
    const payoutsOff = await sendOne(second.env);
    expect(payoutsOff.status).toBe(503);
    expect((await payoutsOff.json() as { error: string }).error).toBe('payouts_disabled');
  });

  it('стоп-флаг блокирует ручную выплату и просмотр очереди', async () => {
    const { env, db } = build();
    await ensurePaySchema(db);
    await setPayoutsStop(db, true, 'unit test', T0);

    const one = await sendOne(env);
    expect(one.status).toBe(409);
    expect((await one.json() as { error: string }).error).toBe('payouts_stopped');

    const preview = await post(env, { dryRun: true });
    expect(preview.status).toBe(200);
    expect((await preview.json() as { queue: unknown[] }).queue).toEqual([]);
    const queue = await post(env, { dryRun: false, confirm: 'PAY' });
    expect(queue.status).toBe(409);
    expect((await queue.json() as { error: string }).error).toBe('payouts_stopped');
  });

  it('ручной fail после txid остаётся pending и не возвращает резерв', async () => {
    const { env, db } = build();
    await ensurePaySchema(db);
    const id = 'wd_pending_broadcast';
    await db.prepare(
      `INSERT INTO pay_withdrawals
         (id, user_id, address, chain, amount_micro, fee_micro, status, idem_key, created_at, txid)
       VALUES (?, 'player-1', ?, 'bsc', 1000000, 0, 'broadcasting', ?, ?, ?)`,
    ).bind(id, HOT, `wd-${id}`, T0, 'ab'.repeat(32)).run();

    const res = await withdrawalAction(env, { id, action: 'fail', reason: 'RPC timeout' });
    expect(res.status).toBe(503);
    expect((await res.json() as { error: string }).error).toBe('broadcast_pending');
    expect((await db.prepare('SELECT status, txid FROM pay_withdrawals WHERE id = ?').bind(id)
      .first<{ status: string; txid: string }>())).toEqual({ status: 'broadcasting', txid: 'ab'.repeat(32) });
    expect(await db.prepare('SELECT COUNT(*) AS c FROM pay_ledger').first<number>('c')).toBe(0);
  });

  it('просмотр пустой очереди — 200 со списком и словом подтверждения', async () => {
    const { env, db } = build();
    await ensurePaySchema(db);
    const res = await post(env, { dryRun: true });
    expect(res.status).toBe(200);
    const data = await res.json() as { dryRun: boolean; confirm: string; runLimit: number; queue: unknown[]; flags: Record<string, boolean> };
    expect(data.dryRun).toBe(true);
    expect(data.confirm).toBe('PAY');
    expect(data.runLimit).toBe(PAYOUT_RUN_LIMIT);
    expect(data.queue).toEqual([]);
    // `autorun` админ обязан видеть: без него непонятно, почему очередь стоит сама
    expect(data.flags).toMatchObject({ payouts: true, autorun: false });
  });

  it('без слова — 400 confirm_required, пустая очередь — 409, а не «ok»', async () => {
    const { env, db } = build();
    await ensurePaySchema(db);
    const noWord = await post(env, { dryRun: false });
    expect(noWord.status).toBe(400);
    expect((await noWord.json() as { error: string }).error).toBe('confirm_required');
    // Порядок принципиален: сначала «ты подтвердил?», потом «а есть ли что» —
    // иначе «нажал отправить, сервер сказал ok» на пустой очереди.
    const empty = await post(env, { dryRun: false, confirm: 'PAY' });
    expect(empty.status).toBe(409);
    expect((await empty.json() as { error: string }).error).toBe('payout_queue_empty');
  });

  it('заявка другой цепи в очередь не попадает: TRON платит своим путём', async () => {
    const { env, db } = build();
    await ensurePaySchema(db);
    // заявка в `reserved` на TRON — в EVM-очередь её брать нельзя
    await db.prepare(
      `INSERT INTO pay_withdrawals (id, user_id, address, chain, amount_micro, fee_micro, status, idem_key, created_at, decided_at)
       VALUES ('wd_tron_only', 'player-1', 'TJustATronAddressThatNeverGotSent1', 'tron', 10000000, 0, 'reserved', 'wdk-tron', ?, ?)`,
    ).bind(T0 - 1000, T0 - 900).run();
    const res = await post(env, { dryRun: true });
    const data = await res.json() as { queue: unknown[] };
    expect(data.queue).toEqual([]);
  });
});

describe('план сбора: сеть и исполнитель', () => {
  const plan = (env: Env, query = '') => call(adminPaySweepPlan, req(`/admin/pay/sweep/plan${query}`, {
    headers: ownerHeaders(),
  }), env);

  it('сеть в запросе обязана быть понятна: `?chain=nope` — 400 bad_chain', async () => {
    const { env, db } = build({ chain: 'bsc' });
    await ensurePaySchema(db);
    const res = await plan(env, '?chain=nope');
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toBe('bad_chain');
  });

  it('TRON: план есть, исполнителя нет — и это сказано в ответе', async () => {
    const { env, db } = build({ chain: 'tron' });
    await ensurePaySchema(db);
    const res = await plan(env);
    expect(res.status).toBe(200);
    const data = await res.json() as { executor: { wired: boolean; code: string; chains: string[] } };
    expect(data.executor).toMatchObject({ wired: false, code: 'tron_sweep_not_wired' });
    expect(data.executor.chains).toEqual(['bsc', 'polygon']);
  });

  it('EVM-план без RPC — 503 chain_not_configured, а не 500 из неперехваченной ошибки', async () => {
    const { env, db } = build({ chain: 'bsc' });
    await ensurePaySchema(db);
    const res = await plan(env, '?chain=polygon');
    expect(res.status).toBe(503);
    expect((await res.json() as { error: string }).error).toBe('chain_not_configured');
  });
});
