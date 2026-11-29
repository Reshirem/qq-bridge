import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import yaml from 'js-yaml';
import { curatorCandidates, curatorDecision, createCurator, readCuratorInventory } from '../src/memory-curator.js';
import { learningPatch } from '../src/learning-runner.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { apply as backgroundTools } from '../plugins/qq-agent-presets/background-tools.mjs';
import { apply as guard } from '../src/curator-tool-guard.mjs';

function row(id, source = 'group:10', origin = 'qq') {
  return {memoryId:id, content:'书架整理时先按主题分类，再按册数编号。' + id,
    metadata:{origin, sourceContext:source, evidenceReferences:[id]}, observedAt:'2026-11-20T00:00:00Z'};
}
function fixture(action = 'merge', origin = 'qq') {
  const rows = [row('a', 'group:10', origin), row('b', 'group:10', origin)];
  const records = new Map(rows.map(r => [r.memoryId, r]));
  const calls = [];
  let seq = 0;
  const state = { version: 1, entries: {} };
  const gateway = {
    async read({ memoryId, externalId }) {
      return memoryId ? records.get(memoryId) || null : [...records.values()].find(r => r.externalId === externalId) || null;
    },
    async save(input) {
      calls.push('save');
      const memoryId = input.externalId?.startsWith('qq-bridge:curator-restore:') ? `restored-${++seq}` : 'new';
      records.set(memoryId, { ...input, memoryId });
      return { storedIds: [memoryId], skippedIds: [] };
    },
    async remove({ memoryId }) { calls.push('remove'); return { deletedCount: Number(records.delete(memoryId)), deletedMemoryIds: [memoryId] }; },
  };
  const deps = {
    state,
    persist() {},
    gateway,
    list: async () => ({ hits: [...records.values()] }),
    analyze: async () => {
      calls.push('analyze');
      return { text: JSON.stringify({ action, members: action === 'keep' ? [] : [1, 2], reason: '逐条核对', content: action === 'keep' ? '' : '核实后的书架分类步骤。' }), usage: { inputTokens: 5, outputTokens: 2 } };
    },
  };
  return { records, rows, gateway, deps, state, calls };
}
test('candidates isolate sources and origins, exclude derived and superseded records, and track changed evidence', () => {
  const inputs = [row('a'), row('b'), row('other','group:11'), row('ambiguous','group:10 private:20'),
    row('unknown','旧记录'),row('self','group:10','assistant'),row('derived'),row('old')];
  inputs[6].metadata = {...inputs[6].metadata, curatorDecision:'x',supersedes:['old']};
  const [group] = curatorCandidates(inputs);
  assert.deepEqual(curatorCandidates(inputs).map(g=>g.rows.map(r=>r.memoryId)), [['a','b']]);
  assert.throws(()=>curatorDecision(JSON.stringify({action:'insight',members:[1,2],content:'x',reason:'y'}),group));
  assert.throws(()=>curatorDecision(JSON.stringify({action:'merge',members:[1,3],content:'x',reason:'y'}),group));
  assert.equal(curatorDecision(JSON.stringify({action:'merge',members:[1,2],content:'未核实数字 88888',reason:'整理'}),group).action,'keep');
  inputs[0].metadata.participants=['张三'];
  inputs[1].metadata.participants=['QQ 12345'];
  const nonOverlappingGroup = curatorCandidates(inputs)[0];
  assert.equal(curatorDecision(JSON.stringify({action:'merge',members:[1,2],content:'整理后同一事项',reason:'同一事实'}),nonOverlappingGroup).action,'merge');
  assert.notEqual(nonOverlappingGroup.id,group.id);
});
test('pause survives recreation, merge prunes sources (2->1), and undo restores originals before removing derivative', async () => {
  const f = fixture();
  const w = createCurator(f.deps);
  w.pause(true);
  await createCurator(f.deps).run();
  assert.deepEqual(f.calls,[]);
  w.pause(false);
  await w.run();
  assert.deepEqual([...f.records.keys()], ['new']);
  assert.deepEqual(f.records.get('new').metadata.supersedes,['a','b']);
  assert.deepEqual(f.records.get('new').metadata.curatorSources,['a','b']);
  const restarted = createCurator(f.deps);
  await restarted.run();
  const [{id}] = restarted.status().recent;
  await restarted.undo(id);
  await restarted.run();
  assert.deepEqual(f.calls,['analyze','save','remove','remove','save','save','remove']);
  assert.equal(f.records.has('new'), false);
  assert.deepEqual([...f.records.values()].map(r => r.content).sort(), f.rows.map(r => r.content).sort());
  assert.equal(restarted.status().recent[0].status,'undone');
});
test('Host decisions use only final text even when reasoning contains a competing decision', async t => {
  const f = fixture('keep');
  const answer = (await f.deps.analyze()).text;
  const h = await bridgeHarness({globals:{async runBackgroundTurn({ onEvent }) {
    onEvent({ type:'step/start' });
    onEvent({ type:'assistant/message', data:{ message:{ content:[
      {type:'reasoning',text:'Comparing {"action":"merge"}'},
      {type:'text',text:answer.slice(0,5)}, {type:'text',text:answer.slice(5)},
    ]} } });
  }}});
  t.after(() => h.close());
  h.api.agentPresets.list = async () => ({result:{ok:true,value:{presets:[{id:'memory-curator'}]}}});
  await h.refreshPresetList();
  const worker = createCurator({...f.deps, analyze:h.analyzeCuratorGroup});
  await worker.run();
  assert.equal(worker.status().recent[0]?.action,'keep');
  assert.equal(worker.status().error,'');
});
test('invalid answers finish the current attempt and remain eligible on the next scan', async () => {
  const f = fixture('keep');
  let invalid = true;
  const worker = createCurator({...f.deps, analyze:() => invalid ? {text:'private invalid output'} : f.deps.analyze()});
  await worker.run();
  assert.equal(worker.status().remaining,0);
  assert.equal(worker.status().retryGroups,1);
  assert.equal(worker.status().reviewed,0);
  assert.doesNotMatch(worker.status().error,/private/);
  invalid = false;
  await worker.run();
  assert.equal(worker.status().retryGroups,0);
  assert.equal(worker.status().reviewed,1);
});
test('lost write receipt recovers through external ID for timeline reduction without repeating save', async () => {
  const f = fixture('timeline');
  const save = f.gateway.save;
  let thrown = false;
  f.gateway.save = async input => { await save(input); if (!thrown) { thrown = true; throw Error('连接中断'); } return { storedIds: [], skippedIds: [] }; };
  await assert.rejects(createCurator(f.deps).run(),/连接中断/);
  assert.equal(Object.values(f.state.entries)[0].status,'pending');
  await createCurator(f.deps).run();
  assert.equal(Object.values(f.state.entries)[0].status,'applied');
  assert.deepEqual(f.calls,['analyze','save','remove','remove']);
  assert.deepEqual([...f.records.keys()], ['new']);
  assert.deepEqual(f.records.get('new').metadata.supersedes,['a','b']);
});
test('a source edit during inference invalidates the decision and a modified output is never removed', async () => {
  const f = fixture();
  const analyze = f.deps.analyze;
  f.deps.analyze = async () => {
    const response = await analyze();
    f.records.set('a', {...f.rows[0],content:'编辑后的不同原文'});
    return response;
  };
  await createCurator(f.deps).run();
  assert.deepEqual(f.calls,['analyze']);
  assert.equal(Object.values(f.state.entries)[0].status,'stale');
  const g = fixture();
  const w = createCurator(g.deps);
  await w.run();
  assert.equal(g.records.size,1);
  g.records.get('new').content = '已被编辑';
  await assert.rejects(w.undo(w.status().recent[0].id), /已变化/);
  assert.equal(g.records.size,1);
});
test('insight also reduces 2->1 and restores on undo, mid-prune failure recovers, and pruneSuperseded cleans historical timeline & insight', async () => {
  // 1. insight on assistant/ reduces 2->1, writes supersedes, and restores on undo.
  const ins = fixture('insight', 'assistant');
  const insWorker = createCurator(ins.deps);
  await insWorker.run();
  assert.deepEqual([...ins.records.keys()], ['new']);
  assert.deepEqual(ins.records.get('new').metadata.supersedes, ['a', 'b']);
  const [{ id: insId }] = insWorker.status().recent;
  await insWorker.undo(insId);
  assert.equal(ins.records.has('new'), false);
  assert.deepEqual([...ins.records.values()].map(r => r.content).sort(), ins.rows.map(r => r.content).sort());

  // 2. Crash mid-prune after removing 'a' resumes and removes only 'b' without double save.
  const mid = fixture('merge');
  let failSecondRemove = true;
  const origRemove = mid.gateway.remove;
  mid.gateway.remove = async (args) => {
    if (args.memoryId === 'b' && failSecondRemove) { failSecondRemove = false; throw Error('临时删除失败'); }
    return origRemove(args);
  };
  await assert.rejects(createCurator(mid.deps).run(), /临时删除失败/);
  assert.equal(Object.values(mid.state.entries)[0].status, 'pending');
  assert.deepEqual(Object.values(mid.state.entries)[0].removedSourceIds, ['a']);
  assert.deepEqual([...mid.records.keys()], ['b', 'new']);
  await createCurator(mid.deps).run();
  assert.equal(Object.values(mid.state.entries)[0].status, 'applied');
  assert.deepEqual([...mid.records.keys()], ['new']);
  assert.equal(mid.calls.filter(c => c === 'save').length, 1);

  // 3. pruneSuperseded removes legacy non-pruned merge/timeline/insight sources when replacement exists, skips if missing.
  const histRows = [
    row('h1'),
    row('h2'),
    { memoryId: 'rep1', content: '历史 timeline 合订本', metadata: { origin: 'qq', sourceContext: 'group:10', curatorDecision: 'e1', curatorAction: 'timeline', curatorSources: ['h1', 'h2'] } },
    row('h3'),
    row('h4'),
    row('h5', 'self', 'assistant'),
    row('h6', 'self', 'assistant'),
    { memoryId: 'rep3', content: '历史 insight 经验', metadata: { origin: 'assistant', sourceContext: 'self', curatorDecision: 'e3', curatorAction: 'insight', curatorSources: ['h5', 'h6'] } },
  ];
  const histMap = new Map(histRows.map(r => [r.memoryId, r]));
  const histState = {
    version: 1,
    entries: {
      e1: { id: 'e1', action: 'timeline', status: 'applied', outputId: 'rep1', content: '历史 timeline 合订本', rows: [histRows[0], histRows[1]] },
      e2: { id: 'e2', action: 'merge', status: 'applied', outputId: 'missing-rep', content: '已手动删掉的新记录', rows: [histRows[3], histRows[4]] },
      e3: { id: 'e3', action: 'insight', status: 'applied', outputId: 'rep3', content: '历史 insight 经验', rows: [histRows[5], histRows[6]] },
    },
  };
  const histWorker = createCurator({
    state: histState,
    persist() {},
    gateway: {
      async read({ memoryId }) { return histMap.get(memoryId) || null; },
      async save() { throw Error('unexpected save'); },
      async remove({ memoryId }) { return { deletedCount: Number(histMap.delete(memoryId)), deletedMemoryIds: [memoryId] }; },
    },
    list: async () => ({ hits: [...histMap.values()] }),
    analyze: async () => { throw Error('unexpected analyze'); },
  });
  const res = await histWorker.pruneSuperseded();
  assert.equal(res.candidates, 4);
  assert.equal(res.removed, 4);
  assert.equal(histMap.has('h1'), false);
  assert.equal(histMap.has('h2'), false);
  assert.equal(histMap.has('h5'), false);
  assert.equal(histMap.has('h6'), false);
  assert.equal(histMap.has('rep1'), true);
  assert.equal(histMap.has('rep3'), true);
  assert.equal(histMap.has('h3'), true, 'must keep originals when replacement record is missing');
  assert.equal(histMap.has('h4'), true);
});
test('reader rejects repeated cursors and the curator preset has no tool capability on either runner', async () => {
  await assert.rejects(readCuratorInventory(async()=>({hits:[],nextCursor:'same'})), /游标重复/);
  const presets = yaml.load(fs.readFileSync(new URL('../plugins/qq-agent-presets/presets/background.patch.yml',import.meta.url),'utf8'));
  for (const row of presets[0].insert) {
    const persona = row.config.plugins.find(p => p.id === 'persona');
    assert.equal(persona?.config?.complete, true, `${row.config.id} persona must set complete: true`);
    assert.equal(persona?.config?.includeRuntimeContext, false, `${row.config.id} persona must suppress runtime context`);
  }
  const curator = presets[0].insert.find(p=>p.config.id==='memory-curator');
  assert.equal(curator.config.plugins[0].name,'qq-agent-presets/memory-curator.mjs');
  const patch = yaml.load(learningPatch({mode:'curator',model:{provider:'test',model:'test'}}));
  assert.ok(patch.some(row=>row.insert?.some(p=>p.name.endsWith('/curator-tool-guard.mjs'))));
  const tools = { restrict(opts){assert.deepEqual(opts.allow,[])}, guard(check){assert.ok(check({name:'memory_save'}))} };
  guard({tools});
});

