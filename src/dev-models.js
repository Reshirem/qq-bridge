// opencode 模型目录与思考档目录：让「dev 子服务用哪个模型、多想一会儿」成为可选项，
// 而不是散落在代码里的常量。
//
// 只做三件事：
//   1. 找到本机 opencode CLI（配置 > 环境变量 > Windows Desktop 安装目录 > PATH）；
//   2. 跑 `opencode models` 拿到 provider/model 清单；
//   3. 跑 `opencode api GET /api/model` 拿到每个模型可选的思考档（variant）。
// 不读 opencode 自己的配置文件、不写任何东西 —— 选中哪个由桥接的
// config.devAgent.worker.{model,variant}（或单条任务的同名字段）决定，两者都只是字符串。
//
// 安全注意：`/api/model` 的每一项里都有 `settings`，其中含 provider 的 apiKey。
// 本模块只从它里面取 providerID / modelID / variants[].{id,reasoningEffort}，
// 其余字段一律丢弃，绝不透传给控制台或写进日志。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

/** `opencode models` + `/api/model` 的短期缓存；失败结果不缓存，免得一次抖动锁死一分钟。 */
let catalogCache = { cli: '', at: 0, value: null };

/** 没有配置时的兜底：本机 opencode 免费档，跑得动一般改动。 */
export const DEFAULT_DEV_MODEL = 'opencode/deepseek-v4.1-flash-free';

/** 思考档 id 的形状：`high` / `xhigh` / `minimal` / `none` 这类短标识。 */
const VARIANT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
/** 模型 id 的形状：`provider/model`，与 dev-tasks.js 的校验保持一致。 */
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

/** 思考档长度上限，与 VARIANT_ID_RE 匹配。 */
export const VARIANT_MAX = 32;

/** opencode CLI 解析：配置 > 环境变量 > 本机 Desktop 安装 > PATH。 */
export function resolveOpencodeCli(configured) {
  const candidates = [
    String(configured || '').trim(),
    String(process.env.OPENCODE_CLI ?? '').trim(),
  ];
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'ai.opencode.desktop', 'resources', 'opencode-cli.exe'));
  }
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return 'opencode';
}

/**
 * 思考档 id 校验：空串表示「用模型自己的默认档」。
 * 只校验形状，档位是否真的存在交给 opencode 判断（它会在 `#bogus` 时报
 * `Variant unavailable for provider/model: bogus`）。
 */
export function normalizeVariant(value) {
  if (value === undefined || value === null) return '';
  const raw = String(value).trim();
  if (!raw) return '';
  if (raw.length > VARIANT_MAX) throw new Error(`思考档 id 超过 ${VARIANT_MAX} 个字符：${raw}`);
  if (!VARIANT_ID_RE.test(raw)) throw new Error(`思考档格式不对（例如 high / xhigh / minimal）：${raw}`);
  return raw;
}

/**
 * 拆开 opencode 的 `--model` 写法：`provider/model#variant`。
 * 手填输入框里可以直接粘这种形式；也可以只给模型，思考档留空。
 */
export function parseModelSpec(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { model: '', variant: '' };
  const hash = text.indexOf('#');
  if (hash < 0) {
    if (!MODEL_ID_RE.test(text)) throw new Error(`model 格式应为 provider/model（例如 opencode/deepseek-v4.1-flash-free）：${text}`);
    return { model: text, variant: '' };
  }
  const model = text.slice(0, hash).trim();
  const variant = normalizeVariant(text.slice(hash + 1));
  if (!MODEL_ID_RE.test(model)) throw new Error(`model 格式应为 provider/model（例如 opencode/deepseek-v4.1-flash-free）：${model}`);
  return { model, variant };
}

/** 组装传给 opencode `--model` 的字符串（有思考档时用 `#` 接上）。 */
export function buildOpencodeModelSpec({ model, variant } = {}) {
  const id = String(model ?? '').trim();
  const effort = String(variant ?? '').trim();
  if (!id) return '';
  return effort ? `${id}#${effort}` : id;
}

/**
 * 解析 `opencode models` 的 stdout。每行一个 `provider/model`；
 * 忽略空行、日志行（不以 provider 形状开头）与重复项。
 */
export function parseModelList(stdout) {
  const seen = new Set();
  const models = [];
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const raw = line.trim();
    if (!raw) continue;
    // 允许行尾带注释/说明，只取第一个 token。
    const id = raw.split(/\s+/)[0];
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({ id, provider: id.slice(0, id.indexOf('/')), model: id.slice(id.indexOf('/') + 1) });
  }
  return models;
}

