#!/usr/bin/env node
// 独立的编程子服务（dev worker）。
//
// 存在意义：主会话（数字角色）可以读代码、写 plan，但不自己改自己 —— 一旦改坏，
// 主会话就没有下一个回合来修。于是把「改代码 → 跑校验 → 重启桥接/DSH → 判断是否正常」
// 交给这个独立常驻进程：
//   - 它只依赖文件系统队列（state/dev-tasks），DSH 或桥接重启都不影响它继续消费；
//   - 它直接调用本机 opencode CLI（不经过 dsh-opencode-go，那个插件只是给 DSH 提供模型路由）；
//   - 重启后先做机器侧健康基线（桥接是否起来 → 经桥接看 DSH 是否正常），
//     再让 opencode 侧大模型基于客观证据做只读复核判定；硬门禁未过时强制判失败。
//
// 用法：node src/dev-worker.js   （或双击 dev-worker.bat）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  appendAudit,
  atomicWriteJson,
  claimTask,
  devPaths,
  finishTask,
  isPidAlive,
  pendingTasks,
  pruneResults,
  readResult,
  recoverStaleRunningTasks,
  renderTaskPrompt,
  renderVerdictPrompt,
  writeResult,
} from './dev-tasks.js';
import { DEFAULT_DEV_MODEL, buildOpencodeModelSpec, resolveOpencodeCli } from './dev-models.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PATHS = devPaths(ROOT);

/** Windows CreateProcessW 命令行硬上限约 32,767 字符；超过此阈值改走 `--file` 附带指令文件。 */
export const PROMPT_INLINE_MAX_CHARS = 10_000;
const LOG_TAIL_MAX_CHARS = 64 * 1024;
const THOUGHT_MAX_CHARS = 128 * 1024;
const PRE_BACKUP_MAX_BYTES = 20 * 1024 * 1024;

const DEFAULTS = {
  enabled: true,
  worker: {
    autoStart: true,
    pollMs: 3000,
    opencodeCli: '',
    model: DEFAULT_DEV_MODEL,
    // 思考档（opencode 的 `model#variant`）：空串表示用该模型自己的默认档。
    variant: '',
    agent: '',
    autoApprove: true,
    timeoutMs: 3600000,
  },
  restart: {
    enabled: true,
    script: 'restart.bat',
    timeoutMs: 120000,
    waitReadyMs: 180000,
  },
  checks: { enabled: true, npmTest: false, timeoutMs: 600000 },
  rollback: { auto: false },
  retentionDays: 30,
};

const RUNTIME_TRIGGERS = [
  /^src\//, /^plugins\//, /^dsh\//, /^scripts\//,
  /^start\.bat$/, /^restart\.bat$/, /^package\.json$/, /^config\.example\.json$/,
];

const DSH_RELOAD_TRIGGERS = [
  /^dsh\/agent-presets\//,
  /^plugins\/qq-agent-presets\//,
];

function log(message, logsDir = PATHS.logs) {
  const line = `[${new Date().toISOString()}] ${message}`;
  try {
    fs.mkdirSync(logsDir, { recursive: true });
    fs.appendFileSync(path.join(logsDir, 'worker.log'), line + '\n', 'utf8');
  } catch {}
  console.log(line);
}

function loadConfig(root = ROOT) {
  try {
    let text = fs.readFileSync(path.join(root, 'config.json'), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function mergeSection(base, override) {
  if (!override || typeof override !== 'object') return { ...base };
  const merged = { ...base };
  for (const [key, value] of Object.entries(override)) {
    merged[key] = value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object'
      ? { ...base[key], ...value }
      : value;
  }
  return merged;
}

export function resolveConfig(root = ROOT) {
  const cfg = loadConfig(root);
  const raw = cfg.devAgent && typeof cfg.devAgent === 'object' ? cfg.devAgent : {};
  const rawRetention = raw.retentionDays;
  const parsedRetention = rawRetention === undefined || rawRetention === null || rawRetention === ''
    ? DEFAULTS.retentionDays
    : Number(rawRetention);
  return {
    enabled: raw.enabled !== false,
    worker: mergeSection(DEFAULTS.worker, raw.worker),
    restart: mergeSection(DEFAULTS.restart, raw.restart),
    checks: mergeSection(DEFAULTS.checks, raw.checks),
    rollback: mergeSection(DEFAULTS.rollback, raw.rollback),
    retentionDays: Number.isFinite(parsedRetention) && parsedRetention >= 0 ? parsedRetention : DEFAULTS.retentionDays,
  };
}

function readConsoleToken(cfg, stateDir = PATHS.stateDir) {
  const configured = String(cfg?.consoleToken ?? '').trim();
  if (/^[A-Za-z0-9_-]{16,128}$/.test(configured)) return configured;
  try {
    return fs.readFileSync(path.join(stateDir, 'console-token'), 'utf8').trim();
  } catch {
    return '';
  }
}

function fetchJson(url, token, timeoutMs, fetchImpl = fetch) {
  return fetchImpl(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
    headers: token ? { 'x-console-token': token } : {},
  }).then(async (response) => ({ status: response.status, body: await response.json().catch(() => null) }));
}

function runGit(args, root = ROOT) {
  const result = spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd: root, encoding: 'utf8', timeout: 60000, windowsHide: true,
  });
  return {
    ok: result.status === 0,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
  };
}

/**
 * 工作区脏文件的「内容指纹」快照。
 * 使用 `-c core.quotePath=false -uall -z`：
 *   - `-uall` 展开新建未跟踪目录里的每个文件，避免只返回目录名漏掉语法检查/回滚；
 *   - `-z` + `core.quotePath=false` 原样输出中文路径与含空格路径，不转义八进制。
 */
export function snapshotDirty(root = ROOT) {
  const status = runGit(['status', '--porcelain', '-uall', '-z'], root);
  const snapshot = new Map();
  if (!status.ok || !status.stdout) return snapshot;
  const tokens = status.stdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const primary = entry.slice(3).replace(/\\/g, '/');
    const paths = [primary];
    if (xy.includes('R') || xy.includes('C')) {
      const origin = String(tokens[i + 1] ?? '').replace(/\\/g, '/');
      if (origin) paths.push(origin);
      i += 1;
    }
    for (const rel of paths) {
      if (!rel || rel.startsWith('state/')) continue;
      snapshot.set(rel, fingerprint(path.join(root, rel)));
    }
  }
  return snapshot;
}

