// Database worker: SQLite WASM with the OPFS SAH-pool VFS. Holds the search index.
import sqlite3InitModule from './lib/sqlite/index.mjs';
import { SYN, STOP } from './synonyms.js';
import { BertTokenizer } from './bert-tokenizer.js';
import * as ort from './lib/ort/ort.wasm.min.mjs';

let sqlite3, pool, db;
const DBNAME = '/library_index.db';

async function ready() {
  if (pool || db) return;
  sqlite3 = await sqlite3InitModule({ print: () => {}, printErr: () => {} });
  // a previous copy of the app (e.g. just reloaded from a link) may still hold the files for a moment: retry briefly
  for (let i = 0; ; i++) {
    try { pool = await sqlite3.installOpfsSAHPoolVfs({ name: 'regs-lib', initialCapacity: 4 }); break; }
    catch (e) { if (i >= 12) throw e; await new Promise(r => setTimeout(r, 500)); }
  }
}

function openDb() {
  if (db) return true;
  if (!pool) return false;
  if (!pool.getFileNames().includes(DBNAME)) return false;
  db = new pool.OpfsSAHPoolDb(DBNAME);
  db.exec('PRAGMA query_only=1; PRAGMA cache_size=-16000;');
  return true;
}

function rows(sql, bind) {
  return db.selectObjects(sql, bind);
}

async function importFromOpfsFile(name) {
  // The import worker writes the raw index to OPFS; stream it into the SAH pool.
  if (db) { db.close(); db = null; }
  const root = await navigator.storage.getDirectory();
  const fh = await root.getFileHandle(name);
  const file = await fh.getFile();
  const reader = file.stream().getReader();
  const total = file.size; let done = 0, last = 0;
  const n = await pool.importDb(DBNAME, async () => {
    const r = await reader.read();
    if (r.done) return undefined;
    done += r.value.byteLength;
    if (done - last > 4e6) { last = done; postMessage({ type: 'progress', what: 'index', done, total }); }
    return r.value;
  });
  await root.removeEntry(name);
  openDb();
  return n;
}

