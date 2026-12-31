import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'n1-github-progress-v1';
const BACKUPS = [1, 2, 3].map(n => KEY + '-corrupt-' + n);

function setup(initial) {
  const store = new Map();
  if (initial !== undefined) store.set(KEY, initial);
  const faults = { read: new Set(), write: new Set(), silentWrite: new Set() };
  const writes = [];
  const window = { fetch: async () => new Response('native') };
  const localStorage = {
    getItem(k) {
      if (faults.read.has(k)) throw new Error('read denied');
      return store.has(k) ? store.get(k) : null;
    },
    setItem(k, v) {
      if (faults.write.has(k)) throw new Error('QuotaExceededError');
      if (faults.silentWrite.has(k)) return;
      store.set(k, String(v));
      writes.push(k);
    },
    removeItem(k) { store.delete(k); },
  };
  const sandbox = {
    window, localStorage, URL, Response,
    location: { href: 'http://127.0.0.1:8000/', origin: 'http://127.0.0.1:8000' },
  };
  vm.createContext(sandbox);
  for (const file of ['static-data.js', 'static-api.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox);
  }
  const save = (date = '2026-12-05', entry = { minutes: 20, summary: '新记录' }) =>
    window.fetch('/api/progress', { method: 'POST', body: JSON.stringify({ date, entry }) });
  return { window, store, faults, writes, save };
}

test('保存前原样备份整体损坏的学习进度', async () => {
  for (const raw of ['{"2026-12-01":', '[]', 'null', '"text"', '', '  ']) {
    const env = setup(raw);
    env.window.applyOnlineProgress({ days: {} });
    assert.equal(env.store.get(KEY), raw);
    assert.deepEqual(env.writes, []);
    const response = await env.save();
    assert.equal(response.status, 200, raw);
    assert.equal(env.store.get(BACKUPS[0]), raw);
    assert.deepEqual(env.writes, [BACKUPS[0], KEY]);
    assert.equal(JSON.parse(env.store.get(KEY))['2026-12-05'].summary, '新记录');
  }
});

test('部分日期或字段损坏时，保存其他日期也会先备份原文', async () => {
  const damagedEntries = [
    { '2026-12-01': null },
    { '2026-12-01': { textbook: 'false' } },
    { '2026-12-01': { summary: ['保留这段内容'] } },
    { '2026-12-01': { savedAt: 'invalid' } },
    { '2026-12-01': { minutes: 2000 } },
    { '2026-12-06': { summary: '范围外日期' } },
    { '2026-12-05': { summary: 42 } },
  ];
  for (const damaged of damagedEntries) {
    const raw = JSON.stringify({ '2026-11-30': { minutes: 30 }, ...damaged }, null, 2);
    const env = setup(raw);
    assert.equal((await env.save()).status, 200, raw);
    assert.equal(env.store.get(BACKUPS[0]), raw);
    assert.equal(JSON.parse(env.store.get(KEY))['2026-11-30'].minutes, 30);
  }
});

test('正常进度和首次保存不创建备份', async () => {
  const valid = JSON.stringify({ '2026-12-01': { textbook: true, minutes: 10, summary: '旧记录', savedAt: '2026-12-01T10:00:00Z' } });
  for (const initial of [undefined, '{}', valid]) {
    const env = setup(initial);
    assert.equal((await env.save()).status, 200);
    assert.deepEqual(env.writes, [KEY]);
    if (initial === valid) assert.equal(JSON.parse(env.store.get(KEY))['2026-12-01'].summary, '旧记录');
  }
});

test('读取学习进度失败时不覆盖原记录', async () => {
  for (const raw of ['{broken', JSON.stringify({ '2026-12-01': { summary: '旧记录' } })]) {
    const env = setup(raw);
    env.faults.read.add(KEY);
    const response = await env.save();
    assert.equal(response.status, 503);
    assert.equal(env.store.get(KEY), raw);
    assert.deepEqual(env.writes, []);
    env.faults.read.clear();
    assert.equal((await env.save()).status, 200);
  }
});

test('备份读取、写入或校验失败时不覆盖损坏进度', async () => {
  for (const fault of [
    { kind: 'write', key: BACKUPS[0] },
    { kind: 'read', key: BACKUPS[0] },
    { kind: 'read', key: BACKUPS[2] },
    { kind: 'silentWrite', key: BACKUPS[0] },
  ]) {
    const env = setup('{broken');
    env.faults[fault.kind].add(fault.key);
    const response = await env.save();
    assert.equal(response.status, 503, JSON.stringify({ ...fault }));
    assert.match((await response.json()).error, /备份/);
    assert.equal(env.store.get(KEY), '{broken');
    assert.deepEqual(env.writes, []);
  }
});

test('相同损坏内容只备份一次，最多保留三份且不自动删除旧备份', async () => {
  const env = setup('broken-1');
  env.faults.write.add(KEY);
  assert.equal((await env.save()).status, 503);
  assert.equal(env.store.get(KEY), 'broken-1');
  env.faults.write.clear();
  assert.equal((await env.save()).status, 200);
  assert.equal(env.store.get(BACKUPS[0]), 'broken-1');
  assert.equal(env.store.has(BACKUPS[1]), false);

  for (const n of [2, 3]) {
    env.store.set(KEY, 'broken-' + n);
    assert.equal((await env.save()).status, 200);
  }
  env.store.set(KEY, 'broken-4');
  const response = await env.save();
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /备份已满/);
  assert.equal(env.store.get(KEY), 'broken-4');
  assert.deepEqual(BACKUPS.map(k => env.store.get(k)), ['broken-1', 'broken-2', 'broken-3']);

  env.store.set(KEY, 'broken-2');
  assert.equal((await env.save()).status, 200);

  env.store.set(KEY, 'broken-4');
  env.window.progressRecovery.remove(BACKUPS[1], 'broken-2');
  assert.equal((await env.save()).status, 200);
  assert.deepEqual(BACKUPS.map(k => env.store.get(k)), ['broken-1', 'broken-4', 'broken-3']);
});

