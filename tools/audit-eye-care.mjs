// 护眼覆盖审计：把「专注学习模式里不许出现无护眼覆盖的颜色规则」从「修过一次」
// 变成「不可能再退化」。
//
// 为什么需要它：第 1~5 轮（2026-12-05 ~ 12-13）护眼覆盖是**撞到哪修哪**修出来的，
// 第 5 轮才第一次做静态穷举。那次穷举用的是一次性脚本，用完就删了 —— 下一个人加一条
// `.sa-les-xxx{background:var(--dsw-alias-bg-layer-2)}` 不会有任何东西拦住他，
// 护眼一开就又露出一块冷灰。这个脚本把那次穷举固化下来，并且比那次更准：
// 只看**真正带颜色的那个元素**（选择器最后一段），不再把祖先 class 也算进去。
//
// 它**不做** CSS 级联模拟（那需要真浏览器），只守三条硬不变量 + 两条软提示：
//   A（硬）带颜色的那个元素，必须被至少一条护眼规则「点到」——
//        判据：选择器最后一段里任一 class 出现在某条护眼规则的选择器最后一段里，
//        或者它与某个被点到的 class 在 JSX 里同属一个 className（见 buildCooccurrence）。
//   B（硬）几个跨视图的全局 class（.sa-btn/.sa-card/…）必须被点到 —— 专注模式里也会出现。
//   D（硬）ALLOWLIST 不许有失效条目 —— 白名单烂掉就等于审计烂掉。
//   C1（软）属性级：元素被点到了，但这条规则写的那个颜色属性没被任何护眼规则改写。
//   C2（软）链级：整条选择器链没被任何护眼链覆盖。
// 软提示只给人看（--verbose），不失败 —— 「覆盖得对不对得上」最终只能靠人判断。
//
// 用法：
//   node tools/audit-eye-care.mjs              # 只报硬失败
//   node tools/audit-eye-care.mjs --verbose    # 额外列出 C1/C2 软提示
//   node tools/audit-eye-care.mjs --json       # 机器可读
//   node tools/audit-eye-care.mjs --list       # 列出作用域内所有写了颜色的规则（查漏用）
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PLUGIN_ROOT = path.join(import.meta.dirname, '..');
const DEFAULT_TARGET = path.join(PLUGIN_ROOT, 'client.full.js');

// ---------------------------------------------------------------------------
// 作用域定义
// ---------------------------------------------------------------------------

/** 只在专注学习模式里出现的 class 前缀 —— 这些写了颜色就必须有护眼覆盖。 */
export const FOCUS_SCOPE_PREFIXES = [
  'sa-focus-',
  'sa-study-',
  'sa-clock',
  'sa-pager',
  'sa-marks',
  'sa-les-',
  'sa-ai-export',
  'sa-read-size',
  'sa-zoom-value',
  'sa-eye-toggle',
  'sa-rail-more',
  'sa-annotation-',
  'sa-dock',
  'sa-detail-',
  'sa-section-title',
  'sa-reading',
  'sa-assist-fab',
  'sa-fh-chip',
  'sa-reader-pane',
  'sa-learning-layout',
];

/** 跨视图的全局 class：不在上面的前缀里，但专注模式里一定会出现，所以单列一条硬检查。 */
export const GLOBAL_MUST_COVER = [
  'sa-btn',
  'sa-card',
  'sa-node-detail',
  'sa-muted',
  'sa-input',
  'sa-error',
  'sa-pill',
];

/**
 * 故意不给护眼覆盖的 class —— 每一项都必须写清为什么。
 * 改动它等于改「我们承认哪些地方不该被护眼统一」，所以别随手加。
 * 这里的条目同时会让 C1 软提示闭嘴（否则每次 --verbose 都要重看一遍同样的东西）。
 */
