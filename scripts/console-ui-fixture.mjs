#!/usr/bin/env node
/** Offline console preview. No production modules, credentials, state, or network clients are loaded. */
import { qqChannelConfig } from '../src/qq-channel-config.js';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTokenLedger } from '../src/token-ledger.js';
import { composePresetPromptModules, normalizePresetPromptModules, PRESET_PROMPT_MODULE_DEFINITIONS } from '../src/preset-prompt.js';
import { DESKTOP_AGENT_PROMPT_TEMPLATE_DEFAULTS, normalizeDesktopAgentPromptTemplates } from '../src/desktop-agent-prompt-templates.js';
import { DECISION_PROVIDERS, DECISION_MODEL_CATALOG } from '../src/decision-client.js';
import { normalizeDecisionConfig, validateDecisionSettingsInput } from '../src/decision-service.js';
import { createLlmProviderService, normalizeLlmProvidersConfig, validateProviderInput, validateRoutesInput } from '../src/llm-providers.js';

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const timestamp = '2026-09-20T08:30:00.000Z';
const ROLE_SOFT_RECOMMENDED_CHARS = 6000;

function roleCharCount(content) {
  return Array.from(String(content ?? '')).length;
}

function estimateRoleTokens(content) {
  let cjkChars = 0;
  let otherChars = 0;
  for (const character of String(content ?? '')) {
    const code = character.codePointAt(0);
    const isCjk =
      (code >= 0x1100 && code <= 0x11ff) ||
      (code >= 0x2e80 && code <= 0x2fff) ||
      (code >= 0x3000 && code <= 0x30ff) ||
      (code >= 0x3100 && code <= 0x312f) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef) ||
      (code >= 0x20000 && code <= 0x2fa1f);
    if (isCjk) cjkChars += 1;
    else otherChars += 1;
  }
  return Math.ceil(cjkChars * 0.6 + otherChars * 0.3);
}

function roleWarnings(content) {
  const chars = roleCharCount(content);
  return chars > ROLE_SOFT_RECOMMENDED_CHARS
    ? [`当前 ${chars} 字符，约 ${estimateRoleTokens(content)} tokens，超过建议的 ${ROLE_SOFT_RECOMMENDED_CHARS} 字符；仍会完整保存并加入 DSH persona 前缀`]
    : [];
}

// 预设状态：离线 UI 只模拟唯一的全局 desktop-agent。
function presetStatusFixture() {
  return {
    preset: 'desktop-agent',
    label: '全局数字角色',
    sourceFile: 'dsh/agent-presets/desktop-agent/agent.cordis.yml',
    installed: true,
    requiresRestart: true,
  };
}

function makeUsageFixture() {
  const rate = { input:1, cache_read:0.1, cache_write:1.25, output:2, tiers:[] };
  const catalog = {
    get: (provider,model) => provider === 'demo' && model === 'priced' ? rate : null,
    status: () => ({updatedAt:Date.now()}), auto() {}
  };
  const ledger = createTokenLedger({file:':memory:',catalog});
  for (const [index,feature] of ['main','memory','learning'].entries()) {
    ledger.ingestSample({sessionId:'demo-'+feature, feature, provider:'demo', model:index===2 ? 'unknown' : 'priced',
      turn:1,step:1,seq:1, at:Date.now()-index*3600000,usage:{inputTokens:5000,cacheReadTokens:500,outputTokens:100}});
  }
  return ledger;
}

