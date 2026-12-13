import type { AuthContext } from '../auth/guards';
import type { Env } from '../env';
import { json, readJsonSoft } from '../http/response';
import { addressMatchesChain, displayAddress, ensureAddress, findAddress, signerDeriver } from '../pay/addresses';
import { chainSpec, chainSpecFor, enabledChains, enabledDepositChains, evmChainSpecs, type ChainSpec } from '../pay/chain';
import { payFlags, publicFlags, walletState } from '../pay/flags';
import { depositTxidFromRef, payBalanceMicro, payHistory } from '../pay/ledger';
import { qrPng } from '../pay/qr';
import { prizeSharePercent, usdtPoolBlock } from '../pay/pool';
import { SWEEP_FEE_SUN, accountBalances, sweepChainDeps, sweepPlan } from '../pay/sweep';
import { evmChainId } from '../pay/evm/config';
// `evmRpcFor` остался здесь: план сбора и отчёт о платёжеспособности читают сеть
// сами. Путь самой выплаты (газ → подпись → отправка) переехал в
// `pay/evm/payoutSend`, и дублировать его в маршруте нельзя.
import { evmRpcFor } from '../pay/evm/broadcast';
import {
  maxGasPriceWei, PAYOUT_RUN_LIMIT, formatPayoutQueueReport, pendingPayoutQueue, runEvmPayoutQueue,
  sendOneEvmPayout,
} from '../pay/evm/payoutSend';
import { evmAccountBalances, evmHotWalletState } from '../pay/evm/balances';
import { evmSweepPlan, formatSweepTotals } from '../pay/evm/sweep';
import { isTestnetNetwork } from '../pay/flags';
import { hotWalletState } from '../pay/hotwallet';
import { solvencySheet } from '../pay/solvency';
import {
  MAX_PRIZE_AWARD_MICRO, PrizeError, awardPrize, listPrizes, prizeSummary,
} from '../pay/prize';
import { ensurePaySchema, PAY_SCHEMA_VERSION, PAY_TABLES } from '../pay/schema';
import {
  SWEEP_CONFIRM, SWEEP_IDEM_PREFIX, SWEEP_RUN_LIMIT, SweepError, evmSweepSignerClient, listSweeps, runEvmSweep,
} from '../pay/evm/sweeps';
import { ADJUST_CONFIRM, MAX_ADJUST_MICRO, AdjustError, adjustBalance, adjustStatus, parseAdjustInput, pendingWithdrawalMicro } from '../pay/adjust';
import { writeAdminAudit } from '../admin/accounts';
import { ensureAdminSchema } from '../admin/schema';
import { findUserByRef } from './admin';
import { ShopError, catalogForClient, entitlements, premiumStatus, purchase } from '../pay/shop';
import { formatMicroUsdt, isMicroAmount, parseUsdtToMicro } from '../pay/tron/amount';
import { usdtContract } from '../pay/tron/contracts';
import { parsePayChain, type PayChain } from '../pay/units';
import { readCursor } from '../pay/evm/deposits';
import { requireAdmin, requireOwner } from '../http/admin';
import {
  DAILY_LIMIT_MICRO, MAX_WITHDRAW_MICRO, PayoutError, approveWithdrawal, confirmWithdrawal, minWithdrawMicro,
  failWithdrawal, listWithdrawals, markBroadcast, markSent, requestWithdrawal, reserveWithdrawal,
  withdrawalQueue,
} from '../pay/payouts';
import { isPayoutsStopped, reconcile, setPayoutsStop } from '../pay/reconcile';
import { ownedCosmetics } from '../pay/cosmetics';
import { BroadcastError, sendUsdt, signerClient, trongridTransport } from '../pay/broadcast';
import { trongridFetcher } from '../pay/monitor';
import { usdtContract as usdtContractOf } from '../pay/tron/contracts';
import { ApiError } from '../world/errors';

// Astra Pay: маршруты.
//
// На этапе 3–8 открыты каталог, баланс и покупка. Ни приёма денег, ни выплат
// снаружи по-прежнему нет: депозиты появляются только из монитора блокчейна,
// выплаты — только после этапа 10 и отдельного решения.
//
// Все денежные маршруты закрыты флагом: пока `PURCHASES_ENABLED` выключен,
// покупка отвечает `503 purchases_disabled`, а не «тихо не работает».

export async function payStatus(env: Env): Promise<Response> {
  const flags = payFlags(env);
  // Status describes the first supported deposit rail, not a legacy payout chain.
  // This prevents an old PAY_CHAIN=tron setting from advertising TRON/USDT.
  const depositConfig = enabledDepositChains(env);
  const activeDepositChain = depositConfig.chains[0] ?? 'bsc';
  const spec = chainSpecFor(env, activeDepositChain, flags);
  // Базу трогаем только когда это осмысленно: при выключенных деньгах запрос не
  // должен стоить ни одного DDL-запроса к D1.
  const touchDb = flags.payments || flags.schemaCheck;
  const ready = touchDb ? await ensurePaySchema(env.DB) : null;
  return json({
    ok: true,
    service: 'astra-pay',
    version: PAY_SCHEMA_VERSION,
    network: flags.network,
    chain: spec.chain,
    networkLabel: spec.label,
    asset: spec.asset,
    decimals: spec.decimals,
    contract: spec.contract,
    // Что из денежного контура реально готово на этой цепи: «сеть выбрана» и
    // «код умеет» — разные вещи, и игрок должен видеть вторую.
    rail: spec.ready,
    confirmations: spec.confirmations,
    // Все сети, которые игрок может выбрать: витрина рисует переключатель по
    // этому списку, а не по своему предположению. `chainConfigError` при этом
    // означает «список пуст, потому что в names опечатка» — и говорит причину.
    networks: payNetworks(env, flags),
    railError: flags.chainConfigError ? flags.chainConfigDetail : depositConfig.error,
    flags: publicFlags(flags),
    // off — деньги выключены; signer_required — включены, но кошельки ещё не
    // выдаются (не настроен Signer); ready — можно покупать и принимать USDC.
    wallets: depositConfig.error ? 'chain_misconfigured' : walletState(env, flags),
    // null — база не проверялась (деньги выключены), 'ready' — таблицы на месте.
    schema: ready === null ? 'off' : ready ? 'ready' : 'error',
    tables: PAY_TABLES.length,
    now: Date.now(),
  }, 200, { 'Cache-Control': 'no-store' });
}

/** Каталог. Цены — серверные; выключенные товары не показываются. */
/**
 * Сети, доступные игроку, в том виде, как их рисует витрина.
 *
 * Отдельная функция потому, что список нужен и в `/pay/status.json`, и в
 * `/pay/products`: расхождение в нём = «магазин предлагает сеть, которой нет».
 * Активная цепь идёт первой — её клиент выбирает по умолчанию.
 */
export function payNetworks(env: Env, flags = payFlags(env)): Array<Record<string, unknown>> {
  const depositConfig = enabledDepositChains(env);
  if (depositConfig.error) return [];
  const specs = depositConfig.chains.map((chain) => chainSpecFor(env, chain, flags));
  return specs.map((spec) => ({
    chain: spec.chain,
    label: spec.label,
    asset: spec.asset,
    decimals: spec.decimals,
    confirmations: spec.confirmations,
    contract: spec.contract,
    // Готовность именно этой сети: «BNB работает, Polygon ещё нет» — нормальное
    // состояние на время раскатки, и витрина обязана показать её неактивной, а не
    // прятать или, хуже того, давать адрес, по которому никто не смотрит.
    ready: spec.ready.deposits && Boolean(spec.contract),
    rail: spec.ready,
    explorer: { name: spec.explorerName, url: spec.explorer },
  }));
}

