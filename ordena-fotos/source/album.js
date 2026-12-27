// Pure logic for the album: which folder each month has, what to do with each photo, and the moves that follow. No DOM.

// ---------- Folder names ----------
const MONTHS = {
  ca: { full: ['gener', 'febrer', 'març', 'abril', 'maig', 'juny', 'juliol', 'agost', 'setembre', 'octubre', 'novembre', 'desembre'], abbr: ['gen', 'feb', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'oct', 'nov', 'des'], also: { febr: 2, ag: 8 } },
  es: { full: ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'], abbr: ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'], also: { sept: 9, setiembre: 9 } },
  en: { full: ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'], abbr: ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'], also: { sept: 9 } },
  fr: { full: ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'], abbr: ['jan', 'fév', 'mar', 'avr', 'mai', 'jui', 'jul', 'aoû', 'sep', 'oct', 'nov', 'déc'], also: {} },
};
const nfc = s => s.normalize('NFC');
const plain = s => [...nfc(s)].map(c => c.normalize('NFD')[0]).join('').toLowerCase(); // same length as the NFC name
const WORDS = new Map(); // "juliol" -> [{lang, month, abbr}]
for (const [lang, t] of Object.entries(MONTHS)) {
  const put = (w, month, abbr) => WORDS.set(plain(w), [...(WORDS.get(plain(w)) || []), { lang, month, abbr }]);
  t.full.forEach((w, i) => put(w, i + 1, false)); t.abbr.forEach((w, i) => { if (plain(w) !== plain(t.full[i])) put(w, i + 1, true); });
  for (const [w, m] of Object.entries(t.also)) put(w, m, true);
}
const two = n => String(n).padStart(2, '0');
// "07 - Juliol" -> {year, month, tpl: "{MM} - {N}", words, extra}. `extra` is true when the name says more than the date, such as "07 Roma".
function parseDir(name) {
  const s = nfc(name), b = plain(name), cut = []; // [from, to, token]
  let year = 0, month = 0, words = null, text = '', amb = false;
  let m = b.match(/(?<!\d)((?:19|20)\d\d)(0[1-9]|1[0-2])(?!\d)/);
  if (m) { year = +m[1]; month = +m[2]; cut.push([m.index, m.index + 6, '{Y}{MM}']); }
  else if ((m = b.match(/(?<!\d)(19|20)\d\d(?!\d)/))) { year = +m[0]; cut.push([m.index, m.index + 4, '{Y}']); }
  for (const w of b.matchAll(/[a-z]+/g)) {
    const hit = WORDS.get(w[0]); if (!hit) continue;
    if (words) return { year, month: 0, extra: true };
    if (month && !hit.some(x => x.month === month)) return { year, month: 0, extra: true };
    words = month ? hit.filter(x => x.month === month) : hit; month = words[0].month; text = s.slice(w.index, w.index + w[0].length);
    cut.push([w.index, w.index + w[0].length, words.every(x => x.abbr) ? '{A}' : '{N}']);
  }
  const free = [...b.matchAll(/\d+/g)].filter(d => !cut.some(c => d.index >= c[0] && d.index < c[1]));
  if (free.length > 1 || (free.length && cut.some(c => c[2] === '{Y}{MM}'))) return { year, month: 0, extra: true };
  if (free.length) {
    const d = free[0], n = +d[0];
    if (d[0].length > 2 || n < 1 || n > 12 || (month && !words.some(x => x.month === n))) return { year, month: 0, extra: true };
    if (words) words = words.filter(x => x.month === n);
    month = n; amb = n > 9; cut.push([d.index, d.index + d[0].length, d[0].length === 2 ? '{MM}' : '{M}']);
  }
  let tpl = '', at = 0;
  for (const [f, t, k] of cut.sort((x, y) => x[0] - y[0])) { tpl += s.slice(at, f) + k; at = t; }
  tpl += s.slice(at);
  const left = plain(tpl.replace(/\{\w+\}/g, ' ')).replace(/\b(de|del|d|l|la|el|of|mes|any|fotos?|ano|year|month|photos?)\b/g, '');
  return { year, month, tpl, words, text, amb, extra: /\p{L}|\d/u.test(left) };
}
const caseOf = t => t === t.toUpperCase() && t.length > 1 ? 'upper' : t[0] !== t[0].toLowerCase() ? 'title' : 'lower';
// Reads the album's own way of naming folders from the ones it already has. dirs: array of path arrays.
function learnPattern(dirs) {
  const parsed = dirs.map(p => ({ path: p, at: parseDir(p[p.length - 1]), up: p.length > 1 ? parseDir(p[p.length - 2]) : null }));
  const recs = [], years = [];
  for (const { path, at, up } of parsed) {
    const inYear = up && up.year && !up.month && up.tpl;
    if (at.month && at.tpl && inYear && (!at.year || at.year === up.year)) recs.push({ path, y: up.year, m: at.month, prefix: path.slice(0, -2), yearTpl: up.tpl, yearExtra: up.extra, at });
    else if (at.month && at.tpl && at.year) recs.push({ path, y: at.year, m: at.month, prefix: path.slice(0, -1), yearTpl: '', yearExtra: false, at });
    else if (at.year && !at.month && at.tpl) years.push({ path, y: at.year, tpl: at.tpl, extra: at.extra, prefix: path.slice(0, -1) });
  }
  // "10" fits both "1, 2, 3" and "01, 02, 03", so it follows whatever the other folders do.
  const sure = recs.filter(r => !r.at.amb), single = sure.filter(r => r.at.tpl.includes('{M}')).map(r => r.at.tpl);
  for (const r of recs) if (r.at.amb && single.includes(r.at.tpl.replace('{MM}', '{M}')) && !sure.some(x => x.at.tpl === r.at.tpl)) r.at.tpl = r.at.tpl.replace('{MM}', '{M}');
  const best = (list, key) => { const n = new Map(); for (const x of list) n.set(key(x), [...(n.get(key(x)) || []), x]); return [...n.values()].sort((a, b) => b.length - a.length)[0]; };
  const key = r => [r.prefix.map(plain).join('/'), r.yearTpl, r.at.tpl].join('\0');
  const neat = recs.filter(r => !r.at.extra && !r.yearExtra);
  let win = neat.length ? best(neat, key) : null;
  if (!win && recs.length) { win = best(recs, key); if (win.length < 3) win = null; }
  const p = { prefix: [], yearTpl: '{Y}', monthTpl: '{MM}', lang: 'ca', style: 'title', seen: 0, names: {} };
  if (win) {
    Object.assign(p, { prefix: win[0].prefix, yearTpl: win[0].yearTpl, monthTpl: win[0].at.tpl, seen: win.length });
    const named = win.filter(r => r.at.words);
    if (named.length) {
      const langs = Object.keys(MONTHS).map(l => [l, named.filter(r => r.at.words.some(w => w.lang === l)).length]).sort((a, b) => b[1] - a[1]); p.lang = langs[0][0];
      p.style = caseOf(best(named, r => caseOf(r.at.text))[0].at.text);
      for (const r of named) if (r.at.words.some(w => w.lang === p.lang)) p.names[r.m] ||= r.at.text;
    }
  } else if (years.some(y => !y.extra)) { const g = best(years.filter(y => !y.extra), y => y.prefix.map(plain).join('/') + '\0' + y.tpl); p.prefix = g[0].prefix; p.yearTpl = g[0].tpl; p.yearsOnly = g.length; }
  return { pattern: p, recs, years };
}
const PRESETS = [['{Y}', '{MM}'], ['{Y}', '{MM} - {N}'], ['{Y}', '{MM} {N}'], ['{Y}', '{N}'], ['{Y}', '{Y}-{MM}'], ['', '{Y}-{MM}'], ['', '{Y}-{MM} {N}']];
function fill(tpl, p, y, m) {
  const cased = w => p.style === 'upper' ? w.toUpperCase() : p.style === 'title' ? w[0].toUpperCase() + w.slice(1) : w;
  const word = k => p.names[m] || cased(MONTHS[p.lang][k][m - 1]);
  return tpl.replace(/\{(\w+)\}/g, (_, k) => k === 'Y' ? y : k === 'MM' ? two(m) : k === 'M' ? m : k === 'N' ? word('full') : word('abbr'));
}
// The folder for a month: the album's own if it is there, otherwise a new one named the same way. Returns {path, isNew}.
function monthDir(book, y, m) {
  if (book.month) return y === book.month.y && m === book.month.m ? { path: [], isNew: false } : null; // the chosen folder is that month
  if (book.strict && book.base && y !== +book.base) return null; // the chosen folder is one year, and this is another
  const d = findMonth(book, y, m); return { ...d, path: realPath(book, d.path) };
}
// The folders of one place. `at` says that the chosen folder is itself a year, or a month, as {y, m}. Inside a year folder the
// names are read as if the year were a folder above them, which realPath takes off again.
const realPath = (book, p) => book.base && p[0] === book.base ? p.slice(1) : p;
function makeBook(root, dirs, at, strict) {
  const b = { root, dirs, strict, base: at && at.y && !at.m ? String(at.y) : '', month: at && at.y && at.m ? at : null, names: new Map() };
  const p = relearn(b); if (b.base) { p.prefix = []; p.yearTpl = '{Y}'; }
  b.learned = b.pattern = p; return b;
}
function relearn(b) {
  const l = learnPattern(b.base ? [[b.base], ...b.dirs.map(d => [b.base, ...d])] : b.dirs);
  b.recs = l.recs; b.years = l.years; b.memo = null; return l.pattern;
}
// What a folder's own name says: {y, m} for "2013-07", {y: 2013, m: 0} for "2013", {y: 0, m: 7} for "07 Juliol", or null.
function folderDate(name) { const at = parseDir(name); return at.extra || !at.tpl || (!at.year && !at.month) || at.year > new Date().getFullYear() ? null : { y: at.year, m: at.month }; }
function folderYear(dirs) { for (let i = dirs.length - 1; i >= 0; i--) { const y = parseDir(dirs[i]).year; if (y >= 1900 && y <= new Date().getFullYear()) return y; } return 0; }
// A folder name worth keeping when its photos are filed by month, such as "Viatge a Roma". Null for "DCIM", "100APPLE" or "2013".
const DULL = /^(dcim|c[aà]mera|cámara|camera roll|rodet|\d+[a-z_]{0,6}\d*|img[ _-]?\d*|images?|imatges|im[aá]genes|fotos?|photos?|pictures|v[ií]deos?|whatsapp.*|takeout|google .*|(photos from|fotos de|fotos del|fotos des de) \d+|screenshots?|captures.*|nova carpeta.*|nueva carpeta.*|carpeta sense t.*|untitled.*|new folder.*|sent|private|to delete .*)$/i;
function eventName(dirs) { for (let i = dirs.length - 1; i >= 0; i--) { const n = nfc(dirs[i]).trim(), at = parseDir(n); if (!DULL.test(n) && !(at.tpl && !at.extra && (at.year || at.month)) && /\p{L}{3}/u.test(n)) return dirs[i]; } return ''; }
function findMonth(album, y, m) {
  const p = album.pattern, same = (a, b) => a.length === b.length && a.every((x, i) => plain(x) === plain(b[i]));
  const k = [p.prefix.join('/'), p.yearTpl, p.monthTpl, y, m].join('\0'); album.memo ||= new Map();
  if (album.memo.has(k)) return album.memo.get(k);
  const yearName = p.yearTpl && fill(p.yearTpl, p, y, m);
  const yearHere = p.yearTpl && album.years.find(d => d.y === y && same(d.prefix, p.prefix) && (plain(d.path[d.path.length - 1]) === plain(yearName))) || p.yearTpl && album.years.find(d => d.y === y && !d.extra && same(d.prefix, p.prefix));
  const want = [...(yearHere ? yearHere.path : [...p.prefix, ...(p.yearTpl ? [yearName] : [])]), fill(p.monthTpl, p, y, m)];
  const mine = album.recs.filter(r => r.y === y && r.m === m && same(r.prefix, p.prefix));
  const hit = mine.find(r => same(r.path, want)) || mine.find(r => !r.at.extra && !r.yearExtra);
  const out = hit ? { path: hit.path, isNew: false } : { path: want, isNew: true };
  album.memo.set(k, out); return out;
}

