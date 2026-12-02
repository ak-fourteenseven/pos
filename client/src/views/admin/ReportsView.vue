<script setup>
import { computed, onMounted, ref, watch } from 'vue';
import { api } from '@shared/api';
import { useCatalogStore } from '@shared/stores/catalog';
import { useToastStore } from '@shared/stores/toast';
import Modal from '@shared/components/Modal.vue';
import BarChart from '../../components/charts/BarChart.vue';
import LineChart from '../../components/charts/LineChart.vue';
import DonutChart from '../../components/charts/DonutChart.vue';
import { downloadCSV, downloadExcel } from '../../utils/export';
import { fmtMoney, fmtNum, fmtPct, thisMonth, today, PAYMENT_META } from '@shared/utils/format';
import { buildDayEndReceiptHtml } from '@shared/utils/dayEndReceipt';
import { sendPrintJob } from '@shared/utils/print';

const catalog = useCatalogStore();
const toast = useToastStore();

const tab = ref('daily');
const cur = catalog.currency;

/* ---------------- 日結單 ---------------- */
const dailyDate = ref(today());
const daily = ref(null);

const receiptPreviewOpen = ref(false);
const receiptLoading = ref(false);
const receiptPrinting = ref(false);
const receiptDays = ref([]);
const receiptDayId = ref(null);
const receiptSummary = ref(null);
const receiptFrameH = ref(0);

const receiptHtml = computed(() => {
  if (!receiptSummary.value) return '';
  return buildDayEndReceiptHtml({
    summary: receiptSummary.value,
    storeName: catalog.settings.store_name || catalog.storeName || '',
    currency: catalog.currency,
    cashierName: receiptSummary.value.cashier_name || '—',
    paymentMethods: catalog.payments || [],
    payLabel: (code) => {
      if (PAYMENT_META[code]?.label) return PAYMENT_META[code].label;
      const pm = catalog.payments?.find((p) => p.code === code);
      return pm?.name || code || '—';
    },
  });
});

function fitReceiptFrame(e) {
  const frame = e?.target;
  const doc = frame?.contentDocument;
  if (!doc?.body) return;
  // 緊貼內容高度，避免預覽框留白
  const h = Math.ceil(Math.max(doc.body.scrollHeight, doc.documentElement?.scrollHeight || 0));
  receiptFrameH.value = Math.max(120, h + 2);
}

function hasPrintPrinter() {
  return !!(catalog.settings.printer_print_only
    || catalog.settings.printer_open_drawer
    || catalog.settings.printer_receipt
    || catalog.settings.printers_from_env === '1');
}

async function loadReceiptSummary(id) {
  if (!id) {
    receiptSummary.value = null;
    receiptFrameH.value = 0;
    return;
  }
  receiptFrameH.value = 0;
  receiptSummary.value = await api.get(`/business-days/${id}/summary`);
}

async function openDayEndReceiptPreview() {
  receiptLoading.value = true;
  try {
    const dayRes = await api.get(`/business-days?business_date=${dailyDate.value}&pageSize=50`);
    const days = Array.isArray(dayRes) ? dayRes : (dayRes?.items || []);
    const usable = days.filter((d) => d.status !== 'voided');
    if (!usable.length) {
      toast.error(`營業日 ${dailyDate.value} 尚無日結單可預覽`);
      return;
    }
    receiptDays.value = usable;
    const preferred = usable.find((d) => d.status === 'closed') || usable[0];
    receiptDayId.value = preferred.id;
    await loadReceiptSummary(preferred.id);
    receiptPreviewOpen.value = true;
  } catch (e) {
    toast.error(e.message);
  } finally {
    receiptLoading.value = false;
  }
}

watch(receiptDayId, async (id, prev) => {
  if (!receiptPreviewOpen.value || id == null || Number(id) === Number(prev)) return;
  try {
    await loadReceiptSummary(id);
  } catch (e) {
    toast.error(e.message);
  }
});

async function printDayEndReceiptFromReport() {
  const html = receiptHtml.value;
  if (!html) return;
  if (!hasPrintPrinter()) {
    toast.error('尚未設定印表機，無法列印日結單');
    return;
  }
  receiptPrinting.value = true;
  try {
    await sendPrintJob({
      role: 'receipt',
      html,
      jobName: `day-end-${receiptSummary.value?.business_date || dailyDate.value}`,
      widthMm: 80,
      openDrawer: false,
    });
    toast.success('已送交日結單列印');
  } catch (e) {
    toast.error(e.message || '日結單列印失敗');
  } finally {
    receiptPrinting.value = false;
  }
}

