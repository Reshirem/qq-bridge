// qq-tool-restrict 插件回归：验证主会话工具完全放开（不隐藏也不拦截任何 DSH 工具/MCP），
// 仅在 tools/pre-execute 对 mcp__qq__* 保留全局 desktop-agent 会话绑定校验。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'qq-agent-presets', 'qq-tool-restrict.mjs');

let failures = 0;
let tests = 0;
async function test(name, run) {
  tests++;
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

async function loadPlugin() {
  const url = pathToFileURL(PLUGIN).href + `?t=${Math.random().toString(36).slice(2)}`;
  return import(url);
}

await test('主会话不调用 tools.restrict 也不注册 tools.guard（全部工具按 DSH 配置自由使用）', async () => {
  const mod = await loadPlugin();
  assert.deepEqual(mod.RESTRICTED_TOOL_NAMES, []);
  assert.deepEqual(mod.OPTIONAL_BUNDLE_TOOL_NAMES, []);
  const calls = { restrict: [], guard: null, preExecute: null };
  const ctx = {
    tools: {
      restrict(filter) { calls.restrict.push(filter); },
      guard(fn) { calls.guard = fn; }
    },
    on(event, handler) {
      if (event === 'tools/pre-execute') calls.preExecute = handler;
    }
  };
  mod.apply(ctx);
  assert.equal(calls.restrict.length, 0, '不得调用 tools.restrict 隐藏全局工具');
  assert.equal(calls.guard, null, '不得注册 tools.guard 拦截工具');
  assert.equal(typeof calls.preExecute, 'function', '必须保留 QQ 会话绑定 pre-execute');

  for (const name of ['pwsh', 'bash', 'read', 'write', 'edit', 'subagent', 'web_search', 'web_fetch', 'mcp__custom__tool']) {
    assert.equal(await calls.preExecute({ name }, () => 'passed'), 'passed', `${name} 应直接放行`);
  }
  const unboundQQ = await calls.preExecute({ name: 'mcp__qq__qq_send_message' }, () => 'passed');
  assert.equal(unboundQQ.kind, 'deny', '未绑定全局 desktop-agent 会话的 mcp__qq__* 调用应拒绝');
});

console.log(`\n${failures ? 'FAILED' : 'ALL PASS'}  tests=${tests} failures=${failures}`);
if (failures) process.exit(1);
