/**
 * 「上课」后端纯逻辑与缓存的单元测试（2026-12-02 C 路线第一版；2026-12-03 v2；2026-12-04 v3；
 * **2026-12-05 v4 诊断式**：3 题诊断 + 3 支 × 2 屏补讲 + 2 道变式）。
 * 运行：npm test
 *
 * 红线：**不联网**。模型调用一律用注入的假 `chat`；缓存读写只在临时目录里。
 *
 * v4 相对 v3 的断言口径变化（都是有意的，不是「改断言让它绿」）：
 *   - 不再有 `screens[]` / `goals[]` / `summary.nextNodes` / 每屏 `ask`（先问后讲整层删掉）；
 *   - 屏数不再由方案定：固定 3 支 × 2 屏；`body` ≤150 字从「提示」升级成**硬校验**；
 *   - 新增 `diagnose.items[3]`（tag 三条不重复）、`variants.items[2]`、`stemSource` 三选一。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { promises as fs } from 'node:fs';

import {
  LESSON_BANK_MAX,
  LESSON_BODY_MAX,
  LESSON_BODY_MIN,
  LESSON_BRANCH_COUNT,
  LESSON_BRANCH_SCREENS,
  LESSON_CHECK_OPTIONS,
  LESSON_DIAGNOSE_COUNT,
  LESSON_DIR_NAME,
  LESSON_EXPLAIN_MAX,
  LESSON_PLAN_MAX_TOKENS,
  LESSON_RETELL_KEEP,
  LESSON_SCHEMA_VERSION,
  LESSON_STYLE_MAX,
  LESSON_TAKEAWAY_MAX,
  LESSON_VARIANT_COUNT,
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
  lessonTeachScreens,
  normalizeLesson,
  normalizeLessonPlan,
  normalizeTexDelimiters,
  readLesson,
  selectBankQuestions,
  selectStyleExamples,
  updateLessonLastRun,
  writeLesson,
} from '../lib/lesson.js';
import { makeTempDir, removeTempDir } from './_tmpdir.js';

/** 诊断 / 补讲 / 变式共用的三条考法（v4 的 tag 只认这三个，且必须各一条）。 */
const TAGS = ['定义', '条件', '用法'];

/** 一段合格补讲（v4：20~150 字；每屏开头不同，免得撞「同一 opener」的老毛病）。 */
function makeBody(tag, round) {
  return `${tag}这一支第 ${round} 屏：先把错法点出来，再从${round === 1 ? '定义' : '一个反例'}推到正确说法，`
    + '最后落一句能照着做的判断。别把这一段扩成整章，学生只错在这一个点上。';
}

/** 一道合格解析（v4：15~80 字）。 */
const EXPLAIN = '正确项成立；另外三项分别把条件、范围和用法搞混了，逐条对照材料就能排除。';

/** 5 种可视化轮着来（v4 每屏都必须有 visual）。 */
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
  if (slot === 3) return { kind: 'chart', data: { type: 'bar', labels: ['i=1', 'i=2', 'i=3', 'i=4'], values: [0, 1, 1, 2] } };
  return { kind: 'plot', data: { points: [[1, 0], [2, 1], [3, 1], [4, 2], [5, 3]], xLabel: '下标 i', yLabel: '秩' } };
}

function makeBranchScreen(tagIndex, round) {
  const index = tagIndex * LESSON_BRANCH_SCREENS + (round - 1);
  return {
    title: `${TAGS[tagIndex]}第 ${round} 屏｜讲清这一个错`,
    body: makeBody(TAGS[tagIndex], round),
    visual: makeVisual(index),
    check: {
      question: `第 ${index + 1} 屏里，秩到底数的是什么？`,
      options: ['元素的值', '前驱个数', '数组长度', '元素的个数'],
      answer: index % 4,
      explain: EXPLAIN,
    },
  };
}

/** 一份合法的 v4 课（3 支 × 2 屏，不依赖方案）。 */
function makeRawLesson(patch = {}) {
  const items = TAGS.map((tag, index) => ({
    id: `d${index + 1}`,
    tag,
    stemSource: 'generated',
    stemRef: '',
    question: `${tag}这一题：下面哪个说法是对的？`,
    options: ['元素的值', '前驱个数', '数组长度', '元素的个数'],
    answer: index % 4,
    branch: `b${index + 1}`,
  }));
  return {
    version: 1,
    nodeId: 'k_demo',
    title: '向量的秩：一节课',
    diagnose: { intro: '先做 3 题。我只讲你错的那一段。', items },
    branches: TAGS.map((tag, index) => ({
      id: `b${index + 1}`,
      forItem: `d${index + 1}`,
      title: `先说清${tag}这一错`,
      screens: [1, 2].map((round) => makeBranchScreen(index, round)),
    })),
    variants: {
      items: [1, 2].map((round) => ({
        question: `变式 ${round}：换一组数据，秩是多少？`,
        options: ['元素的值', '前驱个数', '数组长度', '元素的个数'],
        answer: 2,
        explain: '丙对：换数字不换口径，还是数前驱。',
        stemSource: 'generated',
      })),
    },
    takeaways: ['秩是前驱个数', '改元素值不改秩'],
    ...patch,
  };
}

/** 一份合法的 v4 诊断方案：branchPlan 恰好三条、tag 不重复。 */
function makeRawPlan(patch = {}) {
  return {
    importance: 'core',
    difficulty: 'normal',
    branchPlan: TAGS.map((tag) => ({ tag, why: `学生最容易把${tag}和相邻概念混起来。` })),
    mustCover: ['秩的定义', '秩只看前驱'],
    canSkip: ['向量叫法'],
    rationale: '定义与用法最容易混，条件只在边界处考。',
    ...patch,
  };
}

/** 取原始课里第 b 支第 s 屏（测试里只改一屏，别抄整份夹具）。 */
function branchScreen(raw, branchIndex = 0, screenIndex = 0) {
  return raw.branches[branchIndex].screens[screenIndex];
}

/** 取归一后课里第 b 支第 s 屏。 */
function lessonScreen(lesson, branchIndex = 0, screenIndex = 0) {
  return lesson.branches[branchIndex].screens[screenIndex];
}