async function loadDaily() {
  try {
    daily.value = await api.get(`/reports/daily?date=${dailyDate.value}`);
  } catch (e) {
    toast.error(e.message);
  }
}

const PAYMENT_COLORS = {
  cash: '#f59e0b', alipay: '#10b981', octopus: '#f97316', fps: '#2563eb', card: '#2563eb',
  credit: '#8b5cf6', keepta: '#0ea5e9', foodpanda: '#ec4899',
};
const payName = (code) => {
  if (PAYMENT_META[code]?.label) return PAYMENT_META[code].label;
  const pm = catalog.payments?.find((p) => p.code === code);
  return pm?.name || code;
};

const paymentDonut = computed(() =>
  (daily.value?.by_payment || []).map((p) => ({
    label: payName(p.method),
    value: p.amount,
    color: PAYMENT_COLORS[p.method] || '#9ca3af',
  })),
);

function exportDailyCSV() {
  if (!daily.value) return;
  const d = daily.value;
  const rows = [
    ['日結單', d.date],
    [],
    ['總營業額', d.total_sales],
    ['訂單數', d.order_count],
    ['客單價', d.avg_order],
    ['折扣合計', d.discount_total],
    ['服務費合計', d.service_total],
    ['作廢訂單數', d.void_count],
    ['退款筆數', d.refund_count || 0],
    ['退款金額', d.refund_amount || 0],
    [],
    ['支付方式', '筆數', '金額'],
    ...d.by_payment.map((p) => [payName(p.method), p.cnt, p.amount]),
    [],
    ['時段', '筆數', '金額'],
    ...d.by_hour.map((h) => [`${h.hour}:00`, h.cnt, h.amount]),
    [],
    ['熱銷菜品', '銷量', '金額'],
    ...d.top_products.map((p) => [p.name, p.qty, p.amount]),
    [],
    ['分類營收', '銷量', '金額'],
    ...d.by_category.map((c) => [c.name, c.qty, c.amount]),
  ];
  downloadCSV(`日結單-${d.date}.csv`, rows);
  toast.success('CSV 已匯出');
}

async function exportDailyExcel() {
  if (!daily.value) return;
  const d = daily.value;
  await downloadExcel(`日結單-${d.date}.xlsx`, [
    { name: '總覽', rows: [['項目', '數值'], ['總營業額', d.total_sales], ['訂單數', d.order_count], ['客單價', d.avg_order], ['折扣合計', d.discount_total], ['服務費合計', d.service_total], ['作廢訂單數', d.void_count], ['退款筆數', d.refund_count || 0], ['退款金額', d.refund_amount || 0]] },
    { name: '支付方式', rows: [['方式', '筆數', '金額'], ...d.by_payment.map((p) => [payName(p.method), p.cnt, p.amount])] },
    { name: '時段分佈', rows: [['時段', '筆數', '金額'], ...d.by_hour.map((h) => [`${h.hour}:00`, h.cnt, h.amount])] },
    { name: '熱銷菜品', rows: [['菜品', '銷量', '金額'], ...d.top_products.map((p) => [p.name, p.qty, p.amount])] },
    { name: '分類營收', rows: [['分類', '銷量', '金額'], ...d.by_category.map((c) => [c.name, c.qty, c.amount])] },
  ]);
  toast.success('Excel 已匯出');
}

/* ---------------- 月報表 ---------------- */
const month = ref(thisMonth());
const monthly = ref(null);

async function loadMonthly() {
  try {
    monthly.value = await api.get(`/reports/monthly?month=${month.value}`);
  } catch (e) {
    toast.error(e.message);
  }
}

const dailySeries = computed(() => {
  const m = monthly.value?.month || '';
  const daysInMonth = new Date(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0).getDate();
  const map = new Map((monthly.value?.daily || []).map((d) => [d.date, d]));
  const out = [];
  for (let i = 1; i <= daysInMonth; i++) {
    const ds = `${m}-${String(i).padStart(2, '0')}`;
    const hit = map.get(ds);
    out.push({ label: String(i), value: hit ? hit.sales : 0, orders: hit ? hit.orders : 0 });
  }
  return out;
});

