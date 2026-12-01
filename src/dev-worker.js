#!/usr/bin/env node
// 独立的编程子服务（dev worker）。
//
// 存在意义：主会话（数字角色）可以读代码、写 plan，但不自己改自己 —— 一旦改坏，
// 主会话就没有下一个回合来修。于是把「改代码 → 跑校验 → 重启桥接/DSH → 判断是否正常」
// 交给这个独立常驻进程：
//   - 它只依赖文件系统队列（state/dev-tasks），DSH 或桥接重启都不影响它继续消费；
//   - 它直接调用本机 opencode CLI（不经过 dsh-opencode-go，那个插件只是给 DSH 提供模型路由）；
//   - 重启后先做机器侧健康基线（桥接是否起来 → 经桥接看 DSH 是否正常），
//     再让 opencode 侧大模型基于客观证据做最终判定；模型不吭声时由基线兜底。
//
// 用法：node src/dev-worker.js   （或双击 dev-worker.bat）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  appendAudit,
  claimTask,
  devPaths,
  finishTask,
  listTasks,
  pendingTasks,
  pruneResults,
  readResult,
  readTask,
  renderTaskPrompt,
  renderVerdictPrompt,
  writeResult,
} from './dev-tasks.js';
import { DEFAULT_DEV_MODEL, buildOpencodeModelSpec, resolveOpencodeCli } from './dev-models.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PATHS = devPaths(ROOT);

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
    maxAttempts: 1,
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

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  try {
    fs.mkdirSync(PATHS.logs, { recursive: true });
    fs.appendFileSync(path.join(PATHS.logs, 'worker.log'), line + '\n', 'utf8');
  } catch {}
  console.log(line);
}

function loadConfig() {
  try {
    let text = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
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

function resolveConfig() {
  const cfg = loadConfig();
  const raw = cfg.devAgent && typeof cfg.devAgent === 'object' ? cfg.devAgent : {};
  return {
    enabled: raw.enabled !== false,
    worker: mergeSection(DEFAULTS.worker, raw.worker),
    restart: mergeSection(DEFAULTS.restart, raw.restart),
    checks: mergeSection(DEFAULTS.checks, raw.checks),
    rollback: mergeSection(DEFAULTS.rollback, raw.rollback),
    retentionDays: Number(raw.retentionDays ?? DEFAULTS.retentionDays),
  };
}

function readConsoleToken(cfg) {
  const configured = String(cfg?.consoleToken ?? '').trim();
  if (/^[A-Za-z0-9_-]{16,128}$/.test(configured)) return configured;
  try {
    return fs.readFileSync(path.join(PATHS.stateDir, 'console-token'), 'utf8').trim();
  } catch {
    return '';
  }
}

function fetchJson(url, token, timeoutMs) {
  return fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
    headers: token ? { 'x-console-token': token } : {},
  }).then(async (response) => ({ status: response.status, body: await response.json().catch(() => null) }));
}

function git(args) {
  const result = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', timeout: 60000, windowsHide: true });
  return {
    ok: result.status === 0,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
  };
}

/**
 * 工作区脏文件的「内容指纹」快照。
 * 任务开始前就存在的未提交改动不是本次任务的产物：只按文件内容判断，
 * 免得把号主自己正在改的东西算进改动集、触发多余重启或错误回滚。
 */
export function snapshotDirty(root = ROOT) {
  const run = (args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 60000, windowsHide: true });
    return { ok: result.status === 0, stdout: String(result.stdout ?? '') };
  };
  const status = run(['status', '--porcelain']);
  const snapshot = new Map();
  if (!status.ok) return snapshot;
  for (const line of status.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const raw = line.slice(3).trim().replace(/^"|"$/g, '');
    const parts = raw.includes(' -> ') ? raw.split(' -> ') : [raw];
    for (const part of parts) {
      const rel = part.replace(/\\/g, '/');
      if (!rel || rel.startsWith('state/')) continue;
      snapshot.set(rel, fingerprint(path.join(root, rel)));
    }
  }
  return snapshot;
}

