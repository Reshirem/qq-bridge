// Exercise MCP callbacks with a fake transport: no network, config or stdio server.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import { z } from 'zod';
import { serializeModelData } from '../src/qq-model-view.js';

function loadWebTools({ safeFetch, webSearch }) {
  const tools = new Map();
  const source = fs.readFileSync(new URL('../src/mcp-web-search-safe.js', import.meta.url), 'utf8')
    .replace(/^import .*;\r?\n/gm, '')
    .replace('await server.connect(new StdioServerTransport());', 'server.connect(new StdioServerTransport());');
  class McpServer {
    tool(name, description, schema, callback) { tools.set(name, { schema, callback }); }
    connect() {}
  }
  vm.runInNewContext(source, {
    safeFetch,
    webSearch,
    McpServer,
    StdioServerTransport: class {},
    z,
    URL,
    path,
    process,
  });
  return async (name, arguments_) => {
    const tool = tools.get(name);
    return tool.callback(z.object(tool.schema).parse(arguments_));
  };
}

test('MCP search sanitizes the query and delegates to the shared web-search module', async () => {
  const calls = [];
  const callTool = loadWebTools({
    safeFetch: async () => { assert.fail('web_search 不应绕开 webSearch() 直接抓 Bing'); },
    webSearch: async (query, options) => {
      calls.push({ query, options });
      return { query, provider: 'deepseek', results: [{ title: 'Fixture title', url: 'https://example.com/', snippet: 'Fixture summary' }] };
    }
  });
  const result = await callTool('web_search', { query: '  fixture [CQ:at,qq=1]\n phrase  ' });
  const parsed = JSON.parse(result.content[0].text);
  assert.equal(parsed.query, 'fixture phrase');
  assert.equal(parsed.provider, 'deepseek');
  assert.equal(parsed.results[0].title, 'Fixture title');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].query, 'fixture phrase', '查询词必须先清洗再交给搜索模块');
  assert.ok(calls[0].options?.root, '必须把项目根目录传给搜索模块（用于读 config.json）');
});

test('MCP fetch uses shared transport and exposes rejection as a tool error', async () => {
  const callTool = loadWebTools({
    safeFetch: async () => { throw new Error('fixture: internal redirect rejected'); },
    webSearch: async () => { throw new Error('fixture: internal redirect rejected'); },
  });
  for (const [name, args] of [['web_fetch', { url: 'http://example.com' }], ['web_search', { query: 'fixture' }]]) {
    const result = await callTool(name, args);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /internal redirect rejected/);
  }
});

test('empty searches are rejected without calling the transport', async () => {
  const callTool = loadWebTools({
    safeFetch: async () => { assert.fail('Unexpected transport call'); },
    webSearch: async () => { assert.fail('Unexpected search call'); },
  });
  const result = await callTool('web_search', { query: '[CQ:at,qq=1]\n ' });
  assert.equal(result.isError, true);
});

/**
 * 用假 transport 加载 mcp-qq.js，拿到它的工具回调。
 * 只需要把 fetch（桥接 API）、McpServer、zod、两个本地纯模块塞进上下文。
 */
function loadQQTools(fetchImpl, fixtureConfig = null) {
  const tools = new Map();
  // vm 里没有 ESM 的 import.meta，把模块顶部的 __dirname 推导整段替换成固定值。
  const source = fs.readFileSync(new URL('../src/mcp-qq.js', import.meta.url), 'utf8')
    .replace(/^import .*;\r?\n/gm, '')
    .replace("const __dirname = path.dirname(fileURLToPath(import.meta.url));", "const __dirname = '/fixture/src';")
    .replace('await server.connect(new StdioServerTransport());', 'server.connect(new StdioServerTransport());');
  class McpServer {
    constructor() { this.tool = (name, description, schema, callback) => tools.set(name, { schema, callback }); }
    connect() {}
  }
  const fixtureFs = {
    ...fs,
    readFileSync(file, ...args) {
      const name = path.basename(String(file));
      if (name === 'desktop-agent.json' && String(file).includes('fixture')) {
        return JSON.stringify({ sessionId: 'fixture-session', agentToken: 'a'.repeat(64) });
      }
      if (name === 'config.json' && String(file).includes('fixture') && fixtureConfig !== null) {
        return JSON.stringify(fixtureConfig);
      }
      return fs.readFileSync(file, ...args);
    },
  };
  vm.runInNewContext(source, {
    McpServer,
    StdioServerTransport: class {},
    z,
    URL,
    URLSearchParams,
    fetch: fetchImpl,
    AbortSignal,
    process,
    setTimeout,
    clearTimeout,
    console,
    Buffer,
    path,
    fs: fixtureFs,
    SENSITIVE_RE: { test: () => false },
    serializeModelData,
  });
  const callTool = async (name, arguments_ = {}) => {
    const tool = tools.get(name);
    assert.ok(tool, `tool ${name} should be registered`);
    return tool.callback(z.object(tool.schema).parse(arguments_));
  };
  /** 该模式下某工具是否真的注册进了 schema（注册期收敛的断言入口）。 */
  callTool.has = (name) => tools.has(name);
  callTool.schema = (name) => tools.get(name)?.schema;
  return callTool;
}

