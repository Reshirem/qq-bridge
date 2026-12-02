// Read-only tool boundary for the `research-helper` subagent preset.
// Hides all Host MCP / desktop / QQ / memory / dev / write tools via agent-scope
// `tools.restrict({ allow })` and enforces the exact same allowlist at call time.

export const name = 'research-helper-guard';
export const inject = ['tools'];

export const RESEARCH_HELPER_ALLOWED_TOOLS = Object.freeze([
  'read',
  'read_image',
  'glob',
  'grep',
  'web_search',
  'web_fetch',
]);

const ALLOWED_SET = new Set(RESEARCH_HELPER_ALLOWED_TOOLS);

export function guardResearchToolCall(call) {
  const toolName = String(call?.name ?? '').trim();
  if (ALLOWED_SET.has(toolName)) return undefined;
  return {
    reason: `只读调研子代理仅允许使用只读检索工具（${RESEARCH_HELPER_ALLOWED_TOOLS.join('/')}），不可调用 ${toolName || '未知工具'}`,
  };
}

export function applyResearchAllowlist(tools) {
  if (!tools || typeof tools.restrict !== 'function') return;
  try {
    tools.restrict({ allow: [...RESEARCH_HELPER_ALLOWED_TOOLS] });
    return;
  } catch {}
  // Some headless/minimal runtimes omit `read_image` when no attachment store is mounted.
  const coreOnly = RESEARCH_HELPER_ALLOWED_TOOLS.filter((item) => item !== 'read_image');
  try {
    tools.restrict({ allow: coreOnly });
  } catch {}
}

export function apply(ctx) {
  ctx.tools.guard(guardResearchToolCall);
  ctx.on('agent/created', ({ agent }) => {
    const tools = agent?.ctx?.tools;
    if (!tools) return;
    applyResearchAllowlist(tools);
    if (typeof tools.guard === 'function') {
      tools.guard(guardResearchToolCall);
    }
  });
}
