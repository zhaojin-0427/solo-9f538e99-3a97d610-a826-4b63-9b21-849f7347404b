'use strict';

// 端到端验证：不依赖浏览器，直接驱动 HTTP 接口与进程重启。
// 用法：node test/run.js [输出目录]   默认使用 $SOLO_CHECK_OUTPUT_DIR 或 mktemp

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { W, H, noise, withStreak, png, readPng, referenceMax } = require('./fixtures');
const { decodeGray8, encodeGray8 } = require('../src/png');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = process.argv[2] || process.env.SOLO_CHECK_OUTPUT_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'solo-check.'));
fs.mkdirSync(OUT_DIR, { recursive: true });

let port = 19000 + Math.floor(Math.random() * 500);
const results = [];

function startServer(dataDir, extraEnv = {}) {
  const env = {
    ...process.env,
    STARLIGHT_DATA_DIR: dataDir,
    PORT: String(port++),
    STARLIGHT_WRITE_PACE_MS: '0',
    ...extraEnv,
  };
  const child = spawn(process.execPath, [path.join(ROOT, 'src/server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const url = `http://127.0.0.1:${env.PORT}`;
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`服务器启动超时: ${stdout}${stderr}`)), 15000);
    child.stdout.on('data', () => {
      if (stdout.includes('已启动')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`服务器提前退出 code=${code}: ${stderr}`));
    });
  });
  return { child, url, ready, env, logs: () => stdout + stderr };
}

async function post(url, buffer, name) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'image/png', 'x-frame-name': encodeURIComponent(name || '') },
    body: buffer,
  });
  return { status: res.status, body: await res.json() };
}

