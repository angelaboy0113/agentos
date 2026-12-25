# 网站登录身份导航

## 区分排查消息与登录凭据

从 1.180.0 起，管理员和成员可以直接描述网页登录故障。消息中的账号、密码、接口路径、状态码或代码位置可能只是在描述现象。无需避开这些词。不要在群里发送真实凭据。只有需要更新凭据时，才由已登记的负责人使用原有受控入口。

- 网页登录和环境接入在转入会话前共同识别凭据。普通报错进入问题处理。包含密码赋值、却混有日志或缺少配对字段时，系统拦截并提示单独处理，不更新钥匙串。仅在对应负责人回复唯一等待卡时解释简写。共享群话题仍检查助手身份、群、发起人授权与等待状态。不要把日志中出现的用户和角色当作可用登录资料。
- 使用现有私有环境清单的 `queries.<查询>.readEndpoints`。仅处理同源且设置了 `reviewed: true` 的 GET 或 POST 读取，不包含仅用于页面导航的规则。维护者如需新增规则，应先核对服务实现和请求约束。排查过程不会自行放行请求。
- 隔离浏览器在同一任务、同一授权和同一次认证内观察请求顺序。只有认证环节返回 2xx，业务响应明确成功，随后发出的已核准读取返回 5xx，页面仍未就绪且重新要求登录时，才给出登录后初始化故障。仅有 200、表单、页面代码、截图或旁路 500 均不能单独证明这一点。
- 账号被拒、改密、验证码、扫码、限流、其他来源和未放行的请求仍走各自原流程。已成功打开业务页面、出现新登录尝试或原失败读取已恢复时，不沿用旧错误。共享浏览器未取得完整网络证据时仍按已有证据处理。

例如，登录 HTTP 200 且业务确认通过，随后 `GET /api/menu` 返回 503，浏览器再次要求登录。先查菜单接口及其网关的对应时间段，查看追踪编号和异常堆栈后再判断具体依赖。页面不可用时，助手仍可按原授权核查源码或其他证据。未取得业务页面时不能据此回答业务数据为空。

### 验证与故障定位

在项目目录运行以下离线验证。浏览器用例需要已安装 Playwright 对应的 Chromium，使用本地测试站点和模拟身份。

```sh
node --test test/website-intake-diagnostics.test.js test/website-initialization.test.js test/login-resume-claim.test.js test/website-credentials.test.js test/enrollment-credentials.test.js
```

复核原卡是否区分登录响应和后续错误、有没有误提示重发密码、是否保留原话题及查询证据。若只显示普通登录故障，依次检查认证业务结果、同源请求顺序、已核准的方法和路径、验证码或改密提示、页面是否已恢复。不要通过放宽接口白名单来改变诊断。

## 同一应用的多页登录

适用于版本 1.179.0 起的隔离浏览器。先确定多个页面确实属于同一个应用、同一项目、同一运行环境、相同协议和端口，再选择能覆盖这些页面的最小路径。例如 `https://work.example.test/sales/` 可以覆盖同一应用的两个子页面，不能覆盖 `/sales-other/`。仅在主机完整归属一个应用时使用整站根。相同主机上的独立系统需要各自审核。多个已登记的根按最长完整路径匹配，同级冲突停止选择。

### 首次配置

1. 在私有环境清单里找到已实测登录成功的网页入口，对照页面、应用代码和实际请求，核对应用路径、账号所有者、成员读权限以及登录时必需的接口。确认凭据已入库。每个接口都要核对方法、路径和原始限制。不要从抓到的请求自动生成白名单。
2. 读取来源入口的当前指纹。以下命令在程序目录运行，macOS 和 Windows 均使用项目要求的 Node 版本。将示例中的配置路径和入口编号替换为部署自己的值。输出只包含校验摘要。

```sh
node --input-type=module -e "import {loadEnvironments,fingerprint} from './src/shared/environment-access.js'; const c=await loadEnvironments(process.argv[1]); console.log(fingerprint(c.environments[process.argv[2]]))" private/environments.local.json existingPage
```

