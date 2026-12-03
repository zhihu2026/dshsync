# DSHSYNC 同步协调层（`src/sync`）

> 依赖：M3 `src/plan`（三方决策）、M2 `src/vault`（密封与条件 WebDAV）、M4 `src/snapshot`（可移植快照）。
> 本模块不读写用户凭据；口令与 WebDAV 登录由宿主（M7 `ctx.credentials`）按设备本机保存，协调器只在单次调用内使用。
> Node ESM `.mjs`，仅标准库；无第三方依赖。

## 模块布局

| 文件 | 职责 |
| --- | --- |
| `index.mjs` | M7 宿主门面 `createSyncCoordinator(input)`；解析凭据、装配默认端口、缓存引擎、导出设置常量。 |
| `engine.mjs` | 协调状态机：preview / apply / syncNow / follow / followOnce / automaticTick / undo / restore / restoreUndo / repairRemote / recover / status / devices。 |
| `documents.mjs` | M4 `snapshotEntries` / `snapshotFromEntries` 之上的条目编解码；保留未参与本次计划的远端条目。 |
| `observation.mjs` | 观察令牌、`confirmationTag`、版本/peer 指纹、UI 脱敏。 |
| `settings.mjs` | 模式（`bidirectional` / `follow-server`）、自动同步间隔（0/3/15/30/60）、分类（plugin/instruction/skill）。 |
| `state.mjs` | 设备本地状态（内存/文件原子写），只保存非敏感协调状态。 |
| `defaults.mjs` | 运行时动态加载 `../plan`、`../vault`、`../snapshot`，供宿主门面使用。 |

## 0.1.4 的 WebDAV 协议

生产入口 `createSyncCoordinator` 在选定的 WebDAV 文件夹中使用固定文件 `dshsync.seal`。一个文件夹对应一个同步空间。初次发布有条件地创建文件，后续发布以先前读取的版本为条件覆盖同一路径。`connect({})` 校验连接、口令、空间标识和 DSH 版本，本机生成的设备 ID 用于标记编辑来源。

- 已有服务器备份时，`preview()` 列出将下载、替换和从本机移除的内容。使用该预览的 `revision` 和 `confirmFirstPull: true` 调用 `apply()`，只收取所选范围，并保留撤销副本。新空间首次发布使用 `seed: true`。自动任务等待用户完成首次确认。
- `observeLocal()` 记录已采用分类的本机编辑。手动操作和 `automaticTick()` 共用合并与事务逻辑。`replica-coordinator.mjs` 管理各分类已采用的基线和待发布的编辑，`src/plan/replica.mjs` 计算编辑的因果关系、删除对旧代的影响及最终顺序。
- 一份 v2 `.seal` 内含可移植的 `snapshot.json`、对应文件与 `replica.json`。`documents.mjs` 的 `decodeSyncArchive()` 校验归档、分类范围和账本投影。已生效的修订与已发布的修订分别记录在 `syncProgress` 中，Desktop 等待重启时仍显示待应用。
- 新连接默认 `bidirectional`，间隔 3 分钟。仅跟随模式读取远端内容。首次升级还会读取同一空间的 v1 服务器修订，旧事务按原协议恢复。单文件恢复走 `import-file.mjs`，文件恢复记录独立于在线采用基线。

以下章节保留 v1 协议和各阶段的历史契约，供旧事务恢复、迁移和回归测试使用。0.1.4 的首次操作与默认值见上文。

## v1 宿主门面（M7 契约）

```js
const coordinator = await createSyncCoordinator({
  profileDir, stateDir,
  desktop: { version, hostProtocolVersion },     // 受信 rc.5 身份
  settings: { get(), update(patch) },            // M7 设备本机设置
  secrets: { passphrase(), webdav(), describe() }, // 只在设备本机；绝不进入同步快照
  mode, seed, logger,
  ports,                                          // 可选：测试/宿主注入的窄端口
});
```

方法（全部返回 JSON 可序列化、已脱敏；错误抛 `SyncError`，字段 `{code,message,details}`）：

- `status()` → `{vaultId, deviceId, connected, paired, mode, follow:{enabled,intervalMinutes}, devices:[{id,name,version,current,upgradeRequired,trusted}], upgradeFirst, version:{local,remote,comparison,equal,lowerDevice}, remote:{valid,headGeneration,invalid?:{reason,confirmationTag}}, transaction:{state:'confirmed'|'pending'|'unknown',reason,restartRequired}, lastResult, undoAvailable, restoreAvailable, baseRevisionId, code}`
- `connect({pairWith})` → 只读连接检查后写入本机 peer 记录（含认证 `dshVersion`），返回 `{vaultId,deviceId,paired,devices}`；`pairWith` 是本地保留的设备 ID 数组，必须包含本机。
- `preview({categories, expectedHeadGeneration?})` → `{status:'ready'|'conflict'|'blocked'|'noop', plan, observation:{planRevision,headGeneration,confirmationTag,...}, confirmation:{required,reasons}, localOnly, guidance}`
- `apply({revision, choices, seed, confirmFirstPull})` → `{status:'applied'|'noop'|'conflict'|'blocked'|'pending'|'unknown'|'stale-preview', undoRevision?, changed:{local,remote}, replacement, headGeneration, transaction?, schemaVersion}`
  - `seed:true` 只用于“服务器尚无快照”的首次上传；已有服务器快照的首次采用使用 `confirmFirstPull:true`（仍绑定同一 `revision` 观察）。
