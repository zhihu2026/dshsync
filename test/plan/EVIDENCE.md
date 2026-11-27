# M3 review r1 — RED/GREEN evidence

本文件记录 review r1 要求的断言级 RED 与 GREEN。原实现提交：`8b7b6e9`。
修复与新增测试提交：本文件所在的 M3 review r1 提交。

## 1. 新回归：修复前的真实断言级 RED（非 loader 错误）

命令（在 `8b7b6e9` tip、修复前运行）：

```bash
cd .tower/worktrees/wt-3
node --test test/plan/regressions.test.mjs
```

结果：**9 tests, 0 pass, 9 fail**，全部为 `AssertionError` / 缺失预期异常，不是导入错误。代表输出：

```text
not ok 1 - large core version identifiers compare losslessly and block application
  expected: -1
  actual: 0
not ok 2 - large numeric prerelease identifiers compare losslessly and identify the lower device
  expected: -1
  actual: 0
not ok 3 - ambiguous category classification across sides never becomes a deletion
  expected: 'noop'
  actual: 'ready'
not ok 4 - ambiguous classification is excluded under follow and first-join authority
  expected: 'noop'
  actual: 'ready'
not ok 6 - persisted undo record without an explicit before field is rejected
  error: 'Missing expected exception.'
not ok 7 - persisted undo record without an explicit after field is rejected
  error: 'Missing expected exception.'
not ok 8 - persisted undo record nested item keys must match the affected key
  error: 'Missing expected exception.'
not ok 9 - persisted undo record requires kind and a represented local change
  name: 'AssertionError'
```

修复后：

```bash
node --test test/plan/*.test.mjs
# tests 58, pass 58, fail 0
```

覆盖的修复：

- `src/plan/version.mjs`：数字标识符保留为十进制字符串，按长度/字典序无损比较；不再用 `Number` 舍入。
- `src/plan/plan.mjs`：同一逻辑键在 base/local/remote 观察到不同 `category` 时，该键从所有侧排除并列入 `excluded`，绝不因单侧过滤生成删除/覆盖。
- `src/plan/undo.mjs`：持久化记录必须显式包含 `before`/`after`/`kind`，嵌套项 `key` 必须匹配受影响键；`before`/`after` 皆 null、内容未变化、键或类型不一致均按 `invalid-record` 拒绝。

## 2. 原始 M3 测试组的证据：历史限制与 retrospective replay

### 历史限制（必须明确）

原始实现期间没有断言级行为 RED 留存。原 `/tmp/m3-red-cycle1.log`、`/tmp/m3-red-cycle2.log`、`/tmp/m3-red-cycle3.log` 只记录：

- 缺模块：`ERR_MODULE_NOT_FOUND ... src/plan/index.mjs`；
- 缺导出：`SyntaxError ... does not provide an export named 'compareDshVersions' / 'createUndoRecord'`；
- revision 测试在撤销增量时已经直接通过。

这些是 loader/link 阶段失败，**不能当作行为 RED 证据**。原始工作没有中间提交，因此无法从 git 历史重放当时的实现状态；以下内容属于 **retrospective reconstruction（回溯重建），不是原始 contemporaneous evidence**。

### B0：retrospective 可运行基线 — 无 three-way/冲突决策

重建方式：复制修复后的 `src/`、`test/` 到 `/tmp/m3-retro-preview`，仅把 `plan.mjs` 的 `threeWayItems` 替换为“远端优先、无冲突检测”的可运行实现（不是原始代码，也不是修复前 tip；仅用于验证测试能因行为缺失而失败）。

```bash
cd /tmp/m3-retro-preview
node --test test/plan/preview.test.mjs
# tests 23, pass 12, fail 11
```

代表断言失败：

```text
not ok 10 - disjoint per-item changes merge in both directions without conflict
  expected: 'push'
  actual: 'pull'
not ok 11 - same-item edits conflict and leave the whole plan non-applicable
  expected: 'conflict'
  actual: 'ready'
not ok 12 - deletion versus edit conflicts are explicit in both directions
  expected: 'conflict'
  actual: 'ready'
not ok 15 - timestamps and other metadata never decide precedence
  expected: 'conflict'
  actual: 'ready'
not ok 19 - items outside enabled categories are untouched and never become deletions
  expected: 'push'
  actual: 'delete-local'
not ok 20 - concurrent additions of the same logical key conflict as add-add
  expected: 'conflict'
  actual: 'ready'
```

### B1：retrospective 可运行基线 — 无版本门禁/无 revision 绑定/无 undo 保护

重建方式：复制修复后的 `src/`、`test/` 到 `/tmp/m3-retro-version`，做三处行为剥离：`checkVersions` 恒等放行、`finalizePlan` revision 固定、`undoPlan` 恒返回 noop。同样是回溯重建，不是原始提交。

```bash
cd /tmp/m3-retro-version
node --test test/plan/version.test.mjs test/plan/revision.test.mjs test/plan/undo.test.mjs
# tests 26, pass 9, fail 17
```

代表断言失败：

```text
not ok 1 - plan revision tokens are deterministic, order independent and content sensitive
  expected/actual: 相同固定 revision（应不同的输入没有产生不同 token）
not ok 17 - numeric prerelease ordering decides the lower device, not lexical order
  expected: 'blocked'
  actual: 'noop'
not ok 18 - full version identity gates build metadata ties without inventing a lower device
  expected: 'blocked'
  actual: 'noop'
not ok 20 - identifies a lower local device and gives upgrade guidance
  expected: 'blocked'
  actual: 'noop'
not ok 7 - undo restores the local state captured by the preview
  expected: 'ready'
  actual: 'noop'
not ok 9 - undo refuses to partially revert when an applied key has a newer local edit
  expected: 'blocked'
  actual: 'noop'
```

