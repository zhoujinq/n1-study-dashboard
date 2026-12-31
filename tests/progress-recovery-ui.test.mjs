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

test('页面可下载损坏记录原文、导入修复后的进度并删除备份', { skip: !fs.existsSync(CHROME) }, async () => {
  await withPage(async ({ open, evalJs, pageErrors }) => {
    await open();
    assert.equal(await evalJs("document.getElementById('progressRecovery').hidden"), false);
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

    const removeBackupInPage = async accept => {
      await evalJs("document.querySelector('#progressRecovery [data-remove]').click(); 1");
      await evalJs("document.querySelector('#progressActionDialog [" + (accept ? "data-progress-accept" : "data-progress-cancel") + "]').click(); 1");
      await wait(100);
    };

    await removeBackupInPage(false);
    await wait(100);
    assert.equal(await evalJs("localStorage.getItem('" + STORE + "-corrupt-1')"), broken);
    await removeBackupInPage(true);
    await wait(100);
    assert.equal(await evalJs("localStorage.getItem('" + STORE + "-corrupt-1')"), null);
    assert.equal(await evalJs("document.getElementById('progressRecovery').hidden"), false);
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
      return evalJs('(async () => { const prompts = [];' +
        'const observer = new MutationObserver(() => { const dialog = document.getElementById("progressActionDialog");' +
        'if (dialog && !dialog.dataset.handled) { dialog.dataset.handled = "1"; prompts.push(dialog.textContent);' +
        'dialog.querySelector(' + JSON.stringify(accept ? '[data-progress-accept]' : '[data-progress-cancel]') + ').click(); } });' +
        'observer.observe(document.body, { childList: true });' +
        'try { const input = document.getElementById("recoveryFile"); const transfer = new DataTransfer();' +
        'transfer.items.add(new File([' + JSON.stringify(data) + '], "repaired.json", { type: "application/json" }));' +
        'input.files = transfer.files; await input.onchange(); return prompts; } finally { observer.disconnect(); } })()');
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

test('导入确认期间其他标签页保存进度，确认或取消后基于最新进度导入', { skip: !fs.existsSync(CHROME), timeout: 60000 }, async () => {
  await withPage(async ({ open, evalJs, pageErrors, ws, send, sessionId, port }) => {
    await open();
    const target = await send('Target.createTarget', { url: 'about:blank' });
    const attached = await send('Target.attachToTarget', { targetId: target.result.targetId, flatten: true });
    const second = attached.result.sessionId;
    await send('Page.enable', {}, second);
    await send('Page.navigate', { url: 'http://127.0.0.1:' + port + '/' }, second);

    const evalSecond = async expression => {
      const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, second);
      if (res.result?.exceptionDetails) throw new Error(JSON.stringify(res.result.exceptionDetails));
      return res.result?.result?.value;
    };
    const until = async (check, label) => {
      for (let i = 0; i < 100; i++) {
        const value = await check();
        if (value) return value;
        await wait(50);
      }
      throw new Error('等待超时：' + label);
    };
    await until(() => evalSecond("location.protocol === 'http:' && !!window.progressRecovery"), '第二个标签页');

    const backup = n => STORE + '-corrupt-' + n;
    const incoming = {
      '2026-12-05': { minutes: 20, summary: '导入内容' },
      '2026-12-02': { summary: '补回的一天' }
    };
    const scenarios = [
      { name: '取消', accept: false },
      { name: '确认', accept: true },
      { name: '另一标签页占满备份', accept: true, fillBackups: true },
      { name: '不支持 Web Locks 时取消', accept: false, noLocks: true },
      { name: '不支持 Web Locks 时确认', accept: true, noLocks: true }
    ];

    for (const scenario of scenarios) {
      const original = JSON.stringify({ '2026-12-05': { minutes: 10, summary: '初始内容' } });
      const initial = { [STORE]: original, [backup(1)]: '{broken' };
      await evalSecond('(() => { localStorage.clear(); for (const [k, v] of Object.entries(' + JSON.stringify(initial) + ')) localStorage.setItem(k, v); })()');
      await open('', 320);
      if (scenario.noLocks) {
        await evalJs("Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true })");
      }

      let dialog = null;
      let dialogOpen = false;
      const listener = ev => {
        const msg = JSON.parse(ev.data);
        if (msg.method === 'Page.javascriptDialogOpening' && msg.sessionId === sessionId) {
          dialog = msg;
          dialogOpen = true;
        }
      };
      ws.addEventListener('message', listener);
      let latest;
      try {
        await evalJs('(() => { const input = document.getElementById("recoveryFile"); const transfer = new DataTransfer();' +
          'transfer.items.add(new File([' + JSON.stringify(JSON.stringify(incoming)) + '], "progress.json", { type: "application/json" }));' +
          'input.files = transfer.files; window.importDone = false; input.onchange().then(() => { window.importDone = true; }); return 1; })()');
        await until(async () => {
          if (dialog) return true;
          // 原生确认框会阻塞页面脚本，此时直接使用浏览器发出的对话框事件。
          const pending = evalJs("Boolean(document.querySelector('#progressActionDialog[open]'))");
          let shown = false;
          let done = false;
          pending.then(value => { shown = value; done = true; }, () => { done = true; });
          while (!done && !dialog) await wait(20);
          if (shown && !dialog) {
            dialog = { inPage: true };
            assert.equal(await evalJs("(() => { const r = document.getElementById('progressActionDialog').getBoundingClientRect(); return r.left >= 0 && r.right <= window.innerWidth; })()"), true);
          }
          return Boolean(dialog);
        }, '确认框 ' + scenario.name);
        if (!dialog.inPage) assert.equal(dialog.params.type, 'confirm');

        const change = async (store, fillBackups) => {
          const save = async (date, entry) => {
            const response = await fetch('/api/progress', { method: 'POST', body: JSON.stringify({ date, entry }) });
            if (response.status !== 200) throw new Error('保存失败：' + response.status);
          };
          await save('2026-12-04', { summary: '第二个标签页保存' });
          await save('2026-12-05', { minutes: 15, summary: '第二个标签页修改' });
          if (fillBackups) {
            localStorage.setItem(store + '-corrupt-2', '其他标签页的备份 2');
            localStorage.setItem(store + '-corrupt-3', '其他标签页的备份 3');
          }
          return localStorage.getItem(store);
        };
        latest = await evalSecond('(' + change.toString() + ')(' + JSON.stringify(STORE) + ',' + !!scenario.fillBackups + ')');
        assert.deepEqual(JSON.parse(latest)['2026-12-04'], { summary: '第二个标签页保存' });
        if (dialog.inPage) {
          await evalJs("document.querySelector('#progressActionDialog [" + (scenario.accept ? "data-progress-accept" : "data-progress-cancel") + "]').click(); 1");
        } else {
          await send('Page.handleJavaScriptDialog', { accept: scenario.accept }, sessionId);
        }
        dialogOpen = false;
      } finally {
        ws.removeEventListener('message', listener);
        if (dialogOpen) await send('Page.handleJavaScriptDialog', { accept: false }, sessionId);
      }

      await until(() => evalJs('window.importDone'), '导入完成 ' + scenario.name);
      const state = await evalSecond('({ progress: localStorage.getItem(' + JSON.stringify(STORE) + '), backups: [1, 2, 3].map(n => localStorage.getItem(' + JSON.stringify(STORE) + ' + "-corrupt-" + n)) })');
      const status = await evalJs("document.getElementById('recoveryStatus').textContent");

      if (scenario.fillBackups) {
        assert.equal(state.progress, latest, scenario.name);
        assert.deepEqual(state.backups, ['{broken', '其他标签页的备份 2', '其他标签页的备份 3'], scenario.name);
        assert.match(status, /恢复失败.*备份已满/);
      } else if (scenario.accept) {
        assert.deepEqual(JSON.parse(state.progress), {
          '2026-12-05': incoming['2026-12-05'],
          '2026-12-04': { summary: '第二个标签页保存' },
          '2026-12-02': incoming['2026-12-02']
        }, scenario.name);
        assert.deepEqual(state.backups, ['{broken', latest, null], scenario.name);
        assert.match(status, /已替换.*2026-12-05/);
      } else {
        assert.deepEqual(JSON.parse(state.progress), {
          '2026-12-05': { minutes: 15, summary: '第二个标签页修改' },
          '2026-12-04': { summary: '第二个标签页保存' },
          '2026-12-02': incoming['2026-12-02']
        }, scenario.name);
        assert.deepEqual(state.backups, ['{broken', null, null], scenario.name);
        assert.match(status, /已保留当前记录.*2026-12-05/);
      }
    }
    assert.deepEqual(pageErrors, []);
  });
});
