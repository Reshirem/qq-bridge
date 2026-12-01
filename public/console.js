import { refreshOverview } from './overview.js';

async function api(path, method, body) {
  const headers = body ? {'content-type':'application/json'} : {};
  const res = await fetch(path, { method: method || 'GET', headers, body: body ? JSON.stringify(body) : undefined });
  if (res.status === 401) {
    location.reload();
    throw new Error('控制台登录已失效，正在返回登录页');
  }
  return res.json();
}
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
// QQ 独立通道健康：控制台是唯一的可视化出口（桥接侧只有日志）。
function renderQQHealth(health) {
  const el = document.getElementById('qqHealthWarn');
  const strong = document.getElementById('metricQQHealth');
  const hint = document.getElementById('metricQQHealthHint');
  if (!el || !strong || !hint) return;
  if (!health || typeof health !== 'object') {
    el.style.display = 'none';
    strong.textContent = '未知';
    strong.className = '';
    hint.textContent = '等待 QQ 独立通道上报';
    return;
  }
  if (health.degraded) {
    strong.textContent = '连接异常';
    strong.className = 'err';
    hint.textContent = health.hint || '桌面 QQ 通道异常';
    document.getElementById('qqHealthWarnHint').textContent = health.hint || hint.textContent;
    el.style.display = '';
    return;
  }
  el.style.display = 'none';
  if (!health.connected) {
    strong.textContent = '未连接';
    strong.className = 'err';
    hint.textContent = health.hint || '等待桌面 QQ 连接';
    return;
  }
  if (health.accountOnline === false) {
    strong.textContent = '账号离线';
    strong.className = 'warn';
    hint.textContent = health.hint || 'QQ 账号离线';
    return;
  }
  strong.textContent = '已连接';
  strong.className = 'ok';
  hint.textContent = health.reader === 'ready' ? '桌面 QQ 独立通道正常' : '已连接，等待历史读取器就绪';
}

async function refresh() {
  try {
    const s = await api('/api/status');
    updateOverview(s);
  } catch (e) { document.getElementById('statusText').textContent = '连接中断 · 请检查桥接服务'; setConnectionError(e); }
}

// ── 人格管理 ────────────────────────────────────────────────────────────────
// 当前人格卡由 DSH 每次提示词组装时动态放入 persona 固定前缀。
let roleEditorState = { mode: 'new', name: '' };
let roleCache = [];
let roleRecommendedChars = 6000;

function roleCharCount(text) {
  return Array.from(String(text ?? '')).length;
}

function estimateRoleTokens(text) {
  let cjkChars = 0;
  let otherChars = 0;
  for (const character of String(text ?? '')) {
    const code = character.codePointAt(0);
    const isCjk =
      (code >= 0x1100 && code <= 0x11ff) ||
      (code >= 0x2e80 && code <= 0x2fff) ||
      (code >= 0x3000 && code <= 0x30ff) ||
      (code >= 0x3100 && code <= 0x312f) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef) ||
      (code >= 0x20000 && code <= 0x2fa1f);
    if (isCjk) cjkChars += 1;
    else otherChars += 1;
  }
  return Math.ceil(cjkChars * 0.6 + otherChars * 0.3);
}

function setRoleMsg(text, ok) {
  const el = document.getElementById('roleCreateMsg');
  el.textContent = text;
  el.className = ok === undefined ? 'meta' : (ok ? 'meta ok' : 'meta err');
}

function renderRoleEditor() {
  const editing = roleEditorState.mode === 'edit';
  document.getElementById('roleEditorMeta').textContent = editing
    ? `正在编辑「${roleEditorState.name}」：改完点「保存修改」；改名字会同时重命名文件。`
    : '当前是「新建」模式：填好名称与内容后点「新建人格」；名称与已有的人格同名则会改为保存修改。';
  document.getElementById('roleCreate').textContent = editing ? '保存修改' : '新建人格';
  updateRoleEditorWarnings();
}

function roleEditorWarnings(text) {
  const chars = roleCharCount(text);
  return chars > roleRecommendedChars
    ? `⚠️ 超过建议的 ${roleRecommendedChars} 字符（约 ${estimateRoleTokens(text)} tokens）；保存后仍会完整加入 persona 固定前缀。`
    : '';
}

function updateRoleEditorWarnings() {
  const content = document.getElementById('newRoleContent').value;
  const chars = roleCharCount(content);
  const tokens = estimateRoleTokens(content);
  document.getElementById('roleEditorStats').textContent = `${chars.toLocaleString()} 字符 · 约 ${tokens.toLocaleString()} tokens`;
  document.getElementById('roleEditorWarnings').textContent = roleEditorWarnings(content);
}

async function openRoleForEdit(name) {
  setRoleMsg('读取中…');
  const res = await api('/api/roles/content?name=' + encodeURIComponent(name));
  if (!res.ok) { setRoleMsg(res.error || '读取失败', false); return; }
  document.getElementById('newRoleName').value = name;
  document.getElementById('newRoleContent').value = res.content;
  roleEditorState = { mode: 'edit', name };
  renderRoleEditor();
  updateRoleEditorWarnings();
  setRoleMsg(`已载入「${name}」（${res.chars.toLocaleString()} 字符，约 ${Number(res.estimatedTokens ?? estimateRoleTokens(res.content)).toLocaleString()} tokens）`, true);
}

function resetRoleForm() {
  document.getElementById('newRoleName').value = '';
  document.getElementById('newRoleContent').value = '';
  roleEditorState = { mode: 'new', name: '' };
  renderRoleEditor();
  updateRoleEditorWarnings();
  setRoleMsg('');
}

async function refreshRoles() {
  try {
    const r = await api('/api/roles');
    if (Number.isFinite(Number(r.limits?.recommendedChars))) roleRecommendedChars = Number(r.limits.recommendedChars);
    const names = Array.isArray(r.roles) ? r.roles : [];
    roleCache = Array.isArray(r.summaries) && r.summaries.length === names.length
      ? r.summaries
      : names.map((name) => ({ name, chars: 0, estimatedTokens: 0, bytes: 0, excerpt: '', recommendedLengthExceeded: false }));
    const box = document.getElementById('roleList');
    box.replaceChildren();
    if (!roleCache.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = '<strong>还没有人格</strong><p>在「编辑人格提示词」里填名称与内容，点「新建人格」创建第一个。</p>';
      box.appendChild(empty);
    }
    for (const role of roleCache) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'persona-item' + (role.name === r.current ? ' active' : '');
      item.setAttribute('aria-pressed', String(role.name === r.current));
      const head = document.createElement('span');
      head.className = 'persona-item-head';
      const title = document.createElement('strong');
      title.textContent = role.name;
      head.appendChild(title);
      if (role.name === r.current) {
        const badge = document.createElement('span');
        badge.className = 'persona-badge';
        badge.textContent = '启用中';
        head.appendChild(badge);
      }
      if (role.recommendedLengthExceeded) {
        const badge = document.createElement('span');
        badge.className = 'persona-badge warn';
        badge.textContent = '较长';
        badge.title = `超过建议的 ${roleRecommendedChars} 字符；人格卡仍会完整载入`;
        head.appendChild(badge);
      }
      const meta = document.createElement('small');
      meta.textContent = `${role.chars.toLocaleString()} 字符 · 约 ${Number(role.estimatedTokens ?? 0).toLocaleString()} tokens · 完整载入${role.excerpt ? ' · ' + role.excerpt : ''}`;
      item.append(head, meta);
      item.addEventListener('click', () => openRoleForEdit(role.name));
      box.appendChild(item);
    }
    const hint = document.getElementById('roleListHint');
    if (hint) hint.textContent = roleCache.length ? `共 ${roleCache.length} 个 · 点任意一个载入编辑` : '';
    renderRoleEditor();
  } catch (error) {
    document.getElementById('roleList').textContent = '加载失败：' + (error?.message ?? error);
  }
}

// ── 全局 desktop-agent 提示词 ───────────────────────────────────────────────
let desktopPromptOriginalModules = [];
let desktopPromptOriginalContent = '';
let desktopPromptEditing = false;
let desktopPromptPreset = 'desktop-agent';

function setSimMsg(text, ok) {
  const el = document.getElementById('desktopPromptMsg');
  el.textContent = text;
  el.className = ok === undefined ? 'meta' : (ok ? 'meta ok' : 'meta err');
}

function setSimEditing(editing) {
  desktopPromptEditing = editing;
  document.querySelectorAll('#desktopPromptModules .prompt-module-card').forEach((card) => {
    const textarea = card.querySelector('.prompt-module-textarea');
    const toggle = card.querySelector('.prompt-module-toggle input');
    const titleInput = card.querySelector('.prompt-module-title-input');
    const titleDisplay = card.querySelector('.prompt-module-title-display');
    const removeButton = card.querySelector('.prompt-module-remove');
    const required = card.dataset.required === 'true';
    textarea.readOnly = !editing;
    textarea.classList.toggle('editing', editing);
    toggle.disabled = !editing || required;
    if (titleInput) {
      titleInput.disabled = !editing;
      if (titleDisplay) titleDisplay.hidden = editing;
      titleInput.hidden = !editing;
    }
    if (removeButton) removeButton.hidden = !editing;
  });
  const addButton = document.getElementById('desktopPromptAddModule');
  addButton.hidden = !editing;
  addButton.disabled = !editing;
  document.getElementById('desktopPromptEdit').disabled = editing;
  document.getElementById('desktopPromptSave').disabled = !editing;
  document.getElementById('desktopPromptCancel').disabled = !editing;
}

function collectPromptModules() {
  return [...document.querySelectorAll('#desktopPromptModules .prompt-module-card')].map((card) => {
    const module = {
      id: card.dataset.moduleId,
      enabled: card.querySelector('.prompt-module-toggle input').checked,
      content: card.querySelector('.prompt-module-textarea').value,
    };
    if (card.dataset.custom === 'true') {
      module.custom = true;
      module.title = card.querySelector('.prompt-module-title-input').value;
    }
    return module;
  });
}

function updatePromptPreview() {
  const content = collectPromptModules()
    .filter((module) => module.enabled)
    .map((module) => {
      const definition = desktopPromptOriginalModules.find((item) => item.id === module.id);
      return `【${module.title || definition?.title || module.id}】\n${module.content.trim()}`;
    })
    .join('\n\n');
  document.getElementById('desktopPromptPreview').value = content;
  return content;
}

function renderPromptModules(modules) {
  const list = document.getElementById('desktopPromptModules');
  list.replaceChildren();
  for (const module of modules || []) {
    const card = document.createElement('section');
    card.className = 'prompt-module-card';
    card.dataset.moduleId = module.id;
    card.dataset.required = module.required ? 'true' : 'false';
    card.dataset.custom = module.custom === true ? 'true' : 'false';

    const head = document.createElement('div');
    head.className = 'prompt-module-head';
    if (module.custom) {
      const titleDisplay = document.createElement('h4');
      titleDisplay.className = 'prompt-module-title-display';
      titleDisplay.textContent = module.title;
      head.appendChild(titleDisplay);

      const titleInput = document.createElement('input');
      titleInput.type = 'text';
      titleInput.className = 'prompt-module-title-input';
      titleInput.value = module.title;
      titleInput.maxLength = 80;
      titleInput.placeholder = '模块名称';
      titleInput.disabled = !desktopPromptEditing;
      titleInput.hidden = !desktopPromptEditing;
      titleInput.setAttribute('aria-label', '自定义模块名称');
      titleInput.addEventListener('input', () => {
        titleDisplay.textContent = titleInput.value || '未命名模块';
        updatePromptPreview();
      });
      head.appendChild(titleInput);
    } else {
      const title = document.createElement('h4');
      title.className = 'prompt-module-title-display';
      title.textContent = module.title;
      head.appendChild(title);
    }

    const toggleLabel = document.createElement('label');
    toggleLabel.className = 'prompt-module-toggle';
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.checked = module.enabled === true;
    toggle.disabled = module.required === true;
    toggle.setAttribute('aria-label', `${module.title} 模块开关`);
    const toggleText = document.createElement('span');
    if (module.required) toggleText.className = 'prompt-module-required';
    toggleText.textContent = module.required ? '必须启用' : (toggle.checked ? '已启用' : '已关闭');
    toggle.addEventListener('change', () => {
      toggleText.textContent = toggle.checked ? '已启用' : '已关闭';
      updatePromptPreview();
    });
    toggleLabel.append(toggle, toggleText);
    head.appendChild(toggleLabel);
    if (module.custom) {
      const removeButton = document.createElement('button');
      removeButton.type = 'button';
      removeButton.className = 'prompt-module-remove small';
      removeButton.textContent = '删除模块';
      removeButton.hidden = !desktopPromptEditing;
      removeButton.addEventListener('click', () => {
        card.remove();
        updatePromptPreview();
      });
      head.appendChild(removeButton);
    }
    card.appendChild(head);

    const description = document.createElement('p');
    description.className = 'prompt-module-description';
    description.textContent = module.description || '';
    card.appendChild(description);

    const editor = document.createElement('details');
    editor.className = 'prompt-module-editor';
    const editorSummary = document.createElement('summary');
    editorSummary.textContent = '查看 / 编辑模块正文';
    editor.appendChild(editorSummary);
    const textarea = document.createElement('textarea');
    textarea.className = 'prompt-module-textarea';
    textarea.spellcheck = false;
    textarea.readOnly = true;
    textarea.value = module.content || '';
    textarea.setAttribute('aria-label', `${module.title} 提示词正文`);
    textarea.addEventListener('input', updatePromptPreview);
    editor.appendChild(textarea);
    card.appendChild(editor);
    list.appendChild(card);
  }
  updatePromptPreview();
}

function newCustomPromptModuleId() {
  const random = globalThis.crypto?.randomUUID?.()
    || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `custom-${random.toLowerCase().replace(/[^a-z0-9-]/g, '')}`;
}

function addCustomPromptModule() {
  const modules = collectPromptModules();
  if (modules.filter((module) => module.custom).length >= 32) {
    setSimMsg('自定义模块最多添加 32 个。', false);
    return;
  }
  const existingTitles = new Set(modules.map((module) => String(module.title || '').trim().toLocaleLowerCase()));
  let number = 1;
  while (existingTitles.has(`自定义模块 ${number}`.toLocaleLowerCase())) number += 1;
  const module = {
    id: newCustomPromptModuleId(),
    title: `自定义模块 ${number}`,
    description: '用户添加的固定前缀模块。',
    required: false,
    enabled: true,
    content: '',
    custom: true,
  };
  renderPromptModules([...modules, module]);
  setSimEditing(desktopPromptEditing);
  const card = document.querySelector(`#desktopPromptModules [data-module-id="${module.id}"]`);
  card?.querySelector('.prompt-module-editor')?.setAttribute('open', '');
  card?.querySelector('.prompt-module-title-input')?.focus();
  updatePromptPreview();
  setSimMsg('已添加自定义模块，请填写正文后保存。');
}

async function refreshSimPrompt() {
  setSimMsg('读取中…');
  try {
    const r = await api('/api/preset/desktop-agent-prompt/modules?preset=' + encodeURIComponent(desktopPromptPreset));
    if (!r.ok) {
      document.getElementById('desktopPromptModules').replaceChildren();
      document.getElementById('desktopPromptPreview').value = '';
      setSimEditing(false);
      document.getElementById('desktopPromptEdit').disabled = true;
      setSimMsg(r.error || '读取失败', false);
      document.getElementById('desktopPromptStatus').textContent = '不可用';
      return;
    }
    desktopPromptOriginalModules = (r.modules || []).map((module) => ({ ...module }));
    desktopPromptOriginalContent = r.content || '';
    renderPromptModules(desktopPromptOriginalModules);
    setSimEditing(false);
    document.getElementById('desktopPromptEdit').disabled = false;
    setSimMsg('');
    document.getElementById('desktopPromptStatus').textContent =
      `数字角色 · ${r.chars} 字符${r.status?.patchCurrent ? ' · 配置包已同步' : ' · 配置包待更新'}`;
    document.getElementById('desktopPromptWarnings').textContent = (r.warnings || []).length
      ? '⚠️ ' + r.warnings.join('；') : '';
    document.getElementById('desktopPromptRestart').textContent =
      '更改会写入数字角色预设；重启 DSH 并重建全局会话后加载新版。';
  } catch (error) {
    setSimEditing(false);
    document.getElementById('desktopPromptEdit').disabled = true;
    setSimMsg('读取失败：' + (error?.message ?? error), false);
  }
}

const runtimePromptTemplateFields = [
  ['roleCard', 'runtimePromptRoleCard'],
  ['qqAttention', 'runtimePromptQqAttention'],
  ['qqSource', 'runtimePromptQqSource'],
  ['restExpired', 'runtimePromptRestExpired'],
  ['qqWake', 'runtimePromptQqWake'],
  ['recovery', 'runtimePromptRecovery'],
  ['missingRest', 'runtimePromptMissingRest'],
  ['memoryBootstrap', 'runtimePromptMemoryBootstrap'],
];
let runtimePromptTemplateDefaults = null;

function setRuntimePromptTemplatesMsg(text, ok) {
  const el = document.getElementById('runtimePromptTemplatesMsg');
  el.textContent = text;
  el.className = ok === undefined ? 'meta' : (ok ? 'meta ok' : 'meta err');
}

function renderRuntimePromptTemplates(templates) {
  for (const [key, id] of runtimePromptTemplateFields) {
    document.getElementById(id).value = templates?.[key] ?? '';
  }
}

function collectRuntimePromptTemplates() {
  return Object.fromEntries(runtimePromptTemplateFields.map(([key, id]) => [
    key,
    document.getElementById(id).value,
  ]));
}

async function refreshRuntimePromptTemplates() {
  const saveButton = document.getElementById('runtimePromptTemplatesSave');
  saveButton.disabled = true;
  setRuntimePromptTemplatesMsg('读取中…');
  try {
    const response = await api('/api/desktop-agent/prompt-templates');
    if (!response.ok) throw new Error(response.error || '读取失败');
    runtimePromptTemplateDefaults = response.defaults || {};
    renderRuntimePromptTemplates(response.templates || {});
    saveButton.disabled = false;
    setRuntimePromptTemplatesMsg('');
  } catch (error) {
    setRuntimePromptTemplatesMsg(`读取失败：${error?.message ?? error}`, false);
  }
}

document.getElementById('runtimePromptTemplatesSave').addEventListener('click', async () => {
  const templates = collectRuntimePromptTemplates();
  const saveButton = document.getElementById('runtimePromptTemplatesSave');
  saveButton.disabled = true;
  setRuntimePromptTemplatesMsg('保存中…');
  try {
    const response = await api('/api/desktop-agent/prompt-templates', 'POST', { templates });
    if (!response.ok) throw new Error(response.error || '保存失败');
    renderRuntimePromptTemplates(response.templates || templates);
    setRuntimePromptTemplatesMsg('已保存；人格卡模板会在下一次 DSH 提示词组装时生效，其他模板用于后续对应事件。', true);
  } catch (error) {
    setRuntimePromptTemplatesMsg(`保存失败：${error?.message ?? error}`, false);
  } finally {
    saveButton.disabled = false;
  }
});

document.getElementById('runtimePromptTemplatesDefaults').addEventListener('click', () => {
  if (!runtimePromptTemplateDefaults) return;
  renderRuntimePromptTemplates(runtimePromptTemplateDefaults);
  setRuntimePromptTemplatesMsg('已填入默认内容；点击“保存运行时提示模板”后才会生效。');
});

// ── DSH 模型与思考强度 ──────────────────────────────────────────────────────
let dshModelOptions = [];
let dshEffortFallbackOptions = ['low', 'high', 'max'];

function populateDshEfforts(options, labels, preferred, providerDefault) {
  const select = document.getElementById('dshEffortSelect');
  const values = [...new Set((options || []).map((value) => String(value ?? '').trim()).filter(Boolean))];
  select.replaceChildren();
  for (const value of values) {
    const option = document.createElement('option');
    option.value = value;
    const info = labels?.[value] || {};
    const isDefault = value === providerDefault;
    option.textContent = `${info.name ? `${info.name} · ` : ''}${value}${isDefault ? '（DSH 默认）' : ''}`;
    if (info.description) option.title = info.description;
    select.appendChild(option);
  }
  const selected = values.includes(preferred) ? preferred
    : values.includes(providerDefault) ? providerDefault
      : values[0] || '';
  select.value = selected;
}

function renderDshModelOptions(r) {
  const select = document.getElementById('dshModelSelect');
  const note = document.getElementById('dshModelNote');
  const raw = Array.isArray(r.modelOptions) ? r.modelOptions : [];
  dshEffortFallbackOptions = Array.isArray(r.options) && r.options.length ? r.options : ['low', 'high', 'max'];
  dshModelOptions = raw.map((item) => ({ ...item }));

  let currentIndex = dshModelOptions.findIndex((item) => item.provider === r.provider && item.model === r.model);
  if (currentIndex < 0 && r.provider && r.model) {
    dshModelOptions.push({
      provider: r.provider,
      providerName: `${r.provider}（当前配置）`,
      model: r.model,
      modelName: r.model,
      description: '当前配置不在 DSH 返回的可用模型目录中；如需修改，请使用手动填写。',
      reasoningEfforts: dshEffortFallbackOptions,
      reasoningLabels: r.labels || {},
      effortSource: 'fallback',
      defaultEffort: r.providerDefault || ''
    });
    currentIndex = dshModelOptions.length - 1;
  } else if (currentIndex >= 0 && !dshModelOptions[currentIndex].reasoningEfforts?.length) {
    dshModelOptions[currentIndex].reasoningEfforts = dshEffortFallbackOptions;
    dshModelOptions[currentIndex].reasoningLabels = r.labels || {};
    dshModelOptions[currentIndex].effortSource = 'fallback';
    dshModelOptions[currentIndex].defaultEffort = r.providerDefault || '';
  }

  select.replaceChildren();
  if (raw.length) {
    const groups = new Map();
    dshModelOptions.forEach((item, index) => {
      const label = item.providerName || item.provider;
      let group = groups.get(label);
      if (!group) {
        group = document.createElement('optgroup');
        group.label = label;
        groups.set(label, group);
        select.appendChild(group);
      }
      const option = document.createElement('option');
      option.value = String(index);
      option.textContent = item.modelName && item.modelName !== item.model
        ? `${item.modelName} · ${item.model}` : item.model;
      if (item.description) option.title = item.description;
      group.appendChild(option);
    });
    select.disabled = false;
    if (currentIndex >= 0) select.value = String(currentIndex);
    note.textContent = `已从 DSH 读取 ${raw.length} 个模型。思考强度会随所选模型切换；若目录未列出所需模型，可展开手动填写。`;
  } else {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = 'DSH 模型目录不可用，请手动填写';
    select.appendChild(option);
    select.disabled = true;
    note.textContent = r.catalogError
      ? `无法读取 DSH 模型目录：${r.catalogError}。仍可手动填写 Provider / Model ID。`
      : 'DSH 没有返回可用模型；仍可手动填写 Provider / Model ID。';
  }

  document.getElementById('dshProviderInput').value = r.provider || '';
  document.getElementById('dshModelInput').value = r.model || '';
  const currentModel = currentIndex >= 0 ? dshModelOptions[currentIndex] : null;
  const currentModelEfforts = currentModel?.reasoningEfforts?.length ? [...currentModel.reasoningEfforts] : [...dshEffortFallbackOptions];
  const currentEffortSupported = currentModel?.effortSource !== 'dsh' || currentModel.reasoningEfforts.includes(r.reasoningEffort);
  const currentLabels = { ...(currentModel?.reasoningLabels || r.labels || {}) };
  if (!currentEffortSupported && r.reasoningEffort) {
    currentModelEfforts.push(r.reasoningEffort);
    currentLabels[r.reasoningEffort] = { name: '当前配置（未被 DSH 目录声明）', description: '请从当前模型公布的思考档位中选择并保存。' };
  }
  populateDshEfforts(
    currentModelEfforts,
    currentLabels,
    r.reasoningEffort,
    currentModel?.defaultEffort || r.providerDefault
  );

  const effortParts = [];
  if (currentModel?.defaultEffort || r.providerDefault) effortParts.push(`所选模型的 DSH 默认档位是 ${currentModel?.defaultEffort || r.providerDefault}`);
  effortParts.push(currentEffortSupported && currentModel?.effortSource === 'dsh'
    ? '档位取自所选模型在 DSH 公布的能力'
    : currentEffortSupported
      ? '当前模型能力暂不可读，档位使用内置回退清单'
      : `当前配置档位 ${r.reasoningEffort} 不在 DSH 公布的可用范围内，请选择并保存一个已列出的档位`);
  document.getElementById('dshEffortNote').textContent = effortParts.join('；') + '。';
  document.getElementById('dshEffortSideEffect').textContent = r.globalSideEffect
    ? '模型或思考强度会在下一条消息应用；DSH 也会将选择写入全局默认，新建的 DSH 会话默认值会随之改变。'
    : '';
}

async function refreshDshModel() {
  try {
    const r = await api('/api/dsh/model');
    document.getElementById('dshModelText').textContent = r.model || '-';
    document.getElementById('dshProviderText').textContent = r.provider || '-';
    renderDshModelOptions(r);
    document.getElementById('dshModelMsg').textContent = '';
    document.getElementById('dshEffortMsg').textContent = '';
  } catch (error) {
    const message = '读取失败：' + (error?.message ?? error);
    document.getElementById('dshModelNote').textContent = message + '。可展开手动填写模型。';
    document.getElementById('dshEffortNote').textContent = message;
    document.getElementById('dshModelSelect').disabled = true;
    document.getElementById('dshEffortMsg').textContent = message;
  }
}

function renderTestSendLists(w) {
  document.getElementById('wlGroups').value = (w.allow?.groups || []).join(', ');
  document.getElementById('wlPrivate').value = (w.allow?.private || []).join(', ');
  document.getElementById('dnGroups').value = (w.deny?.groups || []).join(', ');
  document.getElementById('dnPrivate').value = (w.deny?.private || []).join(', ');
}

async function refreshWhitelist(scope) {
  try {
    const w = await api('/api/whitelist');
    if (w.error) throw new Error(w.error);
    if (scope !== 'owner') renderTestSendLists(w);
    if (scope !== 'test') document.getElementById('ownerQQ').value = w.ownerQQ != null ? String(w.ownerQQ) : '';
  } catch (error) {
    document.getElementById('ownerQQMsg').textContent = '读取失败：' + error.message;
    document.getElementById('ownerQQMsg').className = 'meta err';
  }
}

let desktopAgentStatusAt = 0;
let desktopAgentStatusRequest = null;
let desktopAgentInfo = null;
let desktopAgentControlsAvailable = false;
const desktopAgentSleepScheduleState = {
  snapshot: null, dirty: false, editVersion: 0, revision: 0, saving: false, request: null,
};

function desktopAgentSleepScheduleFormValue() {
  return {
    enabled: document.getElementById('desktopAgentSleepScheduleEnabled').checked,
    sleepTime: document.getElementById('desktopAgentSleepTime').value,
    wakeTime: document.getElementById('desktopAgentWakeTime').value,
  };
}

function desktopAgentSleepScheduleMatches(schedule) {
  const value = desktopAgentSleepScheduleFormValue();
  return !!schedule && value.enabled === schedule.enabled && value.sleepTime === schedule.sleepTime && value.wakeTime === schedule.wakeTime;
}

function desktopAgentScheduledTime(value, timeZone) {
  if (!Number.isFinite(value)) return '未安排';
  try {
    return new Intl.DateTimeFormat('zh-CN', { timeZone, dateStyle: 'short', timeStyle: 'short', hour12: false }).format(new Date(value));
  } catch {
    return new Date(value).toISOString();
  }
}

function desktopAgentSleepingDescription(info) {
  const snapshot = desktopAgentSleepScheduleState.snapshot;
  const scheduled = snapshot?.schedule.enabled;
  const nextWake = scheduled && Number.isFinite(snapshot.nextWakeAt)
    ? `${desktopAgentScheduledTime(snapshot.nextWakeAt, snapshot.timeZone)}（${snapshot.timeZone}）`
    : '';
  return {
    label: info.running ? '睡眠中；正在等待 DSH 取消当前回合'
      : nextWake ? `睡眠中；下次起床 ${nextWake}`
        : scheduled ? '睡眠中；已启用每日定时起床'
          : snapshot ? '睡眠中；定时起床未启用' : '睡眠中；正在读取定时设置',
    hint: nextWake ? `下次定时起床 ${nextWake}；也可由 ownerQQ 私聊发送 /起床 提前恢复`
      : '由 ownerQQ 私聊发送 /起床 恢复',
  };
}

function applyDesktopAgentSleepSchedule(response) {
  if (!response?.ok || !response.schedule) throw new Error(response?.error || '定时设置响应无效');
  const state = desktopAgentSleepScheduleState;
  state.snapshot = response;
  if (!state.dirty) {
    document.getElementById('desktopAgentSleepScheduleEnabled').checked = response.schedule.enabled;
    document.getElementById('desktopAgentSleepTime').value = response.schedule.sleepTime;
    document.getElementById('desktopAgentWakeTime').value = response.schedule.wakeTime;
  }
  document.getElementById('desktopAgentSleepScheduleFields').disabled = false;
  document.getElementById('desktopAgentSleepScheduleSave').disabled = state.saving;
  document.getElementById('desktopAgentSleepScheduleNext').textContent =
    `已保存：${response.schedule.enabled ? '已启用' : '未启用'} · 桥接时区：${response.timeZone} · 下次睡觉：${desktopAgentScheduledTime(response.nextSleepAt, response.timeZone)} · 下次起床：${desktopAgentScheduledTime(response.nextWakeAt, response.timeZone)}`;
  if (desktopAgentInfo?.lifecycle === 'sleeping') {
    const description = desktopAgentSleepingDescription(desktopAgentInfo);
    document.getElementById('desktopAgentStatus').textContent = description.label + (desktopAgentInfo.sessionId ? ` · ${desktopAgentInfo.sessionId}` : '');
    document.getElementById('metricDesktopAgentHint').textContent = description.hint;
  }
}

async function refreshDesktopAgentSleepSchedule() {
  const state = desktopAgentSleepScheduleState;
  if (state.saving) return;
  if (state.request) return state.request;
  const revision = state.revision;
  const request = (async () => {
    try {
      const response = await api('/api/console/desktop-agent/sleep-schedule');
      if (revision !== state.revision || state.saving) return;
      applyDesktopAgentSleepSchedule(response);
    } catch (error) {
      if (revision !== state.revision || state.saving) return;
      const status = document.getElementById('desktopAgentSleepScheduleStatus');
      status.textContent = '定时设置读取失败：' + (error?.message || '请求失败');
      status.className = 'meta err';
    }
  })();
  state.request = request;
  try { await request; } finally { if (state.request === request) state.request = null; }
}

async function refreshDesktopAgentStatus(force = false) {
  if (!force && Date.now() - desktopAgentStatusAt < 5000) return;
  if (desktopAgentStatusRequest) return desktopAgentStatusRequest;
  const request = (async () => {
    const status = document.getElementById('desktopAgentStatus');
    const summary = document.getElementById('metricDesktopAgent');
    const summaryHint = document.getElementById('metricDesktopAgentHint');
    const scheduleRevision = desktopAgentSleepScheduleState.saving ? null : desktopAgentSleepScheduleState.revision;
    try {
      const info = await api('/api/console/desktop-agent');
      desktopAgentInfo = info;
      if (scheduleRevision === desktopAgentSleepScheduleState.revision && !desktopAgentSleepScheduleState.saving) {
        if (info.sleepSchedule) applyDesktopAgentSleepSchedule(info.sleepSchedule);
        else await refreshDesktopAgentSleepSchedule();
      }
      let label = '正在读取会话状态';
      let tone = 'meta ok';
      let summaryLabel = '已就绪';
      let hint = '持久会话可启动自主探索或接收任务';
      if (info.lifecycle === 'sleeping') {
        const description = desktopAgentSleepingDescription(info);
        label = description.label;
        tone = info.running ? 'meta err' : 'meta'; summaryLabel = '睡眠中'; hint = description.hint;
      }
      else if (!info.dshReady) { label = 'DSH 当前未连接'; tone = 'meta err'; summaryLabel = 'DSH 未连接'; hint = '检查 DSH 是否正在运行'; }
      else if (!info.presetAvailable) { label = '数字角色 preset 未加载；请安装 preset bundle 并重启 DSH'; tone = 'meta err'; summaryLabel = '缺少 preset'; hint = '请先完成 DSH preset 配置'; }
      else if (info.error) { label = '读取会话状态失败：' + info.error; tone = 'meta err'; summaryLabel = '状态异常'; hint = '点击“刷新状态”重试'; }
      else if (info.lifecycle === 'stopped') {
        label = info.running ? '已停止；正在等待 DSH 取消当前回合' : '已停止；不会自动唤醒';
        tone = info.running ? 'meta err' : 'meta'; summaryLabel = '已停止'; hint = '从此页面启动自主探索或发送任务可恢复';
      }
      else if (!info.sessionId) { label = '尚未创建'; tone = 'meta'; summaryLabel = '尚未创建'; hint = '启动自主探索或发送任务时自动创建'; }
      else if (!info.found) { label = 'DSH 中已找不到当前会话；启动时会重新创建'; tone = 'meta err'; summaryLabel = '待重新创建'; hint = '启动时自动恢复'; }
      else if (!info.agentAvailable) { label = '会话存在，但 agent 当前不可用'; tone = 'meta err'; summaryLabel = '暂不可用'; hint = '请检查 DSH 会话状态'; }
      else if (Array.isArray(info.pendingInput) && info.pendingInput.length) {
        const kind = info.pendingInput.includes('approval') ? 'approval' : info.pendingInput.includes('question') ? 'question' : 'other';
        label = kind === 'approval' ? '等待操作审批' : kind === 'question' ? '等待回答问题' : '等待用户输入';
        tone = 'meta'; summaryLabel = label; hint = '请在 DSH 中处理待确认事项';
      }
      else if (info.dshRetry) {
        const retry = info.dshRetry;
        const count = `第 ${retry.retry} 次${retry.mode === 'always' ? '，持续重试' : Number.isSafeInteger(retry.maxRetries) ? ` / 最多 ${retry.maxRetries} 次` : ''}`;
        const when = retry.waiting && Number.isFinite(retry.retryAt) ? `，计划 ${new Date(retry.retryAt).toLocaleTimeString()} 重试` : '';
        label = `模型请求${retry.waiting ? '等待重试' : '重试中'} · ${count}${when}`;
        tone = 'meta'; summaryLabel = retry.waiting ? '模型等待重试' : '模型重试中';
        hint = [retry.code, retry.reason].filter(Boolean).join('：');
      }
      else if (info.lifecycle === 'resting') {
        const until = info.restUntil ? `，至 ${new Date(info.restUntil).toLocaleString()}` : '，无限期';
        const queued = info.pendingManualTasks > 0 ? `，${info.pendingManualTasks} 个手动任务排队` : '';
        label = '休息中' + until + queued; tone = 'meta'; summaryLabel = '休息中'; hint = info.pendingManualTasks > 0 ? 'WebUI 手动任务已排队；DSH 对话输入和有效 QQ 提醒也可提前唤醒' : '可直接在 DSH 对话中发消息，或由 WebUI 任务、有效 QQ 提醒提前结束休息';
      }
      else if (info.lifecycle === 'recovering') {
        const retryAt = info.recoveryAt ? new Date(info.recoveryAt).toLocaleString() : '即将';
        if (info.pendingWakeReason === 'missing-rest') {
          label = `等待收尾提醒 · 第 ${info.recoveryAttempt || 1} 次补发，${retryAt} 发送`; tone = 'meta'; summaryLabel = '等待收尾'; hint = '角色尚未调用 agent_rest；桥接会再次提醒，由角色选择休息时间';
        } else {
          label = `异常恢复等待 · 第 ${info.recoveryAttempt || 1} 次，${retryAt} 重试`; tone = 'meta err'; summaryLabel = '等待恢复'; hint = '回合中断或提交失败，桥接按指数间隔尝试恢复';
        }
      }
      else if (info.running) { label = '正在运行'; tone = 'meta ok'; summaryLabel = '运行中'; hint = '数字角色正在自主探索或处理任务'; }
      else if (info.blank) { label = '会话已创建，尚未启动'; tone = 'meta'; summaryLabel = '等待启动'; hint = '点击“启动自主探索”'; }
      else { label = '会话空闲，可继续探索'; tone = 'meta'; summaryLabel = '空闲'; hint = '点击“启动自主探索”或发送具体任务'; }
      status.textContent = label + (info.sessionId ? ` · ${info.sessionId}` : '');
      status.className = tone;
      const mediaWarning = document.getElementById('desktopAgentMediaWarning');
      mediaWarning.hidden = info.ffmpegAvailable !== false;
      mediaWarning.textContent = info.ffmpegAvailable === false
        ? '未检测到 FFmpeg：超过 1 MiB 的图片可能无法提供给模型；动图无法生成多帧预览，且超过上限时可能无法读取。请安装 FFmpeg 并设置 FFMPEG_PATH 或加入 PATH，然后重启桥接。'
        : '';
      summary.textContent = summaryLabel;
      summaryHint.textContent = hint;
      const startButton = document.getElementById('desktopAgentStart');
      const rebuildButton = document.getElementById('desktopAgentRebuild');
      const submitButton = document.getElementById('desktopAgentSubmit');
      const stopButton = document.getElementById('desktopAgentStop');
      const blocked = info.lifecycle === 'sleeping' || !!info.error || !info.dshReady || !info.presetAvailable
        || (!!info.sessionId && !!info.found && !info.agentAvailable);
      desktopAgentControlsAvailable = !blocked;
      startButton.textContent = info.running ? '正在运行…' : info.lifecycle === 'stopped' ? '重新启动自主探索' : (info.sessionId && !info.blank ? '继续自主探索' : '启动自主探索');
      startButton.disabled = blocked || !!info.running;
      stopButton.disabled = info.lifecycle === 'sleeping' || (info.lifecycle === 'stopped' && !info.running) || (info.lifecycle === 'idle' && !info.sessionId);
      rebuildButton.hidden = !info.sessionId || !info.found;
      rebuildButton.disabled = info.lifecycle === 'sleeping' || !info.dshReady || !info.presetAvailable || !!info.running;
      submitButton.disabled = blocked || !document.getElementById('desktopAgentMessage').value.trim();
    } catch (error) {
      status.textContent = '状态读取失败：' + (error?.message || '请求失败');
      status.className = 'meta err';
      desktopAgentInfo = null;
      summary.textContent = '状态未知';
      summaryHint.textContent = '点击“刷新状态”重试';
      desktopAgentControlsAvailable = false;
      document.getElementById('desktopAgentStart').disabled = true;
      document.getElementById('desktopAgentSubmit').disabled = true;
      document.getElementById('desktopAgentStop').disabled = true;
    } finally {
      desktopAgentStatusAt = Date.now();
    }
  })();
  desktopAgentStatusRequest = request;
  try { await request; } finally { if (desktopAgentStatusRequest === request) desktopAgentStatusRequest = null; }
}

