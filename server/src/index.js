/**
 * POS 本地服務端 REST API
 * 所有業務資料存放在本地 SQLite（server/data/pos.db），無雲端依賴。
 */
const path = require('node:path');
const fs = require('node:fs');
// 正式啟動也載入 server/.env（dev-entry 會先載一次；重複呼叫無害）
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const express = require('express');
const cors = require('cors');
const { getDb, reopenDb, DB_PATH, DATA_DIR, hashPassword, verifyPassword } = require('./db');
const {
  listPrinters, printJob, getPrintStatus, getConfiguredPrinters, buildTestReceiptHtml,
} = require('./print');

const app = express();
const PORT = Number(process.env.PORT || 3001);

app.use(cors());
app.use(express.json({ limit: '10mb' }));

const ok = (res, data) => res.json({ code: 0, data });
const fail = (res, message, status = 400) => res.status(status).json({ code: status, message });

/* ---------- 身份（本地單店應用，登入後透過頭部傳遞身份；敏感操作以 role 控制） ---------- */
app.use((req, _res, next) => {
  req.user = { id: Number(req.headers['x-user-id']) || null, role: req.headers['x-role'] || null };
  next();
});
function managerOnly(req, res, next) {
  if (req.user.role !== 'manager') return fail(res, '此操作需要店長權限', 403);
  next();
}

/* ---------- 工具 ---------- */
function getSettings(db) {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const settings = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  // env 印表機名稱固定覆寫（後台顯示／前端列印判斷）
  const configured = getConfiguredPrinters();
  if (configured.fromEnv) {
    settings.printer_open_drawer = configured.open_drawer;
    settings.printer_print_only = configured.print_only;
    settings.printer_receipt = configured.receipt;
    settings.printer_kitchen = configured.kitchen;
    settings.printer_bar = configured.bar;
    settings.printers_from_env = '1';
  }
  return settings;
}
function genOrderNo(db) {
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  // 取當日最大序號（舊單 POSYYYYMMDD-NNNN 與新單 YYYYMMDD-NNNN 一併計算，避免重複）
  const rows = db.prepare(
    'SELECT order_no FROM orders WHERE order_no LIKE ? OR order_no LIKE ?',
  ).all(`POS${ymd}-%`, `${ymd}-%`);
  let seq = 0;
  for (const row of rows) {
    const m = String(row.order_no).match(/-(\d+)$/);
    if (m) seq = Math.max(seq, Number(m[1]));
  }
  return `${ymd}-${String(seq + 1).padStart(4, '0')}`;
}
function recomputeOrderTotal(db, orderId) {
  const row = db.prepare('SELECT COALESCE(SUM(price * quantity), 0) AS s FROM order_items WHERE order_id = ?').get(orderId);
  db.prepare('UPDATE orders SET total_amount = ? WHERE id = ?').run(row.s, orderId);
}
function orderWithItems(db, id) {
  const order = db.prepare('SELECT o.*, t.table_number FROM orders o LEFT JOIN tables t ON t.id = o.table_id WHERE o.id = ?').get(id);
  if (!order) return null;
  order.items = db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id').all(id);
  return order;
}
/** 本地時間 'YYYY-MM-DD HH:MM:SS'（與 SQLite datetime('now','localtime') 同格式） */
function nowStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
/** 組出廚房單（後廚 + 水吧分區）；appended=true 表示為加菜後的追加單 */
function buildKitchenTicket(order, items) {
  const food = [];
  const bar = [];
  const drinkLine = (it, d) => {
    const t = d.temperature === 'HOT' ? '熱' : '凍';
    const names = prefsNames(d.preferences);
    const prefs = names.length ? `, ${names.join(', ')}` : '';
    bar.push(`${it.quantity}x ${d.name} (${t}${prefs})`);
  };
  for (const it of items) {
    let o = null;
    try {
      o = it.options ? (typeof it.options === 'string' ? JSON.parse(it.options) : it.options) : null;
    } catch { o = null; }
    if (o && o.drink && Number(o.drink.product_id) === Number(it.product_id) && !o.base) {
      drinkLine(it, o.drink); // 獨立飲品
    } else if (o && o.base) {
      food.push(`${it.quantity}x ${o.base}`);
      if (o.noodle) food.push(`     麵: ${o.noodle.name}`);
      if (o.spiciness) food.push(`     辣度: ${o.spiciness.name}`);
      if (o.filling) food.push(`     餡料: ${o.filling.name}`);
      if (o.flavor) food.push(`     口味: ${o.flavor.name}`);
      if (o.specs && o.specs.length) food.push(`     規格: ${o.specs.map((x) => x.name).join(', ')}`);
      if (o.toppings && o.toppings.length) food.push(`     加料: ${o.toppings.map((x) => x.name).join(', ')}`);
      if (o.drink) drinkLine(it, o.drink); // 套餐內飲品同步給水吧
    } else {
      food.push(`${it.quantity}x ${it.product_name}${it.spec ? ` [${it.spec}]` : ''}${it.remark ? ` (${it.remark})` : ''}`);
    }
  }
  return {
    order_no: order.order_no,
    table_number: order.table_number || null,
    appended: !!order.ordered_at,
    created_at: nowStr(),
    food,
    bar,
  };
}
function freeTable(db, tableId, status = 'available') {
  db.prepare('UPDATE tables SET status = ?, current_order_id = NULL WHERE id = ?').run(status, tableId);
}

/** 開市／日結：所有桌台恢復空閒；未結帳訂單清台（無單號刪除）或作廢（已發號） */
function resetFloorForNewDay(db) {
  const leftover = db.prepare(
    "SELECT * FROM orders WHERE status IN ('open', 'ordered', 'held')",
  ).all();
  const delItems = db.prepare('DELETE FROM order_items WHERE order_id = ?');
  const delOrder = db.prepare('DELETE FROM orders WHERE id = ?');
  const voidOrder = db.prepare("UPDATE orders SET status = 'voided' WHERE id = ?");
  let deleted_drafts = 0;
  let voided_unpaid = 0;
  for (const order of leftover) {
    if (!order.order_no) {
      delItems.run(order.id);
      delOrder.run(order.id);
      deleted_drafts += 1;
    } else {
      voidOrder.run(order.id);
      voided_unpaid += 1;
    }
  }
  db.prepare("UPDATE tables SET status = 'available', current_order_id = NULL").run();
  return { deleted_drafts, voided_unpaid };
}
/** 清理臨時檔案：刪除失敗不影響業務回應 */
function safeUnlink(file) {
  try { fs.unlinkSync(file); } catch { /* ignore */ }
}

/* ---------------- 飲品時段計價引擎 ---------------- */
/** 根據當前時間找出所屬時段 */
function currentTimeSlot(db, now = new Date()) {
  const hm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const slots = db.prepare('SELECT * FROM time_slots').all();
  return slots.find((s) => hm >= s.start_time && hm < s.end_time) || null;
}
/**
 * 計算飲品最終價格
 * - 下午茶時段：冷熱全免
 * - 午/晚市：熱飲免費；凍飲固定收 drink_cold_extra（非原價加價）
 */
function computeDrinkPrice(db, basePrice, temperature, now = new Date()) {
  const base = Number(basePrice) || 0;
  const slot = currentTimeSlot(db, now);
  if (!slot) return { price: base, period: null, periodCode: null, saved: 0 };
  const code = slot.code;
  if (Number(slot.drink_all_free) === 1) return { price: 0, period: slot.name, periodCode: code, saved: base };
  if (temperature === 'HOT' && Number(slot.drink_hot_free) === 1) return { price: 0, period: slot.name, periodCode: code, saved: base };
  // 凍飲加價 = 固定收取該金額（非原價 + 加價）
  if (temperature === 'COLD' && Number(slot.drink_cold_extra) > 0) {
    const extra = Number(slot.drink_cold_extra);
    return { price: extra, period: slot.name, periodCode: code, saved: base - extra };
  }
  return { price: base, period: slot.name, periodCode: code, saved: 0 };
}
/** 規格列表：分類預設 or 菜品覆寫 */
function listCategorySpecs(db, categoryId) {
  if (!categoryId) return [];
  return db.prepare(
    'SELECT id, category_id, name, price_diff, sort_order FROM category_specs WHERE category_id = ? ORDER BY sort_order, id',
  ).all(categoryId);
}
function listProductSpecs(db, productId) {
  if (!productId) return [];
  return db.prepare(
    'SELECT id, product_id, name, price_diff, sort_order FROM product_specs WHERE product_id = ? ORDER BY sort_order, id',
  ).all(productId);
}
/** 解析菜品生效規格（覆寫優先） */
function resolveProductSpecs(db, product) {
  if (!product) return [];
  if (Number(product.use_custom_specs) === 1) return listProductSpecs(db, product.id);
  return listCategorySpecs(db, product.category_id);
}
function attachProductSpecFields(db, product) {
  const category_specs = listCategorySpecs(db, product.category_id);
  const product_specs = listProductSpecs(db, product.id);
  const use_custom_specs = Number(product.use_custom_specs) === 1 ? 1 : 0;
  const resolved_specs = use_custom_specs ? product_specs : category_specs;
  return { ...product, use_custom_specs, category_specs, product_specs, resolved_specs };
}

/** 分類／菜品選項組（含 items） */
function listCategoryOptionGroups(db, categoryId) {
  if (!categoryId) return [];
  const groups = db.prepare(
    'SELECT id, category_id, code, name, is_multi, required, sort_order FROM category_option_groups WHERE category_id = ? ORDER BY sort_order, id',
  ).all(categoryId);
  const itemsStmt = db.prepare(
    'SELECT id, group_id, name, price_diff, is_default, sort_order FROM category_option_items WHERE group_id = ? ORDER BY sort_order, id',
  );
  return groups.map((g) => ({ ...g, items: itemsStmt.all(g.id) }));
}
function listProductOptionGroups(db, productId) {
  if (!productId) return [];
  const groups = db.prepare(
    'SELECT id, product_id, code, name, is_multi, required, sort_order FROM product_option_groups WHERE product_id = ? ORDER BY sort_order, id',
  ).all(productId);
  const itemsStmt = db.prepare(
    'SELECT id, group_id, name, price_diff, is_default, sort_order FROM product_option_items WHERE group_id = ? ORDER BY sort_order, id',
  );
  return groups.map((g) => ({ ...g, items: itemsStmt.all(g.id) }));
}
function resolveProductOptionGroups(db, product) {
  if (!product) return [];
  let groups = Number(product.use_custom_options) === 1
    ? listProductOptionGroups(db, product.id)
    : listCategoryOptionGroups(db, product.category_id);
  const skip = product.skip_group ? String(product.skip_group) : '';
  if (skip) groups = groups.filter((g) => g.code !== skip);
  return groups;
}
function categoryHasOptionGroups(db, categoryId) {
  if (!categoryId) return false;
  const row = db.prepare('SELECT COUNT(*) AS n FROM category_option_groups WHERE category_id = ?').get(categoryId);
  return Number(row?.n) > 0;
}
/** 飲品冷熱選項組：僅供 DrinkModal／跟餐 dock 過濾，不進入套餐向導步驟 */
const TEMPERATURE_GROUP_CODE = 'temperature';

function mapTemperatureName(name) {
  const n = String(name || '').trim();
  if (!n) return null;
  if (/^(🔥|熱|热|HOT|hot)/i.test(n) || /熱飲|热饮/.test(n)) return 'HOT';
  if (/^(🧊|凍|冻|冷|COLD|cold)/i.test(n) || /凍飲|冻饮|冷飲|冷饮/.test(n)) return 'COLD';
  return null;
}

/** @returns {('HOT'|'COLD')[]} */
function drinkTemperaturesFromGroups(groups) {
  const g = (groups || []).find((x) => x && String(x.code) === TEMPERATURE_GROUP_CODE);
  if (!g) return ['HOT', 'COLD'];
  const allowed = [];
  for (const it of g.items || []) {
    const t = mapTemperatureName(it && it.name);
    if (t && !allowed.includes(t)) allowed.push(t);
  }
  return allowed.length ? allowed : ['HOT', 'COLD'];
}

function normalizeDrinkTemperature(groups, temperature) {
  const allowed = drinkTemperaturesFromGroups(groups);
  if (allowed.includes(temperature)) return temperature;
  return allowed.includes('HOT') ? 'HOT' : (allowed[0] || 'HOT');
}

