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

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

function serveDir(dir) {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      const filePath = path.join(dir, urlPath === '/' ? 'index.html' : urlPath);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

test('E2E: N1 dashboard renders with 0 errors, clamps out-of-range dates, persists progress and exports JSON', { skip: !fs.existsSync(CHROME) }, async () => {
  const { server, port } = await serveDir(ROOT);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'n1-e2e-'));
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--remote-debugging-port=0',
    '--window-size=1440,900',
    '--user-data-dir=' + profileDir,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('Chrome timeout')), 15000);
      chrome.stderr.on('data', chunk => {
        buf += chunk.toString();
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
    });

    const ws = new WebSocket(wsUrl);
    await new Promise(r => ws.addEventListener('open', r, { once: true }));
    let seq = 0;
    const pending = new Map();
    const consoleErrors = [];
    const pageErrors = [];
    const badResponses = [];

    ws.addEventListener('message', ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
        return;
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') consoleErrors.push(msg.params);
      else if (msg.method === 'Runtime.exceptionThrown') pageErrors.push(msg.params);
      else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') consoleErrors.push(msg.params.entry);
      else if (msg.method === 'Network.responseReceived' && msg.params.response.status >= 400) {
        badResponses.push({ url: msg.params.response.url, status: msg.params.response.status });
      }
    });

    const send = (method, params = {}, sessionId) => new Promise(resolve => {
      const id = ++seq;
      pending.set(id, resolve);
      ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });

    const { result: { targetInfos } } = await send('Target.getTargets');
    const pageTarget = targetInfos.find(t => t.type === 'page');
    const { result: { sessionId } } = await send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });

    await send('Page.enable', {}, sessionId);
    await send('Runtime.enable', {}, sessionId);
    await send('Network.enable', {}, sessionId);
    await send('Log.enable', {}, sessionId);
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);

    const evalJs = async (expression) => {
      const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (res.result?.exceptionDetails) throw new Error(JSON.stringify(res.result.exceptionDetails));
      return res.result?.result?.value;
    };

    await send('Page.navigate', { url: 'http://127.0.0.1:' + port + '/' }, sessionId);
    await new Promise(r => setTimeout(r, 1200));

    // 1. Initial render checks
    const init = await evalJs(`({
      title: document.getElementById('title').textContent,
      overall: document.getElementById('overall').textContent,
      weeks: document.querySelectorAll('#weeks details').length,
      cards: document.querySelectorAll('#cards .card').length,
      hasFavicon: !!document.querySelector('link[rel="icon"]'),
      overflowX: document.documentElement.scrollWidth > window.innerWidth
    })`);
    assert.equal(init.weeks, 12);
    assert.equal(init.cards, 4);
    assert.equal(init.hasFavicon, true);
    assert.equal(init.overflowX, false);

    // 2. Mobile 390px no horizontal overflow
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }, sessionId);
    await new Promise(r => setTimeout(r, 200));
    assert.equal(await evalJs('document.documentElement.scrollWidth > window.innerWidth'), false);
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);

    // 3. Out-of-range & empty date input clamps safely without throwing
    await evalJs(`(() => {
      const input = document.getElementById('day');
      input.value = '1999-01-01';
      input.dispatchEvent(new Event('change'));
    })()`);
    assert.equal(await evalJs('document.getElementById("day").value'), '2026-09-15');

    await evalJs(`(() => {
      const input = document.getElementById('day');
      input.value = '';
      input.dispatchEvent(new Event('change'));
    })()`);
    assert.equal(await evalJs('document.getElementById("day").value'), '2026-12-05');

    // 4. Prev / Next day navigation
    await evalJs('document.getElementById("prev").click()');
    assert.equal(await evalJs('document.getElementById("day").value'), '2026-12-04');

    // 5. Save daily progress & verify persistence across reload
    await evalJs(`(() => {
      document.getElementById('done-textbook').checked = true;
      document.getElementById('minutes').value = '55';
      document.getElementById('summary').value = 'E2E 持久化验证';
      document.getElementById('save').click();
    })()`);
    await new Promise(r => setTimeout(r, 250));
    assert.ok((await evalJs('document.getElementById("status").textContent')).includes('已保存到当前浏览器'));

    await send('Page.reload', {}, sessionId);
    await new Promise(r => setTimeout(r, 1000));
    await evalJs('document.getElementById("prev").click()');
    assert.equal(await evalJs('document.getElementById("summary").value'), 'E2E 持久化验证');
    assert.equal(await evalJs('document.getElementById("done-textbook").checked'), true);

    // 6. Export progress JSON
    const exportedJson = await evalJs(`(() => {
      let captured = null;
      const origCreate = URL.createObjectURL;
      URL.createObjectURL = blob => { captured = blob; return origCreate.call(URL, blob); };
      document.getElementById('export').click();
      URL.createObjectURL = origCreate;
      return captured.text();
    })()`);
    const parsed = JSON.parse(exportedJson);
    assert.equal(parsed.days['2026-12-04'].summary, 'E2E 持久化验证');
    assert.equal(parsed.days['2026-12-04'].minutes, 55);

    assert.deepEqual(consoleErrors, [], 'Expected 0 console errors');
    assert.deepEqual(pageErrors, [], 'Expected 0 page errors');
    assert.deepEqual(badResponses, [], 'Expected 0 HTTP >= 400 responses (including favicon)');
    ws.close();
  } finally {
    chrome.kill('SIGKILL');
    await new Promise(r => setTimeout(r, 150));
    fs.rmSync(profileDir, { recursive: true, force: true });
    server.close();
  }
});
