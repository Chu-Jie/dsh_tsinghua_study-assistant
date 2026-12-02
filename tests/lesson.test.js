/**
 * 「上课」后端纯逻辑与缓存的单元测试（2026-12-02 C 路线第一版）。
 * 运行：npm test
 *
 * 红线：**不联网**。模型调用一律用注入的假 `chat`；缓存读写只在临时目录里。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { promises as fs } from 'node:fs';

import {
  LESSON_DIR_NAME,
  LESSON_MAX_SCREENS,
  LESSON_MIN_SCREENS,
  buildLesson,
  composeLessonNote,
  extractLessonJson,
  lessonCachePath,
  lessonFingerprint,
  normalizeLesson,
  normalizeTexDelimiters,
  readLesson,
  updateLessonLastRun,
  writeLesson,
} from '../lib/lesson.js';
import { makeTempDir, removeTempDir } from './_tmpdir.js';

/** 一屏最小合法讲稿。 */
function makeScreen(index) {
  return {
    title: `第 ${index + 1} 屏｜把概念讲清楚`,
    body: `这是第 ${index + 1} 屏的讲稿。先承接上一屏，再把这一屏的核心说清楚：向量的秩是位置，不是值。`,
    visual: { kind: 'formula', content: '$r = \\text{前驱个数}$' },
    check: {
      question: `第 ${index + 1} 屏的结论是什么？`,
      options: ['秩是元素的值', '秩是前驱个数', '秩等于数组长度'],
      answer: 1,
      explain: '秩按定义是前驱个数，不是元素内容。',
    },
  };
}

/** 一份合法的课（默认 6 屏）。 */
function makeRawLesson(screens = 6, patch = {}) {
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

test('normalizeLesson：6 屏合法课原样收下，固定 schema 与指纹', () => {
  const result = normalizeLesson(makeRawLesson(6), {
    nodeId: 'k_demo',
    fingerprint: '2026-11-23T23:50:50+08:00|10163',
    generatedAt: '2026-12-02T12:00:00.000Z',
    model: 'group/wb',
  });
  assert.equal(result.ok, true);
  const lesson = result.lesson;
  assert.equal(lesson.version, 1);
  assert.equal(lesson.nodeId, 'k_demo');
  assert.equal(lesson.screens.length, 6);
  assert.equal(lesson.screens[0].check.answer, 1, 'answer 必须保持 0 基下标，不能自作主张 +1');
  assert.deepEqual(lesson.summary, { takeaways: ['秩是前驱个数'], nextNodes: ['k_next'] });
  assert.equal(lesson.fingerprint, '2026-11-23T23:50:50+08:00|10163');
  assert.equal(lesson.model, 'group/wb');
  assert.equal(lesson.generatedAt, '2026-12-02T12:00:00.000Z');
});

test('normalizeLesson：屏数必须在 6~10，少一屏多一屏都拒收', () => {
  const tooFew = normalizeLesson(makeRawLesson(LESSON_MIN_SCREENS - 1), { nodeId: 'k_demo' });
  assert.equal(tooFew.ok, false);
  assert.match(tooFew.detail, /5 屏/);
  const tooMany = normalizeLesson(makeRawLesson(LESSON_MAX_SCREENS + 1), { nodeId: 'k_demo' });
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.detail, /11 屏/);
});

test('normalizeLesson：answer 只认 0 基下标，越界 / 非整数直接拒收', () => {
  const outOfRange = makeRawLesson(6);
  outOfRange.screens[0].check.answer = 3;
  const result = normalizeLesson(outOfRange, { nodeId: 'k_demo' });
  assert.equal(result.ok, false);
  assert.match(result.detail, /越界/);

  const notInteger = makeRawLesson(6);
  notInteger.screens[0].check.answer = '1';
  const bad = normalizeLesson(notInteger, { nodeId: 'k_demo' });
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /不是整数/);
});

