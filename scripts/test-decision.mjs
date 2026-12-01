// Offline regression tests for decision-client, decision-service, and bridge /api/decision routes.
// Uses injected mock transports, mocked HTTPS, and temporary dirs; never hits network or real state.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { after, test } from 'node:test';
import {
  DECISION_PROVIDERS,
  callSystemOne,
  distillRoleProfileText,
  modelSupportsImages,
  resolveDecisionApiKey,
  validateDecisionEndpoint,
} from '../src/decision-client.js';
import { createDecisionService, normalizeDecisionConfig } from '../src/decision-service.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { curatorDecision } from '../src/memory-curator.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-decision-test-'));
}

function cleanupDir(dir) {
  const resolved = path.resolve(dir);
  if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith('qq-bridge-decision-test-')) {
    throw new Error(`Refusing unexpected test dir cleanup: ${resolved}`);
  }
  fs.rmSync(resolved, { recursive: true, force: true });
}

// Isolate DSH_HOME so offline tests never read host ~/.dsh/.credentials.yaml.
const isolatedDshHome = makeTempDir();
const prevDshHome = process.env.DSH_HOME;
process.env.DSH_HOME = isolatedDshHome;
after(() => {
  if (prevDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = prevDshHome;
  cleanupDir(isolatedDshHome);
});

function httpJson(port, method, route, headers = {}, bodyObj) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj === undefined ? undefined : JSON.stringify(bodyObj);
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: route,
      method,
      headers: {
        ...(payload !== undefined ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

test('endpoint validation rejects non-HTTP(S), credentials, and query/fragment while allowing TUN Fake-IP and loopback/LAN gateways', async () => {
  await assert.rejects(validateDecisionEndpoint('ftp://opencode.test/systemone'));
  await assert.rejects(validateDecisionEndpoint('file:///etc/passwd'));
  await assert.rejects(validateDecisionEndpoint('https://user:pass@opencode.test/systemone'));
  await assert.rejects(validateDecisionEndpoint('https://opencode.ai/systemone?foo=1'));
  await assert.rejects(validateDecisionEndpoint('https://opencode.ai/systemone#frag'));

  const okOfficial = await validateDecisionEndpoint('https://opencode.ai/inference/go/systemone/v1/systemone');
  assert.equal(okOfficial.url.hostname, 'opencode.ai');

  const okFakeIp = await validateDecisionEndpoint('https://198.18.14.181/systemone');
  assert.equal(okFakeIp.url.hostname, '198.18.14.181');

  const okLoopback = await validateDecisionEndpoint('http://127.0.0.1:8080/v1');
  assert.equal(okLoopback.url.hostname, '127.0.0.1');

  const okLan = await validateDecisionEndpoint('http://192.168.1.50:3000/v1');
  assert.equal(okLan.url.hostname, '192.168.1.50');
});

test('real HTTPS transport rejects redirects and enforces byte caps', async (t) => {
  let mode = 'redirect';
  t.mock.method(https, 'request', (_opts, cb) => {
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => queueMicrotask(() => {
      const res = new PassThrough();
      if (mode === 'redirect') {
        res.statusCode = 302;
        res.headers = { location: 'http://127.0.0.1/' };
        cb(res);
      } else {
        res.statusCode = 200;
        res.headers = {};
        cb(res);
        res.end('x'.repeat(600 * 1024));
      }
    });
    return req;
  });

  const r1 = await callSystemOne({
    provider: 'opencode-go',
    key: 'fixture-key',
    model: 'gemini-decision-1',
    state: 'hi',
    questions: { q: { type: 'noul', instructions: 'test' } },
  });
  assert.equal(r1.ok, false);
  assert.match(r1.message, /重定向/);

  mode = 'oversized';
  const r2 = await callSystemOne({
    provider: 'opencode-go',
    key: 'fixture-key',
    model: 'gemini-decision-1',
    state: 'hi',
    questions: { q: { type: 'noul', instructions: 'test' } },
  });
  assert.equal(r2.ok, false);
  assert.match(r2.message, /大小上限/);
});

test('wire parsing checks honest headers, noul fallback, strict choice whitelist, and HTTP 200 missing choice handling', async () => {
  const calls = [];
  const transport = async ({ url, headers, body }) => {
    calls.push({ url, headers, body: JSON.parse(body) });
    if (url.endsWith('/chat/completions')) {
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({ choices: [{ message: { content: '【身份与指代】测试角色\n【高兴趣/应唤醒】技术\n【低兴趣/应忽略】水群\n【其他边界】礼貌拒绝' } }], usage: { opencode: { allowance: 0.01 } } }),
      };
    }
    const q = JSON.parse(body).state;
    if (q === 'missing-choice') {
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({ answers: { action: { confidence: 0.5 } } }),
      };
    }
    return {
      status: 200,
      headers: {},
      text: JSON.stringify({
        answers: {
          rel: { noul: 0.88 },
          action: { choice: 'wake', confidence: 0.91 },
          score: { score: 1.7 },
        },
        usage: { input_tokens: 300, opencode: { allowance: 0.0002 } },
      }),
    };
  };

  const okRes = await callSystemOne({
    provider: 'opencode-go',
    key: 'fixture-key',
    model: 'gemini-decision-1',
    state: 'ok',
    questions: {
      rel: { type: 'noul', instructions: 'r' },
      action: { type: 'choice', instructions: 'a', criteria: { ignore: 'no', wake: 'yes' } },
      score: { type: 'score', instructions: 's', criteria: ['0', '1', '2'] },
    },
    transport,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.answers.rel.probability, 0.88);
  assert.equal(okRes.answers.action.choice, 'wake');
  assert.equal(calls[0].url, DECISION_PROVIDERS['opencode-go'].systemOneUrl);
  assert.equal(calls[0].headers['user-agent'], 'qq-bridge/1.0');
  assert.equal(calls[0].headers['x-opencode-session'], undefined);

  const missingChoice = await callSystemOne({
    provider: 'opencode-go',
    key: 'fixture-key',
    model: 'gpt-6-luna-decision',
    state: 'missing-choice',
    questions: { action: { type: 'choice', instructions: 'a', criteria: { ignore: 'no', wake: 'yes' } } },
    transport,
  });
  assert.equal(missingChoice.ok, false);
  assert.equal(missingChoice.kind, 'policy');

  const distill = await distillRoleProfileText({
    provider: 'opencode-go',
    key: 'fixture-key',
    model: 'gemini-4-argon',
    roleName: '测试卡',
    roleContent: '# 测试卡\n喜欢技术',
    transport,
  });
  assert.equal(distill.ok, true);
  assert.equal(calls[2].headers['user-agent'], 'qq-bridge/1.0');
  assert.equal(calls[2].headers['x-opencode-session'], 'qq-bridge-role-profile');
  assert.equal(calls[2].url, DECISION_PROVIDERS['opencode-go'].chatCompletionsUrl);
  assert.equal(modelSupportsImages('jev-1.14'), false);
  assert.equal(modelSupportsImages('gemini-decision-1'), true);
});

test('unified 400 + 429 breaker isolates 400 by scope, shares 429 across scopes, strips images for jev-1.14, and half-open recovers after 1 hour', async () => {
  const dir = makeTempDir();
  try {
    let clockMs = 1_000_000;
    const calledModels = [];
    const seenPayloads = [];
    let primaryPolicyError = true;
    let primaryRateLimit = false;
    let fallbackRateLimit = false;

    const cfg = normalizeDecisionConfig({
      enabled: true,
      apiKey: 'fixture-key',
      usageGuard: { enabled: false },
      breakers: { threshold: 5, cooldownMs: 3600_000, quotaPauseMs: 300_000 },
      roleProfile: { provider: 'off' },
      modules: { groupWake: { enabled: true, dryRun: false, contextMessages: 5 } },
    });

    const svc = createDecisionService({
      stateDir: dir,
      getConfig: () => cfg,
      readActiveRole: () => ({ name: '测试角色', content: '喜欢聊天' }),
      now: () => clockMs,
      transport: async ({ body }) => {
        const parsed = JSON.parse(body);
        calledModels.push(parsed.model);
        seenPayloads.push(parsed);
        if (parsed.model === 'gemini-decision-1' && primaryPolicyError) {
          return { status: 400, headers: {}, text: 'Generative AI Prohibited Use policy' };
        }
        if (parsed.model === 'gemini-decision-1' && primaryRateLimit) {
          return { status: 429, headers: {}, text: 'Rate limit exceeded' };
        }
        if (parsed.model === 'jev-1.14' && fallbackRateLimit) {
          return { status: 429, headers: {}, text: 'Fallback rate limit' };
        }
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            answers: {
              addressed_or_relevant: { noul: 0.9 },
              action: { choice: 'wake', confidence: 0.92 },
              interest: { score: 1.8 },
            },
            usage: { opencode: { allowance: 0.0004 } },
          }),
        };
      },
    });

    // 5 consecutive policy 400s on group:100 -> immediately fallback to jev-1.14 + strip images.
    for (let i = 0; i < 5; i += 1) {
      const r = await svc.evaluateGroupWake({
        scopeKey: 'group:100',
        mode: 'hot',
        unreadCount: 1,
        messages: [{ userId: '1', text: '聊个梗', time: 10 }],
        images: [{ mimeType: 'image/jpeg', base64: 'AAAA' }],
      });
      assert.equal(r.ok, true);
      assert.equal(r.usedModel, 'jev-1.14');
      assert.equal(r.strippedImages, true);
      assert.equal(Array.isArray(seenPayloads.at(-1).state), false);
    }

    // 6th call on group:100 hits open breaker and skips primary completely.
    const beforeLen = calledModels.length;
    const r6 = await svc.evaluateGroupWake({
      scopeKey: 'group:100',
      mode: 'hot',
      unreadCount: 1,
      messages: [{ userId: '1', text: '下一句', time: 11 }],
    });
    assert.equal(r6.usedModel, 'jev-1.14');
    assert.deepEqual(calledModels.slice(beforeLen), ['jev-1.14']);

    // Different scope group:200 still probes primary cleanly!
    primaryPolicyError = false;
    const rOther = await svc.evaluateGroupWake({
      scopeKey: 'group:200',
      mode: 'hot',
      unreadCount: 1,
      messages: [{ userId: '1', text: '普通群聊', time: 12 }],
    });
    assert.equal(rOther.usedModel, 'gemini-decision-1');

    // Advance clock past 1 hour cooldown: group:100 runs half-open probe on primary and recovers.
    clockMs += 3600_000 + 1000;
    const rHalf = await svc.evaluateGroupWake({
      scopeKey: 'group:100',
      mode: 'hot',
      unreadCount: 1,
      messages: [{ userId: '1', text: '恢复了吗', time: 13 }],
    });
    assert.equal(rHalf.usedModel, 'gemini-decision-1');

    // Now test 5 x 429 rate-limit breaker across multiple scopes.
    primaryRateLimit = true;
    for (let i = 0; i < 5; i += 1) {
      const rr = await svc.evaluateGroupWake({
        scopeKey: `group:${300 + i}`,
        mode: 'hot',
        unreadCount: 1,
        messages: [{ userId: '1', text: '限流测试', time: 14 + i }],
      });
      assert.equal(rr.usedModel, 'jev-1.14');
    }
    const lenBeforeSkip = calledModels.length;
    await svc.evaluateGroupWake({
      scopeKey: 'group:999',
      mode: 'hot',
      unreadCount: 1,
      messages: [{ userId: '1', text: '应直接跳过主模型', time: 20 }],
    });
    assert.deepEqual(calledModels.slice(lenBeforeSkip), ['jev-1.14']);

    // Test double 429 (primary + fallback both 429) triggers quota pause & zero retries while paused.
    clockMs += 3600_000 + 1000;
    fallbackRateLimit = true;
    const rDouble = await svc.evaluateGroupWake({
      scopeKey: 'group:999',
      mode: 'hot',
      unreadCount: 1,
      messages: [{ userId: '1', text: '双429', time: 21 }],
    });
    assert.equal(rDouble.failOpen, true);
    const lenAfterDouble = calledModels.length;
    const rPaused = await svc.evaluateGroupWake({
      scopeKey: 'group:999',
      mode: 'hot',
      unreadCount: 1,
      messages: [{ userId: '1', text: '暂停期内零调用', time: 22 }],
    });
    assert.equal(rPaused.reason, 'quota_paused');
    assert.equal(calledModels.length, lenAfterDouble);
  } finally {
    cleanupDir(dir);
  }
});

