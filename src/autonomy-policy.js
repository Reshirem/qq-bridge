// Pure policy for the single autonomous QQ-session runtime.
// Keep this small and deterministic so wake/read behavior is easy to audit.

/**
 * Classify an incoming event without exposing its body to the model.
 * Private messages are direct by definition. Group wake signals include a real
 * @ or verified reply to this account, a persona-card name, or a configured keyword.
 */
export function classifyIncomingWake({ kind, message, selfId, replyTargetIsSelf = false, text = '', attentionKeywords = [], roleCardNames = [], reminders = {} } = {}) {
  if (kind === 'private') return reminders.private !== false ? 'private' : null;
  if (kind !== 'group') return null;
  const self = String(selfId ?? '').trim();
  const nativeAtSelf = !!self && Array.isArray(message)
    && message.some((segment) => segment?.type === 'at' && String(segment.data?.qq ?? '') === self);
  if (nativeAtSelf && reminders.atMention !== false) return 'atMention';
  if (replyTargetIsSelf === true && reminders.reply !== false) return 'reply';
  const normalizedText = String(text ?? '').normalize('NFKC').toLocaleLowerCase();
  for (const rawName of reminders.roleCardName !== false && Array.isArray(roleCardNames) ? roleCardNames : []) {
    const name = String(rawName ?? '').trim();
    const normalizedName = name.normalize('NFKC').toLocaleLowerCase();
    if (normalizedName && normalizedText.includes(normalizedName)) return `roleCardName:${name}`;
  }
  for (const rawKeyword of reminders.keyword !== false && Array.isArray(attentionKeywords) ? attentionKeywords : []) {
    const keyword = String(rawKeyword ?? '').trim().normalize('NFKC').toLocaleLowerCase();
    if (keyword.length >= 2 && normalizedText.includes(keyword)) return `keyword:${String(rawKeyword).trim()}`;
  }
  return null;
}

// The event type and structured recipient determine a poke, never its custom wording.
export function isPokeToSelf(event) {
  const self = String(event?.self_id ?? '');
  const sender = String(event?.sender_id ?? event?.user_id ?? '');
  return event?.notice_type === 'notify' && event?.sub_type === 'poke'
    && /^[1-9]\d*$/.test(self) && /^[1-9]\d*$/.test(sender)
    && sender !== self && String(event.target_id ?? '') === self;
}

export function reminderEnabled(reason, reminders = {}) {
  if (String(reason ?? '').startsWith('未处理提醒（再次提醒）：') && reminders.unreadFollowup === false) return false;
  const base = wakeReasonBase(String(reason ?? '').replace(/^未处理提醒（再次提醒）：/, ''));
  if (base === 'friendRequest' || base === 'groupInvite') {
    return reminders[base] !== false && reminders.private !== false;
  }
  return reminders[base] !== false;
}

/**
 * Strong/direct wake signals (P1) may steer long-running turns and participate in
 * unresolved unread follow-up checks. Passive group cues (groupFollowup / groupActivity)
 * never steer mid-turn and never trigger unresolved re-reminders.
 */
export function isDirectWakeReason(reason) {
  const base = wakeReasonBase(String(reason ?? '').replace(/^未处理提醒（再次提醒）：/, ''));
  return base !== 'groupFollowup' && base !== 'groupActivity';
}

/**
 * Attention queue priority tier (lower number = higher priority):
 * 0: Protected P1 (private message, friendRequest, groupInvite)
 * 1: Direct group P1 (atMention, reply, roleCardName, keyword, poke, etc.)
 * 2: Passive hot-group follow-up (groupFollowup)
 * 3: Passive cold-group activity (groupActivity)
 */
export function attentionPriorityTier(reason) {
  const base = wakeReasonBase(String(reason ?? '').replace(/^未处理提醒（再次提醒）：/, ''));
  if (base === 'groupActivity') return 3;
  if (base === 'groupFollowup') return 2;
  if (base === 'private' || base === 'friendRequest' || base === 'groupInvite') return 0;
  return 1;
}

/**
 * Split a queued attention batch for an active turn: only direct P1 signals
 * may steer a running turn; passive P2/P3 signals must stay deferred until
 * the turn finishes.
 */
export function splitAttentionBatchForActiveTurn(batch) {
  const direct = [];
  const passive = [];
  for (const entry of Array.isArray(batch) ? batch : []) {
    const item = Array.isArray(entry) ? entry[1] : null;
    if (isDirectWakeReason(item?.reason)) direct.push(entry);
    else passive.push(entry);
  }
  return { direct, passive };
}

/**
 * Pick an entry key to evict when an attention map reaches maxSources.
 * Evicts strictly lowest priority first (P3 -> P2 -> group P1 -> private/request P1),
 * never allowing lower-priority passive cues to evict higher-priority signals,
 * and preserving protectedP1Quota slots for private/friendRequest/groupInvite items.
 * Returns null if the incoming item should not evict any existing entry.
 */
export function selectAttentionEvictionKey(queueEntries, incomingReason, { maxSources = 50, protectedP1Quota = 15 } = {}) {
  const entries = [...queueEntries];
  if (entries.length < maxSources) return null;
  const inTier = attentionPriorityTier(incomingReason);
  const buckets = [[], [], [], []];
  for (const entry of entries) {
    const [key, item] = entry;
    buckets[attentionPriorityTier(item?.reason)].push([key, item]);
  }
  // Never evict an entry of strictly higher priority for passive P2/P3 cues.
  if (buckets[3].length > 0) return buckets[3][0][0];
  if (buckets[2].length > 0) return inTier <= 2 ? buckets[2][0][0] : null;
  if (inTier >= 2) return null;
  if (buckets[1].length > 0) return buckets[1][0][0];
  // Only tier-0 (private / friendRequest / groupInvite) entries remain.
  if (inTier === 1 && buckets[0].length <= protectedP1Quota) return null;
  // Prefer evicting a seq-backed private message (recoverable from stage=0)
  // over in-memory-only friendRequest/groupInvite notifications.
  const recoverable = buckets[0].find(([, item]) => Number.isSafeInteger(item?.seq) && item.seq > 0);
  return (recoverable ?? buckets[0][0])[0];
}

/** Whether this is the first-session prompt, optionally carrying its direct trigger. */
export function isBootstrapWakeReason(reason) {
  const value = String(reason ?? '');
  return value === 'bootstrap' || value.startsWith('bootstrap:');
}

/** Remove bootstrap metadata and the sequence suffix from a wake reason. */
export function wakeReasonBase(reason) {
  let value = String(reason ?? '');
  if (value.startsWith('bootstrap:')) value = value.slice('bootstrap:'.length);
  return value.split('@seq')[0].split(':')[0];
}

/**
 * Only an actual direct event wake receives an inline snapshot. A plain manual
 * bootstrap, timer, or admin wake leaves all other buffered messages to the
 * agent's on-demand read tools.
 */
export function shouldAttachWakeSnapshot(reason) {
  const base = wakeReasonBase(reason);
  return base === 'private' || base === 'atMention' || base === 'reply';
}
