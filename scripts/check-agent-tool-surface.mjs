// 打印某个 agent preset 最近一次真实请求里模型看到的工具清单。
// 用途：改完 preset 插件行后确认「主会话到底有没有 read/glob/grep 这些工具」，
// 不必去问会话里的角色，也不用发消息触发模型。
//
// 用法：
//   node scripts/check-agent-tool-surface.mjs                     # 默认看最新 1 个发过请求的 desktop-agent 会话
//   node scripts/check-agent-tool-surface.mjs --limit 5           # 检查最近 5 个发过请求的会话
//   node scripts/check-agent-tool-surface.mjs --session 0355406e  # 指定会话 id 前缀
//   node scripts/check-agent-tool-surface.mjs --require read,glob,grep --require-missing write
//
// DSH 把会话记录写成 ~/.dsh/sessions/<workspace>/<session>/session.v4.jsonl(.zstd)，
// 其中 request/header 条目就是发给模型的完整工具 schema。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const argv = process.argv.slice(2);
const option = (name, fallback = '') => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && argv[index + 1] && !argv[index + 1].startsWith('--') ? argv[index + 1] : fallback;
};

const dshHome = process.env.DSH_HOME && process.env.DSH_HOME.trim() ? process.env.DSH_HOME.trim() : path.join(os.homedir(), '.dsh');
const sessionsRoot = path.join(dshHome, 'sessions');
const workspaceHint = String(option('preset', 'desktop-agent')).toLowerCase();
const sessionHint = String(option('session', '')).toLowerCase();
const limitRaw = Number(option('limit', '1'));
const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 50) : 1;
const must = String(option('require', 'read,glob,grep')).split(',').map((item) => item.trim()).filter(Boolean);
const mustNot = String(option('require-missing', '')).split(',').map((item) => item.trim()).filter(Boolean);

function listSessionDirs() {
  if (!fs.existsSync(sessionsRoot)) return [];
  const out = [];
  for (const workspace of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!workspace.isDirectory()) continue;
    if (workspaceHint && !workspace.name.toLowerCase().includes(workspaceHint)) continue;
    const workspaceDir = path.join(sessionsRoot, workspace.name);
    for (const session of fs.readdirSync(workspaceDir, { withFileTypes: true })) {
      if (!session.isDirectory()) continue;
      if (sessionHint && !session.name.toLowerCase().includes(sessionHint)) continue;
      const dir = path.join(workspaceDir, session.name);
      const file = ['session.v4.jsonl.zstd', 'session.v4.jsonl']
        .map((name) => path.join(dir, name))
        .find((candidate) => fs.existsSync(candidate));
      if (file) out.push({ dir, file, mtime: fs.statSync(file).mtimeMs, session: session.name });
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

function readTranscript(file) {
  const raw = fs.readFileSync(file);
  if (file.endsWith('.zstd')) {
    if (typeof zlib.zstdDecompressSync !== 'function') {
      throw new Error(`当前 Node（${process.version}）不支持 zstd，无法解压 ${path.basename(file)}`);
    }
    return zlib.zstdDecompressSync(raw).toString('utf8');
  }
  return raw.toString('utf8');
}

/** 取最后一条 request/header 的工具名；没有请求的会话返回 null。 */
function toolNames(file) {
  const entries = readTranscript(file).split(/\r?\n/).filter(Boolean);
  let names = null;
  for (const line of entries) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type !== 'request/header') continue;
    const tools = entry?.data?.header?.tools;
    if (Array.isArray(tools)) names = tools.map((tool) => tool.name).filter(Boolean);
  }
  return names;
}

const sessions = listSessionDirs();
if (!sessions.length) {
  console.error(`没有找到 ${workspaceHint ? `工作区含 “${workspaceHint}” 的` : ''}会话记录：${sessionsRoot}`);
  process.exit(2);
}

let checked = 0;
for (const session of sessions) {
  if (checked >= limit) break;
  let names;
  try {
    names = toolNames(session.file);
  } catch (error) {
    console.log(`${session.session}  ${new Date(session.mtime).toLocaleString('sv-SE')}  读取失败：${error.message}`);
    process.exitCode = 1;
    checked += 1;
    continue;
  }
  if (!names) {
    if (sessionHint) {
      console.log(`${session.session}  ${new Date(session.mtime).toLocaleString('sv-SE')}  还没有发过请求（无工具清单）`);
      checked += 1;
    }
    continue;
  }
  checked += 1;
  const missing = must.filter((name) => !names.includes(name));
  const unexpected = mustNot.filter((name) => names.includes(name));
  const head = `${session.session}  ${new Date(session.mtime).toLocaleString('sv-SE')}  工具 ${names.length} 个`;
  console.log(`${head}\n  清单：${names.join(', ')}`);
  if (missing.length) console.log(`  ✖ 缺少：${missing.join(', ')}`);
  if (unexpected.length) console.log(`  ✖ 不该出现：${unexpected.join(', ')}`);
  if (!missing.length && !unexpected.length) console.log('  ✓ 必需工具齐全');
  if (missing.length || unexpected.length) process.exitCode = 1;
}
if (checked === 0) {
  console.error('找到会话目录，但尚未产生带 request/header 的模型请求。');
  process.exit(2);
}