// ---------- Dates ----------
// A date written in the file name: IMG_20230714_101112, IMG-20230714-WA0003, 2023-07-14 10.11.12, 1689329472000. In seconds, or 0.
function nameDate(name) {
  const s = stemOf(name);
  let m = s.match(/(?<!\d)((?:19[89]|20[0-4])\d)([-_. ]?)(0[1-9]|1[0-2])\2(0[1-9]|[12]\d|3[01])(?:(?!\d)|(?=[0-2]\d[0-5]\d[0-5]\d))(?:[-_ .T]*(?:at |a las |a les )?([01]\d|2[0-3])[-_.:h]?([0-5]\d)(?:[-_.:m]?([0-5]\d))?)?/i);
  if (m) {
    const d = new Date(+m[1], m[3] - 1, +m[4], +(m[5] || 12), +(m[6] || 0), +(m[7] || 0));
    if (d.getMonth() === m[3] - 1 && d.getTime() < Date.now() + 172800e3) return d.getTime() / 1000;
  }
  m = s.match(/(?<!\d)(1[0-9]\d{11})(?!\d)/); // milliseconds since 1970, as Facebook and some Android apps do
  return m && +m[1] < Date.now() && /^\D{0,12}\d{13}\D{0,6}$/.test(s) ? Math.floor(m[1] / 1000) : 0;
}
// A month from the folders the photo is in, such as "2019/07 Juliol". Returns {y, m} or null.
function folderMonth(dirs) {
  for (let i = dirs.length - 1; i >= 0; i--) {
    const at = parseDir(dirs[i]), day = nameDate(dirs[i] + '.x');
    if (day) return { y: new Date(day * 1000).getFullYear(), m: new Date(day * 1000).getMonth() + 1 };
    if (!at.month || (at.extra && !at.year && !/^\d\d\D/.test(dirs[i]))) continue; // "Roma 3" is not March, "07 Roma" is July
    if (at.year) return { y: at.year, m: at.month };
    const up = i && parseDir(dirs[i - 1]); if (up && up.year && !up.month) return { y: up.year, m: at.month };
  }
  return null;
}
// Best date for an item. sure: whether it can be trusted to file the photo without asking.
function dateItem(i, { own, sidecar, disk }) {
  const from = (t, by, sure) => { const d = new Date(t * 1000); return { y: d.getFullYear(), m: d.getMonth() + 1, t, by, sure }; };
  if (own) return from(own, 'meta', true);
  if (sidecar) return from(sidecar, 'takeout', true);
  const n = nameDate(i.name); if (n) return from(n, 'name', true);
  const f = folderMonth([i.root.name, ...i.dirs]); if (f) return { ...f, t: 0, by: 'folder', sure: true };
  const y = folderYear([i.root.name, ...i.dirs]), d = disk ? from(disk, 'disk', false) : null;
  i.guess = y || d?.y || 0; return y && d && d.y !== y ? null : d; // a file date from another year than the folder says nothing about the month
}

