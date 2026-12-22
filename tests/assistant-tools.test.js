/**
 * 学习助手只读本地工具（v3，2026-12-22）单元测试。
 *
 * 覆盖：
 *   - 工具定义与调度（8 个工具、未知工具 / 坏参数不抛）；
 *   - 学习台结构化数据：search_study_data 各类 kind、read_study_item 三档（meta/explain/full）；
 *   - 文件：search_files（文件名/内容/跳过学习台 JSON）、list_dir、read_file（行号）；
 *   - 资料正文：read_material 文字层 / OCR 页 / 未取字 / 不存在；
 *   - 图片与 PDF：view_image（dataUrl）、view_pdf（注入 renderPdf，超范围报错）；
 *   - 路径越界（..、_工具、允许范围外绝对路径）一律拒绝；
 *   - runAssistantWithTools 循环：工具→role:tool→最终回答、只调一次 chat、工具失败不炸、
 *     图片以 user 多模态消息回给模型、轮次上限后不带 tools 收尾、4xx 降级无工具重试、
 *     chat 抛错与工具总数上限。
 *
 * 全部不真打网络、不碰真实数据目录（每个用例独立临时目录）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  ASSISTANT_MAX_TOOL_ROUNDS,
  ASSISTANT_TOOL_DEFS,
  ASSISTANT_TOOL_NAMES,
  createAssistantToolContext,
  executeAssistantTool,
  localStudyEvidence,
  runAssistantWithTools,
} from '../lib/assistant-tools.js';
import { makeTempDir, removeTempDir } from './_tmpdir.js';

const NODE_ID = 'k_test_0001';
const QUESTION_ID = 'q_test_0001';
const TASK_ID = 't_test_0001';
const SCHEDULE_ID = 's_test_0001';
const COURSE_ID = 'c_phy';

/** 测试用学习台数据（内存版，getDoc 直接返回）。 */
function makeDocs() {
  return {
    courses: {
      version: 1,
      courses: [{ id: COURSE_ID, name: '大学物理B(2)', aliases: ['物理', '大物'], teacher: '张老师', note: '工作区目录：物理/' }],
    },
    knowledgeNetwork: {
      version: 1,
      nodes: [{
        id: NODE_ID,
        name: '电偶极子',
        courseId: COURSE_ID,
        chapter: '第12章 静电场',
        section: '12.3',
        subsection: null,
        aliases: ['电偶极矩', '轴线上场强'],
        mastery: 2,
        marked: true,
        note: '考试重点',
        evidence: [],
      }],
      edges: [],
    },
    knowledgeAnalysis: {
      version: 1,
      courses: [{
        courseId: COURSE_ID,
        name: '大学物理B(2)',
        points: [{
          id: NODE_ID,
          no: '12.3',
          title: '电偶极子',
          keywords: ['电偶极子', '偶极矩'],
          explain: '偶极子的电场由两个等量异号点电荷叠加得到，远场按 1/r^3 衰减。',
          analogy: '像一对靠得很近的异号电荷。',
          formulas: [{ tex: 'E = kp/r^3', plain: '远场场强与距离三次方成反比' }],
          pitfalls: ['把偶极矩方向当成电场方向。'],
          examples: [{ prompt: '求轴线上场强', steps: ['叠加后取极限'], answer: 'E = 2kp/r^3' }],
          sources: [{ file: '物理/教材/大学物理.pdf', page: 88, quote: '偶极子远处电场……' }],
        }],
      }],
    },
    questions: {
      version: 1,
      questions: [{
        id: QUESTION_ID,
        courseId: COURSE_ID,
        homeworkSeq: 1,
        no: '12.7',
        prompt: '求电偶极子在 xy 平面内的场分布。',
        steps: ['先写电势，再求梯度。'],
        answer: 'E(x,y) = ...',
        knowledgeNames: ['电偶极子'],
        sourceFile: '物理/作业/第01次作业_原题.pdf',
        page: 1,
      }],
    },
    tasks: {
      version: 1,
      tasks: [{ id: TASK_ID, title: '物理第 01 次作业', courseId: COURSE_ID, kind: 'homework', due: '2026-09-21', status: 'pending', note: '' }],
    },
    schedule: {
      version: 1,
      entries: [{ id: SCHEDULE_ID, title: '看电偶极子', date: '2026-12-22', time: '09:00', endTime: '11:00', note: '', location: '图书馆', category: 'study' }],
    },
    materials: {
      version: 1,
      files: [
        { path: '物理/作业/第01次作业_原题.pdf', courseId: COURSE_ID, kind: 'homework', text: { outFile: '物理/作业/第01次作业_原文.md' } },
        { path: '物理/教材/大学物理.pdf', courseId: COURSE_ID, kind: 'book', ocr: { done: true, pages: 2, outDir: '物理/教材/大学物理_OCR' } },
        { path: '物理/作业/还没取字.pdf', courseId: COURSE_ID, kind: 'homework' },
      ],
    },
    term: {
      version: 1,
      terms: [{ id: 's_2026fall', name: '2026 秋', startDate: '2026-09-01', endDate: '2027-01-15', totalWeeks: 16, isCurrent: true }],
      currentId: 's_2026fall',
    },
  };
}

