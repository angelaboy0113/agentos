# 自动维护备份整理（1.97.1）

这项本机维护功能独立于实例的业务历史保留期。默认关闭，维护者登记并验收后启用。不会创建飞书机器人，不调用模型、不查数据库、不发群消息、不结束用户任务，也不重启服务。

已结束卡片的本地文件与已被新版本替代的发布备份可按[独立的到期清理规则](local-retention.md)管理。这一可选规则与登记目录的去重和恢复计划分别运行。

## 入口和配置

在实例的 `runtime/maintenance-cleanup.local.json` 保存配置（0600，父目录0700），示例见 `config/maintenance-cleanup.example.json`。修改时间、启停开关下个一分钟检查周期生效，不需重启。`hour/minute/timeZone` 是本地日历时间；每天到点后尝试一次，忙则延期，错过某天不补跑多次。电脑休眠时不运行，醒来后检查。已完成当天不会因普通重启重复执行。`acceptedRelease` 与实际程序版本一致且尚未处理时，也可在发布验收后触发；只有验收通过的部署才登记该触发器。

`managedRoot` 必须精确为当前实例 runtime/migration；不遍历个人目录、业务仓、凭据或未登记的迁移文件。每个checkpoint登记路径、验收时间、验收证据路径/SHA256。保留最近三个完整点，以及 `pins` 和自动生成的全部恢复锚点。恢复锚点只增不减，轮换须人工迁移索引后验证；默认去重模式不自动删除独有历史内容，也不转换旧去重索引。可选压缩内容库见下方专节，独有字节同样保留在可核验对象中。

发布验收并记录真实 `health/ready/backup/commit/version/at` 后，由维护发布流程运行：

```sh
node scripts/maintenance-backups.mjs register-checkpoint /absolute/instance/runtime /absolute/instance/runtime/migration/release/deployed-acceptance.json
```

它只登记该回退点的exports/control-receipts，不登记其配置和凭据。新备份需维护者接入这一验收步骤，不能把任意新目录自动认为可删。普通群成员无需操作。

## 执行与保护

控制面每分钟检查时间。活任务、对话、入站回调、接待、导出与未投递结果均使整理延期。确认为撤回、人工暂停或迁移前遗留不再可投递的精确历史记录，可由维护者在inactiveStateRecords登记稳定内容SHA256（仅排除revision、updatedAt、failures、retryAt四项投递过程元数据，保留原身份、目标和全部正文），仅识别其非活动状态，不改队列或伪造发送成功。内容有任何变化即恢复阻挡，新活任务仍优先阻挡；不能按年龄或错误文字自动排除。

源码回收同样识别程序已核实的原消息撤回：必须由 `sourceWithdrawal` 与原 question 的撤回时间、消息、机器人、群、回复目标及当前卡片内容哈希逐项匹配，才能解除该卡纯投递引用。不会把 revision 改为已送达；缺少证明、内容或身份改变时继续保护。独立的执行中、等待补充/审批、会话及附件投递引用仍然生效，最近环境版本与工作树/Git 边界检查保持不变。

等待审批/补充的原任务与其他现存任务中的路径引用仍保护对应历史目录。每次删除前，使用状态写队列的只读互斥栅栏重新检查最新任务/投递/路径引用；不复制整份状态、不改业务状态。用户新任务优先，下一步整理暂停。

清理只在owner登记的历史bulk目录进行，跨进程锁不自动抢占；崩溃留下锁需维护者确认owner进程确实退出后处理，不能盲删锁。拒绝符号链接根、路径越界、变更的验收证据、打开中的目录、配置变更及不一致签名。候选文件必须在保留回退点相同相对路径找到相同字节数与SHA256的完整普通文件。目录中独有文件、Git/开发目录和链接不删除。

先将压缩恢复清单写盘并fsync文件/目录，再在栅栏内核对源和保留副本签名并unlink。所有被引用的保留点写入 `runtime/maintenance-backups/anchor-pins.json`，不得按时间删除。清单是write-ahead计划，崩溃可能只删了一部分；恢复时核验摘要，不覆盖原文件。

可登记已结束隔离测试的node_modules（不是正在运行程序的依赖）：

```sh
node scripts/maintenance-backups.mjs register-test RUNTIME RUNTIME/migration/isolated-check/node_modules RUNTIME/migration/release/full-check.log
```

