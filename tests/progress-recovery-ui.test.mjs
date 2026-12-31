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
const wait = ms => new Promise(r => setTimeout(r, ms));

test('页面可下载损坏记录原文、导入修复后的进度并删除备份', { skip: !fs.existsSync(CHROME) }, async () => {
  await withPage(async ({ open, evalJs, pageErrors }) => {
    await open();
    assert.equal(await evalJs("document.getElementById('progressRecovery').hidden"), true);
    const broken = '{"2026-12-01":{"summary":"<img src=x onerror=alert(1)>"';
    await evalJs('localStorage.setItem(' + JSON.stringify(STORE) + ',' + JSON.stringify(broken) + ')');
    await open('', 320);
    assert.equal(await evalJs("document.getElementById('progressRecovery').hidden"), false);

    const download = () => evalJs(`(async () => {
      let captured = null;
      const origCreate = URL.createObjectURL;
      const origClick = HTMLAnchorElement.prototype.click;
      URL.createObjectURL = blob => { captured = blob; return origCreate.call(URL, blob); };
      HTMLAnchorElement.prototype.click = function() {};
      try {
        document.querySelector('#progressRecovery [data-download]').click();
        return captured ? await captured.text() : null;
      } finally {
        URL.createObjectURL = origCreate;
        HTMLAnchorElement.prototype.click = origClick;
      }
    })()`);
    assert.equal(await download(), broken);

    await evalJs(`(() => {
      window.originalSetItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function(k, v) {
        if (k.includes('-corrupt-')) throw new Error('quota');
        return window.originalSetItem.call(this, k, v);
      };
      document.getElementById('summary').value = '未保存的复盘';
      document.getElementById('summary').dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('save').click();
    })()`);
    await wait(250);
    assert.equal(await evalJs("localStorage.getItem('" + STORE + "')"), broken);
    assert.equal(await evalJs("document.getElementById('summary').value"), '未保存的复盘');
    assert.match(await evalJs("document.getElementById('status').textContent"), /保存失败.*备份/);
    assert.equal(await evalJs('dirty'), true);

    await evalJs("Storage.prototype.setItem = window.originalSetItem; document.getElementById('save').click()");
    await wait(250);
    assert.equal(await evalJs("localStorage.getItem('" + STORE + "-corrupt-1')"), broken);
    await open('', 320);
    assert.equal(await download(), broken);

    const importFile = content => evalJs(`(() => {
      const input = document.getElementById('recoveryFile');
      const transfer = new DataTransfer();
      transfer.items.add(new File([${JSON.stringify(content)}], 'repaired.json', { type: 'application/json' }));
      input.files = transfer.files;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await importFile('{still broken');
    await wait(250);
    assert.match(await evalJs("document.getElementById('recoveryStatus').textContent"), /恢复失败/);
    assert.equal(await evalJs('dirty'), false);

    await importFile(JSON.stringify({ '2026-12-01': { summary: '<img src=x onerror=alert(1)>' } }));
    await wait(500);
    assert.match(await evalJs("document.getElementById('recoveryStatus').textContent"), /已恢复/);
    assert.equal(await evalJs("progress.days['2026-12-01'].summary"), '<img src=x onerror=alert(1)>');
    assert.equal(await evalJs("document.getElementById('summary').value"), '未保存的复盘');
    assert.equal(await evalJs('document.documentElement.scrollWidth > window.innerWidth'), false);

    await evalJs("window.confirm = () => false; document.querySelector('#progressRecovery [data-remove]').click()");
    assert.equal(await evalJs("localStorage.getItem('" + STORE + "-corrupt-1')"), broken);
    await evalJs("window.confirm = () => true; document.querySelector('#progressRecovery [data-remove]').click()");
    assert.equal(await evalJs("localStorage.getItem('" + STORE + "-corrupt-1')"), null);
    assert.equal(await evalJs("document.getElementById('progressRecovery').hidden"), true);
    assert.deepEqual(pageErrors, []);
  });
});

test('页面导入冲突记录需确认替换，取消时保留当前内容', { skip: !fs.existsSync(CHROME) }, async () => {
  await withPage(async ({ open, evalJs, pageErrors }) => {
    await open('', 320);
    const corrupted = '{broken';
    const original = JSON.stringify({ '2026-12-05': { minutes: 0, summary: '当前复盘', note: '旧备注' } }, null, 2);
    await evalJs('localStorage.setItem(' + JSON.stringify(STORE + '-corrupt-1') + ',' + JSON.stringify(corrupted) + ');' +
      'localStorage.setItem(' + JSON.stringify(STORE) + ',' + JSON.stringify(original) + ')');
    await open('', 320);

    const content = JSON.stringify({ '2026-12-05': { minutes: 50, summary: '修复后的复盘' } });
    const importFile = async (accept, data = content) => {
      await evalJs('(async () => { window.prompts = []; window.confirm = message => { window.prompts.push(message); return ' + accept + '; };' +
        'const input = document.getElementById("recoveryFile"); const transfer = new DataTransfer();' +
        'transfer.items.add(new File([' + JSON.stringify(data) + '], "repaired.json", { type: "application/json" }));' +
        'input.files = transfer.files; await input.onchange(); })()');
      return evalJs('window.prompts');
    };
    const get = key => evalJs('localStorage.getItem(' + JSON.stringify(key) + ')');

    const canceled = await importFile(false);
    assert.equal(canceled.length, 1);
    assert.match(canceled[0], /2026-12-05/);
    assert.match(canceled[0], /备份/);
    assert.equal(await get(STORE), original);
    assert.equal(await get(STORE + '-corrupt-2'), null);
    assert.equal(await evalJs("document.getElementById('recoveryStatus').textContent"),
      '没有需要补回的记录。 以下日期已有不同内容，已保留当前记录：2026-12-05。');

    await evalJs('localStorage.setItem(' + JSON.stringify(STORE + '-corrupt-2') + ', "backup-2"); localStorage.setItem(' + JSON.stringify(STORE + '-corrupt-3') + ', "backup-3")');
    await importFile(true);
    assert.equal(await get(STORE), original);
    assert.match(await evalJs("document.getElementById('recoveryStatus').textContent"), /恢复失败.*备份已满/);
    await evalJs('localStorage.removeItem(' + JSON.stringify(STORE + '-corrupt-2') + '); localStorage.removeItem(' + JSON.stringify(STORE + '-corrupt-3') + ')');

    await importFile(true);
    assert.deepEqual(JSON.parse(await get(STORE)), JSON.parse(content));
    assert.equal(await get(STORE + '-corrupt-1'), corrupted);
    assert.equal(await get(STORE + '-corrupt-2'), original);
    assert.equal(await evalJs("document.getElementById('summary').value"), '修复后的复盘');
    assert.match(await evalJs("document.getElementById('recoveryStatus').textContent"), /已替换.*2026-12-05/);

    const download = () => evalJs(`(async () => {
      let captured = null;
      const origCreate = URL.createObjectURL;
      const origClick = HTMLAnchorElement.prototype.click;
      URL.createObjectURL = blob => { captured = blob; return origCreate.call(URL, blob); };
      HTMLAnchorElement.prototype.click = function() {};
      try {
        document.querySelectorAll('#progressRecovery [data-download]')[1].click();
        return captured ? await captured.text() : null;
      } finally {
        URL.createObjectURL = origCreate;
        HTMLAnchorElement.prototype.click = origClick;
      }
    })()`);
    assert.equal(await download(), original);
    assert.deepEqual(await importFile(true), []);
    await importFile(true, original);
    assert.deepEqual(JSON.parse(await get(STORE)), JSON.parse(original));
    assert.equal(await evalJs("document.getElementById('summary').value"), '当前复盘');
    assert.equal(await evalJs('document.documentElement.scrollWidth > window.innerWidth'), false);
    assert.deepEqual(pageErrors, []);
  });
});
