// Pure, zero-host-dependency conversation drift detector for DSH compaction.
// Observes only objective structural signals in the compaction slice (no hardcoded
// catchphrase wordlists, no banned words echoed back to the model -> zero White Bear effect).

export const CALIBRATION_SECTION_HEADING = '## 表达与节奏校准';

const QQ_SEND_TOOL_LEAF_RE = /(?:^|__|\.)(?:qq_send_message|qq_reply|qq_send_group_message|qq_send_private_message|qq_send_burst)$/i;
const LOWER_ASCII_PARTICLE_RE = /[\u4e00-\u9fff]([a-z]{1,4})(?=$|[\s，。！？!?~～、…,.])/gu;
const KAOMOJI_RE = /[（(]([^)）\u4e00-\u9fff]{2,14})[)）]/gu;
const NON_ALNUM_SYMBOL_RE = /[^a-zA-Z0-9\s.,:/_-]/u;
const CLAUSE_SPLIT_RE = /[，。！？!?…\n]+/u;
const TRAILING_CJK2_RE = /([\u4e00-\u9fff]{2})[\s~～]*$/u;

// High-frequency Chinese grammatical / conversational function endings that should never
// be mistaken for an emergent catchphrase.
const COMMON_GRAMMAR_ENDINGS = new Set([
  '什么', '怎么', '这样', '那样', '这个', '那个', '一下', '一点', '可以', '没有',
  '不是', '就是', '已经', '还是', '应该', '觉得', '知道', '时候', '问题', '的话',
  '所以', '因为', '但是', '不过', '如果', '其实', '现在', '今天', '刚才', '自己',
  '大家', '东西', '地方', '情况', '感觉', '意思', '出来', '起来', '过去', '回来',
  '下去', '上去', '进去', '里面', '外面', '这边', '那边', '哪里', '这里', '那里',
  '一下', '一起', '一样', '一般', '一直', '一点', '一些', '然后', '或者', '而且',
]);

function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (block && typeof block === 'object' && block.type === 'text' ? String(block.text ?? '') : ''))
    .join('\n');
}

function parseToolArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractBubblesFromSendArgs(args) {
  if (!args || typeof args !== 'object') return [];
  const key = String(args.key ?? (args.groupId ? `group:${args.groupId}` : (args.userId ? `private:${args.userId}` : ''))).trim();
  let list = args.messages;
  if (typeof list === 'string') {
    const trimmed = list.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed);
        list = Array.isArray(parsed) ? parsed : [{ text: trimmed }];
      } catch {
        list = [{ text: trimmed }];
      }
    } else {
      list = trimmed ? [{ text: trimmed }] : [];
    }
  }
  if (!Array.isArray(list)) {
    const single = typeof args.text === 'string' ? args.text : (typeof args.message === 'string' ? args.message : '');
    list = single.trim() ? [{ text: single }] : [];
  }
  const out = [];
  for (const item of list) {
    const text = (typeof item === 'string' ? item : (typeof item?.text === 'string' ? item.text : '')).trim();
    if (!text) continue;
    out.push({ key, isGroup: key.startsWith('group:'), text });
  }
  return out;
}

function extractAssistantToolCalls(message) {
  const calls = [];
  if (!message || typeof message !== 'object') return calls;
  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool-call' || block.type === 'tool_use' || block.type === 'toolCall') {
        calls.push({
          name: String(block.name ?? block.toolName ?? ''),
          rawArgs: block.arguments ?? block.input ?? block.args,
        });
      }
    }
  }
  if (Array.isArray(message.tool_calls)) {
    for (const tc of message.tool_calls) {
      if (!tc || typeof tc !== 'object') continue;
      calls.push({
        name: String(tc.function?.name ?? tc.name ?? ''),
        rawArgs: tc.function?.arguments ?? tc.arguments ?? tc.input,
      });
    }
  }
  return calls;
}

/**
 * Walk a compaction input message array and extract sent QQ bubbles + passive hot-group wake/reply pairs.
 */
