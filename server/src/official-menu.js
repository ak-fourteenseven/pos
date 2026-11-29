/**
 * 新貴香園正式菜單（來源：docs/新貴香園菜單.xlsx）
 * 純資料模組，由 db.js 的種子／遷移程序寫入資料庫。
 */

const SOUP_PRODUCTS = [
  // [name, price, emoji, color, skipGroup]
  ['雲南酸辣', 35, '🍲', '#dc2626', null],
  ['招牌酸麻辣', 35, '🌶️', '#b91c1c', null],
  ['四川麻辣', 35, '🔥', '#ea580c', null],
  ['香濃沙嗲', 35, '🥜', '#a16207', null],
  ['清湯', 35, '🍜', '#16a34a', 'spiciness'], // 清湯不適用辣度
  ['熱拌', 35, '🥢', '#7c2d12', null],
];

const DUMPLING_PRODUCTS = [
  ['淨湯餃10隻', 45, '🥟', '#ca8a04'],
  ['湯餃上海麵(6隻餃子)', 45, '🍜', '#b45309'],
];

// [name, price, emoji, color, customOptionGroup?, customSpecs?]
const SNACK_PRODUCTS = [
  ['黃金墨魚丸', 24, '🦑', '#0891b2', null, null],
  ['香酥茄子', 24, '🍆', '#7c3aed', null, null],
  ['沙嗲雞串', 25, '🍢', '#d97706', null, null],
  ['麻辣牛栢葉', 38, '🥩', '#b91c1c', 'spicy', null],
  ['香蒜/香辣青瓜', 19, '🥒', '#65a30d', 'spicy', null],
  ['川味黃金皮蛋', 26, '🥚', '#a16207', 'spicy', null],
  ['蟹籽芝士球', 24, '🧀', '#eab308', null, null],
  ['爽脆豬耳', 35, '🐷', '#db2777', 'style', null],
  ['椒鹽腐皮角', 28, '🥟', '#ca8a04', null, null],
  ['香炸雞翼', 18, '🍗', '#f59e0b', null, 'chickenWing'],
  ['豬肚絲', 35, '🥓', '#be123c', 'style', null],
  ['蠔油時菜', 16, '🥬', '#16a34a', null, 'vegetable'],
  ['腐乳通菜', 16, '🥬', '#4d7c0f', null, null],
  ['涼拌木耳絲', 19, '🍄', '#78350f', null, null],
  ['豬大腸', 35, '🥓', '#9a3412', 'style', null],
  ['家鄉春卷', 26, '🌯', '#ea580c', null, null],
];

// [name, price, emoji, color, tempMode?]
// tempMode: undefined/'both'（繼承分類）| 'hot' | 'cold'
const DRINK_PRODUCTS = [
  ['奶茶', 7, '🧋', '#b45309'],
  ['檸茶', 7, '🍋', '#65a30d'],
  ['咖啡', 7, '☕', '#92400e'],
  ['鴛鴦', 7, '☕', '#57534e'],
  ['檸水', 7, '🍋', '#84cc16'],
  ['檸蜜', 7, '🍯', '#ca8a04'],
  ['菜蜜', 7, '🍯', '#65a30d'],
  ['華田', 7, '🥤', '#a16207'],
  ['可口可樂', 7, '🥤', '#dc2626', 'cold'],
  ['KTO可樂', 7, '🥤', '#b91c1c', 'cold'],
  ['雪碧', 7, '🥤', '#16a34a', 'cold'],
  ['忌廉', 7, '🥤', '#eab308', 'cold'],
  ['芬達橙', 7, '🍊', '#ea580c', 'cold'],
  ['西柚汽水', 7, '🥤', '#f43f5e', 'cold'],
  ['白桃烏龍', 7, '🍵', '#ec4899', 'cold'],
  ['檸檬茶', 10, '🍋', '#65a30d'],
  ['凍檸七', 10, '🥤', '#84cc16', 'cold'],
  ['凍檸樂', 10, '🥤', '#1f2937', 'cold'],
  ['黑豆漿', 10, '🥛', '#451a03'],
  ['白豆漿', 10, '🥛', '#fef3c7'],
];

/** 飲品分類預設：冷熱皆可（POS 冷熱選擇 UI） */
const DRINK_OPTION_GROUPS = [
  {
    code: 'temperature', name: '冷熱選擇', is_multi: 0, required: 1,
    items: [['熱', 0, 1], ['凍', 0, 0]],
  },
];

/** 單品覆寫：僅熱／僅凍 */
const DRINK_TEMP_OPTION_GROUPS = {
  hot: [{
    code: 'temperature', name: '冷熱選擇', is_multi: 0, required: 1,
    items: [['熱', 0, 1]],
  }],
  cold: [{
    code: 'temperature', name: '冷熱選擇', is_multi: 0, required: 1,
    items: [['凍', 0, 1]],
  }],
};

