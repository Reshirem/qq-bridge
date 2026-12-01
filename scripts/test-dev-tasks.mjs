// 编程交接队列的纯函数回归：只碰临时目录，不启动 worker、不访问 DSH/桥接。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const mod = await import(pathToFileURL(path.join(ROOT, 'src', 'dev-tasks.js')).href);
const mcpDev = await import(pathToFileURL(path.join(ROOT, 'src', 'mcp-dev.js')).href);
const { bridgeHarness } = await import('./audit-bridge-harness.mjs');

const tempDirs = [];
function tmpRoot(prefix = 'qq-bridge-dev-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

const PLAN = ['# 目标', '给 preset 增加只读工具放行。', '', '## 步骤', '1. 改 x', '2. 跑 npm test'].join('\n');

test('提交任务会原子落盘，并把 plan 原样保存', () => {
  const root = tmpRoot();
  const { task, created } = mod.createTask(root, { title: '只读工具放行', planMarkdown: PLAN, contextFiles: ['./src/bridge.js', 'src/dev-tasks.js', '/etc/passwd', '../escape.js', 'a/../b.js'] });
  assert.equal(created, true);
  assert.equal(task.status, 'pending');
  assert.equal(task.priority, 50);
  assert.equal(task.planMarkdown, PLAN, 'plan 必须原样保存，不能裁剪或改写');
  assert.deepEqual(task.contextFiles, ['src/bridge.js', 'src/dev-tasks.js'], '只保留仓库内相对路径');
  const onDisk = JSON.parse(fs.readFileSync(path.join(mod.devPaths(root).tasks, `${task.id}.json`), 'utf8'));
  assert.equal(onDisk.id, task.id);
  assert.equal(onDisk.planMarkdown, PLAN);
});

test('缺少 plan / plan 过大 / prompt 过大都会被拒绝', () => {
  const root = tmpRoot();
  assert.throws(() => mod.createTask(root, { title: 'x' }), /planMarkdown/);
  assert.throws(() => mod.createTask(root, { planMarkdown: 'a'.repeat(64 * 1024 + 10) }), /planMarkdown 超过/);
  assert.throws(() => mod.createTask(root, { planMarkdown: 'b', prompt: 'c'.repeat(8 * 1024 + 10) }), /prompt 超过/);
  assert.equal(mod.listTasks(root, { limit: 5 }).length, 0, '被拒的提交不应留下任务文件');
});

test('同一份 plan 不会重复入队，只是复用在途任务', () => {
  const root = tmpRoot();
  const first = mod.createTask(root, { title: '同一件事', planMarkdown: PLAN });
  const second = mod.createTask(root, { title: '同一件事', planMarkdown: PLAN });
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.duplicateOf, first.task.id);
  assert.equal(mod.listTasks(root, { limit: 10 }).length, 1);
  // 换了 plan 就是另一件事。
  const third = mod.createTask(root, { title: '同一件事', planMarkdown: PLAN + '\n补充一句' });
  assert.equal(third.created, true);
});

test('待执行任务数有上限，避免把队列刷爆', () => {
  const root = tmpRoot();
  for (let i = 0; i < 3; i += 1) mod.createTask(root, { title: `任务 ${i}`, planMarkdown: `${PLAN}\n${i}` }, { maxActive: 3 });
  assert.throws(() => mod.createTask(root, { title: '第四条', planMarkdown: `${PLAN}\n第四条` }, { maxActive: 3 }), /上限/);
});

test('claim / finish / cancel 状态机只走一条合法路径', () => {
  const root = tmpRoot();
  const { task } = mod.createTask(root, { title: '状态机', planMarkdown: PLAN });
  const claimed = mod.claimTask(root, task.id);
  assert.equal(claimed.status, 'running');
  assert.equal(claimed.attempts, 1);
  assert.equal(mod.claimTask(root, task.id), null, 'running 的任务不能被再次抢占');
  assert.equal(mod.cancelTask(root, task.id).ok, false, 'running 的任务不能取消');

  mod.writeResult(root, { id: task.id, status: 'success', verdict: { passed: true, source: 'opencode', summary: 'ok' } });
  assert.equal(mod.readResult(root, task.id).verdict.passed, true);
  const finished = mod.finishTask(root, task.id, 'done', { resultStatus: 'success' });
  assert.equal(finished.status, 'done');
  assert.equal(mod.readTask(root, task.id).status, 'done');

  const pending = mod.createTask(root, { title: '可取消', planMarkdown: `${PLAN}\n可取消` }).task;
  assert.equal(mod.cancelTask(root, pending.id).ok, true);
  assert.equal(mod.readTask(root, pending.id).status, 'cancelled');
});

test('优先级高的先执行，同一优先级按创建时间', () => {
  const root = tmpRoot();
  const t1 = mod.createTask(root, { title: '低', planMarkdown: `${PLAN}\n低`, priority: 10 }, { now: new Date('2026-12-01T00:00:01Z') }).task;
  const t2 = mod.createTask(root, { title: '高', planMarkdown: `${PLAN}\n高`, priority: 90 }, { now: new Date('2026-12-01T00:00:02Z') }).task;
  const t3 = mod.createTask(root, { title: '中', planMarkdown: `${PLAN}\n中`, priority: 50 }, { now: new Date('2026-12-01T00:00:03Z') }).task;
  assert.deepEqual(mod.pendingTasks(root).map((task) => task.id), [t2.id, t3.id, t1.id]);
});

