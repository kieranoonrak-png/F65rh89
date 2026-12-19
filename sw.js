// Offline cache for the app shell only. The library and index live in the app's private storage, not here.
const V = 'regs-lib-v20';
const FILES = ['./', 'index.html', 'app.js', 'db-worker.js', 'import-worker.js', 'synonyms.js', 'bert-tokenizer.js', 'model/vocab.txt', 'model/model_quantized.onnx.part0', 'model/model_quantized.onnx.part1', 'lib/ort/ort.wasm.min.mjs', 'lib/ort/ort-wasm-simd-threaded.mjs', 'lib/ort/ort-wasm-simd-threaded.wasm', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png',
  'lib/sqlite/index.mjs', 'lib/sqlite/sqlite3-bundler-friendly-CKJF5XEn.mjs', 'lib/sqlite/sqlite3-worker1-promiser.mjs', 'lib/sqlite/sqlite3.wasm', 'lib/sqlite/sqlite3-opfs-async-proxy.js',
  'lib/zip/zip.min.js', 'lib/pdfjs/pdf.min.mjs', 'lib/pdfjs/pdf.worker.min.mjs',
  'fonts/red-hat-display-latin-700-normal.woff2', 'fonts/red-hat-display-latin-800-normal.woff2', 'fonts/red-hat-text-latin-400-normal.woff2', 'fonts/red-hat-text-latin-500-normal.woff2', 'fonts/red-hat-text-latin-700-normal.woff2'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  // the app's own code: try the network first, checking with GitHub rather than the browser's 10-minute cache, so updates arrive at once; fall back to the cache offline
  const u = new URL(e.request.url);
  const fresh = e.request.mode === 'navigate' || /\/(index\.html|app\.js|db-worker\.js|import-worker\.js|synonyms\.js|manifest\.webmanifest)$/.test(u.pathname) || u.pathname.endsWith('/');
  if (fresh) e.respondWith(fetch(e.request, { cache: 'no-cache' }).then(r => { if (r.ok && u.origin === location.origin) { const c = r.clone(); caches.open(V).then(k => k.put(e.request.mode === 'navigate' ? './' : e.request, c)); } return r; }).catch(() => caches.match(e.request, { ignoreSearch: true })));
  else e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(r => r || fetch(e.request)));
});
