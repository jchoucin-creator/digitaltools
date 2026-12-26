const $ = s => document.querySelector(s);
function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) k in e && k !== 'list' ? e[k] = v : e.setAttribute(k, v);
  e.append(...kids.flat().filter(k => k !== null && k !== undefined && k !== false)); return e;
}
const fmt = b => b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB';
const plural = (n, w) => n.toLocaleString() + ' ' + w + (n === 1 ? '' : 's');
const show = id => { for (const s of ['start', 'scan', 'review']) $('#' + s).hidden = s !== id; scrollTo(0, 0); };
const store = { get(k) { try { return JSON.parse(localStorage.getItem('takeout-dupes:' + k)) || {}; } catch { return {}; } },
  set(k, v) { try { localStorage.setItem('takeout-dupes:' + k, JSON.stringify(v)); } catch {} } };

// ---------- Workers and cache ----------
let pool;
async function startPool() {
  try {
    const p = workerPool();
    await Promise.race([p.run('ping'), p.broken, new Promise((_, no) => setTimeout(() => no(new Error('no answer')), 8000))]);
    return p;
  } catch (e) { console.warn('Workers are blocked here, so the scan runs in the page: ' + e.message); return pagePool(); }
}
// Some previews and embedded pages block workers. Same jobs, one at a time, in the page.
function pagePool() {
  const add = code => { const s = document.createElement('script'); s.textContent = code; document.head.append(s); };
  add($('#heif-src').textContent);
  add(`window.takeoutRunJob = (() => { ${$('#worker-src').textContent}\nreturn runJob; })();`);
  if (!window.takeoutRunJob) throw new Error('This preview blocks the scan. Download the page and open it in Chrome or Edge.');
  let last = Promise.resolve(), gen = 0;
  return { size: 1, inPage: true, clear() { gen++; }, run(op, src, max) {
    const g = gen, job = last.then(async () => { if (g !== gen) throw new Error('stopped'); await tick(); return window.takeoutRunJob(op, src, max); });
    last = job.catch(() => {}); return job; } };
}
const urlOf = blob => !pool.inPage ? URL.createObjectURL(blob) : new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsDataURL(blob); });
function workerPool() {
  const url = URL.createObjectURL(new Blob([$('#heif-src').textContent, '\n', $('#worker-src').textContent], { type: 'text/javascript' }));
  const n = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 4) - 1)), idle = [], queue = [], wait = new Map();
  let seq = 0, answered = false, fail;
  const broken = new Promise((_, no) => { fail = no; }); broken.catch(() => {});
  const pump = () => { while (idle.length && queue.length) { const w = idle.pop(), j = queue.shift(); wait.set(j.msg.id, { ...j, w }); w.postMessage(j.msg); } };
  const spawn = () => {
    const w = new Worker(url);
    w.onmessage = ({ data }) => { answered = true; const j = wait.get(data.id); wait.delete(data.id); idle.push(w); 'ok' in data ? j.ok(data.ok) : j.no(new Error(data.err)); pump(); };
    w.onerror = e => { e.preventDefault(); if (!answered) return fail(new Error('worker did not start')); for (const [id, j] of wait) if (j.w === w) { wait.delete(id); j.no(new Error('worker stopped')); } w.terminate(); spawn(); pump(); };
    idle.push(w);
  };
  for (let i = 0; i < n; i++) spawn();
  return { size: n, broken, clear() { queue.length = 0; }, run: (op, src, max) => new Promise((ok, no) => { queue.push({ msg: { id: ++seq, op, src, max }, ok, no }); pump(); }) };
}
const cache = (() => {
  const db = new Promise(r => { try { const q = indexedDB.open('takeout-dupes', 1); q.onupgradeneeded = () => q.result.createObjectStore('r'); q.onsuccess = () => r(q.result); q.onerror = () => r(null); } catch { r(null); } });
  const req = async (mode, f) => { const d = await db; if (!d) return; return new Promise(r => { try { const q = f(d.transaction('r', mode).objectStore('r')); q.onsuccess = () => r(q.result); q.onerror = () => r(); } catch { r(); } }); };
  return { get: k => req('readonly', s => s.get(k)), put: (k, v) => req('readwrite', s => s.put(v, k)) };
})();
async function cached(op, e, arg, make = () => pool.run(op, e.src, arg)) {
  const k = [op, 2, e.id, e.size, e.stamp].join('|'), hit = await cache.get(k);
  if (hit !== undefined) return hit;
  const v = await make(); cache.put(k, v); return v;
}

// Reads a video's length and size, or its look at three moments. Only the page itself can play video, so this can't run in a worker.
async function readVideo(e, frames) {
  const url = URL.createObjectURL(await toBlob(e.src, 'video/mp4')), v = document.createElement('video');
  const on = name => new Promise((ok, no) => { const t = setTimeout(() => no(new Error('no answer')), 10000); v.addEventListener(name, () => { clearTimeout(t); ok(); }, { once: true }); v.addEventListener('error', () => { clearTimeout(t); no(new Error('unsupported video')); }, { once: true }); });
  try {
    v.muted = true; v.preload = frames ? 'auto' : 'metadata';
    const ready = on(frames ? 'loadeddata' : 'loadedmetadata'); v.src = url; await ready;
    const out = { w: v.videoWidth, h_: v.videoHeight, d: v.duration };
    if (!out.w || !isFinite(out.d)) throw new Error('unsupported video');
    if (frames) {
      out.f = [];
      for (const p of [.1, .5, .9]) { const s = on('seeked'); v.currentTime = out.d * p; await s; const b = await createImageBitmap(v); out.f.push(await pool.run('frame', b)); b.close(); }
    }
    return out;
  } finally { v.removeAttribute('src'); v.load(); URL.revokeObjectURL(url); }
}