3. 在仓库外的受限目录保存审核清单，例如下列 `review.json`。选择的接口必须在来源入口中唯一匹配。工具复制已有完整只读条件，不接收新通配符或新增接口。页面特有的报表权限不会被自动推广。若不同页面有独立授权需求，保留其独立配置并单独审核。

```json
{
  "projectId": "yourProject",
  "tier": "uat",
  "sourceEnvironmentId": "existingPage",
  "sourceConfigHash": "替换为上一步校验摘要",
  "baseUrl": "https://work.example.test/sales/",
  "loginReads": [
    {"method": "POST", "path": "/api/session/permission"}
  ]
}
```

4. 从本机读取加密库，生成一份新清单。默认使用输入清单同目录的 `.credential-vault` 或部署配置的 `AGENTOS_CREDENTIAL_VAULT_DIR`。要求输出路径尚不存在。此命令只做暂存和回读。Windows 上也要用账户 ACL 保护私有目录，Windows 真机切换需在目标部署另验。

```sh
node scripts/stage-website-application.mjs private/environments.local.json private/review.json private/staged.local.json
```

5. 核对差异应只有经批准的根入口。若有其他已保存的账号、独立 SSO 配置、不同用户权限或冲突的接口，停止合并并缩小路径。若根已登记，先复核原有配置。维护窗口内备份当前程序、清单及任务状态，重新检查来源指纹和文件差异，在服务停止后原子替换私有清单再启动唯一实例。运行中的外部写入须在切换前重新核对。恢复时保留已产生的消息回执和任务进度。

### 接续与核验

新任务按应用根取登录凭据，用原问题中的页面地址、查询条件和路由签发只读授权。页面提交登录后仅恢复已批准的页面，不重复提交表单或业务操作。已进入目标但脚本仍在加载时，保留原标签页并再次判断状态。跳到其他页面、出现验证码或拒绝访问时不能据此确认业务成功。

登录回跳时会检查浏览器文档是否真的换页。确认换页后，首页遗留的请求不再影响目标页就绪判断，新页面发出的请求仍须等待。同一文档内的跳转继续保留全部在途读取。这个判断只影响本地观察，不代表服务器已经取消请求。

首次进入或登录返回后，若目标文档加载完毕仍为空白、浏览器报告脚本解析错误，且没有已执行的页面操作、在途请求、登录表单或验证挑战，浏览器可重新核验权限并重读该目标一次。诊断保留 `blank-script-reloaded`。重读不会放开第三方脚本，不会重发登录或点击业务按钮。仍然空白时继续根据脚本版本、资源响应和实际错误排查。

旧任务沿用原授权。需要恢复某一张等待登录的原卡时，维护者先回读原消息并确认原话题仍有效。停服后使用 `rebindWaitingWebsite(config, environmentId, { job, question, projects })` 计算新授权。该函数只返回计划，核对原身份、旧授权完整性、项目、运行环境和目标后才可写回指定任务。保留旧计划审计及浏览器检查点，撤回或运行中的任务不接续。重新启动后由原任务的登录检查恢复执行。

验收时用独立会话打开不同页面。先核对凭据读取、登录和权限请求，再核对目标路由、实际控件和业务数据响应。第二张卡必须仍指向自己的页面，不能用首页或其他任务的截图替代。补测相近路径、其他项目、生产环境、已排除来源及写操作均未获得新授权。真实测试卡按部署约定回读并撤回。

扫码/SSO网站可配置 `{"loginNavigation":{"interactive":true,"steps":["微信登录"]}}`。该路径只打开维护者审核的精确登录入口，并识别自定义文本控件与非标准扫码弹层；不读取密码、不代扫二维码、不确认新增授权。已显示验证界面时复用它，不重复打开。公共首页上的登录入口本身不等于登录失效；私有页面明确提示无权限并存在登录入口时，应尝试原身份认证，而非直接把404解释成仓库不存在。跨源二维码和状态轮询须按 `website-static-resources.md` 单独审核 `loginReads`。