test('任务 id 非法时读写一律拒绝（防路径穿越）', () => {
  const root = tmpRoot();
  assert.equal(mod.readTask(root, '../config'), null);
  assert.equal(mod.readTask(root, 'not an id'), null);
  assert.equal(mod.isValidTaskId('dev-20261201-101530-ab12'), true);
  assert.equal(mod.isValidTaskId('dev-../../x'), false);
  assert.throws(() => mod.writeTask(root, { id: '../evil' }), /任务 id 不合法/);
});

test('交给 opencode 的指令包含 plan、文件清单、验收标准与项目约定', () => {
  const task = {
    id: 'dev-20261201-101530-ab12',
    title: '只读工具放行',
    planMarkdown: PLAN,
    prompt: '背景：DSH 0.2.2',
    contextFiles: ['src/bridge.js'],
    acceptance: ['npm test 全绿'],
  };
  const prompt = mod.renderTaskPrompt(task);
  assert.match(prompt, /【任务】只读工具放行/);
  assert.ok(prompt.includes(PLAN), 'plan 必须原样透传给执行方');
  assert.match(prompt, /src\/bridge\.js/);
  assert.match(prompt, /npm test 全绿/);
  assert.match(prompt, /build-agent-preset-patches\.mjs --check/);
  assert.match(prompt, /不要 git commit/);

  const verdict = mod.renderVerdictPrompt(task, { diffStat: '1 file changed', checks: '✓ node --check', health: '桥接：正常' });
  assert.match(verdict, /1 file changed/);
  assert.match(verdict, /桥接：正常/);
  assert.match(verdict, /"passed"/, '复核指令要明确要求 JSON 判定');
});

test('审计与过期清理不会因目录缺失而报错', () => {
  const root = tmpRoot();
  mod.appendAudit(root, { actor: 'test', action: 'enqueue', id: 'dev-20261201-101530-ab12' });
  const line = fs.readFileSync(mod.devPaths(root).audit, 'utf8').trim();
  assert.match(line, /"actor":"test"/);
  assert.equal(mod.pruneResults(root, { retentionDays: 30 }), 0);

  // 造一个很旧的结果文件，确认会被清掉。
  const { results } = mod.devPaths(root);
  fs.mkdirSync(results, { recursive: true });
  const old = path.join(results, 'dev-20260101-000000-ab12.json');
  fs.writeFileSync(old, '{}', 'utf8');
  const past = Date.now() - 40 * 24 * 60 * 60 * 1000;
  fs.utimesSync(old, past / 1000, past / 1000);
  assert.equal(mod.pruneResults(root, { retentionDays: 30 }), 1);
  assert.equal(fs.existsSync(old), false);
});

// ── dev-worker 的纯函数：解析 opencode 事件流、抽取模型判定、判断是否需要重启 ──
const worker = await import(pathToFileURL(path.join(ROOT, 'src', 'dev-worker.js')).href);
const modelsMod = await import(pathToFileURL(path.join(ROOT, 'src', 'dev-models.js')).href);

test('解析 opencode JSONL：拿到 sessionId、正文、错误与花费', () => {
  const stdout = [
    JSON.stringify({ type: 'step_start', sessionID: 'ses_abc', part: {} }),
    JSON.stringify({ type: 'text', sessionID: 'ses_abc', part: { text: '已改好 src/bridge.js' } }),
    JSON.stringify({ type: 'step_finish', sessionID: 'ses_abc', part: { cost: 0.012, tokens: { input: 1200, output: 300 } } }),
    JSON.stringify({ type: 'step_finish', sessionID: 'ses_abc', part: { cost: 0.003, tokens: { input: 200, output: 50 } } }),
    'not json at all',
    '',
  ].join('\n');
  const parsed = worker.parseOpencodeEvents(stdout);
  assert.equal(parsed.sessionId, 'ses_abc');
  assert.equal(parsed.text, '已改好 src/bridge.js');
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.cost, 0.015);
  assert.deepEqual(parsed.tokens, { input: 1400, output: 350 });

  const failed = worker.parseOpencodeEvents(JSON.stringify({ type: 'error', sessionID: 'ses_x', error: { message: 'group_access_denied' } }));
  assert.deepEqual(failed.errors, ['group_access_denied']);
  assert.equal(worker.parseOpencodeEvents('').eventCount, 0);
});

test('模型判定必须能解析成 JSON，否则返回 null 交给基线兜底', () => {
  const plain = '看起来没问题。\n```json\n{"passed":true,"summary":"重连已恢复","reasons":["npm test 通过"],"risks":[],"followUp":["观察一天"]}\n```';
  const verdict = worker.extractJsonVerdict(plain);
  assert.equal(verdict.passed, true);
  assert.equal(verdict.summary, '重连已恢复');
  assert.deepEqual(verdict.reasons, ['npm test 通过']);
  assert.deepEqual(verdict.followUp, ['观察一天']);

  const bare = worker.extractJsonVerdict('{"passed":false,"summary":"测试没过"}');
  assert.equal(bare.passed, false);
  assert.equal(worker.extractJsonVerdict('我觉得可以了'), null);
  assert.equal(worker.extractJsonVerdict(''), null);
  assert.equal(worker.extractJsonVerdict('{broken'), null);
  // 缺 passed 时按未通过处理，不会因为漏字段而误判成功。
  assert.equal(worker.extractJsonVerdict('{"summary":"说不清"}').passed, false);
});