// ---------- Scan ----------
let cancelled = false, G, C, ITEMS, RAW = [], notes, folders = new Set(), cwd = '';
class Cancel extends Error {}
async function each(list, width, label, weight, fn) {
  const total = list.reduce((s, x) => s + weight(x), 0) || 1, t0 = Date.now();
  let i = 0, did = 0, n = 0;
  const paint = () => {
    const f = did / total, left = (Date.now() - t0) / f * (1 - f) / 1000;
    $('#stage').textContent = label; $('#bar').value = f;
    $('#detail').textContent = `${n.toLocaleString()} of ${list.length.toLocaleString()}` + (f > .02 && left > 20 ? `, about ${left > 90 ? Math.round(left / 60) + ' minutes' : Math.round(left) + ' seconds'} left` : '');
  };
  paint(); const timer = setInterval(paint, 250);
  try { await Promise.all(Array.from({ length: width }, async () => { while (i < list.length) { if (cancelled) throw new Cancel(); const x = list[i++]; await fn(x); did += weight(x); n++; } })); }
  finally { clearInterval(timer); }
}
function nothingFound(files, raw, entries, skipped, flags) {
  const all = 'Select every ZIP part of the export together.';
  if (flags.trashed + flags.shared) return `This only has photos that are in the trash or shared by other people, so there is nothing to compare. ${all}`;
  if (entries.some(e => e.service === 'photos')) return `This has photo details (such as .json files) but no photos or videos. They are probably in another part. ${all}`;
  if (skipped.size) return `This export has ${[...skipped.keys()].slice(0, 6).join(', ')}, but no Google Photos or Drive folder. If you exported those too, they are probably in another part. ${all} Otherwise, make a new export with Drive and Google Photos selected.`;
  if (raw.length) return `${files.length === 1 ? '“' + files[0].file.name + '” has' : 'These files have'} no files to compare inside, only: ${raw.slice(0, 4).map(r => r.path).join(', ')}. ${all}`;
  return `${files.length === 1 ? '“' + files[0].file.name + '” is' : 'These files are'} empty. Download the export from Takeout again.`;
}
const SCANHINT = 'Keep this tab open and in front. If you stop, the next scan picks up what was already checked.';
async function scan(files) { // [{path, file}]
  if (!files.length) { $('#error').textContent = 'The browser passed on no files from there. The folder may be empty, or the browser may not be allowed to read it. On a Mac, check System Settings, Privacy & Security, Files and Folders.'; $('#error').hidden = false; return; }
  $('#error').hidden = true; cancelled = false; show('scan'); $('#scanhint').textContent = SCANHINT;
  try {
    if (!globalThis.crypto?.subtle || !globalThis.OffscreenCanvas || !globalThis.DecompressionStream) throw new Error('This browser is missing something the scan needs. Open this page in an up-to-date Chrome or Edge.');
    pool ||= await startPool(); notes = [];
    const raw = [], zips = [];
    for (const f of files) {
      // Takeout's own ZIPs count wherever they sit, also in a folder called "Takeout". Other ZIPs inside a folder are ordinary files.
      if (/\.zip$/i.test(f.path) && (!f.path.includes('/') || /(^|\/)takeout-[^/]*\.zip$/i.test(f.path))) zips.push(f);
      else if (/^takeout.*\.(tgz|tar\.gz)$/i.test(f.file.name)) throw new Error('This export is in .tgz format. Export again from Takeout and pick .zip, or unpack it and choose the folder.');
      else raw.push({ path: f.path, size: f.file.size, stamp: 'm' + f.file.lastModified, src: { file: f.file } });
    }
    await each(zips, 2, 'Opening ZIP files', () => 1, async z => {
      try { for (const e of await readZip(z.file)) raw.push(e); } catch (e) { if (e instanceof Cancel || files.length === zips.length) throw e instanceof Cancel ? e : new Error(z.file.name + ': ' + e.message); notes.push(`${z.file.name} could not be opened, so its contents were not compared.`); }
    });
    const parts = new Map();
    for (const z of zips) { const m = z.file.name.match(/^(takeout-.+)-(\d{3})\b.*\.zip$/i); if (m) parts.set(m[1], [...(parts.get(m[1]) || []), +m[2]]); }
    for (const p of parts.values()) { const miss = []; for (let i = 1; i < Math.max(...p); i++) if (!p.includes(i)) miss.push(i); if (miss.length) notes.push(`Part ${miss.join(', ')} of this export was not included, so duplicates in it are not shown.`); }

    const { entries, skipped, left } = classify(raw);
    const jsons = entries.filter(e => e.service === 'photos' && /\.json$/i.test(e.name) && e.size < 2e6), meta = new Map();
    await each(jsons, 8, 'Reading photo details', () => 1, async j => { try { meta.set(j.id, JSON.parse(await (await toBlob(j.src)).text())); } catch {} });
    let { items, flags } = buildItems(entries, meta);
    if (!items.length) throw new Error(nothingFound(files, raw, entries, skipped, flags));

    const sizes = new Map();
    for (const i of items) { const k = i.entry.size; sizes.has(k) ? sizes.get(k).push(i) : sizes.set(k, [i]); }
    const need = [];
    for (const g of sizes.values()) {
      if (g.length < 2) continue;
      if (!g.every(i => i.entry.stamp[0] === 'c')) { need.push(...g); continue; }
      const crc = new Map(); g.forEach(i => crc.set(i.entry.stamp, [...(crc.get(i.entry.stamp) || []), i]));
      for (const c of crc.values()) if (c.length > 1) need.push(...c);
    }
    let unread = 0;
    await each(need, pool.size, 'Comparing files', i => i.entry.size + 1e5, async i => { try { i.hash = await cached('hash', i.entry); } catch { unread++; } });
    const beforeMerge = items.length; items = mergeAlbumCopies(items); const albumCopies = beforeMerge - items.length;

    const reps = new Map(), looks = [];
    for (const i of items) if (i.kind === 'image' && !NODECODE.test(i.name)) { const k = i.hash || i.id; reps.has(k) ? reps.get(k).push(i) : (reps.set(k, [i]), looks.push(k)); }
    let undecoded = 0;
    await each(looks, pool.size, 'Looking at each photo', () => 1, async k => { const g = reps.get(k); try { const fp = await cached('fp', g[0].entry); g.forEach(i => { i.fp = fp; i.taken ||= fp.t; }); } catch { undecoded += g.length; } });
    undecoded += items.filter(i => i.kind === 'image' && NODECODE.test(i.name)).length;

    const clips = new Map();
    for (const i of items) if (i.kind === 'video') { const k = i.hash || i.id; clips.has(k) ? clips.get(k).push(i) : clips.set(k, [i]); }
    let unplayed = 0;
    await each([...clips.values()], 2, 'Looking at videos', () => 1, async g => { try { const m = await cached('vmeta', g[0].entry, 0, () => readVideo(g[0].entry, false)); g.forEach(i => i.fp = m); } catch { unplayed += g.length; } });
    const played = [...clips.values()].map(g => g[0]).filter(i => i.fp).sort((a, b) => a.fp.d - b.fp.d);
    const twins = played.filter((i, n) => (n && sameLength(i.fp.d, played[n - 1].fp.d)) || (played[n + 1] && sameLength(i.fp.d, played[n + 1].fp.d)));
    await each(twins, 2, 'Comparing videos of the same length', () => 1, async i => { try { const f = await cached('vframes', i.entry, 0, () => readVideo(i.entry, true)); clips.get(i.hash || i.id).forEach(x => x.fp = f); } catch { unplayed++; } });

    const texts = new Map();
    for (const i of items) if (TEXTDOC.test(i.name) && i.size >= 40 && i.size < 3e8) { const k = i.hash || i.id; texts.has(k) ? texts.get(k).push(i) : texts.set(k, [i]); }
    let unreadDocs = 0;
    await each([...texts.values()], pool.size, 'Reading documents', g => g[0].size + 1e5, async g => { try { const k = await cached('text', g[0].entry, extOf(g[0].name)); g.forEach(i => i.text = k); } catch { unreadDocs++; } });

    $('#stage').textContent = 'Matching similar photos'; $('#detail').textContent = ''; $('#bar').removeAttribute('value'); await tick();
    const exact = exactGroups(items), extra = new Set(exact.flatMap(g => g.slice(1).map(i => i.id)));
    const uniq = items.filter(i => !extra.has(i.id));
    const same = [...await samePictureGroups(uniq), ...sameVideoGroups(uniq)];
    if (cancelled) throw new Cancel();
    const low = new Set(same.flatMap(g => g.slice(1).map(i => i.id)));
    const similar = await similarGroups(uniq.filter(i => !low.has(i.id)));
    const content = contentGroups(uniq), alike = new Set(content.flatMap(g => g.slice(1).map(i => i.id)));
    const versions = versionGroups(uniq.filter(i => !alike.has(i.id)));
    const papers = [...new Set([...content, ...versions].flat())].filter(i => !isMedia(i));
    await each(papers, pool.size, 'Checking document dates', () => 1, async i => { try { i.inner = await cached('date', i.entry, extOf(i.name)); } catch {} });
    [...content, ...versions].forEach(byDate);
    const waste = g => g.slice(1).reduce((s, i) => s + i.size, 0);
    G = { exact, same, similar, content, versions }; for (const k in G) G[k].sort((a, b) => waste(b) - waste(a));
    ITEMS = items; RAW = raw.filter(r => !BIN_DIR.test(r.path) && !/(^|\/)(\.DS_Store|\.localized)$/.test(r.path)); folders = new Set(); result = null;
    cwd = RAW[0].path.slice(0, RAW[0].path.lastIndexOf('/') + 1); // start where the folders branch
    for (const r of RAW) while (!r.path.startsWith(cwd)) cwd = cwd.slice(0, cwd.lastIndexOf('/', cwd.length - 2) + 1);
    C = new Choices(G);
    const saved = store.get('marks');
    for (const g of exact) for (const i of g.slice(1)) if (saved[i.id] !== 0) C.set([i], true);
    for (const k in G) for (const g of G[k]) for (const i of g) if (saved[i.id] === 1) C.set([i], true);
    for (const k in G) for (const g of G[k]) for (const i of g) if (saved[i.id] === 2) C.set([i], true, true);

    const inItems = items.reduce((s, i) => s + i.files.length, 0), out = raw.length - inItems;
    $('#scanned').textContent = `Looked at ${plural(raw.length, 'file')}: ` + Object.entries(KINDS).map(([k, [, one]]) => [items.filter(i => category(i) === k).length, one]).filter(x => x[0]).map(x => plural(...x)).join(', ') + '.';
    if (flags.trashed) notes.push(`${plural(flags.trashed, 'item')} in the Google Photos trash left out. Trash still uses storage until you empty it.`);
    if (flags.shared) notes.push(`${plural(flags.shared, 'item')} shared by other people left out, because they don’t use your storage.`);
    if (albumCopies) notes.push(`${plural(albumCopies, 'album copy').replace('copys', 'copies')} made by Takeout counted together with the original photo.`);
    const WHY = { repeat: 'also in another export', package: 'inside apps, libraries or projects such as GarageBand, where removing a file would break them', internal: 'inside code or system folders', empty: 'empty', system: 'system files', takeout: 'Takeout’s own data files', bin: 'already in a “To delete” folder' };
    const known = Object.values(left).reduce((a, b) => a + b, 0), rest = out - known - flags.trashed - flags.shared;
    if (rest > 0) left.details = rest; WHY.details = 'Takeout photo details';
    const why = Object.entries(WHY).filter(([k]) => left[k]).map(([k, t]) => `${left[k].toLocaleString()} ${t}`);
    if (why.length) notes.push('Not compared: ' + why.join('; ') + '.');
    if (undecoded) notes.push(`${plural(undecoded, 'picture')} couldn’t be displayed (RAW, TIFF or damaged). Only identical copies of those are found.`);
    if (unread) notes.push(`${plural(unread, 'file')} couldn’t be read, so duplicates among them are missed. If they are in iCloud, download them to this computer first.`);
    if (unplayed) notes.push(`${plural(unplayed, 'video')} couldn’t be played here. Only identical copies of those are found.`);
    if (unreadDocs) notes.push(`${plural(unreadDocs, 'document')} couldn’t be opened (protected or damaged). Only identical copies of those are found.`);
    if (skipped.size) notes.push(`Takeout services not checked: ${[...skipped.keys()].join(', ')}. You can still select them in “Whole folders”.`);
    $('#notes').replaceChildren(...notes.map(n => h('li', {}, n)));
    kind = ''; tab = Object.keys(G).find(k => G[k].length) || 'exact'; page = 1; show('review'); render();
  } catch (e) {
    pool?.clear(); show('start');
    if (!(e instanceof Cancel)) { $('#error').textContent = e.message; $('#error').hidden = false; console.error(e); }
  }
}

