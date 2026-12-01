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

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-dev-'));
}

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
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-cli-'));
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
