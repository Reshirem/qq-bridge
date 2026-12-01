import assert from 'node:assert/strict';
import {
  attentionPriorityTier,
  classifyIncomingWake,
  isBootstrapWakeReason,
  isDirectWakeReason,
  isPokeToSelf,
  reminderEnabled,
  selectAttentionEvictionKey,
  shouldAttachWakeSnapshot,
  splitAttentionBatchForActiveTurn,
  wakeReasonBase,
} from '../src/autonomy-policy.js';
import { qqChannelConfig } from '../src/qq-channel-config.js';

const selfId = '999';

assert.equal(classifyIncomingWake({ kind: 'private', message: [], selfId }), 'private', 'private messages are direct wakes');
assert.equal(classifyIncomingWake({
  kind: 'group',
  selfId,
  message: [{ type: 'at', data: { qq: selfId } }]
}), 'atMention', 'native @ to the bot wakes');
assert.equal(classifyIncomingWake({
  kind: 'group',
  selfId,
  message: [{ type: 'at', data: { qq: 'all' } }]
}), null, '@all is not a mention of the bot');
assert.equal(classifyIncomingWake({
  kind: 'group',
  selfId,
  message: [{ type: 'text', data: { text: '@鲸鱼 你怎么看' } }]
}), null, 'plain-text name or @ text is not a native mention');
assert.equal(classifyIncomingWake({ kind: 'group', selfId, message: [], replyTargetIsSelf: true }), 'reply', 'verified reply-to-self has its own switch');
assert.equal(classifyIncomingWake({ kind: 'group', selfId, message: [], replyTargetIsSelf: false }), null, 'ordinary group messages do not wake');
assert.equal(classifyIncomingWake({ kind: 'unknown', selfId, message: [] }), null, 'unknown channels fail closed');
assert.equal(classifyIncomingWake({
  kind: 'group', selfId, message: [], text: '刚才聊到小鲸了', roleCardNames: ['小鲸']
}), 'roleCardName:小鲸', 'the supplied selected persona-card name wakes');
assert.equal(classifyIncomingWake({
  kind: 'group', selfId, message: [], text: '刚才聊到旧卡了', roleCardNames: ['当前卡']
}), null, 'a non-selected persona-card name does not wake');
assert.equal(classifyIncomingWake({
  kind: 'group', selfId, message: [], text: '小鲸', roleCardNames: []
}), null, 'persona-card names do not wake when there is no selected role');

assert.equal(wakeReasonBase('bootstrap:atMention@seq12'), 'atMention', 'bootstrap reason retains its direct trigger');
assert.equal(wakeReasonBase('timeout'), 'timeout');
assert.equal(isBootstrapWakeReason('bootstrap'), true);
assert.equal(isBootstrapWakeReason('bootstrap:atMention@seq12'), true);
assert.equal(isBootstrapWakeReason('atMention@seq12'), false);
assert.equal(shouldAttachWakeSnapshot('atMention@seq12'), true, 'only the direct trigger wake gets an automatic snapshot');
assert.equal(shouldAttachWakeSnapshot('private@seq3'), true);
assert.equal(shouldAttachWakeSnapshot('bootstrap:atMention@seq12'), true);
assert.equal(shouldAttachWakeSnapshot('bootstrap'), false, 'a manual bootstrap does not auto-read buffered messages');
assert.equal(shouldAttachWakeSnapshot('timeout'), false, 'explicit timer wake does not auto-read buffered messages');
assert.equal(shouldAttachWakeSnapshot('admin'), false, 'manual background wake leaves reads to the session');

