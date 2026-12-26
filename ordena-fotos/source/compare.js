// Pure logic: ZIP index, Takeout layout, grouping. No DOM, so it can be tested on its own.
const IMG = /\.(jpe?g|png|gif|webp|bmp|heic|heif|avif|tiff?|dng|cr2|cr3|nef|arw|orf|rw2|raf)$/i;
const VID = /\.(mp4|mov|m4v|avi|3gp|mkv|webm|mpe?g|wmv|mts|m2ts|mp|mv)$/i;
const AUD = /\.(mp3|m4a|aac|wav|flac|ogg|oga|opus|wma|aiff?|mid|midi|amr)$/i;
const DOC = /\.(pdf|docx?|docm|dotx|odt|rtf|txt|md|pages|xlsx?|xlsm|ods|csv|tsv|numbers|pptx?|ppsx|odp|key|epub|mscz|mscx|musicxml|mxl|sib|gdoc|gsheet|gslides)$/i;
const TEXTDOC = /\.(pdf|docx|docm|pptx|ppsx|xlsx|xlsm|odt|ods|odp|txt|md)$/i;
// Takeout's own bookkeeping in services other than Drive: many tiny files that are alike by nature.
const BOOKKEEPING = /\.(json|html?|css|js|ics|vcf|mbox|csv)$/i;
const category = i => i.kind === 'image' ? 'photo' : i.kind === 'video' ? 'video' : AUD.test(i.name) ? 'audio' : DOC.test(i.name) ? 'document' : 'other';
const NODECODE = /\.(tiff?|dng|cr2|cr3|nef|arw|orf|rw2|raf)$/i;
const EDITED = ['edited', 'effects', 'smile', 'mix', 'editat', 'editada', 'ha editado', 'editado', 'editada', 'modifié', 'bearbeitet',
  'modificato', 'bewerkt', 'edytowane', 'muokattu', '編集済み', 'измененный', 'düzenlendi', '已修改', '已編輯'];
