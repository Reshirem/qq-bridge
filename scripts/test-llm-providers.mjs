// Isolated regression fixtures for unified bridge LLM/Decision provider registry and direct routes.
// No external network calls, production credentials, QQ peers, or DSH processes are used.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  LLM_PROVIDER_SECRETS_FILE,
  callProviderChat,
  createLlmProviderService,
  fetchRemoteModels,
  normalizeLlmProvidersConfig,
  resolveModelsListUrl,
  validateProviderInput,
  validateRoutesInput,
} from '../src/llm-providers.js';
import { createDecisionService, normalizeDecisionConfig } from '../src/decision-service.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const isolatedDshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-llm-prov-dsh-'));
const savedEnv = {
  DSH_HOME: process.env.DSH_HOME,
  OPENCODE_API_KEY: process.env.OPENCODE_API_KEY,
  OPENCODE_GO_API_KEY: process.env.OPENCODE_GO_API_KEY,
  OPENCODE_CONSOLE_API_KEY: process.env.OPENCODE_CONSOLE_API_KEY,
};
process.env.DSH_HOME = isolatedDshHome;
delete process.env.OPENCODE_API_KEY;
delete process.env.OPENCODE_GO_API_KEY;
delete process.env.OPENCODE_CONSOLE_API_KEY;

after(() => {
  for (const [key, val] of Object.entries(savedEnv)) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  fs.rmSync(isolatedDshHome, { recursive: true, force: true });
});

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-llm-prov-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('provider normalization, model kind defaults, and route validation enforce strict boundaries', () => {
  const fresh = normalizeLlmProvidersConfig(null);
  assert.ok(fresh.providers.some((p) => p.id === 'opencode-go' && p.preset === 'opencode-go'));
  assert.ok(fresh.providers.some((p) => p.id === 'opencode-console' && p.preset === 'opencode-console'));
  assert.equal(fresh.routes.memoryCurator.mode, 'provider');
  assert.equal(fresh.routes.memoryCurator.providerId, 'opencode-go');
  assert.equal(fresh.routes.memoryCurator.modelId, 'gemini-4-argon');
  assert.equal(fresh.routes.memoryCurator.implicit, true);
  assert.equal(fresh.routes.chatLearningText.mode, 'provider');
  assert.equal(fresh.routes.chatLearningVision.mode, 'provider');
  assert.equal(fresh.routes.memoryOrganizer.mode, 'provider');
  assert.equal(fresh.routes.memoryOrganizer.providerId, 'opencode-go');
  assert.equal(fresh.routes.memoryOrganizer.modelId, 'gemini-4-argon');
  assert.equal(fresh.routes.memoryOrganizer.implicit, true);

  // Implicit default falls back cleanly to DSH when unconfigured, and activates direct mode once key is ready.
  const noKeySvc = createLlmProviderService({ stateDir: '', getConfig: () => fresh, readDsh: () => '' });
  assert.equal(noKeySvc.isRouteDirect('memoryCurator'), false);
  assert.equal(noKeySvc.isRouteDirect('memoryOrganizer'), false);
  const withKeySvc = createLlmProviderService({
    stateDir: '',
    getConfig: () => fresh,
    readDsh: (name) => (name === 'OPENCODE_API_KEY' ? 'oc-key-from-dsh' : ''),
  });
  assert.equal(withKeySvc.isRouteDirect('memoryCurator'), true);
  assert.equal(withKeySvc.isRouteDirect('memoryOrganizer'), true);
  const explicitDsh = normalizeLlmProvidersConfig({
    routes: { memoryCurator: { mode: 'dsh' }, memoryOrganizer: { mode: 'dsh' } },
  });
  const dshSvc = createLlmProviderService({
    stateDir: '',
    getConfig: () => explicitDsh,
    readDsh: (name) => (name === 'OPENCODE_API_KEY' ? 'oc-key-from-dsh' : ''),
  });
  assert.equal(dshSvc.isRouteDirect('memoryCurator'), false);
  assert.equal(dshSvc.isRouteDirect('memoryOrganizer'), false);

  // Default model kind is 'llm', and radio switch allows 'decision'.
  const added = validateProviderInput({
    id: 'dogeapi',
    name: 'DogeAPI',
    preset: 'custom',
    baseUrl: 'https://relay.invalid/v1/chat/completions',
    systemOneUrl: 'https://relay.invalid/systemone/v1/systemone',
    apiKey: 'secret-provider-key-123456',
    models: [
      { id: 'gemini-4-hydrogen', label: 'Gemini Hydrogen' }, // omitted kind -> defaults to 'llm'
      { id: 'fast-decider', kind: 'decision', supportsImages: false },
    ],
  }, fresh);
  assert.equal(added.provider.models[0].kind, 'llm');
  assert.equal(added.provider.models[0].supportsImages, true);
  assert.equal(added.provider.models[1].kind, 'decision');
  assert.equal(added.provider.models[1].supportsImages, false);
  assert.equal(added.secretAction.action, 'set');
  assert.equal(added.secretAction.val, 'secret-provider-key-123456');
  assert.equal(added.nextConfig.providers.find((p) => p.id === 'dogeapi').apiKey, undefined);

  // Reject reserved IDs, embedded URL credentials, and decision model without systemOneUrl.
  assert.throws(() => validateProviderInput({ id: 'dsh', name: 'Bad', preset: 'custom', baseUrl: 'https://a.invalid/v1', models: [] }, fresh), /保留/);
  assert.throws(() => validateProviderInput({ id: 'badurl', name: 'Bad', preset: 'custom', baseUrl: 'https://user:pass@a.invalid/v1', models: [] }, fresh), /凭据/);
  assert.throws(() => validateProviderInput({
    id: 'no-sys', name: 'NoSys', preset: 'custom', baseUrl: 'https://a.invalid/v1',
    models: [{ id: 'dec-1', kind: 'decision' }],
  }, fresh), /System One/);

  // Route validation allows 'llm' models and rejects 'decision' models for generation tasks (including memoryOrganizer).
  const routesOk = validateRoutesInput({
    routes: {
      memoryCurator: { mode: 'provider', providerId: 'dogeapi', modelId: 'gemini-4-hydrogen' },
      chatLearningText: { mode: 'provider', providerId: 'dogeapi', modelId: 'gemini-4-hydrogen' },
      chatLearningVision: { mode: 'provider', providerId: 'dogeapi', modelId: 'gemini-4-hydrogen' },
      memoryOrganizer: { mode: 'provider', providerId: 'dogeapi', modelId: 'gemini-4-hydrogen' },
    },
  }, added.nextConfig);
  assert.equal(routesOk.nextConfig.routes.memoryCurator.mode, 'provider');
  assert.equal(routesOk.nextConfig.routes.memoryCurator.modelId, 'gemini-4-hydrogen');
  assert.equal(routesOk.nextConfig.routes.memoryOrganizer.mode, 'provider');
  assert.equal(routesOk.nextConfig.routes.memoryOrganizer.modelId, 'gemini-4-hydrogen');

  assert.throws(() => validateRoutesInput({
    routes: { memoryCurator: { mode: 'provider', providerId: 'dogeapi', modelId: 'fast-decider' } },
  }, added.nextConfig), /决策模型/);

  assert.throws(() => validateRoutesInput({
    routes: { memoryOrganizer: { mode: 'provider', providerId: 'dogeapi', modelId: 'fast-decider' } },
  }, added.nextConfig), /决策模型/);
});

