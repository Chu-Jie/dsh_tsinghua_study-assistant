/**
 * 护眼覆盖审计的测试（零依赖）
 * 运行：node --test tests/audit-eye-care.test.js
 *
 * 这个测试守两件事，缺一不可：
 *   1. 当前 `client.full.js` / `client.js` 的护眼覆盖**没有硬缺口**；
 *   2. 审计工具**自己没坏** —— 一个永远通过的审计等于没有审计。
 *      所以下面有一半用例是「故意造一个缺口，断言它被抓到」。
 *
 * 为什么需要它：第 1~5 轮（2026-12-05 ~ 12-13）护眼覆盖是撞到哪修哪修出来的，
 * 第 5 轮才第一次做静态穷举，而那次穷举用的是一次性脚本、用完就删了。
 * 下一个人加一条 `.sa-les-xxx{background:var(--dsw-alias-bg-layer-2)}` 不会有任何东西拦住他，
 * 护眼一开就又露出一块冷灰。这个测试把那次穷举固化成契约。
 *
 * 已知局限（不在本测试范围内）：本工具**不做 CSS 级联模拟**，
 * 「覆盖得对不对得上」最终只能靠人看。属性级 / 链级只给软提示（--verbose）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  auditEyeCare,
  extractCss,
  parseRules,
  colorDecls,
  classTokens,
  stripPseudo,
  splitSelectorList,
  buildCooccurrence,
  ALLOWLIST,
  GLOBAL_MUST_COVER,
} from '../tools/audit-eye-care.mjs';

const HERE = import.meta.dirname;
const FULL = path.join(HERE, '..', 'client.full.js');
const SHIPPED = path.join(HERE, '..', 'client.js');

/** 护眼规则的锚点前缀（与 client.full.js 里实际写法一致）。 */
const EYE = '.sa-root:has(.sa-reader-pane[data-study-mode="true"][data-eye-care="true"])';
const EYE_DARK = 'body[data-ds-dark-theme] .sa-root:has(.sa-reader-pane[data-study-mode="true"][data-eye-care="true"])';

/** 拼一个最小的「源码」：JSX 片段 + 一个 CSS 模板字符串。 */
function makeSource(css, jsx = '') {
  const tick = '`';
  return `${jsx}\nconst CSS = ${tick}\n${css}\n${tick};\n`;
}

function describeViolations(violations) {
  return violations
    .map((v) => {
      const where = v.where.map((w) => `\n      client.full.js:${w.line}  ${w.selector}`).join('');
      return `  [${v.kind}] ${v.message}${where}`;
    })
    .join('\n');
}

/**
 * 只取 A 类（真缺口）。
 *
 * 下面的合成源码都只喂了一两条规则，所以必然触发 B 类（GLOBAL_MUST_COVER 里的
 * sa-card / sa-muted / … 没被点到）和 D 类（ALLOWLIST 里的 class 在合成源码里根本不存在）。
 * 那两类检查只对**真实仓库**有意义（见上面「一、当前仓库必须没有硬缺口」），
 * 所以合成用例一律只断言 A 类。
 */
function aOnly(result) {
  return result.violations.filter((v) => v.kind === 'A');
}

// ---------------------------------------------------------------------------
// 一、当前仓库必须没有硬缺口
// ---------------------------------------------------------------------------

test('护眼覆盖：client.full.js 的硬失败必须为 0', () => {
  const result = auditEyeCare(fs.readFileSync(FULL, 'utf8'));
  assert.equal(
    result.violations.length,
    0,
    `护眼覆盖有缺口：\n${describeViolations(result.violations)}\n\n` +
      '修法二选一：① 补一条护眼覆盖规则（真缺）；② 确认「故意不改」后加进 tools/audit-eye-care.mjs 的 ALLOWLIST 并写清理由。',
  );
  assert.ok(result.stats.eyeCareRules > 50, `护眼规则只解析出 ${result.stats.eyeCareRules} 条，解析器可能坏了`);
  assert.ok(result.stats.colorRules > 200, `写了颜色的规则只解析出 ${result.stats.colorRules} 条，解析器可能坏了`);
});

test('护眼覆盖：client.js（随包发布那份）也必须为 0 —— 两份漂移就等于改了没发', () => {
  const result = auditEyeCare(fs.readFileSync(SHIPPED, 'utf8'));
  assert.equal(
    result.violations.length,
    0,
    `client.js 有护眼缺口：\n${describeViolations(result.violations)}\n\n` +
      '如果 client.js 与 client.full.js 不一致，先跑 node tools/sync-client-full.mjs --reverse。',
  );
});

