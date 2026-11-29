// Verify the desktop-agent preset mounts qq-tool-restrict for QQ session binding
// without blocking DSH global tools (bash/pwsh/fs/subagent/user MCPs stay open).

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PRESETS_DIR = path.join(ROOT, 'dsh', 'agent-presets');

/** 唯一全局运行时使用的 preset。 */
const GLOBAL_AGENT_PRESETS = ['desktop-agent'];
const GUARD_PATH = path.join(ROOT, 'plugins', 'qq-agent-presets', 'qq-tool-restrict.mjs');

function readPreset(id) {
  const dir = path.join(PRESETS_DIR, id);
  assert.ok(fs.existsSync(dir), `preset 目录存在：${id}`);
  const cordis = path.join(dir, 'agent.cordis.yml');
  assert.ok(fs.existsSync(cordis), `preset 有 agent.cordis.yml：${id}`);
  return { dir, yml: fs.readFileSync(cordis, 'utf8'), cordis };
}

test('主会话 preset 仍挂载 qq-tool-restrict 用于绑定 QQ 会话归属', () => {
  for (const id of GLOBAL_AGENT_PRESETS) {
    const { yml } = readPreset(id);
    assert.match(yml, /qq-tool-restrict/, `${id} 必须挂载 qq-tool-restrict（QQ 会话绑定检查）`);
    assert.match(yml, /\.\/qq-tool-restrict\.mjs/, `${id} 的插件行要指向本目录的 .mjs`);
  }
});

test('主会话工具完全放开：不隐藏也不拦截任何 DSH 工具或自装 MCP', async () => {
  for (const id of GLOBAL_AGENT_PRESETS) {
    assert.ok(fs.existsSync(GUARD_PATH), `${id} 的插件文件存在`);
    const restricted = new Set();
    let guardFn = null;
    let preExecute = null;
    const mod = await import(pathToFileURL(GUARD_PATH).href + `?v=${Date.now()}`);
    assert.deepEqual(mod.RESTRICTED_TOOL_NAMES, [], 'RESTRICTED_TOOL_NAMES 应为空');
    assert.deepEqual(mod.OPTIONAL_BUNDLE_TOOL_NAMES, [], 'OPTIONAL_BUNDLE_TOOL_NAMES 应为空');
    mod.apply({
      tools: {
        restrict({ deny }) { for (const n of deny ?? []) restricted.add(n); },
        guard(fn) { guardFn = fn; },
      },
      on(event, handler) {
        if (event === 'tools/pre-execute') preExecute = handler;
      },
    });
    assert.equal(restricted.size, 0, `${id}: 不得再调用 restrict 隐藏 DSH 工具`);
    assert.equal(guardFn, null, `${id}: 不得再注册工具白名单拦截`);
    assert.equal(typeof preExecute, 'function', `${id}: 必须保留 tools/pre-execute 绑定校验`);
    for (const tool of ['pwsh', 'bash', 'read', 'write', 'subagent', 'web_search', 'mcp__custom__tool']) {
      assert.equal(await preExecute({ name: tool }, () => 'passed'), 'passed', `${tool} 应直接放行`);
    }
    const deniedQQ = await preExecute({ name: 'mcp__qq__qq_send_message' }, () => 'passed');
    assert.equal(deniedQQ.kind, 'deny', '未绑定全局 desktop-agent 会话的 QQ 工具调用应被拒绝');
  }
});
