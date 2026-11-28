// Смены обхода миров в cron.
//
// Проверяем то, из-за чего это вообще сделали: мир должен попадать в одну и ту
// же смену (иначе «смена 2» сегодня — это другие игроки, чем вчера), суммарно за
// сутки каждый мир будится ровно `24 / shifts` раз, и зависший мир не утаскивает
// за собой весь обход.
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PING_SHIFTS, MAX_PING_SHIFTS, PING_CONCURRENCY, pingShifts, runPings, shiftOf, worldsForShift,
} from '../../src/ops/pings';

describe('WORLD_PING_SHIFTS', () => {
  it('мусор и пусто = значение по умолчанию, 1 = прежнее поведение', () => {
    expect(pingShifts(undefined)).toBe(DEFAULT_PING_SHIFTS);
    expect(pingShifts('')).toBe(DEFAULT_PING_SHIFTS);
    expect(pingShifts('0')).toBe(DEFAULT_PING_SHIFTS);
    expect(pingShifts('-3')).toBe(DEFAULT_PING_SHIFTS);
    expect(pingShifts('нет')).toBe(DEFAULT_PING_SHIFTS);
    expect(pingShifts('1')).toBe(1);
  });

  it('дробь округляется вниз, потолок — 24 (больше смен, чем часов в сутках, нельзя)', () => {
    expect(pingShifts('5.9')).toBe(5);
    expect(pingShifts('99')).toBe(MAX_PING_SHIFTS);
  });
});

describe('смены', () => {
  it('мир всегда в одной и той же смене', () => {
    for (let i = 0; i < 50; i += 1) {
      expect(shiftOf('world-42', 4)).toBe(shiftOf('world-42', 4));
    }
    expect(shiftOf('anything', 1)).toBe(0);
  });

  it('разные миры разложены по всем сменам, а не все в нулевую', () => {
    const ids = Array.from({ length: 400 }, (_, i) => `w-${i}`);
    const counts = [0, 0, 0, 0];
    for (const id of ids) counts[shiftOf(id, 4)] += 1;
    expect(counts.every((c) => c > 40)).toBe(true);
  });

  it('за сутки каждый мир будится ровно 24 / shifts раз', () => {
    const ids = Array.from({ length: 200 }, (_, i) => `w-${i}`);
    const woken = new Map(ids.map((id) => [id, 0]));
    for (let hour = 0; hour < 24; hour += 1) {
      for (const id of worldsForShift(ids, 4, hour)) woken.set(id, (woken.get(id) ?? 0) + 1);
    }
    for (const id of ids) expect(woken.get(id)).toBe(6);
  });

  it('shifts = 1 будит все миры каждый час (как было раньше)', () => {
    const ids = ['a', 'b', 'c'];
    expect(worldsForShift(ids, 1, 7)).toEqual(ids);
  });

  it('часы за пределами суток не ломают арифметику', () => {
    const ids = Array.from({ length: 60 }, (_, i) => `w-${i}`);
    expect(worldsForShift(ids, 4, 28).length).toBe(worldsForShift(ids, 4, 4).length);
    expect(worldsForShift(ids, 4, -1).length).toBe(worldsForShift(ids, 4, 23).length);
  });

  it('смены не пересекаются и вместе покрывают все миры', () => {
    const ids = Array.from({ length: 80 }, (_, i) => `w-${i}`);
    const all = [0, 1, 2, 3].flatMap((shift) => worldsForShift(ids, 4, shift));
    expect(all).toHaveLength(ids.length);
    expect(new Set(all).size).toBe(ids.length);
  });
});

describe('runPings', () => {
  it('будит все миры и считает успех', async () => {
    const touched: string[] = [];
    const out = await runPings(['a', 'b', 'c'], async (id) => { touched.push(id); }, { now: () => 0 });
    expect(out).toEqual({ ok: 3, failed: 0, skipped: 0 });
    expect(touched.sort()).toEqual(['a', 'b', 'c']);
  });

  it('ошибка одного мира не отменяет остальные', async () => {
    const out = await runPings(
      ['a', 'b', 'c'],
      async (id) => { if (id === 'b') throw new Error('изолят висит'); },
      { now: () => 0 },
    );
    expect(out).toEqual({ ok: 2, failed: 1, skipped: 0 });
  });

  it('просроченный дедлайн: ни один мир не будится, и это видно в отчёте', async () => {
    let calls = 0;
    const out = await runPings(['a', 'b'], async () => { calls += 1; }, {
      deadlineAt: 10, now: () => 20,
    });
    expect(calls).toBe(0);
    expect(out.ok).toBe(0);
    expect(out.skipped).toBe(2);
  });

  it('обход останавливается на середине по дедлайну, а не висит до конца списка', async () => {
    const ids = Array.from({ length: 500 }, (_, i) => `w-${i}`);
    let clock = 0;
    let calls = 0;
    const out = await runPings(ids, async () => {
      calls += 1;
      clock += 5;
      // Каждый пинг «съедает» время: дедлайн наступит на середине списка.
    }, { concurrency: 1, deadlineAt: 1_200, now: () => clock });
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThan(ids.length);
    expect(out.ok + out.skipped).toBe(ids.length);
  });

  it('не держит в одновременнее, чем разрешено', async () => {
    let live = 0;
    let peak = 0;
    await runPings(
      Array.from({ length: 60 }, (_, i) => `w-${i}`),
      async () => {
        live += 1;
        peak = Math.max(peak, live);
        await Promise.resolve();
        live -= 1;
      },
      { concurrency: PING_CONCURRENCY, now: () => 0 },
    );
    expect(peak).toBeLessThanOrEqual(PING_CONCURRENCY);
  });

  it('зависший мир снимается по таймауту, обход идёт дальше', async () => {
    const out = await runPings(
      ['slow', 'fast'],
      (id) => new Promise<void>((resolve) => { if (id === 'fast') resolve(); }),
      { concurrency: 1, timeoutMs: 1, now: () => 0 },
    );
    expect(out.failed).toBe(1);
    expect(out.ok).toBe(1);
  });
});
