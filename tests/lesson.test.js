/**
 * 「上课」后端纯逻辑与缓存的单元测试（2026-12-02 C 路线第一版；2026-12-03 v2 内容升级；
 * 2026-12-04 v3 备课方案 + 屏数自定）。
 * 运行：npm test
 *
 * 红线：**不联网**。模型调用一律用注入的假 `chat`；缓存读写只在临时目录里。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { promises as fs } from 'node:fs';

import {
  LESSON_BODY_HINT_MAX,
  LESSON_BODY_HINT_MIN,
  LESSON_CHECK_OPTIONS,
  LESSON_DIR_NAME,
  LESSON_MAX_SCREENS,
  LESSON_MIN_EXPLAIN,
  LESSON_MIN_SCREENS,
  LESSON_PLAN_MAX_TOKENS,
  LESSON_RETELL_KEEP,
  LESSON_SCHEMA_VERSION,
  LESSON_TOTAL_BODY_MAX,
  appendLessonRetell,
  buildLesson,
  composeLessonMessages,
  composeLessonNote,
  composeLessonPlanMessages,
  composeRetellMessages,
  extractLessonJson,
  extractLessonPlan,
  extractRetellBody,
  lessonCachePath,
  lessonFingerprint,
  lessonMinAskScreens,
  lessonMinVisualScreens,
  normalizeLesson,
  normalizeLessonPlan,
  normalizeTexDelimiters,
  readLesson,
  updateLessonLastRun,
  writeLesson,
} from '../lib/lesson.js';
import { makeTempDir, removeTempDir } from './_tmpdir.js';

/** 12 屏各不相同的开头（2026-12-04 卡：同一 opener 最多 3 屏，所以夹具不能每屏同一句）。 */
const BODY_LEADS = [
  '先看一个具体例子',
  '再回到定义本身',
  '把上一屏的结论收一收',
  '现在把符号换成数字',
  '换个角度看同一件事',
  '把容易混的两件事分开',
  '这一步要算一次总数',
  '先记住结论再来推',
  '把结构画出来才看得清',
  '用一个小表对照着看',
  '把条件逐条核对一遍',
  '最后走一遍完整流程',
];

/** 一屏最小合法讲稿（v2：body ≥150 字，不然算敷衍；v3 起开头按屏次换，避免撞 opener）。 */
const BODY_TAIL = '看一个四个元素的小例子：改数组里的元素，秩却没变；再把这一屏要解决的核心说清楚——'
  + '秩数的是「前面有几个」，不是「里面装了什么」。正因为只看前驱，所以元素值改了也不动秩；'
  + '也正因为数的是个数，它永远不可能超过数组长度。把这一条咬住，后面判环、判重都能省一半力气。'
  + '上课时先别急着记公式，拿一个四个元素的例子手数一遍：第 1 位前面没人记 0，第 2 位前面只有第 1 位记 1，'
  + '数完再回头看定义，你会发现定义里每个字都在说同一件事——只数前面，不看内容。';

function makeBody(index) {
  return `${BODY_LEADS[index % BODY_LEADS.length]}。${BODY_TAIL}`;
}

/** 一道题的合格解析（v2：≥40 字）。 */
const EXPLAIN = '秩按定义数的是前驱个数，所以改元素值不影响秩；把秩当成元素值会直接误判，按数组长度算也不对，'
  + '因为长度只说明最多能有几个前驱，不等于这一位真有那么多。';

/** 5 种可视化轮着来：12 屏里自然有 6 屏是真图（≥3 屏的硬要求）。 */
function makeVisual(index) {
  const slot = index % 5;
  if (slot === 0) return { kind: 'formula', content: '$r_i = |\\{j \\mid j < i\\}|$' };
  if (slot === 1) {
    return { kind: 'table', content: '| 操作 | 对秩的影响 |\n| --- | --- |\n| 改元素值 | 不变 |\n| 加前驱 | +1 |' };
  }
  if (slot === 2) {
    return {
      kind: 'diagram',
      data: {
        nodes: [{ id: 'n1', label: '下标 i' }, { id: 'n2', label: '数前驱' }, { id: 'n3', label: '得秩' }],
        edges: [{ from: 'n1', to: 'n2', label: '只看 j<i' }, { from: 'n2', to: 'n3', label: '计数' }],
      },
    };
  }
  if (slot === 3) {
    return { kind: 'chart', data: { type: 'bar', labels: ['i=1', 'i=2', 'i=3', 'i=4'], values: [0, 1, 1, 2] } };
  }
  return {
    kind: 'plot',
    data: { points: [[1, 0], [2, 1], [3, 1], [4, 2], [5, 3]], xLabel: '下标 i', yLabel: '秩' },
  };
}

function makeScreen(index) {
  const screen = {
    title: `第 ${index + 1} 屏｜把秩讲清楚`,
    body: makeBody(index),
    visual: makeVisual(index),
    check: {
      question: `第 ${index + 1} 屏里，秩到底数的是什么？`,
      options: ['元素的值', '前驱个数', '数组长度', '元素的个数'],
      answer: index % 4,
      explain: EXPLAIN,
    },
  };
  // 前 5 屏「先问后讲」（至少 4 屏的硬要求）；选项 4 个、每个 4~20 字
  if (index < 5) {
    screen.ask = {
      question: '改了元素的值，秩会跟着变吗？',
      options: ['会，把秩当成值就变', '不会，秩只看前驱个数', '把秩当成长度来数', '因为向量比大小'],
      hint: '想想秩数的到底是什么',
    };
  }
  return screen;
}

/** 一份合法的课（v3 默认按下限 5 屏；具体几屏由方案定，测试里想几屏就传几屏）。 */
function makeRawLesson(screens = LESSON_MIN_SCREENS, patch = {}) {
  return {
    version: 1,
    nodeId: 'k_demo',
    title: '向量的秩：一节课',
    goals: ['能说出秩的定义', '能区分秩与下标'],
    screens: Array.from({ length: screens }, (_, index) => makeScreen(index)),
    summary: { takeaways: ['秩是前驱个数'], nextNodes: ['k_next'] },
    ...patch,
  };
}

/**
 * 一份合法的**备课方案**：screens 与 outline 一一对应。
 *
 * mustDo 轮着来（derive / numbers / contrast / derive），既满足「none ≤ 2」，也不至于全是纯陈述。
 */
function makeRawPlan(screens = LESSON_MIN_SCREENS, patch = {}) {
  const mustDoCycle = ['derive', 'numbers', 'contrast', 'derive'];
  return {
    importance: 'core',
    difficulty: 'normal',
    screens,
    outline: Array.from({ length: screens }, (_, index) => ({
      title: `第 ${index + 1} 屏｜把秩讲清楚`,
      goal: `能说出第 ${index + 1} 屏要解决的核心问题`,
      mustDo: mustDoCycle[index % mustDoCycle.length],
    })),
    mustCover: ['秩的定义', '秩只看前驱'],
    canSkip: ['向量叫法'],
    rationale: `材料只够讲 ${screens} 屏，按它讲透`,
    ...patch,
  };
}

