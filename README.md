# DSHSYNC — macOS Desktop 同步插件

DSHSYNC 是一个**独立的本地可安装 Cordis 插件包**，只挂载在 macOS Desktop 的 DeepSeek Harness（基准 `0.2.2-rc.5`；兼容同为 Host protocol 4 的 `0.2.2-rc.4`）中。它把 DSH 的插件/配置、指令与技能在设备之间做可预览的同步：

- **预览**：只读，不写本机或服务器；显示本机/服务器两侧差异、冲突、仅本机保留项。
- **立即同步**：仅在预览为“可应用”且冲突已选择时执行。
- **跟随服务器**：默认开启，默认每 **3 分钟**轮询；可改为 3/15/30/60 分钟或关闭。计时器是唯一的调度方，按间隔调用协调器的 `automaticTick`（按模式决定跟随或双向，绝不自动 seed/解决冲突），关闭间隔即停止计时器。
- **撤销**：撤销上一次同步；**从服务器恢复**有独立的撤销入口。
- **冲突选择**：逐项选择“用本机 / 用服务器 / 删除”。
- **分类开关**：插件与配置、指令（AGENTS.md）、技能三类的开关，默认全开；关闭的分类不同步，各设备保留自己的数据，并在预览中标出。
- **仅本机保留**：口令、WebDAV 登录、登录态、私有 Profile 永远不进入快照；插件配置中的设备侧字段列在预览的“仅本机保留”里，并提供“重新跟随”入口。
- **外部技能库**：Magpie 式外链技能库需要在页面的“已批准的技能来源”里逐个添加本机目录；插件只批准该窄目录，绝不允许 `/`、DSH home、agents home、Profile 或凭据目录，也不读取链接目标内容来批准。
- **同步目录标识**：WebDAV 默认使用共享 `vaultId: default`（命名空间 `dshsync/v1/default/`）；同一目录多组同步可填写另一个安全标识（`[A-Za-z0-9][A-Za-z0-9._-]{2,63}`）。密码仍绑定服务地址与用户名；地址、用户名或目录标识变化后预览/确认失效，需重新预览。
- **设备与版本**：使用本机保留的 `vaultId` 与设备 ID 配对；设备列表直接显示哪台设备需要先升级。

插件页使用 DSH 自有组件（Button / Input / Switch / SegmentedControl / Tag / StateDot）并注册到内建的 Plugins 页（`settings.plugins.tab`），不会新增一个竞争性的 Settings 导航项。所有操作经由 Host 的 owner-only Remote 服务 `dshSync` 执行；Gateway 默认拒绝无策略的 non-owner，插件本身不注册任何放开策略。

## 安装（macOS Desktop，rc.4 / rc.5）

打包范围只覆盖 macOS Desktop。**先完全退出 DeepSeek Harness**，再使用应用自带的 CLI（不要用 PATH 上的 `dsh`，那是另一份 rc.1 安装，会把版本门禁锚错）：

```bash
cd /path/to/dshsync
npm pack
# 生成 dshsync-0.1.0-rc.1.tgz（构建产物已被 .gitignore 忽略，不要提交）

"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  plugin --profile desktop add /path/to/dshsync-0.1.0-rc.1.tgz
```

`plugin add` 会把包安装进 Desktop profile 并自动把 `dshsync` 追加到 `dsh.profile.bundles`（包声明了 `dsh.bundle`）。**Desktop profile 必须已经由应用首次启动初始化**（`~/.dsh/profiles/desktop` 已存在）；否则先用应用打开一次，或让 CLI 初始化该 profile。随后重新打开 DeepSeek Harness，进入 **设置 → 插件 → DSHSYNC 同步** 页。

> 打包版 rc.5（以及 rc.4）**没有重启 RPC**。若页面显示“需要重启”或应用事务待确认，唯一正确的路径是**退出应用并重新打开**；不要把它当作已实时生效。

## 两个设备的完整流程

前提：两台 macOS 设备都安装同一个 `dshsync` 压缩包。应用可以是 `0.2.2-rc.5` 或 `0.2.2-rc.4`，但同步的版本门禁要求两端 DSH 版本一致；rc.4 设备必须先升级到 rc.5，插件不会自动改写低版本环境。各自准备一个 WebDAV 地址与账号（测试时使用独立命名空间，不要复用真实数据）。

**私有局域网明文 HTTP**：若服务地址是 `http://192.168.x.x:8080/` 这类私有局域网 IPv4 地址，必须先在本机页面点击“允许此局域网明文地址”，逐端点显式授权；授权只对本机、该精确地址/子目录/端口有效，换地址或端口不会沿用。HTTPS 与 `127.0.0.1` 不需要授权。公网 HTTP、主机名、重定向、带凭据/查询的地址一律拒绝。授权后仍可随时“移除允许”，但当前正在使用的端点需先“移除连接”才能撤销。修改地址或用户名后密码必须重新输入，旧密码与旧同意都不会自动套用。