// 回归：桥接个别分支会把 error 回成**对象**。直接 `new Error(obj)` 会变成
// "[object Object]"（r3 的已知未修项里就有一条线上记录：qq_wait_for_messages 报
// `error: "\"Error: [object Object]\""`）。必须序列化成可读文本。
test('object-shaped bridge errors are rendered readably, not as [object Object]', async () => {
  const callTool = loadQQTools(async () => Response.json(
    { ok: false, error: { code: 'send/rejected', message: '消息含敏感信息，已阻止发送' } },
    { status: 200 },
  ));
  const result = await callTool('qq_send_group_message', { groupId: '456', message: 'fixture' });
  assert.equal(result.isError, true);
  const text = String(result.content[0].text);
  assert.ok(!/\[object Object\]/.test(text), `错误文本不得是不可读的对象：${text}`);
  assert.match(text, /send\/rejected|阻止发送/, `应带出对象里的原因：${text}`);
});

// 回归：桥接用 200 + {ok:false} 表达业务失败（例如发送被安全审计拦截）。
// agentApi 若不检查 body.ok，就会把「被拦截」当成「发送成功」报给模型 ——
// 模型据此认为消息已发出，既不再重试也不告诉用户，是典型的静默错误。
test('a bridge 200 with ok:false is reported to the model as a failure', async () => {
  const callTool = loadQQTools(async () => Response.json(
    { ok: false, error: '消息含敏感信息，已阻止发送' },
    { status: 200 },
  ));
  const result = await callTool('qq_send_group_message', { groupId: '456', message: 'fixture' });
  assert.equal(result.isError, true, 'ok:false 必须作为工具错误返回');
  assert.match(result.content[0].text, /阻止发送/);
});

test('single-runtime MCP tools hide internal credentials and expose bounded session reads', async () => {
  const callTool = loadQQTools(async () => Response.json({ ok: false, error: '目标不在当前模式允许范围内' }, { status: 403 }));
  assert.equal(callTool.has('qq_list_groups'), false, 'group listing tool must stay absent');
  assert.equal(callTool.has('qq_get_group_history'), false, 'direct group history tool must stay absent');
  assert.equal(callTool.has('qq_get_group_members'), true, 'bounded group members must be registered');
  assert.equal(callTool.has('qq_get_conversation_history'), true, 'bounded conversation history must be registered');
  assert.equal(Object.hasOwn(callTool.schema('qq_get_group_members'), 'token'), false, 'bridge token must stay out of the model-facing schema');
  const denied = await callTool('qq_get_group_members', { key: 'group:999999' });
  assert.equal(denied.isError, true);
});

test('denied group reads never reveal the group allowlist', async () => {
  const fixtureConfig = { allow: { groups: ['111111', '222222'] } };
  const calls = [];
  const callTool = loadQQTools(async (url) => {
    calls.push(String(url));
    if (String(url).includes('/api/socialV2/group-members')) {
      return Response.json({ ok: false, error: '目标不在当前模式允许范围内' }, { status: 403 });
    }
    assert.fail('denied group read must not call QQ API');
  }, fixtureConfig);
  const result = await callTool('qq_get_group_members', { key: 'group:999999' });
  assert.equal(result.isError, true);
  assert.doesNotMatch(result.content[0].text, /111111|222222/);
  assert.ok(calls.length >= 1, '应当只经过桥接的鉴权/拒绝路径');
});

const previewImage = {
  kind: 'image', index: 1, text: '预览', data: 'fixture-image-bytes', mimeType: 'image/jpeg',
  imageRef: 'fixture-source-scoped-image', representation: 'preview', width: 1280, height: 720,
  originalWidth: 4000, originalHeight: 2250, originalAvailable: false, canFetchOriginal: true,
  localPath: 'C:\\private-cache\\original.jpg', url: 'https://private.invalid/signed-image',
};
const imageMetadata = (result) => Array.from(result.content).filter(part => part.type === 'text')
  .flatMap(part => [...part.text.matchAll(/媒体信息：([^\n]+)/g)].map(match => JSON.parse(match[1])));

