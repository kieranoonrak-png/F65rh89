// Import worker: unpacks library zips into the app's private storage (OPFS),
// and unpacks the search-index zip ready for the database worker.
importScripts('lib/zip/zip.min.js');
zip.configure({ useWebWorkers: false });

const ROOTNAME = 'Building Regs Library/';
const KEEP = /^Building Regs Library\/0[1-7][^/]*\/.+[^/]$/;

async function dirFor(root, parts) {
  let d = root;
  for (const p of parts) d = await d.getDirectoryHandle(p, { create: true });
  return d;
}

async function writeEntry(dir, name, entry, onBytes) {
  const fh = await dir.getFileHandle(name, { create: true });
  const sah = await fh.createSyncAccessHandle();
  sah.truncate(0);
  let pos = 0;
  try {
    await entry.getData(new WritableStream({
      write(chunk) { sah.write(chunk, { at: pos }); pos += chunk.byteLength; onBytes(chunk.byteLength); }
    }));
    sah.flush();
  } finally { sah.close(); }
  return pos;
}

async function existingSize(dir, name) {
  try { const f = await (await dir.getFileHandle(name)).getFile(); return f.size; } catch { return -1; }
}

async function importLibrary(files) {
  const root = await navigator.storage.getDirectory();
  const lib = await root.getDirectoryHandle('lib', { create: true });
  files = [...files].sort((a, b) => a.name.localeCompare(b.name));
  let written = 0, skipped = 0, other = 0, bytes = 0;
  const totalBytes = files.reduce((a, f) => a + f.size, 0);
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    postMessage({ type: 'progress', what: 'library', file: f.name, i: i + 1, n: files.length, written, skipped });
    let reader;
    try {
      reader = new zip.ZipReader(new zip.BlobReader(f));
      const entries = await reader.getEntries();
      for (const e of entries) {
        if (e.directory) continue;
        let name = e.filename.replace(/\\/g, '/');
        if (!KEEP.test(name)) { other++; continue; }
        const rel = name.slice(ROOTNAME.length).split('/');
        const fname = rel.pop();
        const dir = await dirFor(lib, rel);
        if (await existingSize(dir, fname) === e.uncompressedSize) { skipped++; continue; }
        await writeEntry(dir, fname, e, n => { bytes += n; });
        written++;
        if (written % 3 === 0) postMessage({ type: 'progress', what: 'library', file: f.name, i: i + 1, n: files.length, written, skipped, current: fname });
      }
    } catch (err) {
      postMessage({ type: 'warn', msg: `${f.name}: ${err.message || err}` });
    } finally { if (reader) await reader.close(); }
  }
  return { written, skipped, other, zips: files.length };
}

async function importIndex(file) {
  const root = await navigator.storage.getDirectory();
  const tmp = 'index-import.tmp';
  const fh = await root.getFileHandle(tmp, { create: true });
  if (/\.db$/i.test(file.name)) {
    const sah = await fh.createSyncAccessHandle(); sah.truncate(0);
    const r = file.stream().getReader(); let pos = 0;
    for (;;) { const c = await r.read(); if (c.done) break; sah.write(c.value, { at: pos }); pos += c.value.byteLength;
      if (pos % (8 << 20) < c.value.byteLength) postMessage({ type: 'progress', what: 'index-unpack', done: pos, total: file.size }); }
    sah.flush(); sah.close();
    return { name: tmp, bytes: pos };
  }
  const reader = new zip.ZipReader(new zip.BlobReader(file));
  const entries = await reader.getEntries();
  const e = entries.find(x => /\.db$/i.test(x.filename));
  if (!e) throw new Error('No .db file inside that zip.');
  let done = 0;
  await writeEntry(root, tmp, e, n => { done += n; if (done % (8 << 20) < n) postMessage({ type: 'progress', what: 'index-unpack', done, total: e.uncompressedSize }); });
  await reader.close();
  return { name: tmp, bytes: done };
}

async function clearLibrary() {
  const root = await navigator.storage.getDirectory();
  try { await root.removeEntry('lib', { recursive: true }); } catch {}
  return true;
}

async function countLibrary() {
  const root = await navigator.storage.getDirectory();
  let n = 0, bytes = 0;
  async function walk(d) { for await (const [k, h] of d.entries()) { if (h.kind === 'directory') await walk(h); else { n++; } } }
  try { await walk(await root.getDirectoryHandle('lib')); } catch {}
  return { files: n };
}

onmessage = async (e) => {
  const { id, cmd, args } = e.data;
  try {
    let result;
    if (cmd === 'library') result = await importLibrary(args.files);
    else if (cmd === 'index') result = await importIndex(args.file);
    else if (cmd === 'clear') result = await clearLibrary();
    else if (cmd === 'count') result = await countLibrary();
    postMessage({ id, result });
  } catch (err) { postMessage({ id, error: String(err && err.message || err) }); }
};
