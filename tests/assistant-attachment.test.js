/**
 * 粘贴发图（2026-12-11 卡，阶段二）—— 落盘与校验测试。
 *
 * 对着卡 ⑨ 逐条落：
 *   - 真 PNG（只看文件头）通过，`path` 相对 `学习台/`；
 *   - 伪造 mime（说 png 其实是别的）被拒；
 *   - 超过 8MB 被拒；
 *   - 第 5 张被拒；
 *   - assistant 带图被拒；
 *   - 越界路径被拒。
 *
 * 全部用内联 8×8 色块，**不用真截图**（卡 ⑪：测试图不许进仓库）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  ATTACHMENT_DIR_NAME,
  ATTACHMENT_MAX_BYTES,
  ASSISTANT_SESSION_DIR_NAME,
  imagePixelSize,
  normalizeAttachment,
  normalizeSessionMessage,
  sniffImageMime,
  writeSessionAttachment,
} from '../lib/assistant-session.js';
import { makeTempDir, removeTempDir } from './_tmpdir.js';

const T0 = '2026-12-11T10:00:00.000Z';

function crc32(buf) {
  let crc = 0xffffffff;
  for (let n = 0; n < buf.length; n += 1) {
    let c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
/** 造一张 size×size 的纯色 PNG（RGB），测试专用。 */
function makePng(size = 8, [r, g, b] = [255, 0, 0]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc(size * (1 + size * 3));
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (1 + size * 3);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x += 1) {
      const p = rowStart + 1 + x * 3;
      raw[p] = r; raw[p + 1] = g; raw[p + 2] = b;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('sniffImageMime / imagePixelSize：按文件头认 PNG 并读出 8×8', () => {
  const png = makePng(8);
  assert.equal(sniffImageMime(png), 'image/png');
  assert.deepEqual(imagePixelSize(png), { w: 8, h: 8 });
  assert.equal(sniffImageMime(Buffer.from('not an image at all')), '');
  assert.equal(imagePixelSize(Buffer.from('not an image at all')), null);
});

test('writeSessionAttachment：真 PNG 落盘，path 相对 学习台/、带 sha256/bytes/宽高', async () => {
  const dir = await makeTempDir('study-assistant-attach-');
  try {
    const png = makePng(8);
    const result = await writeSessionAttachment(dir, 'asst_test_0001', {
      name: '截图 一.png',
      mime: 'image/png',
      dataBase64: png.toString('base64'),
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    // 卡 ⑥：path 是相对 学习台/ 的路径（用 / 分隔），会话里只存这个
    assert.equal(result.path.startsWith(`${ASSISTANT_SESSION_DIR_NAME}/${ATTACHMENT_DIR_NAME}/asst_test_0001/`), true);
    assert.match(result.path, /\/01-[0-9a-f]{8}\.png$/);
    assert.equal(result.mime, 'image/png');
    assert.equal(result.bytes, png.length);
    assert.equal(result.w, 8);
    assert.equal(result.h, 8);
    assert.match(result.sha256, /^[0-9a-f]{64}$/);
    // 真在磁盘上，且与源字节一致
    const abs = path.join(dir, result.path);
    const onDisk = await fs.readFile(abs);
    assert.deepEqual(onDisk, png);
    // 文件里的名字去了路径分隔符，但保留中文
    assert.equal(result.name, '截图 一.png');
  } finally {
    await removeTempDir(dir);
  }
});

test('writeSessionAttachment：客户端谎报 mime —— 以文件头为准（说 png 的 JPEG 存成 jpg）', async () => {
  const dir = await makeTempDir('study-assistant-attach-');
  try {
    // 一个 JPEG 开头（FF D8 FF E0 …）但客户端说它是 png
    const jpegHead = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01]);
    const result = await writeSessionAttachment(dir, 'asst_fake', {
      mime: 'image/png',
      dataBase64: jpegHead.toString('base64'),
    });
    assert.equal(result.ok, true, '头是对的（JPEG），不该拒');
    assert.equal(result.mime, 'image/jpeg', 'mime 取真头，不信客户端');
    assert.match(result.path, /\.jpg$/);
  } finally {
    await removeTempDir(dir);
  }
});

test('writeSessionAttachment：真不是图（头对不上任何格式）被拒，且不落盘', async () => {
  const dir = await makeTempDir('study-assistant-attach-');
  try {
    const fake = Buffer.from('这不是图片，只是一段中文文本而已。', 'utf8');
    const result = await writeSessionAttachment(dir, 'asst_fake2', {
      mime: 'image/png',
      dataBase64: fake.toString('base64'),
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'bad-magic');
    const dirAbs = path.join(dir, ASSISTANT_SESSION_DIR_NAME, ATTACHMENT_DIR_NAME, 'asst_fake2');
    const listed = await fs.readdir(dirAbs).catch(() => null);
    assert.equal(listed, null, '被拒的图不该留下目录或文件');
  } finally {
    await removeTempDir(dir);
  }
});

test('writeSessionAttachment：超过 8MB 被拒（先判大小，不写盘）', async () => {
  const dir = await makeTempDir('study-assistant-attach-');
  try {
    const huge = Buffer.alloc(ATTACHMENT_MAX_BYTES + 1);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(huge, 0);
    const result = await writeSessionAttachment(dir, 'asst_big', {
      mime: 'image/png',
      dataBase64: huge.toString('base64'),
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'too-large');
    const dirAbs = path.join(dir, ASSISTANT_SESSION_DIR_NAME, ATTACHMENT_DIR_NAME, 'asst_big');
    const listed = await fs.readdir(dirAbs).catch(() => null);
    assert.equal(listed, null, '超限的图不许落盘');
  } finally {
    await removeTempDir(dir);
  }
});

test('normalizeSessionMessage：最多 4 张，第 5 张被拒', () => {
  const one = { path: `${ASSISTANT_SESSION_DIR_NAME}/${ATTACHMENT_DIR_NAME}/asst_x/01-abcdef01.png`, name: 'a.png', mime: 'image/png', bytes: 120 };
  const four = normalizeSessionMessage({ role: 'user', content: '看图', attachments: [one, one, one, one] }, T0);
  assert.equal(four.ok, true);
  assert.equal(four.value.attachments.length, 4);
  const five = normalizeSessionMessage({ role: 'user', content: '看图', attachments: [one, one, one, one, one] }, T0);
  assert.equal(five.ok, false);
  assert.equal(five.reason, 'too-many-attachments');
});

test('normalizeSessionMessage：assistant 带图被拒；有图时文字可以为空', () => {
  const one = { path: `${ASSISTANT_SESSION_DIR_NAME}/${ATTACHMENT_DIR_NAME}/asst_x/01-abcdef01.png`, name: 'a.png', mime: 'image/png', bytes: 120 };
  const asAssistant = normalizeSessionMessage({ role: 'assistant', content: '答', attachments: [one] }, T0);
  assert.equal(asAssistant.ok, false);
  assert.equal(asAssistant.reason, 'attachment-role');
  const emptyText = normalizeSessionMessage({ role: 'user', content: '', attachments: [one] }, T0);
  assert.equal(emptyText.ok, true, '有图时允许空文字');
  assert.equal(emptyText.value.content, '');
  const noAttachmentEmpty = normalizeSessionMessage({ role: 'user', content: '  ' }, T0);
  assert.equal(noAttachmentEmpty.reason, 'bad-content', '没图又没字仍然是坏消息');
});

test('normalizeAttachment：只认 学习台/助手会话/附件/ 下的相对路径，越界一律拒', () => {
  const ok = normalizeAttachment({
    path: `${ASSISTANT_SESSION_DIR_NAME}/${ATTACHMENT_DIR_NAME}/asst_x/01-abcdef01.png`,
    mime: 'image/png',
    bytes: 100,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.name, '01-abcdef01.png', '没给 name 就拿文件名兜底');

  for (const bad of [
    '../../../etc/passwd',
    '助手会话/附件/../../课程.json',
    '/abs/助手会话/附件/x.png',
    '资料索引.json',
  ]) {
    const result = normalizeAttachment({ path: bad, mime: 'image/png', bytes: 100 });
    assert.equal(result.ok, false, `应当拒掉：${bad}`);
  }
  assert.equal(normalizeAttachment({ path: `${ASSISTANT_SESSION_DIR_NAME}/${ATTACHMENT_DIR_NAME}/x.png`, mime: 'image/gif', bytes: 10 }).ok, false);
  assert.equal(normalizeAttachment({ path: `${ASSISTANT_SESSION_DIR_NAME}/${ATTACHMENT_DIR_NAME}/x.png`, mime: 'image/png', bytes: 0 }).ok, false);
});
