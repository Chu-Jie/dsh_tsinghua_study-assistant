/**
 * 诊断式上课的**路径纯函数**单测（2026-12-05 v4）。
 * 运行：node tests/lesson-path.test.js
 *
 * 只测 `resolveLessonPath` / `lessonPathSummary` / `lessonScoreOf` 三个纯函数：
 * 「3 题 → 只走第一个错项那支 2 屏 → 变式 2 题」这条规则是用户拍板的（实际最多 4 屏），
 * 靠渲染探针只能看形状，靠这里才验得住「跳过哪几支、什么时候进第 2 屏、什么时候停」。
 *
 * 载入方式与 client.test.js 同一套（client.js 是浏览器单文件模块，Node 里用最小假环境跑）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const HERE = import.meta.dirname;
const CLIENT_FILE = path.join(HERE, '..', 'client.js');

function createFakeReact() {
  const React = {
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
  return React;
}

/** 只取 internals：不渲染、不注册槽位，够纯函数用。 */
function loadInternals() {
  const context = {
    window: { localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {} } },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URLSearchParams,
    document: {
      head: { appendChild: (node) => node, removeChild: (node) => node },
      createElement: (tag) => ({ tagName: String(tag).toUpperCase(), attributes: {}, isConnected: false, setAttribute(k, v) { this.attributes[k] = v; }, textContent: '' }),
      querySelector: () => null,
    },
    fetch: async () => ({ status: 200, json: async () => ({ ok: true }) }),
  };
  context.window.__ModuleLoader__ = {
    load(registration) {
      context.__exports = registration.factory(() => createFakeReact());
    },
  };
  vm.runInNewContext(fs.readFileSync(CLIENT_FILE, 'utf8'), context, { filename: CLIENT_FILE });
  const half = context.__exports;
  half.apply({
    logger: { info: () => {} },
    slots: { inject: () => () => {}, register: () => () => {} },
    effect: () => () => {},
    get: (name) => {
      if (name === 'sidebarRightTabs') return { register: () => () => {} };
      if (name === 'sidebarRight') return { openTab: () => {} };
      return undefined;
    },
  });
  return half.DESCRIPTORS.internals.lesson;
}

const lesson = loadInternals();

/** vm 里造出来的数组/对象与本 realm 的 Array.prototype 不同，deepStrictEqual 会误报；先过一遍 JSON。 */
const plain = (value) => JSON.parse(JSON.stringify(value));

/** 一节课的夹具：3 道诊断题（定义/条件/用法）+ 3 支 × 2 屏 + 2 道变式。 */
function makeLesson(overrides = {}) {
  const tags = ['定义', '条件', '用法'];
  const items = tags.map((tag, index) => ({
    id: `d${index + 1}`,
    tag,
    stemSource: 'generated',
    stemRef: '',
    question: `第 ${index + 1} 题`,
    options: ['甲', '乙', '丙', '丁'],
    answer: index % 4 === 3 ? 0 : index + 1,
    branch: `b${index + 1}`,
  }));
  const branches = tags.map((tag, index) => ({
    id: `b${index + 1}`,
    forItem: `d${index + 1}`,
    title: `讲${tag}`,
    screens: [1, 2].map((round) => ({
      title: `${tag} 第 ${round} 屏`,
      body: `${tag}的讲法第 ${round} 遍，换一种说法，不许复述。`,
      visual: { kind: 'formula', content: '$x=1$' },
      check: { question: `${tag}${round}`, options: ['甲', '乙', '丙', '丁'], answer: 1, explain: '乙对，其余三个错在各处。' },
    })),
  }));
  return {
    schemaVersion: 4,
    nodeId: 'k_test',
    title: '测试课',
    diagnose: { intro: '先做 3 题。', items },
    branches,
    variants: { items: [1, 2].map((index) => ({ question: `变式 ${index}`, options: ['甲', '乙', '丙', '丁'], answer: 2, explain: '丙对。', stemSource: 'generated' })) },
    takeaways: ['记住一条'],
    plan: {
      importance: 'core',
      difficulty: 'normal',
      branchPlan: tags.map((tag) => ({ tag, why: `在${tag}上最容易错。` })),
      mustCover: [],
      canSkip: [],
      rationale: '定义与用法最易混。',
    },
    ...overrides,
  };
}

/** 诊断作答的快捷构造：`{d1: true, d2: false}` → 条目数组（顺序按夹具）。 */
function diagnoseEntries(flags) {
  return Object.keys(flags).map((id) => ({ itemId: id, choice: 0, correct: flags[id] === true }));
}

test('resolveLessonPath：3 题全对 → 2 屏（诊断 + 变式），不补讲', () => {
  const target = makeLesson();
  const resolved = plain(lesson.path(target, diagnoseEntries({ d1: true, d2: true, d3: true })));
  assert.equal(resolved.allCorrect, true);
  assert.deepEqual(resolved.steps.map((step) => step.type), ['diagnose', 'variant']);
  assert.deepEqual(resolved.wrongTags, []);
  assert.deepEqual(resolved.skipped, []);
});

test('resolveLessonPath：只走第一个错项那一支（d1 错 → b1，不是 b3）', () => {
  const target = makeLesson();
  const resolved = plain(lesson.path(target, diagnoseEntries({ d1: false, d2: true, d3: false })));
  assert.deepEqual(resolved.steps.map((step) => step.type), ['diagnose', 'teach', 'variant']);
  assert.equal(resolved.steps[1].branchId, 'b1');
  assert.equal(resolved.steps[1].round, 1);
  // 其余错项（d3/用法）不许再开一屏，只记进 skipped
  assert.deepEqual(resolved.wrongTags, ['定义', '用法']);
  assert.equal(resolved.skipped.length, 1);
  assert.equal(resolved.skipped[0].tag, '用法');
  assert.equal(resolved.skipped[0].reason, 'limit');
});