要求完整通过的测试证明和依赖树内容摘要，删除前核验、检查打开文件，先移入独立审计隔离目录，再核对树摘要才删除。异常时保留隔离树，按该run里的original路径恢复，不能当垃圾继续清理。重建使用该隔离检出的package-lock执行npm ci。程序不会自动猜测某套测试是否结束。

已登记的结束测试依赖先于历史备份的全量匹配索引处理。这样批量索引被新消息或投递打断时，不会让可独立核验的小型资源一直排在后面。新活动仍在每个删除栅栏处使整理停止；已完成的回收数量及恢复回执保留，未处理的备份和依赖留待下一次空闲重试。不缩短业务历史、不删除正在使用的依赖，也不放宽发布或清理的忙闲判定。

## 审计、恢复与停用

`runtime/maintenance-backups/status.json` 保存成功日及发布标识；`runtime/migration/backup-maintenance-runs/<时间>/` 保存 gzip计划和结果。health的backupMaintenance只展示运行结果计数，不暴露消息/凭据。logicalBytes表示目录文件减少；observedFreeBytesChange是同期磁盘可用量变化，受APFS共享块及并行系统写入影响，两者不等同。审计本身不按年龄删。

从一份旧压缩清单提取缺失的重复副本：

```sh
node scripts/maintenance-backups.mjs restore-fragments RUNTIME PLAN_GZ NEW_EMPTY_DIRECTORY
```

这是片段恢复：先复制历史备份中保留的独有内容到另一个隔离恢复工作区，再按原bulk相对路径合并提取的重复副本。完整恢复须再核对该版本原始清单全部文件的SHA256，以及原配置、凭据和状态；不能把只提取重复文件称为整机恢复。严禁直接回灌正在运行的data。旧版本维护清单仍用原配套恢复器，所有旧锚点继续固定保留。

停用只需 `enabled:false`；不删除配置、状态、审计和锚点。代码回退前停用，保留新审计与全部锚点；不能倒灌旧业务状态。配置损坏、权限不满足、磁盘不足或校验异常均停止本轮并报告失败，业务服务继续运行。

## 验证边界

回归覆盖三完整点/锚点保护、独有文件、真实gzip恢复、哈希变化、路径/链接/外部打开、跨进程互斥、忙时延期、新任务栅栏、日历幂等和测试依赖变化。macOS本机配置和服务实际验收另记实例记录；lsof、目录fsync及真实恢复在其它OS未验，不宣称跨平台无人值守已通过。未登记目录和完整迁移路径无自动保证。外部飞书实施手册需有维护入口才能同步。
# Compressed content storage for historical bulk

An operator may enable `contentStore.enabled` in the instance cleanup registry.
The default remains disabled. The existing schedule, idle checks, cross-process
lock, reference aliases and writer fence continue to apply. The local authenticated
`POST /api/v1/admin/maintenance-backups/run` accepts only `apply: true/false` and
uses the registered scope; request bodies cannot nominate filesystem paths.

Choose `contentStore.mode` explicitly. `clone` consolidates byte-identical files
using native copy-on-write clones from the latest three complete checkpoints.
Every old backup and legacy anchor keeps its original paths, contents, permissions
and modification times, with separate writable inodes. The newest three are never
replaced. This needs no restore-index rewrite or additional object payload and is
preferable where historical copies occupy independent physical blocks. An audit
journal is synced before each atomic replacement; source, target and clone hashes,
path boundaries, open-file and fresh task/reference guards are checked. Receipts
avoid repeating verified replacements. No hard links or full-copy fallback are
used; unsupported filesystem cloning fails safely. Actual macOS clonefile is used
because some Node builds do not implement FICLONE_FORCE on macOS.

`gzip` (also the legacy default when mode is omitted) selects the compressed object
format below. Pilot actual free-space changes before enabling it broadly: adding
compressed objects can consume MORE disk when original APFS clones already share
blocks. A successful recovery test alone does not demonstrate space savings. Do
not conflate byte-identical CoW consolidation with removing unique historical data.

