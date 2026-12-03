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
    const SYNC_FILE_NAME = 'dshsync.seal'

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
      domainSyncTitle: '多设备云端同步（WebDAV）',
      domainSyncDesc: '保存连接与口令，选择同步范围，然后预览或执行同步。',
      domainBackupTitle: '本机备份与文件导入',
      domainBackupDesc: '定时保存本机加密备份，也可从单个备份文件恢复。',
      readinessConn: 'WebDAV 连接',
      readinessPassphrase: '密封口令',
      connSubServer: 'WebDAV 服务器与目录',
      connSubPassphrase: '快照密封口令',
      statusHeading: '同步总览',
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
      connHeading: '连接与口令',
      connIntro: '密码绑定服务地址与用户名；两者任一改变都需要重新录入密码。',
      baseUrl: '服务地址',
      collection: '备份文件夹',
      collectionHint: '服务地址和备份文件夹共同确定同步文件地址。',
      collectionDestination: '待保存的同步文件地址',
      provisionCollection: '创建此文件夹',
      connectAndProvision: '保存并创建备份文件夹',
      connectionNextSteps: '保存密封口令后，就可以连接同步空间。',
      connectSync: '连接已保存的同步空间',
      reconnectSync: '切换到已保存的同步空间',
      connectSyncHint: '连接后会读取当前备份。首次导入或发布需要你在预览后确认。',
      provisionCollectionOk: '服务器上的备份文件夹已就绪。',
      provisionCollectionExists: '服务器上的备份文件夹已存在，已确认可用。',
      username: '用户名',
      vaultId: '同步空间标识',
      vaultIdHint: '默认标识为 default。连接已有空间时请使用原标识。多个同步空间使用不同的备份文件夹。',
      namespaceHint: '每个备份文件夹对应一个同步空间。同步更新时覆盖同一个 dshsync.seal 文件。',
      privateHttpHint: '私有局域网 HTTP 必须在本机逐端点显式允许；HTTPS 与 127.0.0.1 不需要。',
      allowPrivateEndpoint: '允许此局域网明文地址',
      allowedPrivateEndpoints: '已允许的明文局域网地址',
      removeEndpoint: '移除允许',
      removeTypedEndpoint: '移除输入地址的允许',
      endpointAllowed: '此明文局域网地址已在本机允许。',
      passwordSaved: '已保存；留空表示沿用，输入新值替换。',
      passphraseSaved: '已保存；留空表示沿用，输入新值替换。',
      namespace: '已保存的同步文件地址',
      copyNamespace: '复制文件地址',
      password: 'WebDAV 密码',
      passwordBound: '密码已绑定 {baseUrl}（{username}）；修改地址或用户名后需重新输入。',
      saveConnection: '保存连接',
      forgetConnection: '移除连接',
      passphraseHint: '独立的口令用于密封快照；不会随同步传输。',
      savePassphrase: '保存口令',
      forgetPassphrase: '移除口令',
      localNote: '以下内容仅本机保留，不进入快照：口令、WebDAV 登录、登录态与私有 Profile。',
      syncHeading: '同步行为与范围',
      mode: '模式',
      modeFollow: '仅跟随服务器',
      modeTwoWay: '双向同步',
      modeHint: '仅跟随服务器时只下载更新。双向同步合并已选范围内的两端变更。',
      follow: '自动定时轮询',
      interval: '自动间隔',
      intervalOff: '关',
      intervalHint: '按固定间隔自动执行同步；存在未解决冲突或首次使用待确认时自动跳过。',
      categories: '同步分类',
      categoryPlugins: '插件与配置',
      categoryInstructions: '指令（AGENTS.md）',
      categorySkills: '技能',
      categoriesHint: '关闭的分类不会同步，各设备保留自己的数据；预览中仍会标出。',
      backupHeading: '本地加密备份',
      backupIntro: '独立于 WebDAV 的本机备份；使用单独的备份口令，不会上传服务器。',
      backupUnavailable: '此安装包未包含本地备份模块。',
      backupErrorTitle: '本地备份状态异常',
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
      backupImportHeading: '从备份文件导入',
      backupImportPath: '备份文件绝对路径',
      backupImportPassphrase: '一次性导入口令（可留空）',
      backupPreview: '预览文件导入',
      backupPreviewHint: '支持 .seal 和 .dshbackup。留空会使用对应的已保存口令。预览后可确认覆盖所选本机内容。',
      backupImportImpact: '新增 {added} 项，替换 {replaced} 项，移除 {removed} 项，跳过 {skipped} 项。',
      backupImportApply: '用备份文件覆盖本机',
      backupImportUndo: '撤销文件导入',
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
      summaryTotal: '总计',
      summaryPull: '拉取',
      summaryPush: '推送',
      summaryConflicts: '冲突',
      summaryExcluded: '排除',
      writeStrategyUnsupported: '此 WebDAV 服务器既不支持强 ETag CAS 也不支持写锁，写入已禁用：{reasons}',
      previewHeading: '同步预览',
      preview: '预览',
      previewHint: '预览会读取本机和服务器状态。',
      planReady: '可应用',
      planConflict: '有冲突',
      planBlocked: '已阻止',
      planNoop: '无变化',
      planStale: '预览已过期',
      firstImportImpact: '所选范围将替换 {replaced} 项、移除 {removed} 项。',
      firstPullConfirm: '从服务器导入后，可通过「撤销上次同步」恢复被替换或移除的本机内容。',
      seed: '用本机创建初始备份',
      firstAdoption: '从服务器导入并覆盖本机',
      recover: '恢复未完成的同步',
      recoverHint: '恢复会核对服务器和本机的事务状态，再尝试继续或回滚。',
      versionMismatch: '此 DSH 版本（{local}）与归档中的版本（{remote}）不兼容。请使用兼容版本重新预览。',
      firstSeedModeRequired: '服务器还没有初始备份。可以等待其他设备发布。如需用本机创建，切换到双向同步后重新预览。',
      seedHint: '同步空间为空。确认后会将本机所选范围上传为初始备份。',
      syncProgressLabel: '同步进度',
      syncProgressFirstImport: '等待首次导入',
      syncProgressFirstImportHint: '预览服务器备份并确认覆盖所选范围。',
      syncProgressEmpty: '等待初始备份',
      syncProgressEmptyHint: '双向同步设备可以预览并确认创建初始备份。',
      syncProgressOffline: '离线待同步',
      syncProgressOfflineHint: '检查网络与服务器连接。恢复连接后可重新预览。',
      syncProgressLocalPending: '有待同步的变更',
      syncProgressLocalPendingHint: '可以重新预览并立即同步，或等待下一次自动同步。',
      syncProgressRemotePending: '服务器已发布，等待本机应用',
      syncProgressRemotePendingHint: '选择「恢复未完成的同步」，继续应用已发布的修订。',
      syncProgressInstallFailed: '安装失败',
      syncProgressInstallFailedHint: '检查插件来源和安装错误。修复后恢复未完成的同步，或重新预览。',
      syncProgressRestart: '等待重启',
      syncProgressRestartHint: '退出并重新打开 DeepSeek Harness，再刷新状态或恢复未完成的同步。',
      syncProgressSynced: '已同步',
      syncProgressBlocked: '同步已暂停',
      syncProgressBlockedHint: '根据错误检查口令、客户端版本或服务器备份，然后刷新状态并重新预览。',
      syncProgressRevisions: '服务器 {remote} · 本机已应用 {applied}',
      legacyCleanupPending: '服务器仍有旧版备份文件待清理。',
      legacyCleanupRetained: '部分旧版文件仍保留在服务器上，因为无法确认归属或安全删除条件。',
      legacyCleanupSourceChanged: '旧版同步空间有变动，剩余文件已保留。',
      legacyCleanupDeleteUnsupported: '服务器未通过条件删除验证，旧版文件已保留。',
      legacyCleanupFixedChanged: '固定备份已经变化，剩余的旧版文件已保留。',
      legacyCleanupLimitExceeded: '旧版文件超出清理上限，仍保留在服务器上。',
      deviceLocal: '仅本机',
      conflictsHeading: '需要选择',
      conflictLocal: '用本机',
      conflictRemote: '用服务器',
      conflictDelete: '删除',
      digest: '摘要',
      previewEmpty: '可通过预览查看将要同步的变更。',
      actionsHeading: '操作',
      actionsRecoveryGroup: '恢复与回滚',
      apply: '立即同步',
      applyHint: '立即同步会读取两端最新状态。',
      resolveConflictsHint: '请选择冲突项的处理方式。',
      undo: '撤销上次同步',
      restore: '从服务器恢复',
      restoreUndo: '撤销该恢复',
      repair: '上传修复',
      repairConfirm: '我确认保留远端旧对象并上传修复快照',
      repairHint: '服务器数据无效时，只有显式上传修复才会写入；远端旧对象会保留。',
      noticeOk: '已完成：{message}',
      noticeError: '失败：{message}',
      noticeConnectionSaved: 'WebDAV 连接已保存。',
      noticeConnectionRemoved: 'WebDAV 连接已移除。',
      noticePassphraseSaved: '密封口令已保存。',
      noticePassphraseRemoved: '密封口令已移除。',
      noticePreviewRequired: '执行同步前请先运行预览。',
      noticePlanNotReady: '当前计划状态为「{status}」，未执行任何改动。',
      noticePreviewChanged: '预览或连接已变更，同步前请重新预览。',
      noticeResolveConflicts: '请先为所有冲突项选择处理方式。',
      noticeFirstUseConfirm: '请在预览后选择对应的首次操作。',
      noticeInitialBackupExists: '服务器已有初始备份。请核对影响后确认从服务器导入。',
      noticeStatusVerifyPending: '同步已返回结果，但当前连接状态暂未核实；请刷新后再继续。',
      noticeConnectionChangedRefresh: '连接已变更；请刷新后再继续。',
      noticeConnectionOrPreviewChanged: '连接或预览已变更；请重新预览。',
      noticeNoUndo: '当前没有可撤销的同步记录。',
      noticeRestoreNeedsPreview: '请先运行预览，使恢复绑定到已校验的观察快照。',
      noticePreviewOrConnChanged: '预览或连接已变更；请重新预览。',
      noticeRestoreNoHead: '当前预览没有可用于恢复的远端版本标识。',
      noticeNoInvalidHead: '当前没有需要修复的损坏远端数据。',
      noticeConfirmInvalidHead: '上传修复前请先勾选确认当前损坏状态。',
      noticeNoNamespace: '当前没有可复制的同步文件地址。',
      noticeNamespaceCopied: '已复制同步文件地址。',
      noticeClipboardUnavailable: '剪贴板不可用，请手动选中文件地址复制。',
      noticeSourceRootRequired: '请输入绝对路径的技能库目录。',
      noticeSourceRootDuplicate: '该技能来源目录已在批准列表中。',
      noticeSelectOverride: '请选择需要重新跟随的字段。',
      noticePrivateLanRequired: '请先输入私有局域网 http:// IPv4 地址后再允许。',
      noticeBackupFolderSaved: '备份文件夹已保存。',
      noticeBackupPassphraseSaved: '备份口令已保存。',
      noticeBackupPassphraseRemoved: '备份口令已移除。',
      noticeBackupVerified: '备份版本校验通过。',
      noticeImportPathRequired: '请输入 .seal 或 .dshbackup 文件的绝对路径。',
      noticeImportValidationFailed: '导入校验失败（{code}）。',
      noticeConnectNeedsCredentials: '请先保存 WebDAV 连接与密封口令。',
      noticeConnected: '同步空间已连接。',
      noticeConnectionSavedCreateFailed: '连接已保存，但服务器文件夹创建或验证失败：{message}。请检查后重试「创建此文件夹」。',
      noticeLanAllowed: '已允许此局域网地址。',
      noticeLanRemoved: '已移除该局域网地址的允许。',
      noticePending: '已提交，等待确认：{message}',
      noticeUnknown: '结果未知：{message}',
      noticeStale: '预览已过期，请重新预览。',
      noticeSyncChangedAgain: '同步期间检测到新的变更。请稍后再次点击「立即同步」。',
      busy: '处理中…',
      unknown: '未知',
    }

    const en = {
      tab: 'DSHSYNC sync',
      title: 'DSHSYNC sync',
      intro: 'Sync plugins, instructions and skills between macOS Desktop devices; passphrases and WebDAV logins stay on this device.',
      domainSyncTitle: 'Multi-device Cloud Sync (WebDAV)',
      domainSyncDesc: 'Save the connection and passphrase, choose what to sync, then preview or run sync.',
      domainBackupTitle: 'Local Backups and File Import',
      domainBackupDesc: 'Keep scheduled encrypted backups on this device or restore from a single backup file.',
      readinessConn: 'WebDAV',
      readinessPassphrase: 'Sealing passphrase',
      connSubServer: 'WebDAV server and folder',
      connSubPassphrase: 'Snapshot sealing passphrase',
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
      connHeading: 'Connection and passphrase',
      connIntro: 'The password is bound to the base URL and username; changing either requires entering it again.',
      baseUrl: 'Base URL',
      collection: 'Backup folder',
      collectionHint: 'The server address and backup folder determine the sync file URL.',
      collectionDestination: 'Unsaved sync file URL',
      provisionCollection: 'Create this folder',
      connectAndProvision: 'Save and create the backup folder',
      connectionNextSteps: 'Save the sealing passphrase to connect to the sync space.',
      connectSync: 'Connect to saved sync space',
      reconnectSync: 'Switch to saved sync space',
      connectSyncHint: 'Connecting reads the current backup. Confirm the first import or publication after previewing it.',
      provisionCollectionOk: 'The backup folder on the server is ready.',
      provisionCollectionExists: 'The backup folder already exists on the server and is confirmed usable.',
      username: 'Username',
      vaultId: 'Sync space ID',
      vaultIdHint: 'The default ID is default. Use the original ID to join an existing sync space. Use a different backup folder for each space.',
      namespaceHint: 'Each backup folder holds one sync space. Updates overwrite the same dshsync.seal file.',
      privateHttpHint: 'Plain-HTTP private-LAN needs an explicit per-endpoint approval on this device; HTTPS and 127.0.0.1 do not.',
      allowPrivateEndpoint: 'Allow this LAN plain-HTTP endpoint',
      allowedPrivateEndpoints: 'Allowed plain-HTTP LAN endpoints',
      removeEndpoint: 'Remove permission',
      removeTypedEndpoint: 'Remove permission for entered address',
      endpointAllowed: 'This plain-HTTP LAN endpoint is approved on this device.',
      passwordSaved: 'Saved; leave empty to reuse, enter a new value to replace.',
      passphraseSaved: 'Saved; leave empty to reuse, enter a new value to replace.',
      namespace: 'Saved sync file URL',
      copyNamespace: 'Copy file URL',
      password: 'WebDAV password',
      passwordBound: 'Password bound to {baseUrl} ({username}); re-enter it after changing either.',
      saveConnection: 'Save connection',
      forgetConnection: 'Remove connection',
      passphraseHint: 'A separate passphrase seals snapshots; it is never sent with sync data.',
      savePassphrase: 'Save passphrase',
      forgetPassphrase: 'Remove passphrase',
      localNote: 'Kept only on this device and never snapshotted: passphrase, WebDAV login, login state and private profiles.',
      syncHeading: 'Sync behavior and scope',
      mode: 'Mode',
      modeFollow: 'Follow server only',
      modeTwoWay: 'Two-way',
      modeHint: 'Follow server only downloads updates. Two-way merges changes from both sides within the selected scope.',
      follow: 'Automatic sync',
      interval: 'Automatic interval',
      intervalOff: 'Off',
      intervalHint: 'Runs automatic sync ticks at the chosen interval; skips when conflicts or first-use confirmations are pending.',
      categories: 'Sync categories',
      categoryPlugins: 'Plugins and config',
      categoryInstructions: 'Instructions (AGENTS.md)',
      categorySkills: 'Skills',
      categoriesHint: 'A disabled category is not synced; each device keeps its own data and the preview still marks it.',
      backupHeading: 'Local encrypted backup',
      backupIntro: 'Device-local backup, independent of WebDAV; it uses a separate backup passphrase and never uploads.',
      backupUnavailable: 'This package does not include the local backup module.',
      backupErrorTitle: 'Local backup status error',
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
      backupImportHeading: 'Import from a backup file',
      backupImportPath: 'Absolute path to backup file',
      backupImportPassphrase: 'One-time import passphrase (optional)',
      backupPreview: 'Preview file import',
      backupPreviewHint: 'Supports .seal and .dshbackup. Leave the passphrase blank to use the corresponding saved passphrase. Preview the changes before confirming the import.',
      backupImportImpact: 'Add {added}, replace {replaced}, remove {removed}, skip {skipped}.',
      backupImportApply: 'Overwrite this device from backup file',
      backupImportUndo: 'Undo file import',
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
      summaryTotal: 'Total',
      summaryPull: 'Pull',
      summaryPush: 'Push',
      summaryConflicts: 'Conflicts',
      summaryExcluded: 'Excluded',
      writeStrategyUnsupported: 'This WebDAV server proves neither strong-ETag CAS nor write locks; writes are disabled: {reasons}',
      previewHeading: 'Sync preview',
      preview: 'Preview',
      previewHint: 'Preview reads the current device and server state.',
      planReady: 'Ready',
      planConflict: 'Conflicts',
      planBlocked: 'Blocked',
      planNoop: 'No changes',
      planStale: 'Preview is stale',
      firstImportImpact: 'Replace {replaced}, remove {removed} within the selected scope.',
      firstPullConfirm: 'Use Undo last sync to recover content replaced or removed by the server import.',
      seed: 'Create the initial backup from this device',
      firstAdoption: 'Import from server and overwrite this device',
      recover: 'Recover unfinished sync',
      recoverHint: 'Recovery checks the server and device transaction before resuming or rolling back.',
      versionMismatch: 'This DSH version ({local}) is incompatible with the archive version ({remote}). Use a compatible version and preview again.',
      firstSeedModeRequired: 'The server is waiting for its initial backup. Wait for another device to publish, or switch to Two-way and preview again to create it here.',
      seedHint: 'The sync space is empty. Confirm to upload the selected content as the initial backup.',
      syncProgressLabel: 'Sync progress',
      syncProgressFirstImport: 'First import pending',
      syncProgressFirstImportHint: 'Preview the server backup and confirm which selected content it will overwrite.',
      syncProgressEmpty: 'Waiting for the initial backup',
      syncProgressEmptyHint: 'A device in Two-way mode can preview and confirm the initial backup.',
      syncProgressOffline: 'Offline, sync pending',
      syncProgressOfflineHint: 'Check the network and server connection, then preview again once connected.',
      syncProgressLocalPending: 'Changes pending sync',
      syncProgressLocalPendingHint: 'Preview and sync now or wait for the next automatic sync.',
      syncProgressRemotePending: 'Server published, local application pending',
      syncProgressRemotePendingHint: 'Select Recover unfinished sync to apply the published revision to this device.',
      syncProgressInstallFailed: 'Installation failed',
      syncProgressInstallFailedHint: 'Check the plugin source and installation error. After fixing it, recover unfinished sync or preview again.',
      syncProgressRestart: 'Restart pending',
      syncProgressRestartHint: 'Quit and reopen DeepSeek Harness, then refresh or recover unfinished sync.',
      syncProgressSynced: 'Synced',
      syncProgressBlocked: 'Sync paused',
      syncProgressBlockedHint: 'Use the error to check the passphrase, client version or server backup, then refresh and preview again.',
      syncProgressRevisions: 'Server {remote} · Applied on this device {applied}',
      legacyCleanupPending: 'Old backup files are still awaiting cleanup on the server.',
      legacyCleanupRetained: 'Some old files remain on the server because their ownership or safe deletion could not be verified.',
      legacyCleanupSourceChanged: 'The legacy sync space changed. Its remaining files were kept.',
      legacyCleanupDeleteUnsupported: 'The server did not pass conditional deletion checks. Old files were kept.',
      legacyCleanupFixedChanged: 'The current backup changed. Remaining old files were kept.',
      legacyCleanupLimitExceeded: 'The legacy files exceed the cleanup limit and remain on the server.',
      deviceLocal: 'device-local',
      conflictsHeading: 'Choose',
      conflictLocal: 'Keep local',
      conflictRemote: 'Use server',
      conflictDelete: 'Delete',
      digest: 'Digest',
      previewEmpty: 'Use Preview to review the changes before syncing.',
      actionsHeading: 'Actions',
      actionsRecoveryGroup: 'Recovery & rollback',
      apply: 'Sync now',
      applyHint: 'Sync now reads the latest state on both sides.',
      resolveConflictsHint: 'Choose an option for each conflict.',
      undo: 'Undo last sync',
      restore: 'Restore from server',
      restoreUndo: 'Undo that restore',
      repair: 'Upload repair',
      repairConfirm: 'I confirm the old remote object is preserved and a repair snapshot is uploaded',
      repairHint: 'When remote data is invalid, only an explicit upload repair writes; the old remote object is preserved.',
      noticeOk: 'Done: {message}',
      noticeError: 'Failed: {message}',
      noticeConnectionSaved: 'WebDAV connection saved',
      noticeConnectionRemoved: 'WebDAV connection removed',
      noticePassphraseSaved: 'Passphrase saved',
      noticePassphraseRemoved: 'Passphrase removed',
      noticePreviewRequired: 'Run Preview before syncing',
      noticePlanNotReady: 'The plan is {status}; nothing was applied',
      noticePreviewChanged: 'The preview or connection changed; run Preview again before syncing',
      noticeResolveConflicts: 'Choose an option for every conflict before syncing',
      noticeFirstUseConfirm: 'Preview the changes and choose the corresponding first-use action.',
      noticeInitialBackupExists: 'An initial backup is now on the server. Review the changes and confirm the server import.',
      noticeStatusVerifyPending: 'Sync returned a result, but the current connection status could not be verified; refresh before continuing.',
      noticeConnectionChangedRefresh: 'The connection changed; refresh before continuing.',
      noticeConnectionOrPreviewChanged: 'The connection or preview changed; run Preview again.',
      noticeNoUndo: 'There is no recorded change to undo',
      noticeRestoreNeedsPreview: 'Run Preview first so the restore binds to a validated observation',
      noticePreviewOrConnChanged: 'The preview or connection changed; run Preview again',
      noticeRestoreNoHead: 'The preview has no validated head generation to restore',
      noticeNoInvalidHead: 'There is no invalid remote head to repair',
      noticeConfirmInvalidHead: 'Confirm the current invalid head before uploading a repair',
      noticeNoNamespace: 'There is no sync file URL to copy',
      noticeNamespaceCopied: 'Sync file URL copied',
      noticeClipboardUnavailable: 'Clipboard is unavailable. Select and copy the file URL manually.',
      noticeSourceRootRequired: 'Enter an absolute library directory',
      noticeSourceRootDuplicate: 'That source root is already approved',
      noticeSelectOverride: 'Choose a local override to re-follow',
      noticePrivateLanRequired: 'Enter a private-LAN http:// IPv4 address before approving it',
      noticeBackupFolderSaved: 'Backup folder saved',
      noticeBackupPassphraseSaved: 'Backup passphrase saved',
      noticeBackupPassphraseRemoved: 'Backup passphrase removed',
      noticeBackupVerified: 'Backup version verified',
      noticeImportPathRequired: 'Enter the absolute path to a .seal or .dshbackup file.',
      noticeImportValidationFailed: 'Import validation failed ({code}).',
      noticeConnectNeedsCredentials: 'Save the WebDAV connection and sealing passphrase first.',
      noticeConnected: 'Connected to the sync space.',
      noticeConnectionSavedCreateFailed: 'Connection saved, but the server folder could not be created or verified: {message}. Check the error and retry Create this folder.',
      noticeLanAllowed: 'The LAN endpoint is allowed on this device.',
      noticeLanRemoved: 'The LAN endpoint permission was removed.',
      noticePending: 'Submitted, awaiting confirmation: {message}',
      noticeUnknown: 'Outcome unknown: {message}',
      noticeStale: 'Preview is stale; run Preview again.',
      noticeSyncChangedAgain: 'The sync state kept changing. Wait a moment and select Sync now again.',
      busy: 'Working…',
      unknown: 'unknown',
    }

    const dictionaries = { zh, en }

    const STYLE = `
      .dshsync-page { container-type: inline-size; display: flex; flex-direction: column; gap: 14px; width: 100%; max-width: 760px; color: var(--dsw-alias-label-primary); font-family: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', sans-serif); }
      .dshsync-page *, .dshsync-page *::before, .dshsync-page *::after { box-sizing: border-box; }
      .dshsync-page h2, .dshsync-page h3, .dshsync-page h4 { margin: 0; }
      .dshsync-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
      .dshsync-topbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding-bottom: 2px; }
      .dshsync-topbar-title { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 260px; }
      .dshsync-topbar-title h2 { font-size: 16px; font-weight: 600; line-height: 22px; color: var(--dsw-alias-label-primary); }
      .dshsync-topbar-actions { display: flex; align-items: center; gap: 8px; flex: none; }
      .dshsync-busy-pill { display: inline-flex; align-items: center; gap: 6px; padding: 3px 9px; border-radius: 999px; background: var(--dsw-alias-bg-module-platform, rgba(0, 0, 0, 0.04)); font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .dshsync-domain-head { display: flex; flex-direction: column; gap: 2px; padding: 10px 2px 0; }
      .dshsync-domain-head-title { font-size: 13px; font-weight: 600; line-height: 18px; color: var(--dsw-alias-label-secondary); }
      .dshsync-domain-head-desc { margin: 0; font-size: 12px; line-height: 17px; color: var(--dsw-alias-label-tertiary); }
      .dshsync-section { display: flex; flex-direction: column; gap: 12px; border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4)); border-radius: var(--dsw-radius-xl, 20px); background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2)); padding: 16px 18px; }
      .dshsync-section-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
      .dshsync-section-head h3 { font-size: 15px; font-weight: 600; line-height: 22px; color: var(--dsw-alias-label-primary); }
      .dshsync-section h4 { font-size: 13px; font-weight: 500; line-height: 20px; color: var(--dsw-alias-label-primary); }
      .dshsync-divider { height: 0; border: 0; border-top: 0.5px solid var(--dsw-alias-border-l2); margin: 2px 0; }
      .dshsync-subsection { display: flex; flex-direction: column; gap: 10px; padding-top: 12px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
      .dshsync-subpanel { display: flex; flex-direction: column; gap: 8px; padding: 12px 14px; border-radius: var(--dsw-radius-md, 12px); background: var(--dsw-alias-bg-module-platform, rgba(0, 0, 0, 0.03)); border: 0.5px solid var(--dsw-alias-border-l2); }
      .dshsync-readiness-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
      .dshsync-readiness-item { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border-radius: var(--dsw-radius-md, 12px); background: var(--dsw-alias-bg-module-platform, rgba(0, 0, 0, 0.03)); border: 0.5px solid var(--dsw-alias-border-l2); min-width: 0; }
      .dshsync-readiness-label { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 500; color: var(--dsw-alias-label-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .dshsync-form-grid-2 { display: grid; grid-template-columns: minmax(0, 2fr) minmax(150px, 1fr); gap: 10px 12px; }
      .dshsync-form-grid-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px 12px; }
      .dshsync-inline-form { display: flex; flex-wrap: wrap; gap: 8px; align-items: flex-end; }
      .dshsync-inline-form > .dshsync-field { flex: 1 1 240px; }
      .dshsync-inline-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; flex: none; }
      .dshsync-setting-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 0; border-top: 0.5px solid var(--dsw-alias-border-l2); }
      .dshsync-setting-row:first-of-type { padding-top: 2px; border-top: 0; }
      .dshsync-setting-text { display: flex; flex-direction: column; gap: 2px; min-width: 180px; flex: 1 1 220px; }
      .dshsync-setting-title { font-size: 13px; font-weight: 500; line-height: 20px; color: var(--dsw-alias-label-primary); }
      .dshsync-setting-control { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
      .dshsync-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
      .dshsync-row-between { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
      .dshsync-field { display: flex; flex-direction: column; gap: 5px; min-width: 0; flex: 1 1 180px; }
      .dshsync-field > span { font-size: 12px; font-weight: 500; line-height: 16px; color: var(--dsw-alias-label-secondary); }
      .dshsync-hint { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
      .dshsync-codebar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; border-radius: var(--dsw-radius-md, 12px); background: var(--dsw-alias-bg-module-platform, rgba(0, 0, 0, 0.03)); border: 0.5px solid var(--dsw-alias-border-l2); }
      .dshsync-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; font-size: 13px; line-height: 20px; }
      .dshsync-list-item { padding: 8px 12px; border-radius: var(--dsw-radius-md, 12px); background: var(--dsw-alias-bg-module-platform, rgba(0, 0, 0, 0.03)); border: 0.5px solid var(--dsw-alias-border-l2); }
      .dshsync-item { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; font-size: 13px; min-width: 0; }
      .dshsync-toggle-group { display: flex; flex-wrap: wrap; gap: 10px 18px; align-items: center; }
      .dshsync-toggle-pill { display: inline-flex; align-items: center; gap: 8px; padding: 6px 10px; border-radius: var(--dsw-radius-md, 12px); background: var(--dsw-alias-bg-module-platform, rgba(0, 0, 0, 0.03)); border: 0.5px solid var(--dsw-alias-border-l2); font-size: 13px; }
      .dshsync-stats-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
      .dshsync-stat-pill { display: inline-flex; align-items: baseline; gap: 6px; padding: 5px 10px; border-radius: var(--dsw-radius-sm, 8px); background: var(--dsw-alias-bg-module-platform, rgba(0, 0, 0, 0.03)); border: 0.5px solid var(--dsw-alias-border-l2); font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .dshsync-stat-pill strong { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary); }
      .dshsync-confirm-box { display: flex; flex-direction: column; gap: 8px; padding: 12px 14px; border-radius: var(--dsw-radius-md, 12px); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 10%, transparent); border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 35%, transparent); }
      .dshsync-alert { display: flex; flex-direction: column; gap: 4px; padding: 10px 12px; border-radius: var(--dsw-radius-md, 12px); font-size: 12px; line-height: 18px; }
      .dshsync-alert[data-kind='warn'] { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 10%, transparent); border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 32%, transparent); color: var(--dsw-alias-label-primary); }
      .dshsync-alert[data-kind='error'] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 10%, transparent); border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 32%, transparent); color: var(--dsw-alias-label-primary); }
      .dshsync-notice { border-radius: var(--dsw-radius-md, 12px); padding: 10px 12px; font-size: 13px; line-height: 19px; overflow-wrap: anywhere; }
      .dshsync-notice[data-kind='ok'] { background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #2f9e44) 11%, transparent); border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-success-primary, #2f9e44) 30%, transparent); }
      .dshsync-notice[data-kind='pending'], .dshsync-notice[data-kind='stale'] { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 12%, transparent); border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 34%, transparent); }
      .dshsync-notice[data-kind='error'] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 11%, transparent); border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 32%, transparent); }
      .dshsync-mono { font-family: var(--ds-font-family-code, 'SF Mono', 'JetBrains Mono', ui-monospace, Menlo, monospace); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; word-break: break-word; }
      @container (max-width: 600px) {
        .dshsync-readiness-grid, .dshsync-form-grid-2, .dshsync-form-grid-3 { grid-template-columns: minmax(0, 1fr); }
      }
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
      return left.baseUrl === right.baseUrl && left.username === right.username && (left.vaultId ?? 'default') === (right.vaultId ?? 'default')
    }

    function undoRevisionOf(data) {
      const sync = data?.sync
      if (sync?.undoAvailable === false) return null
      if (sync != null && Object.hasOwn(sync, 'undoRevision')) return typeof sync.undoRevision === 'string' && sync.undoRevision.length > 0 ? sync.undoRevision : null
      if (data?.undoAvailable === false) return null
      return typeof data?.undoRevision === 'string' && data.undoRevision.length > 0 ? data.undoRevision : null
    }

    function hasSyncCredentials(data) {
      return data?.secrets?.webdav?.configured === true && data?.secrets?.passphrase?.configured === true
    }

    function savedBackupUrl(webdav) {
      if (webdav?.configured !== true || typeof webdav.baseUrl !== 'string' || webdav.baseUrl.includes('[redacted]')) return null
      try { return `${endpoint.canonicalEndpoint(webdav.baseUrl)}/${SYNC_FILE_NAME}` } catch { return null }
    }

    function firstUseOf(preview, mode = preview?.plan?.mode) {
      const confirmation = preview?.confirmation
      const plan = preview?.plan
      if (confirmation?.firstPullConfirmationRequired === true || confirmation?.requiredInput === 'confirmFirstPull') return 'confirmFirstPull'
      if (mode === 'bidirectional' && plan?.firstJoin === true && plan.digests?.remote === null
        && (confirmation?.seedRequired === true || confirmation?.requiredInput === 'seed')) return 'seed'
      return null
    }

    function firstImportImpact(plan) {
      const items = plan.items ?? []
      const removed = plan.summary?.deleteLocal ?? items.filter(item => item.action === 'delete-local').length
      const replaced = plan.summary?.overwritesLocal === undefined
        ? items.filter(item => item.action === 'pull' && (item.overwritesLocal === true || item.previousLocal != null)).length
        : Math.max(0, plan.summary.overwritesLocal - removed)
      return { replaced, removed }
    }

    const PROGRESS_STAGES = {
      'first-import': 'syncProgressFirstImport',
      offline: 'syncProgressOffline',
      'pending-local': 'syncProgressLocalPending',
      'install-failed': 'syncProgressInstallFailed',
      'restart-pending': 'syncProgressRestart',
      synced: 'syncProgressSynced',
    }

    function progressStage(progress, transaction) {
      if (progress.phase === 'pending-local' && typeof progress.remoteRevision === 'string'
        && progress.remoteRevision !== progress.appliedRevision && ['pending', 'unknown'].includes(transaction?.state)) {
        return 'syncProgressRemotePending'
      }
      if (progress.phase === 'first-import') {
        if (progress.code != null && progress.code !== 'confirmation-required' && progress.code !== 'waiting-for-initial-snapshot') {
          return 'syncProgressBlocked'
        }
        if (progress.remoteRevision == null) return 'syncProgressEmpty'
      }
      return PROGRESS_STAGES[progress.phase] ?? 'syncProgressBlocked'
    }

    function syncProgressOf(snapshot) {
      return snapshot.preview?.syncProgress ?? snapshot.data?.sync?.syncProgress ?? snapshot.data?.syncProgress
    }

    const NO_INPUT = new Set(['status', 'forgetPassphrase', 'forgetWebDav', 'clearLastResult', 'recover', 'backupStatus', 'backupNow', 'backupForgetPassphrase'])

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
        drafts: { baseUrl: '', collection: 'dsh备份', username: '', password: '', passphrase: '', sourceRoot: '', vaultId: '', backupPassphrase: '', backupDirectory: '', backupExportDirectory: '', backupImportPath: '', backupImportPassphrase: '' },
        backup: null,
        backupPickerUnavailable: false,
        backupPreview: null,
        backupImportUndoTag: null,
        conflicts: {},
        resolvedChoices: null,
        repairConfirmed: false,
        consentKey: null,
        repairConsentKey: null,
      }
      const listeners = new Set()
      let activeRuns = 0
      let backupImportDraftRevision = 0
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
          if (state.consentKey !== null || state.repairConsentKey !== null) resetConsent()
          return
        }
        const key = observationKey()
        const repairKey = repairConsentKeyOf()
        const patch = {}
        if (key !== state.consentKey) {
          patch.consentKey = key
          patch.conflicts = {}
          patch.resolvedChoices = null
        }
        if (key !== state.consentKey || repairKey !== state.repairConsentKey) {
          patch.repairConsentKey = repairKey
          patch.repairConfirmed = false
        }
        if (Object.keys(patch).length > 0) publish(patch)
      }

      function resetConsent() {
        publish({ conflicts: {}, resolvedChoices: null, repairConfirmed: false, consentKey: null, repairConsentKey: null })
      }
      function clearPreviewConsent() {
        publish({ preview: null, conflicts: {}, resolvedChoices: null, repairConfirmed: false, consentKey: null, repairConsentKey: null })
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
        clearPreviewConsent()
        if (data !== null) {
          const next = bindingChanged ? clearReceipts(data) : data
          const sync = bindingChanged && next.sync != null
            ? { ...next.sync, connected: false, connectionChanged: next.sync.connected === true || next.sync.connectionChanged === true, remote: null, syncProgress: null, version: null }
            : next.sync
          publish({ data: {
            ...next,
            sync,
            ...(bindingChanged ? { syncProgress: null } : {}),
            lanApprovals: Array.isArray(next.lanApprovals) ? next.lanApprovals.map(approval => ({ ...approval, active: sameOpaqueId(approval.id, saved.activeApprovalId) })) : next.lanApprovals,
            preview: { valid: false, invalidated: true, planRevision: null, headGeneration: null },
            secrets: { ...next.secrets, webdav: { configured: true, baseUrl: saved.baseUrl, username: saved.username, vaultId: saved.vaultId ?? 'default', namespace: SYNC_FILE_NAME, ...(isOpaqueId(saved.bindingId) ? { bindingId: [...saved.bindingId] } : {}), ...(saved.allowInsecureHttp === true ? { allowInsecureHttp: true } : {}) } },
          } })
        }
        publish({
          drafts: { ...state.drafts, baseUrl: expected ?? drafts.baseUrl, collection: collectionNameOf(expected) ?? drafts.collection, username: drafts.username, vaultId: drafts.vaultId, password: '' },
          draftBindingId: isOpaqueId(saved.bindingId) ? [...saved.bindingId] : null,
          maskedConnectionFields: [],
          ...(bindingChanged ? { collection: null } : {}),
        })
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
        adoptOwnerStatus({ ...data, ...status, settings, mode: settings.mode, lanApprovals })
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

      function adoptOwnerStatus(data, patch = {}) {
        const previous = state.data
        if (previous !== null && (!sameSavedBinding(previous?.secrets?.webdav, data?.secrets?.webdav)
          || previous?.sync?.deviceId !== data?.sync?.deviceId)) clearPreviewConsent()
        publish({ ...patch, data })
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

      function sameSyncTarget(data) {
        return sameSavedBinding(data?.secrets?.webdav, state.data?.secrets?.webdav)
          && data?.sync?.deviceId === state.data?.sync?.deviceId
      }

      async function refreshAfterStaleApply(firstUse, data) {
        await controller.refreshStatus()
        if (firstUse === null || !sameSyncTarget(data)) return
        try {
          const preview = await controller.preview({ fresh: true, silent: false })
          const nextAction = firstUseOf(preview, state.data?.settings?.mode)
          if (nextAction !== null) {
            const code = firstUse === 'seed' && nextAction === 'confirmFirstPull' ? 'noticeInitialBackupExists' : 'noticeFirstUseConfirm'
            publish({ notice: { kind: 'pending', code, message: en[code] } })
          }
        } catch { /* The old first-use confirmation remains disarmed. */ }
      }

      async function readBackupStatus() {
        const backup = await call('backupStatus')
        const undoTag = backup?.import?.undoTag
        publish({ backup, ...(backup?.import ? { backupImportUndoTag: typeof undoTag === 'string' && undoTag !== '' ? undoTag : null } : {}) })
      }

      function recordFileImportOutcome(result, status, patch = {}) {
        const data = state.data
        const transaction = result?.transaction
        publish({
          ...patch,
          ...(data !== null && transaction != null ? { data: { ...data, transaction } } : {}),
          notice: noticeForStatus(status, result),
        })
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
          const changed = state.drafts[field] !== value
          const changesBinding = changed && ['baseUrl', 'collection', 'username', 'password', 'vaultId'].includes(field)
          const changesImport = changed && ['backupImportPath', 'backupImportPassphrase'].includes(field)
          if (changesImport) backupImportDraftRevision += 1
          publish({
            drafts: { ...state.drafts, [field]: value },
            maskedConnectionFields: state.maskedConnectionFields.filter(entry => entry !== field),
            ...(changesBinding ? { draftBindingId: null } : {}),
            ...(changesImport ? { backupPreview: null } : {}),
          })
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
          activeRuns += 1
          publish({ busy: key, notice: options.preserveNotice === true ? state.notice : null })
          try {
            await operation()
          } catch (error) {
            if ((key === 'saveConnection' || key === 'connectAndProvision') && error?.code === 'DSHSYNC_INSECURE_HTTP_NOT_ALLOWED') {
              publish({ draftApproval: null })
            }
            publish({ notice: { kind: 'error', code: 'noticeError', params: { message: error?.message ?? String(error) }, message: error?.message ?? String(error) } })
          } finally {
            activeRuns = Math.max(0, activeRuns - 1)
            if (activeRuns === 0) publish({ busy: null })
          }
        },

        async load() {
          publish({ phase: 'loading', error: null })
          try {
            const data = await call('status')
            adoptOwnerStatus(data, { phase: 'ready' })
            seedDrafts(data)
            try { await readBackupStatus() } catch { publish({ backup: { available: false, reason: 'backup-unavailable' } }) }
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
            adoptOwnerStatus(data, { phase: 'ready', error: null })
            seedDrafts(data)
            try { await readBackupStatus() } catch { /* keep previous bounded state */ }
          }, { preserveNotice: true })
        },

        async preview({ silent = false, fresh = false } = {}) {
          const data = state.data
          const binding = data?.secrets?.webdav
          const payload = {
            silent,
            categories: data?.settings?.categories ?? { plugins: true, instructions: true, skills: true },
            mode: data?.settings?.mode ?? 'bidirectional',
            ...(isOpaqueId(binding?.bindingId) ? { expectedBindingId: [...binding.bindingId] } : {}),
          }
          if (!fresh && typeof state.preview?.observation?.planRevision === 'string') payload.planRevision = state.preview.observation.planRevision
          if (!fresh && typeof state.preview?.observation?.headGeneration === 'string') payload.expectedHeadGeneration = state.preview.observation.headGeneration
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
            publish({ notice: { kind: 'ok', code: 'noticeConnectionSaved', message: 'WebDAV connection saved' } })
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
              const created = result?.created === true
              publish({
                collection: result,
                notice: {
                  kind: 'ok',
                  code: created ? 'provisionCollectionOk' : 'provisionCollectionExists',
                  message: created ? 'The backup folder on the server is ready' : 'The backup folder already exists on the server and is confirmed usable',
                },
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
            const created = result?.created === true
            publish({
              collection: result,
              notice: {
                kind: 'ok',
                code: created ? 'provisionCollectionOk' : 'provisionCollectionExists',
                message: created ? 'The backup folder on the server is ready' : 'The backup folder already exists on the server and is confirmed usable',
              },
            })
          })
        },

        async connect() {
          if (state.busy !== null) return
          await controller.run('connect', async () => {
            const displayed = state.data
            if (!hasSyncCredentials(displayed)) {
              publish({ notice: { kind: 'error', code: 'noticeConnectNeedsCredentials', message: en.noticeConnectNeedsCredentials } })
              return
            }
            clearPreviewConsent()
            const binding = displayed.secrets.webdav
            const verify = async () => {
              const expectedData = state.data
              const status = await call('status')
              if (state.data === expectedData) adoptOwnerStatus(status)
              if (state.data !== status || !hasSyncCredentials(status) || !sameSavedBinding(binding, status.secrets.webdav)) {
                publish({ notice: { kind: 'stale', code: 'noticeConnectionChangedRefresh', message: en.noticeConnectionChangedRefresh } })
                return false
              }
              return true
            }
            if (!await verify()) return
            const result = await call('connect', {})
            if (!await verify()) return
            if (['blocked', 'failed', 'pending', 'unknown'].includes(result?.status)) {
              publish({ notice: noticeForStatus(result.status, result) })
              return
            }
            publish({ notice: { kind: 'ok', code: 'noticeConnected', message: en.noticeConnected } })
            await controller.preview({ silent: true })
          })
        },

        async forgetConnection() {
          await controller.run('forgetConnection', async () => {
            const result = await call('forgetWebDav')
            publish({ maskedConnectionFields: [], draftBindingId: null, draftApproval: null })
            const data = state.data
            if (data !== null) {
              const next = clearReceipts(data)
              const sync = next.sync == null ? next.sync : { ...next.sync, connected: false, connectionChanged: false, remote: null, syncProgress: null, version: null }
              publish({ data: { ...next, sync, syncProgress: null, lanApprovals: Array.isArray(next.lanApprovals) ? next.lanApprovals.map(approval => ({ ...approval, active: false })) : next.lanApprovals, secrets: { ...next.secrets, webdav: result.webdav ?? { configured: false } } }, drafts: { ...state.drafts, password: '' } })
              clearPreviewConsent()
              reconcileConsent()
            } else {
              publish({ drafts: { ...state.drafts, password: '' } })
            }
            publish({ notice: { kind: 'ok', code: 'noticeConnectionRemoved', message: 'WebDAV connection removed' } })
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
            publish({ drafts: { ...state.drafts, passphrase: '' }, notice: { kind: 'ok', code: 'noticePassphraseSaved', message: 'Passphrase saved' } })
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
            publish({ drafts: { ...state.drafts, passphrase: '' }, notice: { kind: 'ok', code: 'noticePassphraseRemoved', message: 'Passphrase removed' } })
          })
        },

        async apply({ firstUse = null, consentKey = state.consentKey, fresh = false } = {}) {
          if (state.busy !== null) return
          const applyObservation = async key => {
            const plan = state.preview?.plan
            if (plan == null) {
              publish({ notice: { kind: 'error', code: 'noticePreviewRequired', message: en.noticePreviewRequired } })
              return
            }
            if (!isOpaqueId(state.preview?.observationId) || key !== state.consentKey || observationKey() !== state.consentKey) {
              publish({ notice: { kind: 'stale', code: 'noticePreviewChanged', message: en.noticePreviewChanged } })
              return
            }
            const required = firstUseOf(state.preview, state.data?.settings?.mode)
            if (firstUse !== required || (plan.firstJoin === true && required === null && plan.status !== 'conflict')) {
              publish({ notice: { kind: 'error', code: 'noticeFirstUseConfirm', message: en.noticeFirstUseConfirm } })
              return
            }
            if (plan.status !== 'ready' && plan.status !== 'conflict' && plan.status !== 'noop') {
              publish({ notice: { kind: 'error', code: 'noticePlanNotReady', params: { status: plan.status }, message: `The plan is ${plan.status}; nothing was applied` } })
              return
            }
            const planConflicts = plan.conflicts ?? []
            const missingChoice = planConflicts.some(conflict => state.conflicts[conflict.key] === undefined)
            if (missingChoice) {
              publish({ notice: { kind: 'error', code: 'noticeResolveConflicts', message: en.noticeResolveConflicts } })
              return
            }
            const choices = Array.isArray(state.resolvedChoices)
              ? state.resolvedChoices
              : planConflicts.map(conflict => ({ key: conflict.key, choice: state.conflicts[conflict.key] }))
            const seed = firstUse === 'seed'
            const confirmFirstPull = firstUse === 'confirmFirstPull'
            const applyRevision = state.preview?.observation?.planRevision ?? plan.revision
            const observationId = [...state.preview.observationId]
            const applyData = state.data
            let result
            try {
              result = await call('apply', { revision: applyRevision, choices, seed, confirmFirstPull, expectedObservationId: observationId })
            } catch (error) {
              if (['DSHSYNC_RECONNECT_REQUIRED', 'stale-preview', 'dshsync/stale-preview'].includes(error?.code)) {
                clearPreviewConsent()
                publish({ notice: { kind: 'stale', code: 'noticeStale', message: en.noticeStale } })
                return applyData
              }
              throw error
            }
            const seedRace = seed && (result?.status === 'conflict-remote'
              || (result?.code === 'confirmation-required' && firstUseOf(result) === 'confirmFirstPull'))
            if (result?.status === 'stale-preview' || seedRace) {
              clearPreviewConsent()
              publish({ notice: noticeForStatus('stale-preview', result) })
              return applyData
            }
            const willAdoptPlan = result?.status !== 'applied' && result?.status !== 'noop' && result?.plan != null
            if (result?.status === 'applied' || result?.status === 'noop' || willAdoptPlan) {
              let status
              try {
                status = await call('status')
              } catch {
                clearPreviewConsent()
                if (state.data === applyData) publish({ data: clearReceipts(state.data) })
                publish({ notice: { kind: 'pending', code: 'noticeStatusVerifyPending', message: 'Sync returned a result, but the current connection status could not be verified; refresh before continuing.' } })
                return
              }
              if (state.data !== applyData) {
                clearPreviewConsent()
                publish({ notice: { kind: 'stale', code: 'noticeConnectionChangedRefresh', params: {}, message: 'The connection changed; refresh before continuing.' } })
                return
              }
              const validBinding = sameSavedBinding(applyData?.secrets?.webdav, status?.secrets?.webdav)
              const ownerPreview = status?.preview
              const revision = result?.observation?.planRevision ?? result?.plan?.revision
              const validRevision = typeof ownerPreview?.planRevision !== 'string' || typeof revision !== 'string' || ownerPreview.planRevision === revision
              adoptOwnerStatus(status)
              if (!validBinding || (willAdoptPlan && (ownerPreview?.valid !== true || ownerPreview?.invalidated === true || !validRevision || !sameOpaqueId(observationId, ownerPreview?.observationId)))) {
                clearPreviewConsent()
                publish({ notice: { kind: 'stale', code: 'noticeConnectionOrPreviewChanged', params: {}, message: 'The connection or preview changed; run Preview again.' } })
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
                firstSeed: result.firstSeed,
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
          }
          await controller.run('apply', async () => {
            if (!fresh || firstUse !== null) {
              const expired = await applyObservation(consentKey)
              if (expired) await refreshAfterStaleApply(firstUse, expired)
              return
            }
            const target = state.data
            for (let attempt = 0; attempt < 2; attempt += 1) {
              const preview = await controller.preview({ fresh: true })
              if (!sameSyncTarget(target)) return
              if (preview !== null) {
                if (firstUseOf(preview, state.data?.settings?.mode) !== null || preview.plan?.firstJoin === true) {
                  publish({ notice: null })
                  return
                }
                if (!await applyObservation(state.consentKey)) return
                await controller.refreshStatus()
                if (!sameSyncTarget(target)) return
              }
            }
            publish({ notice: { kind: 'stale', code: 'noticeSyncChangedAgain', message: en.noticeSyncChangedAgain } })
          })
        },

        async undo() {
          await controller.run('undo', async () => {
            const data = state.data
            const revision = undoRevisionOf(data)
            if (typeof revision !== 'string' || revision.length === 0) {
              publish({ notice: { kind: 'error', code: 'noticeNoUndo', message: 'There is no recorded change to undo' } })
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
              publish({ notice: { kind: 'error', code: 'noticeRestoreNeedsPreview', message: 'Run Preview first so the restore binds to a validated observation' } })
              return
            }
            if (observationKey() !== state.consentKey) {
              publish({ notice: { kind: 'error', code: 'noticePreviewOrConnChanged', message: 'The preview or connection changed; run Preview again' } })
              resetConsent()
              return
            }
            const binding = bindingOf()
            if (binding === null) {
              publish({ notice: { kind: 'error', code: 'noticeRestoreNoHead', message: 'The preview has no validated head generation to restore' } })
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
            publish({ notice: noticeForStatus(result?.status === 'undone' ? 'applied' : result?.status, result) })
            clearPreviewConsent()
            await controller.refreshStatus()
          })
        },

        async repair() {
          await controller.run('repair', async () => {
            const binding = repairBindingOf()
            if (binding === null) {
              publish({ notice: { kind: 'error', code: 'noticeNoInvalidHead', message: 'There is no invalid remote head to repair' } })
              return
            }
            if (state.repairConsentKey === null || state.repairConsentKey !== repairConsentKeyOf() || state.repairConfirmed !== true) {
              publish({ notice: { kind: 'error', code: 'noticeConfirmInvalidHead', message: 'Confirm the current invalid head before uploading a repair' } })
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
            try { await controller.preview({ silent: true }) } catch { /* Local setting saved; ignore unready silent preview error. */ }
          })
        },

        async copyNamespace() {
          const url = savedBackupUrl(state.data?.secrets?.webdav)
          if (url === null) {
            publish({ notice: { kind: 'error', code: 'noticeNoNamespace', message: en.noticeNoNamespace } })
            return
          }
          try {
            await navigator.clipboard.writeText(url)
            publish({ notice: { kind: 'ok', code: 'noticeNamespaceCopied', message: en.noticeNamespaceCopied } })
          } catch {
            publish({ notice: { kind: 'error', code: 'noticeClipboardUnavailable', message: en.noticeClipboardUnavailable } })
          }
        },

        async addSourceRoot() {
          await controller.run('addSourceRoot', async () => {
            const path = state.drafts.sourceRoot.trim()
            if (path.length === 0) {
              publish({ notice: { kind: 'error', code: 'noticeSourceRootRequired', message: 'Enter an absolute library directory' } })
              return
            }
            const current = state.data?.settings?.approvedSourceRoots ?? []
            if (current.includes(path)) {
              publish({ notice: { kind: 'error', code: 'noticeSourceRootDuplicate', message: 'That source root is already approved' } })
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
            try { await controller.preview({ silent: true }) } catch { /* Local setting saved; ignore unready silent preview error. */ }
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
            try { await controller.preview({ silent: true }) } catch { /* Local setting saved; ignore unready silent preview error. */ }
          })
        },

        async setInterval(intervalMinutes) {
          await controller.run('setInterval', async () => {
            const wasOff = state.data?.settings?.autoIntervalMinutes === 0 && intervalMinutes > 0
            const patch = wasOff ? { autoIntervalMinutes: intervalMinutes, follow: true } : { autoIntervalMinutes: intervalMinutes }
            const result = await call('updateSettings', patch)
            const data = state.data
            if (data !== null) {
              const settings = result?.settings ?? { ...data.settings, autoIntervalMinutes: intervalMinutes, follow: intervalMinutes === 0 ? false : (wasOff ? true : data.settings.follow) }
              reconcileApprovalUpdate(result, settings)
            }
            try { await controller.preview({ silent: true }) } catch { /* Local setting saved; ignore unready silent preview error. */ }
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
            try { await controller.preview({ silent: true }) } catch { /* Local setting saved; ignore unready silent preview error. */ }
          })
        },

        async setFollow(enabled) {
          await controller.run('setFollow', async () => {
            const currentInterval = state.data?.settings?.autoIntervalMinutes ?? 3
            const intervalMinutes = enabled && currentInterval === 0 ? 3 : currentInterval
            let result
            try {
              result = await call('follow', { enabled, intervalMinutes })
            } finally {
              clearPreviewConsent()
            }
            const data = state.data
            if (data !== null) {
              const nextFollow = typeof result?.enabled === 'boolean' ? result.enabled : (enabled && intervalMinutes !== 0)
              const nextInterval = typeof result?.intervalMinutes === 'number' ? result.intervalMinutes : intervalMinutes
              publish({ data: { ...data, settings: { ...data.settings, follow: nextFollow, autoIntervalMinutes: nextInterval }, mode: result?.mode ?? data.settings.mode } })
            }
          })
        },

        async resumeFollow(key) {
          await controller.run('resumeFollow', async () => {
            if (typeof key !== 'string' || key.length === 0) {
              publish({ notice: { kind: 'error', code: 'noticeSelectOverride', message: 'Choose a local override to re-follow' } })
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
              publish({ notice: { kind: 'error', code: 'noticePrivateLanRequired', message: 'Enter a private-LAN http:// IPv4 address before approving it' } })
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
          await controller.run('refreshBackup', readBackupStatus, { preserveNotice: true })
        },

        async chooseBackupFolder() {
          await controller.run('chooseBackupFolder', async () => {
            const path = await resolveBackupDirectory('backupDirectory', 'backupDirectoryPathRequired')
            if (path === null) return
            const result = await call('backupSetDirectory', { path })
            publish({ backup: result, notice: { kind: 'ok', code: 'noticeBackupFolderSaved', message: 'Backup folder saved' } })
          }, { preserveNotice: true })
        },

        async saveBackupPassphrase() {
          await controller.run('saveBackupPassphrase', async () => {
            const result = await call('backupSavePassphrase', { passphrase: state.drafts.backupPassphrase })
            publish({ backup: result, drafts: { ...state.drafts, backupPassphrase: '' }, notice: { kind: 'ok', code: 'noticeBackupPassphraseSaved', message: 'Backup passphrase saved' } })
          })
        },

        async forgetBackupPassphrase() {
          await controller.run('forgetBackupPassphrase', async () => {
            const result = await call('backupForgetPassphrase')
            publish({ backup: result, drafts: { ...state.drafts, backupPassphrase: '' }, notice: { kind: 'ok', code: 'noticeBackupPassphraseRemoved', message: 'Backup passphrase removed' } })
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
            publish({ backup: result, notice: { kind: 'ok', code: 'backupSaved', message: 'Backup settings saved.' } })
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
            publish({ backup: result, notice: { kind: 'ok', code: 'backupSaved', message: 'Backup settings saved.' } })
          })
        },

        async backupNow() {
          await controller.run('backupNow', async () => {
            const result = await call('backupNow')
            const id = result?.run?.id ?? 'new version'
            publish({ backup: result, notice: { kind: 'ok', code: 'backupRunDone', params: { id }, message: `Backup complete (${id})` } })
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
              ? { kind: 'ok', code: 'noticeBackupVerified', message: 'Backup version verified' }
              : { kind: 'error', message: result.verified?.reason ?? result.verified?.status ?? 'Backup version is not usable' } })
          })
        },

        async exportBackupVersion(id) {
          await controller.run('exportBackupVersion', async () => {
            const destinationDir = await resolveBackupDirectory('backupExportDirectory', 'backupExportDirectoryPathRequired')
            if (destinationDir === null) return
            const result = await call('backupExport', { id, destinationDir })
            publish({ notice: { kind: 'ok', code: 'backupExportDone', params: { filename: result.filename, size: result.sizeBytes }, message: `Exported ${result.filename} (${result.sizeBytes} bytes)` } })
          }, { preserveNotice: true })
        },

        async previewBackupImport() {
          if (state.busy !== null) return
          await controller.run('previewBackupImport', async () => {
            const path = state.drafts.backupImportPath.trim()
            if (!path.startsWith('/') || !/\.(seal|dshbackup)$/iu.test(path)) {
              publish({ notice: { kind: 'error', code: 'noticeImportPathRequired', message: en.noticeImportPathRequired } })
              return
            }
            const passphrase = state.drafts.backupImportPassphrase
            const revision = backupImportDraftRevision
            publish({ backupPreview: null, drafts: { ...state.drafts, backupImportPassphrase: '' } })
            let result
            try {
              result = await call('backupImportPreview', { path, ...(passphrase === '' ? {} : { passphrase }) })
            } catch (error) {
              result = { ok: false, code: error?.code }
            }
            if (revision !== backupImportDraftRevision) return
            if (result?.ok === true) publish({ backupPreview: result })
            else {
              const code = result?.code ?? 'unknown'
              publish({ backupPreview: result, notice: { kind: 'error', code: 'noticeImportValidationFailed', params: { code }, message: code } })
            }
          })
        },

        async applyBackupImport(confirmationTag) {
          if (state.busy !== null || state.backupPreview?.ok !== true || typeof confirmationTag !== 'string'
            || confirmationTag.length === 0 || state.backupPreview.confirmationTag !== confirmationTag) return
          await controller.run('applyBackupImport', async () => {
            publish({ backupPreview: null })
            clearPreviewConsent()
            const result = await call('backupImportApply', { confirmationTag })
            const status = result?.status ?? (result?.ok === true ? 'applied' : 'failed')
            const applied = status === 'applied' || status === 'restored'
            const undoTag = typeof result?.undoTag === 'string' && result.undoTag.length > 0 ? result.undoTag : null
            recordFileImportOutcome(result, applied ? 'applied' : status,
              applied || undoTag !== null ? { backupImportUndoTag: undoTag } : {})
          })
        },

        async undoBackupImport(undoTag) {
          if (state.busy !== null || typeof undoTag !== 'string' || undoTag.length === 0 || undoTag !== state.backupImportUndoTag) return
          await controller.run('undoBackupImport', async () => {
            publish({ backupPreview: null, backupImportUndoTag: null })
            clearPreviewConsent()
            const result = await call('backupImportUndo', { undoTag })
            const status = result?.status ?? (result?.ok === true ? 'undone' : 'failed')
            recordFileImportOutcome(result, status === 'undone' ? 'applied' : status)
          })
        },

        bindingOf,
        repairBindingOf,
      }
      return controller
    }

    function createPage({ React, primitives }) {
      const { Button, Input, Switch, SegmentedControl, Tag, StateDot } = primitives

      function Field({ label, hideLabel = false, children }) {
        return h('label', { className: 'dshsync-field' }, h('span', hideLabel ? { className: 'dshsync-sr-only' } : null, label), children)
      }

      function formatBytes(bytes) {
        if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '0 B'
        if (bytes < 1024) return `${bytes} B`
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB (${bytes} B)`
        return `${(bytes / (1024 * 1024)).toFixed(2)} MB (${bytes} B)`
      }

      function renderNotice(snapshot, t) {
        if (snapshot.notice === null) return null
        const text = snapshot.notice.code !== undefined
          ? tr(t, snapshot.notice.code, snapshot.notice.params)
          : snapshot.notice.message
        return h('div', { className: 'dshsync-notice', 'data-kind': snapshot.notice.kind, role: 'status' }, text)
      }

      function renderSyncProgress(progress, transaction, t) {
        if (typeof progress?.phase !== 'string') return null
        const stage = progressStage(progress, transaction)
        const guidance = stage === 'syncProgressSynced' ? null : t(`${stage}Hint`)
        return h('div', { className: 'dshsync-subpanel', role: 'status', 'aria-label': t('syncProgressLabel') },
          h('div', { className: 'dshsync-row' },
            h('strong', null, t(stage)),
            typeof progress.code === 'string' && progress.code !== '' ? h('span', { className: 'dshsync-mono' }, progress.code) : null),
          h('p', { className: 'dshsync-hint dshsync-mono' }, tr(t, 'syncProgressRevisions', {
            remote: progress.remoteRevision ?? t('unknown'), applied: progress.appliedRevision ?? t('unknown'),
          })),
          guidance === null ? null : h('p', { className: 'dshsync-hint' }, guidance))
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
        const version = sync?.version
        const cleanupCode = sync?.code
        const cleanupLabels = {
          'legacy-cleanup-pending': 'legacyCleanupPending',
          'legacy-cleanup-source-changed': 'legacyCleanupSourceChanged',
          'legacy-cleanup-conditional-delete-unsupported': 'legacyCleanupDeleteUnsupported',
          'legacy-cleanup-fixed-backup-changed': 'legacyCleanupFixedChanged',
          'legacy-cleanup-limit-exceeded': 'legacyCleanupLimitExceeded',
        }
        const legacyCleanupHint = cleanupCode?.startsWith?.('legacy-cleanup-')
          ? t(cleanupLabels[cleanupCode] ?? 'legacyCleanupRetained') : null
        return h('section', { className: 'dshsync-section' },
          h('div', { className: 'dshsync-section-head' },
            h('h3', null, t('statusHeading')),
            h('div', { className: 'dshsync-row' },
              h(Tag, { tone: desktop.supported ? 'success' : 'danger' }, tr(t, 'desktopValue', { profile: desktop.profile ?? t('unknown'), platform: desktop.platform ?? t('unknown'), version: desktop.version ?? t('unknown') })),
              h(Button, { size: 'sm', variant: 'outline', onClick: () => { void controller.refreshStatus() } }, t('refresh')))),
          h('div', { className: 'dshsync-readiness-grid' },
            h('div', { className: 'dshsync-readiness-item' },
              h('span', { className: 'dshsync-readiness-label' },
                StateDot ? h(StateDot, { tone: webdav?.configured ? 'success' : 'warning' }) : null,
                t('readinessConn')),
              h(Tag, { tone: webdav?.configured ? 'success' : 'warning' }, webdav?.configured ? t('configured') : t('missing'))),
            h('div', { className: 'dshsync-readiness-item' },
              h('span', { className: 'dshsync-readiness-label' },
                StateDot ? h(StateDot, { tone: passphrase?.configured ? 'success' : 'warning' }) : null,
                t('readinessPassphrase')),
              h(Tag, { tone: passphrase?.configured ? 'success' : 'warning' }, passphrase?.configured ? t('configured') : t('missing')))),
          renderSyncProgress(syncProgressOf(snapshot), transaction, t),
          legacyCleanupHint === null ? null : h('p', { className: 'dshsync-hint', role: 'status' }, legacyCleanupHint),
          typeof sync?.deviceId === 'string'
            ? h('p', { className: 'dshsync-hint dshsync-mono' }, `${t('deviceId')} · ${sync.deviceId}`)
            : null,
          version?.equal === false && typeof version.local === 'string' && typeof version.remote === 'string'
            ? h('div', { className: 'dshsync-alert', 'data-kind': 'warn' }, tr(t, 'versionMismatch', { local: version.local, remote: version.remote }))
            : null,
          desktop.supported === false
            ? h('div', { className: 'dshsync-alert', 'data-kind': 'error' }, h('span', null, t('unsupported')))
            : null,
          data.coordinator?.available === false
            ? h('div', { className: 'dshsync-alert', 'data-kind': 'warn' }, h('span', null, tr(t, 'coordinatorUnavailable', { reason: data.coordinator.reason ?? t('unknown') })))
            : null,
          transaction?.state === 'pending'
            ? h('div', { className: 'dshsync-alert', 'data-kind': 'warn' }, h('span', null, tr(t, 'transactionPending', { reason: transaction.reason ?? t('unknown') })))
            : null,
          transaction?.state === 'unknown'
            ? h('div', { className: 'dshsync-alert', 'data-kind': 'warn' }, h('span', null, tr(t, 'transactionUnknown', { reason: transaction.reason ?? t('unknown') })))
            : null,
          transaction?.restartRequired === true
            ? h('div', { className: 'dshsync-alert', 'data-kind': 'warn' }, h('span', null, t('restart')))
            : null,
          last !== null
            ? h('div', { className: 'dshsync-codebar' },
              h('span', { className: 'dshsync-hint' }, `${t('lastResult')}: ${last.status}${last.code !== undefined ? ` · ${last.code}` : ''}${last.message !== undefined ? ` · ${last.message}` : ''}${last.replacement !== undefined ? ` · ${t('replacement')} ${JSON.stringify(last.replacement)}` : ''}`),
              h(Button, { size: 'sm', variant: 'ghost', onClick: () => { void controller.clearLastResult() } }, t('clear')))
            : h('p', { className: 'dshsync-hint' }, t('noResult')),
          lastRestore !== null ? h('p', { className: 'dshsync-hint' }, `${t('lastRestore')}: ${lastRestore.status} (${lastRestore.revision ?? t('unknown')})`) : null)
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
        const hasRedactedTypedRemoval = draftPlain !== null && approvals.some(approval => approval.endpoint.includes('[redacted]'))
        const showLanPanel = approvals.length > 0 || needsPlainApproval || hasRedactedTypedRemoval
        const destination = effectiveDestination(snapshot)
        const draftBackupUrl = destination === null ? null : `${destination}/${SYNC_FILE_NAME}`
        const savedUrl = savedBackupUrl(webdav)
        const connectionChanged = data?.sync?.connectionChanged === true || data?.sync?.code === 'connection-changed'
        const canConnect = hasSyncCredentials(data) && data?.coordinator?.available === true
        return h('section', { className: 'dshsync-section' },
          h('div', { className: 'dshsync-section-head' },
            h('h3', null, t('connHeading'))),
          h('p', { className: 'dshsync-hint' }, t('connIntro')),
          h('h4', null, t('connSubServer')),
          h('div', { className: 'dshsync-form-grid-2' },
            h(Field, { label: t('baseUrl') }, h(Input, {
              value: snapshot.drafts.baseUrl, 'aria-label': t('baseUrl'), autoComplete: 'url',
              placeholder: 'https://dav.example.com/dav',
              onChange: event => controller.setDraft('baseUrl', event.target.value),
            })),
            h(Field, { label: t('collection') }, h(Input, {
              value: snapshot.drafts.collection, 'aria-label': t('collection'), autoComplete: 'off',
              placeholder: 'dsh备份',
              onChange: event => controller.setDraft('collection', event.target.value),
            }))),
          h('div', { className: 'dshsync-form-grid-3' },
            h(Field, { label: t('username') }, h(Input, {
              value: snapshot.drafts.username, 'aria-label': t('username'), autoComplete: 'username',
              onChange: event => controller.setDraft('username', event.target.value),
            })),
            h(Field, { label: t('password') }, h(Input, {
              value: snapshot.drafts.password, type: 'password', 'aria-label': t('password'), autoComplete: 'current-password',
              placeholder: webdav?.configured ? '••••••••' : '',
              onChange: event => controller.setDraft('password', event.target.value),
            })),
            h(Field, { label: t('vaultId') }, h(Input, {
              value: snapshot.drafts.vaultId, 'aria-label': t('vaultId'), placeholder: 'default',
              onChange: event => controller.setDraft('vaultId', event.target.value),
            }))),
          webdav?.configured === true && snapshot.drafts.password === '' ? h('p', { className: 'dshsync-hint' }, t('passwordSaved')) : null,
          h('p', { className: 'dshsync-hint' }, `${t('collectionHint')} ${t('vaultIdHint')}`),
          draftBackupUrl === null && savedUrl === null
            ? h('p', { className: 'dshsync-hint' }, t('namespaceHint'))
            : h('div', { className: 'dshsync-subpanel' },
              draftBackupUrl === null || draftBackupUrl === savedUrl ? null
                : h('p', { className: 'dshsync-hint dshsync-mono' }, `${t('collectionDestination')} · ${draftBackupUrl}`),
              savedUrl === null ? null : h('div', { className: 'dshsync-row-between' },
                h('p', { className: 'dshsync-hint dshsync-mono' }, `${t('namespace')} · ${savedUrl}`),
                h(Button, { size: 'sm', variant: 'outline', onClick: () => { void controller.copyNamespace() } }, t('copyNamespace'))),
              h('p', { className: 'dshsync-hint' }, t('namespaceHint'))),
          webdav?.configured ? h('p', { className: 'dshsync-hint' }, tr(t, 'passwordBound', { baseUrl: webdav.baseUrl, username: webdav.username })) : null,
          webdav?.allowInsecureHttp === true ? h('p', { className: 'dshsync-hint' }, t('endpointAllowed')) : null,
          showLanPanel
            ? h('div', { className: 'dshsync-subpanel' },
              h('h4', null, t('allowedPrivateEndpoints')),
              approvals.length === 0
                ? null
                : h('ul', { className: 'dshsync-list' },
                  ...approvals.map((approval, index) => h('li', { key: index, className: 'dshsync-list-item' },
                    h('div', { className: 'dshsync-item' },
                      h('span', { className: 'dshsync-mono' }, approval.endpoint),
                      h(Button, {
                        size: 'sm',
                        variant: 'outline',
                        disabled: !isOpaqueId(approval.id) || approval.active === true,
                        onClick: () => { void controller.removePlainHttpApproval(approval.id) },
                      }, t('removeEndpoint')))))),
              hasRedactedTypedRemoval
                ? h(Button, {
                  size: 'sm',
                  variant: 'outline',
                  onClick: () => { void controller.removePlainHttpEndpoint(draftPlain) },
                }, t('removeTypedEndpoint'))
                : null,
              needsPlainApproval
                ? h('div', { className: 'dshsync-row-between' },
                  h('p', { className: 'dshsync-hint' }, t('privateHttpHint')),
                  h(Button, { size: 'sm', variant: 'outline', onClick: () => { void controller.approvePlainHttpEndpoint() } }, t('allowPrivateEndpoint')))
                : null)
            : h('p', { className: 'dshsync-hint' }, t('privateHttpHint')),
          h('div', { className: 'dshsync-row-between' },
            h('div', { className: 'dshsync-row' },
              h(Button, { variant: 'primary', onClick: () => { void controller.connectAndProvision() } }, t('connectAndProvision')),
              h(Button, { variant: 'outline', onClick: () => { void controller.saveConnection() } }, t('saveConnection')),
              h(Button, { variant: 'outline', onClick: () => { void controller.provisionCollection() } }, t('provisionCollection'))),
            h(Button, { variant: 'ghost', onClick: () => { void controller.forgetConnection() } }, t('forgetConnection'))),
          h('div', { className: 'dshsync-subsection' },
            h('h4', null, t('connSubPassphrase')),
            h('p', { className: 'dshsync-hint' }, t('passphraseHint')),
            h('div', { className: 'dshsync-inline-form' },
              h(Field, { label: t('passphrase') }, h(Input, {
                value: snapshot.drafts.passphrase, type: 'password', 'aria-label': t('passphrase'), autoComplete: 'new-password',
                placeholder: passphrase?.configured ? '••••••••' : '',
                onChange: event => controller.setDraft('passphrase', event.target.value),
              })),
              h('div', { className: 'dshsync-inline-actions' },
                h(Button, { variant: 'primary', onClick: () => { void controller.savePassphrase() } }, t('savePassphrase')),
                h(Button, { variant: 'outline', onClick: () => { void controller.forgetPassphrase() } }, t('forgetPassphrase')))),
            passphrase?.configured === true && snapshot.drafts.passphrase === '' ? h('p', { className: 'dshsync-hint' }, t('passphraseSaved')) : null,
            webdav?.configured === true && !hasSyncCredentials(data) ? h('p', { className: 'dshsync-hint' }, t('connectionNextSteps')) : null,
            h('div', { className: 'dshsync-row' },
              h(Button, { variant: 'outline', disabled: !canConnect || snapshot.busy !== null, onClick: () => { void controller.connect() } }, t(connectionChanged ? 'reconnectSync' : 'connectSync'))),
            canConnect ? h('p', { className: 'dshsync-hint' }, t('connectSyncHint')) : null,
            h('p', { className: 'dshsync-hint' }, t('localNote'))))
      }

      function renderSync(snapshot, t, controller) {
        const data = snapshot.data
        if (data === null) return null
        const settings = data.settings
        const categoryKeys = { plugins: 'categoryPlugins', instructions: 'categoryInstructions', skills: 'categorySkills' }
        return h('section', { className: 'dshsync-section' },
          h('h3', null, t('syncHeading')),
          h('div', { className: 'dshsync-setting-row' },
            h('div', { className: 'dshsync-setting-text' },
              h('span', { className: 'dshsync-setting-title' }, t('mode')),
              h('p', { className: 'dshsync-hint' }, t('modeHint'))),
            h('div', { className: 'dshsync-setting-control' },
              h(SegmentedControl, {
                id: 'dshsync-mode', value: settings.mode, label: t('mode'),
                options: [{ value: 'follow-server', label: t('modeFollow') }, { value: 'bidirectional', label: t('modeTwoWay') }],
                onChange: value => { void controller.setMode(value) },
              }))),
          h('div', { className: 'dshsync-setting-row' },
            h('div', { className: 'dshsync-setting-text' },
              h('div', { className: 'dshsync-row' },
                h(Switch, { checked: settings.follow, label: t('follow'), onChange: value => { void controller.setFollow(value) } }),
                h('span', { className: 'dshsync-setting-title' }, t('follow'))),
              h('p', { className: 'dshsync-hint' }, t('intervalHint'))),
            h('div', { className: 'dshsync-setting-control' },
              h('span', { className: 'dshsync-hint' }, t('interval')),
              h(SegmentedControl, {
                id: 'dshsync-interval', value: String(settings.autoIntervalMinutes), label: t('interval'),
                options: INTERVALS.map(minutes => ({ value: String(minutes), label: minutes === 0 ? t('intervalOff') : `${minutes}m` })),
                onChange: value => { void controller.setInterval(Number(value)) },
              }))),
          h('div', { className: 'dshsync-subsection' },
            h('h4', null, t('categories')),
            h('div', { className: 'dshsync-toggle-group' },
              ...CATEGORIES.map(category => h('div', { className: 'dshsync-toggle-pill', key: category },
                h(Switch, { checked: settings.categories[category], label: t(categoryKeys[category]), onChange: value => { void controller.setCategory(category, value) } }),
                h('span', null, t(categoryKeys[category]))))),
            h('p', { className: 'dshsync-hint' }, t('categoriesHint'))),
          h('div', { className: 'dshsync-subsection' },
            h('h4', null, t('sourceRootsHeading')),
            h('p', { className: 'dshsync-hint' }, t('sourceRootsIntro')),
            settings.approvedSourceRoots !== undefined && settings.approvedSourceRoots.length > 0
              ? h('ul', { className: 'dshsync-list' }, ...settings.approvedSourceRoots.map(root => h('li', { key: root, className: 'dshsync-list-item' },
                h('div', { className: 'dshsync-item' },
                  h('span', { className: 'dshsync-mono' }, root),
                  h(Button, { size: 'sm', variant: 'ghost', onClick: () => { void controller.removeSourceRoot(root) } }, t('sourceRootsRemove'))))))
              : null,
            h('div', { className: 'dshsync-inline-form' },
              h(Field, { label: t('sourceRootsHeading'), hideLabel: true }, h(Input, {
                value: snapshot.drafts.sourceRoot,
                'aria-label': t('sourceRootsHeading'),
                placeholder: t('sourceRootPlaceholder'),
                onChange: event => controller.setDraft('sourceRoot', event.target.value),
              })),
              h('div', { className: 'dshsync-inline-actions' },
                h(Button, { variant: 'outline', onClick: () => { void controller.addSourceRoot() } }, t('sourceRootsAdd'))))),
          h('div', { className: 'dshsync-subsection' },
            h('h4', null, t('localOnlyHeading')),
            snapshot.preview?.localOnly !== undefined && snapshot.preview.localOnly.length > 0
              ? h('ul', { className: 'dshsync-list' }, ...snapshot.preview.localOnly.map(entry => h('li', { key: entry.key, className: 'dshsync-list-item' },
                h('div', { className: 'dshsync-item' },
                  h('span', null, `${entry.label ?? entry.key} — ${entry.reason ?? t('deviceLocal')}`),
                  (entry.action === 'resumeFollow' || entry.reason === 'local-override')
                    ? h(Button, { size: 'sm', variant: 'ghost', onClick: () => { void controller.resumeFollow(entry.key) } }, t('resumeFollow'))
                    : h(Tag, { tone: 'neutral' }, t('deviceLocal'))))))
              : h('p', { className: 'dshsync-hint' }, t('localNote'))))
      }

      function sideList(entries, label, t) {
        if (entries === undefined || entries.length === 0) return null
        return h('div', null,
          h('h4', null, label),
          h('ul', { className: 'dshsync-list' }, ...entries.map(entry => h('li', { key: entry.key, className: 'dshsync-mono' },
            `${entry.key} · ${entry.action}${entry.fingerprint !== undefined ? ` · ${entry.fingerprint}` : ''}`))))
      }

      function renderSummaryPills(summary, t) {
        if (summary === undefined || summary === null) return null
        const stats = []
        if (summary.total !== undefined) stats.push([t('summaryTotal'), summary.total])
        if (summary.pull !== undefined) stats.push([t('summaryPull'), summary.pull])
        if (summary.push !== undefined) stats.push([t('summaryPush'), summary.push])
        if (summary.conflicts !== undefined) stats.push([t('summaryConflicts'), summary.conflicts])
        if (summary.excluded !== undefined) stats.push([t('summaryExcluded'), summary.excluded])
        if (stats.length === 0) {
          return h('p', { className: 'dshsync-hint' }, `${t('summary')} ${JSON.stringify(summary)}`)
        }
        return h('div', { className: 'dshsync-stats-row' },
          ...stats.map(([label, value]) => h('span', { key: label, className: 'dshsync-stat-pill' },
            label, h('strong', null, String(value)))))
      }

      function renderPlanDetails(snapshot, t, plan, statusTone, statusLabel, itemList, conflictList) {
        const waiting = snapshot.preview?.firstSeed?.modeChangeRequired === true
          || snapshot.preview?.confirmation?.waitingForInitialSnapshot === true
        const excluded = plan.excluded !== undefined && plan.excluded.length > 0
          ? h('div', null,
            h('h4', null, t('excluded')),
            h('ul', { className: 'dshsync-list' }, ...plan.excluded.map(entry => h('li', { key: entry.key, className: 'dshsync-mono' }, `${entry.key} · ${entry.reason}`))))
          : null
        const digests = plan.digests !== undefined
          ? h('p', { className: 'dshsync-hint dshsync-mono' },
            `${t('digest')} base=${plan.digests.base ?? t('unknown')} · local=${plan.digests.local ?? t('unknown')} · remote=${plan.digests.remote ?? t('unknown')}`)
          : null
        const hasSides = (plan.sides?.local?.length ?? 0) > 0 || (plan.sides?.remote?.length ?? 0) > 0
        return h('div', { className: 'dshsync-subpanel' },
          h('div', { className: 'dshsync-row' },
            h(Tag, { tone: statusTone }, statusLabel),
            h(Tag, { tone: 'quiet' }, `${t('digest')} ${plan.revision ?? t('unknown')}`)),
          waiting ? h('div', { className: 'dshsync-alert', 'data-kind': 'warn' }, t('firstSeedModeRequired')) : null,
          (snapshot.preview?.guidance?.message !== undefined && !waiting)
            ? h('p', { className: 'dshsync-hint' }, snapshot.preview.guidance.message)
            : null,
          renderSummaryPills(plan.summary, t),
          conflictList,
          digests,
          hasSides
            ? h('div', { className: 'dshsync-subsection' },
              sideList(plan.sides?.local, t('sideLocal'), t),
              sideList(plan.sides?.remote, t('sideRemote'), t))
            : null,
          itemList,
          excluded)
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
        const conflictList = conflicts.length === 0 ? null : h('div', { className: 'dshsync-subsection' },
          h('h4', null, t('conflictsHeading')),
          h('ul', { className: 'dshsync-list' },
            ...conflicts.map((conflict) => {
              const labels = { local: t('conflictLocal'), remote: t('conflictRemote'), delete: t('conflictDelete') }
              return h('li', { key: conflict.key, className: 'dshsync-list-item' },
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
          h('div', { className: 'dshsync-section-head' },
            h('h3', null, t('previewHeading')),
            h(Button, {
              variant: 'primary',
              onClick: () => { void controller.run('preview', () => controller.preview({ silent: false })) },
            }, t('preview'))),
          h('p', { className: 'dshsync-hint' }, t('previewHint')),
          preview === null
            ? h('p', { className: 'dshsync-hint' }, t('previewEmpty'))
            : plan == null
              ? h('div', { className: 'dshsync-subpanel' },
                h('div', { className: 'dshsync-row' }, h(Tag, { tone: statusTone }, statusLabel)),
                preview.code !== undefined ? h('p', { className: 'dshsync-hint dshsync-mono' }, `${preview.operation ?? 'preview'} · ${preview.code}`) : null,
                preview.message !== undefined ? h('p', { className: 'dshsync-hint' }, preview.message) : null,
                preview.guidance?.message !== undefined ? h('p', { className: 'dshsync-hint' }, preview.guidance.message) : null)
              : renderPlanDetails(snapshot, t, plan, statusTone, statusLabel, itemList, conflictList))
      }

      function renderActions(snapshot, t, controller, firstImpactId) {
        const { data, preview } = snapshot
        const plan = preview?.plan
        const sync = data?.sync
        const writeUnsupported = (sync?.writeStrategy ?? data?.writeStrategy) === 'unsupported'
        const conflicts = plan?.conflicts ?? []
        const conflictsUnresolved = conflicts.some(conflict => snapshot.conflicts[conflict.key] === undefined)
        const mode = data?.settings?.mode
        const firstUse = firstUseOf(preview, mode)
        const progress = syncProgressOf(snapshot)
        const needsFirstUse = firstUse !== null || (plan == null ? progress?.phase === 'first-import' : plan.firstJoin === true && plan.status !== 'conflict')
        const hasServerSnapshot = plan?.digests?.remote != null || progress?.remoteRevision != null
        const applyLabel = firstUse === 'confirmFirstPull' ? 'firstAdoption'
          : firstUse === 'seed' ? 'seed'
            : !needsFirstUse ? 'apply' : hasServerSnapshot ? 'firstAdoption' : mode === 'bidirectional' ? 'seed' : null
        const transaction = data?.transaction ?? sync?.transaction
        const recoverAvailable = transaction?.state !== undefined && transaction.state !== 'confirmed'
        const needsRemoteWrite = applyLabel === 'seed' || (applyLabel === 'apply' && mode !== 'follow-server')
        const canConfirmFirstUse = firstUse !== null && isOpaqueId(preview?.observationId) && ['ready', 'noop'].includes(plan?.status)
        const canSyncNow = hasSyncCredentials(data) && data?.coordinator?.available === true
          && sync?.connectionChanged !== true && sync?.code !== 'connection-changed'
        const applyDisabled = (writeUnsupported && needsRemoteWrite) || recoverAvailable || snapshot.busy !== null || conflictsUnresolved
          || (needsFirstUse ? !canConfirmFirstUse : !canSyncNow)
        const undoRevision = undoRevisionOf(data)
        const restoreBinding = controller.bindingOf()
        const restoreAvailable = restoreBinding !== null && !needsFirstUse
        const restoreUndoAvailable = snapshot.data?.sync?.restoreAvailable === false
          ? false
          : typeof snapshot.data?.sync?.restoreRevision === 'string'
            || typeof snapshot.data?.lastRestore?.restoreRevision === 'string'
            || typeof snapshot.data?.lastRestore?.undoRevision === 'string'
        const invalid = snapshot.data?.sync?.remote?.invalid
        const repairPanel = invalid === null || typeof invalid !== 'object' || Array.isArray(invalid) ? null : h('div', { className: 'dshsync-confirm-box' },
          h('p', { className: 'dshsync-hint' }, t('repairHint')),
          h('div', { className: 'dshsync-row-between' },
            h('div', { className: 'dshsync-row' },
              h(Switch, { checked: snapshot.repairConfirmed, label: t('repairConfirm'), onChange: value => controller.setRepairConfirmed(value) }),
              h('span', null, t('repairConfirm'))),
            h(Button, { variant: 'outline', disabled: writeUnsupported || !snapshot.repairConfirmed, onClick: () => { void controller.repair() } }, t('repair'))))

        const unsupported = writeUnsupported
          ? h('div', { className: 'dshsync-alert', 'data-kind': 'error' }, h('span', null, `${t('writeStrategyUnsupported')} ${JSON.stringify(snapshot.data?.sync?.capabilities?.reasons ?? [])}`))
          : null
        return h('section', { className: 'dshsync-section' },
          h('div', { className: 'dshsync-section-head' },
            h('h3', null, t('actionsHeading')),
            h('div', { className: 'dshsync-row' },
              applyLabel === null ? null : h(Button, {
                variant: 'primary', disabled: Boolean(applyDisabled), 'aria-describedby': firstUse === null ? undefined : firstImpactId,
                onClick: () => { void controller.apply({ firstUse, consentKey: snapshot.consentKey, fresh: applyLabel === 'apply' && conflicts.length === 0 }) },
              }, t(applyLabel)),
              h(Button, { variant: 'outline', disabled: !(typeof undoRevision === 'string'), onClick: () => { void controller.undo() } }, t('undo')))),
          firstUse === 'confirmFirstPull'
            ? h('div', { id: firstImpactId, className: 'dshsync-confirm-box' },
              h('strong', null, tr(t, 'firstImportImpact', firstImportImpact(plan))),
              h('p', { className: 'dshsync-hint' }, t('firstPullConfirm')))
            : firstUse === 'seed'
              ? h('p', { id: firstImpactId, className: 'dshsync-hint' }, t('seedHint'))
              : needsFirstUse ? null : h('p', { className: 'dshsync-hint' }, t(conflictsUnresolved ? 'resolveConflictsHint' : 'applyHint')),
          unsupported,
          h('div', { className: 'dshsync-subsection' },
            h('h4', null, t('actionsRecoveryGroup')),
            h('div', { className: 'dshsync-row' },
              h(Button, { variant: 'outline', disabled: !restoreAvailable, onClick: () => { void controller.restore() } }, t('restore')),
              h(Button, { variant: 'outline', disabled: !restoreUndoAvailable, onClick: () => { void controller.restoreUndo() } }, t('restoreUndo')),
              h(Button, { variant: 'outline', disabled: !recoverAvailable, onClick: () => { void controller.recover() } }, t('recover'))),
            recoverAvailable ? h('p', { className: 'dshsync-hint' }, t('recoverHint')) : null),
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
        const statusTones = { ok: 'success', unclassified: 'warning', locked: 'danger', foreign: 'warning', corrupt: 'danger' }
        return h('section', { className: 'dshsync-section' },
          h('div', { className: 'dshsync-section-head' },
            h('h3', null, t('backupHeading')),
            h(Button, { variant: 'outline', disabled: backup.directoryConfigured !== true || backup.passphraseConfigured !== true, onClick: () => { void controller.backupNow() } }, t('backupNow'))),
          h('p', { className: 'dshsync-hint' }, t('backupIntro')),
          backup.error
            ? h('div', { className: 'dshsync-alert', 'data-kind': 'error' },
              h('strong', null, t('backupErrorTitle')),
              h('span', { className: 'dshsync-mono' }, `${backup.error.code ?? 'error'} · ${backup.error.message ?? ''}`))
            : null,
          h('div', { className: 'dshsync-setting-row' },
            h('div', { className: 'dshsync-setting-text' },
              h('span', { className: 'dshsync-setting-title' }, backup.directoryConfigured === true ? `${t('backupFolder')}: ${backup.directoryName ?? ''}` : t('backupNotConfigured'))),
            h('div', { className: 'dshsync-setting-control' },
              snapshot.backupPickerUnavailable ? null
                : h(Button, { variant: 'outline', onClick: () => { void controller.chooseBackupFolder() } }, t('backupChooseFolder')))),
          snapshot.backupPickerUnavailable
            ? h('div', { className: 'dshsync-inline-form' },
              h(Field, { label: t('backupDirectoryPath') }, h(Input, {
                value: snapshot.drafts.backupDirectory, 'aria-label': t('backupDirectoryPath'),
                placeholder: '/absolute/path/to/folder',
                onChange: event => controller.setDraft('backupDirectory', event.target.value),
              })),
              h('div', { className: 'dshsync-inline-actions' },
                h(Button, { variant: 'primary', onClick: () => { void controller.chooseBackupFolder() } }, t('backupSaveDirectory'))))
            : null,
          h('div', { className: 'dshsync-inline-form' },
            h(Field, { label: t('backupPassphrase') }, h(Input, {
              value: snapshot.drafts.backupPassphrase, type: 'password', 'aria-label': t('backupPassphrase'), autoComplete: 'new-password',
              placeholder: backup.passphraseConfigured === true ? '••••••••' : '',
              onChange: event => controller.setDraft('backupPassphrase', event.target.value),
            })),
            h('div', { className: 'dshsync-inline-actions' },
              h(Button, { variant: 'primary', onClick: () => { void controller.saveBackupPassphrase() } }, t('backupSavePassphrase')),
              h(Button, { variant: 'outline', onClick: () => { void controller.forgetBackupPassphrase() } }, t('backupForgetPassphrase')))),
          backup.passphraseConfigured === true && snapshot.drafts.backupPassphrase === '' ? h('p', { className: 'dshsync-hint' }, t('backupPassphraseSaved')) : null,
          h('div', { className: 'dshsync-setting-row' },
            h('span', { className: 'dshsync-setting-title' }, t('backupFrequency')),
            h(SegmentedControl, {
              id: 'dshsync-backup-frequency', value: settings.frequency ?? 'off', label: t('backupFrequency'),
              options: [{ value: 'off', label: t('intervalOff') }, { value: '1h', label: '1h' }, { value: '6h', label: '6h' }, { value: '1d', label: '1d' }, { value: '1w', label: '1w' }],
              onChange: value => { void controller.setBackupFrequency(value) },
            })),
          h('div', { className: 'dshsync-setting-row' },
            h('span', { className: 'dshsync-setting-title' }, t('backupRetain')),
            h(SegmentedControl, {
              id: 'dshsync-backup-retain', value: String(settings.retain ?? 7), label: t('backupRetain'),
              options: [3, 7, 14, 30].map(value => ({ value: String(value), label: String(value) })),
              onChange: value => { void controller.setBackupRetain(Number(value)) },
            })),
          backup.schedule?.verificationRequired === true
            ? h('div', { className: 'dshsync-alert', 'data-kind': 'warn' }, h('span', null, t('backupVerificationNeeded')))
            : backup.schedule?.nextDueAt !== undefined && backup.schedule?.nextDueAt !== null
              ? h('p', { className: 'dshsync-hint' }, tr(t, 'backupNextDue', { time: backup.schedule.nextDueAt }))
              : null,
          h('div', { className: 'dshsync-subsection' },
            h('h4', null, t('backupVersions')),
            snapshot.backupPickerUnavailable
              ? h(Field, { label: t('backupExportDirectoryPath') }, h(Input, {
                value: snapshot.drafts.backupExportDirectory, 'aria-label': t('backupExportDirectoryPath'),
                placeholder: '/absolute/path/to/folder',
                onChange: event => controller.setDraft('backupExportDirectory', event.target.value),
              }))
              : null,
            versions.length === 0
              ? (backup.error ? null : h('p', { className: 'dshsync-hint' }, t('backupEmpty')))
              : h('ul', { className: 'dshsync-list' }, ...versions.map(entry => h('li', { key: entry.id ?? 'unknown', className: 'dshsync-list-item' },
                h('div', { className: 'dshsync-item' },
                  h('span', { className: 'dshsync-mono' }, `${entry.createdAtIso ?? ''} · ${formatBytes(entry.sizeBytes ?? 0)}${entry.dshVersion ? ` · ${entry.dshVersion}` : ''}`),
                  h('div', { className: 'dshsync-row' },
                    h(Tag, { tone: statusTones[entry.status] ?? 'neutral' }, statusLabels[entry.status] ?? entry.status),
                    entry.status === 'unclassified'
                      ? h(Button, { size: 'sm', variant: 'outline', onClick: () => { void controller.verifyBackupVersion(entry.id) } }, t('backupVerify'))
                      : null,
                    h(Button, { size: 'sm', variant: 'outline', disabled: entry.status !== 'ok', onClick: () => { void controller.exportBackupVersion(entry.id) } }, t('backupExport'))))))),
            (backup.versionsTotal ?? versions.length) > versions.length
              ? h('div', { className: 'dshsync-row' },
                h(Button, { variant: 'outline', onClick: () => { void controller.loadOlderBackupVersions() } }, t('backupOlder')))
              : null))
      }

      function renderBackupImport(snapshot, t, controller) {
        const result = snapshot.backupPreview
        const preview = result?.preview
        const summary = result?.summary
        const confirmationTag = result?.ok === true ? result.confirmationTag : null
        const undoTag = snapshot.backupImportUndoTag
        const busy = snapshot.busy !== null
        return h('section', { className: 'dshsync-section' },
          h('h3', null, t('backupImportHeading')),
          h('p', { className: 'dshsync-hint' }, t('backupPreviewHint')),
          h('div', { className: 'dshsync-form-grid-2' },
            h(Field, { label: t('backupImportPath') }, h(Input, {
              value: snapshot.drafts.backupImportPath, 'aria-label': t('backupImportPath'),
              placeholder: '/absolute/path/to/file.seal',
              onChange: event => controller.setDraft('backupImportPath', event.target.value),
            })),
            h(Field, { label: t('backupImportPassphrase') }, h(Input, {
              value: snapshot.drafts.backupImportPassphrase, type: 'password', 'aria-label': t('backupImportPassphrase'), autoComplete: 'new-password',
              onChange: event => controller.setDraft('backupImportPassphrase', event.target.value),
            }))),
          h('div', { className: 'dshsync-row' },
            h(Button, { variant: 'outline', disabled: busy, onClick: () => { void controller.previewBackupImport() } }, t('backupPreview')),
            typeof undoTag === 'string' ? h(Button, { variant: 'outline', disabled: busy, onClick: () => { void controller.undoBackupImport(undoTag) } }, t('backupImportUndo')) : null),
          result?.status === 'blocked' || result?.ok === false
            ? h('div', { className: 'dshsync-alert', 'data-kind': 'error' },
              h('span', { className: 'dshsync-mono' }, [result.code, ...(result.issues ?? [])].filter(Boolean).join(' · ')))
            : null,
          preview == null ? null : h('div', { className: 'dshsync-subpanel' },
            h('p', { className: 'dshsync-hint' }, tr(t, 'backupPreviewDone', { items: preview.itemCount, files: preview.fileCount })),
            summary == null ? null : h('p', { className: 'dshsync-hint' }, tr(t, 'backupImportImpact', { ...summary, skipped: summary.skipped ?? 0 })),
            typeof confirmationTag === 'string' && confirmationTag !== ''
              ? h('div', { className: 'dshsync-row' }, h(Button, {
                variant: 'primary', disabled: busy, onClick: () => { void controller.applyBackupImport(confirmationTag) },
              }, t('backupImportApply')))
              : null))
      }

      function Page(props) {
        const t = props.t
        const controller = props.controller
        const snapshot = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot)
        const firstImpactId = React.useId()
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
          h('div', { className: 'dshsync-topbar' },
            h('div', { className: 'dshsync-topbar-title' },
              h('h2', { className: 'dshsync-sr-only' }, t('title')),
              h('p', { className: 'dshsync-hint' }, t('intro'))),
            snapshot.busy !== null
              ? h('div', { className: 'dshsync-topbar-actions' },
                h('span', { className: 'dshsync-busy-pill', role: 'status' },
                  StateDot ? h(StateDot, { tone: 'info' }) : null,
                  t('busy')))
              : null),
          renderNotice(snapshot, t),
          renderStatus(snapshot, t, controller),
          h('div', { className: 'dshsync-domain-head' },
            h('span', { className: 'dshsync-domain-head-title' }, t('domainSyncTitle')),
            h('p', { className: 'dshsync-domain-head-desc' }, t('domainSyncDesc'))),
          renderConnection(snapshot, t, controller),
          renderSync(snapshot, t, controller),
          renderPreview(snapshot, t, controller),
          renderActions(snapshot, t, controller, firstImpactId),
          h('div', { className: 'dshsync-domain-head' },
            h('span', { className: 'dshsync-domain-head-title' }, t('domainBackupTitle')),
            h('p', { className: 'dshsync-domain-head-desc' }, t('domainBackupDesc'))),
          renderBackup(snapshot, t, controller),
          renderBackupImport(snapshot, t, controller))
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