/** 把课 + 方案一起过一遍 normalizeLesson（缓存读侧要求 v3 的课必须带方案）。 */
function makeLessonFixture(screens = 12, metaPatch = {}) {
  return normalizeLesson(makeRawLesson(screens), {
    nodeId: 'k_demo',
    plan: makeRawPlan(screens),
    ...metaPatch,
  });
}

/** 假模型：按队列依次返回，记录每次调用的 messages 方便断言。 */
function makeChat(responses) {
  const calls = [];
  const chat = async (input) => {
    calls.push(input);
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    return typeof next === 'function' ? next(input) : next;
  };
  return { chat, calls };
}

/**
 * 两段式假模型（v3）：按 system prompt 分辨「备课方案」与「讲义」两段，各记各的次数。
 *
 * `plan` 给对象或函数（第几次方案调用 → 返回值）；`lessons` 是讲义队列（第 1 次取 [0]，重试往后取，用完就停在最后一条）。
 */
function makeStageChat({ plan = makeRawPlan(12), lessons = [] } = {}) {
  const calls = [];
  let planCount = 0;
  let lessonCount = 0;
  const chat = async (input) => {
    calls.push(input);
    const isPlan = String(input?.messages?.[0]?.content ?? '').includes('先备课');
    if (isPlan) {
      planCount += 1;
      const item = typeof plan === 'function' ? plan(planCount, input) : plan;
      // 直接给方案对象也行（这里包成模型回包）；给 null 是在模拟「通道没通」
      if (item === undefined) return { content: JSON.stringify(makeRawPlan(12)) };
      if (item !== null && typeof item === 'object' && typeof item.content !== 'string' && Array.isArray(item.outline)) {
        return { content: JSON.stringify(item) };
      }
      return item;
    }
    lessonCount += 1;
    const index = Math.min(lessonCount - 1, Math.max(0, (Array.isArray(lessons) ? lessons.length : 1) - 1));
    const item = Array.isArray(lessons) ? lessons[index] : lessons;
    return typeof item === 'function' ? item(input) : item;
  };
  return { chat, calls, counts: () => ({ plan: planCount, lesson: lessonCount }) };
}

test('normalizeLesson：12 屏合法课原样收下，写入 schemaVersion 与指纹', () => {
  const result = normalizeLesson(makeRawLesson(12), {
    nodeId: 'k_demo',
    fingerprint: '2|2026-11-23T23:50:50+08:00|10163',
    generatedAt: '2026-12-02T12:00:00.000Z',
    model: 'group/wb',
  });
  assert.equal(result.ok, true);
  const lesson = result.lesson;
  assert.equal(lesson.version, 1);
  assert.equal(lesson.schemaVersion, LESSON_SCHEMA_VERSION);
  assert.equal(lesson.nodeId, 'k_demo');
  assert.equal(lesson.screens.length, 12);
  assert.equal(lesson.screens[0].check.answer, 0, 'answer 必须保持 0 基下标，不能自作主张 +1');
  assert.equal(lesson.screens[1].check.answer, 1);
  assert.deepEqual(lesson.summary, { takeaways: ['秩是前驱个数'], nextNodes: ['k_next'] });
  assert.equal(lesson.fingerprint, '2|2026-11-23T23:50:50+08:00|10163');
  assert.equal(lesson.model, 'group/wb');
  assert.equal(lesson.generatedAt, '2026-12-02T12:00:00.000Z');
  assert.equal(lesson.screens[0].ask.question, '改了元素的值，秩会跟着变吗？', 'ask 要原样留下（先问后讲）');
});

test('normalizeLesson：5 屏课能过（v3 屏数下限 5，配额随屏数缩放）', () => {
  const result = normalizeLesson(makeRawLesson(5), { nodeId: 'k_demo' });
  assert.equal(result.ok, true, result.detail);
  assert.equal(result.lesson.screens.length, 5);
  assert.equal(lessonMinAskScreens(5), 2);
  assert.equal(lessonMinVisualScreens(5), 3, '5 屏要有 3 屏真图（ceil(5/2)）');
});

test('normalizeLesson：屏数必须在 5~16，少一屏多一屏都拒收', () => {
  const tooFew = normalizeLesson(makeRawLesson(LESSON_MIN_SCREENS - 1), { nodeId: 'k_demo' });
  assert.equal(tooFew.ok, false);
  assert.match(tooFew.detail, new RegExp(`${LESSON_MIN_SCREENS - 1} 屏`));
  const tooMany = normalizeLesson(makeRawLesson(LESSON_MAX_SCREENS + 1), { nodeId: 'k_demo' });
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.detail, new RegExp(`${LESSON_MAX_SCREENS + 1} 屏`));
});

test('normalizeLesson：answer 只认 0 基下标，越界 / 非整数直接拒收', () => {
  const outOfRange = makeRawLesson(12);
  outOfRange.screens[0].check.answer = 4;
  const result = normalizeLesson(outOfRange, { nodeId: 'k_demo' });
  assert.equal(result.ok, false);
  assert.match(result.detail, /越界/);

  const notInteger = makeRawLesson(12);
  notInteger.screens[0].check.answer = '1';
  const bad = normalizeLesson(notInteger, { nodeId: 'k_demo' });
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /不是整数/);
});

test('normalizeLesson：formula 的 \\( \\) / \\[ \\] 归一成 $…$，没有美元符号就拒收', () => {
  assert.equal(normalizeTexDelimiters('公式 \\(a+b\\) 与 \\[c=d\\]'), '公式 $a+b$ 与 $$c=d$$');
  const ok = makeRawLesson(12);
  ok.screens[0].visual.content = '\\(r = 3\\)';
  const result = normalizeLesson(ok, { nodeId: 'k_demo' });
  assert.equal(result.ok, true);
  assert.equal(result.lesson.screens[0].visual.content, '$r = 3$');

  const bad = makeRawLesson(12);
  bad.screens[0].visual = { kind: 'formula', content: 'r = 3' };
  const rejected = normalizeLesson(bad, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /没有用 \$/);
});

test('normalizeLesson：list / none 从白名单消失，见到就判错（不是警告放行）', () => {
  const asList = makeRawLesson(12);
  asList.screens[0].visual = { kind: 'list', content: '- 第一点\n- 第二点' };
  const rejectedList = normalizeLesson(asList, { nodeId: 'k_demo' });
  assert.equal(rejectedList.ok, false, 'list 必须被拒收 —— 用户抱怨的就是项目符号堆');
  assert.match(rejectedList.detail, /visual\.list 已禁用/);
  assert.match(rejectedList.detail, /diagram\/chart\/plot/);

  const asNone = makeRawLesson(12);
  asNone.screens[0].visual = { kind: 'none', content: '' };
  const rejectedNone = normalizeLesson(asNone, { nodeId: 'k_demo' });
  assert.equal(rejectedNone.ok, false, 'none 也禁用：没图就是没讲清');
  assert.match(rejectedNone.detail, /visual\.none 已禁用/);

  // 连「只给内容、没写 kind」的项目符号串也不许兜底成 list
  const bullets = makeRawLesson(12);
  bullets.screens[0].visual = '- 甲\n- 乙';
  const rejectedBullets = normalizeLesson(bullets, { nodeId: 'k_demo' });
  assert.equal(rejectedBullets.ok, false);
  assert.match(rejectedBullets.detail, /已禁用/);
});

