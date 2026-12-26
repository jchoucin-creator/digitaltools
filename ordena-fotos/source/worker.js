// Hashing and picture decoding. Runs inside workers, or in the page itself where workers are blocked.
let heif;
async function decodeHeic(blob) {
  if (!heif) {
    heif = await libheif(); // defined by the libheif bundle, which is placed ahead of this file in the worker
  }
  const imgs = new heif.HeifDecoder().decode(new Uint8Array(await blob.arrayBuffer()));
  if (!imgs.length) throw new Error('not a HEIC picture');
  const im = imgs.find(i => i.is_primary && i.is_primary()) || imgs[0], w = im.get_width(), h = im.get_height();
  const id = new ImageData(w, h);
  await new Promise((ok, no) => im.display(id, r => r ? ok() : no(new Error('HEIC decode failed'))));
  imgs.forEach(i => i.free());
  return createImageBitmap(id);
}
async function decode(src, name) {
  const blob = await toBlob(src);
  const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const isHeif = String.fromCharCode(...head.slice(4, 8)) === 'ftyp';
  try { return await createImageBitmap(blob); } catch (e) { if (isHeif) return decodeHeic(blob); throw e; }
}
function shrink(bmp, max) {
  // Halve repeatedly so big photos and their small copies average down to the same pixels.
  let w = bmp.width, h = bmp.height, cur = bmp;
  const k = Math.min(1, max / Math.max(w, h)), W = Math.max(1, Math.round(w * k)), H = Math.max(1, Math.round(h * k));
  do {
    w = Math.max(W, Math.ceil(w / 2)); h = Math.max(H, Math.ceil(h / 2));
    const c = new OffscreenCanvas(w, h), x = c.getContext('2d', { willReadFrequently: w === W && h === H });
    x.fillStyle = '#fff'; x.fillRect(0, 0, w, h);
    x.imageSmoothingQuality = 'high'; x.drawImage(cur, 0, 0, w, h); cur = c;
  } while (w > W || h > H);
  return cur;
}
function resample(px, W, H, n, m, f) { // area average to n x m
  const out = new Float32Array(n * m);
  for (let y = 0; y < m; y++) for (let x = 0; x < n; x++) {
    const x0 = Math.floor(x * W / n), x1 = Math.max(x0 + 1, Math.floor((x + 1) * W / n)), y0 = Math.floor(y * H / m), y1 = Math.max(y0 + 1, Math.floor((y + 1) * H / m));
    let s = 0;
    for (let j = y0; j < y1; j++) for (let i = x0; i < x1; i++) s += f(px, (Math.min(j, H - 1) * W + Math.min(i, W - 1)) * 4);
    out[y * n + x] = s / ((x1 - x0) * (y1 - y0));
  }
  return out;
}
const lum = (p, i) => .299 * p[i] + .587 * p[i + 1] + .114 * p[i + 2];
// When a photo or video was taken according to its own metadata, in seconds, as local time where it was taken. 0 if it doesn't say.
function tiffDate(u, at) {
  const d = new DataView(u.buffer, u.byteOffset + at), le = d.getUint16(0) === 0x4949;
  if (!le && d.getUint16(0) !== 0x4d4d) return 0;
  const find = (off, tag) => { if (off) for (let i = 0, n = d.getUint16(off, le); i < n; i++) if (d.getUint16(off + 2 + i * 12, le) === tag) return d.getUint32(off + 10 + i * 12, le); return 0; };
  const ifd = d.getUint32(4, le), sub = find(ifd, 0x8769) || ifd, base = u.byteOffset + at;
  for (const tag of [0x9003, 0x9004]) {
    const p = find(sub, tag);
    const m = p && String.fromCharCode(...new Uint8Array(u.buffer, base + p, 19)).match(/^(\d{4})[:\-](\d\d)[:\-](\d\d) (\d\d):(\d\d):(\d\d)$/);
    const t = m && +m[2] && +m[3] ? saneDate(new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() / 1000) : 0;
    if (t) return t;
  }
  return 0;
}
async function takenAt(blob) {
  const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer()), s4 = String.fromCharCode(...head.slice(4, 8));
  const tiff = (head[0] === 0x49 && head[1] === 0x49) || (head[0] === 0x4d && head[1] === 0x4d);
  const u = new Uint8Array(await blob.slice(0, s4 === 'ftyp' ? Math.min(blob.size, 2e7) : 1 << 20).arrayBuffer());
  if (tiff) { try { return tiffDate(u, 0); } catch { return 0; } } // TIFF and most RAW formats
  const png = head[0] === 0x89;
  for (let p = 0; p + 14 < u.length; p++) {
    const c = u[p];
    let at = 0;
    if (c === 69 && u[p + 1] === 120 && u[p + 2] === 105 && u[p + 3] === 102 && !u[p + 4] && !u[p + 5]) at = p + 6; // "Exif\0\0"
    else if (c === 69 && u[p + 1] === 88 && u[p + 2] === 73 && u[p + 3] === 70 && head[0] === 0x52) at = p + 8; // WebP "EXIF" chunk
    else if (png && c === 101 && u[p + 1] === 88 && u[p + 2] === 73 && u[p + 3] === 102) at = p + 4; // PNG "eXIf" chunk
    else if (c === 67 && u[p + 1] === 77 && u[p + 2] === 84 && u[p + 3] === 50) at = p + 4; // Canon CR3 "CMT2"
    if (!at) continue;
    try { const t = tiffDate(u, at); if (t) return t; } catch {}
  }
  return 0;
}
// Same for MP4, MOV and 3GP: Apple's own creation date if there is one, or the one in the movie header.
async function filmedAt(blob) {
  for (let p = 0; p + 16 <= blob.size;) {
    const d = await bytes(blob, p, p + 16), type = String.fromCharCode(d.getUint8(4), d.getUint8(5), d.getUint8(6), d.getUint8(7));
    let n = d.getUint32(0); if (n === 1) n = Number(d.getBigUint64(8)); if (!n) n = blob.size - p;
    if (n < 8 || !/^[ -~]{4}$/.test(type)) return 0;
    if (type === 'moov') {
      if (n > 1e8) return 0;
      const u = new Uint8Array(await blob.slice(p, p + n).arrayBuffer()), v = new DataView(u.buffer), s = new TextDecoder('latin1').decode(u);
      const m = s.includes('com.apple.quicktime.creationdate') && s.match(/(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:[+-]\d\d:?\d\d|Z)/);
      if (m) { const t = saneDate(new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() / 1000); if (t) return t; }
      const h = s.indexOf('mvhd'); if (h < 0 || h + 20 > u.length) return 0;
      return saneDate((u[h + 4] === 1 ? Number(v.getBigUint64(h + 8)) : v.getUint32(h + 8)) - 2082844800);
    }
    p += n;
  }
  return 0;
}
async function fingerprint(src) {
  return { ...await printOf(await decode(src)), t: await takenAt(await toBlob(src)).catch(() => 0) };
}
async function printOf(bmp) {
  const w = bmp.width, h_ = bmp.height, c = shrink(bmp, 512);
  bmp.close();
  const W = c.width, H = c.height, px = c.getContext('2d').getImageData(0, 0, W, H).data;
  const g = resample(px, W, H, 64, 64, lum), d = resample(px, W, H, 9, 8, lum), h = [0, 0];
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) if (d[y * 9 + x] > d[y * 9 + x + 1]) h[y >> 2] |= 1 << ((y & 3) * 8 + x);
  const cb = resample(px, W, H, 8, 8, (p, i) => p[i + 2] - lum(p, i)), cr = resample(px, W, H, 8, 8, (p, i) => p[i] - lum(p, i));
  const col = new Int16Array(128); col.set(cb.map(Math.round)); col.set(cr.map(Math.round), 64);
  let m = 0, v = 0; for (const q of g) m += q / 4096; for (const q of g) v += (q - m) ** 2 / 4096;
  return { w, h_, h, g: Uint8Array.from(g, Math.round), c: col, flat: Math.sqrt(v) < 4 };
}
async function thumb(src, max) {
  const bmp = await decode(src), c = shrink(bmp, max); bmp.close();
  return c.convertToBlob({ type: 'image/jpeg', quality: .8 });
}
// A key for what a document says: all its text without spacing, plus the pictures inside. Null when there is too little to compare.
async function textKey(src, name) {
  const blob = await toBlob(src);
  if (/\.pdf$/i.test(name)) { // the whole file, minus the dates, ids and offsets that change every time the same PDF is made again
    if (blob.size > 6e7) return null;
    const s = new TextDecoder('latin1').decode(await blob.arrayBuffer());
    return hashSrc({ file: new Blob([s.replace(/D:\d{8,14}[^)\s>]{0,8}/g, '').replace(/\/ID\s*\[[^\]]{0,300}\]/g, '').replace(/(uuid:)[0-9a-f-]{32,36}/gi, '').replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[^<"]{0,8}/g, '').replace(/\d{10} \d{5} [nf]/g, '').replace(/startxref\s+\d+/g, '')]) });
  }
  let text = '', pics = [];
  if (/\.(txt|md)$/i.test(name)) {
    if (blob.size > 2e7) return null;
    text = await blob.text();
  } else {
    const parts = await readZip(blob), num = p => +(p.match(/(\d+)\.xml$/) || [0, 0])[1];
    const want = /^(word\/(document|header\d*|footer\d*|footnotes|endnotes|comments)\.xml|ppt\/(slides|notesSlides)\/[^/]+\.xml|xl\/sharedStrings\.xml|xl\/worksheets\/[^/]+\.xml|content\.xml)$/;
    const xml = parts.filter(p => want.test(p.path)).sort((a, b) => { const x = a.path.replace(/\d+\.xml$/, ''), y = b.path.replace(/\d+\.xml$/, ''); return x < y ? -1 : x > y ? 1 : num(a.path) - num(b.path); });
    if (!xml.length || xml.reduce((s, p) => s + p.size, 0) > 1e8) return null;
    for (const p of xml) {
      let s = await (await toBlob(p.src)).text();
      if (p.path.startsWith('xl/worksheets/')) s = [...s.matchAll(/<c r="([A-Z]+\d+)"([^>]*[^/])?>(.*?)<\/c>/gs)].map(m => m[1] + '=' + (/t="s"/.test(m[2] || '') ? 's' : '') + m[3].replace(/<[^>]+>/g, '|')).join(';');
      else if (p.path === 'xl/sharedStrings.xml') s = s.replace(/<\/si>/g, '|').replace(/<[^>]+>/g, '');
      else if (p.path === 'content.xml') s = s.slice(Math.max(0, s.indexOf('<office:body'))).replace(/ office:value="([^"]*)"/g, '>$1<x ').replace(/<[^>]+>/g, '');
      else s = [...s.matchAll(/<(?:w|a):t(?: [^>]*)?>([^<]*)</g)].map(m => m[1]).join('');
      text += s;
    }
    pics = parts.filter(p => /(^|\/)(media|Pictures|embeddings|charts)\//.test(p.path) && !p.path.endsWith('.rels') && p.size).map(p => p.stamp + ':' + p.size).sort();
    text = text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(x?)([0-9a-f]+);/gi, (_, x, n) => { const c = parseInt(n, x ? 16 : 10); return c < 0x110000 ? String.fromCodePoint(c) : ''; }).replace(/&amp;/g, '&');
  }
  text = text.normalize('NFC').replace(/[\s\u00a0\u200b\ufeff]+/g, '');
  if (text.length < 40) return null;
  return hashSrc({ file: new Blob([/\.(pptx|ppsx|odp)$/i.test(name) ? 'slides\n' : /\.(xlsx|xlsm|ods)$/i.test(name) ? 'sheet\n' : 'text\n', text, '\n', pics.join(',')]) });
}
// When a document was last changed, as written inside it, in ms. 0 if it doesn't say.
async function innerDate(src, name) {
  const blob = await toBlob(src), iso = s => { const t = s ? Date.parse(s) : 0; return t > 0 ? t : 0; };
  if (/\.pdf$/i.test(name)) {
    if (blob.size > 2e8) return 0;
    const s = new TextDecoder('latin1').decode(await blob.arrayBuffer()), all = [];
    for (const m of s.matchAll(/\/ModDate\s*\(D:(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?(?:([+-])(\d\d)'?(\d\d)?|Z)?/g)) {
      const off = m[7] ? (m[7] + '1') * (m[8] * 60 + +(m[9] || 0)) : 0;
      all.push(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) - off * 60000);
    }
    for (const m of s.matchAll(/xmp:ModifyDate(?:>|=")([^<"]{10,35})/g)) all.push(iso(m[1]));
    return Math.max(0, ...all.filter(Boolean));
  }
  if (!/\.(docx|docm|pptx|ppsx|xlsx|xlsm|odt|ods|odp)$/i.test(name)) return 0;
  const p = (await readZip(blob)).find(p => p.path === 'docProps/core.xml' || p.path === 'meta.xml');
  if (!p || p.size > 1e6) return 0;
  const m = (await (await toBlob(p.src)).text()).match(/<(?:dcterms:modified|dc:date)[^>]*>([^<]+)</);
  return iso(m && m[1]);
}
const runJob = async (op, src, max) => op === 'ping' ? 1 : op === 'when' ? toBlob(src).then(b => VID.test(max) ? filmedAt(b) : takenAt(b)) : op === 'hash' ? hashSrc(src) : op === 'fp' ? fingerprint(src) : op === 'text' ? textKey(src, max) : op === 'date' ? innerDate(src, max) : op === 'frame' ? printOf(src) : thumb(src, max);
if (typeof document === 'undefined') self.onmessage = async ({ data: { id, op, src, max } }) => {
  try { self.postMessage({ id, ok: await runJob(op, src, max) }); }
  catch (e) { self.postMessage({ id, err: String(e && e.message || e) }); }
};
