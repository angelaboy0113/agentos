# AgentOS 文件、数据与日志位置

隔离浏览器只在当前页面内存中关联登录尝试和只读请求。新诊断字段 `websiteInitializationFailure` 仅包含登录 HTTP 状态、只读请求方法、已审核的路径模板、响应状态和 UTC 时间。卡片以北京时间展示。诊断中不写入响应体、动态路径值、查询串、账号或口令。工具返回的证据进入原任务的环境结果。等待期间延迟到达的证据随 `deferredWebsiteReads` 保留旧授权和检查点，不再用于申请登录。旧记录没有明确认证成功信号时继续按原证据解释，不能事后补造成功标记。

多页登录在私有环境清单中记录应用根、凭据引用和选定的只读接口约束。新审核的根使用 `applicationSession: "reviewed-root-v1"`，以项目、运行环境、来源、应用根路径和凭据引用派生 `website-sessions` 下的目录。旧配置继续使用原会话目录。每个任务的 `websiteTarget` 保存在本机授权范围内，浏览器标签、页面引用与查询结果按任务隔离。审核材料、暂存清单和备份均保留在私有目录，不进 Git。详见[操作步骤](login-navigation.md#同一应用的多页登录)。

[联合工作簿](verified-workbook-followup.md)沿用每个任务的 `exports` 目录。输入配方和范围随数据集保存。源表单元格、分类明细与复算记录均按原任务归属隔离。待投递项保留原审阅文件及 `publishedWorkbook`，领取发送的成员记录发送进度，所有成员复用同一飞书回执。投递副本不再作为新候选。保留与清理沿用原任务规则。

[报表接续记录](bounded-report-execution.md)在数据目录的 `exports/<任务号>/` 下，与任务证据一起备份。持久目录包括 `datasets`、`report-progress`、`pending-reports`。数据目录下的 `report-work-slots` 为进程锁，工作盘中的匿名索引可重建。

[群应用提问](bot-inquiries.md)的私有策略存放在实例的 `runtime/bot-inquiries.local.json`。主状态 `botInquiryReceipts` 保存按群与原消息散列的处理记录。多助手未全部接单时保存正文与接收范围的摘要及待接收助手，全部接单后沿用原完成时间格式。`botInquiryPending` 只保存路由摘要与待读消息 ID。两项随主状态备份恢复，避免重启重接相同消息。

数据目录下的 `database-read-slots/` 用于[生产取数并发控制](production-database-connections.md)。服务运行期间不可清理该目录。旧绑定只含摘要，占用以本机文件锁为准。

排除主机保存在私有环境配置。旧任务被安全接续时只保留原证据和排除事件，清除旧网页授权和浏览器检查点。不会删除原始报表或修改账号。见[排除网页来源和接续验证](website-exclusions.md)。

[群答疑](group-relay.md)单独使用实例的 `runtime/group-relay.local.json`、`runtime/relay-lark/` 和 `数据目录/group-relay/`。单群预览及限时试用使用 `preview.sqlite` 和可选的 `runtime/group-relay-trial.local.json`，按次保留无原文、无个人标识的汇总和投递状态。正式模式按群 ID 摘要独立使用 `live-<摘要>.sqlite`，保存范围绑定、游标、问题、成员、群内回执和按卡片与参与人去重的反馈。正式模式不读取旧预览队列或试用文件。启用中的库按北京时间跨日清理已完成的问题、成员、投递和反馈，未完成的工作保留到处理完毕。停用的库不再轮询，应按保留策略清理。不要复制到长期历史、对话记忆或发布包。飞书会话里的消息遵循飞书自己的留存规则。

答疑短卡使用现有待投递表，以 `relay-card-v1` 标明文案、名单和固定提示的格式。投递后清空待发正文。旧版已排队的文字仍按原格式和 UUID 发送。回退到不识别短卡的版本前，先核对待发项和已发回执，避免把卡片记录当作文本或重复投递。

源码按实际提交复用、并发远端核对合并与空间核算边界见[源码准备效率](source-efficiency.md)。

用户指定HTML/PPT/Word等格式、实际核验、原话题交付与文件追问见[通用文件输出](document-artifacts.md)。

部署平台证据使用按应用、部署组和命名空间隔离的原生只读工具；部署变更时间与实际容器版本分别核对，见[TSF部署读取](tsf-deployment-reads.md)。投影后的证据随当前任务保存，登录凭据仅在本机加密库。

任务状态采用惰性事务与逐记录编码，保持现有 JSON 迁移格式；详见[状态存储与内存](state-memory.md)。

维护备份独立于业务历史保留，按登记目录、完整回退点及恢复锚点执行空闲整理；见[自动维护备份](maintenance-backups.md)。

维护者可另设[本机文件保留期](local-retention.md)。控制面独立核对卡片最近活动、附件回执及后续版本的验收记录，保留有活动、引用或固定保留要求的目录。

网页调查保留结构化的实际页面证据，区分不同应用、未定位目标和导航受阻；详见[网页调查诊断](website-findings.md)。

已交付文件补列采用完整输入键集合和任务内补充数据左关联，保留原列/行序与两个取数时点；见[报表补列](report-append.md)。

已交付文件作为同可见问题链输入接续，派生版本与原文件绑定、独立保留；见[文件接续](delivered-file-followup.md)。

1.52.0长任务与查询规则见[完整查询与大结果接续](long-query-continuity.md)：原范围自动复核续期、无整批查询截止、历史数据不按24小时失效、大结果保存续读；不改变只读权限及完整文件核验。

1.51.0数据集信封新增createdAt，仅表示工件创建，原readAt不变；旧工件缺少时不补造。calendar-v3统计配方与civil_day/month筛选随原任务datasets完整备份，旧程序不能重放新配方。目录及预览展示改进、回退兼容边界见[报表效率与接续](report-efficiency.md)。

本页回答“AgentOS 生成的东西都在哪里”。默认程序目录以下用 `<agentos>` 表示；默认运行数据根目录是 `<agentos>/data`，可用 `AGENTOS_DATA_DIR` 改到其他绝对路径。

快速查看本机实际路径和占用大小：

```powershell
.\scripts\show-storage.ps1
```

该脚本只显示路径、是否存在和大小，不读取或输出消息、凭据、日志正文。

## 项目目录内

| 位置 | 内容 | 是否敏感 | 是否进入 Git |
|---|---|---:|---:|
| `src/` | Control Plane、Runner、Codex 连接和持久化源码 | 否 | 是 |
| `config/*.example.json`、`config/roles/` | 可复制示例、角色规则和协议 schema | 脱敏后否 | 是 |
| `AGENTOS_CREDENTIAL_VAULT_DIR` | 运行用户专用 AES-GCM 凭据库；主密钥与密文权限分别为 `0600`，目录 `0700`；不记录引用名和密文内容到日志 | 是 | 否 |

新录入凭据直接写本机加密库；旧 Keychain 凭据可由 `scripts/migrate-keychain-credentials.mjs` 一次迁移。迁移只输出数量，不输出引用名、账号或密码。密文库与主密钥不得进入 Git、聊天或迁移公开包；加密备份必须同时保留两者。

报表文件在 `finalize_report`/`refresh_report` 返回后立即注册到当前工具阶段，下一次 `inspect_report` 可直接核验。跨 job 仍只认控制面已持久化的本任务文件，不放开其他任务路径。
| `config/*.local.json` | 真实项目路径、群 ID、机器人/真人 ID、网络出口 | 是 | 否 |
| `.env` | 可选环境变量和令牌 | 严重敏感 | 否 |
| `docs/`、`scripts/`、`test/` | 设计、部署、维护、辅助脚本和回归测试 | 否 | 是 |
| `data/codex-conversations.json` | 可选群会话的持久线程引用、待定请求与最近决策；依赖本机 Codex 会话文件，0600，不是登录文件 | 是 | 否 |
| `data/knowledge/knowledge.sqlite` | 显式团队范围内的通用知识、版本、依赖指纹、索引与命中计数；不包含原始聊天。见[团队知识](team-knowledge.md) | 是 | 否 |
| `data/memory.json` | 按范围的持久摘录摘要、来源指纹及停用记录；详见[记忆管理](memory-management.md) | 是 | 否 |
| `data/agentos.json` | Job、Mission、对话、AI 决策、状态、结果、发送、幂等记录及最近 200 项本机设置审计 | 是 | 否 |
| `data/exports/<JOB>/` | 完整分组报表 CSV，含实时业务金额；通过文件校验后回复原提问。见[报表导出](report-exports.md) | 是 | 否 |
| `data/exports/<JOB>/report-*.verification.json` | 最终文件的列/覆盖/分量核验及业务依据，与CSV绑定；不等于人工业务验收 | 是 | 否 |
| `data/exports/<JOB>/datasets/` | 本任务完整数据集检查点，含范围指纹、取数时间和摘要；普通查询长字段可保存为明确标记不完整的证据，不参与完整报表；不进入团队知识。不按固定24小时失效；按当前授权复用并保留原始取数时间；启用历史保留策略后随过期任务清理 | 是 | 否 |
| `data/lark-cli/reports/` | CLI 文件回复副本，需与正式导出文件分别清理 | 是 | 否 |
| `data/website-evidence/<JOB>/` | 用户要求的当前网页视口截图，等待接口/渲染稳定，仅凭据及显式敏感区灰色遮挡，未就绪时标记现场证据；摘要校验后通过原话题投递，待发送保存在websiteEvidenceDeliveries，随问题保留策略清理 | 是 | 否 |
| `data/attachments/<JOB>/` | HTTPS/OpenAPI 接入下载的任务附件 | 是 | 否 |
| `data/lark-cli/` | lark-cli 消息资源下载工作目录 | 是 | 否 |
| `data/lark-cli-events/<profile>/messages/<messageId>/` | 长连接消息中的图片、文件、音频和媒体 | 是 | 否 |
| `data/lark-cli-events/<profile>/pending-card-actions/` | 尚未成功送达 Control Plane 的卡片回调重放文件 | 是 | 否 |
| `data/lark-cli-config/<profile>/config.json` | 为避免多个机器人争用而复制的 lark-cli profile 配置 | 严重敏感 | 否 |
| `data/worktrees/<JOB-stage>/` | 实施任务的隔离 Git worktree 与未提交业务改动 | 严重敏感 | 否 |
| `data/worktrees/analysis-resources/` | 只读分析任务下载的附件资源 | 是 | 否 |
| `data/logs/agentos.stdout.log`、`agentos.stderr.log` | Windows 登录后启动的标准输出和错误日志 | 是 | 否 |
| `data/card-updates.paused` | 暂停更新的飞书卡片 message_id 列表 | 是 | 否 |
| `data/smoke/`、`data/card-previews/` | 本地烟测和卡片预览输出 | 可能敏感 | 否 |

1.88.0起，同一任务在原系统与当前已授权关联系统之间切换时，可继续读取本任务目录中已完整保存的数据集。候选同时受任务目录、原/目标项目、运行分级、当前环境指纹和完整证据限制；实际读取仍核验realpath、符号链接、分块数量与SHA摘要。它不是跨任务缓存，也不会把历史数据当成最新查询；配置变化或授权撤销后旧数据不会进入当前阶段。

`data/agentos.json` 是默认唯一业务状态真源。它不是数据库，但包含真实消息和任务上下文；重启会继续读取它。对话会保存 `chatType`，任务会保存 `originProfile`、`originChatType`、原 `senderId` 和不可变的 `originMessageId`；卡片 outbox 还会保存终态提醒及 `mentionDelivered`，以便断网后只补发一次 `@`。不要上传到 GitHub、飞书文档或问题单。

状态文件使用紧凑 JSON 和有界问题上下文。每个在途 Job 最多携带 8 项去重证据；已经交接的历史 Job 保留自身结果与事件，不再重复保存整条上下文。主卡只装载最近 6 项有效结果，避免长任务把卡片和每次状态事务拖慢。升级迁移只删除重复的上下文副本，不删除 Job 结果、事件或本机审计历史；迁移前仍应按下文要求停机备份。

## 项目目录外

| 位置 | 内容 | 注意事项 |
|---|---|---|
| 系统临时目录 `agentos-chat-<数据目录哈希>/` | 常驻只读聊天线程的工作目录 | 重启会重建线程；不要当长期状态或业务源码 |
| 当前用户 `~/.codex/` 或系统凭据库 | Codex 配置和登录缓存 | `auth.json` 等同密码，绝不提交或复制给陌生人 |
| macOS Keychain `com.angel.agentos.environment.<网站引用>` | 仅旧版本遗留凭据的一次迁移来源 | 正式连接器不会隐式读取；由维护者显式迁入 AES-GCM 本机加密库后使用，避免无人值守任务弹系统密码框 |
| 当前用户 `~/.lark-cli/` | lark-cli 原始 profile 与认证 | 运行时会复制到 `data/lark-cli-config/`，两处都敏感 |
| `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\AngelAgentOS` | Windows 当前用户登录后启动项 | 不是系统服务，也不是 Codex 登录 |
| 业务仓库 `.git/worktrees/` 元数据 | 关联 `data/worktrees/` 中的工作树 | 清理工作树必须回到对应业务仓执行 Git worktree 命令 |

## 保存、备份与清理

- 停止 AgentOS 后，至少备份 `data/agentos.json`、已有 `data/memory.json`、local 配置和仍需保留的 `data/worktrees/`。备份包含敏感信息，应加密并限制访问。
- 不要在运行中手工编辑 `agentos.json`；写入采用临时文件加原子重命名，外部同时改写会破坏状态。
- 不要直接删除有未提交修改的 `data/worktrees/`。先在对应业务仓执行 `git status`，确认归属和保留方式，再使用 `git worktree remove <路径>`；必要时另行备份。
- `pending-card-actions/` 未清空表示仍有卡片动作等待送达；不能把删除文件当成“处理成功”。
- 系统临时聊天目录可在 AgentOS 完全停止后清理，但长期对话仍在 `agentos.json`；清理临时目录不会删除任务历史。
- 日志可能包含群、任务和路径信息。排障只截取必要、已脱敏片段。

## 什么能上传 GitHub

只上传源码、脱敏示例、设计文档、脚本和测试。发布前确认：

```powershell
git status --short
git check-ignore .env config\projects.local.json config\agents.local.json config\codex-runtime.local.json data\agentos.json
```

这些私有路径都应显示为 ignored。完整发布检查见根目录 `SECURITY.md`。

开启问题卡片后，`agentos.json` 新增 `questions` 元数据，新对话与新 Job 带 `questionId`；旧记录不回填。备份应包括已有 `codex-conversations.json` 与 `config/conversation.local.json`，详见[实现与恢复](group-question-cards.md)。

[卡片定位](card-message-location.md)复用原有状态文件。提问和对话可记录 `feishuThreadId`、`feishuRootId`。发件箱可记录 `locationReceipt` 和下次允许按需核对的时间 `locationLookupAfter`。不缓存查询返回的消息正文。群、话题和消息标识随原记录保护，不写入公开仓库。

## 可选环境查询边界

详见[受控环境查询](environment-access.md)和[只读排查自动授权](read-only-auto-authorization.md)。环境配置仅存在 ignored 的 `config/environments.local.json`，凭据保存在当前运行用户的 AES-GCM 本机加密库；旧 Keychain 只作显式一次迁移来源。UAT/PRD 受控只读查询由策略自动授权，修改操作仍需管理员审批。查询原始结果归属原问题卡片，不注入个人共享记忆；显式启用团队知识后，仅对完成且有证据的分析提炼不含具体案例数据的通用说明，独立保存。真实环境验收须在本机配置后完成。

通用网站等待登录时，只有该网站环境在当前机器人 profile 下配置的负责人可以直接回复对应任务卡提交账号密码。控制面用卡片或同一话题绑定具体网站，在普通对话入库之前消费凭据消息，不把正文写入 `data/agentos.json`；AES-GCM 本机加密库保存后仅使用凭据引用。正式连接器加密库缺项时明确返回维护缺口，不触发交互式 macOS Keychain 读取。AgentOS 无法删除飞书服务端群消息，群成员可见范围和留存按企业飞书策略执行。固定登录脚本只在已批准网站 origin、应用路径或同源认证路径填写表单，验证码和 MFA 不保存也不绕过。详见[日常 Chrome 登录态复用](shared-chrome.md)。

## 环境源码快照

可选 `analysisSourceMode=isolated`：以配置的项目根目录为来源，根据问题选择 `analysisEnvironments`，在 `analysisSnapshotRoot` 下按项目、环境、仓库来源及实际提交复用不可变快照。保留个人功能分支与未提交修改；环境未指定且无默认值时先询问，禁止回退 PRD。上文原目录快进同步规则仅适用于未启用此选项的兼容模式。同一卡内的源码与工具步骤复用同一分支/提交证据，仍不能证明实际部署版本。配置、清理与验收见 [源码同步说明](source-sync.spec.md)。

## 按问题发现业务网站

支持从问题与环境源码查找入口，打开本机浏览器并复用会话；等待登录时保留任务、明确显示网站，可由负责人本机登录或回复任务卡提交 Keychain 凭据，登录后自动恢复。配置、权限、存储与兼容边界见[通用网页排查](query-driven-websites.md)。

## 联系人信息图

`data/contact-index/directory.sqlite`保存受范围/权限指纹限制的最小目录候选，不含手机号或邮箱；与团队知识SQLite分开。`data/contact-images/`保存个人资料PNG和校验回执，`data/lark-cli/images/`为CLI上传副本；对话outcome登记原提问范围与投递状态。文件含人员资料，使用本机受限权限，不进入Git或团队知识；停稳后备份；启用历史保留策略后清理过期本地图片与索引。配置和验收见[联系人信息图](contact-images.md)。

私有卡片的visibility、固定收件者、privateDeliveryKind及旧临时卡片清理队列随问题/任务和cardMessages存入原状态JSON；共享知识不自动接收私有调查。私有附件仍保存在原本地目录，私聊投递不代表本地管理员隔离。

## 本机控制请求回执

`data/agentos.json.controlReceipts`和`data/control-receipts/<请求编号>.json`共同保存关键状态提交的恢复依据；正文可能含任务证据，须私有保存、停机成套备份，不单独清空。详见[本机状态请求恢复](control-recovery.md)。

报表可选组合行键由完整分组字段（含null区别）计算，属于任务数据集，不进入共享知识。`jobs[].investigationProgress.toolCorrections`保存定向修复类别的去重摘要，随状态备份；不手工清空以规避无进展保护。部署无需新权限、依赖或数据库迁移。见[报表粒度与修复接续](report-grain-recovery.md)。

data/local-executions保存本机实际fork的父/工作进程和租约身份，随状态/回执/exports成套备份；不入Git或共享知识。进程存在、外机、旧无登记、Windows或无法证明整个进程组已退出时，不自动解除执行隔离。见[空值与本机异常退出恢复](local-executor-recovery.md)。

报表交付临时副本位于`exports/<JOB>/.delivery-*`，正常完成/异常退出投递函数时清理；进程崩溃可能保留，确认无投递后可清理，不删除主报表或核验记录。`reportDeliveries.items` 记录合并工作簿或附件包所使用的每份已核验原件；`parts` 保存实际附件的名称、字节、SHA-256 与消息回执，也兼容历史分卷回执。详见[报表导出](report-exports.md)。

## 可选历史保留策略

多系统实例可设置实例文件的 `archiveHistory: true` 与 `retentionDays: 15`，独立控制面对应 `AGENTOS_ARCHIVE_HISTORY=1` 与 `AGENTOS_RETENTION_DAYS=15`。启动及每日检查已结束且无活动执行或投递依赖的历史。归档保留原话题、原卡及结果翻页、后台条目和积分统计所需的消息身份与时间。归档回收本地详细执行记录和可归属到对应旧任务的文件，保留飞书已投递消息和文件回执。旧话题中的追问产生新的调查会话，原问题用于识别对象；实时状态需要重新核验。未结束、待补、待扫码、未确认投递、仍需维护接续的任务及可改版 PRD 继续保留明细。个人 Codex 会话文件不纳入此次回收。

未配置归档模式时，多系统启动器默认保留30天并沿用现有清理行为；通用服务需设置 `AGENTOS_RETENTION_DAYS` 显式启用。启动及每日清理已结束且无在途交付依赖的过期问题、任务、索引、缓存和允许目录内的文件。活动/等待问题、配置凭据、源码和开发worktree不因达到30天被删除。并非整盘清理，飞书服务器与系统级Codex记录不受影响。完整目录、配置、失败与验收边界见[多系统说明：本地历史保留与自动释放](system-assistants.md#本地历史保留与自动释放)。

源码缓存独立于30天问答历史保留：每个环境保留最近选用版本，活动及等待任务的依赖另行保留；结束任务不再永久占用完整源码副本，仍保留报告与提交证据。详见 [快照缓存与清理](source-sync.spec.md#不可变快照缓存与清理)。


首次构建隔离源码缓存时，先从origin/HEAD与清单一致的同仓同分支缓存或已配置来源仓独立复制Git对象与浅仓边界，再从真实origin拉取指定环境提交，减少重复下载；最终缓存不依赖来源仓objects。发布前清除临时仓中的其它refs/reflogs和不可达对象，不导入个人未推送分支或工作区改动。构建/复用拒绝外部对象依赖文件；来源仓不执行任何清理。该优化不改变环境分支选择、远端版本核验或清理保护，见[源码同步说明](source-sync.spec.md)。

1.49.0新增固定提交历史状态、analysisContinuation与轻量`.snapshot-audit`；迁移备份时同状态、source-manifest及datasets成套保留。长字段证据、calendar-v2版本配方与查询完整性标记保存在任务datasets内。详见[通用能力与迁移验证](multi-system-capability-audit.md)。

1.49.2中断结果的executionFailure保存固定诊断分类、环节及安全错误码/HTTP状态/退出信息，随任务状态备份；不保存新的原始错误正文或凭据副本。旧卡缺少原始错误时不能反推根因。见[中断卡片诊断](multi-system-capability-audit.md#中断卡片的诊断信息)。

1.49.3：完整数据集的树/筛选派生规则由 `dataset_transform/tree-filter-v1` 保存，复用原始来源引用、取数时点和作用域；恢复及定稿从来源重算，集中刷新重建依赖。迁移须保留整个任务 datasets 目录及配方依赖，不只复制输出CSV。卡片拒绝回调仅入私有审计和回调返回，不在群话题广播；审计新增操作人和白名单动作，旧事件的缺失字段不回填猜测值。

1.49.4：`lark-cli-events/<profile>/edited-mentions-status.json` 内含按群、profile和可信机器人身份绑定的v2检查点，仅保存消息ID、摘要和观察时间，不保存正文。完整私有迁移须保留这些检查点及主状态中的消息去重索引；缺少检查点的新实例只建基线，不盲目重放旧编辑。首次启用、平台权限待审核、正常扫描和读取失败须分别核验。

1.54.0显式业务口径另存knowledge/definitions.sqlite，不受个人历史或源码知识TTL清理。按knowledge.local.json范围读取，保存来源、版本及幂等回执。停稳备份与完整私有迁移须包含整个knowledge目录，代码归档不得携带其中私有内容。

`data/source-methods/`是可重建的同版本源码定位索引，仅保存路径/摘要/大小/行号及哈希主题特征，不含历史答案、业务行、金额、查询参数或凭据。版本、环境、助手、群和已确认口径隔离，当前源码再次校验后才读取。`window_counts`配方保存在原任务数据集，恢复/刷新需要全部原始来源；迁移继续保留完整data，不仅复制最终CSV。索引失效回到普通调查，数据集损坏仍是实际核验缺口。

双环境调查任务还保留`analysisSourceSnapshots`、`sourceEnvironmentEvidence`、`sourceEnvironmentThreads`/`analysisContinuations`；单值快照仍为活动环境投影。迁移保留完整任务和所引用快照；缓存回收已有递归引用检查会保护活任务的两套工作区，禁止只备份当前单值快照。旧版不能接管未完成的双环境任务。


模型容量暂时不可用的只读任务现使用持久等待与原步骤自动恢复，状态/范围/取消/检查点及迁移边界见 [模型容量恢复](model-capacity-recovery.md)。不是整任务重放，不新增整任务截止；实施与业务写入不套用。


完整保存数据可通过 `relate_dataset` 声明一对多及配置成员展开，保留真实粒度与空值、原取数时间，恢复/刷新从依赖重算；不能拿同批来源冒充独立金额证据。迁移须保留 `dataset_relation/version=1` 全部依赖与行分块，旧程序不能接管该配方。参数、文件核验、部署和回退边界见[数据集关联](dataset-relations.md)。


汇总别名须追溯到原始字段；独立核验逐对象比对并保留关联行数来源。weighted_sum在完整保存数据上精确计算金额乘权重，配方随完整data迁移；旧版不能接续此新聚合配方。参数、核验与恢复边界见[报表核验与加权](report-provenance.md)。

可选称呼规则位于 ignored 的 `config/reply-addressing.local.json`；按实例私有配置备份/迁移，不提交团队真实姓名例外到公开仓库。群成员姓名缓存仅在进程内、按profile与群隔离，重启重新读取，不需要复制缓存；已生成卡片仍由原投递状态保存。详见[提问者称呼](reply-addressing.md)。


## 群接待与故障接续（1.77.0）

ownerPresence、receptionInbox、recoveryEvents 与任务共享控制面状态事务；仅公开状态跨助手共享，消息/卡片仍绑定原 profile/群/话题。私有 reception.local.json 需随本机私有配置备份；代码包只有脱敏示例。详见[group-reception.md](group-reception.md)。


## 显式报表维度（1.78.0）

dimension_extension v1保留原主维度引用、显式新增键和来源时间；保存恢复、refresh及文件审阅遍历同一依赖图。新模块及原始依赖必须随迁移保留，不可在旧版本上处理新配方。 详见[维度补全](dimension-extension.md)。


### 本机使用统计
1.79.0 在既有本机控制台会话下增加 GET /api/v1/admin/usage 与使用统计菜单；从留存用户消息生成去重榜单/个人记录/助手及日期分布，不统计Job重复条目，不写运行态、不增加持久化表或改变历史保留策略。成员名短时内存缓存，按机器人和群隔离，仅作展示；详细口径和边界见 docs/admin-console.md。


### 1.80.0 积分与Excel导出
使用统计按有效业务用户消息派生1分，不增加积分账本、不改变历史清理或权限；积分依筛选及留存范围计算。新增受本机会话保护的usage/export.xlsx，以单份状态快照导出全量匹配记录及口径，ExcelJS固定依赖随锁文件迁移。health.adminUsageExports标记在途导出，发布前须自然归零；详见admin-console.md。

browser_inspect 布局投影通过原任务工具结果与调查证据保存，不新增独立业务数据存储；无凭据、隐藏值或控制台原文，历史保留和迁移沿现有任务证据策略。

部署脚本图与缓存只在当前浏览器任务页面实例存活；实际工具结果按原任务证据保留，URL/摘要/取证时间与固定源码区别记录。重启不承诺重建旧资源内容，必须对比摘要。私有配置迁移仍保留经审核staticResources及独立Keychain引用。

受控扫码站点新增的staticResourceRoots、loginReads和interactive登录导航随私有环境配置迁移；website-sessions仅在原项目/环境/来源内复用，不从个人浏览器拷贝Cookie。会话失效按站点要求再次认证，不能将已有永久源码/历史API令牌当网页登录会话。认证临时路径标识不进入新的页面诊断。

恢复原页面使旧DOM引用及当前脚本内存缓存失效；新加载资源重新记录摘要/取证时间，旧任务证据仍保留，不混拼部署版本。无需新增持久数据区。


CNB build-history metadata uses the existing task-scoped tool-result storage, retaining fetchedAt, pagination completeness and hashes across phases. Its dedicated bearer token belongs only in the local encrypted vault; it is separate from source Git credentials and browser session storage. It adds no new history retention or automatic deletion policy.

同一任务跨环境来源的工具证据仍存原 job exports/tool-results，不复制到另一环境；历史 context 只保存 opaque resultRef、来源指纹和目录元数据。读取只允许任务已交付引用及当前仍有效的同系统/同运行分级配置，并逐次校验哈希、非符号链接路径和来源。该复用不新增网络授权、不在任务间共享；旧结果不能冒充新读取。


Memory headroom and durable overload waiting: see [memory-admission.md](memory-admission.md). Independent launcher mainHeapMiB defaults to 6144; existing Runner/intake concurrency is unchanged. New work waits under memory pressure; active work is not terminated.

任务exports中source-evidence-<sha256>.json只是已存datasets/tool-results的验证索引；原始内容仍保留一份。完整迁移保留索引及对应原数据，不单独删除有任务引用的来源文件。普通数据集交接按流验证摘要，分块清单逐片验证，避免汇总阶段整体反序列化行数组。
