// Offline regression tests for compaction conversation-drift detection (zero White Bear)
// and passive hot-group follow-up backoff in bridge.js.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CALIBRATION_SECTION_HEADING,
  analyzeCompactionDrift,
  applyCompactionDriftCalibration,
  stripCalibrationSection,
} from '../plugins/qq-agent-presets/compaction-drift.mjs';
import { bridgeHarness } from './audit-bridge-harness.mjs';

function dshSendMsg(key, text, shape = 'tool-call') {
  const payload = JSON.stringify({ key, messages: JSON.stringify([{ text }]) });
  if (shape === 'tool_use') {
    return { role: 'assistant', content: [{ type: 'tool_use', name: 'mcp__qq__qq_send_message', input: { key, messages: [{ text }] } }] };
  }
  if (shape === 'openai') {
    return { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'mcp__qq__qq_send_message', arguments: payload } }] };
  }
  return { role: 'assistant', content: [{ type: 'tool-call', name: 'mcp__qq__qq_send_message', arguments: payload }] };
}

function hotWakeMsg(groupKey) {
  return {
    role: 'user',
    content: [{ type: 'text', text: `【QQ 提醒】\n- ${groupKey}，发送者 QQ 10001，消息 id:9001（热群新消息）` }],
  };
}

test('normal diverse chat and private address repetition produce zero false positives and zero summary edits', () => {
  const messages = [
    // Private chat repeatedly addressing family member + technical uppercase acronyms (AI/SVG/QQ/DSH)
    dshSendMsg('private:123', '哥哥我刚看完这篇关于AI和DSH架构的文章，挺有意思的'),
    dshSendMsg('private:123', '哥哥你看这段SVG代码，居然手写了四十多KB'),
    dshSendMsg('private:123', '哥哥今天QQ群里大家都在聊新版本API'),
    dshSendMsg('private:123', '哥哥晚上吃什么呀，我有点饿了'),
    dshSendMsg('private:123', '哥哥刚那个MCP工具已经修好了'),
    dshSendMsg('private:123', '哥哥我要不要去群里瞄一眼'),
    dshSendMsg('group:900', '这个联名杯套看着挺可爱的，可惜已经抢完了'),
    dshSendMsg('group:900', '那款游戏我没玩过，你们聊吧'),
    dshSendMsg('group:900', '哼，才不是胖，是毛厚'),
    dshSendMsg('group:900', '今晚早点睡吧大家'),
  ];
  const baseSummary = [{ type: 'text', text: '## 近期聊天脉络\n- 讨论了架构与联名周边。' }];
  const { summary, report } = applyCompactionDriftCalibration(baseSummary, messages);
  assert.equal(report.triggered, false);
  assert.equal(report.catchphraseDrift, false);
  assert.equal(report.overReplyDrift, false);
  assert.deepEqual(summary, baseSummary, 'healthy slices must leave summary untouched');
});

test('detects emergent lowercase particle, kaomoji, and CJK clause-end tics without echoing banned tokens (no White Bear)', () => {
  // 1. Lowercase trailing particle tic across mixed tool-call wire shapes.
  const particleMsgs = [
    dshSendMsg('group:900', '这个想法还挺妙的w 居然真跑通了', 'tool-call'),
    dshSendMsg('group:900', '原来是换了引擎呀w 难怪今天这么快', 'tool_use'),
    dshSendMsg('group:900', '确实有点离谱w 一会儿再看看', 'openai'),
    dshSendMsg('group:900', '我也觉得太难认了w 根本分不清', 'tool-call'),
    dshSendMsg('group:900', '被你发现啦w 下次不乱猜了', 'tool-call'),
    dshSendMsg('group:900', '看来这波很稳w 等大佬验收', 'tool-call'),
    dshSendMsg('group:900', '原来是压缩压掉了w 怪不得找不到', 'tool-call'),
    dshSendMsg('group:900', '这条路挺顺畅的', 'tool-call'),
  ];
  const res1 = applyCompactionDriftCalibration([{ type: 'text', text: '## 近期聊天脉络\n- 群内讨论。' }], particleMsgs);
  assert.equal(res1.report.triggered, true);
  assert.equal(res1.report.catchphraseDrift, true);
  assert.equal(res1.report.overReplyDrift, false);
  const text1 = res1.summary[0].text;
  assert.ok(text1.includes(CALIBRATION_SECTION_HEADING));
  assert.equal(/\bw\b/i.test(text1), false, 'calibration note must never echo the detected particle');

  // 2. Emergent kaomoji tic.
  const kaoMsgs = Array.from({ length: 8 }, (_, i) => dshSendMsg('group:900', `第${i + 1}条测试回复(՞ ᴗ ՞)`));
  const res2 = applyCompactionDriftCalibration([{ type: 'text', text: '摘要正文' }], kaoMsgs);
  assert.equal(res2.report.catchphraseDrift, true);
  assert.equal(res2.summary[0].text.includes('՞'), false, 'calibration note must never echo the detected kaomoji');

  // 3. Emergent CJK 2-char clause-end tic.
  const cjkEndMsgs = Array.from({ length: 8 }, (_, i) => dshSendMsg('group:900', `刚才聊的第${i + 1}件事真是笑死，大家都在围观`));
  const res3 = applyCompactionDriftCalibration([{ type: 'text', text: '摘要正文' }], cjkEndMsgs);
  assert.equal(res3.report.catchphraseDrift, true);
  assert.equal(res3.summary[0].text.includes('笑死'), false, 'calibration note must never echo the detected CJK phrase');
});