// ---------- Matching origin against album ----------
const LOSSLESS = /\.(heic|heif|dng|cr2|cr3|nef|arw|orf|rw2|raf|png|tiff?)$/i;
// Which of two versions is better: 1 the first, -1 the second, 0 not clear.
function compareQuality(a, b) {
  const pa = pixels(a), pb = pixels(b);
  if (Math.abs(pa - pb) > Math.max(pa, pb) * .01) return pa > pb ? 1 : -1;
  // Equal resolution: the heaviest, unless the formats differ, because a JPEG made from a HEIC weighs more and shows less.
  if (LOSSLESS.test(a.name) !== LOSSLESS.test(b.name)) return 0;
  return a.size > b.size * 1.03 ? 1 : b.size > a.size * 1.03 ? -1 : 0;
}
const sameClip = (a, b) => sameLength(a.fp.d, b.fp.d) && sameShape(a.fp, b.fp) && a.fp.f && b.fp.f && a.fp.f.filter(f => !f.flat).length > 1 && a.fp.f.every((f, k) => sameFrame(f, b.fp.f[k]));
const sameLook = (a, b) => a.kind === 'video' ? sameClip(a, b) : samePicture(a.fp, b.fp);
// Gives every origin item a state: 'same' (identical), 'version' (same photo saved differently), 'similar' (another shot) or 'new'; and item.match, the photo it was compared with.
async function matchItems(album, origin, seconds = 120) {
  let t = Date.now(); const rest = async () => { if (Date.now() - t > 40) { await tick(); t = Date.now(); } };
  const byHash = new Map(), group = (m, k, v) => m.has(k) ? m.get(k).push(v) : m.set(k, [v]);
  for (const a of album) if (a.hash) group(byHash, a.hash, a);
  const own = new Map(); let left = [];
  for (const o of origin) {
    o.state = 'new'; o.match = null; o.quality = 0; o.twins = 0;
    const hit = o.hash && byHash.get(o.hash);
    if (hit) { o.state = 'same'; o.match = hit[0]; } else if (o.hash) group(own, o.hash, o); else left.push(o);
  }
  for (const g of own.values()) { // copies among the origins: one stands for all
    g.sort((a, b) => (b.date?.sure ? 1 : 0) - (a.date?.sure ? 1 : 0) || better(a, b));
    for (const o of g.slice(1)) { o.state = 'same'; o.match = g[0]; g[0].twins++; }
    left.push(g[0]);
  }
  left.sort(better);
  const seenPic = left.filter(o => o.fp), alb = { image: album.filter(a => a.fp && a.kind === 'image').sort(better), video: album.filter(a => a.fp && a.fp.f && a.kind === 'video').sort(better) };
  const h0 = Int32Array.from(alb.image, i => i.fp.h[0]), h1 = Int32Array.from(alb.image, i => i.fp.h[1]);
  const heads = []; // origin photos that nothing better stands for yet
  for (const o of seenPic) {
    await rest();
    let hit = null;
    if (o.kind === 'image') { const a = o.fp.h[0], b = o.fp.h[1]; for (let j = 0; j < h0.length && !hit; j++) if (pop(a ^ h0[j]) + pop(b ^ h1[j]) <= 10 && samePicture(o.fp, alb.image[j].fp)) hit = alb.image[j]; }
    else if (o.fp.f) hit = alb.video.find(a => sameClip(o, a));
    const q = hit ? compareQuality(o, hit) : 0;
    if (hit && q === 1 && hit.beatenBy) { o.state = 'version'; o.match = hit.beatenBy; o.quality = compareQuality(o, hit.beatenBy); continue; } // a better origin copy already takes its place
    if (hit) { o.state = 'version'; o.match = hit; o.quality = q; if (q === 1) hit.beatenBy = o; continue; }
    const mate = heads.find(x => x.kind === o.kind && (o.kind !== 'video' || (o.fp.f && x.fp.f)) && (o.kind === 'video' || ham(o.fp, x.fp) <= 10) && sameLook(o, x));
    if (mate) { o.state = 'version'; o.match = mate; o.quality = compareQuality(o, mate); if (!mate.date?.sure && o.date?.sure) mate.date = o.date; continue; }
    heads.push(o);
  }
  const timed = alb.image.filter(a => a.taken).sort((a, b) => a.taken - b.taken), times = timed.map(a => a.taken);
  for (const o of heads) {
    if (o.kind !== 'image' || !o.taken) continue;
    await rest();
    let lo = 0, hi = times.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (times[mid] < o.taken - seconds) lo = mid + 1; else hi = mid; }
    let bestGap = Infinity;
    for (let j = lo; j < times.length && times[j] <= o.taken + seconds; j++) { const gap = Math.abs(times[j] - o.taken); if (gap < bestGap && similarShot(o.fp, timed[j].fp)) { bestGap = gap; o.match = timed[j]; } }
    if (o.match) { o.state = 'similar'; o.quality = compareQuality(o, o.match); }
  }
}
const inAlbum = i => i.root.role === 'album';
// What the tool proposes. 'move' into the album, 'swap' with the album's worse copy, 'aside' into "To delete", '' leave it.
function suggest(o) {
  if (o.state === 'same') return 'aside';
  if (o.state === 'version') return o.quality === 1 && inAlbum(o.match) ? 'swap' : o.quality === 0 ? '' : o.quality === -1 ? 'aside' : '';
  if (o.state === 'similar') return '';
  return o.date?.sure && !o.tiny ? 'move' : '';
}

