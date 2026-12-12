'use strict';

// 生成测试用的 1024x1024 8 位灰度 PNG 与对比用位图。
const fs = require('node:fs');
const { encodeGray8, decodeGray8 } = require('../src/png');

const W = 1024;
const H = 1024;

function blank(value = 0) {
  return Buffer.alloc(W * H, value);
}

/** 底噪：可重复的伪随机星空（低亮度背景 + 稀疏亮星），文件也便于压缩 */
function noise(seed) {
  const buf = Buffer.allocUnsafe(W * H);
  let s = seed >>> 0 || 1;
  for (let i = 0; i < buf.length; i++) {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    const star = (s & 0xff) < 3;
    buf[i] = star ? 120 + (s & 0x7f) : 12 + (s & 0x0f);
  }
  return buf;
}

/** 在底噪上画一条斜向亮线，模拟飞机航迹 */
function withStreak(seed, { row = 400, slope = 1, value = 250, width = 2 } = {}) {
  const buf = noise(seed);
  for (let x = 0; x < W; x++) {
    const y = row + Math.round(slope * x);
    for (let d = 0; d < width; d++) {
      const yy = y + d;
      if (yy >= 0 && yy < H) buf[yy * W + x] = value - d * 30;
    }
  }
  return buf;
}

function png(pixels) {
  return encodeGray8(pixels, W, H);
}

/** 读取 PNG 并返回像素 Buffer，测试与工具共用 */
function readPng(file) {
  return decodeGray8(fs.readFileSync(file));
}

/** 依据“最亮取最早”规则，从像素数组集合计算参考叠加结果（忽略剔除） */
function referenceMax(frames) {
  const out = Buffer.alloc(W * H, 0);
  for (const frame of frames) {
    for (let i = 0; i < out.length; i++) if (frame[i] > out[i]) out[i] = frame[i];
  }
  return out;
}

/** 参考实现：逐点来源（亮度最大者，同亮取最早） */
function referenceSources(frames) {
  const values = new Uint16Array(W * H);
  const seqs = new Uint8Array(W * H);
  frames.forEach((frame, index) => {
    const seq = index + 1;
    for (let i = 0; i < frame.length; i++) {
      if (seqs[i] === 0 || frame[i] > values[i]) {
        values[i] = frame[i];
        seqs[i] = seq;
      }
    }
  });
  return { values, seqs };
}

module.exports = { W, H, blank, noise, withStreak, png, readPng, referenceMax, referenceSources };