test('OpenCode presets send official endpoints + x-opencode-session with honest User-Agent; custom rejects redirects', async () => {
  const seen = [];
  const res = await callProviderChat({
    preset: 'opencode-go',
    key: 'oc-fixture-key',
    model: 'gemini-4-argon',
    system: 'sys',
    messages: [{ role: 'user', content: 'hi' }],
    sessionId: 'qq-bridge-curator',
    transport: async (req) => {
      seen.push(req);
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          model: 'gemini-4-argon',
          choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }],
          usage: {
            prompt_tokens: 1000,
            prompt_tokens_details: { cached_tokens: 400 },
            completion_tokens: 50,
            total_tokens: 1050,
          },
        }),
      };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(seen[0].url, 'https://opencode.ai/inference/go/openai/v1/chat/completions');
  assert.equal(seen[0].headers['user-agent'], 'qq-bridge/1.0');
  assert.equal(seen[0].headers['x-opencode-session'], 'qq-bridge-curator');
  assert.equal(seen[0].headers.authorization, 'Bearer oc-fixture-key');
  // OpenAI prompt_tokens (1000) minus cached_tokens (400) -> uncached inputTokens = 600.
  assert.deepEqual(res.usage, {
    inputTokens: 600,
    cacheReadTokens: 400,
    cacheWriteTokens: 0,
    outputTokens: 50,
    totalTokens: 1050,
  });

  // Custom endpoint over real loopback HTTP rejects 3xx redirects and omits x-opencode-session.
  const srv = http.createServer((req, resHttp) => {
    assert.equal(req.headers['x-opencode-session'], undefined);
    resHttp.writeHead(302, { location: 'http://127.0.0.1:9999/other' });
    resHttp.end();
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  try {
    const redir = await callProviderChat({
      preset: 'custom',
      baseUrl: `http://127.0.0.1:${srv.address().port}/v1/chat/completions`,
      key: 'custom-key',
      model: 'test-model',
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(redir.ok, false);
    assert.match(redir.message, /重定向/);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('bridge /api/llm-providers enforces console isolation, secret storage, and direct curator/learning execution', async () => {
  const requests = [];
  let failPrimaryCurator = true;
  let invalidJsonOnce = true;

  const mockLlmServer = http.createServer(async (req, res) => {
    if (req.url === '/v1/models' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'zeta-model', owned_by: 'relay' },
          { id: 'alpha-model', display_name: 'Alpha Display', owned_by: 'google' },
          { id: 'fast-text', owned_by: 'relay' },
          { id: 'alpha-model', owned_by: 'dup' },
        ],
      }));
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({ url: req.url, auth: req.headers.authorization, body });

    if (req.url === '/systemone/v1/systemone') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        answers: { action: { choice: 'ignore', confidence: 0.94 } },
        usage: { opencode: { allowance: 0.0001, tokens: 100 } },
      }));
      return;
    }

    if (body.model === 'curator-primary' && failPrimaryCurator) {
      failPrimaryCurator = false;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'temporary overload' } }));
      return;
    }

    const sysText = body.messages?.[0]?.content || '';
    let content = '{"ok":true,"ping":"pong"}';
    if (sysText.includes('旧记忆回顾员')) {
      content = JSON.stringify({ action: 'keep', members: [], content: '', reason: '内容独立，保持原样' });
    } else if (sysText.includes('商城表情包的视觉注解员')) {
      const userPart = Array.isArray(body.messages?.[1]?.content) ? body.messages[1].content[0].text : '';
      const meta = JSON.parse(userPart);
      content = JSON.stringify({
        stickers: meta.pageStickers.map((s) => ({
          id: s.id,
          description: `第${s.id}张表情说明`,
          tags: ['可爱'],
          usage: '卖萌',
        })),
      });
    } else if (sysText.includes('黑话、表情包与群友基础画像')) {
      if (invalidJsonOnce && body.messages.length === 2) {
        invalidJsonOnce = false;
        content = 'not valid json {{{';
      } else {
        const hasImg = Array.isArray(body.messages?.[1]?.content)
          && body.messages[1].content.some((p) => p?.type === 'image_url');
        content = JSON.stringify({
          slang: [{ content: '抽象', evidenceIds: ['m1'], confidence: 0.9, meaning: '搞怪', usage: '调侃' }],
          stickers: hasImg ? [{ id: 'learned:img1', isSticker: true, description: '大笑表情', tags: ['开心'], usage: '好笑时发' }] : [],
          people: [],
        });
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      model: body.model,
      choices: [{ finish_reason: 'stop', message: { content } }],
      usage: { prompt_tokens: 200, completion_tokens: 40, total_tokens: 240 },
    }));
  });
  await new Promise((resolve) => mockLlmServer.listen(0, '127.0.0.1', resolve));
  const baseOrigin = `http://127.0.0.1:${mockLlmServer.address().port}`;

  const h = await bridgeHarness({
    files: {
      'state/desktop-agent.json': { sessionId: 'main-session', agentToken: 'a'.repeat(64) },
    },
  });
  let dshSessionsCreated = 0;
  h.api.sessions.create = async () => {
    dshSessionsCreated += 1;
    throw new Error('DSH session must not be created when bridge-direct provider mode is active');
  };
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const consoleUrl = (p) => `http://127.0.0.1:${server.address().port}${p}`;
    const consoleHeaders = { 'content-type': 'application/json', 'x-console-token': 'fixture-console-token' };

    // 1. Unauthenticated callers get 401; agent tokens/call headers get 403 even alongside console token.
    const unauthDenied = await fetch(consoleUrl('/api/llm-providers'), {
      headers: { 'x-agent-token': 'a'.repeat(64) },
    });
    assert.equal(unauthDenied.status, 401);
    const agentDenied = await fetch(consoleUrl('/api/llm-providers'), {
      headers: { 'x-console-token': 'fixture-console-token', 'x-agent-token': 'a'.repeat(64), 'x-agent-call': '1' },
    });
    assert.equal(agentDenied.status, 403);

    // 2. Save custom provider with isolated secret + both LLM and Decision models.
    const secretVal = 'bridge-provider-secret-9988776655';
    const saveProv = await fetch(consoleUrl('/api/llm-providers/provider'), {
      method: 'POST',
      headers: consoleHeaders,
      body: JSON.stringify({
        id: 'local-relay',
        name: '本地中转',
        preset: 'custom',
        baseUrl: `${baseOrigin}/v1/chat/completions`,
        systemOneUrl: `${baseOrigin}/systemone/v1/systemone`,
        apiKey: secretVal,
        models: [
          { id: 'curator-primary', label: '回顾主模型', kind: 'llm', supportsImages: false },
          { id: 'curator-fallback', label: '回顾备选', kind: 'llm', supportsImages: true },
          { id: 'fast-text', label: '纯文本学习', kind: 'llm', supportsImages: false },
          { id: 'fast-vision', label: '视觉学习', kind: 'llm', supportsImages: true },
          { id: 'local-decider', label: '本地决策', kind: 'decision', supportsImages: true },
        ],
      }),
    });
    assert.equal(saveProv.status, 200);
    const saveProvBody = await saveProv.json();
    assert.equal(saveProvBody.ok, true);
    assert.doesNotMatch(JSON.stringify(saveProvBody), new RegExp(secretVal), 'API response must never echo saved secret');

    const storedConfig = JSON.parse(fs.readFileSync(path.join(h.temp, 'config.json'), 'utf8'));
    assert.doesNotMatch(JSON.stringify(storedConfig), new RegExp(secretVal), 'config.json must never contain literal provider key');
    const storedSecrets = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', LLM_PROVIDER_SECRETS_FILE), 'utf8'));
    assert.equal(storedSecrets.keys['local-relay'], secretVal);

    // 3. Fetch models via /api/llm-providers/models (both saved & unsaved draft) and test both kinds.
    const fetchModelsAgentDenied = await fetch(consoleUrl('/api/llm-providers/models'), {
      method: 'POST',
      headers: { ...consoleHeaders, 'x-agent-token': 'a'.repeat(64), 'x-agent-call': '1' },
      body: JSON.stringify({ providerId: 'local-relay' }),
    });
    assert.equal(fetchModelsAgentDenied.status, 403);

    const fetchModelsRes = await fetch(consoleUrl('/api/llm-providers/models'), {
      method: 'POST',
      headers: consoleHeaders,
      body: JSON.stringify({
        providerId: 'local-relay',
        draftProvider: {
          id: 'local-relay',
          name: '本地中转',
          preset: 'custom',
          baseUrl: `${baseOrigin}/v1/chat/completions`,
        },
      }),
    });
    assert.equal(fetchModelsRes.status, 200);
    const fetchModelsBody = await fetchModelsRes.json();
    assert.equal(fetchModelsBody.ok, true);
    assert.equal(fetchModelsBody.url, `${baseOrigin}/v1/models`);
    assert.deepEqual(fetchModelsBody.models.map((m) => m.id), ['alpha-model', 'fast-text', 'zeta-model']);
    assert.equal(fetchModelsBody.models[0].label, 'Alpha Display');

    const testLlm = await fetch(consoleUrl('/api/llm-providers/test'), {
      method: 'POST',
      headers: consoleHeaders,
      body: JSON.stringify({ providerId: 'local-relay', modelId: 'fast-text' }),
    });
    assert.equal(testLlm.status, 200);
    assert.equal((await testLlm.json()).kind, 'llm');

    const testDec = await fetch(consoleUrl('/api/llm-providers/test'), {
      method: 'POST',
      headers: consoleHeaders,
      body: JSON.stringify({ providerId: 'local-relay', modelId: 'local-decider' }),
    });
    assert.equal(testDec.status, 200);
    const testDecBody = await testDec.json();
    assert.equal(testDecBody.kind, 'decision');
    assert.equal(testDecBody.action, 'ignore');

    // 4. Assign direct routes for memoryCurator (with fallback), chatLearningText, and chatLearningVision.
    const saveRoutes = await fetch(consoleUrl('/api/llm-providers/routes'), {
      method: 'POST',
      headers: consoleHeaders,
      body: JSON.stringify({
        routes: {
          memoryCurator: {
            mode: 'provider',
            providerId: 'local-relay',
            modelId: 'curator-primary',
            fallbackProviderId: 'local-relay',
            fallbackModelId: 'curator-fallback',
          },
          chatLearningText: { mode: 'provider', providerId: 'local-relay', modelId: 'fast-text' },
          chatLearningVision: { mode: 'provider', providerId: 'local-relay', modelId: 'fast-vision' },
        },
      }),
    });
    assert.equal(saveRoutes.status, 200);

    // Deleting an in-use provider must be rejected with 409.
    const delBlocked = await fetch(consoleUrl('/api/llm-providers/provider/delete'), {
      method: 'POST',
      headers: consoleHeaders,
      body: JSON.stringify({ id: 'local-relay' }),
    });
    assert.equal(delBlocked.status, 409);

    // 5. Run curator directly -> primary 503 automatically falls back to curator-fallback with 0 DSH sessions.
    const curatorOut = await h.analyzeCuratorGroup({
      key: 'qq/group:100',
      rows: [
        { memoryId: 'm1', content: '记录一', metadata: { sourceContext: 'group:100' } },
        { memoryId: 'm2', content: '记录二', metadata: { sourceContext: 'group:100' } },
      ],
    });
    assert.equal(JSON.parse(curatorOut.text).action, 'keep');

    // 6. Run text chat-learning directly -> invalid JSON retries once and succeeds.
    const textLearnOut = await h.runVisualLearning(JSON.stringify({ key: 'group:100', messages: [{ id: 'm1', text: '太抽象了' }] }), [], undefined, 'chat');
    assert.equal(textLearnOut.slang[0].content, '抽象');
    assert.ok(textLearnOut.usage.inputTokens > 0);

    // 7. Run vision chat-learning directly -> passes multimodal image_url without MCP.
    const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
    const visionLearnOut = await h.runVisualLearning(
      JSON.stringify({ key: 'group:100', messages: [], images: [{ id: 'learned:img1' }] }),
      [{ id: 'learned:img1', mimeType: 'image/png', data: pngB64 }],
      undefined,
      'chat'
    );
    assert.equal(visionLearnOut.stickers[0].id, 'learned:img1');

    // 8. Run market pack directly -> 5 stickers split into 2 pages (4 + 1) and merged cleanly.
    const marketImages = Array.from({ length: 5 }, (_, i) => ({ id: i + 1, mimeType: 'image/png', data: pngB64 }));
    const marketTask = JSON.stringify({
      pack: '测试包',
      pages: 2,
      stickers: marketImages.map((img) => ({ id: img.id, name: `图${img.id}`, keywords: [] })),
    });
    const marketOut = await h.runVisualLearning(marketTask, marketImages, undefined, 'market');
    assert.equal(marketOut.stickers.length, 5);
    assert.deepEqual(Array.from(marketOut.stickers, (s) => s.id), [1, 2, 3, 4, 5]);

    assert.equal(dshSessionsCreated, 0, 'all direct runs must bypass DSH session creation');
    assert.ok(requests.some((r) => r.body.model === 'curator-primary'));
    assert.ok(requests.some((r) => r.body.model === 'curator-fallback'));
    assert.ok(requests.some((r) => r.body.model === 'fast-text'));
    assert.ok(requests.some((r) => r.body.model === 'fast-vision'));
    assert.ok(requests.every((r) => r.auth === `Bearer ${secretVal}`));

    // 9. Decision status exposes the custom provider and its decision/llm models.
    const decStatusRes = await fetch(consoleUrl('/api/decision/status'), {
      headers: { 'x-console-token': 'fixture-console-token' },
    });
    assert.equal(decStatusRes.status, 200);
    const decStatus = await decStatusRes.json();
    assert.ok(decStatus.decision.catalog.registryProviders.some((p) => p.id === 'local-relay'));
    assert.ok(decStatus.decision.catalog.registryDecisionModels.some((m) => m.providerId === 'local-relay' && m.modelId === 'local-decider'));
    assert.ok(decStatus.decision.catalog.registryLlmModels.some((m) => m.providerId === 'local-relay' && m.modelId === 'fast-text'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await h.close();
    await new Promise((resolve) => mockLlmServer.close(resolve));
  }
});

