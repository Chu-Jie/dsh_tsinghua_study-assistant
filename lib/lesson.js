/**
 * 「上课」：按知识点生成一节课（2026-12-02 C 路线第一版）。
 *
 * 边界（与任务卡 ⑥.1 对齐）：
 *   - 本模块只做**纯逻辑 + 缓存读写**：组装 prompt、调调用方注入的 `chat`、校验结构；
 *     路由与读盘（资料分析 / 知识点网络）在 `lib/api.js`；
 *   - 缓存落 `学习台/授课缓存/<nodeId>.json`（新目录，**不进 DOC_KEYS**，不进备份包）；
 *   - 零依赖：HTTP 由调用方的 chat 负责，这里只用 node:fs / node:path。
 *
 * 课的 JSON schema 第一版就定死（前端照它渲染）：
 *   {version, nodeId, title, goals[], screens[{title, body, visual, check}], summary, generatedAt, model, fingerprint}
 * 其中 screens 6~10 屏、每屏必须有 check，check.answer 是 **0 基下标**。
 */

import fs from 'node:fs/promises';
import path from 'node:path';

/** 缓存目录名（相对 `学习台/`）。刻意独立：缓存坏了可重建，不该拖累备份。 */
export const LESSON_DIR_NAME = '授课缓存';
/** 一节课最少 / 最多多少屏（任务卡 ⑥.1 硬性要求）。 */
export const LESSON_MIN_SCREENS = 6;
export const LESSON_MAX_SCREENS = 10;
/** 默认模型：沿用学习助手那条通道（group/wb，会自动降级）。 */
export const LESSON_MODEL_DEFAULT = 'group/wb';
/** 输出上限：6~10 屏中文讲稿 + 小题，6000 tokens 足够，超了就是模型跑偏。 */
export const LESSON_MAX_TOKENS = 6000;
/** 生成温度：要稳定结构，又不能太死板。 */
export const LESSON_TEMPERATURE = 0.35;
/** 知识点 id 形态（与 core.js 的 isValidId 同口径；这里不 import，避免模块环）。 */
const LESSON_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** 可视化类型白名单。 */
const VISUAL_KINDS = ['formula', 'table', 'list', 'none'];

/**
 * 课作者 system prompt。
 *
 * 教学法参考 `dsh-vibe-learning` v0.5.1（MIT）的 course-authoring 规范：
 * 「幻灯片式逐页讲学 + 每页必须可视化 + 页间连贯叙事 + 页内即时小题」。
 * 这里按学习台的口径重写：中文、面向大二学生、只输出 JSON、公式只认 `$…$`。
 */
const LESSON_SYSTEM_PROMPT = [
  '你是一位给大二学生一对一上课的老师。你要把一个知识点拆成一节 8~12 分钟的短课。',
  '只输出一个 JSON 对象，不要 Markdown 代码围栏，不要解释，不要寒暄。',
  '',
  '硬性结构（必须逐条满足，缺一条整份作废）：',
  '1. screens 必须是 6~10 屏。少于 6 屏讲不透，多于 10 屏一节课上不完。',
  '2. 每屏 body 是 120~220 字的中文讲稿，用 Markdown 子集（标题/列表/表格/加粗/公式），不要空话。',
  '3. 每屏必须有 visual，kind ∈ formula|table|list|none。',
  '   - formula：content 只放公式，必须用 $…$（行内）或 $$…$$（独占一行）；不要用 \\( \\) 或 \\[ \\]。',
  '   - table：content 用 Markdown 表格（含表头与分隔行）。',
  '   - list：content 用「- 」列表。',
  '   - none：只有确实没有可视化可做时才用，且 content 为空串。',
  '4. 每屏必须有 check（一道答案确定的单选题）：question、options（3 个短选项）、answer（**0 基下标**，0 表示第一个选项）、explain（≤80 字，说明为什么）。',
  '5. 题目只能考本屏已经讲过的内容；题干和选项都不能提前泄露答案，也不能把正确答案写得明显更长/更完整。',
  '6. summary.takeaways 给 2~4 条「上完应该记住」的话；summary.nextNodes 给 0~3 个后续知识点 id（没有就给空数组）。',
  '',
  '叙事要求：',
  '- 第 1 屏先回答「为什么学这个、它解决什么问题」，不要一上来甩定义；',
  '- 第 2 屏起层层递进，每屏开头用一句话承接上一屏；不要重复上一屏原话；',
  '- 最后一屏收束成一张「判断/解题流程」，让人能照着做；',
  '- 公式第一次出现时，紧跟一句人话解释每个符号在算什么；',
  '- 只使用下面材料里的事实与公式。材料没写的推导不要编；拿不准就讲保守结论并标明「这里只记结论」。',
  '',
  '只输出如下形状的 JSON（字段名逐字一致，不要多字段、不要少字段）：',
  '{"version":1,"nodeId":"<给定 id>","title":"这节课的标题","goals":["上完这一节你应该能……"],',
  '"screens":[{"title":"第 1 屏｜为什么……","body":"……","visual":{"kind":"formula","content":"$…$"},',
  '"check":{"question":"……","options":["……","……","……"],"answer":0,"explain":"……"}}],',
  '"summary":{"takeaways":["……"],"nextNodes":["k_……"]}}',
].join('\n');

