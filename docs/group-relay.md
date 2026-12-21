# 群答疑、限时试用与正式回复

**AgentOS 1.175.0 · 2026-12-21**
使用 Node.js 22.13 至 22.x 和本版锁文件。macOS 联测使用 Node.js 22.23.4、飞书 CLI 1.0.95、Codex CLI 0.179.0-alpha.5.1 和 Git 2.50.1。没有新增 npm 依赖。其他版本和 Windows 需在目标机复核。

## 使用效果

同事在指定内部群里自然提问，无需 @ 新机器人。独立应用用操作者本人授权的账号只读查询。多人询问同一个入口时，系统合并调查，并在同一张飞书消息卡上提及他们。下面是一张示意卡，实际菜单以你项目的核查结果为准。

> **电脑上怎么查门店？**
>
> @提问人甲 @提问人乙　知道店名就能查。
>
> 1. 打开 **门店管理**。
> 2. 在 **门店名称** 里输入店名，点 **查询**。
> 3. 找到这家店，点 **查看详情**。

默认关闭。单群预览只发给已核实的操作者。限时试用（第 6 节）到期后恢复预览，私聊发送汇总。正式回复（第 7 节）持续在授权群中处理新问题，只回原群，卡尾提示“有用请点个赞，没解决请回复‘没解决’。”加粗的字是业务系统里的按钮或输入框名称。卡片本身没有操作按钮。简单问题可只给一句答案。

机器人以应用身份在首条有效问题下回复，不代替用户发言、不私信其他提问人、不生成业务任务和对话卡片，也不追问。原项目群的正常问答不变。实际 @ 展示及通知以飞书客户端为准。升级需要重启原实例，不会延长或重新开启群试用，也不会自动启用正式回复。

## 1. 核对前提

1. 已有一个受信任的系统助手。核对程序目录 `config/agents.local.json` 的 `profile`、`appId`、`projectId`、`systemAssistant` 和 `allowedChatIds`。在 `config/projects.local.json` 中确认原项目群映射、`humanIdentities` 和 `ownerOpenIdsByProfile`。原应用的登录用户须为该管理员。
2. 项目已按 `analysisSourceMode=isolated` 配置 `analysisEnvironments`，每个环境登记分支和运行级别。先验证原有源码快照和本机 Codex 登录。处理故障日志另需明确授权，建议先将 `logEnvironmentIds` 留空。
3. 使用同一实例的程序目录、同级 `runtime`、同一操作系统用户和钥匙串。目标群必须是操作者已加入的内部普通群，名称唯一。不能复用已登记的正常路由群、停用群、原助手应用或原助手的 CLI 配置目录。
4. 先在飞书单独创建应用并启用应用机器人。确认本次操作者可接收私聊，应用有 `im:message:send_as_bot` 及回读自己已发消息的权限。首次生成预览配置时让机器人留在群外。无需配置群消息事件订阅。已有独立应用时跳过新建。CLI 可能预置其他应用权限，部署方应检查并按组织要求收窄。程序只调用本文列出的读写路径。

## 2. 单独授权

从你的 AgentOS 程序目录运行。先把示例 profile 和群名换成自己的值。用户授权页由操作者在飞书确认。只请求 `im:chat:read`、`im:message:readonly` 和 `im:message.group_msg:get_as_user`。飞书可能附带身份及刷新授权。应用层的权限名并不限定某一个群，程序通过精确匹配和固定群 ID 收窄实际访问。不要把设备码、密钥和登录链接粘贴到共享文档。

macOS 用隔离目录，以下新建命令只执行一次。

```sh
mkdir -p ../runtime/relay-lark ../runtime/relay-setup
chmod 700 ../runtime/relay-lark ../runtime/relay-setup
(
  export LARKSUITE_CLI_CONFIG_DIR="$(cd ../runtime/relay-lark && pwd -P)"
  lark-cli config init --new --name example-relay --brand feishu --lang zh_cn
  lark-cli auth login --profile example-relay --scope 'im:chat:read im:message:readonly im:message.group_msg:get_as_user'
)
cp config/group-relay.example.json ../runtime/relay-setup/request.json
```

Windows PowerShell 请在独立窗口中操作，限制该目录的 ACL 为服务账号可读写。需要 CLI 在该机使用受支持的 keychain 存储。关闭窗口后在正常实例环境执行下一步。本路径未在 Windows 实机验证。