export const ALLOWLIST = {
  // —— 内容语义色：颜色本身携带信息，护眼抹成暖灰就等于把信息抹掉。
  'sa-pill': '内容语义色（overdue/today/soon/later/unknown/done 与 cat-* 分类），抹掉就丢信息',
  'sa-marks-badge': '高光索引三色徽标（#b8860b 重点 / #1f6feb 疑问 / #a371f7 待复习）是内容语义色',
  // —— 对错状态色：必须赢过护眼。
  'sa-les-opt': '选择题选项的对/错状态色（is-correct / is-wrong）必须赢过护眼',
  'sa-les-feedback': '答题反馈的对/错状态色必须赢过护眼',
  // —— 用户自选色：颜色是用户自己挑的，护眼不该改。
  'sa-annotation-mark': '批注高亮是用户自选色（色板），护眼不该改',
  'sa-annotation-swatch': '批注色板底色是用户自选色',
  // —— 警示色：warn/error 必须在护眼底上也醒目。
  'sa-annotation-fuzzy': '搜索命中的高亮用 warn 底提示「这是模糊匹配」，属于语义色',
  'sa-annotation-pending': '「待处理批注」整个容器用 warn 描边 + warn 8% 底，警示色必须醒目',
  'sa-annotation-pending-title': '「待处理批注」标题用 warn 色，必须醒目',
  'sa-annotation-pending-item': '待处理批注的 lost/unplaced 徽标用 error/warn 色，必须醒目',
  'sa-les-retell-warn': '复述警告色必须醒目',
};

// ---------------------------------------------------------------------------
// CSS 抽取与解析
// ---------------------------------------------------------------------------

/** 把源码里的 CSS 模板字符串切出来。注释里不许有反引号（项目硬约束），所以「下一个反引号」就是结尾。 */
export function extractCss(source) {
  const marker = 'const CSS =';
  const at = source.indexOf(marker);
  if (at < 0) throw new Error('找不到 `const CSS =`，client.full.js 的结构变了');
  const open = source.indexOf('`', at);
  if (open < 0) throw new Error('`const CSS =` 后面没有模板字符串');
  const close = source.indexOf('`', open + 1);
  if (close < 0) throw new Error('CSS 模板字符串没有闭合');
  return { css: source.slice(open + 1, close), offset: open + 1 };
}

/** 把注释抹成等长空白（保留换行），这样后面算出来的偏移量仍能在源码里定位行号。 */
function blankComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

const NESTED_AT_RULES = new Set(['media', 'container', 'supports', 'layer', 'scope']);

/** 极简规则解析：够用即可，不追求完整 CSS 语法。返回 [{selector, body, atRule, offset}]。 */
/**
 * 按顶层逗号切选择器列表（括号 / 方括号 / 引号里的逗号不算）。
 *
 * 为什么必须切：`.sa-focus-header .sa-clock-tab:not(.primary), .sa-focus-header .sa-rail-more-toggle{…}`
 * 是一条规则，但「带颜色的那个元素」有两个。不切的话只会审到最后一个，
 * `.sa-clock-tab` / `.sa-clock-preset` 就永远逃过检查。
 */