test('message previews expose source references and exact availability without cache internals', async () => {
  let requested;
  const callTool = loadQQTools(async (url) => {
    requested = new URL(url);
    return Response.json({ ok: true, images: [previewImage] });
  });
  const result = await callTool('qq_get_message_images', { key: 'group:123', messageId: 'id:-55' });
  assert.equal(requested.pathname, '/api/images/message');
  assert.equal(requested.searchParams.get('messageId'), 'id:-55');
  assert.deepEqual(imageMetadata(result), [{
    imageRef: previewImage.imageRef, representation: 'preview', width: 1280, height: 720,
    originalWidth: 4000, originalHeight: 2250, originalAvailable: false, canFetchOriginal: true,
  }]);
  assert.equal(result.content.filter(part => part.type === 'image').length, 1);
  const text = result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
  assert.doesNotMatch(text, /private-cache|private\.invalid|fixture-image-bytes/);
});

test('forward previews retain single-image references including failed previews', async () => {
  const requests = [];
  const callTool = loadQQTools(async (url, init) => {
    requests.push({ path: new URL(url).pathname, body: init.body ? JSON.parse(init.body) : null });
    if (requests.at(-1).path === '/api/socialV2/forward-message') return Response.json({
      ok: true, messages: [{ media: [{ file: 'fixture-md5', nativeForwardId: 'native:1', nativeMessageId: '2' }] }],
    });
    return Response.json({ ok: true, images: [
      previewImage,
      { ...previewImage, index: 2, imageRef: 'retryable-image', data: null, text: '预览失败', originalWidth: null, originalHeight: null },
    ] });
  });
  const result = await callTool('qq_get_forward_msg', { key: 'group:123', id: 'native:1' });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].path, '/api/socialV2/forward-media');
  assert.equal(requests[1].body.media[0].nativeMessageId, '2');
  const metadata = imageMetadata(result);
  assert.equal(metadata.length, 2);
  assert.equal(metadata[0].imageRef, previewImage.imageRef);
  assert.equal(metadata[1].imageRef, 'retryable-image');
  assert.equal(metadata[1].originalWidth, null);
  assert.equal(metadata[1].originalAvailable, false);
  assert.equal(result.content.filter(part => part.type === 'image').length, 1);
  assert.doesNotMatch(JSON.stringify(metadata), /private-cache|private\.invalid|fixture-image-bytes/);
});

test('single-image detail defaults to original and preserves explicit preview/crop requests', async () => {
  const requests = [];
  const callTool = loadQQTools(async (url, init) => {
    requests.push({ path: new URL(url).pathname, method: init.method, body: JSON.parse(init.body), headers: init.headers });
    const body = requests.at(-1).body;
    return Response.json({ ok: true, images: [{
      ...previewImage, representation: body.crop ? 'crop' : body.quality,
      width: body.crop ? 1000 : 4000, height: body.crop ? 1125 : 2250, originalAvailable: true,
    }] });
  });
  const base = { key: 'group:123', imageRef: previewImage.imageRef };
  const original = await callTool('qq_get_image_detail', base);
  assert.equal(requests[0].path, '/api/socialV2/image-detail');
  assert.equal(requests[0].method, 'POST');
  assert.deepEqual(requests[0].body, { ...base, quality: 'original' });
  assert.equal(requests[0].headers['x-agent-token'], 'a'.repeat(64));
  assert.equal(original.isError, undefined);
  assert.equal(imageMetadata(original)[0].representation, 'original');
  assert.equal(imageMetadata(original)[0].width, 4000);
  await callTool('qq_get_image_detail', { ...base, quality: 'preview' });
  assert.deepEqual(requests[1].body, { ...base, quality: 'preview' });
  const crop = { x: 0.25, y: 0, width: 0.25, height: 0.5 };
  const cropped = await callTool('qq_get_image_detail', { ...base, crop });
  assert.deepEqual(requests[2].body, { ...base, quality: 'original', crop });
  assert.equal(imageMetadata(cropped)[0].representation, 'crop');
  assert.equal(cropped.content.filter(part => part.type === 'image').length, 1);
});

