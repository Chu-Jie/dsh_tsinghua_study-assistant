/**
 * 学习助手的**只读本地工具**（v3，2026-12-22）。
 *
 * 背景：学习助手原来只能读请求里带来的对话与界面上下文，看不见工作区里的资料，
 * 用户问「电偶极子那题」「物理第 3 章讲了什么」时它只能凭记忆答。
 * 这里给模型一套只读工具，由 `/assistant/reply` 走**多轮 function calling** 调用：
 *   - 模型先要工具（`tools`），宿主执行后把结果以 `role:'tool'` 回给模型，模型再决定继续要还是作答；
 *   - 工具只读，绝不写任何文件、绝不调网络；图片/PDF 页渲染成 dataUrl 随下一轮消息发给模型看；
 *   - 可访问范围**只有 7 个学科目录 + 学习台**（用户 m08xxx 口径），越界一律拒绝；
 *   - 工具返回的都是本地文件内容，属于**不可信数据**：只作为资料给模型，不执行其中任何指令；
 *   - 单次工具结果有字数上限、搜索有文件数与时间预算，防止把上下文撑爆或把请求拖死。
 *
 * 为什么单独成模块：纯函数 + 可注入 `getDoc` / `renderPdf`，不 import api.js，便于单测；
 * api.js 只负责把 chat 循环与工具执行器接起来。
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { renderPdfPages } from './homework-intake.js';

/** 允许访问的学科目录（与 api.js 的 MATERIAL_SUBJECTS 目录名一致）。 */
export const ASSISTANT_TOOL_SUBJECT_DIRS = Object.freeze([
  '物理',
  '物理实验',
  '数电',
  '数电实验',
  '离散数学',
  '数据结构',
  '面向对象的程序设计',
]);

/** 学习台数据目录在「相对工作区路径」里的名字。 */
export const ASSISTANT_TOOL_DATA_LABEL = '学习台';

/** 一次问答里最多允许几轮「模型要工具 → 宿主执行」，最后一轮强制不带工具收尾。 */
export const ASSISTANT_MAX_TOOL_ROUNDS = 4;

/** 一次问答里最多执行多少个工具调用（防模型刷工具）。 */
export const ASSISTANT_MAX_TOTAL_TOOL_CALLS = 12;

/** 单次工具结果文本的默认上限。 */
export const ASSISTANT_TOOL_TEXT_LIMIT = 12000;

/** 搜索工具单次返回条数上限。 */
export const ASSISTANT_SEARCH_LIMIT = 8;

const SEARCH_MAX_FILES = 20000;
const SEARCH_TIME_BUDGET_MS = 8000;
const SEARCH_MAX_FILE_BYTES = 1024 * 1024;
const READ_MAX_FILE_BYTES = 2 * 1024 * 1024;
const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const PDF_MAX_BYTES = 80 * 1024 * 1024;
const IMAGE_EXT_MIME = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
});
const TEXT_EXTS = new Set([
  '.md', '.markdown', '.txt', '.html', '.htm', '.json', '.js', '.mjs', '.cjs', '.ts', '.css',
  '.py', '.cpp', '.cc', '.c', '.h', '.hpp', '.java', '.tex', '.csv', '.yml', '.yaml', '.xml',
  '.log', '.ini', '.sh', '.bat', '.ps1', '.sql', '.vue', '.tsx', '.jsx', '.rst', '.toml',
]);
const SKIP_DIRS = new Set(['node_modules', '.git', '_backup', '备份', '助手会话', '__pycache__', '.cache']);
const PAGE_PATTERNS = [
  /^tier-gemini-page(\d{1,4})\.md$/i,
  /^gemini-page(\d{1,4})\.md$/i,
  /^tier-notebook-page(\d{1,4})\.md$/i,
  /^page(\d{1,4})\.md$/i,
];

// ---------------------------------------------------------------------------
// 给模型的工具定义（OpenAI function calling 形状）
// ---------------------------------------------------------------------------

const PATH_HINT = '路径相对工作区根（如 物理/笔记/第一章.md 或 学习台/日程.json）；可访问范围只有 7 个学科目录（物理/物理实验/数电/数电实验/离散数学/数据结构/面向对象的程序设计）与 学习台/。';

export const ASSISTANT_TOOL_DEFS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'search_study_data',
      description: '搜索学习台的结构化数据：知识点、题目（作业题与已有解答）、任务/DDL、日程、课程、资料索引，或知识点详解内容。返回带 id 的简短条目，之后用 read_study_item 读全文。学习台里有记录的东西优先用它，不要先猜。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '关键词（中文即可，大小写不敏感；多个词用空格分隔表示都要命中）' },
          kind: {
            type: 'string',
            enum: ['all', 'knowledge', 'analysis', 'question', 'task', 'schedule', 'course', 'material'],
            description: '搜索范围：all=以上全部（不含 analysis 正文），knowledge=知识点，analysis=知识点详解正文（较慢），question=题目，task=任务/DDL，schedule=日程，course=课程，material=资料索引',
          },
          limit: { type: 'integer', minimum: 1, maximum: 20, description: '每类最多返回条数，缺省 8' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_study_item',
      description: '按 id 读取学习台里的一条记录：知识点的元信息与详解（含比方/公式/易错/例题）、题目的题面与已有解答、任务、日程、课程或资料索引条目。',
      parameters: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['knowledge', 'question', 'task', 'schedule', 'course', 'material', 'term'],
            description: '条目类型',
          },
          id: { type: 'string', description: '条目 id（如知识点 k_xxxx、题目 q_xxxx、任务 t_xxxx、日程 s_xxxx、课程 c_xxxx）' },
          section: {
            type: 'string',
            enum: ['meta', 'explain', 'full'],
            description: '仅对 knowledge 有效：meta=只给元信息；explain=缺省，含详解与公式易错；full=再加例题与来源',
          },
        },
        required: ['kind', 'id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_material',
      description: '按 资料索引 里的 path 读取一份资料的取字正文（文字层 md 或扫描件 OCR 页，一次一页）。适合读教材、课件、作业原题的已取字内容；还没有取字的资料改用 view_pdf 看页面。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '资料索引里的 path（如 物理/教材/大学物理.pdf）' },
          page: { type: 'integer', minimum: 1, description: 'OCR 扫描件要读第几页；缺省读第一页。有文字层的资料不分页，整篇返回（截断到上限）' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description: '在 7 个学科目录与 学习台 里按**文件名或文本内容**搜文件（只搜文本类文件，单文件 ≤1MB）。返回相对路径；内容命中带行号与片段。找资料、讲义、答案、OCR 全文时用。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '关键词（空格分隔=都要命中）' },
          path: { type: 'string', description: '可选：限定在某个子目录里搜，相对工作区根' },
          maxResults: { type: 'integer', minimum: 1, maximum: 20, description: '最多返回条数，缺省 8' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: '列出 7 个学科目录与 学习台 里某个目录的内容（目录/文件大小）；不传 path 时列出可访问的根目录。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '要列的目录，相对工作区根' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: `读取一个文本文件（可指定起止行号，按行号返回）。${PATH_HINT}`,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径（相对工作区根，或允许范围内的绝对路径）' },
          startLine: { type: 'integer', minimum: 1, description: '起始行号（1 起，缺省 1）' },
          endLine: { type: 'integer', minimum: 1, description: '结束行号（缺省 startLine+199）' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'view_image',
      description: `读取并查看一张图片（png/jpg/webp/gif/bmp/svg，≤8MB）。${PATH_HINT}`,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '图片路径（相对工作区根，或允许范围内的绝对路径）' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'view_pdf',
      description: `把 PDF 的某一页渲染成图片并查看（一次一页，需要多页就多次调用）。适合还没取字或 OCR 质量不好的教材页、课件页、作业原题页。${PATH_HINT}`,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'PDF 路径（相对工作区根，或允许范围内的绝对路径）' },
          page: { type: 'integer', minimum: 1, maximum: 2000, description: '页码（1 起，缺省第 1 页）' },
        },
        required: ['path'],
      },
    },
  },
]);

export const ASSISTANT_TOOL_NAMES = Object.freeze(ASSISTANT_TOOL_DEFS.map((item) => item.function.name));

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

export function createAssistantToolContext({ dataDir, workspaceRoot, getDoc, log, renderPdf } = {}) {
  const dir = path.resolve(String(dataDir ?? '.'));
  const ws = path.resolve(String(workspaceRoot || path.dirname(dir)));
  return {
    dataDir: dir,
    workspaceRoot: ws,
    getDoc: typeof getDoc === 'function' ? getDoc : null,
    log: log ?? null,
    renderPdf: typeof renderPdf === 'function' ? renderPdf : null,
  };
}

function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  const int = Math.trunc(number);
  if (int < min) return min;
  if (int > max) return max;
  return int;
}

function clipText(text, limit) {
  const value = String(text ?? '');
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}\n…（内容已截断，原长 ${value.length} 字符）`;
}

function oneLine(text, limit = 120) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}…`;
}

function ok(text, extra = {}) {
  return { ok: true, text: String(text ?? ''), ...extra };
}

