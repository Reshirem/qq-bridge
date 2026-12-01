// 主会话（全局数字角色）的工具面裁剪：读全开、写交棒给 dev 子服务。
//
// 为什么这样做是有意的产品分工，而不是「防自己」：
//   数字角色可以改自己的 preset、改桥接代码，一旦改坏就没有下一个回合来修自己 ——
//   所以把「改代码 / 跑命令 / 重启服务」交给独立的 dev 子服务（opencode），
//   主会话保留完整的观察能力（read / read_image / glob / grep / 网页 / QQ / 电脑观察）
//   和一条 plan 交接通道（mcp__dev__*），把意图写清楚交出去，再回来读结果。
//
// 口径对齐 DSH 自己的权限预设（`@deepseek-ai/dsh-permission-presets` 的
// read-only / workspace-write / danger-full-access），这里用同名档位表达「主会话能写多少」：
//   read-only        （默认）只读 + 写 plan：write/edit/apply_patch/pwsh/bash 全隐藏
//   workspace-write  参考 DSH workspace-write：可以改仓库里的文件，但仍不能跑命令/重启
//   full             完全不裁剪（等价 danger-full-access，明确选择才生效）
// 名单本身来自 config.json 的 devAgent.mainSession.{mode,denyTools}，可随配置调整，
// 不是写死在代码里的永久禁令：devAgent 启用时想完全放开就把 mode 调成 full，或用 denyTools 显式覆盖；
// 关闭 devAgent 只停子服务与队列消费，主会话仍强制按 read-only 拦截，避免关开关反而拆掉托底。
// 默认档位拒绝的正是「会让主会话自己起不来」的动作：
//   write / edit / apply_patch  → 直接改代码与 preset
//   pwsh / bash                 → 任意命令，等价于重启和杀进程
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'main-tool-guard'

export const inject = ['tools']

/** 主会话能力档位，命名与 DSH 权限预设保持一致，便于对照官方文档理解。 */
export const MAIN_SESSION_MODES = Object.freeze(['read-only', 'workspace-write', 'full'])

export const DEFAULT_MAIN_SESSION_MODE = 'read-only'

/** 改文件类工具：workspace-write 档位下放开。 */
export const MAIN_SESSION_WRITE_TOOLS = Object.freeze(['write', 'edit', 'apply_patch'])

/** 跑命令类工具：只有 full 档位才放开（它们等价于重启与杀进程）。 */
export const MAIN_SESSION_COMMAND_TOOLS = Object.freeze(['pwsh', 'bash'])

/** 默认档位（read-only）下交给 dev 子服务执行的工具。 */
export const MAIN_SESSION_DENY_TOOLS = Object.freeze([...MAIN_SESSION_WRITE_TOOLS, ...MAIN_SESSION_COMMAND_TOOLS])

const DEFAULT_CONFIG_FILE = (() => {
  try {
    return fileURLToPath(new URL('../../config.json', import.meta.url))
  } catch { return '' }
})()

/** 支持测试通过 QQ_BRIDGE_CONFIG 指向临时配置，避免单测耦合宿主机真实 config.json。 */
export function resolveConfigFile() {
  const override = String(process.env.QQ_BRIDGE_CONFIG ?? '').trim()
  return override || DEFAULT_CONFIG_FILE
}

let cachedConfig = { file: '', mtimeMs: -1, size: -1, deny: null }

/** 解析档位；未知值退回默认，避免拼错就静默全放开。 */
export function modeFromConfig(cfg) {
  const raw = cfg?.devAgent?.mainSession?.mode
  const mode = typeof raw === 'string' ? raw.trim() : ''
  return MAIN_SESSION_MODES.includes(mode) ? mode : DEFAULT_MAIN_SESSION_MODE
}

/** 从配置对象推导本次要隐藏的工具名；纯函数，便于离线测试。 */
export function denyToolsFromConfig(cfg) {
  // 关闭 devAgent 只停子服务与队列消费，不放开主会话写权限：否则手滑关掉开关，
  // 主会话立刻拿回 write/pwsh，改坏自己后连下一个回合都没有。想放开请显式启用 dev 并调 mode。
  if (cfg?.devAgent?.enabled === false) return [...MAIN_SESSION_DENY_TOOLS]
  const configured = cfg?.devAgent?.mainSession?.denyTools
  if (Array.isArray(configured)) {
    return configured
      .filter((item) => typeof item === 'string' && item.trim())
      .map((item) => item.trim())
  }
  const mode = modeFromConfig(cfg)
  if (mode === 'full') return []
  if (mode === 'workspace-write') return [...MAIN_SESSION_COMMAND_TOOLS]
  return [...MAIN_SESSION_DENY_TOOLS]
}

