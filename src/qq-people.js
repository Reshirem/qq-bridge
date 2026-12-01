// Local structured QQ people profile store (person-centric identity layer).
// Keyed by QQ userId(s) so the agent recognizes the same person across different
// group cards and aliases without vector hallucination or cross-group privacy leaks.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const MAX_PEOPLE = 2000;
export const MAX_USER_IDS_PER_PERSON = 10;
export const MAX_ALIASES_PER_PERSON = 20;
export const MAX_GROUP_CARDS_PER_PERSON = 20;
export const MAX_NAME_CHARS = 40;
export const MAX_ALIAS_CHARS = 40;
export const MAX_NICKNAME_CHARS = 64;
export const MAX_RELATION_CHARS = 120;
export const MAX_IMPRESSION_CHARS = 300;

const USER_ID_RE = /^[1-9]\d{0,18}$/;
const GROUP_KEY_RE = /^group:[1-9]\d{0,18}$/;
const PERSON_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/i;
const GENERIC_ALIAS_STOPWORDS = new Set([
  '大佬', '群友', '哥们', '兄弟', '姐妹', '朋友', '同学', '老板', '管理', '管理员', '群主',
  '新人', '萌新', '网友', '大家', '各位', '别人', '对方', '路人', '某人', '老哥', '老铁',
]);

const copy = (value) => structuredClone(value);

function cleanSingleLine(value, maxChars) {
  const s = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  return Array.from(s).slice(0, maxChars).join('');
}

function cleanMultiLine(value, maxChars) {
  const s = String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (!s) return '';
  return Array.from(s).slice(0, maxChars).join('');
}

function fold(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase();
}

function foldCompact(value) {
  return fold(value).replace(/\s+/gu, '');
}

export function normalizeQQUserId(raw) {
  const s = String(raw ?? '').trim();
  return USER_ID_RE.test(s) ? s : '';
}

function normalizeAliasesList(raw, maxItems = MAX_ALIASES_PER_PERSON) {
  const list = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' ? raw.split(/[,，、;\n]+/) : []);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const cleaned = cleanSingleLine(item, MAX_ALIAS_CHARS);
    if (!cleaned) continue;
    const key = foldCompact(cleaned);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeUserIdsList(raw) {
  const list = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' ? raw.split(/[\s,，、;]+/) : []);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const uid = normalizeQQUserId(item);
    if (!uid || seen.has(uid)) continue;
    seen.add(uid);
    out.push(uid);
    if (out.length >= MAX_USER_IDS_PER_PERSON) break;
  }
  return out;
}

function normalizeGroupCards(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = [];
  for (const [key, val] of Object.entries(raw)) {
    if (!GROUP_KEY_RE.test(key)) continue;
    const card = typeof val === 'string'
      ? cleanSingleLine(val, MAX_NICKNAME_CHARS)
      : cleanSingleLine(val?.card, MAX_NICKNAME_CHARS);
    if (!card) continue;
    const seenAt = typeof val?.seenAt === 'string' && val.seenAt.trim() ? val.seenAt.trim() : '';
    entries.push([key, { card, seenAt }]);
  }
  entries.sort((a, b) => String(b[1].seenAt || '').localeCompare(String(a[1].seenAt || '')));
  return Object.fromEntries(entries.slice(0, MAX_GROUP_CARDS_PER_PERSON));
}

function isoTime(now) {
  if (now instanceof Date) return now.toISOString();
  if (typeof now === 'number' && Number.isFinite(now)) return new Date(now).toISOString();
  if (typeof now === 'string' && now.trim()) return now.trim();
  return new Date().toISOString();
}

function normalizeStoredPerson(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' && PERSON_ID_RE.test(raw.id.trim()) ? raw.id.trim() : '';
  const userIds = normalizeUserIdsList(raw.userIds);
  if (!id || userIds.length === 0) return null;
  const source = ['auto', 'learned', 'agent', 'manual'].includes(raw.source) ? raw.source : 'auto';
  return {
    id,
    userIds,
    name: cleanSingleLine(raw.name, MAX_NAME_CHARS),
    aliases: normalizeAliasesList(raw.aliases),
    qqNickname: cleanSingleLine(raw.qqNickname, MAX_NICKNAME_CHARS),
    groupCards: normalizeGroupCards(raw.groupCards),
    relation: cleanSingleLine(raw.relation, MAX_RELATION_CHARS),
    impression: cleanMultiLine(raw.impression, MAX_IMPRESSION_CHARS),
    confirmed: raw.confirmed === true,
    source,
    seenCount: Math.max(0, Math.round(Number(raw.seenCount) || 0)),
    firstSeenAt: typeof raw.firstSeenAt === 'string' ? raw.firstSeenAt : '',
    lastSeenAt: typeof raw.lastSeenAt === 'string' ? raw.lastSeenAt : '',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
  };
}

function hasCuratedMetadata(person) {
  return Boolean(
    person.confirmed
    || person.source !== 'auto'
    || person.name
    || person.relation
    || person.impression
    || person.aliases.length > 0
    || person.userIds.length > 1
  );
}