// DSH 持久会话事件预览使用稳定的 throughSeq 分页，刷新时重新从最新游标读取。
const desktopAgentHistoryState = {
  sessionId: '',
  throughSeq: null,
  beforeSeq: null,
  hasMore: false,
  loadedCount: 0,
  loading: false
};

function setDesktopAgentHistoryStatus(text, isError = false) {
  const status = document.getElementById('desktopAgentHistoryStatus');
  status.textContent = text;
  status.className = isError ? 'meta err' : 'meta';
}

const historyEventLabels = {
  'user/message': '会话输入', 'assistant/message': '角色发言', 'tool/call': '调用工具',
  'tool/result': '工具结果', 'turn/start': '回合开始', 'turn/end': '回合结束',
  'request/header': '模型请求', 'step/start': '步骤开始', 'step/end': '步骤结束'
};

function historyMessageText(message) {
  if (typeof message?.text === 'string') return message.text;
  if (typeof message?.content === 'string') return message.content;
  if (!Array.isArray(message?.content)) return '';
  return message.content.map(block => {
    if (typeof block === 'string') return block;
    if (block?.type === 'text') return block.text;
    if (block?.type === 'image') return block.alt || block.name || '［图片］';
    return '';
  }).filter(Boolean).join('\n');
}

function renderDesktopAgentHistory(records, prepend = false) {
  const box = document.getElementById('desktopAgentHistory');
  if (!prepend) box.replaceChildren();
  if (!records.length && !prepend && !box.childElementCount) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const title = document.createElement('strong');
    title.textContent = '当前会话还没有持久事件';
    const detail = document.createElement('p');
    detail.textContent = '会话开始后，消息和回合事件会显示在这里。';
    empty.append(title, detail);
    box.appendChild(empty);
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const record of records) {
    const event = record?.event && typeof record.event === 'object' ? record.event : {};
    const card = document.createElement('article');
    card.className = 'context-record';
    const data = event.data || {};
    const head = document.createElement('div');
    head.className = 'context-record-head';
    const title = document.createElement('strong');
    title.textContent = historyEventLabels[event.type] || String(event.type || '未知事件');
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = [Number.isSafeInteger(record.seq) && '#' + record.seq,
      data.turn != null && '回合 ' + data.turn, data.step != null && '步骤 ' + data.step].filter(Boolean).join(' · ');
    head.append(title, meta);
    card.append(head);
    const text = event.type === 'tool/call' ? data.name || data.tool : historyMessageText(data.message);
    if (typeof text === 'string' && text) {
      const content = document.createElement('p');
      content.className = 'history-message';
      content.textContent = text.length > 900 ? text.slice(0, 900) + '…' : text;
      card.append(content);
    }
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = '事件详情';
    details.append(summary);
    details.addEventListener('toggle', () => {
      if (!details.open || details.childElementCount > 1) return;
      const body = document.createElement('pre');
      body.className = 'context-record-body';
      body.textContent = JSON.stringify(event, null, 2);
      details.append(body);
      if (record.hiddenInternalItems > 0 || record.internalDetailsOmitted) {
        const note = document.createElement('span');
        note.className = 'context-record-note';
        note.textContent = record.internalDetailsOmitted ? '模型内部事件的详情已隐藏。'
          : '已隐藏 ' + record.hiddenInternalItems + ' 项推理内容或流式数据。';
        details.append(note);
      }
    });
    card.append(details);
    fragment.appendChild(card);
  }
  if (prepend) box.insertBefore(fragment, box.firstChild);
  else box.appendChild(fragment);
}

async function loadDesktopAgentHistory(loadOlder = false) {
  const refreshButton = document.getElementById('desktopAgentHistoryRefresh');
  const olderButton = document.getElementById('desktopAgentHistoryOlder');
  if (desktopAgentHistoryState.loading) return;
  if (loadOlder && (!desktopAgentHistoryState.sessionId || desktopAgentHistoryState.throughSeq === null
    || desktopAgentHistoryState.beforeSeq === null || !desktopAgentHistoryState.hasMore)) return;

  desktopAgentHistoryState.loading = true;
  refreshButton.disabled = true;
  olderButton.disabled = true;
  setDesktopAgentHistoryStatus(loadOlder ? '正在读取更早记录…' : '正在读取当前会话…');
  try {
    const historyBox = document.getElementById('desktopAgentHistory');
    const previousScrollTop = historyBox.scrollTop;
    const previousScrollHeight = historyBox.scrollHeight;
    const query = new URLSearchParams({ limit: '8' });
    if (loadOlder) {
      query.set('sessionId', desktopAgentHistoryState.sessionId);
      query.set('throughSeq', String(desktopAgentHistoryState.throughSeq));
      query.set('beforeSeq', String(desktopAgentHistoryState.beforeSeq));
    }
    const result = await api('/api/console/desktop-agent/history?' + query.toString());
    if (!result.ok) {
      setDesktopAgentHistoryStatus(result.error || '读取会话记录失败', true);
      return;
    }
    const records = Array.isArray(result.records) ? result.records : [];
    if (loadOlder && (result.sessionId !== desktopAgentHistoryState.sessionId
      || result.throughSeq !== desktopAgentHistoryState.throughSeq)) {
      setDesktopAgentHistoryStatus('当前会话或历史游标已变化，请刷新记录', true);
      return;
    }
    if (!loadOlder) {
      desktopAgentHistoryState.sessionId = String(result.sessionId ?? '');
      desktopAgentHistoryState.throughSeq = Number.isSafeInteger(result.throughSeq) ? result.throughSeq : null;
      desktopAgentHistoryState.loadedCount = 0;
      renderDesktopAgentHistory(records, false);
    } else {
      renderDesktopAgentHistory(records, true);
    }
    desktopAgentHistoryState.loadedCount += records.length;
    desktopAgentHistoryState.beforeSeq = Number.isSafeInteger(result.nextBeforeSeq) ? result.nextBeforeSeq : null;
    desktopAgentHistoryState.hasMore = result.hasMore === true && desktopAgentHistoryState.beforeSeq !== null;
    historyBox.scrollTop = loadOlder
      ? previousScrollTop + (historyBox.scrollHeight - previousScrollHeight)
      : historyBox.scrollHeight;
    olderButton.hidden = !desktopAgentHistoryState.hasMore;
    const cursor = desktopAgentHistoryState.throughSeq === null ? '未知' : `seq ${desktopAgentHistoryState.throughSeq}`;
    setDesktopAgentHistoryStatus(`已加载 ${desktopAgentHistoryState.loadedCount} 条事件 · 最新游标 ${cursor}${desktopAgentHistoryState.hasMore ? ' · 还有更早记录' : ''}`);
  } catch (error) {
    setDesktopAgentHistoryStatus('读取失败：' + (error?.message || '请求失败'), true);
  } finally {
    desktopAgentHistoryState.loading = false;
    refreshButton.disabled = false;
    olderButton.disabled = !desktopAgentHistoryState.hasMore;
  }
}

document.getElementById('roleSet').addEventListener('click', async () => {
  const r = await api('/api/role', 'POST', { role: document.getElementById('roleInput').value.trim() });
  if (r.ok) {
    setRoleMsg(r.role
      ? `已选择「${r.role}」。当前人格卡会放入 DSH persona 固定前缀，下次模型请求时更新。`
      : '已清除人格卡选择；下次模型请求时 persona 前缀恢复为通用数字角色定位。', true);
    refreshRoles();
  } else alert(r.error || '设置失败');
});
document.getElementById('roleClear').addEventListener('click', async () => {
  const r = await api('/api/role', 'POST', { role: null });
  setRoleMsg(r.ok ? '已清除人格卡选择；下次模型请求时 persona 前缀恢复为通用数字角色定位。' : (r.error || '清除失败'), r.ok);
  refreshRoles();
  refresh();
});
document.getElementById('roleCreate').addEventListener('click', async () => {
  const name = document.getElementById('newRoleName').value.trim();
  const content = document.getElementById('newRoleContent').value;
  if (!name) { setRoleMsg('请先填人格名', false); return; }
  const editing = roleEditorState.mode === 'edit';
  const exists = roleCache.some((role) => role.name === name);
  // 编辑模式下改了名字 → 先重命名文件，再保存内容
  if (editing && roleEditorState.name !== name) {
    const renamed = await api('/api/roles/rename', 'POST', { from: roleEditorState.name, to: name });
    if (!renamed.ok) { setRoleMsg('❌ ' + (renamed.error || '重命名失败'), false); return; }
  }
  const endpoint = editing || exists ? '/api/roles/update' : '/api/roles/create';
  const r = await api(endpoint, 'POST', { name, content });
  const stats = `${Number(r.chars ?? roleCharCount(content)).toLocaleString()} 字符，约 ${Number(r.estimatedTokens ?? estimateRoleTokens(content)).toLocaleString()} tokens`;
  const softNote = (r.warnings || []).length ? ` ${r.warnings.join('；')}` : '';
  setRoleMsg(r.ok ? `✅ 已完整保存「${name}」（${stats}）。如果是当前人格卡，下一次模型请求会载入更新后的内容。${softNote}` : ('❌ ' + (r.error || '失败')), r.ok);
  if (r.ok) {
    roleEditorState = { mode: 'edit', name };
    updateRoleEditorWarnings();
    await refreshRoles();
  }
});
document.getElementById('roleDuplicate').addEventListener('click', async () => {
  const source = document.getElementById('newRoleName').value.trim();
  const content = document.getElementById('newRoleContent').value;
  const target = (prompt('把当前内容另存为新的人格，名称：', source ? source + '-副本' : '') || '').trim();
  if (!target) return;
  const r = await api('/api/roles/create', 'POST', { name: target, content });
  if (!r.ok) { setRoleMsg('❌ ' + (r.error || '另存失败'), false); return; }
  document.getElementById('newRoleName').value = target;
  roleEditorState = { mode: 'edit', name: target };
  renderRoleEditor();
  const stats = `${Number(r.chars ?? roleCharCount(content)).toLocaleString()} 字符，约 ${Number(r.estimatedTokens ?? estimateRoleTokens(content)).toLocaleString()} tokens`;
  const softNote = (r.warnings || []).length ? ` ${r.warnings.join('；')}` : '';
  setRoleMsg(`✅ 已完整另存为「${target}」（${stats}）。${softNote}`, true);
  updateRoleEditorWarnings();
  refreshRoles();
});
document.getElementById('roleDelete').addEventListener('click', async () => {
  const name = document.getElementById('newRoleName').value.trim();
  if (!name) { setRoleMsg('请先选择或填写要删除的人格名', false); return; }
  if (!confirm(`确定删除人格「${name}」？该操作不可撤销（roles/${name}.md）。`)) return;
  const r = await api('/api/roles/delete', 'POST', { name });
  if (!r.ok) { setRoleMsg('❌ ' + (r.error || '删除失败'), false); return; }
  resetRoleForm();
  setRoleMsg(r.clearedCurrent ? `已删除「${name}」，并清除了当前启用的人格` : `已删除「${name}」`, true);
  refreshRoles();
  refresh();
});
document.getElementById('roleFormReset').addEventListener('click', () => resetRoleForm());
document.getElementById('newRoleContent').addEventListener('input', updateRoleEditorWarnings);

// ── 全局数字角色提示词 ──────────────────────────────────────────────────────
document.getElementById('desktopPromptEdit').addEventListener('click', () => {
  setSimEditing(true);
  setSimMsg('编辑中：可修改所有模块的正文和开关，也可逐个添加自定义模块。');
});
document.getElementById('desktopPromptAddModule').addEventListener('click', addCustomPromptModule);
document.getElementById('desktopPromptCancel').addEventListener('click', () => {
  renderPromptModules(desktopPromptOriginalModules);
  setSimEditing(false);
  setSimMsg('已放弃修改');
});
document.getElementById('desktopPromptSave').addEventListener('click', async () => {
  const modules = collectPromptModules();
  const invalidCustom = modules.find((module) => module.custom
    && (!String(module.title || '').trim() || String(module.title).trim().length > 80
      || (module.enabled && !String(module.content || '').trim())));
  if (invalidCustom) {
    setSimMsg(!String(invalidCustom.title || '').trim()
      ? '请填写自定义模块名称。'
      : String(invalidCustom.title).trim().length > 80
        ? '自定义模块名称不能超过 80 个字符。'
        : `请填写「${invalidCustom.title}」的正文，或先关闭该模块。`, false);
    return;
  }
  const activeContent = updatePromptPreview();
  const changesActivePrompt = activeContent !== desktopPromptOriginalContent;
  const confirmText = changesActivePrompt
    ? '保存会更新数字角色的固定前缀。重启 DSH 并重建全局会话后加载新版。确定继续？'
    : '保存模块设置。当前启用的固定前缀不变，因此无需重启 DSH。确定继续？';
  if (!confirm(confirmText)) return;
  setSimMsg('保存中…');
  const r = await api('/api/preset/desktop-agent-prompt/modules', 'POST', { preset: desktopPromptPreset, modules });
  if (!r.ok) { setSimMsg('❌ ' + (r.error || '保存失败'), false); return; }
  if (r.unchanged) {
    setSimEditing(false);
    setSimMsg('模块没有变化，未写入文件', true);
    return;
  }
  desktopPromptOriginalModules = (r.modules || modules).map((module) => ({ ...module }));
  desktopPromptOriginalContent = r.content || activeContent;
  renderPromptModules(desktopPromptOriginalModules);
  setSimEditing(false);
  setSimMsg(r.requiresRestart
    ? `✅ 已保存${r.synced ? '并更新 DSH 配置包' : ''}；重启 DSH 并重建全局会话后加载新版`
    : '✅ 已保存未启用模块的正文；当前固定前缀未变化', true);
  document.getElementById('desktopPromptWarnings').textContent = (r.warnings || []).length ? '⚠️ ' + r.warnings.join('；') : '';
  document.getElementById('desktopPromptStatus').textContent = `数字角色 · ${r.chars} 字符 · 已保存`;
});
document.getElementById('desktopPromptRestore').addEventListener('click', async () => {
  if (!confirm('还原数字角色上次保存前的模块和固定前缀？当前改动会丢失（现有配置会先自动备份）。')) return;
  const r = await api('/api/preset/desktop-agent-prompt/restore', 'POST', { preset: desktopPromptPreset });
  if (!r.ok) { setSimMsg('❌ ' + (r.error || '还原失败'), false); return; }
  setSimMsg('✅ 已还原模块和提示词备份；重启 DSH 并重建全局会话后加载新版', true);
  refreshSimPrompt();
});
document.getElementById('desktopAgentHistoryRefresh').addEventListener('click', () => loadDesktopAgentHistory(false));
document.getElementById('desktopAgentHistoryOlder').addEventListener('click', () => loadDesktopAgentHistory(true));

// ── DSH 思考强度 ────────────────────────────────────────────────────────────
async function saveDshModel(provider, model, reasoningEffort, msg) {
  const cleanProvider = String(provider ?? '').trim();
  const cleanModel = String(model ?? '').trim();
  if (!cleanProvider || !cleanModel) {
    msg.textContent = '❌ Provider ID 和 Model ID 都不能为空';
    msg.className = 'meta err';
    return;
  }
  msg.textContent = '保存中…';
  msg.className = 'meta';
  const r = await api('/api/dsh/model', 'POST', {
    provider: cleanProvider,
    model: cleanModel,
    reasoningEffort: String(reasoningEffort ?? '').trim() || document.getElementById('dshEffortSelect').value
  });
  if (!r.ok) {
    msg.textContent = '❌ ' + (r.error || '保存失败');
    msg.className = 'meta err';
    return;
  }
  await refreshDshModel();
  msg.textContent = `✅ 已设为 ${r.provider}/${r.model}（${r.reasoningEffort}），下一条消息生效`;
  msg.className = 'meta ok';
}

document.getElementById('dshModelSelect').addEventListener('change', () => {
  const index = Number(document.getElementById('dshModelSelect').value);
  const item = Number.isInteger(index) ? dshModelOptions[index] : null;
  if (!item) return;
  const current = document.getElementById('dshEffortSelect').value;
  const efforts = item.reasoningEfforts?.length ? item.reasoningEfforts : dshEffortFallbackOptions;
  populateDshEfforts(efforts, item.reasoningLabels, current, item.defaultEffort);
  document.getElementById('dshEffortNote').textContent = item.effortSource === 'dsh' && item.reasoningEfforts?.length
    ? `档位取自 ${item.providerName || item.provider} / ${item.modelName || item.model} 在 DSH 公布的能力；不支持当前档位时已选该模型默认值或首个可用值。`
    : 'DSH 未公布该模型的思考档位，暂用内置回退清单；也可在手动设置中填写 DSH 档位 ID。';
  document.getElementById('dshModelMsg').textContent = '模型尚未保存；保存后下一条消息生效。';
  document.getElementById('dshModelMsg').className = 'meta';
});

document.getElementById('dshModelRefresh').addEventListener('click', async () => {
  const button = document.getElementById('dshModelRefresh');
  button.disabled = true;
  button.textContent = '读取中…';
  await refreshDshModel();
  button.disabled = false;
  button.textContent = '刷新目录';
});

document.getElementById('dshModelSave').addEventListener('click', async () => {
  const modelSelect = document.getElementById('dshModelSelect');
  const selectedValue = modelSelect.value;
  const index = selectedValue === '' ? -1 : Number(selectedValue);
  const item = !modelSelect.disabled && Number.isInteger(index) ? dshModelOptions[index] : null;
  if (!item) {
    const msg = document.getElementById('dshModelMsg');
    msg.textContent = '请先从目录选择模型，或使用手动填写';
    msg.className = 'meta err';
    return;
  }
  await saveDshModel(item.provider, item.model, document.getElementById('dshEffortSelect').value, document.getElementById('dshModelMsg'));
});

document.getElementById('dshModelManualSave').addEventListener('click', async () => {
  const manualEffort = document.getElementById('dshEffortInput').value.trim();
  await saveDshModel(
    document.getElementById('dshProviderInput').value,
    document.getElementById('dshModelInput').value,
    manualEffort || document.getElementById('dshEffortSelect').value,
    document.getElementById('dshModelMsg')
  );
});

document.getElementById('dshEffortSave').addEventListener('click', async () => {
  const effort = document.getElementById('dshEffortSelect').value;
  const msg = document.getElementById('dshEffortMsg');
  msg.textContent = '保存中…';
  msg.className = 'meta';
  const r = await api('/api/dsh/effort', 'POST', { reasoningEffort: effort });
  if (r.ok) {
    await refreshDshModel();
    msg.textContent = `✅ 已设为 ${r.reasoningEffort}，下一条消息生效`;
    msg.className = 'meta ok';
  } else {
    msg.textContent = '❌ ' + (r.error || '保存失败');
    msg.className = 'meta err';
  }
});
// ── 编程交接子服务（opencode）模型 ─────────────────────────────────────────────
let devModelsLoaded = false;
// 模型 id → 可选思考档 [{ id, effort }]；只含档位名，不含任何 provider 凭据。
let devVariantCatalog = new Map();

function setDevModelMsg(text, tone) {
  const msg = document.getElementById('devModelMsg');
  msg.textContent = text;
  msg.className = tone ? `meta ${tone}` : 'meta';
}

async function loadDevStatus() {
  const target = document.getElementById('devStatusText');
  try {
    const r = await api('/api/dev/status');
    if (!r?.ok) {
      target.textContent = r?.error || '读取失败';
      return;
    }
    const counts = r.counts || {};
    const worker = r.worker;
    const workerText = !r.enabled ? '已禁用（devAgent.enabled=false）'
      : worker ? (worker.alive ? `子服务在线（pid ${worker.pid}）` : '子服务未运行（双击 dev-worker.bat 或等桥接拉起）')
        : '子服务未运行';
    const spec = r.model ? `${r.model}${r.variant ? '#' + r.variant : ''}` : '（opencode 默认）';
    target.textContent = `${workerText} ｜ 队列 待处理 ${counts.pending || 0} / 执行中 ${counts.running || 0} / 完成 ${counts.done || 0} / 失败 ${counts.failed || 0} ｜ 当前模型 ${spec}`;
  } catch (error) {
    target.textContent = `读取失败：${error?.message || '网络异常'}`;
  }
}

// 思考档下拉只列当前模型自己的档：opencode 的档位是模型自带的，
// 给 A 模型选的 high 拿去跑 B 模型会直接报 Variant unavailable。
function renderDevVariants(modelId, selected) {
  const select = document.getElementById('devModelVariant');
  const note = document.getElementById('devVariantNote');
  const variants = devVariantCatalog.get(modelId) || [];
  select.replaceChildren();
  const fallback = document.createElement('option');
  fallback.value = '';
  fallback.textContent = variants.length ? '（模型默认档）' : '（该模型不提供档位）';
  select.appendChild(fallback);
  for (const variant of variants) {
    const option = document.createElement('option');
    option.value = variant.id;
    option.textContent = variant.effort && variant.effort !== variant.id ? `${variant.id}（${variant.effort}）` : variant.id;
    select.appendChild(option);
  }
  select.disabled = variants.length === 0;
  const inCatalog = variants.some((variant) => variant.id === selected);
  if (selected && !inCatalog && modelId) {
    const extra = document.createElement('option');
    extra.value = selected;
    extra.textContent = `${selected}（当前配置，该模型未声明）`;
    select.appendChild(extra);
    select.disabled = false;
  }
  select.value = modelId ? (selected || '') : '';
  if (!modelId) note.textContent = '模型留空时思考档也用 opencode 默认。';
  else if (!variants.length) note.textContent = '该模型没有可选思考档，交给它自己的默认设置。';
  else note.textContent = `该模型 ${variants.length} 档：${variants.map((variant) => variant.id).join(' / ')}`;
}

function fillDevModelSelect(models, selected, selectedVariant) {
  const select = document.getElementById('devModelSelect');
  select.replaceChildren();
  const fallback = document.createElement('option');
  fallback.value = '';
  fallback.textContent = '（opencode 默认模型）';
  select.appendChild(fallback);
  const groups = new Map();
  devVariantCatalog = new Map();
  for (const item of models) {
    const label = item.provider || '其他';
    let group = groups.get(label);
    if (!group) {
      group = document.createElement('optgroup');
      group.label = label;
      groups.set(label, group);
      select.appendChild(group);
    }
    // 只留档位名：即使上游哪天多塞字段，也不会被带进页面。
    const variants = Array.isArray(item.variants)
      ? item.variants
        .filter((variant) => variant && typeof variant.id === 'string')
        .map((variant) => ({ id: variant.id, effort: String(variant.effort || '') }))
      : [];
    devVariantCatalog.set(item.id, variants);
    const option = document.createElement('option');
    option.value = item.id;
    option.textContent = variants.length ? `${item.model || item.id}（${variants.length} 档）` : (item.model || item.id);
    group.appendChild(option);
  }
  if (selected && !models.some((item) => item.id === selected)) {
    const extra = document.createElement('option');
    extra.value = selected;
    extra.textContent = `${selected}（当前配置，目录未列出）`;
    select.appendChild(extra);
  }
  select.value = selected || '';
  renderDevVariants(selected || '', selectedVariant || '');
}

async function loadDevModels(force, { refreshRemote = force, clearMsg = true } = {}) {
  if (devModelsLoaded && !force) return;
  const note = document.getElementById('devModelNote');
  note.textContent = '正在读取 opencode 模型目录与思考档…';
  try {
    const r = await api(refreshRemote ? '/api/dev/models?refresh=1' : '/api/dev/models');
    const models = Array.isArray(r?.models) ? r.models : [];
    fillDevModelSelect(models, String(r?.selected || ''), String(r?.selectedVariant || ''));
    if (models.length) {
      devModelsLoaded = true;
      const withVariants = models.filter((item) => (item.variants || []).length).length;
      const variantText = r?.variantsAvailable === false
        ? `思考档目录读不到（${r.variantError || 'opencode 未返回'}），只能选模型。`
        : `其中 ${withVariants} 个模型提供思考档（来自 opencode，可按模型选 low/high/max 等）。`;
      note.textContent = `已从 opencode 读取 ${models.length} 个模型（${r.cli || 'opencode'}）。${variantText} 保存后下一条任务生效；单条任务也可以在 submit_plan 里用 model / variant 覆盖。`;
      if (clearMsg) setDevModelMsg('', '');
    } else {
      devModelsLoaded = false;
      note.textContent = `无法读取 opencode 模型目录：${r?.error || '未返回任何模型'}。仍可手动填写 provider/model。`;
    }
  } catch (error) {
    devModelsLoaded = false;
    note.textContent = `无法读取 opencode 模型目录：${error?.message || '网络异常'}。仍可手动填写 provider/model。`;
  }
}

async function saveDevModel(model, variant) {
  const saveBtn = document.getElementById('devModelSave');
  const manualBtn = document.getElementById('devModelManualSave');
  saveBtn.disabled = true;
  manualBtn.disabled = true;
  setDevModelMsg('保存中…', '');
  try {
    const r = await api('/api/dev/settings', 'POST', { model, variant });
    if (r?.ok) {
      const spec = `${r.model || '（opencode 默认）'}${r.variant ? '#' + r.variant : ''}`;
      document.getElementById('devModelInput').value = '';
      // 复用后端 60s 目录缓存更新选中项，并保留保存成功提示，不再多余触发两次 opencode 子进程。
      await Promise.all([
        loadDevModels(true, { refreshRemote: false, clearMsg: false }),
        loadDevStatus(),
      ]);
      setDevModelMsg(`✅ 已保存为 ${spec}；下一条任务生效`, 'ok');
    } else {
      setDevModelMsg('❌ ' + (r?.error || '保存失败'), 'err');
    }
  } catch (error) {
    setDevModelMsg('❌ ' + (error?.message || '保存失败'), 'err');
  } finally {
    saveBtn.disabled = false;
    manualBtn.disabled = false;
  }
}

document.getElementById('devModelSelect').addEventListener('change', () => {
  // 换模型就重置思考档：旧模型的档对新模型不一定有效。
  renderDevVariants(document.getElementById('devModelSelect').value, '');
});

document.getElementById('devModelRefresh').addEventListener('click', async () => {
  const button = document.getElementById('devModelRefresh');
  button.disabled = true;
  button.textContent = '读取中…';
  try {
    await loadDevModels(true, { refreshRemote: true, clearMsg: true });
  } finally {
    button.disabled = false;
    button.textContent = '刷新目录';
  }
});

document.getElementById('devModelSave').addEventListener('click', async () => {
  await saveDevModel(
    document.getElementById('devModelSelect').value,
    document.getElementById('devModelVariant').value
  );
});

document.getElementById('devModelManualSave').addEventListener('click', async () => {
  const value = document.getElementById('devModelInput').value.trim();
  if (!value) {
    setDevModelMsg('请先填写 provider/model，或选择「opencode 默认模型」后点保存', 'err');
    return;
  }
  // 手填不沿用旧下拉框里的思考档（不同模型档位不互通）：要指定档请直接写 `provider/model#high`。
  await saveDevModel(value, '');
});

document.getElementById('ownerQQSave').addEventListener('click', async function () {
  const msg = document.getElementById('ownerQQMsg');
  this.disabled = true;
  msg.textContent = '保存中…';
  msg.className = 'meta';
  try {
    const r = await api('/api/whitelist', 'POST', { ownerQQ: document.getElementById('ownerQQ').value.trim() });
    if (!r.ok) throw new Error(r.error || '保存失败');
    document.getElementById('ownerQQ').value = r.ownerQQ != null ? String(r.ownerQQ) : '';
    msg.textContent = r.ownerQQ == null ? '已清除并生效' : '已保存并生效';
    msg.className = 'meta ok';
    refresh();
  } catch (error) {
    msg.textContent = '保存失败：' + error.message;
    msg.className = 'meta err';
  } finally { this.disabled = false; }
});
document.getElementById('wlSave').addEventListener('click', async function () {
  const parse = (s) => s.split(/[,，\s]+/).map(x => x.trim()).filter(Boolean);
  const msg = document.getElementById('wlMsg');
  this.disabled = true;
  msg.textContent = '保存中…';
  msg.className = 'meta';
  try {
    const r = await api('/api/whitelist', 'POST', {
      allow: { private: parse(document.getElementById('wlPrivate').value), groups: parse(document.getElementById('wlGroups').value) },
      deny: { private: parse(document.getElementById('dnPrivate').value), groups: parse(document.getElementById('dnGroups').value) }
    });
    if (!r.ok) throw new Error(r.error || '保存失败');
    renderTestSendLists(r);
    msg.textContent = '已保存并生效';
    msg.className = 'meta ok';
  } catch (error) {
    msg.textContent = '保存失败：' + error.message;
    msg.className = 'meta err';
  } finally { this.disabled = false; }
});
document.getElementById('tsSend').addEventListener('click', async () => {
  const r = await api('/api/test-send', 'POST', {
    kind: document.getElementById('tsKind').value,
    id: document.getElementById('tsId').value.trim(),
    message: document.getElementById('tsMsg').value
  });
  document.getElementById('tsMsg2').textContent = r.ok ? ('✅ 已发送 message_id=' + r.message_id) : ('❌ ' + (r.error || '失败'));
  document.getElementById('tsMsg2').className = r.ok ? 'meta ok' : 'meta err';
});
document.getElementById('restartBtn').addEventListener('click', async () => {
  if (!confirm('确定重启桥接？')) return;
  const r = await api('/api/restart', 'POST', {});
  document.getElementById('restartMsg').textContent = r.message || '正在重启…';
});
document.getElementById('desktopAgentRefresh').addEventListener('click', async () => {
  const button = document.getElementById('desktopAgentRefresh');
  button.disabled = true;
  try { await refreshDesktopAgentStatus(true); } finally { button.disabled = false; }
});
document.getElementById('desktopAgentSleepScheduleForm').addEventListener('input', () => {
  const state = desktopAgentSleepScheduleState;
  state.editVersion++;
  state.dirty = !desktopAgentSleepScheduleMatches(state.snapshot?.schedule);
  const status = document.getElementById('desktopAgentSleepScheduleStatus');
  status.textContent = state.saving ? '正在保存；新编辑将保留' : state.dirty ? '有未保存的修改' : '';
  status.className = 'meta';
});
document.getElementById('desktopAgentSleepScheduleForm').addEventListener('submit', async event => {
  event.preventDefault();
  const state = desktopAgentSleepScheduleState;
  if (state.saving || !state.snapshot) return;
  const value = desktopAgentSleepScheduleFormValue();
  const status = document.getElementById('desktopAgentSleepScheduleStatus');
  const validTime = time => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time);
  const error = [value.sleepTime, value.wakeTime].some(time => time && !validTime(time))
    ? '请使用 HH:mm 格式填写时间'
    : value.enabled && (!value.sleepTime || !value.wakeTime) ? '启用前请填写睡觉时间和起床时间'
      : value.sleepTime && value.sleepTime === value.wakeTime ? '睡觉时间与起床时间不能相同' : '';
  if (error) { status.textContent = error; status.className = 'meta err'; return; }
  const editVersion = state.editVersion;
  state.saving = true;
  state.revision++;
  document.getElementById('desktopAgentSleepScheduleSave').disabled = true;
  status.textContent = '正在保存…';
  status.className = 'meta';
  try {
    const response = await api('/api/console/desktop-agent/sleep-schedule', 'POST', value);
    if (!response?.ok || !response.schedule) throw new Error(response?.error || '保存失败');
    state.dirty = state.editVersion !== editVersion && !desktopAgentSleepScheduleMatches(response.schedule);
    applyDesktopAgentSleepSchedule(response);
    status.textContent = state.dirty ? '已保存；仍有新修改未保存' : '已保存';
    status.className = 'meta ok';
  } catch (error) {
    status.textContent = '保存失败：' + (error?.message || '请求失败');
    status.className = 'meta err';
  } finally {
    state.saving = false;
    document.getElementById('desktopAgentSleepScheduleSave').disabled = false;
  }
});
document.getElementById('desktopAgentStart').addEventListener('click', async () => {
  const button = document.getElementById('desktopAgentStart');
  const status = document.getElementById('desktopAgentMessageStatus');
  const task = document.getElementById('desktopAgentMessage').value.trim();
  const message = task
    ? `请处理这项任务：\n${task}`
    : '【会话启动】';
  button.disabled = true;
  status.textContent = '正在启动自主探索…';
  status.className = 'meta';
  try {
    const result = await api('/api/console/desktop-agent', 'POST', { message });
    status.textContent = result.ok ? `✅ 自主探索已启动：${result.sessionId}` : ('❌ ' + (result.error || '启动失败'));
    status.className = result.ok ? 'meta ok' : 'meta err';
    desktopAgentStatusAt = 0;
    await refreshDesktopAgentStatus(true);
  } catch (error) {
    status.textContent = '❌ ' + (error?.message || '启动失败');
    status.className = 'meta err';
  } finally {
    desktopAgentStatusAt = 0;
    await refreshDesktopAgentStatus(true);
  }
});
document.getElementById('desktopAgentStop').addEventListener('click', async () => {
  if (!confirm('停止全局数字角色？当前运行和排队中的 DSH 任务会被取消；自动唤醒会保持关闭，直到你从此页面手动启动或提交任务。')) return;
  const button = document.getElementById('desktopAgentStop');
  const status = document.getElementById('desktopAgentMessageStatus');
  button.disabled = true;
  status.textContent = '正在停止并取消当前任务…';
  status.className = 'meta';
  try {
    const result = await api('/api/console/desktop-agent/stop', 'POST', {});
    status.textContent = result.cancelled
      ? '✅ 已停止并取消当前/排队任务；再次手动启动即可恢复。'
      : `✅ 已设置持久停止态${result.error ? `；DSH 取消未确认：${result.error}` : !result.dshReady ? '；DSH 当前不可用，恢复连接后会重申停止' : '；当前没有可取消的 DSH 任务'}`;
    status.className = result.error ? 'meta err' : 'meta ok';
  } catch (error) {
    status.textContent = '❌ ' + (error?.message || '停止失败');
    status.className = 'meta err';
  } finally {
    desktopAgentStatusAt = 0;
    await refreshDesktopAgentStatus(true);
  }
});
document.getElementById('desktopAgentRebuild').addEventListener('click', async () => {
  if (!confirm('将归档当前全局 DSH 会话并创建一个新会话，以加载 DSH 刚载入的 desktop-agent 提示词。会话历史仍保留在 DSH 中。继续吗？')) return;
  const button = document.getElementById('desktopAgentRebuild');
  const status = document.getElementById('desktopAgentMessageStatus');
  button.disabled = true;
  status.textContent = '正在重建全局数字角色会话…';
  status.className = 'meta';
  try {
    const result = await api('/api/console/desktop-agent/reset', 'POST', {});
    status.textContent = result.ok
      ? `✅ 新会话已创建：${result.sessionId}${result.archivedSessionId ? `；旧历史已归档：${result.archivedSessionId}` : ''}`
      : ('❌ ' + (result.error || '重建失败'));
    status.className = result.ok ? 'meta ok' : 'meta err';
    desktopAgentStatusAt = 0;
    await refreshDesktopAgentStatus(true);
  } catch (error) {
    status.textContent = '❌ ' + (error?.message || '重建失败');
    status.className = 'meta err';
  } finally {
    button.disabled = false;
  }
});
document.getElementById('desktopAgentSubmit').addEventListener('click', async () => {
  const message = document.getElementById('desktopAgentMessage').value.trim();
  const button = document.getElementById('desktopAgentSubmit');
  const status = document.getElementById('desktopAgentMessageStatus');
  if (!message) { status.textContent = '请填写任务，或使用“启动自主探索”。'; status.className = 'meta err'; return; }
  button.disabled = true;
  status.textContent = '正在提交到 DSH…';
  status.className = 'meta';
  try {
    const result = await api('/api/console/desktop-agent', 'POST', { message });
    status.textContent = result.ok ? `✅ 已提交到全局会话：${result.sessionId}` : ('❌ ' + (result.error || '提交失败'));
    status.className = result.ok ? 'meta ok' : 'meta err';
    desktopAgentStatusAt = 0;
    await refreshDesktopAgentStatus(true);
  } catch (error) {
    status.textContent = '❌ ' + (error?.message || '提交失败');
    status.className = 'meta err';
  } finally {
    button.disabled = false;
  }
});
document.getElementById('desktopAgentMessage').addEventListener('input', event => {
  document.getElementById('desktopAgentSubmit').disabled = !desktopAgentControlsAvailable || !event.currentTarget.value.trim();
});
document.getElementById('desktopAgentMessage').addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault();
    document.getElementById('desktopAgentSubmit').click();
  }
});
// ── QQ 消息通道配置 ────────────────────────────────────────────────────────
// Each form writes only its own settings. Seconds and percentages are UI units.
const qqSettingsForms = {
  qqReminderForm: { keywords: 'attentionKeywords' },
  qqConversationForm: { delayPerCharMs: 'send.delayPerCharMs' },
  qqMediaForm: { prefetchOnReceive: 'media.prefetchOnReceive' },
  qqStickerForm: { regularEnabled: 'sticker.regularEnabled', syncEnabled: 'sticker.syncEnabled', collect: 'sticker.collect.enabled' },
  qqMarketStickerForm: { marketEnabled: 'sticker.marketEnabled' },
  qqFeedbackForm: { maxLength: 'feedback.maxLength' },
};