export async function payProducts(env: Env): Promise<Response> {
  const flags = payFlags(env);
  // Выключенный контур не должен выглядеть как «магазин с пустыми полками»:
  // 200 с пустым каталогом индексируется поисковиками, цитируется игроками как
  // «магазин сломался» и вообще ничем не отличается от реальной пустоты.
  // Включённые покупки при пустом каталоге — другое дело: это честное «товаров
  // пока нет», оно остаётся 200.
  if (!flags.payments) throw new ApiError(503, 'payments_disabled');
  const depositConfig = enabledDepositChains(env);
  const activeDepositChain = depositConfig.chains[0] ?? 'bsc';
  const spec = chainSpecFor(env, activeDepositChain, flags);
  return json({
    ok: true,
    purchasesEnabled: flags.purchases,
    wallets: depositConfig.error ? 'chain_misconfigured' : walletState(env, flags),
    // The selected token/network comes from the same allowlisted spec as address generation.
    asset: spec.asset,
    balanceAsset: 'USD',
    chain: spec.chain,
    networkLabel: spec.label,
    networks: payNetworks(env, flags),
    products: catalogForClient(),
    now: Date.now(),
  }, 200, { 'Cache-Control': 'public, max-age=300' });
}

/**
 * Личный адрес для депозитов. Адрес выдаётся один раз и не меняется — иначе
 * игрок отправит деньги на старый адрес и они потеряются.
 *
 * Без Signer-контура адрес не выдаётся: `503 signer_not_configured`. Это
 * осознанно — «временный» адрес из ниоткуда хуже, чем понятная ошибка.
 */
/**
 * Адрес пополнения текущего игрока — одна функция на `/pay/address.json` и на
 * `/pay/qr`. Разделять проверки нельзя: картинка, показанная там, где адрес
 * ещё не готов, отправляет деньги в никуда точно так же, как нажатая «Купить».
 */
async function depositAddress(
  env: Env, auth: AuthContext, requestedChain = '',
): Promise<{ address: string; spec: ChainSpec }> {
  const flags = payFlags(env);
  if (!flags.deposits) throw new ApiError(503, 'deposits_disabled');
  // Сеть «похожа на неизвестную» — это не «возьмём первую»: игрок может увидеть
  // адрес одной сети, а монитор будет смотреть другую. Молчать дороже.
  if (flags.chainConfigError) throw new ApiError(503, 'pay_chain_unknown');
  // New deposit rails are strictly EVM + USDC. The active legacy chain may still
  // be TRON for old payout rows, but it must never select a deposit address.
  const depositConfig = enabledDepositChains(env);
  if (depositConfig.error) throw new ApiError(503, 'deposit_chain_not_scanned');
  const allowed = depositConfig.chains;
  let chain: PayChain | null = allowed.includes(flags.chain) ? flags.chain : allowed[0] ?? null;
  if (requestedChain) {
    chain = parsePayChain(requestedChain);
    if (!chain) throw new ApiError(400, 'bad_chain');
    if (!allowed.includes(chain)) throw new ApiError(409, 'chain_not_enabled');
  }
  if (!chain) throw new ApiError(503, 'deposit_chain_not_scanned');
  // A deposit address is exposed only for the exact token/chain pair the EVM
  // scanner recognizes. No legacy TRON or USDT address can leak through here.
  const spec = chainSpecFor(env, chain, flags);
  if (spec.chain === 'tron' || spec.asset !== 'USDC') throw new ApiError(503, 'deposit_asset_not_supported');
  if (!spec.ready.addresses || !spec.ready.deposits) throw new ApiError(503, spec.ready.reason || 'rail_not_ready');
  if (!spec.contract) throw new ApiError(503, 'usdc_contract_missing');
  if (!(await ensurePaySchema(env.DB))) throw new ApiError(503, 'pay_unavailable');

  const existing = await findAddress(env.DB, auth.userId, spec.chain);
  if (existing) {
    if (!addressMatchesChain(existing.address, spec.chain)) {
      // Колонка `chain` говорит «этот адрес нашей цепи», а формат — что нет.
      // Такое возможно только после ручной правки базы; показывать его нельзя,
      // начисление на него невозможно, и молча перевыпустить тоже (старый
      // адрес мог уже светиться игроку).
      throw new ApiError(409, 'address_chain_mismatch');
    }
    return { address: displayAddress(spec.chain, existing.address), spec };
  }

  try {
    const created = await ensureAddress(
      env.DB, auth.userId, signerDeriver(env, spec.chain), Date.now(), spec.chain,
    );
    return { address: displayAddress(spec.chain, created.address), spec, index: created.index, isNew: created.created } as {
      address: string; spec: ChainSpec; index: number; isNew: boolean;
    };
  } catch (e) {
    if (e instanceof ApiError) throw e;
    const code = e instanceof Error ? e.message : 'signer_error';
    if (code === 'signer_not_configured') throw new ApiError(503, 'signer_not_configured');
    throw new ApiError(502, 'signer_unavailable');
  }
}

export async function payAddress(env: Env, auth: AuthContext, request?: Request): Promise<Response> {
  const flags = payFlags(env);
  const found = await depositAddress(env, auth, request ? new URL(request.url).searchParams.get('chain') ?? '' : '');
  const spec = found.spec;
  const created = 'isNew' in found ? found.isNew : false;
  return json({
    ok: true,
    address: found.address,
    index: 'index' in found ? found.index : undefined,
    created,
    network: flags.network, chain: spec.chain, networkLabel: spec.label,
    asset: spec.asset, contract: spec.contract,
    // Витрина печатает предупреждение про дробную часть только там, где она
    // правда отбрасывается, — поэтому знаки и подтверждения едут вместе с адресом.
    decimals: spec.decimals, confirmations: spec.confirmations,
    // Ссылка на эксплорер — не «украшение», а способ игрока проверить себя без
    // нашего слова: адрес и сеть он видит, а «записан ли перевод» — только в сети.
    explorer: { name: spec.explorerName, addressUrl: spec.addressUrl(found.address) },
  }, created ? 201 : 200);
}

/**
 * QR адреса пополнения. Рендерит сервер: клиентская библиотека QR означала бы,
 * что адрес игрока уходит на чужой CDN или что в бандле лежит ещё один
 * криптографический код, который никто не сверял. Сюда игрок попадает только со
 * своей сессией, и в картинке не может оказаться ничего, кроме его адреса.
 */
export async function payQr(env: Env, auth: AuthContext, request: Request): Promise<Response> {
  const found = await depositAddress(env, auth, new URL(request.url).searchParams.get('chain') ?? '');
  const url = new URL(request.url);
  const scale = Number.parseInt(url.searchParams.get('scale') ?? '6', 10);
  const png = await qrPng(found.address, { scale: Number.isFinite(scale) ? scale : undefined });
  return new Response(png, {
    status: 200,
    headers: {
      'Content-Type': 'image/png',
      // Приватное и без кэша: адрес игрока не должен остаться в общем кэше
      // прокси — и не пережить отзыв сессии.
      'Cache-Control': 'private, no-store',
      // Картинка генерируется под запрос, и любое её переиспользование — это
      // чужой попытка угадать ссылку. `nosniff` запрещает браузеру «догадаться»,
      // что в ответе не растр; CSP и DENY на всякий случай закрывают и просмотр
      // ответа как документа (вкладка «открыть картинку по ссылке»).
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Frame-Options': 'DENY',
    },
  });
}

