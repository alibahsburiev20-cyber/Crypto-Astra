// Мониторинг депозитов в EVM (BNB Chain и Polygon) — `eth_getLogs` по событию `Transfer`.
//
// Чего здесь нет по сравнению с TRON-монитором и почему:
//
//   * TRON-монитор ходит «по одному адресу, по времени». В EVM так нельзя:
//     `eth_getLogs` фильтрует по блокам, а не по адресу получателя, поэтому
//     идём диапазоном блоков и складываем адреса получателей в OR-тему. Один
//     запрос на всю пачку адресов — это и быстрее, и вежливее к публичной ноде.
//   * Курсор — номер блока, а не время. Время в разных блоках идёт вспять на
//     реоргадах, и по нему можно пропустить перевод.
//   * Подтверждения (`confirmations`) обязательны: перевод в «последнем» блоке
//     может исчезнуть вместе с блоком. Берём `eth_getLogs` только до
//     `head - confirmations`, а курсор двигаем по факту обработки.
//   * Ошибка ноды курсор не двигает: следующий проход доберёт то же окно.
//
// Сеть сюда не импортируется: адрес контракта, шкалу знаков и набор адресов
// передаёт вызывающий (см. `pay/chain.ts`), поэтому у обеих EVM-сетей один и тот же
// путь «событие → `pay_chain_events` → зачисление». TRON использует отдельный монитор.

import { creditDeposit } from '../ledger';
import { TRANSFER_TOPIC0, type EvmLog, type LogFilter, transferFromLog, addressToTopic } from './rpc';
import type { PayChain } from '../units';
import type { PayNetwork } from '../flags';

/**
 * Курсор хранится по паре (цепь, контракт) — см. `pay_chain_cursor`. Значение по
 * умолчанию оставлено историческим: до появления Polygon цепь была одна.
 */
const CURSOR_KEY = 'bsc';

/** Сколько адресов в одной OR-теме. Больше — часть нод начинает отвечать ошибкой. */
export const RECIPIENTS_PER_QUERY = 24;

/** Сколько блоков за один проход. 1000 блоков BSC ≈ час: cron ходит раз в минуту. */
export const BLOCKS_PER_PASS = 1_000;

/** Потолок адресов на проход: защита от «обойти миллион адресов в одном cron». */
export const MAX_ADDRESSES_PER_PASS = 500;

/**
 * Сколько окон по `BLOCKS_PER_PASS` блоков просматриваем за один проход, если
 * сильно отстали. Один проход = до 4 000 блоков: BNB генерирует по 0,75 с на
 * блок (≈115 000 блоков в сутки), и окно в 1 000 блоков на 24 прохода — это
 * «сканер всегда отстаёт на сутки», а не «догонит».
 */
export const MAX_WINDOWS_PER_PASS = 4;

/**
 * Потолок запросов к ноде на проход. Он нужнее, чем потолок окон: 500 адресов —
 * это 21 запрос на окно (OR-тема держит не больше `RECIPIENTS_PER_QUERY`), и
 * четыре окна подряд означали бы 84 вызова к публичной ноде каждые полчаса.
 */
export const MAX_CALLS_PER_PASS = 48;

/** Как раз за это время адрес считается «свежим» и сканируется в каждом проходе. */
export const HOT_ADDRESS_MS = 48 * 60 * 60 * 1000;

/** Сколько раз сузить окно, если нода ответила «слишком много логов». */
const MAX_NARROWINGS = 3;
/** Уже уже этого окна дробить бессмысленно. */
const MIN_WINDOW_BLOCKS = 32;

/** Сколько зачислений делаем за проход (24 прохода в сутки). */
export const APPLY_PER_PASS = 250;

/**
 * Ровно то, что нужно сканеру. Отдельный тип, а не весь клиент: так тесты
 * подменяют сеть двумя методами, а боевой код получает `createEvmRpc(...)`.
 */
export interface EvmChainReader {
  blockNumber(): Promise<number>;
  logs(filter: LogFilter): Promise<EvmLog[]>;
}

export interface EvmMonitorDeps {
  rpc: EvmChainReader;
  contract: string;
  chain: PayChain;
  confirmations: number;
  /** Только активные адреса этой цепи; пустой список — сканировать нечего. */
  addresses: string[];
  blocksPerPass?: number;
}

export interface EvmScanResult {
  fromBlock: number;
  toBlock: number;
  head: number;
  fetched: number;
  stored: number;
  duplicates: number;
  rejected: number;
  /** Сколько окон по блокам реально просмотрели (1 = догнали по одному окну). */
  windows: number;
  /** Сколько раз пришлось сужать окно из-за «too_many_logs». */
  narrowed: number;
  error: string | null;
}

