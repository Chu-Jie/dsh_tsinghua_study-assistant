/**
 * 「上课」：按知识点生成一节课。
 *   2026-12-02 C 路线第一版 → 2026-12-03 v2（先问后讲）→ 2026-12-04 v3（先备课再写讲义）
 *   → **2026-12-05 v4 诊断式**（做 3 题 → 只补第一个错项那一段 → 变式验过）。
 *
 * 边界（与任务卡 ⑥.1 对齐）：
 *   - 本模块只做**纯逻辑 + 缓存读写**：组装 prompt、调调用方注入的 `chat`、校验结构；
 *     路由与读盘（资料分析 / 知识点网络 / 大纲 / 学习行为 / 题目库）在 `lib/api.js`；
 *   - 缓存落 `学习台/授课缓存/<nodeId>.json`（新目录，**不进 DOC_KEYS**，不进备份包）；
 *   - 零依赖：HTTP 由调用方的 chat 负责，这里只用 node:fs / node:path。
 *
 * 课的 JSON schema（v5：结构同 v4，只是生成侧多了「同章真题」风格锚；前端照它渲染）：
 *   {version:1, schemaVersion:5, nodeId, title, plan, diagnose:{intro, items[3]},
 *    branches[3]{id, forItem, title, screens[2]{title, body, visual, check, retells?}},
 *    variants:{items[2]}, takeaways[], generatedAt, model, fingerprint}
 *
 * 为什么改 v4（用户 2026-12-05 原话）：「如果真要做考核式的话，还不如直接出几道题，
 * 最后根据选择给相应位置的讲义…现在每一页要选两个，然后讲义又臭又长」——
 * 所以 v4 不再是「讲义翻页器」，而是「诊断器」：先做题、只讲错的那一段、再用变式验。
 *
 * ⚠ `list` / `none` 已从可视化白名单**移除**（用户 2026-12-03 点名「4 屏一行公式、3 屏项目符号」是病根）：
 *   遇到这两种直接判错触发重试，不做「警告放行」。
 * ⚠ v4 的 `screens[].body` **≤150 字是硬校验**（超了整份判错、上层重试），不再是提示。
 */

import fs from 'node:fs/promises';
import path from 'node:path';

/** 缓存目录名（相对 `学习台/`）。刻意独立：缓存坏了可重建，不该拖累备份。 */
export const LESSON_DIR_NAME = '授课缓存';
/** schema 版本：进指纹、进缓存；v1~v4 老缓存读到就视为 stale（不删文件）。 */
export const LESSON_SCHEMA_VERSION = 5;
/** 诊断题固定 3 道（用户上限 4 屏的前提：3 题同屏一次判）。 */
export const LESSON_DIAGNOSE_COUNT = 3;
/** 补讲分支固定 3 支（每道诊断题一支），每支 2 屏（换一种讲法）。 */
export const LESSON_BRANCH_COUNT = 3;
export const LESSON_BRANCH_SCREENS = 2;
/** 变式题固定 2 道。 */
export const LESSON_VARIANT_COUNT = 2;
/**
 * 补讲屏正文上限：**≤150 字是硬校验**（任务卡 §三 的核心约束）。
 * 用户抱怨「讲义又臭又长」，v4 的补讲只能讲错的那一段，150 字是「一段」的口径上限。
 */
export const LESSON_BODY_MAX = 150;
/** 正文下限：低于这个字数说明模型在敷衍（不是「讲得短」，是没讲）。 */
export const LESSON_BODY_MIN = 20;
/** 一道题的 explain 上限（≤80 字）；低于下限就是敷衍解析。 */
export const LESSON_EXPLAIN_MAX = 80;
export const LESSON_EXPLAIN_MIN = 15;
/** 结课页 takeaways 上限（≤4 条）。 */
export const LESSON_TAKEAWAY_MAX = 4;
/** 单选题固定几个选项。 */
export const LESSON_CHECK_OPTIONS = 4;
/** 诊断题三种考法：定义 / 条件 / 用法（三条不重复 = 各一条）。 */
export const LESSON_DIAGNOSE_TAGS = ['定义', '条件', '用法'];
/** 题干来源：真题改写 / 资料分析例题 / 自己出。 */
export const LESSON_STEM_SOURCES = ['bank', 'analysis', 'generated'];
/** 从题目库按节点名匹配，最多取几条真题给模型。 */
export const LESSON_BANK_MAX = 3;
/**
 * 同章真题**风格锚**最多取几条（2026-12-06 新增；只学「老师怎么问」，不抄题）。
 * 比候选真题多一条：锚是背景参照，喂 2~3 条就够模型看出问法。
 */
export const LESSON_STYLE_MAX = 3;
/** 每屏「换个说法」最多留几条（用户 2026-12-03 23:41：最多 5 条，超出丢最旧）。 */
export const LESSON_RETELL_KEEP = 5;
/** 默认模型：沿用学习助手那条通道（group/wb，会自动降级）。 */
export const LESSON_MODEL_DEFAULT = 'group/wb';
/**
 * 输出上限。v4 比 v3 小得多（6 屏补讲 + 5 道题），但这条通道是 reasoning 模型：
 * 思考段也计进 `completion_tokens`。实测 12000/20000 都被 `finish_reason=length` 截断，故保持 32000。
 */
export const LESSON_MAX_TOKENS = 32000;
/**
 * 阶段 1（诊断方案）的输出上限。
 * 方案本身只要几百 token，但思考段也计进上限；2026-12-04 实测 4000 会被截断（思考吃掉 3979）。
 */
export const LESSON_PLAN_MAX_TOKENS = 6000;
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
 * 课作者 system prompt（v4：诊断 → 只补错的那一段 → 变式验过）。
 *
 * 用户 2026-12-05 的原话是「直接出几道题，最后根据选择给相应位置的讲义」，
 * 所以这里不再要求「每屏带一个猜想 + 一段长讲义」，而是三件事：
 *   1. 3 道诊断题（定义 / 条件 / 用法 各一），答错才知道该补哪一段；
 *   2. 每道诊断题配 2 屏补讲（**只讲那一段，≤150 字/屏**，两屏换一种讲法）；
 *   3. 2 道变式题验「真的会了」。
 */