- `resumeFollow({key|keys})` → 释放字段级“仅本机保留”，让下一次预览/应用/自动 tick 重新跟随服务器。
- `follow({enabled, intervalMinutes})` → `{enabled, intervalMinutes, nextPollAt, mode}`；间隔与模式是独立状态。
- `followOnce()` → 显式、单次、**pull-only** 跟随（永不 publish）；不是调度入口。
- `resumeFollow` → `{status:'noop', code:'resume-follow-queued', released:[keys], localOverrides}`；未识别 ID → `blocked` `unknown-local-override`。
- `automaticTick()` / `autoSyncTick()` → 按当前配置模式执行的自动 tick：`follow-server` 只拉取；`bidirectional` 可合并/推送；绝不自动 `seed`、自动提升首次加入权威、自动 restore/repair。重复 tick 串行执行。
- `undo({revision})` → `{status:'undone'|'blocked'|'pending'|'unknown', reason?, undoRevision?}`；仅本机。
- `restore({expectedHeadGeneration, confirmationTag})` → 显式从服务器恢复；`restoreUndo({restoreRevision})` 撤销该恢复。
- `repairRemote({expectedHeadGeneration, confirmationTag})` → 仅在远端 head 明确无效时修复；`{status:'repaired'|'blocked'|'stale-preview', quarantineId?, revision?}`
- `devices()`、`clearLastResult()`、`updateSettings(patch)`、`recover()`、`dispose()`、`syncNow(options)`（preview+apply 一步）。
- 所有门面 DTO 带 `schemaVersion: 1`；`status` 暴露 `undoAvailable`/`undoRevision`、`restoreAvailable`/`restoreRevision`、`localOverrides`、`writeStrategy` 与 M5 `transaction`，均与 `lastResult` 独立。
- 分类映射导出：`CATEGORY_SETTING_KEYS = {plugins:'plugin',instructions:'instruction',skills:'skill'}` 与 `categoriesFromSettings(flags)`。
- 协调器接受的 `categories` 是 canonical 数组 `['plugin','instruction','skill']` 的子集；`[]` 表示不同步任何分类（与省略/`null` 的默认三类不同）。M7 的设备 flags 对象必须先在宿主边界用 `categoriesFromSettings(flags)` 映射成数组，M6 不接受 flags 对象。

### 预览与确认绑定

`preview` **只读**（不 PUT/不 MKCOL/不写本地状态文件）；观察令牌保存于本进程内，`apply`/`restore` 必须携带同一 `revision`/`headGeneration`/`confirmationTag`。应用前：

1. 重新读取远端 head（generation/revision/validator）与认证 peer 记录（含 `dshVersion`、完整记录摘要）；
2. 重新读取本机全量快照并比较适用域摘要；
3. 用相同模式、分类、首次加入权威重算整份计划，比较 `plan.revision`；
4. 冲突选择必须与当前冲突键集合完全一致，再按选择重建并再次要求 `ready`。

任一项变化 → `stale-preview`（`head-changed` / `peer-changed` / `local-changed` / `override-changed` / `plan-changed` / `revision-mismatch` / `choice-set-mismatch`）。

`preview.confirmation = {required, reasons, kind, firstJoin, needsInitialPublication, seedRequired, firstPullConfirmationRequired, requiredInput}`：
- `initialize-publish`（远端无快照）：`seedRequired:true`，`requiredInput:'seed'`；
- `first-join-server-authority` / `first-join-local-authority`（远端已有快照）：`firstPullConfirmationRequired:true`，`requiredInput:'confirmFirstPull'`；
- 自动 tick 永不提供上述确认。

## 内部端口（窄接口）

```js
createSyncEngine({
  plan,        // M3: buildPlan, stateDigest, createUndoRecord, undoPlan, versionIdentity, compareDshVersions
  store,       // M2 vault store: readHead, readRevision, publish, repairHead, verifyConnection
  peers,       // M2 createPeerRegistry({store,passphrase,pairedDeviceIds})
  snapshots,   // M2 packSnapshot/unpackSnapshot
  documents,   // { decode(entries), encode({items,previous,source,readBlob}) }
  desktop,     // 见下
  stateStore, deviceId, vaultId, dshVersion, passphraseProvider, now
})
```

Desktop 端口（M6 导出 `createDesktopPort({hostAdapter, captureSnapshot, projectSnapshot, roots, stageRoot, ...})`：使用 M5 `hostAdapter.transactionOptions()`/`readInventory()`/`pluginConfigs()` 与 M4 capture/projection；M7 只负责从真实 ctx 取得 Host 事实并注入，不重复实现映射。底层 `buildDesktopPort` 仍可单独使用）：
- M5 `pluginConfigs()` 按 async 调用；`readInventory().rows` 包含可解析的 disabled 行，`rowOrder` 仅启用行。
- capture 为每条 omission 给出**可信身份**：`subject`（主题）、`scope`（规范名）、`path`（稳定行 id 或配置字段）、`slot`（槽位）。Host 的原始记录（`entryId`/`name`）不进入引擎、不进入诊断、不进入快照。同步层不按 reason 猜测身份，只按 capture 写下的身份匹配：行级不确定按**稳定行 id**（键里解码出来的 id）**独占**匹配，Host 不知道 id 时才按**精确插件名**匹配，并覆盖该行的 `plugin-row:`/`plugin-config:` 键与它在 `order:rows` 里的成员资格；它不覆盖已被 capture 完整观察的 package 项。`row-id-unresolved`/`row-name-mismatch`/`slot-conflict` 命中的既有键仍然 `blocked` `local-capture-incomplete`，不把未知行当作缺席或删除。

```js
capture({ categories }) -> { items, dshVersion, omissions, absentKeys?, blobs?, source }
readBlob(ref) -> Buffer
apply({ planRevision, expectedLocalDigest, dshVersion, actions, retain, blobs }) ->
  { status: 'committed'|'restart-pending'|'activation-deferred'|'rolled-back'|'failed'|'unknown'|'rejected'|'applied', code? }
```

映射：
- 只有 `committed` 视为 applied；`restart-pending`/`activation-deferred` 保持 `pending`，`transaction.restartRequired` 报告，直到后续验证。
- `unknown`/`failed` 是**不确定副作用**：立即重读本机摘要，与计划前/计划后摘要比对；匹配计划后 → 视为已应用，匹配计划前 → 未应用，其他 → 本机被并发修改。
- 已知 `rolled-back` 明确报告 `local-apply-rolled-back`，本机保持回滚后的可用状态，不重复发布。
- `rejected`（`plan-mismatch` 等）不修改本机。

## 版本门禁

- 权威来源：M2 认证 peer 记录的 `dshVersion`（完整 SemVer，含 prerelease/build，HMAC 覆盖）。缺失/无法解析/未配对 → `blocked`（`peer-dsh-version-missing`、`dsh-version-invalid`、`peer-version-mismatch`、`peer-untrusted`）。
- 整数 `version` 是独立的记录计数器，**不参与** DSH 一致性比较。
- 全部已配对设备必须对同一完整版本；直接使用 `buildPlan` 的完整 SemVer 语义序与相等规则，`same-version-alignment` 也会暂停。
- 启动/确认/提交前都重读并比较 peer 记录摘要；head 的 `deviceId` 必须属于已配对设备。
- 升级后两端版本一致，下一次获批预览才会建立新快照（有实际变更时）；跟随模式不因升级自行发布。

