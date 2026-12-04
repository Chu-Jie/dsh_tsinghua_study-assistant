/**
 * 「上课」：按知识点生成一节课（2026-12-02 C 路线第一版；2026-12-03 内容升级 v2；
 * 2026-12-04 授课 v3 —— 先出备课方案，再照方案写讲义）。
 *
 * 边界（与任务卡 ⑥.1 对齐）：
 *   - 本模块只做**纯逻辑 + 缓存读写**：组装 prompt、调调用方注入的 `chat`、校验结构；
 *     路由与读盘（资料分析 / 知识点网络 / 大纲 / 学习行为）在 `lib/api.js`；
 *   - 缓存落 `学习台/授课缓存/<nodeId>.json`（新目录，**不进 DOC_KEYS**，不进备份包）；
 *   - 零依赖：HTTP 由调用方的 chat 负责，这里只用 node:fs / node:path。
 *
 * 课的 JSON schema（v3，前端照它渲染）：
 *   {version:1, schemaVersion:3, nodeId, title, goals[], plan, screens[{title, ask?, body, visual, check, retells?}],
 *    summary, generatedAt, model, fingerprint, retellsUpdatedAt?}
 * 其中 screens 5~16 屏（**几屏由模型的备课方案定**，不是固定 12）；每屏必须有 check（**恰好 4 个选项**，answer 是 0 基下标）；
 * 带 `ask`（先问后讲）与真图（diagram/chart/plot）的屏数随屏数缩放（见 lessonMinAskScreens / lessonMinVisualScreens）。
 *
 * ⚠ `list` / `none` 已从白名单**移除**（用户 2026-12-03 明确点名「4 屏一行公式、3 屏项目符号」是病根）：
 *   遇到这两种直接判错触发重试，不做「警告放行」。
 */

import fs from 'node:fs/promises';
import path from 'node:path';

/** 缓存目录名（相对 `学习台/`）。刻意独立：缓存坏了可重建，不该拖累备份。 */
export const LESSON_DIR_NAME = '授课缓存';
/**
 * 一节课最少 / 最多多少屏。
 * v3（2026-12-04 用户拍板「12 确实太多了，模型应该自行判断出几屏，宁缺毋滥」）：
 * 屏数由模型按内容定，硬校验只保 5 屏下限与 16 屏上限，具体几屏看备课方案。
 */
export const LESSON_MIN_SCREENS = 5;
export const LESSON_MAX_SCREENS = 16;
/** schema 版本：进指纹、进缓存；v2/v1 老缓存读到就视为 stale（不删文件）。 */
export const LESSON_SCHEMA_VERSION = 3;
/** 每屏讲稿字数：prompt 口径 200~450；校验留一个宽容下限，别把稍短但讲透的屏判死。 */
export const LESSON_BODY_HINT_MIN = 200;
export const LESSON_BODY_HINT_MAX = 450;
export const LESSON_BODY_FLOOR = 150;
/** 全课正文合计上限（屏数降下来，字数也不许无限涨）。 */
export const LESSON_TOTAL_BODY_MAX = 5000;

/**
 * 带 `ask`（先问后讲）的屏至少几屏：**随屏数缩放**。
 * 5 屏 → 2 屏、9 屏 → 3 屏、12 屏 → 4 屏。写死 4 会让 5 屏的课永远配不平。
 */
export function lessonMinAskScreens(screenCount) {
  const count = Number.isFinite(screenCount) ? Math.max(0, Math.floor(screenCount)) : 0;
  return Math.max(2, Math.ceil(count / 3));
}

/**
 * 真图（diagram/chart/plot）至少几屏：**随屏数缩放**。
 * 5 屏 → 3 屏、12 屏 → 6 屏；同样不能让「至少 3 屏」把短课卡死。
 */
