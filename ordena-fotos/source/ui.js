const $ = s => document.querySelector(s);
function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) k in e && k !== 'list' ? e[k] = v : e.setAttribute(k, v);
  e.append(...kids.flat().filter(k => k !== null && k !== undefined && k !== false)); return e;
}
const num = n => n.toLocaleString('ca');
const fmt = b => b >= 1e9 ? num(+(b / 1e9).toFixed(2)) + ' GB' : b >= 1e6 ? num(+(b / 1e6).toFixed(1)) + ' MB' : num(Math.max(1, Math.round(b / 1e3))) + ' KB';
const plural = (n, one, many = one + 's') => num(n) + ' ' + (n === 1 ? one : many);
const vb = (n, one, many) => n === 1 ? one : many;
const fotos = n => plural(n, 'foto o vídeo', 'fotos i vídeos');
const show = id => { for (const s of ['start', 'scan', 'review', 'folders', 'done']) $('#' + s).hidden = s !== id; scrollTo(0, 0); };
// What the person decided for each photo: {act, ym, seen}. Kept between days, so the review can go on where it stopped.
const keep = items => { if (items.length) cache.putAll(items.map(i => [(MODE === 'sort' ? 'lloc|' : 'tria|') + i.key, { act: i.picked ? i.act : undefined, ym: i.date?.by === 'user' ? [i.date.y, i.date.m] : undefined, seen: i.seen || undefined }])); };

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
  add(`window.ordenaRunJob = (() => { ${$('#worker-src').textContent}\nreturn runJob; })();`);
  if (!window.ordenaRunJob) throw new Error('Aquesta previsualització bloqueja l’anàlisi. Baixa la pàgina i obre-la amb Chrome o Edge.');
  let last = Promise.resolve(), gen = 0;
  return { size: 1, inPage: true, clear() { gen++; }, run(op, src, max) {
    const g = gen, job = last.then(async () => { if (g !== gen) throw new Error('stopped'); await tick(); return window.ordenaRunJob(op, src, max); });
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
  const db = new Promise(r => { try { const q = indexedDB.open('ordena-fotos', 1); q.onupgradeneeded = () => q.result.createObjectStore('r'); q.onsuccess = () => r(q.result); q.onerror = () => r(null); } catch { r(null); } });
  const req = async (mode, f) => { const d = await db; if (!d) return; return new Promise(r => { try { const q = f(d.transaction('r', mode).objectStore('r')); q.onsuccess = () => r(q.result); q.onerror = () => r(); } catch { r(); } }); };
  return { get: k => req('readonly', s => s.get(k)), put: (k, v) => req('readwrite', s => s.put(v, k)),
    putAll: l => req('readwrite', s => { let q; for (const [k, v] of l) q = s.put(v, k); return q; }),
    // Every record whose key starts with p, as a Map without that start.
    all: async p => { const r = IDBKeyRange.bound(p, p + '\uffff'), [k, v] = await Promise.all([req('readonly', s => s.getAllKeys(r)), req('readonly', s => s.getAll(r))]); return new Map((k || []).map((x, n) => [x.slice(p.length), v[n]])); } };
})();
// The path only counts for the content key, which decides what is a duplicate. A picture's look can be reused after the file is moved.
const cacheKey = (op, e, stamp = e.stamp, name = e.name) => [op, 1, op === 'hash' ? e.path : name, e.size, stamp].join('|');
async function cached(op, e, arg, make = () => pool.run(op, e.src, arg)) {
  const k = cacheKey(op, e), hit = await cache.get(k);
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

// ---------- Folders ----------
let MODE = 'compare'; // or 'sort' (file the origin folders by month, where they are) or 'folders' (hand whole month folders to the album)
let LIMIT = { y: 0, m: 0 }; // the year, and maybe month, being worked on. 0: any
const fits = d => (!LIMIT.y || d.y === LIMIT.y) && (!LIMIT.m || d.m === LIMIT.m);
let ROOTS = { album: null, origin: [] }, rootId = 0, cancelled = false, busy = false;
class Cancel extends Error {}
const say = t => { $('#error').textContent = t; $('#error').hidden = !t; };
function drawRoots() {
  const row = (r, drop) => h('li', {}, h('span', {}, h('b', {}, r.name), r.handle ? '' : h('span', { className: 'soft' }, ' (només amb el Terminal)')), h('button', { type: 'button', className: 'btn quiet', 'aria-label': 'Treu ' + r.name, onclick: () => { drop(); drawRoots(); } }, 'Treu'));
  $('#album-list').replaceChildren(...(ROOTS.album ? [row(ROOTS.album, () => { ROOTS.album = null; })] : []));
  $('#origin-list').replaceChildren(...ROOTS.origin.map(r => row(r, () => { ROOTS.origin = ROOTS.origin.filter(x => x !== r); })));
  $('#pick-album').textContent = ROOTS.album ? 'Tria’n un altre' : 'Tria l’àlbum'; $('#pick-album').className = ROOTS.album ? 'btn' : 'btn main';
  $('#pick-origin').textContent = ROOTS.origin.length ? 'Afegeix-ne una altra' : 'Afegeix una carpeta'; $('#pick-origin').className = ROOTS.album && !ROOTS.origin.length ? 'btn main' : 'btn';
  const a = ROOTS.album, at = a?.at, box = $('#only');
  box.hidden = !a;
  if (a) {
    const yr = (t, note) => { const el = h('input', { type: 'number', min: 1900, max: new Date().getFullYear(), value: a.year || '', placeholder: 'tots', style: 'width:6.5em' }); el.oninput = () => { const v = +el.value; a.year = v >= 1900 && v <= new Date().getFullYear() ? v : 0; ready(); }; return [h('label', {}, t, el), h('span', { className: 'soft' }, note)]; };
    box.replaceChildren(...(at?.y ? [h('span', {}, 'Es buscaran només les fotos ', h('b', {}, ofDate(at)), ', perquè has triat aquesta carpeta.')]
      : at ? yr('De quin any és aquesta carpeta de mes? ', 'Cal saber-ho per buscar només les seves fotos.') : yr('Busca només fotos de l’any: ', 'Opcional. També pots triar directament la carpeta d’un any, com “2013”.')));
  }
  ready();
}
function ready() {
  const a = ROOTS.album, o = ROOTS.origin.length; $('#go').disabled = !a || !o || !!(a.at && !a.at.y && !a.year); $('#go-folders').disabled = $('#go').disabled; $('#go-sort').disabled = !o;
}
async function addRoot(role, handle, plainFiles) {
  const root = { id: ++rootId, role, name: handle ? handle.name : plainFiles[0].webkitRelativePath.split('/')[0], handle, plainFiles };
  if (PACKAGE.test(root.name)) return say(`“${root.name}” és una biblioteca d’una aplicació, no una carpeta normal. Si se’n mouen fitxers, es fa malbé. Exporta’n les fotos a una carpeta i tria-la.`);
  const others = [role === 'origin' && ROOTS.album, ...ROOTS.origin].filter(Boolean);
  for (const o of others) if (handle && o.handle && await handle.isSameEntry(o.handle)) return say(o.role === 'album' ? `“${root.name}” ja és l’àlbum. Tria una altra carpeta.` : `“${root.name}” ja és a la llista d’origen.`);
  // "2013" is one year's folder, unless there are other years inside.
  root.at = folderDate(root.name);
  if (root.at && handle) try { for await (const [n, x] of handle.entries()) if (x.kind === 'directory') { const y = parseDir(n).year; if (y && y !== root.at.y) { root.at = null; break; } } } catch {}
  say(''); if (role === 'album') ROOTS.album = root; else ROOTS.origin.push(root);
  drawRoots();
}
async function pick(role) {
  if (!window.showDirectoryPicker) return say('Aquest navegador no pot moure fitxers. Obre aquesta pàgina amb Chrome o Edge en un ordinador.');
  let handle;
  try { handle = await showDirectoryPicker({ id: role, mode: 'readwrite' }); }
  catch (e) { if (e.name !== 'AbortError') say('No s’ha pogut obrir la carpeta: ' + e.message); return; }
  await addRoot(role, handle);
}

// Chrome may ask once per folder, and wants a fresh click for each question.
async function allow(r) {
  if (!r.handle || !r.handle.requestPermission || await r.handle.queryPermission({ mode: 'readwrite' }) === 'granted') return;
  let p; try { p = await r.handle.requestPermission({ mode: 'readwrite' }); } catch (e) { throw new Error(e.name === 'SecurityError' ? `Falta el permís per a “${r.name}”. Torna a prémer el botó i accepta’l.` : `No s’ha pogut obrir “${r.name}”. Comprova que el disc estigui connectat.`); }
  if (p !== 'granted') throw new Error(`Cal que donis permís al navegador per llegir i canviar “${r.name}”.`);
}

// ---------- Scan ----------
let ALBUM, ITEMS = [], ORIGIN = [], NOTES = [], BIN = '', PENDING = 0, enough = false;
let STATS = { move: 0, swap: 0, aside: 0 };
async function each(list, width, label, weight, fn, early) {
  const total = list.reduce((s, x) => s + weight(x), 0) || 1, t0 = Date.now();
  let i = 0, did = 0, n = 0;
  const paint = () => {
    const f = did / total, left = (Date.now() - t0) / f * (1 - f) / 1000;
    $('#stage').textContent = label; $('#bar').value = f;
    $('#detail').textContent = `${num(n)} de ${num(list.length)}` + (f > .02 && left > 20 ? `, queden uns ${left > 90 ? Math.round(left / 60) + ' minuts' : Math.round(left) + ' segons'}` : '');
  };
  paint(); const timer = setInterval(paint, 250);
  try { await Promise.all(Array.from({ length: width }, async () => { while (i < list.length) { if (cancelled) throw new Cancel(); if (early && enough) return; const x = list[i++]; await fn(x); did += weight(x); n++; if (early && n > 20) $('#enough').hidden = false; } })); }
  finally { clearInterval(timer); }
}
const SIDE = /\.(aae|xmp)$/i, JUNK = /^(\.ds_store|\.localized|thumbs\.db|desktop\.ini|icon\r?)$/i;
const isPhoto = n => (IMG.test(n) || VID.test(n)) && !n.startsWith('._');
const skipDir = n => INTERNAL.test(n) ? 'internal' : PACKAGE.test(n) ? 'package' : /^To delete \d{4}-\d\d-\d\d /.test(n) ? 'bin' : n.startsWith('.') ? 'internal' : '';
// Lists a folder: {dirs: [path], files: [{name, dirs, root, h, file?}], left}. `avoid` holds other chosen folders inside this one.
async function listRoot(root, avoid) {
  const out = { dirs: [], files: [], left: {} }, leave = k => { out.left[k] = (out.left[k] || 0) + 1; };
  const take = (name, dirs, x) => { if (JUNK.test(name) || name.startsWith('._')) return; out.files.push({ name, dirs, root, ...x }); };
  if (root.plainFiles) {
    const dirs = new Map();
    for (const f of root.plainFiles) {
      const p = f.webkitRelativePath.split('/').slice(1), name = p.pop(), bad = p.map(skipDir).find(Boolean);
      if (bad) { if (isPhoto(name)) leave(bad); continue; }
      p.forEach((_, i) => dirs.set(p.slice(0, i + 1).join('/'), p.slice(0, i + 1)));
      take(name, p, { file: f });
    }
    out.dirs = [...dirs.values()]; return out;
  }
  const walk = async (handle, path) => {
    if (cancelled) throw new Cancel();
    const subs = [];
    try {
      for await (const [name, x] of handle.entries()) {
        if (x.kind === 'file') { take(name, path, { h: x }); continue; }
        const bad = skipDir(name), p = [...path, name];
        if (bad) { leave('d-' + bad); continue; }
        if (avoid.some(a => a.join('/') === p.join('/'))) continue;
        subs.push([x, p]);
      }
    } catch (e) { if (!path.length) throw new Error(`No s’ha pogut llegir “${root.name}”. Comprova que el disc estigui connectat i torna a triar la carpeta.`); leave('unreadable'); return; }
    $('#detail').textContent = `${num(out.files.length)} fitxers a “${root.name}”`;
    for (const [x, p] of subs) { out.dirs.push(p); await walk(x, p); }
  };
  await walk(root.handle, []); return out;
}
// Photos and videos as items, with the small files that go with them (.aae, .xmp).
async function makeItems(list, label) {
  const media = list.files.filter(f => isPhoto(f.name)), bad = [];
  await each(media, 16, label, () => 1, async f => { try { f.file ||= await f.h.getFile(); f.size = f.file.size; f.stamp = 'm' + f.file.lastModified; } catch { bad.push(f); } });
  const sides = new Map();
  for (const f of list.files) if (SIDE.test(f.name)) { const k = [...f.dirs, plain(stemOf(f.name))].join('/'); sides.set(k, [...(sides.get(k) || []), f]); }
  const out = [];
  for (const f of media.sort((a, b) => VID.test(a.name) - VID.test(b.name))) {
    if (!f.size) continue;
    const path = [f.root.name, ...f.dirs, f.name].join('/'), id = f.root.id + ':' + path;
    const i = { id, root: f.root, name: f.name, dirs: f.dirs, dir: f.dirs.join('/'), size: f.size, kind: IMG.test(f.name) ? 'image' : 'video', files: [f], albums: [], service: 'files', edited: false, fav: false, taken: 0, act: '',
      entry: { path, name: f.name, size: f.size, stamp: f.stamp, src: { file: f.file } } };
    for (const k of [plain(stemOf(f.name)), plain(f.name)]) for (const s of sides.get([...f.dirs, k].join('/')) || []) {
      try { s.file ||= await s.h.getFile(); s.size = s.file.size; s.stamp = 'm' + s.file.lastModified; i.files.push(s); } catch {}
      sides.delete([...f.dirs, k].join('/'));
    }
    out.push(i);
  }
  return { items: out, bad: bad.length };
}
const stamp = () => { const d = new Date(); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}.${two(d.getMinutes())}.${two(d.getSeconds())}`; };
// Asks for permission, starts the workers and lists the folders.
async function openRoots(roots) {
  say(''); cancelled = enough = false; NOTES = []; HIDDEN = []; $('#enough').hidden = $('#more').hidden = $('#others').hidden = true;
  const a = ROOTS.album; LIMIT = { y: a?.at?.y || a?.year || 0, m: a?.at?.m || 0 };
  if (!globalThis.crypto?.subtle || !globalThis.OffscreenCanvas) throw new Error('A aquest navegador li falta alguna cosa que l’anàlisi necessita. Obre la pàgina amb Chrome o Edge actualitzats.');
  for (const r of roots) await allow(r);
  show('scan'); $('#stage').textContent = 'Llegint les carpetes'; $('#bar').removeAttribute('value'); $('#detail').textContent = ''; $('#scanhint').textContent = 'Mantén aquesta pestanya oberta i al davant, i que l’ordinador no s’adormi. La primera vegada és llarga. Si l’atures, un altre dia continua on s’ha quedat.';
  pool ||= await startPool(); navigator.storage?.persist?.().catch(() => {}); // asks the browser not to clear what is saved here
  const lists = new Map();
  for (const r of roots) {
    const avoid = [];
    if (r.handle) for (const o of roots) if (o !== r && o.handle) { const p = await r.handle.resolve(o.handle); if (p && p.length) avoid.push(p); }
    lists.set(r, await listRoot(r, avoid));
  }
  return lists;
}
const albumBook = list => { const a = ROOTS.album, b = makeBook(a, list.dirs, LIMIT.m || a.at?.y ? { ...LIMIT } : null, true); fileNames(b, list); return b; };
const fileNames = (b, list) => { for (const d of [[], ...list.dirs]) b.names.set(d.map(plain).join('/'), new Set()); for (const f of list.files) b.names.get(f.dirs.map(plain).join('/'))?.add(plain(f.name)); };
const kd = f => f.root.id + ':' + f.dirs.join('/');
const remember = () => cache.put('folders', { album: ROOTS.album?.handle, origin: ROOTS.origin.map(r => r.handle).filter(Boolean), year: ROOTS.album?.year, mode: MODE });
// Google Takeout keeps each photo's date in a .json beside it.
async function readCars(origin, jsons) {
  const cars = new Map();
  for (const j of jsons) cars.set(kd(j), [...(cars.get(kd(j)) || []), j]);
  for (const [k, l] of cars) cars.set(k, sidecarIndex(l));
  const withCar = origin.map(i => [i, cars.has(kd(i)) && findSidecar(nameForms(i.name).forms, cars.get(kd(i)))]).filter(x => x[1]);
  await each(withCar, 8, 'Llegint les dates de Google Takeout', () => 1, async ([i, j]) => { try { const m = JSON.parse(await (j.file || await j.h.getFile()).text()); i.car = saneDate(Number(m.photoTakenTime?.timestamp) || 0); } catch {} });
}
const setDate = i => { i.date = dateItem(i, { own: i.own, sidecar: i.car, disk: i.files[0].file.lastModified / 1000 }); };
// The moving half of a Live Photo goes with its picture.
function pairDates(origin) {
  const shots = new Map(), k = i => kd(i) + '/' + plain(stemOf(i.name));
  for (const i of origin) if (i.kind === 'image' && i.date?.sure) shots.set(k(i), i.date);
  for (const i of origin) if (i.kind === 'video') { const d = shots.get(k(i)); if (d) i.date = d; }
}
async function readOrigins(lists) {
  const origin = [], jsons = []; let bad = 0;
  for (const o of ROOTS.origin) { const r = await makeItems(lists.get(o), 'Llegint les carpetes d’origen'); origin.push(...r.items); bad += r.bad; jsons.push(...lists.get(o).files.filter(f => /\.json$/i.test(f.name))); }
  if (!origin.length) throw new Error('No hi ha cap foto ni vídeo a les carpetes d’origen. ' + (bad ? 'Hi ha fitxers que no s’han pogut llegir: comprova que el disc estigui connectat.' : 'Tria’n unes altres.'));
  origin.sort((a, b) => a.root.id - b.root.id || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
  await readCars(origin, jsons); return { origin, bad };
}
// Puts back what was decided on other days.
async function restore(origin) {
  const saved = await cache.all(MODE === 'sort' ? 'lloc|' : 'tria|'); let before = {}; try { if (MODE === 'compare') before = JSON.parse(localStorage.getItem('ordena-fotos:tria')) || {}; } catch {}
  for (const o of origin) {
    const s = saved.get(o.key) || {}, act = 'act' in s && s.act !== undefined ? s.act : before[o.id.slice(o.id.indexOf(':'))];
    if (s.ym) { const was = o.date; o.date = { y: s.ym[0], m: s.ym[1], t: 0, by: 'user', sure: true }; if (!canGo(o)) o.date = was; }
    if (s.seen) o.seen = true;
    if (act !== undefined && (act !== 'swap' || (o.match && inAlbum(o.match))) && !(act === 'move' && !canGo(o))) { o.act = act; o.picked = true; }
  }
  STATS = { ...STATS, ...await cache.get('stats') };
}
function noteFolders(lists, bad) {
  const lo = {}; for (const l of lists.values()) for (const k in l.left) lo[k] = (lo[k] || 0) + l.left[k];
  if ((lo['d-package'] || 0) + (lo.package || 0)) NOTES.push('No s’ha mirat dins de les biblioteques i aplicacions, com la de Fotos d’Apple, perquè si se’n mouen fitxers es fan malbé.');
  if (lo.unreadable) NOTES.push(`${plural(lo.unreadable, 'carpeta', 'carpetes')} no ${vb(lo.unreadable, 's’ha', 's’han')} pogut llegir.`);
  if (bad) NOTES.push(`${plural(bad, 'fitxer')} no ${vb(bad, 's’ha', 's’han')} pogut llegir. Si són a l’iCloud, baixa’ls primer a l’ordinador.`);
}
async function openReview() {
  if (PENDING) NOTES.unshift(`Falten ${plural(PENDING, 'foto o vídeo', 'fotos i vídeos')} d’origen per mirar, perquè has començat la revisió abans. Prem “Continua l’anàlisi” quan vulguis: el que ja s’ha mirat no es repeteix.`);
  $('#more').hidden = !PENDING; $('#others').hidden = !HIDDEN.length;
  $('#others button').textContent = `Mostra també ${num(HIDDEN.length)} sense data clara`;
  $('#notes').replaceChildren(...NOTES.map(n => h('li', {}, n)));
  const last = await cache.get(partKey());
  scope = last !== undefined ? last : ''; if (scope && !left(scope)) scope = '';
  if (!scope && last === undefined && !LIMIT.y && left('') > 300) scope = parts().find(p => /^y/.test(p.k))?.k || ''; // too many for one sitting: begin with one year
  enter(scope);
}
const partKey = () => MODE === 'compare' ? 'part' : 'part-' + MODE;
const failed = e => { pool?.clear(); show('start'); if (!(e instanceof Cancel)) { say(e.message); console.error(e); } };
const run = mode => { MODE = mode; return mode === 'sort' ? scanSort() : mode === 'folders' ? scanFolders() : scan(); };

// Reads only the dates of the origin photos, to file them by year and month inside their own origin folder.
async function scanSort() {
  try {
    const lists = await openRoots([...ROOTS.origin, ...(ROOTS.album ? [ROOTS.album] : [])]); LIMIT = { y: 0, m: 0 };
    const { origin: all, bad } = await readOrigins(lists);
    await each(all, pool.size, 'Llegint les dates de les fotos', () => 1, async i => { try { i.own = await cached('when', i.entry, i.name); } catch {} setDate(i); i.ready = true; }, true);
    $('#enough').hidden = true;
    const origin = all.filter(i => i.ready); PENDING = all.length - origin.length; pairDates(origin);
    ALBUM = ROOTS.album ? albumBook(lists.get(ROOTS.album)) : null;
    SORT = new Map(ROOTS.origin.map(r => { const b = makeBook(r, lists.get(r).dirs, r.at?.y && !r.at.m ? r.at : null, false); fileNames(b, lists.get(r)); return [r, b]; }));
    // Named the way the album does it, or else the way the origins already do.
    const own = [...SORT.values()].map(b => b.learned).sort((a, b) => b.seen - a.seen)[0], like = ALBUM && (ALBUM.learned.seen || !own.seen) ? ALBUM.learned : own; LEARNT = { ...like, prefix: [], from: like === own ? 'origin' : 'album' };
    KEEPSUB = !!await cache.get('keepsub'); setPattern(LEARNT);
    let placed = 0; ITEMS = []; ORIGIN = [];
    for (const o of origin) {
      const b = SORT.get(o.root), d = o.date;
      if (d?.sure && b.recs.some(r => r.y === d.y && r.m === d.m && (!r.at.extra || r.yearTpl) && realPath(b, r.path).every((x, n) => o.dirs[n] === x))) { placed++; continue; }
      o.key = o.entry.path + '|' + o.size; o.state = 'new'; o.match = null; o.tab = d?.sure ? 'new' : 'undated'; o.part = d?.sure ? { y: d.y, m: d.m } : null; o.event = eventName(o.dirs); o.plan = o.act = d?.sure ? 'move' : ''; ORIGIN.push(o);
    }
    await restore(ORIGIN); applySubs(); remember();
    $('#scanned').textContent = `Mirades ${fotos(origin.length)} d’origen. ${placed ? `${num(placed)} ja ${vb(placed, 'és', 'són')} a la carpeta del seu mes.` : ''}`;
    noteFolders(lists, bad); await openReview();
  } catch (e) { failed(e); }
}
let SORT = new Map(), LEARNT = null, KEEPSUB = false, HIDDEN = [];
const books = () => MODE === 'sort' ? [...SORT.values()] : [ALBUM];
const bookOf = o => MODE === 'sort' ? SORT.get(o.root) : ALBUM;
const canGo = o => !!o.date && !!monthDir(bookOf(o), o.date.y, o.date.m);
const setPattern = q => { for (const b of books()) { b.pattern = { ...q, prefix: b.strict ? b.learned.prefix : [], yearTpl: b.base ? '{Y}' : q.yearTpl }; b.memo = null; } };
const applySubs = () => { for (const o of ORIGIN) o.sub = KEEPSUB && o.event || ''; };

// ---------- Whole month folders ----------
// Month folders of the origins that the album doesn't have, to hand over in one go.
async function scanFolders() {
  try {
    const lists = await openRoots([ROOTS.album, ...ROOTS.origin]), al = lists.get(ROOTS.album); ALBUM = albumBook(al); remember(); STATS = { ...STATS, ...await cache.get('stats') };
    const under = (l, p) => l.files.filter(f => p.every((x, n) => f.dirs[n] === x)), rows = [], taken = new Map();
    const has = (y, m) => ALBUM.month ? al.files.some(f => isPhoto(f.name)) : ALBUM.recs.some(r => r.y === y && r.m === m && under(al, realPath(ALBUM, r.path)).some(f => isPhoto(f.name)));
    for (const root of ROOTS.origin) {
      const l = lists.get(root), b = makeBook(root, l.dirs, root.at?.y && !root.at.m ? root.at : null, false), recs = b.recs.map(r => ({ r, path: realPath(b, r.path) }));
      if (root.at?.y && root.at.m) recs.push({ r: { ...root.at, at: { extra: false } }, path: [] });
      for (const { r, path } of recs) {
        if (!fits(r) || recs.some(q => q.path !== path && q.path.length < path.length && q.path.every((x, n) => path[n] === x))) continue;
        const files = under(l, path), photos = files.filter(f => isPhoto(f.name)).length, d = monthDir(ALBUM, r.y, r.m); if (!photos || !d) continue;
        const to = r.at.extra && path.length && d.path.length ? [...d.path.slice(0, -1), path[path.length - 1]] : d.path, k = to.map(plain).join('/'), ym = r.y * 100 + r.m;
        const row = { root, path, files, photos, to, ym, on: false, why: '' };
        if (has(r.y, r.m)) row.why = 'album'; else if (taken.has(k) || (taken.has(ym) && taken.get(ym) !== root)) row.why = 'twice'; else { row.on = true; taken.set(k, root); taken.set(ym, root); }
        rows.push(row);
      }
    }
    FOLDERS = rows.sort((a, b) => b.ym - a.ym); noteFolders(lists, 0); show('folders'); drawFolders();
  } catch (e) { failed(e); }
}
let FOLDERS = [];
function drawFolders() {
  const free = FOLDERS.filter(r => !r.why), twice = FOLDERS.filter(r => r.why === 'twice'), there = FOLDERS.filter(r => r.why === 'album'), on = free.filter(r => r.on);
  const name = r => showDir([r.root.name, ...r.path]);
  const li = r => h('li', {}, r.why ? h('span', {}, h('b', {}, name(r)), ` · ${fotos(r.photos)}`) : h('label', {}, h('input', { type: 'checkbox', checked: r.on, onchange: e => { r.on = e.target.checked; drawFolders(); } }), ' ', h('b', {}, name(r)), ` · ${fotos(r.photos)} · anirà a `, h('b', {}, showDir([ROOTS.album.name, ...r.to]))));
  const btn = (t, f, c = 'btn quiet', off = false) => h('button', { type: 'button', className: c, disabled: off, onclick: f }, t);
  const all = v => () => { free.forEach(r => r.on = v); drawFolders(); }, y = scrollY;
  $('#folders-body').replaceChildren(...[
    ...NOTES.map(n => h('p', { className: 'soft' }, n)),
    !FOLDERS.length ? h('div', { className: 'result' }, h('p', {}, `No hi ha cap carpeta de mes${LIMIT.y ? ' del ' + LIMIT.y : ''} a les carpetes d’origen. Primer ordena-les per anys i mesos.`), btn('Ordena les carpetes d’origen', () => run('sort'), 'btn main')) : null,
    free.length ? h('h2', {}, 'No existeixen a l’àlbum') : null,
    free.length ? h('p', { className: 'blurb' }, 'Es mouen senceres, amb tots els fitxers i subcarpetes que tenen a dins. No es comprova si alguna foto és repetida en un altre mes de l’àlbum.') : null,
    free.length ? h('ul', { className: 'sumlist' }, ...free.map(li)) : null,
    free.length ? h('div', { className: 'bulk' }, btn(on.length ? `Mou ${plural(on.length, 'carpeta', 'carpetes')} a l’àlbum` : 'Mou-les a l’àlbum', () => moveFolders(on), 'btn main', !on.length), btn('Marca-les totes', all(true)), btn('Cap', all(false))) : null,
    twice.length ? h('h2', {}, 'El mateix mes és en una altra carpeta d’origen') : null,
    twice.length ? h('p', { className: 'blurb' }, 'Només se’n mou una de sencera. Després, aquestes es podran comparar amb l’àlbum foto a foto.') : null, twice.length ? h('ul', { className: 'sumlist' }, ...twice.map(li)) : null,
    there.length ? h('h2', {}, 'Ja existeixen a l’àlbum') : null,
    there.length ? h('p', { className: 'blurb' }, 'Aquestes no es mouen senceres, perquè podrien tenir fotos repetides. Compara-les foto a foto.') : null, there.length ? h('ul', { className: 'sumlist' }, ...there.map(li)) : null,
    there.length ? h('div', { className: 'bulk' }, btn('Compara-les amb l’àlbum', () => run('compare'), 'btn' + (free.length ? '' : ' main'))) : null,
    h('div', { id: 'terminal' }), h('div', { className: 'bulk' }, btn('Canvia les carpetes', () => show('start')))].filter(Boolean));
  scrollTo(0, y);
}
async function moveFolders(rows) {
  const files = rows.flatMap(r => r.files.map(f => ({ f, r }))), ops = [], lost = []; cancelled = false; show('scan'); $('#scanhint').textContent = '';
  try { await each(files, 16, 'Preparant les carpetes', () => 1, async ({ f }) => { try { f.file ||= await f.h.getFile(); f.size = f.file.size; f.stamp = 'm' + f.file.lastModified; } catch { lost.push([f.root.name, ...f.dirs, f.name].join('/')); f.size = undefined; } }); } catch { show('folders'); return; }
  for (const { f, r } of files) if (f.size !== undefined) ops.push({ kind: 'move', item: { root: f.root, dirs: f.dirs, name: f.name, entry: { path: [f.root.name, ...f.dirs, f.name].join('/'), name: f.name, size: f.size, stamp: f.stamp } }, files: [{ f, root: ALBUM.root, path: [...r.to, ...f.dirs.slice(r.path.length), f.name] }] });
  if (usedRoots(ops).every(r => r.handle)) { show('folders'); return runMoves(ops, lost.map(p => p + ': no s’ha pogut llegir')); }
  show('folders'); useTerminal(ops);
}

async function scan() {
  try {
    const lists = await openRoots([ROOTS.album, ...ROOTS.origin]), al = lists.get(ROOTS.album); ALBUM = albumBook(al);
    const { items: album, bad: badA } = await makeItems(al, 'Llegint l’àlbum'); let { origin, bad } = await readOrigins(lists); bad += badA;

    // First the album, then the origin photo by photo, so that the review can begin before every origin photo has been looked at.
    let unread = 0, undecoded = 0, unplayed = 0, vids = 0; const vq = [];
    const video = async i => { while (vids >= 2) await new Promise(r => vq.push(r)); vids++; try { return await cached('vmeta', i.entry, 0, () => readVideo(i.entry, false)); } finally { vids--; vq.shift()?.(); } };
    const look = async i => {
      if (i.kind === 'video') try { i.fp = await video(i); } catch { if (i.root.role === 'origin') unplayed++; }
      else if (!NODECODE.test(i.name)) try { i.fp = await cached('fp', i.entry); i.own = i.fp.t; } catch { undecoded++; }
      if (i.root.role === 'origin' && (i.kind === 'video' || !i.fp)) try { i.own = await cached('when', i.entry, i.name); } catch {}
    };
    const has = k => origin.some(i => i.kind === k), im = has('image'), vi = has('video');
    await each(album.filter(i => i.kind === 'image' ? im && !NODECODE.test(i.name) : vi), pool.size, 'Mirant l’àlbum', () => 1, look);
    const sizes = new Map(), ours = new Map(), known = new Set(), first = new Map(), summed = new Map();
    for (const i of album) sizes.set(i.size, [...(sizes.get(i.size) || []), i]);
    for (const i of origin) ours.set(i.size, (ours.get(i.size) || 0) + 1);
    const sum = async i => { try { i.hash = await cached('hash', i.entry); } catch { unread++; } };
    await each(origin, pool.size, 'Mirant les fotos d’origen', () => 1, async i => {
      if (LIMIT.y) { // the date is quick to read, and settles most photos from other years without looking at them
        try { i.own = await cached('when', i.entry, i.name); } catch {}
        setDate(i); if (i.date?.sure && !fits(i.date)) { i.out = i.ready = true; return; }
      }
      const twins = sizes.get(i.size);
      if (twins || ours.get(i.size) > 1) {
        if (twins && !summed.has(i.size)) summed.set(i.size, Promise.all(twins.map(async t => { await sum(t); if (t.hash) known.add(t.hash); })));
        await Promise.all([sum(i), summed.get(i.size)]);
      }
      // Identical files need to be looked at only once, and not at all when the album already has them.
      if (i.hash && known.has(i.hash)) { i.ready = true; return; }
      const o = i.hash && first.get(i.hash);
      if (o) { await o.looked; i.fp = o.fp; i.own = o.own; } else { if (i.hash) first.set(i.hash, i); i.looked = look(i); await i.looked; }
      i.ready = true;
    }, true);
    $('#enough').hidden = true;
    const total = origin.length; origin = origin.filter(i => i.ready); PENDING = total - origin.length;
    const looked = origin; origin = origin.filter(i => !i.out);
    const reps = new Map();
    for (const i of origin) if (!i.hash || !known.has(i.hash)) { const k = i.hash || i.id; reps.set(k, [...(reps.get(k) || []), i]); }
    const raws = origin.filter(i => i.kind === 'image' && NODECODE.test(i.name)).length;
    const clips = [...reps.values()].filter(g => g[0].kind === 'video'), old = vi ? album.filter(i => i.kind === 'video').map(i => [i]) : [];
    const seen = [...clips, ...old].filter(g => g[0].fp).sort((a, b) => a[0].fp.d - b[0].fp.d), twin = new Set();
    seen.forEach((g, n) => { for (let j = n + 1; j < seen.length && sameLength(g[0].fp.d, seen[j][0].fp.d); j++) if (g[0].root.role === 'origin' || seen[j][0].root.role === 'origin') { twin.add(g); twin.add(seen[j]); } });
    await each([...twin], 2, 'Comparant vídeos de la mateixa durada', () => 1, async g => { try { const f = await cached('vframes', g[0].entry, 0, () => readVideo(g[0].entry, true)); g.forEach(i => i.fp = f); } catch { unplayed++; } });

    $('#stage').textContent = 'Comparant amb l’àlbum'; $('#detail').textContent = ''; $('#bar').removeAttribute('value'); await tick();
    for (const i of album) i.taken = i.own || 0;
    for (const i of origin) { i.taken = i.own || i.car || 0; setDate(i); i.tiny = !!(i.kind === 'image' && i.fp && Math.max(i.fp.w, i.fp.h_) <= 320); }
    pairDates(looked); if (LIMIT.y) origin = origin.filter(i => !i.date?.sure || fits(i.date));
    const elsewhere = looked.length - origin.length;
    for (const i of origin) if (i.date && !i.date.sure && !canGo(i)) i.date = null; // a doubtful date from another year is no help here
    await matchItems(album, origin); if (cancelled) throw new Cancel();
    const partOf = o => { const at = o.match && o.state !== 'similar' && (inAlbum(o.match) ? ALBUM.month || folderMonth(ALBUM.base ? [ALBUM.base, ...o.match.dirs] : o.match.dirs) : o.match !== o && partOf(o.match)); return at || (o.date?.sure ? { y: o.date.y, m: o.date.m } : null); };
    for (const o of origin) {
      o.key = o.entry.path + '|' + o.size;
      o.tab = o.state === 'new' ? (o.date?.sure && !o.tiny ? 'new' : 'undated') : o.state;
      o.part = o.tab === 'undated' ? null : partOf(o);
      o.plan = suggest(o); o.act = o.state === 'new' || o.state === 'same' ? o.plan : '';
    }
    await restore(origin);
    // With a year chosen, a photo with no clear date is shown if it matches something from that year, or if its folder or file says that year.
    const belongs = o => { if (!LIMIT.y || (ALBUM.strict && (ALBUM.base || ALBUM.month) && o.match && inAlbum(o.match) && o.state !== 'similar')) return true; const p = partOf(o); return p ? fits(p) : o.guess === LIMIT.y; };
    HIDDEN = origin.filter(o => !belongs(o)); origin = origin.filter(belongs);
    ITEMS = album; ORIGIN = origin; remember();

    const count = (l, k) => l.filter(i => i.kind === k).length;
    $('#scanned').textContent = `Comparades ${plural(count(origin, 'image'), 'foto')} i ${plural(count(origin, 'video'), 'vídeo')} d’origen amb ${plural(count(album, 'image'), 'foto')} i ${plural(count(album, 'video'), 'vídeo')} de “${ROOTS.album.name}”.` + (elsewhere ? ` ${fotos(elsewhere)} d’altres dates no s’han comparat.` : '');
    noteFolders(lists, bad + unread);
    if (raws) NOTES.push(`${plural(raws, 'foto')} en format RAW o TIFF: només se’n troben les còpies idèntiques.`);
    if (undecoded) NOTES.push(`${plural(undecoded, 'foto')} no ${vb(undecoded, 's’ha', 's’han')} pogut mostrar (format desconegut o malmeses). Només se’n troben les còpies idèntiques.`);
    if (unplayed) NOTES.push(`${plural(unplayed, 'vídeo')} no ${vb(unplayed, 's’ha', 's’han')} pogut reproduir aquí. Només se’n troben les còpies idèntiques.`);
    if (!album.length) NOTES.push('L’àlbum no té cap foto. Si no és el que esperaves, comprova que hagis triat la carpeta correcta.');
    await openReview();
  } catch (e) { failed(e); }
}

// ---------- Review ----------
// ---------- Parts: a year, a month or an origin folder at a time ----------
let scope = '', showSeen = false;
const folderKey = o => 'f' + [o.root.name, ...o.dirs.slice(0, 1)].join('/');
const inPart = (o, k) => !k || (k === '?' ? !o.part : k[0] === 'f' ? folderKey(o) === k : !!o.part && (k[0] === 'y' ? 'y' + o.part.y === k : `m${o.part.y}-${two(o.part.m)}` === k));
const left = k => ORIGIN.reduce((n, o) => n + (!o.seen && inPart(o, k)), 0);
// Every part with its count of photos still to review: years with their months (newest first), undated, and origin folders.
function parts() {
  const n = new Map(), add = (k, t, o) => { const p = n.get(k) || n.set(k, { k, t, left: 0, all: 0 }).get(k); p.all++; if (!o.seen) p.left++; };
  for (const o of ORIGIN) {
    if (o.part) { add('y' + o.part.y, 'Tot el ' + o.part.y, o); add(`m${o.part.y}-${two(o.part.m)}`, MONTHS.ca.full[o.part.m - 1] + ' ' + o.part.y, o); } else add('?', 'Sense mes clar', o);
    add(folderKey(o), folderKey(o).slice(1).split('/').join(' / '), o);
  }
  if (scope && !n.has(scope)) { // the part just finished stays on the list, so that "next" follows on from it
    const k = scope, m = k.match(/^m(\d+)-(\d+)$/); n.set(k, { k, t: m ? MONTHS.ca.full[m[2] - 1] + ' ' + m[1] : k[0] === 'y' ? 'Tot el ' + k.slice(1) : k === '?' ? 'Sense mes clar' : k.slice(1).split('/').join(' / '), left: 0, all: 0 });
  }
  const yr = p => p.k.slice(1, 5), rank = p => p.k === '?' ? 1 : p.k[0] === 'f' ? 2 : 0;
  return [...n.values()].sort((a, b) => rank(a) - rank(b) || (rank(a) === 2 ? (a.t < b.t ? -1 : 1) : yr(a) !== yr(b) ? yr(b) - yr(a) : a.k[0] !== b.k[0] ? (a.k[0] === 'y' ? -1 : 1) : a.k < b.k ? 1 : -1));
}
const kindOf = k => k[0] === 'f' ? 'f' : k[0] === 'm' ? 'm' : 'y';
const nextPart = () => { const l = parts().filter(p => p.k === scope || (p.left && (kindOf(p.k) === kindOf(scope || 'y') || (p.k === '?' && scope[0] !== 'f')))), at = l.findIndex(p => p.k === scope), after = [...l.slice(at + 1), ...l.slice(0, Math.max(0, at))]; return after.find(p => p.left && p.k !== scope); };
const partName = k => k ? parts().find(p => p.k === k)?.t || 'aquesta part' : 'tot';
const listed = () => ORIGIN.filter(o => inPart(o, scope) && (showSeen || !o.seen));
// Opens a part, on the first tab with something in it.
function enter(k) {
  scope = k; cache.put(partKey(), k); page = 1; open.clear();
  const l = listed(); tab = Object.keys(tabsNow()).find(t => l.some(o => o.tab === t)) || 'new'; show('review'); render();
}
const setSeen = (items, on) => { for (const o of items) o.seen = on || undefined; keep(items); };
function partBar() {
  const ps = parts(), opt = p => h('option', { value: p.k, selected: p.k === scope }, `${p.t} (${p.left ? num(p.left) : 'fet'})`), grp = (t, l) => l.length ? h('optgroup', { label: t }, ...l.map(opt)) : '';
  const sel = h('select', { 'aria-label': 'Part que estàs revisant', onchange: () => enter(sel.value) }, h('option', { value: '', selected: !scope }, `Tot (${num(left(''))})`),
    grp('Per any i mes', ps.filter(p => p.k[0] !== 'f')), grp('Per carpeta d’origen', ps.filter(p => p.k[0] === 'f')));
  const nx = nextPart(), all = ORIGIN.length, seen = ORIGIN.filter(o => o.seen).length, did = STATS.move + STATS.swap + STATS.aside;
  return [h('div', { className: 'line' }, h('label', {}, h('b', {}, 'Part: '), sel), nx ? h('button', { type: 'button', className: 'btn', onclick: () => enter(nx.k) }, `Següent: ${nx.t}`) : null,
    seen ? h('label', {}, h('input', { type: 'checkbox', checked: showSeen, onchange: e => { showSeen = e.target.checked; page = 1; render(); } }), ` Mostra les ja revisades (${num(seen)})`) : null),
  h('span', { className: 'soft' }, `Queden ${fotos(left(''))} per revisar.` + (MODE === 'sort' ? (STATS.sort ? ` Fins ara: ${plural(STATS.sort, 'ordenada', 'ordenades')}.` : '') : did ? ` Fins ara: ${num(STATS.move)} a l’àlbum, ${num(STATS.swap)} substituïdes i ${num(STATS.aside)} a “To delete”.` : '') + ' Pots plegar quan vulguis: tot queda desat en aquest navegador.')];
}

let tab = 'new', page = 1; const open = new Map(); // folder -> how many photos are shown
const PAGE = 24, STEP = 12;
const TABS = {
  new: ['No són a l’àlbum', 'Fotos i vídeos que no hem trobat a l’àlbum, agrupats per la carpeta on aniran. Ja estan marcats per moure.'],
  undated: ['Cal revisar el mes', 'Tampoc són a l’àlbum, però no se sap del cert quan es van fer, o són imatges molt petites. El mes proposat surt de la data del fitxer al disc, que sovint és la d’una còpia. Tria el mes i marca les que vulguis moure.'],
  same: ['Idèntiques', 'Còpies exactes d’una foto que ja és a l’àlbum o en una altra carpeta d’origen. Ja estan marcades per anar a la carpeta “To delete”. L’altra còpia es queda.'],
  version: ['Mateixa foto, altra versió', 'La mateixa foto o vídeo desat amb una altra mida o qualitat. Es proposa quedar-se la de més resolució i, si és igual, la que pesa més. Tria quina et quedes: sota de cada foto veuràs què li passarà. L’altra va a la carpeta “To delete”, no s’esborra.'],
  similar: ['Semblants', 'Fotos diferents d’una de l’àlbum, però que s’hi assemblen i es van fer amb menys de dos minuts de diferència. Mira-les bé, perquè cada una és única. Sota de cada foto veuràs què li passarà segons el que triïs.'],
};
const SORTTABS = {
  new: ['Per ordenar', 'Fotos i vídeos agrupats per la carpeta d’any i mes on aniran, dins de la seva mateixa carpeta d’origen. Ja estan marcats per moure.'],
  undated: ['Cal triar el mes', 'No se sap del cert quan es van fer. El mes proposat surt de la data del fitxer al disc, que sovint és la d’una còpia. Tria el mes i marca les que vulguis ordenar.'],
};
const tabsNow = () => MODE === 'sort' ? SORTTABS : TABS;
const BY = { meta: 'data de la foto', takeout: 'data de Google Takeout', name: 'segons el nom del fitxer', folder: 'segons la carpeta on és', disk: 'data del fitxer, poc fiable', user: 'mes triat per tu' };
const showDir = p => p.join(' / ') || 'carpeta principal';
const ofDate = d => d.m ? (/^[ao]/.test(MONTHS.ca.full[d.m - 1]) ? 'd’' : 'de ') + monthName(d) : 'del ' + d.y;
const monthName = d => d ? MONTHS.ca.full[d.m - 1] + " " + d.y : 'sense data';
const pickAct = (items, act) => { for (const i of items) { i.picked = true; i.seen = undefined; i.act = act === 'swap' && !(i.match && inAlbum(i.match)) ? '' : act === 'move' && !canGo(i) ? '' : act; } keep(items); };
const thumbs = new Map();
const watcher = new IntersectionObserver(es => { for (const e of es) if (e.isIntersecting) { watcher.unobserve(e.target); e.target.load(); } }, { rootMargin: '300px' });
function picture(i) {
  const box = h('button', { className: 'pic', type: 'button', title: 'Mira-la de prop', 'aria-label': 'Mira de prop ' + i.name, onclick: () => preview(i) });
  if (i.kind !== 'image' || NODECODE.test(i.name)) { box.append(h('span', { className: 'ext' }, extOf(i.name).slice(1).toUpperCase())); return box; }
  box.load = async () => {
    if (!thumbs.has(i.id)) thumbs.set(i.id, pool.run('thumb', i.entry.src, 420).then(urlOf));
    try { box.append(h('img', { src: await thumbs.get(i.id), alt: '' })); } catch { box.append(h('span', { className: 'ext' }, 'Sense imatge')); }
  };
  watcher.observe(box); return box;
}
async function preview(i) {
  const d = $('#viewer'), body = $('#viewer-body'); body.replaceChildren('Obrint…'); $('#viewer-name').textContent = i.entry.path;
  const mine = i.root.role === 'origin';
  $('#viewer-date').replaceChildren(...(mine ? [h('label', {}, 'Mes: ', monthInput([i], () => {})), h('span', { className: 'soft' }, i.date ? BY[i.date.by] : '')] : []));
  d.showModal(); let url;
  try {
    if (i.kind === 'image') { url = await urlOf(await pool.run('thumb', i.entry.src, 2400)); body.replaceChildren(h('img', { src: url, alt: i.name })); }
    else { url = URL.createObjectURL(await toBlob(i.entry.src, 'video/mp4')); body.replaceChildren(h('video', { src: url, controls: true })); }
  } catch { body.replaceChildren('Aquest fitxer no es pot mostrar aquí.'); }
  d.addEventListener('close', () => { body.replaceChildren(); if (url) URL.revokeObjectURL(url); if (mine) redraw(); }, { once: true });
}
function monthInput(items, after) {
  const d = items[0].date, el = h('input', { type: 'month', value: d ? `${d.y}-${two(d.m)}` : '', min: LIMIT.y ? `${LIMIT.y}-${two(LIMIT.m || 1)}` : '1900-01', max: LIMIT.y ? `${LIMIT.y}-${two(LIMIT.m || 12)}` : '2099-12' });
  el.onchange = () => { const m = el.value.match(/^(\d{4})-(\d\d)$/); if (!m || +m[1] < 1900) return; if (LIMIT.y && !fits({ y: +m[1], m: +m[2] })) { toast(`Ara només es busquen fotos ${ofDate(LIMIT)}.`); return; } for (const i of items) i.date = { y: +m[1], m: +m[2], t: 0, by: 'user', sure: true }; pickAct(items.filter(i => i.state === 'new'), 'move'); keep(items.filter(i => i.state !== 'new')); after(); };
  return el;
}
const facts = i => [fmt(i.size), i.fp && `${i.fp.w} × ${i.fp.h_}`].filter(Boolean).join(' · ');
const dated = i => i.date ? `${i.date.t && i.date.by !== 'disk' ? new Date(i.date.t * 1000).toLocaleDateString('ca', { dateStyle: 'medium' }) : monthName(i.date)} (${BY[i.date.by]})` : 'Sense data';
const metaOf = (i, ...more) => h('div', { className: 'meta' }, h('strong', { title: i.entry.path }, i.name), h('span', {}, facts(i)), i.root.role === 'origin' ? h('span', {}, dated(i)) : i.taken ? h('span', {}, new Date(i.taken * 1000).toLocaleDateString('ca', { dateStyle: 'medium' })) : null, h('span', {}, (i.root.role === 'origin' ? 'Origen: ' : 'Àlbum: ') + showDir([...(i.root.role === 'origin' ? [i.root.name] : []), ...i.dirs])), ...more);
// One origin photo with a two-way button: do the tab's action, or leave it.
function card(i, act, after, month) {
  const li = h('li', { className: 'item' });
  const draw = () => {
    const on = i.act === act; li.className = 'item ' + (act === 'aside' ? (on ? 'gone' : '') : on ? 'on' : 'off');
    const tags = [i.tiny && 'imatge molt petita', i.twins && `${i.twins + 1} còpies a l’origen`, i.files.length > 1 && 'amb fitxer d’edició'].filter(Boolean);
    const b = h('button', { type: 'button', className: 'mark', 'aria-pressed': on, onclick: () => { pickAct([i], on ? '' : act); draw(); after(); } }, on ? (act === 'aside' ? 'Anirà a “To delete”' : 'Es mourà') : 'Es queda on és');
    const goes = month && canGo(i) ? h('span', { className: 'plan' }, 'Aniria a ' + showDir(goesTo(i))) : null;
    li.replaceChildren(li.pic ||= picture(i), metaOf(i, i.state === 'same' ? h('span', { className: 'plan' }, 'Es queda: ' + showDir([i.match.root.name, ...i.match.dirs, i.match.name])) : null, goes, tags.length ? h('span', {}, tags.join(', ')) : null), month ? monthInput([i], () => { draw(); after(); }) : '', b);
  };
  draw(); return li;
}
// Two photos side by side. Each choice says which one stays, and under each photo it says what will happen to it.
function pairEl(o) {
  const el = h('div', { className: 'pair' }), m = o.match, home = inAlbum(m), pa = pixels(o), pb = pixels(m);
  const tag = q => q === 1 ? h('span', { className: 'best' }, Math.abs(pa - pb) > Math.max(pa, pb) * .01 ? 'Millor resolució' : 'Mateixa resolució, pesa més') : null;
  const side = (i, t, q) => { const fate = h('p', { className: 'fate' }), box = h('div', { className: 'item' }, h('span', { className: 'side' }, t), picture(i), fate, metaOf(i, tag(q))); return { box, set(kind, text) { box.className = 'item ' + kind; fate.textContent = text; } }; };
  const l = side(o, 'A l’origen', o.quality), r = side(m, home ? 'A l’àlbum' : 'Una altra còpia a l’origen', -o.quality), c = h('div', { className: 'choices', role: 'group', 'aria-label': 'Quina et vols quedar?' });
  const names = { swap: 'Queda’t la de l’origen', aside: home ? 'Queda’t la de l’àlbum' : 'Queda’t l’altra còpia', move: home ? 'Queda’t totes dues' : 'Mou la de l’esquerra a l’àlbum', '': 'No facis res' };
  const BINNED = 'Anirà a “To delete”', STAYS = 'Es queda on és', dir = i => 'Anirà a l’àlbum: ' + showDir(goesTo(i));
  const draw = () => {
    const a = o.act;
    if (a === 'aside') l.set('out', BINNED); else if (a === 'swap') l.set('in', 'Anirà a l’àlbum, al lloc de l’altra'); else if (a === 'move') l.set('in', dir(o)); else l.set('', STAYS);
    if (a === 'swap') r.set('out', BINNED); else if (home) r.set(a ? 'in' : '', a ? 'Es queda a l’àlbum' : STAYS); else if (m.act === 'aside') r.set('out', BINNED); else if (m.act === 'move' && canGo(m)) r.set('in', dir(m)); else r.set(a ? 'in' : '', STAYS);
    c.replaceChildren(h('b', {}, 'Quina et vols quedar?'), ...['swap', 'aside', 'move', ''].filter(k => (k !== 'swap' || home) && (k !== 'move' || canGo(o))).map(k => h('button', { type: 'button', className: 'pick', 'aria-pressed': a === k, onclick: () => { pickAct([o], k); draw(); totals(); } }, (a === k ? '✓ ' : '') + names[k] + (k && k === o.plan ? ' (proposta)' : ''))));
  };
  draw();
  el.append(l.box, r.box, ...(o.state === 'version' && !o.quality ? [h('p', { className: 'soft', style: 'grid-column:1/-1;margin:0' }, 'No queda clar quina és millor: tenen la mateixa resolució i un pes semblant, o són de formats diferents.')] : []), c); return el;
}
const goesTo = o => { const d = monthDir(bookOf(o), o.date.y, o.date.m).path; return [...(MODE === 'sort' ? [o.root.name] : LIMIT.y ? [ROOTS.album.name] : []), ...d, ...(o.sub ? [o.sub] : [])]; };
function patternBar() {
  if (books()[0].month) return '';
  const sort = MODE === 'sort', B = books()[0], p = B.pattern, L = sort ? LEARNT : B.learned, inYear = !sort && B.base, Y = +inYear || 2024, ex = q => fill([q.yearTpl, q.monthTpl].filter(Boolean).join(' / '), q, Y, 7);
  const opts = [L, ...PRESETS.map(([y, m]) => ({ ...L, prefix: L.prefix, yearTpl: y, monthTpl: m, preset: true })).filter(q => (q.yearTpl !== L.yearTpl || q.monthTpl !== L.monthTpl) && (q.yearTpl || !inYear))];
  const sel = h('select', { 'aria-label': 'Ordre de les carpetes' }, ...opts.map((q, n) => h('option', { value: n, selected: (q.yearTpl === p.yearTpl || !!B.base) && q.monthTpl === p.monthTpl }, ex(q) + (n ? '' : L.seen ? (L.from === 'origin' ? ' (com ara a l’origen)' : ' (com ara a l’àlbum)') : ' (per defecte)'))));
  sel.onchange = () => { setPattern(opts[sel.value]); redraw(); };
  return h('div', { className: 'pattern' }, h('label', {}, 'Carpetes d’any i mes: ', sel), h('span', { className: 'soft' }, L.seen ? `Seguim l’ordre de ${plural(L.seen, 'carpeta', 'carpetes')} ${L.from === 'origin' ? 'd’origen' : 'de l’àlbum'}. L’exemple és juliol del ${Y}.` : `No hi ha carpetes de mes que puguem reconèixer. Tria com les vols. L’exemple és juliol del ${Y}.`), sort ? subBox() : '');
}
// Offered only when some folder has a name of its own, because filing by month would lose it.
function subBox() {
  const names = [...new Set(ORIGIN.map(o => o.event).filter(Boolean))]; if (!names.length) return '';
  return h('label', { style: 'flex-basis:100%' }, h('input', { type: 'checkbox', checked: KEEPSUB, onchange: e => { KEEPSUB = e.target.checked; cache.put('keepsub', KEEPSUB); applySubs(); redraw(); } }), ` Conserva el nom de les carpetes com ${names.slice(0, 3).map(n => '“' + n + '”').join(', ')} com a subcarpeta del mes. Si no ho marques, aquest nom es perd en ordenar.`);
}
const chosen = () => ORIGIN.filter(o => o.act && !o.seen && inPart(o, scope));
function totals() {
  const c = chosen(), n = k => c.filter(o => o.act === k).length, parts = [n('move') && `${num(n('move'))} per ${MODE === 'sort' ? 'ordenar' : 'moure a l’àlbum'}`, n('swap') && `${num(n('swap'))} per substituir`, n('aside') && `${num(n('aside'))} cap a “To delete”`].filter(Boolean);
  $('#sum').textContent = parts.length ? parts.join(', ') : 'Encara no hi ha res marcat'; $('#golist').disabled = !c.length;
}
const redraw = () => { const y = scrollY; render(); scrollTo(0, y); };
function monthGroups(list) {
  const g = new Map();
  for (const o of list) { const d = monthDir(bookOf(o), o.date.y, o.date.m), k = (MODE === 'sort' ? o.root.id : '') + ':' + d.path.join('/'); if (!g.has(k)) g.set(k, { k, d, items: [], at: o.date.y * 100 + o.date.m }); g.get(k).items.push(o); }
  return [...g.values()].sort((a, b) => b.at - a.at);
}
function section(key, title, tags, items, act, month) {
  const box = h('div', {}), n = Math.max(STEP, open.get(key) || 0), some = items.some(i => i.act === act), all = items.every(i => i.act === act);
  const btn = (t, f, off) => h('button', { type: 'button', className: 'btn quiet', disabled: off, onclick: () => { f(); redraw(); } }, t);
  box.append(h('div', { className: 'month' }, h('h2', {}, title), ...tags.map(t => h('span', { className: 'tag' }, t)), btn('Marca-les totes', () => pickAct(items, act), all), btn('Cap', () => pickAct(items, ''), !some), ...(month ? [h('label', {}, 'Totes al mes: ', monthInput(items, redraw))] : [])),
    h('ul', { className: 'group' }, ...items.slice(0, n).map(i => card(i, act, totals, month))));
  if (items.length > n) box.append(h('button', { type: 'button', className: 'btn', onclick: () => { open.set(key, n + 48); redraw(); } }, `Mostra’n més (en queden ${num(items.length - n)})`));
  return box;
}
function render() {
  watcher.disconnect(); const here = listed(); $('#part').replaceChildren(...partBar());
  const tabBtn = (k, t, n) => h('button', { type: 'button', 'aria-pressed': tab === k, onclick: () => { tab = k; page = 1; render(); } }, t, n === undefined ? '' : h('span', {}, num(n)));
  $('#tabs').replaceChildren(...Object.entries(tabsNow()).map(([k, [t]]) => tabBtn(k, t, here.filter(o => o.tab === k).length)), tabBtn('go', 'Revisa i mou'));
  totals(); $('#golist').hidden = tab === 'go';
  const out = $('#out'); if (tab === 'go') return out.replaceChildren(...goView());
  const list = here.filter(o => o.tab === tab), els = [h('p', { className: 'blurb' }, tabsNow()[tab][1])];
  if (!here.length) return out.replaceChildren(...partDone());
  if (!list.length) return out.replaceChildren(h('p', { className: 'blurb' }, 'No n’hi ha cap.'));
  const bulk = (...b) => els.push(h('div', { className: 'bulk' }, ...b.filter(Boolean).map(([t, f, main]) => h('button', { type: 'button', className: 'btn ' + (main ? 'main' : 'quiet'), onclick: () => { f(); redraw(); } }, t))));
  let groups = [];
  if (tab === 'new') { els.push(patternBar()); bulk(['Marca-ho tot', () => pickAct(list, 'move'), true], ['No marquis res', () => pickAct(list, '')]); groups = monthGroups(list).map(g => () => section(g.k, showDir(MODE === 'sort' ? [g.items[0].root.name, ...g.d.path] : LIMIT.y && !g.d.path.length ? [ROOTS.album.name] : g.d.path), [fotos(g.items.length), g.d.isNew && 'carpeta nova'].filter(Boolean), g.items, 'move')); }
  if (tab === 'undated') {
    els.push(patternBar()); const by = new Map(); for (const o of list) { const k = o.root.id + ':' + o.dir; by.set(k, [...(by.get(k) || []), o]); }
    groups = [...by].map(([k, l]) => () => section('u' + k, showDir([l[0].root.name, ...l[0].dirs]), [fotos(l.length)], l, 'move', true));
  }
  if (tab === 'same') { bulk(['Porta-les totes a “To delete”', () => pickAct(list, 'aside'), true], ['Deixa-les totes on són', () => pickAct(list, '')]); const n = page * PAGE * 2; els.push(h('ul', { className: 'group' }, ...list.slice(0, n).map(i => card(i, 'aside', totals)))); more(list.length - n); }
  if (tab === 'version') {
    list.sort((a, b) => (b.plan === 'swap') - (a.plan === 'swap') || !b.plan - !a.plan);
    const sw = list.filter(o => o.plan === 'swap'), as = list.filter(o => o.plan === 'aside');
    els.push(h('p', { className: 'blurb' }, `A l’origen n’hi ha ${num(sw.length)} de millors que les de l’àlbum i ${num(as.length)} de pitjors o repetides.`));
    bulk(['Accepta totes les propostes', () => list.forEach(o => pickAct([o], o.plan)), true], sw.length && ['Només les que milloren l’àlbum', () => { pickAct(list, ''); pickAct(sw, 'swap'); }], ['Treu la selecció', () => pickAct(list, '')]);
  }
  if (tab === 'similar') bulk(['Queda-te-les totes', () => pickAct(list, 'move')], ['Queda’t només les de l’àlbum', () => pickAct(list, 'aside')], ['Treu la selecció', () => pickAct(list, '')]);
  if (tab === 'version' || tab === 'similar') { const n = page * PAGE; els.push(...list.slice(0, n).map(pairEl)); more(list.length - n); }
  if (groups.length) { const n = page * PAGE; els.push(...groups.slice(0, n).map(g => g())); more(groups.length - n, 'carpetes'); }
  function more(left, what = '') { if (left > 0) els.push(h('p', {}, h('button', { type: 'button', className: 'btn', onclick: () => { page++; redraw(); } }, `Mostra’n més (en queden ${num(left)}${what && ' ' + what})`))); }
  out.replaceChildren(...els);
}

// ---------- Review and move ----------
const handled = () => [ROOTS.album, ...ROOTS.origin].filter(Boolean);
const usedRoots = ops => handled().filter(r => ops.some(o => [...o.files, ...(o.out || [])].some(x => x.f.root === r || x.root === r)));
const bytesOf = ops => ops.reduce((s, o) => s + o.files.reduce((t, x) => t + x.f.size, 0), 0);
function partDone() {
  const nx = nextPart();
  return [h('div', { className: 'result' }, h('p', {}, h('b', {}, left('') ? `Aquesta part ja està feta: ${partName(scope)}.` : PENDING ? 'No queda res per revisar del que ja s’ha mirat. Prem “Continua l’anàlisi” per seguir amb la resta.' : 'No queda res per revisar.')), nx ? h('button', { type: 'button', className: 'btn main', onclick: () => enter(nx.k) }, `Passa a la part següent: ${nx.t} (${num(nx.left)})`) : left('') && scope ? h('button', { type: 'button', className: 'btn main', onclick: () => enter('') }, 'Mostra tot el que queda') : '')];
}
function goView() {
  BIN = 'To delete ' + stamp();
  const ops = MODE === 'sort' ? books().flatMap(b => planMoves(chosen().filter(o => o.root === b.root), b, b.names, BIN)) : planMoves(chosen(), ALBUM, ALBUM.names, BIN), of = k => ops.filter(o => o.kind === k), mv = of('move'), sw = of('swap'), as = of('aside');
  if (!listed().length) return partDone();
  const stay = listed().filter(o => !o.act && !o.seen);
  const rest = stay.length ? h('p', {}, `${fotos(stay.length)} d’aquesta part ${vb(stay.length, 'es queda', 'es queden')} on ${vb(stay.length, 'és', 'són')}. `, h('button', { type: 'button', className: 'btn quiet', onclick: () => { setSeen(stay, true); redraw(); } }, vb(stay.length, 'Dona-la per revisada', 'Dona-les per revisades')), h('span', { className: 'soft' }, ' No tornaran a sortir, ni avui ni un altre dia.')) : null;
  if (!ops.length) return [rest, h('p', { className: 'blurb' }, 'No hi ha res marcat. Marca fotos a les altres pestanyes.')].filter(Boolean);
  const fresh = [...new Set(mv.filter(o => o.isNew).map(o => showDir([...(MODE === 'sort' ? [o.files[0].root.name] : []), ...o.files[0].path.slice(0, -1)])))].sort(), direct = usedRoots(ops).every(r => r.handle), win = /Win/.test(navigator.platform);
  const li = (n, ...t) => n ? h('li', {}, ...t) : null;
  const lost = as.filter(o => o.item.state !== 'new' && !o.keep).length;
  const items = [
    li(mv.length, h('b', {}, fotos(mv.length)), MODE === 'sort' ? ` s’ordenaran per any i mes, sense sortir de la seva carpeta d’origen (${fmt(bytesOf(mv))}). Les carpetes que quedin buides es treuen.` : ` ${vb(mv.length, 'anirà', 'aniran')} a “${ROOTS.album.name}”, a ${plural(new Set(mv.map(o => o.files[0].path.slice(0, -1).join('/'))).size, 'carpeta', 'carpetes')} de mes (${fmt(bytesOf(mv))}).`),
    li(fresh.length, `${vb(fresh.length, 'Es crearà', 'Es crearan')} ${plural(fresh.length, 'carpeta', 'carpetes')}: ${fresh.slice(0, 12).join('; ')}${fresh.length > 12 ? '…' : ''}.`),
    li(sw.length, h('b', {}, fotos(sw.length)), vb(sw.length, ' substituirà', ' substituiran') + ' una versió pitjor de l’àlbum. La que hi havia va a “To delete”.'),
    li(as.length, h('b', {}, fotos(as.length)), ` ${vb(as.length, 'anirà', 'aniran')} a la carpeta “${BIN}”, dins de cada carpeta d’origen (${fmt(bytesOf(as))}).`),
    li(lost, h('span', { className: 'warn' }, `De ${fotos(lost)} no en quedarà cap còpia fora de “To delete”, perquè hi has enviat totes les còpies.`)),
  ].filter(Boolean);
  const now = h('button', { type: 'button', className: 'btn main', onclick: () => runMoves(ops) }, 'Mou-ho ara'), term = h('button', { type: 'button', className: direct ? 'btn' : 'btn main', onclick: () => useTerminal(ops) }, 'Mou-ho amb el Terminal');
  const csv = h('button', { type: 'button', className: 'btn quiet', onclick: () => {
    const q = v => { v = String(v ?? ''); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return '"' + v.replace(/"/g, '""') + '"'; };
    save('moviments.csv', '\ufeff' + [['Acció', 'Fitxer', 'Va a', 'Mida (bytes)'], ...ops.flatMap(o => [...(o.out || []).map(x => ['Aparta', x]), ...o.files.map(x => [o.kind === 'aside' ? 'Aparta' : 'Mou', x])].map(([a, x]) => [a, [x.f.root.name, ...x.f.dirs, x.f.name].join('/'), [x.root.name, ...x.path].join('/'), x.f.size]))].map(r => r.map(q).join(';')).join('\r\n'), 'text/csv'); } }, 'Desa la llista (CSV)');
  return [h('p', { className: 'blurb' }, (scope ? `Només es mou la part que estàs revisant: ${partName(scope)}.` : 'Això és el que es farà amb tot el que hi ha marcat.') + ' No s’esborra ni se sobreescriu cap fitxer: si un nom ja existeix, s’hi afegeix un número.'), h('ul', { className: 'sumlist' }, ...items), rest || '',
    h('div', { className: 'bulk' }, direct ? now : null, win ? null : term, csv),
    h('p', { className: 'soft' }, (direct ? '“Mou-ho ara” ho fa des d’aquí i després ho podràs desfer. En alguns discos el Finder pot mostrar la data d’avui com a data de modificació, però la data de la foto no canvia. ' : win ? 'El navegador no pot canviar aquestes carpetes. Torna a triar-les amb el botó “Afegeix una carpeta”. ' : 'El navegador no pot canviar alguna d’aquestes carpetes, i per això cal el Terminal. ') + (win ? '' : 'El Terminal conserva sempre la data dels fitxers, però no es pot desfer des d’aquí.')), h('div', { id: 'terminal' })];
}
async function dirAt(root, parts, create) {
  let d = root.handle;
  for (let i = 0; i < parts.length; i++) {
    let next; try { next = await d.getDirectoryHandle(parts[i]); } catch (e) { if (!create || e.name !== 'NotFoundError') throw e; next = await d.getDirectoryHandle(parts[i], { create: true }); create.push({ root, path: parts.slice(0, i + 1) }); }
    d = next;
  }
  return d;
}
const sizeAt = async (dir, name) => { try { return (await (await dir.getFileHandle(name)).getFile()).size; } catch (e) { if (e.name === 'NotFoundError') return -1; if (e.name === 'TypeMismatchError') return -2; throw e; } };
// Moves one file and returns its new date. The original goes only when the whole file is in its new place. Never overwrites.
async function moveOne(from, to, size, stampWas, made) {
  const fd = await dirAt(from.root, from.path.slice(0, -1)), fn = from.path[from.path.length - 1], hnd = await fd.getFileHandle(fn), f = await hnd.getFile();
  if (f.size !== size || (stampWas && 'm' + f.lastModified !== stampWas)) throw new Error('ha canviat des de l’anàlisi');
  const td = await dirAt(to.root, to.path.slice(0, -1), made), tn = to.path[to.path.length - 1];
  if (await sizeAt(td, tn) !== -1) throw new Error('ja hi ha un fitxer amb aquest nom');
  if (hnd.move) try { await hnd.move(td, tn); } catch (e) { console.warn('move: ' + e.message); }
  let there = await sizeAt(td, tn);
  if (await sizeAt(fd, fn) === size) { // still here, so the browser couldn't move it in one step: copy, check, remove
    if (there >= 0) await td.removeEntry(tn); // ours: the name was free a moment ago
    try {
      const out = await td.getFileHandle(tn, { create: true }), w = await out.createWritable();
      await (await (await fd.getFileHandle(fn)).getFile()).stream().pipeTo(w);
      there = await sizeAt(td, tn); if (there !== size) throw new Error('la còpia ha quedat incompleta');
    } catch (e) { await td.removeEntry(tn).catch(() => {}); throw e; }
    await fd.removeEntry(fn);
  } else if (there !== size) throw new Error('no s’ha pogut comprovar el fitxer mogut');
  const nh = await td.getFileHandle(tn), nf = await nh.getFile(); return { h: nh, file: nf, stamp: 'm' + nf.lastModified };
}
const WHY = e => /NoModification|NotAllowed|Security/.test(e.name) ? 'el disc o la carpeta no permet canvis' : e.name === 'NotFoundError' ? 'ja no hi és' : e.name === 'QuotaExceededError' ? 'no hi ha prou espai al disc' : e.message;
// Removes the folders that the move left empty, and only those: the browser refuses to remove one that still holds something.
async function dropEmpty(log) {
  const all = new Map(); for (const l of log) for (let n = l.from.path.length - 1; n > 0; n--) { const p = l.from.path.slice(0, n); all.set(l.from.root.id + ':' + p.join('/'), { root: l.from.root, p }); }
  for (const { root, p } of [...all.values()].sort((a, b) => b.p.length - a.p.length)) try { await (await dirAt(root, p.slice(0, -1))).removeEntry(p[p.length - 1]); } catch {}
}
async function runMoves(ops, already = []) {
  if (busy) return;
  try { for (const r of usedRoots(ops)) await allow(r); } catch (e) { return toast(e.message); }
  busy = true; cancelled = false; show('scan'); $('#scanhint').textContent = 'No desconnectis el disc ni tanquis la pestanya. Si ho atures, el que ja s’ha mogut es queda al seu lloc nou.';
  const log = [], made = [], got = new Map(), did = [], failed = [...already], n = { move: 0, swap: 0, aside: 0 }; let inARow = 0, stop = '';
  const go = async x => { const from = { root: x.f.root, path: [...x.f.dirs, x.f.name] }, to = { root: x.root, path: x.path }; const now = await moveOne(from, to, x.f.size, x.f.stamp, made); log.push({ from, to, size: x.f.size, now: now.stamp }); got.set(x, now); return now.stamp; };
  const back = async x => { const l = log.pop(); await moveOne(l.to, l.from, l.size, null, []); };
  try {
    await each(ops, 1, 'Movent fitxers', bytesOfOne, async o => {
      try {
        if (o.keep) { const k = o.keep; if (await sizeAt(await dirAt(k.root, k.dirs), k.name) !== k.size) throw new Error('no trobo la còpia que s’havia de quedar'); }
        let parked = 0;
        for (const x of o.out || []) { await go(x); parked++; }
        let now;
        try { now = await go(o.files[0]); } catch (e) { while (parked--) await back(); throw e; } // put the album's own copy back
        n[o.kind]++; inARow = 0; did.push(o);
        const e = o.item.entry, name = o.files[0].path[o.files[0].path.length - 1];
        if (o.kind !== 'aside') for (const op of ['fp', 'vmeta', 'vframes', 'when']) { const v = await cache.get(cacheKey(op, e)); if (v !== undefined) cache.put(cacheKey(op, e, now, name), v); }
        for (const x of o.files.slice(1)) try { await go(x); } catch (e) { failed.push(x.f.name + ': ' + WHY(e)); }
      } catch (e) {
        failed.push(o.item.entry.path + ': ' + WHY(e));
        if (++inARow >= 8) { stop = 'S’ha aturat perquè han fallat massa fitxers seguits. Comprova que el disc estigui connectat i que s’hi pugui escriure: un Mac no pot escriure en discos NTFS.'; cancelled = true; }
      }
    });
  } catch (e) { if (!(e instanceof Cancel)) stop = 'Alguna cosa ha anat malament: ' + e.message; else if (!stop) stop = 'L’has aturat abans d’acabar. La resta de fitxers no s’han tocat.'; }
  if (MODE !== 'compare') await dropEmpty(log);
  if (MODE === 'compare') applyMoves(did, got); else if (MODE === 'sort') applySort(did);
  count(n, 1);
  busy = false; finish(n, failed, stop, log, made);
}
function count(n, by) { for (const k in n) { const to = MODE === 'sort' && k === 'move' ? 'sort' : k; STATS[to] = Math.max(0, (STATS[to] || 0) + by * n[k]); } cache.put('stats', STATS); }
function applySort(ops) {
  const gone = new Set(ops.map(o => o.item)), key = p => p.map(plain).join('/'); ORIGIN = ORIGIN.filter(o => !gone.has(o));
  for (const o of ops) {
    const b = SORT.get(o.item.root), dir = o.files[0].path.slice(0, -1);
    dir.forEach((_, n) => { const d = dir.slice(0, n + 1); if (!b.names.has(key(d))) { b.names.set(key(d), new Set()); b.dirs.push(d); } });
    for (const x of o.files) { b.names.get(key(x.f.dirs))?.delete(plain(x.f.name)); b.names.get(key(dir)).add(plain(x.path[dir.length])); }
  }
  for (const b of books()) relearn(b);
}
// Brings the lists up to date with what was moved, so that the next part needs no new scan.
function applyMoves(ops, got) {
  const gone = new Set(), out = new Map(), key = p => p.map(plain).join('/'), dirs = new Set(ALBUM.dirs.map(key));
  for (const o of ops) {
    const i = o.item;
    if (o.kind === 'aside') { gone.add(i); continue; }
    if (o.kind === 'swap') { out.set(i.match, i); for (const f of i.match.files) ALBUM.names.get(key(i.match.dirs))?.delete(plain(f.name)); }
    const dir = o.files[0].path.slice(0, -1), name = o.files[0].path[dir.length], g = got.get(o.files[0]);
    dir.forEach((_, n) => { const d = dir.slice(0, n + 1); if (!dirs.has(key(d))) { dirs.add(key(d)); ALBUM.dirs.push(d); } });
    if (!ALBUM.names.has(key(dir))) ALBUM.names.set(key(dir), new Set());
    const files = o.files.filter(x => got.has(x)).map(x => { const w = got.get(x), nm = x.path[dir.length]; ALBUM.names.get(key(dir)).add(plain(nm)); return { name: nm, dirs: dir, root: ALBUM.root, size: x.f.size, ...w }; });
    Object.assign(i, { root: ALBUM.root, dirs: dir, dir: dir.join('/'), name, files, state: '', act: '', match: null, entry: { path: [ALBUM.root.name, ...dir, name].join('/'), name, size: i.size, stamp: g.stamp, src: { file: g.file } } });
    ITEMS.push(i);
  }
  ITEMS = ITEMS.filter(i => !out.has(i)); ORIGIN = ORIGIN.filter(o => o.root.role === 'origin' && !gone.has(o));
  for (const o of ORIGIN) {
    let changed = false;
    for (let n = 0; n < 9 && o.match && (gone.has(o.match) || out.has(o.match)); n++) { o.match = out.get(o.match) || o.match.match; changed = true; }
    if (!o.match && o.state !== 'new') { o.state = 'new'; o.tab = o.date?.sure ? 'new' : 'undated'; o.act = ''; } // every copy it was compared with is in "To delete": nothing is proposed
    else if (changed && o.state !== 'same') { o.quality = compareQuality(o, o.match); if (o.act === 'swap' && o.quality !== 1) o.act = ''; }
    if (o.match) o.plan = suggest(o);
  }
  relearn(ALBUM);
}
const bytesOfOne = o => bytesOf([o]) + 1e5;
function finish(n, failed, stop, log, made, undone) {
  const binned = [...new Set(log.filter(l => l.to.path[0] === BIN).map(l => l.to.root.name))], total = n.move + n.swap + n.aside;
  $('#done-title').textContent = total ? 'Fet' : 'No s’ha mogut res';
  const undo = h('button', { type: 'button', className: 'btn', onclick: () => undoAll(log, made, n) }, 'Desfés-ho tot');
  $('#done-body').replaceChildren(...[
    stop && h('p', { className: 'warn' }, stop),
    n.move ? h('p', {}, MODE === 'sort' ? `${fotos(n.move)} ${vb(n.move, 'ordenat', 'ordenats')} per any i mes.` : `${MODE === 'folders' ? plural(n.move, 'fitxer') : fotos(n.move)} ${vb(n.move, 'mogut', 'moguts')} a “${ROOTS.album.name}”.`) : null,
    n.swap ? h('p', {}, `${fotos(n.swap)} ${vb(n.swap, 'ha', 'han')} substituït una versió pitjor.`) : null,
    n.aside ? h('p', {}, `${fotos(n.aside)} ${vb(n.aside, 'portat', 'portats')} a “To delete”.`) : null,
    binned.length ? h('div', { className: 'result' }, h('p', {}, `Mira la carpeta “${BIN}” dins de ${binned.map(b => '“' + b + '”').join(', ')}. Quan ho tinguis clar, llença-la a la Paperera i buida-la amb el disc connectat. L’espai no s’allibera fins llavors.`)) : null,
    failed.length ? h('details', { open: failed.length < 6 }, h('summary', {}, `${plural(failed.length, 'fitxer')} sense moure`), h('ul', {}, ...failed.slice(0, 200).map(f => h('li', {}, f)))) : null,
    h('div', { className: 'bulk' }, undone || MODE === 'folders' ? null : h('button', { type: 'button', className: 'btn main', onclick: () => enter(scope) }, 'Continua la revisió'), !undone && MODE === 'sort' && !$('#go-folders').disabled ? h('button', { type: 'button', className: 'btn', onclick: () => run('folders') }, 'Passa mesos sencers a l’àlbum') : null, h('button', { type: 'button', className: undone || MODE === 'folders' ? 'btn main' : 'btn quiet', onclick: () => run(MODE) }, MODE === 'folders' ? 'Torna a la llista de carpetes' : 'Torna a analitzar'), log.length ? undo : null, h('button', { type: 'button', className: 'btn quiet', onclick: () => { show('start'); } }, 'Canvia les carpetes')),
    log.length ? h('p', { className: 'soft' }, 'Aquest moviment només es pot desfer ara, abans de continuar. Si vols plegar, ja pots tancar la pàgina: un altre dia continuaràs on ho has deixat.') : null].filter(Boolean));
  show('done');
}
async function undoAll(log, made, was) {
  busy = true; cancelled = false; show('scan'); $('#scanhint').textContent = 'No desconnectis el disc ni tanquis la pestanya.';
  const failed = [], left = []; let n = 0;
  try { await each([...log].reverse(), 1, 'Tornant els fitxers al seu lloc', l => l.size + 1e5, async l => { try { await moveOne(l.to, l.from, l.size, l.now, []); n++; } catch (e) { failed.push(l.to.path.join('/') + ': ' + WHY(e)); left.unshift(l); } }); } catch (e) { if (!(e instanceof Cancel)) failed.push(e.message); else left.unshift(...log.slice(0, log.length - n - left.length)); }
  for (const d of made.reverse()) try { await (await dirAt(d.root, d.path.slice(0, -1))).removeEntry(d.path[d.path.length - 1]); } catch {} // only removes folders this move made and that are empty again
  if (!left.length) count(was, -1);
  busy = false; finish({ move: 0, swap: 0, aside: 0 }, failed, '', left, made, true); $('#done-title').textContent = `Desfet: ${plural(n, 'fitxer')} ${vb(n, 'tornat', 'tornats')} al seu lloc`;
}
function useTerminal(ops) {
  const roots = usedRoots(ops), ids = new Map(roots.map((r, i) => [r, i + 1])); roots.forEach(r => { r.id = ids.get(r); });
  const name = `ordena-fotos-${stamp().replace(/ /g, '-')}.sh`, line = `bash ~/Downloads/${name}`;
  save(name, moveScript(ops, roots), 'text/x-shellscript');
  $(MODE === 'folders' ? '#folders #terminal' : '#review #terminal').replaceChildren(h('div', { className: 'result' }, h('p', {}, 'S’ha desat un fitxer amb els moviments a Baixades. Ara obre el Terminal, enganxa-hi aquesta línia i prem Retorn. Si no troba una carpeta, et demanarà que l’hi arrosseguis des del Finder.'), h('div', { className: 'line' }, h('code', {}, line), h('button', { type: 'button', className: 'btn', onclick: async () => { try { await navigator.clipboard.writeText(line); toast('Copiat'); } catch { toast('Selecciona la línia i copia-la a mà.'); } } }, 'Copia la línia')), h('p', {}, 'Si el navegador desa les baixades en un altre lloc, canvia ~/Downloads per aquella carpeta. Quan acabi, torna a analitzar per comprovar-ho.'), h('button', { type: 'button', className: 'btn quiet', onclick: () => run(MODE) }, 'Torna a analitzar')));
}
function save(name, text, type) { const u = URL.createObjectURL(new Blob([text], { type })), a = h('a', { href: u, download: name }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 1e4); }
let toastT; function toast(t) { const e = $('#toast'); e.textContent = t; e.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => e.hidden = true, 4000); }

// ---------- Wiring ----------
$('#pick-album').onclick = () => pick('album'); $('#pick-origin').onclick = () => pick('origin');
$('#pick-plain').onclick = () => $('#dir').click();
$('#dir').onchange = async e => { const l = [...e.target.files]; e.target.value = ''; if (l.length) await addRoot('origin', null, l); else say('El navegador no ha passat cap fitxer d’aquesta carpeta. En un Mac, mira Configuració del Sistema, Privacitat i seguretat, Fitxers i carpetes.'); };
$('#go').onclick = () => run('compare'); $('#go-sort').onclick = () => run('sort'); $('#go-folders').onclick = () => run('folders');
$('#others button').onclick = () => { ORIGIN.push(...HIDDEN); HIDDEN = []; $('#others').hidden = true; redraw(); }; $('#cancel').onclick = () => { cancelled = true; };
$('#enough').onclick = () => { enough = true; $('#enough').hidden = true; $('#stage').textContent = 'Acabant el que s’està mirant'; }; $('#more button').onclick = () => run(MODE);
$('#again').onclick = () => show('start'); $('#golist').onclick = () => { tab = 'go'; render(); scrollTo(0, 0); };
$('#viewer-close').onclick = () => $('#viewer').close();
addEventListener('beforeunload', e => { if (busy) e.preventDefault(); });
drawRoots();
cache.get('folders').then(f => {
  if (!f || (!f.album && f.mode !== 'sort') || !f.origin?.length || ROOTS.album || ROOTS.origin.length) return;
  $('#reuse').textContent = 'Continua on ho vas deixar'; $('#again-what').textContent = `${f.album ? `Àlbum “${f.album.name}”, origen` : 'Origen'} ${f.origin.map(o => '“' + o.name + '”').join(', ')}. Connecta el disc abans de continuar.`; $('#again-row').hidden = false;
  $('#reuse').onclick = async () => { ROOTS = { album: null, origin: [] }; if (f.album) await addRoot('album', f.album); for (const o of f.origin) await addRoot('origin', o); if (f.year && ROOTS.album) { ROOTS.album.year = f.year; drawRoots(); } $('#again-row').hidden = true; run(f.mode || 'compare'); };
});
