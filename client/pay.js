// Витрина Astra Pay (этап 7).
//
// Браузер ничего не считает и ничем не распоряжается: он показывает то, что
// отдал сервер, и отправляет `productId` + ключ идемпотентности. Цены, баланс и
// правила покупки живут на сервере — подменить их из консоли нельзя.
//
// Токен берём обновлением сессии: refresh-cookie помечена HttpOnly, поэтому
// чужой скрипт её не прочитает и украсть вход не сможет.

import { applyI18n, pickLang, t } from '/i18n.js';

let activeRoot = document;
const $ = (selector) => activeRoot.querySelector(selector);
const $all = (selector) => Array.from(activeRoot.querySelectorAll(selector));
const mountedRoots = new WeakSet();

let token = '';
let tokenProvider = null;
let apiProvider = null;
let autoLoadDeposit = true;
let depositsEnabled = true;
let payAsset = 'USDC';
let lastAddressData = null;
let lang = 'ru';
let withdrawalData = null;
let withdrawalNetworks = [];
let withdrawalLoadState = 'initial';
let selectedWithdrawalChain = '';
let withdrawalBusy = false;
let withdrawalPending = null;
let withdrawalMessageKey = '';
let withdrawalMessageParams = {};
let withdrawalMessageType = '';

/** Язык интерфейса: выбор игрока важнее языка браузера. */
function setLang(next) {
  lang = applyI18n(document, next);
  try { localStorage.setItem('astra:lang', lang); } catch { /* приватный режим */ }
  if (withdrawalLoadState !== 'initial') renderWithdrawalPanel();
  renderWithdrawalMessage();
}

function initialLang() {
  let saved = null;
  try { saved = localStorage.getItem('astra:lang'); } catch { /* приватный режим */ }
  return pickLang(saved, navigator.language);
}

function setText(selector, text) {
  for (const node of $all(selector)) node.textContent = text;
}