export function lessonMinVisualScreens(screenCount) {
  const count = Number.isFinite(screenCount) ? Math.max(0, Math.floor(screenCount)) : 0;
  return Math.max(2, Math.ceil(count / 2));
}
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
/**
 * 阶段 1（备课方案）的输出上限。
 *
 * 方案本身只要几百 token，但这个通道是 reasoning 模型，思考段也计进 `completion_tokens`。
 * 2026-12-04 实测 4000 时「无向图的度」那一节思考吃掉 3979、正文只挤出 73 个字符，
 * 直接被 `finish_reason=length` 截断，白白多跑一轮重试（每次多花十几秒）。给 6000 留余量。
 * 也别照搬 32000：那是给十几屏正文的，方案用不上，只会把时间耗在思考上。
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
 * 课作者 system prompt（v2：先问后讲 / 真图 / 4 选项 / ≥40 字解析）。
 *
 * 教学法参考 `dsh-vibe-learning` v0.5.1（MIT）的 course-authoring 规范：
 * 「幻灯片式逐页讲学 + 每页必须可视化 + 页间连贯叙事 + 页内即时小题」。
 * v1 的病根是「把详解切成 8 段 + 每段配一个项目符号/一行公式」——结构合法但没灵魂；
 * v2 把「推导过程、先问后讲、真图、误区干扰项」写死成可校验的硬要求。
 */
