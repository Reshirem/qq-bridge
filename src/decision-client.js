// Bridge-side HTTP client for OpenCode Go / Console System One decisions,
// quota polling, and tool-free OpenAI-compatible role wake profile distillation.
// Enforces URL syntax/scheme validation (HTTP/HTTPS without embedded credentials, queries, or fragments),
// TLS certificate validation for HTTPS, no redirects, bounded responses, timeouts, and honest headers
// while remaining compatible with TUN Fake-IP (RFC2544) and console-configured local/LAN gateways.
import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';
import { readDshCredential } from './web-search.js';

export const DEFAULT_USER_AGENT = 'qq-bridge/1.0';
export const DEFAULT_OPENCODE_SESSION = 'qq-bridge-role-profile';
export const DEFAULT_DECISION_TIMEOUT_MS = 5000;
export const DEFAULT_ROLE_PROFILE_TIMEOUT_MS = 15000;
export const MAX_DECISION_RESPONSE_BYTES = 512 * 1024;
export const ROLE_PROFILE_TEMPLATE_VERSION = 2;

export const DECISION_PROVIDERS = Object.freeze({
  'opencode-go': Object.freeze({
    id: 'opencode-go',
    label: 'OpenCode Go（默认）',
    systemOneUrl: 'https://opencode.ai/inference/go/systemone/v1/systemone',
    chatCompletionsUrl: 'https://opencode.ai/inference/go/openai/v1/chat/completions',
    usageUrl: 'https://opencode.ai/inference/go/v1/usage',
    supportsUsageGuard: true,
    isOpenCode: true,
  }),
  'opencode-console': Object.freeze({
    id: 'opencode-console',
    label: 'OpenCode Console（按量）',
    systemOneUrl: 'https://opencode.ai/inference/systemone/v1/systemone',
    chatCompletionsUrl: 'https://opencode.ai/inference/openai/v1/chat/completions',
    usageUrl: '',
    supportsUsageGuard: false,
    isOpenCode: true,
  }),
  custom: Object.freeze({
    id: 'custom',
    label: '自定义 HTTPS 端点',
    systemOneUrl: '',
    chatCompletionsUrl: '',
    usageUrl: '',
    supportsUsageGuard: false,
    isOpenCode: false,
  }),
});

export const DECISION_MODEL_CATALOG = Object.freeze({
  groupWake: Object.freeze([
    {
      id: 'gemini-decision-1',
      label: 'gemini-decision-1（推荐・默认｜@0.78 精准读空气｜$0.10/1M）',
      note: '实测回复召回 5/5 + 沉默抑制 3/5，中文省 token，多模态支持表情/图片',
      recommended: true,
    },
    {
      id: 'jev-1.14',
      label: 'jev-1.14（全召回极速省流｜不支持图片｜$0.042/1M）',
      note: '最低单价与最高吞吐，推荐作风控/429 兜底（切到该模型时自动剥离图片）',
    },
    {
      id: 'gpt-6-luna-decision',
      label: 'gpt-6-luna-decision（备选｜偏高冷需防静默缺字段｜$0.10/1M）',
      note: '实测群聊容易过度忽略且遇亲密词易缺字段，仅作备选对照',
    },
  ]),
  memoryCurator: Object.freeze([
    {
      id: 'jev-1.14',
      label: 'jev-1.14（推荐・默认｜实测 19/20 最省不拦截｜$0.042/1M）',
      note: '旧记忆候选一致率最高（95%）、零误剪且对成人向词条全程 HTTP 200',
      recommended: true,
    },
    {
      id: 'gemini-decision-1',
      label: 'gemini-decision-1（备选｜18/20｜$0.10/1M）',
      note: '可配合 fallbackModel 自动绕开极少数敏感词拦截',
    },
    {
      id: 'gpt-6-luna-decision',
      label: 'gpt-6-luna-decision（备选｜18/20｜$0.10/1M）',
      note: '可作备选对照',
    },
  ]),
  stickerFilter: Object.freeze([
    {
      id: 'gpt-6-luna-decision',
      label: 'gpt-6-luna-decision（推荐・默认｜非表情拒识最果断｜$0.10/1M）',
      note: '实测 8/8 精准区分，配合 512px 缩略图兼具最低 token 与最高拒识把握',
      recommended: true,
    },
    {
      id: 'gemini-decision-1',
      label: 'gemini-decision-1（备选｜高清固定 ~1365 token｜$0.10/1M）',
      note: 'token 随分辨率恒定，适合兼作兜底模型',
    },
  ]),
  roleProfile: Object.freeze([
    {
      id: 'gemini-4-argon',
      label: 'gemini-4-argon（推荐・默认｜7/7 边界全命中）',
      note: '实测可一次性将 5KB+ 角色卡准确提炼为 4 栏洁净唤醒判据且零风控拦截',
      recommended: true,
    },
    { id: 'qwen3.8-flash', label: 'qwen3.8-flash（快速备选）', note: '轻量快速文本提炼备选' },
    { id: 'glm-5.3-flash', label: 'glm-5.3-flash（快速备选）', note: '轻量快速文本提炼备选' },
    { id: 'deepseek-v4.1-flash', label: 'deepseek-v4.1-flash（快速备选）', note: '轻量快速文本提炼备选' },
  ]),
});

