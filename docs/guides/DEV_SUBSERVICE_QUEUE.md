# 独立 opencode 子服务 · 队列协议与健康判定

> 为什么有这个子服务：主会话（全局数字角色）改的是自己的 preset 与桥接代码，
> 一旦改到自己起不来，就没有下一个回合来修。所以把「改代码 → 校验 → 重启 → 判活」
> 交给一个**不依赖 DSH、也不依赖桥接**的常驻进程，主会话只保留读与写 plan 的能力。
>
> 两个已确认的前提：`C:\DSHQQ\qq-bridge` 重启时 DSH 可能一起重启；`dsh-opencode-go`
> 只是让 DSH 复用订阅模型路由，**不提供执行能力**——真正执行必须直调本机
> `opencode-cli.exe`（验证版本 v2.3.2，路径见下）。

## 1. 组成

| 部件 | 文件 | 角色 |
|---|---|---|
| 队列库 | `src/dev-tasks.js` | 纯函数：校验、原子落盘、去重、抢占、结果读写、指令渲染 |
| 写入前端（主会话） | `src/mcp-dev.js` | stdio MCP，工具名 `mcp__dev__*`，只读写队列 |
| 写入前端（控制台） | `src/bridge.js` 的 `/api/dev/*` | 控制台专用（带 `x-agent-token` 的智能体调用 403） |
| 执行端 | `src/dev-worker.js` | 独立常驻进程，消费队列、调 opencode、重启、判活 |
| 手动启动 | `dev-worker.bat` | 前台运行看实时输出；桥接启动时也会自动拉起 |
| 停止旧实例 | `stop-dev-worker.bat` | 停掉当前 `dev-worker`（含前台守护窗）并清理锁文件；桥接开启自动拉起时会在 60 秒内自动拉起新版 |

桥接在 `startDevWorkerWatch()` 里用 `detached + unref` 拉起子服务，并每分钟确认一次存活
（`process.kill(pid, 0)`）。子服务自己持有 `state/dev-worker.lock` 单实例锁，
所以「桥接自动拉起 + 手动双击 bat + 重启风暴」都不会起出第二个 worker。

### 主会话能写多少：`devAgent.mainSession.mode`

档位名与 DSH 自己的权限预设（`@deepseek-ai/dsh-permission-presets` 的
`read-only` / `workspace-write` / `danger-full-access`）一一对应，方便直接对照官方文档：

| `mode` | 被拒的工具 | 适用场景 |
|---|---|---|
| `read-only`（默认） | `write` `edit` `apply_patch` `pwsh` `bash` | 只读 + 写 plan：所有落地动作都走队列（工具仍在列表里，调用被 guard 拒） |
| `workspace-write` | `pwsh` `bash` | 参考 DSH workspace-write：允许自己改仓库内文件（`write`/`edit`/`apply_patch` 放行），但仍不能跑命令/重启 |
| `full` | 无 | 等价 danger-full-access，明确选择才生效 |

`denyTools` 是非空数组时优先于 `mode`（`[]` 也算显式，等同于 `full`）。
`devAgent.enabled=false` 只停止 dev 子服务与队列消费，**不会**放开主会话权限：此时一律按
`read-only` 拦截 `write`/`edit`/`apply_patch`/`pwsh`/`bash`，`mode: "full"` 与
`denyTools: []` 都不能旁路。想恢复主会话直接改文件，必须先启用 devAgent 再调档位。
执行期兜底是 `tools.guard`（按 `config.json` 的 `mtimeMs` 轻量缓存）：**收紧**权限（如 `full` / `workspace-write` → `read-only`，或把 `devAgent.enabled` 设为 `false`）在下一次工具调用立即生效，无需重启 DSH；**放宽**权限（从 `read-only` 切回 `workspace-write` / `full`）则因为 `agent/created` 时 `tools.restrict({ deny })` 已把这些工具从会话 schema 中隐藏，需要重启 DSH 或新建会话才能让模型重新看到它们。
若某些写类工具未被 `restrict` 遮住，调用时仍会被 `guard` 拒绝（返回一条指向 `mcp__dev__submit_plan` 的理由）。

