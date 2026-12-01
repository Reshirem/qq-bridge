// Offline regression tests for local structured QQ people profiles (src/qq-people.js)
// and bridge read-time people recall / agent & console routes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { createPeopleStore, normalizeQQUserId, personRetentionScore } from '../src/qq-people.js';
import { createChatLearningStore, createChatLearningWorker, normalizeLearningConfig } from '../src/chat-learning.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const tempDirs = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-people-test-'));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    const resolved = path.resolve(dir);
    if (path.dirname(resolved) === path.resolve(os.tmpdir()) && path.basename(resolved).startsWith('qq-bridge-people-test-')) {
      fs.rmSync(resolved, { recursive: true, force: true });
    }
  }
});

test('normalizeQQUserId validates positive integer QQ IDs only', () => {
  assert.equal(normalizeQQUserId('123456'), '123456');
  assert.equal(normalizeQQUserId(987654321), '987654321');
  assert.equal(normalizeQQUserId('0123'), '');
  assert.equal(normalizeQQUserId('-100'), '');
  assert.equal(normalizeQQUserId('abc'), '');
  assert.equal(normalizeQQUserId(''), '');
});

test('people store tracks cross-group cards, resolves people for reads, and recalls mentioned aliases safely', () => {
  const file = path.join(makeTempDir(), 'qq-people.json');
  const store = createPeopleStore(file, { flushDelayMs: 0 });

  // Same QQ userId uses different group cards across two groups
  store.observe({ userId: '10086', key: 'group:100', card: '群A水獭名片', nickname: '水獭本体', now: '2026-12-01T08:00:00Z' });
  store.observe({ userId: '10086', key: 'group:200', card: '群B马甲', nickname: '水獭本体', now: '2026-12-01T09:00:00Z' });
  // Ordinary passerby with same card/nick and no curated profile
  store.observe({ userId: '20001', key: 'group:200', card: '路人甲', nickname: '路人甲', now: '2026-12-01T09:01:00Z' });
  // Unrelated person only seen in group:300 with an alias
  store.upsertByAgent({ userId: '30001', name: '别群路人', addAliases: ['小透明'], now: '2026-12-01T09:02:00Z' });
  store.observe({ userId: '30001', key: 'group:300', card: '别群路人', now: '2026-12-01T09:02:00Z' });
  // Confirmed core person not speaking on this page, mentioned by alias
  store.saveManual({
    userIds: ['40001'],
    name: '大画家',
    aliases: ['老画师'],
    relation: '核心熟人',
    impression: '常画兽设',
    confirmed: true,
    now: '2026-12-01T09:03:00Z',
  });

  assert.equal(store.resolveDisplayName('10086', 'group:100'), '群A水獭名片');
  assert.equal(store.resolveDisplayName('10086', 'group:200'), '群B马甲');

  const people = store.resolveForMessages({
    key: 'group:200',
    ownerQQ: '10086',
    selfUserId: '42',
    messages: [
      { userId: '10086', sender: '群B马甲', plain: '哈哈你们找老画师和小透明干嘛' },
      { userId: '20001', sender: '路人甲', plain: '路过' },
      { userId: '42', sender: '自己', isSelf: true, plain: '嗯嗯' },
    ],
  });
  assert.ok(people, 'expected non-null people map');
  assert.ok(people['10086'], 'cross-group speaker should appear in people map');
  assert.equal(people['10086'].isOwner, true);
  assert.equal(people['10086'].qqNickname, '水獭本体');
  assert.deepEqual(people['10086'].otherCards, ['群A水獭名片']);
  assert.equal(people['20001'], undefined, 'ordinary passerby with zero extra info should not waste tokens');
  assert.equal(people['42'], undefined, 'self account should not appear in people map');
  assert.ok(people['40001'], 'confirmed core person mentioned by alias should be recalled');
  assert.equal(people['40001'].mentionedByAlias, true);
  assert.equal(people['40001'].name, '大画家');
  assert.equal(people['30001'], undefined, 'unconfirmed stranger from another group must not leak via alias match');

  // Reopen from disk verifies persistence integrity
  const reopened = createPeopleStore(file, { flushDelayMs: 0 });
  assert.equal(reopened.getByUserId('10086')?.groupCards['group:100']?.card, '群A水獭名片');
});

