# 长期记忆方案

本文记录 qq-bridge 长期记忆的设计目标、运行时架构、合并/整理规则与安全边界。

## 目标

qq-bridge 使用一个跨电脑活动与 QQ 的共享长期记忆空间。QQ 是内容来源之一，数字角色自身的行动、发现和经历也是内容来源。群聊或私聊不会各自拥有独立的 DSH 会话或记忆库。

记忆来源只分为两类：

- `qq`：数字角色实际读取过的 QQ 内容，且数字角色判断值得保存后主动调用记忆工具。
- `assistant`：数字角色对自身经历、行动、发现、问题和结果的记录，由数字角色自行判断是否保存。该值是现有数据格式中的来源标记，不限定人格形态。

来源类别用于说明信息从哪里来，不等同于事实可信度。固定前缀引导数字角色记录涉及 QQ 的内容时，在正文和 `sourceContext` 中尽量注明具体群或私聊及相关说话人；引用他人说法时仍要明确归属，不能把转述自动写成已确认事实。`qq` 来源类别本身不区分不同的群或私聊，旧记录也不会自动补上来源；当前检索和共享上下文没有按群隔离。QQ 正文不会仅因收到、被提及或缓存在桥接中就自动进入长期记忆。

## 存储与运行架构

采用 MaiBot 集成 A_Memorix 的总体思路：结构化元数据和记忆正文作为可追溯记录保存；语义向量和关系图用于检索；Episode 与人物画像是从证据派生的整理结果。存储空间在运行时固定为一个全局 namespace，来源字段使用上述 `qq` / `assistant` 两个值。

MaiBot 源码中的 A_Memorix 宿主接入依赖 MaiBot 自己的服务和数据库。本项目复用其长期记忆架构与公开接口，不直接复制 MaiBot 的宿主集成代码。当前代码面向独立的 A_Memorix 2.x HTTP/JSON Gateway；MaiBot 项目内的旧版插件/数据目录不是这个 Gateway，不能直接填入配置，也不会自动迁移。若要复用 MaiBot 现有数据，需先按 A_Memorix 提供的正式导入/迁移接口处理。底层记忆服务应是唯一的存储所有者；DSH 工具、会话启动摘要和 WebUI 访问同一份数据。记忆写入仍由 Gateway 负责，WebUI 为完整浏览原始记录增加了受限的只读账本读取路径。

```text
DSH 全局会话
  └─ 按需调用记忆工具
       └─ qq-bridge 的 MCP/API 适配层
            └─ A_Memorix 记忆运行时与唯一持久存储

主会话成功 agent_rest ── qq-bridge 持久队列 ── DSH 记忆整理会话 ── 同一记忆工具/API

新会话启动 ── qq-bridge 查询精简记忆 ── 注入一次
WebUI      ── qq-bridge 管理 API   ── 浏览、编辑、取代或删除
```

运行时按本机 A_Memorix HTTP/JSON Gateway 接口访问服务。DSH 的 `mcp-memory-safe.js` 工具经桥接 API 转发到 Gateway；会话启动摘要和 WebUI 的搜索、读取、写入、替代与删除也由桥接访问同一个 namespace。WebUI 的“浏览全部”专用读取器按 namespace 映射定位 metadata SQLite，以只读连接分页读取活动原始段落；它不修改数据、不接触向量库或图文件，也不提供给 DSH agent-call。

A_Memorix 的独立服务单独运行，Gateway 与 gRPC 服务只监听本机回环。Windows 部署脚本固定使用官方 `v2.0.0a4` wheel 和 Gateway 发布文件，并校验 SHA-256；运行文件、Python 虚拟环境、密钥、数据和日志保存在 qq-bridge 的 `state/a-memorix/`，不需要 clone 上游源码或添加 submodule。部署脚本安装 `[rpc,observability,vector]`，其中 `vector` 提供 Windows 可用的 `faiss-cpu`；Embedding 配置使用每批 16 条以符合当前服务每批最多 20 条的限制。默认 namespace 开启 metadata-only 写入和 sparse 检索；没有配置 Provider 时不会产生外部模型调用，但也没有语义向量和自动关系抽取。项目不得为了工具进程和 WebUI 分别启动两个共享数据目录的 A_Memorix 写入者。