/** 安全取字符串（非字符串一律当空串，避免 undefined 漏进 JSON）。 */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** 截断但保留原意：只挡异常长的字段，不做「把一句话切半」的裁剪。 */
function clipText(value, max) {
  const text = textOf(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * 把 `\(…\)` / `\[…\]` 统一成学习台客户端认的 `$…$` / `$$…$$`。
 * 客户端只认 `$`，别的写法会原样露出反斜杠（任务卡 ⑥.1 特别点名）。
 */
export function normalizeTexDelimiters(input) {
  return String(input ?? '')
    .replace(/\\\[([\s\S]*?)\\\]/g, (_, body) => `$$${String(body).trim()}$$`)
    .replace(/\\\(([\s\S]*?)\\\)/g, (_, body) => `$${String(body).trim()}$`);
}

/** 这段文字里有没有真正的 `$…$` / `$$…$$`（不能只有一个孤零零的 `$`）。 */
function hasDollarMath(input) {
  const text = String(input ?? '');
  return /\$\$[\s\S]*?\$\$/.test(text) || /\$[^$\n]+?\$/.test(text);
}

/** 缓存键：知识点被重写过（generatedAt 变）或详解长度变了，旧课自动失效。 */
export function lessonFingerprint(point) {
  const generatedAt = textOf(point?.generatedAt);
  const explain = typeof point?.explain === 'string' ? point.explain : '';
  return `${generatedAt}|${explain.length}`;
}

/** 可视化归一：容忍模型把 visual 直接写成字符串（按内容猜类型）。 */
function normalizeVisual(raw) {
  let kind = '';
  let content = '';
  if (typeof raw === 'string') {
    content = raw.trim();
    if (hasDollarMath(content)) kind = 'formula';
    else if (/^\s*\|/m.test(content)) kind = 'table';
    else if (/^\s*[-*]\s+/m.test(content)) kind = 'list';
    else kind = content === '' ? 'none' : 'list';
  } else if (raw !== null && typeof raw === 'object') {
    kind = textOf(raw.kind);
    content = textOf(raw.content ?? raw.value ?? raw.text ?? raw.md);
  }
  if (kind === '' || !VISUAL_KINDS.includes(kind)) {
    // 模型没写 kind 时按内容兜底；仍判不出就 none（宁缺毋滥）
    if (hasDollarMath(content)) kind = 'formula';
    else if (/^\s*\|/m.test(content)) kind = 'table';
    else if (content !== '') kind = 'list';
    else kind = 'none';
  }
  if (kind === 'none') content = '';
  if (kind !== 'none' && content === '') {
    return { ok: false, detail: `visual.${kind} 没有任何内容` };
  }
  if (kind === 'formula') {
    content = normalizeTexDelimiters(content).trim();
    // 不能只看「有一对 $」：`$$$$` 这种空公式也算有美元符号，但讲不了任何东西
    if (!hasDollarMath(content) || content.replace(/\$/g, '').trim() === '') {
      return { ok: false, detail: 'visual.formula 的公式没有用 $…$ / $$…$$ 包起来（或公式体是空的）' };
    }
  }
  return { ok: true, visual: { kind, content: clipText(content, 1600) } };
}

/** 单选题归一：options 支持字符串数组，也容忍 [{text}]；answer 只认 0 基整数。 */
function normalizeCheck(raw) {
  if (raw === null || typeof raw !== 'object') return { ok: false, detail: 'check 不是对象' };
  const question = clipText(raw.question, 300);
  if (question === '') return { ok: false, detail: 'check.question 为空' };
  const options = (Array.isArray(raw.options) ? raw.options : [])
    .map((item) => {
      if (typeof item === 'string') return item.trim();
      if (item !== null && typeof item === 'object') return textOf(item.text ?? item.label ?? item.content);
      return '';
    })
    .filter((item) => item !== '')
    .slice(0, 6)
    .map((item) => clipText(item, 200));
  if (options.length < 2) return { ok: false, detail: 'check.options 少于 2 个' };
  if (!Number.isInteger(raw.answer)) return { ok: false, detail: 'check.answer 不是整数（必须 0 基下标）' };
  if (raw.answer < 0 || raw.answer >= options.length) {
    return { ok: false, detail: `check.answer=${raw.answer} 越界（应在 0~${options.length - 1}）` };
  }
  const explain = clipText(raw.explain ?? raw.reason, 400);
  if (explain === '') return { ok: false, detail: 'check.explain 为空' };
  return { ok: true, check: { question, options, answer: raw.answer, explain } };
}

/**
 * 校验并裁剪成固定 schema。
 *
 * 返回 `{ok:true, lesson}` 或 `{ok:false, detail}`。`detail` 是给人看的一句话，
 * 上层（buildLesson）用它拼「重试提示」，测试也直接断言它。
 */
export function normalizeLesson(raw, meta = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, detail: '输出不是 JSON 对象' };
  }
  const nodeId = textOf(meta.nodeId ?? raw.nodeId);
  if (!LESSON_ID_RE.test(nodeId)) return { ok: false, detail: `nodeId 不合法：${nodeId || '（空）'}` };

  const title = clipText(raw.title, 80);
  if (title === '') return { ok: false, detail: 'title 为空' };

  const screensRaw = Array.isArray(raw.screens) ? raw.screens : [];
  if (screensRaw.length < LESSON_MIN_SCREENS || screensRaw.length > LESSON_MAX_SCREENS) {
    return { ok: false, detail: `screens 是 ${screensRaw.length} 屏（要求 ${LESSON_MIN_SCREENS}~${LESSON_MAX_SCREENS} 屏）` };
  }

  const screens = [];
  for (let index = 0; index < screensRaw.length; index += 1) {
    const item = screensRaw[index];
    if (item === null || typeof item !== 'object') return { ok: false, detail: `第 ${index + 1} 屏不是对象` };
    const screenTitle = clipText(item.title, 80) || `第 ${index + 1} 屏`;
    const body = clipText(item.body, 1200);
    if (body === '') return { ok: false, detail: `第 ${index + 1} 屏 body 为空` };
    const visual = normalizeVisual(item.visual);
    if (!visual.ok) return { ok: false, detail: `第 ${index + 1} 屏：${visual.detail}` };
    const check = normalizeCheck(item.check);
    if (!check.ok) return { ok: false, detail: `第 ${index + 1} 屏：${check.detail}` };
    screens.push({ title: screenTitle, body, visual: visual.visual, check: check.check });
  }

  const goals = (Array.isArray(raw.goals) ? raw.goals : [])
    .map((item) => clipText(item, 120))
    .filter((item) => item !== '')
    .slice(0, 6);

  const summaryRaw = raw.summary !== null && typeof raw.summary === 'object' ? raw.summary : {};
  const takeaways = (Array.isArray(summaryRaw.takeaways) ? summaryRaw.takeaways : [])
    .map((item) => clipText(item, 160))
    .filter((item) => item !== '')
    .slice(0, 6);
  const nextNodes = (Array.isArray(summaryRaw.nextNodes) ? summaryRaw.nextNodes : [])
    .map((item) => textOf(item))
    .filter((item) => LESSON_ID_RE.test(item))
    .slice(0, 4);

  return {
    ok: true,
    lesson: {
      version: 1,
      nodeId,
      title,
      goals,
      screens,
      summary: { takeaways, nextNodes },
      generatedAt: textOf(meta.generatedAt) || new Date().toISOString(),
      model: textOf(meta.model) || LESSON_MODEL_DEFAULT,
      fingerprint: textOf(meta.fingerprint),
    },
  };
}

