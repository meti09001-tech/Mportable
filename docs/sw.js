/**
 * MRetportabl 完全オフライン Service Worker (sw.js)
 * -----------------------------------------------------------------------------
 * アプリ殻（HTML/CSS/JS/アイコン/PDF.js/日本語CMap）をすべてキャッシュし、
 * 機内モード・オフライン環境でもホーム画面アイコンから即座に起動できるようにします。
 * ※ M.Retの実データ（FAQ・画像・PDF）は IndexedDB に端末ローカル保存されます。
 */

const CACHE_NAME = 'mretportabl-shell-v1';

const CORE_ASSETS = [
  './',
  './index.html',
  './style.css',
  './search_engine.js',
  './app.js',
  './manifest.json',
  './cross_logo.png',
  './icon-180.png',
  './icon-192.png',
  './icon-512.png',
  './vendor/pdfjs/pdf.min.js',
  './vendor/pdfjs/pdf.worker.min.js',
  './vendor/pdfjs/cmaps/Adobe-Japan1-UCS2.bcmap',
  './vendor/pdfjs/cmaps/UniJIS-UTF16-H.bcmap',
  './vendor/pdfjs/cmaps/UniJIS-UTF16-V.bcmap',
  './vendor/pdfjs/cmaps/UniJIS2004-UTF16-H.bcmap',
  './vendor/pdfjs/cmaps/UniJIS2004-UTF16-V.bcmap',
  './vendor/pdfjs/cmaps/90ms-RKSJ-H.bcmap',
  './vendor/pdfjs/cmaps/90ms-RKSJ-V.bcmap',
  './vendor/pdfjs/cmaps/90msp-RKSJ-H.bcmap',
  './vendor/pdfjs/cmaps/90msp-RKSJ-V.bcmap',
  './vendor/pdfjs/cmaps/EUC-H.bcmap',
  './vendor/pdfjs/cmaps/EUC-V.bcmap',
  './vendor/pdfjs/cmaps/H.bcmap',
  './vendor/pdfjs/cmaps/V.bcmap',
  './vendor/pdfjs/cmaps/Identity-H.bcmap',
  './vendor/pdfjs/cmaps/Identity-V.bcmap',
  './vendor/pdfjs/cmaps/RKSJ-H.bcmap',
  './vendor/pdfjs/cmaps/RKSJ-V.bcmap',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // 画面遷移（ナビゲーション）はキャッシュ優先でオフラインでも確実に index.html を返す
  if (req.mode === 'navigate') {
    event.respondWith(
      caches.match('./index.html').then((cached) => {
        if (cached) return cached;
        return fetch(req).catch(() => caches.match('./'));
      })
    );
    return;
  }

  // 静的アセットは Cache-First（オフライン最速起動）
  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((resp) => {
        if (resp && resp.ok && resp.type === 'basic') {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
        }
        return resp;
      });
    })
  );
});
