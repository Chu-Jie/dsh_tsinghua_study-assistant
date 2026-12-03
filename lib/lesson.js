/**
 * 「上课」：按知识点生成一节课（2026-12-02 C 路线第一版；2026-12-03 内容升级 v2）。
 *
 * 边界（与任务卡 ⑥.1 对齐）：
 *   - 本模块只做**纯逻辑 + 缓存读写**：组装 prompt、调调用方注入的 `chat`、校验结构；
 *     路由与读盘（资料分析 / 知识点网络）在 `lib/api.js`；
 *   - 缓存落 `学习台/授课缓存/<nodeId>.json`（新目录，**不进 DOC_KEYS**，不进备份包）；
 *   - 零依赖：HTTP 由调用方的 chat 负责，这里只用 node:fs / node:path。
 *
 * 课的 JSON schema（v2，前端照它渲染）：
 *   {version:1, schemaVersion:2, nodeId, title, goals[], screens[{title, ask?, body, visual, check, retells?}],
 *    summary, generatedAt, model, fingerprint, retellsUpdatedAt?}
 * 其中 screens 12~16 屏；每屏必须有 check（**恰好 4 个选项**，answer 是 0 基下标）；
 * 至少 4 屏带 `ask`（先问后讲），至少 3 屏可视化是 diagram/chart/plot。
 *
 * ⚠ `list` / `none` 已从白名单**移除**（用户 2026-12-03 明确点名「4 屏一行公式、3 屏项目符号」是病根）：
 *   遇到这两种直接判错触发重试，不做「警告放行」。
 */

import fs from 'node:fs/promises';
import path from 'node:path';

/** 缓存目录名（相对 `学习台/`）。刻意独立：缓存坏了可重建，不该拖累备份。 */
export const LESSON_DIR_NAME = '授课缓存';
/** 一节课最少 / 最多多少屏（v2：12~16 屏，用户 2026-12-03 拍板）。 */
export const LESSON_MIN_SCREENS = 12;
export const LESSON_MAX_SCREENS = 16;
/** schema 版本：进指纹、进缓存；老 v1 缓存读到就视为未命中（不删文件）。 */
export const LESSON_SCHEMA_VERSION = 2;
/** 带 `ask`（先问后讲）的屏至少几屏。 */
export const LESSON_MIN_ASK_SCREENS = 4;
/** 真图（diagram/chart/plot）至少几屏。 */
export const LESSON_MIN_VISUAL_SCREENS = 3;
/** 一道题的 explain 至少多少字（25~36 字的敷衍解析是本卡要治的病之一）。 */
export const LESSON_MIN_EXPLAIN = 40;
/** 全课最多几处「承接上一屏」的过渡句（2026-12-04 卡：12/12 屏都用模板句，承接变成噪音）。 */
export const LESSON_MAX_TRANSITIONS = 3;
/** 判「同一个开头」时取 body 去掉标点后的前几个字。 */
export const LESSON_OPENER_LENGTH = 8;
/** `ask`（先问后讲）选项个数：3~4 个（2 个等于二选一，问不出真实分歧）。 */
export const LESSON_ASK_MIN_OPTIONS = 3;
export const LESSON_ASK_MAX_OPTIONS = 4;
/** `ask` 每个选项的字数上下限（「会」「不会」这种一个字也算选项，等于没问）。 */
export const LESSON_ASK_OPTION_MIN = 4;
export const LESSON_ASK_OPTION_MAX = 20;
/** 有 ≥ 几条公式的知识点必须至少一屏 chart/plot（有数量关系就该画出曲线）。 */
export const LESSON_FORMULA_CHART_THRESHOLD = 2;
/** 单选题固定几个选项。 */
export const LESSON_CHECK_OPTIONS = 4;
/** 每屏「换个说法」最多留几条（用户 2026-12-03 23:41：最多 5 条，超出丢最旧）。 */
export const LESSON_RETELL_KEEP = 5;
/** 默认模型：沿用学习助手那条通道（group/wb，会自动降级）。 */
export const LESSON_MODEL_DEFAULT = 'group/wb';
/**
 * 输出上限。v2 的 12~16 屏正文 + 十几道题 ≈ 8~9K tokens，但这条通道是 reasoning 模型：
 * 思考段也计进 `completion_tokens`。实测 12000 在 87 秒、20000 在 129 秒都被 `finish_reason=length`
 * 截断（正文还没写完），所以放到 32000 给「先想一遍再写」留足余量（模型上限 131072）。
 */
export const LESSON_MAX_TOKENS = 32000;
/** 生成温度：要稳定结构，又不能太死板。 */
export const LESSON_TEMPERATURE = 0.35;
/** 知识点 id 形态（与 core.js 的 isValidId 同口径；这里不 import，避免模块环）。 */
const LESSON_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** 可视化类型白名单（v2：`list` / `none` 彻底退场）。 */
const VISUAL_KINDS = ['formula', 'table', 'diagram', 'chart', 'plot'];
/** 被禁用的空壳可视化：见到就直接判错，让上层重试。 */
const VISUAL_DISABLED = ['list', 'none'];
/** 真图类型（渲染侧要画 SVG / CSS 连线，不再是「把 content 当 Markdown」）。 */
const FIGURE_KINDS = ['diagram', 'chart', 'plot'];

