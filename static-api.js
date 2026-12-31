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

  const BACKUP_KEYS = [1, 2, 3].map(index => STORAGE_KEY + '-corrupt-' + index);
  const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

  class StorageError extends Error {}

  function entryChanged(entry, cleaned) {
    const keys = Object.keys(entry);
    return keys.length !== Object.keys(cleaned).length ||
      keys.some(key => !hasOwn(cleaned, key) || !Object.is(entry[key], cleaned[key]));
  }

  function inspectRaw(raw) {
    const result = { raw, entries: {}, damaged: false, invalidKeys: [] };
    if (raw === null) return result;
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      result.damaged = true;
      return result;
    }
    if (!isPlainObject(value)) {
      result.damaged = true;
      return result;
    }
    for (const [key, entry] of Object.entries(value)) {
      if (!validDateKey(key) || !isPlainObject(entry)) {
        result.damaged = true;
        result.invalidKeys.push(key);
        continue;
      }
      const cleaned = cleanEntry(entry);
      if (entryChanged(entry, cleaned)) {
        result.damaged = true;
        result.invalidKeys.push(key);
      }
      result.entries[key] = cleaned;
    }
    return result;
  }

  function inspectStorage() {
    let raw;
    try {
      raw = localStorage.getItem(STORAGE_KEY);
    } catch {
      throw new StorageError('无法读取浏览器中的学习进度，原记录未覆盖。');
    }
    return inspectRaw(raw);
  }

  function readOverrides() {
    try {
      return inspectStorage().entries;
    } catch {
      return {};
    }
  }

  function preserveCorrupted(raw) {
    try {
      const backups = BACKUP_KEYS.map(key => localStorage.getItem(key));
      if (backups.includes(raw)) return;
      const free = backups.indexOf(null);
      if (free < 0) {
        throw new StorageError('学习进度的备份已满（最多 ' + BACKUP_KEYS.length + ' 份），原记录未覆盖。请下载并删除旧备份后重试。');
      }
      const key = BACKUP_KEYS[free];
      localStorage.setItem(key, raw);
      if (localStorage.getItem(key) !== raw) throw new Error('backup mismatch');
    } catch (error) {
      if (error instanceof StorageError) throw error;
      throw new StorageError('无法备份学习进度，原记录未覆盖。');
    }
  }

  function writeOverrides(current, entries, forceBackup = false) {
    const serialized = JSON.stringify(entries);
    if (current.damaged || forceBackup) preserveCorrupted(current.raw);
    localStorage.setItem(STORAGE_KEY, serialized);
  }

  window.progressRecovery = {
    list() {
      const items = [];
      let unavailable = false;
      for (const [index, key] of BACKUP_KEYS.entries()) {
        try {
          const raw = localStorage.getItem(key);
          if (raw !== null) items.push({ key, raw, label: '备份 ' + (index + 1), saved: true });
        } catch {
          unavailable = true;
        }
      }
      try {
        const current = inspectStorage();
        if (current.damaged && !items.some(item => item.raw === current.raw)) {
          items.unshift({ key: STORAGE_KEY, raw: current.raw, label: '当前已损坏的学习进度', saved: false });
        }
        return { items, unavailable, currentDamaged: current.damaged, limit: BACKUP_KEYS.length };
      } catch {
        return { items, unavailable: true, currentDamaged: false, limit: BACKUP_KEYS.length };
      }
    },

    restore(text, confirmReplace) {
      let value;
      try {
        value = JSON.parse(text);
      } catch {
        throw new StorageError('导入文件不是有效的 JSON，当前进度未改动。');
      }
      if (isPlainObject(value) && hasOwn(value, 'days')) value = value.days;
      const imported = inspectRaw(JSON.stringify(value === undefined ? null : value));
      if (imported.damaged || Object.keys(imported.entries).length === 0) {
        const dates = imported.invalidKeys.slice(0, 5).join('、');
        throw new StorageError('导入文件中没有可恢复的有效记录，或仍含无效内容' + (dates ? '（' + dates + '）' : '') + '。当前进度未改动。');
      }

      const current = inspectStorage();
      const entries = current.entries;
      const restored = [];
      const conflicts = [];
      for (const [date, incoming] of Object.entries(imported.entries)) {
        if (!hasOwn(entries, date)) {
          entries[date] = incoming;
          restored.push(date);
          continue;
        }
        let changed = false;
        let conflict = false;
        for (const [field, fieldValue] of Object.entries(incoming)) {
          if (!hasOwn(entries[date], field)) {
            Object.defineProperty(entries[date], field, {
              value: fieldValue, enumerable: true, writable: true, configurable: true
            });
            changed = true;
          } else if (JSON.stringify(entries[date][field]) !== JSON.stringify(fieldValue)) {
            conflict = true;
          }
        }
        if (changed) restored.push(date);
        if (conflict) conflicts.push(date);
      }
      if (conflicts.length && typeof confirmReplace === 'function' && confirmReplace([...conflicts]) === true) {
        if (inspectStorage().raw !== current.raw) {
          throw new StorageError('确认期间学习进度已变化，未导入文件。请重新导入。');
        }
        for (const date of conflicts) entries[date] = imported.entries[date];
        writeOverrides(current, entries, true);
        return { restored: restored.filter(date => !conflicts.includes(date)), conflicts: [], replaced: conflicts };
      }
      if (restored.length) writeOverrides(current, entries);
      return { restored, conflicts };
    },

    remove(key, expected) {
      if (!BACKUP_KEYS.includes(key)) throw new StorageError('无法删除这份备份。');
      if (localStorage.getItem(key) !== expected) throw new StorageError('备份已变化，请刷新后重试。');
      localStorage.removeItem(key);
    }
  };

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
        const current = inspectStorage();
        current.entries[payload.date.trim()] = cleanEntry(payload.entry);
        writeOverrides(current, current.entries);
        return json({ saved: true });
      } catch (error) {
        if (error instanceof StorageError) return json({ error: error.message }, 503);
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