test('白名单：每一项都必须写清理由，且不能在 client.full.js 里已经失效', () => {
  for (const [token, reason] of Object.entries(ALLOWLIST)) {
    assert.ok(
      typeof reason === 'string' && reason.trim().length > 0,
      `ALLOWLIST['${token}'] 没写理由 —— 白名单不写理由等于给后人留坑`,
    );
  }
  const result = auditEyeCare(fs.readFileSync(FULL, 'utf8'));
  const stale = result.violations.filter((v) => v.kind === 'D');
  assert.deepEqual(stale, [], `白名单里有失效条目：\n${describeViolations(stale)}`);
});

// ---------------------------------------------------------------------------
// 二、审计工具自己必须能失败（否则等于没有审计）
// ---------------------------------------------------------------------------

test('审计能失败：新增一条无护眼覆盖的颜色规则要被判 A 类硬失败', () => {
  const src = makeSource(`
    .sa-les-pane{background:var(--dsw-alias-bg-layer-1)}
    ${EYE} .sa-les-pane{background:var(--sa-eye-bg)}
    .sa-les-brandnew{color:var(--dsw-alias-label-secondary)}
  `);
  const result = auditEyeCare(src);
  const hit = result.violations.find((v) => v.kind === 'A' && v.token === 'sa-les-brandnew');
  assert.ok(hit, `必须抓到 sa-les-brandnew，实际抓到：${JSON.stringify(result.violations.map((v) => v.token))}`);
  assert.equal(hit.where.length, 1);
});

test('审计不误报：同一条规则被护眼点到就不算缺口', () => {
  const src = makeSource(`
    .sa-les-pane{background:var(--dsw-alias-bg-layer-1)}
    ${EYE} .sa-les-pane{background:var(--sa-eye-bg)}
  `);
  assert.deepEqual(aOnly(auditEyeCare(src)), []);
});

test('只看选择器最后一段：祖先被覆盖不算数（真元素没被点到就报）', () => {
  const src = makeSource(`
    ${EYE} .sa-focus-chat-log{color:var(--sa-eye-fg)}
    .sa-focus-chat-log > .sa-focus-chat-note{color:var(--dsw-alias-label-tertiary)}
  `);
  const result = auditEyeCare(src);
  const tokens = result.violations.filter((v) => v.kind === 'A').map((v) => v.token);
  assert.ok(tokens.includes('sa-focus-chat-note'), `真正带颜色的 .sa-focus-chat-note 必须报，实际：${tokens}`);
  assert.ok(!tokens.includes('sa-focus-chat-log'), '祖先 .sa-focus-chat-log 不该被算成缺口');
});

test('假阴性回归：`:not(.primary)` 里的 class 不算「已覆盖」', () => {
  // 护眼规则按 .sa-btn 覆盖，但这个元素上根本没带 .sa-btn（也没 JSX 共现），
  // 唯一沾到的是两边都出现的 `:not(.primary)` —— 不许拿它当覆盖。
  const src = makeSource(`
    .sa-focus-header .sa-clock-tab:not(.primary){color:var(--dsw-alias-label-secondary)}
    ${EYE} .sa-focus-header .sa-btn:not(.primary){color:var(--sa-eye-fg)}
  `);
  const result = auditEyeCare(src);
  assert.ok(
    result.violations.some((v) => v.kind === 'A' && v.token === 'sa-clock-tab'),
    `sa-clock-tab 没被真正覆盖，必须报；实际抓到：${JSON.stringify(result.violations.map((v) => v.token))}`,
  );
});

test('逗号选择器列表：每个选择器都要单独审，不能只审最后一个', () => {
  const src = makeSource(`
    .sa-focus-header .sa-clock-tab:not(.primary),
    .sa-focus-header .sa-focus-brandnew{color:var(--dsw-alias-label-secondary)}
    ${EYE} .sa-focus-header .sa-btn:not(.primary){color:var(--sa-eye-fg)}
  `);
  const result = auditEyeCare(src);
  const tokens = result.violations.filter((v) => v.kind === 'A').map((v) => v.token);
  assert.ok(
    tokens.includes('sa-focus-brandnew'),
    `列表里第二个选择器也必须被审到，实际：${tokens}`,
  );
});

test('className 共现：按别名（.sa-btn）覆盖的算已覆盖，不误报', () => {
  const src = makeSource(
    `.sa-focus-header .sa-clock-tab:not(.primary){background:transparent;color:var(--dsw-alias-label-secondary)}
     ${EYE} .sa-focus-header .sa-btn:not(.primary){background:transparent;color:var(--sa-eye-fg)}`,
    `h('button', { className: 'sa-btn sa-clock-tab' }, '正计时')`,
  );
  const result = auditEyeCare(src);
  assert.deepEqual(
    aOnly(result),
    [],
    `元素上带 .sa-btn、护眼按 .sa-btn 覆盖了，不该报；实际：${describeViolations(aOnly(result))}`,
  );
  assert.equal(result.rescued.length, 1, '这条应该走共现救回');
});