/**
 * 从模型输出里抠一个 JSON 对象。
 *
 * 模型常干两件事：套 ```json 围栏；在 JSON 前后加一句「好的，这是结果」。
 * 这里先剥围栏，再从第一个 `{` 起做括号配平（字符串内的括号不算）。
 */
export function extractLessonJson(raw) {
  const text = String(raw ?? '');
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = fenced !== null ? fenced[1] : text;
  const start = body.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < body.length; index += 1) {
    const ch = body[index];
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(body.slice(start, index + 1));
          return parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.screens) ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** 给模型看的材料：详解全文为主，公式/易错/例题/比方作补充。 */
function buildLessonMaterial(point, node, course, extraText) {
  const lines = [];
  lines.push(`# 这节课的知识点`);
  lines.push(`课程：${textOf(course?.name) || textOf(node?.courseId) || '（未标注）'}`);
  lines.push(`章节：${textOf(node?.chapter) || '（未分章）'}${textOf(node?.section) ? ` · ${textOf(node.section)}` : ''}`);
  lines.push(`标题：${textOf(point?.title) || textOf(node?.name) || '（未命名）'}`);
  lines.push(`id：${textOf(point?.id) || textOf(node?.id)}`);
  if (Array.isArray(point?.keywords) && point.keywords.length > 0) {
    lines.push(`关键词：${point.keywords.filter((item) => typeof item === 'string').slice(0, 12).join('、')}`);
  }
  lines.push('');
  lines.push('# 详解正文（主材料）');
  lines.push(textOf(point?.explain) || '（这份知识点没有详解正文，只能按标题与公式保守讲）');
  const analogy = textOf(point?.analogy);
  if (analogy !== '') {
    lines.push('');
    lines.push('# 打比方');
    lines.push(analogy);
  }
  const formulas = Array.isArray(point?.formulas) ? point.formulas : [];
  if (formulas.length > 0) {
    lines.push('');
    lines.push('# 公式（tex 与 plain 成对给出）');
    for (const formula of formulas.slice(0, 8)) {
      const tex = textOf(formula?.tex);
      const plain = textOf(formula?.plain);
      if (tex !== '') lines.push(`- ${tex}${plain !== '' ? `：${plain}` : ''}`);
    }
  }
  const pitfalls = (Array.isArray(point?.pitfalls) ? point.pitfalls : []).filter((item) => typeof item === 'string' && item.trim() !== '');
  if (pitfalls.length > 0) {
    lines.push('');
    lines.push('# 常见易错（讲课时要提前打预防针）');
    for (const item of pitfalls.slice(0, 8)) lines.push(`- ${item.trim()}`);
  }
  const examples = Array.isArray(point?.examples) ? point.examples : [];
  if (examples.length > 0) {
    lines.push('');
    lines.push('# 例题（可拆成屏内小例，不要整段照抄）');
    for (const example of examples.slice(0, 3)) {
      const prompt = textOf(example?.prompt);
      const answer = textOf(example?.answer);
      if (prompt !== '') lines.push(`- 题：${prompt}${answer !== '' ? `（答案：${answer}）` : ''}`);
    }
  }
  const extra = textOf(extraText);
  if (extra !== '') {
    lines.push('');
    lines.push('# 讲义补充（只作补充，与详解冲突时以详解为准）');
    lines.push(extra.slice(0, 4000));
  }
  return lines.join('\n');
}