```powershell
New-Item -ItemType Directory -Path ../runtime/relay-lark, ../runtime/relay-setup -Force
$env:LARKSUITE_CLI_CONFIG_DIR = (Resolve-Path ../runtime/relay-lark).Path
lark-cli config init --new --name example-relay --brand feishu --lang zh_cn
lark-cli auth login --profile example-relay --scope 'im:chat:read im:message:readonly im:message.group_msg:get_as_user'
Copy-Item config/group-relay.example.json ../runtime/relay-setup/request.json
```

## 3. 生成候选配置

编辑 `../runtime/relay-setup/request.json`，模板见 [group-relay.example.json](../config/group-relay.example.json)。

| 字段 | 从哪里获取 |
| --- | --- |
| `profile` | 专用应用在独立 CLI 目录的名称 |
| `sourceProfile`、`projectId` | 原系统助手和对应项目的配置键 |
| `humanId` | 原应用中已验证的管理员映射键，不能用群昵称替代 |
| `chatName` | 目标群完整名称，重名或搜索未完成时停止 |
| `guideEnvironment` | 可选。未指明环境时供操作指引参考的源码环境 ID。省略时只提示证据不足 |
| `logEnvironmentIds` | 可选。已核验的本项目 TSF 环境 ID 数组。默认空 |
| `intervalMs`、`concurrency` | 轮询间隔 5000 至 300000 毫秒，默认 20000。并发调查 1 至 4 个，默认 2，受内存准入控制 |

两平台均使用以下命令。输出文件必须位于私有 runtime 目录且尚不存在。

```sh
node scripts/prepare-group-relay.mjs --config ./config --runtime ../runtime --request ../runtime/relay-setup/request.json --output ../runtime/relay-setup/candidate.json
```

程序先核对原应用的管理员身份，再比较两个已登录账号的 `union_id` 及租户。不同应用的 `open_id` 不同，不能直接复制。核对新应用 ID、机器人、发送权限、用户已加入的唯一精确匹配群，确认机器人未加入。验证群详情和单秒只读窗口，不导入历史。成功时显示 `prepared=true`、群人数与机器人数、`active=false`。候选文件生成 `mode=owner-preview`、`chatId`、`tenantKey`、`identity`、`since` 等本机绑定，无授权令牌。保护这些标识，不提交 Git。

## 4. 启停与迁移

- 首次启用前，在现有单实例的空闲维护窗口备份程序、本机配置和原有状态。检查没有既有的 `runtime/group-relay.local.json` 或其他身份留下的 `数据目录/group-relay/preview.sqlite`。只将新候选文件的 `since` 更新为正式启用时的带时区 ISO 时间，避免重放旧消息。不要改生成的收件人与群 ID。
- macOS 在没有既有配置时用 `chmod 600 ../runtime/relay-setup/candidate.json` 和 `mv -n ../runtime/relay-setup/candidate.json ../runtime/group-relay.local.json`。Windows 使用 `Move-Item ../runtime/relay-setup/candidate.json ../runtime/group-relay.local.json` 并复核 ACL。
- 先执行 `node scripts/run-system-instance.mjs --check`，核对 `readyToStart=true`，再由原服务管理器滚动到新程序。macOS 使用原 LaunchAgent，Windows 使用原注册的服务或任务。独立实例前台首次启动才使用 `node scripts/run-system-instance.mjs --start`。同一数据目录只允许运行一个实例，勿另起第二份服务。
- 需要暂停时将专用配置原子替换为 `{"enabled":false}`，另存好原配置。下次读源、查证、发送前会复核。一条已交给飞书的请求无法由暂停撤销。在空闲窗口重启原服务后确认 `mode=disabled`。恢复同一范围使用原配置和检查点。轮询间隔或并发调整需重启。
- 换机先停止旧服务，在新机独立恢复授权。用原身份和同一应用重新核对绑定。保留原起始时间与 SQLite 检查点并检查投递回执。若换应用、群、项目或证据范围，旧库拒绝混用，先人工核对并处理原范围待投递项，再隔离旧库、重新生成新绑定并从启用时刻开始。不要把 keychain 文件复制到不同用户冒充登录。

## 5. 问题和证据怎样处理

