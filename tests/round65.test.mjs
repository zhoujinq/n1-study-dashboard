import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.md': 'text/markdown; charset=utf-8' };

function serveDir(dir) {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      const filePath = path.join(dir, urlPath === '/' ? 'index.html' : urlPath);
      if (!filePath.startsWith(dir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) { res.writeHead(404); res.end('Not found'); return; }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

async function withPage(fn) {
  const { server, port } = await serveDir(ROOT);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'n1-r65-'));
  const chrome = spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0', '--user-data-dir=' + profileDir, 'about:blank'], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('Chrome timeout')), 15000);
      chrome.stderr.on('data', chunk => { buf += chunk.toString(); const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (m) { clearTimeout(timer); resolve(m[1]); } });
    });
    const ws = new WebSocket(wsUrl);
    await new Promise(r => ws.addEventListener('open', r, { once: true }));
    let seq = 0; const pending = new Map(); const pageErrors = [];
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
      if (msg.method === 'Runtime.exceptionThrown') pageErrors.push(msg.params.exceptionDetails?.text || 'exception');
    });
    const send = (method, params = {}, sessionId) => new Promise(resolve => { const id = ++seq; pending.set(id, resolve); ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params })); });
    const { result: { targetInfos } } = await send('Target.getTargets');
    const pageTarget = targetInfos.find(t => t.type === 'page');
    const { result: { sessionId } } = await send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });
    await send('Page.enable', {}, sessionId);
    await send('Runtime.enable', {}, sessionId);
    const evalJs = async expression => {
      const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (res.result?.exceptionDetails) throw new Error(JSON.stringify(res.result.exceptionDetails));
      return res.result?.result?.value;
    };
    const open = async (query = '', width = 1280) => {
      await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 }, sessionId);
      await send('Page.navigate', { url: 'http://127.0.0.1:' + port + '/' + query }, sessionId);
      await new Promise(r => setTimeout(r, 1200));
    };
    await fn({ open, evalJs, pageErrors });
    ws.close();
  } finally {
    chrome.kill('SIGKILL');
    await new Promise(r => setTimeout(r, 150));
    fs.rmSync(profileDir, { recursive: true, force: true });
    server.close();
  }
}


const STORE = 'n1-github-progress-v1';
const daySnap = `(() => ({ title: document.getElementById('title').textContent, overall: document.getElementById('overall').textContent, status: document.getElementById('status').textContent, checked: ['textbook','vocabulary','listening','reading'].filter(k => document.getElementById('done-' + k)?.checked), summary: document.getElementById('summary').value, issues: document.getElementById('issues').value, listeningFirst: document.getElementById('listeningFirst').value, quiz: document.getElementById('quizHeading').textContent }))()`;

test('本地记录字段类型损坏时页面仍能渲染，不把字符串 "false" 算作完成', { skip: !fs.existsSync(CHROME) }, async () => {
  await withPage(async ({ open, evalJs, pageErrors }) => {
    await open();
    const baseline = await evalJs(daySnap);
    await evalJs(`localStorage.setItem('${STORE}', JSON.stringify({ '2026-12-05': { textbook: 'false', vocabulary: 1, listening: true, reading: 'yes', scores: 7, note: { x: 1 }, summary: ['a'], savedAt: 'not-a-date', minutes: 30 } }))`);
    await open();
    const s = await evalJs(daySnap);
    assert.deepEqual(pageErrors, []);
    assert.match(s.title, /^2026-12-05/);
    assert.doesNotMatch(s.overall, /加载失败/);
    assert.deepEqual(s.checked, ['listening']);
    assert.equal(s.summary, '');
    assert.equal(s.issues, '');
    assert.equal(s.listeningFirst, '');
    assert.equal(s.status.includes('Invalid Date'), false);
    assert.match(s.status, /尚未保存/);
    assert.ok(s.quiz.length > 0);
    const total = Number(s.overall.match(/已完成 (\d+)/)[1]);
    const base = Number(baseline.overall.match(/已完成 (\d+)/)[1]);
    assert.ok(total <= base + 1, 'only the real boolean should count: ' + s.overall + ' vs ' + baseline.overall);
  });
});

test('旧版文本字段仍能回填，保存后重新打开内容不变', { skip: !fs.existsSync(CHROME) }, async () => {
  await withPage(async ({ open, evalJs, pageErrors }) => {
    await open();
    await evalJs(`localStorage.setItem('${STORE}', JSON.stringify({ '2026-12-05': { textbook: true, scores: '听力 首做 1/2，重做 2/2', note: '旧问题', savedAt: '2026-12-05T13:00:00.000Z' } }))`);
    await open();
    const s = await evalJs(daySnap);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(s.checked, ['textbook']);
    assert.equal(s.listeningFirst, '1/2');
    assert.equal(s.issues, '旧问题');
    assert.match(s.status, /^上次保存/);
    await evalJs(`document.getElementById('summary').value = '复盘'; document.getElementById('save').click()`);
    await new Promise(r => setTimeout(r, 300));
    await open();
    const again = await evalJs(daySnap);
    assert.equal(again.summary, '复盘');
    assert.equal(again.listeningFirst, '1/2');
    assert.deepEqual(again.checked, ['textbook']);
  });
});
