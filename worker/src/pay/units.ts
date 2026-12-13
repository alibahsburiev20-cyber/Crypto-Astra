// Пересчёт значения из EVM-токена в целые micro-доллары для Astra Pay.
//
// Баланс и цены хранятся в миллионных долях доллара. Новые депозиты принимаются
// в USDC на BNB Chain и Polygon; старые USDT/TRON-записи остаются в истории и
// используют ту же шкалу 1:1, поэтому баланс и хеш-цепочку журнала мигрировать
// не требуется.
//
// Точность токена зависит от сети: Binance-Peg USDC на BNB — 18 знаков, native
// USDC на Polygon — 6. TRON/USDT оставлен только для чтения старых записей и
// совместимости исторических операций; новые депозиты по нему не принимаются.
// Все пересчёты идут через `BigInt`, потому что 1e18 больше безопасного `number`.

/** Внутренняя единица: 1 USD-credit. */
export const MICRO = 1_000_000;

/** Больше этого числа микро-единиц JS не различает точно — дальше только BigInt. */
export const MAX_SAFE_MICRO = Number.MAX_SAFE_INTEGER;

/**
 * Сеть, по которой ходят деньги. `bsc` — BNB Chain (внутреннее имя историческое,
 * `PAY_CHAIN=bnb` — его синоним), `polygon` — Polygon PoS.
 */
export type PayChain = 'tron' | 'bsc' | 'polygon';

export const PAY_CHAINS: readonly PayChain[] = ['tron', 'bsc', 'polygon'];

/** Знаки принимаемого актива по цепи; это полный список поддерживаемых рельс. */
export const ASSET_ONCHAIN_DECIMALS: Record<PayChain, number> = {
  tron: 6, // Только исторический TRON USDT.
  bsc: 18, // Binance-Peg USDC.
  polygon: 6, // Native USDC.
};

/** Старое имя сохраняется для модулей и данных, созданных до перехода на USDC. */
export const USDT_ONCHAIN_DECIMALS = ASSET_ONCHAIN_DECIMALS;

/** Имена сети, которые принимает `PAY_CHAIN`. Одно и то же — `bsc` и `bnb`. */
const PAY_CHAIN_ALIASES: Record<string, PayChain> = {
  tron: 'tron',
  bsc: 'bsc',
  bnb: 'bsc',
  bnbchain: 'bsc',
  polygon: 'polygon',
  pol: 'polygon',
  matic: 'polygon',
  polygonpos: 'polygon',
};

/** `PAY_CHAIN`/`PAY_EVM_CHAINS` → внутренняя цепь. Незнакомое имя — `null`. */
export function parsePayChain(value: unknown): PayChain | null {
  const text = String(value ?? '').trim().toLowerCase().replace(/[^a-z]/g, '');
  return PAY_CHAIN_ALIASES[text] ?? null;
}

export function isPayChain(value: unknown): value is PayChain {
  return value === 'tron' || value === 'bsc' || value === 'polygon';
}

export function assetDecimals(chain: PayChain): number {
  const decimals = ASSET_ONCHAIN_DECIMALS[chain];
  // Не «undefined, поделим на 1»: неизвестная сеть обязана остановить расчёт.
  if (!Number.isInteger(decimals)) throw new AmountError('unknown_chain');
  return decimals;
}

/** @deprecated Историческое имя; шкала теперь описывает USDC + старые записи. */
export const usdtDecimals = assetDecimals;

export class AmountError extends Error {
  readonly code: string;

  constructor(code: string, message = code) {
    super(message);
    this.name = 'AmountError';
    this.code = code;
  }
}

/**
 * Во сколько раз одно on-chain-единица меньше одного micro.
 *
 * Для 6-значной сети это 1 (числа из сети и есть micro), для 18-значной — 1e12.
 */
export function scalePerMicro(chain: PayChain): bigint {
  const decimals = assetDecimals(chain);
  if (decimals < 6) throw new AmountError('chain_decimals_too_small');
  return 10n ** BigInt(decimals - 6);
}

function digits(value: unknown): string | null {
  const text = typeof value === 'number'
    ? (Number.isInteger(value) ? String(value) : '')
    : String(value ?? '').trim();
  if (!/^\d+$/.test(text)) return null;
  return text.replace(/^0+(?=\d)/, '');
}

/**
 * Сырое значение перевода из сети → micro. Округление всегда вниз.
 *
 * Обрезаем хвост, а не округляем к ближайшему: «округление вверх» означало бы,
 * что игрок прислал меньше, чем мы зачислили, и расхождение пришлось бы искать
 * руками в блокчейне.
 */
export function chainValueToMicro(value: unknown, chain: PayChain): number {
  const text = digits(value);
  if (!text) throw new AmountError('bad_chain_value');
  // 40 цифр — запас на «мусор от чужого контракта» и на очень крупные суммы;
  // столько BigInt выдерживает спокойно, а дальше всё равно отсечём по safe-integer.
  if (text.length > 40) throw new AmountError('chain_value_too_long');
  const scale = scalePerMicro(chain);
  const raw = BigInt(text);
  const micro = raw / scale;
  if (micro <= 0n) throw new AmountError('amount_below_precision');
  if (micro > BigInt(MAX_SAFE_MICRO)) throw new AmountError('amount_too_big');
  return Number(micro);
}

/** Остаток после пересчёта: то, что сгорело из-за разницы шкал. В деньгах — доли micro. */
export function chainValueRemainder(value: unknown, chain: PayChain): bigint {
  const text = digits(value);
  if (!text) throw new AmountError('bad_chain_value');
  return BigInt(text) % scalePerMicro(chain);
}

/**
 * Перевод ровно целое число micro (без хвоста).
 *
 * Депозиты с хвостом — главный источникsupport-вопросов на 18-значной сети:
 * игрок отправляет `1.0000000000005`, мы зачисляем `1.000000`, и он идёт искать
 * полтриллионной доли USDT. Витрина обязана просить целое число.
 */
export function isExactMicro(value: unknown, chain: PayChain): boolean {
  try {
    return chainValueRemainder(value, chain) === 0n;
  } catch {
    return false;
  }
}

/** micro → сырое число сети. Обратная операция для `transfer(address,uint256)`. */
export function microToChainValue(micro: unknown, chain: PayChain): bigint {
  const text = digits(micro);
  if (!text) throw new AmountError('not_integer');
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value <= 0) throw new AmountError('bad_amount');
  return BigInt(value) * scalePerMicro(chain);
}

/** Строка для отладки и для JSON-ответов: сумма сети с её знаками, без float. */
export function formatChainValue(value: unknown, chain: PayChain): string {
  const text = digits(value);
  if (!text) throw new AmountError('bad_chain_value');
  const decimals = assetDecimals(chain);
  const padded = text.padStart(decimals + 1, '0');
  const whole = padded.slice(0, padded.length - decimals);
  const frac = padded.slice(padded.length - decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}