test('resolveLessonPath：第一个错项是 d2 → 走 b2（按 forItem 找支，不按顺序猜）', () => {
  const target = makeLesson();
  const resolved = plain(lesson.path(target, diagnoseEntries({ d1: true, d2: false, d3: true })));
  assert.equal(resolved.steps[1].branchId, 'b2');
  assert.equal(resolved.skipped.length, 0);
});

test('resolveLessonPath：补讲第 1 屏答错 → 第 2 屏，共 4 屏（上限）', () => {
  const target = makeLesson();
  const entries = [
    ...diagnoseEntries({ d1: false, d2: true, d3: true }),
    { itemId: 'b1#1', choice: 0, correct: false },
  ];
  const resolved = plain(lesson.path(target, entries));
  assert.deepEqual(resolved.steps.map((step) => `${step.type}${step.round ?? ''}`), ['diagnose', 'teach1', 'teach2', 'variant']);
  assert.equal(resolved.steps.length, 4);
  assert.equal(resolved.skipped.length, 0, '第 2 屏还没答，不该先记 still-wrong');
});

test('resolveLessonPath：补讲第 1 屏答对 → 直接变式（3 屏）', () => {
  const target = makeLesson();
  const entries = [
    ...diagnoseEntries({ d1: false, d2: true, d3: true }),
    { itemId: 'b1#1', choice: 1, correct: true },
  ];
  const resolved = plain(lesson.path(target, entries));
  assert.deepEqual(resolved.steps.map((step) => step.type), ['diagnose', 'teach', 'variant']);
  assert.equal(resolved.steps.length, 3);
});

test('resolveLessonPath：第 2 屏也错 → 仍进变式，跳过项标 still-wrong（不许 loop）', () => {
  const target = makeLesson();
  const entries = [
    ...diagnoseEntries({ d1: false, d2: true, d3: true }),
    { itemId: 'b1#1', choice: 0, correct: false },
    { itemId: 'b1#2', choice: 0, correct: false },
  ];
  const resolved = plain(lesson.path(target, entries));
  assert.deepEqual(resolved.steps.map((step) => step.type), ['diagnose', 'teach', 'teach', 'variant']);
  assert.equal(resolved.skipped.length, 1);
  assert.equal(resolved.skipped[0].reason, 'still-wrong');
  assert.equal(resolved.skipped[0].branchId, 'b1');
});

test('resolveLessonPath：任何情形都不超过 4 屏（出口自检）', () => {
  const target = makeLesson();
  const cases = [
    diagnoseEntries({ d1: true, d2: true, d3: true }),
    diagnoseEntries({ d1: false, d2: false, d3: false }),
    [...diagnoseEntries({ d1: false, d2: true, d3: true }), { itemId: 'b1#1', choice: 0, correct: false }],
    [...diagnoseEntries({ d1: false, d2: true, d3: true }), { itemId: 'b1#1', choice: 0, correct: false }, { itemId: 'b1#2', choice: 0, correct: false }],
  ];
  for (const entries of cases) {
    const resolved = plain(lesson.path(target, entries));
    assert.ok(resolved.steps.length <= 4, `路径超过 4 屏：${resolved.steps.length}`);
  }
});

test('resolveLessonPath：分支缺失不硬造一屏，直接进变式并记 missing-branch', () => {
  const target = makeLesson();
  target.branches = target.branches.filter((branch) => branch.id !== 'b2');
  const resolved = plain(lesson.path(target, diagnoseEntries({ d1: true, d2: false, d3: true })));
  assert.deepEqual(resolved.steps.map((step) => step.type), ['diagnose', 'variant']);
  assert.equal(resolved.skipped.length, 1);
  assert.equal(resolved.skipped[0].reason, 'missing-branch');
});

test('resolveLessonPath：只给诊断结果（没答补讲）→ 停在补讲第 1 屏', () => {
  const target = makeLesson();
  const resolved = plain(lesson.path(target, diagnoseEntries({ d1: false, d2: true, d3: true })));
  assert.deepEqual(resolved.steps.map((step) => step.type), ['diagnose', 'teach', 'variant']);
  assert.equal(resolved.steps[1].round, 1);
});

test('lessonPathSummary：一行说清几屏、补几屏、跳过几处', () => {
  const target = makeLesson();
  const resolved = plain(lesson.path(target, diagnoseEntries({ d1: false, d2: false, d3: true })));
  const line = lesson.pathSummary(resolved);
  assert.match(line, /^共 3 屏/);
  assert.match(line, /补讲 1 屏/);
  assert.match(line, /跳过 1 处/);
  assert.match(lesson.pathSummary(lesson.path(target, diagnoseEntries({ d1: true, d2: true, d3: true }))), /全对，直接变式/);
});

test('lessonScoreOf：诊断 + 变式算分，补讲屏不计分', () => {
  const target = makeLesson();
  const score = plain(lesson.scoreOf(target, { d1: 1, d2: 0, d3: 0, v1: 2, v2: 0 }));
  // d1 answer=1 对、d2 answer=2 错、d3 answer=3 错；变式 answer 都是 2：v1 对、v2 错
  assert.equal(score.diagnose.correct, 1);
  assert.equal(score.diagnose.total, 3);
  assert.equal(score.variants.correct, 1);
  assert.equal(score.variants.total, 2);
  assert.equal(score.correct, 2);
  assert.equal(score.total, 5);
});
