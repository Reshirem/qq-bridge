// 主会话（全局 desktop-agent）的工具面分工断言。
//
// 期望的形态：
//   1) qq-tool-restrict 仍然只负责把 mcp__qq__* 绑定到当前全局 desktop-agent 会话；
//   2) main-tool-guard 负责把「改代码 / 跑命令」交给独立 dev 子服务：
//      主会话隐藏 write/edit/apply_patch/pwsh/bash，读、联网、QQ、记忆与控制台以外的观察面全部保留；
//   3) 这份名单来自 config.json 的 devAgent.mainSession.denyTools，可配置增减，不是写死的禁令。

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PRESETS_DIR = path.join(ROOT, 'dsh', 'agent-presets');

// 隔离本地真实 config.json：即使号主把宿主机切到 workspace-write / full，离线单测也始终测确定态。
const isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-main-guard-'));
const isolatedConfig = path.join(isolatedDir, 'config.json');
fs.writeFileSync(isolatedConfig, JSON.stringify({ devAgent: { enabled: true, mainSession: { mode: 'read-only' } } }), 'utf8');
const prevConfigEnv = process.env.QQ_BRIDGE_CONFIG;
process.env.QQ_BRIDGE_CONFIG = isolatedConfig;
test.after(() => {
  if (prevConfigEnv === undefined) delete process.env.QQ_BRIDGE_CONFIG;
  else process.env.QQ_BRIDGE_CONFIG = prevConfigEnv;
  try { fs.rmSync(isolatedDir, { recursive: true, force: true }); } catch {}
});

/** 唯一全局运行时使用的 preset。 */
const GLOBAL_AGENT_PRESETS = ['desktop-agent'];
const QQ_GUARD_PATH = path.join(ROOT, 'plugins', 'qq-agent-presets', 'qq-tool-restrict.mjs');
const MAIN_GUARD_PATH = path.join(ROOT, 'plugins', 'qq-agent-presets', 'main-tool-guard.mjs');

/** 主会话必须能直接用的观察类工具（读文件、看图、搜内容、联网、QQ、记忆）。 */
const STILL_AVAILABLE = [
  'read', 'read_image', 'glob', 'grep',
  'web_search', 'web_fetch',
  'subagent', 'list_agents', 'send_message', 'wait_agent',
  'mcp__qq__qq_send_message', 'mcp__qq-memory__memory_search',
  'mcp__dev__submit_plan', 'mcp__dev__task_result',
  'windows_computer_use_screenshot',
];

function readPreset(id) {
  const dir = path.join(PRESETS_DIR, id);
  assert.ok(fs.existsSync(dir), `preset 目录存在：${id}`);
  const cordis = path.join(dir, 'agent.cordis.yml');
  assert.ok(fs.existsSync(cordis), `preset 有 agent.cordis.yml：${id}`);
  return { dir, yml: fs.readFileSync(cordis, 'utf8'), cordis };
}

/** 用一个假 ctx 跑一遍插件，收集它对 agent 做了什么。 */
async function harness(file) {
  const mod = await import(pathToFileURL(file).href + `?v=${Date.now()}`);
  const restricted = [];
  let guardFn = null;
  let agentCreated = null;
  let preExecute = null;
  const ctx = {
    tools: {
      restrict(options) { restricted.push(options ?? {}); },
      guard(fn) { guardFn = fn; },
    },
    on(event, handler) {
      if (event === 'agent/created') agentCreated = handler;
      if (event === 'tools/pre-execute') preExecute = handler;
    },
  };
  if (typeof mod.apply === 'function') mod.apply(ctx);
  return { mod, restricted, get guardFn() { return guardFn; }, get agentCreated() { return agentCreated; }, get preExecute() { return preExecute; } };
}

test('主会话 preset 同时挂载 QQ 会话绑定与工具面分工两行插件', () => {
  for (const id of GLOBAL_AGENT_PRESETS) {
    const { yml } = readPreset(id);
    assert.match(yml, /qq-tool-restrict/, `${id} 必须挂载 qq-tool-restrict（QQ 会话绑定检查）`);
    assert.match(yml, /\.\/qq-tool-restrict\.mjs/, `${id} 的插件行要指向本目录的 .mjs`);
    assert.match(yml, /main-tool-guard/, `${id} 必须挂载 main-tool-guard（编程能力分工）`);
    assert.match(yml, /\.\/main-tool-guard\.mjs/, `${id} 的 main-tool-guard 行要指向本目录的 .mjs`);
  }
});