test('normalizeLesson：visual 缺 kind 时按内容兜底（表格 / 公式），并保留 kind', () => {
  const lesson = makeRawLesson(12);
  lesson.screens[0].visual = '| 操作 | 代价 |\n| --- | --- |\n| 取秩 | O(1) |';
  lesson.screens[1].visual = { content: '$O(1)$' };
  const result = normalizeLesson(lesson, { nodeId: 'k_demo' });
  assert.equal(result.ok, true);
  assert.equal(result.lesson.screens[0].visual.kind, 'table');
  assert.equal(result.lesson.screens[1].visual.kind, 'formula');
});

test('normalizeLesson：diagram 要自洽（端点必须存在、节点 2~8、边 1~10）', () => {
  const ok = makeRawLesson(12);
  const result = normalizeLesson(ok, { nodeId: 'k_demo' });
  assert.equal(result.ok, true);
  const diagram = result.lesson.screens[2].visual;
  assert.equal(diagram.kind, 'diagram');
  assert.equal(diagram.data.nodes.length, 3);
  assert.equal(diagram.data.edges.length, 2);
  assert.equal(diagram.data.edges[0].label, '只看 j<i');

  const dangling = makeRawLesson(12);
  dangling.screens[0].visual = {
    kind: 'diagram',
    data: { nodes: [{ id: 'a', label: '甲' }, { id: 'b', label: '乙' }], edges: [{ from: 'a', to: 'c' }] },
  };
  const danglingResult = normalizeLesson(dangling, { nodeId: 'k_demo' });
  assert.equal(danglingResult.ok, false);
  assert.match(danglingResult.detail, /引用了不存在的节点/);

  const selfLoop = makeRawLesson(12);
  selfLoop.screens[0].visual = {
    kind: 'diagram',
    data: { nodes: [{ id: 'a', label: '甲' }, { id: 'b', label: '乙' }], edges: [{ from: 'a', to: 'a' }] },
  };
  const selfLoopResult = normalizeLesson(selfLoop, { nodeId: 'k_demo' });
  assert.equal(selfLoopResult.ok, false);
  assert.match(selfLoopResult.detail, /首尾同一个节点/);
});

test('normalizeLesson：chart 的 labels 必须 2~8 个且与 values 等长', () => {
  const bad = makeRawLesson(12);
  bad.screens[0].visual = { kind: 'chart', data: { type: 'bar', labels: ['甲', '乙'], values: [1] } };
  const rejected = normalizeLesson(bad, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /不等长/);

  const line = makeRawLesson(12);
  line.screens[0].visual = { kind: 'chart', data: { type: 'line', labels: ['甲', '乙', '丙'], values: [1, 2, 3] } };
  const result = normalizeLesson(line, { nodeId: 'k_demo' });
  assert.equal(result.ok, true);
  assert.equal(result.lesson.screens[0].visual.data.type, 'line');
  assert.deepEqual(result.lesson.screens[0].visual.data.values, [1, 2, 3]);
});

test('normalizeLesson：plot 的 x 必须严格递增、点 5~60 个', () => {
  const unsorted = makeRawLesson(12);
  unsorted.screens[0].visual = {
    kind: 'plot',
    data: { points: [[1, 1], [3, 2], [2, 3], [4, 4], [5, 5]] },
  };
  const rejected = normalizeLesson(unsorted, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /严格递增/);

  const few = makeRawLesson(12);
  few.screens[0].visual = { kind: 'plot', data: { points: [[1, 1], [2, 2]] } };
  const rejectedFew = normalizeLesson(few, { nodeId: 'k_demo' });
  assert.equal(rejectedFew.ok, false);
  assert.match(rejectedFew.detail, /5~60 个/);
});

test('normalizeLesson：带 ask 的屏数随屏数缩放，少于下限就拒收', () => {
  const noAsk = makeRawLesson(12);
  noAsk.screens.forEach((screen) => { delete screen.ask; });
  const rejected = normalizeLesson(noAsk, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, new RegExp(`至少 ${lessonMinAskScreens(12)} 屏`));
  assert.match(rejected.detail, /12 屏的课/);

  const twoOptions = makeRawLesson(12);
  twoOptions.screens[0].ask = { question: '是吗？', options: ['会变', '不会变'] };
  const rejectedOption = normalizeLesson(twoOptions, { nodeId: 'k_demo' });
  assert.equal(rejectedOption.ok, false);
  assert.match(rejectedOption.detail, /ask\.options 是 2 个/);
  assert.match(rejectedOption.detail, /要求 3~4 个/);

  const fiveOptions = makeRawLesson(12);
  fiveOptions.screens[0].ask = {
    question: '是吗？',
    options: ['会变的', '不会变的', '看情况吧', '说不清楚', '还有这种'],
  };
  assert.equal(normalizeLesson(fiveOptions, { nodeId: 'k_demo' }).ok, false);

  const shortOption = makeRawLesson(12);
  shortOption.screens[0].ask = {
    question: '是吗？',
    options: ['会变色', '不会', '看情况吧', '说不清楚'],
  };
  const rejectedShort = normalizeLesson(shortOption, { nodeId: 'k_demo' });
  assert.equal(rejectedShort.ok, false, '3 个字的选项等于没问');
  assert.match(rejectedShort.detail, /要求每个 4~20 字/);

  const longOption = makeRawLesson(12);
  longOption.screens[0].ask = {
    question: '是吗？',
    options: ['会变的啊', '不会变的', '看情况吧', '啊'.repeat(21)],
  };
  const rejectedLong = normalizeLesson(longOption, { nodeId: 'k_demo' });
  assert.equal(rejectedLong.ok, false);
  assert.match(rejectedLong.detail, new RegExp(`是 21 字`));
});

test('normalizeLesson：ask 选项命中凑数词表就判错（背名字/画小人/颜色…）', () => {
  const banned = makeRawLesson(12);
  banned.screens[0].ask = {
    question: '这一节为什么值得单独学？',
    options: ['为了定量计算', '为了背名字', '为了画小人', '为了考试'],
  };
  const rejected = normalizeLesson(banned, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false, '凑数选项必须判错，不能只警告');
  assert.match(rejected.detail, /凑数词/);
  assert.match(rejected.detail, /背名字/);

  const green = makeRawLesson(12);
  green.screens[0].ask = {
    question: '改了元素的值，秩会跟着变吗？',
    options: ['会，元素的值变了就变', '不会，秩只看前驱个数', '把秩当成长度来数', '因为向量比大小'],
  };
  assert.equal(normalizeLesson(green, { nodeId: 'k_demo' }).ok, true, '正常选项要放行');
});