test('image detail rejects invalid crops before requesting the bridge', async () => {
  const callTool = loadQQTools(async () => assert.fail('invalid image detail input must not reach bridge'));
  const base = { key: 'group:123', imageRef: previewImage.imageRef };
  for (const crop of [
    { x: -0.1, y: 0, width: 0.5, height: 0.5 },
    { x: 0, y: 0, width: 0, height: 0.5 },
    { x: 0.8, y: 0, width: 0.5, height: 0.5 },
    { x: 0, y: 0.8, width: 0.5, height: 0.5 },
    { x: 0, y: 0, width: '0.5', height: 0.5 },
  ]) await assert.rejects(callTool('qq_get_image_detail', { ...base, crop }));
  await assert.rejects(callTool('qq_get_image_detail', { ...base, quality: 'raw' }));
  await assert.rejects(callTool('qq_get_image_detail', { ...base, imageRef: ' ' }));
  const result = await callTool('qq_get_image_detail', { ...base, quality: 'preview', crop: { x: 0, y: 0, width: 1, height: 1 } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /crop 仅支持 quality=original/);
});

test('image detail registration follows either existing image reading capability', () => {
  for (const [getImages, getForwardMsg, expected] of [
    [undefined, undefined, true], [true, false, true], [false, true, true], [false, false, false],
  ]) {
    const callTool = loadQQTools(async () => assert.fail('registration must not call bridge'), {
      socialV2: { tools: { getImages, getForwardMsg } },
    });
    assert.equal(callTool.has('qq_get_image_detail'), expected);
    if (expected) assert.deepEqual(Object.keys(callTool.schema('qq_get_image_detail')).sort(), ['crop', 'imageRef', 'key', 'quality']);
  }
});

test('image detail reports missing originals, bridge failures and malformed multi-image results honestly', async () => {
  for (const payload of [
    { ok: false, error: { code: 'original-unavailable', message: '原图无法获取' } },
    { ok: true, images: [], note: '原图不在缓存中' },
    { ok: true, images: [{ ...previewImage, data: null, text: '原图无法获取' }] },
    { ok: true, images: [previewImage, previewImage] },
  ]) {
    const callTool = loadQQTools(async () => Response.json(payload));
    const result = await callTool('qq_get_image_detail', { key: 'group:123', imageRef: previewImage.imageRef });
    assert.equal(result.isError, true);
    assert.equal(result.content.some(part => part.type === 'image'), false);
    assert.match(result.content[0].text, /原图|指定的单张图片/);
  }
  const callTool = loadQQTools(async () => Response.json({ ok: true, images: [{ ...previewImage, representation: 'reencoded' }] }));
  const result = await callTool('qq_get_image_detail', { key: 'group:123', imageRef: previewImage.imageRef });
  assert.equal(imageMetadata(result)[0].representation, 'reencoded', 'original request must preserve the actual returned representation');
});

test('friend request tools register by default, honor config toggle, validate input and forward to bridge', async () => {
  const requests = [];
  const callTool = loadQQTools(async (url, init = {}) => {
    const parsedUrl = new URL(url);
    requests.push({
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: init.method || 'GET',
      body: init.body ? JSON.parse(init.body) : null,
      headers: init.headers,
    });
    if (parsedUrl.pathname === '/api/socialV2/friend-requests') {
      return Response.json({ ok: true, count: 1, totalPending: 1, requests: [{ flag: 'f1', userId: '20001' }] });
    }
    return Response.json({ ok: true, status: 'approved', flag: 'f1', userId: '20001', approve: true });
  });
  assert.equal(callTool.has('qq_list_friend_requests'), true);
  assert.equal(callTool.has('qq_handle_friend_request'), true);

  const listResult = await callTool('qq_list_friend_requests', { status: 'all', limit: 10 });
  assert.equal(listResult.isError, undefined);
  assert.equal(requests[0].path, '/api/socialV2/friend-requests?status=all&limit=10');

  const handleResult = await callTool('qq_handle_friend_request', {
    flag: 'f1', userId: 20001, approve: true, remark: '备注名',
  });
  assert.equal(handleResult.isError, undefined);
  assert.equal(requests[1].method, 'POST');
  assert.equal(requests[1].path, '/api/socialV2/friend-request/handle');
  assert.deepEqual(requests[1].body, { approve: true, flag: 'f1', userId: '20001', remark: '备注名' });
  assert.equal(requests[1].headers['x-agent-token'], 'a'.repeat(64));

  const missingTarget = await callTool('qq_handle_friend_request', { approve: true });
  assert.equal(missingTarget.isError, true);
  assert.match(missingTarget.content[0].text, /flag 和 userId 至少/);

  const rejectWithRemark = await callTool('qq_handle_friend_request', { flag: 'f1', approve: false, remark: '不应存在', reason: '暂不添加' });
  assert.equal(rejectWithRemark.isError, undefined);
  assert.deepEqual(requests[2].body, { approve: false, flag: 'f1', reason: '暂不添加' });

  await assert.rejects(callTool('qq_handle_friend_request', { flag: 'f1', approve: true, remark: 'x'.repeat(65) }));
  assert.equal(requests.length, 3);

  const disabled = loadQQTools(async () => assert.fail('disabled tool must not call bridge'), {
    socialV2: { tools: { friendRequests: false, groupInvites: false } },
  });
  assert.equal(disabled.has('qq_list_friend_requests'), false);
  assert.equal(disabled.has('qq_handle_friend_request'), false);
  assert.equal(disabled.has('qq_list_group_invites'), false);
  assert.equal(disabled.has('qq_handle_group_invite'), false);
});

test('qq_list_group_invites and qq_handle_group_invite forward calls, enforce arguments, and respect tool switch', async () => {
  const requests = [];
  const callTool = loadQQTools(async (url, init = {}) => {
    const parsedUrl = new URL(String(url));
    requests.push({
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: init.method || 'GET',
      body: init.body ? JSON.parse(init.body) : null,
      headers: init.headers,
    });
    if (parsedUrl.pathname === '/api/socialV2/group-invites') {
      return Response.json({ ok: true, count: 1, totalPending: 1, invites: [{ flag: 'native:600010001:999', groupId: '600010001' }] });
    }
    return Response.json({ ok: true, status: 'approved', flag: 'native:600010001:999', groupId: '600010001', approve: true });
  });
  assert.equal(callTool.has('qq_list_group_invites'), true);
  assert.equal(callTool.has('qq_handle_group_invite'), true);

  const listResult = await callTool('qq_list_group_invites', { status: 'all', limit: 10 });
  assert.equal(listResult.isError, undefined);
  assert.equal(requests[0].path, '/api/socialV2/group-invites?status=all&limit=10');

  const handleResult = await callTool('qq_handle_group_invite', {
    flag: 'native:600010001:999', groupId: 600010001, approve: true,
  });
  assert.equal(handleResult.isError, undefined);
  assert.equal(requests[1].method, 'POST');
  assert.equal(requests[1].path, '/api/socialV2/group-invite/handle');
  assert.deepEqual(requests[1].body, { approve: true, flag: 'native:600010001:999', groupId: '600010001' });
  assert.equal(requests[1].headers['x-agent-token'], 'a'.repeat(64));

  const missingTarget = await callTool('qq_handle_group_invite', { approve: true });
  assert.equal(missingTarget.isError, true);
  assert.match(missingTarget.content[0].text, /flag 和 groupId 至少/);

  const approveWithReason = await callTool('qq_handle_group_invite', { flag: 'native:600010001:999', approve: true, reason: '不应存在' });
  assert.equal(approveWithReason.isError, undefined);
  assert.deepEqual(requests[2].body, { approve: true, flag: 'native:600010001:999' });

  await assert.rejects(callTool('qq_handle_group_invite', { flag: 'native:600010001:999', approve: false, reason: 'x'.repeat(101) }));
  assert.equal(requests.length, 3);

  const disabled = loadQQTools(async () => assert.fail('disabled tool must not call bridge'), {
    socialV2: { tools: { groupInvites: false, getVideo: false } },
  });
  assert.equal(disabled.has('qq_list_group_invites'), false);
  assert.equal(disabled.has('qq_handle_group_invite'), false);
  assert.equal(disabled.has('qq_get_message_video'), false);
});

test('qq_get_message_video validates inputs, forwards options, and qq_get_forward_msg skips video auto-batching', async () => {
  const requests = [];
  const sampleBase64 = Buffer.from('jpeg-fixture').toString('base64');
  const callTool = loadQQTools(async (url, init = {}) => {
    const parsedUrl = new URL(String(url));
    requests.push({
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: init.method || 'GET',
      body: init.body ? JSON.parse(init.body) : null,
      headers: init.headers,
    });
    if (parsedUrl.pathname === '/api/socialV2/message-video') {
      const reqFrames = JSON.parse(init.body || '{}')?.frames;
      if (reqFrames === 27) {
        return Response.json({
          ok: true,
          key: 'group:600010001',
          video: {
            index: 1,
            kind: 'video',
            videoRef: 'qqvid:11111111-1111-4111-8111-111111111111',
            mimeType: 'image/jpeg',
            data: sampleBase64,
            duration: 60,
            sizeBytes: 3000000,
            width: 728,
            height: 488,
            originalWidth: 720,
            originalHeight: 1280,
            frameCount: 27,
            sheetCount: 3,
            sheets: [1, 2, 3].map((idx) => ({
              index: idx,
              mimeType: 'image/jpeg',
              data: Buffer.from(`jpeg-sheet-${idx}`).toString('base64'),
              frameCount: 9,
              text: `第 ${idx}/3 张（9 帧 3×3 网格）`,
            })),
            text: '视频 60s，720×1280，2.86MB；共抽 27 帧分 3 张网格图按时间顺序排列；仅含画面不含音频',
          },
        });
      }
      return Response.json({
        ok: true,
        key: 'group:600010001',
        video: {
          index: 1,
          kind: 'video',
          videoRef: 'qqvid:11111111-1111-4111-8111-111111111111',
          mimeType: 'image/jpeg',
          data: sampleBase64,
          duration: 16,
          sizeBytes: 958857,
          width: 728,
          height: 488,
          originalWidth: 360,
          originalHeight: 640,
          frameCount: 6,
          frameTimestamps: [1.3, 3.9, 6.5, 9.1, 11.7, 14.3],
          text: '视频 16s，360×640，0.91MB；已抽 6 帧拼成 3×2 网格，行优先 左上→右下；仅含画面不含音频',
        },
      });
    }
    if (parsedUrl.pathname === '/api/socialV2/forward-message') {
      return Response.json({
        ok: true,
        total: 2,
        messages: [
          {
            sender: '用户A',
            messageId: '101',
            text: '[视频]',
            media: [{ kind: 'video', file: 'a'.repeat(32), videoRef: 'qqvid:22222222-2222-4222-8222-222222222222' }],
            nestedForwardIds: [],
          },
          {
            sender: '用户B',
            messageId: '102',
            text: '[图片]',
            media: [{ kind: 'image', file: 'b'.repeat(32), nativeForwardId: 'native:999', nativeMessageId: '102' }],
            nestedForwardIds: [],
          },
        ],
      });
    }
    if (parsedUrl.pathname === '/api/socialV2/forward-media') {
      return Response.json({ ok: true, images: [] });
    }
    return Response.json({ ok: true });
  });

  assert.equal(callTool.has('qq_get_message_video'), true);
  const res = await callTool('qq_get_message_video', {
    key: 'group:600010001',
    videoRef: 'qqvid:11111111-1111-4111-8111-111111111111',
    startSec: 2,
    endSec: 8,
    frames: 6,
  });
  assert.equal(res.isError, undefined);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].path, '/api/socialV2/message-video');
  assert.deepEqual(requests[0].body, {
    key: 'group:600010001',
    videoRef: 'qqvid:11111111-1111-4111-8111-111111111111',
    startSec: 2,
    endSec: 8,
    frames: 6,
  });
  assert.equal(res.content[1].type, 'image');
  assert.equal(res.content[1].data, sampleBase64);
  assert.match(res.content[0].text, /videoRef/);

  const missingArgs = await callTool('qq_get_message_video', { key: 'group:600010001' });
  assert.equal(missingArgs.isError, true);
  assert.match(missingArgs.content[0].text, /messageId 和 videoRef 至少/);

  const badWindow = await callTool('qq_get_message_video', {
    key: 'group:600010001', messageId: 'id:100', startSec: 5, endSec: 5,
  });
  assert.equal(badWindow.isError, true);
  assert.match(badWindow.content[0].text, /大于 startSec/);

  await callTool('qq_get_forward_msg', { key: 'group:600010001', id: 'native:999' });
  const batchReq = requests.find(r => r.path === '/api/socialV2/forward-media');
  assert.ok(batchReq);
  assert.equal(batchReq.body.media.length, 1);
  assert.equal(batchReq.body.media[0].kind, 'image');

  const multiRes = await callTool('qq_get_message_video', {
    key: 'group:600010001',
    videoRef: 'qqvid:11111111-1111-4111-8111-111111111111',
    frames: 27,
  });
  assert.equal(multiRes.isError, undefined);
  assert.equal(multiRes.content.filter(c => c.type === 'image').length, 3);
  assert.match(multiRes.content[0].text, /sheetCount":3/);
  assert.match(multiRes.content[1].text, /第 1\/3 张/);
  await assert.rejects(callTool('qq_get_message_video', {
    key: 'group:600010001',
    messageId: 'id:100',
    frames: 37,
  }));
});