/** 文件内容 SHA-1 指纹（只看内容，不看 mtime）。 */
function fingerprint(abs) {
  try {
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) return 'dir';
    return crypto.createHash('sha1').update(fs.readFileSync(abs)).digest('hex');
  } catch {
    return 'missing';
  }
}

/** 与快照比较，返回本次任务新增、内容变化或被删除/还原的文件清单。 */
export function changedSince(snapshot, root = ROOT) {
  const after = snapshotDirty(root);
  const changed = new Set();
  for (const [file, sig] of after) {
    if (snapshot.get(file) !== sig) changed.add(file);
  }
  for (const file of snapshot.keys()) {
    if (!after.has(file)) changed.add(file);
  }
  return [...changed].sort().slice(0, 200);
}

/** 一次 git 调用批量判断哪些文件受 git 跟踪，避免 O(N) 次进程启动。 */
export function gitTrackedSet(files, root = ROOT) {
  if (!Array.isArray(files) || !files.length) return new Set();
  const result = runGit(['ls-files', '-z', '--', ...files], root);
  if (!result.ok || !result.stdout) return new Set();
  return new Set(result.stdout.split('\0').filter(Boolean).map((item) => item.replace(/\\/g, '/')));
}

/** 备份任务开始前就已经脏的文件内容，以便自动回滚时还原到任务前状态而不是抹回 HEAD。 */
export function backupPreDirtyFiles(preDirty, root = ROOT) {
  const backups = new Map();
  for (const rel of preDirty.keys()) {
    const abs = path.join(root, rel);
    try {
      const stat = fs.statSync(abs);
      if (stat.isDirectory()) continue;
      if (stat.size > PRE_BACKUP_MAX_BYTES) {
        backups.set(rel, { existed: true, tooLarge: true });
      } else {
        backups.set(rel, { existed: true, content: fs.readFileSync(abs) });
      }
    } catch {
      backups.set(rel, { existed: false });
    }
  }
  return backups;
}

export function needsRestart(files) {
  return files.some((file) => RUNTIME_TRIGGERS.some((re) => re.test(file)));
}

export function touchesDshPresetOrPlugin(files) {
  return files.some((file) => DSH_RELOAD_TRIGGERS.some((re) => re.test(file)));
}

/** 增量解析 opencode `--format json` JSONL 事件流（O(1) 内存，超时也能保留已产出统计）。 */
export function createOpencodeEventAccumulator() {
  let carry = '';
  let sessionId = '';
  let thought = '';
  const errors = [];
  let cost = 0;
  const tokens = { input: 0, output: 0 };
  let eventCount = 0;

  const consumeLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    let event;
    try { event = JSON.parse(trimmed); } catch { return; }
    eventCount += 1;
    if (typeof event.sessionID === 'string' && event.sessionID && !sessionId) sessionId = event.sessionID;
    if (event.type === 'text' && typeof event.part?.text === 'string' && event.part.text) {
      const joined = thought ? `${thought}\n${event.part.text}` : event.part.text;
      thought = joined.length > THOUGHT_MAX_CHARS ? joined.slice(-THOUGHT_MAX_CHARS) : joined;
    }
    if (event.type === 'error' && errors.length < 50) {
      errors.push(String(event.error?.message ?? event.error?.name ?? 'unknown error'));
    }
    if (event.type === 'step_finish') {
      if (Number.isFinite(event.part?.cost)) {
        cost = Number((cost + Number(event.part.cost)).toFixed(8));
      }
      const usage = event.part?.tokens ?? {};
      tokens.input += Number(usage.input) || 0;
      tokens.output += Number(usage.output) || 0;
    }
  };

  return {
    push(chunk) {
      const text = carry + String(chunk ?? '');
      const lines = text.split(/\r?\n/);
      carry = lines.pop() ?? '';
      for (const line of lines) consumeLine(line);
    },
    finish() {
      if (carry) {
        consumeLine(carry);
        carry = '';
      }
      return {
        sessionId,
        text: thought.trim(),
        errors: [...errors],
        cost,
        tokens: { input: tokens.input, output: tokens.output },
        eventCount,
      };
    },
  };
}

/** 解析 opencode `--format json` 的 JSONL 事件流。 */
export function parseOpencodeEvents(stdout) {
  const acc = createOpencodeEventAccumulator();
  acc.push(stdout);
  return acc.finish();
}

/** opencode run 的参数（纯函数：模型/agent/续问/附件都只是可选开关）。 */
export function buildOpencodeArgs({ prompt, sessionId, model, agent, autoApprove, files }) {
  const args = ['run', prompt, '--format', 'json'];
  if (sessionId) args.push('--session', sessionId);
  if (model) args.push('--model', model);
  if (agent) args.push('--agent', agent);
  if (autoApprove) args.push('--auto');
  if (Array.isArray(files)) {
    for (const file of files) {
      if (typeof file === 'string' && file.trim()) args.push('--file', file.trim());
    }
  }
  return args;
}

/**
 * 避免超长 prompt 撞上 Windows CreateProcessW 的 32,767 字符命令行上限：
 * 超过阈值时把完整指令落盘为附件文件，并通过 `--file` 挂给 opencode。
 */
export function prepareOpencodeInvocation({ prompt, promptFile, inlineMaxChars = PROMPT_INLINE_MAX_CHARS }) {
  const text = String(prompt ?? '');
  if (text.length <= inlineMaxChars || !promptFile) {
    return { prompt: text, files: [], spilledFile: '' };
  }
  fs.mkdirSync(path.dirname(promptFile), { recursive: true });
  fs.writeFileSync(promptFile, text, 'utf8');
  return {
    prompt: `任务完整指令较长，已随附在文件 ${promptFile} 中。请完整阅读该附件文件并严格按其中全部要求执行。`,
    files: [promptFile],
    spilledFile: promptFile,
  };
}