const PHOTOS_DIR = /^google (photos?|fotos?|kuvat|フォト|фото|fotoğraflar|相册|相簿)$/i;
const DRIVE_DIR = /^(google )?drive$/i;
const YEAR_DIR = /^(photos from|fotos de|fotos del|fotos des de|fotos von|fotos aus|foto del|foto dal|photos de|photos du|foto's uit|zdjęcia z) (18|19|20)\d\d$/i;
const TRASH_DIR = /^(trash|bin|paperera|papelera|corbeille|papierkorb|cestino|prullenbak|lixeira|lixo)$/i;
const BIN_DIR = /(^|\/)To delete \d{4}-\d\d-\d\d [^/]*\//;
const clean = s => s.normalize('NFC').replace(/[\s\u00a0\u202f]+/g, ' ').trim();
const extOf = n => { const i = n.lastIndexOf('.'); return i > 0 ? n.slice(i) : ''; };
const stemOf = n => { const e = extOf(n); return e ? n.slice(0, -e.length) : n; };

// ---------- ZIP ----------
async function bytes(blob, from, to) { return new DataView(await blob.slice(from, to).arrayBuffer()); }
async function readZip(file) {
  const tailStart = Math.max(0, file.size - 65557);
  const t = await bytes(file, tailStart, file.size);
  let e = t.byteLength - 22;
  while (e >= 0 && t.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('This ZIP is incomplete or damaged. Download it again from Takeout.');
  let count = t.getUint16(e + 10, true), size = t.getUint32(e + 12, true), off = t.getUint32(e + 16, true);
  if (count === 0xffff || size === 0xffffffff || off === 0xffffffff) {
    const loc = await bytes(file, tailStart + e - 20, tailStart + e);
    if (loc.byteLength === 20 && loc.getUint32(0, true) === 0x07064b50) {
      const p = Number(loc.getBigUint64(8, true)), z = await bytes(file, p, p + 56);
      if (z.byteLength < 56 || z.getUint32(0, true) !== 0x06064b50) throw new Error('This ZIP is damaged. Download it again from Takeout.');
      count = Number(z.getBigUint64(32, true)); size = Number(z.getBigUint64(40, true)); off = Number(z.getBigUint64(48, true));
    }
  }
  const d = await bytes(file, off, off + size), dec = new TextDecoder(), out = [];
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > d.byteLength || d.getUint32(p, true) !== 0x02014b50) throw new Error('This ZIP is damaged. Download it again from Takeout.');
    const flags = d.getUint16(p + 8, true), method = d.getUint16(p + 10, true), time = d.getUint32(p + 12, true), crc = d.getUint32(p + 16, true);
    let csize = d.getUint32(p + 20, true), usize = d.getUint32(p + 24, true), lho = d.getUint32(p + 42, true);
    const nl = d.getUint16(p + 28, true), xl = d.getUint16(p + 30, true), cl = d.getUint16(p + 32, true);
    const path = dec.decode(new Uint8Array(d.buffer, d.byteOffset + p + 46, nl));
    for (let x = p + 46 + nl, end = x + xl; x + 4 <= end;) {
      const id = d.getUint16(x, true), len = d.getUint16(x + 2, true);
      if (id === 1) {
        let q = x + 4;
        if (usize === 0xffffffff) { usize = Number(d.getBigUint64(q, true)); q += 8; }
        if (csize === 0xffffffff) { csize = Number(d.getBigUint64(q, true)); q += 8; }
        if (lho === 0xffffffff) lho = Number(d.getBigUint64(q, true));
      }
      x += 4 + len;
    }
    if (!path.endsWith('/') && !(flags & 1)) out.push({ path, size: usize, stamp: 'c' + crc, src: { file, lho, csize, method } });
    p += 46 + nl + xl + cl;
  }
  return out;
}
// Blob of raw entry bytes, plus whether they still need inflating.
async function rawBlob(src) {
  if (src.lho === undefined) return { blob: src.file, deflated: false };
  const h = await bytes(src.file, src.lho, src.lho + 30);
  if (h.byteLength < 30 || h.getUint32(0, true) !== 0x04034b50) throw new Error('damaged ZIP entry');
  const s = src.lho + 30 + h.getUint16(26, true) + h.getUint16(28, true);
  if (src.method !== 0 && src.method !== 8) throw new Error('unsupported ZIP compression');
  return { blob: src.file.slice(s, s + src.csize), deflated: src.method === 8 };
}
async function openStream(src) {
  const { blob, deflated } = await rawBlob(src);
  return deflated ? blob.stream().pipeThrough(new DecompressionStream('deflate-raw')) : blob.stream();
}
async function toBlob(src, type = '') {
  const { blob, deflated } = await rawBlob(src);
  if (!deflated) return type ? blob.slice(0, blob.size, type) : blob;
  const b = await new Response(blob.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
  return type ? b.slice(0, b.size, type) : b;
}
// SHA-256 over the SHA-256 of each 4 MB block, so videos never have to fit in memory.
async function hashSrc(src) {
  const BLOCK = 4 << 20, buf = new Uint8Array(BLOCK), sums = [];
  let n = 0;
  const flush = async () => { sums.push(new Uint8Array(await crypto.subtle.digest('SHA-256', buf.subarray(0, n)))); n = 0; };
  const r = (await openStream(src)).getReader();
  for (;;) {
    const { done, value } = await r.read();
    if (done) break;
    for (let o = 0; o < value.length;) {
      const k = Math.min(BLOCK - n, value.length - o);
      buf.set(value.subarray(o, o + k), n); n += k; o += k;
      if (n === BLOCK) await flush();
    }
  }
  if (n || !sums.length) await flush();
  const all = new Uint8Array(sums.length * 32);
  sums.forEach((s, i) => all.set(s, i * 32));
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', all))].map(b => b.toString(16).padStart(2, '0')).join('');
}

// ---------- Takeout layout ----------
// App projects and libraries that look like one file in Finder but are folders. Taking a file out of one would break it.
const PACKAGE = /\.(app|photoslibrary|aplibrary|imovielibrary|fcpbundle|musiclibrary|tvlibrary|band|logicx|pages|numbers|key|rtfd|bundle|framework|plugin|xcodeproj|lrdata|lrlibrary|sketchbook)$/i;
const INTERNAL = /^(\.git|node_modules|\.svn|\.venv|__pycache__|\.trash(es)?)$/i;
// Adds service ('photos' | 'drive' | 'files'), dir and name to raw entries. `left` counts what is not compared, and why.
function classify(raw) {
  const seen = new Map(), out = [], skipped = new Map(), left = {};
  const leave = why => { left[why] = (left[why] || 0) + 1; };
  const split = r => { const p = r.path.split('/').filter(Boolean).map(clean), t = p.findIndex(x => /^takeout$/i.test(x)); return { t, parts: t >= 0 ? p.slice(t + 1) : p, full: p }; };
  // Folder names follow the account's language. A top folder that holds "<words> 2023/photo.jpg" is Google Photos whatever it is called.
  const photoTops = new Set(), carDirs = new Set();
  for (const r of raw) {
    const { t, parts: p } = split(r);
    if (t >= 0 && p.length >= 3 && !DRIVE_DIR.test(p[0]) && /\D(19|20)\d\d$/.test(p[1]) && (IMG.test(p[2]) || VID.test(p[2]))) photoTops.add(p[0]);
    if (t < 0 && /\.json$/i.test(p[p.length - 1])) carDirs.add(p.slice(0, -1).join('/'));
  }
  for (const r of raw) {
    if (BIN_DIR.test(r.path)) { leave('bin'); continue; } // files this tool already set aside
    let { t, parts, full } = split(r);
    if (!parts.length) continue;
    const name = parts[parts.length - 1], dirs = parts.slice(0, -1), disk = r.src.lho === undefined;
    if (/^(\.ds_store|\.localized|thumbs\.db|desktop\.ini|icon\r?)$/i.test(name) || name.startsWith('._')) { leave('system'); continue; }
    if (dirs.some(d => INTERNAL.test(d))) { leave('internal'); continue; }
    if (dirs.some(d => PACKAGE.test(d))) { leave('package'); continue; }
    if (!r.size) { leave('empty'); continue; }
    let service = 'files';
    if (t >= 0) { // a Takeout export
      const pi = dirs.findIndex((p, i) => PHOTOS_DIR.test(p) || YEAR_DIR.test(p) || (i === 0 && photoTops.has(p)));
      if (dirs.length && DRIVE_DIR.test(dirs[0])) service = 'drive';
      else if (pi >= 0) { service = 'photos'; parts = parts.slice(pi); }
      else if (!dirs.length || BOOKKEEPING.test(name)) { leave('takeout'); if (dirs.length) skipped.set(dirs[0], 1); continue; }
    } else { // an ordinary folder, or a Takeout subfolder chosen on its own
      const pi = dirs.findIndex(p => PHOTOS_DIR.test(p) || YEAR_DIR.test(p));
      if (pi >= 0 && carDirs.has(dirs.join('/'))) { service = 'photos'; parts = parts.slice(pi); }
    }
    let id = parts.join('/'), dir = parts.slice(0, -1).join('/'), again = false;
    if (seen.has(id)) {
      // The same export path in two ZIPs, or in a ZIP and its unpacked folder, is one file in the account.
      // Two places on disk are two files.
      if (!disk || !seen.get(id)) { leave('repeat'); continue; }
      id = full.join('/'); dir = full.slice(0, -1).join('/'); again = true;
    }
    seen.set(id, disk);
    out.push({ id, name, dir, folder: parts[parts.length - 2] || '', service, again, path: r.path, size: r.size, stamp: r.stamp, src: r.src });
  }
  for (const e of out) if (e.service === 'files') skipped.delete(e.id.split('/')[0]);
  return { entries: out, skipped, left };
}
// "IMG(1)-edited.jpg" -> what the file is called without Google's additions.
function nameForms(name) {
  let ext = extOf(name), stem = stemOf(name), edited = false, num = '';
  const strip = s => { const l = s.toLowerCase(); const x = EDITED.find(e => l.endsWith('-' + e)); if (x) { edited = true; return s.slice(0, -x.length - 1); } return s; };
  let m = stem.match(/^(.*)\((\d+)\)$/);
  if (m && strip(m[1]) !== m[1]) { num = m[2]; stem = strip(m[1]); } // IMG-edited(1).jpg
  else stem = strip(stem);
  const forms = [];
  if (num) forms.push([stem + ext, num]);
  else {
    forms.push([stem + ext, '']);
    m = stem.match(/^(.*)\((\d+)\)$/);
    if (m) forms.push([m[1] + ext, m[2]]);
  }
  return { forms, edited };
}
function sidecarIndex(jsons) {
  const map = new Map();
  for (const j of jsons) {
    let b = j.name.slice(0, -5), n = '';
    const m = b.match(/^(.*)\((\d+)\)$/);
    if (m) { b = m[1]; n = m[2]; }
    map.set(n + '|' + b.toLowerCase(), j);
  }
  return map;
}
function findSidecar(forms, map) {
  for (const [base, num] of forms) {
    const full = (base + '.supplemental-metadata').toLowerCase();
    // Google cuts sidecar names at 46 characters before ".json".
    for (let L = full.length; L >= Math.min(base.length, 46); L--) {
      const j = map.get(num + '|' + full.slice(0, L));
      if (j) return j;
    }
  }
  return null;
}
// One item per thing in the account: original + "-edited" export + Live Photo video count as one.
function buildItems(entries, meta) {
  const items = [], dirs = new Map(), flags = { trashed: 0, shared: 0 };
  for (const e of entries) {
    if (e.service !== 'photos') {
      if (e.service === 'drive' && /-info\.json$/i.test(e.name)) continue;
      items.push(mk(e)); continue;
    }
    if (!dirs.has(e.dir)) dirs.set(e.dir, { json: [], media: [] });
    const d = dirs.get(e.dir);
    if (/\.json$/i.test(e.name)) d.json.push(e); else if (IMG.test(e.name) || VID.test(e.name)) d.media.push(e); else items.push(Object.assign(mk(e), { service: 'files' }));
  }
  function mk(e) { return { id: e.id, entry: e, name: e.name, service: e.service, folder: e.folder, dir: e.dir, size: e.size, extra: [], albums: [], edited: false,
    kind: IMG.test(e.name) ? 'image' : VID.test(e.name) ? 'video' : 'file', taken: 0, files: [e], title: e.name, fav: false }; }
  for (const d of dirs.values()) {
    const map = sidecarIndex(d.json), byCar = new Map(), byName = new Map(), local = [];
    const info = d.media.map(e => { const f = nameForms(e.name); return { e, f, car: findSidecar(f.forms, map) }; });
    info.sort((a, b) => a.f.edited - b.f.edited); // originals first
    const loose = [];
    for (const x of info) {
      const key = x.f.edited && x.f.forms.map(f => (f[1] ? stemOf(f[0]) + '(' + f[1] + ')' + extOf(f[0]) : f[0]).toLowerCase()).find(k => byName.has(k));
      const owner = (x.car && byCar.get(x.car)) || (key && byName.get(key));
      if (owner) { owner.extra.push(x.e); owner.files.push(x.e); if (x.f.edited) owner.edited = true; continue; }
      if (!x.car && VID.test(x.e.name)) { loose.push(x.e); continue; }
      const it = mk(x.e);
      const m = x.car && meta.get(x.car.id);
      if (m) {
        it.url = typeof m.url === 'string' && !x.e.again ? m.url : ''; // identifies the photo, never opened
        it.taken = Number(m.photoTakenTime?.timestamp) || 0; it.title = typeof m.title === 'string' && m.title ? m.title : it.name;
        it.fav = !!m.favorited; it.trashed = !!m.trashed;
        const o = m.googlePhotosOrigin || {}; it.shared = 'fromPartnerSharing' in o || 'fromSharedAlbum' in o;
      }
      if (x.car) { byCar.set(x.car, it); it.files.push(x.car); }
      byName.set(x.e.name.toLowerCase(), it); local.push(it);
    }
    const stems = new Map(local.filter(i => i.kind === 'image').map(i => [stemOf(i.name).toLowerCase(), i]));
    for (const v of loose) {
      const o = stems.get(stemOf(v.name).toLowerCase()) || stems.get(v.name.toLowerCase());
      if (o) { o.extra.push(v); o.files.push(v); o.motion = true; o.size += v.size; } else local.push(mk(v));
    }
    items.push(...local);
  }
  const live = items.filter(i => {
    if (i.trashed || (i.service === 'photos' && TRASH_DIR.test(i.folder))) { flags.trashed++; return false; }
    if (i.shared) { flags.shared++; return false; }
    return true;
  });
  return { items: live, flags };
}
// Takeout writes a photo once in its year folder and again in every album. That is one photo in the account.
function mergeAlbumCopies(items) {
  const isYear = i => YEAR_DIR.test(i.folder);
  const absorb = (to, from) => {
    for (const a of [from.folder, ...from.albums]) if (!YEAR_DIR.test(a) && a !== to.folder && !to.albums.includes(a)) to.albums.push(a);
    to.files.push(...from.files);
    to.edited ||= from.edited; to.fav ||= from.fav; to.taken ||= from.taken;
  };
  const out = items.filter(i => i.service !== 'photos'), byUrl = new Map(), rest = [];
  for (const i of items.filter(i => i.service === 'photos').sort((a, b) => isYear(b) - isYear(a))) {
    const o = i.url && byUrl.get(i.url);
    if (o) { absorb(o, i); continue; }
    if (i.url) byUrl.set(i.url, i);
    rest.push(i);
  }
  const byHash = new Map();
  for (const i of rest) { if (!i.hash) { out.push(i); continue; } byHash.has(i.hash) ? byHash.get(i.hash).push(i) : byHash.set(i.hash, [i]); }
  for (const g of byHash.values()) {
    let own = g.filter(isYear);
    if (!own.length) { // albums only: real copies are those that sit together in one folder
      const per = new Map(); g.forEach(i => per.set(i.dir, [...(per.get(i.dir) || []), i]));
      own = [...per.values()].sort((a, b) => b.length - a.length)[0];
    }
    for (const i of g) if (!own.includes(i)) absorb(own.find(o => o.name === i.name) || own[0], i);
    out.push(...own);
  }
  return out;
}

// ---------- Grouping ----------
const COPYMARK = /( ?\(\d+\)| ?[-–] ?(copy|copia|còpia|copie|kopie)( ?\(\d+\)| \d+)?| (copy|copia|còpia|copie|kopie)( \d+)?)$/i;
const COPYPRE = /^(copy of|copia de|còpia de|còpia d'|copie de|kopie von) ?/i;
function baseName(n) {
  let s = stemOf(n), p;
  do { p = s; s = s.replace(COPYMARK, '').replace(COPYPRE, '').trim(); } while (s !== p && s);
  return s || stemOf(n);
}
const pixels = i => i.fp ? i.fp.w * i.fp.h_ : 0;
// Date on disk, in ms. Inside a Takeout export or a ZIP it is the export's date, not the file's, so it says nothing.
const diskDate = i => i.entry && i.entry.stamp[0] === 'm' && !/(^|\/)takeout\//i.test(i.entry.path) ? Number(i.entry.stamp.slice(1)) : 0;
const isMedia = i => i.kind !== 'file';
// Photos and videos, which one to keep: most pixels, then the heaviest file, then the one that is filed, favourited, edited, and not named like a copy.
function better(a, b) {
  const s = i => [pixels(i), isMedia(i) ? i.size : 0, i.service === 'photos' ? 2 : i.service === 'drive' ? 1 : 0, i.fav ? 1 : 0, i.edited ? 1 : 0,
    i.albums.length, baseName(i.name) === stemOf(i.name) ? 1 : 0, -i.dir.split('/').length, -i.name.length];
  const x = s(a), y = s(b);
  for (let k = 0; k < x.length; k++) if (x[k] !== y[k]) return y[k] - x[k];
  return a.id < b.id ? -1 : 1;
}
function exactGroups(items) {
  const m = new Map();
  for (const i of items) if (i.hash) m.has(i.hash) ? m.get(i.hash).push(i) : m.set(i.hash, [i]);
  return [...m.values()].filter(g => g.length > 1).map(g => {
    const byDate = !g.some(isMedia) && g.every(diskDate);
    return g.sort((a, b) => (byDate && diskDate(b) - diskDate(a)) || better(a, b));
  });
}
function pop(v) { v = v - ((v >>> 1) & 0x55555555) | 0; v = (v & 0x33333333) + ((v >>> 2) & 0x33333333) | 0; return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24; }
const ham = (a, b) => pop(a.h[0] ^ b.h[0]) + pop(a.h[1] ^ b.h[1]);
// Picture difference on 64x64 grey + 8x8 colour, brightness-aligned. Returns overall and worst-block difference (0-255 scale).
function diff(a, b) {
  let ma = 0, mb = 0;
  for (let i = 0; i < 4096; i++) { ma += a.g[i]; mb += b.g[i]; }
  const off = (ma - mb) / 4096;
  let tot = 0, worst = 0;
  for (let by = 0; by < 64; by += 8) for (let bx = 0; bx < 64; bx += 8) {
    let s = 0;
    for (let y = by; y < by + 8; y++) for (let x = bx; x < bx + 8; x++) { const d = a.g[y * 64 + x] - b.g[y * 64 + x] - off; s += d * d; }
    tot += s; if (s > worst) worst = s;
  }
  let col = 0;
  for (let i = 0; i < 128; i++) { const d = Math.abs(a.c[i] - b.c[i]); if (d > col) col = d; }
  return { rms: Math.sqrt(tot / 4096), worst: Math.sqrt(worst / 64), off: Math.abs(off), col };
}
const sameShape = (a, b) => Math.abs(Math.log((a.w / a.h_) / (b.w / b.h_))) < 0.025;
function samePicture(a, b) {
  if (ham(a, b) > 10 || a.flat || b.flat || !sameShape(a, b)) return false;
  const d = diff(a, b);
  return d.rms < 3 && d.worst < 5 && d.off < 8 && d.col < 14;
}
// Grey difference at the best small offset, because the camera moves a little between shots.
function shifted(a, b) {
  let best = Infinity;
  for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
    let n = 0, s = 0, q = 0;
    for (let y = Math.max(0, dy); y < 64 + Math.min(0, dy); y++) for (let x = Math.max(0, dx); x < 64 + Math.min(0, dx); x++) {
      const d = a.g[y * 64 + x] - b.g[(y - dy) * 64 + x - dx]; n++; s += d; q += d * d;
    }
    const r = Math.sqrt(q / n - (s / n) ** 2);
    if (r < best) best = r;
  }
  return best;
}
function similarShot(a, b) {
  if (ham(a, b) > 24 || a.flat || b.flat || !sameShape(a, b)) return false;
  const d = diff(a, b);
  return d.off < 25 && d.col < 45 && shifted(a, b) < 20;
}
const tick = () => new Promise(r => setTimeout(r));
// Everything in a group matches its best item directly, so chains of "a bit like" never build up.
async function samePictureGroups(items) {
  const l = items.filter(i => i.fp && i.kind === 'image').sort(better), used = new Uint8Array(l.length), out = [];
  const h0 = Int32Array.from(l, i => i.fp.h[0]), h1 = Int32Array.from(l, i => i.fp.h[1]); // flat arrays: this loop runs for every pair
  let t = Date.now();
  for (let i = 0; i < l.length; i++) {
    if (used[i]) continue;
    const g = [l[i]], a = h0[i], b = h1[i];
    for (let j = i + 1; j < l.length; j++) if (pop(a ^ h0[j]) + pop(b ^ h1[j]) <= 10 && !used[j] && samePicture(l[i].fp, l[j].fp)) { used[j] = 1; g.push(l[j]); }
    if (g.length > 1) out.push(g);
    if (Date.now() - t > 40) { await tick(); t = Date.now(); }
  }
  return out;
}
async function similarGroups(items, seconds = 120) {
  let t = Date.now();
  const l = items.filter(i => i.fp && i.kind === 'image' && i.taken).sort((a, b) => a.taken - b.taken), used = new Set(), out = [];
  for (let i = 0; i < l.length; i++) {
    if (used.has(i)) continue;
    const g = [l[i]];
    for (let j = i + 1; j < l.length && l[j].taken - l[i].taken <= seconds; j++) if (!used.has(j) && similarShot(l[i].fp, l[j].fp)) { used.add(j); g.push(l[j]); }
    if (g.length > 1) out.push(g.sort(better));
    if (Date.now() - t > 40) { await tick(); t = Date.now(); }
  }
  return out;
}
// Videos are the same when they last equally long and look the same at three moments. Looser than for photos, because video is compressed harder.
const sameLength = (a, b) => Math.abs(a - b) <= Math.max(.35, a * .005);
function sameFrame(a, b) {
  if (a.flat && b.flat) return true;
  if (a.flat || b.flat || ham(a, b) > 14) return false;
  const d = diff(a, b);
  return d.rms < 13 && d.worst < 30 && d.off < 14 && d.col < 30;
}
function sameVideoGroups(items) {
  const l = items.filter(i => i.kind === 'video' && i.fp && i.fp.f).sort(better), used = new Set(), out = [];
  for (const a of l) {
    if (used.has(a)) continue;
    const g = [a];
    for (const b of l) if (b !== a && !used.has(b) && sameLength(a.fp.d, b.fp.d) && sameShape(a.fp, b.fp)
      && a.fp.f.filter(f => !f.flat).length > 1 && a.fp.f.every((f, k) => sameFrame(f, b.fp.f[k]))) { used.add(b); g.push(b); }
    used.add(a); if (g.length > 1) out.push(g);
  }
  return out;
}
// Puts the most recent document first. Dates written inside the files count when they all have one and they differ; otherwise the dates on disk.
// g.sure says whether the order can be trusted, g.by which date was used.
function byDate(g) {
  if (g.some(isMedia)) { g.sort(better); g.sure = true; return g; }
  for (const [by, get] of [['inside', i => i.inner || 0], ['disk', diskDate]]) {
    if (!g.every(get)) continue;
    const s = g.slice().sort((a, b) => get(b) - get(a));
    if (get(s[0]) - get(s[1]) < 2000) continue;
    g.splice(0, g.length, ...s); g.sure = true; g.by = by; return g;
  }
  g.sort(better); g.sure = false; return g;
}
// Documents whose text and pictures match although the files differ, such as two exports of a copied Google Doc.
function contentGroups(items) {
  const m = new Map();
  for (const i of items) if (i.text) m.has(i.text) ? m.get(i.text).push(i) : m.set(i.text, [i]);
  return [...m.values()].filter(g => g.length > 1).map(g => g.sort(better));
}
// Files called "Report", "Report (1)", "Copy of Report" whose contents differ.
function versionGroups(items) {
  const l = items.filter(i => i.service !== 'photos' && i.kind !== 'image'), m = new Map(), ext = i => extOf(i.name).toLowerCase();
  const plain = new Set(l.map(i => stemOf(i.name).toLowerCase() + ext(i)));
  for (const i of l) {
    let k = baseName(i.name).toLowerCase();
    // "Report 2" or "Report-1" counts as a version only when there is also a plain "Report"; "Unit 1" and "Unit 2" alone do not.
    const n = k.match(/^(.*\D)[ -]\d$/); if (n && plain.has(n[1].trim() + ext(i))) k = n[1].trim();
    k += ext(i); m.has(k) ? m.get(k).push(i) : m.set(k, [i]);
  }
  return [...m.values()].filter(g => g.length > 1 && new Set(g.map(i => i.name.toLowerCase())).size > 1)
    .map(g => g.sort((a, b) => b.size - a.size));
}

// ---------- Choices ----------
// Marks are item ids to delete. The person may delete a whole group by hand (force); the bulk buttons always leave one.
class Choices {
  constructor(groups) { // {exact, same, similar, versions}
    this.marks = new Set(); this.gone = new Set(); this.cls = new Map(); this.of = new Map(); this.groups = groups;
    for (const g of groups.exact) for (const i of g) this.cls.set(i.id, g);
    for (const k of ['same', 'similar', 'content', 'versions']) for (const g of groups[k]) for (const i of g) for (const c of this.classOf(i))
      this.of.set(c.id, [...(this.of.get(c.id) || []), g]);
  }
  classOf(i) { return this.cls.get(i.id) || [i]; }
  alive(i) { return this.classOf(i).some(c => !this.marks.has(c.id) && !this.gone.has(c.id)); }
  groupOk(g) { return g.some(i => this.alive(i)); }
  // True when nothing of this group is kept, not even as another version in a different tab.
  lost(g) { return !this.groupOk(g) && !(this.cls.get(g[0].id) === g && this.itemOk(g[0])); }
  itemOk(i) {
    const gs = this.of.get(i.id) || [];
    return gs.every(g => this.groupOk(g)) && (this.alive(i) || gs.length > 0);
  }
  // Items in a group with fewer pixels than its sharpest picture.
  static lower(g) { const top = Math.max(...g.map(pixels)); return g.filter(i => i.fp && pixels(i) < top); }
  // Without force: returns false, and changes nothing, if it would leave a group with nothing kept.
  set(items, on, force = false) {
    const changed = items.filter(i => this.marks.has(i.id) !== on);
    for (const i of changed) on ? this.marks.add(i.id) : this.marks.delete(i.id);
    if (on && !force && !items.every(i => this.itemOk(i))) { for (const i of changed) this.marks.delete(i.id); return false; }
    return true;
  }
}

// ---------- Setting files aside on disk ----------
// Every file on disk that belongs to the marked items: the photo, its details file, edited export, Live video and album copies.
// Plus everything inside the folders selected whole, whether or not it is a duplicate.
function filesToMove(all, marks, raw = [], folders = null) {
  const keep = new Set(), out = new Map();
  for (const i of all) if (!marks.has(i.id)) i.files.forEach(f => keep.add(f.path));
  for (const i of all) if (marks.has(i.id)) for (const f of i.files) if (!keep.has(f.path)) out.set(f.path, f);
  if (folders && folders.size) for (const r of raw) if (inFolders(r.path, folders)) out.set(r.path, r);
  return [...out.values()];
}
// `folders` holds "a/b/" for a whole folder and "a/b/*" for only the files directly in it.
function inFolders(path, folders) {
  let i = path.lastIndexOf('/');
  if (folders.has(path.slice(0, i + 1) + '*')) return true;
  for (; i > 0; i = path.lastIndexOf('/', i - 1)) if (folders.has(path.slice(0, i + 1))) return true;
  return false;
}
// Items whose every copy sits inside a selected folder.
const goneWith = (items, folders) => new Set(!folders.size ? [] : items.filter(i => inFolders(i.entry.path, folders) && i.files.every(f => f.size !== i.entry.size || inFolders(f.path, folders))).map(i => i.id));

// Opens a child by name. Falls back to comparing names letter by letter, because accents can be stored in two ways.
async function child(dir, name, isDir, create = false) {
  const get = n => isDir ? dir.getDirectoryHandle(n, { create }) : dir.getFileHandle(n);
  try { return await get(name); }
  catch (e) {
    if (e.name !== 'NotFoundError') throw e;
    for await (const n of dir.keys()) if (n !== name && n.normalize('NFC') === name.normalize('NFC')) return get(n);
    throw e;
  }
}
async function dirAt(root, parts, create = false) { let d = root; for (const p of parts) d = await child(d, p, true, create); return d; }
const sameFile = (f, e) => f.size === e.size && Math.abs(f.lastModified - Number(e.stamp.slice(1))) < 2000;
// The person may pick the scanned folder, the one above it, or any folder inside it. Finds how scanned paths map onto the pick.
// Returns { prefix } or { why: 'elsewhere' | 'changed' | 'denied' }.
async function locate(root, entries) {
  let why = 'elsewhere';
  const nfc = s => s.normalize('NFC'), tries = new Map(), add = (e, cut) => { const k = e.path.split('/').slice(0, cut).join('/'); const l = tries.get(k) || tries.set(k, []).get(k); if (l.length < 5) l.push(e); };
  for (const e of entries) e.path.split('/').slice(0, -1).forEach((p, i) => { if (nfc(p) === nfc(root.name)) add(e, i + 1); });
  for (const e of entries.slice(0, 20)) for (let c = 0; c < e.path.split('/').length; c++) add(e, c);
  for (const [k, l] of tries) {
    const prefix = k ? k.split('/') : [];
    for (const e of l) {
      try {
        const rel = e.path.split('/').slice(prefix.length), f = await (await child(await dirAt(root, rel.slice(0, -1)), rel[rel.length - 1], false)).getFile();
        if (sameFile(f, e)) return { prefix };
        if (why === 'elsewhere' && rel.length > 1) why = 'changed';
      } catch (err) { if (/NotAllowed|NotReadable|Security/.test(err.name)) why = 'denied'; }
    }
  }
  return { why };
}
// Moves one file to the same relative place under `bin`. The original is removed only once its copy is complete.
async function moveFile(root, bin, e, prefix) {
  const parts = e.path.split('/');
  const rel = parts.slice(prefix.length), name = rel.pop(), from = await dirAt(root, rel), h = await child(from, name, false), f = await h.getFile();
  if (!sameFile(f, e)) throw new Error('changed since the scan');
  const to = await dirAt(bin, rel, true), out = await to.getFileHandle(name, { create: true });
  try {
    await f.stream().pipeTo(await out.createWritable());
    if ((await out.getFile()).size !== f.size) throw new Error('copy incomplete');
  } catch (err) { await to.removeEntry(name).catch(() => {}); throw err; }
  await from.removeEntry(h.name);
}

// A script that does the same move from Terminal, for folders the browser may not change. Never overwrites, and skips files whose size changed.
function moveScript(entries, bin, home) {
  const q = s => "'" + s.replace(/'/g, "'\\''") + "'";
  return `#!/bin/bash
# Moves the files marked in the duplicate finder into one folder. It deletes nothing.
cd -- "\${1:-${home ? '$HOME/' + home : ''}}" || exit 1
bin=${q(bin)}
moved=0; stayed=0
if stat -f%z . >/dev/null 2>&1; then size() { stat -f%z "$1"; }; else size() { stat -c%s "$1"; }; fi
m() {
  if [ ! -f "$1" ]; then echo "Not found: $1"; stayed=$((stayed+1)); return; fi
  if [ "$(size "$1")" != "$2" ]; then echo "Changed since the scan: $1"; stayed=$((stayed+1)); return; fi
  mkdir -p "$bin/$(dirname "$1")" && mv -n "$1" "$bin/$1"
  if [ ! -e "$1" ] && [ -f "$bin/$1" ]; then moved=$((moved+1)); else echo "Could not move: $1"; stayed=$((stayed+1)); fi
}
${entries.map(e => `m ${q('./' + e.path.split('/').slice(1).join('/'))} ${e.size}`).join('\n')}
echo
echo "Moved $moved files into: $PWD/$bin"
if [ "$stayed" -gt 0 ]; then echo "$stayed files stayed where they were."; fi
if [ "$moved" -gt 0 ] && command -v open >/dev/null 2>&1; then open "$bin"; fi
`;
}
// A date in seconds, or 0 when it can't be right.
const saneDate = t => t > Date.UTC(1980, 0, 2) / 1000 && t < Date.now() / 1000 + 172800 ? t : 0;
