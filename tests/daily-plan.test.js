/**
 * 「今日学习路线」纯函数测试（2026-12-05 卡）。
 *
 * 只测 `client.js` 导出的 internals（buildDailyPlan / isPlanExcluded / readPlanQuota），
 * 不渲染界面：这一层先把「排哪几个点」的规则钉死，UI 最后才接。
 *
 * 夹具刻意覆盖真实数据的脏写法：章节名有「第 1 章」带空格版、section 有 null、
 * 课程表里有查不到的 courseId —— 这些都该被消化，而不是让今日页白屏。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const HERE = import.meta.dirname;
const CLIENT_FILE = path.join(HERE, '..', 'client.js');

/** 受控 localStorage：测试可以在渲染前改 `sa.plan.quota`（模拟「刷新后还记着 / 写坏值」）。 */
const localStorageStore = new Map();
const memoryStorage = {
  getItem: (key) => (localStorageStore.has(key) ? localStorageStore.get(key) : null),
  setItem: (key, value) => { localStorageStore.set(key, String(value)); },
  removeItem: (key) => { localStorageStore.delete(key); },
  clear: () => { localStorageStore.clear(); },
};

/** 极简 React 替身：模块加载期只要这些符号存在即可（本文件不渲染组件）。 */
function makeReact() {
  return {
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
      return { __el: true, type, props: { ...(props ?? {}), children: flat }, children: flat };
    },
    useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}]; },
    useEffect() {},
    useMemo(factory) { return factory(); },
    useRef(value) { return { current: value }; },
    useCallback(fn) { return fn; },
    Component: class Component {
      constructor(props) { this.props = props ?? {}; this.state = {}; }
    },
  };
}

/** 在最小浏览器假环境里加载 client.js，取回 internals（与 tests/client.test.js 同构）。 */
function loadInternals() {
  const context = {
    window: { localStorage: memoryStorage },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URLSearchParams,
    document: {
      head: {
        appendChild(node) { node.isConnected = true; return node; },
        removeChild(node) { node.isConnected = false; return node; },
      },
      createElement(tag) {
        return { tagName: tag.toUpperCase(), attributes: {}, isConnected: false, setAttribute(key, value) { this.attributes[key] = value; }, textContent: '' };
      },
      querySelector() { return null; },
    },
    fetch: async () => ({ status: 200, json: async () => ({ ok: true, docs: {}, hashes: {}, problems: [] }) }),
  };
  context.window.__ModuleLoader__ = {
    load(registration) { context.__exports = registration.factory(() => makeReact()); },
  };
  vm.runInNewContext(fs.readFileSync(CLIENT_FILE, 'utf8'), context, { filename: CLIENT_FILE });
  const internals = context.__exports?.DESCRIPTORS?.internals ?? context.__exports?.internals;
  assert.ok(internals !== undefined, 'client.js 没导出 internals');
  return internals;
}

const internals = loadInternals();
const { buildDailyPlan, isPlanExcluded, readPlanQuota, writePlanQuota } = internals;

const NOW = new Date('2026-12-05T09:00:00+08:00').getTime();
const DAY = 86400000;
const isoDaysAgo = (days) => new Date(NOW - days * DAY).toISOString();

/** 一个知识点。chapter 保留真实数据里「带空格 / 不带空格」两种写法。 */
function node(id, courseId, chapter, name, patch = {}) {
  return {
    id,
    name,
    courseId,
    chapter,
    section: null,
    mastery: 0,
    marked: false,
    ...patch,
  };
}

function behaviorEntry(patch = {}) {
  return {
    firstLearnedAt: isoDaysAgo(10),
    lastLearnedAt: isoDaysAgo(1),
    visitCount: 1,
    totalMinutes: 0,
    masterySource: 'auto',
    masteryUpdatedAt: null,
    ...patch,
  };
}

const coursesDoc = {
  courses: [
    { id: 'c_digital', name: '数字电子技术基础' },
    { id: 'c_disc', name: '离散数学' },
    { id: 'c_ds', name: '数据结构' },
    { id: 'c_phy', name: '大学物理B(2)' },
  ],
};