test('decisionService resolves custom registry provider for both System One decisions and role distillation', async (t) => {
  const dir = makeTempDir(t);
  const provConfig = validateProviderInput({
    id: 'my-hub',
    name: 'My Hub',
    preset: 'custom',
    baseUrl: 'https://hub.invalid/v1/chat/completions',
    systemOneUrl: 'https://hub.invalid/systemone/v1/systemone',
    apiKey: 'hub-secret-key-000111222',
    models: [
      { id: 'hub-llm', kind: 'llm', supportsImages: true },
      { id: 'hub-dec', kind: 'decision', supportsImages: false },
    ],
  }, normalizeLlmProvidersConfig(null));

  const llmService = createLlmProviderService({
    stateDir: dir,
    getConfig: () => provConfig.nextConfig,
    readDsh: () => '',
  });
  llmService.applyProviderSecretUpdate('my-hub', provConfig.secretAction);

  const calls = [];
  const decisionCfg = normalizeDecisionConfig({
    enabled: true,
    provider: 'my-hub',
    roleProfile: { provider: 'my-hub', model: 'hub-llm', fallbackToMemoryLlm: false },
    modules: {
      groupWake: { enabled: true, dryRun: false, model: 'hub-dec', fallbackModel: '' },
    },
  }, { providerIds: ['my-hub'] });

  const decService = createDecisionService({
    stateDir: dir,
    getConfig: () => decisionCfg,
    llmProviders: llmService,
    readActiveRole: () => ({ name: '测试角色', content: '性格活泼，喜欢聊天。' }),
    transport: async (req) => {
      calls.push(req);
      if (req.url.endsWith('/chat/completions')) {
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            choices: [{ message: { content: '【身份与指代】测试角色\n【高兴趣/应唤醒】聊天\n【低兴趣/应忽略】刷屏\n【其他边界】礼貌' } }],
            usage: { prompt_tokens: 20, completion_tokens: 20 },
          }),
        };
      }
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          answers: {
            addressed_or_relevant: { noul: 0.1 },
            action: { choice: 'ignore', confidence: 0.92 },
            interest: { score: 0.1 },
          },
          usage: { opencode: { allowance: 0.0001, tokens: 50 } },
        }),
      };
    },
  });

  const rp = await decService.getRoleProfile({ forceRefresh: true });
  assert.match(rp.profileText, /【身份与指代】/);
  const wake = await decService.evaluateGroupWake({
    groupKey: 'group:42',
    mode: 'cold',
    messages: [{ id: '1', sender: '甲', userId: '11', text: '今天吃啥', time: Date.now() }],
    images: [{ mimeType: 'image/png', data: 'AAAA' }],
  });
  assert.equal(wake.evaluated, true);
  assert.equal(wake.action, 'ignore');
  // hub-dec declared supportsImages=false in registry -> image must be stripped cleanly.
  const sysCall = calls.find((c) => c.url === 'https://hub.invalid/systemone/v1/systemone');
  assert.ok(sysCall);
  assert.equal(sysCall.headers.authorization, 'Bearer hub-secret-key-000111222');
  assert.equal(typeof JSON.parse(sysCall.body).state, 'string', 'supportsImages=false must strip image_url parts');
});