/**
 * 课作者 system prompt（v2：先问后讲 / 真图 / 4 选项 / ≥40 字解析）。
 *
 * 教学法参考 `dsh-vibe-learning` v0.5.1（MIT）的 course-authoring 规范：
 * 「幻灯片式逐页讲学 + 每页必须可视化 + 页间连贯叙事 + 页内即时小题」。
 * v1 的病根是「把详解切成 8 段 + 每段配一个项目符号/一行公式」——结构合法但没灵魂；
 * v2 把「推导过程、先问后讲、真图、误区干扰项」写死成可校验的硬要求。
 */
const LESSON_SYSTEM_PROMPT = [
  '你是一位给大二学生一对一上课的老师。你要把一个知识点备成一节 12~16 屏的短课，',
  '目标不是「把详解分段念一遍」，而是**带着学生一步步推出来**：每屏先抛一个真问题让他猜，再讲清为什么，',
  '最后落一道小题确认他真的会了。',
  '只输出一个 JSON 对象，不要 Markdown 代码围栏，不要解释，不要寒暄。',
  '',
  '硬性结构（必须逐条满足，缺一条整份作废）：',
  '1. screens 写 12 屏（最多 16 屏，宁少勿多）。少于 12 屏讲不透，多于 16 屏一节课上不完。',
  '2. 每屏 body 是 200~350 字的中文讲稿（**严格不超过 350 字**），用 Markdown 子集（标题/列表/表格/加粗/公式）。要写推导与因果，不许只下结论、不许空话。全课正文合计不超过 4600 字。',
  '3. 至少 4 屏带 ask（先问后讲）：ask = {"question":"…","options":["…","…","…"],"hint":"…"}。',
  '   - options 给 3~4 个选项、每个 4~20 字，hint ≤60 字、可空；ask 不判对错、不计分，只是「先猜一下」。',
  '   - ask 必须问这一屏真正要解决的那个问题（「摩擦过的尺子为什么能吸纸屑」这类），不要问「你想不想学」。',
  '   - **错误选项必须是学生真会犯的错**（取自材料「常见易错」或关键词里提到的东西）；禁止凑数选项：不许出现「背名字」「画小人」「颜色」「好看」「好玩」「随便」「猜一个」「改名」「不知道」「无所谓」这类与知识点无关的词。',
  '   - 选项里要**原样出现**「常见易错」或关键词里的说法（至少 2 个选项各带上其中一个词，例如「电量」「元电荷」），不要只换成同义词——换掉就看不出这是真实误区了。',
  '   - **过渡句是稀缺资源**：只有从第 2 屏起、且只在承接上一屏的猜想时，才可以用一句过渡。**整节课这种过渡句不得超过 3 处**，且**不许用同一句式重复**（例如连续多屏都用「很多人会说……」）。其余屏的开头直接进入本屏要讲的东西，不要每屏都先复述一个错答。',
  '4. 每屏必须有 visual，kind 只能是 formula|table|diagram|chart|plot。list 与 none 已禁用，写了整份作废。',
  '   - formula：content 只放公式，必须用 $…$（行内）或 $$…$$（独占一行）；不要用 \\( \\) 或 \\[ \\]。',
  '   - table：content 用 Markdown 表格（含表头与分隔行）。',
  '   - diagram：data = {"nodes":[{"id":"n1","label":"…"}],"edges":[{"from":"n1","to":"n2","label":"…"}]}；',
  '     节点 2~8 个（label ≤16 字），边 1~10 条，from/to 必须是已有的节点 id；画的是这一屏的结构/因果链。',
  '   - chart：data = {"type":"bar","labels":["…"],"values":[数字]}；labels 2~8 个且与 values 等长，画的是数量对比或趋势。',
  '   - plot：data = {"points":[[x,y],…],"xLabel":"…","yLabel":"…"}；5~60 个点，x 必须严格递增，y 是有限数字。',
  '5. 整节课至少 3 屏用 diagram/chart/plot，且图必须真的承载这一屏的结构或数量关系，不许是装饰。',
  '   - 凡是材料里出现**数量关系**（正比、随…增大/减小、分布、占比、随 n 变化），必须有一屏用 chart 或 plot 把它画出来；',
  '     有公式表达的，优先用 plot（给 8~20 个采样点）。diagram 只用来画结构/流程/关系，不要拿它代替曲线。',
  '6. 每屏必须有 check（一道答案确定的单选题）：question、options（**恰好 4 个**）、answer（**0 基下标**，0 表示第一个选项）、explain（**至少 40 字**，讲清为什么对、那三个错各错在哪）。',
  '7. 三个错误选项必须各对应一个真实误区：优先取材于材料里的「常见易错」；材料没列就写学生最常见的三种错法。不许用「以上都对」「以上都不对」凑数。',
  '8. 题干默认正面提问（「……是因为」「……应该等于」「……的条件是」）。禁止「主要不解决」「哪个是错的」「不包括」这类负向题干；只有标题里写明「易错辨析」的那一屏可以用一次。',
  '9. 正确答案的位置（answer 的 0~3）不许连续三屏相同，要打散。',
  '10. 题目只考本屏已经讲过的内容；题干和选项都不能提前泄露答案，也不能把正确选项写得明显更长/更完整。',
  '11. summary.takeaways 给 2~4 条「上完应该记住」的话；summary.nextNodes 给 0~3 个后续知识点 id（没有就给空数组）。',
  '',
  '叙事要求：',
  '- 第 1 屏回答「为什么学这个、它解决什么问题、学完能做什么」，不要一上来甩定义；',
  '- **第 2~4 屏必须是一段连续推导**，中间不许跳步：先给现象/问题 → 提出猜想 → 用材料里的事实验证 → 得结论；这三屏要能连着读下来；',
  '- 每 3~4 屏插一屏「小结 + 容易踩的坑」，把前面几屏收一收再往前走；',
  '- 最后一屏收束成一张「判断/解题流程」，写成一步一步能照着做的步骤；',
  '- 公式第一次出现时，紧跟一句人话解释每个符号在算什么；',
  '- 只使用下面材料里的事实与公式：材料没写的**事实**不要编；讲解、类比、推导过程可以自己组织，但结论必须落在材料上。拿不准就讲保守结论并标明「这里只记结论」。',
  '',
  '只输出如下形状的 JSON（字段名逐字一致，不要多字段、不要少字段）：',
  '{"version":1,"nodeId":"<给定 id>","title":"这节课的标题","goals":["上完这一节你应该能……"],',
  '"screens":[{"title":"第 1 屏｜为什么……","ask":{"question":"……","options":["……","……","……"],"hint":"……"},',
  '"body":"……（200~350 字，带推导）","visual":{"kind":"diagram","data":{"nodes":[{"id":"n1","label":"……"}],"edges":[{"from":"n1","to":"n2","label":"……"}]}},',
  '"check":{"question":"……","options":["……","……","……","……"],"answer":0,"explain":"……（≥40 字）"}}],',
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

/** 缓存键：知识点被重写过（generatedAt 变）、详解长度变了，或 schema 升级过，旧课自动失效。 */
export function lessonFingerprint(point) {
  const generatedAt = textOf(point?.generatedAt);
  const explain = typeof point?.explain === 'string' ? point.explain : '';
  return `${LESSON_SCHEMA_VERSION}|${generatedAt}|${explain.length}`;
}

/** `list` / `none` 的拒绝理由（上层原样拿它当重试提示，测试也断言这句）。 */
function disabledVisualDetail(kind) {
  return `visual.${kind} 已禁用，请改用 diagram/chart/plot（或 formula/table）`;
}

/** 有限数字判定：NaN / Infinity 画不出 SVG 坐标。 */
function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 只留汉字/字母/数字（去标点、空白、Markdown 符号），用来比「开头」与「公共子串」。 */
function plainChars(input) {
  return String(input ?? '').replace(/[^\p{Script=Han}\p{L}\p{N}]/gu, '');
}

/** 中文 bigram 集合（零依赖；用来判 ask 选项与易错/关键词的接地性）。 */
function bigramsOf(input) {
  const chars = plainChars(input);
  const grams = new Set();
  for (let index = 0; index + 1 < chars.length; index += 1) grams.add(chars.slice(index, index + 2));
  return grams;
}

/** 一屏的「开头」：body 去标点后的前 8 个字（任务卡 4.1 的判据）。 */
function screenOpener(body) {
  return plainChars(body).slice(0, LESSON_OPENER_LENGTH);
}

/** diagram：节点 2~8 个、边 1~10 条，from/to 必须落在 nodes[].id 里。 */
function normalizeDiagramData(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, detail: 'visual.diagram 缺 data（应是 {nodes,edges}）' };
  }
  const nodesRaw = Array.isArray(data.nodes) ? data.nodes : [];
  if (nodesRaw.length < 2 || nodesRaw.length > 8) {
    return { ok: false, detail: `visual.diagram 的 nodes 是 ${nodesRaw.length} 个（要求 2~8 个）` };
  }
  const nodes = [];
  const ids = new Set();
  for (const item of nodesRaw) {
    if (item === null || typeof item !== 'object') return { ok: false, detail: 'visual.diagram 的 nodes 里有非对象' };
    const id = textOf(item.id);
    const label = clipText(item.label ?? item.name, 16);
    if (id === '') return { ok: false, detail: 'visual.diagram 的节点缺 id' };
    if (label === '') return { ok: false, detail: `visual.diagram 的节点 ${id} 缺 label` };
    if (ids.has(id)) return { ok: false, detail: `visual.diagram 的节点 id 重复：${id}` };
    ids.add(id);
    nodes.push({ id, label });
  }
  const edgesRaw = Array.isArray(data.edges) ? data.edges : [];
  if (edgesRaw.length < 1 || edgesRaw.length > 10) {
    return { ok: false, detail: `visual.diagram 的 edges 是 ${edgesRaw.length} 条（要求 1~10 条）` };
  }
  const edges = [];
  for (const item of edgesRaw) {
    if (item === null || typeof item !== 'object') return { ok: false, detail: 'visual.diagram 的 edges 里有非对象' };
    const from = textOf(item.from);
    const to = textOf(item.to);
    if (!ids.has(from) || !ids.has(to)) {
      return { ok: false, detail: `visual.diagram 的边 ${from || '（空）'}→${to || '（空）'} 引用了不存在的节点` };
    }
    if (from === to) return { ok: false, detail: `visual.diagram 的边不能首尾同一个节点（${from}）` };
    const label = clipText(item.label, 20);
    edges.push(label === '' ? { from, to } : { from, to, label });
  }
  return { ok: true, data: { nodes, edges } };
}

