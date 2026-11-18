/** Natural ordering for PLY sequences selected from disk. No files are uploaded. */
export function groupFiles(files, fallback = 'res8') {
  const groups = {};
  for (const file of files) {
    if (!/\.ply$/i.test(file.name)) continue;
    const path = file.webkitRelativePath || file.name;
    const match = path.match(/(?:^|\/)res(1|2|4|8)(?:\/|$)/i);
    const resolution = match ? `res${match[1]}` : fallback;
    (groups[resolution] ??= []).push({ name: file.name, file });
  }
  for (const frames of Object.values(groups)) {
    frames.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    if (new Set(frames.map((frame) => frame.name)).size !== frames.length) {
      throw new Error('Tên frame trùng trong cùng resolution. Chọn một bộ dữ liệu.');
    }
  }
  return groups;
}

/** Build URLs from the known directory layout, without guessing a manifest schema. */
export function buildRemoteGroups(config, pageUrl) {
  const { firstFrame, lastFrame, padding = 6, resolutions } = config;
  if (
    !Number.isInteger(firstFrame) ||
    !Number.isInteger(lastFrame) ||
    firstFrame < 0 ||
    lastFrame < firstFrame ||
    lastFrame - firstFrame > 9999
  ) {
    throw new Error('Khoảng frame không hợp lệ.');
  }
  if (!resolutions?.length || !resolutions.every((res) => /^[a-zA-Z0-9_-]+$/.test(res))) {
    throw new Error('Danh sách resolution không hợp lệ.');
  }
  const base = new URL(config.baseUrl.replace(/\/?$/, '/'), pageUrl);
  if (!['http:', 'https:'].includes(base.protocol)) throw new Error('Cần URL HTTP/HTTPS.');
  return Object.fromEntries(
    resolutions.map((resolution) => [
      resolution,
      Array.from({ length: lastFrame - firstFrame + 1 }, (_, offset) => {
        const name = String(firstFrame + offset).padStart(padding, '0') + '.ply';
        return { name, url: new URL(`${resolution}/${name}`, base).href };
      }),
    ]),
  );
}

const MB = 1024 * 1024;
const clampNum = (value, fallback, min, max) => {
  const n = Number(value);
  return Math.max(min, Math.min(max, Number.isFinite(n) && n > 0 ? n : fallback));
};
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);
const pct = (a, p) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};

/** CPU-side byte estimate of a Spark SplatMesh (GPU copies are not included). */
function estimateMeshBytes(mesh, fallback = 0) {
  let total = 0;
  const add = (v) => {
    if (v && typeof v === 'object' && ArrayBuffer.isView(v)) total += v.byteLength;
  };
  const packed = mesh?.packedSplats;
  if (packed) {
    add(packed.packedArray);
    for (const v of Object.values(packed.extra || {})) add(v);
  }
  return total || fallback;
}

/**
 * Two decoupled pipelines (download -> SplatMesh init) feeding a memory-budget cache.
 *  - Every job is owned by a token: a stale job can never delete, resolve or reject its replacement.
 *  - Frame priority comes from a direction/loop-aware plan, not from index arithmetic.
 *  - Cache is limited by frame count AND byte budget; displayed / requested / next-two frames are protected.
 *  - Decoding has back-pressure: no mesh is created that the cache has no room for.
 *  - `isDisplayed(mesh)` (optional) reports whether Spark really draws the mesh, so latency is measured, not guessed.
 * PLY frames do not build a spatial LoD tree during playback.
 */
