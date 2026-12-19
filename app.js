import * as pdfjsLib from './lib/pdfjs/pdf.min.mjs';
pdfjsLib.GlobalWorkerOptions.workerSrc = './lib/pdfjs/pdf.worker.min.mjs';

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- workers ----------
function makeRpc(worker, onEvent) {
  let n = 0; const wait = new Map();
  worker.onmessage = e => {
    const m = e.data;
    if (m.id && wait.has(m.id)) { const [ok, ko] = wait.get(m.id); wait.delete(m.id); m.error ? ko(new Error(m.error)) : ok(m.result); }
    else if (onEvent) onEvent(m);
  };
  return (cmd, args) => new Promise((ok, ko) => { const id = ++n; wait.set(id, [ok, ko]); worker.postMessage({ id, cmd, args }); });
}
let progressCb = null;
const dbw = makeRpc(new Worker('db-worker.js', { type: 'module' }), m => progressCb && progressCb(m));
const imw = makeRpc(new Worker('import-worker.js'), m => progressCb && progressCb(m));

// ---------- state ----------
const FOLDERS = [
  ['01 ICW', 'ICW'], ['02 Approved Documents', 'Approved Docs'], ['03 Standards', 'Standards'], ['04 BRE', 'BRE'],
  ['05 Other guidance', 'Other guidance'], ['06 Not from CIS - private reference only', 'Private ref (06)'], ['07 Superseded or not used', 'Superseded (07)'], ['10 Product data', 'Products (10)'],
];
const st = { exact: false, loose: false, hl: null, folders: new Set(), noSecondary: false, noSuperseded: false, q: '', offset: 0, docId: null, docTitle: '', hasIndex: false };
try { Object.assign(st, JSON.parse(localStorage.getItem('rl-filters') || '{}'), { q: '', offset: 0, docId: null }); st.folders = new Set(st.folders || []); } catch { st.folders = new Set(); }
const saveFilters = () => { try { localStorage.setItem('rl-filters', JSON.stringify({ folders: [...st.folders], noSecondary: st.noSecondary, noSuperseded: st.noSuperseded, exact: st.exact })); } catch {} };
const short = f => (FOLDERS.find(x => x[0] === f) || [f, f])[1];

function renderChips() {
  const c = $('#chips'); c.innerHTML = '';
  const add = (label, on, fn) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'chip' + (on ? ' on' : ''); b.textContent = label; b.onclick = fn; c.appendChild(b); };
  if (st.docId) add('✕ only: ' + st.docTitle.slice(0, 40), true, () => { st.docId = null; renderChips(); run(); });
  add('All folders', st.folders.size === 0, () => { st.folders.clear(); saveFilters(); renderChips(); run(); });
  for (const [f, l] of FOLDERS) add(l, st.folders.has(f), () => { st.folders.has(f) ? st.folders.delete(f) : st.folders.add(f); saveFilters(); renderChips(); run(); });
  add('Hide NHBC/warranty', st.noSecondary, () => { st.noSecondary = !st.noSecondary; saveFilters(); renderChips(); run(); });
  add('Exact words only', st.exact, () => { st.exact = !st.exact; saveFilters(); renderChips(); run(); });
  add('Hide superseded', st.noSuperseded, () => { st.noSuperseded = !st.noSuperseded; saveFilters(); renderChips(); run(); });
}