// ---------- The moves ----------
const binPath = (bin, i, name) => [bin, ...i.dirs, name];
// The copy that stays when this one is set aside. Null when the person chose to set every copy aside.
function keeper(o) { let k = o.match, n = 0; while (k && k.act === 'aside' && n++ < 9) k = k.match; return k && k.act !== 'aside' ? k : null; }
// Turns choices into file moves. albumNames: Map of folder path (joined, plain) -> Set of plain names in it.
function planMoves(origin, album, albumNames, bin) {
  const ops = [], used = new Map(), stems = new Map(), key = p => p.map(plain).join('/'), swapped = new Set();
  const names = dir => { const k = key(dir); if (!used.has(k)) used.set(k, new Set(albumNames.get(k) || [])); return used.get(k); };
  for (const o of origin) if (o.act === 'swap' && o.match && inAlbum(o.match) && !swapped.has(o.match)) {
    swapped.add(o.match);
    for (const f of o.match.files) names(o.match.dirs).delete(plain(f.name));
  }
  const root = album.root, done = new Set();
  for (const o of origin) {
    if (o.act === 'aside') { ops.push({ item: o, kind: 'aside', keep: keeper(o)?.files[0] || null, files: o.files.map(f => ({ f, root: o.root, path: binPath(bin, o, f.name) })) }); continue; }
    if (o.act !== 'move' && o.act !== 'swap') continue;
    let dir, isNew = false;
    const swap = o.act === 'swap' && !done.has(o.match) ? o.match : null;
    if (swap) { done.add(swap); dir = swap.dirs; } else { if (!o.date) continue; const d = monthDir(album, o.date.y, o.date.m); if (!d) continue; dir = o.sub ? [...d.path, o.sub] : d.path; isNew = d.isNew; }
    // Files of one shot (HEIC + MOV, RAW + JPG) get the same number, so they stay a pair.
    const taken = names(dir), stem = stemOf(o.name), sk = [o.root.id, key(o.dirs), plain(stem), key(dir)].join('\0');
    const free = n => o.files.every(f => !taken.has(plain(numbered(f.name, stem, n))));
    let n = stems.get(sk) || 0; while (!free(n)) n++;
    stems.set(sk, n);
    const files = o.files.map(f => { const name = numbered(f.name, stem, n); taken.add(plain(name)); return { f, root, path: [...dir, name] }; });
    ops.push({ item: o, kind: swap ? 'swap' : 'move', isNew, files, out: swap ? swap.files.map(f => ({ f, root, path: binPath(bin, swap, f.name) })) : [] });
  }
  return ops.sort((a, b) => (b.kind === 'aside') - (a.kind === 'aside')); // while the copies that stay are still where they were seen
}
const numbered = (name, stem, n) => n ? stem + ' (' + (n + 1) + ')' + name.slice(stem.length) : name;

