/**
 * 日機装 M.Ret Q&A ブラウザ内 曖昧検索エンジン (search_engine.js)
 * -----------------------------------------------------------------------------
 * Python版 `search_engine.py` の表記ゆれ吸収・同義語29グループ展開・
 * タイトル重み付け・2-gram 曖昧検索・スニペット生成をブラウザ完結で実装。
 */
(function () {
  'use strict';

  const SYNONYM_GROUPS = [
    ['警報', 'アラーム', '報知', 'ブザー', '警告'],
    ['異常', 'エラー', '故障', '不具合', 'トラブル', '不良'],
    ['停電', '電源断', '瞬停', '電源喪失', '電源遮断'],
    ['バッテリ', '電池', '充電池'],
    ['漏血', '血液漏れ', '漏血検知'],
    ['液漏れ', '漏れ', 'リーク', '漏水', '漏液'],
    ['気泡', 'エア', '空気', '泡'],
    ['温度', '液温', '加温', 'ヒータ'],
    ['濃度', '導電率', '電導度', '伝導度'],
    ['除水', 'UF', '限外濾過', '限外ろ過'],
    ['洗浄', '消毒', 'クリーニング', '薬液洗浄'],
    ['交換', '取替', '取り替え', '取り換え', '入れ替え'],
    ['方法', '手順', 'やり方', '操作方法'],
    ['画面', '表示', 'モニタ', 'ディスプレイ', '液晶', 'タッチパネル'],
    ['点検', 'メンテナンス', '保守', '定期点検'],
    ['部品', 'パーツ', '部材'],
    ['回路', 'ライン', 'チューブ', '血液回路'],
    ['返血', '回収'],
    ['ヘパリン', '抗凝固剤', 'シリンジ'],
    ['給水', 'RO水', '原水', 'RO'],
    ['ポンプ', 'モータ'],
    ['圧力', '静脈圧', '動脈圧', '透析液圧', 'TMP'],
    ['電磁弁', 'バルブ', '弁'],
    ['センサ', '検知器', '検出器'],
    ['設定', '変更', '調整'],
    ['起動', '立ち上げ', '電源投入', '電源ON'],
    ['終了', '停止', 'シャットダウン', '電源OFF'],
    ['粉末', 'パウダ', '溶解', 'A剤', 'B剤'],
    ['ソフト', 'ソフトウェア', 'バージョン', 'プログラム'],
  ];

  const STRIP_RE = /[ー－\-‐‑‒–—―−_・･ \t\r\n\u3000]/g;
  const IMAGE_TAG_RE = /\[IMAGE:\s*[^\]]+\]/g;

  function hiraToKata(str) {
    return str.replace(/[\u3041-\u3096]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0x60));
  }

  function normalizeText(str) {
    if (!str) return '';
    let s = String(str).normalize('NFKC').toLowerCase();
    s = hiraToKata(s);
    return s.replace(STRIP_RE, '');
  }

  // 同義語マップ構築
  const SYNONYM_MAP = new Map();
  for (const grp of SYNONYM_GROUPS) {
    const norms = grp.map((w) => ({ raw: w, norm: normalizeText(w) })).filter((x) => x.norm);
    for (const item of norms) {
      if (!SYNONYM_MAP.has(item.norm)) SYNONYM_MAP.set(item.norm, []);
      for (const other of norms) {
        if (other.norm !== item.norm) {
          SYNONYM_MAP.get(item.norm).push(other);
        }
      }
    }
  }

  function tokenizeQuery(rawQuery) {
    const cleaned = String(rawQuery || '').normalize('NFKC').trim();
    if (!cleaned) return [];
    const parts = cleaned.split(/[\s\u3000、。・/／()（）「」『』【】]+/).filter(Boolean);
    const out = [];
    const seen = new Set();
    for (const p of parts) {
      const n = normalizeText(p);
      if (n && !seen.has(n)) {
        seen.add(n);
        out.push({ raw: p, norm: n });
      }
    }
    return out;
  }

  function bigrams(normStr) {
    const s = normStr || '';
    if (s.length < 2) return s ? [s] : [];
    const out = [];
    for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
    return out;
  }

  class MRetSearchEngine {
    constructor(dataset) {
      this.categoryNodes = dataset.category_nodes || [];
      this.faqs = (dataset.faqs || []).map((f) => {
        const plainBody = (f.content || '').replace(IMAGE_TAG_RE, ' ');
        return {
          ...f,
          _plainBody: plainBody.replace(/\s+/g, ' ').trim(),
          _normTitle: normalizeText(f.title),
          _normCat: normalizeText(f.category),
          _normBody: normalizeText(plainBody),
        };
      });
      this.faqById = new Map(this.faqs.map((f) => [f.id, f]));
    }

    getCategoryLevels(parentPath) {
      const pp = (parentPath || '').trim();
      if (!pp) return this.categoryNodes.filter((n) => n.level === 1);
      return this.categoryNodes.filter((n) => n.parent_path === pp);
    }

    getFaqById(id) {
      return this.faqById.get(Number(id)) || null;
    }

    buildSnippet(doc, terms) {
      const text = doc._plainBody || '';
      if (!text) return '';
      if (!terms || !terms.length) return text.slice(0, 95);
      const lower = text.normalize('NFKC').toLowerCase();
      for (const t of terms) {
        const kw = t.raw.normalize('NFKC').toLowerCase();
        const idx = lower.indexOf(kw);
        if (idx >= 0) {
          const start = Math.max(0, idx - 24);
          const end = Math.min(text.length, idx + kw.length + 70);
          return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
        }
      }
      return text.slice(0, 95);
    }

    search({ q = '', device = '', category = '', hasAttachment = false, limit = 80, offset = 0 } = {}) {
      const terms = tokenizeQuery(q);
      const normDev = normalizeText(device);
      const catFilter = (category || '').trim();

      const expanded = terms.map((t) => ({
        ...t,
        synonyms: SYNONYM_MAP.get(t.norm) || [],
        grams: t.norm.length >= 3 ? bigrams(t.norm) : [],
      }));

      const hits = [];
      for (const doc of this.faqs) {
        if (hasAttachment && (!doc.attachments || !doc.attachments.length)) continue;
        if (catFilter && !(doc.category || '').includes(catFilter)) continue;
        if (normDev && !doc._normTitle.includes(normDev) && !doc._normCat.includes(normDev) && !doc._normBody.includes(normDev)) {
          continue;
        }

        if (!expanded.length) {
          hits.push({ doc, matchedCount: 0, score: 0, matched: [], related: [] });
          continue;
        }

        let score = 0;
        let matchedCount = 0;
        const matched = [];
        const related = [];

        for (const t of expanded) {
          const inTitle = doc._normTitle.includes(t.norm);
          const inCat = doc._normCat.includes(t.norm);
          const inBody = doc._normBody.includes(t.norm);

          if (inTitle || inCat || inBody) {
            matchedCount++;
            matched.push(t.raw);
            if (inTitle) score += 16;
            if (inCat) score += 6;
            if (inBody) score += 4;
            continue;
          }

          // 同義語展開チェック
          let synHit = null;
          for (const syn of t.synonyms) {
            if (doc._normTitle.includes(syn.norm) || doc._normBody.includes(syn.norm)) {
              synHit = syn.raw;
              score += doc._normTitle.includes(syn.norm) ? 9 : 3;
              break;
            }
          }
          if (synHit) {
            matchedCount++;
            related.push(synHit);
            continue;
          }

          // 2-gram 曖昧一致（タイプミス・語順揺れ救済）
          if (t.grams.length >= 2) {
            let gHit = 0;
            for (const g of t.grams) {
              if (doc._normTitle.includes(g) || doc._normBody.includes(g)) gHit++;
            }
            const ratio = gHit / t.grams.length;
            if (ratio >= 0.75) {
              matchedCount += 0.6;
              score += ratio * 3;
              related.push(t.raw);
            }
          }
        }

        if (matchedCount > 0) {
          hits.push({ doc, matchedCount, score, matched, related });
        }
      }

      if (expanded.length) {
        hits.sort((a, b) =>
          b.matchedCount !== a.matchedCount
            ? b.matchedCount - a.matchedCount
            : b.score !== a.score
            ? b.score - a.score
            : a.doc.id - b.doc.id
        );
      }

      const paged = hits.slice(offset, offset + limit).map((h) => ({
        id: h.doc.id,
        faq_no: h.doc.faq_no,
        title: h.doc.title,
        category: h.doc.category,
        snippet: this.buildSnippet(h.doc, terms),
        attachment_count: (h.doc.attachments || []).length,
        attachments: h.doc.attachments || [],
        has_images: (h.doc.images || []).length > 0,
        matched_terms: h.matched,
        related_terms: h.related,
        score: Math.round(h.score * 10) / 10,
      }));

      return {
        total: hits.length,
        count: paged.length,
        offset,
        limit,
        results: paged,
      };
    }
  }

  window.MRetSearchEngine = MRetSearchEngine;
})();
