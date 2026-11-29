import { randomUUID, createHash } from 'node:crypto';
import { SyncError, describeError } from './errors.mjs';
import { createSyncEngine } from './engine.mjs';
import { createSnapshotDocumentCodec } from './documents.mjs';
import {
  applySettingsPatch,
  normalizeCategories,
  normalizeMode,
  normalizeSettings,
  DEFAULT_SETTINGS,
} from './settings.mjs';
import { createFileStateStore, createMemoryStateStore, createInitialState, normalizeState, withStateExclusive } from './state.mjs';
import { loadDefaultPorts } from './defaults.mjs';
import { sha256Hex, sanitizeLastResult } from './observation.mjs';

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

function pickVault(ports) {
  const source = ports.vault ?? ports;
  return {
    store: ports.store ?? source.createVaultStore,
    transportFactory: ports.transportFactory ?? source.createWebDavTransport,
    peersFactory: ports.peersFactory ?? source.createPeerRegistry,
    packSnapshot: ports.packSnapshot ?? source.packSnapshot,
    unpackSnapshot: ports.unpackSnapshot ?? source.unpackSnapshot,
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

function normalizePairWith(pairWith, deviceId) {
  const base = [deviceId];
  if (pairWith === undefined || pairWith === null) return base;
  const ids = Array.isArray(pairWith) ? pairWith : [pairWith];
  const paired = [...base];
  for (const id of ids) {
    if (!isValidDeviceId(id)) throw new SyncError('invalid-config', `设备标识无效：${String(id)}`);
    if (!paired.includes(id)) paired.push(id);
  }
  return paired.sort();
}

function statusFromState(state, identity) {
  const settings = normalizeSettings(state.settings);
  const transaction = state.localTransaction
    ?? (state.pending
      ? {
        state: state.pending.kind === 'remote-unknown' || state.pending.kind === 'local-unknown' ? 'unknown' : 'pending',
        reason: state.pending.reason ?? state.pending.kind,
        restartRequired: state.pending.transaction?.restartRequired === true,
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
    restoreAvailable: state.restoreUndo !== null,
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
  const stateStore = providedPorts?.state ?? await createFileStateStore({ directory: stateDir });
  let state;
  await withStateExclusive(stateStore, async () => {
    state = normalizeState(await stateStore.read());
    if (!state.deviceId) {
      state.deviceId = `dev-${randomUUID()}`;
    }
    if (!state.vaultId) state.vaultId = null;
    const initialSettings = normalizeSettings({
      ...(input.mode === undefined ? {} : { mode: input.mode }),
      ...(typeof input.settings?.get === 'function' ? (await input.settings.get()) ?? {} : {}),
    });
    if (state.pairedDeviceIds.length === 0) state.pairedDeviceIds = [state.deviceId];
    if (JSON.stringify(normalizeSettings(state.settings)) === JSON.stringify(normalizeSettings(DEFAULT_SETTINGS))) {
      state.settings = initialSettings;
    }
    await stateStore.write(state);
  });

  let engine = null;
  let engineSignature = null;
  let cachedPorts = null;
  let disposed = false;
  let facadeTail = Promise.resolve();

  function connectionChange(current, ports) {
    if (!ports.connectionId) return { kind: 'none' };
    if (!current.connectionId) return activeOperationState(current) ? { kind: 'unbound-pending' } : { kind: 'unbound' };
    if (current.connectionId === ports.connectionId) return { kind: 'same' };
    if (activeOperationState(current)) return { kind: 'pending' };
    return { kind: 'changed' };
  }

  function resetForConnection(current, connectionId) {
    current.connectionId = connectionId;
    current.baseRevisionId = null;
    current.categoryBases = null;
    current.lastPreview = null;
    current.undo = null;
    current.restoreUndo = null;
    current.rejoinCategories = [];
    current.fieldOverrides = [];
    current.lastResult = null;
    current.operation = null;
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

  /**
   * Mutating calls bind first: refused while a write is pending, reset when idle.
   * The binding itself is committed by the engine once the passphrase and the
   * peer version gates pass, so a rejected call leaves the state file intact.
   */
  async function bindConnection(current, ports) {
    const change = connectionChange(current, ports);
    if (change.kind === 'none' || change.kind === 'same') return current;
    if (change.kind === 'pending' || change.kind === 'unbound-pending') {
      throw new SyncError('connection-changed', '存在未绑定连接的未完成写操作；请先显式恢复或清除该状态。');
    }
    if (change.kind === 'changed') {
      throw new SyncError('connection-changed', '同步连接已改变；请先执行 connect 完成显式重新绑定。');
    }
    if (change.kind === 'unbound') await verifyBoundPassphrase(current, ports);
    return current;
  }

  function activeOperationState(state) {
    return state.operation && state.operation.phase !== 'completed' ? state.operation : null;
  }

  function facadeExclusive(work) {
    const run = facadeTail.then(work, work);
    facadeTail = run.then(() => undefined, () => undefined);
    return run;
  }

  async function currentState() {
    return normalizeState(await stateStore.read());
  }

  async function resolvePorts(current) {
    const passphrase = await secrets.passphrase();
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
      throw new SyncError('passphrase', '口令缺失。请在设备本机设置同步口令。');
    }

    if (providedPorts && providedPorts.store && providedPorts.peers && providedPorts.snapshots && providedPorts.documents) {
      const planPorts = providedPorts.plan ?? (await loadDefaultPorts());
      const signature = signatureOf({
        variant: 'injected',
        deviceId: current.deviceId,
        vaultId: current.vaultId,
        paired: current.pairedDeviceIds,
      });
      if (cachedPorts && cachedPorts.signature === signature) return cachedPorts;
      const ports = {
        plan: pickPlan({ plan: planPorts }).plan,
        store: providedPorts.store,
        peers: providedPorts.peers,
        snapshots: providedPorts.snapshots,
        documents: providedPorts.documents,
        desktop: pickDesktop(providedPorts),
        stateStore,
        deviceId: current.deviceId,
        vaultId: current.vaultId ?? providedPorts.store.vaultId,
        connectionId: providedPorts.connectionId ?? sha256Hex(`${providedPorts.store.vaultId ?? current.vaultId ?? ''}\u0000${providedPorts.deviceId ?? current.deviceId ?? ''}`),
        dshVersion: desktopVersion,
        passphraseProvider: typeof providedPorts.passphrase === 'function' ? providedPorts.passphrase : async () => passphrase,
        peerRecordVersion: providedPorts.peerRecordVersion ?? 1,
        signature,
      };
      cachedPorts = ports;
      return ports;
    }

    const defaults = await loadDefaultPorts();
    const webdav = validateWebdav(await secrets.webdav());
    const vaultId = webdav.vaultId ?? current.vaultId ?? deriveVaultId(webdav);
    if (!DEVICE_ID_PATTERN.test(vaultId)) throw new SyncError('not-configured', '同步目录标识无效。');
    const deviceId = current.deviceId;
    if (!isValidDeviceId(deviceId)) throw new SyncError('invalid-config', '本机设备标识无效。');
    const transport = (providedPorts?.transportFactory ?? defaults.createWebDavTransport)({
      baseUrl: webdav.baseUrl,
      ...(webdav.username === undefined ? {} : { username: webdav.username, password: webdav.password }),
      ...(webdav.allowInsecureHttp ? { allowInsecureHttp: true } : {}),
      ...(providedPorts?.transportOptions ?? {}),
    });
    const store = defaults.createVaultStore({
      transport,
      vaultId,
      deviceId,
      ...(providedPorts?.storeOptions ?? {}),
    });
    const paired = current.pairedDeviceIds.includes(deviceId)
      ? current.pairedDeviceIds
      : [...current.pairedDeviceIds, deviceId];
    const peers = defaults.createPeerRegistry({
      store,
      passphrase,
      pairedDeviceIds: paired,
    });
    const snapshotModule = providedPorts?.snapshotModule ?? defaults.snapshotModule;
    const snapshots = providedPorts?.snapshots ?? {
      pack: defaults.packSnapshot,
      unpack: defaults.unpackSnapshot,
    };
    const signature = signatureOf({
      variant: 'default',
      baseUrl: webdav.baseUrl,
      username: webdav.username ?? '',
      passwordDigest: sha256Hex(`${webdav.password ?? ''}`),
      passphraseDigest: sha256Hex(passphrase),
      vaultId,
      deviceId,
      paired,
    });
    if (cachedPorts && cachedPorts.signature === signature) return cachedPorts;
    const ports = {
      plan: pickPlan({ plan: defaults }).plan,
      store,
      peers,
      snapshots,
      documents: pickDocuments(providedPorts ?? {}, snapshotModule),
      desktop: pickDesktop(providedPorts ?? {}),
      stateStore,
      deviceId,
      vaultId,
      connectionId: sha256Hex(`${canonicalEndpoint(webdav.baseUrl)}\u0000${webdav.username ?? ''}\u0000${vaultId}`),
      dshVersion: desktopVersion,
      passphraseProvider: async () => passphrase,
      peerRecordVersion: providedPorts?.peerRecordVersion ?? 1,
      signature,
    };
    cachedPorts = ports;
    return ports;
  }

  async function getEngine(force = false, options = {}) {
    if (disposed) throw new SyncError('disposed', '同步协调器已关闭。');
    const current = await currentState();
    const ports = await resolvePorts(current);
    const change = connectionChange(current, ports);
    if (options.readOnly === true) {
      if (change.kind === 'pending' || change.kind === 'changed' || change.kind === 'unbound-pending') {
        throw new SyncError('connection-changed', '同步连接已改变；请重新连接后再预览或查看状态。');
      }
    } else {
      await bindConnection(current, ports);
    }
    if (!engine || force || engineSignature !== ports.signature) {
      engine = createSyncEngine({
        plan: ports.plan,
        store: ports.store,
        peers: ports.peers,
        snapshots: ports.snapshots,
        documents: ports.documents,
        desktop: ports.desktop,
        stateStore,
        deviceId: ports.deviceId,
        vaultId: ports.vaultId,
        dshVersion: ports.dshVersion,
        passphraseProvider: ports.passphraseProvider,
        peerRecordVersion: ports.peerRecordVersion,
        connectionId: ports.connectionId ?? null,
        firstJoinAuthority: input.firstJoinAuthority ?? 'server',
      });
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
      const active = await getEngine(false, { readOnly: true });
      return stamp(await active.status());
    } catch (error) {
      const code = describeError(error).code;
      const degraded = statusFromState(current, { dshVersion: desktopVersion, deviceId: current.deviceId, vaultId: current.vaultId });
      degraded.code = code;
      if (code === 'connection-changed') degraded.connectionChanged = true;
      return stamp(degraded);
    }
  }

  async function connect(options = {}) {
    try {
      return await withStateExclusive(stateStore, () => connectWithState(options));
    } catch (error) {
      if (error?.code === 'STATE_BUSY') {
        return stamp({ status: 'blocked', operation: 'connect', code: 'coordinator-busy', message: '另一个同步操作正在使用本机状态，请稍后重试。' });
      }
      throw error;
    }
  }

  async function connectWithState(options = {}) {
    requireSync(!disposed, '同步协调器已关闭。', 'disposed');
    const current = await currentState();
    const paired = normalizePairWith(options.pairWith, current.deviceId);
    const passphrase = await secrets.passphrase();
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
      throw new SyncError('passphrase', '口令缺失。');
    }
    const webdav = validateWebdav(await secrets.webdav());
    const vaultId = webdav.vaultId ?? current.vaultId ?? deriveVaultId(webdav);
    const nextState = normalizeState({
      ...current,
      vaultId,
      pairedDeviceIds: paired,
    });
    const ports = await resolvePorts(nextState);
    const change = connectionChange(nextState, ports);
    if (change.kind === 'pending' || change.kind === 'unbound-pending') {
      throw new SyncError('connection-changed', '同步连接已改变，且存在未完成的写操作；请先恢复或显式清除该连接状态。');
    }
    const vaultChanged = Boolean(current.vaultId) && current.vaultId !== vaultId;
    if (change.kind === 'changed' || vaultChanged) resetForConnection(nextState, ports.connectionId);
    else if (change.kind !== 'none') nextState.connectionId = ports.connectionId;
    const store = ports.store;
    const registry = ports.peers;
    try {
      if (typeof store.ensureNamespace !== 'function') {
        throw new SyncError('invalid-config', 'vault store lacks explicit namespace initialization');
      }
      await store.ensureNamespace();
    } catch (error) {
      const mapped = describeError(error);
      throw new SyncError('connection', '无法初始化 WebDAV 同步目录，请检查地址、账号与写入权限。', {
        reason: mapped.code,
      });
    }
    const connection = await store.verifyConnection();
    if (!connection.ok || connection.namespaceReady !== true) {
      throw new SyncError('connection', '无法连接 WebDAV 同步目录，请检查地址与账号。', {
        reason: connection.error?.code ?? (connection.namespaceReady === false ? 'namespace-not-ready' : null),
      });
    }
    let writeStrategy = store.writeStrategy ?? null;
    if (store.writeStrategy === null && typeof store.qualifyWriteStrategy === 'function') {
      const qualification = await store.qualifyWriteStrategy();
      writeStrategy = qualification?.strategy ?? null;
      if (writeStrategy === 'unsupported') {
        throw new SyncError('conditional-write-unsupported', '服务器不支持同步所需的写入策略，已停止。', {
          reasons: qualification?.reasons ?? [],
        });
      }
    }
    const registration = await registry.register({
      identity: { deviceId: current.deviceId },
      version: providedPorts?.peerRecordVersion ?? 1,
      dshVersion: desktopVersion,
      displayName: input.desktop.name ?? null,
    });
    if (registration.status === 'unknown') {
      return stamp({
        status: 'pending',
        code: 'peer-registration-unknown',
        vaultId,
        deviceId: current.deviceId,
        paired: false,
        devices: [],
      });
    }
    if (registration.status === 'conflict') {
      const listed = await registry.list();
      const own = (listed.records ?? []).find((entry) => entry.record?.deviceId === current.deviceId);
      if (!own || own.record.dshVersion !== desktopVersion) {
        throw new SyncError('peer-registration-conflict', '设备记录在注册时被并发修改，请重试。');
      }
    }
    state = normalizeState({
      ...nextState,
      vaultId,
      pairedDeviceIds: paired,
      connectionId: ports.connectionId ?? nextState.connectionId ?? null,
    });
    await stateStore.write(state);
    engine = null;
    engineSignature = null;
    const active = await getEngine(true);
    const deviceStatus = await active.devices();
    return stamp({
      vaultId,
      deviceId: current.deviceId,
      paired: deviceStatus.paired,
      devices: deviceStatus.devices,
      writeStrategy,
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
      active = await getEngine(false, { readOnly: true });
    } catch (error) {
      const mapped = describeError(error);
      if (mapped.code === 'connection-changed') {
        return stamp({
          status: 'blocked',
          operation: 'preview',
          code: 'connection-changed',
          message: '同步连接已改变；请重新连接（connect）后再预览。',
          connectionChanged: true,
        });
      }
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

  async function guardMutation(operation, work) {
    try {
      return await work();
    } catch (error) {
      const mapped = describeError(error);
      if (mapped.code === 'connection-changed') {
        return stamp({ status: 'blocked', operation, code: 'connection-changed', message: '同步连接已改变；请先 reconnect 后再继续。', connectionChanged: true });
      }
      if (mapped.code === 'passphrase') {
        return stamp({ status: 'blocked', operation, code: 'passphrase', message: mapped.message });
      }
      throw error;
    }
  }

  async function apply(options = {}) {
    return guardMutation('apply', () => getEngine().then((active) => active.apply(options)).then(stamp));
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
    return guardMutation('auto', () => getEngine().then((active) => active.automaticTick(options)).then(stamp));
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
    return guardMutation('recover', () => getEngine().then((active) => active.recover(options)).then(stamp));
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