test('role profile SHA-256 cache distills once, respects maxChars, falls back to memory_llm and then name-only', async () => {
  const dir = makeTempDir();
  try {
    let roleCard = '# 测试角色\n核心兴趣：硬件、开源软件';
    let distillCalls = 0;
    let failPrimary = false;
    let failMemory = false;

    const cfg = normalizeDecisionConfig({
      enabled: true,
      apiKey: 'fixture-key',
      roleProfile: { provider: 'opencode-go', model: 'gemini-4-argon', fallbackToMemoryLlm: true, maxChars: 350 },
    });

    const svc = createDecisionService({
      stateDir: dir,
      getConfig: () => cfg,
      readActiveRole: () => ({ name: '测试角色', content: roleCard }),
      readMemoryLlmProvider: () => ({ configured: true, endpoint: 'http://127.0.0.1:8080/v1', model: 'mem-mini', key: '' }),
      transport: async ({ url, body }) => {
        distillCalls += 1;
        const parsed = JSON.parse(body);
        if (url.includes('opencode.ai') && failPrimary) {
          return { status: 500, headers: {}, text: 'primary down' };
        }
        if (url.includes('127.0.0.1') && failMemory) {
          return { status: 500, headers: {}, text: 'memory llm down' };
        }
        const suffix = parsed.model === 'mem-mini' ? '（回退）' : '';
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            choices: [{ message: { content: `【身份与指代】测试角色${suffix}\n` + '好'.repeat(420) } }],
            usage: { opencode: { allowance: 0.02 } },
          }),
        };
      },
    });

    const p1 = await svc.getRoleProfile();
    assert.equal(distillCalls, 1);
    assert.equal(p1.cached, false);
    assert.ok(Array.from(p1.profileText).length <= 350);

    const p2 = await svc.getRoleProfile();
    assert.equal(distillCalls, 1);
    assert.equal(p2.cached, true);
    assert.equal(p2.profileText, p1.profileText);

    // Edit role content -> SHA-256 changes -> triggers fresh distillation, fallback to memory_llm when primary fails.
    roleCard = '# 测试角色\n核心兴趣：硬件、开源软件、声学';
    failPrimary = true;
    const p3 = await svc.getRoleProfile();
    assert.equal(distillCalls, 3);
    assert.equal(p3.source, 'memory_llm');
    assert.match(p3.profileText, /回退/);

    // Total failure degrades cleanly to roleName only (zero raw body).
    roleCard = '# 测试角色\n变化3';
    failMemory = true;
    const p4 = await svc.getRoleProfile();
    assert.equal(p4.roleName, '测试角色');
    assert.equal(p4.profileText, '');
    assert.equal(p4.source, 'name_only_fallback');
  } finally {
    cleanupDir(dir);
  }
});