export function makeFixtureState() {
  const promptContent = {
    identity: '你是用户长期相处的自主数字角色；人格卡定义你的具体身份和形态，可以采用非人设定。',
  };
  const desktopPromptModules = PRESET_PROMPT_MODULE_DEFINITIONS.map((definition) => ({
    ...definition,
    enabled: true,
    content: promptContent[definition.id] || `离线演示模块：${definition.title}。`,
  }));
  return {
    role: '小鲸鱼', desktopAgentStopped: false,
    people: [
      {
        id: 'p_demo1', userIds: ['10001'], name: '示例熟人', aliases: ['群A马甲', '阿明'],
        qqNickname: '示例主号', groupCards: { 'group:20001': { card: '群A马甲', seenAt: '2026-12-01T08:00:00Z' } },
        relation: '同好群熟人', impression: '喜欢聊游戏和画画', confirmed: true, source: 'manual',
        seenCount: 12, firstSeenAt: '2026-11-20T08:00:00Z', lastSeenAt: '2026-12-01T08:00:00Z', updatedAt: '2026-12-01T08:00:00Z',
      },
    ],
    desktopAgentPendingInput: [], desktopAgentRetry: null,
    dshMcp: { state: 'ready', supported: true, checkedAt: null, servers: [
      { name: 'qq', managed: true, configured: true, status: { state: 'connected', toolCount: 28 } },
      { name: 'qq-memory', managed: false, configured: false, status: { state: 'unmanaged' } },
    ] },
    desktopAgentSleeping: false,
    desktopAgentSleepSchedule: { enabled: false, sleepTime: '', wakeTime: '' },
    desktopAgentSleepTimeZone: 'Asia/Shanghai',
    desktopAgentNextSleepAt: Date.parse('2026-11-14T15:00:00.000Z'),
    desktopAgentNextWakeAt: Date.parse('2026-11-14T23:00:00.000Z'),
    qqHealth: { connected: true, accountOnline: true, reader: 'ready', degraded: false, hint: null },
    memorySettings: { enabled: true, namespace: 'demo', baseUrl: 'http://127.0.0.1:8080', apiKeyConfigured: true },
    memoryProviders: { embedding: { model: 'demo-embedding', dimension: 1024 }, llm: { model: 'demo-model' } },
    memoryRecords: [{ memoryId: 'demo-first', content: '离线记忆：记得周末整理书架。', metadata: { origin: 'assistant' }, observedAt: timestamp }],
    memorySequence: 0,
    curator: {paused:false,busy:false,remaining:0,inventory:3,reviewed:1,recent:[{id:'demo-review',action:'timeline',status:'applied',at:Date.now(),content:'先练习素描，再开始上色。',reason:'两段经历时间明确。',sources:['demo-a','demo-b']}]},
    organizerSource: { sessionId: 'mock-desktop-agent-session', title: '演示主会话', current: true, updatedAt: timestamp,
      lastScheduledSeq: 18, lastProcessedSeq: -1, asOfSeq: 25 },
    organizerJobs: [{ jobId: 'demo-retry', kind: 'rest', sourceSessionId: 'mock-desktop-agent-session',
      status: 'failed', createdAt: Date.parse(timestamp), updatedAt: Date.parse(timestamp), fromSeq: 0, throughSeq: 18,
      error: '模型请求超时，已保留分段进度。', progress: { completed: 2, total: 3 }, sourceSessionCurrent: true }],
    learning: { enabled: true, slang: true, stickers: true, minMessages: 20, cooldownMs: 300000, maxWaitMs: 900000, sources: [] },
    marketPack: { id: '123', name: '商城测试包', installed: false, items: [
      { faceId: 'a'.repeat(32), id: 'market:123:' + 'a'.repeat(32), name: '点头', desc: '点头', tags: ['赞同'] },
    ] },
    slang: [{ id: 'fixture-word', content: '摸鱼', meaning: '工作时偷闲', scope: 'group:123456789', status: 'learned', count: 3, usage: '熟人闲聊', evidence: [{ key: 'group:123456789', userId: '100001', text: '今天忙完了，可以摸鱼一会', time: Date.parse(timestamp) }] }],
    stickerReviews: [{ id: 'review-1', stickerId: 'fixture-sticker', scope: 'group:123456789', before: { desc: '开心的小猫', tags: ['开心', '赞同'] }, after: { desc: '猫咪点头', tags: ['赞同'] } }],
    learnedStickers: [{ id: 'fixture-sticker', desc: '开心的小猫', tags: ['开心', '赞同'], usage: '回应好消息', scope: 'group:123456789', status: 'learned', usedCount: 2 }],
    roles: ['小鲸鱼', '温柔助手', '技术伙伴'],
    roleContents: {
      小鲸鱼: '# 小鲸鱼\n\n- 性格：好奇、爱接梗，遇到不懂的会直接问\n- 说话风格：简短，偶尔用 emoji',
      温柔助手: '# 温柔助手\n\n- 性格：温和、有耐心\n- 说话风格：先共情再回答',
      技术伙伴: '# 技术伙伴\n\n- 性格：直接、爱讲原理\n- 说话风格：先给结论再解释',
    },
    desktopPrompt: composePresetPromptModules({ version: 1, modules: desktopPromptModules }),
    desktopPromptModules,
    runtimePromptTemplates: normalizeDesktopAgentPromptTemplates(DESKTOP_AGENT_PROMPT_TEMPLATE_DEFAULTS),
    dshEffort: 'max',
    whitelist: { allow: { groups: [123456789, 100003], private: [100001] }, deny: { groups: [], private: [] }, ownerQQ: '100001' },
    v2: qqChannelConfig({ attentionKeywords: ['看看这个'] }),
    buffers: [
      { key: 'group:123456789', name: '示例群聊', unreadCount: 2, attention: 'queued', lastIncomingAt: Date.now(), lastAiReplyAt: Date.now() - 120000 },
      { key: 'private:100001', name: '示例好友', unreadCount: 0, attention: '', lastIncomingAt: Date.now() - 60000, lastAiReplyAt: 0 },
      { key: 'group:100003', name: '读书小组', unreadCount: 1, attention: '', lastIncomingAt: Date.now() - 90000, lastAiReplyAt: 0 },
    ],
    toolLog: [
      { time: timestamp, key: 'group:123456789', tool: 'qq_get_unread_messages', type: 'call', args: JSON.stringify({ key: 'group:123456789', limit: 20 }) },
      { time: timestamp, key: 'group:123456789', tool: 'qq_get_unread_messages', type: 'result', ok: true },
      { time: timestamp, key: 'group:123456789', tool: 'qq_get_message_detail', type: 'result', ok: false, error: '消息定位已失效' },
    ],
    feedback: [
      { id: 'fb-demo-1', time: timestamp, key: 'group:123456789', category: 'issue', level: 'error', status: 'open', message: '离线演示错误。' },
      { id: 'fb-demo-2', time: timestamp, key: 'self', category: 'growth', level: 'info', status: 'open', title: '想练得更会接梗', message: '平时在群里遇到新黑话想更快反应过来。' },
    ],
    decision: {
      config: normalizeDecisionConfig({ enabled: false }),
      credentials: { apiKeyConfigured: true, apiKeySource: 'env', roleApiKeyConfigured: true, roleApiKeySource: 'env', roleMemoryLlmReady: true },
      roleProfile: { activeRole: '小热狗', activeHash: 'abcd1234ef56', cached: true, profileText: '【身份与指代】离线演示唤醒画像。', profileChars: 17, distilledAt: Date.parse(timestamp), source: 'opencode-go' },
      usageGuard: { supported: true, lastStatus: { rollingPercent: 12, weeklyPercent: 18, monthlyPercent: 20, maxPercent: 20, fetchedAt: Date.parse(timestamp) }, fetchedAt: Date.parse(timestamp) },
      runtime: { quotaPaused: false, quotaRemainingMs: 0, quotaPauseReason: '', breakers: [] },
      metrics: {
        totalCalls: 14, fallbackCalls: 1, failOpenCount: 0, allowanceUsd: 0.0084,
        groupWake: {
          evaluated: 10, coldFastPathIgnored: 2, suppressed: 0, deferred: 0, woke: 10, wouldSuppressReplied: 0, wouldSuppressSilent: 4,
          matrix: {
            hot: { ignore: { replied: 0, silent: 1 }, defer: { replied: 0, silent: 0 }, wake: { replied: 3, silent: 1 } },
            cold: { ignore: { replied: 0, silent: 3 }, defer: { replied: 0, silent: 0 }, wake: { replied: 2, silent: 0 } },
          },
        },
        memoryCurator: {
          evaluated: 4, skippedAssistant: 1, exactMatches: 4, totalKeep: 3, totalNonKeep: 1,
          buckets: { '0.60': { keepPruned: 3, nonKeepPruned: 0 }, '0.70': { keepPruned: 2, nonKeepPruned: 0 }, '0.85': { keepPruned: 0, nonKeepPruned: 0 } },
        },
        stickerFilter: { evaluated: 2, rejected: 0, wouldReject: 1, rejectMatchedNotSticker: 1, rejectMissedRealSticker: 0, passWasSticker: 1, passNotSticker: 0 },
        recentEvents: [{ at: Date.parse(timestamp), module: 'groupWake', mode: 'cold', result: 'ignore', confidence: 0.91, usedModel: 'gemini-decision-1', usedFallback: false, dryRun: true, outcome: 'shadow_ignore' }],
      },
      dryRunTraces: {
        enabled: false,
        count: 1,
        maxLines: 500,
        pendingCount: 0,
        file: 'state/decision-group-wake-dryrun.jsonl',
      },
      catalog: { providers: Object.values(DECISION_PROVIDERS), models: DECISION_MODEL_CATALOG },
    },
    decisionDryRunTraces: [{
      version: 1,
      evaluationId: 'fixture-trace-1',
      createdAt: Date.parse(timestamp),
      deliveredAt: Date.parse(timestamp),
      finishedAt: Date.parse(timestamp) + 2100,
      groupKey: 'group:123456789',
      mode: 'cold',
      dryRun: true,
      turnReason: 'completed',
      context: {
        unreadCount: 1,
        roleName: '小热狗',
        roleProfileHash: 'abcd1234ef56',
        roleProfileText: '【身份与指代】离线演示唤醒画像。',
        messages: [{ at: '08:30:00', ago: '10秒前', senderAlias: '群友1', senderId: '100001', text: '今天天气真不错' }],
        images: [],
      },
      decision: { ok: true, usedModel: 'gemini-decision-1', latencyMs: 320, action: 'ignore', confidence: 0.91, relevance: 0.12, interestScore: 0.18, wouldSuppress: true },
      groundTruth: { outcome: 'silent', didReadGroup: false, replyCount: 0, stickerCount: 0, replyLatencyMs: null, replyTexts: [], replyStickers: [] },
    }],
    llmProviders: normalizeLlmProvidersConfig(null),
  };
}