const qqReminderButtons = [...document.querySelectorAll('#qqReminderControls [data-reminder-setting]')];
function showQQReminderButton(button, config) {
  const enabled = button.dataset.reminderSetting.split('.').reduce((value, key) => value?.[key], config) === true;
  button.setAttribute('aria-checked', String(enabled));
  button.textContent = enabled ? '已开启' : '已关闭';
  if (button.dataset.reminderSetting === 'enabled') document.getElementById('qqReminderMasterHint').hidden = enabled;
}
for (const button of qqReminderButtons) {
  button.addEventListener('click', async () => {
    const keys = button.dataset.reminderSetting.split('.');
    const last = keys.pop();
    const patch = {};
    keys.reduce((value, key) => value[key] ??= {}, patch)[last] = button.getAttribute('aria-checked') !== 'true';
    const status = button.closest('.qq-reminder-row').querySelector('[role=status]');
    const previousText = button.textContent;
    // Each button owns its revision and response, so concurrent saves cannot
    // overwrite a different button or an unsaved keyword edit.
    button.dataset.revision = String(Number(button.dataset.revision || 0) + 1);
    button.disabled = true;
    button.textContent = '保存中…';
    status.textContent = '';
    status.classList.remove('err');
    try {
      const { config } = await consoleApiResult('/api/socialV2/config', 'POST', patch);
      showQQReminderButton(button, config);
      status.textContent = '已保存，立即生效';
      refreshQQDashboard();
    } catch (error) {
      button.textContent = previousText;
      status.textContent = '保存失败：' + error.message;
      status.classList.add('err');
    } finally { button.disabled = false; }
  });
}

function showQQSettings(form, config) {
  for (const [name, path] of Object.entries(qqSettingsForms[form.id])) {
    const field = form.elements.namedItem(name);
    const value = path.split('.').reduce((object, key) => object?.[key], config);
    if (field.type === 'checkbox') field.checked = value === true;
    else if (name === 'keywords') field.value = (value || []).join('\n');
    else field.value = value;
  }
  if (form.id === 'qqStickerForm') document.getElementById('stickerFavoritesSync').disabled = !config.sticker.syncEnabled;
}
async function loadQQSettings(page) {
  const forms = [...document.querySelectorAll('[data-page="' + page + '"] form')].filter(form => qqSettingsForms[form.id]);
  if (!forms.length) return;
  const buttons = page === 'qq-settings' ? qqReminderButtons.map(button => [button, button.dataset.revision || '0']) : [];
  try {
    const { config } = await consoleApiResult('/api/socialV2/config');
    for (const [button, revision] of buttons) {
      if (revision !== (button.dataset.revision || '0') || button.textContent === '保存中…') continue;
      showQQReminderButton(button, config);
      button.disabled = false;
    }
    for (const form of forms) {
      showQQSettings(form, config);
      form.querySelector('fieldset').disabled = false;
    }
  } catch (error) {
    for (const [button] of buttons) button.closest('.qq-reminder-row').querySelector('[role=status]').textContent = '读取失败：' + error.message;
    for (const form of forms) form.querySelector('[role=status]').textContent = error.message;
  }
}
for (const [id, fields] of Object.entries(qqSettingsForms)) {
  const form = document.getElementById(id);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const patch = {};
    for (const [name, path] of Object.entries(fields)) {
      const field = form.elements.namedItem(name);
      let value;
      if (field.type === 'checkbox') value = field.checked;
      else if (name === 'keywords') value = field.value.split(/[\r\n,，]+/).map(word => word.trim()).filter(Boolean);
      else value = field.valueAsNumber;
      const keys = path.split('.');
      const last = keys.pop();
      const section = keys.reduce((object, key) => object[key] ??= {}, patch);
      section[last] = value;
    }
    const status = form.querySelector('[role=status]');
    form.querySelector('fieldset').disabled = true;
    try {
      const { config } = await consoleApiResult('/api/socialV2/config', 'POST', patch);
      showQQSettings(form, config);
      status.textContent = '已保存';
      if (id === 'qqReminderForm' || id === 'qqConversationForm') refreshQQDashboard();
    } catch (error) { status.textContent = error.message; }
    finally { form.querySelector('fieldset').disabled = false; }
  });
}

let qqDashboardRequest = 0;
let qqSourceData;
let qqSourceFilter = 'all';
let qqSourceMarkup = '';
const qqSourceSearch = document.getElementById('qqSourceSearch');
const qqSourceFilters = document.getElementById('qqSourceFilters');
const qqSourceClear = document.getElementById('qqSourceClear');
let handledOverviewTarget = false;
function takeOverviewTarget(page, key) {
  const url = new URL(location.href);
  if (handledOverviewTarget || url.hash !== '#' + page || !url.searchParams.has(key)) return '';
  handledOverviewTarget = true;
  return url.searchParams.get(key);
}

function renderQQSources(targetKey = '') {
  if (!qqSourceData) return;
  const { conversations } = qqSourceData;
  const query = qqSourceSearch.value.trim().toLowerCase();
  let rows = conversations.filter(row => {
    if (qqSourceFilter === 'unread' && !row.unreadCount) return false;
    if (qqSourceFilter === 'attention' && !row.attention) return false;
    return row.key.toLowerCase().includes(query) || (row.name || '').toLowerCase().includes(query);
  });
  // An overview link may point outside the filters left by the previous visit.
  if (targetKey && conversations.some(row => row.key === targetKey) && !rows.some(row => row.key === targetKey)) {
    qqSourceSearch.value = '';
    qqSourceFilter = 'all';
    rows = conversations;
  }
  qqSourceFilters.querySelectorAll('button').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.filter === qqSourceFilter));
  });
  qqSourceClear.hidden = !qqSourceSearch.value && qqSourceFilter === 'all';
  const count = document.getElementById('qqSourceCount');
  const countText = !qqSourceClear.hidden
    ? '显示 ' + rows.length + ' / ' + conversations.length + ' 个来源' : '共 ' + conversations.length + ' 个来源';
  if (count.textContent !== countText) count.textContent = countText;
  const when = value => value ? esc(new Date(value).toLocaleString()) : '—';
  const headings = ['来源', '未读', '提醒', '最近来信', '最近回复'];
  const cells = rows.map(row => {
    const kind = row.key.startsWith('group:') ? '群聊' : '私聊';
    const attention = { queued: '等待提交', unread: '等待阅读' }[row.attention] || '—';
    const values = [
      '<strong>' + esc(row.name || kind) + '</strong><small>' + esc(row.key) + '</small>',
      row.unreadCount ? '<b class="qq-unread-count">' + esc(row.unreadCount) + '</b>' : '0',
      attention, when(row.lastIncomingAt), when(row.lastAiReplyAt),
    ];
    return '<tr tabindex="-1" data-source="' + esc(row.key) + '">' + values.map((value, i) => '<td data-label="' + headings[i] + '">' + value + '</td>').join('') + '</tr>';
  });
  let markup;
  if (cells.length) {
    markup = '<table><thead><tr>' + headings.map(label => '<th scope="col">' + label + '</th>').join('') + '</tr></thead><tbody>' + cells.join('') + '</tbody></table>';
  } else {
    const empty = conversations.length ? '没有符合筛选条件的来源。'
      : '暂无提醒来源。收到符合提醒规则的来信后，会在这里显示。';
    markup = '<p class="empty-state">' + empty + '</p>';
  }
  const output = document.getElementById('v2AllStatesOutput');
  const previousFocus = document.activeElement.closest('#v2AllStatesOutput tr')?.dataset.source;
  const changed = markup !== qqSourceMarkup;
  if (changed) {
    output.innerHTML = markup;
    qqSourceMarkup = markup;
  }
  const focusKey = targetKey || (changed && previousFocus);
  if (focusKey) {
    const row = output.querySelector('[data-source="' + CSS.escape(focusKey) + '"]');
    if (row) row.focus({ preventScroll: !targetKey });
    else if (previousFocus) qqSourceSearch.focus({ preventScroll: true });
  }
}
qqSourceSearch.addEventListener('input', () => renderQQSources());
qqSourceFilters.addEventListener('click', event => {
  const button = event.target.closest('button[data-filter]');
  if (!button) return;
  qqSourceFilter = button.dataset.filter;
  renderQQSources();
});
qqSourceClear.addEventListener('click', () => {
  qqSourceSearch.value = '';
  qqSourceFilter = 'all';
  renderQQSources();
  qqSourceSearch.focus();
});

async function refreshQQDashboard(names = false) {
  const namesButton = document.getElementById('v2StatesList');
  if (names) namesButton.disabled = true;
  const request = ++qqDashboardRequest;
  const status = document.getElementById('v2ActivityStatus');
  try {
    const data = await consoleApiResult('/api/socialV2/states' + (names ? '?names=1' : ''));
    if (request !== qqDashboardRequest) return;
    const rows = data.conversations.sort((a, b) => b.lastIncomingAt - a.lastIncomingAt);
    const unread = rows.reduce((total, row) => total + row.unreadCount, 0);
    document.getElementById('qqSourcesTitle').textContent = 'QQ 提醒来源';
    document.getElementById('qqSourcesHint').textContent = '未读数只统计触发提醒、仍等角色阅读的来信。';
    document.getElementById('v2ResetTitle').textContent = '维护提醒缓存';
    const reset = document.getElementById('v2ResetBtn');
    reset.textContent = '清空 QQ 提醒缓存';
    reset.dataset.prompt = '清空当前账号所有未读提醒及其投递进度？';
    document.getElementById('v2ResetHint').textContent = '清除当前账号的提醒位置、读取水位和待处理提醒。';
    reset.disabled = false;
    const asleep = data.lifecycle === 'sleeping';
    const mode = asleep ? '角色睡眠中' : data.lifecycle === 'stopped' ? '角色已停止' : data.enabled ? '已开启' : '已关闭';
    const metrics = [['QQ 提醒', mode], ['缓冲来源', rows.length], ['有未读的来源', rows.filter(row => row.unreadCount > 0).length], ['未读提醒', unread], ['待处理提醒来源', rows.filter(row => row.attention).length]];
    document.getElementById('v2Summary').innerHTML = metrics.map(([label, value]) => '<span>' + label + ' <b>' + esc(value) + '</b></span>').join('');
    status.textContent = (data.nameError || '') + (asleep ? '睡眠期间暂停提醒。' : '') + '更新于 ' + new Date().toLocaleTimeString();
    qqSourceData = { conversations: rows };
    document.getElementById('qqSourceTools').hidden = false;
    renderQQSources(takeOverviewTarget('social-v2', 'source'));
  } catch (error) { if (request === qqDashboardRequest) status.textContent = '读取缓冲状态失败：' + error.message; }
  finally { if (names) namesButton.disabled = false; }
}

let dshMcpRequest = 0;
let dshMcpView = null;
const dshMcpBusy = new Set();
function renderDshMcp() {
  const view = dshMcpView;
  const message = document.getElementById('dshMcpStatus');
  const output = document.getElementById('dshMcpServers');
  if (!view) return;
  message.textContent = view.state === 'ready' ? '已读取 DSH 工具连接状态'
    : view.error?.message || (view.state === 'unsupported' ? '当前 DSH 未提供 MCP 管理接口' : '暂时无法读取工具连接状态');
  message.className = view.state === 'ready' ? 'meta' : 'meta err';
  const labels = { connected: '已连接', connecting: '连接中', reconnecting: '重新连接中',
    'waiting-credentials': '等待凭据', failed: '失败', disabled: '已禁用', closed: '已关闭',
    unmanaged: '尚未纳管', unknown: '状态未知' };
  output.innerHTML = '<table><tr><th>工具服务</th><th>状态</th><th>详情</th><th>操作</th></tr>'
    + (view.servers || []).filter(row => ['qq', 'qq-memory'].includes(row.name)).map(row => {
      const status = row.status || {};
      const cleanupBlocked = ['cleanup', 'unclosed-generation'].includes(status.reason) || status.result?.closeConfirmed === false;
      const enabled = view.state === 'ready' && row.managed && row.configured && !cleanupBlocked && !dshMcpBusy.has(row.name);
      const details = [];
      if (Number.isFinite(status.toolCount)) details.push(`${status.toolCount} 个工具`);
      if (status.state === 'reconnecting' && Number.isFinite(status.attempt)) details.push(`第 ${status.attempt} 次重连`);
      if (Number.isFinite(status.nextRetryAtMs)) details.push(`下次重连 ${new Date(status.nextRetryAtMs).toLocaleTimeString()}`);
      if (status.lastError) details.push(status.lastError);
      if (status.result?.cleanupError) details.push(status.result.cleanupError);
      if (cleanupBlocked) details.push('旧进程未确认清理；请检查 DSH，必要时手动重启 DSH 后再操作。');
      if (view.state === 'ready' && !row.managed) details.push('尚未迁移到桥接的 MCP 管理插件；旧连接可能仍可正常使用。');
      return `<tr><td>${row.name === 'qq' ? 'QQ' : '长期记忆'}</td><td>${esc(labels[status.state] || '状态未知')}</td>`
        + `<td>${esc(details.join('；') || '—')}</td><td><button class="small" data-mcp-name="${row.name}" data-mcp-action="probe"${enabled ? '' : ' disabled'}>探测</button> `
        + `<button class="small" data-mcp-name="${row.name}" data-mcp-action="restart"${enabled ? '' : ' disabled'}>重启连接</button></td></tr>`;
    }).join('') + '</table>';
}
async function refreshDshMcp() {
  const request = ++dshMcpRequest;
  try {
    const view = await consoleApiResult('/api/console/mcp');
    if (request !== dshMcpRequest) return;
    dshMcpView = view;
  } catch (error) {
    if (request !== dshMcpRequest) return;
    dshMcpView = { state: 'unavailable', servers: [], error: { message: error.message } };
  }
  renderDshMcp();
}
document.getElementById('dshMcpRefresh').addEventListener('click', refreshDshMcp);
document.getElementById('dshMcpServers').addEventListener('click', async event => {
  const button = event.target.closest('button[data-mcp-action]');
  if (!button || button.disabled) return;
  const { mcpName: name, mcpAction: action } = button.dataset;
  if (!['qq', 'qq-memory'].includes(name) || !['probe', 'restart'].includes(action) || dshMcpBusy.has(name)) return;
  dshMcpBusy.add(name);
  renderDshMcp();
  const message = document.getElementById('dshMcpActionStatus');
  message.textContent = `${name} ${action === 'probe' ? '探测' : '重启连接'}中…`;
  try {
    const response = await consoleApiResult(`/api/console/mcp/${name}/${action}`, 'POST', {});
    if (action === 'probe') {
      const result = response.result;
      message.textContent = result?.ok ? `${name} 探测成功，发现 ${result.toolCount} 个工具。` : `${name} 探测失败：${result?.message || '未能完成连接或读取工具清单'}`;
      if (result?.closeConfirmed === false) message.textContent += ' DSH 未确认探测进程已清理，请查看 DSH 日志。';
      if (result?.cleanupError) message.textContent += ` 清理异常：${result.cleanupError}`;
    } else message.textContent = `${name} 已执行重启连接，请查看连接状态。`;
  } catch (error) { message.textContent = `${name} 操作失败：${error.message}`; }
  finally { dshMcpBusy.delete(name); await refreshDshMcp(); }
});

function v2ToolLogStatus(entry) {
  if (entry.type === 'result') {
    const ok = entry.ok !== false;
    return `<span class="pill ${ok ? 'g' : 'r'}">${ok ? '成功' : '失败'}</span>`
      + (entry.imageAdmission?.rejected > 0 ? ' <span class="pill r">图片未接纳</span>' : '');
  }
  return '<span class="pill b">调用</span>';
}
function summarizeToolArgs(tool, args) {
  let obj = args;
  if (typeof args === 'string') {
    try { obj = JSON.parse(args); } catch { return args || ''; }
  }
  if (!obj || typeof obj !== 'object') return String(obj ?? '');
  const parts = [];
  const push = (k, v) => {
    if (v === undefined || v === null || v === '') return;
    parts.push(`${k}=${v}`);
  };
  const t = String(tool || '');
  if (t.includes('qq_send_message')) {
    const msgs = Array.isArray(obj.messages) ? obj.messages : (obj.messages != null ? [obj.messages] : []);
    push('条数', msgs.length);
    if (msgs.length) push('首条', String(msgs[0]).slice(0, 30));
    if (obj.replyToMessageId != null && obj.replyToMessageId !== '') push('引用id', obj.replyToMessageId);
  } else if (t.includes('qq_send_burst')) {
    const msgs = Array.isArray(obj.messages) ? obj.messages : [];
    push('条数', msgs.length);
    if (msgs.length) push('首条', String(msgs[0]).slice(0, 30));
  } else if (t.includes('qq_send_poke')) {
    push('key', obj.key);
    if (obj.targetUserId != null && obj.targetUserId !== '') push('target', obj.targetUserId);
  } else if (t.includes('qq_get_forward_msg')) {
    push('key', obj.key);
    if (obj.id != null && obj.id !== '') push('id', String(obj.id).slice(0, 40));
  } else if (t.includes('qq_mark_read')) {
    push('key', obj.key);
  } else if (t.includes('qq_get_unread_messages') || t.includes('qq_get_conversation_history') || t.includes('qq_social_state') || t.includes('qq_get_my_recent_messages') || t.includes('qq_get_message_detail') || t.includes('qq_get_active_members')) {
    push('key', obj.key);
    if (obj.messageId != null) push('messageId', obj.messageId);
    if (obj.limit != null) push('limit', obj.limit);
  } else {
    push('key', obj.key);
  }
  return parts.join(' | ') || JSON.stringify(obj);
}
function v2ToolLogCell(value, tool) {
  const text = value == null ? '' : String(value);
  if (!text) return '<span class="meta">-</span>';
  const summary = tool ? summarizeToolArgs(tool, text) : text;
  const short = summary.length > 100 ? summary.slice(0, 100) + '…' : summary;
  return `<span class="tool-log-cell" data-full="${esc(text)}" data-short="${esc(short)}" title="点击查看完整 JSON">${esc(short)}</span>`;
}
function renderV2ToolLog(entries) {
  const box = document.getElementById('v2ToolLogOutput');
  const list = entries || [];
  if (!list.length) { box.innerHTML = '<span class="meta">（空）</span>'; return; }
  let html = '<table><tr><th>时间</th><th>会话 key</th><th>工具名</th><th>状态</th><th>参数</th><th>错误信息</th><th>图片接纳</th></tr>';
  for (const e of list) {
    const time = e.time ? new Date(e.time).toLocaleString() : '-';
    const key = esc(e.key || '');
    const tool = esc(e.tool || '-');
    const status = v2ToolLogStatus(e);
    const params = e.type === 'call' ? v2ToolLogCell(e.args, e.tool) : '<span class="meta">-</span>';
    const error = e.type === 'result' ? v2ToolLogCell([e.errorCode, e.errorName, e.error].filter(Boolean).join(' · ')) : '<span class="meta">-</span>';
    const admission = e.imageAdmission;
    const images = admission ? v2ToolLogCell(
      `DSH 已接纳 ${admission.accepted} 张；未接纳 ${admission.rejected} 张`
      + (admission.rejected > 0 ? '。工具已返回图片，但 DSH 未交付这些图片给模型。' : '（不代表模型已看清细节）')
      + (admission.reasons?.length ? '\n' + admission.reasons.join('\n') : '')
    ) : '<span class="meta">-</span>';
    html += `<tr><td>${esc(time)}</td><td>${key}</td><td>${tool}</td><td>${status}</td><td>${params}</td><td>${error}</td><td class="tool-log-admission">${images}</td></tr>`;
  }
  html += '</table>';
  box.innerHTML = html;
}
let qqToolLogRequest = 0;
async function loadV2ToolLog() {
  const request = ++qqToolLogRequest;
  const failed = document.getElementById('qqFailuresOnly').checked;
  const status = document.getElementById('v2ToolLogMsg');
  try {
    const data = await consoleApiResult('/api/socialV2/tool-log?limit=200' + (failed ? '&failed=1' : ''));
    if (request !== qqToolLogRequest) return;
    renderV2ToolLog(data.entries.slice().reverse());
    status.textContent = failed && !data.entries.length ? '没有失败或图片拒绝记录' : '显示最近 ' + data.entries.length + ' 项';
  } catch (error) { if (request === qqToolLogRequest) status.textContent = error.message; }
}
document.getElementById('qqFailuresOnly').addEventListener('change', loadV2ToolLog);
document.getElementById('v2ToolLogOutput').addEventListener('click', (ev) => {
  const cell = ev.target.closest('.tool-log-cell');
  if (!cell) return;
  const full = cell.dataset.full;
  const short = cell.dataset.short;
  if (cell.classList.contains('expanded')) {
    cell.classList.remove('expanded');
    cell.textContent = short;
  } else {
    cell.classList.add('expanded');
    cell.textContent = full;
  }
});

document.getElementById('v2StatesList').addEventListener('click', () => refreshQQDashboard(true));
document.getElementById('v2ResetBtn').addEventListener('click', async event => {
  if (!confirm(event.currentTarget.dataset.prompt)) return;
  const msg = document.getElementById('v2ResetMsg');
  try {
    await consoleApiResult('/api/socialV2/reset', 'POST', {});
    msg.textContent = '已清空';
    await refreshQQDashboard();
  } catch (error) { msg.textContent = error.message; }
});
let qqFeedbackEntries = [];
const FEEDBACK_CATEGORY_META = {
  growth: { label: '成长方向', cls: 'pill g' },
  feature: { label: '功能愿望', cls: 'pill b' },
  experience: { label: '体验卡点', cls: 'pill w' },
  issue: { label: '异常故障', cls: 'pill' },
};
const FEEDBACK_STATUS_META = {
  open: { label: '待看', cls: 'pill' },
  planned: { label: '已采纳', cls: 'pill b' },
  done: { label: '已实现', cls: 'pill g' },
};
function renderQQFeedback() {
  const box = document.getElementById('v2FeedbackOutput');
  const catFilter = document.getElementById('v2FeedbackCategoryFilter')?.value || '';
  const statusFilter = document.getElementById('v2FeedbackStatusFilter')?.value || '';
  const filtered = qqFeedbackEntries.slice().reverse().filter(entry => {
    const category = entry.category || 'issue';
    const status = entry.status || 'open';
    if (catFilter && category !== catFilter) return false;
    if (statusFilter && status !== statusFilter) return false;
    return true;
  });
  if (!filtered.length) {
    box.innerHTML = qqFeedbackEntries.length
      ? '<p class="meta">当前筛选条件下暂无反馈。</p>'
      : '<p class="meta">暂无角色主动反馈。</p>';
    return;
  }
  box.innerHTML = filtered.map(entry => {
    const category = entry.category || 'issue';
    const status = entry.status || 'open';
    const catMeta = FEEDBACK_CATEGORY_META[category] || FEEDBACK_CATEGORY_META.issue;
    const statusMeta = FEEDBACK_STATUS_META[status] || FEEDBACK_STATUS_META.open;
    const levelBadge = entry.level === 'error'
      ? '<strong class="err">错误</strong>'
      : (entry.level === 'warning' ? '<span class="pill w">提醒</span>' : '');
    const sourceLabel = !entry.key || entry.key === 'self' ? '自身 / 全局' : entry.key;
    const titleHtml = entry.title ? `<div class="feedback-title">${esc(entry.title)}</div>` : '';
    const id = String(entry.id || '').trim();
    const actionsHtml = id
      ? `<div class="feedback-actions"><select data-feedback-status="${esc(id)}" aria-label="更改反馈状态"><option value="open"${status === 'open' ? ' selected' : ''}>待看</option><option value="planned"${status === 'planned' ? ' selected' : ''}>已采纳</option><option value="done"${status === 'done' ? ' selected' : ''}>已实现</option></select><button type="button" class="small danger" data-feedback-delete="${esc(id)}">删除</button></div>`
      : '';
    return `<div class="knowledge-record feedback-record${status === 'done' ? ' is-done' : ''}"><div class="feedback-head"><span class="feedback-tags"><span class="${catMeta.cls}">${catMeta.label}</span>${levelBadge}<span class="${statusMeta.cls}">${statusMeta.label}</span></span><small>${esc(entry.time ? new Date(entry.time).toLocaleString() : '')} · ${esc(sourceLabel)}</small></div>${titleHtml}<p class="feedback-message">${esc(entry.message)}</p>${actionsHtml}</div>`;
  }).join('');
}
async function loadQQFeedback() {
  const box = document.getElementById('v2FeedbackOutput');
  try {
    const { entries } = await consoleApiResult('/api/socialV2/feedback');
    qqFeedbackEntries = Array.isArray(entries) ? entries : [];
    renderQQFeedback();
  } catch (error) { box.textContent = error.message; }
}
document.getElementById('v2FeedbackCategoryFilter').addEventListener('change', renderQQFeedback);
document.getElementById('v2FeedbackStatusFilter').addEventListener('change', renderQQFeedback);
document.getElementById('v2FeedbackOutput').addEventListener('change', async (event) => {
  const select = event.target.closest('select[data-feedback-status]');
  if (!select) return;
  const id = select.dataset.feedbackStatus;
  const status = select.value;
  const msg = document.getElementById('v2FeedbackMsg');
  select.disabled = true;
  try {
    const r = await api('/api/socialV2/feedback-status', 'POST', { id, status });
    if (r.ok && r.entry) {
      qqFeedbackEntries = qqFeedbackEntries.map(item => String(item.id || '') === id ? r.entry : item);
      renderQQFeedback();
      msg.textContent = '✅ 已更新状态';
      msg.className = 'meta ok';
    } else {
      msg.textContent = '❌ ' + (r.error || '更新失败');
      msg.className = 'meta err';
      await loadQQFeedback();
    }
  } finally {
    select.disabled = false;
  }
});
document.getElementById('v2FeedbackOutput').addEventListener('click', async (event) => {
  const btn = event.target.closest('button[data-feedback-delete]');
  if (!btn) return;
  const id = btn.dataset.feedbackDelete;
  const msg = document.getElementById('v2FeedbackMsg');
  btn.disabled = true;
  try {
    const r = await api('/api/socialV2/feedback-delete', 'POST', { id });
    if (r.ok) {
      qqFeedbackEntries = qqFeedbackEntries.filter(item => String(item.id || '') !== id);
      renderQQFeedback();
      msg.textContent = '✅ 已删除';
      msg.className = 'meta ok';
    } else {
      msg.textContent = '❌ ' + (r.error || '删除失败');
      msg.className = 'meta err';
    }
  } finally {
    btn.disabled = false;
  }
});
document.getElementById('v2FeedbackLoad').addEventListener('click', loadQQFeedback);
document.getElementById('v2FeedbackClear').addEventListener('click', async () => {
  if (!confirm('确定清空全部 AI 反馈？')) return;
  const r = await api('/api/socialV2/feedback-clear', 'POST', {});
  const msg = document.getElementById('v2FeedbackMsg');
  msg.textContent = r.ok ? '✅ 已清空' : ('❌ ' + (r.error || '失败'));
  msg.className = r.ok ? 'meta ok' : 'meta err';
  if (r.ok) { qqFeedbackEntries = []; renderQQFeedback(); }
});
document.getElementById('v2ToolLogLoad').addEventListener('click', loadV2ToolLog);
document.getElementById('v2ToolLogClear').addEventListener('click', async () => {
  if (!confirm('确定清空全部工具调用日志？')) return;
  const r = await api('/api/socialV2/tool-log/clear', 'POST', {});
  const msg = document.getElementById('v2ToolLogMsg');
  msg.textContent = r.ok ? '✅ 已清空' : ('❌ ' + (r.error || '失败'));
  msg.className = r.ok ? 'meta ok' : 'meta err';
  if (r.ok) { ++qqToolLogRequest; renderV2ToolLog([]); }
});

async function changeConsoleToken(generate) {
  const input = document.getElementById('consoleTokenInput');
  const msg = document.getElementById('consoleTokenMsg');
  const token = generate ? '' : input.value.trim();
  if (!generate && token && token.length < 16) {
    msg.textContent = '❌ 令牌至少需要 16 位';
    msg.className = 'meta err';
    return;
  }
  const r = await api('/api/console/token', 'POST', { token });
  if (!r.ok) {
    msg.textContent = '❌ ' + (r.error || '修改失败');
    msg.className = 'meta err';
    return;
  }
  input.value = r.token;
  msg.textContent = r.generated ? '已生成随机令牌，当前页面已自动使用。可点击显示后复制。' : '已保存新令牌';
  msg.className = 'meta ok';
}
document.getElementById('consoleTokenSave').addEventListener('click', () => changeConsoleToken(false));
document.getElementById('consoleTokenRandom').addEventListener('click', () => changeConsoleToken(true));

