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
    await fn({ open, evalJs, pageErrors, ws, send, sessionId, port });
    ws.close();
  } finally {
    chrome.kill('SIGKILL');
    await new Promise(r => setTimeout(r, 150));
    fs.rmSync(profileDir, { recursive: true, force: true });
    server.close();
  }
}


const STORE = 'n1-github-progress-v1';
const wait = ms => new Promise(r => setTimeout(r, ms));
test('删除全部备份且主进度正常后，仍可导入进度文件', { skip: !fs.existsSync(CHROME) }, async () => {
  await withPage(async ({ open, evalJs, pageErrors }) => {
    await open('', 320);
    const visible = id => evalJs('(() => { const e = document.getElementById(' + JSON.stringify(id) + '); return !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden"; })()');
    const set = (k, v) => evalJs('localStorage.setItem(' + JSON.stringify(k) + ',' + JSON.stringify(v) + ')');
    await set(STORE, JSON.stringify({ '2026-12-05': { summary: '当前进度' } }));
    await set(STORE + '-corrupt-1', '{broken');
    await open('', 320);
    await evalJs("document.querySelector('#progressRecovery [data-remove]').click(); document.querySelector('#progressActionDialog [data-progress-accept]').click(); 1");
    await wait(150);
    assert.equal(await evalJs('localStorage.getItem(' + JSON.stringify(STORE + '-corrupt-1') + ')'), null);
    assert.equal(await visible('progressRecovery'), true);
    assert.equal(await visible('recoveryFile'), true);

    const importFile = data => evalJs('(async () => { const input = document.getElementById("recoveryFile"); const transfer = new DataTransfer();' +
      'transfer.items.add(new File([' + JSON.stringify(JSON.stringify(data)) + '], "backup.json", { type: "application/json" }));' +
      'input.files = transfer.files; await input.onchange(); })()');
    await importFile({ '2026-12-01': { summary: '重新导入' } });
    assert.equal(JSON.parse(await evalJs('localStorage.getItem(' + JSON.stringify(STORE) + ')') )['2026-12-01'].summary, '重新导入');

    await evalJs('localStorage.clear(); 1');
    await open('', 320);
    assert.equal(await visible('recoveryFile'), true);
    assert.equal(await evalJs('document.documentElement.scrollWidth > document.documentElement.clientWidth'), false);
    assert.deepEqual(pageErrors, []);
  });
});

test('页面可撤销上次导入并下载撤销前保留的进度', { skip: !fs.existsSync(CHROME) }, async () => {
  await withPage(async ({ open, evalJs, pageErrors }) => {
    await open('', 320);
    const original = JSON.stringify({ '2026-12-05': { summary: '当前进度' } });
    await evalJs('localStorage.setItem(' + JSON.stringify(STORE) + ',' + JSON.stringify(original) + ')');
    await open('', 320);
    const data = { '2026-12-05': { textbook: true }, '2026-12-01': { summary: '导入内容' } };
    await evalJs('(async () => { const input = document.getElementById("recoveryFile"); const transfer = new DataTransfer();' +
      'transfer.items.add(new File([' + JSON.stringify(JSON.stringify(data)) + '], "backup.json", { type: "application/json" }));' +
      'input.files = transfer.files; await input.onchange(); })()');
    const get = () => evalJs('localStorage.getItem(' + JSON.stringify(STORE) + ')');
    const imported = await get();
    assert.notEqual(imported, original);

    await open('', 320);
    assert.equal(await evalJs("Boolean(document.getElementById('undoImport') && document.getElementById('undoImport').getClientRects().length)"), true);

    await evalJs("document.getElementById('summary').value='未保存'; document.getElementById('summary').dispatchEvent(new Event('input',{bubbles:true})); document.getElementById('undoImport').click(); 1");
    assert.equal(await get(), imported);
    assert.match(await evalJs("document.getElementById('recoveryStatus').textContent"), /未保存/);
    await open('', 320);

    const act = async accept => {
      await evalJs("window.undoDone=false; document.getElementById('undoImport').click(); 1");
      for (let i = 0; i < 100; i++) {
        if (await evalJs("Boolean(document.querySelector('#progressActionDialog[open]'))")) break;
        await wait(20);
      }
      assert.equal(await evalJs("Boolean(document.querySelector('#progressActionDialog[open]'))"), true);
      await evalJs("document.querySelector('#progressActionDialog [" + (accept ? "data-progress-accept" : "data-progress-cancel") + "]').click(); 1");
      for (let i = 0; i < 100; i++) {
        if (await evalJs("!restoringProgress")) break;
        await wait(20);
      }
    };
    await act(false);
    assert.equal(await get(), imported);
    await act(true);
    assert.equal(await get(), original);
    assert.equal(await evalJs("progress.days['2026-12-05'].summary"), '当前进度');
    assert.match(await evalJs("document.getElementById('recoveryStatus').textContent"), /已撤销/);

    const downloaded = await evalJs(`(async () => {
      let captured = null;
      const origCreate = URL.createObjectURL, origClick = HTMLAnchorElement.prototype.click;
      URL.createObjectURL = blob => { captured = blob; return origCreate.call(URL, blob); };
      HTMLAnchorElement.prototype.click = function() {};
      try {
        document.querySelector('#importUndo [data-undo-download="retained"]').click();
        return captured ? await captured.text() : null;
      } finally {
        URL.createObjectURL = origCreate;
        HTMLAnchorElement.prototype.click = origClick;
      }
    })()`);
    assert.equal(downloaded, imported);
    assert.equal(await evalJs('document.documentElement.scrollWidth > document.documentElement.clientWidth'), false);
    assert.deepEqual(pageErrors, []);
  });
});