### GREEN

修复提交上：

```bash
cd .tower/worktrees/wt-3
node --test test/plan/*.test.mjs
# tests 58, pass 58, fail 0
```

结论：原始行为 RED 只能作为 retrospective 重建证据；新回归（版本无损、分类稳定、undo 严格校验）的 RED 是修复前真实断言级证据。

## 3. Follow-on review r1 (reviewer-b) — new RED then GREEN

Pre-fix tip: `1f58619`. New tests added in `test/plan/review-r2.test.mjs`, run before any fix:

```bash
cd .tower/worktrees/wt-3
node --test test/plan/review-r2.test.mjs
# tests 8, pass 2, fail 6
```

Failures were assertion-level, not loader errors:

```text
partial ready plan missing pull previousLocal: Missing expected exception.
partial ready plan missing pull item: Missing expected exception.
partial ready plan missing delete entry item: Missing expected exception.
persisted record with before.category: []: Missing expected exception.
undo after category drift: expected 'blocked', actual 'ready'
mixed-kind per logical key: expected 'noop', actual 'conflict'
```

Two guard tests (equivalent explicit/default categories and kind-stable plan-to-undo actions) passed before and after.

Fixes:
- `src/plan/undo.mjs`: `createUndoRecord` requires explicit `previousLocal` and `item` fields plus action-consistent shapes; embedded items are validated through the same `validateItem` path as planner inputs; undo compares normalized `itemCategory` and kind, and rejects before/after category or kind drift.
- `src/plan/plan.mjs`: `kind` is treated as immutable per logical key; mixed-kind keys are excluded from all sides (`excluded` with `reason:'ambiguous-kind'`), never merged, deleted or converted into mixed writable/restore kinds.
- `src/plan/canonical.mjs`: extracted shared `validateItem` used by both normal item indexing and embedded undo items.
- `src/plan/README.md`: preview confirmation now requires recomputing the whole plan and comparing `revision` + remote ETag; documents that per-side `digests` / standalone `stateDigest` cannot reconstruct joint cross-side exclusions.

Final GREEN after these fixes:

```bash
node --test test/plan/*.test.mjs
# tests 67, pass 67, fail 0
```

The original historical limitation remains as stated in section 2: the original logs only contain loader errors and no original assertion-level behavioral RED exists; the corrective RED above is genuine pre-fix at `1f58619`, while section 2's baseline replays remain retrospective reconstructions.

## 4. Review c r1 — new RED then GREEN

Pre-fix tip: `3fbde0c`. New tests in `test/plan/review-c.test.mjs`, run before fixes:

```bash
cd .tower/worktrees/wt-3
node --test test/plan/review-c.test.mjs
# tests 6, pass 0, fail 6
```

Assertion-level failures (not loader errors):

```text
stale JSON plan revision: Missing expected exception.
own undefined before/after slots: Missing expected exception.
sparse Array(1) vs []: expected 'conflict', actual 'ready'
sparse undo drift: expected 'blocked', actual 'ready'
category-filtered current coverage: Missing expected exception.
out-of-scope mixed-kind revision: excluded/revision differed from baseline
```

Fixes:
- `createUndoRecord` recomputes `digestOf(plan without revision)` over the complete finalized plan and rejects mismatches.
- Undo record slots accept literal `null` only; own `undefined` is `invalid-record`.
- `canonicalJson` normalizes sparse array holes and `undefined` elements to `null`, matching persisted JSON (`Array(1)` == `[null]`, not `[]`).
- `undoPlan` requires current coverage: each affected key must be a full current item regardless of categories, or explicitly listed in `absentKeys`; missing/contradictory/extra entries are `invalid-current-coverage`.
- Mixed-kind exclusion only applies when at least one observed category is enabled (or no category scope), so out-of-scope copies no longer perturb revision/excluded.

Final GREEN after fixes:

```bash
node --test test/plan/*.test.mjs
# tests 75, pass 75, fail 0
```

Historical limitation remains as section 2 states; no original assertion-level RED is claimed beyond the logs already disclosed.

## 5. Review d r1 — persisted undo integrity digest

Pre-fix tip: `52d0f5f`. New tests in `test/plan/review-d.test.mjs`, run before the fix:

```bash
cd .tower/worktrees/wt-3
node --test test/plan/review-d.test.mjs
# tests 7, pass 2, fail 5
```

The two passing tests were the legitimate insertion (`before:null`) and deletion (`after:null`) controls. The five failures were assertion-level `Missing expected exception` cases:

```text
shape-valid altered before image: no rejection
shape-valid altered after image: no rejection
missing recordDigest: no rejection
stale recordDigest: no rejection
altered planRevision with old digest: no rejection
```

Fixes:
- `createUndoRecord` returns `recordDigest`, a `sha256:` digest over canonical `{ version, planRevision, affected }`.
- `undoPlan` validates record shapes first, then the digest, before any current lookup/action; missing or mismatched digest is `invalid-record`.
- Legitimate `before:null` insertion and `after:null` deletion records continue to undo.
- The digest detects accidental inconsistency only; it is not a defense against an authorized writer who can recompute it. M6 must persist and use the record as created in its local durable store.

Final GREEN:

```bash
node --test test/plan/*.test.mjs
# tests 82, pass 82, fail 0
```

Historical limitation remains as section 2 states.
