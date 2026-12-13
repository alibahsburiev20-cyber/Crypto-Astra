// Повторный apply D1 должен быть либо data-safe, либо fail-closed.
//
// Прод деплоится из браузера, поэтому таблицы создаёт код (`ensurePaySchema`,
// `ensurePoolSchema`), а журнал `d1_migrations` может отставать. Это не означает,
// что безопасно вслепую запускать весь backlog: migrations 0008/0010 теперь
// останавливают replay на chain-aware схеме до перестройки; историю и схему надо
// сверить отдельно. Ни один тест здесь не подключается к Cloudflare.
//
// Здесь три стража:
//   1) в self-healing миграциях каждый CREATE объявлен с `IF NOT EXISTS`;
//   2) повторный прогон безопасного поднабора не меняет схему и не теряет строки;
//   3) 0008/0010 на уже chain-aware схеме останавливаются ДО перестройки —
//      сеть EVM-адреса по самому `0x…` восстановить нельзя.
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { PAY_PARTIAL_INDEXES, PAY_STATEMENTS, PAY_TRIGGERS } from '../../src/pay/schema';

const DIR = new URL('../../migrations/d1/', import.meta.url);
const FILES = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
/**
 * Это список миграций, которые runtime создаёт сам или чью форму он поддерживает.
 * 0008/0010 — first-run преобразования legacy-схем без `chain`; при replay на
 * любой chain-aware форме они отказывают и требуют сверки D1 migration journal.
 */
const SELF_HEALED = [
  '0006_pool.sql', '0007_astra_pay.sql', '0008_pay_addresses_chain.sql',
  '0009_pay_addresses_polygon.sql', '0010_pay_withdrawals_chain.sql',
  // Доступы админки: `ensureAdminSchema` создаёт те же таблицы в рантайме, значит
  // и «CREATE с IF NOT EXISTS», и «второй прогон ничего не меняет» обязательны.
  '0011_admin_accounts.sql',
  // Журнал сборов: `ensurePaySchema` создаёт `pay_sweeps` в рантайме — те же права.
  '0012_pay_sweeps.sql',
];

function sqlOf(files: string[] = FILES): string {
  return files.map((f) => readFileSync(new URL(f, DIR), 'utf8')).join('\n');
}

/** Снимок схемы: имя + нормализованный SQL каждого объекта. */
function snapshot(db: DatabaseSync): string[] {
  return db
    .prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => {
      const row = r as { type: string; name: string; sql: string };
      // SQLite при ALTER TABLE RENAME может обрамить имя таблицы кавычками;
      // пробелы/комментарии/кавычки идентификаторов не меняют структуру DDL.
      const sql = String(row.sql)
        .replace(/--[^\n]*/g, ' ')
        .replace(/"([A-Za-z_][A-Za-z0-9_]*)"/g, '$1')
        .replace(/\s+/g, ' ')
        .replace(/\s+\)/g, ')')
        .trim();
      return `${row.type}|${row.name}|${sql}`;
    });
}