const LESSON_SYSTEM_PROMPT = [
  '你是一位给大二学生一对一上课的老师。你要把一个知识点备成一节短课（5~16 屏，具体几屏由你按内容定），',
  '目标不是「把详解分段念一遍」，而是**带着学生一步步推出来**：该抛问题的地方先让他猜，再讲清为什么，',
  '最后落一道小题确认他真的会了。',
  '只输出一个 JSON 对象，不要 Markdown 代码围栏，不要解释，不要寒暄。',
  '',
  '硬性结构（必须逐条满足，缺一条整份作废）：',
  '1. screens **严格按给定的备课方案写**：方案里 screens 是几就写几屏，第 i 屏对应 outline[i]，',
  '   该屏的 goal 与 mustDo 都要落到实处（derive 要出现推导步骤、numbers 要带具体数字算一遍、contrast 要把两边摆出来比）。',
  '   方案已经替你做过取舍（宁缺毋滥），**不许自己加屏、减屏或合并屏**；屏数少不等于写少，每屏都要写透。',
  '2. 每屏 body 是 200~450 字的中文讲稿（**严格不超过 450 字**），用 Markdown 子集（标题/列表/表格/加粗/公式）。',
  '   要写推导与因果，不许只下结论、不许空话；一屏只讲一件事，但这件事要讲完整。全课正文合计不超过 5000 字。',
  '3. 带 ask（先问后讲）的屏：至少 ceil(屏数/3) 屏，且不少于 2 屏。ask = {"question":"…","options":["…","…","…"],"hint":"…"}。',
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
  '5. 真图（diagram/chart/plot）只画材料里真有的结构或数量关系，**不许为凑图硬编数据**：',
  '   - 材料里出现**数量关系**（正比、随…增大/减小、分布、占比、随 n 变化）时，用一屏 chart 或 plot 把它画出来；',
  '     有公式表达的，优先用 plot（给 8~20 个采样点）。diagram 只用来画结构/流程/关系，不要拿它代替曲线。',
  '     公式是线性/正比关系时（「度和 = 2m」「d = d⁺ + d⁻」这类），plot 出来的就是一条直线：x 取几个 m 值、y 取对应结果，这不算编数据。',
  '   - 材料里没有数量关系，就不要编一组数字去画条形图；那一屏改用 diagram 画结构/因果链，或用 formula/table。',
  '   - 整节课用 diagram/chart/plot 的屏至少 ceil(屏数/2) 屏、且不少于 2 屏；但「至少」不能靠编数据满足：',
  '     数量关系撑不起 chart/plot 时，用 diagram 画这一屏的结构或因果链（diagram 也计入真图），不要编一组假数字。',
  '6. 每屏必须有 check（一道答案确定的单选题）：question、options（**恰好 4 个**）、answer（**0 基下标**，0 表示第一个选项）、explain（**至少 40 字**，讲清为什么对、那三个错各错在哪）。',
  '7. 三个错误选项必须各对应一个真实误区：优先取材于材料里的「常见易错」；材料没列就写学生最常见的三种错法。不许用「以上都对」「以上都不对」凑数。',
  '8. 题干默认正面提问（「……是因为」「……应该等于」「……的条件是」）。禁止「主要不解决」「哪个是错的」「不包括」这类负向题干；只有标题里写明「易错辨析」的那一屏可以用一次。',
  '9. 正确答案的位置（answer 的 0~3）不许连续三屏相同，要打散。',
  '10. 题目只考本屏已经讲过的内容；题干和选项都不能提前泄露答案，也不能把正确选项写得明显更长/更完整。',
  '11. summary.takeaways 给 2~4 条「上完应该记住」的话；summary.nextNodes 给 0~3 个后续知识点 id（没有就给空数组）。',
  '12. **JSON 必须严格合法**（校验的第一步就是 JSON.parse，坏一个引号整份作废）：',
  '   字符串里不要出现英文双引号（要引用就写「」）；表格单元格里不要用英文双引号、不要换行；',
  '   公式里的反斜杠要成对转义；写完自己数一遍引号是否成对、每个 [ { 是否都有闭合。',
  '',
  '叙事要求：',
  '- 第 1 屏回答「为什么学这个、它解决什么问题、学完能做什么」，不要一上来甩定义；',
  '- 开场之后用连续 2~3 屏做一段完整推导，中间不许跳步：先给现象/问题 → 提出猜想 → 用材料里的事实验证 → 得结论；这几屏要能连着读下来；',
  '- 只有确实需要收口时才插一屏「小结 + 容易踩的坑」，**整课最多一屏**，不要每几屏就回顾一次；',
  '- 最后一屏收束成一张「判断/解题流程」，写成一步一步能照着做的步骤；内容撑不起流程时，收在最关键的一条结论上；',
  '- 公式第一次出现时，紧跟一句人话解释每个符号在算什么；',
  '- 只使用下面材料里的事实与公式：材料没写的**事实**不要编；讲解、类比、推导过程可以自己组织，但结论必须落在材料上。拿不准就讲保守结论并标明「这里只记结论」。',
  '',
  '只输出如下形状的 JSON（字段名逐字一致，不要多字段、不要少字段）：',
  '{"version":1,"nodeId":"<给定 id>","title":"这节课的标题","goals":["上完这一节你应该能……"],',
  '"screens":[{"title":"第 1 屏｜为什么……","ask":{"question":"……","options":["……","……","……"],"hint":"……"},',
  '"body":"……（200~450 字，带推导）","visual":{"kind":"diagram","data":{"nodes":[{"id":"n1","label":"……"}],"edges":[{"from":"n1","to":"n2","label":"……"}]}},',
  '"check":{"question":"……","options":["……","……","……","……"],"answer":0,"explain":"……（≥40 字）"}}],',
  '"summary":{"takeaways":["……"],"nextNodes":["k_……"]}}',
].join('\n');

/**
 * 阶段 1（2026-12-04 授课 v3）的 system prompt：**先备课、不写讲稿**。
 *
 * 用户原话「对知识点的重要性也没有分析，只是单纯按照脚本输出」——这一段就是把「分析」显式拆出来：
 * 判断重要性/难度 → 定屏数 → 每屏的验收目标与必须动作。屏数在这里就定死，阶段 2 只负责照写。
 */