test('resolveModelsListUrl and fetchRemoteModels handle OpenCode presets, custom URLs, and alternate JSON shapes', async () => {
  assert.equal(resolveModelsListUrl('opencode-go', ''), 'https://opencode.ai/inference/go/openai/v1/models');
  assert.equal(resolveModelsListUrl('opencode-console', ''), 'https://opencode.ai/inference/openai/v1/models');
  assert.equal(resolveModelsListUrl('custom', 'https://relay.invalid/v1/chat/completions'), 'https://relay.invalid/v1/models');
  assert.equal(resolveModelsListUrl('custom', 'https://relay.invalid/v1/'), 'https://relay.invalid/v1/models');
  assert.equal(resolveModelsListUrl('custom', 'https://relay.invalid/v1/models'), 'https://relay.invalid/v1/models');

  const seen = [];
  const res = await fetchRemoteModels({
    preset: 'opencode-go',
    key: 'oc-models-key',
    transport: async (req) => {
      seen.push(req);
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({ models: ['b-model', { id: 'a-model', owned_by: 'google' }] }),
      };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(seen[0].method, 'GET');
  assert.equal(seen[0].url, 'https://opencode.ai/inference/go/openai/v1/models');
  assert.equal(seen[0].headers['user-agent'], 'qq-bridge/1.0');
  assert.equal(seen[0].headers.authorization, 'Bearer oc-models-key');
  assert.deepEqual(res.models.map((m) => m.id), ['a-model', 'b-model']);
});

test('runRouteToolLoop preserves reasoning/thought metadata across steps, sums usage, and guards mid-loop fallback', async () => {
  const baseCfg = validateRoutesInput({
    routes: {
      memoryOrganizer: {
        mode: 'provider',
        providerId: 'opencode-go',
        modelId: 'gemini-4-argon',
        fallbackProviderId: 'opencode-go',
        fallbackModelId: 'qwen3.8-flash',
      },
    },
  }, normalizeLlmProvidersConfig(null)).nextConfig;

  const sentPayloads = [];
  const stepUsages = [];
  const svc = createLlmProviderService({
    stateDir: '',
    getConfig: () => baseCfg,
    readDsh: (name) => (name === 'OPENCODE_API_KEY' ? 'oc-tool-key' : ''),
    transport: async (req) => {
      const body = JSON.parse(req.body);
      sentPayloads.push({ headers: req.headers, body });
      if (sentPayloads.length === 1) {
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            model: 'gemini-4-argon',
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                reasoning_content: 'thinking step 1',
                tool_calls: [{
                  id: 'call_sig_1',
                  type: 'function',
                  extra_content: { google: { thought_signature: 'sig-abc-123' } },
                  function: { name: 'echo_tool', arguments: '{"q":"hello"}' },
                }],
              },
            }],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          }),
        };
      }
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          model: 'gemini-4-argon',
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ALL DONE' } }],
          usage: { prompt_tokens: 180, prompt_tokens_details: { cached_tokens: 80 }, completion_tokens: 15, total_tokens: 195 },
        }),
      };
    },
  });

  const out = await svc.runRouteToolLoop('memoryOrganizer', {
    system: 'sys prompt',
    messages: [{ role: 'user', content: 'start' }],
    tools: [{ type: 'function', function: { name: 'echo_tool', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }],
    sessionId: 'qq-bridge-org-chunk1',
    onStepUsage: (u) => stepUsages.push(u),
    onToolCall: async ({ name, rawArguments }) => JSON.stringify({ echoed: name, args: JSON.parse(rawArguments) }),
  });

  assert.equal(out.ok, true);
  assert.equal(out.text, 'ALL DONE');
  assert.equal(out.steps, 2);
  assert.equal(out.usedFallback, false);
  assert.equal(sentPayloads.length, 2);
  assert.equal(sentPayloads[0].headers['x-opencode-session'], 'qq-bridge-org-chunk1');
  assert.equal(sentPayloads[1].headers['x-opencode-session'], 'qq-bridge-org-chunk1');
  const secondMsgs = sentPayloads[1].body.messages;
  assert.equal(secondMsgs[2].role, 'assistant');
  assert.equal(secondMsgs[2].reasoning_content, 'thinking step 1');
  assert.deepEqual(secondMsgs[2].tool_calls[0].extra_content, { google: { thought_signature: 'sig-abc-123' } });
  assert.equal(secondMsgs[3].role, 'tool');
  assert.equal(secondMsgs[3].tool_call_id, 'call_sig_1');
  assert.equal(stepUsages.length, 2);
  assert.equal(out.usage.inputTokens, 200);
  assert.equal(out.usage.cacheReadTokens, 80);
  assert.equal(out.usage.outputTokens, 35);

  // Fallback allowed when primary fails BEFORE any tool runs.
  const fbCalls = [];
  const fbSvc = createLlmProviderService({
    stateDir: '',
    getConfig: () => baseCfg,
    readDsh: (name) => (name === 'OPENCODE_API_KEY' ? 'oc-tool-key' : ''),
    transport: async (req) => {
      const body = JSON.parse(req.body);
      fbCalls.push(body.model);
      if (body.model === 'gemini-4-argon') {
        return { status: 503, headers: {}, text: '{"error":{"message":"overloaded"}}' };
      }
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          model: body.model,
          choices: [{ finish_reason: 'stop', message: { content: 'FALLBACK OK' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      };
    },
  });
  const fbOut = await fbSvc.runRouteToolLoop('memoryOrganizer', {
    messages: [{ role: 'user', content: 'go' }],
    onToolCall: async () => '{}',
  });
  assert.equal(fbOut.usedFallback, true);
  assert.equal(fbOut.model, 'qwen3.8-flash');
  assert.deepEqual(fbCalls, ['gemini-4-argon', 'qwen3.8-flash']);

  // Fallback MUST NOT trigger after a tool has already executed on the primary model.
  let stepCount = 0;
  const noFbModels = [];
  const noFbSvc = createLlmProviderService({
    stateDir: '',
    getConfig: () => baseCfg,
    readDsh: (name) => (name === 'OPENCODE_API_KEY' ? 'oc-tool-key' : ''),
    transport: async (req) => {
      const body = JSON.parse(req.body);
      noFbModels.push(body.model);
      stepCount += 1;
      if (stepCount === 1) {
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'c1', type: 'function', function: { name: 'echo_tool', arguments: '{}' } }],
              },
            }],
          }),
        };
      }
      return { status: 502, headers: {}, text: '{"error":{"message":"upstream dropped mid-turn"}}' };
    },
  });
  await assert.rejects(
    () => noFbSvc.runRouteToolLoop('memoryOrganizer', {
      messages: [{ role: 'user', content: 'go' }],
      onToolCall: async () => '{"ok":true}',
    }),
    /HTTP 502/
  );
  assert.deepEqual(noFbModels, ['gemini-4-argon', 'gemini-4-argon']);
});