const SOUP_OPTION_GROUPS = [
  {
    code: 'noodle', name: '麵類', is_multi: 0, required: 1,
    items: [
      ['米線', 0, 1], ['幼薯粉', 0, 0], ['粗薯粉', 0, 0], ['上海麵', 0, 0],
      ['淮山麵', 0, 0], ['米粉', 0, 0], ['烏冬', 2, 0], ['芽菜底', 0, 0],
    ],
  },
  {
    code: 'spiciness', name: '辣度', is_multi: 0, required: 1,
    items: [
      ['唔辣', 0, 1], ['小小辣', 0, 0], ['小辣', 0, 0], ['中小辣', 0, 0],
      ['中辣', 0, 0], ['中大辣', 0, 0], ['大辣', 0, 0], ['勁辣', 0, 0],
    ],
  },
  {
    code: 'topping', name: '配料（可多選）', is_multi: 1, required: 0,
    items: [
      // 7 元配料（24 項）
      ['山根', 7], ['炸魚蛋', 7], ['豬紅', 7], ['蟹柳', 7], ['花生', 7], ['白蘿蔔', 7],
      ['海帶絲', 7], ['韭菜', 7], ['紫菜', 7], ['芫茜', 7], ['豆卜', 7], ['腐竹', 7],
      ['紅腸', 7], ['腸仔', 7], ['芽菜', 7], ['酸菜', 7], ['炸魚片', 7], ['金菇', 7],
      ['黑木耳絲', 7], ['響鈴', 7], ['生菜', 7], ['通菜', 7], ['菜心', 7], ['螺旋藻', 7],
      // 8 元配料（15 項）
      ['午餐肉', 8], ['雞肉', 8], ['冬菇', 8], ['芝士腸', 8], ['牛丸', 8], ['豬潤', 8],
      ['瘦腩肉', 8], ['炸醬', 8], ['墨魚丸', 8], ['貢丸', 8], ['魚皮餃', 8], ['龍蝦丸', 8],
      ['韭菜餃', 8], ['粟米餃', 8], ['豬皮', 8],
      // 9 元配料（9 項）
      ['滷水豬肚', 9], ['滷水豬耳', 9], ['滷水豬大腸', 9], ['日本蟹籽丸', 9], ['魚腐', 9],
      ['牛栢葉', 9], ['腐皮角', 9], ['滷水雞翼尖', 9], ['福州魚丸', 9],
      // 11 元配料（4 項）
      ['肥牛', 11], ['炸雞翼(兩隻)', 11], ['炸豬頸肉', 11], ['炸豬扒', 11],
    ],
  },
];

const DUMPLING_OPTION_GROUPS = [
  {
    code: 'filling', name: '餃子餡料', is_multi: 0, required: 1,
    items: [['韭菜餃', 0, 1], ['粟米餃', 0, 0]],
  },
];

const SNACK_OPTION_GROUPS = {
  spicy: [{
    code: 'flavor_spicy', name: '辣度口味', is_multi: 0, required: 0,
    items: [['小辣', 0, 0], ['中辣', 0, 0], ['大辣', 0, 0]],
  }],
  style: [
    {
      code: 'flavor_style', name: '風味', is_multi: 0, required: 0,
      items: [['滷水', 0, 1], ['麻辣', 0, 0], ['香辣', 0, 0]],
    },
    {
      code: 'flavor_spicy', name: '辣度口味', is_multi: 0, required: 0,
      items: [['小辣', 0, 0], ['中辣', 0, 0], ['大辣', 0, 0]],
    },
  ],
};

const SNACK_SPECS = {
  chickenWing: [['3隻', 0], ['6隻', 17]],   // $18 / $35
  vegetable: [['生菜', 0], ['菜心', 0]],
};

const DRINK_SPECS = ['走甜', '少甜', '多甜', '走冰', '少冰', '多冰'];
const SOUP_SPECS = ['走蔥', '走芫茜', '走蔥花', '走蒜', '走油', '打包', ['加麵', 15]];
const DUMPLING_SPECS = ['走蔥', '走芫茜', '走蔥花', '走蒜', '打包'];

const TIME_SLOTS = [
  ['lunch', '午市', '11:00', '15:00', 0, 3, 1],
  ['teatime', '下午茶', '15:00', '18:00', 1, 0, 0],
  ['dinner', '晚市', '18:00', '23:00', 0, 3, 1],
];

module.exports = {
  SOUP_PRODUCTS, DUMPLING_PRODUCTS, SNACK_PRODUCTS, DRINK_PRODUCTS,
  SOUP_OPTION_GROUPS, DUMPLING_OPTION_GROUPS, SNACK_OPTION_GROUPS, SNACK_SPECS,
  DRINK_OPTION_GROUPS, DRINK_TEMP_OPTION_GROUPS,
  DRINK_SPECS, SOUP_SPECS, DUMPLING_SPECS, TIME_SLOTS,
};