## 模式、自动同步与跟随

- `bidirectional`：三方合并；同项双方修改 → `conflict`，整份计划暂停，不部分应用；选择 `local|remote|delete` 后重建计划。
- `follow-server`：只产生 `keep`/`pull`/`delete-local`，协调器断言远端零变更；被替换的原内容进入 Desktop 保留副本与 M3 undo 记录。
- 自动同步默认开启、3 分钟；可设 0/3/15/30/60；关闭只停止轮询，保留服务器版本。`automaticTick` 使用当前模式，绝不自动确认首次加入。
- 关闭分类时，两侧各自保留该分类数据；预览把被禁用分类/被排除键列入 `localOnly`。重新开启分类时按首次加入决策（不是删除）。

### 字段级“仅本机保留”与重新跟随

- 仅对上一次成功同步 **pull 覆盖** 过的 `kind:'setting'`、`category:'plugin'`（可移植插件配置）字段。
- 条件：本机当前值等于该次同步的 `previousLocal`，且远端该字段当前仍等于那次应用的值（按字段比较，不因无关远端改动而失效）。
- 命中时该键从 planner 输入中排除（不 pull/push/delete），列入 `preview.localOnly` 与 `status.localOverrides`：`{key,kind,category,label,reason:'local-override',action:'resumeFollow'}`。
- 双方都修改同一字段（包括本机“改回”）不推断胜出，仍走正常冲突；`resumeFollow` 显式释放后下一次应用才重新采用服务器值。

## 冲突、撤销、恢复与修复

- 冲突：`apply` 返回 `conflict` + 冲突键；未解决前不写本机、不写远端。
- 撤销：`createUndoRecord` 的原始对象（含 M3 `recordDigest`）原样持久化；`undo` 用**未分类过滤**的当前本机全量捕获，受影响键要么存在要么被显式验证缺席；任一受影响键有新编辑 → `newer-local-edits`，不部分撤销。仅本机，远端不变。
- 从服务器恢复：与普通跟随分离；要求预览的 `headGeneration` + `confirmationTag`，保存单独的恢复撤销记录。
- 远端修复：仅 `readHead().invalid` 时可用；要求 `confirmationTag` + `headGeneration`，重验 peer 认证/版本，使用保存的有效 revision 建立新 head，原远端对象由 M2 隔离保存并以原修订条件更新。正常 head 一律拒绝；口令失败绝不覆盖。

## 远端组合与保留

远端发布使用上一版本解码出的**全量 items** 作为底图，只替换本次计划中的远端动作结果：

- 计划外分类（关闭的分类）保持原值；
- `excluded`（`ambiguous-kind` / `ambiguous-category`）键不生成删除或覆盖，保持远端原值；
- 文件条目按路径与模式原样保留/复制；`readBlob` 优先使用本机/远端既有 blob，避免重复内容；
- 跟随模式永不组合远端条目。

## R1 可靠性改造

### 持久化 write-ahead operation（唯一写状态机）

所有会改变远端或本机的操作在效果前写入本机 `state.operation`（非凭据）：

```
{ id, kind, phase, planRevision, mode, categories, choices,
  approvedSnapshotDigest, approvedLocalDigest, approvedTransactionDigest,
  expectedAfterDigest, expectedAfterSnapshotDigest,
  remoteBefore:{generation,revision,validator,peerFingerprint},
  target:{revisionId}, committed:{generation,revision,validator},
  localActions, undo:{record,revision,blobs}, reason, transaction }
```

- phase：`prepared` → `remote-pending` → `remote-committed` → `local-pending` → `local-unknown` → 完成/回滚；在效果前持久化，崩溃后由 `recover()` 按 phase 核对，绝不重复发布。
- 有未完成 operation 时，apply/follow/automaticTick/undo/restore/restoreUndo/repair 全部 `blocked operation-pending`；automatic tick 不会覆盖 pending 状态；只有 `recover()` 能推进。
- 发布前重读 head token/generation/revision 与全部认证 peer 记录，发布后再次核对；提交后、本机应用前再核对 head/peers 与完整本机快照摘要；任何变化都保留 operation 并停止后续效果。
- `approvedSnapshotDigest` 覆盖完整 items（含文件 mode/fingerprint）与 blob 内容；Desktop adapter 在写锁前再次比较，因此“预览后本机改动”不会被 M5 重采样掩盖。M5 的 `localDigest`（四控制文件）另行作为期望摘要传入。
- 本地写入结果：只有 `committed/applied` 且应用后完整快照匹配才完成；`restart-pending`/`activation-deferred` 保持 pending；`rolled-back` 明确回滚；`unknown` 重新捕获判定；M5 `needs-attention`/`invalid-journal` 保持 unknown。
- `recover()`：已提交但本机未应用时，可从已提交修订读取 bytes 并仅执行一次本地补齐；匹配应用后快照则完成并恢复撤销记录；head 未变判定未应用；head 被其他修订取代则清除并 stale；本机又被编辑则拒绝自动覆盖。
- undo 记录持久化原始 M3 record，并额外保存被替换文件的 blob（base64）到设备本地，重启后仍可恢复旧文件字节。

### 分类重开、字段台账与快照来源迁移

- 重新启用分类会持久化 `rejoinCategories`；本次计划对该分类使用 `base:null` + `follow-server` 的服务器权威首同步（单独与普通分类计划合并），要求 `confirmFirstPull:true`（`confirmation.kind='category-rejoin'`），保留本机历史于撤销/副本，不影响同时启用的其他分类。
- 字段“仅本机保留”改用独立 `fieldOverrides` 台账（不再依赖最后一次 undo）：仅可移植 `setting`（category plugin，排除 `plugin-row:`），记录 before/after；无关远端改动/仅推送应用不会清除；`resumeFollow` 标记 released，下次计划对该字段 forced server pull（合并进计划），成功后从台账移除。
- 远端快照 `source.dshVersion` 与本地/对端完整版本不一致时，预览暴露 `migration`，需要 `confirmFirstPull:true`（`kind='snapshot-source-migration'`）后以本地 source 重建快照，避免升级后 head 仍标旧版本。

### 捕获 omissions 与安全删除

