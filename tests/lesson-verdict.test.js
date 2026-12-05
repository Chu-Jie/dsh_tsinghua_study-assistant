/**
 * `/lesson/progress` 的「结课判过」测试（2026-12-05 今日学习路线卡）。
 *
 * 钉住四件事：
 *   1. `passed:true` → `lastResult=pass / passedAt / passCount+1` 落进 学习行为.json；
 *   2. `passed:false` → `lastResult=fail / failCount+1`，**保留**上次的 passedAt；
 *   3. 不传 `passed` → 一个字节的新字段都不写（向后兼容）；
 *   4. `validateDoc` 的白名单不把新字段剥掉（读回一次就证明它过得了校验）。
 * 另外：判过专用请求可以发 `seconds: 0` —— 不追加学习时长、不刷 visitCount、不覆盖 lastRun。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { promises as fs } from 'node:fs';

import { createStore } from '../lib/store.js';
import { createApiHandler, API_PREFIX, REQUEST_HEADER } from '../lib/api.js';
import { DOC_VERSION, validateDoc } from '../lib/core.js';
import { makeTempDir, removeTempDir } from './_tmpdir.js';

function makeClock(startIso = '2026-12-05T13:00:00.000Z') {
  let at = new Date(startIso).getTime();
  return {
    now: () => new Date(at),
    advance(ms) { at += ms; },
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
  const dir = await makeTempDir('study-assistant-verdict-');
  const store = createStore(dir);
  await store.init();
  await store.writeDocument('knowledgeNetwork', {
    version: DOC_VERSION,
    nodes: [makeNode()],
    edges: [],
    updatedAt: null,
  });
  if (options.behavior !== undefined) await store.writeDocument('learningBehavior', options.behavior);

  const clock = makeClock(options.startIso);
  const handler = createApiHandler({
    store,
    dataDir: dir,
    backupKeep: 3,
    now: () => clock.now(),
    logger: { error() {}, info() {}, warn() {} },
    assistantChat: async () => ({ content: '{}' }),
  });
  const server = http.createServer((req, res) => {
    handler(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}${API_PREFIX}`,
    dir,
    clock,
    store,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await removeTempDir(dir);
    },
  };
}

function post(url, body) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [REQUEST_HEADER]: '1' },
    body: JSON.stringify(body),
  });
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

const BEHAVIOR_FILE = (dir) => path.join(dir, '学习行为.json');
const DURATION_FILE = (dir) => path.join(dir, '学习记录', '学习时长.json');

test('判「学会了」：写 lastResult=pass / passedAt / passCount，且能通过 validateDoc 读回', async () => {
  const server = await startServer();
  try {
    const response = await post(`${server.baseUrl}/lesson/progress`, {
      node: 'k_demo',
      seconds: 600,
      completed: true,
      checks: { total: 5, correct: 4 },
      passed: true,
      screenIndex: 3,
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.ok, true);
    assert.equal(result.verdict, 'pass');
    assert.equal(result.screenIndex, 3);
    assert.equal(result.behaviorWritten, true);

    const behavior = await readJson(BEHAVIOR_FILE(server.dir));
    const record = behavior.nodes.k_demo;
    assert.equal(record.lastResult, 'pass');
    assert.equal(record.passedAt, '2026-12-05T13:00:00.000Z');
    assert.equal(record.passCount, 1);
    assert.equal(record.failCount, 0);
    assert.equal(record.visitCount, 1, '这一次 600 秒照旧记访问');

    // 读回走的是 store.readDocument → 内部会跑 validateDoc：能读出来就说明白名单没剥字段
    const again = await server.store.readDocument('learningBehavior');
    assert.equal(again.ok, true, `读回失败：${again.reason}`);
    assert.equal(again.doc.nodes.k_demo.lastResult, 'pass');
    assert.deepEqual(validateDoc('learningBehavior', behavior), { ok: true });

    // 卡面验收第 5 条：GET /state 能读回新字段（证明没被 /state 的输出链路剥掉）
    const state = await (await fetch(`${server.baseUrl}/state?doc=learningBehavior`)).json();
    assert.equal(state.ok, true);
    assert.equal(state.doc.nodes.k_demo.lastResult, 'pass');
    assert.equal(state.doc.nodes.k_demo.passCount, 1);
  } finally {
    await server.close();
  }
});

test('判「还没学会」：failCount+1，passedAt 保留上次判过的时间', async () => {
  const server = await startServer({
    behavior: {
      version: DOC_VERSION,
      nodes: {
        k_demo: {
          firstLearnedAt: '2026-11-25T14:08:16.452Z',
          lastLearnedAt: '2026-12-05T12:50:00.000Z',
          visitCount: 3,
          totalMinutes: 0,
          masterySource: 'auto',
          masteryUpdatedAt: null,
          lastResult: 'pass',
          passedAt: '2026-12-04T10:00:00.000Z',
          passCount: 2,
          failCount: 1,
        },
      },
      updatedAt: null,
    },
    startIso: '2026-12-05T13:00:00.000Z',
  });
  try {
    const response = await post(`${server.baseUrl}/lesson/progress`, {
      node: 'k_demo',
      seconds: 0,
      completed: true,
      checks: { total: 5, correct: 2 },
      passed: false,
      screenIndex: 1,
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.verdict, 'fail');

    const behavior = await readJson(BEHAVIOR_FILE(server.dir));
    const record = behavior.nodes.k_demo;
    assert.equal(record.lastResult, 'fail');
    assert.equal(record.failCount, 2);
    assert.equal(record.passCount, 2, 'passCount 不动');
    assert.equal(record.passedAt, '2026-12-04T10:00:00.000Z', '没过不清空上次判过的时间');
    assert.equal(record.visitCount, 3, 'seconds 0 的判定请求不刷访问次数');

    // 判定专用请求不该再追加一条学习时长
    assert.equal(await readJson(DURATION_FILE(server.dir)), null, '判过不重复计时长');
    assert.equal(result.durationWritten, false);
    assert.equal(result.lastRunWritten, false, '不覆盖上完那一刻的 lastRun');
  } finally {
    await server.close();
  }
});

test('向后兼容：不传 passed 的老请求照旧 200，一个判过字段都不写', async () => {
  const server = await startServer();
  try {
    const response = await post(`${server.baseUrl}/lesson/progress`, {
      node: 'k_demo',
      seconds: 600,
      completed: true,
      checks: { total: 5, correct: 4 },
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.ok, true);
    assert.equal(result.verdict, null);
    assert.equal(result.behaviorWritten, true, '老口径仍记访问');

    const behavior = await readJson(BEHAVIOR_FILE(server.dir));
    const record = behavior.nodes.k_demo;
    assert.equal(record.visitCount, 1);
    assert.equal(Object.prototype.hasOwnProperty.call(record, 'lastResult'), false, '不传就不写 lastResult');
    assert.equal(Object.prototype.hasOwnProperty.call(record, 'passCount'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(record, 'passedAt'), false);
    // 老请求仍然照旧记时长
    const durations = await readJson(DURATION_FILE(server.dir));
    assert.equal(durations.records.length, 1);
    assert.equal(durations.records[0].seconds, 600);
  } finally {
    await server.close();
  }
});

test('passed 传成字符串 → 400 bad-passed，一个字节都不写', async () => {
  const server = await startServer();
  try {
    const response = await post(`${server.baseUrl}/lesson/progress`, {
      node: 'k_demo',
      seconds: 600,
      completed: true,
      checks: { total: 5, correct: 4 },
      passed: 'true',
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'bad-passed');
    const behavior = await readJson(BEHAVIOR_FILE(server.dir));
    assert.deepEqual(behavior.nodes, {});
    assert.equal(await readJson(DURATION_FILE(server.dir)), null);
  } finally {
    await server.close();
  }
});

test('validateDoc：坏 lastResult / 负 passCount / 坏 passedAt 全部拒写', async () => {
  const base = {
    version: DOC_VERSION,
    nodes: {
      k_demo: {
        firstLearnedAt: null,
        lastLearnedAt: null,
        visitCount: 1,
        totalMinutes: 0,
        masterySource: 'auto',
        masteryUpdatedAt: null,
      },
    },
    updatedAt: null,
  };
  assert.equal(validateDoc('learningBehavior', base).ok, true);
  const patch = (fields) => ({ ...base, nodes: { k_demo: { ...base.nodes.k_demo, ...fields } } });
  assert.equal(validateDoc('learningBehavior', patch({ lastResult: 'pass', passedAt: '2026-12-05T13:00:00.000Z', passCount: 2, failCount: 1 })).ok, true);
  assert.equal(validateDoc('learningBehavior', patch({ lastResult: 'ok' })).reason, 'behavior-bad-last-result');
  assert.equal(validateDoc('learningBehavior', patch({ passCount: -1 })).reason, 'behavior-bad-pass-count');
  assert.equal(validateDoc('learningBehavior', patch({ failCount: 1.5 })).reason, 'behavior-bad-fail-count');
  assert.equal(validateDoc('learningBehavior', patch({ passedAt: '昨天' })).reason, 'behavior-bad-passed-at');
});