function buildStepsFromOptionGroups(groups, includeDrink) {
  // temperature 為飲品冷熱設定，不進向導步驟
  const steps = (groups || [])
    .filter((g) => String(g.code) !== TEMPERATURE_GROUP_CODE)
    .map((g, i) => ({
      ...g,
      step: i + 1,
      required: Number(g.required) ? 1 : 0,
      is_multi: Number(g.is_multi) ? 1 : 0,
    }));
  if (includeDrink) {
    steps.push({
      id: 0,
      code: 'drink',
      name: '選擇飲品（跟餐）',
      is_multi: 0,
      required: 0,
      items: [],
      step: steps.length + 1,
    });
  }
  return steps;
}
function copyCategoryOptionsToProduct(db, product) {
  db.prepare(
    'DELETE FROM product_option_items WHERE group_id IN (SELECT id FROM product_option_groups WHERE product_id = ?)',
  ).run(product.id);
  db.prepare('DELETE FROM product_option_groups WHERE product_id = ?').run(product.id);
  const groups = listCategoryOptionGroups(db, product.category_id);
  const insG = db.prepare(
    'INSERT INTO product_option_groups (product_id, code, name, is_multi, required, sort_order) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insI = db.prepare(
    'INSERT INTO product_option_items (group_id, name, price_diff, is_default, sort_order) VALUES (?, ?, ?, ?, ?)',
  );
  for (const g of groups) {
    const gid = Number(insG.run(
      product.id, g.code, g.name, Number(g.is_multi) || 0, Number(g.required) ? 1 : 0, Number(g.sort_order) || 0,
    ).lastInsertRowid);
    for (const it of g.items || []) {
      insI.run(gid, it.name, Number(it.price_diff) || 0, Number(it.is_default) ? 1 : 0, Number(it.sort_order) || 0);
    }
  }
  db.prepare('UPDATE products SET use_custom_options = 1 WHERE id = ?').run(product.id);
}

/** Draft-then-commit: replace nested trees (delete-all + reinsert; client ids ignored) */
function normalizeSpecRows(specs) {
  if (!Array.isArray(specs)) return null;
  const rows = [];
  for (const s of specs) {
    const name = String(s?.name || '').trim();
    if (!name) throw new Error('規格名稱不可空白');
    rows.push({ name, price_diff: Number(s?.price_diff) || 0 });
  }
  return rows;
}
function normalizeOptionGroupRows(groups) {
  if (!Array.isArray(groups)) return null;
  const rows = [];
  for (const g of groups) {
    const code = String(g?.code || '').trim();
    const name = String(g?.name || '').trim();
    if (!code || !name) throw new Error('選項組代碼與名稱不可空白');
    const items = [];
    for (const it of g?.items || []) {
      const itemName = String(it?.name || '').trim();
      if (!itemName) throw new Error('選項名稱不可空白');
      items.push({
        name: itemName,
        price_diff: Number(it?.price_diff) || 0,
        is_default: it?.is_default ? 1 : 0,
      });
    }
    rows.push({
      code,
      name,
      is_multi: g?.is_multi ? 1 : 0,
      required: g?.required ? 1 : 0,
      items,
    });
  }
  return rows;
}
function replaceCategorySpecs(db, categoryId, specs) {
  const rows = normalizeSpecRows(specs);
  if (!rows) return;
  db.prepare('DELETE FROM category_specs WHERE category_id = ?').run(categoryId);
  const ins = db.prepare(
    'INSERT INTO category_specs (category_id, name, price_diff, sort_order) VALUES (?, ?, ?, ?)',
  );
  rows.forEach((s, i) => ins.run(categoryId, s.name, s.price_diff, i));
}
function replaceCategoryOptionGroups(db, categoryId, groups) {
  const rows = normalizeOptionGroupRows(groups);
  if (!rows) return;
  db.prepare(
    'DELETE FROM category_option_items WHERE group_id IN (SELECT id FROM category_option_groups WHERE category_id = ?)',
  ).run(categoryId);
  db.prepare('DELETE FROM category_option_groups WHERE category_id = ?').run(categoryId);
  const insG = db.prepare(
    'INSERT INTO category_option_groups (category_id, code, name, is_multi, required, sort_order) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insI = db.prepare(
    'INSERT INTO category_option_items (group_id, name, price_diff, is_default, sort_order) VALUES (?, ?, ?, ?, ?)',
  );
  rows.forEach((g, gi) => {
    const gid = Number(insG.run(categoryId, g.code, g.name, g.is_multi, g.required, gi).lastInsertRowid);
    g.items.forEach((it, ii) => insI.run(gid, it.name, it.price_diff, it.is_default, ii));
  });
}
function replaceProductSpecs(db, productId, specs) {
  const rows = normalizeSpecRows(specs);
  if (!rows) return;
  db.prepare('DELETE FROM product_specs WHERE product_id = ?').run(productId);
  const ins = db.prepare(
    'INSERT INTO product_specs (product_id, name, price_diff, sort_order) VALUES (?, ?, ?, ?)',
  );
  rows.forEach((s, i) => ins.run(productId, s.name, s.price_diff, i));
}
function replaceProductOptionGroups(db, productId, groups) {
  const rows = normalizeOptionGroupRows(groups);
  if (!rows) return;
  db.prepare(
    'DELETE FROM product_option_items WHERE group_id IN (SELECT id FROM product_option_groups WHERE product_id = ?)',
  ).run(productId);
  db.prepare('DELETE FROM product_option_groups WHERE product_id = ?').run(productId);
  const insG = db.prepare(
    'INSERT INTO product_option_groups (product_id, code, name, is_multi, required, sort_order) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insI = db.prepare(
    'INSERT INTO product_option_items (group_id, name, price_diff, is_default, sort_order) VALUES (?, ?, ?, ?, ?)',
  );
  rows.forEach((g, gi) => {
    const gid = Number(insG.run(productId, g.code, g.name, g.is_multi, g.required, gi).lastInsertRowid);
    g.items.forEach((it, ii) => insI.run(gid, it.name, it.price_diff, it.is_default, ii));
  });
}

/** node:sqlite has no better-sqlite3-style db.transaction(); use BEGIN/COMMIT/ROLLBACK */
function runInTransaction(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
}
function attachProductOptionFields(db, product) {
  const category_option_groups = listCategoryOptionGroups(db, product.category_id);
  const product_option_groups = listProductOptionGroups(db, product.id);
  const use_custom_options = Number(product.use_custom_options) === 1 ? 1 : 0;
  const resolved_option_groups = resolveProductOptionGroups(db, product);
  return {
    ...product,
    use_custom_options,
    category_option_groups,
    product_option_groups,
    resolved_option_groups,
  };
}
function attachProductFields(db, product) {
  return attachProductOptionFields(db, attachProductSpecFields(db, product));
}
/** preferences 可能是字串或 {name, price_diff} */
function prefEntries(preferences) {
  if (!Array.isArray(preferences)) return [];
  return preferences.map((p) => {
    if (p && typeof p === 'object') {
      return { name: String(p.name || ''), price_diff: Number(p.price_diff) || 0 };
    }
    return { name: String(p), price_diff: 0 };
  }).filter((p) => p.name);
}
function prefsSum(preferences) {
  return prefEntries(preferences).reduce((s, p) => s + (p.price_diff || 0), 0);
}
function prefsNames(preferences) {
  return prefEntries(preferences).map((p) => p.name);
}

/** 依套餐選項計算單品總價（後端覆核，防止前端被改價） */
function computeComboUnitPrice(db, product, it) {
  const rawOptions = it.options || null;
  const options = rawOptions ? (typeof rawOptions === 'string' ? JSON.parse(rawOptions) : rawOptions) : null;
  // 獨立飲品：品項本身即飲品時，單價 = 飲品時段價（不重複計基礎價）
  const isSelfDrink = Number(product.is_drink) === 1 && options && options.drink
    && Number(options.drink.product_id) === Number(product.id);
  let unit = isSelfDrink ? 0 : Number(product.price) || 0;
  if (!options) return { unit: unit + Number(it.spec_diff || 0), options: null };
  for (const key of ['noodle', 'spiciness', 'filling', 'flavor']) {
    if (options[key] && options[key].price_diff) unit += Number(options[key].price_diff) || 0;
  }
  for (const t of options.toppings || []) unit += Number(t.price_diff) || 0;
  for (const s of options.specs || []) unit += Number(s.price_diff) || 0;
  if (options.drink && options.drink.product_id) {
    const dp = db.prepare('SELECT * FROM products WHERE id = ?').get(options.drink.product_id);
    if (dp) {
      const drinkGroups = resolveProductOptionGroups(db, dp);
      const temperature = normalizeDrinkTemperature(drinkGroups, options.drink.temperature || 'HOT');
      const calc = computeDrinkPrice(db, Number(dp.price), temperature);
      const prefs = prefEntries(options.drink.preferences);
      // 時段免費（final 0）不加口味加價；否則加上 preferences 的 price_diff
      const priced = calc.price === 0 ? 0 : calc.price + prefsSum(prefs);
      options.drink = {
        ...options.drink,
        temperature,
        product_id: dp.id,
        name: dp.name,
        base_price: Number(dp.price),
        preferences: prefs,
        final_price: priced,
        period: calc.period,
      };
      unit += priced;
    }
  }
  return { unit, options };
}

/* ================= 登入 / 員工 ================= */
app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return fail(res, '請輸入帳號密碼');
  const db = getDb();
  const staff = db.prepare('SELECT * FROM staff WHERE username = ?').get(username);
  if (!staff || !staff.is_active) return fail(res, '帳號不存在或已停用', 401);
  if (!verifyPassword(password, staff.password)) return fail(res, '密碼錯誤', 401);
  ok(res, { id: staff.id, username: staff.username, name: staff.name, role: staff.role });
});

app.get('/api/staff', managerOnly, (req, res) => {
  const db = getDb();
  ok(res, db.prepare('SELECT id, username, name, role, is_active, created_at FROM staff ORDER BY id').all());
});
app.post('/api/staff', managerOnly, (req, res) => {
  const { username, password, name, role } = req.body || {};
  if (!username || !password || !name) return fail(res, '請填寫完整資料');
  if (!['manager', 'cashier'].includes(role)) return fail(res, '角色不合法');
  const db = getDb();
  const exists = db.prepare('SELECT id FROM staff WHERE username = ?').get(username);
  if (exists) return fail(res, '帳號已存在');
  const r = db.prepare('INSERT INTO staff (username, password, name, role) VALUES (?, ?, ?, ?)')
    .run(username, hashPassword(password), name, role);
  ok(res, { id: Number(r.lastInsertRowid) });
});
app.put('/api/staff/:id', managerOnly, (req, res) => {
  const db = getDb();
  const staff = db.prepare('SELECT * FROM staff WHERE id = ?').get(req.params.id);
  if (!staff) return fail(res, '員工不存在', 404);
  const { name, role, is_active, password } = req.body || {};
  db.prepare('UPDATE staff SET name = ?, role = ?, is_active = ? WHERE id = ?')
    .run(name ?? staff.name, role ?? staff.role, is_active ?? staff.is_active, staff.id);
  if (password) db.prepare('UPDATE staff SET password = ? WHERE id = ?').run(hashPassword(password), staff.id);
  ok(res, { updated: true });
});
app.delete('/api/staff/:id', managerOnly, (req, res) => {
  const db = getDb();
  if (Number(req.params.id) === req.user.id) return fail(res, '不能刪除目前登入的帳號');
  db.prepare('DELETE FROM staff WHERE id = ?').run(req.params.id);
  ok(res, { deleted: true });
});

