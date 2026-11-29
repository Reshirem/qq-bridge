// 全局 desktop-agent 的 QQ 工具会话绑定：开放 DSH profile 中配置的所有工具（含 bash、pwsh、
// 文件、子代理、网页、computer-use、游戏助手及用户自装 MCP 等），不再在 preset 层硬编码屏蔽名单；
// 仅保留 `mcp__qq__*` 的全局 desktop-agent 会话绑定校验，防止非绑定会话借用 QQ 凭证。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Shared plugin entry loaded by the desktop-agent preset bundle.
export const name = 'qq-tool-restrict'

export const inject = ['tools']

// Keep exported constants empty for backward compatibility with audit/inspection scripts.
export const OPTIONAL_BUNDLE_TOOL_NAMES = Object.freeze([])
export const RESTRICTED_TOOL_NAMES = Object.freeze([])

const DESKTOP_AGENT_STATE_FILE = (() => {
  try {
    return fileURLToPath(new URL('../../state/desktop-agent.json', import.meta.url))
  } catch { return '' }
})()

const QQ_TOOL_PREFIX = 'mcp__qq__'

function currentDesktopAgentSessionId() {
  if (!DESKTOP_AGENT_STATE_FILE) return ''
  try {
    const state = JSON.parse(fs.readFileSync(DESKTOP_AGENT_STATE_FILE, 'utf8'))
    return typeof state?.sessionId === 'string' ? state.sessionId.trim() : ''
  } catch { return '' }
}

export function apply(ctx) {
  // DSH exposes the invoking session as exec.agent.id. The MCP provider is
  // shared by a profile, so bind QQ calls to the one bridge-owned session
  // before the MCP subprocess receives them. Missing state is fail-closed.
  if (typeof ctx.on === 'function') {
    ctx.on('tools/pre-execute', async (exec, next) => {
      const name = exec?.name
      if (typeof name !== 'string' || !name.startsWith(QQ_TOOL_PREFIX)) return next()
      const expectedSessionId = currentDesktopAgentSessionId()
      const callerSessionId = String(exec?.agent?.id ?? '').trim()
      if (!expectedSessionId || callerSessionId !== expectedSessionId) {
        return { kind: 'deny', reason: 'QQ 工具仅允许桥接当前绑定的全局 desktop-agent 会话调用' }
      }
      return next()
    })
  }
}