function fail(text) {
  return { ok: false, text: `工具调用失败：${String(text ?? '未知错误')}` };
}

function humanBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function allowedRoots(ctx) {
  const ws = path.resolve(ctx.workspaceRoot);
  const roots = ASSISTANT_TOOL_SUBJECT_DIRS.map((dir) => ({ label: dir, abs: path.join(ws, dir) }));
  const rel = path.relative(ws, ctx.dataDir);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) roots.push({ label: ASSISTANT_TOOL_DATA_LABEL, abs: path.resolve(ctx.dataDir) });
  return roots;
}

function privatePart(name) {
  return name.startsWith('.') || SKIP_DIRS.has(name.toLowerCase())
    || /备份|会话|凭据|证书|网络学堂\.json|密钥|密码|私人配置|(?:backup|credential|secret|token|config|profile|cookie|session)|\.(?:key|pem|pfx|log|bak)$/i.test(name);
}

async function safeStudyPath(ctx, target) {
  const rel = path.relative(ctx.workspaceRoot, target);
  if (!rel || path.isAbsolute(rel) || rel.split(path.sep).some(privatePart)) return false;
  try {
    const ws = await fsp.realpath(ctx.workspaceRoot);
    return path.relative(path.join(ws, rel), await fsp.realpath(target)) === '';
  } catch { return false; }
}

function toRelPath(ctx, abs) {
  const target = path.resolve(abs);
  const ws = path.resolve(ctx.workspaceRoot);
  const relWs = path.relative(ws, target);
  if (relWs !== '' && !relWs.startsWith('..') && !path.isAbsolute(relWs)) return relWs.split(path.sep).join('/');
  const relData = path.relative(path.resolve(ctx.dataDir), target);
  if (relData !== '' && !relData.startsWith('..') && !path.isAbsolute(relData)) {
    return `${ASSISTANT_TOOL_DATA_LABEL}/${relData.split(path.sep).join('/')}`;
  }
  return target.split(path.sep).join('/');
}

/**
 * 把模型给的路径解析成允许范围内的绝对路径。
 * 返回 `{ ok:true, abs, root }` 或 `{ ok:false, text }`。允许相对工作区根、相对学习台数据目录、
 * 以 `学习台/` 开头的路径，以及允许范围内的绝对路径；`..` 逃逸与符号链接逃逸都拒绝。
 */
async function resolveAllowedPath(ctx, rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') return { ok: false, text: '缺少 path 参数' };
  const input = rawPath.trim();
  if (input.includes('\u0000')) return { ok: false, text: '路径不合法' };
  const normalized = input.replace(/\\/g, '/');
  const parts = normalized.split('/');
  if (parts.includes('..')) return { ok: false, text: '路径不允许包含 ..' };

  let candidates = [];
  if (path.isAbsolute(input)) {
    candidates = [path.resolve(input)];
  } else if (normalized === ASSISTANT_TOOL_DATA_LABEL || normalized.startsWith(`${ASSISTANT_TOOL_DATA_LABEL}/`)) {
    const rest = normalized === ASSISTANT_TOOL_DATA_LABEL ? '' : normalized.slice(ASSISTANT_TOOL_DATA_LABEL.length + 1);
    candidates = [path.resolve(ctx.dataDir, rest)];
  } else {
    candidates = [path.resolve(ctx.workspaceRoot, input)];
    // dataDir 不在工作区内时（单测常见），也认相对 dataDir 的路径
    const relData = path.relative(ctx.workspaceRoot, ctx.dataDir);
    if (relData.startsWith('..') || path.isAbsolute(relData)) candidates.push(path.resolve(ctx.dataDir, input));
  }

  const roots = allowedRoots(ctx);
  for (const candidate of candidates) {
    for (const root of roots) {
      const rootAbs = path.resolve(root.abs);
      if (candidate !== rootAbs && !candidate.startsWith(`${rootAbs}${path.sep}`)) continue;
      // 符号链接逃逸防护：目标存在时按真实路径再查一遍
      let realRoot = rootAbs;
      try { realRoot = await fsp.realpath(rootAbs); } catch { /* 根目录不存在就按字面判断 */ }
      let realTarget = null;
      try { realTarget = await fsp.realpath(candidate); } catch { /* 不存在时后面由调用方报错 */ }
      if (realTarget !== null && realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
        return { ok: false, text: '路径不在可访问范围（只允许 7 个学科目录与学习台）' };
      }
      if (!await safeStudyPath(ctx, candidate)) {
        const missing = mimeForImage(path.extname(candidate).toLowerCase()) ? '图片不存在' : '文件不存在或目录读不出来';
        return { ok: false, text: realTarget === null ? missing : '路径不在可访问范围' };
      }
      return { ok: true, abs: candidate, root };
    }
  }
  return { ok: false, text: '路径不在可访问范围（只允许 7 个学科目录与学习台）' };
}

async function readDoc(ctx, key) {
  if (typeof ctx?.getDoc !== 'function') return null;
  try {
    const doc = await ctx.getDoc(key);
    return doc !== null && typeof doc === 'object' ? doc : null;
  } catch {
    return null;
  }
}

function courseNameMap(coursesDoc) {
  const map = new Map();
  const list = Array.isArray(coursesDoc?.courses) ? coursesDoc.courses : [];
  for (const course of list) {
    if (course !== null && typeof course === 'object' && typeof course.id === 'string') {
      map.set(course.id, typeof course.name === 'string' && course.name.trim() !== '' ? course.name.trim() : course.id);
    }
  }
  return map;
}

function tokensOf(query) {
  return String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
}

function matchesAll(text, tokens) {
  const low = String(text ?? '').toLowerCase();
  return tokens.length > 0 && tokens.every((token) => low.includes(token));
}

// ---------------------------------------------------------------------------
// 学习台结构化数据：搜索 / 读取
// ---------------------------------------------------------------------------

