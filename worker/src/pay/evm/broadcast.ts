// EVM-выплата в USDC: собрать транзакцию → подписать в Signer → отправить в сеть.
//
// Это EVM-близнец `pay/broadcast.ts` (TRON). Разница не в словах, а в деталях:
//   * транзакцию собираем сами, а не просим у ноды — в EVM «unsigned» в сеть не
//     отправляют: поле `to`/`data`/газ известны заранее;
//   * комиссия — EIP-1559 (`maxFeePerGas` + приоритет), а не `fee_limit` в TRX;
//   * подпись — keccak256 от `0x02 || rlp(поля)`, а не sha256 от protobuf;
//   * `nonce` считает нода, и он же — защита от двойной отправки.
//
// Ключей здесь нет: подписывает Signer, и он сам разбирает то, что подписывает
// (`decodeSignedTx`), поэтому Worker физически не может попросить подписать одно,
// а отправить в сеть другое.
//
// Идемпотентности на уровне сети нет и быть не может. Повтор отправке запрещает
// автомат состояний (`reserved → broadcasting` ровно один раз) и `nonce`: второй
// перевод с тем же номером нода не примет.

import { keccak256 } from '../crypto/keccak';
import { bytesToHex, hexToBytes } from '../crypto/hmac';
import { chainValueToMicro, microToChainValue, type PayChain } from '../units';
import {
  TxError, applySignature, signingHash, transferCalldata, type EvmTxFields,
} from './tx';
import { createEvmRpc, type EvmRpc } from './rpc';
import type { Env } from '../../env';
import { payFlags } from '../flags';
import { chainSpec, type ChainSpec } from '../chain';

/** Лимит газа на `transfer(address,uint256)`. Реальный расход ~45–65k; берём с запасом. */
export const PAYOUT_GAS_LIMIT = 80_000n;

/** 20 gwei. Выше — сеть стоит дороже перевода, и это повод остановиться, а не платить. */
export const DEFAULT_MAX_GAS_PRICE_WEI = 20_000_000_000n;

export class BroadcastError extends Error {
  readonly code: string;

  constructor(code: string, message = code) {
    super(message);
    this.name = 'BroadcastError';
    this.code = code;
  }
}

/** Клиент Signer-контура для EVM: отдаёт подпись 65 байт (`r||s||v`, v = 27 + recovery). */
export interface EvmSignerRequest {
  tx: Record<string, string | number>;
  signingHash: string;
  recipient: string;
  amountMicro: number;
}

export interface EvmSignerClient {
  /**
   * `from` — адрес того ключа, которым Signer реально подписал. Нужен, чтобы
   * `PAY_HOT_ADDRESS` и `SIGNER_PRIVATE_KEY` не могли разойтись: баланс мы
   * смотрим у одного кошелька, а подпись стоит у другого.
   */
  signEvm(request: EvmSignerRequest): Promise<{ signature: string; from?: string }>;
}

/**
 * Тело транзакции. Отдельная чистая функция: её можно сверить с эталонным хешем
 * без подделки RPC, а Signer пересобирает из тех же полей — расхождение видно сразу.
 */
export function buildPayoutTx(input: {
  chainId: number;
  nonce: number;
  contract: string;
  recipient: string;
  amountMicro: number;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  gasLimit?: bigint;
  /** Для какой EVM-сети собираем: шкала USDC (18 знаков в BNB, 6 в Polygon). */
  chain?: PayChain;
}): EvmTxFields {
  if (!Number.isSafeInteger(input.amountMicro) || input.amountMicro <= 0) throw new BroadcastError('bad_amount');
  const chain: PayChain = input.chain ?? 'bsc';
  // Перевод на 18-значной сети обязан быть точным до USD-credit micro: иначе
  // списали 1 USD-credit, а в сети ушло 0.999999999999 USDC.
  //
  // Шкала — network-зависимая, и это не деталь: собранное в 18 знаков число для
  // Polygon (6 знаков) означает «в 1e12 раз больше», чем просил игрок. Транзакция
  // тогда просто не пройдёт по балансу, но ровно так же она прошла бы с
  // «округлением вверх» — поэтому сеть здесь передаётся, а не выводится из `to`.
  const raw = microToChainValue(input.amountMicro, chain);
  if (chainValueToMicro(raw.toString(), chain) !== input.amountMicro) throw new BroadcastError('amount_not_exact');
  return {
    chainId: input.chainId,
    nonce: input.nonce,
    maxPriorityFeePerGas: input.maxPriorityFeePerGas,
    maxFeePerGas: input.maxFeePerGas,
    gasLimit: input.gasLimit ?? PAYOUT_GAS_LIMIT,
    to: input.contract,
    value: 0n,
    data: transferCalldata(input.recipient, raw),
  };
}

export interface PayoutGas {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  nonce: number;
}

