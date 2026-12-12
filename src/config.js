'use strict';

const path = require('node:path');

const MIB = 1024 * 1024;

function intFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

module.exports = {
  // 画布固定为 1024x1024、8 位灰度
  WIDTH: 1024,
  HEIGHT: 1024,
  // 拍摄序列上限与剔除上限
  MAX_FRAMES: 64,
  MAX_EXCLUDED: 2,
  // 落盘总预算（含临时文件），默认 16 MiB
  DISK_LIMIT_BYTES: intFromEnv('STARLIGHT_DISK_LIMIT', 16 * MIB),
  // 单张上传体积上限。1024x1024 的 8 位 PNG 正常只有 1 MiB 左右，
  // 这里放宽到 4 MiB，既能容纳编码器附加的辅助数据块，又能防止超大请求占用内存。
  MAX_UPLOAD_BYTES: intFromEnv('STARLIGHT_MAX_UPLOAD', 4 * MIB),
  // 状态文件很小，这里预留它写入时的瞬时峰值
  STATE_RESERVE_BYTES: 16 * 1024,
  DATA_DIR: path.resolve(process.env.STARLIGHT_DATA_DIR || path.join(__dirname, '..', 'data')),
  PORT: intFromEnv('PORT', 8080),
  HOST: process.env.HOST || '0.0.0.0',
  // 仅供自动化测试使用的故障注入点，正常运行时为空
  CRASH_POINT: process.env.STARLIGHT_CRASH_POINT || '',
  // 写入状态文件时每块之间的间隔（毫秒）。状态文件约 6 MiB，按 64 KiB 分块推进，
  // 这样“写到一半”是一个真实且可观察的中间状态：网页可以在此暂停写盘。
  WRITE_PACE_MS: Number(process.env.STARLIGHT_WRITE_PACE_MS ?? 4),
  WRITE_CHUNK_BYTES: 64 * 1024,
};