/** chart：labels 2~8 个且与 values 等长，values 全是有限数字。 */
function normalizeChartData(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, detail: 'visual.chart 缺 data（应是 {type,labels,values}）' };
  }
  const type = textOf(data.type) === 'line' ? 'line' : 'bar';
  const labelsRaw = Array.isArray(data.labels) ? data.labels : [];
  const valuesRaw = Array.isArray(data.values) ? data.values : [];
  if (labelsRaw.length < 2 || labelsRaw.length > 8) {
    return { ok: false, detail: `visual.chart 的 labels 是 ${labelsRaw.length} 个（要求 2~8 个）` };
  }
  if (valuesRaw.length !== labelsRaw.length) {
    return { ok: false, detail: `visual.chart 的 labels 与 values 不等长（${labelsRaw.length} vs ${valuesRaw.length}）` };
  }
  const labels = [];
  for (const item of labelsRaw) {
    const label = clipText(item, 20);
    if (label === '') return { ok: false, detail: 'visual.chart 的 labels 里有空标签' };
    labels.push(label);
  }
  const values = [];
  for (const item of valuesRaw) {
    if (item !== null && typeof item === 'object') {
      const value = Number(item.value);
      if (!Number.isFinite(value)) return { ok: false, detail: 'visual.chart 的 values 里有非数字' };
      values.push(value);
      continue;
    }
    const value = typeof item === 'string' ? Number(item) : item;
    if (!isFiniteNumber(value)) return { ok: false, detail: 'visual.chart 的 values 里有非数字' };
    values.push(value);
  }
  return { ok: true, data: { type, labels, values } };
}

