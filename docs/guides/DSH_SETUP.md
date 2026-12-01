# DSH 端安装说明

本文说明如何把唯一的全局 `desktop-agent` preset 与 MCP 工具安装到目标 DSH profile。WebUI 任务和 QQ 注意信号都进入同一个全局数字角色。这里不配置或切换 DSH 运行模式。

新机器可以从 [README 的完整启动流程](../../README.md#完整启动流程从零开始) 开始。下面按目标 DSH profile 说明升级、安装与验证。

## 从旧版升级

1. 在原仓库目录运行 `git pull --ff-only` 和 `npm install`。沿用现有 `config.json` 和 `state/`，其中保存角色会话、提醒、学习成果和记忆数据。
2. 如旧版 `config.json` 仍配置 `"qqBackend": "snowluma"`，请移除该字段或改为 `"native"`（新版已移除 SnowLuma 通道，显式配置非 `native` 会在启动时立即报错；旧的 `snowluma` 配置段落会被安全忽略）。首次切换到桌面 QQ 通道需准备原生依赖和当前账号的数据库密钥。[独立通道安装](NTQQ_ATTENTION.md#新机器安装)
3. 在仓库根目录运行 `node scripts/setup-dsh.mjs desktop`（Web profile 用 `web`，自定义 profile 用实际名称）。脚本移除旧的 `mcp-snowluma`、`mcp-snowluma-host` 等桥接注册项，安装由 DSH MCP manager 纳管的 `mcp-qq`、`mcp-qq-memory` 与 `mcp-dev`（编程交接队列）。需要 DSH 0.2.2 系列的 manager（已验证 0.2.2-rc.3）；旧宿主追加 `--legacy-mcp` 沿用直连模式。
4. 等当前角色回合结束，完整退出并重新打开 DSH，然后用原来的方式重启 qq-bridge。桥接会接续原角色会话，工具名迁移本身无需重建会话。旧会话历史可能仍出现 `mcp__snowluma__*`。在新回合用 `mcp__qq__qq_status` 核对桌面 QQ 连接与原库只读状态。改了 `dsh/agent-presets/desktop-agent/agent.cordis.yml` 的插件行（例如新增 `tool-fs` / `tool-fs-search` / `tool-pwsh` 这些 preset 自带的工具行）同样必须重启 DSH 才生效，重启后可用 `node scripts/check-agent-tool-surface.mjs` 从真实会话的 `request/header` 复查工具清单。[验证](#验证)

仅更新 WebUI 静态文件（例如长期记忆「浏览全部」的翻页修复）时，更新仓库后刷新浏览器即可。

## 安装

在运行 DSH 的设备上获取仓库并安装依赖：

```bash
git clone https://github.com/Reshirem/qq-bridge.git
cd qq-bridge
npm install
```

首次安装时在 Windows PowerShell 运行 `Copy-Item config.example.json config.json`。准备好桌面 QQ 原生依赖后，将工具安装到实际使用的 profile。[准备桌面 QQ 通道](../../README.md#完整启动流程从零开始) · [安装角色预设与工具](#安装角色预设与工具)

`ownerQQ` 用于按 QQ 号识别主人和验证私聊睡眠命令。在「系统运维 → 访问设置」保存后使用本地配置，旧安装首次保存前兼容 DSH 的 `qq-agent-presets.ownerQQ`。

### 按需启用的功能

| 功能 | 部署与检查 |
| --- | --- |
| 长期记忆、记忆整理、表情语义检索 | 运行下节的 A_Memorix 安装命令，在「长期记忆 → 服务设置」检查 Gateway。表情使用独立的 `qq-bridge-stickers` 空间。已有本机记忆部署启用时，运行 `a-memorix.ps1 start` 会检查并补建表情空间和密钥。[表情检索与复检](CHAT_LEARNING.md#聊天时选图与复检) |
| 黑话与表情后台学习 | 默认启用，优先使用 DSH Host 的 `chat-learning` / `market-analysis` 后台会话（Host 无法预建时回退到隔离的 DSH headless）和所配置的模型。在「学习与素材 → 后台学习」选择来源、查看失败或重试。GIF 抽帧需要 FFmpeg。[后台学习](CHAT_LEARNING.md) · [图片与动图依赖](#图片与动图依赖) |
| 令牌与花费 | 随桥接运行。价格从 models.dev 获取，在「令牌与花费」可手动刷新。已入账的金额保留当时的单价。[用量与计价](TOKEN_USAGE_CONSOLE.md) |
| Maa-Agent 游戏工具 | 准备 ADB、maa-cli、MaaCore 和目标设备后单独安装，运行 `node scripts/maa-agent.mjs doctor` 检查设备与资源。[Maa-Agent 安装](MAA_AGENT.md#安装) |

### 长期记忆

长期记忆为可选能力。Windows 上可在仓库根目录运行：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\a-memorix.ps1 setup
```

脚本使用官方 [`v2.0.0a4` 发布](https://github.com/A-Dawn/A_memorix/releases/tag/v2.0.0a4)中的 Python wheel 和 Windows Gateway，并在安装前校验固定的 SHA-256。此部署不需要 Docker 或 Go；需要 Python 3.12+。脚本会在独立虚拟环境安装 `[rpc,observability,vector]` 依赖并检查 `faiss` 可导入；重复运行 `setup` 也会把向量依赖补进已有环境。之后脚本会建立 namespace `qq-bridge`、生成本机管理员令牌和 namespace API key、设置 `config.json` 并启动服务。发布版本固定在 `scripts/a-memorix.ps1`；运行时文件、虚拟环境、密钥、数据库和日志都位于被忽略的 `state/a-memorix/`。不需要把 A_Memorix 源码 clone 到 qq-bridge，也没有设置 Git submodule。

WebUI 的“浏览全部”由桥接自动调用仓库内的只读 Python 脚本，并复用上述 `state/a-memorix/venv/`，不需另装 Python 包或手动运行脚本。它只能浏览本项目 `state/a-memorix/data/` 中的 namespace 原始记录。若虚拟环境缺失或损坏，可重新运行 `setup`；若预期账本数据缺失，应检查 `config.toml` 中的数据目录并从备份恢复，重新 `setup` 不会恢复已丢失的记录。单独配置另一个 Gateway 不会把它的数据库带到这个本机读取路径；Gateway 相关度检索和常规记忆操作仍使用设置页里的连接。详细范围见 [长期记忆方案](MEMORY_ARCHITECTURE.md)。

```powershell
powershell -ExecutionPolicy Bypass -File scripts\a-memorix.ps1 status
powershell -ExecutionPolicy Bypass -File scripts\a-memorix.ps1 start
powershell -ExecutionPolicy Bypass -File scripts\a-memorix.ps1 stop
```

初始 namespace 允许 metadata-only 写入并启用 sparse 检索，因此不需要外部模型凭据即可先保存和按关键词检索。语义向量检索需要同时配置可用的 Embedding Provider 和 `faiss-cpu`；Windows 部署脚本会安装向量 extra。桥接为本机 Embedding Provider 生成的配置将批量固定为 16，避免超过当前服务每批 20 条的限制。已有记忆不会因安装 Faiss 自动生成向量；本机首次启用后已为 15 条段落、219 个实体和 151 条关系补建向量。已有向量池的服务冷启动后，A_Memorix 会先跳过真实 Embedding 自检，后台探测确认模型指纹前搜索可能暂时使用 `sparse_graph`；本机观察到约 180 秒后切换为 `hybrid`。上游 `v2.0.0a4` 没有公开的 Gateway 全量重建接口，因此若其他部署的历史向量库为空，应先查阅本项目记录并确认可用的维护流程。A_Memorix 的 LLM Provider 用于关系抽取、画像、导入和摘要等生成任务，普通记忆搜索不会每次调用它。A_Memorix 2.x 当前仍处于 alpha 阶段；若要升级，先核对上游版本与 Gateway 协议，再同步修改脚本中的版本和校验值。记忆内容由桥接发送到本机 Gateway；如配置了 Provider，A_Memorix 会按其服务配置处理相应数据。

Windows 下使用 `start.bat` 启动桥接时，只要本机 A_Memorix 已通过 `setup` 安装，启动器会先尝试启动 Gateway 和记忆服务；启动失败会显示警告，但不会阻止桥接运行。直接使用 `npm start` 时，需先单独运行脚本的 `start` 操作。

启动器和桥接不会自动修改 `state/`、`config.json` 的 ACL，也不会为目录权限请求管理员提权。Windows 新建文件沿用父目录权限；更新不会重置旧版已经设置的磁盘权限。共享机器上的目录与备份权限由使用者管理。

如果在桥接运行期间首次运行了 `setup`，重启一次 qq-bridge 以读取脚本写入的 namespace 凭据。之后无需改 `config.json`，可在 WebUI「长期记忆 → 服务设置 → 桥接连接与启动摘要」中设置启用状态、本机 Gateway 地址、已创建的 namespace、namespace API key、请求超时和首次摘要上限。Gateway 地址只允许本机回环地址；切换 namespace 前需先在 A_Memorix 中创建它。保持 `config.example.json` 中的 `memory.enabled: false` 即为关闭状态；未配置时桥接仍可正常运行，WebUI 会显示连接状态。

启用后可在 WebUI「长期记忆 → 服务设置 → A_Memorix 模型服务」中手动配置 OpenAI 兼容的 Embedding / LLM 服务地址、模型、向量维度、生成参数和 API Key。A_Memorix 目前使用 OpenAI Chat Completions；请确保所填服务兼容该协议。Provider 密钥只写入本机且被 Git 忽略的 `state/a-memorix/secrets/`，文件访问遵循操作系统现有权限，页面只显示是否已保存；应用 Provider 设置会重启 A_Memorix。配置前请确认对应服务是否会接收记忆内容及是否计费。

长期记忆启用且 `memoryOrganizer.enabled` 未设为 `false` 时，主会话成功休息后每天最多排队运行一次独立记忆整理，日期按 `memoryOrganizer.timeZone` 计算；当天后续休息产生的内容会在下一个可触发日接续整理。它优先通过 DSH Host 在「长期记忆整理」分组内创建或复用 `memory-organizer` 会话（并在任务完成后自动归档空闲会话），Host 无法预建会话时回退到 DSH 随附的 `dsh --profile headless` 执行；整理模型跟随触发时主会话的模型选择，A_Memorix 的 Embedding / LLM Provider 是另一套配置。Windows 下使用 headless 回退时，桥接会先检查标准 DSH Desktop 安装目录 `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`，并直接启动其底层 `DeepSeek Harness.exe` 的 Node CLI 入口，避免带空格的安装路径经过 `cmd.exe` 解析；找不到时再尝试 `PATH` 中的 `dsh`。如使用其他安装位置，可在 `config.json` 的 `memoryOrganizer.cliPath` 指定 CLI 路径，或设置 `DSH_CLI_PATH`。桥接读取当前 Desktop profile 中所选 provider 的配置，只把该 provider 和当前模型放入本次 headless patch；当它使用 `apiKeyEnv` 时，会在这个进程内启用 DSH 本地凭据解析器，密钥值不会复制进 patch 或日志。其他 DSH 工具在整理会话中关闭，模型只保留五个长期记忆工具。对于依赖 Desktop OAuth 登录态而非 DSH 本地凭据引用的 provider，若触发 headless 回退仍需单独确认是否支持。

整理进度保存于 `state/memory-organizer.json`。在「长期记忆 → 整理任务」可查看已完成分段、重试失败任务，或为历史 DSH 会话创建任务。同一来源的后续任务会等待前一条处理成功。修复模型、凭据或 Gateway 后，重试会核对持久记录并从已完成分段继续。[整理与写入回执](MEMORY_ARCHITECTURE.md)

### DSH 地址与端口

Windows DSH 桌面版可能动态分配 Web API 端口。`dsh.autoDetectPort` 默认开启，桥接启动时和 DSH 离线后会搜索由 DeepSeek Harness 进程持有、经 API 确认的本机监听端口。桥接可以先于 DSH 启动；未发现时继续定期搜索并检查 `dsh.baseUrl`（默认 `http://127.0.0.1:3080`），发现并确认可用后再连接事件流。发现的 URL 只在内存中使用，不写回 `config.json`；DSH 重启换端口时会自动切换并恢复会话订阅。非 Windows、远程地址或关闭自动发现时使用配置地址。如果匹配到多个可用 API 且 `dsh.baseUrl` 不在其中，桥接会暂停连接而不猜测；指定目标地址并重启桥接即可。

这个 API 端口由 DSH 本身开放；profile 里的 MCP 插件通过 stdio 启动，不另开 API 端口。桥接控制台的 `consolePort` 是独立端口，默认固定为 `3100`，占用时会报错退出。

### 安装角色预设与工具

在仓库根目录执行与正在运行的 DSH profile 对应的**一条**命令。

| 实际 profile | 命令 |
| --- | --- |
| Windows 桌面版 `desktop` | `node scripts/setup-dsh.mjs desktop` |
| Web 版 `web` | `node scripts/setup-dsh.mjs web` |
| 自定义 profile | 将最后一个参数换成实际目录名 |

省略参数时脚本使用 `web`。

DSH 使用自定义根目录时，在同一 PowerShell 窗口先设置 `$env:DSH_HOME` 为实际目录，再运行对应的安装命令。

脚本会：

1. 从 `dsh/agent-presets/` 的权威源生成唯一 `desktop-agent` 的 bundle patch，连同后台任务预设（`presets/background.patch.yml` 中的 `memory-organizer`、`chat-learning`、`market-analysis`、`memory-curator`）和用于 QQ 关系对象身份标记的 `qq-agent-presets.ownerQQ` 设置层一并注册进同一个 `qq-agent-presets` bundle。
2. 将 `mcp-qq`、`mcp-qq-memory` 与 `mcp-dev` 三个条目写入目标 profile 的 `cordis.patch.yml`，通过 `qq-agent-presets/managed-mcp.mjs` 注册到宿主 MCP manager；显式 `--legacy-mcp` 时仍用旧 `dsh-mcp-client`。仅替换桥接自己的注册项，不覆盖其他服务或 manager 配置，并清理旧的 `mcp-snowluma`、`mcp-snowluma-host` 和 `mcp-web-search-safe` 注册。网页搜索使用 DSH 自带工具。记忆 MCP 始终由桥接托管；只有配置并启用 A_Memorix 后才能实际读写。
3. 从目标 profile 清理不再使用的 bundle，并注册合并后的 `qq-agent-presets`。
4. 在 `plugins/qq-agent-presets` 源码目录安装 bundle 自身依赖，并检查自定义压缩模块语法；随后尝试执行 `dsh plugin --profile <profile> install` 安装 profile bundle。若 DSH CLI 不可用，会提示手动执行 profile 安装命令。

仅更新桥接源码不会自动改写 DSH profile。希望启用连接管理时，需显式运行上述 setup 并在方便时重载 DSH；若暂时不能改动外部配置，现有直连继续使用，WebUI 会准确显示“尚未纳管”。旧宿主可运行 `node scripts/setup-dsh.mjs desktop --legacy-mcp`，但不会获得 manager 状态、探测或定向重连。

纳管后，在 WebUI「系统运维 → 诊断与维护 → QQ 与记忆工具连接」查看状态；刷新只读取状态。探测只建立临时 MCP 连接、读取工具清单并关闭，不调用模型或 QQ 发送工具；“重启连接”只重建所选 MCP 服务，可能中断进行中的工具调用，不会重启 DSH 或另一个服务。若宿主不能确认旧进程已清理，桥接会提示管理员检查 DSH，不自动重试。`node scripts/test-managed-mcp-dsh.mjs` 可在临时空 DSH_HOME 和假 MCP 中验证安装版的注册、探测、定向重启及清理，不接触生产会话。

WebUI 主会话状态支持显示 DSH 的等待审批/回答与模型重试。工具日志显示结构化错误码和图片接纳结果；“工具成功”不等于图片已被 DSH 接纳，“已接纳”也不代表模型看清细节。旧历史若返回 `session/migration-required`，请在 DSH 完成迁移；桥接不会自行改写外部历史文件。

`desktop-agent` 的上下文压缩使用 `qq-agent-presets/compaction-persona.mjs`，仅通过 DSH `dsh-compaction-basic` 的 `summarize()` 扩展点替换摘要指令。`dsh-host-modules.mjs` 从当前 DSH 宿主或 CLI 的运行入口解析其共享压缩与 LLM 模块，支持桌面版 `app.asar`；不再安装私有旧版 DSH 依赖，也不会回退到另一份安装。这样可继承当前宿主的模型切换前压缩保护，并保证图像卸载恢复使用同一个 `LlmError` 类。入口不是 DSH、模块缺失、LLM 实例分裂或所需 API 不可用时明确拒绝加载，普通 Node 直接导入该压缩模块不再是有效验收方式。bundle 自身的 schemastery 依赖仍安装在源码目录，锁定于 `plugins/qq-agent-presets/package-lock.json`。安装后重载或重启 DSH，让它重新加载 preset。

升级 DSH 后可运行 `node scripts/test-compaction-host-modules.mjs` 验证解析边界，再运行 `node scripts/test-compaction-dsh.mjs` 使用已安装的 DSH Desktop 在临时空 `DSH_HOME` 中验证共享类身份、图片卸载恢复和模型切换保护；测试不读取生产会话、不调用模型、不发 QQ 消息，也不修改 DSH 安装包。

脚本可重复运行；修改 MCP 配置前会备份目标文件，解析失败时不会覆盖它。preset patch 是生成文件，修改 preset 时请编辑 `dsh/agent-presets/<preset>/` 下的源文件，然后运行：

```bash
node scripts/build-agent-preset-patches.mjs
```

如果看到 `compaction-basic (qq-agent-presets/compaction-persona.mjs): never started`，先查看同一条目的具体加载错误，并运行上述宿主兼容测试；缺少宿主 API 时更新 DSH，不要向 bundle 安装另一份 `dsh-compaction-basic` 或 `dsh-llm`。bundle 链接或自身依赖缺失时可运行 `node scripts/setup-dsh.mjs <profile>` 后重载 DSH。若设置 `QQ_BRIDGE_SKIP_DSH_INSTALL=1`，脚本仍会安装并检查 bundle 源码依赖，但会跳过 DSH CLI 的 profile 安装；之后需手动执行 `dsh plugin --profile <profile> install`。

如果把仓库移动或重新 clone 到新路径，请再次运行 `setup-dsh.mjs`，以更新 profile 中的 MCP 路径和 bundle 链接。

安装完成后，重启 DSH（或重新加载 profile），使 preset、ownerQQ 设置、工具会话绑定守卫和 MCP 工具生效。QQ 工具调用由 qq-bridge 校验会话凭证。脚本不设置 DSH 运行模式，也不创建 `state/mode.json`。`ownerQQ` 设置位于 `qq-agent-presets.ownerQQ`。

电脑操作能力要求目标 profile 已安装并启用 `dsh-computer-use-win`，并配置本项目的 QQ MCP servers。项目只读取 computer-use 插件的工具命名空间并在 preset 中授权，不复制或打包插件本体。`desktop-agent` 可使用 `mcp__wincu__*`、完整的当前 `mcp__qq__*` QQ 工具集、可选配置的 `mcp__qq-memory__*` 记忆工具。数字角色可访问账号中的 QQ 会话，不受提醒来源或 `ownerQQ` 限制。群名片和昵称不参与 owner 判断。记忆工具通过桥接 API 访问固定的 A_Memorix namespace，MCP 不接触 A_Memorix 数据文件或 namespace API key。完整的群管理 API 不在这套工具里；其他已装 MCP 与 DSH 本机工具按当前 profile 的注册面提供，写代码与执行命令类工具由 `main-tool-guard.mjs` 隐藏并移交 `mcp__dev__*`。会话可由 WebUI 任务或 QQ 注意信号懒创建；WebUI 也可单独创建持久会话而不启动模型回合。

### 图片与动图依赖

图片读取工具会把大图缩小后再交给模型，并把 GIF/动态表情抽帧拼图；这些处理需要 FFmpeg。安装脚本和桥接启动时都会检查 FFmpeg，控制台的会话面板也会显示缺失警告。没有 FFmpeg 时，小图通常仍可读取，但超过 1 MiB 的图片可能无法提供给模型；动图无法生成多帧预览，超过上限时也可能无法读取。

安装 FFmpeg 后，把 `FFMPEG_PATH` 指向 `ffmpeg.exe`，或将其所在目录加入 `PATH`。例如在 PowerShell 中：

```powershell
$env:FFMPEG_PATH = 'C:\tools\ffmpeg\bin\ffmpeg.exe'
npm start
```

该写法只对当前 PowerShell 窗口及其启动的进程生效。若通过 `start.bat` 启动，脚本会在未设置 `FFMPEG_PATH` 时自动检查仓库旁边的 `..\ffmpeg\bin\ffmpeg.exe`；其它安装位置请在 Windows 用户环境变量中设置 `FFMPEG_PATH`。修改环境变量后重新打开启动窗口并重启桥接。图片工具失败时，数字角色会收到具体原因；缺少 FFmpeg 时应向用户说明部署依赖未配置。

固定前缀在 WebUI“全局数字角色”面板中按用途分模块维护。模块源文件是 `dsh/agent-presets/desktop-agent/prompt-modules.json`，组合后的内容写入 `agent.cordis.yml` 并生成 bundle patch。每个内置模块都可单独编辑或关闭，提示词内容由用户自行决定。编辑时也可以逐个添加自定义模块，为其填写名称和正文、单独启用或删除；自定义模块会追加在固定前缀末尾并持久保存。开关只控制提示词文本：长期记忆实际是否可用仍由 WebUI“长期记忆”页管理，`agent_rest` 仍负责正常结束活动回合。已有角色要加载修改后的固定前缀时，需重启 DSH 并在桥接 WebUI 选择“重建会话以加载新提示词”。桥接会先确认当前没有活动回合，再归档旧 session 并创建新的 `desktop-agent` session；DSH 中的旧会话历史会保留。

当前选中的 `roles/<名称>.md` 人格卡通过 `qq-agent-presets` 注册的 `{{qq_bridge_active_role_card}}` 运行时变量加入 DSH `persona.prefix`。变量在每次提示词组装时读取当前选择和完整卡片内容，因此切换、清除、改名、删除或编辑后，下一次模型请求使用新状态；persona 固定前缀不会随普通对话历史压缩而摘要掉。人格卡会占用每次请求的 system prompt token。建议卡片控制在 6000 字符以内；超出时控制台显示软提醒和 token 估算，仍完整保存和载入。没有选中卡片时变量为空，数字角色继续使用固定前缀中的通用定位。

同一面板下方的“运行时提示模板”维护桥接侧具体事件使用的文本：人格卡模板只负责格式化 persona 固定前缀内的动态卡片；QQ 来源提醒、休息到期/QQ 打断/异常恢复仍附加在对应会话消息中；长期记忆摘要只在新建或重建会话的首次提示中出现。这些模板保存在 `config.json` 的 `desktopAgent.promptTemplates`，保存后下一次提示词组装或对应事件即使用新内容。默认固定前缀包含人格卡变量；删除它后当前人格卡不会自动注入。若 DSH 报 `unknown prompt variable`，确认 preset 和新版 `qq-agent-presets` 已安装并重启 DSH。

在 DSH 的「插件 → 网页搜索」中配置提供方和所需凭据。`desktop-agent` 预设加载 `tool-web` 插件并沿用其默认配置，自动注册 `web_search` 和 `web_fetch`；实际是否可用还取决于所选提供方的就绪状态。搜索把查询交给 DSH 当前选择的 `ctx.web` 搜索提供方并返回来源；抓取把指定 URL 交给当前抓取提供方读取正文。DSH 会附加对应的用法提示，并标明网页内容是不可信数据。这个配置不控制桥接自己的 `webSearch` / `web-search-safe`。预设变更后重启 DSH 并在桥接 WebUI「主会话」中重建全局会话；如果 DSH 选择 `http` 抓取提供方，它直接发起网络请求，不经过桥接 `safeFetchBuffer`。

## 验证

**核对当前部署。** 登录 WebUI，在「系统运维 → 诊断与维护」查看 DSH 和 QQ 消息通道。进入已有角色会话，让它调用一次 `mcp__qq__qq_status`。成功回执应返回 `backend: "native"` 以及桌面 QQ 与原库只读连接状态。

在 DSH、桥接和原角色会话均已就绪后，仓库根目录的 `npm run probe:tools` 可只读核对 DSH 实际加载的 QQ 注册和当前角色最近一次新工具回执。脚本不触发模型调用。若提示尚无回执，在角色调用后再查，并核对时间是否晚于本次重启。

可以先运行不依赖在线 DSH 的回归：

```bash
node scripts/build-agent-preset-patches.mjs --check
npm run test:setup-idempotent
node scripts/test-autonomy-policy.mjs
node scripts/test-preset-local-tools.mjs
node scripts/test-audit-setup-guards.mjs
```

确认 DSH `agentPresets/list` 能列出 `desktop-agent`。全局数字角色应看到 `mcp__wincu__*`、完整的 `mcp__qq__*` 和 `mcp__qq-memory__*`。`web_search` 与 `web_fetch` 由 DSH `tool-web` 行的 `search` / `fetch` 配置控制，本仓库 preset 默认启用；是否提供给当前模型步骤还取决于 DSH 当前提供方的就绪状态。`ask_user_question` 和 `todo_write` 不再由 `desktop-agent` 挂载。写类工具（`write`、`edit`、`apply_patch`、`pwsh`、`bash`）应不可见，只读的 `read`/`read_image`/`glob`/`grep` 与 `mcp__dev__*` 应可见。记忆未启用时，调用记忆工具会收到明确的配置错误。缺少 `desktop-agent` 时，桥接不会回退到 DSH 默认 preset。

`verify-dsh-current.mjs` / `npm run verify:dsh` 不是只读检查：会创建真实测试会话并调用模型，且部分检查仍依赖旧版 profile 模块布局，不能作为新版桌面 ASAR 或 MCP manager 的完整兼容证明。不要在只读外部程序的排查中运行它；需要真实模型验证时再明确安排。当前版本可先运行本文的隔离 compaction / managed MCP 测试，核对现有角色工具回执则使用上面的 `probe:tools`。

## 常见问题

- **QQ 来信没有唤醒角色**。先在「系统运维 → 诊断与维护」确认桌面 QQ 通道与原库连接状态，再看「QQ 消息 → 提醒与发送」的开关和群聊触发词。核对角色是否睡眠或已停止，以及 `desktop-agent` 是否出现在 DSH 的预设清单。
- **数字角色会话不可用**：确认 `desktop-agent` 已出现在 DSH preset 清单，且 DSH profile 中的 `dsh-computer-use-win` 已启用；更新 bundle 后重启 DSH，再从 WebUI 提交任务或触发一条 QQ 注意信号。
- **`cannot resolve profile bundle`**：从仓库目录运行 `dsh plugin --profile <profile> install`，确认 profile 的 `package.json` 已注册 `qq-agent-presets`，然后重启 DSH。
- **MCP 工具不见了**：检查目标 profile 的 `cordis.patch.yml` 是否包含 `mcp-qq`、`mcp-qq-memory`、`mcp-dev` 三个条目及当前仓库路径，重跑 `node scripts/setup-dsh.mjs <profile>` 并重启 DSH。
- **preset 未出现**：检查 `qq-agent-presets` bundle 是否注册并安装，再运行 `node scripts/build-agent-preset-patches.mjs --check`；修改源文件后需重新生成 patch 并重启 DSH。
- **更新后后台会话报「未知的后台 preset」**。更新前已启动的 DSH Desktop 可能仍缓存旧插件。待当前角色回合结束后完全退出并重新打开 DSH Desktop，桥接重连后会在下一批任务重新尝试 Host。预建失败的批次会走隔离的 headless。可运行 `node scripts/test-background-presets-dsh.mjs`，用临时 profile 和模拟模型验证四个后台 preset。
- **401 / Cookie 鉴权失败**：确认 `DSH_HOME` 指向当前 DSH 根目录且本机凭据可读。`dsh.authToken` 通常应留空；详见根目录 README 的配置说明。
- **DSH Desktop 重启后桥接连不上**。默认启用端口自动发现，桥接会重新查找桌面版 API。如果配置了固定地址、禁用了自动发现或发现多个 API，核对 `dsh.baseUrl` 和 `dsh.autoDetectPort` 后重启桥接。

## 唤醒与消息读取模型

- 私聊、真正发给机器人的原生 @、已验证回复/引用、群消息中提到当前选中的人格卡名称、可选关键词，以及他人对当前账号的 QQ 戳一戳功能事件只向全局数字角色发不含消息正文的提醒；是否处理由 agent 自行判断。
- 普通群消息可以通过历史工具按需读取；`state/ntqq-reminders-<account>.sqlite` 仅保存待阅读提醒的位置和确认状态。
- 不靠长等待工具维持在线。每个活动回合必须以 `agent_rest`（或 `qq_agent_rest`）作为最后一个工具调用；休息限定为 1 至 15 分钟，省略时为 5 分钟，超出范围自动调整。用户可直接在 DSH 对话中发消息，或提交 WebUI 任务；有效 QQ 提醒也可提前结束休息并唤醒一轮。休息期间异常回合的指数恢复重试暂停。
- 交流可能还有后续时可先按需等待；休息到期后会发起新的模型回合，数字角色可以按需访问 QQ。频繁定时恢复会增加模型调用。
- 回合以 `completed` 正常结束却未调用 `agent_rest` 时，桥接首次立即发送收尾提醒，连续遗漏按 1、2、4、8、16 分钟递增补发（之后最长间隔 30 分钟）；中断或异常失败另走指数退避恢复。WebUI“停止自主运行”会取消当前和排队的 DSH 工作并持久停用自动恢复；只有从 WebUI 手动启动或提交任务才会恢复。
- 工具等待、读取和发送都由当前 agent 回合主动决定；回合文本不会自动转发到 QQ。
- 全局数字角色通过 QQ MCP 发送时自动使用全局 agent 令牌，任意合法群/私聊 key 均可用；`agent_rest` 不限制休息或停止状态中的后续工具调用，发送仍接受内容检查并记录审计。若数字角色通过 QQ 桌面界面操作，行为不经过这些桥接 API 检查。

更多权限与安全约束见 [RULES.md](../../RULES.md)。