describe('миграции D1: replay safety', () => {
  it('каждый CREATE в файлах миграций — IF NOT EXISTS', () => {
    const offenders: string[] = [];
    for (const file of SELF_HEALED) {
      const text = readFileSync(new URL(file, DIR), 'utf8');
      for (const line of text.split('\n')) {
        if (!/^CREATE\s/i.test(line.trim())) continue;
        if (!/\bIF NOT EXISTS\b/i.test(line)) offenders.push(`${file}: ${line.trim()}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('повторный прогон безопасных миграций не меняет схему и не теряет данные', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(sqlOf(SELF_HEALED));
    const before = snapshot(db);

    db.exec(`INSERT INTO pay_ledger (id, user_id, asset, delta, reason, source_ref, idem_key, prev_hash, hash, created_at)
             VALUES ('pl_1', 'u1', 'USDT', 1000000, 'deposit', 's1', 'k1', '', 'h1', 1)`);

    // 0008 и 0010 отдельно проверяются на legacy-форме ниже. На chain-aware
    // форме обе rebuild-миграции fail-closed и не входят в replay-поднабор.
    const guarded = new Set(['0008_pay_addresses_chain.sql', '0010_pay_withdrawals_chain.sql']);
    const replayable = SELF_HEALED.filter((f) => !guarded.has(f));
    expect(() => db.exec(sqlOf(replayable))).not.toThrow();

    expect(snapshot(db)).toEqual(before);
    expect(db.prepare('SELECT COUNT(*) AS c FROM pay_ledger').get()).toEqual({ c: 1 });
  });

  it('0008 на старой базе переносит строки, повторный прогон отказывает без изменений', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(sqlOf(['0006_pool.sql', '0007_astra_pay.sql']));
    db.prepare(`INSERT INTO pay_addresses (id, user_id, address, hex, derivation_index, active, last_scanned_ts, created_at)
                VALUES ('a1', 'u1', 'TTTT', '41aa', 7, 1, 12345, 999)`).run();

    db.exec(readFileSync(new URL('0008_pay_addresses_chain.sql', DIR), 'utf8'));
    const after = db.prepare('SELECT * FROM pay_addresses').all();
    expect(after).toEqual([{
      id: 'a1', user_id: 'u1', chain: 'tron', address: 'TTTT', hex: '41aa',
      derivation_index: 7, active: 1, last_scanned_ts: 12345, created_at: 999,
    }]);

    // При повторе колонка chain уже есть; migration должна fail-closed, а не
    // перестраивать таблицу по одному лишь формату адреса.
    const before = snapshot(db);
    db.exec('SAVEPOINT replay_0008');
    try {
      expect(() => db.exec(readFileSync(new URL('0008_pay_addresses_chain.sql', DIR), 'utf8')))
        .toThrow(/0008 refused: pay_addresses already has chain schema/);
    } finally {
      db.exec('ROLLBACK TO replay_0008');
      db.exec('RELEASE replay_0008');
    }
    expect(snapshot(db)).toEqual(before);
    expect(db.prepare('SELECT * FROM pay_addresses').all()).toEqual(after);
  });

  it('0008 отказывает до перестройки на Polygon-схеме и сохраняет адреса', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(sqlOf(['0006_pool.sql', '0007_astra_pay.sql']));
    db.exec(`
      INSERT INTO pay_addresses (id, user_id, address, hex, derivation_index, active, last_scanned_ts, created_at)
        VALUES ('a_tron_1', 'u_tron_1', 'TAddressOne', '41aa01', 1, 1, 10, 100),
               ('a_tron_2', 'u_tron_2', 'TAddressTwo', '41aa02', 2, 1, 20, 200),
               ('a_bsc', 'u_bsc', '0x${'11'.repeat(20)}', '${'11'.repeat(20)}', 3, 1, 30, 300);
    `);
    // Model the reported live v3 state: runtime has upgraded address chains
    // (including the Polygon CHECK), but withdrawals still predate migration 0010.
    db.exec(sqlOf(['0008_pay_addresses_chain.sql', '0009_pay_addresses_polygon.sql', '0011_admin_accounts.sql']));
    db.prepare(`INSERT INTO pay_addresses
      (id, user_id, chain, address, hex, derivation_index, active, last_scanned_ts, created_at)
      VALUES ('a_polygon', 'u_polygon', 'polygon', ?, ?, 4, 1, 40, 400)`)
      .run(`0x${'22'.repeat(20)}`, '22'.repeat(20));
    expect(db.prepare('PRAGMA table_info(pay_withdrawals)').all().some((row) => (row as { name: string }).name === 'chain'))
      .toBe(false);

    const before = db.prepare(
      'SELECT id, user_id, chain, address, hex, derivation_index, active, last_scanned_ts, created_at FROM pay_addresses ORDER BY id',
    ).all();
    expect(before).toHaveLength(4);
    const beforeSchema = snapshot(db);

    // Wrangler rolls back a failed migration file before proceeding no further.
    // Model that per-file transaction: the guard must stop 0008 before DROP,
    // ALTER, or any address rewrite. This is a local SQLite fixture only.
    db.exec('SAVEPOINT replay_0008');
    try {
      expect(() => db.exec(readFileSync(new URL('0008_pay_addresses_chain.sql', DIR), 'utf8')))
        .toThrow(/0008 refused: pay_addresses already has chain schema/);
    } finally {
      db.exec('ROLLBACK TO replay_0008');
      db.exec('RELEASE replay_0008');
    }

    expect(snapshot(db)).toEqual(beforeSchema);
    expect(db.prepare(
      'SELECT id, user_id, chain, address, hex, derivation_index, active, last_scanned_ts, created_at FROM pay_addresses ORDER BY id',
    ).all()).toEqual(before);
    expect(db.prepare('SELECT chain, COUNT(*) AS n FROM pay_addresses GROUP BY chain ORDER BY chain').all())
      .toEqual([{ chain: 'bsc', n: 1 }, { chain: 'polygon', n: 1 }, { chain: 'tron', n: 2 }]);
    expect(db.prepare('PRAGMA table_info(pay_withdrawals)').all().some((row) => (row as { name: string }).name === 'chain'))
      .toBe(false);
  });

  it('0010 отказывает до перестройки и сохраняет Polygon-выплату', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(sqlOf(['0007_astra_pay.sql', '0010_pay_withdrawals_chain.sql']));
    db.prepare(`INSERT INTO pay_withdrawals
      (id, user_id, address, chain, amount_micro, fee_micro, status, idem_key, created_at)
      VALUES ('w_polygon', 'u_polygon', ?, 'polygon', 500000, 0, 'requested', 'idem_polygon', 500)`)
      .run(`0x${'33'.repeat(20)}`);
    const before = db.prepare('SELECT id, user_id, address, chain, amount_micro, status FROM pay_withdrawals').all();

    db.exec('SAVEPOINT replay_0010');
    try {
      expect(() => db.exec(readFileSync(new URL('0010_pay_withdrawals_chain.sql', DIR), 'utf8')))
        .toThrow(/0010 refused: pay_withdrawals already has chain schema/);
    } finally {
      db.exec('ROLLBACK TO replay_0010');
      db.exec('RELEASE replay_0010');
    }

    expect(db.prepare('SELECT id, user_id, address, chain, amount_micro, status FROM pay_withdrawals').all())
      .toEqual(before);
    expect(before).toEqual([{
      id: 'w_polygon', user_id: 'u_polygon', address: `0x${'33'.repeat(20)}`,
      chain: 'polygon', amount_micro: 500000, status: 'requested',
    }]);
  });

  it('код рантайма и миграции дают одну и ту же схему денег', () => {
    // Прод-путь: таблицы создал `ensurePaySchema`, потом доехали миграции.
    const runtimeFirst = new DatabaseSync(':memory:');
    for (const s of PAY_STATEMENTS) runtimeFirst.exec(s);
    for (const s of PAY_PARTIAL_INDEXES) runtimeFirst.exec(s);
    for (const s of PAY_TRIGGERS) runtimeFirst.exec(s);
    const migrationChain = ['0007_astra_pay.sql', '0008_pay_addresses_chain.sql', '0009_pay_addresses_polygon.sql',
      '0010_pay_withdrawals_chain.sql', '0012_pay_sweeps.sql', '0013_evm_send_intents.sql',
      '0014_pay_deposit_metadata.sql'];
    // Runtime уже создаёт Polygon-capable форму; не replay-им на ней 0008,
    // которая намеренно откажет, если журнал миграций отстал. 0012–0013 —
    // additive объекты; 0014 сравниваем на чистой миграционной цепочке ниже,
    // поскольку это отдельное преобразование данных и chain-scoped ключей.
    expect(() => runtimeFirst.exec(sqlOf(['0012_pay_sweeps.sql', '0013_evm_send_intents.sql']))).not.toThrow();

    // Эталон: чистая база поднимается полным порядком миграций.
    const migrationOnly = new DatabaseSync(':memory:');
    migrationOnly.exec(sqlOf(migrationChain));

    const payOnly = (db: DatabaseSync) => snapshot(db).filter((line) => line.includes('|pay_'));
    expect(payOnly(runtimeFirst)).toEqual(payOnly(migrationOnly));
  });
});