- 任何 capture omission 若可能覆盖 base/remote 中已有键（按 category/scope/path），整次同步 `blocked local-capture-incomplete`，绝不把未观察项当作缺席删除；undo 仅对确认缺席的受影响键生成 `absentKeys`，覆盖到 omission 的键拒绝撤销。
- capture omission 在同步层归一化成带**主题**的记录，主题决定它能遮住什么：`global`（`category:'global'`、截断、work-limit、私有边界不可用）遮住全部；`none`（device-local/secret/protected/row-excluded/self-package）什么都不遮；`file` 只遮该 root 下的文件；`package` 遮住该 package（按**精确规范名或精确槽位**匹配）、该插件的行与配置、以及它在 `order:bundles` 里的成员资格；`row` 遮住该行（按**解码后的稳定行 id** 独占匹配，Host 不知道 id 时才按精确插件名）、该行的配置、以及它在 `order:rows` 里的成员资格（没有 id 时通过同插件的行记录解析）；`config` 只遮该插件的配置，绝不遮启用行。
- 归一化的顺序：**global 哨兵优先**（任何更窄的规则都不能收窄它），然后是不遮盖的 reason，然后是 capture 写下的主题；**不认识的主题按 `global` 处理**（fail closed）；旧形状（没有主题）的记录按 reason 归类，身份仍取自它写下的 `scope`/`path`。
- 归一化同时去掉重复：同一条覆盖只保留一份（显式分类的记录优先于旧形状的记录），`global` 哨兵不会被行级记录吞掉，不同的行 id 与不同的配置字段各自保留；边界直接收到的旧记录也会被归一化。
- 预览的公开诊断只暴露 `category`/`scope`/`reason`/`subject`，其中 `scope` 只接受**合法插件标识**（M4 认可的包名）；Host 的路径、entry id 等原始字节既不进入归一化记录，也不会出现在诊断里，嵌套的 `capture.snapshot.omissions` 也在边界被换成净化后的副本。
- 插件键的解析只有一处（`src/sync/omissions.mjs` 的 `parsePluginKey`），与 M4 restore 的分隔符一致：插件名在**第二个** `#` 之前结束，因此配置字段本身可以包含 `#`。
- 远端组合保留未选分类、ambiguous 键与本地未观察项；文件写入只包含实际变更项，携带 M4 `contentDigest/mode`，blob Map 交给 M5；删除以 `files.deletes` 精确路径/root/category/expectedContentDigest 传递，M5 5ae7e07 已提供 `planPortableDeletes`。

### M5 / M10 契约

- Desktop 请求包含 `planRevision`、`expectedLocalDigest`（M5 四文件摘要）、`approvedLocalDigest`、`approvedSnapshotDigest`、`affected[{key,kind,action,beforeFingerprint,afterFingerprint}]`、`packages`、`rows{rows,changes,applied,blocked}`、`order{bundles,rows}`、`files{writes,blobs,deletes}`、`approvals`、`target{roots,installed,localMappings,rows}`。效果前调用 `desktop.recover()`；M5 journal pending 时禁止新写入。
- M10：`readHead().revisionToken`（`digest:<sha256>`）与 `readPeer().etag` 是内容绑定 validator；协调层从不解析/拼接原始弱 ETag；prequalification 预览只读，`qualifyWriteStrategy()` 只在 `connect`/首次实际写入；facade 缓存已限定策略的 store，预览/应用复用同一对象；token 命名空间变化在效果前重读并拒绝 stale，不自动切换。

## R2 可靠性补充（reviewer-b）

- **文件 affected 必须是字节身份**：文件项传 `affected[{before:{digest,mode}|{absent:true}, after:{...}}]`，同时保留 raw contentDigest 供 M5 delete 使用；不再把 M4 语义 fingerprint 当文件 CAS。
- **canonical snapshot proof**：`approvedSnapshotDigest/expectedAfterSnapshotDigest` 只覆盖最终 items 及其**可达** blob 的内容哈希，不并入已删除/无关 blob；apply、restore、undo、recovery 使用同一函数。
- **完整 WAL**：remote candidate `revisionId/sealedDigest` 在发布/head CAS 前持久化；undo/restore/restoreUndo 在 Desktop 应用前也创建 operation（localActions、approved/expected digests、restoreRecord）；失败后 recovery 可只补一次本机效果。
- **串行化**：facade 的 connect/preview/apply/auto/undo/restore/status 全部过同一串行队列；engine 自身 exclusive；automatic summary 重新读取状态，不覆盖 pending。
- **恢复门禁**：recover 先读 head、全部认证 peer、running identity；peer/head/committed revision 变化即 blocked；应用前比较 approved snapshot 与 relevant before-images；M5 restart-pending/needs-attention 保持 pending/unknown。
- **M5 最终效果契约**：`affected` 文件 before/after、`rows.applied`/`rows.unset`、包 `remove`、M4 `projected.orders`（`effective` + `managedSlots`）、`target.protected*`；setting 删除走 unset，package 删除走 remove；row/order 删除仍拒绝 unsupported。
- **repair**：必须同时验证 running DSH 版本与全部认证 peer 版本，写前再读 peer；M2 实际 generation 从结果返回；unknown 以 target revision 恢复；head-too-large/unsupported 不可修复。
- **omission**：global/truncation 阻断整次 map；文件按 category+root+path/subtree，plugin/row 按 slot/name 匹配；device-local/secret/protected omission 不当作删除证据。
- **noop 与来源迁移**：首次采用/分类重开确认先于 noop base 变更；established automatic noop 推进 base；source migration 只允许 bidirectional，follower 永不 publish。
- **状态安全**：损坏 JSON 或非法 operation 抛 `StateError`，不当作 fresh；undo blob 保留上限 64MB；adapter 不跨 capture 缓存全部 blob。
- **harness**：M4/M5 通过固定 SHA 校验，缺失/不匹配 exit 2；每次在 `HARNESS_DIR` 下用 `mktemp -d` 子目录并只清理该子目录。

## R3 补充（reviewer-c）

