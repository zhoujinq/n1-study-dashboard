import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'n1-github-progress-v1';
const UNDO = KEY + '-import-undo';
const BACKUPS = [1, 2, 3].map(n => KEY + '-corrupt-' + n);

function setup(initial) {
  const store = new Map();
  if (initial !== undefined) store.set(KEY, initial);
  const faults = { read: new Set(), write: new Set(), silentWrite: new Set() };
  let chain = Promise.resolve();
  const lockNames = [];
  const window = {
    fetch: async () => new Response('native'),
    navigator: {
      locks: {
        request(name, action) {
          lockNames.push(name);
          const run = chain.then(action);
          chain = run.catch(() => {});
          return run;
        }
      }
    }
  };
  const sandbox = {
    window, URL, Response,
    location: { href: 'http://127.0.0.1:8000/', origin: 'http://127.0.0.1:8000' },
    localStorage: {
      getItem(k) {
        if (faults.read.has(k)) throw new Error('read denied');
        return store.has(k) ? store.get(k) : null;
      },
      setItem(k, v) {
        if (faults.write.has(k)) throw new Error('QuotaExceededError');
        if (faults.silentWrite.has(k)) return;
        store.set(k, String(v));
      },
      removeItem(k) {
        if (faults.write.has(k)) throw new Error('QuotaExceededError');
        store.delete(k);
      }
    }
  };
  vm.createContext(sandbox);
  for (const file of ['static-data.js', 'static-api.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox);
  }
  const save = (date = '2026-12-05', entry = { summary: '其他标签页保存' }) =>
    window.fetch('/api/progress', { method: 'POST', body: JSON.stringify({ date, entry }) });
  return { api: window.progressRecovery, store, faults, save, lockNames };
}

const incoming = JSON.stringify({
  '2026-12-01': { summary: '导入内容', textbook: true },
  '2026-12-02': { minutes: 30 }
});

async function undo(env, confirm = () => true, token = env.api.list().undo?.token) {
  assert.equal(typeof env.api.undoImportAsync, 'function', '应提供撤销上次导入');
  return env.api.undoImportAsync(token, confirm);
}

test('撤销上次导入会原样恢复导入前进度，并保留撤销前的内容', async () => {
  const original = JSON.stringify({ '2026-12-01': { summary: '原内容', note: '旧备注' } }, null, 2);
  for (const initial of [undefined, '{}', '{broken', original]) {
    for (const accept of [false, true]) {
      const env = setup(initial);
      await env.api.restoreAsync(incoming, () => accept);
      const imported = env.store.get(KEY);
      const backups = BACKUPS.map(k => env.store.get(k));
      assert.equal(env.api.list().undo?.available, true);
      await undo(env);
      assert.equal(env.store.has(KEY) ? env.store.get(KEY) : undefined, initial);
      const state = env.api.list().undo;
      assert.equal(state.available, false);
      assert.equal(state.retained, imported);
      assert.deepEqual(BACKUPS.map(k => env.store.get(k)), backups);
      await assert.rejects(undo(env));
      assert.deepEqual([...new Set(env.lockNames)], [KEY + '-write']);
    }
  }
});

test('撤销使用独立快照，不占用备份名额，也不绕过备份上限', async () => {
  const original = JSON.stringify({ '2026-12-01': { summary: '原内容' } });
  const env = setup(original);
  BACKUPS.forEach((k, i) => env.store.set(k, '旧备份 ' + i));
  await assert.rejects(env.api.restoreAsync(incoming, () => true), /备份已满/);
  assert.equal(env.store.get(KEY), original);
  assert.equal(env.store.has(UNDO), false);

  await env.api.restoreAsync(incoming, () => false);
  await undo(env);
  assert.equal(env.store.get(KEY), original);
  assert.deepEqual(BACKUPS.map(k => env.store.get(k)), ['旧备份 0', '旧备份 1', '旧备份 2']);

  env.store.set(BACKUPS[2], original);
  await env.api.restoreAsync(incoming, () => true);
  await undo(env);
  assert.deepEqual(BACKUPS.map(k => env.store.get(k)), ['旧备份 0', '旧备份 1', original]);
});

test('无效导入和没有变化的导入保留上一次导入的撤销记录', async () => {
  const env = setup();
  await env.api.restoreAsync(incoming);
  const snapshot = env.store.get(UNDO);
  assert.equal(typeof snapshot, 'string');
  await assert.rejects(env.api.restoreAsync('not json'));
  await env.api.restoreAsync(incoming, () => true);
  const conflicting = JSON.stringify({ '2026-12-02': { minutes: 40 } });
  await env.api.restoreAsync(conflicting, () => false);
  assert.equal(env.store.get(UNDO), snapshot);

  const beforeSecond = env.store.get(KEY);
  await env.api.restoreAsync(JSON.stringify({ '2026-12-03': { summary: '第二次导入' } }));
  await undo(env);
  assert.equal(env.store.get(KEY), beforeSecond);
});

test('导入或撤销时快照写入失败，不改动当前进度', async () => {
  const original = JSON.stringify({ '2026-12-01': { summary: '原内容' } });
  for (const kind of ['read', 'write', 'silentWrite']) {
    const env = setup(original);
    env.faults[kind].add(UNDO);
    await assert.rejects(env.api.restoreAsync(incoming, () => false), /撤销/, kind);
    assert.equal(env.store.get(KEY), original);
  }

  const failedImport = setup(original);
  await failedImport.api.restoreAsync(JSON.stringify({ '2026-12-04': { summary: '第一次' } }));
  const previous = failedImport.store.get(UNDO);
  const first = failedImport.store.get(KEY);
  failedImport.faults.write.add(KEY);
  await assert.rejects(failedImport.api.restoreAsync(incoming, () => false));
  assert.equal(failedImport.store.get(KEY), first);
  assert.equal(failedImport.store.get(UNDO), previous);
  failedImport.faults.write.clear();

  for (const [kind, key] of [['write', UNDO], ['silentWrite', UNDO], ['read', UNDO], ['write', KEY], ['read', KEY]]) {
    const env = setup(original);
    await env.api.restoreAsync(incoming, () => true);
    const imported = env.store.get(KEY);
    const snapshot = env.store.get(UNDO);
    assert.equal(typeof snapshot, 'string');
    env.faults[kind].add(key);
    await assert.rejects(env.api.undoImportAsync(snapshot, () => true));
    assert.equal(env.store.get(KEY), imported);
    env.faults[kind].clear();
    assert.equal(env.store.get(UNDO), snapshot);
    await undo(env);
    assert.equal(env.store.get(KEY), original);
  }
});

test('撤销确认期间其他标签页保存或导入，不覆盖其他标签页的进度', async () => {
  const changes = [
    env => env.save(),
    env => env.api.restoreAsync(JSON.stringify({ '2026-12-03': { summary: '其他标签页导入' } })),
    async env => { await undo(env); await env.api.restoreAsync(incoming); }
  ];
  for (const change of changes) {
    const env = setup();
    assert.equal(typeof env.api.undoImportAsync, 'function', '应提供撤销上次导入');
    await env.api.restoreAsync(incoming);
    let expected;
    await assert.rejects(undo(env, async () => {
      await change(env);
      expected = [...env.store];
      return true;
    }));
    assert.deepEqual([...env.store], expected);
  }

  const env = setup();
  await env.api.restoreAsync(incoming);
  const snapshot = [...env.store];
  assert.equal(await undo(env, () => false), false);
  assert.deepEqual([...env.store], snapshot);

  await env.save();
  const later = env.store.get(KEY);
  assert.equal(env.api.list().undo.available, false);
  await assert.rejects(undo(env));
  assert.equal(env.store.get(KEY), later);

  const broken = setup();
  broken.store.set(UNDO, '{bad');
  assert.equal(broken.api.list().undo.available, false);
  broken.store.set(KEY, '{}');
  await assert.rejects(undo(broken));
  assert.equal(broken.store.get(KEY), '{}');
});