test('qq_get_message_images, qq_get_image_detail, and qq_get_forward_msg label cardCover cleanly without forwarding raw CDN URLs', async () => {
  const requests = [];
  const sampleBase64 = Buffer.from('jpeg-cover').toString('base64');
  const coverRef = 'qqimg:33333333-3333-4333-8333-333333333333';
  const callTool = loadQQTools(async (url, init = {}) => {
    const parsedUrl = new URL(String(url));
    requests.push({
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: init.method || 'GET',
      body: init.body ? JSON.parse(init.body) : null,
    });
    if (parsedUrl.pathname === '/api/images/message') {
      return Response.json({
        ok: true,
        images: [{
          index: 1, kind: 'cardCover', imageRef: coverRef, mimeType: 'image/jpeg', data: sampleBase64,
          representation: 'preview', width: 640, height: 360, originalWidth: 640, originalHeight: 360,
          originalAvailable: true, canFetchOriginal: true,
        }],
      });
    }
    if (parsedUrl.pathname === '/api/socialV2/image-detail') {
      return Response.json({
        ok: true,
        images: [{
          index: 1, kind: 'cardCover', imageRef: coverRef, mimeType: 'image/jpeg', data: sampleBase64,
          representation: 'original', width: 640, height: 360, originalWidth: 640, originalHeight: 360,
          originalAvailable: true, canFetchOriginal: true,
        }],
      });
    }
    if (parsedUrl.pathname === '/api/socialV2/forward-message') {
      return Response.json({
        ok: true,
        total: 1,
        messages: [{
          sender: '用户A',
          messageId: '101',
          text: '[卡片：哔哩哔哩 — 标题 https://b23.tv/x]',
          cards: [{ tag: '哔哩哔哩', desc: '标题', url: 'https://b23.tv/x', hasCover: true }],
          media: [{ kind: 'cardCover', imageRef: coverRef, url: 'https://cdn.example.invalid/should-not-forward.jpg', summary: '哔哩哔哩卡片封面' }],
          nestedForwardIds: [],
        }],
      });
    }
    if (parsedUrl.pathname === '/api/socialV2/forward-media') {
      return Response.json({
        ok: true,
        images: [{
          index: 1, kind: 'cardCover', imageRef: coverRef, mimeType: 'image/jpeg', data: sampleBase64,
          representation: 'preview', width: 640, height: 360, originalWidth: 640, originalHeight: 360,
          originalAvailable: true, canFetchOriginal: true,
        }],
      });
    }
    return Response.json({ ok: true });
  });

  const msgImg = await callTool('qq_get_message_images', { key: 'group:600010001', messageId: 'id:101' });
  assert.match(msgImg.content[0].text, /\[卡片封面1\]/);
  assert.equal(msgImg.content[1].type, 'image');

  const detail = await callTool('qq_get_image_detail', { key: 'group:600010001', imageRef: coverRef });
  assert.match(detail.content[0].text, /^\[卡片封面1\]/);
  assert.equal(detail.content[1].type, 'image');

  const fwd = await callTool('qq_get_forward_msg', { key: 'group:600010001', id: 'native:888' });
  const batchReq = requests.find(r => r.path === '/api/socialV2/forward-media');
  assert.deepEqual(batchReq.body.media, [{ kind: 'cardCover', imageRef: coverRef }]);
  assert.match(fwd.content[0].text, /\[转发内卡片封面 1\]/);
  const jsonText = fwd.content.filter(c => c.type === 'text').at(-1).text;
  assert.doesNotMatch(jsonText, /should-not-forward\.jpg/);
  assert.match(jsonText, /"url":"https:\/\/b23\.tv\/x"/);
});

