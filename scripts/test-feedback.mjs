// 角色成长与主动反馈（src/feedback.js、MCP 工具、DSH 固定前缀与路由隔离）的离线回归测试。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import {
  FEEDBACK_SELF_KEY,
  FEEDBACK_CATEGORIES,
  FEEDBACK_STATUSES,
  FEEDBACK_DEFAULT_MAX_LENGTH,
  normalizeFeedbackKey,
  normalizeFeedbackCategory,
  normalizeFeedbackStatus,
  isValidFeedbackStatus,
  buildFeedbackEntry,
  normalizeStoredFeedbackEntry,
} from '../src/feedback.js';
import { qqChannelConfig } from '../src/qq-channel-config.js';

const bridgeSource = fs.readFileSync(new URL('../src/bridge.js', import.meta.url), 'utf8');
const mcpSource = fs.readFileSync(new URL('../src/mcp-qq.js', import.meta.url), 'utf8');
const promptModules = JSON.parse(
  fs.readFileSync(new URL('../dsh/agent-presets/desktop-agent/prompt-modules.json', import.meta.url), 'utf8')
);

test('normalizeFeedbackKey 支持省略默认 self 与合法 QQ key，拒绝非法格式', () => {
  assert.deepEqual(normalizeFeedbackKey(undefined), { key: FEEDBACK_SELF_KEY, isQQKey: false });
  assert.deepEqual(normalizeFeedbackKey(''), { key: FEEDBACK_SELF_KEY, isQQKey: false });
  assert.deepEqual(normalizeFeedbackKey('self'), { key: FEEDBACK_SELF_KEY, isQQKey: false });
  assert.deepEqual(normalizeFeedbackKey('GLOBAL'), { key: FEEDBACK_SELF_KEY, isQQKey: false });
  assert.deepEqual(normalizeFeedbackKey('group:123456'), { key: 'group:123456', isQQKey: true });
  assert.deepEqual(normalizeFeedbackKey('private:998877'), { key: 'private:998877', isQQKey: true });
  const bad = normalizeFeedbackKey('group:abc');
  assert.equal(bad.key, '');
  assert.ok(bad.error);
});

test('buildFeedbackEntry 规范化成长/功能反馈并同时脱敏 title 与 message', () => {
  const redact = (s) => s.replace(/SECRET-123/g, '[REDACTED]');
  const built = buildFeedbackEntry({
    category: 'growth',
    title: '  想变得更会查资料\n含 SECRET-123  ',
    message: '在查新游戏机制时，希望以后能更自然地整理成要点，别带 SECRET-123。',
    redact,
    id: 'fb-1',
    now: '2026-11-30T11:00:00.000Z',
  });
  assert.equal(built.ok, true);
  assert.equal(built.isQQKey, false);
  assert.deepEqual(built.entry, {
    id: 'fb-1',
    key: 'self',
    category: 'growth',
    level: 'info',
    title: '想变得更会查资料 含 [REDACTED]',
    message: '在查新游戏机制时，希望以后能更自然地整理成要点，别带 [REDACTED]。',
    status: 'open',
    time: '2026-11-30T11:00:00.000Z',
  });
});

test('buildFeedbackEntry 截断超长正文并拒绝空正文或非法分类', () => {
  const truncated = buildFeedbackEntry({
    key: 'group:123456',
    category: 'feature',
    message: 'a'.repeat(50),
    maxLength: 20,
  });
  assert.equal(truncated.ok, true);
  assert.equal(truncated.isQQKey, true);
  assert.equal(truncated.entry.message.length, 20);
  assert.ok(truncated.entry.message.endsWith('…'));

  assert.equal(buildFeedbackEntry({ category: 'feature', message: '   ' }).ok, false);
  assert.equal(buildFeedbackEntry({ category: 'invalid', message: 'hi' }).ok, false);
});

test('旧版 feedback 条目读取时向后兼容补齐默认分类与状态', () => {
  const legacy = normalizeStoredFeedbackEntry({
    time: '2026-11-29T10:00:00.000Z',
    key: 'group:123456',
    level: 'error',
    message: '旧报错',
  });
  assert.equal(legacy.category, 'issue');
  assert.equal(legacy.status, 'open');
  assert.equal(legacy.level, 'error');
  assert.equal(legacy.key, 'group:123456');
  assert.equal(normalizeFeedbackCategory('', 'info'), 'issue');
  assert.equal(normalizeFeedbackStatus('weird'), 'open');
  assert.equal(isValidFeedbackStatus('planned'), true);
  assert.equal(isValidFeedbackStatus('archived'), false);
  assert.deepEqual(FEEDBACK_CATEGORIES, ['growth', 'feature', 'experience', 'issue']);
  assert.deepEqual(FEEDBACK_STATUSES, ['open', 'planned', 'done']);
});

test('qqChannelConfig 默认 feedback.maxLength 放宽至 1000 且尊重已有自定义值', () => {
  assert.equal(qqChannelConfig().feedback.maxLength, FEEDBACK_DEFAULT_MAX_LENGTH);
  assert.equal(qqChannelConfig({ feedback: { maxLength: 500 } }).feedback.maxLength, 500);
});

test('安全边界与提示词契约：管理端反馈接口屏蔽 x-agent-token，MCP 与 DSH 前缀引导成长与功能反馈', () => {
  for (const pathName of ['/api/socialV2/feedback-clear', '/api/socialV2/feedback-delete', '/api/socialV2/feedback-status']) {
    assert.ok(bridgeSource.includes(`'${pathName}'`), `adminOnlyV2Paths 应屏蔽 ${pathName}`);
  }
  assert.match(bridgeSource, /url\.pathname === '\/api\/socialV2\/feedback' && req\.method === 'GET'/);
  assert.match(mcpSource, /'qq_report_feedback'/);
  assert.match(mcpSource, /z\.enum\(\['growth', 'feature', 'experience', 'issue'\]\)/);
  assert.match(mcpSource, /title:\s*z\.string\(\)\.optional\(\)/);
  assert.match(mcpSource, /key:\s*z\.string\(\)\.optional\(\)/);

  const computerUser = promptModules.modules.find((m) => m.id === 'computer-user');
  assert.ok(computerUser?.enabled);
  assert.match(computerUser.content, /qq_report_feedback/);
  assert.match(computerUser.content, /category="growth"/);
  assert.match(computerUser.content, /category="feature"/);
});