// ---------- Terminal script ----------
// Does the same moves with mv: instant on one disk, and it keeps the files' dates. Never overwrites. Finds the folders on its own, or asks.
function moveScript(ops, roots) {
  const q = s => "'" + s.replace(/'/g, "'\\''") + "'", rel = p => './' + p.join('/');
  const line = x => `m ${x.f.root.id} ${q(rel([...x.f.dirs, x.f.name]))} ${x.f.size} ${x.root.id} ${q(rel(x.path))}`;
  const body = ops.map(o => o.kind === 'swap' ? `if ${o.out.map(line).join(' && ')}; then\n  ${o.files.map(x => line(x) + ` || { ${o.out.map(y => `back ${y.root.id} ${q(rel(y.path))} ${y.f.root.id} ${q(rel([...y.f.dirs, y.f.name]))}`).join('; ')}; }`).slice(0, 1).concat(o.files.slice(1).map(line)).join('\n  ')}\nfi` : (o.keep ? `k ${o.keep.root.id} ${q(rel([...o.keep.dirs, o.keep.name]))} ${o.keep.size} ${o.item.root.id} ${q(rel([...o.item.dirs, o.item.name]))} && ` : '') + (o.files.length > 1 ? '{ ' + o.files.map(line).join('; ') + '; }' : line(o.files[0])));
  const probes = r => ops.flatMap(o => [...o.files, ...(o.out || [])]).filter(x => x.f.root === r).slice(0, 3).map(x => q(rel([...x.f.dirs, x.f.name])));
  return `#!/bin/bash
# Fet amb Ordena fotos. Mou les fotos triades. No esborra ni sobreescriu cap fitxer.
moved=0; stayed=0; made=0
if stat -f%z . >/dev/null 2>&1; then size() { stat -f%z "$1"; }; else size() { stat -c%s "$1"; }; fi
has() { local d="$1"; shift; local f; [ -d "$d" ] || return 1; for f in "$@"; do [ -f "$d/$f" ] || return 1; done; }
# find_root NOM FITXERS...: busca la carpeta als discos i a la carpeta personal; si no n'hi ha exactament una, la demana.
find_root() {
  local name="$1" d hit="" n=0 seen="|" real; shift
  if [ $# -gt 0 ]; then
    for d in /Volumes/"$name" /Volumes/*/"$name" /Volumes/*/*/"$name" /Volumes/*/*/*/"$name" "$HOME/$name" "$HOME"/*/"$name" "$HOME"/*/*/"$name" "$PWD/$name"; do
      has "$d" "$@" || continue
      real="$(cd "$d" && pwd -P)"; case "$seen" in *"|$real|"*) continue;; esac
      seen="$seen$real|"; hit="$real"; n=$((n+1))
    done 2>/dev/null
  fi
  while [ "$n" -ne 1 ]; do
    printf 'Arrossega aquí la carpeta «%s» des del Finder i prem Retorn: ' "$name" >&2
    IFS= read -r d || exit 1
    d="$(printf '%s' "$d" | sed -e 's/[[:space:]]*$//' -e "s/^'\\(.*\\)'\\$/\\1/" -e 's/\\\\\\(.\\)/\\1/g')"
    if has "$d" "$@"; then hit="$d"; n=1; else echo 'No és aquesta carpeta: no hi trobo les fotos analitzades.' >&2; fi
  done
  printf '%s' "$hit"
}
m() {
  local from to; eval "from=\\"\\$r$1\\"; to=\\"\\$r$4\\""
  if [ ! -f "$from/$2" ]; then echo "No trobat: $2"; stayed=$((stayed+1)); return 1; fi
  if [ "$(size "$from/$2")" != "$3" ]; then echo "Ha canviat des de l'anàlisi: $2"; stayed=$((stayed+1)); return 1; fi
  if [ -e "$to/$5" ]; then echo "Ja hi ha un fitxer amb aquest nom: $5"; stayed=$((stayed+1)); return 1; fi
  mkdir -p "$(dirname "$to/$5")" && mv -n "$from/$2" "$to/$5"
  if [ ! -e "$from/$2" ] && [ -f "$to/$5" ]; then moved=$((moved+1)); else echo "No s'ha pogut moure: $2"; stayed=$((stayed+1)); return 1; fi
}
# k: comprova que la còpia que es conserva hi és i que no és el mateix fitxer
k() {
  local a b; eval "a=\\"\\$r$1\\"; b=\\"\\$r$4\\""
  if [ -f "$a/$2" ] && [ "$(size "$a/$2")" = "$3" ] && ! [ "$a/$2" -ef "$b/$5" ]; then return 0; fi
  echo "No es mou perquè no trobo l'altra còpia: $5"; stayed=$((stayed+1)); return 1
}
back() { local from to; eval "from=\\"\\$r$1\\"; to=\\"\\$r$3\\""; [ -e "$to/$4" ] || mv -n "$from/$2" "$to/$4"; }
${roots.map(r => `r${r.id}="$(find_root ${q(r.name)} ${probes(r).join(' ')})" || exit 1`).join('\n')}
${roots.map(r => `echo "${'Carpeta'}: $r${r.id}"`).join('\n')}

${body.join('\n')}

echo
echo "Fitxers moguts: $moved"
if [ "$stayed" -gt 0 ]; then echo "S'han quedat on eren: $stayed"; fi
`;
}