test('detects passive hot-group over-reply loop and combined drift, and strips stale calibration on next healthy compaction', () => {
  const diverseReplies = [
    '我看那张图的配色挺有意思',
    '这波操作稍微有点离谱吧',
    '你们说的那个老版本我也见过',
    '晚点顺手查下具体机制',
    '不过那个角色的设定蛮好玩',
    '刚路过瞄了一眼居然聊这么久',
    '前排吃个瓜先不站队',
    '行吧那等明天看结果咯',
  ];
  const turns = [];
  for (let i = 0; i < 10; i += 1) {
    turns.push(hotWakeMsg('group:906'));
    if (i < diverseReplies.length) {
      turns.push(dshSendMsg('group:906', diverseReplies[i]));
    }
  }
  const overReport = analyzeCompactionDrift(turns);
  assert.equal(overReport.triggered, true);
  assert.equal(overReport.overReplyDrift, true);
  assert.equal(overReport.catchphraseDrift, false);
  assert.equal(overReport.hotGroupWakes, 10);
  assert.equal(overReport.hotGroupReplies, 8);

  // Combined drift (over-reply + particle tic).
  const combinedTurns = [];
  for (let i = 0; i < 8; i += 1) {
    combinedTurns.push(hotWakeMsg('group:906'));
    combinedTurns.push(dshSendMsg('group:906', `大家说得太对了w 第${i + 1}轮跟着附和一下`));
  }
  const combined = applyCompactionDriftCalibration([{ type: 'text', text: '## 近期聊天脉络\n- 群聊要点。' }], combinedTurns);
  assert.equal(combined.report.catchphraseDrift, true);
  assert.equal(combined.report.overReplyDrift, true);
  assert.ok(combined.summary[0].text.includes('回复偏密'));
  assert.ok(combined.summary[0].text.includes('语气词趋同'));

  // Next healthy compaction must strip any stale calibration section carried over by the summarizer.
  const carriedOverSummary = [{
    type: 'text',
    text: `## 近期聊天脉络\n- 聊了一会儿游戏。\n\n${CALIBRATION_SECTION_HEADING}（仅本段生效，下次压缩自动清除）\n- 旧校准内容。\n\n## 未完成事项与当下承接\n- 无`,
  }];
  const cleanedOnly = stripCalibrationSection(carriedOverSummary);
  assert.equal(cleanedOnly[0].text.includes(CALIBRATION_SECTION_HEADING), false);
  assert.ok(cleanedOnly[0].text.includes('## 未完成事项与当下承接'));

  const nextHealthy = applyCompactionDriftCalibration(carriedOverSummary, [
    dshSendMsg('group:906', '刚看完了那篇测评，画面确实不错'),
  ]);
  assert.equal(nextHealthy.report.triggered, false);
  assert.equal(nextHealthy.summary[0].text.includes(CALIBRATION_SECTION_HEADING), false);
});