// ---------- Review ----------
let tab = 'exact', page = 1, kind = '';
const KINDS = { photo: ['Photos', 'photo'], video: ['Videos', 'video'], document: ['Documents', 'document'], audio: ['Audio', 'audio file'], other: ['Other', 'other file'] };
const PAGE = 25;
const TABS = {
  exact: ['Identical', 'Files of any kind whose contents match exactly, whatever they are called, so deleting the extra copies loses nothing. The extras are already marked for you. For documents and other files, the most recent one on disk is kept.'],
  same: ['Same photo or video, other version', 'The same picture or video saved again, usually resized or resent by WhatsApp. The one to keep comes first: the highest resolution or, if that is equal, the heaviest file. Nothing is marked until you choose. With screenshots and scanned pages, look closely: a small difference in the text can be missed.'],
  similar: ['Similar shots', 'Different photos that look alike and were taken within two minutes of each other. Look closely before you choose, because every one you delete is a different photo.'],
  content: ['Same document', 'Word, Excel, PowerPoint, OpenDocument and text files with the same text and pictures, and PDFs that differ only in their date and other hidden details. Layout and formatting of documents are not compared, so open them if that matters. The most recent one comes first. Nothing is marked until you choose.'],
  versions: ['File versions', 'Files with names like “Report”, “Report (1)” and “Report 2” but different contents. The most recent one comes first, because it may contain corrections. They may hold different work, so open them before deleting. Nothing is marked until you choose.'],
};
const thumbs = new Map();
const watcher = new IntersectionObserver(es => { for (const e of es) if (e.isIntersecting) { watcher.unobserve(e.target); e.target.load(); } }, { rootMargin: '300px' });
function picture(i) {
  const box = h('button', { className: 'pic', type: 'button', title: 'Look closer' });
  box.setAttribute('aria-label', 'Look closer at ' + i.name);
  box.onclick = () => preview(i);
  if (i.kind !== 'image' || !i.fp) { box.append(h('span', { className: 'ext' }, extOf(i.name).slice(1).toUpperCase() || 'FILE')); return box; }
  box.load = async () => {
    const k = i.hash || i.id;
    if (!thumbs.has(k)) thumbs.set(k, pool.run('thumb', i.entry.src, 420).then(urlOf));
    try { box.append(h('img', { src: await thumbs.get(k), alt: '' })); } catch { box.append(h('span', { className: 'ext' }, 'No preview')); }
  };
  watcher.observe(box); return box;
}
async function preview(i) {
  const d = $('#viewer'), body = $('#viewer-body'); body.replaceChildren('Opening…'); $('#viewer-name').textContent = i.id; d.showModal();
  let url;
  try {
    if (i.kind === 'image') { const b = await pool.run('thumb', i.entry.src, 2400); url = await urlOf(b); body.replaceChildren(h('img', { src: url, alt: i.name })); }
    else {
      const type = { '.pdf': 'application/pdf', '.txt': 'text/plain' }[extOf(i.name).toLowerCase()] || (i.kind === 'video' ? 'video/mp4' : '');
      const b = await toBlob(i.entry.src, type); url = URL.createObjectURL(b);
      body.replaceChildren(i.kind === 'video' ? h('video', { src: url, controls: true }) : h('a', { href: url, download: i.name, className: 'btn' }, 'Save this copy to open it'));
    }
  } catch { body.replaceChildren('This file can’t be previewed here.'); }
  d.addEventListener('close', () => { body.replaceChildren(); if (url) setTimeout(() => URL.revokeObjectURL(url), 5000); }, { once: true });
}
const where = i => i.entry.again ? 'Folder: ' + i.entry.path.split('/').slice(0, -1).join(' / ') : (i.service === 'photos' ? 'Google Photos' : i.service === 'drive' ? 'Drive' : 'Folder') + (i.service === 'photos' ? (i.albums.length ? ', album ' + i.albums.join(', ') : i.folder && !YEAR_DIR.test(i.folder) && !PHOTOS_DIR.test(i.folder) ? ', album ' + i.folder : '') : ': ' + (i.dir.split('/').slice(i.service === 'drive' ? 1 : 0).join(' / ') || (i.service === 'drive' ? 'My Drive' : 'top level')));
const facts = i => [fmt(i.size), i.fp && `${i.fp.w} × ${i.fp.h_}`, i.taken && new Date(i.taken * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: tab === 'similar' ? 'medium' : 'short' })].filter(Boolean).join(' · ');
// The date that decided the order, or the best one available, and where it comes from.
function dated(i, g) {
  if (isMedia(i) || tab === 'similar') return '';
  const inside = g && g.by === 'inside' ? i.inner : g && g.by === 'disk' ? 0 : i.inner, t = inside || diskDate(i);
  return t ? `Changed ${new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} (${inside ? 'date inside the file' : 'date on disk'})` : 'Date of last change unknown';
}
function card(i, k, redraw, sharp, g) {
  const swept = C.gone.has(i.id), set = k === 'exact' ? [i] : C.classOf(i), gone = swept || set.every(c => C.marks.has(c.id));
  const b = h('button', { type: 'button', className: 'mark' }, swept ? 'In a selected folder' : gone ? 'Delete' : 'Keep'); b.disabled = swept; b.setAttribute('aria-pressed', gone); b.setAttribute('aria-label', (gone ? 'Marked for deletion: ' : 'Keeping: ') + i.name);
  b.onclick = () => { C.set(set, !gone, true); remember(set); redraw(); };
  const plan = k !== 'exact' && k !== 'similar' && (g.sure !== false || k === 'content') ? (i === g[0] ? 'Suggested: keep' : 'Suggested: delete') : '';
  const when = dated(i, g);
  const tags = [sharp && 'highest resolution', i.edited && 'has edits', i.fav && 'favourite', i.motion && 'with Live video', k !== 'exact' && set.length > 1 && `${set.length} identical copies`].filter(Boolean);
  return h('li', { className: 'item' + (gone ? ' gone' : '') }, picture(i), h('div', { className: 'meta' }, h('strong', { title: i.id }, i.name), h('span', {}, facts(i)), when ? h('span', {}, when) : null, h('span', {}, where(i)), plan ? h('span', { className: 'plan' }, plan) : null, tags.length ? h('span', { className: 'tags' }, tags.join(', ')) : null), b);
}
function remember(items) { const m = store.get('marks'); for (const i of items) m[i.id] = !C.marks.has(i.id) ? 0 : C.itemOk(i) ? 1 : 2; // 2: chosen knowing that no copy stays
  store.set('marks', m); }