The latest three accepted complete checkpoints and every configured or historical
restore anchor remain unchanged. For other registered `exports` and
`control-receipts` roots, each regular single-link file is hashed and streamed into
an instance-local compressed object keyed by SHA-256. Identical bytes share an
object across checkpoints. No hard links to current data or symlinks are created.
Unique historical bytes are archived too, never discarded as obsolete.

Before deleting an original file, the compressed object is decoded and verified,
its file and parent directory are synced, and the version's manifest is atomically
saved and synced. Immediately before unlink, the authoritative writer checks for
new tasks/references and the file/object signatures are rechecked. An interrupted
batch leaves either duplicate originals or indexed recoverable objects. A corrupt
object, modified source, shared inode, open directory or changed scope fails closed.
Objects and manifests are not automatically garbage-collected in this release.

Each archived bulk root has a sibling `*.content-store.json` recovery pointer.
Use the bundled tool, supplying an existing NEW EMPTY directory under the managed
maintenance root:

```sh
node scripts/restore-backup-content.mjs MANIFEST NEW_EMPTY_DIRECTORY MANAGED_ROOT
```

Recovery verifies every decompressed file's length/hash and preserves its mode and
mtime. It rejects traversal, symlink objects and an existing checkpoint overlay.
The restored directory contains the files listed in that manifest. To reconstruct
a full older checkpoint, combine these verified files with its retained native
files and, where applicable, the pre-existing fragment recovery ledgers. Existing
legacy ledgers and their pinned anchors must be kept; this feature does not silently
rewrite them or claim a complete migration of every legacy backup format.

Private migration must include `runtime/migration/.backup-content-store` (objects
and manifests), `.maintenance-proofs`, `runtime/maintenance-cleanup.local.json`,
`runtime/maintenance-backups`, and any retained checkpoints/legacy ledgers required
for the chosen recovery scope. A code-only release intentionally excludes these
private contents. Do not migrate just a manifest without its objects. New-host
absolute path rebasing and a complete private migration are separate operator
validation steps; they have not been implied by local archive tests.

Acceptance requires an actual restoration of an archived historical root and hash
comparison, not just unit tests or smaller directory totals. Report logical bytes
and observed free-space changes separately: APFS clone accounting can differ.
Registration now captures immutable copies of the reviewed acceptance/test proof,
so later annotations in an operator report do not invalidate cleanup provenance.

Rollback: first set `contentStore.enabled: false`. Preserve the content store,
manifests, recovery tool and all legacy anchors. Older software cannot reconstruct
compressed bulk on its own; materialize the selected checkpoint into a separate
directory and verify it before attempting a recovery. Never restore old business
state over the running instance. No secret, business source, login session, current
exports or arbitrary operator directory is in the archival scope. Other operating
systems and complete cross-machine restoration require separate validation.

### Accepted backup dependency trees

Optional `backupDependencies.enabled: true` deduplicates only the `node_modules` child of already registered, acceptance-proven historical checkpoints. The latest three complete checkpoints and every restore anchor/pin stay complete. Whole-tree hashes include package file content and symlink targets; different historical versions remain untouched. The service checks idle state, task references and open files, writes and fsyncs a recovery ledger, pins the retained checkpoint, rechecks both trees, then quarantines and verifies the old tree before removing it. Live installations, business worktrees, credentials and unregistered directories are never candidates. This pass runs after finished test dependencies and before the larger export index; activity defers further work.

Each removed tree has `node_modules.restore.json` naming its immutable ledger, retained checkpoint and hash. To inspect an old rollback point, restore its dependencies into a new empty directory under your managed migration root:

```sh
node scripts/maintenance-backups.mjs restore-dependencies YOUR_RUNTIME LEDGER_JSON NEW_EMPTY_DIRECTORY
```

The restore verifies retained and restored hashes and copies package links without dereferencing them. Restore dependencies before using such a historical rollback point; do not assume its absent directory means the dependencies were never installed. A quarantined tree whose verification failed remains in the ledger's `retired` location for operator review. Logical bytes and actual free disk space must be reported separately; APFS sharing can make deletion release little physical space.

The npm root `.package-lock.json` install receipt may differ only because the application version changed. It is saved byte-for-byte with its mode in the recovery ledger; package payload comparison excludes only this root receipt and includes every other file, link target and file mode. Restoration reinstates the original receipt and verifies the original full tree hash. Distinct package payloads stay intact.
