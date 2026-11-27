# DSHSYNC plan engine (`src/plan`)

纯逻辑同步计划器：只做“预览/决策/撤销保护”，不读文件、不访问网络、不读时钟、不写任何状态。
输入、输出都是 JSON 可序列化值；Node ESM `.mjs`，仅依赖 Node 标准库。

上层（M6 协调层 / M7 UI）负责水合、安装、WebDAV 读写和把用户选择传回本模块。

## 公开入口

```js
import {
  buildPlan, preview,                 // preview 是 buildPlan 的别名
  createUndoRecord, undoPlan,
  compareDshVersions, parseDshVersion, versionIdentity,
  stateDigest,
  MODES, CONFLICT_CHOICES, FIRST_JOIN_AUTHORITIES,
  PlanInputError,
} from './src/plan/index.mjs';
```

`buildPlan` / `preview` 是纯函数：相同输入产生完全相同输出（含 `revision`），不修改入参。

## 项（Item）

```js
{ key, kind, value?, fingerprint?, ref?, category?, ...metadata }
```

- `key`：跨设备稳定的逻辑键，例如 `plugin:<name>`、`setting:<plugin>#<path>`、`file:<logical-path>`、`order:enabled-plugins`。
- `kind`：`plugin | setting | file | order | ...`，由上层定义。**同一逻辑键的 `kind` 必须在所有侧保持不变**；同键不同 `kind` 会让该键从所有侧排除（`excluded` 中 `reason:'ambiguous-kind'`），绝不当作删除或迁移。
- `value`：内联 JSON 值（配置、插件版本/来源、有序启用数组）。数组按 JSON 持久化语义处理：稀疏槽和 `undefined` 元素都视为 `null`（`Array(1)` 等价 `[null]`，不等价 `[]`）。
- `fingerprint`：内容指纹（如 `sha256:...`）。文件项用它做相等判断。
- `ref`：上层水合用的内容引用（如 `blob:sha256:...`）。**不参与相等判断**，计划原样输出给上层。
- `category`：可选同步分类；缺省等于 `kind`。分类开关由上层投影成 `categories` 参数。
- 其他元数据（`updatedAt`、`device` 等）**不参与相等判断和先后仲裁**。

相等身份 = `kind` + (`fingerprint` 存在时取指纹，否则取规范化 `value`)。因此：

- 同一内容不同 `ref` → 相等；
- 同一内容不同时间戳/设备元数据 → 相等，绝不按时间覆盖；
- 数组值保持元素顺序，所以启用顺序变化会被识别。

**缺席即删除。** 一侧数组中没有该 `key`，表示该侧认为该项不存在；不要用 `value: null` 代替缺席。

## `buildPlan(input)`

```js
buildPlan({
  mode = 'bidirectional',       // 'bidirectional' | 'follow-server'
  base = null,                  // 上次成功同步的共同状态：Item[] | null。null/省略 = 首次加入
  local,                        // 必需，Item[]：本机当前适用域项
  remote,                       // Item[] = 服务器已有快照（可为空数组）；null/省略 = 服务器尚无快照
  versions: { local, remote },  // 必需，两端 DSH 版本字符串
  choices = [],                 // [{ key, choice: 'local' | 'remote' | 'delete' }]
  categories,                   // 可选 string[]：启用的同步分类；省略 = 全部
  firstJoinAuthority = 'server',// 首次加入且有服务器快照时：'server' | 'local'
})
```

### 输出

```js
{
  mode, status,                 // 'ready' | 'conflict' | 'blocked' | 'noop'
  firstJoin, firstJoinAuthority,
  categories,                   // 规范化后的分类数组或 null
  version: { local, remote, localIdentity, remoteIdentity,
             comparison, equal, lowerDevice },  // lowerDevice: 'local' | 'remote' | null
  guidance,                     // null 或 { code, device, message, ... }
  digests: { base, local, remote },  // 各侧单独观察的适用域摘要；null 表示该侧不存在。不能单独重建跨侧联合排除
  items: [{
    key, kind, action,
    item,                       // 动作后应存在的项；删除为 null
    previousLocal, previousRemote,  // 执行前两侧观察值（本地副本/预览用）
    overwritesLocal, overwritesRemote,
    resolution?                 // 冲突被选择解决时的 'local' | 'remote' | 'delete'
  }],
  sides: { local: [...], remote: [...] },  // 分别给 UI 的本机/远端变更
  conflicts: [{ key, kind, reason, base, local, remote, choices }],
  resolved,
  excluded: [{ key, reason: 'ambiguous-kind', kinds: [...] }
           | { key, reason: 'ambiguous-category', categories: [...] }],
  summary,
  revision,                     // sha256:...，绑定动作、冲突、版本、摘要与两侧状态
}
```