function exportMonthlyCSV() {
  if (!monthly.value) return;
  const m = monthly.value;
  const rows = [
    ['月報表', m.month],
    [],
    ['總營業額', m.total_sales],
    ['訂單數', m.order_count],
    [],
    ['日期', '訂單數', '營業額'],
    ...m.daily.map((d) => [d.date, d.orders, d.sales]),
    [],
    ['分類營收', '金額'],
    ...m.by_category.map((c) => [c.name, c.amount]),
    [],
    ['熱銷菜品', '銷量', '金額'],
    ...m.top_products.map((p) => [p.name, p.qty, p.amount]),
  ];
  downloadCSV(`月報表-${m.month}.csv`, rows);
  toast.success('CSV 已匯出');
}

/* ---------------- 菜品分析 ---------------- */
const range = ref({ from: `${thisMonth()}-01`, to: today() });
const productReport = ref(null);

async function loadProductReport() {
  try {
    productReport.value = await api.get(`/reports/products?from=${range.value.from}&to=${range.value.to}`);
  } catch (e) {
    toast.error(e.message);
  }
}

const GRADE_CLS = { A: 'bg-emerald-100 text-emerald-700', B: 'bg-amber-100 text-amber-700', C: 'bg-gray-100 text-gray-500' };

function exportProductCSV() {
  if (!productReport.value) return;
  const r = productReport.value;
  const rows = [
    ['菜品銷量排行', `${r.from} ~ ${r.to}`],
    [],
    ['排名', '菜品', '銷量', '營收', '營收佔比', '累計佔比', 'ABC'],
    ...r.products.map((p) => [p.rank, p.name, p.qty, p.revenue, fmtPct(p.revenue_pct), fmtPct(p.cum_pct), p.grade]),
  ];
  downloadCSV(`菜品分析-${r.from}~${r.to}.csv`, rows);
  toast.success('CSV 已匯出');
}

/* ---------------- 營業日 ---------------- */
const BD_PAGE_SIZE = 15;
const bdFrom = ref(`${thisMonth()}-01`);
const bdTo = ref(today());
const bdStatus = ref('');
const bdPage = ref(1);
const bdTotal = ref(0);
const bdRows = ref([]);
const bdLoading = ref(false);
const bdExporting = ref(false);

const bdTotalPages = computed(() => Math.max(1, Math.ceil(bdTotal.value / BD_PAGE_SIZE)));

function businessDayStatusLabel(status) {
  if (status === 'open') return '營業中';
  if (status === 'voided') return '已作廢開市';
  return '已日結';
}

function businessDaysQuery(extra = {}) {
  const qs = new URLSearchParams();
  if (bdFrom.value) qs.set('from', bdFrom.value);
  if (bdTo.value) qs.set('to', bdTo.value);
  if (bdStatus.value) qs.set('status', bdStatus.value);
  for (const [k, v] of Object.entries(extra)) {
    if (v != null && v !== '') qs.set(k, String(v));
  }
  return qs.toString();
}

async function loadBusinessDays(page = bdPage.value) {
  bdLoading.value = true;
  try {
    const data = await api.get(`/business-days?${businessDaysQuery({
      page,
      pageSize: BD_PAGE_SIZE,
    })}`);
    bdRows.value = data?.items || [];
    bdTotal.value = Number(data?.total) || 0;
    bdPage.value = Number(data?.page) || page;
    if (bdPage.value > bdTotalPages.value) {
      bdPage.value = bdTotalPages.value;
      if (page !== bdPage.value) await loadBusinessDays(bdPage.value);
    }
  } catch (e) {
    toast.error(e.message);
  } finally {
    bdLoading.value = false;
  }
}

function searchBusinessDays() {
  bdPage.value = 1;
  return loadBusinessDays(1);
}

async function fetchFilteredBusinessDaysAll() {
  const data = await api.get(`/business-days?${businessDaysQuery({
    page: 1,
    pageSize: 5000,
  })}`);
  return data?.items || [];
}

function businessDayExportRows(rows) {
  const header = [
    '#', '營業日', '收銀員', '開市現金', '實點現金', '開市時間', '日結時間',
    '營業額', '現金收款', '訂單數', '狀態',
  ];
  const body = (rows || []).map((s) => [
    s.id,
    s.business_date,
    s.cashier_name || '',
    Number(s.opening_cash) || 0,
    s.counted_cash != null ? Number(s.counted_cash) : '',
    s.start_time || '',
    s.end_time || '',
    Number(s.total_sales) || 0,
    Number(s.cash_amount) || 0,
    Number(s.order_count) || 0,
    businessDayStatusLabel(s.status),
  ]);
  return [header, ...body];
}

