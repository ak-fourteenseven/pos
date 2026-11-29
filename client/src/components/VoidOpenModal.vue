<script setup>
import { ref } from 'vue';
import Modal from '@shared/components/Modal.vue';
import { useBusinessDayStore } from '@shared/stores/businessDay';
import { useCatalogStore } from '@shared/stores/catalog';
import { useToastStore } from '@shared/stores/toast';
import { fmtMoney } from '@shared/utils/format';

const emit = defineEmits(['done']);

const businessDay = useBusinessDayStore();
const catalog = useCatalogStore();
const toast = useToastStore();

const visible = ref(false);
const summary = ref(null);
const submitting = ref(false);

async function open() {
  if (!businessDay.current) {
    toast.error('尚未開市，無法作廢開市');
    return;
  }
  try {
    summary.value = await businessDay.loadSummary();
    visible.value = true;
  } catch (e) {
    toast.error(e.message);
  }
}

async function confirmVoid() {
  if (!businessDay.current?.id) return;
  submitting.value = true;
  try {
    await businessDay.voidOpen(businessDay.current.id);
    visible.value = false;
    emit('done');
  } catch (e) {
    toast.error(e.message);
  } finally {
    submitting.value = false;
  }
}

defineExpose({ open });
</script>

<template>
  <Modal v-model="visible" title="作廢開市" width="max-w-sm">
    <p class="text-sm text-gray-600">
      將退款本日
      <b class="text-red-600">{{ summary?.order_count ?? 0 }}</b>
      筆已結帳訂單（營業額
      <b class="text-red-600">{{ fmtMoney(summary?.total_sales, catalog.currency) }}</b>），
      並清除未結帳桌台與草稿。營業日將結束，需重新開市才能收銀。已退款訂單不會因「撤銷日結」還原。
    </p>
    <template #footer>
      <button class="btn-ghost" :disabled="submitting" @click="visible = false">取消</button>
      <button class="btn-danger" :disabled="submitting" @click="confirmVoid">
        {{ submitting ? '處理中…' : '確認作廢開市' }}
      </button>
    </template>
  </Modal>
</template>