let activeChild = null;
let activeTaskId = '';
let activeTaskTitle = '';

function killProcessTree(child) {
  if (!child) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      child.kill('SIGKILL');
    }
  } catch {}
}

function appendTail(current, addition, maxChars) {
  const next = current + addition;
  return next.length > maxChars ? next.slice(-maxChars) : next;
}

/** 起一个 opencode 进程：实时落盘日志 + 流式解析事件；超时整棵进程树杀掉。 */
function runOpencode({
  cli, prompt, sessionId, model, agent, autoApprove, timeoutMs,
  logFile = '', logSection = 'stage1', promptFile = '', root = ROOT,
}) {
  const prepared = prepareOpencodeInvocation({ prompt, promptFile });
  const args = buildOpencodeArgs({
    prompt: prepared.prompt, sessionId, model, agent, autoApprove, files: prepared.files,
  });
  let logStream = null;
  if (logFile) {
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      logStream = fs.createWriteStream(logFile, { flags: 'a', encoding: 'utf8' });
      logStream.write(`\n=== ${logSection} prompt (${new Date().toISOString()}) ===\n${prompt}\n\n=== ${logSection} output ===\n`);
    } catch {
      logStream = null;
    }
  }

  return new Promise((resolve) => {
    const startedAt = Date.now();
    let stdoutTail = '';
    let stderrTail = '';
    let settled = false;
    const acc = createOpencodeEventAccumulator();
    let child;
    const effectiveTimeout = Math.max(30_000, Number(timeoutMs) || DEFAULTS.worker.timeoutMs);

    const finalize = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (activeChild === child) activeChild = null;
      if (logStream) {
        try {
          if (stderrTail) logStream.write(`\n=== ${logSection} stderr ===\n${stderrTail}\n`);
          logStream.end();
        } catch {}
      }
      resolve(payload);
    };

    const timer = setTimeout(() => {
      killProcessTree(child);
      const parsed = acc.finish();
      finalize({
        exitCode: null,
        timedOut: true,
        durationMs: Date.now() - startedAt,
        stdout: stdoutTail,
        stderr: stderrTail,
        ...parsed,
        errors: [...parsed.errors, `opencode 超时（${Math.round(effectiveTimeout / 1000)}s）`],
      });
    }, effectiveTimeout);

    try {
      child = spawn(cli, args, { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      activeChild = child;
    } catch (error) {
      finalize({
        exitCode: null,
        timedOut: false,
        durationMs: Date.now() - startedAt,
        stdout: '',
        stderr: String(error?.message ?? error),
        sessionId: '',
        text: '',
        errors: [`无法启动 opencode：${error?.message ?? error}`],
        cost: 0,
        tokens: { input: 0, output: 0 },
        eventCount: 0,
      });
      return;
    }

    child.stdout?.on('data', (chunk) => {
      const str = chunk.toString();
      acc.push(str);
      stdoutTail = appendTail(stdoutTail, str, LOG_TAIL_MAX_CHARS);
      try { logStream?.write(str); } catch {}
    });
    child.stderr?.on('data', (chunk) => {
      const str = chunk.toString();
      stderrTail = appendTail(stderrTail, str, LOG_TAIL_MAX_CHARS);
    });
    child.on('error', (error) => {
      const parsed = acc.finish();
      finalize({
        exitCode: null,
        timedOut: false,
        durationMs: Date.now() - startedAt,
        stdout: stdoutTail,
        stderr: appendTail(stderrTail, String(error?.message ?? error), LOG_TAIL_MAX_CHARS),
        ...parsed,
        errors: [...parsed.errors, `无法启动 opencode：${error?.message ?? error}`],
      });
    });
    child.on('close', (code) => {
      const parsed = acc.finish();
      finalize({
        exitCode: code,
        timedOut: false,
        durationMs: Date.now() - startedAt,
        stdout: stdoutTail,
        stderr: stderrTail,
        ...parsed,
      });
    });
  });
}

/** 重启前快速探测当前桥接实例身份（pid / startedAt），用于验证重启后是否真的换成了新进程。 */
async function probeCurrentBridge({ root = ROOT, fetchImpl = fetch } = {}) {
  const cfg = loadConfig(root);
  const token = readConsoleToken(cfg, devPaths(root).stateDir);
  const base = `http://127.0.0.1:${Number(cfg.consolePort) || 3100}`;
  try {
    const status = await fetchJson(`${base}/api/status`, token, 2500, fetchImpl);
    if (status.status !== 200 || !status.body) return null;
    const pid = Number(status.body.pid);
    const startedAt = typeof status.body.startedAt === 'string' ? status.body.startedAt : '';
    if (!Number.isInteger(pid) && !startedAt) return null;
    return { pid: Number.isInteger(pid) ? pid : null, startedAt };
  } catch {
    return null;
  }
}

/**
 * 机器侧健康基线：桥接先起来，再经桥接看 DSH 是否正常。
 * - 若刚执行过重启且重启脚本退出码非 0：直接判失败；
 * - 若拿到了重启前的桥接 pid/startedAt：等待新进程接管，防止命中尚未退出的旧实例造成假阳性；
 * - DSH 判活同时校验 HTTP 200、`dshReady === true`、`presetAvailable !== false` 且无 `error`。
 */