动作 `action`：

| action | 含义 |
| --- | --- |
| `keep` | 两侧已经一致/都已删除，无需动作 |
| `pull` | 把 `item` 写到本机 |
| `push` | 把 `item` 写到远端 |
| `delete-local` | 从本机删除该键 |
| `delete-remote` | 从远端删除该键 |
| `delete-both` | 两侧都删除 |
| `conflict` | 未解决冲突；`item` 为 null |

**只有 `status === 'ready'` 才能应用。** `conflict` 表示整份计划暂停，不得部分应用；`blocked` / `noop` 也不产生写入。

## 合并规则（双向，base 存在）

逐项 three-way，无时钟仲裁：

| base | local | remote | 结果 |
| --- | --- | --- | --- |
| 任意 | 两侧相等 | 两侧相等 | `keep` |
| 有 | 改了 | 等于 base | `push` |
| 有 | 等于 base | 改了 | `pull` |
| 有 | 都改了且不同 | 都改了且不同 | `conflict`（`same-item`；`order` 类为 `order-changed`） |
| 无 | 新增 | 新增且不同 | `conflict`（`add-add`） |
| 有 | 删除 | 改了 | `conflict`（`delete-vs-edit`） |
| 有 | 改了 | 删除 | `conflict`（`edit-vs-delete`） |
| 有 | 删除 | 等于 base | `delete-local` |
| 有 | 等于 base | 删除 | `delete-remote` |
| 有 | 两侧都删除 | 两侧都删除 | `keep`（缺席） |

冲突可选择 `local` / `remote` / `delete`，分别生成 push/delete-remote、pull/delete-local 或 delete-both。选择进入 `revision`；未选择则保持 `status:'conflict'`。

## 首次加入与跟随

- **有服务器快照**（`local`/`remote` 均为数组，`base` 为 null）：默认服务器权威。本机收敛到服务器；本地独有项 `delete-local`，被替换/删除的本机内容在 `previousLocal` 中交给上层保留本地副本。**默认不把本地独有项推到服务器。**
- **服务器尚无快照**（`remote` 为 null/省略）：双向模式把本机全量 `push` 作为首次初始化；绝不借此删除本地项。follow 模式为 `noop`，不发布。
- **已有 base 但 `remote` 缺失**：`status:'blocked'`、`guidance.code:'remote-snapshot-missing'`，避免把“快照缺失”误判成“全部删除”。
- **显式本地权威**：`firstJoinAuthority:'local'` 且服务器有快照时，本机全量 `push`，远端独有项 `delete-remote`；这是用户显式选择，默认不会发生。M6 应把该选择绑定到首次预览确认。
- **follow-server**：只产生 `keep` / `pull` / `delete-local`，永不 `push` 或删除远端项；每次以服务器为准，被替换内容仍在 `previousLocal` / 撤销记录中。
- **首次预览确认**：`firstJoin:true`，配合 `summary.overwritesLocal` / `overwritesRemote` 供 UI 要求显式确认。确认后也不能直接应用旧计划：M6 必须用当前两侧状态、相同 `categories` 和同一远端 ETag 重新 `buildPlan`，核对 `revision` 与 ETag 后再应用。

## 版本门禁

版本检查先于项校验：缺失、无法解析或不相等时返回 `blocked`、`items: []`，绝不 `ready`。

- 比较使用完整 SemVer 语义序（含 prerelease：数字按数值比较，`rc.9 < rc.10`；release 高于 prerelease；build metadata 不参与排序）。数字标识符以十进制字符串保存并按长度/字典序无损比较，超出 `Number.MAX_SAFE_INTEGER` 也不会被舍入。
- **相等要求完整版本标识相同**：`0.2.2-rc.5+buildA` 与 `0.2.2-rc.5+buildB` 虽然语义序相同，仍然 `blocked`，`guidance.code:'same-version-alignment'`，`lowerDevice` 为 null。
- 真正有先后差异时 `lowerDevice` 指向低版本设备，`guidance.code` 为 `local-outdated` / `remote-outdated`，消息包含两端版本号。
- `version-unknown` / `invalid-version` 同样返回可展示的 `guidance`。

## 分类开关

`categories` 是启用同步的分类集合。过滤发生在 three-way 之前，**域外项在所有侧都被忽略**，因此：