test('bridge-direct memory-organizer runs 5-tool memoryGateway loop, persists chunkReceipts, tracks usage, and enforces invariants', async () => {
  const jobId = 'manual:direct-org:1';
  let scenario = 'happy';
  let llmStep = 0;
  const llmRequests = [];
  const gwCalls = { search: [], read: [], save: [], replace: [], remove: [] };

  const mockLlmServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    llmRequests.push(body);
    llmStep += 1;

    const send = (message, finishReason = 'stop', usage = { prompt_tokens: 150, completion_tokens: 30, total_tokens: 180 }) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: body.model, choices: [{ finish_reason: finishReason, message }], usage }));
    };

    if (scenario === 'happy') {
      if (llmStep === 1) {
        return send({
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 't1', type: 'function', function: { name: 'memory_search', arguments: JSON.stringify({ query: '饮料偏好', limit: 5, origin: 'qq' }) } },
            { id: 't2', type: 'function', function: { name: 'memory_read', arguments: JSON.stringify({ memoryId: 'missing-id' }) } },
            { id: 't3', type: 'function', function: { name: 'memory_read', arguments: JSON.stringify({ memoryId: 'mem-old-1' }) } },
          ],
        }, 'tool_calls');
      }
      if (llmStep === 2) {
        // Deliberately send bad externalId first -> bridge rejects before Gateway and lets model self-correct.
        return send({
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 't4', type: 'function', function: { name: 'memory_save', arguments: JSON.stringify({ content: '小明喜欢乌龙茶', origin: 'qq', externalId: 'bad-id' }) } },
          ],
        }, 'tool_calls');
      }
      if (llmStep === 3) {
        const prevToolMsg = body.messages.at(-1);
        assert.equal(prevToolMsg.role, 'tool');
        assert.match(prevToolMsg.content, /externalId 缺失或格式无效/);
        return send({
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 't5',
              type: 'function',
              function: {
                name: 'memory_save',
                arguments: JSON.stringify({
                  content: 'group:456 的小明（111）明确提到喜欢无糖乌龙茶。',
                  origin: 'qq',
                  tags: ['偏好'],
                  participants: ['小明(111)'],
                  sourceContext: 'sourceSession=src-main seq=0..1 group:456',
                  confidence: 'firsthand',
                  evidenceReferences: ['seq:0'],
                  externalId: `qq-bridge:organizer:${jobId}:chunk-1:item-1`,
                }),
              },
            },
            {
              id: 't6',
              type: 'function',
              function: {
                name: 'memory_replace',
                arguments: JSON.stringify({
                  memoryIds: '["mem-old-1"]',
                  content: '更新后的旧记录：小明常喝无糖乌龙茶与美式咖啡。',
                  origin: 'qq',
                  sourceContext: 'sourceSession=src-main seq=0..1 group:456',
                  confidence: 'firsthand',
                  evidenceReferences: ['seq:1'],
                  externalId: `qq-bridge:organizer:${jobId}:chunk-1:item-2`,
                  reason: '合并新偏好',
                }),
              },
            },
          ],
        }, 'tool_calls');
      }
      return send({ role: 'assistant', content: '本段已整理完成。MEMORY_ORGANIZER_DONE' }, 'stop');
    }

    if (scenario === 'unauthorized_tool') {
      if (llmStep === 1) {
        return send({
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'bad1', type: 'function', function: { name: 'qq_send_message', arguments: '{"text":"hi"}' } }],
        }, 'tool_calls');
      }
      return send({ role: 'assistant', content: 'MEMORY_ORGANIZER_DONE MEMORY_ORGANIZER_NO_CHANGE' }, 'stop');
    }

    if (scenario === 'missing_done') {
      return send({ role: 'assistant', content: '没有值得记录的新内容。' }, 'stop');
    }

    return send({ role: 'assistant', content: 'MEMORY_ORGANIZER_DONE MEMORY_ORGANIZER_NO_CHANGE' }, 'stop');
  });
  await new Promise((resolve) => mockLlmServer.listen(0, '127.0.0.1', resolve));
  const baseOrigin = `http://127.0.0.1:${mockLlmServer.address().port}`;

  const sourceRecords = [
    { seq: 0, type: 'user/message', data: { content: '今天群友小明说他超爱无糖乌龙茶' } },
    { seq: 1, type: 'assistant/message', data: { content: '记下了，他之前也说过常喝美式。' } },
  ];

  const h = await bridgeHarness({
    config: {
      llmProviders: {
        providers: [{
          id: 'local-org',
          name: '本地整理供应商',
          preset: 'custom',
          baseUrl: `${baseOrigin}/v1/chat/completions`,
          models: [{ id: 'org-llm', label: '整理模型', kind: 'llm', supportsImages: false }],
        }],
        routes: {
          memoryOrganizer: { mode: 'provider', providerId: 'local-org', modelId: 'org-llm', timeoutMs: 30000 },
        },
      },
    },
    files: {
      'state/desktop-agent.json': { sessionId: 'src-main', agentToken: 'a'.repeat(64) },
      [`state/${LLM_PROVIDER_SECRETS_FILE}`]: { version: 1, keys: { 'local-org': 'org-secret-token-123' } },
      'state/memory-organizer.json': {
        version: 1,
        sources: { 'src-main': { lastProcessedSeq: -1, lastScheduledSeq: 1 } },
        sessionsByDay: {},
        restScheduledDays: [],
        jobs: [{
          jobId,
          kind: 'manual',
          sourceSessionId: 'src-main',
          fromSeq: -1,
          throughSeq: 1,
          triggerSeq: null,
          day: '2026-12-01',
          status: 'queued',
          progress: { stage: '排队中', completed: 0, total: null },
          modelSelection: null,
          organizerSessionId: '',
          organizerSessionIds: [],
          createdAt: 1000,
          updatedAt: 1000,
          error: '',
          result: null,
        }],
      },
    },
    globals: {
      createAMemorixGateway: () => ({
        status: () => ({ configured: true }),
        search: async (params) => { gwCalls.search.push(params); return { items: [{ memoryId: 'mem-old-1', content: '小明喝美式' }] }; },
        read: async (params) => {
          gwCalls.read.push(params);
          if (params.memoryId === 'missing-id') return null;
          return { memoryId: params.memoryId, content: '小明喝美式', origin: 'qq' };
        },
        save: async (params) => { gwCalls.save.push(params); return { storedIds: ['mem-new-1'], skippedIds: [] }; },
        replace: async (params) => { gwCalls.replace.push(params); return { memoryId: 'mem-rep-1', deletedIds: params.memoryIds, retainedIds: [] }; },
        remove: async (params) => { gwCalls.remove.push(params); return { deleted: true, memoryId: params.memoryId }; },
      }),
    },
  });

  let dshSessionsCreated = 0;
  h.api.sessions.create = async () => {
    dshSessionsCreated += 1;
    throw new Error('DSH organizer session must not be created in bridge-direct mode');
  };
  h.api.callUnary = async (method, params) => {
    if (method === 'session/page' && params?.address?.sessionId === 'src-main') {
      return { result: { ok: true, value: { records: sourceRecords, hasMore: false } } };
    }
    throw new Error(`unexpected DSH callUnary in direct organizer test: ${method}`);
  };

  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const consoleUrl = (p) => `http://127.0.0.1:${server.address().port}${p}`;
    const consoleHeaders = { 'content-type': 'application/json', 'x-console-token': 'fixture-console-token' };

    await h.runMemoryOrganizerQueue();

    assert.equal(dshSessionsCreated, 0);
    assert.equal(llmRequests.length, 4);
    // Strict 5-tool schema exposed to model.
    assert.deepEqual(
      llmRequests[0].tools.map((t) => t.function.name),
      ['memory_search', 'memory_read', 'memory_save', 'memory_replace', 'memory_forget']
    );
    assert.equal(gwCalls.search.length, 1);
    assert.equal(gwCalls.read.length, 2);
    assert.equal(gwCalls.save.length, 1, 'invalid externalId save must be blocked before memoryGateway');
    assert.equal(gwCalls.save[0].externalId, `qq-bridge:organizer:${jobId}:chunk-1:item-1`);
    assert.equal(gwCalls.save[0].metadata.confidence, 'firsthand');
    assert.equal(gwCalls.replace.length, 1);
    assert.deepEqual(Array.from(gwCalls.replace[0].memoryIds), ['mem-old-1']);
    assert.equal(gwCalls.replace[0].externalId, `qq-bridge:organizer:${jobId}:chunk-1:item-2`);

    const persisted = JSON.parse(fs.readFileSync(path.join(h.temp, 'state/memory-organizer.json'), 'utf8'));
    const doneJob = persisted.jobs.find((j) => j.jobId === jobId);
    assert.equal(doneJob.status, 'completed');
    assert.deepEqual(doneJob.result, { memoryWrites: 2, newMemories: 2, noChange: false });
    assert.equal(doneJob.organizerSessionId, '');
    assert.deepEqual(doneJob.organizerSessionIds, []);
    assert.equal(doneJob.modelSelection.provider, 'local-org');
    assert.equal(doneJob.modelSelection.model, 'org-llm');
    assert.equal(doneJob.chunkReceipts['1'].mode, 'provider');
    assert.equal(doneJob.chunkReceipts['1'].memoryWrites, 2);
    assert.equal(doneJob.chunkReceipts['1'].newMemories, 2);
    assert.equal(doneJob.chunkReceipts['1'].providerId, 'local-org');
    assert.equal(doneJob.chunkReceipts['1'].model, 'org-llm');

    // Verify usage recorded into tokenLedger under feature='memory'.
    const usageRes = await fetch(consoleUrl('/api/tokens/summary'), { headers: consoleHeaders });
    assert.equal(usageRes.status, 200);
    const usageJson = await usageRes.json();
    const memFeature = usageJson.features.find((f) => f.key === 'memory');
    assert.ok(memFeature, 'memory usage bucket must exist');
    assert.equal(memFeature.steps, 4);
    assert.equal(memFeature.buckets.cacheMiss, 600);
    assert.equal(memFeature.buckets.output, 120);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await h.close();
    await new Promise((resolve) => mockLlmServer.close(resolve));
  }

  // Separate crisp check for unauthorized tool rejection & missing DONE marker.
  for (const [badScenario, expectedErr] of [
    ['unauthorized_tool', /禁止调用未授权工具/],
    ['missing_done', /未返回完成标记/],
  ]) {
    scenario = badScenario;
    llmStep = 0;
    const mockSrv2 = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      llmStep += 1;
      const send = (message, finishReason = 'stop') => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model: body.model, choices: [{ finish_reason: finishReason, message }] }));
      };
      if (scenario === 'unauthorized_tool') {
        if (llmStep === 1) {
          return send({
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'bad1', type: 'function', function: { name: 'qq_send_message', arguments: '{"text":"hi"}' } }],
          }, 'tool_calls');
        }
        return send({ role: 'assistant', content: 'MEMORY_ORGANIZER_DONE MEMORY_ORGANIZER_NO_CHANGE' });
      }
      return send({ role: 'assistant', content: '整理完毕但是忘了写标记' });
    });
    await new Promise((resolve) => mockSrv2.listen(0, '127.0.0.1', resolve));
    const h2 = await bridgeHarness({
      config: {
        llmProviders: {
          providers: [{
            id: 'local-org',
            name: '本地整理供应商',
            preset: 'custom',
            baseUrl: `http://127.0.0.1:${mockSrv2.address().port}/v1/chat/completions`,
            models: [{ id: 'org-llm', kind: 'llm' }],
          }],
          routes: { memoryOrganizer: { mode: 'provider', providerId: 'local-org', modelId: 'org-llm' } },
        },
      },
      files: {
        'state/desktop-agent.json': { sessionId: 'src-bad', agentToken: 'a'.repeat(64) },
        [`state/${LLM_PROVIDER_SECRETS_FILE}`]: { version: 1, keys: { 'local-org': 'k' } },
        'state/memory-organizer.json': {
          version: 1,
          sources: { 'src-bad': { lastProcessedSeq: -1, lastScheduledSeq: 0 } },
          sessionsByDay: {},
          restScheduledDays: [],
          jobs: [{
            jobId: `manual:${badScenario}`,
            kind: 'manual',
            sourceSessionId: 'src-bad',
            fromSeq: -1,
            throughSeq: 0,
            triggerSeq: null,
            day: '2026-12-01',
            status: 'queued',
            progress: { stage: '排队中', completed: 0, total: null },
            modelSelection: null,
            organizerSessionId: '',
            organizerSessionIds: [],
            createdAt: 1000,
            updatedAt: 1000,
            error: '',
            result: null,
          }],
        },
      },
      globals: { createAMemorixGateway: () => ({ status: () => ({ configured: true }) }) },
    });
    h2.api.callUnary = async (method) => {
      if (method === 'session/page') {
        return { result: { ok: true, value: { records: [{ seq: 0, type: 'user/message', data: { content: '测试消息' } }], hasMore: false } } };
      }
      throw new Error(`unexpected ${method}`);
    };
    try {
      await h2.runMemoryOrganizerQueue();
      const st = JSON.parse(fs.readFileSync(path.join(h2.temp, 'state/memory-organizer.json'), 'utf8'));
      const failedJob = st.jobs.find((j) => j.jobId === `manual:${badScenario}`);
      assert.equal(failedJob.status, 'failed');
      assert.match(failedJob.error, expectedErr);
      assert.deepEqual(failedJob.chunkReceipts, {});
    } finally {
      await h2.close();
      await new Promise((resolve) => mockSrv2.close(resolve));
    }
  }
});