- 控制面从 `since`、北京时间当日零点、已提交游标回退 90 秒三者的最晚时刻开始，按页升序读取固定群。按消息 ID 去重。缺页、范围错误或分类失败时不推进该轮游标。用户信息来自飞书发送人标识，昵称和消息内容不能指定权限。
- 处理同租户真人文字和富文本中的配文。独立图片、语音、附件、卡片、系统和机器人消息不进入调查。不会 OCR。已识别的凭据、个人敏感串和越权指令被拦截，索取初始密码只给安全重置建议。规则不能保证识别每一种敏感信息，源群和接收账号仍需符合部署团队的数据要求。
- 同批同人 90 秒内紧邻的环境、终端或单号等简短补充会和原问题一起复核。分类模型使用临时作者代号、脱敏文本和近期候选，不分配工具。按用户意图合并异述，再按环境、编号、时间、终端和个人案例等条件校验。语义判断仍可能漏合并或误判。调查期间的新提问人可以加入，私聊每批最多标记 20 人。已完成的稳定操作指引在 15 分钟内核对依据分支后可以复用。实时故障不作为长期结论。
- 分类、调查和群答复复核分别用 Codex `isolatedDynamicTools` 临时线程。运行前校验只读隔离、无继承指令和无环境入口。分类与复核不分配工具，调查只允许固定环境的源码快照和受控只读查询。宿主限定文件类型、固定提交和本次证据引用。模型不能选择群、消息或收件人、执行业务写入或访问任意数据库。源码只证明参考分支的行为。
- 仅明确环境、单一故障追踪号且登记为成员可读的 TSF 服务允许核对提问前 15 分钟的标准输出。还需匹配项目、运行分级、源管理员、部署组和日志授权。模型只见匹配数量、异常类和有限范围提示。单号不等于追踪号，未命中不能排除故障。
- 调查返回标题、结论、步骤和证据编号。标题上限 22 字，结论 36 字，步骤零至三条，每条 32 字以内。程序逐项检查长度、敏感串、标记和常见技术词，不直接执行模型生成的富文本。口语是否合适、操作是否讲得清楚仍需要结合实际反馈判断。证据范围随当日调查保留，卡内不展示技术依据。
- 程序按已核对的原作者生成提及，统一设置蓝色标题、步骤编号和重点文字。群回复的独立复核覆盖标题、结论及所有步骤。预览和限时试用可私聊提示证据不足、仅核对配文、账号安全或先别转发。正式模式遇到这些情况直接跳过。
- 复核消息撤回及变更后才查证和发送。私聊用固定 `open_id` 和持久化 UUID，回读只查询机器人刚发的那一条。已确认发出后回读失败不重复发送。投递结果未知且超过 55 分钟或重试时原消息已变更，停止自动重发并计为 `uncertain`，由操作者核对原私聊。单次请求重试与幂等处理不截断整个调查。
- 卡片经机器人以 `interactive` 投递，回读指定消息时请求 `card_msg_content_type=user_card_content`，逐项核对卡片标题、摘要、正文和内嵌的提及标记。默认返回的兼容摘要不足以确认正文。旧文字保留原格式及幂等键。回退到旧程序前，先在空闲窗口核查在途工作、待发卡片和未确认回执，避免按旧格式发送。
- 专用 SQLite 存放临时问题、作者、必要的追踪线索、游标和待投递内容。次日首次轮询清除已结束的前日记录。未完成的保留到完成后清理。飞书侧的群消息和私聊不随本机清理而删除。

## 6. 经授权试用群内回复

先确认已绑定的私聊预览工作正常，不要重新执行首次绑定或修改原始 `since`。在飞书客户端打开同一目标群，进入群机器人列表，核对开发者和应用，选择添加已配置的机器人。该动作需有群邀请权限。程序不申请成员管理权限。添加后先保留私聊预览，核对应用能以机器人身份读取本群信息、读取自己的发送回执，并且群允许成员发言。试运行期间用户令牌仍然只读。

在程序目录执行下列第一条命令进行只读核对。获得明确授权后才执行第二条。示例期限为 72 小时，两个平台命令相同。

```sh
node scripts/group-reply-trial.mjs --config ./config --runtime ../runtime
node scripts/group-reply-trial.mjs --config ./config --runtime ../runtime --activate --hours 72
```

第一条不会写入或激活配置。核对 `ready`、成员及机器人数。第二条只创建一次本机私有 `runtime/group-relay-trial.local.json`，原文件存在时拒绝覆盖。脚本回读 `created`、`startsAt` 和 `endsAt`。程序已经加载本版预览时，下次轮询读取期限，无需重启。需要重新部署程序时先按第 4 节处理。