export function initSequence({
  THREE,
  SplatMesh,
  scene,
  fitMesh,
  setNavigation,
  onOpen = () => {},
  onState = () => {},
  isDisplayed = null,
  clock = () => performance.now(),
}) {
  const $ = (id) => document.getElementById(id);
  const root = new THREE.Group();
  scene.add(root);

  let groups = {};
  let resolution = '';
  let index = 0;
  let requestedIndex = 0;
  let current = null;
  let playing = false;
  let switching = false;
  let generation = 0;
  let requestId = 0;
  let needsFit = true;
  let lastStep = 0;
  let lastUiUpdate = 0;
  let error = '';
  let sourceName = '';
  let sourceId = '';
  let contentFps = 0;
  let displayedFps = 0;
  let changes = 0;
  let displayedChanges = 0;
  let sampleStart = clock();
  let direction = 1;
  let plan = new Map(); // frameIndex -> priority (0 = requested, lower = more urgent)
  let pendingDisplay = null;
  let overrides = {};

  // Stage 1: downloaded bytes waiting for init. Stage 2: initialised meshes (hidden until shown).
  const rawBuffers = new Map(); // frameIndex -> { bytes, rec }
  const cache = new Map(); // frameIndex -> { mesh, bytes, gpuPresented }
  const fetchQueue = []; // frameIndex[]
  const decodeQueue = []; // frameIndex[]
  const queuedAt = { fetch: new Map(), decode: new Map() };
  const activeFetches = new Map(); // frameIndex -> job token
  const activeDecodes = new Map(); // frameIndex -> job token
  const waiters = new Map(); // frameIndex -> [{ resolve, reject }]

  // ---- measurements (rolling windows; nothing here is estimated except `cacheBytes`) ----
  const M = {};
  const resetMetrics = () => {
    Object.assign(M, {
      startedAt: clock(),
      loads: [],
      switches: [],
      displayLatency: [],
      intervals: [],
      lastShownAt: 0,
      underruns: 0,
      delayed: 0,
      dropped: 0,
      hits: 0,
      misses: 0,
      evictions: 0,
      aborted: 0,
      errors: 0,
      displayed: 0,
    });
  };
  resetMetrics();
  const keep = (arr, v) => {
    if (!Number.isFinite(v) || v < 0) return;
    arr.push(v);
    if (arr.length > 600) arr.shift();
  };

  const frames = () => groups[resolution] || [];
  const loops = () => Boolean($('seqLoop')?.checked);
  const setting = (name, id, fallback, min, max) =>
    clampNum(overrides[name] ?? $(id)?.value, fallback, min, max);
  const capacity = () => setting('window', 'seqBuffer', 4, 2, 12);
  const targetFps = () => setting('fps', 'seqFPS', 30, 1, 60);
  const fetchConcurrency = () => setting('fetchConcurrency', 'seqFetchConc', 3, 1, 6);
  const decodeConcurrency = () => setting('decodeConcurrency', 'seqDecodeConc', 2, 1, 4);
  const budgetBytes = () => setting('budgetMB', 'seqBudget', 256, 16, 4096) * MB;

  const dispose = (mesh) => {
    if (!mesh) return;
    root.remove(mesh);
    mesh.dispose();
  };
  const priority = (i) => plan.get(i) ?? 99;
  const cacheBytes = () => {
    let total = 0;
    for (const e of cache.values()) total += e.bytes;
    return total;
  };
  const rawBytes = () => {
    let total = 0;
    for (const r of rawBuffers.values()) total += r.bytes.byteLength;
    return total;
  };

  function resolveWaiters(i, value) {
    const list = waiters.get(i);
    if (!list) return;
    waiters.delete(i);
    for (const w of list) w.resolve(value);
  }
  function rejectWaiters(i, err) {
    const list = waiters.get(i);
    if (!list) return;
    waiters.delete(i);
    for (const w of list) w.reject(err);
  }

  /** Which frames matter now, in which order: requested, then along the direction of travel, then one behind. */
  function buildPlan() {
    const next = new Map();
    const count = frames().length;
    if (!count) return next;
    const loop = loops();
    const ahead = Math.min(capacity(), count);
    const at = (offset, sign) => {
      const raw = requestedIndex + sign * offset;
      if (loop) return ((raw % count) + count) % count;
      return raw >= 0 && raw < count ? raw : -1;
    };
    for (let offset = 0; offset < ahead; offset += 1) {
      const i = at(offset, direction);
      if (i < 0) break;
      if (!next.has(i)) next.set(i, offset);
    }
    const behind = at(1, -direction);
    if (behind >= 0 && !next.has(behind) && count > 1) next.set(behind, ahead);
    return next;
  }

  function protectedFrames() {
    const keepSet = new Set([requestedIndex]);
    if (current) keepSet.add(index);
    for (const [i, p] of plan) if (p <= 2) keepSet.add(i);
    return keepSet;
  }

  /** Evict by frame count and byte budget, least useful first; protected frames are never evicted. */
  function evictCache() {
    const protectedSet = protectedFrames();
    const over = () =>
      cache.size > capacity() || cacheBytes() + rawBytes() > budgetBytes();
    while (over()) {
      let victim = -1;
      let worst = -1;
      for (const i of cache.keys()) {
        if (protectedSet.has(i)) continue;
        const rank = plan.has(i) ? plan.get(i) : Number.POSITIVE_INFINITY;
        if (rank > worst) {
          worst = rank;
          victim = i;
        }
      }
      if (victim < 0) break;
      dispose(cache.get(victim).mesh);
      cache.delete(victim);
      M.evictions += 1;
    }
  }

  /** Re-plan for the current position: abort/drop obsolete work, then evict. */
  function trim() {
    plan = buildPlan();
    for (const [i, job] of [...activeFetches]) {
      if (plan.has(i)) continue;
      job.ac.abort();
      activeFetches.delete(i);
      M.aborted += 1;
      resolveWaiters(i, null);
    }
    for (const q of [fetchQueue, decodeQueue]) {
      for (let k = q.length - 1; k >= 0; k -= 1) {
        if (plan.has(q[k])) continue;
        resolveWaiters(q[k], null);
        q.splice(k, 1);
      }
    }
    for (const i of [...rawBuffers.keys()]) if (!plan.has(i)) rawBuffers.delete(i);
    evictCache();
  }

  const sortQueues = () => {
    fetchQueue.sort((a, b) => priority(a) - priority(b));
    decodeQueue.sort((a, b) => priority(a) - priority(b));
  };

  function enqueueDecode(i) {
    if (cache.has(i) || activeDecodes.has(i)) return;
    if (!decodeQueue.includes(i)) {
      decodeQueue.push(i);
      queuedAt.decode.set(i, clock());
    }
    sortQueues();
    pumpQueues();
  }

  function startFetch(i, session) {
    const entry = frames()[i];
    if (!entry) {
      rejectWaiters(i, new Error('Không có frame này.'));
      return;
    }
    const job = { ac: new AbortController() };
    activeFetches.set(i, job);
    const rec = {
      index: i,
      bytes: 0,
      fetchWaitMs: clock() - (queuedAt.fetch.get(i) ?? clock()),
      fetchMs: 0,
      bodyMs: 0,
      initWaitMs: 0,
      initMs: 0,
    };
    queuedAt.fetch.delete(i);
    (async () => {
      const t0 = clock();
      try {
        let bytes;
        if (entry.file) {
          bytes = await entry.file.arrayBuffer();
          rec.bodyMs = clock() - t0;
        } else {
          const response = await fetch(entry.url, { signal: job.ac.signal });
          if (!response.ok) throw new Error(`HTTP ${response.status} — ${entry.url}`);
          rec.fetchMs = clock() - t0; // request -> response headers
          const t1 = clock();
          bytes = await response.arrayBuffer();
          rec.bodyMs = clock() - t1; // body -> ArrayBuffer
        }
        rec.bytes = bytes.byteLength;
        // Aborted, replaced or reset while downloading: drop silently, never touch the new job's state.
        if (session !== generation || activeFetches.get(i) !== job || !plan.has(i)) return;
        rawBuffers.set(i, { bytes, rec });
        enqueueDecode(i);
      } catch (cause) {
        if (session !== generation || activeFetches.get(i) !== job || job.ac.signal.aborted) return;
        M.errors += 1;
        rejectWaiters(i, new Error(`${entry.name}: ${cause.message}`));
      } finally {
        if (activeFetches.get(i) === job) activeFetches.delete(i);
        if (session === generation) pumpQueues();
      }
    })();
  }

  function startDecode(i, session) {
    const raw = rawBuffers.get(i);
    const entry = frames()[i];
    rawBuffers.delete(i);
    const job = {};
    activeDecodes.set(i, job);
    raw.rec.initWaitMs = clock() - (queuedAt.decode.get(i) ?? clock());
    queuedAt.decode.delete(i);
    (async () => {
      const t0 = clock();
      let mesh;
      try {
        mesh = new SplatMesh({ fileBytes: raw.bytes, fileName: entry.name, lod: false });
        await mesh.initialized;
        raw.rec.initMs = clock() - t0;
        if (session !== generation) {
          mesh.dispose();
          return;
        }
        if (!plan.has(i)) {
          // Became obsolete while initialising (a running init cannot be cancelled).
          mesh.dispose();
          resolveWaiters(i, null);
          return;
        }
        mesh.visible = false;
        root.add(mesh);
        cache.set(i, { mesh, bytes: estimateMeshBytes(mesh, raw.rec.bytes), gpuPresented: false });
        M.loads.push(raw.rec);
        if (M.loads.length > 600) M.loads.shift();
        evictCache();
        resolveWaiters(i, cache.get(i) ?? null);
      } catch (cause) {
        if (mesh) mesh.dispose();
        if (session !== generation) return;
        M.errors += 1;
        rejectWaiters(i, new Error(`${entry?.name ?? i}: ${cause.message}`));
      } finally {
        if (activeDecodes.get(i) === job) activeDecodes.delete(i);
        if (session === generation) pumpQueues();
      }
    })();
  }

  function pumpQueues() {
    const session = generation;
    while (activeFetches.size < fetchConcurrency() && fetchQueue.length) {
      const i = fetchQueue.shift();
      if (cache.has(i) || rawBuffers.has(i) || activeFetches.has(i) || activeDecodes.has(i)) continue;
      startFetch(i, session);
    }
    // Back-pressure: only initialise a frame if the cache has room for it (or it is needed right now).
    while (activeDecodes.size < decodeConcurrency() && decodeQueue.length) {
      const i = decodeQueue[0];
      if (!rawBuffers.has(i) || cache.has(i) || activeDecodes.has(i)) {
        decodeQueue.shift();
        continue;
      }
      const room = cache.size + activeDecodes.size < capacity();
      if (!room && !protectedFrames().has(i)) break;
      decodeQueue.shift();
      startDecode(i, session);
    }
  }

  function ensureFrame(i) {
    if (cache.has(i)) return Promise.resolve(cache.get(i));
    const promise = new Promise((resolve, reject) => {
      if (!waiters.has(i)) waiters.set(i, []);
      waiters.get(i).push({ resolve, reject });
    });
    if (rawBuffers.has(i)) {
      enqueueDecode(i);
      return promise;
    }
    if (!activeFetches.has(i) && !activeDecodes.has(i) && !fetchQueue.includes(i)) {
      fetchQueue.push(i);
      queuedAt.fetch.set(i, clock());
    }
    sortQueues();
    pumpQueues();
    return promise;
  }

  function prefetch() {
    trim();
    for (const i of plan.keys()) ensureFrame(i).catch(() => {});
  }

  function state() {
    return {
      sourceId,
      sourceName,
      resolution,
      resolutions: Object.keys(groups),
      index,
      frameName: current ? frames()[index]?.name : '',
      frameCount: frames().length,
      playing,
      switching,
      ready: Boolean(current),
      visible: root.visible,
      buffered: cache.size,
      rawBuffered: rawBuffers.size,
      capacity: capacity(),
      cacheBytes: cacheBytes(),
      downloading: activeFetches.size,
      initializing: activeDecodes.size,
      contentFps,
      displayedFps,
      error,
    };
  }

  function emit() {
    if ($('seqPlay')) $('seqPlay').textContent = playing ? '❚❚ Tạm dừng' : '▶ Phát';
    if ($('seqFrame')) {
      $('seqFrame').textContent = current
        ? `${index + 1}/${frames().length} · ${frames()[index].name}`
        : frames().length
          ? `${frames().length} frame · đang chờ`
          : 'Chưa có chuỗi';
    }
    if ($('seqStats')) {
      const shown = isDisplayed ? ` · hiển thị ${displayedFps.toFixed(1)} fps` : '';
      $('seqStats').textContent =
        `Buffer ${cache.size}/${capacity()} (thô ${rawBuffers.size}) · ${(cacheBytes() / MB).toFixed(0)} MB · ` +
        `tải ${activeFetches.size}+${fetchQueue.length} · init ${activeDecodes.size}+${decodeQueue.length} · ` +
        `nội dung ${contentFps.toFixed(1)} fps${shown} · ` +
        `fetch ${mean(M.loads.map((l) => l.fetchMs + l.bodyMs)).toFixed(0)}ms init ${mean(M.loads.map((l) => l.initMs)).toFixed(0)}ms`;
    }
    onState(state());
  }

  function pause() {
    playing = false;
    contentFps = 0;
    displayedFps = 0;
    M.lastShownAt = 0; // a pause is not a delayed frame
    emit();
  }

  function reset(keepPlaying = false) {
    generation += 1;
    requestId += 1;
    for (const job of activeFetches.values()) {
      job.ac.abort();
      M.aborted += 1;
    }
    activeFetches.clear();
    activeDecodes.clear();
    fetchQueue.length = 0;
    decodeQueue.length = 0;
    queuedAt.fetch.clear();
    queuedAt.decode.clear();
    rawBuffers.clear();
    for (const i of [...waiters.keys()]) resolveWaiters(i, null);
    for (const e of cache.values()) dispose(e.mesh);
    cache.clear();
    plan = new Map();
    pendingDisplay = null;
    current = null;
    switching = false;
    playing = keepPlaying;
    needsFit = true;
    error = '';
    changes = 0;
    displayedChanges = 0;
    contentFps = 0;
    displayedFps = 0;
    direction = 1;
    M.lastShownAt = 0;
    sampleStart = clock();
  }

  async function showFrame(frameIndex, source = 'user') {
    const session = generation;
    const ticket = ++requestId;
    const requestedAt = clock();
    const hit = cache.has(frameIndex);
    if (hit) M.hits += 1;
    else M.misses += 1;

    const count = frames().length;
    if (count > 1 && frameIndex !== requestedIndex) {
      if (loops() && frameIndex === (requestedIndex + 1) % count) direction = 1;
      else if (loops() && frameIndex === (requestedIndex - 1 + count) % count) direction = -1;
      else direction = frameIndex > requestedIndex ? 1 : -1;
    }
    requestedIndex = frameIndex;
    switching = true;
    error = '';
    if ($('seqStatus')) $('seqStatus').textContent = `Đang chuẩn bị ${frames()[frameIndex]?.name}…`;
    prefetch();
    emit();

    try {
      const entry = await ensureFrame(frameIndex);
      if (session !== generation || ticket !== requestId || !entry) return false;
      const shownAt = clock();
      // The previous frame stays visible until this point: no blank frame in between.
      if (current && current !== entry.mesh) current.visible = false;
      current = entry.mesh;
      current.visible = true;
      entry.gpuPresented = true;
      index = frameIndex;
      root.rotation.x = THREE.MathUtils.degToRad(Number($('seqRotation')?.value) || 0);
      if (needsFit) {
        setNavigation('orbit');
        fitMesh(entry.mesh);
        needsFit = false;
      }
      if ($('seqSeek')) $('seqSeek').value = index;

      const period = 1000 / targetFps();
      if (source === 'playback') {
        // Advance the schedule by exactly one period (no drift); resync only after a long stall.
        lastStep = shownAt - (lastStep + period) > period ? shownAt : lastStep + period;
        if (M.lastShownAt) {
          const interval = shownAt - M.lastShownAt;
          keep(M.intervals, interval);
          if (interval > period * 1.5) {
            M.delayed += 1;
            M.dropped += Math.max(0, Math.round(interval / period) - 1);
          }
        }
        M.lastShownAt = shownAt;
      } else {
        lastStep = shownAt;
        M.lastShownAt = 0;
      }
      keep(M.switches, shownAt - requestedAt);
      pendingDisplay = isDisplayed ? { mesh: entry.mesh, since: shownAt } : null;
      changes += 1;
      if ($('seqStatus')) $('seqStatus').textContent = `${resolution} · ${frames().length} frame · sẵn sàng`;
      prefetch();
      return true;
    } catch (cause) {
      if (session === generation && ticket === requestId) {
        error = cause.message;
        playing = false;
        if ($('seqStatus')) $('seqStatus').textContent = `Lỗi: ${error} — nhấn Phát để thử lại.`;
      }
      return false;
    } finally {
      if (session === generation && ticket === requestId) {
        switching = false;
        emit();
      }
    }
  }

  function updateResolutionOptions() {
    if (!$('seqResolution')) return;
    $('seqResolution').replaceChildren();
    for (const key of Object.keys(groups).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))) {
      const option = document.createElement('option');
      option.value = key;
      option.textContent = `${key} · ${groups[key].length} frame`;
      $('seqResolution').append(option);
    }
    $('seqResolution').value = resolution;
    if ($('seqSeek')) $('seqSeek').max = Math.max(0, frames().length - 1);
  }

  function selectResolution(value) {
    if (!groups[value]?.length) return Promise.resolve(false);
    const frameName = frames()[index]?.name;
    const wasPlaying = playing;
    const hadCamera = Boolean(current) && !needsFit;
    reset(wasPlaying);
    resolution = value;
    index = Math.max(0, frames().findIndex((frame) => frame.name === frameName));
    requestedIndex = index;
    needsFit = !hadCamera;
    updateResolutionOptions();
    return showFrame(index);
  }

  function install(nextGroups, options = {}) {
    if (!Object.keys(nextGroups).length) throw new Error('Không tìm thấy file PLY.');
    reset(Boolean(options.autoplay));
    groups = nextGroups;
    sourceId = options.id || '';
    sourceName = options.name || 'Chuỗi PLY của bạn';
    resolution = groups[options.resolution] ? options.resolution : groups.res8 ? 'res8' : Object.keys(groups)[0];
    index = 0;
    requestedIndex = 0;
    root.visible = true;
    if (options.rotationX !== undefined && $('seqRotation')) $('seqRotation').value = options.rotationX;
    if (options.fps !== undefined && $('seqFPS')) $('seqFPS').value = options.fps;
    updateResolutionOptions();
    onOpen({ id: sourceId, name: sourceName });
    return showFrame(0);
  }

  function loadRemote(config, options = {}) {
    const next = buildRemoteGroups(config, location.href);
    if ($('seqBase')) $('seqBase').value = config.baseUrl;
    if ($('seqStart')) $('seqStart').value = config.firstFrame;
    if ($('seqEnd')) $('seqEnd').value = config.lastFrame;
    return install(next, {
      resolution: config.defaultResolution,
      fps: config.fps,
      rotationX: config.rotationX,
      ...options,
    });
  }

  function togglePlayback() {
    if (!frames().length) {
      if ($('seqStatus')) $('seqStatus').textContent = 'Chọn scene Redandblack hoặc mở một chuỗi PLY.';
      return;
    }
    if (playing) {
      pause();
      return;
    }
    if (!root.visible) {
      root.visible = true;
      onOpen({ id: sourceId, name: sourceName });
    }
    playing = true;
    lastStep = clock();
    sampleStart = lastStep;
    changes = 0;
    displayedChanges = 0;
    M.lastShownAt = 0;
    if (!current || error) showFrame(requestedIndex);
    else prefetch();
    emit();
  }

  function clear() {
    reset();
    groups = {};
    resolution = '';
    sourceId = '';
    sourceName = '';
    index = 0;
    requestedIndex = 0;
    updateResolutionOptions();
    if ($('seqSeek')) $('seqSeek').value = 0;
    if ($('seqStatus')) $('seqStatus').textContent = 'Đã đóng chuỗi PLY.';
    emit();
  }

  const bind = (id, prop, fn) => {
    const node = $(id);
    if (node) node[prop] = fn;
  };
  bind('seqFolder', 'onchange', (event) => {
    try {
      install(groupFiles([...event.target.files]), { name: 'Chuỗi PLY từ thư mục' });
    } catch (cause) {
      if ($('seqStatus')) $('seqStatus').textContent = cause.message;
    }
    event.target.value = '';
  });
  bind('seqFiles', 'onchange', (event) => {
    try {
      const added = groupFiles([...event.target.files], $('seqAssign')?.value);
      if (!Object.keys(added).length) throw new Error('Chưa chọn file PLY.');
      install({ ...groups, ...added }, { resolution: $('seqAssign')?.value });
    } catch (cause) {
      if ($('seqStatus')) $('seqStatus').textContent = cause.message;
    }
    event.target.value = '';
  });
  bind('seqRemote', 'onclick', () => {
    try {
      loadRemote(
        {
          baseUrl: $('seqBase').value,
          firstFrame: Number($('seqStart').value),
          lastFrame: Number($('seqEnd').value),
          resolutions: ['res1', 'res2', 'res4', 'res8'],
          defaultResolution: 'res8',
        },
        { name: 'Chuỗi PLY từ URL' },
      );
    } catch (cause) {
      if ($('seqStatus')) $('seqStatus').textContent = cause.message;
    }
  });
  bind('seqResolution', 'onchange', () => selectResolution($('seqResolution').value));
  bind('seqPlay', 'onclick', togglePlayback);
  bind('seqSeek', 'oninput', () => {
    pause();
    if (frames().length) showFrame(Math.min(frames().length - 1, Number($('seqSeek').value)), 'seek');
  });
  bind('seqRotation', 'onchange', () => {
    root.rotation.x = THREE.MathUtils.degToRad(Number($('seqRotation').value) || 0);
  });
  bind('seqFit', 'onclick', () => {
    if (current) {
      setNavigation('orbit');
      fitMesh(current);
    }
  });
  const replan = () => {
    if (frames().length) prefetch();
  };
  for (const id of ['seqBuffer', 'seqLoop', 'seqFetchConc', 'seqDecodeConc', 'seqBudget']) bind(id, 'onchange', replan);
  bind('seqClear', 'onclick', clear);

  function tick(now) {
    if (pendingDisplay && isDisplayed(pendingDisplay.mesh)) {
      keep(M.displayLatency, now - pendingDisplay.since);
      M.displayed += 1;
      displayedChanges += 1;
      pendingDisplay = null;
    }
    if (playing && !switching && current && now - lastStep >= 1000 / targetFps()) {
      let next = index + 1;
      if (next >= frames().length) {
        if (!loops()) {
          pause();
          return;
        }
        next = 0;
      }
      if (!cache.has(next)) M.underruns += 1; // not ready when it was due
      showFrame(next, 'playback');
    }
    if (now - sampleStart >= 1000) {
      contentFps = playing ? (changes * 1000) / (now - sampleStart) : 0;
      displayedFps = playing ? (displayedChanges * 1000) / (now - sampleStart) : 0;
      changes = 0;
      displayedChanges = 0;
      sampleStart = now;
    }
    if (now - lastUiUpdate >= 250) {
      emit();
      lastUiUpdate = now;
    }
  }

  const stat = (a) => ({ n: a.length, mean: mean(a), p50: pct(a, 50), p95: pct(a, 95), max: a.length ? Math.max(...a) : 0 });
  function report() {
    const lookups = M.hits + M.misses;
    return {
      elapsedSeconds: (clock() - M.startedAt) / 1000,
      resolution,
      targetFps: targetFps(),
      config: {
        window: capacity(),
        fetchConcurrency: fetchConcurrency(),
        decodeConcurrency: decodeConcurrency(),
        budgetMB: budgetBytes() / MB,
      },
      framesLoaded: M.loads.length,
      downloadedBytes: M.loads.reduce((s, l) => s + l.bytes, 0),
      fetchMs: stat(M.loads.map((l) => l.fetchMs)),
      bodyMs: stat(M.loads.map((l) => l.bodyMs)),
      initMs: stat(M.loads.map((l) => l.initMs)),
      fetchQueueWaitMs: stat(M.loads.map((l) => l.fetchWaitMs)),
      initQueueWaitMs: stat(M.loads.map((l) => l.initWaitMs)),
      switchLatencyMs: stat(M.switches),
      displayLatencyMs: stat(M.displayLatency),
      contentFps: { mean: M.intervals.length ? 1000 / mean(M.intervals) : 0 },
      delayedFrames: M.delayed,
      droppedFrames: M.dropped,
      bufferUnderruns: M.underruns,
      cache: { frames: cache.size, bytes: cacheBytes(), hits: M.hits, misses: M.misses, hitRate: lookups ? M.hits / lookups : 0, evictions: M.evictions },
      abortedFetches: M.aborted,
      errors: M.errors,
    };
  }

  return {
    tick,
    pause,
    clear,
    loadRemote,
    selectResolution,
    togglePlayback,
    state,
    /** Override UI settings programmatically: window, fps, fetchConcurrency, decodeConcurrency, budgetMB. */
    configure(next) {
      overrides = { ...overrides, ...next };
      replan();
    },
    resetMetrics,
    report,
    deactivate() {
      reset();
      root.visible = false;
      emit();
    },
    metrics() {
      const r = report();
      return {
        content_fps: contentFps,
        displayed_fps: displayedFps,
        sequence_resolution: resolution,
        sequence_frame: index,
        buffered_frames: cache.size,
        raw_buffered_frames: rawBuffers.size,
        cache_mb: +(cacheBytes() / MB).toFixed(1),
        cache_hit_rate: +r.cache.hitRate.toFixed(3),
        avg_fetch_ms: +(r.fetchMs.mean + r.bodyMs.mean).toFixed(1),
        avg_init_ms: +r.initMs.mean.toFixed(1),
        avg_switch_ms: +r.switchLatencyMs.mean.toFixed(1),
        p95_display_ms: +r.displayLatencyMs.p95.toFixed(1),
        underruns: r.bufferUnderruns,
        dropped_frames: r.droppedFrames,
        aborted_fetches: r.abortedFetches,
      };
    },
  };
}