/**
 * 日結熱感單 HTML（開市／日結 modal 與報表預覽共用）
 */
import { fmtMoney, PAYMENT_META } from './format';
import { wrapReceiptHtml, escapeHtml } from './print';

function defaultPayLabel(code) {
  return PAYMENT_META[code]?.label || code || '—';
}

/**
 * 合併「全部支付方式」與當日實績；無收款者顯示 $0。
 * @param {Array<{payment_method: string, order_count?: number, amount?: number}>} byPayment
 * @param {Array<{code: string, name?: string, sort_order?: number}>} paymentMethods
 */
function mergePaymentRows(byPayment, paymentMethods) {
  const byMap = new Map((byPayment || []).map((p) => [p.payment_method, p]));
  const list = [...(paymentMethods || [])].sort(
    (a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0),
  );
  const codes = list.map((m) => m.code).filter(Boolean);
  for (const code of byMap.keys()) {
    if (!codes.includes(code)) codes.push(code);
  }
  if (!codes.length) {
    return [...byMap.values()];
  }
  return codes.map((code) => {
    const hit = byMap.get(code);
    return {
      payment_method: code,
      order_count: Number(hit?.order_count) || 0,
      amount: Number(hit?.amount) || 0,
    };
  });
}

/**
 * @param {object} opts
 * @param {object} opts.summary  businessDaySummary 結果（含 by_payment、opening_cash 等）
 * @param {string} [opts.storeName]
 * @param {string} [opts.currency]
 * @param {string} [opts.cashierName]
 * @param {number|null} [opts.countedCash] 覆寫實點現金；未傳則用 summary.counted_cash
 * @param {Array<{code: string, name?: string, sort_order?: number}>} [opts.paymentMethods]
 * @param {(code: string) => string} [opts.payLabel]
 */
export function buildDayEndReceiptHtml({
  summary,
  storeName = '',
  currency = 'HKD$',
  cashierName = '—',
  countedCash,
  paymentMethods = [],
  payLabel = defaultPayLabel,
} = {}) {
  if (!summary) return '';
  const money = (n) => fmtMoney(n, currency);
  const counted = countedCash != null
    ? Number(countedCash)
    : (summary.counted_cash != null ? Number(summary.counted_cash) : null);
  const expected = summary.expected_cash != null
    ? Number(summary.expected_cash)
    : (Number(summary.opening_cash) || 0) + (Number(summary.cash_amount) || 0);
  const diff = counted == null ? null : counted - expected;
  const printedAt = new Date().toLocaleString('zh-HK', { hour12: false });
  const payList = mergePaymentRows(summary.by_payment, paymentMethods);
  const payRows = payList.map((p) =>
    `<div class="row"><span class="grow">${escapeHtml(payLabel(p.payment_method))} ×${p.order_count}</span>`
    + `<span>${escapeHtml(money(p.amount))}</span></div>`,
  ).join('');

  const countedText = counted == null ? '—' : money(counted);
  const diffText = diff == null ? '—' : (diff === 0 ? '相符' : money(diff));

  const parts = [
    `<div class="center title">${escapeHtml(storeName || '')}</div>`,
    '<div class="center title">日結單</div>',
    `<div class="center muted">${escapeHtml(summary.business_date || '')}</div>`,
    `<div class="center muted">${escapeHtml(printedAt)}</div>`,
    '<hr class="sep"/>',
    `<div class="row"><span>收銀員</span><span>${escapeHtml(cashierName || '—')}</span></div>`,
    `<div class="row"><span>開市時間</span><span>${escapeHtml(summary.start_time || '—')}</span></div>`,
    `<div class="row"><span>日結時間</span><span>${escapeHtml(summary.end_time || printedAt)}</span></div>`,
    `<div class="row"><span>訂單數</span><span>${Number(summary.order_count) || 0}</span></div>`,
    `<div class="row total"><span>總營業額</span><span>${escapeHtml(money(summary.total_sales))}</span></div>`,
    '<hr class="sep"/>',
    '<div class="muted">按支付方式</div>',
    payRows || '<div class="center muted">本日尚無已結帳訂單</div>',
    '<hr class="sep"/>',
    '<div class="muted">錢箱對帳</div>',
    `<div class="row"><span>開市現金</span><span>${escapeHtml(money(summary.opening_cash))}</span></div>`,
    `<div class="row"><span>現金收款</span><span>${escapeHtml(money(summary.cash_amount))}</span></div>`,
    `<div class="row"><span>應有現金</span><span>${escapeHtml(money(expected))}</span></div>`,
    `<div class="row"><span>實點現金</span><span>${escapeHtml(countedText)}</span></div>`,
    `<div class="row total"><span>差額</span><span>${escapeHtml(diffText)}</span></div>`,
    '<hr class="sep"/>',
    '<div class="center muted">— 日結完 —</div>',
  ];
  return wrapReceiptHtml(parts.join('\n'), { title: '日結單' });
}
