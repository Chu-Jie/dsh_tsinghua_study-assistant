/**
 * 粘贴发图（2026-12-11 卡，阶段二）—— 发给网关前的多模态组装测试。
 *
 * 对着卡 ⑨ 逐条落（全部用桩，不真打网关、不读真磁盘）：
 *   - 有图消息组装成数组（text + image_url data:…）；
 *   - 无图消息仍是字符串，逐字不变；
 *   - 历史超过 2 条带图消息时只保留最近 2 条，更早的写 `[图已省略]`；
 *   - 压缩摘要里出现 `[图:name]` 而不是 base64。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ATTACHMENT_HISTORY_IMAGE_MESSAGES,
  buildGatewayMessages,
  buildSummaryPrompt,
  describeAttachmentPlaceholder,
} from '../lib/assistant-session.js';

const ATT = {
  path: '助手会话/附件/asst_x/01-abcdef01.png',
  name: '第3步.png',
  mime: 'image/png',
  bytes: 4096,
};

/** 桩：读图 → 一个假 dataUrl（真链路是读盘 + base64，这里不需要真字节）。 */
const stubLoader = (attachment) => Promise.resolve({
  dataUrl: `data:${attachment.mime};base64,STUB-${attachment.name}`,
});

test('buildGatewayMessages：有图消息组装成 [text, image_url] 数组', async () => {
  const out = await buildGatewayMessages([
    { role: 'user', content: '看图，这一步为什么成立', attachments: [ATT] },
  ], { loadImage: stubLoader });
  assert.equal(out.length, 1);
  assert.equal(out[0].role, 'user');
  assert.equal(Array.isArray(out[0].content), true);
  assert.deepEqual(out[0].content[0], { type: 'text', text: '看图，这一步为什么成立' });
  assert.equal(out[0].content[1].type, 'image_url');
  assert.equal(out[0].content[1].image_url.url, 'data:image/png;base64,STUB-第3步.png');
});

test('buildGatewayMessages：无图消息仍是字符串（与加图前逐字一致）', async () => {
  const out = await buildGatewayMessages([
    { role: 'system', content: '【当前界面】页签=知识点' },
    { role: 'user', content: '这个公式怎么推的' },
    { role: 'assistant', content: '这样推' },
  ], { loadImage: stubLoader });
  assert.deepEqual(out, [
    { role: 'system', content: '【当前界面】页签=知识点' },
    { role: 'user', content: '这个公式怎么推的' },
    { role: 'assistant', content: '这样推' },
  ]);
});

test('buildGatewayMessages：历史超过 2 条带图消息只保留最近 2 条，更早的写 [图已省略]', async () => {
  assert.equal(ATTACHMENT_HISTORY_IMAGE_MESSAGES, 2);
  const out = await buildGatewayMessages([
    { role: 'user', content: '第一张图', attachments: [ATT] },
    { role: 'assistant', content: '答一' },
    { role: 'user', content: '第二张图', attachments: [{ ...ATT, name: 'b.png' }] },
    { role: 'assistant', content: '答二' },
    { role: 'user', content: '第三张图', attachments: [{ ...ATT, name: 'c.png' }] },
  ], { loadImage: stubLoader });
  assert.equal(out[0].content, '第一张图\n[图已省略]', '最早那条的图不再回传');
  assert.equal(Array.isArray(out[2].content), true, '倒数第二条带图消息仍回传图');
  assert.equal(Array.isArray(out[4].content), true, '最后一条带图消息回传图');
  assert.equal(out[2].content[1].image_url.url, 'data:image/png;base64,STUB-b.png');
});

test('buildGatewayMessages：读图失败只退回文字 + [图已省略]，不编造图', async () => {
  const out = await buildGatewayMessages([
    { role: 'user', content: '看图', attachments: [ATT] },
  ], { loadImage: () => Promise.resolve(null) });
  assert.equal(out[0].content, '看图\n[图已省略]');
});

test('buildGatewayMessages：文字为空时只给 image_url，不塞一条空 text', async () => {
  const out = await buildGatewayMessages([
    { role: 'user', content: '', attachments: [ATT] },
  ], { loadImage: stubLoader });
  assert.equal(out[0].content.length, 1);
  assert.equal(out[0].content[0].type, 'image_url');
});

test('buildSummaryPrompt：摘要里写 [图:name]，绝不出现 base64', () => {
  const prompt = buildSummaryPrompt('', [
    { role: 'user', content: '看图', attachments: [ATT, { ...ATT, name: '第二步.png' }] },
    { role: 'assistant', content: '我看到红色' },
  ]);
  assert.match(prompt, /用户：看图 \[图:第3步\.png、第二步\.png\]/);
  assert.equal(prompt.includes('base64'), false);
  assert.equal(prompt.includes('data:image'), false);
  assert.equal(describeAttachmentPlaceholder([]), '[图]');
});