test('Modules A, B, C handle fast-path, dryRun shadow correlation (zero chat text stored), curatorDecision format, and sticker filtering', async () => {
  const dir = makeTempDir();
  try {
    let modCallCount = 0;
    const cfg = normalizeDecisionConfig({
      enabled: true,
      apiKey: 'fixture-key',
      usageGuard: { enabled: false },
      roleProfile: { provider: 'off' },
      modules: {
        groupWake: { enabled: true, dryRun: true, ignoreIdleLoneSticker: true },
        memoryCurator: { enabled: true, dryRun: false, skipAssistantOrigin: true, keepConfidence: 0.70 },
        stickerFilter: { enabled: true, dryRun: false, rejectConfidence: 0.85, maxStickerProb: 0.20 },
      },
    });

    const svc = createDecisionService({
      stateDir: dir,
      getConfig: () => cfg,
      readActiveRole: () => ({ name: '测试角色', content: 'x' }),
      transport: async ({ body }) => {
        modCallCount += 1;
        const parsed = JSON.parse(body);
        if (parsed.questions.relation) {
          assert.match(parsed.questions.relation.instructions, /默认倾向 keep/);
          return {
            status: 200,
            headers: {},
            text: JSON.stringify({ answers: { relation: { choice: 'keep', confidence: 0.82 } } }),
          };
        }
        if (parsed.questions.category) {
          return {
            status: 200,
            headers: {},
            text: JSON.stringify({
              answers: {
                is_reusable_sticker: { noul: 0.05 },
                category: { choice: 'screenshot_or_doc', confidence: 0.98 },
              },
            }),
          };
        }
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            answers: {
              addressed_or_relevant: { noul: 0.85 },
              action: { choice: 'wake', confidence: 0.90 },
              interest: { score: 1.6 },
            },
          }),
        };
      },
    });

    // 1. Cold lone sticker fast-path -> 0 remote calls; dryRun allows through & tracks silent/reply.
    const secretChatMarker = 'UNIQUE_RAW_CHAT_BODY_NEVER_IN_METRICS';
    const coldSticker = await svc.evaluateGroupWake({
      scopeKey: 'group:111',
      mode: 'cold',
      unreadCount: 1,
      messages: [{ userId: '1', plain: '[图片]', text: '[图片]', media: [{ kind: 'sticker' }], time: 1 }],
    });
    assert.equal(coldSticker.skippedModel, true);
    assert.equal(coldSticker.wouldSuppress, true);
    assert.equal(coldSticker.shouldSuppress, false);
    assert.equal(modCallCount, 0);

    // Hot single sticker DOES NOT fast-path; calls multimodal model!
    const hotSticker = await svc.evaluateGroupWake({
      scopeKey: 'group:111',
      mode: 'hot',
      unreadCount: 1,
      messages: [{ userId: '1', plain: '[图片]', stickerNotes: ['点赞'], text: secretChatMarker, media: [{ kind: 'sticker' }], time: 2 }],
      images: [{ mimeType: 'image/png', base64: 'AAAA' }],
    });
    assert.equal(modCallCount, 1);
    assert.equal(hotSticker.action, 'wake');

    svc.recordGroupWakeDelivered('group:111', coldSticker);
    svc.recordGroupReply('group:111');
    svc.recordGroupWakeDelivered('group:222', hotSticker);
    svc.finishGroupWakeTurn();

    // 2. Module B: skips assistant/, keeps qq/ keep decision valid for curatorDecision().
    const skipped = await svc.evaluateCuratorGroup({ group: { id: 'g1', key: 'assistant/self', rows: [] } });
    assert.equal(skipped.skipped, true);

    const qqGroup = {
      id: 'g2',
      key: 'qq/group:111',
      rows: [
        { memoryId: 'm1', content: 'A 喜欢喝拿铁', metadata: { origin: 'qq', sourceContext: 'qq/group:111' } },
        { memoryId: 'm2', content: 'B 喜欢喝美式', metadata: { origin: 'qq', sourceContext: 'qq/group:111' } },
      ],
    };
    const curatorEval = await svc.evaluateCuratorGroup({ group: qqGroup });
    assert.equal(curatorEval.shouldSkipKeep, true);
    svc.recordCuratorOutcome(curatorEval, 'keep');
    const validatedKeep = curatorDecision(JSON.stringify({
      action: 'keep',
      members: [],
      content: '',
      reason: '决策模型高置信判定无需整理，保留原文。',
    }), qqGroup);
    assert.equal(validatedKeep.action, 'keep');

    // 3. Module C: screenshot_or_doc rejected in active mode.
    const stickerEval = await svc.evaluateStickerImage({
      scopeKey: 'group:111',
      assetId: 'asset1234',
      mimeType: 'image/png',
      buffer: Buffer.from([1, 2, 3]),
    });
    assert.equal(stickerEval.shouldReject, true);
    svc.recordStickerFilterOutcome(stickerEval, false);

    svc.flushMetricsSync();
    const diskMetrics = fs.readFileSync(path.join(dir, 'decision-metrics.json'), 'utf8');
    assert.equal(diskMetrics.includes(secretChatMarker), false, 'metrics file must never store chat bodies');
    const st = svc.getStatus();
    assert.equal(st.metrics.groupWake.wouldSuppressReplied, 1);
    assert.equal(st.metrics.groupWake.matrix.hot.wake.silent, 1);
    assert.equal(st.metrics.stickerFilter.rejected, 1);
  } finally {
    cleanupDir(dir);
  }
});