test('confirmed lock protects curated fields from agent overwrite while allowing alias additions and alt-account merges', () => {
  const file = path.join(makeTempDir(), 'qq-people.json');
  const store = createPeopleStore(file, { flushDelayMs: 0 });

  const { person: primary } = store.saveManual({
    userIds: ['11111'],
    name: '示例家人',
    aliases: ['旧称呼'],
    relation: '配置关系对象',
    impression: '',
    confirmed: true,
  });

  // Agent cannot overwrite locked name/relation or remove aliases, but can fill empty impression & append alias
  const agentUpdate = store.upsertByAgent({
    userId: '11111',
    name: '陌生人',
    relation: '路人',
    impression: '喜欢折腾代码',
    addAliases: ['新外号'],
    removeAliases: ['旧称呼'],
  });
  assert.deepEqual(agentUpdate.lockedFields.sort(), ['aliases', 'name', 'relation']);
  assert.equal(agentUpdate.person.name, '示例家人');
  assert.equal(agentUpdate.person.relation, '配置关系对象');
  assert.equal(agentUpdate.person.impression, '喜欢折腾代码');
  assert.deepEqual(agentUpdate.person.aliases, ['旧称呼', '新外号']);

  // Merge an alt account into primary
  store.observe({ userId: '22222', key: 'group:888', card: '神秘小号', nickname: '小号昵称' });
  const alt = store.getByUserId('22222');
  assert.ok(alt);
  const merged = store.mergePeople(primary.id, alt.id);
  assert.deepEqual(merged.person.userIds, ['11111', '22222']);
  assert.equal(merged.person.groupCards['group:888']?.card, '神秘小号');
  assert.equal(store.getByUserId('22222')?.id, primary.id);

  // Reading a message from alt QQ recognizes linked primary & ownerQQ
  const recalled = store.resolveForMessages({
    key: 'group:999',
    ownerQQ: '11111',
    messages: [{ userId: '22222', sender: '完全不同的名片', plain: 'hi' }],
  });
  assert.equal(recalled['22222']?.name, '示例家人');
  assert.equal(recalled['22222']?.isOwner, true);
  assert.deepEqual(recalled['22222']?.linkedUserIds, ['11111']);
  assert.ok(recalled['22222']?.otherCards?.includes('神秘小号'));
});

test('corrupted people file refuses overwrite and auto-eviction protects curated people', () => {
  const dir = makeTempDir();
  const badFile = path.join(dir, 'corrupt.json');
  fs.writeFileSync(badFile, '{not valid json');
  assert.throws(() => createPeopleStore(badFile), /JSON|格式|Unexpected/i);
  assert.equal(fs.readFileSync(badFile, 'utf8'), '{not valid json');

  const smallFile = path.join(dir, 'small.json');
  const store = createPeopleStore(smallFile, { maxPeople: 2, flushDelayMs: 0 });
  store.saveManual({ userIds: ['101'], name: '重要熟人', confirmed: true });
  store.observe({ userId: '102', key: 'group:1', card: '旧路人', now: '2026-12-01T01:00:00Z' });
  store.observe({ userId: '103', key: 'group:1', card: '新路人', now: '2026-12-01T02:00:00Z' });
  assert.ok(store.getByUserId('101'), 'curated person must never be evicted');
  assert.equal(store.getByUserId('102'), null, 'oldest auto passerby should be evicted');
  assert.ok(store.getByUserId('103'));
});