function newKey() {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  } catch { /* старый браузер — падаем на ручной ключ */ }
  return `ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

async function api(path, options = {}) {
  if (apiProvider) {
    const result = await apiProvider(path, options);
    const status = Number(result?.status) || 0;
    return { status, ok: status >= 200 && status < 300, data: result?.data ?? null };
  }
  const headers = { ...(options.headers || {}) };
  if (options.body) headers['content-type'] = 'application/json';
  const bearer = currentToken();
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  const res = await fetch(path, { credentials: 'include', ...options, headers });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, ok: res.ok, data };
}

function currentToken() {
  return tokenProvider ? String(tokenProvider() || '') : token;
}

/**
 * Сеть пополнения. `''` — «та, что настроена на сервере»; выбор игрока живёт в
 * памяти страницы и НЕ пишется в localStorage: адрес одной сети выдаётся навсегда,
 * и «вчера нажал Polygon» не должно тихо менять цифры на экране сегодня.
 *
 * Зачем вообще переключатель: `0x…`-адрес выглядит одинаково в BNB Chain и в
 * Polygon, поэтому «адрес на все сети» был бы обещанием, которое мы не можем
 * выполнить, — игрок отправил бы USDC не в ту сеть и мы бы его не нашли.
 */
let payChain = '';
let payActiveChain = '';
let payActiveNetworkLabel = '';
let payNetworks = [];

/** Запрос адреса и QR: сеть дописывается только когда её явно выбрали. */
function chainQuery() {
  return payChain ? `?chain=${encodeURIComponent(payChain)}` : '';
}

/** Обновление сессии: если cookie жива — получим токен, иначе предложим войти. */
async function bootSession() {
  if (apiProvider) {
    token = currentToken();
    return Boolean(token);
  }
  const res = await api('/auth/refresh', { method: 'POST' });
  if (res.ok && res.data?.access_token) {
    token = res.data.access_token;
    return true;
  }
  return false;
}

const REASON_TEXT = {
  deposit: 'Пополнение',
  purchase: 'Покупка',
  payout: 'Вывод',
  fee: 'Комиссия',
  adjust: 'Корректировка',
  pool: 'Пул',
  sweep: 'Перенос в казну',
};

// Свои спрайты для косметики. Если спрайта нет — остаётся emoji из каталога,
// чтобы витрина не ломалась при добавлении товара.
function itemIcon(product) {
  const sprite = {
    skin_nebula: '/sprites/cosmetics/skin_nebula.png',
    skin_ember: '/sprites/cosmetics/skin_ember.png',
    badge_pioneer: '/sprites/cosmetics/badge_pioneer.png',
  }[product.id];
  if (!sprite) return null;
  const img = document.createElement('img');
  img.src = sprite;
  img.alt = '';
  img.width = 72;
  img.height = 72;
  img.loading = 'lazy';
  return img;
}

function renderProducts(catalog, purchasesEnabled, walletsReady = true, emptyMessage = 'Каталог пуст: товары появятся позже.') {
  const host = $('[data-pay="products"]');
  if (!host) return;
  host.replaceChildren();
  const products = Array.isArray(catalog?.products) ? catalog.products : [];

  if (!products.length) {
    const empty = document.createElement('p');
    empty.className = 'pay-muted';
    empty.textContent = emptyMessage;
    host.append(empty);
    return;
  }

  for (const product of products) {
    const card = document.createElement('article');
    card.className = 'pay-card';

    const art = document.createElement('div');
    art.className = 'pay-art';
    const sprite = itemIcon(product);
    if (sprite) art.append(sprite);
    else art.textContent = product.icon || '✦';

    const title = document.createElement('h4');
    title.textContent = product.title;

    const desc = document.createElement('p');
    desc.className = 'pay-desc';
    desc.textContent = product.description;

    const foot = document.createElement('div');
    foot.className = 'pay-card-foot';

    const price = document.createElement('span');
    price.className = 'pay-price';
    price.textContent = `${product.price} USD`;

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cta cta-small';
    // Оплата может быть включена, а кошельки — ещё нет (не настроен Signer).
    // Честнее показать «Нужен кошелёк», чем дать нажать и получить отказ.
    button.textContent = !purchasesEnabled ? 'Скоро' : walletsReady ? 'Купить' : 'Нужен кошелёк';
    button.disabled = !purchasesEnabled || !walletsReady || !currentToken();
    if (purchasesEnabled && !walletsReady) {
      button.title = 'Кошельки выдаются после настройки Signer — шаги в docs/PAY-SIGNER.md';
    }
    button.addEventListener('click', () => buy(product, button));

    foot.append(price, button);
    card.append(art, title, desc, foot);
    host.append(card);
  }
}

function renderHistory(history) {
  const body = $('[data-pay="history"]');
  if (!body) return;
  const rows = Array.isArray(history) ? history : [];
  body.innerHTML = '';
  if (!rows.length) {
    body.innerHTML = '<tr><td colspan="3" class="pay-muted">Пока операций нет.</td></tr>';
    return;
  }
  for (const row of rows) {
    const tr = document.createElement('tr');
    const date = document.createElement('td');
    date.textContent = new Date(row.createdAt).toLocaleString('ru-RU');
    const what = document.createElement('td');
    what.textContent = REASON_TEXT[row.reason] || row.reason;
    // Для пополнения даём ссылку на перевод: игрок сверяет его в сети, а не по
    // нашей строчке. `txUrl` строит сервер — у клиента нет ни карты эксплореров,
    // ни права решать, какая сеть сейчас активна.
    if (row.txUrl) {
      const tx = document.createElement('a');
      tx.className = 'pay-tx-link';
      tx.href = row.txUrl;
      tx.target = '_blank';
      tx.rel = 'noopener noreferrer';
      tx.textContent = t(lang, 'history.tx');
      what.append(tx);
    }
    const sum = document.createElement('td');
    sum.className = row.delta > 0 ? 'pay-plus' : 'pay-minus';
    const unit = row.asset || (row.reason === 'deposit' ? 'USDT' : 'USD');
    sum.textContent = `${row.delta > 0 ? '+' : ''}${row.amount} ${unit}`;
    tr.append(date, what, sum);
    body.append(tr);
  }
}

async function loadAccount() {
  if (!currentToken()) {
    setText('[data-pay="balance"]', '—');
    setText('[data-pay="wallet-hint"]', 'Войдите в игру, чтобы увидеть баланс.');
    return;
  }
  const res = await api('/pay/account.json');
  if (!res.ok) {
    setText('[data-pay="wallet-hint"]', 'Не удалось загрузить баланс.');
    return;
  }
  setText('[data-pay="balance"]', `${res.data.balance} USD`);
  setText(
    '[data-pay="wallet-hint"]',
    res.data.purchasesEnabled ? 'Пополнения USDC зачисляются после подтверждений сети; баланс учитывается в USD.' : 'Покупки выключены в этой сборке.',
  );
  const premium = res.data.premium;
  setText(
    '[data-pay="premium"]',
    premium?.active
      ? `Premium активен${premium.until ? ` до ${new Date(premium.until).toLocaleDateString('ru-RU')}` : ''}.`
      : 'Premium не активен: 5 USD за 30 дней — значок, эксклюзивный корпус, +1 ячейка гаража и +2 попытки арены.',
  );
  renderHistory(res.data.history);
}

const ERROR_TEXT = {
  insufficient_funds: 'Не хватает USD на балансе.',
  unknown_product: 'Такого товара нет.',
  bad_idem_key: 'Ошибка ключа покупки — обновите страницу.',
  purchases_disabled: 'Покупки выключены в этой сборке.',
};

async function buy(product, button) {
  button.disabled = true;
  const original = button.textContent;
  button.textContent = 'Покупаем…';
  const res = await api('/pay/purchase', {
    method: 'POST',
    headers: { 'Idempotency-Key': newKey() },
    body: JSON.stringify({ productId: product.id }),
  });
  if (res.ok) {
    button.textContent = 'Куплено';
    setText('[data-pay="wallet-hint"]', `${product.title}: выдано. Баланс ${res.data.balance} USD.`);
    await loadAccount();
    return;
  }
  button.textContent = original;
  button.disabled = false;
  const message = ERROR_TEXT[res.data?.error] || 'Не получилось: попробуйте позже.';
  setText('[data-pay="wallet-hint"]', message);
}

// Адрес пополнения. До этого экрана игрок физически не мог пополнить баланс:
// маршрут на сервере был, а кнопки не было.
const DEPOSIT_ERRORS = {
  signer_not_configured: 'Адрес выдаётся после настройки Signer. Пока кошелёк не готов — пополнение недоступно.',
  // Причины, по которым сервер принципиально не выдаёт адрес. Каждая из них
  // значит «деньги уйдут в никуда», поэтому формулировка обязана быть человеческой.
  bsc_usdc_contract_missing: 'Для BNB Chain не задан тестовый контракт USDC — приём в этой сети выключен намеренно.',
  polygon_usdc_contract_missing: 'Для Polygon не задан тестовый контракт USDC — приём в этой сети выключен намеренно.',
  // Старые коды оставлены для совместимости с уже запущенными версиями Worker.
  bsc_rail_not_wired: 'Депозитный рельс BNB Chain ещё настраивается: адрес пока не выдаётся.',
  bsc_contract_missing: 'Для BNB Chain не задан контракт USDC — приём выключен намеренно.',
  polygon_contract_missing: 'Для Polygon не задан контракт USDC — приём выключен намеренно.',
  chain_not_enabled: 'Эта сеть ещё не включена на сервере — выберите другую.',
  deposit_chain_not_scanned: 'Сеть временно не настроена для сканирования. Попробуйте позже или выберите готовую сеть.',
  deposit_asset_not_supported: 'Новые пополнения принимаются только в USDC на BNB Chain или Polygon.',
  bad_chain: 'Сеть не распознана — обновите страницу и выберите её заново.',
  usdc_contract_missing: 'Сервер не знает контракт USDC для этой сети — приём выключен.',
  pay_chain_unknown: 'В настройках указана неизвестная сеть, поэтому деньги не принимаются.',
  rail_not_ready: 'Эта сеть пока не готова для пополнений. Выберите другую сеть или попробуйте позже.',
  // Сеть в базе и формат адреса разошлись — такое возможно только после ручной
  // правки. Смену сети этот код ловить больше не должен: адрес теперь привязан к
  // сети, и при переезде игрок получает второй адрес, а не отказ.
  address_chain_mismatch: 'Адрес в аккаунте не совпадает с сетью — мы не примем платёж, чтобы деньги не ушли в никуда. Напишите в поддержку.',
  signer_unavailable: 'Сервис подписи недоступен. Попробуйте позже.',
  deposits_disabled: 'Приём USDC выключен в этой сборке.',
  pay_unavailable: 'Платёжная база недоступна. Попробуйте позже.',
  no_session: 'Войдите в игру, чтобы получить адрес.',
};

/**
 * PNG как `data:`-ссылка. Иначе нельзя: маршрут закрыт Bearer-токеном (cookie
 * сервер не принимает намеренно), а `<img>` заголовок `Authorization` отправить
 * не может — картинку забираем сами и отдаём её через URL, который разрешает CSP
 * страницы (`img-src 'self' data:`). В `innerHTML` ничего не вставляем: `<img>`
 * с растровым источником безопасен по определению, и политика клиента запрещает
 * SVG в интерфейсе (worker/test/unit/sprites.test.ts).
 */
function pngDataUri(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:image/png;base64,${btoa(binary)}`;
}

