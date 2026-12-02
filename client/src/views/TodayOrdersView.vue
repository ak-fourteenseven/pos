<script setup>
import { computed, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { api } from '@shared/api';
import { useAuthStore } from '@shared/stores/auth';
import { useCatalogStore } from '@shared/stores/catalog';
import { useBusinessDayStore } from '@shared/stores/businessDay';
import { useToastStore } from '@shared/stores/toast';
import { usePosStore } from '../stores/pos';
import Modal from '@shared/components/Modal.vue';
import { fmtMoney, fmtTime, PAYMENT_META, ORDER_STATUS, today, displayOrderNo } from '@shared/utils/format';
import { specNames } from '@shared/utils/pricing';

const router = useRouter();
const auth = useAuthStore();
const catalog = useCatalogStore();
const businessDay = useBusinessDayStore();
const toast = useToastStore();
const pos = usePosStore();

const loading = ref(false);
const todayOrders = ref([]);
const selectedId = ref(null);
const ordersDetail = ref(null);
const listPage = ref(0);
const itemPage = ref(0);

const refundModal = ref(false);
const refundTarget = ref(null);
const refundReason = ref('');

/** 左側列表約可放 9 列（1024×768） */
const LIST_PAGE_SIZE = 9;
/** 右側品項約可放 8 列 */
const ITEM_PAGE_SIZE = 8;

const listTotalPages = computed(() => Math.max(1, Math.ceil(todayOrders.value.length / LIST_PAGE_SIZE)));
const pagedOrders = computed(() => {
  const start = listPage.value * LIST_PAGE_SIZE;
  return todayOrders.value.slice(start, start + LIST_PAGE_SIZE);
});

const detailItems = computed(() => ordersDetail.value?.items || []);
const itemTotalPages = computed(() => Math.max(1, Math.ceil(detailItems.value.length / ITEM_PAGE_SIZE)));
const pagedItems = computed(() => {
  const start = itemPage.value * ITEM_PAGE_SIZE;
  return detailItems.value.slice(start, start + ITEM_PAGE_SIZE);
});

const selectedSummary = computed(() =>
  todayOrders.value.find((o) => Number(o.id) === Number(selectedId.value)) || null,
);

watch(listTotalPages, (n) => {
  if (listPage.value > n - 1) listPage.value = Math.max(0, n - 1);
});
watch(itemTotalPages, (n) => {
  if (itemPage.value > n - 1) itemPage.value = Math.max(0, n - 1);
});

async function reload() {
  loading.value = true;
  try {
    const bd = businessDay.current?.business_date || today();
    todayOrders.value = await api.get(`/orders?business_date=${bd}&limit=100`);
    if (selectedId.value) {
      const still = todayOrders.value.find((o) => Number(o.id) === Number(selectedId.value));
      if (!still) {
        selectedId.value = null;
        ordersDetail.value = null;
      } else {
        await loadDetail(still.id);
      }
    }
    if (!selectedId.value && todayOrders.value.length) {
      await selectOrder(todayOrders.value[0]);
    }
  } catch (e) {
    toast.error(e.message);
  } finally {
    loading.value = false;
  }
}

async function loadDetail(id) {
  try {
    ordersDetail.value = await api.get(`/orders/${id}`);
    itemPage.value = 0;
  } catch (e) {
    toast.error(e.message);
  }
}

async function selectOrder(o) {
  selectedId.value = o.id;
  await loadDetail(o.id);
}

async function continueOrder(o) {
  try {
    const full = await api.get(`/orders/${o.id}`);
    pos.bindOrder(full, o.table_number || '');
    router.push('/pos');
    toast.success(full.order_no ? `已載入訂單 ${displayOrderNo(full.order_no)}` : '已載入桌台點餐（尚未下單）');
  } catch (e) {
    toast.error(e.message);
  }
}

async function voidOrderRow(o) {
  const isDraft = !o.order_no;
  const msg = isDraft
    ? `訂單尚未下單${o.table_number ? `（桌台 ${o.table_number}）` : ''}，確定清台？購物車內容將清除。`
    : `確定作廢訂單 ${displayOrderNo(o.order_no)}？此操作無法復原。`;
  if (!confirm(msg)) return;
  try {
    const res = await api.post(`/orders/${o.id}/void`);
    if (pos.orderId && Number(pos.orderId) === Number(o.id)) pos.reset();
    await catalog.reloadTables();
    selectedId.value = null;
    ordersDetail.value = null;
    toast.success(res?.abandoned ? '已清台' : '訂單已作廢');
    await reload();
  } catch (e) {
    toast.error(e.message);
  }
}

function openRefund(o) {
  refundTarget.value = o;
  refundReason.value = '';
  refundModal.value = true;
}

async function confirmRefund() {
  if (!refundTarget.value) return;
  try {
    const res = await api.post(`/orders/${refundTarget.value.id}/refund`, { reason: refundReason.value });
    refundModal.value = false;
    toast.success(`已退款 ${fmtMoney(res.refunded_amount, catalog.currency)}`);
    await reload();
  } catch (e) {
    toast.error(e.message);
  }
}

function paymentMeta(m) {
  return PAYMENT_META[m] || { label: m, icon: '💰' };
}

function optionLines(item) {
  let o = item.options;
  if (!o) return [];
  if (typeof o === 'string') {
    try { o = JSON.parse(o); } catch { return []; }
  }
  const lines = [];
  if (o.noodle) lines.push(`麵: ${o.noodle.name}`);
  if (o.spiciness) lines.push(`辣度: ${o.spiciness.name}`);
  if (o.filling) lines.push(`餡料: ${o.filling.name}`);
  if (o.flavor) lines.push(`口味: ${o.flavor.name}`);
  if (o.specs && o.specs.length) lines.push(`規格: ${o.specs.map((t) => t.name).join('、')}`);
  if (o.toppings && o.toppings.length) lines.push(`加料: ${o.toppings.map((t) => t.name).join('、')}`);
  if (o.drink) {
    const t = o.drink.temperature === 'HOT' ? '熱' : '凍';
    const names = specNames(o.drink.preferences);
    const prefs = names.length ? `, ${names.join('、')}` : '';
    const price = Number(o.drink.final_price) === 0 ? '免費' : fmtMoney(o.drink.final_price, catalog.currency);
    lines.push(`飲品: ${o.drink.name}(${t}${prefs}) ${price}`);
  }
  return lines;
}

onMounted(reload);
</script>

<template>
  <div class="h-full overflow-hidden p-3 flex flex-col gap-2">
    <div class="flex items-center gap-2 shrink-0">
      <div class="chip bg-white border border-gray-200 text-gray-600 shadow-sm">
        共 {{ todayOrders.length }} 筆
      </div>
      <div class="flex-1" />
      <button class="btn-ghost btn-sm" :disabled="loading" @click="reload">重新載入</button>
    </div>

    <div class="flex-1 min-h-0 grid grid-cols-5 gap-3">
      <!-- 左側：訂單列表 -->
      <section class="col-span-2 bg-white rounded-xl border border-gray-200 flex flex-col min-h-0 overflow-hidden">
        <div class="px-3 py-2 border-b border-gray-100 text-xs font-extrabold text-gray-500 shrink-0">
          訂單列表
        </div>
        <div class="flex-1 min-h-0 flex flex-col">
          <button
            v-for="o in pagedOrders"
            :key="o.id"
            type="button"
            class="w-full flex items-center gap-2 px-3 py-2.5 text-left border-b border-gray-50 transition shrink-0"
            :class="Number(selectedId) === Number(o.id) ? 'bg-brand-50 ring-inset ring-2 ring-brand-300' : 'hover:bg-gray-50'"
            @click="selectOrder(o)"
          >
            <span class="chip shrink-0 !text-[10px] !px-1.5 !py-0.5" :class="ORDER_STATUS[o.status]?.cls">
              {{ ORDER_STATUS[o.status]?.label }}
            </span>
            <div class="min-w-0 flex-1">
              <div class="font-bold text-sm truncate">{{ o.order_no ? displayOrderNo(o.order_no) : '未下單' }}</div>
              <div class="text-[11px] text-gray-400 truncate">
                {{ fmtTime(o.created_at) }} · {{ o.table_number ? `桌台 ${o.table_number}` : '快餐' }}
              </div>
            </div>
            <span class="font-extrabold text-brand-600 text-sm shrink-0 tabular-nums">
              {{ fmtMoney(o.pay_amount || o.total_amount, catalog.currency) }}
            </span>
          </button>
          <div v-if="!todayOrders.length && !loading" class="flex-1 flex items-center justify-center text-gray-300 text-sm">
            今日尚無訂單
          </div>
          <div v-else-if="loading && !todayOrders.length" class="flex-1 flex items-center justify-center text-gray-300 text-sm">
            載入中…
          </div>
        </div>
        <div v-if="listTotalPages > 1" class="shrink-0 border-t border-gray-100 px-2 py-1.5 flex items-center justify-between gap-2">
          <button class="btn-ghost btn-xs" :disabled="listPage <= 0" @click="listPage -= 1">‹ 上一頁</button>
          <span class="text-xs text-gray-400 tabular-nums">{{ listPage + 1 }} / {{ listTotalPages }}</span>
          <button class="btn-ghost btn-xs" :disabled="listPage >= listTotalPages - 1" @click="listPage += 1">下一頁 ›</button>
        </div>
      </section>

      <!-- 右側：訂單明細 -->
      <section class="col-span-3 bg-white rounded-xl border border-gray-200 flex flex-col min-h-0 overflow-hidden">
        <template v-if="ordersDetail && selectedSummary">
          <div class="px-4 py-2.5 border-b border-gray-100 shrink-0 flex items-center gap-2 flex-wrap">
            <span class="chip" :class="ORDER_STATUS[selectedSummary.status]?.cls">
              {{ ORDER_STATUS[selectedSummary.status]?.label }}
            </span>
            <span class="font-extrabold">
              {{ ordersDetail.order_no ? displayOrderNo(ordersDetail.order_no) : '未下單' }}
            </span>
            <span class="text-xs text-gray-400">
              {{ fmtTime(ordersDetail.created_at) }}
              · {{ selectedSummary.table_number ? `桌台 ${selectedSummary.table_number}` : '快餐' }}
            </span>
          </div>

          <div class="flex-1 min-h-0 flex flex-col">
            <div class="flex-1 min-h-0 px-4 py-2 space-y-2">
              <div v-for="it in pagedItems" :key="it.id" class="text-sm">
                <div class="flex justify-between gap-2">
                  <span class="min-w-0">
                    {{ it.product_name }}
                    <span v-if="it.spec">[{{ it.spec }}]</span>
                    ×{{ it.quantity }}
                    <span v-if="it.remark" class="text-gray-400">（{{ it.remark }}）</span>
                  </span>
                  <span class="text-gray-500 shrink-0 tabular-nums">{{ fmtMoney(it.price * it.quantity, catalog.currency) }}</span>
                </div>
                <div v-for="(line, i) in optionLines(it)" :key="i" class="text-xs text-gray-400 pl-2">{{ line }}</div>
              </div>
              <div v-if="!detailItems.length" class="text-center text-gray-300 py-6 text-sm">無品項</div>
            </div>
            <div v-if="itemTotalPages > 1" class="shrink-0 px-3 py-1.5 flex items-center justify-between gap-2 border-t border-gray-50">
              <button class="btn-ghost btn-xs" :disabled="itemPage <= 0" @click="itemPage -= 1">‹ 上一頁</button>
              <span class="text-xs text-gray-400 tabular-nums">品項 {{ itemPage + 1 }} / {{ itemTotalPages }}</span>
              <button class="btn-ghost btn-xs" :disabled="itemPage >= itemTotalPages - 1" @click="itemPage += 1">下一頁 ›</button>
            </div>
          </div>

          <div class="shrink-0 border-t border-gray-100 px-4 py-3 space-y-2">
            <div class="flex justify-between text-sm">
              <span class="text-gray-500">支付：{{ paymentMeta(ordersDetail.payment_method).label || '—' }}</span>
              <span class="font-extrabold text-brand-600">
                合計 {{ fmtMoney(ordersDetail.pay_amount || ordersDetail.total_amount, catalog.currency) }}
              </span>
            </div>
            <div v-if="ordersDetail.refunded_at" class="text-xs text-orange-500 bg-orange-50 rounded-lg px-3 py-2">
              已退款 {{ fmtTime(ordersDetail.refunded_at) }}{{ ordersDetail.refund_reason ? ` · ${ordersDetail.refund_reason}` : '' }}
            </div>
            <div class="flex gap-2">
              <button
                v-if="selectedSummary.status === 'open' && selectedSummary.table_id"
                class="btn-primary btn-sm"
                @click="continueOrder(selectedSummary)"
              >繼續點餐</button>
              <button
                v-if="selectedSummary.status === 'open'"
                class="btn-ghost btn-sm !text-red-500"
                @click="voidOrderRow(selectedSummary)"
              >{{ selectedSummary.order_no ? '作廢' : '清台' }}</button>
              <button
                v-if="selectedSummary.status === 'completed' && auth.isManager"
                class="btn-ghost btn-sm !text-orange-500"
                @click="openRefund(selectedSummary)"
              >退款</button>
            </div>
          </div>
        </template>
        <div v-else class="flex-1 flex items-center justify-center text-gray-300 text-sm">
          選擇左側訂單以查看明細
        </div>
      </section>
    </div>

    <Modal v-model="refundModal" title="退款確認" width="max-w-sm">
      <div class="space-y-3">
        <p class="text-sm text-gray-600">
          確定對訂單 <b>{{ displayOrderNo(refundTarget?.order_no) }}</b> 進行退款？
          退款金額 <b class="text-orange-600">{{ fmtMoney(refundTarget?.pay_amount || 0, catalog.currency) }}</b>。
        </p>
        <div>
          <div class="label">退款原因（選填）</div>
          <input v-model="refundReason" class="input" placeholder="如：菜品品質問題、重複結帳…" />
        </div>
      </div>
      <template #footer>
        <button class="btn-ghost" @click="refundModal = false">取消</button>
        <button class="btn-danger" @click="confirmRefund">確認退款</button>
      </template>
    </Modal>
  </div>
</template>
