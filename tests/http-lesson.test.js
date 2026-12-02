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
import { createApiHandler, API_PREFIX, REQUEST_HEADER } from '../lib/api.js';
import { DOC_VERSION } from '../lib/core.js';
import { makeTempDir, removeTempDir } from './_tmpdir.js';

function makeClock(startIso = '2026-12-02T13:00:00.000Z') {
  let at = new Date(startIso).getTime();
  return {
    now: () => new Date(at),
    advance(ms) { at += ms; },
  };
}

function makeScreen(index) {
  return {
    title: `第 ${index + 1} 屏｜为什么是秩`,
    body: `这是第 ${index + 1} 屏。秩是前驱个数，不是元素的值；先看位置，再谈内容。`,
    visual: { kind: 'formula', content: '$r = \\text{前驱个数}$' },
    check: {
      question: '秩的定义是什么？',
      options: ['元素的值', '前驱个数', '数组长度'],
      answer: 1,
      explain: '秩按定义是前驱个数。',
    },
  };
}

function makeRawLesson(screens = 6) {
  return {
    version: 1,
    title: '向量的秩：一节课',
    goals: ['能说出秩的定义'],
    screens: Array.from({ length: screens }, (_, index) => makeScreen(index)),
    summary: { takeaways: ['秩是前驱个数'], nextNodes: [] },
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
      return options.modelOutput ?? { content: `\`\`\`json\n${JSON.stringify(makeRawLesson(6))}\n\`\`\`` };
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

test('POST /lesson/build：生成一次 → 写 授课缓存/k_demo.json，返回 6 屏课', async () => {
  const server = await startServer();
  try {
    const response = await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.ok, true);
    assert.equal(result.cached, false);
    assert.equal(result.lesson.screens.length, 6);
    assert.equal(result.lesson.nodeId, 'k_demo');
    assert.equal(result.attempts, 1);
    assert.equal(server.calls.length, 1, '头一次必须真的打一次模型');

    const file = await readJsonFile(CACHE_FILE(server.dir));
    assert.equal(file.lesson.screens.length, 6, '缓存里存的是完整课');
    assert.equal(file.lesson.fingerprint, `${server.point.generatedAt}|${server.point.explain.length}`);

    const again = await fetch(`${server.baseUrl}/lesson/get?node=k_demo`);
    const cached = await again.json();
    assert.equal(cached.cached, true, '写完之后 get 必须秒开');
    assert.equal(cached.lesson.screens.length, 6);
  } finally {
    await server.close();
  }
});

test('POST /lesson/build：命中缓存且指纹没变 → 直接回缓存，不再打模型', async () => {
  const server = await startServer();
  try {
    await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    assert.equal(server.calls.length, 1);

    const second = await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    const result = await second.json();
    assert.equal(result.ok, true);
    assert.equal(result.cached, true);
    assert.equal(server.calls.length, 1, '缓存命中时一次模型都不该打');
  } finally {
    await server.close();
  }
});

test('POST /lesson/build：force:true 强制重生成（指纹没变也打模型）', async () => {
  const server = await startServer();
  try {
    const first = await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    assert.equal((await first.json()).cached, false);
    assert.equal(server.calls.length, 1);

    const forced = await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo', force: true });
    const result = await forced.json();
    assert.equal(result.ok, true);
    assert.equal(result.cached, false);
    assert.equal(server.calls.length, 2, 'force 时要重新备一次课');
  } finally {
    await server.close();
  }
});

test('POST /lesson/build：模型两次都不合格 → 502 lesson-invalid，且一个字节都不写缓存', async () => {
  const server = await startServer({ modelOutput: { content: '{"title":"空课","screens":[]}' } });
  try {
    const response = await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });
    assert.equal(response.status, 502);
    const result = await response.json();
    assert.equal(result.ok, false);
    assert.equal(result.error, 'lesson-invalid');
    assert.match(result.detail, /screens 是 0 屏/);
    assert.equal(server.calls.length, 2, '结构不合格只重试一次');
    assert.equal(await readJsonFile(CACHE_FILE(server.dir)), null, '半成品绝不能进缓存');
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

test('POST /lesson/progress：一次上完 → 时长 / 行为 / 掌握度 / note / lastRun 五处都落盘', async () => {
  const server = await startServer();
  try {
    await jsonPost(`${server.baseUrl}/lesson/build`, { node: 'k_demo' });

    const response = await jsonPost(`${server.baseUrl}/lesson/progress`, {
      node: 'k_demo',
      seconds: 600,
      completed: true,
      checks: { total: 6, correct: 5 },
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
      checks: { total: 6, correct: 5 },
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
      checks: { total: 6, correct: 2 },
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