/**
 * 建一个假工作区：7 个学科目录里只放本测试用到的文件 + 学习台数据目录。
 * 把 `学习台/知识点网络.json` 也写成真文件，验证 search_files 会跳过学习台 JSON。
 */
async function makeFixture() {
  const ws = await makeTempDir('study-assistant-tools-');
  const dataDir = path.join(ws, '学习台');
  const docs = makeDocs();
  const writes = [
    ['物理/笔记/第一章.md', '# 第一章 静电场\n\n麦克斯韦方程组描述了电场与磁场的统一。\n电偶极子由两个等量异号电荷组成。\n磁场的高斯定律。\n'],
    ['物理/作业/第01次作业_原文.md', '# 物理第 01 次作业\n1. 求电偶极子的场分布。\n'],
    ['物理/教材/大学物理_OCR/gemini-page01.md', '第 1 页 OCR 正文：静电场。'],
    ['物理/教材/大学物理_OCR/tier-gemini-page02.md', '第 2 页 OCR 正文：电偶极子。'],
    ['数据结构/答案/第1次/解答.md', '# 解答\n第一行\n麦克斯韦方程组与电偶极子都在这份解答里。\n'],
    ['学习台/知识点网络.json', JSON.stringify({ version: 1, nodes: [{ id: NODE_ID, name: '电偶极子' }], edges: [] })],
  ];
  for (const [rel, content] of writes) {
    const abs = path.join(ws, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
  await fs.mkdir(path.join(ws, '物理', '作业'), { recursive: true });
  await fs.mkdir(path.join(ws, '物理', '教材'), { recursive: true });
  // 假 PDF 字节：view_pdf 测试注入 renderPdf，文件内容本身不会被解析
  await fs.writeFile(path.join(ws, '物理', '教材', '大学物理.pdf'), Buffer.from('%PDF-1.4\nfake pdf\n'), 'utf8');
  await fs.writeFile(
    path.join(ws, '物理', '笔记', '示意图.png'),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]),
  );
  // 工作区外的文件：用来验证越界拒绝
  await fs.writeFile(path.join(path.dirname(ws), `outside-${path.basename(ws)}.txt`), 'outside', 'utf8');
  const ctx = createAssistantToolContext({
    dataDir,
    workspaceRoot: ws,
    getDoc: async (key) => docs[key] ?? null,
  });
  return { ws, dataDir, docs, ctx };
}

// ---------------------------------------------------------------------------
// 工具定义与调度
// ---------------------------------------------------------------------------

test('工具定义：8 个只读工具齐全，名字与 schema 稳定', () => {
  assert.deepEqual([...ASSISTANT_TOOL_NAMES], [
    'search_study_data',
    'read_study_item',
    'read_material',
    'search_files',
    'list_dir',
    'read_file',
    'view_image',
    'view_pdf',
  ]);
  assert.equal(ASSISTANT_TOOL_DEFS.length, 8);
  for (const def of ASSISTANT_TOOL_DEFS) {
    assert.equal(def.type, 'function');
    assert.equal(typeof def.function.description, 'string');
    assert.ok(def.function.description.length > 10, `${def.function.name} 要有说明`);
    assert.equal(def.function.parameters.type, 'object');
    assert.ok(
      def.function.parameters.required === undefined || Array.isArray(def.function.parameters.required),
      `${def.function.name} 的 required 要么没有（无必填参数）要么是数组`,
    );
  }
});

test('executeAssistantTool：未知工具 / 坏 JSON / 非对象参数 → 失败文本，不抛', async () => {
  const { ctx } = await makeFixture();
  const unknown = await executeAssistantTool('不存在的工具', {}, ctx);
  assert.equal(unknown.ok, false);
  assert.match(unknown.text, /未知工具/);
  assert.match(unknown.text, /search_study_data/, '错误里带可用工具名');

  const badJson = await executeAssistantTool('search_study_data', '{bad', ctx);
  assert.equal(badJson.ok, false);
  assert.match(badJson.text, /合法 JSON/);

  const notObject = await executeAssistantTool('search_study_data', '"str"', ctx);
  assert.equal(notObject.ok, false);
  assert.match(notObject.text, /必须是 JSON 对象/);
});

// ---------------------------------------------------------------------------
// 学习台结构化数据
// ---------------------------------------------------------------------------

test('search_study_data：知识点 / 题目 / 任务 / 日程 / 课程 / 资料都能搜到带 id 的条目', async () => {
  const { ctx } = await makeFixture();
  const knowledge = await executeAssistantTool('search_study_data', { query: '电偶极子', kind: 'knowledge' }, ctx);
  assert.equal(knowledge.ok, true);
  assert.match(knowledge.text, /k_test_0001/);
  assert.match(knowledge.text, /电偶极子/);
  assert.match(knowledge.text, /大学物理B\(2\)/);
  assert.match(knowledge.text, /★重点/);

  const question = await executeAssistantTool('search_study_data', { query: '场分布', kind: 'question' }, ctx);
  assert.match(question.text, /q_test_0001/);
  assert.match(question.text, /第1次 第12\.7题/);

  const task = await executeAssistantTool('search_study_data', { query: '物理第 01 次作业', kind: 'task' }, ctx);
  assert.match(task.text, /t_test_0001/);
  assert.match(task.text, /2026-09-21/);

  const schedule = await executeAssistantTool('search_study_data', { query: '看电偶极子', kind: 'schedule' }, ctx);
  assert.match(schedule.text, /s_test_0001/);
  assert.match(schedule.text, /09:00–11:00/);
  assert.match(schedule.text, /图书馆/);

  const course = await executeAssistantTool('search_study_data', { query: '大物', kind: 'course' }, ctx);
  assert.match(course.text, /c_phy/);
  assert.match(course.text, /大学物理B\(2\)/);

  const material = await executeAssistantTool('search_study_data', { query: '大学物理', kind: 'material' }, ctx);
  assert.match(material.text, /物理\/教材\/大学物理\.pdf/);
  assert.match(material.text, /OCR 2 页/);

  const none = await executeAssistantTool('search_study_data', { query: '绝对不存在的东西xyz' }, ctx);
  assert.equal(none.ok, true);
  assert.match(none.text, /没有找到匹配内容/);
});