test('运行时代码改动才重启桥接；纯文档/测试改动不重启', () => {
  assert.equal(worker.needsRestart(['src/bridge.js']), true);
  assert.equal(worker.needsRestart(['plugins/qq-agent-presets/main-tool-guard.mjs']), true);
  assert.equal(worker.needsRestart(['restart.bat']), true);
  assert.equal(worker.needsRestart(['dsh/agent-presets/desktop-agent/agent.cordis.yml']), true);
  assert.equal(worker.needsRestart(['scripts/test-dev-tasks.mjs']), true);
  assert.equal(worker.needsRestart(['docs/guides/DEV_SUBSERVICE_QUEUE.md', 'README.md']), false);
  assert.equal(worker.needsRestart([]), false);
});
// ── 任务改动归属：预先存在的未提交改动不算本次产物 ──
test('只把本次任务真正改过的文件算进改动集（预存在的脏文件被排除）', () => {
  const root = tmpRoot();
  const run = (args) => spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, encoding: 'utf8' });
  assert.equal(run(['init', '-q']).status, 0, 'git init 成功');
  fs.writeFileSync(path.join(root, 'a.txt'), 'one', 'utf8');
  assert.equal(run(['add', 'a.txt']).status, 0);
  assert.equal(run(['commit', '-q', '-m', 'init']).status, 0);

  // 干净树：快照为空，没有改动。
  const clean = worker.snapshotDirty(root);
  assert.equal(clean.size, 0);
  assert.deepEqual(worker.changedSince(clean, root), []);

  // 号主自己先改了一个文件（任务开始前就脏）。
  fs.writeFileSync(path.join(root, 'a.txt'), 'user edit', 'utf8');
  const pre = worker.snapshotDirty(root);
  assert.deepEqual([...pre.keys()], ['a.txt']);

  // 任务只新增了一个文件：改动集里只有新文件，不含用户自己的修改。
  fs.writeFileSync(path.join(root, 'b.txt'), 'task output', 'utf8');
  assert.deepEqual(worker.changedSince(pre, root), ['b.txt']);

  // 任务进一步改了那个本来就脏的文件：内容变了，应该算进改动集。
  fs.writeFileSync(path.join(root, 'a.txt'), 'user edit + task edit', 'utf8');
  assert.deepEqual(worker.changedSince(pre, root), ['a.txt', 'b.txt']);

  // 内容没变就不算改动（只看内容，不看 mtime）。
  const settled = worker.snapshotDirty(root);
  fs.utimesSync(path.join(root, 'b.txt'), new Date(), new Date(Date.now() + 5000));
  assert.deepEqual(worker.changedSince(settled, root), []);
});
test('重启脚本缺失时只报错不抛异常（配置写错不会让 worker 崩掉）', () => {
  const missing = worker.restartBridge({ script: 'definitely-no-such-restart.bat' });
  assert.equal(missing.performed, false);
  assert.match(missing.error, /重启脚本不存在/);
});

test('opencode 模型可选：任务可指定 model，形状校验只认 provider/model', () => {
  const root = tmpRoot();
  assert.equal(mod.normalizeModelId(''), '', '空串表示用 opencode 默认模型');
  assert.equal(mod.normalizeModelId('  opencode/deepseek-v4.1-flash-free  '), 'opencode/deepseek-v4.1-flash-free');
  assert.throws(() => mod.normalizeModelId('deepseek-v4.1-flash-free'), /provider\/model/, '缺少 provider 前缀要拒绝');
  assert.throws(() => mod.normalizeModelId('opencode/'), /provider\/model/);
  assert.throws(() => mod.normalizeModelId('opencode/x y'), /provider\/model/, '空格不是合法模型字符');
  assert.throws(() => mod.normalizeModelId('op/code/x'), /provider\/model/, '只能有一个斜杠');
  assert.throws(() => mod.normalizeModelId('opencode/' + 'x'.repeat(200)), /model 超过/);
  assert.equal(mod.normalizeModelId('opencode-go/glm-5.3'), 'opencode-go/glm-5.3');

  const { task } = mod.createTask(root, { title: '换模型', planMarkdown: PLAN, model: 'opencode-go/gpt-6-luna' });
  assert.equal(task.model, 'opencode-go/gpt-6-luna');
  const stored = JSON.parse(fs.readFileSync(path.join(mod.devPaths(root).tasks, `${task.id}.json`), 'utf8'));
  assert.equal(stored.model, 'opencode-go/gpt-6-luna', 'model 要随任务落盘，worker 重启后仍知道用哪个');

  // 同一份 plan 换模型 = 另一条任务，不该被旧任务去重吞掉。
  const second = mod.createTask(root, { title: '换模型', planMarkdown: PLAN, model: 'opencode/beam-free' });
  assert.equal(second.created, true, '不同模型的同一 plan 应各自入队');
  assert.notEqual(second.task.dedupKey, task.dedupKey);

  // 不带 model 的任务不写该字段（保持旧任务文件形状）。
  const plain = mod.createTask(root, { title: '默认模型', planMarkdown: PLAN + '\n默认' });
  assert.equal('model' in plain.task, false);
});