/**
 * 组装 prompt → 调模型 → 校验 → 不过重试一次。
 *
 * `chat` 由调用方注入（生产是 callMagpie，测试是假桩），签名与 `/assistant/reply` 一致：
 * `({messages, temperature, maxTokens}) => Promise<{ok?, content?}>`。
 *
 * 返回：
 *   `{ok:true, lesson, attempts}`；
 *   `{ok:false, error:'lesson-unavailable'|'lesson-invalid'|'lesson-no-chat'|'lesson-bad-point', detail}`
 */
export async function buildLesson({ point, node, course, extraText, chat, nowIso } = {}) {
  if (point === null || point === undefined || typeof point !== 'object') {
    return { ok: false, error: 'lesson-bad-point', detail: '没有可用的知识点详解' };
  }
  if (typeof chat !== 'function') {
    return { ok: false, error: 'lesson-no-chat', detail: '没有注入模型通道' };
  }
  const fingerprint = lessonFingerprint(point);
  const baseMessages = [
    { role: 'system', content: LESSON_SYSTEM_PROMPT },
    { role: 'user', content: buildLessonMaterial(point, node, course, extraText) },
  ];
  let lastDetail = '模型没有返回可解析的 JSON';

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const messages = attempt === 0
      ? baseMessages
      : [
        ...baseMessages,
        {
          role: 'user',
          content: `上一次输出没通过结构校验：${lastDetail}。请重新输出完整 JSON，严格 6~10 屏，每屏都要有 visual 与 check（answer 必须是 0 基下标），不要输出任何解释。`,
        },
      ];
    const sent = await chat({
      messages,
      temperature: LESSON_TEMPERATURE,
      maxTokens: LESSON_MAX_TOKENS,
    });
    // 注意：注入桩只回 {content} 时 `ok` 缺省也要放行；真的失败是 null 或 ok:false。
    if (sent === null || sent === undefined || sent.ok === false) {
      return {
        ok: false,
        error: textOf(sent?.error) || 'lesson-unavailable',
        detail: textOf(sent?.detail) || '模型通道没通（超时 / 限流 / 网络）',
      };
    }
    const content = typeof sent.content === 'string' ? sent.content : '';
    if (content.trim() === '') {
      lastDetail = '模型返回空内容';
      continue;
    }
    const parsed = extractLessonJson(content);
    if (parsed === null) {
      lastDetail = '输出不是含 screens 的 JSON 对象';
      continue;
    }
    const normalized = normalizeLesson(parsed, {
      nodeId: textOf(node?.id) || textOf(point?.id),
      fingerprint,
      generatedAt: nowIso,
      model: textOf(sent.model),
    });
    if (normalized.ok) {
      return { ok: true, lesson: normalized.lesson, attempts: attempt + 1 };
    }
    lastDetail = normalized.detail;
  }
  return { ok: false, error: 'lesson-invalid', detail: lastDetail };
}

