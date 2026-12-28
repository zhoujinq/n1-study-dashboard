/* GitHub Pages 静态预览适配层：仅本日进度写入当前浏览器，其余练习保持只读预览。 */
(() => {
  const nativeFetch = window.fetch.bind(window);
  const STORAGE_KEY = 'n1-github-progress-v1';
  const data = window.N1_STATIC_DATA;
  const clone = value => JSON.parse(JSON.stringify(value));
  const json = (value, status = 200) => new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });

  const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
  const RANGE_START = '2026-09-15';
  const RANGE_END = '2026-12-05';

  function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  function validDateKey(key) {
    return typeof key === 'string' && DATE_KEY.test(key) && key >= RANGE_START && key <= RANGE_END;
  }

  function cleanMinutes(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    return Math.min(1440, Math.max(0, n));
  }

  const DONE_KEYS = ['textbook', 'vocabulary', 'listening', 'reading'];
  const TEXT_KEYS = ['unfamiliarWords', 'listeningFirst', 'listeningRedo', 'readingFirst', 'readingRedo', 'issues', 'summary', 'override', 'words', 'note', 'scores'];

  // 浏览器里的记录可能被旧版本或手动编辑写坏：完成项只认 true，文本只认字符串，
  // 保存时间必须能解析，避免 "false" 被算作完成或非字符串让页面渲染中断。
  function cleanEntry(entry) {
    const copy = Object.assign({}, entry);
    if ('minutes' in copy) copy.minutes = cleanMinutes(copy.minutes);
    for (const key of DONE_KEYS) if (key in copy) copy[key] = copy[key] === true;
    for (const key of TEXT_KEYS) if (key in copy && typeof copy[key] !== 'string') delete copy[key];
    if ('savedAt' in copy && (typeof copy.savedAt !== 'string' || Number.isNaN(Date.parse(copy.savedAt)))) delete copy.savedAt;
    return copy;
  }

  function readOverrides() {
    try {
      const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      if (!isPlainObject(value)) return {};
      const clean = {};
      for (const [key, entry] of Object.entries(value)) {
        if (!validDateKey(key) || !isPlainObject(entry)) continue;
        clean[key] = cleanEntry(entry);
      }
      return clean;
    } catch {
      return {};
    }
  }

  window.applyOnlineProgress = function applyOnlineProgress(original) {
    const merged = clone(original);
    merged.days = Object.assign({}, merged.days || {}, readOverrides());
    return merged;
  };

  window.fetch = async function staticFetch(input, init = {}) {
    const raw = typeof input === 'string' ? input : input.url;
    const url = new URL(raw, location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) {
      return nativeFetch(input, init);
    }

    const path = url.pathname;
    const method = String(init.method || 'GET').toUpperCase();
    const previewOnly = () => json({
      error: '在线预览版不保存此练习，请在本地看板完成；本日进度可保存在当前浏览器。'
    }, 503);

    if (path === '/api/progress' && method === 'POST') {
      try {
        const payload = JSON.parse(init.body || '{}');
        if (!payload || typeof payload.date !== 'string' || !validDateKey(payload.date.trim()) || !isPlainObject(payload.entry)) {
          return json({ error: '进度格式无效' }, 400);
        }
        const overrides = readOverrides();
        overrides[payload.date.trim()] = cleanEntry(payload.entry);
        localStorage.setItem(STORAGE_KEY, JSON.stringify(overrides));
        return json({ saved: true });
      } catch {
        return json({ error: '当前浏览器无法保存，请使用“导出进度”备份。' }, 503);
      }
    }

    if (path === '/api/vocab/state' && method === 'GET') return json(clone(data.vocab));
    if (path === '/api/vocab/next' && method === 'POST') return json(clone(data.vocab));
    if (path === '/api/vocab/history' && method === 'GET') return json(clone(data.history));
    if (path === '/api/vocab/export' && method === 'GET') {
      return json({ preview: true, state: data.vocab, history: data.history });
    }
    if (path === '/api/papers/catalog' && method === 'GET') {
      const catalog = clone(data.paperCatalog);
      catalog.previewSetId = data.paper?.paper?.id || null;
      return json(catalog);
    }
    if (path === '/api/papers/state' && method === 'GET') {
      const requested = url.searchParams.get('set');
      if (requested === data.paper.paper.id) return json(clone(data.paper));
      return json({ error: '此考期仅在本地看板提供；在线预览保留当前考期首屏题目。' }, 503);
    }
    if (path === '/api/papers/notebook' && method === 'GET') {
      return json({ entries: [], reasons: data.paper.reasons || [] });
    }
    return previewOnly();
  };
})();
