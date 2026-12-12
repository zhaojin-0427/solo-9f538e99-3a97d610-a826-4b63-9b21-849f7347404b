'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const els = {
    stack: $('stack'),
    overlay: $('overlay'),
    coverage: $('coverage'),
    covlabel: $('covlabel'),
    drop: $('drop'),
    file: $('file'),
    pause: $('pause'),
    download: $('download'),
    progress: $('progress'),
    frames: $('frames'),
    excl: $('excl'),
    count: $('count'),
    probe: $('probe'),
    stats: $('stats'),
    diskbar: $('diskbar'),
    conn: $('conn'),
    rev: $('rev'),
    toast: $('toast'),
    wrap: document.querySelector('.canvas-wrap'),
  };

  const canvasCtx = els.overlay.getContext('2d');
  let state = null;
  let probe = null;
  let busy = false;
  let toastTimer = null;

  function toast(message, isError = false) {
    els.toast.textContent = message;
    els.toast.classList.toggle('err', isError);
    els.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove('show'), 3200);
  }

  async function api(path, options) {
    const response = await fetch(path, { cache: 'no-store', ...options });
    const type = response.headers.get('content-type') || '';
    const body = type.includes('application/json') ? await response.json() : null;
    if (!response.ok) {
      const message = (body && body.error) || `请求失败（${response.status}）`;
      const error = new Error(message);
      error.status = response.status;
      error.code = body && body.code;
      throw error;
    }
    return body;
  }

  function fmtBytes(n) {
    if (!Number.isFinite(n)) return '–';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
  }

  // ------------------------------------------------------------- painting

  function setStackImage(rev) {
    els.stack.src = `/api/render.png?rev=${rev}&t=${Date.now()}`;
  }

  let coverageSeq = 0;

  function paintCoverage(seq) {
    coverageSeq = seq;
    if (!seq) {
      els.coverage.style.display = 'none';
      els.covlabel.textContent = '';
      return;
    }
    const image = new Image();
    image.onload = () => {
      if (coverageSeq !== seq) return;
      // 掩码是 8 位灰度：把白色部分着成橙色，叠加在修正版上
      const off = document.createElement('canvas');
      off.width = 1024;
      off.height = 1024;
      const octx = off.getContext('2d');
      octx.drawImage(image, 0, 0);
      const data = octx.getImageData(0, 0, 1024, 1024);
      const px = data.data;
      for (let i = 0; i < 1024 * 1024; i++) {
        if (px[i * 4] > 0) {
          px[i * 4] = 255;
          px[i * 4 + 1] = 176;
          px[i * 4 + 2] = 64;
          px[i * 4 + 3] = 255;
        } else {
          px[i * 4 + 3] = 0;
        }
      }
      octx.putImageData(data, 0, 0);
      els.coverage.getContext('2d').drawImage(off, 0, 0);
      els.coverage.style.display = 'block';
      els.covlabel.textContent = `橙色高亮 = 照片 #${String(seq).padStart(2, '0')} 作为最亮来源的像素`;
    };
    image.onerror = () => {
      if (coverageSeq !== seq) return;
      els.coverage.style.display = 'none';
      els.covlabel.textContent = '';
    };
    image.src = `/api/coverage.png?seq=${seq}&rev=${state ? state.rev : 0}`;
  }

  function drawProbe() {
    const ctx = canvasCtx;
    ctx.clearRect(0, 0, 1024, 1024);
    if (!probe) return;
    const { x, y } = probe;
    const px = x + 0.5;
    const py = y + 0.5;
    ctx.save();
    ctx.strokeStyle = 'rgba(124,196,255,.9)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(px, py, 14, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(124,196,255,.55)';
    ctx.lineWidth = 1;
    for (let d = 20; d <= 40; d += 10) {
      ctx.beginPath();
      ctx.moveTo(px - d, py); ctx.lineTo(px - d + 6, py);
      ctx.moveTo(px + d - 6, py); ctx.lineTo(px + d, py);
      ctx.moveTo(px, py - d); ctx.lineTo(px, py - d + 6);
      ctx.moveTo(px, py + d - 6); ctx.lineTo(px, py + d);
      ctx.stroke();
    }
    ctx.restore();
  }

  // -------------------------------------------------------------- render UI

  function renderState(next) {
    const prev = state;
    state = next;
    els.pause.disabled = false;

    let connClass = 'pill ok';
    let connText = '在线';
    if (state.paused) { connClass = 'pill warn'; connText = '已暂停写盘'; }
    els.conn.className = connClass;
    els.conn.textContent = connText;
    els.rev.textContent = `版本 ${state.rev}`;

    els.pause.textContent = state.paused ? '恢复写入' : '暂停写盘';
    els.pause.className = state.paused ? 'btn ok' : 'btn';

    const excludedSet = new Set(state.exclusions.map((e) => e.seq));
    const probeSeq = probe ? probe.seq : 0;

    els.frames.innerHTML = '';
    for (const frame of state.frames) {
      const li = document.createElement('li');
      if (excludedSet.has(frame.seq)) li.classList.add('excluded');
      if (frame.seq === probeSeq) li.classList.add('probe');

      const seq = document.createElement('span');
      seq.className = 'seq';
      seq.textContent = `#${String(frame.seq).padStart(2, '0')}`;

      const meta = document.createElement('span');
      meta.className = 'meta';
      const name = document.createElement('span');
      name.textContent = frame.name || `照片 ${frame.seq}`;
      const sub = document.createElement('small');
      const here = frame.seq === (state.writing && state.writing.seq) ? '写入中' : '';
      sub.textContent = [fmtBytes(frame.bytes), excludedSet.has(frame.seq) ? '已剔除' : '', here]
        .filter(Boolean).join(' · ');
      meta.append(name, sub);

      const actions = document.createElement('span');
      if (excludedSet.has(frame.seq)) {
        const tag = document.createElement('span');
        tag.className = 'tag gone';
        tag.textContent = '已剔除';
        actions.append(tag);
      } else {
        const view = document.createElement('button');
        view.className = 'btn';
        view.textContent = '查看';
        view.addEventListener('click', () => {
          paintCoverage(frame.seq);
          toast(`照片 #${frame.seq}：橙色高亮即它作为最亮来源的像素，点画面可查具体点的来源`);
        });
        const excl = document.createElement('button');
        excl.className = 'btn danger';
        excl.textContent = '剔除';
        excl.addEventListener('click', () => excludeFrame(frame.seq));
        actions.append(view, excl);
      }
      li.append(seq, meta, actions);
      els.frames.append(li);
    }
    if (state.frames.length === 0) {
      const li = document.createElement('li');
      li.textContent = '还没有照片，先选择或拖入 PNG。';
      li.style.color = 'var(--muted)';
      els.frames.append(li);
    }

    els.count.textContent = `${state.frozenIndex}/${state.maxFrames} 张，保留 ${state.keptCount} 张`;

    if (state.exclusions.length === 0) {
      els.excl.className = 'excl empty';
      els.excl.textContent = '尚未剔除任何照片';
    } else {
      els.excl.className = 'excl';
      els.excl.textContent = '';
      for (const entry of state.exclusions) {
        const frame = state.frames.find((f) => f.seq === entry.seq);
        const name = frame && frame.name ? frame.name : `照片 ${entry.seq}`;
        const tag = document.createElement('span');
        tag.className = 'tag gone';
        // 文件名来自上传方，一律按文本插入，避免注入
        tag.textContent = `#${entry.seq} ${name}`;
        els.excl.append(tag);
      }
    }

    const exclusions = state.exclusions.map((e) => `#${e.seq}`).join('、') || '无';
    const writing = state.writing;
    const writeText = writing
      ? `#${writing.seq} ${fmtBytes(writing.bytesWritten)} / ${fmtBytes(writing.bytesTotal)}${writing.paused ? '（暂停）' : ''}`
      : '空闲';
    els.stats.innerHTML = `
      <dt>已提交</dt><dd>${state.frozenIndex} 张</dd>
      <dt>下一序号</dt><dd>#${state.nextSeq}</dd>
      <dt>剔除记录</dt><dd>${exclusions}</dd>
      <dt>写盘</dt><dd>${writeText}</dd>
      <dt>磁盘占用</dt><dd>${fmtBytes(state.disk.usedBytes)} / ${fmtBytes(state.disk.limitBytes)}</dd>
    `;

    const ratio = state.disk.limitBytes ? Math.min(1, state.disk.usedBytes / state.disk.limitBytes) : 0;
    els.diskbar.style.width = `${(ratio * 100).toFixed(1)}%`;

    if (writing) {
      els.progress.textContent = state.paused
        ? `写盘已暂停：#${writing.seq} 已写 ${fmtBytes(writing.bytesWritten)}`
        : `正在写入 #${writing.seq}：${fmtBytes(writing.bytesWritten)} / ${fmtBytes(writing.bytesTotal)}`;
    } else if (busy) {
      els.progress.textContent = '正在上传…';
    } else {
      els.progress.textContent = '';
    }

    if (!prev || prev.rev !== state.rev) {
      setStackImage(state.rev);
      els.download.href = `/api/render.png?rev=${state.rev}`;
      if (coverageSeq) paintCoverage(coverageSeq);
    }
    if (probe) renderProbe();
  }

  function highlightProbeRow() {
    if (!probe) return;
    const rows = [...els.frames.children];
    rows.forEach((li) => li.classList.remove('probe'));
    const target = rows.find((li) => li.querySelector('.seq') && li.querySelector('.seq').textContent === `#${String(probe.seq).padStart(2, '0')}`);
    if (target) target.classList.add('probe');
  }

  function renderProbe() {
    if (!probe) {
      els.probe.className = 'probe empty';
      els.probe.textContent = '尚未选择像素';
      return;
    }
    els.probe.className = 'probe';
    const ranking = probe.top
      .map((entry) => {
        const strike = entry.excluded ? ' strike' : '';
        return `<li class="${strike}"><span>#${String(entry.seq).padStart(2, '0')} · 亮度 <span class="v">${entry.value}</span></span><span>${entry.seq === probe.seq ? '当前来源' : ''}</span></li>`;
      })
      .join('');
    els.probe.innerHTML = `
      <div class="big"><span class="value">${probe.value}</span><span class="coord">坐标 (${probe.x}, ${probe.y}) · 来自 #${String(probe.seq).padStart(2, '0')}</span></div>
      <div class="hint small">候选最亮（划掉的是已剔除照片）：</div>
      <ul class="ranking">${ranking || '<li>该点没有可用照片</li>'}</ul>
      <button id="probe-exclude" class="btn danger" type="button">剔除来源照片 #${String(probe.seq).padStart(2, '0')}</button>
    `;
    const button = document.getElementById('probe-exclude');
    if (button) {
      const alreadyExcluded = state && state.exclusions.some((e) => e.seq === probe.seq);
      button.disabled = probe.seq === 0 || alreadyExcluded;
      button.addEventListener('click', () => {
        if (probe && probe.seq) excludeFrame(probe.seq);
      });
    }
  }

  // -------------------------------------------------------------- actions

  async function refresh() {
    try {
      const next = await api('/api/state');
      renderState(next);
    } catch (err) {
      els.conn.className = 'pill bad';
      els.conn.textContent = '连接中断';
    }
  }

  async function excludeFrame(seq) {
    const frame = state && state.frames.find((f) => f.seq === seq);
    const label = frame && frame.name ? `${frame.name}（#${seq}）` : `#${seq}`;
    if (!window.confirm(`确认剔除照片 ${label}？\n全图亮度与来源会按剩余照片重新计算，此操作最多可做两次。`)) {
      return;
    }
    try {
      const next = await api(`/api/frames/${seq}/exclude`, { method: 'POST' });
      renderState(next);
      toast(`已剔除 #${seq}，叠加结果已按剩余照片更新`);
      if (probe) await probeAt(probe.x, probe.y, false);
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function probeAt(x, y, announce = true) {
    try {
      const result = await api(`/api/pixel?x=${x}&y=${y}`);
      probe = result;
      drawProbe();
      renderProbe();
      highlightProbeRow();
      if (announce) toast(`(${x}, ${y}) 最亮 ${result.value}，来自 #${result.seq}`);
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function togglePause() {
    const action = state && state.paused ? 'resume' : 'pause';
    try {
      const next = await api(`/api/${action}`, { method: 'POST' });
      renderState(next);
      toast(action === 'pause' ? '已暂停写盘：伙伴仍可查询与剔除、下载修正版' : '已恢复写入');
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function uploadFiles(files) {
    const list = [...files].filter((f) => f.type === 'image/png' || /\.png$/i.test(f.name));
    if (list.length === 0) {
      toast('只接受 PNG 文件', true);
      return;
    }
    busy = true;
    try {
      for (const file of list) {
        els.progress.textContent = `上传 ${file.name}…`;
        const response = await fetch('/api/frames', {
          method: 'POST',
          headers: { 'content-type': 'image/png', 'x-frame-name': encodeURIComponent(file.name) },
          body: file,
          cache: 'no-store',
        });
        const body = await response.json().catch(() => null);
        if (!response.ok) throw new Error((body && body.error) || `上传失败（${response.status}）`);
        renderState(body);
      }
      toast(`已添加 ${list.length} 张照片`);
    } catch (err) {
      toast(err.message, true);
    } finally {
      busy = false;
      els.progress.textContent = '';
      await refresh();
    }
  }

  // --------------------------------------------------------------- wiring

  els.file.addEventListener('change', () => {
    if (els.file.files && els.file.files.length) uploadFiles(els.file.files);
    els.file.value = '';
  });

  els.pause.addEventListener('click', togglePause);

  els.wrap.addEventListener('dragenter', (event) => {
    event.preventDefault();
    els.wrap.classList.add('dragover');
  });
  els.wrap.addEventListener('dragover', (event) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  els.wrap.addEventListener('dragleave', (event) => {
    if (event.target === els.wrap) els.wrap.classList.remove('dragover');
  });
  els.wrap.addEventListener('drop', (event) => {
    event.preventDefault();
    els.wrap.classList.remove('dragover');
    if (event.dataTransfer.files) uploadFiles(event.dataTransfer.files);
  });

  els.wrap.addEventListener('click', (event) => {
    const rect = els.overlay.getBoundingClientRect();
    const x = Math.floor(((event.clientX - rect.left) / rect.width) * 1024);
    const y = Math.floor(((event.clientY - rect.top) / rect.height) * 1024);
    if (x < 0 || y < 0 || x >= 1024 || y >= 1024) return;
    probeAt(x, y);
  });

  els.stack.addEventListener('error', () => {
    // 版本更新瞬间可能出现旧请求 404，忽略即可
  });

  refresh();
  setInterval(refresh, 1500);
})();