// Presentation layer: keep every existing control mounted so drafts and API contracts survive navigation.
// ── 后台学习与按来源的知识库 ─────────────────────────────────────────────
let learningPoll = null;
let learningStatusRequest = 0;
let learningCleanupPending = false;
const knowledgeState = {
  slang: { items: [], offset: 0, total: 0, selected: null, request: 0 },
  sticker: { items: [], offset: 0, total: 0, selected: null, request: 0 },
};
const knowledgeLabels = { candidate: '待确认', learned: '自动学得', confirmed: '人工确认', rejected: '已停用 / 拒绝' };
async function consoleApiResult(path, method, body) {
  const response = await api(path, method, body);
  if (!response.ok) throw new Error(response.error || '操作失败');
  return response;
}
async function refreshLearning(loadConfig = true) {
  const request = ++learningStatusRequest;
  clearTimeout(learningPoll);
  try {
    const data = await consoleApiResult('/api/learning/status');
    if (request !== learningStatusRequest) return;
    const config = data.config;
    if (loadConfig) {
      document.getElementById('learningEnabled').checked = config.enabled;
      document.getElementById('learningSlang').checked = config.slang;
      document.getElementById('learningStickers').checked = config.stickers;
      document.getElementById('learningMin').value = config.minMessages;
      document.getElementById('learningCooldown').value = config.cooldownMs / 60000;
      document.getElementById('learningWait').value = config.maxWaitMs / 60000;
      document.getElementById('learningSources').value = config.sources.join('\n');
    }
    const last = data.lastResult;
    document.getElementById('learningStatus').textContent = (data.running ? '正在分析一批消息' : config.enabled ? '后台学习已启用，等待消息批次' : '后台学习已关闭')
      + (data.lastError ? ` · 最近失败：${data.lastError}` : '')
      + (data.failedMessages ? ` · ${data.failedMessages} 条消息连续失败 3 次，已暂停自动重试；修复后可立即分析` : '')
      + (last ? ` · 上次完成：${last.key}，${last.messages} 条消息 → ${last.words} 条黑话、${last.pictures} 张表情` : '')
      + (data.dropped ? ` · 队列满时累计跳过 ${data.dropped} 条最早消息` : '');
    document.getElementById('learningSummary').innerHTML = [['待处理消息', data.pending], ['已完成批次', data.runs], ['黑话记录', data.words], ['本地表情', data.pictures], ['累计输入 token', data.usage?.inputTokens || 0], ['累计输出 token', data.usage?.outputTokens || 0]].map(([label, count]) => `<span>${label} <b>${esc(count)}</b></span>`).join('');
    document.getElementById('learningRun').disabled = data.running || !config.enabled || !data.pending;
    document.getElementById('learningCleanup').disabled = learningCleanupPending || data.sessions?.cleanupBusy || !data.sessions?.dshReady || !data.sessions?.tracked;
    document.getElementById('learningSessionSummary').textContent = `已记录 ${data.sessions?.tracked || 0} 个学习会话`
      + (data.sessions?.cleanupBusy ? ' · 正在清理' : data.sessions?.dshReady ? '' : ' · DSH 当前不可用');
    if (!document.hidden && currentConsolePage === 'learning') learningPoll = setTimeout(() => refreshLearning(false), 5000);
  } catch (error) { document.getElementById('learningStatus').textContent = error.message; }
}
document.getElementById('learningRefresh').addEventListener('click', () => refreshLearning());
document.getElementById('learningSave').addEventListener('click', async () => {
  const status = document.getElementById('learningActionStatus');
  try {
    await consoleApiResult('/api/learning/settings', 'POST', {
      enabled: document.getElementById('learningEnabled').checked,
      slang: document.getElementById('learningSlang').checked,
      stickers: document.getElementById('learningStickers').checked,
      minMessages: Number(document.getElementById('learningMin').value),
      cooldownMs: Number(document.getElementById('learningCooldown').value) * 60000,
      maxWaitMs: Number(document.getElementById('learningWait').value) * 60000,
      sources: document.getElementById('learningSources').value.split(/[\s,，]+/).filter(Boolean),
    });
    status.textContent = '设置已保存'; refreshLearning();
  } catch (error) { status.textContent = error.message; }
});
document.getElementById('learningRun').addEventListener('click', async () => {
  const status = document.getElementById('learningActionStatus');
  try { await consoleApiResult('/api/learning/run', 'POST', {}); status.textContent = '已开始分析一批消息'; refreshLearning(false); }
  catch (error) { status.textContent = error.message; }
});
document.getElementById('learningCleanup').addEventListener('click', async () => {
  if (learningCleanupPending) return;
  learningCleanupPending = true;
  const button = document.getElementById('learningCleanup');
  const status = document.getElementById('learningCleanupStatus');
  button.disabled = true;
  status.textContent = '正在清理已结束的学习会话…';
  try {
    const data = await consoleApiResult('/api/learning/sessions/cleanup', 'POST', {});
    status.textContent = `已归档 ${data.archived.length} 个，已归档过 ${data.alreadyArchived.length} 个，跳过 ${data.skipped.length} 个，失败 ${data.failed.length} 个。`
      + data.failed.slice(0, 3).map(item => ` ${item.sessionId}：${item.error}`).join('');
  } catch (error) { status.textContent = `清理失败：${error.message}`; }
  finally { learningCleanupPending = false; await refreshLearning(false); }
});
function stickerImageUrl(entry) {
  return '/api/learning/stickers/image?' + new URLSearchParams({ id: entry.id, scope: entry.scope });
}
async function refreshKnowledge(kind, reset = false) {
  const state = knowledgeState[kind];
  if (reset) state.offset = 0;
  const request = ++state.request;
  const base = kind === 'slang' ? '/api/slang' : '/api/learning/stickers';
  const box = document.getElementById(kind + 'Records');
  try {
    const data = await consoleApiResult(base + '?' + new URLSearchParams({
      query: document.getElementById(kind + 'Query').value,
      scope: document.getElementById(kind + 'ScopeFilter').value.trim(),
      status: document.getElementById(kind + 'StatusFilter').value,
      offset: String(state.offset),
    }));
    if (request !== state.request) return;
    Object.assign(state, { items: data.items, total: data.total, offset: data.offset });
    box.innerHTML = data.items.length ? data.items.map((entry, index) => {
      const selected = state.selected?.id === entry.id && state.selected?.scope === entry.scope;
      return `<button class="knowledge-record${selected ? ' active' : ''}" data-knowledge-index="${index}">${kind === 'sticker' ? `<img src="${esc(stickerImageUrl(entry))}" alt="${esc(entry.desc)}" loading="lazy">` : ''}<strong>${esc(entry.content || entry.desc)}</strong>${kind === 'slang' ? `<p>${esc(entry.meaning || '含义尚不明确')}</p>` : `<p>${esc((entry.tags || []).join(' · '))}</p>`}<span class="meta">${esc(entry.scope)} · ${esc(knowledgeLabels[entry.status])}${kind === 'slang' ? ` · ${esc(entry.count)} 次证据` : ''}</span></button>`;
    }).join('') : '<p class="meta">暂无符合条件的记录。可在「后台学习」查看队列与设置。</p>';
    document.getElementById(kind + 'Page').textContent = `共 ${data.total} 条 · 第 ${Math.floor(data.offset / 30) + 1} 页`;
    document.getElementById(kind + 'Previous').disabled = data.offset === 0;
    document.getElementById(kind + 'Next').disabled = !data.hasMore;
  } catch (error) { if (request === state.request) box.textContent = error.message; }
}
function selectKnowledge(kind, entry) {
  knowledgeState[kind].selected = entry;
  document.getElementById(kind + 'ActionStatus').textContent = '';
  document.getElementById(kind + 'Scope').value = entry?.scope || '';
  document.getElementById(kind + 'Status').value = entry?.status || 'confirmed';
  document.getElementById(kind + 'Usage').value = entry?.usage || '';
  document.getElementById(kind + 'Delete').disabled = !entry;
  if (kind === 'slang') {
    document.getElementById('slangEditorTitle').textContent = entry ? '编辑词条' : '新增词条';
    document.getElementById('slangContent').value = entry?.content || '';
    document.getElementById('slangMeaning').value = entry?.meaning || '';
    document.getElementById('slangEvidence').textContent = entry ? (entry.evidence || []).map(e => `${e.key} · ${e.userId || '未知发送人'} · ${new Date(e.time).toLocaleString()}\n${e.messageId ? 'id:' + e.messageId + '\n' : ''}${e.text}`).join('\n\n') || entry.legacyEvidence || '暂无证据' : '暂无证据';
  } else {
    document.getElementById('stickerSave').disabled = !entry;
    document.getElementById('stickerDescription').value = entry?.desc || '';
    document.getElementById('stickerTags').value = (entry?.tags || []).join('、');
    const preview = document.getElementById('stickerPreview');
    preview.hidden = !entry;
    if (entry) preview.src = stickerImageUrl(entry); else preview.removeAttribute('src');
    document.getElementById('stickerEditorHint').textContent = entry ? `来源 ${entry.scope} · 已发送 ${entry.usedCount || 0} 次${entry.evidence?.messageId ? ' · 证据 id:' + entry.evidence.messageId : ''}` : '选择一张表情查看和编辑。';
  }
}
for (const kind of ['slang', 'sticker']) {
  document.getElementById(kind + 'Search').addEventListener('click', () => refreshKnowledge(kind, true));
  document.getElementById(kind + 'Query').addEventListener('keydown', event => { if (event.key === 'Enter') refreshKnowledge(kind, true); });
  document.getElementById(kind + 'Records').addEventListener('click', event => {
    const button = event.target.closest('[data-knowledge-index]');
    if (button) selectKnowledge(kind, knowledgeState[kind].items[Number(button.dataset.knowledgeIndex)]);
  });
  for (const [suffix, delta] of [['Previous', -30], ['Next', 30]]) document.getElementById(kind + suffix).addEventListener('click', () => {
    knowledgeState[kind].offset = Math.max(0, knowledgeState[kind].offset + delta); refreshKnowledge(kind);
  });
  document.getElementById(kind + 'Save').addEventListener('click', async () => {
    const entry = knowledgeState[kind].selected;
    const body = { id: entry?.id, originalScope: entry?.scope, scope: document.getElementById(kind + 'Scope').value.trim(), status: document.getElementById(kind + 'Status').value, usage: document.getElementById(kind + 'Usage').value };
    if (kind === 'slang') Object.assign(body, { content: document.getElementById('slangContent').value, meaning: document.getElementById('slangMeaning').value });
    else Object.assign(body, { desc: document.getElementById('stickerDescription').value, tags: document.getElementById('stickerTags').value.split(/[,，、\n]/).map(t => t.trim()).filter(Boolean) });
    try {
      const data = await consoleApiResult(kind === 'slang' ? '/api/slang' : '/api/learning/stickers', 'POST', body);
      selectKnowledge(kind, data.entry); document.getElementById(kind + 'ActionStatus').textContent = '已保存'; refreshKnowledge(kind);
    } catch (error) { document.getElementById(kind + 'ActionStatus').textContent = error.message; }
  });
  document.getElementById(kind + 'Delete').addEventListener('click', async () => {
    const entry = knowledgeState[kind].selected;
    if (!entry || !confirm(`删除这条${kind === 'slang' ? '黑话' : '本地表情'}记录？如需阻止再次学习，可改为“已拒绝 / 停用”。`)) return;
    try {
      await consoleApiResult((kind === 'slang' ? '/api/slang' : '/api/learning/stickers') + '/delete', 'POST', { id: entry.id, scope: entry.scope });
      selectKnowledge(kind, null); refreshKnowledge(kind, true);
    } catch (error) { document.getElementById(kind + 'ActionStatus').textContent = error.message; }
  });
}
document.getElementById('slangNew').addEventListener('click', () => selectKnowledge('slang', null));

// ── 人物画像管理（按 QQ 号跨群认人） ──────────────────────────────────────────
const peopleState = { items: [], allItems: [], offset: 0, total: 0, ownerQQ: '', selected: null, request: 0 };
function personDisplayLabel(p) {
  return p.name || p.qqNickname || Object.values(p.groupCards || {})[0]?.card || (p.userIds && p.userIds[0]) || p.id;
}
function renderPeopleMergeOptions(selected) {
  const box = document.getElementById('peopleMergeBox');
  const sel = document.getElementById('peopleMergeSource');
  if (!selected) {
    box.hidden = true;
    sel.innerHTML = '';
    return;
  }
  const candidates = (peopleState.items || []).filter(p => p.id !== selected.id);
  box.hidden = candidates.length === 0;
  sel.innerHTML = candidates.map(p => {
    const label = `${personDisplayLabel(p)}（QQ: ${(p.userIds || []).join(', ')}）`;
    return `<option value="${esc(p.id)}">${esc(label)}</option>`;
  }).join('');
}
function selectPerson(person) {
  peopleState.selected = person || null;
  document.getElementById('peopleEditorTitle').textContent = person ? `编辑人物：${personDisplayLabel(person)}` : '新增人物';
  document.getElementById('peopleUserIds').value = person ? (person.userIds || []).join(', ') : '';
  document.getElementById('peopleName').value = person?.name || '';
  document.getElementById('peopleRelation').value = person?.relation || '';
  document.getElementById('peopleAliases').value = person ? (person.aliases || []).join(', ') : '';
  document.getElementById('peopleImpression').value = person?.impression || '';
  document.getElementById('peopleConfirmed').checked = Boolean(person?.confirmed);
  document.getElementById('peopleDelete').disabled = !person;
  document.getElementById('peopleActionStatus').textContent = '';
  const metaLines = [];
  if (person) {
    if (peopleState.ownerQQ && (person.userIds || []).includes(peopleState.ownerQQ)) {
      metaLines.push(`身份标记：已匹配配置 ownerQQ（${peopleState.ownerQQ}）`);
    }
    const sourceLabel = person.source === 'manual' ? '控制台编辑'
      : (person.source === 'agent' ? '角色记录' : (person.source === 'learned' ? '后台学得' : '自动沉淀'));
    metaLines.push(`来源：${sourceLabel} · 出现次数：${person.seenCount || 0}`);
    if (person.qqNickname) metaLines.push(`QQ 主昵称：${person.qqNickname}`);
    const cards = Object.entries(person.groupCards || {});
    if (cards.length) {
      metaLines.push('见过的各群名片：');
      for (const [gKey, info] of cards) {
        const at = info?.seenAt ? `（${new Date(info.seenAt).toLocaleString()}）` : '';
        metaLines.push(`  - ${gKey}：${info?.card || ''}${at}`);
      }
    } else {
      metaLines.push('见过的各群名片：暂无');
    }
    if (person.lastSeenAt) metaLines.push(`最近活跃：${new Date(person.lastSeenAt).toLocaleString()}`);
    if (person.updatedAt) metaLines.push(`最近更新：${new Date(person.updatedAt).toLocaleString()}`);
  }
  document.getElementById('peopleMeta').textContent = metaLines.length ? metaLines.join('\n') : '暂无记录（保存或收到该 QQ 消息后自动沉淀）';
  renderPeopleMergeOptions(person);
  document.querySelectorAll('#peopleRecords [data-person-index]').forEach(btn => {
    const item = peopleState.items[Number(btn.dataset.personIndex)];
    btn.classList.toggle('active', Boolean(person && item && item.id === person.id));
  });
}
async function refreshPeople(resetOffset = false) {
  if (resetOffset) peopleState.offset = 0;
  const reqId = ++peopleState.request;
  const query = document.getElementById('peopleQuery').value.trim();
  const filter = document.getElementById('peopleFilter').value;
  const params = new URLSearchParams({ offset: String(peopleState.offset), limit: '30' });
  if (query) params.set('q', query);
  if (filter === 'named') params.set('onlyNamed', '1');
  if (filter === 'confirmed') params.set('confirmedOnly', '1');
  const listEl = document.getElementById('peopleRecords');
  const summaryEl = document.getElementById('peopleSummary');
  try {
    const data = await consoleApiResult(`/api/people?${params.toString()}`);
    if (reqId !== peopleState.request) return;
    peopleState.items = Array.isArray(data.items) ? data.items : [];
    peopleState.total = Number(data.total) || 0;
    peopleState.ownerQQ = String(data.ownerQQ || '');
    summaryEl.textContent = `共 ${data.totalAll ?? peopleState.total} 位记录（已记画像 ${data.namedCount ?? 0} · 已确认锁定 ${data.confirmedCount ?? 0}）`;
    listEl.innerHTML = peopleState.items.map((p, index) => {
      const selected = peopleState.selected?.id === p.id;
      const isOwner = peopleState.ownerQQ && (p.userIds || []).includes(peopleState.ownerQQ);
      const badges = [];
      if (isOwner) badges.push('ownerQQ');
      if (p.confirmed) badges.push('已锁定');
      if ((p.userIds || []).length > 1) badges.push(`${p.userIds.length}个号`);
      const subParts = [`QQ: ${(p.userIds || []).join(', ')}`];
      if (p.relation) subParts.push(p.relation);
      if ((p.aliases || []).length) subParts.push(`外号：${p.aliases.slice(0, 4).join('、')}`);
      const cardList = Object.values(p.groupCards || {}).map(c => c?.card).filter(Boolean);
      if (cardList.length) subParts.push(`名片：${cardList.slice(0, 3).join(' / ')}`);
      return `<button type="button" class="knowledge-record${selected ? ' active' : ''}" data-person-index="${index}"><strong>${esc(personDisplayLabel(p))}${badges.length ? ` <span class="meta">[${esc(badges.join(' · '))}]</span>` : ''}</strong><span class="meta">${esc(subParts.join(' · '))}</span></button>`;
    }).join('') || '<p class="meta">暂无人物画像记录。</p>';
    const from = peopleState.total ? peopleState.offset + 1 : 0;
    const to = Math.min(peopleState.total, peopleState.offset + peopleState.items.length);
    document.getElementById('peoplePage').textContent = peopleState.total ? `${from}-${to} / ${peopleState.total}` : '0 / 0';
    document.getElementById('peoplePrevious').disabled = peopleState.offset <= 0;
    document.getElementById('peopleNext').disabled = peopleState.offset + peopleState.items.length >= peopleState.total;
    if (peopleState.selected) {
      const refreshed = peopleState.items.find(p => p.id === peopleState.selected.id);
      if (refreshed) selectPerson(refreshed);
    }
  } catch (error) {
    if (reqId !== peopleState.request) return;
    summaryEl.textContent = `加载人物画像失败：${error.message}`;
    listEl.innerHTML = '';
  }
}
document.getElementById('peopleNew').addEventListener('click', () => selectPerson(null));
document.getElementById('peopleSearch').addEventListener('click', () => refreshPeople(true));
document.getElementById('peopleFilter').addEventListener('change', () => refreshPeople(true));
document.getElementById('peopleQuery').addEventListener('keydown', event => { if (event.key === 'Enter') refreshPeople(true); });
document.getElementById('peopleRecords').addEventListener('click', event => {
  const button = event.target.closest('[data-person-index]');
  if (button) selectPerson(peopleState.items[Number(button.dataset.personIndex)]);
});
document.getElementById('peoplePrevious').addEventListener('click', () => {
  peopleState.offset = Math.max(0, peopleState.offset - 30);
  refreshPeople();
});
document.getElementById('peopleNext').addEventListener('click', () => {
  if (peopleState.offset + peopleState.items.length < peopleState.total) {
    peopleState.offset += 30;
    refreshPeople();
  }
});
document.getElementById('peopleSave').addEventListener('click', async () => {
  const btn = document.getElementById('peopleSave');
  const status = document.getElementById('peopleActionStatus');
  btn.disabled = true;
  status.textContent = '保存中…';
  try {
    const body = {
      id: peopleState.selected?.id || '',
      userIds: document.getElementById('peopleUserIds').value,
      name: document.getElementById('peopleName').value,
      relation: document.getElementById('peopleRelation').value,
      aliases: document.getElementById('peopleAliases').value,
      impression: document.getElementById('peopleImpression').value,
      confirmed: document.getElementById('peopleConfirmed').checked,
    };
    const data = await consoleApiResult('/api/people', 'POST', body);
    selectPerson(data.person);
    status.textContent = '已保存';
    await refreshPeople();
  } catch (error) {
    status.textContent = error.message;
  } finally {
    btn.disabled = false;
  }
});
document.getElementById('peopleDelete').addEventListener('click', async () => {
  const selected = peopleState.selected;
  if (!selected || !confirm(`删除「${personDisplayLabel(selected)}」（QQ: ${(selected.userIds || []).join(', ')}）的人物画像？`)) return;
  const btn = document.getElementById('peopleDelete');
  const status = document.getElementById('peopleActionStatus');
  btn.disabled = true;
  try {
    await consoleApiResult('/api/people/delete', 'POST', { id: selected.id });
    selectPerson(null);
    status.textContent = '已删除';
    await refreshPeople(true);
  } catch (error) {
    status.textContent = error.message;
  } finally {
    btn.disabled = !peopleState.selected;
  }
});
document.getElementById('peopleMergeBtn').addEventListener('click', async () => {
  const target = peopleState.selected;
  const sourceId = document.getElementById('peopleMergeSource').value;
  if (!target || !sourceId) return;
  const source = peopleState.items.find(p => p.id === sourceId);
  if (!confirm(`确定将「${source ? personDisplayLabel(source) : sourceId}」合并到「${personDisplayLabel(target)}」？合并后双方 QQ 号、外号与群名片将归为同一人。`)) return;
  const btn = document.getElementById('peopleMergeBtn');
  const status = document.getElementById('peopleActionStatus');
  btn.disabled = true;
  try {
    const data = await consoleApiResult('/api/people/merge', 'POST', { targetId: target.id, sourceId });
    selectPerson(data.person);
    status.textContent = '已合并为同一人';
    await refreshPeople();
  } catch (error) {
    status.textContent = error.message;
  } finally {
    btn.disabled = false;
  }
});
async function refreshStickerReviews() {
  const box = document.getElementById('stickerReviews');
  try {
    const { reviews } = await consoleApiResult('/api/learning/sticker-reviews');
    const wording = value => esc(value.desc || '无描述') + ' · ' + esc(value.tags.join('、') || '无标签');
    box.innerHTML = reviews.map(r => `<article class="knowledge-record"><img class="sticker-preview" alt="待复检的原图" loading="lazy" src="/api/learning/sticker-reviews/image?id=${encodeURIComponent(r.id)}"><span class="meta">${esc(r.scope === 'account' ? 'QQ 账号收藏' : r.scope)}</span><p>现有：${wording(r.before)}</p><p>建议：${wording(r.after)}</p><div class="row"><button class="small" data-review="${esc(r.id)}" data-accept="yes">采纳</button><button class="small" data-review="${esc(r.id)}" data-accept="no">忽略</button></div></article>`).join('') || '<p class="meta">暂无待确认建议。</p>';
  } catch (error) { box.textContent = error.message; }
  if (takeOverviewTarget('stickers', 'focus') === 'reviews') { box.tabIndex = -1; box.focus(); }
}
document.getElementById('stickerReviews').addEventListener('click', async event => {
  const button = event.target.closest('button[data-review]');
  if (!button) return;
  button.disabled = true;
  const status = document.getElementById('stickerReviewStatus');
  try {
    await consoleApiResult('/api/learning/sticker-reviews', 'POST', { id: button.dataset.review, accept: button.dataset.accept === 'yes' });
    status.textContent = button.dataset.accept === 'yes' ? '已采纳' : '已忽略';
    selectKnowledge('sticker', null);
    await refreshKnowledge('sticker');
    if (document.getElementById('stickerFavorites').closest('details')?.open) await refreshStickerFavorites();
  } catch (error) { status.textContent = error.message; }
  await refreshStickerReviews();
});
async function refreshStickerFavorites(sync = false) {
  const status = document.getElementById('stickerFavoritesStatus');
  try {
    status.textContent = sync ? '正在从 QQ 同步…' : '正在读取缓存…';
    if (sync) await consoleApiResult('/api/stickers/sync', 'POST', {});
    const data = await consoleApiResult('/api/stickers?count=500');
    document.getElementById('stickerFavorites').innerHTML = data.stickers.map(e => `<div class="knowledge-record"><strong>${esc(e.desc || '无 QQ 备注')}</strong><span class="meta">${esc(e.id)}</span></div>`).join('') || '<p class="meta">暂无 QQ 收藏表情。</p>';
    status.textContent = `已显示 ${data.stickers.length} / ${data.total} 张`;
  } catch (error) { status.textContent = error.message; }
}
document.getElementById('stickerFavoritesRefresh').addEventListener('click', () => refreshStickerFavorites());
document.getElementById('stickerFavoritesSync').addEventListener('click', () => refreshStickerFavorites(true));

const marketEl = name => document.getElementById('market' + name);
const marketBase = '/api/learning/market-packs';
let marketPack = null, marketListQuery = '', marketViewRequest = 0;
let marketAnalysisPoll;
let marketItemsPending = false;
function marketStatus(message) { marketEl('Status').textContent = message; }
async function showMarketList(query = '') {
  clearTimeout(marketAnalysisPoll);
  const request = ++marketViewRequest;
  marketPack = null;
  marketListQuery = query;
  marketEl('Browse').hidden = false;
  marketEl('Detail').hidden = true;
  marketEl('ListTitle').textContent = query ? '搜索结果' : '已收录的包';
  const list = marketEl('PackList');
  list.replaceChildren();
  marketStatus(query ? '正在查找商城包…' : '正在读取…');
  try {
    const { packs, unavailable } = await consoleApiResult(marketBase + '?' + new URLSearchParams({ query }));
    if (request !== marketViewRequest) return;
    list.innerHTML = packs.map(p => `<button type="button" data-pack="${esc(p.id)}"><strong>${esc(p.name)}</strong><span class="meta">${esc(p.count)} 张 · ID ${esc(p.id)}${p.installed ? ' · 已收录' : ''}</span></button>`).join('');
    const result = packs.length ? '' : query ? '没有匹配的包，可粘贴商城分享链接或包 ID。' : '还没有手动收录的商城包。';
    marketStatus([result, unavailable ? `${unavailable} 个本机包暂未取得商城资料。` : ''].filter(Boolean).join(' '));
  } catch (error) { if (request === marketViewRequest) marketStatus(error.message); }
}
function renderMarketPack(pack) {
  clearTimeout(marketAnalysisPoll);
  marketPack = pack;
  marketEl('Browse').hidden = true;
  marketEl('Detail').hidden = false;
  marketEl('PackTitle').textContent = pack.name;
  marketEl('PackMeta').textContent = `ID ${pack.id} · ${pack.items.length} 张 · ${pack.installed ? '已收录' : '收录前预览'}`;
  if (pack.installed) {
    void consoleApiResult(marketBase + '/availability?' + new URLSearchParams({id: pack.id})).then(({native}) => {
      if (marketPack === pack && native) marketEl('PackMeta').textContent += ` · QQ 原生可发 ${native.available}/${native.total} 张`;
    }).catch(() => {
      if (marketPack === pack) marketEl('PackMeta').textContent += ' · 暂时无法查询 QQ 发送状态';
    });
  }
  const action = marketEl('PackAction');
  action.className = pack.installed ? 'small danger' : 'primary';
  action.textContent = pack.installed ? '移除整包' : '收录整包';
  action.disabled = false;
  renderMarketItems(pack);
  renderMarketAnalysis(pack);
}
function marketAnalysisError(message = '') {
  const error = marketEl('AnalysisError');
  error.textContent = message;
  error.hidden = !message;
}
function renderMarketAnalysis(pack) {
  const status = pack.analysis?.status || 'idle';
  const busy = status === 'running' || status === 'queued';
  const analyze = marketEl('Analyze');
  analyze.hidden = !pack.installed;
  analyze.disabled = busy;
  analyze.textContent = ({ queued: '等待分析', running: '正在分析', complete: '重新分析整包', failed: '重试整包分析' })[status] || '分析整包';
  const messages = { idle: '尚未分析', queued: '整包分析已排队', running: '模型正在对照整包画面和商城释义', complete: `已完成整包分析，共 ${pack.items.length} 张`, failed: '整包分析失败' };
  marketEl('AnalysisStatus').textContent = pack.installed ? messages[status] : '收录后会自动分析整包。';
  marketEl('AnalysisProgress').hidden = !busy;
  marketAnalysisError(status === 'failed' ? pack.analysis.error : '');
  if (busy) watchMarketAnalysis(pack);
}
function renderMarketItems(pack) {
  marketItemsPending = false;
  marketEl('PackItems').innerHTML = pack.items.map((item, i) => {
    const image = marketBase + '/image?' + new URLSearchParams({ id: pack.id, face: item.faceId });
    return `<article class="market-item" data-item="${i}"><img loading="lazy" src="${esc(image)}" alt="${esc(item.name || item.desc)}"><strong>${esc(item.name)}</strong>
      ${item.originalTags?.length ? `<p class="meta">商城关键词 · ${esc(item.originalTags.join('、'))}</p>` : ''}
      <p><span class="meta">注解 </span><span class="market-note">${esc(item.desc)}</span></p><p class="market-tags meta">${esc(item.tags.join(' · '))}</p>
      ${item.usage ? `<p><span class="meta">用法 </span>${esc(item.usage)}</p>` : ''}
      ${item.marketNoteEdited && item.marketInterpretation?.desc && item.marketInterpretation.desc !== item.desc ? `<p class="meta">模型初注 · ${esc(item.marketInterpretation.desc)}</p>` : ''}
      ${pack.installed ? '<button type="button" class="small" data-edit-note>编辑注解</button>' : ''}</article>`;
  }).join('');
}
function updateMarketAnalysis(pack, latest) {
  if (pack.installed !== latest.installed) { renderMarketPack(latest); return; }
  pack.analysis = latest.analysis;
  if (latest.analysis?.status === 'complete') {
    pack.items = latest.items;
    // Let open note editors finish before replacing their cards.
    if (marketEl('PackItems').querySelector('form')) marketItemsPending = true;
    else renderMarketItems(pack);
  }
  renderMarketAnalysis(pack);
}
function watchMarketAnalysis(pack) {
  clearTimeout(marketAnalysisPoll);
  marketAnalysisPoll = setTimeout(async () => {
    if (marketPack !== pack || currentConsolePage !== 'market-stickers') return;
    try {
      const { pack: latest } = await consoleApiResult(marketBase + '/detail?id=' + encodeURIComponent(pack.id));
      if (marketPack !== pack || currentConsolePage !== 'market-stickers') return;
      updateMarketAnalysis(pack, latest);
    } catch (error) { if (marketPack === pack) { marketAnalysisError('读取分析状态失败：' + error.message); watchMarketAnalysis(pack); } }
  }, 3000);
}
marketEl('Analyze').addEventListener('click', async () => {
  const pack = marketPack;
  if (!pack?.installed) return;
  marketEl('Analyze').disabled = true;
  try {
    const result = await consoleApiResult(marketBase + '/analyze', 'POST', { id: pack.id });
    if (pack === marketPack) { updateMarketAnalysis(pack, result.pack); marketStatus(''); }
  } catch (error) {
    if (pack === marketPack) { marketEl('Analyze').disabled = false; marketAnalysisError('提交整包分析失败：' + error.message); }
  }
});
marketEl('SearchForm').addEventListener('submit', event => {
  event.preventDefault();
  void showMarketList(marketEl('Query').value.trim());
});
marketEl('ShowInstalled').addEventListener('click', () => { marketEl('Query').value = ''; void showMarketList(); });
marketEl('Back').addEventListener('click', () => void showMarketList(marketListQuery));
marketEl('PackList').addEventListener('click', async event => {
  const button = event.target.closest('button[data-pack]');
  if (!button) return;
  const request = ++marketViewRequest;
  marketStatus('正在读取整包…');
  try {
    const { pack } = await consoleApiResult(marketBase + '/detail?id=' + encodeURIComponent(button.dataset.pack));
    if (request === marketViewRequest) { renderMarketPack(pack); marketStatus(''); marketEl('Back').focus(); }
  } catch (error) { if (request === marketViewRequest) marketStatus(error.message); }
});
marketEl('PackAction').addEventListener('click', async () => {
  const pack = marketPack;
  if (!pack || (pack.installed && !confirm(`移除「${pack.name}」以及这包表情的本地注解？`))) return;
  const request = ++marketViewRequest;
  marketEl('PackAction').disabled = true;
  marketStatus(pack.installed ? '正在移除…' : '正在保存整包原图…');
  try {
    const result = await consoleApiResult(marketBase + (pack.installed ? '/remove' : '/install'), 'POST', { id: pack.id });
    if (request !== marketViewRequest) return;
    if (pack.installed) await showMarketList(marketListQuery);
    else { renderMarketPack(result.pack); marketStatus('已收录整包，可以逐张编辑注解。'); }
  } catch (error) { if (request === marketViewRequest) { marketStatus(error.message); marketEl('PackAction').disabled = false; } }
});
marketEl('PackItems').addEventListener('click', event => {
  const button = event.target.closest('[data-edit-note]');
  if (!button) return;
  const card = button.closest('[data-item]'), pack = marketPack, item = pack.items[Number(card.dataset.item)];
  const form = document.createElement('form');
  form.innerHTML = `<label>注解<textarea required maxlength="200">${esc(item.desc)}</textarea></label><label>标签<input value="${esc(item.tags.join('、'))}"></label><div class="row"><button class="small primary">保存</button><button type="button" class="small">取消</button></div>`;
  button.hidden = true;
  card.append(form);
  form.querySelector('textarea').focus();
  const close = () => {
    form.remove();
    button.hidden = false;
    if (marketItemsPending && !marketEl('PackItems').querySelector('form')) {
      renderMarketItems(pack);
      marketEl('PackItems').querySelector(`[data-item="${card.dataset.item}"] [data-edit-note]`)?.focus();
    } else button.focus();
  };
  form.querySelector('[type="button"]').onclick = close;
  form.onsubmit = async e => {
    e.preventDefault();
    const submit = form.querySelector('button');
    submit.disabled = true;
    try {
      const { entry } = await consoleApiResult('/api/learning/stickers', 'POST', { id: item.id, originalScope: 'global',
        desc: form.querySelector('textarea').value, tags: form.querySelector('input').value.split(/[,，、\n]/).map(t => t.trim()).filter(Boolean) });
      if (pack !== marketPack) return;
      Object.assign(pack.items.find(current => current.id === item.id), entry);
      card.querySelector('.market-note').textContent = entry.desc;
      card.querySelector('.market-tags').textContent = entry.tags.join(' · ');
      close(); marketStatus('注解已保存。');
    } catch (error) { if (marketPack === pack) marketStatus(error.message); }
    finally { submit.disabled = false; }
  };
});