const fil = () => ({ folders: [...st.folders], noSecondary: st.noSecondary, noSuperseded: st.noSuperseded, docId: st.docId, exact: st.exact, loose: st.loose });
const termsOf = q => { const t = q.replace(/NEAR\/\d+/g, ' ').replace(/\b(OR|AND|NOT)\b/g, ' ').replace(/[()"*]/g, ' ').split(/\s+/).filter(w => w.length > 1); const x = []; for (const w of t) { x.push(w); const m = w.match(/^(\d{4,})(.*)$/); if (m) x.push(m[1].replace(/\B(?=(\d{3})+(?!\d))/g, ' ')); } return x; };

function snippetHtml(s) { return esc(s).replace(/\u0001/g, '<mark>').replace(/\u0002/g, '</mark>'); }
function tags(d) {
  let t = '';
  if (d.secondary) t += '<span class="tag sec">secondary</span>';
  if (d.superseded) t += '<span class="tag sup">superseded / not used</span>';
  if (d.ncites) t += `<span class="tag cite">cited in audit ×${d.ncites}</span>`;
  return t;
}

let lastTiers = [];
const TIERCAP = 25;
function docCard(d, ti, di) {
  const chips = d.pages.map((p, k) => `<button type="button" class="pchip${p.m ? ' pm' : ''}" data-t="${ti}" data-d="${di}" data-p="${p.page}">p.${p.page}</button>`).join('');
  const more = d.npagesHit > d.pages.length ? `<span class="mute"> +${d.npagesHit - d.pages.length} more</span>` : '';
  return `<div class="hit" data-t="${ti}" data-d="${di}"><div class="t">${esc(d.title)}</div>
    <div class="m"><span>${esc(short(d.folder))}</span><span>${d.npagesHit} page${d.npagesHit === 1 ? '' : 's'}</span>${tags(d)}${d.meaningOnly ? '<span class="tag" style="color:var(--acc2)">matched by meaning</span>' : ''}</div>
    <div class="s">${snippetHtml(d.snip)}</div><div class="pchips">${chips}${more}</div></div>`;
}
function tierHtml(t, ti, all) {
  const show = all ? t.docs : t.docs.slice(0, TIERCAP);
  let h = `<h3 class="tier">${esc(t.name)} <span class="mute">· ${t.docs.length} document${t.docs.length === 1 ? '' : 's'}</span></h3>`;
  h += show.map((d, di) => docCard(d, ti, di)).join('');
  if (!all && t.docs.length > TIERCAP) h += `<button class="more" type="button" data-all="${ti}">Show all ${t.docs.length}</button>`;
  return `<section data-tier="${ti}">${h}</section>`;
}
async function run() {
  const q = $('#q').value.trim(); st.q = q;
  const out = $('#results');
  if (!st.hasIndex) { showSetup(true); return; }
  if (!q) { out.innerHTML = '<p class="mute">Ask in plain words, e.g. <i>how far apart should weep holes be</i>, or type key words. Results list every held source: ICW first, then Approved Documents, then standards and guidance, then warranty manuals and superseded documents. It understands common building terms (weep hole = weep vent = open perpend; DPC = damp-proof course; 1.2 m = 1200 mm). Tap <i>Exact words only</i> to turn that off. Advanced: "exact phrase", ventilat*, soakaway OR infiltration, weep NEAR/10 1200.</p>'; return; }
  out.innerHTML = '<p class="mute">Searching…</p>';
  const r = await dbw('search', { q, f: fil() });
  if (r.error) { out.innerHTML = `<p class="warn">${esc(r.error)}</p>`; return; }
  st.hl = r.hl; lastTiers = r.tiers;
  let html = '';
  if (r.interp && r.interp.length) html += `<div class="sum">Searched for: ${r.interp.map(esc).join(' · ')}</div>`;
  if (r.loose) html += '<div class="sum">Few pages had every word, so these are the best matches for most of them.</div>';
  if (!r.tiers.length) html += '<p class="mute">Nothing found. Try fewer words, a word ending with *, or check the folder filters.</p>';
  else {
    html += `<div class="sum">${r.totalDocs} document${r.totalDocs === 1 ? '' : 's'}, ${r.totalPages.toLocaleString()} page${r.totalPages === 1 ? '' : 's'}${r.meaning ? ' – by meaning and key words' : ''}. Jump to: ${r.tiers.map((t, i) => `<a href="#" data-jump="${i}">${esc(t.name.split(' (')[0])} (${t.docs.length})</a>`).join(' · ')}</div>`;
    html += r.tiers.map((t, ti) => tierHtml(t, ti, false)).join('');
  }
  html += '<button type="button" class="more" id="bMissed">Missed it? Note what you expected</button>';
  out.innerHTML = html;
}

// ---------- "Missed it" feedback ----------
const MKEY = 'rl-missed';
const missed = () => { try { return JSON.parse(localStorage.getItem(MKEY) || '[]'); } catch { return []; } };
function noteMissed() {
  const exp = prompt('What should this search have found? (document, clause or page – a few words is fine)');
  if (exp == null) return;
  const top = lastTiers.flatMap(t => t.docs.slice(0, 3).map(d => `${t.name.split(' ')[0]}: ${d.title} p.${d.pages[0].page}`)).slice(0, 12);
  const list = missed(); list.push({ when: new Date().toISOString(), q: st.q, expected: exp, exact: st.exact, top });
  try { localStorage.setItem(MKEY, JSON.stringify(list)); } catch {}
  alert(`Saved (${list.length} noted). Export them from ⚙︎ setup when you want them looked at.`);
}
async function exportMissed() {
  const list = missed(); if (!list.length) { alert('Nothing noted yet.'); return; }
  const f = new File([JSON.stringify(list, null, 1)], `regs-library-missed-${new Date().toISOString().slice(0, 10)}.json`, { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [f] })) { try { await navigator.share({ files: [f], title: 'Missed searches' }); return; } catch {} }
  const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; document.body.appendChild(a); a.click(); a.remove();
}

$('#results').addEventListener('click', e => {
  if (e.target.closest('#bMissed')) { noteMissed(); return; }
  const jump = e.target.closest('[data-jump]'); if (jump) { e.preventDefault(); document.querySelector(`[data-tier="${jump.dataset.jump}"]`)?.scrollIntoView({ behavior: 'smooth' }); return; }
  const all = e.target.closest('[data-all]'); if (all) { const ti = +all.dataset.all; document.querySelector(`[data-tier="${ti}"]`).outerHTML = tierHtml(lastTiers[ti], ti, true); return; }
  const chip = e.target.closest('.pchip'); if (chip) { const d = lastTiers[+chip.dataset.t].docs[+chip.dataset.d]; openViewer(d.id, +chip.dataset.p); return; }
  const hit = e.target.closest('.hit'); if (hit) { const d = lastTiers[+hit.dataset.t].docs[+hit.dataset.d]; openViewer(d.id, d.pages[0].page); return; }
  const doc = e.target.closest('[data-doc]'); if (doc) { openViewer(+doc.dataset.doc, 1); return; }
});
$('#form').addEventListener('submit', e => { e.preventDefault(); $('#q').blur(); showSetup(false); run(); });

// ---------- storage helpers ----------
async function libFile(path) {
  const rel = path.replace(/^Building Regs Library\//, '').split('/');
  let d = await (await navigator.storage.getDirectory()).getDirectoryHandle('lib');
  const name = rel.pop();
  for (const p of rel) d = await d.getDirectoryHandle(p);
  return (await d.getFileHandle(name)).getFile();
}

// ---------- viewer ----------
const V = { doc: null, page: 1, pdf: null, zoom: 1, mode: 'pdf', file: null, terms: [], renderTask: null };
async function openViewer(docId, page, info) {
  let doc = null;
  try { doc = await Promise.race([dbw('doc', { docId }), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), info ? 4000 : 60000))]); } catch (e) { if (!info) throw e; }
  if (!doc) doc = { id: docId, title: info.title, npages: info.n || 1, path: info.f, ext: (info.f.split('.').pop() || '').toLowerCase(), folder: info.f.split('/')[1] || '', ncites: 0, offline: true };
  V.doc = doc; V.page = page; V.terms = st.hl && st.hl.length ? st.hl.flatMap(t => termsOf(t)) : termsOf(st.q); V.pdf = null; V.file = null;
  $('#vtitle').textContent = doc.title;
  $('#vof').textContent = '/ ' + doc.npages;
  $('#viewer').classList.add('open');
  history.pushState({ viewer: true }, '');
  let note = '';
  if (doc.ext === 'pdf') {
    try { V.file = await libFile(doc.path); V.pdf = await pdfjsLib.getDocument({ data: new Uint8Array(await V.file.arrayBuffer()), isEvalSupported: false }).promise; }
    catch (e) { note = 'The PDF is not in the app yet – showing the page text. Import the library zips in setup to see the real pages.'; }
  } else note = 'Web page or text file – showing its text.';
  setMode(V.pdf ? V.mode : 'text', note);
  await showPage();
}
function setMode(m, note) {
  V.mode = m; $('#mPdf').classList.toggle('on', m === 'pdf'); $('#mText').classList.toggle('on', m === 'text');
  $('#vstage').classList.toggle('hidden', m !== 'pdf'); $('#vtext').classList.toggle('hidden', m !== 'text');
  V.note = note || '';
}
function hiText(t) {
  let h = esc(t);
  for (const w of V.terms) { const re = new RegExp('(' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi'); h = h.replace(re, '<mark>$1</mark>'); }
  return h;
}
async function showPage() {
  const d = V.doc; const n = d.npages || 1;
  V.page = Math.max(1, Math.min(n, V.page));
  $('#vpage').value = V.page;
  const info = [];
  if (V.note) info.push(`<div class="warn">${esc(V.note)}</div>`);
  info.push(`<div>${esc(short(d.folder))} ${tags(d)}</div><div class="mute">${esc(d.path.replace(/^Building Regs Library\//, ''))}</div>`);
  if (d.offline) info.push('<div class="mute">Opened from Ask the regs library.</div>');
  if (d.ncites) info.push(`<details><summary>Cited in ${d.ncites} audit row${d.ncites === 1 ? '' : 's'}</summary><div class="mute">${esc(d.cites)}</div></details>`);
  $('#vinfo').innerHTML = info.join('');
  if (V.mode === 'text' || !V.pdf) {
    let p = null;
    try { p = d.offline ? null : await dbw('page', { docId: d.id, page: V.page }); } catch (e) {}
    $('#vtext').innerHTML = p && p.text ? hiText(p.text) : '<span class="mute">No text on this page (it may be a drawing or a blank page).</span>';
    $('#vbody').scrollTop = 0;
    if (V.terms.length) $('#vtext mark')?.scrollIntoView({ block: 'center' });
    return;
  }
  const page = await V.pdf.getPage(Math.min(V.page, V.pdf.numPages));
  const body = $('#vbody'); const cssW = Math.min(body.clientWidth - 16, 1400) * V.zoom;
  const vp1 = page.getViewport({ scale: 1 }); const scale = cssW / vp1.width;
  const vp = page.getViewport({ scale });
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const c = $('#vc'); c.width = Math.floor(vp.width * dpr); c.height = Math.floor(vp.height * dpr);
  const stage = $('#vstage'); stage.style.width = vp.width + 'px'; stage.style.height = vp.height + 'px';
  if (V.renderTask) { try { V.renderTask.cancel(); } catch {} }
  V.renderTask = page.render({ canvasContext: c.getContext('2d'), viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null });
  try { await V.renderTask.promise; } catch { return; }
  // highlights
  const hl = $('#hl'); hl.innerHTML = '';
  let first = null;
  if (V.terms.length) {
    const tc = await page.getTextContent();
    for (const it of tc.items) {
      const s = (it.str || ''); const low = s.toLowerCase(); if (!s.trim()) continue;
      for (const w of V.terms) {
        let i = low.indexOf(w.toLowerCase());
        while (i >= 0) {
          if (i > 0 && /[a-z0-9]/i.test(low[i - 1])) { i = low.indexOf(w.toLowerCase(), i + 1); continue; }
          const tx = pdfjsLib.Util.transform(vp.transform, it.transform);
          const fh = Math.hypot(tx[2], tx[3]); const wPx = it.width * scale;
          const x = tx[4] + wPx * (i / s.length); const ww = Math.max(4, wPx * (w.length / s.length));
          const el = document.createElement('i'); el.style.left = x + 'px'; el.style.top = (tx[5] - fh) + 'px'; el.style.width = ww + 'px'; el.style.height = (fh * 1.15) + 'px';
          hl.appendChild(el); if (!first) first = el;
          i = low.indexOf(w.toLowerCase(), i + w.length);
        }
      }
    }
  }
  body.scrollTop = 0;
  if (first) body.scrollTop = Math.max(0, parseFloat(first.style.top) - body.clientHeight / 3);
}
function closeViewer() { $('#viewer').classList.remove('open'); try { V.pdf && V.pdf.destroy && V.pdf.destroy(); } catch {} V.pdf = null; }
$('#vclose').onclick = () => history.back();
window.addEventListener('popstate', () => { if ($('#viewer').classList.contains('open')) closeViewer(); });
$('#vprev').onclick = () => { V.page--; showPage(); };
$('#vnext').onclick = () => { V.page++; showPage(); };
$('#vpage').onchange = () => { V.page = parseInt($('#vpage').value) || 1; showPage(); };
$('#vzi').onclick = () => { V.zoom = Math.min(4, V.zoom * 1.3); showPage(); };
$('#vzo').onclick = () => { V.zoom = Math.max(0.6, V.zoom / 1.3); showPage(); };
$('#mPdf').onclick = () => { if (V.pdf) { setMode('pdf', ''); showPage(); } };
$('#mText').onclick = () => { setMode('text', V.pdf ? '' : V.note); showPage(); };
$('#vshare').onclick = async () => {
  if (!V.file) { alert('This document is not in the app as a file.'); return; }
  const f = new File([V.file], V.doc.title + '.pdf', { type: 'application/pdf' });
  if (navigator.canShare && navigator.canShare({ files: [f] })) { try { await navigator.share({ files: [f], title: V.doc.title }); } catch {} }
  else { const u = URL.createObjectURL(f); window.open(u, '_blank'); setTimeout(() => URL.revokeObjectURL(u), 60000); }
};
let swipeX = null;
$('#vbody').addEventListener('touchstart', e => { swipeX = e.touches.length === 1 && V.zoom <= 1.01 ? e.touches[0].clientX : null; }, { passive: true });
$('#vbody').addEventListener('touchend', e => { if (swipeX == null) return; const dx = e.changedTouches[0].clientX - swipeX; if (Math.abs(dx) > 80) { V.page += dx < 0 ? 1 : -1; showPage(); } swipeX = null; }, { passive: true });

// ---------- setup ----------
function fmtB(b) { return b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(0) + ' MB'; }
async function showSetup(force) {
  const s = $('#setup');
  if (force === false) { s.classList.add('hidden'); return; }
  s.classList.remove('hidden');
  const est = navigator.storage.estimate ? await navigator.storage.estimate() : {};
  const persisted = navigator.storage.persisted ? await navigator.storage.persisted() : false;
  const status = await dbw('status');
  const cnt = await imw('count');
  st.hasIndex = status.hasIndex;
  s.innerHTML = `
  <div class="panel"><h2>1. Search index</h2>
    <p class="mute">${status.hasIndex ? `Installed: ${Number(status.meta.docs).toLocaleString()} documents, ${Number(status.meta.pages).toLocaleString()} pages (built ${esc(status.meta.built)}).` : 'Not installed yet. Select the <b>library_index.zip</b> file from Downloads.'}</p>
    <input type="file" id="fIndex" accept=".zip,.db,application/zip,application/octet-stream" class="hidden">
    <button class="pri" id="bIndex">${status.hasIndex ? 'Replace index' : 'Import index'}</button>
  </div>
  ${status.hasIndex ? `<div class="panel"><h2>Meaning search</h2><p class="mute">${status.meaning ? 'On. Plain questions are matched by meaning as well as key words. The first search after opening the app takes a few seconds while the language model loads.' : 'Not in this index – key-word search only. Import the newer index to turn it on.'}</p></div>` : ''}
  <div class="panel"><h2>2. Library documents (PDFs)</h2>
    <p class="mute">${cnt.files ? `${cnt.files.toLocaleString()} files in the app.` : 'No documents yet.'} Select all the Building_Regs_Library zip files in Downloads (tap and hold to select several). Files already in the app are skipped, so you can import new add-on zips later.</p>
    <input type="file" id="fLib" accept=".zip,application/zip" multiple class="hidden">
    <button class="pri" id="bLib">Import library zips</button>
    ${cnt.files ? '<button id="bClear" style="margin-left:6px">Remove documents</button>' : ''}
  </div>
  <div class="panel" id="pProg" style="display:none"><h2 id="progT">Working…</h2><div class="prog"><i id="progB"></i></div><div class="mute" id="progM"></div></div>
  <div class="panel"><h2>Missed searches</h2><p class="mute">${missed().length} noted. Export them and send them over so the search can be tuned.</p><button id="bExportMissed">Export missed searches</button> ${missed().length ? '<button id="bClearMissed">Clear list</button>' : ''}</div>
  <div class="panel"><h2>Storage</h2><p class="mute">Using ${fmtB(est.usage || 0)} of ${fmtB(est.quota || 0)} allowed. ${persisted ? 'Storage is protected from automatic clearing.' : '<b>Not yet protected</b> – Chrome could clear it if the phone runs low on space.'}</p>
    ${persisted ? '' : '<button id="bPersist">Protect storage</button>'}
    <p class="mute">Everything stays on this phone. Nothing is uploaded. Keep it private – the documents include CIS-licensed standards.</p></div>`;
  $('#bExportMissed').onclick = exportMissed;
  $('#bClearMissed') && ($('#bClearMissed').onclick = () => { if (confirm('Clear the list of missed searches?')) { try { localStorage.removeItem(MKEY); } catch {} showSetup(true); } });
  $('#bIndex').onclick = () => $('#fIndex').click();
  $('#bLib').onclick = () => $('#fLib').click();
  $('#bPersist') && ($('#bPersist').onclick = async () => { await navigator.storage.persist(); showSetup(true); });
  $('#bClear') && ($('#bClear').onclick = async () => { if (confirm('Remove all PDFs from the app? (The search index stays.)')) { await imw('clear'); showSetup(true); } });
  $('#fIndex').onchange = async e => { const f = e.target.files[0]; if (f) await doIndex(f); };
  $('#fLib').onchange = async e => { const fs = [...e.target.files]; if (fs.length) await doLib(fs); };
}
function prog(title, frac, msg) { $('#pProg').style.display = ''; $('#progT').textContent = title; $('#progB').style.width = Math.round((frac || 0) * 100) + '%'; $('#progM').textContent = msg || ''; }
async function keepAwake() { try { return await navigator.wakeLock.request('screen'); } catch { return null; } }
async function doIndex(file) {
  const lock = await keepAwake();
  try {
    if (navigator.storage.persist) navigator.storage.persist();
    progressCb = m => { if (m.what === 'index-unpack') prog('Unpacking index…', m.done / m.total, fmtB(m.done)); if (m.what === 'index') prog('Installing index…', m.done / m.total, fmtB(m.done)); };
    prog('Unpacking index…', 0, file.name);
    const r = await imw('index', { file });
    prog('Installing index…', 0, '');
    await dbw('importIndex', { name: r.name });
    prog('Index installed', 1, 'Ready to search.');
  } catch (e) { prog('Index import failed', 0, e.message); }
  finally { progressCb = null; lock && lock.release(); }
  await showSetup(true);
}
async function doLib(files) {
  const lock = await keepAwake();
  const warns = [];
  try {
    if (navigator.storage.persist) navigator.storage.persist();
    progressCb = m => {
      if (m.type === 'warn') warns.push(m.msg);
      if (m.what === 'library') prog(`Importing zip ${m.i} of ${m.n}`, (m.i - 1) / m.n, `${m.file} – ${m.written} added, ${m.skipped} already there${m.current ? ' – ' + m.current : ''}`);
    };
    const r = await imw('library', { files });
    prog('Library imported', 1, `${r.written} documents added, ${r.skipped} already there, from ${r.zips} zip${r.zips === 1 ? '' : 's'}. You can delete the zips from Downloads.` + (warns.length ? ' Problems: ' + warns.join('; ') : ''));
  } catch (e) { prog('Import failed', 0, e.message); }
  finally { progressCb = null; lock && lock.release(); }
  const keep = $('#progM').textContent; await showSetup(true); prog('Library imported', 1, keep);
}
$('#bSetup').onclick = () => { const s = $('#setup'); s.classList.contains('hidden') ? showSetup(true) : showSetup(false); };

// ---------- links from Ask the regs library: #d<doc id>p<page> opens that page ----------
function openFromLink(url) {
  // ?d=<doc id>&p=<page>[&f=<file path>&t=<title>&n=<pages>] (from Ask the regs library), or #d<id>p<page>
  const u = new URL(url || location.href);
  const q = u.searchParams, h = u.hash.match(/^#d(\d+)p(\d+)$/);
  const d = Number(q.get('d') || (h && h[1])), p = Number(q.get('p') || (h && h[2]) || 1);
  if (!d) return false;
  if (!url) history.replaceState(null, '', location.pathname);
  const info = q.get('f') ? { f: q.get('f'), title: q.get('t') || q.get('f').split('/').pop(), n: Number(q.get('n')) || 1 } : null;
  if (!st.hasIndex && !info) { pendingLink = { d, p }; return true; }
  openViewer(d, p, info).catch(e => { $('#results').insertAdjacentHTML('afterbegin', `<p class="warn">Couldn't open that page (${esc(e.message)}).</p>`); });
  return true;
}
let pendingLink = null;
// when Android hands a link to the already-open app
if ('launchQueue' in window) window.launchQueue.setConsumer(p => { if (p && p.targetURL) openFromLink(p.targetURL); });
window.addEventListener('hashchange', () => { if (st.hasIndex) openFromLink(); });

// ---------- start ----------
(async () => {
  renderChips();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  try {
    openFromLink();
    const s = await dbw('status'); st.hasIndex = s.hasIndex;
    if (!s.hasIndex) showSetup(true); else { run(); openFromLink(); if (pendingLink) { const x = pendingLink; pendingLink = null; openViewer(x.d, x.p).catch(() => {}); } }
  } catch (e) {
    const busy = /Access Handle|another open/i.test(e.message);
    $('#results').innerHTML = busy ? `<p class="warn">Regs Library is already open in another window, so search can't start here. Close the other window (or this one) and use one at a time. PDF pages opened from Ask the regs library still work.</p>`
      : `<p class="warn">This browser could not start the search database (${esc(e.message)}). Use Chrome on Android, version 109 or later.</p>`;
  }
})();