/* ================= 分類 / 菜品 ================= */
app.get('/api/categories', (req, res) => {
  const db = getDb();
  const rows = db.prepare(`
    SELECT c.*, (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id AND p.is_available = 1) AS product_count
    FROM categories c WHERE c.is_deleted = 0 ORDER BY c.sort_order, c.id`).all();
  ok(res, rows.map((c) => ({
    ...c,
    include_drink_step: Number(c.include_drink_step) === 1 ? 1 : 0,
    specs: listCategorySpecs(db, c.id),
    option_groups: listCategoryOptionGroups(db, c.id),
  })));
});
app.post('/api/categories', managerOnly, (req, res) => {
  const { name, sort_order = 0, include_drink_step = 0, specs, option_groups } = req.body || {};
  if (!name) return fail(res, '請輸入分類名稱');
  const db = getDb();
  try {
    const id = runInTransaction(db, () => {
      const r = db.prepare('INSERT INTO categories (name, sort_order, include_drink_step) VALUES (?, ?, ?)')
        .run(name, sort_order, include_drink_step ? 1 : 0);
      const newId = Number(r.lastInsertRowid);
      replaceCategorySpecs(db, newId, specs);
      replaceCategoryOptionGroups(db, newId, option_groups);
      return newId;
    });
    ok(res, { id });
  } catch (e) {
    fail(res, e.message || '儲存失敗');
  }
});
app.put('/api/categories/:id', managerOnly, (req, res) => {
  const db = getDb();
  const cat = db.prepare('SELECT * FROM categories WHERE id = ?').get(req.params.id);
  if (!cat) return fail(res, '分類不存在', 404);
  const { name, sort_order, include_drink_step, specs, option_groups } = req.body || {};
  try {
    runInTransaction(db, () => {
      db.prepare('UPDATE categories SET name = ?, sort_order = ?, include_drink_step = ? WHERE id = ?')
        .run(
          name ?? cat.name,
          sort_order ?? cat.sort_order,
          include_drink_step !== undefined ? (include_drink_step ? 1 : 0) : (cat.include_drink_step ?? 0),
          cat.id,
        );
      replaceCategorySpecs(db, cat.id, specs);
      replaceCategoryOptionGroups(db, cat.id, option_groups);
    });
    ok(res, { updated: true });
  } catch (e) {
    fail(res, e.message || '儲存失敗');
  }
});
app.delete('/api/categories/:id', managerOnly, (req, res) => {
  const db = getDb();
  db.prepare('UPDATE categories SET is_deleted = 1 WHERE id = ?').run(req.params.id);
  db.prepare('UPDATE products SET is_available = 0 WHERE category_id = ?').run(req.params.id);
  ok(res, { deleted: true });
});
app.post('/api/categories/:id/specs', managerOnly, (req, res) => {
  const db = getDb();
  const cat = db.prepare('SELECT * FROM categories WHERE id = ? AND is_deleted = 0').get(req.params.id);
  if (!cat) return fail(res, '分類不存在', 404);
  const name = String(req.body?.name || '').trim();
  if (!name) return fail(res, '請輸入規格名稱');
  const price_diff = Number(req.body?.price_diff) || 0;
  const max = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM category_specs WHERE category_id = ?').get(cat.id);
  const r = db.prepare(
    'INSERT INTO category_specs (category_id, name, price_diff, sort_order) VALUES (?, ?, ?, ?)',
  ).run(cat.id, name, price_diff, Number(max?.m || 0) + 1);
  ok(res, { id: Number(r.lastInsertRowid), category_id: cat.id, name, price_diff, sort_order: Number(max?.m || 0) + 1 });
});
app.put('/api/categories/:id/specs/reorder', managerOnly, (req, res) => {
  const db = getDb();
  const cat = db.prepare('SELECT * FROM categories WHERE id = ? AND is_deleted = 0').get(req.params.id);
  if (!cat) return fail(res, '分類不存在', 404);
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Boolean) : [];
  if (!ids.length) return fail(res, '請提供排序清單');
  const upd = db.prepare('UPDATE category_specs SET sort_order = ? WHERE id = ? AND category_id = ?');
  db.exec('BEGIN');
  try {
    ids.forEach((id, i) => upd.run(i + 1, id, cat.id));
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
  ok(res, { reordered: true, specs: listCategorySpecs(db, cat.id) });
});
app.put('/api/categories/:id/specs/:specId', managerOnly, (req, res) => {
  const db = getDb();
  const row = db.prepare('SELECT * FROM category_specs WHERE id = ? AND category_id = ?')
    .get(req.params.specId, req.params.id);
  if (!row) return fail(res, '規格不存在', 404);
  const name = req.body?.name !== undefined ? String(req.body.name || '').trim() : row.name;
  if (!name) return fail(res, '請輸入規格名稱');
  const price_diff = req.body?.price_diff !== undefined ? Number(req.body.price_diff) || 0 : Number(row.price_diff) || 0;
  db.prepare('UPDATE category_specs SET name = ?, price_diff = ? WHERE id = ?').run(name, price_diff, row.id);
  ok(res, { id: row.id, category_id: row.category_id, name, price_diff, sort_order: row.sort_order });
});
app.delete('/api/categories/:id/specs/:specId', managerOnly, (req, res) => {
  const db = getDb();
  const row = db.prepare('SELECT * FROM category_specs WHERE id = ? AND category_id = ?')
    .get(req.params.specId, req.params.id);
  if (!row) return fail(res, '規格不存在', 404);
  db.prepare('DELETE FROM category_specs WHERE id = ?').run(row.id);
  ok(res, { deleted: true });
});