function groupEl(g, k) {
  const ul = h('ul', { className: 'group' }), low = new Set(k === 'same' || k === 'similar' ? Choices.lower(g) : []);
  const draw = () => { const none = C.lost(g), covered = !none && !C.groupOk(g); ul.classList.toggle('none', none); ul.replaceChildren(...(none ? [h('li', { className: 'warn' }, 'All of these are marked, so no copy will be kept.')] : []), ...(covered ? [h('li', { className: 'note' }, 'All of these are marked, but another version is kept. See the other tabs.')] : []), ...(g.sure === false ? [h('li', { className: 'note' }, k === 'content' ? 'The dates don’t say which is newer. The content is the same, so either can go.' : 'The dates don’t say which is newer, so nothing is suggested. Open them to decide.')] : []), ...g.map(i => card(i, k, () => { draw(); totals(); }, low.size > 0 && !low.has(i), g))); };
  draw(); return ul;
}
const marked = () => { const m = new Map(); for (const k in G) for (const g of G[k]) for (const i of g) if (C.marks.has(i.id)) m.set(i.id, i); return [...m.values()]; };
function totals() {
  const m = marked(); $('#sum').textContent = m.length ? `${plural(m.length, 'item')} marked, about ${fmt(m.reduce((s, i) => s + i.size, 0))}` : 'Nothing marked yet';
  if (folders.size) { const f = RAW.filter(r => inFolders(r.path, folders)); $('#sum').textContent = (m.length ? $('#sum').textContent + ', plus ' : '') + `${plural(folders.size, 'whole folder')} with ${plural(f.length, 'file')} (${fmt(f.reduce((s, r) => s + r.size, 0))})`; }
  const none = Object.values(G).flat().filter(g => C.lost(g)).length; if (none) $('#sum').textContent += `. No copy kept in ${plural(none, 'group')}`;
  $('#golist').disabled = !m.length && !folders.size;
}
function render() {
  watcher.disconnect();
  $('#tabs').replaceChildren(...Object.entries(TABS).map(([k, [t]]) => { const b = h('button', { type: 'button' }, t, h('span', {}, G[k].length.toLocaleString())); b.setAttribute('aria-pressed', tab === k); b.onclick = () => { tab = k; page = 1; render(); }; return b; }),
    (() => { const b = h('button', { type: 'button' }, 'Whole folders'); b.setAttribute('aria-pressed', tab === 'folders'); b.onclick = () => { tab = 'folders'; render(); }; return b; })(),
    (() => { const b = h('button', { type: 'button', className: 'final' }, 'Clean-up list'); b.setAttribute('aria-pressed', tab === 'list'); b.onclick = () => { tab = 'list'; render(); }; return b; })());
  totals(); $('#golist').hidden = tab === 'list';
  const out = $('#out');
  if (tab === 'list') return out.replaceChildren(...listView());
  if (tab === 'folders') return out.replaceChildren(...folderView());
  const all = G[tab], [, blurb] = TABS[tab], count = k => all.filter(g => category(g[0]) === k).length;
  const kinds = Object.keys(KINDS).filter(count); if (!kinds.includes(kind)) kind = '';
  const gs = kind ? all.filter(g => category(g[0]) === kind) : all;
  const chips = kinds.length > 1 ? h('div', { className: 'chips', role: 'group', 'aria-label': 'Show only' }, ...['', ...kinds].map(k => { const b = h('button', { type: 'button' }, `${k ? KINDS[k][0] : 'All'} ${(k ? count(k) : all.length).toLocaleString()}`); b.setAttribute('aria-pressed', kind === k); b.onclick = () => { kind = k; page = 1; render(); }; return b; })) : '';
  if (!gs.length) return out.replaceChildren(h('p', { className: 'blurb' }, 'None found. The lines above show how many files were compared and what was left out.'));
  // Buttons for everything shown in this tab, or only the chosen type when a filter is on.
  const bulk = h('div', { className: 'bulk' }), setOf = i => tab === 'exact' ? [i] : C.classOf(i), every = gs.flat().flatMap(setOf);
  const act = (label, run, main) => { const b = h('button', { type: 'button', className: 'btn ' + (main ? 'main' : 'quiet') }, label); b.onclick = () => { const said = run(); remember(every); render(); if (said) toast(said); }; bulk.append(b); };
  const keepOne = groups => { for (const g of groups) {
    if (tab === 'exact' ? !C.itemOk(g[0]) : !C.groupOk(g)) C.set(setOf(g[0]), false); // everything was marked: bring the best one back
    for (const i of g.slice(1)) C.set(setOf(i), true);
  } };
  const what = kind ? { photo: 'photos', video: 'videos', document: 'documents', audio: 'audio', other: 'other files' }[kind] : 'all', unsure = gs.filter(g => g.sure === false);
  act(`Select ${kind ? 'all ' : ''}${what}, keep one of each`, () => { keepOne(gs); return tab === 'versions' && unsure.length ? `Selected. In ${plural(unsure.length, 'group')} the dates don’t say which is newer, so check which one stays.` : 'Selected. At least one version of each stays.'; }, true);
  act(`Select ${kind ? 'all ' : ''}${what}, keep none`, () => { C.set(every, true, true); return 'Everything here is selected. No copy will be kept.'; });
  if (tab === 'same' || tab === 'similar') act('Select only lower resolution', () => {
    const low = gs.flatMap(g => Choices.lower(g)), n = low.filter(i => C.set(setOf(i), true)).length;
    return low.length ? `${plural(n, 'lower-resolution file')} selected. The sharpest of each group stays.` : 'No group here has one with lower resolution than the others.';
  });
  if (tab === 'versions' && unsure.length && unsure.length < gs.length) act('Select only where the date is clear', () => { keepOne(gs.filter(g => g.sure !== false)); });
  act('Clear selection', () => { C.set(every, false); });
  const more = gs.length > page * PAGE ? h('button', { type: 'button', className: 'btn', onclick: () => { page++; const y = scrollY; render(); scrollTo(0, y); } }, `Show more (${(gs.length - page * PAGE).toLocaleString()} left)`) : null;
  out.replaceChildren(h('p', { className: 'blurb' }, blurb), chips, bulk, ...gs.slice(0, page * PAGE).map(g => groupEl(g, tab)), ...(more ? [more] : []));
}