/** 文件内容哈希；目录取递归清单（名称+大小+修改时间），最多 500 项。 */
function fingerprint(abs) {
  try {
    const stat = fs.statSync(abs);
    if (!stat.isDirectory()) {
      return crypto.createHash('sha1').update(fs.readFileSync(abs)).digest('hex');
    }
    const entries = [];
    const walk = (dir, prefix) => {
      if (entries.length >= 500) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entries.length >= 500) return;
        const child = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(child, `${prefix}${entry.name}/`); continue; }
        try {
          const info = fs.statSync(child);
          entries.push(`${prefix}${entry.name}:${info.size}:${info.mtimeMs}`);
        } catch {}
      }
    };
    walk(abs, '');
    return `dir:${crypto.createHash('sha1').update(entries.sort().join('\n')).digest('hex')}`;
  } catch {
    return 'missing';
  }
}

/** 与快照比较，只返回本次任务真正新增或内容发生变化的文件。 */
export function changedSince(snapshot, root = ROOT) {
  const after = snapshotDirty(root);
  const changed = [];
  for (const [file, sig] of after) {
    if (snapshot.get(file) !== sig) changed.push(file);
  }
  return changed.sort().slice(0, 200);
}

export function needsRestart(files) {
  return files.some((file) => RUNTIME_TRIGGERS.some((re) => re.test(file)));
}

/** 解析 opencode `--format json` 的 JSONL 事件流。 */
export function parseOpencodeEvents(stdout) {
  const events = [];
  let sessionId = '';
  const texts = [];
  const errors = [];
  let cost = 0;
  let tokens = { input: 0, output: 0 };
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let event;
    try { event = JSON.parse(trimmed); } catch { continue; }
    events.push(event);
    if (typeof event.sessionID === 'string' && event.sessionID && !sessionId) sessionId = event.sessionID;
    if (event.type === 'text' && typeof event.part?.text === 'string') texts.push(event.part.text);
    if (event.type === 'error') errors.push(event.error?.message ?? event.error?.name ?? 'unknown error');
    if (event.type === 'step_finish') {
      if (Number.isFinite(event.part?.cost)) cost += Number(event.part.cost);
      const usage = event.part?.tokens ?? {};
      tokens = {
        input: tokens.input + (Number(usage.input) || 0),
        output: tokens.output + (Number(usage.output) || 0),
      };
    }
  }
  return { sessionId, text: texts.join('\n').trim(), errors, cost, tokens, eventCount: events.length };
}

/** opencode run 的参数（纯函数：模型/agent/续问都只是可选开关）。 */
export function buildOpencodeArgs({ prompt, sessionId, model, agent, autoApprove }) {
  const args = ['run', prompt, '--format', 'json'];
  if (sessionId) args.push('--session', sessionId);
  if (model) args.push('--model', model);
  if (agent) args.push('--agent', agent);
  if (autoApprove) args.push('--auto');
  return args;
}

/** 起一个 opencode 进程；超时整棵进程树杀掉，避免 worker 永久卡住。 */
function runOpencode({ cli, prompt, sessionId, model, agent, autoApprove, timeoutMs }) {
  const args = buildOpencodeArgs({ prompt, sessionId, model, agent, autoApprove });
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(cli, args, { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
        else child.kill('SIGKILL');
      } catch {}
      resolve({
        exitCode: null, timedOut: true, durationMs: Date.now() - startedAt, stdout, stderr,
        sessionId: '', text: '', errors: [`opencode 超时（${Math.round(timeoutMs / 1000)}s）`], cost: 0, tokens: { input: 0, output: 0 },
      });
    }, Math.max(30_000, Number(timeoutMs) || DEFAULTS.worker.timeoutMs));
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: null, timedOut: false, durationMs: Date.now() - startedAt, stdout, stderr: stderr + String(error?.message ?? error),
        sessionId: '', text: '', errors: [`无法启动 opencode：${error?.message ?? error}`], cost: 0, tokens: { input: 0, output: 0 },
      });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: code, timedOut: false, durationMs: Date.now() - startedAt, stdout, stderr, ...parseOpencodeEvents(stdout) });
    });
  });
}