async function json(url, options) {
  const res = await fetch(url, options);
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

async function getPng(url) {
  const res = await fetch(url);
  assert.equal(res.status, 200, `GET ${url} 状态 ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const decoded = decodeGray8(buf);
  return { buf, pixels: decoded.data };
}

async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`等待超时: ${label}`);
    await new Promise((r) => setTimeout(r, 30));
  }
}

function stopServer(server, signal = 'SIGTERM') {
  return new Promise((resolve) => {
    if (!server.child || server.child.exitCode !== null) return resolve();
    server.child.once('exit', () => resolve());
    server.child.kill(signal);
    setTimeout(() => {
      try { server.child.kill('SIGKILL'); } catch { /* 已退出 */ }
    }, 3000).unref();
  });
}

async function check(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - started });
    console.log(`✓ ${name} (${Date.now() - started} ms)`);
  } catch (err) {
    results.push({ name, ok: false, ms: Date.now() - started, error: err });
    console.log(`✗ ${name} (${Date.now() - started} ms)`);
    console.log(err.stack);
  }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starlight-e2e-'));

(async () => {
  // ---------------------------------------------------------------- 基础叠加
  {
    const dir = path.join(tmpRoot, 'basic');
    const server = startServer(dir);
    await server.ready;
    try {
      const f1 = withStreak(1, { row: 100, slope: 0, value: 250, width: 1 });
      const f2 = withStreak(2, { row: 300, slope: 0.5, value: 255, width: 2 });
      const f3 = noise(3);
      const frames = [f1, f2, f3];

      await check('按顺序接收 3 张并返回 201', async () => {
        for (let i = 0; i < 3; i++) {
          const r = await post(`${server.url}/api/frames`, png(frames[i]), `shot${i + 1}.png`);
          assert.equal(r.status, 201, JSON.stringify(r.body));
          assert.equal(r.body.frozenIndex, i + 1);
        }
      });

      await check('画布取每个像素最亮值，与参考实现逐字节一致', async () => {
        const { pixels } = await getPng(`${server.url}/api/render.png`);
        const expected = referenceMax(frames);
        assert.equal(Buffer.compare(pixels, expected), 0, '叠加结果与参考实现不一致');
        fs.writeFileSync(path.join(OUT_DIR, 'basic-stack.png'), png(pixels));
      });

      await check('逐点查询返回照片序号，亮线点来源正确', async () => {
        const p = await json(`${server.url}/api/pixel?x=10&y=100`);
        assert.equal(p.status, 200);
        assert.equal(p.body.seq, 1, '第一条亮线应来自第 1 张');
        assert.equal(p.body.value, 250);
        const q = await json(`${server.url}/api/pixel?x=500&y=550`);
        assert.equal(q.body.seq, 2, `第二条亮线斜率 0.5，y=550 处应来自第 2 张，实际 ${q.body.seq}`);
      });

      await check('同亮取最早一张', async () => {
        const dir2 = path.join(tmpRoot, 'tie');
        const s2 = startServer(dir2);
        await s2.ready;
        try {
          const flat = png(Buffer.alloc(W * H, 111));
          await post(`${s2.url}/api/frames`, flat, 'a.png');
          await post(`${s2.url}/api/frames`, flat, 'b.png');
          const p = await json(`${s2.url}/api/pixel?x=7&y=9`);
          assert.equal(p.body.seq, 1);
          assert.equal(p.body.value, 111);
        } finally {
          await stopServer(s2);
        }
      });

      await check('非 1024×1024 或非灰度 PNG 被拒绝', async () => {
        const small = encodeGray8(Buffer.alloc(16 * 16), 16, 16);
        const badSize = await post(`${server.url}/api/frames`, small, 'x.png');
        assert.equal(badSize.status, 400);
        assert.equal(badSize.body.code, 'bad_size');
        const notPng = await post(`${server.url}/api/frames`, Buffer.from('hello world'), 'x.png');
        assert.equal(notPng.status, 400);
        const state = await json(`${server.url}/api/state`);
        assert.equal(state.body.frozenIndex, 3, '被拒绝的上传不能占用序号');
      });

      // ------------------------------------------------------------ 剔除
      await check('剔除第 1 张后全图亮度与来源按剩余照片更新', async () => {
        const r = await json(`${server.url}/api/frames/1/exclude`, { method: 'POST' });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.deepEqual(r.body.exclusions.map((e) => e.seq), [1]);
        const p = await json(`${server.url}/api/pixel?x=10&y=100`);
        assert.notEqual(p.body.seq, 1, '被剔除照片不应再作为来源');
        const { pixels } = await getPng(`${server.url}/api/render.png`);
        const expected = referenceMax([f2, f3]);
        assert.equal(Buffer.compare(pixels, expected), 0, '剔除后的叠加结果不正确');
        fs.writeFileSync(path.join(OUT_DIR, 'basic-after-exclude.png'), png(pixels));
      });

      await check('最多剔除 2 张且至少保留 1 张', async () => {
        const second = await json(`${server.url}/api/frames/2/exclude`, { method: 'POST' });
        assert.equal(second.status, 200);
        const third = await json(`${server.url}/api/frames/3/exclude`, { method: 'POST' });
        assert.equal(third.status, 409);
        assert.equal(third.body.code, 'too_many_excluded');
      });

      await check('剔除记录在状态里可查，重启后仍然保留', async () => {
        await stopServer(server);
        const again = startServer(dir);
        await again.ready;
        try {
          const state = await json(`${again.url}/api/state`);
          assert.deepEqual(state.body.exclusions.map((e) => e.seq), [1, 2]);
          assert.equal(state.body.frozenIndex, 3);
          const p = await json(`${again.url}/api/pixel?x=10&y=100`);
          assert.equal(p.body.seq, 3);
        } finally {
          await stopServer(again);
        }
      });
    } finally {
      await stopServer(server);
    }
  }

  // ------------------------------------------------- 暂停写入 + 伙伴并发剔除
  {
    const dir = path.join(tmpRoot, 'pause');
    const server = startServer(dir, { STARLIGHT_WRITE_PACE_MS: '20' });
    await server.ready;
    try {
      const base = [withStreak(11, { row: 50, slope: 0, value: 240, width: 1 }), noise(12), withStreak(13, { row: 700, slope: -0.3, value: 245, width: 1 })];
      for (let i = 0; i < 3; i++) await post(`${server.url}/api/frames`, png(base[i]), `base${i + 1}.png`);
      const plane = withStreak(14, { row: 200, slope: 2, value: 255, width: 3 });

      await check('新片写到一半时网页可暂停写盘', async () => {
        const upload = post(`${server.url}/api/frames`, png(plane), 'plane.png').catch((err) => ({ error: err.message }));
        const mid = await waitFor(async () => {
          const s = await json(`${server.url}/api/state`);
          return s.body.writing && s.body.writing.bytesWritten > 0 ? s.body : null;
        }, 5000, '写入进行中');
        assert.ok(mid.writing.bytesTotal > 0);
        const paused = await json(`${server.url}/api/pause`, { method: 'POST' });
        assert.equal(paused.body.paused, true);
        const stalled = paused.body.writing.bytesWritten;
        await new Promise((r) => setTimeout(r, 250));
        const still = await json(`${server.url}/api/state`);
        assert.equal(still.body.writing.bytesWritten, stalled, '暂停后不应继续写盘');
        assert.equal(still.body.frozenIndex, 3, '暂停期间新片不应计入叠加');
        assert.equal(still.body.paused, true);
        global.__upload = upload;
      });

      await check('另一窗口在暂停期间查询、剔除并下载修正版', async () => {
        const p = await json(`${server.url}/api/pixel?x=5&y=50`);
        assert.equal(p.body.seq, 1);
        const excl = await json(`${server.url}/api/frames/1/exclude`, { method: 'POST' });
        assert.equal(excl.status, 200, '暂停期间应仍可剔除');
        assert.equal(excl.body.frozenIndex, 3);
        const probe = await json(`${server.url}/api/pixel?x=5&y=50`);
        assert.notEqual(probe.body.seq, 1);
        const { pixels, buf } = await getPng(`${server.url}/api/render.png`);
        const expected = referenceMax([base[1], base[2]]);
        assert.equal(Buffer.compare(pixels, expected), 0, '下载的修正版不应包含新片');
        fs.writeFileSync(path.join(OUT_DIR, 'pause-corrected.png'), buf);
      });

      await check('恢复写入后新片叠加在修正版之上', async () => {
        const resumed = await json(`${server.url}/api/resume`, { method: 'POST' });
        assert.equal(resumed.body.paused, false);
        const upload = await global.__upload;
        assert.equal(upload.status, 201, JSON.stringify(upload.body));
        assert.equal(upload.body.frozenIndex, 4);
        assert.deepEqual(upload.body.exclusions.map((e) => e.seq), [1]);
        const { pixels, buf } = await getPng(`${server.url}/api/render.png`);
        const expected = referenceMax([base[1], base[2], plane]);
        assert.equal(Buffer.compare(pixels, expected), 0, '恢复后应叠加在修正版上');
        fs.writeFileSync(path.join(OUT_DIR, 'pause-resumed.png'), buf);
      });
    } finally {
      await stopServer(server);
    }
  }

  // --------------------------------------------- 暂停中强停进程 + 重启恢复
  {
    const dir = path.join(tmpRoot, 'crash');
    let server = startServer(dir, { STARLIGHT_WRITE_PACE_MS: '150' });
    await server.ready;
    try {
      const base = [withStreak(21, { row: 30, slope: 0.2, value: 230, width: 1 }), noise(22), withStreak(23, { row: 900, slope: -0.1, value: 235, width: 1 })];
      for (let i = 0; i < 3; i++) await post(`${server.url}/api/frames`, png(base[i]), `c${i + 1}.png`);
      await json(`${server.url}/api/frames/2/exclude`, { method: 'POST' });

      const beforeProbe = await json(`${server.url}/api/pixel?x=300&y=400`);
      const beforePng = await getPng(`${server.url}/api/render.png`);

      await check('暂停期间强停存储进程，重启恢复修正版、逐点来源与剔除记录', async () => {
        const upload = post(`${server.url}/api/frames`, png(withStreak(24, { row: 500, slope: 1, value: 255, width: 2 })), 'interrupted.png').catch(() => null);
        await waitFor(async () => {
          const s = await json(`${server.url}/api/state`);
          return s.body.writing && s.body.writing.bytesWritten > 0;
        }, 5000, '写入进行中');
        await json(`${server.url}/api/pause`, { method: 'POST' });
        await new Promise((r) => setTimeout(r, 300));
        const writingBefore = (await json(`${server.url}/api/state`)).body.writing;
        assert.ok(writingBefore && writingBefore.bytesWritten > 0, '应停在一块写到一半的中间状态');
        server.child.kill('SIGKILL');
        await new Promise((r) => setTimeout(r, 300));
        await upload.catch(() => null);
        assert.ok(!fs.existsSync(path.join(dir, 'state.bin.tmp')) || fs.statSync(path.join(dir, 'state.bin.tmp')).size > 0, '中断会留下临时文件或已清理');

        server = startServer(dir);
        await server.ready;
        const state = await json(`${server.url}/api/state`);
        assert.equal(state.body.frozenIndex, 3, '恢复后只保留修正版的 3 张');
        assert.equal(state.body.nextSeq, 4, '中断的序号留给下一张');
        assert.deepEqual(state.body.exclusions.map((e) => e.seq), [2], '剔除记录必须保留');
        assert.equal(state.body.writing, null, '重启后写盘应为空闲');

        const afterProbe = await json(`${server.url}/api/pixel?x=300&y=400`);
        assert.deepEqual({ value: afterProbe.body.value, seq: afterProbe.body.seq, top: afterProbe.body.top }, { value: beforeProbe.body.value, seq: beforeProbe.body.seq, top: beforeProbe.body.top });
        const afterPng = await getPng(`${server.url}/api/render.png`);
        assert.equal(Buffer.compare(afterPng.pixels, beforePng.pixels), 0, '重启后的修正版必须与强停前一致');
        fs.writeFileSync(path.join(OUT_DIR, 'crash-recovered.png'), afterPng.buf);
      });

      await check('重启后继续上传，序号从被中断的那张续上', async () => {
        const r = await post(`${server.url}/api/frames`, png(noise(25)), 'next.png');
        assert.equal(r.status, 201);
        assert.equal(r.body.frozenIndex, 4);
        assert.equal(r.body.frames[3].seq, 4);
      });
    } finally {
      await stopServer(server);
    }
  }

  // ------------------------------------------------------------ 上限与磁盘
  {
    const dir = path.join(tmpRoot, 'limits');
    const server = startServer(dir);
    await server.ready;
    try {
      await check('16 MiB 磁盘预算内可容纳 64 张且拒绝第 65 张', async () => {
        const frame = png(noise(99));
        for (let i = 0; i < 64; i++) {
          const r = await post(`${server.url}/api/frames`, frame, `n${i}.png`);
          assert.equal(r.status, 201, `第 ${i + 1} 张失败: ${JSON.stringify(r.body)}`);
        }
        const state = await json(`${server.url}/api/state`);
        assert.equal(state.body.frozenIndex, 64);
        assert.ok(state.body.disk.usedBytes <= 16 * 1024 * 1024, `磁盘占用 ${state.body.disk.usedBytes} 超限`);
        const extra = await post(`${server.url}/api/frames`, frame, 'extra.png');
        assert.equal(extra.status, 409);
        assert.equal(extra.body.code, 'too_many_frames');
      });
    } finally {
      await stopServer(server);
    }
  }

  // ---------------------------------------------------------------- 汇总

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const summary = {
    generatedAt: new Date().toISOString(),
    outDir: OUT_DIR,
    total: results.length,
    passed,
    failed,
    results: results.map((r) => ({ name: r.name, ok: r.ok, ms: r.ms, error: r.error ? String(r.error.message || r.error) : undefined })),
  };
  fs.writeFileSync(path.join(OUT_DIR, 'test-summary.json'), JSON.stringify(summary, null, 2));
  console.log(`\n${passed}/${results.length} 通过，${failed} 失败。输出目录：${OUT_DIR}`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