test('hybrid recovery: failed DSH organizer job resumes remaining chunk in bridge-direct mode without creating DSH sessions', async () => {
  const jobId = 'rest:hybrid-src:1';
  const bigText = '乙'.repeat(12000);
  const sourceRecords = [
    { seq: 0, type: 'user/message', data: { content: `第一段内容 ${bigText}` } },
    { seq: 1, type: 'user/message', data: { content: `第二段内容 ${bigText}` } },
  ];
  const oldSessionRecords = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { content: `整理任务 ${jobId}，当前是第 1/2 段` } },
    { seq: 2, type: 'assistant/message', data: { content: 'MEMORY_ORGANIZER_DONE MEMORY_ORGANIZER_NO_CHANGE' } },
    { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 4, type: 'turn/start', data: { turn: 2 } },
    { seq: 5, type: 'user/message', data: { content: `整理任务 ${jobId}，当前是第 2/2 段` } },
    { seq: 6, type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: { code: 'INVALID_REQUEST', message: 'context window exceeded' } } } },
  ];

  const directPrompts = [];
  let llmStep = 0;
  const mockLlmServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    llmStep += 1;
    if (llmStep === 1) {
      directPrompts.push(body.messages[1].content);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        model: body.model,
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'h1',
              type: 'function',
              function: {
                name: 'memory_save',
                arguments: JSON.stringify({
                  content: '第二段的重要事实。',
                  origin: 'assistant',
                  externalId: `qq-bridge:organizer:${jobId}:chunk-2:item-1`,
                }),
              },
            }],
          },
        }],
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      model: body.model,
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '第二段完成。MEMORY_ORGANIZER_DONE' } }],
      usage: { prompt_tokens: 120, completion_tokens: 10 },
    }));
  });
  await new Promise((resolve) => mockLlmServer.listen(0, '127.0.0.1', resolve));

  const h = await bridgeHarness({
    config: {
      llmProviders: {
        providers: [{
          id: 'local-hybrid',
          name: '本地混跑供应商',
          preset: 'custom',
          baseUrl: `http://127.0.0.1:${mockLlmServer.address().port}/v1/chat/completions`,
          models: [{ id: 'hybrid-llm', kind: 'llm' }],
        }],
        routes: { memoryOrganizer: { mode: 'provider', providerId: 'local-hybrid', modelId: 'hybrid-llm' } },
      },
    },
    files: {
      'state/desktop-agent.json': { sessionId: 'hybrid-src', agentToken: 'a'.repeat(64) },
      [`state/${LLM_PROVIDER_SECRETS_FILE}`]: { version: 1, keys: { 'local-hybrid': 'hyb-key' } },
      'state/memory-organizer.json': {
        version: 1,
        sources: { 'hybrid-src': { lastProcessedSeq: -1, lastScheduledSeq: 1 } },
        sessionsByDay: { '2026-12-01': 'org-old' },
        restScheduledDays: ['2026-12-01'],
        jobs: [{
          jobId,
          kind: 'rest',
          sourceSessionId: 'hybrid-src',
          fromSeq: -1,
          throughSeq: 1,
          triggerSeq: 1,
          day: '2026-12-01',
          status: 'failed',
          progress: { stage: '整理失败，可重试', completed: 1, total: 2, evidenceVersion: 6, error: 'context window exceeded' },
          modelSelection: { provider: 'dsh-old', model: 'old-m' },
          organizerSessionId: 'org-old',
          organizerSessionIds: ['org-old'],
          createdAt: 1000,
          updatedAt: 2000,
          error: 'context window exceeded',
          result: null,
        }],
      },
    },
    globals: {
      createAMemorixGateway: () => ({
        status: () => ({ configured: true }),
        save: async () => ({ storedIds: ['mem-hyb-1'], skippedIds: [] }),
      }),
    },
  });

  let dshSessionsCreated = 0;
  h.api.sessions.create = async () => {
    dshSessionsCreated += 1;
    throw new Error('must not create DSH session when finishing hybrid job via bridge-direct');
  };
  h.api.sessions.rename = async () => ({ result: { ok: true, value: {} } });
  h.api.sessions.list = async () => ({
    result: {
      ok: true,
      value: {
        items: [{ sessionId: 'org-old', running: false, projections: { asOfSeq: oldSessionRecords.length - 1 } }],
      },
    },
  });
  h.api.readSessionState = async (sid) => (sid === 'org-old'
    ? { cursor: oldSessionRecords.length - 1, active: false, running: false, queue: [] }
    : null);
  h.api.callUnary = async (method, params) => {
    if (method === 'session/projections' && params.sessionId === 'org-old') {
      return {
        result: {
          ok: true,
          value: { asOfSeq: oldSessionRecords.length - 1, values: { agentPreset: 'memory-organizer' } },
        },
      };
    }
    if (method === 'session/page') {
      const sid = params?.address?.sessionId;
      const list = sid === 'hybrid-src' ? sourceRecords : (sid === 'org-old' ? oldSessionRecords : []);
      return { result: { ok: true, value: { records: list, hasMore: false } } };
    }
    return { result: { ok: true, value: {} } };
  };

  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/memory/organizer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-console-token': 'fixture-console-token' },
      body: JSON.stringify({ action: 'retry', jobId }),
    });
    assert.equal(res.status, 200);
    await h.runMemoryOrganizerQueue();

    assert.equal(dshSessionsCreated, 0);
    assert.equal(directPrompts.length, 1, 'only remaining chunk 2 should be sent to bridge-direct LLM');
    assert.match(directPrompts[0], /当前是第 2\/2 段/);
    const persisted = JSON.parse(fs.readFileSync(path.join(h.temp, 'state/memory-organizer.json'), 'utf8'));
    const doneJob = persisted.jobs.find((j) => j.jobId === jobId);
    assert.equal(doneJob.status, 'completed');
    assert.deepEqual(doneJob.result, { memoryWrites: 1, newMemories: 1, noChange: false });
    assert.equal(doneJob.chunkReceipts['2'].mode, 'provider');
    assert.equal(doneJob.chunkReceipts['2'].providerId, 'local-hybrid');
    assert.equal(doneJob.chunkReceipts['2'].model, 'hybrid-llm');
    assert.equal(doneJob.modelSelection.provider, 'local-hybrid');
    assert.equal(doneJob.modelSelection.model, 'hybrid-llm');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await h.close();
    await new Promise((resolve) => mockLlmServer.close(resolve));
  }
});