export async function healthBaseline({
  waitReadyMs,
  previousBridge = null,
  restartPerformed = false,
  restartExitCode = 0,
  root = ROOT,
  fetchImpl = fetch,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const cfg = loadConfig(root);
  const token = readConsoleToken(cfg, devPaths(root).stateDir);
  const base = `http://127.0.0.1:${Number(cfg.consolePort) || 3100}`;
  const startedAt = Date.now();
  if (restartPerformed && restartExitCode !== 0) {
    return {
      bridge: {
        url: `${base}/api/status`,
        ok: false,
        error: `重启脚本未成功退出（exit ${restartExitCode ?? 'null'}）`,
      },
      dsh: null,
      ok: false,
      waitedMs: 0,
      checkedAt: new Date().toISOString(),
    };
  }

  const deadline = startedAt + Math.max(5_000, Number(waitReadyMs) || 60_000);
  let last = { bridge: { reachable: false, ok: false }, dsh: null };
  for (;;) {
    try {
      const status = await fetchJson(`${base}/api/status`, token, 5000, fetchImpl);
      const body = status.body ?? {};
      const currentPid = Number.isInteger(Number(body.pid)) ? Number(body.pid) : null;
      const currentStartedAt = typeof body.startedAt === 'string' ? body.startedAt : '';
      const sameOldInstance = Boolean(
        restartPerformed && previousBridge && (
          (previousBridge.pid && currentPid && previousBridge.pid === currentPid)
          || (previousBridge.startedAt && currentStartedAt && previousBridge.startedAt === currentStartedAt)
        ),
      );
      last.bridge = {
        url: `${base}/api/status`,
        httpStatus: status.status,
        ok: status.status === 200 && body.runtime === 'autonomous' && !sameOldInstance,
        pid: currentPid,
        startedAt: currentStartedAt || null,
        dshReady: body.dshReady === true,
        qqBackend: body.qqBackend ?? null,
        qqConnected: body.qqHealth?.connected ?? null,
        ...(sameOldInstance ? { error: '仍命中重启前的旧桥接实例，等待新进程接管' } : {}),
      };
      if (last.bridge.ok) {
        try {
          const detail = await fetchJson(`${base}/api/console/desktop-agent`, token, 8000, fetchImpl);
          const info = detail.body ?? {};
          const dshReadyOk = detail.status === 200
            && info.dshReady === true
            && info.presetAvailable !== false
            && !info.error;
          last.dsh = {
            url: `${base}/api/console/desktop-agent`,
            httpStatus: detail.status,
            ready: dshReadyOk,
            dshReady: info.dshReady === true,
            presetAvailable: info.presetAvailable ?? null,
            sessionId: info.sessionId ?? null,
            found: info.found === true,
            running: info.running === true,
            lifecycle: info.lifecycle ?? null,
            error: info.error ?? (detail.status !== 200 ? `HTTP ${detail.status}` : (info.presetAvailable === false ? 'desktop-agent preset 不可用' : null)),
          };
        } catch (error) {
          last.dsh = { ready: false, error: String(error?.message ?? error) };
        }
        if (last.dsh?.ready === true || Date.now() >= deadline) break;
      }
    } catch (error) {
      last.bridge = { url: `${base}/api/status`, reachable: false, ok: false, error: String(error?.message ?? error) };
    }
    if (Date.now() >= deadline) break;
    await sleepImpl(2000);
  }
  const ok = last.bridge?.ok === true && last.dsh?.ready === true;
  return { ...last, ok, waitedMs: Date.now() - startedAt, checkedAt: new Date().toISOString() };
}

export function describeHealth(health) {
  if (!health) return '(未执行健康检查)';
  const bridge = health.bridge ?? {};
  const dsh = health.dsh ?? {};
  return [
    `桥接：${bridge.ok ? '正常' : '异常'}（${bridge.url ?? '?'}，HTTP ${bridge.httpStatus ?? 'n/a'}，pid=${bridge.pid ?? 'n/a'}，dshReady=${bridge.dshReady ?? 'n/a'}，QQ=${bridge.qqConnected ?? 'n/a'}）`,
    bridge.error ? `  bridge error: ${bridge.error}` : '',
    `DSH：${dsh.ready ? '正常' : '异常'}（HTTP ${dsh.httpStatus ?? 'n/a'}，presetAvailable=${dsh.presetAvailable ?? 'n/a'}，session=${dsh.sessionId ?? 'n/a'}，found=${dsh.found ?? 'n/a'}，running=${dsh.running ?? 'n/a'}，lifecycle=${dsh.lifecycle ?? 'n/a'}）`,
    dsh.error ? `  dsh error: ${dsh.error}` : '',
    health.dshReloadNote ? `  提示：${health.dshReloadNote}` : '',
    `总判定：${health.ok ? '通过' : '未通过'}（等待 ${Math.round((health.waitedMs ?? 0) / 1000)}s）`,
  ].filter(Boolean).join('\n');
}

/** 离线校验：改动过的全部 JS/MJS 逐个 node --check；需要时校验 preset patch 与 npm test。 */
function runOfflineChecks(files, checks, root = ROOT) {
  if (checks.enabled === false) return { ok: true, text: '(已禁用)' };
  const outputs = [];
  let ok = true;
  const jsFiles = files.filter((file) => /\.(?:js|mjs)$/.test(file) && fs.existsSync(path.join(root, file)));
  for (const file of jsFiles) {
    const result = spawnSync(process.execPath, ['--check', path.join(root, file)], {
      cwd: root, encoding: 'utf8', timeout: 60000, windowsHide: true,
    });
    if (result.status !== 0) {
      ok = false;
      outputs.push(`✗ node --check ${file}\n${String(result.stderr ?? '').slice(-600)}`);
    } else {
      outputs.push(`✓ node --check ${file}`);
    }
  }
  if (touchesDshPresetOrPlugin(files)) {
    const result = spawnSync(process.execPath, ['scripts/build-agent-preset-patches.mjs', '--check'], {
      cwd: root, encoding: 'utf8', timeout: 120000, windowsHide: true,
    });
    if (result.status !== 0) {
      ok = false;
      outputs.push(`✗ preset patch 未与源同步\n${String(result.stdout ?? '').slice(-600)}${String(result.stderr ?? '').slice(-600)}`);
    } else {
      outputs.push('✓ preset patch 与源一致');
    }
  }
  if (checks.npmTest === true) {
    const result = spawnSync('npm', ['test'], {
      cwd: root, encoding: 'utf8', timeout: Number(checks.timeoutMs) || 600000, shell: true, windowsHide: true,
    });
    if (result.status !== 0) {
      ok = false;
      const combined = [String(result.stdout ?? '').slice(-1500), String(result.stderr ?? '').slice(-1500)].filter(Boolean).join('\n');
      outputs.push(`✗ npm test\n${combined}`);
    } else {
      outputs.push('✓ npm test 通过');
    }
  }
  return { ok, text: outputs.join('\n') || '(没有需要校验的文件)' };
}

export function restartBridge(restart, root = ROOT) {
  const script = path.join(root, String(restart.script || 'restart.bat'));
  if (!fs.existsSync(script)) return { performed: false, error: `重启脚本不存在：${script}` };
  const result = spawnSync('cmd.exe', ['/c', script], {
    cwd: root,
    encoding: 'utf8',
    timeout: Number(restart.timeoutMs) || 120000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, QQ_BRIDGE_NONINTERACTIVE: '1' },
    windowsHide: true,
  });
  return {
    performed: true,
    script: path.relative(root, script).replace(/\\/g, '/'),
    exitCode: result.status,
    signal: result.signal ?? null,
    timedOut: result.error?.code === 'ETIMEDOUT',
    ...(result.error ? { error: String(result.error.message ?? result.error) } : {}),
    stdout: String(result.stdout ?? '').slice(-4000),
    stderr: String(result.stderr ?? '').slice(-4000),
  };
}

