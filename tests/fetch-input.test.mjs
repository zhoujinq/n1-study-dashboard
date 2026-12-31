import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'https://zhoujinq.github.io';
const BASE = 'https://zhoujinq.github.io/n1-study-dashboard/';

function loadStaticEnv() {
  const store = new Map();
  const nativeCalls = [];
  const windowObj = {
    fetch: async (input) => {
      nativeCalls.push(String(input));
      return new Response('native', { status: 599 });
    },
  };
  const sandbox = {
    window: windowObj,
    location: { href: BASE, origin: ORIGIN },
    URL,
    Request,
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
  return { window: windowObj, store, nativeCalls };
}

test('string fetch to the static vocab API still returns the in-browser payload', async () => {
  const { window, nativeCalls } = loadStaticEnv();
  const res = await window.fetch('/api/vocab/state');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(typeof body, 'object');
  assert.equal(nativeCalls.length, 0);
});

test('URL object fetch reaches the static vocab API instead of the network', async () => {
  const { window, nativeCalls } = loadStaticEnv();
  const res = await window.fetch(new URL(ORIGIN + '/api/vocab/state'));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body && typeof body === 'object');
  assert.equal(nativeCalls.length, 0);
});

test('Request object fetch reaches the static vocab API instead of the network', async () => {
  const { window, nativeCalls } = loadStaticEnv();
  const res = await window.fetch(new Request(ORIGIN + '/api/vocab/state'));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body && typeof body === 'object');
  assert.equal(nativeCalls.length, 0);
});

test('Request POST saves progress when the second argument does not repeat the method', async () => {
  const { window, nativeCalls } = loadStaticEnv();
  const res = await window.fetch(new Request(ORIGIN + '/api/progress', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ date: '2026-12-05', entry: { textbook: true, minutes: 45 } }),
  }));
  assert.equal(res.status, 200);
  const saved = await res.json();
  assert.equal(saved.saved, true);
  const merged = window.applyOnlineProgress({ days: {} });
  assert.equal(merged.days['2026-12-05'].minutes, 45);
  assert.equal(nativeCalls.length, 0);
});

test('explicit init method still overrides the Request method', async () => {
  const { window } = loadStaticEnv();
  const res = await window.fetch(new Request(ORIGIN + '/api/progress', {
    method: 'POST',
    body: JSON.stringify({ date: '2026-12-05', entry: { textbook: true, minutes: 12 } }),
  }), { method: 'GET' });
  assert.notEqual(res.status, 200);
  const merged = window.applyOnlineProgress({ days: {} });
  assert.equal(merged.days['2026-12-05'], undefined);
});
