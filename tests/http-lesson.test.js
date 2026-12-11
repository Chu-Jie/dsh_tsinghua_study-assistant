/**
 * `/lesson/get` `/lesson/build` `/lesson/progress` 的 HTTP 测试（2026-12-02 C 路线第一版）。
 * 运行：npm test
 *
 * 覆盖任务卡 ⑧ 第 4 步点名的五件事：
 *   - get 未命中回 cached:false（**不是 404**）；
 *   - build 命中缓存且指纹没变时不打模型；
 *   - 坏 JSON 两次都不写盘；
 *   - force 强制重生成；
 *   - node 不认识时给明确错误（非法 id 400 / 合法但库里没有 404）。
 * 另加进度记账：时长 / 行为 / 掌握度 / note / lastRun 五处都真的落了。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { promises as fs } from 'node:fs';

import { createStore } from '../lib/store.js';
import { createApiHandler, API_PREFIX, REQUEST_HEADER, callMagpieLong } from '../lib/api.js';
import { DOC_VERSION } from '../lib/core.js';
import { makeTempDir, removeTempDir } from './_tmpdir.js';

function makeClock(startIso = '2026-12-02T13:00:00.000Z') {
  let at = new Date(startIso).getTime();
  return {
    now: () => new Date(at),
    advance(ms) { at += ms; },
  };
}

/** v4 夹具的三条考法：一支对一道（诊断题 tag 必须各一条）。 */
const TAGS = ['定义', '条件', '用法'];

/** 一段合格补讲（v4：20~150 字，每屏开头不同）。 */
function makeBody(tagIndex, round) {
  return `${TAGS[tagIndex]}这一支第 ${round} 屏：先把错法点出来，再从${round === 1 ? '定义' : '一个反例'}推到正确说法，`
    + '最后落一句能照着做的判断。只讲这一段，别扩成整章。';
}

const EXPLAIN = '秩按定义数的是前驱个数，所以改元素值不影响秩；把秩当成元素值会直接误判，按数组长度算也不对。';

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
  return { kind: 'plot', data: { points: [[1, 0], [2, 1], [3, 1], [4, 2], [5, 3]], xLabel: '下标 i', yLabel: '秩' } };
}

function makeBranchScreen(tagIndex, round) {
  const index = tagIndex * 2 + (round - 1);
  return {
    title: `${TAGS[tagIndex]}第 ${round} 屏｜讲清这一个错`,
    body: makeBody(tagIndex, round),
    visual: makeVisual(index),
    check: {
      question: '秩的定义是什么？',
      options: ['元素的值', '前驱个数', '数组长度', '元素的个数'],
      answer: index % 4,
      explain: EXPLAIN,
    },
  };
}

/** 一份合法的 v4 诊断课（3 支 × 2 屏 + 2 道变式）。 */
function makeRawLesson() {
  return {
    version: 1,
    title: '向量的秩：一节课',
    diagnose: {
      intro: '先做 3 题。我只讲你错的那一段。',
      items: TAGS.map((tag, index) => ({
        id: `d${index + 1}`,
        tag,
        stemSource: 'generated',
        stemRef: '',
        question: `${tag}这一题：下面哪个说法是对的？`,
        options: ['元素的值', '前驱个数', '数组长度', '元素的个数'],
        answer: index % 4,
        branch: `b${index + 1}`,
      })),
    },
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
  };
}

function makePoint(patch = {}) {
  return {
    id: 'k_demo',
    no: '2.1',
    title: '向量的秩',
    level: 'core',
    keywords: ['秩', '向量'],
    explain: '秩是前驱个数，不是元素的值。'.repeat(10),
    analogy: '像排队时数前面有几个人',
    formulas: [{ tex: 'r = rank(e)', plain: '秩等于前驱个数' }],
    pitfalls: ['把秩当成元素的值'],
    examples: [],
    sources: [],
    generatedAt: '2026-11-23T23:50:50+08:00',
    model: 'group/wb',
    ...patch,
  };
}

function makeAnalysis(point) {
  return {
    version: DOC_VERSION,
    courses: [{
      courseId: 'c_ds',
      name: '数据结构',
      book: '',
      points: [point],
      homework: [],
      ppt: [],
      lectures: [],
    }],
    runs: [],
    updatedAt: null,
  };
}

function makeNode(patch = {}) {
  return {
    id: 'k_demo',
    name: '向量的秩',
    courseId: 'c_ds',
    chapter: '第2章 向量',
    section: '2.1',
    subsection: '',
    aliases: [],
    mastery: 0,
    marked: false,
    reviewedAt: null,
    note: '',
    evidence: [],
    createdAt: '2026-10-20T14:09:12.982Z',
    ...patch,
  };
}

