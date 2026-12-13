// Схема Astra Pay Core: таблицы `pay_*`.
//
// Канон — миграции `worker/migrations/d1/0007_astra_pay.sql` (создаёт) и
// `0008_pay_addresses_chain.sql` (перестраивает `pay_addresses` под сеть).
// Здесь тот же DDL,
// но идемпотентный (`IF NOT EXISTS`), потому что прод деплоится из браузера:
// `wrangler d1 migrations apply --remote` оттуда не запустить. На уже
// мигрированной базе эти запросы — no-op.
//
// Денежная шкала — целые USD-credit micro (1 USD = 1 000 000). Исторические
// USDT-записи остаются неизменными; фактический токен и сеть новых депозитов
// добавляются отдельно в pay_deposit_metadata, без переписывания append-only ledger.
//
// Основные инварианты, зашитые в схему:
//   * один адрес на пару «игрок + цепь» (UNIQUE `(user_id, chain)`) и один
//     `derivation_index` на весь мир; адрес не «на вечность», а «на цепь»:
//     при переезде сети игрок получает второй, а первый остаётся видимым
//     монитору старой цепи, пока на нём есть деньги;
//   * один открытый счёт на игрока (частичный UNIQUE-индекс по `status='open'`);
//   * один открытый цикл пула (частичный UNIQUE-индекс по `status='open'`);
//   * одно событие блокчейна — одна строка (`PRIMARY KEY (chain, txid, event_index)`);
//   * `pay_ledger` и `pay_audit_log` нельзя изменить или удалить (триггеры);
//   * повтор операции не удваивает учёт: `idem_key` UNIQUE / `PRIMARY KEY (scope, idem_key)`.

// 1 — схема «один адрес на игрока вообще»; 2 — адрес привязан к сети
// (`pay_addresses.chain`): игроки могут иметь по одному адресу на цепь;
// 3 — сеть вторая (Polygon): `pay_addresses.chain` принимает `polygon` (миграция
// 0009), и у заявки на выплату есть СВОЯ сеть (`pay_withdrawals.chain`, 0010) —
// платить надо туда, куда просили, а не туда, что включено сейчас. Версия 4
// добавляет долговечные EVM-отправки: подписанная транзакция фиксируется в D1
// ДО RPC broadcast, чтобы повторить можно было ровно те же байты, не второй перевод.
// Версия 6 добавляет цепь в идентичность события и неизменяемые метаданные
// фактического токена/сети. Исторические строки и хеши pay_ledger не меняются.
export const PAY_SCHEMA_VERSION = 6;

/** Имена таблиц. Используются в тестах, сверке и админке. */
export const PAY_TABLES = [
  'pay_addresses',
  'pay_invoices',
  'pay_chain_blocks',
  'pay_chain_events',
  'pay_deposits',
  'pay_deposit_metadata',
  'pay_tron_address_scans',
  'pay_ledger',
  'pay_products',
  'pay_entitlements',
  'pay_pool_cycles',
  'pay_withdrawals',
  'pay_payouts',
  'pay_sweeps',
  'pay_evm_payout_intents',
  'pay_evm_sweep_intents',
  'pay_treasury',
  'pay_operations',
  'pay_audit_log',
  'pay_chain_cursor',
] as const;

/** Форма таблицы; имя параметром, потому что перестройка строит её как `_new`. */
function payAddressesDdl(table: string): string {
  return `CREATE TABLE IF NOT EXISTS ${table} (
     id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL,
     chain TEXT NOT NULL DEFAULT 'tron' CHECK (chain IN ('tron', 'bsc', 'polygon')),
     address TEXT NOT NULL UNIQUE,
     hex TEXT NOT NULL UNIQUE,
     derivation_index INTEGER NOT NULL UNIQUE,
     active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
     last_scanned_ts INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL)`;
}

export const PAY_ADDRESSES_DDL = payAddressesDdl('pay_addresses');


/**
 * Что делает код, если застал `pay_addresses` старой формы. Совпадает с
 * миграцией 0008; отдельно держим, чтобы тест мог сверить форму таблицы,
 * собранной из этих же строк, с таблицей после `d1 migrations apply`.
 */
export const PAY_ADDRESSES_REBUILD: string[] = [
  // Мусорное имя `_new` снимаем: перестройка обязана идти против ЧИСТОЙ
  // заготовки, иначе leftover от чьей-то прерванной миграции стал бы «новой»
  // таблицей.
  'DROP TABLE IF EXISTS pay_addresses_new',
  payAddressesDdl('pay_addresses_new'),
  // Копия идёт ДО удаления: если что-то пойдёт не так, `batch` откатит всё.
  // `INSERT` без `OR IGNORE` — при любом конфликте падает вся транзакция, а не
  // «тихо потеряла строку».
  // Форму сети угадываем по префиксу адреса: `0x…` — EVM, `T…` — TRON. Какая
  // именно EVM-сеть была активна, из старых строк не восстановить, и это не
  // важно: `polygon` в CHECK появилась уже вместе с polygon-адресами, а строки
  // из старого CHECK не бывают polygon по определению.
  `INSERT INTO pay_addresses_new (
       id, user_id, chain, address, hex, derivation_index, active, last_scanned_ts, created_at)
     SELECT id, user_id,
            CASE WHEN address LIKE '0x%' THEN 'bsc' ELSE 'tron' END,
            address, hex, derivation_index, active, last_scanned_ts, created_at
       FROM pay_addresses`,
  'DROP TABLE pay_addresses',
  'ALTER TABLE pay_addresses_new RENAME TO pay_addresses',
  'CREATE UNIQUE INDEX IF NOT EXISTS ux_pay_addresses_user_chain ON pay_addresses (user_id, chain)',
  'CREATE INDEX IF NOT EXISTS idx_pay_addresses_active ON pay_addresses (active, created_at)',
];