const defaults = qqChannelConfig().reminders;
assert.deepEqual(defaults, {
  private: true, atMention: true, reply: true, roleCardName: true, keyword: true, poke: true,
  groupFollowup: true, groupActivity: true, unreadFollowup: true,
});
const groupDefaults = qqChannelConfig().groupAttention;
assert.deepEqual(groupDefaults, {
  hotWindowMs: 240_000, hotDebounceMs: 5_000, hotExtendMs: 3_000, hotMaxDebounceMs: 10_000,
  privateActiveMs: 180_000, coldAggregateMs: 60_000, coldCooldownMs: 1_200_000,
});
assert.equal(qqChannelConfig({}, { groupAttention: { hotWindowMs: 5000, hotDebounceMs: 8000, hotMaxDebounceMs: 2000 } }).groupAttention.hotWindowMs, 30_000);
assert.equal(qqChannelConfig({}, { groupAttention: { hotDebounceMs: 8000, hotMaxDebounceMs: 2000 } }).groupAttention.hotMaxDebounceMs, 8_000);
const disabled = qqChannelConfig({}, {reminders:{atMention:false, poke:false}});
assert.equal(qqChannelConfig(disabled, {send:{delayPerCharMs:15}}).reminders.atMention, false);
assert.equal(qqChannelConfig(disabled, {reminders:{poke:'true'}}).reminders.poke, false);
const triggers = [
  ['private', {kind:'private'}],
  ['atMention', {message:[{type:'at',data:{qq:selfId}}]}],
  ['reply', {replyTargetIsSelf:true}],
  ['roleCardName', {text:'小热狗',roleCardNames:['小热狗']}],
  ['keyword', {text:'别名',attentionKeywords:['别名']}],
];
for (const [type, args] of triggers) {
  const input = {kind:'group', selfId, ...args};
  assert.ok(classifyIncomingWake(input), type + ' defaults to enabled');
  assert.equal(classifyIncomingWake({...input,reminders:{[type]:false}}), null, type + ' can be disabled independently');
}
assert.equal(classifyIncomingWake({kind:'group',selfId,message:[{type:'at',data:{qq:selfId}}],replyTargetIsSelf:true,reminders:{atMention:false}}), 'reply');
assert.equal(classifyIncomingWake({kind:'group',selfId,text:'戳一戳、拍了拍你的脑袋'}), null);
assert.equal(shouldAttachWakeSnapshot('reply@seq3'), true);
const poke = {notice_type:'notify',sub_type:'poke',self_id:selfId,sender_id:'123',target_id:selfId,action:'抱起',suffix:'一段任意自定义文字'};
assert.equal(isPokeToSelf(poke), true);
for (const change of [{sub_type:'other'}, {target_id:'124'}, {sender_id:selfId}, {target_id:''}, {notice_type:'message'}]) {
  assert.equal(isPokeToSelf({...poke,...change}), false);
}
assert.equal(reminderEnabled('friendRequest', defaults), true);
assert.equal(reminderEnabled('friendRequest', { ...defaults, private: false }), false);
assert.equal(reminderEnabled('friendRequest', { ...defaults, friendRequest: false }), false);
assert.equal(reminderEnabled('groupInvite', defaults), true);
assert.equal(reminderEnabled('groupInvite', { ...defaults, private: false }), false);
assert.equal(reminderEnabled('groupInvite', { ...defaults, groupInvite: false }), false);
assert.equal(reminderEnabled('groupFollowup', defaults), true);
assert.equal(reminderEnabled('groupFollowup', { ...defaults, groupFollowup: false }), false);
assert.equal(reminderEnabled('groupActivity', defaults), true);
assert.equal(reminderEnabled('groupActivity', { ...defaults, groupActivity: false }), false);
assert.equal(isDirectWakeReason('private'), true);
assert.equal(isDirectWakeReason('atMention'), true);
assert.equal(isDirectWakeReason('poke'), true);
assert.equal(isDirectWakeReason('friendRequest'), true);
assert.equal(isDirectWakeReason('groupInvite'), true);
assert.equal(isDirectWakeReason('groupFollowup'), false);
assert.equal(isDirectWakeReason('groupActivity'), false);

// Priority tiers and active-turn splitting
assert.equal(attentionPriorityTier('private'), 0);
assert.equal(attentionPriorityTier('friendRequest'), 0);
assert.equal(attentionPriorityTier('groupInvite'), 0);
assert.equal(attentionPriorityTier('atMention'), 1);
assert.equal(attentionPriorityTier('未处理提醒（再次提醒）：atMention'), 1);
assert.equal(attentionPriorityTier('groupFollowup'), 2);
assert.equal(attentionPriorityTier('groupActivity'), 3);

const split = splitAttentionBatchForActiveTurn([
  ['group:1', { reason: 'atMention' }],
  ['group:2', { reason: 'groupFollowup' }],
  ['group:3', { reason: 'groupActivity' }],
  ['private:4', { reason: 'private' }],
]);
assert.deepEqual(split.direct.map(([k]) => k), ['group:1', 'private:4']);
assert.deepEqual(split.passive.map(([k]) => k), ['group:2', 'group:3']);

// Priority-based eviction: P3 -> P2 -> group P1 -> private/request P1
const mixedEntries = [
  ['private:1', { reason: 'private', seq: 1 }],
  ['group:2', { reason: 'atMention', seq: 1 }],
  ['group:3', { reason: 'groupFollowup', seq: null }],
  ['group:4', { reason: 'groupActivity', seq: null }],
];
assert.equal(selectAttentionEvictionKey(mixedEntries, 'atMention', { maxSources: 4, protectedP1Quota: 2 }), 'group:4');
assert.equal(selectAttentionEvictionKey(mixedEntries.slice(0, 3), 'atMention', { maxSources: 3, protectedP1Quota: 2 }), 'group:3');
// Cold group cannot evict hot group or P1
assert.equal(selectAttentionEvictionKey(mixedEntries.slice(0, 3), 'groupActivity', { maxSources: 3, protectedP1Quota: 2 }), null);
// Passive P2/P3 can never evict P1
const allP1Entries = [
  ['friendRequest:10', { reason: 'friendRequest', seq: null }],
  ['private:11', { reason: 'private', seq: 2 }],
  ['group:12', { reason: 'atMention', seq: 3 }],
];
assert.equal(selectAttentionEvictionKey(allP1Entries, 'groupFollowup', { maxSources: 3, protectedP1Quota: 2 }), null);
assert.equal(selectAttentionEvictionKey(allP1Entries, 'groupActivity', { maxSources: 3, protectedP1Quota: 2 }), null);
// Incoming group P1 evicts oldest group P1 while preserving private/friendRequest
assert.equal(selectAttentionEvictionKey(allP1Entries, 'reply', { maxSources: 3, protectedP1Quota: 2 }), 'group:12');
// Only tier-0 left within protected quota: incoming group P1 does not evict tier-0
const onlyTier0 = [
  ['friendRequest:10', { reason: 'friendRequest', seq: null }],
  ['private:11', { reason: 'private', seq: 2 }],
];
assert.equal(selectAttentionEvictionKey(onlyTier0, 'atMention', { maxSources: 2, protectedP1Quota: 2 }), null);
// Incoming tier-0 evicts seq-backed private (recoverable from stage=0) before friendRequest
assert.equal(selectAttentionEvictionKey(onlyTier0, 'groupInvite', { maxSources: 2, protectedP1Quota: 2 }), 'private:11');

console.log('Autonomous wake policy checks passed.');