/** Баланс, история и купленная косметика — только для владельца. */
export async function payAccount(env: Env, auth: AuthContext): Promise<Response> {
  if (!(await ensurePaySchema(env.DB))) throw new ApiError(503, 'pay_unavailable');
  const flags = payFlags(env);
  const now = Date.now();
  const [balanceMicro, history, owned, premium] = await Promise.all([
    payBalanceMicro(env.DB, auth.userId),
    payHistory(env.DB, auth.userId, 50),
    entitlements(env.DB, auth.userId),
    premiumStatus(env.DB, auth.userId, now),
  ]);
  // Ссылка строится по chain/network самой записи, а не по текущему PAY_CHAIN:
  // одинаковый 0x txid на Polygon и BNB обязан открывать свой explorer.
  const rows = history.map((row) => {
    const txid = row.reason === 'deposit' ? depositTxidFromRef(row.ref) : '';
    if (!txid || !row.chain) return row;
    const network = row.network || flags.network;
    const spec = chainSpecFor(env, row.chain, { network });
    return { ...row, txUrl: spec.txUrl(txid) };
  });
  return json({
    ok: true,
    asset: 'USD',
    balanceMicro,
    balance: formatMicroUsdt(balanceMicro),
    purchasesEnabled: flags.purchases,
    history: rows,
    entitlements: owned,
    premium,
    now,
  });
}

/** Покупка за баланс. Повтор с тем же `Idempotency-Key` не спишет дважды. */
export async function payPurchase(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const flags = payFlags(env);
  if (!flags.purchases) throw new ApiError(503, 'purchases_disabled');
  if (!(await ensurePaySchema(env.DB))) throw new ApiError(503, 'pay_unavailable');

  const body = await readJsonObject(request);
  const idemKey = request.headers.get('Idempotency-Key') ?? String(body.idemKey ?? '');
  const productId = String(body.productId ?? '');

  try {
    const result = await purchase(
      env.DB, { userId: auth.userId, productId, idemKey }, Date.now(),
      prizeSharePercent(env.POOL_PRIZE_SHARE),
    );
    // Купленное сразу видно другим: мир получает срок Premium и выбранный стиль.
    try {
      const owned = await ownedCosmetics(env.DB, auth.userId, Date.now());
      const skin = productId === 'skin_nebula' ? 'nebula' : productId === 'skin_ember' ? 'ember' : productId === 'premium_30' ? 'premium' : null;
      const payload: Record<string, unknown> = {};
      if (skin) { payload.frame = skin; payload.trail = skin; }
      if (productId === 'badge_pioneer') payload.badge = 'pioneer';
      await env.WORLD.get(env.WORLD.idFromName(auth.worldId)).syncPremium(
        auth.userId, owned.premiumUntil,
        { ...owned, ...(payload as { frame?: 'nebula'; trail?: 'nebula'; badge?: 'pioneer' }) },
      );
    } catch (e) {
      // Покупка уже прошла: сбой синхронизации косметики не отменяет её.
      console.error('cosmetic sync failed', e);
    }
    return json({
      ok: true,
      ...result,
      balance: formatMicroUsdt(result.balanceMicro),
    }, result.duplicated ? 200 : 201);
  } catch (e) {
    if (e instanceof ShopError) {
      if (e.code === 'unknown_product') throw new ApiError(404, 'unknown_product');
      if (e.code === 'insufficient_funds') throw new ApiError(402, 'insufficient_funds');
      if (e.code === 'bad_idem_key') throw new ApiError(400, 'bad_idem_key');
      throw new ApiError(409, e.code);
    }
    throw e;
  }
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  // Через общий читатель: он обрывает тело на 16 КиБ до парсинга. Денежные
  // маршруты — самое место, где «а что если прислать 5 МеБ» задают не игроки.
  return readJsonSoft(request);
}


// --- Выплаты (этап 10) --------------------------------------------------------
//
// Заявку создаёт игрок, подтверждает админ. Пока `PAYOUTS_ENABLED` выключен,
// маршрут отвечает 503: «кнопка есть, денег нет» — честнее, чем тишина.
// Подписи и отправки в сети здесь ещё нет: это Signer (этап 9).

export async function payWithdrawals(env: Env, auth: AuthContext): Promise<Response> {
  if (!(await ensurePaySchema(env.DB))) throw new ApiError(503, 'pay_unavailable');
  const flags = payFlags(env);
  const [items, balanceMicro, stopped] = await Promise.all([
    listWithdrawals(env.DB, auth.userId, 20),
    payBalanceMicro(env.DB, auth.userId),
    isPayoutsStopped(env.DB),
  ]);
  // Keep the choices and limits on the same server-side allowlist that accepts
  // POST /pay/withdraw. The browser must not invent a chain or its minimum.
  const payoutConfig = enabledChains(env);
  const withdrawalNetworks = payoutConfig.error ? [] : payoutConfig.chains.map((chain) => {
    const spec = chainSpecFor(env, chain, flags);
    return {
      chain,
      label: spec.label,
      asset: spec.asset,
      ready: Boolean(spec.ready.payouts),
      minAmountMicro: minWithdrawMicro(chain),
    };
  });
  const activeSpec = chainSpec(env, flags);
  return json({
    ok: true,
    asset: 'USD',
    withdrawalAsset: activeSpec.asset,
    balanceMicro,
    balance: formatMicroUsdt(balanceMicro),
    payoutsEnabled: flags.payouts && !stopped,
    stopped,
    withdrawalNetworks,
    // Keep the active-chain minimum for older clients; new clients use the
    // per-network value above so the selected chain always shows the right one.
    minAmountMicro: minWithdrawMicro(activeSpec.chain),
    maxAmountMicro: MAX_WITHDRAW_MICRO,
    dailyLimitMicro: DAILY_LIMIT_MICRO,
    items,
    now: Date.now(),
  });
}

export async function payWithdraw(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const flags = payFlags(env);
  if (!flags.payouts) throw new ApiError(503, 'payouts_disabled');
  if (!(await ensurePaySchema(env.DB))) throw new ApiError(503, 'pay_unavailable');
  if (await isPayoutsStopped(env.DB)) throw new ApiError(409, 'payouts_stopped');

  const body = await readJsonObject(request);
  const idemKey = request.headers.get('Idempotency-Key') ?? String(body.idemKey ?? '');
  // Сеть заявки выбирает игрок (там, где их несколько), и она же записывается в
  // строку: платить потом надо по ней, а не по `PAY_CHAIN` момента отправки.
  // Иначе «мы включили Polygon» меняет сеть у уже созданной заявки.
  const { chains, error: chainsError } = enabledChains(env);
  if (chainsError) throw new ApiError(503, 'pay_chain_unknown');
  const requested = String(body.chain ?? '').trim();
  const chain = requested ? parsePayChain(requested) : chains[0] ?? null;
  if (!chain) throw new ApiError(400, requested ? 'bad_chain' : 'pay_chain_unknown');
  if (!chains.includes(chain)) throw new ApiError(409, 'chain_not_enabled');
  try {
    const result = await requestWithdrawal(env.DB, {
      userId: auth.userId,
      address: String(body.address ?? ''),
      amountMicro: Number(body.amountMicro ?? 0),
      idemKey,
      // Формат адреса — по цепи заявки: TRON и EVM проверяются по-разному, и
      // «примем любой» означает «зарезервируем деньги на несуществующий адрес».
      chain,
    }, Date.now());
    return json({
      ok: true,
      withdrawal: result.withdrawal,
      amount: formatMicroUsdt(result.withdrawal.amount_micro),
      chain,
      // Минимум и потолок называем вслух: игрок выбирает сеть, и «в этой сети
      // можно от 1 USDT» он должен увидеть, а не вычислять по отказу 422.
      minAmount: formatMicroUsdt(minWithdrawMicro(chain)),
      duplicated: result.duplicated,
    }, result.duplicated ? 200 : 201);
  } catch (e) {
    if (e instanceof PayoutError) throw new ApiError(payoutStatus(e.code), e.code);
    throw e;
  }
}

function payoutStatus(code: string): number {
  if (code === 'bad_address' || code === 'bad_amount' || code === 'bad_idem_key') return 400;
  if (code === 'insufficient_funds') return 402;
  if (code === 'broadcast_pending') return 503;
  if (code === 'daily_limit' || code === 'status_changed') return 409;
  if (code === 'below_minimum' || code === 'above_maximum') return 422;
  return 400;
}