export const PAY_STATEMENTS: string[] = [
  // 1. Депозитные адреса. Внутри одной цепи адрес выдаётся один раз и навсегда:
  // менять адрес — значит терять депозиты, отправленные на старый. `chain` —
  // сеть, к которой адрес относится: он же и ответ на вопрос «что делать при
  // переезде» (выдать адрес новой цепи, старый не трогать). DEFAULT 'tron' —
  // компромисс с прошлым: старые строки, скопированные миграцией 0008, — ровно
  // TRON-овские.
  PAY_ADDRESSES_DDL,
  'CREATE UNIQUE INDEX IF NOT EXISTS ux_pay_addresses_user_chain ON pay_addresses (user_id, chain)',
  'CREATE INDEX IF NOT EXISTS idx_pay_addresses_active ON pay_addresses (active, created_at)',

  // 2. Счета на оплату. Сумма фиксируется при выставлении: игрок платит ровно её.
  `CREATE TABLE IF NOT EXISTS pay_invoices (
     id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL,
     product_id TEXT,
     amount_micro INTEGER NOT NULL CHECK (amount_micro > 0),
     status TEXT NOT NULL DEFAULT 'open'
       CHECK (status IN ('open', 'paid', 'expired', 'cancelled', 'manual')),
     address TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL,
     paid_at INTEGER,
     deposit_txid TEXT)`,

  // 3. Обработанные блоки: курсор монитора. Пропуск высоты — авария, а не норма.
  // 4а. Курсоры сканеров: с какого блока смотреть дальше. Отдельно от адресов,
  // потому что EVM-сканер идёт диапазоном блоков и сразу по всем адресам, а не
  // «по одному адресу по времени».
  `CREATE TABLE IF NOT EXISTS pay_chain_cursor (
     chain TEXT NOT NULL,
     contract TEXT NOT NULL,
     height INTEGER NOT NULL DEFAULT 0,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (chain, contract))`,

  `CREATE TABLE IF NOT EXISTS pay_chain_blocks (
     height INTEGER PRIMARY KEY,
     block_id TEXT NOT NULL,
     parent_id TEXT NOT NULL DEFAULT '',
     solidified_at INTEGER,
     processed_at INTEGER NOT NULL)`,

  // 4. События токена. Цепь входит в ключ: одинаковые txid/logIndex в двух EVM
  // сетях — разные переводы. `raw` хранит исходный ответ индексатора.
  `CREATE TABLE IF NOT EXISTS pay_chain_events (
     chain TEXT NOT NULL DEFAULT 'tron' CHECK (chain IN ('tron', 'bsc', 'polygon')),
     txid TEXT NOT NULL,
     event_index INTEGER NOT NULL,
     block_height INTEGER NOT NULL,
     block_time INTEGER,
     from_addr TEXT NOT NULL,
     to_addr TEXT NOT NULL,
     contract TEXT NOT NULL,
     amount_micro INTEGER NOT NULL CHECK (amount_micro > 0),
     status TEXT NOT NULL DEFAULT 'success',
     raw TEXT NOT NULL DEFAULT '',
     created_at INTEGER NOT NULL,
     PRIMARY KEY (chain, txid, event_index))`,
  'CREATE INDEX IF NOT EXISTS idx_pay_chain_events_block ON pay_chain_events (block_height)',
  'CREATE INDEX IF NOT EXISTS idx_pay_chain_events_to ON pay_chain_events (to_addr, block_height)',

  // 5. Депозиты: связка события сети с игроком. `credited` без строки в
  // `pay_ledger` невозможен — изменения идут в одной транзакции.
  `CREATE TABLE IF NOT EXISTS pay_deposits (
     id TEXT PRIMARY KEY,
     chain TEXT NOT NULL DEFAULT 'tron' CHECK (chain IN ('tron', 'bsc', 'polygon')),
     txid TEXT NOT NULL,
     event_index INTEGER NOT NULL,
     user_id TEXT NOT NULL,
     address TEXT NOT NULL,
     amount_micro INTEGER NOT NULL CHECK (amount_micro > 0),
     confirmations INTEGER NOT NULL DEFAULT 0,
     status TEXT NOT NULL DEFAULT 'detected'
       CHECK (status IN ('detected', 'confirmed', 'credited', 'manual', 'ignored')),
     credited_at INTEGER,
     created_at INTEGER NOT NULL,
     note TEXT NOT NULL DEFAULT '',
     UNIQUE (chain, txid, event_index))`,
  'CREATE INDEX IF NOT EXISTS idx_pay_deposits_user ON pay_deposits (user_id, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_pay_deposits_status ON pay_deposits (status, created_at)',

  // Фактическая сеть/монета депозита — отдельная immutable-таблица. Это позволяет
  // старому ledger-хешу и CHECK(asset='USDT') остаться byte-for-byte прежними.
  `CREATE TABLE IF NOT EXISTS pay_deposit_metadata (
     txid TEXT NOT NULL,
     event_index INTEGER NOT NULL,
     chain TEXT NOT NULL CHECK (chain IN ('tron', 'bsc', 'polygon')),
     asset TEXT NOT NULL CHECK (asset IN ('USDT', 'USDC')),
     network TEXT NOT NULL DEFAULT '' CHECK (network IN ('', 'nile', 'mainnet')),
     created_at INTEGER NOT NULL,
     PRIMARY KEY (chain, txid, event_index))`,
  // Отдельный «когда опрашивали» не смешивается с `last_scanned_ts`, который
  // остаётся временным курсором событий TronGrid. Иначе пустой адрес занимал бы
  // первые 20 мест в cron навсегда, а поздние старые переводы пропускались бы.
  `CREATE TABLE IF NOT EXISTS pay_tron_address_scans (
     address TEXT PRIMARY KEY,
     last_scanned_at INTEGER NOT NULL)`,

  // 6. Финансовый Ledger: append-only, отдельно от игрового Ledger мира.
  // Баланс содержит долларовую стоимость в USD-credit micro; прежний asset-тег
  // и канонический хеш не меняются ради совместимости исторических строк.
  `CREATE TABLE IF NOT EXISTS pay_ledger (
     id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL,
     asset TEXT NOT NULL DEFAULT 'USDT' CHECK (asset = 'USDT'),
     delta INTEGER NOT NULL CHECK (delta <> 0),
     reason TEXT NOT NULL
       CHECK (reason IN ('deposit', 'purchase', 'payout', 'fee', 'adjust', 'pool', 'sweep')),
     source_ref TEXT NOT NULL DEFAULT '',
     idem_key TEXT NOT NULL UNIQUE,
     prev_hash TEXT NOT NULL DEFAULT '',
     hash TEXT NOT NULL DEFAULT '',
     created_at INTEGER NOT NULL)`,
  'CREATE INDEX IF NOT EXISTS idx_pay_ledger_user ON pay_ledger (user_id, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_pay_ledger_reason ON pay_ledger (reason, created_at)',

  // 7. Товары. Цена — целое число микро-USDT, без скидок и плавающих значений.
  `CREATE TABLE IF NOT EXISTS pay_products (
     id TEXT PRIMARY KEY,
     kind TEXT NOT NULL CHECK (kind IN ('cosmetic', 'premium', 'service')),
     title TEXT NOT NULL,
     price_micro INTEGER NOT NULL CHECK (price_micro > 0),
     catalog_json TEXT NOT NULL DEFAULT '{}',
     enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
     season_id TEXT,
     created_at INTEGER NOT NULL)`,

  // 8. Выдачи купленного. Идемпотентны: одна покупка — одна выдача.
  `CREATE TABLE IF NOT EXISTS pay_entitlements (
     id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL,
     product_id TEXT NOT NULL,
     purchase_id TEXT NOT NULL,
     granted_at INTEGER NOT NULL,
     expires_at INTEGER,
     payload TEXT NOT NULL DEFAULT '{}',
     UNIQUE (user_id, purchase_id))`,

  // 9. Циклы пула в USDT. Available = confirmed_in − reserved − paid − locked.
  `CREATE TABLE IF NOT EXISTS pay_pool_cycles (
     id TEXT PRIMARY KEY,
     period_start INTEGER NOT NULL,
     period_end INTEGER NOT NULL,
     confirmed_in INTEGER NOT NULL DEFAULT 0 CHECK (confirmed_in >= 0),
     ops_reserved INTEGER NOT NULL DEFAULT 0 CHECK (ops_reserved >= 0),
     prize_budget INTEGER NOT NULL DEFAULT 0 CHECK (prize_budget >= 0),
     reserved INTEGER NOT NULL DEFAULT 0 CHECK (reserved >= 0),
     paid INTEGER NOT NULL DEFAULT 0 CHECK (paid >= 0),
     locked INTEGER NOT NULL DEFAULT 0 CHECK (locked >= 0),
     status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
     created_at INTEGER NOT NULL,
     closed_at INTEGER)`,

  // 10. Заявки на выплату. Переходы состояний — только по разрешённой таблице.
  //
  // Колонка `chain` — сеть, в которой игрок просит заплатить, и она же сеть,
  // куда уходит транзакция. Выводить её из текущей конфигурации воркера нельзя:
  // адрес 0x… выглядит одинаково в BNB Chain и в Polygon (семя и индекс те же),
  // и «платим по PAY_CHAIN» означало бы «выплата уехала в другую сеть» — молча,
  // потому что txid настоящий, а баланс списан. DEFAULT 'tron' закрывает строки,
  // созданные до колонки (миграция 0010).
  `CREATE TABLE IF NOT EXISTS pay_withdrawals (
     id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL,
     address TEXT NOT NULL,
     chain TEXT NOT NULL DEFAULT 'tron' CHECK (chain IN ('tron', 'bsc', 'polygon')),
     amount_micro INTEGER NOT NULL CHECK (amount_micro > 0),
     fee_micro INTEGER NOT NULL DEFAULT 0 CHECK (fee_micro >= 0),
     status TEXT NOT NULL DEFAULT 'requested'
       CHECK (status IN ('requested', 'approved', 'reserved', 'broadcasting',
                         'sent', 'confirmed', 'failed', 'manual')),
     idem_key TEXT NOT NULL UNIQUE,
     created_at INTEGER NOT NULL,
     decided_at INTEGER,
     txid TEXT UNIQUE)`,
  'CREATE INDEX IF NOT EXISTS idx_pay_withdrawals_user ON pay_withdrawals (user_id, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_pay_withdrawals_status ON pay_withdrawals (status, created_at)',

  // 11. Попытки подписи и отправки. Новый attempt — только после явного failed/manual.
  `CREATE TABLE IF NOT EXISTS pay_payouts (
     id TEXT PRIMARY KEY,
     withdrawal_id TEXT NOT NULL,
     attempt INTEGER NOT NULL CHECK (attempt >= 1),
     txid TEXT,
     signed_at INTEGER,
     broadcast_at INTEGER,
     solidified_at INTEGER,
     result TEXT NOT NULL DEFAULT '',
     error TEXT NOT NULL DEFAULT '',
     UNIQUE (withdrawal_id, attempt))`,

  // 12. Сбор с депозитных адресов (миграция 0012). Намерение неизменяемо: движется
  // только `status`, `txid` и отметки — иначе «журнал» становится черновиком.
  `CREATE TABLE IF NOT EXISTS pay_sweeps (
     id TEXT PRIMARY KEY,
     chain TEXT NOT NULL CHECK (chain IN ('bsc', 'polygon')),
     address TEXT NOT NULL,
     user_id TEXT,
     derivation_index INTEGER NOT NULL CHECK (derivation_index >= 0),
     contract TEXT NOT NULL,
     destination TEXT NOT NULL,
     amount_micro INTEGER NOT NULL CHECK (amount_micro > 0),
     gas_limit INTEGER NOT NULL CHECK (gas_limit > 0),
     max_fee_wei TEXT NOT NULL DEFAULT '',
     nonce INTEGER,
     txid TEXT,
     status TEXT NOT NULL DEFAULT 'queued'
       CHECK (status IN ('queued', 'broadcasting', 'sent', 'confirmed', 'failed')),
     error TEXT NOT NULL DEFAULT '',
     idem_key TEXT NOT NULL UNIQUE,
     created_at INTEGER NOT NULL,
     decided_at INTEGER)`,
  'CREATE INDEX IF NOT EXISTS idx_pay_sweeps_status ON pay_sweeps (status, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_pay_sweeps_address ON pay_sweeps (chain, address, created_at)',

  // Долговечные EVM-отправки. `signing` — эксклюзивная заявка/сбор, пока
  // Signer готовит подпись. Перед первым сетевым запросом `raw_tx` и `txid`
  // фиксируются здесь; после этого повторы отправляют только те же байты.
  `CREATE TABLE IF NOT EXISTS pay_evm_payout_intents (
     withdrawal_id TEXT PRIMARY KEY,
     attempt INTEGER NOT NULL CHECK (attempt >= 1),
     claim_id TEXT NOT NULL,
     chain TEXT NOT NULL CHECK (chain IN ('bsc', 'polygon')),
     chain_id INTEGER NOT NULL CHECK (chain_id > 0),
     owner TEXT NOT NULL,
     contract TEXT NOT NULL,
     recipient TEXT NOT NULL,
     amount_micro INTEGER NOT NULL CHECK (amount_micro > 0),
     reserved_gas_wei TEXT NOT NULL DEFAULT '0',
     nonce INTEGER,
     nonce_key TEXT,
     txid TEXT UNIQUE,
     raw_tx TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL CHECK (status IN ('signing', 'prepared', 'broadcast', 'confirmed', 'reverted')),
     error TEXT NOT NULL DEFAULT '',
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL)`,
  'CREATE INDEX IF NOT EXISTS idx_pay_evm_payout_intents_status ON pay_evm_payout_intents (chain, status, updated_at)',
  `CREATE TABLE IF NOT EXISTS pay_evm_sweep_intents (
     sweep_id TEXT PRIMARY KEY,
     chain TEXT NOT NULL CHECK (chain IN ('bsc', 'polygon')),
     address TEXT NOT NULL,
     claim_id TEXT NOT NULL,
     nonce INTEGER,
     nonce_key TEXT,
     txid TEXT UNIQUE,
     raw_tx TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL CHECK (status IN ('signing', 'prepared', 'broadcast')),
     error TEXT NOT NULL DEFAULT '',
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     UNIQUE (chain, address))`,
  'CREATE INDEX IF NOT EXISTS idx_pay_evm_sweep_intents_status ON pay_evm_sweep_intents (chain, status, updated_at)',

  // 12b. Казна: фактический баланс берётся только из блокчейна, не из наших расчётов.
  `CREATE TABLE IF NOT EXISTS pay_treasury (
     id TEXT PRIMARY KEY,
     kind TEXT NOT NULL CHECK (kind IN ('hot', 'cold', 'deposit')),
     address TEXT NOT NULL,
     balance_micro INTEGER NOT NULL DEFAULT 0 CHECK (balance_micro >= 0),
     energy INTEGER NOT NULL DEFAULT 0,
     bandwidth INTEGER NOT NULL DEFAULT 0,
     trx_micro INTEGER NOT NULL DEFAULT 0,
     updated_at INTEGER NOT NULL,
     UNIQUE (kind, address))`,

  // 13. Журнал операций: повтор с тем же ключом возвращает прежний ответ.
  `CREATE TABLE IF NOT EXISTS pay_operations (
     scope TEXT NOT NULL,
     idem_key TEXT NOT NULL,
     user_id TEXT,
     request_hash TEXT NOT NULL DEFAULT '',
     response TEXT NOT NULL DEFAULT '',
     created_at INTEGER NOT NULL,
     PRIMARY KEY (scope, idem_key))`,

  // 14. Аудит действий: и админ, и автоматика. Append-only.
  `CREATE TABLE IF NOT EXISTS pay_audit_log (
     id TEXT PRIMARY KEY,
     actor TEXT NOT NULL,
     action TEXT NOT NULL,
     target TEXT NOT NULL DEFAULT '',
     payload TEXT NOT NULL DEFAULT '{}',
     created_at INTEGER NOT NULL)`,
  'CREATE INDEX IF NOT EXISTS idx_pay_audit_log_created ON pay_audit_log (created_at)',
];