test('bridge-direct organizer recovers interrupted multi-chunk job purely from local chunkReceipts without DSH sessions', async () => {
  const jobId = 'manual:direct-resume:1';
  const bigText = '丙'.repeat(12000);
  const sourceRecords = [
    { seq: 0, type: 'user/message', data: { content: `第一段 ${bigText}` } },
    { seq: 1, type: 'user/message', data: { content: `第二段 ${bigText}` } },
  ];
  const seenPrompts = [];
  const mockLlmServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    seenPrompts.push(body.messages[1].content);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      model: body.model,
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '本段无需写入。MEMORY_ORGANIZER_DONE MEMORY_ORGANIZER_NO_CHANGE' } }],
      usage: { prompt_tokens: 90, completion_tokens: 15 },
    }));
  });
  await new Promise((resolve) => mockLlmServer.listen(0, '127.0.0.1', resolve));

  const h = await bridgeHarness({
    config: {
      llmProviders: {
        providers: [{
          id: 'local-resume',
          name: '本地恢复供应商',
          preset: 'custom',
          baseUrl: `http://127.0.0.1:${mockLlmServer.address().port}/v1/chat/completions`,
          models: [{ id: 'resume-llm', kind: 'llm' }],
        }],
        routes: { memoryOrganizer: { mode: 'provider', providerId: 'local-resume', modelId: 'resume-llm' } },
      },
    },
    files: {
      'state/desktop-agent.json': { sessionId: 'resume-src', agentToken: 'a'.repeat(64) },
      [`state/${LLM_PROVIDER_SECRETS_FILE}`]: { version: 1, keys: { 'local-resume': 'res-key' } },
      'state/memory-organizer.json': {
        version: 1,
        sources: { 'resume-src': { lastProcessedSeq: -1, lastScheduledSeq: 1 } },
        sessionsByDay: { '2026-12-01': 'unrelated-old-dsh-session' },
        restScheduledDays: [],
        jobs: [{
          jobId,
          kind: 'manual',
          sourceSessionId: 'resume-src',
          fromSeq: -1,
          throughSeq: 1,
          triggerSeq: null,
          day: '2026-12-01',
          // Interrupted mid-run before restart -> normalizeJob moves back to queued.
          status: 'organizing',
          progress: { stage: '已完成第 1/2 段', completed: 1, total: 2, evidenceVersion: 6 },
          modelSelection: { provider: 'local-resume', model: 'resume-llm' },
          organizerSessionId: '',
          organizerSessionIds: [],
          chunkReceipts: {
            1: { memoryWrites: 2, newMemories: 1, noChange: false, mode: 'provider', providerId: 'local-resume', model: 'resume-llm', completedAt: 1500 },
          },
          createdAt: 1000,
          updatedAt: 1500,
          error: '',
          result: null,
        }],
      },
    },
    globals: { createAMemorixGateway: () => ({ status: () => ({ configured: true }) }) },
  });

  h.api.callUnary = async (method, params) => {
    if (method === 'session/page' && params?.address?.sessionId === 'resume-src') {
      return { result: { ok: true, value: { records: sourceRecords, hasMore: false } } };
    }
    throw new Error(`must not query unrelated DSH session on pure direct resume: ${method} ${JSON.stringify(params)}`);
  };

  try {
    await h.runMemoryOrganizerQueue();
    assert.equal(seenPrompts.length, 1);
    assert.match(seenPrompts[0], /当前是第 2\/2 段/);
    const persisted = JSON.parse(fs.readFileSync(path.join(h.temp, 'state/memory-organizer.json'), 'utf8'));
    const doneJob = persisted.jobs.find((j) => j.jobId === jobId);
    assert.equal(doneJob.status, 'completed');
    assert.deepEqual(doneJob.result, { memoryWrites: 2, newMemories: 1, noChange: false });
    assert.equal(doneJob.chunkReceipts['1'].memoryWrites, 2);
    assert.equal(doneJob.chunkReceipts['2'].noChange, true);
  } finally {
    await h.close();
    await new Promise((resolve) => mockLlmServer.close(resolve));
  }
});