const LESSON_SYSTEM_PROMPT = [
  '你是一位给大二学生一对一上课的老师。这一节不是「把详解念一遍」，而是**先诊断、再补课、最后验**：',
  '学生先做 3 道诊断题，你只为**他答错的那一项**准备一段补讲（2 屏），最后用 2 道变式题确认他真的会了。',
  '只输出一个 JSON 对象，不要 Markdown 代码围栏，不要解释，不要寒暄。',
  '',
  '硬性结构（必须逐条满足，缺一条整份作废）：',
  '1. diagnose.items **恰好 3 条**，顺序与给定的 branchPlan 一致，`tag` 必须等于 branchPlan 里对应的 tag（定义/条件/用法，三条不重复）：',
  '   `{"id":"d1","tag":"定义","stemSource":"bank|analysis|generated","stemRef":"…","question":"…","options":["…","…","…","…"],"answer":0,"branch":"b1"}`。',
  '   - options **恰好 4 个**，answer 是 **0 基下标**；',
  '   - `tag=定义` 考「它到底是什么」，`tag=条件` 考「什么时候才成立/适用」，`tag=用法` 考「拿到题该怎么用」——三题不许考同一个侧面；',
  '   - 每题只考材料里真有的东西，题干正面提问（「……是」「……的条件是」「应该先……」），禁止「哪个不对」「不包括」这类负向题干。',
  '2. **题目来源（每题必须标）**：',
  '   - 材料里有「候选真题」：优先把它改写成 4 选 1 —— `stemSource="bank"`、`stemRef="<真题 id>"`，**正确答案必须与真题 answer 一致**；',
  '     干扰项要「看起来像、但能被原文否掉」，禁止「以上都对」「以上都不对」「无法判断」这类送分/送命选项；',
  '   - 材料里有例题（examples）可以借用：`stemSource="analysis"`、`stemRef="examples[i]"` 或 `"pitfalls[i]"`；',
  '   - 两者都没有：自己出，`stemSource="generated"`、`stemRef=""`；**不许把自编题标成 bank**。',
  '   - 材料里还可能有「同章真题（风格锚）」：它**只用来决定「问法与难度」**——看看老师平时怎么问、问几问、要不要算到具体数；',
  '     **不许照抄锚里的题干、不许把锚里的数据搬过来**（那会变成另一道题的影子，不是这个点的题）；本点自己的题照旧按上面三条标 `stemSource`。',
  '3. branches **恰好 3 支**（每个诊断题一支）：`{"id":"b1","forItem":"d1","title":"先说清……","screens":[屏1,屏2]}`。',
  '   - `forItem` 必须是某道诊断题的 id，三支各对一道、不许重复；',
  '   - 每支 `screens` **恰好 2 屏**：第 1 屏讲清这个错项错在哪、正确的说法是什么；第 2 屏**换一种讲法**（换类比、换反例、换推导路径），',
  '     **不许把第 1 屏复述一遍**；两屏合起来也只讲这一段，不许扩成整章。',
  '4. 每屏 `body` **20~150 字**（**严格不超过 150 字，超一个字整份作废**）：只讲这一支对应的那一小段，写清因果或一步推导，',
  '   不许铺陈背景，不许「我们来看……」式的开场水词。用 Markdown 子集（加粗 / 列表 / 表格 / 公式）。',
  '5. 每屏必须有 `visual`，`kind` 只能是 formula|table|diagram|chart|plot（**list 与 none 已禁用**，写了整份作废）：',
  '   - formula：content 只放公式，必须用 $…$ 或 $$…$$；不要用 \\( \\) 或 \\[ \\]；',
  '   - table：content 用 Markdown 表格（含表头与分隔行）；',
  '   - diagram：data = {"nodes":[{"id":"n1","label":"…"}],"edges":[{"from":"n1","to":"n2","label":"…"}]}，节点 2~8 个、边 1~10 条；',
  '   - chart：data = {"type":"bar","labels":["…"],"values":[数字]}，labels 2~8 个且与 values 等长；',
  '   - plot：data = {"points":[[x,y],…],"xLabel":"…","yLabel":"…"}，5~60 个点、x 严格递增；',
  '   - 只画材料里真有的结构或数量关系，**不许为凑图硬编数据**；没有数量关系就用 diagram/formula/table。',
  '6. 每屏必须有 `check`（补讲屏也要落一道小题）：question、options（**恰好 4 个**）、answer（**0 基下标**）、',
  '   `explain` **≤80 字**（讲清对在哪、那三个错各错在哪；短而准，别写小作文）。',
  '7. `variants.items` **恰好 2 条**：同一知识点的**变式**（换数字、换情境、换问法，不许照抄诊断题），',
  '   每条 `{"question":"…","options":["…","…","…","…"],"answer":2,"explain":"…≤80 字…","stemSource":"generated|bank|analysis"}`。',
  '8. `takeaways` 给 2~4 条「上完应该记住」的话（每条 ≤40 字）。',
  '9. **JSON 必须严格合法**（校验的第一步就是 JSON.parse，坏一个引号整份作废）：',
  '   字符串里不要出现英文双引号（要引用就写「」）；表格单元格里不要用英文双引号、不要换行；公式里的反斜杠要成对转义。',
  '',
  '写作要求：',
  '- 补讲的对象是「答错这一题的学生」：开场第一句就直指错法（「把 X 当成 Y 是这里最容易犯的错」），不要先复述题目；',
  '- 150 字里必须有一处「为什么」：为什么错法不成立、或为什么正确说法成立；只给结论的屏不算讲清；',
  '- 公式第一次出现时，紧跟一句人话解释每个符号在算什么；',
  '- 只使用材料里的事实与公式：材料没写的**事实**不要编；讲解、类比、推导可以自己组织，但结论必须落在材料上；',
  '- 中文；不要输出结构以外的任何字段。',
  '',
  '只输出如下形状的 JSON（字段名逐字一致，不要多字段、不要少字段）：',
  '{"version":1,"nodeId":"<给定 id>","title":"这节课的标题",',
  '"diagnose":{"intro":"先做 3 题。我只讲你错的那一段。","items":[{"id":"d1","tag":"定义","stemSource":"bank","stemRef":"q_…",',
  '"question":"……","options":["……","……","……","……"],"answer":0,"branch":"b1"}]},',
  '"branches":[{"id":"b1","forItem":"d1","title":"先说清……","screens":[',
  '{"title":"……≤20 字……","body":"……20~150 字……","visual":{"kind":"diagram","data":{"nodes":[…],"edges":[…]}},',
  '"check":{"question":"……","options":["……","……","……","……"],"answer":1,"explain":"……≤80 字……"}},',
  '{"title":"换一种讲法……","body":"……","visual":{"kind":"formula","content":"$…$"},"check":{…}}]}]},',
  '"variants":{"items":[{"question":"……","options":["……","……","……","……"],"answer":2,"explain":"……","stemSource":"generated"},…]},',
  '"takeaways":["……","……"]}',
].join('\n');

/**
 * 阶段 1（诊断方案）的 system prompt：**只定「考什么、补什么」，不写讲稿**。
 *
 * 3 支各对应哪一类错（定义 / 条件 / 用法）、为什么这个点值得考这一类，是这一步要拍板的事；
 * 阶段 2 照它写题与补讲，结构就不会飘。
 */