test('groupWake dryRun writes complete redacted JSONL traces, correlates multi-bubble/sticker replies once, respects aborted & active modes, and rotates at 500 lines', async () => {
  const dir = makeTempDir();
  try {
    let activeDryRun = true;
    const rawImgBase64 = 'RAW_BASE64_PAYLOAD_MUST_NEVER_LAND_ON_DISK';
    const rawPrivateToken = 'RAW_REDACTABLE_MARKER_XYZ';
    const rawReplyMarker = 'REPLY_REDACTABLE_MARKER_ABC';

    const makeCfg = () => normalizeDecisionConfig({
      enabled: true,
      apiKey: 'fixture-key',
      usageGuard: { enabled: false },
      roleProfile: { provider: 'off' },
      modules: {
        groupWake: { enabled: true, dryRun: activeDryRun, ignoreIdleLoneSticker: true },
      },
    });

    const svc = createDecisionService({
      stateDir: dir,
      getConfig: makeCfg,
      readActiveRole: () => ({ name: '测试角色', content: '角色卡内容' }),
      redactText: (txt) => String(txt ?? '')
        .replaceAll(rawPrivateToken, '[REDACTED_INPUT]')
        .replaceAll(rawReplyMarker, '[REDACTED_REPLY]'),
      transport: async () => ({
        status: 200,
        headers: {},
        text: JSON.stringify({
          answers: {
            addressed_or_relevant: { noul: 0.72 },
            action: { choice: 'wake', confidence: 0.88, probabilities: { ignore: 0.05, defer: 0.07, wake: 0.88 } },
            interest: { score: 1.5, confidence: 0.91, probabilities: { '0': 0.1, '1': 0.3, '2': 0.6 } },
          },
        }),
      }),
    });

    // 1. Multi-bubble + sticker reply after read in dryRun=true.
    const eval1 = await svc.evaluateGroupWake({
      scopeKey: 'group:111',
      mode: 'hot',
      unreadCount: 2,
      triggerMessageId: 'msg-901',
      messages: [{
        seq: 12,
        messageId: 'msg-901',
        userId: '20001',
        isOwner: true,
        at: '12:00:01',
        ago: '5秒前',
        replyTo: { messageId: 'msg-900', sender: '我方', text: '刚才聊到的咖啡' },
        plain: `看看这个 ${rawPrivateToken}`,
        text: `看看这个 ${rawPrivateToken}`,
        stickerNotes: ['期待眼神'],
        media: [{ kind: 'image', id: 'img-1', desc: '咖啡照片' }],
        time: 1000,
      }],
      images: [{ mimeType: 'image/png', base64: rawImgBase64, bytes: 1234, sourceMessageId: 'msg-901', note: '咖啡图' }],
      lastAiReplyAgo: '30秒',
    });
    assert.equal(eval1.dryRunTrace?.decision?.answers?.action?.probabilities?.wake, 0.88);
    assert.equal(eval1.dryRunTrace?.decision?.answers?.interest?.probabilities?.['2'], 0.6);

    svc.recordGroupWakeDelivered('group:111', eval1);
    svc.recordGroupRead('group:111', { source: 'unread', count: 2 });
    svc.recordGroupReply('group:111', { kind: 'text', texts: ['第一条气泡', `第二条 ${rawReplyMarker}`] });
    svc.recordGroupReply('group:111', { kind: 'sticker', label: '点头猫' });
    svc.finishGroupWakeTurn({ turnReason: 'completed' });

    // 2. Aborted turn must record outcome='aborted' and must NOT increment silent count.
    const eval2 = await svc.evaluateGroupWake({
      scopeKey: 'group:222',
      mode: 'cold',
      unreadCount: 1,
      messages: [{ userId: '20002', plain: '冷群单表情', text: '[表情]', media: [{ kind: 'sticker' }], time: 2000 }],
    });
    svc.recordGroupWakeDelivered('group:222', eval2);
    svc.finishGroupWakeTurn({ turnReason: 'aborted' });

    // 3. Active mode (dryRun=false) must NEVER write traces to disk.
    activeDryRun = false;
    const evalActive = await svc.evaluateGroupWake({
      scopeKey: 'group:333',
      mode: 'cold',
      unreadCount: 1,
      messages: [{ userId: '20003', plain: '[图片]', text: 'SHOULD_NOT_WRITE_TRACE', media: [{ kind: 'sticker' }], time: 3000 }],
    });
    assert.equal(evalActive.dryRunTrace, undefined);
    svc.recordGroupWakeDelivered('group:333', evalActive);
    svc.finishGroupWakeTurn({ turnReason: 'completed' });

    svc.flushMetricsSync();

    const tracePath = path.join(dir, 'decision-group-wake-dryrun.jsonl');
    const traceFileRaw = fs.readFileSync(tracePath, 'utf8');
    assert.equal(traceFileRaw.includes(rawImgBase64), false, 'raw image base64 must never be persisted in trace');
    assert.equal(traceFileRaw.includes(rawPrivateToken), false, 'input must pass through redactor');
    assert.equal(traceFileRaw.includes(rawReplyMarker), false, 'reply text must pass through redactor');
    assert.equal(traceFileRaw.includes('SHOULD_NOT_WRITE_TRACE'), false, 'dryRun=false must not write traces');

    const tracesResp = svc.readDryRunTraces({ limit: 50 });
    assert.equal(tracesResp.total, 2);
    assert.equal(tracesResp.traces[0].groundTruth.outcome, 'replied');
    assert.equal(tracesResp.traces[0].groundTruth.didReadGroup, true);
    assert.equal(tracesResp.traces[0].groundTruth.replyCount, 3);
    assert.equal(tracesResp.traces[0].groundTruth.stickerCount, 1);
    assert.deepEqual(tracesResp.traces[0].groundTruth.replyTexts, ['第一条气泡', '第二条 [REDACTED_REPLY]']);
    assert.deepEqual(tracesResp.traces[0].groundTruth.replyStickers, ['点头猫']);
    assert.equal(tracesResp.traces[0].context.images[0].bytes, 1234);
    assert.equal(tracesResp.traces[0].context.images[0].sourceMessageId, 'msg-901');
    assert.equal(tracesResp.traces[1].groundTruth.outcome, 'aborted');

    const st = svc.getStatus();
    assert.equal(st.metrics.groupWake.matrix.hot.wake.replied, 1, 'multi-bubble+sticker turn counts once in matrix');
    assert.equal(st.metrics.groupWake.matrix.cold.ignore.silent, 0, 'aborted cold ignore turn must not increment silent');
    assert.equal(st.metrics.groupWake.matrix.cold.wake.silent, 1, 'active mode completed silent updates matrix without trace');

    const diskMetrics = fs.readFileSync(path.join(dir, 'decision-metrics.json'), 'utf8');
    assert.equal(diskMetrics.includes('第一条气泡'), false, 'metrics json must remain body-free');

    // 4. Rolling rotation at 500 lines and clearing removes both .jsonl and .jsonl.1.
    activeDryRun = true;
    for (let i = 0; i < 503; i += 1) {
      const fastEval = await svc.evaluateGroupWake({
        scopeKey: 'group:444',
        mode: 'cold',
        unreadCount: 1,
        messages: [{ userId: '20004', plain: '[图片]', text: '[图片]', media: [{ kind: 'sticker' }], time: 4000 + i }],
      });
      svc.recordGroupWakeDelivered('group:444', fastEval);
      svc.finishGroupWakeTurn({ turnReason: 'completed' });
    }
    assert.equal(fs.existsSync(`${tracePath}.1`), true, 'expected rotated backup .1 after >500 traces');
    assert.equal(svc.readDryRunTraces({ limit: 500 }).total, 5, '2 + 503 = 505 wraps to 5 in current jsonl');

    svc.clearDryRunTraces();
    assert.equal(fs.existsSync(tracePath), false);
    assert.equal(fs.existsSync(`${tracePath}.1`), false);
    assert.equal(svc.readDryRunTraces({ limit: 50 }).total, 0);
  } finally {
    cleanupDir(dir);
  }
});