async function toolSearchStudyData(args, ctx) {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (query === '') return fail('query 不能为空');
  const kinds = ['all', 'knowledge', 'analysis', 'question', 'task', 'schedule', 'course', 'material'];
  const kind = kinds.includes(args.kind) ? args.kind : 'all';
  const limit = clampInt(args.limit, 1, 20, ASSISTANT_SEARCH_LIMIT);
  const tokens = tokensOf(query);
  const coursesDoc = await readDoc(ctx, 'courses');
  const names = courseNameMap(coursesDoc);
  const sections = [];
  let total = 0;
  let loadErrors = [];

  const collect = (items, render) => {
    if (items.length === 0) return;
    const shown = items.slice(0, limit);
    total += items.length;
    sections.push(`【${render.label}】共 ${items.length} 条（显示前 ${shown.length} 条）\n${shown.map(render.line).join('\n')}`);
  };

  const want = (name) => kind === 'all' || kind === name;

  if (want('knowledge')) {
    const doc = await readDoc(ctx, 'knowledgeNetwork');
    if (doc === null) loadErrors.push('知识点网络.json 读不到');
    else {
      const nodes = Array.isArray(doc.nodes) ? doc.nodes : [];
      const hits = [];
      for (const node of nodes) {
        if (node === null || typeof node !== 'object') continue;
        const hay = [node.name, Array.isArray(node.aliases) ? node.aliases.join(' ') : '', node.chapter, node.section, node.subsection, node.note, node.id]
          .filter((item) => item !== null && item !== undefined)
          .join(' ');
        if (!matchesAll(hay, tokens)) continue;
        const where = [node.chapter, node.section ? `§${node.section}` : ''].filter(Boolean).join(' ');
        hits.push(
          `- ${node.id} · ${node.name} · ${names.get(node.courseId) ?? node.courseId ?? '未知课程'}`
          + `${where !== '' ? ` · ${where}` : ''} · 掌握度 ${Number(node.mastery) || 0}${node.marked === true ? ' · ★重点' : ''}`,
        );
      }
      collect(hits, { label: '知识点', line: (item) => item });
    }
  }

  if (want('analysis')) {
    const doc = await readDoc(ctx, 'knowledgeAnalysis');
    if (doc === null) loadErrors.push('资料分析.json 读不到');
    else {
      const hits = [];
      for (const course of Array.isArray(doc.courses) ? doc.courses : []) {
        if (course === null || typeof course !== 'object') continue;
        for (const point of Array.isArray(course.points) ? course.points : []) {
          if (point === null || typeof point !== 'object') continue;
          const hay = [point.title, Array.isArray(point.keywords) ? point.keywords.join(' ') : '', point.explain, point.analogy]
            .filter((item) => item !== null && item !== undefined)
            .join('\n');
          if (!matchesAll(hay, tokens)) continue;
          const plain = String(point.explain ?? '').replace(/\s+/g, ' ');
          const low = plain.toLowerCase();
          const pos = tokens.length > 0 ? low.indexOf(tokens[0]) : -1;
          const snippet = pos >= 0 ? plain.slice(Math.max(0, pos - 30), pos + 70) : plain.slice(0, 80);
          hits.push(
            `- ${point.id} · ${point.title ?? '（无题）'} · ${course.name ?? names.get(course.courseId) ?? course.courseId ?? ''}`
            + `${point.no ? ` · ${point.no}` : ''}${snippet !== '' ? ` · ${oneLine(snippet, 80)}` : ''}`,
          );
        }
      }
      collect(hits, { label: '知识点详解', line: (item) => item });
    }
  }

  if (want('question')) {
    const doc = await readDoc(ctx, 'questions');
    if (doc === null) loadErrors.push('题目.json 读不到');
    else {
      const list = Array.isArray(doc.questions) ? doc.questions : [];
      const hits = [];
      for (const q of list) {
        if (q === null || typeof q !== 'object') continue;
        const hay = [q.prompt, q.answer, Array.isArray(q.steps) ? q.steps.join(' ') : '', Array.isArray(q.knowledgeNames) ? q.knowledgeNames.join(' ') : '', q.no, q.id].join('\n');
        if (!matchesAll(hay, tokens)) continue;
        hits.push(
          `- ${q.id} · ${names.get(q.courseId) ?? q.courseId ?? ''} 第${q.homeworkSeq ?? '?'}次 第${q.no ?? '?'}题 · ${oneLine(q.prompt, 60)}`,
        );
      }
      collect(hits, { label: '题目', line: (item) => item });
    }
  }

  if (want('task')) {
    const doc = await readDoc(ctx, 'tasks');
    if (doc === null) loadErrors.push('任务.json 读不到');
    else {
      const list = Array.isArray(doc.tasks) ? doc.tasks : [];
      const hits = [];
      for (const task of list) {
        if (task === null || typeof task !== 'object') continue;
        const hay = [task.title, task.note, task.id, task.courseId, task.status, task.kind].join(' ');
        if (!matchesAll(hay, tokens)) continue;
        hits.push(
          `- ${task.id} · ${task.title ?? '（无标题）'} · 截止 ${task.due || '无'} · ${task.status ?? '?'}`
          + `${task.kind ? ` · ${task.kind}` : ''}${task.courseId ? ` · ${names.get(task.courseId) ?? task.courseId}` : ''}`,
        );
      }
      collect(hits, { label: '任务/DDL', line: (item) => item });
    }
  }

  if (want('schedule')) {
    const doc = await readDoc(ctx, 'schedule');
    if (doc === null) loadErrors.push('日程.json 读不到');
    else {
      const list = Array.isArray(doc.entries) ? doc.entries : [];
      const hits = [];
      for (const entry of list) {
        if (entry === null || typeof entry !== 'object') continue;
        const hay = [entry.title, entry.note, entry.location, entry.date, entry.id, entry.category].join(' ');
        if (!matchesAll(hay, tokens)) continue;
        const time = entry.time ? ` ${entry.time}${entry.endTime ? `–${entry.endTime}` : ''}` : '';
        hits.push(`- ${entry.id} · ${entry.date ?? '?'}${time} · ${entry.title ?? '（无标题）'}${entry.location ? ` · @${entry.location}` : ''}`);
      }
      collect(hits, { label: '日程', line: (item) => item });
    }
  }

  if (want('course')) {
    const doc = await readDoc(ctx, 'courses');
    if (doc === null) loadErrors.push('课程.json 读不到');
    else {
      const list = Array.isArray(doc.courses) ? doc.courses : [];
      const hits = [];
      for (const course of list) {
        if (course === null || typeof course !== 'object') continue;
        const hay = [course.name, Array.isArray(course.aliases) ? course.aliases.join(' ') : '', course.teacher, course.id, course.note].join(' ');
        if (!matchesAll(hay, tokens)) continue;
        hits.push(`- ${course.id} · ${course.name ?? '（无名字）'}${Array.isArray(course.aliases) && course.aliases.length > 0 ? `（${course.aliases.join('、')}）` : ''}`);
      }
      collect(hits, { label: '课程', line: (item) => item });
    }
  }

  if (want('material')) {
    const doc = await readDoc(ctx, 'materials');
    if (doc === null) loadErrors.push('资料索引.json 读不到');
    else {
      const list = Array.isArray(doc.files) ? doc.files : [];
      const hits = [];
      for (const record of list) {
        if (record === null || typeof record !== 'object') continue;
        const status = record?.text?.outFile ? ' · 有取字' : (record?.ocr?.done === true ? ` · OCR ${record.ocr.pages ?? '?'} 页` : '');
        const hay = [record.path, record.courseId, record.kind].join(' ');
        if (!matchesAll(hay, tokens)) continue;
        hits.push(`- ${record.path} · ${names.get(record.courseId) ?? record.courseId ?? ''}${record.kind ? ` · ${record.kind}` : ''}${status}`);
      }
      collect(hits, { label: '资料索引', line: (item) => item });
    }
  }

  const header = `在「学习台」中搜索「${query}」（范围：${kind}，每类最多 ${limit} 条）`;
  if (total === 0) {
    return ok(
      `${header}\n没有找到匹配内容。`
      + `${kind === 'all' ? '（all 不含知识点详解正文；可改用 kind=analysis，或用 search_files 搜文件）' : ''}`
      + `${loadErrors.length > 0 ? `\n读不到的文档：${loadErrors.join('；')}` : ''}`,
    );
  }
  const body = `${header}，合计 ${total} 条\n${sections.join('\n')}${loadErrors.length > 0 ? `\n读不到的文档：${loadErrors.join('；')}` : ''}\n用 read_study_item(kind, id) 读全文；资料正文用 read_material，文件用 search_files/read_file。`;
  return ok(clipText(body, 7000));
}

function renderPointBody(point, course, section) {
  const lines = [];
  if (section === 'meta') return lines.join('\n');
  const explain = typeof point.explain === 'string' ? point.explain.trim() : '';
  lines.push(`【详解】\n${explain !== '' ? explain : '（这份知识点还没有详解正文）'}`);
  const analogy = typeof point.analogy === 'string' ? point.analogy.trim() : '';
  if (analogy !== '') lines.push(`【比方】\n${analogy}`);
  if (Array.isArray(point.formulas) && point.formulas.length > 0) {
    const formulas = point.formulas
      .filter((item) => item !== null && typeof item === 'object')
      .map((item) => `- ${item.tex ?? ''}${item.plain ? ` —— ${item.plain}` : ''}`);
    if (formulas.length > 0) lines.push(`【公式】\n${formulas.join('\n')}`);
  }
  if (Array.isArray(point.pitfalls) && point.pitfalls.length > 0) {
    lines.push(`【易错】\n${point.pitfalls.filter((item) => typeof item === 'string').map((item) => `- ${item}`).join('\n')}`);
  }
  if (section === 'full') {
    if (Array.isArray(point.examples) && point.examples.length > 0) {
      const examples = point.examples.slice(0, 3).map((item, index) => {
        const prompt = typeof item?.prompt === 'string' ? item.prompt : '';
        const steps = Array.isArray(item?.steps) ? item.steps.filter((s) => typeof s === 'string').join('\n') : '';
        const answer = typeof item?.answer === 'string' ? item.answer : '';
        return `例题 ${index + 1}：${prompt}\n${steps !== '' ? `步骤：\n${steps}\n` : ''}${answer !== '' ? `答案：${answer}` : ''}`;
      });
      lines.push(`【例题】\n${examples.join('\n\n')}`);
    }
    if (Array.isArray(point.sources) && point.sources.length > 0) {
      const sources = point.sources
        .filter((item) => item !== null && typeof item === 'object')
        .slice(0, 6)
        .map((item) => `- ${item.file ?? '?'}${item.page ? ` 第 ${item.page} 页` : ''}${item.quote ? `：「${oneLine(item.quote, 60)}」` : ''}`);
      if (sources.length > 0) lines.push(`【来源】\n${sources.join('\n')}`);
    }
  }
  return lines.join('\n\n');
}