test('bridge auto-enriches bare history senders, injects people map on read, and enforces agent vs console route isolation', async () => {
  const h = await bridgeHarness({
    onebot: {
      request: async (action, params) => {
        if (action === 'get_group_member_list' && String(params.group_id) === '456') {
          return {
            status: 'ok', retcode: 0,
            data: [
              { user_id: 111, nickname: '小明的本体', card: '群456名片' },
              { user_id: 123, nickname: '号主本体', card: '群456号主名片' },
            ],
          };
        }
        if (action === 'get_group_msg_history') {
          // Simulate ntqq_reader_service.py rows that only carry sender.user_id without card/nickname
          return {
            status: 'ok', retcode: 0,
            data: {
              messages: [
                {
                  message_id: '7001',
                  group_id: 456,
                  user_id: '123',
                  sender: { user_id: '123' },
                  time: Math.floor(Date.now() / 1000) - 5,
                  message: [{ type: 'text', data: { text: '猜猜我是谁' } }],
                },
                {
                  message_id: '7000',
                  group_id: 456,
                  user_id: '111',
                  sender: { user_id: '111' },
                  time: Math.floor(Date.now() / 1000) - 10,
                  message: [{ type: 'text', data: { text: '早安' } }],
                },
              ],
            },
          };
        }
        return undefined;
      },
    },
  });
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const sessionId = await h.ensureDesktopAgentSession();
    const state = JSON.parse(fs.readFileSync(`${h.temp}/state/desktop-agent.json`, 'utf8'));
    const consoleHeaders = { 'content-type': 'application/json', 'x-console-token': 'fixture-console-token' };
    const agentHeaders = {
      'content-type': 'application/json',
      'x-console-token': 'fixture-console-token',
      'x-agent-token': state.agentToken,
      'x-agent-session-id': sessionId,
      'x-agent-call': '1',
    };

    // Pre-seed another group's card for user 111
    h.qqPeople.observe({ userId: '111', key: 'group:999', card: '别群马甲小明', nickname: '小明的本体' });

    // 1. Agent reads conversation history -> bare user_id senders enriched via member cache & people map attached
    const histRes = await fetch(`${base}/api/socialV2/conversation-history?key=group:456&count=10`, { headers: agentHeaders });
    assert.equal(histRes.status, 200);
    const histBody = await histRes.json();
    assert.equal(histBody.messages[0].sender, '群456号主名片');
    assert.equal(histBody.messages[1].sender, '群456名片');
    assert.ok(histBody.people);
    assert.equal(histBody.people['123']?.isOwner, true);
    assert.equal(histBody.people['123']?.qqNickname, '号主本体');
    assert.ok(histBody.people['111']?.otherCards?.includes('别群马甲小明'));

    // 2. Agent updates person profile via /api/socialV2/person (secret check + save)
    const secretBlocked = await fetch(`${base}/api/socialV2/person`, {
      method: 'POST', headers: agentHeaders,
      body: JSON.stringify({ userId: '111', impression: `leak ${state.agentToken}` }),
    });
    assert.equal(secretBlocked.status, 403);

    const agentSave = await fetch(`${base}/api/socialV2/person`, {
      method: 'POST', headers: agentHeaders,
      body: JSON.stringify({ userId: '111', name: '小明', addAliases: ['明明'], relation: '常聊群友', impression: '爱聊硬件' }),
    });
    assert.equal(agentSave.status, 200);
    const agentQuery = await fetch(`${base}/api/socialV2/people?q=${encodeURIComponent('明明')}`, { headers: agentHeaders });
    assert.equal(agentQuery.status, 200);
    const agentQueryBody = await agentQuery.json();
    assert.equal(agentQueryBody.people.length, 1);
    assert.equal(agentQueryBody.people[0].userId, '111');

    // 3. Console management routes reject agent callers with 403
    const agentAdminBlocked = await fetch(`${base}/api/people`, { headers: agentHeaders });
    assert.equal(agentAdminBlocked.status, 403);

    // 4. Console can list, edit+lock, merge alt account, and delete
    const listRes = await fetch(`${base}/api/people`, { headers: consoleHeaders });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    const p111 = listBody.items.find((p) => p.userIds.includes('111'));
    assert.ok(p111);

    const lockRes = await fetch(`${base}/api/people`, {
      method: 'POST', headers: consoleHeaders,
      body: JSON.stringify({ id: p111.id, userIds: '111', name: '大明', aliases: '明明,老明', relation: '确认好友', impression: '稳重', confirmed: true }),
    });
    assert.equal(lockRes.status, 200);

    // Agent trying to overwrite locked fields gets lockedFields notice and preserves confirmed data
    const lockedAgentTry = await fetch(`${base}/api/socialV2/person`, {
      method: 'POST', headers: agentHeaders,
      body: JSON.stringify({ userId: '111', name: '乱改名', addAliases: ['新外号'] }),
    });
    assert.equal(lockedAgentTry.status, 200);
    const lockedBody = await lockedAgentTry.json();
    assert.deepEqual(lockedBody.lockedFields, ['name']);
    assert.equal(lockedBody.person.name, '大明');
    assert.ok(lockedBody.person.aliases.includes('新外号'));

    // Merge another account via console
    const createAlt = await fetch(`${base}/api/people`, {
      method: 'POST', headers: consoleHeaders,
      body: JSON.stringify({ userIds: '55555', name: '大明小号' }),
    });
    assert.equal(createAlt.status, 200);
    const altId = (await createAlt.json()).person.id;
    const mergeRes = await fetch(`${base}/api/people/merge`, {
      method: 'POST', headers: consoleHeaders,
      body: JSON.stringify({ targetId: p111.id, sourceId: altId }),
    });
    assert.equal(mergeRes.status, 200);
    const mergedBody = await mergeRes.json();
    assert.deepEqual(mergedBody.person.userIds, ['111', '55555']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await h.close();
  }
});