- 未捕获/未启用分类的项不会被当作删除、冲突或推送；
- 同一逻辑键在两侧观察到不同分类时视为歧义，键会从所有侧排除并列入 `excluded`（`reason:'ambiguous-category'`），绝不因一侧被过滤而生成删除/覆盖；
- 同一逻辑键观察到不同 `kind` 时同样从所有侧排除（`reason:'ambiguous-kind'`）；`kind` 被视为不可变身份，不做跨类型迁移；
- `digests` 与 `revision` 只反映适用域；
- 要真实删除某个分类内的项，调用方必须把该分类包含在 `categories` 并让该项缺席。

## 过期预览确认

预览是一次完整计划；确认必须在应用前**重算整份计划**，而不是只比较某一侧摘要。M6 的流程：

1. 记住预览时的 `revision` 与远端 WebDAV 条件头（ETag/版本标识）。
2. 应用前用当前 base/local/remote、相同 `categories` 重新调用 `buildPlan`。
3. 新 `revision` 必须与预览一致，且远端 ETag 仍为同一值；任一不同即拒绝旧预览并让用户重新确认。
4. 只有 `status === 'ready'` 且上述检查通过才应用。

- `plan.digests` 是各侧单独观察摘要，供 UI/诊断；**不能**用 `stateDigest(remote, {categories})` 等单侧调用重建跨侧联合排除集合，否则可能误拒绝或误放行。
- `revision` 绑定完整计划的动作、冲突、版本、分类联合排除结果和两侧观察摘要；任一侧适用变化（即使动作仍为 `keep`）都会改变它。
- 首次加入、显式本地权威等确认也走同一路径：确认后重算整份计划并复核 `revision` + ETag。

## 撤销（仅本机）

```js
const record = createUndoRecord({ plan });      // plan.status 必须为 ready；校验完整 plan revision
const undo = undoPlan({
  record,
  current: {
    items: [...],          // 每个 affected key 的完整当前项（不按 categories 过滤）
    absentKeys: [...],     // 查过完整本地状态后确认不存在的 affected key
  },
});
// 兼容旧数组形式：undoPlan({ record, current: [...], absentKeys: [...] })
```

- `createUndoRecord` 先重算并校验完整计划 revision；被修改过 `items` / `sides` 等任何字段但未更新 revision 的 JSON plan 会按 `invalid-plan` 拒绝。
- `record` 从计划项 `previousLocal` 推导应用前状态，不需要调用方另传“before”；`record` JSON 可序列化，形状为 `{ version: 1, planRevision, affected, recordDigest }`。
- `recordDigest` 是覆盖规范化 `{ version, planRevision, affected }` 的 `sha256:` 摘要（含 before/after 图像）。`undoPlan` 在记录形状校验后、生成任何动作前校验它；缺失、格式错误或与记录体不匹配（例如 before/after、planRevision 或 version 被改）均按 `invalid-record` 拒绝。
- 该摘要用于发现**意外不一致/损坏**，不声称能防住能重新计算摘要的授权写入者。M6 必须把 `createUndoRecord` 的返回值原样保存在本地 durable store，并在 undo 时使用该副本；不要在别处重组 `affected`/`version`/`planRevision`。记录外层可以附加 M6 自己的元数据，摘要只覆盖上述三个字段。
- 受影响键 = 会改变本机的动作：`pull` / `delete-local` / `delete-both`。
- 持久化记录必须显式包含 `before` / `after`（只接受字面 `null` 表示缺席，不接受 `undefined`）、`kind`，且嵌套项的 `key` 必须与受影响键一致；缺失字段、键/类型/分类不一致、`before`/`after` 皆为 null 或内容未变化都按 `invalid-record` 拒绝。
- `current` 必须覆盖每个 affected key：要么在 `items` 中给出该键的**完整当前项（不按 categories 过滤）**，要么在 `absentKeys` 中显式声明已查过完整本地状态且不存在。遗漏、矛盾、重复或多余 absent key 均按 `invalid-current-coverage` 拒绝；单纯的分类过滤列表不能证明缺席。
- `undoPlan` 输出 `{ status, actions, planRevision, revision }`；`actions` 为 `restore` 或 `delete`，只作用于本机。
- 若任一受影响键在应用后又被本地编辑（内容身份、归一化分类或类型不同，包括被删除），返回 `status:'blocked'`、`reason:'newer-local-edits'`、`keys`，且 **不部分撤销**。
- 无关键的本地编辑不阻止撤销，也不会被撤销覆盖。
- 远端回滚不在本模块职责内；M6 若需要撤销远端，必须另行设计。

## 测试

```bash
node --test test/plan/*.test.mjs
```

（Node 22 在该环境不接受目录参数，因此使用 glob；等价于对 `test/plan` 做 scoped 运行。）
