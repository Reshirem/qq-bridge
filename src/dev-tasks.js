// 编程交接队列（主会话写 plan → 独立 dev 子服务执行）。
//
// 为什么是「文件系统队列」而不是纯 HTTP/MCP：
//   - dev 子服务要能在 DSH 重启、桥接重启、甚至两者都挂掉的情况下继续消费任务；
//   - 主会话只要把 plan 落成一条任务文件就完成交接，剩下的由独立常驻进程处理；
//   - 队列本身就是可审计的（每条任务与结果都是磁盘上的 JSON），无需第二个真源。
//
// 本模块只做「读写 + 校验 + 原子落盘」，不启动子进程、不访问 DSH，
// 因此可以被 MCP server、桥接控制台路由和独立 worker 同时复用。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeModelId, normalizeVariant } from './dev-models.js';

export { normalizeModelId, normalizeVariant };

export const DEV_TASK_STATUSES = Object.freeze(['pending', 'running', 'done', 'failed', 'cancelled']);
export const DEV_ACTIVE_STATUSES = Object.freeze(['pending', 'running']);
export const DEV_TERMINAL_STATUSES = Object.freeze(['done', 'failed', 'cancelled']);

const TASK_ID_RE = /^[a-z0-9][a-z0-9-]{7,63}$/;
const TITLE_MAX = 120;
const PLAN_MAX_BYTES = 64 * 1024;
const PROMPT_MAX_BYTES = 8 * 1024;
const CONTEXT_FILE_MAX = 40;
const ACCEPTANCE_MAX = 20;

/** Windows 上 rename 覆盖正被打开的目标会 EPERM；退避重试几次再放弃。 */
function renameWithRetry(from, to, attempts = 4) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY' && error?.code !== 'EACCES') throw error;
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (i + 1)); } catch {}
    }
  }
  throw lastError;
}

