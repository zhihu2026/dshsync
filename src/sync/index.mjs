import { randomUUID, createHash } from 'node:crypto';
import { createLegacyCleanupAdapter } from './legacy-cleanup.mjs';
import { SyncError, describeError } from './errors.mjs';
import { createSyncEngine } from './engine.mjs';
import { createSnapshotDocumentCodec } from './documents.mjs';
import { normalizeSettings, DEFAULT_SETTINGS } from './settings.mjs';
import { createFileStateStore, createInitialState, normalizeState, withStateExclusive } from './state.mjs';
import { loadDefaultPorts, migrationStore, publicationInspector, SYNC_BACKUP_PATH, SYNC_FORMAT_VERSION } from './defaults.mjs';
import { localReplicaState } from './replica-coordinator.mjs';
import { sha256Hex } from './observation.mjs';

const DEVICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/;

export const DTO_VERSION = 1;

export const CATEGORY_SETTING_KEYS = Object.freeze({
  plugins: 'plugin',
  instructions: 'instruction',
  skills: 'skill',
});

export function categoriesFromSettings(flags = {}) {
  const categories = [];
  for (const [setting, category] of Object.entries(CATEGORY_SETTING_KEYS)) {
    if (flags[setting] === true) categories.push(category);
  }
  return categories;
}

function stamp(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  return { ...value, schemaVersion: DTO_VERSION };
}

function requireSync(condition, message, code = 'invalid-config') {
  if (!condition) throw new SyncError(code, message);
}

function isValidDeviceId(value) {
  return typeof value === 'string' && DEVICE_ID_PATTERN.test(value);
}

function createUnavailableDesktop() {
  const fail = () => {
    throw new SyncError('desktop-unavailable', '本机 Desktop 事务端口尚未接入，无法读取或应用本机配置。');
  };
  return {
    capture: async () => fail(),
    apply: async () => fail(),
    readBlob: async () => fail(),
  };
}

function signatureOf(values) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

function pickPlan(ports) {
  const source = ports.plan ?? ports;
  return {
    plan: {
      buildPlan: source.buildPlan,
      stateDigest: source.stateDigest,
      createUndoRecord: source.createUndoRecord,
      undoPlan: source.undoPlan,
      versionIdentity: source.versionIdentity,
      compareDshVersions: source.compareDshVersions,
      sameItem: source.sameItem,
      itemCategory: source.itemCategory,
      digestOf: source.digestOf,
    },
  };
}

function pickDesktop(ports) {
  const desktop = ports.desktop;
  if (!desktop) return createUnavailableDesktop();
  for (const method of ['capture', 'apply', 'readBlob']) {
    if (typeof desktop[method] !== 'function') {
      throw new SyncError('invalid-config', `desktop.${method} must be a function`);
    }
  }
  return desktop;
}

function pickDocuments(ports, snapshotModule) {
  if (ports.documents) return ports.documents;
  if (snapshotModule?.snapshotEntries && snapshotModule?.snapshotFromEntries) {
    return createSnapshotDocumentCodec({
      snapshotEntries: snapshotModule.snapshotEntries,
      snapshotFromEntries: snapshotModule.snapshotFromEntries,
      schema: snapshotModule.SNAPSHOT_SCHEMA,
    });
  }
  throw new SyncError('invalid-config', 'documents port is required');
}