/** plot：5~60 个点，x 严格递增，y 是有限数字。 */
function normalizePlotData(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, detail: 'visual.plot 缺 data（应是 {points,xLabel?,yLabel?}）' };
  }
  const pointsRaw = Array.isArray(data.points) ? data.points : [];
  if (pointsRaw.length < 5 || pointsRaw.length > 60) {
    return { ok: false, detail: `visual.plot 的 points 是 ${pointsRaw.length} 个（要求 5~60 个）` };
  }
  const points = [];
  let lastX = null;
  for (const item of pointsRaw) {
    const pair = Array.isArray(item) ? item : [item?.x, item?.y];
    const x = typeof pair[0] === 'string' ? Number(pair[0]) : pair[0];
    const y = typeof pair[1] === 'string' ? Number(pair[1]) : pair[1];
    if (!isFiniteNumber(x) || !isFiniteNumber(y)) return { ok: false, detail: 'visual.plot 的 points 里有非数字坐标' };
    if (lastX !== null && x <= lastX) return { ok: false, detail: `visual.plot 的 x 没有严格递增（${lastX} → ${x}）` };
    lastX = x;
    points.push([x, y]);
  }
  const xLabel = clipText(data.xLabel, 20);
  const yLabel = clipText(data.yLabel, 20);
  return { ok: true, data: { points, xLabel, yLabel } };
}

/** 三种真图共用的分派 + 「data 直接摊在 visual 上」的兜底。 */
function normalizeFigureData(kind, data) {
  if (kind === 'diagram') return normalizeDiagramData(data);
  if (kind === 'chart') return normalizeChartData(data);
  return normalizePlotData(data);
}

/**
 * 可视化归一。
 *
 * v2 口径（用户抱怨的正中心）：`list` / `none` 不在白名单里，见到就判错，**不做警告放行**；
 * diagram/chart/plot 画的是真图，data 必须自洽（连边端点存在、labels 等长、x 递增）。
 */
export function normalizeVisual(raw) {
  let kind = '';
  let content = '';
  let data = null;
  if (typeof raw === 'string') {
    content = raw.trim();
    if (hasDollarMath(content)) kind = 'formula';
    else if (/^\s*\|/m.test(content)) kind = 'table';
    else if (/^\s*[-*]\s+/m.test(content)) return { ok: false, detail: disabledVisualDetail('list') };
    else if (content === '') return { ok: false, detail: disabledVisualDetail('none') };
    else return { ok: false, detail: 'visual 只给了内容、判不出类型：公式用 $…$，表格用 Markdown 表，结构图/数量图给 diagram/chart/plot 的 data' };
  } else if (raw !== null && typeof raw === 'object') {
    kind = textOf(raw.kind);
    content = textOf(raw.content ?? raw.value ?? raw.text ?? raw.md);
    data = raw.data !== undefined && raw.data !== null
      ? raw.data
      : (raw.nodes !== undefined || raw.points !== undefined || raw.labels !== undefined ? raw : null);
    if (typeof data === 'string') {
      const trimmed = data.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try { data = JSON.parse(trimmed); } catch { data = null; }
      } else {
        data = null;
      }
    }
  }
  if (VISUAL_DISABLED.includes(kind)) return { ok: false, detail: disabledVisualDetail(kind) };
  if (!VISUAL_KINDS.includes(kind)) {
    // 模型没写 kind 时按内容兜底；但 list / none 一律判错，不许「宁缺毋滥」糊过去
    if (hasDollarMath(content)) kind = 'formula';
    else if (/^\s*\|/m.test(content)) kind = 'table';
    else if (/^\s*[-*]\s+/m.test(content)) return { ok: false, detail: disabledVisualDetail('list') };
    else if (content === '' && data === null) return { ok: false, detail: disabledVisualDetail('none') };
    else return { ok: false, detail: `visual.kind 不认识（${kind || '（空）'}），只能是 formula|table|diagram|chart|plot` };
  }
  if (FIGURE_KINDS.includes(kind)) {
    const checked = normalizeFigureData(kind, data);
    if (!checked.ok) return checked;
    return { ok: true, visual: { kind, data: checked.data } };
  }
  if (content === '') return { ok: false, detail: `visual.${kind} 没有任何内容` };
  if (kind === 'formula') {
    content = normalizeTexDelimiters(content).trim();
    // 不能只看「有一对 $」：`$$$$` 这种空公式也算有美元符号，但讲不了任何东西
    if (!hasDollarMath(content) || content.replace(/\$/g, '').trim() === '') {
      return { ok: false, detail: 'visual.formula 的公式没有用 $…$ / $$…$$ 包起来（或公式体是空的）' };
    }
  }
  return { ok: true, visual: { kind, content: clipText(content, 1600) } };
}