/**
 * Retention weight score for capacity eviction (lower score = evicted sooner).
 * Freshly seen people receive a high recency floor so a 1-time newcomer is not
 * immediately evicted; old AND rarely seen passersby score lowest.
 * Confirmed or manual entries are protected outside this function.
 */
export function personRetentionScore(person, nowMs = Date.now()) {
  const seen = Math.max(0, Number(person?.seenCount) || 0);
  const lastMs = Date.parse(person?.lastSeenAt || person?.updatedAt || person?.firstSeenAt || '');
  const ageDays = Number.isFinite(lastMs) ? Math.max(0, (nowMs - lastMs) / 86_400_000) : 365;
  // High freshness weight (0d: 30, 7d: 20.5, 15d: 15, 30d: 10, 90d: 4.3, 180d: 2.3)
  const recencyScore = 30 / (1 + ageDays / 15);
  // Logarithmic frequency weight (1: 2.5, 5: 6.5, 20: 11.0, 100: 16.6)
  const frequencyScore = Math.log2(1 + seen) * 2.5;
  const groupCount = Object.keys(person?.groupCards || {}).length;
  const multiGroupBonus = Math.min(6, Math.max(0, groupCount - 1) * 2);
  const hasProfile = Boolean(
    person?.name
    || person?.relation
    || person?.impression
    || (person?.aliases?.length || 0) > 0
  );
  const curatedBonus = (hasProfile ? 6 : 0)
    + (person?.source === 'agent' ? 6 : 0)
    + ((person?.userIds?.length || 0) > 1 ? 8 : 0);
  return recencyScore + frequencyScore + multiGroupBonus + curatedBonus;
}

