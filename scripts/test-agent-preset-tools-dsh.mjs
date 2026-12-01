// 装好的 DSH 里验证 desktop-agent preset 的真实工具面。
//
// 为什么需要它：DSH 的 `@deepseek-ai/dsh-web-app` 会在宿主层禁用 tool-fs / tool-fs-search /
// tool-pwsh / tool-jobs，工具面改由每个 preset 自己声明。少了那几行，主会话表面上「观察面完整」，
// 实际连 `read` 都没有 —— 这种缺陷只有真的让 DSH 组装一次 agent 才看得出来。
//
// 做法：临时 DSH_HOME + 临时 profile（只装 dsh-base / dsh-web-app / qq-agent-presets），
// 用一个假的 OpenAI-completions 模型服务记录 DSH 发过去的 tools 与 messages，全程不发真实请求。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { NodeApiClient, unwrap } from '../src/dsh-client.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-agent-tool-surface-'));
const fixtureConfig = path.join(temp, 'fixture-config.json');
fs.writeFileSync(fixtureConfig, JSON.stringify({ devAgent: { enabled: true, mainSession: { mode: 'read-only' } } }), 'utf8');
const executable = process.env.DSH_DESKTOP_EXECUTABLE || path.join(process.env.LOCALAPPDATA, 'Programs/DeepSeek Harness/DeepSeek Harness.exe');
const cli = process.env.DSH_CLI_ENTRY || path.join(path.dirname(executable), 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js');

/**
 * 主会话必须真的拿到手的观察类工具。
 * 只列 preset 自己能提供的那部分：web_search 依赖 profile 里配好的搜索提供方，
 * mcp__dev__* 依赖 profile 的 mcp-dev 注册（都在真实 profile 里，不在这个临时 profile 里）。
 */
const REQUIRED = ['read', 'read_image', 'glob', 'grep', 'web_fetch', 'job_list'];
/** read-only 档位下调用会被守卫拒绝的写类工具。 */
const GUARDED_TOOL = 'write';

const requests = [];
let nextToolCall = null;
const modelServer = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks));
  const tools = (body.tools ?? []).map((tool) => tool.function?.name ?? tool.name).filter(Boolean);
  requests.push({ tools, messages: JSON.stringify(body.messages ?? []) });
  const call = nextToolCall;
  nextToolCall = null;
  const delta = call
    ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_fixture', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
    : { role: 'assistant', content: 'FIXTURE_DONE' };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`);
});

let child;
let output = '';
try {
  fs.mkdirSync(path.join(temp, 'home'), { recursive: true });
  await new Promise((resolve) => modelServer.listen(0, '127.0.0.1', resolve));
  const profile = path.join(temp, 'home/profiles/web');
  fs.mkdirSync(path.join(profile, 'node_modules'), { recursive: true });
  // 直接指向仓库里的 bundle：测的就是仓库里那份 presets/desktop-agent.patch.yml。
  fs.symlinkSync(path.join(root, 'plugins/qq-agent-presets'), path.join(profile, 'node_modules/qq-agent-presets'), 'junction');
  fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({
    name: 'fixture-web', private: true,
    dependencies: { 'qq-agent-presets': `link:${path.join(root, 'plugins/qq-agent-presets')}` },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'qq-agent-presets'] } },
  }));
  fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), '[]');

  const patch = [
    { id: 'credentials', disabled: false },
    { id: 'session-title-llm', disabled: true },
    { id: 'agent-default-model', config: { provider: 'fixture', model: 'fixture' } },
    {
      id: 'llm-pi-ai',
      config: {
        providers: {
          fixture: {
            api: 'openai-completions',
            apiKeyEnv: 'QQ_FIXTURE_MODEL_KEY',
            baseURL: `http://127.0.0.1:${modelServer.address().port}/v1`,
            models: [{ id: 'fixture', input: ['text', 'image'], contextWindow: 32000, maxTokens: 2048 }],
          },
        },
      },
    },
    // 让「只装自己需要的」也依旧读得到仓库约定：这里不挂 agent-instructions，保持最小。
  ];
  const patchFile = path.join(temp, 'fixture.yml');
  fs.writeFileSync(patchFile, yaml.dump(patch));

  const env = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'ComSpec']
    .filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  child = spawn(executable, ['--expose-internals', cli, '--profile', 'web', '--patch', patchFile, '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    cwd: temp,
    env: { ...env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: path.join(temp, 'home'), QQ_FIXTURE_MODEL_KEY: 'fixture', QQ_BRIDGE_CONFIG: fixtureConfig },
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { output = (output + data).slice(-32000); });

  let url;
  for (let i = 0; i < 600 && !url && child.exitCode === null; i += 1) {
    await delay(100);
    url = output.match(/http:\/\/127\.0\.0\.1:\d+\/?\?token=[\w-]+/)?.[0];
  }
  assert.ok(url, `fixture DSH 没有起来：${output.replace(/token=[\w-]+/g, 'token=<redacted>').slice(-4000)}`);

  const api = new NodeApiClient(new URL(url).origin, 20000, { token: new URL(url).searchParams.get('token') });
  const presets = unwrap(await api.agentPresets.list({}), 'agentPresets/list');
  const presetIds = (presets.presets ?? []).map((preset) => String(preset.id));
  assert.ok(presetIds.includes('desktop-agent'), `profile 里应有 desktop-agent preset：${JSON.stringify(presetIds)}`);

  const workspaceDir = path.join(temp, 'ws');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'hello.txt'), 'HELLO_FIXTURE\n', 'utf8');
  const ws = unwrap(await api.workspace.create({ path: workspaceDir }), 'workspace/create');
  const created = unwrap(await api.callUnary('session/create', {
    workspaceId: ws.workspace.workspaceId, agentPreset: 'desktop-agent',
  }), 'session/create');
  const sessionId = String(created.sessionId ?? '').trim();
  assert.ok(sessionId, 'session/create 必须返回 sessionId');

  const prompt = (text) => api.callUnary('session/prompt', { sessionId, mode: 'queue', content: [{ type: 'text', text }] });

  // 第一轮：普通对话，拿到模型实际看到的工具清单。
  const first = await prompt('fixture: 报个到');
  assert.ok(first?.result?.ok !== false, `session/prompt 失败：${JSON.stringify(first?.result).slice(0, 800)}`);
  for (let i = 0; i < 200 && requests.length < 1; i += 1) await delay(100);
  assert.ok(requests.length >= 1, `模型服务没收到请求：${output.slice(-2000)}`);
  const tools = requests[0].tools;
  const missing = REQUIRED.filter((name) => !tools.includes(name));
  assert.deepEqual(missing, [], `主会话缺少必需工具 ${missing.join(', ')}；实际 ${tools.length} 个：${tools.join(', ')}`);
  assert.ok(!tools.includes('apply_patch'), 'apply_patch 应在 preset 里关掉（applyPatch: false）');

  // 第二轮：让模型点名调用 write，确认守卫在真实分发链路上拒绝。
  nextToolCall = { name: GUARDED_TOOL, args: { file_path: path.join(workspaceDir, 'blocked.txt'), content: 'should not exist' } };
  await prompt('fixture: 写个文件试试');
  for (let i = 0; i < 300 && !requests.some((item) => item.messages.includes('移交 dev 子服务')); i += 1) await delay(100);
  const denial = requests.find((item) => item.messages.includes('移交 dev 子服务'));
  assert.ok(denial, `${GUARDED_TOOL} 调用没有被守卫拒绝；最后一条请求：${requests.at(-1)?.messages.slice(0, 1200)}`);
  assert.ok(denial.messages.includes('submit_plan'), '拒绝理由要指向 mcp__dev__submit_plan');
  assert.equal(fs.existsSync(path.join(workspaceDir, 'blocked.txt')), false, 'read-only 档位下 write 不应真的落盘');

  console.log(`✓ desktop-agent 工具面：${tools.length} 个工具，含 ${REQUIRED.join(', ')}`);
  console.log('✓ read-only 档位：write 调用被守卫拒绝，文件没有落盘');
} finally {
  try {
    if (process.platform === 'win32' && child?.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    else child?.kill();
  } catch {}
  try { if (child) await Promise.race([once(child, 'close'), delay(5000)]); } catch {}
  try { modelServer.closeAllConnections?.(); modelServer.close(); } catch {}
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
}