隔离浏览器的登录会话按项目/环境/来源持久化在受限的 website-sessions 中，不能从个人Safari或另一项目悄悄复制登录态。网站自身使Cookie失效后，密码型站点沿用已保存凭据；只提供微信扫码的站点仍可能要求本人再次扫码，永久API令牌不能替代网页登录。`verificationImageReady`、`verificationFramePresent`、`verificationExpired` 仅报告可见认证界面的状态，不返回二维码数据或临时认证标识。SharedChrome路径未接入新的interactive自动打开方法，需由本人在已授权页面完成登录，不能把隔离路径验收扩展为全部浏览器均通过。

1.72.0。用于同一网页同时有外部客户、内部员工等登录入口的情况，避免把已保存管理账号填到默认外部身份。此项仅由维护者根据真实页面配置，不接受模型临时指令。

在已批准website环境增加：

```json
{"loginNavigation":{"usernameLabel":"Internal account","steps":["Internal staff","Password sign in"]}}
```

steps是页面上实际存在的精确button名称；usernameLabel是目标账号input的可见关联label、aria-label或placeholder。必须逐一审阅，不能配置保存、删除、重置、授权等业务动作。不要把账号密码放入这些字段。入口不存在/不唯一/换域/目标字段未出现时失败保留，不猜角色，不先提交密码。已出现目标字段时不重复切换，已有登录成功会话不重新登录。自动提交仍由原网站凭据服务从Keychain读取。

若站点提供明确的同页面登录模式URL，可选entryUrl（HTTPS同源同pathname、无凭据的实际页面参数）。导航固定程序只在登录入口选择时以History API设置该地址，让应用自身按模式处理；不读取/写入任意页面状态、执行管理员配置脚本或跳至其它域/页面。禁止用它绕过MFA、验证码、密码升级或业务授权。模式参数来自已审阅页面/源码，不能编造。

仅macOS日常Chrome接管和隔离Playwright实现了该配置；需要按部署实际路径验证。新配置改变环境指纹，旧未完票据须按现有范围重新核验。发布/配置重载必须自然空闲及备份，不停用户任务；回退时先移除新字段并检查任务兼容。账户本身可能有写权限，但调查工具继续只读，不声称账户权限已降为只读。迁移包含新模块/说明及私有环境配置；凭据通过Keychain安全重配，不进入Git。

扫码站点的登录会话由隔离浏览器持久目录保存，按项目、环境、来源隔离。已登录时复用，不每天主动退出再扫码；永久源码/构建API凭据不是网页登录Cookie。出现登录入口时先检查资源和认证请求诊断，只有页面完整且真实登录失效才提示维护者扫码。扫码后等待原任务自动恢复，不重新建题；不能复制个人浏览器Cookie或静默扩大其他系统会话。

浏览器把后台Worker脚本归为`other`时，仍仅允许已审核公共目录中的`.js`，通过独立无认证GET读取；不允许任意other响应、JSON数据、页面导航、写方法或越界域。

## 多跳 SSO 身份页（1.128.0）

身份提供方跳转需由维护者核对实际请求，配置 `loginNavigation.pages` 为精确 HTTPS 登录/授权路径（无查询值、凭据和通配符）。此配置仅允许观察认证页，不允许代点同意授权、填写其它来源凭据或读取其它系统业务数据。`queries.<id>.loginReads` 保持明确来源/路径/资源类型；默认 GET，确属扫码初始化、状态轮询的 POST 必须显式 `method: "POST", reviewed: true`，只在原任务等待登录期间生效，不匹配子路径，不放行业务写入。嵌套 redirect_uri 只经过已审核身份页回到原应用；身份提供方显示成功并不代表应用已登录。

登录页 JS/CSS 仍通过审核公共静态目录无认证读取；仅已登记身份页可按 XHR 获取该目录内 JS SDK，不能借此读取跨域业务 API。跨多次跳转的 DOM 读取在单次读取窗口内重新核对原任务授权并重试，不重放点击、凭据提交或业务查询。纯扫码提示能识别为验证等待；密码表单中的扫码切换按钮不会阻断原有密码登录。项目、环境与来源持久会话继续隔离。

