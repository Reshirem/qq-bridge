// Bridge-side decision orchestration service:
// - Normalized config + secrets isolation (state/decision-secrets.json)
// - Unified 400(policy) + 429(rate_limit) fallback channel & 1-hour breakers
// - SHA-256 cached 4-section role wake profile distillation
// - Modules A (groupWake), B (memoryCurator), C (stickerFilter) + anonymized shadow metrics
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DECISION_MODEL_CATALOG,
  DECISION_PROVIDERS,
  ROLE_PROFILE_TEMPLATE_VERSION,
  callSystemOne,
  distillRoleProfileText,
  fetchGoUsage,
  modelSupportsImages,
  resolveDecisionApiKey,
  validateDecisionEndpointShape,
} from './decision-client.js';

const DECISION_SECRETS_FILE = 'decision-secrets.json';
const ROLE_PROFILE_CACHE_FILE = 'decision-role-profile.json';
const METRICS_FILE = 'decision-metrics.json';
const CURATOR_CALIBRATION_BUCKETS = [0.60, 0.65, 0.70, 0.75, 0.80, 0.85];
const MAX_PENDING_WAKE_OBS = 120;
const PENDING_WAKE_TTL_MS = 30 * 60 * 1000;
const MAX_RECENT_EVENTS = 20;

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampFloat(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function cleanTextField(value, maxLen = 256, fallback = '') {
  const s = String(value ?? '').trim();
  if (!s) return fallback;
  if (s.length > maxLen || /[\u0000-\u001f\u007f]/.test(s)) return fallback;
  return s;
}

function strictStringField(value, label, { maxLen = 160, required = false, allowEmpty = true } = {}) {
  const s = String(value ?? '').trim();
  if (!s) {
    if (required && !allowEmpty) throw new Error(`${label} 不能为空`);
    return '';
  }
  if (s.length > maxLen || /[\u0000-\u001f\u007f]/.test(s)) {
    throw new Error(`${label} 格式或长度无效`);
  }
  return s;
}

const CUSTOM_PROVIDER_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Normalize raw config.json decision object into safe bounded defaults. */
export function normalizeDecisionConfig(raw, { providerIds = null } = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawUsage = input.usageGuard && typeof input.usageGuard === 'object' ? input.usageGuard : {};
  const rawBreakers = input.breakers && typeof input.breakers === 'object' ? input.breakers : {};
  const rawRole = input.roleProfile && typeof input.roleProfile === 'object' ? input.roleProfile : {};
  const rawModules = input.modules && typeof input.modules === 'object' ? input.modules : {};
  const rawGroup = rawModules.groupWake && typeof rawModules.groupWake === 'object' ? rawModules.groupWake : {};
  const rawCurator = rawModules.memoryCurator && typeof rawModules.memoryCurator === 'object' ? rawModules.memoryCurator : {};
  const rawSticker = rawModules.stickerFilter && typeof rawModules.stickerFilter === 'object' ? rawModules.stickerFilter : {};

  const allowedMain = (val) => {
    const s = String(val ?? '').trim();
    if (['opencode-go', 'opencode-console', 'custom'].includes(s)) return true;
    if (Array.isArray(providerIds)) return providerIds.includes(s);
    return CUSTOM_PROVIDER_SLUG_RE.test(s) && !['memory_llm', 'off', '__custom__', 'dsh'].includes(s);
  };
  const allowedRole = (val) => {
    const s = String(val ?? '').trim();
    if (['opencode-go', 'opencode-console', 'memory_llm', 'custom', 'off'].includes(s)) return true;
    if (Array.isArray(providerIds)) return providerIds.includes(s);
    return CUSTOM_PROVIDER_SLUG_RE.test(s) && !['__custom__', 'dsh'].includes(s);
  };

  const provider = allowedMain(input.provider) ? String(input.provider).trim() : 'opencode-go';
  const roleProvider = allowedRole(rawRole.provider) ? String(rawRole.provider).trim() : 'opencode-go';

  const thresholdCandidate = rawBreakers.threshold ?? rawBreakers.policyThreshold ?? rawBreakers.rateLimitThreshold;
  const legacyMaxImg = rawGroup.maxHotImages !== undefined || rawGroup.maxColdImages !== undefined
    ? Math.max(Number(rawGroup.maxHotImages) || 0, Number(rawGroup.maxColdImages) || 0)
    : 2;
  const rawKey = cleanTextField(input.apiKey, 4096, '');
  const roleKey = cleanTextField(rawRole.apiKey, 4096, '');

  return {
    enabled: input.enabled === true,
    provider,
    endpoint: cleanTextField(input.endpoint, 2048, ''),
    apiKey: rawKey,
    apiKeyEnv: cleanTextField(input.apiKeyEnv, 128, 'OPENCODE_API_KEY') || 'OPENCODE_API_KEY',
    timeoutMs: clampInt(input.timeoutMs, 5000, 1000, 30000),
    usageGuard: {
      enabled: rawUsage.enabled !== false,
      pauseAtPercent: clampInt(rawUsage.pauseAtPercent, 85, 1, 100),
      pollIntervalMs: clampInt(rawUsage.pollIntervalMs, 300000, 30000, 3600000),
    },
    breakers: {
      threshold: clampInt(thresholdCandidate, 5, 1, 20),
      cooldownMs: clampInt(rawBreakers.cooldownMs, 3600000, 60000, 86400000),
      quotaPauseMs: clampInt(rawBreakers.quotaPauseMs, 300000, 30000, 3600000),
    },
    roleProfile: {
      provider: roleProvider,
      model: cleanTextField(rawRole.model, 160, 'gemini-4-argon') || 'gemini-4-argon',
      fallbackToMemoryLlm: rawRole.fallbackToMemoryLlm !== false,
      endpoint: cleanTextField(rawRole.endpoint, 2048, ''),
      apiKey: roleKey,
      apiKeyEnv: cleanTextField(rawRole.apiKeyEnv, 128, ''),
      maxChars: clampInt(rawRole.maxChars, 800, 300, 1500),
      timeoutMs: clampInt(rawRole.timeoutMs, 15000, 3000, 60000),
    },
    modules: {
      groupWake: {
        enabled: rawGroup.enabled === true,
        dryRun: rawGroup.dryRun !== false,
        model: cleanTextField(rawGroup.model, 160, 'gemini-decision-1') || 'gemini-decision-1',
        fallbackModel: cleanTextField(rawGroup.fallbackModel, 160, rawGroup.fallbackModel === '' ? '' : 'jev-1.14'),
        contextMessages: clampInt(rawGroup.contextMessages, 10, 3, 30),
        ignoreConfidence: clampFloat(rawGroup.ignoreConfidence, 0.78, 0.50, 0.99),
        includeImages: rawGroup.includeImages !== false,
        maxImages: clampInt(rawGroup.maxImages ?? legacyMaxImg, 2, 0, 4),
        ignoreIdleLoneSticker: (rawGroup.ignoreIdleLoneSticker ?? rawGroup.ignoreColdLoneSticker) !== false,
      },
      memoryCurator: {
        enabled: rawCurator.enabled === true,
        dryRun: rawCurator.dryRun !== false,
        model: cleanTextField(rawCurator.model, 160, 'jev-1.14') || 'jev-1.14',
        fallbackModel: cleanTextField(rawCurator.fallbackModel, 160, ''),
        skipAssistantOrigin: rawCurator.skipAssistantOrigin !== false,
        keepConfidence: clampFloat(rawCurator.keepConfidence, 0.65, 0.50, 0.99),
      },
      stickerFilter: {
        enabled: rawSticker.enabled === true,
        dryRun: rawSticker.dryRun !== false,
        model: cleanTextField(rawSticker.model, 160, 'gpt-6-luna-decision') || 'gpt-6-luna-decision',
        fallbackModel: cleanTextField(rawSticker.fallbackModel, 160, rawSticker.fallbackModel === '' ? '' : 'gemini-decision-1'),
        rejectConfidence: clampFloat(rawSticker.rejectConfidence, 0.85, 0.50, 0.99),
        maxStickerProb: clampFloat(rawSticker.maxStickerProb, 0.20, 0.01, 0.50),
        maxDimension: clampInt(rawSticker.maxDimension, 512, 256, 1280),
      },
    },
  };
}

/** Validate WebUI POST payload and separate secrets from non-secret config. */
export function validateDecisionSettingsInput(body, currentConfig, { providerIds = [] } = {}) {
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const extraIds = Array.isArray(providerIds) ? providerIds.map((id) => String(id ?? '').trim()).filter(Boolean) : [];
  const cur = normalizeDecisionConfig(currentConfig, { providerIds: extraIds });

  const provider = strictStringField(input.provider ?? cur.provider, '供应商预设', { maxLen: 64, required: true, allowEmpty: false });
  if (!['opencode-go', 'opencode-console', 'custom', ...extraIds].includes(provider)) {
    throw new Error(`不支持的决策供应商：${provider}`);
  }
  const endpoint = strictStringField(input.endpoint ?? cur.endpoint, '自定义决策端点', { maxLen: 2048 });
  if (provider === 'custom') {
    validateDecisionEndpointShape(endpoint, { label: '自定义决策端点' });
  } else if (endpoint) {
    validateDecisionEndpointShape(endpoint, { label: '决策端点' });
  }

  const mainSecretRaw = strictStringField(input.apiKey, '决策 API Key', { maxLen: 4096 });
  const mainClear = input.clearApiKey === true;
  if (mainClear && mainSecretRaw) throw new Error('决策 API Key 不能同时填入新值并勾选清除');
  const apiKeyEnv = strictStringField(input.apiKeyEnv ?? cur.apiKeyEnv, '环境变量名', { maxLen: 128 }) || 'OPENCODE_API_KEY';

  const rawRole = input.roleProfile && typeof input.roleProfile === 'object' ? input.roleProfile : {};
  const roleProvider = strictStringField(rawRole.provider ?? cur.roleProfile.provider, '角色提炼供应商', { maxLen: 64, required: true, allowEmpty: false });
  if (!['opencode-go', 'opencode-console', 'memory_llm', 'custom', 'off', ...extraIds].includes(roleProvider)) {
    throw new Error(`不支持的角色提炼供应商：${roleProvider}`);
  }
  const roleModel = strictStringField(rawRole.model ?? cur.roleProfile.model, '角色提炼模型 ID', {
    maxLen: 160,
    required: roleProvider !== 'off' && roleProvider !== 'memory_llm',
    allowEmpty: roleProvider === 'off' || roleProvider === 'memory_llm',
  }) || 'gemini-4-argon';
  const roleEndpoint = strictStringField(rawRole.endpoint ?? cur.roleProfile.endpoint, '角色提炼 Endpoint', { maxLen: 2048 });
  if (roleProvider === 'custom') {
    validateDecisionEndpointShape(roleEndpoint, { label: '角色提炼 Endpoint' });
  } else if (roleEndpoint) {
    validateDecisionEndpointShape(roleEndpoint, { label: '角色提炼 Endpoint' });
  }
  const roleSecretRaw = strictStringField(rawRole.apiKey, '角色提炼 API Key', { maxLen: 4096 });
  const roleClear = rawRole.clearApiKey === true;
  if (roleClear && roleSecretRaw) throw new Error('角色提炼 API Key 不能同时填入新值并勾选清除');
  const roleKeyEnv = strictStringField(rawRole.apiKeyEnv ?? cur.roleProfile.apiKeyEnv, '角色提炼环境变量名', { maxLen: 128 });

  const rawMod = input.modules && typeof input.modules === 'object' ? input.modules : {};
  const rawGroup = rawMod.groupWake && typeof rawMod.groupWake === 'object' ? rawMod.groupWake : {};
  const rawCurator = rawMod.memoryCurator && typeof rawMod.memoryCurator === 'object' ? rawMod.memoryCurator : {};
  const rawSticker = rawMod.stickerFilter && typeof rawMod.stickerFilter === 'object' ? rawMod.stickerFilter : {};

  const groupModel = strictStringField(rawGroup.model ?? cur.modules.groupWake.model, '群聊读空气主模型', { maxLen: 160, required: true, allowEmpty: false });
  const groupFallback = strictStringField(rawGroup.fallbackModel ?? cur.modules.groupWake.fallbackModel, '群聊读空气兜底模型', { maxLen: 160 });

  const curatorModel = strictStringField(rawCurator.model ?? cur.modules.memoryCurator.model, '旧记忆粗筛主模型', { maxLen: 160, required: true, allowEmpty: false });
  const curatorFallback = strictStringField(rawCurator.fallbackModel ?? cur.modules.memoryCurator.fallbackModel, '旧记忆粗筛兜底模型', { maxLen: 160 });

  const stickerModel = strictStringField(rawSticker.model ?? cur.modules.stickerFilter.model, '表情图预筛主模型', { maxLen: 160, required: true, allowEmpty: false });
  const stickerFallback = strictStringField(rawSticker.fallbackModel ?? cur.modules.stickerFilter.fallbackModel, '表情图预筛兜底模型', { maxLen: 160 });

  const merged = normalizeDecisionConfig({
    ...cur,
    enabled: input.enabled ?? cur.enabled,
    provider,
    endpoint,
    // Keep config.json literal key empty once user manages key via WebUI secret store.
    apiKey: mainClear || mainSecretRaw ? '' : cur.apiKey,
    apiKeyEnv,
    timeoutMs: input.timeoutMs ?? cur.timeoutMs,
    usageGuard: { ...cur.usageGuard, ...(input.usageGuard || {}) },
    breakers: { ...cur.breakers, ...(input.breakers || {}) },
    roleProfile: {
      ...cur.roleProfile,
      provider: roleProvider,
      model: roleModel,
      fallbackToMemoryLlm: rawRole.fallbackToMemoryLlm ?? cur.roleProfile.fallbackToMemoryLlm,
      endpoint: roleEndpoint,
      apiKey: roleClear || roleSecretRaw ? '' : cur.roleProfile.apiKey,
      apiKeyEnv: roleKeyEnv,
      maxChars: rawRole.maxChars ?? cur.roleProfile.maxChars,
      timeoutMs: rawRole.timeoutMs ?? cur.roleProfile.timeoutMs,
    },
    modules: {
      groupWake: {
        ...cur.modules.groupWake,
        ...rawGroup,
        model: groupModel,
        fallbackModel: groupFallback,
      },
      memoryCurator: {
        ...cur.modules.memoryCurator,
        ...rawCurator,
        model: curatorModel,
        fallbackModel: curatorFallback,
      },
      stickerFilter: {
        ...cur.modules.stickerFilter,
        ...rawSticker,
        model: stickerModel,
        fallbackModel: stickerFallback,
      },
    },
  });

  return {
    nextConfig: merged,
    mainSecretAction: mainClear ? { action: 'clear', val: '' } : (mainSecretRaw ? { action: 'set', val: mainSecretRaw } : { action: 'keep', val: '' }),
    roleSecretAction: roleClear ? { action: 'clear', val: '' } : (roleSecretRaw ? { action: 'set', val: roleSecretRaw } : { action: 'keep', val: '' }),
  };
}

function emptyConfusionBucket() {
  return {
    ignore: { replied: 0, silent: 0 },
    defer: { replied: 0, silent: 0 },
    wake: { replied: 0, silent: 0 },
  };
}

function emptyMetricsState() {
  return {
    version: 1,
    totalCalls: 0,
    fallbackCalls: 0,
    failOpenCount: 0,
    allowanceUsd: 0,
    groupWake: {
      evaluated: 0,
      coldFastPathIgnored: 0,
      suppressed: 0,
      deferred: 0,
      woke: 0,
      wouldSuppressReplied: 0,
      wouldSuppressSilent: 0,
      matrix: {
        hot: emptyConfusionBucket(),
        cold: emptyConfusionBucket(),
      },
    },
    memoryCurator: {
      evaluated: 0,
      skippedAssistant: 0,
      exactMatches: 0,
      totalKeep: 0,
      totalNonKeep: 0,
      buckets: Object.fromEntries(
        CURATOR_CALIBRATION_BUCKETS.map((t) => [t.toFixed(2), { keepPruned: 0, nonKeepPruned: 0 }]),
      ),
    },
    stickerFilter: {
      evaluated: 0,
      rejected: 0,
      wouldReject: 0,
      rejectMatchedNotSticker: 0,
      rejectMissedRealSticker: 0,
      passWasSticker: 0,
      passNotSticker: 0,
    },
    recentEvents: [],
  };
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function stripMessagePlaceholders(text) {
  return String(text ?? '')
    .replace(/\[(?:图片|动画表情|表情(?::[^\]]*)?)\]/g, '')
    .replace(/\s+/g, '')
    .trim();
}

function formatCuratorStatePayload(group) {
  const rows = Array.isArray(group?.rows) ? group.rows : [];
  const compact = {
    source: String(group?.key || ''),
    records: rows.slice(0, 4).map((r, i) => ({
      number: i + 1,
      content: String(r?.content ?? '').slice(0, 1200),
      sourceContext: String(r?.metadata?.sourceContext ?? '').slice(0, 160),
      observedAt: r?.metadata?.observedAt || r?.observedAt || '',
      participants: Array.isArray(r?.metadata?.participants) ? r.metadata.participants.slice(0, 8) : [],
    })),
  };
  let serialized = JSON.stringify(compact);
  if (serialized.length > 4000) {
    compact.records = compact.records.map((r) => ({ ...r, content: r.content.slice(0, 700) }));
    serialized = JSON.stringify(compact);
  }
  return serialized;
}

/**
 * Create a self-contained decision orchestration service.
 * Dependencies are passed explicitly so this module never mutates bridge globals directly.
 */
export function createDecisionService({
  stateDir,
  getConfig,
  llmProviders = null,
  readActiveRole = () => null,
  readMemoryLlmProvider = () => null,
  atomicWriteJson,
  readJsonSafe,
  log = () => {},
  redactText = (text) => String(text ?? ''),
  transport,
  now = () => Date.now(),
} = {}) {
  const secretsPath = stateDir ? path.join(stateDir, DECISION_SECRETS_FILE) : '';
  const profileCachePath = stateDir ? path.join(stateDir, ROLE_PROFILE_CACHE_FILE) : '';
  const metricsPath = stateDir ? path.join(stateDir, METRICS_FILE) : '';
  const tracesPath = stateDir ? path.join(stateDir, 'decision-group-wake-dryrun.jsonl') : '';

  const readJson = (file, fallback) => {
    if (!file) return fallback;
    if (typeof readJsonSafe === 'function') return readJsonSafe(file, fallback, false);
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      return fallback;
    }
  };

  const writeJson = (file, value, mode = undefined) => {
    if (!file) return;
    if (typeof atomicWriteJson === 'function') {
      atomicWriteJson(file, value);
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), mode ? { mode } : undefined);
    fs.renameSync(tmp, file);
  };

  const writeSecretJson = (file, value) => {
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  };

  const MAX_DRYRUN_TRACE_LINES = 500;

  function safeRedact(value, maxLen = 400) {
    const raw = String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
    if (!raw) return '';
    let clean = raw;
    try {
      clean = typeof redactText === 'function' ? String(redactText(raw) ?? raw) : raw;
    } catch {
      clean = raw;
    }
    return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
  }

  function readTraceLinesFromFile(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return [];
    try {
      const text = fs.readFileSync(filePath, 'utf8');
      if (!text) return [];
      const rows = [];
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          rows.push(JSON.parse(trimmed));
        } catch {}
      }
      return rows;
    } catch {
      return [];
    }
  }

  let traceLineCount = tracesPath ? readTraceLinesFromFile(tracesPath).length : 0;

  function appendDryRunTrace(record) {
    if (!tracesPath || !record) return;
    try {
      fs.mkdirSync(path.dirname(tracesPath), { recursive: true });
      if (traceLineCount >= MAX_DRYRUN_TRACE_LINES) {
        const backupPath = `${tracesPath}.1`;
        try { fs.rmSync(backupPath, { force: true }); } catch {}
        if (fs.existsSync(tracesPath)) {
          fs.renameSync(tracesPath, backupPath);
        }
        traceLineCount = 0;
      }
      fs.appendFileSync(tracesPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(tracesPath, 0o600); } catch {}
      traceLineCount += 1;
    } catch {}
  }

  function readDryRunTraces({ limit = 50 } = {}) {
    const parsedLimit = limit === null || limit === undefined || limit === '' ? 50 : limit;
    const cap = clampInt(parsedLimit, 50, 1, MAX_DRYRUN_TRACE_LINES);
    const items = tracesPath ? readTraceLinesFromFile(tracesPath) : [];
    traceLineCount = items.length;
    return {
      ok: true,
      file: tracesPath ? 'state/decision-group-wake-dryrun.jsonl' : '',
      total: items.length,
      maxLines: MAX_DRYRUN_TRACE_LINES,
      traces: items.slice(-cap),
    };
  }

  function clearDryRunTraces() {
    if (tracesPath) {
      try { fs.rmSync(tracesPath, { force: true }); } catch {}
      try { fs.rmSync(`${tracesPath}.1`, { force: true }); } catch {}
    }
    traceLineCount = 0;
    return { ok: true, cleared: true, total: 0 };
  }

  function loadSecrets() {
    const raw = readJson(secretsPath, {});
    return {
      mainText: typeof raw?.main === 'string' ? raw.main : '',
      roleText: typeof raw?.role === 'string' ? raw.role : '',
    };
  }

  let secrets = loadSecrets();
  let metrics = (() => {
    const base = emptyMetricsState();
    const saved = readJson(metricsPath, null);
    if (!saved || saved.version !== 1) return base;
    return {
      ...base,
      ...saved,
      groupWake: {
        ...base.groupWake,
        ...(saved.groupWake || {}),
        matrix: {
          hot: { ...emptyConfusionBucket(), ...(saved.groupWake?.matrix?.hot || {}) },
          cold: { ...emptyConfusionBucket(), ...(saved.groupWake?.matrix?.cold || {}) },
        },
      },
      memoryCurator: {
        ...base.memoryCurator,
        ...(saved.memoryCurator || {}),
        buckets: { ...base.memoryCurator.buckets, ...(saved.memoryCurator?.buckets || {}) },
      },
      stickerFilter: { ...base.stickerFilter, ...(saved.stickerFilter || {}) },
      recentEvents: Array.isArray(saved.recentEvents) ? saved.recentEvents.slice(-MAX_RECENT_EVENTS) : [],
    };
  })();

  let metricsDirty = false;
  let metricsFlushTimer = null;
  function scheduleMetricsSave() {
    if (!metricsPath || metricsDirty && metricsFlushTimer) return;
    metricsDirty = true;
    if (metricsFlushTimer) return;
    metricsFlushTimer = setTimeout(() => {
      metricsFlushTimer = null;
      metricsDirty = false;
      try { writeJson(metricsPath, metrics); } catch {}
    }, 1500);
    metricsFlushTimer.unref?.();
  }

  function flushMetricsSync({ finalizePending = false } = {}) {
    if (finalizePending && typeof finishGroupWakeTurn === 'function') {
      finishGroupWakeTurn({ turnReason: 'shutdown' });
    }
    if (metricsFlushTimer) {
      clearTimeout(metricsFlushTimer);
      metricsFlushTimer = null;
    }
    if (metricsDirty && metricsPath) {
      metricsDirty = false;
      try { writeJson(metricsPath, metrics); } catch {}
    }
  }

  function pushRecentEvent(evt) {
    metrics.recentEvents.push({ at: now(), ...evt });
    if (metrics.recentEvents.length > MAX_RECENT_EVENTS) {
      metrics.recentEvents.splice(0, metrics.recentEvents.length - MAX_RECENT_EVENTS);
    }
    scheduleMetricsSave();
  }

  // Unified 400 (policy) + 429 (rate_limit) breaker map.
  const breakers = new Map();
  let quotaPausedUntil = 0;
  let lastQuotaPauseReason = '';
  let usageGuardCache = { status: null, fetchedAt: 0, inFlight: null };

  // In-memory role profile cache mirrored to state/decision-role-profile.json.
  let roleProfileCache = (() => {
    const saved = readJson(profileCachePath, null);
    return saved && saved.version === ROLE_PROFILE_TEMPLATE_VERSION ? saved : null;
  })();
  let roleProfileInFlight = null;

  // Pending groupWake shadow observations indexed by groupKey (zero chat text stored).
  const pendingWakeObservations = new Map();

  function cfgNow() {
    return normalizeDecisionConfig(typeof getConfig === 'function' ? getConfig() : {});
  }

  function resolveMainTarget(cfg, overrideProviderId = '') {
    const targetId = String(overrideProviderId || cfg.provider || 'opencode-go').trim();
    const reg = targetId && targetId !== 'custom' && typeof llmProviders?.resolveProvider === 'function'
      ? llmProviders.resolveProvider(targetId)
      : null;
    if (reg) {
      const legacy = targetId === cfg.provider && (secrets.mainText || cfg.apiKey)
        ? resolveDecisionApiKey({ ...cfg, provider: reg.isOpenCode ? reg.preset : 'custom' }, { secretText: secrets.mainText, defaultEnv: 'OPENCODE_API_KEY' })
        : null;
      const key = legacy?.key || reg.key || '';
      const source = legacy?.key ? legacy.source : (reg.key ? (reg.keySource || 'provider-registry') : 'none');
      const matchedEnv = legacy?.key ? (legacy.matchedEnv || '') : (reg.matchedEnv || '');
      return {
        providerId: reg.id,
        wireProvider: reg.isOpenCode ? reg.preset : 'custom',
        wireEndpoint: reg.isOpenCode ? '' : (reg.systemOneUrl || (targetId === cfg.provider ? cfg.endpoint : '')),
        isOpenCode: Boolean(reg.isOpenCode),
        supportsUsageGuard: reg.preset === 'opencode-go',
        key,
        source,
        matchedEnv,
      };
    }
    const cred = resolveDecisionApiKey(
      { ...cfg, provider: targetId },
      { secretText: secrets.mainText, defaultEnv: 'OPENCODE_API_KEY' }
    );
    return {
      providerId: targetId,
      wireProvider: DECISION_PROVIDERS[targetId] ? targetId : 'custom',
      wireEndpoint: DECISION_PROVIDERS[targetId] && targetId !== 'custom' ? '' : cfg.endpoint,
      isOpenCode: Boolean(DECISION_PROVIDERS[targetId]?.isOpenCode),
      supportsUsageGuard: Boolean(DECISION_PROVIDERS[targetId]?.supportsUsageGuard),
      key: cred.key,
      source: cred.source,
      matchedEnv: cred.matchedEnv,
    };
  }

  function resolveMainCredential(cfg) {
    const target = resolveMainTarget(cfg);
    return { key: target.key, source: target.source, matchedEnv: target.matchedEnv };
  }

  function resolveRoleSourceConfig(cfg) {
    const rp = cfg.roleProfile;
    if (rp.provider === 'off') return { enabled: false, provider: 'off' };
    if (rp.provider === 'memory_llm') {
      const mem = typeof readMemoryLlmProvider === 'function' ? readMemoryLlmProvider() : null;
      if (!mem?.configured) return { enabled: false, provider: 'memory_llm', reason: 'A_Memorix LLM 未配置' };
      return {
        enabled: true,
        provider: 'memory_llm',
        wireProvider: 'custom',
        endpoint: mem.endpoint,
        model: rp.model && rp.model !== 'gemini-4-argon' ? rp.model : mem.model,
        key: mem.key || '',
        timeoutMs: rp.timeoutMs,
        maxChars: rp.maxChars,
      };
    }
    if (rp.provider === 'custom') {
      const cred = resolveDecisionApiKey(rp, { secretText: secrets.roleText, defaultEnv: rp.apiKeyEnv || cfg.apiKeyEnv });
      return {
        enabled: Boolean(rp.endpoint && rp.model),
        provider: 'custom',
        wireProvider: 'custom',
        endpoint: rp.endpoint,
        model: rp.model,
        key: cred.key || '',
        keySource: cred.source,
        timeoutMs: rp.timeoutMs,
        maxChars: rp.maxChars,
      };
    }
    const reg = typeof llmProviders?.resolveProvider === 'function' ? llmProviders.resolveProvider(rp.provider) : null;
    if (reg) {
      const roleOverride = rp.apiKey || secrets.roleText || rp.apiKeyEnv
        ? resolveDecisionApiKey({ ...rp, provider: reg.isOpenCode ? reg.preset : 'custom' }, { secretText: secrets.roleText, defaultEnv: rp.apiKeyEnv || cfg.apiKeyEnv })
        : null;
      const key = roleOverride?.key || reg.key || (reg.isOpenCode ? resolveMainCredential(cfg).key : '');
      const keySource = roleOverride?.key ? roleOverride.source : (reg.key ? reg.keySource : (reg.isOpenCode ? resolveMainCredential(cfg).source : 'none'));
      const wireProvider = reg.isOpenCode ? reg.preset : 'custom';
      const endpoint = reg.isOpenCode ? '' : reg.chatCompletionsUrl;
      return {
        enabled: Boolean((reg.isOpenCode ? key : endpoint) && rp.model),
        provider: reg.id,
        wireProvider,
        endpoint,
        model: rp.model,
        key,
        keySource,
        timeoutMs: rp.timeoutMs,
        maxChars: rp.maxChars,
      };
    }
    // opencode-go or opencode-console: inherit main key unless roleProfile specifies its own key/env.
    const roleCred = rp.apiKey || secrets.roleText || rp.apiKeyEnv
      ? resolveDecisionApiKey(rp, { secretText: secrets.roleText, defaultEnv: rp.apiKeyEnv || cfg.apiKeyEnv })
      : resolveMainCredential(cfg);
    return {
      enabled: Boolean(roleCred.key && rp.model),
      provider: rp.provider,
      wireProvider: rp.provider,
      endpoint: '',
      model: rp.model,
      key: roleCred.key,
      keySource: roleCred.source,
      timeoutMs: rp.timeoutMs,
      maxChars: rp.maxChars,
    };
  }

  async function refreshUsageGuardIfNeeded(cfg, key, force = false, signal) {
    const mainTarget = resolveMainTarget(cfg);
    if (!mainTarget.supportsUsageGuard || !cfg.usageGuard.enabled || !key) {
      return null;
    }
    const t = now();
    if (!force && usageGuardCache.status && (t - usageGuardCache.fetchedAt) < cfg.usageGuard.pollIntervalMs) {
      return usageGuardCache.status;
    }
    if (usageGuardCache.inFlight) return usageGuardCache.inFlight;
    usageGuardCache.inFlight = (async () => {
      const res = await fetchGoUsage({ key, timeoutMs: cfg.timeoutMs, signal, transport });
      if (res.ok) {
        usageGuardCache.status = res;
        usageGuardCache.fetchedAt = now();
      }
      return usageGuardCache.status;
    })();
    try {
      return await usageGuardCache.inFlight;
    } finally {
      usageGuardCache.inFlight = null;
    }
  }

  function prepareStateForModel(state, modelId, providerId = '') {
    const regModel = providerId && typeof llmProviders?.resolveModel === 'function'
      ? llmProviders.resolveModel(providerId, modelId)?.model
      : null;
    const supportsImg = typeof regModel?.supportsImages === 'boolean'
      ? regModel.supportsImages
      : modelSupportsImages(modelId);
    if (typeof state === 'string' || supportsImg) {
      return { payloadState: state, strippedImages: false };
    }
    if (!Array.isArray(state)) return { payloadState: state, strippedImages: false };
    let stripped = false;
    const textChunks = [];
    for (const part of state) {
      if (part?.type === 'image_url') {
        stripped = true;
      } else if (part?.type === 'text' && typeof part.text === 'string') {
        textChunks.push(part.text);
      }
    }
    if (stripped) {
      textChunks.push('（当前备用模型仅支持纯文本与已学表情描述，原始图片未附带）');
    }
    return { payloadState: textChunks.join('\n'), strippedImages: stripped };
  }

  function checkBreakerState(policyKey, rateKey, t) {
    const policyEntry = breakers.get(policyKey);
    const rateEntry = breakers.get(rateKey);
    const entries = [policyEntry, rateEntry].filter(Boolean);
    for (const e of entries) {
      if (e.openUntil > t) {
        return { open: true, openReason: e.kind, isProbe: false, probeKeys: [] };
      }
    }
    const expired = entries.filter((e) => e.openUntil > 0 && e.openUntil <= t);
    if (expired.length > 0) {
      // Allow only one concurrent probe per expired breaker; others use fallback while probe runs.
      if (expired.some((e) => e.probing)) {
        return { open: true, openReason: expired[0].kind, isProbe: false, probeKeys: [] };
      }
      for (const e of expired) e.probing = true;
      return { open: false, openReason: '', isProbe: true, probeKeys: expired.map((e) => e.key) };
    }
    return { open: false, openReason: '', isProbe: false, probeKeys: [] };
  }

  function releaseProbeLocks(probeKeys) {
    for (const k of probeKeys) {
      const e = breakers.get(k);
      if (e) e.probing = false;
    }
  }

  function recordBreakerFailure(key, kind, scopeKey, model, message, retryAfterMs, wasProbe, cfg, t) {
    const entry = breakers.get(key) || {
      key,
      kind,
      model,
      scopeKey,
      failures: 0,
      openUntil: 0,
      probing: false,
      lastError: '',
      updatedAt: t,
    };
    entry.probing = false;
    entry.kind = kind;
    entry.failures += 1;
    entry.lastError = String(message || '');
    entry.updatedAt = t;
    if (wasProbe || entry.failures >= cfg.breakers.threshold) {
      entry.openUntil = t + Math.max(cfg.breakers.cooldownMs, retryAfterMs || 0);
    }
    breakers.set(key, entry);
  }

  function accumulateUsage(usage) {
    if (!usage) return;
    const allow = Number(usage.allowanceUsd);
    if (Number.isFinite(allow) && allow > 0) {
      metrics.allowanceUsd += allow;
    }
  }

  /**
   * Call System One with unified 400(policy) + 429(rate_limit) fallback channel and breakers.
   */
  async function decideWithFallback({
    moduleName,
    scopeKey = 'global',
    primaryModel,
    fallbackModel = '',
    state,
    questions,
    signal,
  }) {
    const cfg = cfgNow();
    const mainTarget = resolveMainTarget(cfg);
    const { key } = mainTarget;
    if (!key && mainTarget.isOpenCode) {
      metrics.failOpenCount += 1;
      scheduleMetricsSave();
      return { ok: false, failOpen: true, reason: 'missing_api_key' };
    }

    const t = now();
    if (quotaPausedUntil > t) {
      metrics.failOpenCount += 1;
      scheduleMetricsSave();
      return { ok: false, failOpen: true, reason: 'quota_paused' };
    }

    if (mainTarget.supportsUsageGuard && cfg.usageGuard.enabled) {
      const usageStatus = await refreshUsageGuardIfNeeded(cfg, key, false, signal);
      if (usageStatus && usageStatus.maxPercent >= cfg.usageGuard.pauseAtPercent) {
        metrics.failOpenCount += 1;
        scheduleMetricsSave();
        return { ok: false, failOpen: true, reason: 'usage_guard_paused' };
      }
    }

    const cleanPrimary = String(primaryModel || '').trim();
    const cleanFallback = String(fallbackModel || '').trim();
    const policyKey = `policy:${moduleName}:${scopeKey}`;
    const rateKey = `rate_limit:${cleanPrimary}`;
    const gate = checkBreakerState(policyKey, rateKey, t);

    const invokeModel = async (targetModel, { asFallback = false, fallbackReason = '' } = {}) => {
      const { payloadState, strippedImages } = prepareStateForModel(state, targetModel, mainTarget.providerId);
      metrics.totalCalls += 1;
      if (asFallback) metrics.fallbackCalls += 1;
      const res = await callSystemOne({
        provider: mainTarget.wireProvider,
        endpoint: mainTarget.wireEndpoint,
        key,
        model: targetModel,
        state: payloadState,
        questions,
        timeoutMs: cfg.timeoutMs,
        signal,
        transport,
      });
      if (res.ok) accumulateUsage(res.usage);
      scheduleMetricsSave();
      return { res, strippedImages, asFallback, fallbackReason };
    };

    if (gate.open) {
      if (!cleanFallback || cleanFallback === cleanPrimary) {
        metrics.failOpenCount += 1;
        scheduleMetricsSave();
        return { ok: false, failOpen: true, reason: `breaker_open_${gate.openReason}` };
      }
      const fb = await invokeModel(cleanFallback, { asFallback: true, fallbackReason: `breaker_${gate.openReason}` });
      if (fb.res.ok) {
        return {
          ok: true,
          usedModel: cleanFallback,
          usedFallback: true,
          fallbackReason: `breaker_${gate.openReason}`,
          strippedImages: fb.strippedImages,
          answers: fb.res.answers,
          usage: fb.res.usage,
          latencyMs: fb.res.latencyMs,
        };
      }
      if (fb.res.kind === 'quota' || fb.res.kind === 'rate_limit') {
        quotaPausedUntil = now() + Math.max(cfg.breakers.quotaPauseMs, fb.res.retryAfterMs || 0);
        lastQuotaPauseReason = fb.res.message || '兜底模型同样受限，短暂全停保护额度';
        log(`⚠️ 决策兜底模型 ${cleanFallback} 触发 ${fb.res.kind}，全局暂停决策 ${Math.round(cfg.breakers.quotaPauseMs / 60000)} 分钟`);
      }
      metrics.failOpenCount += 1;
      scheduleMetricsSave();
      return { ok: false, failOpen: true, reason: `fallback_${fb.res.kind}` };
    }

    let primaryOutcome;
    try {
      primaryOutcome = await invokeModel(cleanPrimary);
    } finally {
      releaseProbeLocks(gate.probeKeys);
    }

    const pRes = primaryOutcome.res;
    if (pRes.ok) {
      breakers.delete(policyKey);
      breakers.delete(rateKey);
      return {
        ok: true,
        usedModel: cleanPrimary,
        usedFallback: false,
        fallbackReason: '',
        strippedImages: primaryOutcome.strippedImages,
        answers: pRes.answers,
        usage: pRes.usage,
        latencyMs: pRes.latencyMs,
      };
    }

    if (pRes.kind === 'quota') {
      quotaPausedUntil = now() + Math.max(cfg.breakers.quotaPauseMs, pRes.retryAfterMs || 0);
      lastQuotaPauseReason = pRes.message || 'OpenCode 账户额度触顶';
      metrics.failOpenCount += 1;
      scheduleMetricsSave();
      log(`⚠️ 决策模型返回额度上限错误，停止切换并保护性放行：${pRes.message}`);
      return { ok: false, failOpen: true, reason: 'quota_paused' };
    }

    if (pRes.kind === 'policy' || pRes.kind === 'rate_limit') {
      const targetKey = pRes.kind === 'policy' ? policyKey : rateKey;
      const scopeLabel = pRes.kind === 'policy' ? `${moduleName}:${scopeKey}` : 'all-scopes';
      recordBreakerFailure(
        targetKey,
        pRes.kind,
        scopeLabel,
        cleanPrimary,
        pRes.message,
        pRes.retryAfterMs,
        gate.isProbe,
        cfg,
        now(),
      );

      if (cleanFallback && cleanFallback !== cleanPrimary) {
        const fb = await invokeModel(cleanFallback, { asFallback: true, fallbackReason: pRes.kind });
        if (fb.res.ok) {
          return {
            ok: true,
            usedModel: cleanFallback,
            usedFallback: true,
            fallbackReason: pRes.kind,
            strippedImages: fb.strippedImages,
            answers: fb.res.answers,
            usage: fb.res.usage,
            latencyMs: fb.res.latencyMs,
          };
        }
        if (fb.res.kind === 'quota' || fb.res.kind === 'rate_limit') {
          quotaPausedUntil = now() + Math.max(cfg.breakers.quotaPauseMs, fb.res.retryAfterMs || 0);
          lastQuotaPauseReason = fb.res.message || '主用与兜底模型均遭遇限流/配额上限';
          log(`⚠️ 决策兜底模型 ${cleanFallback} 同样返回 ${fb.res.kind}，全局暂停决策并放行`);
        }
      }
      metrics.failOpenCount += 1;
      scheduleMetricsSave();
      return { ok: false, failOpen: true, reason: `primary_${pRes.kind}` };
    }

    metrics.failOpenCount += 1;
    scheduleMetricsSave();
    return { ok: false, failOpen: true, reason: pRes.kind || 'error' };
  }

  /**
   * Automatically distill active role card on SHA-256 hash change and cache to disk.
   * Never throws or falls back to raw role card body.
   */
  async function getRoleProfile({ forceRefresh = false, signal } = {}) {
    const cfg = cfgNow();
    const active = typeof readActiveRole === 'function' ? readActiveRole() : null;
    const roleName = String(active?.name ?? '').trim();
    const roleContent = String(active?.content ?? '');

    if (!roleName || !roleContent.trim()) {
      return { roleName: '', profileText: '', source: 'none', cached: true };
    }
    if (cfg.roleProfile.provider === 'off') {
      return { roleName, profileText: '', source: 'off_name_only', cached: true };
    }

    const contentHash = sha256Hex(roleContent);
    const sourceCfg = resolveRoleSourceConfig(cfg);
    if (
      !forceRefresh
      && roleProfileCache
      && roleProfileCache.version === ROLE_PROFILE_TEMPLATE_VERSION
      && roleProfileCache.roleName === roleName
      && roleProfileCache.contentHash === contentHash
      && roleProfileCache.provider === cfg.roleProfile.provider
      && roleProfileCache.model === (sourceCfg.model || cfg.roleProfile.model)
      && roleProfileCache.maxChars === cfg.roleProfile.maxChars
      && roleProfileCache.profileText
    ) {
      return {
        roleName,
        profileText: roleProfileCache.profileText,
        contentHash,
        cached: true,
        source: roleProfileCache.source || cfg.roleProfile.provider,
        distilledAt: roleProfileCache.distilledAt,
      };
    }

    if (roleProfileInFlight && !forceRefresh) return roleProfileInFlight;

    const run = async () => {
      let attempt = null;
      let usedSource = sourceCfg.provider;
      if (sourceCfg.enabled) {
        attempt = await distillRoleProfileText({
          provider: sourceCfg.wireProvider || (sourceCfg.provider === 'memory_llm' ? 'custom' : sourceCfg.provider),
          endpoint: sourceCfg.endpoint,
          key: sourceCfg.key,
          model: sourceCfg.model,
          roleName,
          roleContent,
          maxChars: cfg.roleProfile.maxChars,
          timeoutMs: cfg.roleProfile.timeoutMs,
          signal,
          transport,
        });
      }

      if ((!attempt || !attempt.ok) && cfg.roleProfile.fallbackToMemoryLlm && sourceCfg.provider !== 'memory_llm') {
        const mem = typeof readMemoryLlmProvider === 'function' ? readMemoryLlmProvider() : null;
        if (mem?.configured) {
          usedSource = 'memory_llm';
          attempt = await distillRoleProfileText({
            provider: 'custom',
            endpoint: mem.endpoint,
            key: mem.key || '',
            model: mem.model,
            roleName,
            roleContent,
            maxChars: cfg.roleProfile.maxChars,
            timeoutMs: cfg.roleProfile.timeoutMs,
            signal,
            transport,
          });
        }
      }

      if (attempt?.ok) {
        accumulateUsage(attempt.usage);
        roleProfileCache = {
          version: ROLE_PROFILE_TEMPLATE_VERSION,
          roleName,
          contentHash,
          provider: cfg.roleProfile.provider,
          model: attempt.model,
          maxChars: cfg.roleProfile.maxChars,
          source: usedSource,
          profileText: attempt.profileText,
          distilledAt: now(),
          allowanceUsd: Number(attempt.usage?.allowanceUsd || 0),
        };
        try { writeJson(profileCachePath, roleProfileCache); } catch {}
        scheduleMetricsSave();
        log(`角色唤醒画像已自动更新：${roleName}（${Array.from(attempt.profileText).length} 字，源=${usedSource}）`);
        return {
          roleName,
          profileText: attempt.profileText,
          contentHash,
          cached: false,
          source: usedSource,
          distilledAt: roleProfileCache.distilledAt,
        };
      }

      const reason = attempt?.message || sourceCfg.reason || '未就绪';
      log(`⚠️ 角色唤醒画像提炼失败，本次仅使用角色名「${roleName}」：${reason}`);
      return { roleName, profileText: '', contentHash, cached: false, source: 'name_only_fallback', error: reason };
    };

    const promise = run();
    if (!forceRefresh) roleProfileInFlight = promise;
    try {
      return await promise;
    } finally {
      if (roleProfileInFlight === promise) roleProfileInFlight = null;
    }
  }

  function finalizeObservation(obs, turnReason = 'completed') {
    if (!obs) return;
    const reason = String(turnReason || 'completed');
    const aborted = reason !== 'completed' && !obs.replied;
    const outcome = obs.replied ? 'replied' : (aborted ? 'aborted' : 'silent');
    if (!obs.countedOutcome && obs.evaluated && outcome !== 'aborted') {
      obs.countedOutcome = outcome;
      const bucket = metrics.groupWake.matrix[obs.mode]?.[obs.action];
      if (bucket) {
        if (outcome === 'replied') bucket.replied += 1;
        else bucket.silent += 1;
      }
      if (obs.wouldSuppress) {
        if (outcome === 'replied') metrics.groupWake.wouldSuppressReplied += 1;
        else metrics.groupWake.wouldSuppressSilent += 1;
      }
      scheduleMetricsSave();
    }
    if (obs.dryRunTrace) {
      appendDryRunTrace({
        ...obs.dryRunTrace,
        deliveredAt: obs.at,
        finishedAt: now(),
        turnReason: reason,
        groundTruth: {
          outcome,
          didReadGroup: Boolean(obs.didReadGroup),
          readSources: obs.readSources || [],
          replyCount: obs.replyCount || 0,
          stickerCount: obs.stickerCount || 0,
          replyLatencyMs: obs.firstReplyAt ? Math.max(0, obs.firstReplyAt - obs.at) : null,
          replyTexts: obs.replyTexts || [],
          replyStickers: obs.replyStickers || [],
        },
      });
    }
  }

  function pruneExpiredPendingObservations(t = now()) {
    for (const [k, list] of pendingWakeObservations) {
      const kept = [];
      for (const item of list) {
        if (t - item.at <= PENDING_WAKE_TTL_MS) kept.push(item);
        else finalizeObservation(item, item.replied ? 'ttl_expired_replied' : 'ttl_expired');
      }
      if (kept.length) pendingWakeObservations.set(k, kept);
      else pendingWakeObservations.delete(k);
    }
    let total = 0;
    for (const list of pendingWakeObservations.values()) total += list.length;
    if (total > MAX_PENDING_WAKE_OBS) {
      for (const [k, list] of pendingWakeObservations) {
        while (list.length > 0 && total > MAX_PENDING_WAKE_OBS) {
          const dropped = list.shift();
          total -= 1;
          finalizeObservation(dropped, dropped?.replied ? 'cap_evicted_replied' : 'cap_evicted');
        }
        if (!list.length) pendingWakeObservations.delete(k);
      }
    }
  }

  function buildTraceContextMessages(ordered) {
    const senderAliases = new Map();
    let aliasSeq = 0;
    const labelFor = (m) => {
      if (m?.isSelf) return '我方(角色)';
      const uid = String(m?.userId ?? m?.sender ?? '');
      if (!senderAliases.has(uid)) {
        aliasSeq += 1;
        senderAliases.set(uid, m?.isOwner ? `群友${aliasSeq}(熟悉对象)` : `群友${aliasSeq}`);
      }
      return senderAliases.get(uid);
    };

    return ordered.map((m) => {
      const alias = labelFor(m);
      const rawBody = String(m?.plain ?? m?.text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
      const stickerNotes = Array.isArray(m?.stickerNotes)
        ? m.stickerNotes.map((s) => safeRedact(s, 100)).filter(Boolean).slice(0, 4)
        : [];
      const age = m?.ago ? safeRedact(m.ago, 32) : '';
      const lineBody = rawBody.slice(0, 260);
      const stickerLine = stickerNotes.length ? ` [已学表情:${stickerNotes.join('；').slice(0, 100)}]` : '';
      const line = `${age ? `[${age}] ` : ''}${alias}: ${lineBody}${stickerLine}`.trim();
      return {
        line,
        traceItem: {
          seq: m?.seq ?? null,
          messageId: m?.messageId == null ? null : String(m.messageId),
          time: Number(m?.time || 0),
          at: safeRedact(m?.at || '', 32),
          ago: age,
          senderAlias: alias,
          senderId: m?.isSelf ? 'self' : (m?.userId != null ? String(m.userId) : (m?.sender != null ? String(m.sender) : '')),
          isSelf: Boolean(m?.isSelf),
          isOwner: Boolean(m?.isOwner),
          replyTo: m?.replyTo
            ? {
                ...(m.replyTo.messageId != null ? { messageId: String(m.replyTo.messageId) } : {}),
                ...(m.replyTo.sender ? { sender: String(m.replyTo.sender) } : {}),
                ...(m.replyTo.text ? { text: safeRedact(m.replyTo.text, 120) } : {}),
              }
            : null,
          text: safeRedact(rawBody, 400),
          media: Array.isArray(m?.media)
            ? m.media.map((md) => ({
                kind: String(md?.kind || ''),
                ...(md?.id ? { id: String(md.id) } : {}),
                ...(md?.desc ? { desc: safeRedact(md.desc, 80) } : {}),
              })).slice(0, 8)
            : [],
          stickerNotes,
        },
      };
    });
  }

  /**
   * Module A: Evaluate cold/hot passive group chat messages before queueing qq-attention.
   */
  async function evaluateGroupWake({
    scopeKey,
    mode = 'cold',
    unreadCount = 0,
    triggerMessageId = null,
    messages = [],
    images = [],
    lastAiReplyAgo = '',
    signal,
  } = {}) {
    const cfg = cfgNow();
    const modCfg = cfg.modules.groupWake;
    if (!cfg.enabled || !modCfg.enabled) {
      return { ok: false, skipped: true, shouldSuppress: false, shouldDefer: false };
    }

    const ordered = [...(Array.isArray(messages) ? messages : [])]
      .sort((a, b) => (a?.time || 0) - (b?.time || 0))
      .slice(-modCfg.contextMessages);

    // Idle lone sticker/image fast-path: zero model cost when role has not spoken recently and only 1 lone sticker arrived.
    if (mode !== 'hot' && modCfg.ignoreIdleLoneSticker !== false && unreadCount <= 1) {
      const latestNonSelf = [...ordered].reverse().find((m) => m && !m.isSelf);
      const hasMedia = Array.isArray(latestNonSelf?.media) && latestNonSelf.media.some((m) => ['sticker', 'image', 'face'].includes(m?.kind));
      const hasCardsOrForward = (Array.isArray(latestNonSelf?.cards) && latestNonSelf.cards.length > 0)
        || (Array.isArray(latestNonSelf?.forwardIds) && latestNonSelf.forwardIds.length > 0);
      const plainBody = stripMessagePlaceholders(latestNonSelf?.text || latestNonSelf?.plain || '');
      if (latestNonSelf && hasMedia && !hasCardsOrForward && !plainBody) {
        metrics.groupWake.evaluated += 1;
        metrics.groupWake.coldFastPathIgnored += 1;
        if (!modCfg.dryRun) metrics.groupWake.suppressed += 1;
        else metrics.groupWake.woke += 1;
        const evalId = crypto.randomUUID();
        pushRecentEvent({
          module: 'groupWake',
          mode,
          result: 'ignore',
          confidence: 1.0,
          usedModel: 'idle-lone-sticker-fastpath',
          usedFallback: false,
          dryRun: modCfg.dryRun,
          outcome: modCfg.dryRun ? 'shadow_ignore' : 'suppressed',
        });
        const dryRunTrace = modCfg.dryRun
          ? {
              version: 1,
              evaluationId: evalId,
              createdAt: now(),
              groupKey: String(scopeKey || ''),
              mode: mode === 'hot' ? 'hot' : 'cold',
              dryRun: true,
              context: {
                unreadCount,
                triggerMessageId: triggerMessageId == null ? null : String(triggerMessageId),
                lastAiReplyAgo: safeRedact(lastAiReplyAgo, 48),
                roleName: '',
                roleProfileHash: '',
                roleProfileSource: '',
                roleProfileText: '',
                promptHeader: '',
                promptChatBlock: '',
                messages: buildTraceContextMessages(ordered).map((item) => item.traceItem),
                images: [],
              },
              decision: {
                ok: true,
                skippedModel: true,
                failOpen: false,
                fastPath: 'idle_lone_sticker',
                usedModel: 'idle-lone-sticker-fastpath',
                usedFallback: false,
                action: 'ignore',
                confidence: 1.0,
                wouldSuppress: true,
                wouldDefer: false,
                ignoreThreshold: modCfg.ignoreConfidence,
              },
            }
          : null;
        return {
          ok: true,
          evaluated: true,
          evaluationId: evalId,
          scopeKey,
          mode,
          dryRun: modCfg.dryRun,
          skippedModel: true,
          action: 'ignore',
          confidence: 1.0,
          wouldSuppress: true,
          shouldSuppress: !modCfg.dryRun,
          shouldDefer: false,
          usedModel: 'idle-lone-sticker-fastpath',
          usedFallback: false,
          ...(dryRunTrace ? { dryRunTrace } : {}),
        };
      }
    }

    // Build anonymized compact dialogue lines bounded strictly <= 2500 chars.
    const preparedMessages = buildTraceContextMessages(ordered);
    const lines = preparedMessages.map((item) => item.line).filter(Boolean);

    let chatBlock = lines.join('\n');
    while (chatBlock.length > 2500 && lines.length > 1) {
      lines.shift();
      chatBlock = lines.join('\n');
    }
    if (chatBlock.length > 2500) chatBlock = chatBlock.slice(-2500);

    const roleProfile = await getRoleProfile({ signal });
    const roleSection = roleProfile.profileText
      ? `【当前角色唤醒画像（${roleProfile.roleName}）】\n${roleProfile.profileText}`
      : (roleProfile.roleName ? `【当前角色名】${roleProfile.roleName}` : '');
    const header = `[未读${unreadCount}条｜${lastAiReplyAgo ? `角色上次发言于${lastAiReplyAgo}前` : '角色近期未发言'}]`;
    const promptText = [roleSection, header, chatBlock].filter(Boolean).join('\n\n');

    const imgCap = modCfg.maxImages;
    const validImages = modCfg.includeImages !== false && imgCap > 0
      ? (Array.isArray(images) ? images : []).filter((img) => img?.base64 && img?.mimeType).slice(0, imgCap)
      : [];

    const state = validImages.length > 0
      ? [
          { type: 'text', text: promptText },
          ...validImages.map((img) => ({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
          })),
        ]
      : promptText;

    const buildDryRunBaseContext = () => ({
      unreadCount,
      triggerMessageId: triggerMessageId == null ? null : String(triggerMessageId),
      lastAiReplyAgo: safeRedact(lastAiReplyAgo, 48),
      roleName: safeRedact(roleProfile.roleName || '', 80),
      roleProfileHash: roleProfile.contentHash ? String(roleProfile.contentHash).slice(0, 12) : '',
      roleProfileSource: String(roleProfile.source || ''),
      roleProfileText: safeRedact(roleProfile.profileText || '', 900),
      promptHeader: safeRedact(header, 160),
      promptChatBlock: safeRedact(chatBlock, 2500),
      messages: preparedMessages.map((item) => item.traceItem),
      images: validImages.map((img, index) => ({
        index,
        mimeType: String(img.mimeType || ''),
        bytes: Number(img.bytes) || Math.floor((String(img.base64 || '').length * 3) / 4),
        ...(img.sourceMessageId != null ? { sourceMessageId: String(img.sourceMessageId) } : {}),
        ...(img.note ? { note: safeRedact(img.note, 80) } : {}),
      })),
    });

    const questions = {
      addressed_or_relevant: {
        type: 'noul',
        instructions: '结合角色画像中的身份边界、高兴趣信号与禁区，判断这段群聊（含所附表情/图片）是否隐性涉及角色或值得角色关注？',
      },
      action: {
        type: 'choice',
        instructions: '结合角色画像规则，判断现在是否应该唤醒主模型看一眼群消息',
        criteria: {
          ignore: '纯水群、日常寒暄、聊无关普通事物、命中【低兴趣/应忽略】题材或禁区、群友自顾自对话，或明确 @/点名其他群友/其他机器人的提问与对话（不替他人抢答）',
          defer: '群友话还没说完或正在找图，适合稍等几秒再看',
          wake: '有人在接角色刚才的话（含用表情接梗）、触发【高兴趣/应唤醒】或【身份与指代】试探/求助，值得唤醒看一眼',
        },
      },
      interest: {
        type: 'score',
        instructions: '综合画像兴趣与回避禁区，评估这段群聊对角色的参与价值',
        criteria: ['无关或应忽略', '一般', '明显值得参与'],
      },
    };

    const res = await decideWithFallback({
      moduleName: 'groupWake',
      scopeKey: String(scopeKey || 'group:unknown'),
      primaryModel: modCfg.model,
      fallbackModel: modCfg.fallbackModel,
      state,
      questions,
      signal,
    });

    if (!res.ok) {
      const evalId = crypto.randomUUID();
      pushRecentEvent({
        module: 'groupWake',
        mode,
        result: 'fail-open',
        confidence: 0,
        usedModel: modCfg.model,
        usedFallback: false,
        dryRun: modCfg.dryRun,
        outcome: res.reason || 'fail-open',
      });
      const dryRunTrace = modCfg.dryRun
        ? {
            version: 1,
            evaluationId: evalId,
            createdAt: now(),
            groupKey: String(scopeKey || ''),
            mode: mode === 'hot' ? 'hot' : 'cold',
            dryRun: true,
            context: buildDryRunBaseContext(),
            decision: {
              ok: false,
              skippedModel: false,
              failOpen: true,
              reason: String(res.reason || 'fail-open'),
              usedModel: modCfg.model,
              fallbackModel: modCfg.fallbackModel || '',
              action: null,
              confidence: 0,
              wouldSuppress: false,
              wouldDefer: false,
              ignoreThreshold: modCfg.ignoreConfidence,
            },
          }
        : null;
      return {
        ok: false,
        failOpen: true,
        evaluated: false,
        evaluationId: evalId,
        scopeKey,
        mode,
        dryRun: modCfg.dryRun,
        reason: res.reason,
        shouldSuppress: false,
        shouldDefer: false,
        ...(dryRunTrace ? { dryRunTrace } : {}),
      };
    }

    const evalId = crypto.randomUUID();
    const actionAns = res.answers.action;
    const relAns = res.answers.addressed_or_relevant;
    const intAns = res.answers.interest;
    const action = actionAns.choice;
    const confidence = actionAns.confidence;
    const wouldSuppress = action === 'ignore' && confidence >= modCfg.ignoreConfidence;
    const wouldDefer = action === 'defer';
    const shouldSuppress = !modCfg.dryRun && wouldSuppress;
    const shouldDefer = !modCfg.dryRun && wouldDefer;

    metrics.groupWake.evaluated += 1;
    if (shouldSuppress) metrics.groupWake.suppressed += 1;
    else if (shouldDefer) metrics.groupWake.deferred += 1;
    else metrics.groupWake.woke += 1;

    pushRecentEvent({
      module: 'groupWake',
      mode,
      result: action,
      confidence,
      usedModel: res.usedModel,
      usedFallback: res.usedFallback,
      dryRun: modCfg.dryRun,
      outcome: shouldSuppress ? 'suppressed' : (shouldDefer ? 'deferred' : (modCfg.dryRun && wouldSuppress ? 'shadow_ignore' : 'wake')),
    });

    const dryRunTrace = modCfg.dryRun
      ? {
          version: 1,
          evaluationId: evalId,
          createdAt: now(),
          groupKey: String(scopeKey || ''),
          mode: mode === 'hot' ? 'hot' : 'cold',
          dryRun: true,
          context: buildDryRunBaseContext(),
          decision: {
            ok: true,
            skippedModel: false,
            failOpen: false,
            usedModel: res.usedModel,
            usedFallback: Boolean(res.usedFallback),
            fallbackReason: res.fallbackReason || null,
            strippedImages: Boolean(res.strippedImages),
            latencyMs: Number(res.latencyMs || 0),
            action,
            confidence,
            relevance: relAns.probability,
            interestScore: intAns.score,
            wouldSuppress,
            wouldDefer,
            ignoreThreshold: modCfg.ignoreConfidence,
            answers: {
              action: {
                choice: actionAns.choice,
                confidence: actionAns.confidence,
                ...(actionAns.probabilities ? { probabilities: actionAns.probabilities } : {}),
              },
              addressed_or_relevant: {
                choice: relAns.choice,
                probability: relAns.probability,
                confidence: relAns.confidence,
              },
              interest: {
                score: intAns.score,
                ...(intAns.confidence != null ? { confidence: intAns.confidence } : {}),
                ...(intAns.probabilities ? { probabilities: intAns.probabilities } : {}),
              },
            },
            usage: res.usage
              ? {
                  cost: Number(res.usage.cost || 0),
                  allowanceUsd: Number(res.usage.allowanceUsd || 0),
                  remainingUsd: Number(res.usage.remainingUsd || 0),
                }
              : null,
          },
        }
      : null;

    return {
      ok: true,
      evaluated: true,
      evaluationId: evalId,
      scopeKey,
      mode,
      dryRun: modCfg.dryRun,
      action,
      confidence,
      relevance: relAns.probability,
      interestScore: intAns.score,
      wouldSuppress,
      wouldDefer,
      shouldSuppress,
      shouldDefer,
      usedModel: res.usedModel,
      usedFallback: res.usedFallback,
      strippedImages: res.strippedImages,
      allowanceUsd: res.usage?.allowanceUsd || 0,
      ...(dryRunTrace ? { dryRunTrace } : {}),
    };
  }

  /** Register a groupWake evaluation for reply vs silent shadow correlation. */
  function recordGroupWakeDelivered(groupKey, evalResult) {
    if (!groupKey || (!evalResult?.evaluated && !evalResult?.dryRunTrace)) return;
    pruneExpiredPendingObservations();
    const list = pendingWakeObservations.get(groupKey) || [];
    list.push({
      id: evalResult.evaluationId,
      groupKey,
      mode: evalResult.mode === 'hot' ? 'hot' : 'cold',
      evaluated: Boolean(evalResult.evaluated),
      action: ['ignore', 'defer', 'wake'].includes(evalResult.action) ? evalResult.action : 'wake',
      confidence: Number(evalResult.confidence || 0),
      wouldSuppress: Boolean(evalResult.wouldSuppress),
      at: now(),
      countedOutcome: '',
      didReadGroup: false,
      readSources: [],
      replied: false,
      firstReplyAt: 0,
      lastReplyAt: 0,
      replyCount: 0,
      stickerCount: 0,
      replyTexts: [],
      replyStickers: [],
      dryRunTrace: evalResult.dryRunTrace || null,
    });
    pendingWakeObservations.set(groupKey, list);
  }

  function recordGroupWakeSuppressedOutcome(evalResult) {
    if (!evalResult?.evaluated) return;
    const modeBucket = metrics.groupWake.matrix[evalResult.mode === 'hot' ? 'hot' : 'cold'];
    if (modeBucket?.[evalResult.action]) {
      modeBucket[evalResult.action].silent += 1;
    }
    if (evalResult.wouldSuppress) metrics.groupWake.wouldSuppressSilent += 1;
    scheduleMetricsSave();
  }

  /** Record when the main model actually read unread or history for a pending group observation. */
  function recordGroupRead(groupKey, meta = {}) {
    if (!groupKey) return;
    const list = pendingWakeObservations.get(groupKey);
    if (!list?.length) return;
    const t = now();
    const entry = {
      source: safeRedact(meta?.source || 'read', 48),
      count: clampInt(meta?.count, 0, 0, 10000),
      at: t,
    };
    for (const obs of list) {
      obs.didReadGroup = true;
      if (obs.readSources.length < 6) obs.readSources.push(entry);
    }
  }

  /** Correlate when main agent actually sends message(s) or sticker into groupKey (accumulates within turn). */
  function recordGroupReply(groupKey, meta = {}) {
    if (!groupKey) return;
    const list = pendingWakeObservations.get(groupKey);
    if (!list?.length) return;
    const t = now();
    const kind = meta?.kind === 'sticker' ? 'sticker' : 'text';
    const rawTexts = Array.isArray(meta?.texts) ? meta.texts : (meta?.text != null ? [meta.text] : []);
    const cleanTexts = rawTexts.map((txt) => safeRedact(txt, 240)).filter(Boolean);
    const cleanSticker = kind === 'sticker' ? safeRedact(meta?.label || '表情包', 80) : '';
    let metricsChanged = false;
    for (const obs of list) {
      if (!obs.replied) {
        obs.replied = true;
        obs.firstReplyAt = t;
      }
      obs.lastReplyAt = t;
      if (kind === 'sticker') {
        obs.stickerCount += 1;
        obs.replyCount += 1;
        if (cleanSticker && obs.replyStickers.length < 6) obs.replyStickers.push(cleanSticker);
      } else {
        obs.replyCount += Math.max(1, rawTexts.length);
        for (const msg of cleanTexts) {
          if (obs.replyTexts.length < 6) obs.replyTexts.push(msg);
        }
      }
      if (obs.evaluated && !obs.countedOutcome) {
        obs.countedOutcome = 'replied';
        const bucket = metrics.groupWake.matrix[obs.mode]?.[obs.action];
        if (bucket) bucket.replied += 1;
        if (obs.wouldSuppress) metrics.groupWake.wouldSuppressReplied += 1;
        metricsChanged = true;
      }
    }
    if (metricsChanged) scheduleMetricsSave();
  }

  /** Finalize all pending wake observations at turn end and persist dry-run JSONL traces. */
  function finishGroupWakeTurn({ turnReason = 'completed' } = {}) {
    if (!pendingWakeObservations.size) return;
    for (const [, list] of pendingWakeObservations) {
      for (const obs of list) {
        finalizeObservation(obs, turnReason);
      }
    }
    pendingWakeObservations.clear();
  }

  /** Module B: Pre-screen memory curator pair before spawning heavy DSH session. */
  async function evaluateCuratorGroup({ group, signal } = {}) {
    const cfg = cfgNow();
    const modCfg = cfg.modules.memoryCurator;
    if (!cfg.enabled || !modCfg.enabled) {
      return { ok: false, skipped: true, shouldSkipKeep: false };
    }
    const key = String(group?.key || '');
    if (modCfg.skipAssistantOrigin !== false && key.startsWith('assistant/')) {
      metrics.memoryCurator.skippedAssistant += 1;
      scheduleMetricsSave();
      return { ok: true, evaluated: false, skipped: true, reason: 'assistant_origin', shouldSkipKeep: false };
    }

    const res = await decideWithFallback({
      moduleName: 'memoryCurator',
      scopeKey: key || 'qq/unknown',
      primaryModel: modCfg.model,
      fallbackModel: modCfg.fallbackModel,
      state: formatCuratorStatePayload(group),
      questions: {
        relation: {
          type: 'choice',
          instructions: '严格判断这两条同来源旧记忆的关系。默认倾向 keep：仅仅时间先后、同一群/同一话题、不同人的发言、或两次各自独立的闲聊/吐槽，一律选 keep；只有确认必须整合才选 merge 或 timeline。',
          criteria: {
            keep: '两次独立事件、不同群友发言、仅主题/关键词/风格相似、或仅存在普通时间先后而无连续状态演进，一律保持原样不整合',
            merge: '同一主体、同一件事、同一事实的明确重复记录，合并去重不会丢失不同事件',
            timeline: '同一具体事件或同一持续任务在明确前后时间节点上的直接承接与状态变化（非普通同话题不同天聊天）',
          },
        },
      },
      signal,
    });

    if (!res.ok) {
      pushRecentEvent({
        module: 'memoryCurator',
        mode: 'qq',
        result: 'fail-open',
        confidence: 0,
        usedModel: modCfg.model,
        usedFallback: false,
        dryRun: modCfg.dryRun,
        outcome: res.reason || 'fail-open',
      });
      return { ok: false, failOpen: true, reason: res.reason, shouldSkipKeep: false };
    }

    const relation = res.answers.relation.choice;
    const confidence = res.answers.relation.confidence;
    const wouldSkipKeep = relation === 'keep' && confidence >= modCfg.keepConfidence;
    const shouldSkipKeep = !modCfg.dryRun && wouldSkipKeep;

    metrics.memoryCurator.evaluated += 1;
    pushRecentEvent({
      module: 'memoryCurator',
      mode: 'qq',
      result: relation,
      confidence,
      usedModel: res.usedModel,
      usedFallback: res.usedFallback,
      dryRun: modCfg.dryRun,
      outcome: shouldSkipKeep ? 'pruned_keep' : (modCfg.dryRun && wouldSkipKeep ? 'shadow_prune' : 'passthrough'),
    });

    return {
      ok: true,
      evaluated: true,
      dryRun: modCfg.dryRun,
      relation,
      confidence,
      wouldSkipKeep,
      shouldSkipKeep,
      usedModel: res.usedModel,
      usedFallback: res.usedFallback,
      allowanceUsd: res.usage?.allowanceUsd || 0,
    };
  }

  /** Record ground-truth curator action for threshold calibration. */
  function recordCuratorOutcome(evalResult, actualAction) {
    if (!evalResult?.evaluated || !actualAction) return;
    const isActualKeep = actualAction === 'keep';
    if (isActualKeep) metrics.memoryCurator.totalKeep += 1;
    else metrics.memoryCurator.totalNonKeep += 1;

    if (evalResult.relation === actualAction || (evalResult.relation === 'keep' && isActualKeep)) {
      metrics.memoryCurator.exactMatches += 1;
    }

    for (const t of CURATOR_CALIBRATION_BUCKETS) {
      const k = t.toFixed(2);
      const bucket = metrics.memoryCurator.buckets[k] || { keepPruned: 0, nonKeepPruned: 0 };
      if (evalResult.relation === 'keep' && evalResult.confidence >= t) {
        if (isActualKeep) bucket.keepPruned += 1;
        else bucket.nonKeepPruned += 1;
      }
      metrics.memoryCurator.buckets[k] = bucket;
    }
    scheduleMetricsSave();
  }

  /** Module C: Pre-filter candidate image before sending into chat-learning vision turn. */
  async function evaluateStickerImage({ scopeKey = 'global', assetId = '', mimeType, buffer, signal } = {}) {
    const cfg = cfgNow();
    const modCfg = cfg.modules.stickerFilter;
    if (!cfg.enabled || !modCfg.enabled) {
      return { ok: false, skipped: true, shouldReject: false };
    }
    if (!Buffer.isBuffer(buffer) || !buffer.length || !mimeType) {
      return { ok: false, skipped: true, shouldReject: false };
    }
    const primarySupports = modelSupportsImages(modCfg.model);
    const fallbackSupports = modelSupportsImages(modCfg.fallbackModel);
    if (!primarySupports && !fallbackSupports) {
      return { ok: false, skipped: true, reason: 'no_multimodal_model', shouldReject: false };
    }
    const targetPrimary = primarySupports ? modCfg.model : modCfg.fallbackModel;
    const targetFallback = primarySupports && fallbackSupports ? modCfg.fallbackModel : '';

    const dataUrl = `data:${mimeType};base64,${buffer.toString('base64')}`;
    const res = await decideWithFallback({
      moduleName: 'stickerFilter',
      scopeKey: String(scopeKey || 'global'),
      primaryModel: targetPrimary,
      fallbackModel: targetFallback,
      state: [
        { type: 'text', text: '判断这张 QQ 聊天附图（若是多格拼图则表示动态 GIF 抽帧）是否为可收藏复用的表情包/梗图：' },
        { type: 'image_url', image_url: { url: dataUrl } },
      ],
      questions: {
        is_reusable_sticker: {
          type: 'noul',
          instructions: '这张图片是否是适合收藏作为日常聊天的表情包或梗图（而非软件截图、聊天记录截图、普通生活照片或二维码）？',
        },
        category: {
          type: 'choice',
          instructions: '对这张图片进行分类',
          criteria: {
            meme_sticker: '表情包、二次元萌图/搞笑图、熊猫头、动图梗图或文字表情图',
            screenshot_or_doc: '软件界面、报错日志、聊天截图、网页截图、二维码或纯文档照片',
            photo_or_other: '普通实拍风景、美食、自拍等非表情包生活照片',
          },
        },
      },
      signal,
    });

    if (!res.ok) {
      pushRecentEvent({
        module: 'stickerFilter',
        mode: 'image',
        result: 'fail-open',
        confidence: 0,
        usedModel: targetPrimary,
        usedFallback: false,
        dryRun: modCfg.dryRun,
        outcome: res.reason || 'fail-open',
      });
      return { ok: false, failOpen: true, reason: res.reason, shouldReject: false };
    }

    const stickerProb = res.answers.is_reusable_sticker.probability;
    const category = res.answers.category.choice;
    const confidence = res.answers.category.confidence;
    const wouldReject = category !== 'meme_sticker'
      && confidence >= modCfg.rejectConfidence
      && stickerProb <= modCfg.maxStickerProb;
    const shouldReject = !modCfg.dryRun && wouldReject;

    metrics.stickerFilter.evaluated += 1;
    if (wouldReject) metrics.stickerFilter.wouldReject += 1;
    if (shouldReject) metrics.stickerFilter.rejected += 1;

    pushRecentEvent({
      module: 'stickerFilter',
      mode: assetId ? `id:${String(assetId).slice(0, 8)}` : 'image',
      result: category,
      confidence,
      usedModel: res.usedModel,
      usedFallback: res.usedFallback,
      dryRun: modCfg.dryRun,
      outcome: shouldReject ? 'rejected' : (modCfg.dryRun && wouldReject ? 'shadow_reject' : 'kept'),
    });

    return {
      ok: true,
      evaluated: true,
      dryRun: modCfg.dryRun,
      category,
      confidence,
      stickerProb,
      wouldReject,
      shouldReject,
      usedModel: res.usedModel,
      usedFallback: res.usedFallback,
      allowanceUsd: res.usage?.allowanceUsd || 0,
    };
  }

  /** Record whether chat-learning later kept this asset as an actual sticker. */
  function recordStickerFilterOutcome(evalResult, learnedAsSticker) {
    if (!evalResult?.evaluated) return;
    if (evalResult.wouldReject) {
      if (learnedAsSticker) metrics.stickerFilter.rejectMissedRealSticker += 1;
      else metrics.stickerFilter.rejectMatchedNotSticker += 1;
    } else {
      if (learnedAsSticker) metrics.stickerFilter.passWasSticker += 1;
      else metrics.stickerFilter.passNotSticker += 1;
    }
    scheduleMetricsSave();
  }

  async function testConnection(options = {}) {
    const cfg = cfgNow();
    const requestedProvider = typeof options.provider === 'string' && options.provider.trim()
      ? options.provider.trim()
      : cfg.provider;
    const reg = requestedProvider !== 'custom' && typeof llmProviders?.resolveProvider === 'function'
      ? llmProviders.resolveProvider(requestedProvider)
      : null;
    const provider = reg
      ? (reg.isOpenCode ? reg.preset : 'custom')
      : (DECISION_PROVIDERS[requestedProvider] ? requestedProvider : (DECISION_PROVIDERS[cfg.provider] ? cfg.provider : 'custom'));
    const endpoint = typeof options.endpoint === 'string' && options.endpoint.trim()
      ? cleanTextField(options.endpoint, 2048, '')
      : (reg ? (reg.isOpenCode ? '' : reg.systemOneUrl) : cfg.endpoint);
    const apiKeyEnv = typeof options.apiKeyEnv === 'string'
      ? (cleanTextField(options.apiKeyEnv, 128, '') || 'OPENCODE_API_KEY')
      : (reg?.apiKeyEnv || cfg.apiKeyEnv);
    const draftVal = typeof options.draftKey === 'string'
      ? cleanTextField(options.draftKey, 4096, '')
      : '';
    const cred = draftVal
      ? { key: draftVal, source: 'draft', matchedEnv: '' }
      : (options.clearApiKey === true
          ? resolveDecisionApiKey({ ...cfg, provider, endpoint, apiKey: '', apiKeyEnv }, { secretText: '', defaultEnv: 'OPENCODE_API_KEY' })
          : (reg && !secrets.mainText && reg.key
              ? { key: reg.key, source: reg.keySource || 'provider-registry', matchedEnv: reg.matchedEnv || '' }
              : resolveDecisionApiKey({ ...cfg, provider, endpoint, apiKeyEnv }, { secretText: secrets.mainText, defaultEnv: 'OPENCODE_API_KEY' })));
    const { key, source, matchedEnv } = cred;
    if (!key && provider !== 'custom') {
      return { ok: false, error: `未找到可用的 ${apiKeyEnv}（及 OPENCODE_GO_API_KEY）凭据；请在上方填写 API Key、设置环境变量，或在 DSH 凭据中配置` };
    }
    const model = cleanTextField(options.model, 160, cfg.modules.groupWake.model) || cfg.modules.groupWake.model;
    const sysRes = await callSystemOne({
      provider,
      endpoint,
      key,
      model,
      state: '群友甲: 哈哈哈今天天气真好\n群友乙: 是啊中午吃面',
      questions: {
        action: {
          type: 'choice',
          instructions: '判断是否为纯日常水群',
          criteria: {
            ignore: '纯日常无关水群',
            wake: '值得唤醒参与',
          },
        },
      },
      timeoutMs: cfg.timeoutMs,
      signal: options.signal,
      transport,
    });
    if (!sysRes.ok) {
      return { ok: false, keySource: source, matchedEnv: matchedEnv || '', model, error: sysRes.message, status: sysRes.status, latencyMs: sysRes.latencyMs };
    }
    accumulateUsage(sysRes.usage);
    const usageStatus = provider === 'opencode-go'
      ? await refreshUsageGuardIfNeeded({ ...cfg, provider }, key, true, options.signal)
      : null;
    scheduleMetricsSave();
    return {
      ok: true,
      keySource: source,
      matchedEnv: matchedEnv || '',
      model,
      latencyMs: sysRes.latencyMs,
      action: sysRes.answers.action.choice,
      confidence: sysRes.answers.action.confidence,
      allowanceUsd: sysRes.usage?.allowanceUsd || 0,
      usageGuard: usageStatus,
    };
  }

  function applySecretsUpdate(mainAction, roleAction) {
    const cur = loadSecrets();
    if (mainAction.action === 'clear') cur.mainText = '';
    else if (mainAction.action === 'set') cur.mainText = mainAction.val;
    if (roleAction.action === 'clear') cur.roleText = '';
    else if (roleAction.action === 'set') cur.roleText = roleAction.val;
    secrets = cur;
    if (secretsPath) {
      writeSecretJson(secretsPath, { main: cur.mainText, role: cur.roleText });
    }
  }

  function getStatus() {
    const cfg = cfgNow();
    const mainTarget = resolveMainTarget(cfg);
    const mainCred = { key: mainTarget.key, source: mainTarget.source, matchedEnv: mainTarget.matchedEnv };
    const active = typeof readActiveRole === 'function' ? readActiveRole() : null;
    const roleName = String(active?.name ?? '').trim();
    const activeHash = active?.content ? sha256Hex(active.content) : '';
    const roleSourceCfg = resolveRoleSourceConfig(cfg);
    const roleCred = resolveDecisionApiKey(cfg.roleProfile, {
      secretText: secrets.roleText,
      defaultEnv: cfg.roleProfile.apiKeyEnv || cfg.apiKeyEnv,
    });
    const registryStatus = typeof llmProviders?.getStatus === 'function' ? llmProviders.getStatus() : null;
    const t = now();
    const activeBreakers = [];
    for (const entry of breakers.values()) {
      if (entry.openUntil > t || entry.failures > 0) {
        activeBreakers.push({
          key: entry.key,
          kind: entry.kind,
          model: entry.model,
          scopeKey: entry.scopeKey,
          failures: entry.failures,
          open: entry.openUntil > t,
          remainingMs: entry.openUntil > t ? entry.openUntil - t : 0,
          lastError: entry.lastError,
        });
      }
    }

    const sanitizedConfig = {
      ...cfg,
      apiKey: undefined,
      roleProfile: {
        ...cfg.roleProfile,
        apiKey: undefined,
      },
    };

    return {
      config: sanitizedConfig,
      credentials: {
        apiKeyConfigured: Boolean(mainCred.key),
        apiKeySource: mainCred.source,
        apiKeyEnvMatched: mainCred.matchedEnv || '',
        roleApiKeyConfigured: Boolean(roleCred.key || roleSourceCfg.key),
        roleApiKeySource: roleSourceCfg.keySource || (cfg.roleProfile.apiKey || secrets.roleText || cfg.roleProfile.apiKeyEnv ? roleCred.source : mainCred.source),
        roleApiKeyEnvMatched: (cfg.roleProfile.apiKey || secrets.roleText || cfg.roleProfile.apiKeyEnv ? roleCred.matchedEnv : mainCred.matchedEnv) || '',
        roleMemoryLlmReady: Boolean(typeof readMemoryLlmProvider === 'function' && readMemoryLlmProvider()?.configured),
      },
      roleProfile: {
        activeRole: roleName || null,
        activeHash: activeHash ? activeHash.slice(0, 12) : '',
        cached: Boolean(roleProfileCache && roleProfileCache.roleName === roleName && roleProfileCache.contentHash === activeHash),
        profileText: roleProfileCache && roleProfileCache.roleName === roleName ? roleProfileCache.profileText : '',
        profileChars: roleProfileCache && roleProfileCache.roleName === roleName ? Array.from(roleProfileCache.profileText || '').length : 0,
        distilledAt: roleProfileCache && roleProfileCache.roleName === roleName ? roleProfileCache.distilledAt : 0,
        source: roleProfileCache && roleProfileCache.roleName === roleName ? roleProfileCache.source : '',
      },
      usageGuard: {
        supported: Boolean(mainTarget.supportsUsageGuard),
        lastStatus: usageGuardCache.status,
        fetchedAt: usageGuardCache.fetchedAt,
      },
      runtime: {
        quotaPaused: quotaPausedUntil > t,
        quotaRemainingMs: quotaPausedUntil > t ? quotaPausedUntil - t : 0,
        quotaPauseReason: quotaPausedUntil > t ? lastQuotaPauseReason : '',
        breakers: activeBreakers,
      },
      metrics: JSON.parse(JSON.stringify(metrics)),
      dryRunTraces: {
        enabled: Boolean(cfg.enabled && cfg.modules.groupWake.enabled && cfg.modules.groupWake.dryRun),
        count: traceLineCount,
        maxLines: MAX_DRYRUN_TRACE_LINES,
        pendingCount: (() => {
          let total = 0;
          for (const list of pendingWakeObservations.values()) total += list.length;
          return total;
        })(),
        file: tracesPath ? 'state/decision-group-wake-dryrun.jsonl' : '',
      },
      catalog: {
        providers: Object.values(DECISION_PROVIDERS),
        models: DECISION_MODEL_CATALOG,
        registryProviders: registryStatus?.providers ?? [],
        registryDecisionModels: registryStatus?.decisionModels ?? [],
        registryLlmModels: registryStatus?.llmModels ?? [],
      },
    };
  }

  function resetBreakers() {
    breakers.clear();
    quotaPausedUntil = 0;
    lastQuotaPauseReason = '';
  }

  function resetMetrics() {
    metrics = emptyMetricsState();
    pendingWakeObservations.clear();
    metricsDirty = true;
    flushMetricsSync();
  }

  return {
    getRoleProfile,
    evaluateGroupWake,
    recordGroupWakeDelivered,
    recordGroupWakeSuppressedOutcome,
    recordGroupRead,
    recordGroupReply,
    finishGroupWakeTurn,
    readDryRunTraces,
    clearDryRunTraces,
    evaluateCuratorGroup,
    recordCuratorOutcome,
    evaluateStickerImage,
    recordStickerFilterOutcome,
    testConnection,
    applySecretsUpdate,
    getStatus,
    resetBreakers,
    resetMetrics,
    flushMetricsSync,
  };
}