/** 一份合法的诊断方案：branchPlan 恰好三条、tag 不重复。 */
function makeRawPlan() {
  return {
    importance: 'core',
    difficulty: 'normal',
    branchPlan: TAGS.map((tag) => ({ tag, why: `学生最容易把${tag}和相邻概念混起来。` })),
    mustCover: ['秩的定义', '秩只看前驱'],
    canSkip: ['向量叫法'],
    rationale: '定义与用法最容易混，条件只在边界处考。',
  };
}

async function startServer(options = {}) {
  const dir = await makeTempDir('study-assistant-lesson-');
  const store = createStore(dir);
  await store.init();
  const point = options.point ?? makePoint();
  await store.writeDocument('knowledgeAnalysis', makeAnalysis(point));
  await store.writeDocument('knowledgeNetwork', {
    version: DOC_VERSION,
    nodes: options.nodes ?? [makeNode()],
    edges: [],
    updatedAt: null,
  });
  if (options.outline !== undefined) await store.writeDocument('knowledgeOutline', options.outline);
  if (options.behavior !== undefined) await store.writeDocument('learningBehavior', options.behavior);

  const calls = [];
  const clock = makeClock();
  const handler = createApiHandler({
    store,
    dataDir: dir,
    backupKeep: 3,
    now: () => clock.now(),
    logger: { error() {}, info() {}, warn() {} },
    assistantChat: async (input) => {
      calls.push(input);
      const system = String(input?.messages?.[0]?.content ?? '');
      // 「换个说法」的 prompt 带补课口径（system 里写死「更浅」）；诊断课是另一条 prompt
      if (system.includes('更浅')) {
        return options.retellOutput ?? { content: '{"body":"换个说法：先把数组想成一排人，只看你前面站了几个，别管他们穿什么。"}' };
      }
      // v4 两段式：先定诊断方案（三个侧面各考什么），再照方案写「3 题 + 3 支 × 2 屏 + 2 变式」
      if (system.includes('先定诊断方案')) {
        const answer = typeof options.planOutput === 'function'
          ? options.planOutput(input)
          : options.planOutput;
        if (answer !== undefined) return answer;
        return { content: `\`\`\`json\n${JSON.stringify(makeRawPlan())}\n\`\`\`` };
      }
      return options.modelOutput ?? { content: `\`\`\`json\n${JSON.stringify(makeRawLesson())}\n\`\`\`` };
    },
    ...options.deps,
  });

  const server = http.createServer((req, res) => {
    handler(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}${API_PREFIX}`;

  return {
    baseUrl,
    dir,
    calls,
    clock,
    point,
    store,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await removeTempDir(dir);
    },
  };
}

function jsonPost(url, body, options = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (options.withHeader !== false) headers[REQUEST_HEADER] = '1';
  return fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
}

async function readJsonFile(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

const CACHE_FILE = (dir) => path.join(dir, '授课缓存', 'k_demo.json');

test('GET /lesson/get：第一次点开没有缓存 → 200 + cached:false + lesson:null（不是 404）', async () => {
  const server = await startServer();
  try {
    const response = await fetch(`${server.baseUrl}/lesson/get?node=k_demo`);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.ok, true);
    assert.equal(result.cached, false);
    assert.equal(result.lesson, null);
    assert.equal(await readJsonFile(CACHE_FILE(server.dir)), null, '只读接口不该造缓存文件');
  } finally {
    await server.close();
  }
});

test('GET /lesson/get：非法 id → 400；合法但资料分析里没有 → 404', async () => {
  const server = await startServer();
  try {
    const bad = await fetch(`${server.baseUrl}/lesson/get?node=${encodeURIComponent('../x')}`);
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, 'bad-node-id');

    const unknown = await fetch(`${server.baseUrl}/lesson/get?node=k_missing`);
    assert.equal(unknown.status, 404);
    assert.equal((await unknown.json()).error, 'unknown-node');
  } finally {
    await server.close();
  }
});

test('POST /lesson/build：两段式生成 → 写 授课缓存/k_demo.json（带 plan、3 支 × 2 屏 + 3 题诊断）', async () => {
  const server = await startServer();
  try {
    const response = await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.ok, true);
    assert.equal(result.cached, false);
    assert.equal(result.lesson.branches.length, 3, '补讲必须是 3 支');
    assert.equal(result.lesson.branches[0].screens.length, 2, '每支 2 屏');
    assert.equal(result.lesson.diagnose.items.length, 3);
    assert.equal(result.lesson.variants.items.length, 2);
    assert.equal(result.lesson.nodeId, 'k_demo');
    assert.equal(result.lesson.schemaVersion, 5);
    assert.equal(result.planAttempts, 1, '方案一次就过');
    assert.equal(result.attempts, 2, '方案 1 次 + 诊断课 1 次');
    assert.equal(server.calls.length, 2, '头一次必须真的打两次模型（诊断方案 + 诊断课）');
    assert.equal(result.lesson.plan.branchPlan.length, 3, '方案要随课返回，前端头部要显示');
    assert.match(result.lesson.plan.rationale, /定义与用法最容易混/);

    const file = await readJsonFile(CACHE_FILE(server.dir));
    assert.equal(file.lesson.branches.length, 3, '缓存里存的是完整课');
    assert.equal(file.lesson.plan.branchPlan[0].tag, '定义', '缓存里也要带方案');
    assert.equal(file.schemaVersion, 5);
    assert.equal(file.lesson.fingerprint, `5|${server.point.generatedAt}|${server.point.explain.length}`);

    const again = await fetch(`${server.baseUrl}/lesson/get?node=k_demo`);
    const cached = await again.json();
    assert.equal(cached.cached, true, '写完之后 get 必须秒开');
    assert.equal(cached.lesson.branches[1].screens.length, 2);
    assert.equal(cached.lesson.plan.rationale, result.lesson.plan.rationale, '/lesson/get 要带回方案');
  } finally {
    await server.close();
  }
});

test('POST /lesson/build：命中缓存且指纹没变 → 直接回缓存，不再打模型', async () => {
  const server = await startServer();
  try {
    await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    assert.equal(server.calls.length, 2);

    const second = await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    const result = await second.json();
    assert.equal(result.ok, true);
    assert.equal(result.cached, true);
    assert.equal(server.calls.length, 2, '缓存命中时一次模型都不该打');
  } finally {
    await server.close();
  }
});

test('POST /lesson/build：force:true 强制重生成（指纹没变也打模型）', async () => {
  const server = await startServer();
  try {
    const first = await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    assert.equal((await first.json()).cached, false);
    assert.equal(server.calls.length, 2);

    const forced = await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo', force: true });
    const result = await forced.json();
    assert.equal(result.ok, true);
    assert.equal(result.cached, false);
    assert.equal(server.calls.length, 4, 'force 时要重新备一次课（方案 + 讲义各一次）');
  } finally {
    await server.close();
  }
});

test('POST /lesson/build：模型两次都不合格 → 502 lesson-invalid，且一个字节都不写缓存', async () => {
  const emptyBranches = makeRawLesson();
  emptyBranches.branches = [];
  const server = await startServer({ modelOutput: { content: JSON.stringify(emptyBranches) } });
  try {
    const response = await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    assert.equal(response.status, 502);
    const result = await response.json();
    assert.equal(result.ok, false);
    assert.equal(result.error, 'lesson-invalid');
    assert.match(result.detail, /branches 是 0 支/);
    assert.equal(server.calls.length, 3, '方案 1 次 + 诊断课 2 次（结构不合格只重试一次）');
    assert.equal(await readJsonFile(CACHE_FILE(server.dir)), null, '半成品绝不能进缓存');
  } finally {
    await server.close();
  }
});

test('POST /lesson/build：诊断方案不合格 → 502 lesson-invalid，诊断课一次都不打', async () => {
  const server = await startServer({
    planOutput: { content: '{"screens":12,"outline":[]}' },
  });
  try {
    const response = await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    assert.equal(response.status, 502);
    const result = await response.json();
    assert.equal(result.error, 'lesson-invalid', '对外仍是既有的错误码');
    assert.match(result.detail, /诊断方案没写出来/);
    assert.match(result.detail, /不是含 branchPlan 的诊断方案 JSON/);
    assert.equal(server.calls.length, 2, '方案不合格只重试一次，且不进第二阶段');
    assert.equal(await readJsonFile(CACHE_FILE(server.dir)), null);
  } finally {
    await server.close();
  }
});

test('POST /lesson/build：备课上下文（大纲位置 / 章首 / 信号 / 学生情况）真的进了方案 prompt', async () => {
  const server = await startServer({
    nodes: [
      makeNode({ id: 'k_demo', name: '向量的秩', chapter: '第2章 向量', section: '2.1', marked: true, mastery: 2, evidence: [{ type: 'question', id: 'q_c_ds_hw1_1' }] }),
      makeNode({ id: 'k_other', name: '向量的运算', chapter: '第2章 向量', section: '2.2', evidence: [] }),
    ],
    outline: {
      version: DOC_VERSION,
      courses: [{
        courseId: 'c_ds',
        name: '数据结构',
        chapters: [{ no: 2, title: '向量', page: 10, sections: [{ no: '2.1', title: '向量', page: 10, subs: [] }, { no: '2.2', title: '向量的运算', page: 12, subs: [] }] }],
      }],
    },
    behavior: {
      version: 1,
      nodes: {
        k_demo: {
          firstLearnedAt: '2026-11-25T14:08:16.452Z',
          lastLearnedAt: '2026-12-03T18:04:13.418Z',
          visitCount: 3,
          totalMinutes: 12,
          masterySource: 'auto',
          masteryUpdatedAt: null,
        },
      },
    },
  });
  try {
    const response = await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    assert.equal(response.status, 200);
    const planCall = server.calls.find((item) => String(item.messages[0].content).includes('先定诊断方案'));
    assert.ok(planCall, '必须真的走方案阶段');
    const material = planCall.messages[1].content;
    assert.match(material, /大纲位置：第 2 章 向量 · 第 2.1 节 向量/);
    assert.match(material, /本章第 1\/2 节，章首，节首/);
    assert.match(material, /本节同级知识点：1 个/);
    assert.match(material, /同章其它点（前后在讲什么）：向量的运算/);
    assert.match(material, /重要性信号：证据 1 条、标星 是、掌握度 2\/5、被作业引用 1 次/);
    assert.match(material, /学生情况：学过（打开 3 次、最近一次 2026-12-03T18:04:13.418Z、累计 12 分钟）/);
    // 上下文放末尾，详解正文不能被挤掉
    assert.match(material, /秩是前驱个数/);
    assert.ok(material.indexOf('秩是前驱个数') < material.indexOf('# 上下文'), '详解在主材料里，上下文只追加');
  } finally {
    await server.close();
  }
});

test('POST /lesson/build：缺安全请求头 → 403，模型一次都不打', async () => {
  const server = await startServer();
  try {
    const response = await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' }, { withHeader: false });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error, 'need-request-header');
    assert.equal(server.calls.length, 0);
  } finally {
    await server.close();
  }
});

test('GET /lesson/get：知识点被重写过（generatedAt 变）→ 旧缓存标记 stale', async () => {
  const server = await startServer();
  try {
    await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    assert.equal((await (await fetch(`${server.baseUrl}/lesson/get?node=k_demo`)).json()).cached, true);

    const rewritten = makePoint({ generatedAt: '2026-12-01T00:00:00+08:00' });
    await server.store.writeDocument('knowledgeAnalysis', makeAnalysis(rewritten));

    const stale = await (await fetch(`${server.baseUrl}/lesson/get?node=k_demo`)).json();
    assert.equal(stale.cached, false);
    assert.equal(stale.lesson, null);
    assert.equal(stale.stale, true, '指纹变了就要让前端重新备课');
  } finally {
    await server.close();
  }
});

test('GET /lesson/get：旧 schema 缓存 → stale:true **且带回 lesson**（前端据此显示「重做一次」）', async () => {
  const server = await startServer();
  try {
    const file = CACHE_FILE(server.dir);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({
      version: 1,
      schemaVersion: 3,
      lesson: { schemaVersion: 3, nodeId: 'k_demo', title: '旧版 12 屏讲义', screens: [{ title: '第一屏', body: '旧版正文' }] },
      updatedAt: '2026-12-01T00:00:00.000Z',
    }), 'utf8');

    const response = await fetch(`${server.baseUrl}/lesson/get?node=k_demo`);
    assert.equal(response.status, 200);
    const stale = await response.json();
    assert.equal(stale.cached, false);
    assert.equal(stale.stale, true);
    assert.equal(stale.lesson.schemaVersion, 3, '必须把 lesson 带回来，前端才能判出「旧版格式」而不是「没备过课」');
    assert.equal(stale.lesson.title, '旧版 12 屏讲义');
  } finally {
    await server.close();
  }
});

test('POST /lesson/progress：一次上完 → 时长 / 行为 / 掌握度 / note / lastRun 五处都落盘', async () => {
  const server = await startServer();
  try {
    await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });

    const response = await jsonPost(`${server.baseUrl}/lesson/progress`, {
      node: 'k_demo',
      seconds: 600,
      completed: true,
      checks: { total: 5, correct: 4 },
      mistakes: ['把秩当成元素的值'],
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.ok, true);
    assert.equal(result.recorded, true);
    assert.equal(result.behaviorWritten, true);
    assert.equal(result.durationWritten, true);
    assert.equal(result.noteWritten, true);
    assert.equal(result.lastRunWritten, true);
    assert.equal(result.behavior.visitCount, 1);
    assert.equal(result.mastery.from, 0);
    assert.equal(result.mastery.to, 1, '打开过就该从「未学」推到「学过」');
    assert.equal(result.mastery.changed, true);

    const behavior = await readJsonFile(path.join(server.dir, '学习行为.json'));
    assert.equal(behavior.nodes.k_demo.visitCount, 1);
    assert.equal(behavior.nodes.k_demo.lastLearnedAt, '2026-12-02T13:00:00.000Z');

    const durations = await readJsonFile(path.join(server.dir, '学习记录', '学习时长.json'));
    assert.equal(durations.records.length, 1);
    assert.equal(durations.records[0].seconds, 600);
    assert.equal(durations.records[0].scopeType, 'node');
    assert.equal(durations.records[0].nodeId, 'k_demo');
    assert.equal(durations.records[0].endAt, '2026-12-02T13:00:00.000Z');
    assert.equal(durations.records[0].startAt, '2026-12-02T12:50:00.000Z');

    const network = await readJsonFile(path.join(server.dir, '知识点网络.json'));
    const node = network.nodes.find((item) => item.id === 'k_demo');
    assert.equal(node.mastery, 1);
    assert.match(node.note, /上课易错：把秩当成元素的值/, '易错点要追加进 note');

    const cache = await readJsonFile(CACHE_FILE(server.dir));
    assert.deepEqual(cache.lesson.lastRun, {
      at: '2026-12-02T13:00:00.000Z',
      seconds: 600,
      completed: true,
      checks: { total: 5, correct: 4 },
    });
  } finally {
    await server.close();
  }
});

test('POST /lesson/progress：<5 秒的碎片不记（与 learning durations 同口径）', async () => {
  const server = await startServer();
  try {
    const response = await jsonPost(`${server.baseUrl}/lesson/progress`, {
      node: 'k_demo',
      seconds: 3,
      completed: false,
      checks: { total: 5, correct: 3 },
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.ok, true);
    assert.equal(result.recorded, false);
    assert.equal(result.reason, 'too-short');
    assert.equal(await readJsonFile(path.join(server.dir, '学习记录', '学习时长.json')), null);
    const behavior = await readJsonFile(path.join(server.dir, '学习行为.json'));
    assert.deepEqual(behavior.nodes, {}, '碎片不记访问');
  } finally {
    await server.close();
  }
});

test('POST /lesson/progress：未知 node → 404，一个字节都不写', async () => {
  const server = await startServer();
  try {
    const response = await jsonPost(`${server.baseUrl}/lesson/progress`, {
      node: 'k_missing',
      seconds: 600,
      completed: true,
      checks: { total: 1, correct: 1 },
    });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error, 'unknown-node');
    const behavior = await readJsonFile(path.join(server.dir, '学习行为.json'));
    assert.deepEqual(behavior.nodes, {});
  } finally {
    await server.close();
  }
});



test('POST /lesson/retell：备过课才能重讲 → 200，写进摊平第 2 屏（b1 第 2 屏）的 retells，/lesson/get 带回', async () => {
  const server = await startServer();
  try {
    await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    const before = await readJsonFile(CACHE_FILE(server.dir));
    const beforeScreen2 = JSON.stringify(before.lesson.branches[1].screens[0]);
    const callsBefore = server.calls.length;

    const response = await jsonPost(`${server.baseUrl}/lesson/retell`, {
      nodeId: 'k_demo',
      screenIndex: 1,
      complaint: '为什么是数前面，不是数后面',
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.ok, true);
    assert.match(result.body, /换个说法/, '模型给的那段要原样回给前端');
    assert.equal(result.screenIndex, 1);
    assert.equal(result.retells.length, 1);
    assert.equal(result.retells[0].complaint, '为什么是数前面，不是数后面');
    assert.equal(result.keep, 5, '前端据此提示「最多留 5 条」');
    assert.equal(server.calls.length, callsBefore + 1, '重讲要真的打一次模型');

    const file = await readJsonFile(CACHE_FILE(server.dir));
    const screen = file.lesson.branches[0].screens[1];
    assert.equal(screen.retells.length, 1);
    assert.match(screen.retells[0].body, /换个说法/);
    assert.equal(JSON.stringify(file.lesson.branches[1].screens[0]), beforeScreen2, '别的屏一个字节都不许动');
    assert.equal(screen.body, before.lesson.branches[0].screens[1].body, '正文绝不能被覆盖');
    assert.equal(file.lesson.fingerprint, before.lesson.fingerprint, '指纹不许变');

    const got = await (await fetch(`${server.baseUrl}/lesson/get?node=k_demo`)).json();
    assert.equal(got.cached, true);
    assert.equal(got.lesson.branches[0].screens[1].retells.length, 1, '/lesson/get 要带回 retells');
  } finally {
    await server.close();
  }
});

test('POST /lesson/retell：finish_reason=length → 502 retell-truncated，半截说法不落盘', async () => {
  const server = await startServer({ retellOutput: { content: '{"body":"换个说法：先把数组想成一排人，只看你前', finishReason: 'length' } });
  try {
    await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    const before = await readJsonFile(CACHE_FILE(server.dir));

    const response = await jsonPost(`${server.baseUrl}/lesson/retell`, {
      nodeId: 'k_demo',
      screenIndex: 1,
      complaint: '没听懂',
    });
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error, 'retell-truncated');

    const after = await readJsonFile(CACHE_FILE(server.dir));
    assert.equal(after.lesson.branches[0].screens[1].retells, undefined, '截断的半句话不许写进缓存');
    assert.equal(after.updatedAt, before.updatedAt, '文件不该被碰');
  } finally {
    await server.close();
  }
});

test('POST /lesson/retell：没备过课 / 旧 schema → 404 lesson-not-cached，不打模型', async () => {
  const server = await startServer();
  try {
    const missing = await jsonPost(`${server.baseUrl}/lesson/retell`, { nodeId: 'k_demo', screenIndex: 0, complaint: '没懂' });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error, 'lesson-not-cached');
    assert.equal(server.calls.length, 0);

    const v1 = { version: 1, lesson: { nodeId: 'k_demo', title: '旧课', screens: makeRawLesson(8).screens } };
    await fs.mkdir(path.dirname(CACHE_FILE(server.dir)), { recursive: true });
    await fs.writeFile(CACHE_FILE(server.dir), JSON.stringify(v1), 'utf8');

    const stale = await jsonPost(`${server.baseUrl}/lesson/retell`, { nodeId: 'k_demo', screenIndex: 0, complaint: '没懂' });
    assert.equal(stale.status, 404);
    const staleResult = await stale.json();
    assert.equal(staleResult.error, 'lesson-not-cached');
    assert.match(staleResult.detail, /旧版/, '旧 schema 要说清楚，别让用户以为缓存坏了');
  } finally {
    await server.close();
  }
});

test('POST /lesson/retell：参数不对 → 400，缺安全头 → 403', async () => {
  const server = await startServer();
  try {
    await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    const calls = server.calls.length;

    const noHeader = await jsonPost(`${server.baseUrl}/lesson/retell`, { nodeId: 'k_demo', screenIndex: 0 }, { withHeader: false });
    assert.equal(noHeader.status, 403);

    const badNode = await jsonPost(`${server.baseUrl}/lesson/retell`, { nodeId: '../x', screenIndex: 0 });
    assert.equal(badNode.status, 400);
    assert.equal((await badNode.json()).error, 'bad-node-id');

    const badIndex = await jsonPost(`${server.baseUrl}/lesson/retell`, { nodeId: 'k_demo', screenIndex: 99, complaint: '没懂' });
    assert.equal(badIndex.status, 400);
    assert.equal((await badIndex.json()).error, 'bad-screen-index');

    const notInteger = await jsonPost(`${server.baseUrl}/lesson/retell`, { nodeId: 'k_demo', screenIndex: '1' });
    assert.equal(notInteger.status, 400);
    assert.equal((await notInteger.json()).error, 'bad-screen-index');

    const longComplaint = await jsonPost(`${server.baseUrl}/lesson/retell`, { nodeId: 'k_demo', screenIndex: 0, complaint: '啊'.repeat(121) });
    assert.equal(longComplaint.status, 400);
    assert.equal((await longComplaint.json()).error, 'bad-complaint');

    assert.equal(server.calls.length, calls, '参数不对一次模型都不该打');
  } finally {
    await server.close();
  }
});

test('POST /lesson/retell：同一屏 30 秒内最多 3 次 → 第 4 次 429，过窗口恢复', async () => {
  const server = await startServer();
  try {
    await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    for (let i = 0; i < 3; i += 1) {
      const response = await jsonPost(`${server.baseUrl}/lesson/retell`, { nodeId: 'k_demo', screenIndex: 0, complaint: `第 ${i + 1} 次` });
      assert.equal(response.status, 200);
    }
    const limited = await jsonPost(`${server.baseUrl}/lesson/retell`, { nodeId: 'k_demo', screenIndex: 0, complaint: '第 4 次' });
    assert.equal(limited.status, 429);
    assert.equal((await limited.json()).error, 'retell-too-frequent');

    server.clock.advance(31000);
    const afterWindow = await jsonPost(`${server.baseUrl}/lesson/retell`, { nodeId: 'k_demo', screenIndex: 0, complaint: '等过了' });
    assert.equal(afterWindow.status, 200, '过 30 秒的窗口就能再来一次');

    const file = await readJsonFile(CACHE_FILE(server.dir));
    assert.equal(file.lesson.branches[0].screens[0].retells.length, 4, '每屏最多 5 条，这次还没超');
  } finally {
    await server.close();
  }
});

test('POST /lesson/build：force 重建课件时 retells 清空（内容变了，旧说法就过期）', async () => {
  const server = await startServer();
  try {
    await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    await jsonPost(`${server.baseUrl}/lesson/retell`, { nodeId: 'k_demo', screenIndex: 0, complaint: '没懂' });
    assert.equal((await readJsonFile(CACHE_FILE(server.dir))).lesson.branches[0].screens[0].retells.length, 1);

    const rebuilt = await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo', force: true });
    assert.equal((await rebuilt.json()).ok, true);

    const file = await readJsonFile(CACHE_FILE(server.dir));
    assert.equal(file.lesson.branches[0].screens[0].retells, undefined, '重建后不许再带旧说法');
  } finally {
    await server.close();
  }
});

test('POST /lesson/build：finish_reason=length → 502 lesson-truncated，不写半成品', async () => {
  let calls = 0;
  const server = await startServer({
    deps: {
      assistantChat: async (input) => {
        calls += 1;
        const isPlan = String(input?.messages?.[0]?.content ?? '').includes('先定诊断方案');
        if (isPlan) return { ok: true, content: JSON.stringify(makeRawPlan()) };
        return { ok: true, content: '{"branches":[{"title":"半截', finishReason: 'length' };
      },
    },
  });
  try {
    const response = await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    assert.equal(response.status, 502);
    const result = await response.json();
    assert.equal(result.error, 'lesson-truncated');
    assert.equal(calls, 2, '方案 1 次 + 讲义 1 次；讲义截断不重试（重试也是写不完）');
    assert.equal(await readJsonFile(CACHE_FILE(server.dir)), null);
  } finally {
    await server.close();
  }
});

test('POST /lesson/build：补讲 body 超过 150 字 → 502，detail 指出硬上限（不是 warn）', async () => {
  const fat = makeRawLesson();
  fat.branches[1].screens[0].body = '甲'.repeat(151);
  const server = await startServer({ modelOutput: { content: JSON.stringify(fat) } });
  try {
    const response = await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    assert.equal(response.status, 502);
    const result = await response.json();
    assert.equal(result.error, 'lesson-invalid');
    assert.match(result.detail, /第 2 支的第 1 屏 body 有 151 字/);
    assert.match(result.detail, /上限 150 字/);
    assert.equal(server.calls.length, 3, '方案 1 次 + 诊断课 2 次（body 超限要重试一次）');
    assert.equal(await readJsonFile(CACHE_FILE(server.dir)), null);
  } finally {
    await server.close();
  }
});

test('POST /lesson/build：两支对着同一道诊断题 → 502，detail 指出 forItem 重复', async () => {
  const duplicated = makeRawLesson();
  duplicated.branches[1].forItem = 'd1';
  const server = await startServer({ modelOutput: { content: JSON.stringify(duplicated) } });
  try {
    const response = await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    assert.equal(response.status, 502);
    const result = await response.json();
    assert.equal(result.error, 'lesson-invalid');
    assert.match(result.detail, /两支都对着诊断题「d1」/);
    assert.equal(server.calls.length, 3, '方案 1 次 + 诊断课 2 次');
    assert.equal(await readJsonFile(CACHE_FILE(server.dir)), null);
  } finally {
    await server.close();
  }
});

test('POST /lesson/build：诊断题只有 2 道 → 502，detail 指出必须恰好 3 道', async () => {
  const two = makeRawLesson();
  two.diagnose.items = two.diagnose.items.slice(0, 2);
  const server = await startServer({ modelOutput: { content: JSON.stringify(two) } });
  try {
    const response = await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    assert.equal(response.status, 502);
    const result = await response.json();
    assert.equal(result.error, 'lesson-invalid');
    assert.match(result.detail, /diagnose\.items 是 2 条/);
    assert.match(result.detail, /恰好 3 条/);
    assert.equal(server.calls.length, 3, '方案 1 次 + 诊断课 2 次');
    assert.equal(await readJsonFile(CACHE_FILE(server.dir)), null);
  } finally {
    await server.close();
  }
});

test('POST /lesson/build：body 恰好 150 字 → 200（上限是 150，不是 149）', async () => {
  const edge = makeRawLesson();
  edge.branches[2].screens[1].body = '乙'.repeat(150);
  const server = await startServer({ modelOutput: { content: JSON.stringify(edge) } });
  try {
    const response = await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.ok, true);
    assert.equal(result.lesson.branches[2].screens[1].body.length, 150);
    assert.equal(result.lesson.variants.items.length, 2);
  } finally {
    await server.close();
  }
});

test('callMagpieLong：node:http 直连能出文；503 / 超时 / 非 JSON 都回结构化错误，不抛', async () => {
  let mode = 'ok';
  const stub = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      if (mode === 'hang') return; // 不回响应，专门测我们自己的 timeoutMs
      if (mode === 'bad') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end('{"error":"upstream"}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: ' 换个说法：只看前面有几个人。 ' }, finish_reason: 'stop' }] }));
    });
  });
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const { port } = stub.address();
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  try {
    const ok = await callMagpieLong({
      key: 'k',
      baseUrl,
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 100,
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.content, '换个说法：只看前面有几个人。', '首尾空白要裁掉');
    assert.equal(ok.finishReason, 'stop');
    assert.equal(ok.attempts.length, 1);

    mode = 'bad';
    const failed = await callMagpieLong({ key: 'k', baseUrl, messages: [{ role: 'user', content: 'hi' }], maxTokens: 100 });
    assert.equal(failed.ok, false);
    assert.equal(failed.error, 'assistant-unavailable');
    assert.equal(failed.detail, 'HTTP 503');

    mode = 'hang';
    const started = Date.now();
    const timedOut = await callMagpieLong({ key: 'k', baseUrl, messages: [{ role: 'user', content: 'hi' }], maxTokens: 100, timeoutMs: 120 });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.error, 'assistant-timeout', '我们自己的死线要生效（不是 undici 的 300s）');
    assert.ok(Date.now() - started < 2000);
  } finally {
    await new Promise((resolve) => stub.close(resolve));
  }
});

/** v5 风格锚：两道同章真题（挂在另一个知识点名下，所以不会进本点的「候选真题」）。 */
function makeStyleQuestions() {
  return [
    {
      id: 'q_vec_1',
      courseId: 'c_ds',
      homeworkSeq: 2,
      no: '2.4',
      kind: 'homework',
      prompt: '设 a=(1,2,3)、b=(0,1,2)，求 a·b 与 a×b。',
      answer: 'a·b=8',
      steps: ['把两组坐标写成列向量', '按内积定义逐项相乘再相加'],
      knowledgeNames: ['向量运算'],
    },
    {
      id: 'q_vec_2',
      courseId: 'c_ds',
      homeworkSeq: 3,
      no: '3.1',
      kind: 'homework',
      prompt: '证明向量组线性无关的充要条件。',
      answer: '秩等于个数',
      steps: ['写成矩阵', '看秩'],
      knowledgeNames: ['向量运算'],
    },
  ];
}

test('POST /lesson/build：注入同章真题 → 发给模型的消息里出现「# 同章真题」与题干片段（v5 风格锚）', async () => {
  const nodes = [makeNode(), makeNode({ id: 'k_vec', name: '向量运算', chapter: '第2章 向量' })];
  const server = await startServer({ nodes });
  try {
    await server.store.writeDocument('questions', {
      version: DOC_VERSION,
      questions: makeStyleQuestions(),
      updatedAt: null,
    });
    const response = await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.ok, true);
    assert.equal(result.lesson.schemaVersion, 5);

    // 本点（向量的秩）自己没有真题 —— 候选真题段照旧是空；同章真题段要有内容
    assert.equal(server.calls.length, 2, '方案 + 诊断课各一次');
    const planUser = server.calls[0].messages[1].content;
    assert.match(planUser, /# 同章真题（风格锚/, '方案阶段的材料要有同章真题段');
    assert.match(planUser, /第 2 次作业 第 2\.4 题/, '要带作业序号与题号');
    assert.match(planUser, /设 a=\(1,2,3\)/, '题干片段必须真的进 prompt');
    assert.equal(planUser.includes('本点附近没有可参考的真题'), false, '有样例时不许再写「没有可参考的真题」');

    const lessonUser = server.calls[1].messages[1].content;
    assert.match(lessonUser, /# 同章真题/, '诊断课阶段也要带风格锚（两段共用材料）');
    assert.match(lessonUser, /证明向量组线性无关的充要条件/, '第二道锚也要进 prompt');
    assert.match(server.calls[1].messages[0].content, /不许照抄锚里的题干/, 'system 里要有「不许照抄」的硬规则');
    assert.equal(result.lesson.diagnose.items.every((item) => item.stemSource === 'generated'), true, '锚不等于本点真题，仍全标 generated');
  } finally {
    await server.close();
  }
});

test('POST /lesson/build：注入 0 条真题 → 写明「本点附近没有可参考的真题」，stemSource 仍全为 generated', async () => {
  const server = await startServer();
  try {
    const response = await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.ok, true);

    const planUser = server.calls[0].messages[1].content;
    assert.match(planUser, /# 同章真题/, '段标题照旧在（只是内容为空）');
    assert.match(planUser, /本点附近没有可参考的真题，按教材口径出题/);
    assert.equal(planUser.includes('第 2.4 题'), false, '没有样例时不许凭空出现题号');

    assert.equal(result.lesson.diagnose.items.length, 3);
    assert.equal(result.lesson.diagnose.items.every((item) => item.stemSource === 'generated'), true, '没有候选真题就只能标 generated');
    assert.equal(result.lesson.variants.items.every((item) => item.stemSource === 'generated'), true);
  } finally {
    await server.close();
  }
});