test('worker 把模型原样传给 opencode --model（单任务覆盖优先于配置）', async () => {
  assert.deepEqual(
    worker.buildOpencodeArgs({ prompt: 'p', model: 'opencode-go/kimi-k3', autoApprove: true }),
    ['run', 'p', '--format', 'json', '--model', 'opencode-go/kimi-k3', '--auto'],
  );
  assert.deepEqual(worker.buildOpencodeArgs({ prompt: 'p' }), ['run', 'p', '--format', 'json'], '没配模型时不要伪造 --model');
});

test('opencode 模型目录解析：忽略日志行与重复项', () => {
  const models = modelsMod.parseModelList([
    'opencode-go/glm-5.3',
    'WARN something happened / with slashes',
    '',
    'opencode/deepseek-v4.1-flash-free',
    'opencode/deepseek-v4.1-flash-free',
    'not a model',
  ].join('\n'));
  assert.deepEqual(models.map((item) => item.id), ['opencode-go/glm-5.3', 'opencode/deepseek-v4.1-flash-free']);
  assert.equal(models[0].provider, 'opencode-go');
  assert.equal(models[1].model, 'deepseek-v4.1-flash-free');
});

test('CLI 解析：配置路径存在时优先，否则回退到默认命令名', () => {
  const fallback = modelsMod.resolveOpencodeCli('C:/nope/opencode.exe');
  assert.ok(fallback === 'opencode' || /opencode-cli\.exe$/.test(fallback), '不存在的配置路径要回退到本机安装或 PATH');
  const temp = tmpRoot('qq-bridge-cli-');
  const fake = path.join(temp, 'opencode.exe');
  fs.writeFileSync(fake, '', 'utf8');
  assert.equal(modelsMod.resolveOpencodeCli(fake), fake);
});

test('思考档：形状校验、model#variant 拆装与任务落盘', () => {
  const root = tmpRoot();
  assert.equal(mod.normalizeVariant(''), '');
  assert.equal(mod.normalizeVariant(undefined), '');
  assert.equal(mod.normalizeVariant('  high  '), 'high');
  assert.throws(() => mod.normalizeVariant('hi gh'), /variant 格式/);
  assert.throws(() => mod.normalizeVariant('h'.repeat(33)), /variant 超过/);

  assert.deepEqual(modelsMod.parseModelSpec(''), { model: '', variant: '' });
  assert.deepEqual(modelsMod.parseModelSpec('opencode/x'), { model: 'opencode/x', variant: '' });
  assert.deepEqual(modelsMod.parseModelSpec('opencode/x#max'), { model: 'opencode/x', variant: 'max' });
  assert.deepEqual(modelsMod.parseModelSpec('opencode/x#'), { model: 'opencode/x', variant: '' }, '空的 # 当没写');
  assert.throws(() => modelsMod.parseModelSpec('no-provider'), /provider\/model/);

  assert.equal(modelsMod.buildOpencodeModelSpec({ model: 'opencode/x', variant: 'high' }), 'opencode/x#high');
  assert.equal(modelsMod.buildOpencodeModelSpec({ model: 'opencode/x' }), 'opencode/x');
  assert.equal(modelsMod.buildOpencodeModelSpec({ model: '', variant: 'high' }), '', '没有模型就没有 --model');
  assert.deepEqual(
    worker.buildOpencodeArgs({ prompt: 'p', model: 'opencode/x#high' }),
    ['run', 'p', '--format', 'json', '--model', 'opencode/x#high'],
  );

  const withVariant = mod.createTask(root, { title: '带档', planMarkdown: PLAN + '\n档', model: 'opencode-go/gpt-6-luna', variant: 'max' });
  assert.equal(withVariant.task.variant, 'max');
  const stored = JSON.parse(fs.readFileSync(path.join(mod.devPaths(root).tasks, `${withVariant.task.id}.json`), 'utf8'));
  assert.equal(stored.variant, 'max', '思考档要随任务落盘，worker 重启后仍按它执行');
  // 同一个模型换个档 = 另一条任务（去重键含档位）。
  const otherVariant = mod.createTask(root, { title: '带档', planMarkdown: PLAN + '\n档', model: 'opencode-go/gpt-6-luna', variant: 'high' });
  assert.equal(otherVariant.created, true);
  assert.notEqual(otherVariant.task.dedupKey, withVariant.task.dedupKey);
  assert.throws(
    () => mod.createTask(root, { title: '坏档', planMarkdown: PLAN + '\n坏', variant: 'bad variant' }),
    /variant 格式/,
  );
});

test('思考档目录解析只留档位名，绝不带出 provider 凭据', () => {
  const catalog = modelsMod.parseVariantCatalog(JSON.stringify({
    data: [
      {
        providerID: 'opencode',
        modelID: 'm1',
        settings: { apiKey: 'sk-should-never-leak', baseURL: 'https://example.invalid/v1' },
        variants: [
          { id: 'low', settings: { reasoningEffort: 'low' } },
          { id: 'high', settings: { thinking: { type: 'adaptive' }, effort: 'high' } },
          { id: 'low', settings: {} },
          { id: 'bad id', settings: {} },
        ],
      },
      { providerID: 'opencode', modelID: 'm2', variants: [] },
      { providerID: 'opencode', modelID: 'm3' },
    ],
  }));
  assert.deepEqual(catalog['opencode/m1'], [{ id: 'low', effort: 'low' }, { id: 'high', effort: 'high' }]);
  assert.equal('opencode/m2' in catalog, false, '没有思考档的模型不进目录');
  assert.equal('opencode/m3' in catalog, false);
  const serialized = JSON.stringify(catalog);
  assert.ok(!serialized.includes('sk-should-never-leak'), 'apiKey 不能出现在结果里');
  assert.ok(!serialized.includes('settings'), 'settings 整块都不该透传');
  assert.ok(!serialized.includes('baseURL'));

  assert.deepEqual(modelsMod.parseVariantCatalog('not json'), {});
  assert.deepEqual(modelsMod.parseVariantCatalog('{"data":[]}'), {});
});