const consolePages = {
  overview: '运行总览', sessions: '主会话', persona: '人格与提示词', model: '模型设置', providers: '供应商与模型', decision: '决策模型',
  'social-v2': 'QQ 消息', people: '人物画像', 'qq-settings': '提醒与发送',
  memory: '长期记忆', 'memory-organizer': '整理任务', 'memory-settings': '记忆服务设置',
  learning: '后台学习', slang: '黑话记录', stickers: '聊天表情', 'market-stickers': '商城表情',
  usage: '令牌与花费', operations: '日志与反馈', maintenance: '诊断与维护', access: '访问设置',
};
let memoryHits = [];
let memoryBrowseMode = false;
const MEMORY_RESULTS_PAGE_SIZE = 10;
let memoryResultsPageIndex = 0;
let memoryBrowseCursors = [''];
let memoryBrowsePageIndex = 0;
let memoryBrowseNextCursor = '';
let memoryBrowseTotal = 0;
function resetMemoryBrowsePaging() {
  memoryResultsPageIndex = 0;
  memoryBrowseCursors = [''];
  memoryBrowsePageIndex = 0;
  memoryBrowseNextCursor = '';
  memoryBrowseTotal = 0;
  const container = document.getElementById('memoryPageControls');
  const previous = document.getElementById('memoryPreviousPage');
  const next = document.getElementById('memoryNextPage');
  if (container) container.hidden = true;
  if (previous) previous.disabled = false;
  if (next) next.disabled = false;
}
function memoryDateInput(value) {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 16);
}
function memoryListInput(value) {
  return Array.isArray(value) ? value.map(String).join(', ') : '';
}
function memoryListParse(value) {
  return String(value || '').split(/[\n,，]/).map(item => item.trim()).filter(Boolean).slice(0, 20);
}
async function refreshMemoryStatus() {
  const statusElements = [
    document.getElementById('memoryStatus'),
    document.getElementById('memorySettingsGatewayStatus')
  ].filter(Boolean);
  try {
    const response = await api('/api/memory/status');
    const memory = response.memory || {};
    const serviceButton = document.getElementById('memoryServiceStart');
    serviceButton.disabled = !memory.serviceInstalled;
    serviceButton.title = memory.serviceInstalled ? '' : '先在仓库根目录运行 scripts/a-memorix.ps1 setup';
    let message = '';
    if (!memory.serviceInstalled) message = '尚未安装本机 A_Memorix。先运行 scripts/a-memorix.ps1 setup，再回来启用长期记忆。';
    else if (!memory.gatewayReachable) message = `A_Memorix Gateway 未连接${memory.gatewayHealthError ? `（${memory.gatewayHealthError}）` : ''}。可点击“启动 A_Memorix”。`;
    else if (!memory.enabled) message = `A_Memorix Gateway 正常 · 长期记忆尚未启用 · namespace ${memory.namespace}`;
    else if (!memory.configured) message = `Gateway 正常，但桥接长期记忆配置不完整：${memory.error || '检查 namespace API Key'}`;
    else message = `长期记忆已启用 · Gateway 正常 · namespace ${memory.namespace} · ${memory.baseUrl}`;
    const className = `meta ${memory.serviceInstalled && memory.gatewayReachable && (!memory.enabled || memory.configured) ? 'ok' : 'err'}`;
    for (const status of statusElements) {
      status.textContent = message;
      status.className = className;
    }
  } catch (error) {
    for (const status of statusElements) {
      status.textContent = `读取状态失败：${error.message || '未知错误'}`;
      status.className = 'meta err';
    }
  }
}
let memoryOrganizerData = null;
let memoryOrganizerPollTimer = null;
let memoryOrganizerLoading = false;
const MEMORY_ORGANIZER_PAGE_SIZE = 10;
let memoryOrganizerPageIndex = 0;
const memoryOrganizerDisclosureState = new Map();
function memoryOrganizerTimestamp(value) {
  const timestamp = typeof value === 'number' ? value : Date.parse(String(value ?? ''));
  return Number.isFinite(timestamp) && timestamp > 0 ? new Date(timestamp).toLocaleString() : '时间未知';
}
function scheduleMemoryOrganizerRefresh() {
  clearTimeout(memoryOrganizerPollTimer);
  memoryOrganizerPollTimer = null;
  if (document.hidden || currentConsolePage !== 'memory-organizer' || !memoryOrganizerData) return;
  const running = (memoryOrganizerData.jobs || []).some(job => ['queued', 'reading', 'organizing', 'writing'].includes(job.status));
  if (running || memoryOrganizerData.curator?.busy) memoryOrganizerPollTimer = setTimeout(() => refreshMemoryOrganizer({ silent: true }), 5000);
}
function renderMemoryOrganizerSessions() {
  const select = document.getElementById('memoryOrganizerSession');
  const previous = select.value;
  const sessions = Array.isArray(memoryOrganizerData?.sessions) ? memoryOrganizerData.sessions : [];
  select.replaceChildren();
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = sessions.length ? '选择要整理的 DSH 会话' : '没有可整理的历史会话';
  select.appendChild(placeholder);
  for (const session of sessions) {
    const option = document.createElement('option');
    option.value = session.sessionId;
    const title = session.title || '未命名会话';
    const cursor = Number.isSafeInteger(session.lastProcessedSeq) ? session.lastProcessedSeq : -1;
    const scheduled = Number.isSafeInteger(session.lastScheduledSeq) ? session.lastScheduledSeq : cursor;
    const asOf = Number.isSafeInteger(session.asOfSeq) ? session.asOfSeq : -1;
    const remaining = Math.max(0, asOf - scheduled);
    const kind = session.current ? '当前全局数字角色' : session.globalCompanionSource ? '全局数字角色历史会话' : session.origin === 'subagent' ? '子会话' : session.running ? '运行中' : '其他会话';
    const shortId = session.sessionId.replace(/^session-/, '').slice(0, 8);
    option.textContent = `${kind} · ${memoryOrganizerTimestamp(session.updatedAt)} · ${title} · ${shortId} · ${remaining ? `待整理至 seq ${asOf}` : '当前无新范围'}`;
    option.disabled = remaining <= 0;
    select.appendChild(option);
  }
  if (sessions.some(session => session.sessionId === previous && session.asOfSeq > session.lastScheduledSeq)) select.value = previous;
  else if (sessions.some(session => session.current && session.asOfSeq > session.lastScheduledSeq)) select.value = sessions.find(session => session.current && session.asOfSeq > session.lastScheduledSeq).sessionId;
  renderMemoryOrganizerSessionInfo();
}
function renderMemoryOrganizerSessionInfo() {
  const select = document.getElementById('memoryOrganizerSession');
  const selected = (memoryOrganizerData?.sessions || []).find(session => session.sessionId === select.value);
  const info = document.getElementById('memoryOrganizerSessionInfo');
  const start = document.getElementById('memoryOrganizerStart');
  if (!selected) {
    info.textContent = memoryOrganizerData?.sessionError
      ? `读取 DSH 会话列表失败：${memoryOrganizerData.sessionError}`
      : '请选择有未整理范围的 DSH 会话；手动整理从已排队的范围之后处理到点击时的日志末尾。';
    info.className = `meta ${memoryOrganizerData?.sessionError ? 'err' : ''}`;
    start.disabled = true;
    return;
  }
  const cursor = Number.isSafeInteger(selected.lastProcessedSeq) ? selected.lastProcessedSeq : -1;
  const scheduled = Number.isSafeInteger(selected.lastScheduledSeq) ? selected.lastScheduledSeq : cursor;
  const asOf = Number.isSafeInteger(selected.asOfSeq) ? selected.asOfSeq : -1;
  const remaining = Math.max(0, asOf - scheduled);
  const kind = selected.current ? '当前全局数字角色' : selected.globalCompanionSource ? '全局数字角色历史会话' : selected.origin === 'subagent' ? `子会话${selected.parentSessionId ? `（父会话 ${selected.parentSessionId}）` : ''}` : selected.running ? 'DSH 正在运行' : '普通 DSH 会话';
  const cwd = selected.cwd ? ` · 工作目录 ${selected.cwd}` : '';
  const organizer = memoryOrganizerData || {};
  const unavailable = !remaining ? '当前没有未排队的整理范围'
    : organizer.enabled !== true ? '独立整理已关闭'
      : organizer.memoryConfigured !== true ? '长期记忆尚未配置'
        : organizer.dshReady !== true ? 'DSH 尚未就绪' : '';
  info.textContent = `${kind} · ${selected.title || '未命名会话'} · 会话时间 ${memoryOrganizerTimestamp(selected.updatedAt)} · Session ${selected.sessionId}${cwd} · 已完成至 seq ${cursor} · 已排队至 seq ${scheduled} · 日志末尾 seq ${asOf}${unavailable ? ` · 无法启动：${unavailable}` : ''}`;
  info.className = `meta ${unavailable ? 'err' : ''}`;
  start.disabled = Boolean(unavailable);
}
function renderMemoryOrganizerJobs() {
  const box = document.getElementById('memoryOrganizerJobs');
  const jobs = Array.isArray(memoryOrganizerData?.jobs) ? [...memoryOrganizerData.jobs] : [];
  jobs.sort((a, b) => Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0));
  box.replaceChildren();
  const controls = document.getElementById('memoryOrganizerPageControls');
  const previous = document.getElementById('memoryOrganizerPreviousPage');
  const next = document.getElementById('memoryOrganizerNextPage');
  const label = document.getElementById('memoryOrganizerPageLabel');
  if (!jobs.length) {
    memoryOrganizerPageIndex = 0;
    if (controls) controls.hidden = true;
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const strong = document.createElement('strong');
    strong.textContent = '尚无整理任务';
    const detail = document.createElement('p');
    detail.textContent = '主会话每天首次成功休息后会自动创建任务；也可以选择历史会话开始整理。';
    empty.append(strong, detail);
    box.appendChild(empty);
    return;
  }
  const pageCount = Math.ceil(jobs.length / MEMORY_ORGANIZER_PAGE_SIZE);
  const selectedJob = takeOverviewTarget('memory-organizer', 'job');
  const selectedIndex = selectedJob ? jobs.findIndex(job => job.jobId === selectedJob) : -1;
  if (selectedIndex >= 0) {
    memoryOrganizerPageIndex = Math.floor(selectedIndex / MEMORY_ORGANIZER_PAGE_SIZE);
    memoryOrganizerDisclosureState.set(selectedJob, true);
  }
  const jobIds = new Set(jobs.map(job => job.jobId));
  for (const jobId of memoryOrganizerDisclosureState.keys()) if (!jobIds.has(jobId)) memoryOrganizerDisclosureState.delete(jobId);
  memoryOrganizerPageIndex = Math.min(memoryOrganizerPageIndex, pageCount - 1);
  const startIndex = memoryOrganizerPageIndex * MEMORY_ORGANIZER_PAGE_SIZE;
  const visibleJobs = jobs.slice(startIndex, startIndex + MEMORY_ORGANIZER_PAGE_SIZE);
  if (controls) controls.hidden = pageCount <= 1;
  if (previous) previous.disabled = memoryOrganizerPageIndex <= 0;
  if (next) next.disabled = memoryOrganizerPageIndex >= pageCount - 1;
  if (label) label.textContent = `第 ${memoryOrganizerPageIndex + 1}/${pageCount} 页 · 显示 ${startIndex + 1}–${Math.min(startIndex + visibleJobs.length, jobs.length)} / ${jobs.length} 个任务`;
  const labels = { queued: '排队中', reading: '读取中', organizing: '整理中', writing: '写入中', completed: '已完成', failed: '失败' };
  for (const job of visibleJobs) {
    const card = document.createElement('details');
    card.className = 'memory-organizer-job';
    const defaultOpen = ['queued', 'reading', 'organizing', 'writing', 'failed'].includes(job.status);
    card.open = memoryOrganizerDisclosureState.has(job.jobId)
      ? memoryOrganizerDisclosureState.get(job.jobId)
      : defaultOpen;
    card.addEventListener('toggle', () => memoryOrganizerDisclosureState.set(job.jobId, card.open));
    const header = document.createElement('div');
    header.className = 'memory-organizer-job-head';
    const summary = document.createElement('summary');
    summary.className = 'memory-organizer-job-summary';
    const title = document.createElement('strong');
    title.textContent = job.kind === 'manual' ? '手动整理' : '每日休息整理';
    const badge = document.createElement('span');
    badge.className = `memory-organizer-badge ${job.status === 'failed' ? 'err' : job.status === 'completed' ? 'ok' : ''}`;
    badge.textContent = labels[job.status] || job.status || '未知';
    header.append(title, badge);
    const isGlobalSource = job.sourceSessionGlobal === true || job.kind === 'rest';
    const sourceTitle = job.sourceSessionTitle || (job.sourceSessionCurrent ? '当前全局数字角色' : isGlobalSource ? '已结束的全局数字角色会话' : '未命名会话');
    const summaryInfo = document.createElement('span');
    summaryInfo.className = 'meta memory-organizer-job-summary-info';
    summaryInfo.textContent = `${sourceTitle} · ${memoryOrganizerTimestamp(job.createdAt)} · seq ${Number(job.fromSeq) + 1}–${job.throughSeq}`;
    summary.append(header, summaryInfo);
    const body = document.createElement('div');
    body.className = 'memory-organizer-job-body';
    const range = document.createElement('p');
    range.className = 'meta memory-organizer-job-range';
    const sourceKind = job.sourceSessionCurrent ? '当前全局数字角色来源' : isGlobalSource ? '全局数字角色历史来源' : 'DSH 来源会话';
    const sourceCwd = job.sourceSessionCwd ? ` · 工作目录 ${job.sourceSessionCwd}` : '';
    range.textContent = `${sourceKind}「${sourceTitle}」· 会话时间 ${memoryOrganizerTimestamp(job.sourceSessionUpdatedAt)} · Session ${job.sourceSessionId} · 事件 seq ${Number(job.fromSeq) + 1}–${job.throughSeq}${sourceCwd}`;
    const progress = document.createElement('p');
    progress.className = 'memory-organizer-job-progress';
    const progressData = job.progress || {};
    const completed = Number.isSafeInteger(progressData.completed) ? progressData.completed : 0;
    const total = Number.isSafeInteger(progressData.total) ? progressData.total : null;
    progress.textContent = `${progressData.stage || labels[job.status] || job.status || '处理中'}${total !== null ? ` · ${completed}/${total} 段` : ''}`;
    const organizerLine = document.createElement('p');
    organizerLine.className = 'meta memory-organizer-job-target';
    const organizerSessions = Array.isArray(job.organizerSessions) ? job.organizerSessions : [];
    const directReceipts = Object.values(job.chunkReceipts || {}).filter(r => r && r.mode === 'provider');
    const directModelLabel = job.modelSelection?.provider && job.modelSelection?.model
      ? `${job.modelSelection.provider}/${job.modelSelection.model}`
      : '桥接供应商';
    if (organizerSessions.length) {
      const directNote = directReceipts.length ? `；桥接直调已完成 ${directReceipts.length} 段` : '';
      organizerLine.textContent = `整理目标会话：${organizerSessions.map(session => `${session.title || '未命名整理会话'} · ${memoryOrganizerTimestamp(session.updatedAt)} · ${session.sessionId}`).join('；')}${directNote}`;
    } else if (job.organizerSessionId) {
      const directNote = directReceipts.length ? `；桥接直调已完成 ${directReceipts.length} 段` : '';
      organizerLine.textContent = `整理目标会话：${job.organizerSessionId}${directNote}`;
    } else if (directReceipts.length) {
      organizerLine.textContent = `执行方式：桥接直调（${directModelLabel} · 不创建 DSH 后台会话）`;
    } else {
      organizerLine.textContent = '整理目标会话：尚未创建';
    }
    body.append(range, organizerLine, progress);
    if (total > 0) {
      const bar = document.createElement('progress');
      bar.className = 'memory-organizer-progressbar';
      bar.max = total;
      bar.value = Math.min(total, completed);
      bar.setAttribute('aria-label', '整理分段进度');
      body.appendChild(bar);
    }
    if (job.status === 'failed' && job.error) {
      const error = document.createElement('p');
      error.className = 'meta err memory-organizer-job-error';
      error.textContent = job.error;
      body.appendChild(error);
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'small';
      retry.textContent = '重试';
      retry.addEventListener('click', () => retryMemoryOrganizerJob(job.jobId, retry));
      body.appendChild(retry);
    }
    if (job.status === 'completed' && job.result) {
      const result = document.createElement('p');
      result.className = 'meta';
      result.textContent = job.result.noChange
        ? '本段没有发现需要新增或更新的记忆。'
        : `已确认 ${Number(job.result.newMemories) || 0} 条新记忆，调用记忆写入 ${Number(job.result.memoryWrites) || 0} 次。`;
      body.appendChild(result);
    }
    const updated = document.createElement('p');
    updated.className = 'meta memory-organizer-job-updated';
    updated.textContent = `任务创建于 ${memoryOrganizerTimestamp(job.createdAt)} · 最近更新于 ${memoryOrganizerTimestamp(job.updatedAt)}`;
    body.appendChild(updated);
    card.append(summary, body);
    box.appendChild(card);
    if (job.jobId === selectedJob) summary.focus();
  }
}
const curatorLabels = { keep:'保留原样', merge:'合并重复', timeline:'整理变化', insight:'提炼经验' };
let curatorActionBusy = false;
function renderCurator(view) {
  const pause = document.getElementById('curatorPause');
  const prune = document.getElementById('curatorPrune');
  const status = document.getElementById('curatorStatus');
  const recent = document.getElementById('curatorRecent');
  pause.disabled = !view || view.unavailable || curatorActionBusy;
  prune.disabled = !view || view.unavailable || view.busy || curatorActionBusy;
  pause.textContent = view?.paused ? '继续回顾' : '暂停回顾';
  if (!view || view.unavailable) { status.textContent = view?.error || '回顾服务尚不可用'; recent.replaceChildren(); return; }
  const phase = view.paused ? (view.busy ? '当前组结束后暂停' : '已暂停') : view.busy ? '回顾中' : '等待下次检查';
  status.textContent = [phase, '已扫描 ' + view.inventory + ' 条', '已审阅 ' + view.reviewed + ' 组',
    '本轮待处理 ' + view.remaining + ' 组', view.retryGroups ? '下轮重试 ' + view.retryGroups + ' 组' : '', view.error].filter(Boolean).join(' · ');
  recent.replaceChildren();
  if (!view.recent?.length) recent.textContent = '尚无回顾决定。';
  for (const entry of view.recent || []) {
    const card = document.createElement('article');
    const title = document.createElement('strong');
    title.textContent = (curatorLabels[entry.action] || '处理中') + ' · ' + new Date(entry.at).toLocaleString();
    const reason = document.createElement('p');
    reason.textContent = entry.reason || '';
    const evidence = document.createElement('small');
    evidence.textContent = '依据 ' + entry.sources.join('、');
    card.append(title, reason);
    if (entry.content) { const body = document.createElement('p'); body.textContent = entry.content; card.append(body); }
    card.append(evidence);
    if (entry.status === 'applied') {
      const undo = document.createElement('button');
      undo.type = 'button'; undo.className = 'small'; undo.textContent = '撤销此次整理';
      undo.disabled = view.busy || curatorActionBusy;
      undo.addEventListener('click', () => changeCurator('undo', entry.id));
      card.append(undo);
    } else if (entry.status !== 'keep') {
      const note = document.createElement('small');
      note.textContent = ({undone:'已撤销', stale:'原文已变化，已跳过', pending:'待写入', undoing:'撤销中', conflict:'写入回执有冲突，已跳过'})[entry.status] || '';
      card.append(note);
    }
    recent.append(card);
  }
}
async function changeCurator(action, id) {
  if (curatorActionBusy) return;
  if (action === 'undo' && !confirm('撤销这次回顾生成的记录？已减量删除的原记忆将尝试自动恢复。')) return;
  if (action === 'prune_superseded' && !confirm('确认清理库中已被合并、时间线整合或取代的旧原文？仅在核实新整合记录仍在库内时删除旧原文。')) return;
  curatorActionBusy = true;
  const status = document.getElementById('curatorActionStatus');
  try {
    renderCurator(memoryOrganizerData?.curator);
    const response = await api('/api/memory/curator', 'POST', {action,id});
    if (!response.ok) throw Error(response.error || '操作失败');
    memoryOrganizerData.curator = response.curator;
    status.textContent = response.pruned
      ? `已清理 ${response.pruned.removed} 条旧原文（候选 ${response.pruned.candidates} / 共扫描 ${response.pruned.scanned} 条）`
      : '已更新';
    scheduleMemoryOrganizerRefresh();
  } catch (error) { status.textContent = error.message; }
  finally { curatorActionBusy = false; renderCurator(memoryOrganizerData?.curator); }
}
document.getElementById('curatorPause').addEventListener('click', () => changeCurator(memoryOrganizerData?.curator?.paused ? 'resume' : 'pause'));
document.getElementById('curatorPrune').addEventListener('click', () => changeCurator('prune_superseded'));
async function refreshMemoryOrganizer({ silent = false } = {}) {
  if (memoryOrganizerLoading) return;
  memoryOrganizerLoading = true;
  const status = document.getElementById('memoryOrganizerStatus');
  if (!silent) { status.textContent = '正在读取整理队列…'; status.className = 'meta'; }
  try {
    const response = await api('/api/memory/organizer');
    if (!response.ok) throw new Error(response.error || '读取整理状态失败');
    memoryOrganizerData = response.organizer || {};
    const organizer = memoryOrganizerData;
    renderCurator(organizer.curator);
    const active = organizer.jobs?.filter(job => ['queued', 'reading', 'organizing', 'writing'].includes(job.status)).length || 0;
    const cleanupIds = new Set([
      ...Object.values(organizer.sessionsByDay || {}),
      ...(organizer.jobs || []).flatMap(job => [job.organizerSessionId, ...(job.organizerSessions || []).map(session => session.sessionId)])
    ].filter(Boolean));
    const cleanupButton = document.getElementById('memoryOrganizerCleanup');
    cleanupButton.disabled = cleanupIds.size === 0 || organizer.dshReady !== true || organizer.cleanupBusy === true;
    let message = !organizer.enabled ? '独立整理已在配置中关闭'
      : !organizer.memoryConfigured ? '等待长期记忆 Gateway 完成配置'
        : !organizer.dshReady ? '等待 DSH 就绪'
          : `独立整理已启用 · ${active ? `${active} 个任务处理中` : '当前没有处理中任务'} · 时区 ${organizer.timeZone || 'UTC'}`;
    status.textContent = message;
    status.className = `meta ${organizer.enabled && organizer.memoryConfigured && organizer.dshReady ? 'ok' : 'err'}`;
    renderMemoryOrganizerSessions();
    renderMemoryOrganizerJobs();
    scheduleMemoryOrganizerRefresh();
  } catch (error) {
    status.textContent = `读取整理队列失败：${error.message || '未知错误'}`;
    status.className = 'meta err';
    clearTimeout(memoryOrganizerPollTimer);
    memoryOrganizerPollTimer = null;
  } finally { memoryOrganizerLoading = false; }
}
async function startMemoryOrganizer() {
  const button = document.getElementById('memoryOrganizerStart');
  const status = document.getElementById('memoryOrganizerActionStatus');
  const sessionId = document.getElementById('memoryOrganizerSession').value;
  if (!sessionId) { status.textContent = '请先选择一个 DSH 会话。'; status.className = 'meta err'; return; }
  button.disabled = true;
  status.textContent = '正在创建历史整理任务…';
  status.className = 'meta';
  try {
    const response = await api('/api/memory/organizer', 'POST', { action: 'start', sessionId });
    if (!response.ok) throw new Error(response.error || '创建整理任务失败');
    status.textContent = `整理任务已排队：事件 seq ${Number(response.fromSeq) + 1}–${response.throughSeq}`;
    status.className = 'meta ok';
    await refreshMemoryOrganizer();
  } catch (error) {
    status.textContent = error.message || '创建整理任务失败';
    status.className = 'meta err';
  } finally { renderMemoryOrganizerSessionInfo(); }
}
async function cleanupMemoryOrganizerSessions() {
  const button = document.getElementById('memoryOrganizerCleanup');
  const status = document.getElementById('memoryOrganizerActionStatus');
  button.disabled = true;
  status.textContent = '正在清理已完成的整理会话…';
  status.className = 'meta';
  try {
    const response = await api('/api/memory/organizer', 'POST', { action: 'cleanup' });
    if (!response.ok) throw new Error(response.error || '清理整理会话失败');
    const archived = Array.isArray(response.archived) ? response.archived.length : 0;
    const alreadyArchived = Array.isArray(response.alreadyArchived) ? response.alreadyArchived.length : 0;
    const skipped = Array.isArray(response.skipped) ? response.skipped : [];
    const failed = Array.isArray(response.failed) ? response.failed : [];
    const reasons = new Map();
    for (const item of skipped) reasons.set(item.reason || '其他原因', (reasons.get(item.reason || '其他原因') || 0) + 1);
    const skippedText = [...reasons].map(([reason, count]) => `${reason} ${count}`).join('、');
    const parts = [`已归档 ${archived} 个整理会话`];
    if (alreadyArchived) parts.push(`已有 ${alreadyArchived} 个归档`);
    if (skipped.length) parts.push(`跳过 ${skipped.length} 个（${skippedText}）`);
    if (failed.length) parts.push(`失败 ${failed.length} 个：${failed[0].error || '未知错误'}`);
    parts.push('会话日志保留');
    status.textContent = parts.join('；');
    status.className = `meta ${failed.length ? 'err' : 'ok'}`;
  } catch (error) {
    status.textContent = error.message || '清理整理会话失败';
    status.className = 'meta err';
  } finally {
    await refreshMemoryOrganizer({ silent: true });
  }
}
async function retryMemoryOrganizerJob(jobId, button) {
  const status = document.getElementById('memoryOrganizerActionStatus');
  button.disabled = true;
  status.textContent = '正在重新排队…';
  status.className = 'meta';
  try {
    const response = await api('/api/memory/organizer', 'POST', { action: 'retry', jobId });
    if (!response.ok) throw new Error(response.error || '重试失败');
    status.textContent = '任务已重新排队。';
    status.className = 'meta ok';
    await refreshMemoryOrganizer();
  } catch (error) {
    status.textContent = error.message || '重试失败';
    status.className = 'meta err';
    button.disabled = false;
  }
}
async function refreshMemorySettings() {
  const status = document.getElementById('memorySettingsStatus');
  try {
    const [settingsResponse, providerResponse] = await Promise.all([
      api('/api/memory/settings'), api('/api/memory/providers')
    ]);
    if (!settingsResponse.ok) throw new Error(settingsResponse.error || '无法读取长期记忆设置');
    if (!providerResponse.ok) throw new Error(providerResponse.error || '无法读取 Provider 设置');
    const settings = settingsResponse.settings || {};
    document.getElementById('memoryEnabled').checked = settings.enabled === true;
    document.getElementById('memoryBaseUrl').value = settings.baseUrl || '';
    document.getElementById('memoryNamespace').value = settings.namespace || '';
    document.getElementById('memoryTimeoutSeconds').value = Math.round(Number(settings.timeoutMs || 45000) / 1000);
    document.getElementById('memoryBootstrapLimit').value = Number(settings.bootstrapLimit || 6);
    document.getElementById('memoryBootstrapMaxChars').value = Number(settings.bootstrapMaxChars || 2500);
    document.getElementById('memoryApiKey').value = '';
    document.getElementById('memoryClearApiKey').checked = false;
    status.textContent = settings.apiKeyConfigured ? 'namespace API Key 已保存（不回显）' : '尚未保存 namespace API Key';
    status.className = `meta ${settings.apiKeyConfigured ? 'ok' : 'err'}`;

    const providers = providerResponse.providers || {};
    const embedding = providers.embedding || {};
    const llm = providers.llm || {};
    document.getElementById('memoryEmbeddingEndpoint').value = embedding.endpoint || '';
    document.getElementById('memoryEmbeddingModel').value = embedding.model || '';
    document.getElementById('memoryEmbeddingDimension').value = Number(embedding.dimension || 1024);
    document.getElementById('memoryEmbeddingKey').value = '';
    document.getElementById('memoryEmbeddingClearKey').checked = false;
    document.getElementById('memoryEmbeddingStatus').textContent = embedding.configured
      ? `设置已保存 · ${embedding.model} · API Key ${embedding.apiKeyConfigured ? '已保存' : '未设置'}；连通性尚未探测`
      : `未配置 · API Key ${embedding.apiKeyConfigured ? '已保存' : '未设置'}`;
    document.getElementById('memoryEmbeddingStatus').className = 'meta';
    document.getElementById('memoryLlmEndpoint').value = llm.endpoint || '';
    document.getElementById('memoryLlmModel').value = llm.model || '';
    document.getElementById('memoryLlmMaxTokens').value = Number(llm.maxTokens || 8192);
    document.getElementById('memoryLlmTemperature').value = Number(llm.temperature || 0);
    document.getElementById('memoryLlmKey').value = '';
    document.getElementById('memoryLlmClearKey').checked = false;
    document.getElementById('memoryLlmStatus').textContent = llm.configured
      ? `设置已保存 · ${llm.model} · API Key ${llm.apiKeyConfigured ? '已保存' : '未设置'}；连通性尚未探测`
      : `未配置 · API Key ${llm.apiKeyConfigured ? '已保存' : '未设置'}`;
    document.getElementById('memoryLlmStatus').className = 'meta';
  } catch (error) {
    status.textContent = `读取设置失败：${error.message || '未知错误'}`;
    status.className = 'meta err';
  }
}
async function saveMemorySettings() {
  const status = document.getElementById('memorySettingsStatus');
  const button = document.getElementById('memorySettingsSave');
  button.disabled = true;
  status.textContent = '正在保存…';
  status.className = 'meta';
  try {
    const result = await api('/api/memory/settings', 'POST', {
      enabled: document.getElementById('memoryEnabled').checked,
      baseUrl: document.getElementById('memoryBaseUrl').value,
      namespace: document.getElementById('memoryNamespace').value,
      apiKey: document.getElementById('memoryApiKey').value,
      clearApiKey: document.getElementById('memoryClearApiKey').checked,
      timeoutSeconds: Number(document.getElementById('memoryTimeoutSeconds').value),
      bootstrapLimit: Number(document.getElementById('memoryBootstrapLimit').value),
      bootstrapMaxChars: Number(document.getElementById('memoryBootstrapMaxChars').value)
    });
    if (!result.ok) throw new Error(result.error || '保存失败');
    status.textContent = result.settings.apiKeyConfigured ? '连接设置已保存；密钥已保存在本机且不会回显。' : '连接设置已保存。';
    status.className = 'meta ok';
    await Promise.all([refreshMemoryStatus(), refreshMemorySettings()]);
    status.textContent = result.settings.apiKeyConfigured ? '连接设置已保存；namespace API Key 仅本机保存，不会回显。' : '连接设置已保存。';
    status.className = 'meta ok';
  } catch (error) {
    status.textContent = error.message || '保存失败';
    status.className = 'meta err';
  } finally { button.disabled = false; }
}
async function saveMemoryProviders() {
  const status = document.getElementById('memoryProviderSaveStatus');
  const button = document.getElementById('memoryProvidersSave');
  button.disabled = true;
  status.textContent = '正在校验并保存；A_Memorix 会短暂重启…';
  status.className = 'meta';
  try {
    const result = await api('/api/memory/providers', 'POST', {
      embedding: {
        endpoint: document.getElementById('memoryEmbeddingEndpoint').value,
        model: document.getElementById('memoryEmbeddingModel').value,
        apiKey: document.getElementById('memoryEmbeddingKey').value,
        clearApiKey: document.getElementById('memoryEmbeddingClearKey').checked,
        dimension: Number(document.getElementById('memoryEmbeddingDimension').value)
      },
      llm: {
        endpoint: document.getElementById('memoryLlmEndpoint').value,
        model: document.getElementById('memoryLlmModel').value,
        apiKey: document.getElementById('memoryLlmKey').value,
        clearApiKey: document.getElementById('memoryLlmClearKey').checked,
        maxTokens: Number(document.getElementById('memoryLlmMaxTokens').value),
        temperature: Number(document.getElementById('memoryLlmTemperature').value)
      }
    });
    if (!result.ok) throw new Error(result.error || 'Provider 配置保存失败');
    status.textContent = result.restarted ? 'Provider 配置已保存，A_Memorix 已重启。' : 'Provider 配置没有变化。';
    status.className = 'meta ok';
    await Promise.all([refreshMemoryStatus(), refreshMemorySettings()]);
    status.textContent = result.restarted ? 'Provider 配置已保存，A_Memorix 已重启。' : 'Provider 配置没有变化。';
    status.className = 'meta ok';
  } catch (error) {
    status.textContent = error.message || 'Provider 配置保存失败';
    status.className = 'meta err';
  } finally { button.disabled = false; }
}
async function startAMemorix() {
  const button = document.getElementById('memoryServiceStart');
  const status = document.getElementById('memorySettingsStatus');
  button.disabled = true;
  status.textContent = '正在启动 A_Memorix…';
  status.className = 'meta';
  try {
    const result = await api('/api/memory/service', 'POST', { action: 'start' });
    if (!result.ok) throw new Error(result.error || '启动失败');
    status.textContent = 'A_Memorix 已启动。';
    status.className = 'meta ok';
    await refreshMemoryStatus();
  } catch (error) {
    status.textContent = error.message || '启动失败';
    status.className = 'meta err';
  } finally { button.disabled = false; }
}
function updateMemoryPageControls() {
  const controls = document.getElementById('memoryPageControls');
  const previous = document.getElementById('memoryPreviousPage');
  const next = document.getElementById('memoryNextPage');
  const label = document.getElementById('memoryPageLabel');
  if (!controls || !previous || !next || !label) return;
  if (memoryBrowseMode) {
    const pageCountKnown = Math.ceil(memoryBrowseTotal / MEMORY_RESULTS_PAGE_SIZE);
    const hasNext = memoryBrowsePageIndex + 1 < memoryBrowseCursors.length || Boolean(memoryBrowseNextCursor);
    controls.hidden = memoryHits.length === 0 || (!hasNext && memoryBrowsePageIndex === 0);
    previous.disabled = memoryBrowsePageIndex <= 0;
    next.disabled = !hasNext;
    const first = memoryBrowsePageIndex * MEMORY_RESULTS_PAGE_SIZE + (memoryHits.length ? 1 : 0);
    const last = Math.min(memoryBrowsePageIndex * MEMORY_RESULTS_PAGE_SIZE + memoryHits.length, memoryBrowseTotal);
    label.textContent = `第 ${memoryBrowsePageIndex + 1}${pageCountKnown ? `/${pageCountKnown}` : ''} 页 · 显示 ${first}–${last} / ${memoryBrowseTotal} 条`;
    return;
  }
  const pageCount = Math.ceil(memoryHits.length / MEMORY_RESULTS_PAGE_SIZE);
  controls.hidden = pageCount <= 1;
  previous.disabled = memoryResultsPageIndex <= 0;
  next.disabled = memoryResultsPageIndex >= pageCount - 1;
  const first = memoryResultsPageIndex * MEMORY_RESULTS_PAGE_SIZE + 1;
  const last = Math.min((memoryResultsPageIndex + 1) * MEMORY_RESULTS_PAGE_SIZE, memoryHits.length);
  label.textContent = `第 ${memoryResultsPageIndex + 1}/${pageCount} 页 · 显示 ${first}–${last} / ${memoryHits.length} 条`;
}
function renderMemoryResults(result) {
  const box = document.getElementById('memoryResults');
  const incoming = Array.isArray(result?.hits) ? result.hits : [];
  memoryHits = incoming;
  if (!memoryHits.length) {
    box.innerHTML = '<div class="empty-state"><strong>没有匹配记录</strong><p>可以换个问法，或扩大时间范围。</p></div>';
    updateMemoryPageControls();
    return;
  }
  const startIndex = memoryBrowseMode ? 0 : memoryResultsPageIndex * MEMORY_RESULTS_PAGE_SIZE;
  const visibleHits = memoryBrowseMode
    ? memoryHits
    : memoryHits.slice(startIndex, startIndex + MEMORY_RESULTS_PAGE_SIZE);
  const html = visibleHits.map((hit, index) => {
    const origin = hit.metadata?.origin === 'qq' ? 'QQ 对话' : hit.metadata?.origin === 'assistant' ? '自身经历' : '来源未标注';
    const title = hit.title || hit.kind || origin;
    const time = hit.observedAt || hit.metadata?.observedAt || '';
    const memoryIndex = startIndex + index;
    return `<details class="memory-hit"><summary class="memory-hit-summary"><span class="memory-hit-head"><strong>${esc(title)}</strong><span class="tag">${esc(origin)}</span></span><span class="memory-hit-content">${esc(hit.content)}</span><span class="meta">${time ? `观察时间：${esc(new Date(time).toLocaleString())} · ` : ''}memoryId：<code>${esc(hit.memoryId)}</code></span></summary><div class="memory-hit-expanded"><div class="memory-hit-full">${esc(hit.content)}</div><button class="small" type="button" data-memory-index="${memoryIndex}">打开编辑器</button></div></details>`;
  }).join('');
  box.innerHTML = html;
  updateMemoryPageControls();
}
async function searchMemory() {
  const status = document.getElementById('memorySearchStatus');
  const query = document.getElementById('memoryQuery').value.trim();
  const start = document.getElementById('memoryTimeStart').value;
  const end = document.getElementById('memoryTimeEnd').value;
  if (!query && !start && !end) {
    status.textContent = '请输入关键词，或设置时间范围。';
    status.className = 'meta err';
    return;
  }
  if (start && end && start > end) {
    status.textContent = '起始日期不能晚于结束日期。';
    status.className = 'meta err';
    return;
  }
  memoryBrowseMode = false;
  resetMemoryBrowsePaging();
  const mode = query
    ? (start || end ? 'SEARCH_MODE_HYBRID' : 'SEARCH_MODE_SEARCH')
    : 'SEARCH_MODE_TIME';
  status.textContent = '正在检索…';
  status.className = 'meta';
  try {
    const response = await api('/api/memory/search', 'POST', {
      query,
      origin: document.getElementById('memoryOriginFilter').value,
      mode,
      timeStart: start ? new Date(`${start}T00:00:00`).toISOString() : undefined,
      timeEnd: end ? new Date(`${end}T23:59:59.999`).toISOString() : undefined,
      limit: 50
    });
    if (!response.ok) throw new Error(response.error || '检索失败');
    const result = response.result || {};
    renderMemoryResults(result);
    const modeLabel = mode === 'SEARCH_MODE_HYBRID' ? '关键词 + 时间范围' : mode === 'SEARCH_MODE_TIME' ? '时间范围' : '关键词';
    const degradedHint = result.degraded
      ? `（检索方式：${result.retrievalMode || '降级模式'}；可到“长期记忆 → 服务设置”检查 Embedding Provider）`
      : '';
    status.textContent = `按${modeLabel}检索到 ${memoryHits.length} 条${degradedHint}。`;
    status.className = result.degraded ? 'meta err' : 'meta ok';
  } catch (error) {
    document.getElementById('memoryResults').innerHTML = `<div class="empty-state"><strong>检索失败</strong><p>${esc(error.message || '未知错误')}</p></div>`;
    status.textContent = error.message || '检索失败';
    status.className = 'meta err';
  }
}
async function browseAllMemory({ pageIndex = 0, navigate = false } = {}) {
  const status = document.getElementById('memorySearchStatus');
  const browseButton = document.getElementById('memoryBrowseAll');
  const previousButton = document.getElementById('memoryPreviousPage');
  const nextButton = document.getElementById('memoryNextPage');
  const query = document.getElementById('memoryQuery').value.trim();
  const start = document.getElementById('memoryTimeStart').value;
  const end = document.getElementById('memoryTimeEnd').value;
  if (start && end && start > end) {
    status.textContent = '起始日期不能晚于结束日期。';
    status.className = 'meta err';
    return;
  }
  if (!navigate) {
    memoryBrowseMode = true;
    resetMemoryBrowsePaging();
    renderMemoryResults({ hits: [] });
    pageIndex = 0;
  } else if (pageIndex >= memoryBrowseCursors.length) {
    if (pageIndex !== memoryBrowseCursors.length || !memoryBrowseNextCursor) return;
    memoryBrowseCursors.push(memoryBrowseNextCursor);
  }
  const previousPageIndex = memoryBrowsePageIndex;
  status.textContent = navigate ? '正在读取记忆记录…' : '正在读取本机只读记忆账本…';
  status.className = 'meta';
  if (browseButton) browseButton.disabled = true;
  if (previousButton) previousButton.disabled = true;
  if (nextButton) nextButton.disabled = true;
  try {
    const response = await api('/api/memory/records/list', 'POST', {
      limit: MEMORY_RESULTS_PAGE_SIZE,
      query,
      origin: document.getElementById('memoryOriginFilter').value,
      timeStart: start ? new Date(`${start}T00:00:00`).toISOString() : undefined,
      timeEnd: end ? new Date(`${end}T23:59:59.999`).toISOString() : undefined,
      cursor: memoryBrowseCursors[pageIndex] || undefined
    });
    if (!response.ok) throw new Error(response.error || '读取全量记录失败');
    const result = response.result || {};
    memoryBrowsePageIndex = pageIndex;
    memoryBrowseNextCursor = String(result.nextCursor || '');
    memoryBrowseTotal = Number(result.total || 0);
    renderMemoryResults(result);
    if (browseButton) browseButton.disabled = false;
    status.textContent = memoryHits.length
      ? `全量浏览：共 ${memoryBrowseTotal} 条活动原始记录。`
      : '没有符合筛选条件的活动原始记录。';
    status.className = 'meta ok';
  } catch (error) {
    if (browseButton) browseButton.disabled = false;
    if (!navigate) {
      resetMemoryBrowsePaging();
      document.getElementById('memoryResults').innerHTML = `<div class="empty-state"><strong>读取失败</strong><p>${esc(error.message || '未知错误')}</p></div>`;
    } else {
      memoryBrowsePageIndex = previousPageIndex;
      if (pageIndex === memoryBrowseCursors.length - 1 && pageIndex > previousPageIndex) memoryBrowseCursors.pop();
    }
    status.textContent = error.message || '读取全量记录失败';
    status.className = 'meta err';
    updateMemoryPageControls();
  } finally {
    if (browseButton) browseButton.disabled = false;
  }
}
async function changeMemoryResultsPage(delta) {
  if (memoryBrowseMode) {
    const pageIndex = memoryBrowsePageIndex + delta;
    if (pageIndex < 0) return;
    if (pageIndex > memoryBrowsePageIndex + 1 || pageIndex >= memoryBrowseCursors.length && !memoryBrowseNextCursor) return;
    await browseAllMemory({ pageIndex, navigate: true });
    return;
  }
  const pageCount = Math.ceil(memoryHits.length / MEMORY_RESULTS_PAGE_SIZE);
  memoryResultsPageIndex = Math.max(0, Math.min(pageCount - 1, memoryResultsPageIndex + delta));
  renderMemoryResults({ hits: memoryHits });
}
function resetMemoryEditor() {
  document.getElementById('memoryId').value = '';
  document.getElementById('memoryOrigin').value = 'assistant';
  document.getElementById('memoryContent').value = '';
  document.getElementById('memorySourceContext').value = '';
  document.getElementById('memoryConfidence').value = '';
  document.getElementById('memoryEvidenceReferences').value = '';
  document.getElementById('memoryTags').value = '';
  document.getElementById('memoryParticipants').value = '';
  document.getElementById('memoryObservedAt').value = '';
  document.getElementById('memoryEditorTitle').textContent = '新建记忆';
  document.getElementById('memorySave').hidden = false;
  document.getElementById('memoryReplace').hidden = true;
  document.getElementById('memoryDelete').hidden = true;
  document.getElementById('memoryEditorStatus').textContent = '';
}
async function selectMemoryHit(index) {
  const hit = memoryHits[index];
  if (!hit?.memoryId) return;
  const status = document.getElementById('memoryEditorStatus');
  status.textContent = '正在读取完整记录…';
  try {
    const response = await api('/api/memory/read', 'POST', { memoryId: hit.memoryId });
    if (!response.ok) throw new Error(response.error || '读取失败');
    const record = response.result;
    if (!record) throw new Error('记忆记录不存在');
    document.getElementById('memoryId').value = record.memoryId;
    const recordOrigin = record.metadata?.origin || record.sourceType;
    document.getElementById('memoryOrigin').value = recordOrigin === 'qq' || recordOrigin === 'assistant' ? recordOrigin : '';
    document.getElementById('memoryContent').value = record.content || '';
    document.getElementById('memorySourceContext').value = record.metadata?.sourceContext || '';
    document.getElementById('memoryConfidence').value = ['firsthand', 'reported', 'inferred', 'uncertain'].includes(record.metadata?.confidence) ? record.metadata.confidence : '';
    document.getElementById('memoryEvidenceReferences').value = memoryListInput(record.metadata?.evidenceReferences);
    document.getElementById('memoryTags').value = memoryListInput(record.tags || record.metadata?.tags);
    document.getElementById('memoryParticipants').value = memoryListInput(record.participants || record.metadata?.participants);
    document.getElementById('memoryObservedAt').value = memoryDateInput(record.observedAt);
    document.getElementById('memoryEditorTitle').textContent = '编辑记忆';
    document.getElementById('memorySave').hidden = true;
    document.getElementById('memoryReplace').hidden = false;
    document.getElementById('memoryDelete').hidden = false;
    status.textContent = `已读取 ${record.memoryId}`;
    status.className = 'meta ok';
  } catch (error) {
    status.textContent = error.message || '读取失败';
    status.className = 'meta err';
  }
}
function memoryEditorBody() {
  const observed = document.getElementById('memoryObservedAt').value;
  return {
    content: document.getElementById('memoryContent').value,
    origin: document.getElementById('memoryOrigin').value,
    tags: memoryListParse(document.getElementById('memoryTags').value),
    participants: memoryListParse(document.getElementById('memoryParticipants').value),
    observedAt: observed ? new Date(observed).toISOString() : undefined,
    metadata: {
      sourceContext: document.getElementById('memorySourceContext').value.trim(),
      confidence: document.getElementById('memoryConfidence').value || undefined,
      evidenceReferences: String(document.getElementById('memoryEvidenceReferences').value || '').split(/\n/).map(item => item.trim()).filter(Boolean).slice(0, 20)
    }
  };
}
async function saveMemory(isReplace) {
  const status = document.getElementById('memoryEditorStatus');
  const memoryId = document.getElementById('memoryId').value;
  if (isReplace && !memoryId) return;
  if (isReplace && !document.getElementById('memoryOrigin').value) {
    status.textContent = '该记录没有已知来源；请选择“自身经历”或“QQ 对话”后再保存。';
    status.className = 'meta err';
    return;
  }
  status.textContent = '正在保存…';
  status.className = 'meta';
  try {
    const response = await api(isReplace ? '/api/memory/replace' : '/api/memory/save', 'POST', {
      ...memoryEditorBody(),
      ...(isReplace ? { memoryId } : {})
    });
    if (!response.ok) throw new Error(response.error || '保存失败');
    const warning = response.result?.warning;
    if (!isReplace) resetMemoryEditor();
    else if (response.result?.memoryId) document.getElementById('memoryId').value = response.result.memoryId;
    status.textContent = warning ? `已保存，但有提示：${warning}` : (isReplace ? '已保存修改' : '已保存新记忆');
    status.className = warning ? 'meta err' : 'meta ok';
    await searchMemoryIfActive();
  } catch (error) {
    status.textContent = error.message || '保存失败';
    status.className = 'meta err';
  }
}
async function searchMemoryIfActive() {
  if (currentConsolePage !== 'memory') return;
  if (memoryBrowseMode) await browseAllMemory();
  else if (document.getElementById('memoryQuery').value.trim() || document.getElementById('memoryTimeStart').value || document.getElementById('memoryTimeEnd').value) await searchMemory();
}
async function deleteMemory() {
  const memoryId = document.getElementById('memoryId').value;
  if (!memoryId || !confirm(`删除这条长期记忆？\n${memoryId}\n此操作不可恢复。`)) return;
  const status = document.getElementById('memoryEditorStatus');
  status.textContent = '正在删除…';
  try {
    const response = await api('/api/memory/delete', 'POST', { memoryId });
    if (!response.ok) throw new Error(response.error || '删除失败');
    resetMemoryEditor();
    status.textContent = '已删除';
    status.className = 'meta ok';
    await searchMemoryIfActive();
  } catch (error) {
    status.textContent = error.message || '删除失败';
    status.className = 'meta err';
  }
}
let currentConsolePage = 'overview';
let toastTimer;
function showConsoleToast(message) {
  const toast = document.getElementById('consoleToast');
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4200);
}
const visitedPages = new Set();
async function loadPage(page, force = false) {
  const firstVisit = !visitedPages.has(page);
  visitedPages.add(page);
  const loadForms = firstVisit || force;
  const jobs = [];
  switch (page) {
    case 'overview':
      return refreshOverview({ force, onStatus: updateOverview, onError: setConnectionError });
    case 'sessions':
      jobs.push(refreshDesktopAgentStatus(force).then(() => {
        if (!desktopAgentInfo?.found || !desktopAgentInfo.dshReady) {
          renderDesktopAgentHistory([]);
          setDesktopAgentHistoryStatus(desktopAgentInfo?.dshReady ? '暂无可读取的会话' : '等待 DSH 连接');
          document.getElementById('desktopAgentHistoryOlder').hidden = true;
        } else if (loadForms || desktopAgentHistoryState.sessionId !== desktopAgentInfo.sessionId) {
          return loadDesktopAgentHistory(false);
        }
      }));
      break;
    case 'persona':
      if (loadForms) jobs.push(refreshRoles(), refreshSimPrompt(), refreshRuntimePromptTemplates());
      break;
    case 'model':
      if (loadForms) jobs.push(refreshDshModel());
      jobs.push(loadDevStatus());
      if (loadForms) jobs.push(loadDevModels(false));
      break;
    case 'providers':
      jobs.push(refreshLlmProviders(loadForms));
      break;
    case 'decision':
      jobs.push(refreshDecisionStatus(loadForms));
      break;
    case 'social-v2':
      jobs.push(refreshQQDashboard());
      break;
    case 'people':
      jobs.push(refreshPeople());
      break;
    case 'qq-settings':
      if (loadForms) jobs.push(loadQQSettings(page));
      break;
    case 'memory':
      jobs.push(refreshMemoryStatus());
      break;
    case 'memory-organizer':
      jobs.push(refreshMemoryOrganizer());
      break;
    case 'memory-settings':
      jobs.push(refreshMemoryStatus());
      if (loadForms) jobs.push(refreshMemorySettings());
      break;
    case 'learning':
      jobs.push(refreshLearning(loadForms));
      break;
    case 'slang':
      jobs.push(refreshKnowledge('slang'));
      break;
    case 'stickers':
      jobs.push(refreshKnowledge('sticker'), refreshStickerReviews());
      if (loadForms) jobs.push(loadQQSettings(page));
      break;
    case 'market-stickers':
      if (loadForms) jobs.push(loadQQSettings(page));
      if (!marketPack || force) jobs.push(showMarketList(marketListQuery));
      else if (['queued', 'running'].includes(marketPack.analysis?.status)) { clearTimeout(marketAnalysisPoll); watchMarketAnalysis(marketPack); }
      break;
    case 'usage':
      jobs.push(refreshUsage(), refreshUsageChart(), refreshUsageRecent());
      break;
    case 'operations':
      jobs.push(loadV2ToolLog(), loadQQFeedback());
      if (loadForms) jobs.push(loadQQSettings(page));
      break;
    case 'maintenance':
      jobs.push(refreshDesktopAgentStatus(force), refreshDshMcp());
      if (loadForms) jobs.push(refreshWhitelist('test'));
      break;
    case 'access':
      if (loadForms) jobs.push(refreshWhitelist('owner'));
      break;
  }
  await Promise.all([refresh(), ...jobs]);
}

