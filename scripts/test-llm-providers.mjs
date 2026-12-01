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
  assert.equal(fresh.routes.memoryOrganizer.mode, 'dsh');

  // Implicit default falls back cleanly to DSH when unconfigured, and activates direct mode once key is ready.
  const noKeySvc = createLlmProviderService({ stateDir: '', getConfig: () => fresh, readDsh: () => '' });
  assert.equal(noKeySvc.isRouteDirect('memoryCurator'), false);
  const withKeySvc = createLlmProviderService({
    stateDir: '',
    getConfig: () => fresh,
    readDsh: (name) => (name === 'OPENCODE_API_KEY' ? 'oc-key-from-dsh' : ''),
  });
  assert.equal(withKeySvc.isRouteDirect('memoryCurator'), true);
  const explicitDsh = normalizeLlmProvidersConfig({ routes: { memoryCurator: { mode: 'dsh' } } });
  const dshSvc = createLlmProviderService({
    stateDir: '',
    getConfig: () => explicitDsh,
    readDsh: (name) => (name === 'OPENCODE_API_KEY' ? 'oc-key-from-dsh' : ''),
  });
  assert.equal(dshSvc.isRouteDirect('memoryCurator'), false);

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

  // Route validation allows 'llm' models and rejects 'decision' models for generation tasks.
  const routesOk = validateRoutesInput({
    routes: {
      memoryCurator: { mode: 'provider', providerId: 'dogeapi', modelId: 'gemini-4-hydrogen' },
      chatLearningText: { mode: 'provider', providerId: 'dogeapi', modelId: 'gemini-4-hydrogen' },
      chatLearningVision: { mode: 'provider', providerId: 'dogeapi', modelId: 'gemini-4-hydrogen' },
    },
  }, added.nextConfig);
  assert.equal(routesOk.nextConfig.routes.memoryCurator.mode, 'provider');
  assert.equal(routesOk.nextConfig.routes.memoryCurator.modelId, 'gemini-4-hydrogen');

  assert.throws(() => validateRoutesInput({
    routes: { memoryCurator: { mode: 'provider', providerId: 'dogeapi', modelId: 'fast-decider' } },
  }, added.nextConfig), /决策模型/);

  assert.throws(() => validateRoutesInput({
    routes: { memoryOrganizer: { mode: 'provider', providerId: 'dogeapi', modelId: 'gemini-4-hydrogen' } },
  }, added.nextConfig), /第二期/);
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