// ---------- Whole folders ----------
const showPath = p => p.replace(/\/\*?$/, '').split('/').join(' / ') || 'Everything';
function pickFolder(key, on) {
  if (on) { for (const f of [...folders]) if (!key.endsWith('*') && f.startsWith(key)) folders.delete(f); folders.add(key); } else folders.delete(key);
  C.gone = goneWith(ITEMS, folders); result = null;
}
function folderView() {
  const rows = new Map(), row = key => rows.get(key) || rows.set(key, { key, n: 0, size: 0, deeper: false, pics: [] }).get(key);
  const keyOf = p => { const rest = p.slice(cwd.length), i = rest.indexOf('/'); return i < 0 ? cwd + '*' : cwd + rest.slice(0, i + 1); };
  for (const r of RAW) if (r.path.startsWith(cwd)) { const w = row(keyOf(r.path)); w.n++; w.size += r.size; if (!w.key.endsWith('*') && r.path.indexOf('/', w.key.length) >= 0) w.deeper = true; }
  for (const i of ITEMS) if (i.fp && i.kind === 'image' && i.entry.path.startsWith(cwd)) { const w = row(keyOf(i.entry.path)); if (w.pics.length < 5) w.pics.push(i); }
  const steps = cwd.split('/').slice(0, -1), crumbs = h('div', { className: 'chips' }, ...steps.map((s, n) => { const b = h('button', { type: 'button' }, s); b.setAttribute('aria-pressed', n === steps.length - 1); b.onclick = () => { cwd = steps.slice(0, n + 1).join('/') + '/'; render(); }; return b; }));
  const ul = h('ul', { className: 'todo' }, ...[...rows.values()].sort((a, b) => b.size - a.size).map(w => {
    const own = folders.has(w.key), over = !own && inFolders(w.key + 'x', folders), loose = w.key.endsWith('*'), name = loose ? 'Files not in a subfolder' : w.key.slice(cwd.length, -1);
    const b = h('button', { type: 'button', className: 'btn ' + (own || over ? 'picked' : 'quiet'), disabled: over }, own || over ? 'Selected' : 'Select everything'); b.setAttribute('aria-pressed', own || over); b.setAttribute('aria-label', (own ? 'Selected: ' : 'Select everything in ') + name);
    b.onclick = () => { pickFolder(w.key, !own); const y = scrollY; render(); scrollTo(0, y); };
    return h('li', {}, h('div', { className: 'meta' }, h('strong', {}, name), h('span', {}, `${plural(w.n, 'file')} · ${fmt(w.size)}`), w.pics.length ? h('div', { className: 'strip' }, ...w.pics.map(picture)) : null),
      w.deeper ? h('button', { type: 'button', className: 'btn', onclick: () => { cwd = w.key; render(); scrollTo(0, 0); } }, 'Open') : null, b);
  }));
  return [h('p', { className: 'blurb' }, 'For things you don’t want at all, such as contacts’ profile photos in a Takeout export. Selecting a folder selects everything inside, including files that are not duplicates. No copy is kept unless there is another one outside the folder.'), crumbs, ul];
}