- **统一字节证明**：engine 与 adapter 都用 code-unit item 顺序；canonical proof 只覆盖最终 items 及其可达、已验证 digest/mode 的 blob + `approvedSourceRoots` 覆盖；真实 M4 mixed-case capture→M6→M5 通过。
- **M4 顺序投影**：只消费 `orders.*.present/managedSlots/managedIds/effective`；未请求的 rows 维度不传给 M5；protected target facts（installed slot/canonical、protectedRowIds/protectedPackages/bundleOrder/rowOrder）传入。
- **效果 scope**：文件 write/delete、rows.unset、package remove 和 managed order 通过 Desktop 投影转换为 M5 请求。混合计划发布远端前会执行只读投影预检，拒绝无法表达的本地效果；纯行顺序重排以 `unsupported-effect` 拒绝。- **WAL/recovery**：repair 在 `prepareHeadRepair` 前持久化 original/candidate bytes/generation/digest；recovery 比较运行中 DSH 版本、全部认证 peer、committed/observed head generation/revision/token/raw digest；pull-only 失败不会被后续新 head replay；undo/restoreUndo 仅需 local proof 时可离线完成。
- **no-op**：所有 no-op（首次采用、established、分类重开）走同一 apply reducer；确认先于 base 变更；automatic noop 只采用已验证预览的 generation，head 变化即 stale。
- **completion delta**：operation 记录本次实际完成 rejoin/release；completion 与 recovery 共用 reducer，保留其他义务；恢复同时更新 field ledger；显式 restore 忽略 override 采用服务器值。
- **undo omissions**：affected-key 结构化 proof；无关 omission 不再阻断 undo。
- **damaged revision repair**：M10 `prepareHeadRepair/readRevisionStatus/repairHead({attempt})` 优先；legacy M2 以兼容 publish fallback；仅 missing/hash-mismatch 有确认 tag，forbidden/auth/network/too-large/malformed 分开；原 head 内容保留不覆盖。
- **connection identity**：connect 在用户效果路径先 `ensureNamespace()` 再 verify/register（preview/status 不写）；`vaultId` 使用显式值（如 `default`），缺省由规范化 baseUrl+username 派生；state 绑定 opaque `connectionId`（base+user+vault），变化时无 pending 清空 base/undo/preview，pending 则拒绝。
- **状态边界**：state 读前 stat 限额、写前序列化限额；WAL phase-specific 字段校验；JSON null 拒绝；retained blobs 完整性；repair DTO 不含 raw validator/revisionToken。

## R4 补充（reviewer-d）

- landed publish：恢复先用 candidate revision 识别实际落地，再验 generation/validator/raw/peer/running version；未知初始发布不再被旧 remoteBefore fence 卡死。
- repair：prepared M10 candidate（bytes/generation/digest/original/observedHead）在效果前持久化，恢复按实际 head bytes/generation 判定 exact-landed/unchanged-original/superseded；legacy M2 fallback 的原始 head bytes 进入本地 bounded quarantine；invalid-head 与 damaged-revision 均走 WAL。
- CAS：raw head digest 与 opaque validator 独立绑定，raw 变化即 stale；仅已限定策略下 raw 相同的 token 转换可放行；实际 guard 持久化后再 dispatch；post-commit 用完整 head identity 核对。
- Desktop scope：order 只发实际变更维度；row/order 删除在 preview 和执行器统一拒绝；不再出现 preview ready、executor blocked 的不一致。
- no-op：automatic no-op 走 apply 的完整 observation/confirmation/base reducer；不直接读取/写入 pre-preview state。
- completion：normal/recovered 共用一个 transition，精确消费 releasedKeys/rejoinCategories 并更新 ledger；本地 undo 用 retained blobs 可在远端不可用时恢复。
- connection：所有 facade 端口产生 connectionId；connect 在 namespace/register 前绑定/校验 pending；vaultId 显式或稳定派生并持久化。
- 验证：harness 精确归档 M4 33d717e、M5 R8 bcac71b、M10 f727960；109/109；直接运行 81 total / 12 pass / 69 skip。

## 正确性边界（必须明确）

- 协调层不直接使用 HTTP `If-Match`，也不构造/比较原始弱 ETag。head 的 `revisionToken`（M10：`etag:<strong-etag>` 或 `digest:<sha256>`）优先作为不透明 validator；只有弱 ETag 且无 token → `blocked` `weak-etag`。
- M10 写入策略资格化 `store.qualifyWriteStrategy()` 只在 `connect` 或首次实际写入前调用；纯 `preview`/`status` 绝不触发，也不在操作中途切换策略。
- 版本登记与 head 发布**不是**一个原子跨资源条件：本实现的保证是“效果前立即重验已配对设备身份/完整版本/记录摘要 + head 语义 generation/validator 的 CAS + 效果后仍可检测并发变化”。它不能声称 head ETag 本身验证了设备版本；并发升级在写入后仍可能被检测为需要重新预览，而不是被原子阻止。
- 不确定写入不盲目重试：保留 pending（attempted revision、写入前 head 观察、计划摘要），`recover()` 只做核对/清理，下一次发布必须来自新的获批预览。
- 状态与错误输出只含脱敏摘要：无原始配置值、无 blob、无 DAV URL、无 ETag/凭据；计划项值与引用以 `[redacted]`/`[blob-ref]` 表示。

## R13 补充（reviewer-h）

- **完成范围**：每个持久化操作记录自己的 `categories` 与 `excludedKeys`。已验证同步、无变更、恢复与恢复重放共用同一个完成器，只把本次实际采用的分类记为共同历史；撤销与撤销恢复不推进远端基线。
- **写入证明**：apply、restore、两种撤销及其恢复重放发送同一组证明字段（`approvedSnapshotDigest`、`approvedLocalDigest`、`expectedAfterSnapshotDigest`），并在挂起前保存 M5 日志身份。
- **发布前检查**：需要发布远端的计划先调用 Desktop 的只读预检；预检复用真实 M4 投影并调用 M5 自身的 `preflight`，被拒时远端不推进。
- **恢复观察**：恢复前比较同一份完整 head 观察（revision、generation、validator、raw digest）；落地候选必须可读、可解密、可解码。
- **绑定时机**：连接绑定随通过口令与版本门禁的操作一起提交；口令错误、版本不一致或 peer 不可信时状态文件保持字节不变。
- **重绑定**：显式连接到新 vault 时清空包括分类历史在内的连接所属状态。

## R14 补充（reviewer-i）

- **恢复凭据**：本机效果已生效的判定共用同一份证明：本机完成后摘要匹配、原修订可读可解密可解码、Desktop 给出本次操作的可信回执且其原始状态与当前控制映像一致。指针稳定与指针变动两条路径都走这份证明，指针变动不能跳过回执。日志不可读按未知处理，保留待恢复记录。
- **效果范围**：交给 M5 的行效果按已批准的行与叶字段构造；只批准文件时显式传空行集合；范围外的投影拒绝不阻断本次效果。
- **拒绝无写**：口令或版本门禁拒绝没有走到计划，因此不写状态文件；返回值仍带诊断信息。