export function splitSelectorList(selector) {
  const out = [];
  let depth = 0;
  let quote = null;
  let cur = '';
  for (const c of selector) {
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      cur += c;
      continue;
    }
    if (c === '(' || c === '[') depth += 1;
    else if (c === ')' || c === ']') depth -= 1;
    if (c === ',' && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** 极简规则解析：够用即可，不追求完整 CSS 语法。返回 [{selector, body, atRule, offset}]。 */
export function parseRules(css) {
  const out = [];
  const n = css.length;

  const blockEnd = (start) => {
    let depth = 0;
    for (let j = start; j < n; j += 1) {
      const c = css[j];
      if (c === '{') depth += 1;
      else if (c === '}') {
        depth -= 1;
        if (depth === 0) return j;
      }
    }
    return -1;
  };

  let i = 0;
  while (i < n) {
    while (i < n && /[\s;]/.test(css[i])) i += 1;
    if (i >= n) break;
    const braceAt = css.indexOf('{', i);
    if (braceAt < 0) break;
    const prelude = css.slice(i, braceAt).trim();
    const end = blockEnd(braceAt);
    if (end < 0) break;
    const body = css.slice(braceAt + 1, end);
    if (prelude.startsWith('@')) {
      const name = prelude.slice(1).split(/[\s(]/)[0].toLowerCase();
      if (NESTED_AT_RULES.has(name)) {
        for (const r of parseRules(body)) {
          out.push({ ...r, atRule: prelude, offset: braceAt + 1 + r.offset });
        }
      }
      // @keyframes / @font-face 等：整体跳过，不当规则看
    } else {
      for (const selector of splitSelectorList(prelude)) {
        out.push({ selector, body, atRule: null, offset: i });
      }
    }
    i = end + 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 颜色属性 / class / 选择器
// ---------------------------------------------------------------------------

/** 每个颜色属性实际控制哪几个「颜色方面」——用来判断护眼规则改的属性能不能盖住这条规则写的属性。 */
const PROP_ASPECTS = {
  color: ['color'],
  background: ['background-color', 'background-image'],
  'background-color': ['background-color'],
  'background-image': ['background-image'],
  // border / border-color 是简写：写一个值就同时定下四条边，审计必须把它展开成四条长边，
  // 否则「基线写 border-bottom、护眼写 border-color」会被误报成没覆盖。
  // 第 7 轮实测：修之前 20 条 C1 属性级软提示里有 10 条是这么来的，全是假阳性。
  border: ['border-color', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color'],
  'border-color': ['border-color', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color'],
  'border-top': ['border-top-color'],
  'border-right': ['border-right-color'],
  'border-bottom': ['border-bottom-color'],
  'border-left': ['border-left-color'],
  'border-top-color': ['border-top-color'],
  'border-right-color': ['border-right-color'],
  'border-bottom-color': ['border-bottom-color'],
  'border-left-color': ['border-left-color'],
  outline: ['outline-color'],
  'outline-color': ['outline-color'],
  fill: ['fill'],
  stroke: ['stroke'],
  'box-shadow': ['box-shadow'],
  'text-decoration-color': ['text-decoration-color'],
  'caret-color': ['caret-color'],
};

/** 值里真的带了颜色来源才算「写了颜色」—— `border:0` / `background-image:none` / `box-shadow:none` 都不算。 */
const COLOR_VALUE = /(?:var\(|#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|color-mix\(|currentColor|transparent|inherit\b)/;

export function colorDecls(body) {
  const decls = [];
  for (const raw of body.split(';')) {
    const d = raw.trim();
    if (!d) continue;
    const colon = d.indexOf(':');
    if (colon < 0) continue;
    const prop = d.slice(0, colon).trim().toLowerCase();
    const value = d.slice(colon + 1).trim();
    if (!Object.hasOwn(PROP_ASPECTS, prop)) continue;
    if (!COLOR_VALUE.test(value)) continue;
    decls.push({ prop, value, aspects: PROP_ASPECTS[prop] });
  }
  return decls;
}

export function classTokens(text) {
  return [...new Set([...text.matchAll(/\.([A-Za-z][\w-]*)/g)].map((m) => m[1]))];
}

/**
 * 抹掉 `:not(...)` / `:has(...)` 的参数（保留括号平衡）。
 *
 * 为什么必须抹：`.sa-btn:not(.primary)` 里的 `.primary` 是「**排除**条件」，不是被覆盖的元素；
 * `.sa-root:has(.sa-reader-pane[…])` 里的 `.sa-reader-pane` 是「**触发**条件」，也不是。
 * 不抹的话，`sa-clock-tab` 会因为 `:not(.primary)` 里的 `primary` 恰好出现在护眼规则里
 * 而被误判成「已覆盖」—— 这正是第 3 步写测试时才暴露出来的一个假阴性。
 */
export function stripPseudo(selector) {
  let out = '';
  let i = 0;
  while (i < selector.length) {
    const m = /^:(?:not|has)\(/i.exec(selector.slice(i));
    if (!m) {
      out += selector[i];
      i += 1;
      continue;
    }
    let depth = 0;
    let j = i + m[0].length - 1;
    for (; j < selector.length; j += 1) {
      if (selector[j] === '(') depth += 1;
      else if (selector[j] === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    i = j + 1;
  }
  return out;
}

export function selectorParts(selector) {
  return selector.split(/[\s>+~]+/).filter(Boolean);
}

/** 一条规则里「真正带颜色的那个元素」= 选择器最后一段（复合选择器）。 */
function subjectPart(selector) {
  const parts = selectorParts(selector);
  return parts.length ? parts[parts.length - 1] : '';
}

function chainKey(parts) {
  return parts
    .map((p) => {
      const t = classTokens(p);
      return t.length ? [...t].sort().join('&') : p.replace(/\s+/g, '');
    })
    .join(' ');
}

const isEyeCare = (selector) => selector.includes('data-eye-care="true"');

/** 护眼规则的选择器去掉作用域前缀（`body[data-ds-dark-theme] .sa-root:has(...)` / `.sa-reader-pane[...]`）后的链。 */
function eyeCareChain(selector) {
  const parts = selectorParts(selector);
  const anchor = parts.findIndex((p) => p.includes('data-eye-care="true"'));
  return anchor < 0 ? parts : parts.slice(anchor + 1);
}

function inFocusScope(token) {
  return FOCUS_SCOPE_PREFIXES.some((p) => token.startsWith(p));
}

// ---------------------------------------------------------------------------
// JSX className 共现：元素上「还会带哪些 class」
// ---------------------------------------------------------------------------

/**
 * 从源码里的 `className: '…'` / `className: \`…\`` 抽共现关系。
 * 为什么需要：`.sa-focus-header .sa-clock-tab:not(.primary)` 的选择器里只有 sa-clock-tab，
 * 但元素上还有 sa-btn（`className: \`sa-btn sa-clock-tab${…}\``），而护眼规则是按 .sa-btn 写的。
 * 只看选择器会把这类「按别名覆盖」误判成漏网。
 */
export function buildCooccurrence(source) {
  const map = new Map();
  const add = (a, b) => {
    if (a === b) return;
    if (!map.has(a)) map.set(a, new Set());
    map.get(a).add(b);
  };
  for (const m of source.matchAll(/className\s*:\s*(`|')([\s\S]*?)\1/g)) {
    const tokens = [...new Set([...m[2].matchAll(/\b([A-Za-z][\w-]*)\b/g)].map((x) => x[1]))].filter(
      (t) => t.startsWith('sa-'),
    );
    for (const a of tokens) for (const b of tokens) add(a, b);
  }
  return map;
}

// ---------------------------------------------------------------------------
// 审计
// ---------------------------------------------------------------------------

export function auditEyeCare(source) {
  const { css, offset } = extractCss(source);
  const rules = parseRules(blankComments(css));
  const co = buildCooccurrence(source);
  const lineOf = (cssOffset) => source.slice(0, offset + cssOffset).split('\n').length;

  const allowed = (t) => Object.hasOwn(ALLOWLIST, t);

  // 护眼侧：被点到的 class、覆盖到的属性方面、覆盖到的链
  const coveredTokens = new Set();
  const coveredChains = new Set();
  /** token -> 该 token 被护眼规则改写的颜色方面 */
  const coveredAspects = new Map();
  const noteAspects = (token, aspects) => {
    if (!coveredAspects.has(token)) coveredAspects.set(token, new Set());
    for (const a of aspects) coveredAspects.get(token).add(a);
  };

  for (const r of rules) {
    if (!isEyeCare(r.selector)) continue;
    const subject = subjectPart(r.selector);
    const subjectTokens = classTokens(stripPseudo(subject));
    for (const t of subjectTokens) coveredTokens.add(t);
    for (const t of classTokens(stripPseudo(r.selector))) coveredTokens.add(t);
    const decls = colorDecls(r.body);
    for (const t of subjectTokens) for (const d of decls) noteAspects(t, d.aspects);
    const chain = eyeCareChain(r.selector);
    if (chain.length) coveredChains.add(chainKey(chain));
  }

  const chainCovered = (key) => {
    if (coveredChains.has(key)) return true;
    for (const ck of coveredChains) {
      if (!ck.endsWith(' *')) continue;
      const prefix = ck.slice(0, -2);
      if (key === prefix || key.startsWith(`${prefix} `)) return true;
    }
    return false;
  };

  /** 元素上可能带的 class = 选择器最后一段的 class ∪ 它们的共现 class。 */
  const elementClasses = (tokens) => {
    const set = new Set(tokens);
    for (const t of tokens) for (const o of co.get(t) ?? []) set.add(o);
    return set;
  };

  const colorRules = [];
  for (const r of rules) {
    if (isEyeCare(r.selector)) continue;
    const decls = colorDecls(r.body);
    if (!decls.length) continue;
    const parts = selectorParts(r.selector);
    const subjectTokens = classTokens(stripPseudo(subjectPart(r.selector)));
    colorRules.push({
      selector: r.selector,
      atRule: r.atRule,
      line: lineOf(r.offset),
      decls,
      subjectTokens,
      allTokens: classTokens(r.selector),
      key: chainKey(parts),
    });
  }

  // A：带颜色的元素必须被护眼点到
  const missing = new Map();
  const rescued = [];
  for (const r of colorRules) {
    if (!r.subjectTokens.length) continue;
    const inScope = r.subjectTokens.filter(inFocusScope);
    if (!inScope.length) continue;
    if (r.subjectTokens.some(allowed)) continue;
    const direct = r.subjectTokens.some((t) => coveredTokens.has(t));
    if (direct) continue;
    const viaCo = [...elementClasses(r.subjectTokens)].filter((t) => coveredTokens.has(t));
    if (viaCo.length) {
      rescued.push({ line: r.line, selector: r.selector, subjectTokens: r.subjectTokens, via: viaCo });
      continue;
    }
    for (const t of inScope) {
      if (!missing.has(t)) missing.set(t, []);
      missing.get(t).push({ selector: r.selector, line: r.line });
    }
  }

  // B：全局 class 必须被点到
  const globalMissing = GLOBAL_MUST_COVER.filter((t) => !coveredTokens.has(t) && !allowed(t));

  // C1：属性级软提示
  const propWarnings = [];
  for (const r of colorRules) {
    if (!r.subjectTokens.length) continue;
    if (!r.subjectTokens.some(inFocusScope)) continue;
    if (r.subjectTokens.some(allowed)) continue;
    const aspects = new Set();
    for (const t of elementClasses(r.subjectTokens)) {
      for (const a of coveredAspects.get(t) ?? []) aspects.add(a);
    }
    const uncovered = r.decls.filter((d) => !d.aspects.some((a) => aspects.has(a)));
    if (uncovered.length) {
      propWarnings.push({
        line: r.line,
        selector: r.selector,
        subjectTokens: r.subjectTokens,
        props: uncovered.map((d) => `${d.prop}: ${d.value}`),
      });
    }
  }

  // C2：链级软提示
  const chainWarnings = colorRules.filter(
    (r) => r.subjectTokens.some(inFocusScope) && !r.subjectTokens.some(allowed) && !chainCovered(r.key),
  );

  // D：白名单不许有失效条目
  const liveTokens = new Set(colorRules.flatMap((r) => r.allTokens));
  const staleAllowlist = Object.keys(ALLOWLIST).filter((t) => !liveTokens.has(t));

  const violations = [
    ...[...missing.entries()].map(([token, where]) => ({
      kind: 'A',
      token,
      message: `\`${token}\` 所在元素写了颜色，却没有任何护眼规则点到它`,
      where,
    })),
    ...globalMissing.map((token) => ({
      kind: 'B',
      token,
      message: `全局 class \`${token}\` 在专注模式里会出现，但没有任何护眼规则点到它`,
      where: [],
    })),
    ...staleAllowlist.map((token) => ({
      kind: 'D',
      token,
      message: `ALLOWLIST 里的 \`${token}\` 已经不再写颜色了，请删掉这条白名单`,
      where: [],
    })),
  ];

  return {
    stats: {
      rules: rules.length,
      eyeCareRules: rules.filter((r) => isEyeCare(r.selector)).length,
      colorRules: colorRules.length,
      coveredTokens: coveredTokens.size,
      allowlisted: Object.keys(ALLOWLIST).length,
      rescuedByCooccurrence: rescued.length,
    },
    violations,
    propWarnings,
    chainWarnings,
    rescued,
    colorRules,
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function main(argv) {
  const flags = new Set(argv);
  const target = argv.find((a) => !a.startsWith('--')) ?? DEFAULT_TARGET;
  const source = readFileSync(target, 'utf8');
  const result = auditEyeCare(source);

  if (flags.has('--json')) {
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.violations.length ? 1 : 0;
    return;
  }

  const { stats, violations, propWarnings, chainWarnings, rescued, colorRules } = result;
  console.log(`审计目标：${target}`);
  console.log(
    `CSS 规则 ${stats.rules} 条 · 护眼规则 ${stats.eyeCareRules} 条 · ` +
      `写了颜色的非护眼规则 ${stats.colorRules} 条 · 护眼点到的 class ${stats.coveredTokens} 个 · ` +
      `白名单 ${stats.allowlisted} 项 · 靠 className 共现才判为已覆盖 ${stats.rescuedByCooccurrence} 条\n`,
  );

  if (flags.has('--list')) {
    for (const r of colorRules) {
      const scope = r.subjectTokens.filter(inFocusScope);
      if (!scope.length) continue;
      console.log(`  :${r.line}  [${scope.join(', ')}]  ${r.selector}`);
      for (const d of r.decls) console.log(`        ${d.prop}: ${d.value}`);
    }
    console.log('');
  }

  if (flags.has('--verbose')) {
    if (rescued.length) {
      console.log(`共现救回 ${rescued.length} 条（选择器里没有护眼 class，但元素上另有一个已覆盖的 class）：`);
      for (const r of rescued) {
        console.log(`  :${r.line}  ${r.selector}`);
        console.log(`        元素 class = ${r.subjectTokens.join(', ')} → 靠 ${r.via.join(', ')} 覆盖`);
      }
      console.log('');
    }
    if (propWarnings.length) {
      console.log(`C1 属性级软提示：${propWarnings.length} 条（元素被点到了，但这些颜色属性没被改写）`);
      for (const r of propWarnings) {
        console.log(`  :${r.line}  ${r.selector}`);
        for (const p of r.props) console.log(`        ${p}`);
      }
      console.log('');
    }
    if (chainWarnings.length) {
      console.log(`C2 链级软提示：${chainWarnings.length} 条（整条选择器链没被任何护眼链覆盖）`);
      for (const r of chainWarnings) {
        console.log(`  :${r.line}  ${r.selector}`);
        console.log(`        链 = ${r.key}`);
      }
      console.log('');
    }
  }

  if (violations.length) {
    console.log(`✗ ${violations.length} 项硬失败：\n`);
    for (const v of violations) {
      console.log(`  [${v.kind}] ${v.message}`);
      for (const w of v.where) console.log(`        client.full.js:${w.line}  ${w.selector}`);
    }
    console.log(
      '\n  修法二选一：① 给它补一条护眼覆盖规则（真缺）；' +
        '② 确认它「故意不改」后加进 tools/audit-eye-care.mjs 的 ALLOWLIST 并写清理由。',
    );
    process.exitCode = 1;
    return;
  }

  console.log('✓ 护眼覆盖审计通过：带颜色的元素都被护眼规则点到了，白名单也没有失效条目。');
  if (!flags.has('--verbose')) {
    console.log(
      `  （另有 ${propWarnings.length} 条 C1 属性级 + ${chainWarnings.length} 条 C2 链级软提示，加 --verbose 查看）`,
    );
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) main(process.argv.slice(2));