function setConsolePage(page, { focus = false, target = '' } = {}) {
  if (!Object.hasOwn(consolePages, page)) page = 'overview';
  const returningToOverview = page === 'overview' && currentConsolePage !== page;
  currentConsolePage = page;
  handledOverviewTarget = false;
  clearTimeout(learningPoll);
  clearTimeout(memoryOrganizerPollTimer);
  const tab = document.querySelector('.section-tabs [data-view="' + page + '"]');
  const group = tab?.closest('[data-group]').dataset.group || page;
  document.querySelectorAll('[data-page]').forEach(el => { el.hidden = el.dataset.page !== page; });
  document.querySelectorAll('.section-tabs').forEach(nav => { nav.hidden = nav.dataset.group !== group; });
  document.querySelectorAll('nav [data-view]').forEach(link => {
    const selected = link.dataset.view === (link.closest('#mainNav') ? group : page);
    if (selected) link.setAttribute('aria-current', link.dataset.view === page ? 'page' : 'location');
    else link.removeAttribute('aria-current');
  });
  const title = consolePages[page];
  document.getElementById('breadcrumbPage').textContent = title;
  document.getElementById('pageTitle').textContent = title;
  document.title = title + ' · QQ Bridge';
  closeConsoleSearch();
  if (focus) {
    document.getElementById('mainContent').focus({ preventScroll: true });
    document.getElementById(target || 'mainContent').scrollIntoView({ block: 'start', behavior: 'instant' });
  }
  void loadPage(page, returningToOverview).catch(setConnectionError);
}

function navigateTo(url, target = '') {
  if (url.href !== location.href) history.pushState(null, '', url);
  setConsolePage(url.hash.slice(1), { focus: true, target });
}

// Navigate inside one document so form drafts survive drilling into another module.
document.addEventListener('click', event => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  const link = event.target.closest('a[href]');
  const button = event.target.closest('button[data-view]');
  if (!link && !button) return;
  const url = new URL(link ? link.href : '/#' + button.dataset.view, location.href);
  if (url.origin !== location.origin || url.pathname !== '/' || !Object.hasOwn(consolePages, url.hash.slice(1))) return;
  event.preventDefault();
  // A static hash link navigates away from any task-specific search parameters.
  if (link?.getAttribute('href')?.startsWith('#')) url.search = '';
  navigateTo(url, (link || button).dataset.target);
});
document.getElementById('memoryRefreshStatus').addEventListener('click', refreshMemoryStatus);
document.getElementById('memoryOrganizerRefresh').addEventListener('click', () => refreshMemoryOrganizer());
document.getElementById('memoryOrganizerCleanup').addEventListener('click', cleanupMemoryOrganizerSessions);
document.getElementById('memoryOrganizerSession').addEventListener('change', renderMemoryOrganizerSessionInfo);
document.getElementById('memoryOrganizerStart').addEventListener('click', startMemoryOrganizer);
document.getElementById('memorySettingsRefreshStatus').addEventListener('click', () => { refreshMemoryStatus(); refreshMemorySettings(); });
document.getElementById('memorySettingsSave').addEventListener('click', saveMemorySettings);
document.getElementById('memoryProvidersSave').addEventListener('click', saveMemoryProviders);
document.getElementById('memoryServiceStart').addEventListener('click', startAMemorix);
document.getElementById('memoryClearApiKey').addEventListener('change', event => { if (event.target.checked) document.getElementById('memoryApiKey').value = ''; });
document.getElementById('memoryEmbeddingClearKey').addEventListener('change', event => { if (event.target.checked) document.getElementById('memoryEmbeddingKey').value = ''; });
document.getElementById('memoryLlmClearKey').addEventListener('change', event => { if (event.target.checked) document.getElementById('memoryLlmKey').value = ''; });
document.getElementById('memorySearch').addEventListener('click', searchMemory);
document.getElementById('memoryBrowseAll').addEventListener('click', () => browseAllMemory());
document.getElementById('memoryPreviousPage').addEventListener('click', () => changeMemoryResultsPage(-1));
document.getElementById('memoryNextPage').addEventListener('click', () => changeMemoryResultsPage(1));
document.getElementById('memoryOrganizerPreviousPage').addEventListener('click', () => {
  memoryOrganizerPageIndex = Math.max(0, memoryOrganizerPageIndex - 1);
  renderMemoryOrganizerJobs();
});
document.getElementById('memoryOrganizerNextPage').addEventListener('click', () => {
  const count = Array.isArray(memoryOrganizerData?.jobs) ? memoryOrganizerData.jobs.length : 0;
  const pageCount = Math.ceil(count / MEMORY_ORGANIZER_PAGE_SIZE);
  memoryOrganizerPageIndex = Math.min(pageCount - 1, memoryOrganizerPageIndex + 1);
  renderMemoryOrganizerJobs();
});
document.getElementById('memoryQuery').addEventListener('keydown', event => {
  if (event.key === 'Enter') { event.preventDefault(); searchMemory(); }
});
document.getElementById('memoryResults').addEventListener('click', event => {
  const hit = event.target.closest('button[data-memory-index]');
  if (hit) selectMemoryHit(Number(hit.dataset.memoryIndex));
});
document.getElementById('memorySave').addEventListener('click', () => saveMemory(false));
document.getElementById('memoryReplace').addEventListener('click', () => saveMemory(true));
document.getElementById('memoryDelete').addEventListener('click', deleteMemory);
document.getElementById('memoryClear').addEventListener('click', resetMemoryEditor);
// ── 统一桥接模型供应商与后台模型分配 ────────────────────────────────────────
let llmRegistryData = null;
let llmEditingProviderId = '';
let llmDraftModels = [];
let llmFetchedModels = [];
let llmFetchedSelectedIds = new Set();
let llmFetchedExistingIds = new Set();

function llmEl(id) { return document.getElementById(id); }

function formatLlmCredSource(src, matched) {
  const names = {
    secrets: '供应商密钥库',
    'decision-secrets': '决策密钥库',
    'provider-registry': '供应商密钥库',
    config: 'config.json',
    env: '环境变量',
    'dsh-credentials': 'DSH 凭据库',
    draft: '本次输入',
    none: '未配置',
  };
  const label = names[src] || src || '未配置';
  return matched ? `${label} (${matched})` : label;
}

function syncLlmProviderEditorVisibility() {
  const preset = llmEl('llmProvPreset').value;
  llmEl('llmProvCustomUrls').hidden = preset !== 'custom';
}

function syncLlmRoutesVisibility() {
  const pairs = [
    ['llmRouteCuratorMode', 'llmRouteCuratorFields'],
    ['llmRouteLearnTextMode', 'llmRouteLearnTextFields'],
    ['llmRouteLearnVisionMode', 'llmRouteLearnVisionFields'],
    ['llmRouteOrganizerMode', 'llmRouteOrganizerFields'],
  ];
  for (const [modeId, fieldsId] of pairs) {
    llmEl(fieldsId).hidden = llmEl(modeId).value !== 'provider';
  }
}

function readDraftProviderPayload() {
  return {
    id: llmEl('llmProvId').value.trim().toLowerCase(),
    name: llmEl('llmProvName').value.trim(),
    preset: llmEl('llmProvPreset').value,
    baseUrl: llmEl('llmProvBaseUrl').value.trim(),
    systemOneUrl: llmEl('llmProvSystemOneUrl').value.trim(),
    apiKey: llmEl('llmProvApiKey').value,
    clearApiKey: llmEl('llmProvClearApiKey').checked,
    apiKeyEnv: llmEl('llmProvApiKeyEnv').value.trim(),
    models: llmDraftModels.map((m) => ({
      id: String(m.id ?? '').trim(),
      label: String(m.label ?? '').trim(),
      kind: m.kind === 'decision' ? 'decision' : 'llm',
      supportsImages: m.supportsImages !== false,
      reasoningEffort: String(m.reasoningEffort ?? '').trim(),
      temperature: m.temperature === '' || m.temperature === null || m.temperature === undefined ? null : Number(m.temperature),
      maxTokens: m.maxTokens === '' || m.maxTokens === null || m.maxTokens === undefined ? null : Number(m.maxTokens),
    })),
  };
}

async function testDraftLlmModel(index) {
  const msg = llmEl('llmProvTestMsg');
  const draftModel = llmDraftModels[index];
  if (!draftModel || !String(draftModel.id || '').trim()) {
    msg.textContent = '❌ 请先填写模型 ID 再测试';
    msg.className = 'meta err';
    return;
  }
  const draftProvider = readDraftProviderPayload();
  msg.textContent = `正在测试 ${draftModel.id}（${draftModel.kind === 'decision' ? '决策模型' : '大语言模型'}）…`;
  msg.className = 'meta';
  try {
    const r = await api('/api/llm-providers/test', 'POST', {
      providerId: draftProvider.id,
      modelId: draftModel.id.trim(),
      draftProvider,
      draftModel: { id: draftModel.id.trim(), kind: draftModel.kind === 'decision' ? 'decision' : 'llm' },
    });
    if (!r.ok) throw new Error(r.error || '测试失败');
    const src = formatLlmCredSource(r.keySource, r.matchedEnv);
    if (r.kind === 'decision') {
      msg.textContent = `✅ 决策模型连通成功（${r.model}，${r.latencyMs}ms，来源=${src}，判定=${r.action}(${Number(r.confidence || 0).toFixed(2)})）`;
    } else {
      const tokens = r.usage?.totalTokens ? `，tokens=${r.usage.totalTokens}` : '';
      msg.textContent = `✅ 大语言模型连通成功（${r.returnedModel || r.model}，${r.latencyMs}ms，来源=${src}${tokens}，返回=${r.preview || 'ok'}）`;
    }
    msg.className = 'meta ok';
  } catch (error) {
    msg.textContent = '❌ ' + (error?.message || '测试失败');
    msg.className = 'meta err';
  }
}

function renderProviderModelRows() {
  const container = llmEl('llmProvModelsList');
  container.textContent = '';
  if (!llmDraftModels.length) {
    const empty = document.createElement('p');
    empty.className = 'meta';
    empty.textContent = '当前尚未添加模型，点上方「+ 添加模型」新增。';
    container.append(empty);
    return;
  }
  llmDraftModels.forEach((item, index) => {
    const box = document.createElement('div');
    box.style.cssText = 'border:1px solid var(--border, #d0d7de);border-radius:8px;padding:10px;display:flex;flex-direction:column;gap:8px';

    const row1 = document.createElement('div');
    row1.className = 'row';
    row1.style.gap = '8px';

    const idWrap = document.createElement('label');
    idWrap.style.flex = '1 1 200px';
    idWrap.textContent = '模型 ID';
    const idInput = document.createElement('input');
    idInput.type = 'text';
    idInput.maxLength = 160;
    idInput.placeholder = '如 gemini-4-hydrogen / gemini-decision-1';
    idInput.value = item.id || '';
    idInput.addEventListener('input', () => { item.id = idInput.value; });
    idWrap.append(idInput);

    const labelWrap = document.createElement('label');
    labelWrap.style.flex = '1 1 160px';
    labelWrap.textContent = '备注名（可选）';
    const labelInput = document.createElement('input');
    labelInput.type = 'text';
    labelInput.maxLength = 120;
    labelInput.placeholder = '便于区分的显示名';
    labelInput.value = item.label || '';
    labelInput.addEventListener('input', () => { item.label = labelInput.value; });
    labelWrap.append(labelInput);

    row1.append(idWrap, labelWrap);

    const row2 = document.createElement('div');
    row2.className = 'row';
    row2.style.cssText = 'gap:12px;align-items:center;flex-wrap:wrap';

    const radioGroupName = `llmModelKind_${index}`;
    const llmRadioLabel = document.createElement('label');
    llmRadioLabel.style.cssText = 'display:inline-flex;align-items:center;gap:4px;margin:0;cursor:pointer';
    const llmRadio = document.createElement('input');
    llmRadio.type = 'radio';
    llmRadio.name = radioGroupName;
    llmRadio.value = 'llm';
    llmRadio.checked = item.kind !== 'decision';
    llmRadioLabel.append(llmRadio, document.createTextNode('大语言模型'));

    const decRadioLabel = document.createElement('label');
    decRadioLabel.style.cssText = 'display:inline-flex;align-items:center;gap:4px;margin:0;cursor:pointer';
    const decRadio = document.createElement('input');
    decRadio.type = 'radio';
    decRadio.name = radioGroupName;
    decRadio.value = 'decision';
    decRadio.checked = item.kind === 'decision';
    decRadioLabel.append(decRadio, document.createTextNode('决策模型'));

    const imgLabel = document.createElement('label');
    imgLabel.style.cssText = 'display:inline-flex;align-items:center;gap:4px;margin:0;cursor:pointer';
    const imgCheck = document.createElement('input');
    imgCheck.type = 'checkbox';
    imgCheck.checked = item.supportsImages !== false;
    imgCheck.addEventListener('change', () => { item.supportsImages = imgCheck.checked; });
    imgLabel.append(imgCheck, document.createTextNode('支持图片'));

    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.className = 'small';
    testBtn.textContent = '测试连通';
    testBtn.addEventListener('click', () => { void testDraftLlmModel(index); });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'small danger';
    delBtn.textContent = '移除';
    delBtn.addEventListener('click', () => {
      llmDraftModels.splice(index, 1);
      renderProviderModelRows();
    });

    row2.append(llmRadioLabel, decRadioLabel, imgLabel, testBtn, delBtn);

    const row3 = document.createElement('div');
    row3.className = 'row';
    row3.style.gap = '8px';
    row3.hidden = item.kind === 'decision';

    const effortWrap = document.createElement('label');
    effortWrap.style.flex = '1 1 120px';
    effortWrap.textContent = '思考强度（可选）';
    const effortInput = document.createElement('input');
    effortInput.type = 'text';
    effortInput.maxLength = 32;
    effortInput.placeholder = '留空默认，如 low / medium / high';
    effortInput.value = item.reasoningEffort || '';
    effortInput.addEventListener('input', () => { item.reasoningEffort = effortInput.value; });
    effortWrap.append(effortInput);

    const tempWrap = document.createElement('label');
    tempWrap.style.flex = '0 1 110px';
    tempWrap.textContent = '温度（可选）';
    const tempInput = document.createElement('input');
    tempInput.type = 'number';
    tempInput.min = '0';
    tempInput.max = '2';
    tempInput.step = '0.05';
    tempInput.placeholder = '默认';
    tempInput.value = item.temperature === null || item.temperature === undefined ? '' : String(item.temperature);
    tempInput.addEventListener('input', () => { item.temperature = tempInput.value; });
    tempWrap.append(tempInput);

    const maxWrap = document.createElement('label');
    maxWrap.style.flex = '0 1 130px';
    maxWrap.textContent = '最大输出（可选）';
    const maxInput = document.createElement('input');
    maxInput.type = 'number';
    maxInput.min = '64';
    maxInput.max = '65535';
    maxInput.step = '256';
    maxInput.placeholder = '默认';
    maxInput.value = item.maxTokens === null || item.maxTokens === undefined ? '' : String(item.maxTokens);
    maxInput.addEventListener('input', () => { item.maxTokens = maxInput.value; });
    maxWrap.append(maxInput);

    row3.append(effortWrap, tempWrap, maxWrap);

    const onKindChange = (nextKind) => {
      item.kind = nextKind;
      row3.hidden = nextKind === 'decision';
    };
    llmRadio.addEventListener('change', () => { if (llmRadio.checked) onKindChange('llm'); });
    decRadio.addEventListener('change', () => { if (decRadio.checked) onKindChange('decision'); });

    box.append(row1, row2, row3);
    container.append(box);
  });
}

function resetLlmProviderEditor() {
  llmEditingProviderId = '';
  llmEl('llmProvEditorTitle').textContent = '新建供应商与模型';
  const idEl = llmEl('llmProvId');
  idEl.value = '';
  idEl.readOnly = false;
  llmEl('llmProvName').value = '';
  llmEl('llmProvPreset').value = 'custom';
  llmEl('llmProvBaseUrl').value = '';
  llmEl('llmProvSystemOneUrl').value = '';
  llmEl('llmProvApiKey').value = '';
  llmEl('llmProvClearApiKey').checked = false;
  llmEl('llmProvApiKeyEnv').value = '';
  llmEl('llmProvCredHint').textContent = '新建供应商：填写地址、密钥并添加至少一个模型。';
  llmEl('llmProvSaveMsg').textContent = '';
  llmEl('llmProvTestMsg').textContent = '';
  llmDraftModels = [{ id: '', label: '', kind: 'llm', supportsImages: true, reasoningEffort: '', temperature: null, maxTokens: null }];
  syncLlmProviderEditorVisibility();
  renderProviderModelRows();
}

function loadProviderIntoEditor(provider) {
  llmEditingProviderId = provider.id;
  llmEl('llmProvEditorTitle').textContent = `正在编辑：${provider.name}（${provider.id}）`;
  const idEl = llmEl('llmProvId');
  idEl.value = provider.id;
  idEl.readOnly = true;
  llmEl('llmProvName').value = provider.name || provider.id;
  llmEl('llmProvPreset').value = provider.preset || 'custom';
  llmEl('llmProvBaseUrl').value = provider.baseUrl || '';
  llmEl('llmProvSystemOneUrl').value = provider.systemOneUrl || '';
  llmEl('llmProvApiKey').value = '';
  llmEl('llmProvClearApiKey').checked = false;
  llmEl('llmProvApiKeyEnv').value = provider.apiKeyEnv || '';
  llmEl('llmProvCredHint').textContent = `当前凭据：${provider.credentialConfigured ? `已就绪（来源：${formatLlmCredSource(provider.credentialSource, provider.matchedEnv)}，不回显）` : '尚未配置'} ｜ 聊天端点：${provider.effectiveChatUrl || '未设置'}${provider.effectiveSystemOneUrl ? ` ｜ 决策端点：${provider.effectiveSystemOneUrl}` : ''}`;
  llmEl('llmProvSaveMsg').textContent = '';
  llmEl('llmProvTestMsg').textContent = '';
  llmDraftModels = (provider.models || []).map((m) => ({ ...m }));
  syncLlmProviderEditorVisibility();
  renderProviderModelRows();
  llmEl('llmProviderEditorDetails').open = true;
}

function renderLlmProvidersList(providers) {
  const list = llmEl('llmProvidersList');
  list.textContent = '';
  if (!providers.length) {
    const empty = document.createElement('p');
    empty.className = 'meta';
    empty.textContent = '尚未配置任何供应商，点上方「新建供应商」添加。';
    list.append(empty);
    return;
  }
  for (const provider of providers) {
    const item = document.createElement('div');
    item.className = 'persona-item';
    item.style.cssText = 'display:flex;flex-direction:column;gap:6px;padding:10px';

    const top = document.createElement('div');
    top.className = 'row';
    top.style.cssText = 'justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap';
    const title = document.createElement('strong');
    title.textContent = `${provider.name} (${provider.id})`;
    const actions = document.createElement('div');
    actions.className = 'row';
    actions.style.gap = '6px';
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'small';
    editBtn.textContent = '编辑';
    editBtn.addEventListener('click', () => loadProviderIntoEditor(provider));
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'small danger';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', () => { void deleteLlmProvider(provider); });
    actions.append(editBtn, delBtn);
    top.append(title, actions);

    const meta = document.createElement('div');
    meta.className = 'meta';
    const keyBadge = provider.credentialConfigured
      ? `密钥已就绪(${formatLlmCredSource(provider.credentialSource, provider.matchedEnv)})`
      : '未配置密钥';
    meta.textContent = `${provider.presetLabel || provider.preset} ｜ ${keyBadge}`;

    const modelWrap = document.createElement('div');
    modelWrap.className = 'meta';
    if (!provider.models?.length) {
      modelWrap.textContent = '模型：（暂无）';
    } else {
      modelWrap.textContent = '模型：' + provider.models
        .map((m) => `[${m.kind === 'decision' ? '决策' : '大语言'}${m.supportsImages ? '·图' : ''}] ${m.id}`)
        .join('  ');
    }

    item.append(top, meta, modelWrap);
    list.append(item);
  }
}

function populateLlmRouteModelSelect(selectId, models, selectedProviderId, selectedModelId, { allowEmpty = false, emptyLabel = '不使用备选', visionHint = false } = {}) {
  const select = llmEl(selectId);
  select.textContent = '';
  if (allowEmpty) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = emptyLabel;
    select.append(opt);
  }
  const ordered = visionHint
    ? [...models].sort((a, b) => Number(b.supportsImages) - Number(a.supportsImages))
    : models;
  for (const m of ordered) {
    const opt = document.createElement('option');
    opt.value = `${m.providerId}::${m.modelId}`;
    const imgTag = m.supportsImages ? ' · 支持图片' : ' · 纯文本';
    opt.textContent = `${m.providerName} / ${m.modelId}${m.label && m.label !== m.modelId ? `（${m.label}）` : ''}${imgTag}`;
    select.append(opt);
  }
  const target = selectedProviderId && selectedModelId ? `${selectedProviderId}::${selectedModelId}` : '';
  if (target && [...select.options].some((o) => o.value === target)) {
    select.value = target;
  } else if (allowEmpty) {
    select.value = '';
  } else if (select.options.length > 0) {
    select.selectedIndex = 0;
  }
}

function splitRouteModelValue(val) {
  const raw = String(val || '');
  const idx = raw.indexOf('::');
  if (idx <= 0) return { providerId: '', modelId: '' };
  return { providerId: raw.slice(0, idx), modelId: raw.slice(idx + 2) };
}

function renderLlmRoutesForm(registry) {
  const routes = registry?.routes || {};
  const llmModels = registry?.llmModels || [];
  const specs = [
    { key: 'memoryCurator', mode: 'llmRouteCuratorMode', model: 'llmRouteCuratorModel', fb: 'llmRouteCuratorFallback', timeout: 'llmRouteCuratorTimeout', vision: false, defaultTimeout: 120000 },
    { key: 'chatLearningText', mode: 'llmRouteLearnTextMode', model: 'llmRouteLearnTextModel', fb: 'llmRouteLearnTextFallback', timeout: 'llmRouteLearnTextTimeout', vision: false, defaultTimeout: 120000 },
    { key: 'chatLearningVision', mode: 'llmRouteLearnVisionMode', model: 'llmRouteLearnVisionModel', fb: 'llmRouteLearnVisionFallback', timeout: 'llmRouteLearnVisionTimeout', vision: true, defaultTimeout: 180000 },
    { key: 'memoryOrganizer', mode: 'llmRouteOrganizerMode', model: 'llmRouteOrganizerModel', fb: 'llmRouteOrganizerFallback', timeout: 'llmRouteOrganizerTimeout', vision: false, defaultTimeout: 180000 },
  ];
  for (const spec of specs) {
    const r = routes[spec.key] || {};
    llmEl(spec.mode).value = r.mode === 'dsh' ? 'dsh' : 'provider';
    populateLlmRouteModelSelect(spec.model, llmModels, r.providerId, r.modelId, { allowEmpty: false, visionHint: spec.vision });
    populateLlmRouteModelSelect(spec.fb, llmModels, r.fallbackProviderId, r.fallbackModelId, { allowEmpty: true, emptyLabel: '不使用备选模型', visionHint: spec.vision });
    llmEl(spec.timeout).value = Number(r.timeoutMs || spec.defaultTimeout);
  }
  syncLlmRoutesVisibility();
}

async function refreshLlmProviders(loadForm = true) {
  const statusEl = llmEl('llmProvidersStatusText');
  try {
    const resp = await api('/api/llm-providers');
    if (!resp.ok || !resp.registry) throw new Error(resp.error || '无法读取供应商列表');
    llmRegistryData = resp.registry;
    const providers = resp.registry.providers || [];
    const llmCount = (resp.registry.llmModels || []).length;
    const decCount = (resp.registry.decisionModels || []).length;
    statusEl.textContent = `已配置 ${providers.length} 个供应商 ｜ 大语言模型 ${llmCount} 个 · 决策模型 ${decCount} 个`;
    statusEl.className = 'meta ok';
    renderLlmProvidersList(providers);
    if (loadForm) {
      const existing = providers.find((p) => p.id === llmEditingProviderId) || providers[0];
      if (existing) loadProviderIntoEditor(existing);
      else resetLlmProviderEditor();
      renderLlmRoutesForm(resp.registry);
    }
  } catch (error) {
    statusEl.textContent = '读取供应商失败：' + (error?.message || '未知错误');
    statusEl.className = 'meta err';
  }
}

async function saveLlmProvider() {
  const btn = llmEl('llmProvSaveBtn');
  const msg = llmEl('llmProvSaveMsg');
  btn.disabled = true;
  msg.textContent = '正在保存供应商…';
  msg.className = 'meta';
  try {
    const payload = readDraftProviderPayload();
    const resp = await api('/api/llm-providers/provider', 'POST', payload);
    if (!resp.ok) throw new Error(resp.error || '保存失败');
    llmEditingProviderId = resp.provider?.id || payload.id;
    await refreshLlmProviders(true);
    msg.textContent = `✅ 供应商「${resp.provider?.name || payload.name}」已保存`;
    msg.className = 'meta ok';
  } catch (error) {
    msg.textContent = '❌ ' + (error?.message || '保存失败');
    msg.className = 'meta err';
  } finally {
    btn.disabled = false;
  }
}

async function deleteLlmProvider(provider) {
  if (!confirm(`确认删除供应商「${provider.name}」（${provider.id}）及其本地保存的密钥？`)) return;
  const msg = llmEl('llmProvSaveMsg');
  try {
    const resp = await api('/api/llm-providers/provider/delete', 'POST', { id: provider.id });
    if (!resp.ok) throw new Error(resp.error || '删除失败');
    if (llmEditingProviderId === provider.id) llmEditingProviderId = '';
    await refreshLlmProviders(true);
    msg.textContent = `✅ 已删除供应商「${provider.name}」`;
    msg.className = 'meta ok';
  } catch (error) {
    msg.textContent = '❌ ' + (error?.message || '删除失败');
    msg.className = 'meta err';
  }
}

async function saveLlmRoutes() {
  const btn = llmEl('llmRoutesSaveBtn');
  const msg = llmEl('llmRoutesSaveMsg');
  btn.disabled = true;
  msg.textContent = '正在保存后台模型分配…';
  msg.className = 'meta';
  try {
    const buildOne = (modeId, modelId, fbId, timeoutId) => {
      const mode = llmEl(modeId).value;
      const primary = splitRouteModelValue(llmEl(modelId).value);
      const fb = splitRouteModelValue(llmEl(fbId).value);
      return {
        mode,
        providerId: mode === 'provider' ? primary.providerId : '',
        modelId: mode === 'provider' ? primary.modelId : '',
        fallbackProviderId: mode === 'provider' ? fb.providerId : '',
        fallbackModelId: mode === 'provider' ? fb.modelId : '',
        timeoutMs: Number(llmEl(timeoutId).value),
      };
    };
    const resp = await api('/api/llm-providers/routes', 'POST', {
      routes: {
        memoryCurator: buildOne('llmRouteCuratorMode', 'llmRouteCuratorModel', 'llmRouteCuratorFallback', 'llmRouteCuratorTimeout'),
        chatLearningText: buildOne('llmRouteLearnTextMode', 'llmRouteLearnTextModel', 'llmRouteLearnTextFallback', 'llmRouteLearnTextTimeout'),
        chatLearningVision: buildOne('llmRouteLearnVisionMode', 'llmRouteLearnVisionModel', 'llmRouteLearnVisionFallback', 'llmRouteLearnVisionTimeout'),
        memoryOrganizer: buildOne('llmRouteOrganizerMode', 'llmRouteOrganizerModel', 'llmRouteOrganizerFallback', 'llmRouteOrganizerTimeout'),
      },
    });
    if (!resp.ok) throw new Error(resp.error || '保存失败');
    await refreshLlmProviders(false);
    renderLlmRoutesForm(resp.registry);
    msg.textContent = '✅ 后台任务模型分配已保存并生效';
    msg.className = 'meta ok';
  } catch (error) {
    msg.textContent = '❌ ' + (error?.message || '保存失败');
    msg.className = 'meta err';
  } finally {
    btn.disabled = false;
  }
}

llmEl('llmProvidersRefreshBtn').addEventListener('click', () => { void refreshLlmProviders(true); });
llmEl('llmProvidersNewBtn').addEventListener('click', () => {
  resetLlmProviderEditor();
  llmEl('llmProviderEditorDetails').open = true;
  llmEl('llmProvId').focus();
});
llmEl('llmProvPreset').addEventListener('change', syncLlmProviderEditorVisibility);
llmEl('llmProvClearApiKey').addEventListener('change', (event) => {
  if (event.target.checked) llmEl('llmProvApiKey').value = '';
});
llmEl('llmProvAddModelBtn').addEventListener('click', () => {
  llmDraftModels.push({ id: '', label: '', kind: 'llm', supportsImages: true, reasoningEffort: '', temperature: null, maxTokens: null });
  renderProviderModelRows();
});

