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
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'n1-r23-'));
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

const paperSnap = `(() => ({ select: document.getElementById('paperSelect').value, progress: document.getElementById('paperSetProgress').textContent, hidden: document.getElementById('paperWorkspace').hidden, notice: document.getElementById('paperNotice').textContent }))()`;

test('切换到在线未收录的考期后，考期下拉回到当前显示的套题', { skip: !fs.existsSync(CHROME) }, async () => {
  await withPage(async ({ open, evalJs, pageErrors }) => {
    await open();
    const before = await evalJs(paperSnap);
    assert.equal(before.select, 'n1-2026-07');
    await evalJs(`(() => { const s = document.getElementById('paperSelect'); s.value = 'n1-2025-12'; s.dispatchEvent(new Event('change')); })()`);
    await new Promise(r => setTimeout(r, 400));
    const after = await evalJs(paperSnap);
    assert.match(after.progress, /^2026年7月/);
    assert.equal(after.select, 'n1-2026-07');
    assert.match(after.notice, /仅在本地看板提供/);
    await evalJs(`document.getElementById('paperRefresh').click()`);
    await new Promise(r => setTimeout(r, 500));
    const refreshed = await evalJs(paperSnap);
    assert.equal(refreshed.select, 'n1-2026-07');
    assert.equal(refreshed.hidden, false);
    assert.deepEqual(pageErrors, []);
  });
});

test('链接或本地位置指向未收录考期时，仍打开在线预览保留的套题', { skip: !fs.existsSync(CHROME) }, async () => {
  await withPage(async ({ open, evalJs }) => {
    await open('?paper=n1-2025-12');
    const linked = await evalJs(paperSnap);
    assert.equal(linked.hidden, false);
    assert.equal(linked.select, 'n1-2026-07');
    assert.match(linked.progress, /^2026年7月/);

    await open();
    await evalJs(`localStorage.setItem('n1-paper-place', JSON.stringify({ setId: 'n1-2024-12', questionId: 'q3', index: 2 }))`);
    await open();
    const stored = await evalJs(paperSnap);
    assert.equal(stored.hidden, false);
    assert.match(stored.progress, /^2026年7月/);
  });
});

test('未公开正文且没有选项的题目不能提交，也不提示先选答案', { skip: !fs.existsSync(CHROME) }, async () => {
  await withPage(async ({ open, evalJs }) => {
    await open();
    const state = await evalJs(`(() => {
      const nav = document.getElementById('paperQuestionNav');
      nav.closest('details').open = true;
      const buttons = [...nav.querySelectorAll('[data-paper-index]')];
      const target = buttons.find(b => b.dataset.paperIndex === '16');
      target.click();
      return { title: document.getElementById('paperQuestionTitle').textContent, choices: document.querySelectorAll('#paperChoices input').length, disabled: document.getElementById('paperSubmit').disabled };
    })()`);
    assert.equal(state.choices, 0);
    assert.equal(state.disabled, true);
    await evalJs(`document.getElementById('paperSubmit').click()`);
    const notice = await evalJs(`document.getElementById('paperNotice').textContent`);
    assert.equal(notice.includes('先选一个答案'), false);

    const playable = await evalJs(`(() => { document.querySelector('#paperQuestionNav [data-paper-index="15"]').click(); return { choices: document.querySelectorAll('#paperChoices input').length, disabled: document.getElementById('paperSubmit').disabled }; })()`);
    assert.equal(playable.choices, 4);
    assert.equal(playable.disabled, false);
  });
});

test('320px 窄屏下词汇统计不撑出横向滚动', { skip: !fs.existsSync(CHROME) }, async () => {
  await withPage(async ({ open, evalJs }) => {
    await open('', 320);
    const layout = await evalJs(`(() => { const vw = document.documentElement.clientWidth; const r = document.getElementById('gameStats').getBoundingClientRect(); return { vw, scroll: document.documentElement.scrollWidth, right: r.right }; })()`);
    assert.equal(layout.scroll <= layout.vw, true, JSON.stringify(layout));
    assert.equal(layout.right <= layout.vw + 1, true, JSON.stringify(layout));
  });
});