test('bridge /api/decision/* routes reject agent callers with 403 and never expose saved API keys', async () => {
  const h = await bridgeHarness();
  try {
    h.setReady(true);
    await h.ensureDesktopAgentSession();
    const server = h.startConsoleServer();
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const secretFixture = 'fixture-secret-val-xyz999';

    try {
      const { port } = server.address();
      const saveRes = await httpJson(
        port,
        'POST',
        '/api/decision/settings',
        { 'x-console-token': 'fixture-console-token' },
        {
          enabled: false,
          provider: 'opencode-go',
          apiKey: secretFixture,
          modules: {
            groupWake: { model: 'gemini-decision-1', fallbackModel: 'jev-1.14', maxImages: 2, ignoreIdleLoneSticker: true },
            memoryCurator: { model: 'jev-1.14' },
            stickerFilter: { model: 'gpt-6-luna-decision', fallbackModel: 'gemini-decision-1' },
          },
        },
      );
      assert.equal(saveRes.status, 200);
      assert.equal(saveRes.text.includes(secretFixture), false, 'response must never echo secret');
      assert.equal(saveRes.json.decision.credentials.apiKeyConfigured, true);
      assert.equal(saveRes.json.decision.credentials.apiKeySource, 'secrets');

      const getRes = await httpJson(
        port,
        'GET',
        '/api/decision/status',
        { 'x-console-token': 'fixture-console-token' },
      );
      assert.equal(getRes.status, 200);
      assert.equal(getRes.text.includes(secretFixture), false);

      // Agent token & x-agent-call must receive 403 on all /api/decision/* endpoints.
      const sessionInfo = fs.readFileSync(path.join(h.temp, 'state', 'desktop-agent.json'), 'utf8');
      const agentToken = JSON.parse(sessionInfo).agentToken;
      const agentBlocked = await httpJson(
        port,
        'GET',
        '/api/decision/status',
        { 'x-console-token': 'fixture-console-token', 'x-agent-token': agentToken, 'x-agent-call': '1' },
      );
      assert.equal(agentBlocked.status, 403);

      const postBlocked = await httpJson(
        port,
        'POST',
        '/api/decision/settings',
        { 'x-console-token': 'fixture-console-token', 'x-agent-call': '1' },
        { enabled: true },
      );
      assert.equal(postBlocked.status, 403);

      // Verify /api/decision/traces & /api/decision/traces/clear console access + 403 agent isolation.
      const dryRunFile = path.join(h.temp, 'state', 'decision-group-wake-dryrun.jsonl');
      fs.writeFileSync(
        dryRunFile,
        [
          JSON.stringify({ evaluationId: 'route-test-1', groupKey: 'group:111', mode: 'hot', groundTruth: { outcome: 'replied' } }),
          JSON.stringify({ evaluationId: 'route-test-2', groupKey: 'group:222', mode: 'cold', groundTruth: { outcome: 'silent' } }),
        ].join('\n') + '\n',
        'utf8',
      );

      const tracesDefaultLimit = await httpJson(
        port,
        'GET',
        '/api/decision/traces',
        { 'x-console-token': 'fixture-console-token' },
      );
      assert.equal(tracesDefaultLimit.status, 200);
      assert.equal(tracesDefaultLimit.json.total, 2);
      assert.equal(tracesDefaultLimit.json.traces.length, 2, 'omitting ?limit= must default to 50 instead of clamping null to 1');
      assert.equal(tracesDefaultLimit.json.traces[0].evaluationId, 'route-test-1');
      assert.equal(tracesDefaultLimit.json.traces[1].evaluationId, 'route-test-2');

      const tracesConsole = await httpJson(
        port,
        'GET',
        '/api/decision/traces?limit=1',
        { 'x-console-token': 'fixture-console-token' },
      );
      assert.equal(tracesConsole.status, 200);
      assert.equal(tracesConsole.json.total, 2);
      assert.equal(tracesConsole.json.traces.length, 1);
      assert.equal(tracesConsole.json.traces[0].evaluationId, 'route-test-2');

      const tracesAgentBlocked = await httpJson(
        port,
        'GET',
        '/api/decision/traces?limit=10',
        { 'x-console-token': 'fixture-console-token', 'x-agent-token': agentToken },
      );
      assert.equal(tracesAgentBlocked.status, 403);

      const tracesClearAgentBlocked = await httpJson(
        port,
        'POST',
        '/api/decision/traces/clear',
        { 'x-console-token': 'fixture-console-token', 'x-agent-call': '1' },
        {},
      );
      assert.equal(tracesClearAgentBlocked.status, 403);

      const tracesClearConsole = await httpJson(
        port,
        'POST',
        '/api/decision/traces/clear',
        { 'x-console-token': 'fixture-console-token' },
        {},
      );
      assert.equal(tracesClearConsole.status, 200);
      assert.equal(fs.existsSync(dryRunFile), false);

      // Verify POST /api/decision/test forwards unsaved draft inputs without persisting/echoing, and respects clearApiKey.
      const draftKey = 'fixture-draft-key-not-saved';
      const draftTest = await httpJson(
        port,
        'POST',
        '/api/decision/test',
        { 'x-console-token': 'fixture-console-token' },
        {
          provider: 'custom',
          endpoint: 'ftp://invalid.example/systemone',
          apiKey: draftKey,
        },
      );
      assert.equal(draftTest.status, 400);
      assert.equal(draftTest.json.keySource, 'draft');
      assert.equal(draftTest.text.includes(draftKey), false, 'route must never echo draft key');

      const clearTest = await httpJson(
        port,
        'POST',
        '/api/decision/test',
        { 'x-console-token': 'fixture-console-token' },
        {
          provider: 'opencode-go',
          clearApiKey: true,
          apiKeyEnv: 'UNSET_DECISION_TEST_ENV_VAR',
        },
      );
      assert.equal(clearTest.status, 400);
      assert.match(clearTest.json.error, /未找到可用的/);
    } finally {
      await new Promise((r) => server.close(r));
    }
  } finally {
    await h.close();
  }
});