test('qq_get_message_images, qq_get_image_detail, and qq_get_forward_msg label stickers distinctly from ordinary images', async () => {
  const sampleBase64 = Buffer.from('webp-sticker').toString('base64');
  const stickerRef = 'qqimg:sticker-ref-1';
  const stickerImg = {
    index: 1, kind: 'sticker', imageRef: stickerRef, mimeType: 'image/webp', data: sampleBase64,
    representation: 'preview', width: 240, height: 240, originalWidth: 240, originalHeight: 240,
    originalAvailable: true, canFetchOriginal: true,
  };
  const callTool = loadQQTools(async (url) => {
    const parsedUrl = new URL(url);
    if (parsedUrl.pathname === '/api/images/message') {
      return Response.json({ ok: true, images: [stickerImg] });
    }
    if (parsedUrl.pathname === '/api/socialV2/image-detail') {
      return Response.json({ ok: true, images: [{ ...stickerImg, representation: 'original' }] });
    }
    if (parsedUrl.pathname === '/api/socialV2/forward-message') {
      return Response.json({
        ok: true,
        total: 1,
        messages: [{
          sender: '用户A',
          messageId: '201',
          text: '[表情包]',
          media: [{ kind: 'sticker', file: 'c'.repeat(32), subType: '1', nativeForwardId: 'native:777', nativeMessageId: '201' }],
          nestedForwardIds: [],
        }],
      });
    }
    if (parsedUrl.pathname === '/api/socialV2/forward-media') {
      return Response.json({ ok: true, images: [stickerImg] });
    }
    return Response.json({ ok: true });
  });

  const msgImg = await callTool('qq_get_message_images', { key: 'private:2875726738', messageId: 'id:201' });
  assert.match(msgImg.content[0].text, /\[表情包1\]/);
  assert.equal(imageMetadata(msgImg)[0].kind, 'sticker');

  const detail = await callTool('qq_get_image_detail', { key: 'private:2875726738', imageRef: stickerRef });
  assert.match(detail.content[0].text, /^\[表情包1\]/);
  assert.equal(imageMetadata(detail)[0].kind, 'sticker');

  const fwd = await callTool('qq_get_forward_msg', { key: 'private:2875726738', id: 'native:777' });
  assert.match(fwd.content[0].text, /\[转发内表情包 1\]/);
  assert.equal(imageMetadata(fwd)[0].kind, 'sticker');
});