export function writePeopleJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function matchesAliasInText(compactText, candidate) {
  const term = foldCompact(candidate);
  if (!term || Array.from(term).length < 2) return false;
  if (/^[a-z0-9]+$/.test(term)) {
    // Avoid matching short ASCII substrings inside unrelated words/URLs.
    if (term.length < 3) return false;
    return new RegExp(`(?<![a-z0-9])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'i').test(compactText);
  }
  return compactText.includes(term);
}

export function createPeopleStore(file, {
  persist = writePeopleJson,
  maxPeople = MAX_PEOPLE,
  flushDelayMs = 1500,
} = {}) {
  const initial = readJson(file);
  if (fs.existsSync(file) && (!initial || initial.version !== 1 || !Array.isArray(initial.people))) {
    throw new Error('人物画像库格式错误，拒绝覆盖原文件');
  }
  const people = [];
  const byId = new Map();
  const byUserId = new Map();

  function rebuildIndexes() {
    byId.clear();
    byUserId.clear();
    for (const person of people) {
      byId.set(person.id, person);
      for (const uid of person.userIds) {
        byUserId.set(uid, person);
      }
    }
  }

  if (initial) {
    const seenIds = new Set();
    const seenUids = new Set();
    for (const raw of initial.people) {
      const normalized = normalizeStoredPerson(raw);
      if (!normalized) {
        throw new Error('人物画像库包含损坏条目，拒绝覆盖原文件');
      }
      if (seenIds.has(normalized.id)) {
        throw new Error(`人物画像库存在重复 id（${normalized.id}），拒绝覆盖原文件`);
      }
      for (const uid of normalized.userIds) {
        if (seenUids.has(uid)) {
          throw new Error(`人物画像库存在重复绑定 QQ 号（${uid}），拒绝覆盖原文件`);
        }
        seenUids.add(uid);
      }
      seenIds.add(normalized.id);
      people.push(normalized);
    }
    rebuildIndexes();
  }

  let dirty = false;
  let flushTimer = null;

  function saveNow() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    persist(file, { version: 1, people });
    dirty = false;
  }

  function scheduleSave() {
    dirty = true;
    if (flushDelayMs <= 0) {
      saveNow();
      return;
    }
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (!dirty) return;
      try {
        persist(file, { version: 1, people });
        dirty = false;
      } catch {
        // Keep dirty flag so next flush or shutdown retries.
      }
    }, flushDelayMs);
    flushTimer.unref?.();
  }

  function flush() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!dirty) return;
    persist(file, { version: 1, people });
    dirty = false;
  }

  function makeNewId() {
    for (let i = 0; i < 8; i++) {
      const candidate = `p_${crypto.randomBytes(6).toString('hex')}`;
      if (!byId.has(candidate)) return candidate;
    }
    return `p_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  }

  function evictOnePerson(now) {
    const nowMs = (() => {
      if (now instanceof Date) return now.getTime();
      if (typeof now === 'number' && Number.isFinite(now)) return now;
      const parsed = Date.parse(String(now || ''));
      return Number.isFinite(parsed) ? parsed : Date.now();
    })();
    let victim = null;
    let victimScore = Infinity;
    for (const person of people) {
      if (person.confirmed || person.source === 'manual') continue;
      const score = personRetentionScore(person, nowMs);
      if (
        !victim
        || score < victimScore - 1e-9
        || (Math.abs(score - victimScore) <= 1e-9 && (
          (person.seenCount || 0) < (victim.seenCount || 0)
          || ((person.seenCount || 0) === (victim.seenCount || 0)
            && String(person.lastSeenAt || '').localeCompare(String(victim.lastSeenAt || '')) < 0)
        ))
      ) {
        victim = person;
        victimScore = score;
      }
    }
    if (!victim) return false;
    const idx = people.indexOf(victim);
    if (idx >= 0) people.splice(idx, 1);
    byId.delete(victim.id);
    for (const uid of victim.userIds) {
      if (byUserId.get(uid) === victim) byUserId.delete(uid);
    }
    return true;
  }

  function pruneGroupCards(person) {
    const entries = Object.entries(person.groupCards);
    if (entries.length <= MAX_GROUP_CARDS_PER_PERSON) return;
    entries.sort((a, b) => String(b[1]?.seenAt || '').localeCompare(String(a[1]?.seenAt || '')));
    person.groupCards = Object.fromEntries(entries.slice(0, MAX_GROUP_CARDS_PER_PERSON));
  }

  function observe({ userId, key = '', card = '', nickname = '', ignoreUserId = '', now } = {}) {
    const uid = normalizeQQUserId(userId);
    if (!uid) return null;
    if (ignoreUserId && uid === String(ignoreUserId).trim()) return null;
    const ts = isoTime(now);
    const cleanNick = cleanSingleLine(nickname, MAX_NICKNAME_CHARS);
    const cleanCard = cleanSingleLine(card, MAX_NICKNAME_CHARS);
    const usefulNick = cleanNick && cleanNick !== uid ? cleanNick : '';
    const usefulCard = cleanCard && cleanCard !== uid ? cleanCard : '';
    const validGroupKey = GROUP_KEY_RE.test(String(key ?? '').trim()) ? String(key).trim() : '';

    let person = byUserId.get(uid);
    let structuralChange = false;
    if (!person) {
      if (people.length >= maxPeople && !evictOnePerson(ts)) return null;
      person = {
        id: makeNewId(),
        userIds: [uid],
        name: '',
        aliases: [],
        qqNickname: usefulNick,
        groupCards: validGroupKey && usefulCard ? { [validGroupKey]: { card: usefulCard, seenAt: ts } } : {},
        relation: '',
        impression: '',
        confirmed: false,
        source: 'auto',
        seenCount: 1,
        firstSeenAt: ts,
        lastSeenAt: ts,
        updatedAt: ts,
      };
      people.push(person);
      byId.set(person.id, person);
      byUserId.set(uid, person);
      structuralChange = true;
    } else {
      person.seenCount = (person.seenCount || 0) + 1;
      person.lastSeenAt = ts;
      if (usefulNick && person.qqNickname !== usefulNick) {
        person.qqNickname = usefulNick;
        person.updatedAt = ts;
        structuralChange = true;
      }
      if (validGroupKey && usefulCard) {
        const existingCard = person.groupCards[validGroupKey];
        if (!existingCard || existingCard.card !== usefulCard) {
          person.groupCards[validGroupKey] = { card: usefulCard, seenAt: ts };
          pruneGroupCards(person);
          person.updatedAt = ts;
          structuralChange = true;
        } else {
          existingCard.seenAt = ts;
        }
      }
    }
    if (structuralChange) scheduleSave();
    return copy(person);
  }

  function observeGroupMembers(groupKey, members, { ignoreUserId = '', now } = {}) {
    if (!GROUP_KEY_RE.test(String(groupKey ?? '').trim()) || !Array.isArray(members)) return 0;
    const ts = isoTime(now);
    let observed = 0;
    for (const member of members) {
      if (!member || typeof member !== 'object') continue;
      const uid = member.user_id ?? member.userId;
      const card = member.card ?? '';
      const nickname = member.nickname ?? member.nick ?? '';
      if (observe({ userId: uid, key: groupKey, card, nickname, ignoreUserId, now: ts })) {
        observed += 1;
      }
    }
    return observed;
  }

  function resolveDisplayName(userId, key = '') {
    const uid = normalizeQQUserId(userId);
    if (!uid) return '';
    const person = byUserId.get(uid);
    if (!person) return '';
    const gKey = GROUP_KEY_RE.test(String(key ?? '').trim()) ? String(key).trim() : '';
    if (gKey && person.groupCards[gKey]?.card) return person.groupCards[gKey].card;
    if (person.qqNickname) return person.qqNickname;
    if (person.name) return person.name;
    return '';
  }

  function getById(id) {
    const person = byId.get(String(id ?? '').trim());
    return person ? copy(person) : null;
  }

  function getByUserId(userId) {
    const uid = normalizeQQUserId(userId);
    if (!uid) return null;
    const person = byUserId.get(uid);
    return person ? copy(person) : null;
  }

  function matchesQuery(person, rawQuery) {
    const q = foldCompact(rawQuery);
    if (!q) return true;
    if (person.userIds.some((uid) => uid.includes(q))) return true;
    if (foldCompact(person.name).includes(q)) return true;
    if (foldCompact(person.qqNickname).includes(q)) return true;
    if (foldCompact(person.relation).includes(q)) return true;
    if (foldCompact(person.impression).includes(q)) return true;
    if (person.aliases.some((alias) => foldCompact(alias).includes(q))) return true;
    for (const [gKey, entry] of Object.entries(person.groupCards)) {
      if (foldCompact(gKey).includes(q) || foldCompact(entry?.card).includes(q)) return true;
    }
    return false;
  }

  function matchRank(person, rawQuery) {
    const q = foldCompact(rawQuery);
    if (!q) return 0;
    if (person.userIds.includes(q)) return 4;
    if (foldCompact(person.name) === q || person.aliases.some((a) => foldCompact(a) === q)) return 3;
    if (foldCompact(person.name).includes(q) || person.aliases.some((a) => foldCompact(a).includes(q))) return 2;
    return 1;
  }

  function list({ query = '', key = '', onlyNamed = false, confirmedOnly = false, offset = 0, limit = 100 } = {}) {
    const cleanKey = GROUP_KEY_RE.test(String(key ?? '').trim()) ? String(key).trim() : '';
    const q = String(query ?? '').trim();
    const filtered = people.filter((p) => {
      if (confirmedOnly && !p.confirmed) return false;
      if (onlyNamed && !hasCuratedMetadata(p)) return false;
      if (cleanKey && !p.groupCards[cleanKey]) return false;
      return matchesQuery(p, q);
    });
    filtered.sort((a, b) => (
      matchRank(b, q) - matchRank(a, q)
      || Number(b.confirmed) - Number(a.confirmed)
      || Number(hasCuratedMetadata(b)) - Number(hasCuratedMetadata(a))
      || String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || ''))
    ));
    const safeOffset = Math.max(0, Math.round(Number(offset) || 0));
    const safeLimit = Math.max(1, Math.min(500, Math.round(Number(limit) || 100)));
    const namedCount = people.filter(hasCuratedMetadata).length;
    const confirmedCount = people.filter((p) => p.confirmed).length;
    return {
      total: filtered.length,
      totalAll: people.length,
      namedCount,
      confirmedCount,
      offset: safeOffset,
      limit: safeLimit,
      items: filtered.slice(safeOffset, safeOffset + safeLimit).map(copy),
    };
  }

  function formatCompactProfile(person, {
    userId,
    currentKey = '',
    pageSenders = new Set(),
    ownerQQ = null,
    mentionedByAlias = false,
  } = {}) {
    const ownerStr = ownerQQ != null ? normalizeQQUserId(ownerQQ) : '';
    const isOwner = Boolean(ownerStr && (userId === ownerStr || person?.userIds?.includes(ownerStr)));
    const profile = {};
    if (person?.name) profile.name = person.name;
    if (person?.aliases?.length) profile.aliases = person.aliases.slice(0, 8);

    const seenOnPage = new Set([...pageSenders].map(foldCompact).filter(Boolean));
    const currentCard = currentKey && person?.groupCards?.[currentKey]?.card ? person.groupCards[currentKey].card : '';
    if (currentCard) seenOnPage.add(foldCompact(currentCard));

    if (person?.qqNickname) {
      const nickFold = foldCompact(person.qqNickname);
      if (!seenOnPage.has(nickFold) && nickFold !== foldCompact(person.name)) {
        profile.qqNickname = person.qqNickname;
      }
    }

    const otherCards = [];
    const seenOther = new Set([
      ...seenOnPage,
      foldCompact(person?.name),
      foldCompact(person?.qqNickname),
      ...(person?.aliases || []).map(foldCompact),
    ].filter(Boolean));
    if (person?.groupCards) {
      const sortedCards = Object.entries(person.groupCards)
        .filter(([gKey]) => gKey !== currentKey)
        .sort((a, b) => String(b[1]?.seenAt || '').localeCompare(String(a[1]?.seenAt || '')));
      for (const [, entry] of sortedCards) {
        const card = entry?.card;
        const cf = foldCompact(card);
        if (!card || !cf || seenOther.has(cf)) continue;
        seenOther.add(cf);
        otherCards.push(card);
        if (otherCards.length >= 5) break;
      }
    }
    if (otherCards.length > 0) profile.otherCards = otherCards;
    if (person?.relation) profile.relation = person.relation;
    if (person?.impression) profile.impression = person.impression;
    if (isOwner) profile.isOwner = true;
    if (person && person.userIds.length > 1) {
      const linked = person.userIds.filter((uid) => uid !== userId);
      if (linked.length > 0) profile.linkedUserIds = linked;
    }
    if (person?.confirmed) profile.confirmed = true;
    if (mentionedByAlias) profile.mentionedByAlias = true;

    const meaningfulKeys = Object.keys(profile).filter((k) => k !== 'mentionedByAlias');
    if (meaningfulKeys.length === 0) return null;
    return profile;
  }

  function resolveForMessages({ key = '', messages = [], ownerQQ = null, selfUserId = '', maxPeople: cap = 20 } = {}) {
    const currentKey = GROUP_KEY_RE.test(String(key ?? '').trim()) ? String(key).trim() : '';
    const selfStr = normalizeQQUserId(selfUserId);
    const senderNamesByUid = new Map();
    const directUids = [];
    const seenDirect = new Set();
    const textParts = [];

    const addDirect = (rawUid, senderName = '') => {
      const uid = normalizeQQUserId(rawUid);
      if (!uid || (selfStr && uid === selfStr)) return;
      if (!seenDirect.has(uid)) {
        seenDirect.add(uid);
        directUids.push(uid);
      }
      if (senderName) {
        let set = senderNamesByUid.get(uid);
        if (!set) {
          set = new Set();
          senderNamesByUid.set(uid, set);
        }
        set.add(String(senderName));
      }
    };

    for (const msg of Array.isArray(messages) ? messages : []) {
      if (!msg || typeof msg !== 'object') continue;
      if (msg.isSelf !== true) addDirect(msg.userId, msg.sender);
      if (msg.replyTo && typeof msg.replyTo === 'object') {
        addDirect(msg.replyTo.userId, msg.replyTo.sender);
      }
      const txt = String(msg.plain || msg.text || '').trim();
      if (txt) textParts.push(txt);
    }

    const result = {};
    const includedPersonIds = new Set();
    let count = 0;

    for (const uid of directUids) {
      if (count >= cap) break;
      const person = byUserId.get(uid) || null;
      const compact = formatCompactProfile(person, {
        userId: uid,
        currentKey,
        pageSenders: senderNamesByUid.get(uid) || new Set(),
        ownerQQ,
      });
      if (!compact) continue;
      result[uid] = compact;
      if (person) includedPersonIds.add(person.id);
      count += 1;
    }

    // Secondary recall: aliases/names explicitly mentioned in chat text.
    // Restricted to people seen in this conversation or core/confirmed relations
    // to prevent leaking unrelated strangers across groups.
    const compactText = foldCompact(textParts.join('\n'));
    if (compactText && count < cap) {
      const ownerStr = ownerQQ != null ? normalizeQQUserId(ownerQQ) : '';
      const privateTargetUid = /^private:([1-9]\d{0,18})$/.exec(String(key ?? '').trim())?.[1] || '';
      const candidates = people.filter((person) => {
        if (includedPersonIds.has(person.id)) return false;
        if (selfStr && person.userIds.length === 1 && person.userIds[0] === selfStr) return false;
        const inThisSource = (currentKey && Boolean(person.groupCards[currentKey]))
          || (privateTargetUid && person.userIds.includes(privateTargetUid));
        const isCore = person.confirmed || Boolean(person.relation) || (ownerStr && person.userIds.includes(ownerStr));
        return inThisSource || isCore;
      });
      candidates.sort((a, b) => (
        Number(b.confirmed) - Number(a.confirmed)
        || Number(Boolean(b.relation)) - Number(Boolean(a.relation))
        || String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || ''))
      ));
      for (const person of candidates) {
        if (count >= cap) break;
        const inThisSource = (currentKey && Boolean(person.groupCards[currentKey]))
          || (privateTargetUid && person.userIds.includes(privateTargetUid));
        const terms = [];
        if (person.name) terms.push(person.name);
        for (const alias of person.aliases) terms.push(alias);
        if (inThisSource) {
          for (const [gKey, entry] of Object.entries(person.groupCards)) {
            if (gKey !== currentKey && entry?.card) terms.push(entry.card);
          }
        }
        if (!terms.some((term) => matchesAliasInText(compactText, term))) continue;
        const primaryUid = person.userIds.find((uid) => uid !== selfStr) || person.userIds[0];
        if (!primaryUid || result[primaryUid]) continue;
        const compact = formatCompactProfile(person, {
          userId: primaryUid,
          currentKey,
          ownerQQ,
          mentionedByAlias: true,
        });
        if (!compact) continue;
        result[primaryUid] = compact;
        includedPersonIds.add(person.id);
        count += 1;
      }
    }

    return count > 0 ? result : null;
  }

  function searchForAgent({ userId = '', query = '', key = '', limit = 20, ownerQQ = null } = {}) {
    const ownerStr = ownerQQ != null ? normalizeQQUserId(ownerQQ) : '';
    const formatAgentItem = (person) => {
      const isOwner = Boolean(ownerStr && person.userIds.includes(ownerStr));
      return {
        userId: person.userIds[0],
        ...(person.userIds.length > 1 ? { userIds: [...person.userIds] } : {}),
        ...(person.name ? { name: person.name } : {}),
        ...(person.aliases.length ? { aliases: [...person.aliases] } : {}),
        ...(person.qqNickname ? { qqNickname: person.qqNickname } : {}),
        ...(Object.keys(person.groupCards).length ? {
          groupCards: Object.fromEntries(Object.entries(person.groupCards).map(([k, v]) => [k, v.card])),
        } : {}),
        ...(person.relation ? { relation: person.relation } : {}),
        ...(person.impression ? { impression: person.impression } : {}),
        ...(isOwner ? { isOwner: true } : {}),
        ...(person.confirmed ? { confirmed: true } : {}),
      };
    };

    const uid = normalizeQQUserId(userId);
    if (uid) {
      const person = byUserId.get(uid);
      if (person) return { found: true, person: formatAgentItem(person) };
      if (ownerStr && uid === ownerStr) {
        return { found: false, person: { userId: uid, isOwner: true } };
      }
      return { found: false, person: null };
    }

    const q = String(query ?? '').trim();
    const res = list({
      query: q,
      key,
      onlyNamed: !q,
      limit: Math.max(1, Math.min(50, Math.round(Number(limit) || 20))),
    });
    return {
      total: res.total,
      people: res.items.map(formatAgentItem),
    };
  }

  function upsertByAgent({
    userId,
    name,
    addAliases,
    removeAliases,
    relation,
    impression,
    now,
  } = {}) {
    const uid = normalizeQQUserId(userId);
    if (!uid) throw Object.assign(new Error('userId 必须是有效的正整数 QQ 号'), { statusCode: 400 });
    const ts = isoTime(now);
    let person = byUserId.get(uid);
    let created = false;
    if (!person) {
      if (people.length >= maxPeople && !evictOnePerson(ts)) {
        throw Object.assign(new Error('人物画像库已满，请在控制台清理后重试'), { statusCode: 507 });
      }
      person = {
        id: makeNewId(),
        userIds: [uid],
        name: '',
        aliases: [],
        qqNickname: '',
        groupCards: {},
        relation: '',
        impression: '',
        confirmed: false,
        source: 'agent',
        seenCount: 0,
        firstSeenAt: ts,
        lastSeenAt: ts,
        updatedAt: ts,
      };
      people.push(person);
      byId.set(person.id, person);
      byUserId.set(uid, person);
      created = true;
    }

    const lockedFields = [];
    const applyTextField = (field, rawVal, cleaner) => {
      if (rawVal === undefined) return;
      const next = cleaner(rawVal);
      if (person.confirmed && person[field] && person[field] !== next) {
        lockedFields.push(field);
        return;
      }
      person[field] = next;
    };

    applyTextField('name', name, (v) => cleanSingleLine(v, MAX_NAME_CHARS));
    applyTextField('relation', relation, (v) => cleanSingleLine(v, MAX_RELATION_CHARS));
    applyTextField('impression', impression, (v) => cleanMultiLine(v, MAX_IMPRESSION_CHARS));

    const toAdd = normalizeAliasesList(addAliases);
    if (toAdd.length > 0) {
      person.aliases = normalizeAliasesList([...person.aliases, ...toAdd]);
    }
    const toRemove = normalizeAliasesList(removeAliases);
    if (toRemove.length > 0) {
      if (person.confirmed) {
        lockedFields.push('aliases');
      } else {
        const removeSet = new Set(toRemove.map(foldCompact));
        person.aliases = person.aliases.filter((a) => !removeSet.has(foldCompact(a)));
      }
    }

    if (person.source === 'auto') person.source = 'agent';
    person.updatedAt = ts;
    saveNow();
    return { person: copy(person), created, lockedFields };
  }

  function saveManual({
    id = '',
    userIds,
    name = '',
    aliases = [],
    relation = '',
    impression = '',
    confirmed = false,
    now,
  } = {}) {
    const cleanUids = normalizeUserIdsList(userIds);
    if (cleanUids.length === 0) {
      throw Object.assign(new Error('至少需要填写一个有效的正整数 QQ 号'), { statusCode: 400 });
    }
    const ts = isoTime(now);
    const cleanId = String(id ?? '').trim();
    let person = cleanId ? byId.get(cleanId) : null;
    if (cleanId && !person) {
      throw Object.assign(new Error('未找到指定的人物画像记录'), { statusCode: 404 });
    }
    for (const uid of cleanUids) {
      const owner = byUserId.get(uid);
      if (owner && owner !== person) {
        throw Object.assign(
          new Error(`QQ 号 ${uid} 已绑定在另一条人物画像（${owner.name || owner.qqNickname || owner.id}）下，请使用「合并」功能合并大小号`),
          { statusCode: 409 },
        );
      }
    }

    let created = false;
    if (!person) {
      if (people.length >= maxPeople && !evictOnePerson(ts)) {
        throw Object.assign(new Error('人物画像库已满，请先删除不需要的记录'), { statusCode: 507 });
      }
      person = {
        id: makeNewId(),
        userIds: cleanUids,
        name: cleanSingleLine(name, MAX_NAME_CHARS),
        aliases: normalizeAliasesList(aliases),
        qqNickname: '',
        groupCards: {},
        relation: cleanSingleLine(relation, MAX_RELATION_CHARS),
        impression: cleanMultiLine(impression, MAX_IMPRESSION_CHARS),
        confirmed: Boolean(confirmed),
        source: 'manual',
        seenCount: 0,
        firstSeenAt: ts,
        lastSeenAt: ts,
        updatedAt: ts,
      };
      people.push(person);
      created = true;
    } else {
      person.userIds = cleanUids;
      person.name = cleanSingleLine(name, MAX_NAME_CHARS);
      person.aliases = normalizeAliasesList(aliases);
      person.relation = cleanSingleLine(relation, MAX_RELATION_CHARS);
      person.impression = cleanMultiLine(impression, MAX_IMPRESSION_CHARS);
      person.confirmed = Boolean(confirmed);
      person.source = 'manual';
      person.updatedAt = ts;
    }
    rebuildIndexes();
    saveNow();
    return { person: copy(person), created };
  }

  function mergePeople(targetId, sourceId, { now } = {}) {
    const tid = String(targetId ?? '').trim();
    const sid = String(sourceId ?? '').trim();
    if (!tid || !sid || tid === sid) {
      throw Object.assign(new Error('合并目标与来源人物不能相同且均不能为空'), { statusCode: 400 });
    }
    const target = byId.get(tid);
    const source = byId.get(sid);
    if (!target || !source) {
      throw Object.assign(new Error('未找到要合并的人物画像记录'), { statusCode: 404 });
    }
    const combinedUids = [...new Set([...target.userIds, ...source.userIds])];
    if (combinedUids.length > MAX_USER_IDS_PER_PERSON) {
      throw Object.assign(new Error(`单个人物最多关联 ${MAX_USER_IDS_PER_PERSON} 个 QQ 号`), { statusCode: 400 });
    }
    const mergedUids = normalizeUserIdsList(combinedUids);
    const ts = isoTime(now);
    const extraAliases = [];
    if (source.name && foldCompact(source.name) !== foldCompact(target.name)) {
      extraAliases.push(source.name);
    }
    target.userIds = mergedUids;
    if (!target.name && source.name) target.name = source.name;
    target.aliases = normalizeAliasesList([...target.aliases, ...extraAliases, ...source.aliases]);
    if (!target.qqNickname && source.qqNickname) target.qqNickname = source.qqNickname;
    if (!target.relation && source.relation) target.relation = source.relation;
    if (!target.impression && source.impression) target.impression = source.impression;
    target.confirmed = Boolean(target.confirmed || source.confirmed);
    target.source = 'manual';
    target.seenCount = (target.seenCount || 0) + (source.seenCount || 0);
    if (source.firstSeenAt && (!target.firstSeenAt || source.firstSeenAt < target.firstSeenAt)) {
      target.firstSeenAt = source.firstSeenAt;
    }
    if (source.lastSeenAt && (!target.lastSeenAt || source.lastSeenAt > target.lastSeenAt)) {
      target.lastSeenAt = source.lastSeenAt;
    }
    for (const [gKey, entry] of Object.entries(source.groupCards)) {
      const existing = target.groupCards[gKey];
      if (!existing || String(entry.seenAt || '') > String(existing.seenAt || '')) {
        target.groupCards[gKey] = { ...entry };
      }
    }
    pruneGroupCards(target);
    target.updatedAt = ts;

    const idx = people.indexOf(source);
    if (idx >= 0) people.splice(idx, 1);
    rebuildIndexes();
    saveNow();
    return { person: copy(target), mergedId: sid };
  }

  function deletePerson(id) {
    const cleanId = String(id ?? '').trim();
    const person = byId.get(cleanId);
    if (!person) {
      throw Object.assign(new Error('未找到指定的人物画像记录'), { statusCode: 404 });
    }
    const idx = people.indexOf(person);
    if (idx >= 0) people.splice(idx, 1);
    rebuildIndexes();
    saveNow();
    return { deleted: true, id: cleanId };
  }

  function knownContextForBatch(userIds = []) {
    const out = [];
    const seen = new Set();
    for (const rawUid of Array.isArray(userIds) ? userIds : []) {
      const uid = normalizeQQUserId(rawUid);
      if (!uid || seen.has(uid)) continue;
      seen.add(uid);
      const person = byUserId.get(uid);
      if (!person) continue;
      if (!person.name && !person.aliases.length && !person.impression && !person.relation) continue;
      out.push({
        userId: uid,
        ...(person.name ? { name: person.name } : {}),
        ...(person.aliases.length ? { aliases: person.aliases.slice(0, 8) } : {}),
        ...(person.relation ? { relation: person.relation } : {}),
        ...(person.impression ? { impression: person.impression } : {}),
        ...(person.confirmed ? { confirmed: true } : {}),
      });
    }
    return out;
  }

  function applyLearnedProposals(proposals, {
    batchMessages = [],
    key = '',
    ignoreUserId = '',
    now,
    isSecret = () => false,
  } = {}) {
    if (!Array.isArray(proposals) || proposals.length === 0) return { updated: 0, people: [] };
    const msgs = Array.isArray(batchMessages) ? batchMessages : [];
    const validUserIds = new Set();
    const evidenceIds = new Set();
    const aliasToId = new Map();
    const msgIdToId = new Map();
    msgs.forEach((m, index) => {
      if (!m || typeof m !== 'object') return;
      const uid = normalizeQQUserId(m.userId);
      if (uid && uid !== String(ignoreUserId || '').trim()) validUserIds.add(uid);
      if (typeof m.id === 'string' && m.id) {
        evidenceIds.add(m.id);
        aliasToId.set(`m${index + 1}`, m.id);
        if (m.messageId) {
          const mid = String(m.messageId);
          msgIdToId.set(mid, msgIdToId.has(mid) ? null : m.id);
        }
      }
    });
    const hasValidEvidence = (rawIds) => {
      if (!Array.isArray(rawIds) || rawIds.length === 0) return false;
      return rawIds.some((raw) => {
        if (typeof raw !== 'string') return false;
        const id = raw.trim();
        return evidenceIds.has(id) || aliasToId.has(id) || Boolean(msgIdToId.get(id));
      });
    };

    const ts = isoTime(now);
    const validGroupKey = GROUP_KEY_RE.test(String(key ?? '').trim()) ? String(key).trim() : '';
    const touchedIds = new Set();
    const updatedList = [];

    for (const item of proposals.slice(0, 15)) {
      if (!item || typeof item !== 'object') continue;
      const uid = normalizeQQUserId(item.userId);
      if (!uid || !validUserIds.has(uid)) continue;
      const confidence = Math.max(0, Math.min(1, Number(item.confidence) || 0));
      if (confidence < 0.8) continue;
      if (!hasValidEvidence(item.evidenceIds)) continue;

      const rawAliases = normalizeAliasesList(item.aliases, 6).filter((alias) => {
        const compacted = foldCompact(alias);
        if (!compacted || compacted === uid || Array.from(compacted).length < 2) return false;
        if (GENERIC_ALIAS_STOPWORDS.has(compacted)) return false;
        if (isSecret(alias)) return false;
        return true;
      });
      const rawImpression = cleanMultiLine(item.impression, MAX_IMPRESSION_CHARS);
      const safeImpression = rawImpression && !isSecret(rawImpression) ? rawImpression : '';
      if (rawAliases.length === 0 && !safeImpression) continue;

      let person = byUserId.get(uid);
      if (!person) {
        if (people.length >= maxPeople && !evictOnePerson(ts)) continue;
        person = {
          id: makeNewId(),
          userIds: [uid],
          name: '',
          aliases: [],
          qqNickname: '',
          groupCards: {},
          relation: '',
          impression: '',
          confirmed: false,
          source: 'learned',
          seenCount: 1,
          firstSeenAt: ts,
          lastSeenAt: ts,
          updatedAt: ts,
        };
        people.push(person);
        byId.set(person.id, person);
        byUserId.set(uid, person);
      }

      let changed = false;
      const currentCardFold = validGroupKey && person.groupCards[validGroupKey]?.card
        ? foldCompact(person.groupCards[validGroupKey].card)
        : '';
      const existingFold = new Set([
        foldCompact(person.name),
        foldCompact(person.qqNickname),
        currentCardFold,
        ...person.aliases.map(foldCompact),
      ].filter(Boolean));
      const freshAliases = rawAliases.filter((a) => !existingFold.has(foldCompact(a)));
      if (freshAliases.length > 0 && (!person.confirmed || confidence >= 0.85)) {
        const merged = normalizeAliasesList([...person.aliases, ...freshAliases]);
        if (merged.length > person.aliases.length) {
          person.aliases = merged;
          changed = true;
        }
      }

      if (safeImpression && !person.confirmed) {
        const canOverwriteImpression = !person.impression
          || ((person.source === 'auto' || person.source === 'learned') && confidence >= 0.85 && safeImpression.length >= person.impression.length * 0.6);
        if (canOverwriteImpression && person.impression !== safeImpression) {
          person.impression = safeImpression;
          changed = true;
        }
      }

      if (changed) {
        if (person.source === 'auto') person.source = 'learned';
        person.updatedAt = ts;
        if (!touchedIds.has(person.id)) {
          touchedIds.add(person.id);
          updatedList.push(copy(person));
        }
      }
    }

    if (touchedIds.size > 0) saveNow();
    return { updated: touchedIds.size, people: updatedList };
  }

  function snapshot() {
    return {
      version: 1,
      total: people.length,
      namedCount: people.filter(hasCuratedMetadata).length,
      confirmedCount: people.filter((p) => p.confirmed).length,
      people: people.map(copy),
    };
  }

  return {
    observe,
    observeGroupMembers,
    resolveDisplayName,
    resolveForMessages,
    knownContextForBatch,
    applyLearnedProposals,
    getById,
    getByUserId,
    list,
    searchForAgent,
    upsertByAgent,
    saveManual,
    mergePeople,
    deletePerson,
    snapshot,
    flush,
    close: flush,
  };
}