const LESSON_PLAN_SYSTEM_PROMPT = [
  '你是一位给大二学生一对一上课的老师。现在**先定诊断方案，不写讲稿**：',
  '这一节要考哪 3 个侧面（定义 / 条件 / 用法），每一类各考什么、为什么它值得考。',
  '只输出一个 JSON 对象，不要 Markdown 代码围栏，不要解释，不要寒暄。',
  '',
  '输出形状（字段名逐字一致，不要多字段、不要少字段）：',
  '{"importance":"core|normal|minor","difficulty":"easy|normal|hard",',
  '"branchPlan":[{"tag":"定义","why":"……≤60 字……"},{"tag":"条件","why":"……"},{"tag":"用法","why":"……"}],',
  '"mustCover":["必须讲到的点"],"canSkip":["可以一句话带过的点"],"rationale":"一句话说明为什么这三类（≤60 字）"}',
  '',
  '硬性要求：',
  '1. `branchPlan` **恰好 3 条**，`tag` 只能是 定义 / 条件 / 用法，且**三条不许重复**（各一条）。',
  '2. 每条 `why` ≤60 字，要说清「学生在这一类上最容易错成什么」——这是阶段 2 写题与补讲的依据，',
  '   不许写「介绍……」「讲解……」这种没有具体错法的空话。',
  '3. `mustCover` 2~6 条、`canSkip` 0~4 条，都从材料里选，不要凑数。',
  '4. 重要性判断必须**说得出依据**，不能只数引用次数：',
  '   - 「重要性信号」里的证据条数、被作业/课件/讲义引用次数只是**参考**；',
  '   - **章首/节首、是后续知识点的前置、材料里反复出现**，这些比引用次数更重要；',
  '   - 引用 0 次但处在章首、后面几节都要用它，就该判 core；反过来，被引用多但只是附录式的枝节，不该判 core。',
  '5. `rationale` ≤60 字，说清「为什么是这三类」（例如「定义与守恒最容易混，用法要靠一道算例才看得出」），不要复述标题。',
  '6. 中文；不要输出 branchPlan 以外的讲稿内容。',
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

/** 负向题干的判据（补讲屏的 check 只允许出现在标题写着「易错辨析」的那一屏）。 */
const NEGATIVE_STEM_RE = /(主要不解决|不解决|不包括|不属于|不正确的是|错误的是|有误的是|不对的是|哪个是错|哪一个是错|哪项不对|哪个不对)/;

/** 选项归一：**恰好 4 个**、去空、截 200 字。诊断题 / 补讲题 / 变式题共用。 */
function normalizeOptions(raw, label) {
  const options = (Array.isArray(raw?.options) ? raw.options : [])
    .map((item) => {
      if (typeof item === 'string') return item.trim();
      if (item !== null && typeof item === 'object') return textOf(item.text ?? item.label ?? item.content);
      return '';
    })
    .filter((item) => item !== '')
    .map((item) => clipText(item, 200));
  if (options.length !== LESSON_CHECK_OPTIONS) {
    return { ok: false, detail: `${label}.options 是 ${options.length} 个（要求恰好 ${LESSON_CHECK_OPTIONS} 个）` };
  }
  return { ok: true, options };
}

/** 正确答案：只认 0 基整数，且不许越界。 */
function normalizeAnswer(raw, optionCount, label) {
  if (!Number.isInteger(raw)) return { ok: false, detail: `${label}.answer 不是整数（必须 0 基下标）` };
  if (raw < 0 || raw >= optionCount) {
    return { ok: false, detail: `${label}.answer=${raw} 越界（应在 0~${optionCount - 1}）` };
  }
  return { ok: true, answer: raw };
}

/**
 * 单选题归一（补讲屏的 check、诊断题、变式题共用）。
 *
 * options 必须**恰好 4 个**；answer 只认 0 基整数；explain 必填且 **≤80 字**（v4 的解析是「一句话」，不是小作文）。
 * `context.title` 用来判负向题干豁免（「易错辨析」屏允许一次）。
 */
function normalizeCheck(raw, context = {}) {
  if (raw === null || typeof raw !== 'object') return { ok: false, detail: 'check 不是对象' };
  const question = clipText(raw.question, 300);
  if (question === '') return { ok: false, detail: 'check.question 为空' };
  if (NEGATIVE_STEM_RE.test(question) && !String(context.title ?? '').includes('易错')) {
    return { ok: false, detail: `check.question 用了负向题干「${question.slice(0, 24)}…」，只有「易错辨析」屏允许负向提问` };
  }
  const optioned = normalizeOptions(raw, 'check');
  if (!optioned.ok) return optioned;
  const answered = normalizeAnswer(raw.answer, optioned.options.length, 'check');
  if (!answered.ok) return answered;
  const explain = clipText(raw.explain ?? raw.reason, 200);
  if (explain === '') return { ok: false, detail: 'check.explain 为空' };
  if (explain.length > LESSON_EXPLAIN_MAX) {
    return { ok: false, detail: `check.explain 有 ${explain.length} 字（上限 ${LESSON_EXPLAIN_MAX} 字：一句话说清对在哪、错在哪）` };
  }
  if (explain.length < LESSON_EXPLAIN_MIN) {
    return { ok: false, detail: `check.explain 只有 ${explain.length} 字（要求 ≥${LESSON_EXPLAIN_MIN} 字，讲清对在哪、干扰项错在哪）` };
  }
  return { ok: true, check: { question, options: optioned.options, answer: answered.answer, explain } };
}

/**
 * 题干来源校验（v4 新增）：**不许把自编题标成真题**。
 *
 * - `bank`：stemRef 必须是候选真题里真有的 id（meta.bankIds 给了就逐个对；一条候选都没有时不许标 bank）；
 * - `analysis`：stemRef 必须写成 `examples[i]` / `pitfalls[i]`，且下标不能超出材料里实际有的条数；
 * - `generated`：自编题，stemRef 可空。
 *
 * `meta` 没给 bankIds / examples / pitfalls 时（老调用、单测）只查形式，不查存在性。
 */
function normalizeStemSource(raw, label, meta) {
  const source = textOf(raw);
  if (!LESSON_STEM_SOURCES.includes(source)) {
    return { ok: false, detail: `${label}.stemSource 是「${source || '（空）'}」（只能是 bank|analysis|generated）` };
  }
  if (source === 'bank') {
    const ref = textOf(meta?.stemRef);
    if (ref === '') return { ok: false, detail: `${label} 标了 bank，但 stemRef 是空的（要写真题的 id）` };
    const ids = Array.isArray(meta?.bankIds) ? meta.bankIds : null;
    if (ids !== null && ids.length === 0) {
      return { ok: false, detail: `${label} 标了 bank，但材料里没有候选真题（这个点必须用 generated）` };
    }
    if (ids !== null && !ids.includes(ref)) {
      return { ok: false, detail: `${label} 的 stemRef「${ref}」不在候选真题里（候选：${ids.join('、')}）` };
    }
    return { ok: true, stemSource: 'bank', stemRef: ref };
  }
  if (source === 'analysis') {
    const ref = textOf(meta?.stemRef);
    const matched = /^(examples|pitfalls)\[(\d+)\]$/.exec(ref);
    if (matched === null) return { ok: false, detail: `${label} 标了 analysis，stemRef 要写成 examples[i] 或 pitfalls[i]（给的是「${ref || '（空）'}」）` };
    const list = matched[1] === 'examples' ? meta?.examples : meta?.pitfalls;
    const index = Number(matched[2]);
    if (Array.isArray(list) && index >= list.length) {
      return { ok: false, detail: `${label} 的 stemRef 指向 ${matched[1]}[${index}]，但材料里只有 ${list.length} 条` };
    }
    return { ok: true, stemSource: 'analysis', stemRef: ref };
  }
  return { ok: true, stemSource: 'generated', stemRef: '' };
}

/** 诊断 3 题：每题 4 个选项、tag 三条不重复、branch 必须指向某一支。 */
function normalizeDiagnose(raw, meta) {
  const itemsRaw = Array.isArray(raw?.items) ? raw.items : [];
  if (itemsRaw.length !== LESSON_DIAGNOSE_COUNT) {
    return { ok: false, detail: `diagnose.items 是 ${itemsRaw.length} 条（要求恰好 ${LESSON_DIAGNOSE_COUNT} 条）` };
  }
  const items = [];
  const ids = new Set();
  const tags = new Set();
  for (let index = 0; index < itemsRaw.length; index += 1) {
    const item = itemsRaw[index];
    const label = `diagnose.items[${index}]`;
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return { ok: false, detail: `${label} 不是对象` };
    const id = textOf(item.id) || `d${index + 1}`;
    if (ids.has(id)) return { ok: false, detail: `诊断题 id 重复：${id}` };
    ids.add(id);
    const tag = textOf(item.tag);
    if (!LESSON_DIAGNOSE_TAGS.includes(tag)) {
      return { ok: false, detail: `第 ${index + 1} 道诊断题的 tag 是「${tag || '（空）'}」（只能是 ${LESSON_DIAGNOSE_TAGS.join('/')}）` };
    }
    if (tags.has(tag)) return { ok: false, detail: `诊断题 tag 重复：两道都考「${tag}」（定义/条件/用法 三条不许重复）` };
    tags.add(tag);
    const stem = normalizeStemSource(item.stemSource, label, {
      stemRef: item.stemRef,
      bankIds: meta?.bankIds,
      examples: meta?.examples,
      pitfalls: meta?.pitfalls,
    });
    if (!stem.ok) return { ok: false, detail: stem.detail };
    const question = clipText(item.question, 300);
    if (question === '') return { ok: false, detail: `${label}.question 为空` };
    const optioned = normalizeOptions(item, label);
    if (!optioned.ok) return { ok: false, detail: optioned.detail };
    const answered = normalizeAnswer(item.answer, optioned.options.length, label);
    if (!answered.ok) return { ok: false, detail: answered.detail };
    items.push({
      id,
      tag,
      stemSource: stem.stemSource,
      stemRef: stem.stemRef,
      question,
      options: optioned.options,
      answer: answered.answer,
      branch: textOf(item.branch) || `b${index + 1}`,
    });
  }
  const intro = clipText(raw?.intro, 200) || '先做 3 题。我只讲你错的那一段。';
  return { ok: true, diagnose: { intro, items } };
}

/** 一支补讲：恰好 2 屏，每屏正文 ≤150 字（硬校验）、必须有 visual 与 check。 */
function normalizeBranch(raw, index, branchId) {
  const label = `branches[${index}]`;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, detail: `${label} 不是对象` };
  const forItem = textOf(raw.forItem);
  if (forItem === '') return { ok: false, detail: `${label} 缺 forItem（要指向某道诊断题的 id）` };
  const title = clipText(raw.title, 60);
  if (title === '') return { ok: false, detail: `${label} 缺 title` };
  const screensRaw = Array.isArray(raw.screens) ? raw.screens : [];
  if (screensRaw.length !== LESSON_BRANCH_SCREENS) {
    return { ok: false, detail: `${label} 有 ${screensRaw.length} 屏（每支必须恰好 ${LESSON_BRANCH_SCREENS} 屏）` };
  }
  const screens = [];
  for (let screenIndex = 0; screenIndex < screensRaw.length; screenIndex += 1) {
    const screen = screensRaw[screenIndex];
    const screenLabel = `第 ${index + 1} 支的第 ${screenIndex + 1} 屏`;
    if (screen === null || typeof screen !== 'object' || Array.isArray(screen)) {
      return { ok: false, detail: `${screenLabel}不是对象` };
    }
    const screenTitle = clipText(screen.title, 40) || `${screenLabel}`;
    const body = clipText(screen.body, 600);
    if (body === '') return { ok: false, detail: `${screenLabel} body 为空` };
    // 本卡的核心约束：≤150 字是**硬校验**，超了整份判错、交给上层重试
    if (body.length > LESSON_BODY_MAX) {
      return { ok: false, detail: `${screenLabel} body 有 ${body.length} 字（上限 ${LESSON_BODY_MAX} 字，超了重试：只讲这一段）` };
    }
    if (body.length < LESSON_BODY_MIN) {
      return { ok: false, detail: `${screenLabel} body 只有 ${body.length} 字（要求 ${LESSON_BODY_MIN}~${LESSON_BODY_MAX} 字，太短就是没讲）` };
    }
    const visual = normalizeVisual(screen.visual);
    if (!visual.ok) return { ok: false, detail: `${screenLabel}：${visual.detail}` };
    const check = normalizeCheck(screen.check, { title: screenTitle });
    if (!check.ok) return { ok: false, detail: `${screenLabel}：${check.detail}` };
    screens.push({ title: screenTitle, body, visual: visual.visual, check: check.check });
  }
  void branchId;
  return { ok: true, branch: { id: branchId, forItem, title, screens } };
}

