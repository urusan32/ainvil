// A fake ComfyUI server inside the page, installed before Ainvil's script runs (Playwright add_init_script).
// window.__fakeComfyConfig = {base, objectInfo, msPerStep} must be set first.
//
// It answers fetch() and WebSocket connections to `base` and leaves every other URL alone. The API is the part
// Ainvil uses: system_stats, object_info, prompt (with ComfyUI-style validation errors), queue, interrupt, history,
// view, upload/image and upload/mask, and the WebSocket's status / executing / progress messages and binary
// preview frames. Prompts run one at a time; a small executor computes the images for the node types Ainvil's
// workflows use (load, scale, model upscale, encode/sample/decode, repeat, composite, save), so sizes, batches,
// seeds and paste-back can be checked. KSampler takes msPerStep per step (per 512×512 image) and draws a seeded
// pattern instead of a picture. Its state is lost when the page reloads.
(() => {
  const CFG = window.__fakeComfyConfig;
  if (!CFG || window.__fake) return;
  const BASE = new URL(CFG.base);
  const OI = CFG.objectInfo;
  const realFetch = window.fetch.bind(window);
  const RealWebSocket = window.WebSocket;

  const F = window.__fake = {
    files: new Map(),     // "type/subfolder/filename" -> Blob
    queue: [],            // pending items
    running: null,
    history: {},          // prompt id -> entry (insertion order = run order)
    number: 0,
    counters: {},
    sockets: new Set(),
    prompts: [],          // every accepted prompt, for the tests
    queuedIds: () => [F.running, ...F.queue].filter(Boolean).map((it) => it.id),
    has: (type, subfolder, filename) => F.files.has(key(type, subfolder, filename)),
  };
  const key = (type, subfolder, filename) => `${type || 'output'}/${subfolder || ''}/${filename}`;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- HTTP ----------
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
  const notFound = () => new Response('404: Not Found', { status: 404, headers: { 'Content-Type': 'text/plain' } });

  window.fetch = async function (input, init = {}) {
    const req = input instanceof Request ? input : null;
    const url = new URL(req ? req.url : String(input), location.href);
    if (url.origin !== BASE.origin || !url.pathname.startsWith(BASE.pathname)) return realFetch(input, init);
    await sleep(0);
    const method = (init.method || req?.method || 'GET').toUpperCase();
    const path = url.pathname.slice(BASE.pathname.length).replace(/^\/+/, '');
    try {
      return await route(method, path, url.searchParams, init.body ?? null);
    } catch (e) {
      console.error('fake ComfyUI:', e);
      return json({ error: String(e?.message || e) }, 500);
    }
  };

  async function route(method, path, q, body) {
    const data = () => (typeof body === 'string' ? JSON.parse(body || '{}') : {});
    if (method === 'GET' && path === 'system_stats') {
      return json({
        system: { os: 'linux', comfyui_version: 'fake', python_version: '3', embedded_python: false,
          argv: ['main.py', '--preview-method', 'auto', '--enable-cors-header'] },
        devices: [],
      });
    }
    if (method === 'GET' && path === 'object_info') return json(OI);
    if (method === 'GET' && path === 'queue') {
      return json({ queue_running: F.running ? [F.running.tuple] : [], queue_pending: F.queue.map((it) => it.tuple) });
    }
    if (method === 'POST' && path === 'queue') {
      const d = data();
      if (d.clear) F.queue.length = 0;
      for (const id of d.delete || []) {
        const i = F.queue.findIndex((it) => it.id === id);
        if (i >= 0) F.queue.splice(i, 1);
      }
      broadcastStatus();
      return json({});
    }
    if (method === 'POST' && path === 'interrupt') {
      const id = data().prompt_id;
      if (F.running && (!id || F.running.id === id)) F.running.interrupted = true;
      return json({});
    }
    if (method === 'POST' && path === 'prompt') return queuePrompt(data());
    if (method === 'GET' && path === 'history') {
      const max = Number(q.get('max_items')) || Infinity;
      return json(Object.fromEntries(Object.entries(F.history).slice(-max)));
    }
    if (method === 'GET' && path.startsWith('history/')) {
      const id = decodeURIComponent(path.slice('history/'.length));
      return json(F.history[id] ? { [id]: F.history[id] } : {});
    }
    if (method === 'GET' && path === 'view') {
      const blob = F.files.get(key(q.get('type'), q.get('subfolder'), q.get('filename')));
      return blob ? new Response(blob, { headers: { 'Content-Type': blob.type || 'image/png' } }) : notFound();
    }
    if (method === 'POST' && (path === 'upload/image' || path === 'upload/mask')) return upload(path, body);
    return notFound();
  }

  async function upload(path, fd) {
    const file = fd.get('image'), type = fd.get('type') || 'input', subfolder = fd.get('subfolder') || '';
    let blob = file;
    if (path === 'upload/mask') {
      // Like ComfyUI: the original image with the mask's alpha channel.
      const ref = JSON.parse(fd.get('original_ref'));
      const orig = F.files.get(key(ref.type || 'input', ref.subfolder, ref.filename));
      if (!orig) return notFound();
      const img = await decode(orig), mask = await decode(file);
      const m = resize(mask, img.width, img.height);
      for (let i = 3; i < img.data.length; i += 4) img.data[i] = m.data[i];
      blob = await encode(img);
    }
    F.files.set(key(type, subfolder, file.name), blob);
    return json({ name: file.name, subfolder, type });
  }

  // ---------- prompts ----------
  function specInputs(spec, sec) {
    const defs = spec?.input?.[sec] || {};
    return (spec?.input_order?.[sec] || Object.keys(defs)).filter((n) => defs[n]).map((n) => [n, defs[n]]);
  }
  function comboOptions(s) {
    if (Array.isArray(s?.[0])) return s[0];
    if (s?.[0] === 'COMBO') return s[1]?.options || [];
    return null;
  }

  function validate(prompt) {
    const nodeErrors = {};
    let outputs = 0;
    for (const [id, n] of Object.entries(prompt)) {
      const spec = OI[n?.class_type];
      if (!spec) {
        return { error: { type: 'invalid_prompt', message: `Cannot execute because node ${n?.class_type} does not exist.`, details: `Node ID '#${id}'`, extra_info: {} }, node_errors: {} };
      }
      if (spec.output_node) outputs++;
      const errors = [];
      for (const [name, s] of specInputs(spec, 'required')) {
        const v = n.inputs?.[name];
        if (v === undefined) { errors.push({ type: 'required_input_missing', message: 'Required input is missing', details: name }); continue; }
        if (Array.isArray(v)) {
          if (!prompt[v[0]]) errors.push({ type: 'bad_linked_input', message: 'Bad linked input, must be a length-2 list of [node_id, slot_index]', details: `${name}, ${JSON.stringify(v)}` });
          continue;
        }
        if (n.class_type === 'LoadImage' && name === 'image') {
          const [sub, file] = splitRef(v);
          if (!F.has('input', sub, file)) errors.push({ type: 'custom_validation_failed', message: 'Custom validation failed for node', details: `image - Invalid image file: ${v}` });
          continue;
        }
        const opts = comboOptions(s);
        if (opts && !opts.includes(v)) {
          errors.push({ type: 'value_not_in_list', message: 'Value not in list', details: `${name}: '${v}' not in ${JSON.stringify(opts).slice(0, 200)}` });
        }
      }
      if (errors.length) nodeErrors[id] = { errors, dependent_outputs: [], class_type: n.class_type };
    }
    if (!outputs) return { error: { type: 'prompt_no_outputs', message: 'Prompt has no outputs', details: '', extra_info: {} }, node_errors: {} };
    if (Object.keys(nodeErrors).length) {
      return { error: { type: 'prompt_outputs_failed_validation', message: 'Prompt outputs failed validation', details: '', extra_info: {} }, node_errors: nodeErrors };
    }
    return null;
  }

  function queuePrompt({ prompt, client_id, extra_data }) {
    const err = validate(prompt || {});
    if (err) return json(err, 400);
    const id = crypto.randomUUID(), number = F.number++;
    const outputs = Object.keys(prompt).filter((k) => OI[prompt[k].class_type].output_node);
    const extra = { ...(extra_data || {}), client_id, create_time: Date.now() };
    const item = { id, number, prompt, tuple: [number, id, prompt, extra, outputs], interrupted: false };
    F.prompts.push(prompt);
    F.queue.push(item);
    broadcastStatus();
    setTimeout(pump, 0);
    return json({ prompt_id: id, number, node_errors: {} });
  }

  function pump() {
    if (F.running || !F.queue.length) return;
    const item = F.running = F.queue.shift();
    broadcastStatus();
    run(item).finally(() => {
      F.running = null;
      broadcastStatus();
      setTimeout(pump, 0);
    });
  }

  class Interrupted extends Error {}
  class NodeError extends Error {
    constructor(node, type, message) { super(message); this.node = node; this.type = type; }
  }

  async function run(item) {
    const pid = item.id, messages = [];
    const note = (type, d) => { const m = { ...d, prompt_id: pid, timestamp: Date.now() }; messages.push([type, m]); send(type, m); };
    note('execution_start', {});
    send('execution_cached', { nodes: [], prompt_id: pid });
    const outputs = {}, cache = new Map();
    const ctx = { item, outputs };
    const evalNode = async (id) => {
      if (cache.has(id)) return cache.get(id);
      const n = item.prompt[id];
      const inputs = {};
      for (const [k, v] of Object.entries(n.inputs || {})) inputs[k] = Array.isArray(v) && item.prompt[v[0]] ? (await evalNode(String(v[0])))[v[1]] : v;
      if (item.interrupted) throw new Interrupted();
      send('executing', { node: id, display_node: id, prompt_id: pid });
      const impl = NODES[n.class_type] || passThrough;
      let out;
      try { out = await impl(inputs, { ...ctx, id, node: n }); }
      catch (e) { if (e instanceof Interrupted) throw e; throw new NodeError(id, n.class_type, String(e?.message || e)); }
      cache.set(id, out);
      return out;
    };
    try {
      for (const id of item.tuple[4]) await evalNode(id);
      note('execution_success', {});
      F.history[pid] = { prompt: item.tuple, outputs, status: { status_str: 'success', completed: true, messages }, meta: {} };
    } catch (e) {
      if (e instanceof Interrupted) note('execution_interrupted', { node_id: null, node_type: null, executed: [] });
      else note('execution_error', { node_id: e.node, node_type: e.type, exception_message: e.message, exception_type: 'Exception', traceback: [] });
      F.history[pid] = { prompt: item.tuple, outputs: {}, status: { status_str: 'error', completed: false, messages }, meta: {} };
    }
    send('executing', { node: null, prompt_id: pid });
  }

  // ---------- images ----------
  // IMAGE = array of ImageData (a batch); MASK = array of {width, height, data: Float32Array} (1 = masked);
  // LATENT = {width, height, count, images?, mask?, out?}; models, CLIP, VAE and conditioning are plain tokens.
  const canvas = (w, h) => new OffscreenCanvas(w, h);
  async function decode(blob) {
    const bmp = await createImageBitmap(blob);
    const c = canvas(bmp.width, bmp.height), g = c.getContext('2d');
    g.drawImage(bmp, 0, 0);
    return g.getImageData(0, 0, bmp.width, bmp.height);
  }
  function toCanvas(img) {
    const c = canvas(img.width, img.height);
    c.getContext('2d').putImageData(img, 0, 0);
    return c;
  }
  function resize(img, w, h) {
    if (img.width === w && img.height === h) return new ImageData(new Uint8ClampedArray(img.data), w, h);
    const c = canvas(w, h), g = c.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(toCanvas(img), 0, 0, w, h);
    return g.getImageData(0, 0, w, h);
  }
  function crop(img, x, y, w, h) {
    const c = canvas(w, h), g = c.getContext('2d');
    g.drawImage(toCanvas(img), x, y, w, h, 0, 0, w, h);
    return g.getImageData(0, 0, w, h);
  }
  function resizeMask(m, w, h) {
    if (m.width === w && m.height === h) return m;
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      out[y * w + x] = m.data[Math.min(m.height - 1, Math.floor((y + 0.5) * m.height / h)) * m.width + Math.min(m.width - 1, Math.floor((x + 0.5) * m.width / w))];
    }
    return { width: w, height: h, data: out };
  }

  const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc32 = (bytes) => { let c = 0xffffffff; for (const b of bytes) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  // A PNG with tEXt chunks (key -> text), like the "prompt" and "workflow" ComfyUI's SaveImage writes.
  async function encode(img, text = {}) {
    const png = new Uint8Array(await (await toCanvas(img).convertToBlob({ type: 'image/png' })).arrayBuffer());
    const chunks = [];
    for (const [k, v] of Object.entries(text)) {
      const body = new TextEncoder().encode(k + '\0' + v);
      const typed = new Uint8Array(4 + body.length);
      typed.set([116, 69, 88, 116]);  // "tEXt"
      typed.set(body, 4);
      const chunk = new Uint8Array(8 + body.length + 4), dv = new DataView(chunk.buffer);
      dv.setUint32(0, body.length);
      chunk.set(typed, 4);
      dv.setUint32(8 + body.length, crc32(typed));
      chunks.push(chunk);
    }
    return new Blob([png.slice(0, 33), ...chunks, png.slice(33)], { type: 'image/png' });
  }

  // A seeded test pattern: a color from the seed, with a contrasting checkerboard.
  function pattern(w, h, seed) {
    let s = (Number(seed) >>> 0) ^ 0x9e3779b9;
    const rnd = () => { s = Math.imul(s ^ (s >>> 15), 0x2c1b3c6d); s ^= s + Math.imul(s ^ (s >>> 7), 0x297a2d39); return ((s ^ (s >>> 14)) >>> 0) / 4294967296; };
    const c = [rnd() * 255, rnd() * 255, rnd() * 255];
    const img = new ImageData(w, h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4, on = ((x >> 3) + (y >> 3)) & 1;
      for (let k = 0; k < 3; k++) img.data[i + k] = on ? 255 - c[k] : c[k];
      img.data[i + 3] = 255;
    }
    return img;
  }

  const snap8 = (v) => Math.max(8, Math.floor(v / 8) * 8);
  const passThrough = (i) => [Object.values(i).find((v) => typeof v === 'object') ?? null];
  // "4x_foolhardy_Remacri.pth" = 4, "OmniSR_X2_DIV2K.safetensors" = 2.
  const modelScale = (name) => Number((/(?:^|\/)(\d)x[_-]/i.exec(name) || /[_-]x(\d)[_.-]/i.exec(name) || [0, 2])[1]);
  function splitRef(v) {
    const s = String(v).replace(/ \[(input|output|temp)\]$/, '');
    const i = s.lastIndexOf('/');
    return i < 0 ? ['', s] : [s.slice(0, i), s.slice(i + 1)];
  }
  function scaleImage(img, method, width, height, cropMode) {
    let w = Number(width), h = Number(height);
    if (!w && !h) return img;
    if (!w) w = Math.max(1, Math.round(img.width * h / img.height));
    if (!h) h = Math.max(1, Math.round(img.height * w / img.width));
    if (cropMode === 'center') {
      const old = img.width / img.height, want = w / h;
      if (old > want) { const cw = Math.round(img.height * want); img = crop(img, Math.floor((img.width - cw) / 2), 0, cw, img.height); }
      else if (old < want) { const ch = Math.round(img.width / want); img = crop(img, 0, Math.floor((img.height - ch) / 2), img.width, ch); }
    }
    return resize(img, w, h);
  }
  const repeat = (list, n) => Array.from({ length: list.length * n }, (_, i) => list[i % list.length]);

  async function sample(i, ctx) {
    const lat = i.latent_image, steps = Math.max(1, Number(i.steps) || 1);
    const area = (lat.width * lat.height * lat.count) / (512 * 512);
    const perStep = (CFG.msPerStep ?? 40) * Math.max(0.1, area);
    const preview = await encode(pattern(64, 64, i.seed));
    for (let s = 1; s <= steps; s++) {
      await sleep(perStep);
      if (ctx.item.interrupted) throw new Interrupted();
      send('progress', { value: s, max: steps, prompt_id: ctx.item.id, node: ctx.id });
      sendBinary(new Blob([new Uint8Array([0, 0, 0, 1, 0, 0, 0, 2]), preview]));
    }
    const denoise = i.denoise == null ? 1 : Number(i.denoise);
    const out = [];
    for (let b = 0; b < lat.count; b++) {
      const gen = pattern(lat.width, lat.height, Number(i.seed) + b);
      const src = lat.images?.[b % lat.images.length];
      const m = lat.mask && resizeMask(lat.mask[b % lat.mask.length], lat.width, lat.height);
      if (src && (denoise < 1 || m)) {
        const s = resize(src, lat.width, lat.height);
        for (let p = 0, q = 0; p < gen.data.length; p += 4, q++) {
          const t = m ? m.data[q] : denoise;
          for (let k = 0; k < 3; k++) gen.data[p + k] = s.data[p + k] * (1 - t) + gen.data[p + k] * t;
        }
      }
      out.push(gen);
    }
    return [{ ...lat, out }];
  }

  async function save(i, ctx, temp) {
    const prefix = temp ? `ComfyUI_temp_${ctx.item.id.slice(0, 5)}` : String(i.filename_prefix ?? 'ComfyUI');
    const cut = prefix.lastIndexOf('/');
    const subfolder = temp || cut < 0 ? '' : prefix.slice(0, cut), base = cut < 0 || temp ? prefix : prefix.slice(cut + 1);
    const type = temp ? 'temp' : 'output', images = [];
    const extra = ctx.item.tuple[3];
    const text = { prompt: JSON.stringify(ctx.item.prompt) };
    if (extra.extra_pnginfo?.workflow) text.workflow = JSON.stringify(extra.extra_pnginfo.workflow);
    for (const img of i.images) {
      const ck = type + '/' + subfolder + '/' + base;
      const n = F.counters[ck] = (F.counters[ck] || 0) + 1;
      const filename = `${base}_${String(n).padStart(5, '0')}_.png`;
      F.files.set(key(type, subfolder, filename), await encode(img, temp ? {} : text));
      images.push({ filename, subfolder, type });
    }
    ctx.outputs[ctx.id] = { images };
    send('executed', { node: ctx.id, display_node: ctx.id, output: { images }, prompt_id: ctx.item.id });
    return [];
  }

  const NODES = {
    UNETLoader: (i) => [{ model: i.unet_name }],
    CheckpointLoaderSimple: (i) => [{ model: i.ckpt_name }, { clip: true }, { vae: true }],
    CLIPLoader: (i) => [{ clip: i.clip_name }],
    VAELoader: (i) => [{ vae: i.vae_name }],
    UpscaleModelLoader: (i) => [{ scale: modelScale(i.model_name) }],
    LoraLoaderModelOnly: (i) => [i.model],
    LoraLoader: (i) => [i.model, i.clip],
    CADS: (i) => [i.model],
    SkipLayerGuidanceDiTSimple: (i) => [i.model],
    ComfySwitchNode: (i) => [i.switch ? i.on_true : i.on_false],
    CLIPTextEncode: (i) => [{ text: i.text }],
    EmptyLatentImage: (i) => [{ width: snap8(i.width), height: snap8(i.height), count: Number(i.batch_size) || 1 }],
    EmptyFlux2LatentImage: (i) => NODES.EmptyLatentImage(i),
    EmptySD3LatentImage: (i) => NODES.EmptyLatentImage(i),
    EmptyImage: (i) => {
      const img = new ImageData(Number(i.width), Number(i.height));
      for (let p = 0; p < img.data.length; p += 4) img.data.set([(i.color >> 16) & 255, (i.color >> 8) & 255, i.color & 255, 255], p);
      return [repeat([img], Number(i.batch_size) || 1)];
    },
    LoadImage: async (i) => {
      const [sub, file] = splitRef(i.image);
      const blob = F.files.get(key('input', sub, file));
      if (!blob) throw new Error(`Invalid image file: ${i.image}`);
      const img = await decode(blob);
      const mask = new Float32Array(img.width * img.height);
      for (let p = 0, q = 0; q < mask.length; p += 4, q++) { mask[q] = 1 - img.data[p + 3] / 255; img.data[p + 3] = 255; }
      return [[img], [{ width: img.width, height: img.height, data: mask }]];
    },
    ImageScale: (i) => [i.image.map((im) => scaleImage(im, i.upscale_method, i.width, i.height, i.crop))],
    ImageUpscaleWithModel: (i) => [i.image.map((im) => resize(im, im.width * i.upscale_model.scale, im.height * i.upscale_model.scale))],
    RepeatImageBatch: (i) => [repeat(i.image, Number(i.amount) || 1)],
    VAEEncode: (i) => [{ width: snap8(i.pixels[0].width), height: snap8(i.pixels[0].height), count: i.pixels.length, images: i.pixels }],
    InpaintModelConditioning: (i) => [i.positive, i.negative, {
      width: snap8(i.pixels[0].width), height: snap8(i.pixels[0].height), count: i.pixels.length, images: i.pixels,
      mask: i.noise_mask === false ? undefined : i.mask,
    }],
    SetLatentNoiseMask: (i) => [{ ...i.samples, mask: i.mask }],
    RepeatLatentBatch: (i) => {
      const n = Number(i.amount) || 1, s = i.samples;
      return [{ ...s, count: s.count * n, images: s.images && repeat(s.images, n), mask: s.mask && repeat(s.mask, n) }];
    },
    KSampler: sample,
    VAEDecode: (i) => [i.samples.out || (i.samples.images || []).map((im) => resize(im, i.samples.width, i.samples.height))],
    ImageCompositeMasked: (i) => [i.destination.map((d, b) => {
      const src = i.source[b % i.source.length], out = new ImageData(new Uint8ClampedArray(d.data), d.width, d.height);
      const m = i.mask && resizeMask(i.mask[b % i.mask.length], src.width, src.height);
      const x0 = Number(i.x) || 0, y0 = Number(i.y) || 0;
      for (let y = 0; y < src.height; y++) for (let x = 0; x < src.width; x++) {
        const dx = x + x0, dy = y + y0;
        if (dx < 0 || dy < 0 || dx >= d.width || dy >= d.height) continue;
        const t = m ? m.data[y * src.width + x] : 1, p = (dy * d.width + dx) * 4, q = (y * src.width + x) * 4;
        for (let k = 0; k < 3; k++) out.data[p + k] = src.data[q + k] * t + d.data[p + k] * (1 - t);
      }
      return out;
    })],
    SaveImage: (i, ctx) => save(i, ctx, false),
    PreviewImage: (i, ctx) => save(i, ctx, true),
  };

  // ---------- WebSocket ----------
  const remaining = () => F.queue.length + (F.running ? 1 : 0);
  function send(type, data) {
    const text = JSON.stringify({ type, data });
    for (const s of F.sockets) s._deliver(text);
  }
  function sendBinary(blob) { for (const s of F.sockets) s._deliver(blob); }
  function broadcastStatus() { send('status', { status: { exec_info: { queue_remaining: remaining() } } }); }

  class FakeSocket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.binaryType = 'blob';
      this.onopen = this.onmessage = this.onclose = this.onerror = null;
      setTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        F.sockets.add(this);
        this._emit(new Event('open'));
        this._deliver(JSON.stringify({ type: 'status', data: { status: { exec_info: { queue_remaining: remaining() } }, sid: 'fake' } }));
      }, 0);
    }
    _emit(ev) { this.dispatchEvent(ev); this['on' + ev.type]?.(ev); }
    _deliver(data) { if (this.readyState === 1) this._emit(new MessageEvent('message', { data })); }
    send() {}
    close() {
      if (this.readyState >= 2) return;
      this.readyState = 3;
      F.sockets.delete(this);
      setTimeout(() => this._emit(new CloseEvent('close', { code: 1000 })), 0);
    }
  }
  const wsOrigin = BASE.origin.replace(/^http/, 'ws');
  window.WebSocket = function WebSocket(url, protocols) {
    return String(url).startsWith(wsOrigin + '/') ? new FakeSocket(url) : new RealWebSocket(url, protocols);
  };
  Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
})();