// --- Админка платежей (этап 11) ----------------------------------------------

export async function adminPay(request: Request, env: Env): Promise<Response> {
  await requireAdmin(request, env);
  if (!(await ensurePaySchema(env.DB))) throw new ApiError(503, 'pay_unavailable');
  const now = Date.now();
  const flags = payFlags(env);
  const spec = chainSpec(env, flags);
  const [report, queue, poolBlock, cursor, addrSplit] = await Promise.all([
    reconcile(env.DB, now), withdrawalQueue(env.DB, 50), usdtPoolBlock(env.DB, now),
    // Где стоит сканер: по курсору видно, что приём встал (нода молчит, сеть
    // выросла, а мы всё ещё на старом блоке).
    readCursor(env.DB, spec.chain, spec.contract).catch(() => 0),
    // Сколько активных адресов относится к активной цепи: при переезде это
    // единственное число, по которому видно, что игрокам надо выдать новые.
    // Считается по колонке `chain`, а не по маске адреса: «T%»/«0x%» — эвристика
    // формата, `chain` — утверждение, сделанное при выдаче.
    env.DB.prepare(
      // Разбивка по всем трём цепям: с двумя EVM-сетями «остальное = tron»
      // перестало быть истиной, и polygon-адреса исчезли бы из отчёта.
      `SELECT SUM(CASE WHEN chain = 'bsc' THEN 1 ELSE 0 END) AS bsc,
              SUM(CASE WHEN chain = 'polygon' THEN 1 ELSE 0 END) AS polygon,
              SUM(CASE WHEN chain = 'tron' THEN 1 ELSE 0 END) AS tron
         FROM pay_addresses WHERE active = 1`,
    ).first<{ bsc: number | null; polygon: number | null; tron: number | null }>(),
  ]);
  return json({
    ok: true,
    // `autorun` — только здесь: публичный `/pay/status.json` не должен объявлять,
    // что деньги уходят сами (это подсказка для того, кто ищет момент, когда
    // кошелёк не смотрит). Админу же без этого не объяснить, почему очередь стоит.
    flags: { ...publicFlags(flags), autorun: flags.autorun },
    chain: {
      name: spec.chain, label: spec.label, network: spec.network,
      decimals: spec.decimals, contract: spec.contract, confirmations: spec.confirmations,
      cursor, ready: spec.ready,
      addresses: {
        active: Number(addrSplit?.[spec.chain] ?? 0),
        // «Другая цепь» — сумма по остальным: их может быть две (старый TRON плюс
        // вторая EVM), и админ обязан увидеть, что адреса живы, а не «потеряны».
        otherChain: Number(addrSplit?.tron ?? 0) + Number(addrSplit?.bsc ?? 0)
          + Number(addrSplit?.polygon ?? 0) - Number(addrSplit?.[spec.chain] ?? 0),
      },
    },
    reconcile: report,
    queue,
    // Призовой фонд сезона: доля выручки магазина (POOL_PRIZE_SHARE), не взносы.
    pool: poolBlock,
    now,
  }, 200, { 'Cache-Control': 'no-store' });
}

const ACTIONS: Record<string, (db: D1Database, id: string, body: Record<string, unknown>, now: number) => Promise<unknown>> = {
  approve: (db, id, _b, now) => approveWithdrawal(db, id, now),
  reserve: (db, id, _b, now) => reserveWithdrawal(db, id, now),
  broadcast: (db, id, b, now) => markBroadcast(db, id, {
    txid: b.txid ? String(b.txid) : undefined,
    attempt: b.attempt === undefined ? 1 : Number(b.attempt),
    error: b.error ? String(b.error) : undefined,
  }, now),
  sent: (db, id, b, now) => markSent(db, id, String(b.txid ?? ''), now),
  confirm: (db, id, _b, now) => confirmWithdrawal(db, id, now),
  fail: (db, id, b, now) => failWithdrawal(db, id, String(b.reason ?? 'manual'), now),
};

export async function adminPayWithdrawal(request: Request, env: Env): Promise<Response> {
  // Движение денег: не для помощника. Младший доступ видит очередь и сверку,
  // но одобрять, отправлять и снимать стоп может только владелец.
  requireOwner(await requireAdmin(request, env));
  if (!(await ensurePaySchema(env.DB))) throw new ApiError(503, 'pay_unavailable');
  const body = await readJsonObject(request);
  const id = String(body.id ?? '');
  const action = String(body.action ?? '');
  const handler = ACTIONS[action];
  if (!id || !handler) throw new ApiError(400, 'bad_action');
  try {
    const withdrawal = await handler(env.DB, id, body, Date.now());
    return json({ ok: true, action, withdrawal });
  } catch (e) {
    if (e instanceof PayoutError) throw new ApiError(payoutStatus(e.code), e.code);
    throw e;
  }
}

export async function adminPayStop(request: Request, env: Env): Promise<Response> {
  // Движение денег: не для помощника. Младший доступ видит очередь и сверку,
  // но одобрять, отправлять и снимать стоп может только владелец.
  requireOwner(await requireAdmin(request, env));
  if (!(await ensurePaySchema(env.DB))) throw new ApiError(503, 'pay_unavailable');
  const body = await readJsonObject(request);
  const stop = body.stop !== false;
  const now = Date.now();
  await setPayoutsStop(env.DB, stop, String(body.reason ?? 'manual'), now);
  return json({ ok: true, stop, now });
}


// --- Реальная отправка (этап 10, тестнет) -------------------------------------

/**
 * Собрать, подписать и отправить выплату. Вызывается админом по заявке в
 * состоянии `reserved`: пока заявка не зарезервирована, деньги с баланса не
 * списаны, и отправлять нечего.
 *
 * Без `SIGNER` и `PAY_HOT_ADDRESS` маршрут отвечает 503: лучше явная ошибка,
 * чем «будто отправили».
 */