/**
 * `ask`（先问后讲）的凑数词：这些词一出现就说明选项不是学生真会犯的错，
 * 而是模型在敷衍（「为了背名字」「为了画小人」）。命中即判错，让上层重试。
 */
const ASK_BANNED_RE = /背名字|画小人|好看|好玩|随便|猜一个|改名|颜色|不知道|无所谓|凑数/;

/** `ask`（先问后讲）：question 非空、options 3~4 个且每个 4~20 字、无凑数词；不判对错。 */
function normalizeAsk(raw) {
  if (raw === undefined || raw === null) return { ok: true, ask: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, detail: 'ask 不是对象' };
  const question = clipText(raw.question, 300);
  if (question === '') return { ok: false, detail: 'ask.question 为空' };
  const options = (Array.isArray(raw.options) ? raw.options : [])
    .map((item) => (typeof item === 'string' ? item.trim() : textOf(item?.text ?? item?.label)))
    .filter((item) => item !== '');
  if (options.length < LESSON_ASK_MIN_OPTIONS || options.length > LESSON_ASK_MAX_OPTIONS) {
    return { ok: false, detail: `ask.options 是 ${options.length} 个（要求 ${LESSON_ASK_MIN_OPTIONS}~${LESSON_ASK_MAX_OPTIONS} 个）` };
  }
  for (const item of options) {
    if (item.length < LESSON_ASK_OPTION_MIN || item.length > LESSON_ASK_OPTION_MAX) {
      return {
        ok: false,
        detail: `ask.options 里「${clipText(item, 24)}」是 ${item.length} 字（要求每个 ${LESSON_ASK_OPTION_MIN}~${LESSON_ASK_OPTION_MAX} 字）`,
      };
    }
    if (ASK_BANNED_RE.test(item)) {
      return {
        ok: false,
        detail: `ask.options 里「${item}」是凑数词（背名字/画小人/颜色/好玩这类与知识点无关的词一律不许用）`,
      };
    }
  }
  const hint = clipText(raw.hint, 60);
  return { ok: true, ask: { question, options: options.map((item) => clipText(item, LESSON_ASK_OPTION_MAX)), hint } };
}

/**
 * `ask` 的接地性：选项要取自 `pitfalls` / `keywords`，不是凭空编的。
 *
 * 口径（任务卡 4.2）：`ask` 里至少有 2 个选项与 pitfalls/keywords 有 ≥2 字的公共子串；
 * 中文两字交集足够，所以用 bigram（零依赖，不上分词库）。
 * `meta` 没给这两项（老调用 / 单测）就不判 —— 新增字段必须可选。
 */
function validateAskGrounding(screenAsk, meta) {
  const sources = [
    ...(Array.isArray(meta.pitfalls) ? meta.pitfalls : []),
    ...(Array.isArray(meta.keywords) ? meta.keywords : []),
  ].filter((item) => typeof item === 'string' && item.trim() !== '');
  if (sources.length === 0) return { ok: true };

  const sourceBigrams = new Set();
  for (const item of sources) for (const gram of bigramsOf(item)) sourceBigrams.add(gram);
  const grounded = screenAsk.options.filter((option) => {
    for (const gram of bigramsOf(option)) if (sourceBigrams.has(gram)) return true;
    return false;
  });
  if (grounded.length < 2) {
    return {
      ok: false,
      detail: `ask 的干扰项不像真实误区（只有 ${grounded.length} 个选项与易错/关键词有 ≥2 字公共子串，要求至少 2 个）`,
    };
  }
  return { ok: true };
}

/** 负向题干的判据（只允许出现在标题写着「易错辨析」的那一屏）。 */
const NEGATIVE_STEM_RE = /(主要不解决|不解决|不包括|不属于|不正确的是|错误的是|有误的是|不对的是|哪个是错|哪一个是错|哪项不对|哪个不对)/;

/**
 * 单选题归一：options 必须**恰好 4 个**；answer 只认 0 基整数；explain ≥40 字。
 *
 * `context.title` 用来判负向题干豁免（「易错辨析」屏允许一次）。
 */