export async function readCursor(db: D1Database, chain = CURSOR_KEY, contract = ''): Promise<number> {
  const row = await db.prepare('SELECT height FROM pay_chain_cursor WHERE chain = ? AND contract = ?')
    .bind(chain, contract).first<number>('height');
  return Number(row ?? 0);
}

async function writeCursor(db: D1Database, chain: string, contract: string, height: number, now: number): Promise<void> {
  await db.prepare(
    `INSERT INTO pay_chain_cursor (chain, contract, height, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (chain, contract) DO UPDATE SET height = excluded.height, updated_at = excluded.updated_at`,
  ).bind(chain, contract, height, now).run();
}

/**
 * Один проход по блокам. Возвращает отчёт и никогда не бросает: cron обязан
 * дойти до остальных задач, если нода ответила мусором.
 */
export async function scanEvmBlocks(
  db: D1Database,
  deps: EvmMonitorDeps,
  now: number,
): Promise<EvmScanResult> {
  const empty: EvmScanResult = {
    fromBlock: 0, toBlock: 0, head: 0, fetched: 0, stored: 0, duplicates: 0, rejected: 0,
    windows: 0, narrowed: 0, error: null,
  };
  const addresses = (deps.addresses ?? []).map((a) => String(a).toLowerCase()).filter(Boolean);
  if (!deps.contract || !addresses.length) return empty;

  let head: number;
  try {
    head = await deps.rpc.blockNumber();
  } catch (e) {
    return { ...empty, error: `head:${e instanceof Error ? e.message : String(e)}` };
  }

  const safeHead = head - Math.max(0, deps.confirmations);
  const start = await readCursor(db, deps.chain || CURSOR_KEY, deps.contract);
  if (safeHead <= start) return { ...empty, head, fromBlock: start, toBlock: start };

  const blocks = Math.max(1, deps.blocksPerPass ?? BLOCKS_PER_PASS);
  // Сколько окон потянем, не превращая cron в DDoS по ноде.
  const slicesPerWindow = Math.ceil(addresses.length / RECIPIENTS_PER_QUERY);
  const windowBudget = Math.max(1, Math.min(MAX_WINDOWS_PER_PASS, Math.floor(MAX_CALLS_PER_PASS / slicesPerWindow)));
  const report: EvmScanResult = {
    fromBlock: start + 1, toBlock: start, head, fetched: 0, stored: 0, duplicates: 0, rejected: 0,
    windows: 0, narrowed: 0, error: null,
  };
  const scanned = new Set<string>();
  let cursor = start;

  for (let window = 0; window < windowBudget; window += 1) {
    const from = cursor + 1;
    if (from > safeHead) break;
    let to = Math.min(safeHead, from + blocks - 1);
    report.fromBlock = report.fromBlock || from;

    // Тема получателей: `null` во второй позиции означал бы «все», то есть
    // сканировать всю сеть. Перечисляем адресов пачками.
    const singleTopic = addresses.length <= RECIPIENTS_PER_QUERY
      ? [TRANSFER_TOPIC0, null, addresses.map(addressToTopic)]
      : null;
    const fetchWindow = async (fromBlock: number, toBlock: number) => {
      if (singleTopic) {
        return deps.rpc.logs({ fromBlock, toBlock, address: deps.contract, topics: singleTopic });
      }
      const acc: EvmLog[] = [];
      // Много адресов: режем на пачки. Да, дороже, но корректность не обсуждается.
      for (let i = 0; i < addresses.length; i += RECIPIENTS_PER_QUERY) {
        const slice = addresses.slice(i, i + RECIPIENTS_PER_QUERY).map(addressToTopic);
        const part = await deps.rpc.logs({
          fromBlock, toBlock, address: deps.contract, topics: [TRANSFER_TOPIC0, null, slice],
        });
        acc.push(...part);
      }
      return acc;
    };

    let logs: EvmLog[];
    // Бюджет сужений — на ОКНО, не на проход: иначе второе окно не получило бы
    // шанса вообще, и сканер встал бы на нём.
    let narrowings = 0;
    try {
      // Нода отвечает `too_many_logs` на плотное окно. Раньше это значило «курсор
      // стоит, следующий проход попробует то же самое» — то есть вечный ступор на
      // одном и том же блоке. Дробим окно: половину просмотрели, туда и двинули
      // курсор, остаток догонит следующим проходом.
      for (;;) {
        try {
          logs = await fetchWindow(from, to);
          break;
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          const dense = /too_many_logs|too many|log limit|range/i.test(message);
          if (!dense || narrowings >= MAX_NARROWINGS || to - from < MIN_WINDOW_BLOCKS * 2) throw e;
          to = from + Math.max(MIN_WINDOW_BLOCKS, Math.floor((to - from) / 2));
          narrowings += 1;
          report.narrowed += 1;
        }
      }
    } catch (e) {
      // Окно не помечается пройденным: на следующем проходе доберём те же блоки.
      return {
        ...report,
        fromBlock: from, toBlock: to,
        error: `logs:${e instanceof Error ? e.message : String(e)}`,
      };
    }

    report.windows += 1;
    report.toBlock = to;
    report.fetched += logs.length;
    const wanted = new Set(addresses);

    for (const raw of logs) {
      let transfer;
      try {
        transfer = transferFromLog(raw, { contract: deps.contract, chain: deps.chain, recipients: addresses });
      } catch (e) {
        // Мусор от ноды и чужие переводы — это не поломка, а статистика.
        if (e instanceof Error && 'code' in e) report.rejected += 1;
        else throw e;
        continue;
      }
      // Нода обязана отдать логи только из запрошенного окна. Проверяем всё
      // равно сами: «подтверждение» — это про блок, а не про вежливость провайдера.
      if (!wanted.has(transfer.to) || transfer.blockHeight < from || transfer.blockHeight > to) {
        report.rejected += 1;
        continue;
      }
      const res = await db.prepare(
        `INSERT INTO pay_chain_events
          (chain, txid, event_index, block_height, block_time, from_addr, to_addr, contract, amount_micro, status, raw, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'success', ?, ?)
         ON CONFLICT (chain, txid, event_index) DO NOTHING`,
      ).bind(
        deps.chain, transfer.txid, transfer.eventIndex, transfer.blockHeight, transfer.blockTime,
        transfer.from, transfer.to, transfer.contract, transfer.amountMicro, transfer.raw, now,
      ).run();
      const changes = Number((res as { meta?: { changes?: number } }).meta?.changes ?? 0);
      if (changes) report.stored += 1;
      else report.duplicates += 1;
    }

    cursor = to;
    // Курсор двигаем после КАЖДОГО окна: падение процесса на третьем окне не
    // должно отбрасывать сканер к началу суточного отставания.
    await writeCursor(db, deps.chain || CURSOR_KEY, deps.contract, to, now);
    for (const address of addresses) scanned.add(address);
  }

  // Отметка «смотрели» нужна ротации: без неё `bscActiveAddresses` отдаёт
  // «500 самых старых адресов навсегда», а 501-й адрес не сканируется никогда
  // (пополнение на нём находится, только когда игрок напишет в поддержку).
  if (scanned.size) await markEvmScanned(db, deps.chain || CURSOR_KEY, [...scanned], now);

  return report;
}