test('search_study_data：kind=analysis 搜详解正文，all 也含详解但没命中时提示 kind=analysis', async () => {
  const { ctx } = await makeFixture();
  const analysis = await executeAssistantTool('search_study_data', { query: '叠加得到', kind: 'analysis' }, ctx);
  assert.match(analysis.text, /知识点详解/);
  assert.match(analysis.text, /k_test_0001/);

  const all = await executeAssistantTool('search_study_data', { query: '叠加得到' }, ctx);
  assert.match(all.text, /知识点详解/);
  assert.match(all.text, /k_test_0001/);

  const allMiss = await executeAssistantTool('search_study_data', { query: '不存在词xyz' }, ctx);
  assert.match(allMiss.text, /没有找到匹配内容/);
  assert.match(allMiss.text, /kind=analysis/, '没有命中时提示可换 kind=analysis');
});

test('search_study_data：多关键词空格分隔 = 都要命中；limit 生效', async () => {
  const { ctx } = await makeFixture();
  const both = await executeAssistantTool('search_study_data', { query: '电偶极子 场分布', kind: 'question' }, ctx);
  assert.match(both.text, /q_test_0001/);

  const none = await executeAssistantTool('search_study_data', { query: '电偶极子 不存在的词', kind: 'question' }, ctx);
  assert.match(none.text, /没有找到匹配内容/);

  const limited = await executeAssistantTool('search_study_data', { query: '电偶极子', kind: 'knowledge', limit: 1 }, ctx);
  assert.match(limited.text, /显示前 1 条/);
});

test('read_study_item：知识点三档 meta / explain / full', async () => {
  const { ctx } = await makeFixture();
  const meta = await executeAssistantTool('read_study_item', { kind: 'knowledge', id: NODE_ID, section: 'meta' }, ctx);
  assert.equal(meta.ok, true);
  assert.match(meta.text, /【知识点】电偶极子/);
  assert.match(meta.text, /掌握度：2\/4/);
  assert.match(meta.text, /别名：电偶极矩、轴线上场强/);
  assert.match(meta.text, /笔记：考试重点/);
  assert.equal(meta.text.includes('叠加得到'), false, 'meta 档不含详解正文');
  assert.equal(meta.text.includes('【公式】'), false, 'meta 档不含公式');

  const explain = await executeAssistantTool('read_study_item', { kind: 'knowledge', id: NODE_ID }, ctx);
  assert.match(explain.text, /\[详解\]|【详解】/);
  assert.match(explain.text, /叠加得到/);
  assert.match(explain.text, /【比方】/);
  assert.match(explain.text, /【公式】/);
  assert.match(explain.text, /E = kp\/r\^3/);
  assert.match(explain.text, /【易错】/);
  assert.equal(explain.text.includes('【例题】'), false, '缺省 explain 档不含例题');

  const full = await executeAssistantTool('read_study_item', { kind: 'knowledge', id: NODE_ID, section: 'full' }, ctx);
  assert.match(full.text, /【例题】/);
  assert.match(full.text, /求轴线上场强/);
  assert.match(full.text, /【来源】/);
  assert.match(full.text, /物理\/教材\/大学物理\.pdf 第 88 页/);

  const missing = await executeAssistantTool('read_study_item', { kind: 'knowledge', id: 'k_nope' }, ctx);
  assert.equal(missing.ok, false);
  assert.match(missing.text, /不存在/);
});