/**
 * Комиссия и следующий номер счёта. У части нод `eth_feeHistory` не отдаётся — тогда
 * берём `eth_gasPrice` и удваиваем, чтобы транзакция не зависла в мемпуле.
 *
 * Ставку считаем здесь и больше нигде: `maxFeePerGas` из совместимого legacy-имени
 * `sendUsdtEvm` строится на
 * этих же числах, и проверка «не дороже ли газ, чем перевод» обязана стоять до
 * подписи, иначе она проверяет уже подписанное.
 */
export async function payoutGas(
  rpc: Pick<EvmRpc, 'feeHistory' | 'gasPrice' | 'transactionCount'>,
  owner: string,
  maxGasPriceWei: bigint = DEFAULT_MAX_GAS_PRICE_WEI,
): Promise<PayoutGas> {
  const nonce = await rpc.transactionCount(owner, 'pending');
  const history = await rpc.feeHistory().catch(() => null);
  const price = history ? null : await rpc.gasPrice();
  const gas: PayoutGas = history
    ? { ...history, nonce }
    : { maxFeePerGas: (price ?? 0n) * 2n, maxPriorityFeePerGas: price ?? 0n, nonce };
  // Ноль — это не «бесплатно», а «нода врёт» или сеть забита: транзакция не уйдёт
  // никогда, а заявка повиснет в `broadcasting`.
  if (gas.maxFeePerGas <= 0n) throw new BroadcastError('gas_price_missing');
  if (gas.maxFeePerGas > maxGasPriceWei) throw new BroadcastError('gas_price_too_high');
  if (gas.maxPriorityFeePerGas > gas.maxFeePerGas) throw new BroadcastError('gas_price_too_high');
  return gas;
}

export interface SendInput {
  owner: string;
  recipient: string;
  amountMicro: number;
  contract: string;
  chainId: number;
  /**
   * Заранее занятый номер (замок в `pay_operations`). Если передан — берём его,
   * а не читаем у ноды: иначе две параллельные отправки подпишут один nonce.
   */
  nonce?: number;
  maxGasPriceWei?: bigint;
  /**
   * Сеть выплаты: `bsc` (18 знаков USDC) или `polygon` (6). По умолчанию BNB —
   * ради вызовов, где сеть уже известна из конфигурации; выплаты в Polygon обязаны
   * передавать её явно, иначе сумма в `data` вырастет в 1e12 раз.
   */
  chain?: PayChain;
}

export interface SendResult {
  txid: string;
  signature: string;
  raw: string;
  nonce: number;
  /** Худший случай по газу в wei — сколько максимально с нас возьмёт сеть. */
  maxCostWei: bigint;
}

/**
 * Полный путь: газ → тело → подпись в Signer → `eth_sendRawTransaction`.
 *
 * Порядок проверок такой, чтобы до сети не ушло ничего подписанного, если
 * конфигурация врёт: цепь, кошелёк и контракт сверяются до подписи.
 */
/**
 * Подписать, но пока не отправлять. Возвращаемые байты можно надёжно сохранить
 * в D1 до сетевого запроса: если ответ RPC потеряется, повторяется та же
 * транзакция с тем же nonce и txid, а не новая выплата.
 */
