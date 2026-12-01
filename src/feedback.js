// Role growth & active feedback normalization helpers (pure, zero runtime state).
export const FEEDBACK_SELF_KEY = 'self';
export const FEEDBACK_CATEGORIES = ['growth', 'feature', 'experience', 'issue'];
export const FEEDBACK_LEVELS = ['info', 'warning', 'error'];
export const FEEDBACK_STATUSES = ['open', 'planned', 'done'];
export const FEEDBACK_DEFAULT_MAX_LENGTH = 1000;
export const FEEDBACK_TITLE_MAX_CHARS = 80;

const QQ_KEY_RE = /^(group|private):(\d+)$/;

function clipText(text, maxChars) {
  const s = String(text ?? '');
  if (!Number.isFinite(maxChars) || maxChars <= 0 || s.length <= maxChars) return s;
  return maxChars > 1 ? `${s.slice(0, maxChars - 1)}…` : s.slice(0, maxChars);
}

export function normalizeFeedbackKey(raw) {
  const value = String(raw ?? '').trim();
  if (!value || value.toLowerCase() === FEEDBACK_SELF_KEY || value.toLowerCase() === 'global') {
    return { key: FEEDBACK_SELF_KEY, isQQKey: false };
  }
  const match = QQ_KEY_RE.exec(value);
  if (match) {
    return { key: `${match[1]}:${match[2]}`, isQQKey: true };
  }
  return {
    key: '',
    isQQKey: false,
    error: 'key 可省略（默认 self），或使用 group:群号 / private:QQ号 格式',
  };
}

export function normalizeFeedbackLevel(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  return FEEDBACK_LEVELS.includes(value) ? value : 'info';
}

export function normalizeFeedbackCategory(raw, level = 'info') {
  const value = String(raw ?? '').trim().toLowerCase();
  if (FEEDBACK_CATEGORIES.includes(value)) return value;
  return 'issue';
}

export function normalizeFeedbackStatus(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  return FEEDBACK_STATUSES.includes(value) ? value : 'open';
}

export function isValidFeedbackStatus(raw) {
  return FEEDBACK_STATUSES.includes(String(raw ?? '').trim().toLowerCase());
}

export function buildFeedbackEntry({
  key,
  category,
  level,
  title,
  message,
  maxLength = FEEDBACK_DEFAULT_MAX_LENGTH,
  redact = (s) => s,
  now = new Date(),
  id = '',
} = {}) {
  const keyInfo = normalizeFeedbackKey(key);
  if (!keyInfo.key) return { ok: false, error: keyInfo.error };

  const rawMessage = String(message ?? '').trim();
  if (!rawMessage) return { ok: false, error: 'message 不能为空' };

  const normalizedLevel = normalizeFeedbackLevel(level);
  const rawCategory = String(category ?? '').trim().toLowerCase();
  if (rawCategory && !FEEDBACK_CATEGORIES.includes(rawCategory)) {
    return { ok: false, error: `无效的 feedback category，仅支持 ${FEEDBACK_CATEGORIES.join(' / ')}` };
  }
  const normalizedCategory = rawCategory || normalizeFeedbackCategory('', normalizedLevel);

  const rawTitle = String(title ?? '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  const safeMax = Math.max(1, Number(maxLength) || FEEDBACK_DEFAULT_MAX_LENGTH);
  const clippedTitle = clipText(rawTitle, FEEDBACK_TITLE_MAX_CHARS);
  const clippedMessage = clipText(rawMessage, safeMax);

  const safeTitle = clippedTitle ? String(redact(clippedTitle)) : '';
  const safeMessage = String(redact(clippedMessage));
  const entryId = String(id || '').trim()
    || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  return {
    ok: true,
    isQQKey: keyInfo.isQQKey,
    entry: {
      id: entryId,
      key: keyInfo.key,
      category: normalizedCategory,
      level: normalizedLevel,
      ...(safeTitle ? { title: safeTitle } : {}),
      message: safeMessage,
      status: 'open',
      time: now instanceof Date ? now.toISOString() : String(now),
    },
  };
}

export function normalizeStoredFeedbackEntry(entry) {
  const level = normalizeFeedbackLevel(entry?.level);
  const category = normalizeFeedbackCategory(entry?.category, level);
  const status = normalizeFeedbackStatus(entry?.status);
  const keyInfo = normalizeFeedbackKey(entry?.key);
  const title = typeof entry?.title === 'string'
    ? entry.title.replace(/[\r\n]+/g, ' ').trim()
    : '';
  return {
    ...(entry && typeof entry === 'object' ? entry : {}),
    id: typeof entry?.id === 'string' ? entry.id.trim() : '',
    key: keyInfo.key || String(entry?.key ?? FEEDBACK_SELF_KEY),
    category,
    level,
    status,
    ...(title ? { title } : {}),
    message: typeof entry?.message === 'string' ? entry.message : '',
    time: typeof entry?.time === 'string' ? entry.time : '',
  };
}
