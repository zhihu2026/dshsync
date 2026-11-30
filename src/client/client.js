/**
 * DSHSYNC native Plugins page (browser half).
 *
 * Registers one tab into the built-in Plugins settings section
 * (`settings.plugins.tab`) and talks to the owner-only Host service through the
 * existing Connection RPC channel. It renders with DSH's own primitives and
 * locale service; no secret value ever reaches the page.
 */
window.__ModuleLoader__.load({
  id: 'dshsync',
  factory(require) {
    const React = require('react')
    const { Button, Input, Switch, SegmentedControl, Tag, StateDot } = require('@deepseek-ai/dsh-client-ui-primitives')
    const h = React.createElement

    /** Locale namespace owned by this plugin. */
    const NS = 'settings.dshsync'
    const SERVICE = 'dshSync'
    const INTERVALS = [0, 3, 15, 30, 60]
    const CATEGORIES = ['plugins', 'instructions', 'skills']

    // BEGIN GENERATED ENDPOINT TOOLS
    const endpoint = (function createEndpointTools() {
      const DEFAULT_BACKUP_COLLECTION = 'dsh备份'
      const MAX_COLLECTION_LENGTH = 64

      class CollectionError extends Error {
        constructor(code, message) {
          super(message)
          this.name = 'CollectionError'
          this.code = code
        }
      }

      function normalizeCollectionName(value) {
        if (typeof value !== 'string' || value.trim().length === 0) {
          throw new CollectionError('DSHSYNC_INVALID_COLLECTION', 'A backup collection name is required')
        }
        if (value.length > MAX_COLLECTION_LENGTH) {
          throw new CollectionError('DSHSYNC_INVALID_COLLECTION', 'The backup collection name is too long')
        }
        if (value === '.' || value === '..' || value.includes('/') || value.includes('\\') || /[\u0000-\u001f\u007f]/u.test(value)) {
          throw new CollectionError('DSHSYNC_INVALID_COLLECTION', 'The backup collection name must be a safe single folder name')
        }
        try { encodeURIComponent(value) } catch {
          throw new CollectionError('DSHSYNC_INVALID_COLLECTION', 'The backup collection name is not valid URL text')
        }
        return value
      }

      function encodeCollectionSegment(value) {
        return encodeURIComponent(normalizeCollectionName(value))
      }

      function canonicalEndpoint(value) {
        if (typeof value !== 'string' || value.length === 0 || value !== value.trim()
          || /[\\\u0000-\u001f\u007f?#]/u.test(value)) {
          throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The WebDAV address must be a complete URL without whitespace, credentials, query or fragment')
        }
        const match = /^(https?):\/\/([^/?#\\]+)(\/[^?#]*)?$/iu.exec(value)
        if (match === null) throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The WebDAV address must use http or https')
        if (match[2].includes('@')) throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The WebDAV address must not embed credentials')
        const rawPath = match[3] ?? ''
        const segments = rawPath === '' || rawPath === '/' ? [] : rawPath.slice(1).split('/')
        if (segments.at(-1) === '') segments.pop()
        for (const segment of segments) {
          let text
          try { text = decodeURIComponent(segment) } catch {
            throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The WebDAV path is not valid URL text')
          }
          if (text.length === 0 || text === '.' || text === '..' || /[/\\\u0000-\u001f\u007f]/u.test(text)) {
            throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The WebDAV path contains an unsafe segment')
          }
        }
        let url
        try { url = new URL(value) } catch {
          throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The WebDAV address is not a valid URL')
        }
        if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
          throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The WebDAV address must not carry credentials, query or fragment')
        }
        const path = url.pathname.replace(/\/$/u, '').replace(/%[0-9a-f]{2}/giu, triplet => triplet.toUpperCase())
        return `${url.origin}${path}`
      }

      function splitCollectionUrl(baseUrl) {
        const canonical = canonicalEndpoint(baseUrl)
        const url = new URL(canonical)
        const path = url.pathname === '/' ? '' : url.pathname
        if (path === '') throw new CollectionError('DSHSYNC_INVALID_COLLECTION', 'The WebDAV address must name the backup collection')
        const index = path.lastIndexOf('/')
        const child = path.slice(index + 1)
        const collection = normalizeCollectionName(decodeURIComponent(child))
        if (encodeCollectionSegment(collection) !== child) {
          throw new CollectionError('DSHSYNC_INVALID_WEBDAV_URL', 'The backup folder cannot be represented without changing its path')
        }
        const parentUrl = `${url.origin}${path.slice(0, index)}`
        return { parentUrl, collection, collectionUrl: canonical }
      }

      function resolveCollection(input) {
        const baseUrl = canonicalEndpoint(input?.baseUrl)
        const explicit = input?.collection
        if (explicit === undefined || explicit === null || explicit === '') {
          const split = splitCollectionUrl(baseUrl)
          return { baseUrl: split.collectionUrl, ...split }
        }
        const collection = normalizeCollectionName(explicit)
        const url = new URL(baseUrl)
        const path = url.pathname === '/' ? '' : url.pathname
        const last = path === '' ? null : decodeURIComponent(path.slice(path.lastIndexOf('/') + 1))
        const split = splitCollectionUrl(last === collection ? baseUrl : `${baseUrl}/${encodeCollectionSegment(collection)}`)
        return { baseUrl: split.collectionUrl, ...split }
      }

      return { CollectionError, DEFAULT_BACKUP_COLLECTION, MAX_COLLECTION_LENGTH, normalizeCollectionName, encodeCollectionSegment, canonicalEndpoint, splitCollectionUrl, resolveCollection }
    })()
    // END GENERATED ENDPOINT TOOLS

    const zh = {
      tab: 'DSHSYNC 同步',
      title: 'DSHSYNC 同步',
      intro: '在 macOS Desktop 之间同步插件、指令与技能；口令和 WebDAV 登录只留在本机。',
      statusHeading: '状态',
      desktop: '运行环境',
      desktopValue: '{profile} · {platform} · {version}',
      unsupported: '此页面只在 macOS Desktop 中可用。',
      coordinator: '同步协调器',
      coordinatorUnavailable: '同步协调器不可用（{reason}），预览与同步操作暂不可用。',
      connection: 'WebDAV 连接',
      passphrase: '密封口令',
      configured: '已配置',
      missing: '未配置',
      refresh: '刷新',
      lastResult: '最近结果',
      noResult: '还没有同步结果',
      clear: '清除',
      replacement: '替换摘要',
      lastRestore: '最近恢复',
      transactionPending: '应用事务待确认：{reason}',
      transactionUnknown: '应用事务结果未知：{reason}，请刷新或重新打开后再确认。',
      restart: '打包版 rc.5 没有重启 RPC；请退出 DeepSeek Harness 并重新打开以应用更改。',
      connHeading: '连接',
      connIntro: '密码绑定服务地址与用户名；两者任一改变都需要重新录入密码。',
      baseUrl: '服务地址',
      collection: '备份文件夹',
      collectionHint: '服务器上存放备份的文件夹名称；服务地址与文件夹名共同决定实际写入位置。',
      collectionDestination: '实际写入位置',
      provisionCollection: '创建此文件夹',
      connectAndProvision: '连接并创建备份文件夹',
      connectionNextSteps: '连接已保存。请确认服务器文件夹已创建，保存本机密封口令，并与另一台设备配对。',
      provisionCollectionOk: '服务器上的备份文件夹已就绪。',
      provisionCollectionExists: '服务器上的备份文件夹已存在，已确认可用。',
      username: '用户名',
      vaultId: '同步目录标识',
      vaultIdHint: '默认 default，共用同一 WebDAV 目录；多组同步可用不同的安全标识。',
      namespaceHint: 'DSHSYNC 专用目录：实际写入位置下的 dshsync/v1/<标识>/；与 Magpie 的 magpie 文件夹分开，不会写入其目录。',
      privateHttpHint: '私有局域网 HTTP 必须在本机逐端点显式允许；HTTPS 与 127.0.0.1 不需要。',
      allowPrivateEndpoint: '允许此局域网明文地址',
      allowedPrivateEndpoints: '已允许的明文局域网地址',
      removeEndpoint: '移除允许',
      removeTypedEndpoint: '移除输入地址的允许',
      endpointAllowed: '此明文局域网地址已在本机允许。',
      passwordSaved: '已保存；留空表示沿用，输入新值替换。',
      passphraseSaved: '已保存；留空表示沿用，输入新值替换。',
      namespace: '目录命名空间',
      copyNamespace: '复制命名空间',
      password: 'WebDAV 密码',
      passwordBound: '密码已绑定 {baseUrl}（{username}）；修改地址或用户名后需重新输入。',
      saveConnection: '保存连接',
      forgetConnection: '移除连接',
      passphraseHint: '独立的口令用于密封快照；不会随同步传输。',
      savePassphrase: '保存口令',
      forgetPassphrase: '移除口令',
      localNote: '以下内容仅本机保留，不进入快照：口令、WebDAV 登录、登录态与私有 Profile。',
      syncHeading: '同步行为',
      mode: '模式',
      modeFollow: '跟随服务器',
      modeTwoWay: '双向同步',
      follow: '跟随服务器（自动轮询）',
      interval: '自动间隔',
      intervalOff: '关',
      categories: '同步分类',
      categoryPlugins: '插件与配置',
      categoryInstructions: '指令（AGENTS.md）',
      categorySkills: '技能',
      categoriesHint: '关闭的分类不会同步，各设备保留自己的数据；预览中仍会标出。',
      backupHeading: '本地加密备份',
      backupIntro: '独立于 WebDAV 的本机备份；使用单独的备份口令，不会上传服务器。',
      backupUnavailable: '此安装包未包含本地备份模块。',
      backupFolder: '备份文件夹',
      backupChooseFolder: '选择文件夹',
      backupPickerUnavailable: '文件夹选择器不可用。请输入已有文件夹的绝对路径。',
      backupDirectoryPath: '备份文件夹绝对路径',
      backupDirectoryPathRequired: '请输入以「/」开头的备份文件夹绝对路径。',
      backupSaveDirectory: '保存备份文件夹',
      backupNotConfigured: '尚未选择备份文件夹',
      backupPassphrase: '备份口令',
      backupPassphraseSaved: '备份口令已保存在本机；留空表示沿用。',
      backupSavePassphrase: '保存备份口令',
      backupForgetPassphrase: '移除备份口令',
      backupFrequency: '自动备份',
      backupRetain: '保留份数',
      backupNow: '立即备份',
      backupVersions: '版本',
      backupEmpty: '还没有备份版本。',
      backupExport: '导出',
      backupExportChoose: '选择导出文件夹',
      backupExportDirectoryPath: '导出文件夹绝对路径',
      backupExportDirectoryPathRequired: '请输入以「/」开头的导出文件夹绝对路径。',
      backupVerify: '验证版本',
      backupOlder: '加载更早版本',
      backupImportPath: '导入文件（绝对路径）',
      backupPreview: '校验导入',
      backupPreviewHint: '只读取并校验文件，不写入；应用导入仍需后续明确确认的 Desktop 事务。',
      backupNoApply: '导入只做校验预览，不会自动应用。',
      backupStatusOk: '可用',
      backupStatusLocked: '其他备份口令',
      backupStatusForeign: '其他 DSH 版本',
      backupStatusCorrupt: '损坏',
      backupStatusUnclassified: '未分类',
      backupSaved: '备份设置已保存。',
      backupRunDone: '备份完成：{id}',
      backupExportDone: '已导出 {filename}（{size} 字节）',
      backupPreviewDone: '校验完成：{items} 项 / {files} 文件',
      backupNextDue: '下次自动备份：{time}',
      backupVerificationNeeded: '备份分类超出上限：需要验证一个未分类版本后才会决定下次自动备份；当前没有伪造的截止时间。',
      backupFolderName: '当前文件夹：{name}',
      localOnlyHeading: '仅本机保留',
      sourceRootsHeading: '已批准的技能来源',
      sourceRootsIntro: '为 Magpie 式外链技能库选择本机目录；仅批准该窄目录，不批准 home、Profile 或凭据目录。',
      sourceRootsAdd: '添加来源',
      sourceRootsRemove: '移除',
      sourceRootPlaceholder: '/absolute/path/to/library',
      refollow: '重新跟随',
      resumeFollow: '重新跟随此字段',
      deviceId: '设备 ID',
      sideLocal: '本机侧',
      sideRemote: '服务器侧',
      excluded: '未参与',
      summary: '摘要计数',
      writeStrategyUnsupported: '此 WebDAV 服务器既不支持强 ETag CAS 也不支持写锁，写入已禁用：{reasons}',
      previewHeading: '预览与冲突',
      preview: '预览',
      previewHint: '预览只读，不会写入本机或服务器。',
      planReady: '可应用',
      planConflict: '有冲突',
      planBlocked: '已阻止',
      planNoop: '无变化',
      planStale: '预览已过期',
      firstJoin: '首次加入：服务器快照将替换本机；本机独有内容会先备份。',
      firstPullConfirm: '首次采用服务器快照需要显式确认；确认后本机独有内容会先备份。',
      seed: '首次发布本机状态',
      firstAdoption: '采用服务器快照',
      recover: '恢复未完成的同步',
      recoverHint: '仅在存在待确认或结果未知的写入时可用；由协调器核对服务器与本机状态后继续或回滚，不会重复上传。',
      upgradePeerFirst: '请先升级 {device}：对端版本较低，升级并重新同步前本机不会继续自动同步。',
      upgradeSelfRow: '请先升级本机',
      upgradePeerRow: '需先升级 {device}',
      versionUnknown: '两端版本不一致或无法比较；请确认运行同一版本后再同步。',
      firstSeedModeRequired: '服务器快照为空。跟随模式只读取；若要把本机状态首次上传，请把模式切换为双向，重新预览后在此显式确认发布。本页不会替你更改模式。',
      deviceLocal: '仅本机',
      conflictsHeading: '需要选择',
      conflictLocal: '用本机',
      conflictRemote: '用服务器',
      conflictDelete: '删除',
      digest: '摘要',
      previewEmpty: '还没有预览；点击“预览”读取服务器状态。',
      actionsHeading: '操作',
      apply: '立即同步',
      applyHint: '只有预览为“可应用”且冲突都已选择时才能执行。',
      undo: '撤销上次同步',
      restore: '从服务器恢复',
      restoreUndo: '撤销该恢复',
      repair: '上传修复',
      repairConfirm: '我确认保留远端旧对象并上传修复快照',
      repairHint: '服务器数据无效时，只有显式上传修复才会写入；远端旧对象会保留。',
      devicesHeading: '设备',
      devicesIntro: '每台设备用本机保留的设备 ID 配对；版本不一致时先升级提示中的设备。',
      deviceId: '设备 ID',
      deviceVersion: '版本',
      deviceCurrent: '本机',
      deviceTrusted: '已认证',
      upgradeFirst: '请先升级设备：{device}',
      pairWith: '配对设备 ID（逗号分隔）',
      pair: '建立配对',
      noticeOk: '已完成：{message}',
      noticeError: '失败：{message}',
      noticeConnectionSavedCreateFailed: '连接已保存，但服务器文件夹创建或验证失败：{message}。请检查后重试“创建此文件夹”。',
      noticeLanAllowed: '已允许此局域网地址。',
      noticeLanRemoved: '已移除该局域网地址的允许。',
      noticePending: '已提交，等待确认：{message}',
      noticeUnknown: '结果未知：{message}',
      noticeStale: '预览已过期，请重新预览。',
      busy: '处理中…',
      unknown: '未知',
    }

    const en = {
      tab: 'DSHSYNC sync',
      title: 'DSHSYNC sync',
      intro: 'Sync plugins, instructions and skills between macOS Desktop devices; passphrases and WebDAV logins stay on this device.',
      statusHeading: 'Status',
      desktop: 'Runtime',
      desktopValue: '{profile} · {platform} · {version}',
      unsupported: 'This page is available only in macOS Desktop.',
      coordinator: 'Sync coordinator',
      coordinatorUnavailable: 'The sync coordinator is unavailable ({reason}); preview and sync actions are disabled.',
      connection: 'WebDAV connection',
      passphrase: 'Sealing passphrase',
      configured: 'configured',
      missing: 'not configured',
      refresh: 'Refresh',
      lastResult: 'Last result',
      noResult: 'No sync result yet',
      clear: 'Clear',
      replacement: 'Replacement summary',
      lastRestore: 'Last restore',
      transactionPending: 'Application transaction pending: {reason}',
      transactionUnknown: 'Application outcome unknown: {reason}; refresh or reopen before treating it as done.',
      restart: 'Packaged rc.5 has no restart RPC; quit and reopen DeepSeek Harness to apply changes.',
      connHeading: 'Connection',
      connIntro: 'The password is bound to the base URL and username; changing either requires entering it again.',
      baseUrl: 'Base URL',
      collection: 'Backup folder',
      collectionHint: 'The folder on the server that holds the backups; the server address and this name together decide where files are written.',
      collectionDestination: 'Actual destination',
      provisionCollection: 'Create this folder',
      connectAndProvision: 'Connect and create the backup folder',
      connectionNextSteps: 'The connection is saved. Confirm the server folder exists, save the device-local seal passphrase, and pair the second device.',
      provisionCollectionOk: 'The backup folder on the server is ready.',
      provisionCollectionExists: 'The backup folder already exists on the server and is confirmed usable.',
      username: 'Username',
      vaultId: 'Vault identifier',
      vaultIdHint: 'Default `default` shares the WebDAV folder; use another safe identifier for a separate sync group.',
      namespaceHint: 'Dedicated DSHSYNC directory: `dshsync/v1/<id>/` under the actual destination; separate from Magpie’s `magpie` folder and never written into it.',
      privateHttpHint: 'Plain-HTTP private-LAN needs an explicit per-endpoint approval on this device; HTTPS and 127.0.0.1 do not.',
      allowPrivateEndpoint: 'Allow this LAN plain-HTTP endpoint',
      allowedPrivateEndpoints: 'Allowed plain-HTTP LAN endpoints',
      removeEndpoint: 'Remove permission',
      removeTypedEndpoint: 'Remove permission for entered address',
      endpointAllowed: 'This plain-HTTP LAN endpoint is approved on this device.',
      passwordSaved: 'Saved; leave empty to reuse, enter a new value to replace.',
      passphraseSaved: 'Saved; leave empty to reuse, enter a new value to replace.',
      namespace: 'Namespace',
      copyNamespace: 'Copy namespace',
      password: 'WebDAV password',
      passwordBound: 'Password bound to {baseUrl} ({username}); re-enter it after changing either.',
      saveConnection: 'Save connection',
      forgetConnection: 'Remove connection',
      passphraseHint: 'A separate passphrase seals snapshots; it is never sent with sync data.',
      savePassphrase: 'Save passphrase',
      forgetPassphrase: 'Remove passphrase',
      localNote: 'Kept only on this device and never snapshotted: passphrase, WebDAV login, login state and private profiles.',
      syncHeading: 'Sync behavior',
      mode: 'Mode',
      modeFollow: 'Follow server',
      modeTwoWay: 'Two-way',
      follow: 'Follow the server (automatic polling)',
      interval: 'Automatic interval',
      intervalOff: 'Off',
      categories: 'Sync categories',
      categoryPlugins: 'Plugins and config',
      categoryInstructions: 'Instructions (AGENTS.md)',
      categorySkills: 'Skills',
      categoriesHint: 'A disabled category is not synced; each device keeps its own data and the preview still marks it.',
      backupHeading: 'Local encrypted backup',
      backupIntro: 'Device-local backup, independent of WebDAV; it uses a separate backup passphrase and never uploads.',
      backupUnavailable: 'This package does not include the local backup module.',
      backupFolder: 'Backup folder',
      backupChooseFolder: 'Choose folder',
      backupPickerUnavailable: 'The directory picker is unavailable. Enter the absolute path of an existing folder.',
      backupDirectoryPath: 'Backup folder (absolute path)',
      backupDirectoryPathRequired: 'Enter an absolute backup folder path starting with /.',
      backupSaveDirectory: 'Save backup folder',
      backupNotConfigured: 'No backup folder chosen',
      backupPassphrase: 'Backup passphrase',
      backupPassphraseSaved: 'Backup passphrase saved on this device; leave empty to reuse.',
      backupSavePassphrase: 'Save backup passphrase',
      backupForgetPassphrase: 'Remove backup passphrase',
      backupFrequency: 'Automatic backup',
      backupRetain: 'Retention',
      backupNow: 'Back up now',
      backupVersions: 'Versions',
      backupEmpty: 'No backup versions yet.',
      backupExport: 'Export',
      backupExportChoose: 'Choose export folder',
      backupExportDirectoryPath: 'Export folder (absolute path)',
      backupExportDirectoryPathRequired: 'Enter an absolute export folder path starting with /.',
      backupVerify: 'Verify version',
      backupOlder: 'Load older versions',
      backupImportPath: 'Import file (absolute path)',
      backupPreview: 'Validate import',
      backupPreviewHint: 'Read-only validation; applying an import still needs a later explicit Desktop transaction.',
      backupNoApply: 'Import is validation-only and never applied automatically.',
      backupStatusOk: 'Usable',
      backupStatusLocked: 'Other passphrase',
      backupStatusForeign: 'Other DSH build',
      backupStatusCorrupt: 'Corrupt',
      backupStatusUnclassified: 'Unclassified',
      backupSaved: 'Backup settings saved.',
      backupRunDone: 'Backup complete: {id}',
      backupExportDone: 'Exported {filename} ({size} bytes)',
      backupPreviewDone: 'Validation: {items} items / {files} files',
      backupNextDue: 'Next automatic backup: {time}',
      backupVerificationNeeded: 'Backup classification is inconclusive: verify an unclassified version before the next automatic run; no deadline is shown until then.',
      backupFolderName: 'Folder: {name}',
      localOnlyHeading: 'Kept only on this device',
      sourceRootsHeading: 'Approved skill sources',
      sourceRootsIntro: 'Approve one narrow local library directory for Magpie-style linked skills; never a home, Profile or credential directory.',
      sourceRootsAdd: 'Add source',
      sourceRootsRemove: 'Remove',
      sourceRootPlaceholder: '/absolute/path/to/library',
      refollow: 'Re-follow',
      resumeFollow: 'Re-follow this field',
      deviceId: 'Device ID',
      sideLocal: 'Local side',
      sideRemote: 'Server side',
      excluded: 'Excluded',
      summary: 'Summary',
      writeStrategyUnsupported: 'This WebDAV server proves neither strong-ETag CAS nor write locks; writes are disabled: {reasons}',
      previewHeading: 'Preview and conflicts',
      preview: 'Preview',
      previewHint: 'Preview is read-only and writes neither locally nor remotely.',
      planReady: 'Ready',
      planConflict: 'Conflicts',
      planBlocked: 'Blocked',
      planNoop: 'No changes',
      planStale: 'Preview is stale',
      firstJoin: 'First join: the server snapshot replaces this device; local-only content is backed up first.',
      firstPullConfirm: 'Adopting the existing server snapshot needs explicit confirmation; local-only content is backed up first.',
      seed: 'Publish this device state for the first time',
      firstAdoption: 'Adopt the server snapshot',
      recover: 'Recover the unfinished sync',
      recoverHint: 'Available only while a write is pending or its outcome is unknown; the coordinator verifies the server and local state before continuing or rolling back, and never uploads twice.',
      upgradePeerFirst: 'Ask {device} to upgrade first: the peer is on an older release and automatic sync stays paused until both match.',
      upgradeSelfRow: 'Upgrade this device first',
      upgradePeerRow: '{device} must upgrade first',
      versionUnknown: 'The two versions differ or cannot be compared; confirm both devices run the same release.',
      firstSeedModeRequired: 'The server snapshot is empty. Follow mode only reads; to publish this device state for the first time, switch Mode to Two-way, preview again, then confirm the seed here. The configured mode is not changed for you.',
      deviceLocal: 'device-local',
      conflictsHeading: 'Choose',
      conflictLocal: 'Keep local',
      conflictRemote: 'Use server',
      conflictDelete: 'Delete',
      digest: 'Digest',
      previewEmpty: 'No preview yet; run Preview to read the server state.',
      actionsHeading: 'Actions',
      apply: 'Sync now',
      applyHint: 'Only a ready preview with every conflict resolved can be applied.',
      undo: 'Undo last sync',
      restore: 'Restore from server',
      restoreUndo: 'Undo that restore',
      repair: 'Upload repair',
      repairConfirm: 'I confirm the old remote object is preserved and a repair snapshot is uploaded',
      repairHint: 'When remote data is invalid, only an explicit upload repair writes; the old remote object is preserved.',
      devicesHeading: 'Devices',
      devicesIntro: 'Pair each device by its locally retained device ID; upgrade the named device first when versions differ.',
      deviceId: 'Device ID',
      deviceVersion: 'Version',
      deviceCurrent: 'This device',
      deviceTrusted: 'Authenticated',
      upgradeFirst: 'Upgrade this device first: {device}',
      pairWith: 'Device IDs to pair (comma separated)',
      pair: 'Pair',
      noticeOk: 'Done: {message}',
      noticeError: 'Failed: {message}',
      noticeConnectionSavedCreateFailed: 'Connection saved, but the server folder could not be created or verified: {message}. Check the error and retry Create this folder.',
      noticeLanAllowed: 'The LAN endpoint is allowed on this device.',
      noticeLanRemoved: 'The LAN endpoint permission was removed.',
      noticePending: 'Submitted, awaiting confirmation: {message}',
      noticeUnknown: 'Outcome unknown: {message}',
      noticeStale: 'Preview is stale; run Preview again.',
      busy: 'Working…',
      unknown: 'unknown',
    }

    const dictionaries = { zh, en }

    const STYLE = `
      .dshsync-page { display: flex; flex-direction: column; gap: 18px; max-width: 820px; color: var(--dsw-alias-label-primary); }
      .dshsync-page h2, .dshsync-page h3 { margin: 0; }
      .dshsync-section { display: flex; flex-direction: column; gap: 10px; border: 0.5px solid var(--dsw-alias-settings-card-stroke); border-radius: var(--dsw-radius-xl); background: var(--dsw-alias-settings-card-fill); padding: 14px; }
      .dshsync-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
      .dshsync-field { display: flex; flex-direction: column; gap: 4px; min-width: 220px; flex: 1 1 220px; }
      .dshsync-field > span { font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .dshsync-hint { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
      .dshsync-list { margin: 0; padding-left: 18px; font-size: 13px; line-height: 20px; }
      .dshsync-item { display: flex; gap: 8px; align-items: center; justify-content: space-between; font-size: 13px; }
      .dshsync-notice { border-radius: var(--dsw-radius-md); padding: 8px 10px; font-size: 13px; }
      .dshsync-notice[data-kind='ok'] { background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #2f9e44) 12%, transparent); }
      .dshsync-notice[data-kind='pending'], .dshsync-notice[data-kind='stale'] { background: color-mix(in srgb, var(--dsw-alias-state-warning-primary, #d29922) 14%, transparent); }
      .dshsync-notice[data-kind='error'] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 12%, transparent); }
      .dshsync-mono { font-family: var(--dsw-font-mono, ui-monospace); font-size: 12px; }
    `

    function ensureStyles() {
      if (typeof document === 'undefined') return
      if (document.querySelector('style[data-plugin="dshsync"]') !== null) return
      const style = document.createElement('style')
      style.setAttribute('data-plugin', 'dshsync')
      style.textContent = STYLE
      document.head.append(style)
    }

    function tr(t, key, params) {
      let text = t(key)
      if (params !== undefined) {
        for (const [name, value] of Object.entries(params)) text = String(text).split(`{${name}}`).join(String(value))
      }
      return text
    }

    function collectionNameOf(baseUrl) {
      try { return endpoint.splitCollectionUrl(baseUrl).collection } catch { return null }
    }

    function effectiveDestination(snapshot) {
      try {
        const collection = snapshot?.drafts?.collection
        if (typeof collection !== 'string') return null
        if (collection.length === 0) return endpoint.splitCollectionUrl(snapshot?.drafts?.baseUrl).collectionUrl
        return endpoint.resolveCollection({ baseUrl: snapshot?.drafts?.baseUrl, collection }).collectionUrl
      } catch { return null }
    }

    function plainHttpEndpointOf(value) {
      try {
        const canonical = endpoint.canonicalEndpoint(value)
        const url = new URL(canonical)
        if (url.protocol !== 'http:') return null
        const parts = url.hostname.split('.').map(Number)
        if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return null
        const privateLan = parts[0] === 10 || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) || (parts[0] === 192 && parts[1] === 168)
        if (!privateLan || (url.pathname !== '/' && url.pathname.slice(1).split('/').length > 16)) return null
        return canonical
      } catch { return null }
    }

    function isOpaqueId(value) {
      return Array.isArray(value) && value.length === 16 && [...value].every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)
    }

    function sameOpaqueId(left, right) {
      return isOpaqueId(left) && isOpaqueId(right) && left.every((byte, index) => byte === right[index])
    }

    function sameSavedBinding(left, right) {
      if ((left?.configured === true) !== (right?.configured === true)) return false
      if (left?.configured !== true) return true
      if (isOpaqueId(left.bindingId) || isOpaqueId(right.bindingId)) return sameOpaqueId(left.bindingId, right.bindingId)
      return true
    }

    function undoRevisionOf(data) {
      const sync = data?.sync
      if (sync?.undoAvailable === false) return null
      if (sync != null && Object.hasOwn(sync, 'undoRevision')) return typeof sync.undoRevision === 'string' && sync.undoRevision.length > 0 ? sync.undoRevision : null
      if (data?.undoAvailable === false) return null
      return typeof data?.undoRevision === 'string' && data.undoRevision.length > 0 ? data.undoRevision : null
    }

    const NO_INPUT = new Set(['status', 'devices', 'forgetPassphrase', 'forgetWebDav', 'clearLastResult', 'recover', 'backupStatus', 'backupNow', 'backupForgetPassphrase'])

    function rpcCall(ctx, method, args) {
      const payload = NO_INPUT.has(method) ? { args: {} } : { args: { input: args ?? {} } }
      return ctx.connection.rpc.call('/api', `${SERVICE}/${method}`, payload).then((result) => {
        if (result !== null && typeof result === 'object' && 'ok' in result) {
          if (result.ok !== true) {
            const error = new Error(result.error?.message ?? `dshSync/${method} failed`)
            error.code = result.error?.code
            throw error
          }
          return result.value
        }
        return result
      })
    }

    function noticeForStatus(status, result) {
      const refused = Array.isArray(result?.refusals)
        ? result.refusals.map(entry => `${entry?.area ?? 'item'}:${entry?.reason ?? 'refused'}`).join(', ')
        : ''
      const base = result?.pending?.reason ?? result?.reason ?? result?.code ?? result?.status ?? 'unknown'
      const detail = refused.length > 0 ? `${base} (${refused})` : base
      switch (status) {
        case 'applied': return { kind: 'ok', code: 'noticeOk', params: { message: detail }, message: `Applied (${detail})` }
        case 'noop': return { kind: 'ok', code: 'noticeOk', params: { message: detail }, message: 'No changes' }
        case 'stale-preview': return { kind: 'stale', code: 'noticeStale', params: {}, message: 'Preview is stale; run Preview again.' }
        case 'pending': return { kind: 'pending', code: 'noticePending', params: { message: detail }, message: `Submitted, awaiting confirmation (${detail}). Quit and reopen DeepSeek Harness if a restart is required.` }
        case 'unknown': return { kind: 'pending', code: 'noticeUnknown', params: { message: detail }, message: `Outcome unknown (${detail}); refresh or reopen before treating it as done.` }
        default: return { kind: 'error', code: 'noticeError', params: { message: detail }, message: `${status}: ${detail}` }
      }
    }

    function createController({ call, pickDirectory = null }) {
      let state = {
        phase: 'loading',
        data: null,
        preview: null,
        error: null,
        busy: null,
        notice: null,
        draftBindingId: null,
        draftApproval: null,
        maskedConnectionFields: [],
        drafts: { baseUrl: '', collection: 'dsh备份', username: '', password: '', passphrase: '', pairWith: '', sourceRoot: '', vaultId: '', backupPassphrase: '', backupDirectory: '', backupExportDirectory: '', backupImportPath: '' },
        backup: null,
        backupPickerUnavailable: false,
        backupPreview: null,
        conflicts: {},
        resolvedChoices: null,
        seed: false,
        repairConfirmed: false,
        consentKey: null,
        repairConsentKey: null,
      }
      const listeners = new Set()
      const publish = (patch) => {
        state = { ...state, ...patch }
        for (const listener of listeners) listener()
      }

      function seedDrafts(data) {
        const webdav = data?.secrets?.webdav
        if (webdav?.configured === true && state.drafts.baseUrl === '' && state.drafts.username === '') {
          const masked = value => typeof value === 'string' && value.includes('[redacted]')
          const maskedBase = masked(webdav.baseUrl)
          const maskedConnectionFields = [
            ...(maskedBase ? ['baseUrl', 'collection'] : []),
            ...(masked(webdav.username) ? ['username'] : []),
            ...(masked(webdav.vaultId) ? ['vaultId'] : []),
          ]
          publish({
            maskedConnectionFields,
            draftBindingId: maskedConnectionFields.length === 0 && isOpaqueId(webdav.bindingId) ? [...webdav.bindingId] : null,
            drafts: {
              ...state.drafts,
              baseUrl: maskedBase ? '' : (webdav.baseUrl ?? ''),
              username: masked(webdav.username) ? '' : (webdav.username ?? ''),
              vaultId: masked(webdav.vaultId) ? '' : (webdav.vaultId ?? 'default'),
              collection: maskedBase ? '' : (collectionNameOf(webdav.baseUrl) ?? state.drafts.collection),
            },
          })
        }
      }

      function observationKey(preview = state.preview, data = state.data) {
        const plan = preview?.plan
        const observation = preview?.observation
        const confirmation = preview?.confirmation
        const headGeneration = observation?.headGeneration ?? confirmation?.headGeneration ?? null
        const confirmationTag = observation?.confirmationTag ?? confirmation?.tag ?? null
        const webdav = data?.secrets?.webdav
        return JSON.stringify({
          planRevision: observation?.planRevision ?? plan?.revision ?? null,
          observationId: isOpaqueId(preview?.observationId) ? preview.observationId : null,
          mode: plan?.mode ?? data?.settings?.mode ?? null,
          headGeneration,
          confirmationTag,
          deviceId: data?.sync?.deviceId ?? null,
          connection: webdav?.configured === true ? [webdav.baseUrl ?? null, webdav.username ?? null, webdav.vaultId ?? 'default'] : null,
          categories: plan?.categories ?? data?.settings?.categories ?? null,
          firstJoin: plan?.firstJoin === true,
          firstJoinAuthority: plan?.firstJoinAuthority ?? null,
          digests: plan?.digests ?? null,
        })
      }

      function repairConsentKeyOf(data = state.data) {
        const remote = data?.sync?.remote
        const invalid = remote?.invalid
        if (invalid === null || typeof invalid !== 'object' || Array.isArray(invalid)) return null
        const tag = invalid.confirmationTag ?? remote.confirmationTag
        if (typeof remote.headGeneration !== 'string' || typeof tag !== 'string') return null
        return JSON.stringify({
          deviceId: data?.sync?.deviceId ?? null,
          headGeneration: remote.headGeneration,
          confirmationTag: tag,
          reason: invalid.reason ?? null,
        })
      }

      function reconcileConsent() {
        if (state.preview === null) {
          if (state.consentKey !== null || state.repairConsentKey !== null) {
            publish({ consentKey: null, conflicts: {}, resolvedChoices: null, seed: false, repairConsentKey: null, repairConfirmed: false })
          }
          return
        }
        const key = observationKey()
        const repairKey = repairConsentKeyOf()
        const patch = {}
        if (key !== state.consentKey) {
          patch.consentKey = key
          patch.conflicts = {}
          patch.resolvedChoices = null
          patch.seed = false
          patch.repairConsentKey = repairKey
          patch.repairConfirmed = false
        } else if (repairKey !== state.repairConsentKey) {
          patch.repairConsentKey = repairKey
          patch.repairConfirmed = false
        }
        if (Object.keys(patch).length > 0) publish(patch)
      }

      function resetConsent() {
        publish({ conflicts: {}, resolvedChoices: null, seed: false, repairConfirmed: false, consentKey: null, repairConsentKey: null })
      }
      function clearPreviewConsent() {
        publish({ preview: null, conflicts: {}, resolvedChoices: null, seed: false, repairConfirmed: false, consentKey: null, repairConsentKey: null })
      }

      function clearReceipts(data) {
        if (data === null || data === undefined) return data
        return {
          ...data,
          undoRevision: null,
          undoAvailable: false,
          lastRestore: null,
          restoreAvailable: false,
          settings: data.settings == null ? data.settings : { ...data.settings, undoRevision: null, lastRestore: null },
          sync: data.sync === null || data.sync === undefined ? data.sync : {
            ...data.sync,
            undoAvailable: false,
            undoRevision: null,
            restoreAvailable: false,
            restoreRevision: null,
          },
        }
      }

      function reconcileSavedConnection(saved, drafts, expected) {
        const data = state.data
        const bindingChanged = saved.bindingChanged !== false
        if (data !== null) {
          const next = bindingChanged ? clearReceipts(data) : data
          const sync = bindingChanged && next.sync != null
            ? { ...next.sync, connected: false, paired: false, remote: null }
            : next.sync
          publish({ data: {
            ...next,
            sync,
            lanApprovals: Array.isArray(next.lanApprovals) ? next.lanApprovals.map(approval => ({ ...approval, active: sameOpaqueId(approval.id, saved.activeApprovalId) })) : next.lanApprovals,
            preview: { valid: false, invalidated: true, planRevision: null, headGeneration: null },
            secrets: { ...next.secrets, webdav: { configured: true, baseUrl: saved.baseUrl, username: saved.username, vaultId: saved.vaultId ?? 'default', namespace: saved.namespace ?? `dshsync/v1/${saved.vaultId ?? 'default'}/`, ...(isOpaqueId(saved.bindingId) ? { bindingId: [...saved.bindingId] } : {}), ...(saved.allowInsecureHttp === true ? { allowInsecureHttp: true } : {}) } },
          } })
        }
        publish({
          drafts: { ...state.drafts, baseUrl: expected ?? drafts.baseUrl, collection: collectionNameOf(expected) ?? drafts.collection, username: drafts.username, vaultId: drafts.vaultId, password: '' },
          draftBindingId: isOpaqueId(saved.bindingId) ? [...saved.bindingId] : null,
          maskedConnectionFields: [],
          ...(bindingChanged ? { collection: null } : {}),
        })
        clearPreviewConsent()
      }

      function reconcileAuthority(data) {
        const patch = {}
        if (state.draftBindingId !== null && !sameOpaqueId(state.draftBindingId, data?.secrets?.webdav?.bindingId)) patch.draftBindingId = null
        if (state.draftApproval !== null && (!Array.isArray(data?.lanApprovals)
          || !data.lanApprovals.some(approval => sameOpaqueId(approval?.id, state.draftApproval.id)))) patch.draftApproval = null
        if (Object.keys(patch).length > 0) publish(patch)
      }

      function reconcileApprovalUpdate(result, settingsOverride) {
        const data = state.data
        if (data === null) return
        const status = result?.status !== null && typeof result?.status === 'object' ? result.status : null
        const settings = status?.settings ?? settingsOverride ?? result?.settings ?? data.settings
        const lanApprovals = Array.isArray(status?.lanApprovals) ? status.lanApprovals : data.lanApprovals
        const next = { ...data, ...status, settings, mode: settings.mode, lanApprovals }
        publish({ data: next })
        reconcileAuthority(next)
        reconcilePreviewValidity(next)
        reconcileConsent()
      }

      function reconcilePreviewValidity(data) {
        const validity = data?.preview
        if (state.preview === null) return
        if (!validity || typeof validity !== 'object' || Array.isArray(validity)) return
        if (Object.hasOwn(validity, 'valid') && validity.valid === false) {
          clearPreviewConsent()
          return
        }
        if (validity.invalidated === true) {
          clearPreviewConsent()
          return
        }
        if (validity.valid === true && !sameOpaqueId(state.preview?.observationId, validity.observationId)) {
          clearPreviewConsent()
          return
        }
        const currentRevision = state.preview?.observation?.planRevision
        if (validity.valid === true && typeof currentRevision === 'string' && typeof validity.planRevision === 'string' && currentRevision !== validity.planRevision) {
          clearPreviewConsent()
        }
      }

      function adoptOwnerStatus(data) {
        publish({ data })
        reconcileAuthority(data)
        reconcilePreviewValidity(data)
        reconcileConsent()
      }

      function bindingOf() {
        const observationId = state.preview?.observationId
        if (!isOpaqueId(observationId)) return null
        const observation = state.preview?.observation
        if (typeof observation?.headGeneration === 'string' && typeof observation?.confirmationTag === 'string') {
          return { expectedHeadGeneration: observation.headGeneration, confirmationTag: observation.confirmationTag, expectedObservationId: [...observationId] }
        }
        const confirmation = state.preview?.confirmation
        if (typeof confirmation?.headGeneration === 'string' && typeof confirmation?.tag === 'string') {
          return { expectedHeadGeneration: confirmation.headGeneration, confirmationTag: confirmation.tag, expectedObservationId: [...observationId] }
        }
        return null
      }

      function repairBindingOf() {
        const remote = state.data?.sync?.remote
        const invalid = remote?.invalid
        if (invalid === null || typeof invalid !== 'object' || Array.isArray(invalid)) return null
        const tag = invalid.confirmationTag ?? remote.confirmationTag
        if (typeof remote.headGeneration === 'string' && typeof tag === 'string') {
          return { expectedHeadGeneration: remote.headGeneration, confirmationTag: tag }
        }
        return null
      }

      async function resolveBackupDirectory(draftField, requiredNotice) {
        if (state.backupPickerUnavailable) {
          const path = state.drafts[draftField]
          if (typeof path === 'string' && path.startsWith('/')) return path
          publish({ notice: { kind: 'error', code: requiredNotice, message: en[requiredNotice] } })
          return null
        }
        if (typeof pickDirectory === 'function') {
          try {
            const path = await pickDirectory()
            return typeof path === 'string' && path.length > 0 ? path : null
          } catch (error) {
            const missingService = error?.code === 'directoryPickerController'
              || String(error?.message ?? error).includes('active Service "directoryPickerController" is unavailable')
            if (!missingService) throw error
          }
        }
        publish({
          backupPickerUnavailable: true,
          notice: { kind: 'error', code: 'backupPickerUnavailable', message: en.backupPickerUnavailable },
        })
        return null
      }

      const controller = {
        getSnapshot: () => state,
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        setDraft(field, value) {
          const changesBinding = ['baseUrl', 'collection', 'username', 'password', 'vaultId'].includes(field) && state.drafts[field] !== value
          publish({ drafts: { ...state.drafts, [field]: value }, maskedConnectionFields: state.maskedConnectionFields.filter(entry => entry !== field), ...(changesBinding ? { draftBindingId: null } : {}) })
        },
        setSeed(value) {
          if (state.consentKey === null) return
          publish({ seed: value === true })
        },
        setRepairConfirmed(value) {
          if (value === true && repairConsentKeyOf() === null) return
          publish({ repairConfirmed: value === true, repairConsentKey: repairConsentKeyOf() })
        },
        selectConflict(key, choice) {
          if (state.consentKey === null) return
          const conflicts = { ...state.conflicts }
          if (choice === undefined) delete conflicts[key]
          else conflicts[key] = choice
          publish({ conflicts })
        },

        async run(key, operation, options = {}) {
          publish({ busy: key, notice: options.preserveNotice === true ? state.notice : null })
          try {
            await operation()
          } catch (error) {
            if ((key === 'saveConnection' || key === 'connectAndProvision') && error?.code === 'DSHSYNC_INSECURE_HTTP_NOT_ALLOWED') {
              publish({ draftApproval: null })
            }
            publish({ notice: { kind: 'error', code: 'noticeError', params: { message: error?.message ?? String(error) }, message: error?.message ?? String(error) } })
          } finally {
            publish({ busy: null })
          }
        },

        async load() {
          publish({ phase: 'loading', error: null })
          try {
            const data = await call('status')
            publish({ phase: 'ready', data })
            reconcileAuthority(data)
            reconcilePreviewValidity(data)
            reconcileConsent()
            seedDrafts(data)
            try { publish({ backup: await call('backupStatus') }) } catch { publish({ backup: { available: false, reason: 'backup-unavailable' } }) }
          } catch (error) {
            publish({ phase: 'error', error: error?.message ?? String(error) })
            return
          }
          if (state.data?.coordinator?.available === true) {
            try {
              await controller.preview({ silent: true })
            } catch {
              // A preview failure leaves the status usable and the notice visible.
            }
          }
        },

        async refreshStatus() {
          return await controller.run('refresh', async () => {
            const data = await call('status')
            publish({ phase: 'ready', data, error: null })
            reconcileAuthority(data)
            reconcilePreviewValidity(data)
            reconcileConsent()
            seedDrafts(data)
            try { publish({ backup: await call('backupStatus') }) } catch { /* keep previous bounded state */ }
          }, { preserveNotice: true })
        },

        async preview({ silent = false } = {}) {
          const data = state.data
          const binding = data?.secrets?.webdav
          const payload = {
            silent,
            categories: data?.settings?.categories ?? { plugins: true, instructions: true, skills: true },
            mode: data?.settings?.mode ?? 'follow-server',
            ...(isOpaqueId(binding?.bindingId) ? { expectedBindingId: [...binding.bindingId] } : {}),
          }
          if (typeof state.preview?.observation?.planRevision === 'string') payload.planRevision = state.preview.observation.planRevision
          if (typeof state.preview?.observation?.headGeneration === 'string') payload.expectedHeadGeneration = state.preview.observation.headGeneration
          clearPreviewConsent()
          const stale = () => {
            clearPreviewConsent()
            publish({ notice: { kind: 'stale', code: 'noticeStale', params: {}, message: 'The preview is no longer valid; run Preview again.' } })
            return null
          }
          let result
          try {
            result = await call('preview', payload)
          } catch (error) {
            if (error?.code !== 'DSHSYNC_RECONNECT_REQUIRED') throw error
            try {
              const status = await call('status')
              if (state.data === data) adoptOwnerStatus(status)
            } catch { /* The old preview remains disarmed. */ }
            return stale()
          }
          const status = await call('status')
          if (state.data !== data) return stale()
          const validBinding = sameSavedBinding(binding, status?.secrets?.webdav)
          const ownerPreview = status?.preview
          const revision = result?.observation?.planRevision ?? result?.plan?.revision
          const validRevision = typeof ownerPreview?.planRevision !== 'string' || typeof revision !== 'string' || ownerPreview.planRevision === revision
          const validObservation = sameOpaqueId(result?.observationId, ownerPreview?.observationId)
          adoptOwnerStatus(status)
          if (!validBinding || ownerPreview?.valid !== true || ownerPreview?.invalidated === true || !validRevision || !validObservation) return stale()
          publish({ preview: result })
          reconcileConsent()
          return result
        },

        async saveConnection() {
          await controller.run('saveConnection', async () => {
            if (state.maskedConnectionFields.length > 0) throw new Error(`Re-enter ${state.maskedConnectionFields.join(', ')} before saving the connection`)
            const drafts = { ...state.drafts }
            const expected = effectiveDestination({ drafts })
            const result = await call('saveWebDav', {
              baseUrl: drafts.baseUrl,
              collection: drafts.collection === '' ? undefined : drafts.collection,
              username: drafts.username,
              password: drafts.password,
              vaultId: drafts.vaultId.trim() === '' ? 'default' : drafts.vaultId.trim(),
            })
            reconcileSavedConnection(result, drafts, expected)
            publish({ notice: { kind: 'ok', message: 'WebDAV connection saved' } })
          })
        },

        /**
         * The native Connect flow: save the connection, then provision the
         * collection on the destination that was just saved. The expected
         * destination is asserted, so a binding that changed in between is
         * refused instead of provisioned.
         */
        async connectAndProvision() {
          await controller.run('connectAndProvision', async () => {
            if (state.maskedConnectionFields.length > 0) throw new Error(`Re-enter ${state.maskedConnectionFields.join(', ')} before saving the connection`)
            const drafts = { ...state.drafts }
            const expected = effectiveDestination({ drafts })
            const submittedPassword = drafts.password
            const saved = await call('saveWebDav', {
              baseUrl: drafts.baseUrl,
              collection: drafts.collection === '' ? undefined : drafts.collection,
              username: drafts.username,
              password: submittedPassword,
              vaultId: drafts.vaultId.trim() === '' ? 'default' : drafts.vaultId.trim(),
            })
            reconcileSavedConnection(saved, drafts, expected)
            try {
              if (expected === null) throw new Error('Enter a valid server address and folder before creating it')
              if (!isOpaqueId(saved.bindingId)) throw new Error('Save the connection before creating its folder')
              const result = await call('provisionWebDavCollection', {
                collection: collectionNameOf(expected) ?? undefined,
                expectedUrl: expected,
                expectedBindingId: [...saved.bindingId],
              })
              publish({
                collection: result,
                notice: { kind: 'ok', message: result?.created === true ? 'The backup folder on the server is ready' : 'The backup folder already exists on the server and is confirmed usable' },
              })
            } catch (error) {
              const raw = error?.message ?? String(error)
              const message = submittedPassword.length > 0 ? String(raw).split(submittedPassword).join('[redacted]') : String(raw)
              publish({ notice: { kind: 'error', code: 'noticeConnectionSavedCreateFailed', params: { message }, message: `Connection saved, but the server folder could not be created or verified: ${message}` } })
            }
          })
        },

        async provisionCollection() {
          await controller.run('provisionCollection', async () => {
            const expectedUrl = effectiveDestination(state)
            if (expectedUrl === null) throw new Error('Enter a valid server address and folder before creating it')
            if (!isOpaqueId(state.draftBindingId)) throw new Error('Save the connection before creating its folder')
            const result = await call('provisionWebDavCollection', {
              collection: state.drafts.collection === '' ? undefined : state.drafts.collection,
              expectedUrl,
              expectedBindingId: [...state.draftBindingId],
            })
            publish({
              collection: result,
              notice: {
                kind: 'ok',
                message: result?.created === true ? 'The backup folder on the server is ready' : 'The backup folder already exists on the server and is confirmed usable',
              },
            })
          })
        },

        async forgetConnection() {
          await controller.run('forgetConnection', async () => {
            const result = await call('forgetWebDav')
            publish({ maskedConnectionFields: [], draftBindingId: null, draftApproval: null })
            const data = state.data
            if (data !== null) {
              const next = clearReceipts(data)
              const sync = next.sync == null ? next.sync : { ...next.sync, connected: false, paired: false, remote: null, devices: [], upgradeFirst: null }
              publish({ data: { ...next, sync, lanApprovals: Array.isArray(next.lanApprovals) ? next.lanApprovals.map(approval => ({ ...approval, active: false })) : next.lanApprovals, secrets: { ...next.secrets, webdav: result.webdav ?? { configured: false } } }, drafts: { ...state.drafts, password: '' } })
              clearPreviewConsent()
              reconcileConsent()
            } else {
              publish({ drafts: { ...state.drafts, password: '' } })
            }
            publish({ notice: { kind: 'ok', message: 'WebDAV connection removed' } })
          })
        },

        async savePassphrase() {
          await controller.run('savePassphrase', async () => {
            const result = await call('savePassphrase', { passphrase: state.drafts.passphrase })
            const data = state.data
            if (data !== null) {
              publish({ data: { ...data, secrets: { ...data.secrets, passphrase: result.passphrase ?? { configured: true } } } })
            }
            clearPreviewConsent()
            publish({ drafts: { ...state.drafts, passphrase: '' }, notice: { kind: 'ok', message: 'Passphrase saved' } })
          })
        },

        async forgetPassphrase() {
          await controller.run('forgetPassphrase', async () => {
            const result = await call('forgetPassphrase')
            const data = state.data
            if (data !== null) {
              publish({ data: { ...data, secrets: { ...data.secrets, passphrase: result.passphrase ?? { configured: false } } } })
            }
            clearPreviewConsent()
            publish({ drafts: { ...state.drafts, passphrase: '' }, notice: { kind: 'ok', message: 'Passphrase removed' } })
          })
        },

        async apply() {
          await controller.run('apply', async () => {
            const plan = state.preview?.plan
            if (plan === undefined || plan === null) {
              publish({ notice: { kind: 'error', message: 'Run Preview before syncing' } })
              return
            }
            const confirmation = state.preview?.confirmation ?? {}
            const modeBlocked = state.preview?.firstSeed?.modeChangeRequired === true
            const firstPull = confirmation.firstPullConfirmationRequired === true || confirmation.requiredInput === 'confirmFirstPull'
            const seedRequired = confirmation.seedRequired === true
              || confirmation.requiredInput === 'seed'
              || (plan.firstJoin === true && (plan.firstJoinAuthority === 'local' || (plan.summary?.push ?? 0) > 0))
            const confirmableNoop = plan.status === 'noop' && firstPull
            if (plan.status !== 'ready' && plan.status !== 'conflict' && !confirmableNoop) {
              publish({ notice: { kind: 'error', message: `The plan is ${plan.status}; nothing was applied` } })
              return
            }
            if (!isOpaqueId(state.preview?.observationId) || observationKey() !== state.consentKey) {
              publish({ notice: { kind: 'error', message: 'The preview or connection changed; run Preview again before syncing' } })
              resetConsent()
              return
            }
            const planConflicts = plan.conflicts ?? []
            const missingChoice = planConflicts.some(conflict => state.conflicts[conflict.key] === undefined)
            if (missingChoice) {
              publish({ notice: { kind: 'error', message: 'Choose an option for every conflict before syncing' } })
              return
            }
            if (modeBlocked) {
              publish({ notice: { kind: 'error', message: 'The server snapshot is empty. Follow mode only reads; switch Mode to Two-way, preview again, then confirm the seed.' } })
              return
            }
            if ((seedRequired || firstPull) && state.seed !== true) {
              publish({ notice: { kind: 'error', message: 'First use needs the explicit confirmation shown in the preview' } })
              return
            }
            const choices = Array.isArray(state.resolvedChoices)
              ? state.resolvedChoices
              : planConflicts.map(conflict => ({ key: conflict.key, choice: state.conflicts[conflict.key] }))
            const seed = seedRequired && state.seed === true
            const confirmFirstPull = firstPull && state.seed === true
            const applyRevision = state.preview?.observation?.planRevision ?? plan.revision
            const observationId = [...state.preview.observationId]
            const applyData = state.data
            let result
            try {
              result = await call('apply', { revision: applyRevision, choices, seed, confirmFirstPull, expectedObservationId: observationId })
            } catch (error) {
              if (error?.code === 'DSHSYNC_RECONNECT_REQUIRED' || error?.code === 'stale-preview') {
                clearPreviewConsent()
                publish({ notice: { kind: 'stale', code: 'noticeStale', params: {}, message: 'The preview is no longer valid; run Preview again.' } })
                await controller.refreshStatus()
                return
              }
              throw error
            }
            if (result?.status === 'stale-preview') {
              clearPreviewConsent()
              publish({ notice: noticeForStatus(result.status, result) })
              await controller.refreshStatus()
              return
            }
            const willAdoptPlan = result?.status !== 'applied' && result?.status !== 'noop' && result?.plan != null
            if (result?.status === 'applied' || result?.status === 'noop' || willAdoptPlan) {
              let status
              try {
                status = await call('status')
              } catch {
                clearPreviewConsent()
                if (state.data === applyData) publish({ data: clearReceipts(state.data) })
                publish({ notice: { kind: 'pending', message: 'Sync returned a result, but the current connection status could not be verified; refresh before continuing.' } })
                return
              }
              if (state.data !== applyData) {
                clearPreviewConsent()
                publish({ notice: { kind: 'stale', code: 'noticeStale', params: {}, message: 'The connection changed; refresh before continuing.' } })
                return
              }
              const validBinding = sameSavedBinding(applyData?.secrets?.webdav, status?.secrets?.webdav)
              const ownerPreview = status?.preview
              const revision = result?.observation?.planRevision ?? result?.plan?.revision
              const validRevision = typeof ownerPreview?.planRevision !== 'string' || typeof revision !== 'string' || ownerPreview.planRevision === revision
              adoptOwnerStatus(status)
              if (!validBinding || (willAdoptPlan && (ownerPreview?.valid !== true || ownerPreview?.invalidated === true || !validRevision || !sameOpaqueId(observationId, ownerPreview?.observationId)))) {
                clearPreviewConsent()
                publish({ notice: { kind: 'stale', code: 'noticeStale', params: {}, message: 'The connection or preview changed; run Preview again.' } })
                return
              }
            }
            publish({ notice: noticeForStatus(result?.status, result) })
            if (result?.status === 'applied' || result?.status === 'noop') {
              publish({ preview: null })
              resetConsent()
            } else if (result?.plan !== undefined && result.plan !== null) {
              const nextPlan = { ...result.plan, revision: result.plan.revision ?? result.planRevision ?? result.observation?.planRevision }
              const nextPreview = {
                plan: nextPlan,
                observation: result.observation,
                observationId,
                confirmation: result.confirmation,
                localOnly: result.localOnly,
                status: result.status,
                code: result.code,
                message: result.message,
              }
              publish({
                preview: nextPreview,
                consentKey: observationKey(nextPreview),
                conflicts: {},
                resolvedChoices: choices,
                seed: false,
                repairConfirmed: false,
              })
            } else {
              if (['pending', 'unknown', 'stale-preview', 'failed'].includes(result?.status)) clearPreviewConsent()
              resetConsent()
              await controller.refreshStatus()
              const data = state.data
              if (data !== null && result?.transaction !== undefined) {
                publish({ data: { ...data, transaction: result.transaction } })
              }
            }
          })
        },

        async undo() {
          await controller.run('undo', async () => {
            const data = state.data
            const revision = undoRevisionOf(data)
            if (typeof revision !== 'string' || revision.length === 0) {
              publish({ notice: { kind: 'error', message: 'There is no recorded change to undo' } })
              return
            }
            const result = await call('undo', { revision })
            publish({ notice: noticeForStatus(result?.status === 'undone' ? 'applied' : result?.status, result) })
            if (result?.status === 'undone') {
              const data = state.data
              clearPreviewConsent()
              if (data !== null) publish({ data: { ...data, undoRevision: null, lastResult: { at: new Date().toISOString(), status: 'undone' } } })
            }
            await controller.refreshStatus()
          })
        },

        async restore() {
          await controller.run('restore', async () => {
            if (state.preview?.plan === undefined || state.preview?.plan === null) {
              publish({ notice: { kind: 'error', message: 'Run Preview first so the restore binds to a validated observation' } })
              return
            }
            if (observationKey() !== state.consentKey) {
              publish({ notice: { kind: 'error', message: 'The preview or connection changed; run Preview again' } })
              resetConsent()
              return
            }
            const binding = bindingOf()
            if (binding === null) {
              publish({ notice: { kind: 'error', message: 'The preview has no validated head generation to restore' } })
              return
            }
            let result
            try {
              result = await call('restore', binding)
            } catch (error) {
              if (error?.code === 'dshsync/stale-preview' || error?.code === 'DSHSYNC_RECONNECT_REQUIRED' || error?.code === 'stale-preview') {
                clearPreviewConsent()
                publish({ notice: { kind: 'stale', code: 'noticeStale', params: {}, message: 'The preview is no longer valid; run Preview again.' } })
                await controller.refreshStatus()
                return
              }
              throw error
            }
            if (result?.status === 'stale-preview') {
              clearPreviewConsent()
              publish({ notice: noticeForStatus(result.status, result) })
              await controller.refreshStatus()
              return
            }
            publish({ notice: noticeForStatus(result?.status === 'restored' ? 'applied' : result?.status, result) })
            if (result?.status === 'restored') {
              await controller.refreshStatus()
            } else {
              clearPreviewConsent()
              await controller.refreshStatus()
              const data = state.data
              if (data !== null && result?.transaction !== undefined) {
                publish({ data: { ...data, transaction: result.transaction } })
              }
            }
          })
        },

        async restoreUndo() {
          await controller.run('restoreUndo', async () => {
            const stored = state.data?.lastRestore
            const restoreAvailable = state.data?.sync?.restoreAvailable
            const restoreRevision = restoreAvailable === false
              ? null
              : (state.data?.sync?.restoreRevision ?? stored?.restoreRevision ?? stored?.undoRevision)
            const result = await call('restoreUndo', typeof restoreRevision === 'string' ? { restoreRevision } : {})
            publish({ notice: noticeForStatus(result?.status === 'undone' ? 'applied' : result?.status, result) })
            if (result?.status === 'undone') {
              const data = state.data
              clearPreviewConsent()
              if (data !== null) publish({ data: { ...data, lastRestore: null } })
            }
            await controller.refreshStatus()
          })
        },

        async recover() {
          await controller.run('recover', async () => {
            const result = await call('recover', {})
            publish({ notice: noticeForStatus(result?.status === 'applied' ? 'applied' : result?.status, result) })
            clearPreviewConsent()
            await controller.refreshStatus()
          })
        },

        async repair() {
          await controller.run('repair', async () => {
            const binding = repairBindingOf()
            if (binding === null) {
              publish({ notice: { kind: 'error', message: 'There is no invalid remote head to repair' } })
              return
            }
            if (state.repairConsentKey === null || state.repairConsentKey !== repairConsentKeyOf() || state.repairConfirmed !== true) {
              publish({ notice: { kind: 'error', message: 'Confirm the current invalid head before uploading a repair' } })
              return
            }
            const result = await call('repairRemote', binding)
            publish({ notice: noticeForStatus(result?.status === 'repaired' ? 'applied' : result?.status, result) })
            if (result?.status === 'repaired' || result?.status === 'pending' || result?.status === 'unknown') {
              clearPreviewConsent()
              await controller.refreshStatus()
            }
          })
        },

        async setCategory(category, value) {
          await controller.run('setCategory', async () => {
            const result = await call('updateSettings', { categories: { [category]: value } })
            const data = state.data
            if (data !== null) {
              const settings = result?.settings !== undefined
                ? { ...result.settings, categories: { ...result.settings.categories, [category]: value } }
                : { ...data.settings, categories: { ...data.settings.categories, [category]: value } }
              reconcileApprovalUpdate(result, settings)
            }
            await controller.preview({ silent: true })
          })
        },

        async copyNamespace() {
          const text = state.data?.secrets?.webdav?.namespace
          if (typeof text !== 'string' || text.length === 0) {
            publish({ notice: { kind: 'error', message: 'There is no WebDAV namespace to copy' } })
            return
          }
          try {
            await navigator.clipboard.writeText(text)
            publish({ notice: { kind: 'ok', message: 'Namespace copied' } })
          } catch {
            publish({ notice: { kind: 'error', message: 'Clipboard is unavailable; select the namespace text instead' } })
          }
        },

        async addSourceRoot() {
          await controller.run('addSourceRoot', async () => {
            const path = state.drafts.sourceRoot.trim()
            if (path.length === 0) {
              publish({ notice: { kind: 'error', message: 'Enter an absolute library directory' } })
              return
            }
            const current = state.data?.settings?.approvedSourceRoots ?? []
            if (current.includes(path)) {
              publish({ notice: { kind: 'error', message: 'That source root is already approved' } })
              return
            }
            const roots = [...current, path]
            const result = await call('updateSettings', { approvedSourceRoots: roots })
            const data = state.data
            if (data !== null) {
              const settings = result?.settings !== undefined
                ? { ...result.settings, approvedSourceRoots: roots }
                : { ...data.settings, approvedSourceRoots: roots }
              reconcileApprovalUpdate(result, settings)
              publish({ drafts: { ...state.drafts, sourceRoot: '' } })
            }
            await controller.preview({ silent: true })
          })
        },

        async removeSourceRoot(path) {
          await controller.run('removeSourceRoot', async () => {
            const current = state.data?.settings?.approvedSourceRoots ?? []
            const roots = current.filter(root => root !== path)
            const result = await call('updateSettings', { approvedSourceRoots: roots })
            const data = state.data
            if (data !== null) {
              const settings = result?.settings !== undefined
                ? { ...result.settings, approvedSourceRoots: roots }
                : { ...data.settings, approvedSourceRoots: roots }
              reconcileApprovalUpdate(result, settings)
            }
            await controller.preview({ silent: true })
          })
        },

        async setInterval(intervalMinutes) {
          await controller.run('setInterval', async () => {
            const result = await call('updateSettings', { autoIntervalMinutes: intervalMinutes })
            const data = state.data
            if (data !== null) {
              const settings = result?.settings ?? { ...data.settings, autoIntervalMinutes: intervalMinutes, follow: intervalMinutes === 0 ? false : data.settings.follow }
              reconcileApprovalUpdate(result, settings)
            }
            await controller.preview({ silent: true })
          })
        },

        async setMode(mode) {
          await controller.run('setMode', async () => {
            const result = await call('updateSettings', { mode })
            const data = state.data
            if (data !== null) {
              const settings = result?.settings ?? { ...data.settings, mode }
              reconcileApprovalUpdate(result, settings)
            }
            await controller.preview({ silent: true })
          })
        },

        async setFollow(enabled) {
          await controller.run('setFollow', async () => {
            const intervalMinutes = state.data?.settings?.autoIntervalMinutes ?? 3
            let result
            try {
              result = await call('follow', { enabled, intervalMinutes })
            } finally {
              clearPreviewConsent()
            }
            const data = state.data
            if (data !== null) {
              publish({ data: { ...data, settings: { ...data.settings, follow: result.enabled }, mode: result.mode ?? data.settings.mode } })
            }
          })
        },

        async resumeFollow(key) {
          await controller.run('resumeFollow', async () => {
            if (typeof key !== 'string' || key.length === 0) {
              publish({ notice: { kind: 'error', message: 'Choose a local override to re-follow' } })
              return
            }
            const result = await call('resumeFollow', { key })
            publish({ notice: noticeForStatus(result?.status === 'noop' ? 'applied' : result?.status, result), preview: null })
            await controller.refreshStatus()
          })
        },

        async clearLastResult() {
          await controller.run('clearLastResult', async () => {
            await call('clearLastResult')
            const data = state.data
            if (data !== null) publish({ data: { ...data, lastResult: null, settings: { ...data.settings, lastResult: null } } })
          })
        },

        async approvePlainHttpEndpoint() {
          await controller.run('approvePlainHttpEndpoint', async () => {
            // The owner checks the plain-HTTP approval against the effective
            // child URL, so the page must approve that same URL.
            const endpoint = plainHttpEndpointOf(effectiveDestination(state) ?? '')
            if (endpoint === null) {
              publish({ notice: { kind: 'error', message: 'Enter a private-LAN http:// IPv4 address before approving it' } })
              return
            }
            const result = await call('updateSettings', { approvePlainHttpEndpoint: endpoint })
            reconcileApprovalUpdate(result)
            publish({ draftApproval: isOpaqueId(result?.approvalId) ? { endpoint, id: [...result.approvalId] } : null })
            clearPreviewConsent()
            publish({ notice: { kind: 'ok', code: 'noticeLanAllowed', params: {}, message: 'The LAN endpoint is allowed on this device' } })
            try { await controller.preview({ silent: true }) } catch { /* The permission remains saved. */ }
          })
        },

        async removePlainHttpEndpoint(endpoint) {
          await controller.run('removePlainHttpEndpoint', async () => {
            const canonical = typeof endpoint === 'string' && !endpoint.includes('[redacted]') ? plainHttpEndpointOf(endpoint) : null
            if (canonical === null) throw new Error('A masked endpoint cannot be removed from this view')
            const result = await call('updateSettings', { revokePlainHttpEndpoint: canonical })
            reconcileApprovalUpdate(result)
            clearPreviewConsent()
            publish({ notice: { kind: 'ok', code: 'noticeLanRemoved', params: {}, message: 'The LAN endpoint permission was removed' } })
            try { await controller.preview({ silent: true }) } catch { /* The permission remains removed. */ }
          })
        },

        async removePlainHttpApproval(id) {
          await controller.run('removePlainHttpEndpoint', async () => {
            if (!isOpaqueId(id)) throw new Error('Refresh the approval list before removing an endpoint')
            const result = await call('updateSettings', { revokePlainHttpApprovalId: [...id] })
            reconcileApprovalUpdate(result)
            clearPreviewConsent()
            publish({ notice: { kind: 'ok', code: 'noticeLanRemoved', params: {}, message: 'The LAN endpoint permission was removed' } })
            try { await controller.preview({ silent: true }) } catch { /* The permission remains removed. */ }
          })
        },

        async refreshBackup() {
          await controller.run('refreshBackup', async () => {
            const result = await call('backupStatus')
            publish({ backup: result })
          }, { preserveNotice: true })
        },

        async chooseBackupFolder() {
          await controller.run('chooseBackupFolder', async () => {
            const path = await resolveBackupDirectory('backupDirectory', 'backupDirectoryPathRequired')
            if (path === null) return
            const result = await call('backupSetDirectory', { path })
            publish({ backup: result, notice: { kind: 'ok', message: 'Backup folder saved' } })
          }, { preserveNotice: true })
        },

        async saveBackupPassphrase() {
          await controller.run('saveBackupPassphrase', async () => {
            const result = await call('backupSavePassphrase', { passphrase: state.drafts.backupPassphrase })
            publish({ backup: result, drafts: { ...state.drafts, backupPassphrase: '' }, notice: { kind: 'ok', message: 'Backup passphrase saved' } })
          })
        },

        async forgetBackupPassphrase() {
          await controller.run('forgetBackupPassphrase', async () => {
            const result = await call('backupForgetPassphrase')
            publish({ backup: result, drafts: { ...state.drafts, backupPassphrase: '' }, notice: { kind: 'ok', message: 'Backup passphrase removed' } })
          })
        },

        async setBackupFrequency(frequency) {
          await controller.run('setBackupFrequency', async () => {
            const current = state.backup?.settings ?? {}
            const result = await call('backupUpdateSettings', {
              enabled: frequency !== 'off',
              frequency,
              retain: current.retain ?? 7,
            })
            publish({ backup: result, notice: { kind: 'ok', message: 'Backup settings saved' } })
          })
        },

        async setBackupRetain(retain) {
          await controller.run('setBackupRetain', async () => {
            const current = state.backup?.settings ?? {}
            const result = await call('backupUpdateSettings', {
              enabled: current.enabled === true,
              frequency: current.frequency ?? 'off',
              retain,
            })
            publish({ backup: result, notice: { kind: 'ok', message: 'Backup settings saved' } })
          })
        },

        async backupNow() {
          await controller.run('backupNow', async () => {
            const result = await call('backupNow')
            publish({ backup: result, notice: { kind: 'ok', message: `Backup complete (${result?.run?.id ?? 'new version'})` } })
          })
        },

        async loadOlderBackupVersions() {
          await controller.run('loadOlderBackupVersions', async () => {
            const current = state.backup ?? {}
            const existing = Array.isArray(current.versions) ? current.versions : []
            const result = await call('backupList', { offset: existing.length, limit: 50 })
            const seen = new Set(existing.map(entry => entry.id))
            const appended = [...existing, ...(result.versions ?? []).filter(entry => !seen.has(entry.id))]
            publish({ backup: { ...current, versions: appended, versionsTotal: result.total ?? current.versionsTotal ?? appended.length, versionsOffset: 0, versionsLimit: result.limit ?? 50 } })
          })
        },

        async verifyBackupVersion(id) {
          await controller.run('verifyBackupVersion', async () => {
            const result = await call('backupVerifyVersion', { id })
            const current = state.backup ?? {}
            let latest = null
            try { latest = await call('backupStatus') } catch { latest = null }
            const baseBackup = latest ?? current
            const existing = Array.isArray(baseBackup.versions) ? baseBackup.versions : []
            const nextRows = existing.some(entry => entry.id === result.verified?.id)
              ? existing.map(entry => entry.id === result.verified?.id ? { ...entry, ...result.verified } : entry)
              : [result.verified, ...existing]
            publish({ backup: { ...baseBackup, versions: nextRows }, notice: result.verified?.status === 'ok'
              ? { kind: 'ok', message: 'Backup version verified' }
              : { kind: 'error', message: result.verified?.reason ?? result.verified?.status ?? 'Backup version is not usable' } })
          })
        },

        async exportBackupVersion(id) {
          await controller.run('exportBackupVersion', async () => {
            const destinationDir = await resolveBackupDirectory('backupExportDirectory', 'backupExportDirectoryPathRequired')
            if (destinationDir === null) return
            const result = await call('backupExport', { id, destinationDir })
            publish({ notice: { kind: 'ok', message: `Exported ${result.filename} (${result.sizeBytes} bytes)` } })
          }, { preserveNotice: true })
        },

        async previewBackupImport() {
          await controller.run('previewBackupImport', async () => {
            const path = state.drafts.backupImportPath.trim()
            if (path.length === 0) {
              publish({ notice: { kind: 'error', message: 'Enter the absolute path of an encrypted backup file' } })
              return
            }
            const result = await call('backupImportPreview', { path })
            publish({ backupPreview: result, notice: result.ok === true
              ? { kind: 'ok', message: `Validation: ${result.preview?.itemCount ?? 0} items / ${result.preview?.fileCount ?? 0} files` }
              : { kind: 'error', message: result.code ?? 'Import validation failed' } })
          })
        },

        async pairDevice() {
          await controller.run('pairDevice', async () => {
            const own = state.data?.sync?.deviceId
            const others = state.drafts.pairWith.split(/[,\s]+/).map(value => value.trim()).filter(Boolean)
            if (others.length === 0 || typeof own !== 'string' || own.length === 0) {
              publish({ notice: { kind: 'error', message: 'Enter the other device ID; this device ID alone cannot establish a pair' } })
              return
            }
            const pairWith = [...new Set([own, ...others])]
            clearPreviewConsent()
            const result = await call('connect', { pairWith })
            if (result?.paired !== true) {
              publish({ notice: { kind: 'error', message: result?.code ?? result?.status ?? 'Device pairing was not confirmed' } })
              await controller.refreshStatus()
              return
            }
            if (state.data !== null) {
              publish({ drafts: { ...state.drafts, pairWith: '' }, notice: { kind: 'ok', message: 'Device pairing confirmed' } })
              await controller.refreshStatus()
            }
          })
        },

        bindingOf,
        repairBindingOf,
      }
      return controller
    }

    function createPage({ React, primitives }) {
      const { Button, Input, Switch, SegmentedControl, Tag } = primitives

      function Field({ label, children }) {
        return h('label', { className: 'dshsync-field' }, h('span', null, label), children)
      }

      function renderNotice(snapshot, t) {
        if (snapshot.notice === null) return null
        const text = snapshot.notice.code !== undefined
          ? tr(t, snapshot.notice.code, snapshot.notice.params)
          : snapshot.notice.message
        return h('div', { className: 'dshsync-notice', 'data-kind': snapshot.notice.kind, role: 'status' }, text)
      }

      function renderStatus(snapshot, t, controller) {
        const data = snapshot.data
        if (data === null || data === undefined) return null
        const desktop = data.desktop ?? {}
        const sync = data.sync ?? null
        const transaction = data.transaction ?? sync?.transaction ?? null
        const last = data.lastResult ?? null
        const lastRestore = data.lastRestore ?? null
        const webdav = data.secrets?.webdav
        const passphrase = data.secrets?.passphrase
        return h('section', { className: 'dshsync-section' },
          h('h3', null, t('statusHeading')),
          h('div', { className: 'dshsync-row' },
            h(Tag, { tone: desktop.supported ? 'success' : 'danger' }, tr(t, 'desktopValue', { profile: desktop.profile ?? t('unknown'), platform: desktop.platform ?? t('unknown'), version: desktop.version ?? t('unknown') })),
            h(Tag, { tone: webdav?.configured ? 'success' : 'warning' }, `${t('connection')}: ${webdav?.configured ? t('configured') : t('missing')}`),
            h(Tag, { tone: passphrase?.configured ? 'success' : 'warning' }, `${t('passphrase')}: ${passphrase?.configured ? t('configured') : t('missing')}`),
            h(Button, { size: 'sm', variant: 'outline', onClick: () => { void controller.refreshStatus() } }, t('refresh'))),
          desktop.supported === false ? h('p', { className: 'dshsync-hint' }, t('unsupported')) : null,
          data.coordinator?.available === false
            ? h('p', { className: 'dshsync-hint' }, tr(t, 'coordinatorUnavailable', { reason: data.coordinator.reason ?? t('unknown') }))
            : null,
          last !== null
            ? h('div', { className: 'dshsync-item' },
              h('span', null, `${t('lastResult')}: ${last.status}${last.code !== undefined ? ` · ${last.code}` : ''}${last.message !== undefined ? ` · ${last.message}` : ''}${last.replacement !== undefined ? ` · ${t('replacement')} ${JSON.stringify(last.replacement)}` : ''}`),
              h(Button, { size: 'sm', variant: 'ghost', onClick: () => { void controller.clearLastResult() } }, t('clear')))
            : h('p', { className: 'dshsync-hint' }, t('noResult')),
          lastRestore !== null ? h('p', { className: 'dshsync-hint' }, `${t('lastRestore')}: ${lastRestore.status} (${lastRestore.revision ?? t('unknown')})`) : null,
          transaction?.state === 'pending'
            ? h('p', { className: 'dshsync-hint' }, tr(t, 'transactionPending', { reason: transaction.reason ?? t('unknown') }))
            : null,
          transaction?.state === 'unknown'
            ? h('p', { className: 'dshsync-hint' }, tr(t, 'transactionUnknown', { reason: transaction.reason ?? t('unknown') }))
            : null,
          transaction?.restartRequired === true || transaction?.state === 'pending'
            ? h('p', { className: 'dshsync-hint' }, t('restart'))
            : null)
      }

      function renderConnection(snapshot, t, controller) {
        const data = snapshot.data
        const webdav = data?.secrets?.webdav
        const passphrase = data?.secrets?.passphrase
        const allowedPlain = data?.settings?.allowPlainHttpEndpoints ?? []
        const approvals = Array.isArray(data?.lanApprovals) && data.lanApprovals.every(approval => typeof approval?.endpoint === 'string')
          ? data.lanApprovals
          : allowedPlain.filter(endpoint => typeof endpoint === 'string').map(endpoint => ({ endpoint }))
        const draftPlain = plainHttpEndpointOf(effectiveDestination(snapshot) ?? '')
        const draftProof = draftPlain !== null && snapshot.draftApproval?.endpoint === draftPlain
          && approvals.some(approval => sameOpaqueId(approval?.id, snapshot.draftApproval.id))
        const savedProof = sameOpaqueId(snapshot.draftBindingId, webdav?.bindingId) && approvals.some(approval => approval?.active === true)
        const needsPlainApproval = draftPlain !== null && !draftProof && !savedProof
        return h('section', { className: 'dshsync-section' },
          h('h3', null, t('connHeading')),
          h('p', { className: 'dshsync-hint' }, t('connIntro')),
          webdav?.configured ? h('p', { className: 'dshsync-hint' }, tr(t, 'passwordBound', { baseUrl: webdav.baseUrl, username: webdav.username })) : null,
          webdav?.allowInsecureHttp === true ? h('p', { className: 'dshsync-hint' }, t('endpointAllowed')) : null,
          h('p', { className: 'dshsync-hint' }, t('privateHttpHint')),
          webdav?.configured ? h('div', { className: 'dshsync-row' },
            h('p', { className: 'dshsync-hint dshsync-mono' }, `${t('namespace')}: ${webdav.namespace ?? `dshsync/v1/${webdav.vaultId ?? 'default'}/`}`),
            h(Button, { size: 'sm', variant: 'outline', onClick: () => { void controller.copyNamespace() } }, t('copyNamespace'))) : null,
          h('p', { className: 'dshsync-hint' }, t('namespaceHint')),
          h('div', { className: 'dshsync-row' },
            h(Field, { label: t('baseUrl') }, h(Input, {
              value: snapshot.drafts.baseUrl, 'aria-label': t('baseUrl'), autoComplete: 'url',
              onChange: event => controller.setDraft('baseUrl', event.target.value),
            })),
            h(Field, { label: t('collection') }, h(Input, {
              value: snapshot.drafts.collection, 'aria-label': t('collection'), autoComplete: 'off',
              placeholder: 'dsh备份',
              onChange: event => controller.setDraft('collection', event.target.value),
            })),
            h(Field, { label: t('username') }, h(Input, {
              value: snapshot.drafts.username, 'aria-label': t('username'), autoComplete: 'username',
              onChange: event => controller.setDraft('username', event.target.value),
            })),
            h(Field, { label: t('password') }, h(Input, {
              value: snapshot.drafts.password, type: 'password', 'aria-label': t('password'), autoComplete: 'current-password',
              placeholder: webdav?.configured ? '••••••••' : '',
              onChange: event => controller.setDraft('password', event.target.value),
            })),
            webdav?.configured === true && snapshot.drafts.password === '' ? h('p', { className: 'dshsync-hint' }, t('passwordSaved')) : null,
            h(Field, { label: t('vaultId') }, h(Input, {
              value: snapshot.drafts.vaultId, 'aria-label': t('vaultId'), placeholder: 'default',
              onChange: event => controller.setDraft('vaultId', event.target.value),
            }))),
          h('p', { className: 'dshsync-hint' }, t('collectionHint')),
          effectiveDestination(snapshot) === null
            ? null
            : h('p', { className: 'dshsync-hint dshsync-mono' }, `${t('collectionDestination')}: ${effectiveDestination(snapshot)}`),
          // A saved connection is not a working sync: the seal passphrase and
          // a paired second device are still required.
          webdav?.configured === true && (passphrase?.configured !== true || data?.sync?.paired !== true)
            ? h('p', { className: 'dshsync-hint' }, t('connectionNextSteps'))
            : null,
          h('div', { className: 'dshsync-row' },
            h(Button, { variant: 'primary', onClick: () => { void controller.connectAndProvision() } }, t('connectAndProvision')),
            h(Button, { variant: 'outline', onClick: () => { void controller.provisionCollection() } }, t('provisionCollection'))),
          h('p', { className: 'dshsync-hint' }, t('vaultIdHint')),
          h('div', { className: 'dshsync-section' },
            h('h4', null, t('allowedPrivateEndpoints')),
            approvals.length === 0
              ? h('p', { className: 'dshsync-hint' }, t('privateHttpHint'))
              : h('ul', { className: 'dshsync-list' },
                ...approvals.map((approval, index) => h('li', { key: index },
                  h('div', { className: 'dshsync-item' },
                    h('span', { className: 'dshsync-mono' }, approval.endpoint),
                    h(Button, {
                      size: 'sm',
                      variant: 'outline',
                      disabled: !isOpaqueId(approval.id) || approval.active === true,
                      onClick: () => { void controller.removePlainHttpApproval(approval.id) },
                    }, t('removeEndpoint')))))),
            draftPlain !== null && approvals.some(approval => approval.endpoint.includes('[redacted]'))
              ? h(Button, {
                variant: 'outline',
                onClick: () => { void controller.removePlainHttpEndpoint(draftPlain) },
              }, t('removeTypedEndpoint'))
              : null,
            needsPlainApproval
              ? h('div', { className: 'dshsync-row' },
                h('p', { className: 'dshsync-hint' }, t('privateHttpHint')),
                h(Button, { variant: 'outline', onClick: () => { void controller.approvePlainHttpEndpoint() } }, t('allowPrivateEndpoint')))
              : null),
          h('div', { className: 'dshsync-row' },
            h(Button, { variant: 'primary', onClick: () => { void controller.saveConnection() } }, t('saveConnection')),
            h(Button, { variant: 'outline', onClick: () => { void controller.forgetConnection() } }, t('forgetConnection'))),
          h('p', { className: 'dshsync-hint' }, t('passphraseHint')),
          h('div', { className: 'dshsync-row' },
            h(Field, { label: t('passphrase') }, h(Input, {
              value: snapshot.drafts.passphrase, type: 'password', 'aria-label': t('passphrase'), autoComplete: 'new-password',
              placeholder: passphrase?.configured ? '••••••••' : '',
              onChange: event => controller.setDraft('passphrase', event.target.value),
            })),
            passphrase?.configured === true && snapshot.drafts.passphrase === '' ? h('p', { className: 'dshsync-hint' }, t('passphraseSaved')) : null,
            h(Button, { variant: 'primary', onClick: () => { void controller.savePassphrase() } }, t('savePassphrase')),
            h(Button, { variant: 'outline', onClick: () => { void controller.forgetPassphrase() } }, t('forgetPassphrase'))),
          h('p', { className: 'dshsync-hint' }, t('localNote')))
      }

      function renderSync(snapshot, t, controller) {
        const data = snapshot.data
        if (data === null) return null
        const settings = data.settings
        const categoryKeys = { plugins: 'categoryPlugins', instructions: 'categoryInstructions', skills: 'categorySkills' }
        return h('section', { className: 'dshsync-section' },
          h('h3', null, t('syncHeading')),
          h('div', { className: 'dshsync-row' },
            h('span', null, t('mode')),
            h(SegmentedControl, {
              id: 'dshsync-mode', value: settings.mode, label: t('mode'),
              options: [{ value: 'follow-server', label: t('modeFollow') }, { value: 'bidirectional', label: t('modeTwoWay') }],
              onChange: value => { void controller.setMode(value) },
            })),
          h('div', { className: 'dshsync-row' },
            h(Switch, { checked: settings.follow, label: t('follow'), onChange: value => { void controller.setFollow(value) } }),
            h('span', null, t('follow')),
            h('span', null, t('interval')),
            h(SegmentedControl, {
              id: 'dshsync-interval', value: String(settings.autoIntervalMinutes), label: t('interval'),
              options: INTERVALS.map(minutes => ({ value: String(minutes), label: minutes === 0 ? t('intervalOff') : String(minutes) })),
              onChange: value => { void controller.setInterval(Number(value)) },
            })),
          h('h4', null, t('categories')),
          h('div', { className: 'dshsync-row' },
            ...CATEGORIES.map(category => h('div', { className: 'dshsync-row', key: category },
              h(Switch, { checked: settings.categories[category], label: t(categoryKeys[category]), onChange: value => { void controller.setCategory(category, value) } }),
              h('span', null, t(categoryKeys[category]))))),
          h('p', { className: 'dshsync-hint' }, t('categoriesHint')),
          h('h4', null, t('sourceRootsHeading')),
          h('p', { className: 'dshsync-hint' }, t('sourceRootsIntro')),
          settings.approvedSourceRoots !== undefined && settings.approvedSourceRoots.length > 0
            ? h('ul', { className: 'dshsync-list' }, ...settings.approvedSourceRoots.map(root => h('li', { key: root },
              h('div', { className: 'dshsync-item' },
                h('span', { className: 'dshsync-mono' }, root),
                h(Button, { size: 'sm', variant: 'ghost', onClick: () => { void controller.removeSourceRoot(root) } }, t('sourceRootsRemove'))))))
            : null,
          h('div', { className: 'dshsync-row' },
            h(Field, { label: t('sourceRootsHeading') }, h(Input, {
              value: snapshot.drafts.sourceRoot,
              'aria-label': t('sourceRootsHeading'),
              placeholder: t('sourceRootPlaceholder'),
              onChange: event => controller.setDraft('sourceRoot', event.target.value),
            })),
            h(Button, { variant: 'outline', onClick: () => { void controller.addSourceRoot() } }, t('sourceRootsAdd'))),
          h('h4', null, t('localOnlyHeading')),
          snapshot.preview?.localOnly !== undefined && snapshot.preview.localOnly.length > 0
            ? h('ul', { className: 'dshsync-list' }, ...snapshot.preview.localOnly.map(entry => h('li', { key: entry.key },
              h('div', { className: 'dshsync-item' },
                h('span', null, `${entry.label ?? entry.key} — ${entry.reason ?? t('deviceLocal')}`),
                (entry.action === 'resumeFollow' || entry.reason === 'local-override')
                  ? h(Button, { size: 'sm', variant: 'ghost', onClick: () => { void controller.resumeFollow(entry.key) } }, t('resumeFollow'))
                  : h(Button, { size: 'sm', variant: 'ghost', onClick: () => { void controller.preview({ silent: true }) } }, t('refollow'))))))
            : h('p', { className: 'dshsync-hint' }, t('localNote')))
      }

      function sideList(entries, label, t) {
        if (entries === undefined || entries.length === 0) return null
        return h('div', null,
          h('h4', null, label),
          h('ul', { className: 'dshsync-list' }, ...entries.map(entry => h('li', { key: entry.key, className: 'dshsync-mono' },
            `${entry.key} · ${entry.action}${entry.fingerprint !== undefined ? ` · ${entry.fingerprint}` : ''}`))))
      }

      function renderPlanDetails(snapshot, t, plan, statusTone, statusLabel, deviceLocalKeys, itemList, conflictList, controller) {
        const confirmation = snapshot.preview?.confirmation ?? {}
        const firstSeed = snapshot.preview?.firstSeed
        const modeBlocked = firstSeed?.modeChangeRequired === true
        const waiting = confirmation.waitingForInitialSnapshot === true
        const seedRequired = !modeBlocked && (confirmation.seedRequired === true
          || confirmation.requiredInput === 'seed'
          || (plan.firstJoin === true && (plan.firstJoinAuthority === 'local' || (plan.summary?.push ?? 0) > 0)))
        const firstPull = !modeBlocked && (confirmation.firstPullConfirmationRequired === true || confirmation.requiredInput === 'confirmFirstPull')
        const firstUse = !waiting && !modeBlocked && typeof confirmation.kind === 'string'
          ? h('p', { className: 'dshsync-hint' }, `${confirmation.kind}${confirmation.needsInitialPublication === true ? ' · initialize' : ''}`)
          : null
        const excluded = plan.excluded !== undefined && plan.excluded.length > 0
          ? h('div', null,
            h('h4', null, t('excluded')),
            h('ul', { className: 'dshsync-list' }, ...plan.excluded.map(entry => h('li', { key: entry.key, className: 'dshsync-mono' }, `${entry.key} · ${entry.reason}`))))
          : null
        const digests = plan.digests !== undefined
          ? h('p', { className: 'dshsync-hint dshsync-mono' },
            `${t('digest')} base=${plan.digests.base ?? t('unknown')} · local=${plan.digests.local ?? t('unknown')} · remote=${plan.digests.remote ?? t('unknown')}`)
          : null
        const summary = plan.summary !== undefined
          ? h('p', { className: 'dshsync-hint' }, `${t('summary')} ${JSON.stringify(plan.summary)}`)
          : null
        return h('div', { className: 'dshsync-section' },
          h('div', { className: 'dshsync-row' },
            h(Tag, { tone: statusTone }, statusLabel),
            h(Tag, { tone: 'quiet' }, `${t('digest')} ${plan.revision ?? t('unknown')}`),
            (seedRequired || firstPull)
              ? h('div', { className: 'dshsync-row' },
                h(Switch, { checked: snapshot.seed, label: seedRequired ? t('seed') : t('firstAdoption'), onChange: value => controller.setSeed(value) }),
                h('span', null, seedRequired ? t('seed') : t('firstAdoption')))
              : null),
          firstUse,
          modeBlocked || waiting
            ? h('p', { className: 'dshsync-hint' }, t('firstSeedModeRequired'))
            : (seedRequired || firstPull) ? h('p', { className: 'dshsync-hint' }, seedRequired ? t('firstJoin') : t('firstPullConfirm')) : null,
          (snapshot.preview?.guidance?.message !== undefined && !modeBlocked && !waiting)
            ? h('p', { className: 'dshsync-hint' }, snapshot.preview.guidance.message)
            : null,
          summary,
          digests,
          h('div', { className: 'dshsync-section' },
            sideList(plan.sides?.local, t('sideLocal'), t),
            sideList(plan.sides?.remote, t('sideRemote'), t)),
          itemList,
          excluded,
          conflictList)
      }

      function renderPreview(snapshot, t, controller) {
        const preview = snapshot.preview
        const plan = preview?.plan
        const status = plan?.status ?? preview?.status ?? 'unknown'
        const statusTone = status === 'ready' ? 'success'
          : status === 'conflict' ? 'warning'
            : status === 'noop' ? 'neutral'
              : 'danger'
        const statusLabel = {
          ready: t('planReady'),
          conflict: t('planConflict'),
          blocked: t('planBlocked'),
          noop: t('planNoop'),
          'stale-preview': t('planStale'),
        }[status] ?? status
        const deviceLocalKeys = new Set((preview?.localOnly ?? []).map(entry => entry.key))
        const items = plan?.items ?? []
        const itemList = items.length === 0 ? null : h('ul', { className: 'dshsync-list' },
          ...items.map(item => h('li', { key: item.key, className: 'dshsync-mono' },
            `${item.key} · ${item.category ?? item.kind} · ${item.action}${item.fingerprint !== undefined ? ` · ${item.fingerprint}` : ''}${deviceLocalKeys.has(item.key) ? ` · ${t('deviceLocal')}` : ''}`)))
        const conflicts = plan?.conflicts ?? []
        const conflictList = conflicts.length === 0 ? null : h('div', null,
          h('h4', null, t('conflictsHeading')),
          h('ul', { className: 'dshsync-list' },
            ...conflicts.map((conflict) => {
              const labels = { local: t('conflictLocal'), remote: t('conflictRemote'), delete: t('conflictDelete') }
              return h('li', { key: conflict.key },
                h('div', { className: 'dshsync-item' },
                  h('span', { className: 'dshsync-mono' }, `${conflict.key} · ${conflict.reason}`),
                  h('div', { className: 'dshsync-row' },
                    ...['local', 'remote', 'delete'].map(choice => h(Button, {
                      key: choice,
                      size: 'sm',
                      variant: snapshot.conflicts[conflict.key] === choice ? 'primary' : 'outline',
                      onClick: () => controller.selectConflict(conflict.key, choice),
                    }, labels[choice])))))
            })))
        return h('section', { className: 'dshsync-section' },
          h('h3', null, t('previewHeading')),
          h('p', { className: 'dshsync-hint' }, t('previewHint')),
          h('div', { className: 'dshsync-row' },
            h(Button, {
              variant: 'primary',
              onClick: () => { void controller.run('preview', () => controller.preview({ silent: false })) },
            }, t('preview'))),
          preview === null
            ? h('p', { className: 'dshsync-hint' }, t('previewEmpty'))
            : plan === undefined
              ? h('div', { className: 'dshsync-section' },
                h(Tag, { tone: statusTone }, statusLabel),
                preview.code !== undefined ? h('p', { className: 'dshsync-hint dshsync-mono' }, `${preview.operation ?? 'preview'} · ${preview.code}`) : null,
                preview.message !== undefined ? h('p', { className: 'dshsync-hint' }, preview.message) : null,
                preview.guidance?.message !== undefined ? h('p', { className: 'dshsync-hint' }, preview.guidance.message) : null)
              : renderPlanDetails(snapshot, t, plan, statusTone, statusLabel, deviceLocalKeys, itemList, conflictList, controller))
      }

      function renderActions(snapshot, t, controller) {
        const preview = snapshot.preview
        const plan = preview?.plan
        const conflictsUnresolved = (plan?.conflicts ?? []).some(conflict => snapshot.conflicts[conflict.key] === undefined)
        const confirmation = snapshot.preview?.confirmation ?? {}
        const firstPull = confirmation.firstPullConfirmationRequired === true || confirmation.requiredInput === 'confirmFirstPull'
        const confirmableNoop = plan?.status === 'noop' && firstPull
        const transaction = snapshot.data?.sync?.transaction ?? snapshot.data?.transaction
        const recoverAvailable = transaction?.state !== undefined && transaction.state !== 'confirmed'
        const applyDisabled = recoverAvailable || plan === undefined || plan === null || !isOpaqueId(preview?.observationId) || conflictsUnresolved
          || (plan.status !== 'ready' && plan.status !== 'conflict' && !confirmableNoop)
        const undoRevision = undoRevisionOf(snapshot.data)
        const restoreBinding = controller.bindingOf()
        const restoreAvailable = restoreBinding !== null
        const restoreUndoAvailable = snapshot.data?.sync?.restoreAvailable === false
          ? false
          : typeof snapshot.data?.sync?.restoreRevision === 'string'
            || typeof snapshot.data?.lastRestore?.restoreRevision === 'string'
            || typeof snapshot.data?.lastRestore?.undoRevision === 'string'
        const invalid = snapshot.data?.sync?.remote?.invalid
        const actions = h('div', { className: 'dshsync-row' },
          h(Button, { variant: 'primary', disabled: applyDisabled, onClick: () => { void controller.apply() } }, t('apply')),
          h(Button, { variant: 'outline', disabled: !(typeof undoRevision === 'string'), onClick: () => { void controller.undo() } }, t('undo')),
          h(Button, { variant: 'outline', disabled: !restoreAvailable, onClick: () => { void controller.restore() } }, t('restore')),
          h(Button, { variant: 'outline', disabled: !restoreUndoAvailable, onClick: () => { void controller.restoreUndo() } }, t('restoreUndo')),
          h(Button, { variant: 'outline', disabled: !recoverAvailable, onClick: () => { void controller.recover() } }, t('recover')))

        const repairPanel = invalid === null || typeof invalid !== 'object' || Array.isArray(invalid) ? null : h('div', { className: 'dshsync-section' },
          h('p', { className: 'dshsync-hint' }, t('repairHint')),
          h('div', { className: 'dshsync-row' },
            h(Switch, { checked: snapshot.repairConfirmed, label: t('repairConfirm'), onChange: value => controller.setRepairConfirmed(value) }),
            h('span', null, t('repairConfirm')),
            h(Button, { variant: 'outline', disabled: !snapshot.repairConfirmed, onClick: () => { void controller.repair() } }, t('repair'))))

        const writeStrategy = snapshot.data?.sync?.writeStrategy ?? snapshot.data?.writeStrategy
        const unsupported = writeStrategy === 'unsupported'
          ? h('p', { className: 'dshsync-hint' }, `${t('writeStrategyUnsupported')} ${JSON.stringify(snapshot.data?.sync?.capabilities?.reasons ?? [])}`)
          : null
        return h('section', { className: 'dshsync-section' },
          h('h3', null, t('actionsHeading')),
          h('p', { className: 'dshsync-hint' }, t('applyHint')),
          unsupported,
          actions,
          recoverAvailable ? h('p', { className: 'dshsync-hint' }, t('recoverHint')) : null,
          repairPanel)
      }

      function renderBackup(snapshot, t, controller) {
        const backup = snapshot.backup
        if (backup === null || backup === undefined) return null
        if (backup.available !== true) {
          return h('section', { className: 'dshsync-section' },
            h('h3', null, t('backupHeading')),
            h('p', { className: 'dshsync-hint' }, t('backupUnavailable') + (backup.reason !== null ? ` (${String(backup.reason)})` : '')))
        }
        const settings = backup.settings ?? { enabled: false, frequency: 'off', retain: 7 }
        const versions = backup.versions ?? []
        const statusLabels = {
          ok: t('backupStatusOk'), locked: t('backupStatusLocked'), foreign: t('backupStatusForeign'),
          corrupt: t('backupStatusCorrupt'), unclassified: t('backupStatusUnclassified'),
        }
        return h('section', { className: 'dshsync-section' },
          h('h3', null, t('backupHeading')),
          h('p', { className: 'dshsync-hint' }, t('backupIntro')),
          h('div', { className: 'dshsync-row' },
            h('span', null, backup.directoryConfigured === true ? `${t('backupFolder')}: ${backup.directoryName ?? ''}` : t('backupNotConfigured')),
            snapshot.backupPickerUnavailable ? null
              : h(Button, { variant: 'outline', onClick: () => { void controller.chooseBackupFolder() } }, t('backupChooseFolder'))),
          snapshot.backupPickerUnavailable
            ? h('div', { className: 'dshsync-row' },
              h(Field, { label: t('backupDirectoryPath') }, h(Input, {
                value: snapshot.drafts.backupDirectory, 'aria-label': t('backupDirectoryPath'),
                placeholder: '/absolute/path/to/folder',
                onChange: event => controller.setDraft('backupDirectory', event.target.value),
              })),
              h(Button, { variant: 'primary', onClick: () => { void controller.chooseBackupFolder() } }, t('backupSaveDirectory')))
            : null,
          h('div', { className: 'dshsync-row' },
            h(Field, { label: t('backupPassphrase') }, h(Input, {
              value: snapshot.drafts.backupPassphrase, type: 'password', 'aria-label': t('backupPassphrase'), autoComplete: 'new-password',
              placeholder: backup.passphraseConfigured === true ? '••••••••' : '',
              onChange: event => controller.setDraft('backupPassphrase', event.target.value),
            })),
            backup.passphraseConfigured === true && snapshot.drafts.backupPassphrase === '' ? h('p', { className: 'dshsync-hint' }, t('backupPassphraseSaved')) : null,
            h(Button, { variant: 'primary', onClick: () => { void controller.saveBackupPassphrase() } }, t('backupSavePassphrase')),
            h(Button, { variant: 'outline', onClick: () => { void controller.forgetBackupPassphrase() } }, t('backupForgetPassphrase'))),
          h('div', { className: 'dshsync-row' },
            h('span', null, t('backupFrequency')),
            h(SegmentedControl, {
              id: 'dshsync-backup-frequency', value: settings.frequency ?? 'off', label: t('backupFrequency'),
              options: [{ value: 'off', label: t('intervalOff') }, { value: '1h', label: '1h' }, { value: '6h', label: '6h' }, { value: '1d', label: '1d' }, { value: '1w', label: '1w' }],
              onChange: value => { void controller.setBackupFrequency(value) },
            })),
          h('div', { className: 'dshsync-row' },
            h('span', null, t('backupRetain')),
            h(SegmentedControl, {
              id: 'dshsync-backup-retain', value: String(settings.retain ?? 7), label: t('backupRetain'),
              options: [3, 7, 14, 30].map(value => ({ value: String(value), label: String(value) })),
              onChange: value => { void controller.setBackupRetain(Number(value)) },
            }),
            h(Button, { variant: 'outline', disabled: backup.directoryConfigured !== true || backup.passphraseConfigured !== true, onClick: () => { void controller.backupNow() } }, t('backupNow'))),
          backup.schedule?.verificationRequired === true
            ? h('p', { className: 'dshsync-hint' }, t('backupVerificationNeeded'))
            : backup.schedule?.nextDueAt !== undefined && backup.schedule?.nextDueAt !== null
              ? h('p', { className: 'dshsync-hint' }, tr(t, 'backupNextDue', { time: backup.schedule.nextDueAt }))
              : null,
          h('h4', null, t('backupVersions')),
          snapshot.backupPickerUnavailable
            ? h(Field, { label: t('backupExportDirectoryPath') }, h(Input, {
              value: snapshot.drafts.backupExportDirectory, 'aria-label': t('backupExportDirectoryPath'),
              placeholder: '/absolute/path/to/folder',
              onChange: event => controller.setDraft('backupExportDirectory', event.target.value),
            }))
            : null,
          versions.length === 0
            ? h('p', { className: 'dshsync-hint' }, t('backupEmpty'))
            : h('ul', { className: 'dshsync-list' }, ...versions.map(entry => h('li', { key: entry.id ?? 'unknown' },
              h('div', { className: 'dshsync-item' },
                h('span', { className: 'dshsync-mono' }, `${entry.createdAtIso ?? ''} · ${String(entry.sizeBytes ?? 0)} · ${statusLabels[entry.status] ?? entry.status}`),
                h('div', { className: 'dshsync-row' },
                  entry.status === 'unclassified'
                    ? h(Button, { size: 'sm', variant: 'outline', onClick: () => { void controller.verifyBackupVersion(entry.id) } }, t('backupVerify'))
                    : null,
                  h(Button, { size: 'sm', variant: 'outline', disabled: entry.status !== 'ok', onClick: () => { void controller.exportBackupVersion(entry.id) } }, t('backupExport'))))))),
          (backup.versionsTotal ?? versions.length) > versions.length
            ? h('div', { className: 'dshsync-row' },
              h(Button, { variant: 'outline', onClick: () => { void controller.loadOlderBackupVersions() } }, t('backupOlder')))
            : null,
          h('h4', null, t('backupImportPath')),
          h('div', { className: 'dshsync-row' },
            h(Field, { label: t('backupImportPath') }, h(Input, {
              value: snapshot.drafts.backupImportPath, 'aria-label': t('backupImportPath'),
              placeholder: '/absolute/path/to/file.dshbackup',
              onChange: event => controller.setDraft('backupImportPath', event.target.value),
            })),
            h(Button, { variant: 'outline', onClick: () => { void controller.previewBackupImport() } }, t('backupPreview'))),
          h('p', { className: 'dshsync-hint' }, t('backupPreviewHint')),
          h('p', { className: 'dshsync-hint' }, t('backupNoApply')),
          snapshot.backupPreview === null || snapshot.backupPreview === undefined ? null : h('p', { className: 'dshsync-hint' },
            `${snapshot.backupPreview.ok === true ? 'OK' : snapshot.backupPreview.code ?? 'FAILED'} · ${snapshot.backupPreview.preview?.itemCount ?? 0} items · ${snapshot.backupPreview.preview?.fileCount ?? 0} files`))
      }

      function renderDevices(snapshot, t, controller) {
        const sync = snapshot.data?.sync
        if (sync === null || sync === undefined) return null
        const devices = sync.devices ?? []
        const comparison = sync.version?.comparison
        const lower = sync.version?.lowerDevice
        const remoteVersion = sync.version?.remote
        const peer = devices.find(device => device.current !== true
          && device.trusted === true
          && typeof device.version === 'string'
          && device.version === remoteVersion)
        const peerName = peer?.name ?? peer?.id
        const localLower = lower === 'local' && typeof comparison === 'number' && comparison < 0
        const remoteLower = lower === 'remote' && typeof comparison === 'number' && comparison > 0
          && typeof peerName === 'string'
        const identityDifference = sync.version?.equal === false
          && typeof comparison === 'number' && comparison === 0
        const unknownDirection = sync.upgradeFirst === true && !localLower && !remoteLower
        const upgrade = localLower
          ? h('p', { className: 'dshsync-hint' }, t('upgradeSelfRow'))
          : remoteLower
            ? h('p', { className: 'dshsync-hint' }, tr(t, 'upgradePeerFirst', { device: peerName }))
            : identityDifference || unknownDirection
              ? h('p', { className: 'dshsync-hint' }, t('versionUnknown'))
              : typeof sync.upgradeFirst === 'string'
                ? h('p', { className: 'dshsync-hint' }, tr(t, 'upgradeFirst', { device: sync.upgradeFirst }))
                : null
        const deviceRows = devices.map((device) => {
          const tags = []
          if (device.current === true) tags.push(h(Tag, { key: 'current', tone: 'info' }, t('deviceCurrent')))
          if (localLower && device.current === true) tags.push(h(Tag, { key: 'upgrade-self', tone: 'warning' }, t('upgradeSelfRow')))
          if (remoteLower && device === peer) tags.push(h(Tag, { key: 'upgrade-peer', tone: 'warning' }, tr(t, 'upgradePeerRow', { device: peerName })))
          if (device.trusted === true) tags.push(h(Tag, { key: 'trusted', tone: 'success' }, t('deviceTrusted')))
          return h('li', { key: device.id },
            h('div', { className: 'dshsync-item' },
              h('span', { className: 'dshsync-mono' }, `${device.name ?? device.id} · ${device.id} · ${t('deviceVersion')} ${device.version ?? t('unknown')}`),
              h('div', { className: 'dshsync-row' }, ...tags)))
        })
        const pairing = h('div', { className: 'dshsync-row' },
          h(Field, { label: t('pairWith') }, h(Input, {
            value: snapshot.drafts.pairWith,
            'aria-label': t('pairWith'),
            onChange: event => controller.setDraft('pairWith', event.target.value),
          })),
          h(Button, { variant: 'outline', onClick: () => { void controller.pairDevice() } }, t('pair')))
        return h('section', { className: 'dshsync-section' },
          h('h3', null, t('devicesHeading')),
          h('p', { className: 'dshsync-hint' }, t('devicesIntro')),
          h('p', { className: 'dshsync-hint dshsync-mono' }, `${t('deviceId')}: ${sync.deviceId ?? t('unknown')}`),
          upgrade,
          h('ul', { className: 'dshsync-list' }, ...deviceRows),
          pairing)
      }

      function Page(props) {
        const t = props.t
        const controller = props.controller
        const snapshot = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot)
        React.useEffect(() => {
          if (controller.getSnapshot().data === null && controller.getSnapshot().phase === 'loading') {
            void controller.load()
          }
        }, [controller])
        if (snapshot.phase === 'loading' && snapshot.data === null) {
          return h('div', { className: 'dshsync-page' }, h('p', { className: 'dshsync-hint', role: 'status' }, t('busy')))
        }
        if (snapshot.phase === 'error') {
          return h('div', { className: 'dshsync-page' },
            h('h2', null, t('title')),
            h('p', { className: 'dshsync-hint', role: 'status' }, `${t('noticeError')}: ${snapshot.error}`),
            h(Button, { onClick: () => { void controller.load() } }, t('refresh')))
        }
        return h('div', { className: 'dshsync-page' },
          h('h2', null, t('title')),
          h('p', { className: 'dshsync-hint' }, t('intro')),
          renderNotice(snapshot, t),
          renderStatus(snapshot, t, controller),
          renderConnection(snapshot, t, controller),
          renderBackup(snapshot, t, controller),
          renderSync(snapshot, t, controller),
          renderPreview(snapshot, t, controller),
          renderActions(snapshot, t, controller),
          renderDevices(snapshot, t, controller))
      }

      return Page
    }

    const Page = createPage({ React, primitives: { Button, Input, Switch, SegmentedControl, Tag, StateDot } })

    const plugin = {
      name: 'dshsync',
      inject: ['connection', 'slots', 'locale'],
      apply(ctx) {
        ensureStyles()
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, dictionaries), 'dshsync: dictionaries')
        ctx.slots.inject('settings.plugins.tab', () => {
          const controller = createController({
            call: (method, args) => rpcCall(ctx, method, args),
            pickDirectory: async () => {
              const response = await ctx.connection.rpc.call('/api', 'directoryPicker/pick', { args: {} })
              if (response !== null && typeof response === 'object' && 'ok' in response) {
                if (response.ok !== true) throw Object.assign(new Error(response.error?.message ?? 'Directory picker failed'), { code: response.error?.code })
                return typeof response.value === 'string' ? response.value : null
              }
              return typeof response === 'string' ? response : null
            },
          })
          return ctx.slots.register({
            name: 'settings.plugins.tab',
            id: 'dshsync',
            order: 40,
            label: () => t('tab'),
            locale: NS,
            inject: () => ({ controller }),
          }, Page)
        })
      },
      __test: { createController, Page },
    }
    return plugin
  },
})