/** Legacy export name: this EVM payout path signs the configured USDC token. */
export async function prepareUsdtEvm(
  rpc: EvmRpc,
  signer: EvmSignerClient,
  input: SendInput,
): Promise<SendResult> {
  if (!/^0x[0-9a-f]{40}$/.test(String(input.contract ?? '').toLowerCase())) throw new BroadcastError('bad_contract');
  if (!/^0x[0-9a-f]{40}$/.test(String(input.recipient ?? '').toLowerCase())) throw new BroadcastError('bad_recipient');
  if (input.recipient.toLowerCase() === input.contract.toLowerCase()) throw new BroadcastError('recipient_is_contract');
  if (!/^0x[0-9a-f]{40}$/.test(String(input.owner ?? '').toLowerCase())) throw new BroadcastError('bad_owner');
  if (!Number.isSafeInteger(input.chainId) || input.chainId <= 0) throw new BroadcastError('bad_chain_id');
  if (input.nonce !== undefined && (!Number.isInteger(input.nonce) || input.nonce < 0)) {
    throw new BroadcastError('bad_nonce');
  }

  // Нода обязана обслуживать ту же сеть, для которой Signer подписал транзакцию:
  // подпись с чужым chainId не проходит, а вот отправка в «ту же EVM, но другую
  // цепь» с совпадающим адресом — уже реальная потеря денег.
  const nodeId = await rpc.chainId().catch(() => 0);
  if (nodeId !== input.chainId) throw new BroadcastError('chain_id_mismatch');

  const gas = await payoutGas(rpc, input.owner, input.maxGasPriceWei ?? DEFAULT_MAX_GAS_PRICE_WEI);
  const tx = buildPayoutTx({
    chainId: input.chainId,
    nonce: input.nonce ?? gas.nonce,
    contract: input.contract,
    recipient: input.recipient,
    amountMicro: input.amountMicro,
    chain: input.chain ?? 'bsc',
    maxFeePerGas: gas.maxFeePerGas,
    maxPriorityFeePerGas: gas.maxPriorityFeePerGas,
  });
  const signer_ = await signer.signEvm({
    tx: {
      chainId: tx.chainId,
      nonce: tx.nonce,
      maxPriorityFeePerGas: tx.maxPriorityFeePerGas.toString(),
      maxFeePerGas: tx.maxFeePerGas.toString(),
      gasLimit: tx.gasLimit.toString(),
      to: tx.to,
      value: '0',
      data: tx.data,
    },
    signingHash: signingHash(tx),
    // `contract` не отправляем: Signer сверяет `to` с USDC-контрактом по chainId;
    // mainnet закреплён в коде, testnet overrides задаются через `SIGNER_EVM_USDC_CONTRACT_*`.
    recipient: input.recipient,
    amountMicro: input.amountMicro,
  });

  if (signer_.from && signer_.from.toLowerCase() !== input.owner.toLowerCase()) {
    throw new BroadcastError('hot_address_mismatch');
  }

  let raw: string;
  try {
    raw = applySignature(tx, signer_.signature);
  } catch (e) {
    if (e instanceof TxError) throw new BroadcastError(`bad_signature:${e.message}`);
    throw e;
  }
  const txid = bytesToHex(keccak256(hexToBytes(raw.slice(2))));
  return { txid, signature: signer_.signature, raw, nonce: tx.nonce, maxCostWei: tx.gasLimit * tx.maxFeePerGas };
}

/** Отправить уже сохранённые байты. Повтор этого вызова не создаёт вторую выплату. */
export async function broadcastPreparedEvm(
  rpc: Pick<EvmRpc, 'sendRawTransaction'>,
  prepared: Pick<SendResult, 'txid' | 'raw'>,
): Promise<string> {
  const raw = String(prepared.raw ?? '').toLowerCase();
  const txid = String(prepared.txid ?? '').toLowerCase();
  if (!/^0x(?:[0-9a-f]{2})+$/.test(raw) || !/^[0-9a-f]{64}$/.test(txid)) {
    throw new BroadcastError('bad_prepared_tx');
  }
  // Validate durable bytes locally before the external side effect. If D1 is
  // corrupted or a row is edited, never broadcast bytes that do not match the
  // txid operators and recovery use to track the transfer.
  const computed = bytesToHex(keccak256(hexToBytes(raw.slice(2))));
  if (computed !== txid) throw new BroadcastError('prepared_tx_hash_mismatch');

  const reported = await rpc.sendRawTransaction(raw);
  if (reported.toLowerCase() !== txid) throw new BroadcastError('tx_hash_mismatch');
  return txid;
}

/** Полный путь для вызывающих, которым не требуется durable intent в базе. */
export async function sendUsdtEvm(rpc: EvmRpc, signer: EvmSignerClient, input: SendInput): Promise<SendResult> {
  const prepared = await prepareUsdtEvm(rpc, signer, input);
  await broadcastPreparedEvm(rpc, prepared);
  return prepared;
}

/**
 * JSON-RPC клиент активной EVM-сети (BNB Chain или Polygon).
 *
 * Ошибку даёт явную: без URL платить нельзя, а `tron` сюда прийти не может — у
 * TRON другой транспорт, и «послали TRON-адрес в EVM-RPC» выглядит как пустой
 * ответ, а не как ошибка конфигурации.
 */
export function evmRpcFor(
  env: Env,
  fetchImpl: typeof fetch = fetch,
  spec: ChainSpec = chainSpec(env, payFlags(env)),
): EvmRpc {
  if (spec.chain === 'tron') throw new BroadcastError('chain_not_evm');
  if (!spec.apiBase) throw new BroadcastError('rpc_missing');
  return createEvmRpc({ url: spec.apiBase, fetchImpl, timeoutMs: 10_000 });
}

/** Настоящий клиент Signer-контура через service binding. */
export function evmSignerClient(env: Env): EvmSignerClient {
  return {
    async signEvm(request) {
      const token = String(env.SIGNER_TOKEN ?? '');
      if (!env.SIGNER || !token) throw new BroadcastError('signer_not_configured');
      const res = await env.SIGNER.fetch('https://signer/sign/evm', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(request),
      });
      const data = await res.json() as { signature?: string; from?: string; error?: string };
      if (!res.ok) throw new BroadcastError(`signer_${data.error ?? res.status}`);
      if (!data.signature) throw new BroadcastError('signer_no_signature');
      return { signature: data.signature, from: typeof data.from === 'string' ? data.from : undefined };
    },
  };
}
