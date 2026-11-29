/** 飲品時段計價（與後端引擎規則一致） */

export function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 根據當前時間找出所屬時段 */
export function currentSlot(slots, now = new Date()) {
  const hm = `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
  return (slots || []).find((s) => hm >= s.start_time && hm < s.end_time) || null;
}

/** 時段規則說明文字 */
export function slotRuleText(slot) {
  if (!slot) return '非營業時段 · 飲品按原價';
  if (Number(slot.drink_all_free) === 1) return `${slot.name} · 飲品免費贈送`;
  const parts = [];
  if (Number(slot.drink_hot_free) === 1) parts.push('熱飲免費');
  if (Number(slot.drink_cold_extra) > 0) parts.push(`凍飲 +$${slot.drink_cold_extra}`);
  return `${slot.name} · ${parts.join(' · ') || '原價'}`;
}

/**
 * 計算飲品最終價格
 * @returns {{ price: number, label: string, free: boolean }}
 */
export function drinkPrice(base, temperature, slot) {
  const b = Number(base) || 0;
  if (!slot) return { price: b, label: '原價', free: false };
  if (Number(slot.drink_all_free) === 1) return { price: 0, label: '時段免費', free: true };
  if (temperature === 'HOT' && Number(slot.drink_hot_free) === 1) return { price: 0, label: '熱飲免費', free: true };
  // 凍飲加價 = 固定收取該金額（非原價 + 加價）
  if (temperature === 'COLD' && Number(slot.drink_cold_extra) > 0) {
    const extra = Number(slot.drink_cold_extra);
    return { price: extra, label: `凍飲 +$${extra}`, free: false };
  }
  return { price: b, label: '原價', free: false };
}

/** @deprecated 改由分類／菜品 resolved_specs 提供；保留作空清單後備 */
export const DRINK_PREFS = ['走甜', '少甜', '多甜', '走冰', '少冰', '多冰', '去冰', '加濃', '打包'];

/** 飲品冷熱選項組代碼（分類／菜品選項組；不進套餐向導步驟） */
export const TEMPERATURE_GROUP_CODE = 'temperature';

/** 將選項名稱對應為 HOT / COLD；無法辨識則回 null */
export function mapTemperatureName(name) {
  const n = String(name || '').trim();
  if (!n) return null;
  if (/^(🔥|熱|热|HOT|hot)/i.test(n) || /熱飲|热饮/.test(n)) return 'HOT';
  if (/^(🧊|凍|冻|冷|COLD|cold)/i.test(n) || /凍飲|冻饮|冷飲|冷饮/.test(n)) return 'COLD';
  return null;
}

function optionGroupsOf(productOrGroups) {
  if (Array.isArray(productOrGroups)) return productOrGroups;
  if (productOrGroups && Array.isArray(productOrGroups.resolved_option_groups)) {
    return productOrGroups.resolved_option_groups;
  }
  return [];
}

/**
 * 飲品允許的冷熱（來自 code=temperature 選項組）。
 * 無此選項組或無法辨識項目時，預設兩者皆可（向後相容）。
 * @returns {('HOT'|'COLD')[]}
 */
export function drinkTemperatures(productOrGroups) {
  const groups = optionGroupsOf(productOrGroups);
  const g = groups.find((x) => x && String(x.code) === TEMPERATURE_GROUP_CODE);
  if (!g) return ['HOT', 'COLD'];
  const allowed = [];
  for (const it of g.items || []) {
    const t = mapTemperatureName(it && it.name);
    if (t && !allowed.includes(t)) allowed.push(t);
  }
  return allowed.length ? allowed : ['HOT', 'COLD'];
}

/** 預設溫度：有熱選熱，否則取第一個允許值 */
export function defaultDrinkTemperature(productOrGroups) {
  const allowed = drinkTemperatures(productOrGroups);
  if (allowed.includes('HOT')) return 'HOT';
  return allowed[0] || 'HOT';
}

export function isDrinkTemperatureAllowed(productOrGroups, temperature) {
  return drinkTemperatures(productOrGroups).includes(temperature);
}

/** preferences / specs 條目正規化（相容舊字串陣列） */
export function normalizeSpecEntries(list) {
  if (!Array.isArray(list)) return [];
  return list.map((p) => {
    if (p && typeof p === 'object') {
      return { id: p.id, name: String(p.name || ''), price_diff: Number(p.price_diff) || 0 };
    }
    return { name: String(p), price_diff: 0 };
  }).filter((p) => p.name);
}

export function specNames(list) {
  return normalizeSpecEntries(list).map((p) => p.name);
}

export function specPriceSum(list) {
  return normalizeSpecEntries(list).reduce((s, p) => s + (p.price_diff || 0), 0);
}

/** 組合套餐選項的價格加總（不含基礎價與飲品） */
export function modifiersSum(options) {
  if (!options) return 0;
  let sum = 0;
  for (const key of ['noodle', 'spiciness', 'filling', 'flavor']) {
    if (options[key] && options[key].price_diff) sum += Number(options[key].price_diff) || 0;
  }
  for (const t of options.toppings || []) sum += Number(t.price_diff) || 0;
  sum += specPriceSum(options.specs);
  return sum;
}