export async function adminPaySend(request: Request, env: Env): Promise<Response> {
  // Движение денег: не для помощника. Младший доступ видит очередь и сверку,
  // но одобрять, отправлять и снимать стоп может только владелец.
  requireOwner(await requireAdmin(request, env));
  if (!(await ensurePaySchema(env.DB))) throw new ApiError(503, 'pay_unavailable');
  const flags = payFlags(env);
  if (!flags.payments) throw new ApiError(503, 'payments_disabled');
  if (!flags.payouts) throw new ApiError(503, 'payouts_disabled');
  if (await isPayoutsStopped(env.DB)) throw new ApiError(409, 'payouts_stopped');

  const body = await readJsonObject(request);
  const id = String(body.id ?? '');
  if (!id) throw new ApiError(400, 'bad_id');

  const row = await env.DB.prepare(
    'SELECT id, user_id, address, chain, amount_micro, status, txid FROM pay_withdrawals WHERE id = ?',
  ).bind(id).first<{
    id: string; user_id: string; address: string; chain: string | null;
    amount_micro: number; status: string; txid: string | null;
  }>();
  if (!row) throw new ApiError(404, 'not_found');
  if (row.status !== 'reserved') throw new ApiError(409, 'not_reserved');

  // Сеть берём из строки заявки, а не из `PAY_CHAIN`: активная цепь может
  // смениться между «игрок подал заявку» и «админ нажал отправить», а деньги
  // обязаны уйти туда, куда их просили. Для старых строк без колонки — активная.
  const sendChain = parsePayChain(row.chain ?? '') ?? flags.chain;
  const { chains: sendChains } = enabledChains(env);
  if (!sendChains.includes(sendChain)) throw new ApiError(503, 'chain_not_enabled');
  const sendSpec = chainSpecFor(env, sendChain, flags);
  const owner = String(env.PAY_HOT_ADDRESS ?? '');
  // Сначала то, что чинится одной строчкой в секретах, потом «рельс не готов»:
  // среди причин 503 самая полезная та, по которой оператор может что-то сделать.
  if (!owner) throw new ApiError(503, 'hot_wallet_missing');
  if (!env.SIGNER) throw new ApiError(503, 'signer_not_configured');
  if (!sendSpec.ready.payouts) throw new ApiError(503, sendSpec.ready.reason || 'payouts_unavailable');
  // В EVM адрес получателя обязан пройти формат активной цепи: заявка
  // могла быть создана, когда сеть была другая.
  if (sendSpec.chain !== 'tron' && !sendSpec.isAddress(String(row.address ?? '').trim())) {
    throw new ApiError(409, 'address_chain_mismatch');
  }

  const attemptRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM pay_payouts WHERE withdrawal_id = ?')
    .bind(id).first<number>('c');
  const attempt = Number(attemptRow ?? 0) + 1;

  if (sendSpec.chain !== 'tron') {
    return await sendEvmPayout(env, sendSpec, row.id, row.address, Number(row.amount_micro), attempt);
  }

  // Платить нечем — говорим сразу и оставляем заявку в `reserved`.
  // Раньше такой перевод уходил в сеть и падал там, а игрок видел «отправляется».
  const wallet = await hotWalletState(
    sweepChainDeps(trongridFetcher(env.TRONGRID_API_KEY), flags.network, env),
    owner,
    Number(row.amount_micro),
  );
  if (wallet.blocker) {
    // 409, а не 502: ничего не сломалось, просто нечем платить. Заявка остаётся
    // `reserved`, деньги с баланса игрока уже списаны и не потеряны.
    return json({
      ok: false,
      error: wallet.blocker,
      withdrawal: { id: row.id, status: row.status, amount: formatMicroUsdt(Number(row.amount_micro)) },
      wallet: {
        address: wallet.address,
        usdt: wallet.usdt,
        shortfall: wallet.shortfall,
        trxSun: wallet.trxSun,
        needTrxSun: SWEEP_FEE_SUN,
      },
    }, 409);
  }

  try {
    const sent = await sendUsdt(trongridTransport(env), signerClient(env), {
      owner,
      to: String(row.address),
      amountMicro: Number(row.amount_micro),
      contract: usdtContractOf(env, flags.network),
    });
    const updated = await markBroadcast(env.DB, id, { txid: sent.txid, attempt }, Date.now());
    return json({ ok: true, txid: sent.txid, withdrawal: updated });
  } catch (e) {
    if (e instanceof BroadcastError) {
      await markBroadcast(env.DB, id, { attempt, error: e.message }, Date.now()).catch(() => null);
      throw new ApiError(502, e.code);
    }
    throw e;
  }
}


/** Слово подтверждения для «отправить всю очередь»: одно и то же у сбора и выплат. */
export const PAYOUT_QUEUE_CONFIRM = 'PAY';

/**
 * Выплата в EVM: газ, кошелёк, замок на nonce, подпись, отправка.
 *
 * Сама реализация — в `pay/evm/payoutSend.sendOneEvmPayout`, потому что тот же
 * шаг делает и cron-автомат. Здесь только перевод результата в HTTP-ответ:
 * два порядка действий (в кнопке проверка есть, в cron её забыли) — это способ
 * потерять деньги, а не ускорить выплаты.
 */
async function sendEvmPayout(
  env: Env, spec: ChainSpec, id: string, address: string, amountMicro: number, attempt: number,
): Promise<Response> {
  const result = await sendOneEvmPayout(env, spec, { id, address, amountMicro, attempt });
  if (result.ok) {
    return json({
      ok: true, txid: result.txid, withdrawal: result.withdrawal,
      explorer: result.explorer, nonce: result.nonce, maxGasCost: result.maxCostWei.toString(),
    });
  }
  if (result.kind === 'blocked') {
    // 409, а не 502: ничего не сломалось, просто нечем платить. Заявка остаётся
    // `reserved`, деньги с баланса игрока уже списаны и не потеряны.
    return json({
      ok: false,
      error: result.code,
      withdrawal: { id, status: 'reserved', amount: formatMicroUsdt(amountMicro) },
      wallet: result.wallet,
    }, 409);
  }
  throw new ApiError(result.http, result.code);
}

/**
 * Отправить очередь целиком: то же самое, что кнопка на каждой заявке, но одним
 * вызовом и в том же порядке. Нужен, чтобы «выплатить 300 заявок» не означало
 * «300 нажатий»: оператор жмёт один раз, дальше — идеальный ключ по заявке и
 * тот же замок на nonce, что и при ручной отправке.
 *
 * `dryRun: true` по умолчанию — как у сбора: сначала список того, что уйдёт,
 * потом само действие. Реальная отправка требует `confirm: "PAY"`.
 */
export async function adminPaySendQueue(request: Request, env: Env): Promise<Response> {
  requireOwner(await requireAdmin(request, env));
  if (!(await ensurePaySchema(env.DB))) throw new ApiError(503, 'pay_unavailable');
  const flags = payFlags(env);
  if (!flags.payments) throw new ApiError(503, 'payments_disabled');
  if (!flags.payouts) throw new ApiError(503, 'payouts_disabled');

  const body = await readJsonObject(request);
  const dryRun = body.dryRun !== false;
  const limit = Number.isFinite(Number(body.limit)) ? Math.max(1, Math.min(50, Number(body.limit))) : undefined;
  const queue = await pendingPayoutQueue(env.DB, evmEnabledChains(env), limit);
  if (dryRun) {
    return json({
      ok: true,
      dryRun: true,
      confirm: PAYOUT_QUEUE_CONFIRM,
      runLimit: PAYOUT_RUN_LIMIT,
      queue: queue.map((row) => ({
        id: row.id, chain: row.chain ?? flags.chain, amount: formatMicroUsdt(Number(row.amount_micro)),
      })),
      flags: { payouts: flags.payouts, autorun: flags.autorun, network: flags.network },
    }, 200, { 'Cache-Control': 'no-store' });
  }
  if (String(body.confirm ?? '') !== PAYOUT_QUEUE_CONFIRM) throw new ApiError(400, 'confirm_required');
  if (await isPayoutsStopped(env.DB)) throw new ApiError(409, 'payouts_stopped');
  // Пустой прогон — отказ, а не `ok: true` с нулями: «нажал „отправить очередь“,
  // сервер сказал ok, а игрок всё ещё без денег» — это тот случай, когда оператор
  // потом ищет проблему не там. Просмотр (`dryRun`) пустую очередь показывает честно.
  if (!queue.length) throw new ApiError(409, 'payout_queue_empty');

  const report = await runEvmPayoutQueue(env, { limit, flags, manual: true });
  console.log('pay payout queue run', report);
  return json({ ok: true, dryRun: false, ...report, summary: formatPayoutQueueReport(report) },
    200, { 'Cache-Control': 'no-store' });
}

/** Сколько сетей EVM включено — для очереди выплат (TRON платит другой путь). */
function evmEnabledChains(env: Env): PayChain[] {
  return enabledChains(env).chains.filter((c) => c === 'bsc' || c === 'polygon');
}

/**
 * Баланс кошелька для отчёта о фонде. Поля названы как у TRON (`trxSun`), чтобы
 * не переписывать вывод: в EVM это wei, и ниже по коду оно не используется.
 */
async function evmPrizeBalances(env: Env, owner: string): Promise<{ usdtMicro: number; trxSun: number }> {
  const spec = chainSpec(env, payFlags(env));
  const balances = await evmAccountBalances(evmRpcFor(env, fetch, spec), spec.contract, owner, spec.chain);
  return { usdtMicro: balances.usdtMicro, trxSun: Number(balances.gasWei / 10n ** 10n) };
}