export const PAY_TRIGGERS: string[] = [
  `CREATE TRIGGER IF NOT EXISTS pay_ledger_no_update BEFORE UPDATE ON pay_ledger
     BEGIN SELECT RAISE(ABORT, 'pay ledger is append-only'); END`,
  `CREATE TRIGGER IF NOT EXISTS pay_ledger_no_delete BEFORE DELETE ON pay_ledger
     BEGIN SELECT RAISE(ABORT, 'pay ledger is append-only'); END`,
  `CREATE TRIGGER IF NOT EXISTS pay_audit_log_no_update BEFORE UPDATE ON pay_audit_log
     BEGIN SELECT RAISE(ABORT, 'pay audit log is append-only'); END`,
  `CREATE TRIGGER IF NOT EXISTS pay_audit_log_no_delete BEFORE DELETE ON pay_audit_log
     BEGIN SELECT RAISE(ABORT, 'pay audit log is append-only'); END`,
  `CREATE TRIGGER IF NOT EXISTS pay_deposit_metadata_no_update BEFORE UPDATE ON pay_deposit_metadata
     BEGIN SELECT RAISE(ABORT, 'pay deposit metadata is immutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS pay_deposit_metadata_no_delete BEFORE DELETE ON pay_deposit_metadata
     BEGIN SELECT RAISE(ABORT, 'pay deposit metadata is immutable'); END`,
  // Сбор: статусы двигаются, намерение — нет. `UPDATE OF` разрешает править
  // `status`/`txid`/`decided_at` и запрещает менять сумму, адрес, сеть и получателя.
  `CREATE TRIGGER IF NOT EXISTS pay_sweeps_intent_immutable
     BEFORE UPDATE OF chain, address, user_id, derivation_index, contract, destination, amount_micro, idem_key
     ON pay_sweeps
     BEGIN SELECT RAISE(ABORT, 'pay_sweeps intent is immutable'); END`,
];