> **读工具是 preset 自带的，不是天上掉的**：`@deepseek-ai/dsh-web-app` 在宿主层
> `disabled` 了 `tool-fs` / `tool-fs-search` / `tool-pwsh` / `tool-jobs`，工具面改由每个
> preset 自己声明（DSH 的 standard / ptc / minimal 都这么写）。所以
> `dsh/agent-presets/desktop-agent/agent.cordis.yml` 必须挂 `tool-fs` 与 `tool-fs-search`，
> 否则主会话连 `read`/`glob`/`grep` 都没有，只能用 MCP 和 computer-use 绕。
> 改完 preset 行要重启 DSH 才生效，用 `node scripts/check-agent-tool-surface.mjs`
> 从真实会话的 `request/header` 复查工具清单。
> 不想等重启的话，`node scripts/test-agent-preset-tools-dsh.mjs` 会在临时 DSH profile 里真实组装
> 一次 `desktop-agent`（假模型服务记录 tools），断言 `read`/`glob`/`grep` 到位、且 read-only 档位下
> `write` 的调用被守卫拒绝、文件没有落盘。

## 2. 磁盘布局（文件系统是唯一真源）

```
state/
  dev-tasks/<id>.json          # 任务（主会话/控制台写入，worker 消费）
  dev-results/<id>.json        # 结果（worker 写，主会话/控制台读）
  dev-patches/<id>.patch       # 本次改动的 git diff（-R 可回滚）
  dev-patches/<id>.pre.patch   # 执行前的 diff，便于对比「原来就不干净」的部分
  dev-logs/worker.log          # worker 自身运行日志
  dev-logs/<id>.log            # 单次任务的完整 prompt / stdout / stderr
  dev-audit.jsonl              # 只追加审计：enqueue / dedupe / start / finish / cancel
  dev-worker.lock              # 单实例锁（pid / startedAt / heartbeatAt）
```

不存在 `pending/` 与 `running/` 子目录：状态只在 JSON 的 `status` 字段里流转，
避免 Windows 跨目录 rename 的原子性问题。结果、补丁、单任务日志（保留 `worker.log`）
以及已终结（`done` / `failed` / `cancelled`）的历史任务默认保留 30 天
（`devAgent.retentionDays`），worker 每 6 小时清理一次，绝不清理 `pending`/`running` 任务。
若 worker 异常中断留下 `running` 任务，下次启动拿锁后会将其自动收敛为 `failed` 并补写结果与审计，
释放队列上限和去重槽位。

## 3. 任务 schema（`state/dev-tasks/<id>.json`）

```json
{
  "id": "dev-20261201-101530-ab12",
  "title": "主会话工具面裁剪",
  "planMarkdown": "## 目标 ...（原样透传，不裁剪不改写）",
  "prompt": "补充说明（可选）",
  "contextFiles": ["src/bridge.js", "plugins/qq-agent-presets/main-tool-guard.mjs"],
  "acceptance": ["npm test 全绿", "/api/dev/status 返回 ok"],
  "priority": 50,
  "restart": null,
  "model": "opencode-go/gpt-6-luna",
  "variant": "high",
  "createdBy": "desktop-agent",
  "createdAt": "2026-12-01T02:15:30.000Z",
  "status": "pending",
  "attempts": 0,
  "dedupKey": "sha256(title+planMarkdown+prompt+model+variant)"
}
```

* `id`：`dev-YYYYMMDD-HHMMSS-xxxx`，必须匹配 `^[a-z0-9][a-z0-9-]{7,63}$`；
  读写前统一校验，防止 `../` 之类的路径穿越。
* `status`：`pending → running → done | failed`，以及 `pending → cancelled`。
* `planMarkdown` 是交接载体，必须原样交给 opencode（`renderTaskPrompt` 不重写它）。
* `contextFiles` 只收仓库内相对路径：绝对路径与含 `..` 的项会被丢弃。
* `priority` 0–100 越大越先执行；同优先级按创建时间。
* `restart`：`true` 强制重启、`false` 不重启、`null` 由改动文件推断。
* `model` / `variant` 可选：本条任务用哪个 opencode 模型与思考档（`provider/model`、`high` 之类），
  不写就用 `config.devAgent.worker.*`；两者都进 `dedupKey`，换任一项再提一次是新任务。