// --- План сбора (sweep): только чтение ---------------------------------------

/**
 * Что можно собрать в кошелёк владельца и сколько для этого нужно TRX.
 * Ничего не подписывает и не отправляет: сначала цифры, потом решение.
 */
export async function adminPaySweepPlan(request: Request, env: Env): Promise<Response> {
  await requireAdmin(request, env);
  if (!(await ensurePaySchema(env.DB))) throw new ApiError(503, 'pay_unavailable');
  const flags = payFlags(env);
  // `?chain=` важнее активной цепи, и он обязан доходить до выбора ноды: план на
  // одной сети, а `#sweep-chain` в админке показывает другую — это «всё собрано»
  // там, где ничего не собирали. Без параметра — активная цепь (историческое
  // поведение: на сборке с `PAY_CHAIN=tron` план остаётся TRON'овским).
  const requested = new URL(request.url).searchParams.get('chain');
  if (requested !== null && requested !== '' && parsePayChain(requested) === null) throw new ApiError(400, 'bad_chain');
  const spec = requested ? chainSpecFor(env, parsePayChain(requested)!, flags) : chainSpec(env, flags);
  const destination = String(env.PAY_HOT_ADDRESS ?? '').trim();

  if (spec.chain !== 'tron') {
    // Конфигурация проверяется ДО первого запроса в сеть — как в `/admin/pay/sweep/run`.
    // Иначе «сеть не настроена» доходит до оператора как 500 internal из неперехваченного
    // `BroadcastError`, а это ровно тот случай, когда ищут причину не там.
    if (!spec.contract || !spec.apiBase) throw new ApiError(503, 'chain_not_configured');
    const plan = await evmSweepPlan({
      db: env.DB,
      // Нода — СПЕКА плана: `evmRpcFor(env)` без аргумента берёт активную цепь, и
      // на сборке с `PAY_CHAIN=bsc` polygon-план читал бы балансы через BNB-узел.
      rpc: evmRpcFor(env, fetch, spec),
      contract: spec.contract,
      network: flags.network,
      chain: spec.chain,
      destination,
      sweepEnabled: flags.sweep,
      // Оценка «хватит ли BNB» на худшем случае. Ставку берём минимально
      // правдоподобную (1 gwei): план показывает структуру, а не цену момента —
      // цена нужна в `/sign`, где она читается из сети прямо перед подписью.
      maxFeePerGas: 1_000_000_000n,
    });
    return json({
      ok: true,
      flags: { sweep: flags.sweep, payouts: flags.payouts, network: flags.network, chain: spec.chain },
      plan: { ...plan, totals: { ...plan.totals, gasWei: plan.totals.gasWei.toString(), gasNeededWei: plan.totals.gasNeededWei.toString(), feePerSweepWei: plan.totals.feePerSweepWei.toString() }, rows: plan.rows.map((row) => ({ ...row, gasWei: row.gasWei.toString() })), display: formatSweepTotals(plan) },
      executor: { wired: true, route: 'POST /admin/pay/sweep/run', confirm: SWEEP_CONFIRM, runLimit: SWEEP_RUN_LIMIT },
    }, 200, { 'Cache-Control': 'no-store' });
  }

  const plan = await sweepPlan({
    db: env.DB,
    deps: sweepChainDeps(trongridFetcher(env.TRONGRID_API_KEY), flags.network, env),
    network: flags.network,
    destination,
    sweepEnabled: flags.sweep,
  });

  return json({
    ok: true,
    flags: { sweep: flags.sweep, payouts: flags.payouts, network: flags.network, chain: spec.chain },
    // Явный маркер, а не молчание: у TRON-сбора есть ПЛАН (посмотреть, что лежит
    // на адресах), но нет исполнителя — `/admin/pay/sweep/run` принимает только
    // `bsc` и `polygon` и отвечает `400 bad_chain` на `tron`. Без этой строки
    // «план посчитан» читается как «можно нажать собрать», а нажать нечем.
    // Рельс заморожен (docs/CHAINS.md), удаление — шаг 11.
    executor: {
      wired: false,
      code: 'tron_sweep_not_wired',
      hint: 'TRON: план чтения, подпись и отправка не подключены; сбор исполняется только в bsc и polygon',
      chains: ['bsc', 'polygon'],
    },
    plan,
  }, 200, { 'Cache-Control': 'no-store' });
}


// --- Исполнение сбора (sweep) -------------------------------------------------
//
// План умел показывать «что лежит на адресах игроков», и дальше оператор шёл
// руками. Здесь — исполнение: один адрес или несколько за вызов, подпись ключом
// депозита в Signer, отправка, и строка в `pay_sweeps` на каждую попытку.
// Баланс игрока при этом не меняется: деньги зачтены по событию сети, а сбор —
// перекладывание внутри нашего хранения.

/** Собрать USDT с депозитных адресов в EVM. `dryRun` по умолчанию — ничего не двигает. */
export async function adminPaySweepRun(request: Request, env: Env): Promise<Response> {
  // Подпись чужим ключом — не для помощника: младший доступ видит план и список,
  // но сбор решает владелец.
  const who = requireOwner(await requireAdmin(request, env));
  if (!(await ensurePaySchema(env.DB))) throw new ApiError(503, 'pay_unavailable');
  const flags = payFlags(env);
  if (!flags.payments) throw new ApiError(503, 'payments_disabled');
  // Пока `SWEEP_ENABLED` выключен, исполнение недоступно — намеренно: «кнопка
  // есть, а транзакции уходят» — худший из возможных интерфейсов для денег.
  if (!flags.sweep) throw new ApiError(503, 'sweep_disabled');

  const body = await readJsonObject(request);
  // Формат адреса проверяем до конфигурации сети: «опечатались в адресе» — вина
  // запроса, а не сервера, и 503 «сеть не настроена» увёл бы искать причину не туда.
  const address = String(body.address ?? '').trim();
  if (address && !/^0x[0-9a-f]{40}$/i.test(address)) throw new ApiError(400, 'bad_address');
  const destination = String(env.PAY_HOT_ADDRESS ?? '').trim();
  if (!destination) throw new ApiError(503, 'hot_wallet_missing');
  // Сеть либо названа, либо это активная EVM-цепь. Угадывать «BNB, раз ничего не
  // сказали» нельзя: на сборке с `PAY_CHAIN=tron` это означало бы «оператор
  // нажал в TRON, а мы увели USDT из BNB».
  const active = chainSpec(env, flags).chain;
  const chain = parsePayChain(body.chain) ?? (active === 'tron' ? null : active);
  if (chain !== 'bsc' && chain !== 'polygon') throw new ApiError(400, 'bad_chain');
  const spec = chainSpecFor(env, chain, flags);
  if (!spec.contract || !spec.apiBase) throw new ApiError(503, 'chain_not_configured');
  const chainId = Number(spec.chainId ?? 0);
  if (!chainId) throw new ApiError(503, 'chain_id_missing');

  const idemKey = String(request.headers.get('Idempotency-Key') ?? body.idem ?? '').trim();

  try {
    const result = await runEvmSweep({
      db: env.DB,
      rpc: evmRpcFor(env, fetch, spec),
      signer: evmSweepSignerClient(env),
      chain,
      chainId,
      contract: spec.contract,
      network: flags.network,
      destination,
      actor: who.id,
      idemKey,
      dryRun: body.dryRun !== false,
      confirm: String(body.confirm ?? ''),
      address: address || undefined,
      now: Date.now(),
      // Потолок ставки — своей сети: 20 gwei для Polygon означали бы, что сбор
      // падает `gas_price_too_high` на каждом адресе, а выглядит это как «газа
      // не хватает», хотя газа хватает.
      maxGasPriceWei: maxGasPriceWei(chain, env.PAY_MAX_GAS_PRICE_WEI),
    });
    // Ссылки строит сервер: `txUrl`/`addressUrl` знает конфигурация сети, а
    // клиент их не должен ни восстанавливать, ни угадывать.
    const rows = result.rows.map((row) => ({
      ...row,
      explorerTx: row.txid ? spec.txUrl(row.txid) : '',
      addressUrl: spec.addressUrl(row.address),
    }));
    return json({
      ok: true,
      actor: who.role,
      confirm: SWEEP_CONFIRM,
      idemPrefix: SWEEP_IDEM_PREFIX,
      runLimit: SWEEP_RUN_LIMIT,
      explorer: spec.explorer,
      sweep: {
        ...result,
        rows,
        minAmount: formatMicroUsdt(result.minMicro),
      },
      flags: { sweep: flags.sweep, payouts: flags.payouts, network: flags.network, chain },
    }, result.dryRun ? 200 : 201, { 'Cache-Control': 'no-store' });
  } catch (e) {
    if (e instanceof SweepError) {
      const status = e.code === 'address_not_ours' || e.code === 'sweep_in_progress'
        || e.code === 'sweep_claim_lost' || e.code === 'sweep_row_changed' || e.code === 'sweep_prepare_conflict' ? 409
        : e.code === 'confirm_required' || e.code === 'bad_idem_key' ? 400
          : e.code === 'chain_error' ? 502
            : 400;
      throw new ApiError(status, e.code);
    }
    if (e instanceof BroadcastError) {
      // Отказ подписи или сети: деньги не ушли, адрес можно пробовать снова.
      throw new ApiError(502, e.code);
    }
    throw e;
  }
}