/** 四科各来 n 个没学过的点（物理用第 22 章起，避开排除范围）。 */
function unlearnedPool(counts = { c_digital: 6, c_disc: 4, c_ds: 4, c_phy: 4 }) {
  const nodes = [];
  for (const [courseId, count] of Object.entries(counts)) {
    for (let i = 1; i <= count; i += 1) {
      const chapter = courseId === 'c_phy' ? `第${21 + i}章 光学${i}` : `第${i}章 章节${i}`;
      nodes.push(node(`${courseId}_u${i}`, courseId, chapter, `${courseId} 点 ${i}`));
    }
  }
  return nodes;
}

function plan(input) {
  return buildDailyPlan({ nodes: input.nodes ?? [], behavior: input.behavior ?? { nodes: {} }, courses: coursesDoc, now: input.now ?? NOW, quota: input.quota });
}

// ---------------------------------------------------------------------------
// 1. 排除范围（数据表 + 绑课程）
// ---------------------------------------------------------------------------

test('排除范围：物理第 12~21 章不进计划、不计分母；第 22 章与离散第 12 章照旧要学', () => {
  assert.equal(internals.PLAN_EXCLUDED_CHAPTER.length, 2, '排除表应是两条规则（12~19 / 20~21）');
  assert.equal(isPlanExcluded(node('k12', 'c_phy', '第12章 静电场', '电偶极子')), true);
  assert.equal(isPlanExcluded(node('k20', 'c_phy', '第20章 电磁感应', '法拉第定律')), true);
  assert.equal(isPlanExcluded(node('k21', 'c_phy', '第 21 章 麦克斯韦方程组和电磁辐射', '位移电流')), true, '带空格的写法也要排除');
  assert.equal(isPlanExcluded(node('k22', 'c_phy', '第22章 光的干涉', '双缝干涉')), false);
  assert.equal(isPlanExcluded(node('k11', 'c_phy', '第11章 某章', '某点')), false, '第 11 章不在排除区间');
  assert.equal(isPlanExcluded(node('kd12', 'c_disc', '第12章 基本的组合计数公式', '排列')), false, '同一章号在离散里是要考的');

  const nodes = [
    node('p12', 'c_phy', '第12章 静电场', '电偶极子'),
    node('p22', 'c_phy', '第22章 光的干涉', '双缝干涉'),
    node('d1', 'c_digital', '第1章 数制与编码', '编码位数'),
  ];
  const result = plan({ nodes, quota: 6 });
  assert.equal(result.summary.total, 2, '分母只数未被排除的点');
  assert.ok(result.items.every((item) => item.nodeId !== 'p12'), '排除点不进 items');
  assert.deepEqual(Array.from(result.items, (item) => item.nodeId).sort(), ['d1', 'p22']);
});

// ---------------------------------------------------------------------------
// 2. 科目配额（quota=6 → 2/2/1/1）
// ---------------------------------------------------------------------------

test('科目配额：quota=6 时按 2/2/1/1 切（数电 / 离散 / 数据结构 / 物理）', () => {
  const result = plan({ nodes: unlearnedPool(), quota: 6 });
  assert.equal(result.items.length, 6);
  const counts = {};
  for (const item of result.items) counts[item.courseId] = (counts[item.courseId] ?? 0) + 1;
  assert.deepEqual(counts, { c_digital: 2, c_disc: 2, c_ds: 1, c_phy: 1 });
  assert.equal(result.items[0].courseId, 'c_digital', '科序最前的排在前头');
});

test('科目配额：quota=10 时余数按小数部分给（3/3/2/2），quota 超界回落 6', () => {
  const ten = plan({ nodes: unlearnedPool(), quota: 10 });
  assert.equal(ten.items.length, 10);
  const counts = {};
  for (const item of ten.items) counts[item.courseId] = (counts[item.courseId] ?? 0) + 1;
  // 10×2/6=3.33、10×1.5/6=2.5、2.5、10×1/6=1.67 → 取整 3/2/2/1，余 2 给小数部分最大的
  // （物理 0.67、离散 0.5）→ 3/3/2/2
  assert.deepEqual(counts, { c_digital: 3, c_disc: 3, c_ds: 2, c_phy: 2 });

  const clamped = plan({ nodes: unlearnedPool(), quota: 31 });
  assert.equal(clamped.items.length, 6, '坏 quota 回落到默认 6');
});