test('read_study_item：题目 / 任务 / 日程 / 课程 / 资料 / 学期', async () => {
  const { ctx } = await makeFixture();
  const q = await executeAssistantTool('read_study_item', { kind: 'question', id: QUESTION_ID }, ctx);
  assert.match(q.text, /【题面】/);
  assert.match(q.text, /xy 平面内的场分布/);
  assert.match(q.text, /【已有答案】/);
  assert.match(q.text, /【关联知识点】电偶极子/);

  const task = await executeAssistantTool('read_study_item', { kind: 'task', id: TASK_ID }, ctx);
  assert.match(task.text, /物理第 01 次作业/);

  const schedule = await executeAssistantTool('read_study_item', { kind: 'schedule', id: SCHEDULE_ID }, ctx);
  assert.match(schedule.text, /看电偶极子/);

  const course = await executeAssistantTool('read_study_item', { kind: 'course', id: COURSE_ID }, ctx);
  assert.match(course.text, /大学物理B\(2\)/);

  const material = await executeAssistantTool('read_study_item', { kind: 'material', id: '物理/教材/大学物理.pdf' }, ctx);
  assert.match(material.text, /read_material/);
  assert.match(material.text, /大学物理_OCR/);

  const term = await executeAssistantTool('read_study_item', { kind: 'term', id: 'x' }, ctx);
  assert.match(term.text, /s_2026fall/);

  const badKind = await executeAssistantTool('read_study_item', { kind: 'nope', id: 'x' }, ctx);
  assert.equal(badKind.ok, false);
  assert.match(badKind.text, /kind/);

  const noId = await executeAssistantTool('read_study_item', { kind: 'question', id: '' }, ctx);
  assert.equal(noId.ok, false);
  assert.match(noId.text, /缺少 id/);
});

// ---------------------------------------------------------------------------
// 文件：读 / 搜 / 列
// ---------------------------------------------------------------------------