test('normalizeLesson：ask 选项要接地（≥2 个与 pitfalls/keywords 有 ≥2 字公共子串）', () => {
  const meta = { nodeId: 'k_demo', pitfalls: ['把秩当成元素的值'], keywords: ['秩', '向量'] };

  const unrelated = makeRawLesson(12);
  unrelated.screens[0].ask = {
    question: '改了元素的值，秩会跟着变吗？',
    options: ['会，值变了秩就变', '不会，秩只看前驱', '按数组长度来算', '以上说法都对'],
  };
  const rejected = normalizeLesson(unrelated, meta);
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /ask 的干扰项不像真实误区/);

  const grounded = makeRawLesson(12);
  grounded.screens[0].ask = {
    question: '改了元素的值，秩会跟着变吗？',
    options: ['会，元素的值变了就变', '不会，秩只看前驱个数', '把秩当成长度来数', '因为向量比大小'],
  };
  const accepted = normalizeLesson(grounded, meta);
  assert.equal(accepted.ok, true, '两个选项咬住易错/关键词就够了');
  assert.equal(accepted.lesson.screens[0].ask.options.length, 4);

  // 老调用不传 pitfalls/keywords 时不判接地性（新增字段必须可选）
  assert.equal(normalizeLesson(unrelated, { nodeId: 'k_demo' }).ok, true);
});

test('normalizeLesson：同一 opener（前 8 字）超过 3 屏就判错，过渡句不能套模板', () => {
  const same = makeRawLesson(12);
  same.screens.forEach((screen) => { screen.body = `很多人会说这题只要记住结论；其实要先看关系。${BODY_TAIL}`; });
  const rejected = normalizeLesson(same, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /同一个开头/);
  assert.match(rejected.detail, /11 屏|12 屏/);

  const template = makeRawLesson(12);
  template.screens.forEach((screen, index) => {
    screen.body = `${BODY_LEADS[index]}。很多人会说这步只要背结论；其实不是。${BODY_TAIL}`;
  });
  const rejectedTemplate = normalizeLesson(template, { nodeId: 'k_demo' });
  assert.equal(rejectedTemplate.ok, false, '「很多人会说」超过 3 屏也要判错');
  assert.match(rejectedTemplate.detail, /很多人会说/);

  const green = makeRawLesson(12);
  for (let index = 0; index < 3; index += 1) {
    green.screens[index].body = `很多人会说这里只要记住公式；其实要先看关系。${BODY_TAIL}`;
  }
  const accepted = normalizeLesson(green, { nodeId: 'k_demo' });
  assert.equal(accepted.ok, true, '3 屏以内是正常语气，不该判错');
});

test('buildLesson：point 的 pitfalls/keywords/formulas 会进 meta（ask 不接地直接判错）', async () => {
  const unrelated = makeRawLesson(12);
  for (let index = 0; index < 5; index += 1) {
    unrelated.screens[index].ask.options = ['会，值变了秩就变', '不会，秩只看前驱', '按数组长度来算', '以上说法都对'];
  }
  const fake = makeStageChat({
    plan: makeRawPlan(12),
    lessons: [{ content: JSON.stringify(unrelated) }],
  });
  const built = await buildLesson({
    point: {
      id: 'k_demo',
      title: 'x',
      explain: 'y'.repeat(100),
      pitfalls: ['把秩当成元素的值'],
      keywords: ['秩', '向量'],
      formulas: [{ tex: 'a' }],
    },
    node: { id: 'k_demo' },
    chat: fake.chat,
  });
  assert.equal(built.ok, false, 'material 里的 pitfalls 必须真的参与校验，不能只在单测里传');
  assert.equal(built.error, 'lesson-invalid');
  assert.match(built.detail, /ask 的干扰项不像真实误区/);
  const counts = fake.counts();
  assert.equal(counts.plan, 1, '方案一次就合格');
  assert.equal(counts.lesson, 2, '讲义不合格要重试一次');
});

test('normalizeLesson：公式 ≥2 条的知识点必须有一屏 chart/plot', () => {
  const meta = {
    nodeId: 'k_demo',
    formulas: [{ tex: 'q = ne' }, { tex: 'F = kq1q2/r^2' }],
  };

  const noCurve = makeRawLesson(12);
  noCurve.screens.forEach((screen, index) => {
    screen.visual = {
      kind: 'diagram',
      data: {
        nodes: [{ id: 'n1', label: `甲${index}` }, { id: 'n2', label: '乙' }],
        edges: [{ from: 'n1', to: 'n2' }],
      },
    };
  });
  const rejected = normalizeLesson(noCurve, meta);
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /2 条公式/);
  assert.match(rejected.detail, /chart\/plot/);

  const withPlot = makeRawLesson(12);
  withPlot.screens[3].visual = {
    kind: 'plot',
    data: { points: [[1, 1], [2, 2], [3, 3], [4, 4], [5, 5]], xLabel: 'n', yLabel: 'q' },
  };
  const accepted = normalizeLesson(withPlot, meta);
  assert.equal(accepted.ok, true, '有一屏 plot 就够');

  // 只有 1 条公式不强制（模拟旧知识点）
  assert.equal(normalizeLesson(noCurve, { nodeId: 'k_demo', formulas: [{ tex: 'q = ne' }] }).ok, true);
});


test('normalizeLesson：每题必须恰好 4 个选项，explain ≥40 字', () => {
  const threeOptions = makeRawLesson(12);
  threeOptions.screens[0].check.options = ['甲', '乙', '丙'];
  const rejected = normalizeLesson(threeOptions, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, new RegExp(`要求恰好 ${LESSON_CHECK_OPTIONS} 个`));

  const shortExplain = makeRawLesson(12);
  shortExplain.screens[0].check.explain = '因为秩是前驱个数。';
  const rejectedExplain = normalizeLesson(shortExplain, { nodeId: 'k_demo' });
  assert.equal(rejectedExplain.ok, false);
  assert.match(rejectedExplain.detail, new RegExp(`≥${LESSON_MIN_EXPLAIN} 字`));
});

test('normalizeLesson：正确答案位置不许连续三屏相同', () => {
  const same = makeRawLesson(12);
  same.screens.forEach((screen) => { screen.check.answer = 0; });
  const rejected = normalizeLesson(same, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /连续三屏相同/);
});

test('normalizeLesson：默认禁负向题干，只有「易错辨析」屏放行', () => {
  const negative = makeRawLesson(12);
  negative.screens[0].check.question = '这一节主要不解决下列哪个问题？';
  const rejected = normalizeLesson(negative, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /负向题干/);

  const exempt = makeRawLesson(12);
  exempt.screens[0].title = '第 1 屏｜易错辨析：秩不是值';
  exempt.screens[0].check.question = '下面哪个说法是错误的？';
  const result = normalizeLesson(exempt, { nodeId: 'k_demo' });
  assert.equal(result.ok, true, '「易错辨析」屏允许一次负向提问');
});

test('normalizeLesson：真图屏数随屏数缩放，body 太短也拒收', () => {
  const noFigure = makeRawLesson(12);
  noFigure.screens.forEach((screen) => { screen.visual = { kind: 'formula', content: '$r=1$' }; });
  const rejected = normalizeLesson(noFigure, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, new RegExp(`至少 ${lessonMinVisualScreens(12)} 屏`));
  assert.match(rejected.detail, /12 屏的课/);

  // 5 屏课按 ceil(5/2)=3 屏真图判，不是死抠「至少 3 屏」以外的老口径
  const fiveNoFigure = normalizeLesson(makeRawLesson(5), { nodeId: 'k_demo' });
  assert.equal(fiveNoFigure.ok, true, '夹具 5 屏本来就有 3 屏真图');

  const thin = makeRawLesson(12);
  thin.screens[0].body = '就这一句话。';
  const rejectedThin = normalizeLesson(thin, { nodeId: 'k_demo' });
  assert.equal(rejectedThin.ok, false);
  assert.match(rejectedThin.detail, /body 只有/);
  assert.match(rejectedThin.detail, new RegExp(`${LESSON_BODY_HINT_MIN}~${LESSON_BODY_HINT_MAX} 字`));
});