* 在途任务数上限 20（`createTask` 的 `maxActive`）；同 `dedupKey` 且仍在
  `pending/running` 时直接复用在途任务，不重复入队。

## 4. 结果 schema（`state/dev-results/<id>.json`）

```json
{
  "id": "dev-20261201-101530-ab12",
  "status": "success",
  "startedAt": "…", "finishedAt": "…", "durationMs": 312000,
  "opencode": { "cli": "…opencode-cli.exe", "model": "opencode/deepseek-v4.1-flash-free", "variant": "high",
                "sessionId": "ses_…", "exitCode": 0, "cost": 0, "tokens": { "input": 18200, "output": 4200 } },
  "changes": { "files": ["src/bridge.js"], "gitStat": " 1 file changed, …",
               "patchPath": "state/dev-patches/<id>.patch", "preGitStat": "…",
               "dirtyBefore": ["docs/某篇正在改的草稿.md"], "untracked": [] },
  "checks": { "ok": true, "text": "✓ node --check src/bridge.js\n✓ preset patch 与源一致" },
  "restart": { "performed": true, "script": "restart.bat", "exitCode": 0 },
  "health": { "ok": true,
              "bridge": { "url": "http://127.0.0.1:3100/api/status", "ok": true, "dshReady": true, "qqConnected": true },
              "dsh": { "ready": true, "sessionId": "…", "found": true, "running": true, "lifecycle": "…" },
              "waitedMs": 12000 },
  "verdict": { "passed": true, "source": "opencode", "summary": "…", "reasons": [], "risks": [], "followUp": [] },
  "logs": "…opencode JSONL 尾部…",
  "thought": "…模型正文…",
  "error": ""
}
```

`verdict.source` 只有两个值：`opencode`（子服务侧大模型给出可解析判定）与
`baseline`（模型没吭声或输出不可解析，退回机器侧基线）。主会话用
`mcp__dev__task_result` 读到的就是这份结果，因此「具体做了什么、怎么想的、
现在服务是否正常」都在一处。

## 5. 一次执行的真实顺序（`executeTask`）

1. **记录起点**：用 `git -c core.quotePath=false status --porcelain -uall -z` 给工作区拍「脏文件内容快照」（`snapshotDirty`）并备份这些预脏文件的原内容，同时按需保存非空的 `.pre.patch`（回填 `prePatchPath`）。
   任务开始前就存在的未提交改动记在 `changes.dirtyBefore`，**不算**本次任务产物，失败回滚时也只还原到任务前原样而非抹回 `HEAD`。
2. **交给 opencode**：`renderTaskPrompt(task, { root })` 生成指令，`spawn` CLI：
   `run <prompt> --format json [--session] [--model] [--agent] [--auto] [--file]`，
   `cwd` 固定为仓库根；当 prompt 超过 10,000 字符时自动落盘到 `state/dev-logs/<id>.*.prompt.md` 并通过 `--file` 附带，避免触发 Windows 32,767 字符命令行上限。输出流式写入 `state/dev-logs/<id>.log` 并增量解析 JSONL。
3. **采集改动**：`changedSince(快照)` 只返回本次任务新增、内容变化或被删改的文件（展开新建目录、兼容中文路径、排除 `state/`），统计与 `.patch` 也只限定在这些文件上。
4. **离线校验**：改动过的全部 `.js/.mjs` 逐个 `node --check`；动了
   `dsh/agent-presets/**` 或 `plugins/qq-agent-presets/**` 时补跑
   `node scripts/build-agent-preset-patches.mjs --check`；`checks.npmTest=true` 时再跑 `npm test`（失败收集 stdout + stderr）。
5. **重启**：仅在离线校验通过且满足 `task.restart === true` 或命中运行时代码
   （`src/`、`plugins/`、`dsh/`、`scripts/`、`start.bat`、`restart.bat`、`package.json`、`config.example.json`）
   时以非交互环境变量（`QQ_BRIDGE_NONINTERACTIVE=1`）执行 `restart.bat`；校验失败时跳过重启以免把在线桥接打入重启循环。
   `restart.bat` 只重启 `qq-bridge` 不重启 DSH，因此改动 `dsh/` 或 `plugins/` 时健康结果会附带提醒需另行重启 DSH。