**服务器目录**：页面的“服务地址”和“备份文件夹”共同决定“实际写入位置”。例如，服务地址为 `https://dav.example.test/owned`，文件夹为默认的 `dsh备份` 时，实际地址为 `https://dav.example.test/owned/dsh%E5%A4%87%E4%BB%BD`。DSHSYNC 在该文件夹下使用 `dshsync/v1/<标识>/`，与 Magpie 的 `magpie` 文件夹分开。

1. **设备 A 创建文件夹**：填写 WebDAV 服务地址、备份文件夹、用户名和密码。确认页面显示的“实际写入位置”，然后点击“连接并创建备份文件夹”。等待页面确认文件夹可用。若先点击了“保存连接”，还需点击“创建此文件夹”；保存连接本身不会创建服务器文件夹。创建失败时，检查地址和权限后重试“创建此文件夹”。
2. **设备 A 保存口令**：录入独立的密封口令，点击“保存口令”。保留默认目录标识 `default`，或为两台设备填写同一个标识。
3. **设备 B 加入同一文件夹**：填写与设备 A 相同的服务地址、备份文件夹、用户名和目录标识，输入该账号的密码。确认“实际写入位置”与设备 A 完全一致，点击“连接并创建备份文件夹”以验证已有文件夹。再保存与设备 A 相同的密封口令。口令不同会导致远端快照无法解密。
4. **双向配对**：从两台设备页面的“设备”区分别取得本机设备 ID。在设备 A 输入设备 B 的 ID，点击“建立配对”；若 B 尚未注册，A 会提示尚未确认。接着在设备 B 输入设备 A 的 ID 并点击“建立配对”，然后回到设备 A 再次点击“建立配对”。两台设备都显示已配对后再继续；必要时刷新 B 的状态。只有认证成功（`paired:true`）才显示已配对，插件不会仅凭任意远端 ID 触发版本门禁。
5. **设备 A 首次发布**：空白服务器在**跟随服务器**模式下只显示等待提示（`waiting-for-initial-snapshot`），不会写入，也不会自动 `seed`；页面不会替你切换模式。若要把本机状态首次上传，请显式把模式切换为**双向**并重新预览，此时显示 `initialize-publish`，需要显式 `seed` 确认后发布。服务器已有快照时显示 `first-join-server-authority`，需要显式“采用服务器”确认（`confirmFirstPull`，不使用 `seed`），本机独有内容会先备份。所有确认都在预览里标明，自动轮询不会代替确认。
6. **设备 B**：点“预览”确认差异 → “立即同步”。之后默认“跟随服务器 + 3 分钟”会自动轮询；可关闭或改间隔。
7. **冲突**：预览显示逐项冲突，选择“用本机 / 用服务器 / 删除”后再次“立即同步”。存在未解决冲突时不会应用整个计划。
8. **撤销 / 恢复**：需要回退上一次同步时点“撤销上次同步”；需要从服务器整体恢复时点“从服务器恢复”，恢复后可用“撤销该恢复”单独回退它。
9. **损坏的服务器数据**：当远端 head 无效时，页面显示“上传修复”；必须勾选确认（保留远端旧对象）后才上传。修复与恢复都绑定当前预览的 head generation 与不透明确认标记；若远端在此期间变化，会被判为过期预览而拒绝。
10. **未完成的写入**：如果同步过程中退出或重启，页面会显示待确认或结果未知的事务，并提供“恢复未完成的同步”。该操作仅限本机 owner，只在存在待处理事务时可用；协调器会先核对服务器指针、设备记录和本机事务，再继续或回滚，不会重复上传。完成后页面刷新并保留可用的撤销/恢复凭据。


## 凭据与本地数据

- **密封口令**：`ctx.credentials` 记录 `dshsync/passphrase`。
- **WebDAV 登录**：`ctx.credentials` 记录 `dshsync/webdav`，密码与**服务地址 + 用户名**绑定；任一改变后必须重新录入密码，否则保存会被拒绝（`DSHSYNC_CONNECTION_REENTRY_REQUIRED`）。地址中不允许内嵌账号或口令。
- 凭据存储由 DSH 的 `credentials-local` 提供（默认 `~/.dsh/.credentials.yaml`，仅当前系统用户可读）。它们**不会**进入同步快照、预览、日志或状态输出；Host 的错误输出会按已知口令/密码做 `[redacted]` 处理。
- **设备本地设置**：`<DSH_HOME>/state/dshsync/settings.json`（默认 `~/.dsh/state/dshsync/settings.json`），目录 `0700`、文件 `0600`，原子写入。内容只有模式、跟随开关、间隔、分类、最近结果/恢复摘要；没有口令或密码。
- 插件页与状态只返回“是否已配置”和服务地址/用户名，从不返回值本身。