/** 缓存文件绝对路径（nodeId 只允许安全字符，防路径逃逸）。 */
export function lessonCachePath(dataDir, nodeId) {
  const id = textOf(nodeId);
  if (!LESSON_ID_RE.test(id)) throw new Error('bad-node-id');
  return path.join(String(dataDir), LESSON_DIR_NAME, `${id}.json`);
}

/** 只读检查：缓存里那份课是不是还能直接给前端渲染。 */
function looksLikeLesson(lesson) {
  if (lesson === null || typeof lesson !== 'object') return false;
  const screens = Array.isArray(lesson.screens) ? lesson.screens : [];
  if (screens.length < LESSON_MIN_SCREENS || screens.length > LESSON_MAX_SCREENS) return false;
  return screens.every((screen) => screen !== null
    && typeof screen === 'object'
    && typeof screen.body === 'string'
    && screen.body.trim() !== ''
    && screen.check !== null
    && typeof screen.check === 'object'
    && Array.isArray(screen.check.options)
    && screen.check.options.length >= 2
    && Number.isInteger(screen.check.answer)
    && screen.check.answer >= 0
    && screen.check.answer < screen.check.options.length);
}

/**
 * 读缓存。
 * @returns {Promise<{status:'ok', lesson:object, updatedAt:string|null} | {status:'missing'} | {status:'corrupt'}>}
 *   `missing` 是正常状态（第一次点开），`corrupt` 说明文件坏了 —— 上层据此决定「重生成」。
 */