export const ROLE_DISTILL_SYSTEM_PROMPT = [
  '你是“群聊唤醒决策器”的后台角色画像提炼器。请从完整角色卡原文中，提炼出**只影响“什么时候该醒来/该忽略”**的纯判据摘要。',
  '格式硬性要求：只输出以下 4 行纯文本（禁止 Markdown 标题/加粗/项目符号，禁止任何前后解释），总字数控制在 350～550 汉字之间，严禁超过 650 字：',
  '【身份与指代】写明角色名称、简称/外号；明确哪些同字面普通词不算在叫自己（例如别人聊宠物狗或普通食物、或简称撞上家人）；明确哪些隐性试探/指代算有关（如被怀疑是AI/机器人、被认错物种、不认其他二创形象）；若同账号家人发言则绝不打断或拆台。',
  '【高兴趣/应唤醒】写明真正感兴趣的话题领域、专属圈子与专属梗词/黑话；用中性、非露骨的语言概括偏好的互动/玩梗信号（例如主动抛出的特定题材调戏或同好话题）；写明朋友明显情绪低落或认真求助时是否愿意接住回应。',
  '【低兴趣/应忽略】写明明确兴致较低、不来电的题材（中性概括，如女性/雌性向审美或擦边等）；坚决不参与的话题禁区（如现实政治与公共政策争议）；纯水群、他人引用第三方互怼时不抢话。',
  '【其他边界】写明影响“是否插话”的补充约束（如拒绝越权、不当免费答题工具人、话题自然结束即收尾等）。',
  '严禁出现任何身体部位/器官解剖词、露骨成人或性癖描写、说话口癖/语气词形容、故事或分气泡排版规范、工具调用指令。',
].join('\n');

/** Return true if a decision model supports multimodal image_url inputs. */
export function modelSupportsImages(modelId) {
  const id = String(modelId ?? '').trim().toLowerCase();
  if (!id) return false;
  return !id.startsWith('jev-');
}

/** Validate URL syntax and scheme (HTTP/HTTPS without credentials, query, or fragment). */
export function validateDecisionEndpointShape(rawUrl, { label = '端点' } = {}) {
  const text = String(rawUrl ?? '').trim();
  if (!text || text.length > 2048 || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new Error(`${label} URL 格式或长度无效`);
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`${label}不是有效的 URL`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`${label}不允许包含凭据、查询参数或片段`);
  }
  if (!['https:', 'http:'].includes(url.protocol)) {
    throw new Error(`${label}仅允许 HTTP 或 HTTPS`);
  }
  return url;
}

/** Validate endpoint shape without private-IP DNS blocking (compatible with TUN Fake-IP & local/LAN gateways). */
export async function validateDecisionEndpoint(rawUrl, opts = {}) {
  const url = validateDecisionEndpointShape(rawUrl, opts);
  return { url };
}

/**
 * Resolve OpenCode / custom decision credential without persisting secrets in errors/logs.
 * Order: secrets store -> config literal -> process env -> DSH .credentials.yaml.
 */