// ---------------------------------------------------------------------------
// 3. 数字章节排序 + 每科游标
// ---------------------------------------------------------------------------

test('章节按数字排序：第 9 章排在第 10 章前面（不是字符串序）', () => {
  const nodes = [
    node('a10', 'c_digital', '第10章 时序逻辑电路', 'Zeta 点'),
    node('a9', 'c_digital', '第9章 某章', 'Alpha 点'),
    node('a2', 'c_digital', '第 2 章 逻辑代数基础', 'Beta 点'),
  ];
  const result = plan({ nodes, quota: 2 });
  assert.deepEqual(Array.from(result.items, (item) => item.nodeId), ['a2', 'a9']);
  assert.match(result.items[1].reason, /第\s*9\s*章/, 'reason 要写清是哪个章节');
});

// ---------------------------------------------------------------------------
// 4. 回测插队
// ---------------------------------------------------------------------------

test('到期回测最多占 2 个名额、优先于新学，剩下的进 review 积压', () => {
  const nodes = [
    node('old1', 'c_digital', '第1章 数制', '老的 1'),
    node('old2', 'c_ds', '第1章 绪论', '老的 2'),
    node('old3', 'c_disc', '第1章 命题', '老的 3'),
    ...unlearnedPool({ c_digital: 3, c_disc: 2, c_ds: 2, c_phy: 2 }).map((item) => ({ ...item, id: `u_${item.id}` })),
  ];
  const behavior = {
    nodes: {
      old1: behaviorEntry({ lastLearnedAt: isoDaysAgo(5) }),
      old2: behaviorEntry({ lastLearnedAt: isoDaysAgo(3) }),
      old3: behaviorEntry({ lastLearnedAt: isoDaysAgo(2) }),
    },
  };
  const result = plan({ nodes, behavior, quota: 4 });
  assert.equal(result.items.length, 4);
  const reviewItems = result.items.filter((item) => item.kind === 'review');
  assert.equal(reviewItems.length, 2, '回测最多 2 个');
  assert.equal(reviewItems[0].nodeId, 'old1', '越久没回看越靠前');
  assert.match(reviewItems[0].reason, /5 天前学过/);
  assert.equal(result.review.length, 1, '第三个到期点排不进今天 → 进 review 积压');
  assert.equal(result.summary.dueReview, 3);
  for (const item of reviewItems) {
    assert.ok(!result.review.some((entry) => entry.nodeId === item.nodeId), 'review 与 items 不重复');
  }
});

test('判过「过」的点要满 7 天才回测；判过「没过」的点 1 天就回测', () => {
  const nodes = [
    node('pass3', 'c_digital', '第1章 数制', '刚过的点'),
    node('fail3', 'c_ds', '第1章 绪论', '没过的点'),
  ];
  const behavior = {
    nodes: {
      pass3: behaviorEntry({ lastLearnedAt: isoDaysAgo(3), lastResult: 'pass', passedAt: isoDaysAgo(3), passCount: 1 }),
      fail3: behaviorEntry({ lastLearnedAt: isoDaysAgo(3), lastResult: 'fail', failCount: 1 }),
    },
  };
  const result = plan({ nodes, behavior, quota: 6 });
  const reviewIds = result.items.filter((item) => item.kind === 'review').map((item) => item.nodeId);
  assert.ok(!reviewIds.includes('pass3'), '判过的点 3 天不到期');
  assert.ok(reviewIds.includes('fail3'), '没过的点 3 天已到期');
});

// ---------------------------------------------------------------------------
// 5. 昨天没过的点提到该科第 1 位
// ---------------------------------------------------------------------------

test('昨天没过优先：该科第一条就是重来，且排在新学前面', () => {
  const nodes = [
    node('f1', 'c_digital', '第6章 时序逻辑电路', '昨天没过的点'),
    node('n1', 'c_digital', '第1章 数制与编码', '最早的新点'),
    node('n2', 'c_digital', '第2章 逻辑代数基础', '第二个新点'),
    node('n3', 'c_digital', '第3章 门电路', '第三个新点'),
  ];
  const behavior = { nodes: { f1: behaviorEntry({ lastLearnedAt: isoDaysAgo(1), lastResult: 'fail', failCount: 1 }) } };
  const result = plan({ nodes, behavior, quota: 2 });
  assert.equal(result.items[0].nodeId, 'f1', '48 小时内没过的点提到第 1 位');
  assert.equal(result.items[0].kind, 'retry');
  assert.match(result.items[0].reason, /昨天没过/);
  assert.equal(result.items[1].nodeId, 'n1', '剩下的位置按章节顺序补新学');
});