test('weighted eviction protects fresh newcomers and frequent regulars, evicting old low-frequency passersby first', () => {
  const nowMs = Date.parse('2026-12-01T12:00:00Z');
  const daysAgo = (d) => new Date(nowMs - d * 86_400_000).toISOString();

  const freshNewcomer = { seenCount: 1, lastSeenAt: daysAgo(0), groupCards: { 'group:1': { card: '新人' } }, aliases: [], source: 'auto' };
  const oldRarePasserby = { seenCount: 1, lastSeenAt: daysAgo(90), groupCards: { 'group:1': { card: '旧路人' } }, aliases: [], source: 'auto' };
  const oldMidMember = { seenCount: 8, lastSeenAt: daysAgo(90), groupCards: { 'group:1': { card: '旧群友' } }, aliases: [], source: 'auto' };
  const dormantRegular = { seenCount: 100, lastSeenAt: daysAgo(60), groupCards: { 'group:1': { card: '老熟人' } }, aliases: [], source: 'auto' };

  assert.ok(
    personRetentionScore(freshNewcomer, nowMs) > personRetentionScore(oldRarePasserby, nowMs),
    'fresh 1-time newcomer must score far above an old 1-time passerby',
  );
  assert.ok(
    personRetentionScore(freshNewcomer, nowMs) > personRetentionScore(oldMidMember, nowMs),
    'fresh 1-time newcomer must not be evicted ahead of an old mid-frequency member',
  );
  assert.ok(
    personRetentionScore(dormantRegular, nowMs) > personRetentionScore(oldRarePasserby, nowMs),
    'dormant high-frequency regular must outrank old 1-time passerby',
  );

  // Actual eviction inside store with maxPeople = 3
  const file = path.join(makeTempDir(), 'weighted-evict.json');
  const store = createPeopleStore(file, { maxPeople: 3, flushDelayMs: 0 });

  // 1. Old 1-time passerby (90d ago, seen=1)
  store.observe({ userId: '1001', key: 'group:1', card: '旧路人', now: daysAgo(90) });
  // 2. Old frequent regular (60d ago, seen=50)
  for (let i = 0; i < 50; i++) {
    store.observe({ userId: '1002', key: 'group:1', card: '老熟人', now: daysAgo(60) });
  }
  // 3. Brand-new 1-time newcomer (today, seen=1)
  store.observe({ userId: '1003', key: 'group:1', card: '刚来的新人', now: daysAgo(0) });

  // 4. Another fresh person arrives today -> must evict old 1-time passerby (1001), NOT fresh newcomer (1003) or regular (1002)
  store.observe({ userId: '1004', key: 'group:1', card: '第二个新人', now: daysAgo(0) });
  assert.equal(store.getByUserId('1001'), null, 'oldest low-frequency passerby should be evicted first');
  assert.ok(store.getByUserId('1002'), 'frequent regular must survive');
  assert.ok(store.getByUserId('1003'), 'fresh 1-time newcomer must NOT be immediately evicted');
  assert.ok(store.getByUserId('1004'));
});

