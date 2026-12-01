import { openNativeReminders } from '../src/native-reminders.js';
import { qqChannelConfig } from '../src/qq-channel-config.js';
// Execute the real bridge initialization/functions against temporary files and fake peers.
// No production config, QQ connection, DSH process, or persistent home is accessed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import yaml from 'js-yaml';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as markdown from '../src/md-to-plain.js';
import * as qqCard from '../src/qq-card.js';
import * as sensitive from '../src/sensitive.js';
import * as autonomyPolicy from '../src/autonomy-policy.js';
import * as devTasks from '../src/dev-tasks.js';
import * as devModels from '../src/dev-models.js';
import * as qqMessageReference from '../src/qq-message-reference.js';
import * as safeFetch from '../src/safe-fetch.js';
import * as mediaNormalize from '../src/media-normalize.js';
import { prepareImageDetail } from '../src/media-detail.js';
import { extractVideoStoryboard, VIDEO_DEFAULTS } from '../src/media-video.js';
import { createQQImageReferences } from '../src/qq-image-references.js';
import * as forward from '../src/forward.js';
import * as sticker from '../src/sticker-lib.js';
import * as chatLearning from '../src/chat-learning.js';
import * as qqPeopleModule from '../src/qq-people.js';
import * as learningAssets from '../src/learning-assets.js';
import * as learningApi from '../src/learning-api.js';
import * as backgroundSessions from '../src/background-sessions.js';
import * as learningRunner from '../src/learning-runner.js';
import * as learningSessions from '../src/learning-sessions.js';
import * as memoryCurator from '../src/memory-curator.js';
import * as memoryOrganizer from '../src/memory-organizer.js';
import * as decisionServiceModule from '../src/decision-service.js';
import * as llmProvidersModule from '../src/llm-providers.js';
import { createModelCatalog } from '../src/model-catalog.js';
import * as modelPrices from '../src/model-prices.js';
import * as tokenLedger from '../src/token-ledger.js';
import { createStickerMemory } from '../src/sticker-memory.js';
import { createMarketPacks, localMarketPackIds } from '../src/market-packs.js';
import { analyzeMarketPack, MARKET_PAGE_SIZE } from '../src/market-analysis.js';
import * as memorixGateway from '../src/a-memorix-gateway.js';
import * as presetPrompt from '../src/preset-prompt.js';
import * as desktopAgentPromptTemplates from '../src/desktop-agent-prompt-templates.js';
import * as sleepSchedule from '../src/sleep-schedule.js';
import * as dshDiagnostics from '../src/dsh-diagnostics.js';
import { unwrap, createTurnCollector, requireSequencedSessionProjection } from '../src/dsh-client.js';

const root = fileURLToPath(new URL('..', import.meta.url));

// Fail only the fixture's final config replacement, after a complete temporary
// file has been written. Never modify process-wide fs or real file permissions.
export function configRenameFailureFs() {
  return {
    ...fs,
    renameSync(from, to) {
      const destination = path.resolve(String(to));
      const directory = path.dirname(destination);
      if (path.basename(destination) === 'config.json'
        && path.dirname(directory) === path.resolve(os.tmpdir())
        && path.basename(directory).startsWith('qq-audit-bridge-')) {
        throw Object.assign(new Error('fixture config rename failure'), { code: 'EIO' });
      }
      return fs.renameSync(from, to);
    },
  };
}