async function loadQr() {
  const box = $('[data-pay="qr-box"]');
  const img = $('[data-pay="qr"]');
  if (!box || !img) return;
  try {
    // Расширения у пути намеренно нет: по политике ассетов векторные файлы —
    // только для иконок из client/, а это генерируемый сервером ответ (PNG).
    const bearer = currentToken();
    const res = await fetch(`/pay/qr${chainQuery()}`, {
      credentials: 'include',
      headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
    });
    if (!res.ok) throw new Error(String(res.status));
    const bytes = new Uint8Array(await res.arrayBuffer());
    // Сигнатура PNG вместо «доверяем content-type»: маршрут может ответить и
    // JSON-ошибкой (например, прокси), а в `<img>` должно попасть только изображение.
    if (bytes.length < 8 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
      throw new Error('not an image');
    }
    img.src = pngDataUri(bytes);
    img.alt = t(lang, 'deposit.qrAlt');
    box.hidden = false;
  } catch {
    // Картинка — способ не перепечатать адрес, а не условие оплаты: без неё
    // адрес всё равно на экране, поэтому просто прячем блок.
    box.hidden = true;
    img.removeAttribute('src');
  }
}

function addressBlock(state) {
  const node = $('[data-pay="address"]');
  if (node) {
    node.textContent = state.address;
    node.classList.toggle('is-ready', state.ready);
  }
  const link = $('[data-pay="explorer"]');
  if (link) {
    // Ссылка приходит с сервера вместе с сетью: «Tronscan» для TRON и «BscScan»
    // для BNB — это разные сайты, и зашивать их в клиент нельзя.
    const url = state.explorer?.addressUrl || '';
    link.href = url;
    link.hidden = !url;
    if (url) link.textContent = `${t(lang, 'deposit.explorer')}: ${state.explorer.name}`;
  }
  const copy = $('[data-pay="copy-btn"]');
  if (copy) copy.hidden = !state.ready;
  const note = $('[data-pay="deposit-note"]');
  if (note && state.note) note.textContent = state.note;
  const button = $('[data-pay="address-btn"]');
  if (button) {
    button.disabled = !state.canAsk;
    button.textContent = state.ready ? 'Адрес получен' : t(lang, 'deposit.get');
  }
}

async function loadDeposit() {
  if (!currentToken()) {
    lastAddressData = null;
    addressBlock({
      address: t(lang, 'deposit.address'),
      ready: false, canAsk: false,
      note: t(lang, 'deposit.note'),
    });
    return;
  }
  if (!depositsEnabled) {
    lastAddressData = null;
    addressBlock({
      address: lang === 'en' ? 'USDC top-ups are disabled in this build.' : 'Приём USDC выключен в этой сборке.',
      ready: false, canAsk: false,
      note: lang === 'en' ? 'No deposit address is available.' : 'Адрес пополнения не выдаётся.',
    });
    return;
  }
  // Сеть в запросе — ЕДИНСТВЕННЫЙ источник для адреса и для QR: `payChain` это
  // то, что нажал игрок (или ничего). Подставлять сюда сеть из ответа было бы
  // ловушкой: при следующей загрузке QR спросил бы «ту же сеть», а сервер к тому
  // времени уже мог вернуть другую — картинка ушла бы не на тот адрес.
  const res = await api(`/pay/address.json${chainQuery()}`);
  if (res.ok) {
    lastAddressData = res.data;
    addressBlock({
      address: res.data.address,
      ready: true,
      canAsk: false,
      explorer: res.data.explorer,
      // Сеть приходит с сервера. Раньше она выводилась из пути в URL и из
      // зашитого «TRON mainnet» — при смене цепи это означало бы «на экране одна
      // сеть, а деньги идут в другую».
      note: networkNote(res.data, lang),
    });
    await loadQr();
    return;
  }
  lastAddressData = null;
  addressBlock({
    address: lang === 'en' ? 'Address is not available yet.' : 'Адрес пока недоступен.',
    ready: false,
    canAsk: true,
    note: DEPOSIT_ERRORS[res.data?.error] || (lang === 'en' ? 'No response. Try again later.' : 'Сервис не ответил. Попробуйте позже.'),
  });
}

