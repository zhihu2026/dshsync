import { randomUUID } from 'node:crypto';
import { describeError, SyncError } from './errors.mjs';
import {
  applySettingsPatch,
  normalizeCategories,
  normalizeMode,
  normalizeSettings,
  DEFAULT_SETTINGS,
} from './settings.mjs';
import { createInitialState, normalizeState } from './state.mjs';
import {
  confirmationTagOf,
  headGenerationOf,
  invalidHeadTag,
  sha256Hex,
  digestValue,
  sanitizeLastResult,
  sanitizeObservation,
  sanitizePlan,
} from './observation.mjs';

const LOCAL_MUTATING = new Set(['pull', 'delete-local', 'delete-both']);
const REMOTE_MUTATING = new Set(['push', 'delete-remote', 'delete-both']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nowIso(now) {
  const value = now();
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function requireFunction(value, name) {
  if (typeof value !== 'function') {
    throw new SyncError('invalid-config', `${name} must be a function`);
  }
  return value;
}

function requirePorts(ports) {
  const { plan, store, peers, snapshots, documents, desktop, stateStore } = ports;
  if (!plan || typeof plan.buildPlan !== 'function' || typeof plan.stateDigest !== 'function'
    || typeof plan.createUndoRecord !== 'function' || typeof plan.undoPlan !== 'function') {
    throw new SyncError('invalid-config', 'plan port must expose buildPlan, stateDigest, createUndoRecord and undoPlan');
  }
  for (const method of ['readHead', 'readRevision', 'publish', 'repairHead', 'verifyConnection']) {
    requireFunction(store?.[method], `store.${method}`);
  }
  requireFunction(peers?.list, 'peers.list');
  requireFunction(peers?.register, 'peers.register');
  requireFunction(snapshots?.pack, 'snapshots.pack');
  requireFunction(snapshots?.unpack, 'snapshots.unpack');
  requireFunction(documents?.decode, 'documents.decode');
  requireFunction(documents?.encode, 'documents.encode');
  requireFunction(desktop?.capture, 'desktop.capture');
  requireFunction(desktop?.apply, 'desktop.apply');
  requireFunction(desktop?.readBlob, 'desktop.readBlob');
  requireFunction(stateStore?.read, 'state.read');
  requireFunction(stateStore?.write, 'state.write');
}

function itemCategory(item) {
  return Object.hasOwn(item, 'category') ? item.category : item.kind;
}

function scopedItems(items, plan) {
  const excluded = new Set((plan.excluded ?? []).map((entry) => entry.key));
  const categories = plan.categories;
  return items.filter((item) => {
    if (excluded.has(item.key)) return false;
    if (categories && !categories.includes(itemCategory(item))) return false;
    return true;
  });
}

function scopedMap(items, plan) {
  return new Map(scopedItems(items, plan).map((item) => [item.key, item]));
}

function digestItems(planPort, items) {
  return planPort.stateDigest(items, { categories: null });
}

function describePlanBlock(plan) {
  if (plan.status !== 'blocked') return null;
  return {
    code: plan.guidance?.code ?? 'plan-blocked',
    message: plan.guidance?.message ?? '同步条件不满足，已暂停。',
    guidance: plan.guidance ?? null,
    version: plan.version ?? null,
  };
}

function confirmationOf(plan) {
  if (!plan.firstJoin || plan.status === 'blocked' || plan.status === 'conflict') {
    return {
      required: false,
      reasons: [],
      kind: plan.firstJoin ? 'first-join-unresolved' : null,
      firstJoin: plan.firstJoin === true,
      needsInitialPublication: false,
      seedRequired: false,
      firstPullConfirmationRequired: false,
      requiredInput: null,
    };
  }
  const reasons = [];
  const needsInitialPublication = plan.digests?.remote === null;
  if (needsInitialPublication) reasons.push('initialize-publish');
  else reasons.push(plan.firstJoinAuthority === 'local' ? 'first-join-local-authority' : 'first-join-server-authority');
  if ((plan.summary?.overwritesLocal ?? 0) > 0) reasons.push('overwrites-local');
  if ((plan.summary?.overwritesRemote ?? 0) > 0) reasons.push('overwrites-remote');
  const kind = needsInitialPublication
    ? 'initialize-publish'
    : plan.firstJoinAuthority === 'local' ? 'first-join-local-authority' : 'first-join-server-authority';
  const firstPullConfirmationRequired = !needsInitialPublication && reasons.length > 0;
  return {
    required: reasons.length > 0,
    reasons,
    kind,
    firstJoin: true,
    needsInitialPublication,
    seedRequired: needsInitialPublication && reasons.length > 0,
    firstPullConfirmationRequired,
    requiredInput: needsInitialPublication && reasons.length > 0
      ? 'seed'
      : firstPullConfirmationRequired ? 'confirmFirstPull' : null,
  };
}

function replacementOf(plan, localActions) {
  const keys = localActions
    .filter((action) => action.action === 'restore' && action.previousLocal !== null)
    .map((action) => action.previousLocal.key)
    .concat(localActions
      .filter((action) => action.action === 'delete' && action.previousLocal !== null)
      .map((action) => action.previousLocal.key))
    .sort();
  const remoteCount = plan.items.filter((entry) => REMOTE_MUTATING.has(entry.action)).length;
  return { localCount: keys.length, remoteCount, keys };
}

function choiceKeys(choices) {
  return new Set((choices ?? []).map((choice) => choice.key));
}

function sameSet(left, right) {
  if (left.size !== right.size) return false;
  for (const value of left) if (!right.has(value)) return false;
  return true;
}

export function createSyncEngine(ports = {}) {
  requirePorts(ports);
  const {
    plan,
    store,
    peers,
    snapshots,
    documents,
    desktop,
    stateStore,
    deviceId,
    vaultId,
    dshVersion,
    passphraseProvider,
    peerRecordVersion = 1,
    firstJoinAuthority = 'server',
    now = () => new Date(),
    logger = null,
  } = ports;

  if (typeof deviceId !== 'string' || deviceId.length === 0) throw new SyncError('invalid-config', 'deviceId is required');
  if (typeof vaultId !== 'string' || vaultId.length === 0) throw new SyncError('invalid-config', 'vaultId is required');
  if (typeof dshVersion !== 'string' || dshVersion.length === 0) throw new SyncError('invalid-config', 'dshVersion is required');
  if (typeof passphraseProvider !== 'function') throw new SyncError('invalid-config', 'passphraseProvider is required');

  let tail = Promise.resolve();
  let lastPreview = null;
  let lastOverrides = [];
  function exclusive(work) {
    const run = tail.then(work, work);
    tail = run.then(() => undefined, () => undefined);
    return run;
  }

  async function readState() {
    return normalizeState(await stateStore.read());
  }

  async function writeState(state) {
    return stateStore.write(normalizeState(state));
  }

  async function resolvePassphrase() {
    const passphrase = await passphraseProvider();
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
      throw new SyncError('passphrase', '口令缺失。请在设备本机设置同步口令。');
    }
    return passphrase;
  }

  function fault(operation, error, extra = {}) {
    const mapped = describeError(error);
    return {
      status: mapped.code === 'network' && operation !== 'preview' ? 'unknown' : 'blocked',
      operation,
      code: mapped.code,
      message: mapped.message,
      details: mapped.details,
      retryable: mapped.retryable === true,
      ...extra,
    };
  }

  function recordResult(state, result) {
    state.lastResult = sanitizeLastResult({
      at: nowIso(now),
      operation: result.operation,
      status: result.status,
      code: result.code ?? null,
      planRevision: result.planRevision ?? null,
      headGeneration: result.headGeneration ?? null,
      changed: result.changed ?? null,
      replacement: result.replacement ?? null,
      summary: result.summary ?? null,
      undoRevision: result.undoRevision ?? null,
      restoreRevision: result.restoreRevision ?? null,
      transaction: result.transaction ?? null,
    });
  }

  async function captureLocal() {
    const capture = await desktop.capture({ categories: null });
    if (!isPlainObject(capture) || !Array.isArray(capture.items)) {
      throw new SyncError('desktop-invalid', 'Desktop capture did not return items');
    }
    const localVersion = typeof capture.dshVersion === 'string' && capture.dshVersion.length > 0
      ? capture.dshVersion
      : dshVersion;
    return {
      items: capture.items,
      dshVersion: localVersion,
      omissions: Array.isArray(capture.omissions) ? capture.omissions : [],
      absentKeys: Array.isArray(capture.absentKeys) ? capture.absentKeys : null,
      source: capture.source ?? capture.snapshot?.source ?? null,
      snapshot: capture.snapshot ?? null,
      blobs: capture.blobs instanceof Map ? capture.blobs : null,
    };
  }

  async function readRemote(passphrase) {
    const headRead = await store.readHead();
    if (headRead.invalid) {
      return { headRead, invalid: headRead.invalid, head: null, items: null, entries: null, snapshot: null, validator: null };
    }
    if (headRead.head === null || headRead.head === undefined) {
      return { headRead, invalid: null, head: null, items: null, entries: null, snapshot: null, validator: null };
    }
    const validator = headRead.revisionToken ?? headRead.validator ?? headRead.etag;
    if (typeof validator === 'string' && validator.startsWith('W/')) {
      throw new SyncError('weak-etag', '服务器只提供了无法绑定内容的弱 ETag，已停止同步。', { validator });
    }
    const revision = await store.readRevision(headRead.head.revision);
    let entries;
    try {
      entries = await snapshots.unpack(revision.bytes, passphrase);
    } catch (error) {
      if (error?.name === 'SealError' && (error.code === 'AUTH_FAILED' || error.code === 'BAD_PASSPHRASE')) {
        throw new SyncError('passphrase', '口令不正确，无法解密服务器快照；本机未做任何修改。', { source: error.code });
      }
      throw error;
    }
    const document = await documents.decode(entries);
    if (!Array.isArray(document.items)) throw new SyncError('snapshot-invalid', 'decoded snapshot has no items');
    return {
      headRead,
      invalid: null,
      head: headRead.head,
      validator,
      revisionId: headRead.head.revision,
      entries,
      items: document.items,
      snapshot: document.snapshot,
    };
  }

  async function readBase(passphrase, state) {
    if (!state.baseRevisionId) return { items: null, snapshot: null };
    try {
      const revision = await store.readRevision(state.baseRevisionId);
      const entries = await snapshots.unpack(revision.bytes, passphrase);
      const document = await documents.decode(entries);
      return { items: document.items, snapshot: document.snapshot };
    } catch (error) {
      if (error?.name === 'VaultError' && error.code === 'REVISION_NOT_FOUND') {
        throw new SyncError('base-revision-missing', '上次同步的服务器修订不存在，已暂停以避免误删。', {
          revisionId: state.baseRevisionId,
        });
      }
      if (error?.name === 'SealError' && (error.code === 'AUTH_FAILED' || error.code === 'BAD_PASSPHRASE')) {
        throw new SyncError('passphrase', '口令不正确，无法读取上次同步快照；本机未做任何修改。', { source: error.code });
      }
      throw error;
    }
  }

  async function readPeers(state, head) {
    const paired = state.pairedDeviceIds;
    let listed;
    try {
      listed = await peers.list();
    } catch (error) {
      throw error;
    }
    const rejected = (listed?.rejected ?? []).filter((entry) => paired.includes(entry.deviceId));
    if (rejected.some((entry) => entry.reason === 'invalid-mac')) {
      throw new SyncError('passphrase', '口令无法验证服务器上的设备记录；本机未做任何修改。', {
        source: 'invalid-mac',
      });
    }
    if (rejected.length > 0) {
      throw new SyncError('peer-untrusted', '服务器上的设备记录无法通过认证，已暂停。', {
        devices: rejected.map((entry) => entry.deviceId),
      });
    }

    const peerIds = paired.filter((id) => id !== deviceId);
    if (peerIds.length === 0) {
      throw new SyncError('peer-missing', '尚未配对第二台设备，无法确认两端 DSH 版本一致，已暂停。', { deviceId });
    }

    const trusted = (listed?.records ?? []).filter((entry) => entry.trusted === true);
    const missing = peerIds.filter((id) => !trusted.some((entry) => entry.record?.deviceId === id));
    if (missing.length > 0) {
      throw new SyncError('peer-version-missing', '缺少已配对设备的认证记录，已暂停同步。', {
        devices: missing,
      });
    }

    const rows = trusted
      .filter((entry) => peerIds.includes(entry.record.deviceId))
      .map((entry) => {
        const record = entry.record;
        let validator = entry.revisionToken ?? entry.validator ?? entry.etag;
        if (typeof validator === 'string' && validator.startsWith('W/')) validator = null;
        const recordDshVersion = typeof record.dshVersion === 'string' && record.dshVersion.length > 0
          ? record.dshVersion
          : null;
        return {
          deviceId: record.deviceId,
          displayName: record.displayName ?? null,
          dshVersion: recordDshVersion,
          recordDigest: digestValue({ record, validator: validator ?? null }),
          validator: validator ?? null,
        };
      })
      .sort((left, right) => left.deviceId.localeCompare(right.deviceId));

    const missingVersion = rows.filter((row) => row.dshVersion === null).map((row) => row.deviceId);
    if (missingVersion.length > 0) {
      throw new SyncError(
        'peer-dsh-version-missing',
        '已配对设备缺少经过认证的完整 DSH 版本，无法确认版本一致，已暂停同步。',
        { devices: missingVersion },
      );
    }

    const identities = [];
    for (const row of rows) {
      try {
        identities.push(planIdentity(row.dshVersion));
      } catch (error) {
        throw new SyncError('dsh-version-invalid', '已配对设备报告了无法解析的 DSH 版本，已暂停同步。', {
          deviceId: row.deviceId,
          version: row.dshVersion,
        });
      }
    }
    if (!Array.isArray(identities) || identities.some((value) => typeof value !== 'string')) {
      throw new SyncError('dsh-version-invalid', '无法解析已配对设备的 DSH 版本，已暂停同步。');
    }
    if (new Set(identities).size > 1) {
      throw new SyncError('peer-version-mismatch', '已配对设备之间的 DSH 版本不一致，请先统一版本。', {
        devices: rows.map((row) => ({ deviceId: row.deviceId, version: row.dshVersion })),
      });
    }

    if (head && !paired.includes(head.deviceId)) {
      throw new SyncError('head-device-untrusted', '服务器同步指针来自未配对设备，已暂停同步。', {
        deviceId: head.deviceId,
      });
    }

    const fingerprint = digestValue(rows.map((row) => ({
      deviceId: row.deviceId,
      dshVersion: row.dshVersion,
      recordDigest: row.recordDigest,
      validator: row.validator,
    })));

    return { rows, remoteDshVersion: rows[0].dshVersion, fingerprint };
  }

  function planIdentity(rawVersion) {
    if (typeof plan.versionIdentity === 'function') return plan.versionIdentity(rawVersion);
    if (typeof rawVersion !== 'string' || rawVersion.length === 0) throw new Error('bad version');
    return rawVersion;
  }

  function engineDigest(items) {
    return digestItems(plan, items);
  }

  function localDigest(planObject, local) {
    return engineDigest(scopedItems(local.items, planObject));
  }

  function expectedLocalAfter(planObject, local) {
    const map = scopedMap(local.items, planObject);
    for (const entry of planObject.items) {
      if (!LOCAL_MUTATING.has(entry.action)) continue;
      if (entry.item === null) map.delete(entry.key);
      else map.set(entry.key, entry.item);
    }
    return engineDigest([...map.values()]);
  }

  function undoCurrent(local, record) {
    const present = new Set(local.items.map((item) => item.key));
    const absent = new Set(local.absentKeys ?? []);
    const affected = new Set(record.affected.map((entry) => entry.key));
    if (local.absentKeys === null && local.omissions.length === 0) {
      for (const key of affected) {
        if (!present.has(key)) absent.add(key);
      }
    }
    return {
      items: local.items,
      absentKeys: [...absent].filter((key) => affected.has(key)),
    };
  }

  function localActionsOf(planObject) {
    const actions = [];
    for (const entry of planObject.items) {
      if (entry.action === 'pull') {
        actions.push({ key: entry.key, kind: entry.kind, action: 'restore', item: entry.item, previousLocal: entry.previousLocal });
      } else if (entry.action === 'delete-local' || entry.action === 'delete-both') {
        actions.push({ key: entry.key, kind: entry.kind, action: 'delete', item: null, previousLocal: entry.previousLocal });
      }
    }
    return actions;
  }

  function targetRemoteItems(planObject, remoteItems) {
    const map = new Map((remoteItems ?? []).map((item) => [item.key, item]));
    for (const entry of planObject.items) {
      if (REMOTE_MUTATING.has(entry.action)) {
        if (entry.item === null) map.delete(entry.key);
        else map.set(entry.key, entry.item);
      } else if (entry.action === 'keep') {
        if (entry.item === null) map.delete(entry.key);
        else map.set(entry.key, entry.item);
      }
    }
    return [...map.values()];
  }

  function buildPlanObject({ mode, categories, choices, firstJoinAuthority: authority, local, remote, base, peer, overrides = [] }) {
    const omit = new Set(overrides.map((entry) => entry.key ?? entry));
    const filter = (items) => (items === null || items === undefined ? items : items.filter((item) => !omit.has(item.key)));
    const result = plan.buildPlan({
      mode,
      base: filter(base.items),
      local: filter(local.items),
      remote: filter(remote.items),
      versions: { local: local.dshVersion, remote: peer.remoteDshVersion },
      choices,
      categories,
      firstJoinAuthority: authority,
    });
    if (!isPlainObject(result) || typeof result.revision !== 'string') {
      throw new SyncError('invalid-plan', 'plan engine returned an invalid plan');
    }
    return result;
  }

  function sameSlot(current, expected) {
    if (!current && !expected) return true;
    if (!current || !expected) return false;
    if (typeof plan.sameItem !== 'function' || typeof plan.itemCategory !== 'function') return false;
    return plan.sameItem(current, expected) && plan.itemCategory(current) === plan.itemCategory(expected);
  }

  function detectLocalOverrides(state, local, remote) {
    if (!state.undo || !state.baseRevisionId || !remote.head) return [];
    const currentMap = new Map(local.items.map((item) => [item.key, item]));
    const remoteMap = new Map(remote.items.map((item) => [item.key, item]));
    const released = new Set((state.resumeFollow?.keys ?? []).map((key) => (typeof key === 'string' ? key : key?.key)).filter(Boolean));
    const overrides = [];
    for (const affected of state.undo.record.affected) {
      if (affected.kind !== 'setting' || !affected.before || !affected.after) continue;
      if (typeof plan.itemCategory === 'function' && plan.itemCategory(affected.after) !== 'plugin') continue;
      if (released.has(affected.key)) continue;
      const current = currentMap.get(affected.key) ?? null;
      const remoteItem = remoteMap.get(affected.key) ?? null;
      if (!sameSlot(current, affected.before)) continue;
      if (!sameSlot(remoteItem, affected.after)) continue;
      overrides.push({
        key: affected.key,
        kind: affected.kind,
        category: 'plugin',
        label: affected.key,
        reason: 'local-override',
        action: 'resumeFollow',
      });
    }
    return overrides;
  }

  async function prepare({ mode, categories, choices = [], firstJoinAuthority: authority = firstJoinAuthority, state }) {
    const passphrase = await resolvePassphrase();
    const remote = await readRemote(passphrase);
    if (remote.invalid) {
      return {
        blocked: {
          status: 'blocked',
          code: 'head-invalid',
          message: '服务器上的同步指针无效，需要显式修复后才能同步。',
          remote: {
            valid: false,
            headGeneration: headGenerationOf(remote.headRead),
            invalid: { reason: remote.invalid.reason, confirmationTag: invalidHeadTag({ vaultId, headRead: remote.headRead }) },
          },
        },
      };
    }
    const peer = await readPeers(state, remote.head);
    const local = await captureLocal();
    const incomplete = local.omissions.filter((entry) => ['row-id-unresolved', 'row-name-mismatch'].includes(entry.reason));
    if (incomplete.length > 0) {
      return {
        blocked: {
          status: 'blocked',
          code: 'local-capture-incomplete',
          message: '本机有无法解析的插件行，已暂停同步以避免误删或覆盖。',
          omissions: incomplete.map((entry) => ({ category: entry.category ?? null, scope: entry.scope ?? null, reason: entry.reason })),
        },
      };
    }
    const base = await readBase(passphrase, state);
    const overrides = detectLocalOverrides(state, local, remote);
    const planObject = buildPlanObject({ mode, categories, choices, firstJoinAuthority: authority, local, remote, base, peer, overrides });
    lastOverrides = overrides;
    return { passphrase, remote, peer, local, base, overrides, plan: planObject };
  }

  function observationOf({ planObject, context, mode, categories, choices, authority, state }) {
    const observation = {
      planRevision: planObject.revision,
      mode,
      categories,
      choices,
      firstJoinAuthority: authority,
      baseRevisionId: state.baseRevisionId ?? null,
      headGeneration: headGenerationOf(context.remote.headRead),
      headRevision: context.remote.head?.revision ?? null,
      headValidator: context.remote.validator ?? null,
      localDigest: localDigest(planObject, context.local),
      localDshVersion: context.local.dshVersion,
      remoteDshVersion: context.peer.remoteDshVersion,
      peerFingerprint: context.peer.fingerprint,
      peers: context.peer.rows.map((row) => ({
        deviceId: row.deviceId,
        dshVersion: row.dshVersion,
        recordDigest: row.recordDigest,
        validator: row.validator,
      })),
      observedAt: nowIso(now),
      firstJoin: planObject.firstJoin,
      overrides: (context.overrides ?? []).map((entry) => entry.key),
      vaultId,
    };
    observation.confirmationTag = confirmationTagOf(observation);
    return observation;
  }

  function observationMatches(saved, context, planObject, { checkPlan = true } = {}) {
    const headGeneration = headGenerationOf(context.remote.headRead);
    if (saved.headGeneration !== headGeneration) return { ok: false, code: 'head-changed' };
    if ((saved.headRevision ?? null) !== (context.remote.head?.revision ?? null)) return { ok: false, code: 'head-changed' };
    if ((saved.headValidator ?? null) !== (context.remote.validator ?? null)) return { ok: false, code: 'head-changed' };
    if (saved.peerFingerprint !== context.peer.fingerprint) return { ok: false, code: 'peer-changed' };
    if (saved.localDigest !== localDigest(planObject, context.local)) return { ok: false, code: 'local-changed' };
    const savedOverrides = [...(saved.overrides ?? [])].sort();
    const currentOverrides = (context.overrides ?? []).map((entry) => entry.key).sort();
    if (savedOverrides.join('\u0000') !== currentOverrides.join('\u0000')) return { ok: false, code: 'override-changed' };
    if (checkPlan && saved.planRevision !== planObject.revision) return { ok: false, code: 'plan-changed' };
    return { ok: true };
  }

  function staleResult(operation, code, details = {}) {
    trail(operation, 'stale-preview', code);
    return { status: 'stale-preview', operation, code, ...details };
  }

  function trail(operation, status, code) {
    if (logger && typeof logger.info === 'function') {
      logger.info({ operation, status, code });
    }
  }

  function previewResult(operation, planObject, observation, context, extra = {}) {
    return {
      status: planObject.status,
      operation,
      code: describePlanBlock(planObject)?.code ?? null,
      message: describePlanBlock(planObject)?.message ?? null,
      plan: sanitizePlan(planObject),
      observation: sanitizeObservation(observation),
      confirmation: confirmationOf(planObject),
      firstJoinKind: confirmationOf(planObject).kind,
      localOnly: localOnlyRows(context.local, planObject, context.overrides),
      guidance: planObject.guidance ?? null,
      ...extra,
    };
  }

  function localOnlyRows(local, planObject, overrides = []) {
    const categories = planObject.categories;
    const excluded = new Set((planObject.excluded ?? []).map((entry) => entry.key));
    const rows = [];
    for (const item of local.items) {
      const category = itemCategory(item);
      if (categories && !categories.includes(category)) {
        rows.push({ key: item.key, kind: item.kind, category, label: item.key, reason: 'category-disabled' });
      } else if (excluded.has(item.key)) {
        rows.push({ key: item.key, kind: item.kind, category, label: item.key, reason: 'excluded' });
      }
    }
    for (const override of overrides) rows.push(override);
    return rows.sort((left, right) => left.key.localeCompare(right.key));
  }

  function blockedFromPlan(operation, planObject, context, observation) {
    const blocked = describePlanBlock(planObject);
    const result = {
      status: 'blocked',
      operation,
      code: blocked.code,
      message: blocked.message,
      guidance: blocked.guidance,
      version: blocked.version,
      plan: sanitizePlan(planObject),
      observation: sanitizeObservation(observation),
      confirmation: confirmationOf(planObject),
    };
    if (context) result.localOnly = localOnlyRows(context.local, planObject, context.overrides);
    return result;
  }

  async function preview(options = {}) {
    return exclusive(async () => {
      const state = await readState();
      try {
        const settings = normalizeSettings(state.settings);
        const mode = normalizeMode(options.mode ?? settings.mode);
        const categories = options.categories === undefined
          ? settings.categories
          : normalizeCategories(options.categories);
        const choices = options.choices ?? [];
        const authority = options.firstJoinAuthority ?? firstJoinAuthority;
        const prepared = await prepare({ mode, categories, choices, firstJoinAuthority: authority, state });
        if (prepared.blocked) {
          lastPreview = null;
          return { ...prepared.blocked, operation: 'preview' };
        }
        const observation = observationOf({
          planObject: prepared.plan,
          context: prepared,
          mode,
          categories,
          choices,
          authority,
          state,
        });
        lastPreview = observation;
        trail('preview', prepared.plan.status, describePlanBlock(prepared.plan)?.code ?? null);
        return previewResult('preview', prepared.plan, observation, prepared);
      } catch (error) {
        return fault('preview', error);
      }
    });
  }

  function transactionFromResult(result) {
    if (!result || typeof result !== 'object') return null;
    if (result.status === 'restart-pending') return { state: 'pending', reason: 'restart-pending', restartRequired: true };
    if (result.status === 'activation-deferred') return { state: 'pending', reason: 'activation-deferred', restartRequired: false };
    return null;
  }

  async function apply(options = {}) {
    return exclusive(async () => {
      const state = await readState();
      try {
        const settings = normalizeSettings(state.settings);
        const saved = lastPreview;
        if (!saved) return staleResult('apply', 'preview-missing');
        if (options.revision !== undefined && options.revision !== saved.planRevision) {
          return staleResult('apply', 'revision-mismatch');
        }
        const mode = saved.mode;
        const categories = saved.categories;
        const savedChoices = saved.choices ?? [];
        const authority = saved.firstJoinAuthority ?? firstJoinAuthority;

        const prepared = await prepare({ mode, categories, choices: savedChoices, firstJoinAuthority: authority, state });
        if (prepared.blocked) {
          lastPreview = null;
          return { ...prepared.blocked, operation: 'apply' };
        }
        const baseline = observationMatches(saved, prepared, prepared.plan);
        if (!baseline.ok) {
          lastPreview = null;
          return staleResult('apply', baseline.code);
        }

        let planObject = prepared.plan;
        const extraChoices = options.choices ?? [];
        if (extraChoices.length > 0) {
          const conflictKeys = choiceKeys(planObject.conflicts ?? []);
          if (!sameSet(choiceKeys(extraChoices), conflictKeys)) {
            return staleResult('apply', 'choice-set-mismatch', {
              conflicts: (planObject.conflicts ?? []).map((conflict) => conflict.key),
              choices: extraChoices.map((choice) => choice.key),
            });
          }
          planObject = buildPlanObject({
            mode,
            categories,
            choices: [...savedChoices, ...extraChoices],
            firstJoinAuthority: authority,
            local: prepared.local,
            remote: prepared.remote,
            base: prepared.base,
            peer: prepared.peer,
          });
        }

        if (planObject.status === 'blocked') {
          return blockedFromPlan('apply', planObject, prepared);
        }
        if (planObject.status === 'conflict') {
          return {
            status: 'conflict',
            operation: 'apply',
            code: 'unresolved-conflict',
            message: '两端修改了同一项，已暂停应用。请先选择保留本机或服务器版本。',
            plan: sanitizePlan(planObject),
            conflicts: planObject.conflicts,
            planRevision: planObject.revision,
            observation: sanitizeObservation(saved),
            confirmation: confirmationOf(planObject),
            localOnly: localOnlyRows(prepared.local, planObject, prepared.overrides),
          };
        }
        if (planObject.status === 'noop') {
          if (prepared.remote.head) {
            state.baseRevisionId = prepared.remote.head.revision;
          }
          lastPreview = null;
          state.pending = null;
          state.localTransaction = null;
          state.resumeFollow = null;
          const result = {
            status: 'noop',
            operation: 'apply',
            planRevision: planObject.revision,
            headGeneration: headGenerationOf(prepared.remote.headRead),
            changed: { local: 0, remote: 0 },
            summary: planObject.summary,
            confirmation: confirmationOf(planObject),
          };
          recordResult(state, result);
          await writeState(state);
          return result;
        }

        const confirmation = confirmationOf(planObject);
        const confirmed = confirmation.required
          ? (confirmation.needsInitialPublication
            ? options.seed === true
            : options.confirmFirstPull === true)
          : true;
        if (!confirmed) {
          return {
            status: 'blocked',
            operation: 'apply',
            code: 'confirmation-required',
            message: confirmation.needsInitialPublication
              ? '首次发布需要 seed:true 显式确认后才能应用。'
              : '首次采用已有服务器快照需要 confirmFirstPull:true 显式确认后才能应用。',
            confirmation,
            requiredInput: confirmation.requiredInput,
            plan: sanitizePlan(planObject),
            planRevision: planObject.revision,
            observation: sanitizeObservation(saved),
          };
        }

        if (mode === 'follow-server' && planObject.items.some((entry) => REMOTE_MUTATING.has(entry.action))) {
          return {
            status: 'blocked',
            operation: 'apply',
            code: 'follower-must-not-publish',
            message: '跟随服务器模式不得上传快照，已拒绝。',
            plan: sanitizePlan(planObject),
            planRevision: planObject.revision,
          };
        }

        const recheck = await prepare({ mode, categories, choices: savedChoices, firstJoinAuthority: authority, state });
        if (recheck.blocked) {
          return { ...recheck.blocked, operation: 'apply' };
        }
        const recheckMatch = observationMatches(saved, recheck, recheck.plan);
        if (!recheckMatch.ok) {
          lastPreview = null;
          return staleResult('apply', recheckMatch.code);
        }
        const finalPlan = buildPlanObject({
          mode,
          categories,
          choices: [...savedChoices, ...extraChoices],
          firstJoinAuthority: authority,
          local: recheck.local,
          remote: recheck.remote,
          base: recheck.base,
          peer: recheck.peer,
          overrides: recheck.overrides,
        });
        if (finalPlan.revision !== planObject.revision) {
          return staleResult('apply', 'plan-changed');
        }

        return await executePlan({
          operation: 'apply',
          state,
          settings,
          planObject: finalPlan,
          context: recheck,
          saved,
          passphrase: recheck.passphrase,
        });
      } catch (error) {
        return fault('apply', error);
      }
    });
  }

  async function executePlan({ operation, state, settings, planObject, context, saved, passphrase }) {
    const localActions = localActionsOf(planObject);
    const replacement = replacementOf(planObject, localActions);
    let remoteCommit = null;
    const remoteMutations = planObject.items.filter((entry) => REMOTE_MUTATING.has(entry.action));

    if (remoteMutations.length > 0) {
      let entries;
      try {
        entries = await documents.encode({
          items: targetRemoteItems(planObject, context.remote.items),
          previous: context.remote.snapshot,
          source: context.local.source,
          readBlob: async (ref) => {
            const digest = typeof ref === 'string' && ref.startsWith('blob:') ? ref.slice('blob:'.length) : ref;
            if (context.local.blobs && context.local.blobs.has(digest)) return context.local.blobs.get(digest);
            return desktop.readBlob(ref);
          },
        });
      } catch (error) {
        return fault(operation, error, { plan: sanitizePlan(planObject), planRevision: planObject.revision });
      }
      let sealed;
      try {
        sealed = await snapshots.pack(entries, passphrase);
      } catch (error) {
        return fault(operation, error, { plan: sanitizePlan(planObject), planRevision: planObject.revision });
      }
      const attemptedRevisionId = sha256Hex(sealed);
      if (store.writeStrategy === null && typeof store.qualifyWriteStrategy === 'function') {
        let qualification;
        try {
          qualification = await store.qualifyWriteStrategy();
        } catch (error) {
          return fault(operation, error, { planRevision: planObject.revision });
        }
        if (qualification?.strategy === 'unsupported') {
          return {
            status: 'blocked',
            operation,
            code: 'conditional-write-unsupported',
            message: '服务器不支持同步所需的写入策略，已停止以避免覆盖。',
            reasons: qualification.reasons ?? [],
            planRevision: planObject.revision,
          };
        }
      }
      const publishOptions = { sealedBytes: sealed, deviceId, expectedEtag: context.remote.validator };

      let published;
      try {
        published = await store.publish(publishOptions);
      } catch (error) {
        const mapped = describeError(error);
        if (mapped.code === 'network' || mapped.code === 'write-unknown') {
          state.pending = {
            kind: 'remote-unknown',
            planRevision: planObject.revision,
            attemptedRevisionId,
            headBeforeGeneration: saved?.headGeneration ?? null,
            headBeforeRevision: context.remote.head?.revision ?? null,
            headBeforeValidator: context.remote.validator ?? null,
            reason: mapped.code,
            attemptedAt: nowIso(now),
          };
          lastPreview = null;
          await writeState(state);
          return {
            status: 'unknown',
            operation,
            code: 'write-outcome-unknown',
            message: '无法确认服务器写入结果；本机未做修改，已保留待核对记录。',
            pending: state.pending,
            planRevision: planObject.revision,
          };
        }
        return fault(operation, error, { plan: sanitizePlan(planObject), planRevision: planObject.revision });
      }

      const reconciled = await reconcilePublish({ published, attemptedRevisionId, context });
      if (reconciled.status !== 'committed') {
        if (reconciled.status === 'conflict-remote') {
          lastPreview = null;
          await writeState(state);
          return staleResult(operation, 'remote-changed', { planRevision: planObject.revision });
        }
        if (reconciled.status === 'unknown') {
          state.pending = {
            kind: 'remote-unknown',
            planRevision: planObject.revision,
            attemptedRevisionId,
            headBeforeGeneration: saved?.headGeneration ?? null,
            headBeforeRevision: context.remote.head?.revision ?? null,
            headBeforeValidator: context.remote.validator ?? null,
            reason: reconciled.reason ?? 'write-outcome-unknown',
            attemptedAt: nowIso(now),
          };
          lastPreview = null;
          await writeState(state);
          return {
            status: 'unknown',
            operation,
            code: 'write-outcome-unknown',
            message: '无法确认服务器写入结果；本机未做修改，已保留待核对记录。',
            pending: state.pending,
            planRevision: planObject.revision,
          };
        }
        return fault(operation, reconciled.error ?? new SyncError('remote-data-invalid', '服务器写入失败。'), {
          plan: sanitizePlan(planObject),
          planRevision: planObject.revision,
        });
      }
      remoteCommit = reconciled;
    }

    const headForBase = remoteCommit?.head ?? context.remote.head ?? null;
    const headGeneration = remoteCommit?.head?.generation ?? headGenerationOf(context.remote.headRead);
    const expectedAfterDigest = expectedLocalAfter(planObject, context.local);
    let localApplied = { status: 'applied' };

    if (localActions.length > 0) {
      let applied;
      const applyLocalDigest = typeof desktop.localDigest === 'function'
        ? await desktop.localDigest()
        : localDigest(planObject, context.local);
      try {
        applied = await desktop.apply({
          planRevision: planObject.revision,
          expectedLocalDigest: applyLocalDigest,
          dshVersion: context.local.dshVersion,
          actions: localActions.map(({ previousLocal, ...action }) => action),
          retain: localActions.filter((action) => action.previousLocal !== null).map((action) => action.previousLocal),
          blobs: context.remote.snapshot?.blobs ?? null,
        });
      } catch (error) {
        applied = { status: 'unknown', code: describeError(error).code };
      }
      const mapped = await mapLocalApply({ result: applied, state, planObject, context, expectedAfterDigest, remoteCommit, headForBase, operation });
      if (mapped) {
        lastPreview = null;
        state.lastResult = sanitizeLastResult({
          at: nowIso(now),
          operation,
          status: mapped.status,
          code: mapped.code,
          planRevision: planObject.revision,
          headGeneration,
          changed: { local: 0, remote: remoteMutations.length },
          replacement,
          summary: planObject.summary,
          transaction: mapped.transaction ?? null,
        });
        await writeState(state);
        return { ...mapped, operation, planRevision: planObject.revision, headGeneration, replacement };
      }
      localApplied = { status: 'applied' };
    }

    let undo = null;
    if (planObject.status === 'ready' && localActions.length > 0) {
      try {
        const record = plan.createUndoRecord({ plan: planObject });
        undo = {
          record,
          planRevision: planObject.revision,
          revision: record.recordDigest ?? digestValue(record),
          at: nowIso(now),
        };
      } catch (error) {
        return fault(operation, error, { plan: sanitizePlan(planObject), planRevision: planObject.revision });
      }
    }

    if (headForBase && headForBase.revision) state.baseRevisionId = headForBase.revision;
    state.undo = undo;
    lastPreview = null;
    state.pending = null;
    state.localTransaction = null;
    state.settings = settings;

    const result = {
      status: 'applied',
      operation,
      planRevision: planObject.revision,
      headGeneration,
      headRevision: headForBase?.revision ?? null,
      changed: { local: localActions.length, remote: remoteMutations.length },
      replacement,
      summary: planObject.summary,
      undoRevision: undo?.revision ?? null,
      transaction: localApplied.transaction ?? null,
      plan: sanitizePlan(planObject),
    };
    recordResult(state, result);
    await writeState(state);
    return result;
  }

  async function mapLocalApply({ result, state, planObject, context, expectedAfterDigest, remoteCommit, headForBase, operation }) {
    const status = result?.status;
    const transaction = transactionFromResult(result);
    const preDigest = localDigest(planObject, context.local);
    const remotePublished = remoteCommit !== null;

    if (status === 'applied' || status === 'committed') {
      let post;
      try {
        post = await captureLocal();
      } catch (error) {
        state.pending = {
          kind: remotePublished ? 'remote-committed-local-pending' : 'local-unknown',
          planRevision: planObject.revision,
          headRevision: headForBase?.revision ?? null,
          headGeneration: headForBase?.generation ?? null,
          expectedBeforeDigest: preDigest,
          expectedAfterDigest,
          reason: 'post-capture-failed',
          attemptedAt: nowIso(now),
        };
        state.localTransaction = { state: 'unknown', reason: 'post-capture-failed', restartRequired: false };
        return {
          status: 'unknown',
          code: 'local-apply-unknown',
          message: '本机应用后无法重新读取状态，结果未确认。',
          pending: state.pending,
          transaction: state.localTransaction,
        };
      }
      const afterDigest = engineDigest(scopedItems(post.items, planObject));
      if (afterDigest === expectedAfterDigest) return null;
      const reason = afterDigest === preDigest ? 'local-not-applied' : 'local-edited-during-apply';
      state.pending = {
        kind: remotePublished ? 'remote-committed-local-pending' : 'local-unknown',
        planRevision: planObject.revision,
        headRevision: headForBase?.revision ?? null,
        headGeneration: headForBase?.generation ?? null,
        expectedBeforeDigest: preDigest,
        expectedAfterDigest,
        reason,
        attemptedAt: nowIso(now),
      };
      state.localTransaction = { state: 'unknown', reason, restartRequired: false };
      return {
        status: 'unknown',
        code: 'local-apply-unknown',
        message: '本机应用结果与预期不一致，已保留待核对记录。',
        pending: state.pending,
        transaction: state.localTransaction,
      };
    }

    if (status === 'restart-pending' || status === 'activation-deferred') {
      state.pending = {
        kind: remotePublished ? 'remote-committed-local-pending' : 'local-pending',
        planRevision: planObject.revision,
        headRevision: headForBase?.revision ?? null,
        headGeneration: headForBase?.generation ?? null,
        expectedBeforeDigest: preDigest,
        expectedAfterDigest,
        reason: status,
        transaction,
        attemptedAt: nowIso(now),
      };
      state.localTransaction = transaction;
      return {
        status: 'pending',
        code: status,
        message: status === 'restart-pending'
          ? '本机写入已排队但需要重启 Desktop 后才能验证，尚未视为完成。'
          : '本机变更尚未完成激活，尚未视为完成。',
        pending: state.pending,
        transaction,
      };
    }

    if (status === 'rejected') {
      state.pending = remotePublished
        ? {
          kind: 'remote-committed-local-pending',
          planRevision: planObject.revision,
          headRevision: headForBase?.revision ?? null,
          headGeneration: headForBase?.generation ?? null,
          expectedBeforeDigest: preDigest,
          expectedAfterDigest,
          reason: result.code ?? 'rejected',
          attemptedAt: nowIso(now),
        }
        : null;
      state.localTransaction = null;
      return {
        status: remotePublished ? 'pending' : 'blocked',
        code: result.code ?? 'local-apply-rejected',
        message: remotePublished
          ? '服务器已提交新快照，但本机应用被拒绝；本机未修改，请重新预览。'
          : '本机应用被拒绝，本机未修改。',
        pending: state.pending ?? null,
        transaction: null,
      };
    }

    if (status === 'rolled-back') {
      state.pending = remotePublished
        ? {
          kind: 'remote-committed-local-pending',
          planRevision: planObject.revision,
          headRevision: headForBase?.revision ?? null,
          headGeneration: headForBase?.generation ?? null,
          expectedBeforeDigest: preDigest,
          expectedAfterDigest,
          reason: 'rolled-back',
          attemptedAt: nowIso(now),
        }
        : null;
      state.localTransaction = { state: 'confirmed', reason: 'rolled-back', restartRequired: false };
      return {
        status: remotePublished ? 'pending' : 'blocked',
        code: 'local-apply-rolled-back',
        message: '本机应用已回滚到之前可用的配置；本机未保留本次变更。',
        pending: state.pending ?? null,
        transaction: state.localTransaction,
      };
    }

    let post = null;
    try {
      post = await captureLocal();
    } catch {
      post = null;
    }
    if (post) {
      const afterDigest = engineDigest(scopedItems(post.items, planObject));
      if (afterDigest === expectedAfterDigest) {
        state.pending = null;
        state.localTransaction = null;
        return null;
      }
      if (afterDigest !== preDigest) {
        state.pending = {
          kind: remotePublished ? 'remote-committed-local-pending' : 'local-unknown',
          planRevision: planObject.revision,
          headRevision: headForBase?.revision ?? null,
          headGeneration: headForBase?.generation ?? null,
          expectedBeforeDigest: preDigest,
          expectedAfterDigest,
          reason: 'local-edited-during-apply',
          attemptedAt: nowIso(now),
        };
        state.localTransaction = { state: 'unknown', reason: 'local-edited-during-apply', restartRequired: false };
        return {
          status: 'unknown',
          code: 'local-apply-unknown',
          message: '本机在应用过程中又发生变化，结果未确认。',
          pending: state.pending,
          transaction: state.localTransaction,
        };
      }
    }
    state.pending = {
      kind: remotePublished ? 'remote-committed-local-pending' : 'local-unknown',
      planRevision: planObject.revision,
      headRevision: headForBase?.revision ?? null,
      headGeneration: headForBase?.generation ?? null,
      expectedBeforeDigest: preDigest,
      expectedAfterDigest,
      reason: result?.code ?? 'apply-outcome-unknown',
      attemptedAt: nowIso(now),
    };
    state.localTransaction = { state: 'unknown', reason: result?.code ?? 'apply-outcome-unknown', restartRequired: false };
    return {
      status: 'unknown',
      code: 'local-apply-unknown',
      message: '本机应用结果无法确认，已保留待核对记录；服务器快照可能已提交。',
      pending: state.pending,
      transaction: state.localTransaction,
    };
  }

  async function reconcilePublish({ published, attemptedRevisionId, context }) {
    const status = published?.status;
    const revisionId = published?.revisionId ?? attemptedRevisionId;
    if (status === 'applied' || status === 'unchanged') {
      let head = published.head ?? null;
      let validator = published.etag ?? (published.head ? undefined : null);
      if (!head) {
        try {
          const current = await store.readHead();
          if (current.invalid) return { status: 'failed', error: new SyncError('head-invalid', '服务器同步指针在提交后变为无效。') };
          head = current.head;
          validator = current.validator !== undefined ? current.validator : current.etag;
        } catch (error) {
          return { status: 'unknown', reason: 'head-read-failed' };
        }
      }
      try {
        await store.readRevision(revisionId);
      } catch (error) {
        return { status: 'unknown', reason: 'revision-verification-failed' };
      }
      return { status: 'committed', head, validator, revisionId, recovery: published.recovery ?? null };
    }
    if (status === 'conflict') {
      return { status: 'conflict-remote', head: published.head ?? null };
    }
    if (status !== 'unknown') {
      return { status: 'failed', error: describeError(new SyncError('remote-data-invalid', '服务器写入返回未知状态。')) };
    }

    let current;
    try {
      current = await store.readHead();
    } catch (error) {
      return { status: 'unknown', reason: 'reconcile-read-failed' };
    }
    if (current.invalid) {
      return { status: 'failed', error: new SyncError('head-invalid', '服务器同步指针在提交后变为无效。') };
    }
    if (current.head?.revision === revisionId) {
      try {
        await store.readRevision(revisionId);
      } catch (error) {
        return { status: 'unknown', reason: 'revision-verification-failed' };
      }
      return { status: 'committed', head: current.head, validator: current.validator !== undefined ? current.validator : current.etag, revisionId, recovery: 'head-verified' };
    }
    const currentValidator = current.validator !== undefined ? current.validator : current.etag;
    if (currentValidator === context.remote.validator) {
      return { status: 'unknown', reason: 'head-unchanged' };
    }
    return { status: 'unknown', reason: 'remote-superseded', head: current.head };
  }

  async function syncNow(options = {}) {
    const previewed = await preview(options);
    if (previewed.status === 'blocked' || previewed.status === 'conflict' || previewed.status === 'stale-preview') {
      return {...previewed, operation: 'sync'};
    }
    if (previewed.status === 'noop') return {...previewed, operation: 'sync'};
    const applied = await apply({
      revision: previewed.observation.planRevision,
      choices: options.choices,
      seed: options.seed,
    });
    return { ...applied, operation: 'sync' };
  }

  let autoTail = Promise.resolve();

  async function automaticTick(options = {}) {
    const work = autoTail.then(async () => {
      const state = await readState();
      const settings = normalizeSettings(state.settings);
      if (!settings.follow || settings.intervalMinutes === 0) {
        return { status: 'noop', operation: 'auto', code: 'schedule-disabled', changed: { local: 0, remote: 0 } };
      }
      const previewed = await preview({
        mode: settings.mode,
        categories: options.categories ?? settings.categories,
        choices: [],
        firstJoinAuthority: 'server',
      });
      const note = async (result) => {
        if (['noop', 'blocked', 'conflict', 'stale-preview', 'unknown'].includes(result.status)) {
          recordResult(state, {
            operation: 'auto',
            status: result.status,
            code: result.code ?? null,
            planRevision: result.observation?.planRevision ?? result.planRevision ?? null,
            summary: result.plan?.summary ?? null,
            changed: result.changed ?? { local: 0, remote: 0 },
          });
          await writeState(state);
        }
        return { ...result, operation: 'auto' };
      };
      if (previewed.status !== 'ready') return note(previewed);
      if (previewed.confirmation?.required) {
        return note({
          status: 'blocked',
          operation: 'auto',
          code: 'confirmation-required',
          message: '首次加入或首次发布需要用户确认，自动同步不会代替确认。',
          confirmation: previewed.confirmation,
          plan: previewed.plan,
          observation: previewed.observation,
        });
      }
      const applied = await apply({
        revision: previewed.observation.planRevision,
        choices: [],
        seed: false,
      });
      if (applied.status !== 'applied') return note(applied);
      return { ...applied, operation: 'auto' };
    });
    autoTail = work.then(() => undefined, () => undefined);
    return work;
  }

  async function followOnce(options = {}) {
    return exclusive(async () => {
      const state = await readState();
      try {
        const settings = normalizeSettings(state.settings);
        const categories = options.categories ?? settings.categories;
        const prepared = await prepare({
          mode: 'follow-server',
          categories: normalizeCategories(categories),
          choices: [],
          firstJoinAuthority: 'server',
          state,
        });
        if (prepared.blocked) return { ...prepared.blocked, operation: 'follow' };
        const planObject = prepared.plan;
        if (planObject.status === 'blocked') return blockedFromPlan('follow', planObject, prepared);
        if (planObject.status === 'conflict') {
          return {
            status: 'conflict',
            operation: 'follow',
            code: 'unresolved-conflict',
            plan: sanitizePlan(planObject),
            conflicts: planObject.conflicts,
            planRevision: planObject.revision,
          };
        }
        if (planObject.status === 'noop') {
          if (prepared.remote.head) state.baseRevisionId = prepared.remote.head.revision;
          const result = {
            status: 'noop',
            operation: 'follow',
            planRevision: planObject.revision,
            headGeneration: headGenerationOf(prepared.remote.headRead),
            changed: { local: 0, remote: 0 },
            summary: planObject.summary,
          };
          recordResult(state, result);
          await writeState(state);
          return result;
        }
        const confirmation = confirmationOf(planObject);
        if (confirmation.required) {
          const observation = observationOf({
            planObject,
            context: prepared,
            mode: 'follow-server',
            categories: normalizeCategories(categories),
            choices: [],
            authority: 'server',
            state,
          });
          lastPreview = observation;
          await writeState(state);
          return {
            status: 'blocked',
            operation: 'follow',
            code: 'confirmation-required',
            message: '首次跟随服务器需要先在预览中确认。',
            confirmation,
            plan: sanitizePlan(planObject),
            planRevision: planObject.revision,
            observation: sanitizeObservation(observation),
          };
        }
        if (planObject.items.some((entry) => REMOTE_MUTATING.has(entry.action))) {
          return {
            status: 'blocked',
            operation: 'follow',
            code: 'follower-must-not-publish',
            message: '跟随服务器模式不得上传快照，已拒绝。',
            planRevision: planObject.revision,
          };
        }
        const before = await prepare({ mode: 'follow-server', categories: normalizeCategories(categories), choices: [], firstJoinAuthority: 'server', state });
        if (before.blocked) return { ...before.blocked, operation: 'follow' };
        const recheck = observationMatches(
          observationOf({ planObject, context: prepared, mode: 'follow-server', categories: normalizeCategories(categories), choices: [], authority: 'server', state }),
          before,
          before.plan,
        );
        if (!recheck.ok || before.plan.revision !== planObject.revision) {
          return staleResult('follow', recheck.code ?? 'plan-changed');
        }
        return await executePlan({
          operation: 'follow',
          state,
          settings,
          planObject: before.plan,
          context: before,
          saved: null,
          passphrase: before.passphrase,
        });
      } catch (error) {
        return fault('follow', error);
      }
    });
  }

  async function resumeFollow(options = {}) {
    return exclusive(async () => {
      const state = await readState();
      try {
        const requested = Array.isArray(options.keys)
          ? options.keys
          : typeof options.key === 'string' ? [options.key] : [];
        if (requested.length === 0 || requested.some((key) => typeof key !== 'string' || key.length === 0)) {
          return { status: 'blocked', operation: 'resumeFollow', code: 'invalid-override', message: '请提供要重新跟随的本机覆盖项 ID。' };
        }
        const settings = normalizeSettings(state.settings);
        const categories = options.categories ?? settings.categories;
        const prepared = await prepare({
          mode: normalizeMode(options.mode ?? settings.mode),
          categories: normalizeCategories(categories),
          choices: [],
          firstJoinAuthority: 'server',
          state,
        });
        if (prepared.blocked) return { ...prepared.blocked, operation: 'resumeFollow' };
        const detected = new Set((prepared.overrides ?? []).map((entry) => entry.key));
        const unknown = requested.filter((key) => !detected.has(key));
        if (unknown.length > 0) {
          return {
            status: 'blocked',
            operation: 'resumeFollow',
            code: 'unknown-local-override',
            message: '这些项不是当前可重新跟随的本机覆盖项。',
            keys: unknown,
            localOverrides: prepared.overrides,
          };
        }
        const keys = [...new Set(requested)];
        state.resumeFollow = {
          keys,
          at: nowIso(now),
          headRevision: prepared.remote.head?.revision ?? null,
        };
        lastPreview = null;
        await writeState(state);
        return {
          status: 'noop',
          operation: 'resumeFollow',
          code: 'resume-follow-queued',
          released: keys,
          headGeneration: headGenerationOf(prepared.remote.headRead),
          localOverrides: (prepared.overrides ?? []).filter((entry) => !keys.includes(entry.key)),
        };
      } catch (error) {
        return fault('resumeFollow', error);
      }
    });
  }

  async function undo(options = {}) {
    return exclusive(async () => {
      const state = await readState();
      try {
        const record = state.undo;
        if (!record) return { status: 'blocked', operation: 'undo', code: 'no-undo', message: '没有可撤销的本机同步。' };
        if (options.revision !== undefined && options.revision !== record.revision && options.revision !== record.planRevision) {
          return { status: 'blocked', operation: 'undo', code: 'stale-undo', message: '撤销记录已过期，请重新预览。' };
        }
        const local = await captureLocal();
        if (!local.absentKeys && local.omissions.length > 0) {
          return {
            status: 'blocked',
            operation: 'undo',
            code: 'undo-unverified',
            message: '无法完整读取本机状态，不能确认撤销目标的缺席状态，已拒绝撤销。',
            omissions: local.omissions.map((entry) => ({ category: entry.category ?? null, reason: entry.reason ?? null })),
          };
        }
        const current = undoCurrent(local, record.record);
        let undoResult;
        try {
          undoResult = plan.undoPlan({ record: record.record, current });
        } catch (error) {
          return fault('undo', error);
        }
        if (undoResult.status === 'blocked') {
          return {
            status: 'blocked',
            operation: 'undo',
            code: undoResult.reason ?? 'undo-blocked',
            message: '受影响的项在本机又有新编辑，已拒绝撤销以免覆盖。',
            keys: undoResult.keys,
          };
        }
        if (undoResult.status === 'noop' || undoResult.actions.length === 0) {
          state.undo = null;
          const result = { status: 'undone', operation: 'undo', code: 'noop', undoRevision: record.revision };
          recordResult(state, result);
          await writeState(state);
          return result;
        }
        const beforeDigest = typeof desktop.localDigest === 'function'
          ? await desktop.localDigest()
          : plan.stateDigest(local.items, { categories: null });
        let applied;
        try {
          applied = await desktop.apply({
            planRevision: record.planRevision,
            expectedLocalDigest: beforeDigest,
            dshVersion: local.dshVersion,
            actions: undoResult.actions,
            retain: [],
          });
        } catch (error) {
          applied = { status: 'unknown', code: describeError(error).code };
        }
        if (applied.status === 'applied' || applied.status === 'committed') {
          state.undo = null;
          state.localTransaction = null;
          const result = { status: 'undone', operation: 'undo', undoRevision: record.revision, changed: { local: undoResult.actions.length } };
          recordResult(state, result);
          await writeState(state);
          return result;
        }
        if (applied.status === 'restart-pending' || applied.status === 'activation-deferred') {
          const transaction = transactionFromResult(applied);
          state.localTransaction = transaction;
          state.pending = {
            kind: 'undo-pending',
            planRevision: record.planRevision,
            reason: applied.status,
            transaction,
            attemptedAt: nowIso(now),
          };
          await writeState(state);
          return {
            status: 'pending',
            operation: 'undo',
            code: applied.status,
            message: '撤销已排队但尚未验证，未视为完成。',
            transaction,
          };
        }
        if (applied.status === 'rejected' || applied.status === 'rolled-back') {
          return {
            status: 'blocked',
            operation: 'undo',
            code: applied.code ?? applied.status,
            message: '撤销未能安全应用，本机保持原状。',
            transaction: applied.status === 'rolled-back' ? { state: 'confirmed', reason: 'rolled-back', restartRequired: false } : null,
          };
        }
        return {
          status: 'unknown',
          operation: 'undo',
          code: 'undo-outcome-unknown',
          message: '撤销结果无法确认，请重新预览。',
        };
      } catch (error) {
        return fault('undo', error);
      }
    });
  }

  async function restore(options = {}) {
    return exclusive(async () => {
      const state = await readState();
      try {
        const saved = lastPreview;
        if (!saved) return staleResult('restore', 'preview-missing');
        if (options.expectedHeadGeneration !== undefined && options.expectedHeadGeneration !== saved.headGeneration) {
          return staleResult('restore', 'head-generation-mismatch');
        }
        if (options.confirmationTag !== undefined && options.confirmationTag !== saved.confirmationTag) {
          return staleResult('restore', 'confirmation-tag-mismatch');
        }
        if (options.expectedHeadGeneration === undefined || options.confirmationTag === undefined) {
          return staleResult('restore', 'confirmation-missing');
        }
        const settings = normalizeSettings(state.settings);
        const categories = saved.categories ?? settings.categories;
        const prepared = await prepare({ mode: 'follow-server', categories, choices: [], firstJoinAuthority: 'server', state });
        if (prepared.blocked) return { ...prepared.blocked, operation: 'restore' };
        const match = observationMatches(saved, prepared, prepared.plan, { checkPlan: false });
        if (!match.ok) {
          lastPreview = null;
          return staleResult('restore', match.code);
        }
        const planObject = buildPlanObject({
          mode: 'follow-server',
          categories,
          choices: [],
          firstJoinAuthority: 'server',
          local: prepared.local,
          remote: prepared.remote,
          base: prepared.base,
          peer: prepared.peer,
        });
        if (planObject.status === 'blocked') return blockedFromPlan('restore', planObject, prepared);
        if (planObject.status === 'noop') {
          if (prepared.remote.head) state.baseRevisionId = prepared.remote.head.revision;
          lastPreview = null;
          await writeState(state);
          return { status: 'noop', operation: 'restore', planRevision: planObject.revision, changed: { local: 0, remote: 0 } };
        }
        if (planObject.items.some((entry) => REMOTE_MUTATING.has(entry.action))) {
          return {
            status: 'blocked',
            operation: 'restore',
            code: 'follower-must-not-publish',
            message: '从服务器恢复不得上传快照，已拒绝。',
            planRevision: planObject.revision,
          };
        }
        const recheck = await prepare({ mode: 'follow-server', categories, choices: [], firstJoinAuthority: 'server', state });
        if (recheck.blocked) return { ...recheck.blocked, operation: 'restore' };
        const recheckMatch = observationMatches(saved, recheck, planObject, { checkPlan: false });
        if (!recheckMatch.ok || recheck.plan.revision !== planObject.revision) {
          return staleResult('restore', recheckMatch.code ?? 'plan-changed');
        }
        const localActions = localActionsOf(planObject);
        const replacement = replacementOf(planObject, localActions);
        const expectedAfter = expectedLocalAfter(planObject, recheck.local);
        const restoreLocalDigest = typeof desktop.localDigest === 'function'
          ? await desktop.localDigest()
          : localDigest(planObject, recheck.local);
        let applied;
        try {
          applied = await desktop.apply({
            planRevision: planObject.revision,
            expectedLocalDigest: restoreLocalDigest,
            dshVersion: recheck.local.dshVersion,
            actions: localActions.map(({ previousLocal, ...action }) => action),
            retain: localActions.filter((action) => action.previousLocal !== null).map((action) => action.previousLocal),
            blobs: recheck.remote.snapshot?.blobs ?? null,
          });
        } catch (error) {
          applied = { status: 'unknown', code: describeError(error).code };
        }
        if (!(applied.status === 'applied' || applied.status === 'committed')) {
          if (applied.status === 'restart-pending' || applied.status === 'activation-deferred') {
            const transaction = transactionFromResult(applied);
            state.localTransaction = transaction;
            state.pending = {
              kind: 'restore-pending',
              planRevision: planObject.revision,
              headRevision: recheck.remote.head?.revision ?? null,
              headGeneration: recheck.remote.head?.generation ?? null,
              reason: applied.status,
              transaction,
              attemptedAt: nowIso(now),
            };
            await writeState(state);
            return { status: 'pending', operation: 'restore', code: applied.status, transaction, replacement };
          }
          const mapped = await mapLocalApply({
            result: applied,
            state,
            planObject,
            context: recheck,
            expectedAfterDigest: expectedAfter,
            remoteCommit: null,
            headForBase: recheck.remote.head,
            operation: 'restore',
          });
          await writeState(state);
          return mapped ? { ...mapped, operation: 'restore', replacement } : {
            status: 'unknown',
            operation: 'restore',
            code: 'restore-outcome-unknown',
            replacement,
          };
        }
        const record = plan.createUndoRecord({ plan: planObject });
        const restoreRecord = {
          record,
          planRevision: planObject.revision,
          revision: record.recordDigest ?? digestValue(record),
          at: nowIso(now),
        };
        state.restoreUndo = restoreRecord;
        if (recheck.remote.head) state.baseRevisionId = recheck.remote.head.revision;
        lastPreview = null;
        state.pending = null;
        state.localTransaction = null;
        const result = {
          status: 'restored',
          operation: 'restore',
          planRevision: planObject.revision,
          headGeneration: headGenerationOf(recheck.remote.headRead),
          revision: recheck.remote.head?.revision ?? null,
          replacement,
          undoRevision: restoreRecord.revision,
          restoreRevision: restoreRecord.revision,
        };
        recordResult(state, result);
        await writeState(state);
        return result;
      } catch (error) {
        return fault('restore', error);
      }
    });
  }

  async function restoreUndo(options = {}) {
    return exclusive(async () => {
      const state = await readState();
      try {
        const entry = state.restoreUndo;
        if (!entry) {
          return { status: 'blocked', operation: 'restoreUndo', code: 'no-restore-undo', message: '没有可撤销的服务器恢复。' };
        }
        if (options.restoreRevision !== undefined
          && options.restoreRevision !== entry.revision
          && options.restoreRevision !== entry.planRevision) {
          return { status: 'blocked', operation: 'restoreUndo', code: 'stale-undo', message: '恢复撤销记录已过期。' };
        }
        const local = await captureLocal();
        if (!local.absentKeys && local.omissions.length > 0) {
          return {
            status: 'blocked',
            operation: 'restoreUndo',
            code: 'undo-unverified',
            message: '无法完整读取本机状态，已拒绝撤销恢复。',
          };
        }
        const current = undoCurrent(local, entry.record);
        let undoResult;
        try {
          undoResult = plan.undoPlan({ record: entry.record, current });
        } catch (error) {
          return fault('restoreUndo', error);
        }
        if (undoResult.status === 'blocked') {
          return {
            status: 'blocked',
            operation: 'restoreUndo',
            code: undoResult.reason ?? 'undo-blocked',
            message: '受影响的项本机又有新编辑，已拒绝撤销恢复。',
            keys: undoResult.keys,
          };
        }
        if (undoResult.status === 'noop' || undoResult.actions.length === 0) {
          state.restoreUndo = null;
          const result = { status: 'undone', operation: 'restoreUndo', code: 'noop' };
          recordResult(state, result);
          await writeState(state);
          return result;
        }
        const beforeDigest = typeof desktop.localDigest === 'function'
          ? await desktop.localDigest()
          : plan.stateDigest(local.items, { categories: null });
        let applied;
        try {
          applied = await desktop.apply({
            planRevision: entry.planRevision,
            expectedLocalDigest: beforeDigest,
            dshVersion: local.dshVersion,
            actions: undoResult.actions,
            retain: [],
          });
        } catch (error) {
          applied = { status: 'unknown', code: describeError(error).code };
        }
        if (applied.status === 'applied' || applied.status === 'committed') {
          state.restoreUndo = null;
          const result = { status: 'undone', operation: 'restoreUndo', changed: { local: undoResult.actions.length } };
          recordResult(state, result);
          await writeState(state);
          return result;
        }
        if (applied.status === 'restart-pending' || applied.status === 'activation-deferred') {
          const transaction = transactionFromResult(applied);
          state.localTransaction = transaction;
          await writeState(state);
          return { status: 'pending', operation: 'restoreUndo', code: applied.status, transaction };
        }
        if (applied.status === 'rejected' || applied.status === 'rolled-back') {
          return { status: 'blocked', operation: 'restoreUndo', code: applied.code ?? applied.status, message: '撤销恢复未能安全应用。' };
        }
        return { status: 'unknown', operation: 'restoreUndo', code: 'undo-outcome-unknown' };
      } catch (error) {
        return fault('restoreUndo', error);
      }
    });
  }

  async function repairRemote(options = {}) {
    return exclusive(async () => {
      const state = await readState();
      try {
        const headRead = await store.readHead();
        if (!headRead.invalid) {
          return { status: 'blocked', operation: 'repairRemote', code: 'head-valid', message: '服务器同步指针正常，不允许执行上传修复。' };
        }
        const tag = invalidHeadTag({ vaultId, headRead });
        const generation = headGenerationOf(headRead);
        if (options.confirmationTag !== tag) {
          return staleResult('repairRemote', 'confirmation-tag-mismatch', {
            expectedHeadGeneration: generation,
            confirmationTag: tag,
          });
        }
        if (options.expectedHeadGeneration !== undefined && options.expectedHeadGeneration !== generation) {
          return staleResult('repairRemote', 'head-generation-mismatch', {
            expectedHeadGeneration: generation,
            confirmationTag: tag,
          });
        }
        if (!state.baseRevisionId) {
          return {
            status: 'blocked',
            operation: 'repairRemote',
            code: 'no-valid-revision',
            message: '没有可用的有效修订，无法建立新的同步指针。',
          };
        }
        let listed;
        try {
          listed = await peers.list();
        } catch (error) {
          return fault('repairRemote', error);
        }
        const rejected = (listed?.rejected ?? []).filter((entry) => state.pairedDeviceIds.includes(entry.deviceId));
        if (rejected.some((entry) => entry.reason === 'invalid-mac')) {
          return { status: 'blocked', operation: 'repairRemote', code: 'passphrase', message: '口令无法验证设备记录，拒绝上传修复。' };
        }
        if (rejected.length > 0) {
          return { status: 'blocked', operation: 'repairRemote', code: 'peer-untrusted', message: '设备记录无法认证，拒绝上传修复。' };
        }
        await store.readRevision(state.baseRevisionId);
        const newHead = {
          format: 'dshsync.head/1',
          generation: randomUUID(),
          revision: state.baseRevisionId,
          parent: null,
          deviceId,
          createdAt: nowIso(now),
        };
        const result = await store.repairHead({ invalid: headRead.invalid, newHead });
        state.baseRevisionId = newHead.revision;
        lastPreview = null;
        const repaired = {
          status: 'repaired',
          operation: 'repairRemote',
          code: null,
          quarantineId: result.quarantinedId ?? null,
          headGeneration: newHead.generation,
          revision: newHead.revision,
        };
        recordResult(state, repaired);
        await writeState(state);
        return repaired;
      } catch (error) {
        return fault('repairRemote', error);
      }
    });
  }

  async function recover() {
    return exclusive(async () => {
      const state = await readState();
      try {
        if (typeof desktop.recover === 'function') {
          const recovered = await desktop.recover();
          if (recovered && ['pending', 'unknown', 'restart-pending', 'undo-pending'].includes(recovered.status)) {
            return {
              status: recovered.status === 'unknown' ? 'unknown' : 'pending',
              operation: 'recover',
              code: 'desktop-recovery-pending',
              transaction: recovered.transaction ?? { state: 'pending', reason: recovered.code ?? null, restartRequired: false },
              detail: recovered,
            };
          }
        }
        if (state.localTransaction?.state === 'pending') {
          return { status: 'pending', operation: 'recover', code: 'local-transaction-pending', transaction: state.localTransaction };
        }
        const pending = state.pending;
        if (!pending) {
          return { status: 'noop', operation: 'recover', code: 'nothing-to-recover', transaction: { state: 'confirmed', reason: null, restartRequired: false } };
        }
        if (pending.kind === 'remote-unknown') {
          const headRead = await store.readHead();
          if (headRead.invalid) {
            return { status: 'blocked', operation: 'recover', code: 'head-invalid', pending };
          }
          const generation = headGenerationOf(headRead);
          if (headRead.head?.revision === pending.attemptedRevisionId) {
            try {
              await store.readRevision(pending.attemptedRevisionId);
            } catch {
              return { status: 'unknown', operation: 'recover', code: 'verification-failed', pending };
            }
            state.pending = {
              ...pending,
              kind: 'remote-committed-local-pending',
              headRevision: headRead.head.revision,
              headGeneration: generation,
              reason: 'verified-applied',
            };
            await writeState(state);
            return { status: 'pending', operation: 'recover', code: 'remote-committed', reconciled: 'applied', pending: state.pending };
          }
          const validator = headRead.revisionToken ?? headRead.validator ?? headRead.etag;
    if (typeof validator === 'string' && validator.startsWith('W/')) {
      throw new SyncError('weak-etag', '服务器只提供了无法绑定内容的弱 ETag，已停止同步。', { validator });
    }
          if (validator === pending.headBeforeValidator || generation === pending.headBeforeGeneration) {
            state.pending = null;
            lastPreview = null;
            await writeState(state);
            return { status: 'noop', operation: 'recover', code: 'write-not-applied', reconciled: 'not-applied' };
          }
          state.pending = null;
          lastPreview = null;
          await writeState(state);
          return { status: 'stale-preview', operation: 'recover', code: 'remote-superseded', reconciled: 'superseded' };
        }

        if (pending.kind === 'remote-committed-local-pending' || pending.kind === 'local-pending'
          || pending.kind === 'local-unknown' || pending.kind === 'restore-pending' || pending.kind === 'undo-pending') {
          const local = await captureLocal();
          const currentDigest = plan.stateDigest(local.items, { categories: null });
          const affected = pending.expectedAfterDigest !== undefined || pending.expectedBeforeDigest !== undefined;
          if (affected) {
            const afterMatch = pending.expectedAfterDigest !== undefined && currentDigest === pending.expectedAfterDigest;
            const beforeMatch = pending.expectedBeforeDigest !== undefined && currentDigest === pending.expectedBeforeDigest;
            if (afterMatch) {
              if (pending.headRevision) state.baseRevisionId = pending.headRevision;
              state.pending = null;
              state.localTransaction = null;
              lastPreview = null;
              const result = {
                status: 'applied',
                operation: 'recover',
                code: 'local-verified-applied',
                recovered: true,
                headGeneration: pending.headGeneration ?? null,
                changed: null,
              };
              recordResult(state, result);
              await writeState(state);
              return result;
            }
            if (beforeMatch) {
              state.localTransaction = null;
              await writeState(state);
              return { status: 'pending', operation: 'recover', code: 'local-not-applied', reconciled: 'not-applied', pending: state.pending };
            }
          }
          state.localTransaction = null;
          state.pending = null;
          lastPreview = null;
          await writeState(state);
          return { status: 'blocked', operation: 'recover', code: 'local-changed-after-failure', message: '本机在失败后又发生变化，请重新预览后再同步。' };
        }

        state.pending = null;
        await writeState(state);
        return { status: 'noop', operation: 'recover', code: 'pending-cleared' };
      } catch (error) {
        return fault('recover', error);
      }
    });
  }

  async function status() {
    const state = await readState();
    const settings = normalizeSettings(state.settings);
    const result = {
      vaultId,
      deviceId,
      connected: false,
      paired: false,
      mode: settings.mode,
      follow: { enabled: settings.follow, intervalMinutes: settings.intervalMinutes },
      devices: [],
      upgradeFirst: true,
      version: { local: dshVersion, remote: null, comparison: null, equal: false, lowerDevice: null },
      remote: { valid: true, headGeneration: null, invalid: null },
      transaction: transactionStateOf(state),
      lastResult: state.lastResult,
      undoAvailable: state.undo !== null,
      undoRevision: state.undo?.revision ?? null,
      restoreAvailable: state.restoreUndo !== null,
      restoreRevision: state.restoreUndo?.revision ?? null,
      localOverrides: lastOverrides,
      writeStrategy: store.writeStrategy ?? null,
      baseRevisionId: state.baseRevisionId ?? null,
      code: null,
    };

    try {
      const connection = await store.verifyConnection();
      result.connected = connection.ok === true;
      if (!connection.ok) result.code = describeError({ code: connection.error?.code ?? 'NETWORK' }).code;
    } catch (error) {
      result.code = describeError(error).code;
    }

    try {
      const headRead = await store.readHead();
      if (headRead.invalid) {
        result.remote = {
          valid: false,
          headGeneration: headGenerationOf(headRead),
          invalid: { reason: headRead.invalid.reason, confirmationTag: invalidHeadTag({ vaultId, headRead }) },
        };
      } else {
        result.remote = { valid: true, headGeneration: headGenerationOf(headRead), invalid: null };
        if (headRead.head && !state.pairedDeviceIds.includes(headRead.head.deviceId)) {
          result.remote.valid = false;
          result.remote.reason = 'head-device-untrusted';
        }
      }
    } catch (error) {
      result.remote = { valid: false, headGeneration: null, invalid: null, code: describeError(error).code };
    }

    if (state.undo && state.baseRevisionId) {
      try {
        const passphrase = await resolvePassphrase();
        const remote = await readRemote(passphrase);
        if (!remote.invalid) {
          const local = await captureLocal();
          lastOverrides = detectLocalOverrides(state, local, remote);
        }
      } catch {
        // Status remains readable without a passphrase; override listing is best effort.
      }
    }

    try {
      const listed = await peers.list();
      const rejected = (listed?.rejected ?? []).filter((entry) => state.pairedDeviceIds.includes(entry.deviceId));
      if (rejected.some((entry) => entry.reason === 'invalid-mac')) result.code = 'passphrase';
      const trusted = (listed?.records ?? []).filter((entry) => entry.trusted === true);
      const rows = [];
      for (const id of state.pairedDeviceIds) {
        if (id === deviceId) {
          rows.push({
            id,
            name: null,
            version: dshVersion,
            current: true,
            upgradeRequired: false,
            trusted: true,
          });
          continue;
        }
        const entry = trusted.find((candidate) => candidate.record?.deviceId === id);
        const version = entry?.record?.dshVersion;
        rows.push({
          id,
          name: entry?.record?.displayName ?? null,
          version: typeof version === 'string' ? version : null,
          current: false,
          upgradeRequired: typeof version !== 'string' || !sameVersionIdentity(version, dshVersion),
          trusted: entry !== undefined,
        });
      }
      result.devices = rows;
      const peerVersions = rows.filter((row) => row.id !== deviceId && typeof row.version === 'string').map((row) => row.version);
      result.paired = peerVersions.length === state.pairedDeviceIds.filter((id) => id !== deviceId).length
        && state.pairedDeviceIds.length > 1;
      if (peerVersions.length > 0) {
        const unique = new Set(peerVersions.map((version) => identityOrNull(version)));
        const remote = unique.size === 1 ? peerVersions[0] : null;
        let comparison = null;
        if (remote !== null && typeof plan.compareDshVersions === 'function') {
          try {
            comparison = plan.compareDshVersions(dshVersion, remote);
          } catch {
            comparison = null;
          }
        }
        const equal = remote !== null && sameVersionIdentity(dshVersion, remote);
        result.version = {
          local: dshVersion,
          remote,
          comparison,
          equal,
          lowerDevice: equal || comparison === null ? null : comparison < 0 ? 'local' : 'remote',
        };
        result.upgradeFirst = !equal;
      } else {
        result.upgradeFirst = state.pairedDeviceIds.length > 1;
      }
    } catch (error) {
      if (result.code === null) result.code = describeError(error).code;
    }

    return result;
  }

  function identityOrNull(version) {
    try {
      return planIdentity(version);
    } catch {
      return null;
    }
  }

  function sameVersionIdentity(left, right) {
    const leftIdentity = identityOrNull(left);
    const rightIdentity = identityOrNull(right);
    return leftIdentity !== null && rightIdentity !== null && leftIdentity === rightIdentity;
  }

  function transactionStateOf(state) {
    if (state.localTransaction) return state.localTransaction;
    if (state.pending) {
      if (state.pending.kind === 'remote-unknown' || state.pending.kind === 'local-unknown') {
        return { state: 'unknown', reason: state.pending.reason ?? null, restartRequired: false };
      }
      return { state: 'pending', reason: state.pending.reason ?? state.pending.kind, restartRequired: false };
    }
    return { state: 'confirmed', reason: null, restartRequired: false };
  }

  async function devices() {
    const current = await status();
    return { devices: current.devices, paired: current.paired, version: current.version, upgradeFirst: current.upgradeFirst };
  }

  async function configure(patch = {}) {
    return exclusive(async () => {
      const state = await readState();
      const settings = applySettingsPatch(state.settings, patch);
      state.settings = settings;
      lastPreview = null;
      await writeState(state);
      const interval = settings.follow && settings.intervalMinutes > 0 ? settings.intervalMinutes : 0;
      return {
        settings,
        mode: settings.mode,
        follow: { enabled: settings.follow, intervalMinutes: settings.intervalMinutes },
        nextPollAt: interval > 0 ? new Date(now().getTime() + interval * 60_000).toISOString() : null,
      };
    });
  }

  async function follow(options = {}) {
    return exclusive(async () => {
      const state = await readState();
      const patch = {};
      if (options.enabled !== undefined) patch.follow = Boolean(options.enabled);
      if (options.intervalMinutes !== undefined) patch.intervalMinutes = options.intervalMinutes;
      const settings = applySettingsPatch(state.settings, patch);
      state.settings = settings;
      lastPreview = null;
      await writeState(state);
      const minutes = settings.follow ? settings.intervalMinutes : 0;
      return {
        enabled: settings.follow && minutes > 0,
        intervalMinutes: minutes,
        nextPollAt: settings.follow && minutes > 0 ? new Date(now().getTime() + minutes * 60_000).toISOString() : null,
        mode: settings.mode,
      };
    });
  }

  async function clearLastResult() {
    return exclusive(async () => {
      const state = await readState();
      state.lastResult = null;
      await writeState(state);
      return { status: 'noop', operation: 'clearLastResult', cleared: true };
    });
  }

  async function setIdentity({ pairedDeviceIds, vaultId: nextVaultId } = {}) {
    return exclusive(async () => {
      const state = await readState();
      if (Array.isArray(pairedDeviceIds)) {
        state.pairedDeviceIds = [...new Set(pairedDeviceIds)];
      }
      if (typeof nextVaultId === 'string' && nextVaultId.length > 0) state.vaultId = nextVaultId;
      await writeState(state);
      return state;
    });
  }

  return {
    preview,
    apply,
    sync: apply,
    syncNow,
    followOnce,
    automaticTick,
    autoSyncTick: automaticTick,
    follow,
    configure,
    undo,
    resumeFollow,
    restore,
    restoreUndo,
    repairRemote,
    recover,
    status,
    devices,
    clearLastResult,
    setIdentity,
    peerRecordVersion,
  };
}
