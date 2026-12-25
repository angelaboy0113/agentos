# AgentOS 架构与仓库设计

网页登录故障有两条返回路径。工具调用期间已确认的登录后初始化错误，作为部分证据返回原调查。若异步响应晚到，控制端轮询器重新检查原任务、授权、话题和读取规则，在同一事务内保存现场并交还原调查。两条路径都禁止将错误当作登录授权或业务记录。识别依据和回归方法见[网页登录诊断](login-navigation.md#区分排查消息与登录凭据)，状态转移见[等待任务接续](login-resume.md)。

网页调查把登录入口和任务地址分开。受信任的应用根决定凭据引用、权限请求和隔离浏览器会话，具体页面、查询参数与前端路由随任务授权保存。登记、旧入口解析、页面跳转和登录后返回分别检查范围。未绑定的独立入口不会扫描同域密码。旧授权不会因新根上线而自动扩大。详见[多页登录](login-navigation.md#同一应用的多页登录)。

[工作簿追问](verified-workbook-followup.md)由执行器在各自任务内回读数据页、串联原始行和已核验明细。控制面只合并同一公开消息、同一原附件与相同关系范围的已审结果，统一回读并保存投递回执。助手之间不共享会话、工具授权和待审文件。

[本地报表计算](bounded-report-execution.md)根据数据量、依赖与展开方式选择内存或磁盘路径。两个重计算名额与远端只读取数名额独立。列值分块、待审文件和交付回执分别校验。

[群应用提问](bot-inquiries.md)由接收助手按真实消息回读。通知和群历史只提供消息线索，应用不继承操作者身份。判断、入队、工具授权、结果投递分别核对只读范围。

生产库由所有执行器共享[取数名额](production-database-connections.md)。工具按需连接，等模型或用户回复期间释放连接。

[回复消息定位](card-message-location.md)由控制面在投递时渲染。消息来源是已绑定的提问、对话或任务，群和话题校验与正文分页分离。首次发送回执保存在原发件箱，再按原卡 ID 更新。

目录提示和访问检查分别执行。网页登记、计划复核、受控浏览器请求与登录路径共用主机排除规则。仍能核验来源的持续只读登录等待可回到原问题分析。见[排除网页来源和接续验证](website-exclusions.md)。

[群答疑与反馈](group-relay.md)在既有控制面内轮询。独立应用通过用户只读授权取消息，按群匿名归类，同群同题共享查证。专用工具只提供隔离分支源码和条件受限的 TSF 日志摘要。程序校验标题、结论及最多三步的文案，固定生成只读消息卡。单群预览可以另行授权限时试用，到期恢复私聊。正式模式按显式清单分别建立群绑定和投递队列，共用原项目证据范围、管理员和内存准入，独立推进游标。机器人只在核对群、原问题、提问人并完成证据复核后回复原消息。提问人的反馈按已核验回执归属，负反馈阻止答案复用。正式模式没有私聊出口。该路径和普通项目路由、顺序 Runner、任务卡及事件消费者分离。

用户指定HTML/PPT/Word等格式、实际核验、原话题交付与文件追问见[通用文件输出](document-artifacts.md)。

部署平台证据使用按应用、部署组和命名空间隔离的原生只读工具；部署变更时间与实际容器版本分别核对，见[TSF部署读取](tsf-deployment-reads.md)。投影后的证据随当前任务保存，登录凭据仅在本机加密库。

任务状态采用惰性事务与逐记录编码，保持现有 JSON 迁移格式；详见[状态存储与内存](state-memory.md)。

维护备份独立于业务历史保留，按登记目录、完整回退点及恢复锚点执行空闲整理；见[自动维护备份](maintenance-backups.md)。

维护者可另设[本机文件保留期](local-retention.md)。控制面独立核对卡片最近活动、附件回执及后续版本的验收记录，保留有活动、引用或固定保留要求的目录。

网页调查保留结构化的实际页面证据，区分不同应用、未定位目标和导航受阻；详见[网页调查诊断](website-findings.md)。

已交付文件补列采用完整输入键集合和任务内补充数据左关联，保留原列/行序与两个取数时点；见[报表补列](report-append.md)。

已交付文件作为同可见问题链输入接续，派生版本与原文件绑定、独立保留；见[文件接续](delivered-file-followup.md)。

1.52.1源码准备的逐仓进度、安全诊断、远端读取重试与分支竞态固定提交处理见[源码同步](source-sync.spec.md)。所有配置仓的完整性与环境隔离保持。

1.52.0长任务与查询规则见[完整查询与大结果接续](long-query-continuity.md)：原范围自动复核续期、无整批查询截止、历史数据不按24小时失效、大结果保存续读；不改变只读权限及完整文件核验。

报表数据层共用SQL/Mongo的声明式期间统计与数据集恢复，规划器携带当前草稿和未修正核验缺口；完整对象期间展开、累计去重及分页展示见[报表效率与接续](report-efficiency.md)。不改变消息路由、执行授权或任务完成门控。

## 目标

AgentOS 把飞书群里的五种团队身份连接到一台可信开发机上的 Codex。它负责消息接入、角色路由、任务状态、人工门、隔离工作区和结果卡片，不替代 Git、业务 CI、部署平台或真人最终责任。

## 三条主链路

```mermaid
flowchart LR
  U[群成员] --> F[飞书机器人]
  F --> E[lark-cli 长连接]
  E --> C[Control Plane]
  C --> S[(data/agentos.json)]
  C --> A[只读 Codex app-server]
  C --> Q[Job 队列]
  R[Bounded Runner Pool] --> Q
  R --> W[data/worktrees]
  W --> X[Codex exec]
  X --> B[业务仓库变更与验证]
  C --> F
```

1. 普通对话：飞书消息 → 对应 profile → Control Plane → 常驻只读 Codex app-server → 回复或结构化动作建议。
2. 研发任务：Control Plane 创建 Job → Runner 领取租约 → 隔离 Git worktree → 独立 `codex exec` → 验证 → 卡片结果 → 真人放行下一阶段。
3. 卡片动作：`card.action.trigger` → 身份、群、消息、版本、状态和权限校验 → 原卡更新；按钮本身不调用 AI。

## 角色与交接

| 角色 | 主要责任 | 默认下一站 |
|---|---|---|
| 项目负责人 `owner_intake` | 理解目标、范围、风险、验收；必要时追问 | PM 或只读分析 |
| PM `pm` | PRD、Spec、边界、异常、权限、可测试验收 | 开发 |
| 开发 `developer` | 实现、构建、自测和真实工件交接 | 测试 |
| 测试 `qa` | 独立验证正常、异常、边界和回归 | 审计或退回 |
| 审计 `owner_audit` | 审查需求、差异、证据、安全和残余风险 | 项目负责人汇报 |
| 项目负责人 `owner_report` | 汇总最终结论；复用负责人机器人 | 真人验收 |

角色提示词在 `config/roles/*.md`；程序强制状态、权限和工件规则在 `src/`。提示词不是操作系统沙箱，也不能代替真人审批。

## 仓库结构

```text
agentos/
├─ config/                 脱敏示例、角色规则、协议 schema
├─ docs/                   架构、部署、数据地图和功能规范
├─ scripts/                初始化、诊断、启动、自启和烟测
├─ src/
│  ├─ control-plane/       飞书接入、对话、任务、卡片、管理页面和 HTTP
│  │  └─ admin/            本机管理控制台静态页面
│  ├─ runner/              租约、工作树、Codex 执行和验证
│  └─ shared/              状态、协议、Codex app-server/runtime
├─ test/                   Node 内置测试运行器的完整回归
├─ test-support/           测试夹具
├─ data/                   本机运行态，Git 忽略
├─ README.md               产品入口
└─ SECURITY.md             发布和运行安全边界
```

## 状态和一致性

- `JsonStore` 把状态写入临时文件后原子重命名为 `data/agentos.json`，并在单进程内串行事务。
- 同一个控制面在 `/admin` 提供本机管理页面，并在 `/api/v1/admin/*` 提供脱敏记录与模型设置接口。页面先建立本机同源会话；写配置还要通过 Origin 和专用请求头检查。非回环监听时管理页面关闭。
- 飞书消息用 source message ID 去重；卡片动作还有事件、消息、角色、群、状态和 action version 校验。
- 单一控制面管理有界 Runner 池，默认 3 个执行槽；每个槽用独立 runnerId 和租约领取不同 Job，同一 Job 仍只能被一个槽执行。取消必须等待实际任务进程树退出。
- 卡片投递失败只重试投递，不重新运行 Codex；未送达动作先保存在 `pending-card-actions/`。
- 单机 JSON 是当前产品边界。不要让两套 Control Plane 同时写同一个数据文件；多机高可用需要另行设计存储和分布式锁。
- 新分析链是一个持久 Job：开发 Codex thread 提出受控环境请求，Runner 在当前租约内执行数据库或网页只读工具，把证据写回同一 Job，再恢复原 thread 继续判断。内部步骤不重新排队、不生成后继开发 Job，也没有额外负责人汇总模型轮次。相同且已拒绝的查询连续出现时才以证据化受阻结束，不设置整项任务的固定总时长或工具次数上限。
- Runner 池默认 3 个槽，多个问题卡可真实并行；同一卡始终单线推进。共享 Chrome 复用同一用户登录态，但每个问题绑定自己的标签页，底层 Apple Events 原子操作串行化，避免不同任务互相导航。等待登录会释放 Runner 槽，登录恢复后由任一空闲槽继续原 Job 和原 Codex thread。

## 工作区边界

- 实施任务：每个 Mission 首次进入开发时在 `data/worktrees/` 创建 `codex/agentos-<job>-<stage>` 分支工作树；后续 QA/审计复用真实工作区和未提交改动。
- 只读分析：Runner 按 analysisRepositories 对各独立仓先做 origin 快进同步，失败即阻塞；再读取 repoPath，使用只读审批策略且不执行业务验证命令。版本证据留在 result.sourceSync，详见 source-sync.spec.md。
- AgentOS 不自动 merge、push 或 deploy。业务代码是否提交由团队现有 Git 规则和真人决定。

## 部署边界

当前成品基线是 Windows 单机 + 当前用户登录后自启 + lark-cli 长连接，无需公网域名。源码保留 HTTPS Control Plane 与拆分 Runner 入口，但公网化、跨机凭据、反向代理、TLS、高可用数据库和严格多租户隔离不属于开箱即用范围。

完整落盘位置见 `docs/storage-and-data.md`；从零部署见 `docs/getting-started.md`。


## 可追溯记忆与台账入口

默认启用近期预算、持久摘录摘要和范围内历史检索；`config/memory.local.json` 可配置，`data/memory.json` 私有保存。分析任务可用项目 `knowledgePaths` 提供台账入口，仍先同步再只读核实，不写台账或扩大权限。详细方案、字段、执行路径、失败恢复与平台限制见 [记忆管理](memory-management.md)。


## 群共享会话与问题主卡片（可选）

在 `config/conversation.local.json` 开启 `groupSessions` 与 `questionCards`，使用 Codex 原生持久会话，并让每个新问题维护一张主卡片。不开启时保留现有隔离记忆和卡片行为；不会改变普通成员权限或改建话题群。配置、使用、状态结构、备份及限制见[群共享会话与一问一卡](group-question-cards.md)。

## 可选环境查询边界

详见[受控环境查询](environment-access.md)和[只读排查自动授权](read-only-auto-authorization.md)。环境配置仅存在 ignored 的 `config/environments.local.json`，凭据保存在当前 Mac 用户 Keychain。经过环境目录、模板、参数和工具边界校验的 UAT/PRD 只读查询自动执行；修改代码、数据、配置、部署或业务状态仍需管理员审批。普通 analysis 沙箱保持只读，查询结果归属原问题卡片且不注入共享长期记忆；真实环境验收须在本机配置后完成。

## 环境工具排查升级

所有成员均可按现有受控策略发起只读排查；新增入口与业务写入仍核验负责人权限。新增 Codex 按范围选择 Nacos API、独立浏览器列表/搜索/详情及 MySQL 结构化查询工具，本机向导可弹出 Nacos 登录窗口，自动发现命名空间并验证连接。固定模板继续兼容。首次凭据仍本机录入，Nacos 业务账号不复用为数据库登录。见 [环境工具说明](environment-access.md)。

浏览器依赖与完整测试：`npm ci` 后运行 `npx playwright install chromium`，再运行 `npm run check`。Linux 使用 `npx playwright install --with-deps chromium` 安装系统依赖。仅启用 Nacos 已适配的只读网页能力；未知网站需另行适配。

## 查询结果交付

用户请求制作时序图、复杂业务流程图、跨系统图、泳道图或状态流程图时，默认交付飞书图解文档。分析器按证据用 Mermaid 时序图或流程图整理交互、角色、分支及现状与拟议范围。明确指定图片文件、源码或其他文档格式时沿用指定格式，单图和对已有图的解读继续走原流程。使用飞书 CLI 的控制面可从 `AGENTOS_SEQUENCE_DOCUMENT_ORIGIN` 读取团队文档域名，也可沿用会议配置的 `documentOrigin`。控制面创建私有文档，写入原生可编辑画板，回读核验图的顺序与内容、确认外链关闭并验证提问者权限。原卡显示文档入口和关键结论，生成图的 Mermaid 源码保存在任务结果供核验。写入或权限未核验时原卡显示图解交付待处理并保留文字分析。

环境查询完成后的主卡片直接展示实际结果。数据库端点首屏使用主机/IP、端口、库名，重复读取的同一端点去重；超过两项的结果在详情保留。没有记录明确说明未返回，部分结果保留未完成标记。密码、token和账号字段不进入展示。卡片首屏不再以“已查询若干条”替代答案；授权参数移至结果详情，等待批准时仍完整显示本次范围。群共享记忆继续使用不含端点的过程摘要，实际结果保留在本次任务与卡片中。既有历史结果不重写、不自动重发，新任务使用新展示；流程架构未变。

## 群内引导接入与完成卡片保留

环境接入采用持久申请→管理员确认→Mac本机登录与范围选择→恢复原提问人查询的流程，详见 environment-access.md。接入与生产查询审批分离，只有实际窗口/保存状态才触发进度。进行中的问题复用卡片；完成后的追问新建关联问题卡，保留旧答案。没有新增消息消费者或后台定时任务；轮询由现有控制面调度负责。

## 环境源码快照

源码快照优先核对配置里的同一远端和分支。Git 远端只读请求遇到无法确定原因的证书链校验失败时，沿用已有的单次请求重试策略，每次都执行正常的 TLS 校验。明确的证书过期、域名不匹配或自签名，以及重试耗尽的情况，保留失败原因并停止本次同步。旧快照不能代替本次远端核对。

可选 `analysisSourceMode=isolated`：以配置的项目根目录为来源，根据问题选择 `analysisEnvironments`，在 `analysisSnapshotRoot` 下创建独立同步快照。保留个人功能分支与未提交修改；环境未指定且无默认值时先询问，禁止回退 PRD。上文原目录快进同步规则仅适用于未启用此选项的兼容模式。同一卡内的源码与工具步骤复用同一分支/提交证据，仍不能证明实际部署版本。配置、清理与验收见 [源码同步说明](source-sync.spec.md)。

## 按问题发现业务网站

支持从问题与环境源码查找入口；Mac 默认接管日常 Chrome 的已登录页面，其他平台或显式配置可使用独立浏览器。等待网站登录时保留任务、卡片写明具体入口，网站负责人可直接回复该任务卡提交自然格式的账号密码；凭据写入 Mac Keychain，由固定程序完成登录，模型与任务状态不接触凭据，登录后自动恢复。`BROWSER_BRIDGE` 表示后台进程缺少 macOS Chrome 自动化权限或原生桥接暂时无法取得 Chrome 对象，与网站登录状态分开处理，任务保持等待并在桥接恢复后自动继续。连续调查若在更早轮次已经形成通过交接校验的源码或数据库结论，末端补充环境读取失败时保留这些结论与原始错误环节，未完成需求保持受阻；不能用无效部分结果掩盖原故障。配置、权限、存储与兼容边界见[通用网页排查](query-driven-websites.md)和[日常 Chrome 复用](shared-chrome.md)。

## 可选团队知识层

知识层独立于个人记忆与任务状态。已完成且验证通过的通用analysis异步提炼进入SQLite，按明确项目/群/profile/成员范围检索，原对话Codex做语义判定，程序核对版本、依赖、有效期再复用规范答案。纠错/冲突暂停复用；权限、实时数据与执行动作沿用原链路。配置、存储、部署版本边界与个人验收要求见[团队知识](team-knowledge.md)。搭建与验收步骤同时纳入完整部署提示词；文档说明不代替目标团队真实业务验收。

## 可选联系人信息图

主对话类型化lookup_contact动作调用本机ContactDirectory，按项目/群/profile/可选提问者配置过滤，在机器人通讯录范围内完整分页并匹配；重名先确认，唯一人员进入隔离无头Chromium生成PNG。出站保留原消息和profile，发送前复核范围、可见字段与摘要，发送失败只幂等重试。不会调用桌面自动化或个人账号，详见[配置与验收](contact-images.md)。

私有卡片：显式正文开关→冻结问题收件者→普通群临时卡片替换/清理，话题群明确不兼容则同机器人私聊→附件私聊。公开投递无降级入口；详见[私有卡片](private-cards.md)。

查人专用普通群由`contact-channels.local.json`显式启用：仅查人/补充，不暴露业务任务入口。图片嵌入私有图卡，分别投递给提问者与实时群主，受众变更拒发旧副本；普通业务群行为不变。见[联系人配置](contact-images.md)。

Runner关键交接使用durable-control-v1：同号请求合并，状态变更与回执索引同事务提交，超时后核对原回执并接续；保留租约、取消与未知旧协议拒绝盲重试。状态签名缓存、空闲轮询和心跳合并降低整文件读写压力。配置、存储、失败边界及验收见[本机控制请求恢复](control-recovery.md)。

报表关联区分唯一维度查找与一对多分组：日期保留数据库字符串，显式左关联保留缺失明细，组合行键与独立范围核验防止多月份丢行；实际参数错误有持久去重的定向修复接续，不放宽权限。见[报表粒度与修复接续](report-grain-recovery.md)。

后台高频读取先通过内部选择器提取记录再复制，冷读按实例合并；本机启动器的实际工作进程登记及退出恢复不绕过租约或自动重跑。见[空值与本机异常退出恢复](local-executor-recovery.md)。

固定提交历史由Runner类型化操作后恢复同一只读会话；期间变换、实际文件审阅、发布记录取证及缓存维护边界见[多系统通用能力](multi-system-capability-audit.md)。


## 公开话题追问的环境与操作权限（1.52.2）

同一群、机器人profile、项目及明确回复/话题关联中的公开问题，可由另一成员引用其历史背景。attachQuestion仍创建属于当前成员的新问题和新卡；只有原发起人或可信管理员才能复用原活动任务。私有结果、通讯录专用通道、其它群/项目/profile不因同一个root_id开放。

questionSourceContext沿经边界核验的问题父链取得已登记的源码环境ID；buildInput提供环境与历史源码定位信息，create_task在本轮没有另选环境时用它补齐sourceEnvironment。当前用户明确选择其它已登记环境时新建对应环境调查，不更改旧任务的固定提交。新无关话题仍需独立选择，不能取群里最新任务的环境。环境上下文不含原租约、凭据或查询授权，planQuery和原任务控制权限照常核验。

continuous_analysis的固定快照在sourceRoot匹配时可作为历史定位线索保留答案；requiresRecheckForCurrentSource仍为true，不能把它作为当前源码/部署事实。源码字段和结构说明可直接以文字或Markdown表格交付；用户未要求文件或完整线上普查时不自动增加CSV、validator等完成门。明确要求文件及业务统计报表的完整性和文件核验保持。规则在config/conversation.md、conversation.schema.json和roles/analysis.md同步，提示词仍不是环境权限。

部署无需新增通用配置或依赖，更新主控/Runner后按空闲维护流程重启。已有错误关联历史不会自动重写，需要维护者针对原问题核对修复；不批量重放群消息。迁移代码包包含上述文件，实际生产元数据、群交付、平台/跨机验收另由部署实例保存。

TCT调度作为独立environment kind，使用已审核HTTPS入口、租户/地域及精确分组范围。环境授权每次HTTP读取复核；模型只见固定只读工具和脱敏元数据，任务ID保持精确字符串。会话按连接凭据在进程内共享，过期只重试固定读取，不能盲目重放登录或执行调度。详见[tct-readonly.md](tct-readonly.md)。

源码调查的同名入口核验：旧版/迁移版和当前页面需通过实际菜单或已授权运行入口区分；调度频率需关联处理类、调用链和目标写入表，不能凭相似任务名称套用。该行为由analysis角色约束引导，仍须用真实证据验收，不是程序自动证明每条业务映射。

1.54.0新增显式业务口径版本库，按配置团队共享，独立于个人记忆和有TTL的源码知识。定义带用户确认来源，传入对话、源码和环境调查；源码按依赖路径分层并行，环境batch_read减少独立小步骤的模型往返，保留逐项门控和错误证据。配置与边界见team-knowledge.md、report-efficiency.md。

接单文本上下文使用可配置的保守字节估算预算（默认64000，非模型token窗口）。同可见问题链中已完成且来源工作区兼容的最终交付另以questionResult保留，支持直接解释及格式改写；不随普通历史裁剪丢失，也不授权新数据查询。详细配置与验收见docs/memory-management.md。

1.56.0在现有固定源码快照之后增加可选定位索引，索引只帮助读取同版本代码，不承载授权或实时业务事实。数据层新增window_counts声明式窗口统计，与原始数据集共同保存、验证及刷新；比例字段编译为固定分子/分母表达式后走原独立核验。实现与迁移边界见[查询与报表效率](report-efficiency.md#1560-同版本源码定位与显式窗口统计)。

连续只读任务的明确双环境请求通过`sourceEnvironmentQuery`在同一租约内接续独立源码工作区；控制面按原始问题收窄范围，状态保留每环境固定快照、证据及线程，当前环境投影不覆盖其它环境。源码接续不是运行环境访问授权，数据库/网页仍分项目和tier校验。详见report-efficiency.md的1.57.0说明。


模型容量暂时不可用的只读任务现使用持久等待与原步骤自动恢复，状态/范围/取消/检查点及迁移边界见 [模型容量恢复](model-capacity-recovery.md)。不是整任务重放，不新增整任务截止；实施与业务写入不套用。


完整保存数据可通过 `relate_dataset` 声明一对多及配置成员展开，保留真实粒度与空值、原取数时间，恢复/刷新从依赖重算；不能拿同批来源冒充独立金额证据。迁移须保留 `dataset_relation/version=1` 全部依赖与行分块，旧程序不能接管该配方。参数、文件核验、部署和回退边界见[数据集关联](dataset-relations.md)。


汇总别名须追溯到原始字段；独立核验逐对象比对并保留关联行数来源。weighted_sum在完整保存数据上精确计算金额乘权重，配方随完整data迁移；旧版不能接续此新聚合配方。参数、核验与恢复边界见[报表核验与加权](report-provenance.md)。

## 可选提问者称呼

`ReplyAddressing` 在正式答复展示阶段，按当前机器人/群/发送者查当前群成员姓名，应用本机称呼规则；不把名字当权限或模型身份。新消息启用时间、不同提问者接续、姓名缓存与失败回退见[提问者称呼](reply-addressing.md)。


## 群接待与故障接续（1.77.0）

接待入口在原生事件层和控制面两侧校验身份及话题，闲聊直接投递，业务才激活卡片；故障事件与任务事务一同持久化，接待轮询使用轻量投影，已有登录/文件/容量恢复处理器保持职责。详见[group-reception.md](group-reception.md)。


## 显式报表维度（1.78.0）

extend_dimension仅派生明确的展示维度，运行时与原始来源重放核验；SQL/Mongo共享目录，不制造业务发生记录。compose_report未知顶层参数立即返回输入错误。 详见[维度补全](dimension-extension.md)。


### 本机使用统计
1.79.0 在既有本机控制台会话下增加 GET /api/v1/admin/usage 与使用统计菜单；从留存用户消息生成去重榜单/个人记录/助手及日期分布，不统计Job重复条目，不写运行态、不增加持久化表或改变历史保留策略。成员名短时内存缓存，按机器人和群隔离，仅作展示；详细口径和边界见 docs/admin-console.md。


### 1.80.0 积分与Excel导出
使用统计按有效业务用户消息派生1分，不增加积分账本、不改变历史清理或权限；积分依筛选及留存范围计算。新增受本机会话保护的usage/export.xlsx，以单份状态快照导出全量匹配记录及口径，ExcelJS固定依赖随锁文件迁移。health.adminUsageExports标记在途导出，发布前须自然归零；详见admin-console.md。

网页调查提供固定参数 browser_inspect，复用当前授权页面和控件引用投影布局/可见字段数；动态展开控件与面板按共享语义识别，不开放任意JS、控制台缓存或隐藏值，见 website-expansion.md。

部署JS取证browser_assets按原页面脚本标签与相对ESM依赖生成任务引用，独立公共GET、脱敏分页和摘要缓存；固定仓库缺功能时定位实际服务，再核对对应授权库。隔离浏览器审核精确staticResources或版本化staticResourceRoots，不将CDN作为跨系统API授权；扫码认证GET另用父页面登录态绑定的loginReads，仍核对原任务租约。已提交导航的资源超时保留原标签与诊断。见website-static-resources.md与login-navigation.md。

网页恢复保留原批准目标与身份，隔离进行中读取/静态阻断/认证状态；部署脚本目录追加本任务实际加载的异步JS，返回HTML不能当源码。详见website-recovery.md。

Nacos 的审核运行配置投影见[配置投影](config-projection.md)：精确键/类型、来源摘要和缺失分类；发现服务目标不扩大原授权。

1.90.2的依赖型只读计划、核验文件后持续执行和双助手同消息分工见[连续调查](continuous-inquiries.md)。飞书按机器人拆分提及的事件会按可信 messageId/群及 `humanIdentities` 中应用隔离用户身份合流；机器人目录按每项配置的稳定 `profile` 匹配，不依赖目录对象键与 profile 同名。调度提示不共享权限，各任务只验收自己的系统贡献，单助手原问题最终审阅保持。

完整清单的多值文本属性在同任务数据集内归并，保留原主对象和真实关系来源；配方、空值与同题回归规则见[完整清单交付](list-delivery.md)。


CNB build history has a separate scoped `cnb` environment provider. The runner validates exact repository/tier configuration and uses only the official history GET, projects safe metadata and persists scoped evidence. This removes browser authentication/CDN dependencies for supported history, without granting trigger/deploy or raw-log access. See [CNB history](cnb-history.md).

环境执行器跨来源接续复用同任务的已存工具结果。ToolResultStore 的可信 prior authorizer 来自执行器而非模型参数，按 job context 引用、现配置指纹、同项目/tier 筛选；列表与分段读都保留来源并复核，避免 TSF→源码→CNB 循环搬运摘要。平台固定只读工具加入现有批量执行计划，每项授权和失败边界不变。


Memory headroom and durable overload waiting: see [memory-admission.md](memory-admission.md). Independent launcher mainHeapMiB defaults to 6144; existing Runner/intake concurrency is unchanged. New work waits under memory pressure; active work is not terminated.

环境取证写入任务本地datasets/tool-results；Runner按原身份、运行分级和当前配置权限验证路径与摘要，生成轻量只读索引交给源码模型，随后进入文档渲染、独立核验和原话题outbox。索引不复制原始行、不触发重新查询。见source-saved-evidence.md。

产物构建：调查源码保持固定只读，独立任务working目录允许程序批量生成文件，经文档导入器校验后复制为不可变交付文件；详见[通用文件输出](document-artifacts.md)。环境数据交接使用同任务原授权与摘要绑定索引，不重新查询或混用其它任务数据。


已接入数据库长期只读策略与独立查询模板见[只读范围准备](connected-read-scope.md)。部署授权与模型参数分离，逐集合授权不是必需产品步骤。


1.126.0: reviewed interactive website login can deliver a task-bound QR privately to the original robot administrator and resume the original job after validation. See [remote login verification](remote-login-qr.md). API credentials and browser login remain separate; no authentication state or data scope is shared across systems.

1.127.0: unchanged repositories in a new environment bundle reuse independent copy-on-write files after exact SHA/origin/cleanliness checks; overlapping questions can share a remote branch observation completed after both requests began. Later requests still read the remote. Preparation metrics are runtime observations, separate from the immutable source manifest. See [source efficiency](source-efficiency.md).

## 持续会话直接取证候选架构

1.132.0新增可选 `native-tools-v1`，由主调查会话直接选择原授权工具，复用环境执行器协程，避免每个环境再启动规划模型。默认仍为legacy，尚不改变正式实例；现有线程不自动迁移。实现、隔离验证和待验收边界见[持续会话调查](single-session-investigation.md)。
