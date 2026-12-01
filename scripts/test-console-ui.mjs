#!/usr/bin/env node
/** Browser checks against an isolated fixture; no live DSH, QQ, or bridge process is used. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startConsoleFixture } from './console-ui-fixture.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
let playwright;
for (const candidate of [process.env.PLAYWRIGHT_MODULE, 'playwright'].filter(Boolean)) {
  try { playwright = require(candidate); break; } catch {}
}
if (!playwright) throw new Error('Playwright is not installed. Set PLAYWRIGHT_MODULE to an existing package; this script does not install dependencies.');

const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || [
  join(process.env.PROGRAMFILES || '', 'Google/Chrome/Application/chrome.exe'),
  join(process.env['PROGRAMFILES(X86)'] || '', 'Microsoft/Edge/Application/msedge.exe'),
].find(existsSync);
const fixture = await startConsoleFixture();
const errors = [];
const blockedRequests = [];
let browser;

async function checkSleepSchedule(page) {
  const endpoint = '/api/console/desktop-agent/sleep-schedule';
  const enabled = page.locator('#desktopAgentSleepScheduleEnabled');
  const sleepTime = page.locator('#desktopAgentSleepTime');
  const wakeTime = page.locator('#desktopAgentWakeTime');
  const save = page.locator('#desktopAgentSleepScheduleSave');
  const message = page.locator('#desktopAgentSleepScheduleStatus');
  const response = schedule => ({
    ok: true, schedule: { ...schedule }, timeZone: fixture.state.desktopAgentSleepTimeZone,
    nextSleepAt: schedule.enabled ? fixture.state.desktopAgentNextSleepAt : null,
    nextWakeAt: schedule.enabled ? fixture.state.desktopAgentNextWakeAt : null,
  });
  const refresh = async () => {
    await page.locator('#desktopAgentRefresh').click();
    await page.waitForFunction(() => !document.getElementById('desktopAgentRefresh').disabled);
  };
  const saveAndWait = async () => {
    await save.click();
    await message.filter({ hasText: /^已保存/ }).waitFor();
    await page.waitForFunction(() => !document.getElementById('desktopAgentSleepScheduleSave').disabled);
  };
  await page.waitForFunction(() => !document.getElementById('desktopAgentSleepScheduleFields').disabled);
  assert.equal(await enabled.isChecked(), false, 'daily sleep is disabled by default');
  assert.equal(await sleepTime.inputValue(), '', 'sleep time starts empty');
  assert.equal(await wakeTime.inputValue(), '', 'wake time starts empty');
  const before = fixture.requests.filter(r => r.path === endpoint).length;
  await enabled.check();
  await save.click();
  await message.filter({ hasText: '启用前请填写睡觉时间和起床时间' }).waitFor();
  await sleepTime.fill('23:00');
  await wakeTime.fill('23:00');
  await save.click();
  await message.filter({ hasText: '睡觉时间与起床时间不能相同' }).waitFor();
  assert.equal(fixture.requests.filter(r => r.path === endpoint).length, before, 'invalid schedules are not posted');
  fixture.state.desktopAgentSleepTimeZone = 'Pacific/Honolulu';
  await wakeTime.fill('07:00');
  await saveAndWait();
  assert.deepEqual(fixture.requests.filter(r => r.path === endpoint).at(-1).body,
    { enabled: true, sleepTime: '23:00', wakeTime: '07:00' });
  const next = await page.locator('#desktopAgentSleepScheduleNext').textContent();
  assert.match(next, /Pacific\/Honolulu/);
  assert.match(next, /下次睡觉：.*05:00.*下次起床：.*13:00/, 'next dates use the bridge timezone');
  fixture.state.desktopAgentSleeping = true;
  await refresh();
  assert.match(await page.locator('#desktopAgentStatus').textContent(), /下次起床.*13:00.*Pacific\/Honolulu/);
  assert.doesNotMatch(await page.locator('#desktopAgentStatus').textContent(), /不会自动唤醒/);

  await sleepTime.fill('22:30');
  await refresh();
  assert.equal(await sleepTime.inputValue(), '22:30', 'status polling preserves unsaved times');
  const rejectSave = route => route.request().method() === 'POST'
    ? route.fulfill({ json: { ok: false, error: '测试保存失败' } }) : route.continue();
  await page.route('**' + endpoint, rejectSave);
  await save.click();
  await message.filter({ hasText: '保存失败：测试保存失败' }).waitFor();
  assert.equal(await sleepTime.inputValue(), '22:30', 'failed saves preserve the draft');
  await page.unroute('**' + endpoint, rejectSave);

  // Hold an older status response until a newer POST has completed.
  const oldStatus = {
    ok: true, dshReady: true, presetAvailable: true, sessionId: 'mock-desktop-agent-session',
    found: true, running: false, agentAvailable: true, lifecycle: 'sleeping',
    sleepSchedule: response({ enabled: false, sleepTime: '', wakeTime: '' }),
  };
  let releaseStatus, statusStarted;
  const holdStatus = new Promise(resolve => { releaseStatus = resolve; });
  const statusSeen = new Promise(resolve => { statusStarted = resolve; });
  const delayedStatus = async route => {
    statusStarted();
    await holdStatus;
    await route.fulfill({ json: oldStatus });
  };
  await page.route('**/api/console/desktop-agent', delayedStatus);
  await page.locator('#desktopAgentRefresh').click();
  await statusSeen;
  await saveAndWait();
  releaseStatus();
  await page.waitForFunction(() => !document.getElementById('desktopAgentRefresh').disabled);
  await page.unroute('**/api/console/desktop-agent', delayedStatus);
  assert.equal(await enabled.isChecked(), true, 'old status cannot overwrite a saved schedule');
  assert.equal(await sleepTime.inputValue(), '22:30');
  assert.match(await page.locator('#desktopAgentSleepScheduleNext').textContent(), /已保存：已启用/);

  // The user may continue editing while a save is in flight.
  let releaseSave, saveStarted;
  const holdSave = new Promise(resolve => { releaseSave = resolve; });
  const saveSeen = new Promise(resolve => { saveStarted = resolve; });
  const delayedSave = async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const submitted = route.request().postDataJSON();
    saveStarted();
    await holdSave;
    fixture.state.desktopAgentSleepSchedule = { ...submitted };
    await route.fulfill({ json: response(submitted) });
  };
  await page.route('**' + endpoint, delayedSave);
  await sleepTime.fill('22:15');
  await save.click();
  await saveSeen;
  await wakeTime.fill('08:15');
  await refresh();
  assert.equal(await wakeTime.inputValue(), '08:15', 'a refresh during saving preserves new edits');
  releaseSave();
  await message.filter({ hasText: '已保存；仍有新修改未保存' }).waitFor();
  await page.unroute('**' + endpoint, delayedSave);
  assert.equal(await sleepTime.inputValue(), '22:15');
  assert.equal(await wakeTime.inputValue(), '08:15', 'save response cannot replace edits made during that save');
  assert.equal(fixture.state.desktopAgentSleepSchedule.wakeTime, '07:00');
  await refresh();
  assert.equal(await wakeTime.inputValue(), '08:15', 'later refresh still preserves the draft');
  await saveAndWait();
  assert.equal(fixture.state.desktopAgentSleepSchedule.wakeTime, '08:15');

  await enabled.uncheck();
  const beforeDisabledSave = fixture.requests.filter(r => r.path === endpoint).length;
  await wakeTime.fill(await sleepTime.inputValue());
  await save.click();
  await message.filter({ hasText: '睡觉时间与起床时间不能相同' }).waitFor();
  assert.equal(fixture.requests.filter(r => r.path === endpoint).length, beforeDisabledSave,
    'disabled schedules also reject matching nonempty times before posting');
  await sleepTime.fill('');
  await wakeTime.fill('');
  await saveAndWait();
  assert.deepEqual(fixture.state.desktopAgentSleepSchedule, { enabled: false, sleepTime: '', wakeTime: '' },
    'disabling permits empty times');
  assert.match(await page.locator('#desktopAgentStatus').textContent(), /睡眠中；定时起床未启用/,
    'disabling the schedule does not wake the sleeping character');
  assert.match(await page.locator('#desktopAgentSleepScheduleNext').textContent(), /下次睡觉：未安排.*下次起床：未安排/);
  for (const width of [760, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `sleep schedule fits ${width}px`);
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  fixture.state.desktopAgentSleeping = false;
  fixture.state.desktopAgentSleepTimeZone = 'Asia/Shanghai';
  await refresh();
}