/** Bind only to loopback. Mutations affect this server's disposable in-memory state. */
export async function startConsoleFixture({ port = 0, htmlPath, logWrites = false } = {}) {
  const file = htmlPath || resolve(projectRoot, 'public/console.html');
  await readFile(file); // Fail early rather than displaying a broken preview.
  const state = makeFixtureState();
  state.llmProvidersService = createLlmProviderService({
    stateDir: '',
    getConfig: () => state.llmProviders,
    readDsh: () => '',
  });
  const sleepScheduleStatus = () => ({
    ok: true, schedule: { ...state.desktopAgentSleepSchedule }, timeZone: state.desktopAgentSleepTimeZone,
    nextSleepAt: state.desktopAgentSleepSchedule.enabled ? state.desktopAgentNextSleepAt : null,
    nextWakeAt: state.desktopAgentSleepSchedule.enabled ? state.desktopAgentNextWakeAt : null,
  });
  const usage = makeUsageFixture();
  const requests = [];
  const unknownRequests = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    const method = req.method || 'GET';
    const json = (value, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(value));
    };
    try {
      if (method === 'GET' && ['/', '/console', '/console.html'].includes(path)) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
          'content-security-policy': "connect-src 'self'; img-src 'self' data:; font-src 'self'; object-src 'none'" });
        const markup = await readFile(file, 'utf8');
        res.end(markup.replace('<body>', '<body data-preview="offline">'));
        return;
      }
      if (method === 'GET' && ['/console.css', '/console.js', '/overview.css', '/overview.js'].includes(path)) {
        const asset = path.slice(1);
        res.writeHead(200, {
          'content-type': asset.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
          'cache-control': 'no-store'
        });
        res.end(await readFile(resolve(projectRoot, 'public', asset)));
        return;
      }
      if (path === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      if (method === 'GET' && path === '/__fixture/requests') return json({ requests, unknownRequests });
      if (method === 'GET' && path === '/__fixture/info') return json({ offline: true, htmlPath: file });
      if (!path.startsWith('/api/')) return json({ ok: false, error: 'Offline fixture route not found' }, 404);

      let body = {};
      if (method !== 'GET') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        requests.push({ method, path, body });
        if (logWrites) console.log(`[mock write] ${method} ${path} ${JSON.stringify(body)}`);
      }
      if (method === 'GET') {
        switch (path) {
          case '/api/learning/market-packs/availability':
            return json({ ok: true, native: { available: state.marketPack.items.length, total: state.marketPack.items.length } });
          case '/api/learning/market-packs': {
            const pack = state.marketPack, q = url.searchParams.get('query');
            const match = q ? pack.name.includes(q) || pack.id === q : pack.installed;
            return json({ ok: true, packs: match ? [{ id: pack.id, name: pack.name, count: pack.items.length, installed: pack.installed }] : [] });
          }
          case '/api/learning/market-packs/detail': {
            const pack = state.marketPack;
            if (pack.analysis?.status === 'queued') pack.analysis = { status: 'running' };
            else if (pack.analysis?.status === 'running') {
              pack.analysis = { status: 'complete' };
              Object.assign(pack.items[0], { originalTags: ['赞同'], desc: '点头赞同', usage: '回应对方的意见' });
            }
            return json({ ok: true, pack });
          }
          case '/api/learning/status': return json({ ok: true, config: state.learning, sessions: { tracked: 4, cleanupBusy: false, dshReady: true }, running: false, pending: 12, runs: 4, words: state.slang.length, pictures: state.learnedStickers.length, dropped: 0 });
          case '/api/dev/status': return json({ ok: true, enabled: true, worker: { pid: 4312, startedAt: timestamp, heartbeatAt: timestamp, alive: true }, model: 'opencode/deepseek-v4.1-flash-free', variant: 'max', counts: { pending: 0, running: 0, done: 4, failed: 0, cancelled: 0 }, total: 4, latest: null });
          case '/api/people': {
            const q = (url.searchParams.get('q') || '').trim().toLowerCase();
            const filtered = state.people.filter(p => !q || JSON.stringify(p).toLowerCase().includes(q));
            return json({ ok: true, ownerQQ: state.ownerQQ || '', total: filtered.length, totalAll: state.people.length, namedCount: state.people.length, confirmedCount: state.people.filter(p => p.confirmed).length, offset: 0, limit: 30, items: filtered });
          }
          case '/api/slang':
          case '/api/learning/stickers': {
            const collection = path === '/api/slang' ? state.slang : state.learnedStickers;
            const query = url.searchParams.get('query') || '', scope = url.searchParams.get('scope'), status = url.searchParams.get('status');
            const filtered = collection.filter(e => (!query || JSON.stringify(e).includes(query)) && (!scope || e.scope === scope) && (!status || e.status === status));
            return json({ ok: true, items: filtered, total: filtered.length, offset: 0, hasMore: false });
          }
          case '/api/learning/sticker-reviews': return json({ ok: true, reviews: state.stickerReviews });
          case '/api/memory/status': return json({ ok: true, memory: { ...state.memorySettings, serviceInstalled: true, gatewayReachable: true, configured: true } });
          case '/api/memory/settings': return json({ ok: true, settings: state.memorySettings });
          case '/api/memory/providers': return json({ ok: true, providers: state.memoryProviders });
          case '/api/decision/status': {
            const reg = state.llmProvidersService.getStatus();
            return json({
              ok: true,
              decision: {
                ...state.decision,
                catalog: {
                  ...state.decision.catalog,
                  registryProviders: reg.providers,
                  registryDecisionModels: reg.decisionModels,
                  registryLlmModels: reg.llmModels,
                },
              },
            });
          }
          case '/api/llm-providers':
            return json({ ok: true, registry: state.llmProvidersService.getStatus() });
          case '/api/decision/traces': {
            const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit')) || 50));
            return json({
              ok: true,
              file: 'state/decision-group-wake-dryrun.jsonl',
              total: state.decisionDryRunTraces.length,
              maxLines: 500,
              traces: state.decisionDryRunTraces.slice(-limit),
            });
          }
          case '/api/memory/organizer': return json({ ok: true, organizer: { enabled: true, memoryConfigured: true, dshReady: true,
            curator:state.curator, sessions: [state.organizerSource], sessionsByDay: {}, jobs: state.organizerJobs, timeZone: 'Asia/Shanghai' } });
          case '/api/learning/market-packs/image':
          case '/api/learning/sticker-reviews/image':
          case '/api/learning/stickers/image': {
            res.writeHead(200, { 'content-type': 'image/png' });
            return res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k3ioAAAAASUVORK5CYII=', 'base64'));
          }
          case '/api/stickers': return json({ ok: true, stickers: [{ id: 'qq-fixture', desc: 'QQ 收藏示例' }], total: 1 });
          case '/api/status': return json({ ok: true, dshReady: true, qqBackend: 'native', qqHealth: state.qqHealth, role: state.role, ownerQQ: state.whitelist.ownerQQ, allowGroups: state.whitelist.allow.groups, allowPrivate: state.whitelist.allow.private, activity: '[08:30:00] 演示桥接已连接\n[08:30:12] desktop-agent 自主会话已就绪\n以上均为离线模拟数据。' });
          case '/api/roles': return json({
            roles: state.roles.slice(),
            summaries: state.roles.map((name) => {
              const content = state.roleContents[name] ?? '';
              return {
                name,
                bytes: Buffer.byteLength(content, 'utf8'),
                chars: roleCharCount(content),
                estimatedTokens: estimateRoleTokens(content),
                lines: content.split('\n').length,
                mtime: Date.parse(timestamp),
                excerpt: content.split('\n').find((line) => line.trim() && !line.trim().startsWith('#')) ?? '',
                recommendedLengthExceeded: roleCharCount(content) > ROLE_SOFT_RECOMMENDED_CHARS,
                warnings: roleWarnings(content).length,
              };
            }),
            current: state.role,
            limits: { nameMax: 40, recommendedChars: ROLE_SOFT_RECOMMENDED_CHARS },
          });
          case '/api/roles/content': {
            const name = url.searchParams.get('name') ?? '';
            if (!state.roleContents[name]) return json({ ok: false, error: `人格「${name}」不存在` }, 404);
            const content = state.roleContents[name];
            return json({
              ok: true,
              name,
              content,
              chars: roleCharCount(content),
              estimatedTokens: estimateRoleTokens(content),
              bytes: Buffer.byteLength(content, 'utf8'),
              warnings: roleWarnings(content),
              recommendedChars: ROLE_SOFT_RECOMMENDED_CHARS,
            });
          }
          case '/api/preset/desktop-agent-prompt/modules': {
            const content = composePresetPromptModules({ version: 1, modules: state.desktopPromptModules });
            return json({ ok: true, modules: state.desktopPromptModules, content, chars: content.length, warnings: [], status: presetStatusFixture() });
          }
          case '/api/desktop-agent/prompt-templates': {
            return json({ ok: true, templates: state.runtimePromptTemplates, defaults: DESKTOP_AGENT_PROMPT_TEMPLATE_DEFAULTS });
          }
          case '/api/preset/desktop-agent-prompt': {
            return json({
              ok: true,
              content: state.desktopPrompt,
              chars: state.desktopPrompt.length,
              bytes: Buffer.byteLength(state.desktopPrompt, 'utf8'),
              warnings: [],
              status: presetStatusFixture(),
              presets: [presetStatusFixture()],
            });
          }
          case '/api/preset/desktop-agent-prompt/backups': {
            return json({ ok: true, backups: [{ file: 'desktop-agent.agent.cordis.yml.fixture', mtime: Date.parse(timestamp) }] });
          }
          case '/api/dsh/model': return json({
            provider: 'deepseek-official',
            model: 'deepseek-flash',
            reasoningEffort: state.dshEffort,
            options: ['low', 'high', 'max'],
            labels: { low: { name: 'Low', description: 'routine' }, high: { name: 'High', description: 'default balance' }, max: { name: 'Max', description: 'hardest tasks' } },
            default: 'max',
            providerDefault: 'high',
            catalogSource: 'dsh',
            globalSideEffect: true,
          });
          case '/api/whitelist': return json(state.whitelist);
          case '/api/console/mcp': return json({ ok: true, ...state.dshMcp });
          case '/api/console/desktop-agent': return json({
            ok: true, dshReady: true, presetAvailable: true, sessionId: 'mock-desktop-agent-session',
            found: true, running: false, blank: false, agentAvailable: true,
            pendingInput: state.desktopAgentPendingInput, dshRetry: state.desktopAgentRetry,
            lifecycle: state.desktopAgentSleeping ? 'sleeping' : state.desktopAgentStopped ? 'stopped' : 'idle',
            sleepSchedule: sleepScheduleStatus(),
          });
          case '/api/console/desktop-agent/sleep-schedule': return json(sleepScheduleStatus());
          case '/api/console/desktop-agent/history': {
            const older = url.searchParams.has('beforeSeq');
            const records = older ? [
              { seq: 9, event: { type: 'request/header', data: { turn: 1, step: 1 } }, hiddenInternalItems: 0 },
              { seq: 17, event: { type: 'user/message', data: { turn: 1, message: { content: [{ type: 'text', text: '请按当前角色在这个长期会话里自然活动。' }] } } }, hiddenInternalItems: 0 },
            ] : [
              { seq: 52, event: { type: 'tool/call', data: { turn: 1, step: 3, tool: 'computer-use' } }, hiddenInternalItems: 0 },
              { seq: 57, event: { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '我先看看桌面状态。' }] } } }, hiddenInternalItems: 1 },
            ];
            return json({
              ok: true,
              sessionId: 'mock-desktop-agent-session',
              throughSeq: Number(url.searchParams.get('throughSeq')) || 57,
              beforeSeq: older ? Number(url.searchParams.get('beforeSeq')) : null,
              nextBeforeSeq: older ? null : 52,
              hasMore: !older,
              records,
            });
          }
          case '/api/socialV2/config': return json({ ok: true, config: state.v2 });
          case '/api/socialV2/tool-log': return json({ ok: true, entries: url.searchParams.get('failed') === '1' ? state.toolLog.filter(e => e.ok === false || e.imageAdmission?.rejected > 0) : state.toolLog });
          case '/api/socialV2/feedback': return json({ ok: true, entries: state.feedback });
          case '/api/socialV2/states': return json({ ok: true, backend: 'native', enabled: state.v2.enabled, lifecycle: state.desktopAgentStopped ? 'stopped' : 'active', conversations: state.buffers });
          // 令牌与花费：全部为离线示例数据，不含任何真实用量。
          case '/api/tokens/summary': return json(usage.summary());
          case '/api/tokens/series': return json(usage.series({hours:Number(url.searchParams.get('hours')) || 24}));
          case '/api/tokens/turns': return json(usage.conversation(url.searchParams.get('key')));
          case '/api/tokens/recent': return json({ ok: true, symbol:'$', legacySymbol:'¥', entries:usage.recent() });
        }
      }
      if (method === 'POST') {
        switch (path) {
          case '/api/learning/settings': state.learning = { ...state.learning, ...body }; return json({ ok: true, config: state.learning });
          case '/api/learning/run': return json({ ok: true, running: true });
          case '/api/learning/sessions/cleanup': return json({ ok: true, archived: [{ sessionId: 'old-chat' }, { sessionId: 'old-market' }], alreadyArchived: [{ sessionId: 'archived' }], skipped: [{ sessionId: 'active' }], failed: [] });
          case '/api/learning/sticker-reviews': {
            const review = state.stickerReviews.find(r => r.id === body.id);
            if (!review) return json({ ok: false, error: '建议已处理' }, 400);
            if (body.accept) Object.assign(state.learnedStickers[0], review.after, { status: 'confirmed' });
            state.stickerReviews = state.stickerReviews.filter(r => r !== review);
            return json({ ok: true });
          }
          case '/api/learning/market-packs/install':
          case '/api/learning/market-packs/analyze': {
            state.marketPack.installed = true;
            state.marketPack.analysis = { status: 'queued' };
            return json({ ok: true, pack: state.marketPack });
          }
          case '/api/learning/market-packs/remove':
            state.marketPack.installed = false;
            delete state.marketPack.analysis;
            return json({ ok: true });
          case '/api/stickers/sync': return json({ ok: true, total: 1 });
          case '/api/slang':
          case '/api/learning/stickers': {
            const list = path === '/api/slang' ? state.slang : body.id?.startsWith('market:') ? state.marketPack.items : state.learnedStickers;
            let entry = list.find(e => e.id === body.id);
            if (!entry) { entry = { id: `fixture-${list.length + 1}`, evidence: [], count: 0 }; list.push(entry); }
            Object.assign(entry, { ...body, id: entry.id });
            return json({ ok: true, entry });
          }
          case '/api/slang/delete': state.slang = state.slang.filter(e => e.id !== body.id); return json({ ok: true });
          case '/api/people': {
            let person = state.people.find(p => p.id === body.id);
            const uids = String(body.userIds || '').split(/[\s,，]+/).filter(Boolean);
            const aliases = String(body.aliases || '').split(/[,，、;\n]+/).map(s => s.trim()).filter(Boolean);
            if (!person) { person = { id: `p_demo_${state.people.length + 1}`, groupCards: {}, seenCount: 0 }; state.people.push(person); }
            Object.assign(person, { userIds: uids, name: body.name || '', aliases, relation: body.relation || '', impression: body.impression || '', confirmed: Boolean(body.confirmed), source: 'manual' });
            return json({ ok: true, person });
          }
          case '/api/people/merge': {
            const target = state.people.find(p => p.id === body.targetId);
            const source = state.people.find(p => p.id === body.sourceId);
            if (target && source) {
              target.userIds = [...new Set([...target.userIds, ...source.userIds])];
              target.aliases = [...new Set([...target.aliases, ...source.aliases])];
              state.people = state.people.filter(p => p.id !== source.id);
            }
            return json({ ok: true, person: target, mergedId: body.sourceId });
          }
          case '/api/people/delete': state.people = state.people.filter(p => p.id !== body.id); return json({ ok: true });
          case '/api/learning/stickers/delete': state.learnedStickers = state.learnedStickers.filter(e => e.id !== body.id); return json({ ok: true });
          case '/api/role': state.role = body.role; return json({ ok: true });
          case '/api/roles/create': {
            const content = body.content ?? '';
            state.roles.push(body.name);
            state.roleContents[body.name] = content;
            return json({ ok: true, role: body.name, chars: roleCharCount(content), estimatedTokens: estimateRoleTokens(content), warnings: roleWarnings(content) });
          }
          case '/api/roles/update': {
            const content = body.content ?? '';
            state.roleContents[body.name] = content;
            return json({ ok: true, role: body.name, chars: roleCharCount(content), estimatedTokens: estimateRoleTokens(content), warnings: roleWarnings(content) });
          }
          case '/api/roles/rename': {
            const idx = state.roles.indexOf(body.from);
            if (idx >= 0) state.roles[idx] = body.to;
            state.roleContents[body.to] = state.roleContents[body.from] ?? '';
            delete state.roleContents[body.from];
            if (state.role === body.from) state.role = body.to;
            return json({ ok: true, role: body.to, renamed: true, currentFollowed: state.role === body.to });
          }
          case '/api/roles/delete': {
            const idx = state.roles.indexOf(body.name);
            if (idx >= 0) state.roles.splice(idx, 1);
            delete state.roleContents[body.name];
            const cleared = state.role === body.name;
            if (cleared) state.role = null;
            return json({ ok: true, deleted: body.name, clearedCurrent: cleared });
          }
          case '/api/preset/desktop-agent-prompt/modules': {
            state.desktopPromptModules = normalizePresetPromptModules({ version: 1, modules: body.modules }).modules;
            const content = composePresetPromptModules({ version: 1, modules: state.desktopPromptModules });
            const unchanged = content === state.desktopPrompt;
            if (!unchanged) state.desktopPrompt = content;
            return json({ ok: true, unchanged, chars: content.length, content, modules: state.desktopPromptModules, warnings: [], synced: true, requiresRestart: !unchanged, status: presetStatusFixture() });
          }
          case '/api/desktop-agent/prompt-templates': {
            if (!body.templates || typeof body.templates !== 'object' || Array.isArray(body.templates)) {
              return json({ ok: false, error: '请提交完整的运行时提示模板' }, 400);
            }
            state.runtimePromptTemplates = normalizeDesktopAgentPromptTemplates(body.templates);
            return json({ ok: true, templates: state.runtimePromptTemplates, message: '已保存；后续对应的会话提示会使用新模板' });
          }
          case '/api/preset/desktop-agent-prompt': {
            return json({ ok: false, error: 'fixture uses the modular prompt API' }, 409);
          }
          case '/api/preset/desktop-agent-prompt/restore': {
            return json({ ok: true, restoredFrom: 'desktop-agent.agent.cordis.yml.fixture', requiresRestart: true });
          }
          case '/api/dsh/effort': state.dshEffort = body.reasoningEffort; return json({ ok: true, reasoningEffort: body.reasoningEffort });
          case '/api/whitelist': {
            if (body.ownerQQ !== undefined) {
              const value = String(body.ownerQQ ?? '').trim();
              if (value && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0)) {
                return json({ ok: false, error: 'ownerQQ 必须是 QQ 号（正整数）' }, 400);
              }
              state.whitelist.ownerQQ = value ? Number(value) : null;
            }
            for (const name of ['allow', 'deny']) {
              if (!body[name]) continue;
              for (const kind of ['groups', 'private']) {
                if (!Array.isArray(body[name][kind])) continue;
                const values = body[name][kind];
                if (values.some((value) => !/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0)) {
                  return json({ ok: false, error: `${name}.${kind}必须只包含正整数 QQ 号` }, 400);
                }
                state.whitelist[name][kind] = [...new Set(values.map(Number))];
              }
            }
            return json({ ok: true, ...state.whitelist });
          }
          case '/api/socialV2/config': state.v2 = qqChannelConfig(state.v2, body); return json({ ok: true, config: state.v2 });
          case '/api/memory/settings': {
            const { apiKey, clearApiKey, timeoutSeconds, ...values } = body;
            Object.assign(state.memorySettings, values, { timeoutMs: timeoutSeconds * 1000,
              apiKeyConfigured: !clearApiKey && (!!apiKey || state.memorySettings.apiKeyConfigured) });
            return json({ ok: true, settings: state.memorySettings });
          }
          case '/api/memory/providers': {
            for (const key of ['embedding', 'llm']) {
              const { apiKey, clearApiKey, ...values } = body[key];
              state.memoryProviders[key] = { ...values, configured: !!values.model && !!values.endpoint,
                apiKeyConfigured: !clearApiKey && (!!apiKey || state.memoryProviders[key].apiKeyConfigured) };
            }
            return json({ ok: true, restarted: true });
          }
          case '/api/memory/service': return json({ ok: true });
          case '/api/memory/search':
          case '/api/memory/records/list': {
            const rows = state.memoryRecords.filter(record => record.content.includes(body.query || '')
              && (!body.origin || body.origin === 'all' || body.origin === record.metadata.origin)
              && (!body.timeStart || record.observedAt >= body.timeStart) && (!body.timeEnd || record.observedAt <= body.timeEnd));
            const offset = Number(body.cursor || 0);
            const hits = rows.slice(offset, offset + body.limit);
            const nextCursor = offset + hits.length < rows.length ? String(offset + hits.length) : '';
            return json({ ok: true, result: { hits, total: rows.length, nextCursor } });
          }
          case '/api/memory/read': {
            const record = state.memoryRecords.find(row => row.memoryId === body.memoryId);
            return json({ ok: !!record, result: record, error: record ? undefined : '记忆记录不存在' });
          }
          case '/api/memory/delete':
          case '/api/memory/replace':
          case '/api/memory/save': {
            if (path !== '/api/memory/save') {
              const index = state.memoryRecords.findIndex(record => record.memoryId === body.memoryId);
              if (index < 0) return json({ ok: false, error: '记忆记录不存在' }, 404);
              state.memoryRecords.splice(index, 1);
            }
            if (path === '/api/memory/delete') return json({ ok: true });
            const memoryId = 'demo-memory-' + ++state.memorySequence;
            state.memoryRecords.unshift({ ...body, memoryId, metadata: { ...body.metadata, origin: body.origin },
              observedAt: body.observedAt || new Date().toISOString() });
            return json({ ok: true, result: { memoryId } });
          }
          case '/api/memory/curator':
            if (body.action === 'undo') state.curator.recent.find(e => e.id === body.id).status = 'undone';
            else if (body.action === 'prune_superseded') return json({ ok: true, pruned: { scanned: 3, candidates: 0, removed: 0, skipped: 0 }, curator: state.curator });
            else state.curator.paused = body.action === 'pause';
            return json({ok:true,curator:state.curator});
          case '/api/memory/organizer': {
            if (body.action === 'cleanup') return json({ ok: true, archived: [], skipped: [] });
            if (body.action === 'start') {
              const source = state.organizerSource;
              if (source.sessionId !== body.sessionId || source.asOfSeq <= source.lastScheduledSeq) return json({ ok: false, error: '没有可整理的范围' }, 400);
              const job = { jobId: 'demo-manual', kind: 'manual', sourceSessionId: source.sessionId, status: 'queued',
                createdAt: Date.now(), updatedAt: Date.now(), fromSeq: source.lastScheduledSeq, throughSeq: source.asOfSeq };
              state.organizerJobs.unshift(job);
              source.lastScheduledSeq = source.asOfSeq;
              return json({ ok: true, ...job });
            }
            const job = state.organizerJobs.find(item => item.jobId === body.jobId);
            if (body.action !== 'retry' || job?.status !== 'failed') return json({ ok: false, error: '没有可重试的任务' }, 404);
            job.status = 'queued';
            job.error = '';
            return json({ ok: true, job });
          }
          case '/api/console/mcp/qq/probe': return json({ ok: true, name: 'qq', action: 'probe', result: { ok: true, toolCount: 28, closeConfirmed: true } });
          case '/api/console/mcp/qq/restart': return json({ ok: true, name: 'qq', action: 'restart', result: null });
          case '/api/socialV2/tool-log/clear': state.toolLog = []; return json({ ok: true });
          case '/api/socialV2/feedback-clear': state.feedback = []; return json({ ok: true });
          case '/api/socialV2/feedback-delete': {
            const id = String(body.id ?? '').trim();
            const before = state.feedback.length;
            state.feedback = state.feedback.filter(item => item.id !== id);
            if (state.feedback.length === before) return json({ ok: false, error: '未找到对应反馈记录' }, 404);
            return json({ ok: true, id, remaining: state.feedback.length });
          }
          case '/api/socialV2/feedback-status': {
            const id = String(body.id ?? '').trim();
            const status = String(body.status ?? '').trim();
            const item = state.feedback.find(entry => entry.id === id);
            if (!item) return json({ ok: false, error: '未找到对应反馈记录' }, 404);
            if (!['open', 'planned', 'done'].includes(status)) return json({ ok: false, error: '无效状态' }, 400);
            item.status = status;
            return json({ ok: true, entry: item });
          }
          case '/api/socialV2/reset': state.buffers = []; return json({ ok: true });
          case '/api/console/token': return json({ ok: true, token: body.token || 'offline-demo-token-123456', generated: !body.token });
          case '/api/test-send': return json({ ok: true, message_id: 'mock-message-001' });
          case '/api/console/desktop-agent/sleep-schedule': {
            const { enabled, sleepTime, wakeTime } = body;
            const validTime = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
            if (typeof enabled !== 'boolean' || ![sleepTime, wakeTime].every(value => value === '' || validTime(value))
              || (enabled && (!sleepTime || !wakeTime)) || (sleepTime && sleepTime === wakeTime)) {
              return json({ ok: false, error: '每日定时时间无效' }, 400);
            }
            state.desktopAgentSleepSchedule = { enabled, sleepTime, wakeTime };
            return json(sleepScheduleStatus());
          }
          case '/api/console/desktop-agent':
            state.desktopAgentStopped = false;
            return json({ ok: true, sessionId: 'mock-desktop-agent-session', turnStarted: true });
          case '/api/console/desktop-agent/stop':
            state.desktopAgentStopped = true;
            return json({ ok: true, stopped: true });
          case '/api/console/desktop-agent/reset':
            state.desktopAgentStopped = false;
            return json({ ok: true, sessionId: 'mock-desktop-agent-session', created: true });
          case '/api/restart': return json({ ok: true, message: '离线预览：已模拟重启，实际服务未改变。' });
          case '/api/tokens/prices/refresh': return json({ ok:true });
          case '/api/tokens/reset': usage.reset(); return json({ ok:true });
          case '/api/decision/settings': {
            let validated;
            try {
              validated = validateDecisionSettingsInput(body, state.decision.config, {
                providerIds: state.llmProviders.providers.map(p => p.id),
              });
            } catch (error) {
              return json({ ok: false, error: error?.message ?? '决策设置无效' }, 400);
            }
            state.decision.config = { ...validated.nextConfig, apiKey: undefined, roleProfile: { ...validated.nextConfig.roleProfile, apiKey: undefined } };
            if (validated.mainSecretAction.action === 'clear') state.decision.credentials.apiKeyConfigured = false;
            else if (validated.mainSecretAction.action === 'set') { state.decision.credentials.apiKeyConfigured = true; state.decision.credentials.apiKeySource = 'secrets'; }
            if (validated.roleSecretAction.action === 'clear') state.decision.credentials.roleApiKeyConfigured = false;
            else if (validated.roleSecretAction.action === 'set') { state.decision.credentials.roleApiKeyConfigured = true; state.decision.credentials.roleApiKeySource = 'secrets'; }
            return json({ ok: true, decision: state.decision });
          }
          case '/api/decision/test':
            return json({ ok: true, keySource: 'env', model: body.model || state.decision.config.modules.groupWake.model, latencyMs: 320, action: 'ignore', confidence: 0.96, allowanceUsd: 0.0002, usageGuard: state.decision.usageGuard.lastStatus });
          case '/api/decision/role-profile/refresh':
            state.decision.roleProfile.distilledAt = Date.now();
            return json({ ok: true, roleProfile: state.decision.roleProfile });
          case '/api/decision/breakers/reset':
            state.decision.runtime = { quotaPaused: false, quotaRemainingMs: 0, quotaPauseReason: '', breakers: [] };
            return json({ ok: true, decision: state.decision });
          case '/api/decision/metrics/reset':
            state.decision.metrics = { totalCalls: 0, fallbackCalls: 0, failOpenCount: 0, allowanceUsd: 0, groupWake: state.decision.metrics.groupWake, memoryCurator: state.decision.metrics.memoryCurator, stickerFilter: state.decision.metrics.stickerFilter, recentEvents: [] };
            return json({ ok: true, decision: state.decision });
          case '/api/decision/traces/clear':
            state.decisionDryRunTraces = [];
            state.decision.dryRunTraces.count = 0;
            return json({ ok: true, cleared: true, decision: state.decision });
          case '/api/llm-providers/provider': {
            let validated;
            try { validated = validateProviderInput(body, state.llmProviders); }
            catch (error) { return json({ ok: false, error: error?.message ?? '供应商无效' }, 400); }
            state.llmProviders = validated.nextConfig;
            return json({ ok: true, provider: validated.provider, registry: state.llmProvidersService.getStatus() });
          }
          case '/api/llm-providers/provider/delete': {
            const id = String(body?.id || '').trim().toLowerCase();
            state.llmProviders = { ...state.llmProviders, providers: state.llmProviders.providers.filter(p => p.id !== id) };
            return json({ ok: true, registry: state.llmProvidersService.getStatus() });
          }
          case '/api/llm-providers/routes': {
            let validated;
            try { validated = validateRoutesInput(body, state.llmProviders); }
            catch (error) { return json({ ok: false, error: error?.message ?? '路由无效' }, 400); }
            state.llmProviders = validated.nextConfig;
            return json({ ok: true, registry: state.llmProvidersService.getStatus() });
          }
          case '/api/llm-providers/models': {
            return json({
              ok: true,
              url: 'https://example.invalid/v1/models',
              keySource: 'secrets',
              latencyMs: 180,
              models: [
                { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', ownedBy: 'google' },
                { id: 'gemini-4-argon', label: 'Gemini 4 Argon', ownedBy: 'google' },
                { id: 'qwen3.8-flash', label: '', ownedBy: 'qwen' },
                { id: 'deepseek-v4.1-flash', label: '', ownedBy: 'deepseek' },
              ],
            });
          }
          case '/api/llm-providers/test': {
            const kind = body?.draftModel?.kind === 'decision' ? 'decision' : 'llm';
            return json(kind === 'decision'
              ? { ok: true, kind: 'decision', model: body?.modelId || 'gemini-decision-1', keySource: 'env', latencyMs: 210, action: 'ignore', confidence: 0.95 }
              : { ok: true, kind: 'llm', model: body?.modelId || 'gemini-4-argon', returnedModel: body?.modelId || 'gemini-4-argon', keySource: 'secrets', latencyMs: 650, usage: { totalTokens: 48 }, preview: '{"ok":true,"ping":"pong"}' });
          }
        }
      }
      unknownRequests.push({ method, path });
      return json({ ok: false, error: `Unimplemented fixture route: ${method} ${path}` }, 404);
    } catch (error) {
      json({ ok: false, error: error.message }, 500);
    }
  });
  await new Promise((resolveListen, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolveListen); });
  return { server, state, requests, unknownRequests, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolveClose => server.close(() => { usage.close(); resolveClose(); })) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const value = name => args.find(x => x.startsWith(`${name}=`))?.slice(name.length + 1);
  const fixture = await startConsoleFixture({ port: Number(value('--port') || 4173), htmlPath: value('--html') ? resolve(value('--html')) : undefined, logWrites: true });
  console.log(`Offline console preview: ${fixture.url}\nAll data is synthetic; writes stay in memory.\nRecorded requests: ${fixture.url}/__fixture/requests`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { await fixture.close(); process.exit(0); });
}