/**
 * Пометить адреса просмотренными, чтобы следующий проход взял другие.
 *
 * Пишем `last_scanned_ts` безусловно: смысл колонки — «когда этот адрес смотрели
 * в последний раз», а не «до какого блока мы дошли» (блок-курсор общий на цепь).
 * Параметры режем по 90 за запрос: у D1 потолок — 100 bind-аргументов на
 * выражение, и запрос на 500 адресов падал бы ошибкой, а не сканером.
 */
export async function markEvmScanned(
  db: D1Database,
  chain: string,
  addresses: readonly string[],
  now: number,
): Promise<number> {
  let updated = 0;
  const list = addresses.map((a) => String(a).toLowerCase()).filter(Boolean);
  for (let i = 0; i < list.length; i += 90) {
    const slice = list.slice(i, i + 90);
    const marks = slice.map(() => '?').join(', ');
    const res = await db.prepare(
      `UPDATE pay_addresses SET last_scanned_ts = ? WHERE chain = ? AND active = 1 AND address IN (${marks})`,
    ).bind(now, chain, ...slice).run();
    updated += Number((res as { meta?: { changes?: number } }).meta?.changes ?? 0);
  }
  return updated;
}

/**
 * Активные адреса выбранной EVM-сети.
 *
 * Фильтр — по колонке `chain`, а не только по форме адреса: `T…` отличает TRON
 * от EVM, но `0x…` используется и в BNB Chain, и в Polygon. `chain` — то, что
 * мы сами записали в момент выдачи. Адреса старой сети сканирует её рельс;
 * притаскивать их сюда — значит искать пополнения не в той цепи.
 *
 * Отдаём в нижнем регистре: `transferFromLog` возвращает адрес получателя именно
 * так, и сравнение должно быть посимвольным.
 */