const LESSON_PLAN_SYSTEM_PROMPT = [
  '你是一位给大二学生一对一上课的老师。现在**先备课，不写讲稿**：判断这个知识点值多少屏、每屏讲什么、哪里必须动笔算。',
  '只输出一个 JSON 对象，不要 Markdown 代码围栏，不要解释，不要寒暄。',
  '',
  '输出形状（字段名逐字一致，不要多字段、不要少字段）：',
  '{"importance":"core|normal|minor","difficulty":"easy|normal|hard","screens":6,',
  '"outline":[{"title":"第 1 屏｜为什么先学电荷","goal":"本屏结束时学生能说出……","mustDo":"derive|numbers|contrast|none"}],',
  '"mustCover":["必须讲的点"],"canSkip":["可以一句话带过的点"],"rationale":"一句话说明为什么是 6 屏（≤60 字）"}',
  '',
  '硬性要求：',
  '1. screens 是 **5~16 的整数**；outline 的长度必须**等于** screens，一屏一条，不许空着、不许占位。',
  '2. **宁缺毋滥**：讲清了就收。不许把一句话能说完的事拆成两屏；不许为了凑屏加「回顾」「总结」这类水屏',
  '   （整节课最多一屏总结）。屏数少不是省事——屏数少了，每屏就要多承载推导/数值/对比。',
  '3. 每条 outline 的 goal 要写成「本屏结束时学生能做到什么」（能说出 / 能算出 / 能判断 / 能区分），',
  '   不要写「介绍……」「讲解……」这种没有验收标准的空话。',
  '4. mustDo 标这一屏必须做到的动作：',
  '   - derive：这一屏要真的推一遍（从条件到结论，不许跳步）；',
  '   - numbers：这一屏要带具体数值算一遍（材料里有公式或例题时必须安排）；',
  '   - contrast：这一屏要做对比辨析（易混概念、两种情形、对错做法）；',
  '   - none：纯陈述（定义、背景）。**mustDo=none 的屏整课最多 2 屏**，多了就是水屏。',
  '5. mustCover 写必须讲的点（2~6 条），canSkip 写可以一句话带过的点（0~4 条）。都从材料里选，不要凑数。',
  '6. 重要性判断必须**说得出依据**，不能只数引用次数：',
  '   - 「重要性信号」里的证据条数、被作业/课件/讲义引用次数只是**参考**；',
  '   - **章首/节首、是后续知识点的前置（后面的点依赖它）、材料里反复出现**，这些比引用次数更重要；',
  '   - 引用 0 次但处在章首、后面几节都要用它，就该判 core；反过来，被引用多但只是附录式的枝节，不该判 core；',
  '   - 判断错了会被老师当场挑出来，所以 rationale 里要能看出你依据的是哪一条信号。',
  '7. rationale ≤60 字，说清「为什么是这个屏数」（例如「材料只有定义与守恒，两屏讲透、一屏算例，5 屏够」）。',
  '   不要复述标题，不要写「根据材料」这类空话。',
  '8. 中文；不要输出 outline 以外的讲稿内容。',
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
  let bodyTotal = 0;
  for (let index = 0; index < screensRaw.length; index += 1) {
    const item = screensRaw[index];
    if (item === null || typeof item !== 'object') return { ok: false, detail: `第 ${index + 1} 屏不是对象` };
    const screenTitle = clipText(item.title, 80) || `第 ${index + 1} 屏`;
    const body = clipText(item.body, 1200);
    if (body === '') return { ok: false, detail: `第 ${index + 1} 屏 body 为空` };
    // 只拦「明显的敷衍」：prompt 写的是 200~450 字，这里留到 150 字下限，避免把短一点的屏判死
    if (body.length < LESSON_BODY_FLOOR) {
      return {
        ok: false,
        detail: `第 ${index + 1} 屏 body 只有 ${body.length} 字（要求 ${LESSON_BODY_HINT_MIN}~${LESSON_BODY_HINT_MAX} 字讲稿）`,
      };
    }
    bodyTotal += body.length;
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

  // 「先问后讲」是这一版的灵魂：带 ask 的屏要随屏数缩放（5 屏 → 2 屏，12 屏 → 4 屏）
  const minAsk = lessonMinAskScreens(screens.length);
  if (askCount < minAsk) {
    return { ok: false, detail: `带 ask 的屏只有 ${askCount} 屏（${screens.length} 屏的课要求至少 ${minAsk} 屏，先问后讲）` };
  }
  // 一张真图都没有就是 v1 的老毛病：项目符号/一行公式糊过去
  const minFigure = lessonMinVisualScreens(screens.length);
  if (figureCount < minFigure) {
    return { ok: false, detail: `diagram/chart/plot 只有 ${figureCount} 屏（${screens.length} 屏的课要求至少 ${minFigure} 屏，真图不是项目符号）` };
  }
  // 屏数降下来不等于字数可以无限涨：全课正文合计有上限
  if (bodyTotal > LESSON_TOTAL_BODY_MAX) {
    return {
      ok: false,
      detail: `全课正文合计 ${bodyTotal} 字（上限 ${LESSON_TOTAL_BODY_MAX} 字，宁缺毋滥：宁可少一屏，也不要把内容摊成水账）`,
    };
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

  const lesson = {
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
  };
  // 备课方案（v3）：给了就校验后原样挂上；没给不硬造 —— 缓存读侧会把「没有方案」判 stale
  if (meta.plan !== undefined && meta.plan !== null) {
    const checkedPlan = normalizeLessonPlan(meta.plan);
    if (!checkedPlan.ok) return { ok: false, detail: `备课方案：${checkedPlan.detail}` };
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

/** 阶段 2 的输出：必须是含 screens 的对象（老口径不变）。 */
export function extractLessonJson(raw) {
  const parsed = parseLessonObject(raw);
  return parsed !== null && Array.isArray(parsed.screens) ? parsed : null;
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
    return '能 parse，但没有 screens 数组';
  } catch (error) {
    const message = textOf(error?.message);
    const matched = /position (\d+)/.exec(message);
    if (matched === null) return message === '' ? 'parse 失败' : message;
    const index = Number(matched[1]);
    const around = text.slice(Math.max(0, index - 20), index + 20).replace(/\s+/g, ' ');
    return `${message}；出错处在「…${around}…」`;
  }
}

/** 阶段 1 的输出：必须是含 outline 的对象（讲稿混进来就不算方案）。 */
export function extractLessonPlan(raw) {
  const parsed = parseLessonObject(raw);
  return parsed !== null && Array.isArray(parsed.outline) ? parsed : null;
}

/** 给模型看的材料：详解全文为主，公式/易错/例题/比方作补充；教学判断用的上下文放最后。 */
function buildLessonMaterial(point, node, course, extraText, context = null) {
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

/** 备课方案里 importance / difficulty / mustDo 的白名单。 */
const PLAN_IMPORTANCE = ['core', 'normal', 'minor'];
const PLAN_DIFFICULTY = ['easy', 'normal', 'hard'];
const PLAN_MUST_DO = ['derive', 'numbers', 'contrast', 'none'];
/** `mustDo=none`（纯陈述）整课最多几屏：多了就是水屏。 */
export const LESSON_MAX_NONE_SCREENS = 2;

/**
 * 校验并裁剪**阶段 1 的备课方案**。
 *
 * 只做结构校验（形状对不对、屏数与 outline 对不对得上），**不替模型做教学判断**：
 * 屏数多少、哪屏该推导，都是模型的活；这里只拦「没给方案 / 方案自相矛盾」。
 */
export function normalizeLessonPlan(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, detail: '备课方案不是 JSON 对象' };
  }
  const screens = raw.screens;
  if (!Number.isInteger(screens)) {
    return { ok: false, detail: `方案里的 screens 不是整数（给了 ${JSON.stringify(screens ?? null)}）` };
  }
  if (screens < LESSON_MIN_SCREENS || screens > LESSON_MAX_SCREENS) {
    return { ok: false, detail: `方案里的 screens 是 ${screens}（要求 ${LESSON_MIN_SCREENS}~${LESSON_MAX_SCREENS}）` };
  }
  const outlineRaw = Array.isArray(raw.outline) ? raw.outline : [];
  if (outlineRaw.length !== screens) {
    return { ok: false, detail: `方案的 outline 有 ${outlineRaw.length} 条，但 screens=${screens}（必须一一对应、不许占位）` };
  }
  const outline = [];
  let noneCount = 0;
  for (let index = 0; index < outlineRaw.length; index += 1) {
    const item = outlineRaw[index];
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, detail: `方案的 outline 第 ${index + 1} 条不是对象` };
    }
    const title = clipText(item.title, 60);
    if (title === '') return { ok: false, detail: `方案的 outline 第 ${index + 1} 条缺 title` };
    const goal = clipText(item.goal, 160);
    if (goal === '') return { ok: false, detail: `方案的 outline 第 ${index + 1} 条缺 goal（要写「本屏结束时学生能做到什么」）` };
    const mustDo = textOf(item.mustDo);
    if (!PLAN_MUST_DO.includes(mustDo)) {
      return {
        ok: false,
        detail: `方案的 outline 第 ${index + 1} 条 mustDo 是「${mustDo || '（空）'}」（只能是 derive|numbers|contrast|none）`,
      };
    }
    if (mustDo === 'none') noneCount += 1;
    outline.push({ title, goal, mustDo });
  }
  if (noneCount > LESSON_MAX_NONE_SCREENS) {
    return { ok: false, detail: `方案里有 ${noneCount} 屏 mustDo=none（纯陈述最多 ${LESSON_MAX_NONE_SCREENS} 屏，多了就是水屏）` };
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
  if (rationale === '') return { ok: false, detail: '方案的 rationale 为空（要一句话说明为什么是这个屏数）' };
  return {
    ok: true,
    plan: { importance, difficulty, screens, outline, mustCover, canSkip, rationale },
  };
}

/** 阶段 1 的 messages：只喂材料，要一份方案，不要讲稿。 */
export function composeLessonPlanMessages({ point, node, course, extraText, context } = {}) {
  return [
    { role: 'system', content: LESSON_PLAN_SYSTEM_PROMPT },
    { role: 'user', content: buildLessonMaterial(point, node, course, extraText, context) },
  ];
}

/**
 * 阶段 2 的 messages：材料 + **原样**贴上的备课方案 + 照方案写的要求。
 *
 * 方案是 JSON 原文贴进去的（不重述、不改写成口诀），模型照着写才不容易走形。
 */
export function composeLessonMessages({ point, node, course, extraText, context, plan } = {}) {
  const screens = Number.isInteger(plan?.screens) ? plan.screens : LESSON_MIN_SCREENS;
  const planText = `${JSON.stringify(plan ?? {}, null, 2)}`;
  const rules = [
    '',
    '# 备课方案（已定稿，严格照它写）',
    planText,
    '',
    '写作要求：',
    `- 方案定的是 ${screens} 屏：screens 数组就写 ${screens} 个，多一个少一个都作废，也不许把两屏合成一屏；`,
    '- 第 i 屏对应 outline[i]：标题可直接用 outline[i].title，但每屏都必须真的落到 outline[i].goal 上；',
    '- mustDo 是硬要求：derive 必须有推导步骤（从条件走到结论）、numbers 必须带具体数字算一遍、',
    '  contrast 必须把两边摆出来对比；none 的屏就老实陈述，不要为了显得丰富而加推导；',
    '- mustCover 里的点每一条都要在课上讲到；canSkip 里的点最多一句话带过；',
    `- 每屏正文 200~450 字（全课合计不超过 ${LESSON_TOTAL_BODY_MAX} 字）：屏数少就把内容写透，别写水账。`,
  ];
  return [
    { role: 'system', content: LESSON_SYSTEM_PROMPT },
    {
      role: 'user',
      content: [buildLessonMaterial(point, node, course, extraText, context), ...rules].join('\n'),
    },
  ];
}

/**
 * 组装 prompt → 调模型 → 校验 → 不过重试一次。
 *
 * v3（2026-12-04）：**两段式**——阶段 1 先出备课方案（判重要性/定屏数/每屏验收目标），
 * 阶段 2 照方案写讲义。两段都在本函数里跑完，对外仍只有一个 `/lesson/build`。
 *
 * `chat` 由调用方注入（生产是 callMagpie，测试是假桩），签名与 `/assistant/reply` 一致：
 * `({messages, temperature, maxTokens}) => Promise<{ok?, content?}>`。
 *
 * 返回：
 *   `{ok:true, lesson, attempts, planAttempts}`；
 *   `{ok:false, error:'lesson-unavailable'|'lesson-invalid'|'lesson-no-chat'|'lesson-bad-point'|'lesson-truncated', detail}`
 */
export async function buildLesson({ point, node, course, extraText, context, chat, nowIso } = {}) {
  if (point === null || point === undefined || typeof point !== 'object') {
    return { ok: false, error: 'lesson-bad-point', detail: '没有可用的知识点详解' };
  }
  if (typeof chat !== 'function') {
    return { ok: false, error: 'lesson-no-chat', detail: '没有注入模型通道' };
  }
  const fingerprint = lessonFingerprint(point);
  const planMessages = composeLessonPlanMessages({ point, node, course, extraText, context });

  // ---- 阶段 1：备课方案（只给 4000 token，方案不该写成长篇） ----
  let plan = null;
  let planDetail = '模型没有返回可解析的备课方案';
  let planCalls = 0;
  for (let attempt = 0; attempt < 2 && plan === null; attempt += 1) {
    const messages = attempt === 0
      ? planMessages
      : [
        ...planMessages,
        {
          role: 'user',
          content: `上一次的备课方案没通过校验：${planDetail}。请重新输出**方案 JSON**（不要讲稿）：`
            + `${LESSON_MIN_SCREENS}~${LESSON_MAX_SCREENS} 的整数 screens、outline 长度必须等于 screens（一屏一条，title 与 goal 不许空）、`
            + 'mustDo 只能是 derive|numbers|contrast|none（none 最多 2 屏）、importance 只能是 core|normal|minor、'
            + 'difficulty 只能是 easy|normal|hard、rationale ≤60 字且说清屏数理由。',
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
      planDetail = '输出不是含 outline 的备课方案 JSON';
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
    return { ok: false, error: 'lesson-invalid', detail: `备课方案没写出来：${planDetail}` };
  }

  // ---- 阶段 2：照方案写讲义 ----
  const baseMessages = composeLessonMessages({ point, node, course, extraText, context, plan });
  let lastDetail = '模型没有返回可解析的 JSON';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const messages = attempt === 0
      ? baseMessages
      : [
        ...baseMessages,
        {
          role: 'user',
          content: `上一次输出没通过结构校验：${lastDetail}。请重新输出完整 JSON：screens 严格 ${plan.screens} 屏、每屏 body 200~450 字、`
            + `带 ask 的屏至少 ${lessonMinAskScreens(plan.screens)} 屏（选项 3~4 个、每个 4~20 字，错的选项要取自易错/关键词，不许凑数词），`
            + 'visual 只能是 formula|table|diagram|chart|plot（list/none 已禁用），'
            + `diagram/chart/plot 至少 ${lessonMinVisualScreens(plan.screens)} 屏，有公式/数量关系的要有一屏 chart 或 plot（但不许编数据），`
            + '整课承接式过渡句不超过 3 处且不许同一句式重复（别每屏都「很多人会说……」），'
            + '每题恰好 4 个选项、explain ≥40 字、答案位置不许连续三屏相同，'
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
      lastDetail = `输出不是含 screens 的 JSON 对象（${describeJsonBreak(content)}）`;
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
      // 方案随课一起落缓存（同生同灭，不单独立指纹）
      plan,
    });
    if (normalized.ok) {
      // 方案是这一版的总纲：屏数对不上就等于没照方案写，宁可重试也不许悄悄收下
      if (normalized.lesson.screens.length !== plan.screens) {
        lastDetail = `写出来 ${normalized.lesson.screens.length} 屏，方案定的是 ${plan.screens} 屏`;
        continue;
      }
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

/** 只读检查：缓存里那份课是不是还能直接给前端渲染（v3 口径：5~16 屏、每题 4 个选项）。 */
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
    // 结构先判「坏没坏」：屏数/题目缺字段是 corrupt，不是「旧」
    if (!looksLikeLesson(lesson)) return { status: 'corrupt' };
    // v3 的课必须带备课方案；没有方案的课（老缓存 / 手改过的文件）也算 stale，不删、不拿来上课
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