export function extractJsonVerdict(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1] : raw;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    if (typeof parsed !== 'object' || parsed === null) return null;
    return {
      passed: parsed.passed === true,
      summary: typeof parsed.summary === 'string' ? parsed.summary.slice(0, 500) : '',
      reasons: Array.isArray(parsed.reasons) ? parsed.reasons.filter((item) => typeof item === 'string').slice(0, 20) : [],
      risks: Array.isArray(parsed.risks) ? parsed.risks.filter((item) => typeof item === 'string').slice(0, 20) : [],
      followUp: Array.isArray(parsed.followUp) ? parsed.followUp.filter((item) => typeof item === 'string').slice(0, 20) : [],
    };
  } catch {
    return null;
  }
}

/**
 * 失败回滚：
 *   - 任务开始前就脏的文件：按 preBackups 恢复到任务前原样，绝不 `git checkout` 抹掉号主改动；
 *   - 本次新改的跟踪文件：批量 `git checkout --`；
 *   - 本次新增的未跟踪文件：用 `rmSync(..., { force: true, recursive: true })` 清理。
 */
export function revertChangedFiles(files, { preDirty = new Map(), preBackups = new Map(), root = ROOT } = {}) {
  const reverted = [];
  const skippedPreDirty = [];
  const freshFiles = [];

  for (const file of files) {
    if (!preDirty.has(file)) {
      freshFiles.push(file);
      continue;
    }
    const backup = preBackups.get(file);
    if (!backup || backup.tooLarge) {
      skippedPreDirty.push(file);
      continue;
    }
    const abs = path.join(root, file);
    try {
      if (backup.existed) {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, backup.content);
      } else {
        fs.rmSync(abs, { force: true, recursive: true });
      }
      reverted.push(file);
    } catch {
      skippedPreDirty.push(file);
    }
  }

  if (freshFiles.length) {
    const trackedSet = gitTrackedSet(freshFiles, root);
    const tracked = freshFiles.filter((file) => trackedSet.has(file));
    const untracked = freshFiles.filter((file) => !trackedSet.has(file));
    if (tracked.length) {
      const result = spawnSync('git', ['checkout', '--', ...tracked], {
        cwd: root, encoding: 'utf8', timeout: 60000, windowsHide: true,
      });
      if (result.status === 0) reverted.push(...tracked);
    }
    for (const file of untracked) {
      try {
        fs.rmSync(path.join(root, file), { force: true, recursive: true });
        reverted.push(file);
      } catch {}
    }
  }
  return { reverted, skippedPreDirty };
}

