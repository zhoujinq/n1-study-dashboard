import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadStaticEnv() {
  const store = new Map();
  const windowObj = {
    fetch: async () => new Response('native', { status: 200 }),
  };
  const sandbox = {
    window: windowObj,
    location: { href: 'https://zhoujinq.github.io/n1-study-dashboard/', origin: 'https://zhoujinq.github.io' },
    URL,
    Response,
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k),
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'static-data.js'), 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'static-api.js'), 'utf8'), sandbox);
  return { window: windowObj, store };
}

test('static-api persists valid progress and merges via applyOnlineProgress', async () => {
  const { window } = loadStaticEnv();
  const saveRes = await window.fetch('/api/progress', {
    method: 'POST',
    body: JSON.stringify({ date: '2026-12-05', entry: { textbook: true, minutes: 60 } }),
  });
  assert.equal(saveRes.status, 200);
  const merged = window.applyOnlineProgress({ days: { '2026-09-15': { textbook: true } } });
  assert.equal(merged.days['2026-12-05'].minutes, 60);
  assert.equal(merged.days['2026-09-15'].textbook, true);
});

test('static-api rejects empty date or invalid entry with HTTP 400', async () => {
  const { window } = loadStaticEnv();
  const r1 = await window.fetch('/api/progress', {
    method: 'POST',
    body: JSON.stringify({ date: '   ', entry: { textbook: true } }),
  });
  assert.equal(r1.status, 400);
  const r2 = await window.fetch('/api/progress', {
    method: 'POST',
    body: JSON.stringify({ date: '2026-12-05', entry: [] }),
  });
  assert.equal(r2.status, 400);
});

test('static-api serves static vocab/paper catalog and guards unknown paper sets', async () => {
  const { window } = loadStaticEnv();
  const vocabRes = await window.fetch('/api/vocab/state');
  assert.equal(vocabRes.status, 200);
  const vocab = await vocabRes.json();
  assert.equal(vocab.session.questions.length, 5);

  const catRes = await window.fetch('/api/papers/catalog');
  assert.equal(catRes.status, 200);
  const missingPaper = await window.fetch('/api/papers/state?set=non-existent');
  assert.equal(missingPaper.status, 503);
});