## R15 补充（reviewer-j）

- **三类完成路径**：纯远端发布只凭已认证的原修订完成；普通桌面提交凭已提交事务身份与本机语义快照完成；绑定延迟事务仍必须由 M5 收据证明，raw after-image 门禁不变。指针变动不能跳过延迟事务的收据要求。
- **插件行键**：行停用与叶字段按 M4 键契约解析，交给 M5 的行效果与 `rows.unset` 只包含已批准的键。
- **发布观察**：普通成功发布从同一次完整 head 读取取得 revision、generation、validator 与 raw digest。

## R16 补充（reviewer-k）

- **写入身份**：apply、重放、restore、undo、restoreUndo 共用一份写入身份协议。成功时只记录 writer 返回的本次事务 ID；回执丢失时只接纳能归属本次调用的证据：挂起日志必须带本次 plan revision（缺失即不认领），或已提交记录必须与写入前观测到的提交不同。写入前状态不可观测（读取失败、`invalidJournal`、无 `status()`）时证明不了归属，一律保持不绑定。延迟事务仍由 M5 收据与其 raw after-image 证明。
- **纯远端恢复**：纯远端发布凭已认证的原修订完成，不读取也不改写本机字节；指针稳定或推进都把已发布的原修订记为共同基线。
- **不误认旧提交**：调用前已存在的提交不会被记作本次写入；调用前状态读不到时同样不认领。

## R18 补充（reviewer-l）

- **纯远端分类器**：只有三种证据证明一次发布已落地 —— 本次成功发布记录的**完整四字段** committed 观察（缺 generation/validator/rawDigest 的兼容记录不算）、当前指针正是该修订、当前指针的 `parent` 正是该修订（可核验后代）。修订体或历史记录本身**不是**落地证据：vault 先 PUT 修订、后提交指针，已上传的不可变修订可以与指针无关。指针明确无关（没有指针、根指针、建在尝试前旧指针上的新指针）判为未落地；其余一律 unknown，保留操作待核对。兼容状态仍可加载。
- **纯远端结案不读本机**：结案发生在任何 `captureLocal` 与 Desktop 调用之前，因此本机后续编辑或本机捕获暂不可用都不改变结果；共同基线取原始已发布修订，范围取本次操作自己的分类。推进共同基线前必须真正读回并解密该修订：修订暂不可读或口令错误时保持待核对，基线不动。
- **挂起事务不算完成**：writer 回复丢失时，命中本次事务身份（未绑定时按本次 plan revision）的挂起 Desktop 日志一律保持 pending；同一次调用与恢复重放共用这一条规则，不推进基线、不暴露 undo。Desktop 状态读不到或日志无效时**不能**当作「没有挂起事务」：这种情况同样保持 pending 并保留已绑定身份，等可信的当次 M5 提交或收据证明后再结案。
- **判定顺序**：不查历史就能判定的情况优先 —— 指针正是该修订、指针的 `parent` 正是该修订、根指针、以及已知 pre-attempt 指针的直接后继（证明本次条件写已被取代）。之后才做针对性的祖先搜索。兼容观察与指针冲突、或所需中间记录缺失时保留待核对。
- **多级已提交祖先**：纯远端发布的落地证据包括「从本次读到的当前指针出发、沿 `parent` 回溯的已提交指针链中出现原修订」。搜索**以目标为参数**：从当前指针出发只走中间已提交头的历史记录，某个中间头的 `parent` 命中目标时立即成功，因此目标自身的历史记录与更旧的祖先都不再需要。链长有界，每一环必须是唯一命中的已提交历史记录；中间记录缺失、歧义、成环或越界即不可证明，保持待核对。孤立修订体或链外历史记录不参与证明。只带修订 ID 的兼容观察走同一条证据路径。
- **每次调用的身份**：M6 在写前把一次调用标识持久化进 WAL，并把它随请求传给 Desktop。Desktop 日志因此带的是「已批准预览 plan 修订 + 本次调用标识」，而不是只有 plan 修订 —— 只有 plan 修订时，同一计划的另一次独立调用无法被区分。M5 的 `planRevision` 是不透明字符串，这条路径不需要改动 M5。M6 自己的 WAL 与返回值仍保留已批准的预览 plan 修订。
- **原批准 raw before-image**：补绑定必须先用 WAL 的 `approvedTransactionDigest` 核对日志的 `rawBeforeDigest`；写的是另一份本机控制镜像的日志不属于本次调用，即使语义摘要相同。
- **共享的归属状态**：所有恢复入口统一按四种 Desktop 状态判断 —— `matched-journal`（本次调用的挂起日志）、`unmatched-journal`（存在不属于本次调用的活动日志）、`absent`（没有挂起日志）、`unobservable`（状态读不到）。不匹配的活动日志与不可观测状态一律不产生完成、不推进共同基线、不暴露撤销。
- **普通证明入口自己核对承载它的那份状态**：`correlatedCommitProof` 在消费证明之前，用**承载该证明的那一份** status 对象排除活动、失效或不可观测的日志；检查与读取之间没有第二次 status 读取。调用方已经观察到的归属状态也一并传下去，由同一个入口统一裁决，控制方不再另做一次读取。
- **否定结案也要看当次完成证据**：报告「本机未应用」之前，先取 Desktop 观察（顺序在前），再读回本机镜像（顺序在后）。观察里若有任何当次完成的证据 —— 已提交的事务 ID 或指名本次调用 wire 身份的普通证明（**即使它无法验证或自相矛盾**）—— 就不能报告未应用：保留待核对记录，或用完整的 after-image 证明确认落地。两次读取之间才落地的效果由后一次镜像读回发现。确实从未开始的写入仍按原路径清理。
- **成功 CAS 的回复拥有它的身份**：成功的条件写回复里的 revision、generation 与**按写入模式而定**的校验值（强 ETag 模式用 head 指针的强 ETag，锁模式用 Vault 的便携摘要 token）一起定义这次提交的表示；它在**第一次回读之前**就持久化进 WAL。第一次回读必须与它一致，回读的 raw 摘要取自同一份匹配观察。同一修订号的**修复**（不同 generation/表示）或已推进的指针都不得被记作本次提交的表示，否则会在旧批准下执行本机写入。
- **被拒绝的表示不会被重新认领**：重建协调器后，恢复要按**存下来的身份**来认领同一候选修订，只有匹配的观察才能被采纳并填入 committed 的 raw 摘要；表示不符就保持围栏：不重新分类为已批准的指针，不重启过期的本机写入，重复重启多少次都如此。
  记录若**既没有**存下的成功身份、**也没有**完整的 committed 观察（旧版本记录只记得自己拒绝过这个表示），它同样保留围栏；只有带着完整 committed 观察的老记录仍按原路径结案。