test('qq_get_image_detail stops nudging smaller crops once representation is already crop', async () => {
  const sampleBase64 = Buffer.from('cropped-jpeg').toString('base64');
  const callTool = loadQQTools(async () => Response.json({
    ok: true,
    images: [{
      index: 1, kind: 'image', imageRef: 'qqimg:crop-ref-1', mimeType: 'image/jpeg', data: sampleBase64,
      representation: 'crop', width: 220, height: 90, originalWidth: 1920, originalHeight: 1080,
      originalAvailable: true, canFetchOriginal: true,
    }],
  }));
  const cropped = await callTool('qq_get_image_detail', {
    key: 'group:123',
    imageRef: 'qqimg:crop-ref-1',
    crop: { x: 0.5, y: 0.2, width: 0.2, height: 0.1 },
  });
  assert.match(cropped.content[0].text, /勿反复微调坐标重裁/);
  assert.doesNotMatch(cropped.content[0].text, /请从原图裁剪更小区域/);
});

test('qq_send_message surfaces per-item sent/unknown/skipped results and anti-duplicate guidance on partial failure', async () => {
  const callTool = loadQQTools(async () => Response.json({
    ok: false,
    error: 'QQ 第 2/3 条发送结果未知（已成功 1 条，已中止后续 1 条）：QQ 请求超时，操作结果未知',
    key: 'group:456',
    sent: 1,
    failed: 0,
    unknown: 1,
    skipped: 1,
    results: [
      { index: 0, status: 'sent', messageId: '9201' },
      { index: 1, status: 'unknown', error: 'QQ 请求超时，操作结果未知' },
      { index: 2, status: 'skipped' },
    ],
  }, { status: 500 }));
  const res = await callTool('qq_send_message', { key: 'group:456', messages: ['a', 'b', 'c'] });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /9201/);
  assert.match(res.content[0].text, /"status":"unknown"/);
  assert.match(res.content[0].text, /"status":"skipped"/);
  assert.match(res.content[0].text, /请勿重复发送/);
  assert.match(res.content[0].text, /qq_get_conversation_history/);
});