test('passive hot-group follow-up streak backs off debounce/hotWindow and resets immediately on direct P1 wake', async () => {
  const h = await bridgeHarness({
    config: {
      socialV2: {
        enabled: true,
        groupAttention: {
          hotWindowMs: 240_000,
          hotDebounceMs: 5_000,
          hotExtendMs: 3_000,
          hotMaxDebounceMs: 10_000,
        },
      },
    },
    files: {
      'state/desktop-agent.json': { sessionId: 'main-session', agentToken: 'a'.repeat(64) },
    },
  });

  try {
    const key = 'group:456';
    const sendPassiveIncoming = async (msgId) => {
      await h.handleIncomingForTest('group', 456, {
        self_id: '42',
        group_id: 456,
        message_id: String(msgId),
        user_id: 999,
        sender: { user_id: 999, nickname: '群友' },
        message: [{ type: 'text', data: { text: `普通聊天 ${msgId}` } }],
      });
    };
    const pendingDelayMs = () => {
      const entry = h.attentionSnapshot().hotGroupPendingEntries.find((e) => e.key === key);
      assert.ok(entry, 'expected hotGroupPending entry');
      return entry.dueAt - entry.firstAt;
    };

    // Initial proactive/direct reply -> streak 0 -> normal 5000ms debounce.
    const t0 = Date.now();
    h.markConversationActiveAfterSend(key, t0);
    assert.equal(h.getSocialV2State(key).passiveFollowupStreak, 0);
    await sendPassiveIncoming('9001');
    assert.equal(pendingDelayMs(), 5_000);

    // Passive followup #1 delivered + companion sends TWO bubbles in one turn -> streak counts once (= 1), still 5000ms.
    h.queueDesktopAttentionSignal({ key, kind: 'group', id: '456', reason: 'groupFollowup', sender: '群友', senderId: '999', messageId: '9001', seq: null });
    await h.flushAttentionNow();
    h.setDesktopAgentTurnActive(false);
    h.markConversationActiveAfterSend(key, Date.now());
    h.markConversationActiveAfterSend(key, Date.now());
    assert.equal(h.getSocialV2State(key).passiveFollowupStreak, 1);
    await sendPassiveIncoming('9002');
    assert.equal(pendingDelayMs(), 5_000);

    // Passive followup #2 -> streak = 2 -> debounce widens to 15000ms.
    h.queueDesktopAttentionSignal({ key, kind: 'group', id: '456', reason: 'groupFollowup', sender: '群友', senderId: '999', messageId: '9002', seq: null });
    await h.flushAttentionNow();
    h.setDesktopAgentTurnActive(false);
    h.markConversationActiveAfterSend(key, Date.now());
    assert.equal(h.getSocialV2State(key).passiveFollowupStreak, 2);
    await sendPassiveIncoming('9003');
    assert.equal(pendingDelayMs(), 15_000);

    // Passive followup #3 -> streak = 3 -> debounce widens to 30000ms AND hotWindow tapers to 120000ms (half of 240000ms).
    h.queueDesktopAttentionSignal({ key, kind: 'group', id: '456', reason: 'groupFollowup', sender: '群友', senderId: '999', messageId: '9003', seq: null });
    await h.flushAttentionNow();
    h.setDesktopAgentTurnActive(false);
    const t3 = Date.now();
    h.markConversationActiveAfterSend(key, t3);
    assert.equal(h.getSocialV2State(key).passiveFollowupStreak, 3);
    assert.equal(h.getSocialV2State(key).hotUntil - t3, 120_000);
    await sendPassiveIncoming('9004');
    assert.equal(pendingDelayMs(), 30_000);

    // Direct P1 wake (@mention) resets passive streak back to 0 and restores snappy 5000ms debounce & full 240000ms hot window.
    h.queueDesktopAttentionSignal({ key, kind: 'group', id: '456', reason: 'atMention', sender: '群友', senderId: '999', messageId: '9005', seq: 5 });
    assert.equal(h.getSocialV2State(key).passiveFollowupStreak, 0);
    const t4 = Date.now();
    h.markConversationActiveAfterSend(key, t4);
    assert.equal(h.getSocialV2State(key).hotUntil - t4, 240_000);
    await sendPassiveIncoming('9006');
    assert.equal(pendingDelayMs(), 5_000);
  } finally {
    await h.close();
  }
});