/** 执行一条任务：改代码 → 采集改动 → 离线校验 → 按需重启与健康基线 → 只读复核与硬门禁。 */
export async function executeTask(task, config, deps = {}) {
  const root = deps.root ?? ROOT;
  const paths = devPaths(root);
  const gitFn = deps.git ?? ((args) => runGit(args, root));
  const snapshotDirtyFn = deps.snapshotDirty ?? (() => snapshotDirty(root));
  const changedSinceFn = deps.changedSince ?? ((snap) => changedSince(snap, root));
  const gitTrackedSetFn = deps.gitTrackedSet ?? ((files) => gitTrackedSet(files, root));
  const backupPreDirtyFn = deps.backupPreDirtyFiles ?? ((snap) => backupPreDirtyFiles(snap, root));
  const revertFn = deps.revertChangedFiles ?? ((files, opts) => revertChangedFiles(files, { ...opts, root }));
  const runOpencodeFn = deps.runOpencode ?? runOpencode;
  const runChecksFn = deps.runOfflineChecks ?? ((files, checks) => runOfflineChecks(files, checks, root));
  const restartFn = deps.restartBridge ?? ((restart) => restartBridge(restart, root));
  const probeBridgeFn = deps.probeCurrentBridge ?? (() => probeCurrentBridge({ root }));
  const healthFn = deps.healthBaseline ?? ((opts) => healthBaseline({ ...opts, root }));
  const logFn = deps.log ?? ((msg) => log(msg, paths.logs));

  const startedAt = new Date();
  const cli = resolveOpencodeCli(config.worker.opencodeCli);
  const model = String(task.model || config.worker.model || '');
  // 思考档按模型归属：任务换了模型却没指定档时，不继承配置里给旧模型选的档
  // （opencode 会报 Variant unavailable），交给新模型自己的默认档；模型留空时不带思考档。
  const inheritedVariant = !task.model || task.model === config.worker.model ? config.worker.variant : '';
  const variant = model ? String(task.variant || inheritedVariant || '') : '';
  const modelSpec = buildOpencodeModelSpec({ model, variant });
  const taskLogFile = path.join(paths.logs, `${task.id}.log`);

  const result = {
    id: task.id,
    title: task.title,
    status: 'failed',
    startedAt: startedAt.toISOString(),
    worker: `pid-${process.pid}`,
    opencode: { cli, model, variant, sessionId: '' },
    changes: { files: [], gitStat: '', patchPath: '', prePatchPath: '' },
    checks: { ok: false, text: '' },
    restart: { performed: false },
    health: null,
    verdict: { passed: false, source: 'baseline', summary: '', reasons: [], risks: [], followUp: [] },
    logs: '',
    thought: '',
    error: '',
  };

  // 先给「任务开始前就存在的未提交改动」拍快照并备份内容：它们不算本次任务产物，回滚也不会误删。
  const preDirty = snapshotDirtyFn();
  const preBackups = backupPreDirtyFn(preDirty);
  result.changes.dirtyBefore = [...preDirty.keys()].slice(0, 50);

  const preStat = gitFn(['diff', 'HEAD', '--stat']);
  const prePatchText = String(gitFn(['diff', 'HEAD']).stdout ?? '');
  if (prePatchText.trim()) {
    try {
      fs.mkdirSync(paths.patches, { recursive: true });
      const prePatchAbs = path.join(paths.patches, `${task.id}.pre.patch`);
      fs.writeFileSync(prePatchAbs, prePatchText, 'utf8');
      result.changes.prePatchPath = path.relative(root, prePatchAbs).replace(/\\/g, '/');
    } catch {}
  }
  result.changes.preGitStat = String(preStat.stdout ?? '').slice(-4000);

  // 阶段 1：让 opencode 按 plan 改代码。
  const prompt = renderTaskPrompt(task, { root });
  logFn(`${task.id} 开始执行：${task.title}（${modelSpec || 'opencode 默认模型'}）`);
  const run = await runOpencodeFn({
    cli,
    prompt,
    model: modelSpec,
    agent: config.worker.agent,
    autoApprove: config.worker.autoApprove !== false,
    timeoutMs: config.worker.timeoutMs,
    logFile: taskLogFile,
    logSection: 'stage1',
    promptFile: path.join(paths.logs, `${task.id}.stage1.prompt.md`),
    root,
  });
  result.opencode.sessionId = run.sessionId || '';
  result.opencode.exitCode = run.exitCode;
  result.opencode.durationMs = run.durationMs;
  result.opencode.timedOut = run.timedOut === true;
  result.opencode.cost = Number(run.cost) || 0;
  result.opencode.tokens = {
    input: Number(run.tokens?.input) || 0,
    output: Number(run.tokens?.output) || 0,
  };
  result.logs = String(run.stdout ?? '').slice(-40000);
  result.thought = String(run.text ?? '').slice(-20000);

  const stage1Failed = run.exitCode !== 0 || (Array.isArray(run.errors) && run.errors.length > 0);
  if (stage1Failed) {
    result.error = `opencode 执行未成功：${(run.errors ?? []).join('; ') || `exit ${run.exitCode}`}`;
  }

  // 阶段 2：采集改动（只算本次任务真正动过的文件，diff 也只限定在这些文件上）。
  let files = changedSinceFn(preDirty);
  const captureDiffSummary = (changedFiles) => {
    result.changes.files = changedFiles;
    const trackedSet = gitTrackedSetFn(changedFiles);
    const tracked = changedFiles.filter((file) => trackedSet.has(file));
    const untracked = changedFiles.filter((file) => !trackedSet.has(file));
    const scope = tracked.length ? ['--', ...tracked] : [];
    result.changes.gitStat = tracked.length
      ? String(gitFn(['diff', 'HEAD', '--stat', ...scope]).stdout ?? '').slice(-8000)
      : '';
    try {
      const patch = tracked.length ? String(gitFn(['diff', 'HEAD', ...scope]).stdout ?? '') : '';
      if (patch.trim()) {
        fs.mkdirSync(paths.patches, { recursive: true });
        const patchAbs = path.join(paths.patches, `${task.id}.patch`);
        fs.writeFileSync(patchAbs, patch, 'utf8');
        result.changes.patchPath = path.relative(root, patchAbs).replace(/\\/g, '/');
      }
    } catch {}
    if (untracked.length) {
      result.changes.untracked = untracked.slice(0, 50);
      result.changes.gitStat = `${result.changes.gitStat}${result.changes.gitStat ? '\n' : ''}（新增未跟踪文件 ${untracked.length} 个：${untracked.slice(0, 10).join(', ')}${untracked.length > 10 ? ' …' : ''}）`;
    }
  };
  captureDiffSummary(files);

  if (!files.length && !result.error) {
    result.error = 'opencode 执行结束但仓库没有任何改动';
  }

  // 阶段 3：离线校验。
  let checks = runChecksFn(files, config.checks);
  result.checks = { ok: checks.ok, text: String(checks.text ?? '').slice(-8000) };
  if (!checks.ok && !result.error) result.error = '离线校验未通过';

  // 阶段 4：重启 + 健康基线。
  // 离线校验未通过时禁止执行重启，以免把正常运行的桥接杀掉并拖入重启循环。
  const shouldRestart = config.restart.enabled !== false
    && task.restart !== false
    && (task.restart === true || needsRestart(files));
  if (shouldRestart && !checks.ok) {
    result.restart = { performed: false, skippedReason: '离线校验未通过，跳过重启以免破坏运行中的桥接' };
    logFn(`${task.id} 离线校验未通过，跳过重启。`);
    result.health = await healthFn({ waitReadyMs: 15000 });
  } else if (shouldRestart) {
    const previousBridge = await probeBridgeFn();
    result.restart = restartFn(config.restart);
    logFn(`${task.id} 已执行重启：${result.restart.performed ? `exit ${result.restart.exitCode}` : result.restart.error}`);
    result.health = await healthFn({
      waitReadyMs: config.restart.waitReadyMs,
      previousBridge,
      restartPerformed: result.restart.performed === true,
      restartExitCode: result.restart.exitCode,
    });
  } else {
    result.health = await healthFn({ waitReadyMs: 20000 });
  }
  if (result.health && touchesDshPresetOrPlugin(files)) {
    result.health.dshReloadNote = '本次改动涉及 preset/插件，restart.bat 仅重启桥接不重启 DSH；需重启 DSH 后用 check-agent-tool-surface.mjs 确认生效';
  }

  // 阶段 5：只读复核（同 session 续问），并检测复核轮是否越界修改了仓库文件。
  const preVerdictDirty = snapshotDirtyFn();
  const evidence = {
    diffStat: result.changes.gitStat,
    checks: result.checks.text,
    health: describeHealth(result.health),
  };
  let unexpectedVerdictEdits = [];
  if (result.opencode.sessionId) {
    const verdictRun = await runOpencodeFn({
      cli,
      prompt: renderVerdictPrompt(task, evidence),
      sessionId: result.opencode.sessionId,
      model: modelSpec,
      agent: config.worker.agent,
      autoApprove: config.worker.autoApprove !== false,
      timeoutMs: Math.min(Number(config.worker.timeoutMs) || 600000, 900000),
      logFile: taskLogFile,
      logSection: 'stage5-verdict',
      promptFile: path.join(paths.logs, `${task.id}.stage5.prompt.md`),
      root,
    });
    result.opencode.verdictSessionId = verdictRun.sessionId || result.opencode.sessionId;
    result.opencode.verdictDurationMs = verdictRun.durationMs;
    result.opencode.verdictCost = Number(verdictRun.cost) || 0;
    result.opencode.cost = Number((result.opencode.cost + result.opencode.verdictCost).toFixed(8));
    result.opencode.tokens = {
      input: result.opencode.tokens.input + (Number(verdictRun.tokens?.input) || 0),
      output: result.opencode.tokens.output + (Number(verdictRun.tokens?.output) || 0),
    };
    const rawVerdict = String(verdictRun.text ?? '').slice(-4000);
    const parsed = extractJsonVerdict(verdictRun.text);
    if (parsed) {
      result.verdict = { ...parsed, source: 'opencode', raw: rawVerdict };
    } else {
      result.verdict = {
        passed: false,
        source: 'baseline',
        summary: 'opencode 未给出可解析的判定；即使健康基线正常也不自动算通过，请人工或主会话复核',
        reasons: verdictRun.errors ?? [],
        risks: [],
        followUp: [],
        raw: rawVerdict,
      };
    }

    unexpectedVerdictEdits = changedSinceFn(preVerdictDirty);
    if (unexpectedVerdictEdits.length) {
      files = [...new Set([...files, ...unexpectedVerdictEdits])].sort().slice(0, 200);
      captureDiffSummary(files);
      checks = runChecksFn(files, config.checks);
      result.checks = { ok: checks.ok, text: String(checks.text ?? '').slice(-8000) };
      result.changes.unexpectedVerdictEdits = unexpectedVerdictEdits;
    }
  } else {
    result.verdict = {
      passed: false,
      source: 'baseline',
      summary: '没有 opencode 会话可供复核；即使健康基线正常也不自动算通过，请人工或主会话复核',
      reasons: [],
      risks: [],
      followUp: [],
    };
  }

  // 硬门禁兜底：离线校验失败、阶段 1 报错、复核轮越界改文件、健康基线未通过，一律覆盖为失败。
  const hardGateReasons = [];
  if (stage1Failed) hardGateReasons.push(result.error || 'opencode 执行阶段未正常退出');
  if (!result.checks?.ok) hardGateReasons.push('离线校验未通过');
  if (unexpectedVerdictEdits.length) {
    hardGateReasons.push(`复核阶段意外修改了 ${unexpectedVerdictEdits.length} 个文件（${unexpectedVerdictEdits.slice(0, 5).join(', ')}），未经重启与健康基线验证`);
  }
  if (result.health?.ok !== true) hardGateReasons.push('机器侧健康基线未通过：桥接或 DSH 没有正常起来');

  if (result.verdict.passed && hardGateReasons.length) {
    result.verdict = {
      ...result.verdict,
      passed: false,
      reasons: [...(result.verdict.reasons ?? []), ...hardGateReasons],
      summary: `${result.verdict.summary ? `${result.verdict.summary}；` : ''}但硬门禁未通过（${hardGateReasons[0]}）`,
    };
  }
  if (!result.error && hardGateReasons.length) {
    result.error = hardGateReasons[0];
  }

  result.finishedAt = new Date().toISOString();
  result.durationMs = Date.now() - startedAt.getTime();
  result.status = result.verdict.passed === true ? 'success' : 'failed';

  // 失败且开启了自动回滚：把本次改动安全还原（保留号主原有脏文件改动）。
  if (result.status === 'failed' && config.rollback.auto === true && files.length) {
    const outcome = revertFn(files, { preDirty, preBackups });
    result.rollback = { performed: true, ...outcome };
    logFn(`${result.id} 已自动回滚 ${outcome.reverted.length} 个文件${outcome.skippedPreDirty.length ? `（跳过未备份的预脏文件 ${outcome.skippedPreDirty.length} 个）` : ''}`);
  }

  return result;
}

