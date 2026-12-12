'use strict';

const zlib = require('node:zlib');

// PNG 常量
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const COLOR_BIT_DEPTH_GRAY = 8;
const COLOR_TYPE_GRAY = 0;

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

class PngError extends Error {}

function makeChunk(type, data) {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/**
 * 解码 PNG，只接受非隔行的 8 位灰度图。
 * 返回 { width, height, data }，data 为 width*height 字节的像素值。
 */
function decodeGray8(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) {
    throw new PngError('不是 PNG 文件');
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let sawIdat = false;
  const idatParts = [];
  let ended = false;

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    if (length > buf.length - offset - 12) throw new PngError('PNG 数据块越界');
    const type = buf.toString('latin1', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    const expectedCrc = buf.readUInt32BE(offset + 8 + length);
    if (crc32(buf.subarray(offset + 4, offset + 8 + length)) !== expectedCrc) {
      throw new PngError(`PNG 数据块 ${type} 校验失败`);
    }
    offset += 12 + length;

    if (type === 'IHDR') {
      if (length !== 13) throw new PngError('IHDR 长度错误');
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (data[10] !== 0) throw new PngError('不支持的压缩方法');
      if (data[11] !== 0) throw new PngError('不支持的过滤方法');
      interlace = data[12];
    } else if (type === 'PLTE') {
      // 灰度图不需要调色板
    } else if (type === 'IDAT') {
      sawIdat = true;
      idatParts.push(data);
    } else if (type === 'IEND') {
      ended = true;
      break;
    } else if ((type.charCodeAt(0) & 0x20) === 0) {
      // 未知的关键块
      throw new PngError(`不支持的 PNG 关键块 ${type}`);
    }
  }

  if (!sawIdat || !ended) throw new PngError('PNG 数据不完整');
  if (bitDepth !== COLOR_BIT_DEPTH_GRAY || colorType !== COLOR_TYPE_GRAY) {
    throw new PngError('只接受 8 位灰度 PNG（每像素 1 字节、无调色板、无 alpha）');
  }
  if (interlace !== 0) throw new PngError('不支持隔行扫描 PNG');
  if (width <= 0 || height <= 0) throw new PngError('PNG 尺寸无效');
  if (width > 4096 || height > 4096) throw new PngError('PNG 尺寸过大');

  let raw;
  try {
    // 限制解压输出，避免恶意 IDAT 造成内存爆炸
    raw = zlib.inflateSync(Buffer.concat(idatParts), { maxOutputLength: (width + 1) * height + 1024 });
  } catch (err) {
    throw new PngError('PNG 像素数据解压失败');
  }
  const stride = width;
  if (raw.length < (stride + 1) * height) throw new PngError('PNG 像素数据不足');

  const out = Buffer.allocUnsafe(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const prev = dst - stride;
    switch (filter) {
      case 0:
        raw.copy(out, dst, src, src + stride);
        break;
      case 1:
        for (let x = 0; x < stride; x++) {
          const left = x >= 1 ? out[dst + x - 1] : 0;
          out[dst + x] = (raw[src + x] + left) & 0xff;
        }
        break;
      case 2:
        for (let x = 0; x < stride; x++) {
          const up = y > 0 ? out[prev + x] : 0;
          out[dst + x] = (raw[src + x] + up) & 0xff;
        }
        break;
      case 3:
        for (let x = 0; x < stride; x++) {
          const left = x >= 1 ? out[dst + x - 1] : 0;
          const up = y > 0 ? out[prev + x] : 0;
          out[dst + x] = (raw[src + x] + ((left + up) >> 1)) & 0xff;
        }
        break;
      case 4:
        for (let x = 0; x < stride; x++) {
          const a = x >= 1 ? out[dst + x - 1] : 0;
          const b = y > 0 ? out[prev + x] : 0;
          const c = x >= 1 && y > 0 ? out[prev + x - 1] : 0;
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          let pred;
          if (pa <= pb && pa <= pc) pred = a;
          else if (pb <= pc) pred = b;
          else pred = c;
          out[dst + x] = (raw[src + x] + pred) & 0xff;
        }
        break;
      default:
        throw new PngError(`不支持的 PNG 过滤类型 ${filter}`);
    }
  }
  return { width, height, data: out };
}

/**
 * 把 8 位灰度画布编码为 PNG：每行用 Sub 过滤，压缩率足够好。
 */
function encodeGray8(data, width, height) {
  const stride = width;
  const filtered = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const dst = y * (stride + 1);
    const src = y * stride;
    filtered[dst] = 1; // Sub
    filtered[dst + 1] = data[src];
    for (let x = 1; x < stride; x++) {
      filtered[dst + 1 + x] = (data[src + x] - data[src + x - 1]) & 0xff;
    }
  }
  const compressed = zlib.deflateSync(filtered, { level: 6 });
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = COLOR_BIT_DEPTH_GRAY;
  ihdr[9] = COLOR_TYPE_GRAY;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([SIGNATURE, makeChunk('IHDR', ihdr), makeChunk('IDAT', compressed), makeChunk('IEND', Buffer.alloc(0))]);
}

module.exports = { decodeGray8, encodeGray8, crc32, PngError, SIGNATURE };