/**
 * 解析 `opencode api GET /api/model` 的 JSON，只留下「模型 → 可选思考档」。
 *
 * 关键：原文每项都带 `settings.apiKey`，这里逐字段白名单取值，绝不透传 `settings`。
 * 返回 `{ 'provider/model': [{ id, effort }] }`；解析失败或字段缺失就返回空对象，
 * 思考档是可选增强，读不到不该让模型选择也不能用。
 */
export function parseVariantCatalog(text) {
  let doc;
  try {
    doc = JSON.parse(String(text ?? ''));
  } catch {
    return {};
  }
  const rows = Array.isArray(doc?.data) ? doc.data : Array.isArray(doc) ? doc : [];
  const catalog = {};
  for (const row of rows) {
    const provider = String(row?.providerID ?? '');
    const model = String(row?.modelID ?? '');
    if (!provider || !model) continue;
    const id = `${provider}/${model}`;
    if (!MODEL_ID_RE.test(id)) continue;
    const seen = new Set();
    const variants = [];
    for (const variant of Array.isArray(row?.variants) ? row.variants : []) {
      const variantId = String(variant?.id ?? '');
      if (!VARIANT_ID_RE.test(variantId) || seen.has(variantId)) continue;
      seen.add(variantId);
      // reasoningEffort 是 OpenAI 风格；Anthropic 风格把它放在 settings.effort。
      const effort = String(variant?.settings?.reasoningEffort ?? variant?.settings?.effort ?? '');
      variants.push({ id: variantId, effort });
    }
    if (variants.length) catalog[id] = variants;
  }
  return catalog;
}

/** 起一个 opencode 子进程并收集输出；超时直接杀掉，永不抛异常。 */
function runCli(executable, args, timeoutMs) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child?.kill(); } catch {}
      finish({ ok: false, code: null, stdout, stderr, error: `opencode ${args[0]} 超时（${Math.round(timeoutMs / 1000)}s）` });
    }, Math.max(1000, Number(timeoutMs) || 15000));
    try {
      child = spawn(executable, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      clearTimeout(timer);
      settled = true;
      resolve({ ok: false, code: null, stdout: '', stderr: '', error: `无法启动 opencode：${error?.message ?? error}` });
      return;
    }
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (error) => finish({ ok: false, code: null, stdout, stderr, error: `无法启动 opencode：${error?.message ?? error}` }));
    child.on('close', (code) => finish({ ok: code === 0, code, stdout, stderr, error: code === 0 ? '' : `opencode 退出码 ${code}` }));
  });
}

/**
 * 读取 opencode 的模型目录（含每个模型的思考档）。失败时返回错误说明而不是抛异常：
 * 控制台只是想要两个下拉框，opencode 没装好不应该让整页报错。
 *
 * `cacheMs > 0` 时按 CLI 路径缓存结果：每次打开控制台都起子进程没必要，
 * 「刷新目录」按钮用 `cacheMs: 0` 绕过缓存。
 */
export async function listOpencodeModels({ cli, timeoutMs = 15000, cacheMs = 60_000 } = {}) {
  const executable = resolveOpencodeCli(cli);
  if (cacheMs > 0 && catalogCache.value && catalogCache.cli === executable && Date.now() - catalogCache.at < cacheMs) {
    return catalogCache.value;
  }

  const listed = await runCli(executable, ['models'], timeoutMs);
  const models = parseModelList(listed.stdout);
  if (!models.length) {
    return {
      ok: false,
      cli: executable,
      models: [],
      variantsAvailable: false,
      variantError: '',
      error: (listed.stderr.trim() || listed.error || 'opencode models 没有输出任何模型').slice(0, 500),
    };
  }

  // 思考档是加分项：拿不到就返回空目录，模型清单照常可用。
  const variantRun = await runCli(executable, ['api', 'GET', '/api/model'], timeoutMs);
  const catalog = variantRun.ok ? parseVariantCatalog(variantRun.stdout) : {};
  const hadVariants = Object.keys(catalog).length > 0;
  const enriched = models.map((item) => ({ ...item, variants: catalog[item.id] ?? [] }));
  const value = {
    ok: true,
    cli: executable,
    models: enriched,
    variantsAvailable: hadVariants,
    variantError: hadVariants ? '' : (variantRun.stderr.trim() || variantRun.error || 'opencode 没有返回思考档目录').slice(0, 300),
    error: '',
  };
  if (cacheMs > 0) catalogCache = { cli: executable, at: Date.now(), value };
  return value;
}