test('qq-tool-restrict 仍然只做 QQ 会话绑定，不隐藏任何 DSH 工具', async () => {
  assert.ok(fs.existsSync(QQ_GUARD_PATH), 'qq-tool-restrict 插件文件存在');
  const { mod, restricted, guardFn, preExecute } = await harness(QQ_GUARD_PATH);
  assert.deepEqual(mod.RESTRICTED_TOOL_NAMES, [], 'RESTRICTED_TOOL_NAMES 应为空');
  assert.deepEqual(mod.OPTIONAL_BUNDLE_TOOL_NAMES, [], 'OPTIONAL_BUNDLE_TOOL_NAMES 应为空');
  assert.equal(restricted.length, 0, 'qq-tool-restrict 不得再调用 restrict 隐藏 DSH 工具');
  assert.equal(guardFn, null, 'qq-tool-restrict 不得再注册工具白名单拦截');
  assert.equal(typeof preExecute, 'function', '必须保留 tools/pre-execute 绑定校验');
  for (const tool of ['pwsh', 'read', 'write', 'mcp__custom__tool']) {
    assert.equal(await preExecute({ name: tool }, () => 'passed'), 'passed', `${tool} 应直接放行`);
  }
  const deniedQQ = await preExecute({ name: 'mcp__qq__qq_send_message' }, () => 'passed');
  assert.equal(deniedQQ.kind, 'deny', '未绑定全局 desktop-agent 会话的 QQ 工具调用应被拒绝');
});

test('main-tool-guard 把改代码/跑命令交给子服务，观察类工具全部保留', async () => {
  assert.ok(fs.existsSync(MAIN_GUARD_PATH), 'main-tool-guard 插件文件存在');
  const { mod, restricted, guardFn, agentCreated } = await harness(MAIN_GUARD_PATH);
  assert.equal(typeof agentCreated, 'function', '必须监听 agent/created 才能裁剪主会话工具面');

  // 模拟一个 agent 被创建。
  const agentCalls = [];
  const agentGuards = [];
  agentCreated({
    agent: {
      ctx: {
        tools: {
          restrict(options) { agentCalls.push(options ?? {}); },
          guard(fn) { agentGuards.push(fn); },
        },
      },
    },
  });
  assert.equal(agentCalls.length, 1, 'agent 创建后应调用一次 restrict');
  const deny = agentCalls[0].deny ?? [];
  for (const tool of ['write', 'edit', 'apply_patch', 'pwsh', 'bash']) {
    assert.ok(deny.includes(tool), `主会话应隐藏 ${tool}`);
  }
  assert.equal(restricted.length, 0, 'restrict 只作用于 agent ctx，不在插件自身 ctx 上调用');
  // preset 自挂的 tool-fs / tool-pwsh 是 scope 注册，restrict 遮不住 ⇒ 必须在 agent 自己的
  // scope 上也装一个守卫，否则 read-only 档位只是「看起来」被裁掉。
  assert.equal(agentGuards.length, 1, 'agent 自己的 scope 上必须再注册一次守卫');
  for (const tool of ['write', 'edit', 'pwsh']) {
    const denial = agentGuards[0]({ name: tool });
    assert.ok(denial && denial.reason, `agent 作用域的守卫要拒绝 ${tool}`);
  }
  assert.equal(agentGuards[0]({ name: 'read' }), undefined, 'agent 作用域的守卫放行 read');

  // 执行期兜底：被隐藏的动作即使被点名调用也会被拒，观察类工具照旧放行。
  assert.equal(typeof guardFn, 'function', '必须注册执行期 guard 兜底');
  for (const tool of STILL_AVAILABLE) {
    assert.equal(guardFn({ name: tool }), undefined, `${tool} 应放行`);
  }
  for (const tool of ['write', 'edit', 'apply_patch', 'pwsh', 'bash']) {
    const denial = guardFn({ name: tool });
    assert.ok(denial && typeof denial === 'object' && denial.reason, `${tool} 应被拒绝并给出原因`);
    assert.match(denial.reason, /submit_plan/, `${tool} 的拒绝理由要指向 mcp__dev__submit_plan`);
  }
});

test('档位对齐 DSH：read-only 只读+写 plan，workspace-write 放开改文件但仍禁命令，full 不裁剪', async () => {
  assert.ok(fs.existsSync(MAIN_GUARD_PATH), 'main-tool-guard 插件文件存在');
  const mod = await import(pathToFileURL(MAIN_GUARD_PATH).href + `?v=${Date.now()}-mode`);
  assert.deepEqual([...mod.MAIN_SESSION_MODES], ['read-only', 'workspace-write', 'full'], '档位名与 DSH 权限预设一致');

  const cfg = (mode) => ({ devAgent: { mainSession: { mode } } });
  assert.equal(mod.modeFromConfig(cfg('workspace-write')), 'workspace-write');
  assert.equal(mod.modeFromConfig(cfg('nonsense')), 'read-only', '拼错的档位退回默认，不会静默全放开');
  assert.equal(mod.modeFromConfig({}), 'read-only', '没有配置时是默认档位');

  assert.deepEqual(mod.denyToolsFromConfig(cfg('read-only')), ['write', 'edit', 'apply_patch', 'pwsh', 'bash']);
  assert.deepEqual(mod.denyToolsFromConfig(cfg('workspace-write')), ['pwsh', 'bash'], '可改文件，但仍不能跑命令或重启');
  assert.deepEqual(mod.denyToolsFromConfig(cfg('full')), [], 'full 档位不裁剪');
  // 显式名单优先级高于档位。
  assert.deepEqual(mod.denyToolsFromConfig({ devAgent: { mainSession: { mode: 'full', denyTools: ['pwsh'] } } }), ['pwsh']);
});

