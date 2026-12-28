# Private remote login verification

Version 1.181.2. A reviewed website entry may opt into `loginNavigation.remoteQr: true` together with `interactive: true` and its exact reviewed login button steps. See `config/remote-login-qr.example.json`. No new Feishu permission is required if that robot can already send private text/images to its trusted administrator.

When an approved interactive remote-QR site reports an interactive login requirement, the investigator yields its existing checkpoint immediately. It does not wait for public script listing or another planning turn while the code ages. Other public-evidence paths are unchanged.

The normal waiting-login poll renews the original read grant, checks the actual task-owned browser, opens the reviewed interactive login entrance, and captures only one unambiguous visible QR image. It sends the challenge privately through the original robot to the administrator configured in all three trusted bindings (groupOwner, project owner list, environment owner list). No group QR, requester substitution, session copying or cross-system authentication sharing is permitted. Browser sessions remain persistent and scoped to project, tier and origin. An API token does not authenticate a browser.

Delivery generation, hash and receipts are persisted in `remoteLoginQr`; challenge bytes and URLs are excluded from runtime state, model context, business screenshots and group cards. Retries use the same generation/idempotency key. Temporary PNGs and the CLI upload copy are removed after delivery attempts. Existing matching challenges are reused; cancelled/withdrawn tasks are cleaned up. Successful authentication retires the private challenge and the existing login continuation queues the same original job, preserving question owner, source commit, tier, saved evidence and approved read scope. No business operation is replayed.

For a private application whose logged-out fallback looks like a normal page, `loginNavigation.privateEntryMarkers` accepts the exact visible lines verified on that fallback. On the application origin and path, the browser requires the exact configured login label together with all configured lines or an explicit prompt to log in or verify access. It enters the normal login wait before attempting to read public scripts. Deployments using Shared Chrome route reviewed remote-QR entries through the existing isolated browser so the challenge and resumed read use the same tab.

## 登录页状态判定

飞书登录页会在扫码前预置隐藏的成功提示。只有实际显示的提示才表示已扫码，透明父容器中的文字不算。已审核登录页的二维码画布可以包含居中小图标。只允许图标位于同一画布容器内且周围为无背景、无文字的透明布局，复核画布四周是否可见。过期蒙层、等待手机确认、未加载完成或多个候选图一律不发。验收时分别复现扫码前、自然过期、刷新完成、等待手机确认，检查新旧图不同，避免在日志或测试结果中保存图片。

## 扫码过期与私聊续发

1. 收到助手私聊后只扫同一任务最新的图片。已扫码时在手机上完成确认。网页登录由登录站点决定有效期，不能保证图片送达后仍有固定秒数。
2. 等待登录轮询在同一任务页识别过期提示，撤回旧图，再经已审核的扫码入口申请新码。页面自行换码也会复核。刷新按钮消失不代表已换码，图片必须不同，发送前重新检查有效性。首次私聊提示沿用至本轮结束。
3. 每轮最多自动补发两张新图，收到飞书图片回执才计数。未发出的旧版预留名额也会恢复。对画布用内容摘要判断是否换码，页面重绘和图标动画不作为换码依据，用户收到的仍是页面可见的原图。若仍未扫码，暂停自动发图，原任务和登录检查继续。由已绑定的管理员向原机器人私聊发送纯文本 `刷新扫码`，可重新开启一轮。指令优先于普通私聊接待，同一条消息的重复回调不会重复刷新。群聊、其他用户及其他机器人不能触发。
4. 看到手机确认提示、限流、改密等状态时不自动换码。授权变化、任务取消或问题撤回后停止发码。只有目标应用恢复后才按原有授权接续。
5. 排查时按任务核对 `remoteLoginQr` 的代次、状态、图片投递和撤回时间。旧图撤回失败时独立保留旧回执到 `remoteLoginQrRetirements`，清理时只重试旧回执。不要导出图片、票据或登录链接。若没有新码，核对页面加载、扫码入口和安全提示，不要反复扫旧图或绕过站点验证。

Ambiguous/missing QR images, browser automation failures and failed private delivery remain real diagnostics; none is treated as a wrong password or business success. Failed deletion retains its receipt for cleanup retry without blocking successful login recovery. Website/platform verification or first-time authorization still requires the real person.

When the private delivery binding is verified, the original card displays the challenge status and the robot leaves the old desktop-login reminder out of the group thread. The robot confirms private delivery only after recording the receipt.

Checks: regression covers private owner destination, opt-in, identity/tier isolation, concurrent observation, retry/restart idempotency, expiration, terminal cleanup and same-tab QR capture. Actual Feishu/website scan and business completion must be reported separately from synthetic browser checks. Enable/disable private configuration during safe maintenance and preserve pending state and encrypted credentials on rollback.