test('显式传入重复任务 id 会被拒绝，避免覆盖在途或已完成任务', () => {
  const root = tmpRoot();
  const id = 'dev-20261201-120000-aa11';
  mod.createTask(root, { id, title: '第一条', planMarkdown: `${PLAN}\n1` });
  assert.throws(
    () => mod.createTask(root, { id, title: '覆盖尝试', planMarkdown: `${PLAN}\n2` }),
    /任务 id 已存在/,
  );
  assert.equal(mod.readTask(root, id).title, '第一条');
  assert.throws(
    () => mod.createTask(root, { id: '../escape', title: '越界', planMarkdown: PLAN }),
    /任务 id 不合法/,
  );
});

test('启动回收异常中断遗留的 running 任务，并释放去重与并发槽位', () => {
  const root = tmpRoot();
  const { task } = mod.createTask(root, { title: '中断任务', planMarkdown: PLAN }, { maxActive: 1 });
  const claimed = mod.claimTask(root, task.id);
  assert.equal(claimed.status, 'running');
  // 未回收前，maxActive=1 无法提交新任务，同计划也被去重。
  assert.throws(() => mod.createTask(root, { title: '新任务', planMarkdown: `${PLAN}\n新` }, { maxActive: 1 }), /上限/);

  const recovered = mod.recoverStaleRunningTasks(root);
  assert.deepEqual(recovered, [task.id]);
  assert.equal(mod.readTask(root, task.id).status, 'failed');
  assert.equal(mod.readResult(root, task.id).verdict.passed, false);

  // 回收后同一份 plan 可重新提交，且不再受旧 running 占坑。
  const resubmitted = mod.createTask(root, { title: '中断任务', planMarkdown: PLAN }, { maxActive: 1 });
  assert.equal(resubmitted.created, true);
  assert.notEqual(resubmitted.task.id, task.id);
});

test('过期清理同时覆盖结果、补丁、单任务日志与终态任务，绝不删 worker.log 与在途任务', () => {
  const root = tmpRoot();
  const paths = mod.devPaths(root);
  const doneTask = mod.createTask(root, { title: '已完结', planMarkdown: `${PLAN}\ndone` }).task;
  mod.finishTask(root, doneTask.id, 'done');
  const pendingTask = mod.createTask(root, { title: '排队中', planMarkdown: `${PLAN}\npending` }).task;

  fs.mkdirSync(paths.logs, { recursive: true });
  const workerLog = path.join(paths.logs, 'worker.log');
  const taskLog = path.join(paths.logs, `${doneTask.id}.log`);
  fs.writeFileSync(workerLog, 'keep\n', 'utf8');
  fs.writeFileSync(taskLog, 'old\n', 'utf8');

  const past = (Date.now() - 45 * 24 * 60 * 60 * 1000) / 1000;
  for (const file of [
    path.join(paths.tasks, `${doneTask.id}.json`),
    path.join(paths.tasks, `${pendingTask.id}.json`),
    workerLog,
    taskLog,
  ]) {
    fs.utimesSync(file, past, past);
  }

  const removed = mod.pruneResults(root, { retentionDays: 30 });
  assert.equal(removed, 2, '应只清理过期终态任务和单任务日志');
  assert.equal(fs.existsSync(path.join(paths.tasks, `${doneTask.id}.json`)), false);
  assert.equal(fs.existsSync(taskLog), false);
  assert.equal(fs.existsSync(workerLog), true, 'worker.log 绝不能被清理');
  assert.equal(fs.existsSync(path.join(paths.tasks, `${pendingTask.id}.json`)), true, 'pending 任务绝不能被清理');
});

