'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { decodeGray8, encodeGray8, crc32 } = require('./png');

// 最多剔除 2 张，因此每个像素只要保留最亮的前 3 名，
// 无论剔除哪两张，修正版的最亮值与来源都能精确还原。
const RANK = 3;
const MAGIC = Buffer.from('SLSTACK1', 'latin1');
const STATE_RESERVE = 16 * 1024;

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code || 'error';
  }
}

const nextTick = () => new Promise((resolve) => setImmediate(resolve));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fsyncDir(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    // 部分文件系统不支持目录 fsync
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function writeJsonAtomic(file, obj) {
  const tmp = `${file}.tmp`;
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, body, 0, body.length, 0);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  fsyncDir(path.dirname(file));
}

function readStateFile(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 12 || !buf.subarray(0, 8).equals(MAGIC)) throw new Error('状态文件魔数错误');
  const headerLen = buf.readUInt32BE(8);
  if (headerLen <= 0 || 12 + headerLen > buf.length) throw new Error('状态文件头长度错误');
  const header = JSON.parse(buf.toString('utf8', 12, 12 + headerLen));
  return { header, payload: buf.subarray(12 + headerLen) };
}

class Stack {
  constructor(config) {
    this.config = config;
    this.width = config.WIDTH;
    this.height = config.HEIGHT;
    this.pixels = this.width * this.height;
    this.dataDir = config.DATA_DIR;
    this.statePath = path.join(this.dataDir, 'state.bin');
    this.exclusionsPath = path.join(this.dataDir, 'exclusions.json');

    // 已提交（修正版基准）的逐点前 3 名：values 为亮度，sources 为照片序号
    this.values = Array.from({ length: RANK }, () => new Uint8Array(this.pixels));
    this.sources = Array.from({ length: RANK }, () => new Uint8Array(this.pixels));

    this.frozenIndex = 0;
    this.frames = []; // [{ seq, name, bytes, at }]
    this.exclusions = []; // [{ seq, at }]
    this.rev = 1;
    this.paused = false;
    this.writing = null;
    this.queue = Promise.resolve();
    this.resumeWaiters = [];
    this.cachedPng = null;
    this.cachedCoverage = null;
    this.committedBytes = 0;
  }

  // ---------------------------------------------------------------- startup