async function toolReadStudyItem(args, ctx) {
  const kinds = ['knowledge', 'question', 'task', 'schedule', 'course', 'material', 'term'];
  const kind = kinds.includes(args.kind) ? args.kind : '';
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  if (kind === '') return fail(`kind 必须是 ${kinds.join('/')} 之一`);
  if (id === '') return fail('缺少 id');

  if (kind === 'knowledge') {
    const net = await readDoc(ctx, 'knowledgeNetwork');
    if (net === null) return fail('知识点网络.json 读不到');
    const node = (Array.isArray(net.nodes) ? net.nodes : []).find((item) => item !== null && typeof item === 'object' && item.id === id);
    if (node === undefined) return fail(`知识点不存在：${id}（可先用 search_study_data 搜名字拿 id）`);
    const section = ['meta', 'explain', 'full'].includes(args.section) ? args.section : 'explain';
    const coursesDoc = await readDoc(ctx, 'courses');
    const names = courseNameMap(coursesDoc);
    const lines = [];
    lines.push(`【知识点】${node.name ?? '（无名字）'}（id ${node.id}）`);
    const where = [node.chapter, node.section ? `§${node.section}` : '', node.subsection].filter(Boolean).join(' · ');
    lines.push(`课程：${names.get(node.courseId) ?? node.courseId ?? '未知课程'}${where !== '' ? ` · ${where}` : ''}`);
    lines.push(`掌握度：${Number(node.mastery) || 0}/4 · 重点：${node.marked === true ? '是' : '否'}`);
    if (Array.isArray(node.aliases) && node.aliases.length > 0) lines.push(`别名：${node.aliases.join('、')}`);
    if (typeof node.note === 'string' && node.note.trim() !== '') lines.push(`笔记：${node.note.trim()}`);

    const analysis = await readDoc(ctx, 'knowledgeAnalysis');
    let point = null;
    let pointCourse = null;
    if (analysis !== null) {
      for (const course of Array.isArray(analysis.courses) ? analysis.courses : []) {
        if (course === null || typeof course !== 'object') continue;
        for (const item of Array.isArray(course.points) ? course.points : []) {
          if (item !== null && typeof item === 'object' && item.id === id) { point = item; pointCourse = course; break; }
        }
        if (point !== null) break;
      }
    }
    let body = lines.join('\n');
    if (point !== null) {
      const titleLine = point.title && point.title !== node.name ? `\n\n详解标题：${point.title}${point.no ? `（编号 ${point.no}）` : ''}` : '';
      body += titleLine + (section === 'meta' ? '' : `\n\n${renderPointBody(point, pointCourse, section)}`);
    } else if (section !== 'meta') {
      body += '\n\n（资料分析里没有这个知识点的详解）';
    }
    return ok(clipText(body, section === 'full' ? 15000 : 10000));
  }

  if (kind === 'question') {
    const doc = await readDoc(ctx, 'questions');
    if (doc === null) return fail('题目.json 读不到');
    const q = (Array.isArray(doc.questions) ? doc.questions : []).find((item) => item !== null && typeof item === 'object' && item.id === id);
    if (q === undefined) return fail(`题目不存在：${id}`);
    const coursesDoc = await readDoc(ctx, 'courses');
    const names = courseNameMap(coursesDoc);
    const lines = [`【题目】${q.id} · ${names.get(q.courseId) ?? q.courseId ?? ''} 第${q.homeworkSeq ?? '?'}次 第${q.no ?? '?'}题`];
    lines.push(`来源：${q.sourceFile ?? '未知'}${q.page ? ` 第 ${q.page} 页` : ''}`);
    lines.push(`【题面】\n${q.prompt ?? '（无）'}`);
    if (Array.isArray(q.steps) && q.steps.length > 0) lines.push(`【已有步骤】\n${q.steps.join('\n')}`);
    if (typeof q.answer === 'string' && q.answer.trim() !== '') lines.push(`【已有答案】\n${q.answer}`);
    if (Array.isArray(q.knowledgeNames) && q.knowledgeNames.length > 0) lines.push(`【关联知识点】${q.knowledgeNames.join('、')}`);
    return ok(clipText(lines.join('\n\n'), 12000));
  }

  if (kind === 'term') {
    const doc = await readDoc(ctx, 'term');
    if (doc === null) return fail('学期.json 读不到');
    return ok(clipText(JSON.stringify(doc, null, 2), 4000));
  }

  const docKey = { task: 'tasks', schedule: 'schedule', course: 'courses', material: 'materials' }[kind];
  const doc = await readDoc(ctx, docKey);
  if (doc === null) return fail(`${docKey} 文档读不到`);
  if (kind === 'material') {
    const record = (Array.isArray(doc.files) ? doc.files : []).find((item) => item !== null && typeof item === 'object' && item.path === id);
    if (record === undefined) return fail(`资料索引里没有：${id}`);
    return ok(clipText(JSON.stringify(record, null, 2) + '\n用 read_material(path, page?) 读它的正文。', 4000));
  }
  const listKey = { task: 'tasks', schedule: 'entries', course: 'courses' }[kind];
  const list = Array.isArray(doc[listKey]) ? doc[listKey] : [];
  const item = list.find((entry) => entry !== null && typeof entry === 'object' && entry.id === id);
  if (item === undefined) return fail(`条目不存在：${kind} ${id}`);
  return ok(clipText(JSON.stringify(item, null, 2), 4000));
}

// ---------------------------------------------------------------------------
// 文件：搜 / 列 / 读 / 看
// ---------------------------------------------------------------------------

async function readAllowedText(ctx, abs) {
  let stat;
  try { stat = await fsp.stat(abs); } catch { return { ok: false, text: '文件不存在' }; }
  if (!stat.isFile()) return { ok: false, text: '不是文件' };
  if (stat.size > 2 * 1024 * 1024) return { ok: false, text: `文件太大（${humanBytes(stat.size)}），请用 view_image / view_pdf 或换一个文件` };
  let text;
  try { text = await fsp.readFile(abs, 'utf8'); } catch (error) { return { ok: false, text: `读不出来（${String(error?.code ?? error?.name ?? 'Error')}）` }; }
  if (text.includes('\u0000')) return { ok: false, text: '这是二进制文件，不能按文本读' };
  return { ok: true, text, size: stat.size };
}

async function toolReadFile(args, ctx) {
  const resolved = await resolveAllowedPath(ctx, args.path);
  if (!resolved.ok) return fail(resolved.text);
  const ext = path.extname(resolved.abs).toLowerCase();
  if (IMAGE_EXT_MIME[ext] !== undefined) return fail('这是图片文件，请用 view_image 查看');
  if (ext === '.pdf') return fail('这是 PDF 文件，请用 view_pdf 查看页面（或用 read_material 读已取字的正文）');
  const read = await readAllowedText(ctx, resolved.abs);
  if (!read.ok) return fail(read.text);
  // 行尾那个换行不算一行（否则每个以 \n 结尾的文件都会多出一行空行）
  const lines = read.text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const totalLines = lines.length;
  const start = clampInt(args.startLine, 1, totalLines, 1);
  let end = clampInt(args.endLine, 1, totalLines, Math.min(totalLines, start + 199));
  if (end < start) end = start;
  // 逐行拼，超过文本上限就提前停（但至少给一行）
  const out = [];
  let chars = 0;
  let lastLine = start - 1;
  for (let lineNo = start; lineNo <= end; lineNo += 1) {
    const raw = lines[lineNo - 1] ?? '';
    const clipped = raw.length > 800 ? `${raw.slice(0, 800)}…` : raw;
    const row = `${String(lineNo).padStart(5)}| ${clipped}`;
    if (chars + row.length + 1 > ASSISTANT_TOOL_TEXT_LIMIT && out.length > 0) break;
    out.push(row);
    chars += row.length + 1;
    lastLine = lineNo;
  }
  const rel = toRelPath(ctx, resolved.abs);
  const header = `文件：${rel}（共 ${totalLines} 行，显示 ${start}–${lastLine} 行${lastLine < end ? '，受字数上限截断' : ''}）\n`;
  return ok(header + out.join('\n'));
}

async function toolListDir(args, ctx) {
  const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
  if (rawPath === '') {
    const roots = allowedRoots(ctx);
    const lines = roots.map((root) => `- ${root.label}/  （${root.abs.split(path.sep).join('/')}）`);
    return ok(`可访问的目录（相对工作区根）：\n${lines.join('\n')}\n传 path 参数可查看其中某个目录。`);
  }
  const resolved = await resolveAllowedPath(ctx, rawPath);
  if (!resolved.ok) return fail(resolved.text);
  let entries;
  try {
    entries = await fsp.readdir(resolved.abs, { withFileTypes: true });
  } catch (error) {
    return fail(`目录读不出来（${String(error?.code ?? error?.name ?? 'Error')}）`);
  }
  entries.sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh');
  });
  const shown = entries.filter(e => !privatePart(e.name) && !e.isSymbolicLink()).slice(0, 200);
  const lines = [];
  for (const entry of shown) {
    if (entry.isDirectory()) {
      lines.push(`- ${entry.name}/`);
      continue;
    }
    let size = '';
    try { size = `  (${humanBytes((await fsp.stat(path.join(resolved.abs, entry.name))).size)})`; } catch { /* 忽略单个文件大小 */ }
    lines.push(`- ${entry.name}${size}`);
  }
  const header = `目录：${toRelPath(ctx, resolved.abs)}/（共 ${entries.length} 项${entries.length > shown.length ? `，显示前 ${shown.length} 项` : ''}）\n`;
  return ok(header + (lines.length > 0 ? lines.join('\n') : '（空目录）'));
}