test('git 快照展开新建目录、兼容中文文件名，且回滚保留号主原有脏改动', () => {
  const root = tmpRoot();
  const run = (args) => spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, encoding: 'utf8' });
  assert.equal(run(['init', '-q']).status, 0);
  fs.writeFileSync(path.join(root, 'shared.js'), 'const v = 1;\n', 'utf8');
  fs.writeFileSync(path.join(root, '中文说明.md'), '初始\n', 'utf8');
  assert.equal(run(['add', '.']).status, 0);
  assert.equal(run(['commit', '-q', '-m', 'init']).status, 0);

  // 任务开始前号主已经修改了 shared.js 和 中文说明.md。
  fs.writeFileSync(path.join(root, 'shared.js'), 'const v = 2; // user edit\n', 'utf8');
  fs.writeFileSync(path.join(root, '中文说明.md'), '号主草稿\n', 'utf8');
  const preDirty = worker.snapshotDirty(root);
  const preBackups = worker.backupPreDirtyFiles(preDirty, root);
  assert.ok(preDirty.has('shared.js'));
  assert.ok(preDirty.has('中文说明.md'), '中文文件名必须能原样识别，不被八进制转义破坏');

  // 任务继续改了 shared.js、中文说明.md，并在全新子目录里创建了 JS 文件。
  fs.writeFileSync(path.join(root, 'shared.js'), 'const v = 3; // broken task edit\n', 'utf8');
  fs.writeFileSync(path.join(root, '中文说明.md'), '号主草稿 + 任务改写\n', 'utf8');
  fs.mkdirSync(path.join(root, 'src', 'newdir'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'newdir', 'added.js'), 'export const x = 1;\n', 'utf8');

  const changed = worker.changedSince(preDirty, root);
  assert.deepEqual(changed, ['shared.js', 'src/newdir/added.js', '中文说明.md'], '新建目录必须展开到具体文件路径');

  // 回滚：预脏文件恢复到号主任务前的改动（不抹回 HEAD），新增未跟踪文件被删掉。
  const outcome = worker.revertChangedFiles(changed, { preDirty, preBackups, root });
  assert.deepEqual(outcome.skippedPreDirty, []);
  assert.equal(fs.readFileSync(path.join(root, 'shared.js'), 'utf8'), 'const v = 2; // user edit\n');
  assert.equal(fs.readFileSync(path.join(root, '中文说明.md'), 'utf8'), '号主草稿\n');
  assert.equal(fs.existsSync(path.join(root, 'src', 'newdir', 'added.js')), false);
});

test('超长 prompt 自动落盘改走 --file，避免撞上 Windows 32K 命令行上限', () => {
  const root = tmpRoot();
  const promptFile = path.join(root, 'state', 'dev-logs', 'dev-20261201-120000-aa11.stage1.prompt.md');
  const longPrompt = 'A'.repeat(worker.PROMPT_INLINE_MAX_CHARS + 500);
  const prepared = worker.prepareOpencodeInvocation({ prompt: longPrompt, promptFile });
  assert.equal(prepared.spilledFile, promptFile);
  assert.deepEqual(prepared.files, [promptFile]);
  assert.ok(prepared.prompt.length < 400);
  assert.equal(fs.readFileSync(promptFile, 'utf8'), longPrompt);
  const args = worker.buildOpencodeArgs({ prompt: prepared.prompt, files: prepared.files, model: 'opencode/x#high' });
  assert.ok(args.includes('--file') && args.includes(promptFile));
});

test('单实例锁：存活进程阻断第二实例、残留死锁可接管、原子续期可读', () => {
  const root = tmpRoot();
  const lockFile = mod.devPaths(root).workerLock;
  const first = worker.acquireWorkerLock(lockFile, { pid: process.pid, startedAt: '2026-12-01T00:00:00.000Z' });
  assert.equal(first.ok, true);
  // 模拟另一进程尝试抢锁：当前 process.pid 仍活着，应被拒绝。
  const blocked = worker.acquireWorkerLock(lockFile, { pid: process.pid + 12345 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.pid, process.pid);

  worker.touchWorkerLock(lockFile, { pid: process.pid, startedAt: '2026-12-01T00:00:00.000Z' });
  assert.equal(mod.readWorkerLock(root)?.alive, true);
  worker.releaseWorkerLock(lockFile, { pid: process.pid });
  assert.equal(fs.existsSync(lockFile), false);

  // 写入一个必然不存在的 PID 残留锁，应允许接管。
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 9999999, startedAt: '2026-01-01T00:00:00.000Z' }), 'utf8');
  const taken = worker.acquireWorkerLock(lockFile, { pid: process.pid });
  assert.equal(taken.ok, true);
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid, process.pid);
  worker.releaseWorkerLock(lockFile, { pid: process.pid });
});

test('healthBaseline 拦截失败重启、未切换旧进程与不健康的 DSH preset 状态', async () => {
  const root = tmpRoot();
  // 1. 重启脚本非 0 退出直接判失败。
  const failedRestart = await worker.healthBaseline({
    root, waitReadyMs: 5000, restartPerformed: true, restartExitCode: 1,
    sleepImpl: async () => {},
  });
  assert.equal(failedRestart.ok, false);
  assert.match(failedRestart.bridge.error, /exit 1/);

  // 2. 重启后仍命中相同 PID 且超时：判失败（防止命中将死旧实例假阳性）。
  let calls = 0;
  const stuckOld = await worker.healthBaseline({
    root,
    waitReadyMs: 5000,
    restartPerformed: true,
    restartExitCode: 0,
    previousBridge: { pid: 1001, startedAt: '2026-12-01T00:00:00.000Z' },
    fetchImpl: async () => {
      calls += 1;
      return { status: 200, json: async () => ({ runtime: 'autonomous', pid: 1001, startedAt: '2026-12-01T00:00:00.000Z', dshReady: true }) };
    },
    sleepImpl: async () => {
      if (calls >= 2) throw new Error('stop');
    },
  }).catch(() => null);
  assert.equal(stuckOld, null, '命中旧实例时应持续等待而非直接放行');

  // 3. 新实例接管但 DSH presetAvailable=false：应判失败。
  const badPreset = await worker.healthBaseline({
    root,
    waitReadyMs: 5000,
    restartPerformed: true,
    restartExitCode: 0,
    previousBridge: { pid: 1001, startedAt: 't1' },
    fetchImpl: async (url) => {
      if (url.endsWith('/api/status')) {
        return { status: 200, json: async () => ({ runtime: 'autonomous', pid: 2002, startedAt: 't2', dshReady: true }) };
      }
      return { status: 200, json: async () => ({ dshReady: true, presetAvailable: false, found: false }) };
    },
    sleepImpl: async () => { throw new Error('break-loop'); },
  }).catch(() => 'looped');
  assert.equal(badPreset, 'looped', 'presetAvailable=false 不得算作 DSH 健康');

  // 4. 新实例接管且 DSH 健康：通过。
  const healthy = await worker.healthBaseline({
    root,
    waitReadyMs: 5000,
    restartPerformed: true,
    restartExitCode: 0,
    previousBridge: { pid: 1001, startedAt: 't1' },
    fetchImpl: async (url) => {
      if (url.endsWith('/api/status')) {
        return { status: 200, json: async () => ({ runtime: 'autonomous', pid: 2002, startedAt: 't2', dshReady: true }) };
      }
      return { status: 200, json: async () => ({ dshReady: true, presetAvailable: true, found: true, running: false }) };
    },
    sleepImpl: async () => {},
  });
  assert.equal(healthy.ok, true);
  assert.equal(healthy.bridge.pid, 2002);
  assert.equal(healthy.dsh.presetAvailable, true);
});

