// Signer и сбор: ручка `/sign/evm/sweep`.
//
// Это единственная ручка, которая подписывает транзакцию **ключом депозитного
// адреса игрока**, а не ключом горячего кошелька. Ошибка здесь не «отказали», а
// «деньги игрока ушли чужому», поэтому проверяем не «подпись вернулась», а что её
// нельзя выманить: чужим получателем, чужим контрактом, чужой сетью, чужой суммой,
// чужим индексом и раздутым gas limit. Отдельно — что получатель берётся из
// секрета Signer, а не из запроса: воркеру мы в этом не верим.
import { describe, expect, it } from 'vitest';
import { handleSignEvmSweep, type SignerEnv } from '../../../signer/src/index';
import { deriveEvmKey } from '../../src/pay/evm/derivation';
import { evmAddressFromPrivateKey } from '../../src/pay/evm/address';
import { keccak256 } from '../../src/pay/crypto/keccak';
import { publicKeyFromPrivate, verifyDigest } from '../../src/pay/crypto/secp256k1';
import { signingHash, signingPayload, transferCalldata, decodeSignedTx, applySignature } from '../../src/pay/evm/tx';
import { microToChainValue } from '../../src/pay/units';

const SEED = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const TOKEN = 'signer-test-token-0123456789abcdef';
const CONTRACT = '0x55d398326f99059ff775485246999027b3197955';
/** Адрес, который «принадлежит нам» и указан в секрете получателя. */
const HOT = '0x' + 'aa'.repeat(20);
const AMOUNT = 42_500_000; // 42.5 USDT
/** USDT-контракт Polygon (USDT0) — отдельный: шкала там 6 знаков. */
const POL_CONTRACT = `0x${'cc'.repeat(20)}`;
const INDEX = 3;

function env(patch: Record<string, string> = {}): SignerEnv {
  return {
    SIGNER_TOKEN: TOKEN,
    SIGNER_SEED: SEED,
    SIGNER_SWEEP_ENABLED: 'on',
    SIGNER_SWEEP_DESTINATION: HOT,
    SIGNER_EVM_CONTRACT: CONTRACT,
    SIGNER_EVM_CHAIN_IDS: '56',
    ...patch,
  } as SignerEnv;
}

interface SweepFields {
  chainId: number;
  nonce: number;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
  to: string;
  value: bigint;
  data: string;
}

/**
 * Тело запроса. `recipient`/`data`/`amountMicro` разведены намеренно: «в `data`
 * один получатель и сумма, в описании другой» — главный способ увести сбор, и
 * сверка обязана ловить именно это. Хеш считается из того, что реально в `tx`;
 * для заведомо битых полей (ставка 0, приоритет выше maxFee) хеша не бывает —
 * тогда заявляем пустой, и Signer обязан отказать по проверке поля, а не по
 * несовпадению хеша.
 */
async function body(over: {
  index?: number; address?: string; recipient?: string; amountMicro?: number; dataMicro?: number;
  dataRecipient?: string; tx?: Partial<SweepFields>; signingHash?: string | null; chain?: 'bsc' | 'polygon';
} = {}) {
  const chain = over.chain ?? 'bsc';
  const index = over.index ?? INDEX;
  // Индекс может быть заведомо чужим (-1, дробь) — тогда адреса просто нет, и
  // отказ придёт раньше, чем до него дело дойдёт.
  const derived = Number.isInteger(index) && index >= 0 && index < 0x80000000
    ? await deriveEvmKey(SEED, index)
    : null;
  const recipient = over.recipient ?? HOT;
  const amountMicro = over.amountMicro ?? AMOUNT;
  // Сумму в `data` берём отдельную: «ноль и дробь» иначе убили бы сам тест на
  // стадии сборки запроса (`microToChainValue` их не принимает).
  const dataAmount = Number.isSafeInteger(amountMicro) && (amountMicro as number) > 0
    ? amountMicro : (over.dataMicro ?? AMOUNT);
  const tx: SweepFields = {
    chainId: chain === 'polygon' ? 137 : 56,
    nonce: 11,
    maxPriorityFeePerGas: 1_000_000_000n,
    maxFeePerGas: 3_000_000_000n,
    gasLimit: 80_000n,
    to: chain === 'polygon' ? POL_CONTRACT : CONTRACT,
    value: 0n,
    data: transferCalldata(over.dataRecipient ?? recipient, microToChainValue(over.dataMicro ?? dataAmount, chain)),
    ...over.tx,
  };
  let hash = '';
  try {
    hash = signingHash(tx);
  } catch {
    hash = '';
  }
  return {
    index,
    address: over.address ?? (derived ? evmAddressFromPrivateKey(derived.privateKey) : `0x${'11'.repeat(20)}`),
    tx: {
      chainId: tx.chainId,
      nonce: tx.nonce,
      maxPriorityFeePerGas: tx.maxPriorityFeePerGas.toString(),
      maxFeePerGas: tx.maxFeePerGas.toString(),
      gasLimit: tx.gasLimit.toString(),
      to: tx.to,
      value: tx.value.toString(),
      data: tx.data,
    },
    // `null` — «заявить неверный хеш».
    signingHash: over.signingHash === null ? `0x${'00'.repeat(32)}` : hash,
    recipient,
    amountMicro,
  };
}