async function exportBusinessDaysCSV() {
  bdExporting.value = true;
  try {
    const rows = await fetchFilteredBusinessDaysAll();
    if (!rows.length) {
      toast.error('篩選結果無資料可匯出');
      return;
    }
    downloadCSV(`營業日紀錄-${today()}.csv`, businessDayExportRows(rows));
    toast.success(`CSV 已匯出（${rows.length} 筆）`);
  } catch (e) {
    toast.error(e.message);
  } finally {
    bdExporting.value = false;
  }
}

async function exportBusinessDaysExcel() {
  bdExporting.value = true;
  try {
    const rows = await fetchFilteredBusinessDaysAll();
    if (!rows.length) {
      toast.error('篩選結果無資料可匯出');
      return;
    }
    await downloadExcel(`營業日紀錄-${today()}.xlsx`, [
      { name: '營業日紀錄', rows: businessDayExportRows(rows) },
    ]);
    toast.success(`Excel 已匯出（${rows.length} 筆）`);
  } catch (e) {
    toast.error(e.message);
  } finally {
    bdExporting.value = false;
  }
}

onMounted(async () => {
  try {
    await catalog.loadAll();
  } catch { /* 忽略 */ }
  await Promise.all([loadDaily(), loadMonthly(), loadProductReport(), loadBusinessDays(1)]);
});

const tabs = [
  { key: 'daily', label: '日結單' },
  { key: 'monthly', label: '月報表' },
  { key: 'products', label: '菜品分析' },
  { key: 'businessDays', label: '營業日報表' },
];
</script>

