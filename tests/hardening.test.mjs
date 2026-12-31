import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadStaticEnv(initial = {}) {
  const store = new Map(Object.entries(initial));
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

const published = { days: { '2026-09-15': { textbook: true, vocabulary: true, listening: true, reading: true, minutes: 60 } } };

test('损坏的 localStorage 不会覆盖已发布进度，也不会留下非对象日期记录', () => {
  const cases = [
    '{not json',
    '[]',
    'null',
    JSON.stringify({ '2026-09-15': null }),
    JSON.stringify({ '2026-09-15': 'oops' }),
    JSON.stringify({ '2026-09-15': ['x'] }),
  ];
  for (const raw of cases) {
    const { window } = loadStaticEnv({ 'n1-github-progress-v1': raw });
    const merged = window.applyOnlineProgress(published);
    assert.equal(merged.days['2026-09-15'].textbook, true, raw);
    assert.equal(typeof merged.days['2026-09-15'], 'object');
  }
});

test('计划范围外的日期和危险键不会并入进度', () => {
  const raw = JSON.stringify({
    '2099-01-01': { textbook: true, vocabulary: true, listening: true, reading: true },
    '2026-09-14': { textbook: true },
    '2026-12-06': { textbook: true },
    '__proto__': { polluted: true },
    '2026-10-01': { textbook: true, minutes: -8 },
  });
  const { window } = loadStaticEnv({ 'n1-github-progress-v1': raw });
  const merged = window.applyOnlineProgress(published);
  assert.equal(merged.days['2099-01-01'], undefined);
  assert.equal(merged.days['2026-09-14'], undefined);
  assert.equal(merged.days['2026-12-06'], undefined);
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(merged.days['2026-10-01'].minutes, 0);
  assert.equal(merged.days['2026-09-15'].minutes, 60);
});

test('保存进度时拒绝范围外日期，并把用时限制在 0 到 1440', async () => {
  const { window, store } = loadStaticEnv();
  const bad = await window.fetch('/api/progress', {
    method: 'POST',
    body: JSON.stringify({ date: '2026-12-06', entry: { minutes: 10 } }),
  });
  assert.equal(bad.status, 400);

  const ok = await window.fetch('/api/progress', {
    method: 'POST',
    body: JSON.stringify({ date: '2026-10-02', entry: { minutes: 5000, textbook: true } }),
  });
  assert.equal(ok.status, 200);
  const saved = JSON.parse(store.get('n1-github-progress-v1'));
  assert.equal(saved['2026-10-02'].minutes, 1440);

  const neg = await window.fetch('/api/progress', {
    method: 'POST',
    body: JSON.stringify({ date: '2026-10-03', entry: { minutes: -3 } }),
  });
  assert.equal(neg.status, 200);
  assert.equal(JSON.parse(store.get('n1-github-progress-v1'))['2026-10-03'].minutes, 0);
});

test('公开文件不含本机绝对路径，计划 Markdown 不再链接未公开资源', () => {
  const plan = fs.readFileSync(path.join(ROOT, 'plan.json'), 'utf8');
  assert.equal(plan.includes('私人资料'), false);
  assert.equal(/[A-Za-z]:\\/.test(plan), false);
  assert.equal(plan.includes('z-library'), false);

  const mdName = fs.readdirSync(ROOT).find(name => name.endsWith('.md') && name !== 'README.md' && name !== 'CHANGELOG.md');
  const md = fs.readFileSync(path.join(ROOT, mdName), 'utf8');
  const links = [...md.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)].map(m => m[1]);
  assert.ok(links.length >= 3);
  for (const url of links) {
    assert.match(url, /^https:\/\//);
  }
  assert.equal(md.includes('](resources/'), false);
});

test('例句注音只保留 ruby 和 rt 标签', () => {
  const quiz = fs.readFileSync(path.join(ROOT, 'quiz.js'), 'utf8');
  const match = quiz.match(/const vesc=[\s\S]*?const safeRuby=[^\n]+/);
  assert.ok(match, '缺少注音清理函数');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(match[0] + '\nthis.safeRuby = safeRuby;', sandbox);
  const cleaned = sandbox.safeRuby('<ruby>糸<rt>いと</rt></ruby><img src=x onerror=alert(1)>');
  assert.equal(cleaned.includes('<ruby>'), true);
  assert.equal(cleaned.includes('<rt>'), true);
  assert.equal(cleaned.includes('<img'), false);
  assert.equal(cleaned.includes('&lt;img'), true);
});
