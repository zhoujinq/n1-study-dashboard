import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

function readRequired(name) {
  const file = path.join(root, name);
  assert.ok(fs.existsSync(file), `缺少版本文件：${name}`);
  return fs.readFileSync(file, 'utf8');
}

test('VERSION、README 和 CHANGELOG 的当前仓库版本一致，且 CHANGELOG 有该版本条目', () => {
  const version = readRequired('VERSION').trim();
  assert.match(version, /^\d+\.\d+\.\d+$/, 'VERSION 应为语义化版本号 X.Y.Z');

  const readme = readRequired('README.md');
  const readmeMatch = readme.match(/^当前仓库版本：v(\d+\.\d+\.\d+)/m);
  assert.ok(readmeMatch, 'README 应写明“当前仓库版本：vX.Y.Z”');
  assert.equal(readmeMatch[1], version, 'README 当前仓库版本应与 VERSION 一致');

  const changelog = readRequired('CHANGELOG.md');
  const headings = [...changelog.matchAll(/^## \[(\d+\.\d+\.\d+)\](?:\s|$)/gm)];
  assert.ok(headings.length > 0, 'CHANGELOG 应包含版本条目');
  assert.equal(headings[0][1], version, 'CHANGELOG 最新版本条目应与 VERSION 一致');

  const entries = headings.filter((m) => m[1] === version);
  assert.equal(entries.length, 1, `CHANGELOG 应恰好有一个 ${version} 条目`);
  // 只检查标题行之后的正文，避免把标题中的日期分隔符当成变更列表项。
  const headingLineEnd = changelog.indexOf('\n', entries[0].index);
  const start = headingLineEnd === -1 ? changelog.length : headingLineEnd + 1;
  const next = changelog.slice(start).search(/^## /m);
  const body = next === -1 ? changelog.slice(start) : changelog.slice(start, start + next);
  assert.match(body, /^[-*] \S/m, `CHANGELOG 的 ${version} 条目应列出具体变更`);
});
