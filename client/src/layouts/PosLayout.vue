<script setup>
import { computed, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useAuthStore } from '@shared/stores/auth';
import { useCatalogStore } from '@shared/stores/catalog';
import { useBusinessDayStore } from '@shared/stores/businessDay';
import { useToastStore } from '@shared/stores/toast';

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const catalog = useCatalogStore();
const businessDay = useBusinessDayStore();
const toast = useToastStore();

const navFront = [
  { path: '/pos', title: '收銀台', icon: '🧾' },
  { path: '/tables', title: '桌台視圖', icon: '🪑' },
  { path: '/orders', title: '今日訂單', icon: '📋' },
];

onMounted(async () => {
  try {
    await catalog.loadAll();
  } catch (e) {
    toast.error(e.message);
  }
  try {
    await businessDay.loadCurrent();
    if (!businessDay.current) {
      toast.error('尚未開市，請先開啟營業日');
      router.replace('/');
    }
  } catch {
    router.replace('/');
  }
});

function logout() {
  auth.logout();
  router.push('/login');
}

const pageTitle = computed(() => route.meta.title || '');
</script>

<template>
  <div class="h-full flex bg-gray-100">
    <!-- 側邊欄：≤1280（含 4:3 POS）收成圖示欄，寬螢幕還原完整標籤 -->
    <aside class="w-[4.5rem] xl:w-60 shrink-0 bg-gray-900 text-gray-300 flex flex-col">
      <div class="px-2 py-4 xl:px-5 xl:py-5 border-b border-gray-800 text-center xl:text-left">
        <div class="ico-lg mx-auto xl:mx-0">🍽️</div>
        <div class="mt-1 font-extrabold text-white leading-tight hidden xl:block truncate" :title="catalog.storeName">{{ catalog.storeName }}</div>
        <div class="text-[11px] text-gray-500 hidden xl:block">前台收銀</div>
      </div>

      <nav class="flex-1 overflow-y-auto overflow-x-hidden py-3 xl:py-4">
        <div class="px-4 mb-1 text-[11px] font-bold text-gray-500 uppercase tracking-wider hidden xl:block">前台</div>
        <router-link
          v-for="n in navFront"
          :key="n.path"
          :to="n.path"
          :title="n.title"
          class="flex items-center justify-center xl:justify-start gap-3 mx-1.5 xl:mx-2 px-2 xl:px-3 py-2.5 rounded-lg text-sm font-bold transition"
          :class="route.path.startsWith(n.path) ? 'bg-brand-500 text-white' : 'hover:bg-gray-800'"
        >
          <span class="ico">{{ n.icon }}</span>
          <span class="hidden xl:inline">{{ n.title }}</span>
        </router-link>
      </nav>

      <div class="px-2 xl:px-5 py-3 border-t border-gray-800">
        <router-link
          to="/"
          title="返回首頁"
          class="flex items-center justify-center xl:justify-start gap-2 text-sm font-bold text-gray-400 hover:text-white transition"
        >
          <span class="hidden xl:inline">← 返回首頁</span>
          <span class="xl:hidden ico">🏠</span>
        </router-link>
      </div>
    </aside>

    <!-- 主區 -->
    <div class="flex-1 flex flex-col min-w-0 min-h-0">
      <header class="h-12 xl:h-14 bg-white border-b border-gray-200 flex items-center px-3 xl:px-5 gap-2 xl:gap-3 shrink-0">
        <h1 class="text-base xl:text-lg font-extrabold truncate">{{ pageTitle }}</h1>
        <div class="flex-1" />
        <div
          v-if="businessDay.current"
          class="chip bg-emerald-50 text-emerald-700 shrink-0"
          :title="`開市 ${businessDay.current.start_time}`"
        >
          營業日 {{ businessDay.current.business_date }}
        </div>
        <div class="chip bg-gray-100 text-gray-600 shrink-0 max-w-[9rem] xl:max-w-none truncate">
          {{ auth.user?.name }}<span class="hidden md:inline">（{{ auth.user?.role === 'manager' ? '店長' : '收銀員' }}）</span>
        </div>
        <button class="btn-ghost btn-sm shrink-0" @click="logout">登出</button>
      </header>

      <main class="flex-1 overflow-hidden min-h-0">
        <router-view />
      </main>
    </div>
  </div>
</template>