export async function bridgeHarness({ config = {}, files = {}, globals = {}, onebot = {}, autoOpen = true } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-audit-bridge-'));
  fs.mkdirSync(path.join(temp, 'src'));
  fs.mkdirSync(path.join(temp, 'state'));
  const fixturePatchFileFor = (name) => path.join(temp, 'plugins', 'qq-agent-presets', 'presets', `${name}.patch.yml`);
  for (const name of ['desktop-agent']) {
    fs.mkdirSync(path.dirname(fixturePatchFileFor(name)), { recursive: true });
    fs.writeFileSync(fixturePatchFileFor(name), '# audit fixture generated patch\n');
  }
  fs.writeFileSync(path.join(temp, 'config.json'), JSON.stringify({
    dsh: { authToken: 'fixture-only' }, ownerQQ: 123,
    allow: { private: ['123'], groups: ['456'] }, consolePort: 0,
    consoleToken: 'fixture-console-token', chatLearning: { enabled: false }, ...config,
  }));
  // Extra state files let fixtures cover malformed persisted data.
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(temp, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  }
  const calls = { created: [], archived: [], sent: [], prompts: [], follows: [], cancelled: [], images: [], faces: [], http: [], onebot: [] };
  const fakeFetch = async (url, init = {}) => {
    const body = (() => { try { return JSON.parse(init.body ?? '{}'); } catch { return init.body; } })();
    calls.http.push({ url: String(url), body });
    const action = String(url).split('/').pop();
    // Optional test-only OneBot HTTP response hook; returning undefined keeps the existing fake behavior.
    if (typeof onebot.httpAction === 'function') {
      const override = await onebot.httpAction(action, body, String(url), init);
      if (override !== undefined) return override;
    }
    // fetch_custom_face_detail：同步收藏表情的 HTTP 兜底路径要拿到**数组**（WS 失败时用）。
    if (action === 'fetch_custom_face_detail') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'ok',
          retcode: 0,
          data: [{ emoji_id: 'http-fixture-sticker', resId: 'http-fixture-sticker', url: 'https://public.invalid/http-sticker', md5: 'AABBCCDDEEFF00112233445566778899', desc: 'HTTP 兜底表情' }]
        })
      };
    }
    return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 9001 } }) };
  };
  const success = (value) => ({ result: { ok: true, value } });
  const api = {
    events: { follow: (id) => calls.follows.push(id) },
    // Settings fixture supports ownerQQ hot refresh.
    settings: {
      describe: async () => success({ namespaces: [] }),
      update: async () => success({ updated: true })
    },
    agentPresets: { list: async () => success({ presets: [{ id: 'desktop-agent' }] }) },
    workspace: {
      create: async () => success({ created: false, workspace: { workspaceId: 'fixture-workspace' } }),
      archiveSession: async ({ sessionId }) => { calls.archived.push(sessionId); return success({}); },
    },
    sessions: {
      list: async () => success({ items: [] }),
      create: async (params) => { calls.created.push(params); return success({ sessionId: `fixture-${calls.created.length}` }); },
      selectModel: async () => success({ selected: { provider: 'fixture', model: 'fixture' } }),
      prompt: async (params) => { calls.prompts.push(params); return success({}); },
    },
    respond: async () => success({}),
    readWorkspaceState: async () => ({ items: [], archivedSessionIds: [] }),
    readSessionState: async (sessionId) => {
      const listed = unwrap(await api.sessions.list({}), 'fixture session/list');
      const session = listed.items.find((item) => item.sessionId === sessionId);
      return session ? { cursor: -1, active: session.agentAvailable === true,
        running: session.running === true, queue: [], pendingInput: [],
        ...(typeof session.blank === 'boolean' ? { blank: session.blank } : {}) } : null;
    },
    stopSessionWork: async (sessionId) => { calls.cancelled.push(sessionId); return { removed: 0 }; },
    callUnary: async (method, params) => { calls.cancelled.push({ method, params }); return success({ accepted: true }); },
  };
  class FakeBot extends EventEmitter {
    constructor(options) {
      super();
      this.account = '42';
      this.health = { connected: true, accountOnline: true, reader: 'ready', degraded: false };
      Object.assign(this, options);
    }
    onPrivateMessage(fn) { this.on('private', fn); }
    onGroupMessage(fn) { this.on('group', fn); }
    onNotice(kind, fn) { this.on('notice/' + kind, fn); }
    onRequest(kind, fn) { this.on('request/' + kind, fn); }
    onEvent(fn) { this.on('event', fn); }
    onBotStatus(fn) { this.on('bot_status', fn); }
    async raw(action, params = {}) {
      const response = await this.request(action, params);
      if (response && typeof response === 'object' && 'retcode' in response) {
        if (response.status !== 'ok' || response.retcode !== 0) {
          throw new Error(response.wording || response.message || `QQ ${action} 失败: ${response.retcode}`);
        }
        return response.data;
      }
      return response;
    }
    async getLoginInfo() { return { user_id: Number(this.account) || 42, nickname: 'fixture' }; }
    async connect() {}
    close() { this.closed = true; }
    async sendPrivateMessage(id, text) { calls.sent.push({ kind: 'private', id, text }); }
    async sendGroupMessage(id, text) { calls.sent.push({ kind: 'group', id, text }); }
    async getImage({ file }) {
      calls.images.push(file);
      // Valid 1 × 1 PNG, supplied entirely in memory by the fixture gateway.
      return { base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k3ioAAAAASUVORK5CYII=' };
    }
    async fetchFaceEntity(id) { calls.faces.push(id); return null; }
    async request(action, params = {}) {
      calls.onebot.push({ action, params: JSON.parse(JSON.stringify(params ?? {})) });
      if (typeof onebot.request === 'function') {
        const override = await onebot.request(action, params);
        if (override !== undefined) return override;
      }
      if (action === 'send_group_msg' || action === 'send_private_msg') {
        return { status: 'ok', retcode: 0, data: { message_id: 9001 } };
      }
      if (action === 'add_custom_face') {
        return { status: 'ok', retcode: 0, data: { emoji_id: 'collected-1' } };
      }
      if (action === 'get_group_msg_history' || action === 'get_friend_msg_history') {
        return { status: 'ok', retcode: 0, data: { messages: [] } };
      }
      if (action === 'get_group_member_list') {
        return {
          status: 'ok', retcode: 0,
          data: [
            { user_id: 111, nickname: '小明', card: '小明', role: 'member' },
            { user_id: 222, nickname: '路人', card: '' },
            { user_id: 123, nickname: '管理员', card: '群主', role: 'owner' }
          ]
        };
      }
      return { status: 'ok', retcode: 0, data: [{ emoji_id: 'fixture-sticker', url: 'https://public.invalid/sticker' }] };
    }
  }
  let source = fs.readFileSync(path.join(root, 'src/bridge.js'), 'utf8');
  // 去掉顶层 import（VM 里靠 context 注入提供这些绑定）。
  // 必须按行处理：这些 import 有**多行**写法，用单行正则（/^import[\s\S]*?;/gm）会在
  // 第一个分号处停下会把紧跟其后的正常代码一起删掉。
  source = source.split(/\r?\n/).reduce((acc, line) => {
    if (acc.droppingImport) {
      if (/;\s*$/.test(line)) acc.droppingImport = false;
      return acc;
    }
    if (/^import[\s{*]/.test(line) || /^import\s+['"]/.test(line)) {
      if (!/;\s*$/.test(line)) acc.droppingImport = true;
      return acc;
    }
    acc.out.push(line);
    return acc;
  }, { out: [], droppingImport: false }).out.join('\n');
  source = source.replaceAll('import.meta.url', JSON.stringify(pathToFileURL(path.join(temp, 'src/bridge.js')).href));
  source = source.slice(0, source.indexOf("process.on('SIGINT'"));
  // Register the real channel event handlers before stopping startup at the network boundary.
  const connectStart = source.indexOf('  bot.connect().catch(');
  if (connectStart < 0) throw new Error('Cannot locate bridge connection startup in the offline fixture');
  source = source.slice(0, connectStart) + `
  return {
    closeUnreadStore: () => { dshMcp.close(); tokenLedger.close(); qqPeople?.flush(); closeQQUnreadStore(); }, sendStickerV2, startConsoleServer, refreshBridgeSettings, api, bot,
    syncStickerLibrary, getStickerImageData, visibleStickers, qqPeople,
    learningWorker, runVisualLearning, analyzeCuratorGroup, decisionService, llmProviderService, refreshPresetList, runMemoryOrganizerQueue, runMemoryOrganizerHeadless, readMemoryOrganizerCompletedChunks, readMemoryOrganizerModel, resolveMemoryOrganizerModel, memoryOrganizerPatchText,
    chunkMemoryOrganizerEvents,
    ensureDesktopAgentSession, recreateDesktopAgentSession, getSocialV2State, checkDsh,
    isDshReady() { return dshReady; },
    queueDesktopAttentionSignal, acknowledgeDesktopAttentionThrough, enterDesktopAgentRest,
    scheduleDesktopAgentRecovery, reconcileDesktopAgentLifecycle, pumpMux,
    runGroupWakeDecisionGate, processGroupAttentionDue,
    recordSentMessagesV2, markConversationActiveAfterSend, isGroupHot,
    checkDesktopAgentSleepSchedule, desktopAgentSleepScheduleInfo, stopDesktopAgentLifecycle,
    handleIncomingForTest(kind, id, event) { return handleIncoming(kind, id, event, cfg); },
    handlePokeNotice,
    handleFriendRequestEvent,
    handleGroupInviteEvent,
    flushAttentionNow() {
      if (desktopAttentionFlushTimer) clearTimeout(desktopAttentionFlushTimer);
      desktopAttentionFlushTimer = null;
      return flushDesktopAttentionSignals();
    },
    attentionSnapshot() {
      return {
        lifecycle: desktopAgentLifecycle,
        pendingWakeReason: desktopAgentPendingWakeReason,
        restUntil: desktopAgentRestUntil,
        turnActive: desktopAgentTurnActive,
        flushScheduled: !!desktopAttentionFlushTimer,
        reminderScheduled: !!desktopAttentionReminderTimer,
        groupAttentionScheduled: !!groupAttentionTimer,
        p1Overflowed: desktopAttentionP1Overflowed,
        hotGroupPendingKeys: [...hotGroupPending.keys()],
        hotGroupPendingEntries: [...hotGroupPending.entries()].map(([k, v]) => ({ key: k, ...v })),
        hotGroups: [...socialV2.conversations.entries()].filter(([k, st]) => k.startsWith('group:') && Number(st?.hotUntil) > Date.now()).map(([k]) => k),
        queue: [...desktopAttentionQueue.values()].map((item) => ({ ...item })),
        unresolved: [...desktopAttentionUnresolved.values()].map((item) => ({ ...item })),
      };
    },
    emojiCdnCandidates, getImageDimensions, acceptImageBuffer,
    extractMediaFromSegments, segmentsToText, fetchOneBotImage, fetchMediaData, resolveMediaList,
    setReady(value) { dshReady = value; },
    setDesktopAgentTurnActive(value) { desktopAgentTurnActive = !!value; },
    setDesktopAgentLifecycle(value) { desktopAgentLifecycle = value; },
    setDesktopAgentPendingWakeReason(value) { desktopAgentPendingWakeReason = String(value); },
  };
}`;
  const timers = new Set();
  const context = vm.createContext({
    fs, os, path, http, crypto, yaml, fileURLToPath, URL, Buffer, AbortSignal, AbortController, console: { log() {}, error() {} },
    fetch: fakeFetch,
    // 锁文件探测用（bridge.js 顶层的 consolePortInUse）；
    // 固定桩掉：测试不应该真去 netstat 宿主机。
    execFileSync: () => '',
    // 图片归一化会读取 process.env.FFMPEG_PATH，因此 process 桩需要 env。
    process: { once() {}, pid: process.pid, platform: process.platform, kill: process.kill, env: {}, exit: (code) => { throw new Error('unexpected exit ' + code); } },
    setTimeout: (fn, ms) => { const timer = setTimeout(fn, ms); timers.add(timer); return timer; },
    clearTimeout, setInterval: () => ({ unref() {} }), clearInterval: () => {},
    NodeApiClient: class {
      constructor(baseUrl) {
        api.baseUrl = baseUrl;
        api.setBaseUrl = (next) => {
          if (api.baseUrl === next) return false;
          api.baseUrl = next;
          return true;
        };
        return api;
      }
    },
    discoverDshLaunchToken: () => '',
    // The production runtime may discover DSH's randomly allocated Desktop API port.
    // The offline harness has no DSH process, so deterministically retain configured baseUrl.
    discoverDshBaseUrl: async (configuredBaseUrl) => ({ source: 'fallback', baseUrl: configuredBaseUrl }),
    patchFileFor: fixturePatchFileFor,
    buildPatches: () => ['desktop-agent'].map((name) => ({ file: fixturePatchFileFor(name), changed: false })),
    unwrap, createTurnCollector, requireSequencedSessionProjection,
    createDshMcpManagement: () => ({
      status: async () => ({ state: 'unsupported', supported: false, checkedAt: null, servers: [] }),
      probe: async () => { throw new Error('MCP manager is not configured in this fixture'); },
      restart: async () => { throw new Error('MCP manager is not configured in this fixture'); },
      close() {},
    }),
    openNativeReminders, NativeQQ: FakeBot, qqChannelConfig, ...markdown, ...qqCard, ...sensitive, ...autonomyPolicy, ...devTasks, ...devModels, ...qqMessageReference, ...safeFetch, ...forward, ...sticker,
    ...backgroundSessions, ...learningRunner, MARKET_PAGE_SIZE, ...chatLearning, ...qqPeopleModule, ...learningAssets, ...learningApi, ...learningSessions, ...memoryOrganizer, ...memoryCurator, ...decisionServiceModule,
    ...llmProvidersModule,
    createLlmProviderService: (opts) => llmProvidersModule.createLlmProviderService({ readDsh: () => '', ...opts }),
    memoryOrganizerDesktopProvider: () => null, memoryOrganizerCliLaunch: () => ({command:'fixture-dsh',args:[],env:{},shell:false}), ...sleepSchedule, ...dshDiagnostics,
    createModelCatalog, ...modelPrices, ...tokenLedger, ...memorixGateway, createStickerMemory, createMarketPacks, localMarketPackIds, analyzeMarketPack, ...presetPrompt, ...desktopAgentPromptTemplates,
    // 桥接的出图出口会调归一化（体积/动图抽帧）：VM 里必须能拿到这几个函数。
    normalizeImageForModel: mediaNormalize.normalizeImageForModel,
    validateImageDecode: mediaNormalize.validateImageDecode,
    prepareImageDetail, extractVideoStoryboard, VIDEO_DEFAULTS, createQQImageReferences,
    // The fixture must never probe or spawn a host ffmpeg process during startup.
    isFfmpegAvailable: () => false,
    sniffImage: mediaNormalize.sniffImage,
    planNormalization: mediaNormalize.planNormalization,
    planAnimation: mediaNormalize.planAnimation,
    cleanupTemp: () => {},
    ...globals,
  });
  // Execute the pure model view in the bridge realm. Its plain-object checks
  // should see the same prototypes as real bridge messages, just as in Node.
  const modelViewSource = fs.readFileSync(path.join(root, 'src/qq-model-view.js'), 'utf8').replace(/^export /gm, '');
  vm.runInContext(`Object.assign(globalThis, (() => { ${modelViewSource}\nreturn { compactModelMessage, compactModelData, serializeModelData, describeAge, QQ_READ_MAX_MODEL_BYTES, fitQQReadPayloadToByteBudget }; })());`, context);
  vm.runInContext(source + '\nglobalThis.auditReady = main();', context);
  const bridge = await context.auditReady;
  if (autoOpen) bridge.bot.emit('open');
  bridge.setReady(true);
  return { ...bridge, calls, temp, async close() {
    bridge.closeUnreadStore();
    for (const timer of timers) clearTimeout(timer);
    const target = path.resolve(temp);
    if (path.dirname(target) !== path.resolve(os.tmpdir()) || !path.basename(target).startsWith('qq-audit-bridge-')) {
      throw new Error('refusing to remove an unexpected bridge fixture directory');
    }
    fs.rmSync(target, { recursive: true, force: true });
  } };
}