export function resolveDecisionApiKey(config = {}, { secretText = '', defaultEnv = 'OPENCODE_API_KEY', readDsh = readDshCredential } = {}) {
  const fromSecrets = String(secretText ?? '').trim();
  if (fromSecrets) return { key: fromSecrets, source: 'secrets', matchedEnv: '' };
  const fromConfig = String(config?.apiKey ?? '').trim();
  if (fromConfig) return { key: fromConfig, source: 'config', matchedEnv: '' };
  const primaryEnv = String(config?.apiKeyEnv || defaultEnv).trim();
  const opencodeAliases = config?.provider === 'opencode-console'
    ? ['OPENCODE_API_KEY', 'OPENCODE_CONSOLE_API_KEY', 'OPENCODE_GO_API_KEY']
    : ['OPENCODE_API_KEY', 'OPENCODE_GO_API_KEY'];
  const candidates = [];
  if (primaryEnv) candidates.push(primaryEnv);
  if (config?.provider !== 'custom' && (!String(config?.apiKeyEnv ?? '').trim() || opencodeAliases.includes(primaryEnv))) {
    for (const alias of opencodeAliases) {
      if (!candidates.includes(alias)) candidates.push(alias);
    }
  }
  for (const name of candidates) {
    const fromEnv = String(process.env[name] ?? '').trim();
    if (fromEnv) return { key: fromEnv, source: 'env', matchedEnv: name };
    const fromDsh = typeof readDsh === 'function' ? String(readDsh(name) ?? '').trim() : '';
    if (fromDsh) return { key: fromDsh, source: 'dsh-credentials', matchedEnv: name };
  }
  return { key: '', source: 'none', matchedEnv: '' };
}

