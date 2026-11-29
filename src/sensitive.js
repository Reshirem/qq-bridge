// 出站与日志的已知秘密精确拦截：不再使用宽泛正则猜测聊天路径/自然语言词汇（如 "token limit"、"/etc/hosts"），
// 仅保留 PEM 私钥头与运行期已知内部令牌/密钥的精确原文匹配，做到日常聊天零误伤。
export const PRIVATE_KEY_HEADER_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;

// 兼容旧导入名（audit-bridge-harness / 测试）。
export const SENSITIVE_RE = PRIVATE_KEY_HEADER_RE;

const MIN_SECRET_LENGTH = 12;

export function containsKnownSecret(text, knownSecrets = []) {
  const s = String(text ?? '');
  if (!s) return false;
  if (PRIVATE_KEY_HEADER_RE.test(s)) return true;
  for (const secret of knownSecrets) {
    if (typeof secret === 'string' && secret.length >= MIN_SECRET_LENGTH && s.includes(secret)) {
      return true;
    }
  }
  return false;
}

export function redactKnownSecrets(text, knownSecrets = []) {
  let s = String(text ?? '');
  if (!s) return s;
  if (PRIVATE_KEY_HEADER_RE.test(s)) {
    s = s.replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
      '***'
    );
  }
  for (const secret of knownSecrets) {
    if (typeof secret === 'string' && secret.length >= MIN_SECRET_LENGTH && s.includes(secret)) {
      s = s.split(secret).join('***');
    }
  }
  return s;
}