上游 A_Memorix 2.x 目前仍标为 alpha。部署版本及发行文件校验值记录在 `scripts/a-memorix.ps1`；升级前应核对上游版本与 Gateway 协议并一并更新固定校验值。本项目只依赖 HTTP/JSON 公共接口，不捆绑或复制 A_Memorix 服务端源码。桥接侧的 namespace API key 只从不入库的 `config.json` 读取，不传给模型，也不写入工具调用参数日志。

表情包使用另一独立 namespace `qq-bridge-stickers`。角色经历工具、启动摘要和每日整理只访问角色记忆空间；QQ 表情检索由桥接访问表情空间，按当前目录回查图片 ID。详见 [聊天时选图与复检](CHAT_LEARNING.md#聊天时选图与复检)。

## 旧记忆回顾

启用长期记忆后，桥接在 DSH 就绪时以及每五分钟检查本机活动原始段落。默认打开的 `memoryCurator.enabled` 独立控制这项功能（当启用可选 `decision.modules.memoryCurator` 时，默认以 `jev-1.14` 和严谨的 `keep` 倾向判据在 `@0.65` 门槛仅对 `qq/` 来源执行高置信 `keep` 前置粗筛）。检查无需主角色发言或休息。候选按来源隔离：QQ 的 `sourceContext` 必须能识别唯一的群或私聊，角色自身经历另行分组。根据同来源词项的稀有程度选择相近原文对，排除已取代的记录和回顾生成的摘要。一轮依次处理全部候选，无每日组数或 token 配额。孤立原文保留，原文版本指纹用于跳过已审组合。

独立 `memory-curator` preset 只读任务中附带的原文，返回保留、合并、时间变化或经验总结。桥接优先建立独立 DSH Host 会话，未加载新版 preset 时可使用相同提示词及拒绝全部工具的隔离 headless。生产写入前通过 Gateway 重读原文核对版本，再保存带证据 ID 与 `supersedes` 的新段落。`merge`（重复去重）、`timeline`（严格同一持续事件/任务的连续演变）与 `insight`（自身经历跨次经验提炼）在确认新段落落库后都会进一步核对版本并删除对应的两条源记录，真正实现 `2 → 1` 减量。撤销会先尝试按原始证据恢复已减量删除的源记录，再删除本次回顾产物；控制台另提供一键「清理已合并/取代旧原文」（`prune_superseded`），在核实取代记录仍在库内时清理历史存留的已被合并/时间线整合/经验提炼/取代旧原文。提议引入原文没有的长数字、合并对象的已知参与者完全不同、或正文已存在时保留原文。新增或修订的原文可以与已审过的旧记录重新配对。

每个 Gateway 地址与 namespace 的暂停状态、证据版本、决定、写入回执与已减量源 ID 保存在 `state/memory-curator/`。中断后先按稳定 external ID 恢复，再完成未完减量删除或处理新任务；撤销仅移除通过回执核实的本次产物。在「长期记忆 → 整理任务」可查看最近决定、清理旧原文并跳转用量统计。生产后台回合按「旧记忆回顾」单列计量。该功能需要本机账本；模型调用前逐条比对配置的 Gateway 与本机账本原文，跳过不一致的记录。

桥接只解析模型最终答复中的 JSON。若某组答复格式无效，控制台将它从「本轮待处理」移至「下轮重试」，本轮继续处理其他候选。只有通过校验的决定才计入「已审阅」。

需要验证模型判断时运行 `node scripts/evaluate-memory-curator.mjs --all`。它使用当前配置的模型评估所有候选，在 `state/memory-curator-evaluations/` 保存单独的评估结果，无 Gateway 写入。省略 `--all` 时各取一个来源类别的样例。相同模型、提示词与证据版本可复用已完成评估。

## 谁决定保存和检索

主 DSH 会话负责判断何时自行调用记忆工具。另有项目侧的独立整理流程：主会话成功调用 `agent_rest` 后，qq-bridge 按配置时区每天最多排队一次；该次会整理到当天触发的休息边界，之后新产生的内容会在下一个可触发日接续处理。桥接按持久队列读取 DSH 会话中已记录的可见消息和成功工具结果，默认按 `llmProviders.routes.memoryOrganizer` 走**桥接直调**（每段使用全新独立上下文，仅向所选供应商的大语言模型暴露五个长期记忆工具并直连本机 `memoryGateway`，不创建 DSH 后台整理会话、按段持久化本地 `chunkReceipts` 回执，单步用量记入 `token-ledger` 的 `memory` 分类）；当所选直调供应商尚未配置密钥或用户在控制台显式切为「跟随 DSH」时，回退至 DSH Host「长期记忆整理」分组会话（`memory-organizer` preset）或隔离 headless 模式。首次启用长期记忆后，桥接会补查当前会话尚未排队的成功休息边界。整理器只使用主会话实际读到并留在 DSH 记录中的证据，不扫描 QQ 消息库。它可以选择不写入；不会逐条自动归档 QQ 消息，也不会每个回合无条件写一条摘要。

- QQ 记忆只从数字角色已经读取的内容中选择；数字角色通过记忆工具明确提交后才保存。
- 数字角色自身经历由其自主选择记录。提示应给宽泛、非穷尽的方向，不要求每项任务都写记忆，也不把可记忆内容限制在固定清单中。
- 数字角色可以按需搜索、读取和维护记忆。交流涉及过去的共同经历、约定或偏好，或对方提到“上次”“还记得吗”等内容时，固定前缀和 `memory_search` 工具说明会引导它结合当前话题、人物和场景主动检索，必要时读取原记录并核对来源；这不要求每条消息都查。收到 QQ 提醒本身不强制触发记忆检索或保存。
- 工具参数可提供自然语言记忆内容和可选的关联元数据；来源标记应由可信的工具调用上下文限制为 `qq` 或 `assistant`，不允许写入任意来源类别。`assistant` 是现有数据格式中的来源值，表示数字角色自身经历，不规定它的人格形态。

## 写入与合并

主角色和独立整理器在写入前先用 `memory_search` 找同一事项的记录。新事项用 `memory_save`。已有同题笔记时，逐条用 `memory_read` 核实内容和真实 ID，再用 `memory_replace` 提交完整正文。MCP 的 `memoryIds` 接受单个 ID 或 1 至 10 个 ID 的数组。桥接 API 也接受旧的单条 `memoryId` 字段。

桥接先读齐目标并核对来源，再通过 Gateway 写入新记录。多条 QQ 记录的每个 `sourceContext` 必须能识别出同一个 `group:群号` 或 `private:QQ号`。缺失或冲突时整次合并失败。整理后的正文应保留发言归属，元数据保留来源说明，并对旧证据和新增 `evidenceReferences` 取并集，最多 20 项。`tags` 和 `participants` 默认取并集，也可显式指定。

新记录以 `supersedes` 保存直接取代的 ID，单条为字符串，多条为数组。若被取代记录本身已经更正过旧信息，`supersededIds` 延续其已知的更早 ID。只有收到有效的 `storedIds[0]` 才逐条删除旧记录。回执的 `memoryId` 指向新记录，`replacedIds` 列出已确认删除的旧 ID，`retainedIds` 与 `warning` 标出删除未确认的项目。需要保留旧原文时，也可用 `memory_save` 携带 `supersedes` 写入更正。

## 独立整理的读取失败与恢复

QQ 读取结果的 `text`、`plain`、`tail` 若完整值恰为通用占位 `[notice]`，整理器只保留该次读取的消息身份、来源、发送者和时间等元数据，不把占位当成聊天正文。同一来源、同一消息在主会话其他成功读取中已有正文时，保留已读正文；先见占位、后见正文时可补全，并以 `bodySourceSeq` 标明实际提供正文的 DSH 事件。只有占位时不推测内容，也不解释为撤回。含 `[notice]` 的正常文字及其他括号标记不受影响。整理不会为此回查当前 QQ 数据补证据。

上述占位处理从证据版本 3 开始。版本 4 还会压缩桌面工具结果：浏览器操作保留标签页、动作、目标和有界页面文字，OCR 保留识别文本摘要，控件树保留窗口信息；外部工具结果事件超过 16,000 字节时只保留脱敏预览。版本 5 额外支持对已被 DSH 溢出截断（含 `(Omitted ... bytes. Full formatted result stored at:` 页脚）的 QQ 消息列表读取（`qq_get_conversation_history` / `qq_get_unread_messages`）做结构恢复：仅提取首尾完整可见的消息对象与 `readThroughSeq`，丢弃被 `[...]` 切断的残片及本机临时文件路径，标记 `partial=true` 与 `resultTruncated: true`，不读取临时文件也不回查 QQ 数据库；同时在 QQ 历史与未读接口中限制单页模型视图体积（默认 40,000 字节上限），超限时返回前段消息与翻页游标并仅确认实际返回的未读条数，从源头避免再次溢出。整理模型只能依据实际保留的内容，事件上的 `resultTruncated: true` 标明结果不完整。版本 6 支持在同一来源、同一 `messageId` 的多次 QQ 读取间，当一侧为纯卡片占位符（`[card]` 或 `[卡片]`）且另一侧为已解码卡片摘要（`[卡片：...]`）时合并升级并保留已解码摘要（首次在后续读取看到已解码正文时记录 `bodySourceSeq`）。此外，`qq_get_forward_msg` 不纳入消息流 `readThroughSeq` 校验；对于单条事件级异常（字段冲突、非溢出截断、缺少未知消息流 `readThroughSeq`、非 `append` 工具替换等），整理证据提取改为记录非阻断 `warnings` 并降级继续，避免单个会话中的局部异常连带卡死后续所有每日记忆整理任务；仅 DSH 会话分页读取本身失败（`!range.complete`）仍报错重试而不推进游标。

新任务和在切块前失败、尚未绑定整理会话的任务使用版本 6。已记录分段总数、完成进度或整理会话的任务继续使用原证据版本，重试沿用原分段边界和 `externalId`。

`memory_read` 只接受记忆工具实际返回的 ID，不能用描述、占位词或猜测的 ID。Gateway 明确返回 `HTTP 404`、`code=not_found`、`message=memory not found` 时，桥接按“记录不存在”处理，MCP 返回 `found=false`。模型可重新检索；未找到旧记录不表示相关事实不存在，也不能据此虚构旧内容或更正关系。namespace/路由不存在、鉴权失败、连接失败、服务异常及写入失败仍是错误，不会作为空结果吞掉。WebUI 读取不存在的记录得到 `result=null`，替换操作不会继续写入。

整理任务按同一来源顺序执行。前一范围失败时，后续范围保持排队。WebUI 重试会清除旧模型锁定并重新解析当前路由/最新模型；从本地持久化 `chunkReceipts` 与（若任务曾绑定旧 DSH 整理会话）DSH 持久事件合并恢复已完成分段（保留原证据版本与既有 `externalId` 边界，支持 DSH 与桥接直调之间双向无缝接续）。桥接直调模式下每段天然处于全新独立上下文，严格校验仅允许调用 5 个记忆工具、写入前强制校验本段 `externalId` 格式、执行 `memoryGateway` 后校验写入回执与 `MEMORY_ORGANIZER_DONE` / `MEMORY_ORGANIZER_NO_CHANGE` 标记，且仅在未执行任何工具前允许自动切换备选模型。跟随 DSH 模式下，重试轮换到新的干净整理会话，回合须以 `completed` 结束且最终答复须带有完成标记；若回合以错误或中断结束，桥接将 DSH `turn/end` 的真实错误代码与摘要透出到任务状态，Host 无法预建时沿用隔离 headless 模式并检查进程正常退出。两种模式共用同一套工具错误恢复判定：若一次保存失败，模型可在同一回合使用本段同一 `externalId` 修正重试，只有收到该条目已写入或已去重的 Gateway 回执，才会消除这次保存错误；若同一回合中 `memory_search` 失败，仅当在该失败结果之后新发起的 `memory_search` 调用成功返回时清除该检索错误（同批并行发起的兄弟调用成功不能清除）；若 `memory_read` 失败，仅当后续针对同一 ID 新发起的 `memory_read` 成功返回时清除；`memory_forget` 或未授权工具调用失败不可清除。未修复的工具错误会保留游标并显示脱敏后的具体原因。DSH 模式下桥接在提交新会话的第一段前设置日期和序号标题，当单个整理会话达到 3 个回合、累计上下文用量达到 80,000 tokens、触发上下文压缩或上轮未正常完成时新建下一整理会话；若在复用会话上命中上下文窗口上限，自动新建干净会话重试该段一次。任务完成后自动归档登记过的空闲 DSH 整理会话，未完成任务引用的会话继续保留。

2026-11-04 排查发现，11 月 1 日的 190 段积压任务曾在第 76、133、163 段因不存在的 `memoryId` 返回 404；其中两次参数为 `PLACEHOLDER` 和 `see summary`。此前将所有读取错误统一判为整段失败，导致同来源后续任务等待。针对这条故障链，已补充 `npm run test:memory-organizer`：覆盖明确的缺失记录、真正的服务/写入错误、真实 MCP stdio 返回、CLI 完成状态、中文流分片，以及重启后完成分段的核对；全部使用隔离数据和模拟服务。

整理器的实时处理与重启恢复使用相同的写入回执判定。`memory_save` 以接收或去重的 ID 确认写入，`memory_replace` 以本次调用返回的新 `memoryId` 计为一次写入。旧记录部分保留时，新记录仍已落盘。回执需与对应工具调用和分段的稳定 `externalId` 匹配，结合正常结束和完成标记才推进该段游标。

## 新会话启动上下文

每个新建或重建的全局 DSH 会话，在第一次工作提示中得到一份精简摘要，内容优先包括：

- 数字角色近期有价值的经历、尝试结果和发现；
- 仍未完成或需要继续跟进的事项；
- 少量长期稳定且对当前工作有帮助的用户或项目偏好。

QQ 联系人或群聊记忆按当前任务和对象按需检索，不把所有 QQ 记忆一并注入。摘要只在新会话首次引导时注入，不在每轮重复注入。单一 DSH 全局会话、停止/休息/异常恢复规则保持不变。

`memory_search` 和首次会话摘要共享检索逻辑。桥接扩大候选集（最多 50 条），从本次命中的元数据收集被取代的 ID，兼容单个字符串、数组与逗号分隔格式。按来源筛选后，相同正文（忽略首尾和连续空白）只保留 Gateway 排在前面的命中，再截取请求条数。检索摘要只引用最终可见的记录。若更正记录不在本次候选集中，检索无法据此判断旧记录是否已被取代。

## WebUI 管理

WebUI 管理同一个长期记忆空间，侧栏按“长期记忆”归组，并拆为“检索与记录”和“设置”两个入口。检索与记录页提供按时间检索、关键词搜索、按来源筛选、查看记录和证据、编辑、标记被新记录取代，以及删除；设置页管理 Gateway 连接、首次会话摘要和 Embedding / LLM Provider。界面操作经桥接管理 API 访问后端；DSH 使用独立的 MCP 工具，不获得 WebUI 管理令牌。

检索模式按输入自动选择：只有关键词时使用 `SEARCH`，只有时间范围时使用 `TIME`，关键词和时间范围同时提供时使用 `HYBRID`。A_Memorix 要求 `TIME` 与 `HYBRID` 至少提供一个起止边界；控制台会在请求前提示无效的空范围，避免 Gateway 返回参数错误。未选择日期的关键词搜索不再错误地请求 `HYBRID`。

界面与 MaiBot 当前的 A_Memorix 记忆模型保持一致：原始记录作为可追溯证据，关系、Episode 和人物画像属于整理与召回视图。qq-bridge 当前客户端实际使用 Gateway 的记录写入、检索、按 ID 读取和删除接口；`SEARCH`、`TIME`、`HYBRID`、`EPISODE`、`AGGREGATE` 是检索模式，不代表对应的管理接口也已开放。MaiBot WebUI 的管理路由依赖 MaiBot 宿主服务，不属于独立 Gateway 接口。

修改事实时以新记忆记录替代旧记录并保留来源和变更关系。删除操作应由后端完成，并同步清理由正文派生的索引或关联；不能只从界面隐藏一条记录。

目前已使用的 A_Memorix Gateway 记忆接口没有独立的“列出全部记忆”操作。WebUI 的相关度检索仍受 Gateway 返回条数限制；“浏览全部”通过独立只读适配器分页读取活动原始段落，按事件时间或创建时间倒序排列，并可按正文、来源和时间筛选。这个列表不包含已删除段落，也不把关系、Episode、人物画像等派生对象混入原始记录列表。

只读账本适配器从 A_Memorix 控制数据库读取当前 namespace 的 storage key，并限制路径位于配置的数据目录；查询固定在 `paragraphs` 表、使用参数化 SQL、每页最多 100 条。连接启用 SQLite `mode=ro` 和 `query_only`，缺少必需表或列时拒绝读取并提示检查版本兼容性。此接口只接受控制台鉴权，不进入 agent-call 白名单。所有写入仍走 Gateway。

“浏览全部”不是额外安装的 Python 应用，也不需要手动启动脚本。桥接会自动调用仓库内的 `scripts/a-memorix-readonly-list.py`，复用 `scripts/a-memorix.ps1 setup` 创建的 `state/a-memorix/venv/Scripts/python.exe`；该部署本身要求 Python 3.12+，读取器只使用 Python 标准库，不需要额外 `pip install`。它读取本项目 `state/a-memorix/data/` 下的 namespace 数据，因此本机 A_Memorix 安装、虚拟环境和账本必须存在。若虚拟环境缺失或损坏，可重新运行部署脚本的 `setup`；若预期的账本数据缺失，应检查 `config.toml` 中的数据目录并从备份恢复，重新 `setup` 不会恢复已丢失的记录。若只配置了另一个 Gateway 或数据目录不在本机 `state/a-memorix/`，全量浏览不会读取那个实例，但 Gateway 检索与常规记忆操作仍按其连接配置工作。

### MaiBot WebUI 模块与当前 Gateway 能力缺口

部署脚本固定使用 A_Memorix Gateway `v2.0.0a4`（版本定义见 `scripts/a-memorix.ps1`）。当前将 Gateway 源码视为只读；未获得正式新版接口前，不修改其源码、二进制或底层存储。MaiBot 源码中的 `src/webui/routers/memory.py` 是 MaiBot 宿主 WebUI API，依赖 MaiBot 自己的记忆服务和数据库会话，不是独立 Gateway 的实现。

qq-bridge 现有客户端只调用记忆写入、批量写入、读取、删除和检索接口。已安装 Python 包中的 Gateway 协议另外包含 namespace 健康/能力、整库备份与恢复，以及按来源删除任务等服务契约；这些能力目前尚未接入 qq-bridge。整库备份/恢复可以作为后续可用性核对项，但它不能替代 MaiBot 的资料导入解析、导入任务队列或记忆包管理。开始实现前，还需确认当前发布版的对应传输接口确实可用，并核对所需权限。

以下 MaiBot WebUI 功能没有在当前记忆 API 契约中找到对应管理接口，因此基于固定的 `v2.0.0a4` 不能完整实现：

- **人物画像管理**：按平台账号查询完整画像快照，读取画像支撑证据，确认/维护别名，设置或删除人工覆写，以及纠正画像证据。已知 `person_id` 可作为记忆检索条件，不等于画像查询与维护 API。
- **记忆流审计**：按聊天、时间、事件类别列出段落、Episode、画像、反馈纠错、删除和维护事件，并查看事件详情、跳转到相关对象。`TIME` 只能按时间检索记忆记录，不能重建这些审计事件。
- **知识图谱管理**：列出/搜索节点和关系、查看节点/边/段落详情，以及创建、改名、删除节点或关系、调整关系权重。
- **Episode 管理**：Episode 模式检索可用；按条件列出 Episode、查看管理状态、迁移回填、重建及处理待办等操作接口缺失。
- **图片记忆管理**：图片资产列表/详情/内容、图片检索、关联与观察记录维护、索引回填和图片任务队列接口缺失。
- **记忆检修与纠错**：记忆强化/冻结/保护与逐条恢复、纠错预览/执行/回滚、反馈纠错历史，以及检索调优任务和配置管理接口缺失。
- **完整导入流程**：文件/文本/目录导入、Raw Scan、LPMM 转换、时间数据回填、MaiBot 迁移、分块任务队列，以及 MaiBot 记忆包的导入/导出/安装管理接口缺失。Gateway 的 namespace 备份/恢复只覆盖整库备份语义。
- **完整删除管理**：按单条 ID 删除和按来源提交删除任务有对应能力；MaiBot 的删除预览、操作历史、逐项恢复、回收区维护等接口缺失。namespace 级恢复不等同于逐条恢复。

后续升级检查应以官方 Gateway 发布说明和公开协议为准，逐项核对画像、审计时间线、图谱、Episode、图片、导入、检修、删除管理和调优接口是否正式开放，并确认接口作用于 qq-bridge 正在使用的 namespace。Gateway 或本地数据结构升级后，也要检查只读账本适配器的字段兼容性；不兼容时保持安全失败并更新读取器。确认前，不在 WebUI 中展示无数据来源或只能伪造的同名功能；`TIME`/`EPISODE` 检索、namespace 状态、整库备份和原始段落全量列表等能力应单独标注，不宣称已实现对应的 MaiBot 管理模块。

通过 A_Memorix 的删除接口删除活动记录；若该版本将删除项放入可恢复区，实际清理期限仍由后端策略决定。编辑时先保存新记录并标记 `supersedes`，成功后再请求删除旧记录。若旧记录删除失败，WebUI 会显示警告并保留新旧记录，避免更新失败造成数据丢失。

## 部署前提与回归覆盖

桥接已接入 Gateway 客户端、五个 DSH 工具（`memory_search`、`memory_save`、`memory_read`、`memory_replace`、`memory_forget`）、全局会话令牌校验、记忆参数日志省略、首次会话自身经历摘要、休息后每日独立整理会话（`memory-organizer`），以及 WebUI 搜索/全量原始记录只读浏览/查看/新建/编辑/删除。`agent_rest` 不限制记忆工具调用。WebUI 可配置本机 Gateway 地址、已创建的 namespace、桥接启用状态、namespace API key、请求超时和启动摘要上限；Gateway 地址仅允许本机回环地址。Embedding/LLM Provider 由用户在 WebUI 手动配置 OpenAI 兼容服务地址、模型和密钥。A_Memorix 目前使用 OpenAI Chat Completions；请确保配置的服务兼容该协议。Provider 密钥只写入本机 `state/a-memorix/secrets/`，不回显，保存 Provider 变更会重启 A_Memorix。Windows 部署入口为 `scripts/a-memorix.ps1 setup|start|stop|status`；未启用时桥接照常工作，WebUI 会说明当前状态，记忆工具返回明确的配置错误。

Windows 部署脚本将 A_Memorix `v2.0.0a4` 启动在 `127.0.0.1:8080`，创建 `qq-bridge` 与 `qq-bridge-stickers` 两个 namespace 及各自 API key，并启用本地 `config.json`。Embedding/LLM Provider 可在 WebUI 设置，配置之后仍需检查模型服务实际可用性：Gateway 的 `/healthz` 通过只说明服务可访问，不代表 namespace 的向量检索或模型调用正常。部署脚本默认安装 `faiss-cpu`（`vector` extra）；已有向量池的服务首次重启时，A_Memorix 会先跳过实际 Embedding 自检，后台默认约 180 秒探测确认指纹后，检索从 `sparse_graph` 切换为 `hybrid`（`dual_vector_pool`）。带时间边界的 `TIME` 请求可返回记录；`HYBRID` 不带时间边界会被 Gateway 拒绝。使用 `start.bat` 时会在桥接启动前尝试启动已安装的 A_Memorix 服务；直接运行 `npm start` 时需先手动运行部署脚本的 `start`。部署步骤见 [DSH_SETUP.md](DSH_SETUP.md)。桥接管理 API 只供带控制台令牌的 WebUI 使用；DSH MCP 工具只通过受全局会话令牌保护的 agent API 使用。记忆内容会经本机 Gateway 交给 A_Memorix；配置 Embedding/LLM Provider 后，记忆内容会按配置发送到相应服务。

`memory.timeoutMs` 默认 45 秒；新会话摘要有独立的 8 秒请求上限，超时后继续提交首次提示。`bootstrapLimit` 默认最多检索 6 条自身经历来源记录，`bootstrapMaxChars` 默认最多注入 2500 字符，均可在 `config.json` 调整。

离线回归已覆盖：
- `scripts/test-memory-consolidation.mjs`：`memory_replace` 预读、同来源校验、`supersedes` 链延续、新写后删与检索去重；
- `scripts/test-memory-organizer.mjs`：休息后每日整理证据提取（含 `[notice]` 占位、版本 4 桌面工具结果压缩、版本 5 溢出 QQ 列表严格恢复与版本 6 卡片占位升级合并）、缺失记录 `found=false` 处理、真实 MCP stdio 往返、写入回执、DSH `turn/end` 错误透出、重试刷新模型与会话轮换/上下文阈值保护以及重启游标恢复；
- `scripts/test-a-memorix-readonly.mjs`：WebUI 原始段落 SQLite 只读分页、筛选、越界拒绝与数据库零修改保证；
- `scripts/test-llm-providers.mjs`：桥接统一供应商/模型库、多轮工具调用循环（含思考/签名透传与中途禁回退）、桥接直调 `memory-organizer` 严格 5 工具循环/`chunkReceipts` 落盘/`tokenLedger` 记账，以及旧 DSH 断点与纯本地断点恢复；
- `scripts/test-background-presets-dsh.mjs`：`memory-organizer` Host preset 工具隔离与会话归档。

## 边界与非目标

- [NTQQ 历史只读读取器](NTQQ_HISTORY.md) 可按 QQ 来源查询客户端本机记录；记忆整理的证据仍仅来自角色在主会话中实际读取过的消息，不会自动批量导入未读 QQ 历史。
- 不恢复按 QQ 群/私聊拆分 DSH session 或记忆库。
- 不设置周期性模型心跳，也不在每个活动回合无条件运行 LLM 总结。
- 不因消息提醒自动读取或保存 QQ 内容。
- A_Memorix 的人物画像和关系图用于整理、召回证据，不取代原始来源记录。