test('executeTask 编排：校验失败阻断重启与终态、复核轮越界改文件强制判败并可安全回滚', async () => {
  const root = tmpRoot();
  const baseConfig = worker.resolveConfig(root);
  const task = mod.createTask(root, { title: '校验阻断测试', planMarkdown: PLAN, restart: true }).task;

  // 场景 A：离线校验失败 → 不调用 restartBridge，且即使模型判 passed=true 也被强覆为 failed。
  let restartCalled = 0;
  const checkFailed = await worker.executeTask(task, baseConfig, {
    root,
    git: () => ({ ok: true, stdout: '', stderr: '' }),
    snapshotDirty: () => new Map(),
    changedSince: (() => {
      let n = 0;
      return () => (n++ === 0 ? ['src/bridge.js'] : []);
    })(),
    gitTrackedSet: () => new Set(['src/bridge.js']),
    backupPreDirtyFiles: () => new Map(),
    runOpencode: async ({ sessionId }) => (
      sessionId
        ? { exitCode: 0, timedOut: false, durationMs: 10, stdout: '', stderr: '', sessionId, text: '{"passed":true,"summary":"我觉得行"}', errors: [], cost: 0.001, tokens: { input: 10, output: 5 } }
        : { exitCode: 0, timedOut: false, durationMs: 20, stdout: '', stderr: '', sessionId: 'ses_1', text: 'done', errors: [], cost: 0.002, tokens: { input: 50, output: 20 } }
    ),
    runOfflineChecks: () => ({ ok: false, text: '✗ node --check src/bridge.js' }),
    restartBridge: () => { restartCalled += 1; return { performed: true, exitCode: 0 }; },
    healthBaseline: async () => ({ ok: true, bridge: { ok: true }, dsh: { ready: true } }),
    log: () => {},
  });
  assert.equal(restartCalled, 0, '离线校验失败时绝不能执行重启');
  assert.equal(checkFailed.status, 'failed');
  assert.equal(checkFailed.verdict.passed, false);
  assert.ok(checkFailed.verdict.raw.includes('我觉得行'), '解析成功后也要保留 raw 便于审计');
  assert.equal(checkFailed.opencode.cost, 0.003, '复核轮花费应累计进总花费');

  // 场景 B：阶段 5 复核轮意外改了仓库文件 → 强判失败并连带回滚。
  let revertedFiles = [];
  const verdictEdited = await worker.executeTask(task, { ...baseConfig, rollback: { auto: true } }, {
    root,
    git: () => ({ ok: true, stdout: '', stderr: '' }),
    snapshotDirty: () => new Map(),
    changedSince: (() => {
      let n = 0;
      return () => (n++ === 0 ? ['src/a.js'] : ['src/sneaky.js']);
    })(),
    gitTrackedSet: () => new Set(['src/a.js', 'src/sneaky.js']),
    backupPreDirtyFiles: () => new Map(),
    revertChangedFiles: (files) => { revertedFiles = files; return { reverted: files, skippedPreDirty: [] }; },
    runOpencode: async ({ sessionId }) => (
      sessionId
        ? { exitCode: 0, timedOut: false, durationMs: 10, stdout: '', stderr: '', sessionId, text: '{"passed":true,"summary":"改完通过"}', errors: [], cost: 0, tokens: { input: 5, output: 5 } }
        : { exitCode: 0, timedOut: false, durationMs: 10, stdout: '', stderr: '', sessionId: 'ses_2', text: 'ok', errors: [], cost: 0, tokens: { input: 10, output: 10 } }
    ),
    runOfflineChecks: () => ({ ok: true, text: '✓ ok' }),
    probeCurrentBridge: async () => ({ pid: 1, startedAt: 't1' }),
    restartBridge: () => ({ performed: true, exitCode: 0 }),
    healthBaseline: async () => ({ ok: true, bridge: { ok: true }, dsh: { ready: true } }),
    log: () => {},
  });
  assert.equal(verdictEdited.status, 'failed');
  assert.equal(verdictEdited.verdict.passed, false);
  assert.deepEqual(verdictEdited.changes.unexpectedVerdictEdits, ['src/sneaky.js']);
  assert.deepEqual(revertedFiles, ['src/a.js', 'src/sneaky.js'], '复核轮偷改的文件也必须一并回滚');
});

