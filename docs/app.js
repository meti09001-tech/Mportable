/**
 * MRetportabl 完全オフライン ポータブル M.Ret Q&A アプリ (app.js)
 * -----------------------------------------------------------------------------
 * - 外部サーバー・外部API通信ゼロ（空のアプリ殻のみHTTPS配信＋実データはUSB等から直接取込）
 * - MRETPK01 ストリーミングパーサ（File.slice で 6MB ずつ安全読込 → iPhone でもメモリ落ちなし）
 * - IndexedDB 永続保存（FAQ全件＋最適化画像＋PDF全件）＆ 中断再開 (Resume) 対応
 * - PDF.js 同梱ビューワー（日本語 CMap ローカル同梱・遅延レンダリング・ズーム対応）
 */
(function () {
  'use strict';

  const IDB_NAME = 'mretportabl_offline_v1';
  const IDB_VERSION = 1;
  const STORE_META = 'meta';
  const STORE_FILES = 'files';

  const PACK_MAGIC = 'MRETPK01';
  const BATCH_MAX_FILES = 40;
  const BATCH_MAX_BYTES = 6 * 1024 * 1024; // 6 MB per slice read (iPhone safe)

  const $ = (id) => document.getElementById(id);

  const state = {
    db: null,
    engine: null,
    packInfo: null,
    q: '',
    device: '',
    category: '',
    attachOnly: false,
    selectedId: null,
    rootPath: '',
    debounceTimer: null,
    searchLimit: 80,
    importing: false,
    activeDetailUrls: [],
    lightboxZoom: 1,
    pdf: {
      doc: null,
      blobUrl: null,
      scale: 1.0,
      fitWidth: true,
      observer: null,
      renderGeneration: 0,
    },
  };

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatMB(bytes) {
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add('hidden'), 2800);
  }

  // ===========================================================================
  // IndexedDB ラッパー
  // ===========================================================================
  function openDb() {
    if (state.db) return Promise.resolve(state.db);
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_FILES)) {
          db.createObjectStore(STORE_FILES);
        }
      };
      req.onsuccess = () => {
        state.db = req.result;
        resolve(state.db);
      };
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    });
  }

  async function metaGet(key) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readonly');
      const req = tx.objectStore(STORE_META).get(key);
      req.onsuccess = () => resolve(req.result ? req.result.value : null);
      req.onerror = () => reject(req.error);
    });
  }

  async function metaPut(key, value) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readwrite');
      tx.objectStore(STORE_META).put({ key, value, ts: Date.now() });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function fileGetBlob(filename) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_FILES, 'readonly');
      const req = tx.objectStore(STORE_FILES).get(filename);
      req.onsuccess = () => {
        const val = req.result;
        if (!val) return resolve(null);
        if (val instanceof Blob) return resolve(val);
        if (val.b) return resolve(new Blob([val.b], { type: val.m || 'application/octet-stream' }));
        resolve(null);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async function fileGetAllKeys() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_FILES, 'readonly');
      const req = tx.objectStore(STORE_FILES).getAllKeys();
      req.onsuccess = () => resolve(new Set(req.result || []));
      req.onerror = () => reject(req.error);
    });
  }

  async function filePutBatch(entries) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_FILES, 'readwrite');
      const store = tx.objectStore(STORE_FILES);
      for (const { key, blob } of entries) {
        store.put(blob, key);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('IndexedDB batch write failed'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB write aborted (容量不足の可能性があります)'));
    });
  }

  async function clearAllData() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_META, STORE_FILES], 'readwrite');
      tx.objectStore(STORE_META).clear();
      tx.objectStore(STORE_FILES).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  // ===========================================================================
  // Service Worker 登録（オフライン起動用）
  // ===========================================================================
  async function registerServiceWorker() {
    const note = $('sw-status-note');
    if (!('serviceWorker' in navigator)) {
      note.textContent = 'このブラウザは Service Worker 非対応です';
      return;
    }
    try {
      const reg = await navigator.serviceWorker.register('./sw.js', { scope: './' });
      if (reg.active) {
        note.textContent = '✅ オフライン起動準備完了（ホーム画面に追加して単体動作可）';
      } else {
        note.textContent = '⏳ オフラインキャッシュを準備中...';
        navigator.serviceWorker.ready.then(() => {
          note.textContent = '✅ オフライン起動準備完了（ホーム画面に追加して単体動作可）';
        });
      }
    } catch (err) {
      console.warn('SW registration failed:', err);
      note.textContent = '⚠️ オフライン起動には HTTPS（または localhost）が必要です';
    }
  }

  // ===========================================================================
  // テーマ切替
  // ===========================================================================
  function initTheme() {
    const saved = localStorage.getItem('mretportabl_theme') || 'light';
    document.body.classList.toggle('theme-dark', saved === 'dark');
    document.body.classList.toggle('theme-light', saved !== 'dark');
    $('btn-theme-toggle').textContent = saved === 'dark' ? '☀️' : '🌙';
  }

  // ===========================================================================
  // ストレージ状態表示
  // ===========================================================================
  async function refreshStorageSummary() {
    const info = state.packInfo;
    const sumEl = $('storage-summary');
    const footerEl = $('import-footer-actions');

    if (!info || !info.total_faqs) {
      sumEl.classList.add('hidden');
      footerEl.classList.add('hidden');
      $('btn-pick-pack').textContent = '📂 データパックを選択して取り込む';
      return;
    }

    sumEl.classList.remove('hidden');
    footerEl.classList.remove('hidden');
    const badge = $('storage-status-badge');
    if (info.completed) {
      badge.textContent = '✅ 完全取り込み済み';
      badge.className = 'status-ok';
      $('btn-pick-pack').textContent = '📂 別パックで上書き取り込み';
    } else {
      badge.textContent = '⚠️ 途中まで取り込み済み（同じファイル選択で再開）';
      badge.className = 'status-warn';
      $('btn-pick-pack').textContent = '▶️ 同じファイルを選択して再開';
    }

    $('storage-faq-count').textContent = `${Number(info.total_faqs).toLocaleString()} 件`;
    $('storage-file-count').textContent = `${Number(info.imported_files || 0).toLocaleString()} / ${Number(info.total_files || 0).toLocaleString()} 件`;
    $('storage-built-at').textContent = info.built_at ? String(info.built_at).replace('T', ' ') : '-';

    if (navigator.storage && navigator.storage.estimate) {
      try {
        const est = await navigator.storage.estimate();
        const used = est.usage ? formatMB(est.usage) : '-';
        const quota = est.quota ? formatMB(est.quota) : '-';
        $('storage-quota-text').textContent = `${used} / 上限 ${quota}`;
        $('storage-quota-row').classList.remove('hidden');
      } catch {
        $('storage-quota-row').classList.add('hidden');
      }
    } else {
      $('storage-quota-row').classList.add('hidden');
    }
  }

  function showImportScreen() {
    $('app-shell').classList.add('hidden');
    $('import-screen').classList.remove('hidden');
    $('import-error').classList.add('hidden');
    refreshStorageSummary();
  }

  function showMainApp() {
    $('import-screen').classList.add('hidden');
    $('app-shell').classList.remove('hidden');
  }

  // ===========================================================================
  // MRETPK01 ストリーミング取り込み（低メモリ・中断再開対応）
  // ===========================================================================
  function readUint64LE(view, offset) {
    const lo = view.getUint32(offset, true);
    const hi = view.getUint32(offset + 4, true);
    return lo + hi * 4294967296;
  }

  function setImportError(msg) {
    const el = $('import-error');
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  function updateProgress(phase, pct, detail, mbText) {
    $('progress-phase').textContent = phase;
    $('progress-percent').textContent = `${Math.min(100, Math.max(0, Math.round(pct)))}%`;
    $('progress-bar').style.width = `${Math.min(100, Math.max(0, pct))}%`;
    if (detail !== undefined) $('progress-detail').textContent = detail;
    if (mbText !== undefined) $('progress-mb').textContent = mbText;
  }

  async function importPackFile(file) {
    if (!file || state.importing) return;
    state.importing = true;
    $('import-error').classList.add('hidden');
    $('import-progress-box').classList.remove('hidden');
    $('btn-pick-pack').disabled = true;
    $('import-footer-actions').classList.add('hidden');

    let wakeLock = null;
    try {
      if ('wakeLock' in navigator) {
        wakeLock = await navigator.wakeLock.request('screen').catch(() => null);
      }
      if (navigator.storage && navigator.storage.persist) {
        await navigator.storage.persist().catch(() => {});
      }

      updateProgress('ヘッダーを検証中...', 1, 'ファイル形式を確認中', formatMB(file.size));
      if (file.size < 32) {
        throw new Error('ファイルサイズが小さすぎます。MRetportabl_data.mretpack を選択してください。');
      }

      const head16 = await file.slice(0, 16).arrayBuffer();
      const magic = new TextDecoder('ascii').decode(new Uint8Array(head16, 0, 8));
      if (magic !== PACK_MAGIC) {
        throw new Error('MRetportabl 用のデータパックではありません（MRetportabl_data.mretpack を選択してください）。');
      }

      const dv = new DataView(head16);
      const headerLen = readUint64LE(dv, 8);
      if (headerLen <= 0 || 16 + headerLen > file.size) {
        throw new Error('パックのヘッダーが破損しています。USB から再コピーしてお試しください。');
      }

      const headerBuf = await file.slice(16, 16 + headerLen).arrayBuffer();
      const header = JSON.parse(new TextDecoder('utf-8').decode(headerBuf));
      const dataStart = 16 + headerLen;

      // 同一ビルドの再取り込み（再開）かどうか判定
      const prevInfo = await metaGet('pack_info');
      const isSamePack = prevInfo && prevInfo.built_at === header.built_at && !prevInfo.completed;
      let existingKeys = new Set();
      if (isSamePack) {
        updateProgress('前回の続きを確認中...', 3, '保存済みファイルを確認中', formatMB(file.size));
        existingKeys = await fileGetAllKeys();
      } else if (prevInfo) {
        updateProgress('既存データを初期化中...', 2, '古いキャッシュを消去中', formatMB(file.size));
        await clearAllData();
      }

      // 1. FAQ JSON 読み込み・保存
      updateProgress('Q&A 本文データを保存中...', 5, `${Number(header.total_faqs).toLocaleString()} 件`, formatMB(file.size));
      const faqBuf = await file.slice(dataStart + header.faq_offset, dataStart + header.faq_offset + header.faq_length).arrayBuffer();
      const dataset = JSON.parse(new TextDecoder('utf-8').decode(faqBuf));
      await metaPut('faqs_all', dataset);

      const allFiles = Array.isArray(header.files) ? header.files : [];
      const totalFiles = allFiles.length;
      const totalFileBytes = allFiles.reduce((acc, f) => acc + (f.l || 0), 0);

      let doneFiles = 0;
      let doneBytes = 0;

      // 初期 pack_info 保存（途中中断しても再開できるように）
      state.packInfo = {
        built_at: header.built_at,
        total_faqs: header.total_faqs,
        total_files: totalFiles,
        imported_files: existingKeys.size,
        pack_size: file.size,
        completed: false,
      };
      await metaPut('pack_info', state.packInfo);

      // 2. 画像・PDF ファイルをバッチ単位で File.slice 読み込み → IndexedDB へ一括保存
      let i = 0;
      while (i < totalFiles) {
        // すでに保存済み（再開時）はスキップ
        if (existingKeys.has(allFiles[i].k)) {
          doneFiles++;
          doneBytes += allFiles[i].l;
          i++;
          continue;
        }

        // 連続した未保存ファイルを最大 40件 / 6MB までまとめる
        const batchMeta = [];
        let batchBytes = 0;
        const batchStartOffset = allFiles[i].o;
        let expectedNextOffset = batchStartOffset;

        while (i < totalFiles) {
          const item = allFiles[i];
          if (existingKeys.has(item.k)) break;
          // 連続していない場合はここで切る
          if (item.o !== expectedNextOffset && batchMeta.length > 0) break;
          // 1ファイルで 6MB 超える PDF 等は単独バッチにする
          if (batchMeta.length > 0 && (batchMeta.length >= BATCH_MAX_FILES || batchBytes + item.l > BATCH_MAX_BYTES)) {
            break;
          }
          batchMeta.push(item);
          batchBytes += item.l;
          expectedNextOffset = item.o + item.l;
          i++;
        }

        const sliceStart = dataStart + batchStartOffset;
        const sliceEnd = sliceStart + batchBytes;
        const chunkBuf = await file.slice(sliceStart, sliceEnd).arrayBuffer();
        const chunkU8 = new Uint8Array(chunkBuf);

        const toStore = batchMeta.map((item) => {
          const rel = item.o - batchStartOffset;
          const view = chunkU8.subarray(rel, rel + item.l);
          return {
            key: item.k,
            blob: new Blob([view], { type: item.m || 'application/octet-stream' }),
          };
        });

        await filePutBatch(toStore);

        doneFiles += batchMeta.length;
        doneBytes += batchBytes;

        const pct = 5 + (doneBytes / Math.max(1, totalFileBytes)) * 95;
        updateProgress(
          '画像・PDF を端末内へ保存中...',
          pct,
          `${doneFiles.toLocaleString()} / ${totalFiles.toLocaleString()} 件`,
          `${formatMB(doneBytes)} / ${formatMB(totalFileBytes)}`
        );

        // UI描画＆GCに1ティック譲る
        await new Promise((r) => setTimeout(r, 0));
      }

      // 完了マークを保存
      state.packInfo = {
        built_at: header.built_at,
        total_faqs: header.total_faqs,
        total_files: totalFiles,
        imported_files: totalFiles,
        pack_size: file.size,
        completed: true,
      };
      await metaPut('pack_info', state.packInfo);

      updateProgress('取り込み完了！', 100, `${totalFiles.toLocaleString()} 件すべて保存完了`, formatMB(file.size));
      showToast('全データの取り込みが完了しました（オフライン動作OK）');

      await loadDatasetIntoEngine(dataset);
      setTimeout(() => {
        $('import-progress-box').classList.add('hidden');
        showMainApp();
      }, 600);
    } catch (err) {
      console.error('Import error:', err);
      setImportError(`取り込みエラー: ${err && err.message ? err.message : String(err)}`);
      $('import-progress-box').classList.add('hidden');
      await refreshStorageSummary();
    } finally {
      state.importing = false;
      $('btn-pick-pack').disabled = false;
      $('pack-file-input').value = '';
      if (wakeLock) wakeLock.release().catch(() => {});
    }
  }

  // ===========================================================================
  // 起動・検索エンジン初期化
  // ===========================================================================
  async function loadDatasetIntoEngine(dataset) {
    state.engine = new window.MRetSearchEngine(dataset);
    const fileCnt = state.packInfo ? state.packInfo.imported_files : 0;
    $('data-status-label').textContent =
      `全 ${Number(dataset.total_faqs || 0).toLocaleString()} 件 / 添付 ${Number(fileCnt || 0).toLocaleString()} 件（完全オフライン）`;
    initCategories();
    runSearch(true);
  }

  async function bootApp() {
    registerServiceWorker();
    try {
      await openDb();
      const [info, dataset] = await Promise.all([metaGet('pack_info'), metaGet('faqs_all')]);
      state.packInfo = info;

      if (dataset && Array.isArray(dataset.faqs) && dataset.faqs.length > 0 && info && info.completed) {
        await loadDatasetIntoEngine(dataset);
        showMainApp();
      } else {
        showImportScreen();
      }
    } catch (err) {
      console.error('Boot error:', err);
      showImportScreen();
      setImportError('端末ストレージの初期化に失敗しました。プライベートブラウズではない通常モードで開いてください。');
    }
  }

  // ===========================================================================
  // カテゴリ・検索・詳細表示
  // ===========================================================================
  function updateFilterBadge() {
    const cnt = (state.device ? 1 : 0) + (state.category ? 1 : 0) + (state.attachOnly ? 1 : 0);
    $('qa-filter-badge').textContent = String(cnt);
    $('qa-filter-badge').classList.toggle('hidden', cnt === 0);
    $('btn-qa-filter-clear').classList.toggle('hidden', cnt === 0);
  }

  function initCategories() {
    if (!state.engine) return;
    const lv1 = state.engine.getCategoryLevels('');
    if (!lv1.length) return;
    state.rootPath = lv1[0].full_path;
    const lv2 = state.engine.getCategoryLevels(state.rootPath);
    $('qa-cat-l2').innerHTML =
      '<option value="">大分類: すべて</option>' +
      lv2.map((n) => `<option value="${escapeHtml(n.full_path)}">${escapeHtml(n.name)} (${n.count})</option>`).join('');
  }

  function onCatChange(level) {
    if (!state.engine) return;
    const l2 = $('qa-cat-l2');
    const l3 = $('qa-cat-l3');
    const l4 = $('qa-cat-l4');
    if (level === 2) {
      l3.innerHTML = '<option value="">中分類: すべて</option>';
      l3.disabled = true;
      l4.innerHTML = '<option value="">小分類: すべて</option>';
      l4.disabled = true;
      state.category = l2.value;
      if (l2.value) {
        const ch = state.engine.getCategoryLevels(l2.value);
        if (ch.length) {
          l3.innerHTML =
            '<option value="">中分類: すべて</option>' +
            ch.map((n) => `<option value="${escapeHtml(n.full_path)}">${escapeHtml(n.name)} (${n.count})</option>`).join('');
          l3.disabled = false;
        }
      }
    } else if (level === 3) {
      l4.innerHTML = '<option value="">小分類: すべて</option>';
      l4.disabled = true;
      state.category = l3.value || l2.value;
      if (l3.value) {
        const ch = state.engine.getCategoryLevels(l3.value);
        if (ch.length) {
          l4.innerHTML =
            '<option value="">小分類: すべて</option>' +
            ch.map((n) => `<option value="${escapeHtml(n.full_path)}">${escapeHtml(n.name)} (${n.count})</option>`).join('');
          l4.disabled = false;
        }
      }
    } else if (level === 4) {
      state.category = l4.value || l3.value || l2.value;
    }
    state.searchLimit = 80;
    updateFilterBadge();
    runSearch(false);
  }

  function runSearch(autoSelectFirst = false) {
    if (!state.engine) return;
    const res = state.engine.search({
      q: state.q,
      device: state.device,
      category: state.category,
      hasAttachment: state.attachOnly,
      limit: state.searchLimit,
      offset: 0,
    });
    $('qa-result-count').textContent = `ヒット: ${res.total.toLocaleString()} 件（${res.count.toLocaleString()} 件表示中）`;
    const listEl = $('qa-results-list');
    if (!res.results.length) {
      listEl.innerHTML = '<div class="empty-state">該当するQ&amp;Aが見つかりませんでした。キーワードを変えてお試しください。</div>';
      return;
    }

    let html = res.results
      .map((r) => {
        const sel = state.selectedId === r.id ? 'selected' : '';
        const noStr = r.faq_no ? `No.${escapeHtml(r.faq_no)}` : `#${r.id}`;
        const attBadge = r.attachment_count ? `<span class="badge badge-ex">📎 ${r.attachment_count}件</span>` : '';
        const imgBadge = r.has_images ? '<span class="badge badge-done">🖼️ 図あり</span>' : '';
        const matchBadge =
          r.matched_terms && r.matched_terms.length
            ? `<span class="badge badge-oh">${escapeHtml(r.matched_terms.slice(0, 2).join(', '))}</span>`
            : '';
        return `
          <div class="qa-item ${sel}" data-faq-id="${r.id}">
            <div class="qa-item-top"><span class="qa-no">${noStr}</span>${attBadge}${imgBadge}${matchBadge}</div>
            <div class="qa-item-title">${escapeHtml(r.title)}</div>
            <div class="qa-item-snip">${escapeHtml(r.snippet)}</div>
          </div>`;
      })
      .join('');

    if (res.total > res.count) {
      html += `<div class="qa-load-more-wrap"><button type="button" id="btn-load-more" class="btn-outline">さらに表示（残り ${(res.total - res.count).toLocaleString()} 件）</button></div>`;
    }

    listEl.innerHTML = html;

    listEl.querySelectorAll('.qa-item').forEach((el) => {
      el.addEventListener('click', () => openFaqDetail(Number(el.dataset.faqId), true));
    });

    const moreBtn = $('btn-load-more');
    if (moreBtn) {
      moreBtn.addEventListener('click', () => {
        state.searchLimit += 100;
        runSearch(false);
      });
    }

    if (autoSelectFirst && window.innerWidth > 900 && res.results.length) {
      openFaqDetail(res.results[0].id, false);
    }
  }

  function highlightBodyHtml(text, query) {
    let html = escapeHtml(text);
    const terms = (query || '').trim().split(/[\s\u3000]+/).filter((w) => w.length >= 2);
    for (const t of terms) {
      const esc = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      try {
        html = html.replace(new RegExp(`(${esc})`, 'gi'), '<mark>$1</mark>');
      } catch {}
    }
    return html;
  }

  function revokeDetailUrls() {
    for (const u of state.activeDetailUrls) {
      try {
        URL.revokeObjectURL(u);
      } catch {}
    }
    state.activeDetailUrls = [];
  }

  async function openFaqDetail(faqId, openMobileDetail = false) {
    if (!state.engine) return;
    const doc = state.engine.getFaqById(faqId);
    if (!doc) return;

    revokeDetailUrls();
    state.selectedId = faqId;

    $('qa-results-list')
      .querySelectorAll('.qa-item')
      .forEach((el) => {
        el.classList.toggle('selected', Number(el.dataset.faqId) === faqId);
      });

    if (openMobileDetail && window.innerWidth <= 900) {
      $('qa-workspace').classList.add('showing-detail');
      document.body.classList.add('qa-detail-open');
    }

    const imgPlaceholders = [];
    const bodyHtml = highlightBodyHtml(doc.content || '', state.q).replace(
      /\[IMAGE:\s*([^\]]+)\]/g,
      (_, rawName) => {
        const fname = rawName.trim();
        const pid = `qa_img_${imgPlaceholders.length}`;
        imgPlaceholders.push({ pid, fname });
        return `<div class="qa-inline-img-wrap" id="${pid}"><span class="qa-img-loading">🖼️ 画像を読み込み中...</span></div>`;
      }
    );

    const noStr = doc.faq_no ? `No.${escapeHtml(doc.faq_no)}` : `#${doc.id}`;
    const attHtml =
      doc.attachments && doc.attachments.length
        ? `<div class="qa-attach-section">
             <div class="qa-attach-title">📎 添付ファイル（${doc.attachments.length}件）</div>
             <div class="qa-attach-list">
               ${doc.attachments
                 .map(
                   (a, idx) => `
                 <div class="qa-attach-row">
                   <span class="qa-attach-name">${a.is_pdf ? '📕' : a.is_image ? '🖼️' : '📄'} ${escapeHtml(a.clean_name)}</span>
                   <div class="qa-attach-btns">
                     <button type="button" class="btn-outline btn-open-att" data-att-idx="${idx}" style="height:32px; padding:0 12px; font-size:12px;">${a.is_pdf ? 'PDF表示' : '開く'}</button>
                   </div>
                 </div>`
                 )
                 .join('')}
             </div>
           </div>`
        : '';

    $('qa-detail-content').innerHTML = `
      <button type="button" id="btn-qa-back-mobile" class="btn-outline qa-back-mobile">← 検索一覧へ戻る</button>
      <article class="qa-detail-card">
        <div class="qa-detail-head">
          <span class="qa-no" style="font-size:13px;">${noStr}</span>
          <button type="button" id="btn-qa-copy" class="btn-pill" style="height:30px; font-size:11.5px;">📋 本文をコピー</button>
        </div>
        <h2 class="qa-detail-title">${escapeHtml(doc.title)}</h2>
        <div class="qa-cat-crumb">${escapeHtml(doc.category || '')}</div>
        <div class="qa-body-text">${bodyHtml}</div>
        ${attHtml}
      </article>`;

    $('qa-detail-content').scrollTop = 0;

    const backBtn = $('btn-qa-back-mobile');
    if (backBtn) {
      backBtn.addEventListener('click', () => {
        $('qa-workspace').classList.remove('showing-detail');
        document.body.classList.remove('qa-detail-open');
      });
    }

    const copyBtn = $('btn-qa-copy');
    if (copyBtn) {
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(`${doc.title}\n\n${doc.content || ''}`);
          showToast('回答テキストをコピーしました');
        } catch {
          showToast('コピーに失敗しました');
        }
      });
    }

    // 添付ファイルボタン（すべてローカル IndexedDB から取得）
    $('qa-detail-content')
      .querySelectorAll('.btn-open-att')
      .forEach((btn) => {
        btn.addEventListener('click', async () => {
          const att = doc.attachments[Number(btn.dataset.attIdx)];
          if (!att) return;
          btn.disabled = true;
          try {
            const blob = await fileGetBlob(att.filename);
            if (!blob) {
              showToast(`ファイルが端末内に見つかりません (${att.clean_name})`);
              return;
            }
            if (att.is_pdf) {
              await openPdfModal(blob, att.clean_name);
            } else if (att.is_image) {
              const url = URL.createObjectURL(blob);
              state.activeDetailUrls.push(url);
              openLightbox(url, att.clean_name);
            } else {
              const url = URL.createObjectURL(blob);
              const a = document.createElement('a');
              a.href = url;
              a.download = att.clean_name || att.filename;
              document.body.appendChild(a);
              a.click();
              a.remove();
              setTimeout(() => URL.revokeObjectURL(url), 10000);
            }
          } catch (err) {
            console.error(err);
            showToast('添付ファイルの表示に失敗しました');
          } finally {
            btn.disabled = false;
          }
        });
      });

    // インライン画像をローカル IndexedDB から読み込み
    const currentFaqId = faqId;
    for (const { pid, fname } of imgPlaceholders) {
      fileGetBlob(fname)
        .then((blob) => {
          if (state.selectedId !== currentFaqId) return;
          const holder = $(pid);
          if (!holder) return;
          if (!blob) {
            holder.innerHTML = `<span class="qa-img-loading">⚠️ 画像が見つかりません (${escapeHtml(fname)})</span>`;
            return;
          }
          const url = URL.createObjectURL(blob);
          state.activeDetailUrls.push(url);
          holder.innerHTML = `<img class="qa-inline-img" src="${url}" alt="${escapeHtml(fname)}" loading="lazy">`;
          const img = holder.querySelector('img');
          img.addEventListener('click', () => openLightbox(url, fname));
        })
        .catch(() => {
          const holder = $(pid);
          if (holder) holder.innerHTML = `<span class="qa-img-loading">⚠️ 画像読込失敗 (${escapeHtml(fname)})</span>`;
        });
    }
  }

  // ===========================================================================
  // 内蔵 PDF.js ビューワー（全ページ遅延描画・ズーム・日本語CMap対応）
  // ===========================================================================
  function configurePdfJs() {
    if (window.pdfjsLib && window.pdfjsLib.GlobalWorkerOptions) {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdfjs/pdf.worker.min.js';
    }
  }

  function closePdfModal() {
    state.pdf.renderGeneration++;
    if (state.pdf.observer) {
      state.pdf.observer.disconnect();
      state.pdf.observer = null;
    }
    if (state.pdf.doc) {
      state.pdf.doc.destroy().catch(() => {});
      state.pdf.doc = null;
    }
    if (state.pdf.blobUrl) {
      URL.revokeObjectURL(state.pdf.blobUrl);
      state.pdf.blobUrl = null;
    }
    $('pdf-pages-container').innerHTML = '';
    $('pdf-modal-backdrop').classList.add('hidden');
  }

  async function renderAllPdfPlaceholders() {
    const pdfDoc = state.pdf.doc;
    if (!pdfDoc) return;

    const gen = ++state.pdf.renderGeneration;
    if (state.pdf.observer) {
      state.pdf.observer.disconnect();
      state.pdf.observer = null;
    }

    const container = $('pdf-pages-container');
    container.innerHTML = '';
    const availWidth = Math.max(260, container.clientWidth - 24);

    // 1ページ目で基準幅スケールを算出
    const page1 = await pdfDoc.getPage(1);
    if (gen !== state.pdf.renderGeneration) return;
    const baseVp = page1.getViewport({ scale: 1.0 });
    if (state.pdf.fitWidth) {
      state.pdf.scale = Math.min(2.2, Math.max(0.5, availWidth / baseVp.width));
    }
    const scale = state.pdf.scale;
    $('pdf-zoom-label').textContent = `${Math.round(scale * 100)}%`;

    const renderedPages = new Set();

    const renderPageIntoBox = async (pageNum, box) => {
      if (renderedPages.has(pageNum) || gen !== state.pdf.renderGeneration) return;
      renderedPages.add(pageNum);
      try {
        const page = await pdfDoc.getPage(pageNum);
        if (gen !== state.pdf.renderGeneration) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const vp = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.floor(vp.width * dpr);
        canvas.height = Math.floor(vp.height * dpr);
        canvas.style.width = `${Math.floor(vp.width)}px`;
        canvas.style.height = `${Math.floor(vp.height)}px`;

        box.style.width = `${Math.floor(vp.width)}px`;
        box.style.height = `${Math.floor(vp.height)}px`;
        box.innerHTML = '';
        box.appendChild(canvas);

        const tag = document.createElement('span');
        tag.className = 'pdf-page-num-tag';
        tag.textContent = `${pageNum} / ${pdfDoc.numPages}`;
        box.appendChild(tag);

        const ctx = canvas.getContext('2d', { alpha: false });
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        await page.render({ canvasContext: ctx, viewport: vp }).promise;
      } catch (err) {
        console.error('PDF page render error:', pageNum, err);
      }
    };

    const estW = Math.floor(baseVp.width * scale);
    const estH = Math.floor(baseVp.height * scale);

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const pNum = Number(entry.target.dataset.pageNum);
            renderPageIntoBox(pNum, entry.target);
          }
        }
      },
      { root: container, rootMargin: '500px 0px' }
    );
    state.pdf.observer = observer;

    for (let p = 1; p <= pdfDoc.numPages; p++) {
      const box = document.createElement('div');
      box.className = 'pdf-page-box';
      box.dataset.pageNum = String(p);
      box.style.width = `${estW}px`;
      box.style.height = `${estH}px`;
      box.innerHTML = `<span style="color:#64748b;font-size:12px;">ページ ${p} を描画中...</span>`;
      container.appendChild(box);
      observer.observe(box);
    }

    // 先頭2ページは即座に描画
    const boxes = container.querySelectorAll('.pdf-page-box');
    if (boxes[0]) renderPageIntoBox(1, boxes[0]);
    if (boxes[1]) renderPageIntoBox(2, boxes[1]);
  }

  async function openPdfModal(blob, title) {
    closePdfModal();
    configurePdfJs();

    $('pdf-modal-title').textContent = `📕 ${title}`;
    $('pdf-page-info').textContent = 'PDF読込中...';
    const url = URL.createObjectURL(blob);
    state.pdf.blobUrl = url;
    const dlBtn = $('pdf-download-btn');
    dlBtn.href = url;
    dlBtn.download = title || 'document.pdf';

    $('pdf-modal-backdrop').classList.remove('hidden');

    if (!window.pdfjsLib) {
      $('pdf-pages-container').innerHTML =
        '<div style="color:#fff;padding:24px;text-align:center;">PDF.js の読み込みに失敗しました。「保存」ボタンから開いてください。</div>';
      return;
    }

    try {
      const buf = await blob.arrayBuffer();
      const loadingTask = window.pdfjsLib.getDocument({
        data: new Uint8Array(buf),
        cMapUrl: './vendor/pdfjs/cmaps/',
        cMapPacked: true,
        isEvalSupported: false,
      });
      const pdfDoc = await loadingTask.promise;
      state.pdf.doc = pdfDoc;
      state.pdf.fitWidth = true;
      $('pdf-page-info').textContent = `全 ${pdfDoc.numPages} ページ`;
      await renderAllPdfPlaceholders();
    } catch (err) {
      console.error('PDF open error:', err);
      $('pdf-page-info').textContent = '表示エラー';
      $('pdf-pages-container').innerHTML =
        `<div style="color:#fff;padding:24px;text-align:center;">PDFの描画に失敗しました。右上の「保存」ボタンから端末のPDFアプリで開いてください。<br><small>${escapeHtml(err.message || '')}</small></div>`;
    }
  }

  // ===========================================================================
  // 画像拡大ライトボックス（ズーム対応）
  // ===========================================================================
  function applyLightboxZoom() {
    const img = $('lightbox-img');
    img.style.transform = `scale(${state.lightboxZoom})`;
    $('btn-lb-zoom-reset').textContent = `${Math.round(state.lightboxZoom * 100)}%`;
  }

  function openLightbox(url, caption) {
    state.lightboxZoom = 1;
    $('lightbox-caption').textContent = caption || '画像プレビュー';
    $('lightbox-img').src = url;
    applyLightboxZoom();
    $('img-lightbox').classList.remove('hidden');
  }

  function closeLightbox() {
    $('img-lightbox').classList.add('hidden');
    $('lightbox-img').src = '';
  }

  // ===========================================================================
  // UI イベントバインド
  // ===========================================================================
  function bindEvents() {
    // テーマ切替
    $('btn-theme-toggle').addEventListener('click', () => {
      const isDark = !document.body.classList.contains('theme-dark');
      document.body.classList.toggle('theme-dark', isDark);
      document.body.classList.toggle('theme-light', !isDark);
      localStorage.setItem('mretportabl_theme', isDark ? 'dark' : 'light');
      $('btn-theme-toggle').textContent = isDark ? '☀️' : '🌙';
    });

    // インポート・データ管理
    $('btn-pick-pack').addEventListener('click', () => {
      if (!state.importing) $('pack-file-input').click();
    });
    $('pack-file-input').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) importPackFile(file);
    });
    $('btn-open-data-mgr').addEventListener('click', () => showImportScreen());
    $('btn-return-app').addEventListener('click', () => showMainApp());
    $('btn-clear-data').addEventListener('click', async () => {
      if (!confirm('端末内に保存された M.Ret データ（FAQ・画像・PDF）をすべて削除しますか？')) return;
      await clearAllData();
      state.engine = null;
      state.packInfo = null;
      revokeDetailUrls();
      showToast('端末内データを削除しました');
      await refreshStorageSummary();
    });

    // 検索・絞込
    $('btn-qa-filter-toggle').addEventListener('click', () => {
      $('qa-filter-panel').classList.toggle('collapsed');
    });

    $('btn-qa-filter-clear').addEventListener('click', () => {
      state.device = '';
      state.category = '';
      state.attachOnly = false;
      state.searchLimit = 80;
      $('qa-device-chips')
        .querySelectorAll('.chip')
        .forEach((c) => c.classList.toggle('active', (c.dataset.device || '') === ''));
      $('qa-cat-l2').value = '';
      $('qa-cat-l3').innerHTML = '<option value="">中分類: すべて</option>';
      $('qa-cat-l3').disabled = true;
      $('qa-cat-l4').innerHTML = '<option value="">小分類: すべて</option>';
      $('qa-cat-l4').disabled = true;
      $('qa-attach-only').checked = false;
      updateFilterBadge();
      runSearch(false);
    });

    $('qa-search-input').addEventListener('input', () => {
      state.q = $('qa-search-input').value.trim();
      state.searchLimit = 80;
      $('qa-search-clear').classList.toggle('hidden', !state.q);
      clearTimeout(state.debounceTimer);
      state.debounceTimer = setTimeout(() => runSearch(false), 180);
    });
    $('qa-search-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        clearTimeout(state.debounceTimer);
        if (window.innerWidth <= 900) $('qa-filter-panel').classList.add('collapsed');
        $('qa-search-input').blur();
        runSearch(true);
      }
    });
    $('qa-search-btn').addEventListener('click', () => {
      if (window.innerWidth <= 900) $('qa-filter-panel').classList.add('collapsed');
      runSearch(true);
    });
    $('qa-search-clear').addEventListener('click', () => {
      $('qa-search-input').value = '';
      state.q = '';
      state.searchLimit = 80;
      $('qa-search-clear').classList.add('hidden');
      runSearch(false);
    });

    $('qa-device-chips').addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      $('qa-device-chips')
        .querySelectorAll('.chip')
        .forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      state.device = chip.dataset.device || '';
      state.searchLimit = 80;
      updateFilterBadge();
      runSearch(false);
    });

    $('qa-cat-l2').addEventListener('change', () => onCatChange(2));
    $('qa-cat-l3').addEventListener('change', () => onCatChange(3));
    $('qa-cat-l4').addEventListener('change', () => onCatChange(4));
    $('qa-attach-only').addEventListener('change', () => {
      state.attachOnly = $('qa-attach-only').checked;
      state.searchLimit = 80;
      updateFilterBadge();
      runSearch(false);
    });

    // PDF モーダル操作
    $('btn-close-pdf-modal').addEventListener('click', closePdfModal);
    $('pdf-modal-backdrop').addEventListener('click', (e) => {
      if (e.target === $('pdf-modal-backdrop')) closePdfModal();
    });
    $('btn-pdf-zoom-in').addEventListener('click', () => {
      state.pdf.fitWidth = false;
      state.pdf.scale = Math.min(3.0, state.pdf.scale + 0.25);
      renderAllPdfPlaceholders();
    });
    $('btn-pdf-zoom-out').addEventListener('click', () => {
      state.pdf.fitWidth = false;
      state.pdf.scale = Math.max(0.5, state.pdf.scale - 0.25);
      renderAllPdfPlaceholders();
    });
    $('btn-pdf-zoom-fit').addEventListener('click', () => {
      state.pdf.fitWidth = true;
      renderAllPdfPlaceholders();
    });

    // ライトボックス操作
    $('btn-close-lightbox').addEventListener('click', closeLightbox);
    $('img-lightbox').addEventListener('click', (e) => {
      if (e.target === $('img-lightbox')) closeLightbox();
    });
    $('btn-lb-zoom-in').addEventListener('click', () => {
      state.lightboxZoom = Math.min(4, state.lightboxZoom + 0.5);
      applyLightboxZoom();
    });
    $('btn-lb-zoom-out').addEventListener('click', () => {
      state.lightboxZoom = Math.max(0.5, state.lightboxZoom - 0.5);
      applyLightboxZoom();
    });
    $('btn-lb-zoom-reset').addEventListener('click', () => {
      state.lightboxZoom = 1;
      applyLightboxZoom();
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    initTheme();
    bindEvents();
    bootApp();
  });
})();