/** 变式 2 题：答案确定、4 个选项、explain ≤80 字、必须标来源。 */
function normalizeVariants(raw, meta) {
  const itemsRaw = Array.isArray(raw?.items) ? raw.items : [];
  if (itemsRaw.length !== LESSON_VARIANT_COUNT) {
    return { ok: false, detail: `variants.items 是 ${itemsRaw.length} 条（要求恰好 ${LESSON_VARIANT_COUNT} 条）` };
  }
  const items = [];
  for (let index = 0; index < itemsRaw.length; index += 1) {
    const item = itemsRaw[index];
    const label = `variants.items[${index}]`;
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return { ok: false, detail: `${label} 不是对象` };
    const stem = normalizeStemSource(item.stemSource ?? 'generated', label, {
      stemRef: item.stemRef,
      bankIds: meta?.bankIds,
      examples: meta?.examples,
      pitfalls: meta?.pitfalls,
    });
    if (!stem.ok) return { ok: false, detail: stem.detail };
    const checked = normalizeCheck(item, { title: '' });
    if (!checked.ok) return { ok: false, detail: `${label}：${checked.detail}` };
    items.push({ ...checked.check, stemSource: stem.stemSource });
  }
  return { ok: true, variants: { items } };
}

/**
 * 校验并裁剪成固定 schema（v4 诊断式）。
 *
 * 返回 `{ok:true, lesson}` 或 `{ok:false, detail}`。`detail` 是给人看的一句话，
 * 上层（buildLesson）用它拼「重试提示」，测试也直接断言它。
 *
 * 硬校验（不合格就**重试**，不做警告放行）：
 *   诊断 3 题（tag 不重复、每题 4 选项、answer 0..3）；3 支 × 2 屏（body ≤150 字、有 visual 与 check）；
 *   变式 2 题；takeaways ≤4 条。用户实际翻几屏由前端路径函数保证 ≤4。
 */
export function normalizeLesson(raw, meta = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, detail: '输出不是 JSON 对象' };
  }
  const nodeId = textOf(meta.nodeId ?? raw.nodeId);
  if (!LESSON_ID_RE.test(nodeId)) return { ok: false, detail: `nodeId 不合法：${nodeId || '（空）'}` };

  const title = clipText(raw.title, 80);
  if (title === '') return { ok: false, detail: 'title 为空' };

  const diagnosed = normalizeDiagnose(raw.diagnose, meta);
  if (!diagnosed.ok) return { ok: false, detail: diagnosed.detail };

  const branchesRaw = Array.isArray(raw.branches) ? raw.branches : [];
  if (branchesRaw.length !== LESSON_BRANCH_COUNT) {
    return { ok: false, detail: `branches 是 ${branchesRaw.length} 支（要求恰好 ${LESSON_BRANCH_COUNT} 支，每题一支）` };
  }
  // 分支 id 由位置定：b1/b2/b3。诊断题的 branch 必须指向真有的那一支（id 写错就判错，不悄悄改）
  const branchIds = Array.from({ length: LESSON_BRANCH_COUNT }, (_, index) => `b${index + 1}`);
  for (const item of diagnosed.diagnose.items) {
    if (!branchIds.includes(item.branch)) {
      return { ok: false, detail: `诊断题「${item.id}」的 branch 是「${item.branch}」（必须是 ${branchIds.join('/')} 之一）` };
    }
  }
  const branches = [];
  const forItems = new Set();
  for (let index = 0; index < branchesRaw.length; index += 1) {
    const checked = normalizeBranch(branchesRaw[index], index, branchIds[index]);
    if (!checked.ok) return { ok: false, detail: checked.detail };
    if (!diagnosed.diagnose.items.some((item) => item.id === checked.branch.forItem)) {
      return { ok: false, detail: `第 ${index + 1} 支的 forItem「${checked.branch.forItem}」不是任何一道诊断题的 id` };
    }
    if (forItems.has(checked.branch.forItem)) {
      return { ok: false, detail: `有两支都对着诊断题「${checked.branch.forItem}」（每题只能配一支补讲）` };
    }
    forItems.add(checked.branch.forItem);
    branches.push(checked.branch);
  }

  const variantized = normalizeVariants(raw.variants, meta);
  if (!variantized.ok) return { ok: false, detail: variantized.detail };

  const takeaways = (Array.isArray(raw.takeaways) ? raw.takeaways : [])
    .map((item) => clipText(item, 60))
    .filter((item) => item !== '')
    .slice(0, LESSON_TAKEAWAY_MAX);
  if (takeaways.length === 0) return { ok: false, detail: 'takeaways 为空（至少给 1 条，最好 2~4 条）' };

  const lesson = {
    version: 1,
    schemaVersion: LESSON_SCHEMA_VERSION,
    nodeId,
    title,
    diagnose: diagnosed.diagnose,
    branches,
    variants: variantized.variants,
    takeaways,
    generatedAt: textOf(meta.generatedAt) || new Date().toISOString(),
    model: textOf(meta.model) || LESSON_MODEL_DEFAULT,
    fingerprint: textOf(meta.fingerprint),
  };
  // 诊断方案：给了就校验后原样挂上；没给不硬造 —— 缓存读侧会把「没有方案」判 stale
  if (meta.plan !== undefined && meta.plan !== null) {
    const checkedPlan = normalizeLessonPlan(meta.plan);
    if (!checkedPlan.ok) return { ok: false, detail: `诊断方案：${checkedPlan.detail}` };
    lesson.plan = checkedPlan.plan;
  }
  return { ok: true, lesson };
}

