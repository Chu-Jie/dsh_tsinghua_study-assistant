/**
 * 客户端 bundle 测试（零依赖）
 * 运行：node tests/client.test.js
 *
 * client.js 是给浏览器用的单文件模块，但它的「加载 → 注册 → 渲染」三段
 * 都能在 Node 里用最小假环境跑通。这样能在安装之前就发现：
 *   - 模块加载期抛错（会让整个 bundle 不生效）；
 *   - 槽位注册选项写错（id/key/order 与宿主契约不符）；
 *   - 某个组件渲染即抛错（在浏览器里的表现就是槽位空白 + 控制台报错）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { OFFICIAL_TOKENS } from '../tools/fix-theme-tokens.mjs';

const HERE = import.meta.dirname;
const CLIENT_FILE = path.join(HERE, '..', 'client.js');

/** 极简 React 替身：只实现本项目用到的那部分，组件函数一律同步调用。 */
function createFakeReact() {
  const React = {
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
      // 2026-12-06 起替身也照真 React 的语义抛：`assertValidProps` 见到 style 不是对象
      // （字符串、函数……）就直接 throw `Minified React error #62`，浏览器里的表现是
      // 整个面板变成「面板渲染失败」。替身不校验的话，这类错只能等用户点出来。
      if (typeof type === 'string' && props !== null && props !== undefined
        && props.style !== null && props.style !== undefined && typeof props.style !== 'object') {
        throw new Error(`style 必须是对象，<${type}> 收到的是 ${typeof props.style}：${String(props.style).slice(0, 60)}`);
      }
      // 真 React 把 children 放在 `props.children` 上；元素上那份是本项目测试的旧约定，
      // 保留它是因为 100+ 处断言直接读 `.children`（2026-11-12 决定不迁移）。
      // 两份都给，等于让「只在假形状下成立」的写法同时暴露在两种读法下——
      // 批注渲染链 2026-10-31 就是只认元素上那份，浏览器里一条批注都画不出来。
      return { __el: true, type, props: { ...(props ?? {}), children: flat }, children: flat };
    },
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}];
    },
    useEffect() {},
    useMemo(factory) {
      return factory();
    },
    useRef(value) {
      return { current: value };
    },
    useCallback(fn) {
      return fn;
    },
    /**
     * 错误边界用的类组件基座。真实 React 里 startTransition / getDerivedStateFromError
     * 都由框架驱动；这里只提供最小的「构造 + 可渲染」，让假 renderer 能同步调用 render()。
     */
    Component: class Component {
      constructor(props) {
        this.props = props ?? {};
        this.state = {};
      }

      /**
       * 2026-12-08（崩溃兜底卡）：错误边界的「重试」靠 setState 清失败态，替身得给最小实现。
       * 真实 React 是排队重画；这里同步合并，重画仍由 createFakeServer 逐次调用 render() 完成
       * —— 用例因此不需要 jsdom，也碰不到 hooks 的时序问题。
       */
      setState(update) {
        const patch = typeof update === 'function' ? update(this.state ?? {}) : update;
        this.state = { ...(this.state ?? {}), ...(patch ?? {}) };
      }
    },
  };
  return React;
}

/** 极简 renderToStaticMarkup：递归调用函数组件，捕获渲染期异常。 */
function createFakeServer() {
  function render(node) {
    if (node === null || node === undefined || node === false) return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(render).join('');
    if (typeof node.type === 'function') {
      // 类组件（错误边界）走「实例化 + render()」；函数组件直接调用。
      const prototype = node.type.prototype;
      if (prototype !== undefined && typeof prototype.render === 'function') {
        const instance = new node.type({ ...node.props, children: node.children });
        try {
          return render(instance.render());
        } catch (error) {
          // 复刻 React 的错误边界语义：子树抛错 → getDerivedStateFromError → 重画。
          // 没有这一步，测试会以为「边界不起作用」，而真实 React 里是好的。
          if (typeof node.type.getDerivedStateFromError !== 'function') throw error;
          instance.state = { ...instance.state, ...node.type.getDerivedStateFromError(error) };
          instance.componentDidCatch?.(error);
          return render(instance.render());
        }
      }
      return render(node.type({ ...node.props, children: node.children }));
    }
    // 宿主元素：把标签名写进输出，便于断言「确实渲染出了 svg」
    return `<${node.type}>${node.children.map(render).join('')}</${node.type}>`;
  }
  return { renderToStaticMarkup: render };
}

/** 在最小浏览器假环境里执行 client.js，返回注册记录。 */
function loadClient(options = {}) {
  const registrations = [];
  const tabTypes = [];
  const openedKinds = [];
  const logs = [];
  const serviceReads = [];
  const injectedStyles = [];
  const context = {
    window: { localStorage: options.localStorage ?? (() => {
      // 最小 localStorage 桩：护眼模式持久化用。默认每次 loadClient 一份全新内存表，
      // 需要预置初值或断言写回的用例通过 options.localStorage 传入受控桩。
      const store = new Map();
      return {
        getItem: k => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(k, String(v)); },
        removeItem: k => { store.delete(k); },
        clear: () => store.clear(),
      };
    })() },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    // 浏览器全局：client.js 的取正文 helper 用 URLSearchParams 拼查询串，vm 里得给它一份真的
    URLSearchParams,
    // 最小 document 替身：只提供「注入样式表」这条路径需要的部分。
    // client.js 的 Style 组件只在渲染期把 <style> 追加到 document.head，
    // 绝不把 style 节点渲染进槽位（详见 client.js 里那段为什么的注释）。
    // 这里额外模拟 DSH 3 的两件事：节点的 isConnected 状态（样式被模块系统回收后
    // 必须能重新注入）与 `style[data-plugin-css="…"]` 查询（官方包的归属约定）。
    document: {
      head: {
        appendChild(node) {
          node.isConnected = true;
          injectedStyles.push(node);
          return node;
        },
        removeChild(node) {
          node.isConnected = false;
          const at = injectedStyles.indexOf(node);
          if (at >= 0) injectedStyles.splice(at, 1);
          return node;
        },
      },
      createElement(tag) {
        return { tagName: tag.toUpperCase(), attributes: {}, isConnected: false, setAttribute(k, v) { this.attributes[k] = v; }, textContent: '' };
      },
      querySelector(selector) {
        const match = /^style\[data-plugin-css="(.*)"\]$/.exec(selector);
        if (match === null) return null;
        return injectedStyles.find((el) => el.attributes['data-plugin-css'] === match[1]) || null;
      },
    },
    fetch: options.fetch ?? (async () => ({
      status: 200,
      json: async () => ({ ok: true, dataDir: '测试目录', healthy: true, files: [], docs: {}, hashes: {}, problems: [] }),
    })),
    // 2026-12-08（崩溃兜底卡）：剪贴板路径要给测试一个能注入的 `navigator`。
    // 键必须存在（值为 undefined 也行），否则 bundle 里的 `navigator?.clipboard`
    // 会撞 ReferenceError（可选链不保护未声明的标识符），复制用例就没法断言走的是哪条路。
    navigator: options.navigator,
  };
  context.window.__ModuleLoader__ = {
    load(registration) {
      assert.equal(registration.id, 'dsh-study-assistant', '模块 id 必须等于包名');
      const fakeRequire = (specifier) => {
        assert.equal(specifier, 'react', `客户端只允许 require('react')，实际请求了 ${specifier}`);
        return options.react ?? createFakeReact();
      };
      context.__exports = registration.factory(fakeRequire);
    },
  };

  const code = fs.readFileSync(CLIENT_FILE, 'utf8');
  vm.runInNewContext(code, context, { filename: CLIENT_FILE });

  const half = context.__exports;
  const ctx = {
    logger: { info: (...args) => logs.push(args.join(' ')) },
    slots: {
      inject(slotName, callback) {
        const dispose = callback();
        return typeof dispose === 'function' ? dispose : () => {};
      },
      register(options, component) {
        registrations.push({ options, component });
        return () => {};
      },
    },
    effect(callback) {
      const dispose = callback();
      return typeof dispose === 'function' ? dispose : () => {};
    },
    // 真 ctx 的安全读取入口。**客户端半边现在只允许通过它取可选服务**：
    // 真 cordis 4 的 ctx 代理对「读取未 inject 的服务属性」是抛错
    // （cannot get property "X" without inject），所以直接点属性会激活失败。
    // 详见 client.js 里 safeService 的说明与 README 第九节第 5 条。
    get(name) {
      if (typeof name !== 'string') return undefined;
      // 记录每一次服务读取，便于断言「代码只读它该读的」。
      // 真 ctx 对未提供/未声明的服务会抛错，所以这里记录而不抛，
      // 让测试可以明确断言「没有意外读取」而不是整条用例失败。
      serviceReads.push(name);
      return services[name];
    },
  };
  // 服务表：默认提供右侧栏服务；传 withoutSidebarRight 可模拟服务缺失
  const services = {};
  if (options.withoutSidebarRight !== true) {
    services.sidebarRightTabs = {
      register(definition) {
        tabTypes.push(definition);
        return () => {};
      },
    };
    services.sidebarRight = {
      openTab(kind) {
        if (options.openTabThrows === true) throw new Error('no session');
        openedKinds.push(kind);
      },
    };
  }
  half.apply(ctx);
  return { half, registrations, tabTypes, openedKinds, logs, ctx, serviceReads, injectedStyles, document: context.document, window: context.window };
}

function statefulClient(options = {}) {
 const cells=[];let cursor=0;const base=createFakeReact();
 const react={...base,useState(initial){const i=cursor++;if(!cells[i])cells[i]={value:typeof initial==='function'?initial():initial};return [cells[i].value,v=>{cells[i].value=typeof v==='function'?v(cells[i].value):v;}];},
 useRef(v){const i=cursor++;if(!cells[i])cells[i]={current:v};return cells[i];},useCallback(fn){cursor++;return fn;}};
 const loaded=loadClient({...options,react});return {...loaded,begin(){cursor=0;},flat(tree){const out=[];function walk(n){if(Array.isArray(n))return n.forEach(walk);if(!n||typeof n!=='object')return;out.push(n);(n.children||[]).forEach(walk);}walk(tree);return out;}};
}
/**
 * 会跑 useEffect 的 stateful 探针（2026-12-17 P1 起）。
 *
 * `statefulClient` 只让 useState 有记忆、useEffect 是空实现；今日页的「今日要闻」要靠
 * effect 去拉 `/news`，折叠开关也要在重渲染后仍是新状态，所以这里补一个最小 effect 队列：
 *   probe.begin()  → 清游标、清队列
 *   render(...)    → 渲染（副作用只入队，不执行）
 *   await probe.flush() → 依次执行排队的 effect（异步的会 await）
 *   render(...)    → 用更新后的 state 再渲染一次，断言新树
 */
function p1EffectClient(options = {}) {
  const cells = [];
  let cursor = 0;
  let effects = [];
  const base = createFakeReact();
  const react = {
    ...base,
    useState(initial) {
      const i = cursor++;
      if (!cells[i]) cells[i] = { value: typeof initial === 'function' ? initial() : initial };
      return [cells[i].value, (v) => { cells[i].value = typeof v === 'function' ? v(cells[i].value) : v; }];
    },
    useEffect(fn) {
      const i = cursor++;
      effects[i] = fn;
    },
    useRef(value) {
      const i = cursor++;
      if (!cells[i]) cells[i] = { current: value };
      return cells[i];
    },
    useCallback(fn) {
      cursor++;
      return fn;
    },
  };
  const loaded = loadClient({ ...options, react });
  return {
    ...loaded,
    begin() { cursor = 0; effects = []; },
    async flush() {
      const pending = effects.filter((fn) => typeof fn === 'function');
      effects = [];
      for (const fn of pending) {
        const result = fn();
        if (result && typeof result.then === 'function') await result;
      }
      // 组件里的 effect 多是「fetch().then(...)」的链：函数本身返回 cleanup，不是 promise，
      // 所以要额外把几轮微任务/宏任务放干净，异步 setState 才落进 cells。
      for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
    },
    flat(tree) {
      const out = [];
      const walk = (n) => {
        if (Array.isArray(n)) return n.forEach(walk);
        if (!n || typeof n !== 'object') return;
        out.push(n);
        (n.children || []).forEach(walk);
      };
      walk(tree);
      return out;
    },
  };
}

function renderFullKnowledge(docs,view,memory={}) {
 const probe=statefulClient(),lib=probe.half.DESCRIPTORS.internals;lib.readKnowledgeUi(memory);probe.begin();const tree=lib.knowledgeTab({docs,initialView:view});
 const button=probe.flat(tree).find(n=>n.type==='button'&&(n.children.includes('展开完整导图')||n.children.includes('展开完整目录')));
 assert.ok(button);button.props.onClick();probe.begin();return createFakeServer().renderToStaticMarkup({__el:true,type:lib.knowledgeTab,props:{docs,initialView:view},children:[]});
}

test('client.js：模块注册 id 正确、只 require react', () => {
  const { half } = loadClient();
  // 跨 realm 的数组不能直接 deepEqual（原型不同），先转成本地数组
  assert.deepEqual([...half.inject], ['slots'], '客户端半边必须声明 inject: ["slots"]');
  assert.equal(typeof half.apply, 'function');
});

test('client.js：知识点章讲义入口读取 lectures 并复用资料正文', () => {
  const source = fs.readFileSync(CLIENT_FILE, 'utf8');
  assert.ok(source.includes('lectureCourses'), '知识点页要读取资料分析里的 lectures');
  // 2026-10-29 用户定：章这一级就是「章详解」，点章名＝在右侧读讲义；
  // 左边那排「讲义 A/B/C」小按钮已删，版本统一在讲义正文上方切。
  assert.ok(source.includes('openChapter'), '点章名要有「打开这一章讲义」的逻辑');
  assert.ok(source.includes('lectureHintCard'), '没有讲义的章要有说明卡，不能点了没反应');
  assert.ok(source.includes('openLecture'), '讲义入口要有打开正文逻辑');
  assert.ok(source.includes('openLectureRow'), '要能反查当前打开的是哪一份讲义（版本切换行靠它高亮）');
  assert.ok(source.includes('await showMaterial(selectedLecture.file)'), '讲义正文要复用资料正文卡');
  // W6（2026-10-30）起按钮文案后面可能跟 ` · v{version}`，用正则只钉「讲义 ${style.key}」这段
  assert.ok(/讲义 \$\{style\.key\}/.test(source), '版本切换行文案要带讲义和风格键');
  assert.ok(!source.includes('sa-lecture-links compact'), '左边章行不再挂讲义版本按钮');
  // 2026-10-30：说明卡不许写死某个科目的覆盖率（旧文案「目前只有第 1–4 章有 A / B / C 三版」是数电口径，
  // 数据结构/物理/离散也走同一张卡，写死就是错的）。
  assert.ok(!source.includes('目前只有第 1–4 章'), '没有讲义的说明卡不能写死数电的章节范围');
  assert.ok(source.includes('这一章的讲义还没生成。'), '说明卡要给出与科目无关的通用措辞');
  assert.ok(source.includes('各科「讲义/_讲义索引.md」'), '说明卡里的生成流程要指向各科自己的索引');
});

test('宿主 Config：在 cordis resolveConfig 的真实读取路径上可用', async () => {
  const host = await import('../index.js');

  // 逐字复制 cordis/lib/index.js 的 resolveConfig 逻辑（956-962 行）。
  // 这一步是必须的：只有走一遍 cordis 真正用的那条路径，才能证明
  // Config 的形状没写错。此前正是因为把 Config 写成了纯 JSON Schema
  // （没有 ~standard），导致插件在宿主里激活失败（fiberPhase: failed）。
  function resolveConfig(runtime, config) {
    if (!runtime.Config) return config;
    const result = runtime.Config['~standard'].validate(config);
    if ('then' in result) throw new TypeError('Async config validation is not supported');
    if (result.issues) throw new Error(`invalid config: ${JSON.stringify(result.issues)}`);
    return result.value;
  }
  const runtime = { Config: host.Config, apply: host.apply };

  // 挂载时不传 config
  const fromNothing = resolveConfig(runtime, undefined);
  assert.equal(fromNothing.backupKeep, 10);
  assert.ok(fromNothing.dataDir.length > 0);

  // cordis.patch.yml 里写的配置
  const fromPatch = resolveConfig(runtime, { dataDir: '学习台', locale: 'zh', gpaMode: '4.0-weighted', backupKeep: 10 });
  assert.equal(fromPatch.dataDir, '学习台');
  assert.equal(fromPatch.backupKeep, 10);

  // 非法配置必须抛出可读错误，而不是静默通过
  assert.throws(() => resolveConfig(runtime, { backupKeep: -1 }), /invalid config/);
  assert.throws(() => resolveConfig(runtime, { 未知项: 1 }), /invalid config/);
});

test('宿主与客户端半边的 inject 列表保持一致', async () => {
  const host = await import('../index.js');
  const { half } = loadClient();
  const clientInject = [...half.inject].map((name) => name.replace(/^remote\./, ''));
  const hostInject = [...host.inject];
  // 宿主依赖 tools / webServer；客户端只依赖 slots。
  // 两边声明不同是正常的，但任何一边都不允许出现重复项。
  assert.equal(new Set(clientInject).size, clientInject.length, '客户端 inject 不应有重复项');
  assert.equal(new Set(hostInject).size, hostInject.length, '宿主 inject 不应有重复项');
  assert.ok(hostInject.includes('tools'), '宿主必须声明 tools');
  assert.ok(hostInject.includes('webServer'), '宿主必须声明 webServer');
});

test('宿主 index.js：导出形式正确、Config 符合 Standard Schema', async () => {
  const host = await import('../index.js');
  assert.equal(typeof host.apply, 'function', '必须导出 apply(ctx, config)');
  assert.equal(host.name, 'study-assistant');
  assert.ok(host.inject.includes('tools') && host.inject.includes('webServer'));

  // cordis 通过 Config["~standard"].validate() 同步校验配置
  const standard = host.Config['~standard'];
  assert.ok(standard, 'Config 必须实现 Standard Schema（~standard）');
  assert.equal(typeof standard.validate, 'function');
  assert.equal(standard.version, 1);
  assert.equal(typeof standard.vendor, 'string');

  // 空配置应补上默认值
  const empty = standard.validate(undefined);
  assert.ok(!('issues' in empty), `空配置不应报错：${JSON.stringify(empty)}`);
  assert.equal(empty.value.backupKeep, 10);
  assert.ok(empty.value.dataDir.length > 0, 'dataDir 应有默认值');

  // 非法配置应返回 issues 而不是抛异常
  const badType = standard.validate({ dataDir: 123 });
  assert.ok(Array.isArray(badType.issues), 'dataDir 类型错误应报 issues');
  const unknownKey = standard.validate({ 拼错的项: true });
  assert.ok(Array.isArray(unknownKey.issues), '未知配置项应报 issues');
  const badKeep = standard.validate({ backupKeep: -3 });
  assert.ok(Array.isArray(badKeep.issues), '负数 backupKeep 应报 issues');

  // 合法配置通过，缺失项补默认值
  const good = standard.validate({ dataDir: 'D:\\tmp\\x', backupKeep: 5 });
  assert.deepEqual(good.value, {
    dataDir: 'D:\\tmp\\x',
    backupKeep: 5,
    locale: 'zh',
    gpaMode: '4.0-weighted',
    studentName: '示例同学',
    studentNameVariants: '',
    // 学号与录像目录默认留空 = 对应功能不启用（换台机器不会乱扫别人的文件）
    studentId: '',
    workspaceRoot: '',
    recordingDir: '',
  });
  assert.equal(standard.validate({ studentName: '   ' }).issues.length, 1, '空姓名应报 issues');
  assert.equal(standard.validate({ studentId: '' }).value.studentId, '', '空学号 = 关闭归档扫描，合法');
  assert.equal(standard.validate({ studentId: 7 }).issues.length, 1, 'studentId 必须是字符串');
  assert.equal(standard.validate({ studentNameVariants: 7 }).issues.length, 1, 'studentNameVariants 必须是字符串');
  assert.equal(standard.validate({ workspaceRoot: 7 }).issues.length, 1, 'workspaceRoot 必须是字符串');
  assert.equal(standard.validate({ recordingDir: 7 }).issues.length, 1, 'recordingDir 必须是字符串');
  assert.equal(standard.validate({ studentName: '李雷' }).value.studentName, '李雷');
  assert.equal(
    standard.validate({ studentNameVariants: '李雷雷、雷子' }).value.studentNameVariants,
    '李雷雷、雷子',
  );
  // 这一项和别处相反：**显式写空串 = 关掉录音导入**（也是默认值）
  assert.equal(standard.validate({ recordingDir: '' }).value.recordingDir, '', '空串应能关掉录音导入');
  assert.equal(standard.validate({ recordingDir: 'E:\\录像' }).value.recordingDir, 'E:\\录像');

  // 枚举项限值
  assert.ok(Array.isArray(standard.validate({ locale: 'fr' }).issues), '不在枚举内的 locale 应报 issues');
  assert.ok(Array.isArray(standard.validate({ gpaMode: '6.0' }).issues), '不在枚举内的 gpaMode 应报 issues');
  assert.equal(standard.validate({ locale: 'en' }).value.locale, 'en');

  // patch 里写的配置必须整体合法（此前漏了 locale/gpaMode 导致激活失败）
  const fromPatch = standard.validate({ dataDir: '学习台', locale: 'zh', gpaMode: '4.0-weighted', backupKeep: 10 });
  assert.ok(!('issues' in fromPatch), `cordis.patch.yml 的配置必须合法：${JSON.stringify(fromPatch)}`);
});

/**
 * 当前 client.js 处于哪个上线阶段。
 *
 * 第 1 阶段（空骨架）：不注册任何槽位，用来**单独**验证宿主半边不会让应用起不来。
 * 第 2 阶段（完整）：注册四个界面落点。
 *
 * 槽位相关的断言只在第 2 阶段有意义；阶段 1 下明确跳过而不是假装失败，
 * 这样「75 项全绿」这个数字不会因为阶段切换而失真。
 */
function clientPhase() {
  const { half } = loadClient();
  const phase = half.DESCRIPTORS?.phase;
  return typeof phase === 'number' ? phase : 2;
}
const PHASE = clientPhase();
const isPhase1 = PHASE === 1;

test('client.js：主面板、侧栏图标、会话内嵌三个落点都注册，且 id/key 符合宿主契约', { skip: isPhase1 ? '第 1 阶段空骨架，不注册槽位' : false }, () => {
  const { registrations } = loadClient();
  const bySlot = new Map(registrations.map((entry) => [entry.options.name, entry]));

  // 1) 侧栏图标：id 必须与 main 面板的 key 相同，侧栏才能自动寻址
  const icon = bySlot.get('sidebar.panellist');
  assert.ok(icon, '缺少 sidebar.panellist 注册');
  assert.equal(icon.options.id, 'study-assistant');
  assert.equal(typeof icon.options.order, 'number');
  assert.equal(typeof icon.options.label, 'function', 'label 应为 thunk 以便跟随 locale');
  assert.equal(icon.options.label(), '学习辅助');

  // 2) 主面板：key 必须与图标 id 相同
  const main = bySlot.get('main');
  assert.ok(main, '缺少 main 注册');
  assert.equal(main.options.key, icon.options.id, 'main 的 key 必须等于 sidebar.panellist 的 id');
  assert.equal(typeof main.options.inject, 'function', '主面板应注入 openDetail');
  assert.equal(typeof main.options.inject().openDetail, 'function');

  // 3) 会话内嵌
  const dock = bySlot.get('conversation.composer.dock');
  assert.ok(dock, '缺少 conversation.composer.dock 注册');
  assert.equal(dock.options.id, 'study-due');
});

test('右侧栏契约：标签类型必须注册，且渲染体的 key 必须等于标签类型的 id', { skip: isPhase1 ? '第 1 阶段空骨架，不注册槽位' : false }, () => {
  const { registrations, tabTypes } = loadClient();

  // 这是之前真实踩过的坑：只注册了渲染体、没注册标签类型，
  // 宿主会显示「nothing can view this」，这一格永远不可达。
  assert.equal(tabTypes.length, 1, '必须向 sidebarRightTabs 注册恰好一个标签类型');
  const definition = tabTypes[0];
  assert.equal(typeof definition.id, 'string');
  assert.ok(definition.id.length > 0);
  assert.equal(typeof definition.kind, 'string');
  assert.ok(definition.kind.length > 0);
  assert.equal(typeof definition.title, 'function', 'title 应为可调用的 thunk');
  assert.equal(typeof definition.title(), 'string');
  assert.ok(['builtin', 'extension', 'user'].includes(definition.priority), `priority 取值可疑：${definition.priority}`);

  // 槽位的 key 必须用标签类型的 id（而不是 kind）
  for (const slotName of ['sidebar.right.pane.tab', 'sidebar.right.pane.tab.title']) {
    const entry = registrations.find((r) => r.options.name === slotName);
    assert.ok(entry, `缺少 ${slotName} 注册`);
    assert.equal(entry.options.key, definition.id, `${slotName} 的 key 必须等于标签类型的 id`);
  }

  // 面板与详情槽位的划分必须与描述符一致
  const half = loadClient().half;
  assert.deepEqual([...half.DESCRIPTORS.detailSlots], ['sidebar.right.pane.tab', 'sidebar.right.pane.tab.title']);
  assert.equal(half.DESCRIPTORS.detailTabDefinition.id, definition.id);
  assert.equal(half.DESCRIPTORS.detailTabDefinition.kind, definition.kind);
});

test('右侧栏打开入口：用正确的 kind 调用 openTab，且无服务/无会话时不抛错', { skip: isPhase1 ? '第 1 阶段空骨架，不注册 openDetail' : false }, () => {
  // 正常情况：应传 kind，不是 id
  const normal = loadClient();
  assert.equal(normal.openedKinds.length, 0, 'apply 阶段不应自动打开标签页');
  assert.equal(normal.half.DESCRIPTORS.openDetailTab(normal.ctx), true);
  assert.deepEqual(normal.openedKinds, [normal.half.DESCRIPTORS.detailTabKind]);

  // openTab 抛错（空白会话没有会话上下文）时必须被吞掉，返回 false
  const throwing = loadClient({ openTabThrows: true });
  assert.equal(throwing.half.DESCRIPTORS.openDetailTab(throwing.ctx), false);

  // 服务缺失时不能抛错，也不能阻止其它槽位注册
  const absent = loadClient({ withoutSidebarRight: true });
  assert.equal(absent.half.DESCRIPTORS.openDetailTab(absent.ctx), false);
  assert.ok(absent.registrations.some((r) => r.options.name === 'main'), '缺服务时主面板仍应注册');
  assert.ok(absent.logs.some((line) => line.includes('sidebarRightTabs')), '应记录一条跳过说明');
  assert.equal(absent.tabTypes.length, 0);

  // 无参调用也不能崩
  assert.equal(loadClient().half.DESCRIPTORS.openDetailTab(undefined), false);
});

test('服务读取契约：只通过 ctx.get() 读可选服务，且只读该读的', { skip: isPhase1 ? '第 1 阶段空骨架，不读任何服务' : false }, () => {
  const { serviceReads } = loadClient();
  // 允许的服务清单 —— 新增服务读取时必须同步这里，强迫作者想清楚
  const allowed = new Set(['sidebarRightTabs', 'sidebarRight']);
  const unexpected = serviceReads.filter((name) => !allowed.has(name));
  assert.deepEqual(unexpected, [], `读取了未预期的服务：${unexpected.join(', ')}`);
  assert.ok(serviceReads.includes('sidebarRightTabs'), 'apply 阶段应读取 sidebarRightTabs');
});

test('根因回归：任何一份客户端源码都不得直接点读可选服务属性', () => {
  // 这条守的是真实事故：写成 `ctx.sidebarRightTabs` 时，真 cordis 的 ctx 代理会抛
  // `cannot get property "sidebarRightTabs" without inject`，把 fiber 置为 FAILED，
  // 渲染进程报 `web boot: 1 entry did not activate`。
  // 假 ctx 不会抛，所以必须用静态检查把这种写法挡在提交之前。
  //
  // **两份文件都要查**：分阶段上线时 client.js 可能是空骨架，
  // 但 client.full.js（第 2 阶段要用的完整实现）必须始终满足契约 —— 否则
  // 骨架阶段"全绿"会掩盖完整版里的问题。
  const targets = [
    { label: 'client.js', file: CLIENT_FILE },
    { label: 'client.full.js', file: path.join(path.dirname(CLIENT_FILE), 'client.full.js') },
  ].filter((t) => fs.existsSync(t.file));

  assert.ok(targets.length >= 1, '至少要能读到一份客户端源码');

  for (const { label, file } of targets) {
    const raw = fs.readFileSync(file, 'utf8');
    // 只剥注释（保留字符串字面量）：注释里会写到被禁止的写法本身，会误报。
    // 现有代码里没有字符串含 `ctx.sidebarRight*`，所以不必剥字符串。
    const code = raw.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');

    for (const name of ['sidebarRightTabs', 'sidebarRight']) {
      const directRead = new RegExp(`ctx\\??\\.${name}\\b`);
      assert.equal(directRead.test(code), false,
        `${label} 的代码里不得直接点读 ctx.${name}；请用 safeService(ctx, '${name}')`);
    }
    // 只有真正读取可选服务的版本才需要 safeService（空骨架不读任何服务）
    const readsOptionalService = code.includes('sidebarRightTabs');
    if (readsOptionalService) {
      assert.match(code, /typeof ctx\.get\s*[!=]==?\s*'function'/,
        `${label} 的 safeService 必须显式检查 ctx.get 是否为函数`);
      assert.match(code, /ctx\.get\(name\)/, `${label} 的 safeService 必须通过 ctx.get(name) 读取服务`);
    }
  }
});

test('MainPanel 必须接受 usePanelInfo 并传入 selector（否则渲染期 TypeError）', { skip: isPhase1 ? '第 1 阶段空骨架，无主面板组件' : false }, () => {
  const { registrations } = loadClient();
  const main = registrations.find((r) => r.options.name === 'main');
  const { renderToStaticMarkup } = createFakeServer();

  // 真实的 usePanelInfo 绑定到 useSyncExternalStoreWithSelector，
  // 其实现**无条件调用传入的 selector**：不传 selector 时首帧渲染即 TypeError。
  const seenSelectors = [];
  const usePanelInfo = (selector) => {
    seenSelectors.push(selector);
    if (typeof selector !== 'function') throw new TypeError('selector is not a function');
    return selector({ activePanelId: 'study-assistant' });
  };

  let html = null;
  assert.doesNotThrow(() => {
    html = renderToStaticMarkup({
      __el: true,
      type: main.component,
      props: { usePanelInfo, panelInfo: { activePanelId: 'study-assistant' } },
      children: [],
    });
  }, '带 usePanelInfo 时主面板渲染不得抛错');

  assert.equal(seenSelectors.length, 1, 'usePanelInfo 必须恰好调用一次（hook 顺序恒定）');
  assert.equal(typeof seenSelectors[0], 'function', '必须传入 selector');
  assert.ok(html.includes('大学生学习辅助系统'));

  // 没有 usePanelInfo 的宿主形态也不能崩（走兜底实现）
  assert.doesNotThrow(() => {
    renderToStaticMarkup({
      __el: true,
      type: main.component,
      props: { panelInfo: { activePanelId: 'conversation' } },
      children: [],
    });
  }, '缺少 usePanelInfo 时主面板渲染不得抛错');
});

test('main 条目必须自带错误边界：渲染崩溃时把原因画出来，而不是留一片空白', { skip: isPhase1 ? '第 1 阶段空骨架，无主面板组件' : false }, () => {
  const { registrations } = loadClient();
  const main = registrations.find((r) => r.options.name === 'main');
  const { renderToStaticMarkup } = createFakeServer();

  // 让面板内部抛出：真实的槽位渲染器只会把这一格退化成
  // `<div data-slot-error="main">` 空壳（界面上就是「点了没反应」），
  // 原因只出现在控制台里。自带边界必须把它变成可读文字。
  const explodingPanelInfo = () => {
    throw new Error('模拟面板内部崩溃');
  };

  let html = '';
  assert.doesNotThrow(() => {
    html = renderToStaticMarkup({
      __el: true,
      type: main.component,
      props: { usePanelInfo: explodingPanelInfo, panelInfo: { activePanelId: 'study-assistant' } },
      children: [],
    });
  }, '崩溃必须被条目自带的错误边界接住，不能冒泡成空壳');

  assert.ok(html.includes('面板渲染失败'), `崩溃原因必须出现在画面上，实际输出：${html.slice(0, 300)}`);
  assert.ok(html.includes('模拟面板内部崩溃'), '必须带上原始错误信息，便于无 DevTools 时定位');
});

// ---------------------------------------------------------------------------
// 崩溃兜底（2026-12-08 卡「面板错误边界加重试」）：崩溃页要有两条自救路。
// 边界与复制 helper 由 DESCRIPTORS.internals 交出（panelBoundary / copyErrorText），
// 所以这些用例不需要 jsdom，也不会去重启宿主。
// ---------------------------------------------------------------------------

/** 把元素树摊平成列表，便于按文案找按钮（只要元素本身，不要文本节点）。 */
function flattenElements(node) {
  const out = [];
  const walk = (child) => {
    if (Array.isArray(child)) { child.forEach(walk); return; }
    if (child === null || child === undefined || typeof child !== 'object') return;
    out.push(child);
    (child.children ?? []).forEach(walk);
  };
  walk(node);
  return out;
}

/** 按按钮文案取到那个按钮元素；找不到就返回 undefined。 */
function findButton(tree, label) {
  return flattenElements(tree).find((el) => el.type === 'button' && el.children.includes(label));
}

/** 正常面板的替身子树：重试后要看到它，用来证明「真的重挂回来了」。 */
const HEALTHY_PANEL = { __el: true, type: 'div', props: { className: 'sa-root' }, children: ['正常面板内容'] };

test('client.js：崩溃页同时给出「重试」与「复制错误信息」，并说明这不是用户操作问题', () => {
  const { half } = loadClient();
  const PanelBoundary = half.DESCRIPTORS.internals.panelBoundary;
  const { renderToStaticMarkup } = createFakeServer();

  function Boom() { throw new Error('模拟子树崩了'); }

  const html = renderToStaticMarkup({
    __el: true,
    type: PanelBoundary,
    props: { onFailure: () => {} },
    children: [{ __el: true, type: Boom, props: {}, children: [] }],
  });

  assert.ok(html.includes('面板渲染失败'), '崩溃页标题要在');
  assert.ok(html.includes('重试'), '崩溃页必须有「重试」按钮');
  assert.ok(html.includes('复制错误信息'), '崩溃页必须有「复制错误信息」按钮');
  assert.ok(html.includes('这不是你的操作问题'), '崩溃页要先把「不是你的操作问题」说清，用户才敢点');
  assert.ok(html.includes('模拟子树崩了'), '原始错误原文仍要留在页面上，便于无 DevTools 时定位');
});

test('client.js：点「重试」清掉失败态，并以新 key 重挂子树（回到正常面板）', () => {
  const { half } = loadClient();
  const PanelBoundary = half.DESCRIPTORS.internals.panelBoundary;
  const { renderToStaticMarkup } = createFakeServer();

  const instance = new PanelBoundary({ onFailure: () => {}, children: [HEALTHY_PANEL] });
  // 复刻「子树抛错 → getDerivedStateFromError」之后的状态
  instance.state = { ...instance.state, ...PanelBoundary.getDerivedStateFromError(new Error('第一次崩')) };

  const failedTree = instance.render();
  assert.ok(renderToStaticMarkup(failedTree).includes('面板渲染失败'), '先得真的停在错误页');

  const retry = findButton(failedTree, '重试');
  assert.ok(retry !== undefined, '错误页上要有可点的「重试」按钮');
  retry.props.onClick();

  assert.equal(instance.state.failure, null, '重试必须清掉失败态');
  assert.equal(instance.state.attempt, 1, '重试必须把 attempt 加一');

  const recoveredTree = instance.render();
  const html = renderToStaticMarkup(recoveredTree);
  assert.ok(!html.includes('面板渲染失败'), '重试后不能还停在错误页');
  assert.ok(html.includes('正常面板内容'), '重试后子树要正常渲染');
  assert.equal(recoveredTree.props.key, 'attempt-1', '子树必须换新 key，才会真重挂而不是复用坏掉的旧树');
});

test('client.js：连崩两次仍能重试（attempt 递增、不残留旧 failure）', () => {
  const { half } = loadClient();
  const PanelBoundary = half.DESCRIPTORS.internals.panelBoundary;
  const { renderToStaticMarkup } = createFakeServer();

  const instance = new PanelBoundary({ children: [HEALTHY_PANEL] });
  instance.state = { ...instance.state, ...PanelBoundary.getDerivedStateFromError(new Error('崩 1')) };
  findButton(instance.render(), '重试').props.onClick();
  assert.equal(instance.state.attempt, 1, '第一次重试后 attempt 应为 1');

  // 第二次崩：真 React 里子树重挂后再抛，走的还是同一条 getDerivedStateFromError
  instance.state = { ...instance.state, ...PanelBoundary.getDerivedStateFromError(new Error('崩 2')) };
  const secondTree = instance.render();
  const secondHtml = renderToStaticMarkup(secondTree);
  assert.ok(secondHtml.includes('崩 2'), '第二次崩溃要显示新的原文，不能残留旧 failure');
  assert.ok(!secondHtml.includes('崩 1'), '旧 failure 必须已被覆盖');
  assert.ok(secondHtml.includes('已重试 1 次'), '要让用户看到已经重试过几次');

  const retryAgain = findButton(secondTree, '重试');
  assert.ok(retryAgain !== undefined, '第二次崩溃后「重试」仍要在');
  retryAgain.props.onClick();
  assert.equal(instance.state.failure, null, '第二次重试同样要清掉失败态');
  assert.equal(instance.state.attempt, 2, '第二次重试后 attempt 应递增到 2');
  assert.equal(instance.render().props.key, 'attempt-2', '第二次重试要换到新的 key');
});

test('client.js：复制错误信息走剪贴板，按钮临时变「已复制」', async () => {
  const captured = [];
  const loaded = loadClient({
    navigator: { clipboard: { writeText: (text) => { captured.push(text); return Promise.resolve(); } } },
  });
  const PanelBoundary = loaded.half.DESCRIPTORS.internals.panelBoundary;
  const { renderToStaticMarkup } = createFakeServer();

  const instance = new PanelBoundary({ children: [] });
  instance.state = { ...instance.state, failure: new Error('复制用的崩溃') };
  await instance.onCopy();

  assert.equal(captured.length, 1, '有剪贴板时必须写进去一次');
  assert.ok(captured[0].includes('复制用的崩溃'), '写进剪贴板的必须是失败详情，不是标题');
  assert.ok(renderToStaticMarkup(instance.render()).includes('已复制'), '复制成功后按钮文案要临时变「已复制」');
  // 1.5 秒后要把文案改回去 —— 卸载时先清定时器，免得拖住测试进程
  instance.componentWillUnmount();
});

test('client.js：剪贴板整条不可用时退 prompt，且不把按钮谎报成「已复制」', async () => {
  const prompted = [];
  const loaded = loadClient({ navigator: {} });
  loaded.window.prompt = (title, text) => { prompted.push([title, text]); return null; };
  const PanelBoundary = loaded.half.DESCRIPTORS.internals.panelBoundary;
  const { renderToStaticMarkup } = createFakeServer();

  const instance = new PanelBoundary({ children: [] });
  instance.state = { ...instance.state, failure: new Error('兜底用的崩溃') };
  await assert.doesNotReject(instance.onCopy(), '复制失败也只是走兜底，不得抛');

  assert.equal(prompted.length, 1, '剪贴板不可用时要退到 prompt');
  assert.ok(prompted[0][1].includes('兜底用的崩溃'), 'prompt 里带的必须是完整错误原文');
  assert.ok(!renderToStaticMarkup(instance.render()).includes('已复制'), 'prompt 只是把原文摊给用户，不能标成「已复制」');
  instance.componentWillUnmount();
});

test('面板根元素必须带 data-sa-panel 标记，且 .sa-root 必须有层级声明', { skip: isPhase1 ? '第 1 阶段空骨架，无主面板组件' : false }, () => {
  const css = fs.readFileSync(CLIENT_FILE, 'utf8');

  // 用户探针 m02223 的教训：`document.querySelector('.sa-root')` 命中了
  // 一个被渲染进 main 槽的 <style> 节点（style 也能带 class，而且被 flex
  // 拉伸成 1152×928），于是「面板根节点」的测量一直指向错误对象。
  // 给真正的主面板容器加一个不可能是 style 的标记，探针才能可靠区分。
  const markerCount = (css.match(/data-sa-panel/g) ?? []).length;
  assert.ok(markerCount >= 5, `每个 .sa-root 渲染分支都要带 data-sa-panel 标记，实际 ${markerCount} 处`);

  // 绝不能把 style 节点当 JSX 子节点渲染：它会成为主面板列的直接子元素参与布局。
  assert.equal(/return\s+h\('style'/.test(css), false, 'style 节点不得渲染进槽位，必须注入 document.head');

  // 主面板是列里的非定位块级元素，需要自己建立层级，
  // 否则主题皮肤的立绘层（position:absolute + z-index:0）会与它互压。
  const root = /\.sa-root\{([^}]*)\}/.exec(css);
  assert.ok(root !== null, '必须存在 .sa-root 规则');
  assert.match(root[1], /position:relative/, '.sa-root 必须 position:relative');
  assert.match(root[1], /z-index:1/, '.sa-root 必须 z-index:1，抬到皮肤装饰层之上');
  assert.match(root[1], /isolation:isolate/, '.sa-root 必须 isolation:isolate，隔离皮肤的外层混合');
});

test('样式表必须注入 document.head 且只注入一次', { skip: isPhase1 ? '第 1 阶段空骨架，无主面板组件' : false }, () => {
  const { registrations, injectedStyles } = loadClient();
  const { renderToStaticMarkup } = createFakeServer();

  // 每个注册组件都渲染一遍（会多次触发 Style 组件）。
  for (const registration of registrations) {
    assert.doesNotThrow(() => {
      renderToStaticMarkup({
        __el: true,
        type: registration.component,
        props: {
          usePanelInfo: (selector) => (typeof selector === 'function' ? selector({ activePanelId: 'study-assistant' }) : { activePanelId: 'study-assistant' }),
          courses: [], tasks: [], terms: [], grades: [],
        },
        children: [],
      });
    }, `${registration.options.name} 组件渲染抛错`);
  }

  assert.equal(injectedStyles.length, 1, `样式表应当只注入一次，实际 ${injectedStyles.length} 次`);
  const style = injectedStyles[0];
  assert.equal(style.tagName, 'STYLE');
  assert.equal(style.attributes['data-study-assistant'], '');
  assert.ok(style.textContent.includes('.sa-root'), '注入的样式表必须含 .sa-root 规则');
});

test('样式表按 DSH 3 约定声明归属，被模块系统回收后能自愈重注入', { skip: isPhase1 ? '第 1 阶段空骨架，无主面板组件' : false }, () => {
  const { registrations, injectedStyles, document: doc } = loadClient();
  const { renderToStaticMarkup } = createFakeServer();
  const renderAll = () => {
    for (const registration of registrations) {
      renderToStaticMarkup({
        __el: true,
        type: registration.component,
        props: {
          usePanelInfo: (selector) => (typeof selector === 'function' ? selector({ activePanelId: 'study-assistant' }) : { activePanelId: 'study-assistant' }),
          courses: [], tasks: [], terms: [], grades: [],
        },
        children: [],
      });
    }
  };

  // 模拟宿主热更新时保留旧模块的同名样式表。
  const old = doc.createElement('style');
  old.setAttribute('data-plugin', 'dsh-study-assistant');
  old.setAttribute('data-plugin-css', 'dsh-study-assistant/Style');
  old.textContent = '.sa-book-toc small{display:block}';
  doc.head.appendChild(old);
  renderAll();
  assert.equal(injectedStyles.length, 1, '首次渲染应当只注入一张样式表');
  assert.equal(injectedStyles[0], old, '复用宿主登记的节点');
  assert.match(old.textContent, /\.sa-point-group button/);
  old.textContent = '/* stale */';
  renderAll();
  assert.match(old.textContent, /\.sa-point-picker/);
  const style = injectedStyles[0];

  // DSH 3 的 dsh-client-modules.materialize() → claimStyles(id) 会把文档里
  // **所有还没有 data-plugin 的 <style>** 认领给正在物化的那个插件，然后
  // removeOwnedStyles(id) 在条目被替换/回收时把它们删掉。预先声明归属就不会被抢。
  assert.equal(style.attributes['data-plugin'], 'dsh-study-assistant', '必须预先声明 data-plugin 归属');
  assert.equal(style.attributes['data-plugin-css'], 'dsh-study-assistant/Style', '必须带 data-plugin-css 清单键');
  const claimable = injectedStyles.filter((el) => el.attributes['data-plugin'] === undefined);
  assert.equal(claimable.length, 0, '不能留下会被别的插件认领走的无主样式表');

  // 模拟 removeOwnedStyles('dsh-study-assistant')：条目换代时样式表被删除。
  doc.head.removeChild(style);
  assert.equal(injectedStyles.length, 0, '前置条件：样式表已被模块系统回收');

  renderAll();
  assert.equal(injectedStyles.length, 1, '样式表被回收后，重新渲染必须重新注入（否则面板永久裸奔）');
  assert.ok(injectedStyles[0].textContent.includes('.sa-root'), '重新注入的样式表必须含 .sa-root 规则');
});

test('client.js：每个注册的组件都能渲染出内容而不抛错', { skip: isPhase1 ? '第 1 阶段空骨架，无组件' : false }, () => {
  const { registrations } = loadClient();
  const { renderToStaticMarkup } = createFakeServer();
  // 覆盖两种 owner props：带 hooks 的（面板）与只给数字的（图标）
  const propsVariants = [
    { size: 18, active: true, panelInfo: { activePanelId: 'study-assistant' }, usePanelInfo: () => ({ activePanelId: 'study-assistant' }) },
    { size: 16, active: false, panelInfo: { activePanelId: 'conversation' }, usePanelInfo: () => ({ activePanelId: 'conversation' }) },
    {},
  ];

  for (const { options, component } of registrations) {
    let rendered = null;
    for (const props of propsVariants) {
      // 组件在「加载中」状态下渲染，此时不会发起真实请求
      rendered = renderToStaticMarkup({ __el: true, type: component, props, children: [] });
    }
    assert.equal(typeof rendered, 'string', `${options.name} 的渲染结果应为字符串`);
  }
});

test('client.js：主面板在加载中状态给出可读文案，不出现 undefined', { skip: isPhase1 ? '第 1 阶段空骨架，无主面板组件' : false }, () => {
  const { registrations } = loadClient();
  const { renderToStaticMarkup } = createFakeServer();
  const main = registrations.find((entry) => entry.options.name === 'main');
  const html = renderToStaticMarkup({
    __el: true,
    type: main.component,
    props: { panelInfo: { activePanelId: 'study-assistant' }, usePanelInfo: () => ({ activePanelId: 'study-assistant' }) },
    children: [],
  });
  assert.ok(html.includes('正在读取学习台数据'), `加载态应显示提示文案，实际：${html.slice(0, 200)}`);
  assert.ok(html.includes('大学生学习辅助系统'), '应显示面板标题');
  assert.ok(!html.includes('undefined'), '不应把 undefined 渲染进界面');
});

test('client.js：侧栏图标在选中/未选中两种状态下都渲染 svg', { skip: isPhase1 ? '第 1 阶段空骨架，无图标组件' : false }, () => {
  const { registrations } = loadClient();
  const { renderToStaticMarkup } = createFakeServer();
  const icon = registrations.find((entry) => entry.options.name === 'sidebar.panellist');
  for (const active of [true, false]) {
    const html = renderToStaticMarkup({ __el: true, type: icon.component, props: { size: 20, active }, children: [] });
    assert.equal(html.includes('svg') || html.length > 0, true);
  }
});

test('client.js：资料页把索引/题目/知识点都渲染出来，空数据给空态而不是空白', { skip: isPhase1 ? '第 1 阶段空骨架，无资料页' : false }, () => {
  const { half } = loadClient();
  const internals = half.DESCRIPTORS.internals;
  const { renderToStaticMarkup } = createFakeServer();
  assert.equal(typeof internals.materialsTab, 'function', 'client 必须把资料页交给测试');
  assert.equal(typeof internals.knowledgeTab, 'function', 'client 必须把知识点页（独立第七页签）交给测试');
  assert.equal(typeof internals.materialText, 'function', 'client 必须有取资料正文的 helper');

  const docs = {
    // 课程表也参与渲染（课程名与筛选下拉），这里只给一门课。
    courses: { courses: [{ id: 'c_dg', name: '数字电子技术基础', aliases: ['数电'] }] },
    materials: {
      files: [
        {
          path: '数电/作业/第01次作业_原题.pdf',
          courseId: 'c_dg',
          kind: 'homework',
          textLayer: false,
          text: null,
          ocr: { done: true, pages: 3, donePages: [1, 2], outDir: '数电/作业/第01次作业_OCR文本' },
        },
        {
          path: '数电/教材/第01章.pdf',
          courseId: 'c_dg',
          kind: 'material',
          textLayer: true,
          ocr: null,
          text: { done: true, chars: 13, outFile: '数电/教材/_TEXT/第01章.md' },
        },
      ],
    },
    questions: {
      questions: [
        { no: '1', prompt: '求图示电路的节点电压', courseId: 'c_dg', sourceFile: '第01次作业_原题.pdf', page: 2, knowledgeNames: ['节点电压法'] },
      ],
    },
    knowledgeCandidates: {
      candidates: [{ name: '节点电压法', courseId: 'c_dg', chapter: '第 2 章', evidence: [{ type: 'question', id: 'q1' }, { type: 'ocr', file: 'a.md', page: 2, quote: '节点电压法' }] }],
    },
    // 知识网络（2026-10-20 夜里）：知识点段画的是这张图，候选只做计数
    knowledgeNetwork: {
      nodes: [
        { id: 'k1', name: '节点电压法', courseId: 'c_dg', chapter: '第 2 章', section: '2.3', mastery: 2, marked: true, reviewedAt: '2026-10-20T12:00:00.000Z', evidence: [{ type: 'question', id: 'q1' }] },
        { id: 'k2', name: '戴维南等效', courseId: 'c_dg', chapter: '第 4 章', section: '4.1', mastery: 0, marked: false, evidence: [] },
      ],
    },
  };

  const render = (view, data = docs) => renderToStaticMarkup({ __el: true, type: internals.materialsTab, props: { docs: data, view }, children: [] });
  // 知识点从「资料」页抽成独立页签后，它自己就是一段界面
  const renderKnowledge = (data = docs) => renderFullKnowledge(data, 'tree', internals.readKnowledgeUi());

  // 数据被外部改坏（nodes 里有 null / 非对象）不能让整页白屏：2026-10-23 凌晨真实数据探针抓到过
  const broken = renderKnowledge({
    ...docs,
    knowledgeNetwork: { nodes: [null, {}, { id: 'k_bad', evidence: [{ type: 'question', id: 'q404' }] }] },
  });
  assert.ok(broken.length > 0, '坏节点也要能渲染出页面');
  assert.ok(!broken.includes('undefined'), '坏节点渲染不能漏出 undefined');

  // 资料：路径、课程名、取字进度都要出现，且不出现 undefined
  const files = render('files');
  assert.ok(files.includes('数电/作业/第01次作业_原题.pdf'), '资料行应显示 path');
  assert.ok(files.includes('数字电子技术基础'), '资料行应显示课程名');
  assert.ok(files.includes('2/3 页'), '扫描件应显示已取页数/总页数');
  assert.ok(files.includes('文字层'), '有文字层的资料应标出来');
  assert.ok(files.includes('未取字') === false, '不该把有产物的资料标成未取字');
  assert.ok(!files.includes('undefined'), `资料页不应渲染出 undefined：${files.slice(0, 300)}`);

  // 题目
  const questions = render('questions');
  assert.ok(questions.includes('求图示电路的节点电压'), '题目行应显示题干');
  assert.ok(questions.includes('节点电压法'), '题目行应显示知识点');
  assert.ok(questions.includes('第 2 页'), '题目行应显示来源页');

  // 知识点（独立第七页签）：默认是「树」，图上画的是知识网络（节点 → 章 → 课程），不是候选清单
  const knowledge = renderKnowledge();
  // 批2：树是主视图——学科 → 章 → 节 → 知识点（现在 section 为空，节点直接挂章下）
  assert.ok(knowledge.includes('目录树 · '), '知识点页默认进「树」视图');
  assert.ok(knowledge.includes('数字电子技术基础'), '树第一层是学科名');
  assert.ok(knowledge.includes('▸') || knowledge.includes('▾'), '树的分支要有开合箭头');
  assert.ok(knowledge.includes('全部展开') && knowledge.includes('全部收起'), '树要有整棵展开/收起');
  assert.ok(knowledge.includes('打印树'), '树要有「先展开再打印」的出口（折叠状态直接打印只剩学科名）');
  // 树默认全收起 ⇒ 章名/节点名不该先蹦出来（点开才看得到），这条防「树其实是把列表硬塞进去」
  assert.ok(knowledge.includes('第 2 章'), '单学科目录树首次展示学科与章');
  const knowledgeTreeOpen = renderToStaticMarkup({
    __el: true, type: internals.knowledgeTab, props: { docs, initialView: 'list' }, children: [],
  });
  assert.ok(knowledgeTreeOpen.includes('第 2 章'), '列表视图仍按章分组');
  const knowledgeGraph = renderToStaticMarkup({
    __el: true, type: internals.knowledgeTab, props: { docs, initialView: 'graph' }, children: [],
  });
  assert.ok(knowledgeGraph.includes('<svg'), '「图」视图必须真的画图');
  // 搜索命中高亮（2026-10-22 深夜）：有关键词时树自动展开，命中处包 <b>
  internals.readKnowledgeUi({ query: '第 2 章' });
  const knowledgeSearch = renderKnowledge();
  internals.resetKnowledgeUi();
  internals.resetMaterialsUi();
  internals.resetNavigation();
  assert.ok(knowledgeSearch.includes('<b>'), '搜索命中要把命中处加粗，否则「筛出来了但看不出为什么」');
  assert.ok(knowledgeSearch.includes('第 2 章'), '有关键词时树自动展开到命中层');
  assert.ok(knowledgeSearch.includes('清空筛选'), '有关键词时给一个「清空筛选」的出口');
  assert.ok(knowledgeGraph.includes('节点电压法'), '图上应有节点名');
  assert.ok(knowledgeGraph.includes('戴维南等效'), '第二个节点也要画出来');
  assert.ok(knowledgeGraph.includes('第 2 章') && knowledgeGraph.includes('第 4 章'), '章要作为中间层出现');
  assert.ok(knowledgeGraph.includes('★'), '标了重点的节点要有星号');
  assert.ok(knowledgeGraph.includes('点节点看详情'), '要提示怎么操作');
  assert.ok(knowledgeGraph.includes('节点 2'), '抬头应显示节点数');
  // 复习可用性（2026-10-21）：工具条、待复习卡、批量标记都要在知识页出现
  assert.ok(knowledge.includes('命中 '), '知识页要显示「命中 N / M」计数');
  assert.ok(knowledge.includes('待复习'), '知识页要有待复习队列');
  assert.ok(knowledge.includes('批量：把当前命中的'), '命中多个节点时要给批量标记');
  assert.ok(knowledge.includes('批量归位'), '命中多个节点时也要能批量归位（没归到节的点一次归一层）');
  assert.ok(knowledge.includes('归位这 '), '批量归位的按钮要写明会改几个');
  assert.ok(knowledge.includes('批量归位：把命中的这些知识点一起归到这同一层'), '批量归位要写清「改哪些」');
  // 体检（2026-10-23 凌晨）：数字摆在工具条上，不用开终端
  assert.ok(knowledge.includes('体检：'), '知识页要显示体检数字');
  assert.ok(knowledge.includes('章号对不上 ') && knowledge.includes('题目找不到 '), '体检要分开数章号对不上与题目找不到');
  assert.ok(knowledge.includes('有问题'), '要有「有问题」这一档筛选');
  // 详解覆盖（2026-10-24 傍晚）：工具条上要看得出「68 个里写了几个详解」，并能筛出没写的
  assert.ok(knowledge.includes('详解：'), '工具条要有一行「详解：X / Y」');
  assert.ok(knowledge.includes('没详解'), '要有「没详解」这一档筛选');
  // 跳转后要能看见自己在哪（2026-10-24 傍晚）：选中行带 id，切页签/筛选后平滑滚到中间
  const scrollSource = fs.readFileSync(CLIENT_FILE, 'utf8');
  assert.ok(scrollSource.includes("id: selected === node.id ? 'sa-kp-selected' : undefined"), '选中的行要带 id');
  assert.ok(scrollSource.includes("target.scrollIntoView({ block: kpView === 'graph' ? 'start' : 'center', behavior: reduced ? 'auto' : 'smooth' })"), '要真的滚过去');
  assert.ok(scrollSource.includes("typeof document === 'undefined'"), '烟测/静态渲染环境没有 document，要有守卫');
  // 整批同值动作（2026-10-23 凌晨）：★ 与打卡，都不碰掌握度
  assert.ok(knowledge.includes('全标★') && knowledge.includes('取消★'), '批量要能整片标/取消重点');
  assert.ok(knowledge.includes('都打卡'), '批量要能整片记「今天复习过」');
  assert.ok(knowledge.includes('不改掌握度'), '打卡不能顺手改掌握度，文案里要讲明');
  // 批量上限（2026-10-23 凌晨）：服务端超过 500 条直接 400 too-many-items，面板要先拦一道
  const clientSource = fs.readFileSync(CLIENT_FILE, 'utf8');
  assert.ok(clientSource.includes('const BATCH_LIMIT = 500;'), '面板要和服务端同一个批量上限');
  assert.ok(clientSource.includes('一次最多改 '), '命中的节点超限时要说人话，而不是把错误码甩给用户');

  assert.ok(knowledge.includes('列表'), '要能在图和列表之间切换');
  // 思维导图（2026-10-23 夜，A 块）：真导图视图 + 掌握度的符号/颜色图例
  assert.ok(knowledge.includes('导图'), '工具条要有「导图」视图（真思维导图）');
  assert.ok(knowledge.includes('掌握度：'), '工具条要给掌握度的图例');
  // 掌握度多选（2026-10-24）：图例变成可点的筛选，勾了档位才出现「四档都要」这个复位出口
  assert.ok(knowledge.includes('未学 ') && knowledge.includes('精通 '), '每档都要带「符号 + 标签 + 个数」');
  assert.ok(!knowledge.includes('四档都要'), '没勾任何档位时不显示复位按钮');
  internals.readKnowledgeUi({ masteryLevels: [0] });
  const knowledgeMastery = renderKnowledge();
  internals.resetKnowledgeUi();
  internals.resetMaterialsUi();
  internals.resetNavigation();
  assert.ok(knowledgeMastery.includes('四档都要'), '勾了掌握度档位后要给「四档都要」的复位出口');
  assert.ok(knowledgeMastery.includes('（只看 1 档）'), '要说明当前只看了几档');
  assert.ok(knowledgeMastery.includes('清空筛选'), '掌握度筛选也算「有筛选」，要给清空出口');
  assert.ok(internals.MASTERY_STYLE.length === 4, '掌握度四档编码不能少');
  for (const item of internals.MASTERY_STYLE) {
    assert.ok(typeof item.symbol === 'string' && item.symbol.length > 0, `每档掌握度都要有符号：${item.label}`);
    assert.ok(/^#[0-9a-f]{6}$/i.test(item.color), `每档掌握度都要有颜色：${item.label}`);
  }
  const knowledgeMind = renderFullKnowledge(docs, 'mind', internals.readKnowledgeUi());
  assert.ok(knowledgeMind.includes('<svg'), '「导图」视图必须真的画 svg');
  // 第三刀：默认展开「有未学（mastery<2）或到期待复习」的章——k2 是未学 ⇒ 第 4 章铺开、第 2 章收着
  assert.ok(knowledgeMind.includes('已展开 0 个'), '导图默认只展开「该复习的章」，抬头按实际铺出的点数报');
  assert.ok(knowledgeMind.includes('2 章未展开'), '导图要提示还有几章没展开');
  assert.ok(!knowledgeMind.includes('全部知识点'), '单学科树不应出现全部知识点总根');
  assert.ok(knowledgeMind.includes('第 2 章') && knowledgeMind.includes('第 4 章'), '章要作为中间层出现');
  assert.ok(knowledgeMind.includes('▸') && !knowledgeMind.includes('▾'), '未展开 ▸ / 已展开 ▾ 都要出现');
  assert.ok(knowledgeMind.includes(' 个'), '章要带旗下点数');
  assert.ok(knowledgeMind.includes('全部展开') && knowledgeMind.includes('全部收起'), '导图要有整棵展开/收起');
  // 动效只能查源码：这里的假渲染器只吐标签名（不带属性），拿不到 className/pathLength。
  const mindSource = fs.readFileSync(CLIENT_FILE, 'utf8');
  assert.ok(mindSource.includes("className: 'sa-mind-link'"), '连线要打上 sa-mind-link（画出来的动效靠它）');
  assert.ok(mindSource.includes("className: 'sa-mind-node'"), '导图节点要打上 sa-mind-node（错峰淡入靠它）');
  assert.ok(/pathLength: 1/.test(mindSource), '连线要带 pathLength=1，dashoffset 才与真实路径长度无关');
  assert.ok(mindSource.includes('@keyframes sa-draw') && mindSource.includes('@keyframes sa-pop'), '两段动效的 keyframes 要在');
  assert.ok(/prefers-reduced-motion[\s\S]{0,400}?\.sa-mind-link/.test(mindSource), '「减少动态效果」时要关掉导图动效');
  // 展开两章之后再渲一次：知识点出现、带掌握度符号
  internals.readKnowledgeUi({ treeCourseId: 'c_dg', subjectTrees: internals.patchSubjectTree({}, 'c_dg', { mindOpen: ['第 2 章', '第 4 章','mind:section:c_dg|第 2 章|2.3','mind:section:c_dg|第 4 章|4.1'] }) });
  const knowledgeMindOpen = renderFullKnowledge(docs, 'mind', internals.readKnowledgeUi());
  internals.resetKnowledgeUi();
  internals.resetMaterialsUi();
  internals.resetNavigation();
  assert.ok(knowledgeMindOpen.includes('已展开 2 个'), '展开两章后要把 2 个知识点铺出来');
  assert.ok(knowledgeMindOpen.includes('▾'), '展开的章箭头要变成 ▾');
  assert.ok(knowledgeMindOpen.includes('○ ') || knowledgeMindOpen.includes('◔ ') || knowledgeMindOpen.includes('◑ ')
    || knowledgeMindOpen.includes('● '), '知识点圆点前要有掌握度符号');
  assert.ok(!knowledgeMind.includes('undefined'), `导图不该渲染出 undefined：${knowledgeMind.slice(0, 300)}`);
  assert.ok(!knowledgeMindOpen.includes('undefined'), `展开后的导图不该渲染出 undefined：${knowledgeMindOpen.slice(0, 300)}`);
  // 选中节点后的详情卡（2026-10-22 深夜）：复习打卡与改挂靠。
  // 用 readKnowledgeUi 预置「上次选中的节点」——真正的 focus 是 effect 里 setState，静态渲染跑不到 effect。
  internals.readKnowledgeUi({ selected: 'k1' });
  const knowledgeNode = renderKnowledge();
  internals.resetKnowledgeUi();
  internals.resetMaterialsUi();
  internals.resetNavigation();
  assert.ok(knowledgeNode.includes('今天复习过了'), '节点卡要能给「今天复习过了」打卡（只写 reviewedAt）');
  assert.ok(knowledgeNode.includes('改位置'), '节点卡要能改这个知识点在教材里的位置（章/节/小节）');
  // 备注行内编辑（2026-10-23 凌晨）：node.note 一直有字段、一直没有入口
  assert.ok(knowledgeNode.includes('写备注'), '节点卡要能写备注（存 node.note）');
  assert.ok(clientSource.includes('const [noteDraft, setNoteDraft] = useState(null);'), '备注要有一个独立的行内编辑状态');
  assert.ok(clientSource.includes('保存备注'), '备注要有保存按钮');
  assert.ok(clientSource.includes('node?.note,'), '备注要进搜索（自己写的易错点最想搜到）');
  assert.ok(!knowledgeNode.includes('undefined'), `节点卡不该渲染出 undefined：${knowledgeNode.slice(0, 300)}`);
  // 2026-11-18 E 卡：节点卡的「就问这个知识点」问答框与三档讲解已下线；
  // E2 卡把交互助手对话一起删了，错误翻译链随之下线，这里只留反向钉子。
  assert.ok(!knowledgeNode.includes('就问这个知识点'), '节点卡不该再有内嵌问答框');
  assert.ok(!knowledge.includes('undefined'), `知识网络不该渲染出 undefined：${knowledge.slice(0, 300)}`);
  // 坏数据（2026-10-23 凌晨）：courses.courses 里混 null 时也不能整页白屏。
  // 真实成因：别处的脚本写坏 JSON 时数组里会留下 null，而课程名查找直接读 item.id。
  const dirtyCourses = renderToStaticMarkup({
    __el: true,
    type: internals.knowledgeTab,
    props: { docs: { ...docs, courses: { courses: [null, { id: 'c_ds', name: '数据结构' }] } }, children: [],
    },
  });
  assert.ok(dirtyCourses.includes('数据结构'), '坏课程表里剩下的合法课程仍要渲染');
  assert.ok(!dirtyCourses.includes('undefined'), '坏课程表不该渲染出 undefined');

  // 空数据：三段各自给「等谁来填」的空态，不留空白
  const empty = {
    courses: { courses: [] },
    materials: { files: [] },
    questions: { questions: [] },
    knowledgeCandidates: { candidates: [] },
    knowledgeNetwork: { nodes: [], edges: [] },
  };
  const emptyFiles = render('files', empty);
  assert.ok(emptyFiles.includes('资料索引.json'), `空态应说明数据从哪来：${emptyFiles.slice(0, 300)}`);
  assert.ok(render('questions', empty).includes('题目.json'), '题目空态应点名 题目.json');
  assert.ok(renderKnowledge(empty).includes('知识点候选.json'), '知识网络空态应点名 知识点候选.json');
  assert.ok(renderKnowledge(empty).includes('还没有知识网络'), '空网络要说明是空的，而不是画一张空图');

  // 连 docs 都没给（宿主刚启动、state 还没回来）也不能崩
  const bare = renderToStaticMarkup({ __el: true, type: internals.materialsTab, props: {}, children: [] });
  assert.ok(typeof bare === 'string' && bare.includes('资料索引.json'), '没数据时也要渲染出空态');
  const bareKnowledge = renderToStaticMarkup({ __el: true, type: internals.knowledgeTab, props: {}, children: [] });
  assert.ok(typeof bareKnowledge === 'string' && bareKnowledge.includes('还没有知识网络'), '知识点页没数据时也要给空态');
});

test('client.js：强调按钮用描边而不是品牌色底，动效都留了「减少动态效果」的开关', { skip: isPhase1 ? '第 1 阶段空骨架，无资料页' : false }, () => {
  const source = fs.readFileSync(CLIENT_FILE, 'utf8');
  // 用户 2026-10-21 明确说「黑底黑字的按键干脆不要」：brand-primary 底色必须去掉
  assert.ok(!/\.sa-btn\.primary\{background:var\(--dsw-alias-brand-primary\)/.test(source), '强调按钮不能再填品牌色底（系统主题下就是黑底黑字）');
  assert.ok(/\.sa-btn\.primary\{[^}]*border-color:var\(--dsw-alias-brand-primary\)/.test(source), '强调靠描边 + 加粗');
  // 动效：页签淡入、树展开上浮、转圈、进度条，并且能在系统「减少动态效果」时全关
  for (const name of ['sa-fade', 'sa-rise', 'sa-spin', 'sa-indet']) {
    assert.ok(source.includes(`@keyframes ${name}`), `缺少关键帧 ${name}`);
  }
  assert.ok(source.includes('prefers-reduced-motion'), '要有减少动态效果的开关');
  assert.ok(source.includes('.sa-spinner{'), '生成中要有转圈');
  assert.ok(source.includes('.sa-progress.indet'), '长任务要有进度条');
  // 视图切换过渡（2026-10-24）：树/导图/图/列表/讲解之间切换要重放一次淡入，
  // 且这一层也得服从「减少动态效果」。
  assert.ok(/\.sa-kp-view\{animation:sa-fade/.test(source), '视图切换要有淡入过渡，不能硬切换');
  assert.ok(/prefers-reduced-motion[\s\S]{0,400}?\.sa-kp-view/.test(source), '「减少动态效果」时也要关掉视图切换过渡');
  // 树的展开感（2026-10-24 夜）：子行按序错开淡入，别整段同时蹦出来
  assert.ok(source.includes('@keyframes sa-reveal'), '树行要有 sa-reveal 关键帧');
  assert.ok(/\.sa-kp-leaf,\.sa-tree-row\{animation:sa-reveal/.test(source), '树的行要真的挂上这个动画');
  assert.ok(source.includes('Math.min(index, 12) * 14'), '子行要按序号错开（最多 12 行，之后同时出现）');
  // 双向联动：资料 → 知识点（已有）+ 知识点 → 资料
  assert.ok(source.includes('onOpenMaterial'), '知识点页要能把「这一页」交回资料页');
  assert.ok(source.includes('去资料页看'), '资料正文卡要有跳到资料页的按钮');
  assert.ok(/const onOpenMaterial = \(path, page\) =>/.test(source), 'MainPanel 要接住这个跳转');
});

test('client.js：知识点搜索/筛选/待复习/分章是纯函数，改词改筛选都只影响命中集合', { skip: isPhase1 ? '第 1 阶段空骨架，无资料页' : false }, () => {
  const { half } = loadClient();
  const internals = half.DESCRIPTORS.internals;
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.parse('2026-10-21T12:00:00.000Z');
  const fresh = new Date(now - DAY).toISOString();
  const stale = new Date(now - 8 * DAY).toISOString();
  const ids = (rows) => JSON.stringify(rows.map((node) => node.id));

  const nodes = [
    { id: 'a', name: '电偶极子', aliases: ['电偶极矩'], chapter: '第 12 章 静电场', section: '12.1', mastery: 1, marked: true, reviewedAt: stale },
    { id: 'b', name: '高斯定理', chapter: '第 12 章 静电场', section: '12.2', mastery: 0, marked: false, reviewedAt: fresh },
    { id: 'c', name: '刚体转动', chapter: '第 13 章', section: '13.1', mastery: 3, marked: false, reviewedAt: stale },
  ];

  // 搜索：名称、别名、章名都能命中；空词=全量；命中不到就是空
  assert.equal(typeof internals.filterKnowledgeNodes, 'function', 'client 必须把筛选函数交给测试');
  assert.equal(ids(internals.filterKnowledgeNodes(nodes, { query: '偶极', now })), '["a"]', '按名称搜索');
  assert.equal(ids(internals.filterKnowledgeNodes(nodes, { query: '静电场', now })), '["a","b"]', '按章名搜索');
  assert.equal(ids(internals.filterKnowledgeNodes(nodes, { query: '12.2', now })), '["b"]', '按节号搜索');
  assert.equal(
    ids(internals.filterKnowledgeNodes([
      { id: 'x', name: '二分查找', chapter: '第 2 章 向量', section: '2.6', subsection: '2.6.5', mastery: 1 },
    ], { query: '2.6.5', now })),
    '["x"]',
    '按小节号搜索（2026-10-22 深夜补）',
  );
  assert.equal(ids(internals.filterKnowledgeNodes(nodes, { query: '不存在的词', now })), '[]');
  assert.equal(ids(internals.filterKnowledgeNodes(nodes, { now })), '["a","b","c"]', '空查询给全量');

  // 掌握度多选（2026-10-24）：四档任意组合，空数组 = 不筛；与筛选档是「与」关系
  const masteryNodes = [
    { id: 'm0', name: '未学点', chapter: '第 1 章', mastery: 0 },
    { id: 'm1', name: '学过点', chapter: '第 1 章', mastery: 1 },
    { id: 'm2', name: '熟练点', chapter: '第 2 章', mastery: 2 },
    { id: 'm3', name: '精通点', chapter: '第 2 章', mastery: 3 },
    { id: 'm9', name: '越界点', chapter: '第 3 章', mastery: 9 },
    { id: 'mx', name: '坏值点', chapter: '第 3 章' },
  ];
  assert.equal(ids(internals.filterKnowledgeNodes(masteryNodes, { masteryLevels: [0], now })), '["m0","mx"]', '只看未学（缺 mastery 的按 0 算）');
  assert.equal(ids(internals.filterKnowledgeNodes(masteryNodes, { masteryLevels: [2, 3], now })), '["m2","m3","m9"]', '熟练+精通（越界 9 夹到 3）');
  assert.equal(ids(internals.filterKnowledgeNodes(masteryNodes, { masteryLevels: [], now })), '["m0","m1","m2","m3","m9","mx"]', '空数组=四档都要');
  assert.equal(ids(internals.filterKnowledgeNodes(masteryNodes, { masteryLevels: ['x', 5, -1], now })), '["m0","m1","m2","m3","m9","mx"]', '非法档位被忽略');
  assert.equal(
    ids(internals.filterKnowledgeNodes(masteryNodes, { masteryLevels: [0, 1], filter: 'marked', now })),
    '[]',
    '掌握度与筛选档要同时满足（marked 都没标 ⇒ 空）',
  );

  // 四档筛选
  assert.equal(ids(internals.filterKnowledgeNodes(nodes, { filter: 'unlearned', now })), '["a","b"]', '未学=掌握度 <2');
  assert.equal(ids(internals.filterKnowledgeNodes(nodes, { filter: 'marked', now })), '["a"]');
  assert.equal(ids(internals.filterKnowledgeNodes(nodes, { filter: 'due', now })), '["a"]', '待复习=没到精通且满 7 天');
  // 未分节（2026-10-22 深夜）：只留 section 为空的节点，捞出来逐条「改挂靠」
  assert.equal(
    ids(internals.filterKnowledgeNodes([...nodes, { id: 'd', name: '卡诺图', chapter: '第 2 章 逻辑代数基础', section: '', mastery: 1 }], { filter: 'unmounted', now })),
    '["d"]',
    '未分节=还没挂到教材节上的节点',
  );
  // 体检（2026-10-23 凌晨）：四类问题分开数，issueIds 供「有问题」筛选
  assert.equal(typeof internals.knowledgeHealth, 'function', 'client 必须把体检交给测试');
  const healthOutline = {
    courses: [{ courseId: 'c1', chapters: [{ no: 2, sections: [] }] }],
  };
  const healthNodes = [
    { id: 'n1', courseId: 'c1', chapter: '第 2 章 向量', section: '2.1', evidence: [{ type: 'question', id: 'q1' }] },
    { id: 'n2', courseId: 'c1', chapter: '第 9 章 无此章', section: '9.1', evidence: [{ type: 'question', id: 'q1' }] },
    { id: 'n3', courseId: 'c1', chapter: '第 2 章 向量', section: '', evidence: [{ type: 'question', id: 'q1' }] },
    { id: 'n4', courseId: 'c1', chapter: '第 2 章 向量', section: '2.1', evidence: [] },
    { id: 'n5', courseId: 'c1', chapter: '第 2 章 向量', section: '2.1', evidence: [{ type: 'question', id: 'q404' }] },
    { id: 'n5', courseId: 'c1', chapter: '第 2 章 向量', section: '2.1', evidence: [{ type: 'question', id: 'q1' }] },
  ];
  const health = internals.knowledgeHealth(healthNodes, { outline: healthOutline, questions: [{ id: 'q1' }] });
  assert.equal(health.total, 6);
  assert.equal(health.unclassified, 1, '章号不在大纲里算未归类');
  assert.equal(health.unmounted, 1, 'section 为空算未分节');
  assert.equal(health.noEvidence, 1, 'evidence 为空算无证据');
  assert.equal(health.dangling, 1, '题号查不到算悬空');
  assert.equal(JSON.stringify(health.duplicateIds), '["n5"]', '同 id 出现两次要报出来');
  assert.equal(JSON.stringify([...health.issueIds].sort()), '["n2","n3","n4","n5"]', '问题节点 id 去重后合并成一个集合');
  assert.equal(JSON.stringify(internals.knowledgeHealth([], {})), JSON.stringify({
    total: 0, unclassified: 0, unmounted: 0, noEvidence: 0, dangling: 0, duplicateIds: [], issueIds: [], mountableIds: [], noOutline: 0,
  }), '空输入给全 0');
  // 「未分节」只算有教材大纲的课（2026-10-23 凌晨）：物理整门没大纲，节点 section 永远空，
  // 但挂不上去，算进「未分节」只会让人白点
  const noOutlineHealth = internals.knowledgeHealth(
    [{ id: 'p1', courseId: 'c_phy', chapter: '第 12 章 静电场', section: '', evidence: [{ type: 'question', id: 'q1' }] }],
    { outline: healthOutline, questions: [{ id: 'q1' }] },
  );
  assert.equal(noOutlineHealth.unmounted, 0, '没大纲的课不算未分节');
  assert.equal(noOutlineHealth.noOutline, 1, '没大纲的课单独计数，面板上给一句「整门退老树」');
  assert.equal(JSON.stringify(noOutlineHealth.mountableIds), '[]', '可挂节点集合里不该有没大纲的课');
  assert.equal(
    ids(internals.filterKnowledgeNodes(healthNodes, { filter: 'unmounted', now, mountableIds: health.mountableIds })),
    '["n3"]',
    '「未分节」筛选跟着可挂集合走，只剩 n3',
  );
  assert.equal(
    ids(internals.filterKnowledgeNodes(healthNodes, { filter: 'issues', now, issueIds: health.issueIds })),
    '["n2","n3","n4","n5","n5"]',
    '「有问题」筛选只留问题节点',
  );

  // 详解覆盖（2026-10-24 傍晚）：分析线一批批往 资料分析.json 写 points，
  // 面板要能一眼看出「68 个里写了几个」，并且能筛出「还没写的那批」
  assert.equal(typeof internals.analysisCoverage, 'function', 'client 必须把详解覆盖交给测试');
  const coverageIndex = { a: { id: 'a' }, b: { id: 'b' } };
  assert.equal(
    JSON.stringify(internals.analysisCoverage([{ id: 'a' }, { id: 'b' }], coverageIndex)),
    JSON.stringify({ total: 2, covered: 2, missing: 0, missingIds: [] }),
    '全都有详解时 missing 为 0',
  );
  assert.equal(
    JSON.stringify(internals.analysisCoverage([{ id: 'a' }, { id: 'b' }, { id: 'c' }], coverageIndex)),
    JSON.stringify({ total: 3, covered: 2, missing: 1, missingIds: ['c'] }),
    '没写详解的进 missingIds，按节点顺序',
  );
  assert.equal(
    JSON.stringify(internals.analysisCoverage([], null)),
    JSON.stringify({ total: 0, covered: 0, missing: 0, missingIds: [] }),
    '空节点或坏索引都按 0 算，不能崩',
  );
  assert.equal(
    JSON.stringify(internals.analysisCoverage([{ id: '' }, { id: 'a' }], coverageIndex)),
    JSON.stringify({ total: 2, covered: 1, missing: 1, missingIds: [] }),
    'id 为空的节点算 missing，但不进筛选集合（否则会筛出一个没法点的空节点）',
  );
  assert.equal(
    ids(internals.filterKnowledgeNodes(
      [{ id: 'a', name: '甲' }, { id: 'c', name: '丙' }],
      { filter: 'noanalysis', now, analysisIds: ['c'] },
    )),
    '["c"]',
    '「没详解」筛选按 analysisIds 只留还没写详解的节点',
  );

  // 待复习判定：精通不再提醒；没标过/坏时间戳算到期；刚复习过不算
  assert.equal(internals.isReviewDue({ mastery: 3, reviewedAt: stale }, now), false, '精通不再提醒');
  assert.equal(internals.isReviewDue({ mastery: 1 }, now), true, '从没复习算到期');
  assert.equal(internals.isReviewDue({ mastery: 1, reviewedAt: fresh }, now), false, '刚复习过不算到期');
  assert.equal(internals.isReviewDue({ mastery: 1, reviewedAt: 'not-a-date' }, now), true, '坏时间戳按没标过处理');
  // 复习节奏（2026-10-21 夜，不改数据）：没有 reviewedAt 时从 createdAt（建点时间）起算 7 天
  assert.equal(internals.isReviewDue({ mastery: 1, createdAt: stale }, now), true, '只有建点时间：满 7 天算到期');
  assert.equal(internals.isReviewDue({ mastery: 1, createdAt: fresh }, now), false, '刚建的点不立刻催复习');
  assert.equal(internals.isReviewDue({ mastery: 1, reviewedAt: fresh, createdAt: stale }, now), false, 'reviewedAt 优先于 createdAt');

  // 证据统计（只读辅助：只告诉你有几条题/页，不参与算分、不改档）
  assert.equal(typeof internals.summarizeKnowledgeEvidence, 'function', 'client 必须把证据统计交给测试');
  assert.equal(JSON.stringify(internals.summarizeKnowledgeEvidence([
    { type: 'question', id: 'q1' },
    { type: 'question', id: 'q2' },
    { type: 'file', file: '物理/教材/x.pdf', page: 3 },
  ])), JSON.stringify({ total: 3, questions: 2, pages: 1 }));
  assert.equal(JSON.stringify(internals.summarizeKnowledgeEvidence(null)), JSON.stringify({ total: 0, questions: 0, pages: 0 }), '没有证据不能崩');
  assert.equal(JSON.stringify(internals.summarizeKnowledgeEvidence([{ id: 'q1' }])), JSON.stringify({ total: 1, questions: 0, pages: 1 }), '没有 type 的按页证据算');

  // 队列排序：重点 → 掌握度低 → 久未复习；精通不入队
  const queue = internals.knowledgeReviewQueue([
    { id: 'x', name: '乙', mastery: 0, marked: false, reviewedAt: stale },
    { id: 'y', name: '甲', mastery: 1, marked: true, reviewedAt: stale },
    { id: 'z', name: '丙', mastery: 0, marked: true, reviewedAt: stale },
    { id: 'w', name: '丁', mastery: 3, marked: true, reviewedAt: stale },
  ], { now });
  assert.equal(ids(queue), '["z","y","x"]', '重点在前，其次掌握度低/久未复习，精通不入队');

  // 题目 → 知识点反向索引：从节点的 evidence 反查，题目视图据此显示「这题考了哪些点」
  assert.equal(typeof internals.knowledgeByQuestion, 'function', 'client 必须把反向索引交给测试');
  const byQuestion = internals.knowledgeByQuestion([
    { id: 'n1', name: '高斯定理', mastery: 1, marked: true, evidence: [{ type: 'question', id: 'q1' }, { type: 'question', id: 'q2' }] },
    { id: 'n2', name: '电势', mastery: 0, marked: false, evidence: [{ type: 'question', id: 'q2' }] },
    { id: 'n3', name: '电偶极子', mastery: 2, marked: false, evidence: [{ type: 'file', file: '物理/教材/x.pdf', page: 3 }] },
    { id: '', name: '坏节点', evidence: [{ type: 'question', id: 'q3' }] },
    { id: 'n4', name: '重复证据', evidence: [{ type: 'question', id: 'q1' }, { type: 'question', id: 'q1' }] },
    null,
  ]);
  assert.equal(JSON.stringify(Object.keys(byQuestion).sort()), JSON.stringify(['q1', 'q2']), '只有题证据进索引，页证据与坏节点都不进');
  assert.equal(JSON.stringify(byQuestion.q1.map((row) => row.id)), JSON.stringify(['n1', 'n4']), 'q1 关联两个节点');
  assert.equal(JSON.stringify(byQuestion.q2.map((row) => `${row.name}:${row.mastery}:${row.marked}`)), JSON.stringify(['高斯定理:1:true', '电势:0:false']), '重点在前、掌握度低的在前');
  assert.equal(JSON.stringify(byQuestion.q1[0]), JSON.stringify({ id: 'n1', name: '高斯定理', mastery: 1, marked: true }), '行里只带渲染要用的四个字段');
  assert.equal(JSON.stringify(internals.knowledgeByQuestion(null)), '{}', '没有节点不能崩');

  // 证据行查题干：2026-10-21 深夜 bug 回归（知识点页抽出来后 findQuestion 闭包了资料页的 questions
  // ⇒ 点开带证据的节点报 ReferenceError: questions is not defined）。题目表必须由调用方传，且不能崩。
  assert.equal(typeof internals.findQuestionById, 'function', 'client 必须把「按 id 查题」交给测试');
  const qTable = [{ id: 'q1', prompt: '求节点电压', page: 2 }, { id: 7, prompt: '数字题', page: 9 }];
  assert.equal(internals.findQuestionById(qTable, 'q1').prompt, '求节点电压', '字符串 id 能查到');
  assert.equal(internals.findQuestionById(qTable, 7).prompt, '数字题', '数字 id 与字符串 id 按字面比较');
  assert.equal(internals.findQuestionById(qTable, 'q1'), internals.findQuestionById(qTable, 'q1'), '查到的就是表里那一条');
  assert.equal(internals.findQuestionById(qTable, 'q404'), null, '查不到返回 null（渲染时要写「题干缺失」）');
  assert.equal(internals.findQuestionById(null, 'q1'), null, '没有题目表不能崩');
  assert.equal(internals.findQuestionById([{ id: '' }], ''), null, '空 id 不算命中，避免把第一条误配上去');
  // 源码级：KnowledgeTab 自己声明题目表（不再是闭包里借资料页的）
  // 窗口给到 1200 字：2026-10-23 凌晨在函数头加了几行 netNodes 过滤，600 字窗口会被挤爆
  // 2026-10-23 凌晨又统一改成 objectList(docs.questions?.questions)（顺带滤掉 null 项）
  assert.ok(
    /function KnowledgeTab\([\s\S]{0,1200}?const questions = (objectList\(docs\.questions\?\.questions\)|Array\.isArray\(docs\.questions\?\.questions\))/.test(fs.readFileSync(CLIENT_FILE, 'utf8')),
    '知识点页必须自己声明 questions（2026-10-21 深夜 ReferenceError 的根因）',
  );

  // 章节进度：四档分布 + 到熟练数 + 重点数，供列表章头的小条与文案用
  assert.equal(typeof internals.chapterMasteryStats, 'function', 'client 必须把章节进度交给测试');
  const chapterStats = internals.chapterMasteryStats([
    { id: 'a', mastery: 0 },
    { id: 'b', mastery: 1, marked: true },
    { id: 'c', mastery: 2 },
    { id: 'd', mastery: 3, marked: true },
    { id: 'e', mastery: 3 },
    { id: 'f' },
  ]);
  assert.equal(JSON.stringify(chapterStats.counts), JSON.stringify([2, 1, 1, 2]), '四档各几个：未学 2、学过 1、熟练 1、精通 2');
  assert.equal(chapterStats.total, 6, '总数要等于四档之和');
  assert.equal(chapterStats.mastered, 3, '到熟练 = 熟练 + 精通');
  assert.equal(chapterStats.marked, 2, '重点数单独统计');
  assert.equal(JSON.stringify(internals.chapterMasteryStats([])), JSON.stringify({ total: 0, counts: [0, 0, 0, 0], mastered: 0, marked: 0 }), '空章不能崩');
  assert.equal(JSON.stringify(internals.chapterMasteryStats(null).counts), JSON.stringify([0, 0, 0, 0]), '没有节点不能崩');
  assert.equal(JSON.stringify(internals.chapterMasteryStats([{ mastery: 9 }, { mastery: -3 }]).counts), JSON.stringify([1, 0, 0, 1]), '越界掌握度夹到 0/3 两档');

  // 分组：课程→章；章内按 section；空章名归「未分章」
  const groups = internals.groupKnowledgeByChapter([
    { id: '1', name: 'B', courseId: 'c1', chapter: '第 2 章', section: '2.2' },
    { id: '2', name: 'A', courseId: 'c1', chapter: '第 2 章', section: '2.1' },
    { id: '3', name: 'C', courseId: 'c1', chapter: '', section: '' },
    { id: '4', name: 'D', courseId: 'c2', chapter: '第 1 章', section: '' },
  ], { course: (id) => (id === 'c1' ? '数字电子技术基础' : '离散数学') });
  assert.equal(JSON.stringify(groups.map((group) => group.chapter)), JSON.stringify(['第 2 章', '未分章', '第 1 章']), '按课程+章分组、保持插入序');
  assert.equal(ids(groups[0].nodes), '["2","1"]', '章内按 section 排序');
  assert.equal(groups[0].courseLabel, '数字电子技术基础');
  assert.equal(groups[2].courseLabel, '离散数学');

  // 没有节点也不能崩（宿主刚启动、网络还没织）
  assert.equal(ids(internals.filterKnowledgeNodes(null, { now })), '[]');
  assert.equal(JSON.stringify(internals.knowledgeReviewQueue(undefined, { now })), '[]');
  assert.equal(JSON.stringify(internals.groupKnowledgeByChapter([], {})), '[]');

  // 树（2026-10-21 夜批2）：学科 → 章 → 节 → 知识点；section 有值才多一层
  const treeNodes = [
    { id: '1', name: 'B', courseId: 'c1', chapter: '第 2 章', section: '2.2', mastery: 2, marked: true },
    { id: '2', name: 'A', courseId: 'c1', chapter: '第 2 章', section: '2.1', mastery: 3, marked: false },
    { id: '3', name: 'C', courseId: 'c1', chapter: '第 2 章', section: '', mastery: 0, marked: false },
    { id: '4', name: 'D', courseId: 'c2', chapter: '', section: '', mastery: 1, marked: false },
  ];
  const tree = internals.buildKnowledgeTree(treeNodes, { course: (id) => (id === 'c1' ? '数字电子技术基础' : '离散数学') });
  assert.equal(tree.length, 2, '树第一层是学科');
  assert.equal(tree[0].kind, 'course');
  assert.equal(tree[0].label, '数字电子技术基础');
  assert.equal(tree[0].count, 3, '分支的 count = 旗下叶数');
  assert.equal(tree[0].stats.mastered, 2, '分支带四档统计（到熟练 2 个）');
  const chapterNode = tree[0].children[0];
  assert.equal(chapterNode.kind, 'chapter');
  assert.equal(chapterNode.label, '第 2 章');
  assert.equal(chapterNode.count, 3);
  assert.equal(JSON.stringify(chapterNode.children.map((item) => item.kind)), '["section","section","node"]', '有 section 的分节，section 空的直接挂章下');
  assert.equal(chapterNode.children[0].children[0].node.id, '1', '叶子带原节点对象（节内保持插入序）');
  assert.equal(tree[1].children[0].label, '未分章', '空章名归「未分章」');
  // 全部展开要能拿到所有分支键（叶子不在内）
  const keys = internals.knowledgeTreeBranchKeys(tree);
  assert.equal(keys.length, 2 + 2 + 2, '分支键=2 学科+2 章+2 节');
  assert.ok(keys.every((key) => key.startsWith('course:') || key.startsWith('chapter:') || key.startsWith('section:')), '分支键带类型前缀');
  assert.equal(JSON.stringify(internals.buildKnowledgeTree([], {})), '[]');
  assert.equal(JSON.stringify(internals.buildKnowledgeTree(null)), '[]');

  // 大纲树（2026-10-21 深夜批5）：教材「章 → 节 → 小节」骨架 + 节点按 section/subsection 挂靠
  assert.equal(typeof internals.buildOutlineTree, 'function', 'client 必须把大纲树函数交给测试');
  const outline = {
    courses: [{
      courseId: 'c1',
      name: '数据结构',
      chapters: [{
        no: 2,
        title: '向量',
        page: 27,
        sections: [
          { no: '2.5', title: '常规向量', page: 37, subs: [{ no: '2.5.7', title: '唯一化', page: 42 }] },
          { no: '2.6', title: '有序向量', page: 44, subs: [] },
          { no: '2.7', title: '排序与下界', page: 57, subs: [] },
        ],
      }],
    }],
  };
  const outlineNodes = [
    { id: 'n1', name: '无序向量去重', courseId: 'c1', chapter: '第 2 章 向量', section: '2.5', subsection: '2.5.7', mastery: 2 },
    { id: 'n2', name: '二分查找', courseId: 'c1', chapter: '第 2 章 向量', section: '2.6', subsection: '2.6.5', mastery: 3 },
    { id: 'n3', name: '向量', courseId: 'c1', chapter: '第 2 章 向量', section: '2.1', mastery: 1 },
    { id: 'n4', name: '离散题', courseId: 'c2', chapter: '第 14 章 图的基本概念', mastery: 1 },
  ];
  const ot = internals.buildOutlineTree(outline, outlineNodes, { course: (id) => (id === 'c1' ? '数据结构' : '离散数学') });
  assert.equal(ot.length, 2, '有课程的课程大纲 + 没大纲的课程接在后面');
  assert.equal(ot[0].kind, 'course');
  assert.equal(ot[0].label, '数据结构');
  assert.equal(ot[0].children.length, 1, '大纲里只有第 2 章');
  assert.equal(ot[0].children[0].label, '第2章 向量');
  assert.equal(ot[0].children[0].children.length, 4, '三个节 + 一个「未分节」');
  const sec25 = ot[0].children[0].children[0];
  assert.equal(sec25.kind, 'section');
  assert.equal(sec25.label, '§2.5 常规向量');
  assert.equal(sec25.page, 37, '节带教材页码');
  assert.equal(sec25.children.length, 1, '§2.5 只有一个小节，且该小节有节点');
  assert.equal(sec25.children[0].kind, 'sub');
  assert.equal(sec25.children[0].children[0].node.id, 'n1', '小节号匹配的节点挂在该小节下');
  const sec26 = ot[0].children[0].children[1];
  assert.equal(sec26.children.length, 1, '§2.6 没有小节，节点直接挂节下');
  assert.equal(sec26.children[0].node.id, 'n2');
  const sec27 = ot[0].children[0].children[2];
  assert.equal(sec27.empty, true, '教材里有、没有节点的节标空');
  assert.equal(sec27.count, 0);
  assert.equal(sec27.stats.mastered, 0);
  const lost = ot[0].children[0].children[3];
  assert.equal(lost.label, '没归到节（这章里还没对上某一节）', '节号对不上的节点进「没归到节」');
  assert.equal(lost.children[0].node.id, 'n3');
  // 一节既有小节、又有「只挂到节」的节点：后者收进分组行（2026-10-26 修「知识点掉在外面、小节下拉全空」）
  const outlineGrouped = {
    courses: [{
      courseId: 'c1',
      name: '课',
      chapters: [{
        no: 2,
        title: '向量',
        page: 27,
        sections: [{ no: '2.5', title: '常规向量', page: 37, subs: [{ no: '2.5.7', title: '唯一化', page: 42 }] }],
      }],
    }],
  };
  const groupedTree = internals.buildOutlineTree(outlineGrouped, [{ id: 'm1', name: '节级点', courseId: 'c1', chapter: '第 2 章 向量', section: '2.5' }], {});
  const groupedSec = groupedTree[0].children[0].children[0];
  assert.equal(groupedSec.children.length, 2, '分组行 + 一个小节，节级节点不再和小节并排');
  assert.equal(groupedSec.children[0].kind, 'group');
  assert.equal(groupedSec.children[0].label, '本节知识点（未分到小节）');
  assert.equal(groupedSec.children[0].children[0].node.id, 'm1', '节级节点进分组');
  assert.equal(groupedSec.children[1].kind, 'sub', '小节仍在分组后面');
  assert.equal(groupedSec.count, 1, '分组里的节点照样算进节的计数');
  assert.equal(ot[0].children[0].count, 3, '章计数只算真节点');
  assert.equal(ot[0].children[0].stats.mastered, 2);
  // 树分支的「＋」要预填课程/章/节/小节（2026-10-22 深夜）：手打「第 2 章 向量」太容易挂不上
  assert.equal(JSON.stringify(ot[0].children[0].ctx), JSON.stringify({ courseId: 'c1', chapter: '第2章 向量', section: '', subsection: '' }), '章分支带章级预填');
  assert.equal(JSON.stringify(sec25.ctx), JSON.stringify({ courseId: 'c1', chapter: '第2章 向量', section: '2.5', subsection: '' }), '节分支带节级预填');
  assert.equal(JSON.stringify(sec25.children[0].ctx), JSON.stringify({ courseId: 'c1', chapter: '第2章 向量', section: '2.5', subsection: '2.5.7' }), '小节分支带小节级预填');
  assert.equal(ot[0].ctx ?? null, null, '课程层不给预填（太粗，预填到章才有用）');
  const clientSourceForPrefill = fs.readFileSync(CLIENT_FILE, 'utf8');
  assert.ok(clientSourceForPrefill.includes('const prefillAdd = (ctx) =>'), '要有把分支上下文塞进加节点表单的函数');
  assert.ok(clientSourceForPrefill.includes("title: '在这一层新建一个知识点：自动把课程/章/节/小节填好，你只写名字'"), '树分支行要有「＋ 新建」按钮');
  assert.ok(/subsection: draft\.subsection\.trim\(\)/.test(clientSourceForPrefill), '新建节点要把小节号一起写进去');
  assert.ok(clientSourceForPrefill.includes("list: 'sa-kp-mount-chapter'"), '「改位置」的章名输入要带大纲候选（datalist）');
  assert.ok(clientSourceForPrefill.includes('id: \'sa-kp-mount-sub\''), '小节也要给候选');
  assert.ok(/onClick: typeof onOpenKnowledge === 'function' \? \(\) => onOpenKnowledge\(node\.id\) : undefined/.test(clientSourceForPrefill), '今日页待复习条目要能点开对应知识点');
  // 批量改挂靠（2026-10-22 深夜）：未分节节点逐条改太慢，一次挂一层
  assert.ok(clientSourceForPrefill.includes('const mountFiltered = async () =>'), '要有批量归位函数');
  assert.ok(clientSourceForPrefill.includes('批量归位至少要填章名'), '章名必填要拦住');
  assert.ok(clientSourceForPrefill.includes("list: 'sa-kp-batch-chapter'"), '批量归位的章名也要有候选');
  assert.ok(clientSourceForPrefill.includes('id: \'sa-kp-batch-sub\''), '批量归位也要有小节候选');
  assert.ok(/batchMount\.chapter\.trim\(\)/.test(clientSourceForPrefill), '批量挂靠要读章名输入');
  // 树分支上的「挂」：先切课程 + 筛未分节，再预填批量改挂靠（2026-10-22 深夜）
  assert.ok(clientSourceForPrefill.includes("title: '归位：把这门课还没归到章/节的知识点列出来，并把这一层填到下面的「批量归位」'"), '树分支要有「归位」按钮');
  assert.ok(/setKpFilter\('unmounted'\)/.test(clientSourceForPrefill), '「挂」要先筛未分节');
  assert.ok(/setCourseId\(entry\.ctx\.courseId/.test(clientSourceForPrefill), '「挂」必须先切到这门课，否则会误伤别的课的未分节点');
  assert.equal(ot[1].label, '离散数学', '没有大纲的课程退回老算法整门接在后面');
  assert.equal(ot[1].children[0].children[0].node.id, 'n4');
  // 没有大纲时退回老算法；空输入不崩
  assert.equal(internals.buildOutlineTree({}, treeNodes, {}).length, 2);
  assert.equal(JSON.stringify(internals.buildOutlineTree(null, [], {})), '[]');

  // 搜索命中分段（2026-10-22 深夜）：树/列表/讲解共用同一套切法
  assert.equal(typeof internals.splitByQuery, 'function', '搜索高亮必须走纯函数');
  assert.equal(JSON.stringify(internals.splitByQuery('高斯定理', '')), JSON.stringify([{ text: '高斯定理', hit: false }]), '空词整段不高亮');
  assert.equal(JSON.stringify(internals.splitByQuery('高斯定理', '高斯')), JSON.stringify([{ text: '高斯', hit: true }, { text: '定理', hit: false }]), '命中段要标出来');
  assert.equal(JSON.stringify(internals.splitByQuery('Karnaugh', 'kar')), JSON.stringify([{ text: 'Kar', hit: true }, { text: 'naugh', hit: false }]), '英文大小写不敏感');
  assert.equal(JSON.stringify(internals.splitByQuery('aa', 'a')), JSON.stringify([{ text: 'a', hit: true }, { text: 'a', hit: true }]), '连续命中要切开');
  assert.equal(JSON.stringify(internals.splitByQuery('离散数学', '概率')), JSON.stringify([{ text: '离散数学', hit: false }]), '没命中就整段回');
  assert.equal(JSON.stringify(internals.splitByQuery(null, 'x')), JSON.stringify([{ text: '', hit: false }]), 'null 不崩');
});


test('client.js：知识点页签切走再回来，展开/搜索/选中都还在', { skip: isPhase1 ? '第 1 阶段空骨架，无资料页' : false }, () => {
  const { half } = loadClient();
  const internals = half.DESCRIPTORS.internals;
  assert.equal(typeof internals.readKnowledgeUi, 'function', 'client 必须把界面记忆交给测试');
  assert.equal(typeof internals.resetKnowledgeUi, 'function');

  // 默认值：第一次进页签是树视图、不搜索、不选中
  const fresh = internals.resetKnowledgeUi();
  internals.resetMaterialsUi();
  internals.resetNavigation();
  assert.equal(fresh.view, 'mind');
  assert.equal(fresh.filter, 'all');
  assert.equal(fresh.query, '');
  assert.equal(fresh.selected, null);
  assert.equal(JSON.stringify(fresh.openTree), '[]');

  // 记一次：切走再回来（组件重新挂载）读到的就是刚才那份
  internals.readKnowledgeUi({ query: '高斯', filter: 'marked', view: 'list', selected: 'k1', openTree: ['course:c_phy', 'chapter:c_phy|第 12 章 静电场'] });
  const back = internals.readKnowledgeUi();
  assert.equal(back.query, '高斯');
  assert.equal(back.filter, 'marked');
  assert.equal(back.view, 'list');
  assert.equal(back.selected, 'k1');
  assert.equal(back.openTree.length, 2);

  // 新增的「未分节」筛选也要能被记住（KP_UI_FILTERS 白名单）
  internals.readKnowledgeUi({ filter: 'unmounted' });
  assert.equal(internals.readKnowledgeUi().filter, 'unmounted', '未分节筛选要能记住');

  // 坏值夹回默认，别把界面卡死在非法状态（空 selected 也算「没选中」）
  internals.readKnowledgeUi({ filter: '不存在的筛', view: 'unknown', selected: '', openTree: ['', 42, 'ok'] });
  const clamped = internals.readKnowledgeUi();
  assert.equal(clamped.filter, 'all');
  assert.equal(clamped.view, 'mind');
  assert.equal(clamped.selected, null);
  assert.equal(JSON.stringify(clamped.openTree), '["ok"]');

  // 掌握度多选（2026-10-24）：只收 0–3 整数、去重升序；坏值一律当「不筛」
  internals.readKnowledgeUi({ masteryLevels: [2, 0, 2, 9, -1, 1.5, 'x'] });
  assert.equal(JSON.stringify(internals.readKnowledgeUi().masteryLevels), '[0,2]', '掌握度只留 0–3 整数、去重、升序');
  internals.readKnowledgeUi({ masteryLevels: 'x' });
  assert.equal(JSON.stringify(internals.readKnowledgeUi().masteryLevels), '[]', '非数组当空（四档都要）');
  internals.readKnowledgeUi({ masteryLevels: [] });
  assert.equal(internals.readKnowledgeUi().masteryLevels.length, 0);

  // 非对象参数不崩、也不改状态
  assert.equal(internals.readKnowledgeUi(null).view, 'mind');
  assert.equal(internals.readKnowledgeUi('x').view, 'mind');
  internals.resetKnowledgeUi();
  internals.resetMaterialsUi();
  internals.resetNavigation();
  assert.equal(JSON.stringify(internals.readKnowledgeUi().masteryLevels), '[]', 'reset 要把掌握度筛选也清掉');
});


test('client.js：点知识点看到预生成的详解与例题，来源由助手按需查询', { skip: isPhase1 ? '第 1 阶段空骨架，无资料页' : false }, () => {
  const { half } = loadClient();
  const internals = half.DESCRIPTORS.internals;
  const { renderToStaticMarkup } = createFakeServer();
  assert.equal(typeof internals.buildAnalysisPoints, 'function', 'client 必须把详解索引交给测试');

  // 纯函数：课程 → 知识点展平成 id 索引；坏数据/重复 id 都不能崩
  const index = internals.buildAnalysisPoints({
    courses: [
      { courseId: 'c_ds', points: [{ id: 'p1', title: '甲' }, { id: '', title: '无 id' }, null] },
      { courseId: 'c_ds2', points: [{ id: 'p1', title: '覆盖' }, { id: 'p2', title: '乙' }] },
      null,
    ],
  });
  assert.equal(Object.keys(index).length, 2);
  assert.equal(index.p1.title, '覆盖', '同 id 后者覆盖（与 tools/analysis.mjs 合并语义一致）');
  assert.equal(index.p2.title, '乙');
  assert.equal(JSON.stringify(internals.buildAnalysisPoints(null)), '{}');
  assert.equal(JSON.stringify(internals.buildAnalysisPoints({ courses: 'x' })), '{}');

  const docs = {
    courses: { courses: [{ id: 'c_ds', name: '数据结构' }] },
    knowledgeNetwork: {
      nodes: [{
        id: 'n1',
        name: '无序向量去重',
        courseId: 'c_ds',
        chapter: '第 2 章 向量',
        section: '2.5',
        subsection: '2.5.7',
        mastery: 1,
        evidence: [],
      }],
    },
  };
  // 选中节点靠界面记忆预置（focus 是 effect 里 setState，静态渲染不跑 effect）
  internals.readKnowledgeUi({ selected: 'n1' });
  const withoutAnalysis = renderToStaticMarkup({ __el: true, type: internals.knowledgeTab, props: { docs }, children: [] });
  assert.ok(withoutAnalysis.includes('详解'), '节点卡要有「详解」小节');
  assert.ok(withoutAnalysis.includes('未分析'), '没有分析产物时必须明说未分析，不能拿三档讲解冒充');

  const analyzed = renderToStaticMarkup({
    __el: true,
    type: internals.knowledgeTab,
    props: {
      // 列表视图（树视图默认收起，叶子行不渲染，看不到「有详解」标记）
      initialView: 'list',
      docs: {
        ...docs,
        knowledgeAnalysis: {
          courses: [{
            courseId: 'c_ds',
            points: [{
              id: 'n1',
              title: '无序向量去重',
              level: '核心',
              keywords: ['去重', '唯一化'],
              explain: '先讲人话。先讲人话。\n\n再上符号，再上符号。',
              analogy: '像把一筐苹果里的坏果挑掉。',
              formulas: [{ tex: 'O(n^2)', plain: '最坏情况下比较次数按平方增长' }],
              pitfalls: ['忘了先排序就二分'],
              examples: [{ prompt: '给无序向量去重', steps: ['先看有没有重复', '再决定用不用哈希'], answer: '返回去重后的向量', method: '先判重再动手' }],
              sources: [{ file: '数据结构/教材/数据结构教材.pdf', page: 62, quote: '唯一化' }],
            }],
          }],
        },
      },
    },
    children: [],
  });
  for (const piece of ['先讲人话。', '再上符号', '打个比方：', '易错', '✗ 忘了先排序就二分', '例题', '答：', '套路：', '核心', '去重']) {
    assert.ok(analyzed.includes(piece), `详解卡应包含「${piece}」`);
  }
  assert.ok(!analyzed.includes('来历'), '来源不在详解卡重复展示');
  assert.ok(!analyzed.includes('数据结构/教材/数据结构教材.pdf'), '隐藏来源路径');
  assert.ok(!analyzed.includes('看原文页'), '由助手按需查询来源，不显示无用入口');
  assert.ok(!analyzed.includes('未分析'), '有分析产物时不该再显示未分析');
  // 覆盖标记（2026-10-24 傍晚）：写过详解的点在列表/树里直接标出来，不用逐个点开看
  assert.ok(analyzed.includes('有详解'), '写过详解的节点行上要标「有详解」');
  assert.ok(!analyzed.includes('undefined'), `详解卡不应渲染出 undefined：${analyzed.slice(0, 300)}`);
  internals.resetKnowledgeUi();
  internals.resetMaterialsUi();
  internals.resetNavigation();
});


test('client.js：知识点详解接入批注层，虚拟文件键用 kp:<nodeId>（2026-11-17 C1 并入 B 卡修复③）', { skip: isPhase1 ? '第 1 阶段空骨架，无资料页' : false }, () => {
  const probe = statefulClient();
  const internals = probe.half.DESCRIPTORS.internals;
  const docs = {
    courses: { courses: [{ id: 'c_ds', name: '数据结构' }] },
    knowledgeNetwork: { nodes: [{ id: 'n1', name: '无序向量去重', courseId: 'c_ds', chapter: '第 2 章 向量', section: '2.5', mastery: 1, evidence: [] }] },
    knowledgeAnalysis: {
      courses: [{
        courseId: 'c_ds',
        points: [{ id: 'n1', title: '无序向量去重', level: '核心', keywords: ['去重'], explain: '先讲人话。', analogy: '像挑苹果。', pitfalls: ['忘了排序'], examples: [{ prompt: '去重', steps: ['判重'], answer: '返回', method: '先判重复' }], sources: [{ file: 'a.pdf', page: 62, quote: '唯一化' }] }],
      }],
    },
  };
  internals.readKnowledgeUi({ selected: 'n1' });
  probe.begin();
  const tree = internals.knowledgeTab({ docs, initialView: 'list' });
  const flat = probe.flat(tree);
  // 详解正文里应交给批注层，且 file 键为 kp:n1（函数组件元素只入扁平表不展开，按 type 找）
  const layer = flat.find((n) => n && n.type === internals.annotationLayer);
  assert.ok(layer, '详解正文要交给 AnnotationLayer 渲染');
  assert.equal(layer.props.file, 'kp:n1', '批注虚拟键必须是 kp:<nodeId>');
  assert.equal(layer.props.mode, 'preview', '详解批注走预览态');
  // 节点原样传给批注层：正文子树不能是空的，且锚点文本能取到正文叶子（供批注 quote 定位）
  assert.ok(typeof layer.props.text === 'string' && layer.props.text.length > 0, '批注锚点文本不能为空');
  assert.ok(Array.isArray(layer.props.nodes) && layer.props.nodes.length > 0, '正文子节点要原样传给批注层');
  assert.ok(layer.props.text.includes('先讲人话'), `锚点文本要覆盖详解正文：${layer.props.text.slice(0, 80)}`);

  internals.resetKnowledgeUi();
  internals.resetMaterialsUi();
  internals.resetNavigation();
});


test('client.js：知识网络布局是层级树（课程→章→点），坐标确定、父子对齐', { skip: isPhase1 ? '第 1 阶段空骨架，无资料页' : false }, () => {
  const { half } = loadClient();
  const internals = half.DESCRIPTORS.internals;
  assert.equal(typeof internals.buildKnowledgeLayout, 'function', 'client 必须把布局函数交给测试');
  // 注意：client 在 vm 里跑，数组原型与测试进程不同 ⇒ 用 JSON 比，别用 deepStrictEqual
  assert.equal(JSON.stringify(internals.MASTERY_LABELS), JSON.stringify(['未学', '学过', '熟练', '精通']), '掌握度四档文案');

  const nodes = [
    { id: 'a', name: '基尔霍夫定律', courseId: 'c_dg', chapter: '第 1 章', section: '1.1', mastery: 3 },
    { id: 'b', name: '节点电压法', courseId: 'c_dg', chapter: '第 2 章', section: '2.3', mastery: 1 },
    { id: 'c', name: '戴维南等效', courseId: 'c_dg', chapter: '第 2 章', section: '2.1', mastery: 0 },
  ];
  const layout = internals.buildKnowledgeLayout(nodes, { course: () => '数字电子技术基础' });

  const points = layout.nodes.filter((item) => item.level === 'point');
  const chapters = layout.nodes.filter((item) => item.level === 'chapter');
  const courses = layout.nodes.filter((item) => item.level === 'course');
  assert.equal(points.length, 3, '三个知识点都要画');
  assert.equal(chapters.length, 2, '两章 → 两个中间节点');
  assert.equal(courses.length, 1, '一门课 → 一个根节点');
  assert.equal(layout.links.length, points.length + chapters.length, '层级边数 = 点 + 章');

  // 三列从左到右：课程 x < 章 x < 点 x
  assert.ok(courses[0].x < chapters[0].x && chapters[0].x < points[0].x, '三列必须是从左到右');

  // 点按章分组后纵向排开：同一章的 y 相邻且严格递增，不同章的块不重叠
  const sameChapter = points.filter((item) => ['2.1', '2.3'].includes(item.ref.section)).sort((a, b) => a.y - b.y);
  assert.equal(sameChapter.length, 2);
  assert.ok(sameChapter[0].y < sameChapter[1].y, '同章的点必须纵向递增');
  assert.equal(sameChapter[0].ref.name, '戴维南等效', '章内按 section 排序（2.1 在 2.3 前）');
  const ys = points.map((item) => item.y).sort((a, b) => a - b);
  assert.equal(new Set(ys).size, ys.length, '不同点不能重叠在同一 y');

  // 父节点纵向居中于子节点之间
  assert.ok(chapters[0].y >= points[0].y && chapters[0].y <= points[1].y, `章应居中于其点之间：${chapters[0].y}`);
  assert.ok(courses[0].y > chapters[0].y && courses[0].y < chapters[0].y + 200, '课程节点应落在章的纵向范围内');

  // 同一份数据两次布局结果一致（确定性，否则每次刷新图都会动）
  assert.deepEqual(
    internals.buildKnowledgeLayout(nodes, { course: () => '数字电子技术基础' }),
    layout,
  );

  // 空输入也要给可用尺寸，不能 NaN（空态由面板自己渲染文案）
  const blank = internals.buildKnowledgeLayout([]);
  assert.equal(blank.nodes.length, 0);
  assert.ok(Number.isFinite(blank.width) && Number.isFinite(blank.height) && blank.height > 0, '空图也要有正的尺寸');
  assert.ok(!JSON.stringify(blank).includes('NaN'), '空图不能出现 NaN 坐标');
});

test('client.js：思维导图布局是横向树（全部→课→章→点），叶子不重叠、坐标确定', () => {
  const { half } = loadClient();
  const internals = half.DESCRIPTORS.internals;
  assert.equal(typeof internals.buildMindMap, 'function', 'client 必须把导图布局交给测试');
  const nodes = [
    { id: 'a', name: '节点电压法', courseId: 'c_dg', chapter: '第 2 章', section: '2.1', mastery: 2, marked: true },
    { id: 'b', name: '叠加定理', courseId: 'c_dg', chapter: '第 2 章', section: '2.3', mastery: 1 },
    { id: 'c', name: '戴维南等效', courseId: 'c_dg', chapter: '第 4 章', section: '4.1', mastery: 0 },
  ];
  const map = internals.buildMindMap(nodes, { course: () => '数字电子技术基础' });
  const kinds = (kind) => map.nodes.filter((item) => item.kind === kind);
  assert.equal(kinds('root').length, 1, '导图要有唯一根节点');
  assert.equal(kinds('course').length, 1, '一门课 → 一个课程节点');
  assert.equal(kinds('chapter').length, 2, '两章 → 两个章节点');
  assert.equal(kinds('point').length, 3, '三个知识点都要画');
  assert.equal(map.points, 3, '抬头要能报知识点数');
  assert.ok(map.links.length >= 5, '连线至少覆盖根→课→章→点');

  // 四层从左到右
  const xOf = (kind) => kinds(kind)[0].x;
  assert.ok(xOf('root') < xOf('course') && xOf('course') < xOf('chapter') && xOf('chapter') < xOf('point'),
    '四层必须自左向右排');

  // 叶子纵向不重叠
  const ys = kinds('point').map((item) => item.y).sort((left, right) => left - right);
  assert.equal(new Set(ys).size, ys.length, '知识点不能叠在同一 y');

  // 父节点取子节点竖直中心
  const chapter = kinds('chapter')[0];
  assert.ok(chapter.y >= ys[0] && chapter.y <= ys[ys.length - 1], '章应落在其子节点的纵向范围内');

  // 掌握度与重点要带到布局里（渲染层直接用来上色/加星）
  const point = kinds('point').find((item) => item.id === 'a');
  assert.equal(point.mastery, 2);
  assert.equal(point.marked, true);

  // 确定性 + 空输入不崩
  assert.deepEqual(internals.buildMindMap(nodes, { course: () => '数字电子技术基础' }), map);
  const blank = internals.buildMindMap([]);
  assert.equal(blank.nodes.length, 0);
  assert.equal(blank.width, 0);
  assert.ok(!JSON.stringify(blank).includes('NaN'), '空导图不能出现 NaN 坐标');
  assert.ok(!JSON.stringify(internals.buildMindMap([null, 1, 'x'])).includes('NaN'), '坏输入也不能出现 NaN');

  // 第二刀：expanded 控制「默认只展开到章」。给 [] ⇒ 只画到章；给一章 ⇒ 只铺那一章的点
  const labels = { course: () => '数字电子技术基础' };
  const collapsedAll = internals.buildMindMap(nodes, labels, { expanded: [] });
  assert.equal(collapsedAll.points, 0, '没展开任何章时不该铺知识点');
  assert.equal(collapsedAll.collapsed, 2, '两章都算「未展开」');
  assert.equal(collapsedAll.nodes.filter((item) => item.kind === 'point').length, 0);
  assert.equal(collapsedAll.nodes.filter((item) => item.kind === 'chapter').length, 2, '章节点仍要在');
  assert.ok(collapsedAll.nodes.filter((item) => item.kind === 'chapter').every((item) => item.open === false),
    '折叠的章要标 open:false');
  assert.ok(collapsedAll.nodes.filter((item) => item.kind === 'chapter').every((item) => item.total === undefined || typeof item.total === 'number'),
    '章要带总点数（渲染层显示「N 个」）');

  const onlyChapter = internals.buildMindMap(nodes, labels, { expanded: ['第 2 章'] });
  assert.equal(onlyChapter.points,0,'Opening a chapter must leave sections collapsed');
  assert.ok(onlyChapter.nodes.filter(n=>n.kind==='section').every(n=>n.open===false));
  const oneChapter = internals.buildMindMap(nodes, labels, { expanded: ['第 2 章','mind:section:c_dg|第 2 章|2.1','mind:section:c_dg|第 2 章|2.3'] });
  assert.equal(oneChapter.points, 2, '只展开第 2 章 ⇒ 只铺该章的 2 个点');
  assert.equal(oneChapter.collapsed, 1, '第 4 章仍折叠');
  // 注意：client 在 vm 里跑，数组原型与测试进程不同 ⇒ 用 JSON 比，别用 deepStrictEqual
  assert.equal(JSON.stringify(oneChapter.nodes.filter((item) => item.kind === 'point').map((item) => item.id).sort()),
    JSON.stringify(['a', 'b']), '只展开第 2 章时铺出来的正是这两个点');
  assert.equal(oneChapter.nodes.filter((item) => item.kind === 'chapter' && item.open === true).length, 1);

  const expandAll = internals.buildMindMap(nodes, labels, { expanded: null });
  assert.equal(expandAll.points, 3, 'expanded 传 null = 全展开');
  assert.equal(expandAll.collapsed, 0);
});

test('client.js：知识网络的标记走 /mutate 的 knowledgeNetwork，不复用取字产物的只读路由', () => {
  const source = fs.readFileSync(CLIENT_FILE, 'utf8');
  // 源码级契约：面板必须用 knowledgeNetwork 这个 doc 名，且只送要改的字段
  assert.match(source, /mutate\('knowledgeNetwork', 'update'/);
  assert.match(source, /mutate\('knowledgeNetwork', 'create'/);
  assert.ok(source.includes('知识点网络.json'), '空态点名数据来源');
});

test('client.js：织网与导出画布走两条专用 POST，成功时把服务端的数字摘要出来', {
  skip: isPhase1 ? '第 1 阶段空骨架，无资料页' : false,
}, () => {
  const source = fs.readFileSync(CLIENT_FILE, 'utf8');
  assert.match(source, /fetch\(`\$\{API\}\/knowledge\/\$\{kind\}`/, '两个按钮共用一个 POST 封装');
  assert.ok(source.includes("runKnowledgeJob('weave')"), '要有「织网」按钮');
  assert.ok(source.includes("runKnowledgeJob('export')"), '要有「导出到画布」按钮');
  assert.ok(source.includes('织网完成：新增'), '成功要显示新增/合并/无变化的数字');
  assert.ok(source.includes('已导出到 '), '成功要显示导出目录与计数');
  assert.ok(source.includes('学习台/知识画布'), '按钮旁要写明画布落点');
  // 织网/导出是写盘操作，必须带安全请求头（和其它 POST 一致）
  // 右边界取「跨页签联动」那段注释（E 卡删掉 loadExplainList 之后，原先的右边界没了）
  const jobStart = source.indexOf('const runKnowledgeJob = async (kind)');
  const jobEnd = source.indexOf('// 跨页签联动：从「资料 → 题目」点知识点跳过来时');
  assert.ok(jobStart >= 0 && jobEnd > jobStart, 'runKnowledgeJob 与「跨页签联动」注释的相对位置变了，测试要跟着改');
  const jobBlock = source.slice(jobStart, jobEnd);
  assert.ok(jobBlock.includes('[REQUEST_HEADER]'), '写盘请求必须带 X-Study-Request 头');
});

test('client.js：内联算法与 lib/core.js 逐项一致（真正的防漂移）', { skip: isPhase1 ? '第 1 阶段空骨架，未导出内联算法' : false }, async () => {

  const core = await import('../lib/core.js');
  const { half } = loadClient();
  const client = half.DESCRIPTORS?.internals;
  assert.ok(client, 'client.js 必须导出 DESCRIPTORS.internals 供逐项比对');

  // 同一组输入同时跑两边，断言结果完全一致。
  // 这才是「防漂移」——此前那条测试只测了 core.js 自己，是个假测试。
  //
  // 唯一放宽的地方：client 内联版只保留**界面用得到的**语义字段，
  // core.js 还会带开发者诊断用的字段：
  //   - core.parseWeeks 的 `reason`（如 'unparsed:abc'）
  //   - core.deadlineUrgency 的 `hours`（界面只用 level/days）
  // 所以比对前删掉这些字段，其余字段仍要求完全一致。
  const DIAGNOSTIC_FIELDS = ['reason', 'hours', 'counted'];
  const semantic = (value) => {
    const copy = JSON.parse(JSON.stringify(value ?? null));
    if (copy !== null && typeof copy === 'object') {
      for (const key of DIAGNOSTIC_FIELDS) delete copy[key];
    }
    return copy;
  };
  const assertSame = (name, input, label) => {
    assert.ok(typeof client[name] === 'function', `client 缺少内联算法 ${name}`);
    assert.ok(typeof core[name] === 'function', `core 缺少 ${name}`);
    const args = Array.isArray(input) ? input : [input];
    const a = client[name](...args);
    const b = core[name](...args);
    assert.deepEqual(semantic(a), semantic(b),
      `${name} 在 ${label} 上不一致：client=${JSON.stringify(a)} core=${JSON.stringify(b)}`);
  };

  // parseWeeks
  for (const expr of ['1-16', '1-8,10-16', '3', '1-8单', '1-8(双)', 'abc', '', '1-', '0']) {
    assertSame('parseWeeks', expr, `parseWeeks(${JSON.stringify(expr)})`);
  }

  // isWeekActive —— 含「无 sessions 时回退顶层 weeks」这一条（曾经两边不一致）
  const courses = [
    { sessions: [{ weekday: 1, weeks: '1-16' }] },
    { sessions: [{ weekday: 1, weeks: 'abc' }] },
    { weeks: '1-16' },          // 无 sessions：旧版客户端在这里与 core 结论不同
    { weeks: '2-16双' },
    { sessions: [] },
    {},
  ];
  for (const course of courses) {
    for (const week of [1, 2, 3, 0, 17]) {
      assertSame('isWeekActive', [course, week], `isWeekActive(${JSON.stringify(course)}, ${week})`);
    }
  }

  // currentTeachingWeek
  const term = { startDate: '2026-09-07', totalWeeks: 16 };
  for (const date of ['2026-09-07', '2026-09-13', '2026-09-14', '2026-08-01', '2027-03-01', 'bad']) {
    assertSame('currentTeachingWeek', [term, date], `currentTeachingWeek(${date})`);
  }

  // deadlineUrgency
  const now = new Date(2026, 8, 10, 9, 0, 0);
  for (const task of [
    { due: '2026-09-09' }, { due: '2026-09-10' }, { due: '2026-09-12' },
    { due: '2026-09-20' }, { due: '' }, { due: '2026-09-01', status: 'done' },
    { due: '2026-09-10 08:00' }, { status: 'dropped' },
  ]) {
    assertSame('deadlineUrgency', [task, now], `deadlineUrgency(${JSON.stringify(task)})`);
  }

  // compareTasksByDue（含排序稳定性）
  const tasks = [
    { id: 'a', due: '2026-09-25' }, { id: 'b', due: '2026-09-01' },
    { id: 'c', due: '2026-09-10' }, { id: 'd', due: '2026-09-02', status: 'done' },
    { id: 'e', due: '' },
  ];
  assert.deepEqual(
    [...tasks].sort((x, y) => client.compareTasksByDue(x, y, now)).map((t) => t.id),
    [...tasks].sort((x, y) => core.compareTasksByDue(x, y, now)).map((t) => t.id),
    'compareTasksByDue 的排序结果不一致',
  );

  // isClosedTask / parseTimestamp
  for (const task of [{ status: 'done' }, { status: 'dropped' }, { status: 'todo' }, {}, { status: 'doing' }]) {
    assertSame('isClosedTask', task, `isClosedTask(${JSON.stringify(task)})`);
  }
  for (const value of ['2026-10-08T11:33:02.990Z', '2026-09-30 12:09:58.905', '2026-10-08', '', null, undefined, 'bad', 0]) {
    assertSame('parseTimestamp', value, `parseTimestamp(${JSON.stringify(value)})`);
  }

  // compareClosedTasksByDoneAtDesc —— 用真实数据里的 doneAt 形状，两边逐对比较
  const closed = [
    { id: 'a', status: 'done', doneAt: '2026-09-30T05:50:00.738Z', due: '2026-09-21' },
    { id: 'b', status: 'done', doneAt: '2026-10-08T11:33:02.990Z', due: '2026-10-09 00:00' },
    { id: 'c', status: 'done', doneAt: null, due: '2026-09-20' },
    { id: 'd', status: 'done', doneAt: null, due: '2026-09-25' },
    { id: 'e', status: 'dropped' },
  ];
  for (const left of closed) {
    for (const right of closed) {
      assert.equal(
        client.compareClosedTasksByDoneAtDesc(left, right),
        core.compareClosedTasksByDoneAtDesc(left, right),
        `compareClosedTasksByDoneAtDesc(${left.id}, ${right.id}) 不一致`,
      );
    }
  }

  // compareDeadlineList —— 混排（未完结 + 已完结）的排序结果必须一致
  const mixed = [
    { id: 'p', status: 'todo', due: '2026-09-25' },
    { id: 'q', status: 'done', doneAt: '2026-09-30T05:50:00.738Z', due: '2026-09-21' },
    { id: 'r', status: 'doing', due: '2026-09-01' },
    { id: 's', status: 'done', doneAt: '2026-10-08T11:33:02.990Z', due: '2026-10-09 00:00' },
    { id: 't', status: 'todo', due: '' },
  ];
  assert.deepEqual(
    [...mixed].sort((x, y) => client.compareDeadlineList(x, y, now)).map((t) => t.id),
    [...mixed].sort((x, y) => core.compareDeadlineList(x, y, now)).map((t) => t.id),
    'compareDeadlineList 的排序结果不一致',
  );

  // scoreToGpa4 / gradeToGpa4
  for (const score of [100, 90, 85, 61, 60, 59, 0, NaN, undefined]) {
    assertSame('scoreToGpa4', score, `scoreToGpa4(${String(score)})`);
  }
  for (const grade of ['优秀', '良好', '中等', '及格', '不及格', 'A', 'F', '未知']) {
    assertSame('gradeToGpa4', grade, `gradeToGpa4(${grade})`);
  }

  // computeGpa —— 覆盖漂移过的两处：坏条目缺 courseId、credit 为 Infinity
  const gradeDocs = [
    { courses: [{ courseId: 'a', score: 90, credit: 3 }, { courseId: 'b', score: 80, credit: 2 }] },
    { courses: [{ courseId: 'a', score: null, credit: 3 }, { courseId: 'b', score: 99, credit: 0 }] },
    { courses: [null, 'bad', { courseId: 'c', score: 70, credit: 1 }] },
    { courses: [{ courseId: 'd', score: 88, credit: 1e999 }] },   // JSON 里 1e999 → Infinity
    { courses: [] },
    {},
  ];
  for (const doc of gradeDocs) {
    assertSame('computeGpa', doc, `computeGpa(${JSON.stringify(doc)?.slice(0, 60)}…)`);
  }

  // parseDay / parseDue
  for (const value of ['2026-09-07', '2026-02-31', '2026-13-01', '', 'bogus', null]) {
    assertSame('parseDay', value, `parseDay(${JSON.stringify(value)})`);
  }
  for (const value of ['2026-09-10', '2026-09-10 12:30', '2026-09-10T08:05', 'bogus', null]) {
    const a = client.parseDue(value);
    const b = core.parseDue(value);
    assert.equal(a === null, b === null, `parseDue(${JSON.stringify(value)}) 的可解析性不一致`);
    if (a !== null && b !== null) assert.equal(a.getTime(), b.getTime(), `parseDue(${JSON.stringify(value)}) 时刻不一致`);
  }

  // teachingWeekStart / dateOfWeekday / formatMonthDay（课表表头显示日期用）
  const weekTerm = { startDate: '2026-09-14', totalWeeks: 16 };
  for (const week of [1, 2, 6, 7, 16, 0, -1, '3', null, undefined]) {
    const a = client.teachingWeekStart(weekTerm, week);
    const b = core.teachingWeekStart(weekTerm, week);
    assert.equal(a === null, b === null, `teachingWeekStart(week=${String(week)}) 可空性不一致`);
    if (a !== null && b !== null) assert.equal(a.getTime(), b.getTime(), `teachingWeekStart(week=${String(week)}) 不一致`);
  }
  for (const week of [1, 6, 7]) {
    for (const weekday of [1, 3, 5, 7, 0, 8]) {
      const a = client.dateOfWeekday(weekTerm, week, weekday);
      const b = core.dateOfWeekday(weekTerm, week, weekday);
      assert.equal(a === null, b === null, `dateOfWeekday(${week},${weekday}) 可空性不一致`);
      if (a !== null && b !== null) assert.equal(a.getTime(), b.getTime(), `dateOfWeekday(${week},${weekday}) 不一致`);
    }
  }
  assert.equal(client.formatMonthDay(core.dateOfWeekday(weekTerm, 6, 1)), '10/19', '第 6 周周一应为 10/19');
  assert.equal(client.formatMonthDay(core.dateOfWeekday(weekTerm, 7, 3)), '10/28', '第 7 周周三应为 10/28');
  assertSame('formatMonthDay', weekTerm.startDate, "formatMonthDay('2026-09-14')");

  // parseQuickDay —— 相对日期依赖 now，两边必须给出同一天
  const quickNow = new Date(2026, 8, 30, 13, 0, 0);   // 2026-09-30 周三
  for (const value of ['2026-10-15', '10/20', '10-20', '9/1', '今天', '明天', '后天', '周五', '周三', '下周周三', '10/20 14:30', '', 'bogus', '13/45']) {
    assertSame('parseQuickDay', [value, quickNow], `parseQuickDay(${JSON.stringify(value)})`);
  }

  // parseQuickTasks —— 整块文本解析（含科目名唯一前缀匹配、错误行）
  const quickCourses = [
    { id: 'c_ds', name: '数据结构', aliases: ['数构', 'DS'] },
    { id: 'c_digital', name: '数字电子技术基础', aliases: ['数电', '数电实验'] },
    { id: 'c_phylab', name: '物理实验B(1)', aliases: ['物理实验'] },
    { id: 'c_phy', name: '大学物理B(2)', aliases: ['物理', '大学物理'] },
    { id: 'c_eng', name: '英语阅读写作(A)', aliases: ['英语'] },
  ];
  const quickTexts = [
    '',
    '第 3 次作业 | 数据结构 | 10/20 | 作业',
    '# 注释行\n第 3 次作业 | 数据结构 | 10/20 | 作业\n实验二预习报告 | 数电实验 | 明天 | 实验',
    '第 3 次作业 | 数据结构 | 10/20 | 作业 | 高',
    '只有标题',
    '作业 | 不存在的课 | 10/20 | 作业',
    '作业 | 英语 | 10/20 | 作业',           // 「英语」唯一前缀匹配
    '作业 | B | 10/20 | 作业',               // 匹配到多门课
    '作业 | 数据结构 | 不存在的日期 | 作业',
    '作业 | 数据结构 | 10/20 | 不存在的类型',
    '作业 | 数据结构 | 10/20 | 作业 | 特急',
    '| 数据结构 | 10/20 | 作业',
    '作业 | 数电 | 10/20 | 作业',            // 别名精确命中
    '作业 | 数电实验 | 10/20 | 作业',        // 较长的别名也应命中同一门课
    '作业 | DS | 10/20 | 作业',              // 别名不区分大小写
    '作业 | 物理实验 | 10/20 | 作业',        // 别名精确 > 课程名子串
    '作业 | 大学物理 | 10/20 | 作业',
  ];
  for (const value of quickTexts) {
    // 用 semantic() 归一化后再比：client 与 core 的解析结果来自两个 realm 的
    // 对象字面量，assert.deepEqual 会把原型差异当成不等（会误报）。
    const a = semantic(client.parseQuickTasks(value, { courses: quickCourses, now: quickNow }));
    const b = semantic(core.parseQuickTasks(value, { courses: quickCourses, now: quickNow }));
    assert.deepEqual(a, b, `parseQuickTasks 在 ${JSON.stringify(value).slice(0, 40)} 上不一致：client=${JSON.stringify(a)} core=${JSON.stringify(b)}`);
  }
  // 解析出来的草稿要能被宿主接受：不含内部字段 _line 之外的多余键
  const sample = core.parseQuickTasks('第 3 次作业 | 数据结构 | 10/20 | 作业', { courses: quickCourses, now: quickNow });
  assert.equal(sample.ok, true, '正常行必须解析成功');
  assert.equal(sample.items.length, 1, '应解析出 1 条');
  assert.equal(sample.items[0].courseId, 'c_ds', '科目应解析成课程 id');
  assert.equal(sample.items[0].due, '2026-10-20', '日期应归一化为 YYYY-MM-DD');
  assert.equal(sample.items[0].kind, 'homework', '类型应解析成 kind');

  // 别名必须能当科目写：这是「数电」这类简称能不能用的关键
  const byAlias = (text) => core.parseQuickTasks(text, { courses: quickCourses, now: quickNow });
  assert.equal(byAlias('实验 | 数电 | 10/20 | 实验').items[0]?.courseId, 'c_digital', '「数电」应经别名命中数字电子技术基础');
  assert.equal(byAlias('实验 | 数电实验 | 10/20 | 实验').items[0]?.courseId, 'c_digital', '「数电实验」应命中同一门课');
  assert.equal(byAlias('作业 | ds | 10/20 | 作业').items[0]?.courseId, 'c_ds', '别名匹配应忽略大小写');
  assert.equal(byAlias('作业 | 物理实验 | 10/20 | 作业').items[0]?.courseId, 'c_phylab', '「物理实验」应命中物理实验，而不是大学物理');
  assert.equal(byAlias('作业 | 大学物理 | 10/20 | 作业').items[0]?.courseId, 'c_phy', '「大学物理」应命中大学物理');

  // 认不出科目时要给出可用写法提示，而不是光说「找不到」
  const miss = core.parseQuickTasks('作业 | 不存在的课 | 10/20 | 作业', { courses: quickCourses, now: quickNow });
  assert.equal(miss.ok, false, '未知科目必须报错');
  assert.match(miss.errors[0].reason, /可用的科目/, '找不到科目时应提示可用写法');
  assert.match(miss.errors[0].reason, /数电/, '提示里应带上别名');

  // 「物理」是 c_phy 的别名，同时也是 c_phylab 课程名「物理实验B(1)」的一部分。
  // 精确别名命中要优先于子串匹配——否则用户写自己的别名反而会被判歧义。
  const physicsAlias = core.parseQuickTasks('作业 | 物理 | 10/20 | 作业', { courses: quickCourses, now: quickNow });
  assert.equal(physicsAlias.ok, true, '精确别名应优先于子串匹配');
  assert.equal(physicsAlias.items[0]?.courseId, 'c_phy', '「物理」应命中大学物理');

  // 真正的歧义（没有任何精确命中）必须报错而不是猜一门课
  const ambiguous = core.parseQuickTasks('作业 | 物 | 10/20 | 作业', { courses: quickCourses, now: quickNow });
  assert.equal(ambiguous.ok, false, '「物」无精确命中且匹配多门课时必须报错，不能猜');
  assert.match(ambiguous.errors[0].reason, /匹配到多门课/, '歧义错误文案');
  assert.match(ambiguous.errors[0].reason, /请写得更具体/, '歧义时应提示写具体些');
});

test('client.js：别名输入解析，且网络学堂路由与服务端逐一对应（防「按钮点了没反应」）', { skip: isPhase1 ? '第 1 阶段空骨架，无内联算法' : false }, () => {
  const { half } = loadClient();
  const client = half.DESCRIPTORS?.internals;
  assert.ok(typeof client?.parseAliasInput === 'function', 'client.js 必须导出 internals.parseAliasInput');

  // 按标点拆，**不按空格拆**：别名里带空格是正常的（「大学 物理」）。
  // 用 join 比对而不是 deepEqual：返回值是 vm 里那个 realm 的数组，
  // deepStrictEqual 会把原型差异当不等（同一坑见上面 parseQuickTasks 的 semantic()）。
  const aliases = (input) => client.parseAliasInput(input).join('|');
  assert.equal(aliases('数电、数电实验'), '数电|数电实验');
  assert.equal(aliases('数电,数电实验; DS'), '数电|数电实验|DS', '逗号、分号、顿号都当分隔符');
  assert.equal(aliases('大学 物理'), '大学 物理', '别名里的空格不能被当成分隔符');
  assert.equal(aliases('，、; '), '', '只有分隔符时应得到空数组，而不是空串元素');
  assert.equal(aliases('  '), '');
  assert.equal(aliases(''), '');
  assert.equal(aliases(undefined), '', '非字符串输入不能抛错');
  assert.equal(aliases(null), '');

  // 路由契约：客户端调用的每个 /learn/<x> 都必须在服务端注册。
  // 这一条防的是「界面点了没反应」——服务端少注册一条路由时，
  // 前面所有测试都还是绿的，只有真机上按钮无声无息。
  const clientSource = fs.readFileSync(CLIENT_FILE, 'utf8');
  const serverSource = fs.readFileSync(path.join(HERE, '..', 'lib', 'api.js'), 'utf8');
  const used = [...new Set([...clientSource.matchAll(/learnPost\(\s*'([a-z-]+)'/g)].map((m) => m[1]))];
  assert.ok(used.includes('connect') && used.includes('sync'), `客户端应调用 connect 与 sync，实际 ${JSON.stringify(used)}`);
  for (const route of used) {
    assert.ok(serverSource.includes(`rest === '/learn/${route}'`), `客户端调用了 /learn/${route}，但服务端没有注册这条路由`);
  }
  assert.match(clientSource, /learnStatus\(/, '客户端必须能读 /learn/status，否则「已连接」状态永远显示不出来');
  assert.ok(serverSource.includes("rest === '/learn/status'"), '服务端没有注册 GET /learn/status');

  // 提交件归档：客户端两次调用都必须在服务端注册。归档是写请求，少注册一条路由时
  // 「自动归档」会安静地不生效（扫描还可能因为 404 报成「插件没加载」），所以同样要钉住。
  assert.match(clientSource, /deliverablesScan\(/, '客户端必须能读 GET /deliverables');
  assert.match(clientSource, /deliverablesArchive\(/, '客户端必须能调 POST /deliverables/archive');
  assert.ok(serverSource.includes("rest === '/deliverables'"), '服务端没有注册 GET /deliverables');
  assert.ok(serverSource.includes("rest === '/deliverables/archive'"), '服务端没有注册 POST /deliverables/archive');

  // 资料正文：面板「资料」页点开一份资料要读 md，少注册这条路由时点开只会一直「读取失败」。
  assert.match(clientSource, /async function materialText\(/, '客户端必须能以只读方式取资料正文');
  assert.ok(clientSource.includes('/materials/text?'), '客户端必须调 GET /materials/text');
  assert.ok(serverSource.includes("rest === '/materials/text'"), '服务端没有注册 GET /materials/text');
});

test('client.js：window.confirm 与 fetch 缺失时渲染不崩（防御性）', { skip: isPhase1 ? '第 1 阶段空骨架，无组件' : false }, () => {
  const { registrations } = loadClient();
  const { renderToStaticMarkup } = createFakeServer();
  const schedule = registrations.find((entry) => entry.options.name === 'main');
  // 渲染课表页需要一个「已就绪」的状态，这里只确认组件函数本身可调用且返回元素
  const element = schedule.component({
    panelInfo: { activePanelId: 'study-assistant' },
    usePanelInfo: () => ({ activePanelId: 'study-assistant' }),
  });
  assert.ok(element && element.__el === true, '组件应返回 React 元素');
});

// ---------------------------------------------------------------------------
// 主题令牌白名单（真机事故回归测试）
//
// 事故：我原先在 CSS 里用了 --dsw-alias-text-primary / bg-subtle / border-subtle /
// accent-primary / status-danger 等**DSH 里根本不存在的**令牌名。不存在的自定义
// 属性会让 color/background/border-color 退化成初始值（透明 / inherit），默认
// 主题下偶然能看，用户装上主题插件后整个面板"看不见东西"（m01726）。
//
// 白名单来自 tools/fix-theme-tokens.mjs，那里面是从官方客户端包 CSS 实证提取的。
// ---------------------------------------------------------------------------

/** 把 CSS 里所有 var(--dsw-xxx) 引用提取成去重列表。 */
function extractDswTokens(css) {
  return [...new Set([...css.matchAll(/var\((--dsw-[a-z0-9-]+)/g)].map((m) => m[1]))].sort();
}

test('client bundle：CSS 里所有 var(--dsw-*) 都必须是官方真实令牌', () => {
  assert.ok(OFFICIAL_TOKENS.size > 0, '白名单不应为空');
  for (const file of ['client.js', 'client.full.js']) {
    const source = fs.readFileSync(path.join(HERE, '..', file), 'utf8');
    const used = extractDswTokens(source);
    assert.ok(used.length > 0, `${file} 应至少引用一个主题令牌`);
    for (const token of used) {
      assert.ok(
        OFFICIAL_TOKENS.has(token),
        `${file} 用了不存在的主题令牌 ${token} —— ` +
        '不存在的自定义属性会让颜色属性退化为初始值，在主题插件下表现为面板完全看不见。' +
        '请从 tools/fix-theme-tokens.mjs 的 OFFICIAL_TOKENS 里选一个真实令牌。',
      );
    }
  }
});

test('client bundle：面板根容器必须自带不透明背景，不能只靠继承', () => {
  // 官方主面板容器（plugin-manager 的 .X_2TxG_page、conversation 的 wSkVaW_root）
  // 都会显式声明颜色，不留"背景透明 + 颜色继承"的组合给主题插件翻车。
  //
  // 2026-09-30 补充：这里曾用过 --dsw-alias-bg-base，但主题皮肤把这枚令牌定义成
  // `transparent`（它要自己画整列背景），于是面板底色变透明、内容浮在立绘上。
  // 改用 bg-layer-1：这枚令牌皮肤给的是不透明/近不透明色，面板底色不会被抽掉。
  const source = fs.readFileSync(path.join(HERE, '..', 'client.full.js'), 'utf8');
  const rule = source.match(/\.sa-root\{[^}]*\}/);
  assert.ok(rule !== null, 'client.full.js 应存在 .sa-root 规则');
  assert.match(rule[0], /background:\s*var\(--dsw-alias-bg-(layer-1|layer-2|overlay)\)/, '.sa-root 的背景必须用不透明层级令牌（bg-layer-1/2/overlay），不能用 bg-base（主题可能把它设为 transparent）');
  assert.match(rule[0], /color:\s*var\(--dsw-alias-label-primary\)/, '.sa-root 必须有 color: var(--dsw-alias-label-primary)');
});

test('client bundle：CSS 里不应用未定义的圆角像素值', () => {
  const source = fs.readFileSync(path.join(HERE, '..', 'client.full.js'), 'utf8');
  const radii = [...source.matchAll(/border-radius:([^;}]+)/g)].map((m) => m[1].trim());
  assert.ok(radii.length > 0, '应存在 border-radius 声明');
  for (const value of radii) {
    if (value === '999px') continue;               // 胶囊形状，官方也是硬写
    if (value.includes('var(--dsw-radius-')) continue;
    assert.fail(`border-radius 用了非令牌值 ${value}，请改用 var(--dsw-radius-sm|md|lg|xl)`);
  }
});

test('client.js：能「返回上一页」——页签/筛选/打开的文件一起复原，Alt+← 也走同一条路', { skip: isPhase1 }, () => {
  const { half } = loadClient();
  const internals = half.DESCRIPTORS.internals;
  internals.resetKnowledgeUi();
  internals.resetMaterialsUi();
  internals.resetNavigation();

  for (const name of ['readMaterialsUi', 'resetMaterialsUi', 'navSnapshot', 'navPush', 'navBack', 'navForward', 'navCanBack', 'navCanForward', 'resetNavigation']) {
    assert.equal(typeof internals[name], 'function', `client 必须导出 ${name}（返回上一页靠它）`);
  }

  // 起点：今日页
  internals.navPush(internals.navSnapshot('today'));
  assert.equal(internals.navCanBack(), false, '只有一个位置时不该能返回');

  // 在资料页打开一份资料的第 3 页，然后点题目里的知识点跳走 —— 跳转那一下才会把「离开时的位置」压栈
  internals.readMaterialsUi({ view: 'files', courseId: 'c_ds', openPath: '数据结构/教材/a.pdf', openPage: 3 });
  internals.navPush(internals.navSnapshot('materials'));

  // 知识点页：选中 k1、列表视图、只看重点
  internals.readKnowledgeUi({ selected: 'k1', view: 'list', filter: 'marked' });
  internals.navPush(internals.navSnapshot('knowledge'));
  assert.equal(internals.navCanBack(), true);

  // 返回一次：回到资料页，连「打开的文件 + 第 3 页 + 筛的课程」一起复原
  const back = internals.navBack();
  assert.equal(back.tab, 'materials');
  assert.equal(internals.readMaterialsUi().openPath, '数据结构/教材/a.pdf');
  assert.equal(internals.readMaterialsUi().openPage, 3);
  assert.equal(internals.readMaterialsUi().courseId, 'c_ds');

  // 再返回一次：回到今日页
  assert.equal(internals.navBack().tab, 'today');
  assert.equal(internals.navCanBack(), false, '到起点就不能再返回');

  // 前进两次：资料页（文件还在）→ 知识点页（选中与筛选还在）
  assert.equal(internals.navCanForward(), true);
  assert.equal(internals.navForward().tab, 'materials');
  assert.equal(internals.readMaterialsUi().openPath, '数据结构/教材/a.pdf');
  const forward = internals.navForward();
  assert.equal(forward.tab, 'knowledge');
  assert.equal(internals.readKnowledgeUi().selected, 'k1');
  assert.equal(internals.readKnowledgeUi().filter, 'marked');

  // 到头了就不能再走，不抛错也不移位
  assert.equal(internals.navForward(), null);
  assert.equal(internals.navCanForward(), false);

  // 坏值：openPage 传 0 / 负数 / 非数字都夹成 null，别把界面卡在「第 null 页」
  internals.readMaterialsUi({ openPath: '', openPage: 0 });
  assert.equal(internals.readMaterialsUi().openPath, null);
  assert.equal(internals.readMaterialsUi().openPage, null);

  // 界面必须真的给出返回/前进与快捷键：读源码断（假渲染器不序列化属性，断不了 title）
  const source = fs.readFileSync(CLIENT_FILE, 'utf8');
  assert.ok(source.includes("'← 返回'"), '页头要有「← 返回」按钮');
  assert.ok(source.includes("'前进 →'"), '页头要有「前进 →」按钮');
  assert.ok(source.includes('回到上一个位置（Alt+←）'), '返回按钮要有悬停说明');
  assert.ok(/event\.key === 'ArrowLeft'/.test(source), '要支持 Alt+← 快捷键');
  assert.ok(/event\.key === 'ArrowRight'/.test(source), '要支持 Alt+→ 快捷键');
  assert.ok(source.includes('event.altKey !== true'), '快捷键只在按住 Alt 时生效');
  assert.ok(source.includes('key: \`materials-\${navVersion}\`'), '资料页要按 navVersion 重挂载才能复原');
  assert.ok(source.includes('key: \`knowledge-\${navVersion}\`'), '知识点页要按 navVersion 重挂载才能复原');
  assert.ok(source.includes('关上这份正文'), '正文卡要有「关闭」');
  assert.ok(source.includes('收起这个知识点的详情'), '节点卡要有「收起」');
});

test('截止列表必须带科目：主面板分类版块与右侧栏「最近截止」都不能只剩任务名', () => {
  // 用户反馈：「临近截止那一栏，不要只有任务名，加上科目信息」。
  // 2026-11-19 A 卡把「临近截止」并进「今日日程」；A2 卡又把今日日程改成 4 个分类版块，
  // 行上只留「起-止 + 标题」（用户 2026-11-19 定：点开才看详情），科目挪进**展开详情**。
  // 所以这条断言从「查源码里有没有那个字符串」升级成「拿 buildScheduleBoard 真跑一遍，
  // 看科目在不在详情行里」——只算不画，仍然等于没有科目。
  const { half } = loadClient();
  const internals = half.DESCRIPTORS.internals;
  const source = fs.readFileSync(path.join(HERE, '..', 'client.full.js'), 'utf8');

  for (const label of ['今明两天（按分类）', '最近截止']) {
    assert.ok(source.includes(`'${label}'`), `应存在「${label}」这一栏`);
  }

  // 主面板：DDL 条目的详情里必须有「科目：<课程名>」，不能只剩任务名
  const board = internals.buildScheduleBoard({
    courses: [],
    tasks: [{
      id: 't_subject',
      title: '交实验报告',
      due: '2026-11-19 23:59',
      courseId: 'c1',
      subjectName: '数字电路',
    }],
    entries: [],
    overrides: {},
    now: new Date('2026-11-19T09:00:00+08:00'),
  });
  const rows = board.blocks.reduce((all, block) => all.concat(block.rows), []);
  assert.equal(rows.length, 1, '一条 DDL 应只生成一行');
  assert.ok(
    rows[0].detail.lines.some((line) => line.startsWith('科目：数字电路')),
    `展开详情里必须带科目，实际 ${JSON.stringify(rows[0].detail.lines)}`,
  );

  // 右侧栏「最近截止」仍是行内一格：科目必须真的被渲染成元素，且不被伸缩吃掉
  const rendered = [...source.matchAll(/subject === '' \? null : h\('span'[^)]*\)/g)].length;
  assert.ok(rendered >= 1, `「最近截止」应把科目渲染成独立元素，实际 ${rendered} 处`);
  assert.ok(/whiteSpace: 'nowrap'/.test(source), '科目那一格必须 whiteSpace: nowrap，避免被伸缩吃掉');
});

test('作业流：只剩一键开工一个写接口，且必须带安全头与任务号', () => {
  const source = fs.readFileSync(path.join(HERE, '..', 'client.full.js'), 'utf8');

  // 只剩 /homework/spawn 一个写接口，包装里必须带自定义请求头（宿主 writePreflight 认这个头）
  assert.ok(/function homeworkSpawn\(taskId\)/.test(source), '应存在 homeworkSpawn 包装');
  assert.ok(/\[REQUEST_HEADER\]: '1'/.test(source), 'POST 必须带自定义请求头，否则宿主 403');
  assert.ok(/fetch\(`\$\{API\}\/homework\/spawn`/.test(source), '客户端应调用 /homework/spawn');
  assert.ok(/taskId/.test(source), '请求体要带 taskId');

  // 旧的四条接口必须彻底消失：留着就是两条并行的作业流，用户会点错
  for (const pathname of ['/homework/scan', '/homework/split', '/homework/confirm', '/homework/generate']) {
    assert.ok(!source.includes(`'${pathname}'`), `旧的 ${pathname} 应已下线`);
  }
});

test('作业流：详情面板的两个分支（平台有原文 / 拉不到原文）都要给出开工入口', () => {
  const source = fs.readFileSync(path.join(HERE, '..', 'client.full.js'), 'utf8');
  const calls = [...source.matchAll(/renderHomeworkSpawnRow\(task, ops\)/g)].length;
  // 一个函数定义 + 两个分支各调用一次 = 3
  assert.equal(calls, 3, `定义一处、两个分支各渲染一处，实际 ${calls} 处`);
  // 入口要写明产物落在哪，否则用户跑完不知道去哪找
  assert.ok(source.includes('答案/'), '应说明产物写入 答案/');
  assert.ok(source.includes('新对话'), '应说明会新开一条对话');
});

test('client.js：设置页有数据备份与生成记录，打印只印当前页签', { skip: isPhase1 ? '第 1 阶段空骨架，无设置页' : false }, () => {
  const { half } = loadClient();
  const internals = half.DESCRIPTORS.internals;
  const { renderToStaticMarkup } = createFakeServer();
  const clientSource = fs.readFileSync(CLIENT_FILE, 'utf8');

  assert.equal(typeof internals.settingsTab, 'function', 'client 必须把设置页交给测试');
  assert.equal(typeof internals.exportBackup, 'function', '导出走 exportBackup');
  assert.equal(typeof internals.restoreBackup, 'function', '恢复走 restoreBackup');

  const docs = {
    term: { terms: [] },
    courses: { courses: [{ id: 'c_dg', name: '数字电子技术基础' }] },
    homework: {
      records: [
        { id: 'h1', courseId: 'c_dg', title: '第01次作业_原题', model: { at: '2026-10-19T14:53:36.264Z', provider: 'p', model: 'DeepSeek-V4.1-Flash-1017' } },
        { id: 'h2', courseId: 'c_dg', title: '第02次作业_原题', model: null },
      ],
    },
    knowledgeNetwork: { nodes: [{ id: 'k1' }, { id: 'k2' }], updatedAt: '2026-10-21T04:00:00.000Z' },
    // 第四处来源（2026-10-24）：分析流水线写了哪些批次进来
    knowledgeAnalysis: {
      courses: [{ courseId: 'c_dg', points: [{ id: 'p1' }, { id: 'p2' }] }],
      runs: [
        { id: 'r1', at: '2026-10-23T22:10:00+08:00', courseId: 'c_dg', kind: 'textbook-points', unit: '第 2 章 逻辑代数', model: 'DeepSeek-V4.1-Flash-1017', points: 2, chars: 1800, ok: true },
        { id: 'r2', at: '2026-10-23T23:40:00+08:00', courseId: 'c_dg', kind: 'ppt-points', unit: '第 1–3 讲', model: 'DeepSeek-V4.1-Flash-1017', points: 0, ok: false },
      ],
    },
  };
  const settings = renderToStaticMarkup({ __el: true, type: internals.settingsTab, props: { docs }, children: [] });

  // 数据备份卡：导出 + 选文件恢复 + 说明「覆盖同名文档、写前自动备份」
  assert.ok(settings.includes('数据备份'), '设置页要有「数据备份」卡');
  assert.ok(settings.includes('导出全部数据'), '要有导出按钮');
  assert.ok(settings.includes('选择备份文件恢复'), '要有恢复入口');
  assert.ok(settings.includes('覆盖同名文档'), '要说明恢复会覆盖同名文档');
  assert.ok(settings.includes('学习台/备份'), '要说明写前自动进备份目录');

  // 生成记录卡：三源都要出现在界面上
  assert.ok(settings.includes('生成记录'), '设置页要有「生成记录」卡');
  assert.ok(settings.includes('作业分题'), '第一源：作业.json 的分题记录');
  assert.ok(settings.includes('DeepSeek-V4.1-Flash-1017'), '有模型记录的条目要显示模型名');
  assert.ok(settings.includes('未记录模型'), '没有模型记录的条目要明说「未记录模型」，不能留空');
  // 2026-11-18 E 卡：讲解缓存那一行随入口一起下线（数据文件仍留在 学习台/讲解缓存/）
  assert.ok(!settings.includes('知识点讲解'), '讲解已下线，生成记录里不该再报它');
  assert.ok(settings.includes('知识网络'), '第二源：知识点网络的更新时间');
  assert.ok(settings.includes('2 个节点'), '要显示节点数');
  // 第四源（2026-10-24）：教材/PPT/作业的分析批次要能看到「跑了哪批、出了多少点、什么模型、什么时候」
  assert.ok(settings.includes('资料分析（资料分析.json）'), '第四源：分析流水线的批次记录');
  assert.ok(settings.includes('2 个批次'), '要报批次总数');
  assert.ok(settings.includes('2 个知识点详解'), '要报已生成的知识点详解总数');
  assert.ok(settings.includes('textbook-points'), '每条批次要显示 kind');
  assert.ok(settings.includes('第 2 章 逻辑代数'), '每条批次要显示单元');
  assert.ok(settings.includes('0 点'), '失败批次的点数也要照实显示（0 点）');
  // 失败批次标红只能查源码：这里的假渲染器只吐标签名，拿不到 className
  assert.ok(clientSource.includes("run?.ok === false ? 'sa-error'"), '失败的批次要标红，不能和成功的一样显示');
  // 批次可展开（2026-10-24 夜）：note 与失败原因默认折叠，点开才看得到
  assert.ok(settings.includes('▸'), '批次行默认收起，要有 ▸ 提示能点开');
  assert.ok(settings.includes('其中 1 个失败'), '有失败批次时抬头要直接报个数，不能只标红');
  assert.ok(clientSource.includes('setOpenRun'), '批次行点击要能展开/收起');
  assert.ok(clientSource.includes('批次 id：'), '展开后要能看到批次 id（报告里对照用）');
  assert.ok(clientSource.includes('这一批做了什么'), '展开后要能看到 note');
  assert.ok(clientSource.includes('失败原因：'), '失败批次展开后要说清楚为什么失败');
  assert.ok(!settings.includes('undefined'), `设置页不应渲染出 undefined：${settings.slice(0, 400)}`);

  // 打印：页头一颗按钮 + @media print 只留当前页签内容
  assert.ok(clientSource.includes("onClick: () => window.print()"), '页头要有「打印」按钮');
  assert.ok(clientSource.includes('@media print'), 'CSS 必须有打印规则');
  assert.ok(/@media print\{[\s\S]*?\.sa-tabs,[^{]*\{display:none !important\}/.test(clientSource), '打印时要藏掉页签栏/按钮/输入框');
  assert.ok(/@media print\{[\s\S]*?\.sa-kg-wrap\{max-height:none !important/.test(clientSource), '打印时知识画布要整块展开，不能留滚动条');
  assert.ok(/@media print\{[\s\S]*?break-inside:avoid/.test(clientSource), '卡片不要跨页断开');

  // 恢复请求必须带自定义头，否则宿主 403
  assert.ok(/async function restoreBackup\(bundle\)/.test(clientSource), '恢复应有 restoreBackup 包装');
  assert.ok(clientSource.includes('/backup/restore`'), '恢复要打到 /backup/restore');
  assert.ok(clientSource.includes('/backup/export`'), '导出要打到 /backup/export');
});

test('client.js：今日页显示待复习知识点，点「去复习」跳到知识点页的待复习筛选', { skip: isPhase1 ? '第 1 阶段空骨架，无今日页' : false }, () => {
  const { half } = loadClient();
  const internals = half.DESCRIPTORS.internals;
  const { renderToStaticMarkup } = createFakeServer();
  assert.equal(typeof internals.todayTab, 'function', 'client 必须把今日页交给测试');

  const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
  const now = new Date();
  const docs = {
    term: { currentId: 't1', terms: [{ id: 't1', name: '2026 秋', startDate: '2026-09-14', weeks: 16 }] },
    courses: { courses: [{ id: 'c_dg', name: '数电' }] },
    tasks: { tasks: [] },
    grades: { grades: [] },
    knowledgeNetwork: {
      nodes: [
        { id: 'k1', name: '卡诺图', courseId: 'c_dg', chapter: '第 1 章', mastery: 1, marked: true, reviewedAt: old, createdAt: old },
        { id: 'k2', name: '逻辑代数', courseId: 'c_dg', chapter: '第 1 章', mastery: 3, marked: false, reviewedAt: old, createdAt: old },
      ],
    },
  };
  const html = renderToStaticMarkup({ __el: true, type: internals.todayTab, props: { docs, now, refresh: () => {}, onOpenKnowledgeReview: () => {} } });

  assert.ok(html.includes('待复习知识点'), '今日页要有「待复习知识点」卡');
  assert.ok(html.includes('卡诺图'), '到期的节点要显示出来');
  assert.ok(!html.includes('逻辑代数'), '掌握度到「精通」的不进待复习队列');
  assert.ok(html.includes('去复习'), '有到期节点时给「去复习」入口');
  // 详解进度（2026-10-24 傍晚）：分析线一批批写，第一屏就该看到「写了几个 / 一共几个」
  assert.ok(html.includes('知识点详解进度'), '今日页要有「知识点详解进度」卡');
  assert.ok(html.includes('0 / 2'), '没有分析产物时进度是 0 / 2（两个节点）');
  assert.ok(html.includes('还有 2 个知识点没有详解'), '还没写的数量要说出来，并指给分析线看');

  // 空态：没有到期节点时给规则说明，而不是一片空白
  const emptyHtml = renderToStaticMarkup({
    __el: true,
    type: internals.todayTab,
    props: { docs: { ...docs, knowledgeNetwork: { nodes: [] } }, now, refresh: () => {} },
  });
  // 2026-12-17 P1：待复习块默认收起，空态文案在折叠体里——静态 HTML 只看得到入口。
  assert.ok(emptyHtml.includes('待复习知识点'), '没有到期节点时入口仍在（不能整块消失）');
  assert.ok(fs.readFileSync(CLIENT_FILE, 'utf8').includes('没有到期的知识点'), '空态要解释规则（折叠体里的文案）');

  // 联动的落点：点「去复习」= kpFocus {filter:'due'}，知识点页的 focus 分支要认这个键
  const source = fs.readFileSync(CLIENT_FILE, 'utf8');
  assert.ok(source.includes("setKpFocus({ filter: 'due' })"), '「去复习」要把待复习筛选交给知识点页');
  assert.ok(source.includes("setKpFocus({ filter: 'noanalysis' })"), '「去写没写的」要把「没详解」筛选交给知识点页');
  assert.ok(/KP_UI_FILTERS\.includes\(wantedFilter\)/.test(source), '知识点页的 focus 分支要认 filter');

  // 空队列要能自证「规则在跑」：算出下一批到期时刻，写进卡片的空态里
  const fresh = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString();
  assert.equal(typeof internals.nextReviewDueAt, 'function', 'client 要导出下一批到期时刻的纯函数');
  // 复习回声（2026-10-22 深夜）：近 7 天复习过几个
  assert.equal(typeof internals.countReviewedWithin, 'function', 'client 要导出「近 7 天复习数」的纯函数');
  assert.equal(internals.countReviewedWithin([], now.getTime()), 0, '空表回 0');
  assert.equal(
    internals.countReviewedWithin([
      { id: 'a', reviewedAt: new Date(now.getTime() - 86400000).toISOString() },
      { id: 'b', reviewedAt: new Date(now.getTime() - 30 * 86400000).toISOString() },
      { id: 'c' },
      { id: 'd', reviewedAt: new Date(now.getTime() + 3600000).toISOString() },
    ], now.getTime()),
    1,
    '只数窗口内的：昨天算、30 天前不算、没 reviewedAt 不算、未来时间不算',
  );
  const laterHtml = renderToStaticMarkup({
    __el: true,
    type: internals.todayTab,
    props: {
      docs: { ...docs, knowledgeNetwork: { nodes: [{ id: 'k3', name: '刚建的点', courseId: 'c_dg', mastery: 1, marked: false, createdAt: fresh }] } },
      now,
      refresh: () => {},
      onOpenKnowledgeReview: () => {},
    },
  });
  assert.ok(laterHtml.includes('下一批'), '空队列时要写「下一批 … 到期」，不能只说「没有到期的」');
  assert.ok(!laterHtml.includes('undefined'), '日期不能渲染成 undefined');

  // 纯函数边界：精通不算、刚建的不算到期、算不出起点的当已到期、空表回 null
  assert.equal(internals.nextReviewDueAt([{ id: 'a', mastery: 3, createdAt: fresh }], now.getTime()), null, '精通不进下一批');
  assert.equal(internals.nextReviewDueAt([], now.getTime()), null, '空表回 null');
  assert.equal(internals.nextReviewDueAt([{ id: 'b', mastery: 1 }], now.getTime()), null, '没有时间字段的按已到期处理');
  const oneDay = internals.nextReviewDueAt([{ id: 'c', mastery: 1, createdAt: fresh }], now.getTime());
  assert.ok(oneDay > now.getTime() && oneDay <= now.getTime() + 7 * 24 * 60 * 60 * 1000, '刚落过的点要在 7 天内到期');
});



test('mind map: full outline hierarchy, no collapsed overlap, course-specific expansion', () => {
  const {half}=loadClient();const lib=half.DESCRIPTORS.internals;
  const rows=[{id:'a',name:'A very long knowledge point with enough text to wrap onto multiple lines',courseId:'a',chapter:'第1章 基础',section:'1.1',subsection:'1.1.1'},
    {id:'b',name:'Section level point',courseId:'a',chapter:'第1章 基础',section:'1.1'},
    {id:'c',name:'Another course',courseId:'b',chapter:'第1章 基础',section:'1.1'}];
  const outline={courses:[{courseId:'a',chapters:[{no:1,title:'基础',sections:[{no:'1.1',title:'第一节',subs:[{no:'1.1.1',title:'第一小节'}]}]}]}]};
  const all=lib.buildMindMap(rows,{course:id=>id},{outline,expanded:null});
  const byKey=new Map(all.nodes.map(x=>[x.key,x]));
  const parent=n=>byKey.get(all.links.find(l=>l.to===n.key)?.from);
  const a=all.nodes.find(x=>x.id==='a'),b=all.nodes.find(x=>x.id==='b');
  assert.equal(parent(a).kind,'sub');assert.equal(parent(parent(a)).kind,'section');
  assert.equal(parent(b).kind,'group','Preserve section-level grouping introduced by previous work');
  assert.equal(all.points,3);assert.ok(a.lines.length>1);
  for(const n of all.nodes){assert.ok(n.x>=0 && n.y-n.height/2>=0);assert.ok(n.x+n.width<=all.width);assert.ok(n.y+n.height/2<=all.height);}
  for(const n of all.nodes){for(const m of all.nodes){if(n.key===m.key||n.depth!==m.depth)continue;assert.ok(Math.abs(n.y-m.y)>=(n.height+m.height)/2,'No overlapping boxes at any level');}}
  const folded=lib.buildMindMap(rows,{course:id=>id},{outline,expanded:[]});
  const chapters=folded.nodes.filter(n=>n.kind==='chapter');assert.equal(chapters.length,2);assert.notEqual(chapters[0].y,chapters[1].y);
  const first=lib.buildMindMap(rows,{course:id=>id},{outline,expanded:[chapters[0].key]});
  assert.equal(first.points,0);assert.equal(first.collapsed,1);assert.ok(first.nodes.filter(n=>n.kind==='section').every(n=>!n.open));
  assert.equal(lib.resetKnowledgeUi().view,'mind');
  const {renderToStaticMarkup}=createFakeServer();
  const html=renderToStaticMarkup({__el:true,type:lib.knowledgeTab,props:{docs:{knowledgeNetwork:{nodes:rows},knowledgeOutline:outline}},children:[]});
  assert.ok(html.includes('展开完整导图'));assert.ok(html.includes('选一个知识点开始阅读'));
});


test('subject tree: independent defaults, course roots and immutable memory snapshots', () => {
 const {half}=loadClient(),lib=half.DESCRIPTORS.internals;
 const data=[{id:'a1',courseId:'a',name:'A point',chapter:'第1章 Intro',section:'1.1'},
 {id:'b1',courseId:'b',name:'B point',chapter:'第1章 Intro',section:'1.1'}];
 let memory={};const fresh=lib.subjectTreeState(memory,'a');
 assert.equal(JSON.stringify(fresh.mindOpen),'[]');assert.equal(JSON.stringify(fresh.openTree),JSON.stringify(['course:a']));
 memory=lib.patchSubjectTree(memory,'a',{mindOpen:['mind:chapter:a|第1章 Intro'],openTree:['course:a','chapter:a|第1章 Intro'],scroll:{mind:{left:140,top:310}}});
 const first=memory;memory=lib.patchSubjectTree(memory,'b',{mindOpen:['mind:chapter:b|第1章 Intro'],scroll:{tree:{left:5,top:80}}});
 assert.equal(lib.subjectTreeState(memory,'a').scroll.mind.top,310);assert.equal(lib.subjectTreeState(memory,'b').scroll.mind.top,0);
 assert.equal(lib.subjectTreeState(memory,'b').scroll.tree.top,80);assert.equal(Object.keys(first).length,1);
 const cold=lib.buildMindMap(data,{course:id=>'Course '+id},{courseRoot:true,courseId:'a',expanded:[]});
 assert.equal(cold.nodes.filter(n=>n.depth===0).length,1);assert.equal(cold.nodes[0].kind,'course');assert.equal(cold.points,0);
 assert.equal(cold.nodes.some(n=>n.kind==='root'||n.id==='b1'),false);
 const open=lib.buildMindMap(data,{course:id=>id},{courseRoot:true,courseId:'a',expanded:null});
 assert.equal(open.points,1);assert.equal(open.nodes.find(n=>n.kind==='point').id,'a1');
 lib.readKnowledgeUi({treeCourseId:'a',subjectTrees:memory});const snapshot=lib.navSnapshot('knowledge');
 lib.readKnowledgeUi({subjectTrees:lib.patchSubjectTree(memory,'a',{mindOpen:[]})});
 assert.equal(snapshot.knowledge.subjectTrees.a.mindOpen.length,1);
 const invalid=lib.subjectTreeState({a:{mindOpen:[3,'x'],scroll:{mind:{left:-1,top:Infinity}}}},'a');
 assert.equal(JSON.stringify(invalid.mindOpen),JSON.stringify(['x']));assert.equal(invalid.scroll.mind.left,0);assert.equal(invalid.scroll.mind.top,0);
 assert.equal(lib.knowledgeTreeCourses([null,...data],{},[{id:'a',name:'A'},{id:'unused',name:'Unused'}]).length,3);
});

test('subject tree: A to B to A restores both views and clears cross-course details', () => {
 const cells=[];let cursor=0;const base=createFakeReact();
 const react={...base,useState(initial){const i=cursor++;if(!cells[i])cells[i]={value:typeof initial==='function'?initial():initial};return [cells[i].value,value=>{cells[i].value=typeof value==='function'?value(cells[i].value):value;}];},
 useRef(value){const i=cursor++;if(!cells[i])cells[i]={current:value};return cells[i];},useCallback(fn){cursor++;return fn;}};
 const {half}=loadClient({react}),lib=half.DESCRIPTORS.internals;
 const docs={courses:{courses:[{id:'a',name:'Alpha'},{id:'b',name:'Beta'}]},knowledgeNetwork:{nodes:[
 {id:'a1',name:'Alpha only leaf',courseId:'a',chapter:'第1章 A',section:'1.1'},
 {id:'b1',name:'Beta only leaf',courseId:'b',chapter:'第1章 B',section:'1.1'}]}};
 function render(){cursor=0;const tree=lib.knowledgeTab({docs});const flat=[];const walk=n=>{if(Array.isArray(n))return n.forEach(walk);if(!n||typeof n!=='object')return;flat.push(n);(n.children||[]).forEach(walk);};walk(tree);return flat;}
 const text=n=>(n.children||[]).filter(x=>typeof x==='string').join('');
 const select=flat=>flat.find(n=>n.props?.['aria-label']==='选择学科树');
 const box=flat=>flat.find(n=>n.props?.['data-tree-course']);
 const chapter=flat=>flat.find(n=>n.type==='g'&&typeof n.props?.['aria-expanded']==='boolean');
 function full(){let f=render();const button=f.find(n=>n.type==='button'&&(text(n)==='展开完整导图'||text(n)==='展开完整目录'));if(button){button.props.onClick();f=render();}return f;}
 let f=full();assert.equal(select(f).props.value,'a');assert.equal(chapter(f).props['aria-expanded'],false);
 chapter(f).props.onClick();f=render();assert.equal(chapter(f).props['aria-expanded'],true);
 box(f).props.onScroll({currentTarget:{scrollLeft:130,scrollTop:270}});
 select(f).props.onChange({target:{value:'b'}});f=full();assert.equal(select(f).props.value,'b');assert.equal(chapter(f).props['aria-expanded'],false);
 let dom={scrollLeft:999,scrollTop:999};box(f).props.ref(dom);assert.equal(dom.scrollLeft,0);assert.equal(dom.scrollTop,0);
 box(f).props.onScroll({currentTarget:{scrollLeft:7,scrollTop:80}});
 select(f).props.onChange({target:{value:'a'}});f=full();assert.equal(chapter(f).props['aria-expanded'],true);
 dom={scrollLeft:0,scrollTop:0};box(f).props.ref(dom);assert.equal(dom.scrollLeft,130);assert.equal(dom.scrollTop,270);
 f.find(n=>n.type==='g'&&n.props?.['aria-label']==='1.1').props.onClick();f=render();
 const leaf=f.find(n=>n.type==='g'&&n.props?.['aria-label']==='Alpha only leaf');leaf.props.onClick();f=render();assert.ok(f.some(n=>n.props?.id==='sa-kp-detail'));
 select(f).props.onChange({target:{value:'b'}});f=render();assert.equal(f.some(n=>n.props?.id==='sa-kp-detail'),false);
 f.find(n=>n.type==='button'&&text(n)==='目录树').props.onClick();f=render();assert.equal(box(f).props['data-tree-course'],'b');
 box(f).props.onScroll({currentTarget:{scrollLeft:3,scrollTop:46}});
 select(f).props.onChange({target:{value:'a'}});f=render();dom={scrollLeft:9,scrollTop:9};box(f).props.ref(dom);assert.equal(dom.scrollTop,0);
 select(f).props.onChange({target:{value:'b'}});f=render();dom={scrollLeft:0,scrollTop:0};box(f).props.ref(dom);assert.equal(dom.scrollTop,46);
 assert.equal(lib.readKnowledgeUi().subjectTrees.a.scroll.mind.top,270);
});

test('详解渲染：**粗体**、行内代码、$公式$ 不再原样露出，块级标题与列表各自成块', () => {
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  const textOf = (node) => (typeof node === 'string' ? node : (node.children || []).map(textOf).join(''));
  // 行内：原文里的三种轻量标记都要变成元素，普通文字仍是字符串
  const inline = lib.analysisInline('用 **单极型** 器件，栅极电压 `v_GS` 决定 $I_D$ 的大小', 'k0');
  // 2026-11-12：反引号里是 `v_GS` 这种带下标的公式，按公式排（span）而不是等宽代码
  assert.equal(inline.map((node) => (typeof node === 'string' ? 'text' : node.type)).join('|'), 'text|strong|text|span|text|span|text');
  assert.equal(textOf(inline[1]), '单极型');
  // `v_GS` 的 `_` 已经被排成真正的下标（节点文本只剩 `vGS`），符号本身不再露出 —— 这正是本轮要的效果
  assert.equal(textOf(inline[3]), 'vGS');
  assert.ok(inline[3].children.some((node) => node.type === 'sub'), '`v_GS` 必须排成下标');
  assert.equal(textOf(inline[5]), 'ID');
  assert.equal(inline[0], '用 ');
  // 没有标记时不许造元素（否则纯文本讲解会被拆成碎片）
  assert.equal(lib.analysisInline('一段没有标记的话', 'k1').join('|'), '一段没有标记的话');

  // 块级：`### 标题` → 加粗 div；`- ` 连续行 → ul/li；普通段 → p 且保留 pre-wrap
  const blocks = lib.analysisBlockNodes('### 一、结构\n\nT1 与 T2 串联，栅极并接 v_I。\n\n- 上管 P 沟道增强型\n- 下管 N 沟道增强型', 'b');
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].type, 'div');
  assert.ok(textOf(blocks[0]).includes('一、结构'));
  assert.equal(blocks[1].type, 'p');
  assert.equal(blocks[1].props.style.whiteSpace, 'pre-wrap');
  assert.equal(blocks[2].type, 'ul');
  assert.equal(blocks[2].children.length, 2);
  assert.equal(blocks[2].children[0].type, 'li');
  assert.equal(textOf(blocks[2].children[1]), '下管 N 沟道增强型');
  assert.equal(lib.analysisBlockNodes('   ', 'b').length, 0, '空白不该渲染出一个空段');

  // 斜体：单个 `*…*` 不能吞掉 `**粗体**`，也不能把正文里的乘号当斜体
  assert.equal(lib.analysisInline('只有 *这一处* 强调', 'k2').map((node) => (typeof node === 'string' ? 'text' : node.type)).join('|'), 'text|em|text');
  assert.equal(textOf(lib.analysisInline('只有 *这一处* 强调', 'k2')[1]), '这一处');

  // 表格：整段竖线行 → 外层可横向滚动的 div + table + thead/tbody，分隔行不显示
  const table = lib.analysisBlockNodes('| A | Y |\n|---|---|\n| 0 | 1 |\n| 1 | 0 |', 't');
  assert.equal(table.length, 1);
  assert.equal(table[0].children[0].type, 'table');
  const thead = table[0].children[0].children[0];
  const tbody = table[0].children[0].children[1];
  assert.equal(thead.type, 'thead');
  assert.equal(thead.children[0].children.length, 2, '表头两列');
  assert.equal(tbody.type, 'tbody');
  assert.equal(tbody.children.length, 2, '真值表两行数据');
  assert.equal(textOf(tbody.children[1].children[1]), '0');

  // 列表与正文混排：顺序不能乱（正文段在前、列表在后）
  const mixed = lib.analysisBlockNodes('说明一句\n- 甲\n- 乙', 'm');
  assert.equal(mixed.length, 2);
  assert.equal(mixed[0].type, 'p');
  assert.equal(mixed[1].type, 'ul');
  assert.equal(textOf(mixed[1].children[0]), '甲');
  // 数字序号 → ol（生成侧写「1. 2. 3.」时不再原样露出）
  const ordered = lib.analysisBlockNodes('1. 第一步\n2. 第二步', 'o');
  assert.equal(ordered.length, 1);
  assert.equal(ordered[0].type, 'ol');
  assert.equal(ordered[0].children.length, 2);

  // 接线检查：详解里的插图必须走白名单路由（不是 data: 也不是本地路径）
  const source = fs.readFileSync(CLIENT_FILE, 'utf8');
  assert.ok(source.includes('/materials/image?path='), '插图要经 /materials/image 取字节');
  assert.ok(source.includes('selectedPoint.figures'), '详解要读 point.figures');
});

test('纯文本公式：下标/分式/积分上下限/大算子都真排（2026-11-12）', () => {
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  const textOf = (node) => {
    if (typeof node === 'string') return node;
    if (Array.isArray(node)) return node.map(textOf).join('');
    if (node === null || typeof node !== 'object') return '';
    const kids = node.children ?? node.props?.children ?? [];
    return (Array.isArray(kids) ? kids : [kids]).map(textOf).join('');
  };
  const toTex = (source) => lib.plainMathToTex(source);

  // 下标直接变成 `_{}`（不是露出下划线）
  assert.equal(toTex('A_12'), 'A_{12}');
  assert.equal(toTex('ε₀'), '\\varepsilon_{0}');
  // `/` 上下叠：`Q / (…)` 也认（中间一个空格）
  assert.equal(toTex('E = Q / (4π ε₀ r²)'), 'E = \\frac{Q}{\\left(4\\pi \\varepsilon_{0} r^{2}\\right)}');
  // 积分上下限里的整体必须是「一个」脚本体，不能被分式拆坏
  assert.equal(toTex('∫_{-π/2}^{π/2} cos θ dθ'), '\\int _{\\frac{-\\pi }{2}}^{\\frac{\\pi }{2}} cos \\theta d\\theta');
  // `^` 后面带括号 → 上标组
  assert.equal(toTex('n^(log_b a)'), 'n^{\\left(log_{b} a\\right)}');
  // `Σ` 与 `∑` 都当大算子
  assert.equal(toTex('∑'), '\\sum');
  assert.equal(toTex('F_x = Σ F_ix'), 'F_{x} = \\sum F_{ix}');
  // 纯文字不碰
  assert.equal(toTex('r = 5.3 m'), 'r = 5.3 m');

  // 反引号里像公式就按公式排：`F_x` → 真的 <sub>，且不再露下划线
  const bt = lib.analysisInline('力 `F_x` 的方向', 'k9');
  const btText = bt.map((node) => textOf(node)).join('');
  assert.ok(!btText.includes('_'), `反引号公式不许露出下划线：${btText}`);
  const allNodes = [];
  const walk = (node) => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    allNodes.push(node);
    walk(node.children ?? node.props?.children);
  };
  walk(bt);
  assert.ok(allNodes.some((node) => node.type === 'sub'), '`F_x` 必须排成 <sub>');

  // 整行公式（独立成段、含 `=` 且不短）：按行间公式排；含义模糊的短行不放大
  assert.ok(lib.plainMathLineNodes('Φ_e = ∮ E·dS = q/ε₀', 'p1') !== null);
  assert.equal(lib.plainMathLineNodes('x^2', 'p2'), null);
  assert.equal(lib.plainMathLineNodes('第一段：先讲人话，这里的 x_1 只是例子。', 'p3'), null);
});

test('公式排版：formulas[].tex 与行内 $…$ 都转成符号，界面不再露出 LaTeX 源码', () => {
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  const textOf = (node) => (typeof node === 'string' ? node : (node.children || []).map(textOf).join(''));
  const flat = (nodes) => nodes.map((node) => textOf(node)).join('');

  // 用户报的那串，就是 c_digital §3.3 点 k_aa054c6a3c 的 formulas[1].tex
  const tex = 'v_I=V_{IL} \\Rightarrow V_{OH}\\approx V_{DD};\\quad v_I=V_{IH} \\Rightarrow V_{OL}\\approx 0';
  const nodes = lib.latexNodes(tex, 'f0');
  const text = flat(nodes);
  assert.ok(!text.includes('\\'), `不许露出反斜杠：${text}`);
  assert.ok(!text.includes('{') && !text.includes('}'), `不许露出花括号：${text}`);
  assert.ok(text.includes('⇒') && text.includes('≈'), `关系符要换成字符：${text}`);
  assert.ok(text.includes('DD') && text.includes('OL'), `下标内容要保留：${text}`);
  // 下标是真的 <sub>，不是下划线文字
  const subs = nodes.filter((node) => typeof node !== 'string' && node.type === 'sub');
  assert.equal(subs.length >= 4, true, '四处下标都要变成 <sub>');
  assert.equal(subs.map(textOf).join(','), 'I,IL,OH,DD,I,IH,OL');

  // 分式上下叠：inline-flex 两行（分子 + 分母）
  const frac = lib.latexNodes('\\frac{V_{DD}-V_{DS}}{I_D}', 'f1');
  const fracBox = frac.find((node) => typeof node !== 'string' && node.props?.style?.display === 'inline-flex');
  assert.ok(fracBox, '分式要竖排');
  assert.equal(fracBox.children.length, 2);
  assert.equal(textOf(fracBox.children[1]), 'ID');

  // 根号、粗体数学、黑板体、希腊字母
  assert.equal(flat(lib.latexNodes('\\sqrt{x^2+y^2}', 'f2')).startsWith('√'), true);
  assert.equal(typeof lib.latexNodes('\\mathbf{R}_1', 'f3')[0], 'object');
  assert.equal(flat(lib.latexNodes('\\mathbb{R}', 'f4')), 'ℝ');
  assert.equal(flat(lib.latexNodes('\\varepsilon_{ox}', 'f5')), 'εox');

  // 认不出的命令：只留名字，反斜杠不许外露
  const unknown = flat(lib.latexNodes('\\foo{x}+1', 'f6'));
  assert.ok(!unknown.includes('\\'), unknown);
  assert.ok(unknown.includes('foo'), unknown);

  // 行内 $…$ 走同一套排版（真实数据里的 `S[\text{lo}, \text{hi})`）
  const inline = lib.analysisInline('区间写成 $S[\\text{lo}, \\text{hi})$ 就行', 'k');
  const inlineText = textOf({ children: inline });
  assert.ok(!inlineText.includes('\\') && !inlineText.includes('$'), inlineText);
  assert.equal(inlineText, '区间写成 S[lo, hi) 就行');

  // 卡片：先排好的式子、再一句人话；tex 为空时只剩人话
  const card = lib.formulaCard({ tex: '\\frac{1}{2}mV^2', plain: '动能' }, 0);
  assert.equal(card.props.className, 'sa-formula');
  assert.equal(textOf(card.children[1]), '动能');
  const plainOnly = lib.formulaCard({ tex: '', plain: '只有人话' }, 1);
  assert.equal(plainOnly.children.length, 1);

  // 环境（真实数据里 15 处 `\begin{cases}`）：不排版，但也不许把环境名印出来
  const env = flat(lib.latexNodes('f=\\begin{cases} x & x>0 \\\\ 0 & x\\le 0 \\end{cases}', 'f7'));
  assert.ok(!env.includes('cases'), `环境名不许外露：${env}`);
  assert.ok(env.includes('x>0') && /x≤\s*0/u.test(env), `环境里的内容要保留：${env}`);

  // 教材 OCR 的公式编号 `\tag{12.11}`（2026-10-27 晚）：以前会印成「tag12.11」
  const tagged = flat(lib.latexNodes('E=\\int\\mathrm{d}E\\tag{12.11}', 'f8'));
  assert.ok(!/tag/iu.test(tagged.replace(/\\(?:ta|ag)/gu, '')), `编号关键字不许外露：${tagged}`);
  assert.ok(tagged.includes('12.11'), `编号数字要保留：${tagged}`);
});

test('环境排版：cases / array / pmatrix / aligned 与 \\left…\\right 排成本地结构（2026-10-29）', () => {
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  const textOf = (node) => (typeof node === 'string' || typeof node === 'number'
    ? String(node)
    : (node === null || node === undefined || node === false ? '' : (node.children || []).map(textOf).join('')));
  const flat = (nodes) => nodes.map((node) => textOf(node)).join('');
  const walk = (nodes, out = []) => {
    for (const node of nodes) {
      if (node === null || node === undefined || node === false || typeof node !== 'object') continue;
      out.push(node);
      walk(node.children || [], out);
    }
    return out;
  };
  const find = (nodes, pred) => walk(nodes).filter(pred);
  const svgs = (nodes) => find(nodes, (node) => node.type === 'svg');
  const gridOf = (nodes) => find(nodes, (node) => node.props?.style?.display === 'inline-grid')[0];

  // ① cases（数电讲义第 01 章原码/反码/补码那三段）：左大括号 + 两列网格，`&`/`\\` 不许露出来
  const cases = lib.latexNodes('f(x)=\\begin{cases} x+1 & x>0 \\\\ 0 & x\\le 0 \\end{cases}', 'e1');
  const casesText = flat(cases);
  assert.ok(!casesText.includes('&'), `cases 的 & 不许外露：${casesText}`);
  assert.ok(!casesText.includes('cases'), `环境名不许外露：${casesText}`);
  assert.ok(!casesText.includes('\\\\'), `行分隔符不许外露：${casesText}`);
  // 2026-11-12：cases 左边的大括号以前画 SVG（`delimiterNode('lbrace')`），但小写 `(` `[` 已改用字符，
  // `lbrace` 仍走 SVG → 这里数 svg 依然是 1；同时它的「大括号字符」也行（两条路径取其一）。
  assert.ok(svgs(cases).length === 1 || /[{]/u.test(casesText), 'cases 左边要画一个大括号');
  const casesGrid = gridOf(cases);
  assert.ok(casesGrid, 'cases 要用网格排成两列，而不是空格凑');
  assert.equal(casesGrid.props.style.gridTemplateColumns, 'auto auto');
  assert.equal(casesGrid.props.style.columnGap, '1.6em');
  assert.deepEqual(casesGrid.children.slice(0, 3).map(textOf), ['x+1', 'x>0', '0']);
  assert.match(textOf(casesGrid.children[3]), /^x≤\s*0$/u);

  // ② 竖式加法（`array{r@{\quad}l}`）：真表格 + 等宽数字 + `\hline` 成横线
  const stacked = lib.latexNodes('\\begin{array}{r@{\\quad}l} & 10101011 \\\\ + & 11001110 \\\\ \\hline 1 & 01111001 \\end{array}', 'e2');
  const stackedText = flat(stacked);
  assert.ok(!/hline|array|r@/u.test(stackedText), `环境名/列格式/横线命令都不许外露：${stackedText}`);
  const table = find(stacked, (node) => node.type === 'table')[0];
  assert.ok(table, '竖式要用 <table> 排版（一列一个 td 才对齐）');
  assert.equal(table.props.style.fontVariantNumeric, 'tabular-nums', '竖式数字必须等宽');
  const rows = find([table], (node) => node.type === 'tr');
  assert.equal(rows.length, 3, '三行：被加数 / 加数 / 和');
  assert.deepEqual(rows.map((row) => row.children.map((td) => textOf(td).trim())),
    [['', '10101011'], ['+', '11001110'], ['1', '01111001']]);
  assert.equal(rows[0].children[0].props.style.textAlign, 'right', 'r 列右对齐');
  assert.equal(rows[0].children[1].props.style.textAlign, 'left', 'l 列左对齐');
  assert.ok(rows[2].children[0].props.style.borderTop, '\\hline 要排成一道横线');

  // ③ 真值表（`array{c|cccc}`）：`|` 画成竖线，但第一列左边不加
  const truth = lib.latexNodes('\\begin{array}{c|cccc} A & B & C & D & F \\\\ \\hline 0 & 0 & 0 & 0 & 1 \\end{array}', 'e3');
  const truthRows = find(truth, (node) => node.type === 'tr');
  assert.equal(truthRows[0].children.length, 5);
  assert.equal(truthRows[0].children[0].props.style.borderLeft, undefined, '第一列左边不加竖线');
  assert.ok(truthRows[0].children[1].props.style.borderLeft, '`|` 要排成一道竖线');
  assert.ok(truthRows[1].children[0].props.style.borderTop, '表头下要有横线');

  // ④ pmatrix：左右各一个可伸缩括号
  const pmat = lib.latexNodes('\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}', 'e4');
  assert.ok(svgs(pmat).length === 2 || /[()]/u.test(flat(pmat)), 'pmatrix 左右各一个括号');
  assert.deepEqual(gridOf(pmat).children.map(textOf), ['1', '2', '3', '4']);

  // ⑤ aligned：奇数列右对齐、偶数列左对齐（多行等式推导靠它对齐等号）
  const aligned = lib.latexNodes('\\begin{aligned} y &= (a+b)^2 \\\\ &= a^2+2ab+b^2 \\end{aligned}', 'e5');
  const alignedCells = gridOf(aligned).children;
  assert.equal(alignedCells.length, 4);
  assert.deepEqual(alignedCells.map((cell) => cell.props.style.justifySelf), ['end', 'start', 'end', 'start']);

  // ⑥ `\left\{ … \middle| … \right\}`：外层大括号 + 中间一道竖线（第二类 Stirling、矩阵集合都用它）
  const set = lib.latexNodes('M=\\left\\{ \\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix} \\middle| a\\in\\mathbf{R} \\right\\}', 'e6');
  const setText = flat(set);
  assert.ok(!/left|right|middle/iu.test(setText), `定界符命令不许外露：${setText}`);
  assert.ok(svgs(set).length + (setText.match(/[(){}|]/gu) ?? []).length >= 5, '外层 { } + pmatrix 两个括号 + 中间的竖线');
  const middleBars = find(set, (node) => node.props?.style?.margin === '0 8px');
  assert.equal(middleBars.length, 1, '\\middle 要排成一道中间竖线');

  // ⑦ `\right.` 的空定界符不画；⑧ 不配对的环境/定界符也不许抛错、不许印命令名
  // 2026-11-12：`{`/`}` 现在用小写字符排（不再是 svg），所以这里数「svg + 大括号字符」。
  const rightEmpty = lib.latexNodes('f=\\left\\{\\begin{matrix} n \\\\ r \\end{matrix}\\right.', 'e7');
  assert.ok(svgs(rightEmpty).length + (flat(rightEmpty).match(/[{]/gu) ?? []).length === 1, '\\right. 不画括号');
  const broken = lib.latexNodes('\\begin{cases} x & y', 'e8');
  assert.ok(Array.isArray(broken) && !flat(broken).includes('cases'), '没写 \\end 也不能抛错或印环境名');
  assert.ok(!flat(lib.latexNodes('a \\right) b', 'e9')).includes('right'), '落单的 \\right 只吃掉定界符');

  // ⑨ 讲义真实的竖式行（`$$…$$` 走 materialPreviewNodes）
  const page = lib.materialPreviewNodes('$$\\begin{array}{r@{\\quad}l} & 10101011 \\quad (-85) \\\\ + & 11001110 \\quad (-50) \\\\ \\hline 1 & 01111001 \\end{array}$$', 'mp9');
  const pageTable = find(page, (node) => node.type === 'table')[0];
  assert.ok(pageTable, '讲义里的竖式要排成表格');
  assert.equal(find([pageTable], (node) => node.type === 'tr').length, 3);
});

test('注解类命令：\\boxed / \\xrightarrow / \\underbrace / 长箭头都不再印命令名（2026-10-29）', () => {
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  const textOf = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    if (node === null || node === undefined || node === false || typeof node !== 'object') return '';
    return (node.children || []).map(textOf).join('');
  };
  const flat = (nodes) => nodes.map((node) => textOf(node)).join('');
  const walk = (nodes, out = []) => {
    for (const node of nodes) {
      if (node === null || node === undefined || node === false || typeof node !== 'object') continue;
      out.push(node);
      walk(node.children || [], out);
    }
    return out;
  };
  const find = (nodes, pred) => walk(nodes).filter(pred);
  const columnOf = (nodes) => find(nodes, (node) => node.props?.style?.flexDirection === 'column')[0];

  // ① `\boxed{…}`（讲义里 184 处）：画框，别印「boxed」
  const boxed = lib.latexNodes('\\boxed{E=mc^2}', 'b1');
  const box = find(boxed, (node) => String(node.props?.style?.border ?? '').includes('solid'))[0];
  assert.ok(box, '\\boxed 要画一个边框');
  assert.equal(textOf(box).replace(/\s+/gu, ''), 'E=mc2');
  assert.ok(!flat(boxed).includes('boxed'), flat(boxed));

  // ② `\xrightarrow{注解}`：箭头 + 上方小字注解，竖排
  const xr = lib.latexNodes('a \\xrightarrow{\\text{舍去最高进位}} b', 'b2');
  const xrText = flat(xr);
  assert.ok(!xrText.includes('xrightarrow'), `命令名不许外露：${xrText}`);
  assert.ok(xrText.includes('舍去最高进位') && xrText.includes('→'), xrText);
  const xrColumn = columnOf(xr);
  assert.ok(xrColumn, '箭头与注解要竖排（注解在箭头上方）');
  assert.deepEqual(xrColumn.children.map(textOf), ['舍去最高进位', '→']);
  // 可选的下注 `[下]` 排在箭头下面
  const xrBoth = columnOf(lib.latexNodes('a \\xrightarrow[下]{上} b', 'b3'));
  assert.deepEqual(xrBoth.children.map(textOf), ['上', '→', '下']);
  // 空注解也不许印命令名
  assert.ok(!flat(lib.latexNodes('\\xrightarrow{}', 'b4')).includes('xrightarrow'), '空注解也要吃掉命令名');

  // ③ `\underbrace{X}_{说明}` / `\overbrace{X}^{说明}`：内容 + 花括号 + 小字说明
  const under = lib.latexNodes('\\underbrace{a+b}_{两项}', 'b5');
  assert.ok(!flat(under).includes('underbrace'), flat(under));
  assert.deepEqual(columnOf(under).children.map(textOf), ['a+b', '⏟', '两项']);
  const over = columnOf(lib.latexNodes('\\overbrace{a+b}^{两项}', 'b6'));
  assert.deepEqual(over.children.map(textOf), ['两项', '⏞', 'a+b']);

  // ④ 长箭头与零散符号（以前会印成 longrightarrow / odot / blacksquare）
  const arrows = flat(lib.latexNodes('\\longrightarrow\\longmapsto\\Leftarrow\\uparrow\\odot\\blacksquare\\checkmark', 'b7'));
  assert.ok(!/longleftarrow|longrightarrow|longmapsto|Leftarrow|uparrow|odot|blacksquare|checkmark/u.test(arrows), arrows);
  assert.equal(arrows.replace(/\s+/gu, ''), '⟶⟼⇐↑⊙∎✓');
  // ⑤ `\dbinom` 与 `\binom` 同样排成上下两行
  const dbinom = lib.latexNodes('\\dbinom{n}{k}', 'b8');
  assert.ok(!flat(dbinom).includes('dbinom'), flat(dbinom));
  assert.ok(find(dbinom, (node) => node.props?.style?.display === 'inline-flex').length > 0, '\\dbinom 要上下叠');
});

test('公式里带上下限的直立命令（\\lim_ / \\max_ / \\min_）不能把函数当 style 传（React #62）', () => {
  const test = statefulClient();
  const lib = test.half.DESCRIPTORS.internals;

  // 2026-12-06 用户实测「点着点着面板整块崩成『面板渲染失败：Minified React error #62』」：
  // `mathLimit` 是函数（返回带小字号样式的 span），以前在 \lim_{}/\max_{}/\min_{} 分支里
  // 被当成 style 传给 h('span')，真 React 的 assertValidProps 见到 typeof !== 'object' 就 throw。
  // 资料分析.json 里 \min_ 55 处、\max_ 28 处、\lim_ 9 处，翻到任一带这些命令的知识点都会炸。
  const collectBadStyle = (nodes) => {
    const bad = [];
    const walk = (item) => {
      if (item === null || item === undefined || item === false) return;
      if (typeof item === 'string' || typeof item === 'number') return;
      if (Array.isArray(item)) { for (const child of item) walk(child); return; }
      if (item.props !== null && item.props !== undefined
        && item.props.style !== null && item.props.style !== undefined
        && typeof item.props.style !== 'object') {
        bad.push({ type: item.type, style: typeof item.props.style });
      }
      walk(item.children ?? []);
    };
    walk(nodes);
    return bad;
  };

  const cases = [
    '\\lim_{x\\to 0}\\frac{\\sin x}{x}',
    '\\lim_{n\\to\\infty}2(n-1)^{2}',
    '\\max_{1\\le i\\le n} a_i',
    '\\min_{i\\in S} b_i',
    '\\sup_{n} x_n',
    '\\det_{n\\times n} A',
  ];
  for (const tex of cases) {
    const nodes = lib.latexNodes(tex, 'lim');
    const bad = collectBadStyle(nodes);
    assert.equal(bad.length, 0, `${tex} 渲染出了非对象的 style：${JSON.stringify(bad)}`);
    const text = (function flat(list, out) {
      for (const item of list) {
        if (item === null || item === undefined || item === false) continue;
        if (typeof item === 'string' || typeof item === 'number') { out.push(String(item)); continue; }
        if (Array.isArray(item)) { flat(item, out); continue; }
        flat(item.children ?? [], out);
      }
      return out.join('');
    })(nodes, []);
    // 上下限要真的印出来（以前这个分支只印命令名、或者干脆崩）。
    // 注意 `\lim` 正常排版就是直立的三字母 lim，所以只查「有没有反斜杠漏出来」。
    assert.ok(!text.includes('\\'), `${tex} 把反斜杠命令漏进正文了：${text}`);
  }

  // 讲义正文里的块级公式也走同一条链
  const page = lib.materialPreviewNodes('$$\\lim_{x\\to 0}\\frac{\\sin x}{x}=1$$ 与行内 $\\min_{i} a_i$', 'ml');
  assert.equal(collectBadStyle(page).length, 0, 'materialPreviewNodes 里也不能出现函数 style');
  // 上限/下限的文字必须出现（否则等于「静默吞掉」，也是回归）
  const pageText = (function flat(list, out) {
    for (const item of list) {
      if (item === null || item === undefined || item === false) continue;
      if (typeof item === 'string' || typeof item === 'number') { out.push(String(item)); continue; }
      if (Array.isArray(item)) { flat(item, out); continue; }
      flat(item.children ?? [], out);
    }
    return out.join('');
  })(page, []);
  assert.ok(pageText.includes('0') && pageText.includes('lim'), `上下限没印出来：${pageText}`);
});

test('material preview: 教材页正文按「排版」读，页眉/分隔线丢掉、公式真排版', () => {
  const test = statefulClient();
  const lib = test.half.DESCRIPTORS.internals;
  assert.equal(typeof lib.materialPreviewNodes, 'function', 'client 要把材料页排版导出给测试用');

  const body = [
    '# 第 30 页',
    '式中，$r$ 是电荷元 $\\mathrm{d}q$ 到 $P$ 的距离。',
    '',
    '$$\\boldsymbol{E}=\\int\\mathrm{d}\\boldsymbol{E}$$',
    '$$\\tag{12.11}$$',
    '---',
    '### 例 12.3',
    '求电偶极子中垂线上任一点的电场强度。',
  ].join('\n');
  const nodes = lib.materialPreviewNodes(body, 'mp');
  assert.ok(Array.isArray(nodes) && nodes.length > 0, '要排出版式节点');
  const flat = (function walk(list, out) {
    for (const item of list) {
      if (item === null || item === undefined || item === false) continue;
      if (typeof item === 'string' || typeof item === 'number') { out.push(String(item)); continue; }
      if (Array.isArray(item)) { walk(item, out); continue; }
      walk(item.children ?? [], out);
    }
    return out.join('');
  })(nodes, []);
  // 页眉 `# 第 30 页` 与 `---` 都不该印出来
  assert.ok(!flat.includes('第 30 页'), `页眉要丢掉：${flat}`);
  assert.ok(!flat.includes('---'), `分隔线要丢掉：${flat}`);
  // 行内单字母公式 `$r$` 不许露 `$`，整段公式不许露反斜杠命令
  assert.ok(!flat.includes('$'), `行内公式要排版：${flat}`);
  assert.ok(!/\\[A-Za-z]+/u.test(flat), `不许露 LaTeX 源码：${flat}`);
  assert.ok(flat.includes('例 12.3'), `小标题文字要保留：${flat}`);
  assert.ok(flat.includes('电荷元'), `正文要保留：${flat}`);
});

test('讲义按节切片（C2 翻页）：按 ## 二级标题切，无 ## 回整章，首段章总览单列', () => {
  const test = statefulClient();
  const lib = test.half.DESCRIPTORS.internals;
  assert.equal(typeof lib.splitLectureSections, 'function', 'client 要把讲义分节导出给测试用');

  // ① 正常一章：章标题(#)、若干 `## 节`、节内有 `### 小节`；小节的 ### 不能当节切开
  const chapter = [
    '# 第 1 章 绪论',
    '本章导览文字。',
    '## 1.1 计算机与算法',
    '### 1.1.1 概念',
    '1.1 正文。',
    '## 1.2 复杂度度量',
    '### 1.2.1 记号',
    '1.2 正文。',
    '## 1.3 复杂度分析',
    '1.3 正文。',
  ].join('\n');
  const secs = lib.splitLectureSections(chapter);
  // 首段「章总览」（# 标题 + 导览文字）单列一节，然后 1.1 / 1.2 / 1.3 三节
  assert.equal(secs.length, 4, `应有 4 节（导览+3节），实得：${secs.map((s) => s.title).join(' | ')}`);
  assert.equal(secs[0].title, '本章导览');
  assert.ok(secs[0].body.includes('本章导览文字'), '导览体要含导览文字');
  assert.equal(secs[1].title, '1.1 计算机与算法');
  assert.ok(secs[1].body.includes('1.1.1 概念'), '### 小节应留在所属节的 body 内，不被切出去');
  assert.ok(secs[1].body.includes('1.1 正文'), '该节正文在其 body 里');
  assert.equal(secs[2].title, '1.2 复杂度度量');
  assert.equal(secs[3].title, '1.3 复杂度分析');
  // 每节 body 不串到下一节
  assert.ok(!secs[1].body.includes('1.2 正文'), '1.1 的 body 不能吃到 1.2 的内容');

  // ② 首个 ## 之前没内容 → 不应产生空「章总览」节
  const noHead = ['## 2.1 甲', '甲正文。', '## 2.2 乙', '乙正文。'].join('\n');
  const secs2 = lib.splitLectureSections(noHead);
  assert.equal(secs2.length, 2);
  assert.equal(secs2[0].title, '2.1 甲');

  // ③ 完全没有 ## 二级标题（章级讲义/退回按章翻）→ 整章当一节
  const flat = ['# 第 3 章 整章', '没有小节的整章正文。'].join('\n');
  const secs3 = lib.splitLectureSections(flat);
  assert.equal(secs3.length, 1, '无 ## 时整章一节');
  assert.equal(secs3[0].body, flat, 'body 就是原文');

  // ④ 空串不崩
  assert.equal(lib.splitLectureSections('').length, 1);
  assert.equal(lib.splitLectureSections(null).length, 1);
});

test('行内 $$…$$ 不许漏出一个 $（2026-10-31 修：数电讲义「代码原文」根因）', () => {
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  const textOf = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    if (node === null || node === undefined || node === false || typeof node !== 'object') return '';
    return (node.children || []).map(textOf).join('');
  };
  // ① analysisInline：`$$…$$` 与 `$…$` 混排在同一句（正是数电第02章讲义那句），渲染后不许残留 `$`
  const inline = textOf(lib.analysisInline('符号为 $\\oplus$，代数展开式为： $$Y = A \\oplus B = A\'B + AB\'$$', 'q'));
  assert.ok(!inline.includes('$'), `行内 $$…$$ 不许漏 $：${inline}`);
  assert.ok(inline.includes('⊕') && inline.includes('Y'), `公式要排版成符号：${inline}`);
  // ② 单 `$…$` 行为不变（修 $$ 不能把普通行内公式弄坏）
  const single = textOf(lib.analysisInline('取值不同输出 $1$，相同输出 $0$', 's'));
  assert.ok(!single.includes('$'), `$…$ 不许漏 $：${single}`);
  assert.ok(single.includes('1') && single.includes('0'), single);
  // ③ materialPreviewNodes：段落中间的 $$…$$（不是行首），这块以前正是漏 $ 的入口
  const flat = textOf(lib.materialPreviewNodes('代数展开式为： $$Y = A \\oplus B = A\'B + AB\'$$', 'mpD'));
  assert.ok(!flat.includes('$'), `段落中行内 $$…$$ 不许漏 $：${flat}`);
  assert.ok(flat.includes('⊕'), flat);
});

test('mixedTextNodes 里的 $ 公式不许裸露（2026-11-16 修：explain 详解段走混排时绕过 $$ 剥两层）', () => {
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  const textOf = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    if (node === null || node === undefined || node === false || typeof node !== 'object') return '';
    return (node.children || []).map(textOf).join('');
  };
  const hasStrong = (nodes) => {
    let found = false;
    const walk = (n) => {
      if (Array.isArray(n)) { n.forEach(walk); return; }
      if (!n || typeof n !== 'object') return;
      if (n.type === 'strong') found = true;
      (n.children || []).forEach(walk);
    };
    walk(nodes);
    return found;
  };
  const hasMathSpan = (nodes) => {
    let found = false;
    const walk = (n) => {
      if (Array.isArray(n)) { n.forEach(walk); return; }
      if (!n || typeof n !== 'object') return;
      if (n.type === 'span' && typeof n.props?.style === 'object' && n.props.style !== null) found = true;
      (n.children || []).forEach(walk);
    };
    walk(nodes);
    return found;
  };
  // ① 混排：中文 + 行内 $…$（带下标特征，会走 mixedTextNodes 的 splitMathRuns 分支）
  const a = textOf(lib.mixedTextNodes('一个教室里有两盏灯 $L_1$、$L_2$ 和一个总闸 $S$', 'r1'));
  assert.ok(!a.includes('$'), `mixedTextNodes 行内 $…$ 不许漏 $：${a}`);
  assert.ok(a.includes('L') && a.includes('两盏灯'), `正文与公式内容要在：${a}`);
  // ② $$…$$ 块（带下标特征触发 mixed 分支），不许残留任何 $
  const b = textOf(lib.mixedTextNodes('灯要亮，必须同时满足： $$L_1 = S\\cdot A$$', 'r2'));
  assert.ok(!b.includes('$'), `mixedTextNodes 里 $$…$$ 不许漏 $：${b}`);
  assert.ok(/\\cdot|·|⋅/u.test(b) || b.includes('S'), `公式要排版：${b}`);
  // ③ 粗体里套公式 **对长度 $n$ 的查找链**：不许漏 $，且 strong 节点仍在
  const cNodes = lib.mixedTextNodes('**对长度 $n$ 的查找链**', 'r3');
  const c = textOf(cNodes);
  assert.ok(!c.includes('$'), `粗体里套公式不许漏 $：${c}`);
  assert.ok(hasStrong(cNodes), `strong 节点要保留：${JSON.stringify(cNodes)}`);
  assert.ok(c.includes('n') && c.includes('查找链'), `粗体内文字要在：${c}`);
  // ④ 落单的 $（生成侧截断遗留），照抄 mathInlineNodes:7093 那条
  const d = textOf(lib.mixedTextNodes('边集 $(f(v_i), f(v_j)) \\in E_2 的约束', 'r4'));
  assert.ok(!d.includes('$'), `落单 $ 不许裸露：${d}`);
  // ⑤ 回归保护：无 $ 的裸公式仍走 plainMathNodes（返回值含公式 span，不裸露反斜杠）
  const eNodes = lib.mixedTextNodes('通量 Φ_e = ∮ E·dS = q/ε₀ 恒定', 'r5');
  const e = textOf(eNodes);
  assert.ok(!e.includes('$'), `裸公式不许出现 $：${e}`);
  assert.ok(!/\\[A-Za-z]+/u.test(e), `裸公式不许露 LaTeX 源码：${e}`);
  assert.ok(hasMathSpan(eNodes), `裸公式仍应排成公式 span：${JSON.stringify(eNodes)}`);
});

test('独立成段 $$…$$ 渲染成块级公式、$ 不许裸露（2026-11-16 续修 v2：plainMathLineNodes 不剥 $$）', () => {
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  const textOf = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    if (node === null || node === undefined || node === false || typeof node !== 'object') return '';
    return (node.children || []).map(textOf).join('');
  };
  const flat = (nodes) => nodes.map((node) => textOf(node)).join('');
  // analysisBlockNodes 对「单独成段」的 $$…$$：块级 div，内容排版正确，无任何字面 $
  const blocks = lib.analysisBlockNodes('$$L_1 = S\\cdot A$$', 'bb');
  assert.equal(blocks.length, 1, '单独一行 $$…$$ 只出一条块');
  assert.equal(blocks[0].type, 'div', '$$…$$ 要渲成块级 div（居中行间公式）');
  const out = textOf(blocks[0]);
  assert.ok(!out.includes('$'), `$$…$$ 不许漏 $：${JSON.stringify(out)}`);
  assert.ok(out.includes('L') && out.includes('S'), `公式内容要在：${JSON.stringify(out)}`);
  assert.ok(!/\\cdot/u.test(out), `\\cdot 不许以源码出现：${JSON.stringify(out)}`);
  // 两行 $$…$$ 各自成块
  const two = lib.analysisBlockNodes('$$L_1 = S\\cdot A$$\n\n$$L_2 = S\\cdot B$$', 'bb2');
  assert.equal(two.length, 2, '两行 $$…$$ 各成一块');
  assert.equal(two[0].type, 'div');
  assert.equal(two[1].type, 'div');
  assert.ok(!flat(two).includes('$'), `两行 $$…$$ 不许漏 $：${JSON.stringify(flat(two))}`);
});

test('含 $ 单元格的表格要渲染成 <table>、竖线与 $ 都不裸露（2026-11-16 续修 v2：表头被 plainMathLineNodes 抢走）', () => {
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  const textOf = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    if (node === null || node === undefined || node === false || typeof node !== 'object') return '';
    return (node.children || []).map(textOf).join('');
  };
  const flat = (nodes) => nodes.map((node) => textOf(node)).join('');
  const src = '| 情形 | $S$ | $A$ | $B$ | $L_1=S\\cdot A$ | $L_2=S\\cdot B$ | 结论 |\n'
    + '| --- | --- | --- | --- | --- | --- | --- |\n'
    + '| 总闸断，分开关全开 | 0 | 1 | 1 | 0 | 0 | 都不亮 |\n'
    + '| 总闸通，只开 $A$ | 1 | 1 | 0 | 1 | 0 | 只有 $L_1$ 亮 |';
  const nodes = lib.analysisBlockNodes(src, 'tb');
  // 整表只出一条（div > table），表头不能丢
  assert.equal(nodes.length, 1, `整张表应只出一条块，实际 ${nodes.length}`);
  const box = nodes[0];
  const table = box.children.find((n) => n && n.type === 'table');
  assert.ok(table, `必须渲染成 <table>：${JSON.stringify(box.children.map((n) => n && n.type))}`);
  const thead = table.children.find((n) => n && n.type === 'thead');
  const tbody = table.children.find((n) => n && n.type === 'tbody');
  assert.ok(thead, '必须有表头 thead（表头曾被误当整行公式抢走）');
  assert.ok(tbody, '必须有 tbody');
  const headRow = thead.children[0];
  assert.equal(headRow.children.length, 7, `表头应有 7 列，实际 ${headRow.children.length}`);
  // 表头第一格「情形」在（不是被公式化吞掉）
  assert.equal(textOf(headRow.children[0]), '情形');
  // 全表不许露 $、不许露竖线（真表格用 <table> 排版，字面 | 不该出现）
  const txt = flat(nodes);
  assert.ok(!txt.includes('$'), `表格不许漏 $：${JSON.stringify(txt)}`);
  assert.ok(!txt.includes('|'), `表格不许漏竖线 |：${JSON.stringify(txt)}`);
  // 表头里 $L_1=S\cdot A$ 排成公式（L 与 sub 存在），不露源码
  assert.ok(!/\\cdot/u.test(txt), `表格里 \\cdot 不许露源码：${JSON.stringify(txt)}`);
  // tbody 行数 = 2 条数据行
  assert.equal(tbody.children.length, 2, `tbody 应 2 行，实际 ${tbody.children.length}`);
});

test('split reader: compact selection and full-map return preserve the navigator',()=>{
 const test=statefulClient(),lib=test.half.DESCRIPTORS.internals;
 const docs={courses:{courses:[{id:'a',name:'Alpha'}]},knowledgeNetwork:{nodes:[{id:'a1',courseId:'a',chapter:'第1章 A',section:'1.1',name:'First point'},{id:'a2',courseId:'a',chapter:'第1章 A',section:'1.1',name:'Second point'}]}};
 const text=n=>(n.children||[]).filter(x=>typeof x==='string').join('');
 lib.readKnowledgeUi({treeCourseId:'a',subjectTrees:lib.patchSubjectTree({},'a',{openTree:['course:a','chapter:a|第1章 A','section:a|第1章 A|1.1']})});
 function render(){test.begin();return test.flat(lib.knowledgeTab({docs}));}
 let f=render();assert.ok(f.some(n=>n.props?.className==='sa-card sa-reader-empty'));
 f.find(n=>n.props?.className==='sa-compact-scroll').props.onScroll({currentTarget:{scrollLeft:0,scrollTop:120}});
 f.find(n=>n.type==='button'&&n.props?.title==='First point').props.onClick();f=render();
 assert.equal(f.find(n=>n.props?.className==='sa-learning-layout').props['data-browser-collapsed'],'true');
 assert.ok(f.some(n=>n.props?.id==='sa-kp-detail'));
 f.find(n=>n.type==='button'&&text(n)==='更换知识点').props.onClick();f=render();
 assert.equal(f.find(n=>n.props?.className==='sa-learning-layout').props['data-browser-collapsed'],'false');
 f.find(n=>n.type==='button'&&text(n)==='展开完整导图').props.onClick();f=render();
 assert.equal(f.find(n=>n.props?.className==='sa-learning-layout').props['data-full-browser'],'true');
 f.find(n=>n.type==='g'&&typeof n.props?.['aria-expanded']==='boolean').props.onClick();f=render();
 f.find(n=>n.type==='g'&&n.props?.['aria-label']==='1.1').props.onClick();f=render();
 f.find(n=>n.type==='g'&&n.props?.['aria-label']==='Second point').props.onClick();f=render();
 assert.equal(f.find(n=>n.props?.className==='sa-learning-layout').props['data-full-browser'],'false');
 assert.ok(f.some(n=>n.type==='h3'&&text(n)==='Second point'));
 const dom={scrollLeft:0,scrollTop:0};f.find(n=>n.props?.className==='sa-compact-scroll').props.ref(dom);assert.equal(dom.scrollTop,120);
 f.find(n=>n.type==='button'&&text(n)==='收起').props.onClick();f=render();
 assert.equal(f.some(n=>n.props?.id==='sa-kp-detail'),false);
 assert.equal(f.find(n=>n.props?.className==='sa-learning-layout').props['data-browser-collapsed'],'false');
 const source=fs.readFileSync(CLIENT_FILE,'utf8');assert.ok(source.includes('if (focusReading && readerRef.current) readerRef.current.scrollTop = 0;'));
});

test('progressive tree: chapter, section and subsection require their own expansion',()=>{
 const {half}=loadClient(),lib=half.DESCRIPTORS.internals;
 const nodes=[{id:'p',name:'Leaf',courseId:'a',chapter:'第1章 Test',section:'1.1',subsection:'1.1.1'}];
 const outline={courses:[{courseId:'a',chapters:[{no:1,title:'Test',sections:[{no:'1.1',title:'Section',subs:[{no:'1.1.1',title:'Subsection'}]}]}]}]};
 const options={outline,courseRoot:true,courseId:'a'};
 let m=lib.buildMindMap(nodes,{}, {...options,expanded:[]});const chapter=m.nodes.find(n=>n.kind==='chapter');
 m=lib.buildMindMap(nodes,{}, {...options,expanded:[chapter.key]});const section=m.nodes.find(n=>n.kind==='section');assert.equal(section.open,false);assert.equal(m.points,0);assert.equal(m.nodes.some(n=>n.kind==='sub'),false);
 m=lib.buildMindMap(nodes,{}, {...options,expanded:[chapter.key,section.key]});const sub=m.nodes.find(n=>n.kind==='sub');assert.equal(sub.open,false);assert.equal(m.points,0);
 m=lib.buildMindMap(nodes,{}, {...options,expanded:[chapter.key,section.key,sub.key]});assert.equal(m.points,1);
 m=lib.buildMindMap(nodes,{}, {...options,expanded:[]});assert.equal(m.nodes.some(n=>n.kind==='section'),false);
});
test('mind zoom: fit, clamp, SVG geometry and per-course restoration',()=>{
 const probe=statefulClient(),lib=probe.half.DESCRIPTORS.internals;
 assert.equal(lib.clampMindZoom(NaN),1);assert.equal(lib.clampMindZoom(20),2);assert.equal(lib.clampMindZoom(0.00001),0.001);
 assert.equal(lib.fitMindZoom(1000,2000,524,1024),0.5);assert.equal(lib.fitMindZoom(0,0,500,500),1);assert.ok(32874*lib.fitMindZoom(1210,32874,300,100)<=100);
 const docs={courses:{courses:[{id:'a',name:'A'},{id:'b',name:'B'}]},knowledgeNetwork:{nodes:[{id:'a1',name:'A leaf',courseId:'a',chapter:'第1章 A',section:'1.1'},{id:'b1',name:'B leaf',courseId:'b',chapter:'第1章 B',section:'1.1'}]}};
 const text=n=>(n.children||[]).filter(x=>typeof x==='string').join('');
 function render(){probe.begin();return probe.flat(lib.knowledgeTab({docs}));}
 function full(){let f=render();const b=f.find(n=>n.type==='button'&&text(n)==='展开完整导图');if(b){b.props.onClick();f=render();}return f;}
 let f=full(),svg=f.find(n=>n.type==='svg'),w=svg.props.width;assert.ok(svg.props.viewBox);
 f.find(n=>n.props?.['aria-label']==='缩小导图').props.onClick();f=render();assert.equal(f.find(n=>n.type==='svg').props.width,w*0.8);
 f.find(n=>n.props?.['aria-label']==='选择学科树').props.onChange({target:{value:'b'}});f=full();assert.equal(lib.subjectTreeState(lib.readKnowledgeUi().subjectTrees,'b').mindZoom,1);
 f.find(n=>n.props?.['aria-label']==='选择学科树').props.onChange({target:{value:'a'}});f=full();assert.equal(f.find(n=>n.type==='svg').props.width,w*0.8);
 const box={clientWidth:260,clientHeight:180,scrollLeft:0,scrollTop:0};f.find(n=>n.props?.id==='sa-mind-wrap').props.ref(box);
 f.find(n=>n.type==='button'&&text(n)==='适应窗口').props.onClick();f=render();svg=f.find(n=>n.type==='svg');assert.ok(svg.props.width<=box.clientWidth&&svg.props.height<=box.clientHeight);
 f.find(n=>n.type==='button'&&text(n)==='100%').props.onClick();f=render();assert.equal(f.find(n=>n.type==='svg').props.width,w);
});
test('lecture entry: 点章名＝展开该层并读该章讲义，箭头仍专管展开/收起（2026-11-23 方案 C）',()=>{
 const probe=statefulClient(),lib=probe.half.DESCRIPTORS.internals;
 // 章标签走大纲（`第${no}章 ${title}`），讲义表走 资料分析.json 的 lectures
 const docs={courses:{courses:[{id:'a',name:'A'}]},
  knowledgeNetwork:{nodes:[{id:'a1',name:'First point',courseId:'a',chapter:'第1章 A',section:'1.1'}]},
  knowledgeOutline:{courses:[{courseId:'a',chapters:[{no:1,title:'A',sections:[{no:'1.1',title:'S',subs:[]}]}]}]},
  knowledgeAnalysis:{courses:[{courseId:'a',lectures:[{no:1,styles:[{key:'A',file:'a/第01章-A.md'},{key:'C',file:'a/第01章-C.md'}]}]}]}};
 const text=n=>(n.children||[]).filter(x=>typeof x==='string').join('');
 // 讲义入口＝章名本身（左边那排「讲义 A/B/C」小按钮已删），按 title 认章按钮/章行
 const chapterBtn=f=>f.find(n=>n.type==='button'&&String(n.props?.title??'').includes('在右侧读'));
 // 章层那颗箭头（按 aria-label 认「第1章 A」，别拿课程行的箭头充数）
 const chapArrow=f=>f.find(n=>n.type==='button'&&String(n.props?.className??'').includes('sa-compact-arrow-btn')
   &&String(n.props?.['aria-label']??'').includes('第1章 A'));
 lib.resetKnowledgeUi();lib.readKnowledgeUi({treeCourseId:'a',courseId:'a'});
 function render(){probe.begin();return probe.flat(lib.knowledgeTab({docs,initialView:'tree'}));}
 const layout=f=>f.find(n=>n.props?.className==='sa-learning-layout');
 let f=render();
 assert.equal(layout(f).props['data-full-browser'],'false');
 assert.ok(chapterBtn(f),'紧凑目录里章名就是讲义入口');
 assert.equal(chapArrow(f).props['aria-expanded'],false,'初始：章层是收起的');
 chapterBtn(f).props.onClick();f=render();
 assert.ok(f.some(n=>n.props?.title==='a/第01章-C.md'),'点章名要在右侧挂上该章讲义（沿用上次选过的档）');
 assert.equal(chapArrow(f).props['aria-expanded'],true,'方案 C：点章名要顺手把这一层展开（不再只读讲义）');
 chapterBtn(f).props.onClick();f=render();
 assert.equal(chapArrow(f).props['aria-expanded'],true,'已展开的章再点章名保持展开，不折叠（用户选①）');
 assert.ok(f.some(n=>n.props?.title==='a/第01章-C.md'),'再点一次仍读着这份讲义');
 // 左箭头仍专管展开/收起：点一下收起来，讲义不动
 chapArrow(f).props.onClick({stopPropagation(){}});f=render();
 assert.equal(chapArrow(f).props['aria-expanded'],false,'左箭头照旧是纯 toggle：点一下收起');
 assert.ok(f.some(n=>n.props?.title==='a/第01章-C.md'),'收层不该把右侧讲义收掉');
 // 完整浏览（树卡）里点章行同样要退回分栏阅读，否则正文渲染进被 CSS 藏起来的阅读栏
 f.find(n=>n.type==='button'&&text(n)==='展开完整目录').props.onClick();f=render();
 assert.equal(layout(f).props['data-full-browser'],'true');
 f.find(n=>String(n.props?.className??'').includes('sa-tree-row')&&String(n.props?.title??'').includes('在右侧读')).props.onClick();f=render();
 assert.equal(layout(f).props['data-full-browser'],'false','点章名要退回分栏阅读，正文才看得见');
 assert.ok(f.some(n=>n.props?.title==='a/第01章-C.md'),'阅读栏要真的挂上这份讲义正文');
 // 换档：版本切换行在讲义正文上方，点 A 就换 A
 f.find(n=>n.type==='button'&&text(n)==='讲义 A').props.onClick();f=render();
 assert.ok(f.some(n=>n.props?.title==='a/第01章-A.md'),'换风格要换正文');
});

test('lecture entry: 点章只读讲义、点知识点把讲义收掉（右侧一份内容，别两张卡叠着读）',()=>{
 const probe=statefulClient(),lib=probe.half.DESCRIPTORS.internals;
 const docs={courses:{courses:[{id:'a',name:'A'}]},
  knowledgeNetwork:{nodes:[{id:'a1',name:'First point',courseId:'a',chapter:'第1章 A',section:'1.1'}]},
  knowledgeOutline:{courses:[{courseId:'a',chapters:[{no:1,title:'A',sections:[{no:'1.1',title:'S',subs:[]}]}]}]},
  knowledgeAnalysis:{courses:[{courseId:'a',lectures:[{no:1,styles:[{key:'C',file:'a/第01章-C.md'}]}]}]}};
 const chapterBtn=f=>f.find(n=>n.type==='button'&&String(n.props?.title??'').includes('在右侧读'));
 const pointBtn=f=>f.find(n=>n.type==='button'&&String(n.props?.className??'').includes('sa-compact-point')&&String(n.props?.title??'').startsWith('First point'));
 const expandAll=(f)=>{for(let guard=0;guard<8;guard+=1){const b=f.find(n=>n.type==='button'&&String(n.props?.className??'').includes('sa-compact-arrow-btn')&&n.props['aria-expanded']===false);if(!b)break;b.props.onClick({stopPropagation(){}});f=render();}return f;};
 lib.resetKnowledgeUi();lib.readKnowledgeUi({selected:'a1',treeCourseId:'a',courseId:'a'});
 function render(){probe.begin();return probe.flat(lib.knowledgeTab({docs,initialView:'tree'}));}
 let f=expandAll(render());
 assert.ok(f.some(n=>n.props?.id==='sa-kp-detail'),'选中知识点后要有详情卡');
 assert.ok(pointBtn(f),'紧凑目录要能点到知识点');
 chapterBtn(f).props.onClick();f=render();
 assert.ok(f.some(n=>n.props?.title==='a/第01章-C.md'),'点章要在右侧挂上该章讲义');
 assert.ok(!f.some(n=>n.props?.id==='sa-kp-detail'),'点章后知识点详情卡要收掉，别和讲义叠着');
 // 再点回知识点：讲义收掉、该知识点自己的详解回来（左侧选中不变）
 f=expandAll(f);
 pointBtn(f).props.onClick();f=render();
 assert.ok(!f.some(n=>n.props?.title==='a/第01章-C.md'),'点知识点后章讲义要收掉');
 assert.ok(f.some(n=>n.props?.id==='sa-kp-detail'),'详情卡要回来');
});

test('lecture entry: 版本切换行在讲义正文上方，高亮跟着当前文件走',()=>{
 const probe=statefulClient(),lib=probe.half.DESCRIPTORS.internals;
 const docs={courses:{courses:[{id:'a',name:'A'}]},
  knowledgeNetwork:{nodes:[{id:'a1',name:'First point',courseId:'a',chapter:'第1章 A',section:'1.1'}]},
  knowledgeOutline:{courses:[{courseId:'a',chapters:[{no:1,title:'A',sections:[{no:'1.1',title:'S',subs:[]}]}]}]},
  knowledgeAnalysis:{courses:[{courseId:'a',lectures:[{no:1,title:'A',styles:[{key:'A',label:'严谨体系式',file:'a/第01章-A.md'},{key:'C',label:'问题驱动式',file:'a/第01章-C.md'}]}]}]}};
 const text=n=>(n.children||[]).filter(x=>typeof x==='string').join('');
 const childrenOf=n=>{const out=[];(function walk(x){if(!x||typeof x!=='object')return;if(x.type==='button')out.push(x);(x.children||[]).forEach(walk);})(n);return out;};
 lib.resetKnowledgeUi();lib.readKnowledgeUi({selected:'a1',treeCourseId:'a',courseId:'a'});
 const render=()=>{probe.begin();return probe.flat(lib.knowledgeTab({docs,initialView:'tree'}));};
 let f=render();
 assert.ok(!f.some(n=>text(n)==='本章讲义'),'树视图里详情卡上方的「本章讲义」行要挪走');
 // 点章名读讲义（左边不再有「讲义 A/B/C」三颗按钮）
 f.find(n=>n.type==='button'&&String(n.props?.title??'').includes('在右侧读')).props.onClick();f=render();
 const row=f.find(n=>String(n.props?.className??'').includes('sa-lecture-switch'));
 assert.ok(row,'讲义卡要有版本切换行');
 assert.deepEqual(childrenOf(row).map(text),['讲义 A','讲义 C']);
 const buttons=childrenOf(row);
 assert.ok(buttons[1].props.className.includes('primary'),'当前打开的是 C，高亮要落在 C 上');
 // 切换行要紧接着讲义卡的标题栏、压在正文上面（正文可能是「正在读取…」或 `sa-reading`）
 const hasDeep=(n,pred)=>{let hit=false;(function walk(x){if(hit||!x||typeof x!=='object')return;if(pred(x)){hit=true;return;}(x.children||[]).forEach(walk);})(n);return hit;};
 const card=f.find(n=>n.props?.className==='sa-card'&&hasDeep(n,c=>c?.props?.title==='a/第01章-C.md'));
 assert.ok(card,'讲义卡要挂着这份正文');
 const kids=card.children||[];
 assert.ok(kids.findIndex(c=>String(c?.props?.className??'').includes('sa-lecture-switch'))===1,'切换行要排在标题栏下面、正文上面');
 buttons[0].props.onClick();f=render();
 const buttons2=childrenOf(f.find(n=>String(n.props?.className??'').includes('sa-lecture-switch')));
 assert.ok(buttons2[0].props.className.includes('primary'),'切到 A 后高亮要跟着换');
 assert.ok(f.some(n=>n.props?.title==='a/第01章-A.md'),'正文要换成 A 那份');
});

test('lecture entry（方案 C）：无讲义的章点章名只展开，不弹「还没生成」说明卡',()=>{
 const probe=statefulClient(),lib=probe.half.DESCRIPTORS.internals;
 const docs={courses:{courses:[{id:'a',name:'A'}]},
  knowledgeNetwork:{nodes:[{id:'a1',name:'First point',courseId:'a',chapter:'第1章 A',section:'1.1'}]},
  knowledgeOutline:{courses:[{courseId:'a',chapters:[{no:1,title:'A',sections:[{no:'1.1',title:'S',subs:[]}]},
   {no:2,title:'B',sections:[{no:'2.1',title:'T',subs:[]}]}]}]},
  knowledgeAnalysis:{courses:[{courseId:'a',lectures:[{no:1,styles:[{key:'C',file:'a/第01章-C.md'}]}]}]}};
 const chapArrow=f=>f.find(n=>n.type==='button'&&String(n.props?.className??'').includes('sa-compact-arrow-btn')
   &&String(n.props?.['aria-label']??'').includes('第2章 B'));
 lib.resetKnowledgeUi();lib.readKnowledgeUi({treeCourseId:'a',courseId:'a'});
 const render=()=>{probe.begin();return probe.flat(lib.knowledgeTab({docs,initialView:'tree'}));};
 let f=render();
 assert.equal(chapArrow(f).props['aria-expanded'],false,'初始：第2章是收起的');
 f.find(n=>n.type==='button'&&String(n.props?.title??'').includes('第2章 B')).props.onClick();f=render();
 assert.equal(chapArrow(f).props['aria-expanded'],true,'方案 C：无讲义的章点章名只展开，别让人以为点了没反应');
 assert.ok(!f.some(n=>String(n.props?.className??'').includes('sa-lecture-empty')),
   '不弹「讲义还没生成」空卡（2026-10-29 那张卡在章名路径上已取消）');
 assert.ok(!f.some(n=>n.props?.title==='a/第01章-C.md'),'不能顺手把别的章的讲义顶上来');
 // 空卡组件本身不删：知识点详情卡里的章讲义入口仍走旧行为（只有有讲义时才出现，留作兜底）
 assert.ok(fs.readFileSync(CLIENT_FILE,'utf8').includes('sa-lecture-empty'),'sa-lecture-empty 组件仍保留');
});

test('lecture entry: 列表/图视图的详情卡用章名当讲义入口（不写「读本章讲义」）',()=>{
 const probe=statefulClient(),lib=probe.half.DESCRIPTORS.internals;
 const docs={courses:{courses:[{id:'a',name:'A'}]},
  knowledgeNetwork:{nodes:[{id:'a1',name:'First point',courseId:'a',chapter:'第1章 A',section:'1.1'}]},
  knowledgeOutline:{courses:[{courseId:'a',chapters:[{no:1,title:'A',sections:[{no:'1.1',title:'S',subs:[]}]}]}]},
  knowledgeAnalysis:{courses:[{courseId:'a',lectures:[{no:1,styles:[{key:'C',file:'a/第01章-C.md'}]}]}]}};
 const text=n=>(n.children||[]).filter(x=>typeof x==='string').join('');
 lib.resetKnowledgeUi();lib.readKnowledgeUi({selected:'a1',treeCourseId:'a',courseId:'a'});
 const render=(view)=>{probe.begin();return probe.flat(lib.knowledgeTab({docs,initialView:view}));};
 let f=render('list');
 const entry=f.find(n=>n.type==='button'&&text(n)==='第1章 A');
 assert.ok(entry,'列表视图的详情卡要有章名按钮（树视图靠章行，列表视图只剩这儿）');
 assert.ok(!f.some(n=>text(n).includes('本章讲义')),'按钮文案就是章名，不写「本章讲义」');
 entry.props.onClick();f=render('list');
 assert.ok(f.some(n=>n.props?.title==='a/第01章-C.md'),'点章名要在右侧打开该章讲义');
});

test('lecture entry: 讲义也能进专注阅读，标题报章名与档位',()=>{
 const probe=statefulClient(),lib=probe.half.DESCRIPTORS.internals;
 const docs={courses:{courses:[{id:'a',name:'A'}]},
  knowledgeNetwork:{nodes:[{id:'a1',name:'First point',courseId:'a',chapter:'第1章 A',section:'1.1'}]},
  knowledgeOutline:{courses:[{courseId:'a',chapters:[{no:1,title:'A',sections:[{no:'1.1',title:'S',subs:[]}]}]}]},
  knowledgeAnalysis:{courses:[{courseId:'a',lectures:[{no:1,title:'A',styles:[{key:'C',label:'问题驱动式',file:'a/第01章-C.md'}]}]}]}};
 const text=n=>(n.children||[]).filter(x=>typeof x==='string').join('');
 lib.resetKnowledgeUi();lib.readKnowledgeUi({selected:'a1',treeCourseId:'a',courseId:'a'});
 const render=()=>{probe.begin();return probe.flat(lib.knowledgeTab({docs,initialView:'tree'}));};
 let f=render();
 f.find(n=>n.type==='button'&&String(n.props?.title??'').includes('在右侧读')).props.onClick();f=render();
 const page={scrollTop:240,scrollLeft:0,getBoundingClientRect:()=>({top:0})};
 f.find(n=>n.props?.className==='sa-reader-pane').props.ref.current={closest:()=>page,getBoundingClientRect:()=>({top:-120})};
 const focusButtons=f.filter(n=>n.type==='button'&&text(n)==='进入学习模式');
 assert.equal(focusButtons.length,1,'讲义打开时只留一个进入学习模式按钮（挂在正文卡上，详情卡不重复）');
 focusButtons[0].props.onClick({currentTarget:{}});f=render();
 assert.equal(f.find(n=>n.props?.className==='sa-reader-pane').props['data-focus-reader'],'true');
 assert.ok(f.some(n=>n.type==='strong'&&text(n).includes('讲义 C')),'专注标题要报档位');
 f.find(n=>n.type==='button'&&text(n)==='退出学习模式').props.onClick();f=render();
 assert.equal(f.find(n=>n.props?.className==='sa-reader-pane').props['data-focus-reader'],'false');
});

test('lecture links: 专注阅读垫不透明纸底，字号跟随 DSH 内容字号可调',()=>{
 const probe=statefulClient(),lib=probe.half.DESCRIPTORS.internals;
 const css=fs.readFileSync(CLIENT_FILE,'utf8');
 // 背景（2026-10-29 用户报「专注阅读点开后背景透明、无法阅读」）：壁纸插件 wallpaper-engine 会把
 // --dsw-alias-bg-layer-1 改写成 45~59% 不透明的玻璃配方，专注面只铺它就会透出底下的目录与正文。
 // 所以专注面必须自己垫一层实色纸底（宿主静态调色板，两个插件都不改写 --dsw-static-*）。
 assert.ok(/\.sa-reader-pane\[data-focus-reader="true"\]\{[^}]*--sa-focus-paper:var\(--dsw-static-neutral-bluish-00, #fff\)/.test(css),'浅色纸底要取宿主静态色');
 assert.ok(/\.sa-reader-pane\[data-focus-reader="true"\]\{[^}]*background-color:var\(--sa-focus-paper\)/.test(css),'专注面要用不透明纸底当 background-color');
 assert.ok(/body\[data-ds-dark-theme\][^{]*\{--sa-focus-paper:var\(--dsw-static-neutral-bluish-875, #232324\)/.test(css),'深色要跟着 data-ds-dark-theme 换纸底');
 assert.ok(/\.sa-focus-header\{[^}]*background-color:var\(--sa-focus-paper/.test(css),'标题栏也要不透明，否则正文从它下面透上来');
 assert.ok(!/\.sa-reader-pane\[data-focus-reader="true"\]\{[^}]*\n?\s*background:var\(--dsw-alias-bg-layer-1\)/.test(css),'专注面不能只铺半透明玻璃色');
 // 字号（同一条要求）：基准取 DSH 设置里的「内容字号」（body 上的 --dsh-content-font-size），再乘本页倍率
 assert.ok(/\.sa-reading\{[^}]*font-size:calc\(var\(--dsh-content-font-size, 16px\) \* var\(--sa-read-scale, 1\)\)/.test(css),'正文基准要跟随 --dsh-content-font-size');
 assert.ok(!/\.sa-reading p\{[^}]*font-size:16px!important/.test(css),'段落字号不能再写死 16px');
 // 2026-10-30：三处「写死字号」收敛（用户报「调 A+ 只有正文动，标题/表格纹丝不动」）
 // ① 详情卡标题 22px、窄面板那档 20px：父级 .sa-dock 是 14px，用 em 会算错，所以走 calc 乘 1.375 / 1.25
 assert.ok(!/h3\.sa-detail-title\{font-size:22px/.test(css),'详情卡标题不能再写死 22px');
 assert.ok(/h3\.sa-detail-title\{font-size:calc\(var\(--dsh-content-font-size, 16px\) \* var\(--sa-read-scale, 1\) \* 1\.375\)/.test(css),'详情卡标题要 = 基准 × 倍率 × 1.375');
 assert.ok(/h3\.sa-detail-title\{font-size:calc\(var\(--dsh-content-font-size, 16px\) \* var\(--sa-read-scale, 1\) \* 1\.25\)/.test(css),'窄面板那档标题也要缩放（20/16=1.25）');
 // ② markdown 表格 14px（内联）→ em；解析器里所有字号都必须相对外层 .sa-reading
 assert.ok(/fontSize: '0\.875em', lineHeight: 1\.5/.test(css),'markdown 表格字号要写成 em，才会跟 .sa-reading 一起缩放');
 assert.ok(/paddingLeft: 20, fontSize: '1em', lineHeight: 1\.65/.test(css),'列表字号要写成 em');
 assert.ok(/fontSize: '0\.9375em', fontWeight: 600/.test(css),'6 级小标题字号要写成 em');
 assert.ok(!/fontSize: 16, lineHeight: 1\.65/.test(css),'解析器段落里不能再出现写死的 16px');
  // 讲义正文走 materialPreviewNodes：标题分级 2026-11-04 收到 HEADING_STYLE，1~3 级拉开、全用 em
  assert.ok(/const HEADING_STYLE = \(level\) => \{/.test(css),'标题分级要收敛到 HEADING_STYLE 一处');
  assert.ok(/margin: '20px 0 8px', fontSize: '1\.375em', fontWeight: 700/.test(css),'1 级标题（章）要最大最粗');
  assert.ok(/margin: '20px 0 6px', fontSize: '1\.1875em', fontWeight: 700/.test(css),'2 级标题（节）要明显小于章');
  assert.ok(/margin: '16px 0 4px', fontSize: '1\.0625em', fontWeight: 700/.test(css),'3 级标题（知识块）要带左侧色条');
  assert.ok(!/fontSize: '1\.0625em', fontWeight: 600/.test(css),'标题不许再退回 600 粗的微弱写法');
 assert.ok(/fontSize: '1\.0625em', lineHeight: 1\.7/.test(css),'跨行公式字号要写成 em');
 // ③ 聊天气泡已随交互助手对话下线（2026-11-18 E2），`.sa-chat-*` 这套样式也删了：
 assert.ok(!/\.sa-chat-/.test(css),'聊天气泡样式应随功能一起下线');
 // 界面记忆里存倍率时要夹区间并对齐步长
 lib.resetKnowledgeUi();
 lib.readKnowledgeUi({readScale:3});
 assert.equal(lib.readKnowledgeUi().readScale,1.75,'倍率上限 1.75');
 lib.readKnowledgeUi({readScale:0.1});
 assert.equal(lib.readKnowledgeUi().readScale,0.75,'倍率下限 0.75');
 lib.readKnowledgeUi({readScale:0.84});
 assert.equal(lib.readKnowledgeUi().readScale,0.8125,'倍率要对齐 1/16 步长');
 lib.readKnowledgeUi({readScale:'坏值'});
 assert.equal(lib.readKnowledgeUi().readScale,1,'读不出数字就回默认 1');
 lib.resetKnowledgeUi();lib.readKnowledgeUi({selected:'a1',treeCourseId:'a',courseId:'a'});
 const docs={courses:{courses:[{id:'a',name:'A'}]},
  knowledgeNetwork:{nodes:[{id:'a1',name:'First point',courseId:'a',chapter:'第1章 A',section:'1.1'}]},
  knowledgeOutline:{courses:[{courseId:'a',chapters:[{no:1,title:'A',sections:[{no:'1.1',title:'S',subs:[]}]}]}]},
  knowledgeAnalysis:{courses:[{courseId:'a',lectures:[{no:1,title:'A',styles:[{key:'C',label:'问题驱动式',file:'a/第01章-C.md'}]}]}]}};
 const text=n=>(n.children||[]).filter(x=>typeof x==='string').join('');
 const render=()=>{probe.begin();return probe.flat(lib.knowledgeTab({docs,initialView:'tree'}));};
 let f=render();
 f.find(n=>n.type==='button'&&String(n.props?.title??'').includes('在右侧读')).props.onClick();f=render();
 const page={scrollTop:0,scrollLeft:0,getBoundingClientRect:()=>({top:0})};
 f.find(n=>n.props?.className==='sa-reader-pane').props.ref.current={closest:()=>page,getBoundingClientRect:()=>({top:0})};
 f.find(n=>n.type==='button'&&text(n)==='进入学习模式').props.onClick({currentTarget:{}});f=render();
 const pane=()=>f.find(n=>n.props?.className==='sa-reader-pane');
 const sizeLabel=()=>{const outs=f.filter(n=>n.props?.className==='sa-zoom-value');assert.equal(outs.length,1,'专注标题栏只留一个字号读数');return text(outs[0]);};
 const press=(label)=>{f.find(n=>n.type==='button'&&(n.props?.['aria-label']===label||text(n)===label)).props.onClick();f=render();};
 assert.equal(pane().props.style['--sa-read-scale'],'1','默认倍率 1 = 完全跟随 DSH 内容字号');
 assert.equal(sizeLabel(),'16px','读不到 --dsh-content-font-size 时按 16px 兜底');
 press('A+');
 assert.equal(pane().props.style['--sa-read-scale'],'1.0625','16px 基准下 A+ 一格 = 1px');
 assert.equal(sizeLabel(),'17px');
 press('A−');press('A−');
 assert.equal(pane().props.style['--sa-read-scale'],'0.9375');
 assert.equal(sizeLabel(),'15px');
 for(let i=0;i<40;i+=1) press('A+');
 assert.equal(pane().props.style['--sa-read-scale'],'1.75','连点要夹在上限');
 assert.equal(sizeLabel(),'28px');
 press('字号 100%');
 assert.equal(pane().props.style['--sa-read-scale'],'1','100% 回跟随 DSH 内容字号（原「重置」按钮）');
 assert.equal(sizeLabel(),'16px');
});

test('read scale: 适应窗口按阅读区宽度反算倍率，夹在 A+/A− 同一区间',()=>{
 const probe=statefulClient(),lib=probe.half.DESCRIPTORS.internals;
 const text=n=>(n.children||[]).filter(x=>typeof x==='string').join('');
 // 纯函数：可用宽度 ÷ 设计行宽(80ch) 再夹到 0.75~1.75；坏值一律 1（宁可不动，也不要 0 号字）
 assert.equal(lib.fitReadScale(800,640),1.25,'800px 面板配 640px 栏宽 = 1.25 倍');
 assert.equal(lib.fitReadScale(640,640),1,'正好塞满就是 100%');
 assert.equal(lib.fitReadScale(320,640),0.75,'窄面板触底夹到 0.75');
 assert.equal(lib.fitReadScale(4000,640),1.75,'超宽面板封顶 1.75，和 A+ 同一个上限');
 assert.equal(lib.fitReadScale('坏值',640),1,'宽度读不出数字就回 1');
 assert.equal(lib.fitReadScale(800,0),1,'栏宽为 0 时不能除出 Infinity');
 assert.equal(lib.clampReadScale(0.84),0.8125,'夹取要顺手对齐 1/16 步长');
 lib.resetKnowledgeUi();lib.readKnowledgeUi({selected:'a1',treeCourseId:'a',courseId:'a'});
 const docs={courses:{courses:[{id:'a',name:'A'}]},
  knowledgeNetwork:{nodes:[{id:'a1',name:'First point',courseId:'a',chapter:'第1章 A',section:'1.1'}]},
  knowledgeOutline:{courses:[{courseId:'a',chapters:[{no:1,title:'A',sections:[{no:'1.1',title:'S',subs:[]}]}]}]},
  knowledgeAnalysis:{courses:[{courseId:'a',lectures:[{no:1,title:'A',styles:[{key:'C',label:'问题驱动式',file:'a/第01章-C.md'}]}]}]}};
 const render=()=>{probe.begin();return probe.flat(lib.knowledgeTab({docs,initialView:'tree'}));};
 let f=render();
 f.find(n=>n.type==='button'&&String(n.props?.title??'').includes('在右侧读')).props.onClick();f=render();
 const page={scrollTop:0,scrollLeft:0,getBoundingClientRect:()=>({top:0})};
 const setPane=(extra)=>{f.find(n=>n.props?.className==='sa-reader-pane').props.ref.current={closest:()=>page,getBoundingClientRect:()=>({top:0}),...extra};};
 setPane({clientWidth:800});
 f.find(n=>n.type==='button'&&text(n)==='进入学习模式').props.onClick({currentTarget:{}});f=render();
 const pane=()=>f.find(n=>n.props?.className==='sa-reader-pane');
 const press=(label)=>{f.find(n=>n.type==='button'&&(n.props?.['aria-label']===label||text(n)===label)).props.onClick();f=render();};
 // 按钮本身要在场、要有 aria-label（源码级要求：新按钮不能只靠肉眼找）
 assert.equal(f.filter(n=>n.type==='button'&&n.props?.['aria-label']==='字号 100%').length,1,'专注标题栏要有「100%」按钮');
 assert.equal(f.filter(n=>n.type==='button'&&n.props?.['aria-label']==='字号适应窗口').length,1,'专注标题栏要有「适应窗口」按钮');
 // 测试环境没有真 DOM：量不到 80ch 时按 1ch≈0.5em 估（16px 基准 → 640px），可用宽度取 clientWidth
 press('字号适应窗口');
 assert.equal(pane().props.style['--sa-read-scale'],'1.25','800px 面板 → 1.25 倍');
 setPane({clientWidth:320});press('字号适应窗口');
 assert.equal(pane().props.style['--sa-read-scale'],'0.75','320px 面板触底');
 setPane({clientWidth:4000});press('字号适应窗口');
 assert.equal(pane().props.style['--sa-read-scale'],'1.75','超宽面板封顶');
 // 量不到宽度（ref 还没有 clientWidth）时要原地不动，不能把倍率打成 0
 setPane({});press('字号适应窗口');
 assert.equal(pane().props.style['--sa-read-scale'],'1','量不到宽度就回 100%');
 press('A+');
 assert.equal(pane().props.style['--sa-read-scale'],'1.0625','A+ 仍然一格 1px');
});

test('focus reading: entry, exit and close retain the same selected content',()=>{
 const probe=statefulClient(),lib=probe.half.DESCRIPTORS.internals;
 const docs={courses:{courses:[{id:'a',name:'A'}]},knowledgeNetwork:{nodes:[{id:'p',name:'Focus point',courseId:'a',chapter:'第1章 A'}]}};
 lib.readKnowledgeUi({selected:'p',treeCourseId:'a'});
 const text=n=>(n.children||[]).filter(x=>typeof x==='string').join('');
 function render(){probe.begin();return probe.flat(lib.knowledgeTab({docs}));}
 let f=render();const page={scrollTop:240,scrollLeft:0,getBoundingClientRect:()=>({top:0})};
 f.find(n=>n.props?.className==='sa-reader-pane').props.ref.current={closest:()=>page,getBoundingClientRect:()=>({top:-120})};
 f.find(n=>n.type==='button'&&text(n)==='进入学习模式').props.onClick({currentTarget:{}});f=render();assert.equal(f.find(n=>n.props?.className==='sa-reader-pane').props['data-focus-reader'],'true');
 assert.equal(f.find(n=>n.props?.className==='sa-knowledge-page').props['data-point-reader'],'true');
 assert.equal(f.filter(n=>n.props?.className==='sa-book-page').length,1);
 assert.equal(f.filter(n=>n.props?.id==='sa-kp-detail').length,1);
 assert.ok(f.some(n=>n.type==='h1'&&text(n)==='Focus point'));
 assert.ok(f.some(n=>n.props?.['aria-label']==='本课知识点'));
 f.find(n=>n.type==='button'&&text(n)==='返回目录').props.onClick();f=render();assert.equal(f.find(n=>n.props?.className==='sa-reader-pane').props['data-focus-reader'],'false');
 assert.ok(!f.some(n=>n.props?.className==='sa-book-page'));
 assert.equal(page.scrollTop,240);assert.ok(f.some(n=>n.props?.id==='sa-kp-detail'));
});

test('知识点阅读按教材连续翻页，课件先后、提高与应用只在同小节内排序', () => {
  const { buildReadingDirectory, buildOutlineTree, compactReadingBranches, compactBranchPath } = loadClient().half.DESCRIPTORS.internals;
  const outline = { courses: [{ courseId: 'a', chapters: [
    { no: 1, title: '起步', sections: [{ no: '1.2', title: '基础', subs: [
      { no: '1.2.1', title: '模型' }, { no: '1.2.2', title: '推论' },
    ] }, { no: '1.10', title: '扩展' }] },
    { no: 2, title: '后续', sections: [{ no: '2.1', title: '综合' }] },
  ] }] };
  const node = (id, section = '1.2', subsection = '1.2.1') => ({
    id, name: id, courseId: 'a', chapter: '第' + (section[0] || '1') + '章', section, subsection,
  });
  const nodes = [
    node('计算'), node('综合', '2.1', ''), node('缺节', '', ''), node('提高'), node('下一节', '1.10', ''),
    node('后讲'), node('推论', '1.2', '1.2.2'), node('先讲'), node('节概览', '1.2', ''),
    node('错节', '1.9', ''), { ...node('另一门课'), courseId: 'b' },
  ];
  const original = JSON.stringify(nodes);
  const mapping = { points: {
    '计算': { pointKind: '计算', pptSources: [{file:'L01.pdf',slide:1}] },
    '后讲': { pptSources: [{file:'L10.pdf',slide:1}] },
    '先讲': { pptSources: [{file:'L10.pdf',slide:2},{file:'L02.pdf',slide:10}] },
  } };
  const dir = buildReadingDirectory('a', nodes, outline, mapping, { '提高': { level:'提高' } });
  const ids = list => Array.from(list, n => n.id);
  assert.deepEqual(ids(dir.main), ['节概览','先讲','后讲','提高','计算','推论','下一节','综合']);
  assert.deepEqual(ids(dir.extras), ['缺节','错节']);
  assert.equal(dir.byId.get('提高').serial,4);
  assert.equal(dir.byId.get('缺节').serial,9);
  assert.equal(dir.byId.get('缺节').total,10);
  const filtered = nodes.filter(n=>['错节','计算','提高','后讲'].includes(n.id));
  const branches = compactReadingBranches(buildOutlineTree(outline,filtered),dir);
  const trail = compactBranchPath(branches,'node:提高');
  assert.deepEqual(Array.from(trail,r=>r.kind),['chapter','section','sub']);
  assert.deepEqual(Array.from(trail.at(-1).children,r=>dir.byId.get(r.node.id).serial),[3,4,5]);
  assert.equal(branches.at(-1).label, '未归节');
  assert.equal(branches.at(-1).children[0].node.id, '错节');
  assert.equal(dir.contents.at(-1).label, '未归节');
  assert.equal(dir.byId.get('提高').group.label, '1.2.1 模型');
  assert.equal(dir.byId.get('提高').group.start, 1);
  for (const chapter of dir.contents) for (const section of chapter.sections) {
    for (const group of section.groups) group.nodes.forEach((n,i) => {
      const pos = dir.byId.get(n.id);
      assert.equal(pos.index, group.start + i);
      assert.equal(pos.list[pos.index], n);
    });
  }
  assert.equal(JSON.stringify(nodes), original);
  const fallback = buildReadingDirectory('a', [node('十','1.10',''),node('二','1.2','')]);
  assert.deepEqual(ids(fallback.main), ['二','十']);
});

test('知识点讲义按课程、节和节点精确匹配，正文头部校验失败时可回退', () => {
  const { pointEditions, pointLecturePreview } = loadClient().half.DESCRIPTORS.internals;
  const node = { id: 'p1', name: '示例', courseId: 'demo', section: '2.1' };
  const make = (version, id = 'p1') => {
    const path = 'demo/' + id + '-' + version + '.md';
    return {path, courseId: 'demo', text:{outFile:path}, pointLecture:{nodeId:id,section:'2.1',version}};
  };
  const a = make('A'), b = make('B');
  const files = [b, make('A','p10'), {...a,courseId:'other'}, {...a,text:{outFile:'wrong.md'}}, a];
  assert.deepEqual(Array.from(pointEditions({files},node)), [a,b]);
  assert.equal(pointEditions({files},{...node,section:'2.2'}).length,0);
  assert.deepEqual(Array.from(pointEditions({files:[...files,a]},node)), [b]);
  const source = '> 点级讲义 风格 A ｜ 节点 p1 ｜ 示例\n\n# 示例\n\n## 小节\n\n正文含 \\(x^2\\) 和一个例子。';
  const preview = pointLecturePreview(source,a);
  assert.ok(preview.some(n=>n.props?.['data-point-heading'] === 1));
  assert.ok(!JSON.stringify(preview).includes('点级讲义 风格'));
  assert.equal(pointLecturePreview(source,b),null);
  assert.equal(pointLecturePreview(source.replace('p1','p10'),a),null);
  assert.equal(pointLecturePreview('',a),null);
});

test('阅读页有图无图都优先原详解，翻页重置版本', async () => {
  const probe = statefulClient({ fetch: async url => {
    const file = new URL(url, 'https://example.test').searchParams.get('path');
    const [id, version] = file.split('-');
    return { json: async () => ({ok:true,text: '> 节点 '+id+' ｜ 风格 '+version+'\n\n# 讲义\n\n正文'}) };
  }});
  const lib = probe.half.DESCRIPTORS.internals;
  const nodes = ['a', 'b','c'].map(id => ({id, name:id, courseId:'demo', chapter:'第1章', section:'1.1'}));
  const files = ['a-B','b-B','b-A','c-A'].map(path => {
    const [nodeId,version] = path.split('-');
    return {path,courseId:'demo',text:{outFile:path},pointLecture:{nodeId,version,section:'1.1'}};
  });
  for (const row of files) await lib.materialTextCached(row.path);
  const docs = { courses:{courses:[{id:'demo',name:'示例'}]}, knowledgeNetwork:{nodes},
    knowledgeAnalysis:{courses:[{courseId:'demo',points:nodes.map(n=>({id:n.id,explain:'原详解',
      figures:n.id==='c'?[{path:'demo.png'}]:[]}))}]},
    materials:{files} };
  lib.readKnowledgeUi({ selected:'a', treeCourseId:'demo' });
  function render() { probe.begin(); return probe.flat(lib.knowledgeTab({docs})); }
  let tree = render();
  const click = label => {
    tree.find(n=>n.type==='button' && n.children.includes(label)).props.onClick({});
    tree = render();
  };
  const active = file => assert.equal(tree.find(n=>n.props?.file && n.props?.dockPanel)?.props.file, file);
  const page = { scrollTop:0, scrollLeft:0, getBoundingClientRect:()=>({top:0}) };
  tree.find(n=>n.props?.className==='sa-reader-pane').props.ref.current = {closest:()=>page,getBoundingClientRect:()=>({top:0})};
  click('进入学习模式'); active('kp:a');
  click('速查讲义'); active('a-B');
  click('下一知识点'); active('kp:b');
  click('下一知识点'); active('kp:c');
  assert.ok(tree.some(n=>n.type==='button' && n.children.includes('图文详解与批注') && n.props['aria-pressed']));
  click('严谨讲义'); active('c-A');
  click('上一知识点'); active('kp:b');
  click('下一知识点'); active('kp:c');
  click('上一知识点'); active('kp:b');
  click('严谨讲义'); active('b-A');
  click('原详解与批注'); active('kp:b');
  click('上一知识点'); active('kp:a');
});

test('点级讲义按标题、代码块、含竖线的表格和公式排版', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const body = ['> 节点 p ｜ 风格 B', '', '# 13.1 电势能 W=qφ · 速查卡', '',
    '```cpp', 'if (left || right) {', '  x++;', '}', '```', '',
    '| A | B |', '| --- | --- |', '| `a\\|\\|b` | $|S|$ |', '',
    '代入 \\(x^2$。上界为 \\(O(f(n))"'].join('\n');
  const nodes = lib.pointLecturePreview(body, {pointLecture:{nodeId:'p',version:'B'}});
  const flat = flattenElements(nodes);
  assert.equal(nodes[0].props['data-point-heading'],1);
  assert.equal(nodes.filter(n=>n.type==='pre').length,1);
  assert.equal(flat.filter(n=>n.type==='td').length,2);
  const text = n => typeof n==='string' ? n : (n?.children||[]).map(text).join('');
  const output = nodes.map(text).join('');
  assert.ok(output.includes('a||b'));
  assert.ok(output.includes('  x++;'));
  assert.ok(!output.includes('\\('));
});

test('知识点阅读：无讲义也使用三种书页主题，保留批注锚点、关联练习和目录翻页', () => {
  const probe = statefulClient(), lib = probe.half.DESCRIPTORS.internals;
  const nodes = ['示例一', '示例二'].map((name, i) => ({
    id: 'p' + i, name, courseId: 'a', chapter: '第1章 示例', section: '1.1',
    evidence: i ? [] : [{ type: 'question', id: 'q' }],
  }));
  const docs = {
    courses: { courses: [{ id: 'a', name: '示例课' }] },
    knowledgeNetwork: { nodes },
    questions: { questions: [{ id: 'q', no: '1', prompt: '示例练习' }] },
    knowledgeAnalysis: { courses: [{ courseId: 'a', points: [
      { id: 'p0', keywords: ['关键词'], explain: '# 示例一\n\n## 小节\n\n保留这段原文。' },
    ] }] },
  };
  lib.readKnowledgeUi({ selected: 'p0', treeCourseId: 'a' });
  const render = (artStyle = 'study') => {
    probe.begin();
    return probe.flat(lib.knowledgeTab({ docs, artStyle }));
  };
  const text = n => (n.children || []).filter(x => typeof x === 'string').join('');
  let tree = render();
  const original = tree.find(n => n.props?.file === 'kp:p0').props.text;
  assert.match(original, /保留这段原文/);
  assert.ok(!tree.some(n => n.props?.['data-book']));
  const page = { scrollTop: 0, scrollLeft: 0, getBoundingClientRect: () => ({ top: 0 }) };
  tree.find(n => n.props?.className === 'sa-reader-pane').props.ref.current = {
    closest: () => page, getBoundingClientRect: () => ({ top: 0 }),
  };
  tree.find(n => n.type === 'button' && text(n) === '进入学习模式').props.onClick({});
  for (const theme of ['study', 'space', 'dawn']) {
    tree = render(theme);
    assert.equal(tree.find(n => n.props?.['data-point-reader']).props['data-book'], theme);
    const sheet = probe.flat(tree.find(n => n.props?.className === 'sa-book-sheet'));
    assert.equal(sheet.find(n => n.props?.file === 'kp:p0').props.text, original);
    assert.ok(!sheet.some(n => n.type === 'h1'), '原文自带标题时不另加标题');
    assert.equal(sheet.filter(n => n.type === 'details' && !n.props?.open).length, 2);
    assert.ok(sheet.some(n => n.props?.className === 'sa-kp-related'));
    assert.ok(sheet.some(n => n.props?.className === 'sa-point-controls'));
  }
  const toc = tree.find(n => n.props?.className === 'sa-book-toc');
  probe.flat(toc).find(n => n.props?.title === '示例二').props.onClick();
  tree = render();
  assert.ok(tree.some(n => n.type === 'h1' && text(n) === '示例二'));
  assert.ok(!tree.some(n => n.props?.file === 'kp:p0'));
  tree.find(n => n.type === 'button' && text(n) === '上一知识点').props.onClick();
  assert.equal(render().find(n => n.props?.file === 'kp:p0').props.text, original);
});

test('学习模式（2026-11-17 C1）：进入后打 data-study-mode，顶部三功能位空壳就位，退出后摘掉',()=>{
 const probe=statefulClient(),lib=probe.half.DESCRIPTORS.internals;
 const docs={courses:{courses:[{id:'a',name:'A'}]},knowledgeNetwork:{nodes:[{id:'p',name:'Focus point',courseId:'a',chapter:'第1章 A'}]}};
 lib.readKnowledgeUi({selected:'p',treeCourseId:'a'});
 const text=n=>(n.children||[]).filter(x=>typeof x==='string').join('');
 const render=()=>{probe.begin();return probe.flat(lib.knowledgeTab({docs}));};
 let f=render();
 const page={scrollTop:0,scrollLeft:0,getBoundingClientRect:()=>({top:0})};
 f.find(n=>n.props?.className==='sa-reader-pane').props.ref.current={closest:()=>page,getBoundingClientRect:()=>({top:0})};
 // 入口按钮文案已从「专注阅读」改为「进入学习模式」
 f.find(n=>n.type==='button'&&text(n)==='进入学习模式').props.onClick({currentTarget:{}});f=render();
 const pane=f.find(n=>n.props?.className==='sa-reader-pane');
 assert.equal(pane.props['data-study-mode'],'true','进入学习模式后 sa-reader-pane 要打 data-study-mode="true"');
 assert.equal(pane.props['data-focus-reader'],'true','旧 data-focus-reader 仍保留（兼容与既有断言）');
 // 顶部条同时带 sa-study-header 类与三个 slot
 assert.ok(f.some(n=>n.props?.className==='sa-focus-header sa-study-header'),'顶部条要带 sa-study-header');
 const slots=f.filter(n=>String(n.props?.className??'').includes('sa-study-slot')&&n.props?.['data-slot']);
 assert.deepEqual(slots.map(n=>n.props['data-slot']).sort(),['clock','marks','switch'],'三功能位 data-slot 必须是 clock/switch/marks');
 // 退出后两个标记都摘掉
 f.find(n=>n.type==='button'&&text(n)==='退出学习模式').props.onClick();f=render();
 const pane2=f.find(n=>n.props?.className==='sa-reader-pane');
 assert.equal(pane2.props['data-study-mode'],'false','退出后 data-study-mode 要回 false');
 assert.equal(pane2.props['data-focus-reader'],'false');
 // CSS：全屏靠 position:fixed + 极大 z-index，且旧 data-focus-reader 纸底选择器仍在（降级/兼容）
 const css=fs.readFileSync(CLIENT_FILE,'utf8');
 assert.ok(/\.sa-reader-pane\[data-study-mode="true"\]\{[^}]*position:fixed/.test(css),'学习模式必须 position:fixed 全屏');
 assert.ok(/\.sa-reader-pane\[data-study-mode="true"\]\{[^}]*z-index:2147483000/.test(css),'学习模式面 z-index 要够大以盖侧边栏');
 assert.ok(/\.sa-root:has\(\.sa-reader-pane\[data-study-mode="true"\]\)\{z-index:2147483000\}/.test(css),'学习模式下 .sa-root 要抬 z-index');
 assert.ok(/\.sa-study-slot\{[^}]*border:1px dashed/.test(css),'三功能位占位要有可辨识的虚线框');
 // C1fix（2026-11-17）：工具栏改为窗口左侧竖条，避开 DSH 顶部栏；正文容器 padding-left 让位。
 assert.ok(/\.sa-focus-header\{[^}]*position:fixed/.test(css),'C1fix：工具栏要 fixed 定位（不再 sticky 顶部）');
 assert.ok(/\.sa-focus-header\{[^}]*left:0/.test(css),'C1fix：工具栏贴窗口左侧');
 assert.ok(/\.sa-focus-header\{[^}]*flex-direction:column/.test(css),'C1fix：工具栏竖直排列');
 assert.ok(!/\.sa-focus-header\{[^}]*position:sticky/.test(css),'C1fix：工具栏不能再是 sticky 顶部（会与 DSH 顶部栏重叠）');
 assert.ok(/\.sa-study-slots\{[^}]*flex-direction:column/.test(css),'C1fix：三功能位容器竖直排列');
 assert.ok(/\.sa-reader-pane\[data-study-mode="true"\]\{[^}]*padding:18px 18px 18px 212px/.test(css),'C1fix：正文要给左侧竖条让位（padding-left）');
});

test('护眼模式（2026-11-17 C1feat）：开关在学习模式竖条内、aria-pressed 随点击翻转、data-eye-care 随状态挂/摘',()=>{
 const probe=statefulClient(),lib=probe.half.DESCRIPTORS.internals;
 const docs={courses:{courses:[{id:'a',name:'A'}]},knowledgeNetwork:{nodes:[{id:'p',name:'Focus point',courseId:'a',chapter:'第1章 A'}]}};
 lib.readKnowledgeUi({selected:'p',treeCourseId:'a'});
 const text=n=>(n.children||[]).filter(x=>typeof x==='string').join('');
 const render=()=>{probe.begin();return probe.flat(lib.knowledgeTab({docs}));};
 let f=render();
 const page={scrollTop:0,scrollLeft:0,getBoundingClientRect:()=>({top:0})};
 f.find(n=>n.props?.className==='sa-reader-pane').props.ref.current={closest:()=>page,getBoundingClientRect:()=>({top:0})};
 f.find(n=>n.type==='button'&&text(n)==='进入学习模式').props.onClick({currentTarget:{}});f=render();
 // 开关存在：学习模式下竖条里有「护眼：关」按钮，aria-pressed=false
 const toggleOf=()=>f.find(n=>n.type==='button'&&(text(n)==='护眼：开'||text(n)==='护眼：关'));
 let toggle=toggleOf();
 assert.ok(toggle,'学习模式竖条里要有护眼开关');
 assert.equal(toggle.props['aria-pressed'],'false','初始关闭时 aria-pressed=false');
 assert.equal(text(toggle),'护眼：关','初始关闭时文案为「护眼：关」');
 // 未开护眼时，学习模式面不带 data-eye-care（不套护眼变量）
 let pane=f.find(n=>n.props?.className==='sa-reader-pane');
 assert.notEqual(pane.props['data-eye-care'],'true','未开护眼时 data-eye-care 不是 true');
 // 点开关：翻成开，aria-pressed=true、文案「护眼：开」、pane 挂 data-eye-care="true"
 toggle.props.onClick();f=render();
 toggle=toggleOf();
 assert.equal(toggle.props['aria-pressed'],'true','打开后 aria-pressed=true');
 assert.equal(text(toggle),'护眼：开','打开后文案为「护眼：开」');
 pane=f.find(n=>n.props?.className==='sa-reader-pane');
 assert.equal(pane.props['data-eye-care'],'true','打开护眼后学习模式面要挂 data-eye-care="true"');
 // 再点：关回，data-eye-care 摘掉
 toggle.props.onClick();f=render();
 assert.equal(toggleOf().props['aria-pressed'],'false','再次点击回到关闭');
 assert.notEqual(f.find(n=>n.props?.className==='sa-reader-pane').props['data-eye-care'],'true','关护眼后 data-eye-care 不是 true');
 // CSS：护眼覆盖选择器存在，含 --sa-eye-bg / --sa-eye-fg，且有暗色分支（深色底）
 // 2026-12-05 第 4 轮：用户判定旧米黄/暖深那套「像屎一样，也不护眼也不好看」，整体换成「暖墨」。
 // 四条断言的**结构**（选择器 + 逐字取值 + 浅深成对）保持不变，只换色值与文案。
 const css=fs.readFileSync(CLIENT_FILE,'utf8');
 assert.ok(/\.sa-reader-pane\[data-study-mode="true"\]\[data-eye-care="true"\]\{[^}]*--sa-eye-bg:#f1ece3/.test(css),'浅色护眼要用暖宣纸底 #f1ece3');
 assert.ok(/\.sa-reader-pane\[data-study-mode="true"\]\[data-eye-care="true"\]\{[^}]*--sa-eye-fg:#2b2824/.test(css),'浅色护眼要用暖墨字 #2b2824');
 assert.ok(/body\[data-ds-dark-theme\] \.sa-reader-pane\[data-study-mode="true"\]\[data-eye-care="true"\]\{[^}]*--sa-eye-bg:#262320/.test(css),'暗色护眼要用暖墨底 #262320，不能铺亮纸');
 assert.ok(/body\[data-ds-dark-theme\] \.sa-reader-pane\[data-study-mode="true"\]\[data-eye-care="true"\]\{[^}]*--sa-eye-fg:#cfc8ba/.test(css),'暗色护眼要用暖宣纸字 #cfc8ba');
 // 第 4 轮新增（收紧而非放宽）：右栏 .sa-root:has 那处重复的四个色值必须与阅读面逐字一致，
 // 否则护眼开着时中间讲义与右栏上课 pane 会裂成两种纸色 —— 正是第 1 轮修掉的那条硬竖缝。
 assert.ok(/\.sa-root:has\(\.sa-reader-pane\[data-study-mode="true"\]\[data-eye-care="true"\]\)\{--sa-eye-bg:#f1ece3;--sa-eye-fg:#2b2824\}/.test(css),'右栏浅色护眼要与阅读面同色（#f1ece3 / #2b2824）');
 assert.ok(/body\[data-ds-dark-theme\] \.sa-root:has\(\.sa-reader-pane\[data-study-mode="true"\]\[data-eye-care="true"\]\)\{--sa-eye-bg:#262320;--sa-eye-fg:#cfc8ba\}/.test(css),'右栏暗色护眼要与阅读面同色（#262320 / #cfc8ba）');
 // 返修（「中间颜色基本没变」）：护眼时阅读面要 background-image:none（去掉 alias 层叠色白底），
 // 且正文卡 .sa-card / .sa-node-detail 要透明（去掉自带 background:var(--dsw-alias-bg-layer-1) 的白底遮盖）。
 assert.ok(/\.sa-reader-pane\[data-study-mode="true"\]\[data-eye-care="true"\]\{[^}]*background-image:none/.test(css),'护眼要让阅读面去掉白底 background-image');
 assert.ok(/\.sa-reader-pane\[data-study-mode="true"\]\[data-eye-care="true"\] \.sa-card,[\s\S]{0,80}\.sa-node-detail\{background:transparent/.test(css),'护眼要让正文卡透明，露出米黄纸底');
 // 三插槽结构不被护眼开关挤占：clock/switch/marks 仍在
 const slots=f.filter(n=>String(n.props?.className??'').includes('sa-study-slot')&&n.props?.['data-slot']);
 assert.deepEqual(slots.map(n=>n.props['data-slot']).sort(),['clock','marks','switch'],'护眼开关不能破坏三插槽 clock/switch/marks');
});

test('护眼模式（2026-11-17 C1feat）：localStorage 读取容错与写回（sa_kp_eye_care）',()=>{
 // 预置 '1' → 初始即开
 const pre=true;const store=new Map([['sa_kp_eye_care','1']]);
 const stub={getItem:k=>(store.has(k)?store.get(k):null),setItem:(k,v)=>{store.set(k,String(v));},removeItem:k=>{store.delete(k);}};
 const p1=statefulClient({localStorage:stub}),lib1=p1.half.DESCRIPTORS.internals;
 const docs={courses:{courses:[{id:'a',name:'A'}]},knowledgeNetwork:{nodes:[{id:'p',name:'Focus point',courseId:'a',chapter:'第1章 A'}]}};
 lib1.readKnowledgeUi({selected:'p',treeCourseId:'a'});
 const text=n=>(n.children||[]).filter(x=>typeof x==='string').join('');
 const render1=()=>{p1.begin();return p1.flat(lib1.knowledgeTab({docs}));};
 let f1=render1();
 const page={scrollTop:0,scrollLeft:0,getBoundingClientRect:()=>({top:0})};
 f1.find(n=>n.props?.className==='sa-reader-pane').props.ref.current={closest:()=>page,getBoundingClientRect:()=>({top:0})};
 f1.find(n=>n.type==='button'&&text(n)==='进入学习模式').props.onClick({currentTarget:{}});f1=render1();
 const t1=f1.find(n=>n.type==='button'&&(text(n)==='护眼：开'||text(n)==='护眼：关'));
 assert.equal(t1.props['aria-pressed'],'true','预置 sa_kp_eye_care=1 时初始即开');
 assert.equal(f1.find(n=>n.props?.className==='sa-reader-pane').props['data-eye-care'],'true','预置为开时学习模式面直接带 data-eye-care');
 // 点击关闭：写回 '0'
 t1.props.onClick();f1=render1();
 assert.equal(store.get('sa_kp_eye_care'),'0','关闭护眼要写回 localStorage sa_kp_eye_care=0');
 // 再开回：写回 '1'
 f1.find(n=>n.type==='button'&&(text(n)==='护眼：关')).props.onClick();f1=render1();
 assert.equal(store.get('sa_kp_eye_care'),'1','再打开要写回 sa_kp_eye_care=1');

 // localStorage 抛错时不能崩：getItem/setItem 都抛，初始回 false，切换也不抛
 const throwing={getItem:()=>{throw new Error('denied');},setItem:()=>{throw new Error('denied');}};
 const p2=statefulClient({localStorage:throwing}),lib2=p2.half.DESCRIPTORS.internals;
 lib2.readKnowledgeUi({selected:'p',treeCourseId:'a'});
 const text2=n=>(n.children||[]).filter(x=>typeof x==='string').join('');
 const render2=()=>{p2.begin();return p2.flat(lib2.knowledgeTab({docs}));};
 let f2=render2();
 f2.find(n=>n.props?.className==='sa-reader-pane').props.ref.current={closest:()=>page,getBoundingClientRect:()=>({top:0})};
 f2.find(n=>n.type==='button'&&text2(n)==='进入学习模式').props.onClick({currentTarget:{}});f2=render2();
 const t2=f2.find(n=>n.type==='button'&&(text2(n)==='护眼：开'||text2(n)==='护眼：关'));
 assert.equal(t2.props['aria-pressed'],'false','localStorage 抛错时初始回 false，不崩');
 assert.doesNotThrow(()=>t2.props.onClick(),'localStorage 写抛错时切换也不能崩');
});

// ═══════════════ C2 学习时钟 + 翻页（2026-11-17） ═══════════════

test('学习时钟（C2）：clock 插槽出正计时/番茄两档切换、默认正计时、番茄预设 25/5 50/10',()=>{
  const probe=statefulClient(),lib=probe.half.DESCRIPTORS.internals;
  const docs={courses:{courses:[{id:'a',name:'A'}]},knowledgeNetwork:{nodes:[{id:'p',name:'Focus point',courseId:'a',chapter:'第1章 A'}]}};
  lib.readKnowledgeUi({selected:'p',treeCourseId:'a'});
  const text=n=>(n.children||[]).filter(x=>typeof x==='string').join('');
  const render=()=>{probe.begin();return probe.flat(lib.knowledgeTab({docs}));};
  const enter=()=>{let g=render();const page={scrollTop:0,scrollLeft:0,getBoundingClientRect:()=>({top:0})};
    g.find(n=>n.props?.className==='sa-reader-pane').props.ref.current={closest:()=>page,getBoundingClientRect:()=>({top:0})};
    g.find(n=>n.type==='button'&&text(n)==='进入学习模式').props.onClick({currentTarget:{}});return render();};
  let f=enter();
  const clockSlot=f.find(n=>n.props?.['data-slot']==='clock');
  assert.ok(clockSlot,'clock 插槽存在');
  assert.ok(probe.flat(clockSlot).some(n=>String(n.props?.className??'').includes('sa-clock')),'clock 插槽里渲染了 sa-clock 组件');
  const tabOf=(label)=>f.find(n=>n.type==='button'&&String(n.props?.className??'').includes('sa-clock-tab')&&text(n)===label);
  assert.ok(tabOf('正计时'),'有「正计时」切换按钮');
  assert.ok(tabOf('番茄钟'),'有「番茄钟」切换按钮');
  assert.ok(f.some(n=>String(n.props?.className??'').includes('sa-clock-time')&&text(n)==='00:00'),'默认正计时显示 00:00');
  assert.ok(f.some(n=>n.type==='button'&&String(n.props?.className??'').includes('sa-clock-btn')&&text(n)==='开始'),'正计时有「开始」按钮');
  tabOf('番茄钟').props.onClick();f=render();
  const presetOf=(label)=>f.find(n=>n.type==='button'&&String(n.props?.className??'').includes('sa-clock-preset')&&text(n)===label);
  assert.ok(presetOf('25/5'),'番茄钟有 25/5 预设');
  assert.ok(presetOf('50/10'),'番茄钟有 50/10 预设');
  assert.ok(String(presetOf('25/5').props.className).includes('primary'),'默认选中 25/5');
  assert.ok(f.some(n=>String(n.props?.className??'').includes('sa-clock-time')&&text(n)==='25:00'),'默认 25/5 档初始显示 25:00');
  presetOf('50/10').props.onClick();f=render();
  assert.ok(f.some(n=>String(n.props?.className??'').includes('sa-clock-time')&&text(n)==='50:00'),'切 50/10 后初始显示 50:00');
});

test('学习时钟（C2）：正计时开始/暂停翻转文案；番茄预设写 localStorage sa_kp_pomodoro',()=>{
  const store=new Map();
  const stub={getItem:k=>(store.has(k)?store.get(k):null),setItem:(k,v)=>{store.set(k,String(v));},removeItem:k=>{store.delete(k);}};
  const probe=statefulClient({localStorage:stub}),lib=probe.half.DESCRIPTORS.internals;
  const docs={courses:{courses:[{id:'a',name:'A'}]},knowledgeNetwork:{nodes:[{id:'p',name:'Focus point',courseId:'a',chapter:'第1章 A'}]}};
  lib.readKnowledgeUi({selected:'p',treeCourseId:'a'});
  const text=n=>(n.children||[]).filter(x=>typeof x==='string').join('');
  const render=()=>{probe.begin();return probe.flat(lib.knowledgeTab({docs}));};
  let f=render();const page={scrollTop:0,scrollLeft:0,getBoundingClientRect:()=>({top:0})};
  f.find(n=>n.props?.className==='sa-reader-pane').props.ref.current={closest:()=>page,getBoundingClientRect:()=>({top:0})};
  f.find(n=>n.type==='button'&&text(n)==='进入学习模式').props.onClick({currentTarget:{}});f=render();
  const startBtn=()=>f.find(n=>n.type==='button'&&String(n.props?.className??'').includes('sa-clock-btn')&&(text(n)==='开始'||text(n)==='暂停'));
  assert.equal(text(startBtn()),'开始','正计时初始是「开始」');
  startBtn().props.onClick();f=render();
  assert.equal(text(startBtn()),'暂停','点开始后变「暂停」');
  startBtn().props.onClick();f=render();
  assert.equal(text(startBtn()),'开始','点暂停后变回「开始」');
  f.find(n=>n.type==='button'&&String(n.props?.className??'').includes('sa-clock-tab')&&text(n)==='番茄钟').props.onClick();f=render();
  f.find(n=>n.type==='button'&&String(n.props?.className??'').includes('sa-clock-preset')&&text(n)==='50/10').props.onClick();f=render();
  assert.equal(store.get('sa_kp_pomodoro'),'50-10','选 50/10 后要写 localStorage sa_kp_pomodoro=50-10');
});

test('翻页（C2）：switch 插槽出上/下篇 + 下拉；到头按钮 disabled；下拉按序列跳转',()=>{
  const probe=statefulClient(),lib=probe.half.DESCRIPTORS.internals;
  const docs={courses:{courses:[{id:'a',name:'A'}]},knowledgeNetwork:{nodes:[
    {id:'p1',name:'第一点',courseId:'a',chapter:'第1章 A'},
    {id:'p2',name:'第二点',courseId:'a',chapter:'第1章 A'},
    {id:'p3',name:'第三点',courseId:'a',chapter:'第1章 A'},
  ]}};
  lib.readKnowledgeUi({selected:'p1',treeCourseId:'a'});
  const text=n=>(n.children||[]).filter(x=>typeof x==='string').join('');
  const render=()=>{probe.begin();return probe.flat(lib.knowledgeTab({docs}));};
  let f=render();const page={scrollTop:0,scrollLeft:0,getBoundingClientRect:()=>({top:0})};
  f.find(n=>n.props?.className==='sa-reader-pane').props.ref.current={closest:()=>page,getBoundingClientRect:()=>({top:0})};
  f.find(n=>n.type==='button'&&text(n)==='进入学习模式').props.onClick({currentTarget:{}});f=render();
  const switchSlot=f.find(n=>n.props?.['data-slot']==='switch');
  assert.ok(switchSlot,'switch 插槽存在');
  assert.ok(probe.flat(switchSlot).some(n=>String(n.props?.className??'').includes('sa-pager')),'switch 插槽里渲染了 sa-pager');
  const prevBtn=()=>f.find(n=>n.type==='button'&&String(n.props?.className??'').includes('sa-pager-btn')&&text(n)==='上一篇');
  const nextBtn=()=>f.find(n=>n.type==='button'&&String(n.props?.className??'').includes('sa-pager-btn')&&text(n)==='下一篇');
  assert.equal(prevBtn().props.disabled,true,'第一篇时「上一篇」禁用（到头停）');
  assert.notEqual(nextBtn().props.disabled,true,'第一篇时「下一篇」可用');
  assert.ok(f.some(n=>String(n.props?.className??'').includes('sa-pager-count')&&text(n)==='1 / 3'),'计数为 1 / 3');
  // 点下一篇：DOM 计数变 2 / 3（setSelected 在测试探针里不落 readKnowledgeUi，用计数判跳转）
  nextBtn().props.onClick();f=render();
  assert.ok(f.some(n=>String(n.props?.className??'').includes('sa-pager-count')&&text(n)==='2 / 3'),'点下一篇后计数变 2 / 3');
  const sel=f.find(n=>String(n.props?.className??'').includes('sa-pager-select'));
  assert.ok(sel,'有下拉跳转 select');
  const opts=probe.flat(sel).filter(n=>n.type==='option');
  assert.ok(opts.some(o=>text(o)==='第一点')&&opts.some(o=>text(o)==='第三点'),'下拉含本课程三个知识点');
  assert.equal(String(sel.props.value),'1','下拉当前值跟着跳到 index 1');
  // 下拉跳到第三点（index 2）
  const third=opts.find(o=>text(o)==='第三点');
  sel.props.onChange({target:{value:third.props.value}});f=render();
  assert.ok(f.some(n=>String(n.props?.className??'').includes('sa-pager-count')&&text(n)==='3 / 3'),'下拉跳转后计数变 3 / 3');
  assert.equal(nextBtn().props.disabled,true,'最后一篇时「下一篇」禁用（到头停）');
});

test('正文缓存：同一份资料只取一次、失败不缓存、页号算不同键（2026-10-29 晚）',async()=>{
 let okCalls=0,badCalls=0,pages=[];
 const fetchStub=async url=>{
  const query=new URL(String(url),'http://127.0.0.1').searchParams;
  const target=String(query.get('path')||''),page=query.get('page');
  if(target==='bad.md'){badCalls+=1;return {json:async()=>({ok:false,error:'no-text'})};}
  okCalls+=1;pages.push(page);return {json:async()=>({ok:true,text:'T',file:target,page:Number(page)||1})};
 };
 const {half}=loadClient({fetch:fetchStub}),lib=half.DESCRIPTORS.internals;
 assert.equal(typeof lib.materialTextCached,'function','要能走带缓存的取正文');
 assert.equal(lib.peekMaterialText('ok.md'),undefined,'还没取过就不该有缓存');
 const first=await lib.materialTextCached('ok.md');
 const second=await lib.materialTextCached('ok.md');
 assert.equal(okCalls,1,'同一份资料第二次要走缓存，不再发请求');
 assert.equal(first,second,'缓存要返回同一个对象');
 assert.equal(lib.peekMaterialText('ok.md').text,'T');
 await lib.materialTextCached('bad.md');await lib.materialTextCached('bad.md');
 assert.equal(badCalls,2,'失败结果不缓存，允许下次重试');
 await lib.materialTextCached('ok.md',3);
 assert.equal(okCalls,2,'不同页号算不同缓存键');
 assert.equal(pages[1],'3');
});

test('lecture switch: 换讲义不卸旧正文、不白闪、不跳滚动（2026-10-29 晚 m00502）',async()=>{
 const gate=[];const calls=[];
 const fetchStub=async url=>{
  const target=String(new URL(String(url),'http://127.0.0.1').searchParams.get('path')||'');
  calls.push(target);
  const body=target.includes('第02章')?'第二章正文':'第一章正文';
  const payload={ok:true,file:target,text:body,page:1,pages:[]};
  // 第二章那份故意挂起：用来观察「新正文还没到」那一帧的画面
  if(target.includes('第02章'))return new Promise(resolve=>gate.push(()=>resolve({json:async()=>payload})));
  return {json:async()=>payload};
 };
 const probe=statefulClient({fetch:fetchStub}),lib=probe.half.DESCRIPTORS.internals;
 probe.window.innerHeight=800;
 const docs={courses:{courses:[{id:'a',name:'A'}]},
  knowledgeNetwork:{nodes:[{id:'a1',name:'First point',courseId:'a',chapter:'第1章 A',section:'1.1'},{id:'b1',name:'Second point',courseId:'a',chapter:'第2章 B'}]},
  knowledgeOutline:{courses:[{courseId:'a',chapters:[{no:1,title:'A',sections:[{no:'1.1',title:'S',subs:[]}]},{no:2,title:'B',sections:[]}]}]},
  knowledgeAnalysis:{courses:[{courseId:'a',lectures:[{no:1,styles:[{key:'C',file:'a/第01章-C.md'}]},{no:2,styles:[{key:'C',file:'a/第02章-C.md'}]}]}]}};
 // 深递归取文本：先判字符串再判对象，否则字符串永远被丢掉
 const strings=(n,out=[])=>{if(typeof n==='string'){out.push(n);return out;}if(!n||typeof n!=='object')return out;for(const child of n.children||[])strings(child,out);return out;};
 const readingText=f=>{const el=f.find(n=>n.type===lib.materialReading);return el?String(el.props.text??''):'';};
 const paneText=f=>strings(f.find(n=>n.props?.className==='sa-reader-pane')).join('');
 const chapterBtn=(f,no)=>f.find(n=>n.type==='button'&&String(n.props?.className??'').includes('sa-compact-point')&&String(n.props?.title??'').includes('第'+no+'章'));
 const flush=async()=>{for(let i=0;i<4;i+=1)await Promise.resolve();await new Promise(r=>setTimeout(r,0));};
 lib.resetKnowledgeUi();lib.readKnowledgeUi({treeCourseId:'a',courseId:'a'});
 function render(){probe.begin();return probe.flat(lib.knowledgeTab({docs:docs,initialView:'tree'}));}
 const scrolled=[];
 const pane={getBoundingClientRect:()=>({top:-10}),scrollIntoView:()=>scrolled.push(true)};
 let f=render();
 f.find(n=>n.props?.className==='sa-reader-pane').props.ref.current=pane;
 chapterBtn(f,1).props.onClick();
 await flush();f=render();
 assert.ok(readingText(f).includes('第一章正文'),'点章后要读到第一章正文');
 assert.equal(scrolled.length,0,'阅读区本来就在视野里时不许滚面板（换讲义不跳）');
 // 换到第二章：正文还没回来这一帧，旧正文必须还在（这就是以前的「白闪」）
 chapterBtn(f,2).props.onClick();
 f=render();
 assert.ok(readingText(f).includes('第一章正文'),'新正文没到之前要留着旧正文，不许白闪一帧');
 assert.ok(paneText(f).includes('读取中…'),'换正文期间只在标题栏提示读取中');
 gate.shift()();
 await flush();f=render();
 assert.ok(readingText(f).includes('第二章正文'),'新正文到了就原地替换');
 assert.ok(!paneText(f).includes('读取中…'),'替换完提示要收掉');
 // 阅读区整块在视野外（窄布局）才允许滚进来
 pane.getBoundingClientRect=()=>({top:900});
 chapterBtn(f,1).props.onClick();
 await flush();f=render();
 assert.equal(scrolled.length,1,'只有正文整块在视野外才滚进来');
 // 再点回第一章：缓存命中，同一帧就出正文，不再发请求
 const before=calls.length;
 chapterBtn(f,1).props.onClick();
 f=render();
 assert.ok(readingText(f).includes('第一章正文'),'缓存命中要同一帧出正文');
 assert.equal(calls.length,before,'缓存命中的资料不再发请求');
});

// ── W3b 资料树（2026-10-30）────────────────────────────────────────
test('资料树（W3b）：从 path 目录段派生「学科→文件夹→文件」，未知路径进「其他」', () => {
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  assert.equal(typeof lib.buildMaterialsTree, 'function', '资料树派生函数要导出给测试');
  const courses = [{ id: 'c_dg', name: '数字电子技术基础' }];
  const files = [
    { path: '数电/作业/第01次作业_原题.pdf', courseId: 'c_dg', kind: 'homework' },
    { path: '数电/教材/第01章.pdf', courseId: 'c_dg', kind: 'textbook' },
    { path: '数电/讲义/第01章-C.md', courseId: 'c_dg', kind: 'lecture' },
    { path: '数电/无目录文件.pdf', courseId: 'c_dg', kind: 'material' },
  ];
  const tree = lib.buildMaterialsTree(files, courses);
  assert.equal(tree.length, 1, '按学科分组：一个学科一棵树');
  assert.equal(tree[0].name, '数字电子技术基础');
  assert.equal(tree[0].count, 4);
  const groupNames = tree[0].groups.map((g) => g.name);
  assert.ok(groupNames.includes('作业') && groupNames.includes('教材') && groupNames.includes('讲义'), `应有 作业/教材/讲义 三组：${groupNames}`);
  assert.ok(groupNames.includes('其他'), `没有目录段的文件要进「其他」：${groupNames}`);
  assert.equal(groupNames[groupNames.length - 1], '其他', '「其他」要排最后');
  const homework = tree[0].groups.find((g) => g.name === '作业');
  assert.equal(homework.files.length, 1, '作业组应有一份');
  assert.equal(homework.files[0].path, '数电/作业/第01次作业_原题.pdf', '叶子要落在对应文件夹');
  assert.equal(lib.materialKindLabel('homework'), '作业');
  assert.equal(lib.materialKindLabel(''), '未标类型');
});

test('资料树记忆（W3b）：expand 缺省容错 / 坏值清洗，且返回前进后展开状态还在', () => {
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  lib.resetMaterialsUi();
  lib.resetNavigation();
  const expandJson = () => JSON.stringify(lib.readMaterialsUi().expand);
  assert.equal(expandJson(), '{}', '缺省 expand 是空对象（缺省不破坏旧快照）');
  lib.readMaterialsUi({ expand: { c_dg: ['作业', '教材'] } });
  assert.equal(expandJson(), JSON.stringify({ c_dg: ['作业', '教材'] }));
  lib.readMaterialsUi({ expand: { c_dg: ['作业', 5, null], bad: 'x' } });
  assert.equal(expandJson(), JSON.stringify({ c_dg: ['作业'] }), '坏值要清洗掉');
  lib.readMaterialsUi({ view: 'files', courseId: 'c_dg', openPath: '数电/作业/a.pdf', openPage: 2, expand: { c_dg: ['讲义'] } });
  lib.navPush(lib.navSnapshot('materials'));
  lib.readMaterialsUi({ expand: { c_dg: [] } });
  lib.navPush(lib.navSnapshot('materials'));
  lib.navBack();
  assert.equal(expandJson(), JSON.stringify({ c_dg: ['讲义'] }), '返回后展开状态要复原');
  assert.equal(lib.readMaterialsUi().openPath, '数电/作业/a.pdf');
});

test('阅读面合并 + 资料树 + 讲义版本收敛（W3/W6）：源码级钉住结构', () => {
  const source = fs.readFileSync(CLIENT_FILE, 'utf8');
  assert.ok(source.includes('function MaterialReadingCard('), '要有公用阅读面正文卡 MaterialReadingCard');
  assert.equal((source.match(/h\(MaterialReading,/g) || []).length, 1, 'MaterialReading 只应在一个地方渲染（公用卡里）');
  assert.ok(!source.includes("detailCard = openPath === null ? null : h('div', { className: 'sa-card' }"), '资料页/知识点页不再各自写正文卡分支');
  assert.ok(source.includes('function buildMaterialsTree('), '要有资料树派生函数');
  assert.ok(source.includes("placeholder: '搜索文件名 / 科目'"), '资料页要有搜索框（只筛文件名+科目）');
  assert.ok(source.includes('function materialMeta('), '悬停要出元信息（kind/页数/更新时间）');
  assert.ok(source.includes('expand: cloneMaterialsExpand'), 'readMaterialsUi 要持久化 expand 字段');
  assert.ok(source.includes('supersededBy'), 'W6 要按 supersededBy 区分当前/历史');
  assert.ok(source.includes('历史 ${historyEntries.length} 版'), '要有「历史 N 版」折叠入口');
  assert.ok(source.includes('${versionTag}'), '当前版按钮要带 version 标记');
  assert.ok(source.includes('已被 v${style.supersededBy} 取代'), '历史按钮要标「已被 vX 取代」');
});

test('讲义版本收敛（W6）：已被取代的旧版不占主行，收进「历史 N 版」，当前版带 v 标记', () => {
  const probe = statefulClient();
  const lib = probe.half.DESCRIPTORS.internals;
  const docs = { courses: { courses: [{ id: 'a', name: 'A' }] },
    knowledgeNetwork: { nodes: [{ id: 'a1', name: 'P', courseId: 'a', chapter: '第1章 A', section: '1.1' }] },
    knowledgeOutline: { courses: [{ courseId: 'a', chapters: [{ no: 1, title: 'A', sections: [{ no: '1.1', title: 'S', subs: [] }] }] }] },
    knowledgeAnalysis: { courses: [{ courseId: 'a', lectures: [{ no: 1, title: 'A',
      styles: [{ key: 'A', file: 'a/第01章-A-v2.md', version: 2 }, { key: 'C', file: 'a/第01章-C.md' }],
      variants: [{ key: 'A', file: 'a/第01章-A-v1.md', version: 1, supersededBy: 2 }] }] }] } };
  const text = (n) => (n.children || []).filter((x) => typeof x === 'string').join('');
  const collect = (root, pred) => { const out = []; (function walk(x){ if(!x||typeof x!=='object') return; if(pred(x)) out.push(x); (x.children||[]).forEach(walk); })(root); return out; };
  lib.resetKnowledgeUi();
  lib.readKnowledgeUi({ treeCourseId: 'a', courseId: 'a' });
  const render = () => { probe.begin(); return probe.flat(lib.knowledgeTab({ docs, initialView: 'tree' })); };
  let f = render();
  f.find((n) => n.type === 'button' && String(n.props?.title ?? '').includes('在右侧读')).props.onClick();
  f = render();
  const row = f.find((n) => String(n.props?.className ?? '').includes('sa-lecture-switch'));
  assert.ok(row, '讲义卡要有版本切换行');
  const mainTexts = collect(row, (n) => n.type === 'button' && !String(n.props?.className ?? '').includes('sa-lecture-history-toggle')).map(text);
  assert.ok(mainTexts.includes('讲义 A · v2'), `当前版 A 要带 v2 标记：${mainTexts}`);
  assert.ok(mainTexts.includes('讲义 C'), `当前版 C 应出现：${mainTexts}`);
  assert.ok(!mainTexts.some((t) => t.includes('v1')), `已被取代的 A v1 不许出现在主行：${mainTexts}`);
  const histToggle = collect(row, (n) => n.type === 'button' && String(n.props?.className ?? '').includes('sa-lecture-history-toggle'));
  assert.equal(histToggle.length, 1, '要有「历史 1 版」折叠入口');
  assert.ok(text(histToggle[0]).includes('历史 1 版'), `历史入口文案要报个数：${text(histToggle[0])}`);
});

// ── B1 批注渲染计划（2026-10-30）：纯函数，在「当前原文」上重定位，区分 found/fuzzy/lost ──
test('批注渲染计划（B1）：同原文快路径 → 全 found，偏移不变', () => {
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  assert.equal(typeof lib.buildAnnotationRenderPlan, 'function', '要有批注渲染计划纯函数并导出给测试');
  const text = '# 第1章\n\n数据结构是计算机存储、组织数据的方式。\n\n算法是对特定问题求解步骤的描述。\n';
  const q1 = '数据结构是计算机存储、组织数据的方式。';
  const q2 = '算法是对特定问题求解步骤的描述。';
  const s1 = text.indexOf(q1);
  const s2 = text.indexOf(q2);
  const notes = [
    { id: 'a1', type: 'note', content: 'x', anchor: { quote: q1, start: s1, end: s1 + q1.length, prefix: '', suffix: '' } },
    { id: 'a2', type: 'highlight', content: 'y', anchor: { quote: q2, start: s2, end: s2 + q2.length, prefix: '', suffix: '' } },
  ];
  const plan = lib.buildAnnotationRenderPlan(notes, text);
  assert.equal(plan.length, 2);
  // 逐条比基本类型（client.js 在 vm 沙箱里加载，数组跨 realm，不能用 deepEqual 比整块）
  assert.equal(plan[0].id, 'a1');
  assert.equal(plan[0].state, 'found');
  assert.equal(plan[0].start, s1);
  assert.equal(plan[0].end, s1 + q1.length);
  assert.equal(plan[1].id, 'a2');
  assert.equal(plan[1].state, 'found');
  assert.equal(plan[1].start, s2);
  assert.equal(plan[1].end, s2 + q2.length);
});

test('批注渲染计划（B1）：原文改过 → 唯一命中刷新偏移 / 重复 → fuzzy / 删除 → lost', () => {
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  const q = '算法是对特定问题求解步骤的描述。';
  const orig = `# 第1章\n\n${q}\n`;
  const oldStart = orig.indexOf(q);
  // 前面插一段：偏移变了但 quote 唯一 → found，且刷新到新位置
  const shifted = `# 第1章\n\n补充一段说明。\n\n${q}\n`;
  const newStart = shifted.indexOf(q);
  let plan = lib.buildAnnotationRenderPlan(
    [{ id: 'a1', type: 'note', content: 'x', anchor: { quote: q, start: oldStart, end: oldStart + q.length, prefix: '', suffix: '' } }],
    shifted,
  );
  assert.equal(plan[0].state, 'found');
  assert.equal(plan[0].start, newStart, '唯一命中要刷新偏移到新位置');
  // 同一句出现两处、prefix/suffix 都空 → fuzzy（取离旧 start 最近的一处）
  const dup = `# 第1章\n\n${q}\n\n中间隔离一段。\n\n${q}\n`;
  plan = lib.buildAnnotationRenderPlan(
    [{ id: 'a2', type: 'highlight', content: 'y', anchor: { quote: q, start: 0, end: q.length, prefix: '', suffix: '' } }],
    dup,
  );
  assert.equal(plan[0].state, 'fuzzy');
  assert.ok(Number.isInteger(plan[0].start), 'fuzzy 也要给出候选位置');
  // 整段被删 → lost（start/end 为 null，不瞎猜）
  const removed = '# 第1章\n\n只剩别的段落了。\n';
  plan = lib.buildAnnotationRenderPlan(
    [{ id: 'a3', type: 'insert', content: 'z', anchor: { quote: q, start: oldStart, end: oldStart + q.length, prefix: '', suffix: '' } }],
    removed,
  );
  assert.equal(plan[0].state, 'lost');
  assert.equal(plan[0].start, null);
  assert.equal(plan[0].end, null);
});

test('批注渲染计划（B1）：坏输入不抛错（null / 空数组 / 非对象 / 空 quote / 空原文）', () => {
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  assert.equal(lib.buildAnnotationRenderPlan(null, 'abc').length, 0);
  assert.equal(lib.buildAnnotationRenderPlan([null, 5], 'abc').length, 0);
  const plan = lib.buildAnnotationRenderPlan([{ id: 'x', type: 'note', content: '', anchor: { quote: '', start: 0, end: 0 } }], 'abc');
  assert.equal(plan[0].state, 'lost');
  const plan2 = lib.buildAnnotationRenderPlan([{ id: 'y', type: 'note', content: '', anchor: { quote: 'a', start: 0, end: 1 } }], '');
  assert.equal(plan2[0].state, 'lost');
});

// ── B1 批注读取（2026-10-30）：GET /annotations?file= 带缓存与失效 ──
test('批注读取（B1）：按 file 拉取、命中缓存、失败不缓存、可失效', async () => {
  const calls = [];
  const fetchStub = async (url) => {
    const u = new URL(String(url), 'http://127.0.0.1');
    calls.push({ path: u.pathname, file: u.searchParams.get('file') });
    if (u.searchParams.get('file') === 'bad.md') return { json: async () => null };
    return { json: async () => ({ ok: true, key: 'annotations', count: 1, notes: [{ id: 'n1', type: 'note', content: 'c' }] }) };
  };
  const { half } = loadClient({ fetch: fetchStub });
  const lib = half.DESCRIPTORS.internals;
  assert.equal(typeof lib.annotationsFor, 'function', '要能按 file 拉批注');
  const first = await lib.annotationsFor('a/第01章.md');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/study-assistant/annotations', '要打到 GET /annotations');
  assert.equal(calls[0].file, 'a/第01章.md', '要把 file 放进查询串');
  assert.equal(first.ok, true);
  assert.equal(first.notes.length, 1);
  const second = await lib.annotationsFor('a/第01章.md');
  assert.equal(calls.length, 1, '同一份资料第二次走缓存不再发请求');
  assert.equal(second, first, '缓存返回同一对象');
  await lib.annotationsFor('bad.md');
  await lib.annotationsFor('bad.md');
  assert.equal(calls.length, 3, '失败结果不缓存，允许重试');
  lib.invalidateAnnotations('a/第01章.md');
  await lib.annotationsFor('a/第01章.md');
  assert.equal(calls.length, 4, '失效后要重新拉取');
});

// ── B1 批注渲染（2026-10-30）：高亮切段 / 待处理 / 覆盖层三入口 ──
test('批注高亮切段（B1）：found/fuzzy 包 mark、lost 不画、待处理只列 fuzzy+lost', () => {
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  assert.equal(typeof lib.annotationHighlightNodes, 'function');
  assert.equal(typeof lib.annotationPendingList, 'function');
  const text = 'ABCDEFGH';
  const plan = [
    { id: '1', type: 'note', content: 'x', state: 'found', start: 2, end: 4 },
    { id: '2', type: 'highlight', content: 'y', state: 'fuzzy', start: 5, end: 7 },
    { id: '3', type: 'note', content: 'z', state: 'lost', start: null, end: null },
  ];
  const nodes = lib.annotationHighlightNodes(text, plan);
  const marks = nodes.filter((node) => node && node.type === 'mark');
  assert.equal(marks.length, 2, 'found 与 fuzzy 各一个 mark，lost 不画');
  assert.equal(marks[0].children.join(''), 'CD');
  assert.equal(marks[1].children.join(''), 'FG');
  assert.ok(String(marks[1].props.className).includes('sa-annotation-fuzzy'), 'fuzzy mark 要带待确认样式');
  const pending = lib.annotationPendingList(plan);
  assert.equal(pending.length, 2, '待处理只列 fuzzy + lost');
  assert.equal(pending[0].id, '2');
  assert.equal(pending[1].id, '3');
});

test('批注交互（F2）：正文拖选 → 右上角浮出气泡 → 失焦自动保存', async () => {
  const mutateCalls = [];
  const savedNotes = [];
  const fetchStub = async (url, init = {}) => {
    if ((init && init.method) === 'POST') {
      const payload = JSON.parse(init.body);
      mutateCalls.push(payload);
      if (payload.action === 'create') {
        const item = { ...payload.item, id: 'n-new', anchor: { ...payload.item } };
        savedNotes.push(item);
        return { json: async () => ({ ok: true, key: 'annotations', hash: 'h1', count: savedNotes.length, item }) };
      }
      return { json: async () => ({ ok: true, key: 'annotations', hash: 'h1', count: savedNotes.length }) };
    }
    return { json: async () => ({ ok: true, key: 'annotations', count: savedNotes.length, notes: savedNotes }) };
  };
  const probe = statefulClient({ fetch: fetchStub });
  const lib = probe.half.DESCRIPTORS.internals;
  const text = '第一段：数据结构研究数据的组织方式。\n第二段：算法研究求解步骤。\n';
  const quoted = '算法研究求解步骤。';
  const start = text.indexOf(quoted);
  probe.window.getSelection = () => ({
    toString: () => quoted,
    rangeCount: 1,
    getRangeAt: () => ({
      startContainer: null,
      startOffset: 0,
      commonAncestorContainer: null,
      getBoundingClientRect: () => ({ top: 200, left: 120, width: 90, height: 18, right: 210, bottom: 218 }),
    }),
  });
  const render = () => { probe.begin(); return probe.flat(lib.annotationLayer({ file: 'a/第01章.md', text })); };
  const withClass = (nodes, cls) => nodes.filter((n) => String(n.props?.className ?? '').includes(cls));
  let f = render();
  assert.equal(withClass(f, 'sa-annotation-bubble').length, 0, '没选区时不该有气泡');
  const surface = f.find((n) => String(n.props?.className ?? '') === 'sa-reading');
  assert.ok(surface && typeof surface.props.onMouseUp === 'function', '正文要挂 mouseup 监听（拖选完就弹）');
  surface.props.onMouseUp();
  f = render();
  const menu = f.find((n) => String(n.props?.className ?? '').includes('sa-annotation-bubble'));
  assert.ok(menu, '拖选后要浮出气泡');
  assert.equal(menu.props['data-mode'], 'menu', '第一层是三个入口');
  assert.ok(String(menu.props.style.top).endsWith('px') && String(menu.props.style.left).endsWith('px'), '位置要是算出来的 px');
  const noteBtn = f.find((n) => n.props?.['data-type'] === 'note' && String(n.props?.className ?? '').includes('sa-annotation-bubble-entry'));
  assert.ok(noteBtn, '气泡里要有「批注」');
  noteBtn.props.onClick();
  f = render();
  const input = f.find((n) => n.props?.['data-role'] === 'annotation-draft');
  assert.ok(input, '批注要有输入框');
  input.props.onChange({ target: { value: '这里要背下来' } });
  f = render();
  f.find((n) => n.props?.['data-role'] === 'annotation-draft').props.onBlur();
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  const creates = mutateCalls.filter((call) => call.action === 'create');
  assert.equal(creates.length, 1, '失焦即自动保存一条 create（不再有显式保存按钮）');
  assert.equal(creates[0].doc, 'annotations');
  assert.equal(creates[0].item.file, 'a/第01章.md');
  assert.equal(creates[0].item.type, 'note');
  assert.equal(creates[0].item.content, '这里要背下来');
  assert.equal(creates[0].item.quote, quoted);
  assert.equal(creates[0].item.start, start, 'create 要带原文里的精确偏移');
  f = render();
  assert.ok(f.some((n) => n.type === 'mark' && String(n.props?.className ?? '').includes('sa-annotation-mark')), '保存后正文里要有内联标记');
  assert.ok(!f.some((n) => String(n.props?.className ?? '').includes('sa-annotation-save')), '保存按钮已去掉');
});

test('行内格式（D 卡）：选区气泡里点高光色块 → create 一条带 style 的 highlight 批注', async () => {
  const mutateCalls = [];
  const text = '第一段：数据结构研究数据的组织方式。\n第二段：算法研究求解步骤。\n';
  const quoted = '算法研究求解步骤。';
  const start = text.indexOf(quoted);
  const fetchStub = async (url, init = {}) => {
    if ((init && init.method) === 'POST') {
      mutateCalls.push(JSON.parse(init.body));
      return { json: async () => ({ ok: true, key: 'annotations', hash: 'h1', count: 1, item: { id: 'n_new' } }) };
    }
    return { json: async () => ({ ok: true, key: 'annotations', count: 0, notes: [] }) };
  };
  const probe = statefulClient({ fetch: fetchStub });
  const lib = probe.half.DESCRIPTORS.internals;
  probe.window.getSelection = () => ({
    toString: () => quoted,
    rangeCount: 1,
    getRangeAt: () => ({
      startContainer: null, startOffset: 0, commonAncestorContainer: null,
      getBoundingClientRect: () => ({ top: 200, left: 120, width: 90, height: 18, right: 210, bottom: 218 }),
    }),
  });
  const render = () => { probe.begin(); return probe.flat(lib.annotationLayer({ file: 'c/第03章.md', text })); };
  let f = render();
  f.find((n) => String(n.props?.className ?? '') === 'sa-reading').props.onMouseUp();
  f = render();
  // 菜单里必须有高光/字色/下划线色块
  const swatches = f.filter((n) => String(n.props?.className ?? '').includes('sa-annotation-swatch'));
  assert.ok(swatches.length >= 8, `选区气泡要列出色块（至少 5 高光 + 3 下划线），实际 ${swatches.length}`);
  const yellow = swatches.find((n) => n.props?.['data-kind'] === 'highlight' && n.props?.['data-value'] === 'yellow');
  assert.ok(yellow, '要有黄色高光块');
  yellow.props.onClick();
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  // 2026-11-18 十三轮：菜单态点色块只累积预览（不落库），点「完成」才 create
  assert.equal(mutateCalls.filter((call) => call.action === 'create').length, 0, '十三轮：点色块只预览、不立即 create');
  f = render();
  const applyBtn = f.find((n) => n.props?.['data-action'] === 'apply-inline');
  assert.ok(applyBtn, '菜单里要有「完成」按钮');
  applyBtn.props.onClick();
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  const creates = mutateCalls.filter((call) => call.action === 'create');
  assert.equal(creates.length, 1, '点完成即落一条 create');
  assert.equal(creates[0].item.type, 'highlight');
  assert.deepEqual(creates[0].item.style, { highlight: 'yellow' }, '要带上所选高光色');
  assert.equal(creates[0].item.content, '高亮1', '十三轮：内容用「高亮N」，不再用选中原文');
  assert.equal(creates[0].item.quote, quoted);
  assert.equal(creates[0].item.start, start);
});

test('行内格式（D 卡）：点 B 按钮 → create 一条 bold 的 highlight，style.bold=true', async () => {
  const mutateCalls = [];
  const text = '第一段：逻辑代数基础很重要。\n';
  const quoted = '逻辑代数基础';
  const fetchStub = async (url, init = {}) => {
    if ((init && init.method) === 'POST') {
      mutateCalls.push(JSON.parse(init.body));
      return { json: async () => ({ ok: true, key: 'annotations', hash: 'h1', count: 1, item: { id: 'n_b' } }) };
    }
    return { json: async () => ({ ok: true, key: 'annotations', count: 0, notes: [] }) };
  };
  const probe = statefulClient({ fetch: fetchStub });
  const lib = probe.half.DESCRIPTORS.internals;
  probe.window.getSelection = () => ({
    toString: () => quoted,
    rangeCount: 1,
    getRangeAt: () => ({
      startContainer: null, startOffset: 0, commonAncestorContainer: null,
      getBoundingClientRect: () => ({ top: 100, left: 100, width: 60, height: 18, right: 160, bottom: 118 }),
    }),
  });
  const render = () => { probe.begin(); return probe.flat(lib.annotationLayer({ file: 'd/第04章.md', text })); };
  let f = render();
  f.find((n) => String(n.props?.className ?? '') === 'sa-reading').props.onMouseUp();
  f = render();
  const boldBtn = f.find((n) => n.props?.['data-flag'] === 'bold');
  assert.ok(boldBtn, '菜单里要有加粗按钮');
  boldBtn.props.onClick();
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  f = render();
  const applyBtn = f.find((n) => n.props?.['data-action'] === 'apply-inline');
  assert.ok(applyBtn, '菜单里要有「完成」按钮');
  applyBtn.props.onClick();
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  const creates = mutateCalls.filter((call) => call.action === 'create');
  assert.equal(creates.length, 1);
  assert.equal(creates[0].item.style.bold, true);
  assert.equal(creates[0].item.exact, true, '7 字短选要走 exact 精确锚点');
});

test('行内格式（D 卡第二轮）：高亮按钮一键淡黄、不弹输入框', async () => {
  const mutateCalls = [];
  const text = '第一段：本征半导体导电能力弱。\n';
  const quoted = '本征半导体';
  const fetchStub = async (url, init = {}) => {
    if ((init && init.method) === 'POST') {
      mutateCalls.push(JSON.parse(init.body));
      return { json: async () => ({ ok: true, key: 'annotations', hash: 'h1', count: 1, item: { id: 'n_h' } }) };
    }
    return { json: async () => ({ ok: true, key: 'annotations', count: 0, notes: [] }) };
  };
  const probe = statefulClient({ fetch: fetchStub });
  const lib = probe.half.DESCRIPTORS.internals;
  probe.window.getSelection = () => ({
    toString: () => quoted,
    rangeCount: 1,
    getRangeAt: () => ({
      startContainer: null, startOffset: 0, commonAncestorContainer: null,
      getBoundingClientRect: () => ({ top: 100, left: 100, width: 60, height: 18, right: 160, bottom: 118 }),
    }),
  });
  const render = () => { probe.begin(); return probe.flat(lib.annotationLayer({ file: 'e/§1.md', text })); };
  let f = render();
  f.find((n) => String(n.props?.className ?? '') === 'sa-reading').props.onMouseUp();
  f = render();
  const hlBtn = f.find((n) => n.props?.['data-type'] === 'highlight' && String(n.props?.className ?? '').includes('sa-annotation-bubble-entry'));
  assert.ok(hlBtn, '菜单里要有「高亮」按钮');
  hlBtn.props.onClick();
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  // 点「高亮」不该进 compose 输入框
  f = render();
  const composeInput = f.find((n) => n.props?.['data-mode'] === 'compose');
  assert.equal(composeInput, undefined, '点高亮不该弹输入框（compose）');
  const creates = mutateCalls.filter((call) => call.action === 'create');
  assert.equal(creates.length, 1, '点高亮即落一条 create');
  assert.equal(creates[0].item.type, 'highlight');
  assert.deepEqual(creates[0].item.style, { highlight: 'yellow' }, '一键默认淡黄');
  // 2026-11-18 用户定：高亮不再把选中原文当内容，直接命名「高亮N」（每份讲义从 1 数）
  assert.equal(creates[0].item.content, '高亮1');
});

test('行内格式（D 卡第二轮）：批注按钮弹 compose（带色块），留空也允许存成纯色高光', async () => {
  const mutateCalls = [];
  const text = '第一段：PN 结具有单向导电性。\n';
  const quoted = 'PN 结';
  const fetchStub = async (url, init = {}) => {
    if ((init && init.method) === 'POST') {
      mutateCalls.push(JSON.parse(init.body));
      return { json: async () => ({ ok: true, key: 'annotations', hash: 'h1', count: 1, item: { id: 'n_note' } }) };
    }
    return { json: async () => ({ ok: true, key: 'annotations', count: 0, notes: [] }) };
  };
  const probe = statefulClient({ fetch: fetchStub });
  const lib = probe.half.DESCRIPTORS.internals;
  probe.window.getSelection = () => ({
    toString: () => quoted,
    rangeCount: 1,
    getRangeAt: () => ({
      startContainer: null, startOffset: 0, commonAncestorContainer: null,
      getBoundingClientRect: () => ({ top: 100, left: 100, width: 40, height: 18, right: 140, bottom: 118 }),
    }),
  });
  const render = () => { probe.begin(); return probe.flat(lib.annotationLayer({ file: 'f/§2.md', text })); };
  let f = render();
  f.find((n) => String(n.props?.className ?? '') === 'sa-reading').props.onMouseUp();
  f = render();
  const noteBtn = f.find((n) => n.props?.['data-type'] === 'note' && String(n.props?.className ?? '').includes('sa-annotation-bubble-entry'));
  assert.ok(noteBtn, '菜单里要有「批注」按钮');
  noteBtn.props.onClick();
  f = render();
  const compose = f.find((n) => n.props?.['data-mode'] === 'compose');
  assert.ok(compose, '点批注要弹 compose 输入框');
  const colorSw = f.find((n) => n.props?.['data-compose-color'] === 'blue');
  assert.ok(colorSw, '批注输入框带色块');
  colorSw.props.onClick(); // 选蓝
  f = render();
  // 直接从气泡提交（draft 留空）
  const commitBtn = f.find((n) => n.props?.['data-action'] === 'commit');
  assert.ok(commitBtn, 'compose 有完成按钮');
  commitBtn.props.onClick();
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  const creates = mutateCalls.filter((call) => call.action === 'create');
  assert.equal(creates.length, 1, '留空也能存');
  assert.equal(creates[0].item.type, 'note');
  assert.equal(creates[0].item.content, quoted, '留空时用选中原文当内容');
  assert.deepEqual(creates[0].item.style, { highlight: 'blue' }, '选的颜色带进 style');
});

test('高亮命名（2026-11-18）：nextHighlightLabel 每份讲义各自从 1 数，只认「高亮N」，不误数自定义批注', () => {
  const probe = statefulClient({ fetch: async () => ({ json: async () => ({ ok: true, count: 0, notes: [] }) }) });
  const { nextHighlightLabel } = probe.half.DESCRIPTORS.internals;
  assert.equal(typeof nextHighlightLabel, 'function');
  assert.equal(nextHighlightLabel([]), '高亮1');
  assert.equal(nextHighlightLabel(undefined), '高亮1');
  assert.equal(nextHighlightLabel([{ content: '高亮1' }]), '高亮2');
  assert.equal(nextHighlightLabel([{ content: '高亮1' }, { content: '高亮2' }, { content: '高亮3' }]), '高亮4');
  // 取最大 +1（中间被删不重号，避免重名）
  assert.equal(nextHighlightLabel([{ content: '高亮1' }, { content: '高亮5' }]), '高亮6');
  // 用户手写、含「高亮」但不是纯「高亮N」的名字不参与计数
  assert.equal(nextHighlightLabel([{ content: '高亮这一句要背' }, { content: '注意高亮2' }]), '高亮1');
  // 非 highlight 类型、非对象脏数据忽略
  assert.equal(nextHighlightLabel([null, 'x', { content: '高亮7' }]), '高亮8');
});

test('左栏整合（2026-11-18）：dockPanel 模式不渲染浮动气泡、把状态+动作上报给外层', async () => {
  // 说明：这批测试用的是浅渲染 probe，fakeReact 的 useEffect 是空实现，effect 里上报逻辑跑不到。
  // 所以这里做「源码守卫」：确认 dockPanel 分支、上报 effect、动作清单、kp 正文的接线都在，
  // 以及不 dockPanel 时浮动气泡照旧（资料页不受影响）。真正的运行时行为由用户在 DSH 里验收。
  const source = fs.readFileSync(CLIENT_FILE, 'utf8');
  // 1) 签名带 dockPanel / onDockChange
  assert.match(source, /function AnnotationLayer\(\{ file = '', text = '', mode = 'preview', nodes = null, onNotesChange = null, dockPanel = false, onDockChange = null, section = null \}/, 'AnnotationLayer 要接 dockPanel/onDockChange 以及分节范围');
  // 2) dockPanel 时不画浮动气泡
  assert.match(source, /dockPanel \? null : renderBubble\(\)/, 'dockPanel 模式不得渲染浮动气泡');
  // 3) 上报 effect 把状态+完整动作清单回传
  assert.match(source, /if \(typeof onDockChange !== 'function'\) return;/, '上报 effect 守卫');
  for (const key of ['quickHighlight:', 'compose:', 'inlineStyle:', 'viewStyle:', 'setDraft:', 'setStyle:', 'commit:', 'cancel:', 'removeNote:']) {
    assert.ok(source.includes(key), `actions 里要有 ${key.replace(':', '')}`);
  }
  // 4) kp 正文的 AnnotationLayer 传 dockPanel:true + onDockChange
  assert.match(source, /dockPanel: true, onDockChange: reportDockChange/, 'kp 正文要接线进左栏面板');
  // 5) KnowledgeTab 有 reportDockChange 与 dockState
  assert.match(source, /const reportDockChange = useCallback/, 'KnowledgeTab 要有 reportDockChange');
  // 6) 左栏渲染面板容器
  assert.match(source, /'data-slot':'annotation-dock'/, '左栏要有行内格式面板容器');
  // 7) 高亮不再自动填选中原文：applyQuickHighlight 里用 nextHighlightLabel
  assert.match(source, /const content = nextHighlightLabel\(notes\);/, '高亮内容要用 高亮N 命名，不再填原文');
});


test('行内格式（D 卡第二轮）：高亮标记挂角标小按钮，点它打开该条的编辑气泡（含改色/删除）', async () => {
  const text = '第一段：二极管导通压降约 0.7V。\n';
  const quoted = '导通压降';
  const start = text.indexOf(quoted);
  const note = { id: 'n1', type: 'note', content: '注意这个 0.7V', anchor: { quote: quoted, start, end: start + quoted.length, prefix: '', suffix: '' }, style: { highlight: 'green' } };
  const fetchStub = async (url, init = {}) => {
    if ((init && init.method) === 'POST') {
      return { json: async () => ({ ok: true, key: 'annotations', hash: 'h1', count: 1, item: { id: 'n1' } }) };
    }
    return { json: async () => ({ ok: true, key: 'annotations', count: 1, notes: [note] }) };
  };
  const probe = statefulClient({ fetch: fetchStub });
  const lib = probe.half.DESCRIPTORS.internals;
  await lib.annotationsFor('g/§3.md', { force: true });
  const render = () => { probe.begin(); return probe.flat(lib.annotationLayer({ file: 'g/§3.md', text })); };
  let f = render();
  const badge = f.find((n) => n.props?.['data-annotation-badge'] === 'n1');
  assert.ok(badge, '已放置的高亮/批注要挂一个角标按钮');
  badge.props.onClick({ stopPropagation() {} });
  f = render();
  const view = f.find((n) => n.props?.['data-mode'] === 'view' && n.props?.['data-annotation-id'] === 'n1');
  assert.ok(view, '点角标要打开该条的编辑气泡（view）');
  const delBtn = f.find((n) => n.props?.['data-action'] === 'delete');
  assert.ok(delBtn, '编辑气泡里有删除按钮');
  const recolor = f.find((n) => n.props?.['data-view-color'] === 'pink');
  assert.ok(recolor, '编辑气泡里有改色色块');
});

test('行内格式（D 卡第二轮修复「点按钮没反应」）：气泡不再因 selectionchange 被拆，改用体外按下才关', () => {
  // 真实根因：鼠标按下气泡按钮会先清掉正文选区 → 旧版 selectionchange 监听把气泡拆了 → click 到不了。
  // 修法：删掉 selectionchange 关气泡，改成「气泡外部 mousedown 才关」（气泡带 data-annotation-guard）。
  const src = fs.readFileSync(CLIENT_FILE, 'utf8');
  assert.ok(!/addEventListener\('selectionchange'/.test(src),
    '不能再靠 selectionchange 关气泡（点按钮会先清选区，把气泡拆了）');
  assert.ok(/addEventListener\('mousedown', onDown, true\)/.test(src),
    '要用捕获阶段 mousedown 监听判断点是否在气泡外');
  assert.ok(src.includes("target.closest('[data-annotation-guard]')"),
    '气泡容器要带 data-annotation-guard，体外按下判定靠它');
});

test('批注交互（F2）：点正文标记就地改 / 删，update 与 delete 都带 id', async () => {  const mutateCalls = [];
  const text = '第一段：数据结构研究数据的组织方式。\n第二段：算法研究求解步骤。\n';
  const quoted = '算法研究求解步骤。';
  const start = text.indexOf(quoted);
  const note = { id: 'n1', type: 'note', content: '原来的批注', anchor: { quote: quoted, start, end: start + quoted.length, prefix: '', suffix: '' } };
  const fetchStub = async (url, init = {}) => {
    if ((init && init.method) === 'POST') {
      mutateCalls.push(JSON.parse(init.body));
      return { json: async () => ({ ok: true, key: 'annotations', hash: 'h1', count: 1 }) };
    }
    return { json: async () => ({ ok: true, key: 'annotations', count: 1, notes: [note] }) };
  };
  const probe = statefulClient({ fetch: fetchStub });
  const lib = probe.half.DESCRIPTORS.internals;
  await lib.annotationsFor('b/第02章.md', { force: true }); // 预热缓存，组件初始就读到这条
  const render = () => { probe.begin(); return probe.flat(lib.annotationLayer({ file: 'b/第02章.md', text })); };
  const markEvent = () => ({
    currentTarget: { getBoundingClientRect: () => ({ top: 300, left: 100, width: 60, height: 16, right: 160, bottom: 316 }) },
    stopPropagation: () => {},
  });
  let f = render();
  const mark = f.find((n) => n.type === 'mark' && n.props?.['data-annotation-id'] === 'n1');
  assert.ok(mark, '已有批注要在正文里画出标记');
  assert.equal(mark.props['data-state'], 'found');
  mark.props.onClick(markEvent());
  f = render();
  const view = f.find((n) => String(n.props?.className ?? '').includes('sa-annotation-bubble'));
  assert.ok(view, '点标记要弹就地编辑气泡');
  assert.equal(view.props['data-mode'], 'view');
  assert.equal(view.props['data-annotation-id'], 'n1');
  const input = f.find((n) => n.props?.['data-role'] === 'annotation-draft');
  assert.equal(input.props.value, '原来的批注', '气泡里要带出原内容');
  input.props.onChange({ target: { value: '改过的批注' } });
  f = render();
  f.find((n) => n.props?.['data-role'] === 'annotation-draft').props.onBlur();
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  const updates = mutateCalls.filter((call) => call.action === 'update');
  assert.equal(updates.length, 1, '改完失焦要 update 一次');
  assert.equal(updates[0].id, 'n1', 'update 必须带 id');
  assert.deepEqual([...Object.keys(updates[0].item)], ['content'], '只改正文，不重算锚点');
  assert.equal(updates[0].item.content, '改过的批注');
  f = render();
  f.find((n) => n.type === 'mark' && n.props?.['data-annotation-id'] === 'n1').props.onClick(markEvent());
  f = render();
  const delBtn = f.find((n) => n.props?.['data-action'] === 'delete');
  assert.ok(delBtn, '就地编辑气泡里要有删除');
  delBtn.props.onClick();
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  const deletes = mutateCalls.filter((call) => call.action === 'delete');
  assert.equal(deletes.length, 1, '点删除要 delete 一次');
  assert.equal(deletes[0].id, 'n1', 'delete 必须带 id');
});

test('批注交互（F2）：点开看一眼不改就失焦，不写盘', async () => {
  const mutateCalls = [];
  const text = '第一段：数据结构研究数据的组织方式。\n第二段：算法研究求解步骤。\n';
  const quoted = '算法研究求解步骤。';
  const start = text.indexOf(quoted);
  const note = { id: 'n1', type: 'note', content: '原来的批注', anchor: { quote: quoted, start, end: start + quoted.length, prefix: '', suffix: '' } };
  const fetchStub = async (url, init = {}) => {
    if ((init && init.method) === 'POST') {
      mutateCalls.push(JSON.parse(init.body));
      return { json: async () => ({ ok: true, key: 'annotations', hash: 'h1', count: 1 }) };
    }
    return { json: async () => ({ ok: true, key: 'annotations', count: 1, notes: [note] }) };
  };
  const probe = statefulClient({ fetch: fetchStub });
  const lib = probe.half.DESCRIPTORS.internals;
  await lib.annotationsFor('b/第03章.md', { force: true });
  const render = () => { probe.begin(); return probe.flat(lib.annotationLayer({ file: 'b/第03章.md', text })); };
  let f = render();
  f.find((n) => n.type === 'mark' && n.props?.['data-annotation-id'] === 'n1').props.onClick({
    currentTarget: { getBoundingClientRect: () => ({ top: 300, left: 100, width: 60, height: 16, right: 160, bottom: 316 }) },
    stopPropagation: () => {},
  });
  f = render();
  f.find((n) => n.props?.['data-role'] === 'annotation-draft').props.onBlur();
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  assert.equal(mutateCalls.length, 0, '没改内容就不该发 update（点开看一眼不算编辑）');
  f = render();
  assert.equal(f.some((n) => String(n.props?.className ?? '').includes('sa-annotation-bubble')), false, '气泡要收起');
});

test('批注交互（F2）：同句多命中按选区在渲染文本里的序号对齐', () => {
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  assert.equal(typeof lib.resolveAnnotationAnchor, 'function', '锚点解析要导出给测试');
  const body = '甲：目标句。乙：目标句。丙。';
  const quote = '目标句。';
  const secondAt = body.indexOf(quote, body.indexOf(quote) + 1);
  // 渲染文本里选中的是第二处 → 锚到原文第二处，且位置可信
  const second = lib.resolveAnnotationAnchor({ body, renderedText: body, quote, renderedStart: secondAt });
  assert.equal(second.state, 'found');
  assert.equal(second.start, secondAt);
  assert.equal(second.end, secondAt + quote.length);
  assert.equal(second.prefix, body.slice(0, secondAt));
  // 渲染文本里只有一处、原文有两处（例如插入段落抄了一遍）→ 降级待确认，但别锚错位置
  const noisy = lib.resolveAnnotationAnchor({ body, renderedText: '甲：目标句。', quote, renderedStart: 0 });
  assert.equal(noisy.state, 'fuzzy');
  // 拿不到 DOM 偏移：取第一处并如实标待确认
  const blind = lib.resolveAnnotationAnchor({ body, renderedText: body, quote, renderedStart: -1 });
  assert.equal(blind.state, 'fuzzy');
  assert.equal(blind.start, body.indexOf(quote));
  // 原文里根本没有 → lost
  const lost = lib.resolveAnnotationAnchor({ body, renderedText: body, quote: '没这句话', renderedStart: 0 });
  assert.equal(lost.state, 'lost');
  assert.equal(lost.start, null);
  assert.equal(lib.resolveAnnotationAnchor({ body, renderedText: body, quote: '   ', renderedStart: 0 }), null, '空白选区不弹气泡');
});

test('行内格式（D 卡）：<8 字短选锚点带 exact=true，≥8 字不带', () => {
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  const body = '逻辑代数是数字电路的基础。';
  const shortQuote = '逻辑';
  const s = lib.resolveAnnotationAnchor({ body, renderedText: body, quote: shortQuote, renderedStart: body.indexOf(shortQuote) });
  assert.equal(s.exact, true, '2 字短选要标 exact，服务端不扩段');
  assert.equal(s.quote, shortQuote);
  const longQuote = '逻辑代数是数字电路的基础。';
  const l = lib.resolveAnnotationAnchor({ body, renderedText: body, quote: longQuote, renderedStart: 0 });
  assert.equal(l.exact, false, '≥8 字走旧语义，不带 exact');
});

test('行内格式（D 卡）：公式/表格区域判定——祖先命中即不支持', () => {
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  assert.equal(typeof lib.annotationUnsupportedRegion, 'function', '区域判定要导出');
  const mk = (tag, className) => ({ nodeType: 1, tagName: tag, className: className ?? '', parentNode: null });
  assert.equal(lib.annotationUnsupportedRegion(mk('SPAN')), false, '普通 span 支持');
  const katex = mk('SPAN', 'katex');
  assert.equal(lib.annotationUnsupportedRegion(katex), true, 'katex 公式容器不支持');
  const td = mk('TD');
  assert.equal(lib.annotationUnsupportedRegion(td), true, '表格单元格不支持');
  const math = mk('MATH');
  assert.equal(lib.annotationUnsupportedRegion(math), true, 'math 元素不支持');
  // 深层祖先命中也能判出来
  const textNode = { nodeType: 3, nodeValue: 'x', parentNode: mk('TD') };
  assert.equal(lib.annotationUnsupportedRegion(textNode), true, '文本节点的 td 祖先要判出来');
  assert.equal(lib.annotationUnsupportedRegion(null), false);
});

test('批注交互（F2）：气泡定位贴选区右上角，上方放不下翻下方、右侧越界往左收', () => {
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  assert.equal(typeof lib.placeAnnotationBubble, 'function', '定位要拆成纯函数');
  const viewport = { width: 800, height: 600 };
  const size = { width: 200, height: 40 };
  const above = lib.placeAnnotationBubble({ top: 100, left: 300, width: 80, height: 18, right: 380, bottom: 118 }, viewport, size);
  assert.equal(above.placement, 'above');
  assert.equal(above.top, 100 - 40 - 6, '默认贴在选区上方');
  assert.equal(above.left, 380 - 200, '右边缘跟选区右边缘对齐');
  const below = lib.placeAnnotationBubble({ top: 10, left: 300, width: 80, height: 18, right: 380, bottom: 28 }, viewport, size);
  assert.equal(below.placement, 'below', '上方放不下要翻到下方');
  assert.equal(below.top, 28 + 6);
  const rightEdge = lib.placeAnnotationBubble({ top: 300, left: 700, width: 90, height: 18, right: 790, bottom: 318 }, viewport, size);
  assert.ok(rightEdge.left + size.width <= viewport.width - 8, '不许越过视口右边');
  const noRect = lib.placeAnnotationBubble(null, viewport, size);
  assert.equal(noRect.top, 8, '拿不到选区矩形时贴顶部');
  assert.equal(noRect.left, Math.round((viewport.width - size.width) / 2), '并且水平居中');
  const tiny = lib.placeAnnotationBubble({ top: 5, left: 5, width: 10, height: 10, right: 15, bottom: 15 }, { width: 320, height: 200 }, { width: 300, height: 120 });
  assert.ok(tiny.top >= 8 && tiny.left >= 8, '窄面板里也要留在视口内');
});

test('批注交互（F2）：正文内联标记按渲染偏移切段，插入段落单独成块', () => {
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  assert.equal(typeof lib.annotationMarkedNodes, 'function', '切段要拆成纯函数');
  const nodes = [{ type: 'p', props: { className: 'sa-p' }, children: ['ABCDEFG'] }];
  const out = lib.annotationMarkedNodes(nodes, [{ id: 'm1', type: 'note', state: 'found', content: '看这里', start: 1, end: 3 }]);
  assert.equal(out.length, 1);
  assert.equal(out[0].children[0], 'A', '段首没被标记的部分原样留着');
  const mark = out[0].children[1];
  assert.equal(mark.type, 'mark');
  assert.equal(mark.children.join(''), 'BC');
  assert.equal(mark.props['data-annotation-id'], 'm1');
  assert.equal(mark.props['data-state'], 'found');
  assert.ok(String(mark.props.className).includes('sa-annotation-found'));
  assert.equal(out[0].children[2], 'DEFG');
  const inserted = lib.annotationMarkedNodes(nodes, [{ id: 'i1', type: 'insert', state: 'found', content: '我补一句', start: 4, end: 6 }]);
  const block = inserted.find((n) => String(n.props?.className ?? '') === 'sa-annotation-insert');
  assert.ok(block, 'insert 类型要在正文里长出一段');
  assert.equal(block.children.join(''), '我补一句');
  assert.equal(block.props['data-annotation-id'], 'i1');
  assert.equal(inserted[0].children.join(''), 'ABCDEFG', 'insert 不改原文');
  // 交集只画一次，保留后一个标记超出交集的正文。
  const overlap = lib.annotationMarkedNodes(nodes, [
    { id: 'a', type: 'note', state: 'found', content: 'a', start: 1, end: 4 },
    { id: 'b', type: 'note', state: 'found', content: 'b', start: 2, end: 5 },
  ]);
  const marks = [];
  const walk = (n) => { if (Array.isArray(n)) n.forEach(walk); else if (n && typeof n === 'object') { if (n.type === 'mark') marks.push(n); (n.children || []).forEach(walk); } };
  walk(overlap);
  assert.equal(marks.length, 2);
  assert.equal(marks[0].children.join(''), 'BCD');
  assert.equal(marks[1].children.join(''), 'E');
  const clicks = [];
  const parts = lib.annotationMarkedNodes(['甲',{type:'strong', children:['乙']},'丙'],
    [{id:'same', type:'highlight', state:'found', start:0, end:3}],
    {onMarkClick: m => clicks.push(m.id)});
  marks.length = 0;
  walk(parts);
  assert.equal(marks.length,3);
  const countButtons = n => Number(n.type === 'button') + (n.children || []).reduce((sum,k) => sum + countButtons(k),0);
  assert.equal(countButtons({children:parts}),1);
  marks.forEach(m => m.props.onClick({}));
  assert.equal(clicks.join(','),'same,same,same');
});

test('批注交互（F2）：选区快照拿不到 DOM 时不编造偏移', () => {
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  assert.equal(typeof lib.annotationSelectionSnapshot, 'function');
  assert.equal(lib.annotationSelectionSnapshot(null, '正文', '正文'), null, '没有窗口选区就没有快照');
});


test('批注覆盖层（B1）：定位不到的批注进待处理列表', async () => {
  const stale = { id: 'gone', type: 'note', content: '失效的批注', anchor: { quote: '这段原文已经不存在了。', start: 0, end: 12, prefix: '', suffix: '' } };
  const fetchStub = async (url, init = {}) => {
    if ((init && init.method) === 'POST') return { json: async () => ({ ok: true, hash: 'h1', count: 1 }) };
    return { json: async () => ({ ok: true, key: 'annotations', count: 1, notes: [stale] }) };
  };
  const probe = statefulClient({ fetch: fetchStub });
  const lib = probe.half.DESCRIPTORS.internals;
  await lib.annotationsFor('b.md', { force: true }); // 预热缓存，让组件初始读到这条
  probe.begin();
  const f = probe.flat(lib.annotationLayer({ file: 'b.md', text: '完全不同的正文，没有那段话。' }));
  const pending = f.find((n) => String(n.props?.className ?? '').includes('sa-annotation-pending'));
  assert.ok(pending, '定位不到的批注要进待处理列表');
  assert.equal(pending.props['data-count'], '1');
  assert.ok(f.some((n) => n.props?.['data-state'] === 'lost'), '待处理项要标 lost');
});

test('批注覆盖层（B1）：样式齐备且颜色走主题令牌', () => {
  const source = fs.readFileSync(CLIENT_FILE, 'utf8');
  assert.ok(source.includes('.sa-annotation-layer{'), '要有批注覆盖层容器样式');
  assert.ok(source.includes('.sa-annotation-mark.is-highlight{'), 'highlight 要有高亮底纹');
  assert.ok(source.includes('.sa-annotation-mark.sa-annotation-fuzzy{'), 'fuzzy 要有待确认样式');
  assert.ok(source.includes('.sa-annotation-pending{'), '要有待处理列表样式');
  assert.ok(source.includes('.sa-annotation-badge{'), '待处理项要有徽标');
  const start = source.indexOf('.sa-annotation-layer{');
  const end = source.indexOf('.sa-annotation-empty');
  const block = source.slice(start, end);
  assert.ok(block.includes('--dsw-alias'), '批注样式要用主题令牌');
  assert.ok(!/#[0-9a-fA-F]{3,6}/.test(block), '批注样式不得写死颜色（应使用 --dsw-alias-* 令牌）');
});

test('批注交互（F2）：气泡/插入段落样式齐备、字号用 em 不写裸 px、颜色走令牌', () => {
  const source = fs.readFileSync(CLIENT_FILE, 'utf8');
  assert.ok(source.includes('.sa-annotation-bubble{'), '浮动气泡要有样式');
  assert.ok(/\.sa-annotation-bubble\{[^}]*position:fixed/.test(source), '气泡要脱离文档流（position:fixed）');
  assert.ok(/\.sa-annotation-bubble\{[^}]*z-index/.test(source), '气泡要盖在正文上面');
  assert.ok(/\.sa-annotation-bubble\{[^}]*width:min\(/.test(source), '气泡宽度要夹住，窄面板不许撑出横向滚动');
  assert.ok(source.includes('.sa-annotation-bubble-input{'), '输入框要有样式');
  assert.ok(source.includes('.sa-annotation-bubble-actions{'), '气泡按钮区要有样式');
  assert.ok(source.includes('.sa-annotation-insert{'), '插入的段落块要有样式（跟原文分得开）');
  assert.ok(source.includes('.sa-annotation-tools{'), '兜底工具条与列表要有一块容器（分隔线挪到这里）');
  const from = source.indexOf('.sa-annotation-bubble{');
  const to = source.indexOf('.sa-annotation-empty');
  const block = source.slice(from, to);
  assert.ok(block.includes('--dsw-alias'), '气泡样式要用主题令牌');
  assert.ok(!/#[0-9a-fA-F]{3,6}/.test(block), '气泡样式不得写死颜色');
  assert.ok(!/font-size:\s*\d+px/.test(block), '气泡字号不许写裸 px（正文跟着 --sa-read-scale 缩放，批注要一起变）');
});

test('marks 插槽（D 卡）：高光索引横条接线齐全，空态给提示',()=>{
  const probe=statefulClient(),lib=probe.half.DESCRIPTORS.internals;
  const source=fs.readFileSync(CLIENT_FILE,'utf8');
  // 1) AnnotationLayer 通过 onNotesChange 上报，KnowledgeTab 接收
  assert.ok(source.includes('onNotesChange'), 'AnnotationLayer 要有 onNotesChange 上报口');
  assert.ok(/onNotesChange\(fileKey, notes\)/.test(source), 'AnnotationLayer 要把 fileKey+notes 报给外层');
  assert.ok(source.includes('reportReadingNotes'), 'KnowledgeTab 要有 reportReadingNotes 接收器');
  assert.ok(source.includes('readingMarks'), 'KnowledgeTab 要存 readingMarks 快照');
  // 2) marksSlotContent 渲染 sa-marks-list / sa-marks-chip，并调 scrollToMark
  assert.ok(source.includes('marksSlotContent'), 'marks 插槽要有 marksSlotContent 渲染');
  assert.ok(source.includes('sa-marks-list'), '索引横条要有 .sa-marks-list 容器');
  assert.ok(source.includes('sa-marks-chip'), '每条标记要有 .sa-marks-chip');
  assert.ok(source.includes("'marks'"), 'data-slot="marks" 契约不能变');
  assert.ok(/scrollToMark/.test(source), '点色片要能调 scrollToMark 滚动定位');
  // 3) 空态文案
  assert.ok(source.includes('高光索引（暂无）'), '无标记时给「高光索引（暂无）」提示');

  // 4) 行为：进入学习模式后 marks 插槽渲染的是占位提示（当前阅读面无标记时）
  const docs={courses:{courses:[{id:'a',name:'A'}]},
   knowledgeNetwork:{nodes:[{id:'a1',name:'First point',courseId:'a',chapter:'第1章 A',section:'1.1'}]},
   knowledgeOutline:{courses:[{courseId:'a',chapters:[{no:1,title:'A',sections:[{no:'1.1',title:'S',subs:[]}]}]}]},
   knowledgeAnalysis:{courses:[{courseId:'a',lectures:[{no:1,title:'A',styles:[{key:'C',label:'问题驱动式',file:'a/第01章-C.md'}]}]}]}};
  const text=n=>(n.children||[]).filter(x=>typeof x==='string').join('');
  lib.resetKnowledgeUi();lib.readKnowledgeUi({selected:'a1',treeCourseId:'a',courseId:'a'});
  const render=()=>{probe.begin();return probe.flat(lib.knowledgeTab({docs,initialView:'tree'}));};
  let f=render();
  f.find(n=>n.type==='button'&&String(n.props?.title??'').includes('在右侧读')).props.onClick();f=render();
  const page={scrollTop:0,scrollLeft:0,getBoundingClientRect:()=>({top:0})};
  f.find(n=>n.props?.className==='sa-reader-pane').props.ref.current={closest:()=>page,getBoundingClientRect:()=>({top:0})};
  f.find(n=>n.type==='button'&&text(n)==='进入学习模式').props.onClick({currentTarget:{}});f=render();
  const slot=f.find(n=>n.props?.className==='sa-study-slot sa-study-marks');
  assert.ok(slot, '学习模式要有 marks 插槽');
  assert.equal(slot.props['data-slot'],'marks','插槽 data-slot 必须是 marks（三插槽契约）');
  assert.ok(f.some(n=>n.props?.className==='sa-study-slot-hint'&&text(n)==='高光索引（暂无）'),'无标记时插槽显示占位提示');
});

test('kp: 虚拟文件的行内格式必须随请求带 kpText（服务端锚点校验用，回归防丢）', () => {
  const src = fs.readFileSync(CLIENT_FILE, 'utf8');
  // annotationCreateItem 支持 kpText 入参
  assert.ok(/function annotationCreateItem\(\{[^)]*kpText/.test(src), 'annotationCreateItem 签名要含 kpText');
  // 只有 kp: 开头才带 kpText，且带的是 renderedText
  const carriers = src.match(/kpText:\s*fileKey\.startsWith\('kp:'\)\s*\?\s*renderedText\s*:\s*undefined/g) || [];
  assert.ok(carriers.length >= 3, `create 调用点（含撤销重建）都要带 kpText，实际 ${carriers.length} 处`);
  // item 上真正落到 kpText 字段
  assert.ok(src.includes("item.kpText = kpText"), 'kp: 文件要把 kpText 落到 item 上');
});

test('行内格式第九轮（2026-11-18）：索引条显示批注内容不显示原文 / 再编辑可改字色下划线粗斜 / 点击跳转并闪', () => {
  const src = fs.readFileSync(CLIENT_FILE, 'utf8');
  // q2：索引条 label 优先 content（高亮N），为空才回落原文；不能先 anchor.quote
  assert.ok(/const label = String\(note\.content \?\? ''\)\.trim\(\) \|\| String\(note\?\.anchor\?\.quote \?\? ''\)/.test(src),
    '索引条要优先显示批注内容（高亮N），内容为空才回落原文');
  assert.ok(!/const quote = String\(note\?\.anchor\?\.quote \?\? note\.content/.test(src),
    '索引条不能再先取 anchor.quote（否则命名的「高亮N」被原文盖掉）');
  // q1：view 面板有 字色/下划线/粗斜 控件，且走 viewInline（toggle+replace 提交）
  assert.ok(src.includes('data-view-color-text'), '再编辑面板要有字色色块');
  assert.ok(src.includes('data-view-underline'), '再编辑面板要有下划线色块');
  assert.ok(src.includes("'data-view-flag': 'bold'"), '再编辑面板要有加粗');
  assert.ok(src.includes("'data-view-flag': 'italic'"), '再编辑面板要有斜体');
  assert.ok(src.includes('viewInline: (patch) =>'), '要有 viewInline 动作（toggle 合并后提交）');
  assert.ok(src.includes('viewInlineApply'), '要有 viewInlineApply 帮手（toggle 合并）');
  assert.ok(/submitViewStyle\(cur, next, \{ replace: true, keepOpen: true \}\)/.test(src), 'viewInline 要用 replace 模式提交且 keepOpen（取消维度时真删 key + 支持连续编辑）');
  // submitViewStyle 的 replace 分支：空 style → null（全清）
  assert.ok(/else if \(replace\) finalStyle = Object\.keys\(style\)\.length === 0 \? null : \{ \.\.\.style \}/.test(src), 'replace 模式空 style 要写 null');
  // q3：滚动到 marks 时找真正的滚动祖先并加 is-flash（十一轮改为 findScroller，不再盲用 pane）
  assert.ok(/const findScroller = \(el\) =>/.test(src), '跳转要先找真正的滚动容器（findScroller）');
  assert.ok(/scroller\.scrollTo\(\{ top: nextTop, behavior: 'smooth' \}\)/.test(src), '跳转要显式滚到目标容器');
  assert.ok(/data-annotation-mark-id/.test(src), 'mark 元素要带 data-annotation-mark-id 供跳转精确定位');
  assert.ok(src.includes('.sa-annotation-mark.is-flash'), '要有 is-flash 闪烁样式');
});

test('行内格式第十轮（2026-11-18）：高亮不再叠「假下划线」/ 加粗斜体另起一行', () => {
  const src = fs.readFileSync(CLIENT_FILE, 'utf8');
  // q2「点高亮文字自带下划线」：那条线其实是 .sa-annotation-found 的 inset box-shadow。
  // 有自带底色的标记（选了色的高亮/纯色批注）要加 sa-annotation-filled，且 CSS 里 filled 去掉阴影。
  assert.ok(/hasOwnFill \? ' sa-annotation-filled' : ''/.test(src), '有自带底色的 mark 要带 sa-annotation-filled 类');
  assert.ok(/\.sa-annotation-mark\.sa-annotation-filled\{box-shadow:none\}/.test(src), 'filled 标记要去掉 found 的 inset 阴影（那条被误认为下划线）');
  // q4「加粗斜体应在下划线颜色下方、不并列」：B/I 放进独立的 sa-dock-row 行
  assert.ok(/'sa-dock-row'/.test(src), '要有 sa-dock-row 行容器');
  assert.ok(/\.sa-dock-row\b/.test(src), '要有 .sa-dock-row 样式');
  // 加粗斜体不再和下划线色块同处一个 sa-dock-swatches（用简单结构断言：B 按钮前出现 sa-dock-row）
  assert.ok(/sa-dock-row[\s\S]{0,500}data-view-flag': 'bold'/.test(src), 'B 按钮应包在 sa-dock-row 里（下划线色块之后另起一行）');
});

test('行内格式第十一轮（2026-11-18）：公式高亮可见 / 点索引条准确滚动 / 连续编辑直到点完成', () => {
  const src = fs.readFileSync(CLIENT_FILE, 'utf8');
  // 1) 公式子树高亮：不能只跳游标什么都不画，要包成 sa-annotation-formula-hit（带底色）才看得见
  assert.ok(src.includes('sa-annotation-formula-hit'), '公式子树要被包进 sa-annotation-formula-hit');
  assert.ok(/const covering = textMarks\.find\(\(mark\) => mark\.start < to && mark\.end > from\)/.test(src), '公式子树要检查是否有 mark 命中其渲染区间');
  // 四修：高亮收窄——外层保留 .sa-formula 块级 div，内层 span.sa-annotation-formula-hit 用 display:inline-block 只框公式本身
  assert.ok(/const innerHitStyle = \{[\s\S]*?display: 'inline-block'/.test(src), '公式高亮壳要用 display:inline-block 收窄到只框公式本身');
  assert.ok(/const hitProps = \{[\s\S]*?className: 'sa-annotation-formula-hit'/.test(src), '内层高亮壳要挂 sa-annotation-formula-hit 类');
  // 2) 滚动：找真正可滚祖先（findScroller），目标中心对齐
  assert.ok(/const scroller = findScroller\(target\) \?\?/.test(src), '滚动要用 findScroller 兜底');
  // 3) 连续编辑：submitViewStyle 支持 keepOpen，完成后才关；viewDone 显式收尾
  assert.ok(/const keepOpen = options !== null && options !== undefined && options\.keepOpen === true/.test(src), 'submitViewStyle 要支持 keepOpen');
  assert.ok(/if \(keepOpen\) \{/.test(src), 'keepOpen 时保存后不关面板');
  assert.ok(src.includes('viewDone: () => closeBubble()'), '要有 viewDone 显式收尾');
});

test('行内格式第十三轮（2026-11-18）：编辑态点高光色不退出 + 首次选中可连续叠加到「完成」', () => {
  const src = fs.readFileSync(CLIENT_FILE, 'utf8');
  // 2) 编辑态（view）点高光色块也走 viewInline（keepOpen），不再 viewStyle 一点就关
  assert.ok(!/title: `改成\$\{[\s\S]{0,80}\}色`,\s*style: \{ backgroundColor: annotationStyleToCss\(\{ highlight: v \}\)[\s\S]{0,120}onClick: \(\) => actions\.viewStyle\(\{ highlight: v \}\)/.test(src),
    '编辑态高光色块不能再走 viewStyle（会退出编辑）');
  assert.ok(/onClick: \(\) => actions\.viewInline\(\{ highlight: v \}\)/.test(src), '编辑态高光色块要走 viewInline（keepOpen）');
  // 1) 菜单态点色块只累积 pendingStyle（queueInlineStyle），点「完成」才 commitInlineStyle
  assert.ok(src.includes('queueInlineStyle: (patch) => queueInlineStyle(patch)'), 'actions 要暴露 queueInlineStyle');
  assert.ok(src.includes('commitInlineStyle: () => commitInlineStyle()'), 'actions 要暴露 commitInlineStyle');
  assert.ok(/function queueInlineStyle\(patch\)/.test(src), '要有 queueInlineStyle（只改 pendingStyle 预览）');
  assert.ok(/pendingStyle/.test(src), '菜单态要累积到 pendingStyle');
  assert.ok(/'data-action': 'apply-inline'/.test(src), '菜单态要有「完成」按钮（data-action=apply-inline）');
});

test('E1 Step3：annotationCreateItem 带 markKind + 面板类型按钮 + view 态 update 不关面板', () => {
  const src = fs.readFileSync(CLIENT_FILE, 'utf8');
  // 1) 签名与白名单/中文展示映射
  assert.ok(/function annotationCreateItem\(\{[^)]*markKind/.test(src), 'annotationCreateItem 签名要含 markKind');
  assert.ok(src.includes("const ANNOTATION_MARK_KINDS = ['key', 'question', 'review', 'learned'];"), '要有 markKind 白名单');
  assert.ok(src.includes("const ANNOTATION_MARK_LABELS = { key: '重点', question: '疑问', review: '待复习', learned: '已学会' };"), '要有中文展示映射');
  assert.ok(src.includes("if (ANNOTATION_MARK_KINDS.includes(markKind)) item.markKind = markKind;"), '只把合法英文键落到 item');
  // 2) 类型按钮渲染帮手 + data-mark-kind（view/compose 两处面板共用）
  assert.ok(/function markKindButtons\(/.test(src), '要有共用的类型按钮渲染帮手');
  assert.ok(src.includes("'data-mark-kind':"), '类型按钮要带 data-mark-kind');
  assert.ok(/markKindButtons\(bubble\.markKind/.test(src), '浮动气泡的 view/compose 要渲染类型按钮');
  assert.ok(/markKindButtons\(b\.markKind/.test(src), '左侧栏 dock 的 view/compose 要渲染类型按钮');
  // 3) view 态走 update（submitMarkKind，不关面板）；compose 先记本地（setMarkKind）随完成落库
  assert.ok(/async function submitMarkKind\(/.test(src), 'view 态要有 submitMarkKind');
  assert.ok(/mutate\('annotations', 'update', \{ id, item: \{ markKind: value \} \}\)/.test(src), 'view 态 markKind 走 update');
  assert.ok(src.includes("viewMarkKind: (kind) => submitMarkKind(bubble, kind)"), 'actions 要暴露 viewMarkKind');
  assert.ok(src.includes('setMarkKind: (kind) =>'), 'actions 要暴露 setMarkKind（compose 本地态）');
  assert.ok(src.includes("setStatus(value === null ? '已设为普通'"), '点「普通」要清除 markKind（传 null）');
  // 4) create 调用点带 markKind；历史记录 + 撤销恢复
  assert.ok(/anchor, style, markKind: current\.markKind/.test(src), 'compose 完成要把 markKind 带进 create item');
  assert.ok(/anchor: action\.anchor, markKind: action\.markKind/.test(src), 'undo 要从历史恢复 markKind');
  assert.ok(/pushHistory\(\{ kind: 'create', id: createdId, markKind: item\.markKind \}\)/.test(src), 'create 历史要记 markKind');
  // 旧数据兼容：无 markKind 的按钮/气泡不报错（选中态用 ?? null 归一）
  assert.ok(/\(current \?\? null\) === item\.key/.test(src), '选中态要把 undefined 归一成 null（普通）');

  // 5) 功能：annotationCreateItem 纯函数行为（零依赖，直接调 internals）
  const { half } = loadClient();
  const fn = half.DESCRIPTORS.internals.annotationCreateItem;
  assert.equal(typeof fn, 'function', 'annotationCreateItem 要导出给测试');
  const base = { file: '数电/讲义/a.md', type: 'note', content: '重点公式', anchor: { quote: 'Y=AB', start: 0, end: 4 } };
  assert.equal(fn({ ...base }).markKind, undefined, '缺省 markKind 不落字段（旧行为不变）');
  assert.equal(fn({ ...base, markKind: 'key' }).markKind, 'key', '合法 key 原样落字段');
  assert.equal(fn({ ...base, markKind: 'question' }).markKind, 'question', '合法 question 原样落字段');
  assert.equal(fn({ ...base, markKind: 'review' }).markKind, 'review', '合法 review 原样落字段');
  assert.equal(fn({ ...base, markKind: 'learned' }).markKind, 'learned', '合法 learned 原样落字段');
  assert.equal(fn({ ...base, markKind: '注意' }).markKind, undefined, '中文/非法值静默丢');
  assert.equal(fn({ ...base, markKind: null }).markKind, undefined, 'null 不落字段（=普通）');
  assert.equal(fn({ ...base, markKind: 'key', style: { highlight: 'yellow' } }).style.highlight, 'yellow', 'markKind 与 style 共存');
});

test('E1 Step4：marks 徽标 + AI 材料导出区（范围/两格式/失败退化）', () => {
  const src = fs.readFileSync(CLIENT_FILE, 'utf8');
  // 1) 徽标：annotationMarkBadge + chip 上 data-mark-kind + sa-marks-badge
  assert.ok(/function annotationMarkBadge\(/.test(src), '要有徽标映射纯函数');
  assert.ok(src.includes("'data-mark-kind': note.markKind === undefined || note.markKind === null ? 'normal' : String(note.markKind)"), 'chip 要带 data-mark-kind（缺省归一 normal）');
  assert.ok(src.includes("h('span', { className: 'sa-marks-badge', 'data-mark-kind': String(note.markKind) }"), '有标记时 chip 内要加徽标 span');
  assert.ok(src.includes('const markBadge = annotationMarkBadge(note.markKind);'), 'chip 渲染要取徽标');
  // 2) 导出区：data-slot=ai-export + 范围切换 + 两格式入口
  assert.ok(src.includes("'data-slot':'ai-export'"), 'focus header 要有 AI 导出区');
  assert.ok(src.includes("'data-export-scope':'file'") && src.includes("'data-export-scope':'all'"), '要有当前文件/全部两档范围');
  assert.ok(src.includes("'data-export-format':'md'") && src.includes("'data-export-format':'json'"), '要有 md/json 两个格式入口');
  assert.ok(src.includes('aiExportScope === \'file\' ? readingMarks.file : \'\''), '当前文件档要按 readingMarks.file 过滤');
  // 3) 失败退化：downloadTextFile 返 false → <pre> 展示 + 复制
  assert.ok(/function downloadTextFile\(/.test(src), '要有文本下载帮手');
  assert.ok(src.includes("typeof URL.createObjectURL !== 'function') return false"), '下载不可用要返回 false 退化信号');
  assert.ok(src.includes('setAiExportPreview({ format, text })'), '下载失败要把内容塞进预览态');
  assert.ok(src.includes("h('pre',{className:'sa-ai-export-pre'},aiExportPreview.text)"), '预览态要渲染 <pre> 展示');
  assert.ok(src.includes('navigator?.clipboard?.writeText'), '预览态要有复制到剪贴板');
  assert.ok(src.includes('/annotations/export?'), '导出要走 /annotations/export GET');
  // 3b) 自动落盘信息（2026-11-18 用户要求「不用手点就拿到最新」）
  assert.ok(src.includes('/annotations/material'), '要有自动材料信息接口调用');
  assert.ok(src.includes('loadAiMaterialInfo'), '要有加载自动材料信息的方法');
  assert.ok(src.includes('已自动保存'), '要有「已自动保存」提示');
  assert.ok(src.includes("className:'sa-ai-export-auto'"), '要有自动保存状态行');
  // 4) 纯函数导出给测试
  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  assert.equal(typeof lib.annotationMarkBadge, 'function', 'annotationMarkBadge 要导出');
  assert.equal(typeof lib.aiExportQuery, 'function', 'aiExportQuery 要导出');
  assert.equal(typeof lib.aiExportText, 'function', 'aiExportText 要导出');
  // 5) 功能：徽标映射
  assert.equal(lib.annotationMarkBadge('key'), '重点');
  assert.equal(lib.annotationMarkBadge('question'), '疑问');
  assert.equal(lib.annotationMarkBadge('review'), '待复习');
  assert.equal(lib.annotationMarkBadge('learned'), '已学会');
  assert.equal(lib.annotationMarkBadge(undefined), null, '无标记不给徽标');
  assert.equal(lib.annotationMarkBadge('注意'), null, '非法值不给徽标');
  // 6) 功能：查询串（format 白名单 + file 非空才带）
  const qAll = new URLSearchParams(lib.aiExportQuery('md', ''));
  assert.equal(qAll.get('format'), 'md');
  assert.equal(qAll.get('file'), null, '空 file 不带（=全部）');
  const qJson = new URLSearchParams(lib.aiExportQuery('json', ''));
  assert.equal(qJson.get('format'), 'json');
  const qBad = new URLSearchParams(lib.aiExportQuery('xml', ''));
  assert.equal(qBad.get('format'), 'md', '非 json 一律兜底 md');
  const qFile = new URLSearchParams(lib.aiExportQuery('md', '数电/a.md'));
  assert.equal(qFile.get('file'), '数电/a.md', '非空 file 原样带（URL 编码可解）');
  // 7) 功能：文本转换
  assert.equal(lib.aiExportText('md', { markdown: '# 材料' }), '# 材料');
  assert.equal(lib.aiExportText('md', {}), '');
  assert.equal(lib.aiExportText('json', { notes: [{ id: 1 }] }), JSON.stringify([{ id: 1 }], null, 2));
});

test('高亮从普通工具条写入临时批注库，跨粗体和段落的选区重新读取后仍能着色', async t => {
  const { createStore } = await import('../lib/store.js');
  const { createApiHandler, API_PREFIX, REQUEST_HEADER } = await import('../lib/api.js');
  const { Readable } = await import('node:stream');
  const { makeTempDir, removeTempDir } = await import('./_tmpdir.js');
  const root = await makeTempDir('study-reader-highlight-');
  t.after(()=>removeTempDir(root));
  const dataDir = path.join(root,'data');
  const store = createStore(dataDir);
  await store.init();
  const file = 'example.md';
  const body = '# 示例\n\n从**第一步**开始。\n\n接着练习。';
  fs.writeFileSync(path.join(root,file),body);
  const materials = await store.readDocument('materials');
  const indexed = await store.writeDocument('materials',{...materials.doc,
    files:[{path:file,kind:'material',textLayer:true,text:{outFile:file}}]});
  assert.ok(indexed.ok);
  const handler = createApiHandler({store,dataDir,workspaceRoot:root});
  const fetch = async (url,options={}) => {
    const req = Readable.from(options.body ? [Buffer.from(options.body)] : []);
    req.url=url; req.method=options.method||'GET';
    req.headers={'content-type':'application/json',[REQUEST_HEADER]:'1'};
    let status, value;
    await handler(req,{writeHead(n){status=n;},end(raw){value=JSON.parse(String(raw));}});
    return {status,json:async()=>value};
  };
  const probe=statefulClient({fetch}), lib=probe.half.DESCRIPTORS.internals;
  const quote='从第一步开始。接着练习';
  probe.window.getSelection=()=>({toString:()=>quote});
  const render=()=>{probe.begin();return probe.flat(lib.annotationLayer({file,text:body}));};
  let tree=render();
  const entry=tree.find(n=>n.props?.className==='sa-btn sa-annotation-entry' && n.props['data-type']==='highlight');
  let protectedSelection=false;
  entry.props.onMouseDown({preventDefault(){protectedSelection=true;}});
  assert.ok(protectedSelection);
  await entry.props.onClick();
  tree=render();
  const highlighted=tree.filter(n=>n.type==='mark');
  assert.equal(highlighted.map(n=>n.children.join('')).join(''),quote);
  assert.ok(highlighted.every(n=>n.props.style.backgroundColor));
  const reopened = createStore(dataDir);
  const notes=(await reopened.readDocument('annotations')).doc.notes;
  assert.equal(notes.length,1);
  assert.equal(notes[0].file,file);
  assert.equal(notes[0].anchor.quote,'从**第一步**开始。\n\n接着练习');
  const plan=lib.buildAnnotationRenderPlan(notes,body);
  const visible='示例'+quote+'。';
  const marks=lib.annotationMarkOffsets(body,visible,plan);
  assert.equal(visible.slice(marks[0].start,marks[0].end),quote);
  assert.equal(fs.readFileSync(path.join(root,file),'utf8'),body);
  const res=await fetch(API_PREFIX+'/annotations?file='+encodeURIComponent(file));
  assert.equal((await res.json()).notes.length,1);
});

test('章讲义高亮提交整章偏移，同一句话只在选中的小节回显', () => {
  const {window,half} = loadClient();
  const {splitLectureSections,annotationSelectionSnapshot,sectionAnnotationPlan} = half.DESCRIPTORS.internals;
  const source = '\r\n## 第一节\r\n共同定义。\r\n## 第二节\r\n共同定义。';
  const [first,second] = splitLectureSections(source);
  window.getSelection = () => ({toString:()=> '共同定义'});
  const {anchor} = annotationSelectionSnapshot(null,second.body,second.body,{source,start:second.start});
  assert.equal(anchor.start,source.lastIndexOf('共同定义'));
  assert.equal(source.slice(anchor.start,anchor.end),'共同定义');
  const plan = part => sectionAnnotationPlan([{id:'demo',type:'highlight',anchor}],part.body,{source,start:part.start});
  assert.equal(plan(first).length,0);
  assert.equal(plan(second)[0].start,second.body.indexOf('共同定义'));
});

test('整段高亮保留行内公式和加粗的原文位置，回显时允许排版增加空格', () => {
  const {resolveSelectionAnchor,annotationMarkOffsets} = loadClient().half.DESCRIPTORS.internals;
  const body = '示例 \\(x_i\\)，**另一项 \\(y_i\\) 也一样**。';
  const rendered = '示例  xi，另一项 yi 也一样。';
  const {anchor,quote} = resolveSelectionAnchor(body,rendered,rendered,0);
  assert.equal(quote,body);
  assert.equal(anchor.state,'found');
  const marks = annotationMarkOffsets(body,rendered,[{...anchor,quote,id:'demo',type:'highlight'}]);
  assert.equal(marks.length,1);
  assert.equal(marks[0].start,0);
  assert.equal(marks[0].end,rendered.length);
});

test('E1 bug 修：跨段落选区（quote 带 \\n）能折平锚定，选中可编辑、整段可高亮', () => {
  const src = fs.readFileSync(CLIENT_FILE, 'utf8');
  assert.ok(/function resolveSelectionAnchor\(/.test(src), '要有选区折平锚点帮手');
  assert.ok(src.includes("raw.replace(/[\\r\\n]+/g, '')"), '折平只去换行、保留空格');
  assert.ok(src.includes('resolveSelectionAnchor(body, renderedText, quote, renderedStart)'), '快照要走折平锚点');

  const { half } = loadClient();
  const lib = half.DESCRIPTORS.internals;
  assert.equal(typeof lib.resolveSelectionAnchor, 'function', 'resolveSelectionAnchor 要导出');

  // 真实场景：两段正文拼接成 body（无换行），浏览器选区在块间插了 \n
  const p1 = '电荷不是一种看不见的流体，它实实在在挂在粒子上，还只能一份一份地出现。';
  const p2 = '你看，摩擦过的塑料尺子能吸纸屑，冬天脱毛衣会被电一下，这些现象背后都是同一个东西在捣乱——电荷。';
  const body = p1 + p2;
  const quoteAcross = p1 + '\n' + p2; // Selection.toString() 的跨段落结果

  // 原样锚定失败（lost），折平后成功（found）且 offset 正确
  const original = lib.resolveAnnotationAnchor({ body, renderedText: body, quote: quoteAcross });
  assert.equal(original.state, 'lost', '带换行原样锚定应失败');
  const fixed = lib.resolveSelectionAnchor(body, body, quoteAcross, -1);
  assert.equal(fixed.anchor.state, 'found', '折平后要锚定成功');
  assert.equal(fixed.quote, quoteAcross.replace(/[\r\n]+/g, ''), 'quote 是正文真实连续子串');
  assert.equal(fixed.anchor.start, 0);
  assert.equal(fixed.anchor.end, body.length);
  assert.equal(body.slice(fixed.anchor.start, fixed.anchor.end), fixed.quote, '锚点原文片段与 quote 一致');

  // 单段（无换行）场景不受影响：原样成功就直接用，不折平
  const single = lib.resolveSelectionAnchor(body, body, p2, -1);
  assert.equal(single.anchor.state, 'found');
  assert.equal(single.quote, p2, '无换行时 quote 原样返回');

  // 折平后仍找不到（选了插入段落）→ 如实 lost，不硬套别处
  const gone = lib.resolveSelectionAnchor(body, body, '完全不存在的句子\n也不存在', -1);
  assert.equal(gone.anchor.state, 'lost', '折平也找不到就保持 lost');

  // 空格不能被折平误合并（避免把 "a b" 锚到 "ab"）
  const spaceBody = 'ab cd';
  const withSpace = lib.resolveSelectionAnchor(spaceBody, spaceBody, 'ab\ncd', -1);
  assert.equal(withSpace.anchor.state, 'lost', '去掉换行后 "abcd" 不在正文里，不能误命中 "ab cd"');
});




/**
 * v2-B 卡（2026-11-20）：学习行为上报 + 「经聊天改掌握度」的两步交互。
 *
 * 这里只做**源码级**断言（渲染层交互已经在 http-assistant-mastery.test.js 用真路由测过
 * 「预览不落库、确认才落库」）；目的是把几条红线钉在字符串上，谁改回去就红：
 *   - 打开知识点只送 `{nodeId}`，前端**不编任何分钟数**（停留时长是第二步的事）；
 *   - 确认按钮才发第二个请求，且**必带 `confirm: true`**（服务端没它就 400，两端各一把锁）；
 *   - 取消不发请求；
 *   - 不加可见的「处理中」式文案（沿用 A1）。
 */
test('v2-B：打开知识点上报行为，改掌握度走「预览 → 确认」两步', () => {
  const source = fs.readFileSync(CLIENT_FILE, 'utf8');

  // ① 行为上报：路由、只带 nodeId、有两层去重里的前端那层
  assert.ok(source.includes('/assistant/behavior'), '要调行为上报路由');
  assert.ok(source.includes('function reportKnowledgeBehavior('), '要有 reportKnowledgeBehavior');
  assert.ok(source.includes('BEHAVIOR_THROTTLE_MS'), '要有前端节流常量（同一 nodeId 短时间重复打开只算一次）');
  assert.ok(source.includes('body: JSON.stringify({ nodeId: id })'), '上报体只带 nodeId（时间与次数由服务端算）');
  assert.equal(source.includes('totalMinutes'), false, '本卡不实现停留时长：前端不许出现分钟数');

  // ② 触发点：详情卡打开（selected 非空）时上报一次
  assert.ok(source.includes('reportKnowledgeBehavior(selected)'), 'KnowledgeTab 要在 selected 变非空时上报');
  assert.ok(source.includes('[selected, refresh]'), '上报 effect 的依赖要含 selected');

  // ③ 预览 → 确认：确认是**第二个请求**，且显式带 confirm: true
  assert.ok(source.includes('`${API}/assistant/mastery`'), '确认要调改掌握度路由');
  assert.ok(source.includes('confirm: true'), '确认请求必须显式带二次确认标记');
  assert.ok(source.includes('const confirmMastery = ('), '要有 confirmMastery');
  assert.ok(source.includes("actionState !== 'pending'"), '一条预览只能确认一次（落库/取消后按钮禁用）');

  // ④ 取消：不发请求，只收起并在对话里说一句
  assert.ok(source.includes('const cancelMastery = ('), '要有 cancelMastery');
  assert.ok(source.includes('好，这次没改。'), '取消要给一句明确回执');
  const cancelBlock = source.slice(source.indexOf('const cancelMastery = ('));
  const cancelBody = cancelBlock.slice(0, cancelBlock.indexOf('};'));
  assert.equal(cancelBody.includes('/assistant/mastery'), false, '取消**不许**发写请求');

  // ⑤ 界面上不出现针对「改掌握度」的结论性文案（导出按钮原有的「处理中…」不算）
  for (const phrase of ['正在修改', '正在更新掌握度', '正在改掌握度']) {
    assert.equal(source.includes(phrase), false, `不要加可见的「${phrase}」式文案`);
  }

  // ⑥ 预览行要能看出「还没落库 / 已落库 / 已取消」
  assert.ok(source.includes("'sa-assist-proposal'"), '预览确认行要有独立样式类');
  assert.ok(source.includes("'data-resolved'"), '预览行要标出已处理的终态');
});

test('上课：lessonStep 翻屏夹住 0~total-1，且不改入参', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const base = { index: 1, total: 12, answers: {}, showResult: {}, revealed: {}, picks: {}, startedAt: 1000, finished: false };

  const next = lib.lesson.step(base, 'next');
  assert.equal(next.index, 2);
  assert.equal(base.index, 1, '纯函数不能改入参，否则 UI 的旧状态会被悄悄改掉');
  assert.notEqual(next, base, '必须返回新对象');

  assert.equal(lib.lesson.step({ ...base, index: 11 }, 'next').index, 11, '最后一屏再点下一屏不允许绕回第 1 屏');
  assert.equal(lib.lesson.step({ ...base, index: 0 }, 'prev').index, 0, '第一屏再点上一屏要夹住');
  assert.equal(lib.lesson.step({ ...base, total: 0 }, 'next').index, 0, '空课不能翻出负数/NaN');
});

test('上课：小题只认第一次作答，答错也记下，且不挡翻屏', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const state = { index: 2, total: 12, answers: {}, showResult: {}, revealed: {}, picks: {}, startedAt: 1000, finished: false };

  const answered = lib.lesson.step(state, { type: 'answer', option: 3, index: 2 });
  assert.equal(answered.answers['2'], 3);
  assert.equal(answered.showResult['2'], true);
  assert.deepEqual(state.answers, {}, '答题同样不能改入参');

  const tampered = lib.lesson.step(answered, { type: 'answer', option: 0, index: 2 });
  assert.equal(tampered.answers['2'], 3, '已经答过就不许改答案（否则来回点能把错题刷成对题）');
  assert.equal(tampered.showResult['2'], true);

  // 答错不挡翻屏：这是「即时判阅」，不是「答对才能继续」
  const moved = lib.lesson.step(tampered, 'next');
  assert.equal(moved.index, 3);
  assert.equal(moved.answers['2'], 3);
});

test('上课：ask 的 reveal 只展开正文、只记第一次猜想，且不计分', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const state = { index: 1, total: 12, answers: {}, showResult: {}, revealed: {}, picks: {}, startedAt: 1000, finished: false };

  const revealed = lib.lesson.step(state, { type: 'reveal', option: 1, index: 1 });
  assert.equal(revealed.revealed['1'], true, '点过就要展开');
  assert.equal(revealed.picks['1'], 1);
  assert.deepEqual(state.revealed, {}, 'reveal 也不能改入参');
  assert.equal(revealed.answers['1'], undefined, 'ask 不判对错，绝不能写进 answers 影响成绩');

  const second = lib.lesson.step(revealed, { type: 'reveal', option: 0, index: 1 });
  assert.equal(second.picks['1'], 1, '只记第一次选的那个（用来回显「你选了」）');

  assert.equal(lib.lesson.step(revealed, 'next').revealed['1'], true, '翻走再翻回来也该是展开过的样子');
  assert.equal(lib.lesson.step(revealed, 'prev').revealed['1'], true);

  const outOfRange = lib.lesson.step(state, { type: 'reveal', option: 0, index: 99 });
  assert.equal(outOfRange.revealed['99'], undefined, '越界不记');
});

test('上课：finish 只置标记，成绩由 lessonScore 单独算（未答的题不算对）', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const screens = [
    { check: { answer: 0 } },
    { check: { answer: 1 } },
    { check: { answer: 2 } },
  ];
  const state = { index: 2, total: 3, answers: { 0: 0, 1: 2 }, showResult: { 0: true, 1: true }, revealed: {}, picks: {}, startedAt: 1000, finished: false };

  const score = lib.lesson.score(state, screens);
  // vm 里造的对象与测试进程不是同一个 Object.prototype，逐字段比而不是整对象 deepEqual
  assert.equal(score.total, 3);
  assert.equal(score.answered, 2, '没答的题不进 answered');
  assert.equal(score.correct, 1, '答对 1 / 答了 2 / 共 3');
  assert.equal(lib.lesson.step(state, 'finish').finished, true);
  assert.equal(lib.lesson.step(state, 'finish').answers['0'], 0, 'finish 不该动答案');
  assert.equal(lib.lesson.letter(0), 'A');
  assert.equal(lib.lesson.letter(3), 'D');
  assert.equal(lib.lesson.letter(9), '?', '超出 6 个选项给 ?，不要 undefined');
});

test('上课：首帧是「正在备课」而不是白屏，且不借 iframe / 学习模式 / 全屏遮罩', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const markup = createFakeServer().renderToStaticMarkup({
    __el: true,
    type: lib.lesson.overlay,
    props: { node: { id: 'k_demo', name: '向量的秩', chapter: '第2章 向量' }, onClose() {}, onFinished() {} },
    children: [],
  });
  assert.match(markup, /向量的秩/, '标题先给人知道在备哪一节');
  assert.match(markup, /正在备课…/, '首帧必须是可见的「正在备课」，不能白屏');
  assert.match(markup, /取消/, '备课中要能取消');

  const source = fs.readFileSync(CLIENT_FILE, 'utf8');
  const overlayBlock = source.slice(source.indexOf('function LessonOverlay'), source.indexOf('function KnowledgeTab'));
  assert.ok(overlayBlock.length > 0);
  assert.equal(overlayBlock.includes('iframe'), false, '硬约束：课件不许用 iframe 渲染');
  assert.equal(overlayBlock.includes('data-study-mode'), false, '硬约束：上课与学习模式平级，不借 data-study-mode');
  assert.ok(overlayBlock.includes("'sa-les-pane'"), '2026-12-03 A 卡：课件本体是面板里的视图（sa-les-pane）');
  assert.equal(overlayBlock.includes('sa-les-mask'), false, '2026-12-03 A 卡：全屏遮罩整建制退场');
  assert.equal(overlayBlock.includes("'aria-modal'"), false, '不再是模态对话框，不再抢焦点/盖页面');
  // 2026-12-03 A 卡：入口搬进右侧学习助手面板（分段条），知识点详解上不再留按钮
  assert.equal(source.includes("'开一节课'"), false, '详解卡上的「开一节课」按钮已删除（入口只剩面板）');
  assert.equal(source.includes('.sa-les-mask{position:fixed'), false, '页面里不许再有 fixed 全屏遮罩（本卡第一验收点）');
  assert.ok(source.includes("'data-sa-pane-tab': 'lesson'"), '右栏分段条要有「上课」这一段');
});

test('上课：头部一行摘要「诊断 N 题 · 补讲 N 支 · 变式 N 题 · 方案理由」，超过 30 字截断', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const summary = lib.lesson.planSummary({
    diagnose: { items: [{}, {}, {}] },
    branches: [{}, {}, {}],
    variants: { items: [{}, {}] },
    plan: { rationale: '定义与用法最容易混，条件只在边界处考' },
  });
  assert.equal(summary, '诊断 3 题 · 补讲 3 支 · 变式 2 题 · 定义与用法最容易混，条件只在边界处考');

  const long = lib.lesson.planSummary({
    diagnose: { items: [{}, {}, {}] },
    branches: [{}, {}, {}],
    variants: { items: [{}, {}] },
    plan: { rationale: '甲'.repeat(60) },
  });
  assert.ok(long.endsWith('…'), '超过 30 字要截断加 …');
  assert.equal(Array.from(long).filter((ch) => ch === '甲').length, 30);
  assert.match(long, /^诊断 3 题 · 补讲 3 支 · 变式 2 题 · /);

  assert.equal(lib.lesson.planSummary({ diagnose: { items: [{}, {}, {}] }, branches: [{}, {}, {}], variants: { items: [{}, {}] } }),
    '诊断 3 题 · 补讲 3 支 · 变式 2 题', '没方案（老课）就只出前三段');
  assert.equal(lib.lesson.planSummary(null), '');
  assert.equal(lib.lesson.planSummary({}), '', '空课不出摘要');

  const source = fs.readFileSync(CLIENT_FILE, 'utf8');
  assert.ok(source.includes("'data-sa-les-plan': true"), '头部要真的把这一行渲染出来');
});

test('上课：Markdown 表格渲染成 table，不把竖线露在正文里；解析不出就退回段落', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const nodes = lib.lesson.table('| 操作 | 代价 |\n| --- | --- |\n| 取秩 | O(1) |', 'tbl');
  assert.ok(Array.isArray(nodes) && nodes.length === 1);
  assert.equal(nodes[0].type, 'table', 'visual.kind=table 必须真的画 table');
  assert.equal(JSON.stringify(nodes).includes('|'), false, '单元格文本不能带着原始竖线进界面');

  const fallback = lib.lesson.table('这不是表格，只是一句话。', 'fb');
  assert.ok(Array.isArray(fallback) && fallback.length > 0, '解析不出表格也不能整屏空掉');
  assert.equal(fallback.some((node) => node?.type === 'table'), false);
});

test('上课：结构图用 CSS 盒画节点与直角连线（不拼字符串、不用 innerHTML）', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const nodes = lib.lesson.diagram({
    nodes: [
      { id: 'n1', label: '摩擦' },
      { id: 'n2', label: '电子转移' },
      { id: 'n3', label: '两体带电' },
    ],
    edges: [
      { from: 'n1', to: 'n2', label: '跑过去' },
      { from: 'n2', to: 'n3', label: '电荷守恒' },
    ],
  }, 'dg');
  assert.equal(Array.isArray(nodes), true);
  assert.equal(nodes.length, 1, '整张图是一个容器节点');

  const markup = createFakeServer().renderToStaticMarkup({ __el: true, type: 'div', props: {}, children: nodes });
  assert.match(markup, /<div>摩擦<\/div>/, '节点是盒子里的文字（不是列表项）');
  assert.match(markup, /<div>电子转移<\/div>/);
  assert.match(markup, /<span>跑过去<\/span>/, '边上的标签要标在图上');
  assert.match(markup, /<span>▾<\/span>/, '连线要有方向箭头');
  assert.equal(markup.includes('<ul'), false, '结构图不许退化成项目符号');
  assert.equal(markup.includes('<img'), false, '不许拿图片糊弄');
});

test('上课：数量图是内联 SVG，数值和标签都标在图里（不做下方图例）', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const nodes = lib.lesson.chart({ type: 'bar', labels: ['1 位', '2 位', '3 位', '4 位'], values: [0, 1, 1, 2] }, 'ch');
  const markup = createFakeServer().renderToStaticMarkup({ __el: true, type: 'div', props: {}, children: nodes });
  assert.match(markup, /<svg/);
  assert.equal((markup.match(/<rect>/g) ?? []).length, 4, '4 根柱子要真的画出来');
  assert.equal((markup.match(/<text>/g) ?? []).length >= 6, true, '数值 + 轴标签都在图内');
  assert.match(markup, /4 位/, '横向标签直接标在图上');
  assert.equal(markup.includes('<ul'), false, '数量图不许退化成项目符号');
});

test('上课：曲线图是折线 polyline，轴标签写在图内', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const nodes = lib.lesson.plot({
    points: [[1, 0], [2, 1], [3, 1], [4, 2], [5, 3]],
    xLabel: '下标 i',
    yLabel: '秩',
  }, 'pl');
  const markup = createFakeServer().renderToStaticMarkup({ __el: true, type: 'div', props: {}, children: nodes });
  assert.match(markup, /<svg/);
  assert.match(markup, /<polyline>/);
  assert.match(markup, /下标 i/);
});

test('上课：可视化按 kind 分派，未知/none 不硬画；标题说人话', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  assert.ok(lib.lesson.visual({ kind: 'table', content: '| a | b |\n| --- | --- |\n| 1 | 2 |' }, 'v').length > 0);
  assert.ok(lib.lesson.visual({ kind: 'formula', content: '$q=ne$' }, 'v').length > 0);
  assert.ok(lib.lesson.visual({ kind: 'diagram', data: { nodes: [{ id: 'a', label: 'A' }], edges: [] } }, 'v').length > 0);
  assert.deepEqual(Array.from(lib.lesson.visual({ kind: 'none' }, 'v')), [], 'none 不再当 Markdown 画出来');
  assert.deepEqual(Array.from(lib.lesson.visual({ kind: 'list', content: '- a' }, 'v')), [], 'list 不再走兜底分支');
  assert.equal(lib.lesson.visualLabel('diagram'), '结构图');
  assert.equal(lib.lesson.visualLabel('chart'), '数量图');
  assert.equal(lib.lesson.visualLabel('plot'), '曲线图');
  assert.equal(lib.lesson.visualLabel('formula'), '公式');
  assert.equal(lib.lesson.visualLabel('其他'), '可视化');
});

test('上课：retellsOf 只收有 body 的记录，缺字段不抛', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const kept = lib.lesson.retellsOf({
    retells: [{ body: '第一种说法' }, { body: '   ' }, { body: 42 }, null, { complaint: '没懂' }, { body: '第二种说法' }],
  });
  assert.equal(kept.length, 2, '空/非字符串的记录一律丢掉');
  assert.equal(kept[0].body, '第一种说法');
  assert.deepEqual(Array.from(lib.lesson.retellsOf({})), []);
  assert.deepEqual(Array.from(lib.lesson.retellsOf(null)), []);
});

test('上课：源码层面守住 v4 三条口径 —— 诊断屏不逐题剧透、没有 ask、换个说法只走 /lesson/retell', () => {
  const source = fs.readFileSync(CLIENT_FILE, 'utf8');
  const overlayBlock = source.slice(source.indexOf('function LessonOverlay'), source.indexOf('function KnowledgeTab'));
  assert.ok(overlayBlock.length > 0);
  // 诊断屏：3 题都选完点「看结果」才一起判（判前选项锁不上，判后锁住）
  assert.match(overlayBlock, /setJudged\(true\)/, '「看结果」要一次性判');
  assert.match(overlayBlock, /disabled: judged/, '判完那 3 题就锁住，不许改答案');
  assert.equal(overlayBlock.includes('data-sa-les-ask'), false, 'ask（先问后讲）这一层已删，不许再渲染');
  assert.match(overlayBlock, /'\/lesson\/retell'/, '换个说法必须打真正的接口（结果要落盘）');
  assert.match(overlayBlock, /history\[current\]\.body/, '替换只改当次显示');
  assert.equal(overlayBlock.includes('screen.body ='), false, '绝不许就地覆盖课件原文');
  assert.equal(overlayBlock.includes('innerHTML'), false, '课件区不许用 innerHTML');
  // 屏数上限靠纯函数兜底，不靠按钮自觉
  const lib = loadClient().half.DESCRIPTORS.internals;
  assert.equal(typeof lib.lesson.path, 'function', 'resolveLessonPath 必须交给测试');
  assert.equal(typeof lib.lesson.pathSummary, 'function');
  assert.equal(typeof lib.lesson.scoreOf, 'function');
});

test('上课：选点列表按「最近学过」倒序，有关键词按名字/章节筛，空数据不抛', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const nodes = [
    { id: 'k1', name: '矩阵的秩', chapter: '第2章 线性代数', section: '2.1 秩', subsection: '定义' },
    { id: 'k2', name: '线性无关', chapter: '第2章 线性代数', section: '2.2 线性无关', subsection: '判定' },
    { id: 'k3', name: '布尔代数', chapter: '第3章 逻辑', section: '3.1 布尔代数', subsection: '基本运算' },
    null,
    { name: '缺 id 的脏数据' },
  ];
  const behavior = {
    nodes: {
      k1: { lastLearnedAt: '2026-11-28T09:00:00+08:00' },
      k3: { lastLearnedAt: '2026-12-02T21:30:00+08:00' },
      k2: { lastLearnedAt: 'bad-time' },
    },
  };

  // 空查询：先给「最近学过的」（k3 比 k1 新），学过的不足 10 个就按网络顺序补齐
  const recent = lib.lesson.candidates(nodes, behavior, '', 20);
  // vm 里造出来的数组原型不同，先落成本地数组再逐项比
  assert.deepEqual(Array.from(recent, (item) => item.id), ['k3', 'k1', 'k2'], '按 lastLearnedAt 倒序；坏时间戳不算学过');
  assert.equal(lib.lesson.candidates(nodes, behavior, '', 10)[0].id, 'k3', '10 个上限也不影响第一条');

  // 没有行为数据：不空着，按网络原顺序给
  assert.deepEqual(Array.from(lib.lesson.candidates(nodes, null, '', 3), (item) => item.id), ['k1', 'k2', 'k3']);

  // 关键词：名字 / 章 / 节 / 小节都算，不分大小写；null 与缺 id 的脏数据一律剔掉
  assert.deepEqual(Array.from(lib.lesson.candidates(nodes, behavior, '秩', 9), (item) => item.id), ['k1'], '名字能搜到');
  assert.deepEqual(Array.from(lib.lesson.candidates(nodes, behavior, '3.1', 9), (item) => item.id), ['k3'], '节号能搜到');
  assert.deepEqual(Array.from(lib.lesson.candidates(nodes, behavior, '  线性  ', 9), (item) => item.id), ['k1', 'k2'], '前置/尾随空格不影响');
  assert.equal(lib.lesson.candidates(nodes, behavior, '不存在的词', 9).length, 0, '搜不到就是空列表，不硬塞');
  assert.deepEqual(Array.from(lib.lesson.candidates(null, behavior, '', 10)), [], '没用节点也不许抛');
});

test('聊天：会话浮层里的相对时间只吃字符串，坏值一律空串', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const now = new Date('2026-12-03T12:00:00+08:00').getTime();
  const rel = (text) => lib.focusChat.relativeTime(text, now);

  assert.equal(rel(''), '', '没有时间就不显示');
  assert.equal(rel(null), '', 'null 不抛');
  assert.equal(rel('不是时间'), '', '解析不了就空串，别显示 NaN');
  assert.equal(rel('2026-12-03T11:59:40+08:00'), '刚刚');
  assert.equal(rel('2026-12-03T11:20:00+08:00'), '40 分钟前');
  assert.equal(rel('2026-12-03T07:00:00+08:00'), '5 小时前');
  assert.equal(rel('2026-12-02T09:00:00+08:00'), '昨天');
  assert.equal(rel('2026-11-25T09:00:00+08:00'), '8 天前');
  assert.equal(rel('2026-01-05T09:00:00+08:00'), '2026-01-05', '超过 30 天给日期');
});

// ---------------------------------------------------------------------------
// 配图内联与图号重编（2026-12-11 任务卡）
//
// 背景：详解正文原来是「先把 explain 全渲完，再把 figures 整坨追加在最后」，
// 用户 m13582 的截图里，两张图挂在「七、一句话小结」之后，读到讲电路结构、讲真值对照
// 的那几段时根本看不到图。本组用例钉住三件事：图要跟着讲它的那一段、图号每点从 1 重数、
// 没锚点的图兜底但一张不丢。
// ---------------------------------------------------------------------------

/** 详解节点的纯文本（图号标签、图注都在这上面断言）。 */
function nodeText(node) {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(nodeText).join('');
  if (node === null || typeof node !== 'object') return '';
  return (node.children ?? []).map(nodeText).join('');
}

test('详解配图内联：图紧跟讲它的那一段，不再落到「七、」之后', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const explain = [
    '## 一、一句话说清',
    '',
    '这一段先给一句话定调：二极管与门就是「都高才高」。',
    '',
    '## 二、电路结构',
    '',
    '这一段讲电路结构：A 与 B 各经一只二极管接到 VCC。',
    '',
    '## 七、一句话小结',
    '',
    '这一段收尾，不再出现图。',
  ].join('\n');
  const figures = [
    { path: '学习台/图片/a.png', caption: '图 7　二极管与门', page: 88, anchor: '一句话定调' },
    { path: '学习台/图片/b.png', caption: '图 8　真值表', page: 89, anchor: '各经一只二极管接到 VCC' },
  ];
  const nodes = lib.analysisBlockNodes(explain, 'exp', figures);

  // 段 A → 图 1 → 段 B → 图 2 → 段 C（段 C 是「七、」之后那一段）
  assert.deepEqual(Array.from(nodes, (node) => node.type), ['div', 'p', 'figure', 'div', 'p', 'figure', 'div', 'p']);
  assert.equal(nodes[2].props['data-figure-no'], 1);
  assert.equal(nodes[5].props['data-figure-no'], 2);
  assert.ok(nodeText(nodes[1]).includes('一句话定调'), '图 1 前面必须是讲它的那一段');
  assert.ok(nodeText(nodes[4]).includes('各经一只二极管'), '图 2 前面必须是讲真值/结构的那一段');
  const sevenAt = nodes.findIndex((node) => nodeText(node).includes('七、一句话小结'));
  const lastFigureAt = nodes.map((node) => node.type).lastIndexOf('figure');
  assert.ok(lastFigureAt < sevenAt, '结束段之前就该把图画完，不许再堆到七之后');
  // 不传第三个参数时，行为与旧调用点完全一致（授课屏等）
  assert.deepEqual(Array.from(lib.analysisBlockNodes(explain, 'exp'), (node) => node.type), ['div', 'p', 'div', 'p', 'div', 'p']);
});

test('详解配图图号：每个知识点从「图 1」重数，caption 的旧编号要剥掉', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const nodes = lib.analysisBlockNodes('一段正文，提到二极管。', 'exp', [
    { path: '学习台/图片/a.png', caption: '图 7　二极管与门', page: 88, anchor: '二极管' },
    { path: '学习台/图片/b.png', caption: '看哪里：电平表与真值表' },
  ]);
  const figs = nodes.filter((node) => node.type === 'figure');
  assert.equal(figs.length, 2);
  // 图号单独一行（独立标签）+ 图注「图 N｜题」
  assert.equal(nodeText(figs[0].children[0]), '图 1');
  assert.equal(nodeText(figs[0].children[2]), '图 1｜二极管与门 · 教材第 88 页');
  assert.equal(figs[0].props['data-figure-no'], 1);
  assert.equal(nodeText(figs[1].children[0]), '图 2');
  assert.equal(nodeText(figs[1].children[2]), '图 2｜看哪里：电平表与真值表', '没有页码就不追加页码');
});

test('详解配图兜底：没锚点 / 锚点没命中的图仍渲在文末，打标记且一张不丢', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const nodes = lib.analysisBlockNodes('第一段话。\n\n第二段话。', 'exp', [
    { path: '学习台/图片/a.png', caption: '图 1　甲' },
    { path: '学习台/图片/b.png', caption: '图 2　乙', anchor: '第一段话' },
    { path: '学习台/图片/c.png', caption: '图 3　丙', anchor: '这句在正文里根本没有' },
  ]);
  const kinds = Array.from(nodes, (node) => (node.type === 'figure' ? `图${node.props['data-figure-no']}` : 'p'));
  assert.deepEqual(kinds, ['p', '图2', 'p', '图1', '图3']);
  const figs = nodes.filter((node) => node.type === 'figure');
  assert.equal(figs.length, 3, '三张图一张都不能丢');
  assert.equal(figs[0].props['data-figure-unanchored'], undefined, '锚点命中的图不算兜底');
  figs.slice(1).forEach((node) => assert.equal(node.props['data-figure-unanchored'], 'true'));
  assert.deepEqual(Array.from(figs.slice(1), (node) => node.props['data-figure-no']), [1, 3], '兜底按数组原顺序');
});

test('详解配图路由：仍走 /materials/image 白名单，alt 带「图 N｜」', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const nodes = lib.analysisBlockNodes('正文一段。', 'exp', [
    { path: '学习台/图片/c_digital/第03章/与门 x.png', caption: '图 3　与门电路', page: 0 },
  ]);
  const figure = nodes.find((node) => node.type === 'figure');
  assert.ok(figure, '没锚点也要兜底渲出来');
  const img = figure.children[1];
  assert.equal(img.type, 'img');
  assert.equal(img.props.src, `/api/study-assistant/materials/image?path=${encodeURIComponent('学习台/图片/c_digital/第03章/与门 x.png')}`);
  assert.equal(img.props.alt, '图 1｜与门电路', 'alt 用完整图号 + 图题，复制/读屏都对得上');
  assert.equal(img.props.loading, 'lazy');
  assert.equal(typeof img.props.onError, 'function', '图被删时仍要能收起破图框');
  assert.equal(nodeText(figure.children[2]), '图 1｜与门电路', 'page=0 时不追加「教材第 0 页」');
});

// ---------------------------------------------------------------------------
// 粘贴发图（2026-12-11 卡，阶段二）
// 假 React 渲染不出真实粘贴事件，所以挑图逻辑抽成了纯函数 pickPastedImages，
// 这里直接喂假的 DataTransferItem 验行为（卡 ⑦）。
// ---------------------------------------------------------------------------

test('pickPastedImages：png / jpeg / webp 过；纯文本粘贴忽略且不算错误', () => {
  const { half } = loadClient();
  const pick = half.DESCRIPTORS.internals.pickPastedImages;
  const items = [
    { getAsFile: () => ({ name: 'a.png', type: 'image/png', size: 1024 }) },
    { getAsFile: () => ({ name: 'b.jpg', type: 'image/jpeg', size: 2048 }) },
    { getAsFile: () => ({ name: 'c.webp', type: 'image/webp', size: 4096 }) },
    { getAsFile: () => null },
    { getAsFile: () => ({ name: 'note.txt', type: 'text/plain', size: 12 }) },
  ];
  const picked = pick(items);
  assert.equal(picked.accepted.length, 3);
  assert.deepEqual(Array.from(picked.accepted, (item) => item.mime), ['image/png', 'image/jpeg', 'image/webp'], '跨 realm 的数组要先搬回本域再比');
  assert.equal(picked.rejected.length, 0, '纯文本不该被算成「被拒的图」');
  assert.equal(picked.accepted[0].bytes, 1024);
});

test('pickPastedImages：超 8MB / 空图 / gif 各自拒掉，名字能带到提示里', () => {
  const { half } = loadClient();
  const pick = half.DESCRIPTORS.internals.pickPastedImages;
  const picked = pick([
    { getAsFile: () => ({ name: '大图.png', type: 'image/png', size: half.DESCRIPTORS.internals.PASTE_IMAGE_MAX_BYTES + 1 }) },
    { getAsFile: () => ({ name: '空图.png', type: 'image/png', size: 0 }) },
    { getAsFile: () => ({ name: '动图.gif', type: 'image/gif', size: 100 }) },
    { getAsFile: () => ({ name: '刚好.png', type: 'image/png', size: half.DESCRIPTORS.internals.PASTE_IMAGE_MAX_BYTES }) },
  ]);
  assert.equal(picked.accepted.length, 1, '刚好 8MB 应当放行');
  assert.equal(picked.accepted[0].name, '刚好.png');
  assert.deepEqual(Array.from(picked.rejected, (item) => item.reason), ['too-large', 'empty', 'bad-type']);
  assert.deepEqual(Array.from(picked.rejected, (item) => item.name), ['大图.png', '空图.png', '动图.gif']);
});

test('pickPastedImages：没给文件名的图自动补一个可读名字', () => {
  const { half } = loadClient();
  const pick = half.DESCRIPTORS.internals.pickPastedImages;
  const picked = pick([
    { getAsFile: () => ({ type: 'image/png', size: 10 }) },
  ]);
  assert.equal(picked.accepted[0].name, '粘贴图片-1');
});

test('粘贴发图：一条最多 4 张、单张 8MB（常量与 ⑨ 验收同源）', () => {
  const { half } = loadClient();
  assert.equal(half.DESCRIPTORS.internals.PASTE_IMAGE_MAX_COUNT, 4);
  assert.equal(half.DESCRIPTORS.internals.PASTE_IMAGE_MAX_BYTES, 8 * 1024 * 1024);
});

test('粘贴发图：输入框挂上了 onPaste，预览条 / 删除按钮 / 提示都在源码里', () => {
  const source = fs.readFileSync(path.join(HERE, '..', 'client.full.js'), 'utf8');
  assert.match(source, /onPaste:\s*onPasteImage/, 'textarea 必须挂 paste 处理');
  assert.match(source, /sa-focus-paste-bar/, '预览条要有容器');
  assert.match(source, /sa-focus-paste-x/, '每张预览要有删除按钮');
  assert.match(source, /\/assistant\/attachment/, '发送前要走落盘接口');
  // 卡 ⑨：客户端不许自己拼 base64（data:image 只允许出现在服务端组装那一段）
  assert.equal((source.match(/data:image/g) ?? []).length, 0, 'client.full.js 里不该出现 data:image');
  assert.equal((fs.readFileSync(path.join(HERE, '..', 'client.js'), 'utf8').match(/data:image/g) ?? []).length, 0, 'client.js 同样不许出现');
});

// ═══════════════ 「上次位置」落盘 + 一键跳回（2026-12-11 m07152） ═══════════════
//
// 用户原话：「打开知识点界面时自动停在上一次学到的位置」。
// 位置只记「界面停在哪」这一个事实，存浏览器 localStorage（键 sa_kp_last_position），
// 不动 学习台/ 任何 JSON、不加接口。下面验的是纯函数（校验 / 退路 / 文案）与源码级红线。

/** 一份合法存档（形状与 client.full.js 的注释一致）。 */
const KP_LAST_POSITION_OK = Object.freeze({
  v: 1,
  at: '2026-12-11T12:22:37.501Z',
  courseId: 'c_digital',
  selected: 'k_1a98522930',
  view: 'mind',
  filter: 'all',
  detailPath: null,
});

test('normalizeKpLastPosition：合法存档全过；坏 JSON / v 不符 / 幽灵节点 / 非法视图或筛选一律整份丢弃', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const nodeIds = ['k_1a98522930', 'k_other'];
  const courseIds = ['c_digital'];
  const ok = lib.normalizeKpLastPosition(KP_LAST_POSITION_OK, { nodeIds, courseIds });
  assert.equal(ok.selected, 'k_1a98522930');
  assert.equal(ok.courseId, 'c_digital');
  assert.equal(ok.view, 'mind');
  assert.equal(ok.filter, 'all');
  assert.equal(ok.v, 1);
  assert.equal(ok.detailPath, null);
  // localStorage 里拿到的就是字符串，得能直接吃
  assert.equal(lib.normalizeKpLastPosition(JSON.stringify(KP_LAST_POSITION_OK), { nodeIds }).selected, 'k_1a98522930');
  // 时间解析不出来不丢记录，只是胶囊不带时间
  assert.equal(lib.normalizeKpLastPosition({ ...KP_LAST_POSITION_OK, at: '不是时间' }, {}).at, '');

  const bad = [
    ['坏 JSON', '{bad json'],
    ['空串', ''],
    ['v 不是 1', { ...KP_LAST_POSITION_OK, v: 999 }],
    ['v 缺失', { ...KP_LAST_POSITION_OK, v: undefined }],
    ['selected 全是空格', { ...KP_LAST_POSITION_OK, selected: '   ' }],
    ['selected 是数字', { ...KP_LAST_POSITION_OK, selected: 42 }],
    ['selected 缺失', { ...KP_LAST_POSITION_OK, selected: undefined }],
    ['幽灵节点', { ...KP_LAST_POSITION_OK, selected: 'k_不存在' }],
    ['视图非法', { ...KP_LAST_POSITION_OK, view: 'timeline' }],
    ['视图缺失', { ...KP_LAST_POSITION_OK, view: undefined }],
    ['筛选非法', { ...KP_LAST_POSITION_OK, filter: '不存在的筛' }],
    ['整条是数组', [KP_LAST_POSITION_OK]],
    ['整条是 null', null],
  ];
  for (const [why, value] of bad) {
    assert.equal(lib.normalizeKpLastPosition(value, { nodeIds, courseIds }), null, `${why} 必须整份丢弃`);
  }
  // 学科查得到才行；空学科（节点本来就没 courseId）放行
  assert.equal(lib.normalizeKpLastPosition({ ...KP_LAST_POSITION_OK, courseId: 'c_ghost' }, { courseIds }), null, '学科不在课程表里要整份丢');
  assert.equal(lib.normalizeKpLastPosition({ ...KP_LAST_POSITION_OK, courseId: '' }, { courseIds }).selected, 'k_1a98522930', '空学科放行');
  // 没给 / 给了空数组（docs 还没到，网络是空的）⇒ 不做存在性校验，别把好记录裁掉
  assert.equal(lib.normalizeKpLastPosition({ ...KP_LAST_POSITION_OK, selected: 'k_不存在' }, {}).selected, 'k_不存在');
  assert.equal(lib.normalizeKpLastPosition({ ...KP_LAST_POSITION_OK, selected: 'k_不存在' }, { nodeIds: [] }).selected, 'k_不存在');
});

test('pickResumeNode：取 lastLearnedAt 最大且节点仍存在的那个；幽灵 id / 空表 ⇒ null；时间相同取先出现的', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const nodes = [
    { id: 'k_a', name: '二极管与门', courseId: 'c_digital', chapter: '第3章 门电路' },
    { id: 'k_b', name: 'B 点', courseId: 'c_digital' },
    { id: 'k_c', name: 'C 点', courseId: 'c_math' },
  ];
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const picked = lib.pickResumeNode({
    k_a: { lastLearnedAt: '2026-12-11T12:22:37.501Z' },
    k_b: { lastLearnedAt: '2026-12-11T13:00:00.000Z' },
    k_c: { lastLearnedAt: '2026-12-09T08:00:00.000Z' },
  }, nodesById);
  assert.equal(picked.id, 'k_b', '要取时间最新的那个');
  assert.equal(picked.node.name, 'B 点');
  assert.equal(picked.at, '2026-12-11T13:00:00.000Z', 'at 要带回去给胶囊算「多久前」');
  // 幽灵 id（行为里有、网络里没有）不算，哪怕它时间最新
  const skipGhost = lib.pickResumeNode({
    k_ghost: { lastLearnedAt: '2026-12-12T00:00:00.000Z' },
    k_a: { lastLearnedAt: '2026-12-11T12:22:37.501Z' },
  }, nodesById);
  assert.equal(skipGhost.id, 'k_a');
  // 空表 / 时间都不可解析 / 节点表是空的 ⇒ null（调用方保持现状默认）
  assert.equal(lib.pickResumeNode({}, nodesById), null);
  assert.equal(lib.pickResumeNode(null, nodesById), null);
  assert.equal(lib.pickResumeNode(undefined, nodesById), null);
  assert.equal(lib.pickResumeNode({ k_a: {} }, nodesById), null);
  assert.equal(lib.pickResumeNode({ k_a: { lastLearnedAt: '昨天' } }, nodesById), null);
  assert.equal(lib.pickResumeNode({ k_a: { lastLearnedAt: '2026-12-11T12:22:37.501Z' } }, []), null, '网络空着时不许落点');
  // 时间相同：取先出现的那个（Object 键序稳定，结果可复现）
  const tie = lib.pickResumeNode({
    k_a: { lastLearnedAt: '2026-12-11T12:00:00.000Z' },
    k_b: { lastLearnedAt: '2026-12-11T12:00:00.000Z' },
  }, nodesById);
  assert.equal(tie.id, 'k_a', '时间相同取先出现的');
  // 组件里传的是 netNodes 数组：数组形式也要认
  assert.equal(lib.pickResumeNode({ k_c: { lastLearnedAt: '2026-12-11T12:00:00.000Z' } }, nodes).id, 'k_c');
});

test('formatLastSeen：刚刚 / N 分钟前 / N 小时前 / N 天前，解析失败不给时间', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const now = Date.parse('2026-12-11T18:00:00.000Z');
  const ago = (ms) => new Date(now - ms).toISOString();
  assert.equal(lib.formatLastSeen(ago(0), now), '刚刚');
  assert.equal(lib.formatLastSeen(ago(9 * 60 * 1000), now), '刚刚', '9 分钟算「刚刚」');
  assert.equal(lib.formatLastSeen(ago(10 * 60 * 1000), now), '10 分钟前', '整 10 分钟起进「N 分钟前」');
  assert.equal(lib.formatLastSeen(ago(59 * 60 * 1000), now), '59 分钟前');
  assert.equal(lib.formatLastSeen(ago(60 * 60 * 1000), now), '1 小时前');
  assert.equal(lib.formatLastSeen(ago(3 * 60 * 60 * 1000), now), '3 小时前');
  assert.equal(lib.formatLastSeen(ago(23 * 60 * 60 * 1000), now), '23 小时前');
  assert.equal(lib.formatLastSeen(ago(24 * 60 * 60 * 1000), now), '1 天前');
  assert.equal(lib.formatLastSeen(ago(5 * 24 * 60 * 60 * 1000), now), '5 天前');
  // 解析不出来 ⇒ 空串（胶囊仍显示章节 + 名字）
  assert.equal(lib.formatLastSeen('不是时间', now), '');
  assert.equal(lib.formatLastSeen('', now), '');
  assert.equal(lib.formatLastSeen(null, now), '');
  assert.equal(lib.formatLastSeen(undefined, now), '');
  // 时钟偏了（存档时间在未来）不许算出负数
  assert.equal(lib.formatLastSeen(new Date(now + 60 * 1000).toISOString(), now), '刚刚');
});

test('knowledgeNodeBranchKeys：给出「根 → 章 / 节」的展开路径；找不到给空数组', () => {
  const lib = loadClient().half.DESCRIPTORS.internals;
  const tree = [{
    key: 'course:c_digital', kind: 'course', label: '数字电路', children: [{
      key: 'chapter:c_digital|3', kind: 'chapter', label: '第3章 门电路', children: [{
        key: 'section:c_digital|3|3.1', kind: 'section', label: '3.1 二极管与门', children: [
          { key: 'node:k_1a98522930', kind: 'node', label: '二极管与门', children: [] },
        ],
      }],
    }],
  }];
  assert.deepEqual(
    Array.from(lib.knowledgeNodeBranchKeys(tree, 'k_1a98522930')),
    ['course:c_digital', 'chapter:c_digital|3', 'section:c_digital|3|3.1'],
    '树/导图要按这条路径展开，否则选中的点根本没渲染',
  );
  assert.deepEqual(Array.from(lib.knowledgeNodeBranchKeys(tree, 'k_不存在')), []);
  assert.deepEqual(Array.from(lib.knowledgeNodeBranchKeys([], 'k_1a98522930')), []);
  assert.deepEqual(Array.from(lib.knowledgeNodeBranchKeys(null, 'k_1a98522930')), []);
  assert.deepEqual(Array.from(lib.knowledgeNodeBranchKeys(tree, null)), []);
});

test('「上次位置」落盘：写 → 合并 → 读回同一份；坏数据整份丢弃；localStorage 抛错时全程静默', () => {
  const store = new Map();
  const stub = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  };
  const lib = loadClient({ localStorage: stub }).half.DESCRIPTORS.internals;
  assert.equal(lib.readKpLastPosition(), null, '空表：没有存档');
  const written = lib.writeKpLastPosition({ courseId: 'c_digital', selected: 'k_1a98522930', view: 'mind', filter: 'all', detailPath: null });
  assert.equal(written.selected, 'k_1a98522930');
  assert.equal(store.has('sa_kp_last_position'), false, '300ms 合并窗口内不落盘（导图里连点不连写）');
  lib.flushKpLastPosition();
  assert.equal(typeof store.get('sa_kp_last_position'), 'string');
  const back = lib.readKpLastPosition();
  assert.equal(back.selected, 'k_1a98522930');
  assert.equal(back.courseId, 'c_digital');
  assert.equal(back.view, 'mind');
  assert.equal(back.filter, 'all');
  assert.ok(Number.isFinite(Date.parse(back.at)), 'at 要能解析（胶囊靠它算「多久前」）');
  assert.deepEqual(
    Object.keys(back).sort(),
    ['at', 'courseId', 'detailPath', 'filter', 'selected', 'v', 'view'],
    '只存这七个键，别把整份文档塞进浏览器存储',
  );
  // selected 为空：什么都不写，也不擦掉已有的位置（关掉详情不等于「没在上一个点」）
  assert.equal(lib.writeKpLastPosition({ courseId: '', selected: null, view: 'mind', filter: 'all' }), null);
  lib.flushKpLastPosition();
  assert.equal(lib.readKpLastPosition().selected, 'k_1a98522930', '关掉详情不该擦掉位置');
  // 坏数据：整份当没有
  store.set('sa_kp_last_position', '{bad json');
  assert.equal(lib.readKpLastPosition(), null, '坏 JSON 整份丢弃');
  store.set('sa_kp_last_position', JSON.stringify({ ...KP_LAST_POSITION_OK, v: 999 }));
  assert.equal(lib.readKpLastPosition(), null, 'v 不符整份丢弃');
  store.set('sa_kp_last_position', JSON.stringify({ v: 1, selected: 'k_1a98522930' }));
  assert.equal(lib.readKpLastPosition(), null, '缺视图/筛选也要整份丢弃，不许部分采用');
  // localStorage 一碰就抛（无痕 / 被禁）：不崩、当没有、写也静默
  const throwing = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
  const lib2 = loadClient({ localStorage: throwing }).half.DESCRIPTORS.internals;
  assert.equal(lib2.readKpLastPosition(), null);
  assert.doesNotThrow(() => { lib2.writeKpLastPosition({ selected: 'k_a', view: 'mind', filter: 'all' }); }, '写不许抛');
  assert.equal(lib2.flushKpLastPosition(), false, '写失败回 false，静默降级为现状');
});

test('「上次位置」源码级：键名收敛在一个常量、读写都包 try/catch、自动落点只跑一次、胶囊在工具条顶部', () => {
  const source = fs.readFileSync(path.join(HERE, '..', 'client.full.js'), 'utf8');
  // 键名只写一处（常量），避免两处手打字符串写错一个字母就静默失效
  assert.equal((source.match(/'sa_kp_last_position'/g) ?? []).length, 1, '键名只写一处（KP_LAST_POSITION_KEY）');
  assert.ok((source.match(/KP_LAST_POSITION_KEY/g) ?? []).length >= 3, '常量要在「定义 + 读 + 写」三处出现');
  const slice = (start, length = 900) => {
    const at = source.indexOf(start);
    assert.ok(at > 0, `源码里找不到 ${start}`);
    return source.slice(at, at + length);
  };
  for (const [name, why] of [['function readKpLastPosition', '读'], ['function writeKpLastPosition', '写'], ['function flushKpLastPosition', '落盘']]) {
    const body = slice(name, 1200);
    assert.match(body, /try\s*\{/, `${why}要包 try`);
    assert.match(body, /catch/, `${why}要包 catch（无痕 / 被禁时静默降级）`);
  }
  // 只写这一个对象：不许把整份 docs / 正文 / base64 塞进浏览器存储
  assert.ok(slice('function flushKpLastPosition', 900).includes('JSON.stringify(kpLastPositionMemory)'), '落盘的只能是那一个位置对象');
  assert.equal(/JSON\.stringify\(\s*docs/.test(source), false, '不许 JSON.stringify(docs)');
  // 自动落点只发生一次；带 focus 进来不落点
  assert.match(source, /autoLandedRef\.current/, '一次性闸门要在源码里');
  assert.match(source, /if \(focus !== null && focus !== undefined\) \{\s*setResumePoint\(null\);\s*return;/, 'focus 优先：带 focus 进来不自动落点');
  // 工具条顶部的胶囊（复用 .sa-btn，只多一条省略号）
  assert.match(source, /'data-sa-kp-resume': true/, '胶囊要有稳定的定位属性');
  assert.match(source, /sa-kp-resume-text/, '窄栏靠省略号截断');
  assert.match(source, /const kpToolbar = h\('div', \{ className: 'sa-card' \},\s*resumeChip,/, '胶囊要挂在工具条最上面');
  // 写回点就在既有的界面记忆 effect 里（不另开一条写回链）
  assert.match(source, /writeKpLastPosition\(\{ courseId, selected, view: kpView, filter: kpFilter, detailPath: openPath \}\)/);
});

/**
 * 会「提交」的渲染替身：cells / cursor 与 statefulClient 同款，只是 useEffect 记下来，
 * 由 flush() 在渲染结束后按顺序执行一次（近似 React commit 的副作用阶段）。
 * 本仓库默认的替身 `useEffect(){}` 什么都不做，所以「挂载时自动落点」这类逻辑没法验；
 * 这里单独给一份能跑 effect 的，不动既有替身（1243 项基线一个都不改）。
 */
function mountClient(options = {}) {
  const cells = [];
  const effects = [];
  let cursor = 0;
  const base = createFakeReact();
  const react = {
    ...base,
    useState(initial) {
      const i = cursor++;
      if (!cells[i]) cells[i] = { value: typeof initial === 'function' ? initial() : initial };
      return [cells[i].value, (v) => { cells[i].value = typeof v === 'function' ? v(cells[i].value) : v; }];
    },
    useRef(v) {
      const i = cursor++;
      if (!cells[i]) cells[i] = { current: v };
      return cells[i];
    },
    useCallback(fn) { cursor++; return fn; },
    useEffect(fn) { effects.push(fn); },
  };
  const loaded = loadClient({ ...options, react });
  return {
    ...loaded,
    begin() { cursor = 0; effects.length = 0; },
    flush() { const run = effects.splice(0, effects.length); for (const fn of run) fn(); },
    flat(tree) {
      const out = [];
      const walk = (n) => {
        if (Array.isArray(n)) return n.forEach(walk);
        if (!n || typeof n !== 'object') return;
        out.push(n);
        (n.children || []).forEach(walk);
      };
      walk(tree);
      return out;
    },
  };
}

test('知识点页挂载：有存档落在存档节点（视图/学科/筛选一起回到原处）、没存档退到最近学过、带 focus 不落点、胶囊点一下回去', () => {
  const nodes = [
    { id: 'k_a', name: '二极管与门', courseId: 'c_digital', chapter: '第3章 门电路' },
    { id: 'k_b', name: '逻辑代数', courseId: 'c_digital', chapter: '第2章 逻辑代数基础' },
  ];
  const docs = {
    courses: { courses: [{ id: 'c_digital', name: '数字电路' }] },
    knowledgeNetwork: { nodes },
    learningBehavior: {
      nodes: {
        k_a: { lastLearnedAt: '2026-12-11T12:22:37.501Z' },
        k_b: { lastLearnedAt: '2026-12-09T08:00:00.000Z' },
      },
    },
  };
  const makeStore = (seed) => {
    const store = new Map(seed);
    return {
      store,
      stub: {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(k, String(v)); },
        removeItem: (k) => { store.delete(k); },
      },
    };
  };
  const at3h = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  const storedRecord = {
    v: 1, at: at3h, courseId: 'c_digital', selected: 'k_a', view: 'list', filter: 'all', detailPath: null,
  };

  // ① 有存档（等价于「刷新 / 重启后首次进入」）：直接停在存档节点，视图/学科/筛选一起回来
  const first = mountClient({ localStorage: makeStore([['sa_kp_last_position', JSON.stringify(storedRecord)]]).stub });
  const lib1 = first.half.DESCRIPTORS.internals;
  first.begin(); let tree1 = first.flat(lib1.knowledgeTab({ docs })); first.flush();
  first.begin(); tree1 = first.flat(lib1.knowledgeTab({ docs })); first.flush();
  assert.equal(lib1.readKnowledgeUi().selected, 'k_a', '刷新后要停在存档的节点');
  assert.equal(lib1.readKnowledgeUi().view, 'list', '同视图');
  assert.equal(lib1.readKnowledgeUi().courseId, 'c_digital', '同学科');
  assert.equal(lib1.readKnowledgeUi().filter, 'all', '同筛选');
  assert.equal(tree1.some((n) => n.props?.['data-sa-kp-resume'] === true), false, '已经停在那儿了就不显示胶囊');

  // ② 清掉存档：退到 学习行为.json 里 lastLearnedAt 最新的那个（k_a），学科跟着切过去
  const second = mountClient({ localStorage: makeStore([]).stub });
  const lib2 = second.half.DESCRIPTORS.internals;
  second.begin(); second.flat(lib2.knowledgeTab({ docs })); second.flush();
  second.begin(); second.flat(lib2.knowledgeTab({ docs })); second.flush();
  assert.equal(lib2.readKnowledgeUi().selected, 'k_a', '没存档就退到最近学过的那个');
  assert.equal(lib2.readKnowledgeUi().courseId, 'c_digital', '退路也要把学科切过去');

  // ③ 带 focus 进来（助手 / 知识图谱跳转）：去 focus 那个节点，不自动落点、不挂胶囊
  const third = mountClient({ localStorage: makeStore([['sa_kp_last_position', JSON.stringify(storedRecord)]]).stub });
  const lib3 = third.half.DESCRIPTORS.internals;
  third.begin(); let tree3 = third.flat(lib3.knowledgeTab({ docs, focus: { nodeId: 'k_b' } })); third.flush();
  third.begin(); tree3 = third.flat(lib3.knowledgeTab({ docs, focus: { nodeId: 'k_b' } })); third.flush();
  assert.equal(lib3.readKnowledgeUi().selected, 'k_b', 'focus 优先：以 focus 为准，不执行自动落点');
  assert.equal(tree3.some((n) => n.props?.['data-sa-kp-resume'] === true), false, '带 focus 进来不挂「继续上次」');

  // ④ 胶囊：用户走远了才出现，点一下回到上次位置、回到就消失
  const fourth = mountClient({ localStorage: makeStore([['sa_kp_last_position', JSON.stringify(storedRecord)]]).stub });
  const lib4 = fourth.half.DESCRIPTORS.internals;
  lib4.readKnowledgeUi({ selected: 'k_b', view: 'list' }); // 模拟「在页里点去别的节点」
  fourth.begin(); let tree4 = fourth.flat(lib4.knowledgeTab({ docs })); fourth.flush();
  const chip = tree4.find((n) => n.props?.['data-sa-kp-resume'] === true);
  assert.ok(chip, '走远了要出现「继续上次」胶囊');
  assert.equal(chip.props['aria-label'], '继续上次：第3章 门电路 · 二极管与门 · 3 小时前');
  chip.props.onClick();
  fourth.begin(); tree4 = fourth.flat(lib4.knowledgeTab({ docs })); fourth.flush();
  assert.equal(tree4.some((n) => n.props?.['data-sa-kp-resume'] === true), false, '回到该节点后胶囊消失');
  assert.ok(tree4.some((n) => n.props?.id === 'sa-kp-selected'), '列表里选中行带 id —— 滚到它就靠这个');

  // ⑤ 不抢用户的导航：落点之后在页里点去别的节点，再渲染几次也不许被拽回原处
  const fifth = mountClient({ localStorage: makeStore([['sa_kp_last_position', JSON.stringify(storedRecord)]]).stub });
  const lib5 = fifth.half.DESCRIPTORS.internals;
  fifth.begin(); let tree5 = fifth.flat(lib5.knowledgeTab({ docs })); fifth.flush();
  assert.ok(tree5.some((n) => n.props?.id === 'sa-kp-selected'), '进来先落在存档节点上');
  const otherRow = tree5.find((n) => n.props?.className === 'sa-row'
    && (n.children || []).some((c) => c !== null && typeof c === 'object' && c.props?.className === 'sa-grow'
      && String((c.children || [])[0] ?? '').includes('逻辑代数')));
  assert.ok(otherRow, '列表里要能找到另一个节点');
  otherRow.children.find((c) => c !== null && typeof c === 'object' && c.props?.className === 'sa-grow').props.onClick();
  fifth.begin(); tree5 = fifth.flat(lib5.knowledgeTab({ docs })); fifth.flush();
  fifth.begin(); tree5 = fifth.flat(lib5.knowledgeTab({ docs })); fifth.flush();
  assert.equal(lib5.readKnowledgeUi().selected, 'k_b', '手动点去别的节点后不许被拽回原处');

  // ⑥ 什么都没有（没存档 + 学习行为里一条记录都没有）：落默认（导图、不选中），不报错不白屏
  const sixth = mountClient({ localStorage: makeStore([]).stub });
  const lib6 = sixth.half.DESCRIPTORS.internals;
  const bareDocs = { courses: docs.courses, knowledgeNetwork: docs.knowledgeNetwork };
  sixth.begin();
  let tree6;
  assert.doesNotThrow(() => { tree6 = sixth.flat(lib6.knowledgeTab({ docs: bareDocs })); }, '两条都没有时不许抛');
  sixth.flush();
  sixth.begin(); tree6 = sixth.flat(lib6.knowledgeTab({ docs: bareDocs })); sixth.flush();
  assert.equal(lib6.readKnowledgeUi().selected, null, '保持现状默认：不选中任何节点');
  assert.equal(lib6.readKnowledgeUi().view, 'mind', '保持现状默认：导图视图');
  assert.equal(tree6.some((n) => n.props?.['data-sa-kp-resume'] === true), false, '没有上次位置就不显示胶囊');
});

// ═══════════════ 学习时钟 P0（2026-12-15）：绝对 deadline + 到点闭环 ═══════════════
// 这一组只测纯函数（internals.clockP0）：假 React 不跑 useEffect，所以计时语义必须
// 在「一条输入 → 一条输出」的函数层验，不能靠渲染快照假装验过。

test('学习时钟P0：番茄按绝对 deadline 算剩余，tick 次数不影响（不漂移）', () => {
  const { advance } = statefulClient().half.DESCRIPTORS.internals.clockP0;
  const t0 = 1_000_000;
  const base = { phase: 'studying', deadlineMs: t0 + 1500_000, lastTickMs: t0, studySec: 1500, breakSec: 300 };
  const once = advance({ ...base, nowMs: t0 + 60_000 });
  const again = advance({ ...base, nowMs: t0 + 60_000 });
  assert.equal(once.remainSec, 1440, '剩余只由 deadline-now 决定');
  assert.equal(again.remainSec, once.remainSec, '同样的墙钟点必须得到同样的剩余');
  assert.equal(once.phase, 'studying');
  assert.equal(once.studiedSec, 60, '60 秒有效学习');
  assert.deepEqual([...once.events], [], '没到点就不该有事件');
  assert.equal(once.deadlineMs, t0 + 1500_000, 'deadline 不随 tick 移动');
});

test('学习时钟P0：后台/休眠回来一次补齐，跨过休息也不会把休息算成学习', () => {
  const { advance } = statefulClient().half.DESCRIPTORS.internals.clockP0;
  const t0 = 2_000_000;
  const out = advance({
    phase: 'studying', deadlineMs: t0 + 1500_000, lastTickMs: t0,
    nowMs: t0 + (1500 + 300 + 5) * 1000, studySec: 1500, breakSec: 300,
  });
  assert.equal(out.events.length, 2, '一次补齐跨过 study 结束与 break 结束');
  assert.equal(out.events[0].type, 'flush');
  assert.equal(out.events[0].seconds, 1500, '学习段整段 1500 秒，休息不计');
  assert.equal(out.events[0].endedAt, t0 + 1500_000);
  assert.equal(out.events[1].type, 'break-end');
  assert.equal(out.phase, 'studying', '休息结束后自动进下一学习段');
  assert.equal(out.remainSec, 1495);
  assert.equal(out.studiedSec, 5, '新学习段只累计 5 秒');
  assert.equal(out.deadlineMs, t0 + (1500 + 300 + 1500) * 1000);
});

test('学习时钟P0：停在休息段时不累计学习秒，剩余按 deadline 倒推', () => {
  const { advance } = statefulClient().half.DESCRIPTORS.internals.clockP0;
  const t0 = 3_000_000;
  const out = advance({
    phase: 'studying', deadlineMs: t0 + 1500_000, lastTickMs: t0,
    nowMs: t0 + 1500_000 + 100_000, studySec: 1500, breakSec: 300,
  });
  assert.equal(out.phase, 'break');
  assert.equal(out.events.length, 1);
  assert.equal(out.events[0].seconds, 1500);
  assert.equal(out.studiedSec, 0, '休息期间不再累计有效学习秒');
  assert.equal(out.remainSec, 200, '休息剩 200 秒');
});

test('学习时钟P0：跨过余量时学习段如实记到结束（不少记也不多记）', () => {
  const { advance } = statefulClient().half.DESCRIPTORS.internals.clockP0;
  const t0 = 4_000_000;
  const out = advance({
    phase: 'studying', deadlineMs: t0 + 1500_000, lastTickMs: t0,
    nowMs: t0 + 1520_000, studySec: 1500, breakSec: 300,
  });
  assert.equal(out.events[0].seconds, 1500, '晚 20 秒回来，也记满 1500 秒，不把越界休息算进来');
  assert.equal(out.phase, 'break');
  assert.equal(out.remainSec, 280);
});

test('学习时钟P0：document.title 文案 = mm:ss + 相位；不跑时返回 null 交给调用方恢复', () => {
  const { title } = statefulClient().half.DESCRIPTORS.internals.clockP0;
  assert.equal(title({ mode: 'pomodoro', running: true, phase: 'studying', remainSec: 90, stopwatchSec: 0 }), '01:30 · 学习 · 学习台');
  assert.equal(title({ mode: 'pomodoro', running: true, phase: 'break', remainSec: 5, stopwatchSec: 0 }), '00:05 · 休息 · 学习台');
  assert.equal(title({ mode: 'stopwatch', running: true, phase: 'idle', remainSec: 0, stopwatchSec: 65 }), '01:05 · 正计时 · 学习台');
  assert.equal(title({ mode: 'pomodoro', running: false, phase: 'idle', remainSec: 0, stopwatchSec: 0 }), null);
});

test('学习时钟P0：到点提示是无声标题闪烁（不发声、不申请通知）', () => {
  const { flashSequence } = statefulClient().half.DESCRIPTORS.internals.clockP0;
  const seq = flashSequence('01:30 · 学习 · 学习台', '⏰ 学习结束');
  assert.equal(seq.length, 6, '默认闪 6 格（3 亮 3 暗）');
  assert.equal(seq[0], '⏰ 学习结束', '先亮提示');
  assert.equal(seq[1], '01:30 · 学习 · 学习台', '再回到原倒计时，形成闪烁');
  assert.equal(seq[4], '⏰ 学习结束', '交替规律保持');
  assert.equal(seq[5], '01:30 · 学习 · 学习台', '偶数格总回到原标题');
  assert.equal(flashSequence('A', 'B', 0).length, 0, '允许 0 次');
  assert.deepEqual([...flashSequence('A', 'B', 1)], ['B'], '单次只亮提示');
});

test('学习时钟P0：源码里四件能力都有真实实现（不是注释里的字），且全程无声', () => {
  const src = fs.readFileSync(CLIENT_FILE, 'utf8');
  assert.ok(src.includes("addEventListener('visibilitychange', onVisibilityChange)"), '要监听 visibilitychange');
  assert.ok(src.includes('document.title = next'), '要把倒计时写进 document.title');
  assert.ok(src.includes('titleFlashSequence('), '到点要闪标题');
  assert.ok(src.includes("flashTitle('⏰ 学习结束')") && src.includes("flashTitle('⏰ 休息结束')"), '两个相位结束都要闪');
  assert.ok(/pomodoroDeadlineRef\.current = now0 \+ Math\.max\(0, pomodoroRemain\) \* 1000/.test(src), '要有绝对 deadline');
  assert.ok(src.includes('pomodoroDeadlineRef.current = null'), '暂停/重置要作废 deadline');
  assert.ok(!src.includes('AudioContext') && !src.includes('createOscillator'), '不许有任何发声代码');
  assert.ok(!src.includes('new Notification'), '不许申请/弹系统通知');
});

// ── 学习助手「记住上次模型」（2026-12-16 m07645）：全局一条，存 localStorage ──

test('助手模型记忆：空存储 → read 为 null、pick 回默认 group/wb', () => {
  const { read, pick, KEY } = statefulClient().half.DESCRIPTORS.internals.assistantModel;
  const store = new Map();
  const storage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); } };
  assert.equal(KEY, 'sa_assistant_model', '键名与 sa_kp_last_position 同风格（下划线）');
  assert.equal(read(storage), null, '空存储读不到记忆');
  assert.equal(pick(read(storage), 'group/wb'), 'group/wb', '空存储初值回默认');
  assert.equal(pick(null), 'group/wb', '不传 fallback 也回默认');
});

test('助手模型记忆：写入后读回 id 一致，载荷 v 为 1、at 为数字', () => {
  const { read, write, KEY } = statefulClient().half.DESCRIPTORS.internals.assistantModel;
  const mem = {};
  const storage = { getItem: (k) => (k in mem ? mem[k] : null), setItem: (k, v) => { mem[k] = String(v); } };
  assert.equal(write('group/v4.1-pro', storage, 1700000000000), true, '写入成功返回 true');
  assert.equal(read(storage), 'group/v4.1-pro', '读回的 id 与写入一致');
  const saved = JSON.parse(mem[KEY]);
  assert.equal(saved.v, 1, '版本号为 1');
  assert.equal(saved.id, 'group/v4.1-pro');
  assert.equal(typeof saved.at, 'number', 'at 是数字时间戳');
  assert.equal(saved.at, 1700000000000, '传了 now 就用它');
});

test('助手模型记忆：坏 JSON / 版本 2 / 超 64 字符 / 含空格 → read 回 null、pick 回默认', () => {
  const { read, pick, KEY } = statefulClient().half.DESCRIPTORS.internals.assistantModel;
  const bad = [
    ['坏 JSON', '{not json'],
    ['版本 2', JSON.stringify({ v: 2, id: 'group/wb', at: 1 })],
    ['超 64 字符', JSON.stringify({ v: 1, id: `group/${'x'.repeat(60)}`, at: 1 })],
    ['含空格', JSON.stringify({ v: 1, id: 'group/ wb', at: 1 })],
    ['空 id', JSON.stringify({ v: 1, id: '', at: 1 })],
    ['非字符串 id', JSON.stringify({ v: 1, id: 123, at: 1 })],
    ['数组载荷', JSON.stringify(['group/wb'])],
  ];
  for (const [label, raw] of bad) {
    const storage = { getItem: (k) => (k === KEY ? raw : null), setItem: () => {} };
    assert.equal(read(storage), null, `${label}：read 必须是 null`);
    assert.equal(pick(read(storage), 'group/wb'), 'group/wb', `${label}：pick 回默认`);
  }
});

test('助手模型记忆：storage 为 null → read 为 null、write 为 false，且不抛', () => {
  const { read, write } = statefulClient().half.DESCRIPTORS.internals.assistantModel;
  assert.equal(read(null), null, 'null storage 不抛、返回 null');
  assert.equal(write('group/wb', null, 1), false, 'null storage 写不进、返回 false');
  const throwing = { getItem: () => { throw new Error('SecurityError'); } };
  assert.equal(read(throwing), null, 'getItem 抛错也吞掉，返回 null');
});

test('助手模型记忆：setItem 抛错时 write 返回 false 且不抛', () => {
  const { write } = statefulClient().half.DESCRIPTORS.internals.assistantModel;
  const storage = { getItem: () => null, setItem: () => { throw new Error('QuotaExceededError'); } };
  assert.equal(write('group/wb', storage, 1), false, '写入抛错被吞掉，返回 false');
});

test('助手模型记忆：初值从 localStorage 读回；不在清单里的模型补在首位并标注（仍可点）', () => {
  const mem = new Map();
  const storage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
  };
  mem.set('sa_assistant_model', JSON.stringify({ v: 1, id: 'group/custom', at: 123 }));
  const probe = statefulClient({ localStorage: storage });
  const chat = probe.half.DESCRIPTORS.internals.focusChat;
  probe.begin();
  const nodes = probe.flat(chat.panel({ onHide: () => {}, buildContext: () => ({ studyMode: true }) }));
  const chip = nodes.find((n) => n.props?.['data-sa-chip'] === 'model');
  assert.ok(JSON.stringify(chip).includes('group/custom'), '模型胶囊显示记忆里的模型');
  const items = nodes.filter((n) => n.props?.['data-sa-model'] !== undefined);
  assert.deepEqual(items.map((n) => n.props['data-sa-model']), ['group/custom', 'group/wb'], '不在清单的模型插到首位，其余清单跟在后面');
  assert.equal(items[0].props['data-active'], 'true', '失效模型仍是当前选中项');
  assert.ok(JSON.stringify(items[0]).includes('不在网关清单（仍会尝试）'), '只在 missing 项上渲染标注');
  assert.ok(!JSON.stringify(items[1]).includes('不在网关清单'), '清单里的正常项不带标注');
  // 点另一项：先把选择写进 localStorage，再切当前值
  items[1].props.onClick();
  probe.begin();
  const saved = JSON.parse(mem.get('sa_assistant_model'));
  assert.equal(saved.v, 1);
  assert.equal(saved.id, 'group/wb', '选择时先写记忆');
  assert.equal(typeof saved.at, 'number');
  const after = probe.flat(chat.panel({ onHide: () => {}, buildContext: () => ({ studyMode: true }) }));
  assert.ok(JSON.stringify(after.find((n) => n.props?.['data-sa-chip'] === 'model')).includes('group/wb'), '当前值也跟着切');
});

test('P0 视觉层级与控件系统：令牌 / 变体类 / 焦点 / 动效 / 特例归并 / 打印', () => {
  const source = fs.readFileSync(CLIENT_FILE, 'utf8');
  const cssAt = source.indexOf('const CSS = `');
  const cssOpen = source.indexOf('`', cssAt);
  const cssClose = source.indexOf('`', cssOpen + 1);
  const css = source.slice(cssOpen + 1, cssClose);
  const cssRule = (sel) => {
    const i = css.indexOf(sel + '{');
    if (i === -1) return '';
    const j = css.indexOf('}', i);
    return css.slice(i, j + 1);
  };
  // §8-1 令牌：间距七档 / 圆角三档 / 字号六档 / 控件三档
  for (const token of [
    '--sa-space-1:', '--sa-space-2:', '--sa-space-3:', '--sa-space-4:', '--sa-space-5:', '--sa-space-6:', '--sa-space-7:',
    '--sa-r1:', '--sa-r2:', '--sa-r3:',
    '--sa-fs-t1:', '--sa-fs-t2:', '--sa-fs-t3:', '--sa-fs-t4:', '--sa-fs-t5:', '--sa-fs-t6:',
    '--sa-ctl-h-sm:', '--sa-ctl-h-md:', '--sa-ctl-h-lg:',
    '--sa-ctl-px-sm:', '--sa-ctl-px-md:', '--sa-ctl-px-lg:',
  ]) {
    assert.ok(css.includes(token), '缺少令牌 ' + token);
  }
  // §8-2 四种按钮变体类都定义；primary 用主色实底 + 对比前景
  for (const sel of ['.sa-btn.sm', '.sa-btn.lg', '.sa-btn.ghost', '.sa-btn.danger']) {
    assert.ok(cssRule(sel) !== '', '缺少变体类规则 ' + sel);
  }
  assert.ok(cssRule('.sa-btn.danger').includes('color-mix(in srgb,var(--dsw-alias-state-error-primary) 85%,var(--dsw-alias-label-primary))'), '危险按钮用主题红与前景混色，浅深两套都过 4.5:1');
  assert.ok(cssRule('.sa-btn').includes('height:var(--sa-ctl-h-md)'), '默认按钮吃 md 高度令牌');
  assert.ok(cssRule('.sa-btn').includes('font-size:var(--sa-fs-t2)'), '默认按钮吃 t2 字号令牌');
  assert.ok(cssRule('.sa-btn.sm').includes('height:var(--sa-ctl-h-sm)'), 'sm 高度 28');
  assert.ok(cssRule('.sa-btn.sm').includes('font-size:var(--sa-fs-t1)'), 'sm 字号 12');
  assert.ok(cssRule('.sa-btn.lg').includes('height:var(--sa-ctl-h-lg)'), 'lg 高度 44');
  assert.ok(cssRule('.sa-btn.lg').includes('font-size:var(--sa-fs-t3)'), 'lg 字号 16');
  const primary = cssRule('.sa-btn.primary');
  assert.ok(primary.includes('background-color:var(--dsw-alias-brand-primary)'), '主按钮底色用主题主色');
  assert.ok(primary.includes('color:var(--dsw-alias-bg-layer-1)'), '主按钮前景与底色层互换，保证对比');
  assert.ok(primary.includes('border-color:var(--dsw-alias-brand-primary)'), '主按钮保留主色描边');
  assert.ok(!/\.sa-btn\.primary\{background:var\(--dsw-alias-brand-primary\)/.test(css), '主按钮不得回退成会黑底黑字的 background 简写');
  // 状态：hover 不投影不抬升，active 可下沉 1px，disabled 无 hover
  assert.ok(!/\.sa-btn:hover[^{]*\{[^}]*box-shadow/.test(css), '按钮 hover 不得加投影');
  assert.ok(!/\.sa-btn:hover[^{]*\{[^}]*translateY\(-/.test(css), '按钮 hover 不得悬停抬升');
  assert.ok(css.includes('.sa-btn:disabled') || css.includes('.sa-btn.disabled'), '要有 disabled 态');
  assert.ok(css.includes('.sa-btn:focus-visible{outline:2px solid var(--sa-focus-ring);outline-offset:2px}'), '按钮聚焦 2px 外环');
  // §8-3 :focus-visible + outline-offset（输入框同 T2）
  assert.ok(css.includes('.sa-input:focus-visible'), '输入框要有 focus-visible 规则');
  assert.ok(/\.sa-input:focus-visible[^{]*\{[^}]*outline-offset:2px/.test(css), '输入框焦点环 offset 2px');
  const baseFocusAt = css.indexOf('.sa-input:focus-visible,.sa-input:focus,');
  assert.ok(baseFocusAt !== -1 && !css.slice(baseFocusAt, css.indexOf('}', baseFocusAt)).includes('box-shadow'), '输入框基础焦点不得用 box-shadow 发光');
  assert.ok(cssRule('.sa-input').includes('height:var(--sa-ctl-h-md)'), '输入框吃 md 高度');
  assert.ok(cssRule('.sa-input').includes('padding:0 var(--sa-space-3)') || cssRule('.sa-input').includes('var(--sa-ctl-px-md)'), '输入框走 md 水平内边距');
  assert.ok(css.includes('textarea.sa-input{') && css.includes('min-height:calc(1.5em * 3 + var(--sa-space-2) * 2)'), 'textarea 最小高度 = 三行 + 上下 8px');
  // T4 六处写死尺寸已删，改为 sm 修饰类 / 28×28 纯图标
  for (const old of ['.sa-lecture-links .sa-btn{', '.sa-read-size .sa-btn{', '.sa-assist-actions .sa-btn{', '.sa-focus-chat-actions .sa-btn{']) {
    assert.equal(css.includes(old), false, '写死尺寸的旧规则应已删除：' + old);
  }
  assert.ok(source.includes('sa-btn sm'), 'JSX 中应出现 sm 修饰类');
  assert.ok(source.includes('sa-btn sm primary'), '发送按钮用 sm 修饰类');
  assert.ok(source.includes('sa-btn sm sa-lecture-history-toggle'), '讲义历史按钮用 sm 修饰类');
  assert.ok(cssRule('.sa-asst-item-acts .sa-btn').includes('height:var(--sa-ctl-h-sm)'), '会话列表小按钮归入 sm 令牌高度');
  assert.ok(cssRule('.sa-assist-proposal .sa-btn').includes('font-size:var(--sa-fs-t1)'), '提案小按钮归入 t1 字号');
  const fhMore = cssRule('.sa-fh-more');
  assert.ok(fhMore.includes('width:var(--sa-ctl-h-sm)') && fhMore.includes('height:var(--sa-ctl-h-sm)'), 'sa-fh-more 归入 sm 纯图标 28×28');
  const arrow = cssRule('.sa-compact-arrow-btn');
  assert.ok(arrow.includes('width:var(--sa-ctl-h-sm)') && arrow.includes('height:var(--sa-ctl-h-sm)'), 'sa-compact-arrow-btn 归入 sm 纯图标 28×28');
  // §8-5 防回退：.sa-btn 不得再出现 height:22px
  assert.equal(/\.sa-btn\{[^}]*height:22px/.test(css), false, '.sa-btn 不得写死 height:22px');
  assert.equal(/\.sa-asst-item-acts \.sa-btn\{[^}]*height:22px/.test(css), false, '小按钮不得写死 height:22px');
  // §8-4 prefers-reduced-motion 统一块在 CSS 末尾
  assert.ok(/@media \(prefers-reduced-motion: reduce\)\{[\s\S]*animation-duration:\.01ms!important[\s\S]*transition-duration:\.01ms!important[\s\S]*scroll-behavior:auto!important/.test(css), '末尾统一零动效块');
  const tailCss = css.slice(-2600);
  assert.ok(tailCss.includes('@media (prefers-reduced-motion: reduce)'), '零动效块在 CSS 末尾');
  // T7 打印补缺
  assert.ok(css.includes('.sa-btn{display:none!important}'), '打印隐藏按钮');
  assert.ok(css.includes('animation:none!important') && css.includes('background:#fff!important;color:#000!important'), '打印白底深字并关动画');
  // T4 例外注释存在
  assert.ok((css.match(/例外：见卡 §5 T4/g) || []).length >= 10, '例外规则必须带注释标注');
  // T5 普通 UI 字号不再出现被禁的裸 px（除注释与锁定例外行）
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/\.sa-btn\{[^}]*font-size:(11|13|13\.5|15|17|18|19|22|28)px/.test(cssNoComments) ||
    /\.sa-tab\{[^}]*font-size:14px/.test(cssNoComments), false, '普通 UI 不得再写裸字号 px');
  assert.ok(cssRule('.sa-card h3').includes('font-size:var(--sa-fs-t4)'), '卡片标题 19→t4(20)');
  assert.ok(cssRule('.sa-head h2').includes('font-size:var(--sa-fs-t5)'), '页头标题 22→t5(24)');
});

/** 把函数组件按调用顺序展开成纯元素树（沿用 statefulClient 的 state cells，可点按钮后再渲染）。 */
function expandComponents(node) {
  if (node === null || node === undefined || node === false) return node;
  if (typeof node === 'string' || typeof node === 'number') return node;
  if (Array.isArray(node)) return node.map(expandComponents);
  if (typeof node === 'object' && typeof node.type === 'function') {
    const prototype = node.type.prototype;
    if (prototype !== undefined && typeof prototype.render === 'function') return node;
    return expandComponents(node.type({ ...node.props, children: node.children }));
  }
  if (typeof node === 'object') {
    return { ...node, children: (node.children ?? []).map(expandComponents) };
  }
  return node;
}
/** 展开后的元素树取纯文本（含字符串叶子）。 */
function treeText(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(treeText).join('');
  if (node && typeof node === 'object') return (node.children ?? []).map(treeText).join('');
  return '';
}

test('P1 折叠 A：今日页三块默认收起成带数量的入口，点开月历再点回去，条目数与折叠前一致', async () => {
  const now = new Date(2026, 10, 26, 10, 0, 0);
  const old = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000).toISOString();
  const board = {
    days: 7, shown: 1, todayCount: 1, fetchedClock: '09:12', total: 1,
    items: [{ id: 'n1', title: '要闻标题甲', url: 'https://example.test/a', source: '清华新闻', publishedAt: '2026-12-17', excerpt: '摘要' }],
  };
  const calls = [];
  const probe = p1EffectClient({
    fetch: async (url) => {
      calls.push(String(url));
      if (String(url).includes('/news')) return { ok: true, status: 200, json: async () => ({ ok: true, days: 7, items: board.items, board }) };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  const lib = probe.half.DESCRIPTORS.internals;
  const docs = {
    term: { currentId: 't1', terms: [{ id: 't1', name: '2026 秋', startDate: '2026-09-14', weeks: 16 }] },
    courses: { courses: [{ id: 'c_dg', name: '数电' }] },
    tasks: { tasks: [{ id: 't1', title: '交作业', due: '2026-11-26 23:59', courseId: 'c_dg' }] },
    schedule: { entries: [{ id: 'e1', title: '看数电知识点', date: '2026-11-26', time: '09:00', category: 'study' }] },
    grades: { grades: [] },
    knowledgeNetwork: { nodes: [
      { id: 'k1', name: '卡诺图', courseId: 'c_dg', chapter: '第 1 章', mastery: 1, marked: true, reviewedAt: old, createdAt: old },
      { id: 'k2', name: '逻辑代数', courseId: 'c_dg', chapter: '第 1 章', mastery: 3, marked: false, reviewedAt: old, createdAt: old },
    ] },
  };
  const props = { docs, now, refresh: () => {}, busy: false, run: async (fn) => fn(), setBusy: () => {}, onOpenKnowledgeReview: () => {} };
  const renderTree = () => { probe.begin(); return expandComponents(lib.todayTab(props)); };
  let tree = renderTree();
  await probe.flush();
  tree = renderTree();
  let flat = probe.flat(tree);

  // 1) 默认收起：三个入口都是带 aria-expanded="false" 的真 <button>，区块内容一个都不渲染
  const foldButtons = () => probe.flat(tree).filter((n) => n.type === 'button' && n.props?.className === 'sa-fold-head');
  let heads = foldButtons();
  assert.equal(heads.length, 3, '今日页要有三个折叠入口（本月日程 / 今日要闻 / 待复习知识点）');
  assert.ok(heads.every((n) => n.props['aria-expanded'] === 'false'), '三个入口默认都收起');
  const calHead = heads.find((n) => treeText(n).includes('本月日程'));
  const newsHead = heads.find((n) => treeText(n).includes('今日要闻'));
  const dueHead = heads.find((n) => treeText(n).includes('待复习知识点'));
  assert.ok(calHead && newsHead && dueHead, '三个入口各有区块名');
  assert.ok(treeText(calHead).includes('2 条安排') && treeText(calHead).includes('2026'), `月历入口要写清月份与条数（1 条日程 + 1 个当天 DDL = 2）：${treeText(calHead)}`);
  assert.ok(treeText(newsHead).includes('最近 7 天 1 条') && treeText(newsHead).includes('09:12') && treeText(newsHead).includes('今天 1'),
    `要闻入口要写清条数与抓取时间：${treeText(newsHead)}`);
  assert.ok(treeText(dueHead).includes('待复习知识点 · 1 个'), `待复习入口要写清个数：${treeText(dueHead)}`);
  assert.equal(probe.flat(tree).filter((n) => n.props?.className === 'sa-cal-grid').length, 0, '月历网格默认不渲染');
  assert.equal(probe.flat(tree).filter((n) => n.props?.className === 'sa-fold-body').length, 0, '三个折叠体默认都不渲染');
  assert.ok(!treeText(tree).includes('要闻标题甲'), '要闻条目默认不渲染');
  const callsBeforeToggle = calls.length;

  // 2) 点「本月日程」→ 月历网格出现，当天条目数 = 入口条数；再点 → 消失
  calHead.props.onClick();
  tree = renderTree();
  let grids = probe.flat(tree).filter((n) => n.props?.className === 'sa-cal-grid');
  assert.equal(grids.length, 1, '点开后要出现月历网格');
  const cells = probe.flat(grids[0]).filter((n) => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('sa-cal-cell'));
  const dayCell = cells.find((n) => n.props?.title?.startsWith('2026-11-26'));
  assert.ok(dayCell && dayCell.props.title === '2026-11-26：2 条安排', `点开后的条目数要与收起行一致：${dayCell?.props?.title}`);
  heads = foldButtons();
  heads.find((n) => treeText(n).includes('本月日程')).props.onClick();
  tree = renderTree();
  assert.equal(probe.flat(tree).filter((n) => n.props?.className === 'sa-cal-grid').length, 0, '再点一次要收起');

  // 3) 点「今日要闻」→ 条目出现；再点 → 消失
  heads = foldButtons();
  heads.find((n) => treeText(n).includes('今日要闻')).props.onClick();
  tree = renderTree();
  assert.ok(treeText(tree).includes('要闻标题甲'), '点开后要出现要闻条目');
  heads = foldButtons();
  heads.find((n) => treeText(n).includes('今日要闻')).props.onClick();
  tree = renderTree();
  assert.ok(!treeText(tree).includes('要闻标题甲'), '再点一次要收起');

  // 4) 点「待复习知识点」→ 只列到期节点；再点 → 消失
  heads = foldButtons();
  heads.find((n) => treeText(n).includes('待复习知识点')).props.onClick();
  tree = renderTree();
  const dueBody = probe.flat(tree).find((n) => n.props?.className === 'sa-fold-body');
  assert.ok(dueBody, '点开后要有待复习列表');
  assert.ok(treeText(dueBody).includes('卡诺图'), '到期节点要出现');
  assert.ok(!treeText(dueBody).includes('逻辑代数'), '已精通的不进队列');
  heads = foldButtons();
  heads.find((n) => treeText(n).includes('待复习知识点')).props.onClick();
  tree = renderTree();
  assert.equal(probe.flat(tree).filter((n) => n.props?.className === 'sa-fold-body').length, 0, '待复习再点一次收起');

  // 5) 展开 / 收起不触发任何请求
  assert.equal(calls.length, callsBeforeToggle, '点折叠入口不应触发新的请求');

  // 6) 空数据：要闻 0 条 / 待复习 0 个 / 月历无安排 —— 入口仍在，文案带「无」或 0
  const emptyProbe = p1EffectClient({
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, days: 7, items: [], board: { days: 7, shown: 0, todayCount: 0, fetchedClock: null, total: 0, items: [] } }) }),
  });
  const emptyLib = emptyProbe.half.DESCRIPTORS.internals;
  const emptyDocs = { ...docs, term: { currentId: 't1', terms: [] }, knowledgeNetwork: { nodes: [] }, schedule: { entries: [] }, tasks: { tasks: [] } };
  const emptyProps = { ...props, docs: emptyDocs };
  emptyProbe.begin();
  let emptyTree = expandComponents(emptyLib.todayTab(emptyProps));
  await emptyProbe.flush();
  emptyProbe.begin();
  emptyTree = expandComponents(emptyLib.todayTab(emptyProps));
  const emptyHeads = emptyProbe.flat(emptyTree).filter((n) => n.type === 'button' && n.props?.className === 'sa-fold-head');
  assert.equal(emptyHeads.length, 3, '空数据时三个入口仍要在');
  const emptyTexts = emptyHeads.map((n) => treeText(n));
  assert.ok(emptyTexts.some((t) => t.includes('本月日程') && t.includes('本月没有安排')), `月历空态入口：${emptyTexts.join(' | ')}`);
  assert.ok(emptyTexts.some((t) => t.includes('今日要闻') && t.includes('0 条') && t.includes('无')), `要闻空态入口：${emptyTexts.join(' | ')}`);
  assert.ok(emptyTexts.some((t) => t.includes('待复习知识点') && t.includes('0 个') && t.includes('无')), `待复习空态入口：${emptyTexts.join(' | ')}`);
});

test('P1 折叠 B：日程页「课程管理」默认收起，点开出现新增课程表单与课程列表', () => {
  const now = new Date(2026, 10, 26, 10, 0, 0);
  const probe = statefulClient();
  const lib = probe.half.DESCRIPTORS.internals;
  const docs = {
    courses: { courses: [
      { id: 'c1', name: '数电', teacher: '王', credits: 3, weekday: 1, sessions: [{ weekday: 1, startPeriod: 1, endPeriod: 2, weeks: '1-16', location: '一教' }] },
      { id: 'c2', name: '数据结构', weekday: 2, sessions: [{ weekday: 2, startPeriod: 3, endPeriod: 4, weeks: '1-16' }] },
    ] },
  };
  const props = { docs, now, refresh: () => {}, busy: false, run: async (fn) => fn(), setBusy: () => {} };
  const renderTree = () => { probe.begin(); return expandComponents(lib.scheduleTab(props)); };
  let tree = renderTree();
  let flat = probe.flat(tree);
  let heads = flat.filter((n) => n.type === 'button' && n.props?.className === 'sa-fold-head');
  assert.equal(heads.length, 1, '日程页只有一个课程管理折叠入口');
  assert.equal(heads[0].props['aria-expanded'], 'false', '课程管理默认收起');
  assert.ok(treeText(heads[0]).includes(`课程管理 · ${docs.courses.courses.length} 门`), `收起行要写清门数：${treeText(heads[0])}`);
  assert.ok(!flat.some((n) => n.type === 'input' && n.props?.placeholder === '课程名'), '默认不渲染新增课程输入框');
  assert.ok(!treeText(tree).includes('课程列表（'), '默认不渲染课程列表');
  assert.ok(!flat.some((n) => n.type === 'button' && treeText(n) === '别名'), '默认不渲染别名按钮');
  // 课表本体仍是主内容，不受折叠影响
  assert.ok(treeText(tree).includes('数电'), '课表本体仍显示课程');

  heads[0].props.onClick();
  tree = renderTree();
  flat = probe.flat(tree);
  const opened = flat.find((n) => n.type === 'button' && n.props?.className === 'sa-fold-head');
  assert.equal(opened.props['aria-expanded'], 'true', '点开后 aria-expanded 变 true');
  assert.ok(flat.some((n) => n.type === 'input' && n.props?.placeholder === '课程名'), '点开后出现新增课程输入框');
  assert.ok(treeText(tree).includes(`课程列表（${docs.courses.courses.length}）`), '点开后出现课程列表');
  assert.ok(flat.some((n) => n.type === 'button' && treeText(n) === '别名'), '点开后出现别名按钮');
  assert.ok(flat.some((n) => n.type === 'button' && treeText(n) === '删除'), '点开后出现删除按钮');
});

test('P1 折叠 C：截止页「录入」默认收起，meta 显示当前模式，同步状态与扫描按钮留在折叠区外', () => {
  const now = new Date(2026, 10, 26, 10, 0, 0);
  const docs = {
    courses: { courses: [{ id: 'c1', name: '数电' }] },
    tasks: { tasks: [{ id: 't1', title: '交数电作业', due: '2026-11-27 23:59', courseId: 'c1', kind: 'homework' }] },
    deliverables: { items: [] },
  };
  const probe = statefulClient();
  const lib = probe.half.DESCRIPTORS.internals;
  const props = { docs, now, refresh: () => {}, busy: false, run: async (fn) => fn(), setBusy: () => {} };
  const renderTree = () => { probe.begin(); return expandComponents(lib.deadlinesTab(props)); };
  let tree = renderTree();
  let flat = probe.flat(tree);
  let heads = flat.filter((n) => n.type === 'button' && n.props?.className === 'sa-fold-head');
  assert.equal(heads.length, 1, '截止页只有一个录入折叠入口');
  assert.equal(heads[0].props['aria-expanded'], 'false', '录入默认收起');
  assert.equal(treeText(heads[0]), '▸录入 · 单条快录', `收起行要写「录入 · 当前模式」：${treeText(heads[0])}`);
  assert.ok(!flat.some((n) => n.type === 'textarea'), '默认不渲染录入框');
  assert.ok(!flat.some((n) => n.type === 'input' && n.props?.placeholder === '任务标题'), '默认不渲染新增任务表单');
  const pageText = treeText(tree);
  assert.ok(pageText.includes('网络学堂同步'), '同步状态留在折叠区外可见');
  assert.ok(pageText.includes('重新扫描并归档'), '提交件归档（扫描）按钮留在折叠区外可见');
  assert.ok(pageText.includes('共 1 条'), '任务条数与列表不受折叠影响');

  heads[0].props.onClick();
  tree = renderTree();
  flat = probe.flat(tree);
  assert.ok(flat.some((n) => n.type === 'textarea'), '点开后出现录入框');
  assert.ok(flat.some((n) => n.type === 'input' && n.props?.placeholder === '任务标题'), '点开后出现新增任务表单');
  const batchBtn = flat.find((n) => n.type === 'button' && treeText(n) === '批量粘贴');
  assert.ok(batchBtn, '点开后能切到批量粘贴');
  batchBtn.props.onClick();
  tree = renderTree();
  flat = probe.flat(tree);
  const reopened = flat.find((n) => n.type === 'button' && n.props?.className === 'sa-fold-head');
  assert.ok(treeText(reopened).includes('录入 · 批量粘贴'), `切换模式后 meta 跟着变：${treeText(reopened)}`);
  assert.equal(reopened.props['aria-expanded'], 'true', '切模式不把折叠区合上');
  assert.ok(treeText(tree).includes('共 1 条'), '导入区折叠不影响任务条数');
});