function wireDeposit() {
  const button = $('[data-pay="address-btn"]');
  if (button) button.addEventListener('click', () => { button.disabled = true; loadDeposit(); });
  const copy = $('[data-pay="copy-btn"]');
  if (copy) copy.addEventListener('click', async () => {
    const node = $('[data-pay="address"]');
    const text = node ? node.textContent.trim() : '';
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = t(lang, 'deposit.copied');
      setTimeout(() => { copy.textContent = t(lang, 'deposit.copy'); }, 1600);
    } catch {
      copy.textContent = 'Выделите адрес вручную';
    }
  });
}

const NETWORK_ICONS = {
  tron: '/icons/networks/tron.png',
  bsc: '/icons/networks/bnb.png',
  polygon: '/icons/networks/polygon.png',
};

function networkIcon(chain, size = 20) {
  const src = NETWORK_ICONS[String(chain || '').toLowerCase()];
  if (!src) return null;
  const img = document.createElement('img');
  img.className = 'pay-network-icon';
  img.src = src;
  img.alt = '';
  img.width = size;
  img.height = size;
  return img;
}

/** Иконки отображают ровно те asset и chain, которые вернул сервер. */
function renderDepositMethod() {
  const box = $('[data-pay="method"]');
  if (!box) return;
  const asset = payNetworks.find((net) => net.chain === (payChain || payActiveChain))?.asset || payAsset || 'USDC';
  const assetNode = $('[data-pay="asset"]');
  if (assetNode) assetNode.textContent = asset;

  const networkBox = $('[data-pay="method-network"]');
  if (!networkBox) return;
  networkBox.replaceChildren();
  const chain = payChain || payActiveChain;
  const network = payNetworks.find((net) => net.chain === chain);
  const label = network?.label || (chain === payActiveChain ? payActiveNetworkLabel : '') || '';
  const icon = networkIcon(chain, 24);
  if (icon) networkBox.append(icon);
  const name = document.createElement('span');
  name.textContent = label || (lang === 'en' ? 'Network unavailable' : 'Сеть не получена');
  networkBox.append(name);
  box.hidden = false;
}

/**
 * Кнопки сетей над адресом. Одна сеть — блока выбора нет, но выбранная сеть
 * всё равно видна рядом с иконкой USDC. Неготовые сети не нажимаются.
 */
function renderChains() {
  const box = $('[data-pay="chains"]');
  if (!box) return;
  box.replaceChildren();
  if (payNetworks.length < 2) {
    box.hidden = true;
    renderDepositMethod();
    return;
  }
  box.hidden = false;
  const current = payChain || payActiveChain;
  for (const net of payNetworks) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ghost pay-chain';
    btn.dataset.chain = String(net.chain);
    const selected = net.chain === current;
    btn.setAttribute('aria-pressed', selected ? 'true' : 'false');
    btn.disabled = !net.ready || !depositsEnabled;
    const suffix = !net.ready
      ? (lang === 'en' ? ' — not ready yet' : ' — ещё не готова')
      : selected ? (lang === 'en' ? ' — selected' : ' — выбрана') : '';
    const icon = networkIcon(net.chain, 18);
    if (icon) btn.append(icon);
    btn.append(document.createTextNode(`${net.label || net.chain}${suffix}`));
    btn.title = lang === 'en'
      ? 'Send USDC on this network only: the same address on another network is not found by us.'
      : 'Отправляйте USDC только в этой сети: тот же адрес в другой сети мы не найдём.';
    btn.addEventListener('click', () => {
      if (payChain === net.chain) return;
      payChain = String(net.chain);
      setText('[data-pay="network"]', `Сеть: ${net.label || net.chain}`);
      renderChains();
      renderDepositMethod();
      loadDeposit();
    });
    box.appendChild(btn);
  }
  renderDepositMethod();
}

/** Строка под адресом: сеть, контракт и предупреждение про дробную часть. */
function networkNote(data, lang) {
  const label = data.networkLabel || data.network || '—';
  const asset = data.asset || payAsset || 'USDC';
  const contract = data.contract ? `, контракт ${data.contract}` : '';
  // На 18-значной сети хвост отбрасывается: «1.0000000000005» зачислится как «1».
  const conf = Number(data.confirmations) > 0 ? ` · зачисление после ${data.confirmations} подтверждений` : '';
  const rounding = Number(data.decimals) > 6
    ? (lang === 'en' ? ` Send a whole number: the fraction is not credited.` : ` Отправляйте целое число ${asset}: дробная часть не зачислится.`)
    : '';
  if (lang === 'en') {
    const confEn = Number(data.confirmations) > 0 ? ` · credited after ${data.confirmations} confirmations` : '';
    return `Network: ${label}. Token: ${asset}${contract}.${confEn}${rounding}`;
  }
  return `Сеть: ${label}. Токен: ${asset}${contract}.${conf}${rounding}`;
}

const WITHDRAWAL_STATUS_KEYS = {
  requested: 'withdrawal.stateRequested',
  approved: 'withdrawal.stateApproved',
  reserved: 'withdrawal.stateReserved',
  broadcasting: 'withdrawal.stateBroadcasting',
  sent: 'withdrawal.stateSent',
  confirmed: 'withdrawal.stateConfirmed',
  failed: 'withdrawal.stateFailed',
  manual: 'withdrawal.stateManual',
};