function updateFetchModelsCount() {
  const countEl = llmEl('llmFetchModelsCount');
  const confirmBtn = llmEl('llmFetchModelsConfirmBtn');
  const n = llmFetchedSelectedIds.size;
  const existingNonEmpty = llmDraftModels.filter((m) => String(m.id ?? '').trim()).length;
  countEl.textContent = `已选 ${n} 个新模型（当前已有 ${existingNonEmpty} 个，上限 64 个）`;
  confirmBtn.disabled = n === 0;
}

function getFilteredFetchedModels() {
  const q = llmEl('llmFetchModelsSearch').value.trim().toLowerCase();
  if (!q) return llmFetchedModels;
  return llmFetchedModels.filter((m) =>
    m.id.toLowerCase().includes(q)
    || (m.label && m.label.toLowerCase().includes(q))
    || (m.ownedBy && m.ownedBy.toLowerCase().includes(q))
  );
}

function renderFetchModelsDialogList() {
  const list = llmEl('llmFetchModelsList');
  list.textContent = '';
  const visible = getFilteredFetchedModels();
  if (!visible.length) {
    const empty = document.createElement('p');
    empty.className = 'meta';
    empty.style.padding = '8px';
    empty.textContent = llmFetchedModels.length ? '没有匹配筛选条件的模型。' : '接口未返回任何模型。';
    list.append(empty);
    updateFetchModelsCount();
    return;
  }
  for (const item of visible) {
    const exists = llmFetchedExistingIds.has(item.id);
    const row = document.createElement('label');
    row.className = 'console-dialog-item' + (exists ? ' is-existing' : '');

    const left = document.createElement('span');
    left.style.cssText = 'display:inline-flex;align-items:center;gap:8px;min-width:0;flex:1 1 auto';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.disabled = exists;
    cb.checked = !exists && llmFetchedSelectedIds.has(item.id);
    cb.addEventListener('change', () => {
      if (cb.checked) llmFetchedSelectedIds.add(item.id);
      else llmFetchedSelectedIds.delete(item.id);
      llmEl('llmFetchModelsErr').hidden = true;
      updateFetchModelsCount();
    });
    const textWrap = document.createElement('span');
    textWrap.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
    const strong = document.createElement('strong');
    strong.textContent = item.id;
    textWrap.append(strong);
    if (item.label && item.label !== item.id) {
      const sub = document.createElement('span');
      sub.className = 'meta';
      sub.textContent = `（${item.label}）`;
      textWrap.append(sub);
    }
    left.append(cb, textWrap);

    const right = document.createElement('span');
    right.className = 'meta';
    right.style.cssText = 'flex:0 0 auto;white-space:nowrap';
    right.textContent = exists ? '已存在（跳过不覆盖）' : (item.ownedBy || '大语言模型');

    row.append(left, right);
    list.append(row);
  }
  updateFetchModelsCount();
}

function closeFetchModelsDialog() {
  const dlg = llmEl('llmFetchModelsDialog');
  if (dlg.open) dlg.close();
}

async function openFetchModelsDialog() {
  const btn = llmEl('llmProvFetchModelsBtn');
  const msg = llmEl('llmProvTestMsg');
  const draftProvider = readDraftProviderPayload();
  btn.disabled = true;
  msg.textContent = '正在从 API 获取模型列表…';
  msg.className = 'meta';
  try {
    const r = await api('/api/llm-providers/models', 'POST', {
      providerId: draftProvider.id,
      draftProvider,
    });
    if (!r.ok) throw new Error(r.error || '拉取模型列表失败');
    llmFetchedModels = Array.isArray(r.models) ? r.models : [];
    llmFetchedExistingIds = new Set(llmDraftModels.map((m) => String(m.id ?? '').trim()).filter(Boolean));
    llmFetchedSelectedIds = new Set();
    llmEl('llmFetchModelsSearch').value = '';
    llmEl('llmFetchModelsErr').hidden = true;
    const src = formatLlmCredSource(r.keySource, r.matchedEnv);
    llmEl('llmFetchModelsMeta').textContent = `共获取到 ${llmFetchedModels.length} 个模型（${r.latencyMs}ms，来源=${src}，${r.url || ''}）；已存在的模型会自动跳过不覆盖。`;
    renderFetchModelsDialogList();
    msg.textContent = `✅ 已获取 ${llmFetchedModels.length} 个模型，请在弹窗中勾选添加`;
    msg.className = 'meta ok';
    const dlg = llmEl('llmFetchModelsDialog');
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.setAttribute('open', '');
    llmEl('llmFetchModelsSearch').focus();
  } catch (error) {
    msg.textContent = '❌ ' + (error?.message || '拉取模型列表失败');
    msg.className = 'meta err';
  } finally {
    btn.disabled = false;
  }
}

llmEl('llmProvFetchModelsBtn').addEventListener('click', () => { void openFetchModelsDialog(); });
llmEl('llmFetchModelsSearch').addEventListener('input', renderFetchModelsDialogList);
llmEl('llmFetchModelsSelectAllBtn').addEventListener('click', () => {
  for (const item of getFilteredFetchedModels()) {
    if (!llmFetchedExistingIds.has(item.id)) llmFetchedSelectedIds.add(item.id);
  }
  llmEl('llmFetchModelsErr').hidden = true;
  renderFetchModelsDialogList();
});
llmEl('llmFetchModelsClearBtn').addEventListener('click', () => {
  for (const item of getFilteredFetchedModels()) llmFetchedSelectedIds.delete(item.id);
  llmEl('llmFetchModelsErr').hidden = true;
  renderFetchModelsDialogList();
});
llmEl('llmFetchModelsCloseBtn').addEventListener('click', closeFetchModelsDialog);
llmEl('llmFetchModelsCancelBtn').addEventListener('click', closeFetchModelsDialog);
llmEl('llmFetchModelsDialog').addEventListener('click', (event) => {
  if (event.target === llmEl('llmFetchModelsDialog')) closeFetchModelsDialog();
});
llmEl('llmFetchModelsConfirmBtn').addEventListener('click', () => {
  const existingSet = new Set(llmDraftModels.map((m) => String(m.id ?? '').trim()).filter(Boolean));
  const toAdd = [];
  let skipped = 0;
  for (const item of llmFetchedModels) {
    if (!llmFetchedSelectedIds.has(item.id)) continue;
    if (existingSet.has(item.id)) {
      skipped += 1;
      continue;
    }
    existingSet.add(item.id);
    toAdd.push({
      id: item.id,
      label: item.label || '',
      kind: 'llm',
      supportsImages: true,
      reasoningEffort: '',
      temperature: null,
      maxTokens: null,
    });
  }
  const nonEmptyCount = llmDraftModels.filter((m) => String(m.id ?? '').trim()).length;
  if (nonEmptyCount + toAdd.length > 64) {
    const errEl = llmEl('llmFetchModelsErr');
    errEl.textContent = `单个供应商最多配置 64 个模型（当前已有 ${nonEmptyCount} 个，本次选择 ${toAdd.length} 个），请减少勾选数量。`;
    errEl.hidden = false;
    return;
  }
  // Drop untouched empty placeholder rows when importing real models, keeping all existing models intact.
  if (toAdd.length) {
    llmDraftModels = llmDraftModels.filter((m) => String(m.id ?? '').trim());
    llmDraftModels.push(...toAdd);
    renderProviderModelRows();
  }
  closeFetchModelsDialog();
  const msg = llmEl('llmProvTestMsg');
  msg.textContent = `✅ 已添加 ${toAdd.length} 个新模型${skipped ? `（跳过 ${skipped} 个已存在模型）` : ''}，请检查类型并点「保存供应商」`;
  msg.className = 'meta ok';
});
llmEl('llmProvSaveBtn').addEventListener('click', () => { void saveLlmProvider(); });
llmEl('llmProvResetBtn').addEventListener('click', resetLlmProviderEditor);
for (const modeId of ['llmRouteCuratorMode', 'llmRouteLearnTextMode', 'llmRouteLearnVisionMode', 'llmRouteOrganizerMode']) {
  llmEl(modeId).addEventListener('change', syncLlmRoutesVisibility);
}
llmEl('llmRoutesSaveBtn').addEventListener('click', () => { void saveLlmRoutes(); });

// ── 决策模型预筛与角色唤醒画像（/api/decision/*） ────────────────────────────
let decisionCatalogSnapshot = null;

function mergeProviderOptionsForDecision(registryProviders) {
  const mainSel = decisionEl('decisionProvider');
  const prevMain = mainSel.value;
  mainSel.textContent = '';
  const seenMain = new Set();
  const addOpt = (sel, value, label) => {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    sel.append(opt);
  };
  for (const p of Array.isArray(registryProviders) ? registryProviders : []) {
    if (!p?.id || seenMain.has(p.id)) continue;
    const hasDec = (p.models || []).some((m) => m.kind === 'decision') || p.isOpenCode || Boolean(p.effectiveSystemOneUrl);
    if (!hasDec) continue;
    seenMain.add(p.id);
    addOpt(mainSel, p.id, `${p.name}（${p.presetLabel || p.preset}）`);
  }
  if (!seenMain.has('opencode-go')) addOpt(mainSel, 'opencode-go', 'OpenCode Go（默认・包月免会话头）');
  if (!seenMain.has('opencode-console')) addOpt(mainSel, 'opencode-console', 'OpenCode Console（按量扩展）');
  addOpt(mainSel, 'custom', '独立自定义 HTTPS 端点');
  if ([...mainSel.options].some((o) => o.value === prevMain)) mainSel.value = prevMain;

  const roleSel = decisionEl('decisionRoleProvider');
  const prevRole = roleSel.value;
  roleSel.textContent = '';
  const seenRole = new Set();
  for (const p of Array.isArray(registryProviders) ? registryProviders : []) {
    if (!p?.id || seenRole.has(p.id)) continue;
    const hasLlm = (p.models || []).some((m) => m.kind === 'llm') || p.isOpenCode || Boolean(p.effectiveChatUrl);
    if (!hasLlm) continue;
    seenRole.add(p.id);
    addOpt(roleSel, p.id, `${p.name}（供应商库・${p.presetLabel || p.preset}）`);
  }
  if (!seenRole.has('opencode-go')) addOpt(roleSel, 'opencode-go', 'OpenCode Go（默认・真实头直连）');
  if (!seenRole.has('opencode-console')) addOpt(roleSel, 'opencode-console', 'OpenCode Console（按量直连）');
  addOpt(roleSel, 'memory_llm', '复用长期记忆 LLM（A_Memorix providers.llm）');
  addOpt(roleSel, 'custom', '独立自定义 OpenAI 兼容端点');
  addOpt(roleSel, 'off', '关闭（仅向决策模型传当前角色名）');
  if ([...roleSel.options].some((o) => o.value === prevRole)) roleSel.value = prevRole;
}

function decisionModelsForSelectedProvider(baseItems, providerId, kind = 'decision') {
  const regList = kind === 'llm'
    ? (decisionCatalogSnapshot?.registryLlmModels || [])
    : (decisionCatalogSnapshot?.registryDecisionModels || []);
  const matching = regList
    .filter((m) => m.providerId === providerId)
    .map((m) => ({
      id: m.modelId,
      label: `${m.modelId}${m.label && m.label !== m.modelId ? `（${m.label}）` : ''}（供应商库${m.supportsImages ? '·图' : ''}）`,
    }));
  const seen = new Set(matching.map((m) => m.id));
  const merged = [...matching];
  for (const item of Array.isArray(baseItems) ? baseItems : []) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}

function decisionEl(id) { return document.getElementById(id); }

function populateDecisionModelSelect(selectId, wrapId, customId, items, currentValue, { allowEmpty = false, emptyLabel = '不使用兜底（直接放行）' } = {}) {
  const select = decisionEl(selectId);
  const wrap = decisionEl(wrapId);
  const custom = decisionEl(customId);
  const list = Array.isArray(items) ? items : [];
  select.replaceChildren();
  if (allowEmpty) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = emptyLabel;
    select.append(opt);
  }
  const ids = new Set();
  for (const item of list) {
    const opt = document.createElement('option');
    opt.value = item.id;
    opt.textContent = item.label || item.id;
    select.append(opt);
    ids.add(item.id);
  }
  const customOpt = document.createElement('option');
  customOpt.value = '__custom__';
  customOpt.textContent = '自定义模型 ID…';
  select.append(customOpt);

  const val = String(currentValue ?? '').trim();
  if (!val && allowEmpty) {
    select.value = '';
    wrap.hidden = true;
    custom.value = '';
  } else if (ids.has(val)) {
    select.value = val;
    wrap.hidden = true;
    custom.value = '';
  } else {
    select.value = '__custom__';
    wrap.hidden = false;
    custom.value = val;
  }
}

function readDecisionModelSelect(selectId, customId) {
  const val = decisionEl(selectId).value;
  return val === '__custom__' ? decisionEl(customId).value.trim() : val;
}

function syncDecisionFieldVisibility() {
  decisionEl('decisionEndpointWrap').hidden = decisionEl('decisionProvider').value !== 'custom';
  decisionEl('decisionRoleCustomFields').hidden = decisionEl('decisionRoleProvider').value !== 'custom';
  const pairs = [
    ['decisionRoleModelSelect', 'decisionRoleModelCustomWrap'],
    ['decisionWakeModelSelect', 'decisionWakeModelCustomWrap'],
    ['decisionWakeFallbackSelect', 'decisionWakeFallbackCustomWrap'],
    ['decisionCuratorModelSelect', 'decisionCuratorModelCustomWrap'],
    ['decisionCuratorFallbackSelect', 'decisionCuratorFallbackCustomWrap'],
    ['decisionStickerModelSelect', 'decisionStickerModelCustomWrap'],
    ['decisionStickerFallbackSelect', 'decisionStickerFallbackCustomWrap'],
  ];
  for (const [selId, wrapId] of pairs) {
    decisionEl(wrapId).hidden = decisionEl(selId).value !== '__custom__';
  }
}

function renderDecisionTable(headers, rows, emptyText) {
  if (!rows.length) {
    const p = document.createElement('p');
    p.className = 'meta';
    p.textContent = emptyText;
    return p;
  }
  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const htr = document.createElement('tr');
  for (const h of headers) {
    const th = document.createElement('th');
    th.textContent = h;
    htr.append(th);
  }
  thead.append(htr);
  const tbody = document.createElement('tbody');
  for (const r of rows) {
    const tr = document.createElement('tr');
    for (const cell of r) {
      const td = document.createElement('td');
      td.textContent = String(cell);
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(thead, tbody);
  return table;
}

function renderDecisionRuntime(data) {
  const wrap = decisionEl('decisionRuntimeStatus');
  wrap.replaceChildren();
  const guard = data.usageGuard || {};
  const rt = data.runtime || {};
  const lastUsage = guard.lastStatus;
  const usageLine = document.createElement('p');
  usageLine.className = 'meta';
  if (guard.supported && lastUsage) {
    const parts = [
      lastUsage.rollingPercent != null ? `5h ${lastUsage.rollingPercent.toFixed(1)}%` : null,
      lastUsage.weeklyPercent != null ? `周 ${lastUsage.weeklyPercent.toFixed(1)}%` : null,
      lastUsage.monthlyPercent != null ? `月 ${lastUsage.monthlyPercent.toFixed(1)}%` : null,
    ].filter(Boolean);
    usageLine.textContent = `OpenCode Go 额度监控：${parts.join(' · ') || '已查询'}（最高 ${Number(lastUsage.maxPercent || 0).toFixed(1)}%）`;
  } else {
    usageLine.textContent = guard.supported
      ? 'OpenCode Go 额度监控：已开启（按 5 分钟冷却在调用前探测）'
      : 'Go 额度监控：当前供应商不适用（仅 OpenCode Go 支持）';
  }
  wrap.append(usageLine);

  if (rt.quotaPaused) {
    const q = document.createElement('p');
    q.className = 'err';
    q.textContent = `配额/双 429 保护暂停中：剩余约 ${Math.ceil((rt.quotaRemainingMs || 0) / 1000)} 秒（${rt.quotaPauseReason || '已放行主流程'}）`;
    wrap.append(q);
  }

  const rows = (rt.breakers || []).map((b) => [
    b.kind === 'policy' ? '400 风控' : '429 限流',
    b.scopeKey || '-',
    b.model || '-',
    b.open ? `已熔断（剩 ${Math.ceil((b.remainingMs || 0) / 60000)} 分钟）` : `累计 ${b.failures} 次`,
    b.lastError || '-',
  ]);
  wrap.append(renderDecisionTable(['类型', '作用域', '主模型', '状态', '最近原因'], rows, '当前所有模型均正常工作，无活跃 400 / 429 熔断。'));
}

function renderDecisionMetrics(data) {
  const wrap = decisionEl('decisionMetricsSummary');
  wrap.replaceChildren();
  const m = data.metrics || {};
  const summary = document.createElement('p');
  summary.className = 'meta';
  summary.textContent = `总请求：${m.totalCalls || 0} 次 ｜ 触发兜底：${m.fallbackCalls || 0} 次 ｜ 保护放行：${m.failOpenCount || 0} 次 ｜ 累计估算 Go allowance：$${Number(m.allowanceUsd || 0).toFixed(4)}`;
  wrap.append(summary);

  const gw = m.groupWake || {};
  const hot = gw.matrix?.hot || {};
  const cold = gw.matrix?.cold || {};
  const wakeRows = [
    ['热群（groupFollowup）', `${hot.wake?.replied || 0} / ${hot.wake?.silent || 0}`, `${hot.defer?.replied || 0} / ${hot.defer?.silent || 0}`, `${hot.ignore?.replied || 0} / ${hot.ignore?.silent || 0}`],
    ['冷群（groupActivity）', `${cold.wake?.replied || 0} / ${cold.wake?.silent || 0}`, `${cold.defer?.replied || 0} / ${cold.defer?.silent || 0}`, `${cold.ignore?.replied || 0} / ${cold.ignore?.silent || 0}`],
  ];
  const hWake = document.createElement('h4');
  hWake.textContent = `模块 A 群聊读空气对照（评估 ${gw.evaluated || 0} 次 ｜ 冷群单表情直忽略 ${gw.coldFastPathIgnored || 0} 次 ｜ 拟抑制实际回复/沉默：${gw.wouldSuppressReplied || 0} / ${gw.wouldSuppressSilent || 0}）`;
  wrap.append(hWake, renderDecisionTable(['场景', '拟唤醒(回/静)', '拟延后(回/静)', '拟忽略(回/静)'], wakeRows, ''));

  const mc = m.memoryCurator || {};
  const mcRows = Object.entries(mc.buckets || {}).map(([thr, b]) => [
    `>= ${thr}`,
    `${b.keepPruned || 0} / ${mc.totalKeep || 0}`,
    `${b.nonKeepPruned || 0} / ${mc.totalNonKeep || 0}`,
  ]);
  const hCurator = document.createElement('h4');
  hCurator.textContent = `模块 B 旧记忆粗筛分档标定（qq/ 评估 ${mc.evaluated || 0} 次 ｜ 跳过自身经历 ${mc.skippedAssistant || 0} 次 ｜ 一致 ${mc.exactMatches || 0} 次）`;
  wrap.append(hCurator, renderDecisionTable(['keep 门槛', '真实 keep 命中', '非 keep 误剪'], mcRows, '暂无对照样本。'));

  const sf = m.stickerFilter || {};
  const sfRows = [[
    sf.evaluated || 0,
    sf.wouldReject || 0,
    sf.rejected || 0,
    `${sf.rejectMatchedNotSticker || 0} 对 / ${sf.rejectMissedRealSticker || 0} 误杀`,
    `${sf.passWasSticker || 0} 表情 / ${sf.passNotSticker || 0} 非表情`,
  ]];
  const hSticker = document.createElement('h4');
  hSticker.textContent = '模块 C 表情图预筛对照';
  wrap.append(hSticker, renderDecisionTable(['已筛图数', '拟拦截', '实拦截', '拒识复核', '放行复核'], sfRows, ''));

  const evRows = (m.recentEvents || []).slice().reverse().slice(0, 12).map((e) => [
    new Date(e.at).toLocaleTimeString(),
    e.module,
    e.mode || '-',
    e.result + (e.confidence ? ` (${Number(e.confidence).toFixed(2)})` : ''),
    e.usedModel + (e.usedFallback ? ' [兜底]' : ''),
    (e.dryRun ? '[旁路] ' : '') + (e.outcome || ''),
  ]);
  const hEv = document.createElement('h4');
  hEv.textContent = '最近匿名决策摘要（零聊天正文）';
  wrap.append(hEv, renderDecisionTable(['时间', '模块', '模式', '结果', '执行模型', '处置'], evRows, '暂无最近调用记录。'));
}

async function refreshDecisionStatus(loadForm = true) {
  const statusEl = decisionEl('decisionStatusText');
  try {
    const resp = await api('/api/decision/status');
    if (!resp.ok || !resp.decision) throw new Error(resp.error || '无法读取决策状态');
    const data = resp.decision;
    const cfg = data.config || {};
    const cred = data.credentials || {};
    const rp = data.roleProfile || {};
    const cat = data.catalog?.models || {};
    decisionCatalogSnapshot = data.catalog || {};

    statusEl.textContent = cfg.enabled
      ? `已启用（${cfg.provider}）｜ 群聊:${cfg.modules?.groupWake?.enabled ? (cfg.modules.groupWake.dryRun ? '旁路' : '生效') : '关'} · 旧记忆:${cfg.modules?.memoryCurator?.enabled ? (cfg.modules.memoryCurator.dryRun ? '旁路' : '生效') : '关'} · 表情筛:${cfg.modules?.stickerFilter?.enabled ? (cfg.modules.stickerFilter.dryRun ? '旁路' : '生效') : '关'}`
      : '未启用（主流程保持原逻辑运行）';
    statusEl.className = cfg.enabled ? 'meta ok' : 'meta';

    const sourceNames = { secrets: '控制台密钥库', 'provider-registry': '供应商密钥库', 'decision-secrets': '决策密钥库', config: 'config.json', env: '环境变量', 'dsh-credentials': 'DSH 凭据库', draft: '本次输入', none: '未配置' };
    const formatCredSource = (src, matched) => {
      const label = sourceNames[src] || src;
      return matched ? `${label} (${matched})` : label;
    };
    decisionEl('decisionApiKeyStatus').textContent = `决策 Key 状态：${cred.apiKeyConfigured ? `已就绪（来源：${formatCredSource(cred.apiKeySource, cred.apiKeyEnvMatched)}，不回显）` : '尚未配置'} ｜ 提炼 Key：${cred.roleApiKeyConfigured ? `已就绪（${formatCredSource(cred.roleApiKeySource, cred.roleApiKeyEnvMatched)}）` : '尚未配置'} ｜ A_Memorix LLM：${cred.roleMemoryLlmReady ? '可用作回退' : '未配置'}`;

    decisionEl('decisionRolePreviewMeta').textContent = rp.activeRole
      ? `当前人格：${rp.activeRole}（卡哈希 ${rp.activeHash || '-'}）｜ 缓存状态：${rp.cached ? '已命中最新哈希' : '待生成或已回退'} ｜ 字数：${rp.profileChars || 0} ｜ 源：${rp.source || '-'}`
      : '当前未启用任何人格卡';
    decisionEl('decisionRolePreviewText').textContent = rp.profileText || '（暂无缓存摘要；启用并配置好密钥后会在换卡/改卡时自动提炼）';

    if (loadForm) {
      mergeProviderOptionsForDecision(data.catalog?.registryProviders || []);
      decisionEl('decisionEnabled').checked = cfg.enabled === true;
      decisionEl('decisionProvider').value = cfg.provider || 'opencode-go';
      decisionEl('decisionEndpoint').value = cfg.endpoint || '';
      decisionEl('decisionApiKey').value = '';
      decisionEl('decisionClearApiKey').checked = false;
      decisionEl('decisionApiKeyEnv').value = cfg.apiKeyEnv || 'OPENCODE_API_KEY';
      decisionEl('decisionTimeoutMs').value = Number(cfg.timeoutMs || 5000);
      decisionEl('decisionBreakerThreshold').value = Number(cfg.breakers?.threshold || 5);
      decisionEl('decisionBreakerCooldownMin').value = Math.round(Number(cfg.breakers?.cooldownMs || 3600000) / 60000);
      decisionEl('decisionQuotaPauseMin').value = Math.round(Number(cfg.breakers?.quotaPauseMs || 300000) / 60000);
      decisionEl('decisionUsageGuardEnabled').checked = cfg.usageGuard?.enabled !== false;
      decisionEl('decisionUsageGuardPercent').value = Number(cfg.usageGuard?.pauseAtPercent || 85);

      const rpCfg = cfg.roleProfile || {};
      decisionEl('decisionRoleProvider').value = rpCfg.provider || 'opencode-go';
      const roleModelItems = decisionModelsForSelectedProvider(cat.roleProfile || [], decisionEl('decisionRoleProvider').value, 'llm');
      populateDecisionModelSelect('decisionRoleModelSelect', 'decisionRoleModelCustomWrap', 'decisionRoleModelCustom', roleModelItems, rpCfg.model || 'gemini-4-argon');
      decisionEl('decisionRoleFallbackMemory').checked = rpCfg.fallbackToMemoryLlm !== false;
      decisionEl('decisionRoleMaxChars').value = Number(rpCfg.maxChars || 800);
      decisionEl('decisionRoleTimeoutMs').value = Number(rpCfg.timeoutMs || 15000);
      decisionEl('decisionRoleEndpoint').value = rpCfg.endpoint || '';
      decisionEl('decisionRoleApiKey').value = '';
      decisionEl('decisionRoleClearApiKey').checked = false;
      decisionEl('decisionRoleApiKeyEnv').value = rpCfg.apiKeyEnv || '';

      const selectedDecProvider = decisionEl('decisionProvider').value;
      const gw = cfg.modules?.groupWake || {};
      decisionEl('decisionWakeEnabled').checked = gw.enabled === true;
      decisionEl('decisionWakeDryRun').checked = gw.dryRun !== false;
      const gwItems = decisionModelsForSelectedProvider(cat.groupWake || [], selectedDecProvider, 'decision');
      populateDecisionModelSelect('decisionWakeModelSelect', 'decisionWakeModelCustomWrap', 'decisionWakeModelCustom', gwItems, gw.model || 'gemini-decision-1');
      populateDecisionModelSelect('decisionWakeFallbackSelect', 'decisionWakeFallbackCustomWrap', 'decisionWakeFallbackCustom', gwItems, gw.fallbackModel ?? 'jev-1.14', { allowEmpty: true });
      decisionEl('decisionWakeIgnoreConfidence').value = Number(gw.ignoreConfidence ?? 0.78);
      decisionEl('decisionWakeContextMessages').value = Number(gw.contextMessages ?? 10);
      decisionEl('decisionWakeIncludeImages').checked = gw.includeImages !== false;
      decisionEl('decisionWakeMaxImages').value = Number(gw.maxImages ?? 2);
      decisionEl('decisionWakeIgnoreIdleLoneSticker').checked = gw.ignoreIdleLoneSticker !== false;

      const mc = cfg.modules?.memoryCurator || {};
      decisionEl('decisionCuratorEnabled').checked = mc.enabled === true;
      decisionEl('decisionCuratorDryRun').checked = mc.dryRun !== false;
      const mcItems = decisionModelsForSelectedProvider(cat.memoryCurator || [], selectedDecProvider, 'decision');
      populateDecisionModelSelect('decisionCuratorModelSelect', 'decisionCuratorModelCustomWrap', 'decisionCuratorModelCustom', mcItems, mc.model || 'jev-1.14');
      populateDecisionModelSelect('decisionCuratorFallbackSelect', 'decisionCuratorFallbackCustomWrap', 'decisionCuratorFallbackCustom', mcItems, mc.fallbackModel ?? '', { allowEmpty: true });
      decisionEl('decisionCuratorSkipAssistant').checked = mc.skipAssistantOrigin !== false;
      decisionEl('decisionCuratorKeepConfidence').value = Number(mc.keepConfidence ?? 0.65);

      const sf = cfg.modules?.stickerFilter || {};
      decisionEl('decisionStickerEnabled').checked = sf.enabled === true;
      decisionEl('decisionStickerDryRun').checked = sf.dryRun !== false;
      const sfItems = decisionModelsForSelectedProvider(cat.stickerFilter || [], selectedDecProvider, 'decision');
      populateDecisionModelSelect('decisionStickerModelSelect', 'decisionStickerModelCustomWrap', 'decisionStickerModelCustom', sfItems, sf.model || 'gpt-6-luna-decision');
      populateDecisionModelSelect('decisionStickerFallbackSelect', 'decisionStickerFallbackCustomWrap', 'decisionStickerFallbackCustom', sfItems, sf.fallbackModel ?? 'gemini-decision-1', { allowEmpty: true });
      decisionEl('decisionStickerRejectConfidence').value = Number(sf.rejectConfidence ?? 0.85);
      decisionEl('decisionStickerMaxProb').value = Number(sf.maxStickerProb ?? 0.20);
      decisionEl('decisionStickerMaxDim').value = Number(sf.maxDimension ?? 512);

      syncDecisionFieldVisibility();
    }

    renderDecisionRuntime(data);
    renderDecisionMetrics(data);
    const tr = data.dryRunTraces || {};
    const traceMeta = decisionEl('decisionTracesMeta');
    if (traceMeta) {
      traceMeta.textContent = tr.file
        ? `当前本地已记录 ${Number(tr.count || 0)} / ${Number(tr.maxLines || 500)} 条（进行中观测 ${Number(tr.pendingCount || 0)} 条，文件 ${tr.file}，状态=${tr.enabled ? '录制中' : '未开启或已切拦截'}）。`
        : '本地 trace 文件未启用。';
    }
  } catch (error) {
    statusEl.textContent = '读取决策模型状态失败：' + (error?.message || '未知错误');
    statusEl.className = 'meta err';
  }
}

async function saveDecisionSettings() {
  const msg = decisionEl('decisionSaveMsg');
  const btn = decisionEl('decisionSaveBtn');
  btn.disabled = true;
  msg.textContent = '正在校验并保存…';
  msg.className = 'meta';
  try {
    const resp = await api('/api/decision/settings', 'POST', {
      enabled: decisionEl('decisionEnabled').checked,
      provider: decisionEl('decisionProvider').value,
      endpoint: decisionEl('decisionEndpoint').value.trim(),
      apiKey: document.getElementById('decisionApiKey').value,
      clearApiKey: decisionEl('decisionClearApiKey').checked,
      apiKeyEnv: decisionEl('decisionApiKeyEnv').value.trim(),
      timeoutMs: Number(decisionEl('decisionTimeoutMs').value),
      usageGuard: {
        enabled: decisionEl('decisionUsageGuardEnabled').checked,
        pauseAtPercent: Number(decisionEl('decisionUsageGuardPercent').value),
      },
      breakers: {
        threshold: Number(decisionEl('decisionBreakerThreshold').value),
        cooldownMs: Number(decisionEl('decisionBreakerCooldownMin').value) * 60000,
        quotaPauseMs: Number(decisionEl('decisionQuotaPauseMin').value) * 60000,
      },
      roleProfile: {
        provider: decisionEl('decisionRoleProvider').value,
        model: readDecisionModelSelect('decisionRoleModelSelect', 'decisionRoleModelCustom'),
        fallbackToMemoryLlm: decisionEl('decisionRoleFallbackMemory').checked,
        endpoint: decisionEl('decisionRoleEndpoint').value.trim(),
        apiKey: document.getElementById('decisionRoleApiKey').value,
        clearApiKey: decisionEl('decisionRoleClearApiKey').checked,
        apiKeyEnv: decisionEl('decisionRoleApiKeyEnv').value.trim(),
        maxChars: Number(decisionEl('decisionRoleMaxChars').value),
        timeoutMs: Number(decisionEl('decisionRoleTimeoutMs').value),
      },
      modules: {
        groupWake: {
          enabled: decisionEl('decisionWakeEnabled').checked,
          dryRun: decisionEl('decisionWakeDryRun').checked,
          model: readDecisionModelSelect('decisionWakeModelSelect', 'decisionWakeModelCustom'),
          fallbackModel: readDecisionModelSelect('decisionWakeFallbackSelect', 'decisionWakeFallbackCustom'),
          ignoreConfidence: Number(decisionEl('decisionWakeIgnoreConfidence').value),
          contextMessages: Number(decisionEl('decisionWakeContextMessages').value),
          includeImages: decisionEl('decisionWakeIncludeImages').checked,
          maxImages: Number(decisionEl('decisionWakeMaxImages').value),
          ignoreIdleLoneSticker: decisionEl('decisionWakeIgnoreIdleLoneSticker').checked,
        },
        memoryCurator: {
          enabled: decisionEl('decisionCuratorEnabled').checked,
          dryRun: decisionEl('decisionCuratorDryRun').checked,
          model: readDecisionModelSelect('decisionCuratorModelSelect', 'decisionCuratorModelCustom'),
          fallbackModel: readDecisionModelSelect('decisionCuratorFallbackSelect', 'decisionCuratorFallbackCustom'),
          skipAssistantOrigin: decisionEl('decisionCuratorSkipAssistant').checked,
          keepConfidence: Number(decisionEl('decisionCuratorKeepConfidence').value),
        },
        stickerFilter: {
          enabled: decisionEl('decisionStickerEnabled').checked,
          dryRun: decisionEl('decisionStickerDryRun').checked,
          model: readDecisionModelSelect('decisionStickerModelSelect', 'decisionStickerModelCustom'),
          fallbackModel: readDecisionModelSelect('decisionStickerFallbackSelect', 'decisionStickerFallbackCustom'),
          rejectConfidence: Number(decisionEl('decisionStickerRejectConfidence').value),
          maxStickerProb: Number(decisionEl('decisionStickerMaxProb').value),
          maxDimension: Number(decisionEl('decisionStickerMaxDim').value),
        },
      },
    });
    if (!resp.ok) throw new Error(resp.error || '保存失败');
    await refreshDecisionStatus(true);
    msg.textContent = '✅ 决策模型配置已保存并立即生效（密钥不回显）';
    msg.className = 'meta ok';
  } catch (error) {
    msg.textContent = '❌ ' + (error?.message || '保存失败');
    msg.className = 'meta err';
  } finally {
    btn.disabled = false;
  }
}

document.getElementById('decisionRefresh').addEventListener('click', () => refreshDecisionStatus(true));
document.getElementById('decisionSaveBtn').addEventListener('click', saveDecisionSettings);
document.getElementById('decisionProvider').addEventListener('change', () => {
  const p = decisionEl('decisionProvider').value;
  const cat = decisionCatalogSnapshot?.models || {};
  const repop = (selId, wrapId, customId, base, allowEmpty) => {
    const cur = readDecisionModelSelect(selId, customId);
    populateDecisionModelSelect(selId, wrapId, customId, decisionModelsForSelectedProvider(base, p, 'decision'), cur, { allowEmpty });
  };
  repop('decisionWakeModelSelect', 'decisionWakeModelCustomWrap', 'decisionWakeModelCustom', cat.groupWake || [], false);
  repop('decisionWakeFallbackSelect', 'decisionWakeFallbackCustomWrap', 'decisionWakeFallbackCustom', cat.groupWake || [], true);
  repop('decisionCuratorModelSelect', 'decisionCuratorModelCustomWrap', 'decisionCuratorModelCustom', cat.memoryCurator || [], false);
  repop('decisionCuratorFallbackSelect', 'decisionCuratorFallbackCustomWrap', 'decisionCuratorFallbackCustom', cat.memoryCurator || [], true);
  repop('decisionStickerModelSelect', 'decisionStickerModelCustomWrap', 'decisionStickerModelCustom', cat.stickerFilter || [], false);
  repop('decisionStickerFallbackSelect', 'decisionStickerFallbackCustomWrap', 'decisionStickerFallbackCustom', cat.stickerFilter || [], true);
  syncDecisionFieldVisibility();
});
document.getElementById('decisionRoleProvider').addEventListener('change', () => {
  const p = decisionEl('decisionRoleProvider').value;
  const cat = decisionCatalogSnapshot?.models || {};
  const cur = readDecisionModelSelect('decisionRoleModelSelect', 'decisionRoleModelCustom');
  populateDecisionModelSelect('decisionRoleModelSelect', 'decisionRoleModelCustomWrap', 'decisionRoleModelCustom', decisionModelsForSelectedProvider(cat.roleProfile || [], p, 'llm'), cur);
  syncDecisionFieldVisibility();
});
for (const selId of [
  'decisionRoleModelSelect',
  'decisionWakeModelSelect',
  'decisionWakeFallbackSelect',
  'decisionCuratorModelSelect',
  'decisionCuratorFallbackSelect',
  'decisionStickerModelSelect',
  'decisionStickerFallbackSelect',
]) {
  document.getElementById(selId).addEventListener('change', syncDecisionFieldVisibility);
}
document.getElementById('decisionClearApiKey').addEventListener('change', (event) => {
  if (event.target.checked) document.getElementById('decisionApiKey').value = '';
});
document.getElementById('decisionRoleClearApiKey').addEventListener('change', (event) => {
  if (event.target.checked) document.getElementById('decisionRoleApiKey').value = '';
});
document.getElementById('decisionTestBtn').addEventListener('click', async () => {
  const btn = document.getElementById('decisionTestBtn');
  const msg = document.getElementById('decisionTestMsg');
  btn.disabled = true;
  msg.textContent = '正在请求测试探测…';
  msg.className = 'meta';
  try {
    const model = readDecisionModelSelect('decisionWakeModelSelect', 'decisionWakeModelCustom');
    const draftVal = document.getElementById('decisionApiKey').value;
    const r = await api('/api/decision/test', 'POST', {
      model,
      provider: decisionEl('decisionProvider').value,
      endpoint: decisionEl('decisionEndpoint').value.trim(),
      apiKey: draftVal,
      clearApiKey: decisionEl('decisionClearApiKey').checked,
      apiKeyEnv: decisionEl('decisionApiKeyEnv').value.trim(),
    });
    if (!r.ok) throw new Error(r.error || '测试失败');
    const sourceNames = { secrets: '控制台密钥库', config: 'config.json', env: '环境变量', 'dsh-credentials': 'DSH 凭据库', draft: '本次输入', none: '未配置' };
    const srcText = (sourceNames[r.keySource] || r.keySource || '-') + (r.matchedEnv ? `(${r.matchedEnv})` : '');
    msg.textContent = `✅ 连通成功（${r.model}，来源=${srcText}，${r.latencyMs}ms，结果=${r.action}(${Number(r.confidence || 0).toFixed(2)})，allowance=$${Number(r.allowanceUsd || 0).toFixed(5)}）`;
    msg.className = 'meta ok';
    await refreshDecisionStatus(false);
  } catch (error) {
    msg.textContent = '❌ ' + (error?.message || '测试失败');
    msg.className = 'meta err';
  } finally {
    btn.disabled = false;
  }
});
document.getElementById('decisionRoleRefreshBtn').addEventListener('click', async () => {
  const btn = document.getElementById('decisionRoleRefreshBtn');
  const msg = document.getElementById('decisionRoleRefreshMsg');
  btn.disabled = true;
  msg.textContent = '正在提炼当前角色卡…';
  msg.className = 'meta';
  try {
    const r = await api('/api/decision/role-profile/refresh', 'POST', {});
    if (!r.ok) throw new Error(r.error || '提炼失败');
    msg.textContent = `✅ 已更新（${r.roleProfile?.profileChars || 0} 字，源=${r.roleProfile?.source || '-'}）`;
    msg.className = 'meta ok';
    await refreshDecisionStatus(false);
  } catch (error) {
    msg.textContent = '❌ ' + (error?.message || '提炼失败');
    msg.className = 'meta err';
  } finally {
    btn.disabled = false;
  }
});
document.getElementById('decisionResetBreakersBtn').addEventListener('click', async () => {
  const msg = document.getElementById('decisionResetBreakersMsg');
  const r = await api('/api/decision/breakers/reset', 'POST', {});
  msg.textContent = r.ok ? '✅ 已清除全部熔断与保护暂停' : '❌ 重置失败';
  msg.className = r.ok ? 'meta ok' : 'meta err';
  if (r.ok) await refreshDecisionStatus(false);
});
document.getElementById('decisionResetMetricsBtn').addEventListener('click', async () => {
  const msg = document.getElementById('decisionResetMetricsMsg');
  const r = await api('/api/decision/metrics/reset', 'POST', {});
  msg.textContent = r.ok ? '✅ 已清空旁路统计' : '❌ 清空失败';
  msg.className = r.ok ? 'meta ok' : 'meta err';
  if (r.ok) await refreshDecisionStatus(false);
});
async function loadDecisionDryRunTraces() {
  const btn = decisionEl('decisionTracesLoadBtn');
  const msg = decisionEl('decisionTracesMsg');
  const out = decisionEl('decisionTracesOutput');
  const meta = decisionEl('decisionTracesMeta');
  btn.disabled = true;
  msg.textContent = '正在加载…';
  msg.className = 'meta';
  try {
    const r = await api('/api/decision/traces?limit=50', 'GET');
    if (!r.ok) throw new Error(r.error || '加载失败');
    const list = Array.isArray(r.traces) ? r.traces : [];
    if (meta) {
      meta.textContent = `本地共 ${Number(r.total || 0)} / ${Number(r.maxLines || 500)} 条，已显示最近 ${list.length} 条（${r.file || 'state/decision-group-wake-dryrun.jsonl'}）。`;
    }
    if (!list.length) {
      out.textContent = '（暂无 dry-run 完整对照记录；开启决策总开关与群聊唤醒预筛且保持 dryRun=true 后，每次群聊评估并结束主回合会落盘一条记录。）';
    } else {
      out.textContent = [...list].reverse().map((item, idx) => {
        const gt = item.groundTruth || {};
        const dec = item.decision || {};
        const ctx = item.context || {};
        const msgs = Array.isArray(ctx.messages)
          ? ctx.messages.map((m) => `  [${m.at || m.ago || ''}] ${m.senderAlias || ''}(${m.senderId || ''}): ${m.text || ''}${Array.isArray(m.stickerNotes) && m.stickerNotes.length ? ' [表情:' + m.stickerNotes.join(';') + ']' : ''}`).join('\n')
          : '';
        const imgs = Array.isArray(ctx.images) && ctx.images.length
          ? '\n  图片元数据(' + ctx.images.length + '): ' + ctx.images.map((im) => `#${im.index} ${im.mimeType} ${im.bytes}B${im.note ? ' (' + im.note + ')' : ''}`).join(' | ')
          : '';
        const replies = Array.isArray(gt.replyTexts) && gt.replyTexts.length ? gt.replyTexts.join(' / ') : '';
        const stickers = Array.isArray(gt.replyStickers) && gt.replyStickers.length ? gt.replyStickers.join(' / ') : '';
        return [
          `=== #${idx + 1} | ${new Date(item.createdAt || 0).toLocaleString()} | ${item.groupKey || ''} (${item.mode || ''}) ===`,
          `决策: action=${dec.action ?? (dec.failOpen ? 'fail-open' : '-')} conf=${Number(dec.confidence || 0).toFixed(2)} rel=${dec.relevance != null ? Number(dec.relevance).toFixed(2) : '-'} interest=${dec.interestScore ?? '-'} wouldSuppress=${Boolean(dec.wouldSuppress)} model=${dec.usedModel || '-'}${dec.usedFallback ? '(fallback)' : ''} (${dec.latencyMs || 0}ms)`,
          `主回合结果: outcome=${gt.outcome || '-'} turnReason=${item.turnReason || '-'} didReadGroup=${Boolean(gt.didReadGroup)} replies=${gt.replyCount || 0} stickers=${gt.stickerCount || 0} latency=${gt.replyLatencyMs != null ? gt.replyLatencyMs + 'ms' : '-'}`,
          replies ? `回复文本: ${replies}` : '',
          stickers ? `回复表情: ${stickers}` : '',
          `画像摘要(${ctx.roleName || '无'}, hash=${ctx.roleProfileHash || '-'}):\n${ctx.roleProfileText || '(空)'}`,
          `群聊输入:\n${msgs}${imgs}`,
        ].filter(Boolean).join('\n');
      }).join('\n\n');
    }
    msg.textContent = `✅ 已加载 ${list.length} 条`;
    msg.className = 'meta ok';
  } catch (error) {
    msg.textContent = '❌ ' + (error?.message || '加载失败');
    msg.className = 'meta err';
  } finally {
    btn.disabled = false;
  }
}
document.getElementById('decisionTracesLoadBtn').addEventListener('click', () => {
  void loadDecisionDryRunTraces();
});
document.getElementById('decisionTracesClearBtn').addEventListener('click', async () => {
  const msg = decisionEl('decisionTracesMsg');
  const r = await api('/api/decision/traces/clear', 'POST', {});
  msg.textContent = r.ok ? '✅ 已清空 Dry-Run 记录' : '❌ 清空失败';
  msg.className = r.ok ? 'meta ok' : 'meta err';
  if (r.ok) {
    const out = decisionEl('decisionTracesOutput');
    if (out) out.textContent = '（记录已清空）';
    await refreshDecisionStatus(false);
  }
});

window.addEventListener('popstate', () => setConsolePage(location.hash.slice(1)));
document.querySelector('.skip-link').addEventListener('click', event => {
  event.preventDefault();
  document.getElementById('mainContent').focus();
  document.getElementById('mainContent').scrollIntoView({ block: 'start', behavior: 'instant' });
});
function updateOverview(status) {
  const connection = document.getElementById('statusText');
  connection.textContent = status.dshReady ? 'DSH 已连接' : 'DSH 未连接';
  connection.className = 'status-badge ' + (status.dshReady ? 'online' : 'offline');
  document.getElementById('metricDsh').textContent = status.dshReady ? '已连接' : '未连接';
  document.getElementById('metricDsh').className = status.dshReady ? 'ok' : 'err';
  document.getElementById('metricDshHint').textContent = status.dshReady ? '桥接状态已同步' : '请检查 DSH 是否运行';
  renderQQHealth(status.qqHealth);
  document.getElementById('metricMode').textContent = status.qqRemindersEnabled === false ? '已关闭' : '按需提醒';
  document.getElementById('metricRole').textContent = '私聊、@、回复/引用、关键词';
  document.getElementById('roleText').textContent = status.role || '无';
  document.getElementById('activity').textContent = status.activity || '（空）';
  document.getElementById('connectionAlert').hidden = true;
}
function setConnectionError(error) {
  document.getElementById('statusText').textContent = '桥接未连接';
  document.getElementById('statusText').className = 'status-badge offline';
  document.getElementById('metricDsh').textContent = '连接中断';
  document.getElementById('metricDsh').className = 'err';
  document.getElementById('metricDshHint').textContent = '当前状态可能已过期';
  // QQ 独立通道状态也一起过期：桥接都联系不上时，别让上一次的连接结论继续挂着。
  document.getElementById('metricQQHealth').textContent = '未知';
  document.getElementById('metricQQHealth').className = '';
  document.getElementById('metricQQHealthHint').textContent = '当前状态可能已过期';
  document.getElementById('qqHealthWarn').style.display = 'none';
  const alert = document.getElementById('connectionAlert');
  alert.textContent = error.message === '未授权' ? '访问令牌无效或已取消输入。请使用启动日志中的控制台链接重新打开。' : '无法连接桥接服务，当前显示的是上次同步结果。请检查桥接是否运行，再点击右上角刷新。';
  alert.hidden = false;
}
document.getElementById('refreshConsole').addEventListener('click', async function () {
  this.disabled = true;
  try {
    await loadPage(currentConsolePage, true);
  } catch (error) {
    setConnectionError(error);
  } finally { this.disabled = false; }
});

// Attach real accessible names to the original form controls, including paired min/max inputs.
document.querySelectorAll('input,select,textarea').forEach(input => {
  if (input.labels?.length || input.hasAttribute('aria-label')) return;
  let label = input.previousElementSibling;
  while (label && label.tagName !== 'LABEL') label = label.previousElementSibling;
  if (label) {
    const siblings = [];
    let next = label.nextElementSibling;
    while (next && next.tagName !== 'LABEL') {
      if (next.matches('input,select,textarea')) siblings.push(next);
      next = next.nextElementSibling;
    }
    input.setAttribute('aria-label', label.textContent.trim() + (siblings.length > 1 ? (siblings.indexOf(input) === 0 ? '（下限）' : '（上限）') : ''));
  } else {
    const sectionLabel = input.closest('section')?.querySelector('h2')?.textContent?.trim();
    const controlLabel = input.placeholder || sectionLabel || input.id.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim();
    input.setAttribute('aria-label', controlLabel || '设置');
  }
});
document.querySelectorAll('.meta[id$="Msg"], .meta[id$="Msg2"]').forEach(el => el.setAttribute('role','status'));
document.getElementById('section-activity').querySelector('h2').dataset.note = '每 3 秒自动同步';

const searchInput = document.getElementById('consoleSearch');
const searchResults = document.getElementById('searchResults');
const featureIndex = Object.entries(consolePages).map(([page, label]) => ({ page, label, target: document.querySelector('[data-page="' + page + '"]') }));
document.querySelectorAll('section[data-page]').forEach(section => {
  const page = section.dataset.page;
  featureIndex.push({ page, label: section.querySelector('h2').textContent, target: section });
  section.querySelectorAll('details.settings-group>summary,input,textarea,select').forEach(el => {
    let label = el.tagName === 'SUMMARY' ? el.textContent : (el.getAttribute('aria-label') || el.labels?.[0]?.textContent || el.placeholder);
    if (label) featureIndex.push({ page, label: label.trim(), target: el });
  });
});
function closeConsoleSearch() { searchResults.hidden = true; searchInput.setAttribute('aria-expanded','false'); }
searchInput.addEventListener('input', () => {
  const query = searchInput.value.trim().toLowerCase();
  searchResults.replaceChildren();
  if (!query) return closeConsoleSearch();
  const matches = featureIndex.filter(entry => (consolePages[entry.page] + entry.label + entry.target.id).toLowerCase().includes(query)).slice(0,12);
  if (!matches.length) { const empty = document.createElement('p'); empty.textContent = '未找到匹配功能，试试「唤醒」「白名单」或「表情」。'; searchResults.append(empty); }
  matches.forEach(entry => {
    const button = document.createElement('button');
    const title = document.createElement('span'); title.textContent = entry.label;
    const caption = document.createElement('small'); caption.textContent = consolePages[entry.page];
    button.append(title,caption);
    button.addEventListener('click', () => {
      navigateTo(new URL('/#' + entry.page, location.href));
      let ancestor = entry.target.closest('details');
      while (ancestor) { ancestor.open = true; ancestor = ancestor.parentElement.closest('details'); }
      entry.target.scrollIntoView({ block:'center', behavior:'instant' });
      if (!entry.target.hasAttribute('tabindex') && !entry.target.matches('input,textarea,select,button,summary')) entry.target.tabIndex = -1;
      entry.target.focus({ preventScroll:true });
      entry.target.classList.add('search-highlight');
      setTimeout(() => entry.target.classList.remove('search-highlight'), 2000);
    });
    searchResults.append(button);
  });
  searchResults.hidden = false;
  searchInput.setAttribute('aria-expanded','true');
});
searchInput.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeConsoleSearch();
  if ((event.key === 'ArrowDown' || event.key === 'Enter') && !searchResults.hidden) { event.preventDefault(); searchResults.querySelector('button')?.focus(); }
});
document.addEventListener('click', event => { if (!event.target.closest('.search-wrap')) closeConsoleSearch(); });
searchResults.addEventListener('keydown', event => { if (event.key === 'Escape') { closeConsoleSearch(); searchInput.focus(); } });