/** История сборок: чья строка, сколько, чем подтвердилась. Только чтение. */
export async function adminPaySweeps(request: Request, env: Env): Promise<Response> {
  await requireAdmin(request, env);
  if (!(await ensurePaySchema(env.DB))) throw new ApiError(503, 'pay_unavailable');
  const url = new URL(request.url);
  const limit = Number(url.searchParams.get('limit') ?? 20);
  const chain = parsePayChain(url.searchParams.get('chain')) ?? undefined;
  const rows = await listSweeps(env.DB, Number.isFinite(limit) ? limit : 20, chain);
  const flags = payFlags(env);
  const sweeps = rows.map((row) => {
    const spec = chainSpecFor(env, row.chain, flags);
    return {
      ...row,
      explorerTx: row.txid ? spec.txUrl(row.txid) : '',
      addressUrl: spec.addressUrl(row.address),
    };
  });
  return json({
    ok: true,
    sweeps,
    confirm: SWEEP_CONFIRM,
    runLimit: SWEEP_RUN_LIMIT,
    // План и список помощнику показываем: «что лежит на адресах» — не секрет,
    // в отличие от права это подписать.
    flags: { sweep: flags.sweep, payments: flags.payments, network: flags.network },
  }, 200, { 'Cache-Control': 'no-store' });
}


//
// Фонд = 40 % выручки магазина. Приз списывается из фонда и зачисляется на
// баланс игрока; дальше деньги уходят обычным выводом. Здесь нет ни подписи, ни
// отправки — только «записать приз в деньги игрока».
//
// Главное ограничение зашито в SQL: `prize_budget >= сумма`. Пообещать больше,
// чем накоплено, нельзя даже двумя одновременными запросами.

/** Что в фонде, что уже выдано и чем реально можно платить (USDT на кошельке). */
export async function adminPayPrize(request: Request, env: Env): Promise<Response> {
  await requireAdmin(request, env);
  if (!(await ensurePaySchema(env.DB))) throw new ApiError(503, 'pay_unavailable');
  const now = Date.now();
  const flags = payFlags(env);
  const owner = String(env.PAY_HOT_ADDRESS ?? '').trim();

  const [summary, awards] = await Promise.all([
    prizeSummary(env.DB, now),
    listPrizes(env.DB, 20),
  ]);

  // Баланс кошелька читаем, только если он задан: без адреса это бессмысленный
  // запрос в сеть на каждый просмотр админки.
  let wallet: { address: string; usdtMicro: number; usdt: string; trxSun: number; error: string | null } | null = null;
  if (owner) {
    try {
      const balances = chainSpec(env, flags).chain !== 'tron'
        ? await evmPrizeBalances(env, owner)
        : await accountBalances(
          sweepChainDeps(trongridFetcher(env.TRONGRID_API_KEY), flags.network, env), owner,
        );
      wallet = {
        address: owner,
        usdtMicro: balances.usdtMicro,
        usdt: formatMicroUsdt(balances.usdtMicro),
        trxSun: balances.trxSun,
        error: null,
      };
    } catch (e) {
      wallet = { address: owner, usdtMicro: 0, usdt: '0.00', trxSun: 0, error: 'chain_error' };
    }
  }

  return json({
    ok: true,
    prize: summary,
    awards,
    wallet,
    flags: { payouts: flags.payouts, network: flags.network },
    now,
  }, 200, { 'Cache-Control': 'no-store' });
}

/**
 * Начислить приз. `dryRun` (по умолчанию `true`) показывает, что произойдёт, и
 * ничего не пишет: первый вызов должен быть проверкой, а не списанием.
 */
/**
 * Что разрешено скорректировать вручную: лимит одной операции, слово
 * подтверждения и текущий баланс игрока. Отдельная ручка нужна затем, чтобы
 * превью в админке не угадывало числа: сервер сам говорит, сколько у игрока
 * USDT и сколько из этого уже обещано незакрытым заявкам на вывод.
 */
export async function adminPayAdjustInfo(request: Request, env: Env): Promise<Response> {
  const who = requireOwner(await requireAdmin(request, env));
  if (!(await ensurePaySchema(env.DB))) throw new ApiError(503, 'pay_unavailable');
  const url = new URL(request.url);
  const flags = payFlags(env);
  const ref = (url.searchParams.get('player') ?? '').trim();
  let player: Record<string, unknown> | null = null;
  let pendingMicro = 0;
  if (ref) {
    const found = await findUserByRef(env.DB, ref);
    if (!found.ok) throw new ApiError(404, found.error);
    const balance = await payBalanceMicro(env.DB, found.id);
    pendingMicro = await pendingWithdrawalMicro(env.DB, found.id);
    player = {
      id: found.id,
      balanceMicro: balance,
      balance: formatMicroUsdt(balance),
      pendingMicro,
      pending: formatMicroUsdt(pendingMicro),
      canAdjustDownMicro: Math.max(0, balance - pendingMicro),
      canAdjustDown: formatMicroUsdt(Math.max(0, balance - pendingMicro)),
    };
  }
  return json({
    ok: true,
    enabled: flags.payments,
    maxAdjustMicro: MAX_ADJUST_MICRO,
    maxAdjust: formatMicroUsdt(MAX_ADJUST_MICRO),
    confirm: ADJUST_CONFIRM,
    actor: who.role,
    player,
  }, 200, { 'Cache-Control': 'no-store' });
}

/**
 * Начислить или списать USDT игроку — компенсацией `adjust` в денежном журнале.
 *
 * Это единственный легальный способ «списать деньги»: `pay_ledger` append-only
 * (UPDATE/DELETE закрыты триггерами), а `parseUsdtToMicro` не принимает
 * отрицательную сумму, поэтому списание обязано быть новой записью с обратным
 * знаком и своим ключом идемпотентности. `dryRun` по умолчанию `true`: первый
 * вызов показывает, что станет с балансом, второй (с `confirm`) пишет.
 */