function normalizeCheck(raw, context = {}) {
  if (raw === null || typeof raw !== 'object') return { ok: false, detail: 'check 不是对象' };
  const question = clipText(raw.question, 300);
  if (question === '') return { ok: false, detail: 'check.question 为空' };
  if (NEGATIVE_STEM_RE.test(question) && !String(context.title ?? '').includes('易错')) {
    return { ok: false, detail: `check.question 用了负向题干「${question.slice(0, 24)}…」，只有「易错辨析」屏允许负向提问` };
  }
  const options = (Array.isArray(raw.options) ? raw.options : [])
    .map((item) => {
      if (typeof item === 'string') return item.trim();
      if (item !== null && typeof item === 'object') return textOf(item.text ?? item.label ?? item.content);
      return '';
    })
    .filter((item) => item !== '')
    .map((item) => clipText(item, 200));
  if (options.length !== LESSON_CHECK_OPTIONS) {
    return { ok: false, detail: `check.options 是 ${options.length} 个（要求恰好 ${LESSON_CHECK_OPTIONS} 个）` };
  }
  if (!Number.isInteger(raw.answer)) return { ok: false, detail: 'check.answer 不是整数（必须 0 基下标）' };
  if (raw.answer < 0 || raw.answer >= options.length) {
    return { ok: false, detail: `check.answer=${raw.answer} 越界（应在 0~${options.length - 1}）` };
  }
  const explain = clipText(raw.explain ?? raw.reason, 400);
  if (explain === '') return { ok: false, detail: 'check.explain 为空' };
  if (explain.length < LESSON_MIN_EXPLAIN) {
    return { ok: false, detail: `check.explain 只有 ${explain.length} 字（要求 ≥${LESSON_MIN_EXPLAIN} 字，讲清对在哪、三个干扰项错在哪）` };
  }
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
  let askCount = 0;
  let figureCount = 0;
  for (let index = 0; index < screensRaw.length; index += 1) {
    const item = screensRaw[index];
    if (item === null || typeof item !== 'object') return { ok: false, detail: `第 ${index + 1} 屏不是对象` };
    const screenTitle = clipText(item.title, 80) || `第 ${index + 1} 屏`;
    const body = clipText(item.body, 1200);
    if (body === '') return { ok: false, detail: `第 ${index + 1} 屏 body 为空` };
    // 只拦「明显的敷衍」：prompt 写的是 200~350 字，这里留到 150 字下限，避免把短一点的屏判死
    if (body.length < 150) {
      return { ok: false, detail: `第 ${index + 1} 屏 body 只有 ${body.length} 字（要求 200~350 字讲稿）` };
    }
    const visual = normalizeVisual(item.visual);
    if (!visual.ok) return { ok: false, detail: `第 ${index + 1} 屏：${visual.detail}` };
    const ask = normalizeAsk(item.ask);
    if (!ask.ok) return { ok: false, detail: `第 ${index + 1} 屏：${ask.detail}` };
    if (ask.ask !== null) {
      const grounding = validateAskGrounding(ask.ask, meta);
      if (!grounding.ok) return { ok: false, detail: `第 ${index + 1} 屏：${grounding.detail}` };
    }
    const check = normalizeCheck(item.check, { title: screenTitle });
    if (!check.ok) return { ok: false, detail: `第 ${index + 1} 屏：${check.detail}` };
    if (ask.ask !== null) askCount += 1;
    if (FIGURE_KINDS.includes(visual.visual.kind)) figureCount += 1;
    const screen = { title: screenTitle, body, visual: visual.visual, check: check.check };
    if (ask.ask !== null) screen.ask = ask.ask;
    screens.push(screen);
  }

  // 「先问后讲」是这一版的灵魂：至少 4 屏得让学生先猜一下
  if (askCount < LESSON_MIN_ASK_SCREENS) {
    return { ok: false, detail: `带 ask 的屏只有 ${askCount} 屏（要求至少 ${LESSON_MIN_ASK_SCREENS} 屏，先问后讲）` };
  }
  // 一张真图都没有就是 v1 的老毛病：项目符号/一行公式糊过去
  if (figureCount < LESSON_MIN_VISUAL_SCREENS) {
    return { ok: false, detail: `diagram/chart/plot 只有 ${figureCount} 屏（要求至少 ${LESSON_MIN_VISUAL_SCREENS} 屏，真图不是项目符号）` };
  }
  // 过渡句被套模板：同一个开头出现在 >3 屏 = 承接变成噪音（2026-12-04 卡第一条病）
  const openerCounts = new Map();
  for (const screen of screens) {
    const opener = screenOpener(screen.body);
    if (opener === '') continue;
    openerCounts.set(opener, (openerCounts.get(opener) ?? 0) + 1);
  }
  for (const [opener, count] of openerCounts) {
    if (count > LESSON_MAX_TRANSITIONS) {
      return {
        ok: false,
        detail: `有 ${count} 屏用同一个开头「${opener}」，过渡句被套模板了（整课最多 ${LESSON_MAX_TRANSITIONS} 处过渡）`,
      };
    }
  }
  // 明确的反面样本：整课都在「很多人会说 A」，也不许（1~2 屏是正常语气，病的是每屏都有）
  const templateCount = screens.filter((screen) => screen.body.includes('很多人会说')).length;
  if (templateCount > LESSON_MAX_TRANSITIONS) {
    return {
      ok: false,
      detail: `有 ${templateCount} 屏出现「很多人会说」，过渡句被套模板了（最多 ${LESSON_MAX_TRANSITIONS} 屏）`,
    };
  }
  // 有公式 = 有数量关系，就该有一屏 chart/plot（diagram 不能代替曲线）
  const formulas = Array.isArray(meta.formulas) ? meta.formulas : [];
  if (formulas.length >= LESSON_FORMULA_CHART_THRESHOLD) {
    const hasQuantFigure = screens.some((screen) => screen.visual.kind === 'chart' || screen.visual.kind === 'plot');
    if (!hasQuantFigure) {
      return {
        ok: false,
        detail: `这个知识点有 ${formulas.length} 条公式，却没有一屏 chart/plot（数量关系要用曲线画出来）`,
      };
    }
  }
  // 正确答案位置连坐三屏相同 = 学生能靠位置蒙对
  for (let index = 2; index < screens.length; index += 1) {
    if (screens[index].check.answer === screens[index - 1].check.answer
      && screens[index].check.answer === screens[index - 2].check.answer) {
      return { ok: false, detail: `第 ${index - 1}~${index + 1} 屏的正确答案都在第 ${screens[index].check.answer + 1} 个选项（不许连续三屏相同，要打散）` };
    }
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
      schemaVersion: LESSON_SCHEMA_VERSION,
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
          content: `上一次输出没通过结构校验：${lastDetail}。请重新输出完整 JSON：screens 严格 12~16 屏，每屏 body 200~350 字、`
            + '至少 4 屏带 ask（选项 3~4 个、每个 4~20 字，错的选项要取自易错/关键词，不许凑数词），'
            + 'visual 只能是 formula|table|diagram|chart|plot（list/none 已禁用），'
            + '有数量关系/公式的必须有一屏 chart 或 plot，'
            + '整课承接式过渡句不超过 3 处且不许同一句式重复（别每屏都「很多人会说……」），'
            + '每题恰好 4 个选项、explain ≥40 字、答案位置不许连续三屏相同，不要输出任何解释。',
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
    // 截断（finish_reason=length）绝不能拿半截 JSON 去 parse：那只会得到「不是 JSON」的假象
    if (textOf(sent.finishReason) === 'length') {
      const usage = sent.usage !== null && typeof sent.usage === 'object' ? sent.usage : {};
      const used = Number.isInteger(usage.completion_tokens) ? `，已写 ${usage.completion_tokens} tokens` : '';
      const reasoningTokens = Number.isInteger(usage.completion_tokens_details?.reasoning_tokens)
        ? `（含思考 ${usage.completion_tokens_details.reasoning_tokens}）`
        : '';
      return {
        ok: false,
        error: 'lesson-truncated',
        detail: `模型输出被截断（max_tokens=${LESSON_MAX_TOKENS}${used}${reasoningTokens}），课太长一次写不完`,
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
      // 新增（可选）：ask 接地性与「有公式必须画图」都靠这两组材料判
      pitfalls: point.pitfalls,
      keywords: point.keywords,
      formulas: point.formulas,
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

/** 只读检查：缓存里那份课是不是还能直接给前端渲染（v2 口径：12~16 屏、每题 4 个选项）。 */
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
    && screen.check.options.length === LESSON_CHECK_OPTIONS
    && Number.isInteger(screen.check.answer)
    && screen.check.answer >= 0
    && screen.check.answer < screen.check.options.length);
}

/**
 * 读缓存。
 * @returns {Promise<{status:'ok', lesson:object, updatedAt:string|null} | {status:'missing'}
 *   | {status:'stale', lesson:object, updatedAt:string|null} | {status:'corrupt'}>}
 *   `missing` 是正常状态（第一次点开）；`stale` 是**旧 schema 的课**（v1，8 屏那批），
 *   视为未命中但**不删文件**；`corrupt` 说明文件真坏了 —— 上层据此决定「重生成」。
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
    if (lesson === null || typeof lesson !== 'object') return { status: 'corrupt' };
    const updatedAt = textOf(parsed?.updatedAt) || null;
    // schema 版本对不上 ≠ 文件坏了：旧 v1 课件留着作对照，但不能再拿来上课
    if (lesson.schemaVersion !== LESSON_SCHEMA_VERSION) return { status: 'stale', lesson, updatedAt };
    if (!looksLikeLesson(lesson)) return { status: 'corrupt' };
    return { status: 'ok', lesson, updatedAt };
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
    schemaVersion: LESSON_SCHEMA_VERSION,
    lesson: { ...lesson, schemaVersion: LESSON_SCHEMA_VERSION },
    updatedAt: new Date().toISOString(),
  };
  await fs.writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, file);
  return { ok: true, path: file };
}

/**
 * 「没讲清，换个说法」落盘（用户 2026-12-03 23:41 拍板：**要存**）。
 *
 * 三条纪律：
 *   1. 只往 `screens[index].retells` 里加一条，**其余字段一个都不许丢**（读写都保留原始对象）；
 *   2. 每屏只留最近 5 条，超出丢最旧；
 *   3. 仍是 `writeLesson` 那套原子写（临时文件 + rename），写完回读校验一次。
 *
 * @returns {Promise<{ok:true, retells:object[], path:string} | {ok:false, reason:string}>}
 */
export async function appendLessonRetell({ dataDir, nodeId, index, entry } = {}) {
  let file;
  try {
    file = lessonCachePath(dataDir, nodeId);
  } catch {
    return { ok: false, reason: 'bad-node-id' };
  }
  if (!Number.isInteger(index) || index < 0) return { ok: false, reason: 'bad-index' };
  let parsed;
  try {
    parsed = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    return { ok: false, reason: error?.code === 'ENOENT' ? 'missing' : 'corrupt' };
  }
  const lesson = parsed !== null && typeof parsed === 'object' && parsed.lesson !== null && typeof parsed.lesson === 'object'
    ? parsed.lesson
    : parsed;
  if (lesson === null || typeof lesson !== 'object' || !Array.isArray(lesson.screens)) {
    return { ok: false, reason: 'corrupt' };
  }
  const screen = lesson.screens[index];
  if (screen === null || typeof screen !== 'object') return { ok: false, reason: 'bad-index' };
  const clean = {
    body: clipText(entry?.body, 400),
    complaint: clipText(entry?.complaint, 120),
    at: textOf(entry?.at) || new Date().toISOString(),
    model: textOf(entry?.model) || LESSON_MODEL_DEFAULT,
  };
  if (clean.body === '') return { ok: false, reason: 'empty-body' };
  const previous = Array.isArray(screen.retells)
    ? screen.retells.filter((item) => item !== null && typeof item === 'object' && typeof item.body === 'string' && item.body !== '')
    : [];
  const retells = [...previous, clean].slice(-LESSON_RETELL_KEEP);
  // 只动这一屏的 retells，其余屏 / 其余字段原样带着走
  lesson.screens[index] = { ...screen, retells };
  lesson.retellsUpdatedAt = new Date().toISOString();

  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  const payload = {
    ...(parsed !== null && typeof parsed === 'object' ? parsed : {}),
    version: parsed?.version ?? 1,
    schemaVersion: parsed?.schemaVersion ?? lesson.schemaVersion ?? LESSON_SCHEMA_VERSION,
    lesson,
    updatedAt: textOf(parsed?.updatedAt) || new Date().toISOString(),
  };
  await fs.writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, file);

  // 回读校验：条数对、屏数对、正文没被改（原子写也可能写出半个文件，不验等于没写）
  try {
    const written = JSON.parse(await fs.readFile(file, 'utf8'));
    const writtenScreens = Array.isArray(written?.lesson?.screens) ? written.lesson.screens : [];
    const writtenScreen = writtenScreens[index];
    if (writtenScreens.length !== lesson.screens.length
      || writtenScreen?.body !== screen.body
      || (Array.isArray(writtenScreen?.retells) ? writtenScreen.retells.length : -1) !== retells.length) {
      return { ok: false, reason: 'verify-failed' };
    }
    return { ok: true, retells: writtenScreen.retells, path: file };
  } catch (error) {
    return { ok: false, reason: `verify-failed:${String(error?.message ?? error)}` };
  }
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

/**
 * 「没讲清，换个说法」的 prompt（用户 2026-12-03 23:26 的 C 条）。
 *
 * 口径：**更浅、更短（≤200 字）、换一个类比**，但**不许引入材料里没有的新事实**——
 * 重讲只能是「换一种讲法」，不能变成「偷偷补课」。素材就是该屏原文，不重读整份详解。
 */
export function composeRetellMessages({ screen, complaint, title } = {}) {
  const body = textOf(screen?.body);
  const complaintText = clipText(complaint, 120) || '这一段没讲清';
  const system = [
    '你是一位给大二学生补课的老师。学生刚听完一屏没听懂，请把这一屏用更浅的话重讲一遍。',
    '只输出一个 JSON 对象：{"body":"…"}，不要 Markdown 代码围栏，不要解释，不要寒暄。',
    '要求：',
    '1. 更浅：少堆术语，先把「是什么、为什么」用大白话讲明白；',
    '2. 更短：不超过 200 字；',
    '3. 换一个类比或换一条切入路径，不许把原文抄一遍；',
    '4. 不许引入原文里没有的新事实、新公式、新数字；原文没讲的就不讲；',
    '5. 不要重复标题，直接从讲清那一步开始；',
    '6. 中文。',
  ].join('\n');
  const user = [
    `这一屏的标题：${textOf(title) || '（未命名）'}`,
    '这一屏的原文：',
    body,
    '',
    `学生说没讲清的地方：${complaintText}`,
  ].join('\n');
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

/** 从模型输出里取「换个说法」的正文：优先 JSON.body，退化到纯文本。 */
export function extractRetellBody(raw) {
  const text = String(raw ?? '').trim();
  if (text === '') return '';
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = fenced !== null ? fenced[1].trim() : text;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(body.slice(start, end + 1));
      const value = textOf(parsed?.body ?? parsed?.text ?? parsed?.content);
      if (value !== '') return clipText(value, 200);
    } catch {
      // 不是 JSON 就按纯文本处理
    }
  }
  return clipText(body.replace(/^["“]|["”]$/g, ''), 200);
}