function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {}
}

function readLockJsonWithRetry(lockFile, attempts = 3) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      const text = fs.readFileSync(lockFile, 'utf8');
      if (!text.trim()) throw new Error('empty lock');
      return { ok: true, value: JSON.parse(text) };
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: false, missing: true };
      if (i + 1 < attempts) sleepSync(40 * (i + 1));
    }
  }
  let fresh = false;
  try {
    const stat = fs.statSync(lockFile);
    fresh = Date.now() - stat.mtimeMs < 15_000;
  } catch {}
  return { ok: false, missing: false, fresh };
}

/** 单实例锁：先 `wx` 原子抢占，残留死锁先清理再循环用 `wx` 竞争，消除并发覆写竞态。 */
export function acquireWorkerLock(lockFile = PATHS.workerLock, { pid = process.pid, startedAt = workerStartedAt } = {}) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const lock = { pid, startedAt, heartbeatAt: new Date().toISOString() };
  const body = JSON.stringify(lock) + '\n';

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      try { fs.writeSync(fd, body); } finally { fs.closeSync(fd); }
      return { ok: true, lock };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }

    const inspected = readLockJsonWithRetry(lockFile);
    if (inspected.missing) continue;
    if (inspected.ok) {
      const holder = Number(inspected.value?.pid);
      if (holder === pid) return { ok: true, lock };
      if (isPidAlive(holder)) return { ok: false, pid: holder };
    } else if (inspected.fresh) {
      // 另一个活 worker 可能正在初始化锁文件，短等重试而不是直接抢锁。
      sleepSync(80);
      continue;
    }

    try { fs.unlinkSync(lockFile); } catch {}
  }

  const finalCheck = readLockJsonWithRetry(lockFile, 1);
  return { ok: false, pid: Number(finalCheck.value?.pid) || null };
}