test('resolveDecisionApiKey falls back to OPENCODE_GO_API_KEY and testConnection supports draftKey & clearApiKey', async () => {
  const dir = makeTempDir();
  const prevPrimary = process.env.OPENCODE_API_KEY;
  const prevGo = process.env.OPENCODE_GO_API_KEY;
  const prevConsole = process.env.OPENCODE_CONSOLE_API_KEY;
  try {
    delete process.env.OPENCODE_API_KEY;
    delete process.env.OPENCODE_GO_API_KEY;
    delete process.env.OPENCODE_CONSOLE_API_KEY;

    // 1. opencode-go falls back from default OPENCODE_API_KEY to OPENCODE_GO_API_KEY in DSH credentials.
    const goResolved = resolveDecisionApiKey(
      { provider: 'opencode-go', apiKeyEnv: 'OPENCODE_API_KEY' },
      {
        defaultEnv: 'OPENCODE_API_KEY',
        readDsh: (name) => (name === 'OPENCODE_GO_API_KEY' ? 'oc_go_fixture' : ''),
      },
    );
    assert.equal(goResolved.key, 'oc_go_fixture');
    assert.equal(goResolved.source, 'dsh-credentials');
    assert.equal(goResolved.matchedEnv, 'OPENCODE_GO_API_KEY');

    // 2. Explicit unrelated custom env name does NOT silently fall back to OPENCODE_GO_API_KEY.
    const customUnmatched = resolveDecisionApiKey(
      { provider: 'opencode-go', apiKeyEnv: 'CUSTOM_OTHER_KEY' },
      {
        defaultEnv: 'OPENCODE_API_KEY',
        readDsh: (name) => (name === 'OPENCODE_GO_API_KEY' ? 'oc_go_fixture' : ''),
      },
    );
    assert.equal(customUnmatched.key, '');
    assert.equal(customUnmatched.source, 'none');

    // 3. testConnection uses unsaved draftKey without persisting it, respects clearApiKey, and reports matchedEnv.
    process.env.OPENCODE_GO_API_KEY = 'env_go_fixture';

    let cfg = normalizeDecisionConfig({
      enabled: false,
      provider: 'opencode-go',
      apiKeyEnv: 'OPENCODE_API_KEY',
      usageGuard: { enabled: false },
    });
    const authHeadersSeen = [];
    const svc = createDecisionService({
      stateDir: dir,
      getConfig: () => cfg,
      transport: async ({ headers }) => {
        authHeadersSeen.push(headers.authorization || '');
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({ answers: { action: { choice: 'ignore', confidence: 0.9 } } }),
        };
      },
    });

    assert.equal(svc.getStatus().credentials.apiKeySource, 'env');
    assert.equal(svc.getStatus().credentials.apiKeyEnvMatched, 'OPENCODE_GO_API_KEY');

    const envRes = await svc.testConnection();
    assert.equal(envRes.ok, true);
    assert.equal(envRes.keySource, 'env');
    assert.equal(envRes.matchedEnv, 'OPENCODE_GO_API_KEY');
    assert.equal(authHeadersSeen.at(-1), 'Bearer env_go_fixture');

    const draftVal = 'draft_inline_key';
    const draftRes = await svc.testConnection({ draftKey: draftVal });
    assert.equal(draftRes.ok, true);
    assert.equal(draftRes.keySource, 'draft');
    assert.equal(authHeadersSeen.at(-1), `Bearer ${draftVal}`);
    assert.equal(JSON.stringify(svc.getStatus()).includes(draftVal), false);

    delete process.env.OPENCODE_GO_API_KEY;
    svc.applySecretsUpdate({ action: 'set', val: 'saved_secret' }, { action: 'keep' });
    const clearedRes = await svc.testConnection({ clearApiKey: true, apiKeyEnv: 'UNSET_TEST_KEY' });
    assert.equal(clearedRes.ok, false);
    assert.match(clearedRes.error, /未找到可用的/);
  } finally {
    if (prevPrimary === undefined) delete process.env.OPENCODE_API_KEY;
    else process.env.OPENCODE_API_KEY = prevPrimary;
    if (prevGo === undefined) delete process.env.OPENCODE_GO_API_KEY;
    else process.env.OPENCODE_GO_API_KEY = prevGo;
    if (prevConsole === undefined) delete process.env.OPENCODE_CONSOLE_API_KEY;
    else process.env.OPENCODE_CONSOLE_API_KEY = prevConsole;
    cleanupDir(dir);
  }
});