## 兼容性与限制

- 仅 `darwin` + `profileContext.name === 'desktop'` 挂载；`dsh.bundle.platforms` 在安装/组合阶段就会拒绝其他平台。
- `engines.dsh: >=0.2.2-rc.4 <=0.2.2-rc.5`（仅声明已实际验证过的 rc.4/rc.5；更晚的版本需重新验证后再放宽）；peer `@deepseek-ai/cordis` 与 `@deepseek-ai/dsh-typert-protocol` 由 Host 的运行时解析提供，插件包自身没有运行时依赖。rc.4/rc.5 的 Host protocol 都是 4，`hostProtocolVersion` 从安装的 `desktop-runtime.json` 读取，不用 PATH `dsh` 或 `dshBuildCommit` 猜版本。
- 同步引擎（暂存、WebDAV I/O、跟随轮询、冲突执行、撤销/恢复、设备记录）由 `src/sync/index.mjs` 的 `createSyncCoordinator` 提供。缺少该模块时，页面会明确显示“同步协调器不可用”，不会伪装成功。
- 若应用以“禁用插件”从启动失败中恢复，`dsh.profile.bundles` 可能被重写为 base+web-app，需要重新安装本插件。
- 测试使用模拟凭据与临时目录，不访问真实 WebDAV、不修改系统设置或现有应用。

## 开发与验证

```bash
npm run build:client     # 更新页面内嵌的共享地址解析逻辑
npm test                 # node --test 'test/plugin/*.test.mjs'
npm run pack:check       # npm pack --dry-run --json --ignore-scripts
```

RED/GREEN 证据在 `test/plugin/EVIDENCE.md`。打包出的 `.tgz` 和任何本地凭据均不得加入 Git（见 `.gitignore`）。

## 故障排查

| 现象 | 处理 |
| --- | --- |
| 安装时提示 `not-bundle` / 版本不符 | 使用应用自带 CLI；确认包支持的应用版本为 `0.2.2-rc.4`/`0.2.2-rc.5`，并先完成 Desktop profile 初始化 |
| `desktop project: another profile operation is active` | 完全退出应用后重试；不要与启动操作重叠 |
| 页面提示“同步协调器不可用” | 安装的包缺少 `src/sync`；这是同步引擎，不属于 M7 范围 |
| 页面提示“需要重启” | 退出并重新打开 DeepSeek Harness |
| WebDAV 保存被拒绝 | 地址或用户名变化后必须重新输入密码 |
| 远端数据无效 | 先预览，再显式“上传修复”；远端旧对象会保留 |


## 本地加密备份（M11 候选集成，独立评审中）

备份是独立于 WebDAV 的本机功能，使用单独的备份口令，不连接服务器、不读取 Magpie 归档，也不写入 DSH 数据根目录。页面提供：选择本地专用文件夹、备份口令保存/移除、自动备份 `关闭 / 1 小时 / 6 小时 / 1 天 / 1 周`、保留份数 `3 / 7 / 14 / 30`、版本列表、立即备份、导出密封备份文件，以及导入文件的只读校验预览。版本状态区分 `ok/locked/foreign/corrupt/unclassified`；`unclassified` 可手动“验证版本”，只有 `ok` 可导出。备份写入只通过 M11 的 capture-only 服务从受信任 Host 事实捕获，渲染层不能提供 snapshot、capture 路径或原始字节；导出/导入文件读写都在 owner 侧完成，大文件不经过普通 RPC。导入只显示有界摘要，不会自动应用；后续应用必须走显式确认的 Desktop 事务。备份定时器与 WebDAV 轮询相互独立。

- 设置备份目录时，点「选择文件夹」。如果页面提示选择器不可用，在「备份文件夹绝对路径」中填写已有目录的路径，再点「保存备份文件夹」。
- 导出版本时，点该版本的「导出」并选择目录。如果页面提示选择器不可用，在「导出文件夹绝对路径」中填写已有目录的路径，再点该版本的「导出」。

手动输入的路径须以 `/` 开头。保存备份目录和导出版本时，owner 侧均先解析并校验目录的真实路径，文件写入解析后的目录。备份目录不能是文件系统根目录或其别名。如果导出目录已有同名文件，导出返回 `DSHSYNC_BACKUP_EXPORT_EXISTS`，已有文件保留。

限制：DHS 只提供目录选择器（`directoryPicker/pick`），没有文件选择器；导入文件路径由本机 owner 在页面显式填写，Host 侧校验后只读取有限大小的密封包。M11 最终候选 `9ab60dc`（docs `f8331d8`）已按 owner 接口接入；其锁定文件不会被自动删除/恢复，`BACKUP_BUSY` 等错误会原样显示。M11 仍是独立合并依赖，本页面为暂定集成，不宣称最终发布验收。