test('the named Host preset restricts the created agent and denies every tool execution', () => {
  let created, guardTool, prompt;
  backgroundTools({
    on(event, handler) { assert.equal(event,'agent/created'); created = handler; },
    tools:{guard(handler){guardTool=handler;}, register(){assert.fail('curator registered a tool');}},
    commands:{register(){}}, systemPrompt:{variable(_,factory){prompt=factory();}},
  }, {kind:'curator'});
  created({agent:{ctx:{tools:{restrict:rules => assert.deepEqual(rules.allow,[])}}}});
  assert.ok(guardTool({name:'memory_forget'}));
  assert.match(prompt,/旧记忆回顾员/);
});

test('console controls persist pause and schedule an inventory read through the production route', async t => {
  let scans = 0;
  const h = await bridgeHarness({config:{memory:{enabled:true,namespace:'fixture',apiKey:'fixture'}},
    globals:{listAMemorixParagraphs:async () => { scans++; return {hits:[],nextCursor:''}; }}});
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise(resolve => server.once('listening',resolve));
  t.after(async () => {await new Promise(resolve=>server.close(resolve)); await h.close();});
  const base = 'http://127.0.0.1:' + server.address().port;
  const headers = {'x-console-token':'fixture-console-token','content-type':'application/json'};
  const post = (action, more={}) => fetch(base+'/api/memory/curator',{method:'POST',headers:{...headers,...more},body:JSON.stringify({action})});
  assert.equal((await post('pause', {'x-console-token':'wrong'})).status,401);
  assert.equal((await post('pause', {'x-agent-call':'1'})).status,403);
  assert.equal((await post('prune_superseded', {'x-agent-call':'1'})).status,403);
  assert.equal((await (await post('pause')).json()).curator.paused,true);
  const view = await (await fetch(base+'/api/memory/organizer',{headers})).json();
  assert.equal(view.organizer.curator.paused,true);
  assert.equal((await (await post('resume')).json()).curator.paused,false);
  const prunedResp = await (await post('prune_superseded')).json();
  assert.equal(prunedResp.ok,true);
  assert.equal(prunedResp.pruned.removed,0);
  assert.equal(scans,2);
});