test('名单来自配置：清空即恢复、关闭 devAgent 仍强制 read-only、显式名单覆盖默认', async () => {
  assert.ok(fs.existsSync(MAIN_GUARD_PATH), 'main-tool-guard 插件文件存在');
  const mod = await import(pathToFileURL(MAIN_GUARD_PATH).href + `?v=${Date.now()}-config`);
  const readOnly = ['write', 'edit', 'apply_patch', 'pwsh', 'bash'];
  assert.deepEqual(mod.denyToolsFromConfig({}), readOnly, '没有配置时用默认名单');
  assert.deepEqual(mod.denyToolsFromConfig({ devAgent: { mainSession: { denyTools: [] } } }), [], '显式空名单 = 完全放开（devAgent 启用时）');
  for (const mainSession of [undefined, { mode: 'read-only' }, { mode: 'workspace-write' }, { mode: 'full' }, { denyTools: [] }, { denyTools: ['pwsh'] }]) {
    const cfg = { devAgent: { enabled: false, ...(mainSession ? { mainSession } : {}) } };
    assert.deepEqual(
      mod.denyToolsFromConfig(cfg),
      readOnly,
      `关闭编程交接时仍强制 read-only（mainSession=${JSON.stringify(mainSession)}），mode/denyTools 不能旁路`,
    );
  }
  assert.deepEqual(
    mod.denyToolsFromConfig({ devAgent: { mainSession: { denyTools: [' write ', 'pwsh', ''] } } }),
    ['write', 'pwsh'],
    '显式名单会被去空白并丢弃空项',
  );
});

test('未知工具名不会让整份名单失效：整批失败时逐个降级', async () => {
  const mod = await import(pathToFileURL(MAIN_GUARD_PATH).href + `?v=${Date.now()}-degrade`);
  assert.equal(typeof mod.applyDeny, 'function', '必须导出 applyDeny 以便离线验证降级行为');

  const applied = [];
  const tools = {
    restrict({ deny }) {
      // 模拟 DSH：只要名单里有不存在的工具名就整批抛错，而不是部分生效。
      if (deny.includes('not_a_real_tool')) {
        throw new Error('tools.restrict() names unknown global tool "not_a_real_tool"');
      }
      applied.push(...deny);
    },
  };

  mod.applyDeny(tools, ['write', 'edit', 'apply_patch', 'pwsh', 'bash']);
  assert.deepEqual(applied, ['write', 'edit', 'apply_patch', 'pwsh', 'bash'], '正常名单一次生效');

  applied.length = 0;
  mod.applyDeny(tools, ['write', 'not_a_real_tool', 'pwsh']);
  assert.deepEqual(applied, ['write', 'pwsh'], '拼错的名字被跳过，其余写类工具仍被隐藏');

  applied.length = 0;
  mod.applyDeny(tools, []);
  mod.applyDeny(null, ['write']);
  assert.deepEqual(applied, [], '空名单或缺 ctx 时什么都不做');
});

test('生成后的 bundle patch 与源 preset 同步', async () => {
  const { buildPatches } = await import(pathToFileURL(path.join(ROOT, 'scripts', 'build-agent-preset-patches.mjs')).href);
  const results = buildPatches({ check: true, log: () => {} });
  for (const { file, changed } of results) {
    assert.equal(changed, false, `${path.relative(ROOT, file)} 需要用 node scripts/build-agent-preset-patches.mjs 重新生成`);
  }
});
test('预设自带文件与命令工具行：web-app 会禁用宿主 tool-fs 一族，不挂就没有 read', () => {
  for (const id of GLOBAL_AGENT_PRESETS) {
    const { yml } = readPreset(id);
    // 这是主会话「读全开」的唯一来源：DSH 的 web-app bundle 在宿主层 disable 了
    // tool-fs / tool-fs-search / tool-pwsh / tool-jobs，工具面改由每个 preset 自己声明。
    for (const row of ['tool-fs', 'tool-fs-search', 'tool-pwsh']) {
      assert.match(yml, new RegExp(`- id: ${row}\\b`), `${id} 必须自行挂载 ${row}，否则主会话没有读文件/搜索/命令工具`);
    }
    assert.match(yml, /name: '@deepseek-ai\/dsh-tool-fs'/, 'tool-fs 行要指向 DSH 官方包');
    assert.match(yml, /name: '@deepseek-ai\/dsh-tool-fs-search'/, 'tool-fs-search 行要指向 DSH 官方包');
  }
});