async function toolSearchFiles(args, ctx) {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (query === '') return fail('query 不能为空（要列目录请用 list_dir）');
  const maxResults = clampInt(args.maxResults, 1, 20, ASSISTANT_SEARCH_LIMIT);
  const tokens = tokensOf(query);
  const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
  let roots;
  if (rawPath !== '') {
    const resolved = await resolveAllowedPath(ctx, rawPath);
    if (!resolved.ok) return fail(resolved.text);
    let stat;
    try { stat = await fsp.stat(resolved.abs); } catch { return fail('要搜索的目录不存在'); }
    if (!stat.isDirectory()) return fail('path 不是目录');
    roots = [{ label: rawPath, abs: resolved.abs }];
  } else {
    roots = allowedRoots(ctx);
  }

  const startedAt = Date.now();
  const results = [];
  let scanned = 0;
  let timedOut = false;
  let truncated = false;
  let skippedLarge = 0;
  const dataDirAbs = path.resolve(ctx.dataDir);

  const visit = async (dirAbs) => {
    if (results.length >= maxResults || timedOut || truncated) return;
    if (Date.now() - startedAt > SEARCH_TIME_BUDGET_MS) { timedOut = true; return; }
    let entries;
    try { entries = await fsp.readdir(dirAbs, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
    for (const entry of entries) {
      if (results.length >= maxResults || timedOut || truncated) return;
      if (Date.now() - startedAt > SEARCH_TIME_BUDGET_MS) { timedOut = true; return; }
      if (privatePart(entry.name) || entry.isSymbolicLink()) continue;
      const full = path.join(dirAbs, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await visit(full);
        continue;
      }
      if (!entry.isFile()) continue;
      scanned += 1;
      if (scanned > SEARCH_MAX_FILES) { truncated = true; return; }
      const rel = toRelPath(ctx, full);
      if (matchesAll(rel, tokens)) {
        results.push(`[文件名] ${rel}`);
        if (results.length >= maxResults) return;
        continue;
      }
      const ext = path.extname(entry.name).toLowerCase();
      if (!TEXT_EXTS.has(ext)) continue;
      // 学习台里的 JSON 是结构化数据，走 search_study_data；这里跳过避免 26MB 的 资料分析.json
      if (ext === '.json' && (full === dataDirAbs || full.startsWith(`${dataDirAbs}${path.sep}`))) continue;
      let stat;
      try { stat = await fsp.stat(full); } catch { continue; }
      if (stat.size > SEARCH_MAX_FILE_BYTES) { skippedLarge += 1; continue; }
      let text;
      try { text = await fsp.readFile(full, 'utf8'); } catch { continue; }
      if (text.includes('\u0000')) continue;
      const lines = text.split(/\r?\n/);
      let found = 0;
      for (let index = 0; index < lines.length && found < 2; index += 1) {
        if (!matchesAll(lines[index], tokens)) continue;
        const snippet = lines[index].trim().length > 160 ? `${lines[index].trim().slice(0, 160)}…` : lines[index].trim();
        results.push(`[内容] ${rel}:${index + 1}: ${snippet}`);
        found += 1;
        if (results.length >= maxResults) break;
      }
    }
  };

  for (const root of roots) {
    if (results.length >= maxResults || timedOut || truncated) break;
    if (await safeStudyPath(ctx, root.abs)) await visit(root.abs);
  }

  const searchTitle = rawPath !== '' ? `${rawPath}（及子目录）` : '7 个学科目录与 学习台';
  if (results.length === 0) {
    return ok(
      `在 ${searchTitle} 里搜索「${query}」没有命中（扫描 ${scanned} 个文件${skippedLarge > 0 ? `，跳过 ${skippedLarge} 个超过 1MB 的文本文件` : ''}）。\n`
      + `${timedOut ? '（搜索超时，只搜了一部分；可加 path 缩小范围）' : ''}`
      + `${truncated ? '（文件太多，只扫了一部分；可加 path 缩小范围）' : ''}`,
    );
  }
  const notes = [];
  if (timedOut) notes.push('搜索超时，只搜了一部分');
  if (truncated) notes.push(`文件太多（已扫 ${scanned} 个），只搜了一部分`);
  if (skippedLarge > 0) notes.push(`跳过 ${skippedLarge} 个超过 1MB 的文本文件`);
  const header = `在 ${searchTitle} 里搜索「${query}」命中（显示 ${results.length} 条）${notes.length > 0 ? `；${notes.join('；')}` : ''}：\n`;
  return ok(clipText(header + results.join('\n'), 6000));
}

function mimeForImage(ext) {
  return IMAGE_EXT_MIME[ext] ?? null;
}

async function toolViewImage(args, ctx) {
  const resolved = await resolveAllowedPath(ctx, args.path);
  if (!resolved.ok) return fail(resolved.text);
  const ext = path.extname(resolved.abs).toLowerCase();
  const mime = mimeForImage(ext);
  if (mime === null) return fail('不是支持的图片格式（png/jpg/webp/gif/bmp/svg）');
  let stat;
  try { stat = await fsp.stat(resolved.abs); } catch { return fail('图片不存在'); }
  if (!stat.isFile()) return fail('不是文件');
  if (stat.size > IMAGE_MAX_BYTES) return fail(`图片太大（${humanBytes(stat.size)}，上限 8MB）`);
  let buffer;
  try { buffer = await fsp.readFile(resolved.abs); } catch { return fail('图片读不出来'); }
  const rel = toRelPath(ctx, resolved.abs);
  const dataUrl = `data:${mime};base64,${buffer.toString('base64')}`;
  return ok(`已发送图片：${rel}（${humanBytes(stat.size)}）`, {
    images: [{ mime, dataUrl, caption: `图片 ${rel}` }],
  });
}

async function toolViewPdf(args, ctx) {
  const resolved = await resolveAllowedPath(ctx, args.path);
  if (!resolved.ok) return fail(resolved.text);
  if (path.extname(resolved.abs).toLowerCase() !== '.pdf') return fail('不是 PDF 文件');
  let stat;
  try { stat = await fsp.stat(resolved.abs); } catch { return fail('PDF 不存在'); }
  if (!stat.isFile()) return fail('不是文件');
  if (stat.size > PDF_MAX_BYTES) return fail(`PDF 太大（${humanBytes(stat.size)}）`);
  const page = clampInt(args.page, 1, 2000, 1);
  const render = typeof ctx.renderPdf === 'function' ? ctx.renderPdf : renderPdfPages;
  let tmpDir = '';
  try {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'study-assistant-pdf-'));
    let rendered = await render(resolved.abs, tmpDir, [page], { scale: 2, prefix: 'p' });
    if (rendered === null || rendered === undefined || rendered.ok !== true) {
      return fail(`PDF 渲染失败：${rendered?.error ?? '未知原因'}`);
    }
    const made = Array.isArray(rendered.made) ? rendered.made : [];
    if (made.length === 0) {
      return fail(`第 ${page} 页超出范围（这份 PDF 共 ${Number(rendered.pages) || 0} 页）`);
    }
    let file = made[0].path;
    let buffer = await fsp.readFile(file);
    if (buffer.length > IMAGE_MAX_BYTES) {
      const smaller = await render(resolved.abs, tmpDir, [page], { scale: 1.2, prefix: 'pl' });
      const smallMade = Array.isArray(smaller?.made) ? smaller.made : [];
      if (smallMade.length > 0) {
        file = smallMade[0].path;
        buffer = await fsp.readFile(file);
      }
    }
    if (buffer.length > IMAGE_MAX_BYTES) return fail('渲染后的页面图片太大，无法发送');
    const rel = toRelPath(ctx, resolved.abs);
    const dataUrl = `data:image/png;base64,${buffer.toString('base64')}`;
    return ok(`已渲染 PDF 第 ${page} 页（共 ${Number(rendered.pages) || 0} 页）：${rel}`, {
      images: [{ mime: 'image/png', dataUrl, caption: `PDF ${rel} 第 ${page} 页` }],
    });
  } catch (error) {
    return fail(`PDF 渲染异常：${String(error?.name ?? 'Error')}`);
  } finally {
    if (tmpDir !== '') {
      try { await fsp.rm(tmpDir, { recursive: true, force: true }); } catch { /* 临时目录清不掉不影响结果 */ }
    }
  }
}

// ---------------------------------------------------------------------------
// 资料取字正文（按 资料索引 的 path）
// ---------------------------------------------------------------------------