<template>
  <div class="h-full overflow-y-auto p-5">
    <!-- 頁籤 -->
    <div class="flex gap-2 mb-5">
      <button
        v-for="t in tabs"
        :key="t.key"
        class="btn btn-sm"
        :class="tab === t.key ? 'bg-brand-500 text-white' : 'bg-white text-gray-600 border border-gray-200'"
        @click="tab = t.key"
      >
        {{ t.label }}
      </button>
    </div>

    <!-- ============ 日結單 ============ -->
    <template v-if="tab === 'daily'">
      <div class="flex items-center gap-3 mb-4">
        <input v-model="dailyDate" type="date" class="input !w-44" @change="loadDaily" />
        <button class="btn-ghost btn-sm" @click="loadDaily">查詢</button>
        <div class="flex-1" />
        <button class="btn-ghost btn-sm" :disabled="receiptLoading" @click="openDayEndReceiptPreview">
          {{ receiptLoading ? '載入中…' : '預覽日結單' }}
        </button>
        <button class="btn-ghost btn-sm" @click="exportDailyCSV">匯出 CSV</button>
        <button class="btn-primary btn-sm" @click="exportDailyExcel">匯出 Excel</button>
      </div>

      <div v-if="daily" class="space-y-4">
        <div class="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div class="card p-4">
            <div class="text-xs text-gray-400 font-bold">總營業額</div>
            <div class="text-2xl font-extrabold text-brand-600 mt-1">{{ fmtMoney(daily.total_sales, cur) }}</div>
          </div>
          <div class="card p-4">
            <div class="text-xs text-gray-400 font-bold">訂單數</div>
            <div class="text-2xl font-extrabold mt-1">{{ fmtNum(daily.order_count) }}</div>
          </div>
          <div class="card p-4">
            <div class="text-xs text-gray-400 font-bold">客單價</div>
            <div class="text-2xl font-extrabold mt-1">{{ fmtMoney(daily.avg_order, cur) }}</div>
          </div>
          <div class="card p-4">
            <div class="text-xs text-gray-400 font-bold">作廢 / 退款 / 折扣</div>
            <div class="text-2xl font-extrabold mt-1">{{ daily.void_count }} <span class="text-sm text-gray-400 font-normal">/ {{ daily.refund_count || 0 }} / {{ fmtMoney(daily.discount_total, cur) }}</span></div>
            <div v-if="daily.refund_amount" class="text-xs text-orange-500 font-bold mt-0.5">退款 {{ fmtMoney(daily.refund_amount, cur) }}</div>
          </div>
        </div>

        <div class="grid lg:grid-cols-2 gap-4">
          <div class="card p-5">
            <h3 class="font-extrabold mb-4">支付方式佔比</h3>
            <DonutChart :data="paymentDonut" :center-label="fmtMoney(daily.total_sales, cur)" />
          </div>
          <div class="card p-5">
            <h3 class="font-extrabold mb-4">時段營業額分佈</h3>
            <BarChart :data="daily.by_hour.map((h) => ({ label: `${h.hour}時`, value: h.amount }))" />
          </div>
        </div>

        <div class="grid lg:grid-cols-2 gap-4">
          <div class="card p-5">
            <h3 class="font-extrabold mb-4">熱銷菜品 TOP 10</h3>
            <BarChart :data="daily.top_products.map((p) => ({ label: p.name, value: p.qty }))" color="#10b981" :format="(v) => `${v}份`" />
          </div>
          <div class="card p-5">
            <h3 class="font-extrabold mb-4">分類營收</h3>
            <BarChart :data="daily.by_category.map((c) => ({ label: c.name, value: c.amount }))" color="#8b5cf6" :format="(v) => fmtMoney(v, cur)" />
          </div>
        </div>
      </div>
    </template>

    <!-- ============ 月報表 ============ -->
    <template v-if="tab === 'monthly'">
      <div class="flex items-center gap-3 mb-4">
        <input v-model="month" type="month" class="input !w-44" @change="loadMonthly" />
        <button class="btn-ghost btn-sm" @click="loadMonthly">查詢</button>
        <div class="flex-1" />
        <button class="btn-ghost btn-sm" @click="exportMonthlyCSV">匯出 CSV</button>
      </div>

      <div v-if="monthly" class="space-y-4">
        <div class="grid grid-cols-2 lg:grid-cols-3 gap-4">
          <div class="card p-4">
            <div class="text-xs text-gray-400 font-bold">本月營業額</div>
            <div class="text-2xl font-extrabold text-brand-600 mt-1">{{ fmtMoney(monthly.total_sales, cur) }}</div>
          </div>
          <div class="card p-4">
            <div class="text-xs text-gray-400 font-bold">訂單數</div>
            <div class="text-2xl font-extrabold mt-1">{{ fmtNum(monthly.order_count) }}</div>
          </div>
          <div class="card p-4">
            <div class="text-xs text-gray-400 font-bold">折扣合計</div>
            <div class="text-2xl font-extrabold mt-1">{{ fmtMoney(monthly.discount_total, cur) }}</div>
          </div>
        </div>

        <div class="card p-5">
          <h3 class="font-extrabold mb-4">每日營業額趨勢</h3>
          <LineChart :data="dailySeries" :height="220" />
        </div>

        <div class="grid lg:grid-cols-2 gap-4">
          <div class="card p-5">
            <h3 class="font-extrabold mb-4">分類營收佔比</h3>
            <DonutChart
              :data="monthly.by_category.map((c, i) => ({ label: c.name, value: c.amount, color: ['#f59e0b', '#10b981', '#3b82f6', '#8b5cf6', '#ef4444', '#06b6d4'][i % 6] }))"
              :center-label="fmtMoney(monthly.total_sales, cur)"
            />
          </div>
          <div class="card p-5">
            <h3 class="font-extrabold mb-4">本月熱銷菜品</h3>
            <table class="w-full text-sm [&_td]:align-middle [&_th]:align-middle">
              <thead>
                <tr class="text-left text-xs text-gray-400 border-b">
                  <th class="py-2">菜品</th><th class="py-2 text-right">銷量</th><th class="py-2 text-right">金額</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="p in monthly.top_products" :key="p.name" class="border-b border-gray-50">
                  <td class="py-2 font-bold">{{ p.name }}</td>
                  <td class="py-2 text-right">{{ p.qty }}</td>
                  <td class="py-2 text-right text-brand-600 font-bold">{{ fmtMoney(p.amount, cur) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </template>

    <!-- ============ 菜品分析 ============ -->
    <template v-if="tab === 'products'">
      <div class="flex items-center gap-3 mb-4 flex-wrap">
        <input v-model="range.from" type="date" class="input !w-44" />
        <span class="text-gray-400">至</span>
        <input v-model="range.to" type="date" class="input !w-44" />
        <button class="btn-ghost btn-sm" @click="loadProductReport">查詢</button>
        <div class="flex-1" />
        <button class="btn-ghost btn-sm" @click="exportProductCSV">匯出 CSV</button>
      </div>

      <div v-if="productReport" class="space-y-4">
        <div class="card p-4 flex items-center gap-6 flex-wrap">
          <div>
            <div class="text-xs text-gray-400 font-bold">區間總營收</div>
            <div class="text-xl font-extrabold text-brand-600">{{ fmtMoney(productReport.total_revenue, cur) }}</div>
          </div>
          <div class="text-xs text-gray-400 leading-relaxed">
            <b>ABC 分析：</b>A 類（累計營收 80% 以內，重點關注）· B 類（80%–95%）· C 類（95% 以後）
          </div>
        </div>

        <div class="grid lg:grid-cols-2 gap-4">
          <div class="card p-5">
            <h3 class="font-extrabold mb-4">營收 TOP 10</h3>
            <BarChart :data="productReport.products.slice(0, 10).map((p) => ({ label: p.name, value: p.revenue }))" :format="(v) => fmtMoney(v, cur)" />
          </div>
          <div class="card p-5">
            <h3 class="font-extrabold mb-4">銷量 TOP 10</h3>
            <BarChart :data="[...productReport.products].sort((a, b) => b.qty - a.qty).slice(0, 10).map((p) => ({ label: p.name, value: p.qty }))" color="#10b981" :format="(v) => `${v}份`" />
          </div>
        </div>

        <div class="card p-5 overflow-x-auto">
          <table class="w-full text-sm [&_td]:align-middle [&_th]:align-middle">
            <thead>
              <tr class="text-left text-xs text-gray-400 border-b">
                <th class="py-2">排名</th><th class="py-2">菜品</th><th class="py-2 text-right">銷量</th>
                <th class="py-2 text-right">營收</th><th class="py-2 text-right">營收佔比</th>
                <th class="py-2 text-right">累計佔比</th><th class="py-2 text-center">ABC</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="p in productReport.products" :key="p.rank" class="border-b border-gray-50">
                <td class="py-2 font-bold text-gray-400">{{ p.rank }}</td>
                <td class="py-2 font-bold">{{ p.name }}</td>
                <td class="py-2 text-right">{{ p.qty }}</td>
                <td class="py-2 text-right text-brand-600 font-bold">{{ fmtMoney(p.revenue, cur) }}</td>
                <td class="py-2 text-right text-gray-500">{{ fmtPct(p.revenue_pct) }}</td>
                <td class="py-2 text-right text-gray-500">{{ fmtPct(p.cum_pct) }}</td>
                <td class="py-2 text-center"><span class="chip" :class="GRADE_CLS[p.grade]">{{ p.grade }}</span></td>
              </tr>
              <tr v-if="!productReport.products.length">
                <td colspan="7" class="py-8 text-center text-gray-300">區間內尚無銷售記錄</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </template>

    <!-- ============ 營業日 ============ -->
    <template v-if="tab === 'businessDays'">
      <div class="flex items-center gap-3 mb-4 flex-wrap">
        <input v-model="bdFrom" type="date" class="input !w-40" />
        <span class="text-gray-400 text-sm">至</span>
        <input v-model="bdTo" type="date" class="input !w-40" />
        <select v-model="bdStatus" class="input !w-36">
          <option value="">全部狀態</option>
          <option value="open">營業中</option>
          <option value="closed">已日結</option>
          <option value="voided">已作廢開市</option>
        </select>
        <button class="btn-ghost btn-sm" :disabled="bdLoading" @click="searchBusinessDays">查詢</button>
        <div class="flex-1" />
        <button class="btn-ghost btn-sm" :disabled="bdExporting || bdLoading" @click="exportBusinessDaysCSV">
          {{ bdExporting ? '匯出中…' : '匯出 CSV' }}
        </button>
        <button class="btn-primary btn-sm" :disabled="bdExporting || bdLoading" @click="exportBusinessDaysExcel">
          {{ bdExporting ? '匯出中…' : '匯出 Excel' }}
        </button>
      </div>
      <div class="card p-5 overflow-x-auto">
        <div class="flex items-center gap-2 mb-3">
          <h3 class="font-extrabold">營業日紀錄</h3>
          <span class="text-xs text-gray-400">共 {{ bdTotal }} 筆</span>
        </div>
        <p class="text-xs text-gray-400 mb-3">開市與日結請於收銀台操作；此處供查閱歷史紀錄。開市／日結時間僅見於匯出檔。</p>
        <table class="w-full text-sm [&_td]:align-middle [&_th]:align-middle">
          <thead>
            <tr class="text-left text-xs text-gray-400 border-b">
              <th class="py-2">#</th>
              <th class="py-2">營業日</th>
              <th class="py-2">收銀員</th>
              <th class="py-2 text-right">開市現金</th>
              <th class="py-2 text-right">實點現金</th>
              <th class="py-2 text-right">營業額</th>
              <th class="py-2 text-right">現金收款</th>
              <th class="py-2 text-right">訂單數</th>
              <th class="py-2 text-center">狀態</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="s in bdRows" :key="s.id" class="border-b border-gray-50">
              <td class="py-2 font-bold">#{{ s.id }}</td>
              <td class="py-2 font-bold">{{ s.business_date }}</td>
              <td class="py-2">{{ s.cashier_name || '—' }}</td>
              <td class="py-2 text-right">{{ fmtMoney(s.opening_cash, cur) }}</td>
              <td class="py-2 text-right">{{ s.counted_cash != null ? fmtMoney(s.counted_cash, cur) : '—' }}</td>
              <td class="py-2 text-right font-bold text-brand-600">{{ fmtMoney(s.total_sales, cur) }}</td>
              <td class="py-2 text-right">{{ fmtMoney(s.cash_amount, cur) }}</td>
              <td class="py-2 text-right">{{ s.order_count }}</td>
              <td class="py-2 text-center">
                <span
                  class="chip"
                  :class="s.status === 'open'
                    ? 'bg-emerald-100 text-emerald-700'
                    : s.status === 'voided'
                      ? 'bg-red-100 text-red-700'
                      : 'bg-gray-100 text-gray-500'"
                >
                  {{ businessDayStatusLabel(s.status) }}
                </span>
              </td>
            </tr>
            <tr v-if="!bdRows.length">
              <td colspan="9" class="py-8 text-center text-gray-300">
                {{ bdLoading ? '載入中…' : '篩選結果無資料' }}
              </td>
            </tr>
          </tbody>
        </table>
        <div v-if="bdTotalPages > 1" class="mt-4 flex items-center justify-between gap-2">
          <button
            class="btn-ghost btn-sm"
            :disabled="bdLoading || bdPage <= 1"
            @click="loadBusinessDays(bdPage - 1)"
          >‹ 上一頁</button>
          <span class="text-xs text-gray-400 tabular-nums">{{ bdPage }} / {{ bdTotalPages }}</span>
          <button
            class="btn-ghost btn-sm"
            :disabled="bdLoading || bdPage >= bdTotalPages"
            @click="loadBusinessDays(bdPage + 1)"
          >下一頁 ›</button>
        </div>
      </div>
    </template>

    <Modal
      v-model="receiptPreviewOpen"
      title="日結單預覽"
      width="max-w-lg"
      panel-class="!max-h-[96vh]"
      body-class="!overflow-visible !p-4"
    >
      <div class="space-y-2">
        <div v-if="receiptDays.length > 1" class="flex items-center gap-2">
          <span class="text-xs text-gray-500 shrink-0">營業日紀錄</span>
          <select v-model.number="receiptDayId" class="input !py-1.5 text-sm">
            <option v-for="d in receiptDays" :key="d.id" :value="d.id">
              #{{ d.id }} · {{ d.cashier_name || '—' }} · {{ d.status === 'open' ? '營業中' : '已日結' }}
            </option>
          </select>
        </div>
        <div class="rounded-xl border border-gray-200 bg-gray-50 p-2 flex justify-center">
          <iframe
            v-if="receiptHtml"
            class="bg-white shadow-sm block max-w-full"
            title="日結單預覽"
            :srcdoc="receiptHtml"
            :style="{ width: '80mm', height: `${receiptFrameH || 160}px`, border: 0 }"
            @load="fitReceiptFrame"
          />
          <div v-else class="py-12 text-center text-gray-300 text-sm">尚無可預覽內容</div>
        </div>
      </div>
      <template #footer>
        <button class="btn-ghost" @click="receiptPreviewOpen = false">關閉</button>
        <button class="btn-primary" :disabled="receiptPrinting || !receiptHtml" @click="printDayEndReceiptFromReport">
          {{ receiptPrinting ? '列印中…' : '列印' }}
        </button>
      </template>
    </Modal>
  </div>
</template>