修改配置改变访问指纹，旧等待任务必须按原身份/环境/问题范围重验。发布前备份，自然空闲重启；回退旧版前移除 pages 和新增认证 POST 配置，保留最新任务、工件、凭据及投递回执，不倒灌旧状态。共享 Chrome、其它操作系统与完整跨机迁移须另行实测，不能从隔离浏览器推断通过。


### 同地址入口统一与旧登录等待

同一项目、运行环境和业务 URL 的历史入口可能重复存在。维护者应选择已审核的完整入口设为 `applicationRoot: true`，同时核对其业务只读接口、SSO 身份页、认证初始化/轮询、静态资源目录及管理员绑定；不是仅补一个登录按钮。目录只展示该根入口，新请求即便显式选中同 URL 的旧 ID，也按此根入口重新签发授权。同地址的历史配置保留，不合并它们的权限或凭据，不更换已经签发的旧授权；跨项目、测试/生产、协议及应用路径均保持隔离。根入口歧义会报错，不猜选。

更改配置后，已等待任务的旧指纹仍需维护者核对并按原身份、原目标、原参数重新签发。普通过期且配置未变会自动续期；配置已变会明确显示“旧任务访问凭证需复核”，保留已有证据，不误报密码错误或要求反复扫码。取消/撤回任务不恢复。发布前备份并记录精确新旧指纹、原任务和固定源码，回退时保留新状态/SSO回执。

验收分别检查：同 URL 旧 ID 和新话题选择同一根入口；其它系统/环境不借用；旧签名不静默升级；真实登录页和二维码加载；扫码后必须在原应用确认登录，再核验日志检索。二维码可见不等于已经取得日志或业务结论。


### 已有身份授权的明确恢复

loginNavigation.renewal 是默认关闭的维护配置，包含 page（已登记HTTPS身份页）、application、account、markers（至少两条“此前已授权/重新授权”提示）和 button。只在原页面、应用、账号及全部提示匹配且按钮唯一时，尝试一次恢复点击；原应用登录成功才重置。首次授权、账号改变或页面不符均不点击，模型不能设置这些值。

认证确认接口必须显式审核固定 POST，并以 loginReads.bodyParameters 精确绑定原应用ID、原身份ID和原权限范围。每项为允许的字符串数组，请求体键集合必须完全相同；缺字段、新字段、权限增加、其他身份、重复JSON键均拒绝。例如 bodyParameters: {app_id: ["your-app-id"], user_id: ["your-existing-identity-id"], scope: ["your-already-granted-scope"]}。真实身份与应用ID仅在私有配置，不向模型暴露。不是业务写授权，不自动增加OAuth权限。

须先核对实际原授权页面和请求字段。若需要新权限，应按权限申请流程处理；二维码出现不能代替授权确认及原应用回跳验收。


Reviewed GET endpoints can declare `queryParameterTypes: {start: "isoTimestamp", end: "isoTimestamp"}`. Only canonical UTC ISO timestamps (optional milliseconds) pass; invalid dates, missing timezone, mutation values and unreviewed methods remain rejected. This distinguishes read-range start from a start operation. Bind types only after verifying actual request and deployed client evidence.

1.132.9: Reviewed read-page time filters now use the same typed query validation during navigation and plan verification. Compound query/search-analysis buttons and dialog-local date/time range apply controls are available; mutation labels and off-dialog lookalikes remain blocked. Native custom range navigation/query integration regression included.


### Grouped status filters

Both browser adapters expose visible labelled radio choices as read controls when they are inside an explicit search region, or a radio group whose visible choices all carry numeric result counts. This covers Open/Closed history filters without treating ordinary approval/status-edit radio groups as navigation. Disabled or secret-labelled controls remain excluded. References are revalidated before clicking and become stale after each snapshot. This does not grant new API endpoints, merge/write access or business-operation authorization.


Reviewed read endpoints may use `{hexId}` for a complete 32-character hexadecimal identifier segment (as with asynchronous query status). It does not match action names, nested paths or arbitrary text. Operators must separately review the exact GET list/detail routes from the actual application's query workflow; writes, cancellation, retries and other applications remain denied. Diagnose blocked dependent status requests before reporting a platform network outage.