/* ---- 分類選項組 ---- */
app.post('/api/categories/:id/option-groups', managerOnly, (req, res) => {
  const db = getDb();
  const cat = db.prepare('SELECT * FROM categories WHERE id = ? AND is_deleted = 0').get(req.params.id);
  if (!cat) return fail(res, '分類不存在', 404);
  const code = String(req.body?.code || '').trim();
  const name = String(req.body?.name || '').trim();
  if (!code || !name) return fail(res, '請輸入選項組代碼與名稱');
  const exists = db.prepare('SELECT id FROM category_option_groups WHERE category_id = ? AND code = ?').get(cat.id, code);
  if (exists) return fail(res, '此分類已有相同代碼的選項組');
  const is_multi = req.body?.is_multi ? 1 : 0;
  const required = req.body?.required === undefined || req.body?.required ? 1 : 0;
  const max = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM category_option_groups WHERE category_id = ?').get(cat.id);
  const sort_order = Number(max?.m || 0) + 1;
  const r = db.prepare(
    'INSERT INTO category_option_groups (category_id, code, name, is_multi, required, sort_order) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(cat.id, code, name, is_multi, required, sort_order);
  ok(res, {
    id: Number(r.lastInsertRowid), category_id: cat.id, code, name, is_multi, required, sort_order, items: [],
  });
});
app.put('/api/categories/:id/option-groups/reorder', managerOnly, (req, res) => {
  const db = getDb();
  const cat = db.prepare('SELECT * FROM categories WHERE id = ? AND is_deleted = 0').get(req.params.id);
  if (!cat) return fail(res, '分類不存在', 404);
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Boolean) : [];
  if (!ids.length) return fail(res, '請提供排序清單');
  const upd = db.prepare('UPDATE category_option_groups SET sort_order = ? WHERE id = ? AND category_id = ?');
  db.exec('BEGIN');
  try {
    ids.forEach((id, i) => upd.run(i + 1, id, cat.id));
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
  ok(res, { reordered: true, option_groups: listCategoryOptionGroups(db, cat.id) });
});
app.put('/api/categories/:id/option-groups/:gid', managerOnly, (req, res) => {
  const db = getDb();
  const row = db.prepare('SELECT * FROM category_option_groups WHERE id = ? AND category_id = ?')
    .get(req.params.gid, req.params.id);
  if (!row) return fail(res, '選項組不存在', 404);
  const code = req.body?.code !== undefined ? String(req.body.code || '').trim() : row.code;
  const name = req.body?.name !== undefined ? String(req.body.name || '').trim() : row.name;
  if (!code || !name) return fail(res, '請輸入選項組代碼與名稱');
  if (code !== row.code) {
    const exists = db.prepare('SELECT id FROM category_option_groups WHERE category_id = ? AND code = ? AND id != ?')
      .get(row.category_id, code, row.id);
    if (exists) return fail(res, '此分類已有相同代碼的選項組');
  }
  const is_multi = req.body?.is_multi !== undefined ? (req.body.is_multi ? 1 : 0) : Number(row.is_multi) || 0;
  const required = req.body?.required !== undefined ? (req.body.required ? 1 : 0) : (Number(row.required) ? 1 : 0);
  db.prepare('UPDATE category_option_groups SET code = ?, name = ?, is_multi = ?, required = ? WHERE id = ?')
    .run(code, name, is_multi, required, row.id);
  ok(res, { ...row, code, name, is_multi, required });
});
app.delete('/api/categories/:id/option-groups/:gid', managerOnly, (req, res) => {
  const db = getDb();
  const row = db.prepare('SELECT * FROM category_option_groups WHERE id = ? AND category_id = ?')
    .get(req.params.gid, req.params.id);
  if (!row) return fail(res, '選項組不存在', 404);
  db.prepare('DELETE FROM category_option_items WHERE group_id = ?').run(row.id);
  db.prepare('DELETE FROM category_option_groups WHERE id = ?').run(row.id);
  ok(res, { deleted: true });
});
app.post('/api/categories/:id/option-groups/:gid/items', managerOnly, (req, res) => {
  const db = getDb();
  const group = db.prepare('SELECT * FROM category_option_groups WHERE id = ? AND category_id = ?')
    .get(req.params.gid, req.params.id);
  if (!group) return fail(res, '選項組不存在', 404);
  const name = String(req.body?.name || '').trim();
  if (!name) return fail(res, '請輸入選項名稱');
  const price_diff = Number(req.body?.price_diff) || 0;
  const is_default = req.body?.is_default ? 1 : 0;
  if (is_default && !Number(group.is_multi)) {
    db.prepare('UPDATE category_option_items SET is_default = 0 WHERE group_id = ?').run(group.id);
  }
  const max = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM category_option_items WHERE group_id = ?').get(group.id);
  const sort_order = Number(max?.m || 0) + 1;
  const r = db.prepare(
    'INSERT INTO category_option_items (group_id, name, price_diff, is_default, sort_order) VALUES (?, ?, ?, ?, ?)',
  ).run(group.id, name, price_diff, is_default, sort_order);
  ok(res, { id: Number(r.lastInsertRowid), group_id: group.id, name, price_diff, is_default, sort_order });
});
app.put('/api/categories/:id/option-groups/:gid/items/reorder', managerOnly, (req, res) => {
  const db = getDb();
  const group = db.prepare('SELECT * FROM category_option_groups WHERE id = ? AND category_id = ?')
    .get(req.params.gid, req.params.id);
  if (!group) return fail(res, '選項組不存在', 404);
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Boolean) : [];
  if (!ids.length) return fail(res, '請提供排序清單');
  const upd = db.prepare('UPDATE category_option_items SET sort_order = ? WHERE id = ? AND group_id = ?');
  db.exec('BEGIN');
  try {
    ids.forEach((id, i) => upd.run(i + 1, id, group.id));
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
  ok(res, { reordered: true });
});
app.put('/api/categories/:id/option-groups/:gid/items/:itemId', managerOnly, (req, res) => {
  const db = getDb();
  const group = db.prepare('SELECT * FROM category_option_groups WHERE id = ? AND category_id = ?')
    .get(req.params.gid, req.params.id);
  if (!group) return fail(res, '選項組不存在', 404);
  const row = db.prepare('SELECT * FROM category_option_items WHERE id = ? AND group_id = ?')
    .get(req.params.itemId, group.id);
  if (!row) return fail(res, '選項不存在', 404);
  const name = req.body?.name !== undefined ? String(req.body.name || '').trim() : row.name;
  if (!name) return fail(res, '請輸入選項名稱');
  const price_diff = req.body?.price_diff !== undefined ? Number(req.body.price_diff) || 0 : Number(row.price_diff) || 0;
  const is_default = req.body?.is_default !== undefined ? (req.body.is_default ? 1 : 0) : Number(row.is_default) || 0;
  if (is_default && !Number(group.is_multi)) {
    db.prepare('UPDATE category_option_items SET is_default = 0 WHERE group_id = ?').run(group.id);
  }
  db.prepare('UPDATE category_option_items SET name = ?, price_diff = ?, is_default = ? WHERE id = ?')
    .run(name, price_diff, is_default, row.id);
  ok(res, { id: row.id, group_id: group.id, name, price_diff, is_default, sort_order: row.sort_order });
});
app.delete('/api/categories/:id/option-groups/:gid/items/:itemId', managerOnly, (req, res) => {
  const db = getDb();
  const group = db.prepare('SELECT * FROM category_option_groups WHERE id = ? AND category_id = ?')
    .get(req.params.gid, req.params.id);
  if (!group) return fail(res, '選項組不存在', 404);
  const row = db.prepare('SELECT * FROM category_option_items WHERE id = ? AND group_id = ?')
    .get(req.params.itemId, group.id);
  if (!row) return fail(res, '選項不存在', 404);
  db.prepare('DELETE FROM category_option_items WHERE id = ?').run(row.id);
  ok(res, { deleted: true });
});

app.get('/api/products', (req, res) => {
  const db = getDb();
  const { category_id, all } = req.query;
  let sql = `SELECT p.*, c.name AS category_name FROM products p
    LEFT JOIN categories c ON c.id = p.category_id WHERE 1 = 1`;
  const args = [];
  if (category_id) { sql += ' AND p.category_id = ?'; args.push(category_id); }
  if (all !== '1') sql += ' AND p.is_available = 1';
  sql += ' ORDER BY p.id';
  ok(res, db.prepare(sql).all(...args).map((p) => attachProductFields(db, p)));
});
app.post('/api/products', managerOnly, (req, res) => {
  const {
    category_id, name, price, barcode, emoji, color, is_available, use_custom_specs, use_custom_options,
    specs, option_groups,
  } = req.body || {};
  if (!name || price == null) return fail(res, '請輸入名稱與價格');
  const db = getDb();
  try {
    const id = runInTransaction(db, () => {
      const r = db.prepare(`INSERT INTO products (category_id, name, price, barcode, emoji, color, is_available, use_custom_specs, use_custom_options)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(category_id ?? null, name, Number(price), barcode ?? null,
        emoji ?? '🍽️', color ?? '#f59e0b', is_available ?? 1, use_custom_specs ? 1 : 0, use_custom_options ? 1 : 0);
      const newId = Number(r.lastInsertRowid);
      if (use_custom_specs) replaceProductSpecs(db, newId, Array.isArray(specs) ? specs : []);
      if (use_custom_options) replaceProductOptionGroups(db, newId, Array.isArray(option_groups) ? option_groups : []);
      return newId;
    });
    ok(res, { id });
  } catch (e) {
    fail(res, e.message || '儲存失敗');
  }
});
app.put('/api/products/:id', managerOnly, (req, res) => {
  const db = getDb();
  const p = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  if (!p) return fail(res, '菜品不存在', 404);
  const {
    category_id, name, price, barcode, emoji, color, is_available, use_custom_specs, use_custom_options,
    specs, option_groups,
  } = req.body || {};
  const hasOptionGroupsPayload = Array.isArray(option_groups);
  const hasSpecsPayload = Array.isArray(specs);
  try {
    runInTransaction(db, () => {
      let nextCustomOptions = p.use_custom_options ?? 0;
      if (use_custom_options !== undefined) {
        const on = use_custom_options ? 1 : 0;
        if (on && !Number(p.use_custom_options)) {
          if (hasOptionGroupsPayload) {
            db.prepare('UPDATE products SET use_custom_options = 1 WHERE id = ?').run(p.id);
          } else {
            const existing = listProductOptionGroups(db, p.id);
            if (!existing.length) copyCategoryOptionsToProduct(db, p);
            else db.prepare('UPDATE products SET use_custom_options = 1 WHERE id = ?').run(p.id);
          }
        } else if (!on) {
          db.prepare('UPDATE products SET use_custom_options = 0 WHERE id = ?').run(p.id);
        }
        nextCustomOptions = on;
      }
      const nextCustomSpecs = use_custom_specs !== undefined
        ? (use_custom_specs ? 1 : 0)
        : (p.use_custom_specs ?? 0);
      db.prepare(`UPDATE products SET category_id = ?, name = ?, price = ?, barcode = ?, emoji = ?, color = ?,
        is_available = ?, use_custom_specs = ?, use_custom_options = ? WHERE id = ?`).run(
        category_id ?? p.category_id, name ?? p.name, price ?? p.price, barcode ?? p.barcode,
        emoji ?? p.emoji, color ?? p.color,
        is_available ?? p.is_available,
        nextCustomSpecs,
        nextCustomOptions,
        p.id);
      if (hasSpecsPayload && nextCustomSpecs) replaceProductSpecs(db, p.id, specs);
      if (hasOptionGroupsPayload && nextCustomOptions) replaceProductOptionGroups(db, p.id, option_groups);
    });
    ok(res, { updated: true });
  } catch (e) {
    fail(res, e.message || '儲存失敗');
  }
});
app.delete('/api/products/:id', managerOnly, (req, res) => {
  const db = getDb();
  db.prepare('DELETE FROM product_specs WHERE product_id = ?').run(req.params.id);
  db.prepare(
    'DELETE FROM product_option_items WHERE group_id IN (SELECT id FROM product_option_groups WHERE product_id = ?)',
  ).run(req.params.id);
  db.prepare('DELETE FROM product_option_groups WHERE product_id = ?').run(req.params.id);
  db.prepare('DELETE FROM products WHERE id = ?').run(req.params.id);
  ok(res, { deleted: true });
});
app.post('/api/products/:id/specs', managerOnly, (req, res) => {
  const db = getDb();
  const p = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  if (!p) return fail(res, '菜品不存在', 404);
  const name = String(req.body?.name || '').trim();
  if (!name) return fail(res, '請輸入規格名稱');
  const price_diff = Number(req.body?.price_diff) || 0;
  const max = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM product_specs WHERE product_id = ?').get(p.id);
  const r = db.prepare(
    'INSERT INTO product_specs (product_id, name, price_diff, sort_order) VALUES (?, ?, ?, ?)',
  ).run(p.id, name, price_diff, Number(max?.m || 0) + 1);
  // 新增自訂規格時自動開啟覆寫
  db.prepare('UPDATE products SET use_custom_specs = 1 WHERE id = ?').run(p.id);
  ok(res, { id: Number(r.lastInsertRowid), product_id: p.id, name, price_diff, sort_order: Number(max?.m || 0) + 1 });
});
app.put('/api/products/:id/specs/reorder', managerOnly, (req, res) => {
  const db = getDb();
  const p = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  if (!p) return fail(res, '菜品不存在', 404);
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Boolean) : [];
  if (!ids.length) return fail(res, '請提供排序清單');
  const upd = db.prepare('UPDATE product_specs SET sort_order = ? WHERE id = ? AND product_id = ?');
  db.exec('BEGIN');
  try {
    ids.forEach((id, i) => upd.run(i + 1, id, p.id));
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
  ok(res, { reordered: true, specs: listProductSpecs(db, p.id) });
});
app.put('/api/products/:id/specs/:specId', managerOnly, (req, res) => {
  const db = getDb();
  const row = db.prepare('SELECT * FROM product_specs WHERE id = ? AND product_id = ?')
    .get(req.params.specId, req.params.id);
  if (!row) return fail(res, '規格不存在', 404);
  const name = req.body?.name !== undefined ? String(req.body.name || '').trim() : row.name;
  if (!name) return fail(res, '請輸入規格名稱');
  const price_diff = req.body?.price_diff !== undefined ? Number(req.body.price_diff) || 0 : Number(row.price_diff) || 0;
  db.prepare('UPDATE product_specs SET name = ?, price_diff = ? WHERE id = ?').run(name, price_diff, row.id);
  ok(res, { id: row.id, product_id: row.product_id, name, price_diff, sort_order: row.sort_order });
});
app.delete('/api/products/:id/specs/:specId', managerOnly, (req, res) => {
  const db = getDb();
  const row = db.prepare('SELECT * FROM product_specs WHERE id = ? AND product_id = ?')
    .get(req.params.specId, req.params.id);
  if (!row) return fail(res, '規格不存在', 404);
  db.prepare('DELETE FROM product_specs WHERE id = ?').run(row.id);
  ok(res, { deleted: true });
});

/* ---- 菜品選項組（覆寫） ---- */
app.post('/api/products/:id/option-groups', managerOnly, (req, res) => {
  const db = getDb();
  const p = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  if (!p) return fail(res, '菜品不存在', 404);
  const code = String(req.body?.code || '').trim();
  const name = String(req.body?.name || '').trim();
  if (!code || !name) return fail(res, '請輸入選項組代碼與名稱');
  const exists = db.prepare('SELECT id FROM product_option_groups WHERE product_id = ? AND code = ?').get(p.id, code);
  if (exists) return fail(res, '此菜品已有相同代碼的選項組');
  const is_multi = req.body?.is_multi ? 1 : 0;
  const required = req.body?.required === undefined || req.body?.required ? 1 : 0;
  const max = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM product_option_groups WHERE product_id = ?').get(p.id);
  const sort_order = Number(max?.m || 0) + 1;
  const r = db.prepare(
    'INSERT INTO product_option_groups (product_id, code, name, is_multi, required, sort_order) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(p.id, code, name, is_multi, required, sort_order);
  db.prepare('UPDATE products SET use_custom_options = 1 WHERE id = ?').run(p.id);
  ok(res, {
    id: Number(r.lastInsertRowid), product_id: p.id, code, name, is_multi, required, sort_order, items: [],
  });
});
app.put('/api/products/:id/option-groups/reorder', managerOnly, (req, res) => {
  const db = getDb();
  const p = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  if (!p) return fail(res, '菜品不存在', 404);
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Boolean) : [];
  if (!ids.length) return fail(res, '請提供排序清單');
  const upd = db.prepare('UPDATE product_option_groups SET sort_order = ? WHERE id = ? AND product_id = ?');
  db.exec('BEGIN');
  try {
    ids.forEach((id, i) => upd.run(i + 1, id, p.id));
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
  ok(res, { reordered: true, option_groups: listProductOptionGroups(db, p.id) });
});
app.put('/api/products/:id/option-groups/:gid', managerOnly, (req, res) => {
  const db = getDb();
  const row = db.prepare('SELECT * FROM product_option_groups WHERE id = ? AND product_id = ?')
    .get(req.params.gid, req.params.id);
  if (!row) return fail(res, '選項組不存在', 404);
  const code = req.body?.code !== undefined ? String(req.body.code || '').trim() : row.code;
  const name = req.body?.name !== undefined ? String(req.body.name || '').trim() : row.name;
  if (!code || !name) return fail(res, '請輸入選項組代碼與名稱');
  if (code !== row.code) {
    const exists = db.prepare('SELECT id FROM product_option_groups WHERE product_id = ? AND code = ? AND id != ?')
      .get(row.product_id, code, row.id);
    if (exists) return fail(res, '此菜品已有相同代碼的選項組');
  }
  const is_multi = req.body?.is_multi !== undefined ? (req.body.is_multi ? 1 : 0) : Number(row.is_multi) || 0;
  const required = req.body?.required !== undefined ? (req.body.required ? 1 : 0) : (Number(row.required) ? 1 : 0);
  db.prepare('UPDATE product_option_groups SET code = ?, name = ?, is_multi = ?, required = ? WHERE id = ?')
    .run(code, name, is_multi, required, row.id);
  db.prepare('UPDATE products SET use_custom_options = 1 WHERE id = ?').run(row.product_id);
  ok(res, { ...row, code, name, is_multi, required });
});
app.delete('/api/products/:id/option-groups/:gid', managerOnly, (req, res) => {
  const db = getDb();
  const row = db.prepare('SELECT * FROM product_option_groups WHERE id = ? AND product_id = ?')
    .get(req.params.gid, req.params.id);
  if (!row) return fail(res, '選項組不存在', 404);
  db.prepare('DELETE FROM product_option_items WHERE group_id = ?').run(row.id);
  db.prepare('DELETE FROM product_option_groups WHERE id = ?').run(row.id);
  ok(res, { deleted: true });
});
app.post('/api/products/:id/option-groups/:gid/items', managerOnly, (req, res) => {
  const db = getDb();
  const group = db.prepare('SELECT * FROM product_option_groups WHERE id = ? AND product_id = ?')
    .get(req.params.gid, req.params.id);
  if (!group) return fail(res, '選項組不存在', 404);
  const name = String(req.body?.name || '').trim();
  if (!name) return fail(res, '請輸入選項名稱');
  const price_diff = Number(req.body?.price_diff) || 0;
  const is_default = req.body?.is_default ? 1 : 0;
  if (is_default && !Number(group.is_multi)) {
    db.prepare('UPDATE product_option_items SET is_default = 0 WHERE group_id = ?').run(group.id);
  }
  const max = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM product_option_items WHERE group_id = ?').get(group.id);
  const sort_order = Number(max?.m || 0) + 1;
  const r = db.prepare(
    'INSERT INTO product_option_items (group_id, name, price_diff, is_default, sort_order) VALUES (?, ?, ?, ?, ?)',
  ).run(group.id, name, price_diff, is_default, sort_order);
  db.prepare('UPDATE products SET use_custom_options = 1 WHERE id = ?').run(group.product_id);
  ok(res, { id: Number(r.lastInsertRowid), group_id: group.id, name, price_diff, is_default, sort_order });
});
app.put('/api/products/:id/option-groups/:gid/items/reorder', managerOnly, (req, res) => {
  const db = getDb();
  const group = db.prepare('SELECT * FROM product_option_groups WHERE id = ? AND product_id = ?')
    .get(req.params.gid, req.params.id);
  if (!group) return fail(res, '選項組不存在', 404);
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Boolean) : [];
  if (!ids.length) return fail(res, '請提供排序清單');
  const upd = db.prepare('UPDATE product_option_items SET sort_order = ? WHERE id = ? AND group_id = ?');
  db.exec('BEGIN');
  try {
    ids.forEach((id, i) => upd.run(i + 1, id, group.id));
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
  ok(res, { reordered: true });
});
app.put('/api/products/:id/option-groups/:gid/items/:itemId', managerOnly, (req, res) => {
  const db = getDb();
  const group = db.prepare('SELECT * FROM product_option_groups WHERE id = ? AND product_id = ?')
    .get(req.params.gid, req.params.id);
  if (!group) return fail(res, '選項組不存在', 404);
  const row = db.prepare('SELECT * FROM product_option_items WHERE id = ? AND group_id = ?')
    .get(req.params.itemId, group.id);
  if (!row) return fail(res, '選項不存在', 404);
  const name = req.body?.name !== undefined ? String(req.body.name || '').trim() : row.name;
  if (!name) return fail(res, '請輸入選項名稱');
  const price_diff = req.body?.price_diff !== undefined ? Number(req.body.price_diff) || 0 : Number(row.price_diff) || 0;
  const is_default = req.body?.is_default !== undefined ? (req.body.is_default ? 1 : 0) : Number(row.is_default) || 0;
  if (is_default && !Number(group.is_multi)) {
    db.prepare('UPDATE product_option_items SET is_default = 0 WHERE group_id = ?').run(group.id);
  }
  db.prepare('UPDATE product_option_items SET name = ?, price_diff = ?, is_default = ? WHERE id = ?')
    .run(name, price_diff, is_default, row.id);
  ok(res, { id: row.id, group_id: group.id, name, price_diff, is_default, sort_order: row.sort_order });
});
app.delete('/api/products/:id/option-groups/:gid/items/:itemId', managerOnly, (req, res) => {
  const db = getDb();
  const group = db.prepare('SELECT * FROM product_option_groups WHERE id = ? AND product_id = ?')
    .get(req.params.gid, req.params.id);
  if (!group) return fail(res, '選項組不存在', 404);
  const row = db.prepare('SELECT * FROM product_option_items WHERE id = ? AND group_id = ?')
    .get(req.params.itemId, group.id);
  if (!row) return fail(res, '選項不存在', 404);
  db.prepare('DELETE FROM product_option_items WHERE id = ?').run(row.id);
  ok(res, { deleted: true });
});

/* ================= 菜單（套餐樹 + 飲品） ================= */
app.get('/api/menu', (req, res) => {
  const db = getDb();
  const cats = db.prepare('SELECT * FROM categories WHERE is_deleted = 0 ORDER BY sort_order, id').all();
  const products = db.prepare('SELECT * FROM products WHERE is_available = 1 ORDER BY id').all();
  const links = db.prepare('SELECT * FROM product_options ORDER BY step, id').all();
  const groups = db.prepare('SELECT * FROM option_groups ORDER BY sort_order, id').all();
  const items = db.prepare('SELECT * FROM option_items ORDER BY sort_order, id').all();
  const groupMap = new Map(groups.map((g) => [g.id, { ...g, items: [] }]));
  for (const it of items) {
    const g = groupMap.get(it.group_id);
    if (g) g.items.push(it);
  }
  const out = cats.map((c) => ({ ...c, products: [] }));
  const catMap = new Map(out.map((c) => [c.id, c]));
  const DRINK_GROUP = { id: 0, code: 'drink', name: '選擇飲品（跟餐）', is_multi: 0, items: [] };
  for (const p of products) {
    const cat = catMap.get(p.category_id);
    let steps;
    if (categoryHasOptionGroups(db, p.category_id) || Number(p.use_custom_options) === 1) {
      const resolved = resolveProductOptionGroups(db, p);
      const includeDrink = Number(cat?.include_drink_step) === 1;
      steps = buildStepsFromOptionGroups(resolved, includeDrink);
    } else {
      steps = links
        .filter((l) => l.product_id === p.id)
        .map((l) => {
          const g = l.group_id ? groupMap.get(l.group_id) : DRINK_GROUP;
          return g ? { ...g, step: l.step, required: Number(l.required) } : null;
        })
        .filter(Boolean);
    }
    const entry = { ...attachProductFields(db, p), steps };
    if (cat) cat.products.push(entry);
  }
  ok(res, {
    categories: out.filter((c) => c.products.length),
    drinks: products.filter((p) => Number(p.is_drink) === 1).map((p) => attachProductFields(db, p)),
  });
});

/* ================= 時段設定 ================= */
app.get('/api/time-slots', (req, res) => {
  ok(res, getDb().prepare('SELECT * FROM time_slots ORDER BY start_time').all());
});
app.put('/api/time-slots', managerOnly, (req, res) => {
  const slots = req.body && req.body.slots;
  if (!Array.isArray(slots) || !slots.length) return fail(res, '資料不正確');
  for (const s of slots) {
    if (!s.code || !s.name) return fail(res, '時段代碼與名稱為必填');
    if (!/^\d{1,2}:\d{2}$/.test(s.start_time || '') || !/^\d{1,2}:\d{2}$/.test(s.end_time || '')) {
      return fail(res, '時間格式需為 HH:MM');
    }
  }
  const db = getDb();
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM time_slots').run();
    const ins = db.prepare(`INSERT INTO time_slots (code, name, start_time, end_time, drink_all_free, drink_cold_extra, drink_hot_free)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    for (const s of slots) {
      ins.run(s.code, s.name, s.start_time, s.end_time,
        s.drink_all_free ? 1 : 0, Number(s.drink_cold_extra) || 0, s.drink_hot_free ? 1 : 0);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    return fail(res, '儲存失敗：' + e.message);
  }
  ok(res, db.prepare('SELECT * FROM time_slots ORDER BY start_time').all());
});

/* ================= 桌台 ================= */
app.get('/api/tables', (req, res) => {
  const db = getDb();
  const rows = db.prepare(`
    SELECT t.*, o.id AS order_id, o.order_no, o.total_amount, o.guest_count, o.created_at AS opened_at,
      (SELECT COALESCE(SUM(oi.quantity), 0) FROM order_items oi WHERE oi.order_id = o.id) AS item_count
    FROM tables t
    LEFT JOIN orders o ON o.id = t.current_order_id AND o.status IN ('open', 'ordered')
    ORDER BY t.id`).all();
  ok(res, rows);
});
app.post('/api/tables', managerOnly, (req, res) => {
  const { table_number, area = '大廳', capacity = 4 } = req.body || {};
  if (!table_number) return fail(res, '請輸入桌號');
  const db = getDb();
  const dup = db.prepare('SELECT id FROM tables WHERE table_number = ?').get(table_number);
  if (dup) return fail(res, '桌號已存在');
  const r = db.prepare('INSERT INTO tables (table_number, area, capacity) VALUES (?, ?, ?)')
    .run(table_number, area, Number(capacity));
  ok(res, { id: Number(r.lastInsertRowid) });
});
app.put('/api/tables/:id', managerOnly, (req, res) => {
  const db = getDb();
  const t = db.prepare('SELECT * FROM tables WHERE id = ?').get(req.params.id);
  if (!t) return fail(res, '桌台不存在', 404);
  const { table_number, area, capacity } = req.body || {};
  db.prepare('UPDATE tables SET table_number = ?, area = ?, capacity = ? WHERE id = ?')
    .run(table_number ?? t.table_number, area ?? t.area, capacity ?? t.capacity, t.id);
  ok(res, { updated: true });
});
app.delete('/api/tables/:id', managerOnly, (req, res) => {
  const db = getDb();
  const t = db.prepare('SELECT * FROM tables WHERE id = ?').get(req.params.id);
  if (!t) return fail(res, '桌台不存在', 404);
  if (t.status === 'occupied') return fail(res, '桌台用餐中，無法刪除');
  db.prepare('DELETE FROM tables WHERE id = ?').run(t.id);
  ok(res, { deleted: true });
});
app.patch('/api/tables/:id/status', (req, res) => {
  const db = getDb();
  const t = db.prepare('SELECT * FROM tables WHERE id = ?').get(req.params.id);
  if (!t) return fail(res, '桌台不存在', 404);
  const { status } = req.body || {};
  if (!['available', 'occupied', 'reserved', 'cleaning', 'preparing'].includes(status)) return fail(res, '狀態不合法');
  if (status === 'occupied') return fail(res, '請透過開台佔用桌台');
  if (status === 'preparing') return fail(res, '桌台狀態由下單送廚自動切換');
  db.prepare('UPDATE tables SET status = ?, current_order_id = NULL WHERE id = ?').run(status, t.id);
  ok(res, { updated: true });
});
/** 開台：建立進行中的訂單（暫不發放 order_no，下單送廚時才發） */
app.post('/api/tables/:id/open', (req, res) => {
  const db = getDb();
  const t = db.prepare('SELECT * FROM tables WHERE id = ?').get(req.params.id);
  if (!t) return fail(res, '桌台不存在', 404);
  if (t.status === 'occupied' || t.status === 'preparing') return fail(res, '桌台已在用餐中');
  const guests = Math.max(0, Number(t.capacity) || 0);
  const r = db.prepare(`INSERT INTO orders (table_id, status, cashier_id, guest_count)
    VALUES (?, 'open', ?, ?)`).run(t.id, req.user.id, guests);
  const orderId = Number(r.lastInsertRowid);
  db.prepare("UPDATE tables SET status = 'occupied', current_order_id = ? WHERE id = ?").run(orderId, t.id);
  ok(res, orderWithItems(db, orderId));
});
/** 分單：把選中的明細拆到新訂單（可選指定目標桌台） */
app.post('/api/orders/:id/split', (req, res) => {
  const db = getDb();
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return fail(res, '訂單不存在', 404);
  if (order.status !== 'open' && order.status !== 'ordered') return fail(res, '訂單狀態不可分單');
  const { item_ids, table_id } = req.body || {};
  if (!item_ids || !Array.isArray(item_ids) || !item_ids.length) return fail(res, '請選擇要分出的菜品');
  const selectedIds = item_ids.map(Number);
  const allItems = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(order.id);
  const toMove = allItems.filter((it) => selectedIds.includes(it.id));
  if (toMove.length !== selectedIds.length) return fail(res, '部分菜品不存在於此訂單');
  if (toMove.length === allItems.length) return fail(res, '不可分出全部菜品，請至少保留一項');
  // 目標桌台校驗
  if (table_id) {
    const t = db.prepare('SELECT * FROM tables WHERE id = ?').get(table_id);
    if (!t) return fail(res, '目標桌台不存在', 404);
    if (t.status === 'occupied' || t.status === 'preparing') return fail(res, '目標桌台已在用餐中');
    if (order.table_id && Number(table_id) === order.table_id) return fail(res, '目標桌台不能是當前桌台');
  }
  /* 來源單尚未發號時，分出單也暫不發號；已發號則立即發新號 */
  const newOrderNo = order.order_no ? genOrderNo(db) : null;
  const r = db.prepare(`INSERT INTO orders (order_no, table_id, status, remark, cashier_id)
    VALUES (?, ?, 'open', '分單', ?)`).run(newOrderNo, table_id || null, req.user.id);
  const newOrderId = Number(r.lastInsertRowid);
  db.exec('BEGIN');
  try {
    for (const it of toMove) {
      db.prepare('UPDATE order_items SET order_id = ? WHERE id = ?').run(newOrderId, it.id);
    }
    recomputeOrderTotal(db, order.id);
    recomputeOrderTotal(db, newOrderId);
    if (table_id) {
      db.prepare("UPDATE tables SET status = 'occupied', current_order_id = ? WHERE id = ?").run(newOrderId, table_id);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    return fail(res, '分單失敗：' + e.message);
  }
  ok(res, {
    original: orderWithItems(db, order.id),
    new_order: orderWithItems(db, newOrderId),
  });
});
/** 併桌：把 from 的訂單（含明細）併入 to */
app.post('/api/tables/merge', (req, res) => {
  const { from_id, to_id } = req.body || {};
  if (!from_id || !to_id || Number(from_id) === Number(to_id)) return fail(res, '參數不正確');
  const db = getDb();
  const from = db.prepare('SELECT * FROM tables WHERE id = ?').get(from_id);
  const to = db.prepare('SELECT * FROM tables WHERE id = ?').get(to_id);
  if (!from || !to) return fail(res, '桌台不存在', 404);
  const fromOrder = db.prepare("SELECT * FROM orders WHERE table_id = ? AND status IN ('open','ordered')").get(from.id);
  if (!fromOrder) return fail(res, '來源桌台沒有進行中的訂單');
  const toOrder = db.prepare("SELECT * FROM orders WHERE table_id = ? AND status IN ('open','ordered')").get(to.id);
  if (toOrder) {
    db.prepare('UPDATE order_items SET order_id = ? WHERE order_id = ?').run(toOrder.id, fromOrder.id);
    db.prepare('DELETE FROM orders WHERE id = ?').run(fromOrder.id);
    recomputeOrderTotal(db, toOrder.id);
  } else {
    db.prepare('UPDATE orders SET table_id = ? WHERE id = ?').run(to.id, fromOrder.id);
    db.prepare('UPDATE tables SET current_order_id = ? WHERE id = ?').run(fromOrder.id, to.id);
  }
  db.prepare("UPDATE tables SET status = 'available', current_order_id = NULL WHERE id = ?").run(from.id);
  db.prepare("UPDATE tables SET status = 'occupied' WHERE id = ?").run(to.id);
  ok(res, { order_id: toOrder ? toOrder.id : fromOrder.id });
});

/* ================= 訂單 ================= */
app.get('/api/orders', (req, res) => {
  const db = getDb();
  const { status, date, business_date, table_id, limit = 200 } = req.query;
  let sql = `SELECT o.*, t.table_number, s.name AS cashier_name,
      (SELECT COALESCE(SUM(oi.quantity), 0) FROM order_items oi WHERE oi.order_id = o.id) AS item_count
    FROM orders o
    LEFT JOIN tables t ON t.id = o.table_id
    LEFT JOIN staff s ON s.id = o.cashier_id
    WHERE 1 = 1`;
  const args = [];
  if (status) { sql += ' AND o.status = ?'; args.push(status); }
  if (business_date) { sql += ' AND o.business_date = ?'; args.push(business_date); }
  else if (date) { sql += ' AND date(o.created_at) = ?'; args.push(date); }
  if (table_id) { sql += ' AND o.table_id = ?'; args.push(table_id); }
  sql += ' ORDER BY o.id DESC LIMIT ?';
  args.push(Number(limit));
  ok(res, db.prepare(sql).all(...args));
});
app.get('/api/orders/:id', (req, res) => {
  const db = getDb();
  const order = orderWithItems(db, req.params.id);
  if (!order) return fail(res, '訂單不存在', 404);
  ok(res, order);
});
/** 建立訂單：開桌訂單 / 掛單（status=held，含明細）/ 快速結帳（含明細） */
app.post('/api/orders', (req, res) => {
  const { table_id, status = 'open', items = [], remark } = req.body || {};
  const db = getDb();
  if (table_id) {
    const t = db.prepare('SELECT * FROM tables WHERE id = ?').get(table_id);
    if (!t) return fail(res, '桌台不存在', 404);
    if (t.status === 'occupied') return fail(res, '桌台已在用餐中');
  }
  /* 單號於首次下單送廚時發放；此處僅建草稿訂單 */
  const r = db.prepare(`INSERT INTO orders (table_id, status, remark, cashier_id)
    VALUES (?, ?, ?, ?)`).run(table_id ?? null, status, remark ?? null, req.user.id);
  const orderId = Number(r.lastInsertRowid);
  for (const it of items) {
    const p = db.prepare('SELECT * FROM products WHERE id = ?').get(it.product_id);
    if (!p) continue;
    const calc = computeComboUnitPrice(db, p, it);
    const itemType = p.kind === 'combo' ? 'combo' : calc.options ? 'combo' : 'simple';
    /* 若前端帶入 price（改價），覆寫後端覆核價 */
    const unit = it.price != null && it.price !== ''
      ? Math.max(0, Number(it.price) || 0)
      : calc.unit;
    db.prepare(`INSERT INTO order_items
      (order_id, product_id, product_name, price, quantity, spec, remark, item_type, options)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(orderId, p.id, p.name, unit,
      Number(it.quantity || 1), it.spec ?? null, it.remark ?? null, itemType,
      calc.options ? JSON.stringify(calc.options) : null);
  }
  recomputeOrderTotal(db, orderId);
  if (table_id && status === 'open') {
    db.prepare("UPDATE tables SET status = 'occupied', current_order_id = ? WHERE id = ?").run(orderId, table_id);
  }
  ok(res, orderWithItems(db, orderId));
});
/** 加菜（支援套餐選項；價格由後端覆核計算）。送廚後仍可加菜，加菜內容需再次下單送廚 */
app.post('/api/orders/:id/items', (req, res) => {
  const db = getDb();
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order || (order.status !== 'open' && order.status !== 'ordered')) return fail(res, '訂單狀態不可加菜');
  const { product_id, quantity = 1, spec, spec_diff = 0, remark, options } = req.body || {};
  const p = db.prepare('SELECT * FROM products WHERE id = ?').get(product_id);
  if (!p) return fail(res, '菜品不存在', 404);
  if (!p.is_available) return fail(res, `「${p.name}」已售罄`);
  const calc = computeComboUnitPrice(db, p, { options, spec_diff });
  const itemType = p.kind === 'combo' ? 'combo' : calc.options ? 'combo' : 'simple';
  const r = db.prepare(`INSERT INTO order_items
    (order_id, product_id, product_name, price, quantity, spec, remark, item_type, options)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(order.id, p.id, p.name, calc.unit,
    Number(quantity), spec ?? null, remark ?? null, itemType,
    calc.options ? JSON.stringify(calc.options) : null);
  recomputeOrderTotal(db, order.id);
  ok(res, db.prepare('SELECT * FROM order_items WHERE id = ?').get(Number(r.lastInsertRowid)));
});
app.put('/api/orders/:id/items/:itemId', (req, res) => {
  const db = getDb();
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order || (order.status !== 'open' && order.status !== 'ordered')) return fail(res, '訂單狀態不可修改');
  const it = db.prepare('SELECT * FROM order_items WHERE id = ? AND order_id = ?').get(req.params.itemId, order.id);
  if (!it) return fail(res, '訂單明細不存在', 404);
  const { quantity, remark, price } = req.body || {};
  /* 已送廚不可改數量；改價（單價）仍允許 */
  if (quantity != null && Number(quantity) !== Number(it.quantity) && it.sent_at) {
    return fail(res, '已送廚的菜品不可改數量，請退菜後重新點');
  }
  const nextQty = quantity != null ? Number(quantity) : Number(it.quantity);
  const nextRemark = remark !== undefined ? (remark ?? null) : it.remark;
  const nextPrice = price != null ? Math.max(0, Number(price) || 0) : Number(it.price);
  db.prepare('UPDATE order_items SET quantity = ?, remark = ?, price = ? WHERE id = ? AND order_id = ?')
    .run(nextQty, nextRemark, nextPrice, req.params.itemId, order.id);
  recomputeOrderTotal(db, order.id);
  ok(res, { updated: true, price: nextPrice, quantity: nextQty });
});
/** 退菜：已送廚的明細需店長權限（避免廚房已動工） */
app.delete('/api/orders/:id/items/:itemId', (req, res) => {
  const db = getDb();
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order || (order.status !== 'open' && order.status !== 'ordered')) return fail(res, '訂單狀態不可退菜');
  const it = db.prepare('SELECT * FROM order_items WHERE id = ? AND order_id = ?').get(req.params.itemId, order.id);
  if (!it) return fail(res, '訂單明細不存在', 404);
  if (it.sent_at && req.user.role !== 'manager') return fail(res, '已送廚的菜品需店長權限才能退菜', 403);
  db.prepare('DELETE FROM order_items WHERE id = ? AND order_id = ?').run(req.params.itemId, order.id);
  recomputeOrderTotal(db, order.id);
  ok(res, { deleted: true });
});
/** 下單（送廚房）：首次送廚時發放 order_no；標記未送廚明細、訂單進入「已送廚」，並回傳廚房單 */
app.post('/api/orders/:id/submit', (req, res) => {
  const db = getDb();
  const order = db.prepare('SELECT o.*, t.table_number FROM orders o LEFT JOIN tables t ON t.id = o.table_id WHERE o.id = ?').get(req.params.id);
  if (!order) return fail(res, '訂單不存在', 404);
  if (order.status !== 'open' && order.status !== 'ordered') return fail(res, '訂單狀態不可下單');
  const pending = db.prepare('SELECT * FROM order_items WHERE order_id = ? AND sent_at IS NULL').all(order.id);
  if (!pending.length) return fail(res, '沒有待送廚的新增菜品');
  const now = nowStr();
  const mark = db.prepare('UPDATE order_items SET sent_at = ? WHERE id = ? AND sent_at IS NULL');
  db.exec('BEGIN');
  try {
    if (!order.order_no) {
      const orderNo = genOrderNo(db);
      db.prepare('UPDATE orders SET order_no = ? WHERE id = ?').run(orderNo, order.id);
      order.order_no = orderNo;
    }
    for (const it of pending) mark.run(now, it.id);
    db.prepare(`UPDATE orders SET status = 'ordered', ordered_at = COALESCE(ordered_at, ?),
      submit_count = COALESCE(submit_count, 0) + 1 WHERE id = ?`).run(now, order.id);
    if (order.table_id) {
      db.prepare("UPDATE tables SET status = 'preparing', current_order_id = ? WHERE id = ?")
        .run(order.id, order.table_id);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    return fail(res, '送廚失敗：' + e.message);
  }
  ok(res, {
    appended: !!order.ordered_at,
    sent_count: pending.length,
    order_no: order.order_no,
    ticket: buildKitchenTicket(order, pending),
  });
});
/** 廚房單（補印/重印）：取該訂單已送廚的全部明細 */
app.get('/api/orders/:id/ticket', (req, res) => {
  const db = getDb();
  const order = db.prepare('SELECT o.*, t.table_number FROM orders o LEFT JOIN tables t ON t.id = o.table_id WHERE o.id = ?').get(req.params.id);
  if (!order) return fail(res, '訂單不存在', 404);
  const sent = db.prepare('SELECT * FROM order_items WHERE order_id = ? AND sent_at IS NOT NULL ORDER BY id').all(order.id);
  if (!sent.length) return fail(res, '該訂單尚未下單送廚');
  ok(res, buildKitchenTicket(order, sent));
});
/** 換桌 / 備註 / 人數 */
app.patch('/api/orders/:id', (req, res) => {
  const db = getDb();
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return fail(res, '訂單不存在', 404);
  if (order.status !== 'open' && order.status !== 'ordered') return fail(res, '僅進行中的訂單可修改');
  const { table_id, remark, guest_count } = req.body || {};
  if (table_id != null && Number(table_id) !== order.table_id) {
    const t = db.prepare('SELECT * FROM tables WHERE id = ?').get(table_id);
    if (!t) return fail(res, '目標桌台不存在', 404);
    if (t.status === 'occupied') return fail(res, '目標桌台用餐中，請先併桌或選其他桌台');
    if (order.table_id) freeTable(db, order.table_id, 'available');
    db.prepare('UPDATE orders SET table_id = ? WHERE id = ?').run(t.id, order.id);
    db.prepare("UPDATE tables SET status = 'occupied', current_order_id = ? WHERE id = ?").run(order.id, t.id);
  }
  if (remark !== undefined) db.prepare('UPDATE orders SET remark = ? WHERE id = ?').run(remark, order.id);
  if (guest_count !== undefined) {
    const n = Math.max(0, Math.min(999, Math.floor(Number(guest_count) || 0)));
    db.prepare('UPDATE orders SET guest_count = ? WHERE id = ?').run(n, order.id);
  }
  ok(res, orderWithItems(db, order.id));
});
/** 結帳 */
app.post('/api/orders/:id/pay', (req, res) => {
  const db = getDb();
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return fail(res, '訂單不存在', 404);
  if (order.status === 'completed') return fail(res, '訂單已結帳');
  if (order.status === 'voided') return fail(res, '訂單已作廢');
  const { payment_method, discount_amount = 0, received_amount = 0 } = req.body || {};
  if (!payment_method) return fail(res, '請選擇支付方式');
  const items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(order.id);
  if (!items.length) return fail(res, '訂單無明細，無法結帳');
  const sentCount = items.filter((it) => it.sent_at).length;
  if (!sentCount) return fail(res, '請先下單送廚房，顧客用餐後再結賬');
  const subtotal = items.reduce((s, it) => s + it.price * it.quantity, 0);
  const settings = getSettings(db);
  const serviceRate = Number(settings.service_fee_rate || 0);
  const serviceFee = Math.round(subtotal * serviceRate);
  const discount = Number(discount_amount || 0);
  const total = Math.max(0, subtotal + serviceFee - discount);
  const isCash = payment_method === 'cash';
  const received = isCash ? Number(received_amount || 0) : total;
  if (isCash && received < total) return fail(res, '收現金額不足');
  const change = isCash ? received - total : 0;
  const day = db.prepare(`SELECT * FROM business_days WHERE cashier_id = ? AND status = 'open'
    ORDER BY id DESC LIMIT 1`).get(req.user.id);
  if (!day) return fail(res, '尚未開市，請先開啟營業日');
  db.prepare(`UPDATE orders SET status = 'completed', total_amount = ?, discount_amount = ?, service_fee = ?,
    pay_amount = ?, received_amount = ?, change_amount = ?, payment_method = ?,
    business_day_id = ?, business_date = ?, cashier_id = COALESCE(cashier_id, ?) WHERE id = ?`)
    .run(subtotal, discount, serviceFee, total, received, change, payment_method,
      day.id, day.business_date, req.user.id, order.id);
  if (order.table_id) freeTable(db, order.table_id, 'available');
  ok(res, orderWithItems(db, order.id));
});
/**
 * 作廢／清台（店長）
 * - 尚未發放單號（未正式下單）：刪除草稿訂單並將桌台恢復空閒
 * - 已發放單號：標記作廢，桌台恢復空閒
 */
app.post('/api/orders/:id/void', managerOnly, (req, res) => {
  const db = getDb();
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return fail(res, '訂單不存在', 404);
  if (order.status === 'voided') return fail(res, '訂單已作廢');
  if (order.status === 'completed') return fail(res, '已結帳訂單不可作廢');
  if (!order.order_no) {
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM order_items WHERE order_id = ?').run(order.id);
      db.prepare('DELETE FROM orders WHERE id = ?').run(order.id);
      if (order.table_id) freeTable(db, order.table_id, 'available');
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      return fail(res, '清台失敗：' + e.message);
    }
    return ok(res, { abandoned: true, cleared: true });
  }
  db.prepare("UPDATE orders SET status = 'voided' WHERE id = ?").run(order.id);
  if (order.table_id) freeTable(db, order.table_id, 'available');
  ok(res, { updated: true, abandoned: false });
});
/** 退款（店長）：對已結帳訂單進行退款 */
app.post('/api/orders/:id/refund', managerOnly, (req, res) => {
  const db = getDb();
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return fail(res, '訂單不存在', 404);
  if (order.status !== 'completed') return fail(res, '僅已結帳訂單可退款');
  const { reason } = req.body || {};
  db.prepare(`UPDATE orders SET status = 'refunded', refunded_at = ?, refund_reason = ?, refunded_by = ?
    WHERE id = ?`).run(nowStr(), reason || null, req.user.id, order.id);
  ok(res, { updated: true, refunded_amount: order.pay_amount });
});
/** 刪除掛單 */
app.delete('/api/orders/:id', (req, res) => {
  const db = getDb();
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return fail(res, '訂單不存在', 404);
  if (order.status !== 'held') return fail(res, '僅掛單可刪除');
  db.prepare('DELETE FROM order_items WHERE order_id = ?').run(order.id);
  db.prepare('DELETE FROM orders WHERE id = ?').run(order.id);
  ok(res, { deleted: true });
});

/* ================= 支付方式 ================= */
app.get('/api/payment-methods', (req, res) => {
  const db = getDb();
  ok(res, db.prepare('SELECT * FROM payment_methods ORDER BY sort_order, id').all());
});
app.post('/api/payment-methods', managerOnly, (req, res) => {
  const db = getDb();
  let { code, name, is_enabled = 1, show = 1, fee_rate = 0, sort_order } = req.body || {};
  name = String(name || '').trim();
  code = String(code || '').trim().toLowerCase();
  if (!name) return fail(res, '請輸入名稱');
  if (!code) return fail(res, '請輸入代碼');
  if (!/^[a-z][a-z0-9_]{0,31}$/.test(code)) {
    return fail(res, '代碼須為小寫英數／底線，且以字母開頭');
  }
  if (db.prepare('SELECT id FROM payment_methods WHERE code = ?').get(code)) {
    return fail(res, '代碼已存在');
  }
  const maxSort = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM payment_methods').get().m;
  const sort = sort_order != null ? Number(sort_order) : Number(maxSort) + 1;
  const r = db.prepare(
    'INSERT INTO payment_methods (code, name, is_enabled, "show", fee_rate, sort_order) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(code, name, Number(is_enabled) ? 1 : 0, Number(show) ? 1 : 0, Number(fee_rate) || 0, sort);
  ok(res, db.prepare('SELECT * FROM payment_methods WHERE id = ?').get(Number(r.lastInsertRowid)));
});
app.put('/api/payment-methods/:id', managerOnly, (req, res) => {
  const db = getDb();
  const pm = db.prepare('SELECT * FROM payment_methods WHERE id = ?').get(req.params.id);
  if (!pm) return fail(res, '支付方式不存在', 404);
  const { name, is_enabled, show, fee_rate } = req.body || {};
  const showVal = show === undefined ? pm.show : (Number(show) ? 1 : 0);
  db.prepare('UPDATE payment_methods SET name = ?, is_enabled = ?, "show" = ?, fee_rate = ? WHERE id = ?')
    .run(name ?? pm.name, is_enabled ?? pm.is_enabled, showVal, fee_rate ?? pm.fee_rate, pm.id);
  ok(res, { updated: true });
});

/* ================= 設定 ================= */
const SETTING_KEYS = ['store_name', 'store_address', 'store_phone', 'receipt_footer',
  'service_fee_rate', 'currency', 'business_mode'];
app.get('/api/settings', (req, res) => {
  ok(res, getSettings(getDb()));
});
app.put('/api/settings', managerOnly, (req, res) => {
  const db = getDb();
  const upsert = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
  for (const k of SETTING_KEYS) {
    if (req.body && req.body[k] != null) upsert.run(k, String(req.body[k]));
  }
  ok(res, getSettings(db));
});

/* ================= 本機列印（Windows / CUPS：依 .env 印表機名稱） ================= */
app.get('/api/printers', async (req, res) => {
  try {
    const status = await getPrintStatus();
    ok(res, status);
  } catch (e) {
    fail(res, e.message || '無法取得印表機列表', 500);
  }
});

app.post('/api/print', async (req, res) => {
  try {
    const body = req.body || {};
    if (!body.html && body.text == null && !body.openDrawer) {
      return fail(res, '請提供 html、text，或 openDrawer');
    }
    if (body.role && !['receipt', 'kitchen', 'bar'].includes(body.role)) {
      return fail(res, 'role 須為 receipt / kitchen / bar');
    }
    const result = await printJob({
      printer: body.printer,
      role: body.role,
      openDrawer: !!body.openDrawer,
      simulate: !!body.simulate,
      html: body.html,
      text: body.text,
      jobName: body.jobName,
      copies: body.copies,
      widthMm: body.widthMm,
    });
    ok(res, result);
  } catch (e) {
    fail(res, e.message || '列印失敗', 500);
  }
});

/** 測試列印：HTML→PDF→送交（simulate=true 時假裝成功、不碰真實印表機） */
app.post('/api/print/test', managerOnly, async (req, res) => {
  try {
    const body = req.body || {};
    const simulate = !!body.simulate;
    const openDrawer = body.openDrawer !== false; // 預設走開錢箱機路徑
    const result = await printJob({
      role: 'receipt',
      openDrawer,
      simulate,
      html: buildTestReceiptHtml(),
      jobName: simulate ? 'POS-test-simulate' : 'POS-test-real',
      widthMm: 80,
    });
    ok(res, result);
  } catch (e) {
    fail(res, e.message || '測試列印失敗', 500);
  }
});

/** 僅列出名稱（輕量） */
app.get('/api/printers/names', async (req, res) => {
  try {
    const printers = await listPrinters();
    ok(res, printers);
  } catch (e) {
    fail(res, e.message || '無法列出印表機', 500);
  }
});

/* ================= 營業日（開市 / 日結） ================= */
function todayYmd() {
  return new Date().toLocaleDateString('sv-SE');
}
function businessDaySummary(db, day) {
  const stats = db.prepare(`SELECT
      COALESCE(SUM(pay_amount), 0) AS total_sales,
      COALESCE(SUM(CASE WHEN payment_method = 'cash' THEN pay_amount ELSE 0 END), 0) AS cash_amount,
      COUNT(*) AS order_count
    FROM orders WHERE business_day_id = ? AND status = 'completed'`).get(day.id);
  const byPayment = db.prepare(`SELECT payment_method, COUNT(*) AS order_count, SUM(pay_amount) AS amount
    FROM orders WHERE business_day_id = ? AND status = 'completed'
    GROUP BY payment_method ORDER BY amount DESC`).all(day.id);
  const opening = Number(day.opening_cash) || 0;
  const cashSales = Number(stats.cash_amount) || 0;
  return {
    ...day,
    total_sales: stats.total_sales,
    cash_amount: cashSales,
    order_count: stats.order_count,
    by_payment: byPayment,
    /** 錢箱應有現金 = 開市現金 + 現金收款 */
    expected_cash: opening + cashSales,
  };
}
app.get('/api/business-days', (req, res) => {
  const db = getDb();
  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.min(5000, Math.max(1, Number(req.query.pageSize || req.query.limit) || 20));
  const businessDate = req.query.business_date ? String(req.query.business_date).slice(0, 10) : '';
  const from = req.query.from ? String(req.query.from).slice(0, 10) : '';
  const to = req.query.to ? String(req.query.to).slice(0, 10) : '';
  const status = req.query.status ? String(req.query.status) : '';

  const where = [];
  const args = [];
  if (/^\d{4}-\d{2}-\d{2}$/.test(businessDate)) {
    where.push('b.business_date = ?');
    args.push(businessDate);
  } else {
    if (/^\d{4}-\d{2}-\d{2}$/.test(from)) {
      where.push('b.business_date >= ?');
      args.push(from);
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      where.push('b.business_date <= ?');
      args.push(to);
    }
  }
  if (['open', 'closed', 'voided'].includes(status)) {
    where.push('b.status = ?');
    args.push(status);
  }
  const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : '';
  const total = Number(db.prepare(`SELECT COUNT(*) AS c FROM business_days b${whereSql}`).get(...args).c) || 0;
  const offset = (page - 1) * pageSize;
  const items = db.prepare(`SELECT b.*, st.name AS cashier_name FROM business_days b
    LEFT JOIN staff st ON st.id = b.cashier_id${whereSql}
    ORDER BY b.id DESC LIMIT ? OFFSET ?`).all(...args, pageSize, offset);
  ok(res, { items, total, page, pageSize });
});
app.get('/api/business-days/current', (req, res) => {
  const db = getDb();
  ok(res, db.prepare(`SELECT * FROM business_days WHERE cashier_id = ? AND status = 'open'
    ORDER BY id DESC LIMIT 1`).get(req.user.id) || null);
});
/** 該收銀員最近一筆營業日（含已日結） */
app.get('/api/business-days/latest', (req, res) => {
  const db = getDb();
  if (!req.user.id) return fail(res, '請先登入', 401);
  ok(res, db.prepare(`SELECT * FROM business_days WHERE cashier_id = ?
    ORDER BY id DESC LIMIT 1`).get(req.user.id) || null);
});
app.post('/api/business-days/open', (req, res) => {
  const db = getDb();
  if (!req.user.id) return fail(res, '請先登入', 401);
  const open = db.prepare(`SELECT * FROM business_days WHERE cashier_id = ? AND status = 'open'`).get(req.user.id);
  if (open) return fail(res, '已有進行中的營業日，請先日結');
  let { opening_cash = 0, business_date } = req.body || {};
  opening_cash = Math.max(0, Number(opening_cash) || 0);
  business_date = String(business_date || todayYmd()).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(business_date)) return fail(res, '營業日格式錯誤');
  db.exec('BEGIN');
  try {
    resetFloorForNewDay(db);
    const r = db.prepare(`INSERT INTO business_days
      (business_date, opening_cash, start_time, cashier_id, status)
      VALUES (?, ?, datetime('now','localtime'), ?, 'open')`)
      .run(business_date, opening_cash, req.user.id);
    db.exec('COMMIT');
    ok(res, db.prepare('SELECT * FROM business_days WHERE id = ?').get(Number(r.lastInsertRowid)));
  } catch (e) {
    db.exec('ROLLBACK');
    return fail(res, e.message || '開市失敗', 500);
  }
});
app.get('/api/business-days/:id/summary', (req, res) => {
  const db = getDb();
  const day = db.prepare(`SELECT b.*, st.name AS cashier_name FROM business_days b
    LEFT JOIN staff st ON st.id = b.cashier_id WHERE b.id = ?`).get(req.params.id);
  if (!day) return fail(res, '營業日不存在', 404);
  if (day.cashier_id !== req.user.id && req.user.role !== 'manager') {
    return fail(res, '無權查看此營業日', 403);
  }
  ok(res, businessDaySummary(db, day));
});
app.post('/api/business-days/:id/close', (req, res) => {
  const db = getDb();
  const day = db.prepare('SELECT * FROM business_days WHERE id = ?').get(req.params.id);
  if (!day) return fail(res, '營業日不存在', 404);
  if (day.cashier_id !== req.user.id && req.user.role !== 'manager') {
    return fail(res, '無權日結此營業日', 403);
  }
  if (day.status === 'closed') return fail(res, '該營業日已日結');
  if (day.status === 'voided') return fail(res, '該營業日已作廢開市');
  const summary = businessDaySummary(db, day);
  const counted = Math.max(0, Number((req.body || {}).counted_cash));
  const countedCash = Number.isFinite(counted) ? counted : null;
  db.exec('BEGIN');
  try {
    db.prepare(`UPDATE business_days SET end_time = datetime('now','localtime'), total_sales = ?,
      cash_amount = ?, order_count = ?, counted_cash = ?, status = 'closed' WHERE id = ?`)
      .run(summary.total_sales, summary.cash_amount, summary.order_count, countedCash, day.id);
    resetFloorForNewDay(db);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    return fail(res, e.message || '日結失敗', 500);
  }
  ok(res, {
    ...db.prepare('SELECT * FROM business_days WHERE id = ?').get(day.id),
    by_payment: summary.by_payment,
    expected_cash: summary.expected_cash,
  });
});
/** 撤銷日結：重新開啟已日結的營業日 */
app.post('/api/business-days/:id/reopen', (req, res) => {
  const db = getDb();
  if (!req.user.id) return fail(res, '請先登入', 401);
  const day = db.prepare('SELECT * FROM business_days WHERE id = ?').get(req.params.id);
  if (!day) return fail(res, '營業日不存在', 404);
  if (day.cashier_id !== req.user.id && req.user.role !== 'manager') {
    return fail(res, '無權撤銷此營業日日結', 403);
  }
  if (day.status !== 'closed') return fail(res, '該營業日未日結，無需撤銷');
  const otherOpen = db.prepare(`SELECT id FROM business_days WHERE cashier_id = ? AND status = 'open' AND id != ?`)
    .get(day.cashier_id, day.id);
  if (otherOpen) return fail(res, '已有進行中的營業日，請先日結後再撤銷');
  db.prepare(`UPDATE business_days SET status = 'open', end_time = NULL WHERE id = ?`).run(day.id);
  ok(res, db.prepare('SELECT * FROM business_days WHERE id = ?').get(day.id));
});
/** 作廢開市：退款本日已結帳訂單、清台，並結束營業日（不可撤銷日結還原） */
app.post('/api/business-days/:id/void-open', (req, res) => {
  const db = getDb();
  if (!req.user.id) return fail(res, '請先登入', 401);
  if (req.user.role !== 'manager') return fail(res, '此操作需要店長權限', 403);
  const day = db.prepare('SELECT * FROM business_days WHERE id = ?').get(req.params.id);
  if (!day) return fail(res, '營業日不存在', 404);
  if (day.status === 'closed') return fail(res, '該營業日已日結，無法作廢開市');
  if (day.status === 'voided') return fail(res, '該營業日已作廢開市');
  if (day.status !== 'open') return fail(res, '僅進行中的營業日可作廢開市');

  const summary = businessDaySummary(db, day);
  db.exec('BEGIN');
  try {
    db.prepare(`UPDATE orders SET status = 'refunded', refunded_at = ?, refund_reason = ?, refunded_by = ?
      WHERE business_day_id = ? AND status = 'completed'`).run(
      nowStr(), '作廢開市', req.user.id, day.id,
    );
    const floor = resetFloorForNewDay(db);
    db.prepare(`UPDATE business_days SET end_time = datetime('now','localtime'), total_sales = ?,
      cash_amount = ?, order_count = ?, status = 'voided' WHERE id = ?`)
      .run(summary.total_sales, summary.cash_amount, summary.order_count, day.id);
    db.exec('COMMIT');
    ok(res, {
      ...db.prepare('SELECT * FROM business_days WHERE id = ?').get(day.id),
      refunded_count: summary.order_count,
      refunded_total: summary.total_sales,
      deleted_drafts: floor.deleted_drafts,
      voided_unpaid: floor.voided_unpaid,
    });
  } catch (e) {
    db.exec('ROLLBACK');
    return fail(res, e.message || '作廢開市失敗', 500);
  }
});

/* ================= 報表 ================= */
app.get('/api/reports/daily', (req, res) => {
  const db = getDb();
  const date = req.query.date || new Date().toLocaleDateString('sv-SE'); // 本地 YYYY-MM-DD
  const summary = db.prepare(`SELECT
      COALESCE(SUM(pay_amount), 0) AS total_sales,
      COALESCE(SUM(discount_amount), 0) AS discount_total,
      COALESCE(SUM(service_fee), 0) AS service_total,
      COUNT(*) AS order_count
    FROM orders WHERE status = 'completed' AND date(created_at) = ?`).get(date);
  const voidCount = db.prepare(`SELECT COUNT(*) AS c FROM orders WHERE status = 'voided' AND date(created_at) = ?`).get(date).c;
  const refundStats = db.prepare(`SELECT COUNT(*) AS cnt, COALESCE(SUM(pay_amount), 0) AS amount
    FROM orders WHERE status = 'refunded' AND date(created_at) = ?`).get(date);
  const byPayment = db.prepare(`SELECT payment_method AS method, COUNT(*) AS cnt, SUM(pay_amount) AS amount
    FROM orders WHERE status = 'completed' AND date(created_at) = ? GROUP BY payment_method`).all(date);
  const byHour = db.prepare(`SELECT strftime('%H', created_at) AS hour, COUNT(*) AS cnt, SUM(pay_amount) AS amount
    FROM orders WHERE status = 'completed' AND date(created_at) = ? GROUP BY hour ORDER BY hour`).all(date);
  const topProducts = db.prepare(`SELECT oi.product_name AS name, SUM(oi.quantity) AS qty,
      SUM(oi.price * oi.quantity) AS amount
    FROM order_items oi JOIN orders o ON o.id = oi.order_id
    WHERE o.status = 'completed' AND date(o.created_at) = ?
    GROUP BY oi.product_name ORDER BY qty DESC, amount DESC LIMIT 10`).all(date);
  const byCategory = db.prepare(`SELECT COALESCE(c.name, '未分類') AS name,
      SUM(oi.price * oi.quantity) AS amount, SUM(oi.quantity) AS qty
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    LEFT JOIN products p ON p.id = oi.product_id
    LEFT JOIN categories c ON c.id = p.category_id
    WHERE o.status = 'completed' AND date(o.created_at) = ?
    GROUP BY c.id ORDER BY amount DESC`).all(date);
  ok(res, {
    date,
    ...summary,
    avg_order: summary.order_count ? Math.round(summary.total_sales / summary.order_count) : 0,
    void_count: voidCount,
    refund_count: refundStats.cnt,
    refund_amount: refundStats.amount,
    by_payment: byPayment,
    by_hour: byHour,
    top_products: topProducts,
    by_category: byCategory,
  });
});
app.get('/api/reports/monthly', (req, res) => {
  const db = getDb();
  const now = new Date();
  const month = req.query.month || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const summary = db.prepare(`SELECT COALESCE(SUM(pay_amount), 0) AS total_sales,
      COALESCE(SUM(discount_amount), 0) AS discount_total, COUNT(*) AS order_count
    FROM orders WHERE status = 'completed' AND strftime('%Y-%m', created_at) = ?`).get(month);
  const daily = db.prepare(`SELECT date(created_at) AS date, COUNT(*) AS orders, SUM(pay_amount) AS sales
    FROM orders WHERE status = 'completed' AND strftime('%Y-%m', created_at) = ?
    GROUP BY date ORDER BY date`).all(month);
  const byCategory = db.prepare(`SELECT COALESCE(c.name, '未分類') AS name, SUM(oi.price * oi.quantity) AS amount
    FROM order_items oi JOIN orders o ON o.id = oi.order_id
    LEFT JOIN products p ON p.id = oi.product_id LEFT JOIN categories c ON c.id = p.category_id
    WHERE o.status = 'completed' AND strftime('%Y-%m', o.created_at) = ?
    GROUP BY c.id ORDER BY amount DESC`).all(month);
  const topProducts = db.prepare(`SELECT oi.product_name AS name, SUM(oi.quantity) AS qty, SUM(oi.price * oi.quantity) AS amount
    FROM order_items oi JOIN orders o ON o.id = oi.order_id
    WHERE o.status = 'completed' AND strftime('%Y-%m', o.created_at) = ?
    GROUP BY oi.product_name ORDER BY amount DESC LIMIT 10`).all(month);
  ok(res, { month, ...summary, daily, by_category: byCategory, top_products: topProducts });
});
/** 菜品銷量排行 + ABC 分析 */
app.get('/api/reports/products', (req, res) => {
  const db = getDb();
  const now = new Date();
  const from = req.query.from || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
  const to = req.query.to || now.toLocaleDateString('sv-SE');
  const rows = db.prepare(`SELECT oi.product_id AS product_id, oi.product_name AS name,
      SUM(oi.quantity) AS qty, SUM(oi.price * oi.quantity) AS revenue
    FROM order_items oi JOIN orders o ON o.id = oi.order_id
    WHERE o.status = 'completed' AND date(o.created_at) BETWEEN ? AND ?
    GROUP BY oi.product_id, oi.product_name ORDER BY revenue DESC`).all(from, to);
  const totalRevenue = rows.reduce((s, r) => s + r.revenue, 0);
  let acc = 0;
  const ranked = rows.map((r, i) => {
    acc += r.revenue;
    const cumPct = totalRevenue ? (acc / totalRevenue) * 100 : 0;
    const grade = cumPct <= 80 ? 'A' : cumPct <= 95 ? 'B' : 'C';
    return { ...r, rank: i + 1, revenue_pct: totalRevenue ? (r.revenue / totalRevenue) * 100 : 0, cum_pct: cumPct, grade };
  });
  ok(res, { from, to, total_revenue: totalRevenue, products: ranked });
});
/** 期間支付方式佔比 */
app.get('/api/reports/payments', (req, res) => {
  const db = getDb();
  const now = new Date();
  const from = req.query.from || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
  const to = req.query.to || now.toLocaleDateString('sv-SE');
  const rows = db.prepare(`SELECT payment_method AS method, COUNT(*) AS cnt, SUM(pay_amount) AS amount
    FROM orders WHERE status = 'completed' AND date(created_at) BETWEEN ? AND ?
    GROUP BY payment_method ORDER BY amount DESC`).all(from, to);
  ok(res, { from, to, payments: rows });
});

/* ================= 系統：備份 / 還原 ================= */
app.post('/api/system/backup', managerOnly, (req, res) => {
  const { dir } = req.body || {};
  const targetDir = dir && dir.trim() ? dir.trim() : path.join(DATA_DIR, 'backups');
  try {
    fs.mkdirSync(targetDir, { recursive: true });
  } catch {
    return fail(res, '無法建立目標資料夾');
  }
  if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
    return fail(res, '目標資料夾不存在');
  }
  const db = getDb();
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* ignore */ }
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const target = path.join(targetDir, `pos-backup-${ts}.db`);
  fs.copyFileSync(DB_PATH, target);
  ok(res, { file: target, size: fs.statSync(target).size });
});
app.get('/api/system/backup/download', (req, res) => {
  const db = getDb();
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* ignore */ }
  res.download(DB_PATH, `pos-backup-${new Date().toISOString().slice(0, 10)}.db`);
});
app.post('/api/system/restore', managerOnly, express.raw({ type: 'application/octet-stream', limit: '500mb' }), (req, res) => {
  if (!req.body || !req.body.length) return fail(res, '請上傳資料庫檔案');
  const tmp = path.join(DATA_DIR, `restore-${Date.now()}.db`);
  fs.writeFileSync(tmp, req.body);
  try {
    const { DatabaseSync } = require('node:sqlite');
    const test = new DatabaseSync(tmp);
    test.prepare('SELECT COUNT(*) AS c FROM products').get();
    test.close();
  } catch {
    safeUnlink(tmp);
    return fail(res, '無效的 POS 資料庫檔案');
  }
  const db = getDb();
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* ignore */ }
  db.close();
  fs.copyFileSync(tmp, DB_PATH);
  safeUnlink(tmp);
  reopenDb();
  ok(res, { restored: true });
});
app.get('/api/system/info', (req, res) => {
  const db = getDb();
  const counts = {};
  for (const t of ['products', 'orders', 'order_items', 'tables', 'staff', 'business_days']) {
    counts[t] = db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c;
  }
  ok(res, {
    db_path: DB_PATH,
    size_bytes: fs.existsSync(DB_PATH) ? fs.statSync(DB_PATH).size : 0,
    counts,
  });
});

/* ================= 靜態託管 =================
 * 開發模式：npm run build 後提供 client/dist（單一 SPA：收銀台 + 後台）
 * 打包模式（Node SEA）：exe 同層的 public/client */
function resolveStaticDir(devRelative, packagedRelative) {
  const candidates = [path.join(__dirname, devRelative), path.join(__dirname, packagedRelative)];
  return candidates.find((p) => fs.existsSync(p)) || null;
}
const clientDist = resolveStaticDir('../../client/dist', 'public/client');
if (clientDist) {
  app.use(express.static(clientDist));
  /* SPA 路由回退（排除 API） */
  app.get(/^(?!\/api).*/, (req, res) => res.sendFile(path.join(clientDist, 'index.html')));
}

app.use((req, res) => {
  if (req.path.startsWith('/api')) return fail(res, '接口不存在', 404);
  res.status(404).send('Not Found');
});

// 統一 JSON 錯誤回應（避免前端解析 HTML 錯誤頁）
app.use((err, req, res, _next) => {
  console.error('[API ERROR]', err.message);
  res.status(500).json({ code: 500, message: '伺服器內部錯誤：' + err.message });
});

app.listen(PORT, () => {
  console.log(`[POS] 本地服務已啟動: http://localhost:${PORT}`);
  console.log(`[POS] 資料庫: ${DB_PATH}`);
});
