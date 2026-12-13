// Проверка настоящего DOM: pay.html + pay.js в jsdom.
//
// Зачем: юнит-тесты проверяют сервер, но не ловят «маршрут есть, а кнопки нет» —
// именно так экран пополнения прожил без адреса. Здесь страница грузится как в
// браузере, запросы подменяются, и мы смотрим на итоговый текст в узле.
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

const html = readFileSync(new URL('../../../client/pay.html', import.meta.url), 'utf8');
const script = readFileSync(new URL('../../../client/pay.js', import.meta.url), 'utf8');
const i18n = readFileSync(new URL('../../../client/i18n.js', import.meta.url), 'utf8');

interface Handler {
  (url: string, init?: RequestInit): { status: number; body: unknown; text?: string; bytes?: Uint8Array };
}

/**
 * jsdom не умеет модули внутри eval: снимаем export и import, оставляя код.
 * Проверяется тот же исходник, что уходит в браузер.
 */
const stripModule = (text: string): string => text
  .replace(/^import[^;]+;$/gm, '')
  .replace(/^export /gm, '');

function boot(handler: Handler, savedLang?: string) {
  const calls: string[] = [];
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const dom = new JSDOM(html, {
    url: 'https://play.example/pay.html',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    requests.push({ url, init });
    const { status, body, text, bytes } = handler(url, init);
    return {
      status,
      ok: status >= 200 && status < 300,
      json: async () => body,
      // QR приходит не JSON’ом, а картинкой — для него нужны отдельные каналы.
      text: async () => text ?? '',
      arrayBuffer: async () => bytes ?? new Uint8Array(0),
    } as unknown as Response;
  }) as typeof window.fetch;
  if (savedLang) window.localStorage.setItem('astra:lang', savedLang);
  window.eval(`${stripModule(i18n)}\n${stripModule(script)}`);
  return { dom, window, calls, requests };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

describe('pay.html в браузерном DOM', () => {
  it('без сессии показывает приглашение войти, а не пустой блок', async () => {
    const { window } = boot(() => ({ status: 401, body: { error: 'no_session' } }), 'ru');
    await tick();
    expect(window.document.querySelector('[data-pay="address"]')?.textContent).toContain('Войдите');
  });

  it('с сессией выводит адрес пополнения и кнопку копирования', async () => {
    const { window, calls } = boot((url) => {
      if (url.endsWith('/auth/refresh')) return { status: 200, body: { access_token: 'tok' } };
      if (url.endsWith('/pay/address.json')) {
        return {
          status: 200,
          body: {
            ok: true, address: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf', index: 7,
            created: true, network: 'mainnet', chain: 'bsc', networkLabel: 'BNB Chain · Binance-Peg USDC (BEP-20)',
            asset: 'USDC', contract: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', decimals: 18, confirmations: 15,
            explorer: { name: 'BscScan', addressUrl: 'https://bscscan.com/address/0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf' },
          },
        };
      }
      if (url.endsWith('/pay/account.json')) return { status: 200, body: { ok: true, balanceMicro: 0, history: [], entitlements: [] } };
      return { status: 404, body: { error: 'not_found' } };
    });
    await tick();
    const address = window.document.querySelector('[data-pay="address"]')?.textContent ?? '';
    expect(address).toBe('0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf');
    expect(window.document.querySelector('[data-pay="copy-btn"]')?.hasAttribute('hidden')).toBe(false);
    expect(window.document.querySelector('[data-pay="deposit-note"]')?.textContent).toContain('USDC');
    // Адрес запрашивается один раз при загрузке страницы.
    expect(calls.filter((u) => u.endsWith('/pay/address.json'))).toHaveLength(1);
  });

  it('QR и ссылка на эксплорер появляются вместе с адресом', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef]);
    const { window, calls } = boot((url) => {
      if (url.endsWith('/auth/refresh')) return { status: 200, body: { access_token: 'tok' } };
      if (url.endsWith('/pay/address.json')) {
        return {
          status: 200,
          body: {
            ok: true, address: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf', index: 1, created: true,
            network: 'mainnet', chain: 'bsc', networkLabel: 'BNB Chain · Binance-Peg USDC (BEP-20)', asset: 'USDC',
            contract: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', decimals: 18, confirmations: 15,
            explorer: { name: 'BscScan', addressUrl: 'https://bscscan.com/address/0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf' },
          },
        };
      }
      if (url.endsWith('/pay/qr')) return { status: 200, body: null, bytes: png };
      if (url.endsWith('/pay/account.json')) return { status: 200, body: { ok: true, balanceMicro: 0, history: [], entitlements: [] } };
      return { status: 404, body: { error: 'not_found' } };
    }, 'ru');
    await tick();
    const box = window.document.querySelector('[data-pay="qr-box"]')!;
    const img = window.document.querySelector('[data-pay="qr"]') as HTMLImageElement;
    expect(box.hasAttribute('hidden')).toBe(false);
    // Картинка встраивается data:-ссылкой: маршрут закрыт Bearer-токеном, а `<img>`
    // заголовок Authorization не отправляет.
    expect(img.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
    const decoded = Buffer.from((img.getAttribute('src') ?? '').split(',')[1]!, 'base64');
    expect([...decoded]).toEqual([...png]);
    expect(img.getAttribute('alt')).toContain('QR');
    const link = window.document.querySelector('[data-pay="explorer"]')!;
    expect(link.getAttribute('href')).toBe('https://bscscan.com/address/0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf');
    expect(link.textContent).toContain('BscScan');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(calls.some((u) => u.endsWith('/pay/qr'))).toBe(true);
  });

  it('две сети: кнопки на экране, выбор второй спрашивает сеть у сервера', async () => {
    const BNB_ADDR = '0x' + 'b'.repeat(39) + '2';
    const POL_ADDR = '0x' + 'a'.repeat(39) + '1';
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const networks = [
      { chain: 'bsc', label: 'BNB Chain · Binance-Peg USDC (BEP-20)', ready: true },
      { chain: 'polygon', label: 'Polygon PoS · native USDC', ready: true },
    ];
    const { window, calls } = boot((url) => {
      if (url.endsWith('/auth/refresh')) return { status: 200, body: { access_token: 'tok' } };
      if (url.endsWith('/pay/products.json')) {
        return { status: 200, body: { ok: true, purchasesEnabled: true, wallets: 'ready', products: [], chain: 'bsc', networkLabel: networks[0].label, networks } };
      }
      if (url.includes('/pay/address.json')) {
        const chain = url.includes('chain=polygon') ? 'polygon' : 'bsc';
        return {
          status: 200,
          body: {
            ok: true, index: 1, created: false, network: 'mainnet', chain, decimals: chain === 'polygon' ? 6 : 18,
            networkLabel: networks.find((n) => n.chain === chain)!.label,
            address: chain === 'polygon' ? POL_ADDR : BNB_ADDR,
          },
        };
      }
      if (url.includes('/pay/qr')) return { status: 200, body: null, bytes: png };
      if (url.endsWith('/pay/account.json')) return { status: 200, body: { ok: true, balanceMicro: 0, history: [], entitlements: [] } };
      return { status: 404, body: { error: 'not_found' } };
    }, 'ru');
    await tick();
    const buttons = [...window.document.querySelectorAll('[data-pay="chains"] button')];
    expect(buttons.map((b) => b.dataset.chain)).toEqual(['bsc', 'polygon']);
    expect(buttons[0]?.querySelector('img')?.getAttribute('src')).toBe('/icons/networks/bnb.png');
    expect(buttons[1]?.querySelector('img')?.getAttribute('src')).toBe('/icons/networks/polygon.png');
    const method = window.document.querySelector('[data-pay="method"]')!;
    expect(method.hasAttribute('hidden')).toBe(false);
    expect(method.querySelector('[data-pay="asset"]')?.textContent).toBe('USDC');
    expect([...method.querySelectorAll('img')].map((img) => img.getAttribute('src')))
      .toContain('/icons/networks/bnb.png');
    // Адрес без выбора игрока — активной сетью сервера, и это BNB.
    expect(window.document.querySelector('[data-pay="address"]')?.textContent).toBe(BNB_ADDR);
    const polygon = buttons.find((b) => b.dataset.chain === 'polygon')!;
    polygon.dispatchEvent(new window.Event('click'));
    await tick();
    expect(calls.some((u) => u.includes('/pay/address.json?chain=polygon'))).toBe(true);
    // QR обязан спросить ТО ЖЕ: картинка с адресом другой сети — это платёж вникуда.
    expect(calls.some((u) => u.includes('/pay/qr?chain=polygon'))).toBe(true);
    expect(window.document.querySelector('[data-pay="address"]')?.textContent).toBe(POL_ADDR);
    // Предупреждение про сеть: игрок обязан видеть, что это именно Polygon и что
    // дробь там не зачислится (6 знаков — целые доли цента).
    expect(window.document.querySelector('[data-pay="deposit-note"]')?.textContent).toContain('Polygon');
  });

  it('неготовая сеть показана, но не нажимается', async () => {
    const networks = [
      { chain: 'bsc', label: 'BNB Chain · Binance-Peg USDC (BEP-20)', ready: true },
      { chain: 'polygon', label: 'Polygon PoS · native USDC', ready: false },
    ];
    const { window } = boot((url) => {
      if (url.endsWith('/auth/refresh')) return { status: 200, body: { access_token: 'tok' } };
      if (url.endsWith('/pay/products.json')) {
        return { status: 200, body: { ok: true, purchasesEnabled: false, wallets: 'off', products: [], chain: 'bsc', networkLabel: networks[0].label, networks } };
      }
      if (url.endsWith('/pay/address.json')) return { status: 503, body: { error: 'signer_not_configured' } };
      if (url.endsWith('/pay/account.json')) return { status: 200, body: { ok: true, balanceMicro: 0, history: [], entitlements: [] } };
      return { status: 404, body: { error: 'not_found' } };
    }, 'ru');
    await tick();
    const buttons = [...window.document.querySelectorAll('[data-pay="chains"] button')];
    expect(buttons).toHaveLength(2);
    const polygon = buttons.find((b) => b.dataset.chain === 'polygon')!;
    expect(polygon.disabled).toBe(true);
    expect(polygon.textContent).toContain('ещё не готова');
    // Спрятать неготовую сеть — значит соврать, что её не существует; их две.
    expect(window.document.querySelector('[data-pay="chains"]')?.hasAttribute('hidden')).toBe(false);
  });

  it('одна сеть — переключателя нет (выбор из одного пункта путает)', async () => {
    const { window } = boot((url) => {
      if (url.endsWith('/auth/refresh')) return { status: 200, body: { access_token: 'tok' } };
      if (url.endsWith('/pay/products.json')) {
        return { status: 200, body: { ok: true, purchasesEnabled: false, wallets: 'off', products: [], chain: 'bsc', networkLabel: 'BNB Chain · Binance-Peg USDC (BEP-20)', networks: [{ chain: 'bsc', label: 'BNB Chain · Binance-Peg USDC (BEP-20)', ready: true }] } };
      }
      if (url.endsWith('/pay/address.json')) return { status: 503, body: { error: 'signer_not_configured' } };
      if (url.endsWith('/pay/account.json')) return { status: 200, body: { ok: true, balanceMicro: 0, history: [], entitlements: [] } };
      return { status: 404, body: { error: 'not_found' } };
    }, 'ru');
    await tick();
    expect(window.document.querySelectorAll('[data-pay="chains"] button')).toHaveLength(0);
    expect(window.document.querySelector('[data-pay="chains"]')?.hasAttribute('hidden')).toBe(true);
  });

  it('QR не открылся — адрес на экране, блока с картинкой нет', async () => {
    const { window } = boot((url) => {
      if (url.endsWith('/auth/refresh')) return { status: 200, body: { access_token: 'tok' } };
      if (url.endsWith('/pay/address.json')) {
        return { status: 200, body: { ok: true, address: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf', chain: 'bsc', asset: 'USDC', decimals: 18, explorer: { name: 'BscScan', addressUrl: 'https://bscscan.com/address/0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf' } } };
      }
      if (url.endsWith('/pay/qr')) return { status: 500, body: { error: 'boom' }, text: '' };
      if (url.endsWith('/pay/account.json')) return { status: 200, body: { ok: true, balanceMicro: 0, history: [], entitlements: [] } };
      return { status: 404, body: { error: 'not_found' } };
    }, 'ru');
    await tick();
    expect(window.document.querySelector('[data-pay="address"]')?.textContent).toBe('0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf');
    expect(window.document.querySelector('[data-pay="qr-box"]')?.hasAttribute('hidden')).toBe(true);
    // Ссылка на эксплорер — не часть картинки: она остаётся.
    expect(window.document.querySelector('[data-pay="explorer"]')?.hasAttribute('hidden')).toBe(false);
  });

  it('перевод в истории получает ссылку на сеть, остальные строки — нет', async () => {
    const txid = 'cd'.repeat(32);
    const { window } = boot((url) => {
      if (url.endsWith('/auth/refresh')) return { status: 200, body: { access_token: 'tok' } };
      if (url.endsWith('/pay/account.json')) {
        return {
          status: 200,
          body: {
            ok: true, balanceMicro: 1000000, balance: '1.000000', purchasesEnabled: true,
            entitlements: [],
            history: [
              { delta: 1000000, reason: 'deposit', ref: `dep:bsc:${txid}:0`, amount: '1.000000', createdAt: 1, chain: 'bsc', asset: 'USDC', network: 'mainnet', txUrl: `https://bscscan.com/tx/${txid}` },
              { delta: -5000000, reason: 'purchase', ref: 'buy:1', amount: '-5.000000', createdAt: 2 },
            ],
          },
        };
      }
      return { status: 404, body: { error: 'not_found' } };
    }, 'ru');
    await tick();
    const links = Array.from(window.document.querySelectorAll('[data-pay="history"] a'));
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute('href')).toBe(`https://bscscan.com/tx/${txid}`);
    expect(links[0]!.textContent).toBe('перевод');
  });

  it('сеть берётся с сервера, а не из текста страницы', async () => {
    const { window } = boot((url) => {
      if (url.endsWith('/auth/refresh')) return { status: 200, body: { access_token: 'tok' } };
      if (url.endsWith('/pay/address.json')) {
        return {
          status: 200,
          body: {
            ok: true, address: '0x2222222222222222222222222222222222222222', index: 3,
            created: true, network: 'mainnet', chain: 'bsc', networkLabel: 'BNB Chain · Binance-Peg USDC (BEP-20)',
            asset: 'USDC', contract: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d',
            decimals: 18, confirmations: 15,
          },
        };
      }
      if (url.endsWith('/pay/account.json')) return { status: 200, body: { ok: true, balanceMicro: 0, history: [], entitlements: [] } };
      return { status: 404, body: { error: 'not_found' } };
    }, 'ru');
    await tick();
    const note = window.document.querySelector('[data-pay="deposit-note"]')?.textContent ?? '';
    // Название сети — с сервера: статичный текст «TRC-20» пережил бы переезд и соврал.
    expect(note).toContain('BNB Chain');
    // И предупреждение про округление появляется только там, где знаки > 6.
    expect(note).toContain('целое число');
    expect(window.document.querySelector('[data-pay="address"]')?.textContent)
      .toBe('0x2222222222222222222222222222222222222222');
  });

  it('Polygon USDC: при 6 decimals предупреждение об округлении не нужно', async () => {
    const { window } = boot((url) => {
      if (url.endsWith('/auth/refresh')) return { status: 200, body: { access_token: 'tok' } };
      if (url.endsWith('/pay/address.json')) {
        return {
          status: 200,
          body: {
            ok: true, address: '0x2222222222222222222222222222222222222222', index: 1, created: true,
            network: 'mainnet', chain: 'polygon', networkLabel: 'Polygon PoS · native USDC', asset: 'USDC',
            contract: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', decimals: 6, confirmations: 64,
          },
        };
      }
      if (url.endsWith('/pay/account.json')) return { status: 200, body: { ok: true, balanceMicro: 0, history: [], entitlements: [] } };
      return { status: 404, body: { error: 'not_found' } };
    }, 'ru');
    await tick();
    const note = window.document.querySelector('[data-pay="deposit-note"]')?.textContent ?? '';
    expect(note).toContain('Polygon PoS · native USDC');
    expect(note).not.toContain('дробная часть');
  });

  it('переводятся заголовки и кнопки на выбранном языке', async () => {
    const { window } = boot(() => ({ status: 401, body: { error: 'no_session' } }), 'de');
    await tick();
    expect(window.document.documentElement.lang).toBe('de');
    expect(window.document.querySelector('[data-i18n="deposit.title"]')?.textContent).toBe('Guthaben aufladen');
    expect(window.document.querySelector('[data-lang="de"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(window.document.querySelector('[data-lang="ru"]')?.getAttribute('aria-pressed')).toBe('false');
  });

  it('testnet без USDC-контракта показывает понятную причину вместо сырого кода', async () => {
    const { window } = boot((url) => {
      if (url.endsWith('/auth/refresh')) return { status: 200, body: { access_token: 'tok' } };
      if (url.endsWith('/pay/products.json')) {
        return {
          status: 200,
          body: {
            ok: true, purchasesEnabled: false, wallets: 'ready', products: [], chain: 'polygon',
            networkLabel: 'Polygon Amoy (chainId 80002; test USDC)',
            networks: [{ chain: 'polygon', label: 'Polygon Amoy (chainId 80002; test USDC)', asset: 'USDC', ready: false }],
          },
        };
      }
      if (url.endsWith('/pay/address.json')) return { status: 503, body: { error: 'polygon_usdc_contract_missing' } };
      return { status: 404, body: { error: 'not_found' } };
    }, 'ru');
    await tick();
    const note = window.document.querySelector('[data-pay="deposit-note"]')?.textContent ?? '';
    expect(note).toContain('Для Polygon');
    expect(note).toContain('не задан тестовый контракт USDC');
    expect(note).not.toContain('polygon_usdc_contract_missing');
  });

  it('вывод показывает ответ API и не отправляет заявку при выключенном флаге', async () => {
    const network = { chain: 'bsc', label: 'BNB Chain · USDC', asset: 'USDC', ready: true, minAmountMicro: 1_000_000 };
    const { window, calls } = boot((url) => {
      if (url.endsWith('/auth/refresh')) return { status: 200, body: { access_token: 'tok' } };
      if (url.endsWith('/pay/products.json')) {
        return { status: 200, body: { ok: true, purchasesEnabled: false, wallets: 'ready', products: [], chain: 'bsc', networks: [network] } };
      }
      if (url.endsWith('/pay/status.json')) {
        return { status: 200, body: { ok: true, chain: 'bsc', flags: { payments: true, deposits: false, purchases: false, payouts: false }, networks: [network] } };
      }
      if (url.endsWith('/pay/account.json')) {
        return { status: 200, body: { ok: true, balanceMicro: 12_000_000, balance: '12.000000', history: [], entitlements: [] } };
      }
      if (url.endsWith('/pay/withdrawals')) {
        return {
          status: 200,
          body: {
            ok: true, asset: 'USD', withdrawalAsset: 'USDC', balanceMicro: 12_000_000,
            payoutsEnabled: false, stopped: false, minAmountMicro: 1_000_000,
            maxAmountMicro: 5_000_000_000, dailyLimitMicro: 20_000_000_000,
            withdrawalNetworks: [network], items: [],
          },
        };
      }
      return { status: 404, body: { error: 'not_found' } };
    }, 'ru');
    await tick();

    expect(calls.some((url) => url.endsWith('/pay/withdrawals'))).toBe(true);
    expect(window.document.querySelector('[data-pay="withdraw-status"]')?.textContent).toContain('Заявки на вывод сейчас выключены');
    expect((window.document.querySelector('[data-pay="withdraw-submit"]') as HTMLButtonElement).disabled).toBe(true);
    expect((window.document.querySelector('[data-pay="withdraw-balance"]')?.textContent || '')).toContain('12,00 USD');

    const form = window.document.querySelector('[data-pay="withdraw-form"]')!;
    form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    expect(calls.some((url) => url.endsWith('/pay/withdraw'))).toBe(false);
  });

  it('отправляет валидную заявку с выбранной сетью, суммой в micro-USD и ключом повтора', async () => {
    const networks = [
      { chain: 'bsc', label: 'BNB Chain', asset: 'USDC', ready: true, minAmountMicro: 1_000_000 },
      { chain: 'polygon', label: 'Polygon PoS', asset: 'USDC', ready: true, minAmountMicro: 1_000_000 },
    ];
    const address = `0x${'a'.repeat(40)}`;
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    let created = false;
    const { window } = boot((url, init) => {
      requests.push({ url, init });
      if (url.endsWith('/auth/refresh')) return { status: 200, body: { access_token: 'tok' } };
      if (url.endsWith('/pay/products.json')) {
        return { status: 200, body: { ok: true, purchasesEnabled: false, wallets: 'ready', products: [], chain: 'bsc', networks } };
      }
      if (url.endsWith('/pay/status.json')) {
        return { status: 200, body: { ok: true, chain: 'bsc', flags: { payments: true, deposits: false, purchases: false, payouts: true }, networks } };
      }
      if (url.endsWith('/pay/account.json')) {
        return { status: 200, body: { ok: true, balanceMicro: 50_000_000, balance: '50.000000', history: [], entitlements: [] } };
      }
      if (url.endsWith('/pay/withdrawals')) {
        return {
          status: 200,
          body: {
            ok: true, asset: 'USD', withdrawalAsset: 'USDC', balanceMicro: 50_000_000,
            payoutsEnabled: true, stopped: false, minAmountMicro: 1_000_000,
            maxAmountMicro: 5_000_000_000, dailyLimitMicro: 20_000_000_000,
            withdrawalNetworks: networks,
            items: created ? [{ id: 'wd_test', address, chain: 'polygon', amount: '12.500000', amountMicro: 12_500_000, status: 'requested', createdAt: Date.now(), txid: null }] : [],
          },
        };
      }
      if (url.endsWith('/pay/withdraw')) {
        created = true;
        return {
          status: 201,
          body: { ok: true, withdrawal: { id: 'wd_test', status: 'requested', amount_micro: 12_500_000 }, amount: '12.500000', chain: 'polygon', duplicated: false },
        };
      }
      return { status: 404, body: { error: 'not_found' } };
    }, 'ru');
    await tick();

    const chain = window.document.querySelector('[data-pay="withdraw-chain"]') as HTMLSelectElement;
    chain.value = 'polygon';
    chain.dispatchEvent(new window.Event('change', { bubbles: true }));
    (window.document.querySelector('[data-pay="withdraw-address"]') as HTMLInputElement).value = address;
    (window.document.querySelector('[data-pay="withdraw-amount"]') as HTMLInputElement).value = '12,50';
    window.document.querySelector('[data-pay="withdraw-form"]')!
      .dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();

    const post = requests.find((request) => request.url.endsWith('/pay/withdraw') && request.init?.method === 'POST');
    expect(post).toBeDefined();
    expect(JSON.parse(String(post?.init?.body))).toEqual({ chain: 'polygon', address, amountMicro: 12_500_000 });
    const headers = post?.init?.headers as Record<string, string>;
    expect(headers['Idempotency-Key']).toMatch(/^[A-Za-z0-9._:-]{8,64}$/);
    expect(window.document.querySelector('[data-pay="withdraw-message"]')?.textContent).toContain('Заявка wd_test создана');
    expect(window.document.querySelector('[data-pay="withdrawal-history"]')?.textContent).toContain('На рассмотрении');
    expect(window.document.querySelector('[data-pay="withdrawal-history"]')?.textContent).toContain('Polygon PoS');
  });

  it('503 signer_not_configured объясняет причину человеческим языком', async () => {
    const { window } = boot((url) => {
      if (url.endsWith('/auth/refresh')) return { status: 200, body: { access_token: 'tok' } };
      if (url.endsWith('/pay/address.json')) return { status: 503, body: { error: 'signer_not_configured' } };
      return { status: 404, body: { error: 'not_found' } };
    });
    await tick();
    const note = window.document.querySelector('[data-pay="deposit-note"]')?.textContent ?? '';
    expect(note).toContain('Signer');
    expect(window.document.querySelector('[data-pay="copy-btn"]')?.hasAttribute('hidden')).toBe(true);
  });
});