| 字段 | 作用 |
| --- | --- |
| `enabled`、`mode` | 仅 `true` 和 `group-trial` 开放群试运行 |
| `scope`、`chatId`、`appId` | 从既有预览配置取得的范围摘要、群和应用标识，任一不匹配即禁止群回复 |
| `startsAt`、`endsAt` | 由脚本生成的 UTC 时间，含起点、不含终点。重启不重算 |

**答复条件**　群内普通真人新问题和明确 @ 本助手的问题均可进入判断。发给他人或未指定本助手的跟帖仅供私聊预览。个人事项、单据编号、追踪线索、带图个案、敏感问法及无充分依据的答复不进入群发送。对通用步骤或可解释的常见报错，调查结果必须完整、有有效分支依据且通过文本检查。独立复核读取本次引用附近的脱敏片段，判断操作建议是否有依据、是否适合全群。语义判断仍可能出错，不能据此认定线上个案已解决。未通过的建议只发操作者。明显凭据或越权指令直接忽略。

**发送边界**　同题共用调查，每次最多提及 20 位不同作者。群投递只调用机器人回复接口，紧贴原问题，不另外发公告或重复发私聊。原消息、补充、作者、群、应用、试运行批次与期限均在发送前核对。历史私聊、此前已受理的问题或其他试运行的重试不得转入本次群回复。群消息回读同时核对群、机器人、父消息、正文及提及名单。发送结果不确定时只在原窗口内使用原 UUID 重试，窗口关闭后停止重发。

**提前停止和到期**　提前停止可将试运行文件移出固定路径并保存在私有目录。已交给飞书的请求无法撤销。超时、到期或禁用都不截断业务调查。到期保留试运行文件，让控制面结束重试并用机器人私聊汇总数字。此后群内停止回复，默认预览继续工作，机器人仍在群中。新的试运行需要另一次授权，核对上次汇总后单独移走旧文件并重新生成。不要修改已有时间延长或回放历史消息。若同时停用基础预览，按第 4 节操作。

## 7. 正式群回复与反馈

**准备。** 明确授权的群和项目后，用第 2 节的专用应用及同一只读账号。按第 6 节的方法在每个目标群中核对并添加同一机器人。已完成的授权不必重做。已有单群预览或试用时，先核对在途问题、未确认回执和试用汇总，按第 4 节暂停。正式模式不会转发旧问题、延续试用、发送私聊或到期汇总。

**配置。** 将 [group-relay-live.example.json](../config/group-relay-live.example.json) 复制到实例的私有目录。macOS 使用 `cp config/group-relay-live.example.json ../runtime/relay-setup/live-request.json`，Windows 使用 `Copy-Item config/group-relay-live.example.json ../runtime/relay-setup/live-request.json`。保留 `mode=group-live`。按第 3 节填写共享字段，用 `chatNames` 数组列出全部授权群全名，不填群 ID、收件人或单群字段。各群共用管理员、项目和证据范围，轮询间隔和并发数按群生效。运行以下命令。

```sh
node scripts/prepare-group-relay.mjs --config ./config --runtime ../runtime --request ../runtime/relay-setup/live-request.json --output ../runtime/relay-setup/live-candidate.json
```

程序逐群检查只读账号、机器人入群及发言范围。只接受唯一匹配的内部群，拒绝重复、已停用和已有项目路由的群。失败时不安装部分结果。核对 `prepared=true`、`matched`、`mode=group-live` 与 `active=false`。在私有目录逐项核对生成的 `groups` 顺序和绑定。消息、模型和搜索结果都不能自行扩展群清单。

**上线。** 在第 4 节的空闲窗口完成备份并停止原实例。首次切换将候选的 `since` 更新为启用时间。用第 4 节的移动命令安装新文件，将源文件名换成 `live-candidate.json`，已有暂停文件先备份移出。检查权限和 `--check`，再启动原实例。使用原配置重启保留起始时间及各群独立的检查点。变更范围时先处理在途工作并隔离受影响的旧库。要停用所有群，按第 4 节原子替换为停用配置。回退程序前先停用并核查各群回执，保留停用状态，避免重新打开旧私聊。

**答复。** 同群同题合并查证，各群分开处理。只有证据充分、独立复核通过、可公开的短卡才能回复。发送前用原消息和提问人再次核对范围。涉及个人案例、密码、图片内容、他人定向对话或信息不足时不发送。群权限失效时对应群停止投递。不会切到其他群或私聊补发。