/** 机器侧健康基线：桥接先起来，再经桥接看 DSH 是否正常。 */
export async function healthBaseline({ waitReadyMs }) {
  const cfg = loadConfig();
  const token = readConsoleToken(cfg);
  const base = `http://127.0.0.1:${Number(cfg.consolePort) || 3100}`;
  const deadline = Date.now() + Math.max(5_000, Number(waitReadyMs) || 60_000);
  const startedAt = Date.now();
  let last = { bridge: { reachable: false, ok: false }, dsh: null };
  for (;;) {
    try {
      const status = await fetchJson(`${base}/api/status`, token, 5000);
      const body = status.body ?? {};
      last.bridge = {
        url: `${base}/api/status`,
        httpStatus: status.status,
        ok: status.status === 200 && body.runtime === 'autonomous',
        dshReady: body.dshReady === true,
        qqBackend: body.qqBackend ?? null,
        qqConnected: body.qqHealth?.connected ?? null,
      };
      if (last.bridge.ok) {
        try {
          const detail = await fetchJson(`${base}/api/console/desktop-agent`, token, 8000);
          const info = detail.body ?? {};
          last.dsh = {
            url: `${base}/api/console/desktop-agent`,
            httpStatus: detail.status,
            ready: info.dshReady === true,
            sessionId: info.sessionId ?? null,
            found: info.found === true,
            running: info.running === true,
            lifecycle: info.lifecycle ?? null,
            error: info.error ?? null,
          };
        } catch (error) {
          last.dsh = { ready: false, error: String(error?.message ?? error) };
        }
        const dshOk = last.dsh?.ready === true;
        if (dshOk || Date.now() >= deadline) break;
      }
    } catch (error) {
      last.bridge = { url: `${base}/api/status`, reachable: false, ok: false, error: String(error?.message ?? error) };
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  const ok = last.bridge?.ok === true && last.dsh?.ready === true;
  return { ...last, ok, waitedMs: Date.now() - startedAt, checkedAt: new Date().toISOString() };
}

export function describeHealth(health) {
  if (!health) return '(未执行健康检查)';
  const bridge = health.bridge ?? {};
  const dsh = health.dsh ?? {};
  return [
    `桥接：${bridge.ok ? '正常' : '异常'}（${bridge.url ?? '?'}，HTTP ${bridge.httpStatus ?? 'n/a'}，dshReady=${bridge.dshReady ?? 'n/a'}，QQ=${bridge.qqConnected ?? 'n/a'}）`,
    bridge.error ? `  bridge error: ${bridge.error}` : '',
    `DSH：${dsh.ready ? '正常' : '异常'}（session=${dsh.sessionId ?? 'n/a'}，found=${dsh.found ?? 'n/a'}，running=${dsh.running ?? 'n/a'}，lifecycle=${dsh.lifecycle ?? 'n/a'}）`,
    dsh.error ? `  dsh error: ${dsh.error}` : '',
    `总判定：${health.ok ? '通过' : '未通过'}（等待 ${Math.round((health.waitedMs ?? 0) / 1000)}s）`,
  ].filter(Boolean).join('\n');
}

/** 离线校验：改动过的 JS 逐个 node --check；需要时再跑完整审计套件。 */
function runOfflineChecks(files, checks) {
  if (checks.enabled === false) return { ok: true, text: '(已禁用)' };
  const outputs = [];
  let ok = true;
  const jsFiles = files.filter((file) => /\.(?:js|mjs)$/.test(file) && fs.existsSync(path.join(ROOT, file)));
  for (const file of jsFiles.slice(0, 20)) {
    const result = spawnSync(process.execPath, ['--check', path.join(ROOT, file)], { cwd: ROOT, encoding: 'utf8', timeout: 60000, windowsHide: true });
    if (result.status !== 0) {
      ok = false;
      outputs.push(`✗ node --check ${file}\n${String(result.stderr ?? '').slice(-600)}`);
    } else {
      outputs.push(`✓ node --check ${file}`);
    }
  }
  if (files.some((file) => file.startsWith('dsh/agent-presets/') || file.startsWith('plugins/qq-agent-presets/'))) {
    const result = spawnSync(process.execPath, ['scripts/build-agent-preset-patches.mjs', '--check'], { cwd: ROOT, encoding: 'utf8', timeout: 120000, windowsHide: true });
    if (result.status !== 0) {
      ok = false;
      outputs.push(`✗ preset patch 未与源同步\n${String(result.stdout ?? '').slice(-600)}${String(result.stderr ?? '').slice(-600)}`);
    } else {
      outputs.push('✓ preset patch 与源一致');
    }
  }
  if (checks.npmTest === true) {
    const result = spawnSync('npm', ['test'], { cwd: ROOT, encoding: 'utf8', timeout: Number(checks.timeoutMs) || 600000, shell: true, windowsHide: true });
    if (result.status !== 0) {
      ok = false;
      outputs.push(`✗ npm test\n${String(result.stdout ?? '').slice(-1500)}`);
    } else {
      outputs.push('✓ npm test 通过');
    }
  }
  return { ok, text: outputs.join('\n') || '(没有需要校验的文件)' };
}

export function restartBridge(restart) {
  const script = path.join(ROOT, String(restart.script || 'restart.bat'));
  if (!fs.existsSync(script)) return { performed: false, error: `重启脚本不存在：${script}` };
  const result = spawnSync('cmd.exe', ['/c', script], {
    cwd: ROOT, encoding: 'utf8', timeout: Number(restart.timeoutMs) || 120000, windowsHide: true,
  });
  return {
    performed: true,
    script: path.relative(ROOT, script).replace(/\\/g, '/'),
    exitCode: result.status,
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

function writeTaskLog(id, content) {
  try {
    fs.mkdirSync(PATHS.logs, { recursive: true });
    fs.writeFileSync(path.join(PATHS.logs, `${id}.log`), String(content ?? ''), 'utf8');
  } catch {}
}

function revertChangedFiles(files) {
  const tracked = files.filter((file) => git(['ls-files', '--error-unmatch', file]).ok);
  const removed = files.filter((file) => !tracked.includes(file));
  const reverted = [];
  if (tracked.length) {
    const result = spawnSync('git', ['checkout', '--', ...tracked], { cwd: ROOT, encoding: 'utf8', timeout: 60000, windowsHide: true });
    if (result.status === 0) reverted.push(...tracked);
  }
  for (const file of removed) {
    try { fs.unlinkSync(path.join(ROOT, file)); reverted.push(file); } catch {}
  }
  return reverted;
}

/** 执行一条任务：改代码 → 校验 → 重启 → 健康基线 → 模型复核。 */
async function executeTask(task, config) {
  const startedAt = new Date();
  const cli = resolveOpencodeCli(config.worker.opencodeCli);
  const result = {
    id: task.id,
    title: task.title,
    status: 'failed',
    startedAt: startedAt.toISOString(),
    worker: `pid-${process.pid}`,
    opencode: { cli, model: config.worker.model || '', sessionId: '' },
    changes: { files: [], gitStat: '', patchPath: '', prePatchPath: '' },
    checks: { ok: false, text: '' },
    restart: { performed: false },
    health: null,
    verdict: { passed: false, source: 'baseline', summary: '', reasons: [], risks: [], followUp: [] },
    logs: '',
    thought: '',
    error: '',
  };

  // 先给「任务开始前就存在的未提交改动」拍快照：它们不算本次任务产物。
  const preDirty = snapshotDirty();
  result.changes.dirtyBefore = [...preDirty.keys()].slice(0, 50);

  const preStat = git(['diff', 'HEAD', '--stat']);
  try {
    fs.mkdirSync(PATHS.patches, { recursive: true });
    fs.writeFileSync(path.join(PATHS.patches, `${task.id}.pre.patch`), git(['diff', 'HEAD']).stdout, 'utf8');
  } catch {}
  result.changes.preGitStat = String(preStat.stdout ?? '').slice(-4000);

  // 阶段 1：让 opencode 按 plan 改代码。
  const prompt = renderTaskPrompt(task);
  // 单条任务可以指定模型（强一点的模型处理难改动），否则用配置里的默认模型。
  const model = String(task.model || config.worker.model || '');
  // 思考档按模型归属：任务换了模型却没指定档时，不继承配置里给旧模型选的档
  // （opencode 会报 Variant unavailable），交给新模型自己的默认档。
  const inheritedVariant = !task.model || task.model === config.worker.model ? config.worker.variant : '';
  const variant = String(task.variant || inheritedVariant || '');
  const modelSpec = buildOpencodeModelSpec({ model, variant });
  // 先算好模型/思考档再打日志：日志里能直接看出这一单是拿哪个模型、哪一档跑的。
  log(`${task.id} 开始执行：${task.title}（${modelSpec || 'opencode 默认模型'}）`);
  const run = await runOpencode({
    cli,
    prompt,
    model: modelSpec,
    agent: config.worker.agent,
    autoApprove: config.worker.autoApprove !== false,
    timeoutMs: config.worker.timeoutMs,
  });
  result.opencode.sessionId = run.sessionId || '';
  result.opencode.model = model;
  result.opencode.variant = variant;
  result.opencode.exitCode = run.exitCode;
  result.opencode.durationMs = run.durationMs;
  result.opencode.timedOut = run.timedOut === true;
  result.opencode.cost = run.cost;
  result.opencode.tokens = run.tokens;
  result.logs = String(run.stdout ?? '').slice(-40000);
  result.thought = String(run.text ?? '').slice(-20000);
  writeTaskLog(task.id, `=== prompt ===\n${prompt}\n\n=== stdout ===\n${run.stdout}\n\n=== stderr ===\n${run.stderr}\n`);

  if (run.exitCode !== 0 || run.errors.length) {
    result.error = `opencode 执行未成功：${run.errors.join('; ') || `exit ${run.exitCode}`}`;
  }

  // 阶段 2：采集改动（只算本次任务真正动过的文件，diff 也只限定在这些文件上）。
  const files = changedSince(preDirty);
  result.changes.files = files;
  const tracked = files.filter((file) => git(['ls-files', '--error-unmatch', file]).ok);
  const untracked = files.filter((file) => !tracked.includes(file));
  const scope = tracked.length ? ['--', ...tracked] : [];
  result.changes.gitStat = String(git(['diff', 'HEAD', '--stat', ...scope]).stdout ?? '').slice(-8000);
  try {
    const patch = tracked.length ? git(['diff', 'HEAD', ...scope]).stdout : '';
    if (patch.trim()) {
      fs.mkdirSync(PATHS.patches, { recursive: true });
      fs.writeFileSync(path.join(PATHS.patches, `${task.id}.patch`), patch, 'utf8');
      result.changes.patchPath = path.relative(ROOT, path.join(PATHS.patches, `${task.id}.patch`)).replace(/\\/g, '/');
    }
  } catch {}
  if (untracked.length) {
    result.changes.untracked = untracked.slice(0, 50);
    result.changes.gitStat = `${result.changes.gitStat}${result.changes.gitStat ? '\n' : ''}（新增未跟踪文件 ${untracked.length} 个：${untracked.slice(0, 10).join(', ')}${untracked.length > 10 ? ' …' : ''}）`;
  }

  if (!files.length && !result.error) {
    result.error = 'opencode 执行结束但仓库没有任何改动';
  }

  // 阶段 3：离线校验。
  const checks = runOfflineChecks(files, config.checks);
  result.checks = { ok: checks.ok, text: checks.text.slice(-8000) };
  if (!checks.ok && !result.error) result.error = '离线校验未通过';

  // 阶段 4：重启 + 健康基线（改到运行时代码就重启，plan 也可显式指定）。
  const shouldRestart = config.restart.enabled !== false
    && task.restart !== false
    && (task.restart === true || needsRestart(files));
  if (shouldRestart) {
    result.restart = restartBridge(config.restart);
    log(`${task.id} 已执行重启：${result.restart.performed ? `exit ${result.restart.exitCode}` : result.restart.error}`);
    result.health = await healthBaseline({ waitReadyMs: config.restart.waitReadyMs });
  } else {
    result.health = await healthBaseline({ waitReadyMs: 20000 });
  }

  // 阶段 5：让 opencode 侧大模型基于客观证据做最终判定（同 session 续问）。
  const evidence = {
    diffStat: result.changes.gitStat,
    checks: result.checks.text,
    health: describeHealth(result.health),
  };
  if (result.opencode.sessionId) {
    const verdictRun = await runOpencode({
      cli,
      prompt: renderVerdictPrompt(task, evidence),
      sessionId: result.opencode.sessionId,
      model: buildOpencodeModelSpec({
        model: result.opencode.model || config.worker.model,
        variant: result.opencode.variant || '',
      }),
      agent: config.worker.agent,
      autoApprove: config.worker.autoApprove !== false,
      timeoutMs: Math.min(Number(config.worker.timeoutMs) || 600000, 900000),
    });
    result.opencode.verdictSessionId = verdictRun.sessionId || result.opencode.sessionId;
    result.verdict.raw = String(verdictRun.text ?? '').slice(-4000);
    const parsed = extractJsonVerdict(verdictRun.text);
    if (parsed) {
      result.verdict = { ...parsed, source: 'opencode' };
    } else {
      result.verdict = {
        passed: false,
        source: 'baseline',
        summary: 'opencode 未给出可解析的判定，改用机器侧健康基线',
        reasons: verdictRun.errors,
        risks: [],
        followUp: [],
        raw: result.verdict.raw,
      };
    }
  } else {
    result.verdict = {
      passed: false,
      source: 'baseline',
      summary: '没有 opencode 会话可供复核，改用机器侧健康基线',
      reasons: [], risks: [], followUp: [],
    };
  }

  // 基线兜底：模型说通过但服务实际没起来，一律算失败（以免 opencode 撒手不管）。
  const healthOk = result.health?.ok === true;
  if (result.verdict.passed && !healthOk) {
    result.verdict = {
      ...result.verdict,
      passed: false,
      reasons: [...(result.verdict.reasons ?? []), '机器侧健康基线未通过：桥接或 DSH 没有正常起来'],
      summary: result.verdict.summary || '模型判定通过，但健康基线未通过',
    };
  }
  // 反过来：模型没判定但基线正常时，不自动算通过 —— 交给用户/主会话确认。

  result.finishedAt = new Date().toISOString();
  result.durationMs = Date.now() - startedAt.getTime();
  result.status = result.verdict.passed === true ? 'success' : 'failed';

  // 失败且开启了自动回滚：把本次改动还原，避免把环境留在半坏状态。
  if (result.status === 'failed' && config.rollback.auto === true && files.length) {
    const reverted = revertChangedFiles(files);
    result.rollback = { performed: true, reverted };
    log(`${result.id} 已自动回滚 ${reverted.length} 个文件`);
  }

  return result;
}

/** 单实例锁：已有存活 worker 时直接退出，避免两条任务同时改仓库。 */
function acquireWorkerLock() {
  fs.mkdirSync(PATHS.stateDir, { recursive: true });
  const lock = { pid: process.pid, startedAt: workerStartedAt, heartbeatAt: new Date().toISOString() };
  const body = JSON.stringify(lock) + '\n';
  // 先用 'wx' 抢占：两个 worker 同时启动时只有第一个能创建成功。
  try {
    const fd = fs.openSync(PATHS.workerLock, 'wx');
    try { fs.writeSync(fd, body); } finally { fs.closeSync(fd); }
    return { ok: true, lock };
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  // 锁已存在：上一个 worker 还活着就让位，否则视为残留锁接管。
  try {
    const raw = JSON.parse(fs.readFileSync(PATHS.workerLock, 'utf8'));
    const pid = Number(raw?.pid);
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        return { ok: false, pid };
      } catch {}
    }
  } catch {}
  fs.writeFileSync(PATHS.workerLock, body, 'utf8');
  return { ok: true, lock };
}

function touchWorkerLock() {
  try {
    const lock = { pid: process.pid, startedAt: workerStartedAt, heartbeatAt: new Date().toISOString() };
    fs.writeFileSync(PATHS.workerLock, JSON.stringify(lock) + '\n', 'utf8');
  } catch {}
}

function releaseWorkerLock() {
  try {
    const raw = JSON.parse(fs.readFileSync(PATHS.workerLock, 'utf8'));
    if (Number(raw?.pid) === process.pid) fs.unlinkSync(PATHS.workerLock);
  } catch {}
}

const workerStartedAt = new Date().toISOString();
let stopping = false;

async function main() {
  const config = resolveConfig();
  if (!config.enabled) {
    log('devAgent.enabled=false，dev worker 不启动。');
    return;
  }
  const lock = acquireWorkerLock();
  if (!lock.ok) {
    log(`已有 dev worker 在运行（pid ${lock.pid}），本实例退出。`);
    return;
  }
  process.on('exit', releaseWorkerLock);
  process.on('SIGINT', () => { stopping = true; releaseWorkerLock(); process.exit(0); });
  process.on('SIGTERM', () => { stopping = true; releaseWorkerLock(); process.exit(0); });

  log(`dev worker 启动（pid ${process.pid}），轮询 ${config.worker.pollMs}ms，模型 ${config.worker.model || '(opencode 默认)'}${config.worker.variant ? '#' + config.worker.variant : ''}`);
  try { pruneResults(ROOT, { retentionDays: config.retentionDays }); } catch {}

  let lastPrune = Date.now();
  while (!stopping) {
    touchWorkerLock();
    let worked = false;
    try {
      const queue = pendingTasks(ROOT);
      if (queue.length) {
        const task = claimTask(ROOT, queue[0].id);
        if (task) {
          worked = true;
          appendAudit(ROOT, { actor: 'dev-worker', action: 'start', id: task.id });
          let result;
          try {
            result = await executeTask(task, resolveConfig());
          } catch (error) {
            result = {
              id: task.id, title: task.title, status: 'failed',
              startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
              error: String(error?.stack ?? error).slice(-4000),
              verdict: { passed: false, source: 'baseline', summary: '执行过程抛错', reasons: [], risks: [], followUp: [] },
            };
          }
          writeResult(ROOT, result);
          finishTask(ROOT, task.id, result.status === 'success' ? 'done' : 'failed', {
            resultStatus: result.status,
            error: result.error ?? '',
          });
          appendAudit(ROOT, {
            actor: 'dev-worker', action: 'finish', id: task.id,
            status: result.status, passed: result.verdict?.passed === true, files: result.changes?.files?.length ?? 0,
          });
          log(`${task.id} 结束：${result.status}（判定来源 ${result.verdict?.source ?? 'n/a'}）`);
        }
      }
      if (Date.now() - lastPrune > 6 * 60 * 60 * 1000) {
        lastPrune = Date.now();
        pruneResults(ROOT, { retentionDays: config.retentionDays });
      }
    } catch (error) {
      log(`轮询异常：${error?.message ?? error}`);
    }
    if (worked) continue;
    await new Promise((resolve) => setTimeout(resolve, Math.max(1000, Number(config.worker.pollMs) || 3000)));
  }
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