const WITHDRAWAL_ERROR_KEYS = {
  bad_address: 'withdrawal.errorBadAddress',
  bad_amount: 'withdrawal.validationAmount',
  bad_idem_key: 'withdrawal.errorDefault',
  insufficient_funds: 'withdrawal.errorInsufficient',
  below_minimum: 'withdrawal.errorMinimum',
  above_maximum: 'withdrawal.errorMaximum',
  daily_limit: 'withdrawal.errorDailyLimit',
  payouts_disabled: 'withdrawal.errorDisabled',
  payouts_stopped: 'withdrawal.errorStopped',
  chain_not_enabled: 'withdrawal.errorChain',
  bad_chain: 'withdrawal.errorChain',
  pay_chain_unknown: 'withdrawal.errorChain',
  pay_unavailable: 'withdrawal.errorUnavailable',
  payments_disabled: 'withdrawal.errorUnavailable',
  no_session: 'withdrawal.errorSession',
};

function localeTag() {
  return lang === 'de' ? 'de-DE' : lang === 'en' ? 'en-US' : 'ru-RU';
}

/** Format integer micro-dollars without floating-point rounding. */
function formatMicroAmount(value) {
  const micro = Number(value);
  if (!Number.isSafeInteger(micro) || micro < 0) return '—';
  const whole = Math.floor(micro / 1_000_000);
  const fraction = String(micro % 1_000_000).padStart(6, '0').replace(/0+$/, '').padEnd(2, '0');
  const locale = localeTag();
  const grouped = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(whole);
  const decimal = new Intl.NumberFormat(locale, { minimumFractionDigits: 1 })
    .formatToParts(1.1).find((part) => part.type === 'decimal')?.value || '.';
  return `${grouped}${decimal}${fraction}`;
}