  load() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    for (const name of this.#listDir()) {
      if (name.endsWith('.tmp') || name.endsWith('.part')) {
        fs.rmSync(path.join(this.dataDir, name), { force: true });
      }
    }
    if (fs.existsSync(this.statePath)) {
      const { header, payload } = readStateFile(this.statePath);
      if (header.version !== 1) throw new Error(`不支持的状态版本 ${header.version}`);
      if (header.width !== this.width || header.height !== this.height || header.rank !== RANK) {
        throw new Error('状态文件的画布参数与当前配置不一致');
      }
      const expected = this.pixels * RANK * 2;
      if (payload.length !== expected) throw new Error(`状态文件长度错误（${payload.length} != ${expected}）`);
      if (crc32(payload) !== header.crc32) throw new Error('状态文件校验失败');
      for (let k = 0; k < RANK; k++) {
        const valueStart = k * this.pixels;
        const sourceStart = this.pixels * RANK + k * this.pixels;
        this.values[k].set(payload.subarray(valueStart, valueStart + this.pixels));
        this.sources[k].set(payload.subarray(sourceStart, sourceStart + this.pixels));
      }
      this.frozenIndex = Number(header.frozenIndex) || 0;
      this.frames = (Array.isArray(header.frames) ? header.frames : [])
        .filter((f) => f && Number.isInteger(f.seq) && f.seq >= 1 && f.seq <= this.frozenIndex)
        .map((f) => ({ seq: f.seq, name: String(f.name || ''), bytes: Number(f.bytes) || 0, at: f.at || null }))
        .sort((a, b) => a.seq - b.seq);
      this.rev = Number(header.rev) || 1;
    }
    this.#loadExclusions();
    this.committedBytes = this.#measureDisk();
    if (this.committedBytes > this.config.DISK_LIMIT_BYTES) {
      throw new Error(`数据目录占用 ${this.committedBytes} 字节，超过 ${this.config.DISK_LIMIT_BYTES} 字节上限`);
    }
    return this;
  }

  #listDir() {
    try {
      return fs.readdirSync(this.dataDir);
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  }

  #measureDisk() {
    let total = 0;
    for (const name of this.#listDir()) {
      try {
        total += fs.statSync(path.join(this.dataDir, name)).size;
      } catch {
        // 扫描期间消失则忽略
      }
    }
    return total;
  }

  #loadExclusions() {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(this.exclusionsPath, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw new Error(`剔除记录损坏: ${err.message}`);
    }
    if (!raw || raw.version !== 1 || !Array.isArray(raw.exclusions)) throw new Error('剔除记录格式错误');
    this.exclusions = raw.exclusions
      .filter((e) => e && Number.isInteger(e.seq) && e.seq >= 1 && e.seq <= this.frozenIndex)
      .slice(0, this.config.MAX_EXCLUDED)
      .map((e) => ({ seq: e.seq, at: e.at || null }));
  }

  #persistExclusions() {
    writeJsonAtomic(this.exclusionsPath, { version: 1, exclusions: this.exclusions, updatedAt: new Date().toISOString() });
    this.committedBytes = this.#measureDisk();
  }

  // ------------------------------------------------------------ pixel logic

  #excludedMask() {
    // 序号上限 64，用位图避免逐点线性查找
    let mask = 0;
    for (const e of this.exclusions) mask |= 1 << (e.seq - 1);
    return mask;
  }

  #isExcluded(seq) {
    return (this.#excludedMask() & (1 << (seq - 1))) !== 0;
  }

  /**
   * 把一帧并入一组前 3 名数组。名次按（亮度降序，序号升序）排列；
   * 新帧序号最大，所以只有严格更亮才前插，同亮保留更早的帧。
   */
  static mergeFrame(values, sources, frame, seq, pixels) {
    const v0 = values[0], v1 = values[1], v2 = values[2];
    const s0 = sources[0], s1 = sources[1], s2 = sources[2];
    for (let i = 0; i < pixels; i++) {
      const nv = frame[i];
      if (s0[i] === 0) {
        v0[i] = nv;
        s0[i] = seq;
      } else if (nv > v0[i]) {
        v2[i] = v1[i]; s2[i] = s1[i];
        v1[i] = v0[i]; s1[i] = s0[i];
        v0[i] = nv; s0[i] = seq;
      } else if (s1[i] === 0 || nv > v1[i]) {
        v2[i] = v1[i]; s2[i] = s1[i];
        v1[i] = nv; s1[i] = seq;
      } else if (s2[i] === 0 || nv > v2[i]) {
        v2[i] = nv; s2[i] = seq;
      }
    }
  }

  #topAt(i, mask) {
    const out = [];
    for (let k = 0; k < RANK; k++) {
      const seq = this.sources[k][i];
      if (seq === 0) break;
      out.push({ value: this.values[k][i], seq, excluded: (mask & (1 << (seq - 1))) !== 0 });
    }
    return out;
  }

  pixel(x, y) {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= this.width || y >= this.height) {
      throw new HttpError(400, '像素坐标超出画布范围', 'bad_pixel');
    }
    const i = y * this.width + x;
    const top = this.#topAt(i, this.#excludedMask());
    const best = top.find((entry) => !entry.excluded) || { value: 0, seq: 0 };
    const frame = this.frames.find((f) => f.seq === best.seq);
    return {
      x,
      y,
      value: best.value,
      seq: best.seq,
      name: frame ? frame.name : '',
      top,
      excluded: this.exclusions.map((e) => e.seq),
      rev: this.rev,
    };
  }

  renderPng() {
    if (this.cachedPng && this.cachedPng.rev === this.rev) return this.cachedPng.buffer;
    const mask = this.#excludedMask();
    const out = Buffer.allocUnsafe(this.pixels);
    const s0 = this.sources[0], s1 = this.sources[1], s2 = this.sources[2];
    const v0 = this.values[0], v1 = this.values[1], v2 = this.values[2];
    for (let i = 0; i < this.pixels; i++) {
      let v = 0;
      const a = s0[i];
      if (a !== 0) {
        if ((mask & (1 << (a - 1))) === 0) v = v0[i];
        else {
          const b = s1[i];
          if (b !== 0) {
            if ((mask & (1 << (b - 1))) === 0) v = v1[i];
            else {
              const c = s2[i];
              if (c !== 0 && (mask & (1 << (c - 1))) === 0) v = v2[i];
            }
          }
        }
      }
      out[i] = v;
    }
    const buffer = encodeGray8(out, this.width, this.height);
    this.cachedPng = { rev: this.rev, buffer };
    return buffer;
  }

  /**
   * 该照片在修正版里作为“最亮来源”的像素掩码（每像素 1 字节，255 表示命中）。
   * 前端用它把某张照片的贡献叠加显示出来，便于找到飞机亮线。
   */
  coverage(seq) {
    if (!Number.isInteger(seq) || seq < 1 || seq > this.frozenIndex) {
      throw new HttpError(404, `照片 #${seq} 不存在`, 'no_such_frame');
    }
    if (this.cachedCoverage && this.cachedCoverage.rev === this.rev && this.cachedCoverage.seq === seq) {
      return this.cachedCoverage.buffer;
    }
    const mask = this.#excludedMask();
    const bit = 1 << (seq - 1);
    const out = Buffer.allocUnsafe(this.pixels);
    const s0 = this.sources[0], s1 = this.sources[1], s2 = this.sources[2];
    for (let i = 0; i < this.pixels; i++) {
      let winner = 0;
      const a = s0[i];
      if (a !== 0) {
        if ((mask & (1 << (a - 1))) === 0) winner = a;
        else {
          const b = s1[i];
          if (b !== 0) {
            if ((mask & (1 << (b - 1))) === 0) winner = b;
            else {
              const c = s2[i];
              if (c !== 0 && (mask & (1 << (c - 1))) === 0) winner = c;
            }
          }
        }
      }
      out[i] = winner === seq ? 255 : 0;
    }
    this.cachedCoverage = { rev: this.rev, seq, buffer: out };
    return out;
  }

  // ---------------------------------------------------------------- state

  state() {
    return {
      width: this.width,
      height: this.height,
      maxFrames: this.config.MAX_FRAMES,
      maxExcluded: this.config.MAX_EXCLUDED,
      frozenIndex: this.frozenIndex,
      nextSeq: this.frozenIndex + 1,
      keptCount: this.frozenIndex - this.exclusions.length,
      frames: this.frames.map((f) => ({
        seq: f.seq,
        name: f.name,
        bytes: f.bytes,
        at: f.at,
        excluded: this.#isExcluded(f.seq),
      })),
      exclusions: this.exclusions.map((e) => ({ seq: e.seq, at: e.at })),
      paused: this.paused,
      writing: this.writing ? { ...this.writing } : null,
      rev: this.rev,
      disk: {
        usedBytes: this.committedBytes,
        limitBytes: this.config.DISK_LIMIT_BYTES,
        freeBytes: Math.max(0, this.config.DISK_LIMIT_BYTES - this.committedBytes),
      },
    };
  }

  // ---------------------------------------------------------------- pause

  pause() {
    if (this.paused) return false;
    this.paused = true;
    if (this.writing) this.writing.paused = true;
    this.rev++;
    this.cachedPng = null;
    this.cachedCoverage = null;
    return true;
  }

  resume() {
    if (!this.paused) return false;
    this.paused = false;
    if (this.writing) this.writing.paused = false;
    const waiters = this.resumeWaiters;
    this.resumeWaiters = [];
    for (const resolve of waiters) resolve();
    this.rev++;
    this.cachedPng = null;
    this.cachedCoverage = null;
    return true;
  }

  #gate(signal) {
    if (signal && signal.aborted) return Promise.reject(new HttpError(499, '上传已取消', 'aborted'));
    if (!this.paused) return Promise.resolve();
    if (this.writing) this.writing.paused = true;
    return new Promise((resolve, reject) => {
      const waiter = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        const idx = this.resumeWaiters.indexOf(waiter);
        if (idx >= 0) this.resumeWaiters.splice(idx, 1);
        reject(new HttpError(499, '上传已取消', 'aborted'));
      };
      this.resumeWaiters.push(waiter);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  // --------------------------------------------------------------- ingest

  /** 校验格式和尺寸后排队写入。signal 取消尚未提交的写入。 */
  ingest(buffer, name, signal) {
    let decoded;
    try {
      decoded = decodeGray8(buffer);
    } catch (err) {
      throw new HttpError(400, `无法解析 PNG：${err.message}`, 'bad_png');
    }
    if (decoded.width !== this.width || decoded.height !== this.height) {
      throw new HttpError(400, `照片尺寸必须是 ${this.width}x${this.height}（收到 ${decoded.width}x${decoded.height}）`, 'bad_size');
    }
    const job = this.queue.then(() => this.#ingestNow(buffer.length, decoded.data, name, signal));
    this.queue = job.catch(() => {});
    return job;
  }

  #ensureBudget(stateSize) {
    const limit = this.config.DISK_LIMIT_BYTES - STATE_RESERVE;
    // 提交瞬间“旧状态 + 新状态临时文件”同时存在，必须放得下
    const projected = this.committedBytes + stateSize;
    if (projected > limit) {
      throw new HttpError(
        507,
        `磁盘预算不足：写入中需要 ${projected} 字节，上限 ${this.config.DISK_LIMIT_BYTES} 字节`,
        'disk_full',
      );
    }
  }

  async #ingestNow(bytes, pixels, name, signal) {
    if (this.frozenIndex >= this.config.MAX_FRAMES) {
      throw new HttpError(409, `最多只接收 ${this.config.MAX_FRAMES} 张照片`, 'too_many_frames');
    }
    if (signal && signal.aborted) throw new HttpError(499, '上传已取消', 'aborted');

    const seq = this.frozenIndex + 1;
    const tmpPath = `${this.statePath}.tmp`;

    // 在副本上合并：暂停期间对外展示的仍是已提交的修正版
    const values = this.values.map((arr) => arr.slice());
    const sources = this.sources.map((arr) => arr.slice());
    Stack.mergeFrame(values, sources, pixels, seq, this.pixels);

    const frames = this.frames.concat([{ seq, name: name || '', bytes, at: new Date().toISOString() }]);
    const payload = Buffer.allocUnsafe(this.pixels * RANK * 2);
    for (let k = 0; k < RANK; k++) {
      payload.set(values[k], k * this.pixels);
      payload.set(sources[k], this.pixels * RANK + k * this.pixels);
    }
    const header = {
      version: 1,
      width: this.width,
      height: this.height,
      rank: RANK,
      frozenIndex: seq,
      rev: this.rev + 1,
      frames: frames.map((f) => ({ seq: f.seq, name: f.name, bytes: f.bytes, at: f.at })),
      updatedAt: new Date().toISOString(),
      crc32: crc32(payload),
    };
    const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
    const prefix = Buffer.allocUnsafe(12);
    MAGIC.copy(prefix, 0);
    prefix.writeUInt32BE(headerBytes.length, 8);
    const parts = [prefix, headerBytes, payload];
    const stateSize = parts.reduce((n, p) => n + p.length, 0);
    this.#ensureBudget(stateSize);

    const total = stateSize;
    this.writing = { seq, bytesWritten: 0, bytesTotal: total, paused: false };
    this.rev++;
    this.cachedPng = null;
    this.cachedCoverage = null;

    let fd;
    let written = 0;
    try {
      fd = fs.openSync(tmpPath, 'w');
      const chunk = this.config.WRITE_CHUNK_BYTES;
      for (let p = 0; p < parts.length; p++) {
        const part = parts[p];
        let off = 0;
        while (off < part.length) {
          await this.#gate(signal);
          const end = Math.min(off + chunk, part.length);
          fs.writeSync(fd, part, off, end - off);
          written += end - off;
          off = end;
          this.writing.bytesWritten = written;
          this.writing.paused = this.paused;
          if (this.config.CRASH_POINT === 'mid-write' && written >= stateSize / 2) process.exit(137);
          // 让出事件循环，使暂停/查询请求能在分块之间得到处理
          if (this.config.WRITE_PACE_MS > 0) await delay(this.config.WRITE_PACE_MS);
          else await nextTick();
        }
      }
      await this.#gate(signal);
      if (signal && signal.aborted) throw new HttpError(499, '上传已取消', 'aborted');
      return this.#commit(fd, tmpPath, values, sources, frames, seq);
    } catch (err) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // 忽略
        }
      }
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // 忽略
      }
      this.writing = null;
      this.rev++;
      this.cachedPng = null;
      this.cachedCoverage = null;
      throw err;
    }
  }

  #commit(fd, tmpPath, values, sources, frames, seq) {
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    if (this.config.CRASH_POINT === 'before-rename') process.exit(137);
    fs.renameSync(tmpPath, this.statePath);
    fsyncDir(this.dataDir);
    if (this.config.CRASH_POINT === 'after-rename') process.exit(137);

    this.values = values;
    this.sources = sources;
    this.frames = frames;
    this.frozenIndex = seq;
    this.rev++;
    this.writing = null;
    this.cachedPng = null;
    this.cachedCoverage = null;
    this.committedBytes = this.#measureDisk();
    return this.state();
  }

  // ------------------------------------------------------------- exclusion

  exclude(seq) {
    if (!Number.isInteger(seq) || seq < 1 || seq > this.frozenIndex) {
      throw new HttpError(404, `照片 #${seq} 不存在`, 'no_such_frame');
    }
    if (this.#isExcluded(seq)) throw new HttpError(409, `照片 #${seq} 已被剔除`, 'already_excluded');
    if (this.exclusions.length >= this.config.MAX_EXCLUDED) {
      throw new HttpError(409, `最多只能剔除 ${this.config.MAX_EXCLUDED} 张照片`, 'too_many_excluded');
    }
    if (this.frozenIndex - this.exclusions.length <= 1) {
      throw new HttpError(409, '至少要保留一张照片', 'last_frame');
    }
    this.exclusions.push({ seq, at: new Date().toISOString() });
    this.rev++;
    this.cachedPng = null;
    this.cachedCoverage = null;
    try {
      this.#persistExclusions();
    } catch (err) {
      this.exclusions.pop();
      this.rev++;
      this.cachedPng = null;
      this.cachedCoverage = null;
      throw new HttpError(507, `剔除记录写入失败：${err.message}`, 'state_write_failed');
    }
    return this.state();
  }

  close() {
    return this.queue.catch(() => {});
  }
}

module.exports = { Stack, HttpError, RANK };