test('groupWake migrates legacy cold/hot keys cleanly, emits objective recency headers without cold/hot tags, and evaluates single cold texts', async () => {
  const dir = makeTempDir();
  try {
    const legacyCfg = normalizeDecisionConfig({
      enabled: true,
      apiKey: 'fixture-key',
      usageGuard: { enabled: false },
      roleProfile: { provider: 'off' },
      modules: {
        groupWake: {
          enabled: true,
          dryRun: true,
          scope: 'cold_only',
          minColdUnreadCount: 5,
          maxHotImages: 3,
          maxColdImages: 1,
          ignoreColdLoneSticker: false,
        },
      },
    });
    assert.equal(normalizeDecisionConfig({}).modules.memoryCurator.keepConfidence, 0.65);
  assert.equal(legacyCfg.modules.groupWake.maxImages, 3);
    assert.equal(legacyCfg.modules.groupWake.ignoreIdleLoneSticker, false);
    assert.equal(Object.hasOwn(legacyCfg.modules.groupWake, 'scope'), false);
    assert.equal(Object.hasOwn(legacyCfg.modules.groupWake, 'minColdUnreadCount'), false);
    assert.equal(Object.hasOwn(legacyCfg.modules.groupWake, 'maxHotImages'), false);
    assert.equal(Object.hasOwn(legacyCfg.modules.groupWake, 'maxColdImages'), false);
    assert.equal(Object.hasOwn(legacyCfg.modules.groupWake, 'ignoreColdLoneSticker'), false);

    const seenStates = [];
    const seenQuestions = [];
    const svc = createDecisionService({
      stateDir: dir,
      getConfig: () => legacyCfg,
      readActiveRole: () => ({ name: '测试角色', content: '角色卡' }),
      transport: async ({ body }) => {
        const parsed = JSON.parse(body);
        seenStates.push(parsed.state);
        seenQuestions.push(parsed.questions);
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            answers: {
              addressed_or_relevant: { noul: 0.15 },
              action: { choice: 'ignore', confidence: 0.9 },
              interest: { score: 0.2 },
            },
          }),
        };
      },
    });

    // Single cold text (unreadCount: 1) must be evaluated (not skipped by legacy minColdUnreadCount).
    const singleColdText = await svc.evaluateGroupWake({
      scopeKey: 'group:123',
      mode: 'cold',
      unreadCount: 1,
      messages: [{ userId: '100', plain: '今晚吃啥呀', text: '今晚吃啥呀', time: 1000 }],
      lastAiReplyAgo: '',
    });
    assert.equal(singleColdText.ok, true);
    assert.equal(singleColdText.evaluated, true);
    assert.equal(singleColdText.skippedModel, undefined);

    const recentHot = await svc.evaluateGroupWake({
      scopeKey: 'group:456',
      mode: 'hot',
      unreadCount: 2,
      messages: [{ userId: '200', plain: '@其他机器人 帮我查下天气', text: '@其他机器人 帮我查下天气', time: 2000 }],
      lastAiReplyAgo: '2分钟',
    });
    assert.equal(recentHot.ok, true);
    assert.equal(seenStates.length, 2);

    assert.match(seenStates[0], /\[未读1条｜角色近期未发言\]/);
    assert.equal(seenStates[0].includes('[冷群') || seenStates[0].includes('[热群'), false);
    assert.match(seenStates[1], /\[未读2条｜角色上次发言于2分钟前\]/);
    assert.equal(seenStates[1].includes('[冷群') || seenStates[1].includes('[热群'), false);
    assert.match(seenQuestions[0].action.criteria.ignore, /其他群友\/其他机器人/);
  } finally {
    cleanupDir(dir);
  }
});