/** Resolve System One endpoint URL for preset or custom endpoint. */
export function resolveSystemOneUrl(provider, customEndpoint = '') {
  const preset = DECISION_PROVIDERS[provider];
  if (preset && provider !== 'custom') return preset.systemOneUrl;
  const clean = String(customEndpoint ?? '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (/\/systemone$/i.test(clean)) return clean;
  return `${clean}/systemone/v1/systemone`;
}

/** Resolve OpenAI-compatible chat completions endpoint URL for role distillation. */
export function resolveChatCompletionsUrl(provider, customEndpoint = '') {
  const preset = DECISION_PROVIDERS[provider];
  if (preset && provider !== 'custom') return preset.chatCompletionsUrl;
  const clean = String(customEndpoint ?? '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (/\/chat\/completions$/i.test(clean)) return clean;
  return `${clean}/chat/completions`;
}

/** Build minimal, honest HTTP request headers without spoofing external clients. */
export function buildDecisionHeaders({ key = '', isOpenCode = false, isChat = false, sessionId = DEFAULT_OPENCODE_SESSION, hasBody = false } = {}) {
  const headers = {
    'user-agent': DEFAULT_USER_AGENT,
    accept: 'application/json',
  };
  if (hasBody) headers['content-type'] = 'application/json';
  const auth = String(key ?? '').trim();
  if (auth) headers.authorization = `Bearer ${auth}`;
  if (isOpenCode && isChat) {
    headers['x-opencode-session'] = String(sessionId || DEFAULT_OPENCODE_SESSION).trim();
  }
  return headers;
}

function parseRetryAfterMs(headers = {}) {
  const raw = headers['retry-after'] ?? headers['Retry-After'];
  if (raw == null) return 0;
  const text = String(Array.isArray(raw) ? raw[0] : raw).trim();
  if (!text) return 0;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    return Math.min(24 * 60 * 60 * 1000, Math.max(0, Math.round(Number(text) * 1000)));
  }
  const ts = Date.parse(text);
  if (Number.isFinite(ts)) {
    return Math.min(24 * 60 * 60 * 1000, Math.max(0, ts - Date.now()));
  }
  return 0;
}

function sanitizeErrorSnippet(text) {
  return String(text ?? '')
    .replace(/Bearer\s+[A-Za-z0-9_.-]+/gi, 'Bearer [redacted]')
    .replace(/\boc_sk_[A-Za-z0-9_-]+/g, '[redacted-key]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, 260);
}

function requestJsonOnce(url, { method, headers, body, timeoutMs, maxBytes, signal }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    let response;
    const onAbort = () => {
      const err = new Error('请求已取消');
      err.name = 'AbortError';
      finish(err);
      req?.destroy(err);
      response?.destroy();
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(value);
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      const error = new Error(`决策服务请求超时（${timeoutMs}ms）`);
      error.code = 'ETIMEDOUT';
      finish(error);
      req?.destroy(error);
      response?.destroy();
    }, timeoutMs);

    try {
      const client = url.protocol === 'http:' ? http : https;
      const reqHeaders = { ...headers, host: url.host };
      if (body !== undefined) reqHeaders['content-length'] = Buffer.byteLength(body);
      req = client.request({
        hostname: url.hostname,
        port: url.port || (url.protocol === 'http:' ? 80 : 443),
        path: url.pathname + url.search,
        method,
        headers: reqHeaders,
        ...(url.protocol === 'https:' ? { servername: url.hostname, rejectUnauthorized: true } : {}),
        timeout: timeoutMs,
      }, (res) => {
        response = res;
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400) {
          res.destroy();
          finish(new Error(`决策端点返回重定向（HTTP ${status}），已拒绝跟随`));
          return;
        }
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          if (settled) return;
          size += chunk.length;
          if (size > maxBytes) {
            res.destroy();
            finish(new Error('决策服务响应体超出大小上限，已中止'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (error) => finish(error));
        res.on('aborted', () => finish(new Error('决策服务响应中断')));
        res.on('close', () => { if (!res.complete) finish(new Error('决策服务响应未完整关闭')); });
        res.on('end', () => {
          if (settled) return;
          finish(null, {
            status,
            headers: res.headers || {},
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      });
      req.on('timeout', () => {
        const error = new Error(`决策服务请求超时（${timeoutMs}ms）`);
        error.code = 'ETIMEDOUT';
        finish(error);
        req.destroy(error);
        response?.destroy();
      });
      req.on('error', (error) => finish(error));
      req.end(body);
    } catch (error) {
      finish(error);
      req?.destroy();
    }
  });
}

async function sendJsonRequest(rawUrl, {
  method = 'POST',
  headers = {},
  body,
  timeoutMs = DEFAULT_DECISION_TIMEOUT_MS,
  maxBytes = MAX_DECISION_RESPONSE_BYTES,
  label = '决策端点',
  signal,
  transport,
} = {}) {
  const url = validateDecisionEndpointShape(rawUrl, { label });
  if (typeof transport === 'function') {
    return transport({ url: url.toString(), method, headers, body, timeoutMs, maxBytes, signal });
  }
  if (signal?.aborted) {
    const err = new Error('请求已取消');
    err.name = 'AbortError';
    throw err;
  }
  return await requestJsonOnce(url, { method, headers, body, timeoutMs, maxBytes, signal });
}

function classifyHttpFailure(status, text, headers = {}) {
  const snippet = sanitizeErrorSnippet(text);
  const retryAfterMs = parseRetryAfterMs(headers);
  if (status === 429) {
    const isQuota = /EntitlementError|quota|insufficient|exceeded.*allowance|monthly\s+limit|weekly\s+limit|rolling\s+limit|credits/i.test(snippet);
    return {
      kind: isQuota ? 'quota' : 'rate_limit',
      status,
      retryAfterMs,
      message: isQuota ? `额度耗尽（HTTP 429）：${snippet}` : `上游限流（HTTP 429）：${snippet}`,
    };
  }
  if (status === 502 || status === 503 || status === 504) {
    return {
      kind: 'rate_limit',
      status,
      retryAfterMs,
      message: `上游过载（HTTP ${status}）：${snippet}`,
    };
  }
  if (status === 400) {
    const nonPolicy = /invalid image dimensions|invalid model|unknown model|must be|missing required field/i.test(snippet)
      && !/prohibited|policy|safety|blocked|unsafe|content_filter/i.test(snippet);
    return {
      kind: nonPolicy ? 'error' : 'policy',
      status,
      retryAfterMs: 0,
      message: `请求被拒（HTTP 400）：${snippet}`,
    };
  }
  return {
    kind: 'error',
    status,
    retryAfterMs,
    message: `上游返回异常（HTTP ${status}）：${snippet}`,
  };
}

function extractUsageSummary(usage = {}) {
  const opencode = usage?.opencode && typeof usage.opencode === 'object' ? usage.opencode : {};
  const ocTokens = opencode?.tokens && typeof opencode.tokens === 'object' ? opencode.tokens : {};
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    inputTokens: num(usage?.input_tokens ?? usage?.prompt_tokens ?? ocTokens.input),
    outputTokens: num(usage?.output_tokens ?? usage?.completion_tokens ?? ocTokens.output),
    cacheReadTokens: num(ocTokens.cache_read ?? usage?.prompt_tokens_details?.cached_tokens),
    allowanceUsd: num(opencode.allowance),
    listCostUsd: num(opencode.list_cost),
    billingSource: typeof opencode.billing_source === 'string' ? opencode.billing_source : '',
  };
}

function parseSystemOneAnswers(questions, rawAnswers = {}) {
  const parsed = {};
  for (const [key, qDef] of Object.entries(questions || {})) {
    const raw = rawAnswers && typeof rawAnswers === 'object' ? rawAnswers[key] : undefined;
    if (!raw || typeof raw !== 'object') {
      return { ok: false, kind: 'policy', message: `决策响应缺少问题「${key}」结果` };
    }
    if (qDef.type === 'choice') {
      const allowed = Object.keys(qDef.criteria || {});
      const choice = typeof raw.choice === 'string' ? raw.choice.trim() : '';
      const conf = Number(raw.confidence);
      if (!choice || !allowed.includes(choice)) {
        return { ok: false, kind: 'policy', message: `决策响应「${key}」选项缺失或不在允许枚举内` };
      }
      parsed[key] = {
        type: 'choice',
        choice,
        confidence: Number.isFinite(conf) ? Math.min(1, Math.max(0, conf)) : 0,
        ...(raw.probabilities && typeof raw.probabilities === 'object' ? { probabilities: raw.probabilities } : {}),
      };
      continue;
    }
    if (qDef.type === 'noul') {
      const prob = Number(raw.noul ?? raw.probability ?? raw.value);
      if (!Number.isFinite(prob) || prob < 0 || prob > 1) {
        return { ok: false, kind: 'policy', message: `决策响应「${key}」概率字段无效` };
      }
      const conf = Number(raw.confidence);
      parsed[key] = {
        type: 'noul',
        probability: prob,
        ...(Number.isFinite(conf) ? { confidence: Math.min(1, Math.max(0, conf)) } : {}),
      };
      continue;
    }
    if (qDef.type === 'score') {
      const score = Number(raw.score ?? raw.value);
      if (!Number.isFinite(score)) {
        return { ok: false, kind: 'policy', message: `决策响应「${key}」分数字段无效` };
      }
      const conf = Number(raw.confidence);
      const rawProbs = raw.probabilities;
      let probabilities;
      if (rawProbs && typeof rawProbs === 'object' && !Array.isArray(rawProbs)) {
        const cleanProbs = {};
        for (const [label, probVal] of Object.entries(rawProbs)) {
          if (label === '__proto__' || label === 'constructor' || label === 'prototype') continue;
          const n = Number(probVal);
          if (Number.isFinite(n)) cleanProbs[label] = n;
        }
        if (Object.keys(cleanProbs).length > 0) probabilities = cleanProbs;
      }
      parsed[key] = {
        type: 'score',
        score,
        ...(Number.isFinite(conf) ? { confidence: Math.min(1, Math.max(0, conf)) } : {}),
        ...(probabilities ? { probabilities } : {}),
      };
    }
  }
  return { ok: true, answers: parsed };
}

/** Call System One decision API and enforce strict response schema checks. */
export async function callSystemOne({
  provider = 'opencode-go',
  endpoint = '',
  key = '',
  model,
  state,
  questions,
  timeoutMs = DEFAULT_DECISION_TIMEOUT_MS,
  signal,
  transport,
}) {
  const url = resolveSystemOneUrl(provider, endpoint);
  if (!url) {
    return { ok: false, kind: 'config', status: 0, latencyMs: 0, retryAfterMs: 0, message: '未配置有效的决策模型端点' };
  }
  if (!key && provider !== 'custom') {
    return { ok: false, kind: 'config', status: 0, latencyMs: 0, retryAfterMs: 0, message: '未配置决策服务 API Key' };
  }
  const cleanModel = String(model ?? '').trim();
  if (!cleanModel) {
    return { ok: false, kind: 'config', status: 0, latencyMs: 0, retryAfterMs: 0, message: '未指定决策模型 ID' };
  }

  const startedAt = Date.now();
  let res;
  try {
    res = await sendJsonRequest(url, {
      method: 'POST',
      headers: buildDecisionHeaders({
        key,
        isOpenCode: Boolean(DECISION_PROVIDERS[provider]?.isOpenCode),
        isChat: false,
        hasBody: true,
      }),
      body: JSON.stringify({ model: cleanModel, state, questions }),
      timeoutMs,
      label: '决策端点',
      signal,
      transport,
    });
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    if (error?.name === 'AbortError') {
      return { ok: false, kind: 'aborted', status: 0, latencyMs, retryAfterMs: 0, message: '决策请求已取消' };
    }
    return {
      ok: false,
      kind: error?.code === 'ETIMEDOUT' ? 'timeout' : 'error',
      status: 0,
      latencyMs,
      retryAfterMs: 0,
      message: sanitizeErrorSnippet(error?.message || error),
    };
  }

  const latencyMs = Date.now() - startedAt;
  if (res.status < 200 || res.status >= 300) {
    return { ok: false, latencyMs, ...classifyHttpFailure(res.status, res.text, res.headers) };
  }

  let data;
  try {
    data = JSON.parse(res.text);
  } catch {
    return { ok: false, kind: 'error', status: res.status, latencyMs, retryAfterMs: 0, message: '决策端点返回的不是有效 JSON' };
  }

  const usage = extractUsageSummary(data?.usage);
  const rawAnswers = data?.answers ?? data?.results;
  const checked = parseSystemOneAnswers(questions, rawAnswers);
  if (!checked.ok) {
    return {
      ok: false,
      kind: checked.kind,
      status: res.status,
      latencyMs,
      retryAfterMs: 0,
      message: checked.message,
      usage,
    };
  }

  return {
    ok: true,
    status: res.status,
    latencyMs,
    model: cleanModel,
    answers: checked.answers,
    usage,
  };
}

function extractBucketPercent(bucket) {
  if (bucket == null) return null;
  if (typeof bucket === 'number' && Number.isFinite(bucket)) return bucket;
  if (typeof bucket !== 'object') return null;
  for (const field of ['usagePercent', 'percent', 'usedPercent', 'pct']) {
    const val = Number(bucket[field]);
    if (Number.isFinite(val)) return Math.max(0, Math.min(100, val));
  }
  const used = Number(bucket.used ?? bucket.usage ?? bucket.spent);
  const limit = Number(bucket.limit ?? bucket.quota ?? bucket.cap);
  if (Number.isFinite(used) && Number.isFinite(limit) && limit > 0) {
    return Math.max(0, Math.min(100, (used / limit) * 100));
  }
  return null;
}

/** Query OpenCode Go rolling/weekly/monthly usage percentages. */
export async function fetchGoUsage({
  key,
  usageUrl = DECISION_PROVIDERS['opencode-go'].usageUrl,
  timeoutMs = DEFAULT_DECISION_TIMEOUT_MS,
  signal,
  transport,
}) {
  if (!key) return { ok: false, kind: 'config', message: '未配置 OpenCode Go API Key' };
  const startedAt = Date.now();
  let res;
  try {
    res = await sendJsonRequest(usageUrl, {
      method: 'GET',
      headers: buildDecisionHeaders({ key, isOpenCode: true, isChat: false, hasBody: false }),
      timeoutMs,
      label: 'OpenCode Go 额度端点',
      signal,
      transport,
    });
  } catch (error) {
    return { ok: false, kind: 'error', latencyMs: Date.now() - startedAt, message: sanitizeErrorSnippet(error?.message || error) };
  }
  const latencyMs = Date.now() - startedAt;
  if (res.status < 200 || res.status >= 300) {
    return { ok: false, latencyMs, ...classifyHttpFailure(res.status, res.text, res.headers) };
  }
  let data;
  try {
    data = JSON.parse(res.text);
  } catch {
    return { ok: false, kind: 'error', latencyMs, message: '额度接口返回无效 JSON' };
  }
  const rolling = extractBucketPercent(data?.rolling ?? data?.windows?.rolling);
  const weekly = extractBucketPercent(data?.weekly ?? data?.windows?.weekly);
  const monthly = extractBucketPercent(data?.monthly ?? data?.windows?.monthly);
  const percents = [rolling, weekly, monthly].filter((v) => v !== null);
  return {
    ok: true,
    latencyMs,
    rollingPercent: rolling,
    weeklyPercent: weekly,
    monthlyPercent: monthly,
    maxPercent: percents.length ? Math.max(...percents) : 0,
    resetsAt: data?.resetsAt ?? data?.rolling?.resetsAt ?? null,
    fetchedAt: Date.now(),
  };
}

/**
 * Strip markdown wrappers and truncate safely at code-point boundaries.
 */
function normalizeDistilledProfile(rawText, maxChars = 800) {
  let text = String(rawText ?? '').trim();
  text = text.replace(/^```(?:text|markdown|md)?\s*\n?/i, '').replace(/\n?```\s*$/i, '').trim();
  text = text.replace(/\r\n/g, '\n').trim();
  const cap = Math.max(300, Math.min(1500, Math.round(Number(maxChars) || 800)));
  const chars = Array.from(text);
  if (chars.length <= cap) return text;
  return `${chars.slice(0, cap - 1).join('').trimEnd()}…`;
}

/**
 * Standalone tool-free OpenAI chat-completions request to distill a role card into
 * clean 4-section wake decision criteria.
 */
export async function distillRoleProfileText({
  provider = 'opencode-go',
  endpoint = '',
  key = '',
  model = 'gemini-4-argon',
  roleName,
  roleContent,
  maxChars = 800,
  timeoutMs = DEFAULT_ROLE_PROFILE_TIMEOUT_MS,
  signal,
  transport,
}) {
  const url = resolveChatCompletionsUrl(provider, endpoint);
  if (!url) {
    return { ok: false, kind: 'config', message: '未配置角色提炼模型 Endpoint' };
  }
  const cleanModel = String(model ?? '').trim();
  if (!cleanModel) {
    return { ok: false, kind: 'config', message: '未配置角色提炼模型 ID' };
  }
  const cleanContent = String(roleContent ?? '').trim();
  if (!cleanContent) {
    return { ok: false, kind: 'config', message: '当前角色卡内容为空' };
  }
  const isOpenCode = Boolean(DECISION_PROVIDERS[provider]?.isOpenCode);
  if (!key && isOpenCode) {
    return { ok: false, kind: 'config', message: '未配置角色提炼 API Key' };
  }

  const startedAt = Date.now();
  let res;
  try {
    res = await sendJsonRequest(url, {
      method: 'POST',
      headers: buildDecisionHeaders({
        key,
        isOpenCode,
        isChat: true,
        sessionId: DEFAULT_OPENCODE_SESSION,
        hasBody: true,
      }),
      body: JSON.stringify({
        model: cleanModel,
        temperature: 0.1,
        max_tokens: 1200,
        stream: false,
        messages: [
          { role: 'system', content: ROLE_DISTILL_SYSTEM_PROMPT },
          { role: 'user', content: `角色名：${String(roleName || '未命名')}\n\n角色卡原文（${cleanContent.length}字）：\n${cleanContent}` },
        ],
      }),
      timeoutMs,
      label: '角色画像提炼端点',
      signal,
      transport,
    });
  } catch (error) {
    return {
      ok: false,
      kind: error?.name === 'AbortError' ? 'aborted' : 'error',
      latencyMs: Date.now() - startedAt,
      message: sanitizeErrorSnippet(error?.message || error),
    };
  }

  const latencyMs = Date.now() - startedAt;
  if (res.status < 200 || res.status >= 300) {
    return { ok: false, latencyMs, ...classifyHttpFailure(res.status, res.text, res.headers) };
  }

  let data;
  try {
    data = JSON.parse(res.text);
  } catch {
    return { ok: false, kind: 'error', latencyMs, message: '角色提炼接口返回无效 JSON' };
  }

  const rawContent = data?.choices?.[0]?.message?.content;
  const profileText = normalizeDistilledProfile(rawContent, maxChars);
  if (!profileText) {
    return { ok: false, kind: 'error', latencyMs, message: '角色提炼返回空内容' };
  }
  return {
    ok: true,
    latencyMs,
    model: cleanModel,
    profileText,
    usage: extractUsageSummary(data?.usage),
  };
}