test('normalizeLesson：全课正文合计超过上限就拒收（屏数降下来不代表字数能涨）', () => {
  const fat = makeRawLesson(5);
  fat.screens.forEach((screen, index) => {
    // 每屏约 1200 字（clip 上限），5 屏 = 6000 字 > 5000
    screen.body = `${BODY_LEADS[index]}。${'秩数的是前驱个数，不是元素的值。'.repeat(80)}`;
  });
  const rejected = normalizeLesson(fat, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, new RegExp(`上限 ${LESSON_TOTAL_BODY_MAX} 字`));
  assert.match(rejected.detail, /宁缺毋滥/);
});

test('extractLessonJson：剥 ```json 围栏、忽略前后废话，只认含 screens 的对象', () => {
  const fenced = '好的，这是结果：\n```json\n{"ok":true,"screens":[{"body":"x"}]}\n```\n讲完了。';
  assert.deepEqual(extractLessonJson(fenced), { ok: true, screens: [{ body: 'x' }] });
  assert.equal(extractLessonJson('{"foo":1}'), null, '没有 screens 的对象不算课');
  assert.equal(extractLessonJson('完全不是 JSON'), null);
});

test('extractLessonPlan：只认含 outline 的备课方案，讲稿混进来不算', () => {
  const fenced = '```json\n{"screens":5,"outline":[{"title":"a","goal":"b","mustDo":"none"}],"rationale":"5 屏够"}\n```';
  const parsed = extractLessonPlan(fenced);
  assert.equal(parsed?.screens, 5);
  assert.equal(parsed?.outline.length, 1);
  assert.equal(extractLessonPlan('{"screens":5}'), null, '没有 outline 的不算方案');
  assert.equal(extractLessonPlan('{"screens":[{"body":"x"}]}'), null, '整份讲稿不是方案');
});

test('normalizeLessonPlan：合法方案收下，屏数与 outline 必须一一对应', () => {
  const ok = normalizeLessonPlan(makeRawPlan(6));
  assert.equal(ok.ok, true, ok.detail);
  assert.equal(ok.plan.screens, 6);
  assert.equal(ok.plan.outline.length, 6);
  assert.equal(ok.plan.importance, 'core');

  const mismatch = normalizeLessonPlan(makeRawPlan(6, { outline: [] }));
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.detail, /outline 有 0 条，但 screens=6/);

  assert.match(normalizeLessonPlan({ ...makeRawPlan(6), screens: 4 }).detail, /要求 5~16/);
  assert.match(normalizeLessonPlan({ ...makeRawPlan(6), screens: 17 }).detail, /要求 5~16/);
  assert.match(normalizeLessonPlan({ ...makeRawPlan(6), screens: '6' }).detail, /不是整数/);
});

test('normalizeLessonPlan：mustDo 只认四个值、none 最多 2 屏、rationale 必填', () => {
  const badMustDo = makeRawPlan(5, { outline: makeRawPlan(5).outline.map((item, index) => (index === 0 ? { ...item, mustDo: 'explain' } : item)) });
  const rejected = normalizeLessonPlan(badMustDo);
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /mustDo 是「explain」/);
  assert.match(rejected.detail, /derive\|numbers\|contrast\|none/);

  const allNone = makeRawPlan(5, { outline: makeRawPlan(5).outline.map((item) => ({ ...item, mustDo: 'none' })) });
  const rejectedNone = normalizeLessonPlan(allNone);
  assert.equal(rejectedNone.ok, false, '5 屏全是纯陈述就是水屏');
  assert.match(rejectedNone.detail, /mustDo=none（纯陈述最多 2 屏/);

  const noRationale = normalizeLessonPlan(makeRawPlan(5, { rationale: '' }));
  assert.equal(noRationale.ok, false);
  assert.match(noRationale.detail, /rationale 为空/);

  const noGoal = makeRawPlan(5, { outline: makeRawPlan(5).outline.map((item, index) => (index === 1 ? { ...item, goal: '  ' } : item)) });
  assert.match(normalizeLessonPlan(noGoal).detail, /第 2 条缺 goal/);
});

test('缓存：v3 课缺 plan → stale（不删文件、不拿来上课）', async () => {
  const dir = await makeTempDir('lesson-cache-noplan-');
  try {
    const built = makeLessonFixture(5);
    const noPlan = { ...built.lesson };
    delete noPlan.plan;
    await writeLesson({ dataDir: dir, nodeId: 'k_demo', lesson: noPlan });
    const cached = await readLesson({ dataDir: dir, nodeId: 'k_demo' });
    assert.equal(cached.status, 'stale');
    assert.ok(await fs.stat(lessonCachePath(dir, 'k_demo')), '缺方案的课也不许删（留着做对照）');
  } finally {
    await removeTempDir(dir);
  }
});