test('read_file：带行号返回；startLine/endLine 生效；图片与 PDF 指向专门工具', async () => {
  const { ctx } = await makeFixture();
  const all = await executeAssistantTool('read_file', { path: '物理/笔记/第一章.md' }, ctx);
  assert.equal(all.ok, true);
  assert.match(all.text, /文件：物理\/笔记\/第一章\.md（共 5 行/);
  assert.match(all.text, /^\s+1\| # 第一章 静电场/m);
  assert.match(all.text, /麦克斯韦方程组/);

  const range = await executeAssistantTool('read_file', { path: '物理/笔记/第一章.md', startLine: 3, endLine: 3 }, ctx);
  assert.match(range.text, /显示 3–3 行/);
  assert.match(range.text, /麦克斯韦方程组/);
  assert.equal(range.text.includes('磁场的高斯定律'), false, '只读指定行');

  const image = await executeAssistantTool('read_file', { path: '物理/笔记/示意图.png' }, ctx);
  assert.equal(image.ok, false);
  assert.match(image.text, /view_image/);

  const pdf = await executeAssistantTool('read_file', { path: '物理/教材/大学物理.pdf' }, ctx);
  assert.equal(pdf.ok, false);
  assert.match(pdf.text, /view_pdf/);

  const missing = await executeAssistantTool('read_file', { path: '物理/笔记/没有这个.md' }, ctx);
  assert.equal(missing.ok, false);
  assert.match(missing.text, /文件不存在/);
});

test('无工具调用时也能查到指定笔记，私有目录禁止读取、列出和搜索', async () => {
  const {ctx,dataDir} = await makeFixture();
  const evidence = await localStudyEvidence([{role:'user',content:'请读取物理/笔记/第一章.md'}],ctx);
  assert.match(evidence,/麦克斯韦方程组/);
  assert.equal(await localStudyEvidence([{role:'user',content:'你好'}],ctx),'');
  await fs.mkdir(path.join(dataDir,'助手会话'),{recursive:true});
  await fs.writeFile(path.join(dataDir,'助手会话','private.md'),'privateWord');
  assert.equal((await executeAssistantTool('read_file',{path:'学习台/助手会话/private.md'},ctx)).ok,false);
  assert.doesNotMatch((await executeAssistantTool('list_dir',{path:'学习台'},ctx)).text,/助手会话/);
  assert.doesNotMatch((await executeAssistantTool('search_files',{query:'privateWord'},ctx)).text,/private\.md/);
});

test('路径越界一律拒绝：..、_工具、工作区外绝对路径、空路径', async () => {
  const { ws, ctx } = await makeFixture();
  for (const badPath of ['../outside.txt', '物理/../../outside.txt', '_工具/任何文件.md', path.join(path.dirname(ws), 'outside-file.txt')]) {
    const read = await executeAssistantTool('read_file', { path: badPath }, ctx);
    assert.equal(read.ok, false, `read_file 必须拒绝 ${badPath}`);
    assert.match(read.text, /失败/);
    const listed = await executeAssistantTool('list_dir', { path: badPath }, ctx);
    assert.equal(listed.ok, false, `list_dir 必须拒绝 ${badPath}`);
    const searched = await executeAssistantTool('search_files', { query: 'x', path: badPath }, ctx);
    assert.equal(searched.ok, false, `search_files 必须拒绝 ${badPath}`);
  }
  // 空路径：read_file 拒绝；list_dir / search_files 空路径 = 在可访问根上操作（设计如此）
  const emptyRead = await executeAssistantTool('read_file', { path: '' }, ctx);
  assert.equal(emptyRead.ok, false);
  const emptySearch = await executeAssistantTool('search_files', { query: '麦克斯韦', path: '' }, ctx);
  assert.equal(emptySearch.ok, true);
  assert.match(emptySearch.text, /物理\/笔记\/第一章\.md/);
  const emptyList = await executeAssistantTool('list_dir', { path: '' }, ctx);
  assert.equal(emptyList.ok, true);
  assert.match(emptyList.text, /可访问的目录/);
});

test('search_files：文件名命中、内容命中带行号；跳过学习台 JSON；按 path 限定目录', async () => {
  const { ctx } = await makeFixture();
  const content = await executeAssistantTool('search_files', { query: '麦克斯韦' }, ctx);
  assert.equal(content.ok, true);
  assert.match(content.text, /\[内容\] 物理\/笔记\/第一章\.md:3: /);
  assert.match(content.text, /\[内容\] 数据结构\/答案\/第1次\/解答\.md:3: /);

  const byName = await executeAssistantTool('search_files', { query: '解答' }, ctx);
  assert.match(byName.text, /\[文件名\] 数据结构\/答案\/第1次\/解答\.md/);

  const noDataJson = await executeAssistantTool('search_files', { query: '电偶极子' }, ctx);
  assert.equal(noDataJson.text.includes('学习台/知识点网络.json'), false, '学习台 JSON 走 search_study_data，不在 search_files 里命中');

  const scoped = await executeAssistantTool('search_files', { query: '麦克斯韦', path: '物理' }, ctx);
  assert.match(scoped.text, /物理\/笔记\/第一章\.md/);
  assert.equal(scoped.text.includes('数据结构/答案'), false, '限定目录后不搜别的学科');
});

test('list_dir：不传 path 列出全部可访问根；传 path 列出目录与文件大小', async () => {
  const { ctx } = await makeFixture();
  const roots = await executeAssistantTool('list_dir', {}, ctx);
  assert.equal(roots.ok, true);
  for (const dir of ['物理/', '物理实验/', '数电/', '数电实验/', '离散数学/', '数据结构/', '面向对象的程序设计/', '学习台/']) {
    assert.ok(roots.text.includes(dir), `根列表要含 ${dir}`);
  }

  const sub = await executeAssistantTool('list_dir', { path: '物理' }, ctx);
  assert.match(sub.text, /目录：物理\//);
  assert.match(sub.text, /- 笔记\//);
  assert.match(sub.text, /- 作业\//);
  assert.match(sub.text, /- 教材\//);

  const missing = await executeAssistantTool('list_dir', { path: '物理/不存在目录' }, ctx);
  assert.equal(missing.ok, false);
  assert.match(missing.text, /读不出来/);
});

// ---------------------------------------------------------------------------
// 资料正文 / 图片 / PDF
// ---------------------------------------------------------------------------

test('read_material：文字层 / OCR 指定页 / 未取字 / 索引里没有', async () => {
  const { ctx } = await makeFixture();
  const text = await executeAssistantTool('read_material', { path: '物理/作业/第01次作业_原题.pdf' }, ctx);
  assert.equal(text.ok, true);
  assert.match(text.text, /文字层/);
  assert.match(text.text, /求电偶极子的场分布/);

  const page2 = await executeAssistantTool('read_material', { path: '物理/教材/大学物理.pdf', page: 2 }, ctx);
  assert.equal(page2.ok, true);
  assert.match(page2.text, /第 2 页 \/ 共 2 页/);
  assert.match(page2.text, /电偶极子/);

  const defaultPage = await executeAssistantTool('read_material', { path: '物理/教材/大学物理.pdf' }, ctx);
  assert.match(defaultPage.text, /第 1 页 \/ 共 2 页/);
  assert.match(defaultPage.text, /静电场/);

  const page3 = await executeAssistantTool('read_material', { path: '物理/教材/大学物理.pdf', page: 3 }, ctx);
  assert.equal(page3.ok, false);
  assert.match(page3.text, /第 3 页还没有取字/);

  const noText = await executeAssistantTool('read_material', { path: '物理/作业/还没取字.pdf' }, ctx);
  assert.equal(noText.ok, false);
  assert.match(noText.text, /还没有取字产物/);

  const notIndexed = await executeAssistantTool('read_material', { path: '物理/没有这份.pdf' }, ctx);
  assert.equal(notIndexed.ok, false);
  assert.match(notIndexed.text, /资料索引里没有/);
});

test('view_image：返回 dataUrl 与 images；非图片拒绝', async () => {
  const { ctx } = await makeFixture();
  const image = await executeAssistantTool('view_image', { path: '物理/笔记/示意图.png' }, ctx);
  assert.equal(image.ok, true);
  assert.match(image.text, /已发送图片：物理\/笔记\/示意图\.png/);
  assert.equal(Array.isArray(image.images), true);
  assert.equal(image.images.length, 1);
  assert.match(image.images[0].dataUrl, /^data:image\/png;base64,/);
  assert.equal(image.images[0].mime, 'image/png');

  const notImage = await executeAssistantTool('view_image', { path: '物理/笔记/第一章.md' }, ctx);
  assert.equal(notImage.ok, false);
  assert.match(notImage.text, /不是支持的图片格式/);

  const missing = await executeAssistantTool('view_image', { path: '物理/笔记/不存在.png' }, ctx);
  assert.equal(missing.ok, false);
  assert.match(missing.text, /图片不存在/);
});

test('view_pdf：注入 renderPdf，渲染指定页返回 dataUrl；超范围与渲染失败报错', async () => {
  const { ws, ctx } = await makeFixture();
  const calls = [];
  const renderPdf = async (pdf, outDir, pages, options) => {
    calls.push({ pdf, outDir, pages, options });
    if (pages[0] > 3) return { ok: true, pages: 3, made: [], error: null };
    const file = path.join(outDir, `p_page${pages[0]}.png`);
    await fs.mkdir(outDir, { recursive: true });
    await fs.writeFile(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    return { ok: true, pages: 3, made: [{ page: pages[0], path: file, w: 595, h: 842 }], error: null };
  };
  const ctx2 = { ...ctx, renderPdf };

  const page2 = await executeAssistantTool('view_pdf', { path: '物理/教材/大学物理.pdf', page: 2 }, ctx2);
  assert.equal(page2.ok, true);
  assert.match(page2.text, /第 2 页（共 3 页）/);
  assert.match(page2.text, /物理\/教材\/大学物理\.pdf/);
  assert.equal(page2.images.length, 1);
  assert.match(page2.images[0].dataUrl, /^data:image\/png;base64,/);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].pages, [2]);
  assert.equal(calls[0].pdf, path.join(ws, '物理', '教材', '大学物理.pdf'));
  assert.equal(calls[0].options.scale, 2);
  // 临时渲染目录用完要清掉
  const leftover = await fs.readdir(calls[0].outDir).catch(() => 'gone');
  assert.equal(leftover, 'gone', '渲染临时目录必须清理');

  const outOfRange = await executeAssistantTool('view_pdf', { path: '物理/教材/大学物理.pdf', page: 9 }, ctx2);
  assert.equal(outOfRange.ok, false);
  assert.match(outOfRange.text, /第 9 页超出范围/);
  assert.match(outOfRange.text, /共 3 页/);

  const badFile = await executeAssistantTool('view_pdf', { path: '物理/笔记/第一章.md', page: 1 }, ctx2);
  assert.equal(badFile.ok, false);
  assert.match(badFile.text, /不是 PDF/);

  const brokenCtx = { ...ctx, renderPdf: async () => { throw new Error('boom'); } };
  const broken = await executeAssistantTool('view_pdf', { path: '物理/教材/大学物理.pdf', page: 1 }, brokenCtx);
  assert.equal(broken.ok, false);
  assert.match(broken.text, /渲染异常/);
});

// ---------------------------------------------------------------------------
// runAssistantWithTools 循环
// ---------------------------------------------------------------------------

test('runAssistantWithTools：模型要工具 → 执行 → 回 role:tool → 最终回答', async () => {
  const { ctx } = await makeFixture();
  const inputs = [];
  const chat = async (input) => {
    inputs.push(input);
    if (inputs.length === 1) {
      return {
        content: '',
        toolCalls: [{
          id: 'call_1',
          type: 'function',
          function: { name: 'search_study_data', arguments: JSON.stringify({ query: '电偶极子', kind: 'knowledge' }) },
        }],
      };
    }
    return { content: '最终答案：偶极子场强按 1/r^3 衰减。' };
  };
  const result = await runAssistantWithTools({
    chat,
    messages: [{ role: 'user', content: '电偶极子的电场是什么？' }],
    maxTokens: 2048,
    model: 'group/wb',
    ctx,
  });
  assert.equal(result.ok, true);
  assert.equal(result.content, '最终答案：偶极子场强按 1/r^3 衰减。');
  assert.deepEqual(result.toolCallsUsed, ['search_study_data']);
  assert.equal(inputs.length, 2);
  assert.equal(Array.isArray(inputs[0].tools), true);
  assert.equal(inputs[0].tools.length, 8);
  // 第二次调用里：assistant(tool_calls) + tool 结果都带回去了
  const second = inputs[1].messages;
  assert.equal(second[0].role, 'user');
  assert.equal(second[1].role, 'assistant');
  assert.equal(second[1].content, null);
  assert.equal(second[1].tool_calls.length, 1);
  assert.equal(second[1].tool_calls[0].id, 'call_1');
  assert.equal(second[1].tool_calls[0].function.name, 'search_study_data');
  assert.equal(second[2].role, 'tool');
  assert.equal(second[2].tool_call_id, 'call_1');
  assert.match(second[2].content, /k_test_0001/);
  assert.match(second[2].content, /电偶极子/);
});

test('runAssistantWithTools：不调工具时只调一次 chat，messages 原样转发', async () => {
  const { ctx } = await makeFixture();
  const inputs = [];
  const original = [{ role: 'user', content: '你好' }];
  const chat = async (input) => {
    inputs.push(input);
    return { content: '直接回答' };
  };
  const result = await runAssistantWithTools({ chat, messages: original, maxTokens: 512, model: 'group/wb', ctx });
  assert.equal(result.ok, true);
  assert.equal(result.content, '直接回答');
  assert.deepEqual(result.toolCallsUsed, []);
  assert.equal(inputs.length, 1);
  assert.deepEqual(inputs[0].messages, original);
  assert.equal(Array.isArray(inputs[0].tools), true);
  assert.equal(inputs[0].maxTokens, 512);
  assert.equal(inputs[0].temperature, 0.3);
});

const dsmlRead = '<｜DSML｜function_calls><｜DSML｜invoke name="read_file">'
  + '<｜DSML｜parameter name="path" string="true">物理/笔记/第一章.md</｜DSML｜parameter>'
  + '<｜DSML｜parameter name="startLine" string="false">3</｜DSML｜parameter>'
  + '</｜DSML｜invoke><｜DSML｜invoke name="list_dir"><｜DSML｜parameter name="path" string="true">物理</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜function_calls>';

test('DSML 多调用经只读工具读取后继续回答，不把标记传回正文', async () => {
  const {ctx}=await makeFixture();
  for (const block of [dsmlRead,dsmlRead.replaceAll('｜','|').replaceAll('function_calls','calls')]) {
    const inputs=[];
    const result=await runAssistantWithTools({ctx,messages:[],chat:async input=>{
      inputs.push(input);
      return {content:inputs.length===1 ? block : '已查阅'};
    }});
    assert.equal(result.content,'已查阅');
    assert.deepEqual(result.toolCallsUsed,['read_file','list_dir']);
    const [request,read,list]=inputs[1].messages;
    assert.equal(request.content,null);
    assert.equal(JSON.parse(request.tool_calls[0].function.arguments).startLine,3);
    assert.match(read.content,/麦克斯韦/);
    assert.match(list.content,/笔记/);
  }
});

test('DSML 截断、混入正文、未知工具及重复输出均不执行、不显示原文', async () => {
  const {ctx}=await makeFixture();
  for(const content of [dsmlRead.slice(0,-3),'示例：'+dsmlRead,dsmlRead.replace('list_dir','write_file')]){
    let count=0;
    const result=await runAssistantWithTools({ctx,messages:[],chat:async()=>{count++;return {content}}});
    assert.equal(count,3);
    assert.deepEqual(result.toolCallsUsed,[]);
    assert.doesNotMatch(result.content,/DSML/);
  }
});

test('DSML 路径仍受工作区限制，结构化调用优先且不重复执行', async () => {
  const {ctx}=await makeFixture();
  for (const native of [false,true]) {
    let count=0;
    const result=await runAssistantWithTools({ctx,messages:[],chat:async input=>{
      if(count++===0)return {content:dsmlRead.replace('物理/笔记/第一章.md','../outside.md'),
        toolCalls:native?[{name:'list_dir',arguments:'{}'}]:[]};
      if(!native)assert.match(input.messages[1].content,/不允许/);
      return {content:'完成'};
    }});
    assert.deepEqual(result.toolCallsUsed,native?['list_dir']:['read_file','list_dir']);
  }
});

test('达到长度上限时从断点续写，重叠句只保留一次且续写不携带工具',async()=>{
  const inputs=[];
  const result=await runAssistantWithTools({messages:[],maxTokens:65536,chat:async input=>{
    inputs.push(input);
    return inputs.length===1?{content:'原文开头。接下来计算第二步',finishReason:'length'}:
      {content:'接下来计算第二步，结果为四。',finishReason:'stop'};
  }});
  assert.equal(result.content,'原文开头。接下来计算第二步，结果为四。');
  assert.equal(inputs.length,2);
  assert.equal(inputs[1].tools,undefined);
});

test('部分正文因长度停止时自动扩容一次，只返回完整版本；仍被截断须告知', async () => {
  for (const complete of [true,false]) {
    const budgets=[];
    const answer=await runAssistantWithTools({messages:[],maxTokens:4096,maxRounds:0,chat:async input=>{
      budgets.push(input.maxTokens);
      return complete && budgets.length===2 ? {content:'完整两条',finishReason:'stop'} : {content:'因为',finishReason:'length'};
    }});
    assert.deepEqual(budgets,[4096,8192]);
    if(complete) assert.equal(answer.content,'完整两条');
    else assert.match(answer.content,/未完整生成/);
  }
});

test('runAssistantWithTools：工具失败文本回给模型，不中断问答', async () => {
  const { ctx } = await makeFixture();
  const inputs = [];
  const chat = async (input) => {
    inputs.push(input);
    if (inputs.length === 1) {
      return {
        content: '',
        toolCalls: [{ id: 'call_bad', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: '物理/没有.md' }) } }],
      };
    }
    return { content: '没找到那份文件，我换个方式回答。' };
  };
  const result = await runAssistantWithTools({ chat, messages: [{ role: 'user', content: '读一下' }], maxTokens: 512, model: 'group/wb', ctx });
  assert.equal(result.ok, true);
  assert.match(result.content, /换个方式/);
  const toolMsg = inputs[1].messages.find((item) => item.role === 'tool');
  assert.equal(toolMsg.tool_call_id, 'call_bad');
  assert.match(toolMsg.content, /工具调用失败/);
  assert.match(toolMsg.content, /文件不存在/);
});

test('runAssistantWithTools：图片工具结果以 user 多模态消息回给模型', async () => {
  const { ctx } = await makeFixture();
  const inputs = [];
  const chat = async (input) => {
    inputs.push(input);
    if (inputs.length === 1) {
      return {
        content: '',
        toolCalls: [{ id: 'call_img', type: 'function', function: { name: 'view_image', arguments: JSON.stringify({ path: '物理/笔记/示意图.png' }) } }],
      };
    }
    return { content: '图片里是……' };
  };
  const result = await runAssistantWithTools({ chat, messages: [{ role: 'user', content: '看看这张图' }], maxTokens: 512, model: 'group/wb', ctx });
  assert.equal(result.ok, true);
  const messages = inputs[1].messages;
  const imageMessage = messages[messages.length - 1];
  assert.equal(imageMessage.role, 'user');
  assert.equal(Array.isArray(imageMessage.content), true);
  const texts = imageMessage.content.filter((part) => part.type === 'text');
  const images = imageMessage.content.filter((part) => part.type === 'image_url');
  assert.equal(texts.length, 1);
  assert.match(texts[0].text, /示意图\.png/);
  assert.equal(images.length, 1);
  assert.match(images[0].image_url.url, /^data:image\/png;base64,/);
});

test('runAssistantWithTools：轮次上限后强制不带 tools 收尾', async () => {
  const { ctx } = await makeFixture();
  const inputs = [];
  const chat = async (input) => {
    inputs.push(input);
    if (input.tools !== undefined) {
      return {
        content: '',
        toolCalls: [{ id: `call_${inputs.length}`, type: 'function', function: { name: 'search_study_data', arguments: JSON.stringify({ query: '电偶极子', kind: 'knowledge' }) } }],
      };
    }
    return { content: '收尾回答' };
  };
  const result = await runAssistantWithTools({
    chat,
    messages: [{ role: 'user', content: '一直搜' }],
    maxTokens: 512,
    model: 'group/wb',
    ctx,
    maxRounds: 2,
  });
  assert.equal(result.ok, true);
  assert.equal(result.content, '收尾回答');
  assert.equal(inputs.length, 3, '2 轮工具 + 1 轮强制收尾');
  assert.equal(inputs[0].tools !== undefined, true);
  assert.equal(inputs[1].tools !== undefined, true);
  assert.equal(inputs[2].tools, undefined);
  assert.equal(ASSISTANT_MAX_TOOL_ROUNDS >= 2, true);
});

test('runAssistantWithTools：带工具 4xx 自动降级无工具重试；无工具仍失败则回统错误', async () => {
  const { ctx } = await makeFixture();
  const inputs = [];
  const chat = async (input) => {
    inputs.push(input);
    if (inputs.length === 1) return { ok: false, error: 'assistant-rejected', detail: 'HTTP 400' };
    return { content: '降级后的回答' };
  };
  const degraded = await runAssistantWithTools({ chat, messages: [{ role: 'user', content: '你好' }], maxTokens: 512, model: 'group/wb', ctx });
  assert.equal(degraded.ok, true);
  assert.equal(degraded.content, '降级后的回答');
  assert.equal(inputs.length, 2);
  assert.equal(inputs[0].tools !== undefined, true);
  assert.equal(inputs[1].tools, undefined, '降级重试不带 tools');

  const failed = await runAssistantWithTools({
    chat: async () => ({ ok: false, error: 'assistant-unavailable', detail: 'HTTP 500' }),
    messages: [{ role: 'user', content: '你好' }],
    maxTokens: 512,
    model: 'group/wb',
    ctx,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'assistant-unavailable');
  assert.equal(failed.detail, 'HTTP 500');
});

test('runAssistantWithTools：chat 抛错 → assistant-unavailable，不往外抛', async () => {
  const { ctx } = await makeFixture();
  const warns = [];
  const result = await runAssistantWithTools({
    chat: async () => { throw new Error('network down'); },
    messages: [{ role: 'user', content: '你好' }],
    maxTokens: 512,
    model: 'group/wb',
    ctx,
    log: { warn: (text) => warns.push(text) },
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'assistant-unavailable');
  assert.match(result.detail, /通道没通/);
  assert.equal(warns.join('\n').includes('network down'), false, '日志只记错误类型，不含细节');
});

test('runAssistantWithTools：工具调用总数上限后剩余调用不执行', async () => {
  const { ctx } = await makeFixture();
  const inputs = [];
  const chat = async (input) => {
    inputs.push(input);
    if (input.tools !== undefined) {
      return {
        content: '',
        toolCalls: [
          { id: 'c1', type: 'function', function: { name: 'search_study_data', arguments: JSON.stringify({ query: '电偶极子', kind: 'knowledge' }) } },
          { id: 'c2', type: 'function', function: { name: 'search_study_data', arguments: JSON.stringify({ query: '电偶极子', kind: 'knowledge' }) } },
          { id: 'c3', type: 'function', function: { name: 'search_study_data', arguments: JSON.stringify({ query: '电偶极子', kind: 'knowledge' }) } },
        ],
      };
    }
    return { content: '够了，回答' };
  };
  const result = await runAssistantWithTools({
    chat,
    messages: [{ role: 'user', content: '刷工具' }],
    maxTokens: 512,
    model: 'group/wb',
    ctx,
    maxToolCalls: 2,
  });
  assert.equal(result.ok, true);
  assert.equal(result.content, '够了，回答');
  assert.deepEqual(result.toolCallsUsed, ['search_study_data', 'search_study_data']);
  const toolMessages = inputs[1].messages.filter((item) => item.role === 'tool');
  assert.equal(toolMessages.length, 3);
  assert.match(toolMessages[2].content, /上限/);
  assert.equal(inputs[1].tools, undefined, '总数到上限后下一轮不带 tools');
});

test('cleanup：每个用例后临时目录都能删掉（makeFixture 不泄漏）', async () => {
  const { ws } = await makeFixture();
  await removeTempDir(ws);
  const still = await fs.stat(ws).then(() => true).catch(() => false);
  assert.equal(still, false);
});