**反馈。** 原提问人可以给助手回复的消息点飞书的赞，或直接回复该卡“有用”“已解决”“没解决”“未解决”等短语。仅接收本群已核验卡片的提问人反馈，按卡和人去重，最新明确文字优先于点赞。每群每轮最多复查一张卡的点赞，发出至少 30 秒后开始，复查间隔至少 3 分钟。取消点赞会在复查时更新。文字撤回和修改只能在消息回读覆盖的窗口内识别。收到未解决反馈后阻止原答案复用。反馈不触发回信、模型训练或自动修改业务结论。已完成记录和对应反馈按北京时间跨日清理。

## 8. 验收和排查

运行 `node scripts/test.js test/group-relay.test.js test/relay-service.test.js test/relay-evidence.test.js test/relay-card.test.js test/relay-live.test.js`，再运行 `npm run check` 与 `node scripts/verify-capability-package.mjs`。回归基于模拟消息和隔离源码。正式模式逐群核对群身份、轮询进度和回执。群内实际投递与反馈需等符合条件的自然提问和提问人的操作才能核实。

在实例自己的本机 `/health` 查看 `groupRelay`。检查原服务、原事件消费者和历史任务无变化。使用自然新增问题验收，不能为验证而在源群发测试消息。

| 观察 | 处理方法 |
| --- | --- |
| `disabled`、`blocked` | 分别表示未启用、配置或存储被隔离。核对独立目录、文件权限、专用应用、用户及原范围绑定 |
| `owner-preview` | 只有 `scans`、`through` 持续前进且 `readError` 为空，才说明轮询在工作 |
| `group-live`、`groups[].slot` | 序号从 1 开始，对应配置清单顺序。逐群检查 `status=live`、`scans` 和 `through` 推进、`readError` 和 `workError` 为空。总进度显示最慢的群 |
| `groups[].feedback` | `helpful` 与 `unresolved` 为当日有效反馈数。若 `readError=true`，检查应用可否读取自己消息的表情，保留上次成功读取的结果。不要重发卡片 |
| `groups[].suppressed` | 已查证但不满足投递条件的提及人数，未进入查证的消息不计入 |
| `readError` 为 `identity` 或 `source` | 核对原群未改名、用户仍在群及只读授权有效。需重新授权时只在专用目录中执行登录，避免覆盖原应用 |
| `group-trial`、`trial.status` | 正常为 `live`，核对 `start` 和 `end` 毫秒时间戳。若显示 `scheduled`、`invalid`、`unavailable` 或 `expired`，检查时间、绑定、文件权限、成员身份和发言范围。配置文件被移走后不再展示该次试运行 |
| `trial.accepted / joined / replies / mentions / previews` | 本次接收和合并的问题条数、群回执数、提及人次及私聊预览数。跨日只保留统计，未投递的工作不计作已回复 |
| `trial.verified / held / reported` | 群内回读匹配条数、已暂停重发条数、汇总状态。状态 0 待发，1 已发送，2 已回读，-1 为发送结果待人工确认 |
| `classification`、`investigation` | 检查 Codex 登录、当前 CLI 是否支持隔离工具、源码环境、远端分支和受控日志权限。旧版不支持隔离时应升级并隔离验证，禁止绕过隔离或切换其他环境 |
| `readCause`、`workCause` | 只报告已识别的故障代号。`codex-disconnected` 需检查本机 CLI 的启动参数和版本。`RELAY_ISOLATION` 表示未能确认隔离，消息尚未送入该线程。未识别的故障仅保留阶段 |
| `pending`、`active`、`joined`、`queries` | 查看待处理消息数、在查问题数、合并数与实际调查次数。不把合并数当作节省的确定调用费用 |
| `delivered`、`verified`、`unverified`、`uncertain` | 分别为已收到发送回执、正文与提及名单回读成功、已发但回读不完整、发送状态待人工复核。核对原投递渠道，禁止盲目重发或跨渠道补发 |
| `workError` 为 `recheck` 或 `delivery` | 复核授权、源消息、操作者是否在应用可用范围及发送权限 |

运行计数随进程重启归零，待处理和投递计数来自专用库，随清理变化。授权、空窗口读取、模型模拟和给本人发送示例分别验证不同环节。自然新问题的送达及第三方 @ 在客户端的呈现需要单独验收。