function termExpr(t) {
  // One bare word -> FTS5 expression. Handles 1200 vs "1 200" and 150mm vs "150 mm".
  const pre = t.endsWith('*');
  t = t.replace(/\*$/, '').replace(/"/g, '');
  if (!t) return '';
  const thou = n => /^\d{4,}$/.test(n) ? [n, n.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')] : [n];
  const m = t.match(/^(\d+(?:[.,]\d+)?)(mm|m|kg|kn|n|mm2|m2|%)$/i);
  if (m) { const alts = new Set(); for (const n of thou(m[1])) { alts.add(`"${n}${m[2]}"`); alts.add(`"${n} ${m[2]}"`); } return `(${[...alts].join(' OR ')})`; }
  if (/^\d{4,}$/.test(t)) return `(${thou(t).map(x => `"${x}"`).join(' OR ')})`;
  return pre ? `"${t}"*` : `"${t}"`;
}

function buildMatch(q) {
  q = q.trim();
  if (!q) return '';
  const raw = q.replace(/[()]/g, ' $& ').match(/"[^"]*"\*?|\S+/g) || [];
  // Resolve NEAR: "a NEAR/5 b" (infix) or "NEAR/5 a b" (prefix)
  const toks = [];
  for (let i = 0; i < raw.length; i++) {
    const nm = raw[i].match(/^NEAR\/(\d+)$/i);
    if (nm) {
      const n = nm[1];
      const alts = x => { if (x.startsWith('"')) return [x.replace(/\*$/, '')]; x = x.replace(/[*"]/g, ''); return /^\d{4,}$/.test(x) ? [`"${x}"`, `"${x.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')}"`] : [`"${x}"`]; };
      const near = (a, b) => { const r = []; for (const x of alts(a)) for (const y of alts(b)) r.push(`NEAR(${x} ${y}, ${n})`); return r.length > 1 ? `(${r.join(' OR ')})` : r[0]; };
      if (toks.length && toks[toks.length - 1].w && i + 1 < raw.length) {
        const prev = toks.pop().w; toks.push({ op: near(prev, raw[++i]) });
      } else if (i + 2 < raw.length) { toks.push({ op: near(raw[i + 1], raw[i + 2]) }); i += 2; }
      continue;
    }
    const u = raw[i].toUpperCase();
    if (u === 'OR' || u === 'NOT' || u === 'AND') toks.push({ k: u });
    else if (raw[i] === '(' || raw[i] === ')') toks.push({ k: raw[i] });
    else toks.push({ w: raw[i] });
  }
  const out = []; let prevOperand = false;
  for (const t of toks) {
    const startsOperand = t.w || t.op || t.k === '(';
    if (startsOperand && prevOperand) out.push('AND');
    if (t.w) out.push(t.w.startsWith('"') ? t.w : termExpr(t.w));
    else if (t.op) out.push(t.op);
    else out.push(t.k);
    prevOperand = !!(t.w || t.op || t.k === ')');
  }
  return out.filter(Boolean).join(' ').replace(/^(AND|OR|NOT)\s+|\s+(AND|OR|NOT)$/g, '');
}

// ---------- plain-English queries ----------
export const CFG = { rr: false, rrN: 30, rrW: 0.7, rrLen: 224, rrfK: 60, kwW: 1, semW: 1, semGap: 0.08, semK: 400, need: 0.6, longN: 7, longNeed: 0.4, looseK: 300, docAgg: 0.3, titleBoost: 1, winW: 4 };
const WEAK = new Set(['height', 'level', 'required', 'requirement', 'definition', 'define', 'meaning', 'standard', 'standards', 'design', 'much', 'many', 'need', 'needs', 'should', 'deep', 'depth', 'how', 'minimum', 'min', 'maximum', 'max', 'size', 'sizes', 'amount', 'number', 'type', 'types', 'length', 'width', 'high', 'low', 'large', 'small', 'thick', 'thickness', 'deep', 'beneath', 'under', 'below', 'above', 'over']);
const PH = new Map(); let MAXW = 1;
for (const g of SYN) for (const t of g) { const k = t.toLowerCase(); if (!PH.has(k)) PH.set(k, g); MAXW = Math.max(MAXW, k.split(' ').length); }
const isAdvanced = q => /["()]|\b(OR|NOT|AND)\b|NEAR\/\d+|\*/.test(q);
const quote = t => /^\d{4,}$|^\d+(?:[.,]\d+)?(mm|m|kg|kn|n|mm2|m2|%)$/i.test(t) ? termExpr(t) : `"${t.replace(/"/g, '')}"`;
function unitAlts(n, u) {
  // 1.2 m <-> 1200 mm
  const out = [];
  const v = parseFloat(n.replace(',', '.'));
  if (u === 'm' && v < 50) { const mm = Math.round(v * 1000); out.push(`${mm}mm`); if (mm >= 1000) out.push(String(mm)); }
  if (u === 'mm' && v >= 100 && v % 100 === 0) out.push(`${+(v / 1000).toFixed(2)}m`);
  return out;
}
function smartMatch(q) {
  let s = q.toLowerCase().replace(/([a-z])\.([a-z])/g, '$1 $2').replace(/[?!,;:\/•·()\[\]–—«»“”"]/g, ' ').replace(/(\d)\s+(mm|m)\b/g, '$1$2').replace(/(\d) (\d{3})\b/g, '$1$2');
  const w = s.split(/\s+/).filter(Boolean);
  const units = [];
  for (let i = 0; i < w.length;) {
    let hit = null;
    for (let n = Math.min(MAXW, w.length - i); n >= 1; n--) {
      const ph = w.slice(i, i + n).join(' ');
      const sg = ph.replace(/(\w{3,})s\b/g, '$1');
      if (PH.has(ph) || PH.has(sg)) { hit = { label: ph, alts: PH.get(ph) || PH.get(sg) }; i += n; break; }
    }
    if (hit) { units.push(hit); continue; }
    const t = w[i++].replace(/^[^a-z0-9]+|[^a-z0-9.%-]+$/g, '');
    if (!t || STOP.has(t) || (t.length < 2 && !/\d/.test(t))) continue;
    const m = t.match(/^(\d+(?:[.,]\d+)?)(mm|m)$/);
    const alts = [t]; if (m) alts.push(...unitAlts(m[1], m[2]));
    units.push({ label: t, alts });
  }
  if (!units.length) return { all: '', any: '', interp: [] };
  const expr = u => { const parts = [...new Set(u.alts.map(quote))]; return parts.length > 1 ? `(${parts.join(' OR ')})` : parts[0]; };
  const ex = units.map(expr);
  const strongEx = units.map((u, i) => WEAK.has(u.label) ? null : ex[i]).filter(Boolean);
  return { all: ex.join(' AND '), any: ex.join(' OR '), strong: strongEx.length ? strongEx.join(' AND ') : null, interp: units.map(u => u.alts.length > 1 ? `${u.label} (${u.alts.filter(a => a !== u.label).slice(0, 4).join(', ')}${u.alts.length > 5 ? '…' : ''})` : u.label), n: units.length, units, hl: [...new Set(units.flatMap(u => u.alts))] };
}

function filters(f) {
  const w = []; const b = [];
  if (f.folders && f.folders.length) { w.push(`d.folder IN (${f.folders.map(() => '?').join(',')})`); b.push(...f.folders); }
  if (f.noSecondary) w.push('d.secondary=0');
  if (f.noSuperseded) w.push('d.superseded=0');
  if (f.docId) { w.push('d.id=?'); b.push(f.docId); }
  return { w: w.length ? ' AND ' + w.join(' AND ') : '', b };
}


// ---------- meaning search (vectors) ----------
let SEM = null, semTried = false, tok = null, sess = null, sessP = null, fused = null;
const QPREFIX = 'Represent this sentence for searching relevant passages: ';
function loadVectors() {
  if (semTried) return SEM; semTried = true;
  try {
    const m = rows("select v from meta where k='vectors'")[0]; if (!m) return null;
    const info = JSON.parse(m.v); const D = info.dim, N = info.n;
    const q = new Int8Array(N * D), scale = new Float32Array(N); let off = 0;
    for (const r of rows('select n, q, scale from vec order by block')) {
      q.set(new Int8Array(r.q.buffer, r.q.byteOffset, r.n * D), off * D);
      scale.set(new Float32Array(r.scale.slice().buffer), off); off += r.n;
    }
    const cp = new Int32Array(N), cs = new Int32Array(N), ce = new Int32Array(N); let i = 0;
    db.exec({ sql: 'select page_id, s, e from chunks order by id', rowMode: 'array', callback: r => { cp[i] = r[0]; cs[i] = r[1]; ce[i] = r[2]; i++; } });
    const meta = new Map();
    db.exec({ sql: 'select p.id, d.id, d.folder, d.secondary, d.superseded from pages p join docs d on d.id=p.doc_id', rowMode: 'array', callback: r => meta.set(r[0], r) });
    SEM = { D, N, q, scale, cp, cs, ce, meta };
  } catch (e) { SEM = null; }
  return SEM;
}
let ADAPT = null;
async function model() {
  if (sess) return sess;
  if (!sessP) sessP = (async () => {
    if (!globalThis.__loadFile) ort.env.wasm.wasmPaths = new URL('./lib/ort/', import.meta.url).href;
    ort.env.wasm.numThreads = 1;
    const load = async u => globalThis.__loadFile ? globalThis.__loadFile(u) : new Uint8Array(await (await fetch(u)).arrayBuffer());
    tok = new BertTokenizer(new TextDecoder().decode(await load(new URL('./model/vocab.txt', import.meta.url))));
    // The model is stored in two parts so each file fits GitHub's 25 MB web-upload limit
    const parts = await Promise.all(['0', '1'].map(n => load(new URL('./model/model_quantized.onnx.part' + n, import.meta.url))));
    const buf = new Uint8Array(parts[0].length + parts[1].length); buf.set(parts[0]); buf.set(parts[1], parts[0].length);
    sess = await ort.InferenceSession.create(buf, { executionProviders: ['wasm'] });
    // Optional learned query adapter (384x384, row-major): q' = q + A q. Skipped if the file is absent.
    try { const a = await load(new URL('./model/adapter.bin', import.meta.url)); if (a && a.length === 384 * 384 * 4) ADAPT = new Float32Array(a.slice().buffer); } catch (e) { ADAPT = null; }
    return sess;
  })();
  return sessP;
}
async function embedQuery(q) {
  const s = await model();
  const ids = tok.encode(QPREFIX + q, 128); const L = ids.length;
  const feeds = {
    input_ids: new ort.Tensor('int64', BigInt64Array.from(ids.map(BigInt)), [1, L]),
    attention_mask: new ort.Tensor('int64', new BigInt64Array(L).fill(1n), [1, L]),
  };
  if (s.inputNames.includes('token_type_ids')) feeds.token_type_ids = new ort.Tensor('int64', new BigInt64Array(L), [1, L]);
  const out = await s.run(feeds);
  const h = out[s.outputNames[0]].data; const v = new Float32Array(384);
  let n = 0; for (let k = 0; k < 384; k++) { v[k] = h[k]; n += h[k] * h[k]; }
  n = Math.sqrt(n); for (let k = 0; k < 384; k++) v[k] /= n;
  if (ADAPT && CFG.adapter !== false) {
    const u = new Float32Array(384); let m = 0;
    for (let r = 0; r < 384; r++) { let d = v[r]; const o = r * 384; for (let k = 0; k < 384; k++) d += ADAPT[o + k] * v[k]; u[r] = d; m += d * d; }
    m = Math.sqrt(m); for (let k = 0; k < 384; k++) u[k] /= m; return u;
  }
  return v;
}
function semTop(v, f, K = 400) {
  const S = SEM, D = S.D, q = S.q; const best = new Map();
  const folders = f.folders && f.folders.length ? new Set(f.folders) : null;
  let thr = -1, buf = [];
  for (let i = 0; i < S.N; i++) {
    let d = 0; const o = i * D;
    for (let k = 0; k < D; k++) d += q[o + k] * v[k];
    d *= S.scale[i];
    if (d <= thr) continue;
    const m = S.meta.get(S.cp[i]); if (!m) continue;
    if (folders && !folders.has(m[2])) continue;
    if (f.noSecondary && m[3]) continue;
    if (f.noSuperseded && m[4]) continue;
    if (f.docId && m[1] !== f.docId) continue;
    buf.push([d, i]);
    if (buf.length > K * 2) { buf.sort((a, b) => b[0] - a[0]); buf.length = K; thr = buf[K - 1][0]; }
  }
  buf.sort((a, b) => b[0] - a[0]);
  for (const [d, i] of buf) { const p = S.cp[i]; if (!best.has(p)) best.set(p, { score: d, chunk: i }); }
  return [...best.entries()].map(([pid, o]) => ({ pid, ...o }));
}
function excerpt(pid, chunk, hl) {
  const t = rows('select text from pages where id=?', [pid])[0]?.text || '';
  let s = t.slice(SEM.cs[chunk], SEM.ce[chunk]).replace(/\s+/g, ' ').trim();
  if (s.length > 320) s = s.slice(0, 320).replace(/\s\S*$/, '') + ' …';
  if (hl && hl.length) {
    const re = new RegExp('\\b(' + hl.filter(x => x.length > 2).map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')', 'gi');
    if (re.source !== '\\b()') s = s.replace(re, '\u0001$1\u0002');
  }
  return '… ' + s;
}


// Pick the ~40-word passage on a page that covers the most key ideas, preferring ones with figures
function bestWindow(pid, units, N = 40, raw = false) {
  const t = rows('select text from pages where id=?', [pid])[0]?.text; if (!t) return null;
  const W = t.replace(/\s+/g, ' ').trim().split(' '); if (!W.length) return null;
  const low = W.map(w => w.toLowerCase());
  const strong = units.filter(u => !WEAK.has(u.label));
  const pats = strong.map(u => u.alts.map(a => a.toLowerCase().split(' ')));
  const hitAt = (i, ph) => ph.every((p, k) => low[i + k] && low[i + k].replace(/[^a-z0-9.-]/g, '').startsWith(p.replace(/[^a-z0-9.-]/g, '')));
  const marks = new Array(W.length).fill(-1);
  for (let i = 0; i < W.length; i++) for (let u = 0; u < pats.length; u++) for (const ph of pats[u]) if (hitAt(i, ph)) { for (let k = 0; k < ph.length; k++) marks[i + k] = u; }
  let best = -1, bi = 0;
  for (let i = 0; i < Math.max(1, W.length - N + 1); i += 3) {
    const seen = new Set(); let fig = 0, weak = 0;
    for (let k = i; k < Math.min(W.length, i + N); k++) { if (marks[k] >= 0) seen.add(marks[k]); if (/\d/.test(W[k])) fig++; if (units.some(u => WEAK.has(u.label) && u.alts.some(a => low[k].startsWith(a)))) weak++; }
    const sc = seen.size * 100 + Math.min(fig, 8) * 3 + Math.min(weak, 3) * 5;
    if (sc > best) { best = sc; bi = i; }
  }
  if (raw === 'score') return best;
  if (best < 100) return raw ? W.slice(0, N).join(' ') : null;
  if (raw) return W.slice(bi, bi + N).join(' ');
  const out = W.slice(bi, bi + N).map((w, k) => marks[bi + k] >= 0 ? '\u0001' + w + '\u0002' : w).join(' ').replace(/\u0002 \u0001/g, ' ');
  return (bi > 0 ? '… ' : '') + out + (bi + N < W.length ? ' …' : '');
}


// ---------- reranker (cross-encoder: reads question and passage together) ----------
let rrSess = null, rrP = null;
async function rerankModel() {
  if (rrSess) return rrSess;
  if (!rrP) rrP = (async () => {
    await model(); // shares the tokenizer and runtime set-up
    const load = async u => globalThis.__loadFile ? globalThis.__loadFile(u) : new Uint8Array(await (await fetch(u)).arrayBuffer());
    rrSess = await ort.InferenceSession.create(await load(new URL('./model/reranker_quantized.onnx', import.meta.url)), { executionProviders: ['wasm'] });
    return rrSess;
  })();
  return rrP;
}
async function rerank(q, passages) {
  const s = await rerankModel();
  const enc = passages.map(p => tok.encodePair(q, p, CFG.rrLen));
  const out = new Float32Array(passages.length);
  const B = 8;
  for (let i = 0; i < enc.length; i += B) {
    const part = enc.slice(i, i + B); const L = Math.max(...part.map(e => e.ids.length));
    const ids = new BigInt64Array(part.length * L), am = new BigInt64Array(part.length * L), tt = new BigInt64Array(part.length * L);
    part.forEach((e, r) => e.ids.forEach((v, c) => { ids[r * L + c] = BigInt(v); am[r * L + c] = 1n; tt[r * L + c] = BigInt(e.tt[c]); }));
    const feeds = { input_ids: new ort.Tensor('int64', ids, [part.length, L]), attention_mask: new ort.Tensor('int64', am, [part.length, L]) };
    if (s.inputNames.includes('token_type_ids')) feeds.token_type_ids = new ort.Tensor('int64', tt, [part.length, L]);
    const r = await s.run(feeds); const d = r[s.outputNames[0]].data;
    for (let k = 0; k < part.length; k++) out[i + k] = d[k];
  }
  return out;
}
function passageFor(pid, chunk, units) {
  const t = rows('select text from pages where id=?', [pid])[0]?.text || '';
  if (chunk != null && SEM) return t.slice(SEM.cs[chunk], SEM.ce[chunk]);
  const w = bestWindow(pid, units || [], 120, true);
  return w || t.replace(/\s+/g, ' ').slice(0, 900);
}

const handlers = {
  async status() {
    await ready();
    const ok = openDb();
    if (!ok) return { hasIndex: false };
    const meta = Object.fromEntries(rows('select k,v from meta').map(r => [r.k, r.v]));
    const folders = rows('select folder, count(*) n from docs group by folder order by folder');
    return { hasIndex: true, meta, folders, meaning: !!loadVectors() };
  },
  async importIndex({ name }) {
    await ready();
    const n = await importFromOpfsFile(name);
    return { bytes: n };
  },
  async docs() {
    await ready(); if (!openDb()) return [];
    return rows('select id,path,folder,title,ext,npages,secondary,superseded,ncites from docs order by folder,title');
  },
  async search({ q, f }) {
    await ready(); if (!openDb()) return { error: 'No index imported yet.' };
    f = f || {};
    let match, interp = null, loose = false, sm = null;
    if (f.exact || isAdvanced(q)) match = buildMatch(q);
    else { sm = smartMatch(q); match = sm.all; interp = sm.interp; }
    if (!match) return { tiers: [] };
    const { w, b } = filters(f);
    if (sm && sm.n > 1) {
      const c = rows(`select count(*) n from pages_fts join pages p on p.id=pages_fts.rowid join docs d on d.id=p.doc_id where pages_fts match ?${w}`, [match, ...b])[0].n;
      if (c < 5) { match = sm.any; loose = true; }
    }
    // 1. key-word pages, best first
    const strong = sm ? sm.units.filter(u => !WEAK.has(u.label)) : [];
    const longQ = sm && strong.length > CFG.longN;
    if (longQ) { match = sm.any; loose = true; }
    const frac = longQ ? CFG.longNeed : CFG.need;
    const need = Math.max(strong.length > 1 ? 2 : 1, Math.ceil(strong.length * frac));
    const textOf = pid => (rows('select text from pages where id=?', [pid])[0]?.text || '').toLowerCase().replace(/(\d)[ ,](\d{3})\b/g, '$1$2').replace(/(\d) (mm|m)\b/g, '$1$2');
    // singular and plural forms of each key word, so 'joists' finds 'joist' and 'leaf' finds 'leaves' (the key-word index already stems)
    const forms = a => { a = a.toLowerCase(); const f = [a];
      if (/[a-z]{3}ies$/.test(a)) f.push(a.slice(0, -3) + 'y'); else if (/[a-z]{3}(ches|shes|sses|xes)$/.test(a)) f.push(a.slice(0, -2)); else if (/[a-z]{3}[^s]s$/.test(a)) f.push(a.slice(0, -1));
      if (/[a-z]{2}(f|fe)$/.test(a)) f.push(a.replace(/fe?$/, 'ves'));
      return f; };
    const strongForms = strong.map(u => u.alts.flatMap(forms));
    const covers = pid => { const t = textOf(pid); return strongForms.filter(fs => fs.some(a => t.includes(a))).length; };
    let kw;
    try {
      kw = rows(`select p.id pid from pages_fts join pages p on p.id=pages_fts.rowid join docs d on d.id=p.doc_id where pages_fts match ?${w}
        order by bm25(pages_fts) limit ${loose ? CFG.looseK : 5000}`, [match, ...b]).map(r => r.pid);
    } catch (e) { return { error: 'Search syntax not understood: ' + e.message.replace(/^.*?:\s*/, ''), tiers: [] }; }
    if (sm && sm.n >= 3) {
      if (loose) kw = kw.filter(pid => covers(pid) >= need);
      else {
        const seen = new Set(kw);
        const extra = rows(`select p.id pid from pages_fts join pages p on p.id=pages_fts.rowid join docs d on d.id=p.doc_id where pages_fts match ?${w} order by bm25(pages_fts) limit ${CFG.looseK}`, [sm.any, ...b]).map(r => r.pid).filter(pid => !seen.has(pid) && covers(pid) >= need);
        kw = kw.concat(extra);
      }
    }
    // 2. meaning pages (plain questions only), fused with key-word ranks
    const score = new Map(), chunkOf = new Map(); let meaning = false;
    kw.forEach((pid, r) => score.set(pid, CFG.kwW / (CFG.rrfK + r)));
    const kwSet = new Set(kw);
    if (sm && !CFG.noSem && loadVectors()) {
      let v = null;
      try { v = await embedQuery(q); } catch (e) { console.error('meaning search unavailable:', e && (e.stack || e.message || e)); }
      if (v) {
        meaning = true;
        const sem = semTop(v, f, CFG.semK);
        const top = sem.length ? sem[0].score : 0;
        const good = sem.filter(o => o.score >= top - CFG.semGap && (kwSet.has(o.pid) || covers(o.pid) >= need));
        good.forEach((o, r) => { score.set(o.pid, (score.get(o.pid) || 0) + CFG.semW / (CFG.rrfK + r)); chunkOf.set(o.pid, o.chunk); });
      }
    }
    let order = [...score.entries()].sort((x, y) => y[1] - x[1]).map(([pid, sc]) => ({ pid, sc, meaningOnly: !kwSet.has(pid), chunk: chunkOf.get(pid) }));
    // 2b. rerank the best pages by reading question and passage together
    let reranked = false;
    if (sm && CFG.rr && order.length > 1) {
      try {
        const head = order.slice(0, CFG.rrN);
        const logits = await rerank(q, head.map(o => passageFor(o.pid, o.chunk, sm.units)));
        const mx = order[0].sc || 1;
        head.forEach((o, i) => { o.sc = CFG.rrW / (1 + Math.exp(-logits[i])) + (1 - CFG.rrW) * (o.sc / mx); });
        for (let i = head.length; i < order.length; i++) order[i].sc = (1 - CFG.rrW) * (order[i].sc / mx);
        order.sort((x, y) => y.sc - x.sc); reranked = true;
      } catch (e) { console.error('reranker unavailable:', e && (e.message || e)); }
    }
    // 3. group pages by document, then documents into tiers: ICW, Approved Documents, standards and guides, warranty manuals, superseded
    const docs = new Map();
    const meta = id => rows('select p.doc_id, p.page from pages p where p.id=?', [id])[0];
    for (let r = 0; r < order.length; r++) {
      const o = order[r]; const m = meta(o.pid); if (!m) continue;
      let d = docs.get(m.doc_id);
      if (!d) { d = { doc_id: m.doc_id, rank: r, pages: [], sc: 0, best: o.sc || 0 }; docs.set(m.doc_id, d); }
      d.pages.push({ pid: o.pid, page: m.page, meaningOnly: !!o.meaningOnly, chunk: o.chunk });
      if (d.pages.length <= 3) d.sc += (o.sc || 0) * (d.pages.length === 1 ? 1 : CFG.docAgg);
    }
    const T = [
      { key: 'icw', name: 'ICW Technical Manual', docs: [] },
      { key: 'ad', name: 'Approved Documents', docs: [] },
      { key: 'std', name: 'Standards and guidance', docs: [] },
      { key: 'prd', name: 'Product data (manufacturers)', docs: [] },
      { key: 'sec', name: 'Warranty manuals (secondary)', docs: [] },
      { key: 'sup', name: 'Superseded or not used', docs: [] },
    ];
    for (const d of docs.values()) {
      const tl = rows('select title from docs where id=?', [d.doc_id])[0].title.toLowerCase();
      const th = strong.filter(u => u.alts.some(a => a.length > 2 && tl.includes(a.toLowerCase()))).length;
      d.sc *= 1 + CFG.titleBoost * (strong.length ? th / strong.length : 0);
    }
    for (const d of [...docs.values()].sort((x, y) => y.sc - x.sc || x.rank - y.rank)) {
      const info = rows('select id, title, folder, path, ext, npages, secondary, superseded, ncites from docs where id=?', [d.doc_id])[0];
      Object.assign(d, info);
      const t = info.superseded ? 5 : info.secondary ? 4 : info.folder.startsWith('01') ? 0 : info.folder.startsWith('02') ? 1 : info.folder.startsWith('10') ? 3 : 2;
      T[t].docs.push(d);
    }
    // The library holds three copies of the ICW manual (original + two scans): show the original only
    if (T[0].docs.length > 1 && T[0].docs.some(d => !/scan/i.test(d.title))) T[0].docs = T[0].docs.filter(d => !/scan/i.test(d.title));
    // within each document, prefer pages where the key words sit close together near figures (the answer), keeping the fused order as a tie-break
    if (sm && CFG.winW) for (const t of T) for (const d of t.docs) if (d.pages.length > 1) {
      const head = d.pages.slice(0, 12).map((p, i) => ({ p, k: -i + CFG.winW * (p.meaningOnly ? 0 : (bestWindow(p.pid, sm.units, 40, 'score') || 0) / 100) }));
      head.sort((x, y) => y.k - x.k); d.pages = head.map(h => h.p).concat(d.pages.slice(12));
    }
    // snippets for each document's best page
    for (const t of T) for (const d of t.docs) {
      const best = d.pages[0]; let snip = null;
      if (!best.meaningOnly && sm) snip = bestWindow(best.pid, sm.units);
      if (!best.meaningOnly && !snip) for (const mm of [match, sm && sm.any].filter(Boolean)) { try { snip = rows(`select snippet(pages_fts,0,char(1),char(2),' … ',22) s from pages_fts where pages_fts match ? and rowid=?`, [mm, best.pid])[0]?.s; } catch {} if (snip) break; }
      d.snip = snip || (best.chunk != null && SEM ? excerpt(best.pid, best.chunk, sm && sm.hl) : '');
      d.meaningOnly = best.meaningOnly;
      d.npagesHit = d.pages.length;
      d.pages = d.pages.slice(0, 12).map(p => ({ page: p.page, m: p.meaningOnly }));
    }
    const tiers = T.filter(t => t.docs.length);
    return { tiers, interp, loose, meaning, hl: sm ? sm.hl : null, totalDocs: tiers.reduce((a, t) => a + t.docs.length, 0), totalPages: tiers.reduce((a, t) => a + t.docs.reduce((x, d) => x + d.npagesHit, 0), 0) };
  },
  async page({ docId, page }) {
    await ready(); if (!openDb()) return null;
    const d = rows('select * from docs where id=?', [docId])[0];
    const p = rows('select page,text from pages where doc_id=? and page=?', [docId, page])[0];
    return { doc: d, text: p ? p.text : '' };
  },
  async doc({ docId }) {
    await ready(); if (!openDb()) return null;
    return rows('select * from docs where id=?', [docId])[0];
  },
};

// Test hooks (used by the scoring harness in Node; unused in the app)
export function __setDb(d) { db = d; }
export { handlers, smartMatch };

globalThis.onmessage = async (e) => {
  const { id, cmd, args } = e.data;
  try {
    const result = await handlers[cmd](args || {});
    postMessage({ id, result });
  } catch (err) {
    postMessage({ id, error: String(err && err.message || err) });
  }
};