test('导入修复后的记录会补回缺失内容，并保留当前已保存的进度', async () => {
  const env = setup('{"2026-12-01":');
  await env.save('2026-12-05', { summary: '较新的记录' });
  const result = env.window.progressRecovery.restore(JSON.stringify({
    '2026-12-01': { summary: '恢复第一天', minutes: 40 },
    '2026-12-05': { summary: '旧记录', textbook: true },
  }));
  assert.deepEqual(JSON.parse(env.store.get(KEY)), {
    '2026-12-01': { summary: '恢复第一天', minutes: 40 },
    '2026-12-05': { summary: '较新的记录', textbook: true },
  });
  assert.deepEqual([...result.conflicts], ['2026-12-05']);
  assert.equal(env.store.get(BACKUPS[0]), '{"2026-12-01":');

  const exported = JSON.stringify({ version: 2, days: { '2026-12-02': { summary: '从导出文件恢复' } } });
  env.window.progressRecovery.restore(exported);
  assert.equal(JSON.parse(env.store.get(KEY))['2026-12-02'].summary, '从导出文件恢复');
});

test('导入无效文件或导入时存储失败，不改动原进度', () => {
  const current = '{broken';
  for (const text of ['not json', '[]', '{}', JSON.stringify({
    '2026-12-01': { summary: '有效' },
    '2026-12-02': { summary: 5 },
  })]) {
    const env = setup(current);
    assert.throws(() => env.window.progressRecovery.restore(text));
    assert.equal(env.store.get(KEY), current);
    assert.deepEqual(env.writes, []);
  }

  const valid = JSON.stringify({ '2026-12-01': { summary: '恢复' } });
  for (const [kind, key] of [['read', KEY], ['write', BACKUPS[0]], ['write', KEY]]) {
    const env = setup(current);
    env.faults[kind].add(key);
    assert.throws(() => env.window.progressRecovery.restore(valid));
    assert.equal(env.store.get(KEY), current);
  }
  const env = setup(current);
  env.window.progressRecovery.restore(valid);
  assert.equal(env.store.get(BACKUPS[0]), current);
  assert.equal(JSON.parse(env.store.get(KEY))['2026-12-01'].summary, '恢复');
});