export function deriveVaultId({ baseUrl, username } = {}) {
  let url;
  try { url = new URL(baseUrl); } catch { throw new SyncError('not-configured', 'WebDAV 地址无效。'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new SyncError('not-configured', 'WebDAV 地址必须使用 http(s)。');
  const path = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
  const account = typeof username === 'string' ? username : '';
  return `vault-${sha256Hex(`${url.origin}${path}\u0000${account}`).slice(0, 40)}`;
}

function canonicalEndpoint(baseUrl) {
  try {
    const url = new URL(baseUrl);
    const path = url.pathname.replace(/\/+$/, '');
    return `${url.origin}${path}`;
  } catch {
    return baseUrl;
  }
}

function validateWebdav(webdav) {
  if (webdav === null || typeof webdav !== 'object' || Array.isArray(webdav)) {
    throw new SyncError('not-configured', '尚未配置 WebDAV 同步连接。');
  }
  const baseUrl = webdav.baseUrl ?? webdav.url;
  if (typeof baseUrl !== 'string' || baseUrl.length === 0) {
    throw new SyncError('not-configured', '尚未配置 WebDAV 地址。');
  }
  if (webdav.vaultId !== undefined && webdav.vaultId !== null
    && (typeof webdav.vaultId !== 'string' || !DEVICE_ID_PATTERN.test(webdav.vaultId))) {
    throw new SyncError('not-configured', '同步目录标识无效。');
  }
  if (webdav.username !== undefined && typeof webdav.username !== 'string') {
    throw new SyncError('invalid-config', 'WebDAV 用户名无效。');
  }
  if (webdav.password !== undefined && typeof webdav.password !== 'string') {
    throw new SyncError('invalid-config', 'WebDAV 密码无效。');
  }
  return {
    baseUrl,
    vaultId: webdav.vaultId ?? null,
    username: webdav.username,
    password: webdav.password,
    allowInsecureHttp: webdav.allowInsecureHttp === true,
  };
}

function activeOperationState(state) {
  return state.operation && state.operation.phase !== 'completed' ? state.operation : null;
}

function statusFromState(state, identity) {
  const settings = normalizeSettings(state.settings);
  const pending = activeOperationState(state) ?? state.pending;
  const transaction = state.localTransaction ?? pending?.transaction
    ?? (pending
      ? {
        state: ['remote-pending', 'remote-unknown', 'local-unknown'].includes(pending.phase ?? pending.kind) ? 'unknown' : 'pending',
        reason: pending.reason ?? pending.phase ?? pending.kind,
        restartRequired: false,
      }
      : { state: 'confirmed', reason: null, restartRequired: false });
  return {
    vaultId: state.vaultId ?? identity.vaultId ?? null,
    deviceId: state.deviceId ?? identity.deviceId ?? null,
    connected: false,
    paired: false,
    mode: settings.mode,
    follow: { enabled: settings.follow, intervalMinutes: settings.intervalMinutes },
    devices: [],
    upgradeFirst: false,
    version: { local: identity.dshVersion, remote: null, comparison: null, equal: false, lowerDevice: null },
    remote: { valid: true, headGeneration: null, invalid: null },
    transaction,
    lastResult: state.lastResult,
    undoAvailable: state.undo !== null,
    undoRevision: state.undo?.revision ?? null,
    restoreAvailable: state.restoreUndo !== null,
    restoreRevision: state.restoreUndo?.revision ?? null,
    baseRevisionId: state.baseRevisionId ?? null,
    code: null,
  };
}

export async function createSyncCoordinator(input = {}) {
  requireSync(input !== null && typeof input === 'object', 'createSyncCoordinator expects an object');
  const stateDir = input.stateDir;
  requireSync(typeof stateDir === 'string' && stateDir.length > 0, 'stateDir is required');
  const profileDir = input.profileDir;
  requireSync(typeof profileDir === 'string' && profileDir.length > 0, 'profileDir is required');
  requireSync(input.desktop !== null && typeof input.desktop === 'object', 'desktop identity is required');
  const desktopVersion = input.desktop.version;
  requireSync(typeof desktopVersion === 'string' && desktopVersion.length > 0, 'desktop.version is required');

  const secrets = input.secrets;
  requireSync(secrets !== null && typeof secrets === 'object', 'secrets port is required');
  requireSync(typeof secrets.passphrase === 'function', 'secrets.passphrase() is required');
  requireSync(typeof secrets.webdav === 'function', 'secrets.webdav() is required');

  const providedPorts = input.ports && typeof input.ports === 'object' ? input.ports : null;
  const injectedStore = providedPorts?.store;
  const formatVersion = input.formatVersion ?? providedPorts?.formatVersion
    ?? (injectedStore ? injectedStore.formatVersion ?? 1 : SYNC_FORMAT_VERSION);
  requireSync(formatVersion === SYNC_FORMAT_VERSION || (injectedStore && formatVersion === 1), '无效的同步协议版本。');
  requireSync(injectedStore?.formatVersion === undefined || injectedStore.formatVersion === formatVersion,
    '同步协议与 WebDAV 存储版本不一致。');
  const v2 = formatVersion === SYNC_FORMAT_VERSION;
  const stateStore = providedPorts?.state ?? await createFileStateStore({ directory: stateDir });
  await withStateExclusive(stateStore, async () => {
    const state = normalizeState(await stateStore.read());
    let changed = false;
    if (!state.deviceId) {
      state.deviceId = `dev-${randomUUID()}`;
      changed = true;
    }
    if (!v2 && state.pairedDeviceIds.length === 0) {
      state.pairedDeviceIds = [state.deviceId];
      changed = true;
    }
    const hasBinding = state.connectionId || state.vaultId || activeOperationState(state);
    if ((!v2 || !hasBinding) && JSON.stringify(state.settings) === JSON.stringify(normalizeSettings(DEFAULT_SETTINGS))) {
      const settings = normalizeSettings({
        ...(input.mode === undefined ? {} : { mode: input.mode }),
        ...(typeof input.settings?.get === 'function' ? (await input.settings.get()) ?? {} : {}),
      });
      if (JSON.stringify(state.settings) !== JSON.stringify(settings)) {
        state.settings = settings;
        changed = true;
      }
    }
    if (changed) await stateStore.write(state);
  });

  let engine = null;
  let engineSignature = null;
  let cachedPorts = null;
  let disposed = false;
  let facadeTail = Promise.resolve();

  function connectionChange(current, ports) {
    const pending = activeOperationState(current);
    const sameVault = !current.vaultId || current.vaultId === ports.vaultId;
    if (ports.formatVersion === SYNC_FORMAT_VERSION && sameVault && current.protocol !== SYNC_FORMAT_VERSION) {
      if (current.connectionId && current.connectionId === ports.legacyConnectionId) {
        return pending ? 'legacy-pending' : 'upgrade';
      }
      if (!current.connectionId && !pending && (current.baseRevisionId || current.categoryBases)) return 'legacy-unbound';
    }
    if (sameVault && !current.connectionId) return pending ? 'unbound-pending' : 'unbound';
    if (sameVault && current.connectionId === ports.connectionId) return 'same';
    return pending ? 'pending' : 'changed';
  }

  function resetForConnection(current, ports, upgrading = false) {
    const next = normalizeState({
      ...createInitialState({ deviceId: current.deviceId }),
      vaultId: ports.vaultId,
      connectionId: ports.connectionId,
      protocol: ports.formatVersion,
      pairedDeviceIds: ports.formatVersion === 1 ? current.pairedDeviceIds : [],
      settings: current.settings,
      desktopAttemptRelease: current.desktopAttemptRelease,
      ...(upgrading ? { undo: current.undo, restoreUndo: current.restoreUndo } : {}),
    });
    if (upgrading) {
      const legacyRevision = [current.baseRevisionId, ...Object.values(current.categoryBases ?? {})]
        .find((revision) => typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision));
      if (legacyRevision) {
        const identity = { connectionId: next.connectionId, deviceId: next.deviceId, vaultId: next.vaultId };
        next.replicaSync = { ...localReplicaState(next, identity), legacyRevision };
      }
    }
    return next;
  }

  function connectionError(change) {
    if (change === 'legacy-pending') {
      return new SyncError('legacy-recovery-required', '旧同步空间有未完成的事务，请先恢复。');
    }
    return new SyncError('connection-changed', '同步连接已改变，请使用原连接恢复未完成的事务，或重新连接后继续。');
  }

  function bindState(current, ports) {
    return { ...current, vaultId: ports.vaultId, connectionId: ports.connectionId, protocol: ports.formatVersion };
  }

  /**
   * Verifies the passphrase against the revisions this device already trusts.
   * Only a wrong passphrase is reported as such; an unreadable revision is a
   * hard stop so a broken record is never treated as verified.
   */
  async function verifyBoundPassphrase(current, ports) {
    const revisions = [];
    if (typeof current.baseRevisionId === 'string' && current.baseRevisionId.length > 0) revisions.push(current.baseRevisionId);
    const bases = current.categoryBases && typeof current.categoryBases === 'object' ? current.categoryBases : null;
    if (bases) {
      for (const value of Object.values(bases)) {
        if (typeof value === 'string' && value.length > 0 && !revisions.includes(value)) revisions.push(value);
      }
    }
    if (revisions.length === 0) return;
    if (typeof ports.store?.readRevision !== 'function' || typeof ports.snapshots?.unpack !== 'function') return;
    const passphrase = await ports.passphraseProvider();
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
      throw new SyncError('passphrase', '口令缺失。');
    }
    for (const revisionId of revisions) {
      let revision;
      try {
        revision = await ports.store.readRevision(revisionId);
      } catch (error) {
        const code = error?.code;
        if (code === 'AUTH_FAILED' || code === 'BAD_PASSPHRASE') {
          throw new SyncError('passphrase', '口令不正确，无法读取上次同步快照；本机未做任何修改。', { source: code });
        }
        throw new SyncError('base-revision-missing', '上次同步的服务器修订无法读取，已暂停以避免误删。', { source: code ?? null });
      }
      try {
        await ports.snapshots.unpack(revision.bytes, passphrase);
      } catch (error) {
        const code = error?.code;
        if (code === 'AUTH_FAILED' || code === 'BAD_PASSPHRASE') {
          throw new SyncError('passphrase', '口令不正确，无法读取上次同步快照；本机未做任何修改。', { source: code });
        }
        throw new SyncError('base-revision-unreadable', '上次同步的服务器修订无法解密，已暂停。', { source: code ?? null });
      }
    }
  }

  function facadeExclusive(work) {
    const run = facadeTail.then(work, work);
    facadeTail = run.then(() => undefined, () => undefined);
    return run;
  }

  async function currentState() {
    return normalizeState(await stateStore.read());
  }

  async function resolvePorts(current, requestedWebdav = null) {
    const passphrase = await secrets.passphrase();
    requireSync(typeof passphrase === 'string' && passphrase.length > 0, '口令缺失。请在设备本机设置同步口令。', 'passphrase');
    const deviceId = current.deviceId;
    requireSync(isValidDeviceId(deviceId), '本机设备标识无效。');
    const webdav = requestedWebdav ?? (injectedStore ? null : validateWebdav(await secrets.webdav()));
    const vaultId = webdav?.vaultId ?? injectedStore?.vaultId ?? current.vaultId ?? deriveVaultId(webdav);
    requireSync(DEVICE_ID_PATTERN.test(vaultId), '同步目录标识无效。', 'not-configured');
    if (v2 && injectedStore?.vaultId) {
      requireSync(injectedStore.vaultId === vaultId, '注入的 WebDAV 存储与连接的同步空间不一致。');
    }
    const endpoint = webdav ? canonicalEndpoint(webdav.baseUrl) : null;
    const legacyConnectionId = injectedStore
      ? providedPorts.legacyConnectionId ?? providedPorts.connectionId ?? sha256Hex(`${injectedStore.vaultId ?? vaultId}\u0000${providedPorts.deviceId ?? deviceId}`)
      : sha256Hex(`${endpoint}\u0000${webdav.username ?? ''}\u0000${vaultId}`);
    const connectionId = v2 ? sha256Hex(`${legacyConnectionId}\u0000${formatVersion}`) : legacyConnectionId;
    const signature = signatureOf({
      connectionId, vaultId, deviceId,
      passwordDigest: sha256Hex(webdav?.password ?? ''),
      passphraseDigest: sha256Hex(passphrase),
      allowInsecureHttp: webdav?.allowInsecureHttp ?? false,
      ...(!v2 ? { paired: current.pairedDeviceIds } : {}),
    });
    if (cachedPorts?.signature === signature) return cachedPorts;

    const defaults = await loadDefaultPorts();
    const snapshots = providedPorts?.snapshots ?? { pack: defaults.packSnapshot, unpack: defaults.unpackSnapshot };
    const documents = pickDocuments(providedPorts ?? {}, providedPorts?.snapshotModule ?? defaults.snapshotModule);
    const passphraseProvider = providedPorts?.passphrase ?? (async () => passphrase);
    let store = injectedStore;
    let inspectPublication;
    let recoveryStore = providedPorts?.legacyStore ?? injectedStore?.legacyStore ?? null;
    let cleanupLegacy;
    if (!store) {
      const transport = (providedPorts?.transportFactory ?? defaults.createWebDavTransport)({
        ...(providedPorts?.transportOptions ?? {}),
        baseUrl: webdav.baseUrl,
        ...(webdav.username === undefined ? {} : { username: webdav.username, password: webdav.password }),
        allowInsecureHttp: webdav.allowInsecureHttp,
      });
      const storeOptions = { ...providedPorts?.storeOptions, transport, vaultId, deviceId };
      inspectPublication = publicationInspector({ snapshots, documents, passphraseProvider });
      store = defaults.createVaultStore({
        ...storeOptions, formatVersion,
        probeStateDir: stateDir,
        inspectPublication,
      });
      recoveryStore = defaults.createVaultStore({ ...storeOptions, formatVersion: 1 });
      if (v2 && store.singleFile) {
        cleanupLegacy = createLegacyCleanupAdapter({ ...storeOptions, store, recoveryStore, stateDir, snapshots, documents, passphraseProvider });
      }
    }
    requireSync(recoveryStore?.formatVersion === undefined || recoveryStore.formatVersion === 1, '旧同步空间必须使用 v1 存储。');
    const legacyStore = v2 ? migrationStore(recoveryStore) : null;
    const engineStore = v2 ? new Proxy({ formatVersion, legacyStore }, {
      get(overlay, property) {
        if (Object.hasOwn(overlay, property)) return overlay[property];
        const value = store[property];
        return typeof value === 'function' ? value.bind(store) : value;
      },
    }) : store;
    const ports = {
      plan: pickPlan(providedPorts?.plan ? { plan: providedPorts.plan } : defaults).plan,
      store: engineStore,
      peers: providedPorts?.peers,
      legacyStore,
      recoveryStore,
      cleanupLegacy,
      createPeerRegistry: defaults.createPeerRegistry,
      snapshots,
      documents,
      desktop: pickDesktop(providedPorts ?? {}),
      deviceId,
      vaultId,
      connectionId,
      legacyConnectionId,
      formatVersion,
      dshVersion: desktopVersion,
      passphraseProvider,
      takePublicationDocument: inspectPublication?.takeDocument,
      peerRecordVersion: providedPorts?.peerRecordVersion ?? 1,
      signature,
    };
    cachedPorts = ports;
    return ports;
  }

  function scopedStateStore(ports) {
    async function read() {
      const current = await currentState();
      const change = connectionChange(current, ports);
      if (change === 'upgrade' || change === 'legacy-unbound') return resetForConnection(current, ports, true);
      if (change === 'same' || change === 'unbound') return current;
      throw connectionError(change);
    }
    return {
      read,
      async write(next) {
        await read();
        return stateStore.write(bindState(next, ports));
      },
      withExclusive: (work) => withStateExclusive(stateStore, work),
    };
  }

  function makeEngine(ports) {
    return createSyncEngine({
      plan: ports.plan,
      store: ports.store,
      peers: ports.peers,
      legacyStore: ports.legacyStore,
      formatVersion: ports.formatVersion,
      snapshots: ports.snapshots,
      documents: ports.documents,
      desktop: ports.desktop,
      stateStore: scopedStateStore(ports),
      deviceId: ports.deviceId,
      vaultId: ports.vaultId,
      dshVersion: ports.dshVersion,
      passphraseProvider: ports.passphraseProvider,
      takePublicationDocument: ports.takePublicationDocument,
      peerRecordVersion: ports.peerRecordVersion,
      connectionId: ports.connectionId,
      firstJoinAuthority: ports.formatVersion === SYNC_FORMAT_VERSION ? 'server' : input.firstJoinAuthority ?? 'server',
    });
  }

  async function getEngine(options = {}) {
    requireSync(!disposed, '同步协调器已关闭。', 'disposed');
    const current = await currentState();
    const ports = await resolvePorts(current);
    const change = connectionChange(current, ports);
    if (change === 'legacy-pending' && options.recover === true) {
      requireSync(ports.recoveryStore, '缺少原连接的 v1 恢复端口。', 'legacy-recovery-required');
      const peers = providedPorts?.legacyPeers ?? ports.createPeerRegistry({
        store: ports.recoveryStore,
        passphrase: await ports.passphraseProvider(),
        pairedDeviceIds: current.pairedDeviceIds,
      });
      return makeEngine({
        ...ports, peers, store: ports.recoveryStore, legacyStore: null,
        formatVersion: 1, connectionId: ports.legacyConnectionId,
      });
    }
    if (change === 'legacy-unbound') {
      requireSync(ports.legacyStore, '缺少用于验证上次同步的 v1 存储。');
      await verifyBoundPassphrase(current, { ...ports, store: ports.legacyStore });
    } else if (change === 'unbound' && options.readOnly !== true) {
      await verifyBoundPassphrase(current, ports);
    } else if (change !== 'same' && change !== 'upgrade' && change !== 'unbound') {
      throw connectionError(change);
    }
    if (engine === null || engineSignature !== ports.signature) {
      engine = makeEngine(ports);
      engineSignature = ports.signature;
    }
    return engine;
  }

  async function updateSettingsMirror(patch) {
    if (input.settings && typeof input.settings.update === 'function') {
      await input.settings.update(patch);
    }
  }

  async function status() {
    const current = await currentState();
    try {
      const active = await getEngine({ readOnly: true });
      const result = await active.status();
      if (result.code == null && current.protocol === SYNC_FORMAT_VERSION) {
        if (current.legacyCleanup?.status === 'pending') result.code = 'legacy-cleanup-pending';
        if (current.legacyCleanup?.status === 'retained') {
          const reason = current.legacyCleanup.code;
          result.code = typeof reason === 'string' && /^[a-z-]{1,40}$/.test(reason) ? `legacy-cleanup-${reason}` : 'legacy-cleanup-retained';
        }
      }
      return stamp(result);
    } catch (error) {
      const code = describeError(error).code;
      const degraded = statusFromState(current, { dshVersion: desktopVersion, deviceId: current.deviceId, vaultId: current.vaultId });
      degraded.code = code;
      if (code === 'connection-changed') degraded.connectionChanged = true;
      return stamp(degraded);
    }
  }

  async function connect() {
    try {
      return await withStateExclusive(stateStore, connectWithState);
    } catch (error) {
      if (error?.code === 'STATE_BUSY') {
        return stamp({ status: 'blocked', operation: 'connect', code: 'coordinator-busy', message: '另一个同步操作正在使用本机状态，请稍后重试。' });
      }
      throw error;
    }
  }

  async function checkNamespace(store, create) {
    if (create) {
      try {
        await store.ensureNamespace();
      } catch (error) {
        throw new SyncError('connection', '无法初始化 WebDAV 同步目录，请检查地址、账号与写入权限。', {
          reason: describeError(error).code,
        });
      }
    }
    const connection = await store.verifyConnection();
    if (!connection.ok || connection.namespaceReady !== true) {
      throw new SyncError('connection', '无法连接 WebDAV 同步目录，请检查地址与账号。', {
        reason: connection.error?.code ?? (connection.namespaceReady === false ? 'namespace-not-ready' : null),
      });
    }
  }

  async function checkReplicaConnection(current, ports, change) {
    async function readHead(store) {
      let observed;
      try {
        observed = await store.readHead({
          allowMissingEtag: true,
          ...(ports.takePublicationDocument && store === ports.store ? { retainDocument: true } : {}),
        });
      } catch (error) {
        if (error?.code === 'VAULT_MISMATCH') throw new SyncError('snapshot-vault-mismatch', '所选文件夹已有其他同步空间的备份。');
        if (error?.code === 'INVALID_PUBLICATION') throw new SyncError('snapshot-format-unsupported', '服务器备份缺少有效的发布记录。');
        const mapped = describeError(error);
        if (mapped.code !== 'unexpected') throw new SyncError(mapped.code, mapped.message, mapped.details);
        throw error;
      }
      if (observed.invalid) throw new SyncError('head-invalid', '服务器备份无效。', { reason: observed.invalid.reason });
      if (observed.spaceState === 'initializing') throw new SyncError('initialization-incomplete', '服务器初始备份尚未完成。');
      if (observed.spaceState === 'missing-head') throw new SyncError('remote-snapshot-missing', '服务器同步空间缺少当前指针。');
      return observed.head;
    }

    let source = ports.store;
    let head = await readHead(source);
    if (!head && change === 'same' && current.replicaSync?.remoteRevision) {
      throw new SyncError('remote-snapshot-missing', '服务器同步空间缺少当前备份文件。');
    }
    if (!head && ports.legacyStore) {
      source = ports.legacyStore;
      head = await readHead(source);
    }
    if (!head) {
      const usedLegacy = ['upgrade', 'legacy-unbound'].includes(change) && (current.baseRevisionId || current.categoryBases);
      if (usedLegacy || (change === 'same' && current.replicaSync?.legacyRevision)) {
        throw new SyncError('remote-snapshot-missing', '旧同步空间缺少当前指针。');
      }
      await checkNamespace(ports.store, !ports.store.singleFile);
      return;
    }

    const revision = await source.readRevision(head.revision);
    let document;
    try {
      const passphrase = await ports.passphraseProvider();
      const inspected = source === ports.store ? ports.takePublicationDocument?.(revision.documentRead, passphrase) : null;
      document = inspected && inspected.digest === head.revision && inspected.digest === sha256Hex(revision.bytes)
        ? inspected.decoded
        : await ports.documents.decode(await ports.snapshots.unpack(revision.bytes, passphrase));
    } catch (error) {
      const mapped = describeError(error);
      throw new SyncError(mapped.code, mapped.message, mapped.details);
    }
    const replica = document.snapshot?.replica;
    if (source === ports.store ? !replica || !Array.isArray(document.snapshot.categories) : replica != null) {
      throw new SyncError('snapshot-format-unsupported', '服务器快照格式与同步空间不一致。');
    }
    let matchesVersion = false;
    try {
      matchesVersion = ports.plan.versionIdentity(ports.dshVersion) === ports.plan.versionIdentity(document.snapshot?.source?.dshVersion);
    } catch { /* A snapshot without a valid source version cannot be adopted. */ }
    if (!matchesVersion) throw new SyncError('snapshot-version-mismatch', '服务器快照与本机的 DSH 版本不一致。');
  }

  async function connectWithState() {
    requireSync(!disposed, '同步协调器已关闭。', 'disposed');
    const current = await currentState();
    const ports = await resolvePorts(current, validateWebdav(await secrets.webdav()));
    const change = connectionChange(current, ports);
    if (['pending', 'unbound-pending', 'legacy-pending'].includes(change)) throw connectionError(change);
    if (change === 'legacy-unbound') {
      requireSync(ports.legacyStore, '缺少用于验证上次同步的 v1 存储。');
      await verifyBoundPassphrase(current, { ...ports, store: ports.legacyStore });
    }
    if (v2) await checkReplicaConnection(current, ports, change);
    else await checkNamespace(ports.store, true);

    let next = bindState(current, ports);
    if (change === 'changed') next = resetForConnection(current, ports);
    if (change === 'upgrade' || change === 'legacy-unbound') next = resetForConnection(current, ports, true);
    if (v2 && !activeOperationState(current) && typeof input.settings?.get === 'function') {
      const savedSettings = await input.settings.get();
      next.settings = normalizeSettings({ ...next.settings, ...savedSettings });
    }
    await stateStore.write(next);
    engine = null;
    engineSignature = null;
    return stamp({
      connected: true,
      vaultId: ports.vaultId,
      namespace: v2 ? ports.store.backupPath ?? SYNC_BACKUP_PATH : `${ports.store.namespace}/`,
      deviceId: current.deviceId,
      formatVersion,
      writeStrategy: ports.store.writeStrategy ?? null,
    });
  }

  async function preview(options = {}) {
    if (Object.hasOwn(options, 'expectedHeadGeneration') && options.expectedHeadGeneration !== undefined
      && typeof options.expectedHeadGeneration !== 'string') {
      return stamp({
        status: 'blocked',
        operation: 'preview',
        code: 'invalid-request',
        message: 'expectedHeadGeneration 若提供必须是非空字符串；普通预览请省略该字段，不能用 null。',
      });
    }
    let active;
    try {
      active = await getEngine({ readOnly: true });
    } catch (error) {
      const blocked = blockedResult('preview', error);
      if (blocked) return blocked;
      throw error;
    }
    const result = await active.preview(options);
    if (options.expectedHeadGeneration !== undefined
      && result.observation
      && result.observation.headGeneration !== options.expectedHeadGeneration) {
      if (typeof active.invalidatePreview === 'function') await active.invalidatePreview();
      return stamp({ status: 'stale-preview', operation: 'preview', code: 'head-generation-mismatch' });
    }
    return stamp(result);
  }

  function blockedResult(operation, error) {
    const { code, message } = describeError(error);
    if (code === 'connection-changed') return stamp({ status: 'blocked', operation, code, message, connectionChanged: true });
    if (['legacy-recovery-required', 'passphrase', 'base-revision-missing', 'base-revision-unreadable'].includes(code)) {
      return stamp({ status: 'blocked', operation, code, message });
    }
    return null;
  }

  async function guardMutation(operation, work) {
    try {
      return await work();
    } catch (error) {
      const blocked = blockedResult(operation, error);
      if (blocked) return blocked;
      throw error;
    }
  }

  async function finishLegacyCleanup(result) {
    if (!v2 || !['applied', 'noop'].includes(result.status) || result.syncProgress?.phase === 'first-import'
      || result.transaction?.restartRequired === true || ['pending', 'unknown'].includes(result.transaction?.state)) return stamp(result);
    try {
      await withStateExclusive(stateStore, async () => {
        const state = await currentState();
        const proof = state.legacyCleanup;
        if (proof?.status !== 'pending' || state.protocol !== SYNC_FORMAT_VERSION || state.settings.mode !== 'bidirectional'
          || activeOperationState(state) || state.pending || (state.localTransaction && state.localTransaction.state !== 'confirmed')) return;
        const sync = state.replicaSync;
        if (sync?.connectionId !== state.connectionId || sync?.vaultId !== state.vaultId || sync?.deviceId !== state.deviceId
          || ![proof.legacyRevision, proof.legacyHeadDigest, proof.publishedDigest].every((digest) => typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest))
          || typeof proof.probeId !== 'string' || !/^[a-f0-9-]{36}$/.test(proof.probeId)
          || proof.adoptedRevision !== proof.publishedDigest || sync.appliedRevision !== proof.adoptedRevision
          || sync.lastVerifiedSeal?.revision !== proof.publishedDigest || !Array.isArray(proof.adoptedCategories)
          || proof.adoptedCategories.length === 0 || !proof.adoptedCategories.every((category) => sync.adopted[category] === proof.adoptedRevision)) return;
        const ports = await resolvePorts(state);
        if (connectionChange(state, ports) !== 'same' || !ports.cleanupLegacy) return;
        const checkpoint = async (journal) => {
          state.legacyCleanup = { ...proof, journal };
          await stateStore.write(state);
        };
        const cleanup = await ports.cleanupLegacy(proof, checkpoint);
        if (cleanup.status === 'completed' || cleanup.status === 'retained') {
          const { journal, ...settled } = state.legacyCleanup;
          await stateStore.write({ ...state, legacyCleanup: { ...settled, ...cleanup } });
        }
      });
    } catch { /* Leave cleanup pending without changing the settled sync result. */ }
    return stamp(result);
  }

  async function apply(options = {}) {
    return guardMutation('apply', async () => {
      const result = await (await getEngine()).apply(options);
      if (options.confirmFirstPull === true || options.seed === true || result.plan?.firstJoin === true
        || result.plan?.mode !== 'bidirectional') return stamp(result);
      return finishLegacyCleanup(result);
    });
  }

  async function follow(options = {}) {
    return guardMutation('follow', async () => {
      const active = await getEngine();
      const result = await active.follow(options);
      const patch = {};
      if (options.enabled !== undefined) patch.follow = Boolean(options.enabled);
      if (options.intervalMinutes !== undefined) patch.intervalMinutes = options.intervalMinutes;
      if (Object.keys(patch).length > 0) await updateSettingsMirror(patch);
      return stamp(result);
    });
  }

  async function followOnce(options = {}) {
    return guardMutation('followOnce', () => getEngine().then((active) => active.followOnce(options)).then(stamp));
  }

  async function resumeFollow(options = {}) {
    return guardMutation('resumeFollow', () => getEngine().then((active) => active.resumeFollow(options)).then(stamp));
  }

  async function automaticTick(options = {}) {
    return guardMutation('auto', async () => {
      const result = await (await getEngine()).automaticTick(options);
      if (options.mode === 'follow-server' || result.code != null) return stamp(result);
      return finishLegacyCleanup(result);
    });
  }

  async function observeLocal(options = {}) {
    return guardMutation('observeLocal', () => getEngine().then((active) => active.observeLocal(options)).then(stamp));
  }

  async function undo(options = {}) {
    return guardMutation('undo', () => getEngine().then((active) => active.undo(options)).then(stamp));
  }

  async function restore(options = {}) {
    return guardMutation('restore', () => getEngine().then((active) => active.restore(options)).then(stamp));
  }

  async function restoreUndo(options = {}) {
    return guardMutation('restoreUndo', () => getEngine().then((active) => active.restoreUndo(options)).then(stamp));
  }

  async function repairRemote(options = {}) {
    return guardMutation('repairRemote', () => getEngine().then((active) => active.repairRemote(options)).then(stamp));
  }

  async function devices() {
    return getEngine().then((active) => active.devices()).then(stamp);
  }

  async function syncNow(options = {}) {
    return guardMutation('sync', () => getEngine().then((active) => active.syncNow(options)).then(stamp));
  }

  async function recover(options = {}) {
    return guardMutation('recover', async () => finishLegacyCleanup(await (await getEngine({ recover: true })).recover(options)));
  }

  async function clearLastResult() {
    return getEngine().then((active) => active.clearLastResult()).then(stamp);
  }

  async function updateSettings(patch) {
    const active = await getEngine();
    const result = await active.configure(patch);
    await updateSettingsMirror(patch);
    return stamp(result);
  }

  function dispose() {
    disposed = true;
    engine = null;
    engineSignature = null;
  }

  const raw = {
    status,
    connect,
    preview,
    apply,
    follow,
    followOnce,
    automaticTick,
    autoSyncTick: automaticTick,
    observeLocal,
    undo,
    resumeFollow,
    restore,
    restoreUndo,
    repairRemote,
    devices,
    syncNow,
    recover,
    clearLastResult,
    updateSettings,
    dispose,
  };
  const serialized = {};
  for (const [name, method] of Object.entries(raw)) {
    if (name === 'dispose') {
      serialized[name] = method;
      continue;
    }
    serialized[name] = (...args) => facadeExclusive(() => method(...args));
  }
  return serialized;
}

export { createSyncEngine } from './engine.mjs';
export { buildDesktopPort, createDesktopPort } from './desktop-port.mjs';
export {
  SYNC_MODES,
  SYNC_CATEGORIES,
  AUTO_SYNC_INTERVALS,
  DEFAULT_SETTINGS,
  normalizeSettings,
} from './settings.mjs';
export { createMemoryStateStore, createFileStateStore } from './state.mjs';
export { SyncError } from './errors.mjs';