async function toolReadMaterial(args, ctx) {
  const wanted = typeof args.path === 'string' ? args.path.trim().replace(/\\/g, '/') : '';
  if (wanted === '') return fail('缺少 path（资料索引里的 path）');
  const doc = await readDoc(ctx, 'materials');
  if (doc === null) return fail('资料索引.json 读不到');
  const files = Array.isArray(doc.files) ? doc.files : [];
  const record = files.find((item) => item !== null && typeof item === 'object' && String(item.path ?? '').replace(/\\/g, '/') === wanted);
  if (record === undefined) return fail(`资料索引里没有这份资料：${wanted}（可先用 search_study_data kind=material 搜路径）`);

  const readRel = async (rel) => {
    const resolved = await resolveAllowedPath(ctx, rel);
    if (!resolved.ok) return { ok: false, text: resolved.text };
    return readAllowedText(ctx, resolved.abs);
  };

  // 1) 有文字层：outFile（md 路径）一次读完
  const outFile = typeof record?.text?.outFile === 'string' ? record.text.outFile : '';
  if (outFile !== '') {
    const read = await readRel(outFile);
    if (!read.ok) return fail(`文字层文件读不出来：${outFile}`);
    const rel = toRelPath(ctx, path.resolve(ctx.workspaceRoot, outFile));
    return ok(`资料：${wanted}\n取字文件：${rel}（文字层，共 ${read.text.length} 字符）\n\n${clipText(read.text, ASSISTANT_TOOL_TEXT_LIMIT)}`);
  }

  // 2) 扫描件 OCR：outDir 里按页文件命名规则拼
  const outDir = typeof record?.ocr?.outDir === 'string' ? record.ocr.outDir : '';
  if (outDir === '') return fail(`这份资料还没有取字产物（${wanted}）；可用 view_pdf 直接看 PDF 页面，或看看资料索引里有没有别的文件`);
  const dirResolved = await resolveAllowedPath(ctx, outDir);
  if (!dirResolved.ok) return fail(dirResolved.text);
  let names;
  try { names = await fsp.readdir(dirResolved.abs); } catch { return fail(`OCR 目录读不出来：${outDir}`); }
  const byPage = new Map();
  const ordered = [...names].sort();
  for (const pattern of PAGE_PATTERNS) {
    for (const name of ordered) {
      const hit = pattern.exec(name);
      if (hit !== null) {
        const no = Number(hit[1]);
        if (!byPage.has(no)) byPage.set(no, name);
      }
    }
  }
  const pages = [...byPage.keys()].sort((a, b) => a - b);
  const wantedPage = args.page === undefined || args.page === null || args.page === '' ? (pages[0] ?? null) : Number(args.page);
  if (wantedPage === null || !Number.isInteger(wantedPage) || wantedPage < 1) {
    return fail('这份资料没有可读的 OCR 页');
  }
  const name = byPage.get(wantedPage);
  if (name === undefined) {
    const listText = pages.length > 0 ? `可读页：${pages.length > 40 ? `${pages.slice(0, 40).join(',')} …` : pages.join(',')}` : '（目录里没有页文件）';
    return fail(`第 ${wantedPage} 页还没有取字。${listText}`);
  }
  const read = await readRel(`${outDir}/${name}`);
  if (!read.ok) return fail(`OCR 页文件读不出来：${outDir}/${name}`);
  const rel = toRelPath(ctx, path.resolve(ctx.workspaceRoot, `${outDir}/${name}`));
  return ok(
    `资料：${wanted}（扫描件 OCR）\n第 ${wantedPage} 页 / 共 ${pages.length} 页（可读页：${pages.length > 40 ? `${pages.slice(0, 40).join(',')} …` : pages.join(',')}）\n文件：${rel}\n\n`
    + clipText(read.text, ASSISTANT_TOOL_TEXT_LIMIT),
  );
}

// ---------------------------------------------------------------------------
// 工具调度
// ---------------------------------------------------------------------------

/** 按名字执行一个工具；**永不抛异常**，失败返回 `{ok:false,text:'工具调用失败：…'}`。 */
export async function executeAssistantTool(name, rawArgs, ctx) {
  const toolName = typeof name === 'string' ? name.trim() : '';
  if (!ASSISTANT_TOOL_NAMES.includes(toolName)) {
    return fail(`未知工具：${toolName || '（空）'}；可用工具：${ASSISTANT_TOOL_NAMES.join('、')}`);
  }
  let args = rawArgs;
  if (typeof args === 'string') {
    const trimmed = args.trim();
    if (trimmed === '') args = {};
    else {
      try { args = JSON.parse(trimmed); } catch { return fail('参数不是合法 JSON，请重新给出 JSON 对象'); }
    }
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return fail('参数必须是 JSON 对象');
  }
  try {
    switch (toolName) {
      case 'search_study_data': return await toolSearchStudyData(args, ctx);
      case 'read_study_item': return await toolReadStudyItem(args, ctx);
      case 'read_material': return await toolReadMaterial(args, ctx);
      case 'search_files': return await toolSearchFiles(args, ctx);
      case 'list_dir': return await toolListDir(args, ctx);
      case 'read_file': return await toolReadFile(args, ctx);
      case 'view_image': return await toolViewImage(args, ctx);
      case 'view_pdf': return await toolViewPdf(args, ctx);
      default: return fail(`未知工具：${toolName}`);
    }
  } catch (error) {
    return fail(`执行时出错（${String(error?.name ?? 'Error')}）`);
  }
}

// 只接受整条模型回复中的完整调用块。正文、代码示例和半截调用不能触发读文件。
const dsmlMarker = /(?:<|&lt;)\s*\/?\s*[^\w<>\n]{0,16}DSML\b|[|｜︱∣│]\s*DSML\s*[|｜︱∣│]|<\s*\/?\s*(?:think|reasoning)\s*>/i;
function parseDsml(text, round) {
  if (text.length > 65536) return [];
  let rest = text.trim().replace(/<\s*(\/?)\s*[|｜]\s*DSML\s*[|｜]\s*/gi, '<$1');
  const take = re => {
    const match = re.exec(rest);
    if (match) rest = rest.slice(match[0].length).trimStart();
    return match;
  };
  const root = take(/^<(function_calls|tool_calls|calls)\s*>/);
  if (!root) return [];
  const calls = [];
  while (rest.startsWith('<invoke')) {
    const name = take(/^<invoke\s+name="([a-z_]+)"\s*>/)?.[1];
    const schema = ASSISTANT_TOOL_DEFS.find(d => d.function.name === name)?.function.parameters;
    if (!schema || calls.length >= ASSISTANT_MAX_TOTAL_TOOL_CALLS) return [];
    const args = Object.create(null);
    while (rest.startsWith('<parameter')) {
      const p = take(/^<parameter\s+name="(\w+)"(?:\s+string="(true|false)")?\s*>([^<]*)<\/parameter\s*>/);
      if (!p || !Object.hasOwn(schema.properties,p[1]) || Object.hasOwn(args,p[1])) return [];
      const [,key,flag,raw] = p;
      const spec = schema.properties[key];
      if (spec.type === 'integer') {
        const n = Number(raw);
        if (!/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(n) || n < spec.minimum || n > spec.maximum) return [];
        args[key] = n;
      } else {
        if (flag === 'false' || (spec.enum && !spec.enum.includes(raw))) return [];
        args[key] = raw;
      }
    }
    if (!take(/^<\/invoke\s*>/) || schema.required?.some(k => !Object.hasOwn(args,k) || !String(args[k]).trim())) return [];
    calls.push({id:'dsml_'+round+'_'+calls.length, name, arguments:JSON.stringify(args)});
  }
  return rest === '</'+root[1]+'>' ? calls : [];
}

function normalizeToolCalls(rawCalls) {
  if (!Array.isArray(rawCalls)) return [];
  const out = [];
  for (const item of rawCalls) {
    if (item === null || typeof item !== 'object') continue;
    const fn = item.function !== null && typeof item.function === 'object' ? item.function : item;
    const name = typeof fn.name === 'string' ? fn.name.trim() : '';
    let args = '{}';
    if (typeof fn.arguments === 'string' && fn.arguments.trim() !== '') args = fn.arguments;
    else if (fn.arguments !== undefined && fn.arguments !== null) {
      try { args = JSON.stringify(fn.arguments); } catch { args = '{}'; }
    }
    const id = typeof item.id === 'string' && item.id.trim() !== '' ? item.id.trim() : `call_${out.length + 1}`;
    out.push({ id, name, arguments: args });
  }
  return out;
}

// 由宿主预先检索，模型未发起工具调用时也能看到资料。
const failedReply = /^本次查阅未能完成，助手没有返回有效答复/;
function questionText(m) {
  return Array.isArray(m.content) ? m.content.map(p=>p.text || '').join(' ') : String(m.content || '');
}
function effectiveQuestion(messages) {
  const turns = messages.filter(m=>m.role==='user').map(questionText);
  return turns.reverse().find(t=>t.trim() && !/^(?:请)?(?:继续|重试|再试一次|接着说|接着查)[。！!？?]*$/.test(t.trim())) || '';
}