/** 把课 + 方案一起过一遍 normalizeLesson（缓存读侧要求 v4 的课必须带方案）。 */
function makeLessonFixture(metaPatch = {}) {
  return normalizeLesson(makeRawLesson(), {
    nodeId: 'k_demo',
    plan: makeRawPlan(),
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
 * 两段式假模型（v4）：按 system prompt 分辨「诊断方案」与「诊断课」两段，各记各的次数。
 *
 * `plan` 给对象或函数（第几次方案调用 → 返回值）；`lessons` 是诊断课队列（第 1 次取 [0]，重试往后取，用完就停在最后一条）。
 */
function makeStageChat({ plan = makeRawPlan(), lessons = [] } = {}) {
  const calls = [];
  let planCount = 0;
  let lessonCount = 0;
  const chat = async (input) => {
    calls.push(input);
    const system = String(input?.messages?.[0]?.content ?? '');
    const isPlan = system.includes('先定诊断方案');
    if (isPlan) {
      planCount += 1;
      const item = typeof plan === 'function' ? plan(planCount, input) : plan;
      // 直接给方案对象也行（这里包成模型回包）；给 null 是在模拟「通道没通」
      if (item === undefined) return { content: JSON.stringify(makeRawPlan()) };
      if (item !== null && typeof item === 'object' && typeof item.content !== 'string' && Array.isArray(item.branchPlan)) {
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

test('normalizeLesson：一份合法 v4 课原样收下，写入 schemaVersion 与指纹', () => {
  const result = normalizeLesson(makeRawLesson(), {
    nodeId: 'k_demo',
    fingerprint: '4|2026-11-23T23:50:50+08:00|10163',
    generatedAt: '2026-12-05T12:00:00.000Z',
    model: 'group/wb',
  });
  assert.equal(result.ok, true, result.detail);
  const lesson = result.lesson;
  assert.equal(lesson.version, 1);
  assert.equal(lesson.schemaVersion, LESSON_SCHEMA_VERSION);
  assert.equal(lesson.nodeId, 'k_demo');
  assert.equal(lesson.diagnose.items.length, LESSON_DIAGNOSE_COUNT);
  assert.equal(lesson.branches.length, LESSON_BRANCH_COUNT);
  assert.equal(lesson.branches[0].screens.length, LESSON_BRANCH_SCREENS);
  assert.equal(lessonScreen(lesson, 0, 0).check.answer, 0, 'answer 必须保持 0 基下标，不能自作主张 +1');
  assert.deepEqual(lesson.takeaways, ['秩是前驱个数', '改元素值不改秩']);
  assert.equal(lesson.fingerprint, '4|2026-11-23T23:50:50+08:00|10163');
  assert.equal(lesson.model, 'group/wb');
  assert.equal(lesson.generatedAt, '2026-12-05T12:00:00.000Z');
});

test('normalizeLesson：诊断题必须恰好 3 道，2 道 / 4 道都拒收', () => {
  const two = makeRawLesson();
  two.diagnose.items = two.diagnose.items.slice(0, 2);
  const rejected = normalizeLesson(two, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /diagnose\.items 是 2 条/);

  const four = makeRawLesson();
  four.diagnose.items.push({ ...four.diagnose.items[0], id: 'd9', tag: '定义', branch: 'b9' });
  const rejectedFour = normalizeLesson(four, { nodeId: 'k_demo' });
  assert.equal(rejectedFour.ok, false);
  assert.match(rejectedFour.detail, /4 条/);
});

test('normalizeLesson：诊断题 tag 必须是 定义/条件/用法 各一条，重复或越界都拒收', () => {
  const repeated = makeRawLesson();
  repeated.diagnose.items[1].tag = '定义';
  const rejected = normalizeLesson(repeated, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /tag 重复/);
  assert.match(rejected.detail, /定义/);

  const unknown = makeRawLesson();
  unknown.diagnose.items[2].tag = '背诵';
  const rejectedUnknown = normalizeLesson(unknown, { nodeId: 'k_demo' });
  assert.equal(rejectedUnknown.ok, false);
  assert.match(rejectedUnknown.detail, /tag 是「背诵」/);
  assert.match(rejectedUnknown.detail, /定义\/条件\/用法/);
});

test('normalizeLesson：每题 answer 只认 0 基下标，越界 / 非整数直接拒收', () => {
  const outOfRange = makeRawLesson();
  outOfRange.diagnose.items[0].answer = 4;
  const result = normalizeLesson(outOfRange, { nodeId: 'k_demo' });
  assert.equal(result.ok, false);
  assert.match(result.detail, /越界/);

  const notInteger = makeRawLesson();
  branchScreen(notInteger).check.answer = '1';
  const bad = normalizeLesson(notInteger, { nodeId: 'k_demo' });
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /不是整数/);
});

test('normalizeLesson：stemSource 只认 bank/analysis/generated，自编题不许标 bank', () => {
  const noBank = makeRawLesson();
  noBank.diagnose.items[0].stemSource = 'bank';
  noBank.diagnose.items[0].stemRef = 'q_999';
  const rejected = normalizeLesson(noBank, { nodeId: 'k_demo', bankIds: [] });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /没有候选真题/);

  const wrongId = makeRawLesson();
  wrongId.diagnose.items[0].stemSource = 'bank';
  wrongId.diagnose.items[0].stemRef = 'q_999';
  const rejectedWrong = normalizeLesson(wrongId, { nodeId: 'k_demo', bankIds: ['q_1', 'q_2'] });
  assert.equal(rejectedWrong.ok, false);
  assert.match(rejectedWrong.detail, /q_999/);
  assert.match(rejectedWrong.detail, /q_1、q_2/);

  const unknownSource = makeRawLesson();
  unknownSource.diagnose.items[0].stemSource = '真题';
  const rejectedSource = normalizeLesson(unknownSource, { nodeId: 'k_demo' });
  assert.equal(rejectedSource.ok, false);
  assert.match(rejectedSource.detail, /stemSource 是「真题」/);

  const banked = makeRawLesson();
  banked.diagnose.items[0].stemSource = 'bank';
  banked.diagnose.items[0].stemRef = 'q_1';
  const accepted = normalizeLesson(banked, { nodeId: 'k_demo', bankIds: ['q_1'] });
  assert.equal(accepted.ok, true, accepted.detail);
  assert.equal(accepted.lesson.diagnose.items[0].stemSource, 'bank');
  assert.equal(accepted.lesson.diagnose.items[0].stemRef, 'q_1');
});

test('normalizeLesson：analysis 题的 stemRef 必须是 examples[i] / pitfalls[i]，下标不许越界', () => {
  const badRef = makeRawLesson();
  badRef.diagnose.items[1].stemSource = 'analysis';
  badRef.diagnose.items[1].stemRef = '例题1';
  const rejected = normalizeLesson(badRef, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /examples\[i\]/);

  const outOfRange = makeRawLesson();
  outOfRange.diagnose.items[1].stemSource = 'analysis';
  outOfRange.diagnose.items[1].stemRef = 'examples[3]';
  const rejectedRange = normalizeLesson(outOfRange, { nodeId: 'k_demo', examples: [{ prompt: 'a' }] });
  assert.equal(rejectedRange.ok, false);
  assert.match(rejectedRange.detail, /材料里只有 1 条/);

  const okRef = makeRawLesson();
  okRef.diagnose.items[1].stemSource = 'analysis';
  okRef.diagnose.items[1].stemRef = 'examples[0]';
  const accepted = normalizeLesson(okRef, { nodeId: 'k_demo', examples: [{ prompt: 'a' }] });
  assert.equal(accepted.ok, true, accepted.detail);
});

test('normalizeLesson：分支必须 3 支、每支 2 屏，少一支少一屏都拒收', () => {
  const twoBranches = makeRawLesson();
  twoBranches.branches = twoBranches.branches.slice(0, 2);
  const rejected = normalizeLesson(twoBranches, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /branches 是 2 支/);

  const oneScreen = makeRawLesson();
  oneScreen.branches[0].screens = oneScreen.branches[0].screens.slice(0, 1);
  const rejectedScreen = normalizeLesson(oneScreen, { nodeId: 'k_demo' });
  assert.equal(rejectedScreen.ok, false);
  assert.match(rejectedScreen.detail, /有 1 屏/);
  assert.match(rejectedScreen.detail, /恰好 2 屏/);
});

test('normalizeLesson：forItem 必须指向真有的诊断题，两支不许对同一题', () => {
  const unknown = makeRawLesson();
  unknown.branches[0].forItem = 'd9';
  const rejected = normalizeLesson(unknown, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /forItem「d9」不是任何一道诊断题/);

  const duplicate = makeRawLesson();
  duplicate.branches[1].forItem = 'd1';
  const rejectedDup = normalizeLesson(duplicate, { nodeId: 'k_demo' });
  assert.equal(rejectedDup.ok, false);
  assert.match(rejectedDup.detail, /两支都对着诊断题「d1」/);
});

test('normalizeLesson：补讲 body 超过 150 字**硬拒**（不是 warn），恰好 150 字放行', () => {
  const fat = makeRawLesson();
  branchScreen(fat, 0, 0).body = '甲'.repeat(LESSON_BODY_MAX + 1);
  const rejected = normalizeLesson(fat, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false, 'body 超限必须整份拒收');
  assert.match(rejected.detail, new RegExp(`有 ${LESSON_BODY_MAX + 1} 字`));
  assert.match(rejected.detail, new RegExp(`上限 ${LESSON_BODY_MAX} 字`));
  assert.match(rejected.detail, /重试/);

  const edge = makeRawLesson();
  branchScreen(edge, 0, 0).body = '乙'.repeat(LESSON_BODY_MAX);
  const accepted = normalizeLesson(edge, { nodeId: 'k_demo' });
  assert.equal(accepted.ok, true, accepted.detail);
  assert.equal(lessonScreen(accepted.lesson, 0, 0).body.length, LESSON_BODY_MAX);
});

test('normalizeLesson：body 太短（<20 字）也拒收，太短就是没讲', () => {
  const thin = makeRawLesson();
  branchScreen(thin, 1, 1).body = '就这一句话。';
  const rejected = normalizeLesson(thin, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /body 只有/);
  assert.match(rejected.detail, new RegExp(`${LESSON_BODY_MIN}~${LESSON_BODY_MAX} 字`));
});

test('normalizeLesson：每屏必须有 visual，缺了直接拒收', () => {
  const missing = makeRawLesson();
  delete branchScreen(missing, 2, 1).visual;
  const rejected = normalizeLesson(missing, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /visual/);
});

test('normalizeLesson：formula 的 \\( \\) / \\[ \\] 归一成 $…$，没有美元符号就拒收', () => {
  assert.equal(normalizeTexDelimiters('公式 \\(a+b\\) 与 \\[c=d\\]'), '公式 $a+b$ 与 $$c=d$$');
  const ok = makeRawLesson();
  branchScreen(ok, 0, 0).visual = { kind: 'formula', content: '\\(r = 3\\)' };
  const result = normalizeLesson(ok, { nodeId: 'k_demo' });
  assert.equal(result.ok, true);
  assert.equal(lessonScreen(result.lesson, 0, 0).visual.content, '$r = 3$');

  const bad = makeRawLesson();
  branchScreen(bad, 0, 0).visual = { kind: 'formula', content: 'r = 3' };
  const rejected = normalizeLesson(bad, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /没有用 \$/);
});

test('normalizeLesson：list / none 从白名单消失，见到就判错（不是警告放行）', () => {
  const asList = makeRawLesson();
  branchScreen(asList, 0, 0).visual = { kind: 'list', content: '- 第一点\n- 第二点' };
  const rejectedList = normalizeLesson(asList, { nodeId: 'k_demo' });
  assert.equal(rejectedList.ok, false, 'list 必须被拒收 —— 用户抱怨的就是项目符号堆');
  assert.match(rejectedList.detail, /visual\.list 已禁用/);
  assert.match(rejectedList.detail, /diagram\/chart\/plot/);

  const asNone = makeRawLesson();
  branchScreen(asNone, 1, 0).visual = { kind: 'none', content: '' };
  const rejectedNone = normalizeLesson(asNone, { nodeId: 'k_demo' });
  assert.equal(rejectedNone.ok, false, 'none 也禁用：没图就是没讲清');
  assert.match(rejectedNone.detail, /visual\.none 已禁用/);

  const bullets = makeRawLesson();
  branchScreen(bullets, 2, 0).visual = '- 甲\n- 乙';
  const rejectedBullets = normalizeLesson(bullets, { nodeId: 'k_demo' });
  assert.equal(rejectedBullets.ok, false);
  assert.match(rejectedBullets.detail, /已禁用/);
});

test('normalizeLesson：visual 缺 kind 时按内容兜底（表格 / 公式），并保留 kind', () => {
  const raw = makeRawLesson();
  branchScreen(raw, 0, 0).visual = '| 操作 | 代价 |\n| --- | --- |\n| 取秩 | O(1) |';
  branchScreen(raw, 0, 1).visual = { content: '$O(1)$' };
  const result = normalizeLesson(raw, { nodeId: 'k_demo' });
  assert.equal(result.ok, true, result.detail);
  assert.equal(lessonScreen(result.lesson, 0, 0).visual.kind, 'table');
  assert.equal(lessonScreen(result.lesson, 0, 1).visual.kind, 'formula');
});

test('normalizeLesson：diagram 要自洽（端点必须存在、节点 2~8、边 1~10）', () => {
  const ok = makeRawLesson();
  const result = normalizeLesson(ok, { nodeId: 'k_demo' });
  assert.equal(result.ok, true);
  const diagram = lessonScreen(result.lesson, 1, 0).visual;
  assert.equal(diagram.kind, 'diagram');
  assert.equal(diagram.data.nodes.length, 3);
  assert.equal(diagram.data.edges.length, 2);
  assert.equal(diagram.data.edges[0].label, '只看 j<i');

  const dangling = makeRawLesson();
  branchScreen(dangling, 0, 0).visual = {
    kind: 'diagram',
    data: { nodes: [{ id: 'a', label: '甲' }, { id: 'b', label: '乙' }], edges: [{ from: 'a', to: 'c' }] },
  };
  const danglingResult = normalizeLesson(dangling, { nodeId: 'k_demo' });
  assert.equal(danglingResult.ok, false);
  assert.match(danglingResult.detail, /引用了不存在的节点/);

  const selfLoop = makeRawLesson();
  branchScreen(selfLoop, 0, 0).visual = {
    kind: 'diagram',
    data: { nodes: [{ id: 'a', label: '甲' }, { id: 'b', label: '乙' }], edges: [{ from: 'a', to: 'a' }] },
  };
  const selfLoopResult = normalizeLesson(selfLoop, { nodeId: 'k_demo' });
  assert.equal(selfLoopResult.ok, false);
  assert.match(selfLoopResult.detail, /首尾同一个节点/);
});

test('normalizeLesson：chart 的 labels 必须 2~8 个且与 values 等长', () => {
  const bad = makeRawLesson();
  branchScreen(bad, 0, 0).visual = { kind: 'chart', data: { type: 'bar', labels: ['甲', '乙'], values: [1] } };
  const rejected = normalizeLesson(bad, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /不等长/);

  const line = makeRawLesson();
  branchScreen(line, 0, 0).visual = { kind: 'chart', data: { type: 'line', labels: ['甲', '乙', '丙'], values: [1, 2, 3] } };
  const result = normalizeLesson(line, { nodeId: 'k_demo' });
  assert.equal(result.ok, true);
  assert.equal(lessonScreen(result.lesson, 0, 0).visual.data.type, 'line');
  assert.deepEqual(lessonScreen(result.lesson, 0, 0).visual.data.values, [1, 2, 3]);
});

test('normalizeLesson：plot 的 x 必须严格递增、点 5~60 个', () => {
  const unsorted = makeRawLesson();
  branchScreen(unsorted, 0, 0).visual = { kind: 'plot', data: { points: [[1, 1], [3, 2], [2, 3], [4, 4], [5, 5]] } };
  const rejected = normalizeLesson(unsorted, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /严格递增/);

  const few = makeRawLesson();
  branchScreen(few, 0, 0).visual = { kind: 'plot', data: { points: [[1, 1], [2, 2]] } };
  const rejectedFew = normalizeLesson(few, { nodeId: 'k_demo' });
  assert.equal(rejectedFew.ok, false);
  assert.match(rejectedFew.detail, /5~60 个/);
});

test('normalizeLesson：每题恰好 4 个选项，explain 必须 15~80 字', () => {
  const threeOptions = makeRawLesson();
  branchScreen(threeOptions, 0, 0).check.options = ['甲', '乙', '丙'];
  const rejected = normalizeLesson(threeOptions, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, new RegExp(`要求恰好 ${LESSON_CHECK_OPTIONS} 个`));

  const shortExplain = makeRawLesson();
  branchScreen(shortExplain, 0, 0).check.explain = '因为秩是前驱个数。';
  const rejectedShort = normalizeLesson(shortExplain, { nodeId: 'k_demo' });
  assert.equal(rejectedShort.ok, false);
  assert.match(rejectedShort.detail, /只有 9 字/);
  assert.match(rejectedShort.detail, /≥15 字/);

  const longExplain = makeRawLesson();
  branchScreen(longExplain, 0, 0).check.explain = '甲'.repeat(LESSON_EXPLAIN_MAX + 1);
  const rejectedLong = normalizeLesson(longExplain, { nodeId: 'k_demo' });
  assert.equal(rejectedLong.ok, false, 'explain 超 80 字就是小作文，要重试');
  assert.match(rejectedLong.detail, new RegExp(`上限 ${LESSON_EXPLAIN_MAX} 字`));
});

test('normalizeLesson：默认禁负向题干，只有「易错辨析」屏放行', () => {
  const negative = makeRawLesson();
  branchScreen(negative, 0, 0).check.question = '这一支主要不解决下列哪个问题？';
  const rejected = normalizeLesson(negative, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /负向题干/);

  const exempt = makeRawLesson();
  branchScreen(exempt, 0, 0).title = '第 1 屏｜易错辨析：秩不是值';
  branchScreen(exempt, 0, 0).check.question = '下面哪个说法是错误的？';
  const result = normalizeLesson(exempt, { nodeId: 'k_demo' });
  assert.equal(result.ok, true, '「易错辨析」屏允许一次负向提问');
});

test('normalizeLesson：变式题必须恰好 2 道、每题 4 个选项', () => {
  const one = makeRawLesson();
  one.variants.items = one.variants.items.slice(0, 1);
  const rejected = normalizeLesson(one, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /variants\.items 是 1 条/);

  const badOptions = makeRawLesson();
  badOptions.variants.items[1].options = ['甲', '乙'];
  const rejectedOptions = normalizeLesson(badOptions, { nodeId: 'k_demo' });
  assert.equal(rejectedOptions.ok, false);
  assert.match(rejectedOptions.detail, /variants.items\[1\]/);
});

test('normalizeLesson：takeaways 至少 1 条、最多 4 条', () => {
  const none = makeRawLesson();
  none.takeaways = [];
  const rejected = normalizeLesson(none, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /takeaways 为空/);

  const many = makeRawLesson();
  many.takeaways = ['一', '二', '三', '四', '五', '六'];
  const result = normalizeLesson(many, { nodeId: 'k_demo' });
  assert.equal(result.ok, true, result.detail);
  assert.equal(result.lesson.takeaways.length, LESSON_TAKEAWAY_MAX);
});

test('normalizeLessonPlan：branchPlan 恰好 3 条、tag 不重复、why 与 rationale 必填', () => {
  const ok = normalizeLessonPlan(makeRawPlan());
  assert.equal(ok.ok, true, ok.detail);
  assert.equal(ok.plan.branchPlan.length, LESSON_BRANCH_COUNT);
  assert.equal(ok.plan.importance, 'core');

  const two = makeRawPlan({ branchPlan: makeRawPlan().branchPlan.slice(0, 2) });
  const rejected = normalizeLessonPlan(two);
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /branchPlan 有 2 条/);

  const repeated = makeRawPlan();
  repeated.branchPlan[1].tag = '定义';
  const rejectedRepeat = normalizeLessonPlan(repeated);
  assert.equal(rejectedRepeat.ok, false);
  assert.match(rejectedRepeat.detail, /「定义」重复了/);

  const unknownTag = makeRawPlan();
  unknownTag.branchPlan[2].tag = '背诵';
  assert.match(normalizeLessonPlan(unknownTag).detail, /tag 是「背诵」/);

  const noWhy = makeRawPlan();
  noWhy.branchPlan[1].why = '  ';
  assert.match(normalizeLessonPlan(noWhy).detail, /第 2 条缺 why/);

  const noRationale = normalizeLessonPlan(makeRawPlan({ rationale: '' }));
  assert.equal(noRationale.ok, false);
  assert.match(noRationale.detail, /rationale 为空/);

  assert.equal(normalizeLessonPlan(null).ok, false);
});

test('extractLessonJson：剥 ```json 围栏、忽略前后废话，只认含 branches 的对象', () => {
  const fenced = '好的，这是结果：\n```json\n{"ok":true,"branches":[{"id":"b1"}]}\n```\n写完了。';
  assert.deepEqual(extractLessonJson(fenced), { ok: true, branches: [{ id: 'b1' }] });
  assert.equal(extractLessonJson('{"foo":1}'), null, '没有 branches 的对象不算课');
  assert.equal(extractLessonJson('{"screens":[]}'), null, 'v3 的 screens 字段不再认');
  assert.equal(extractLessonJson('完全不是 JSON'), null);
});

test('extractLessonPlan：只认含 branchPlan 的诊断方案，讲稿混进来不算', () => {
  const fenced = '```json\n{"importance":"core","branchPlan":[{"tag":"定义","why":"易混"}],"rationale":"够了"}\n```';
  const parsed = extractLessonPlan(fenced);
  assert.equal(parsed?.importance, 'core');
  assert.equal(parsed?.branchPlan.length, 1);
  assert.equal(extractLessonPlan('{"screens":5}'), null, 'v3 的方案字段不再认');
  assert.equal(extractLessonPlan('{"branches":[{"body":"x"}]}'), null, '整份讲稿不是方案');
});

test('selectBankQuestions：按 knowledgeNames 匹配节点名（大小写/空格不敏感），最多 3 条', () => {
  const questions = [
    { id: 'q_1', no: '1', prompt: '无向图中顶点的度怎么算？', answer: '邻接点数', steps: ['看邻接表', '数出边'], knowledgeNames: ['无向图的度'] },
    { id: 'q_2', no: '2', prompt: '握手定理说的是什么？', answer: '度数之和等于边数两倍', steps: [], knowledgeNames: ['无向图 的 度'] },
    { id: 'q_3', no: '3', prompt: '度数序列能否成图？', answer: '按 Havel-Hakimi', steps: [], knowledgeNames: ['度序列'] },
    { id: 'q_4', no: '4', prompt: '有向图的入度？', answer: '指向它的边数', steps: [], knowledgeNames: ['有向图的度'] },
    { id: 'q_5', no: '5', prompt: '度数之和？', answer: '2m', steps: [], knowledgeNames: ['无向图的度'] },
    { id: 'q_6', no: '6', prompt: '第 4 条同名词条', answer: 'x', steps: [], knowledgeNames: ['无向图的度'] },
  ];
  const picked = selectBankQuestions(questions, '无向图的度');
  assert.equal(picked.length, LESSON_BANK_MAX, '最多取 3 条，别把整个题库塞进去');
  assert.equal(picked[0].id, 'q_1');
  assert.equal(picked[1].id, 'q_2', '「无向图 的 度」也算同名（空格不敏感）');
  assert.equal(picked[2].id, 'q_5');
  assert.equal(picked[0].steps.length, 2);
  assert.equal(selectBankQuestions(questions, '无向图的度', 1).length, 1);
  assert.deepEqual(selectBankQuestions(questions, '完全没听过的点'), []);
  assert.deepEqual(selectBankQuestions(null, '无向图的度'), []);
});

test('selectStyleExamples：同章优先、最多 3 条，且与候选真题（bank）不重复', () => {
  const nodes = [
    { id: 'k1', name: '无向图的度', chapter: '第6章 图论', courseId: 'c_ds' },
    { id: 'k2', name: '握手定理', chapter: '第6章 图论', courseId: 'c_ds' },
    { id: 'k3', name: '邻接矩阵', chapter: '第6章 图论', courseId: 'c_ds' },
    { id: 'k4', name: '哈夫曼树', chapter: '第7章 树', courseId: 'c_ds' },
    { id: 'k5', name: '握手定理', chapter: '第9章 重复名（同名取第一个）', courseId: 'c_ds' },
  ];
  const target = { id: 'k9', name: '有向图的度', chapter: '第6章 图论', courseId: 'c_ds', evidence: [{ type: 'question', id: 'q_bank' }] };
  const base = { courseId: 'c_ds', kind: 'homework' };
  const questions = [
    { ...base, id: 'q_bank', homeworkSeq: 4, no: '4.1', prompt: '有向图的度怎么算？', answer: 'A', steps: [], knowledgeNames: ['有向图的度'] },
    { ...base, id: 'q1', homeworkSeq: 5, no: '5.1', prompt: '握手定理怎么用？', answer: 'B', steps: ['先数出每个点的度', '再求和'], knowledgeNames: ['握手定理'] },
    { ...base, id: 'q2', homeworkSeq: 5, no: '5.2', prompt: '邻接矩阵怎么存无向图？', answer: 'C', steps: [], knowledgeNames: ['邻接矩阵'] },
    { ...base, id: 'q3', homeworkSeq: 6, no: '6.1', prompt: '哈夫曼树怎么建？', answer: 'D', steps: [], knowledgeNames: ['哈夫曼树'] },
    { ...base, id: 'q4', homeworkSeq: 6, no: '6.2', prompt: '无向图度数之和是多少？', answer: 'E', steps: [], knowledgeNames: ['无向图的度', '握手定理'] },
    { ...base, id: 'q5', homeworkSeq: 7, no: '7.1', prompt: '连通分量怎么数？', answer: 'F', steps: [], knowledgeNames: ['库里没收录的点'] },
    { ...base, courseId: 'c_phy', id: 'q6', homeworkSeq: 8, no: '8.1', prompt: '别的科目的题', answer: 'G', steps: [], knowledgeNames: ['握手定理'] },
  ];
  const picked = selectStyleExamples(questions, nodes, target);
  assert.equal(picked.length, LESSON_STYLE_MAX, '最多 3 条，不许把整章真题都塞进去');
  assert.deepEqual(picked.map((item) => item.id), ['q1', 'q2', 'q4'], '同章真题按题目库顺序取，跨章的排在后面');
  assert.equal(picked.every((item) => item.chapter === '第6章 图论'), true, '同章优先');
  assert.ok(!picked.some((item) => item.id === 'q_bank'), 'bank 里已经单独喂过的真题不许重复');
  assert.ok(!picked.some((item) => item.id === 'q6'), '别的科目的题不许混进来');
  assert.equal(picked[0].homeworkSeq, 5);
  assert.equal(picked[0].no, '5.1');
});

test('selectStyleExamples：同章一条都没有时按同科目补（跨章），补不到就给空数组，不硬凑', () => {
  const nodes = [
    { id: 'k1', name: '哈夫曼树', chapter: '第7章 树', courseId: 'c_ds' },
    { id: 'k2', name: '平衡二叉树', chapter: '第7章 树', courseId: 'c_ds' },
  ];
  // 目标点在第 6 章，同章在题库里一条都没有，只能按「同科目 + 题型对得上」补
  const target = { id: 'k9', name: 'AVL 树的旋转', chapter: '第6章 图论', courseId: 'c_ds', evidence: [{ type: 'question' }] };
  const questions = [
    { id: 'q1', courseId: 'c_ds', homeworkSeq: 1, no: '1.1', kind: 'homework', prompt: '哈夫曼树怎么建？', answer: 'x', steps: [], knowledgeNames: ['哈夫曼树'] },
    { id: 'q2', courseId: 'c_phy', homeworkSeq: 1, no: '1.2', kind: 'homework', prompt: '物理的题', answer: 'y', steps: [], knowledgeNames: ['哈夫曼树'] },
    { id: 'q3', courseId: 'c_ds', homeworkSeq: 1, no: '1.3', kind: 'exam', prompt: '考试里的树题', answer: 'z', steps: [], knowledgeNames: ['平衡二叉树'] },
  ];
  const picked = selectStyleExamples(questions, nodes, target);
  assert.deepEqual(picked.map((item) => item.id), ['q1', 'q3'], '同科目里题型对得上的两条补进来，别的科目的 q2 挡掉');
  assert.equal(picked[0].chapter, '第7章 树', '跨章兜底也要带上这道题自己的章');
  // 目标点上连作业/考试类证据都没有 → 一条都不补，返回空数组（不硬凑）
  assert.deepEqual(selectStyleExamples(questions, nodes, { ...target, evidence: [] }), []);
  // 目标点只在「考试」里出现过 → 作业真题不凑考试点的数，只补考试题
  const examOnly = selectStyleExamples(questions, nodes, { ...target, evidence: [{ type: 'exam' }] });
  assert.deepEqual(examOnly.map((item) => item.id), ['q3']);
});

test('selectStyleExamples：题干截 200 字、steps 只取前 2 步（各截 120 字）', () => {
  const nodes = [{ id: 'k1', name: '长题干点', chapter: '第3章', courseId: 'c_ds' }];
  const longStep = '乙'.repeat(200);
  const questions = [{
    id: 'q1',
    courseId: 'c_ds',
    homeworkSeq: 2,
    no: '2.3',
    kind: 'homework',
    prompt: '甲'.repeat(260),
    steps: [longStep, longStep, longStep, longStep],
    knowledgeNames: ['长题干点'],
  }];
  const target = { id: 'k9', name: 'x', chapter: '第3章', courseId: 'c_ds', evidence: [] };
  const picked = selectStyleExamples(questions, nodes, target);
  assert.equal(picked.length, 1);
  assert.equal(picked[0].prompt.length, 201, '题干 200 字 + 一个省略号');
  assert.equal(picked[0].prompt.endsWith('…'), true);
  assert.equal(picked[0].steps.length, 2, '只取前 2 步，后面两步丢掉');
  assert.equal(picked[0].steps[0].length, 121, '每步 120 字 + 一个省略号');
  assert.equal(picked[0].no, '2.3');
});

test('selectStyleExamples：answer 不得出现在返回值里（防把真题答案抄进干扰项）', () => {
  const secret = 'ANSWER-MUST-NOT-LEAK-7f3c';
  const nodes = [{ id: 'k1', name: '目标点', chapter: '第1章', courseId: 'c_ds' }];
  const questions = [{
    id: 'q1',
    courseId: 'c_ds',
    homeworkSeq: 1,
    no: '1.1',
    kind: 'homework',
    prompt: '随便一道同章题',
    answer: secret,
    steps: ['第一步'],
    knowledgeNames: ['目标点'],
  }];
  const target = { id: 'k9', name: '目标点', chapter: '第1章', courseId: 'c_ds', evidence: [] };
  const picked = selectStyleExamples(questions, nodes, target);
  assert.equal(picked.length, 0, '同名点自己的题会被 bank 挑走，这里不该再出现');
  // 换一个不撞 bank 的点名，保证真能选出来，再验字段
  const other = { ...target, name: '别的点' };
  const picked2 = selectStyleExamples(questions, nodes, other);
  assert.equal(picked2.length, 1);
  assert.ok(!('answer' in picked2[0]), '返回值里不许有 answer 字段');
  assert.equal(JSON.stringify(picked2).includes(secret), false, 'answer 的内容也不许漏进任何字段');
});

test('composeLessonMessages：同章样例按格式进 prompt（带「不许照抄」），没有样例时说明按教材口径出题', () => {
  const point = { id: 'k_demo', title: '向量的秩', explain: '秩是前驱个数。'.repeat(20) };
  const node = { id: 'k_demo', name: '向量的秩', chapter: '第2章 向量' };
  const plan = normalizeLessonPlan(makeRawPlan()).plan;
  const styleExamples = [{
    id: 'q_9',
    no: '2.4',
    homeworkSeq: 2,
    prompt: '设 a=(1,2,3)，求 a·b 与 a×b。',
    steps: ['写成坐标', '按定义算'],
    chapter: '第2章 向量',
  }];
  const withExamples = composeLessonMessages({ point, node, plan, styleExamples });
  const userText = withExamples[1].content;
  assert.match(userText, /# 同章真题（风格锚/, '要有独立的同章真题段');
  assert.match(userText, /第 2 次作业 第 2.4 题/, '每条要带作业序号与题号');
  assert.match(userText, /设 a=\(1,2,3\)/, '题干要进 prompt');
  assert.match(userText, /不许照抄题干/, '材料里也要写「只学问法、不抄题」');
  assert.match(withExamples[0].content, /同章真题（风格锚）/, 'system prompt 要有这条硬规则');
  assert.match(withExamples[0].content, /不许把锚里的数据搬过来/);

  const noExamples = composeLessonMessages({ point, node, plan, styleExamples: [] });
  assert.match(noExamples[1].content, /本点附近没有可参考的真题，按教材口径出题/);
});

test('lessonTeachScreens：6 屏摊平成 0~5（b1 两屏 → 0/1，b2 → 2/3，b3 → 4/5）', () => {
  const built = makeLessonFixture();
  assert.equal(built.ok, true, built.detail);
  const flat = lessonTeachScreens(built.lesson);
  assert.equal(flat.length, LESSON_BRANCH_COUNT * LESSON_BRANCH_SCREENS);
  assert.equal(flat[0].branchId, 'b1');
  assert.equal(flat[1].round, 2);
  assert.equal(flat[2].branchId, 'b2');
  assert.equal(flat[2].screenIndex, 0);
  assert.equal(flat[5].branchId, 'b3');
  assert.equal(flat[5].round, 2);
  assert.equal(flat[2].screen, built.lesson.branches[1].screens[0], '返回的必须是原对象（就地改 retells 用）');
});

test('buildLesson：两段都一次成功 → 方案 6000 token、诊断课 32000 token，方案原样进第二阶段', async () => {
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
  const plan = makeRawPlan();
  const fake = makeStageChat({
    plan: { content: `\`\`\`json\n${JSON.stringify(plan)}\n\`\`\`` },
    lessons: [{ content: `\`\`\`json\n${JSON.stringify(makeRawLesson())}\n\`\`\`` }],
  });
  const built = await buildLesson({ point, node, course: { name: '数据结构' }, context, chat: fake.chat });

  assert.equal(built.ok, true, built.detail);
  assert.equal(built.attempts, 2, '两段各一次 = 两次模型调用');
  assert.equal(built.planAttempts, 1);
  const counts = fake.counts();
  assert.equal(counts.plan, 1);
  assert.equal(counts.lesson, 1);

  // 阶段 1：诊断方案 prompt + 6000 token（别沿用 32000）
  const planCall = fake.calls[0];
  assert.equal(planCall.maxTokens, LESSON_PLAN_MAX_TOKENS);
  assert.match(planCall.messages[0].content, /先定诊断方案/, '阶段 1 的 system 要写明「先定方案、不写讲稿」');
  assert.match(planCall.messages[0].content, /branchPlan/);
  assert.match(planCall.messages[0].content, /引用次数只是\*\*参考\*\*|重要性的判断必须说得出依据/, '重要性判断要给依据');
  assert.match(planCall.messages[1].content, /秩是前驱个数/, '详解正文必须进方案阶段');
  assert.match(planCall.messages[1].content, /r = rank\(e\)/, '公式必须进方案阶段');
  assert.match(planCall.messages[1].content, /大纲位置：第 2 章 向量 · 第 2.1 节/, '大纲位置要进上下文');
  assert.match(planCall.messages[1].content, /章首/);
  assert.match(planCall.messages[1].content, /学生情况：这个点还没学过/);
  assert.match(planCall.messages[1].content, /这个点没有真题/, '没命中题目库时要明确告诉模型「全用 generated」');

  // 阶段 2：诊断课 prompt + 32000 token，方案 JSON 原样贴着
  const lessonCall = fake.calls[1];
  assert.equal(lessonCall.maxTokens, 32000);
  assert.match(lessonCall.messages[0].content, /硬性结构/, '第二阶段要有硬性结构');
  assert.match(lessonCall.messages[0].content, /150 字/, 'body 上限要写进 prompt');
  assert.match(lessonCall.messages[0].content, /list 与 none 已禁用/, '可视化白名单不能丢');
  assert.match(lessonCall.messages[0].content, /恰好 4 个/, '4 选项不能丢');
  const lessonUser = lessonCall.messages[1].content;
  assert.match(lessonUser, /# 诊断方案（已定稿，严格照它写）/, '方案要贴进 user 消息');
  assert.match(lessonUser, /"branchPlan":/, '方案里的 branchPlan 要原样带上');
  assert.match(lessonUser, /定义与用法最容易混|定义与用法/, '方案 rationale 要原样带上');
  assert.match(lessonUser, /秩是前驱个数/, '详解正文必须进诊断课阶段');
  assert.match(lessonUser, /把秩当成值/, '易错必须进诊断课阶段');

  assert.equal(built.lesson.schemaVersion, LESSON_SCHEMA_VERSION);
  assert.equal(built.lesson.branches.length, LESSON_BRANCH_COUNT);
  assert.deepEqual(built.lesson.plan, normalizeLessonPlan(plan).plan, '方案要随课落进 lesson.plan');
  assert.equal(built.lesson.fingerprint, `${LESSON_SCHEMA_VERSION}|2026-11-23T23:50:50+08:00|${explain.length}`);
});

test('buildLesson：候选题真的进 prompt，bank 题必须指向真题 id', async () => {
  const point = { id: 'k_demo', title: '无向图的度', explain: '度是邻接点数。'.repeat(20) };
  const node = { id: 'k_demo', name: '无向图的度' };
  const questions = [{ id: 'q_1', no: '1', prompt: '顶点的度怎么算？', answer: '邻接点数', steps: ['看邻接表'], knowledgeNames: ['无向图的度'] }];
  const banked = makeRawLesson();
  banked.diagnose.items[0].stemSource = 'bank';
  banked.diagnose.items[0].stemRef = 'q_1';
  const fake = makeStageChat({ lessons: [{ content: JSON.stringify(banked) }] });
  const built = await buildLesson({ point, node, questions, chat: fake.chat });
  assert.equal(built.ok, true, built.detail);
  assert.match(fake.calls[0].messages[1].content, /q_1/, '候选题必须进方案阶段的材料');
  assert.match(fake.calls[1].messages[1].content, /stemRef 写上面方括号里的 id/, '候选题也要进第二阶段并说明改写规则');
  assert.equal(built.lesson.branches[0].screens[0].check.options.length, 4);
});

test('buildLesson：诊断课结构不合格时重试一次，第二次合格就收下', async () => {
  const broken = makeRawLesson();
  broken.branches[0].screens = broken.branches[0].screens.slice(0, 1);
  const fake = makeStageChat({
    lessons: [{ content: JSON.stringify(broken) }, { content: JSON.stringify(makeRawLesson()) }],
  });
  const built = await buildLesson({
    point: { id: 'k_demo', title: 'x', explain: 'y'.repeat(100) },
    node: { id: 'k_demo' },
    chat: fake.chat,
  });
  assert.equal(built.ok, true, built.detail);
  assert.equal(built.attempts, 3, '方案 1 次 + 诊断课 2 次');
  const counts = fake.counts();
  assert.equal(counts.plan, 1);
  assert.equal(counts.lesson, 2);
  const retryText = fake.calls.at(-1).messages.at(-1).content;
  assert.match(retryText, /上一次输出没通过结构校验/, '重试时要告诉模型哪里不合规');
  assert.match(retryText, /150 字/, '重试提示要把 body 上限再说一遍');
});

test('buildLesson：两次都不合格返回结构化错误，不产出半成品', async () => {
  const twoItems = makeRawLesson();
  twoItems.diagnose.items = twoItems.diagnose.items.slice(0, 2);
  const fake = makeStageChat({ lessons: [{ content: JSON.stringify(twoItems) }] });
  const built = await buildLesson({
    point: { id: 'k_demo', title: 'x', explain: 'y' },
    node: { id: 'k_demo' },
    chat: fake.chat,
  });
  assert.equal(built.ok, false);
  assert.equal(built.error, 'lesson-invalid');
  assert.match(built.detail, /diagnose\.items 是 2 条/);
  assert.equal(built.lesson, undefined);
});

test('buildLesson：诊断方案不合格时重试一次，重试仍不合格 → lesson-invalid（不硬编默认方案）', async () => {
  const broken = { content: JSON.stringify({ screens: 12, outline: [] }) };
  const fake = makeStageChat({ plan: broken, lessons: [{ content: JSON.stringify(makeRawLesson()) }] });
  const built = await buildLesson({
    point: { id: 'k_demo', title: 'x', explain: 'y'.repeat(100) },
    node: { id: 'k_demo' },
    chat: fake.chat,
  });
  assert.equal(built.ok, false);
  assert.equal(built.error, 'lesson-invalid');
  assert.match(built.detail, /诊断方案没写出来/);
  assert.match(built.detail, /不是含 branchPlan 的诊断方案 JSON/);
  const counts = fake.counts();
  assert.equal(counts.plan, 2, '方案不合格也只重试一次');
  assert.equal(counts.lesson, 0, '方案没定下来就不许开写诊断课');
});

test('buildLesson：方案阶段被截断 → 不拿半截方案继续写（lesson-invalid，不新增错误码）', async () => {
  const fake = makeStageChat({
    plan: { ok: true, content: '{"branchPlan":[{"tag":"定义","why":"半截', finishReason: 'length' },
    lessons: [{ content: JSON.stringify(makeRawLesson()) }],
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

test('buildLesson：诊断课 finish_reason=length 时报 lesson-truncated，不拿半截 JSON 去 parse', async () => {
  const fake = makeStageChat({
    lessons: [{ ok: true, content: '{"version":1,"branches":[{"title":"半截', finishReason: 'length' }],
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
  const plan = makeRawPlan();
  const planMessages = composeLessonPlanMessages({ point, node, course: { name: '大学物理' } });
  assert.equal(planMessages.length, 2);
  assert.match(planMessages[1].content, /电荷有两种/);
  assert.equal(planMessages[1].content.includes('诊断方案（已定稿'), false, '方案阶段不许自带方案');
  const lessonMessages = composeLessonMessages({ point, node, course: { name: '大学物理' }, plan });
  assert.equal(lessonMessages.length, 2);
  assert.match(lessonMessages[1].content, /电荷有两种/, '材料不许被方案挤掉');
  assert.match(lessonMessages[1].content, /"branchPlan":/);
  assert.match(lessonMessages[1].content, /诊断题就 3 道/);
});

test('缓存：写入 → 读回逐字一致，路径落在 学习台/授课缓存/<nodeId>.json', async () => {
  const dir = await makeTempDir('lesson-cache-');
  try {
    const built = makeLessonFixture({ fingerprint: 'f|1' });
    assert.equal(built.ok, true, built.detail);
    const written = await writeLesson({ dataDir: dir, nodeId: 'k_demo', lesson: built.lesson });
    assert.equal(written.ok, true);
    assert.equal(
      path.relative(dir, written.path).replace(/\\/g, '/'),
      `${LESSON_DIR_NAME}/k_demo.json`,
      '缓存必须在独立目录里，不能进 DOC_KEYS',
    );

    const cached = await readLesson({ dataDir: dir, nodeId: 'k_demo' });
    assert.equal(cached.status, 'ok');
    assert.deepEqual(cached.lesson.branches, built.lesson.branches);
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

test('缓存：v4 课缺 plan → stale（不删文件、不拿来上课）', async () => {
  const dir = await makeTempDir('lesson-cache-noplan-');
  try {
    const built = makeLessonFixture();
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

test('缓存：缺文件回 missing、坏 JSON 回 corrupt、坏结构回 corrupt（都不抛错）', async () => {
  const dir = await makeTempDir('lesson-cache-bad-');
  try {
    assert.equal((await readLesson({ dataDir: dir, nodeId: 'k_missing' })).status, 'missing');

    await fs.mkdir(path.join(dir, LESSON_DIR_NAME), { recursive: true });
    await fs.writeFile(lessonCachePath(dir, 'k_bad_json'), '{ 不是 JSON', 'utf8');
    assert.equal((await readLesson({ dataDir: dir, nodeId: 'k_bad_json' })).status, 'corrupt');

    await fs.writeFile(
      lessonCachePath(dir, 'k_short'),
      JSON.stringify({ version: 1, lesson: { schemaVersion: LESSON_SCHEMA_VERSION, branches: [] } }),
      'utf8',
    );
    assert.equal((await readLesson({ dataDir: dir, nodeId: 'k_short' })).status, 'corrupt');
  } finally {
    await removeTempDir(dir);
  }
});

test('缓存：旧 schema（v3 的 12 屏课）回 stale，文件不删', async () => {
  const dir = await makeTempDir('lesson-cache-stale-');
  try {
    const v3 = {
      version: 1,
      schemaVersion: 3,
      nodeId: 'k_old',
      title: '旧课',
      goals: ['x'],
      screens: Array.from({ length: 12 }, (_, index) => ({
        title: `第 ${index + 1} 屏`,
        body: '旧版正文'.repeat(60),
        visual: { kind: 'formula', content: '$x=1$' },
        check: { question: 'q', options: ['甲', '乙', '丙', '丁'], answer: 0, explain: '旧解析'.repeat(10) },
      })),
      summary: { takeaways: ['旧'], nextNodes: [] },
      plan: { importance: 'core', difficulty: 'normal', screens: 12, outline: [], mustCover: [], canSkip: [], rationale: '旧' },
    };
    const file = lessonCachePath(dir, 'k_old');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ version: 1, lesson: v3, updatedAt: '2026-12-02T00:00:00.000Z' }), 'utf8');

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
    const bad = await writeLesson({ dataDir: dir, nodeId: 'k_bad', lesson: { branches: [] } });
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, 'bad-lesson');
    assert.equal((await readLesson({ dataDir: dir, nodeId: 'k_bad' })).status, 'missing');

    await assert.rejects(
      () => writeLesson({ dataDir: dir, nodeId: '../escape', lesson: makeRawLesson() }),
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
    const built = makeLessonFixture({ fingerprint: 'f|2' });
    await writeLesson({ dataDir: dir, nodeId: 'k_demo', lesson: built.lesson });
    const lastRun = { at: '2026-12-05T13:00:00.000Z', seconds: 600, completed: true, checks: { total: 5, correct: 4 } };
    const updated = await updateLessonLastRun({ dataDir: dir, nodeId: 'k_demo', lastRun });
    assert.equal(updated.ok, true);
    const cached = await readLesson({ dataDir: dir, nodeId: 'k_demo' });
    assert.deepEqual(cached.lesson.lastRun, lastRun);
    assert.equal(cached.lesson.fingerprint, 'f|2');
    assert.deepEqual(cached.lesson.branches, built.lesson.branches);
  } finally {
    await removeTempDir(dir);
  }
});

test('appendLessonRetell：按摊平屏号追加进 branches[i].screens[j].retells，每屏只留最近 5 条', async () => {
  const dir = await makeTempDir('lesson-retell-');
  try {
    const built = makeLessonFixture({ fingerprint: 'f|3' });
    await writeLesson({ dataDir: dir, nodeId: 'k_demo', lesson: built.lesson });
    const before = JSON.parse(await fs.readFile(lessonCachePath(dir, 'k_demo'), 'utf8'));
    const beforeScreens = JSON.stringify(before.lesson.branches);

    // 摊平序号 2 = b2 的第 1 屏（b1 占 0/1）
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
    const retells = after.lesson.branches[1].screens[0].retells;
    assert.equal(retells.length, LESSON_RETELL_KEEP, '超过 5 条丢最旧');
    assert.match(retells[0].body, /第 2 种说法/, '第一条应是最早保留下来的第 2 次');
    assert.match(retells.at(-1).body, /第 6 种说法/);
    assert.equal(after.lesson.branches.length, LESSON_BRANCH_COUNT);
    assert.equal(after.lesson.fingerprint, 'f|3');
    assert.deepEqual(after.lesson.takeaways, built.lesson.takeaways);
    assert.equal(JSON.stringify(after.lesson.branches[0]), JSON.stringify(before.lesson.branches[0]), '别的屏必须原样');
    assert.equal(after.lesson.branches[1].screens[0].body, built.lesson.branches[1].screens[0].body, '正文不许被覆盖');
    assert.equal(beforeScreens.length > 0, true);
    assert.ok(after.lesson.retellsUpdatedAt, '要留一个「什么时候加过说法」的时间戳');

    const leftovers = (await fs.readdir(path.dirname(lessonCachePath(dir, 'k_demo')))).filter((name) => name.includes('.tmp'));
    assert.deepEqual(leftovers, [], '原子写不应留下 .tmp');

    const cached = await readLesson({ dataDir: dir, nodeId: 'k_demo' });
    assert.equal(cached.status, 'ok');
    assert.equal(cached.lesson.branches[1].screens[0].retells.length, LESSON_RETELL_KEEP, '/lesson/get 会带回 retells');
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

    const built = makeLessonFixture({ fingerprint: 'f|4' });
    await writeLesson({ dataDir: dir, nodeId: 'k_demo', lesson: built.lesson });

    const outOfRange = await appendLessonRetell({ dataDir: dir, nodeId: 'k_demo', index: 6, entry: { body: 'x' } });
    assert.equal(outOfRange.ok, false);
    assert.equal(outOfRange.reason, 'bad-index', '6 屏课只能是 0~5');

    const empty = await appendLessonRetell({ dataDir: dir, nodeId: 'k_demo', index: 0, entry: { body: '   ' } });
    assert.equal(empty.ok, false);
    assert.equal(empty.reason, 'empty-body');

    const cached = await readLesson({ dataDir: dir, nodeId: 'k_demo' });
    assert.equal(cached.status, 'ok');
    assert.equal(cached.lesson.branches[0].screens[0].retells, undefined, '拒写时不能顺手建一个空数组');
  } finally {
    await removeTempDir(dir);
  }
});

test('composeRetellMessages：只拿该屏原文 + 学生抱怨，口径写死「更浅更短不许编新事实」', () => {
  const messages = composeRetellMessages({
    screen: { body: '秩数的是前面有几个，不是里面装了什么。' },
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