/** 原子续期心跳，避免读锁方撞上截断空文件误判死锁。 */
export function touchWorkerLock(lockFile = PATHS.workerLock, { pid = process.pid, startedAt = workerStartedAt } = {}) {
  try {
    const lock = { pid, startedAt, heartbeatAt: new Date().toISOString() };
    atomicWriteJson(lockFile, lock);
  } catch {}
}

export function releaseWorkerLock(lockFile = PATHS.workerLock, { pid = process.pid } = {}) {
  try {
    const raw = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (Number(raw?.pid) === pid) fs.unlinkSync(lockFile);
  } catch {}
}

const workerStartedAt = new Date().toISOString();
let stopping = false;

function handleShutdownSignal(signal) {
  if (stopping) return;
  stopping = true;
  log(`收到 ${signal}，正在终止当前子任务并退出…`);
  killProcessTree(activeChild);
  activeChild = null;
  if (activeTaskId) {
    const reason = `dev worker 收到 ${signal} 中断，任务未完成`;
    try {
      if (!readResult(ROOT, activeTaskId)) {
        writeResult(ROOT, {
          id: activeTaskId,
          title: activeTaskTitle,
          status: 'failed',
          startedAt: workerStartedAt,
          finishedAt: new Date().toISOString(),
          error: reason,
          verdict: { passed: false, source: 'baseline', summary: reason, reasons: [reason], risks: [], followUp: [] },
        });
      }
      finishTask(ROOT, activeTaskId, 'failed', { resultStatus: 'failed', error: reason });
      appendAudit(ROOT, { actor: 'dev-worker', action: 'interrupt', id: activeTaskId, signal });
    } catch {}
    activeTaskId = '';
  }
  releaseWorkerLock();
  process.exit(0);
}

async function main() {
  const initialConfig = resolveConfig();
  if (!initialConfig.enabled) {
    log('devAgent.enabled=false，dev worker 不启动。');
    return;
  }
  const lock = acquireWorkerLock();
  if (!lock.ok) {
    log(`已有 dev worker 在运行（pid ${lock.pid ?? 'unknown'}），本实例退出。`);
    return;
  }
  process.on('exit', () => releaseWorkerLock());
  process.on('SIGINT', () => handleShutdownSignal('SIGINT'));
  process.on('SIGTERM', () => handleShutdownSignal('SIGTERM'));

  // 启动时回收上一次异常崩溃遗留的 running 任务，避免永久占坑与去重死锁。
  try {
    const recovered = recoverStaleRunningTasks(ROOT);
    if (recovered.length) {
      log(`启动回收 ${recovered.length} 条异常中断的 running 任务：${recovered.join(', ')}`);
    }
  } catch (error) {
    log(`启动回收 running 任务失败：${error?.message ?? error}`);
  }

  log(`dev worker 启动（pid ${process.pid}），轮询 ${initialConfig.worker.pollMs}ms，模型 ${initialConfig.worker.model || '(opencode 默认)'}${initialConfig.worker.variant ? '#' + initialConfig.worker.variant : ''}`);
  try { pruneResults(ROOT, { retentionDays: initialConfig.retentionDays }); } catch {}

  let lastPrune = Date.now();
  while (!stopping) {
    const loopConfig = resolveConfig();
    if (!loopConfig.enabled) {
      log('devAgent.enabled 已切换为 false，dev worker 停止消费并正常退出。');
      break;
    }
    touchWorkerLock();
    let worked = false;
    try {
      const queue = pendingTasks(ROOT);
      if (queue.length) {
        const task = claimTask(ROOT, queue[0].id);
        if (task) {
          worked = true;
          activeTaskId = task.id;
          activeTaskTitle = task.title;
          appendAudit(ROOT, { actor: 'dev-worker', action: 'start', id: task.id });
          const heartbeat = setInterval(() => touchWorkerLock(), 10_000);
          heartbeat.unref?.();
          let result;
          try {
            result = await executeTask(task, resolveConfig());
          } catch (error) {
            result = {
              id: task.id,
              title: task.title,
              status: 'failed',
              startedAt: new Date().toISOString(),
              finishedAt: new Date().toISOString(),
              error: String(error?.stack ?? error).slice(-4000),
              verdict: { passed: false, source: 'baseline', summary: '执行过程抛错', reasons: [], risks: [], followUp: [] },
            };
          } finally {
            clearInterval(heartbeat);
          }
          writeResult(ROOT, result);
          finishTask(ROOT, task.id, result.status === 'success' ? 'done' : 'failed', {
            resultStatus: result.status,
            error: result.error ?? '',
          });
          activeTaskId = '';
          activeTaskTitle = '';
          appendAudit(ROOT, {
            actor: 'dev-worker',
            action: 'finish',
            id: task.id,
            status: result.status,
            passed: result.verdict?.passed === true,
            files: result.changes?.files?.length ?? 0,
          });
          log(`${task.id} 结束：${result.status}（判定来源 ${result.verdict?.source ?? 'n/a'}）`);
        }
      }
      if (Date.now() - lastPrune > 6 * 60 * 60 * 1000) {
        lastPrune = Date.now();
        pruneResults(ROOT, { retentionDays: loopConfig.retentionDays });
      }
    } catch (error) {
      log(`轮询异常：${error?.message ?? error}`);
    }
    if (worked) continue;
    await new Promise((resolve) => setTimeout(resolve, Math.max(1000, Number(loopConfig.worker.pollMs) || 3000)));
  }
  releaseWorkerLock();
}

/** 只有被直接执行时才运行常驻循环；被测试 import 时不会抢占 worker 锁或改队列。 */
const IS_DIRECT_RUN = (() => {
  try {
    const entry = process.argv[1] ? fs.realpathSync(path.resolve(process.argv[1])) : '';
    return entry.toLowerCase() === fs.realpathSync(fileURLToPath(import.meta.url)).toLowerCase();
  } catch {
    return false;
  }
})();

if (IS_DIRECT_RUN) {
  main().catch((error) => {
    log(`dev worker 退出：${error?.stack ?? error}`);
    releaseWorkerLock();
    process.exitCode = 1;
  });
}
