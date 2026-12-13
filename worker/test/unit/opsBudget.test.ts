// Бюджет запросов и режимы бережливости.
//
// Смысл теста: сервер должен уходить в деградацию ПРЕЖДЕ, чем Cloudflare
// отдаст ошибку 1027. И деградация не должна задевать то, без чего сайт нельзя
// ни открыть, ни оплатить.
import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_DAILY_REQUEST_BUDGET as LIMIT, DEFAULT_DAILY_WORK_BUDGET, MODE_THRESHOLDS,
  consumeRequest, dailyBudget, ensureOpsSchema, flushUsage, isBlocked, modeForLoad, modeForUsed,
  peekBudget, resetCounterForTests, resetOpsSchemaForTests, routeClass, secondsUntilReset,
  utcDay, workBudget,
} from '../../src/ops/budget';
import { makeD1 } from '../helpers/d1';

const DAY = Date.UTC(2026, 10, 17, 12, 0, 0);

beforeEach(() => {
  resetCounterForTests();
  resetOpsSchemaForTests();
});

describe('режимы по доле бюджета', () => {
  it('границы режимов считаются от лимита', () => {
    expect(modeForUsed(0, LIMIT)).toBe('full');
    expect(modeForUsed(LIMIT * MODE_THRESHOLDS.thrifty - 1, LIMIT)).toBe('full');
    expect(modeForUsed(LIMIT * MODE_THRESHOLDS.thrifty, LIMIT)).toBe('thrifty');
    expect(modeForUsed(LIMIT * MODE_THRESHOLDS.lite, LIMIT)).toBe('lite');
    expect(modeForUsed(LIMIT * MODE_THRESHOLDS.sleep, LIMIT)).toBe('sleep');
    expect(modeForUsed(LIMIT * 2, LIMIT)).toBe('sleep');
  });

  it('кривое значение лимита не ломает расчёт', () => {
    expect(modeForUsed(-5, LIMIT)).toBe('full');
    expect(modeForUsed(50, 0)).toBe('full'); // 50 из 100 000 по умолчанию
  });

  it('бюджет из конфигурации: пусто или мусор — 100 000', () => {
    expect(dailyBudget(undefined)).toBe(LIMIT);
    expect(dailyBudget('')).toBe(LIMIT);
    expect(dailyBudget('0')).toBe(LIMIT);
    expect(dailyBudget('-1')).toBe(LIMIT);
    expect(dailyBudget('abc')).toBe(LIMIT);
    expect(dailyBudget('250000')).toBe(250_000);
  });
});

describe('что можно отключить', () => {
  it('деньги, вход, админка и статус — никогда', () => {
    for (const path of ['/health', '/ops/status', '/admin/pay', '/auth/login', '/pay/purchase']) {
      expect(routeClass(path)).toBe('critical');
      expect(isBlocked('sleep', 'critical')).toBe(false);
    }
  });

  it('витрины — первыми', () => {
    for (const path of ['/market', '/guild', '/season', '/social', '/ledger', '/pool.json', '/minigame']) {
      expect(routeClass(path)).toBe('heavy');
    }
    expect(isBlocked('full', 'heavy')).toBe(false);
    expect(isBlocked('thrifty', 'heavy')).toBe(false);
    expect(isBlocked('lite', 'heavy')).toBe(true);
  });

  it('игровые действия живут до sleep', () => {
    expect(routeClass('/me')).toBe('normal');
    expect(routeClass('/claim')).toBe('normal');
    expect(routeClass('/expeditions/start')).toBe('normal');
    expect(isBlocked('lite', 'normal')).toBe(false);
    expect(isBlocked('sleep', 'normal')).toBe(true);
  });

  it('thrifty ничего не блокирует — только экономит', () => {
    for (const klass of ['critical', 'heavy', 'normal'] as const) {
      expect(isBlocked('thrifty', klass)).toBe(false);
    }
  });
});

describe('сброс лимита', () => {
  it('UTC-день и ожидание до полуночи', () => {
    const at2359 = Date.UTC(2026, 10, 17, 23, 59, 0);
    expect(utcDay(at2359)).toBe('2026-11-17');
    expect(secondsUntilReset(at2359)).toBe(60);
    expect(secondsUntilReset(Date.UTC(2026, 10, 17, 0, 0, 0))).toBe(86_400);
    // Никогда не ноль: Retry-After: 0 означал бы «пробуй сразу», а лимит не сброшен.
    expect(secondsUntilReset(Date.UTC(2026, 10, 17, 23, 59, 59, 999))).toBe(1);
  });
});