- **写入模式决定校验值**：Vault 暴露实际使用的 `writeStrategy`，成功 CAS 时一并捕获并随观察持久化。首次回读与所有恢复路径共用同一条匹配规则：**lock 模式**用指针字节的内容 token（服务器顺带给出的强 ETag 可能只随元数据变化，不能据此判定），**strong 模式**按合同精确比较强 ETag。不用 ETag 的外观猜模式，也不改 Vault。
- **已发布候选是证据**：成功 CAS 之后，任何畸形或不可读的指针读回都**不能**抹掉候选与身份 —— 它们留在待核对记录里，显式修复路径也能带着它们运行；精确恢复原指针后，记录仍能结案一次。
- **结果未知也不放行旧 writer（即时与重启共用同一边界）**：真正未知的条件写（回复丢失、读回失败）没有成功身份。即时 `apply` 的回读与重启后的 `recover` 用同一个 `classifyUncorrelatedPublication` 判定，不留各自的回退。对**纯远端发布**，本机效果确证未发生时（本机镜像仍是批准前镜像，Desktop 既没有活动日志也没有指名本次调用的完成记录，且当前指针正是本次候选、修订可读可解密）可以只读结案。对**混合操作**，同一组证明只够做一次只读 re-preview 终态：记录 `publication-unresolved` 审计、只清活动围栏、**绝不写 `op.committed`、绝不调用本机 writer 或重新发布**、base/undo 不动、返回 `stale-preview`。绝不从修订号重建身份，也不在旧拒绝记录上重放旧批准。
- **证据暂不可用 ≠ 表示被拒绝**：候选修订体暂时 503、Desktop 状态或本机摘要读不到时，记录保持 pending 并**保留原来的 reason 与身份**；同一判定在稍后读到证据时继续，不把临时故障改写成 `head-representation-changed`。只有真正观察到的、与发布身份不符的表示才进入那个硬拒绝。
- **第一次回读就是失败也不是「从未发布」**：真正未知的条件写之后，回读抛错、返回畸形指针都只说明证据暂不可用。记录保留候选、WAL 与原 reason（例如 `head-invalid`），后续真实读取走同一只读 re-preview 判定，或者由显式修复按既有校验接管；绝不因一次解析/读取失败就清空记录。
- **未知混合发布遗留一个持久的新批准门（范围只增不减）**：混合终态在 state 里留下有界 `freshApproval`（带唯一 `id` 与**最小相关分类范围**），跨重建保留。分类范围取自原未决操作**尚未落地的本机效果**（动作的 item/previousLocal category），取不到时退回计划分类；**历史门没有分类证据时按全量 `instruction/plugin/skill` 保守处理**。**建立新门时与旧门仍需要的分类取并集**，并轮换 gate id、作废旧进程内的授权——无论即时终态还是重启恢复、无论重复多少次部分批准，未批准的分类都只能累积、不能缩小。**授权本身只存在进程内**：显式 `preview()` 不写 `coordinator.json`、不改远端或本机目标，只把 gate id、新生成的 plan revision 与本次 preview 输入记进内存；`ready`、`noop` 与 **`conflict`** 预览都可以授权（冲突选择仍在 `apply` 提交）。`automaticTick`、`followOnce` 等定时/跟随路径只读或等待，绝不消费它；显式 `apply()` 必须用同一个 gate id、同一个新 revision 与同一组输入，选择集由既有的重算与 `choice-set-mismatch` 校验（缺失、过期、不完整都拒绝）。**部分分类**的显式 `apply`/`noop` 只在自己的范围内成功，**不清除**未批准的原分类；门只在一次显式成功的**全范围覆盖**结果（`applied`、`noop`，含迁移）与完成/base/undo **同一次落盘**中清除。撤销、恢复与已知成功的正常路径不受影响。
- **确认成功的发布不会被说成「从未写入」**：记录里若有成功条件写的身份（或完整的已提交观察），指针回到发布前的表示意味着**发布后被替代**，按 `published-superseded` 留下审计结果，而不是 `write-not-applied`。
- **重放前再核对一次所有权**：本机写入重放之前，记录里那次发布的 raw 摘要必须与当前指针字节一致，且**按实际写入模式**的校验值必须成立（lock 用内容 token，strong 用强 ETag）。指针不再代表那次提交就不重放。
- **显式修复可以接管未决发布，但必须先核对前像**：只有当旧发布的**新鲜 raw 与语义 before-image 都仍等于批准值**，且 Desktop 无活动日志、也无指名该调用的完成记录时，显式修复才能接管它的记录。旧发布的成功身份与已观察到的 committed 证据写进修复操作，并另存为有界的 `state.supersededPublication` —— 修复成功清掉 `state.operation` 后，这份审计仍然保留。任何一项本机前像漂移都按 `operation-pending` 围栏拒绝修复，旧证据与围栏都保留。
这条规则在**消费凭据的那一处**生效，而不是在各个调用点各写一遍：证明与回执都从同一份 status 对象读出，检查与读取之间没有第二次 status 读取，所以在两次读取之间出现的事务无法溜过去。稳定指针、推进后的指针，以及 guarded recovery 之后的回执读取都遵守同一条规则。
- **peer 指纹围栏只挡重放**：peer 指纹变化围栏防的是「对着已经变化的 peer 重放计划」。本机效果**已经落地且仍可证明**（普通证明的 raw/semantic/调用标识三项证明都成立）时，双端已认证且版本一致即可**只读结案**：不重放 writer、不重新发布、不调用带身份的恢复。单端升级仍然阻断，配对认证与旧计划重放的阻断不变。
- **只读结案先过远端证据门**：peer 对齐后的只读结案是混合操作唯一可能推进共同基线的路径，因此它先跑正常的远端证据门：当前指针正是本次发布的候选修订时，必须与持久记录的 generation、validator、原始摘要**完全一致**（表示变了就 fail closed）；指针确实前进时只认已支持的合法推进证据（已验证的直接后继或已验证的已提交祖先）；其余（未知或无法判定）一律 fail closed。**可解密的不可变修订体不能代替指针校验** —— 它不说明指针现在代表什么。
- **未知完成需要归属证据**：丢失回执后，普通提交不能只凭「`lastCommitted` 的事务 ID 变了」或「当前内容相等」结案 —— 那只说明有事务出现。可接受的证据是本次 writer 直接返回的事务 ID，或 M13 的 `status().lastCommitted.proof`（可关联的 wire plan 修订、已批准语义、raw before 与 raw after）。没有证据就保持待核对。
- **普通证明必须读回当前控制镜像**：proof 里的 raw after 是那笔提交当时产生的镜像，消费方必须自己读回**当前**的控制镜像并与它相等才通过。`localDigest` 缺失、抛错、返回空或无效值、返回陈旧值，一律保持待确认。
- **旧版未绑定记录**：没有调用标识的旧记录不能按裸 plan 修订回退绑定独立日志；已绑定的旧记录仍按原路径结案。普通证明也遵守同一边界：证明必须指名本次调用 —— 带调用标识的记录由它的**持久 wire 身份**（`<已批准 plan 修订>#<调用标识>`）指名，没有调用标识的旧记录只能由它**已经绑定的那笔事务**指名。裸 plan 修订与相同镜像不足以建立归属：同计划的另一次独立调用无法与之区分，因此无调用标识且未绑定的旧记录不会认领任何普通提交，只保持待核对。
- **预绑定普通提交的证据边界**：操作已经持有一次 Desktop 提交的身份时，结案仍然要看证据，而不是只看 ID 相同。带**每次调用标识**的记录在 Desktop 报告 `lastCommitted.proof` 时一律由该证明裁决 —— 证明为 verified 才能通过，unverified、无法关联或读回当前控制镜像不匹配时保持待核对，绝不退化为「ID 相同即完成」。没有 proof 可查时（真正的旧记录，或写该提交的 Desktop 早于证明协议），记录保持它自己的身份与 raw 镜像门禁：要么有可读的当前控制镜像并与之相等，要么是无调用标识的旧记录且其历史前像等于本次批准的前像。镜像读不到或与记录不符时一律保持待核对，不得回退到历史前像。
- **旧记录不被现代协议改判**：无调用标识的旧记录在 Desktop **不报告** proof 时，只按它被绑定时的原身份与原镜像门禁结案，不会被现代证明重新判定，也不会因此被铸造出新证明；但 Desktop 一旦为该提交报告了 proof，就由该 proof 裁决 —— unverified 或结构无效的 proof 不得回退到历史证据。
- **proof 的 raw before 必须严格相等**：普通 proof 的 raw before 是那笔事务当时的前像，消费方要求它与本次 WAL 批准的前像都是合法摘要且完全相等。任一侧缺失或不是合法摘要一律 `desktop-commit-unproven`，两者不同则 `desktop-before-image-unverified`，都不结案。
- **存在但不可用的 proof 不是「没有 proof」**：`lastCommitted.proof` 一旦出现就由它裁决，为 null、类型不对或字段缺失时一律 `desktop-commit-unproven`，绝不落到「本次 writer 直接返回的事务 ID」这条通行分支。只有 Desktop 完全没有这个字段（旧协议）才允许该分支。
- **旧 WAL 重放是一次新调用**：旧记录没有每次调用的标识，重放会退回到裸的已批准 plan 修订，任何同计划的独立调用都能用它冒充本次写入。因此重放前先持久化一次新的调用标识并清掉旧绑定（事务 ID、来源、raw after），使重放成为一次可由现代普通证明关联的调用；重放丢回执时也就有可关联的证据。
- **带 WAL 的恢复只做有身份的 M5 恢复**：`desktop.recover` 只在存在经精确校验并持久化绑定的日志时才调用，且必带 `expectedTransaction`；读到空日志时不做无身份调用，改走只读验证或受 before-image 保护的重放。
- **真实 M5 激活后的结案**：writer 回复丢失且 Desktop 状态读不到时，操作保持 pending 并保留已绑定身份。状态恢复后，普通 offline packaged 激活用该次提交身份、可靠 raw after-image 与预批准摘要正向证明；真正需要 M5 回执的 live deferred replay 仍严格要求回执与 raw mismatch 门禁。身份未知的 WAL 只从满足当次语义、审批、版本、方向、身份信息与计划的真实日志补绑定，先只读校验、持久化绑定，再交给 M5 的 guarded recover。
- **版本升级后的纯远端结案**：peer 指纹比较是「重放旧计划效果」的围栏，而纯远端结案不执行任何本机写入，所以它在指纹比较之前按持久化提交证据与修订读回结案。认证配对身份与两端完整版本一致性检查仍然保留：版本不一致照样阻断；仍需写入或本机应用的路径继续使用原审批围栏。
- **本机撤销离线可恢复**：undo 与 restoreUndo 不改变服务器，完成证明只用可信本机 after-image 与已提交事务身份，不读取远端修订，也不启动远端指针与 peer 读取；共同基线保持不变。

## 测试

```bash
# 依赖合入 main 后（M2/M4 已存在）
node --test test/sync/*.test.mjs

# 在缺少依赖模块的历史检出中运行隔离测试
test/sync/harness.sh
```

worktree 内若缺 `src/vault` / `src/snapshot`，集成测试会以明确原因 skip，不会伪装通过；`harness.sh` 给出真实 GREEN。`test/sync/desktop-port.test.mjs` 不依赖上游，可在 worktree 直接运行。

## 尚未完成 / 需上游落地

- 真实 Desktop 挂载：M6 已提供 `createDesktopPort`/`buildDesktopPort` glue；仍需要 M7 从真实 ctx 取得 M5 `hostAdapter` 与 M4 模块并注入。未注入时同步操作返回 `blocked` `desktop-unavailable`，不把未接入路径标记为已实现。
- M5 事务暴露 `localDigest()` 时，协调层用它作为 `expectedLocalDigest`；否则回退到 M3 scoped digest。
- 隔离测试使用固定的 M4、M5 和 M10 修订，具体版本见 `test/sync/harness.sh`。
- M4 分类和顺序键由适配器映射；协调层按每个键的 kind 和 category 处理。