// Частичные UNIQUE-индексы: «один открытый счёт» и «один открытый цикл пула».
// В миграции они тоже есть — здесь повторяются, чтобы схема была самодостаточной.
export const PAY_PARTIAL_INDEXES: string[] = [
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_pay_invoices_open
     ON pay_invoices (user_id) WHERE status = 'open'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_pay_pool_cycles_open
     ON pay_pool_cycles (status) WHERE status = 'open'`,
];

/**
 * Индекс против ветвления журнала. Вынесен отдельно и создаётся с try/catch
 * специально: если в уже существующей базе форк случился до появления индекса,
 * правильная реакция — «деньги работают, а повреждённый хвост видно в сверке», а
 * не 503 на весь платёжный контур из-за DDL.
 */
export const PAY_CHAIN_INDEXES: string[] = [
  // За данным хешем может следовать ровно одна запись: гонка двух начислений
  // ловится базой, а не «увидеть потом в сверке».
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_pay_ledger_prev ON pay_ledger (prev_hash)`,
];

/** Индексы chain-scoped таблиц создаются после upgrade/rebuild старой схемы. */
export const PAY_DEPOSIT_INDEXES: string[] = [
  'CREATE INDEX IF NOT EXISTS idx_pay_chain_events_chain_block ON pay_chain_events (chain, block_height)',
  'CREATE INDEX IF NOT EXISTS idx_pay_chain_events_chain_to ON pay_chain_events (chain, to_addr, block_height)',
  'CREATE INDEX IF NOT EXISTS idx_pay_deposits_chain_event ON pay_deposits (chain, txid, event_index)',
];