/**
 * 从模型输出里抠一个 JSON 对象（两个阶段共用）。
 *
 * 模型常干两件事：套 ```json 围栏；在 JSON 前后加一句「好的，这是结果」。
 * 这里先剥围栏，再从第一个 `{` 起做括号配平（字符串内的括号不算）。
 */
function parseLessonObject(raw) {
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
          return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** 阶段 2 的输出：必须是含 branches 的对象（v4：诊断 + 3 支补讲）。 */
export function extractLessonJson(raw) {
  const parsed = parseLessonObject(raw);
  return parsed !== null && Array.isArray(parsed.branches) ? parsed : null;
}

/**
 * 模型写坏 JSON 时给一句**能照着重写**的说明：错误类型 + 出错附近 40 字。
 *
 * 「不是 JSON」四个字对上模型等于没说 —— 实测两次重试都会在同一处再写坏一遍；
 * 带上位置它才知道「是这张表的引号没闭合」。
 */
function describeJsonBreak(raw) {
  const text = typeof raw === 'string' ? raw : '';
  if (text.trim() === '') return '内容是空的';
  try {
    JSON.parse(text);
    return '能 parse，但没有 branches 数组';
  } catch (error) {
    const message = textOf(error?.message);
    const matched = /position (\d+)/.exec(message);
    if (matched === null) return message === '' ? 'parse 失败' : message;
    const index = Number(matched[1]);
    const around = text.slice(Math.max(0, index - 20), index + 20).replace(/\s+/g, ' ');
    return `${message}；出错处在「…${around}…」`;
  }
}

/** 阶段 1 的输出：必须是含 branchPlan 的对象（讲稿混进来就不算方案）。 */
export function extractLessonPlan(raw) {
  const parsed = parseLessonObject(raw);
  return parsed !== null && Array.isArray(parsed.branchPlan) ? parsed : null;
}

/**
 * 按知识点名去题目库里挑候选真题（v4 新增；纯函数，读盘在 api.js）。
 *
 * 匹配口径（任务卡 §六.3）：`knowledgeNames` 里有一项与该节点 `name` 相等，
 * **大小写 / 空格 / 连字符不敏感**（「无向图的度」与「无向图 的 度」算同一个）。
 * 一题只在库里有题干时才算候选；最多取 3 条，给模型的是截断后的题面 / 答案 / 前两步。
 */
export function selectBankQuestions(questions, nodeName, limit = LESSON_BANK_MAX) {
  const normalize = (value) => String(value ?? '').replace(/[\s\-_·．.]+/g, '').toLowerCase();
  const target = normalize(nodeName);
  if (target === '') return [];
  const list = Array.isArray(questions) ? questions : [];
  const picked = [];
  for (const item of list) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const names = Array.isArray(item.knowledgeNames) ? item.knowledgeNames : [];
    if (!names.some((name) => normalize(name) === target)) continue;
    const prompt = textOf(item.prompt);
    if (prompt === '') continue;
    picked.push({
      id: textOf(item.id),
      no: textOf(item.no),
      prompt: prompt.slice(0, 600),
      answer: textOf(item.answer).slice(0, 400),
      steps: (Array.isArray(item.steps) ? item.steps : []).slice(0, 2).map((step) => clipText(step, 200)),
    });
    if (picked.length >= limit) break;
  }
  return picked;
}

/** 真题 `kind` 与知识点 `evidence[].type` 的对应（作业真题落在「question」证据里）。 */
const STYLE_KIND_EVIDENCE = {
  homework: ['question'],
  exam: ['question', 'exam'],
  quiz: ['question', 'quiz'],
};

/**
 * 挑「同章真题」当风格锚（2026-12-06 新增；纯函数，读盘在 api.js）。
 *
 * 为什么：1441 个知识点里只有 301 个能匹配到自己的真题，其余八成是模型凭感觉出题，
 * 问法不像老师留的作业。同章的真题虽然「不是这个点的题」，但能把「问法 / 难度」锚住。
 *
 * 选法（任务卡 §④A，按优先级）：
 *   1. 先按 `node.courseId` 过滤（节点没写 courseId 就不按科目过滤）；
 *   2. 用 `nodes` 把每条真题的 `knowledgeNames[]` 映射回节点（按 `name` 精确匹配，同名取第一个），
 *      得到这道题落在哪些 `chapter`；
 *   3. 先取 `chapter` 与目标节点相同的题；不够 `limit` 时，再按「同科目 + 题目 `kind` 对应的证据类型
 *      在目标点上真出现过」补；还是补不到就少给——**不许硬凑**；
 *   4. 排除「候选真题」里已经喂过的题（`id` 相同，按 `selectBankQuestions` 同口径算一遍）；
 *   5. 每题只带 `prompt`（截 200 字）+ `steps` 前 2 步（各截 120 字）+ `no` / `homeworkSeq`，
 *      **绝不带 `answer`**（避免模型把真题答案直接搬成干扰项）。
 *
 * 返回 `[{ id, no, homeworkSeq, prompt, steps: [...], chapter }]`，最多 `limit` 条。
 */
export function selectStyleExamples(questions, nodes, node, limit = LESSON_STYLE_MAX) {
  const cap = Number.isInteger(limit) && limit > 0 ? limit : 0;
  if (cap === 0) return [];
  const nodeList = (Array.isArray(nodes) ? nodes : [])
    .filter((item) => item !== null && typeof item === 'object' && !Array.isArray(item));
  const chapterByName = new Map();
  for (const item of nodeList) {
    const name = textOf(item.name);
    if (name === '' || chapterByName.has(name)) continue; // 同名取第一个
    chapterByName.set(name, textOf(item.chapter));
  }
  const nodeName = textOf(node?.name);
  const nodeChapter = textOf(node?.chapter);
  const courseId = textOf(node?.courseId);
  const bankIds = new Set(selectBankQuestions(questions, nodeName).map((item) => item.id));
  const evidenceTypes = new Set((Array.isArray(node?.evidence) ? node.evidence : [])
    .map((item) => textOf(item?.type))
    .filter((type) => type !== ''));
  const sameChapter = [];
  const sameCourse = [];
  for (const item of Array.isArray(questions) ? questions : []) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = textOf(item.id);
    if (id === '' || bankIds.has(id)) continue; // 真题已经单独喂过，不重复
    if (courseId !== '' && textOf(item.courseId) !== courseId) continue; // 只同科目
    const prompt = textOf(item.prompt);
    if (prompt === '') continue;
    const chapters = [];
    for (const name of Array.isArray(item.knowledgeNames) ? item.knowledgeNames : []) {
      const chapter = chapterByName.get(textOf(name));
      if (chapter !== undefined && chapter !== '' && !chapters.includes(chapter)) chapters.push(chapter);
    }
    const entry = {
      id,
      no: textOf(item.no),
      homeworkSeq: Number.isInteger(item.homeworkSeq) ? item.homeworkSeq : null,
      prompt: clipText(prompt, 200),
      steps: (Array.isArray(item.steps) ? item.steps : [])
        .slice(0, 2)
        .map((step) => clipText(step, 120))
        .filter((step) => step !== ''),
      chapter: chapters.length > 0 ? chapters[0] : '',
    };
    if (nodeChapter !== '' && chapters.includes(nodeChapter)) {
      sameChapter.push(entry);
      continue;
    }
    // 兜底只补「题型对得上」的：题目的 kind 对应的证据类型得在目标点上真出现过，否则宁可不给
    const expected = STYLE_KIND_EVIDENCE[textOf(item.kind)] ?? ['question'];
    if (expected.some((type) => evidenceTypes.has(type))) sameCourse.push(entry);
  }
  return [...sameChapter, ...sameCourse].slice(0, cap);
}

