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

  const UNDO_KEY = STORAGE_KEY + '-import-undo';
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
  function parseUndo(raw) {
    if (raw === null) return null;
    const value = JSON.parse(raw);
    if (!isPlainObject(value) || !['imported', 'undone'].includes(value.phase) ||
        !(value.before === null || typeof value.before === 'string') || typeof value.after !== 'string') {
      throw new Error('invalid undo record');
    }
    return value;
  }

  function restoreUndoRecord(previous) {
    try {
      if (previous === null) localStorage.removeItem(UNDO_KEY);
      else localStorage.setItem(UNDO_KEY, previous);
    } catch {
      // 当前进度未改变；残留记录不会导致主进度丢失。
    }
  }

  // 只保留最近一次导入的撤销记录，独立于最多 3 份的备份。
  function writeImport(current, entries, forceBackup = false) {
    const serialized = JSON.stringify(entries);
    if (current.damaged || forceBackup) preserveCorrupted(current.raw);
    let previous;
    try {
      previous = localStorage.getItem(UNDO_KEY);
    } catch {
      throw new StorageError('无法读取撤销记录，当前进度未改动。');
    }
    try {
      const snapshot = JSON.stringify({
        id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2),
        phase: 'imported',
        before: current.raw,
        after: serialized
      });
      localStorage.setItem(UNDO_KEY, snapshot);
      if (localStorage.getItem(UNDO_KEY) !== snapshot) throw new Error('snapshot mismatch');
    } catch {
      restoreUndoRecord(previous);
      throw new StorageError('无法保存撤销用的进度快照，当前进度未改动。');
    }
    try {
      localStorage.setItem(STORAGE_KEY, serialized);
    } catch (error) {
      try {
        if (localStorage.getItem(STORAGE_KEY) === current.raw) restoreUndoRecord(previous);
      } catch {
        // 无法确认当前进度时，保留已写入的快照。
      }
      throw error;
    }
  }

  function describeUndo() {
    let raw;
    try {
      raw = localStorage.getItem(UNDO_KEY);
      if (raw === null) return null;
      const record = parseUndo(raw);
      let current = null;
      let readable = true;
      try {
        current = localStorage.getItem(STORAGE_KEY);
      } catch {
        readable = false;
      }
      return {
        token: raw,
        phase: record.phase,
        available: record.phase === 'imported' && readable && current === record.after,
        before: record.before,
        retained: record.phase === 'undone' ? record.after : null,
        error: false
      };
    } catch {
      return { token: raw === undefined ? null : raw, available: false, error: true, before: null, retained: null };
    }
  }

  // 不支持 Web Locks 时，通过浏览器进程传递消息，等待其他标签页的存储更新。
  function synchronizeStorage() {
    return new Promise(resolve => {
      if (typeof window.BroadcastChannel !== 'function') {
        window.setTimeout(resolve, 0);
        return;
      }
      const name = STORAGE_KEY + '-sync-' + Date.now() + '-' + Math.random();
      const sender = new window.BroadcastChannel(name);
      const receiver = new window.BroadcastChannel(name);
      receiver.onmessage = () => {
        sender.close();
        receiver.close();
        resolve();
      };
      sender.postMessage('sync');
    });
  }

  // 保存、导入和删除备份共用同一把跨标签页锁；等待用户确认时不持有锁。
  function withStorageLock(action) {
    const locks = window.navigator && window.navigator.locks;
    if (locks && typeof locks.request === 'function') {
      return locks.request(STORAGE_KEY + '-write', action);
    }
    return action();
  }

  function parseImported(text) {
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

    return imported;
  }

  function planRestore(imported) {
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
    return { current, entries, restored, conflicts };
  }

  function commitRestore(plan, imported, accepted, approvedDates = []) {
    const { current, entries, restored, conflicts } = plan;
    const replaced = accepted ? conflicts.filter(date => approvedDates.includes(date)) : [];
    if (replaced.length) {
      for (const date of replaced) entries[date] = imported.entries[date];
      writeImport(current, entries, true);
      const result = {
        restored: restored.filter(date => !replaced.includes(date)),
        conflicts: conflicts.filter(date => !replaced.includes(date)),
        replaced
      };
      if (current.damaged) result.backupDamaged = true;
      return result;
    }
    if (restored.length) writeImport(current, entries);
    return { restored, conflicts };
  }

  function removeBackup(key, expected) {
    if (!BACKUP_KEYS.includes(key)) throw new StorageError('无法删除这份备份。');
    if (localStorage.getItem(key) !== expected) throw new StorageError('备份已变化，请刷新后重试。');
    localStorage.removeItem(key);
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
        return { items, unavailable, currentDamaged: current.damaged, limit: BACKUP_KEYS.length, undo: describeUndo() };
      } catch {
        return { items, unavailable: true, currentDamaged: false, limit: BACKUP_KEYS.length, undo: describeUndo() };
      }
    },

    restore(text, confirmReplace) {
      const imported = parseImported(text);
      const plan = planRestore(imported);
      if (plan.conflicts.length && typeof confirmReplace === 'function') {
        const approvedDates = [...plan.conflicts];
        const accepted = confirmReplace([...approvedDates]) === true;
        // 确认或取消后都从最新存储重新计算，避免覆盖期间保存的进度。
        return commitRestore(planRestore(imported), imported, accepted, approvedDates);
      }
      return commitRestore(plan, imported, false);
    },

    async restoreAsync(text, confirmReplace, beforeCommit = () => {}) {
      const imported = parseImported(text);
      let approvedDates = [];
      const first = await withStorageLock(() => {
        beforeCommit();
        const plan = planRestore(imported);
        if (plan.conflicts.length && typeof confirmReplace === 'function') {
          approvedDates = [...plan.conflicts];
          return null;
        }
        return { result: commitRestore(plan, imported, false) };
      });
      if (first) return first.result;

      const accepted = (await confirmReplace([...approvedDates])) === true;
      // 确认结束后再获取存储锁，并在锁内重新读取最新进度。
      if (!(window.navigator && window.navigator.locks)) await synchronizeStorage();
      return withStorageLock(() => {
        beforeCommit();
        return commitRestore(planRestore(imported), imported, accepted, approvedDates);
      });
    },

    async undoImportAsync(token, confirm, beforeCommit = () => {}) {
      const sync = async () => {
        if (!(window.navigator && window.navigator.locks)) await synchronizeStorage();
      };
      const checked = () => {
        beforeCommit();
        let raw, record, current;
        try {
          raw = localStorage.getItem(UNDO_KEY);
          record = parseUndo(raw);
          current = localStorage.getItem(STORAGE_KEY);
        } catch {
          throw new StorageError('无法读取学习进度或撤销记录，当前进度未改动。');
        }
        if (!record || raw !== token || record.phase !== 'imported') {
          throw new StorageError('撤销记录已变化或不存在，当前进度未改动。');
        }
        if (current !== record.after) {
          throw new StorageError('导入后学习进度已发生变化，无法直接撤销，当前进度未改动。');
        }
        return record;
      };

      await sync();
      await withStorageLock(checked);
      if (typeof confirm !== 'function' || (await confirm()) !== true) return false;
      await sync();
      return withStorageLock(() => {
        const record = checked();
        try {
          // 撤销前，在同一条记录中保留当前进度。
          const retained = JSON.stringify(Object.assign({}, record, { phase: 'undone' }));
          localStorage.setItem(UNDO_KEY, retained);
          if (localStorage.getItem(UNDO_KEY) !== retained) throw new Error('snapshot mismatch');
        } catch {
          restoreUndoRecord(token);
          throw new StorageError('无法保留当前学习进度，未撤销导入。');
        }
        try {
          if (record.before === null) localStorage.removeItem(STORAGE_KEY);
          else localStorage.setItem(STORAGE_KEY, record.before);
        } catch (error) {
          try {
            if (localStorage.getItem(STORAGE_KEY) === record.after) restoreUndoRecord(token);
          } catch {
            // 无法确认当前进度时保留撤销前的内容。
          }
          throw error;
        }
        return true;
      });
    },

    async clearUndoAsync(token) {
      if (!(window.navigator && window.navigator.locks)) await synchronizeStorage();
      return withStorageLock(() => {
        if (token === null || localStorage.getItem(UNDO_KEY) !== token) {
          throw new StorageError('撤销记录已变化，请刷新后重试。');
        }
        localStorage.removeItem(UNDO_KEY);
      });
    },

    remove(key, expected) {
      removeBackup(key, expected);
    },

    async removeAsync(key, expected) {
      if (!(window.navigator && window.navigator.locks)) await synchronizeStorage();
      return withStorageLock(() => removeBackup(key, expected));
    }
  };

  window.applyOnlineProgress = function applyOnlineProgress(original) {
    const merged = clone(original);
    merged.days = Object.assign({}, merged.days || {}, readOverrides());
    return merged;
  };

  function requestAddress(input) {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.href;
    if (input && typeof input.url === 'string') return input.url;
    if (input && typeof input.href === 'string') return input.href;
    return String(input);
  }

  window.fetch = async function staticFetch(input, init = {}) {
    const raw = requestAddress(input);
    const url = new URL(raw, location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) {
      return nativeFetch(input, init);
    }

    const path = url.pathname;
    const requestMethod = input && typeof input === 'object' && typeof input.method === 'string' ? input.method : 'GET';
    const method = String(init.method || requestMethod || 'GET').toUpperCase();
    const previewOnly = () => json({
      error: '在线预览版不保存此练习，请在本地看板完成；本日进度可保存在当前浏览器。'
    }, 503);

    if (path === '/api/progress' && method === 'POST') {
      try {
        let bodyText = init.body;
        if (bodyText == null && input && typeof input === 'object' && typeof input.text === 'function') {
          bodyText = await input.text();
        }
        const payload = JSON.parse(bodyText || '{}');
        if (!payload || typeof payload.date !== 'string' || !validDateKey(payload.date.trim()) || !isPlainObject(payload.entry)) {
          return json({ error: '进度格式无效' }, 400);
        }
        await withStorageLock(() => {
          const current = inspectStorage();
          current.entries[payload.date.trim()] = cleanEntry(payload.entry);
          writeOverrides(current, current.entries);
        });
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