/**
 * Перестройка `pay_addresses` под колонку `chain`.
 *
 * Старая таблица имела `user_id UNIQUE` на уровне таблицы — это «один адрес на
 * игрока вообще», и вторую цепь в такой схеме не разместить (миграция 0007).
 * Инлайн-UNIQUE из SQLite не выбрасывается, поэтому только перестройка. Правила:
 *   * колонки `chain` уже нет нужды ждать — есть: ничего не делаем (обычный путь);
 *   * колонки нет, таблица пуста — пересоздаём как надо, терять нечего;
 *   * колонки нет, строки есть — переносим их, а метку сети берём из формата
 *     адреса (`0x…` существует только в EVM, `T…` — только в TRON). Строки при
 *     этом не «угадываются»: `address`, `hex`, `derivation_index`, курсор и
 *     `active` уходят в новую таблицу как есть, поэтому перенос не может ни
 *     потерять чужой депозит, ни перенумеровать семя.
 *   * но если хоть один адрес нельзя отнести ни к одной из известных сетей —
 *     отказ: это мусор в денежной таблице (ручная правка), и перестраивать базу
 *     вокруг мусора код не имеет права.
 *
 * Почему перестройка вообще разрешена в коде, а не только в миграции: прод
 * деплоится из браузера и `d1 migrations apply` в тот момент может быть недоступен,
 * а отказ здесь означал бы «приём стоит, пока кто-то доберётся до терминала».
 * Пачка идёт через `batch` — в D1 это одна транзакция, так что «таблицу сняли, а
 * новую не создали» невозможно: либо всё, либо прежнее состояние.
 */