async function sign(over: Parameters<typeof body>[0] = {}, e: SignerEnv = env()) {
  const request = new Request('https://signer/sign/evm/sweep', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(await body(over)),
  });
  const res = await handleSignEvmSweep(request, e);
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

describe('Signer: подпись сбора', () => {
  it('подписывает перевод на адрес из секрета — ключом индекса, а не горячим ключом', async () => {
    const derived = await deriveEvmKey(SEED, INDEX);
    const res = await sign();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, index: INDEX, from: evmAddressFromPrivateKey(derived.privateKey).toLowerCase() });
    const signature = String(res.body.signature);
    expect(String(res.body.hash)).toMatch(/^[0-9a-f]{64}$/);

    // Подпись — именно от ключа депозитного адреса: проверка публичным ключом
    // этого индекса, и НЕ публичным ключом горячего кошелька.
    const tx = await body();
    const fields: SweepFields = {
      chainId: 56, nonce: 11, maxPriorityFeePerGas: 1_000_000_000n, maxFeePerGas: 3_000_000_000n,
      gasLimit: 80_000n, to: CONTRACT, value: 0n, data: String(tx.tx.data),
    };
    const digest = keccak256(signingPayload(fields));
    expect(verifyDigest(digest, signature, publicKeyFromPrivate(derived.privateKey))).toBe(true);

    // И тело после вставки подписи читается сетью как «наш контракт, наш получатель».
    const raw = applySignature(fields, signature);
    const decoded = decodeSignedTx(raw);
    expect(decoded.to.toLowerCase()).toBe(CONTRACT);
    expect(decoded.data.slice(2 + 8 + 24, 2 + 8 + 64)).toBe(HOT.slice(2));
    expect(decoded.value).toBe(0n);
  });

  it('ручка выключена — 503, и семя не читается', async () => {
    expect((await sign({}, env({ SIGNER_SWEEP_ENABLED: 'off' }))).body).toMatchObject({ error: 'sweep_disabled' });
    expect((await sign({}, env({ SIGNER_SWEEP_ENABLED: '' }))).status).toBe(503);
  });

  it('получатель в секрете не задан — 503, а не «подпишем на нулевой адрес»', async () => {
    expect((await sign({}, env({ SIGNER_SWEEP_DESTINATION: '' }))).body).toMatchObject({ error: 'sweep_destination_missing' });
    expect((await sign({}, env({ SIGNER_SWEEP_DESTINATION: 'TQrQgG7kD1Jp8Z4xY2mVfNcLsKdAeBhRt' }))).body)
      .toMatchObject({ error: 'sweep_destination_missing' });
  });

  it('семян нет — 503 seed_missing, а не подпись «на пустом»', async () => {
    expect((await sign({}, env({ SIGNER_SEED: '' }))).body).toMatchObject({ error: 'seed_missing' });
  });

  it('чужой получатель в описании — отказ, даже если `data` обещает наш', async () => {
    const thief = '0x' + 'bb'.repeat(20);
    // «Взломанный воркер»: recipient = чужой, data = наш HOT.
    expect((await sign({ recipient: thief, dataRecipient: HOT })).body).toMatchObject({ error: 'recipient_mismatch' });
    // И наоборот: описание совпадает с `data`, но оба — чужой адрес.
    expect((await sign({ recipient: thief, dataRecipient: thief })).body).toMatchObject({ error: 'destination_not_allowed' });
  });

  it('чужой контракт USDT — отказ, пока семя ещё не тронуто', async () => {
    expect((await sign({ tx: { to: `0x${'11'.repeat(20)}` } })).body).toMatchObject({ error: 'contract_mismatch' });
  });

  it('сеть не из allowlist — chain_not_allowed', async () => {
    expect((await sign({ tx: { chainId: 137 } })).body).toMatchObject({ error: 'chain_not_allowed' });
    expect((await sign({ tx: { chainId: 1 } })).body).toMatchObject({ error: 'chain_not_allowed' });
    // Polygon включаем явно — и тогда обязана сойтись и шкала (6 знаков), и
    // контракт: «контракт BNB в Polygon» Signer не подпишет никогда.
    const ok = await sign({ chain: 'polygon' }, env({ SIGNER_EVM_CHAIN_IDS: '56,137', SIGNER_EVM_CONTRACT_POL: POL_CONTRACT }));
    expect(ok.status).toBe(200);
    expect((await sign({ chain: 'polygon', tx: { to: CONTRACT } }, env({ SIGNER_EVM_CHAIN_IDS: '56,137', SIGNER_EVM_CONTRACT_POL: POL_CONTRACT }))).body)
      .toMatchObject({ error: 'contract_mismatch' });
  });

  it('gas limit выше потолка сбора — отказ: «газ на миллион» сжигает кошелёк игрока', async () => {
    expect((await sign({ tx: { gasLimit: 90_000n } })).body).toMatchObject({ error: 'bad_gas_limit' });
    expect((await sign({ tx: { gasLimit: 21_000n } })).status).toBe(200);
    expect((await sign({ tx: { gasLimit: 20_000n } })).body).toMatchObject({ error: 'bad_gas_limit' });
  });

  it('ставка газа: ноль и «выше потолка» — отказами, а не дорогой транзакцией', async () => {
    expect((await sign({ tx: { maxFeePerGas: 0n } })).body).toMatchObject({ error: 'gas_price_too_low' });
    expect((await sign({ tx: { maxFeePerGas: 21_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n } })).body)
      .toMatchObject({ error: 'gas_price_too_high' });
    expect((await sign({ tx: { maxPriorityFeePerGas: 4_000_000_000n, maxFeePerGas: 3_000_000_000n } })).body)
      .toMatchObject({ error: 'priority_above_max_fee' });
  });

  it('заявленный хеш не совпадает с телом — hash_mismatch', async () => {
    expect((await sign({ signingHash: null })).body).toMatchObject({ error: 'hash_mismatch' });
  });

  it('сумма в теле ≠ заявленной — amount_mismatch; ноль и дробь — bad_amount', async () => {
    expect((await sign({ dataMicro: AMOUNT + 1 })).body).toMatchObject({ error: 'amount_mismatch' });
    expect((await sign({ amountMicro: 0 })).body).toMatchObject({ error: 'bad_amount' });
    expect((await sign({ amountMicro: 1.5 })).body).toMatchObject({ error: 'bad_amount' });
  });

  it('потолок одной сборки: выше — отказ, ровно на границе — подпись', async () => {
    const max = '50000000'; // 50 USDT
    expect((await sign({ amountMicro: 50_000_001 }, env({ SIGNER_SWEEP_MAX_MICRO: max }))).body)
      .toMatchObject({ error: 'above_sweep_limit' });
    expect((await sign({ amountMicro: 50_000_000 }, env({ SIGNER_SWEEP_MAX_MICRO: max }))).status).toBe(200);
  });

  it('адрес не из этого индекса — address_mismatch; индекс чужой — bad_index', async () => {
    expect((await sign({ address: `0x${'99'.repeat(20)}` })).body).toMatchObject({ error: 'address_mismatch' });
    for (const index of [-1, 1.5, Number.MAX_SAFE_INTEGER]) {
      expect((await sign({ index })).body).toMatchObject({ error: 'bad_index' });
    }
  });

  it('собирать «с себя на себя» нельзя — source_is_destination', async () => {
    const self = evmAddressFromPrivateKey((await deriveEvmKey(SEED, INDEX)).privateKey);
    // Получатель = адрес самого индекса: и `data`, и описание ведут «на себя».
    expect((await sign({ recipient: self }, env({ SIGNER_SWEEP_DESTINATION: self }))).body)
      .toMatchObject({ error: 'source_is_destination' });
  });

  it('не `transfer` в data — отказа, а не «подпишем что дали»', async () => {
    expect((await sign({ tx: { data: '0x' } })).body).toMatchObject({ error: 'not_a_transfer_call' });
    expect((await sign({ tx: { data: `0x${'ff'.repeat(68)}` } })).body).toMatchObject({ error: 'not_a_transfer_call' });
    // `value` nonzero — это перевод нативки, а не USDT: собираем мы только токен.
    expect((await sign({ tx: { value: 1n } })).body).toMatchObject({ error: 'value_not_zero' });
  });

  it('без токена и с чужим токеном — 401, до разбора тела', async () => {
    for (const token of ['', 'wrong-token-0123456789abcdef']) {
      const res = await handleSignEvmSweep(new Request('https://signer/sign/evm/sweep', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(await body()),
      }), env());
      // Пустой заголовок — «не представился» (401), чужой токен — «не пущу» (403).
      expect(res.status).toBe(token ? 403 : 401);
    }
  });
});