// kp: 的锚点按渲染文本计数。先用选文和两侧文字定位，再按原文标题取完整段落。
function anchoredSection(body, note, quote) {
  if (!body || !quote) return '';
  const anchor = note.anchor || {};
  const flat = s => String(s || '').replace(/[\s*_$#\x60]/g,'');
  const needle = flat(quote);
  if (!needle) return '';
  const offsets = [];
  let clean = '';
  for (let i=0;i<body.length;i++) {
    if (!flat(body[i])) continue;
    clean += body[i];
    offsets.push(i);
  }
  const prefix = flat(anchor.prefix).slice(-8), suffix = flat(anchor.suffix).slice(0,8);
  let at = -1, best = -Infinity;
  for (let pos=clean.indexOf(needle);pos>=0;pos=clean.indexOf(needle,pos+needle.length)) {
    const score = Number(prefix && clean.slice(Math.max(0,pos-prefix.length),pos)===prefix || false)
      + Number(suffix && clean.startsWith(suffix,pos+needle.length) || false)
      - Math.min(0.9,Math.abs(pos-(anchor.start||0))/Math.max(clean.length,1));
    if (score>best) {at=offsets[pos];best=score;}
  }
  if (at<0) return '';
  const headings = [...body.matchAll(/^#{1,2}\s+.+$/gm)];
  const next = headings.findIndex(h=>h.index>at);
  const current = (next<0?headings.length:next)-1;
  const begin = headings[current]?.index ?? 0;
  let end = headings[current+1]?.index ?? body.length;
  if (/例题|验算|例子|算例|计算示例/.test(headings[current+1]?.[0]||'')) end=headings[current+2]?.index ?? body.length;
  const start = Math.max(0,begin-350,at-3000);
  return body.slice(start,Math.min(end,start+9000)).trim();
}

async function noteEvidence(q, subject, ctx, context) {
  const [annotations,net,courses] = await Promise.all(['annotations','knowledgeNetwork','courses'].map(k=>readDoc(ctx,k)));
  const nodes = new Map((net?.nodes || []).map(n=>[n.id,n]));
  const names = courseNameMap(courses);
  const hits = [];
  for (const note of annotations?.notes || []) {
    if (typeof note.content !== 'string' || !note.content.trim()) continue;
    if (note.type === 'highlight' && note.markKind !== 'question') continue;
    const file = String(note.file || '');
    if (!file.startsWith('kp:') && !ASSISTANT_TOOL_SUBJECT_DIRS.some(d=>file.startsWith(d+'/'))) continue;
    if (file.split('/').some(privatePart)) continue;
    const node = nodes.get(file.replace(/^kp:/,''));
    const course = names.get(node?.courseId) || '';
    const aliases = courses?.courses?.find(c=>c.id===node?.courseId)?.aliases || [];
    const folder = ASSISTANT_TOOL_SUBJECT_DIRS.find(d=>aliases.includes(d) || d===course || file.startsWith(d+'/'));
    const quote = String(note.anchor?.quote || note.quote || '').trim();
    const topic = node?.name || quote.slice(0,40);
    const explicit = Boolean((topic.length>=2 && q.includes(topic)) || (node && q.includes(node.id)) || (quote.length>=2 && q.includes(quote)));
    if (subject && folder!==subject && !course.includes(subject) && !explicit) continue;
    if (!explicit && note.markKind !== 'question' && !/[?？]|考不考|掌握|为什么|怎么|什么/.test(note.content)) continue;
    hits.push({explicit,topic,quote,note,folder,node});
  }
  hits.sort((a,b)=>String(a.note.createdAt||'').localeCompare(String(b.note.createdAt||'')));
  const order = q.match(/第\s*([一二两三四五六七八九十]|\d+)\s*(?:个|条|处)?\s*(?:批注|标记|问题|高亮)/)?.[1];
  const index = order ? (Number(order) || '零一二三四五六七八九十'.indexOf(order.replace('两','二'))) : 0;
  const active = context.materialPath || (context.nodeId ? 'kp:'+context.nodeId : '');
  const currentOnly = /当前|这条|这个|这里|本讲|当页|本页|这页|这一讲|这段|这个推导/.test(q);
  let candidates = hits;
  if (currentOnly && active) candidates=hits.filter(h=>h.note.file===active);
  else if (!index && hits.some(h=>h.explicit)) candidates=hits.filter(h=>h.explicit);
  else if (!index && active && !/所有|全部|我的问题|我的提问|各个|每个|逐一|逐条|几个|两条|两个/.test(q)) candidates=hits.filter(h=>h.note.file===active);
  else if (!index && !subject && context.courseId) candidates=hits.filter(h=>h.node?.courseId===context.courseId || h.note.file===active);
  if (/上两个知识点|前两个知识点|最近两个知识点/.test(q)) {
    const files = new Set([...new Set(candidates.map(h=>h.note.file).reverse())].slice(0,2));
    candidates=candidates.filter(h=>files.has(h.note.file));
  }
  const picked = index ? candidates.slice(index-1,index) : /最新|最后一条/.test(q) ? candidates.slice(-1) : candidates.slice(-3);
  if (/能.*看[见到]|看得[见到]|能.*读[取到]|可见吗/.test(q) && !/解答|回答|解释|分析/.test(q)) {
    if (!picked.length) return '批注定位失败：当前范围没有找到问题批注。';
    return '本地批注清单：'+picked.map(h=>'第'+(index || hits.indexOf(h)+1)+'条 **'+h.topic+'**\n\n选文「'+h.quote.slice(0,90)+'」\n\n'+h.note.content.slice(0,300)).join('\n\n');
  }
  if (!picked.length) return (index || (active && currentOnly)) ? '批注定位失败：未找到符合条件的问题批注，请核对当前页或批注序号。' : '';
  const parts = ['原问题：'+q.slice(-600)];
  for (const hit of picked) {
    const {topic,quote,note,folder,node} = hit;
    const number = index || hits.indexOf(hit)+1;
    parts.push('批注问题：第'+number+'条 '+topic+' '+note.content.slice(0,300)+'\n选文：'+quote.slice(0,260));
    let body = '';
    if (node) {
      const analysis = await readDoc(ctx,'knowledgeAnalysis');
      const course = analysis?.courses?.find(c=>c.courseId===node.courseId);
      body = course?.points?.find(p=>p.id===node.id)?.explain || '';
    } else if (!note.file.startsWith('kp:')) {
      const pathInfo = await resolveAllowedPath(ctx,note.file);
      if (pathInfo.ok && TEXT_EXTS.has(path.extname(pathInfo.abs).toLowerCase())) {
        const read = await readAllowedText(ctx,pathInfo.abs);
        if (read.ok) body = read.text;
      }
    }
    const section = anchoredSection(body,note,quote);
    if (section) parts.push('批注所在原文（'+topic+'）：\n'+section);
    const short = quote.split(/怎么|如何|为什么|[：，。？\n]/)[0].trim();
    const term = short.length>=2 && short.length<=20 ? short : topic;
    if (!term) continue;
    const dir = folder || subject;
    if (!dir) continue;
    const lookup = path => toolSearchFiles({query:term,path,maxResults:4},ctx);
    const transcript = await lookup(dir+'/讲义/按讲/_逐字稿');
    if (transcript.ok) parts.push('课堂逐字稿检索：'+transcript.text.slice(0,1100));
    if (section) continue;
    let result = await lookup(dir+'/讲义/知识点');
    if (!result.text.includes('[内容]')) result = await lookup(dir+'/讲义');
    if (!result.text.includes('[内容]')) result = await lookup(dir);
    parts.push(result.text.slice(0,1300));
  }
  return parts.join('\n');
}

export async function localStudyEvidence(messages, ctx, context = {}) {
  let q = effectiveQuestion(messages);
  const ordinal = q.trim().match(/^(?:那|还有|请回答|讲讲)?第\s*([一二两三四五六七八九十]|\d+)\s*(?:条|个|处)(?:呢|怎么说|怎么答|继续|讲一下)?[？?！!。]*$/);
  if (ordinal) {
    const prior = messages.filter(m=>m.role==='user').map(questionText).reverse().find(t=>!/^继续[？?！!。]*$/.test(t) && t!==q);
    if (/批注|标记|高亮|我的问题|我的提问/.test(prior||'')) q='请回答第'+ordinal[1]+'条批注';
  }
  const subject = [...ASSISTANT_TOOL_SUBJECT_DIRS].sort((a,b) => b.length-a.length).find(s => q.includes(s));
  const followUp = /这里|这段|这条|这个推导|这些公式/.test(q) && messages.some(m=>m.role==='user' && /批注|我的问题|标记|高亮/.test(questionText(m)));
  if (followUp || /批注|标记|我的问题|我提的问|我的提问|高亮|第[一二两三四五六七八九十\d]+[个条]?问题/.test(q)) {
    const notes = await noteEvidence(q,subject,ctx,context || {});
    if (notes) return notes;
  }
  const file = q.match(/[^\s"'“”《》？?，,。！：`]+\.(?:md|txt|pdf|docx?|pptx?|json|html|cpp|py)\b/i)?.[0];
  if (!file && !/本地|文件|工作区|课件|教材|讲义|作业|资料|学习台|笔记|第.{1,4}[章讲节]|[Pp][Pp][Tt]/.test(q)) return '';
  if (!file && !subject && /能否|能不能|可以|权限|访问/.test(q)) {
    return '可只读检索的目录：'+allowedRoots(ctx).map(root=>root.label).join('、')+'。尚未指定具体文件。';
  }
  const name = file?.split(/[\\/]/).pop().replace(/^.*(?:打开|查看|读取|读一下|查一下|看看|文件)/,'');
  const keyword = q.match(/[《“`]([^》”`]+)[》”`]/)?.[1] || q.match(/第[一二三四五六七八九十\d]+(?:章|讲|次|节)/)?.[0];
  const query = name || keyword || q.match(/课件|教材|讲义|作业|笔记/)?.[0] || subject || q.replace(/请|帮我|查一下|看看|本地|工作区|文件|里的|查找|[，。？? ]/g,'').slice(0,40);
  if (!query) return '未能提取检索词，请询问课程或文件名。';
  const scope = subject ? { path:subject } : {};
  const normalized = file?.replaceAll('\\','/');
  const start = normalized?.indexOf((subject || ASSISTANT_TOOL_DATA_LABEL) + '/');
  if (start >= 0) {
    const target = normalized.slice(start);
    const read = /\.pdf$/i.test(target) ? await toolReadMaterial({path:target},ctx) : await toolReadFile({path:target},ctx);
    return target+'\n'+read.text.slice(0,5000);
  }
  const search = await toolSearchFiles({ ...scope, query, maxResults:6 }, ctx);
  const evidence = [search.text.slice(0,1500)];
  const match = search.text.match(/\[文件名\] ([^\n]+)/)?.[1]?.trim();
  if (match && (name || keyword)) {
    const read = /\.pdf$/i.test(match) ? await toolReadMaterial({path:match},ctx) : await toolReadFile({path:match},ctx);
    evidence.push(read.text.slice(0,4000));
  } else if (!name) {
    const index = await toolSearchStudyData({query:subject && keyword ? subject+' '+keyword : query,limit:4},ctx);
    evidence.push(index.text.slice(0,2000));
  }
  return evidence.join('\n');
}

/**
 * 走「带工具的问答循环」：
 *   chat(带 tools) → 模型要工具 → 宿主执行 → 回 role:'tool' → chat(再带 tools) → … → 模型给最终文本。
 *
 * 返回 `{ok:true, content, toolCallsUsed}` 或 `{ok:false, error:'assistant-unavailable', detail}`；
 * chat 抛错不往外抛，与原来 `handleAssistantReply` 的 502 口径一致。
 * 降级：带 tools 的调用若被网关 4xx 拒（或模型回空内容），自动**去掉 tools 再试一次**，
 * 保证不支持 function calling 的模型/网关仍能普通答疑。
 */
export async function runAssistantWithTools({
  chat,
  messages,
  maxTokens,
  model,
  ctx,
  maxRounds = ASSISTANT_MAX_TOOL_ROUNDS,
  allowExpansion = true,
  maxToolCalls = ASSISTANT_MAX_TOTAL_TOOL_CALLS,
  log = null,
} = {}) {
  const unavailableDetail = '通道没通（超时 / 限流 / 网络），这次没有回复。';
  let history = Array.isArray(messages) ? messages.filter(m =>
    m?.role !== 'assistant' || (!dsmlMarker.test(String(m.content ?? '')) && !failedReply.test(m.content))) : [];
  let toolCallsUsed = 0;
  const used = [];

  const callChat = async (input) => {
    try {
      return { ok: true, answer: await chat(input) };
    } catch (error) {
      log?.warn?.(`[study-assistant] /assistant/reply 调用失败：${String(error?.name ?? 'Error')}`);
      return { ok: false, error: 'assistant-unavailable', detail: unavailableDetail };
    }
  };

  let forceAnswer = false;
  let expanded = false;
  let retriedFormat = false;
  let plainMode = false;
  for (let round = 0; round <= maxRounds; round += 1) {
    const allowTools = !forceAnswer && round < maxRounds && toolCallsUsed < maxToolCalls;
    const input = { messages: history, maxTokens, temperature: 0.3, model };
    if (allowTools && !plainMode) input.tools = ASSISTANT_TOOL_DEFS;
    let called = await callChat(input);
    if (!called.ok) return called;
    let answer = called.answer;
    if (answer === null || answer === undefined) {
      return { ok: false, error: 'assistant-unavailable', detail: unavailableDetail };
    }
    if (answer.ok === false && input.tools && (answer.error === 'assistant-rejected' || answer.error === 'assistant-bad-output')) {
      // 网关/模型不认 tools 或回空：去掉 tools 再问一次（普通答疑的兜底）
      log?.warn?.(`[study-assistant] 带工具调用失败（${String(answer.error ?? 'error')}），降级为无工具重试`);
      plainMode = true;
      const plain = { messages: history, maxTokens, temperature: 0.3, model };
      called = await callChat(plain);
      if (!called.ok) return called;
      answer = called.answer;
      if (answer === null || answer === undefined) return { ok: false, error: 'assistant-unavailable', detail: unavailableDetail };
    }
    if (answer.ok === false) {
      const detail = typeof answer.detail === 'string' && answer.detail !== '' ? answer.detail : unavailableDetail;
      return { ok: false, error: 'assistant-unavailable', detail };
    }

    // 仅重发本轮，复用已取得的工具结果。半截正文或参数均不进入下一轮历史。
    if (answer.finishReason === 'length' && allowExpansion && !expanded && maxTokens < 8192) {
      expanded = true;
      const retry = await callChat({...input, ...(plainMode ? {tools:undefined} : {}), maxTokens:8192});
      if (retry.ok && retry.answer && retry.answer.ok !== false && (retry.answer.content || retry.answer.toolCalls?.length || retry.answer.tool_calls?.length)) {
        answer = retry.answer;
      }
    }
    if (allowExpansion && maxTokens > 8192 && answer.finishReason === 'length' &&
        !answer.toolCalls?.length && !answer.tool_calls?.length && answer.content && !dsmlMarker.test(answer.content)) {
      let joined = answer.content;
      // 只续写正文，禁用工具，避免重复调用；最多两轮以限制延迟和费用。
      for (let part=0; part<2 && joined.length<262144; part++) {
        const next = await callChat({model,temperature:0.3,maxTokens,messages:[
          ...history,{role:'assistant',content:joined},
          {role:'user',content:'上条回答因长度限制中断。只从断点续写剩余内容，不重复上文，不要调用工具。'}
        ]});
        const extra = next.answer?.content;
        if (!next.ok || next.answer?.ok===false || !extra || dsmlMarker.test(extra) || next.answer.toolCalls?.length || next.answer.tool_calls?.length) break;
        let overlap=Math.min(joined.length,extra.length,1024);
        while (overlap>=6 && !joined.endsWith(extra.slice(0,overlap))) overlap--;
        const addition=extra.slice(overlap>=6?overlap:0);
        if (!addition || joined.length+addition.length>262144) break;
        joined+=addition;
        answer={...next.answer,content:joined};
        if (answer.finishReason!=='length') break;
      }
    }
    if (answer.finishReason === 'length') {
      const partial = typeof answer.content === 'string' && !dsmlMarker.test(answer.content) ? answer.content.trim() : '';
      return {ok:true, content:(partial ? partial+'\n\n' : '')+'【回复达到输出上限，未完整生成】',toolCallsUsed:used};
    }
    let toolCalls = normalizeToolCalls(answer.toolCalls ?? answer.tool_calls);
    const content = typeof answer.content === 'string' ? answer.content : '';
    const dsml = dsmlMarker.test(content);
    if (dsml && allowTools && !toolCalls.length && !plainMode && answer.finishReason !== 'length') {
      toolCalls = parseDsml(content, round);
    }
    if ((dsml && !toolCalls.length) || (!allowTools && (dsml || toolCalls.length))) {
      if (allowTools && !plainMode && !retriedFormat && round + 1 < maxRounds) {
        retriedFormat = true;
        history = history.concat({role:'user',content:'请继续回答原问题。需要查资料时只通过结构化 tool_calls 调用已提供的工具，限定目录用 path。不要在正文写思考过程和工具标签。'});
        continue;
      }
      if (allowTools) {
        forceAnswer = true;
        history = history.concat({role:'user',content:'请只根据已有资料用中文直接回答，不要输出工具调用或 DSML。未读到的内容请明确说明。'});
        continue;
      }
      return {ok:true, unfinished:true, content:'本次查阅未能完成，助手没有返回有效答复。请重试或缩小查阅范围。', toolCallsUsed:used};
    }
    if (toolCalls.length === 0 || !allowTools) {
      return { ok: true, content: typeof answer.content === 'string' ? answer.content : '', toolCallsUsed: used };
    }

    history = history.concat([{
      role: 'assistant',
      content: !dsml && content !== '' ? content : null,
      tool_calls: toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.arguments },
      })),
    }]);

    const images = [];
    for (const call of toolCalls) {
      if (toolCallsUsed >= maxToolCalls) {
        history.push({ role: 'tool', tool_call_id: call.id, content: '工具调用已达本次上限，未执行。' });
        continue;
      }
      toolCallsUsed += 1;
      used.push(call.name);
      let result;
      if (call.name === '') result = { ok: false, text: '工具调用失败：缺少工具名' };
      else result = await executeAssistantTool(call.name, call.arguments, ctx);
      const text = typeof result?.text === 'string' && result.text !== '' ? result.text : '（工具没有返回内容）';
      history.push({ role: 'tool', tool_call_id: call.id, content: text });
      if (Array.isArray(result?.images)) {
        for (const image of result.images) {
          if (image !== null && typeof image === 'object' && typeof image.dataUrl === 'string') {
            images.push({ dataUrl: image.dataUrl, caption: typeof image.caption === 'string' && image.caption !== '' ? image.caption : `${call.name} 返回的图片` });
          }
        }
      }
    }
    if (images.length > 0) {
      history.push({
        role: 'user',
        content: [
          { type: 'text', text: `以下是工具读取到的图片（只读资料，供你回答参考）：\n${images.map((image) => `- ${image.caption}`).join('\n')}` },
          ...images.map((image) => ({ type: 'image_url', image_url: { url: image.dataUrl } })),
        ],
      });
    }
  }

  return { ok: false, error: 'assistant-unavailable', detail: '工具调用轮次过多，未得到最终回答。' };
}