/** 原子写 JSON：唯一临时文件 + rename，避免进程中断留下半个任务/结果文件。 */
export function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    renameWithRetry(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function readJson(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function trimText(value, max) {
  const text = String(value ?? '').trim();
  return text.length > max ? text.slice(0, max) : text;
}

function byteLength(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8');
}

/** 队列根目录（相对仓库根的 state/）。 */
export function devPaths(root) {
  const stateDir = path.join(root, 'state');
  return {
    stateDir,
    tasks: path.join(stateDir, 'dev-tasks'),
    results: path.join(stateDir, 'dev-results'),
    patches: path.join(stateDir, 'dev-patches'),
    logs: path.join(stateDir, 'dev-logs'),
    audit: path.join(stateDir, 'dev-audit.jsonl'),
    workerLock: path.join(stateDir, 'dev-worker.lock'),
  };
}

/** 检查进程 PID 是否仍存活（Windows 上无权访问其它用户进程会抛 EPERM，也视为存活）。 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/** 读取单实例 worker 锁并核对进程是否存活（bridge / mcp-dev / dev-worker 共用）。 */
export function readWorkerLock(root) {
  const lock = readJson(devPaths(root).workerLock);
  if (!lock || typeof lock !== 'object') return null;
  const pid = Number(lock.pid);
  return {
    pid: Number.isInteger(pid) && pid > 0 ? pid : null,
    startedAt: typeof lock.startedAt === 'string' ? lock.startedAt : null,
    heartbeatAt: typeof lock.heartbeatAt === 'string' ? lock.heartbeatAt : null,
    alive: isPidAlive(pid),
  };
}

export function isValidTaskId(id) {
  return typeof id === 'string' && TASK_ID_RE.test(id);
}

/** `dev-YYYYMMDD-HHMMSS-xxxx`：可按时间排序，且满足任务 id 的字符集约束。 */
export function nextTaskId(now = new Date(), existing = new Set()) {
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const id = `dev-${stamp}-${crypto.randomBytes(2).toString('hex')}`;
    if (!existing.has(id)) return id;
  }
  return `dev-${stamp}-${crypto.randomBytes(4).toString('hex')}`;
}

export function dedupKeyFor({ title, planMarkdown, prompt, model, variant }) {
  // 模型与思考档也算去重依据：同一份 plan 换更理解/更便宜的模型、或换个思考档再提一次，
  // 应该是新任务而不是被旧任务吞掉；用 JSON 序列化避免字段内换行带来边界歧义。
  const basis = JSON.stringify([
    trimText(title, TITLE_MAX),
    String(planMarkdown ?? ''),
    trimText(prompt, PROMPT_MAX_BYTES),
    String(model ?? ''),
    String(variant ?? ''),
  ]);
  return crypto.createHash('sha256').update(basis, 'utf8').digest('hex');
}

/**
 * 校验并规范化一条新任务输入。
 * @param {object} input 主会话/控制台提交的原始字段
 * @param {{now?: Date, existingIds?: Set<string>, root: string}} context
 */
export function normalizeTaskInput(input, context) {
  const now = context?.now instanceof Date ? context.now : new Date();
  const source = input && typeof input === 'object' ? input : {};
  const planMarkdown = String(source.planMarkdown ?? source.plan ?? '').trim();
  if (!planMarkdown) throw new Error('缺少 planMarkdown：请先写清楚目标、步骤、涉及文件与验收标准');
  if (byteLength(planMarkdown) > PLAN_MAX_BYTES) throw new Error(`planMarkdown 超过 ${PLAN_MAX_BYTES} 字节上限`);

  const title = trimText(source.title, TITLE_MAX) || trimText(planMarkdown.split(/\r?\n/)[0].replace(/^#+\s*/, ''), TITLE_MAX) || '未命名编程任务';
  // 先按原始字节数校验再决定是否接收：若先截断，超长中文提示会被悄悄切成合法长度。
  const rawPrompt = String(source.prompt ?? '').trim();
  if (byteLength(rawPrompt) > PROMPT_MAX_BYTES) throw new Error(`prompt 超过 ${PROMPT_MAX_BYTES} 字节上限`);
  const prompt = rawPrompt;

  const contextFiles = Array.isArray(source.contextFiles)
    ? [...new Set(source.contextFiles
      .filter((item) => typeof item === 'string' && item.trim())
      .map((item) => item.trim().replace(/\\/g, '/'))
      .filter((item) => !path.isAbsolute(item) && !/^[A-Za-z]:/.test(item) && !item.split('/').includes('..'))
      .map((item) => item.replace(/^\.\//, '')))]
      .slice(0, CONTEXT_FILE_MAX)
    : [];

  const acceptance = Array.isArray(source.acceptance)
    ? [...new Set(source.acceptance.filter((item) => typeof item === 'string' && item.trim()).map((item) => trimText(item, 300)))]
      .slice(0, ACCEPTANCE_MAX)
    : [];

  const priorityRaw = Number(source.priority);
  const priority = Number.isFinite(priorityRaw) ? Math.min(100, Math.max(0, Math.round(priorityRaw))) : 50;

  const restart = source.restart === true ? true : source.restart === false ? false : null;

  // 可选：本次任务用哪个 opencode 模型、哪个思考档。留空则用 config.devAgent.worker.*。
  const model = normalizeModelId(source.model);
  const variant = normalizeVariant(source.variant);

  const existingIds = context?.existingIds ?? new Set();
  let id;
  if (source.id !== undefined && source.id !== null && String(source.id).trim() !== '') {
    const rawId = String(source.id).trim();
    if (!isValidTaskId(rawId)) throw new Error(`任务 id 不合法：${rawId}`);
    if (existingIds.has(rawId)) throw new Error(`任务 id 已存在：${rawId}`);
    id = rawId;
  } else {
    id = nextTaskId(now, existingIds);
  }
  return {
    id,
    title,
    planMarkdown,
    prompt,
    contextFiles,
    acceptance,
    priority,
    restart,
    ...(model ? { model } : {}),
    ...(variant ? { variant } : {}),
    createdBy: trimText(source.createdBy, 80) || 'desktop-agent',
    createdAt: now.toISOString(),
    status: 'pending',
    attempts: 0,
    dedupKey: dedupKeyFor({ title, planMarkdown, prompt, model, variant }),
  };
}

export function listTaskFiles(root) {
  const { tasks } = devPaths(root);
  let names;
  try { names = fs.readdirSync(tasks); } catch { return []; }
  return names
    .filter((name) => name.endsWith('.json') && !name.includes('.tmp'))
    .map((name) => name.slice(0, -'.json'.length))
    .filter(isValidTaskId);
}

export function readTask(root, id) {
  if (!isValidTaskId(id)) return null;
  return readJson(path.join(devPaths(root).tasks, `${id}.json`));
}

export function writeTask(root, task) {
  if (!isValidTaskId(task?.id)) throw new Error(`任务 id 不合法：${task?.id}`);
  atomicWriteJson(path.join(devPaths(root).tasks, `${task.id}.json`), task);
  return task;
}

export function readResult(root, id) {
  if (!isValidTaskId(id)) return null;
  return readJson(path.join(devPaths(root).results, `${id}.json`));
}

export function writeResult(root, result) {
  if (!isValidTaskId(result?.id)) throw new Error(`结果 id 不合法：${result?.id}`);
  atomicWriteJson(path.join(devPaths(root).results, `${result.id}.json`), result);
  return result;
}

function compareIsoDesc(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  return sa === sb ? 0 : (sb > sa ? 1 : -1);
}

/** 列出任务（新任务在前）；`status` 可传单个状态或状态数组。 */
export function listTasks(root, { status, limit = 20 } = {}) {
  const wanted = status ? new Set(Array.isArray(status) ? status : [status]) : null;
  const tasks = [];
  for (const id of listTaskFiles(root)) {
    const task = readTask(root, id);
    if (!task) continue;
    if (wanted && !wanted.has(task.status)) continue;
    tasks.push(task);
  }
  tasks.sort((a, b) => compareIsoDesc(a.createdAt, b.createdAt));
  return tasks.slice(0, Math.max(1, Math.min(200, Number(limit) || 20)));
}

/** 统计全部任务状态与最新一条（不受 listTasks 200 条截断影响）。 */
export function queueSummary(root) {
  const counts = Object.fromEntries(DEV_TASK_STATUSES.map((status) => [status, 0]));
  let total = 0;
  let latest = null;
  for (const id of listTaskFiles(root)) {
    const task = readTask(root, id);
    if (!task) continue;
    total += 1;
    counts[task.status] = (counts[task.status] ?? 0) + 1;
    if (!latest || compareIsoDesc(latest.createdAt, task.createdAt) > 0) {
      latest = task;
    }
  }
  return { counts, total, latest };
}

/** 待执行任务按「优先级高 → 创建早」排序。 */
export function pendingTasks(root) {
  return listTasks(root, { status: 'pending', limit: 200 })
    .slice()
    .sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0)
      || compareIsoDesc(b.createdAt, a.createdAt));
}

/**
 * 创建任务并落盘。同 dedupKey 且仍在 pending/running 的任务会直接复用，
 * 避免主会话重复提交同一份 plan 时把队列刷爆。
 * @returns {{task: object, created: boolean, duplicateOf?: string}}
 */
export function createTask(root, input, { now = new Date(), maxActive = 20 } = {}) {
  const existingIds = new Set(listTaskFiles(root));
  const normalized = normalizeTaskInput(input, { now, existingIds, root });
  const active = listTasks(root, { status: [...DEV_ACTIVE_STATUSES], limit: 200 });
  const duplicate = active.find((task) => task.dedupKey && task.dedupKey === normalized.dedupKey);
  if (duplicate) return { task: duplicate, created: false, duplicateOf: duplicate.id };
  if (active.length >= maxActive) {
    throw new Error(`待执行任务已达上限 ${maxActive} 条，请等 dev 子服务消费完再提交`);
  }
  writeTask(root, normalized);
  return { task: normalized, created: true };
}

/**
 * 抢占一条任务（pending → running）。
 * 只有单实例 worker 会调用；仍重新读一遍任务，避免读到过期快照。
 */
export function claimTask(root, id, { workerId = `pid-${process.pid}`, now = new Date() } = {}) {
  const task = readTask(root, id);
  if (!task || task.status !== 'pending') return null;
  const claimed = {
    ...task,
    status: 'running',
    attempts: (Number(task.attempts) || 0) + 1,
    claimedBy: workerId,
    startedAt: now.toISOString(),
  };
  writeTask(root, claimed);
  return claimed;
}

/** 把任务标记为终态并附上结果文件引用。 */
export function finishTask(root, id, status, { now = new Date(), resultStatus = status, error = '' } = {}) {
  if (!DEV_TASK_STATUSES.includes(status)) throw new Error(`任务状态不合法：${status}`);
  const task = readTask(root, id);
  if (!task) return null;
  const updated = {
    ...task,
    status,
    finishedAt: now.toISOString(),
    resultStatus,
    ...(error ? { error: trimText(error, 2000) } : {}),
  };
  return writeTask(root, updated);
}

/**
 * 单实例 worker 启动（或接管残留锁）时回收上一次异常中断遗留的 `running` 任务：
 * 不自动重跑（仓库可能已被改到一半），而是显式收敛为 `failed` 并补写结果与审计，
 * 释放 `maxActive` 配额和 `dedupKey` 去重，方便人工或主会话核对现状后重提。
 */
export function recoverStaleRunningTasks(root, {
  now = new Date(),
  reason = 'dev worker 在执行该任务期间异常退出或被中断，已自动收敛；请检查工作区后按需重新提交',
} = {}) {
  const recovered = [];
  for (const id of listTaskFiles(root)) {
    const task = readTask(root, id);
    if (!task || task.status !== 'running') continue;
    const finishedAt = now.toISOString();
    if (!readResult(root, id)) {
      writeResult(root, {
        id: task.id,
        title: task.title,
        status: 'failed',
        startedAt: task.startedAt ?? finishedAt,
        finishedAt,
        error: reason,
        verdict: {
          passed: false,
          source: 'baseline',
          summary: reason,
          reasons: [reason],
          risks: ['上一次执行可能已在工作区留下部分未提交改动，重提前请先检查 git status'],
          followUp: ['核对工作区状态后决定继续或重新提交任务'],
        },
      });
    }
    finishTask(root, id, 'failed', { now, resultStatus: 'failed', error: reason });
    appendAudit(root, { actor: 'dev-worker', action: 'recover', id, reason });
    recovered.push(id);
  }
  return recovered;
}

export function cancelTask(root, id, { now = new Date() } = {}) {
  const task = readTask(root, id);
  if (!task) return { ok: false, error: `找不到任务 ${id}` };
  if (task.status !== 'pending') return { ok: false, error: `任务 ${id} 当前状态是 ${task.status}，只有 pending 可以取消` };
  const cancelled = { ...task, status: 'cancelled', finishedAt: now.toISOString() };
  writeTask(root, cancelled);
  return { ok: true, task: cancelled };
}

/** 追加一行审计（JSONL，只追加；失败不影响主流程）。 */
export function appendAudit(root, entry) {
  try {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n';
    fs.mkdirSync(path.dirname(devPaths(root).audit), { recursive: true });
    fs.appendFileSync(devPaths(root).audit, line, 'utf8');
  } catch {}
}

/**
 * 保留最近 N 天结果、补丁、单任务日志与已终结任务文件，避免 state/ 无限增长。
 * 绝不删除 worker.log，也绝不删除 pending/running 的在途任务。
 */
export function pruneResults(root, { retentionDays = 30, now = Date.now() } = {}) {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
  const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
  const paths = devPaths(root);
  let removed = 0;
  for (const dir of [paths.results, paths.patches, paths.logs]) {
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (dir === paths.logs && name === 'worker.log') continue;
      const file = path.join(dir, name);
      try {
        const stat = fs.statSync(file);
        if (stat.isFile() && stat.mtimeMs < cutoff) { fs.unlinkSync(file); removed += 1; }
      } catch {}
    }
  }
  for (const id of listTaskFiles(root)) {
    const file = path.join(paths.tasks, `${id}.json`);
    try {
      const stat = fs.statSync(file);
      if (stat.mtimeMs >= cutoff) continue;
      const task = readTask(root, id);
      if (!task || !DEV_TERMINAL_STATUSES.includes(task.status)) continue;
      fs.unlinkSync(file);
      removed += 1;
    } catch {}
  }
  return removed;
}

/** 由任务生成交给 opencode 的完整指令文本（plan 原样透传，不重写）。 */
export function renderTaskPrompt(task, { root } = {}) {
  const repoRoot = String(root ?? '').trim() || 'C:\\DSHQQ\\qq-bridge';
  const lines = [];
  lines.push(`你在这台 Windows 机器上的 qq-bridge 仓库里执行一项编程任务。仓库根：${repoRoot}`);
  lines.push('');
  lines.push(`【任务】${task.title}`);
  if (task.prompt) {
    lines.push('');
    lines.push('【补充说明】');
    lines.push(task.prompt);
  }
  lines.push('');
  lines.push('【主会话给出的 plan（权威意图，按它执行；发现 plan 有误可修正并在最终报告说明原因）】');
  lines.push(task.planMarkdown);
  if (Array.isArray(task.contextFiles) && task.contextFiles.length) {
    lines.push('');
    lines.push('【优先阅读的文件】');
    for (const file of task.contextFiles) lines.push(`- ${file}`);
  }
  if (Array.isArray(task.acceptance) && task.acceptance.length) {
    lines.push('');
    lines.push('【验收标准】');
    for (const item of task.acceptance) lines.push(`- ${item}`);
  }
  lines.push('');
  lines.push('【约定】');
  lines.push('- 修改要小而集中，保持既有行为与 API 契约，除非 plan 明确要求改变行为。');
  lines.push('- 同步更新受影响的文档（RULES.md / docs/guides/*.md / config.example.json 等）。');
  lines.push('- 完成后运行离线校验：node --check src/bridge.js、node scripts/build-agent-preset-patches.mjs --check、npm test。');
  lines.push('- 不要手工重写 plugins/qq-agent-presets/presets/*.patch.yml（由脚本生成）。');
  lines.push('- 不要 git commit、不要 git push、不要删除 state/ 目录。');
  return lines.join('\n');
}

/** 交给 opencode 做最终判定的复核指令（第二轮，同 session，只读复核）。 */
export function renderVerdictPrompt(task, evidence) {
  const lines = [];
  lines.push('刚才这轮改动已经落地并完成了机器侧校验与健康检查。下面是客观证据，请你作为执行方负责人做只读复核，并给出最终判定。');
  lines.push('');
  lines.push(`【任务】${task.title}`);
  lines.push('');
  lines.push('【改动概况】');
  lines.push(evidence.diffStat || '(无改动)');
  lines.push('');
  lines.push('【离线校验】');
  lines.push(evidence.checks || '(未运行)');
  lines.push('');
  lines.push('【重启与健康基线】');
  lines.push(evidence.health || '(未执行重启)');
  lines.push('');
  lines.push('【要求】');
  lines.push('- 判断这次改动是否真正完成了任务、是否可能让桥接或 DSH 起不来、是否还有明显遗漏。');
  lines.push('- 本轮仅作只读复核，不要再修改任何仓库文件；如发现遗漏、报错或未修好，请在判定里设 passed 为 false 并在 reasons / followUp 写明。');
  lines.push('- 最后只输出一个 JSON 对象（不要代码块、不要多余文字），字段：');
  lines.push('  {"passed": true|false, "summary": "一句话结论", "reasons": ["..."], "risks": ["..."], "followUp": ["..."]}');
  return lines.join('\n');
}