6. **健康基线**（顺序即用户规定的判定顺序）：
   1. 若执行过重启，先要求重启脚本退出码为 0，再轮询 `GET /api/status`（带 `x-console-token`）确认新桥接进程已接管（`pid` / `startedAt` 与重启前不同且 `runtime === 'autonomous'`）；
   2. 同源 `GET /api/console/desktop-agent`：要求 HTTP 200、`dshReady === true`、`presetAvailable !== false` 且无 `error`；
   3. 两项都通过才算 `health.ok`；轮询到 `restart.waitReadyMs`（默认 180s）为止。
7. **只读复核**：带着 diffStat、校验输出与健康证据，用 `--session <同一个 session>` 续问
   opencode，要求它仅做只读复核并输出 JSON 判定；同时对比复核前后工作区快照，若模型越界修改了文件，将合并进改动集、重跑校验并强制判失败。
8. **硬门禁兜底**：阶段 1 失败、离线校验未通过、复核轮越界改文件、或 `health.ok !== true` 时，
   即使模型输出 `passed: true` 也一律强制改判失败。模型没给可解析判定 ⇒ `verdict.source = 'baseline'`，
   同样不自动算通过，交给主会话/号主确认。
9. **收尾**：写结果、把任务置为 `done/failed`、追加审计；`rollback.auto=true` 且失败时，
   任务前已脏的文件按备份恢复原样，本次新改的跟踪文件 `git checkout --`，本次新增未跟踪文件删除。

## 6. 与 opencode CLI 的对接细节（已实测）

```powershell
$cli = "$env:LOCALAPPDATA\Programs\ai.opencode.desktop\resources\opencode-cli.exe"
& $cli run "<prompt>" --format json --model opencode/deepseek-v4.1-flash-free#high --auto
& $cli run "<复核 prompt>" --format json --session ses_xxx --model opencode/deepseek-v4.1-flash-free#high --auto
```

* `--format json` 输出 JSONL 事件流：`step_start` / `text` / `step_finish`（含 `cost`、`tokens`）/ `error`，
  每行都带 `sessionID`，worker 直接解析，无需 `session export`。
* `--session <id>` 续接同一会话可用：实测第二次调用的 `input` token 很小、`cache.read` 很大，
  说明历史被复用，因此复核轮能看到自己的改动上下文。
* `--auto` 让非交互执行时不必等权限确认；不放宽 `--auto` 之外的任何权限。
* 默认模型用 `opencode/deepseek-v4.1-flash-free`（免费、无需配额）。

### 选模型与思考程度（本机实测 43 个模型 / 34 个带思考档）

模型是可配置项，不是写死的常量，三个层次都能改：

| 层次 | 位置 | 作用范围 |
|---|---|---|
| 默认 | 控制台「模型设置 → 编程交接子服务（opencode）」的「opencode 模型」+「思考程度」两个下拉，或 `config.json` 的 `devAgent.worker.model` / `.variant` | 之后所有任务 |
| 单条任务 | `mcp__dev__submit_plan` 的 `model` / `variant`（`POST /api/dev/task` 同名字段） | 只有那一条（去重键含模型与档位，换任一项再提一次是新任务） |
| 留空 | — | 模型交给 opencode 默认模型，档位交给该模型自己的默认档 |

* 下拉框的数据来自 `GET /api/dev/models`：桥接跑一次 `opencode models` 并解析输出
  （`src/dev-models.js`），按 provider 分组；读不到时页面提示原因，可以手填 `provider/model`。
* 保存走 `POST /api/dev/settings`，写回 `config.json`；worker 每轮重新读配置，
  所以**下一条任务就用新模型**，不用重启桥接或子服务。
* 模型 id 只做形状校验（`provider/model`，各段允许字母数字与 `._:-`），是否存在交给 opencode 判断；
  桥接不维护模型白名单，免得 opencode 上新模型还得改代码。
* **思考档就是 opencode 的 `model#variant`**：`--model provider/model#high`。档位是**模型自带**的，
  不同模型能选的档不一样（本机实测：`opencode/deepseek-v4.1-flash-free` 是 low/high/max，
  `opencode-go/gpt-6-luna` 是 none/low/medium/high/xhigh/max，另有 9 个模型完全没有档位）。
  因此控制台换模型时会重置档位；任务只换了 `model` 没写 `variant` 时也不继承配置里给旧模型选的档
  （否则 opencode 会报 `Variant unavailable for ...`），交给新模型自己的默认档。