export async function adminPayAdjust(request: Request, env: Env): Promise<Response> {
  // Движение денег: не для помощника. Младший доступ читает баланс и очередь,
  // но менять чужие USDT может только владелец.
  const who = requireOwner(await requireAdmin(request, env));
  if (!(await ensurePaySchema(env.DB))) throw new ApiError(503, 'pay_unavailable');
  if (!payFlags(env).payments) throw new ApiError(503, 'payments_disabled');

  const body = await readJsonObject(request);
  const parsed = parseAdjustInput(body);
  if (!parsed.ok) throw new ApiError(adjustStatus(parsed.error), parsed.error);

  const found = await findUserByRef(env.DB, parsed.value.userId);
  if (!found.ok) throw new ApiError(404, found.error);

  const now = Date.now();
  try {
    const result = await adjustBalance(env.DB, {
      userId: found.id,
      deltaMicro: parsed.value.deltaMicro,
      reason: parsed.value.reason,
      idemKey: parsed.value.idemKey,
      confirm: parsed.value.confirm,
      dryRun: parsed.value.dryRun,
      actor: who.id,
    }, now);
    if (!result.dryRun && !result.duplicated) {
      await ensureAdminSchema(env.DB);
      await writeAdminAudit(env.DB, {
        actor: who.id, role: who.role,
        action: result.direction === 'debit' ? 'balance_debit' : 'balance_credit',
        target: result.playerId,
        payload: {
          deltaMicro: result.deltaMicro, reason: result.reason, idemKey: result.idemKey,
          balanceBefore: result.balanceBeforeMicro, balanceAfter: result.balanceAfterMicro,
        },
        now,
      });
    }
    return json({ ok: true, resolvedBy: found.by, actor: who.role, adjust: result },
      result.dryRun || result.duplicated ? 200 : 201, { 'Cache-Control': 'no-store' });
  } catch (e) {
    if (e instanceof AdjustError) throw new ApiError(adjustStatus(e.code), e.code);
    throw e;
  }
}

export async function adminPayPrizeAward(request: Request, env: Env): Promise<Response> {
  // Движение денег: не для помощника. Младший доступ видит очередь и сверку,
  // но одобрять, отправлять и снимать стоп может только владелец.
  requireOwner(await requireAdmin(request, env));
  if (!(await ensurePaySchema(env.DB))) throw new ApiError(503, 'pay_unavailable');

  const body = await readJsonObject(request);
  const userId = String(body.userId ?? '').trim();
  const rawAmount = body.amountMicro ?? body.amount ?? 0;
  let amountMicro: number;
  try {
    amountMicro = isMicroAmount(body.amountMicro) ? Number(body.amountMicro) : parseUsdtToMicro(rawAmount as string | number);
  } catch {
    throw new ApiError(400, 'bad_amount');
  }
  const note = String(body.note ?? '').slice(0, 200);
  const idemKey = String(request.headers.get('Idempotency-Key') ?? body.idemKey ?? '').trim();
  const dryRun = body.dryRun !== false;

  if (amountMicro > MAX_PRIZE_AWARD_MICRO) throw new ApiError(422, 'above_maximum');
  if (!idemKey) throw new ApiError(400, 'bad_idem_key');

  const now = Date.now();
  const summary = await prizeSummary(env.DB, now);

  if (dryRun) {
    return json({
      ok: true,
      dryRun: true,
      willAward: {
        userId,
        amountMicro,
        amount: formatMicroUsdt(amountMicro),
        note,
        // Сколько останется в фонде, если приз пройдёт.
        budgetAfterMicro: summary.budgetMicro - amountMicro,
        budgetAfter: formatMicroUsdt(summary.budgetMicro - amountMicro),
        enough: summary.budgetMicro >= amountMicro,
      },
      prize: summary,
      now,
    }, 200, { 'Cache-Control': 'no-store' });
  }

  try {
    const award = await awardPrize(env.DB, { userId, amountMicro, note, idemKey }, now);
    return json({ ok: true, dryRun: false, award }, award.duplicated ? 200 : 201);
  } catch (e) {
    if (e instanceof PrizeError) {
      const status = e.code === 'insufficient_prize_fund' ? 409
        : e.code === 'above_maximum' ? 422
        : e.code === 'no_open_cycle' ? 409
        : 400;
      throw new ApiError(status, e.code);
    }
    throw e;
  }
}


// --- Баланс целиком: обязательства против блокчейна ---------------------------
//
// «Можно всё суммировать?» — деньги и так лежат в одном контуре, но важен не
// факт, а сравнение: сколько мы должны игрокам и сколько реально есть. Если
// обязательств больше, чем активов, выплаты финансируются будущими взносами,
// и это надо видеть ДО того, как первый игрок нажмёт «вывести».

export async function adminPaySolvency(request: Request, env: Env): Promise<Response> {
  await requireAdmin(request, env);
  if (!(await ensurePaySchema(env.DB))) throw new ApiError(503, 'pay_unavailable');
  const flags = payFlags(env);
  const owner = String(env.PAY_HOT_ADDRESS ?? '').trim();
  const spec = chainSpec(env, flags);
  const deps = sweepChainDeps(trongridFetcher(env.TRONGRID_API_KEY), flags.network, env);

  // В EVM активы читаются тем же планом сбора, но баланс кошелька — через
  // `eth_call`: у TronGrid и RPC разные ответы на «контракт не найден», и сводить
  // их в одну функцию значит получить «ноль» там, где на самом деле «не прочитали».
  if (spec.chain !== 'tron') {
    const rpc = evmRpcFor(env, fetch, spec);
    const plan = await evmSweepPlan({
      db: env.DB, rpc, contract: spec.contract, network: flags.network, chain: spec.chain,
      destination: owner, sweepEnabled: flags.sweep, maxFeePerGas: 1_000_000_000n,
    });
    const chainErrors = plan.rows.filter((row) => row.blocker === 'chain_error').length;
    const hot = owner ? await evmHotWalletState(rpc, spec.contract, owner, 0, 0n, spec.chain) : null;
    const sheet = await solvencySheet(env.DB, {
      // Неполный набор адресов = «мы не знаем», а не «столько и есть»: иначе
      // отчёт показал бы «покрыто» по половине баланса.
      addressesMicro: chainErrors > 0 || plan.truncated ? null : plan.totals.usdtMicro,
      hotMicro: hot && !hot.error ? hot.usdtMicro : null,
      addresses: plan.addresses,
      chainErrors,
    });
    return json({
      ok: true, sheet,
      plan: {
        chain: plan.chain, addresses: plan.addresses, truncated: plan.truncated, chainErrors,
        // BigInt в JSON не живёт: наружу отдаём десятичные строки.
        totals: {
          usdtMicro: plan.totals.usdtMicro,
          gasWei: plan.totals.gasWei.toString(),
          gasNeededWei: plan.totals.gasNeededWei.toString(),
          sweepableMicro: plan.totals.sweepableMicro,
          belowMinMicro: plan.totals.belowMinMicro,
        },
        ready: plan.ready, reason: plan.reason,
      },
    }, 200, { 'Cache-Control': 'no-store' });
  }

  const plan = await sweepPlan({
    db: env.DB,
    deps,
    network: flags.network,
    destination: owner,
    sweepEnabled: flags.sweep,
  });
  const chainErrors = plan.rows.filter((row) => row.blocker === 'chain_error').length;

  const hot = owner ? await hotWalletState(deps, owner, 0) : null;

  const sheet = await solvencySheet(env.DB, {
    // Часть адресов не прочиталась (или их больше, чем мы смотрели) — активы
    // неполные, и «покрыто» утверждать нельзя.
    addressesMicro: chainErrors > 0 || plan.truncated ? null : plan.totals.usdtMicro,
    hotMicro: hot && !hot.error ? hot.usdtMicro : null,
    addresses: plan.addresses,
    chainErrors,
  });

  return json({
    ok: true,
    sheet,
    plan: {
      addresses: plan.addresses,
      chainErrors,
      totals: plan.totals,
      ready: plan.ready,
      reason: plan.reason,
    },
  }, 200, { 'Cache-Control': 'no-store' });
}