describe('учёт запросов', () => {
  it('копит в памяти и сбрасывает пачкой в D1', async () => {
    const { db } = makeD1();
    const first = await consumeRequest(db, DAY, LIMIT);
    expect(first.used).toBe(1);
    expect(first.mode).toBe('full');

    for (let i = 0; i < 24; i += 1) await consumeRequest(db, DAY + i, LIMIT);

    // До сброса в D1 могло не дойти, но счётчик в памяти уже видит всё.
    const state = await peekBudget(db, DAY, LIMIT);
    expect(state.used).toBeGreaterThanOrEqual(25);

    await flushUsage(db, DAY);
    const row = await db.prepare('SELECT requests FROM ops_usage WHERE day = ?')
      .bind(utcDay(DAY)).first<number>('requests');
    expect(Number(row)).toBe(25);
  });

  it('сброс не удваивает уже записанное', async () => {
    const { db } = makeD1();
    for (let i = 0; i < 20; i += 1) await consumeRequest(db, DAY + i, LIMIT);
    await flushUsage(db, DAY);
    await flushUsage(db, DAY); // второй сброс подряд: накопленного нет
    const row = await db.prepare('SELECT requests FROM ops_usage WHERE day = ?')
      .bind(utcDay(DAY)).first<number>('requests');
    expect(Number(row)).toBe(20);
  });

  it('новый день начинается с нуля', async () => {
    const { db } = makeD1();
    for (let i = 0; i < 20; i += 1) await consumeRequest(db, DAY + i, LIMIT);
    await flushUsage(db, DAY);

    const nextDay = DAY + 86_400_000;
    const state = await consumeRequest(db, nextDay, LIMIT);
    expect(state.used).toBe(1);
    expect(state.day).toBe(utcDay(nextDay));
  });

  it('доходит до sleep и сообщает, сколько осталось', async () => {
    const { db } = makeD1();
    const limit = 10;
    let state = await consumeRequest(db, DAY, limit);
    for (let i = 0; i < 9; i += 1) state = await consumeRequest(db, DAY + i, limit);

    expect(state.used).toBe(10);
    expect(state.mode).toBe('sleep');
    expect(state.remaining).toBe(0);
  });

  it('действие и запрос — разные линейки: пачка из 10 операций стоит 1 запрос', async () => {
    const { db } = makeD1();
    // Как это считает воркер: `/batch` списывает 1 запрос и 0 действий, а
    // каждая операция внутри — 0 запросов и 1 действие.
    await consumeRequest(db, DAY, 100, 100, { requests: 1, work: 0 });
    let state = await consumeRequest(db, DAY, 100, 100, { requests: 0, work: 1 });
    for (let i = 0; i < 9; i += 1) {
      state = await consumeRequest(db, DAY + i, 100, 100, { requests: 0, work: 1 });
    }
    expect(state.used).toBe(1);
    expect(state.work).toBe(10);
    expect(state.mode).toBe('full');
    // До деградации по действиям далеко: лимит 100, использовано 10.
    expect(state.workLimit).toBe(100);
  });

  it('действия кончились раньше запросов — режим считается по действиям', async () => {
    const { db } = makeD1();
    let state = await consumeRequest(db, DAY, 1000, 10, { requests: 1, work: 0 });
    for (let i = 0; i < 10; i += 1) {
      state = await consumeRequest(db, DAY + i, 1000, 10, { requests: 0, work: 1 });
    }
    // Десять действий из десяти = 100 %, хотя запросов — один из тысячи.
    expect(state.used).toBe(1);
    expect(state.mode).toBe('sleep');
  });

  it('оба счётчика доезжают до D1 одной записью', async () => {
    const { db } = makeD1();
    await ensureOpsSchema(db);
    for (let i = 0; i < 5; i += 1) await consumeRequest(db, DAY + i, 1000, 1000, { requests: 1, work: 4 });
    await flushUsage(db, DAY);
    const row = await db.prepare('SELECT requests, work FROM ops_usage WHERE day = ?')
      .bind(utcDay(DAY)).first<{ requests: number; work: number }>();
    expect(row).toMatchObject({ requests: 5, work: 20 });
  });

  it('база без колонки work чинится на ходу, а не роняет счётчик', async () => {
    const { db, raw } = makeD1();
    // Ровно то, что лежит на проде после миграции 0012: таблицы со `work` нет.
    raw.exec(`CREATE TABLE ops_usage (
      day TEXT PRIMARY KEY, requests INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
    )`);
    raw.exec(`INSERT INTO ops_usage (day, requests, updated_at) VALUES ('2026-11-17', 7, 1)`);
    resetOpsSchemaForTests();
    await ensureOpsSchema(db);
    const state = await consumeRequest(db, DAY, 1000, 1000, { requests: 1, work: 3 });
    expect(state.used).toBe(8);
    expect(state.work).toBe(3);
  });
});

describe('бюджет действий и режим по худшему счётчику', () => {
  it('мусор и пусто = 100 000, как у запросов', () => {
    expect(workBudget(undefined)).toBe(DEFAULT_DAILY_WORK_BUDGET);
    expect(workBudget('')).toBe(DEFAULT_DAILY_WORK_BUDGET);
    expect(workBudget('нет')).toBe(DEFAULT_DAILY_WORK_BUDGET);
    expect(workBudget('250000')).toBe(250000);
  });

  it('режим — худшая из двух долей', () => {
    expect(modeForLoad(10, LIMIT, 10, LIMIT)).toBe('full');
    // Запросы на 10 %, действия на 96 % → sleep, хотя до лимита запросов далеко.
    expect(modeForLoad(LIMIT * 0.1, LIMIT, LIMIT * 0.96, LIMIT)).toBe('sleep');
    expect(modeForLoad(LIMIT * 0.7, LIMIT, 0, LIMIT)).toBe('thrifty');
    expect(modeForLoad(0, LIMIT, LIMIT * 0.85, LIMIT)).toBe('lite');
  });

  it('peek видит действия, накопленные в памяти изолята', async () => {
    const { db } = makeD1();
    await ensureOpsSchema(db);
    for (let i = 0; i < 6; i += 1) await consumeRequest(db, DAY + i, 1000, 1000, { requests: 0, work: 3 });
    const state = await peekBudget(db, DAY, 1000, 1000);
    expect(state.used).toBe(0);
    expect(state.work).toBe(18);
  });

  it('сломанная база не мешает считать и не бросает', async () => {
    const broken = {
      prepare: () => { throw new Error('d1_down'); },
    } as unknown as D1Database;
    const state = await consumeRequest(broken, DAY, LIMIT);
    expect(state.mode).toBe('full');
    expect(state.used).toBe(0);
  });
});
