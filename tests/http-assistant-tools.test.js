/**
 * `POST /assistant/reply` × 本地只读工具（v3，2026-12-22）的 HTTP 接线与通道测试。
 *
 * 覆盖：
 *   - 助手要工具 → api.js 用真实数据目录执行工具 → 把结果回给模型 → 返回最终回答；
 *   - 工具用到的学习台文档从 dataDir 读（磁盘真文件）、文件从 workspaceRoot 读；
 *   - 通道（callMagpie）：带 tools 才在请求体里发 tools，返回 tool_calls 能解析出来；
 *   - 无 tools 的老调用请求体逐字不变、返回体不带 toolCalls；
 *   - 工具轮之后模型仍给纯文本 → 200 正常返回；
 *   - 通道抛错 → 502 assistant-unavailable，不炸；
 *   - 全程不真打网络（assistantChat 桩或 assistantFetch 桩）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { promises as fs } from 'node:fs';

import { createStore } from '../lib/store.js';
import { createApiHandler, callMagpie, API_PREFIX, REQUEST_HEADER } from '../lib/api.js';
import { ASSISTANT_TOOL_DEFS } from '../lib/assistant-tools.js';
import { defaultDoc } from '../lib/core.js';
import { makeTempDir, removeTempDir } from './_tmpdir.js';

const NODE_ID = 'k_http_0001';

/** 建临时工作区：`<root>/学习台` 是数据目录，`<root>` 是 workspaceRoot。 */
async function startServer(options = {}) {
  const root = await makeTempDir('study-assistant-tools-http-');
  const dir = path.join(root, '学习台');
  await fs.mkdir(dir, { recursive: true });

  // 预置一份合法知识点网络 + 一个可读文件（工具会真读它们）
  const network = defaultDoc('knowledgeNetwork');
  network.nodes.push({
    id: NODE_ID,
    name: '电偶极子',
    courseId: 'c_phy',
    chapter: '第12章 静电场',
    section: '12.3',
    aliases: ['电偶极矩'],
    mastery: 2,
    marked: true,
    note: '考试重点',
    evidence: [],
  });
  await fs.writeFile(path.join(dir, '知识点网络.json'), JSON.stringify(network, null, 2), 'utf8');
  const courses = defaultDoc('courses');
  courses.courses.push({ id: 'c_phy', name: '大学物理B(2)', aliases: ['物理', '大物'] });
  await fs.writeFile(path.join(dir, '课程.json'), JSON.stringify(courses, null, 2), 'utf8');

  await fs.mkdir(path.join(root, '物理', '笔记'), { recursive: true });
  await fs.writeFile(path.join(root, '物理', '笔记', '第一章.md'), '# 第一章\n电偶极子由两个等量异号电荷组成。\n', 'utf8');

  const store = createStore(dir);
  await store.init();
  const warns = [];
  const handler = createApiHandler({
    store,
    dataDir: dir,
    workspaceRoot: root,
    backupKeep: 3,
    logger: {
      error() {},
      info() {},
      warn(...args) { warns.push(args.map((item) => String(item)).join(' ')); },
    },
    ...options,
  });
  const server = http.createServer((req, res) => {
    handler(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    root,
    dir,
    baseUrl: `http://127.0.0.1:${port}${API_PREFIX}`,
    warns,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await removeTempDir(root);
    },
  };
}

function jsonRequest(url, body, options = {}) {
  const headers = { 'Content-Type': 'application/json', [REQUEST_HEADER]: '1' };
  if (options.extraHeaders) Object.assign(headers, options.extraHeaders);
  return fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

test('HTTP /assistant/reply：模型要 search_study_data → 读到磁盘知识点 → 最终回答', async () => {
  const inputs = [];
  const server = await startServer({
    assistantChat: async (input) => {
      inputs.push(input);
      if (inputs.length === 1) {
        return {
          content: '',
          toolCalls: [{
            id: 'call_s_1',
            type: 'function',
            function: { name: 'search_study_data', arguments: JSON.stringify({ query: '电偶极子', kind: 'knowledge' }) },
          }],
        };
      }
      return { content: '电偶极子：考试重点，掌握度 2/4。' };
    },
  });
  try {
    const response = await jsonRequest(`${server.baseUrl}/assistant/reply`, {
      messages: [{ role: 'user', content: '电偶极子掌握得怎么样？' }],
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.reply, '电偶极子：考试重点，掌握度 2/4。');
    assert.equal(inputs.length, 2);
    assert.equal(inputs[0].tools.length, ASSISTANT_TOOL_DEFS.length);
    const toolMsg = inputs[1].messages.find((item) => item.role === 'tool');
    assert.equal(toolMsg.tool_call_id, 'call_s_1');
    assert.match(toolMsg.content, /k_http_0001/);
    assert.match(toolMsg.content, /电偶极子/);
    assert.match(toolMsg.content, /★重点/);
    // 工具轮的 assistant 消息带 tool_calls；content 为空时给 null
    const assistantMsg = inputs[1].messages.find((item) => item.role === 'assistant');
    assert.equal(assistantMsg.content, null);
    assert.equal(assistantMsg.tool_calls[0].id, 'call_s_1');
  } finally {
    await server.close();
  }
});

test('HTTP /assistant/reply：模型要 read_file → 从 workspaceRoot 真读文件 → 回答', async () => {
  const inputs = [];
  const server = await startServer({
    assistantChat: async (input) => {
      inputs.push(input);
      if (inputs.length === 1) {
        return {
          content: '',
          toolCalls: [{
            id: 'call_f_1',
            type: 'function',
            function: { name: 'read_file', arguments: JSON.stringify({ path: '物理/笔记/第一章.md' }) },
          }],
        };
      }
      return { content: '第一章讲的是电偶极子。' };
    },
  });
  try {
    const response = await jsonRequest(`${server.baseUrl}/assistant/reply`, {
      messages: [{ role: 'user', content: '第一章写了什么？' }],
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).reply, '第一章讲的是电偶极子。');
    const toolMsg = inputs[1].messages.find((item) => item.role === 'tool');
    assert.match(toolMsg.content, /电偶极子由两个等量异号电荷组成/);
  } finally {
    await server.close();
  }
});

test('HTTP /assistant/reply：模型不调工具 → 200 直答；通道抛错 → 502 assistant-unavailable', async () => {
  const server = await startServer({
    assistantChat: async () => ({ content: '直接回答' }),
  });
  try {
    const response = await jsonRequest(`${server.baseUrl}/assistant/reply`, {
      messages: [{ role: 'user', content: '你好' }],
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).reply, '直接回答');
  } finally {
    await server.close();
  }

  const broken = await startServer({
    assistantChat: async () => { throw new Error('network down'); },
  });
  try {
    const response = await jsonRequest(`${broken.baseUrl}/assistant/reply`, {
      messages: [{ role: 'user', content: '你好' }],
    });
    assert.equal(response.status, 502);
    const body = await response.json();
    assert.equal(body.error, 'assistant-unavailable');
    assert.equal(String(body.detail).includes('network down'), false, '不泄露底层错误原文');
  } finally {
    await broken.close();
  }
});

test('HTTP /assistant/reply：工具失败（文件不存在）→ 失败文本回给模型，仍 200 回答', async () => {
  const inputs = [];
  const server = await startServer({
    assistantChat: async (input) => {
      inputs.push(input);
      if (inputs.length === 1) {
        return {
          content: '',
          toolCalls: [{
            id: 'call_bad',
            type: 'function',
            function: { name: 'read_file', arguments: JSON.stringify({ path: '物理/没有这个.md' }) },
          }],
        };
      }
      return { content: '那份文件没找到。' };
    },
  });
  try {
    const response = await jsonRequest(`${server.baseUrl}/assistant/reply`, {
      messages: [{ role: 'user', content: '读一下不存在的文件' }],
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).reply, '那份文件没找到。');
    const toolMsg = inputs[1].messages.find((item) => item.role === 'tool');
    assert.match(toolMsg.content, /工具调用失败/);
    assert.match(toolMsg.content, /文件不存在/);
  } finally {
    await server.close();
  }
});

test('callMagpie：给了 tools 才进请求体；返回 tool_calls 能解析；没给时请求体与返回体保持旧样', async () => {
  const sent = [];
  const makeFetch = (payload) => async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return {
      status: 200,
      ok: true,
      json: async () => payload,
    };
  };

  const withTools = await callMagpie({
    key: 'sk-test',
    messages: [{ role: 'user', content: 'hi' }],
    tools: ASSISTANT_TOOL_DEFS,
    fetchImpl: makeFetch({
      choices: [{
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'search_study_data', arguments: '{"query":"电"}' } }],
        },
      }],
    }),
  });
  assert.equal(withTools.ok, true);
  assert.equal(withTools.finishReason, 'tool_calls');
  assert.equal(withTools.toolCalls.length, 1);
  assert.equal(withTools.toolCalls[0].id, 'c1');
  assert.equal(withTools.toolCalls[0].function.name, 'search_study_data');
  assert.equal(withTools.toolCalls[0].function.arguments, '{"query":"电"}');
  assert.equal(sent[0].body.tools.length, ASSISTANT_TOOL_DEFS.length);

  const noTools = await callMagpie({
    key: 'sk-test',
    messages: [{ role: 'user', content: 'hi' }],
    fetchImpl: makeFetch({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '你好' } }] }),
  });
  assert.equal(noTools.ok, true);
  assert.equal(noTools.content, '你好');
  assert.equal('tools' in sent[1].body, false, '老调用方请求体不该多出 tools');
  assert.equal('toolCalls' in noTools, false, '普通回答不带 toolCalls 字段');
});