test('生成后的 bundle patch 里同样带着这些工具行', () => {
  const patch = fs.readFileSync(path.join(ROOT, 'plugins', 'qq-agent-presets', 'presets', 'desktop-agent.patch.yml'), 'utf8');
  for (const row of ['tool-fs', 'tool-fs-search', 'tool-pwsh', 'tool-jobs', 'tool-subagent-control', 'tool-subagent']) {
    assert.match(patch, new RegExp(`- id: ${row}\\b`), `bundle patch 必须包含 ${row}（否则 DSH 加载的 preset 里没有它）`);
  }
  assert.match(patch, /agentPreset:\s*research-helper/, '主会话子代理必须绑定只读调研预设 research-helper');
  assert.match(patch, /maxDepth:\s*1/, '子代理必须限制最大深度为 1 防止套娃');
});

test('只读调研子代理 preset (research-helper) 与守卫严格限定 6 个只读工具', async () => {
  const yaml = (await import('js-yaml')).default;
  const bgPatch = yaml.load(fs.readFileSync(path.join(ROOT, 'plugins', 'qq-agent-presets', 'presets', 'background.patch.yml'), 'utf8'));
  const researchRow = bgPatch?.[0]?.insert?.find((entry) => entry?.config?.id === 'research-helper');
  assert.ok(researchRow, 'background.patch.yml 必须声明 research-helper 预设');
  const plugins = researchRow.config.plugins;
  assert.equal(plugins.find((p) => p.id === 'research-helper-guard')?.name, 'qq-agent-presets/research-helper-guard.mjs');
  const fsRow = plugins.find((p) => p.id === 'tool-fs');
  assert.equal(fsRow?.config?.read, true);
  assert.equal(fsRow?.config?.write, false);
  assert.equal(fsRow?.config?.edit, false);
  assert.equal(fsRow?.config?.applyPatch, false);
  assert.ok(plugins.find((p) => p.id === 'tool-fs-search'));
  assert.ok(plugins.find((p) => p.id === 'tool-web'));
  assert.equal(plugins.find((p) => p.id === 'persona')?.config?.complete, true);
  assert.equal(plugins.find((p) => p.id === 'persona')?.config?.includeRuntimeContext, false);

  const guardFile = path.join(ROOT, 'plugins', 'qq-agent-presets', 'research-helper-guard.mjs');
  assert.ok(fs.existsSync(guardFile), 'research-helper-guard.mjs 必须存在');
  const { mod, guardFn, agentCreated } = await harness(guardFile);
  assert.deepEqual([...mod.RESEARCH_HELPER_ALLOWED_TOOLS], ['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch']);
  assert.equal(typeof guardFn, 'function');
  assert.equal(typeof agentCreated, 'function');

  const allowedApplied = [];
  const agentGuards = [];
  agentCreated({
    agent: {
      ctx: {
        tools: {
          restrict(opts) { allowedApplied.push(opts); },
          guard(fn) { agentGuards.push(fn); },
        },
      },
    },
  });
  assert.deepEqual(allowedApplied, [{ allow: ['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch'] }]);
  assert.equal(agentGuards.length, 1);

  for (const okTool of ['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch']) {
    assert.equal(guardFn({ name: okTool }), undefined, `允许只读工具 ${okTool}`);
    assert.equal(agentGuards[0]({ name: okTool }), undefined);
  }
  for (const deniedTool of ['write', 'edit', 'apply_patch', 'pwsh', 'bash', 'subagent', 'mcp__qq__qq_send_message', 'mcp__dev__submit_plan', 'mcp__qq-memory__memory_save', 'windows_computer_use_click']) {
    const res = guardFn({ name: deniedTool });
    assert.ok(res && res.reason, `必须拒绝非只读或宿主工具 ${deniedTool}`);
    assert.ok(agentGuards[0]({ name: deniedTool })?.reason);
  }

  // Fallback when attachment store is absent and `read_image` is not registered.
  const fallbackApplied = [];
  mod.applyResearchAllowlist({
    restrict({ allow }) {
      if (allow.includes('read_image')) throw new Error('unknown tool read_image');
      fallbackApplied.push(allow);
    },
  });
  assert.deepEqual(fallbackApplied, [['read', 'glob', 'grep', 'web_search', 'web_fetch']]);
});