export async function upgradePayAddressChains(db: D1Database): Promise<void> {
  type D1Like = {
    prepare(sql: string): {
      run(): Promise<unknown>;
      first<T>(column?: string): Promise<T | null>;
    };
    batch(statements: unknown[]): Promise<unknown>;
  };
  const d = db as unknown as D1Like;
  try {
    await d.prepare('SELECT chain FROM pay_addresses LIMIT 1').first('chain');
    // Колонка есть. Осталось проверить её список значений: `CHECK` в SQLite
    // нельзя ослабить на месте, а без `'polygon'` в нём первая же polygon-строка
    // упала бы `CHECK constraint failed` — то есть игрок получил бы 502 ровно
    // там, где всё «настроено». Читаем определение таблицы; база, где такого
    // запроса нет (мок), отвечает пусто — тогда считаем форму актуальной.
    const ddl = await d.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'pay_addresses'")
      .first<string>('sql')
      .catch(() => null);
    if (typeof ddl !== 'string' || !ddl || /'polygon'/.test(ddl)) return;
    console.error('pay_addresses: CHECK устарел (в списке нет polygon) — перестраиваем таблицу');
  } catch {
    /* нет таблицы или нет колонки — разбираемся ниже */
  }
  // `null` — таблицы нет (её создаст PAY_STATEMENTS этим же прогоном); `0` —
  // она есть и пуста. Различать надо именно так: проверка «на ложность»
  // спутала бы пустую таблицу с отсутствующей и оставила бы базу старой формы
  // навсегда — ровно тот случай, которого переезд боится больше всего.
  const count = await d.prepare('SELECT COUNT(*) AS n FROM pay_addresses').first<number>('n').catch(() => null);
  if (count === null || count === undefined) return;
  if (Number(count) > 0) {
    // «Формат неизвестен» — это не «повесим tron»: непонятную строку нельзя
    // ни перенести, ни удалить без человека.
    const odd = await d
      .prepare("SELECT COUNT(*) AS n FROM pay_addresses WHERE address NOT LIKE '0x%' AND address NOT LIKE 'T%'")
      .first<number>('n')
      .catch(() => null);
    if (Number(odd ?? 0) > 0) {
      throw new Error(`pay_addresses: ${odd} строк(и) с адресом ни в одной известной сети — примените миграцию 0008 вручную`);
    }
  }
  await d.batch(PAY_ADDRESSES_REBUILD.map((sql) => d.prepare(sql)));
}

/**
 * Upgrade event/deposit keys without touching the append-only financial ledger.
 *
 * Older databases used global `(txid, event_index)` uniqueness. The address and
 * known contract identify historical rows; future EVM rows carry their chain
 * explicitly. All table copies happen in one D1 batch, and metadata backfill is
 * insert-only so existing ledger hashes/refs remain unchanged.
 */