/** 给模型看的材料：详解全文为主，公式/易错/例题/候选真题/同章真题风格锚/比方作补充；教学判断用的上下文放最后。 */
function buildLessonMaterial(point, node, course, extraText, context = null, bank = [], styleExamples = []) {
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
  lines.push('');
  lines.push('# 候选真题（按知识点名在题目库里匹配到的；改写规则见 system）');
  const bankList = Array.isArray(bank) ? bank : [];
  if (bankList.length === 0) {
    lines.push('这个点没有真题：全部题目自己出，`stemSource` 必须是 `generated`，**不许标 bank**。');
  } else {
    for (const item of bankList) {
      const no = item.no === '' ? '' : `第 ${item.no} 题 `;
      const steps = Array.isArray(item.steps) ? item.steps.filter((step) => textOf(step) !== '') : [];
      lines.push(`- [${item.id}] ${no}${item.prompt}${item.answer === '' ? '' : `（答案：${item.answer}）`}`
        + `${steps.length === 0 ? '' : `（步骤：${steps.join(' / ')}）`}`);
    }
    lines.push(`改写成 4 选 1 时：stemSource 写 bank、stemRef 写上面方括号里的 id，**正确答案必须与真题答案一致**。`);
  }
  lines.push('');
  lines.push('# 同章真题（风格锚：这些题不是本知识点的题，只用来学「老师怎么问」）');
  const styleList = Array.isArray(styleExamples) ? styleExamples : [];
  if (styleList.length === 0) {
    lines.push('本点附近没有可参考的真题，按教材口径出题。');
  } else {
    for (const item of styleList) {
      const seq = item.homeworkSeq === null || item.homeworkSeq === undefined ? '' : `第 ${item.homeworkSeq} 次作业 `;
      const no = textOf(item.no) === '' ? '' : `第 ${item.no} 题 `;
      const steps = Array.isArray(item.steps) ? item.steps.filter((step) => textOf(step) !== '') : [];
      lines.push(`- ${seq}${no}｜${textOf(item.prompt)}｜${steps.length === 0 ? '（无步骤摘要）' : steps.join(' / ')}`);
    }
    lines.push('只学「问法与难度」：**不许照抄题干、不许把锚里的数据搬过来**；本点自己的题照旧按上面的来源规则标 stemSource。');
  }
  const contextText = composeLessonContextText(context);
  if (contextText !== '') {
    lines.push('');
    lines.push('# 上下文（教学判断用：大纲位置 / 同章邻点 / 重要性信号 / 学生情况）');
    lines.push(contextText);
  }
  return lines.join('\n');
}

/**
 * 把 `context` 摊成给人看的一段（阶段 1 判重要性、定屏数要用；阶段 2 也带着，免得写偏）。
 *
 * 都在材料**末尾**追加：详解是主材料，不能被上下文挤到看不见。
 * `context` 缺字段就少印几行，不做「未标注」占位轰炸。
 */
function composeLessonContextText(context) {
  if (context === null || typeof context !== 'object' || Array.isArray(context)) return '';
  const lines = [];
  const outline = context.outline !== null && typeof context.outline === 'object' ? context.outline : null;
  if (outline !== null) {
    const chapter = textOf(outline.chapterTitle);
    const section = textOf(outline.sectionTitle);
    // 章号可能是数字（12）也可能是字符串（"12"），别让 textOf 把数字吃掉
    const chapterNo = outline.chapterNo === undefined || outline.chapterNo === null ? '' : String(outline.chapterNo).trim();
    const sectionNo = outline.sectionNo === undefined || outline.sectionNo === null ? '' : String(outline.sectionNo).trim();
    const position = [
      chapter === '' ? '' : `第 ${chapterNo || '?'} 章 ${chapter}`,
      section === '' ? '' : `第 ${sectionNo || '?'} 节 ${section}`,
    ].filter((item) => item !== '').join(' · ');
    if (position !== '') {
      const sectionIndex = Number.isInteger(outline.sectionIndex) ? outline.sectionIndex : null;
      const sectionCount = Number.isInteger(outline.sectionCount) ? outline.sectionCount : null;
      const where = (sectionIndex !== null && sectionCount !== null && sectionCount > 0)
        ? `（本章第 ${sectionIndex}/${sectionCount} 节${outline.isChapterFirst === true ? '，章首' : ''}${outline.isSectionFirst === true ? '，节首' : ''}）`
        : '';
      lines.push(`大纲位置：${position}${where}`);
    }
    const pointsInSection = Number.isInteger(outline.pointsInSection) ? outline.pointsInSection : null;
    if (pointsInSection !== null) lines.push(`本节同级知识点：${pointsInSection} 个`);
  }
  const siblings = (Array.isArray(context.siblings) ? context.siblings : []).map((item) => textOf(item)).filter((item) => item !== '');
  if (siblings.length > 0) lines.push(`同章其它点（前后在讲什么）：${siblings.slice(0, 12).join('、')}`);

  const signals = context.importanceSignals !== null && typeof context.importanceSignals === 'object'
    ? context.importanceSignals
    : null;
  if (signals !== null) {
    const parts = [];
    if (Number.isInteger(signals.evidenceCount)) parts.push(`证据 ${signals.evidenceCount} 条`);
    if (typeof signals.marked === 'boolean') parts.push(`标星 ${signals.marked ? '是' : '否'}`);
    if (typeof signals.mastery === 'number' && Number.isFinite(signals.mastery)) parts.push(`掌握度 ${signals.mastery}/5`);
    for (const [key, label] of [['homeworkRefs', '作业'], ['pptRefs', '课件'], ['lectureRefs', '讲义']]) {
      if (Number.isInteger(signals[key])) parts.push(`被${label}引用 ${signals[key]} 次`);
    }
    if (parts.length > 0) lines.push(`重要性信号：${parts.join('、')}`);
  }

  const learner = context.learner !== null && typeof context.learner === 'object' ? context.learner : null;
  if (learner !== null) {
    if (learner.learned === false) {
      lines.push('学生情况：这个点还没学过（没打开过）');
    } else {
      const parts = [];
      if (Number.isInteger(learner.visitCount)) parts.push(`打开 ${learner.visitCount} 次`);
      if (textOf(learner.lastLearnedAt) !== '') parts.push(`最近一次 ${textOf(learner.lastLearnedAt)}`);
      if (typeof learner.totalMinutes === 'number' && Number.isFinite(learner.totalMinutes)) parts.push(`累计 ${learner.totalMinutes} 分钟`);
      if (parts.length > 0) lines.push(`学生情况：学过（${parts.join('、')}）`);
    }
  }
  return lines.join('\n');
}

/** 诊断方案里 importance / difficulty 的白名单。 */
const PLAN_IMPORTANCE = ['core', 'normal', 'minor'];
const PLAN_DIFFICULTY = ['easy', 'normal', 'hard'];

/**
 * 校验并裁剪**阶段 1 的诊断方案**（v4）。
 *
 * 只做结构校验（形状对不对、branchPlan 三条齐不齐），**不替模型做教学判断**：
 * 哪一类该考什么，是模型的活；这里只拦「没给方案 / 方案自相矛盾」。
 */
export function normalizeLessonPlan(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, detail: '诊断方案不是 JSON 对象' };
  }
  const branchRaw = Array.isArray(raw.branchPlan) ? raw.branchPlan : [];
  if (branchRaw.length !== LESSON_BRANCH_COUNT) {
    return { ok: false, detail: `方案的 branchPlan 有 ${branchRaw.length} 条（要求恰好 ${LESSON_BRANCH_COUNT} 条：定义/条件/用法 各一条）` };
  }
  const branchPlan = [];
  const tags = new Set();
  for (let index = 0; index < branchRaw.length; index += 1) {
    const item = branchRaw[index];
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, detail: `方案的 branchPlan 第 ${index + 1} 条不是对象` };
    }
    const tag = textOf(item.tag);
    if (!LESSON_DIAGNOSE_TAGS.includes(tag)) {
      return { ok: false, detail: `方案的 branchPlan 第 ${index + 1} 条 tag 是「${tag || '（空）'}」（只能是 ${LESSON_DIAGNOSE_TAGS.join('/')}）` };
    }
    if (tags.has(tag)) return { ok: false, detail: `方案的 branchPlan 里「${tag}」重复了（定义/条件/用法 三条不许重复）` };
    tags.add(tag);
    const why = clipText(item.why, 120);
    if (why === '') return { ok: false, detail: `方案的 branchPlan 第 ${index + 1} 条缺 why（要写学生在这一类上最容易错成什么）` };
    branchPlan.push({ tag, why });
  }
  const importanceRaw = textOf(raw.importance);
  const importance = PLAN_IMPORTANCE.includes(importanceRaw) ? importanceRaw : 'normal';
  const difficultyRaw = textOf(raw.difficulty);
  const difficulty = PLAN_DIFFICULTY.includes(difficultyRaw) ? difficultyRaw : 'normal';
  const mustCover = (Array.isArray(raw.mustCover) ? raw.mustCover : [])
    .map((item) => clipText(item, 80)).filter((item) => item !== '').slice(0, 6);
  const canSkip = (Array.isArray(raw.canSkip) ? raw.canSkip : [])
    .map((item) => clipText(item, 80)).filter((item) => item !== '').slice(0, 4);
  const rationale = clipText(raw.rationale, 60);
  if (rationale === '') return { ok: false, detail: '方案的 rationale 为空（要一句话说明为什么是这三类）' };
  return {
    ok: true,
    plan: { importance, difficulty, branchPlan, mustCover, canSkip, rationale },
  };
}