test('mcp-dev 工具处理：devAgent.enabled=false 拒收计划，queue_status 返回真实存活态', async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ devAgent: { enabled: false } }), 'utf8');
  const handlers = mcpDev.createDevToolHandlers(root);
  const blocked = await handlers.submit_plan({ title: '被禁', planMarkdown: PLAN });
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /devAgent\.enabled=false/);

  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ devAgent: { enabled: true } }), 'utf8');
  const submitted = await handlers.submit_plan({ title: '正常任务', planMarkdown: PLAN });
  assert.equal(submitted.isError, undefined);
  const parsed = JSON.parse(submitted.content[0].text);

  const preview = await handlers.preview_prompt({ id: parsed.id });
  assert.ok(preview.content[0].text.includes(root), 'preview_prompt 应渲染实际仓库根而非写死路径');

  // 写一个死亡 PID 锁，确认 queue_status 报告 alive=false。
  fs.mkdirSync(path.join(root, 'state'), { recursive: true });
  fs.writeFileSync(mod.devPaths(root).workerLock, JSON.stringify({ pid: 9999999, startedAt: '2026-01-01T00:00:00.000Z' }), 'utf8');
  const statusRes = JSON.parse((await handlers.queue_status()).content[0].text);
  assert.equal(statusRes.enabled, true);
  assert.equal(statusRes.worker.alive, false);
  assert.equal(statusRes.counts.pending, 1);
});

test('/api/dev/* 路由回归：agent 隔离 403、默认空模型不回弹、校验 400 与审计落盘', async () => {
  const h = await bridgeHarness();
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const adminHeaders = { 'x-console-token': 'fixture-console-token', 'content-type': 'application/json' };
  try {
    h.setReady(true);
    await h.ensureDesktopAgentSession();
    const agentToken = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'desktop-agent.json'), 'utf8')).agentToken;

    // 1. x-agent-token 调用 /api/dev/* 一律 403。
    const asAgent = await fetch(`${base}/api/dev/status`, {
      headers: { 'x-console-token': 'fixture-console-token', 'x-agent-token': agentToken },
    });
    assert.equal(asAgent.status, 403);

    // 2. /api/status 管理视图含 pid/startedAt，智能体视图不含。
    const adminStatus = await (await fetch(`${base}/api/status`, { headers: { 'x-console-token': 'fixture-console-token' } })).json();
    assert.equal(typeof adminStatus.pid, 'number');
    assert.equal(typeof adminStatus.startedAt, 'string');
    const agentStatus = await (await fetch(`${base}/api/status`, { headers: { 'x-console-token': 'fixture-console-token', 'x-agent-call': '1' } })).json();
    assert.equal('pid' in agentStatus, false);

    // 3. 保存空模型（opencode 默认模型）后，status 与 config.json 都保持 ""，不回弹为 DEFAULT_DEV_MODEL。
    const saveEmpty = await fetch(`${base}/api/dev/settings`, {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ model: '', variant: 'high' }),
    });
    assert.equal(saveEmpty.status, 200);
    const saveEmptyBody = await saveEmpty.json();
    assert.equal(saveEmptyBody.model, '');
    assert.equal(saveEmptyBody.variant, '', '模型留空时应清空思考档');
    assert.equal(saveEmptyBody.effective, '');
    const devStatus = await (await fetch(`${base}/api/dev/status`, { headers: { 'x-console-token': 'fixture-console-token' } })).json();
    assert.equal(devStatus.model, '', '显式保存的空模型不得被回弹为默认模型');
    assert.equal(devStatus.variant, '');

    // 4. 非法 JSON、非法 model、重复 id 均回 400（不回 500）。
    const badJson = await fetch(`${base}/api/dev/task`, { method: 'POST', headers: adminHeaders, body: '{broken' });
    assert.equal(badJson.status, 400);
    const badModel = await fetch(`${base}/api/dev/task`, {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ title: '坏模型', planMarkdown: PLAN, model: 'no-slash' }),
    });
    assert.equal(badModel.status, 400);

    // 5. 控制台提单与撤单都写进 dev-audit.jsonl，且重复 id 拒绝覆写。
    const createdRes = await fetch(`${base}/api/dev/task`, {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ id: 'dev-20261201-130000-cc33', title: '控制台提单', planMarkdown: PLAN }),
    });
    assert.equal(createdRes.status, 200);
    const dupIdRes = await fetch(`${base}/api/dev/task`, {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ id: 'dev-20261201-130000-cc33', title: '试图覆盖', planMarkdown: `${PLAN}\n2` }),
    });
    assert.equal(dupIdRes.status, 400);
    const cancelRes = await fetch(`${base}/api/dev/task/cancel`, {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ id: 'dev-20261201-130000-cc33', reason: '测试取消' }),
    });
    assert.equal(cancelRes.status, 200);
    const auditText = fs.readFileSync(path.join(h.temp, 'state', 'dev-audit.jsonl'), 'utf8');
    assert.match(auditText, /"actor":"console","action":"enqueue"/);
    assert.match(auditText, /"actor":"console","action":"cancel"/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await h.close();
  }
});