test('buildLesson：两段都一次成功 → 方案 4000 token、讲义 32000 token，方案原样进第二阶段', async () => {
  const explain = '秩是前驱个数，不是元素的值。'.repeat(350);
  const point = {
    id: 'k_demo',
    title: '向量的秩',
    generatedAt: '2026-11-23T23:50:50+08:00',
    explain,
    formulas: [{ tex: 'r = rank(e)', plain: '秩等于前驱个数' }],
    pitfalls: ['把秩当成值'],
    examples: [],
    analogy: '像排队时前面有几个人',
  };
  const node = { id: 'k_demo', name: '向量的秩', chapter: '第2章 向量', section: '2.1' };
  const context = {
    outline: {
      chapterNo: 2, chapterTitle: '向量', sectionNo: '2.1', sectionTitle: '向量', sectionIndex: 1, sectionCount: 4, isChapterFirst: true, isSectionFirst: true, pointsInSection: 2,
    },
    siblings: ['向量运算'],
    importanceSignals: { evidenceCount: 2, marked: false, mastery: 0, homeworkRefs: 0, pptRefs: 0, lectureRefs: 0 },
    learner: { learned: false },
  };
  const plan = makeRawPlan(12);
  const fake = makeStageChat({
    plan: { content: `\`\`\`json\n${JSON.stringify(plan)}\n\`\`\`` },
    lessons: [{ content: `\`\`\`json\n${JSON.stringify(makeRawLesson(12))}\n\`\`\`` }],
  });
  const built = await buildLesson({ point, node, course: { name: '数据结构' }, context, chat: fake.chat });

  assert.equal(built.ok, true, built.detail);
  assert.equal(built.attempts, 2, '两段各一次 = 两次模型调用');
  assert.equal(built.planAttempts, 1);
  const counts = fake.counts();
  assert.equal(counts.plan, 1);
  assert.equal(counts.lesson, 1);

  // 阶段 1：方案 prompt + 4000 token（别沿用 32000）
  const planCall = fake.calls[0];
  assert.equal(planCall.maxTokens, LESSON_PLAN_MAX_TOKENS);
  assert.match(planCall.messages[0].content, /先备课/, '阶段 1 的 system 要写明「先备课、不写讲稿」');
  assert.match(planCall.messages[0].content, /5~16/, '屏数上下限要写进方案 prompt');
  assert.match(planCall.messages[0].content, /宁缺毋滥/);
  assert.match(planCall.messages[0].content, /引用次数只是\*\*参考\*\*|重要性的判断必须说得出依据/, '重要性判断要给依据');
  assert.match(planCall.messages[1].content, /秩是前驱个数/, '详解正文必须进方案阶段');
  assert.match(planCall.messages[1].content, /r = rank\(e\)/, '公式必须进方案阶段');
  assert.match(planCall.messages[1].content, /大纲位置：第 2 章 向量 · 第 2.1 节/, '大纲位置要进上下文');
  assert.match(planCall.messages[1].content, /章首/);
  assert.match(planCall.messages[1].content, /学生情况：这个点还没学过/);

  // 阶段 2：讲义 prompt + 32000 token，方案 JSON 原样贴着
  const lessonCall = fake.calls[1];
  assert.equal(lessonCall.maxTokens, 32000);
  assert.match(lessonCall.messages[0].content, /严格按给定的备课方案写/, '第二阶段要按方案写，不许自己定屏数');
  assert.match(lessonCall.messages[0].content, /list 与 none 已禁用/, '可视化白名单不能丢');
  assert.match(lessonCall.messages[0].content, /恰好 4 个/, '4 选项不能丢');
  const lessonUser = lessonCall.messages[1].content;
  assert.match(lessonUser, /# 备课方案（已定稿，严格照它写）/, '方案要贴进 user 消息');
  assert.match(lessonUser, /"screens": 12/, '方案里的屏数要原样带上');
  assert.match(lessonUser, /材料只有定义与守恒|材料只够讲 12 屏/, '方案 rationale 要原样带上');
  assert.match(lessonUser, /秩是前驱个数/, '详解正文必须进讲义阶段');
  assert.match(lessonUser, /把秩当成值/, '易错必须进讲义阶段');

  assert.equal(built.lesson.schemaVersion, LESSON_SCHEMA_VERSION);
  assert.equal(built.lesson.screens.length, 12);
  assert.deepEqual(built.lesson.plan, normalizeLessonPlan(plan).plan, '方案要随课落进 lesson.plan');
  assert.equal(built.lesson.fingerprint, `${LESSON_SCHEMA_VERSION}|2026-11-23T23:50:50+08:00|${explain.length}`);
});

test('buildLesson：讲义结构不合格时重试一次，第二次合格就收下', async () => {
  const plan = makeRawPlan(13);
  const fake = makeStageChat({
    plan,
    lessons: [{ content: JSON.stringify(makeRawLesson(4)) }, { content: JSON.stringify(makeRawLesson(13)) }],
  });
  const built = await buildLesson({
    point: { id: 'k_demo', title: 'x', explain: 'y'.repeat(100) },
    node: { id: 'k_demo' },
    chat: fake.chat,
  });
  assert.equal(built.ok, true, built.detail);
  assert.equal(built.attempts, 3, '方案 1 次 + 讲义 2 次');
  assert.equal(built.lesson.screens.length, 13);
  const counts = fake.counts();
  assert.equal(counts.plan, 1);
  assert.equal(counts.lesson, 2);
  const retryText = fake.calls.at(-1).messages.at(-1).content;
  assert.match(retryText, /上一次输出没通过结构校验/, '重试时要告诉模型哪里不合规');
  assert.match(retryText, /严格 13 屏/, '重试提示要把方案定的屏数再说一遍');
});

test('buildLesson：讲义两次都不合格返回结构化错误，不产出半成品', async () => {
  const fake = makeStageChat({
    plan: makeRawPlan(12),
    lessons: [{ content: JSON.stringify(makeRawLesson(4)) }],
  });
  const built = await buildLesson({
    point: { id: 'k_demo', title: 'x', explain: 'y' },
    node: { id: 'k_demo' },
    chat: fake.chat,
  });
  assert.equal(built.ok, false);
  assert.equal(built.error, 'lesson-invalid');
  assert.match(built.detail, /5~16 屏/);
  assert.equal(built.lesson, undefined);
});

test('buildLesson：讲义屏数跟方案对不上 → 重试；一直对不上就 lesson-invalid', async () => {
  // 方案 6 屏，模型偏写 8 屏：这种「没照方案写」不许悄悄收下
  const fake = makeStageChat({
    plan: makeRawPlan(6),
    lessons: [{ content: JSON.stringify(makeRawLesson(8)) }, { content: JSON.stringify(makeRawLesson(8)) }],
  });
  const built = await buildLesson({
    point: { id: 'k_demo', title: 'x', explain: 'y'.repeat(100) },
    node: { id: 'k_demo' },
    chat: fake.chat,
  });
  assert.equal(built.ok, false);
  assert.equal(built.error, 'lesson-invalid');
  assert.match(built.detail, /写出来 8 屏，方案定的是 6 屏/);
  assert.equal(fake.counts().lesson, 2, '屏数不对也要重试一次');
});

test('buildLesson：备课方案不合格时重试一次，重试仍不合格 → lesson-invalid（不硬编默认方案）', async () => {
  const broken = { content: JSON.stringify({ screens: 12, outline: [] }) };
  const fake = makeStageChat({ plan: broken, lessons: [{ content: JSON.stringify(makeRawLesson(12)) }] });
  const built = await buildLesson({
    point: { id: 'k_demo', title: 'x', explain: 'y'.repeat(100) },
    node: { id: 'k_demo' },
    chat: fake.chat,
  });
  assert.equal(built.ok, false);
  assert.equal(built.error, 'lesson-invalid');
  assert.match(built.detail, /备课方案没写出来/);
  assert.match(built.detail, /outline 有 0 条/);
  const counts = fake.counts();
  assert.equal(counts.plan, 2, '方案不合格也只重试一次');
  assert.equal(counts.lesson, 0, '方案没定下来就不许开写讲义');
});

test('buildLesson：方案阶段被截断 → 不拿半截方案继续写（lesson-invalid，不新增错误码）', async () => {
  const fake = makeStageChat({
    plan: { ok: true, content: '{"screens":6,"outline":[{"title":"半截', finishReason: 'length' },
    lessons: [{ content: JSON.stringify(makeRawLesson(12)) }],
  });
  const built = await buildLesson({
    point: { id: 'k_demo', title: 'x', explain: 'y'.repeat(100) },
    node: { id: 'k_demo' },
    chat: fake.chat,
  });
  assert.equal(built.ok, false);
  assert.equal(built.error, 'lesson-invalid', '对外仍是既有的 lesson-invalid');
  assert.match(built.detail, /方案被截断/);
  assert.equal(fake.counts().lesson, 0);
});

test('buildLesson：讲义 finish_reason=length 时报 lesson-truncated，不拿半截 JSON 去 parse', async () => {
  const fake = makeStageChat({
    plan: makeRawPlan(12),
    lessons: [{ ok: true, content: '{"version":1,"screens":[{"title":"半截', finishReason: 'length' }],
  });
  const built = await buildLesson({
    point: { id: 'k_demo', title: 'x', explain: 'y'.repeat(100) },
    node: { id: 'k_demo' },
    chat: fake.chat,
  });
  assert.equal(built.ok, false);
  assert.equal(built.error, 'lesson-truncated');
  assert.match(built.detail, /截断/);
});

test('buildLesson：通道失败（null / ok:false）直接回 lesson-unavailable，不假装成功', async () => {
  const fake = makeStageChat({ plan: null, lessons: [] });
  const built = await buildLesson({
    point: { id: 'k_demo', title: 'x', explain: 'y' },
    node: { id: 'k_demo' },
    chat: fake.chat,
  });
  assert.equal(built.ok, false);
  assert.equal(built.error, 'lesson-unavailable');
  assert.equal(fake.counts().plan, 1, '方案阶段就不通，不再往下写');

  const rejected = await buildLesson({
    point: { id: 'k_demo', title: 'x', explain: 'y' },
    node: { id: 'k_demo' },
    chat: async () => ({ ok: false, error: 'assistant-timeout', detail: '请求超时' }),
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error, 'assistant-timeout');
  assert.equal(rejected.detail, '请求超时');
});

test('composeLessonPlanMessages / composeLessonMessages：两段共用材料，方案只进第二阶段', () => {
  const point = { id: 'k_demo', title: '电荷', explain: '电荷有两种。', pitfalls: ['把电荷量守恒读成电荷数守恒'], keywords: ['电荷'] };
  const node = { id: 'k_demo', name: '电荷', chapter: '第12章 静电场', section: '12.1' };
  const plan = makeRawPlan(6);
  const planMessages = composeLessonPlanMessages({ point, node, course: { name: '大学物理' } });
  assert.equal(planMessages.length, 2);
  assert.match(planMessages[1].content, /电荷有两种/);
  assert.equal(planMessages[1].content.includes('备课方案（已定稿'), false, '方案阶段不许自带方案');
  const lessonMessages = composeLessonMessages({ point, node, course: { name: '大学物理' }, plan });
  assert.equal(lessonMessages.length, 2);
  assert.match(lessonMessages[1].content, /电荷有两种/, '材料不许被方案挤掉');
  assert.match(lessonMessages[1].content, /"screens": 6/);
  assert.match(lessonMessages[1].content, /方案定的是 6 屏/);
});

test('缓存：写入 → 读回逐字一致，路径落在 学习台/授课缓存/<nodeId>.json', async () => {
  const dir = await makeTempDir('lesson-cache-');
  try {
    const built = makeLessonFixture(12, { fingerprint: 'f|1' });
    const written = await writeLesson({ dataDir: dir, nodeId: 'k_demo', lesson: built.lesson });
    assert.equal(written.ok, true);
    assert.equal(
      path.relative(dir, written.path).replace(/\\/g, '/'),
      `${LESSON_DIR_NAME}/k_demo.json`,
      '缓存必须在独立目录里，不能进 DOC_KEYS',
    );

    const cached = await readLesson({ dataDir: dir, nodeId: 'k_demo' });
    assert.equal(cached.status, 'ok');
    assert.deepEqual(cached.lesson.screens, built.lesson.screens);
    assert.equal(cached.lesson.schemaVersion, LESSON_SCHEMA_VERSION);

    const raw = JSON.parse(await fs.readFile(written.path, 'utf8'));
    assert.equal(raw.schemaVersion, LESSON_SCHEMA_VERSION, '文件顶层也带 schemaVersion，方便一眼认出旧课');
    assert.equal(raw.version, 1);

    const leftovers = (await fs.readdir(path.dirname(written.path))).filter((name) => name.includes('.tmp'));
    assert.deepEqual(leftovers, [], '原子写不应留下 .tmp');
  } finally {
    await removeTempDir(dir);
  }
});

test('缓存：缺文件回 missing、坏 JSON 回 corrupt、坏结构回 corrupt（都不抛错）', async () => {
  const dir = await makeTempDir('lesson-cache-bad-');
  try {
    assert.equal((await readLesson({ dataDir: dir, nodeId: 'k_missing' })).status, 'missing');

    await fs.mkdir(path.join(dir, LESSON_DIR_NAME), { recursive: true });
    await fs.writeFile(lessonCachePath(dir, 'k_bad_json'), '{ 不是 JSON', 'utf8');
    assert.equal((await readLesson({ dataDir: dir, nodeId: 'k_bad_json' })).status, 'corrupt');

    await fs.writeFile(
      lessonCachePath(dir, 'k_short'),
      JSON.stringify({ version: 1, lesson: { schemaVersion: LESSON_SCHEMA_VERSION, screens: [] } }),
      'utf8',
    );
    assert.equal((await readLesson({ dataDir: dir, nodeId: 'k_short' })).status, 'corrupt');
  } finally {
    await removeTempDir(dir);
  }
});

test('缓存：旧 schema（v1 的 8 屏课）回 stale，文件不删', async () => {
  const dir = await makeTempDir('lesson-cache-stale-');
  try {
    const v1 = { version: 1, nodeId: 'k_old', title: '旧课', screens: makeRawLesson(8).screens };
    const file = lessonCachePath(dir, 'k_old');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ version: 1, lesson: v1, updatedAt: '2026-12-02T00:00:00.000Z' }), 'utf8');

    const cached = await readLesson({ dataDir: dir, nodeId: 'k_old' });
    assert.equal(cached.status, 'stale');
    assert.equal(cached.updatedAt, '2026-12-02T00:00:00.000Z');
    assert.ok(await fs.stat(file), '旧课文件不能被删掉（留着做对照）');
  } finally {
    await removeTempDir(dir);
  }
});

