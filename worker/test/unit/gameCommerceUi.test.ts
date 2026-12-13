import { readFileSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = new URL('../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const html = read('client/index.html');
const app = read('client/app.js');
const payHtml = read('client/pay.html');
const payJs = read('client/pay.js');
const payCss = read('client/pay.css');
const poolJs = read('client/pool.js');
const poolHtml = read('client/pool.html');

function assertIcon(path: string) {
  const bytes = readFileSync(new URL(path, root));
  expect(bytes.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  expect(bytes.readUInt32BE(16)).toBe(64);
  expect(bytes.readUInt32BE(20)).toBe(64);
  expect(statSync(new URL(path, root)).size).toBeLessThan(40 * 1024);
}

describe('магазин и Astra Pool как разделы игры', () => {
  it('меню и мобильный док ведут во внутренние SPA-экраны', () => {
    expect((html.match(/data-view="shop"/g) ?? []).length).toBe(2);
    expect((html.match(/data-view="pool"/g) ?? []).length).toBe(2);
    expect(html).not.toContain('Вне игры');
    expect(html).not.toContain('data-nav="/pay.html"');
    expect(app).toContain("view === 'shop' ? renderShopScreen()");
    expect(app).toContain("view === 'pool' ? renderPoolScreen()");
    expect(app).toContain("embeddedMain('/pay.html', 'main.pay')");
    expect(app).toContain("embeddedMain('/pool.html', 'main.pool')");
  });

  it('магазин сохраняет каталог, баланс, адрес, QR и историю в SPA', () => {
    for (const marker of ['data-pay="balance"', 'data-pay="address"', 'data-pay="qr"', 'data-pay="products"', 'data-pay="history"']) {
      expect(payHtml).toContain(marker);
    }
    expect(app).toContain('mountPayScreen(shopScreen');
    expect(app).toContain('resetPayScreen(shopScreen)');
    expect(payJs).toContain("api('/pay/products.json')");
    expect(payJs).toContain("api('/pay/account.json')");
    expect(payJs).toContain("'/pay/purchase'");
    expect(payJs).toContain('/pay/address.json${chainQuery()}');
    expect(payJs).toContain("/pay/qr${chainQuery()}");
  });

  it('иконки пополнения отображают USDT и только сети из серверного списка', () => {
    expect(payHtml).toContain('/icons/currency/usdt.png');
    expect(payJs).toContain('?.asset');
    expect(payJs).toContain('net.label');
    expect(payJs).toContain('NETWORK_ICONS');
    expect(payJs).toContain("tron: '/icons/networks/tron.png'");
    expect(payJs).toContain("bsc: '/icons/networks/bnb.png'");
    expect(payJs).toContain("polygon: '/icons/networks/polygon.png'");
    expect(payCss).toContain('.pay-method');
    expect(payCss).toContain('.pay-chain .pay-network-icon');
    for (const path of [
      'client/icons/currency/usdt.png',
      'client/icons/networks/tron.png',
      'client/icons/networks/bnb.png',
      'client/icons/networks/polygon.png',
    ]) assertIcon(path);
  });

  it('Astra Pool остаётся публичным отчётом только для чтения', () => {
    expect(poolHtml).toContain('<code>/pool.json</code>');
    expect(poolHtml).toContain('Выплаты игрокам: выключены');
    expect(poolJs).toContain("fetch('/pool.json'");
    expect(poolJs).toContain('export function renderPoolReport');
    expect(app).toContain("fetch('/pool.json'");
    expect(poolJs).not.toContain("method: 'POST'");
    expect(poolJs).not.toContain('/pool/entry');
  });
});