test('全局 class（B 类）：没被护眼点到要报', () => {
  const src = makeSource(`.sa-btn{color:var(--dsw-alias-label-primary)}`);
  const result = auditEyeCare(src);
  const hit = result.violations.find((v) => v.kind === 'B' && v.token === 'sa-btn');
  assert.ok(hit, `全局 class sa-btn 没被点到必须报 B；实际：${JSON.stringify(result.violations)}`);
});

test('全局 class 清单本身不许为空（清空了 B 类检查就等于没有）', () => {
  assert.ok(GLOBAL_MUST_COVER.includes('sa-btn'), 'sa-btn 是专注模式里出现最多的全局 class，必须在清单里');
  assert.ok(GLOBAL_MUST_COVER.includes('sa-card'), 'sa-card 是讲义区正文卡，必须在清单里');
});

test('深浅两套护眼规则都要被认出来（只认一套会漏一半覆盖）', () => {
  const src = makeSource(`
    .sa-les-pane{background:var(--dsw-alias-bg-layer-1)}
    ${EYE_DARK} .sa-les-pane{background:var(--sa-eye-bg)}
  `);
  const result = auditEyeCare(src);
  assert.deepEqual(aOnly(result), [], '深色那条也是护眼规则，应该算覆盖');
  assert.equal(result.stats.eyeCareRules, 1);
});

// ---------------------------------------------------------------------------
// 三、解析器单元测试
// ---------------------------------------------------------------------------

test('colorDecls：值里没有颜色来源的不算「写了颜色」', () => {
  assert.deepEqual(colorDecls('border:0'), [], 'border:0 没有颜色');
  assert.deepEqual(colorDecls('background-image:none'), [], 'none 没有颜色');
  assert.deepEqual(colorDecls('box-shadow:none'), [], 'none 没有颜色');
  assert.deepEqual(colorDecls('margin:8px;padding:0;display:flex'), [], '非颜色属性');
  assert.equal(colorDecls('border:1px dashed var(--dsw-alias-border-l1)').length, 1);
  assert.equal(colorDecls('background:transparent').length, 1, 'transparent 是颜色来源');
  assert.equal(colorDecls('color:currentColor').length, 1);
  assert.equal(colorDecls('color:#fff').length, 1);
  assert.equal(colorDecls('background:color-mix(in srgb,var(--a) 18%,transparent)').length, 1);
});

test('parseRules：@container 里的规则要能解析出来', () => {
  const rules = parseRules('@container (max-width:860px){.sa-focus-header{width:120px;color:var(--x)}}');
  assert.equal(rules.length, 1);
  assert.equal(rules[0].selector, '.sa-focus-header');
  assert.equal(rules[0].atRule, '@container (max-width:860px)');
});

test('parseRules：@keyframes 整体跳过，不当规则看', () => {
  const rules = parseRules('@keyframes spin{to{transform:rotate(360deg)}}.sa-a{color:var(--x)}');
  assert.deepEqual(rules.map((r) => r.selector), ['.sa-a']);
});

test('splitSelectorList：括号 / 引号里的逗号不算分隔', () => {
  assert.deepEqual(splitSelectorList('.a, .b'), ['.a', '.b']);
  assert.deepEqual(splitSelectorList('.a:not(.b,.c), .d'), ['.a:not(.b,.c)', '.d']);
  assert.deepEqual(splitSelectorList('.a[data-x="1,2"], .b'), ['.a[data-x="1,2"]', '.b']);
});

test('stripPseudo：抹掉 :not() / :has() 的参数，括号保持平衡', () => {
  assert.equal(stripPseudo('.sa-btn:not(.primary)'), '.sa-btn');
  assert.equal(
    stripPseudo('.sa-root:has(.sa-reader-pane[data-x="true"]) .sa-les-pane'),
    '.sa-root .sa-les-pane',
  );
  assert.equal(stripPseudo('.a:not(.b:not(.c))'), '.a', '嵌套 :not 要整段抹掉');
  assert.deepEqual(classTokens(stripPseudo('.sa-btn:not(.primary)')), ['sa-btn']);
});

test('extractCss：取 const CSS 模板串；找不到就抛清楚', () => {
  const { css } = extractCss('const CSS = `\n.a{color:red}\n`;\n');
  assert.ok(css.includes('.a{color:red}'));
  assert.throws(() => extractCss('这里没有 CSS'), /找不到/);
});

test('buildCooccurrence：从 className 里抽 class 共现', () => {
  const co = buildCooccurrence("h('button',{className:'sa-btn sa-clock-tab'},'正计时')");
  assert.ok(co.get('sa-clock-tab').has('sa-btn'));
  assert.ok(co.get('sa-btn').has('sa-clock-tab'));
  assert.ok(!co.has('正计时'), '非 sa- 前缀的词不该进表');
});