test('writeLesson：坏课 / 非法 nodeId 一律不落盘', async () => {
  const dir = await makeTempDir('lesson-write-bad-');
  try {
    const bad = await writeLesson({ dataDir: dir, nodeId: 'k_bad', lesson: { screens: [] } });
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, 'bad-lesson');
    assert.equal((await readLesson({ dataDir: dir, nodeId: 'k_bad' })).status, 'missing');

    await assert.rejects(
      () => writeLesson({ dataDir: dir, nodeId: '../escape', lesson: makeRawLesson(12) }),
      /bad-node-id/,
      'nodeId 不允许路径分隔符',
    );
  } finally {
    await removeTempDir(dir);
  }
});

test('updateLessonLastRun：只改 lastRun，课的正文与指纹不动', async () => {
  const dir = await makeTempDir('lesson-lastrun-');
  try {
    const built = makeLessonFixture(12, { fingerprint: 'f|2' });
    await writeLesson({ dataDir: dir, nodeId: 'k_demo', lesson: built.lesson });
    const lastRun = { at: '2026-12-02T13:00:00.000Z', seconds: 600, completed: true, checks: { total: 12, correct: 11 } };
    const updated = await updateLessonLastRun({ dataDir: dir, nodeId: 'k_demo', lastRun });
    assert.equal(updated.ok, true);
    const cached = await readLesson({ dataDir: dir, nodeId: 'k_demo' });
    assert.deepEqual(cached.lesson.lastRun, lastRun);
    assert.equal(cached.lesson.fingerprint, 'f|2');
    assert.deepEqual(cached.lesson.screens, built.lesson.screens);
  } finally {
    await removeTempDir(dir);
  }
});