/**
 * Свежевыданные адреса идут впереди всех: платит обычно тот, кто только что
 * получил адрес и открыл витрину, а «подожди, пока до тебя дойдёт очередь
 * ротации» — это «деньги придут через сутки».
 */
export async function bscActiveAddresses(
  db: D1Database,
  limit = MAX_ADDRESSES_PER_PASS,
  chain: PayChain = CURSOR_KEY,
  now = Date.now(),
  hotWindowMs = HOT_ADDRESS_MS,
): Promise<string[]> {
  const hotFrom = Math.max(0, now - Math.max(0, hotWindowMs));
  const { results } = await db.prepare(
    `SELECT address FROM pay_addresses
      WHERE active = 1 AND chain = ?
      ORDER BY (CASE WHEN created_at >= ? THEN 0 ELSE 1 END), last_scanned_ts, created_at
      LIMIT ?`,
  ).bind(chain, hotFrom, Math.max(1, Math.min(MAX_ADDRESSES_PER_PASS * 4, limit))).all<{ address: string }>();
  return (results ?? [])
    .map((row) => String(row.address).toLowerCase())
    .filter((address) => /^0x[0-9a-f]{40}$/.test(address));
}

export interface EvmApplyResult {
  credited: number;
  duplicated: number;
  orphan: number;
  processed: number;
}

/**
 * Зачислить найденное через общий `creditDeposit`. EVM-ключ идемпотентности
 * включает сеть: `dep:<chain>:<txid>:<event_index>`; legacy TRON сохраняет
 * исторический ключ без `chain`. Повторные проходы остаются безопасными.
 *
 * `chain` обязана совпадать с цепью отсканированного контракта: формат EVM-адреса
 * (`0x…`) общий для сетей, поэтому фильтр по колонке `chain` не даст событию
 * одной сети попасть на адресную запись другой.
 */
export async function applyEvmDeposits(
  db: D1Database,
  contract: string,
  now: number,
  limit = 100,
  chain: PayChain = CURSOR_KEY,
  network: PayNetwork | '' = '',
): Promise<EvmApplyResult> {
  const { results } = await db.prepare(
    `SELECT e.txid, e.event_index, e.to_addr, e.amount_micro
       FROM pay_chain_events e
      WHERE e.status = 'success' AND e.chain = ? AND e.contract = ?
        AND NOT EXISTS (
          SELECT 1 FROM pay_ledger current_l
           WHERE current_l.idem_key = 'dep:' || e.chain || ':' || e.txid || ':' || e.event_index
        )
        AND NOT EXISTS (
          SELECT 1
            FROM pay_deposits legacy_d
            JOIN pay_ledger legacy_l
              ON legacy_l.idem_key = 'dep:' || e.txid || ':' || e.event_index
             AND legacy_l.user_id = legacy_d.user_id
           WHERE legacy_d.chain = e.chain AND legacy_d.txid = e.txid
             AND legacy_d.event_index = e.event_index
        )
      ORDER BY e.block_height, e.event_index
      LIMIT ?`,
  ).bind(chain, contract.toLowerCase(), Math.max(1, Math.min(500, limit))).all<{
    txid: string; event_index: number; to_addr: string; amount_micro: number;
  }>();

  const out: EvmApplyResult = { credited: 0, duplicated: 0, orphan: 0, processed: 0 };
  for (const event of results ?? []) {
    out.processed += 1;
    const owner = await db.prepare(
      'SELECT user_id FROM pay_addresses WHERE address = ? AND chain = ?',
    ).bind(String(event.to_addr), chain).first<string>('user_id');
    if (!owner) {
      await db.prepare("UPDATE pay_chain_events SET status = 'orphan' WHERE chain = ? AND txid = ? AND event_index = ?")
        .bind(chain, String(event.txid), Number(event.event_index)).run();
      out.orphan += 1;
      // Чужие деньги на снятом адресе — единственная ситуация, о которой надо
      // кричать в логи: игрок их отправил, а зачислить некому.
      console.error('pay orphan deposit', { txid: String(event.txid), to: String(event.to_addr) });
      continue;
    }
    const credit = await creditDeposit(db, {
      txid: String(event.txid),
      eventIndex: Number(event.event_index),
      userId: String(owner),
      address: String(event.to_addr),
      amountMicro: Number(event.amount_micro),
      chain,
      asset: 'USDC',
      network,
    }, now);
    if (credit.credited) out.credited += 1;
    else out.duplicated += 1;
  }
  return out;
}