// ---------- Clean-up list ----------
const kept = i => { const t = C.cls.get(i.id)?.find(c => !C.marks.has(c.id) && !C.gone.has(c.id)); if (t) return t; for (const g of C.of.get(i.id) || []) for (const m of g) { const a = C.classOf(m).find(c => !C.marks.has(c.id) && !C.gone.has(c.id)); if (a) return a; } };
let result = null, moving = false;
function listView() {
  const m = marked().sort((a, b) => b.size - a.size), out = [];
  if (result) out.push(h('div', { className: 'result', role: 'status' }, ...result.map(t => h('p', {}, t))));
  if (!m.length && !folders.size) return [...out, h('p', { className: 'blurb' }, 'Nothing is marked. Mark items in the other tabs and they will appear here.')];
  const files = filesToMove(ITEMS, C.marks, RAW, folders), zipped = files.some(f => f.src.lho !== undefined), able = !!window.showDirectoryPicker;
  // Chrome never lets a page change these folders themselves, only folders inside them.
  const top = files[0]?.path.split('/')[0] || '', guarded = /^(Desktop|Documents|Downloads)$/.test(top) ? top : '', windows = /Win/.test(navigator.platform);
  const direct = h('button', { type: 'button', className: guarded ? 'btn' : 'btn main', disabled: zipped || !able, onclick: () => setAside(files) }, guarded ? 'Choose a folder inside it' : 'Move marked files to one folder');
  const script = !zipped && !windows && (guarded || !able) ? h('button', { type: 'button', className: 'btn main', onclick: () => useTerminal(files, guarded) }, 'Move marked files with Terminal') : null;
  const csv = h('button', { type: 'button', className: 'btn', onclick: () => {
    const q = v => { v = String(v ?? ''); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return '"' + v.replace(/"/g, '""') + '"'; };
    const rows = [['Delete', 'Folder', 'Size (bytes)', 'Kept instead'], ...m.map(i => [i.name, i.dir, i.size, kept(i)?.id || 'no copy kept']), ...RAW.filter(r => inFolders(r.path, folders)).map(r => [r.path.split('/').pop(), r.path.split('/').slice(0, -1).join('/'), r.size, 'whole folder selected'])];
    save('clean-up-list.csv', '\ufeff' + rows.map(r => r.map(q).join(',')).join('\r\n'), 'text/csv'); } }, 'Save as spreadsheet (CSV)');
  const what = `${plural(files.length, 'file')} will go into a new “To delete” folder, including album copies and details files that belong to them. Then you put that one folder in the Trash.`;
  out.push(h('p', { className: 'blurb' }, zipped ? 'These files are inside ZIPs, and files can’t be taken out of a ZIP one by one. Unpack the ZIPs, choose “Scan something else”, then “Choose a folder”. Your marks are remembered, but whole folders have to be selected again.'
    : guarded && windows ? `Browsers don’t let a page change files directly in ${guarded}, only in folders inside it. Choose one of those folders to move the marked files it holds, or scan that folder on its own. ${what}`
    : guarded ? `${what} Browsers don’t let a page change files directly in ${guarded}, so use Terminal, which takes one pasted line. To avoid Terminal, choose a folder inside ${guarded}, and only the marked files in it are moved.`
    : able ? `${what} You will be asked to choose the scanned folder again and allow changes.`
    : script ? `${what} This browser can’t move files, so use Terminal, which takes one pasted line, or open this page in Chrome or Edge.`
    : 'This browser can’t move files. Open this page in Chrome or Edge on a computer and scan the same folder there.'),
    h('p', { className: 'blurb' }, 'This clears your disk, not your Google account.'), h('div', { className: 'bulk' }, ...[script, able || !script ? direct : null, csv].filter(Boolean)), h('div', { id: 'terminal', hidden: true }));
  const ul = h('ul', { className: 'todo' });
  let shown = 0;
  const more = h('button', { type: 'button', className: 'btn', onclick: () => add() }, 'Show more');
  const add = () => { const next = m.slice(shown, shown += 100); ul.append(...next.map(i => {
    const k = kept(i), b = h('button', { type: 'button', className: 'btn quiet' }, 'Keep this');
    b.setAttribute('aria-label', 'Keep ' + i.name); b.onclick = () => { C.set([i], false); remember([i]); result = null; const y = scrollY; render(); scrollTo(0, y); };
    return h('li', {}, picture(i), h('div', { className: 'meta' }, h('strong', { title: i.id }, i.name), h('span', {}, fmt(i.size) + (i.fp ? ` · ${i.fp.w} × ${i.fp.h_}` : '') + ' · ' + where(i)), k ? h('span', {}, 'Keeping ' + k.name + (k.fp ? ` · ${k.fp.w} × ${k.fp.h_}` : '') + ' (' + where(k) + ')') : h('span', { className: 'warn' }, 'No copy will be kept')), b); }));
    more.hidden = shown >= m.length; };
  if (folders.size) out.push(h('ul', { className: 'todo' }, ...[...folders].map(f => { const inside = RAW.filter(r => inFolders(r.path, new Set([f])));
    return h('li', {}, h('div', { className: 'meta' }, h('strong', {}, (f.endsWith('*') ? 'Files directly in ' : 'Whole folder: ') + showPath(f)), h('span', {}, `${plural(inside.length, 'file')} · ${fmt(inside.reduce((s, r) => s + r.size, 0))}`)), h('button', { type: 'button', className: 'btn quiet', onclick: () => { pickFolder(f, false); render(); } }, 'Keep this')); })));
  add(); out.push(ul, more); return out;
}
const stamp = () => { const d = new Date(), z = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}.${z(d.getMinutes())}.${z(d.getSeconds())}`; };
function useTerminal(files, home) {
  const t = stamp(), name = `move-marked-${t.replace(/\D/g, '')}.sh`, line = `bash ~/Downloads/${name}` + (home ? '' : ' ');
  save(name, moveScript(files, 'To delete ' + t, home), 'text/plain');
  const copy = h('button', { type: 'button', className: 'btn', onclick: async () => { try { await navigator.clipboard.writeText(line); toast('Copied. Paste it in Terminal.'); } catch { getSelection().selectAllChildren(code); toast('Selected. Copy it with Cmd+C.'); } } }, 'Copy the line'), code = h('code', {}, line);
  $('#terminal').hidden = false; $('#terminal').className = 'result';
  $('#terminal').replaceChildren(h('p', {}, `A small file, ${name}, was saved to your Downloads folder. It holds the list of marked files.`), h('ol', {},
    h('li', {}, 'Open Terminal: press Cmd+Space, type “Terminal” and press Return.'),
    h('li', {}, 'Paste this line' + (home ? ' and press Return.' : ', drag the scanned folder from Finder onto the Terminal window, and press Return.'), h('div', { className: 'line' }, code, copy)),
    h('li', {}, 'If your Mac asks whether Terminal may access the folder, allow it.'),
    h('li', {}, 'Finder opens the “To delete” folder. Check it, put it in the Trash, then scan again here.')));
}
async function setAside(files) {
  if (moving) return;
  let root;
  try { root = await showDirectoryPicker({ id: 'takeout', mode: 'readwrite' }); }
  catch (e) { if (e.name !== 'AbortError') toast('The folder could not be opened here. Open this page directly in Chrome or Edge.'); return; }
  moving = true; cancelled = false; result = null; show('scan'); $('#scanhint').textContent = 'Keep this tab open. If you stop, files already moved stay in the “To delete” folder.';
  const moved = new Set(), failed = []; let bin, name, elsewhere = 0;
  try {
    $('#stage').textContent = 'Checking the folder'; $('#detail').textContent = '';
    const { prefix, why } = await locate(root, files), scanned = files[0].path.split('/')[0];
    if (!prefix) {
      result = ['Nothing was moved. ' + (why === 'changed' ? `The marked files in “${root.name}” have changed since the scan. Scan the folder again, then move them.`
        : why === 'denied' ? `The browser wasn’t allowed to read “${root.name}”. On a Mac, check System Settings, Privacy & Security, Files and Folders.`
        : `You chose “${root.name}”, but none of the marked files are in it. They are in: ${[...new Set(files.map(f => f.path.split('/').slice(0, -1).join(' / ')))].slice(0, 5).join('; ')}. ${/^(Desktop|Documents|Downloads)$/.test(scanned) ? `Choose one of those folders. Browsers can’t change files directly in ${scanned}, so for those use the other button.` : `Choose “${scanned}” or one of those folders.`}`)];
      return;
    }
    const all = files.length; files = files.filter(f => prefix.every((p, i) => f.path.split('/')[i] === p)); elsewhere = all - files.length;
    name = 'To delete ' + stamp();
    bin = await root.getDirectoryHandle(name, { create: true });
    await each(files, 2, 'Moving files', f => f.size + 1e5, async f => { try { await moveFile(root, bin, f, prefix); moved.add(f.path); } catch (e) { failed.push(f.path + ' (' + e.message + ')'); } });
  } catch (e) { if (!(e instanceof Cancel)) result = ['Something went wrong: ' + e.message]; }
  finally {
    moving = false;
    if (bin) {
      if (!moved.size) await root.removeEntry(name, { recursive: true }).catch(() => {});
      const gb = files.filter(f => moved.has(f.path)).reduce((s, f) => s + f.size, 0);
      result = [...(result || []), moved.size ? `Moved ${plural(moved.size, 'file')} (${fmt(gb)}) to “${name}”, inside “${root.name}”. Open it in Finder or File Explorer, check it, and put the whole folder in the Trash. The space is freed when you empty the Trash. The files keep their original folders, so you can drag any of them back.` : 'No files were moved.'];
      if (failed.length) result.push(`${plural(failed.length, 'file')} could not be moved and stayed where they were: ${failed.slice(0, 5).join('; ')}${failed.length > 5 ? '…' : ''}`);
      if (elsewhere) result.push(`${plural(elsewhere, 'marked file')} outside “${root.name}” ${elsewhere === 1 ? 'is' : 'are'} still in the list below.`);
      forget(moved);
    }
    show('review'); tab = 'list'; render();
  }
}
// Takes items whose main file has left the disk out of the results.
function forget(moved) {
  const marks = [...C.marks];
  ITEMS = ITEMS.filter(i => !moved.has(i.entry.path)); RAW = RAW.filter(r => !moved.has(r.path));
  for (const f of [...folders]) if (!RAW.some(r => inFolders(r.path, new Set([f])))) folders.delete(f);
  for (const i of ITEMS) i.files = i.files.filter(f => !moved.has(f.path));
  const left = new Set(ITEMS.map(i => i.id));
  for (const k in G) G[k] = G[k].map(g => Object.assign(g.filter(i => left.has(i.id)), { sure: g.sure, by: g.by })).filter(g => g.length > 1);
  C = new Choices(G);
  const grouped = new Map(Object.values(G).flat(2).map(i => [i.id, i]));
  for (const id of marks) if (grouped.has(id)) C.set([grouped.get(id)], true, true);
  C.gone = goneWith(ITEMS, folders);
}
function save(name, text, type) { const u = URL.createObjectURL(new Blob([text], { type })), a = h('a', { href: u, download: name }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 1e4); }
let toastT; function toast(t) { const e = $('#toast'); e.textContent = t; e.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => e.hidden = true, 4000); }

// ---------- Wiring ----------
const fromInput = el => { const l = [...el.files].map(f => ({ path: f.webkitRelativePath || f.name, file: f })); el.value = ''; scan(l); };
$('#zips').onchange = e => fromInput(e.target); $('#dir').onchange = e => fromInput(e.target);
$('#pickzip').onclick = () => $('#zips').click(); $('#pickdir').onclick = () => $('#dir').click();
$('#cancel').onclick = () => { cancelled = true; };
$('#again').onclick = () => show('start'); $('#golist').onclick = () => { result = null; tab = 'list'; render(); scrollTo(0, 0); };
$('#viewer-close').onclick = () => $('#viewer').close();
addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('over'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('over'); });
addEventListener('drop', async e => {
  e.preventDefault(); document.body.classList.remove('over'); if ($('#start').hidden) return;
  // Chrome can't walk dropped folders on a page opened from disk, so only plain files are read here.
  const items = [...e.dataTransfer.items].filter(i => i.kind === 'file'), folder = items.some(i => i.webkitGetAsEntry?.()?.isDirectory);
  if (folder) { $('#error').textContent = 'Folders can’t be dropped here. Use the “Choose a folder” button instead.'; $('#error').hidden = false; return; }
  scan(items.map(i => i.getAsFile()).filter(Boolean).map(f => ({ path: f.name, file: f })));
});