/**
 * 读取当前应拒绝的工具名单（按路径 + mtimeMs + size 轻量缓存，避免每次工具调用重复读盘/解析）：
 *   - 收紧档位（如 full → read-only）或关闭 devAgent：守卫在下一次工具调用立即拦截，无需重启 DSH；
 *   - 放宽档位（如 read-only → workspace-write / full）：因 agent/created 时 tools.restrict({ deny })
 *     已将对应工具从该会话的 schema 中隐藏，需要重启 DSH 或新建会话才能让模型重新看到这些工具。
 */
export function currentDenyTools() {
  const file = resolveConfigFile()
  if (!file) return [...MAIN_SESSION_DENY_TOOLS]
  try {
    const stat = fs.statSync(file)
    if (cachedConfig.deny && cachedConfig.file === file && cachedConfig.mtimeMs === stat.mtimeMs && cachedConfig.size === stat.size) {
      return [...cachedConfig.deny]
    }
    let text = fs.readFileSync(file, 'utf8')
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1)
    const deny = denyToolsFromConfig(JSON.parse(text))
    cachedConfig = { file, mtimeMs: stat.mtimeMs, size: stat.size, deny }
    return [...deny]
  } catch {}
  return [...MAIN_SESSION_DENY_TOOLS]
}

const DENY_HINT = '主会话不直接改代码或执行命令：请用 mcp__dev__submit_plan 把目标、涉及文件、步骤与验收标准写成 plan 交给 dev 子服务执行，完成后用 mcp__dev__task_result 查看它做了什么、怎么判定的。需要先看清现状可以用 read / read_image / glob / grep。'

function denyReason(toolName) {
  return `「${toolName}」已移交 dev 子服务。${DENY_HINT}`
}

/** 把名单作用到某个 agent 的工具面上；拆出来便于测试，也不需要改写真实配置。 */
export function applyDeny(tools, deny) {
  if (!tools || !Array.isArray(deny) || !deny.length) return
  try {
    tools.restrict({ deny })
    return
  } catch {}
  // 单个名字不存在时 restrict() 会整体抛错；逐个再试，避免一个拼错的名字让其余工具继续可见。
  for (const name of deny) {
    try {
      tools.restrict({ deny: [name] })
    } catch {}
  }
}

/** 执行期守卫：每次调用前重读配置，命中名单就拒绝并指路 dev 子服务。 */
export function guardExecution(execution) {
  const toolName = typeof execution?.name === 'string' ? execution.name : ''
  if (!toolName) return undefined
  const deny = currentDenyTools()
  if (!deny.includes(toolName)) return undefined
  return { reason: denyReason(toolName) }
}

export function apply(ctx) {
  /**
   * 对某个 agent 生效：
   *   1. restrict 遮蔽宿主继承的同名全局工具（能遮就遮）；
   *   2. 在 agent 自己的 scope 里再注册一次守卫 —— preset 自挂的 tool-fs / tool-pwsh
   *      属于 scope 注册，restrict 遮不住（官方说明：掩码只作用于 agent 继承的全局工具，
   *      作用域注册保持可见），所以要靠守卫在调用前拒绝。
   */
  function constrain(agent) {
    const tools = agent?.ctx?.tools
    if (!tools) return
    applyDeny(tools, currentDenyTools())
    if (typeof tools.guard === 'function') tools.guard(guardExecution)
  }

  // preset 的插件行按 preset scope 挂载，事件只覆盖本 preset 创建的 agent。
  if (typeof ctx.on === 'function') {
    ctx.on('agent/created', ({ agent }) => constrain(agent))
  }

  // preset 作用域上的守卫作为兜底；agent 作用域那份失效时仍有拦住的机会。
  if (typeof ctx.tools?.guard === 'function') {
    ctx.tools.guard(guardExecution)
  }
}