export function extractCompactionChatSignals(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const bubbles = [];
  const groupBubbleCounts = new Map();
  let hotGroupWakes = 0;
  let hotGroupReplies = 0;
  let activeHotKey = '';
  let activeHotReplied = false;

  for (const msg of list) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'user') {
      const text = extractMessageText(msg.content);
      if (text.includes('热群新消息')) {
        const match = text.match(/group:\d+/);
        activeHotKey = match ? match[0] : 'group:unknown';
        activeHotReplied = false;
        hotGroupWakes += 1;
      } else if (text.trim()) {
        activeHotKey = '';
        activeHotReplied = false;
      }
      continue;
    }
    if (msg.role !== 'assistant') continue;
    const calls = extractAssistantToolCalls(msg);
    for (const call of calls) {
      if (!QQ_SEND_TOOL_LEAF_RE.test(call.name)) continue;
      const args = parseToolArgs(call.rawArgs);
      const sent = extractBubblesFromSendArgs(args);
      for (const bubble of sent) {
        bubbles.push(bubble);
        if (bubble.isGroup) {
          groupBubbleCounts.set(bubble.key, (groupBubbleCounts.get(bubble.key) || 0) + 1);
          if (activeHotKey && !activeHotReplied && (activeHotKey === 'group:unknown' || bubble.key === activeHotKey)) {
            activeHotReplied = true;
            hotGroupReplies += 1;
          }
        }
      }
    }
  }

  let topGroupKey = '';
  let maxSameGroupBubbles = 0;
  for (const [key, count] of groupBubbleCounts) {
    if (count > maxSameGroupBubbles) {
      maxSameGroupBubbles = count;
      topGroupKey = key;
    }
  }

  return {
    bubbles,
    groupBubbles: bubbles.filter((b) => b.isGroup),
    hotGroupWakes,
    hotGroupReplies,
    maxSameGroupBubbles,
    topGroupKey,
  };
}

function topEntry(map) {
  let bestKey = '';
  let bestCount = 0;
  for (const [key, count] of map) {
    if (count > bestCount) {
      bestKey = key;
      bestCount = count;
    }
  }
  return { key: bestKey, count: bestCount };
}

/**
 * Analyze a compaction slice for emergent catchphrase lock-in or passive hot-group over-replying.
 * Purely structural and language-pattern agnostic; never returns banned words for prompt injection.
 */
export function analyzeCompactionDrift(messages, {
  minBubbles = 8,
  particleRateThreshold = 0.60,
  particleMinCount = 6,
  tildeRateThreshold = 0.70,
  clauseEndRateThreshold = 0.55,
  clauseEndMinCount = 6,
  openerRateThreshold = 0.50,
  openerMinCount = 5,
  hotWakeMin = 8,
  hotReplyRateThreshold = 0.70,
  denseHotWakeMin = 6,
  denseHotReplyRateThreshold = 0.65,
  denseGroupBubbleMin = 12,
} = {}) {
  const signals = extractCompactionChatSignals(messages);
  const { bubbles, groupBubbles, hotGroupWakes, hotGroupReplies, maxSameGroupBubbles } = signals;
  const bubbleCount = bubbles.length;
  const groupBubbleCount = groupBubbles.length;

  const particleCounts = new Map();
  const clauseEndCounts = new Map();
  let tildeEndCount = 0;

  for (const bubble of bubbles) {
    const seenParticles = new Set();
    const seenClauseEnds = new Set();
    const text = bubble.text;

    for (const match of text.matchAll(LOWER_ASCII_PARTICLE_RE)) {
      const normalized = match[1].replace(/(.)\1{2,}/g, '$1$1');
      seenParticles.add(`p:${normalized}`);
    }
    for (const match of text.matchAll(KAOMOJI_RE)) {
      if (NON_ALNUM_SYMBOL_RE.test(match[1])) {
        seenParticles.add(`k:${match[0]}`);
      }
    }
    if (/[~～]+$/u.test(text)) {
      tildeEndCount += 1;
    }

    const clauses = text.split(CLAUSE_SPLIT_RE).map((c) => c.trim()).filter((c) => c.length >= 3);
    for (const clause of clauses) {
      const cleaned = clause.replace(/[a-z]{1,4}$/u, '').trim();
      const tailMatch = cleaned.match(TRAILING_CJK2_RE);
      if (tailMatch && !COMMON_GRAMMAR_ENDINGS.has(tailMatch[1])) {
        seenClauseEnds.add(tailMatch[1]);
      }
    }

    for (const key of seenParticles) particleCounts.set(key, (particleCounts.get(key) || 0) + 1);
    for (const key of seenClauseEnds) clauseEndCounts.set(key, (clauseEndCounts.get(key) || 0) + 1);
  }

  // Opener lock-in is checked on group bubbles only so affectionate private-chat address
  // (e.g. starting messages with a family title) never false-positives.
  const openerCounts = new Map();
  for (const bubble of groupBubbles) {
    const stripped = bubble.text.replace(/^@\S+\s*/, '').trim();
    if (stripped.length < 2) continue;
    const head = stripped.slice(0, 2);
    if (/^[\u4e00-\u9fff][a-z\u4e00-\u9fff]$/u.test(head)) {
      openerCounts.set(head, (openerCounts.get(head) || 0) + 1);
    }
  }

  const topParticle = topEntry(particleCounts);
  const topClauseEnd = topEntry(clauseEndCounts);
  const topOpener = topEntry(openerCounts);

  const topTicRate = bubbleCount > 0 ? topParticle.count / bubbleCount : 0;
  const tildeRate = bubbleCount > 0 ? tildeEndCount / bubbleCount : 0;
  const topClauseEndRate = bubbleCount > 0 ? topClauseEnd.count / bubbleCount : 0;
  const topOpenerRate = groupBubbleCount > 0 ? topOpener.count / groupBubbleCount : 0;
  const hotGroupReplyRate = hotGroupWakes > 0 ? hotGroupReplies / hotGroupWakes : 0;

  const hasParticleTic = bubbleCount >= minBubbles
    && ((topParticle.count >= particleMinCount && topTicRate >= particleRateThreshold)
      || (tildeEndCount >= particleMinCount && tildeRate >= tildeRateThreshold));
  const hasClauseEndTic = bubbleCount >= minBubbles
    && topClauseEnd.count >= clauseEndMinCount
    && topClauseEndRate >= clauseEndRateThreshold;
  const hasOpenerTic = groupBubbleCount >= minBubbles
    && topOpener.count >= openerMinCount
    && topOpenerRate >= openerRateThreshold;

  const catchphraseDrift = hasParticleTic || hasClauseEndTic || hasOpenerTic;
  const overReplyDrift = (hotGroupWakes >= hotWakeMin && hotGroupReplyRate >= hotReplyRateThreshold)
    || (hotGroupWakes >= denseHotWakeMin
      && hotGroupReplyRate >= denseHotReplyRateThreshold
      && maxSameGroupBubbles >= denseGroupBubbleMin);

  return {
    triggered: catchphraseDrift || overReplyDrift,
    catchphraseDrift,
    overReplyDrift,
    bubbleCount,
    groupBubbleCount,
    hotGroupWakes,
    hotGroupReplies,
    hotGroupReplyRate,
    maxSameGroupBubbles,
    topTicRate: Math.max(topTicRate, tildeRate),
    topTicCount: Math.max(topParticle.count, tildeEndCount),
    topClauseEndRate,
    topOpenerRate,
  };
}