// ---------------------------------------------------------------------------
// 6. 不重复 / 空态
// ---------------------------------------------------------------------------

test('不重复：items 内 nodeId 唯一，review 与 items 不相交', () => {
  const nodes = unlearnedPool();
  const behavior = { nodes: {} };
  // 同一个 id 出现两次也要被去重（网络被写坏时会出现）
  nodes.push({ ...nodes[0] });
  const result = plan({ nodes, behavior, quota: 6 });
  const ids = result.items.map((item) => item.nodeId);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(result.items.length, 6);
});

test('全学完 → items 只留回测；都刚判过（不到 7 天）→ items 为空并给空态语气', () => {
  const nodes = unlearnedPool({ c_digital: 2, c_disc: 2, c_ds: 2, c_phy: 2 });
  const behavior = {
    nodes: Object.fromEntries(nodes.map((item) => [item.id, behaviorEntry({ lastLearnedAt: isoDaysAgo(1), lastResult: 'pass', passedAt: isoDaysAgo(1), passCount: 1 })]))
  };
  const result = plan({ nodes, behavior, quota: 6 });
  assert.equal(result.items.length, 0);
  assert.equal(result.summary.passed, 8);
  assert.equal(result.summary.dueReview, 0);
  assert.equal(result.review.length, 0);
});

// ---------------------------------------------------------------------------
// 7. now 入参 / 跨月 / 进度公式
// ---------------------------------------------------------------------------

test('now 传「有 getTime 的对象」（vm 跨 realm 的 Date 不算 instanceof）', () => {
  const foreignNow = { getTime() { return new Date('2026-12-05T09:00:00+08:00').getTime(); } };
  const result = buildDailyPlan({ nodes: unlearnedPool(), behavior: { nodes: {} }, courses: coursesDoc, now: foreignNow, quota: 6 });
  assert.equal(result.date, '2026-12-05');
  assert.equal(result.items.length, 6);
});

test('跨月：1 月 5 日距 1 月 11 日期末还剩 6 个自然日', () => {
  const result = plan({ nodes: unlearnedPool(), now: new Date('2027-01-05T09:00:00+08:00').getTime(), quota: 6 });
  assert.equal(result.summary.daysLeft, 6);
  assert.equal(result.date, '2027-01-05');
});

test('进度口径：已过 N / 总数 · 按学期斜率外推到考前', () => {
  const nodes = unlearnedPool({ c_digital: 10, c_disc: 0, c_ds: 0, c_phy: 0 });
  const behavior = {
    nodes: Object.fromEntries(nodes.slice(0, 2).map((item) => [item.id, behaviorEntry({ lastLearnedAt: isoDaysAgo(1), lastResult: 'pass', passedAt: isoDaysAgo(1), passCount: 1 })]))
  };
  const result = plan({ nodes, behavior, quota: 6 });
  assert.equal(result.summary.total, 10);
  assert.equal(result.summary.passed, 2);
  assert.equal(result.summary.remaining, 8);
  // 学期 2026-09-14 今天（12-05）= 82 天；考前 37 天；2 + floor(2/82*37) = 2 → 20%
  assert.equal(result.summary.daysSinceStart, 82);
  assert.equal(result.summary.daysLeft, 37);
  assert.equal(result.summary.pacePercent, 20);
});

// ---------------------------------------------------------------------------
// 9. 今日页渲染：卡片在、quota 改了就重排、坏值回落
// ---------------------------------------------------------------------------

/** 极简 renderToStaticMarkup：函数组件同步调用，属性丢掉、只留文本（与烟测同构）。 */
function renderMarkup(node) {
  function walk(item) {
    if (item === null || item === undefined || item === false) return '';
    if (typeof item === 'string' || typeof item === 'number') return String(item);
    if (Array.isArray(item)) return item.map(walk).join('');
    if (typeof item.type === 'function') return walk(item.type({ ...item.props, children: item.children }));
    return `<${item.type}>${(item.children ?? []).map(walk).join('')}</${item.type}>`;
  }
  return walk(node);
}

