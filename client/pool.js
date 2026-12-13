// Astra Pool is a public, read-only report. It never creates entries or submits
// contributions/payouts; the server publishes the aggregate at /pool.json.

const $all = (root, selector) => Array.from(root.querySelectorAll(selector));

const KIND_LABELS = {
  in: 'Взнос',
  out: 'Приз',
  ops: 'Операции',
};

function money(amount, currency) {
  const value = Number(amount) || 0;
  try {
    return new Intl.NumberFormat('ru-RU', {
      style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2,
    }).format(value / 100);
  } catch {
    return `${(value / 100).toFixed(2)} ${currency}`;
  }
}

function setText(root, selector, text) {
  for (const node of $all(root, selector)) node.textContent = text;
}

function totalsFor(report) {
  const list = Array.isArray(report.totals) ? report.totals : [];
  if (!list.length) {
    return { currency: 'EUR', in: 0, prizes: 0, ops: 0, feeReserved: 0, prizeFund: 0, balance: 0 };
  }
  if (list.length === 1) return list[0];
  // Мультивалютный пул: суммы не складываем без курса.
  return { currency: list[0].currency, multi: list };
}

function dateText(ts) {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' });
  } catch {
    return '—';
  }
}

function renderEntries(root, report) {
  const body = root.querySelector('[data-pool="entries"]');
  const rows = Array.isArray(report.latest) ? report.latest : [];
  if (!body) return;
  body.replaceChildren();
  if (!rows.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 4;
    td.className = 'muted';
    td.textContent = 'Пока операций нет: пул пуст, взносы не принимаются.';
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const row of rows) {
    const tr = document.createElement('tr');
    const cells = [
      dateText(row.createdAt),
      KIND_LABELS[row.kind] || row.kind,
      money(row.amount, row.currency),
      row.note || '—',
    ];
    cells.forEach((text, i) => {
      const td = document.createElement('td');
      td.textContent = text;
      if (i === 2) td.className = 'num';
      tr.append(td);
    });
    body.append(tr);
  }
}

/** Format and display a server report; all amounts and entries remain server-owned. */
export function renderPoolReport(root, report) {
  const totals = totalsFor(report || {});
  if (totals.multi) {
    setText(root, '[data-pool="in"]', 'несколько валют');
    setText(root, '[data-pool="fee"]', '—');
    setText(root, '[data-pool="fund"]', '—');
    setText(root, '[data-pool="prizes"]', '—');
    setText(root, '[data-pool="ops"]', '—');
    setText(root, '[data-pool="balance"]', totals.multi
      .map((row) => money(row.balance, row.currency))
      .join(' · '));
  } else {
    setText(root, '[data-pool="in"]', money(totals.in, totals.currency));
    setText(root, '[data-pool="fee"]', money(totals.feeReserved, totals.currency));
    setText(root, '[data-pool="fund"]', money(totals.prizeFund, totals.currency));
    setText(root, '[data-pool="prizes"]', money(totals.prizes, totals.currency));
    setText(root, '[data-pool="ops"]', money(totals.ops, totals.currency));
    setText(root, '[data-pool="balance"]', money(totals.balance, totals.currency));
  }

  const payouts = root.querySelector('[data-pool="payouts"]');
  if (payouts) {
    payouts.textContent = report?.payoutsEnabled
      ? 'Выплаты игрокам: включены по правилам гейта 4'
      : 'Выплаты игрокам: выключены (до гейта 4)';
    payouts.classList.toggle('is-on', Boolean(report?.payoutsEnabled));
  }

  const note = root.querySelector('[data-pool="note"]');
  if (note) {
    note.textContent = report?.latest?.length
      ? `Резерв на операции: ${report.feePercent} %. Отчёт обновлён ${new Date(report.updatedAt).toLocaleString('ru-RU')}.`
      : 'Пул пуст. Приём взносов включится только после гейта 4; сейчас учитывать нечего, и это нормально.';
  }
  setText(root, '[data-pool="updated"]', 'Отчёт: публичный, только чтение');
  renderEntries(root, report || {});
}

export function renderPoolLoading(root) {
  setText(root, '[data-pool="updated"]', 'Отчёт: публичный, только чтение · загружаем…');
}

export function renderPoolError(root) {
  setText(root, '[data-pool="updated"]', 'Отчёт недоступен — обновите позже');
  setText(root, '[data-pool="note"]', 'Сервер не отдал отчёт. Это не «нули»: данные просто не загрузились.');
  for (const key of ['in', 'fee', 'fund', 'prizes', 'ops', 'balance']) {
    setText(root, `[data-pool="${key}"]`, '—');
  }
  const payouts = root.querySelector('[data-pool="payouts"]');
  if (payouts) {
    payouts.textContent = 'Выплаты игрокам: статус недоступен';
    payouts.classList.remove('is-on');
  }
  const body = root.querySelector('[data-pool="entries"]');
  if (body) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 4;
    td.className = 'muted';
    td.textContent = 'Операции не загружены: отчёт недоступен.';
    tr.append(td);
    body.replaceChildren(tr);
  }
}

export async function loadPoolReport(root = document) {
  try {
    const res = await fetch('/pool.json', { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const report = await res.json();
    renderPoolReport(root, report);
    return report;
  } catch {
    renderPoolError(root);
    return null;
  }
}

if (document.body?.hasAttribute('data-pool-page')) {
  renderPoolLoading(document);
  loadPoolReport(document);
}