const CALIBRATION_SECTION_RE = /\n*##\s*表达与节奏校准[^\n]*(?:\n(?!##\s)[^\n]*)*/gu;

/** Strip any stale calibration section carried over by the summarizer model. */
export function stripCalibrationSection(blocks) {
  if (!Array.isArray(blocks)) return [];
  const out = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type !== 'text') {
      out.push({ ...block });
      continue;
    }
    const cleaned = String(block.text ?? '')
      .replace(CALIBRATION_SECTION_RE, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (cleaned) out.push({ ...block, text: cleaned });
  }
  return out;
}

/**
 * Build a pure-positive, non-sticky one-shot calibration section when real drift is detected.
 * Never names or quotes any specific catchphrase to avoid the White Bear Effect.
 */
export function buildCalibrationSection(report) {
  if (!report?.triggered) return '';
  if (report.catchphraseDrift && report.overReplyDrift) {
    return [
      `${CALIBRATION_SECTION_HEADING}（仅本段生效，下次压缩自动清除）`,
      '- 近期群聊回复偏密，表达句式与句尾语气词趋同。接下来恢复松弛独立的自然节奏：他人互聊或自己不熟的话题直接静默不回，不替别人复述或逐条点评；开口时直接说出自己的真实想法或吐槽，用干净多变的短句，收尾干脆利落。',
    ].join('\n');
  }
  if (report.catchphraseDrift) {
    return [
      `${CALIBRATION_SECTION_HEADING}（仅本段生效，下次压缩自动清除）`,
      '- 近期回复的句式与句尾语气词偏单一。接下来换着方式自然表达，句子收尾干脆利落，把注意力放回当下聊的具体内容与自己的真实态度。',
    ].join('\n');
  }
  return [
    `${CALIBRATION_SECTION_HEADING}（仅本段生效，下次压缩自动清除）`,
    '- 近期在活跃群里的被动跟进回复偏密。接下来放慢节奏、大胆沉默：别人互聊或自己不熟的话题直接略过，不逐条捧场或复述总结，只在真有新观点、想反驳调侃或被点名时再开口。',
  ].join('\n');
}

/**
 * Strip stale calibration notes, evaluate the current compaction slice, and attach
 * a one-shot positive calibration block only when objective drift is detected.
 */
export function applyCompactionDriftCalibration(summaryBlocks, messages, options) {
  const cleaned = stripCalibrationSection(summaryBlocks);
  const report = analyzeCompactionDrift(messages, options);
  const note = buildCalibrationSection(report);
  if (!note) return { summary: cleaned, report };

  const next = cleaned.map((block) => ({ ...block }));
  for (let i = next.length - 1; i >= 0; i -= 1) {
    if (next[i].type === 'text') {
      next[i] = { ...next[i], text: `${next[i].text.trimEnd()}\n\n${note}` };
      return { summary: next, report };
    }
  }
  next.push({ type: 'text', text: note });
  return { summary: next, report };
}