const tokenToggle = document.createElement('button');
tokenToggle.id = 'consoleTokenToggle'; tokenToggle.className = 'small'; tokenToggle.textContent = '显示令牌'; tokenToggle.type = 'button'; tokenToggle.setAttribute('aria-pressed','false');
tokenToggle.addEventListener('click', () => {
  const input = document.getElementById('consoleTokenInput');
  const visible = input.type === 'password';
  input.type = visible ? 'text' : 'password';
  tokenToggle.textContent = visible ? '隐藏令牌' : '显示令牌';
  tokenToggle.setAttribute('aria-pressed',String(visible));
});
document.getElementById('consoleTokenInput').after(tokenToggle);
// ── 消耗走势图（手写 SVG） ───────────────────────────────────────────────
// 为什么不用图表库：控制台 CSP 是 default-src 'self'，不能引外部脚本；
// 而 SVG 用 document.createElementNS 生成既没有 innerHTML 转义风险，
// 也能直接用 CSS 变量跟随深浅主题。
let usageChartHours = 24;
let usageChartMetric = 'cost';
let usageChartData = null;

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(name, attrs = {}) {
  const node = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}
function usageBucketValue(b, metric) {
  return Number(metric === 'tokens' ? b.tokens : metric === 'legacy' ? b.legacyCost : b.cost) || 0;
}
function usageMetricLabel(metric) {
  return metric === 'tokens' ? 'token' : '花费';
}
function usageAxisValue(v, metric, sym) {
  if (metric === 'tokens') return usageNum(v);
  if (v === 0) return sym + '0';
  return v < 0.01 ? sym + v.toFixed(4) : sym + v.toFixed(2);
}
function usageBucketClock(ms, bucketMs) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  // 桶宽 ≥ 1 天时只显示日期，否则显示「日 时:分」，跨天也能分辨。
  if (bucketMs >= 24 * 3600 * 1000) return `${d.getMonth() + 1}/${d.getDate()}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function renderUsageChart(series) {
  const box = document.getElementById('usageChart');
  const totalEl = document.getElementById('usageChartTotal');
  const hintEl = document.getElementById('usageChartHint');
  const noteEl = document.getElementById('usageChartNote');
  usageChartData = series;
  const sym = usageChartMetric === 'legacy' ? series?.legacySymbol || '¥' : '$';
  const buckets = Array.isArray(series?.buckets) ? series.buckets : [];
  if (!buckets.length) {
    box.innerHTML = '';
    box.textContent = '暂无数据';
    totalEl.textContent = '—';
    hintEl.textContent = '还没有用量记录';
    noteEl.textContent = '';
    return;
  }
  const metric = usageChartMetric;
  const values = buckets.map((b) => usageBucketValue(b, metric));
  const max = Math.max(...values, 0);
  // 全零时给一个假上限，避免除零；同时让空图看起来是"平"的而不是报错。
  const scaleMax = max > 0 ? max : 1;

  const W = 960;
  const H = 240;
  const padL = 62;
  const padR = 12;
  const padT = 12;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const step = plotW / buckets.length;
  const barW = Math.max(2, step * 0.72);

  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${usageMetricLabel(metric)}随时间的走势图` });

  // 横向网格 + 纵轴刻度（3 条线即可：0 / 一半 / 最大）
  // 窗口内完全没有用量时（max === 0）三条刻度都写 0：不能编出一个 ¥1 的假量程，
  // 那会让人以为"有量但很小"。
  for (let i = 0; i <= 2; i += 1) {
    const y = padT + plotH - (plotH * i) / 2;
    svg.appendChild(svgEl('line', { class: 'usage-grid', x1: padL, y1: y, x2: W - padR, y2: y }));
    const label = svgEl('text', { class: 'usage-axis', x: padL - 8, y: y + 3, 'text-anchor': 'end' });
    label.textContent = usageAxisValue(max > 0 ? (scaleMax * i) / 2 : 0, metric, sym);
    svg.appendChild(label);
  }

  // 每个柱子表示一段时间的调用。
  for (let i = 0; i < buckets.length; i += 1) {
    const b = buckets[i];
    const v = values[i];
    const x = padL + i * step + (step - barW) / 2;
    const h = v > 0 ? Math.max(1.5, (v / scaleMax) * plotH) : 0;
    const tooltip = svgEl('title');
    tooltip.textContent = `${usageBucketClock(b.t, series.bucketMs)}\n${usageMetricLabel(metric)}：${usageAxisValue(v, metric, sym)}`
      + `\n未命中输入：${usageNum(b.cacheMiss)} ｜ 命中输入：${usageNum(b.cacheHit)} ｜ 输出：${usageNum(b.output)}`
      + `\n步数：${usageNum(b.steps)} ｜ 轮次：${usageNum(b.turns)}`
      + (b.keys?.length ? `\n功能：${b.keys.map(usageFeature).join('、')}` : '');
    if (h > 0) {
      const rect = svgEl('rect', { x, y: padT + plotH - h, width: barW, height: h, rx: 2, class: 'usage-bar' });
      rect.appendChild(tooltip);
      svg.appendChild(rect);
    }
    // 透明命中区让空桶也能显示时间。
    const hit = svgEl('rect', { x: padL + i * step, y: padT, width: step, height: plotH, class: 'usage-hit' });
    hit.appendChild(tooltip.cloneNode(true));
    svg.appendChild(hit);
  }

  // 横轴：最多 6 个刻度，避免挤在一起
  const tickEvery = Math.max(1, Math.ceil(buckets.length / 6));
  for (let i = 0; i < buckets.length; i += tickEvery) {
    const label = svgEl('text', { class: 'usage-axis', x: padL + i * step + step / 2, y: H - padB + 16, 'text-anchor': 'middle' });
    label.textContent = usageBucketClock(buckets[i].t, series.bucketMs);
    svg.appendChild(label);
  }

  box.innerHTML = '';
  box.appendChild(svg);

  const windowTotal = buckets.reduce((sum, b) => sum + usageBucketValue(b, metric), 0);
  totalEl.textContent = metric === 'tokens' ? `${usageNum(windowTotal)} token` : usageMoney(windowTotal, sym);
  hintEl.textContent = `每格 ${Math.round(series.bucketMs / 60000)} 分钟`;
  noteEl.textContent = series.countedSamples ? '走势只包含有调用时间的记录。' : '所选时间内没有逐次调用记录。';
}

async function refreshUsageChart() {
  try {
    const r = await api(`/api/tokens/series?hours=${usageChartHours}`);
    renderUsageChart(r);
  } catch (error) {
    document.getElementById('usageChart').textContent = `走势读取失败：${error?.message || '未知错误'}`;
  }
}

document.getElementById('usageChartControls').addEventListener('click', (ev) => {
  const hoursBtn = ev.target.closest('[data-usage-hours]');
  const metricBtn = ev.target.closest('[data-usage-metric]');
  if (hoursBtn) {
    usageChartHours = Number(hoursBtn.dataset.usageHours) || 24;
    document.querySelectorAll('#usageChartControls [data-usage-hours]').forEach((b) => b.classList.toggle('active', b === hoursBtn));
    refreshUsageChart();
  } else if (metricBtn) {
    usageChartMetric = metricBtn.dataset.usageMetric;
    document.querySelectorAll('#usageChartControls [data-usage-metric]').forEach((b) => b.classList.toggle('active', b === metricBtn));
    // 只换纵轴：不重新请求，直接重画现有数据。
    if (usageChartData) renderUsageChart(usageChartData);
  }
});

// ── 令牌与花费 ───────────────────────────────────────────────────────────
let usageSelectedKey = '';
function usageFeature(key) {
  return ({ main:'主会话', memory:'记忆整理', curator:'旧记忆回顾', learning:'后台学习', other:'其他历史' })[key] ?? '其他历史';
}

function usageNum(n) {
  const v = Number(n) || 0;
  if (v >= 1e8) return (v / 1e8).toFixed(2) + ' 亿';
  if (v >= 1e5) return (v / 1e4).toFixed(0) + ' 万';
  if (v >= 1e4) return (v / 1e4).toFixed(1) + ' 万';
  return String(Math.round(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
function usageMoney(n, sym) {
  const s = sym || '$';
  const v = Number(n) || 0;
  if (v === 0) return s + '0';
  if (v < 0.0001) return '<' + s + '0.0001';
  if (v < 0.01) return s + v.toFixed(4);
  return s + v.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
function usagePct(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return (v * 100).toFixed(1) + '%';
}
function usageRate(buckets) {
  const b = buckets || {};
  const input = (b.cacheMiss || 0) + (b.cacheHit || 0) + (b.cacheWrite || 0);
  return input > 0 ? (b.cacheHit || 0) / input : 0;
}
function usageTime(ms) {
  if (!ms) return '—';
  try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }); } catch (error) { return '—'; }
}
function usageAmounts(row, legacySymbol) {
  const parts = [];
  if (row.cost > 0) parts.push(usageMoney(row.cost, '$'));
  if (row.legacyCost > 0) parts.push(usageMoney(row.legacyCost, legacySymbol));
  if (row.pending || row.pendingTokens) parts.push(parts.length ? '含未计价' : '未计价');
  return parts.length ? parts.join(' · ') : '$0';
}

function syncUsageKeySelect(keys) {
  const sel = document.getElementById('usageKeySelect');
  if (!sel) return;
  if (!keys.includes(usageSelectedKey)) usageSelectedKey = keys[0] || '';
  const signature = keys.join('\u0000');
  if (sel.dataset.signature !== signature) {
    sel.dataset.signature = signature;
    sel.innerHTML = keys.length
      ? keys.map(k => `<option value="${esc(k)}">${esc(usageFeature(k))}</option>`).join('')
      : '<option value="">（暂无用量）</option>';
  }
  // 每 3 秒的轮询不得覆盖用户正在操作的控件。
  if (document.activeElement !== sel) sel.value = usageSelectedKey;
}

function renderUsageConversations(r) {
  const box = document.getElementById('usageConversations');
  const list = r.features ?? r.conversations ?? [];
  if (!list.length) {
    box.innerHTML = '<div class="empty-state"><strong>还没有用量记录</strong></div>';
    return;
  }
  let html = '<table><tr><th>功能</th><th class="num">轮数</th><th class="num">步数</th><th class="num">输入（未命中 / 缓存读 / 缓存写）</th><th class="num">输出</th><th class="num">费用</th><th class="num">未计价 token</th></tr>';
  for (const c of list) {
    const b = c.buckets || {};
    html += `<tr><td><button class="usage-key-button" data-usage-key="${esc(c.key)}" aria-pressed="${c.key === usageSelectedKey}">${usageFeature(c.key)}</button></td>
      <td class="num">${usageNum(c.turns)}</td><td class="num">${usageNum(c.steps)}</td>
      <td class="num">${usageNum(b.cacheMiss)} / ${usageNum(b.cacheHit)} / ${usageNum(b.cacheWrite)}</td>
      <td class="num">${usageNum(b.output)}</td><td class="num">${esc(usageAmounts(c, r.legacySymbol))}</td><td class="num">${usageNum(c.pendingTokens)}</td></tr>`;
  }
  html += '</table>';
  box.innerHTML = html;
  box.querySelectorAll('[data-usage-key]').forEach(btn => btn.addEventListener('click', () => {
    usageSelectedKey = btn.dataset.usageKey;
    box.querySelectorAll('[data-usage-key]').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.usageKey === usageSelectedKey)));
    const sel = document.getElementById('usageKeySelect');
    if (sel) sel.value = usageSelectedKey;
    refreshUsageTurns();
  }));
}

function renderUsageTurns(r) {
  const box = document.getElementById('usageTurns');
  const scope = document.getElementById('usageTurnScope');
  const rows = r.turns || [];
  if (scope) scope.textContent = `${usageFeature(r.key)} · 显示最近 ${rows.length} 轮`;
  if (!rows.length) {
    box.innerHTML = '<span class="meta">该功能还没有可追溯的逐轮记录（只有累计值）。</span>';
    return;
  }
  let html = '<table><tr><th class="num">轮次</th><th>结束时间</th><th class="num">步数</th><th class="num">未命中输入</th><th class="num">命中输入</th><th class="num">命中率</th><th class="num">输出</th><th class="num">花费</th></tr>';
  for (const t of rows) {
    const b = t.buckets || {};
    html += '<tr>'
      + `<td class="num">#${esc(t.turn)}</td>`
      + `<td>${esc(usageTime(t.endedAt))}</td>`
      + `<td class="num">${usageNum(t.steps)}</td>`
      + `<td class="num">${usageNum(b.cacheMiss)}</td>`
      + `<td class="num">${usageNum(b.cacheHit)}</td>`
      + `<td class="num">${usagePct(usageRate(b))}</td>`
      + `<td class="num">${usageNum(b.output)}</td>`
      + `<td class="num">${esc(usageAmounts(t, r.legacySymbol))}</td>`
      + '</tr>';
  }
  box.innerHTML = html + '</table>';
}

function renderUsageRecent(r) {
  const box = document.getElementById('usageRecent');
  const list = r.entries || [];
  if (!list.length) { box.innerHTML = '<span class="meta">（空）</span>'; return; }
  let html = '<table><tr><th>时间</th><th>功能</th><th>模型</th><th class="num">轮</th><th class="num">步</th><th class="num">未命中</th><th class="num">命中</th><th class="num">输出</th><th class="num">花费</th></tr>';
  for (const e of list) {
    html += '<tr>'
      + `<td>${esc(usageTime(e.time))}</td>`
      + `<td>${usageFeature(e.key)}</td><td>${esc([e.provider,e.model].filter(Boolean).join('/') || '未知')}</td>`
      + `<td class="num">#${esc(e.turn)}</td>`
      + `<td class="num">${esc(e.step)}</td>`
      + `<td class="num">${usageNum(e.cacheMiss)}</td>`
      + `<td class="num">${usageNum(e.cacheHit)}</td>`
      + `<td class="num">${usageNum(e.output)}</td>`
      + `<td class="num">${esc(usageAmounts(e, r.legacySymbol))}</td>`
      + '</tr>';
  }
  box.innerHTML = html + '</table>';
}

function renderUsagePrices(prices) {
  const box = document.getElementById('usagePrices');
  const rows = prices?.models ?? [];
  document.getElementById('usagePriceStatus').textContent = prices?.error
    ? `刷新失败 · ${prices.error}` : prices?.updatedAt ? `价格更新于 ${usageTime(prices.updatedAt)}` : '尚未取得模型价格';
  let html = '<div>models.dev · 美元 / 百万 token</div><table><tr><th>服务商 / 模型</th><th>输入长度</th><th>未命中输入</th><th>缓存读</th><th>缓存写</th><th>输出</th><th>推理输出</th></tr>';
  for (const {provider,model,price} of rows) {
    const name = esc(provider + '/' + model);
    if (!price) { html += `<tr><td>${name}</td><td colspan="6">目录暂无价格</td></tr>`; continue; }
    for (const rate of [price,...price.tiers]) {
      html += `<tr><td>${name}</td><td>${rate.above ? '超过 '+usageNum(rate.above) : '基础价'}</td>` +
        [rate.input,rate.cache_read,rate.cache_write,rate.output,rate.reasoning ?? rate.output].map(v=>`<td>${esc(v)}</td>`).join('') + '</tr>';
    }
  }
  box.innerHTML = html + '</table>';
}

async function refreshUsage() {
  const msg = document.getElementById('usageMsg');
  try {
    const r = await api('/api/tokens/summary?limit=200');
    const t = r.totals || {};
    const b = t.buckets || {};
    document.getElementById('metricUsageCost').textContent = usageMoney(t.cost, '$');
    document.getElementById('metricUsageCostHint').textContent = t.legacyCost ? '旧账本另计 ' + usageMoney(t.legacyCost,r.legacySymbol) : '美元目录估算';
    document.querySelector('[data-usage-metric="legacy"]').hidden = !t.legacyCost;
    document.getElementById('metricUsageTokens').textContent = usageNum(t.totalTokens);
    document.getElementById('metricUsageTokensHint').textContent =
      `输入 ${usageNum(t.inputTokens)} ｜ 输出 ${usageNum(b.output)}`;
    document.getElementById('metricUsageHitRate').textContent = usagePct(t.cacheHitRate);
    document.getElementById('metricUsageHitHint').textContent =
      `命中 ${usageNum(b.cacheHit)} ｜ 未命中 ${usageNum(b.cacheMiss)}`;
    document.getElementById('metricUsagePerTurn').textContent = usageNum(t.pendingTokens);
    document.getElementById('metricUsagePerTurnHint').textContent = '缺少模型价格或只有累计记录';
    syncUsageKeySelect((r.features ?? r.conversations ?? []).map(c => c.key));
    renderUsageConversations(r);
    renderUsagePrices(r.prices);
    if (usageSelectedKey) refreshUsageTurns();
    else renderUsageTurns({ key:'', turns:[] });
    msg.textContent = `✅ 已同步于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
    msg.className = 'meta ok';
  } catch (error) {
    msg.textContent = `❌ 读取失败：${error?.message || '未知错误'}`;
    msg.className = 'meta err';
  }
}

async function refreshUsageTurns() {
  const box = document.getElementById('usageTurns');
  if (!usageSelectedKey) {
    box.innerHTML = '<span class="meta">选择功能后加载逐轮明细…</span>';
    box.dataset.loaded = '';
    return;
  }
  try {
    const selected = usageSelectedKey;
    const r = await api('/api/tokens/turns?key=' + encodeURIComponent(selected) + '&limit=200');
    if (selected !== usageSelectedKey) return;
    renderUsageTurns(r);
    box.dataset.loaded = '1';
  } catch (error) {
    box.innerHTML = `<span class="meta err">读取失败：${esc(error?.message || '未知错误')}</span>`;
    box.dataset.loaded = '';
  }
}

async function refreshUsageRecent() {
  try {
    renderUsageRecent(await api('/api/tokens/recent?limit=40'));
  } catch (error) {
    document.getElementById('usageRecent').innerHTML = '<span class="meta">（读取失败）</span>';
  }
}

document.getElementById('usagePricesRefresh').addEventListener('click', async (ev) => {
  const btn = ev.currentTarget;
  btn.disabled = true;
  try {
    const result = await api('/api/tokens/prices/refresh', 'POST', {});
    if (!result.ok) throw new Error(result.error);
    await refreshUsage();
    await Promise.all([refreshUsageTurns(), refreshUsageChart(), refreshUsageRecent()]);
  }
  catch (error) { document.getElementById('usagePriceStatus').textContent = '刷新失败 · ' + error.message; }
  finally { btn.disabled = false; }
});
document.getElementById('usageRefresh').addEventListener('click', () => {
  refreshUsage();
  refreshUsageChart();
  refreshUsageTurns();
  refreshUsageRecent();
  showConsoleToast('用量已刷新');
});
document.getElementById('usageTurnsLoad').addEventListener('click', () => refreshUsageTurns());
document.getElementById('usageKeySelect').addEventListener('change', (ev) => {
  usageSelectedKey = ev.target.value;
  refreshUsageTurns();
});
document.getElementById('usageClear').addEventListener('click', async () => {
  if (!confirm('确定清空 token 用量账本？累计花费与逐轮明细都会被删除，且不可恢复（下一次同步会从 DSH 重新拉取会话累计值）。')) return;
  const msg = document.getElementById('usageMsg');
  try {
    const r = await api('/api/tokens/reset', 'POST', {});
    msg.textContent = r.ok ? '✅ 账本已清空' : ('❌ ' + (r.error || '失败'));
    msg.className = r.ok ? 'meta ok' : 'meta err';
  } catch (error) {
    msg.textContent = '❌ ' + (error?.message || '失败');
    msg.className = 'meta err';
  }
  usageSelectedKey = '';
  document.getElementById('usageTurnScope').textContent = '—';
  document.getElementById('usageTurns').dataset.loaded = '';
  refreshUsage();
  refreshUsageRecent();
});

document.getElementById('previewNotice').hidden = document.body.dataset.preview !== 'offline';
setConsolePage(location.hash.slice(1));
function pollVisiblePage() {
  if (document.hidden) return;
  switch (currentConsolePage) {
    case 'overview': void loadPage('overview'); break;
    case 'sessions': void refreshDesktopAgentStatus(); break;
    case 'decision': void refreshDecisionStatus(false); break;
    case 'social-v2': void refreshQQDashboard(); break;
    case 'operations': void refresh(); break;
    case 'maintenance': void refreshDshMcp(); break;
    case 'usage': void Promise.all([refreshUsage(), refreshUsageChart(), refreshUsageRecent()]); break;
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { clearTimeout(learningPoll); clearTimeout(memoryOrganizerPollTimer); }
  else if (currentConsolePage === 'learning') void refreshLearning(false);
  else if (currentConsolePage === 'memory-organizer') void refreshMemoryOrganizer({ silent: true });
  else pollVisiblePage();
});
setInterval(pollVisiblePage, 3000);
// 主题切换（纯前端，不发任何请求；选择写入 localStorage，未选择时跟随系统）
(function () {
  var root = document.documentElement;
  var button = document.getElementById('themeToggle');
  var media = window.matchMedia('(prefers-color-scheme: dark)');
  function stored() {
    try { return localStorage.getItem('qq-console-theme'); } catch (error) { return null; }
  }
  function apply(theme, persist) {
    root.dataset.theme = theme;
    if (persist) { try { localStorage.setItem('qq-console-theme', theme); } catch (error) {} }
    var dark = theme === 'dark';
    button.textContent = dark ? '☀' : '☾';
    button.setAttribute('aria-pressed', String(dark));
    button.setAttribute('aria-label', dark ? '切换浅色模式' : '切换深色模式');
    button.title = dark ? '切换到浅色主题' : '切换到深色主题';
  }
  apply(root.dataset.theme === 'dark' ? 'dark' : 'light', false);
  button.addEventListener('click', function () {
    apply(root.dataset.theme === 'dark' ? 'light' : 'dark', true);
  });
  media.addEventListener('change', function (event) {
    if (!stored()) apply(event.matches ? 'dark' : 'light', false);
  });
})();