try {
  browser = await playwright.chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === fixture.url) return route.continue();
    blockedRequests.push(url.href);
    return route.abort('blockedbyclient');
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(`${message.text()} (${message.location().url})`); });
  page.on('dialog', dialog => dialog.accept());
  async function openPage(view) {
    const tab = page.locator('.section-tabs [data-view="' + view + '"]');
    const group = await tab.count() ? await tab.evaluate(el => el.closest('nav').dataset.group) : view;
    await page.locator('#mainNav [data-view="' + group + '"]').click();
    if (group !== view) await tab.click();
  }
  await page.goto(fixture.url + '/?view=overview');
  await page.locator('#modules[aria-busy="false"]').waitFor();
  assert.equal(await page.locator('.module').count(), 4);
  await page.getByRole('button', { name: '待确认', exact: true }).click();
  assert.equal(await page.locator('#tasks .task').count(), 1);
  await page.locator('#tasks .task').click();
  await page.waitForFunction(() => document.activeElement?.id === 'stickerReviews');
  await page.goBack();
  await page.getByRole('button', { name: '异常', exact: true }).click();
  await page.locator('#tasks .task').filter({ hasText: '记忆整理失败' }).click();
  await page.locator('.memory-organizer-job[open] button', { hasText: '重试' }).waitFor();
  assert.match(await page.locator('.memory-organizer-job[open]').innerText(), /模型请求超时/);
  await page.locator('#curatorPause').click();
  await page.locator('#curatorPause').filter({hasText:'继续回顾'}).waitFor();
  assert.equal(fixture.state.curator.paused, true);
  await page.locator('#curatorRecent').locator('..').locator('summary').click();
  await page.getByRole('button', {name:'撤销此次整理'}).click();
  await page.locator('#curatorRecent').getByText('已撤销').waitFor();
  await page.locator('#curatorPause').click();
  await page.locator('#curatorPause').filter({hasText:'暂停回顾'}).waitFor();
  await page.goBack();
  await page.locator('#qq-list .qq-row').first().click();
  await page.waitForFunction(() => document.activeElement?.matches('#v2AllStatesOutput tbody tr'));
  const sources = page.locator('#v2AllStatesOutput tbody tr');
  const sourceSearch = page.getByRole('searchbox', { name: '搜索来源名称、群号或 QQ 号' });
  const sourceFilters = page.getByRole('group', { name: '筛选消息来源' });
  await sourceFilters.getByRole('button', { name: '有未读' }).click();
  assert.equal(await sources.count(), 2);
  await sourceSearch.fill('读书');
  assert.equal(await sources.count(), 1);
  assert.match(await sources.innerText(), /group:100003/);
  await sourceFilters.getByRole('button', { name: '待处理提醒' }).click();
  await page.getByText('没有符合筛选条件的来源。').waitFor();
  assert.equal(await page.locator('#qqSourceCount').innerText(), '显示 0 / 3 个来源');
  await sourceSearch.fill('123456789');
  await page.locator('#v2StatesList').click();
  await page.waitForFunction(() => !document.getElementById('v2StatesList').disabled);
  assert.equal(await sources.count(), 1);
  assert.match(await sources.innerText(), /等待提交/);
  await page.locator('#qqSourceClear').click();
  assert.equal(await sources.count(), 3);
  assert.ok(await sourceSearch.evaluate(el => el === document.activeElement));
  await sourceSearch.fill('100001');
  assert.match(await sources.innerText(), /示例好友/);
  await page.goBack();
  await page.locator('#qq-list .qq-row').filter({ hasText: '示例群聊' }).click();
  await page.waitForFunction(() => document.activeElement?.dataset.source === 'group:123456789');
  assert.equal(await sourceSearch.inputValue(), '', 'overview can reveal a previously filtered source');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'mobile source filters fit the viewport');
  await page.goBack();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'mobile overview fits the viewport');
  await page.setViewportSize({ width: 1440, height: 1000 });
  fixture.state.qqHealth = { connected: true, accountOnline: true, reader: 'ready', degraded: true, hint: '测试 QQ 独立通道异常' };
  await page.goto(fixture.url);
  await page.waitForFunction(() => document.getElementById('desktopAgentStatus')?.textContent.length > 0);

  assert.equal(await page.locator('#section-desktop-agent').count(), 1, 'the global desktop-agent controls are present');
  assert.equal(await page.locator('#sessionList, #pendingList, #aiNotifyTarget, #dshSessionRefresh').count(), 0,
    'per-QQ session mapping and notification controls are absent');
  assert.match(await page.locator('[data-view="sessions"]').first().textContent(), /主会话/);

  await openPage('sessions');
  await page.getByText('我先看看桌面状态。', { exact: true }).waitFor();
  await page.locator('#desktopAgentHistoryOlder').click();
  await page.getByText('请按当前角色在这个长期会话里自然活动。', { exact: true }).waitFor();
  const refreshSession = async () => {
    await page.locator('#desktopAgentRefresh').click();
    await page.waitForFunction(() => !document.getElementById('desktopAgentRefresh').disabled);
  };
  assert.doesNotMatch(await page.locator('#desktopAgentStatus').innerText(), /等待用户输入|等待操作审批|等待回答问题/);
  fixture.state.desktopAgentPendingInput = ['question'];
  await refreshSession();
  assert.match(await page.locator('#desktopAgentStatus').innerText(), /等待回答问题/);
  fixture.state.desktopAgentPendingInput = ['approval'];
  await refreshSession();
  assert.match(await page.locator('#desktopAgentStatus').innerText(), /等待操作审批/);
  fixture.state.desktopAgentPendingInput = [];
  fixture.state.desktopAgentRetry = { retry: 2, maxRetries: 5, waiting: true, retryAt: Date.now() + 10000, code: 'RATE_LIMIT', reason: 'provider busy' };
  await refreshSession();
  assert.match(await page.locator('#desktopAgentStatus').innerText(), /模型请求等待重试.*第 2 次/);
  fixture.state.desktopAgentRetry = null;
  await refreshSession();
  assert.doesNotMatch(await page.locator('#desktopAgentStatus').innerText(), /模型请求等待重试/);
  await checkSleepSchedule(page);
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/console/desktop-agent') && response.request().method() === 'POST'),
    page.locator('#desktopAgentStart').click(),
  ]);
  assert.ok(fixture.requests.some(request => request.path === '/api/console/desktop-agent'), 'start uses the global session endpoint');
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/console/desktop-agent/stop') && response.request().method() === 'POST'),
    page.locator('#desktopAgentStop').click(),
  ]);
  assert.ok(fixture.requests.some(request => request.path === '/api/console/desktop-agent/stop'), 'stop uses the global session endpoint');
  await page.locator('#desktopAgentMessage').fill('离线 UI 契约检查');
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/console/desktop-agent') && response.request().method() === 'POST'),
    page.locator('#desktopAgentSubmit').click(),
  ]);
  assert.ok(fixture.requests.some(request => request.path === '/api/console/desktop-agent' && request.body.message === '离线 UI 契约检查'));

  let pendingWakeReason = 'missing-rest';
  const recoveryStatus = route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({
      ok: true, dshReady: true, presetAvailable: true, sessionId: 'mock-desktop-agent-session',
      found: true, running: false, agentAvailable: true, lifecycle: 'recovering',
      pendingWakeReason, recoveryAttempt: 2, recoveryAt: '2026-11-12T12:20:47.551Z',
    }),
  });
  await page.route('**/api/console/desktop-agent', recoveryStatus);
  await page.reload();
  await page.locator('#desktopAgentStatus').filter({ hasText: '等待收尾提醒' }).waitFor();
  assert.equal(await page.locator('#metricDesktopAgent').textContent(), '等待收尾');
  assert.doesNotMatch(await page.locator('#desktopAgentStatus').getAttribute('class'), /\berr\b/);
  assert.match(await page.locator('#metricDesktopAgentHint').textContent(), /由角色选择休息时间/);
  pendingWakeReason = 'recovery';
  await page.reload();
  await page.locator('#desktopAgentStatus').filter({ hasText: '异常恢复等待' }).waitFor();
  assert.equal(await page.locator('#metricDesktopAgent').textContent(), '等待恢复');
  await page.unroute('**/api/console/desktop-agent', recoveryStatus);

  await openPage('persona');
  await page.locator('.runtime-prompt-templates > summary').click();
  await page.waitForFunction(() => document.getElementById('runtimePromptMissingRest').value.includes('agent_rest'));
  assert.equal(await page.locator('#runtimePromptMissingRest').inputValue(), fixture.state.runtimePromptTemplates.missingRest);
  const missingRestTemplate = '【收尾提醒测试】请调用 agent_rest，自行选择休息时间。';
  await page.locator('#runtimePromptMissingRest').fill(missingRestTemplate);
  await page.locator('#runtimePromptTemplatesSave').click();
  await page.locator('#runtimePromptTemplatesMsg').filter({ hasText: '已保存' }).waitFor();
  assert.equal(fixture.state.runtimePromptTemplates.missingRest, missingRestTemplate);
  await page.reload();
  await page.waitForFunction(text => document.getElementById('runtimePromptMissingRest').value === text, missingRestTemplate);

  await openPage('usage');
  await page.locator('[data-usage-key="memory"]').click();
  await page.waitForFunction(() => document.getElementById('usageTurnScope').textContent.includes('记忆整理'));
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/tokens/prices/refresh') && response.request().method() === 'POST'),
    page.locator('#usagePricesRefresh').click(),
  ]);
  assert.ok(fixture.requests.some(r => r.path === '/api/tokens/prices/refresh' && r.method === 'POST'));
  assert.match(await page.locator('#usageConversations').innerText(), /后台学习/);
  assert.match(await page.locator('#metricUsagePerTurn').innerText(), /5,600/);

  await openPage('maintenance');
  await page.locator('#qqHealthWarn').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#metricQQHealth').textContent(), '连接异常');
  assert.equal(await page.locator('#qqHealthWarnHint').textContent(), fixture.state.qqHealth.hint);
  fixture.state.qqHealth = { connected: false, accountOnline: false, reader: 'offline', degraded: false, hint: 'QQ 独立通道未连接' };
  await page.locator('#refreshConsole').click();
  await page.waitForFunction(() => document.getElementById('metricQQHealth').textContent === '未连接');
  await page.locator('#qqHealthWarn').waitFor({ state: 'hidden' });
  fixture.state.qqHealth = { connected: true, accountOnline: true, reader: 'ready', degraded: false, hint: null };
  await page.locator('#refreshConsole').click();
  await page.waitForFunction(() => document.getElementById('metricQQHealth').textContent === '已连接');
  await openPage('access');
  await page.waitForFunction(() => document.getElementById('ownerQQ').value === '100001');
  assert.equal(await page.locator('#secInterceptNotify, #secSave').count(), 0, 'the obsolete interception notification control is absent');
  assert.equal(await page.locator('#section-whitelist #wlGroups').count(), 0, 'test-send lists are not presented as agent access controls');
  await page.locator('#ownerQQ').fill('123456');
  await page.locator('#ownerQQSave').click();
  await page.waitForFunction(() => document.getElementById('ownerQQMsg').textContent.includes('已保存'));
  const ownerSave = fixture.requests.filter(request => request.path === '/api/whitelist').at(-1);
  assert.deepEqual(ownerSave.body, { ownerQQ: '123456' }, 'saving owner does not rewrite test-send lists');

  await openPage('operations');
  await page.locator('#qqFailuresOnly').check();
  await page.waitForFunction(() => document.getElementById('v2ToolLogMsg').textContent.includes('1 项'));
  assert.match(await page.locator('#v2ToolLogOutput').innerText(), /消息定位已失效/);
  assert.doesNotMatch(await page.locator('#v2ToolLogOutput').innerText(), /qq_get_unread_messages/);
  assert.match(await page.locator('#v2FeedbackOutput .err').innerText(), /错误/);
  assert.match(await page.locator('#v2FeedbackOutput').innerText(), /成长方向/);
  await page.locator('#v2FeedbackCategoryFilter').selectOption('growth');
  assert.doesNotMatch(await page.locator('#v2FeedbackOutput').innerText(), /离线演示错误/);
  await page.locator('#v2FeedbackOutput select[data-feedback-status="fb-demo-2"]').selectOption('planned');
  await page.waitForFunction(() => document.getElementById('v2FeedbackMsg').textContent.includes('已更新状态'));
  await page.locator('#v2FeedbackCategoryFilter').selectOption('');
  await page.locator('#v2FeedbackOutput button[data-feedback-delete="fb-demo-2"]').click();
  await page.waitForFunction(() => document.getElementById('v2FeedbackMsg').textContent.includes('已删除'));
  assert.doesNotMatch(await page.locator('#v2FeedbackOutput').innerText(), /想练得更会接梗/);
  await openPage('maintenance');
  await page.locator('#section-test-send summary').click();
  await page.locator('#wlGroups').fill('123456789, 555');
  await page.locator('#wlSave').click();
  await page.waitForFunction(() => document.getElementById('wlMsg').textContent.includes('已保存'));
  const listSave = fixture.requests.filter(request => request.path === '/api/whitelist').at(-1);
  assert.equal(Object.hasOwn(listSave.body, 'ownerQQ'), false, 'saving test-send lists does not change the owner');

  await openPage('access');
  await page.locator('#ownerQQ').fill('');
  await page.locator('#ownerQQSave').click();
  await page.waitForFunction(() => document.getElementById('ownerQQMsg').textContent.includes('已清除'));
  assert.deepEqual(fixture.requests.filter(request => request.path === '/api/whitelist').at(-1).body, { ownerQQ: '' });

  await openPage('persona');
  await page.waitForFunction(() => document.getElementById('desktopPromptPreview')?.value.includes('人格卡定义你的具体身份和形态'));
  assert.equal(await page.locator('#desktopPromptPreset').count(), 0, 'there is no obsolete multi-preset selector');
  assert.match(await page.locator('#desktopPromptStatus').textContent(), /数字角色/);
  await page.locator('#desktopPromptEdit').click();
  const promptToggles = page.locator('#desktopPromptModules .prompt-module-toggle input');
  assert.ok(await promptToggles.count() > 0);
  assert.equal(await promptToggles.evaluateAll((items) => items.some((item) => item.disabled)), false, 'all prompt modules can be switched off');
  await promptToggles.first().uncheck();
  await page.locator('#desktopPromptCancel').click();

  await openPage('social-v2');
  await Promise.all([
    page.waitForResponse(response => response.url().includes('/api/socialV2/states?names=1')),
    page.locator('#v2StatesList').click(),
  ]);
  await page.waitForFunction(() => document.getElementById('v2AllStatesOutput').textContent.includes('group:123456789'));
  assert.match(await page.locator('#v2AllStatesOutput').textContent(), /group:123456789/);
  assert.match(await page.locator('#v2Summary').innerText(), /未读消息\s*3/);
  for (const width of [1440, 760, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'buffer dashboard fits width ' + width);
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openPage('qq-settings');
  await page.locator('#qqConversationForm [name=delayPerCharMs]').fill('25');
  await page.locator('#qqConversationForm button').click();
  await page.waitForFunction(() => document.querySelector('#qqConversationForm [role=status]').textContent === '已保存');
  assert.equal(fixture.state.v2.send.delayPerCharMs, 25);
  assert.equal(fixture.state.v2.wait, undefined);
  const imagePrefetch = page.locator('#qqMediaForm [name=prefetchOnReceive]');
  assert.equal(await imagePrefetch.isChecked(), true, 'image cache prefetch defaults to on');
  await imagePrefetch.uncheck();
  await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/socialV2/config') && r.request().method() === 'POST'),
    page.locator('#qqMediaForm button').click(),
  ]);
  await page.waitForFunction(() => document.querySelector('#qqMediaForm [role=status]').textContent === '已保存');
  assert.equal(fixture.state.v2.media.prefetchOnReceive, false);
  await imagePrefetch.check();
  await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/socialV2/config') && r.request().method() === 'POST'),
    page.locator('#qqMediaForm button').click(),
  ]);
  await page.waitForFunction(() => document.querySelector('#qqMediaForm [role=status]').textContent === '已保存');
  assert.equal(fixture.state.v2.media.prefetchOnReceive, true);
  const reminderNames = ['private','atMention','reply','roleCardName','keyword','poke','groupFollowup','groupActivity','unreadFollowup'];
  const reminderButton = setting => page.locator(`#qqReminderControls [data-reminder-setting="${setting}"]`);
  const reminderStatus = setting => reminderButton(setting).locator('..').locator('[role=status]');
  const reminderValues = () => page.locator('#qqReminderControls [role=switch]').evaluateAll(buttons =>
    Object.fromEntries(buttons.map(button => [button.dataset.reminderSetting, button.getAttribute('aria-checked') === 'true'])));
  async function toggleReminder(setting, expected) {
    const before = await reminderValues();
    const patch = setting === 'enabled' ? { enabled: expected } : { reminders: { [setting.split('.')[1]]: expected } };
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/api/socialV2/config') && r.request().method() === 'POST'),
      reminderButton(setting).click(),
    ]);
    assert.deepEqual(response.request().postDataJSON(), patch, 'each button saves only its own setting');
    await reminderButton(setting).and(page.locator(`[aria-checked="${expected}"]:not([disabled])`)).waitFor();
    assert.deepEqual(await reminderValues(), { ...before, [setting]: expected }, 'other switches keep their states');
    assert.equal(await reminderStatus(setting).innerText(), '已保存，立即生效');
  }
  assert.equal(await page.locator('#qqReminderControls [role=switch]').count(), 10, 'one master and nine shared switches');
  for (const setting of ['enabled', ...reminderNames.map(name => 'reminders.' + name)]) {
    assert.equal(await reminderButton(setting).getAttribute('aria-checked'), 'true');
  }
  assert.equal(await page.locator('#qqReminderMasterHint').isVisible(), false);
  const keywordDraft = '待保存关键词\n第二个关键词';
  await page.locator('#v2AttentionKeywords').fill(keywordDraft);
  for (const name of ['poke', 'atMention', 'unreadFollowup']) await toggleReminder('reminders.' + name, false);
  assert.equal(await page.locator('#v2AttentionKeywords').inputValue(), keywordDraft, 'switch saves preserve keyword drafts');
  assert.deepEqual(fixture.state.v2.attentionKeywords, ['看看这个'], 'switch saves do not submit keyword drafts');
  const reminderSettings = structuredClone(fixture.state.v2.reminders);
  const [keywordResponse] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/socialV2/config') && r.request().method() === 'POST'),
    page.locator('#qqReminderForm button').click(),
  ]);
  await page.waitForFunction(() => document.querySelector('#qqReminderForm [role=status]').textContent === '已保存');
  assert.deepEqual(keywordResponse.request().postDataJSON(), { attentionKeywords: keywordDraft.split('\n') });
  assert.deepEqual(fixture.state.v2.reminders, reminderSettings, 'keyword saves preserve reminder switches');

  // A rejected save must keep the old state and allow the same button to retry.
  await page.route('**/api/socialV2/config', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: '测试保存失败' }),
  }), { times: 1 });
  await reminderButton('reminders.poke').click();
  await reminderStatus('reminders.poke').filter({ hasText: '保存失败：测试保存失败' }).waitFor();
  assert.equal(await reminderButton('reminders.poke').getAttribute('aria-checked'), 'false');
  assert.equal(await reminderButton('reminders.poke').innerText(), '已关闭');
  assert.equal(await reminderButton('reminders.poke').isEnabled(), true);
  assert.equal(fixture.state.v2.reminders.poke, false);
  await toggleReminder('reminders.poke', true);

  await page.reload();
  await page.locator('#qqReminderControls [data-reminder-setting="enabled"]:not([disabled])').waitFor();
  for (const name of reminderNames) {
    assert.equal(await reminderButton('reminders.' + name).getAttribute('aria-checked'), String(fixture.state.v2.reminders[name]));
  }
  assert.equal(await page.locator('#v2AttentionKeywords').inputValue(), keywordDraft);
  await toggleReminder('enabled', false);
  await page.locator('#qqReminderMasterHint').waitFor({ state: 'visible' });
  const pausedSettings = structuredClone(fixture.state.v2.reminders);
  await toggleReminder('reminders.reply', false);
  assert.equal(fixture.state.v2.enabled, false);
  assert.deepEqual(fixture.state.v2.reminders, { ...pausedSettings, reply: false }, 'individual settings remain editable while paused');
  assert.equal(fixture.state.v2.sticker.enabled, true);
  for (const width of [1440, 760, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'reminder controls fit width ' + width);
    assert.ok(await page.locator('#qqReminderControls [role=switch]').evaluateAll(buttons => buttons.every(button => {
      const rect = button.getBoundingClientRect();
      return rect.width >= 88 && rect.height >= 44 && rect.left >= 0 && rect.right <= innerWidth;
    })), 'each reminder button stays readable and within the viewport');
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openPage('social-v2');
  await page.locator('details').filter({ has: page.locator('#v2ResetBtn') }).locator('summary').click();
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/socialV2/reset') && response.request().method() === 'POST'),
    page.locator('#v2ResetBtn').click(),
  ]);
  assert.ok(fixture.requests.some(request => request.path === '/api/socialV2/reset'), 'cache reset stays separate from the global session');

  await openPage('social-v2');
  await page.waitForFunction(() => document.getElementById('v2ResetBtn').textContent === '清空 QQ 提醒缓存');
  assert.match(await page.locator('#v2Summary').innerText(), /未读提醒/);
  await openPage('learning');
  await page.waitForFunction(() => document.getElementById('learningStatus').textContent.includes('已启用'));
  await page.locator('#learningSources').fill('group:123456789');
  await page.locator('#learningSave').click();
  await page.waitForFunction(() => document.getElementById('learningActionStatus').textContent.includes('已保存'));
  assert.deepEqual(fixture.state.learning.sources, ['group:123456789']);
  await page.locator('#learningSources').fill('group:987654321');
  const rejectCleanup = route => route.fulfill({ status: 502, json: { ok: false, error: '测试连接失败' } });
  await page.route('**/api/learning/sessions/cleanup', rejectCleanup);
  await page.locator('#learningCleanup').click();
  await page.locator('#learningCleanupStatus').filter({ hasText: '清理失败：测试连接失败' }).waitFor();
  await page.waitForFunction(() => !document.getElementById('learningCleanup').disabled);
  const expectedCleanupError = errors.findIndex(message => message.includes('502') && message.endsWith('/api/learning/sessions/cleanup)'));
  assert.notEqual(expectedCleanupError, -1, 'the simulated HTTP failure is reported by the browser');
  errors.splice(expectedCleanupError, 1); // Only this deliberately failed request is expected.
  await page.unroute('**/api/learning/sessions/cleanup', rejectCleanup);
  let releaseCleanup;
  const heldCleanup = new Promise(resolve => { releaseCleanup = resolve; });
  const holdCleanup = async route => { await heldCleanup; await route.continue(); };
  await page.route('**/api/learning/sessions/cleanup', holdCleanup);
  await page.locator('#learningCleanup').click();
  assert.equal(await page.locator('#learningCleanup').isDisabled(), true);
  releaseCleanup();
  await page.locator('#learningCleanupStatus').filter({ hasText: '已归档 2 个，已归档过 1 个，跳过 1 个，失败 0 个' }).waitFor();
  await page.waitForFunction(() => !document.getElementById('learningCleanup').disabled);
  await page.unroute('**/api/learning/sessions/cleanup', holdCleanup);
  assert.equal(await page.locator('#learningSources').inputValue(), 'group:987654321', 'cleanup preserves unsaved learning settings');
  assert.deepEqual(fixture.requests.filter(r => r.path === '/api/learning/sessions/cleanup').at(-1).body, {});
  if (process.env.CONSOLE_UI_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.CONSOLE_UI_SCREENSHOT_DIR, 'learning-session-cleanup.png'), fullPage: true });
  await openPage('slang');
  await page.locator('#slangRecords [data-knowledge-index]').first().click();
  assert.equal(await page.locator('#slangContent').inputValue(), '摸鱼');
  await page.locator('#slangMeaning').fill('完成任务后休息一会');
  await page.locator('#slangStatus').selectOption('confirmed');
  await page.locator('#slangSave').click();
  await page.waitForFunction(() => document.getElementById('slangActionStatus').textContent.includes('已保存'));
  assert.equal(fixture.state.slang[0].meaning, '完成任务后休息一会');
  await openPage('stickers');
  await page.locator('#stickerReviews button[data-accept=yes]').click();
  await page.waitForFunction(() => document.getElementById('stickerReviewStatus').textContent === '已采纳');
  assert.equal(fixture.state.learnedStickers[0].desc, '猫咪点头');
  await page.getByLabel('允许角色使用普通表情').uncheck();
  await page.locator('#qqStickerForm button').click();
  await page.waitForFunction(() => document.querySelector('#qqStickerForm [role=status]').textContent === '已保存');
  assert.equal(fixture.state.v2.enabled, false);
  assert.equal(fixture.state.v2.sticker.regularEnabled, false);
  assert.equal(fixture.state.v2.sticker.marketEnabled, true);
  assert.equal(fixture.state.v2.sticker.syncEnabled, true);
  await page.locator('#stickerRecords [data-knowledge-index]').first().click();
  assert.equal(await page.locator('#stickerDescription').inputValue(), '猫咪点头');
  await page.locator('#stickerTags').fill('开心、期待');
  await page.locator('#stickerSave').click();
  await page.waitForFunction(() => document.getElementById('stickerActionStatus').textContent.includes('已保存'));
  assert.deepEqual(fixture.state.learnedStickers[0].tags, ['开心', '期待']);
  await openPage('market-stickers');
  await page.getByLabel('允许角色使用商城表情').uncheck();
  await page.getByRole('button', { name: '保存商城表情设置' }).click();
  await page.waitForFunction(() => document.querySelector('#qqMarketStickerForm [role=status]').textContent === '已保存');
  assert.equal(fixture.state.v2.sticker.marketEnabled, false);
  assert.equal(fixture.state.v2.sticker.regularEnabled, false);
  await page.locator('#marketQuery').fill('测试包');
  await page.locator('#marketQuery').press('Enter');
  await page.locator('#marketPackList button').click();
  await page.getByRole('button', { name: '收录整包' }).click();
  await page.getByRole('button', { name: '等待分析' }).waitFor();
  assert.equal(await page.locator('#marketAnalyze').isDisabled(), true);
  assert.equal(await page.locator('#marketAnalysisProgress').isVisible(), true);
  assert.equal(fixture.requests.some(r => r.path === '/api/learning/market-packs/analyze'), false);
  fixture.state.marketPack.analysis = { status: 'failed', error: '模型仅读取了 1/2 页表情图' };
  await page.getByRole('button', { name: '重试整包分析' }).waitFor();
  assert.equal(await page.locator('#marketAnalysisError').innerText(), fixture.state.marketPack.analysis.error);
  assert.equal(await page.locator('#marketAnalysisProgress').isVisible(), false);
  await page.getByRole('button', { name: '重试整包分析' }).click();
  await page.getByRole('button', { name: '正在分析' }).waitFor();
  assert.equal(await page.locator('#marketAnalysisError').isVisible(), false);
  await page.getByRole('button', { name: '编辑注解' }).click();
  await page.locator('.market-item textarea').fill('赞同对方的想法');
  await page.getByRole('button', { name: '重新分析整包' }).waitFor();
  assert.equal(await page.locator('.market-item textarea').inputValue(), '赞同对方的想法');
  await page.locator('.market-item button', { hasText: '保存' }).click();
  await page.waitForFunction(() => document.querySelector('.market-note').textContent === '赞同对方的想法');
  assert.match(await page.locator('.market-item').innerText(), /商城关键词.*赞同/);
  assert.match(await page.locator('.market-item').innerText(), /回应对方的意见/);
  await page.locator('#marketBack').click();
  await page.locator('#marketShowInstalled').click();
  await page.locator('#marketPackList button').click();
  assert.equal(await page.locator('.market-note').textContent(), '赞同对方的想法');
  for (const width of [1440, 760, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `learning UI has no horizontal overflow at ${width}`);
  }
  const memoryNav = page.locator('#mainNav').getByRole('link', { name: '长期记忆' });
  const memoryTabs = page.getByRole('navigation', { name: '长期记忆' });
  await memoryNav.click();
  assert.equal(new URL(page.url()).hash, '#memory-organizer');
  assert.deepEqual(await memoryTabs.getByRole('link').allTextContents(), ['整理任务', '服务设置', '检索与记录']);
  await memoryTabs.getByRole('link', { name:'检索与记录' }).click();
  assert.equal(new URL(page.url()).hash, '#memory');
  assert.equal(await memoryNav.getAttribute('aria-current'), 'location');
  await page.goBack();
  await memoryTabs.locator('[aria-current=page]').filter({ hasText:'整理任务' }).waitFor();
  await page.goForward();
  await memoryTabs.locator('[aria-current=page]').filter({ hasText:'检索与记录' }).waitFor();
  await page.locator('#memoryQuery').fill('书架');
  await page.locator('#memorySearch').click();
  await page.locator('#memoryResults summary').first().click();
  await page.locator('#memoryResults [data-memory-index]').click();
  await page.waitForFunction(() => document.getElementById('memoryId').value === 'demo-first');
  await page.locator('#memoryContent').fill('书架已经整理。');
  await page.locator('#memoryReplace').click();
  await page.waitForFunction(() => document.getElementById('memoryEditorStatus').textContent === '已保存修改');
  assert.equal(await page.locator('#memoryId').inputValue(), fixture.state.memoryRecords[0].memoryId);
  await page.locator('#memoryDelete').click();
  await page.waitForFunction(() => document.getElementById('memoryEditorStatus').textContent === '已删除');
  assert.equal(fixture.state.memoryRecords.length, 0);

  fixture.state.memoryRecords = Array.from({ length: 21 }, (_, index) => ({
    memoryId: `shelf-${index + 1}`, content: `书架记录 ${index + 1}`, metadata: { origin: 'assistant' },
  }));
  for (const [button, expectedPage, firstId] of [
    ['memoryBrowseAll', 1, 'shelf-1'], ['memoryNextPage', 2, 'shelf-11'], ['memoryNextPage', 3, 'shelf-21'],
    ['memoryPreviousPage', 2, 'shelf-11'], ['memoryPreviousPage', 1, 'shelf-1'],
  ]) {
    await page.locator('#' + button).click();
    await page.locator('#memoryPageLabel').filter({ hasText: `第 ${expectedPage}/3 页` }).waitFor();
    assert.equal(await page.locator('#memoryResults summary code').first().textContent(), firstId);
  }
  assert.ok(await page.locator('#memoryPreviousPage').isDisabled());

  await openPage('memory-settings');
  await page.waitForFunction(() => document.getElementById('memoryNamespace').value === 'demo');
  await page.locator('#memoryNamespace').fill('保留草稿');
  await openPage('model');
  await openPage('memory-settings');
  assert.equal(await page.locator('#memoryNamespace').inputValue(), '保留草稿');

  await page.locator('#themeToggle').click();
  await page.reload();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  assert.equal(await page.locator('.section-tabs:not([hidden]) [aria-current=page]').getAttribute('data-view'), 'memory-settings');
  await page.locator('#consoleSearch').fill('黑话');
  await page.locator('#searchResults button').first().click();
  assert.equal(new URL(page.url()).hash, '#slang');
  await page.goBack();
  assert.equal(new URL(page.url()).hash, '#memory-settings');

  // MCP status reads never probe or restart; actions remain explicit and scoped.
  await openPage('maintenance');
  await page.locator('#dshMcpStatus').filter({ hasText: '已读取' }).waitFor();
  const qqProbe = page.locator('[data-mcp-name="qq"][data-mcp-action="probe"]');
  const qqRestart = page.locator('[data-mcp-name="qq"][data-mcp-action="restart"]');
  assert.equal(await qqProbe.isDisabled(), false);
  assert.equal(await page.locator('[data-mcp-name="qq-memory"][data-mcp-action="probe"]').isDisabled(), true);
  assert.equal(fixture.requests.some(r => /\/api\/console\/mcp\/[^/]+\//.test(r.path)), false);
  await qqProbe.click();
  await page.locator('#dshMcpActionStatus').filter({ hasText: '发现 28 个工具' }).waitFor();
  await qqRestart.click();
  await page.locator('#dshMcpActionStatus').filter({ hasText: '已执行重启连接' }).waitFor();
  assert.deepEqual(fixture.requests.filter(r => /\/api\/console\/mcp\/[^/]+\//.test(r.path)).map(r => r.path),
    ['/api/console/mcp/qq/probe', '/api/console/mcp/qq/restart']);
  fixture.state.dshMcp.servers[0].status = { state: 'failed', reason: 'cleanup', result: { closeConfirmed: false } };
  await page.locator('#dshMcpRefresh').click();
  await page.locator('#dshMcpServers').filter({ hasText: '旧进程未确认清理' }).waitFor();
  assert.equal(await qqRestart.isDisabled(), true);
  assert.equal(await qqProbe.isDisabled(), true);
  fixture.state.dshMcp.servers[0].status = { state: 'connected', toolCount: 28 };
  fixture.state.dshMcp = { ...fixture.state.dshMcp, state: 'unsupported', error: { message: '当前 DSH 未提供 MCP 管理接口' } };
  await page.locator('#dshMcpRefresh').click();
  await page.locator('#dshMcpStatus').filter({ hasText: '未提供' }).waitFor();
  assert.equal(await qqProbe.isDisabled(), true);
  fixture.state.dshMcp.state = 'ready';
  fixture.state.toolLog.push({ type: 'result', ok: true, tool: 'qq_get_message_images',
    imageAdmission: { accepted: 1, rejected: 1, reasons: ['unsupported image <img src=x onerror=alert(1)>'] } });
  await openPage('operations');
  await page.locator('#qqFailuresOnly').check();
  await page.locator('#v2ToolLogOutput').filter({ hasText: '图片未接纳' }).waitFor();
  assert.match(await page.locator('#v2ToolLogOutput').innerText(), /已接纳 1 张；未接纳 1 张/);
  assert.equal(await page.locator('#v2ToolLogOutput img').count(), 0, 'diagnostic text is HTML escaped');
  if (process.env.CONSOLE_UI_SCREENSHOT_DIR) {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(process.env.CONSOLE_UI_SCREENSHOT_DIR, { recursive: true });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.screenshot({ path: join(process.env.CONSOLE_UI_SCREENSHOT_DIR, 'dsh-image-diagnostics.png'), fullPage: true });
    await openPage('maintenance');
    await page.screenshot({ path: join(process.env.CONSOLE_UI_SCREENSHOT_DIR, 'dsh-mcp-management.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
  }

  // All primary and secondary destinations also need to fit a narrow viewport.
  const routes = await page.locator('[data-page]').evaluateAll(els => [...new Set(els.map(el => el.dataset.page))]);
  for (const view of routes) {
    await openPage(view);
    assert.ok(await page.locator('[data-page="' + view + '"]').first().isVisible());
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'mobile layout fits: ' + view);
  }
  assert.deepEqual(blockedRequests, [], 'the UI must not reach external endpoints');
  assert.deepEqual(errors, [], 'browser console and page should be free of errors');
  assert.deepEqual(fixture.unknownRequests, [], 'the offline fixture implements all current console API routes');
  console.log('PASS console views, market pack management, overview deep links, memory edits, session and QQ controls, learning, navigation and mobile layout');
} finally {
  await browser?.close();
  await fixture.close();
}