/** 阶段 1 的 messages：只喂材料，要一份诊断方案，不要讲稿。 */
export function composeLessonPlanMessages({ point, node, course, extraText, context, bank, styleExamples } = {}) {
  return [
    { role: 'system', content: LESSON_PLAN_SYSTEM_PROMPT },
    { role: 'user', content: buildLessonMaterial(point, node, course, extraText, context, bank, styleExamples) },
  ];
}

/**
 * 阶段 2 的 messages：材料 + **原样**贴上的诊断方案 + 照方案写的要求。
 *
 * 方案是 JSON 原文贴进去的（不重述、不改写成口诀），模型照着写才不容易走形。
 */
export function composeLessonMessages({ point, node, course, extraText, context, plan, bank, styleExamples } = {}) {
  const planText = `${JSON.stringify(plan ?? {}, null, 2)}`;
  const rules = [
    '',
    '# 诊断方案（已定稿，严格照它写）',
    planText,
    '',
    '写作要求：',
    `- 诊断题就 ${LESSON_DIAGNOSE_COUNT} 道，按 branchPlan 的顺序考 ${LESSON_DIAGNOSE_TAGS.join(' / ')}，tag 必须与方案一致、三条不重复；`,
    `- 补讲就 ${LESSON_BRANCH_COUNT} 支 × ${LESSON_BRANCH_SCREENS} 屏：第 i 支对着第 i 道诊断题（forItem=该题 id），`,
    '  两屏要「换一种讲法」，不许复述同一段；只讲这一支对应的那一段，不许扩成整章；',
    `- 每屏正文 ${LESSON_BODY_MIN}~${LESSON_BODY_MAX} 字，**超过 ${LESSON_BODY_MAX} 字整份作废**（这是这一版最硬的一条）；`,
    '- 每屏必须有 visual（formula|table|diagram|chart|plot，list/none 已禁用）与 check（4 个选项、answer 0 基、explain ≤80 字）；',
    '- branchPlan 的 why 就是补讲的靶子：那一屏要直指这个错法，别写泛泛的科普；',
    '- mustCover 里的点每一条都要在诊断题或补讲里讲到；canSkip 里的点最多一句话带过；',
    `- 变式题 ${LESSON_VARIANT_COUNT} 道：换数字 / 换情境 / 换问法，不许照抄诊断题。`,
  ];
  return [
    { role: 'system', content: LESSON_SYSTEM_PROMPT },
    {
      role: 'user',
      content: [buildLessonMaterial(point, node, course, extraText, context, bank, styleExamples), ...rules].join('\n'),
    },
  ];
}

/**
 * 组装 prompt → 调模型 → 校验 → 不过重试一次。
 *
 * v4（2026-12-05）：仍是**两段式**——阶段 1 定诊断方案（三个侧面各考什么），
 * 阶段 2 照方案写「3 题诊断 + 3 支补讲 + 2 道变式」。两段都在本函数里跑完，对外仍只有一个 `/lesson/build`。
 *
 * `questions` 是题目库（`题目.json` 的 questions 数组），由 api.js 读盘后传入；
 * 这里只按节点名匹配候选真题（最多 3 条），命中 0 条就明确告诉模型「全用 generated」。
 *
 * v5（2026-12-06）：另传 `nodes`（知识点网络节点数组），用它挑「同章真题」风格锚
 * （`selectStyleExamples`，最多 3 条）——本点没有真题时，靠同章真题把「问法」锚住。
 * 传空数组就是「没有样例」，prompt 里写「本点附近没有可参考的真题，按教材口径出题」。
 *
 * `chat` 由调用方注入（生产是 callMagpie，测试是假桩），签名与 `/assistant/reply` 一致：
 * `({messages, temperature, maxTokens}) => Promise<{ok?, content?}>`。
 *
 * 返回：
 *   `{ok:true, lesson, attempts, planAttempts}`；
 *   `{ok:false, error:'lesson-unavailable'|'lesson-invalid'|'lesson-no-chat'|'lesson-bad-point'|'lesson-truncated', detail}`
 */