test('normalizeLesson：formula 的 \\( \\) / \\[ \\] 归一成 $…$，没有美元符号就拒收', () => {
  assert.equal(normalizeTexDelimiters('公式 \\(a+b\\) 与 \\[c=d\\]'), '公式 $a+b$ 与 $$c=d$$');
  const ok = makeRawLesson(6);
  ok.screens[0].visual.content = '\\(r = 3\\)';
  const result = normalizeLesson(ok, { nodeId: 'k_demo' });
  assert.equal(result.ok, true);
  assert.equal(result.lesson.screens[0].visual.content, '$r = 3$');

  const bad = makeRawLesson(6);
  bad.screens[0].visual = { kind: 'formula', content: 'r = 3' };
  const rejected = normalizeLesson(bad, { nodeId: 'k_demo' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /没有用 \$/);
});

test('normalizeLesson：visual 缺 kind 时按内容兜底（表格 / 列表 / 公式）', () => {
  const lesson = makeRawLesson(6);
  lesson.screens[0].visual = '| 操作 | 代价 |\n| --- | --- |\n| 取秩 | O(1) |';
  lesson.screens[1].visual = '- 第一点\n- 第二点';
  lesson.screens[2].visual = { content: '$O(1)$' };
  const result = normalizeLesson(lesson, { nodeId: 'k_demo' });
  assert.equal(result.ok, true);
  assert.equal(result.lesson.screens[0].visual.kind, 'table');
  assert.equal(result.lesson.screens[1].visual.kind, 'list');
  assert.equal(result.lesson.screens[2].visual.kind, 'formula');
});

test('extractLessonJson：剥 ```json 围栏、忽略前后废话，只认含 screens 的对象', () => {
  const fenced = '好的，这是结果：\n```json\n{"ok":true,"screens":[{"body":"x"}]}\n```\n讲完了。';
  assert.deepEqual(extractLessonJson(fenced), { ok: true, screens: [{ body: 'x' }] });
  assert.equal(extractLessonJson('{"foo":1}'), null, '没有 screens 的对象不算课');
  assert.equal(extractLessonJson('完全不是 JSON'), null);
});

test('buildLesson：一次成功时只调一次模型，prompt 带上详解与公式', async () => {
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
  const fake = makeChat([{ content: `\`\`\`json\n${JSON.stringify(makeRawLesson(6))}\n\`\`\`` }]);
  const built = await buildLesson({ point, node, course: { name: '数据结构' }, chat: fake.chat });

  assert.equal(built.ok, true);
  assert.equal(built.attempts, 1);
  assert.equal(fake.calls.length, 1);
  const userText = fake.calls[0].messages[1].content;
  assert.match(userText, /秩是前驱个数/, '详解正文必须进 prompt');
  assert.match(userText, /r = rank\(e\)/, '公式必须进 prompt');
  assert.match(userText, /把秩当成值/, '易错必须进 prompt');
  assert.equal(built.lesson.fingerprint, `2026-11-23T23:50:50+08:00|${explain.length}`);
});

test('buildLesson：结构不合格时重试一次，第二次合格就收下', async () => {
  const bad = makeRawLesson(5);
  const fake = makeChat([
    { content: JSON.stringify(bad) },
    { content: JSON.stringify(makeRawLesson(8)) },
  ]);
  const built = await buildLesson({
    point: { id: 'k_demo', title: 'x', explain: 'y'.repeat(100) },
    node: { id: 'k_demo' },
    chat: fake.chat,
  });
  assert.equal(built.ok, true);
  assert.equal(built.attempts, 2);
  assert.equal(built.lesson.screens.length, 8);
  assert.equal(fake.calls.length, 2);
  assert.match(fake.calls[1].messages.at(-1).content, /上一次输出没通过结构校验/, '重试时要告诉模型哪里不合规');
});

test('buildLesson：两次都不合格返回结构化错误，不产出半成品', async () => {
  const fake = makeChat([{ content: JSON.stringify(makeRawLesson(4)) }]);
  const built = await buildLesson({
    point: { id: 'k_demo', title: 'x', explain: 'y' },
    node: { id: 'k_demo' },
    chat: fake.chat,
  });
  assert.equal(built.ok, false);
  assert.equal(built.error, 'lesson-invalid');
  assert.match(built.detail, /4 屏/);
  assert.equal(built.lesson, undefined);
});

test('buildLesson：通道失败（null / ok:false）直接回 lesson-unavailable，不假装成功', async () => {
  const fake = makeChat([null]);
  const built = await buildLesson({
    point: { id: 'k_demo', title: 'x', explain: 'y' },
    node: { id: 'k_demo' },
    chat: fake.chat,
  });
  assert.equal(built.ok, false);
  assert.equal(built.error, 'lesson-unavailable');

  const rejected = await buildLesson({
    point: { id: 'k_demo', title: 'x', explain: 'y' },
    node: { id: 'k_demo' },
    chat: async () => ({ ok: false, error: 'assistant-timeout', detail: '请求超时' }),
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error, 'assistant-timeout');
  assert.equal(rejected.detail, '请求超时');
});

test('缓存：写入 → 读回逐字一致，路径落在 学习台/授课缓存/<nodeId>.json', async () => {
  const dir = await makeTempDir('lesson-cache-');
  try {
    const built = normalizeLesson(makeRawLesson(6), { nodeId: 'k_demo', fingerprint: 'f|1' });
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

    await fs.writeFile(lessonCachePath(dir, 'k_short'), JSON.stringify({ version: 1, lesson: { screens: [] } }), 'utf8');
    assert.equal((await readLesson({ dataDir: dir, nodeId: 'k_short' })).status, 'corrupt');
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
      () => writeLesson({ dataDir: dir, nodeId: '../escape', lesson: makeRawLesson(6) }),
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
    const built = normalizeLesson(makeRawLesson(6), { nodeId: 'k_demo', fingerprint: 'f|2' });
    await writeLesson({ dataDir: dir, nodeId: 'k_demo', lesson: built.lesson });
    const lastRun = { at: '2026-12-02T13:00:00.000Z', seconds: 600, completed: true, checks: { total: 6, correct: 5 } };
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

test('fingerprint：generatedAt 变了或详解长度变了都会失效', () => {
  const base = { generatedAt: '2026-11-23T23:50:50+08:00', explain: 'x'.repeat(100) };
  assert.equal(lessonFingerprint(base), '2026-11-23T23:50:50+08:00|100');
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