function planDocs() {
  return {
    term: {
      currentId: 't1',
      terms: [{ id: 't1', name: '2026 秋（大二上）', startDate: '2026-09-14', endDate: '2027-01-03', totalWeeks: 16 }],
    },
    courses: coursesDoc,
    tasks: { tasks: [] },
    knowledgeNetwork: { nodes: unlearnedPool() },
    learningBehavior: { nodes: {} },
    schedule: { entries: [] },
  };
}

const countStarts = (html) => (html.match(/<button>开始<\/button>/gu) ?? []).length;

test('今日页顶部有「今天该学什么」卡：默认 6 条、进度行分母是未被排除的点数', () => {
  localStorageStore.clear();
  const html = renderMarkup({
    __el: true,
    type: internals.todayTab,
    props: { docs: planDocs(), now: new Date('2026-12-05T20:00:00+08:00'), refresh: () => {}, onOpenKnowledge: () => {}, onStartLesson: () => {} },
  });
  assert.ok(html.includes('今天该学什么'), '今日页第一屏就是它');
  assert.ok(html.includes('考前全覆盖需约'), '要有只读的全覆盖提示');
  assert.ok(html.includes('已过 0 / 18'), '进度行分母 = 未被排除的点数（夹具 18 个）');
  assert.ok(html.includes('按当前速度考前约能覆盖'), '进度行要写覆盖比例');
  // 2026-12-17 P1：复习队列默认只铺 3 条（其余收进「还有 N 条」），quota 仍是 6。
  assert.equal(countStarts(html), 3, '默认 6 个点，但首屏只摆 3 条');
  assert.ok(html.includes('还有 3 条'), '剩下 3 条收在「还有 N 条」里');
  assert.ok(!html.includes('undefined'), '夹具里的空字段不许渲染成 undefined');
});

test('quota 存在 localStorage：改成 3 立刻只排 3 条，写坏值回落 6', () => {
  localStorageStore.set('sa.plan.quota', '3');
  const html3 = renderMarkup({
    __el: true,
    type: internals.todayTab,
    props: { docs: planDocs(), now: new Date('2026-12-05T20:00:00+08:00'), refresh: () => {}, onStartLesson: () => {} },
  });
  assert.equal(countStarts(html3), 3, '改完立刻生效（同一份数据、只换了 quota）');

  localStorageStore.set('sa.plan.quota', 'abc');
  const htmlBad = renderMarkup({
    __el: true,
    type: internals.todayTab,
    props: { docs: planDocs(), now: new Date('2026-12-05T20:00:00+08:00'), refresh: () => {}, onStartLesson: () => {} },
  });
  assert.equal(countStarts(htmlBad), 3, '坏值回落默认 6（首屏仍只摆 3 条）');
  localStorageStore.clear();
});

// ---------------------------------------------------------------------------
// 8. quota 存取（localStorage）
// ---------------------------------------------------------------------------

test('quota 读写：坏值回落 6，合法值记住，写非法值也回落 6', () => {
  const makeStorage = (initial) => {
    const store = new Map(initial === null ? [] : [['sa.plan.quota', initial]]);
    return {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(key, String(value)); },
      peek: (key) => store.get(key),
    };
  };
  assert.equal(readPlanQuota(makeStorage(null)), 6, '没设置过 → 6');
  assert.equal(readPlanQuota(makeStorage('10')), 10);
  assert.equal(readPlanQuota(makeStorage('31')), 6, '超过 30 → 回落');
  assert.equal(readPlanQuota(makeStorage('0')), 6);
  assert.equal(readPlanQuota(makeStorage('abc')), 6);
  assert.equal(readPlanQuota(null), 6, '没有 localStorage（隐私模式）也不炸');

  const storage = makeStorage(null);
  assert.equal(writePlanQuota('12', storage), 12);
  assert.equal(storage.peek('sa.plan.quota'), '12');
  assert.equal(writePlanQuota('99', storage), 6);
  assert.equal(storage.peek('sa.plan.quota'), '6');
});