* 档位目录来自 `opencode api GET /api/model`。那个响应里每个模型都带 `settings.apiKey`，
  所以 `src/dev-models.js` 只逐字段取 `providerID` / `modelID` / `variants[].{id,reasoningEffort}`，
  `settings` 整块丢弃，绝不透传到控制台或写进日志（有单测盯着这一点）。
* 档位读不到（opencode 服务没起、版本不支持）时只是没有下拉选项，模型选择照常可用。
* 注意本机 opencode 的「默认模型」当前指向一个 403（`group_access_denied`）的 provider，
  所以留空继承默认值只适合确认过默认可用的情况；桥接的兜底默认仍是免费档。
* 判定续问（阶段 5）沿用本条任务的模型，避免「改代码用 A、判定用 B」的口径漂移。
* CLI 找不到时按 `devAgent.worker.opencodeCli` → `OPENCODE_CLI` → Desktop 安装目录 → `PATH` 依次探测。

## 7. 两条写入通道

| 维度 | MCP `mcp__dev__*` | 控制台 `POST /api/dev/task` |
|---|---|---|
| 调用方 | DSH 里的主会话 | 控制台页面 / curl / 脚本 |
| 鉴权 | DSH MCP 进程（stdio） | `x-console-token` + Host/Origin 校验 |
| 智能体可用 | 是 | **否**：带 `x-agent-token` 的调用一律 403 |
| 桥接/DSH 重启 | 已入队任务照常执行，结果回读文件 | 已入队任务照常执行 |

两边都调用同一个 `createTask()` 原子落盘函数，因此队列永远只有一种写入语义。
控制台可读接口：`GET /api/dev/status`（计数 + worker 存活 + 当前模型）、`GET /api/dev/models`（opencode 模型目录）、`GET /api/dev/tasks`、
`GET /api/dev/task?id=`（含 prompt 预览与结果）、`POST /api/dev/task/cancel`。

## 8. 故障与运维

* **worker 没消费 / 改完代码想切新版 worker**：`GET /api/dev/status` 看 `worker.alive`；双击 `stop-dev-worker.bat` 停掉旧实例即可，桥接会在 60 秒内自动拉起新版（想前台看实时输出再跑 `dev-worker.bat`）。看 `state/dev-logs/worker.log`。
* **任务一直 pending**：多半是 `devAgent.enabled=false` 或 worker 的 opencode CLI 路径不对。
  注意关闭开关只停子服务与队列消费，主会话仍按 `read-only` 拦截写类工具，不会因此拿回直接改文件的能力。
* **改坏了想回退**：`state/dev-patches/<id>.patch` 里是本次全部改动，`git apply -R` 即还原；
  想让它以后自动回滚就设 `devAgent.rollback.auto=true`。
* **不想让子服务重启桥接**：`devAgent.restart.enabled=false`；任务仍会做一次只读健康检查。
* **换了模型但任务还用旧的**：入队时显式指定了 `task.model` / `task.variant` 的任务会固定按任务字段跑；
  未指定这两项的 `pending` 任务在开始执行时读取最新 `config.json`。想撤回指定了旧模型的在途任务请先 `POST /api/dev/task/cancel`。
* **报 `Variant unavailable for provider/model: xxx`**：档位不属于这个模型（或名字拼错）。
  控制台换模型后重选一次档位即可；`GET /api/dev/models` 里每个模型的 `variants` 就是它能用的档。
* **主会话想恢复直接改文件**：先确保 `devAgent.enabled` 不为 `false`，再把 `devAgent.mainSession.mode` 改成 `workspace-write`
  （可改文件、仍禁命令）或 `full`，或直接用 `denyTools` 列名单；因 `read-only` 创建会话时已用 `tools.restrict` 隐藏写类工具，
  放宽档位后需重启 DSH 或新建会话才能重新看到这些工具（反过来收紧档位或关闭 `devAgent` 则无需重启 DSH，下一次调用即拦截）。