export async function buildLesson({ point, node, course, extraText, context, questions, nodes, chat, nowIso } = {}) {
  if (point === null || point === undefined || typeof point !== 'object') {
    return { ok: false, error: 'lesson-bad-point', detail: '没有可用的知识点详解' };
  }
  if (typeof chat !== 'function') {
    return { ok: false, error: 'lesson-no-chat', detail: '没有注入模型通道' };
  }
  const fingerprint = lessonFingerprint(point);
  // 候选真题：按节点名去题目库的 knowledgeNames 里匹配，最多 3 条（命中 0 条也照实传空）
  const bank = selectBankQuestions(questions, textOf(node?.name) || textOf(point?.title));
  // 同章真题风格锚：本点没有真题时（占八成）用同章的题把「问法」锚住；已在 bank 里的不重复（最多 3 条）
  const styleExamples = selectStyleExamples(questions, nodes, node);
  const planMessages = composeLessonPlanMessages({ point, node, course, extraText, context, bank, styleExamples });

  // ---- 阶段 1：诊断方案（只给 6000 token，方案不该写成长篇） ----
  let plan = null;
  let planDetail = '模型没有返回可解析的诊断方案';
  let planCalls = 0;
  for (let attempt = 0; attempt < 2 && plan === null; attempt += 1) {
    const messages = attempt === 0
      ? planMessages
      : [
        ...planMessages,
        {
          role: 'user',
          content: `上一次的诊断方案没通过校验：${planDetail}。请重新输出**方案 JSON**（不要讲稿）：`
            + `branchPlan 必须恰好 ${LESSON_BRANCH_COUNT} 条、tag 只能是 定义/条件/用法 且三条不重复、每条 why ≤60 字（写清学生最容易错成什么）、`
            + 'importance 只能是 core|normal|minor、difficulty 只能是 easy|normal|hard、rationale ≤60 字且说清为什么是这三类。',
        },
      ];
    planCalls += 1;
    const sent = await chat({
      messages,
      temperature: LESSON_TEMPERATURE,
      maxTokens: LESSON_PLAN_MAX_TOKENS,
    });
    if (sent === null || sent === undefined || sent.ok === false) {
      return {
        ok: false,
        error: textOf(sent?.error) || 'lesson-unavailable',
        detail: textOf(sent?.detail) || '模型通道没通（超时 / 限流 / 网络）',
      };
    }
    if (textOf(sent.finishReason) === 'length') {
      planDetail = `备课方案被截断（max_tokens=${LESSON_PLAN_MAX_TOKENS}），方案不该写这么长`;
      continue;
    }
    const content = typeof sent.content === 'string' ? sent.content : '';
    if (content.trim() === '') {
      planDetail = '模型返回空内容';
      continue;
    }
    const parsed = extractLessonPlan(content);
    if (parsed === null) {
      planDetail = '输出不是含 branchPlan 的诊断方案 JSON';
      continue;
    }
    const normalized = normalizeLessonPlan(parsed);
    if (!normalized.ok) {
      planDetail = normalized.detail;
      continue;
    }
    plan = normalized.plan;
  }
  if (plan === null) {
    return { ok: false, error: 'lesson-invalid', detail: `诊断方案没写出来：${planDetail}` };
  }

  // ---- 阶段 2：照方案写讲义 ----
  const baseMessages = composeLessonMessages({ point, node, course, extraText, context, plan, bank, styleExamples });
  let lastDetail = '模型没有返回可解析的 JSON';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const messages = attempt === 0
      ? baseMessages
      : [
        ...baseMessages,
        {
          role: 'user',
          content: `上一次输出没通过结构校验：${lastDetail}。请重新输出完整 JSON：`
            + `diagnose.items 恰好 ${LESSON_DIAGNOSE_COUNT} 条（tag 按 ${LESSON_DIAGNOSE_TAGS.join('/')} 各一条、不重复，每题 4 个选项、answer 0 基）、`
            + `branches 恰好 ${LESSON_BRANCH_COUNT} 支、每支 screens 恰好 ${LESSON_BRANCH_SCREENS} 屏、forItem 指向对应诊断题的 id；`
            + `**每屏 body ${LESSON_BODY_MIN}~${LESSON_BODY_MAX} 字，超过 ${LESSON_BODY_MAX} 字整份作废**；`
            + 'visual 只能是 formula|table|diagram|chart|plot（list/none 已禁用），每屏都要有 visual 与 check（explain ≤80 字）；'
            + `variants.items 恰好 ${LESSON_VARIANT_COUNT} 条、每题 4 个选项、explain ≤80 字；takeaways 2~4 条；`
            + '标 bank 的题 stemRef 必须是候选真题里真有的 id、答案必须与真题答案一致（没有候选真题就全部写 generated）；'
            + '**JSON 必须严格合法**（字符串里别出现英文双引号、表格单元格别换行、引号与括号都要成对），不要输出任何解释。',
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
      // 把 JSON.parse 的报错位置带给模型：只说「不是 JSON」它下轮还是瞎猜
      lastDetail = `输出不是含 branches 的 JSON 对象（${describeJsonBreak(content)}）`;
      continue;
    }
    const normalized = normalizeLesson(parsed, {
      nodeId: textOf(node?.id) || textOf(point?.id),
      fingerprint,
      generatedAt: nowIso,
      model: textOf(sent.model),
      // 题干来源要落地：bank 题只能指向候选真题里的 id，analysis 题只能指向真有的例题/易错
      bankIds: bank.map((item) => item.id).filter((id) => id !== ''),
      examples: point.examples,
      pitfalls: point.pitfalls,
      // 方案随课一起落缓存（同生同灭，不单独立指纹）
      plan,
    });
    if (normalized.ok) {
      return {
        ok: true,
        lesson: normalized.lesson,
        attempts: planCalls + attempt + 1,
        planAttempts: planCalls,
      };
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

/** 一道单选题的结构自检（缓存读侧与写侧共用，不比文字、只看形状）。 */
function looksLikeQuestion(item) {
  return item !== null && typeof item === 'object'
    && Array.isArray(item.options)
    && item.options.length === LESSON_CHECK_OPTIONS
    && Number.isInteger(item.answer)
    && item.answer >= 0
    && item.answer < item.options.length;
}

/**
 * 只读检查：缓存里那份课是不是还能直接给前端渲染（v4 口径）。
 *
 * v4 = 诊断 3 题 + 3 支 × 2 屏补讲 + 变式 2 题；补讲屏 body 仍守 ≤150 字
 * （手改过的文件把正文写长了，就当 corrupt，重生成一次）。
 */
function looksLikeLesson(lesson) {
  if (lesson === null || typeof lesson !== 'object') return false;
  if (lesson.schemaVersion !== LESSON_SCHEMA_VERSION) return false;
  const items = Array.isArray(lesson?.diagnose?.items) ? lesson.diagnose.items : [];
  if (items.length !== LESSON_DIAGNOSE_COUNT || !items.every(looksLikeQuestion)) return false;
  const branches = Array.isArray(lesson.branches) ? lesson.branches : [];
  if (branches.length !== LESSON_BRANCH_COUNT) return false;
  const screensOk = branches.every((branch) => {
    const screens = Array.isArray(branch?.screens) ? branch.screens : [];
    return screens.length === LESSON_BRANCH_SCREENS && screens.every((screen) => screen !== null
      && typeof screen === 'object'
      && typeof screen.body === 'string'
      && screen.body.trim() !== ''
      && screen.body.length <= LESSON_BODY_MAX
      && looksLikeQuestion(screen.check));
  });
  if (!screensOk) return false;
  const variants = Array.isArray(lesson?.variants?.items) ? lesson.variants.items : [];
  if (variants.length !== LESSON_VARIANT_COUNT || !variants.every(looksLikeQuestion)) return false;
  return Array.isArray(lesson.takeaways) && lesson.takeaways.length <= LESSON_TAKEAWAY_MAX;
}

/**
 * v4 的「补讲屏」摊平成一维数组（分支顺序 × 屏序），给 `/lesson/retell` 的 `screenIndex` 用。
 *
 * v3 的课只有一条 `screens`；v4 把 6 屏藏在 3 支里，前端只走其中一支、但缓存里 6 屏都在，
 * 所以「第几屏」必须是全课摊平后的序号（b1 两屏 = 0/1，b2 = 2/3，b3 = 4/5）。
 * 返回的是**引用**（不是拷贝）：`appendLessonRetell` 直接就地改，其余字段原样。
 */
export function lessonTeachScreens(lesson) {
  const out = [];
  const branches = Array.isArray(lesson?.branches) ? lesson.branches : [];
  branches.forEach((branch, branchIndex) => {
    const screens = Array.isArray(branch?.screens) ? branch.screens : [];
    screens.forEach((screen, screenIndex) => {
      if (screen !== null && typeof screen === 'object') {
        out.push({ branchIndex, screenIndex, branchId: textOf(branch?.id) || `b${branchIndex + 1}`, round: screenIndex + 1, screen });
      }
    });
  });
  return out;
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
    // 结构先判「坏没坏」：屏数/题目缺字段是 corrupt，不是「旧」
    if (!looksLikeLesson(lesson)) return { status: 'corrupt' };
    // v4 的课必须带诊断方案（branchPlan 三条）；没有方案的课（老缓存 / 手改过的文件）也算 stale，不删、不拿来上课
    if (!normalizeLessonPlan(lesson.plan).ok) return { status: 'stale', lesson, updatedAt };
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
 * 四条纪律（v4 起 `index` 是**补讲屏摊平后的序号**，见 `lessonTeachScreens`）：
 *   1. 只往那一屏的 `retells` 里加一条，**其余字段一个都不许丢**（读写都保留原始对象）；
 *   2. 每屏只留最近 5 条，超出丢最旧；
 *   3. 仍是 `writeLesson` 那套原子写（临时文件 + rename），写完回读校验一次；
 *   4. 屏号越界 / 空正文一律拒写，不顺手建空数组。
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
  if (lesson === null || typeof lesson !== 'object') return { ok: false, reason: 'corrupt' };
  const flat = lessonTeachScreens(lesson);
  if (flat.length === 0) return { ok: false, reason: 'corrupt' };
  const slot = flat[index];
  if (slot === undefined) return { ok: false, reason: 'bad-index' };
  const screen = slot.screen;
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
  // 只动这一屏的 retells（写回它原来在 branches[b].screens[s] 的位置），其余屏 / 其余字段原样带着走
  lesson.branches[slot.branchIndex].screens[slot.screenIndex] = { ...screen, retells };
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
    const writtenFlat = lessonTeachScreens(written?.lesson);
    const writtenScreen = writtenFlat[index]?.screen;
    if (writtenFlat.length !== flat.length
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