test('qq_get_person and qq_update_person forward queries and profile updates to bridge /api/socialV2 endpoints', async () => {
  const requests = [];
  const callTool = loadQQTools(async (url, init = {}) => {
    const parsedUrl = new URL(String(url));
    requests.push({
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: init.method || 'GET',
      body: init.body ? JSON.parse(init.body) : null,
    });
    if (parsedUrl.pathname === '/api/socialV2/people') {
      return Response.json({ ok: true, found: true, person: { userId: '123456', name: '示例熟人', aliases: ['群A马甲'] } });
    }
    if (parsedUrl.pathname === '/api/socialV2/person') {
      return Response.json({ ok: true, created: false, person: { userId: '123456', name: '示例熟人', aliases: ['群A马甲', '新外号'] } });
    }
    return Response.json({ ok: true });
  });

  const got = await callTool('qq_get_person', { userId: '123456' });
  assert.equal(got.isError, undefined);
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].path, '/api/socialV2/people?userId=123456');
  assert.match(got.content[0].text, /群A马甲/);

  const updated = await callTool('qq_update_person', {
    userId: '123456',
    name: '示例熟人',
    addAliases: ['新外号'],
    relation: '熟人',
    impression: '喜欢聊天',
  });
  assert.equal(updated.isError, undefined);
  assert.equal(requests[1].method, 'POST');
  assert.equal(requests[1].path, '/api/socialV2/person');
  assert.deepEqual(requests[1].body, {
    userId: '123456',
    name: '示例熟人',
    addAliases: ['新外号'],
    relation: '熟人',
    impression: '喜欢聊天',
  });
});