export async function readLesson({ dataDir, nodeId } = {}) {
  let file;
  try {
    file = lessonCachePath(dataDir, nodeId);
  } catch {
    return { status: 'missing' };
  }
  try {
    const raw = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(raw);
    const lesson = parsed !== null && typeof parsed === 'object' && parsed.lesson !== null && typeof parsed.lesson === 'object'
      ? parsed.lesson
      : parsed;
    if (!looksLikeLesson(lesson)) return { status: 'corrupt' };
    return {
      status: 'ok',
      lesson,
      updatedAt: textOf(parsed?.updatedAt) || null,
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'corrupt' };
  }
}

/** 原子写缓存：先写 .tmp 再 rename，写坏不会留半个文件。缓存坏了可重建，所以不做备份。 */
export async function writeLesson({ dataDir, nodeId, lesson } = {}) {
  const file = lessonCachePath(dataDir, nodeId);
  if (!looksLikeLesson(lesson)) return { ok: false, reason: 'bad-lesson' };
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  const payload = {
    version: 1,
    lesson,
    updatedAt: new Date().toISOString(),
  };
  await fs.writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, file);
  return { ok: true, path: file };
}

/**
 * 把这次上课成绩写进缓存的 `lesson.lastRun`（任务卡 ⑭ 第 3 问：用户选了「落盘」）。
 * 缓存不存在/坏了就什么都不做 —— 成绩不是主数据，不值得为它造一份空课。
 */
export async function updateLessonLastRun({ dataDir, nodeId, lastRun } = {}) {
  const cached = await readLesson({ dataDir, nodeId });
  if (cached.status !== 'ok') return { ok: false, reason: cached.status };
  const lesson = { ...cached.lesson, lastRun };
  try {
    await writeLesson({ dataDir, nodeId, lesson });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) };
  }
}

/**
 * 把本课答错题的解析拼成一句「易错点」，追加进知识点 `note`（任务卡 ⑭ 第 4 问：用户选了「写」）。
 *
 * 三条纪律：
 *   1. **只在末尾追加**，不覆盖用户原有批注；
 *   2. 已经写过「上课易错」就不再写（重上一遍不叠加）；
 *   3. 每条截到 60 字、最多 3 条、总长 ≤180 字 —— note 是给人扫一眼的，不是第二份讲义。
 */
export function composeLessonNote(existingNote, mistakes) {
  const existing = textOf(existingNote);
  if (existing.includes('上课易错：')) return null;
  const clean = (Array.isArray(mistakes) ? mistakes : [])
    .map((item) => textOf(item).replace(/\s+/g, ' '))
    .filter((item) => item !== '')
    .slice(0, 3)
    .map((item) => (item.length > 60 ? `${item.slice(0, 60)}…` : item));
  if (clean.length === 0) return null;
  const append = `上课易错：${clean.join('；')}`;
  const total = existing === '' ? append : `${existing}｜${append}`;
  return total.length > 180 ? `${total.slice(0, 180)}…` : total;
}