function parseMicroAmount(value) {
  const text = String(value ?? '').trim().replace(',', '.');
  const match = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(text);
  if (!match) return null;
  try {
    const whole = BigInt(match[1]);
    const fraction = BigInt(String(match[2] || '').padEnd(6, '0') || '0');
    const micro = whole * 1_000_000n + fraction;
    if (micro <= 0n || micro > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(micro);
  } catch {
    return null;
  }
}

function interpolate(key, params = {}) {
  let text = t(lang, key);
  for (const [name, value] of Object.entries(params)) {
    text = text.replaceAll(`{${name}}`, String(value));
  }
  return text;
}

function setWithdrawalStatus(key, state) {
  const node = $('[data-pay="withdraw-status"]');
  if (!node) return;
  node.dataset.state = state;
  node.textContent = t(lang, key);
}

function renderWithdrawalMessage() {
  const node = $('[data-pay="withdraw-message"]');
  if (!node) return;
  node.textContent = withdrawalMessageKey ? interpolate(withdrawalMessageKey, withdrawalMessageParams) : '';
  node.classList.toggle('is-error', withdrawalMessageType === 'error');
  node.classList.toggle('is-success', withdrawalMessageType === 'success');
}

function setWithdrawalMessage(key = '', params = {}, type = '') {
  withdrawalMessageKey = key;
  withdrawalMessageParams = params;
  withdrawalMessageType = type;
  renderWithdrawalMessage();
}

function currentWithdrawalNetwork() {
  const select = $('[data-pay="withdraw-chain"]');
  const chain = String(select?.value || selectedWithdrawalChain || '');
  return withdrawalNetworks.find((network) => String(network.chain) === chain) || null;
}

function renderWithdrawalNetworks() {
  const select = $('[data-pay="withdraw-chain"]');
  if (!select) return;
  const previous = selectedWithdrawalChain || select.value;
  select.replaceChildren();
  if (!withdrawalNetworks.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = t(lang, 'withdrawal.noNetworks');
    option.disabled = true;
    option.selected = true;
    select.append(option);
    selectedWithdrawalChain = '';
    return;
  }

  for (const network of withdrawalNetworks) {
    const option = document.createElement('option');
    option.value = String(network.chain || '');
    const label = String(network.label || network.chain || '');
    const asset = String(network.asset || withdrawalData?.withdrawalAsset || '');
    const unavailable = network.ready !== true;
    option.textContent = `${label}${asset ? ` · ${asset}` : ''}${unavailable ? ` — ${t(lang, 'withdrawal.networkNotReady')}` : ''}`;
    option.disabled = unavailable;
    select.append(option);
  }

  const selected = withdrawalNetworks.find((network) => String(network.chain) === previous && network.ready === true)
    || withdrawalNetworks.find((network) => network.ready === true)
    || withdrawalNetworks[0];
  selectedWithdrawalChain = selected ? String(selected.chain) : '';
  select.value = selectedWithdrawalChain;
}

function renderWithdrawalLimits() {
  const node = $('[data-pay="withdraw-limits"]');
  if (!node) return;
  const network = currentWithdrawalNetwork();
  const data = withdrawalData;
  if (!network || !data) {
    node.textContent = t(lang, 'withdrawal.noNetworks');
    return;
  }
  const minimum = Number(network.minAmountMicro ?? data.minAmountMicro);
  const maximum = Number(data.maxAmountMicro);
  const daily = Number(data.dailyLimitMicro);
  if (![minimum, maximum, daily].every(Number.isSafeInteger)) {
    node.textContent = t(lang, 'withdrawal.networkHint');
    return;
  }
  node.textContent = interpolate('withdrawal.limits', {
    min: formatMicroAmount(minimum),
    max: formatMicroAmount(maximum),
    daily: formatMicroAmount(daily),
  });
}

function renderWithdrawalHistoryMessage(key) {
  const host = $('[data-pay="withdrawal-history"]');
  if (!host) return;
  host.replaceChildren();
  const message = document.createElement('p');
  message.className = 'pay-muted';
  message.setAttribute('role', 'listitem');
  message.textContent = t(lang, key);
  host.append(message);
}

function renderWithdrawalHistory(items) {
  const host = $('[data-pay="withdrawal-history"]');
  if (!host) return;
  host.replaceChildren();
  const rows = Array.isArray(items) ? items : [];
  if (!rows.length) {
    const empty = document.createElement('p');
    empty.className = 'pay-muted';
    empty.setAttribute('role', 'listitem');
    empty.textContent = t(lang, 'withdrawal.empty');
    host.append(empty);
    return;
  }

  for (const item of rows) {
    const row = document.createElement('article');
    row.className = 'pay-withdraw-request';
    row.setAttribute('role', 'listitem');

    const main = document.createElement('div');
    main.className = 'pay-withdraw-request-main';
    const amount = document.createElement('strong');
    amount.textContent = `${formatMicroAmount(item.amountMicro)} USD`;
    const detail = document.createElement('small');
    const address = String(item.address || '');
    const shortAddress = address.length > 20 ? `${address.slice(0, 9)}…${address.slice(-7)}` : address;
    const network = withdrawalNetworks.find((entry) => String(entry.chain) === String(item.chain));
    detail.textContent = `${network?.label || String(item.chain || '')}${shortAddress ? ` · ${shortAddress}` : ''}`;
    if (address) detail.title = address;
    main.append(amount, detail);

    const meta = document.createElement('div');
    meta.className = 'pay-withdraw-request-meta';
    const createdAt = Number(item.createdAt);
    const date = document.createElement('time');
    const createdDate = new Date(createdAt);
    if (Number.isFinite(createdAt) && createdAt > 0 && Number.isFinite(createdDate.getTime())) {
      date.dateTime = createdDate.toISOString();
      date.textContent = createdDate.toLocaleDateString(localeTag());
    } else {
      date.textContent = '—';
    }
    const status = document.createElement('span');
    status.className = 'pay-withdraw-request-status';
    status.textContent = t(lang, WITHDRAWAL_STATUS_KEYS[String(item.status)] || 'withdrawal.stateUnknown');
    meta.append(date, status);
    row.append(main, meta);
    host.append(row);
  }
}

function updateWithdrawalControls() {
  const select = $('[data-pay="withdraw-chain"]');
  const address = $('[data-pay="withdraw-address"]');
  const amount = $('[data-pay="withdraw-amount"]');
  const submit = $('[data-pay="withdraw-submit"]');
  const hasReadyNetwork = withdrawalNetworks.some((network) => network.ready === true);
  const enabled = Boolean(
    currentToken() && withdrawalData?.payoutsEnabled === true && withdrawalData?.stopped !== true
      && hasReadyNetwork && withdrawalLoadState === 'ready',
  );
  if (select) select.disabled = !enabled || withdrawalBusy || !hasReadyNetwork;
  if (address) address.disabled = !enabled || withdrawalBusy;
  if (amount) amount.disabled = !enabled || withdrawalBusy;
  if (submit) {
    submit.disabled = !enabled || withdrawalBusy;
    if (!withdrawalBusy) submit.textContent = t(lang, 'withdrawal.submit');
  }
}

function renderWithdrawalPanel() {
  const balance = $('[data-pay="withdraw-balance"]');
  const data = withdrawalData;

  if (!currentToken() || withdrawalLoadState === 'guest') {
    setWithdrawalStatus('withdrawal.statusGuest', 'disabled');
    if (balance) balance.textContent = '— USD';
    renderWithdrawalNetworks();
    renderWithdrawalHistoryMessage('withdrawal.historySignIn');
    renderWithdrawalLimits();
    updateWithdrawalControls();
    return;
  }

  if (!data && withdrawalLoadState === 'loading') {
    setWithdrawalStatus('withdrawal.statusChecking', 'checking');
    if (balance) balance.textContent = '— USD';
    renderWithdrawalNetworks();
    renderWithdrawalHistoryMessage('withdrawal.historyLoading');
    renderWithdrawalLimits();
    updateWithdrawalControls();
    return;
  }

  if (!data || withdrawalLoadState === 'unavailable') {
    setWithdrawalStatus('withdrawal.statusUnavailable', 'unavailable');
    if (balance) balance.textContent = '— USD';
    renderWithdrawalNetworks();
    renderWithdrawalHistoryMessage('withdrawal.historyUnavailable');
    renderWithdrawalLimits();
    updateWithdrawalControls();
    return;
  }

  if (balance) balance.textContent = `${formatMicroAmount(data.balanceMicro)} USD`;
  renderWithdrawalNetworks();
  renderWithdrawalLimits();
  renderWithdrawalHistory(data.items);

  const hasReadyNetwork = withdrawalNetworks.some((network) => network.ready === true);
  if (data.stopped === true) {
    setWithdrawalStatus('withdrawal.statusStopped', 'stopped');
  } else if (data.payoutsEnabled === true && hasReadyNetwork) {
    setWithdrawalStatus('withdrawal.statusReady', 'ready');
  } else if (data.payoutsEnabled === true && !hasReadyNetwork) {
    setWithdrawalStatus('withdrawal.noNetworks', 'unavailable');
  } else {
    setWithdrawalStatus('withdrawal.statusDisabled', 'disabled');
  }
  updateWithdrawalControls();
}

async function loadWithdrawals() {
  withdrawalLoadState = 'loading';
  renderWithdrawalPanel();
  if (!currentToken()) {
    withdrawalData = null;
    withdrawalNetworks = [];
    withdrawalLoadState = 'guest';
    renderWithdrawalPanel();
    return;
  }

  try {
    const res = await api('/pay/withdrawals');
    if (!res.ok || !res.data) {
      withdrawalData = null;
      withdrawalNetworks = [];
      withdrawalLoadState = res.data?.error === 'no_session' ? 'guest' : 'unavailable';
      renderWithdrawalPanel();
      return;
    }

    withdrawalData = res.data;
    withdrawalNetworks = Array.isArray(res.data.withdrawalNetworks)
      ? res.data.withdrawalNetworks.filter((network) => network && typeof network === 'object')
      : [];
    withdrawalLoadState = 'ready';
    renderWithdrawalPanel();
  } catch {
    withdrawalData = null;
    withdrawalNetworks = [];
    withdrawalLoadState = 'unavailable';
    renderWithdrawalPanel();
  }
}

function withdrawalErrorKey(code) {
  return WITHDRAWAL_ERROR_KEYS[String(code || '')] || 'withdrawal.errorDefault';
}

function wireWithdrawal() {
  const form = $('[data-pay="withdraw-form"]');
  if (form) form.addEventListener('submit', submitWithdrawalRequest);

  const select = $('[data-pay="withdraw-chain"]');
  if (select) select.addEventListener('change', () => {
    selectedWithdrawalChain = String(select.value || '');
    renderWithdrawalLimits();
    updateWithdrawalControls();
    setWithdrawalMessage();
  });

  for (const field of [$('[data-pay="withdraw-address"]'), $('[data-pay="withdraw-amount"]')]) {
    if (!field) continue;
    field.addEventListener('input', () => {
      field.removeAttribute('aria-invalid');
      setWithdrawalMessage();
    });
  }
}

async function submitWithdrawalRequest(event) {
  event.preventDefault();
  setWithdrawalMessage();
  const data = withdrawalData;
  const network = currentWithdrawalNetwork();
  const addressField = $('[data-pay="withdraw-address"]');
  const amountField = $('[data-pay="withdraw-amount"]');
  const submit = $('[data-pay="withdraw-submit"]');
  const address = String(addressField?.value || '').trim();
  const amountMicro = parseMicroAmount(amountField?.value);

  if (!currentToken() || !data?.payoutsEnabled || data.stopped === true || withdrawalLoadState !== 'ready') {
    setWithdrawalMessage(data?.stopped ? 'withdrawal.errorStopped' : 'withdrawal.errorDisabled', {}, 'error');
    return;
  }
  if (!network || network.ready !== true) {
    setWithdrawalMessage('withdrawal.errorChain', {}, 'error');
    return;
  }
  if (!address) {
    addressField?.setAttribute('aria-invalid', 'true');
    setWithdrawalMessage('withdrawal.validationAddress', {}, 'error');
    addressField?.focus();
    return;
  }
  if (amountMicro === null) {
    amountField?.setAttribute('aria-invalid', 'true');
    setWithdrawalMessage('withdrawal.validationAmount', {}, 'error');
    amountField?.focus();
    return;
  }

  const minimum = Number(network.minAmountMicro ?? data.minAmountMicro);
  const maximum = Number(data.maxAmountMicro);
  const balance = Number(data.balanceMicro);
  if (Number.isSafeInteger(minimum) && amountMicro < minimum) {
    amountField?.setAttribute('aria-invalid', 'true');
    setWithdrawalMessage('withdrawal.validationMinimum', {}, 'error');
    amountField?.focus();
    return;
  }
  if (Number.isSafeInteger(maximum) && amountMicro > maximum) {
    amountField?.setAttribute('aria-invalid', 'true');
    setWithdrawalMessage('withdrawal.validationMaximum', {}, 'error');
    amountField?.focus();
    return;
  }
  if (Number.isSafeInteger(balance) && amountMicro > balance) {
    amountField?.setAttribute('aria-invalid', 'true');
    setWithdrawalMessage('withdrawal.validationBalance', {}, 'error');
    amountField?.focus();
    return;
  }

  const fingerprint = `${network.chain}\u0000${address}\u0000${amountMicro}`;
  if (!withdrawalPending || withdrawalPending.fingerprint !== fingerprint) {
    withdrawalPending = { fingerprint, key: newKey() };
  }
  withdrawalBusy = true;
  if (submit) submit.textContent = t(lang, 'withdrawal.submitting');
  updateWithdrawalControls();

  try {
    const res = await api('/pay/withdraw', {
      method: 'POST',
      headers: { 'Idempotency-Key': withdrawalPending.key },
      body: JSON.stringify({ chain: network.chain, address, amountMicro }),
    });
    if (!res.ok || !res.data?.withdrawal?.id) {
      const code = res.data?.error;
      setWithdrawalMessage(withdrawalErrorKey(code), {}, 'error');
      if (code === 'payouts_disabled' || code === 'payouts_stopped') await loadWithdrawals();
      return;
    }

    const id = String(res.data.withdrawal.id);
    setWithdrawalMessage(res.data.duplicated ? 'withdrawal.duplicate' : 'withdrawal.success', { id }, 'success');
    withdrawalPending = null;
    if (!res.data.duplicated && amountField) amountField.value = '';
    await loadWithdrawals();
  } catch {
    // The POST may have reached the server even if its response was lost. Keep
    // the same key for identical details so a retry cannot create a second row.
    setWithdrawalMessage('withdrawal.errorConnection', {}, 'error');
  } finally {
    withdrawalBusy = false;
    updateWithdrawalControls();
  }
}

async function boot({ firstMount = true } = {}) {
  setLang(initialLang());
  const [catalog, status, session] = await Promise.all([
    api('/pay/products.json'),
    api('/pay/status.json'),
    bootSession(),
  ]);
  const statusData = status.ok ? status.data : null;
  const catalogData = catalog.ok ? catalog.data : null;
  const configData = catalogData || statusData || {};
  const flags = statusData?.flags || {};

  // Status is the read-only source for money switches and networks. If it is
  // unavailable, preserve the old catalogue fallback; never invent a chain.
  payNetworks = Array.isArray(catalogData?.networks)
    ? catalogData.networks
    : Array.isArray(statusData?.networks) ? statusData.networks : [];
  payActiveChain = String(catalogData?.chain || statusData?.chain || '');
  payActiveNetworkLabel = String(catalogData?.networkLabel || statusData?.networkLabel || '');
  payAsset = String(catalogData?.asset || statusData?.asset || 'USDC');
  depositsEnabled = typeof flags.deposits === 'boolean' ? flags.deposits : true;
  const paymentsEnabled = typeof flags.payments === 'boolean' ? flags.payments : true;
  const purchasesEnabled = typeof flags.purchases === 'boolean'
    ? flags.purchases
    : Boolean(catalogData?.purchasesEnabled);
  const wallets = String(configData.wallets || 'off');
  const walletsReady = wallets === 'ready';

  const activeNetwork = payNetworks.find((net) => net.chain === payActiveChain);
  setText('[data-pay="network"]', activeNetwork?.label || payActiveNetworkLabel
    ? `Сеть: ${activeNetwork?.label || payActiveNetworkLabel}`
    : status.ok || catalog.ok ? 'Сеть не настроена' : 'Статус сети недоступен');
  setText(
    '[data-pay="purchases"]',
    !paymentsEnabled
      ? 'Магазин отключён'
      : !purchasesEnabled
        ? 'Покупки: выключены'
        : walletsReady
          ? 'Покупки: включены'
          : 'Покупки: включены · кошелёк ещё не готов',
  );
  renderChains();

  let emptyMessage = 'Каталог пуст: товары появятся позже.';
  if (!paymentsEnabled) emptyMessage = 'Магазин выключен в этой сборке.';
  else if (!catalog.ok) emptyMessage = 'Каталог временно недоступен. Попробуйте позже.';
  renderProducts(catalogData || { products: [] }, purchasesEnabled && paymentsEnabled, walletsReady, emptyMessage);

  if (!mountedRoots.has(activeRoot)) {
    mountedRoots.add(activeRoot);
    wireDeposit();
    wireWithdrawal();
    for (const button of $all('[data-lang]')) {
      button.addEventListener('click', () => {
        setLang(button.dataset.lang);
        if (autoLoadDeposit) loadDeposit();
        else if (lastAddressData) {
          addressBlock({
            address: lastAddressData.address,
            ready: true,
            canAsk: false,
            explorer: lastAddressData.explorer,
            note: networkNote(lastAddressData, lang),
          });
        }
      });
    }
  }

  if (!session) {
    setText('[data-pay="balance"]', '—');
    setText('[data-pay="wallet-hint"]', 'Войдите в игру, чтобы увидеть баланс.');
    await loadWithdrawals();
  } else if (paymentsEnabled) {
    await loadAccount();
    await loadWithdrawals();
  } else {
    setText('[data-pay="balance"]', '—');
    setText('[data-pay="wallet-hint"]', 'Платёжный контур выключен.');
    setText('[data-pay="premium"]', 'Premium недоступен, пока магазин выключен.');
    renderHistory([]);
    await loadWithdrawals();
  }

  if (autoLoadDeposit) {
    await loadDeposit();
  } else if (firstMount) {
    addressBlock({
      address: t(lang, 'deposit.address'),
      ready: false,
      canAsk: Boolean(session && depositsEnabled),
      note: depositsEnabled ? t(lang, 'deposit.note') : 'Приём USDC выключен в этой сборке.',
    });
  }
}

/** Mount the existing Astra Pay screen either as a standalone page or in-game. */
export async function mountPayScreen(root = document, options = {}) {
  activeRoot = root || document;
  apiProvider = typeof options.api === 'function' ? options.api : null;
  tokenProvider = typeof options.getToken === 'function' ? options.getToken : null;
  autoLoadDeposit = options.autoAddress !== false;
  if (tokenProvider) token = currentToken();
  const firstMount = !mountedRoots.has(activeRoot);
  return boot({ firstMount });
}

/** Clear private wallet data when the player signs out of the game. */
export function resetPayScreen(root = activeRoot) {
  activeRoot = root || document;
  token = '';
  payChain = '';
  payActiveChain = '';
  payActiveNetworkLabel = '';
  payNetworks = [];
  payAsset = 'USDC';
  lastAddressData = null;
  depositsEnabled = false;
  withdrawalData = null;
  withdrawalNetworks = [];
  withdrawalLoadState = 'guest';
  selectedWithdrawalChain = '';
  withdrawalBusy = false;
  withdrawalPending = null;
  setWithdrawalMessage();
  for (const field of [$('[data-pay="withdraw-address"]'), $('[data-pay="withdraw-amount"]')]) {
    if (field) field.value = '';
  }
  setText('[data-pay="balance"]', '—');
  setText('[data-pay="wallet-hint"]', 'Войдите в игру, чтобы увидеть баланс.');
  setText('[data-pay="premium"]', 'Premium: войдите в игру.');
  setText('[data-pay="network"]', 'Сеть: проверяем…');
  setText('[data-pay="purchases"]', 'Покупки: проверяем…');
  renderProducts({ products: [] }, false, false, 'Каталог загружается после входа.');
  renderHistory([]);
  renderWithdrawalPanel();
  const qrBox = $('[data-pay="qr-box"]');
  const qr = $('[data-pay="qr"]');
  if (qrBox) qrBox.hidden = true;
  if (qr) qr.removeAttribute('src');
  const method = $('[data-pay="method"]');
  if (method) method.hidden = true;
  const chains = $('[data-pay="chains"]');
  if (chains) { chains.hidden = true; chains.replaceChildren(); }
  addressBlock({ address: t(lang, 'deposit.address'), ready: false, canAsk: false, note: t(lang, 'deposit.note') });
}

if (document.body?.hasAttribute('data-pay-page')) {
  mountPayScreen(document);
}
