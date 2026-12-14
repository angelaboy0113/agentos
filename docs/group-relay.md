# 单群答疑私聊试运行

**AgentOS 1.162.0 · 2026-12-14**
使用 Node.js 22.13 至 22.x 和本版锁文件。macOS 联测使用 Node.js 22.23.4、飞书 CLI 1.0.95、Codex CLI 0.177.4 和 Git 2.50.1。没有新增 npm 依赖。其他版本和 Windows 需在目标机复核。

## 使用效果

用户在一个指定的内部群里自然提问，无需 @ 新机器人。独立应用用操作者本人授权的账号只读查询。多名同事询问同一个入口时，系统合并调查，在操作者与机器人的单聊里列出提问人、问题摘要、建议答案及依据。下面是格式示例。

> 【答疑试运行 · 仅你可见】
>
> @提问人甲 @提问人乙
>
> 问题　电脑端在哪里看门店资料？
>
> 打开门店管理，找到门店后选择“查看详情”。如果没有该按钮，先核对查看权限。
>
> 依据　正式分支源码，未核实线上实例、实际账号和单据状态

提问人只作为正文中的飞书 @ 标记。收件人固定为已核实的操作者。没有群回复、邀请机器人、代替用户发言、单独私信提问人或切换公开模式的入口。不生成业务任务、对话卡片和追问。仍可同时使用原有各项目群的正常问答。实际 @ 显示以私聊回读及客户端为准。

## 1. 核对前提

1. 已有一个受信任的系统助手。核对程序目录 `config/agents.local.json` 的 `profile`、`appId`、`projectId`、`systemAssistant` 和 `allowedChatIds`。在 `config/projects.local.json` 中确认原项目群映射、`humanIdentities` 和 `ownerOpenIdsByProfile`。原应用的登录用户须为该管理员。
2. 项目已按 `analysisSourceMode=isolated` 配置 `analysisEnvironments`，每个环境登记分支和运行级别。先验证原有源码快照和本机 Codex 登录。处理故障日志另需明确授权，建议先将 `logEnvironmentIds` 留空。
3. 使用同一实例的程序目录、同级 `runtime`、同一操作系统用户和钥匙串。目标群必须是操作者已加入的内部普通群，名称唯一。不能复用已登记的正常路由群、停用群、原助手应用或原助手的 CLI 配置目录。
4. 先在飞书单独创建应用并启用应用机器人。只给本次操作者开通私聊可用范围，检查应用权限 `im:message:send_as_bot`。回读本机器人投递的消息需要机器人可读自己已发消息。不要把机器人邀请进群或给它配置群消息事件订阅。已有独立应用时跳过新建。CLI 可能预置其他应用权限，部署方应检查并按组织要求收窄。程序只调用本文列出的读写路径。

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
- 调查使用独立临时线程、固定环境的源码快照和只读工具。宿主限定可检索的文件类型、固定提交和本次证据引用。提示词要求回答简洁、标明不确定性。模型不能选择私聊收件人、执行业务写入或访问任意数据库。源码只证明参考分支的行为。
- 仅明确环境、单一故障追踪号且登记为成员可读的 TSF 服务允许核对提问前 15 分钟的标准输出。还需匹配项目、运行分级、源管理员、部署组和日志授权。模型只见匹配数量、异常类和有限范围提示。单号不等于追踪号，未命中不能排除故障。
- 复核消息撤回及变更后才查证和发送。私聊用固定 `open_id` 和持久化 UUID，回读只查询机器人刚发的那一条。已确认发出后回读失败不重复发送。投递结果未知且超过 55 分钟或重试时原消息已变更，停止自动重发并计为 `uncertain`，由操作者核对原私聊。单次请求重试与幂等处理不截断整个调查。
- 专用 SQLite 存放临时问题、作者、必要的追踪线索、游标和待投递内容。次日首次轮询清除已结束的前日记录。未完成的保留到完成后清理。飞书侧的群消息和私聊不随本机清理而删除。

## 6. 验收和排查

运行 `node scripts/test.js test/group-relay.test.js test/relay-service.test.js test/relay-evidence.test.js`，再运行 `npm run check` 与 `node scripts/verify-capability-package.mjs`。回归基于模拟消息和隔离源码，不代表真实提问已送达。

在实例自己的本机 `/health` 查看 `groupRelay`。检查原服务、原事件消费者和历史任务无变化。使用自然新增问题验收，不能为验证而在源群发测试消息。

| 观察 | 处理方法 |
| --- | --- |
| `disabled`、`blocked` | 分别表示未启用、配置或存储被隔离。核对独立目录、文件权限、专用应用、用户及原范围绑定 |
| `owner-preview` | 只有 `scans`、`through` 持续前进且 `readError` 为空，才说明轮询在工作 |
| `readError` 为 `identity` 或 `source` | 核对原群未改名、用户仍在群及只读授权有效。需重新授权时只在专用目录中执行登录，避免覆盖原应用 |
| `classification`、`investigation` | 检查 Codex 登录、源码环境、远端分支和受控日志权限，禁止切换到其他环境绕过失败 |
| `pending`、`active`、`joined`、`queries` | 查看待处理消息数、在查问题数、合并数与实际调查次数。不把合并数当作节省的确定调用费用 |
| `delivered`、`verified`、`unverified`、`uncertain` | 分别为已收到发送回执、正文与提及名单回读成功、已发但回读不完整、发送状态待人工复核。检查私聊，禁止盲目重发或转发到群 |
| `workError` 为 `recheck` 或 `delivery` | 复核授权、源消息、操作者是否在应用可用范围及发送权限 |

运行计数随进程重启归零，待处理和投递计数来自专用库，随清理变化。授权、空窗口读取、模型模拟和给本人发送示例分别验证不同环节。自然新问题的送达及第三方 @ 在客户端的呈现需要单独验收。