test('appendLessonRetell：追加进 screens[i].retells，每屏只留最近 5 条，其余字段一字不动', async () => {
  const dir = await makeTempDir('lesson-retell-');
  try {
    const built = makeLessonFixture(12, { fingerprint: 'f|3' });
    await writeLesson({ dataDir: dir, nodeId: 'k_demo', lesson: built.lesson });
    const before = JSON.parse(await fs.readFile(lessonCachePath(dir, 'k_demo'), 'utf8'));
    const beforeScreens = JSON.stringify(before.lesson.screens);

    for (let i = 1; i <= LESSON_RETELL_KEEP + 1; i += 1) {
      const saved = await appendLessonRetell({
        dataDir: dir,
        nodeId: 'k_demo',
        index: 2,
        entry: { body: `第 ${i} 种说法：把秩当成「前面有几个人」。`, complaint: `第 ${i} 次没听懂`, at: `2026-12-03T1${i}:00:00.000Z`, model: 'group/wb' },
      });
      assert.equal(saved.ok, true, saved.reason);
      assert.ok(saved.retells.length <= LESSON_RETELL_KEEP);
    }

    const after = JSON.parse(await fs.readFile(lessonCachePath(dir, 'k_demo'), 'utf8'));
    const retells = after.lesson.screens[2].retells;
    assert.equal(retells.length, LESSON_RETELL_KEEP, '超过 5 条丢最旧');
    assert.match(retells[0].body, /第 2 种说法/, '第一条应是最早保留下来的第 2 次');
    assert.match(retells.at(-1).body, /第 6 种说法/);
    assert.equal(after.lesson.screens.length, 12);
    assert.equal(after.lesson.fingerprint, 'f|3');
    assert.deepEqual(after.lesson.summary, built.lesson.summary);
    assert.equal(JSON.stringify(after.lesson.screens[0]), JSON.stringify(before.lesson.screens[0]), '别的屏必须原样');
    assert.equal(after.lesson.screens[2].body, built.lesson.screens[2].body, '正文不许被覆盖');
    assert.equal(beforeScreens.length > 0, true);
    assert.ok(after.lesson.retellsUpdatedAt, '要留一个「什么时候加过说法」的时间戳');

    const leftovers = (await fs.readdir(path.dirname(lessonCachePath(dir, 'k_demo')))).filter((name) => name.includes('.tmp'));
    assert.deepEqual(leftovers, [], '原子写不应留下 .tmp');

    const cached = await readLesson({ dataDir: dir, nodeId: 'k_demo' });
    assert.equal(cached.status, 'ok');
    assert.equal(cached.lesson.screens[2].retells.length, LESSON_RETELL_KEEP, '/lesson/get 会带回 retells');
  } finally {
    await removeTempDir(dir);
  }
});

test('appendLessonRetell：没缓存 / 屏号越界 / 空正文都拒写，不留半成品', async () => {
  const dir = await makeTempDir('lesson-retell-bad-');
  try {
    const missing = await appendLessonRetell({ dataDir: dir, nodeId: 'k_none', index: 0, entry: { body: 'x' } });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'missing');

    const built = makeLessonFixture(12, { fingerprint: 'f|4' });
    await writeLesson({ dataDir: dir, nodeId: 'k_demo', lesson: built.lesson });

    const outOfRange = await appendLessonRetell({ dataDir: dir, nodeId: 'k_demo', index: 99, entry: { body: 'x' } });
    assert.equal(outOfRange.ok, false);
    assert.equal(outOfRange.reason, 'bad-index');

    const empty = await appendLessonRetell({ dataDir: dir, nodeId: 'k_demo', index: 0, entry: { body: '   ' } });
    assert.equal(empty.ok, false);
    assert.equal(empty.reason, 'empty-body');

    const cached = await readLesson({ dataDir: dir, nodeId: 'k_demo' });
    assert.equal(cached.status, 'ok');
    assert.equal(cached.lesson.screens[0].retells, undefined, '拒写时不能顺手建一个空数组');
  } finally {
    await removeTempDir(dir);
  }
});

test('composeRetellMessages：只拿该屏原文 + 学生抱怨，口径写死「更浅更短不许编新事实」', () => {
  const messages = composeRetellMessages({
    screen: makeScreen(2),
    complaint: '为什么是数前面而不是数后面',
    title: '向量的秩',
  });
  assert.equal(messages.length, 2);
  const system = messages[0].content;
  assert.match(system, /更浅/);
  assert.match(system, /不超过 200 字/);
  assert.match(system, /不许引入原文里没有的新事实/);
  assert.match(messages[1].content, /为什么是数前面而不是数后面/);
  assert.match(messages[1].content, /秩数的是/, '必须带上该屏原文');
});

test('extractRetellBody：JSON.body 优先，退化到纯文本，超长截断', () => {
  assert.equal(extractRetellBody('{"body":"换个说法：先看前面有几个人。"}'), '换个说法：先看前面有几个人。');
  assert.equal(extractRetellBody('```json\n{"body":"代码围栏里的说法。"}\n```'), '代码围栏里的说法。');
  assert.equal(extractRetellBody('直接一段话也能用。'), '直接一段话也能用。');
  assert.equal(extractRetellBody('   '), '');
  const long = extractRetellBody('甲'.repeat(500));
  assert.ok(long.length <= 201, '重讲不能无限长');
});

test('fingerprint：schema 版本、generatedAt、详解长度任一变化都失效', () => {
  const base = { generatedAt: '2026-11-23T23:50:50+08:00', explain: 'x'.repeat(100) };
  assert.equal(lessonFingerprint(base), `${LESSON_SCHEMA_VERSION}|2026-11-23T23:50:50+08:00|100`);
  assert.notEqual(lessonFingerprint({ ...base, explain: 'x'.repeat(99) }), lessonFingerprint(base));
  assert.notEqual(lessonFingerprint({ ...base, generatedAt: '2026-12-01T00:00:00+08:00' }), lessonFingerprint(base));
});

test('composeLessonNote：只在末尾追加、已写过不重复、没易错点就不写', () => {
  assert.equal(composeLessonNote('', ['把秩当成值。']), '上课易错：把秩当成值。');
  assert.equal(composeLessonNote('自己的批注', ['把秩当成值。']), '自己的批注｜上课易错：把秩当成值。');
  assert.equal(composeLessonNote('自己的批注｜上课易错：旧内容', ['新内容']), null, '已经写过就不再叠加');
  assert.equal(composeLessonNote('', []), null);
  const long = composeLessonNote('', ['甲'.repeat(80), '乙'.repeat(80), '丙'.repeat(80), '丁']);
  assert.ok(long.length <= 181, 'note 不能无限增长；超长要截断');
  assert.match(long, /甲/, '截断后仍保留第一条要点');
});