export async function upgradePayDepositChains(db: D1Database): Promise<void> {
  type Column = { name: string; pk: number };
  type Index = { name: string; unique: number; partial?: number };
  type IndexColumn = { seqno: number; name: string | null };
  type D1Like = {
    prepare(sql: string): {
      run(): Promise<unknown>;
      all<T>(): Promise<{ results?: T[] }>;
    };
    batch(statements: unknown[]): Promise<unknown>;
  };
  const d = db as unknown as D1Like;
  const columns = async (table: string): Promise<Column[]> => {
    const result = await d.prepare(`PRAGMA table_info(${table})`).all<Column>();
    return result.results ?? [];
  };
  const hasScopedPrimaryKey = (cols: Column[]): boolean =>
    cols.filter((col) => Number(col.pk) > 0)
      .sort((a, b) => Number(a.pk) - Number(b.pk))
      .map((col) => col.name).join(',') === 'chain,txid,event_index';
  // `pay_deposits.id` remains its primary key; event idempotency is a separate
  // UNIQUE constraint. Checking PRAGMA table_info(...).pk for the event columns
  // rebuilt this table on every request and rewrote its rows on every cron pass.
  const hasScopedUniqueKey = async (table: string): Promise<boolean> => {
    const indexes = (await d.prepare(`PRAGMA index_list(${table})`).all<Index>()).results ?? [];
    for (const index of indexes) {
      if (Number(index.unique) !== 1 || Number(index.partial ?? 0) !== 0) continue;
      const escapedName = index.name.replace(/"/g, '""');
      const indexColumns = (await d.prepare(`PRAGMA index_info("${escapedName}")`).all<IndexColumn>()).results ?? [];
      const names = indexColumns
        .sort((a, b) => Number(a.seqno) - Number(b.seqno))
        .map((col) => col.name ?? '');
      if (names.join(',') === 'chain,txid,event_index') return true;
    }
    return false;
  };

  const eventColumns = await columns('pay_chain_events');
  const eventHasChain = eventColumns.some((col) => col.name === 'chain');
  const statements: unknown[] = [];
  if (!hasScopedPrimaryKey(eventColumns)) {
    const chainExpr = eventHasChain ? 'e.chain' : `CASE
      WHEN lower(e.contract) IN (
        '0xc2132d05d31c914a87c6611c10748aeb04b58e8f',
        '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359'
      ) THEN 'polygon'
      WHEN EXISTS (SELECT 1 FROM pay_addresses a
                    WHERE lower(a.address) = lower(e.to_addr) AND a.chain = 'polygon') THEN 'polygon'
      WHEN lower(e.contract) IN (
        '0x55d398326f99059ff775485246999027b3197955',
        '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d'
      ) THEN 'bsc'
      WHEN EXISTS (SELECT 1 FROM pay_addresses a
                    WHERE lower(a.address) = lower(e.to_addr) AND a.chain = 'bsc') THEN 'bsc'
      WHEN lower(e.to_addr) LIKE '0x%' THEN 'bsc'
      ELSE 'tron'
    END`;
    statements.push(
      d.prepare('DROP TABLE IF EXISTS pay_chain_events_chain_new'),
      d.prepare(`CREATE TABLE pay_chain_events_chain_new (
        chain TEXT NOT NULL DEFAULT 'tron' CHECK (chain IN ('tron', 'bsc', 'polygon')),
        txid TEXT NOT NULL,
        event_index INTEGER NOT NULL,
        block_height INTEGER NOT NULL,
        block_time INTEGER,
        from_addr TEXT NOT NULL,
        to_addr TEXT NOT NULL,
        contract TEXT NOT NULL,
        amount_micro INTEGER NOT NULL CHECK (amount_micro > 0),
        status TEXT NOT NULL DEFAULT 'success',
        raw TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        PRIMARY KEY (chain, txid, event_index))`),
      d.prepare(`INSERT INTO pay_chain_events_chain_new (
        chain, txid, event_index, block_height, block_time, from_addr, to_addr,
        contract, amount_micro, status, raw, created_at)
        SELECT ${chainExpr}, e.txid, e.event_index, e.block_height, e.block_time,
               e.from_addr, e.to_addr, e.contract, e.amount_micro, e.status, e.raw, e.created_at
          FROM pay_chain_events e`),
      d.prepare('DROP TABLE pay_chain_events'),
      d.prepare('ALTER TABLE pay_chain_events_chain_new RENAME TO pay_chain_events'),
    );
  }

  const depositColumns = await columns('pay_deposits');
  const depositHasChain = depositColumns.some((col) => col.name === 'chain');
  const depositHasScopedUnique = depositHasChain && await hasScopedUniqueKey('pay_deposits');
  if (!depositHasScopedUnique) {
    const chainExpr = depositHasChain ? 'd.chain' : `COALESCE(
      (SELECT e.chain FROM pay_chain_events e
        WHERE e.txid = d.txid AND e.event_index = d.event_index
          AND lower(e.to_addr) = lower(d.address)
        LIMIT 1),
      (SELECT a.chain FROM pay_addresses a WHERE lower(a.address) = lower(d.address) LIMIT 1),
      CASE WHEN lower(d.address) LIKE '0x%' THEN 'bsc' ELSE 'tron' END
    )`;
    statements.push(
      d.prepare('DROP TABLE IF EXISTS pay_deposits_chain_new'),
      d.prepare(`CREATE TABLE pay_deposits_chain_new (
        id TEXT PRIMARY KEY,
        chain TEXT NOT NULL DEFAULT 'tron' CHECK (chain IN ('tron', 'bsc', 'polygon')),
        txid TEXT NOT NULL,
        event_index INTEGER NOT NULL,
        user_id TEXT NOT NULL,
        address TEXT NOT NULL,
        amount_micro INTEGER NOT NULL CHECK (amount_micro > 0),
        confirmations INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'detected'
          CHECK (status IN ('detected', 'confirmed', 'credited', 'manual', 'ignored')),
        credited_at INTEGER,
        created_at INTEGER NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        UNIQUE (chain, txid, event_index))`),
      d.prepare(`INSERT INTO pay_deposits_chain_new (
        id, chain, txid, event_index, user_id, address, amount_micro, confirmations,
        status, credited_at, created_at, note)
        SELECT d.id, ${chainExpr}, d.txid, d.event_index, d.user_id, d.address,
               d.amount_micro, d.confirmations, d.status, d.credited_at, d.created_at, d.note
          FROM pay_deposits d`),
      d.prepare('DROP TABLE pay_deposits'),
      d.prepare('ALTER TABLE pay_deposits_chain_new RENAME TO pay_deposits'),
    );
  }

  const metadataColumns = await columns('pay_deposit_metadata');
  const metadataHasChain = metadataColumns.some((col) => col.name === 'chain');
  if (!hasScopedPrimaryKey(metadataColumns)) {
    const chainExpr = metadataHasChain
      ? 'm.chain'
      : `COALESCE((SELECT d.chain FROM pay_deposits d
                   WHERE d.txid = m.txid AND d.event_index = m.event_index LIMIT 1), 'tron')`;
    const assetExpr = metadataColumns.some((col) => col.name === 'asset') ? 'm.asset' : "'USDT'";
    const networkExpr = metadataColumns.some((col) => col.name === 'network') ? 'm.network' : "''";
    const createdExpr = metadataColumns.some((col) => col.name === 'created_at') ? 'm.created_at' : '0';
    statements.push(
      d.prepare('DROP TABLE IF EXISTS pay_deposit_metadata_chain_new'),
      d.prepare(`CREATE TABLE pay_deposit_metadata_chain_new (
        txid TEXT NOT NULL,
        event_index INTEGER NOT NULL,
        chain TEXT NOT NULL CHECK (chain IN ('tron', 'bsc', 'polygon')),
        asset TEXT NOT NULL CHECK (asset IN ('USDT', 'USDC')),
        network TEXT NOT NULL DEFAULT '' CHECK (network IN ('', 'nile', 'mainnet')),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (chain, txid, event_index))`),
      d.prepare(`INSERT INTO pay_deposit_metadata_chain_new
        (txid, event_index, chain, asset, network, created_at)
        SELECT m.txid, m.event_index, ${chainExpr}, ${assetExpr}, ${networkExpr}, ${createdExpr}
          FROM pay_deposit_metadata m`),
      d.prepare('DROP TABLE pay_deposit_metadata'),
      d.prepare('ALTER TABLE pay_deposit_metadata_chain_new RENAME TO pay_deposit_metadata'),
    );
  }

  // Historical contract identity can resolve some legacy environments; unknown
  // rows keep '' and the UI uses its configured-network fallback.
  statements.push(d.prepare(`INSERT INTO pay_deposit_metadata
    (txid, event_index, chain, asset, network, created_at)
    SELECT d.txid, d.event_index, d.chain, 'USDT',
      CASE
        WHEN lower(COALESCE(e.contract, '')) = lower('TXLAQ63Xg1NAzckPwKHvzw7CSEmLMEqcdj') THEN 'nile'
        WHEN lower(COALESCE(e.contract, '')) IN (
          lower('TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'),
          '0x55d398326f99059ff775485246999027b3197955',
          '0xc2132d05d31c914a87c6611c10748aeb04b58e8f'
        ) THEN 'mainnet'
        ELSE ''
      END,
      d.created_at
    FROM pay_deposits d
    LEFT JOIN pay_chain_events e
      ON e.chain = d.chain AND e.txid = d.txid AND e.event_index = d.event_index
    WHERE NOT EXISTS (
      SELECT 1 FROM pay_deposit_metadata m
       WHERE m.chain = d.chain AND m.txid = d.txid AND m.event_index = d.event_index
    )
    ON CONFLICT (chain, txid, event_index) DO NOTHING`));

  if (statements.length) await d.batch(statements);
}

let payReady: Promise<boolean> | null = null;

/** true — таблицы `pay_*` на месте. После ошибки следующий вызов пробует снова. */
export function ensurePaySchema(db: D1Database): Promise<boolean> {
  if (!payReady) {
    payReady = (async () => {
      // Порядок — часть гарантии, а не косметика: `pay_addresses` поднимается и
      // перестраивается ПЕРВОЙ, потому что индексы этой таблицы в общем списке
      // ссылаются на колонку `chain`. На базе старой формы (прод до миграции 0008)
      // любой другой порядок означает «DDL упал на no such column: chain, и весь
      // контур вернулся к 503» — ровно то, что мы чиним этим же прогоном.
      await db.prepare(PAY_ADDRESSES_DDL).run();
      await upgradePayAddressChains(db);
      for (const statement of PAY_STATEMENTS) await db.prepare(statement).run();
      await upgradePayDepositChains(db);
      for (const index of PAY_DEPOSIT_INDEXES) await db.prepare(index).run();
      for (const index of PAY_PARTIAL_INDEXES) await db.prepare(index).run();
      for (const index of PAY_CHAIN_INDEXES) {
        try {
          await db.prepare(index).run();
        } catch (e) {
          console.error('pay ledger chain index failed', e);
        }
      }
      for (const trigger of PAY_TRIGGERS) {
        try {
          await db.prepare(trigger).run();
        } catch (e) {
          // Без триггеров учёт работает, но append-only держится только кодом.
          console.error('pay trigger failed', e);
        }
      }
      return true;
    })().catch((e) => {
      console.error('pay schema bootstrap failed', e);
      payReady = null;
      return false;
    });
  }
  return payReady;
}

/** Только для тестов: сбрасывает память промиса между сценариями. */
export function resetPaySchemaForTests(): void {
  payReady = null;
}
