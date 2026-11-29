<script setup>
import { onMounted, ref, watch } from 'vue';
import { api } from '@shared/api';
import { useCatalogStore } from '@shared/stores/catalog';
import { useToastStore } from '@shared/stores/toast';
import Modal from '@shared/components/Modal.vue';

const catalog = useCatalogStore();
const toast = useToastStore();
const saving = ref(null);
const creating = ref(false);
const modal = ref(false);
const form = ref({ name: '', code: '', is_enabled: 1, show: 1, fee_rate: 0 });
const codeTouched = ref(false);

onMounted(async () => {
  try {
    await catalog.loadAll();
  } catch (e) {
    toast.error(e.message);
  }
});

const METHOD_ICONS = {
  cash: { emoji: '💵' },
  alipay: { html: '<span class="inline-flex items-center justify-center w-8 h-8 rounded-lg text-white text-sm font-bold" style="background:#1677FF">支</span>' },
  octopus: { img: '/payment-icons/octopus.png?v=2' },
  fps: { img: '/payment-icons/fps.png?v=2' },
  card: { img: '/payment-icons/fps.png?v=2' },
  credit: { emoji: '📒' },
  keepta: { emoji: '🛵' },
  foodpanda: { emoji: '🐼' },
};

function suggestCode(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .replace(/^[^a-z]+/, '')
    .slice(0, 32);
}

function openCreate() {
  form.value = { name: '', code: '', is_enabled: 1, show: 1, fee_rate: 0 };
  codeTouched.value = false;
  modal.value = true;
}

watch(() => form.value.name, (name) => {
  if (!codeTouched.value) form.value.code = suggestCode(name);
});

async function save(pm) {
  saving.value = pm.id;
  try {
    await api.put(`/payment-methods/${pm.id}`, {
      name: pm.name,
      is_enabled: Number(pm.is_enabled),
      show: Number(pm.show),
      fee_rate: Number(pm.fee_rate) || 0,
    });
    toast.success(`${pm.name} 已儲存`);
  } catch (e) {
    toast.error(e.message);
  } finally {
    saving.value = null;
  }
}

async function create() {
  const f = form.value;
  if (!String(f.name || '').trim()) {
    toast.error('請輸入名稱');
    return;
  }
  if (!String(f.code || '').trim()) {
    toast.error('請輸入代碼');
    return;
  }
  creating.value = true;
  try {
    await api.post('/payment-methods', {
      name: String(f.name).trim(),
      code: String(f.code).trim().toLowerCase(),
      is_enabled: Number(f.is_enabled) ? 1 : 0,
      show: Number(f.show) ? 1 : 0,
      fee_rate: Number(f.fee_rate) || 0,
    });
    modal.value = false;
    await catalog.reloadPayments();
    toast.success('支付方式已新增');
  } catch (e) {
    toast.error(e.message);
  } finally {
    creating.value = false;
  }
}

async function toggle(pm) {
  pm.is_enabled = Number(pm.is_enabled) === 1 ? 0 : 1;
  await save(pm);
}

async function toggleShow(pm) {
  pm.show = Number(pm.show) === 1 ? 0 : 1;
  await save(pm);
}
</script>

<template>
  <div class="h-full overflow-y-auto p-5">
    <div class="flex items-center mb-4 gap-3">
      <p class="text-sm text-gray-500 flex-1">
        啟用控制可否結賬；顯示控制收銀台支付格。Keeta / Food Panda 為外賣桌區預設支付，可改選其他方式。
      </p>
      <button class="btn-primary shrink-0" @click="openCreate">＋ 新增支付方式</button>
    </div>

    <div class="grid sm:grid-cols-2 gap-4">
      <div v-for="pm in catalog.payments" :key="pm.id" class="card p-5">
        <div class="flex items-center gap-3">
          <img
            v-if="METHOD_ICONS[pm.code]?.img"
            :src="METHOD_ICONS[pm.code].img"
            :alt="pm.name"
            class="w-8 h-8 object-contain"
          />
          <span
            v-else
            class="text-3xl flex items-center"
            v-html="METHOD_ICONS[pm.code]?.html || METHOD_ICONS[pm.code]?.emoji || '💰'"
          />
          <div class="flex-1">
            <input v-model="pm.name" class="input !border-transparent !px-0 font-extrabold !text-lg hover:!border-gray-200 focus:!border-brand-400 focus:!px-3" />
            <div class="text-xs text-gray-400 mt-0.5">代碼：{{ pm.code }}</div>
          </div>
          <div class="flex flex-col items-end gap-1.5">
            <button
              class="chip cursor-pointer"
              :class="Number(pm.is_enabled) === 1 ? 'bg-emerald-100 text-emerald-700' : 'bg-gray-100 text-gray-400'"
              @click="toggle(pm)"
            >
              {{ Number(pm.is_enabled) === 1 ? '已啟用' : '已停用' }}
            </button>
            <button
              class="chip cursor-pointer"
              :class="Number(pm.show) === 1 ? 'bg-sky-100 text-sky-700' : 'bg-gray-100 text-gray-400'"
              @click="toggleShow(pm)"
            >
              {{ Number(pm.show) === 1 ? '顯示' : '隱藏' }}
            </button>
          </div>
        </div>
        <div class="flex items-end gap-3 mt-4">
          <div class="flex-1">
            <label class="label">手續費率（%）</label>
            <input v-model.number="pm.fee_rate" type="number" min="0" step="0.1" class="input" />
          </div>
          <button class="btn-primary" :disabled="saving === pm.id" @click="save(pm)">
            {{ saving === pm.id ? '儲存中…' : '儲存' }}
          </button>
        </div>
      </div>
    </div>

    <Modal v-model="modal" title="新增支付方式" width="max-w-sm">
      <div class="space-y-4">
        <div>
          <label class="label">名稱 *</label>
          <input v-model="form.name" class="input" placeholder="例如：Visa" />
        </div>
        <div>
          <label class="label">代碼 *</label>
          <input
            v-model="form.code"
            class="input font-mono"
            placeholder="例如：visa"
            @input="codeTouched = true"
          />
          <p class="text-xs text-gray-400 mt-1">小寫英數／底線，結賬紀錄用；建立後不可改</p>
        </div>
        <div class="flex gap-2">
          <button
            type="button"
            class="chip cursor-pointer"
            :class="Number(form.is_enabled) === 1 ? 'bg-emerald-100 text-emerald-700' : 'bg-gray-100 text-gray-400'"
            @click="form.is_enabled = Number(form.is_enabled) === 1 ? 0 : 1"
          >
            {{ Number(form.is_enabled) === 1 ? '已啟用' : '已停用' }}
          </button>
          <button
            type="button"
            class="chip cursor-pointer"
            :class="Number(form.show) === 1 ? 'bg-sky-100 text-sky-700' : 'bg-gray-100 text-gray-400'"
            @click="form.show = Number(form.show) === 1 ? 0 : 1"
          >
            {{ Number(form.show) === 1 ? '顯示' : '隱藏' }}
          </button>
        </div>
        <div>
          <label class="label">手續費率（%）</label>
          <input v-model.number="form.fee_rate" type="number" min="0" step="0.1" class="input" />
        </div>
      </div>
      <template #footer>
        <button class="btn-ghost" :disabled="creating" @click="modal = false">取消</button>
        <button class="btn-primary" :disabled="creating" @click="create">
          {{ creating ? '新增中…' : '新增' }}
        </button>
      </template>
    </Modal>
  </div>
</template>