test('chat-learning automatically extracts verified aliases and impressions into qq-people without overwriting locked/manual profiles', async () => {
  const dir = makeTempDir();
  const peopleStore = createPeopleStore(path.join(dir, 'qq-people.json'), { flushDelayMs: 0 });
  const learningStore = createChatLearningStore(path.join(dir, 'chat-learning.json'));

  // Seed one confirmed/manual person and one auto-observed person
  peopleStore.saveManual({
    userIds: ['111'],
    name: '已锁熟人',
    aliases: ['老外号'],
    relation: '核心熟人',
    impression: '人工写好的印象',
    confirmed: true,
  });
  peopleStore.observe({ userId: '222', key: 'group:456', card: '群456名片', nickname: '二号本体' });

  const cfg = normalizeLearningConfig({ enabled: true, slang: true, stickers: false, minMessages: 2, batchSize: 10 });
  learningStore.enqueue('group:456', { messageId: 'm100', plain: '老王你今天又摸鱼打游戏了', userId: '111', time: Date.now() - 2000 }, cfg);
  learningStore.enqueue('group:456', { messageId: 'm101', plain: '哈哈我平时就喜欢研究硬件和画画', userId: '222', time: Date.now() - 1000 }, cfg);

  let seenTask = null;
  const worker = createChatLearningWorker({
    store: learningStore,
    getConfig: () => cfg,
    buildPeopleContext: (batch) => peopleStore.knownContextForBatch(batch.messages.map((m) => m.userId)),
    analyze: async (task) => {
      seenTask = JSON.parse(task);
      return {
        slang: [],
        stickers: [],
        people: [
          // Valid high-confidence update for auto person 222 (generic stopword '大佬' should be stripped)
          { userId: '222', aliases: ['老王', '大佬'], impression: '喜欢研究硬件和画画', evidenceIds: ['m1', 'm2'], confidence: 0.9 },
          // Attempt to overwrite locked person 111 -> impression must stay untouched, high-conf alias can append
          { userId: '111', aliases: ['新绰号'], impression: '试图覆盖锁定印象', evidenceIds: ['m1'], confidence: 0.9 },
          // Fabricated userId not present in batch -> must be ignored
          { userId: '999999', aliases: ['幽灵'], impression: '编造人物', evidenceIds: ['m1'], confidence: 0.95 },
          // Low confidence -> must be ignored
          { userId: '222', aliases: ['低置信猜的'], impression: '', evidenceIds: ['m2'], confidence: 0.5 },
        ],
      };
    },
    onComplete: ({ batch, result }) => {
      const learned = peopleStore.applyLearnedProposals(result.people, {
        batchMessages: batch.messages,
        key: batch.key,
        ignoreUserId: '42',
        isSecret: (t) => t.includes('SECRET_TOKEN_XYZ'),
      });
      return { peopleUpdated: learned.updated };
    },
  });

  const outcome = await worker.tick(true);
  assert.equal(outcome.peopleUpdated, 2);
  assert.ok(Array.isArray(seenTask.knownPeople) && seenTask.knownPeople.some((p) => p.userId === '111'));

  const p222 = peopleStore.getByUserId('222');
  assert.equal(p222.source, 'learned');
  assert.deepEqual(p222.aliases, ['老王']);
  assert.equal(p222.impression, '喜欢研究硬件和画画');

  const p111 = peopleStore.getByUserId('111');
  assert.equal(p111.impression, '人工写好的印象', 'locked manual impression must never be overwritten');
  assert.deepEqual(p111.aliases, ['老外号', '新绰号']);

  assert.equal(peopleStore.getByUserId('999999'), null, 'userId absent from batch must never be created');

  // Next read in another group automatically surfaces the learned alias & impression
  const crossGroupPeople = peopleStore.resolveForMessages({
    key: 'group:789',
    messages: [{ userId: '222', sender: '完全不同的群名片', plain: '嗨' }],
  });
  assert.deepEqual(crossGroupPeople['222'].aliases, ['老王']);
  assert.equal(crossGroupPeople['222'].impression, '喜欢研究硬件和画画');
  assert.deepEqual(crossGroupPeople['222'].otherCards, ['群456名片']);
});
