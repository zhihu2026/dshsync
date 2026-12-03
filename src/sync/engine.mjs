import { randomUUID } from 'node:crypto';
import { logicalPathKey } from '../snapshot/canonical.mjs';
import { describeError, SyncError } from './errors.mjs';
import {
  applySettingsPatch,
  normalizeCategories,
  normalizeMode,
  normalizeSettings,
  DEFAULT_SETTINGS,
} from './settings.mjs';
import { createInitialState, normalizeState, withStateExclusive } from './state.mjs';
import {
  OMISSION_SUBJECT,
  isKnownOmissionSubject,
  normalizeOmissions,
  omissionCovers,
  publicScope,
} from './omissions.mjs';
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
    || typeof plan.createUndoRecord !== 'function' || typeof plan.undoPlan !== 'function'
    || (store?.formatVersion === 2 && (typeof plan.digestOf !== 'function' || typeof plan.sameItem !== 'function'))) {
    throw new SyncError('invalid-config', 'plan port must expose buildPlan, stateDigest, createUndoRecord and undoPlan');
  }
  for (const method of ['readHead', 'readRevision', 'publish', 'repairHead', 'verifyConnection']) {
    requireFunction(store?.[method], `store.${method}`);
  }
  if (store.formatVersion !== 2) {
    requireFunction(peers?.list, 'peers.list');
    requireFunction(peers?.register, 'peers.register');
  }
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

function confirmationOf(plan, migration = null) {
  if (plan.mode === 'follow-server' && plan.firstJoin === true && plan.digests?.remote === null) {
    return {
      required: false,
      reasons: [],
      kind: 'waiting-for-initial-snapshot',
      firstJoin: true,
      needsInitialPublication: false,
      seedRequired: false,
      firstPullConfirmationRequired: false,
      requiredInput: null,
      waitingForInitialSnapshot: true,
    };
  }
  if (plan.status === 'blocked' || plan.status === 'conflict') {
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
  if (plan.categorySeed) {
    return {
      required: true,
      reasons: ['category-initialize'],
      kind: 'category-initialize',
      firstJoin: true,
      needsInitialPublication: true,
      seedRequired: true,
      firstPullConfirmationRequired: false,
      requiredInput: 'seed',
    };
  }
  if (plan.rejoinCategories && plan.rejoinCategories.length > 0) {
    return {
      required: true,
      reasons: ['category-rejoin'],
      kind: 'category-rejoin',
      firstJoin: true,
      needsInitialPublication: false,
      seedRequired: false,
      firstPullConfirmationRequired: true,
      requiredInput: 'confirmFirstPull',
    };
  }
  if (migration && plan.mode !== 'follow-server') {
    return {
      required: true,
      reasons: ['snapshot-source-migration'],
      kind: 'snapshot-source-migration',
      firstJoin: plan.firstJoin === true,
      needsInitialPublication: false,
      seedRequired: false,
      firstPullConfirmationRequired: true,
      requiredInput: 'confirmFirstPull',
      migration,
    };
  }
  if (!plan.firstJoin) {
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
  const remoteCount = plan.replicaChanges === undefined
    ? plan.items.filter((entry) => REMOTE_MUTATING.has(entry.action)).length
    : plan.sides.remote.length;
  return { localCount: keys.length, remoteCount, keys };
}

const FULL_CATEGORIES = Object.freeze(['instruction', 'plugin', 'skill']);
function fullCategoryScope(categories) {
  if (!Array.isArray(categories)) return false;
  const wanted = [...categories].sort();
  return wanted.length === FULL_CATEGORIES.length && wanted.every((category, index) => category === FULL_CATEGORIES[index]);
}

function adoptedCategories(state) {
  const adopted = new Set();
  const bases = state?.categoryBases && typeof state.categoryBases === 'object' ? state.categoryBases : null;
  const legacy = typeof state?.baseRevisionId === 'string' && state.baseRevisionId.length > 0;
  for (const category of FULL_CATEGORIES) {
    if (bases && typeof bases[category] === 'string' && bases[category].length > 0) adopted.add(category);
    else if (legacy) adopted.add(category);
  }
  return adopted;
}

/**
 * The completion range of an operation.
 * `undefined` means the range is unknown (a legacy record); `null` means every
 * category; an array lists the categories the operation actually adopted.
 */
function completionCategoriesOf(op) {
  if (!op || typeof op !== 'object') return undefined;
  if (op.kind === 'undo' || op.kind === 'restoreUndo') return [];
  if (!Object.hasOwn(op, 'categories') || op.categories === undefined) return undefined;
  if (op.categories === null) return null;
  if (!Array.isArray(op.categories)) return undefined;
  return op.categories.filter((category) => FULL_CATEGORIES.includes(category));
}

function advanceBase(state, revision, scope) {
  if (typeof revision !== 'string' || revision.length === 0) return;
  if (scope === undefined) return;
  if (scope === null) {
    state.baseRevisionId = revision;
    state.categoryBases = null;
    state.rejoinCategories = [];
    return;
  }
  const categories = scope.filter((category) => FULL_CATEGORIES.includes(category));
  if (categories.length === 0) return;
  if (categories.length === FULL_CATEGORIES.length) {
    state.baseRevisionId = revision;
    state.categoryBases = null;
    state.rejoinCategories = [];
    return;
  }
  const bases = state.categoryBases && typeof state.categoryBases === 'object'
    ? { ...state.categoryBases }
    : (typeof state.baseRevisionId === 'string' && state.baseRevisionId.length > 0
      ? { plugin: state.baseRevisionId, instruction: state.baseRevisionId, skill: state.baseRevisionId }
      : {});
  for (const category of categories) bases[category] = revision;
  state.categoryBases = bases;
  state.rejoinCategories = (state.rejoinCategories ?? []).filter((category) => !categories.includes(category));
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
    takePublicationDocument,
    peerRecordVersion = 1,
    firstJoinAuthority = 'server',
    connectionId = null,
    now = () => new Date(),
    logger = null,
  } = ports;

  if (typeof deviceId !== 'string' || deviceId.length === 0) throw new SyncError('invalid-config', 'deviceId is required');
  if (typeof vaultId !== 'string' || vaultId.length === 0) throw new SyncError('invalid-config', 'vaultId is required');
  if (typeof dshVersion !== 'string' || dshVersion.length === 0) throw new SyncError('invalid-config', 'dshVersion is required');
  if (typeof passphraseProvider !== 'function') throw new SyncError('invalid-config', 'passphraseProvider is required');

  const v2 = store.formatVersion === 2;
  const legacyStore = ports.legacyStore ?? store.legacyStore ?? null;
  const replicaIdentity = { connectionId, deviceId, vaultId };
  const replicaTools = () => import('./replica-coordinator.mjs');
  let tail = Promise.resolve();
  let lastPreview = null;
  let lastOverrides = [];
  function exclusive(work) {
    const guarded = async () => {
      try { return await withStateExclusive(stateStore, work); } catch (error) {
        if (error?.code === 'STATE_BUSY') {
          return { status: 'blocked', code: 'coordinator-busy', message: '另一个同步操作正在使用本机状态，请稍后重试。' };
        }
        if (error?.code === 'STATE_LOCK_UNSUPPORTED' || error?.code === 'STATE_LOCK_INVALID') {
          return { status: 'blocked', code: 'coordinator-lock-unavailable', message: '无法安全锁定本机同步状态。' };
        }
        throw error;
      }
    };
    const run = tail.then(guarded, guarded);
    tail = run.then(() => undefined, () => undefined);
    return run;
  }

  async function readState() {
    return normalizeState(await stateStore.read());
  }

  /**
   * Commits the connection binding once the passphrase and the peer version
   * gates have passed. A rejected call never reaches this point, so the state
   * file keeps its previous bytes.
   */
  function bindConnection(state) {
    if (typeof connectionId !== 'string' || connectionId.length === 0) return;
    if (state.connectionId === connectionId) return;
    state.connectionId = connectionId;
  }

  async function writeState(state) {
    if (state.operation === null) {
      const previous = await stateStore.read();
      if (previous.operation?.desktopSyncAttempt) {
        state.desktopAttemptRelease = previous.operation.desktopSyncAttempt;
      }
    }
    return stateStore.write(normalizeState(state));
  }

  async function resolvePassphrase() {
    const passphrase = await passphraseProvider();
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
      throw new SyncError('passphrase', '口令缺失。请在设备本机设置同步口令。');
    }
    return passphrase;
  }

  function sanitizeRefusals(refusals) {
    if (!Array.isArray(refusals)) return undefined;
    const allowed = new Set(['area', 'reason', 'key', 'name', 'category']);
    return refusals.slice(0, 20).map((entry) => {
      const out = {};
      for (const [key, value] of Object.entries(entry ?? {})) {
        if (!allowed.has(key)) continue;
        if (typeof value === 'string' && value.length > 0 && value.length <= 200) out[key] = value;
        else if (value === null) out[key] = null;
      }
      return out;
    }).filter((entry) => typeof entry.reason === 'string');
  }

  function fault(operation, error, extra = {}) {
    const mapped = describeError(error);
    const devices = Array.isArray(mapped.details?.devices)
      ? mapped.details.devices.filter((entry) => entry && typeof entry === 'object' && typeof entry.version === 'string')
      : [];
    return {
      status: mapped.code === 'network' && operation !== 'preview' ? 'unknown' : 'blocked',
      operation,
      code: mapped.code,
      message: mapped.message,
      details: mapped.details,
      ...(devices.length > 0 ? { version: { local: dshVersion, remote: null, devices } } : {}),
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

  async function desktopEffectGuard() {
    if (typeof desktop.recover !== 'function') return null;
    let recovered;
    try {
      recovered = await desktop.recover();
    } catch (error) {
      return { status: 'unknown', code: 'desktop-recovery-failed', message: 'Desktop 事务恢复失败。', transaction: { state: 'unknown', reason: 'desktop-recovery-failed', restartRequired: false } };
    }
    const status = recovered?.status;
    if (['pending', 'unknown', 'needs-attention', 'invalid-journal', 'transaction-pending', 'restart-pending'].includes(status)) {
      return {
        status: status === 'unknown' || status === 'needs-attention' || status === 'invalid-journal' ? 'unknown' : 'pending',
        code: 'desktop-transaction-pending',
        message: 'Desktop 事务日志尚未核对完成，已阻止新的写入。',
        transaction: { state: 'pending', reason: status, restartRequired: status === 'restart-pending' },
      };
    }
    return null;
  }

  function affectedSet(actions, local = null) {
    const currentMap = new Map((local?.items ?? []).map((item) => [item.key, item]));
    return (actions ?? []).map((action) => {
      const isFile = action.kind === 'file';
      const current = currentMap.get(action.key) ?? action.previousLocal ?? null;
      if (isFile) {
        return {
          key: action.key,
          kind: action.kind,
          before: current ? { digest: current.value.contentDigest, mode: current.value.mode } : { absent: true },
          after: action.item ? { digest: action.item.value.contentDigest, mode: action.item.value.mode } : { absent: true },
          beforeFingerprint: current?.value?.contentDigest ?? null,
          afterFingerprint: action.item?.value?.contentDigest ?? null,
          action: action.action,
        };
      }
      return {
        key: action.key,
        kind: action.kind,
        beforeFingerprint: current?.fingerprint ?? null,
        afterFingerprint: action.item?.fingerprint ?? null,
        action: action.action,
      };
    });
  }

  function isRowDeletion(entry) {
    return entry.kind === 'setting' && entry.key.startsWith('plugin-row:')
      && (entry.action === 'delete-local' || entry.action === 'delete-both');
  }

  async function checkStructuralDeletes(planObject, local, remote) {
    if (planObject.status !== 'ready') return null;
    const order = planObject.items.find((entry) => entry.kind === 'order'
      && (entry.action === 'delete-local' || entry.action === 'delete-both'));
    const row = planObject.items.find(isRowDeletion);
    if (!order && !row) return null;
    const removingPackage = planObject.items.some((entry) => entry.kind === 'plugin' && entry.previousLocal
      && (entry.action === 'delete-local' || entry.action === 'delete-both'));
    if (order || !removingPackage || typeof desktop.preflight !== 'function') {
      const entry = order ?? row;
      return {
        status: 'blocked', code: 'unsupported-effect',
        message: '该计划包含当前 Desktop 事务无法安全表达的本机行/顺序删除。',
        effect: { key: entry.key, kind: entry.kind, reason: order ? 'order-removal-unsupported' : 'row-removal-unsupported' },
      };
    }
    const actions = localActionsOf(planObject);
    const checked = await desktop.preflight({
      planRevision: planObject.revision,
      approvedSnapshotDigest: fullSnapshotDigest(local),
      dshVersion: local.dshVersion,
      actions: actions.map(({ previousLocal, ...action }) => action),
      affected: affectedSet(actions, local),
      blobs: remote.snapshot?.blobs ?? null,
    });
    if (checked.status === 'ready') return null;
    return {
      status: 'blocked', code: checked.code ?? 'desktop-preflight-failed',
      message: checked.reason ?? 'Desktop 事务无法安全表达本次变更。',
      effect: checked.effect, refusals: sanitizeRefusals(checked.refusals),
    };
  }

  function validatorTransitionAllowed() {
    return false;
  }

  function headObservation(headRead) {
    return {
      revision: headRead?.head?.revision ?? null,
      generation: headRead?.head?.generation ?? null,
      validator: headRead?.token ?? headRead?.revisionToken ?? headRead?.validator ?? headRead?.etag ?? null,
      rawDigest: headRead?.raw ? sha256Hex(Buffer.from(headRead.raw)) : null,
    };
  }

  function sameHeadObservation(recorded, observed) {
    if (!recorded || !observed) return false;
    if (recorded.revision !== observed.revision) return false;
    if (recorded.generation !== null && recorded.generation !== undefined
      && recorded.generation !== observed.generation) return false;
    if (recorded.validator !== null && recorded.validator !== undefined
      && recorded.validator !== observed.validator) return false;
    if (recorded.rawDigest !== null && recorded.rawDigest !== undefined
      && recorded.rawDigest !== observed.rawDigest) return false;
    return true;
  }

  /**
   * The Desktop writer completion identity.
   *
   * One rule for every writer entry (apply, replay, restore, undo,
   * restoreUndo): the identity of the commit that belongs to *this* call.
   *
   * - A call that returns `applied`/`committed` carries its own transaction
   *   id; that id is the only identity this call may record.
   * - A call whose reply was lost may still be proven by the Desktop's
   *   read-only status, but only when the status proves the commit belongs to
   *   this call: the pending journal must carry this plan revision, or the
   *   committed record must be a transaction that provably did not exist
   *   before the call. A commit that already existed is never this call's
   *   identity, and an unobservable pre-call status proves nothing, so it
   *   never licenses adopting the current committed record.
   */
  async function captureDesktopTransactionId(op, planRevision, options = {}) {
    if (typeof desktop.status !== 'function') return;
    let status;
    try { status = await desktop.status(); } catch { return; }
    const journal = status?.transaction;
    const committed = status?.lastCommitted ?? null;
    // A pending journal that names this plan is this call's transaction; a
    // journal that cannot name a plan revision cannot be tied to this call.
    if (journal && typeof journal.id === 'string'
      && typeof planRevision === 'string'
      && journal.planRevision === planRevision) {
      op.desktopTransactionId = journal.id;
      if (typeof journal.dshVersion === 'string') op.desktopDshVersion = journal.dshVersion;
      if (typeof journal.mode === 'string') op.desktopTransactionMode = journal.mode;
      if (typeof journal.reason === 'string') op.desktopTransactionReason = journal.reason;
      if (typeof journal.state === 'string') op.desktopJournalState = journal.state;
      if (typeof journal.startedAt === 'string') op.desktopStartedAt = journal.startedAt;
      if (typeof journal.envelopeDigest === 'string') op.desktopEnvelopeDigest = journal.envelopeDigest;
      if (journal.identityVersion === 1) op.desktopIdentityVersion = 1;
      if (typeof journal.rawBeforeDigest === 'string') op.desktopRawBeforeDigest = journal.rawBeforeDigest;
      if (typeof journal.rawAfterDigest === 'string' || journal.rawAfterDigest === null) op.desktopRawAfterDigest = journal.rawAfterDigest;
      if (typeof journal.approvedLocalDigest === 'string') op.desktopApprovedLocalDigest = journal.approvedLocalDigest;
      // A journal that names this call's wire identity is this call's
      // transaction.
      op.desktopIdentitySource = 'journal';
      return;
    }
    // No journal. An ordinary committed record carries no wire identity in the
    // current Desktop contract, so a changed transaction id proves only that
    // some transaction appeared — never that it was this call. It is left
    // unbound here; M13's `lastCommitted.proof` supplies the correlation the
    // consumer needs.
  }

  /**
   * The single writer entry every operation uses.
   *
   * It performs the write and records the completion identity of *this* call:
   * the transaction id the writer returned, or — when the reply was lost —
   * the read-only evidence that proves the commit belongs to this call.
   */
  /**
   * The identity of one writer call.
   *
   * The approved preview plan revision stays in the durable operation, but
   * the Desktop writer receives a per-call identity that is persisted before
   * the write and read back from the real Desktop state. M5's `planRevision`
   * is an opaque non-empty string, so it carries this identity without any
   * change to M5: a journal that belongs to another call — even one with the
   * same plan and the same semantic digests — cannot be mistaken for this
   * operation's transaction.
   */
  function supportsSyncAttempt() {
    return typeof desktop.beginSyncAttempt === 'function'
      && typeof desktop.retireSyncAttempt === 'function' && typeof desktop.acknowledgeSyncAttempt === 'function';
  }

  function attemptPlanRevision(op) {
    if (!op || typeof op !== 'object') return null;
    const attempt = typeof op.desktopAttemptId === 'string' && op.desktopAttemptId.length > 0
      ? op.desktopAttemptId
      : null;
    if (attempt === null) return typeof op.planRevision === 'string' ? op.planRevision : null;
    if (typeof op.planRevision !== 'string' || op.planRevision.length === 0) return null;
    return `${op.planRevision}#${attempt}`;
  }

  function validPendingHandoff(op) {
    return typeof op?.planRevision === 'string' && op.planRevision.length > 0
      && typeof op.desktopAttemptId === 'string' && /^attempt-[0-9a-f-]{36}$/.test(op.desktopAttemptId)
      && attemptPlanRevision(op).length <= 512;
  }

  async function handoffDesktopAttempt(state, op) {
    if (op.desktopDispatch !== 'not-started' || op.desktopSyncAttempt !== undefined
      || !supportsSyncAttempt() || !validPendingHandoff(op)) {
      return { status: 'unknown', code: 'sync-attempt-authorization-unverified' };
    }
    if (state.desktopAttemptRelease) {
      const released = await desktop.acknowledgeSyncAttempt(state.desktopAttemptRelease);
      if (released?.status !== 'acknowledged') return { status: 'unknown', code: 'sync-attempt-release-unverified' };
      state.desktopAttemptRelease = null;
      await writeState(state);
    }
    const wirePlanRevision = attemptPlanRevision(op);
    const authorized = await desktop.beginSyncAttempt({ planRevision: wirePlanRevision });
    if (authorized?.status !== 'authorized' || typeof authorized.token !== 'string') {
      return { status: 'unknown', code: 'sync-attempt-authorization-unverified' };
    }
    op.desktopSyncAttempt = { planRevision: wirePlanRevision, token: authorized.token };
    op.desktopDispatch = 'started';
    if (op.replicaAdoption) op.replicaDispatch = 'dispatched';
    state.operation = op;
    try {
      await writeState(state);
    } catch (error) {
      delete op.desktopSyncAttempt;
      op.desktopDispatch = 'not-started';
      if (op.replicaAdoption) op.replicaDispatch = 'pending';
      throw error;
    }
    return null;
  }

  async function writeThroughDesktop(op, request, planRevision, state, replay = false) {
    // The writer receives this call's identity, not just the approved plan.
    const wirePlanRevision = attemptPlanRevision(op) ?? planRevision;
    let result;
    try {
      if (op.desktopDispatch === 'not-started' && replay) {
        return { status: 'unknown', code: 'sync-attempt-authorization-unverified' };
      }
      if (!replay && supportsSyncAttempt()) {
        const pending = await handoffDesktopAttempt(state, op);
        if (pending) return pending;
      } else if (op.desktopDispatch === 'not-started') {
        return { status: 'unknown', code: 'sync-attempt-authorization-unverified' };
      }
      result = await desktop.apply({ ...request, planRevision: wirePlanRevision,
        ...(op.desktopSyncAttempt ? { syncAttempt: op.desktopSyncAttempt } : {}) });
    } catch (error) {
      result = { status: 'unknown', code: describeError(error).code };
    }
    const returnedId = typeof result?.transactionId === 'string' ? result.transactionId : null;
    // The journal identity also carries the deferred proof fields, so it is
    // captured first; the writer's own id wins when it names one.
    await captureDesktopTransactionId(op, wirePlanRevision);
    if (returnedId !== null) {
      op.desktopTransactionId = returnedId;
      // The writer itself named the transaction: that is this call's identity.
      op.desktopIdentitySource = 'writer';
    }
    return result;
  }

  /**
   * The nested snapshot is a copy of the capture. Its omissions may still
   * carry the Host identifiers the capture reported, so they are replaced
   * with the sanitized records the sync works with.
   */
  function sanitizedSnapshot(snapshot) {
    if (snapshot === null || typeof snapshot !== 'object') return snapshot ?? null;
    if (!Array.isArray(snapshot.omissions)) return snapshot;
    return { ...snapshot, omissions: normalizeOmissions(snapshot.omissions) };
  }

  async function captureLocal() {
    const capture = await desktop.capture({ categories: null });
    if (!isPlainObject(capture) || !Array.isArray(capture.items)) {
      throw new SyncError('desktop-invalid', 'Desktop capture did not return items');
    }
    const localVersion = typeof capture.dshVersion === 'string' && capture.dshVersion.length > 0
      ? capture.dshVersion
      : dshVersion;
    const records = capture.omissions ?? capture.snapshot?.omissions ?? [];
    const omissions = normalizeOmissions(records);
    let replicaCapture = {};
    if (v2) {
      const tools = await replicaTools();
      const coverage = tools.replicaCoverageOmissions(omissions);
      const details = capture.replicaOmissions ?? records;
      replicaCapture = {
        omissions: coverage,
        archiveOmissions: tools.replicaArchiveOmissions(omissions),
        replicaOmissions: tools.replicaCaptureOmissions(coverage, Array.isArray(details) ? details : []),
      };
    }
    return {
      items: capture.items,
      dshVersion: localVersion,
      omissions,
      ...replicaCapture,
      absentKeys: Array.isArray(capture.absentKeys) ? capture.absentKeys : null,
      source: capture.source ?? capture.snapshot?.source ?? null,
      snapshot: sanitizedSnapshot(capture.snapshot),
      blobs: capture.blobs instanceof Map ? capture.blobs : null,
      editTimes: capture.editTimes ?? capture.snapshot?.editTimes ?? null,
      coverage: capture.coverage ?? capture.approvedSourceRoots ?? capture.rootApprovals ?? null,
    };
  }

  async function readReplicaObservation(retainDocument = false) {
    try {
      return await store.readHead({ allowMissingEtag: true, ...(retainDocument ? { retainDocument: true } : {}) });
    } catch (error) {
      if (error?.code === 'VAULT_MISMATCH') {
        throw new SyncError('snapshot-vault-mismatch', '备份文件属于其他同步空间。');
      }
      if (error?.code === 'INVALID_PUBLICATION') {
        throw new SyncError('snapshot-format-unsupported', '备份文件缺少有效的发布记录。');
      }
      throw error;
    }
  }

  async function unpackRemote(bytes, passphrase) {
    try {
      return await snapshots.unpack(bytes, passphrase);
    } catch (error) {
      if (error?.name === 'SealError' && (error.code === 'AUTH_FAILED' || error.code === 'BAD_PASSPHRASE')) {
        throw new SyncError('passphrase', '口令不正确，无法解密服务器快照；本机未做任何修改。', { source: error.code });
      }
      throw error;
    }
  }

  async function readRemote(passphrase, sourceStore = store) {
    const singleFile = v2 && sourceStore === store;
    const retainDocument = singleFile && typeof takePublicationDocument === 'function';
    const headRead = singleFile ? await readReplicaObservation(retainDocument)
      : await sourceStore.readHead({ allowMissingEtag: true, ...(v2 ? { inspectMissing: true } : {}) });
    const inspected = retainDocument ? takePublicationDocument(headRead.documentRead, passphrase) : null;
    if (headRead.invalid || !headRead.head) {
      return { headRead, invalid: headRead.invalid ?? null, head: null, items: null, entries: null, snapshot: null, validator: null };
    }
    const validator = headRead.token ?? headRead.revisionToken ?? headRead.validator ?? headRead.etag;
    if (typeof validator === 'string' && validator.startsWith('W/')) {
      throw new SyncError('weak-etag', '服务器只提供了无法绑定内容的弱 ETag，已停止同步。', { reason: 'weak-etag' });
    }
    const { head } = headRead;
    let bytes;
    if (singleFile) {
      bytes = headRead.raw;
      if (head.formatVersion !== 2 || !(bytes instanceof Uint8Array)
        || sha256Hex(bytes) !== head.revision || head.generation !== head.revision) {
        throw new SyncError('snapshot-invalid', '服务器备份与本次读取的文件摘要不一致。');
      }
    } else {
      ({ bytes } = await sourceStore.readRevision(head.revision));
    }
    const reused = inspected?.digest === head.revision ? inspected : null;
    const entries = reused ? reused.entries : await unpackRemote(bytes, passphrase);
    const document = reused ? reused.decoded : await documents.decode(entries);
    if (!Array.isArray(document.items)) throw new SyncError('snapshot-invalid', 'decoded snapshot has no items');
    let verified = {};
    if (singleFile) {
      const verifiedDocument = await checkReplicaDocument(document, dshVersion);
      const { publication } = verifiedDocument.snapshot;
      if (publication.deviceId !== head.deviceId || publication.parentRevision !== head.parent) {
        throw new SyncError('snapshot-invalid', '备份文件内的发布记录与本次读取不一致。');
      }
      verified = { ...verifiedDocument, sealBytes: bytes };
    }
    return {
      ...verified, headRead, invalid: null, head, validator, revisionId: head.revision,
      entries, items: document.items, snapshot: document.snapshot,
      ...(v2 ? { omissions: (await replicaTools()).replicaCoverageOmissions(document.snapshot?.omissions) } : {}),
    };
  }

  async function revisionStatus(revisionId) {
    if (typeof store.readRevisionStatus === 'function') {
      try { return await store.readRevisionStatus(revisionId); } catch { return { status: 'unavailable' }; }
    }
    try {
      const revision = await store.readRevision(revisionId);
      return { status: 'ok', bytes: revision.bytes, etag: revision.etag };
    } catch (error) {
      const code = error?.code;
      if (code === 'REVISION_NOT_FOUND') return { status: 'missing' };
      if (code === 'REVISION_INTEGRITY') return { status: 'hash-mismatch' };
      if (code === 'AUTH') return { status: 'auth' };
      if (code === 'FORBIDDEN') return { status: 'forbidden' };
      if (code === 'RESPONSE_TOO_LARGE') return { status: 'too-large' };
      if (code === 'NETWORK' || code === 'TIMEOUT' || code === 'SERVER') return { status: 'unavailable' };
      if (error?.name === 'SealError') return { status: 'malformed' };
      return { status: 'unavailable' };
    }
  }

  async function readBase(passphrase, state) {
    const scoped = state.categoryBases && typeof state.categoryBases === 'object';
    if (!scoped && !state.baseRevisionId) return { items: null, snapshot: null };
    const cache = new Map();
    const load = async (revisionId) => {
      if (cache.has(revisionId)) return cache.get(revisionId);
      const revision = await store.readRevision(revisionId);
      const entries = await snapshots.unpack(revision.bytes, passphrase);
      const document = await documents.decode(entries);
      const value = { items: Array.isArray(document.items) ? document.items : [], snapshot: document.snapshot ?? null };
      cache.set(revisionId, value);
      return value;
    };
    try {
      if (!scoped) {
        const loaded = await load(state.baseRevisionId);
        return { items: loaded.items, snapshot: loaded.snapshot };
      }
      const items = [];
      const seen = new Set();
      let adopted = false;
      for (const category of FULL_CATEGORIES) {
        const revisionId = state.categoryBases[category] ?? state.baseRevisionId ?? null;
        if (!revisionId) continue;
        adopted = true;
        const loaded = await load(revisionId);
        for (const item of loaded.items) {
          if (itemCategory(item) !== category || seen.has(item.key)) continue;
          seen.add(item.key);
          items.push(item);
        }
      }
      if (!adopted) return { items: null, snapshot: null };
      items.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
      const primary = state.baseRevisionId ?? FULL_CATEGORIES.map((category) => state.categoryBases[category]).find((value) => typeof value === 'string') ?? null;
      const snapshot = primary ? (await load(primary)).snapshot : null;
      return { items, snapshot };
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

    const peerIds = paired;
    if (paired.length < 2 || !paired.includes(deviceId)) {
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
        let validator = entry.token ?? entry.revisionToken ?? entry.validator ?? entry.etag;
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

  function tryIdentity(rawVersion) {
    try { return planIdentity(rawVersion); } catch { return null; }
  }

  function planIdentity(rawVersion) {
    if (typeof plan.versionIdentity === 'function') return plan.versionIdentity(rawVersion);
    if (typeof rawVersion !== 'string' || rawVersion.length === 0) throw new Error('bad version');
    return rawVersion;
  }

  function engineDigest(items) {
    return digestItems(plan, items);
  }

  function localDigest(planObject, local, omitKeys = []) {
    const omit = new Set(omitKeys);
    return engineDigest(scopedItems(local.items, planObject).filter((item) => !omit.has(item.key)));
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
    const covered = omittedAffectedKeys(local, record);
    if (covered.length > 0) return { blocked: covered };
    if (local.absentKeys === null) {
      for (const key of affected) {
        if (!present.has(key)) absent.add(key);
      }
    }
    return {
      items: local.items,
      absentKeys: [...absent].filter((key) => affected.has(key)),
    };
  }

  function stableStringify(value) {
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    if (value !== null && typeof value === 'object') {
      return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
  }

  function codeUnitOrder(left, right) {
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
  }

  function snapshotProof(items, blobs, coverage = null) {
    const sortedItems = [...items].sort(codeUnitOrder);
    const digests = new Set();
    for (const item of sortedItems) {
      if (item?.kind === 'file' && typeof item.value?.contentDigest === 'string') digests.add(item.value.contentDigest);
    }
    const rows = [];
    for (const digest of [...digests].sort()) {
      const bytes = blobs instanceof Map ? blobs.get(digest) : undefined;
      if (!bytes) throw new SyncError('missing-local-blob', '本机快照包含没有已验证字节的文件，拒绝继续。');
      const actual = sha256Hex(Buffer.from(bytes));
      if (`sha256:${actual}` !== digest) throw new SyncError('blob-digest-mismatch', '本机文件字节与其摘要不一致，拒绝继续。');
      rows.push([digest, actual]);
    }
    return `sha256:${sha256Hex(stableStringify({ items: sortedItems, blobs: rows, coverage: coverage ?? null }))}`;
  }

  function fullSnapshotDigest(local) {
    return snapshotProof(local.items, local.blobs, local.coverage ?? null);
  }

  function fullSnapshotAfter(planObject, local, remoteBlobs = null) {
    const map = new Map(local.items.map((item) => [item.key, item]));
    for (const entry of planObject.items) {
      if (!LOCAL_MUTATING.has(entry.action)) continue;
      if (entry.item === null) map.delete(entry.key);
      else map.set(entry.key, entry.item);
    }
    const blobs = new Map(local.blobs ?? []);
    if (remoteBlobs instanceof Map) {
      for (const [digest, bytes] of remoteBlobs) blobs.set(digest, Buffer.from(bytes));
    }
    return snapshotProof([...map.values()], blobs, local.coverage ?? null);
  }

  function retainedFileBlobs(local, actions) {
    const rows = {};
    for (const action of actions ?? []) {
      const previous = action.previousLocal;
      if (!previous || previous.kind !== 'file') continue;
      const digest = previous.value?.contentDigest;
      if (!digest || rows[digest]) continue;
      const bytes = local.blobs?.get?.(digest);
      if (bytes) rows[digest] = Buffer.from(bytes).toString('base64');
    }
    const encodedBytes = Object.values(rows).reduce((total, text) => total + text.length * 0.75, 0);
    if (encodedBytes > 64 * 1024 * 1024) {
      throw new SyncError('retention-limit', '撤销所需的文件字节超过本机保留上限，拒绝本次操作。');
    }
    return rows;
  }

  function blobMapFromRecord(record) {
    if (!record?.blobs) return null;
    const map = new Map();
    for (const [digest, encoded] of Object.entries(record.blobs)) map.set(digest, Buffer.from(encoded, 'base64'));
    return map;
  }

  function fullSnapshotFromActions(local, actions, extraBlobs = null) {
    const map = new Map(local.items.map((item) => [item.key, item]));
    for (const action of actions) {
      if (action.action === 'delete') map.delete(action.key);
      else map.set(action.item.key, action.item);
    }
    const blobs = new Map(local.blobs ?? []);
    if (extraBlobs instanceof Map) {
      for (const [digest, bytes] of extraBlobs) blobs.set(digest, Buffer.from(bytes));
    }
    return snapshotProof([...map.values()], blobs, local.coverage ?? null);
  }

  function sanitizePending(operation) {
    if (!operation) return null;
    return {
      kind: operation.phase === 'remote-pending' ? 'remote-pending' : operation.phase,
      attemptId: operation.id ?? null,
      planRevision: operation.planRevision ?? null,
      headGeneration: operation.committed?.generation ?? operation.remoteBefore?.generation ?? null,
      attemptedRevisionId: operation.target?.revisionId ?? null,
      reason: operation.reason ?? null,
      transaction: operation.transaction ?? null,
      startedAt: operation.startedAt ?? null,
    };
  }

  function activeOperation(state) {
    const operation = state.operation;
    if (!operation || operation.phase === 'completed') return null;
    return operation;
  }

  function operationFence(operation, operationName) {
    return {
      status: 'blocked',
      operation: operationName,
      code: 'operation-pending',
      message: '上一次同步写入尚未完成核对，已锁定后续写入；请先恢复或完成该操作。',
      pending: sanitizePending(operation),
      transaction: transactionStateOf({ operation }),
    };
  }

  function transactionStateOfState(state) {
    const operation = state.operation;
    if (!operation) return { state: 'confirmed', reason: null, restartRequired: false };
    if (operation.transaction) return operation.transaction;
    if (operation.phase === 'remote-pending' || operation.phase === 'local-unknown') {
      return { state: 'unknown', reason: operation.reason ?? operation.phase, restartRequired: false };
    }
    return { state: 'pending', reason: operation.reason ?? operation.phase, restartRequired: false };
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

  function emptyPlan({ mode, categories }) {
    const body = {
      mode, status: 'noop', firstJoin: false, firstJoinAuthority: null, categories,
      version: { local: null, remote: null, localIdentity: null, remoteIdentity: null, comparison: null, equal: false, lowerDevice: null },
      guidance: null, digests: { base: null, local: null, remote: null }, items: [], sides: { local: [], remote: [] },
      conflicts: [], resolved: [], excluded: [],
      summary: { total: 0, keep: 0, pull: 0, push: 0, deleteLocal: 0, deleteRemote: 0, deleteBoth: 0, conflict: 0, conflicts: 0, resolved: 0, overwritesLocal: 0, overwritesRemote: 0, excluded: 0 },
    };
    return { ...body, revision: plan.digestOf(body) };
  }

  function mergePlans(plans, extra = {}) {
    const active = plans.filter(Boolean);
    if (active.length === 1 && Object.keys(extra).length === 0) return active[0];
    const summary = { total: 0, keep: 0, pull: 0, push: 0, deleteLocal: 0, deleteRemote: 0, deleteBoth: 0, conflict: 0, conflicts: 0, resolved: 0, overwritesLocal: 0, overwritesRemote: 0, excluded: 0 };
    const items = [];
    const conflicts = [];
    const resolved = [];
    const excluded = [];
    const sidesLocal = [];
    const sidesRemote = [];
    for (const planObject of active) {
      items.push(...planObject.items);
      conflicts.push(...(planObject.conflicts ?? []));
      resolved.push(...(planObject.resolved ?? []));
      excluded.push(...(planObject.excluded ?? []));
      sidesLocal.push(...(planObject.sides?.local ?? []));
      sidesRemote.push(...(planObject.sides?.remote ?? []));
      for (const key of Object.keys(summary)) summary[key] += planObject.summary?.[key] ?? 0;
    }
    const actionable = items.some((entry) => entry.action !== 'keep' && entry.action !== 'conflict');
    const blocked = active.find((planObject) => planObject.status === 'blocked');
    const status = blocked ? 'blocked' : conflicts.length > 0 ? 'conflict' : actionable ? 'ready' : 'noop';
    const first = active[0];
    const body = {
      mode: extra.mode ?? first.mode,
      status,
      firstJoin: false,
      firstJoinAuthority: extra.firstJoinAuthority ?? null,
      categories: extra.categories ?? first.categories,
      version: extra.version ?? first.version,
      guidance: blocked?.guidance ?? null,
      digests: { base: first.digests?.base ?? null, local: first.digests?.local ?? null, remote: first.digests?.remote ?? null },
      items,
      sides: { local: sidesLocal, remote: sidesRemote },
      conflicts,
      resolved,
      excluded,
      summary,
      ...(extra.rejoinCategories?.length ? { rejoinCategories: extra.rejoinCategories } : {}),
      ...(extra.releasedKeys?.length ? { releasedKeys: extra.releasedKeys } : {}),
    };
    return { ...body, revision: plan.digestOf(body) };
  }

  function sliceItems(items, keys) {
    const set = new Set(keys);
    return (items ?? []).filter((item) => set.has(item.key));
  }

  function buildContextPlan(input) {
    const state = input.state;
    const categories = input.categories;
    const overrides = input.overrides ?? [];
    const firstJoin = input.base?.items === null || input.base?.items === undefined;
    if (firstJoin) return buildPlanObject({ ...input, categories, overrides: [] });
    const adopted = adoptedCategories(state);
    const unadopted = (categories ?? FULL_CATEGORIES).filter((category) => !adopted.has(category));
    const rejoin = [...new Set([
      ...(state.rejoinCategories ?? []).filter((category) => !categories || categories.includes(category)),
      ...unadopted,
    ])];    const localByKey = new Map(input.local.items.map((item) => [item.key, item]));
    const released = (state.fieldOverrides ?? [])
      .filter((entry) => entry.released === true)
      .filter((entry) => {
        const category = entry.after?.category ?? localByKey.get(entry.key)?.category ?? 'plugin';
        if (rejoin.includes(category)) return false;
        return !categories || categories.includes(category);
      })
      .map((entry) => entry.key);
    const normalCategories = categories === null || categories === undefined
      ? null
      : categories.filter((category) => !rejoin.includes(category));
    const normal = buildPlanObject({
      ...input,
      categories: normalCategories,
      overrides: [...overrides, ...released],
    });
    if (rejoin.length === 0 && released.length === 0) return normal;
    const rejoinPlan = rejoin.length > 0
      ? buildPlanObject({
        ...input,
        mode: 'follow-server',
        categories: rejoin,
        choices: [],
        firstJoinAuthority: 'server',
        base: { items: null },
        overrides: [],
      })
      : null;
    const releasedPlan = released.length > 0
      ? buildPlanObject({
        ...input,
        mode: 'follow-server',
        categories: null,
        choices: [],
        firstJoinAuthority: 'server',
        local: { ...input.local, items: sliceItems(input.local.items, released) },
        remote: { ...input.remote, items: sliceItems(input.remote.items, released) },
        base: { items: null },
        overrides: [],
      })
      : null;
    return mergePlans([normal, rejoinPlan, releasedPlan], {
      mode: input.mode,
      categories,
      firstJoinAuthority: input.firstJoinAuthority,
      version: normal.version,
      rejoinCategories: rejoin,
      releasedKeys: released,
    });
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

  /**
   * What a capture omission can hide. The subject decides the scope: a row
   * uncertainty hides that row, its configurations and its enabled order
   * membership; a package observation failure hides that package, its rows and
   * its bundle order membership; a configuration field hides configurations
   * only. Anything unknown hides everything.
   */
  function omissionCoversItem(omission, item, items = [], local = new Map()) {
    if (!omission || typeof omission !== 'object') return true;
    const subject = omission.subject ?? OMISSION_SUBJECT.GLOBAL;
    if (subject === OMISSION_SUBJECT.GLOBAL) return true;
    if (subject === OMISSION_SUBJECT.NONE) return false;
    // An unknown classification hides everything, before any filtering: a
    // record the sync does not understand must never narrow itself.
    if (!isKnownOmissionSubject(subject)) return true;
    if (typeof plan.itemCategory === 'function' && typeof omission.category === 'string'
      && omission.category.length > 0
      && plan.itemCategory(item) !== omission.category) return false;
    if (omissionCovers(omission, item, items, local)) return true;
    if (!v2 || omission.subject !== OMISSION_SUBJECT.FILE || omission.filePath === null || item.kind !== 'file') return false;
    return omissionCovers({ ...omission, filePath: logicalPathKey(omission.filePath) },
      { ...item, value: { ...item.value, path: logicalPathKey(item.value.path) } }, items, local);
  }

  function localIndex(capture) {
    return new Map((capture.items ?? []).map((item) => [item.key, item]));
  }

  function omissionThreatenedKeys(capture, items) {
    if (capture.omissions.length === 0) return [];
    const local = localIndex(capture);
    const threatened = [];
    for (const item of items ?? []) {
      for (const omission of capture.omissions) {
        if (omissionCoversItem(omission, item, items, local)) {
          threatened.push(item.key);
          break;
        }
      }
    }
    return [...new Set(threatened)].sort();
  }

  function omittedAffectedKeys(capture, record) {
    const present = new Set(capture.items.map((item) => item.key));
    const covered = [];
    const items = [
      ...capture.items,
      ...record.affected.map((entry) => entry.after ?? entry.before).filter((entry) => entry !== null && entry !== undefined),
    ];
    for (const affected of record.affected) {
      if (present.has(affected.key)) continue;
      for (const omission of capture.omissions) {
        if (omission.subject === OMISSION_SUBJECT.GLOBAL) {
          covered.push(affected.key);
          break;
        }
        if (typeof plan.itemCategory === 'function' && typeof omission.category === 'string'
          && omission.category.length > 0
          && plan.itemCategory(affected) !== omission.category
          && (affected.after ?? affected.before)?.category !== omission.category) continue;
        const item = affected.after ?? affected.before;
        if (item && omissionCoversItem(omission, item, items, localIndex(capture))) {
          covered.push(affected.key);
          break;
        }
      }
    }
    return covered;
  }

  function portableFieldEntry(item) {
    if (!item || item.kind !== 'setting') return false;
    if (typeof plan.itemCategory === 'function' && plan.itemCategory(item) !== 'plugin') return false;
    return !item.key.startsWith('plugin-row:');
  }

  function detectLocalOverrides(state, local, remote) {
    if (!remote.head) return [];
    const currentMap = new Map(local.items.map((item) => [item.key, item]));
    const remoteMap = new Map(remote.items.map((item) => [item.key, item]));
    const overrides = [];
    for (const entry of state.fieldOverrides ?? []) {
      if (entry.released === true) continue;
      if (!portableFieldEntry(entry.after)) continue;
      const current = currentMap.get(entry.key) ?? null;
      const remoteItem = remoteMap.get(entry.key) ?? null;
      if (!sameSlot(current, entry.before)) continue;
      if (!sameSlot(remoteItem, entry.after)) continue;
      overrides.push({
        key: entry.key,
        kind: 'setting',
        category: 'plugin',
        label: entry.key,
        reason: 'local-override',
        action: 'resumeFollow',
      });
    }
    return overrides;
  }

  function updateFieldLedgerFromActions(state, actions, releasedKeys = []) {
    const entries = new Map((state.fieldOverrides ?? []).map((entry) => [entry.key, entry]));
    for (const action of actions) {
      if (!portableFieldEntry(action.item)) {
        if (action.action === 'delete') entries.delete(action.key);
        continue;
      }
      if (action.action === 'restore') {
        entries.set(action.key, {
          key: action.key,
          before: action.previousLocal ?? null,
          after: action.item,
          recognizedAt: nowIso(now),
          released: false,
        });
      } else {
        entries.delete(action.key);
      }
    }
    const completed = new Set((actions ?? []).filter((action) => action.action === 'restore').map((action) => action.key));
    for (const key of releasedKeys ?? []) {
      if (completed.has(key)) entries.delete(key);
    }
    state.fieldOverrides = [...entries.values()];
  }

  function updateFieldLedger(state, planObject) {
    const ledger = state.fieldOverrides ?? [];
    const entries = new Map(ledger.map((entry) => [entry.key, entry]));
    for (const item of planObject.items) {
      if (item.action === 'pull' && portableFieldEntry(item.item)) {
        entries.set(item.key, {
          key: item.key,
          before: item.previousLocal ?? null,
          after: item.item,
          recognizedAt: nowIso(now),
          released: false,
        });
      } else if (item.action === 'delete-local' || item.action === 'delete-both') {
        entries.delete(item.key);
      }
    }
    for (const releasedKey of planObject.releasedKeys ?? []) {
      if (planObject.items.some((entry) => entry.key === releasedKey && entry.action === 'pull')) entries.delete(releasedKey);
    }
    state.fieldOverrides = [...entries.values()];
  }

  function sourceMigration(context) {
    const remoteVersion = context.remote.snapshot?.source?.dshVersion;
    if (!remoteVersion || !context.remote.head) return null;
    try {
      if (planIdentity(remoteVersion) === planIdentity(context.local.dshVersion)) return null;
      if (planIdentity(context.peer.remoteDshVersion) !== planIdentity(context.local.dshVersion)) return null;
      return { from: remoteVersion, to: context.local.dshVersion };
    } catch {
      return null;
    }
  }

  async function observeReplicaState(state, local, categories, editTimes, persist) {
    const tools = await replicaTools();
    const sync = tools.localReplicaState(state, replicaIdentity);
    const changed = tools.captureReplicaEdits(sync, { local, categories, editTimes });
    if (changed || state.replicaSync === sync) state.replicaSync = sync;
    if (changed && persist) await writeState(state);
    return sync;
  }

  async function captureReplicaBeforeAdoption(state, op, categories, persist) {
    const local = await captureLocal();
    if (!sameVersionIdentity(local.dshVersion, op.localDshVersion)) {
      throw new SyncError('recovery-local-version-changed', '本机 DSH 版本与发布记录不一致，已停止恢复。');
    }
    await observeReplicaState(state, local, categories, null, persist);
    return local;
  }

  async function observeLocal(options = {}) {
    if (!v2) return { status: 'noop', operation: 'observeLocal' };
    return exclusive(async () => {
      const state = await readState();
      try {
        const sync = (await replicaTools()).localReplicaState(state, replicaIdentity);
        const settings = normalizeSettings(state.settings);
        const op = activeOperation(state);
        if ((op && op.replicaDispatch !== 'pending') || settings.mode === 'follow-server' || !sync.appliedRevision) {
          return { status: 'noop', operation: 'observeLocal', syncProgress: replicaProgress(state) };
        }
        const local = await captureLocal();
        await observeReplicaState(state, local, settings.categories, options.editTimes, true);
        return { status: 'observed', operation: 'observeLocal', syncProgress: replicaProgress(state) };
      } catch (error) {
        return fault('observeLocal', error, { syncProgress: replicaProgress(state) });
      }
    });
  }

  function replicaProgress(state, { remoteRevision, code, firstImport = false, transaction, categories } = {}) {
    const sync = state.replicaSync;
    const pending = activeOperation(state);
    const matching = sync?.vaultId === vaultId && sync?.deviceId === deviceId && sync?.connectionId === connectionId;
    const current = remoteRevision ?? (matching ? sync.remoteRevision ?? sync.legacyRevision : null) ?? null;
    const selection = categories ?? state.settings.categories;
    const adopted = matching ? selection.map((category) => sync.adopted[category] ?? null) : [];
    const lagging = adopted.find((revision) => revision && revision !== current);
    const appliedRevision = adopted.length > 0 && adopted.every(Boolean) ? lagging ?? adopted[0] : null;
    let phase;
    if (transaction?.restartRequired || pending?.transaction?.restartRequired) phase = 'restart-pending';
    else if (matching && sync.installFailure) phase = 'install-failed';
    else if (code === 'network' || code === 'write-outcome-unknown') phase = 'offline';
    else if (firstImport || !appliedRevision) phase = 'first-import';
    else if (pending || lagging || current !== appliedRevision || selection.some((category) => matching && sync.pending[category])) phase = 'pending-local';
    else if (code && code !== 'nothing-to-recover') phase = 'blocked';
    else phase = 'synced';
    const reason = phase === 'install-failed' ? sync.installFailure : code;
    return { phase, remoteRevision: current, appliedRevision, ...(reason ? { code: reason } : {}) };
  }

  function replicaHeadBlocked(headRead) {
    return {
      status: 'blocked', code: 'head-invalid', message: '服务器上的同步指针无效，需要修复后才能同步。',
      remote: {
        valid: false, headGeneration: headGenerationOf(headRead),
        invalid: { reason: headRead.invalid.reason, confirmationTag: invalidHeadTag({ vaultId, headRead }) },
      },
    };
  }

  async function replicaDamage(headRead, sync, passphrase, pending = null) {
    if (headRead.head) return null;
    const attempted = Boolean(pending?.target && ['remote-pending', 'remote-committed'].includes(pending.phase));
    const verifiedRevision = pending?.committed?.revision ?? pending?.publishIdentity?.revision
      ?? (!pending?.target ? pending?.remoteBefore?.revision : null);
    const source = operationSeal(pending, verifiedRevision) ?? sync.lastVerifiedSeal;
    const invalid = headRead.invalid;
    if (!invalid && !attempted && !sync.remoteRevision && !sync.publishedRevision && !source) return null;
    const digest = invalid && headRead.raw instanceof Uint8Array ? sha256Hex(headRead.raw) : null;
    const reason = invalid?.reason ?? 'missing-head';
    const validator = headObservation(headRead).validator;
    const generation = digest ?? (invalid ? headGenerationOf(headRead) : `missing:${source?.revision ?? sync.remoteRevision ?? 'unverified'}`);
    const repairable = !invalid || (invalid.repairable === true && digest !== null);
    let verified = null;
    if (source && repairable) {
      try { verified = await verifyStoredReplica(source, passphrase, dshVersion); } catch { /* leave repair unavailable */ }
    }
    const confirmationTag = verified
      ? `dshsync-tag:${digestValue({ connectionId, vaultId, reason, digest, validator, source: source.revision }).slice('sha256:'.length)}`
      : null;
    return {
      digest, generation, verified, confirmationTag,
      blocked: {
        status: 'blocked', code: invalid ? 'head-invalid' : 'remote-snapshot-missing',
        message: invalid ? '服务器备份文件已损坏，需要明确修复。' : '服务器缺少已使用的备份文件，需要明确恢复。',
        remote: { valid: false, headGeneration: generation, invalid: { reason, confirmationTag } },
      },
    };
  }

  async function replicaSource(passphrase, sync, local, pending = null) {
    const tools = await replicaTools();
    const current = await readRemote(passphrase);
    const damage = await replicaDamage(current.headRead, sync, passphrase, pending);
    if (damage) return { blocked: damage.blocked };
    let remote = current;
    let legacy = false;
    if (!current.head && legacyStore) {
      const old = await readRemote(passphrase, legacyStore);
      if (old.invalid) return { blocked: replicaHeadBlocked(old.headRead) };
      if (old.head) {
        remote = old;
        legacy = true;
      } else {
        const oldHistory = old.headRead.spaceState === undefined && typeof legacyStore.listHistory === 'function'
          ? await legacyStore.listHistory() : [];
        if (sync.legacyRevision || old.headRead.spaceState === 'missing-head' || oldHistory.length > 0) {
          throw new SyncError('remote-snapshot-missing', '旧同步空间缺少当前指针，需要恢复已有修订。');
        }
      }
    }
    const remoteVersion = remote.head ? remote.snapshot?.source?.dshVersion : local.dshVersion;
    if (!sameVersionIdentity(remoteVersion, local.dshVersion) || !sameVersionIdentity(local.dshVersion, dshVersion)) {
      throw new SyncError('snapshot-version-mismatch', '服务器快照与本机的 DSH 版本不兼容。', {
        local: local.dshVersion, remote: remoteVersion ?? null, running: dshVersion,
      });
    }
    const categories = remote.categories ?? FULL_CATEGORIES;
    let replica = remote.replica ?? null;
    if (legacy) {
      if (remote.snapshot?.replica) throw new SyncError('snapshot-format-unsupported', '旧同步空间包含不兼容的快照格式。');
      replica = sync.bases[remote.revisionId] ?? tools.initialReplica({
        items: remote.items,
        blobs: remote.snapshot?.blobs ?? new Map(),
        deviceId: `legacy-${remote.revisionId}`,
        categories,
        omissions: remote.omissions,
      });
    }
    return { remote: { ...remote, categories, dshVersion: remoteVersion, replica }, current, legacy };
  }

  function scopeWithOmissions(local, remote, baseItems, categories) {
    const combined = [...local.items, ...(remote.items ?? []), ...baseItems];
    const threatened = new Set();
    for (const capture of [local, remote]) {
      const affected = new Set(omissionThreatenedKeys({ ...capture, omissions: capture.omissions ?? [] }, combined));
      for (const item of combined) {
        if (affected.has(item.key)) threatened.add(itemCategory(item));
      }
      if (capture.omissions?.some(({ subject }) => subject === OMISSION_SUBJECT.GLOBAL)) return categories;
    }
    return categories.filter((category) => threatened.has(category));
  }

  async function prepareReplica({ mode, categories, state, record = false, editTimes }) {
    const tools = await replicaTools();
    const local = await captureLocal();
    const localProof = fullSnapshotDigest(local);
    const sync = mode === 'bidirectional' && !activeOperation(state)
      ? await observeReplicaState(state, local, categories, editTimes, record)
      : tools.localReplicaState(state, replicaIdentity);
    const passphrase = await resolvePassphrase();
    const source = await replicaSource(passphrase, sync, local);
    if (source.blocked) return source;
    const { remote, current, legacy } = source;
    const legacyChanged = legacy && sync.legacyRevision !== remote.revisionId;
    const firstJoin = !sync.appliedRevision || legacyChanged;
    const covered = categories.filter((category) => remote.categories.includes(category));
    const baseItems = tools.replicaBaselineItems(sync, covered);
    const omitted = scopeWithOmissions(local, remote, baseItems, categories);
    const effective = covered.filter((category) => !omitted.includes(category));
    const rejoin = firstJoin ? [] : effective.filter((category) => !sync.adopted[category]);
    const trusted = effective.filter((category) => sync.adopted[category]);
    const migrationOnly = legacy && !legacyChanged && !firstJoin && rejoin.length === 0 && mode === 'bidirectional';
    const seed = !remote.head && mode === 'bidirectional' && effective.length > 0;
    const uncovered = remote.head && !legacy && !firstJoin && mode === 'bidirectional' && rejoin.length === 0
      ? categories.filter((category) => !covered.includes(category) && !omitted.includes(category) && !sync.adopted[category]) : [];
    const categorySeed = uncovered.length > 0;
    const adoptingScope = categorySeed ? uncovered : rejoin.length > 0 ? rejoin : effective;
    const authoritative = firstJoin || rejoin.length > 0 || mode === 'follow-server' || legacy;
    if (remote.head && effective.length === 0 && !categorySeed && categories.length > 0) {
      return { blocked: { status: 'blocked', code: omitted.length ? 'local-capture-incomplete' : 'snapshot-coverage-incomplete',
        message: '无法完整核对当前选择的同步范围。', categories: omitted.length ? omitted : categories }, remoteRevision: remote.revisionId };
    }
    if (!remote.head && mode === 'bidirectional' && effective.length === 0 && categories.length > 0) {
      return { blocked: { status: 'blocked', code: 'local-capture-incomplete', message: '无法完整核对首次发布的同步范围。' } };
    }
    let replica = remote.replica;
    if (seed || categorySeed) {
      replica = tools.initialReplica({ base: remote.replica ?? undefined, items: local.items, blobs: local.blobs ?? new Map(),
        deviceId, categories: adoptingScope, omissions: local.replicaOmissions });
    } else if (!authoritative) {
      replica = tools.mergeReplicaEdits(remote.replica, sync.pending, trusted);
    }
    const publish = seed || categorySeed || migrationOnly
      || (!authoritative && tools.replicaLedgerDigest(replica) !== tools.replicaLedgerDigest(remote.replica));
    const target = replica ? tools.replicaView(replica) : null;
    const publicationCategories = migrationOnly ? remote.categories : adoptingScope;
    const archiveCategories = seed ? effective : [...new Set([...remote.categories, ...publicationCategories])].sort();
    const planObject = tools.replicaPlan({ plan, mode, local, remote, firstJoin, categorySeed,
      target, categories: migrationOnly ? [] : adoptingScope, publicationCategories, rejoin, publish, ledger: replica,
      omissions: categories.filter((category) => !effective.includes(category) && !uncovered.includes(category)) });
    const adoptionCategories = migrationOnly
      ? Object.keys(sync.adopted).filter((category) => state.settings.categories.includes(category) && sync.adopted[category] === remote.revisionId)
      : adoptingScope.filter((category) => !planObject.excluded.some(({ key }) =>
        [...local.items, ...(target?.items ?? [])].some((item) => item.key === key && itemCategory(item) === category)));
    const context = {
      passphrase, local, remote, overrides: [], sync, plan: planObject, requestedCategories: categories,
      peer: { rows: [], fingerprint: null, remoteDshVersion: remote.dshVersion },
      migration: null,
      replica: {
        ledger: replica, target, publish, current, legacy, migrationOnly, categorySeed,
        publishedEvents: publish && Object.entries(replica.clock).some(([author, sequence]) => sequence > (remote.replica?.clock[author] ?? 0)),
        archiveCategories, publicationCategories, adoptionCategories, firstImport: Boolean(remote.head && (firstJoin || rejoin.length > 0)),
        proof: { local: localProof, format: legacy ? 1 : 2, head: headObservation(remote.headRead), archiveCategories },
      },
    };
    return context;
  }

  function replicaPreviewResult(operation, state, context, observation) {
    if (context.blocked) {
      return { ...context.blocked, operation, syncProgress: replicaProgress(state, {
        code: context.blocked.code, remoteRevision: context.remoteRevision,
      }) };
    }
    const result = previewResult(operation, context.plan, observation, context, {
      syncProgress: replicaProgress(state, { remoteRevision: context.remote.revisionId, categories: context.requestedCategories,
        firstImport: context.replica.firstImport, code: describePlanBlock(context.plan)?.code }),
    });
    if (result.confirmation.required && result.status === 'noop') result.status = 'ready';
    return result;
  }

  async function replicaLocalStillMatches(context) {
    const observed = await captureLocal();
    return fullSnapshotDigest(observed) === context.replica.proof.local
      && stableStringify(observed.omissions) === stableStringify(context.local.omissions);
  }

  async function replicaHeadStillMatches(context) {
    const sourceStore = context.replica.legacy ? legacyStore : store;
    const current = await sourceStore.readHead({ allowMissingEtag: true });
    if (current.invalid || !sameHeadObservation(headObservation(context.remote.headRead), headObservation(current))) return false;
    if (!context.replica.legacy) return true;
    const currentBackup = await readReplicaObservation();
    return !currentBackup.invalid && !currentBackup.head;
  }

  async function finishReplicaNoop(state, context, operation, settings) {
    if (context.remote.head) {
      if (!(await replicaHeadStillMatches(context)) || !(await replicaLocalStillMatches(context))) {
        if (context.replica.firstImport || operation === 'restore') return staleResult(operation, 'observation-changed');
        return { replicaRetry: true };
      }
      state.replicaSync = context.sync;
      await completeOperation(state, {
        kind: operation, categories: context.replica.adoptionCategories,
        replicaAdoption: { replica: context.replica.ledger, categories: context.replica.adoptionCategories, legacy: context.replica.legacy },
        replicaSeal: context.remote.sealBytes ? sealRecord(context.remote.sealBytes, context.remote.revisionId) : undefined,
      }, context.remote.head);
      bindConnection(state);
    }
    state.settings = settings;
    const result = {
      status: 'noop', operation, planRevision: context.plan.revision, headGeneration: headGenerationOf(context.remote.headRead),
      headRevision: context.remote.revisionId ?? null, changed: { local: 0, remote: 0 }, summary: context.plan.summary,
      syncProgress: replicaProgress(state, { remoteRevision: context.remote.revisionId }),
    };
    recordResult(state, result);
    await writeState(state);
    lastPreview = null;
    return result;
  }

  async function runReplica(state, options, operation, { saved = null, recovering = false, recoverApproval = null } = {}) {
    const settings = normalizeSettings(state.settings);
    const mode = saved?.mode ?? normalizeMode(options.mode ?? settings.mode);
    const categories = saved?.categories ?? normalizeCategories(options.categories ?? settings.categories);
    if (operation === 'auto' && (!settings.follow || settings.intervalMinutes === 0)) {
      return { status: 'noop', operation, code: 'schedule-disabled', changed: { local: 0, remote: 0 }, syncProgress: replicaProgress(state) };
    }
    const pending = activeOperation(state);
    if (pending) return { ...operationFence(pending, operation), syncProgress: replicaProgress(state) };
    let remoteRevision = null;
    let firstImport = false;
    try {
      for (let retry = 0; retry < 4; retry += 1) {
        const context = await prepareReplica({ mode, categories, state, record: operation !== 'restore', editTimes: options.editTimes });
        if (context.blocked) return replicaPreviewResult(operation, state, context);
        remoteRevision = context.remote.revisionId ?? null;
        firstImport = context.replica.firstImport;
        const planObject = context.plan;
        const observation = observationOf({ planObject, context, mode, categories, choices: [], authority: 'server', state });
        const result = replicaPreviewResult(operation, state, context, observation);
        if (planObject.status === 'blocked') return result;
        if (saved && retry === 0) {
          const match = observationMatches(saved, context, planObject, { checkPlan: operation !== 'restore' });
          if (!match.ok) {
            lastPreview = null;
            return staleResult(operation, match.code, { syncProgress: result.syncProgress });
          }
        }
        const confirmation = result.confirmation;
        if (confirmation.waitingForInitialSnapshot) {
          return { ...result, status: 'noop', code: 'waiting-for-initial-snapshot' };
        }
        if (context.replica.migrationOnly && operation === 'auto') {
          return { ...result, status: 'noop', code: 'migration-awaiting-sync' };
        }
        if (recoverApproval && (retry !== 0 || recoverApproval.snapshot !== context.replica.proof.local
          || recoverApproval.legacy !== context.replica.legacy || recoverApproval.planRevision !== planObject.revision
          || !sameHeadObservation(recoverApproval.head, context.replica.proof.head))) {
          return staleResult(operation, 'observation-changed', { syncProgress: result.syncProgress });
        }
        if (confirmation.required) {
          const approved = retry === 0 && (recoverApproval || operation === 'restore' || (!recovering && operation !== 'auto'
            && (confirmation.seedRequired ? options.seed === true : options.confirmFirstPull === true)));
          if (!approved) {
            if (operation !== 'auto') lastPreview = observation;
            return { ...result, status: 'blocked', code: 'confirmation-required', requiredInput: confirmation.requiredInput,
              message: '首次导入或初始化同步空间需要明确确认。' };
          }
        }
        if (categories.length === 0) return { ...result, status: 'noop', code: 'no-categories' };
        const guarded = await desktopEffectGuard();
        if (guarded) return { ...guarded, operation, syncProgress: replicaProgress(state, { remoteRevision, transaction: guarded.transaction }) };
        if (context.replica.firstImport && !context.replica.publish && operation !== 'restore') {
          await store.cleanupProbeResidue?.();
        }
        bindConnection(state);
        state.replicaSync = context.sync;
        if (remoteRevision && !context.replica.legacy) context.sync.remoteRevision = remoteRevision;
        const reply = planObject.status === 'noop'
          ? await finishReplicaNoop(state, context, operation, settings)
          : await executePlan({ operation: operation === 'restore' ? 'restore' : mode === 'follow-server' ? 'follow' : 'apply',
            state, settings, planObject, context, saved: observation, passphrase: context.passphrase, mode,
            categories: planObject.categories, authority: 'server', choices: [] });
        if (reply.replicaRetry === true) continue;
        return { ...reply, operation, syncProgress: replicaProgress(state, {
          remoteRevision: context.sync.remoteRevision ?? reply.headRevision ?? remoteRevision, code: reply.code,
          transaction: reply.transaction, categories,
          firstImport: firstImport && !['noop', 'applied'].includes(reply.status),
        }) };
      }
      return { status: 'pending', operation, code: 'remote-changed', syncProgress: replicaProgress(state, { remoteRevision, code: 'remote-changed' }) };
    } catch (error) {
      const result = fault(operation, error);
      return { ...result, syncProgress: replicaProgress(state, { remoteRevision, firstImport, code: result.code }) };
    }
  }

  async function startReplica(operation, options = {}) {
    return exclusive(async () => {
      const state = await readState();
      if (operation === 'apply') {
        if (!lastPreview || options.revision !== lastPreview.planRevision) {
          return staleResult(operation, lastPreview ? 'revision-mismatch' : 'preview-missing', { syncProgress: replicaProgress(state) });
        }
        return runReplica(state, options, operation, { saved: lastPreview });
      }
      if (operation === 'restore') {
        const saved = lastPreview;
        if (!saved || !options.expectedHeadGeneration || !options.confirmationTag
          || options.expectedHeadGeneration !== saved.headGeneration || options.confirmationTag !== saved.confirmationTag) {
          return staleResult(operation, 'confirmation-missing-or-stale', { syncProgress: replicaProgress(state) });
        }
        return runReplica(state, options, operation, { saved: { ...saved, mode: 'follow-server' } });
      }
      return runReplica(state, options, operation);
    });
  }

  async function prepare({ mode, categories, choices = [], firstJoinAuthority: authority = firstJoinAuthority, state, bind = false }) {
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
    if (bind === true) bindConnection(state);
    const local = await captureLocal();
    const base = await readBase(passphrase, state);
    const threatened = omissionThreatenedKeys(local, [...(remote.items ?? []), ...(base.items ?? [])]);
    if (threatened.length > 0) {
      return {
        blocked: {
          status: 'blocked',
          code: 'local-capture-incomplete',
          message: '本机有未能完整观察的项，已暂停同步以避免误删或覆盖。',
          keys: threatened,
          omissions: local.omissions.map((entry) => ({
            category: entry.category ?? null,
            scope: publicScope(entry),
            reason: entry.reason ?? null,
            subject: entry.subject ?? null,
          })),
        },
      };
    }
    const overrides = detectLocalOverrides(state, local, remote);
    const planObject = buildContextPlan({ mode, categories, choices, firstJoinAuthority: authority, local, remote, base, peer, overrides, state });
    const blocked = await checkStructuralDeletes(planObject, local, remote);
    if (blocked) return { blocked };
    const migration = sourceMigration({ remote, peer, local });
    lastOverrides = overrides;
    return { passphrase, remote, peer, local, base, overrides, plan: planObject, migration };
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
      localDigest: localDigest(planObject, context.local, (context.overrides ?? []).map((entry) => entry.key)),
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
      coverage: context.local.coverage ?? null,
      migration: context.migration ?? null,
      rejoinCategories: planObject.rejoinCategories ?? [],
      releasedKeys: planObject.releasedKeys ?? [],
      ...(context.replica ? { replicaProof: { ...context.replica.proof, connectionId,
        omissions: context.local.omissions, adopted: context.sync.adopted } } : {}),
      vaultId,
    };
    observation.confirmationTag = confirmationTagOf(observation);
    return observation;
  }

  function observationMatches(saved, context, planObject, { checkPlan = true, omitKeys = [] } = {}) {
    const headGeneration = headGenerationOf(context.remote.headRead);
    if (saved.headGeneration !== headGeneration) return { ok: false, code: 'head-changed' };
    if ((saved.headRevision ?? null) !== (context.remote.head?.revision ?? null)) return { ok: false, code: 'head-changed' };
    if ((saved.headValidator ?? null) !== (context.remote.validator ?? null)) return { ok: false, code: 'head-changed' };
    if (saved.peerFingerprint !== context.peer.fingerprint) return { ok: false, code: 'peer-changed' };
    const effectiveOmit = [...new Set([...omitKeys, ...(saved.overrides ?? [])])];
    if (saved.localDigest !== localDigest(planObject, context.local, effectiveOmit)) return { ok: false, code: 'local-changed' };
    const savedOverrides = [...(saved.overrides ?? [])].sort();
    const currentOverrides = (context.overrides ?? []).map((entry) => entry.key).sort();
    if (savedOverrides.join('\u0000') !== currentOverrides.join('\u0000')) return { ok: false, code: 'override-changed' };
    if (JSON.stringify(saved.migration ?? null) !== JSON.stringify(context.migration ?? null)) return { ok: false, code: 'migration-changed' };
    if (JSON.stringify(saved.rejoinCategories ?? []) !== JSON.stringify(planObject.rejoinCategories ?? [])) return { ok: false, code: 'rejoin-changed' };
    if (JSON.stringify(saved.releasedKeys ?? []) !== JSON.stringify(planObject.releasedKeys ?? [])) return { ok: false, code: 'release-changed' };
    if (JSON.stringify(saved.coverage ?? null) !== JSON.stringify(context.local.coverage ?? null)) return { ok: false, code: 'coverage-changed' };
    if (context.replica && (!saved.replicaProof || saved.replicaProof.local !== context.replica.proof.local
      || saved.replicaProof.format !== context.replica.proof.format || saved.replicaProof.connectionId !== connectionId
      || !sameHeadObservation(saved.replicaProof.head, context.replica.proof.head)
      || stableStringify(saved.replicaProof.archiveCategories) !== stableStringify(context.replica.proof.archiveCategories)
      || stableStringify(saved.replicaProof.omissions) !== stableStringify(context.local.omissions)
      || stableStringify(saved.replicaProof.adopted) !== stableStringify(context.sync.adopted))) {
      return { ok: false, code: 'observation-changed' };
    }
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
    const confirmation = confirmationOf(planObject, context.migration);
    return {
      status: planObject.status === 'conflict' || planObject.status === 'blocked'
        ? planObject.status
        : (context.migration && planObject.mode !== 'follow-server' ? 'ready' : planObject.status),
      operation,
      code: describePlanBlock(planObject)?.code ?? null,
      message: describePlanBlock(planObject)?.message ?? null,
      plan: sanitizePlan(planObject),
      observation: sanitizeObservation(observation),
      migration: context.migration ?? null,
      confirmation,
      firstJoinKind: confirmation.kind,
      localOnly: localOnlyRows(context.local, planObject, context.overrides),
      guidance: planObject.guidance ?? (planObject.mode === 'follow-server'
        && planObject.firstJoin === true && planObject.digests?.remote === null
        ? {
          code: 'waiting-for-initial-snapshot',
          message: '服务器尚无快照；跟随模式只拉取，上传设备需切换为双向模式后重新预览并初始化发布。',
        }
        : null),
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
        if (v2) {
          const context = await prepareReplica({ mode, categories, state });
          if (context.blocked) {
            lastPreview = null;
            return replicaPreviewResult('preview', state, context);
          }
          const observation = observationOf({ planObject: context.plan, context, mode, categories, choices: [], authority: 'server', state });
          lastPreview = observation;
          return replicaPreviewResult('preview', state, context, observation);
        }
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
        const gate = freshApprovalOf(state);
        if (!gate) {
          freshApprovalAuthorization = null;
        } else if (options.automatic !== true) {
          // Preview is read-only: the authorization lives in this process,
          // bound to this gate's unique id, the exact plan revision and the
          // preview inputs. A conflict preview is a valid fresh approval; the
          // choices arrive at apply time and the existing recomputation
          // validates the complete set.
          const fresh = ['ready', 'noop', 'conflict'].includes(prepared.plan.status);
          freshApprovalAuthorization = fresh
            ? {
              gateId: typeof gate.id === 'string' ? gate.id : null,
              planRevision: observation.planRevision,
              mode,
              categories: Array.isArray(categories) ? [...categories] : categories,
              choices: (choices ?? []).map((entry) => ({ ...entry })),
              authority,
              at: nowIso(now),
            }
            : null;
        }
        trail('preview', prepared.plan.status, describePlanBlock(prepared.plan)?.code ?? null);
        return previewResult('preview', prepared.plan, observation, prepared);
      } catch (error) {
        if (v2) lastPreview = null;
        return fault('preview', error, v2 ? { syncProgress: replicaProgress(state, { code: describeError(error).code }) } : {});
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
    if (v2) return startReplica('apply', options);
    return exclusive(async () => {
      const state = await readState();
      try {
        const settings = normalizeSettings(state.settings);
        const pending = activeOperation(state);
        if (pending) return operationFence(pending, 'apply');
        const gate = freshApprovalOf(state);
        let consumeFreshApproval = false;
        if (gate) {
          if (options.automatic === true) {
            return {
              status: 'stale-preview',
              operation: 'apply',
              code: 'fresh-approval-required',
              message: '待重新预览的发布只能由用户显式确认；自动同步继续等待。',
            };
          }
          const authorization = freshApprovalAuthorization;
          if (authorization === null
            || typeof gate.id !== 'string' || gate.id.length === 0
            || authorization.gateId !== gate.id
            || authorization.planRevision !== options.revision
            || lastPreview === null
            || lastPreview.planRevision !== options.revision) {
            return staleResult('apply', 'fresh-approval-required', {
              message: '请先重新预览，再显式应用新生成的计划。',
            });
          }
          consumeFreshApproval = true;
        }
        const saved = lastPreview;
        if (!saved) return staleResult('apply', 'preview-missing');
        if (typeof options.revision !== 'string' || options.revision.length === 0) {
          return staleResult('apply', 'revision-missing');
        }
        if (options.revision !== saved.planRevision) {
          return staleResult('apply', 'revision-mismatch');
        }
        const mode = saved.mode;
        const categories = saved.categories;
        const savedChoices = saved.choices ?? [];
        const authority = saved.firstJoinAuthority ?? firstJoinAuthority;
        const migration = saved.migration ?? null;
        if (consumeFreshApproval) {
          // The authorization is scoped to the preview inputs that generated
          // it; a different mode, category set, choice set or authority is a
          // different approval.
          const authorization = freshApprovalAuthorization;
          const scoped = authorization !== null
            && authorization.mode === mode
            && JSON.stringify(authorization.categories ?? null) === JSON.stringify(categories ?? null)
            && JSON.stringify(authorization.choices ?? []) === JSON.stringify(savedChoices)
            && authorization.authority === authority;
          if (!scoped) {
            freshApprovalAuthorization = null;
            return staleResult('apply', 'fresh-approval-required', {
              message: '预览输入已变化，请重新预览后再应用。',
            });
          }
          if (!freshApprovalCovers(gate, categories)) {
            // A legitimate partial approval may apply its own scope, but the
            // gate keeps the categories it did not approve. Only one explicit
            // successful full-cover approval releases it.
            consumeFreshApproval = false;
          }
        }

        const prepared = await prepare({ mode, categories, choices: savedChoices, firstJoinAuthority: authority, state, bind: true });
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
          planObject = buildContextPlan({
            mode,
            categories,
            choices: [...savedChoices, ...extraChoices],
            firstJoinAuthority: authority,
            local: prepared.local,
            remote: prepared.remote,
            base: prepared.base,
            peer: prepared.peer,
            overrides: prepared.overrides,
            state,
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
            planRevision: planObject.revision,
            observation: sanitizeObservation(saved),
            confirmation: confirmationOf(planObject),
            localOnly: localOnlyRows(prepared.local, planObject, prepared.overrides),
          };
        }
        const confirmation = confirmationOf(planObject, migration);
        const confirmed = confirmation.required
          ? (confirmation.needsInitialPublication
            ? options.seed === true
            : options.confirmFirstPull === true)
          : true;
        if (migration && mode !== 'follow-server'
          && planObject.status !== 'blocked' && planObject.status !== 'conflict') {
          if (!confirmed) {
            return {
              status: 'blocked',
              operation: 'apply',
              code: 'confirmation-required',
              message: '快照来源版本升级需要显式确认后建立新快照。',
              confirmation,
              requiredInput: confirmation.requiredInput,
              plan: sanitizePlan(planObject),
              planRevision: planObject.revision,
              observation: sanitizeObservation(saved),
            };
          }
          const migrationBlocked = await desktopEffectGuard();
          if (migrationBlocked) return { ...migrationBlocked, operation: 'apply' };
          const migrationResult = await executePlan({
            operation: 'apply',
            state,
            settings,
            planObject,
            context: prepared,
            saved,
            passphrase: prepared.passphrase,
            mode,
            categories,
            authority,
            choices: savedChoices,
            forceRemotePublish: true,
            consumeFreshApproval,
          });
          if (consumeFreshApproval && (migrationResult.status === 'applied' || migrationResult.status === 'noop')) {
            freshApprovalAuthorization = null;
          }
          return migrationResult;
        }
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
        if (planObject.status === 'noop') {
          if (prepared.remote.head) advanceBase(state, prepared.remote.head.revision, planObject.categories ?? categories);
          const headForBase = null;
          await completeOperation(state, {
            kind: 'apply',
            consume: null,
            localActions: [],
            releasedKeys: planObject.releasedKeys ?? [],
            rejoinCategories: planObject.rejoinCategories ?? [],
          }, headForBase);
          const released = new Set(planObject.releasedKeys ?? []);
          if (released.size > 0) state.fieldOverrides = (state.fieldOverrides ?? []).filter((entry) => !released.has(entry.key));
          state.settings = settings;
          lastPreview = null;
          if (consumeFreshApproval) {
            state.freshApproval = null;
            freshApprovalAuthorization = null;
          }
          const result = {
            status: 'noop',
            operation: 'apply',
            planRevision: planObject.revision,
            headGeneration: headGenerationOf(prepared.remote.headRead),
            changed: { local: 0, remote: 0 },
            summary: planObject.summary,
            confirmation,
            migration: migration ?? null,
          };
          recordResult(state, result);
          await writeState(state);
          return result;
        }

        const desktopBlocked = await desktopEffectGuard();
        if (desktopBlocked) return { ...desktopBlocked, operation: 'apply' };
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
        const finalPlan = buildContextPlan({
          mode,
          categories,
          choices: [...savedChoices, ...extraChoices],
          firstJoinAuthority: authority,
          local: recheck.local,
          remote: recheck.remote,
          base: recheck.base,
          peer: recheck.peer,
          overrides: recheck.overrides,
          state,
        });
        if (finalPlan.revision !== planObject.revision) {
          return staleResult('apply', 'plan-changed');
        }

        const result = await executePlan({
          operation: 'apply',
          state,
          settings,
          planObject: finalPlan,
          context: recheck,
          saved,
          passphrase: recheck.passphrase,
          mode,
          categories,
          authority,
          choices: [...savedChoices, ...extraChoices],
          consumeFreshApproval,
        });
        if (consumeFreshApproval && (result.status === 'applied' || result.status === 'noop')) {
          freshApprovalAuthorization = null;
        }
        return result;
      } catch (error) {
        return fault('apply', error);
      }
    });
  }

  async function executePlan({ operation, state, settings, planObject, context, saved, passphrase, mode, categories, authority, choices, forceRemotePublish = false, consumeFreshApproval = false }) {
    const localActions = localActionsOf(planObject);
    const replacement = replacementOf(planObject, localActions);
    const replica = context.replica ?? null;
    const remoteMutations = replica ? planObject.sides.remote : planObject.items.filter((entry) => REMOTE_MUTATING.has(entry.action));
    const shouldPublish = replica ? replica.publish : remoteMutations.length > 0 || forceRemotePublish;
    const beforeRemote = replica?.current ?? context.remote;
    const targetBlobs = replica ? replica.target?.blobs : context.remote.snapshot?.blobs;
    const existing = activeOperation(state);
    if (existing) return operationFence(existing, operation);

    const approvedSnapshotDigest = fullSnapshotDigest(context.local);
    const approvedLocalDigest = localDigest(planObject, context.local);
    const approvedTransactionDigest = typeof desktop.localDigest === 'function'
      ? await desktop.localDigest()
      : null;
    const expectedAfterDigest = expectedLocalAfter(planObject, context.local);
    const expectedAfterSnapshotDigest = fullSnapshotAfter(planObject, context.local, targetBlobs ?? null);
    const desktopRequest = {
      planRevision: planObject.revision,
      expectedLocalDigest: approvedTransactionDigest ?? approvedLocalDigest,
      approvedSnapshotDigest,
      approvedLocalDigest,
      expectedAfterSnapshotDigest,
      dshVersion: context.local.dshVersion,
      actions: localActions.map(({ previousLocal, ...action }) => action),
      affected: affectedSet(localActions, context.local),
      retain: localActions.filter((action) => action.previousLocal !== null).map((action) => action.previousLocal),
      blobs: targetBlobs ?? null,
    };
    if ((replica ? localActions.length > 0 : shouldPublish || planObject.items.some(isRowDeletion)) && typeof desktop.preflight === 'function') {
      const preflight = await desktop.preflight(desktopRequest);
      if (preflight.status !== 'ready') {
        if (replica) {
          state.replicaSync.installFailure = preflight.code ?? 'desktop-preflight-failed';
          await writeState(state);
        }
        return {
          status: 'blocked',
          operation,
          code: preflight.code ?? 'desktop-preflight-failed',
          message: preflight.reason ?? 'Desktop 事务无法安全表达本次变更，已在发布前拒绝。',
          effect: preflight.effect,
          refusals: sanitizeRefusals(preflight.refusals),
          planRevision: planObject.revision,
        };
      }
    }

    let undo = null;
    if (planObject.status === 'ready' && localActions.length > 0) {
      try {
        const record = plan.createUndoRecord({ plan: planObject });
        undo = {
          record,
          planRevision: planObject.revision,
          revision: record.recordDigest ?? digestValue(record),
          blobs: retainedFileBlobs(context.local, localActions),
          at: nowIso(now),
          ...(replica?.firstImport ? { replicaImportCategories: replica.adoptionCategories } : {}),
        };
      } catch (error) {
        return fault(operation, error, { plan: sanitizePlan(planObject), planRevision: planObject.revision });
      }
    }

    if (replica && !(await replicaLocalStillMatches(context))) {
      return replica.firstImport ? staleResult(operation, 'local-changed-before-write') : { replicaRetry: true };
    }
    const op = {
      id: `op-${randomUUID()}`,
      kind: operation,
      vaultId,
      deviceId,
      phase: 'prepared',
      planRevision: planObject.revision,
      desktopAttemptId: `attempt-${randomUUID()}`,
      ...(supportsSyncAttempt() ? { desktopDispatch: 'not-started' } : {}),
      mode,
      categories: Array.isArray(categories) ? [...categories] : null,
      excludedKeys: (planObject.excluded ?? []).map((entry) => entry.key),
      firstJoinAuthority: authority,
      choices,
      localDshVersion: context.local.dshVersion,
      approvedHead: context.remote.head
        ? {
          revision: context.remote.head.revision ?? null,
          generation: context.remote.head.generation ?? null,
          validator: context.remote.validator ?? null,
          rawDigest: context.remote.headRead?.raw ? sha256Hex(Buffer.from(context.remote.headRead.raw)) : null,
        }
        : null,
      approvedSnapshotDigest,
      approvedLocalDigest,
      approvedTransactionDigest,
      expectedAfterDigest,
      expectedAfterSnapshotDigest,
      remoteBefore: {
        ...headObservation(shouldPublish ? beforeRemote.headRead : context.remote.headRead),
        peerFingerprint: context.peer.fingerprint,
      },
      target: null,
      committed: null,
      localActions,
      undo: operation === 'restore' ? null : undo,
      ...(operation === 'restore' ? { consume: 'restore', restoreRecord: undo } : {}),
      ...(replica ? {
        replicaAdoption: { replica: replica.ledger, categories: replica.adoptionCategories, legacy: replica.legacy && !shouldPublish },
        replicaDispatch: 'pending',
        replicaNeedsConfirmation: replica.firstImport || replica.categorySeed || operation === 'restore',
        replicaMigration: replica.migrationOnly,
        replicaPublishedEvents: replica.publishedEvents,
        ...(!shouldPublish && context.remote.sealBytes ? { replicaSeal: sealRecord(context.remote.sealBytes, context.remote.revisionId) } : {}),
        requestedCategories: context.requestedCategories,
      } : {}),
      rejoinCategories: planObject.rejoinCategories ?? [],
      releasedKeys: planObject.releasedKeys ?? [],
      reason: null,
      transaction: null,
      startedAt: nowIso(now),
    };
    state.operation = op;
    state.pending = null;
    lastPreview = null;
    await writeState(state);

    let remoteCommit = null;
    if (shouldPublish) {
      let entries;
      try {
        entries = await documents.encode({
          items: replica ? replica.target.items : targetRemoteItems(planObject, context.remote.items),
          previous: context.remote.snapshot,
          source: replica ? (replica.migrationOnly ? context.remote.snapshot.source
            : { ...context.local.source, dshVersion: context.local.dshVersion }) : context.local.source,
          readBlob: async (ref) => {
            const digest = typeof ref === 'string' && ref.startsWith('blob:') ? ref.slice('blob:'.length) : ref;
            if (replica) return targetBlobs?.get(digest);
            if (context.local.blobs && context.local.blobs.has(digest)) return context.local.blobs.get(digest);
            return desktop.readBlob(ref);
          },
          ...(replica ? {
            replica: replica.ledger,
            categories: replica.publicationCategories,
            publication: { vaultId, deviceId, parentRevision: beforeRemote.revisionId ?? null },
            omissions: replica.migrationOnly
              ? (await replicaTools()).replicaArchiveOmissions(context.remote.snapshot?.omissions)
              : context.local.archiveOmissions,
          } : {}),
        });
      } catch (error) {
        state.operation = null;
        await writeState(state);
        return fault(operation, error, { plan: sanitizePlan(planObject), planRevision: planObject.revision });
      }
      let sealed;
      try {
        sealed = await snapshots.pack(entries, passphrase);
      } catch (error) {
        state.operation = null;
        await writeState(state);
        return fault(operation, error, { plan: sanitizePlan(planObject), planRevision: planObject.revision });
      }
      const attemptedRevisionId = sha256Hex(sealed);
      op.target = { revisionId: attemptedRevisionId, sealedDigest: attemptedRevisionId,
        ...(replica ? { seal: Buffer.from(sealed).toString('base64') } : {}) };
      state.operation = op;
      await writeState(state);

      if (store.writeStrategy === null && typeof store.qualifyWriteStrategy === 'function') {
        let qualification;
        try {
          qualification = await store.qualifyWriteStrategy();
        } catch (error) {
          state.operation = null;
          await writeState(state);
          return fault(operation, error, { planRevision: planObject.revision });
        }
        if (qualification?.strategy === 'unsupported') {
          state.operation = null;
          await writeState(state);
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

      let headNow;
      try {
        headNow = replica ? await readReplicaObservation() : await store.readHead({ allowMissingEtag: true });
      } catch (error) {
        state.operation = null;
        await writeState(state);
        return fault(operation, error, { planRevision: planObject.revision });
      }
      if (headNow.invalid) {
        state.operation = null;
        await writeState(state);
        if (replica) return { ...(await replicaDamage(headNow, context.sync, passphrase)).blocked, operation };
        return { status: 'blocked', operation, code: 'head-invalid', message: '服务器同步指针在提交前变为无效。' };
      }
      const previousHead = headObservation(beforeRemote.headRead);
      const observedHead = headObservation(headNow);
      const validatorNow = observedHead.validator;
      if (!sameHeadObservation(previousHead, observedHead)) {
        state.operation = null;
        await writeState(state);
        if (replica) return { replicaRetry: true };
        const drift = previousHead.revision !== observedHead.revision || previousHead.generation !== observedHead.generation;
        return staleResult(operation, drift ? 'head-changed-before-write' : 'head-representation-changed', { planRevision: planObject.revision });
      }
      try {
        if (replica?.migrationOnly) {
          const legacyHead = await legacyStore.readHead({ allowMissingEtag: true });
          if (legacyHead.invalid || !sameHeadObservation(headObservation(context.remote.headRead), headObservation(legacyHead))) {
            state.operation = null;
            await writeState(state);
            return { replicaRetry: true };
          }
        } else if (!replica) {
          const peerNow = await readPeers(state, headNow.head);
          if (peerNow.fingerprint !== context.peer.fingerprint) {
            state.operation = null;
            await writeState(state);
            return staleResult(operation, 'peer-changed-before-write', { planRevision: planObject.revision });
          }
        }
        const localMatches = replica ? await replicaLocalStillMatches(context)
          : fullSnapshotDigest(await captureLocal()) === approvedSnapshotDigest;
        if (!localMatches) {
          state.operation = null;
          await writeState(state);
          if (replica && !planObject.firstJoin) return { replicaRetry: true };
          return staleResult(operation, 'local-changed-before-write', { planRevision: planObject.revision });
        }
      } catch (error) {
        state.operation = null;
        await writeState(state);
        return fault(operation, error, { planRevision: planObject.revision });
      }
      Object.assign(op.remoteBefore, observedHead);
      if (replica) op.phase = 'remote-pending';
      state.operation = op;
      await writeState(state);

      let published;
      try {
        published = await store.publish({ sealedBytes: sealed, deviceId, expectedEtag: validatorNow });
      } catch (error) {
        const mapped = describeError(error);
        if (mapped.code === 'network' || mapped.code === 'write-unknown') {
          op.phase = 'remote-pending';
          op.reason = mapped.code;
          state.operation = op;
          await writeState(state);
          return {
            status: 'unknown',
            operation,
            code: 'write-outcome-unknown',
            message: '无法确认服务器写入结果；本机未做修改，已保留待核对记录。',
            pending: sanitizePending(op),
            planRevision: planObject.revision,
          };
        }
        state.operation = null;
        await writeState(state);
        return fault(operation, error, { plan: sanitizePlan(planObject), planRevision: planObject.revision });
      }

      // The successful response owns this commit's identity. Persist it
      // before the read back: a pointer that no longer represents it must be
      // refused later, not adopted by a rebuilt coordinator.
      if (published?.status === 'applied' || published?.status === 'unchanged') {
        const identity = publishIdentityOf(published);
        if (identity !== null) {
          op.publishIdentity = identity;
          op.publishStrategy = publishStrategy();
          state.operation = op;
          await writeState(state);
        }
      }

      const reconciled = replica
        ? await reconcileReplicaPublish(published, op, passphrase)
        : await reconcilePublish({ published, attemptedRevisionId, context, op });
      if (reconciled.status === 'conflict-remote') {
        state.operation = null;
        await writeState(state);
        return replica ? { replicaRetry: true } : staleResult(operation, 'remote-changed', { planRevision: planObject.revision });
      }
      if (reconciled.status === 'unresolved') {
        // The publication happened but cannot be tied to this call, and the
        // local effect is provably absent. End read-only: never assign
        // op.committed, never run the writer, and keep the local approval
        // consumed by a fresh preview.
        state.operation = null;
        state.pending = null;
        lastPreview = null;
        armFreshApproval(state, op);
        const result = {
          status: 'stale-preview',
          operation,
          code: 'publication-unresolved',
          message: '这次发布的服务器结果无法与本次调用关联；服务器修订可用，本机未修改。请重新预览后再同步。',
          reconciled: 'unresolved',
          planRevision: planObject.revision,
        };
        recordResult(state, result);
        await writeState(state);
        return result;
      }
      if (reconciled.status === 'unknown') {
        op.phase = 'remote-pending';
        op.reason = reconciled.reason ?? 'write-outcome-unknown';
        state.operation = op;
        await writeState(state);
        return {
          status: 'unknown',
          operation,
          code: 'write-outcome-unknown',
          message: '无法确认服务器写入结果；本机未做修改，已保留待核对记录。',
          pending: sanitizePending(op),
          planRevision: planObject.revision,
        };
      }
      if (reconciled.status !== 'committed') {
        state.operation = null;
        await writeState(state);
        return fault(operation, reconciled.error ?? new SyncError('remote-data-invalid', '服务器写入失败。'), {
          plan: sanitizePlan(planObject),
          planRevision: planObject.revision,
        });
      }
      remoteCommit = reconciled;
      op.phase = 'remote-committed';
      op.committed = {
        generation: reconciled.head?.generation ?? null,
        revision: reconciled.revisionId ?? reconciled.head?.revision ?? null,
        validator: reconciled.validator ?? null,
        rawDigest: reconciled.rawDigest ?? (reconciled.head?.raw ? sha256Hex(Buffer.from(reconciled.head.raw)) : null),
      };
      op.reason = null;
      if (replica) {
        state.replicaSync.publishedRevision = op.committed.revision;
        state.replicaSync.remoteRevision = reconciled.latestRevision ?? op.committed.revision;
      }
      state.operation = op;
      await writeState(state);
    } else {
      op.phase = 'local-pending';
      state.operation = op;
      await writeState(state);
    }

    const headForBase = remoteCommit?.head ?? context.remote.head ?? null;
    const headGeneration = remoteCommit?.head?.generation ?? headGenerationOf(context.remote.headRead);
    let localApplied = { status: 'applied' };

    if (remoteCommit && !replica) {
      let headAfter;
      try {
        headAfter = await store.readHead({ allowMissingEtag: true });
      } catch (error) {
        op.reason = 'post-commit-read-failed';
        state.operation = op;
        await writeState(state);
        return { status: 'unknown', operation, code: 'post-commit-read-failed', message: '提交后无法重新读取服务器指针。', pending: sanitizePending(op), planRevision: planObject.revision };
      }
      const committedRevision = op.committed.revision;
      const afterValidator = headAfter.token ?? headAfter.revisionToken ?? headAfter.validator ?? headAfter.etag ?? null;
      const afterDigest = headAfter.raw ? sha256Hex(Buffer.from(headAfter.raw)) : null;
      const validatorMoved = op.committed.validator && afterValidator !== op.committed.validator;
      const rawMoved = op.committed.rawDigest
        ? (!afterDigest || afterDigest !== op.committed.rawDigest)
        : false;
      const transition = false;
      if (headAfter.invalid || headAfter.head?.revision !== committedRevision
        || (op.committed.generation && headAfter.head?.generation !== op.committed.generation)
        || (validatorMoved && !transition)
        || rawMoved) {
        op.phase = 'remote-committed';
        op.reason = 'remote-moved-after-commit';
        state.operation = op;
        await writeState(state);
        return { status: 'pending', operation, code: 'remote-moved-after-commit', message: '服务器在提交后又被其他设备改变，本机尚未应用；请恢复后重新预览。', pending: sanitizePending(op), planRevision: planObject.revision };
      }
      try {
        const peerAfter = await readPeers(state, headAfter.head);
        if (peerAfter.fingerprint !== context.peer.fingerprint) {
          op.reason = 'peer-changed-after-commit';
          state.operation = op;
          await writeState(state);
          return { status: 'pending', operation, code: 'peer-changed-after-commit', message: '设备版本在提交后变化，本机尚未应用。', pending: sanitizePending(op), planRevision: planObject.revision };
        }
      } catch (error) {
        op.reason = describeError(error).code;
        state.operation = op;
        await writeState(state);
        return { status: 'pending', operation, code: 'peer-recheck-failed-after-commit', message: '提交后无法重新验证设备版本，本机尚未应用。', pending: sanitizePending(op), planRevision: planObject.revision };
      }
    }

    if (localActions.length > 0) {
      if (replica) {
        let adjacentMatches;
        if (remoteCommit) {
          const adjacent = await store.readHead({ allowMissingEtag: true });
          adjacentMatches = !adjacent.invalid && sameHeadObservation(op.committed, headObservation(adjacent));
        } else {
          adjacentMatches = await replicaHeadStillMatches(context);
        }
        if (!adjacentMatches) {
          state.operation = null;
          await writeState(state);
          if (replica.firstImport || operation === 'restore') return staleResult(operation, 'head-changed-before-write');
          return { replicaRetry: true };
        }
      }
      const current = await captureLocal();
      const currentSnapshotDigest = fullSnapshotDigest(current);
      if (currentSnapshotDigest !== approvedSnapshotDigest || (replica && stableStringify(current.omissions) !== stableStringify(context.local.omissions))) {
        if (replica) {
          state.operation = null;
          await writeState(state);
          if (replica.firstImport || operation === 'restore') return staleResult(operation, 'local-changed-before-write');
          return { replicaRetry: true };
        }
        op.reason = 'local-changed-after-approval';
        state.operation = op;
        await writeState(state);
        return { status: 'pending', operation, code: 'local-changed-after-approval', message: '本机在预览后发生变化，已停止应用。', pending: sanitizePending(op), planRevision: planObject.revision };
      }
      if (approvedTransactionDigest !== null && typeof desktop.localDigest === 'function') {
        const transactionNow = await desktop.localDigest();
        if (transactionNow !== approvedTransactionDigest) {
          op.reason = 'transaction-state-changed-after-approval';
          state.operation = op;
          await writeState(state);
          return { status: 'pending', operation, code: 'transaction-state-changed-after-approval', message: 'Desktop 事务控制文件在预览后变化，已停止应用。', pending: sanitizePending(op), planRevision: planObject.revision };
        }
      }
      op.phase = 'local-pending';
      if (replica && !supportsSyncAttempt()) op.replicaDispatch = 'dispatched';
      state.operation = op;
      await writeState(state);
      const applied = await writeThroughDesktop(op, desktopRequest, planObject.revision, state);
      if (op.desktopTransactionId) {
        state.operation = op;
        await writeState(state);
      }
      const mapped = await mapLocalApply({
        result: applied,
        state,
        operation: op,
        planObject,
        context,
        expectedAfterDigest,
        remotePublished: remoteCommit !== null,
        headForBase,
      });
      if (mapped) {
        await writeState(state);
        return { ...mapped, operation, planRevision: planObject.revision, headGeneration, replacement };
      }
      localApplied = { status: 'applied' };
    }

    if (state.operation !== null) {
      const remoteOnly = replica && remoteCommit && localActions.length === 0;
      if (remoteOnly) {
        const scope = replica.adoptionCategories.filter((category) => context.sync.adopted[category]);
        if (scope.length > 0) await captureReplicaBeforeAdoption(state, op, scope, false);
      }
      await completeOperation(state, remoteOnly ? { ...op, replicaPreservePending: true } : op, headForBase);
    }
    if (operation !== 'restore') state.undo = undo ?? state.undo;
    if (replica && remoteCommit?.latestRevision) {
      state.replicaSync.remoteRevision = remoteCommit.latestRevision;
      rememberReplicaSeal(state.replicaSync, remoteCommit.current);
    }
    state.settings = settings;
    lastPreview = null;

    const result = {
      status: 'applied',
      operation,
      planRevision: planObject.revision,
      headGeneration,
      headRevision: headForBase?.revision ?? null,
      changed: { local: localActions.length, remote: remoteMutations.length },
      migration: replica?.migrationOnly === true || Boolean(forceRemotePublish && remoteMutations.length === 0),
      replacement,
      summary: planObject.summary,
      undoRevision: operation === 'restore' ? null : undo?.revision ?? null,
      ...(operation === 'restore' ? { restoreRevision: undo?.revision ?? null } : {}),
      transaction: localApplied.transaction ?? null,
      plan: sanitizePlan(planObject),
    };
    // A confirmed explicit approval consumes the gate in the same durable
    // write that records the completion, base and undo.
    if (consumeFreshApproval) state.freshApproval = null;
    recordResult(state, result);
    await writeState(state);
    return result;
  }

  async function completeOperation(state, op, headForBase) {
    const scope = completionCategoriesOf(op);
    if (op.replicaAdoption && headForBase?.revision) {
      const tools = await replicaTools();
      const sync = tools.localReplicaState(state, replicaIdentity);
      const legacyRevision = sync.legacyRevision;
      const legacyHeadDigest = op.approvedHead?.rawDigest;
      const publishedDigest = op.target?.sealedDigest;
      const adoptedCategories = op.replicaAdoption.categories;
      const migratedAdoptedSource = store.singleFile === true && op.replicaMigration === true
        && op.mode === 'bidirectional' && op.remoteBefore?.revision === null
        && typeof legacyRevision === 'string' && legacyRevision === op.approvedHead?.revision
        && typeof legacyHeadDigest === 'string' && sync.appliedRevision === legacyRevision
        && adoptedCategories.length > 0 && adoptedCategories.every((category) => sync.adopted[category] === legacyRevision)
        && publishedDigest === headForBase.revision && sync.publishedRevision === publishedDigest;
      tools.adoptReplica(sync, { revision: headForBase.revision, ...op.replicaAdoption,
        preservePending: op.replicaMigration === true || op.replicaPreservePending === true });
      state.replicaSync = sync;
      if (!op.replicaAdoption.legacy) {
        const verified = operationSeal(op, headForBase.revision);
        if (verified) sync.lastVerifiedSeal = verified;
        advanceBase(state, headForBase.revision, adoptedCategories);
        if (migratedAdoptedSource && sync.appliedRevision === publishedDigest && state.legacyCleanup == null) {
          state.legacyCleanup = {
            legacyRevision, legacyHeadDigest, publishedDigest,
            adoptedRevision: sync.appliedRevision, adoptedCategories: [...adoptedCategories],
            probeId: randomUUID(), status: 'pending',
          };
        }
      }
    } else if (!v2 && scope !== undefined && headForBase?.revision) {
      advanceBase(state, headForBase.revision, scope);
    }
    if (op.consume === 'undo' || op.consume === 'restoreUndo') {
      const record = op.consume === 'undo' ? state.undo : state.restoreUndo;
      if (v2 && record?.replicaImportCategories?.length) {
        const tools = await replicaTools();
        const sync = tools.localReplicaState(state, replicaIdentity);
        tools.forgetReplicaScopes(sync, record.replicaImportCategories);
        state.replicaSync = sync;
      }
      if (op.consume === 'undo') state.undo = null;
      else state.restoreUndo = null;
    } else if (op.consume === 'restore') state.restoreUndo = op.restoreRecord ?? state.restoreUndo;
    else state.undo = op.undo ?? state.undo;
    if (!v2 && (op.kind === 'apply' || op.kind === 'follow')) {
      updateFieldLedgerFromActions(state, op.localActions ?? [], op.releasedKeys ?? []);
      const doneRejoin = new Set(op.rejoinCategories ?? []);
      state.rejoinCategories = (state.rejoinCategories ?? []).filter((category) => !doneRejoin.has(category));
    }
    state.operation = null;
    state.pending = null;
    state.localTransaction = null;
    state.resumeFollow = null;
  }

  /**
   * The pending Desktop journal that belongs to this operation, if any.
   *
   * A writer that answered "unknown" may still have parked a transaction for
   * a later activation. Such a transaction is not done: the local bytes it
   * wrote are not a completion proof. The journal is tied to this operation
   * by the bound transaction identity, or — when no identity was bound — by
   * naming this exact plan revision.
   *
   * The result distinguishes three states, because "the status could not be
   * read" is not the same as "there is no pending transaction":
   *
   * - `{ state: 'journal', journal }` — a matching pending journal exists;
   * - `{ state: 'none' }` — the status was observable and has no matching
   *   pending transaction;
   * - `{ state: 'unobservable' }` — the status could not be read, so a parked
   *   transaction can neither be confirmed nor excluded.
   */
  /**
   * Whether a Desktop journal belongs to this operation.
   *
   * A journal is matched when it carries this call's durable wire identity.
   * A legacy durable record has no attempt identity, so its bare plan
   * revision is ambiguous: such a journal is only matched when the operation
   * already carries that very transaction id.
   */
  function journalBelongsToOperation(op, journal) {
    if (!journal || typeof journal !== 'object' || typeof journal.id !== 'string' || journal.id.length === 0) return false;
    const wirePlanRevision = attemptPlanRevision(op);
    if (typeof wirePlanRevision !== 'string' || journal.planRevision !== wirePlanRevision) return false;
    const attempt = typeof op.desktopAttemptId === 'string' && op.desktopAttemptId.length > 0 ? op.desktopAttemptId : null;
    if (attempt === null) {
      // A legacy record: the plan revision alone cannot identify the call.
      const bound = typeof op.desktopTransactionId === 'string' && op.desktopTransactionId.length > 0;
      return bound && op.desktopTransactionId === journal.id;
    }
    return true;
  }

  /**
   * Whether the record holds evidence that a conditional write succeeded.
   *
   * The identity captured at the successful conditional write, or the full
   * observation of a completed commit, is that evidence. A record with it may
   * not be reported as never written.
   */
  function publicationWasConfirmed(op) {
    if (op.publishIdentity !== undefined) return true;
    const committed = op.committed ?? null;
    return Boolean(committed && typeof committed.revision === 'string'
      && typeof committed.generation === 'string' && committed.generation.length > 0
      && typeof committed.validator === 'string' && committed.validator.length > 0
      && typeof committed.rawDigest === 'string' && committed.rawDigest.length > 0);
  }

  /**
   * Whether the current pointer still represents the commit this operation
   * published, before its approved local write is replayed.
   *
   * The recorded raw digest of the commit must match the pointer's bytes, and
   * the validator captured with the actual write mode must hold. A record
   * that published nothing has nothing to check.
   */
  function publishedPointerStillOwns(op, headRead) {
    const identity = op.publishIdentity ?? null;
    const committed = op.committed && typeof op.committed.revision === 'string' ? op.committed : null;
    if (identity === null && committed === null) return true;
    if (headRead === null || headRead?.invalid) return false;
    const observed = headObservation(headRead);
    if (committed !== null) {
      if (observed.revision !== committed.revision) return false;
      if (typeof committed.rawDigest === 'string' && committed.rawDigest.length > 0
        && observed.rawDigest !== committed.rawDigest) return false;
    } else if (observed.revision !== identity.revision) {
      return false;
    }
    if (identity !== null && !publishObservationMatches(identity, headRead, op.publishStrategy ?? null)) return false;
    return true;
  }

  /**
   * The fresh local before-image and Desktop observation of a publication
   * that never received a success identity.
   *
   * A missing identity means the pointer cannot be tied to the commit, so the
   * publication is only accounted for when the local effect provably did not
   * apply: the fresh raw and semantic before-images are still the approved
   * ones, and one Desktop observation shows neither an active journal nor a
   * completed record that names this call.
   *
   * The result keeps "provably unchanged" apart from "evidence unavailable
   * right now", so a temporary read failure is never mistaken for a rejected
   * representation.
   */
  async function publicationBeforeImageEvidence(op) {
    if (!isRemoteOnlyPublish(op)) {
      let localNow;
      try { localNow = await captureLocal(); } catch { return { state: 'unavailable', reason: 'local-capture-unavailable' }; }
      if (!localNow || fullSnapshotDigest(localNow) !== op.approvedSnapshotDigest) {
        return { state: 'changed', reason: 'local-before-image-changed' };
      }
      if (typeof op.approvedTransactionDigest === 'string' && op.approvedTransactionDigest.length > 0) {
        let rawNow;
        try { rawNow = await desktop.localDigest(); } catch { return { state: 'unavailable', reason: 'local-digest-unavailable' }; }
        if (rawNow !== op.approvedTransactionDigest) {
          return { state: 'changed', reason: 'local-before-image-changed' };
        }
      }
    }
    if (typeof desktop.status === 'function') {
      let status;
      try { status = await desktop.status(); } catch { return { state: 'unavailable', reason: 'desktop-status-unavailable' }; }
      if (!statusWithoutActiveTransaction(status)) return { state: 'effect-possible', reason: 'desktop-transaction-active' };
      if (statusShowsThisCallCommitted(status, op)) return { state: 'effect-possible', reason: 'desktop-record-names-call' };
    }
    return { state: 'unchanged' };
  }

  /**
   * Whether the candidate revision is readable and decryptable right now.
   */
  async function revisionEvidence(revisionId) {
    try {
      const revision = await store.readRevision(revisionId);
      const entries = await snapshots.unpack(revision.bytes, await resolvePassphrase());
      const document = await documents.decode(entries);
      if (!Array.isArray(document.items)) return { state: 'unavailable', reason: 'revision-undecodable' };
      return { state: 'readable' };
    } catch {
      return { state: 'unavailable', reason: 'revision-unavailable' };
    }
  }

  /**
   * The one conservative decision for a publication without a success
   * identity. The immediate read back and the restarted recovery both use it;
   * a caller never invents its own fallback.
   *
   * - `remote-only`: a remote-only publication whose local state is proven
   *   unchanged and whose candidate revision is readable. It may settle
   *   read-only.
   * - `mixed-unchanged`: a publication with a local write whose local state is
   *   proven unchanged. It may only end in the read-only re-preview terminal;
   *   it never authorizes the local writer.
   * - `pending`: the evidence is unavailable or says a local effect may
   *   exist. The record keeps its fence and its original reason, and the
   *   decision is retried on a later read.
   */
  async function classifyUncorrelatedPublication(op, revisionId) {
    const local = await publicationBeforeImageEvidence(op);
    if (local.state !== 'unchanged') return { kind: 'pending', reason: local.reason };
    const revision = await revisionEvidence(revisionId);
    if (revision.state !== 'readable') return { kind: 'pending', reason: revision.reason };
    return { kind: isRemoteOnlyPublish(op) ? 'remote-only' : 'mixed-unchanged' };
  }

  /**
   * The persisted fresh-approval gate.
   *
   * A mixed publication that cannot be correlated with its response is
   * neither a success nor a failure: the remote candidate is available and
   * the local state is unchanged. The record closes read-only, but the next
   * local write must come from a newly generated explicit preview and
   * approval. Automatic ticks and follower pulls may preview but must not
   * consume this state.
   *
   * The durable marker only says that a fresh approval is required. The
   * authorization itself is the preview generated in this process: preview is
   * read-only and must not rewrite coordinator.json, so its evidence lives in
   * memory and is bound to this gate's unique id and to the exact preview
   * inputs. A rebuilt coordinator starts without it and asks for a new
   * preview.
   */
  let freshApprovalAuthorization = null;

  function freshApprovalOf(state) {
    const gate = state?.freshApproval;
    return gate && typeof gate === 'object' && !Array.isArray(gate) ? gate : null;
  }

  /**
   * The minimum relevant category scope of an operation that never finished.
   *
   * The unapplied local effects decide it: those are the writes a fresh
   * approval would authorize. Without that evidence the plan's category set is
   * used, and without either the reader treats the gate as full scope.
   */
  function relevantFreshApprovalCategories(op) {
    const fromActions = (op?.localActions ?? [])
      .map((action) => action?.item?.category ?? action?.previousLocal?.category ?? action?.kind)
      .filter((category) => FULL_CATEGORIES.includes(category));
    if (fromActions.length > 0) return [...new Set(fromActions)];
    const fromPlan = Array.isArray(op?.categories)
      ? op.categories.filter((category) => FULL_CATEGORIES.includes(category))
      : [];
    if (fromPlan.length > 0) return fromPlan;
    return null;
  }

  /**
   * The categories a gate still requires. A historical gate written before
   * the scope was recorded carries no evidence, so the conservative full
   * scope is required.
   */
  function requiredFreshApprovalCategories(gate) {
    const stored = Array.isArray(gate?.categories)
      ? gate.categories.filter((category) => FULL_CATEGORIES.includes(category))
      : [];
    return stored.length > 0 ? stored : [...FULL_CATEGORIES];
  }

  /**
   * Whether an approved category selection covers every category the gate
   * still requires. A partial approval may legitimately apply its own scope,
   * but it does not consume the gate for the categories it did not approve.
   */
  function freshApprovalCovers(gate, categories) {
    const required = requiredFreshApprovalCategories(gate);
    const approved = categories === null || categories === undefined
      ? [...FULL_CATEGORIES]
      : (Array.isArray(categories) ? categories : []);
    return required.every((category) => approved.includes(category));
  }

  function armFreshApproval(state, op) {
    // A new gate can never shrink the outstanding scope: every category an
    // earlier gate still requires stays required, and a historical gate
    // without scope evidence is conservatively full. The new operation's own
    // affected categories are added on top.
    const previous = freshApprovalOf(state);
    const carried = previous === null ? [] : requiredFreshApprovalCategories(previous);
    const affected = relevantFreshApprovalCategories(op) ?? [...FULL_CATEGORIES];
    const categories = [...new Set([...carried, ...affected])]
      .filter((category) => FULL_CATEGORIES.includes(category))
      .sort();
    state.freshApproval = {
      id: `gate-${randomUUID()}`,
      scope: 'apply',
      reason: 'publication-unresolved',
      at: nowIso(now),
      operationId: typeof op?.id === 'string' ? op.id : null,
      planRevision: typeof op?.planRevision === 'string' ? op.planRevision : null,
      targetRevision: typeof op?.target?.revisionId === 'string' ? op.target.revisionId : null,
      categories,
    };
    // A preview authorization belongs to the gate it was generated under; the
    // rotated gate id means it can never be reused for this one.
    freshApprovalAuthorization = null;
  }

  /**
   * Whether a Desktop observation shows that this operation committed.
   *
   * A negative settlement - "this write never happened" - may only be
   * reported when the observation shows neither an active transaction nor any
   * evidence that this call committed. A proof that names this call's wire
   * identity counts even when it cannot be verified: a contradictory or
   * unverifiable observation must never be read as "not applied".
   */
  function statusShowsThisCallCommitted(status, op) {
    const committed = status?.lastCommitted ?? null;
    if (!committed || typeof committed !== 'object') return false;
    const bound = typeof op.desktopTransactionId === 'string' && op.desktopTransactionId.length > 0
      ? op.desktopTransactionId
      : null;
    if (bound !== null && committed.transactionId === bound) return true;
    const proof = committed.proof ?? null;
    if (!isPlainObject(proof)) return false;
    const wire = attemptPlanRevision(op);
    return typeof proof.planRevision === 'string' && proof.planRevision.length > 0 && proof.planRevision === wire;
  }

  /**
   * Whether a Desktop status may be used to settle a local effect.
   *
   * The status object that carries the proof or the receipt is also the only
   * observation of the Desktop's own transactions: an active journal - even
   * one that belongs to another call - may have written the local bytes, and
   * an invalid or unreadable journal proves nothing. The rule is checked on
   * that very object, so no transaction can appear between the check and the
   * read of the proof.
   */
  function statusWithoutActiveTransaction(status) {
    if (!status || typeof status !== 'object') return false;
    if (status.invalidJournal === true) return false;
    const journal = status.transaction ?? null;
    if (!journal || typeof journal !== 'object') return true;
    // A journal that is already committed is not waiting for anything.
    return journal.state === 'committed';
  }

  /**
   * The Desktop ownership state for one operation, classified once.
   *
   * - 'matched-journal': the Desktop holds this call's pending journal;
   * - 'unmatched-journal': the Desktop holds a pending journal that is not
   *   this call's, so local bytes cannot be attributed to this call;
   * - 'absent': the Desktop holds no pending journal;
   * - 'unobservable': the Desktop state could not be read.
   *
   * Every recovery entry point uses this classification, so an unmatched or
   * unreadable Desktop state can never produce a completion, a base advance
   * or an undo.
   */
  async function desktopOwnership(op) {
    if (typeof desktop.status !== 'function') return { state: 'absent', status: null, journal: null };
    let status;
    try { status = await desktop.status(); } catch { return { state: 'unobservable', status: null, journal: null }; }
    if (!status || typeof status !== 'object') return { state: 'unobservable', status: null, journal: null };
    if (status.invalidJournal === true) return { state: 'unobservable', status: null, journal: null };
    const journal = status.transaction ?? null;
    if (!journal || typeof journal !== 'object') return { state: 'absent', status, journal: null };
    if (journal.state === 'committed') return { state: 'absent', status, journal: null };
    if (journalBelongsToOperation(op, journal)) return { state: 'matched-journal', status, journal };
    return { state: 'unmatched-journal', status, journal };
  }

  /**
   * Whether a value is a usable raw image digest. The Desktop contract uses
   * `sha256:<hex>`; a digest without the prefix is accepted as well so the
   * shape stays the Desktop's business, not the coordinator's.
   */
  function isDigestValue(value) {
    if (typeof value !== 'string' || value.length === 0) return false;
    return /^(sha256:)?[0-9a-f]{64}$/.test(value);
  }

  /**
   * A proof that an ordinary commit belongs to this call.
   *
   * Two shapes are accepted:
   *
   * - the writer's own transaction id, which this call received directly;
   * - M13's `status().lastCommitted.proof`, which carries the wire plan
   *   revision, the approved semantic digests and the raw after-image of an
   *   ordinary committed apply. The proof must name this call's durable wire
   *   identity and its after-image must match the live control image.
   *
   * A bare committed transaction id is not a proof: it only says that some
   * transaction appeared.
   */
  async function correlatedCommitProof(op, desktopStatus = null, observedStatus = null) {
    let status = desktopStatus;
    if (status === null) {
      if (typeof desktop.status !== 'function') return { ok: false, code: 'desktop-commit-unproven' };
      try { status = await desktop.status(); } catch { return { ok: false, code: 'desktop-status-unreadable' }; }
      if (!status || typeof status !== 'object') return { ok: false, code: 'desktop-status-unreadable' };
    }
    // The status that carries the proof is also the only observation of the
    // Desktop's own transactions: an active journal may have written the
    // local bytes, so the proof may not be consumed across one. The check
    // runs on that very object - there is no refetch between the check and
    // the read of the proof. A status the caller observed earlier must be
    // free of an active transaction as well.
    if (!statusWithoutActiveTransaction(status)) {
      return { ok: false, code: 'desktop-transaction-unverified' };
    }
    if (observedStatus !== null && !statusWithoutActiveTransaction(observedStatus)) {
      return { ok: false, code: 'desktop-transaction-unverified' };
    }
    const committed = status.lastCommitted ?? null;
    if (!committed || typeof committed.transactionId !== 'string') return { ok: false, code: 'desktop-commit-unproven' };
    // A proof that is present but unusable is not "no proof": it never falls
    // through to the writer's own id. Only an absent proof — a Desktop that
    // predates the ordinary proof contract — may be stood in for by the id
    // this call's writer returned.
    if (committed.proof !== undefined) {
      if (!isPlainObject(committed.proof)) return { ok: false, code: 'desktop-commit-unproven' };
      const proof = committed.proof;
      const semantic = ['approvedSnapshotDigest', 'approvedLocalDigest', 'expectedAfterSnapshotDigest'];
      const bound = typeof op.desktopTransactionId === 'string' && op.desktopTransactionId.length > 0
        ? op.desktopTransactionId
        : null;
      // The proof must name this call. A per-call record names it through
      // its durable wire identity, which the plan revision check above
      // compares. A legacy record without a call identity carries only the
      // bare approved plan revision, and an independent call with the same
      // plan and the same images is indistinguishable from it - such a
      // record may only be settled by the transaction it is already bound
      // to.
      const attempt = typeof op.desktopAttemptId === 'string' && op.desktopAttemptId.length > 0
        ? op.desktopAttemptId
        : null;
      const attributable = attempt !== null || (bound !== null && bound === proof.id);
      const matches = proof.verificationState === 'verified'
        && proof.identityVersion === 1
        && proof.direction === 'apply'
        && proof.planRevision === attemptPlanRevision(op)
        && proof.dshVersion === op.localDshVersion
        && proof.id === committed.transactionId
        && (bound === null || bound === proof.id)
        && attributable
        && semantic.every((field) => typeof proof[field] === 'string' && proof[field] === op[field])
        && isDigestValue(proof.rawAfterDigest);
      if (!matches) return { ok: false, code: 'desktop-commit-unproven' };
      // The proof's raw before-image comes from the verified persistent image
      // of this transaction; it must be a usable digest and it must be the
      // exact image this operation approved. A missing, unusable or different
      // image never completes the operation.
      if (!isDigestValue(proof.rawBeforeDigest) || !isDigestValue(op.approvedTransactionDigest)) {
        return { ok: false, code: 'desktop-commit-unproven' };
      }
      if (proof.rawBeforeDigest !== op.approvedTransactionDigest) {
        return { ok: false, code: 'desktop-before-image-unverified' };
      }
      // The proof's raw after-image is the image the commit produced at that
      // time. The consumer has to read the *current* control image back and
      // compare it: a proof alone, a missing digest, an unreadable digest or
      // a stale digest never completes the operation.
      if (typeof desktop.localDigest !== 'function') {
        return { ok: false, code: 'desktop-local-digest-unavailable' };
      }
      let controlDigest = null;
      try { controlDigest = await desktop.localDigest(); } catch { controlDigest = null; }
      if (!isDigestValue(controlDigest)) {
        return { ok: false, code: 'desktop-local-digest-unavailable' };
      }
      if (controlDigest !== proof.rawAfterDigest) {
        return { ok: false, code: 'desktop-after-image-unverified' };
      }
      return { ok: true, code: 'desktop-commit-proof-verified', transactionId: committed.transactionId };
    }
    // No correlated proof: only the writer's own id for this call can stand in.
    if (!hasTrustedIdentity(op)) return { ok: false, code: 'desktop-commit-unproven' };
    if (op.desktopIdentitySource === 'writer' && committed.transactionId === op.desktopTransactionId) {
      return { ok: true, code: 'desktop-commit-verified', transactionId: committed.transactionId };
    }
    return { ok: false, code: 'desktop-commit-unproven' };
  }

  /**
   * Whether the operation is a legacy durable record that predates the
   * per-call attempt identity.
   *
   * A legacy record carries no attempt identity, so its journal matched only
   * the bare plan revision and its raw after-image came from the same
   * offline activation path. It is still honoured, but only through the
   * legacy evidence rules — never through the modern ordinary proof path.
   */
  function isLegacyBoundRecord(op) {
    return typeof op.desktopAttemptId !== 'string' || op.desktopAttemptId.length === 0;
  }

  /**
   * Whether the operation holds an identity that was observed for this call:
   * the writer's own transaction id, or a verified journal.
   */
  function hasTrustedIdentity(op) {
    if (typeof op.desktopTransactionId !== 'string' || op.desktopTransactionId.length === 0) return false;
    if (op.desktopIdentitySource === 'writer' || op.desktopIdentitySource === 'journal') return true;
    // A legacy durable record has no source field; it only ever carried an
    // identity that its own call observed.
    return isLegacyBoundRecord(op);
  }

  function replicaEffectsObserved(op, capture) {
    return !op.replicaAdoption || omissionThreatenedKeys(capture, op.localActions.flatMap((action) =>
      [action.item, action.previousLocal].filter(Boolean))).length === 0;
  }

  async function settleReplicaWithNewEdits(state, op, local, desktopStatus) {
    if (!replicaEffectsObserved(op, local) || !sameVersionIdentity(local.dshVersion, op.localDshVersion)) return null;
    const index = localIndex(local);
    if (!op.localActions.every((action) => sameSlot(index.get(action.key), action.item))) return null;
    const proof = isDeferredOperation(op)
      ? await verifyReceiptProof(op, desktopStatus)
      : await correlatedCommitProof(op, desktopStatus);
    if (!proof.ok || (!isDeferredOperation(op) && proof.code !== 'desktop-commit-proof-verified')) return null;
    const revision = op.committed?.revision ?? op.remoteBefore.revision;
    await completeOperation(state, op, { revision });
    if (state.settings.mode === 'bidirectional') {
      await observeReplicaState(state, local, state.settings.categories, null, false);
    }
    const result = { status: 'applied', operation: 'recover', code: proof.code, recovered: true, headRevision: revision,
      undoRevision: op.undo?.revision ?? null, restoreRevision: op.restoreRecord?.revision ?? null,
      syncProgress: replicaProgress(state) };
    recordResult(state, result);
    await writeState(state);
    lastPreview = null;
    return result;
  }

  async function mapLocalApply({ result, state, operation: op, planObject, context, expectedAfterDigest, remotePublished, headForBase, replayPhase = null }) {
    const status = result?.status;
    const transaction = transactionFromResult(result);
    const preDigest = localDigest(planObject, context.local);
    const replayRefusal = replayPhase !== null && status === 'rejected';
    const refusalCode = typeof result?.code === 'string' ? result.code : null;
    if (replayPhase === null && status === 'rejected' && op.desktopSyncAttempt) {
      let retired = null;
      try { retired = await desktop.retireSyncAttempt(op.desktopSyncAttempt); } catch { retired = null; }
      if (retired?.status !== 'retired' || retired.planRevision !== attemptPlanRevision(op)
        || retired.planRevision !== op.desktopSyncAttempt.planRevision || retired.token !== op.desktopSyncAttempt.token) {
        op.phase = 'local-unknown';
        op.reason = refusalCode ?? 'apply-outcome-unknown';
        op.transaction = { state: 'unknown', reason: op.reason, restartRequired: false };
        state.operation = op;
        return { status: 'unknown', code: 'desktop-transaction-unverified',
          message: '本机写入被拒绝，但无法确认该写入没有生效，保持待核对记录。',
          pending: sanitizePending(op), transaction: op.transaction, refusals: sanitizeRefusals(result?.refusals) };
      }
    }
    const driftRefusal = new Set(['plan-mismatch', 'local-changed-after-approval', 'sync-attempt-retired']).has(refusalCode);
    let replayAbsenceProven = false;
    if (replayRefusal && driftRefusal && op.desktopSyncAttempt
      && typeof desktop.status === 'function' && typeof desktop.retireSyncAttempt === 'function') {
      let before = null;
      let observedStatus = null;
      try { before = await captureLocal(); } catch { before = null; }
      if (before && fullSnapshotDigest(before) === op.approvedSnapshotDigest) {
        try { observedStatus = await desktop.status(); } catch { observedStatus = null; }
        if (statusWithoutActiveTransaction(observedStatus) && !statusShowsThisCallCommitted(observedStatus, op)) {
          let retired = null;
          try { retired = await desktop.retireSyncAttempt(op.desktopSyncAttempt); } catch { retired = null; }
          if (retired?.status === 'retired' && retired.planRevision === attemptPlanRevision(op)
            && retired.planRevision === op.desktopSyncAttempt.planRevision && retired.token === op.desktopSyncAttempt.token) {
            let after = null;
            try { after = await captureLocal(); } catch { after = null; }
            replayAbsenceProven = Boolean(after && fullSnapshotDigest(after) === op.approvedSnapshotDigest);
          }
        }
      }
    }
    if (op.replicaAdoption && ((status === 'rejected' && (!replayRefusal || replayAbsenceProven)) || status === 'rolled-back')) {
      const code = refusalCode ?? (status === 'rolled-back' ? 'local-apply-rolled-back' : 'local-apply-rejected');
      state.replicaSync.installFailure = code;
      op.replicaDispatch = 'pending';
      op.reason = code;
      op.phase = remotePublished ? 'remote-committed' : 'local-pending';
      op.transaction = null;
      state.localTransaction = null;
      state.operation = op;
      return { status: 'pending', code, message: '本机应用未完成，保留此前已验证的内容和待应用记录。',
        pending: sanitizePending(op), refusals: sanitizeRefusals(result?.refusals) };
    }
    if (replayRefusal && !replayAbsenceProven) {
      // A replay refusal only proves that this new call did not write. Lock
      // contention, a pending journal, and every other unclassified refusal
      // provide no proof about the earlier attempt, so retain its WAL and
      // original uncertainty. Only a drift refusal with fresh, stable
      // evidence about the original attempt may take the clean reset path.
      const reason = typeof op.reason === 'string' && op.reason.length > 0 ? op.reason : (refusalCode ?? 'apply-outcome-unknown');
      const preservedPhase = ['remote-committed', 'local-pending', 'local-unknown'].includes(replayPhase)
        ? replayPhase
        : 'local-unknown';
      op.phase = preservedPhase;
      op.transaction = { state: 'unknown', reason, restartRequired: false };
      state.operation = op;
      return {
        status: 'unknown',
        code: 'desktop-transaction-unverified',
        message: '本机写入被拒绝，但无法证明上一次写入未发生，保持待核对记录。',
        pending: sanitizePending(op),
        transaction: op.transaction,
        refusals: sanitizeRefusals(result?.refusals),
      };
    }

    if (status === 'applied' || status === 'committed') {
      if (typeof op.desktopRawAfterDigest !== 'string' && typeof desktop.localDigest === 'function') {
        // The normal commit has no M5 receipt, so the durable proof has to
        // carry the control image this commit produced.
        try { op.desktopRawAfterDigest = await desktop.localDigest(); } catch { /* unknown until recovery */ }
      }
      if (op.desktopTransactionId) {
        state.operation = op;
        await writeState(state);
      }
      let post;
      try {
        post = await captureLocal();
      } catch (error) {
        op.phase = 'local-unknown';
        op.reason = 'post-capture-failed';
        op.transaction = { state: 'unknown', reason: 'post-capture-failed', restartRequired: false };
        state.operation = op;
        return { status: 'unknown', code: 'local-apply-unknown', message: '本机应用后无法重新读取状态，结果未确认。', pending: sanitizePending(op), transaction: op.transaction };
      }
      const afterSnapshotDigest = fullSnapshotDigest(post);
      const afterDigest = digestItems(plan, scopedItems(post.items, planObject));
      if (afterSnapshotDigest === op.expectedAfterSnapshotDigest && afterDigest === expectedAfterDigest && replicaEffectsObserved(op, post)) {
        await completeOperation(state, op, headForBase);
        return null;
      }
      op.phase = 'local-unknown';
      op.reason = 'local-state-mismatch-after-apply';
      op.transaction = { state: 'unknown', reason: op.reason, restartRequired: false };
      state.operation = op;
      const desktopOutcome = {
        status: typeof result?.status === 'string' ? result.status : null,
        code: typeof result?.code === 'string' ? result.code : null,
        reason: typeof result?.reason === 'string' ? result.reason : null,
        transaction: typeof result?.transaction === 'object' && result.transaction !== null
          ? { state: result.transaction.state ?? null, reason: result.transaction.reason ?? null, restartRequired: result.transaction.restartRequired === true }
          : null,
        changed: result?.changed && typeof result.changed === 'object'
          ? { local: Number.isInteger(result.changed.local) ? result.changed.local : null, remote: Number.isInteger(result.changed.remote) ? result.changed.remote : null }
          : null,
        request: result?.requestSummary && typeof result.requestSummary === 'object'
          ? {
            writes: Number.isInteger(result.requestSummary.writes) ? result.requestSummary.writes : null,
            deletes: Number.isInteger(result.requestSummary.deletes) ? result.requestSummary.deletes : null,
            blobs: Number.isInteger(result.requestSummary.blobs) ? result.requestSummary.blobs : null,
            roots: Array.isArray(result.requestSummary.roots) ? result.requestSummary.roots.filter((entry) => typeof entry === 'string').slice(0, 4) : [],
            changedLocalItems: Number.isInteger(result.requestSummary.changedLocalItems) ? result.requestSummary.changedLocalItems : null,
            expectedFileActions: Number.isInteger(result.requestSummary.expectedFileActions) ? result.requestSummary.expectedFileActions : null,
          }
          : null,
      };
      return { status: 'unknown', code: 'local-apply-unknown', message: '本机应用结果与预期不一致，已保留待核对记录。', pending: sanitizePending(op), transaction: op.transaction, desktopOutcome, refusals: sanitizeRefusals(result?.refusals) };
    }

    if (status === 'restart-pending' || status === 'activation-deferred') {
      op.phase = 'local-pending';
      op.reason = status;
      op.transaction = transaction;
      state.operation = op;
      state.localTransaction = transaction;
      return {
        status: 'pending',
        code: status,
        message: status === 'restart-pending'
          ? '本机写入已排队但需要重启 Desktop 后才能验证，尚未视为完成。'
          : '本机变更尚未完成激活，尚未视为完成。',
        pending: sanitizePending(op),
        transaction,
      };
    }

    if (status === 'rejected') {
      if (remotePublished) {
        op.phase = 'remote-committed';
        op.reason = result.code ?? 'rejected';
        op.transaction = null;
        state.operation = op;
        return { status: 'pending', code: result.code ?? 'local-apply-rejected', message: '服务器已提交新快照，但本机应用被拒绝；本机未修改，请恢复后重新预览。', pending: sanitizePending(op), transaction: null, refusals: sanitizeRefusals(result.refusals) };
      }
      state.operation = null;
      state.localTransaction = null;
      return { status: 'blocked', code: result.code ?? 'local-apply-rejected', message: '本机应用被拒绝，本机未修改。', pending: null, transaction: null, refusals: sanitizeRefusals(result.refusals) };
    }

    if (status === 'rolled-back') {
      if (remotePublished) {
        op.phase = 'remote-committed';
        op.reason = 'rolled-back';
        op.transaction = { state: 'confirmed', reason: 'rolled-back', restartRequired: false };
        state.operation = op;
        return { status: 'pending', code: 'local-apply-rolled-back', message: '本机应用已回滚；服务器快照已提交，本机未保留本次变更。', pending: sanitizePending(op), transaction: op.transaction };
      }
      state.operation = null;
      state.localTransaction = { state: 'confirmed', reason: 'rolled-back', restartRequired: false };
      return { status: 'blocked', code: 'local-apply-rolled-back', message: '本机应用已回滚到之前可用的配置。', pending: null, transaction: state.localTransaction };
    }

    let post = null;
    try { post = await captureLocal(); } catch { post = null; }
    if (post) {
      const afterSnapshotDigest = fullSnapshotDigest(post);
      if (afterSnapshotDigest === op.expectedAfterSnapshotDigest && replicaEffectsObserved(op, post)) {
        // The local bytes matching is not proof on its own: another Desktop
        // transaction may have written the same content. Completion needs an
        // identity that belongs to this call.
        const ownership = await desktopOwnership(op);
        if (ownership.state === 'matched-journal' || ownership.state === 'unobservable'
          || ownership.state === 'unmatched-journal') {
          const journal = ownership.journal;
          const reason = ownership.state === 'matched-journal' ? 'desktop-transaction-pending'
            : (ownership.state === 'unobservable' ? 'desktop-status-unreadable' : 'desktop-transaction-unmatched');
          op.phase = 'local-pending';
          op.reason = reason;
          op.transaction = {
            state: 'pending',
            reason: ownership.state === 'matched-journal'
              ? (typeof journal.state === 'string' ? journal.state : 'pending')
              : (ownership.state === 'unobservable' ? 'status-unreadable' : 'unmatched-transaction'),
            restartRequired: ownership.state === 'matched-journal' && journal.state === 'restart-pending',
          };
          state.operation = op;
          state.localTransaction = op.transaction;
          return {
            status: 'pending',
            code: reason,
            message: ownership.state === 'matched-journal'
              ? '本机写入已排队，尚需 Desktop 完成激活，尚未视为完成。'
              : (ownership.state === 'unobservable'
                ? '无法读取本机事务状态，无法确认写入是否已排队，保持待核对。'
                : '本机存在另一笔未完成的事务，无法把本机效果记作本次写入，保持待核对。'),
            pending: sanitizePending(op),
            transaction: op.transaction,
          };
        }
        // No pending journal: the write may have committed, but only a
        // correlated proof can say so. The ownership observation is handed
        // on; the proof is read from the observation that carries it, and
        // that observation is checked for an active transaction of its own.
        const proof = await correlatedCommitProof(op, null, ownership.status);
        if (!proof.ok) {
          op.phase = 'local-unknown';
          op.reason = proof.code;
          op.transaction = { state: 'unknown', reason: proof.code, restartRequired: false };
          state.operation = op;
          return {
            status: 'unknown',
            code: proof.code,
            message: '无法确认本次写入已提交，保持待核对。',
            pending: sanitizePending(op),
            transaction: op.transaction,
          };
        }
        await completeOperation(state, op, headForBase);
        return null;
      }
      if (afterSnapshotDigest !== op.approvedSnapshotDigest) {
        op.phase = 'local-unknown';
        op.reason = 'local-edited-during-apply';
        op.transaction = { state: 'unknown', reason: op.reason, restartRequired: false };
        state.operation = op;
        return { status: 'unknown', code: 'local-apply-unknown', message: '本机在应用过程中又发生变化，结果未确认。', pending: sanitizePending(op), transaction: op.transaction };
      }
    }
    op.phase = 'local-unknown';
    op.reason = result?.code ?? 'apply-outcome-unknown';
    op.transaction = { state: 'unknown', reason: op.reason, restartRequired: false };
    state.operation = op;
    return {
      status: 'unknown',
      code: 'local-apply-unknown',
      message: '本机应用结果无法确认，已保留待核对记录。',
      pending: sanitizePending(op),
      transaction: op.transaction,
    };
  }

  async function checkReplicaDocument({ snapshot }, version) {
    const tools = await replicaTools();
    const publication = snapshot?.publication;
    if (!isPlainObject(publication) || typeof publication.deviceId !== 'string'
      || (publication.parentRevision !== null && !/^[0-9a-f]{64}$/u.test(publication.parentRevision ?? ''))) {
      throw new SyncError('snapshot-format-unsupported', '备份文件缺少有效的发布记录。');
    }
    if (publication.vaultId !== vaultId) throw new SyncError('snapshot-vault-mismatch', '备份文件属于其他同步空间。');
    if (!sameVersionIdentity(snapshot.source?.dshVersion, version) || !sameVersionIdentity(version, dshVersion)) {
      throw new SyncError('snapshot-version-mismatch', '服务器快照与本机 DSH 版本不兼容。');
    }
    const categories = normalizeCategories(snapshot.categories);
    const replica = tools.checkedReplica(snapshot, categories, engineDigest);
    return { snapshot, categories, replica };
  }

  function sealRecord(bytes, revision) {
    return { revision, seal: Buffer.from(bytes).toString('base64') };
  }

  function operationSeal(op, revision) {
    if (!revision) return null;
    if (op?.replicaSeal?.revision === revision) return op.replicaSeal;
    if (op?.target?.revisionId === revision && op.target.seal) return { revision, seal: op.target.seal };
    return null;
  }

  function rememberReplicaSeal(sync, remote) {
    if (remote.sealBytes && sync.lastVerifiedSeal?.revision !== remote.revisionId) {
      sync.lastVerifiedSeal = sealRecord(remote.sealBytes, remote.revisionId);
    }
  }

  async function verifyStoredReplica(record, passphrase, version) {
    const sealBytes = typeof record?.seal === 'string' ? Buffer.from(record.seal, 'base64') : null;
    if (!sealBytes || sealBytes.length === 0 || sha256Hex(sealBytes) !== record.revision) {
      throw new SyncError('recovery-snapshot-unverified', '本机留存的备份文件与记录摘要不一致。');
    }
    const document = await documents.decode(await unpackRemote(sealBytes, passphrase));
    return { ...await checkReplicaDocument(document, version), items: document.items, sealBytes };
  }

  async function replicaPublicationEvidence(current, op, passphrase) {
    const revisionId = op.target.revisionId;
    const exact = current.revisionId === revisionId;
    const published = op.committed?.revision === revisionId || op.publishIdentity?.revision === revisionId;
    const original = exact ? current : await verifyStoredReplica({ revision: revisionId, seal: op.target.seal }, passphrase, op.localDshVersion);
    const { publication } = original.snapshot;
    const tools = await replicaTools();
    if (publication.deviceId !== deviceId || publication.parentRevision !== op.remoteBefore.revision
      || (op.replicaAdoption && tools.replicaLedgerDigest(original.replica) !== tools.replicaLedgerDigest(op.replicaAdoption.replica))) {
      throw new SyncError('recovery-snapshot-unverified', '本机发布候选与原发布记录不一致。');
    }
    if (!exact && !published && current.head?.parent !== revisionId
      && !(op.replicaPublishedEvents === true && current.replica
        && original.categories.every((category) => current.categories.includes(category))
        && tools.replicaContains(current.replica, original.replica))) return null;
    const observed = exact ? headObservation(current.headRead) : { validator: `digest:${revisionId}`, rawDigest: revisionId };
    return {
      ...observed, status: 'committed', revisionId, latestRevision: current.revisionId, current,
      head: exact ? current.head : { revision: revisionId, generation: revisionId, deviceId, parent: publication.parentRevision },
    };
  }

  async function reconcileReplicaPublish(published, op, passphrase) {
    if (published?.status === 'conflict') return { status: 'conflict-remote' };
    if (!['applied', 'unchanged', 'unknown'].includes(published?.status)) {
      return { status: 'failed', error: new SyncError('remote-data-invalid', '服务器写入返回未知状态。') };
    }
    try {
      const current = await readRemote(passphrase);
      if (!current.head) return { status: 'unknown', reason: 'head-read-failed' };
      return await replicaPublicationEvidence(current, op, passphrase)
        ?? { status: 'unknown', reason: 'write-outcome-unknown' };
    } catch {
      return { status: 'unknown', reason: 'revision-verification-failed' };
    }
  }

  async function reconcilePublish({ published, attemptedRevisionId, context, op }) {
    const status = published?.status;
    const revisionId = published?.revisionId ?? attemptedRevisionId;
    if (status === 'applied' || status === 'unchanged') {
      let head = published.head ?? null;
      let validator = published.token ?? published.revisionToken ?? published.validator ?? published.etag ?? (published.head ? undefined : null);
      let rawDigest = typeof head?.raw === 'string' ? sha256Hex(Buffer.from(head.raw)) : null;
      const needsObservation = !head || !head.raw;
      if (needsObservation) {
        // One full read supplies the whole observation, so a successful
        // publish keeps the same-response raw digest instead of a null
        // placeholder.
        let current;
        try {
          current = await store.readHead({ allowMissingEtag: true });
        } catch (error) {
          return { status: 'unknown', reason: 'head-read-failed' };
        }
        // The pointer became unreadable. The conditional write itself
        // succeeded, so the candidate and the identity of that write are
        // evidence: they are kept for the recovery and for the explicit
        // repair path.
        if (current.invalid) return { status: 'unknown', reason: 'head-invalid' };
        if (current.head?.revision === revisionId) {
          // The successful response owns this commit's identity. A read back
          // that carries the same revision but a different generation or a
          // different pointer representation is a different representation -
          // a same-revision repair - and must not be stored as this commit's
          // observation, because it would authorize local writes under the
          // old approval.
          if (!publishObservationMatches(publishIdentityOf(published), current, publishStrategy())) {
            return { status: 'unknown', reason: 'head-representation-changed' };
          }
          const observed = headObservation(current);
          head = current.head;
          validator = observed.validator;
          rawDigest = observed.rawDigest;
        } else if (!head) {
          return { status: 'unknown', reason: 'head-read-failed' };
        }
      }
      try {
        await store.readRevision(revisionId);
      } catch (error) {
        return { status: 'unknown', reason: 'revision-verification-failed' };
      }
      return { status: 'committed', head, validator, rawDigest, revisionId, recovery: published.recovery ?? null };
    }
    if (status === 'conflict') {
      return { status: 'conflict-remote', head: published.head ?? null };
    }
    if (status !== 'unknown') {
      return { status: 'failed', error: describeError(new SyncError('remote-data-invalid', '服务器写入返回未知状态。')) };
    }

    let current;
    try {
      current = await store.readHead({ allowMissingEtag: true });
    } catch (error) {
      return { status: 'unknown', reason: 'reconcile-read-failed' };
    }
    if (current.invalid) {
      // A malformed read back is not proof that the publication never
      // happened. Keep the candidate and the record so a later read - or an
      // explicit repair with its own validation - can decide.
      return { status: 'unknown', reason: 'head-invalid' };
    }
    if (current.head?.revision === revisionId) {
      // The same conservative boundary as the restarted recovery: without a
      // success identity the candidate revision alone never proves this
      // publication, so a mixed operation may not run its local writer.
      const verdict = await classifyUncorrelatedPublication(op, revisionId);
      if (verdict.kind === 'mixed-unchanged') {
        return { status: 'unresolved', revisionId, reason: 'publication-unresolved' };
      }
      if (verdict.kind !== 'remote-only') {
        return { status: 'unknown', reason: verdict.reason ?? 'evidence-unavailable' };
      }
      const observed = headObservation(current);
      return { status: 'committed', head: current.head, validator: observed.validator, rawDigest: observed.rawDigest, revisionId, recovery: 'head-verified' };
    }
    const currentValidator = current.token ?? current.revisionToken ?? current.validator ?? current.etag ?? null;
    if (currentValidator === context.remote.validator) {
      return { status: 'unknown', reason: 'head-unchanged' };
    }
    return { status: 'unknown', reason: 'remote-superseded', head: current.head };
  }

  async function syncNow(options = {}) {
    if (v2) return startReplica('sync', options);
    const previewed = await preview(options);
    if (previewed.status === 'blocked' || previewed.status === 'conflict' || previewed.status === 'stale-preview') {
      return {...previewed, operation: 'sync'};
    }
    const applied = await apply({
      revision: previewed.observation.planRevision,
      choices: options.choices,
      seed: options.seed,
      confirmFirstPull: options.confirmFirstPull,
    });
    return { ...applied, operation: 'sync' };
  }

  let autoTail = Promise.resolve();

  async function automaticTick(options = {}) {
    if (v2) return startReplica('auto', options);
    const work = autoTail.then(async () => {
      const state = await readState();
      const pending = activeOperation(state);
      if (pending) return operationFence(pending, 'auto');
      if (freshApprovalOf(state)) {
        return {
          status: 'stale-preview',
          operation: 'auto',
          code: 'fresh-approval-required',
          message: '上一次发布待重新预览，自动同步继续等待用户确认。',
          changed: { local: 0, remote: 0 },
        };
      }
      const settings = normalizeSettings(state.settings);
      if (!settings.follow || settings.intervalMinutes === 0) {
        return { status: 'noop', operation: 'auto', code: 'schedule-disabled', changed: { local: 0, remote: 0 } };
      }
      const savedPreview = lastPreview;
      const previewed = await preview({
        mode: settings.mode,
        categories: options.categories ?? settings.categories,
        choices: [],
        firstJoinAuthority: 'server',
        automatic: true,
      });
      if (!['ready', 'noop'].includes(previewed.status) || previewed.confirmation?.required) lastPreview = savedPreview;
      const note = (result) => exclusive(async () => {
        // A gate refusal (wrong passphrase, version mismatch) never reached a
        // plan, so it must not rewrite the state file; the caller still gets
        // the diagnostic in the return value.
        const planned = Boolean(result.plan || result.observation || result.pending);
        if (planned && ['noop', 'blocked', 'conflict', 'stale-preview'].includes(result.status)) {
          const current = await readState();
          recordResult(current, {
            operation: 'auto',
            status: result.status,
            code: result.code ?? null,
            planRevision: result.observation?.planRevision ?? result.planRevision ?? null,
            summary: result.plan?.summary ?? null,
            changed: result.changed ?? { local: 0, remote: 0 },
          });
          await writeState(current);
        }
        return { ...result, operation: 'auto' };
      });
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
      if (previewed.status !== 'ready' && previewed.status !== 'noop') return note(previewed);
      const applied = await apply({
        revision: previewed.observation.planRevision,
        choices: [],
        seed: false,
        automatic: true,
      });
      if (applied.status !== 'applied' && applied.status !== 'noop') return note(applied);
      if (applied.status === 'noop' && savedPreview && applied.headGeneration === savedPreview.headGeneration) {
        lastPreview = savedPreview;
      }
      return { ...applied, operation: 'auto' };
    });
    autoTail = work.then(() => undefined, () => undefined);
    return work;
  }

  async function followOnce(options = {}) {
    if (v2) return startReplica('follow', { ...options, mode: 'follow-server' });
    return exclusive(async () => {
      const state = await readState();
      const pendingOperation = activeOperation(state);
      if (pendingOperation) return operationFence(pendingOperation, 'followOnce');
      if (freshApprovalOf(state)) {
        return {
          status: 'stale-preview',
          operation: 'follow',
          code: 'fresh-approval-required',
          message: '上一次发布待重新预览，跟随暂不应用。',
        };
      }
      try {
        const settings = normalizeSettings(state.settings);
        const categories = options.categories ?? settings.categories;
        const prepared = await prepare({
          mode: 'follow-server',
          categories: normalizeCategories(categories),
          choices: [],
          firstJoinAuthority: 'server',
          state,
          bind: true,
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
            planRevision: planObject.revision,
          };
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
        const desktopBlocked = await desktopEffectGuard();
        if (desktopBlocked) return { ...desktopBlocked, operation: 'follow' };
        if (planObject.status === 'noop') {
          if (prepared.remote.head) advanceBase(state, prepared.remote.head.revision, planObject.categories ?? categories);
          const released = new Set(planObject.releasedKeys ?? []);
          if (released.size > 0) state.fieldOverrides = (state.fieldOverrides ?? []).filter((entry) => !released.has(entry.key));
          const doneRejoin = new Set(planObject.rejoinCategories ?? []);
          state.rejoinCategories = (state.rejoinCategories ?? []).filter((category) => !doneRejoin.has(category));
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
        if (planObject.items.some((entry) => REMOTE_MUTATING.has(entry.action))) {
          return {
            status: 'blocked',
            operation: 'follow',
            code: 'follower-must-not-publish',
            message: '跟随服务器模式不得上传快照，已拒绝。',
            planRevision: planObject.revision,
          };
        }
        const before = await prepare({ mode: 'follow-server', categories: normalizeCategories(categories), choices: [], firstJoinAuthority: 'server', state, bind: true });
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
          mode: 'follow-server',
          categories,
          authority: 'server',
          choices: [],
        });
      } catch (error) {
        return fault('follow', error);
      }
    });
  }

  async function resumeFollow(options = {}) {
    return exclusive(async () => {
      const state = await readState();
      if (v2) return { status: 'noop', operation: 'resumeFollow', code: 'no-local-overrides', syncProgress: replicaProgress(state) };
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
          bind: true,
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
        const localByKey = new Map(prepared.local.items.map((item) => [item.key, item]));
        const invalidCategory = keys.filter((key) => {
          const category = localByKey.get(key)?.category ?? 'plugin';
          return Array.isArray(categories) && !categories.includes(category);
        });
        if (invalidCategory.length > 0) {
          return { status: 'blocked', operation: 'resumeFollow', code: 'override-category-disabled', message: '这些字段所属分类当前未启用，不能重新跟随。', keys: invalidCategory };
        }
        state.fieldOverrides = (state.fieldOverrides ?? []).map((entry) => (
          keys.includes(entry.key) ? { ...entry, released: true, releasedAt: nowIso(now) } : entry
        ));
        state.resumeFollow = null;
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
      const pendingOperation = activeOperation(state);
      if (pendingOperation) return operationFence(pendingOperation, 'undo');
      try {
        const record = state.undo;
        if (!record) return { status: 'blocked', operation: 'undo', code: 'no-undo', message: '没有可撤销的本机同步。' };
        if (options.revision !== undefined && options.revision !== record.revision && options.revision !== record.planRevision) {
          return { status: 'blocked', operation: 'undo', code: 'stale-undo', message: '撤销记录已过期，请重新预览。' };
        }
        const local = await captureLocal();
        const current = undoCurrent(local, record.record);
        if (current.blocked) {
          return {
            status: 'blocked',
            operation: 'undo',
            code: 'undo-unverified',
            message: '无法完整观察受影响的项，已拒绝撤销。',
            keys: current.blocked,
          };
        }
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
        const unsupportedUndo = !v2 && undoResult.actions.find((action) => (action.kind === 'order' && action.action !== 'restore')
          || (action.kind === 'setting' && action.key.startsWith('plugin-row:') && action.action !== 'restore'));
        if (unsupportedUndo) {
          return { status: 'blocked', operation: 'undo', code: 'unsupported-effect', message: '撤销包含无法表达的行/顺序效果，已拒绝。', effect: unsupportedUndo };
        }
        if (undoResult.status === 'noop' || undoResult.actions.length === 0) {
          await completeOperation(state, { kind: 'undo', consume: 'undo' }, null);
          const result = { status: 'undone', operation: 'undo', code: 'noop', undoRevision: record.revision };
          recordResult(state, result);
          await writeState(state);
          return result;
        }
        const approvedSemanticDigest = plan.stateDigest(local.items, { categories: null });
        const approvedSnapshotDigest = fullSnapshotDigest(local);
        const expectedAfterSnapshotDigest = fullSnapshotFromActions(local, undoResult.actions, blobMapFromRecord(record));
        const afterMap = new Map(local.items.map((item) => [item.key, item]));
        for (const action of undoResult.actions) {
          if (action.action === 'delete') afterMap.delete(action.key);
          else afterMap.set(action.item.key, action.item);
        }
        const expectedAfterDigest = plan.stateDigest([...afterMap.values()], { categories: null });
        const beforeDigest = typeof desktop.localDigest === 'function'
          ? await desktop.localDigest()
          : approvedSemanticDigest;
        let headRead = null;
        let peerNow = null;
        try {
          if (!v2) {
            headRead = await store.readHead({ allowMissingEtag: true });
            if (headRead.invalid) headRead = null;
            else peerNow = await readPeers(state, headRead.head);
          }
        } catch {
          headRead = null;
          peerNow = null;
        }
        const operation = {
          id: `op-${randomUUID()}`,
          kind: 'undo',
          vaultId,
          deviceId,
          phase: 'local-pending',
          planRevision: record.planRevision,
          desktopAttemptId: `attempt-${randomUUID()}`,
          ...(supportsSyncAttempt() ? { desktopDispatch: 'not-started' } : {}),
          mode: null,
          categories: null,
          excludedKeys: [],
          localDshVersion: local.dshVersion,
          approvedSnapshotDigest,
          approvedLocalDigest: approvedSemanticDigest,
          approvedTransactionDigest: typeof desktop.localDigest === 'function' ? beforeDigest : null,
          expectedAfterDigest,
          expectedAfterSnapshotDigest,
          remoteBefore: {
            generation: headRead?.head?.generation ?? null,
            revision: headRead?.head?.revision ?? null,
            validator: headRead ? (headRead.token ?? headRead.revisionToken ?? headRead.validator ?? headRead.etag ?? null) : null,
            peerFingerprint: peerNow?.fingerprint ?? null,
          },
          target: null,
          committed: null,
          localActions: undoResult.actions,
          undo: null,
          retainedBlobs: record.blobs ?? null,
          consume: 'undo',
          reason: null,
          transaction: null,
          startedAt: nowIso(now),
        };
        const desktopBlocked = await desktopEffectGuard();
        if (desktopBlocked) return { ...desktopBlocked, operation: 'undo' };
        bindConnection(state);
        state.operation = operation;
        await writeState(state);
        const applied = await writeThroughDesktop(operation, {
          planRevision: record.planRevision,
          expectedLocalDigest: beforeDigest,
          approvedSnapshotDigest,
          approvedLocalDigest: approvedSemanticDigest,
          expectedAfterSnapshotDigest,
          dshVersion: local.dshVersion,
          actions: undoResult.actions,
          affected: affectedSet(undoResult.actions, local),
          retain: [],
          blobs: blobMapFromRecord(record),
        }, record.planRevision, state);
        if (operation.desktopTransactionId) {
          state.operation = operation;
          await writeState(state);
        }
        if (applied.status === 'applied' || applied.status === 'committed') {
          let post = null;
          try { post = await captureLocal(); } catch { post = null; }
          if (!post || fullSnapshotDigest(post) !== expectedAfterSnapshotDigest) {
            operation.phase = 'local-unknown';
            operation.reason = 'undo-state-mismatch';
            operation.transaction = { state: 'unknown', reason: 'undo-state-mismatch', restartRequired: false };
            state.operation = operation;
            await writeState(state);
            return { status: 'unknown', operation: 'undo', code: 'undo-outcome-unknown', message: '撤销结果与预期不一致，请重新核对。', transaction: operation.transaction, pending: sanitizePending(operation) };
          }
          await completeOperation(state, operation, null);
          const result = { status: 'undone', operation: 'undo', undoRevision: record.revision, changed: { local: undoResult.actions.length } };
          recordResult(state, result);
          await writeState(state);
          return result;
        }
        if (applied.status === 'restart-pending' || applied.status === 'activation-deferred') {
          operation.transaction = transactionFromResult(applied);
          operation.reason = applied.status;
          state.operation = operation;
          state.localTransaction = operation.transaction;
          await writeState(state);
          return {
            status: 'pending',
            operation: 'undo',
            code: applied.status,
            message: '撤销已排队但尚未验证，未视为完成。',
            transaction: operation.transaction,
            pending: sanitizePending(operation),
          };
        }
        if (applied.status === 'rejected' || applied.status === 'rolled-back') {
          state.operation = null;
          await writeState(state);
          return {
            status: 'blocked',
            operation: 'undo',
            code: applied.code ?? applied.status,
            message: '撤销未能安全应用，本机保持原状。',
            transaction: applied.status === 'rolled-back' ? { state: 'confirmed', reason: 'rolled-back', restartRequired: false } : null,
          };
        }
        operation.phase = 'local-unknown';
        operation.reason = applied.code ?? 'undo-outcome-unknown';
        operation.transaction = { state: 'unknown', reason: operation.reason, restartRequired: false };
        state.operation = operation;
        await writeState(state);
        return { status: 'unknown', operation: 'undo', code: 'undo-outcome-unknown', message: '撤销结果无法确认，请重新恢复。', transaction: operation.transaction, pending: sanitizePending(operation) };
      } catch (error) {
        return fault('undo', error);
      }
    });
  }

  async function restore(options = {}) {
    if (v2) return startReplica('restore', options);
    return exclusive(async () => {
      const state = await readState();
      const pendingOperation = activeOperation(state);
      if (pendingOperation) return operationFence(pendingOperation, 'restore');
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
        const prepared = await prepare({ mode: 'follow-server', categories, choices: [], firstJoinAuthority: 'server', state, bind: true });
        if (prepared.blocked) return { ...prepared.blocked, operation: 'restore' };
        const match = observationMatches(saved, prepared, prepared.plan, { checkPlan: false, omitKeys: saved.overrides ?? [] });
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
          base: { items: null },
          peer: prepared.peer,
          overrides: [],
        });
        if (planObject.status === 'blocked') return blockedFromPlan('restore', planObject, prepared);
        const blocked = await checkStructuralDeletes(planObject, prepared.local, prepared.remote);
        if (blocked) return { ...blocked, operation: 'restore' };
        if (planObject.status === 'noop') {
          if (prepared.remote.head) advanceBase(state, prepared.remote.head.revision, planObject.categories ?? categories);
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
        const recheckMatch = observationMatches(saved, recheck, planObject, { checkPlan: false, omitKeys: saved.overrides ?? [] });
        if (!recheckMatch.ok) {
          return staleResult('restore', recheckMatch.code ?? 'plan-changed');
        }
        const localActions = localActionsOf(planObject);
        const replacement = replacementOf(planObject, localActions);
        const expectedAfter = expectedLocalAfter(planObject, recheck.local);
        const approvedSemanticDigest = localDigest(planObject, recheck.local);
        const approvedSnapshotDigest = fullSnapshotDigest(recheck.local);
        const expectedAfterSnapshotDigest = fullSnapshotAfter(planObject, recheck.local, recheck.remote.snapshot?.blobs ?? null);
        const restoreLocalDigest = typeof desktop.localDigest === 'function'
          ? await desktop.localDigest()
          : approvedSemanticDigest;
        let record;
        let restoreRecord;
        try {
          record = plan.createUndoRecord({ plan: planObject });
          restoreRecord = {
            record,
            planRevision: planObject.revision,
            revision: record.recordDigest ?? digestValue(record),
            blobs: retainedFileBlobs(recheck.local, localActions),
            at: nowIso(now),
          };
        } catch (error) {
          return fault('restore', error);
        }
        const operation = {
          id: `op-${randomUUID()}`,
          kind: 'restore',
          vaultId,
          deviceId,
          phase: 'local-pending',
          planRevision: planObject.revision,
          desktopAttemptId: `attempt-${randomUUID()}`,
          ...(supportsSyncAttempt() ? { desktopDispatch: 'not-started' } : {}),
          mode: 'follow-server',
          categories: Array.isArray(categories) ? [...categories] : null,
          excludedKeys: (planObject.excluded ?? []).map((entry) => entry.key),
          localDshVersion: recheck.local.dshVersion,
          approvedSnapshotDigest,
          approvedLocalDigest: approvedSemanticDigest,
          approvedTransactionDigest: typeof desktop.localDigest === 'function' ? restoreLocalDigest : null,
          expectedAfterDigest: expectedAfter,
          expectedAfterSnapshotDigest,
          remoteBefore: {
            generation: recheck.remote.head?.generation ?? null,
            revision: recheck.remote.head?.revision ?? null,
            validator: recheck.remote.validator ?? null,
            peerFingerprint: recheck.peer.fingerprint,
          },
          committed: {
            generation: recheck.remote.head?.generation ?? null,
            revision: recheck.remote.head?.revision ?? null,
            validator: recheck.remote.validator ?? null,
          },
          target: null,
          localActions,
          undo: null,
          consume: 'restore',
          restoreRecord,
          reason: null,
          transaction: null,
          startedAt: nowIso(now),
        };
        const desktopBlocked = await desktopEffectGuard();
        if (desktopBlocked) return { ...desktopBlocked, operation: 'restore' };
        bindConnection(state);
        state.operation = operation;
        await writeState(state);
        const applied = await writeThroughDesktop(operation, {
          planRevision: planObject.revision,
          expectedLocalDigest: restoreLocalDigest,
          approvedSnapshotDigest,
          approvedLocalDigest: approvedSemanticDigest,
          expectedAfterSnapshotDigest,
          dshVersion: recheck.local.dshVersion,
          actions: localActions.map(({ previousLocal, ...action }) => action),
          affected: affectedSet(localActions, recheck.local),
          retain: localActions.filter((action) => action.previousLocal !== null).map((action) => action.previousLocal),
          blobs: recheck.remote.snapshot?.blobs ?? null,
        }, planObject.revision, state);
        if (operation.desktopTransactionId) {
          state.operation = operation;
          await writeState(state);
        }
        if (applied.status === 'applied' || applied.status === 'committed') {
          let restorePost = null;
          try { restorePost = await captureLocal(); } catch { restorePost = null; }
          if (!restorePost || fullSnapshotDigest(restorePost) !== expectedAfterSnapshotDigest) {
            operation.phase = 'local-unknown';
            operation.reason = 'restore-state-mismatch';
            operation.transaction = { state: 'unknown', reason: 'restore-state-mismatch', restartRequired: false };
            state.operation = operation;
            await writeState(state);
            return { status: 'unknown', operation: 'restore', code: 'restore-outcome-unknown', message: '恢复结果与预期不一致，请重新核对。', transaction: operation.transaction, replacement, pending: sanitizePending(operation) };
          }
          state.restoreUndo = restoreRecord;
          if (recheck.remote.head) advanceBase(state, recheck.remote.head.revision, categories);
          lastPreview = null;
          state.operation = null;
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
        }
        if (applied.status === 'restart-pending' || applied.status === 'activation-deferred') {
          operation.transaction = transactionFromResult(applied);
          operation.reason = applied.status;
          state.operation = operation;
          state.localTransaction = operation.transaction;
          await writeState(state);
          return { status: 'pending', operation: 'restore', code: applied.status, transaction: operation.transaction, replacement, pending: sanitizePending(operation) };
        }
        if (applied.status === 'rejected' || applied.status === 'rolled-back') {
          state.operation = null;
          await writeState(state);
          return { status: 'blocked', operation: 'restore', code: applied.code ?? applied.status, message: '恢复未能安全应用。', replacement, transaction: applied.status === 'rolled-back' ? { state: 'confirmed', reason: 'rolled-back', restartRequired: false } : null };
        }
        operation.phase = 'local-unknown';
        operation.reason = applied.code ?? 'restore-outcome-unknown';
        operation.transaction = { state: 'unknown', reason: operation.reason, restartRequired: false };
        state.operation = operation;
        await writeState(state);
        return { status: 'unknown', operation: 'restore', code: 'restore-outcome-unknown', replacement, transaction: operation.transaction, pending: sanitizePending(operation) };
      } catch (error) {
        return fault('restore', error);
      }
    });
  }

  async function restoreUndo(options = {}) {
    return exclusive(async () => {
      const state = await readState();
      const pendingOperation = activeOperation(state);
      if (pendingOperation) return operationFence(pendingOperation, 'restoreUndo');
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
        const current = undoCurrent(local, entry.record);
        if (current.blocked) {
          return {
            status: 'blocked',
            operation: 'restoreUndo',
            code: 'undo-unverified',
            message: '无法完整观察受影响的项，已拒绝撤销恢复。',
            keys: current.blocked,
          };
        }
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
        const unsupportedUndo = !v2 && undoResult.actions.find((action) => (action.kind === 'order' && action.action !== 'restore')
          || (action.kind === 'setting' && action.key.startsWith('plugin-row:') && action.action !== 'restore'));
        if (unsupportedUndo) {
          return { status: 'blocked', operation: 'restoreUndo', code: 'unsupported-effect', message: '撤销恢复包含无法表达的行/顺序效果，已拒绝。', effect: unsupportedUndo };
        }
        if (undoResult.status === 'noop' || undoResult.actions.length === 0) {
          await completeOperation(state, { kind: 'restoreUndo', consume: 'restoreUndo' }, null);
          const result = { status: 'undone', operation: 'restoreUndo', code: 'noop' };
          recordResult(state, result);
          await writeState(state);
          return result;
        }
        const approvedSemanticDigest = plan.stateDigest(local.items, { categories: null });
        const approvedSnapshotDigest = fullSnapshotDigest(local);
        const expectedAfterSnapshotDigest = fullSnapshotFromActions(local, undoResult.actions, blobMapFromRecord(entry));
        const afterMap = new Map(local.items.map((item) => [item.key, item]));
        for (const action of undoResult.actions) {
          if (action.action === 'delete') afterMap.delete(action.key);
          else afterMap.set(action.item.key, action.item);
        }
        const expectedAfterDigest = plan.stateDigest([...afterMap.values()], { categories: null });
        const beforeDigest = typeof desktop.localDigest === 'function'
          ? await desktop.localDigest()
          : approvedSemanticDigest;
        let headRead = null;
        let peerNow = null;
        try {
          if (!v2) {
            headRead = await store.readHead({ allowMissingEtag: true });
            if (headRead.invalid) headRead = null;
            else peerNow = await readPeers(state, headRead.head);
          }
        } catch {
          headRead = null;
          peerNow = null;
        }
        const operation = {
          id: `op-${randomUUID()}`, kind: 'restoreUndo', vaultId, deviceId, phase: 'local-pending', planRevision: entry.planRevision,
          desktopAttemptId: `attempt-${randomUUID()}`,
          ...(supportsSyncAttempt() ? { desktopDispatch: 'not-started' } : {}),
          mode: null, categories: null, excludedKeys: [],
          localDshVersion: local.dshVersion,
          approvedSnapshotDigest, approvedLocalDigest: approvedSemanticDigest, approvedTransactionDigest: typeof desktop.localDigest === 'function' ? beforeDigest : null,
          expectedAfterDigest, expectedAfterSnapshotDigest,
          remoteBefore: { generation: headRead?.head?.generation ?? null, revision: headRead?.head?.revision ?? null, validator: headRead ? (headRead.token ?? headRead.revisionToken ?? headRead.validator ?? headRead.etag ?? null) : null, peerFingerprint: peerNow?.fingerprint ?? null },
          target: null, committed: null, localActions: undoResult.actions, undo: null, retainedBlobs: entry.blobs ?? null, consume: 'restoreUndo',
          reason: null, transaction: null, startedAt: nowIso(now),
        };
        const desktopBlocked = await desktopEffectGuard();
        if (desktopBlocked) return { ...desktopBlocked, operation: 'restoreUndo' };
        bindConnection(state);
        state.operation = operation;
        await writeState(state);
        const applied = await writeThroughDesktop(operation, {
          planRevision: entry.planRevision, expectedLocalDigest: beforeDigest, approvedSnapshotDigest, approvedLocalDigest: approvedSemanticDigest, expectedAfterSnapshotDigest,
          dshVersion: local.dshVersion, actions: undoResult.actions, affected: affectedSet(undoResult.actions, local), retain: [], blobs: blobMapFromRecord(entry),
        }, entry.planRevision, state);
        if (operation.desktopTransactionId) {
          state.operation = operation;
          await writeState(state);
        }
        if (applied.status === 'applied' || applied.status === 'committed') {
          let post = null;
          try { post = await captureLocal(); } catch { post = null; }
          if (!post || fullSnapshotDigest(post) !== expectedAfterSnapshotDigest) {
            operation.phase = 'local-unknown'; operation.reason = 'undo-state-mismatch'; operation.transaction = { state: 'unknown', reason: 'undo-state-mismatch', restartRequired: false };
            state.operation = operation; await writeState(state);
            return { status: 'unknown', operation: 'restoreUndo', code: 'undo-outcome-unknown', message: '撤销恢复结果与预期不一致，请重新核对。', transaction: operation.transaction, pending: sanitizePending(operation) };
          }
          await completeOperation(state, operation, null);
          const result = { status: 'undone', operation: 'restoreUndo', changed: { local: undoResult.actions.length } };
          recordResult(state, result); await writeState(state); return result;
        }
        if (applied.status === 'restart-pending' || applied.status === 'activation-deferred') {
          operation.transaction = transactionFromResult(applied); operation.reason = applied.status;
          state.operation = operation; state.localTransaction = operation.transaction; await writeState(state);
          return { status: 'pending', operation: 'restoreUndo', code: applied.status, transaction: operation.transaction, pending: sanitizePending(operation) };
        }
        if (applied.status === 'rejected' || applied.status === 'rolled-back') {
          state.operation = null; await writeState(state);
          return { status: 'blocked', operation: 'restoreUndo', code: applied.code ?? applied.status, message: '撤销恢复未能安全应用。' };
        }
        operation.phase = 'local-unknown'; operation.reason = applied.code ?? 'undo-outcome-unknown'; operation.transaction = { state: 'unknown', reason: operation.reason, restartRequired: false };
        state.operation = operation; await writeState(state);
        return { status: 'unknown', operation: 'restoreUndo', code: 'undo-outcome-unknown', transaction: operation.transaction, pending: sanitizePending(operation) };
      } catch (error) {
        return fault('restoreUndo', error);
      }
    });
  }

  /**
   * The superseded outcome of an unresolved publication, when an explicit
   * repair may take over its record.
   *
   * The local effect of the old publication must provably not have applied:
   * the fresh raw and semantic before-images are still the approved ones, and
   * one Desktop observation shows neither an active journal nor a completed
   * record that names that call. The old outcome - its publish identity and
   * the committed evidence it did observe - is recorded with the repair
   * operation instead of being thrown away.
   */
  async function supersedablePublication(op) {
    if (!op || typeof op !== 'object') return null;
    if (op.phase !== 'remote-pending' && op.phase !== 'remote-unknown') return null;
    if (typeof op.target?.revisionId !== 'string' || op.target.revisionId.length === 0) return null;
    let localNow;
    try { localNow = await captureLocal(); } catch { return null; }
    if (!localNow || fullSnapshotDigest(localNow) !== op.approvedSnapshotDigest) return null;
    if (typeof op.approvedTransactionDigest === 'string' && op.approvedTransactionDigest.length > 0) {
      let rawNow;
      try { rawNow = await desktop.localDigest(); } catch { return null; }
      if (rawNow !== op.approvedTransactionDigest) return null;
    }
    if (typeof desktop.status === 'function') {
      let status;
      try { status = await desktop.status(); } catch { return null; }
      if (!statusWithoutActiveTransaction(status)) return null;
      if (statusShowsThisCallCommitted(status, op)) return null;
    }
    const observed = op.committed && typeof op.committed.revision === 'string'
      ? {
        revision: op.committed.revision,
        generation: op.committed.generation ?? null,
        validator: op.committed.validator ?? null,
        rawDigest: op.committed.rawDigest ?? null,
      }
      : null;
    return {
      code: 'published-superseded',
      phase: op.phase,
      reason: op.reason ?? null,
      revision: op.target.revisionId,
      generation: observed?.generation ?? null,
      identity: op.publishIdentity === undefined ? null : { ...op.publishIdentity },
      observed,
      supersededAt: nowIso(now),
    };
  }

  async function settleReplicaRepair(state, op, operation, passphrase) {
    let current;
    let committed;
    try {
      current = await readRemote(passphrase);
      committed = current.head ? await replicaPublicationEvidence(current, op, passphrase) : null;
    } catch {
      return { status: 'unknown', operation, code: 'repair-outcome-unknown', pending: sanitizePending(op) };
    }
    if (!committed && operation !== 'recover') {
      return { status: 'unknown', operation, code: 'repair-outcome-unknown', pending: sanitizePending(op) };
    }
    state.operation = null;
    lastPreview = null;
    if (!committed) {
      const unchanged = headObservation(current.headRead).rawDigest === op.remoteBefore.revision;
      await writeState(state);
      return staleResult(operation, unchanged ? 'repair-not-applied' : 'remote-superseded');
    }
    const sync = (await replicaTools()).localReplicaState(state, replicaIdentity);
    sync.publishedRevision = committed.revisionId;
    sync.remoteRevision = current.revisionId;
    sync.lastVerifiedSeal = sealRecord(current.sealBytes, current.revisionId);
    state.replicaSync = sync;
    const result = {
      status: operation === 'recover' ? 'applied' : 'repaired', operation, headGeneration: committed.head.generation,
      revision: committed.revisionId, syncProgress: replicaProgress(state),
    };
    recordResult(state, result);
    await writeState(state);
    return result;
  }

  async function repairReplicaBackup(state, options) {
    const operation = 'repairRemote';
    const pending = activeOperation(state);
    if (pending && pending.replicaDispatch !== 'pending') return operationFence(pending, operation);
    const passphrase = await resolvePassphrase();
    const sync = (await replicaTools()).localReplicaState(state, replicaIdentity);
    const observation = await readReplicaObservation();
    const damage = await replicaDamage(observation, sync, passphrase, pending);
    if (!damage) return { status: 'blocked', operation, code: 'head-valid', message: '没有需要修复的服务器备份文件。' };
    if (!damage.verified) return { status: 'blocked', operation, code: 'no-valid-revision', message: '本机没有可验证的留存备份用于修复。' };
    const { generation, confirmationTag, digest } = damage;
    if (options.confirmationTag !== confirmationTag) return staleResult(operation, 'confirmation-tag-mismatch');
    if (options.expectedHeadGeneration !== generation) return staleResult(operation, 'head-generation-mismatch');

    const { items, snapshot, categories, replica } = damage.verified;
    const entries = await documents.encode({ items, previous: snapshot, replica, categories,
      publication: { vaultId, deviceId, parentRevision: digest },
      readBlob: async (ref) => snapshot.blobs.get(ref.startsWith('blob:') ? ref.slice('blob:'.length) : ref) });
    const sealedBytes = await snapshots.pack(entries, passphrase);
    const revisionId = sha256Hex(sealedBytes);
    const op = {
      id: `op-${randomUUID()}`, kind: operation, phase: 'remote-pending', vaultId, deviceId,
      target: { revisionId, seal: Buffer.from(sealedBytes).toString('base64') },
      remoteBefore: { ...headObservation(observation), revision: digest, generation },
      localDshVersion: dshVersion, localActions: [], startedAt: nowIso(now),
    };
    state.operation = op;
    await writeState(state);
    let published;
    try {
      published = digest === null ? await store.publish({ sealedBytes, deviceId, expectedEtag: null })
        : await store.repairHead({ sealedBytes, expectedRevisionToken: `digest:${digest}` });
    } catch (error) {
      const mapped = describeError(error);
      if (mapped.code === 'network' || mapped.code === 'write-unknown') {
        return settleReplicaRepair(state, op, operation, passphrase);
      }
      state.operation = null;
      await writeState(state);
      return fault(operation, error);
    }
    if (published.status === 'conflict') {
      state.operation = null;
      await writeState(state);
      return staleResult(operation, 'remote-superseded');
    }
    if (['applied', 'unchanged'].includes(published.status)) {
      const identity = publishIdentityOf(published);
      if (identity?.revision === revisionId) {
        op.publishIdentity = identity;
        await writeState(state);
      }
    }
    return settleReplicaRepair(state, op, operation, passphrase);
  }

  async function repairRemote(options = {}) {
    return exclusive(async () => {
      const state = await readState();
      if (v2) {
        if (state.settings.mode === 'follow-server') {
          return { status: 'blocked', operation: 'repairRemote', code: 'follower-must-not-publish', message: '仅跟随服务器的设备不能修复服务器备份文件。' };
        }
        try { return await repairReplicaBackup(state, options); } catch (error) { return fault('repairRemote', error); }
      }
      const pendingOperation = activeOperation(state);
      let supersededPublication = null;
      if (pendingOperation) {
        supersededPublication = await supersedablePublication(pendingOperation);
        if (supersededPublication === null) return operationFence(pendingOperation, 'repairRemote');
      }
      try {
        const headRead = await store.readHead({ allowMissingEtag: true });
        let invalidRepresentation = headRead.invalid;
        let damagedRevision = null;
        if (headRead.invalid === null && headRead.head) {
          const revision = await revisionStatus(headRead.head.revision);
          if (revision.status === 'missing' || revision.status === 'hash-mismatch') {
            damagedRevision = {
              status: revision.status,
              head: headRead.head,
              raw: headRead.raw,
              etag: headRead.etag,
              validator: headRead.token ?? headRead.revisionToken ?? headRead.validator ?? headRead.etag,
            };
            invalidRepresentation = {
              reason: `head-revision-${revision.status}`,
              etag: headRead.etag,
              bytes: headRead.raw,
            };
          } else if (revision.status !== 'ok') {
            return {
              status: 'blocked', operation: 'repairRemote', code: `head-revision-${revision.status}`,
              message: '服务器指针引用的修订当前不可用，且不属于已确认损坏，拒绝修复。',
            };
          } else {
            return { status: 'blocked', operation: 'repairRemote', code: 'head-valid', message: '服务器同步指针正常，不允许执行上传修复。' };
          }
        }
        if (invalidRepresentation === null) {
          return { status: 'blocked', operation: 'repairRemote', code: 'head-valid', message: '服务器同步指针正常，不允许执行上传修复。' };
        }
        const repairable = ['invalid-json', 'invalid-revision', 'unexpected-fields',
          'invalid-created-at', 'invalid-device-id', 'invalid-generation', 'invalid-parent'];
        if (!damagedRevision && !repairable.includes(invalidRepresentation.reason)) {
          return {
            status: 'blocked', operation: 'repairRemote', code: 'head-not-repairable',
            message: '该服务器同步指针不属于可显式修复的异常表示。',
            reason: invalidRepresentation.reason,
          };
        }
        const tag = invalidHeadTag({ vaultId, headRead: { invalid: invalidRepresentation } });
        const generation = damagedRevision
          ? (damagedRevision.head.generation ?? null)
          : headGenerationOf(headRead);
        if (typeof options.expectedHeadGeneration !== 'string' || typeof options.confirmationTag !== 'string') {
          return { status: 'blocked', operation: 'repairRemote', code: 'invalid-request', message: '修复必须同时提供 expectedHeadGeneration 与 confirmationTag。' };
        }
        if (options.confirmationTag !== tag) {
          return staleResult('repairRemote', 'confirmation-tag-mismatch', {
            expectedHeadGeneration: generation,
            confirmationTag: tag,
          });
        }
        if (options.expectedHeadGeneration !== generation) {
          return staleResult('repairRemote', 'head-generation-mismatch', {
            expectedHeadGeneration: generation,
            confirmationTag: tag,
          });
        }
        const validRevisionId = state.baseRevisionId;
        if (!validRevisionId) {
          return {
            status: 'blocked',
            operation: 'repairRemote',
            code: 'no-valid-revision',
            message: '没有可用的有效修订，无法建立新的同步指针。',
          };
        }
        const passphrase = await resolvePassphrase();
        const peerGate = await readPeers(state, null);
        if (!sameVersionIdentity(peerGate.remoteDshVersion, dshVersion)) {
          return { status: 'blocked', operation: 'repairRemote', code: 'running-version-mismatch',
            message: '已配对设备的版本与本机运行版本不一致，拒绝修复。',
            runningVersion: dshVersion, peerVersion: peerGate.remoteDshVersion };
        }
        const base = await readBase(passphrase, state);
        const baseVersion = base.snapshot?.source?.dshVersion;
        if (!sameVersionIdentity(baseVersion, dshVersion)) {
          return { status: 'blocked', operation: 'repairRemote', code: 'snapshot-version-mismatch',
            message: '保存的有效快照版本与本机 DSH 版本不一致，拒绝建立新的同步指针。' };
        }
        let sealedRepair = null;
        let repairRevision = validRevisionId;
        let preparedAttempt = null;
        if (damagedRevision && typeof store.prepareHeadRepair !== 'function') {
          const baseRevision = await store.readRevision(validRevisionId);
          const entries = await snapshots.unpack(baseRevision.bytes, passphrase);
          sealedRepair = await snapshots.pack(entries, passphrase);
          repairRevision = sha256Hex(sealedRepair);
        }
        const headFormat = { format: 'dshsync.head/1' };
        const newHead = {
          ...headFormat,
          revision: repairRevision,
          parent: damagedRevision ? damagedRevision.head.revision : null,
          deviceId,
          createdAt: nowIso(now),
        };
        if ((await readPeers(state, null)).fingerprint !== peerGate.fingerprint) {
          return { status: 'blocked', operation: 'repairRemote', code: 'peer-changed-before-repair', message: '设备版本在修复前变化，已停止。' };
        }
        const repairOperation = {
          id: `op-${randomUUID()}`,
          kind: 'repairRemote',
          vaultId,
          deviceId,
          phase: 'remote-pending',
          planRevision: null,
          mode: null,
          categories: null,
          excludedKeys: [],
          localActions: [],
          undo: null,
          target: {
            revisionId: newHead.revision,
            candidate: {
              revision: newHead.revision,
              parent: newHead.parent,
              deviceId: newHead.deviceId,
              createdAt: newHead.createdAt,
            },
            observedHead: {
              reason: invalidRepresentation.reason,
              etag: invalidRepresentation.etag ?? null,
              digest: invalidRepresentation.bytes ? sha256Hex(Buffer.from(invalidRepresentation.bytes)) : null,
            },
          },
          remoteBefore: {
            generation,
            revision: damagedRevision ? damagedRevision.head.revision : null,
            validator: invalidRepresentation.etag ?? null,
            peerFingerprint: peerGate?.fingerprint ?? null,
          },
          committed: null,
          reason: null,
          transaction: null,
          startedAt: nowIso(now),
          ...(supersededPublication === null ? {} : { superseded: supersededPublication }),
        };
        // The old publication's evidence must outlive the repair record: a
        // successful repair clears the operation, so the bounded audit keeps
        // the last superseded publication on its own.
        if (supersededPublication !== null) state.supersededPublication = supersededPublication;
        state.operation = repairOperation;
        await writeState(state);
        if (typeof store.prepareHeadRepair === 'function') {
          const prepared = await store.prepareHeadRepair(damagedRevision
            ? {
              kind: 'damaged-revision',
              observedHead: {
                bytes: Buffer.from(headRead.raw),
                etag: headRead.etag ?? null,
                digest: sha256Hex(Buffer.from(headRead.raw)),
                revisionToken: headRead.token ?? headRead.revisionToken ?? headRead.validator ?? headRead.etag ?? null,
                head: headRead.head,
              },
              damage: { revision: damagedRevision.head.revision, status: damagedRevision.status },
              newHead: { ...headFormat, revision: validRevisionId, parent: null, deviceId, createdAt: nowIso(now) },
            }
            : {
              kind: 'invalid-head',
              invalid: {
                bytes: Buffer.from(invalidRepresentation.bytes),
                etag: invalidRepresentation.etag ?? null,
                digest: sha256Hex(Buffer.from(invalidRepresentation.bytes)),
              },
              newHead: { ...headFormat, revision: validRevisionId, parent: null, deviceId, createdAt: nowIso(now) },
            });
          preparedAttempt = prepared;
          repairOperation.target = {
            revisionId: prepared.head.revision,
            candidateDigest: prepared.digest,
            candidateGeneration: prepared.generation,
            candidateBytes: Buffer.from(prepared.bytes).toString('base64'),
            observedHead: repairOperation.target.observedHead,
            candidate: {
              revision: prepared.head.revision,
              parent: prepared.head.parent,
              deviceId: prepared.head.deviceId,
              createdAt: prepared.head.createdAt,
            },
          };
          state.operation = repairOperation;
          await writeState(state);
        } else if (invalidRepresentation.bytes) {
          const digest = sha256Hex(Buffer.from(invalidRepresentation.bytes));
          state.localQuarantine = [
            { digest, bytes: Buffer.from(invalidRepresentation.bytes).toString('base64'), at: nowIso(now) },
            ...(state.localQuarantine ?? []).filter((entry) => entry.digest !== digest),
          ].slice(0, 8);
          await writeState(state);
        }
        let result;
        try {
          if (preparedAttempt) {
            const attempt = await store.repairHead({ attempt: preparedAttempt });
            if (attempt.status === 'applied' || attempt.status === 'exact-landed') {
              result = { ...attempt, head: attempt.head ?? preparedAttempt.head };
            } else if (attempt.status === 'superseded') {
              state.operation = null;
              await writeState(state);
              return staleResult('repairRemote', 'remote-superseded');
            } else if (attempt.status === 'unchanged-original') {
              state.operation = null;
              await writeState(state);
              return { status: 'stale-preview', operation: 'repairRemote', code: 'repair-not-applied', message: '条件写入未落地；请重新观察后再试。' };
            } else if (attempt.status === 'refused') {
              state.operation = null;
              await writeState(state);
              return { status: 'blocked', operation: 'repairRemote', code: attempt.reason ?? 'repair-refused', message: '服务器拒绝了修复候选。' };
            } else {
              repairOperation.reason = attempt.reason ?? 'repair-outcome-unknown';
              state.operation = repairOperation;
              await writeState(state);
              return { status: 'unknown', operation: 'repairRemote', code: 'repair-outcome-unknown', pending: sanitizePending(repairOperation) };
            }
          } else if (damagedRevision) {
            result = await store.publish({ sealedBytes: sealedRepair, deviceId, expectedEtag: headRead.etag });
            if (result.status === 'conflict') {
              state.operation = null;
              await writeState(state);
              return staleResult('repairRemote', 'head-representation-changed');
            }
            if (result.status === 'unknown') {
              repairOperation.reason = 'repair-outcome-unknown';
              state.operation = repairOperation;
              await writeState(state);
              return { status: 'unknown', operation: 'repairRemote', code: 'repair-outcome-unknown', pending: sanitizePending(repairOperation) };
            }
            if (result.status !== 'applied' && result.status !== 'unchanged') {
              state.operation = null;
              await writeState(state);
              return fault('repairRemote', new SyncError('remote-data-invalid', '修复发布返回未知状态。'));
            }
            result = { ...result, head: result.head ?? newHead, quarantinedId: sha256Hex(Buffer.from(invalidRepresentation.bytes)) };
          } else {
            result = await store.repairHead({ invalid: invalidRepresentation, newHead });
          }
        } catch (error) {
          const mapped = describeError(error);
          if (mapped.code === 'network' || mapped.code === 'write-unknown' || mapped.source === 'WRITE_OUTCOME_UNKNOWN') {
            repairOperation.reason = mapped.code;
            state.operation = repairOperation;
            await writeState(state);
            return { status: 'unknown', operation: 'repairRemote', code: 'repair-outcome-unknown', message: '修复写入结果无法确认，已保留待核对记录。', pending: sanitizePending(state.operation) };
          }
          state.operation = null;
          await writeState(state);
          return { status: 'blocked', operation: 'repairRemote', code: mapped.code ?? 'repair-rejected', message: mapped.message ?? '服务器拒绝了修复。' };
        }
        const actualHead = result.head ?? newHead;
        const originalDigest = invalidRepresentation.bytes ? sha256Hex(Buffer.from(invalidRepresentation.bytes)) : null;
        if (originalDigest) {
          state.localQuarantine = [
            { digest: originalDigest, bytes: Buffer.from(invalidRepresentation.bytes).toString('base64'), at: nowIso(now) },
            ...(state.localQuarantine ?? []).filter((entry) => entry.digest !== originalDigest),
          ].slice(0, 8);
        }
        state.baseRevisionId = actualHead.revision;
        state.operation = null;
        lastPreview = null;
        const repaired = {
          status: 'repaired',
          operation: 'repairRemote',
          code: null,
          quarantineId: result.quarantinedId ?? null,
          headGeneration: actualHead.generation ?? null,
          revision: actualHead.revision,
        };
        recordResult(state, repaired);
        await writeState(state);
        return repaired;
      } catch (error) {
        return fault('repairRemote', error);
      }
    });
  }

  /**
   * A remote-only publish has no local effect, so it is proven only by the
   * authenticated head.
   *
   * Landed evidence is one of:
   * - a complete four-field committed observation this coordinator recorded
   *   from its own successful publish (a 200/unchanged response plus a
   *   verified revision read);
   * - the current head being exactly the published revision;
   * - the published revision appearing in the committed head chain that
   *   starts at the current head, which means a later committed snapshot was
   *   built on it.
   *
   * The chain is bounded and each link must be a unique committed head, so
   * several later publishes can still be proven. An uploaded immutable
   * revision body, or a history record off that chain, is never proof of
   * commitment by itself: this vault writes the revision before the head,
   * so a body can exist without the pointer ever moving. A compatible record
   * that carries only the revision cannot contradict the pointer either, so
   * it stays unresolved instead of being cleared. Everything else is unknown.
   */
  async function classifyRemoteCommit(op, headRead) {
    const committed = op.committed && typeof op.committed.revision === 'string' ? op.committed : null;
    const completeObservation = committed !== null
      && typeof committed.generation === 'string' && committed.generation.length > 0
      && typeof committed.validator === 'string' && committed.validator.length > 0
      && typeof committed.rawDigest === 'string' && committed.rawDigest.length > 0;
    if (completeObservation) {
      return { status: 'landed', revision: committed.revision, generation: committed.generation, evidence: 'committed-observation' };
    }
    const candidate = committed?.revision
      ?? (typeof op.target?.revisionId === 'string' ? op.target.revisionId : null);
    // A committed record that lacks the full observation is compatible state:
    // it may not clear the operation, but it also takes the same evidence path
    // as any other candidate.
    const notLanded = (reason) => (committed
      ? { status: 'unknown', reason: 'commit-record-conflicts-with-head' }
      : { status: 'not-landed', reason });
    // The target revision is persisted before the publish is attempted, so a
    // missing candidate means no publish ever started: there is nothing to land.
    if (candidate === null) return { status: 'not-landed', reason: 'publish-not-attempted' };
    if (!headRead || headRead.invalid) return { status: 'unknown', reason: 'head-unavailable' };
    const head = headRead.head ?? null;
    if (head === null) return notLanded('no-head');
    if (head.revision === candidate) {
      // The current pointer is the candidate revision, but it may still be a
      // different representation than the commit this operation made. The
      // identity of the successful conditional write decides, and the
      // settlement keeps that identity instead of the pointer's.
      const identity = op.publishIdentity ?? null;
      if (identity !== null && !publishObservationMatches(identity, headRead, op.publishStrategy ?? null)) {
        return { status: 'unknown', reason: 'head-representation-changed' };
      }
      return {
        status: 'landed',
        revision: candidate,
        generation: identity?.generation ?? head.generation ?? null,
        evidence: 'current-head',
      };
    }
    if (typeof head.parent === 'string' && head.parent === candidate) {
      return { status: 'landed', revision: candidate, generation: null, evidence: 'verified-descendant' };
    }
    const before = op.remoteBefore ?? null;
    const unchanged = Boolean(before) && sameHeadObservation(before, headObservation(headRead));
    if (!unchanged) {
      // The pointer evidence that needs no history comes first: a root head,
      // and a direct child of the pre-attempt head this operation recorded.
      // Both prove the conditional write was superseded, whatever the older
      // history looks like.
      if (head.parent === null) return notLanded('root-head-created-from-no-head');
      if (before && typeof before.revision === 'string' && before.revision !== candidate
        && head.parent === before.revision) {
        return notLanded('child-built-on-pre-attempt-head');
      }
      // The published revision may be an ancestor further up the committed
      // chain. The search is targeted: it starts at the head this call read
      // and stops as soon as an intermediate committed head's parent is the
      // target, so the target's own record and every older ancestor stay
      // irrelevant.
      const ancestry = await committedAncestorOf(candidate, headRead);
      if (ancestry.status === 'ancestor') {
        return { status: 'landed', revision: candidate, generation: null, evidence: 'verified-ancestor' };
      }
      if (ancestry.status === 'inconclusive') {
        return { status: 'unknown', reason: ancestry.reason };
      }
      return notLanded('target-not-in-committed-ancestry');
    }
    return notLanded('head-unchanged');
  }

  function isRemoteOnlyPublish(op) {
    return Boolean(op) && (op.kind === 'apply' || op.kind === 'follow')
      && (op.localActions ?? []).length === 0;
  }

  /**
   * The identity a successful conditional write returned.
   *
   * The response owns this commit's representation: the revision it wrote,
   * the generation it generated, and the validator that belongs to the write
   * strategy in use - the strong ETag of the head pointer, and the portable
   * digest token the Vault returns for it. It is persisted before the first
   * read back, so a pointer that no longer represents it can be refused
   * later instead of being adopted.
   */
  function publishIdentityOf(published) {
    if (!published || typeof published !== 'object') return null;
    const revision = typeof published.revisionId === 'string' ? published.revisionId
      : (typeof published.head?.revision === 'string' ? published.head.revision : null);
    if (revision === null) return null;
    return {
      revision,
      generation: typeof published.head?.generation === 'string' ? published.head.generation : null,
      etag: typeof published.etag === 'string' ? published.etag : null,
      digest: typeof published.revisionToken === 'string' ? published.revisionToken : null,
    };
  }

  /**
   * The write strategy the store actually used, as the Vault reports it.
   *
   * The strategy decides which validator owns the pointer, so it is captured
   * at the successful conditional write and stored with the observation. The
   * appearance of an ETag never decides it: a lock writer may hand out a
   * strong ETag that changes with the metadata alone.
   */
  function publishStrategy() {
    try {
      return typeof store.writeStrategy === 'string' ? store.writeStrategy : null;
    } catch {
      return null;
    }
  }

  /**
   * Whether a head observation still represents a stored publish identity.
   *
   * The validator that belongs to the write strategy decides: in lock mode
   * the content token of the pointer bytes, in strong ETag mode the strong
   * ETag itself. The first read back and every recovery path use this one
   * rule, so a representation that was refused stays refused.
   */
  function publishObservationMatches(identity, current, strategy = null) {
    if (!identity || typeof identity !== 'object') return true;
    const head = current?.head ?? null;
    if (!head || typeof head !== 'object') return false;
    if (head.revision !== identity.revision) return false;
    if (identity.generation !== null && head.generation !== identity.generation) return false;
    if (strategy === 'lock') {
      if (identity.digest === null) return false;
      return typeof current.revisionToken === 'string' && current.revisionToken === identity.digest;
    }
    if (identity.etag !== null && !identity.etag.startsWith('W/')) {
      if (typeof current.etag !== 'string' || current.etag !== identity.etag) return false;
    } else if (identity.digest !== null) {
      if (typeof current.revisionToken !== 'string' || current.revisionToken !== identity.digest) return false;
    } else {
      return false;
    }
    if (identity.digest !== null && typeof current.revisionToken === 'string'
      && current.revisionToken !== identity.digest) return false;
    return true;
  }

  /**
   * Whether the current pointer still allows a settlement that executes
   * nothing locally.
   *
   * A mixed operation published a revision and recorded the full observation
   * of that commit: revision, generation, validator and raw digest. While the
   * current pointer is that candidate, it must still represent it - a
   * pointer that carries the same revision but a different generation,
   * validator or raw bytes is a different representation and fails closed. A
   * pointer that legitimately advanced keeps its own safe determination (a
   * verified descendant or a verified committed ancestor), and an unknown one
   * fails closed. A revision that merely decrypts proves nothing about the
   * pointer, so it is never a substitute for this check.
   */
  async function remoteEvidenceAllowsSettlement(op, recoveryHead) {
    const candidate = op.target?.revisionId ?? null;
    // An operation that published nothing has no pointer to represent.
    if (candidate === null) return { ok: true, code: null };
    const head = recoveryHead?.head ?? null;
    if (head === null) return { ok: false, code: 'recovery-head-changed' };
    if (head.revision === candidate) {
      const committed = op.committed ?? null;
      if (committed && typeof committed.revision === 'string'
        && committed.generation !== null && committed.generation !== undefined
        && committed.validator !== null && committed.validator !== undefined
        && committed.rawDigest !== null && committed.rawDigest !== undefined
        && !sameHeadObservation(committed, headObservation(recoveryHead))) {
        return { ok: false, code: 'recovery-head-representation-changed' };
      }
      return { ok: true, code: null };
    }
    // The pointer is elsewhere: only evidence that it legitimately advanced
    // may settle this operation.
    if (typeof head.parent === 'string' && head.parent === candidate) return { ok: true, code: null };
    const ancestry = await committedAncestorOf(candidate, recoveryHead);
    if (ancestry.status === 'ancestor') return { ok: true, code: null };
    return { ok: false, code: 'recovery-head-changed' };
  }

  /**
   * Whether the target revision is a committed ancestor of the current head.
   *
   * The search starts at the head this call just read and follows the
   * committed history records of the *intermediate* heads only. It stops the
   * moment an intermediate head's parent is the target: the target's own
   * history record and every older ancestor are irrelevant, because that
   * parent link already proves the target was a committed head.
   *
   * A missing, ambiguous, cyclic or out-of-bounds link is inconclusive and
   * leaves the caller undecided. A chain that reaches its root without the
   * target proves the target is not in the committed history.
   */
  async function committedAncestorOf(target, headRead, maxDepth = 32) {
    const current = headRead?.head ?? null;
    if (!current || typeof current.revision !== 'string') return { status: 'inconclusive', reason: 'no-head' };
    if (typeof store.listHistory !== 'function') return { status: 'inconclusive', reason: 'history-unavailable' };
    let history;
    try { history = await store.listHistory(); } catch { return { status: 'inconclusive', reason: 'history-unavailable' }; }
    if (!Array.isArray(history)) return { status: 'inconclusive', reason: 'history-unavailable' };
    const byRevision = new Map();
    for (const record of history) {
      if (!record || (record.invalidReason !== null && record.invalidReason !== undefined)) continue;
      const head = record.head ?? null;
      if (!head || typeof head.revision !== 'string') continue;
      const list = byRevision.get(head.revision) ?? [];
      list.push(head);
      byRevision.set(head.revision, list);
    }
    const seen = new Set([current.revision]);
    let node = current;
    for (let depth = 0; depth < maxDepth; depth += 1) {
      const parent = typeof node.parent === 'string' ? node.parent : null;
      if (parent === null) return { status: 'not-ancestor' };
      if (parent === target) return { status: 'ancestor' };
      if (seen.has(parent)) return { status: 'inconclusive', reason: 'ancestry-cycle' };
      const candidates = byRevision.get(parent) ?? [];
      if (candidates.length === 0) return { status: 'inconclusive', reason: 'intermediate-history-missing' };
      // The identity must be unique: two committed heads for one revision
      // would make the ancestry ambiguous.
      if (candidates.length > 1) return { status: 'inconclusive', reason: 'intermediate-history-ambiguous' };
      const head = candidates[0];
      seen.add(head.revision);
      node = head;
    }
    return { status: 'inconclusive', reason: 'ancestry-out-of-bounds' };
  }

  /**
   * Finalizes a remote-only publish from the authenticated head alone. It
   * never reads local bytes and never calls the Desktop writer, so a later
   * local edit or an unavailable local capture cannot change the outcome.
   * The common base advances to the original published revision in the
   * operation's own scope.
   */
  async function completeRemoteOnly(state, op, headRead = null) {
    if (!isRemoteOnlyPublish(op)) return null;
    let observed = headRead;
    if (observed === null) {
      try { observed = await store.readHead({ allowMissingEtag: true }); } catch { observed = null; }
    }
    const classified = await classifyRemoteCommit(op, observed);
    if (classified.status === 'unknown') {
      return {
        status: 'unknown', operation: 'recover', code: 'remote-commit-unverified',
        message: '服务器指针不足以证明本次发布是否落地，保持待核对。',
        pending: sanitizePending(op),
        transaction: { state: 'unknown', reason: 'remote-commit-unverified', restartRequired: false },
      };
    }
    if (classified.status === 'not-landed') {
      state.operation = null;
      state.pending = null;
      lastPreview = null;
      // A record that holds the identity of a successful conditional write
      // did publish: a pointer that came back to its predecessor means the
      // publication was superseded, not that it never happened. The audit
      // keeps that outcome.
      if (publicationWasConfirmed(op)) {
        const result = { status: 'stale-preview', operation: 'recover', code: 'published-superseded', message: '这次发布曾经成功，服务器指针随后回到发布之前的表示；请重新预览。', reconciled: 'superseded' };
        recordResult(state, result);
        await writeState(state);
        return result;
      }
      await writeState(state);
      // A head that never moved (or no head at all) means this publish was
      // simply not applied. A head that moved to an unrelated revision was
      // superseded by another device, so the user must preview again.
      if (classified.reason === 'no-head' || classified.reason === 'head-unchanged'
        || classified.reason === 'publish-not-attempted') {
        return { status: 'noop', operation: 'recover', code: 'write-not-applied', reconciled: 'not-applied' };
      }
      return { status: 'stale-preview', operation: 'recover', code: 'remote-superseded', reconciled: 'not-applied' };
    }
    // Pointer evidence says this revision was committed, but the common base
    // is only useful if the next preview can read it back. Read and decode the
    // revision before advancing the base; a revision that is temporarily
    // unreadable, or a wrong passphrase, keeps the operation pending.
    try {
      const revision = await store.readRevision(classified.revision);
      const entries = await snapshots.unpack(revision.bytes, await resolvePassphrase());
      const document = await documents.decode(entries);
      if (!Array.isArray(document.items)) throw new SyncError('snapshot-invalid', '已发布的快照内容不可用。');
    } catch (error) {
      const wrongPassphrase = error?.name === 'SealError'
        && (error.code === 'AUTH_FAILED' || error.code === 'BAD_PASSPHRASE' || error.code === 'passphrase');
      return {
        status: 'unknown', operation: 'recover',
        code: wrongPassphrase ? 'passphrase' : 'remote-base-unreadable',
        message: wrongPassphrase
          ? '口令不正确，无法读取已发布的修订，保持待核对。'
          : '已发布的修订暂时无法读取，保持待核对。',
        pending: sanitizePending(op),
        transaction: { state: 'unknown', reason: wrongPassphrase ? 'passphrase' : 'remote-base-unreadable', restartRequired: false },
      };
    }
    const headForBase = {
      revision: classified.revision,
      generation: classified.generation ?? null,
    };
    await completeOperation(state, op, headForBase);
    lastPreview = null;
    const result = {
      status: 'applied', operation: 'recover', code: 'remote-only-recovered', recovered: true,
      headGeneration: headForBase.generation, changed: null, undoRevision: op.undo?.revision ?? null,
    };
    recordResult(state, result);
    await writeState(state);
    return result;
  }

  /**
   * The shared proof for a local effect that already landed.
   *
   * Three completion paths exist and each has its own authoritative proof:
   *
   * - a remote-only publish is decided by the authenticated head, never by
   *   the local bytes;
   * - a normal Desktop commit is proven by the committed transaction identity
   *   together with the semantic and raw values it recorded;
   * - a bound deferred transaction needs the M5 receipt, because only M5 knows
   *   the after-image of a deferred replay.
   *
   * A local-only operation (undo, restoreUndo) changes nothing on the server,
   * so its proof is entirely local: the trusted local after-image plus the
   * committed transaction identity. It must not require the server, because
   * the server may be offline while the local undo is already committed.
   */
  async function verifyLandedProof(state, op, observed = null) {
    if (typeof op.expectedAfterSnapshotDigest !== 'string') {
      return { ok: false, code: 'local-after-image-unverified', landed: false };
    }
    let localNow;
    try { localNow = await captureLocal(); } catch { localNow = null; }
    if (!localNow || fullSnapshotDigest(localNow) !== op.expectedAfterSnapshotDigest || !replicaEffectsObserved(op, localNow)) {
      return { ok: false, code: 'local-after-image-unverified', landed: false };
    }
    const localOnly = op.kind === 'undo' || op.kind === 'restoreUndo' || Boolean(op.replicaAdoption);
    const revisionId = localOnly
      ? null
      : (op.committed?.revision ?? op.remoteBefore?.revision ?? op.approvedHead?.revision ?? null);
    if (revisionId) {
      try {
        const revision = await store.readRevision(revisionId);
        const entries = await snapshots.unpack(revision.bytes, await resolvePassphrase());
        const document = await documents.decode(entries);
        if (!Array.isArray(document.items)) return { ok: false, code: 'recovery-snapshot-unverified', landed: true };
      } catch {
        return { ok: false, code: 'recovery-snapshot-unverified', landed: true };
      }
    }
    // A remote-only publish has no local effect to prove.
    if ((op.localActions ?? []).length === 0) {
      return { ok: true, code: 'remote-only-recovered', landed: true };
    }
    // The caller may hand in the Desktop state it already observed, so a
    // settlement never crosses a transaction that appeared after that
    // observation.
    let desktopStatus = observed;
    if (desktopStatus === null) {
      if (typeof desktop.status !== 'function') {
        return { ok: true, code: 'local-verified-applied', landed: true };
      }
      try { desktopStatus = await desktop.status(); } catch {
        return { ok: false, code: 'desktop-status-failed', landed: true };
      }
      if (!desktopStatus || typeof desktopStatus !== 'object') {
        return { ok: false, code: 'desktop-status-failed', landed: true };
      }
    }
    if (desktopStatus.invalidJournal === true) {
      return { ok: false, code: 'desktop-journal-unreadable', landed: true };
    }
    // The same observation that carries the proof also carries the Desktop's
    // own transactions. An active journal may have written the local bytes,
    // so no proof and no receipt may be consumed across it.
    if (!statusWithoutActiveTransaction(desktopStatus)) {
      return { ok: false, code: 'desktop-transaction-unverified', landed: true };
    }
    const receipt = desktopStatus.lastCommitted?.receipt ?? null;
    const bound = typeof op.desktopTransactionId === 'string' && op.desktopTransactionId.length > 0;
    const receiptProof = await verifyReceiptProof(op, desktopStatus);
    if (receiptProof.ok) return { ok: true, code: receiptProof.code, landed: true };
    if (bound && receipt && receipt.id === op.desktopTransactionId) {
      // A receipt exists for this operation but its control image no longer
      // matches: the after-state is not proven.
      return { ok: false, code: receiptProof.code, landed: true };
    }
    if (isDeferredOperation(op)) {
      // A deferred transaction is only proven by the M5 receipt.
      return { ok: false, code: 'desktop-receipt-unavailable', landed: true };
    }
    const committed = desktopStatus.lastCommitted ?? null;
    if (committed && bound && committed.transactionId === op.desktopTransactionId && committed.state === 'committed') {
      // A normal Desktop commit whose transaction identity this operation
      // already holds. The identity must have been observed for this call —
      // the writer's own id, or a verified journal.
      if (!hasTrustedIdentity(op)) return { ok: false, code: 'desktop-commit-unproven', landed: true };
      const legacyRecord = isLegacyBoundRecord(op);
      // A proof reported for this commit governs every record. For a per-call
      // record it is the modern contract; for a legacy record it means the
      // commit was re-issued by a writer that speaks the proof contract, so an
      // unverified or unusable proof never falls back to the historical
      // evidence. A record whose Desktop reports no proof at all keeps its own
      // identity and raw-image gate below.
      if (committed.proof !== undefined) {
        const proof = await correlatedCommitProof(op, desktopStatus);
        return { ok: proof.ok, code: proof.code, landed: true };
      }
      // A record without a proof to consult — a genuine legacy record, or a
      // per-call record completed by a writer that predates the proof
      // contract — keeps its own identity and raw-image gate. A legacy record
      // is never re-proven by the modern contract; it keeps the gate it was
      // bound with.
      const recorded = typeof op.desktopRawAfterDigest === 'string' ? op.desktopRawAfterDigest : null;
      if (recorded !== null) {
        if (!isDigestValue(recorded)) return { ok: false, code: 'desktop-commit-unproven', landed: true };
        if (typeof desktop.localDigest !== 'function') return { ok: false, code: 'desktop-local-digest-unavailable', landed: true };
        let controlDigest = null;
        try { controlDigest = await desktop.localDigest(); } catch { controlDigest = null; }
        if (!isDigestValue(controlDigest)) return { ok: false, code: 'desktop-local-digest-unavailable', landed: true };
        if (controlDigest !== recorded) return { ok: false, code: 'desktop-after-image-unverified', landed: true };
        return { ok: true, code: 'desktop-commit-verified', landed: true };
      }
      // A legacy record without a recorded after-image is only accepted through
      // the verified historical before-image that bound it, and only when the
      // record really predates the per-call attempt identity.
      if (legacyRecord
        && typeof op.desktopRawBeforeDigest === 'string' && op.desktopRawBeforeDigest.length > 0
        && typeof op.approvedTransactionDigest === 'string' && op.approvedTransactionDigest.length > 0
        && op.desktopRawBeforeDigest === op.approvedTransactionDigest) {
        return { ok: true, code: 'desktop-commit-verified', landed: true };
      }
      return { ok: false, code: 'desktop-commit-unproven', landed: true };
    }
    // An ordinary commit that this operation never observed is only proven by
    // M13's correlated proof.
    if (committed && committed.state === 'committed') {
      const proof = await correlatedCommitProof(op, desktopStatus);
      if (proof.ok) return { ok: true, code: proof.code, landed: true };
      return { ok: false, code: proof.code, landed: true };
    }
    const journal = desktopStatus.transaction ?? null;
    if (journal) {
      if (journal.state === 'invalid-journal' || journal.state === 'needs-attention') {
        return { ok: false, code: 'desktop-journal-needs-attention', landed: true };
      }
      return { ok: false, code: 'desktop-transaction-unverified', landed: true };
    }
    return { ok: false, code: 'desktop-receipt-unavailable', landed: true };
  }

  /**
   * A deferred transaction is one the Desktop parked for a later *live*
   * replay; only M5 can produce the receipt that proves its after-image.
   *
   * An offline packaged activation is not deferred in that sense: it commits
   * the very transaction identity the coordinator already bound, and M5 proves
   * its after-image with the local control image. Requiring a receipt there
   * would demand a proof that path never produces.
   */
  function isDeferredOperation(op) {
    if (op.desktopTransactionReason === 'row-not-yet-addressable') return true;
    return op.desktopJournalState === 'restart-pending' && op.desktopTransactionMode === 'live';
  }

  /**
   * Whether a Desktop journal belongs to this operation and may be bound to
   * it.
   *
   * The journal must carry this call's identity, direction, DSH version and
   * the pre-approved semantic digests, and it must be a complete identity
   * record. The raw before-image must be the one this operation approved:
   * a journal that was written against a different local control image
   * belongs to another call, however well the semantic digests match. A
   * journal that does not match is never adopted.
   */
  function journalMatchesOperation(op, journal) {
    if (!journal || typeof journal !== 'object') return false;
    if (typeof journal.id !== 'string' || journal.id.length === 0) return false;
    if (journal.direction !== 'apply') return false;
    if (!journalBelongsToOperation(op, journal)) return false;
    if (typeof journal.dshVersion !== 'string' || typeof op.localDshVersion !== 'string') return false;
    if (journal.dshVersion !== op.localDshVersion) return false;
    const semantic = ['approvedSnapshotDigest', 'approvedLocalDigest', 'expectedAfterSnapshotDigest'];
    if (!semantic.every((field) => typeof journal[field] === 'string' && journal[field] === op[field])) return false;
    if (typeof journal.startedAt !== 'string' || typeof journal.envelopeDigest !== 'string') return false;
    if (typeof journal.rawBeforeDigest !== 'string') return false;
    // The approved raw before-image: without it the journal cannot be shown
    // to be this operation's transaction.
    if (typeof op.approvedTransactionDigest !== 'string' || op.approvedTransactionDigest.length === 0) return false;
    if (journal.rawBeforeDigest !== op.approvedTransactionDigest) return false;
    if (journal.rawAfterDigest !== null && typeof journal.rawAfterDigest !== 'string') return false;
    return true;
  }

  /**
   * Binds a verified Desktop journal to an operation whose identity was not
   * known yet, and persists the binding. This only happens after the journal
   * has been checked against this operation's plan, approval, version,
   * direction and semantic digests.
   */
  function bindJournalIdentity(op, journal) {
    if (!journalMatchesOperation(op, journal)) return false;
    if (typeof op.desktopTransactionId === 'string' && op.desktopTransactionId.length > 0) return false;
    op.desktopTransactionId = journal.id;
    if (typeof journal.dshVersion === 'string') op.desktopDshVersion = journal.dshVersion;
    if (typeof journal.mode === 'string') op.desktopTransactionMode = journal.mode;
    if (typeof journal.reason === 'string') op.desktopTransactionReason = journal.reason;
    if (typeof journal.state === 'string') op.desktopJournalState = journal.state;
    if (typeof journal.startedAt === 'string') op.desktopStartedAt = journal.startedAt;
    if (typeof journal.envelopeDigest === 'string') op.desktopEnvelopeDigest = journal.envelopeDigest;
    if (journal.identityVersion === 1) op.desktopIdentityVersion = 1;
    if (typeof journal.rawBeforeDigest === 'string') op.desktopRawBeforeDigest = journal.rawBeforeDigest;
    if (typeof journal.rawAfterDigest === 'string' || journal.rawAfterDigest === null) op.desktopRawAfterDigest = journal.rawAfterDigest;
    if (typeof journal.approvedLocalDigest === 'string') op.desktopApprovedLocalDigest = journal.approvedLocalDigest;
    // The journal was verified against this call's identity, so it is now a
    // trusted identity for the operation.
    op.desktopIdentitySource = 'journal';
    return true;
  }

  /**
   * Completes an operation whose local effect already landed. The proof comes
   * from the shared validation, so a moved pointer cannot skip the receipt.
   */
  async function completeWhenLocallyLanded(state, op, observed = null) {
    const proof = await verifyLandedProof(state, op, observed);
    if (!proof.ok) return null;
    const headForBase = {
      revision: op.committed?.revision ?? op.remoteBefore?.revision ?? op.approvedHead?.revision ?? null,
      generation: op.committed?.generation ?? op.remoteBefore?.generation ?? op.approvedHead?.generation ?? null,
    };
    await completeOperation(state, op, headForBase);
    lastPreview = null;
    const result = {
      status: 'applied', operation: 'recover', code: proof.code, recovered: true,
      headGeneration: headForBase.generation, changed: null, undoRevision: op.undo?.revision ?? null,
    };
    recordResult(state, result);
    await writeState(state);
    return result;
  }

  async function settleNeverApplied(state, op) {
    if (typeof op.approvedSnapshotDigest !== 'string' || typeof desktop.retireSyncAttempt !== 'function') return null;
    if (!op.desktopSyncAttempt && (op.desktopDispatch !== 'not-started'
      || !supportsSyncAttempt() || !validPendingHandoff(op) || typeof desktop.status !== 'function')) return null;
    // The observation and capture reject visible effects; only retirement
    // under the writer lock can fence a request that has not entered yet.
    if (typeof desktop.status === 'function') {
      let status;
      try { status = await desktop.status(); } catch { return null; }
      if (!statusWithoutActiveTransaction(status)) return null;
      if (statusShowsThisCallCommitted(status, op)) return null;
    } else if (typeof desktop.recover === 'function') {
      return null;
    }
    let localNow;
    try { localNow = await captureLocal(); } catch { localNow = null; }
    if (!localNow || fullSnapshotDigest(localNow) !== op.approvedSnapshotDigest) return null;
    if (!op.desktopSyncAttempt) {
      let pending;
      try { pending = await handoffDesktopAttempt(state, op); } catch { return null; }
      if (pending) return null;
    }
    let retired;
    try { retired = await desktop.retireSyncAttempt(op.desktopSyncAttempt); } catch { return null; }
    if (retired?.status !== 'retired' || retired.planRevision !== attemptPlanRevision(op)
      || retired.planRevision !== op.desktopSyncAttempt.planRevision || retired.token !== op.desktopSyncAttempt.token) return null;
    try { localNow = await captureLocal(); } catch { localNow = null; }
    if (!localNow || fullSnapshotDigest(localNow) !== op.approvedSnapshotDigest) return null;
    state.operation = null;
    state.pending = null;
    lastPreview = null;
    await writeState(state);
    return { status: 'stale-preview', operation: 'recover', code: 'remote-superseded', message: '服务器指针已被其他设备改变，本机未应用；已清除待恢复记录，请重新预览。', reconciled: 'superseded' };
  }

  /**
   * The shared receipt check: the Desktop must present a verified receipt for
   * this operation, and the live control image must match its raw after-state.
   */
  async function verifyReceiptProof(op, desktopStatus) {
    if (!statusWithoutActiveTransaction(desktopStatus)) {
      return { ok: false, code: 'desktop-transaction-unverified' };
    }
    const last = desktopStatus?.lastCommitted;
    const receipt = last?.receipt;
    const digest = /^sha256:[a-f0-9]{64}$/;
    const matches = desktopStatus?.invalidJournal !== true
      && last?.state === 'committed' && receipt?.identityVersion === 1
      && receipt.verificationState === 'verified' && receipt.direction === 'apply'
      && typeof op.desktopTransactionId === 'string' && op.desktopTransactionId.length > 0
      && typeof op.planRevision === 'string' && typeof op.localDshVersion === 'string'
      && receipt.id === op.desktopTransactionId && last.transactionId === receipt.id
      && receipt.planRevision === attemptPlanRevision(op) && receipt.dshVersion === op.localDshVersion
      && typeof op.approvedSnapshotDigest === 'string' && digest.test(op.approvedSnapshotDigest)
      && typeof op.approvedLocalDigest === 'string' && digest.test(op.approvedLocalDigest)
      && typeof op.expectedAfterSnapshotDigest === 'string' && digest.test(op.expectedAfterSnapshotDigest)
      && receipt.approvedSnapshotDigest === op.approvedSnapshotDigest
      && receipt.approvedLocalDigest === op.approvedLocalDigest
      && receipt.expectedAfterSnapshotDigest === op.expectedAfterSnapshotDigest
      && typeof receipt.rawAfterDigest === 'string' && digest.test(receipt.rawAfterDigest)
      && typeof desktop.localDigest === 'function';
    if (!matches) return { ok: false, code: 'desktop-receipt-unavailable' };
    let controlDigest;
    try { controlDigest = await desktop.localDigest(); } catch { controlDigest = null; }
    if (controlDigest !== receipt.rawAfterDigest) {
      return { ok: false, code: 'desktop-after-image-unverified' };
    }
    return { ok: true, code: 'desktop-receipt-verified' };
  }

  async function settleDeferredReceipt(state, op, desktopStatus) {
    const proof = await verifyReceiptProof(op, desktopStatus);
    if (proof.ok) {
      try {
        const local = await captureLocal();
        if (local.dshVersion === op.localDshVersion
          && fullSnapshotDigest(local) === op.expectedAfterSnapshotDigest && replicaEffectsObserved(op, local)) {
          const headForBase = { revision: op.committed?.revision ?? op.remoteBefore?.revision ?? op.approvedHead?.revision ?? null };
          await completeOperation(state, op, headForBase);
          lastPreview = null;
          const result = { status: 'applied', operation: 'recover', code: 'desktop-receipt-verified', recovered: true };
          recordResult(state, result);
          await writeState(state);
          return result;
        }
        if (op.replicaAdoption) {
          const settled = await settleReplicaWithNewEdits(state, op, local, desktopStatus);
          if (settled) return settled;
        }
      } catch {
        return { status: 'unknown', operation: 'recover', code: 'desktop-after-image-unverified', message: '无法读取完成后的本机证明，保持待核对。', pending: sanitizePending(op), transaction: { state: 'unknown', reason: 'desktop-after-image-unverified', restartRequired: false } };
      }
    }
    return { status: 'unknown', operation: 'recover', code: 'desktop-after-image-unverified', message: 'Desktop 缺少可验证的完成后控制映像，保持待核对。', pending: sanitizePending(op), transaction: { state: 'unknown', reason: 'desktop-after-image-unverified', restartRequired: false } };
  }

  async function recoverReplicaPending(state, op) {
    const tools = await replicaTools();
    const sync = tools.localReplicaState(state, replicaIdentity);
    state.replicaSync = sync;
    const target = op.phase === 'prepared' ? null : op.target?.revisionId;
    const mode = state.settings.mode === 'follow-server' ? 'follow-server' : op.mode;
    const categories = op.requestedCategories.filter((category) => state.settings.categories.includes(category));
    if (target) {
      const previouslyUnadopted = categories.filter((category) => !sync.adopted[category]);
      const local = mode === 'bidirectional' && previouslyUnadopted.length < categories.length
        ? await captureReplicaBeforeAdoption(state, op, categories, true) : null;
      const passphrase = await resolvePassphrase();
      const current = await readRemote(passphrase);
      const damage = await replicaDamage(current.headRead, sync, passphrase, op);
      if (damage) return { ...damage.blocked, operation: 'recover', pending: sanitizePending(op),
        syncProgress: replicaProgress(state, { code: damage.blocked.code }) };
      const committed = await replicaPublicationEvidence(current, op, passphrase);
      if (committed) {
        sync.publishedRevision = target;
        sync.remoteRevision = current.revisionId;
        if (op.localActions.length === 0) {
          await completeOperation(state, { ...op, replicaPreservePending: true }, { revision: target });
          sync.remoteRevision = current.revisionId;
          rememberReplicaSeal(sync, current);
          if (mode === 'bidirectional' && previouslyUnadopted.length > 0) {
            if (local) await observeReplicaState(state, local, previouslyUnadopted, null, false);
            else await captureReplicaBeforeAdoption(state, op, previouslyUnadopted, false);
          }
          if (current.revisionId === target && !categories.some((category) => sync.pending[category])) {
            const result = { status: 'applied', operation: 'recover', code: 'remote-only-recovered', recovered: true,
              headRevision: target, syncProgress: replicaProgress(state) };
            recordResult(state, result);
            await writeState(state);
            lastPreview = null;
            return result;
          }
        }
      }
    }
    state.operation = null;
    state.localTransaction = null;
    lastPreview = null;
    await writeState(state);
    return runReplica(state, { mode, categories }, op.kind === 'restore' ? 'restore' : 'recover', {
      recovering: true,
      recoverApproval: op.replicaNeedsConfirmation && !target ? {
        snapshot: op.approvedSnapshotDigest, head: op.approvedHead, legacy: op.replicaAdoption.legacy, planRevision: op.planRevision,
      } : null,
    });
  }

  async function retireReplicaDesktop(state, op, desktopStatus) {
    if (!op.desktopSyncAttempt || !statusWithoutActiveTransaction(desktopStatus) || statusShowsThisCallCommitted(desktopStatus, op)) return false;
    let retired = null;
    try { retired = await desktop.retireSyncAttempt(op.desktopSyncAttempt); } catch { /* keep the durable operation */ }
    if (retired?.status !== 'retired' || retired.planRevision !== op.desktopSyncAttempt.planRevision
      || retired.token !== op.desktopSyncAttempt.token) return false;
    op.replicaDispatch = 'pending';
    state.operation = op;
    await writeState(state);
    return true;
  }

  async function recover(options = {}) {
    const result = await recoverOperation(options);
    if (!v2 || result.syncProgress) return result;
    const state = await readState();
    const code = ['applied', 'noop'].includes(result.status) ? undefined : result.code;
    return { ...result, syncProgress: replicaProgress(state, { code, transaction: result.transaction }) };
  }

  async function recoverOperation(options = {}) {
    return exclusive(async () => {
      const state = await readState();
      try {
        let op = activeOperation(state);
        if (!op) {
          return { status: 'noop', operation: 'recover', code: 'nothing-to-recover', transaction: { state: 'confirmed', reason: null, restartRequired: false } };
        }
        if (op.vaultId !== vaultId || op.deviceId !== deviceId) {
          return { status: 'blocked', operation: 'recover', code: 'operation-identity-mismatch', message: '持久化操作属于其他 vault/设备，拒绝恢复。', pending: sanitizePending(op) };
        }
        if (v2 && op.kind === 'repairRemote') {
          if (!op.target?.seal) return { status: 'blocked', operation: 'recover', code: 'recovery-snapshot-unverified', pending: sanitizePending(op) };
          return await settleReplicaRepair(state, op, 'recover', await resolvePassphrase());
        }
        if (op.replicaAdoption && op.replicaDispatch === 'pending') return await recoverReplicaPending(state, op);
        const localOnlyRecovery = op.kind === 'undo' || op.kind === 'restoreUndo' || Boolean(op.replicaAdoption);
        let recoveryHead = null;
        let recoveryPeer = null;
        if (!localOnlyRecovery) {
          try {
            recoveryHead = await store.readHead({ allowMissingEtag: true });
            if (recoveryHead.invalid) {
              if (op.kind === 'repairRemote') {
                const currentDigest = recoveryHead.invalid.bytes ? sha256Hex(Buffer.from(recoveryHead.invalid.bytes)) : null;
                const originalDigest = op.target?.observedHead?.digest ?? null;
                state.operation = null;
                lastPreview = null;
                await writeState(state);
                if (currentDigest && originalDigest && currentDigest === originalDigest) {
                  return { status: 'stale-preview', operation: 'recover', code: 'repair-not-applied', reconciled: 'unchanged-original' };
                }
                return { status: 'stale-preview', operation: 'recover', code: 'remote-superseded', reconciled: 'superseded' };
              }
              return { status: 'blocked', operation: 'recover', code: 'head-invalid', message: '服务器指针无效，拒绝自动恢复。', pending: sanitizePending(op) };
            }
            if (!v2) recoveryPeer = await readPeers(state, recoveryHead.head);
          } catch (error) {
            const mapped = describeError(error);
            return { status: 'blocked', operation: 'recover', code: `recovery-${mapped.code}`, message: '恢复前无法验证当前设备/版本，已停止。', pending: sanitizePending(op) };
          }
        }
        if (op.kind === 'repairRemote' && op.phase === 'remote-pending' && recoveryHead && !recoveryHead.invalid) {
          const headDigest = recoveryHead.raw ? sha256Hex(Buffer.from(recoveryHead.raw)) : null;
          const candidateDigest = op.target?.candidateDigest ?? null;
          const observedDigest = op.target?.observedHead?.digest ?? null;
          if (!candidateDigest) {
            return { status: 'unknown', operation: 'recover', code: 'repair-outcome-unknown', message: '兼容修复缺少精确候选回执，保持待核对。', pending: sanitizePending(op), transaction: { state: 'unknown', reason: 'repair-outcome-unknown', restartRequired: false } };
          }
          const landed = Boolean(recoveryHead.head && headDigest === candidateDigest);
          if (landed) {
            op.phase = 'remote-committed';
            op.committed = {
              revision: recoveryHead.head.revision,
              generation: recoveryHead.head.generation ?? null,
              validator: recoveryHead.token ?? recoveryHead.revisionToken ?? recoveryHead.validator ?? recoveryHead.etag ?? null,
              rawDigest: headDigest,
            };
            op.reason = null;
            state.operation = op;
            await writeState(state);
          } else if (observedDigest && headDigest === observedDigest) {
            state.operation = null;
            lastPreview = null;
            await writeState(state);
            return { status: 'stale-preview', operation: 'recover', code: 'repair-not-applied', reconciled: 'unchanged-original' };
          } else {
            state.operation = null;
            lastPreview = null;
            await writeState(state);
            return { status: 'stale-preview', operation: 'recover', code: 'remote-superseded', reconciled: 'superseded' };
          }
        }
        if (!localOnlyRecovery && recoveryPeer && tryIdentity(recoveryPeer.remoteDshVersion) !== tryIdentity(dshVersion)) {
          return { status: 'blocked', operation: 'recover', code: 'recovery-running-version-mismatch', message: '运行中的 DSH 版本与认证设备不一致，拒绝恢复。', pending: sanitizePending(op) };
        }
        // A remote-only publish has no local effect, so it is decided from
        // the authenticated head alone — before any local capture and without
        // touching the Desktop writer. Unknown evidence keeps the operation
        // pending instead of guessing.
        //
        // The paired-identity and version-consistency gates above still apply:
        // a peer version that does not match the running one blocks the
        // recovery outright. The peer *fingerprint* comparison, however, is
        // about re-executing the approved plan, and a remote-only settlement
        // executes nothing locally — so it is settled from the committed
        // pointer and the revision read-back instead of the stale fingerprint
        // recorded before the upgrade.
        if (!localOnlyRecovery && isRemoteOnlyPublish(op)) {
          if (recoveryPeer && tryIdentity(recoveryPeer.remoteDshVersion) !== tryIdentity(dshVersion)) {
            return { status: 'blocked', operation: 'recover', code: 'recovery-running-version-mismatch', message: '运行中的 DSH 版本与认证设备不一致，拒绝恢复。', pending: sanitizePending(op) };
          }
          const remoteOnly = await completeRemoteOnly(state, op, recoveryHead);
          if (remoteOnly) return remoteOnly;
          return {
            status: 'unknown', operation: 'recover', code: 'remote-commit-unverified',
            message: '服务器指针不足以证明本次发布是否落地，保持待核对。',
            pending: sanitizePending(op),
            transaction: { state: 'unknown', reason: 'remote-commit-unverified', restartRequired: false },
          };
        }
        if (!localOnlyRecovery && op.remoteBefore?.peerFingerprint && recoveryPeer && recoveryPeer.fingerprint !== op.remoteBefore.peerFingerprint) {
          // The peer fingerprint fence guards re-executing the plan against a
          // peer that changed. A local effect that already landed and is
          // still proven re-executes nothing: once both authenticated peers
          // agree on the version, it settles read-only under the same rules
          // every other settlement uses. Nothing is replayed and nothing is
          // published.
          const remote = await remoteEvidenceAllowsSettlement(op, recoveryHead);
          if (!remote.ok) {
            return { status: 'blocked', operation: 'recover', code: remote.code, message: '已提交/已观察的服务器指针在恢复前被其他设备改变，需重新预览。', pending: sanitizePending(op) };
          }
          const landedReadOnly = await completeWhenLocallyLanded(state, op);
          if (landedReadOnly) return landedReadOnly;
          return { status: 'blocked', operation: 'recover', code: 'recovery-peer-changed', message: '设备版本在失败后变化，拒绝自动应用。', pending: sanitizePending(op) };
        }
        let localIdentityNow = null;
        try {
          localIdentityNow = await captureLocal();
        } catch {
          if (!localOnlyRecovery) return { status: 'blocked', operation: 'recover', code: 'recovery-capture-failed', message: '恢复前无法读取本机状态。', pending: sanitizePending(op) };
        }
        if (localIdentityNow && typeof op.localDshVersion === 'string'
          && tryIdentity(localIdentityNow.dshVersion) !== tryIdentity(op.localDshVersion)) {
          return { status: 'blocked', operation: 'recover', code: 'recovery-local-version-changed', message: '本机 DSH 版本与操作记录不一致，拒绝恢复。', pending: sanitizePending(op) };
        }
        const targetAttempt = op.target?.revisionId ?? null;
        const targetLanded = Boolean(targetAttempt && recoveryHead?.head && recoveryHead.head.revision === targetAttempt);
        if (targetLanded && op.committed && op.committed.generation !== null && op.committed.generation !== undefined
          && op.committed.validator !== null && op.committed.validator !== undefined
          && op.committed.rawDigest !== null && op.committed.rawDigest !== undefined
          && !sameHeadObservation(op.committed, headObservation(recoveryHead))) {
          return { status: 'blocked', operation: 'recover', code: 'recovery-head-representation-changed', message: '落地候选的完整观察与持久化记录不一致，拒绝恢复。', pending: sanitizePending(op) };
        }
        const expectedRecoveryRevision = op.committed?.revision ?? (op.kind === 'undo' || op.kind === 'restoreUndo' ? null : op.remoteBefore?.revision ?? null);
        if (expectedRecoveryRevision && recoveryHead && !targetLanded) {
          const observed = headObservation(recoveryHead);
          if (observed.revision !== expectedRecoveryRevision) {
            if (targetAttempt && (op.phase === 'prepared' || op.phase === 'remote-pending') && observed.revision !== targetAttempt) {
              state.operation = null;
              lastPreview = null;
              await writeState(state);
              return { status: 'stale-preview', operation: 'recover', code: 'remote-superseded', reconciled: 'superseded' };
            }
            const remoteOnly = await completeRemoteOnly(state, op);
            if (remoteOnly) return remoteOnly;
            if (isRemoteOnlyPublish(op)) {
              return {
                status: 'unknown', operation: 'recover', code: 'remote-commit-unverified',
                message: '服务器指针不足以证明本次发布是否落地，保持待核对。',
                pending: sanitizePending(op),
                transaction: { state: 'unknown', reason: 'remote-commit-unverified', restartRequired: false },
              };
            }
            // The settlement boundary rules out an active or unobservable
            // Desktop transaction on the very observation that carries the
            // proof, so this path cannot cross a journal either.
            {
              const landedLocally = await completeWhenLocallyLanded(state, op);
              if (landedLocally) return landedLocally;
              const settled = await settleNeverApplied(state, op);
              if (settled) return settled;
              const proof = await verifyLandedProof(state, op);
              if (proof.ok) {
                const headForBase = {
                  revision: op.committed?.revision ?? op.remoteBefore?.revision ?? op.approvedHead?.revision ?? null,
                  generation: op.committed?.generation ?? op.remoteBefore?.generation ?? op.approvedHead?.generation ?? null,
                };
                await completeOperation(state, op, headForBase);
                lastPreview = null;
                const result = {
                  status: 'applied', operation: 'recover', code: proof.code, recovered: true,
                  headGeneration: headForBase.generation, changed: null, undoRevision: op.undo?.revision ?? null,
                };
                recordResult(state, result);
                await writeState(state);
                return result;
              }
            }
            return { status: 'blocked', operation: 'recover', code: 'recovery-head-changed', message: '已提交/已观察的服务器指针在恢复前被其他设备改变，需重新预览。', pending: sanitizePending(op) };
          }
          const recorded = op.committed?.revision === expectedRecoveryRevision
            ? { revision: op.committed.revision, generation: op.committed.generation ?? null, validator: op.committed.validator ?? null, rawDigest: op.committed.rawDigest ?? null }
            : { revision: op.remoteBefore?.revision ?? null, generation: op.remoteBefore?.generation ?? null, validator: op.remoteBefore?.validator ?? null, rawDigest: op.remoteBefore?.rawDigest ?? null };
          if (!sameHeadObservation(recorded, observed)) {
            return { status: 'blocked', operation: 'recover', code: 'recovery-head-representation-changed', message: '服务器指针的同一修订在恢复前表示已变化，拒绝自动恢复。', pending: sanitizePending(op) };
          }
        }
        if (!localOnlyRecovery && recoveryHead?.head) {
          let headAgain;
          let peerAgain;
          try {
            headAgain = await store.readHead({ allowMissingEtag: true });
            if (!v2) peerAgain = await readPeers(state, headAgain.head);
          } catch (error) {
            return { status: 'blocked', operation: 'recover', code: 'recovery-recheck-failed', message: '恢复前无法再次验证服务器指针与设备版本，已停止。', pending: sanitizePending(op) };
          }
          if (headAgain.invalid || !sameHeadObservation(headObservation(recoveryHead), headObservation(headAgain))
            || (!v2 && peerAgain.fingerprint !== recoveryPeer?.fingerprint)) {
            return { status: 'blocked', operation: 'recover', code: 'recovery-head-changed', message: '服务器指针在恢复执行前发生变化，拒绝操作 Desktop。', pending: sanitizePending(op) };
          }
        }
        const mayHaveDesktopEffect = ['remote-committed', 'local-pending', 'local-unknown'].includes(op.phase);
        if (!localOnlyRecovery && op.kind !== 'repairRemote' && mayHaveDesktopEffect) {
          const revisionId = op.committed?.revision ?? op.remoteBefore?.revision ?? op.approvedHead?.revision ?? null;
          if (!revisionId || recoveryHead?.head?.revision !== revisionId) {
            return { status: 'unknown', operation: 'recover', code: 'recovery-snapshot-unverified', message: '无法核对已批准的服务器快照，保持待恢复。', pending: sanitizePending(op) };
          }
          try {
            const revision = await store.readRevision(revisionId);
            const entries = await snapshots.unpack(revision.bytes, await resolvePassphrase());
            const document = await documents.decode(entries);
            if (!Array.isArray(document.items)) throw new SyncError('snapshot-invalid', '快照内容不可用。');
          } catch {
            return { status: 'unknown', operation: 'recover', code: 'recovery-snapshot-unverified', message: '无法验证已批准的服务器快照，保持待恢复。', pending: sanitizePending(op) };
          }
        }
        let recoveryExpectedTransaction = null;
        if (op.kind !== 'repairRemote' && mayHaveDesktopEffect
          && typeof desktop.recover === 'function' && typeof desktop.status !== 'function') {
          return { status: 'unknown', operation: 'recover', code: 'desktop-transaction-unverified', message: '无法只读核对本机事务身份，保持待恢复。', pending: sanitizePending(op), transaction: { state: 'unknown', reason: 'desktop-transaction-unverified', restartRequired: false } };
        }
        if (options.runningHostProvider !== undefined && typeof options.runningHostProvider !== 'function') {
          return { status: 'blocked', operation: 'recover', code: 'recovery-running-host-provider-invalid', message: 'runningHostProvider 必须是可信的内部函数。', pending: sanitizePending(op) };
        }
        if (options.runningHost !== undefined) {
          const running = options.runningHost;
          if (!running || typeof running !== 'object' || !Number.isInteger(running.pid) || running.pid <= 0
            || typeof running.bootId !== 'string' || running.bootId.length === 0
            || !running.inventory || typeof running.inventory !== 'object') {
            return { status: 'blocked', operation: 'recover', code: 'recovery-running-host-invalid', message: '运行中的 Host 证据不完整，拒绝恢复。', pending: sanitizePending(op) };
          }
          if (typeof op.localDshVersion === 'string') {
            const runningVersion = running.inventory.dshVersion;
            if (typeof runningVersion !== 'string' || tryIdentity(runningVersion) !== tryIdentity(op.localDshVersion)) {
              return { status: 'blocked', operation: 'recover', code: 'recovery-running-host-version-mismatch', message: '运行中的 Host 版本与操作记录不一致。', pending: sanitizePending(op) };
            }
          }
        }
        if (typeof desktop.status === 'function' && op.kind !== 'repairRemote' && mayHaveDesktopEffect) {
          let desktopStatus;
          try { desktopStatus = await desktop.status(); } catch {
            return { status: 'unknown', operation: 'recover', code: 'desktop-status-failed', pending: sanitizePending(op), transaction: { state: 'unknown', reason: 'desktop-status-failed', restartRequired: false } };
          }
          if (desktopStatus?.invalidJournal === true
            || desktopStatus?.transaction?.state === 'invalid-journal'
            || desktopStatus?.transaction?.state === 'needs-attention') {
            return { status: 'blocked', operation: 'recover', code: 'desktop-journal-needs-attention', message: '本机事务日志需要人工处理，拒绝自动恢复。', pending: sanitizePending(op) };
          }
          if (!desktopStatus?.transaction && op.desktopRawAfterDigest === null
            && op.desktopTransactionMode === 'live' && op.desktopJournalState === 'restart-pending'
            && op.desktopTransactionReason === 'row-not-yet-addressable') {
            return settleDeferredReceipt(state, op, desktopStatus);
          }
          if (desktopStatus?.transaction) {
            const journal = desktopStatus.transaction;
            // A WAL whose transaction identity was never bound — the writer
            // reply was lost while the Desktop status could not be read — can
            // still be tied to a real journal. The journal must carry this
            // operation's plan, direction, version and pre-approved semantic
            // digests. The binding is verified read-only first and persisted
            // before M5 is asked to recover the transaction.
            if (typeof op.desktopTransactionId !== 'string' || op.desktopTransactionId.length === 0) {
              if (bindJournalIdentity(op, journal)) {
                state.operation = op;
                await writeState(state);
              }
            }
            const quiescentLocal = options.rollbackAfterQuit === true
              && ['restore', 'undo', 'restoreUndo'].includes(op.kind)
              && journal.state === 'restart-pending'
              && journal.rawAfterDigest === null && op.desktopRawAfterDigest === null;
            const deferredAfter = quiescentLocal || (journal.direction === 'apply' && journal.mode === 'live'
              && journal.state === 'restart-pending' && journal.reason === 'row-not-yet-addressable'
              && journal.rawAfterDigest === null && op.desktopRawAfterDigest === null);
            const envelopeMatches = journal.envelopeDigest === op.desktopEnvelopeDigest
              || (journal.identityVersion === 1 && (op.desktopIdentityVersion === 0 || op.desktopIdentityVersion === undefined)
                && typeof journal.envelopeDigest === 'string'
                && op.desktopEnvelopeDigest === `sha256:${journal.envelopeDigest}`);
            if (typeof journal.id !== 'string' || typeof journal.planRevision !== 'string'
              || typeof journal.state !== 'string' || typeof journal.startedAt !== 'string'
              || typeof journal.envelopeDigest !== 'string' || typeof journal.mode !== 'string' || typeof journal.reason !== 'string'
              || typeof journal.rawBeforeDigest !== 'string' || (typeof journal.rawAfterDigest !== 'string' && !deferredAfter)
              || typeof op.desktopTransactionId !== 'string'
              || typeof op.desktopStartedAt !== 'string' || typeof op.desktopEnvelopeDigest !== 'string'
              || typeof op.desktopRawBeforeDigest !== 'string' || (typeof op.desktopRawAfterDigest !== 'string' && !deferredAfter)) {
              return { status: 'unknown', operation: 'recover', code: 'desktop-transaction-unverified', message: '本机事务日志缺少可信身份，保持只读待核对。', pending: sanitizePending(op), transaction: { state: 'unknown', reason: 'desktop-transaction-unverified', restartRequired: false } };
            }
            const identityMismatch = journal.id !== op.desktopTransactionId
              || journal.direction !== 'apply'
              || journal.planRevision !== attemptPlanRevision(op)
              || (typeof journal.dshVersion === 'string' && typeof op.localDshVersion === 'string' && journal.dshVersion !== op.localDshVersion)
              || (typeof journal.mode === 'string' && typeof op.desktopTransactionMode === 'string' && journal.mode !== op.desktopTransactionMode)
              || (typeof journal.reason === 'string' && typeof op.desktopTransactionReason === 'string' && journal.reason !== op.desktopTransactionReason)
              || (typeof journal.state === 'string' && typeof op.desktopJournalState === 'string' && journal.state !== op.desktopJournalState)
              || (typeof journal.startedAt === 'string' && typeof op.desktopStartedAt === 'string' && journal.startedAt !== op.desktopStartedAt)
              || !envelopeMatches
              || (typeof journal.rawBeforeDigest === 'string' && typeof op.desktopRawBeforeDigest === 'string' && journal.rawBeforeDigest !== op.desktopRawBeforeDigest)
              || (typeof journal.rawAfterDigest === 'string' && typeof op.desktopRawAfterDigest === 'string' && journal.rawAfterDigest !== op.desktopRawAfterDigest);
            if (identityMismatch) {
              return { status: 'blocked', operation: 'recover', code: 'desktop-transaction-mismatch', message: '本机事务日志与待恢复操作的身份不一致。', pending: sanitizePending(op) };
            }
            const semanticFields = ['approvedSnapshotDigest', 'approvedLocalDigest', 'expectedAfterSnapshotDigest'];
            const semanticUnverified = semanticFields.some((field) => typeof journal[field] !== 'string' || typeof op[field] !== 'string' || journal[field] !== op[field]);
            if (semanticUnverified) {
              return { status: 'unknown', operation: 'recover', code: 'desktop-transaction-unverified', message: 'M5 日志尚未提供与本次调用一致的可信语义摘要，保持只读待核对。', pending: sanitizePending(op), transaction: { state: 'unknown', reason: 'desktop-transaction-unverified', restartRequired: false } };
            }
            recoveryExpectedTransaction = {
              id: journal.id,
              direction: 'apply',
              planRevision: journal.planRevision,
              dshVersion: journal.dshVersion,
              mode: journal.mode,
              reason: journal.reason,
              state: journal.state,
              startedAt: journal.startedAt,
              envelopeDigest: journal.envelopeDigest,
              approvedSnapshotDigest: journal.approvedSnapshotDigest,
              approvedLocalDigest: journal.approvedLocalDigest,
              expectedAfterSnapshotDigest: journal.expectedAfterSnapshotDigest,
              rawBeforeDigest: journal.rawBeforeDigest,
              rawAfterDigest: journal.rawAfterDigest,
            };
          }
        }
        // A coordinator that holds a durable operation only asks the Desktop to
        // recover a transaction it has exactly verified: the recovery is
        // identity-constrained. Without a verified journal there is nothing to
        // ask for, and an unconstrained call could commit a transaction that
        // belongs to somebody else.
        if (typeof desktop.recover === 'function' && op.kind !== 'repairRemote' && mayHaveDesktopEffect
          && recoveryExpectedTransaction !== null) {
          let recovered;
          try {
            const recoverInput = {
              expectedTransaction: recoveryExpectedTransaction,
              ...(options.runningHost === undefined ? {} : { runningHost: options.runningHost }),
              ...(options.rollbackAfterQuit === true ? { rollbackAfterQuit: true } : {}),
              ...(typeof options.runningHostProvider === 'function' ? { runningHostProvider: options.runningHostProvider } : {}),
            };
            recovered = await desktop.recover(recoverInput);
          } catch (error) {
            return { status: 'unknown', operation: 'recover', code: 'desktop-recovery-failed', pending: sanitizePending(op), transaction: { state: 'unknown', reason: 'desktop-recovery-failed', restartRequired: false } };
          }
          const status = recovered?.status;
          if ((status === 'committed' || status === 'applied')
            && recoveryExpectedTransaction?.rawAfterDigest === null) {
            let completedStatus;
            try { completedStatus = await desktop.status(); } catch { completedStatus = null; }
            return settleDeferredReceipt(state, op, completedStatus);
          }
          if (status === 'restart-pending') {
            return { status: 'pending', operation: 'recover', code: 'desktop-restart-pending', pending: sanitizePending(op), transaction: { state: 'pending', reason: 'restart-pending', restartRequired: true } };
          }
          if (status === 'unknown' || status === 'needs-attention' || status === 'invalid-journal'
            || status === 'rollback-failed' || status === 'failed' || status === 'transaction-changed') {
            return {
              status: 'unknown', operation: 'recover', code: recovered.code ?? `desktop-${status}`,
              pending: sanitizePending(op),
              transaction: { state: 'unknown', reason: status, restartRequired: false },
            };
          }
          if (status === 'rejected') {
            return { status: 'blocked', operation: 'recover', code: recovered.code ?? 'desktop-transaction-mismatch', message: recovered.message ?? '本机事务拒绝了恢复身份。', pending: sanitizePending(op) };
          }
          if (status === 'rolled-back') {
            if (op.phase === 'remote-committed') {
              op.reason = 'desktop-rolled-back';
              state.operation = op;
              await writeState(state);
              return { status: 'pending', operation: 'recover', code: 'desktop-rolled-back', pending: sanitizePending(op), transaction: { state: 'confirmed', reason: 'rolled-back', restartRequired: false } };
            }
            if (op.replicaAdoption) {
              let desktopStatus = null;
              try { desktopStatus = await desktop.status(); } catch { /* keep the durable operation */ }
              if (await retireReplicaDesktop(state, op, desktopStatus)) return await recoverReplicaPending(state, op);
              return { status: 'unknown', operation: 'recover', code: 'desktop-transaction-unverified', pending: sanitizePending(op) };
            }
            state.operation = null;
            state.localTransaction = { state: 'confirmed', reason: 'rolled-back', restartRequired: false };
            await writeState(state);
            return { status: 'blocked', operation: 'recover', code: 'desktop-rolled-back', message: '本机事务已回滚到之前可用的配置。' };
          }
        }

        if (op.phase === 'prepared' || op.phase === 'remote-pending' || op.phase === 'remote-unknown') {
          let headRead;
          try {
            headRead = await store.readHead({ allowMissingEtag: true });
          } catch (error) {
            return { status: 'unknown', operation: 'recover', code: 'head-read-failed', pending: sanitizePending(op), transaction: { state: 'unknown', reason: 'head-read-failed', restartRequired: false } };
          }
          if (headRead.invalid) {
            // The pointer is unreadable, but the record still holds the
            // candidate and the identity of the successful conditional write:
            // that is evidence of a publication and is kept, so the explicit
            // repair path can run with it.
            op.phase = 'remote-pending';
            op.reason = 'head-invalid';
            state.operation = op;
            await writeState(state);
            return { status: 'blocked', operation: 'recover', code: 'head-invalid', message: '服务器同步指针无效，需要显式修复。', pending: sanitizePending(op) };
          }
          const targetRevision = op.target?.revisionId ?? null;
          if (op.kind === 'repairRemote' && targetRevision) {
            const candidate = op.target?.candidate ?? null;
            const candidateDigest = op.target?.candidateDigest ?? null;
            const candidateGeneration = op.target?.candidateGeneration ?? null;
            const rawDigest = headRead.head && headRead.raw ? sha256Hex(Buffer.from(headRead.raw)) : null;
            if (candidateDigest) {
              if (rawDigest !== candidateDigest) {
                state.operation = null;
                lastPreview = null;
                await writeState(state);
                return { status: 'stale-preview', operation: 'recover', code: 'remote-superseded', reconciled: 'superseded' };
              }
              if (candidateGeneration && headRead.head?.generation !== candidateGeneration) {
                state.operation = null;
                lastPreview = null;
                await writeState(state);
                return { status: 'stale-preview', operation: 'recover', code: 'remote-superseded', reconciled: 'superseded' };
              }
            }
            if (headRead.head && headRead.head.revision === targetRevision
              && candidate && headRead.head.deviceId !== candidate.deviceId) {
              state.operation = null;
              lastPreview = null;
              await writeState(state);
              return { status: 'stale-preview', operation: 'recover', code: 'remote-superseded', reconciled: 'superseded' };
            }
            if (headRead.head && headRead.head.revision === targetRevision
              && candidate && headRead.head.createdAt !== candidate.createdAt) {
              state.operation = null;
              lastPreview = null;
              await writeState(state);
              return { status: 'stale-preview', operation: 'recover', code: 'remote-superseded', reconciled: 'superseded' };
            }
          }
          if (targetRevision && headRead.head?.revision === targetRevision) {
            // The pointer carries the target revision, but it may no longer
            // represent the commit this operation made. The record either
            // holds the identity of a successful conditional write, or the
            // full observation of a completed commit; only a matching
            // observation may be adopted, and the raw digest is filled from
            // that very observation. A record that has neither - an older
            // record that already refused this representation - keeps its
            // fence: no local write runs under it.
            const stored = op.publishIdentity ?? null;
            const recorded = op.committed && op.committed.revision === targetRevision
              && typeof op.committed.generation === 'string' && op.committed.generation.length > 0
              && typeof op.committed.validator === 'string' && op.committed.validator.length > 0
              ? op.committed
              : null;
            const identity = stored ?? (recorded === null ? null : {
              revision: recorded.revision,
              generation: recorded.generation,
              etag: null,
              digest: recorded.validator,
            });
            const strategy = op.publishStrategy ?? null;
            if (identity === null) {
              if (op.reason === 'head-representation-changed') {
                // An older record that already refused this representation
                // keeps its fence; it is never re-adopted.
                state.operation = op;
                await writeState(state);
                return {
                  status: 'pending',
                  operation: 'recover',
                  code: 'head-representation-changed',
                  message: '服务器指针不再代表本次提交，保留待核对记录；本机未做修改。',
                  pending: sanitizePending(op),
                  transaction: { state: 'unknown', reason: 'head-representation-changed', restartRequired: false },
                };
              }
              const verdict = await classifyUncorrelatedPublication(op, targetRevision);
              if (verdict.kind === 'mixed-unchanged') {
                // A mixed operation would need the local writer under an
                // approval nobody can correlate with the publication. The
                // record is finished with a bounded audit instead: the remote
                // revision is available, the local state is provably
                // unchanged, and the gate keeps the next write on a fresh,
                // explicit preview.
                state.operation = null;
                state.pending = null;
                lastPreview = null;
                armFreshApproval(state, op);
                const result = {
                  status: 'stale-preview',
                  operation: 'recover',
                  code: 'publication-unresolved',
                  message: '这次发布的服务器结果无法与本次调用关联；服务器修订可用，本机未修改。请重新预览后再同步。',
                  reconciled: 'unresolved',
                };
                recordResult(state, result);
                await writeState(state);
                return result;
              }
              if (verdict.kind !== 'remote-only') {
                // Evidence is unavailable or a local effect may exist. Keep
                // the fence and the original reason: a temporary read failure
                // is not a rejected representation, and a later read can
                // still decide.
                op.phase = 'remote-pending';
                if (typeof op.reason !== 'string' || op.reason.length === 0) op.reason = verdict.reason;
                state.operation = op;
                await writeState(state);
                return {
                  status: 'pending',
                  operation: 'recover',
                  code: 'publication-evidence-unavailable',
                  message: '这次发布的结果仍无法核对（证据暂不可用）；已保留原记录，稍后可重试。',
                  reason: verdict.reason,
                  pending: sanitizePending(op),
                  transaction: { state: 'unknown', reason: verdict.reason, restartRequired: false },
                };
              }
              // remote-only: the candidate is readable and the local state is
              // proven unchanged; fall through and adopt it read-only.
            } else if (!publishObservationMatches(identity, headRead, strategy)) {
              op.phase = 'remote-pending';
              op.reason = 'head-representation-changed';
              state.operation = op;
              await writeState(state);
              return {
                status: 'pending',
                operation: 'recover',
                code: 'head-representation-changed',
                message: '服务器指针不再代表本次提交，保留待核对记录；本机未做修改。',
                pending: sanitizePending(op),
                transaction: { state: 'unknown', reason: 'head-representation-changed', restartRequired: false },
              };
            }
            const observed = headObservation(headRead);
            op.phase = 'remote-committed';
            op.committed = {
              generation: identity?.generation ?? observed.generation,
              revision: targetRevision,
              validator: recorded !== null ? recorded.validator : observed.validator,
              rawDigest: observed.rawDigest,
            };
            op.reason = 'verified-applied';
            state.operation = op;
            await writeState(state);
          } else {
            const tokenNow = headRead.token ?? headRead.revisionToken ?? headRead.validator ?? headRead.etag ?? null;
            const before = op.remoteBefore ?? {};
            const unchanged = (headRead.head?.generation ?? null) === (before.generation ?? null)
              && (headRead.head?.revision ?? null) === (before.revision ?? null)
              && tokenNow === (before.validator ?? null);
            if (unchanged) {
              state.operation = null;
              lastPreview = null;
              // A record that holds the identity of a successful conditional
              // write did publish: the pointer coming back to its predecessor
              // means the publication was superseded, not that it never
              // happened. The audit keeps that outcome.
              const published = op.publishIdentity !== undefined || (
                op.committed && typeof op.committed.revision === 'string'
                && typeof op.committed.generation === 'string' && op.committed.generation.length > 0
                && typeof op.committed.validator === 'string' && op.committed.validator.length > 0
                && typeof op.committed.rawDigest === 'string' && op.committed.rawDigest.length > 0);
              const result = published
                ? { status: 'stale-preview', operation: 'recover', code: 'published-superseded', message: '这次发布曾经成功，服务器指针随后回到发布之前的表示；请重新预览。', reconciled: 'superseded' }
                : { status: 'noop', operation: 'recover', code: 'write-not-applied', reconciled: 'not-applied' };
              recordResult(state, result);
              await writeState(state);
              return result;
            }
            // The head moved on. A remote-only publish is decided by the
            // authenticated head: the published revision may still be the
            // committed history even when another device already appended to
            // it, so the classifier decides rather than the movement alone.
            const remoteOnly = await completeRemoteOnly(state, op, headRead);
            if (remoteOnly) return remoteOnly;
            if (isRemoteOnlyPublish(op)) {
              return {
                status: 'unknown', operation: 'recover', code: 'remote-commit-unverified',
                message: '服务器指针不足以证明本次发布是否落地，保持待核对。',
                pending: sanitizePending(op),
                transaction: { state: 'unknown', reason: 'remote-commit-unverified', restartRequired: false },
              };
            }
            state.operation = null;
            lastPreview = null;
            await writeState(state);
            return { status: 'stale-preview', operation: 'recover', code: 'remote-superseded', reconciled: 'superseded' };
          }
        }

        if (op.kind === 'repairRemote' && op.phase === 'remote-committed') {
          const repairedRevision = op.committed?.revision ?? op.target?.revisionId ?? null;
          if (repairedRevision) {
            try {
              const revision = await store.readRevision(repairedRevision);
              const entries = await snapshots.unpack(revision.bytes, await resolvePassphrase());
              const document = await documents.decode(entries);
              if (!Array.isArray(document.items)) throw new SyncError('snapshot-invalid', '修复后的快照不可用。');
            } catch {
              return { status: 'unknown', operation: 'recover', code: 'repair-target-unverified', message: '修复后的服务器修订无法验证，保持待核对。', pending: sanitizePending(op), transaction: { state: 'unknown', reason: 'repair-target-unverified', restartRequired: false } };
            }
          }
          const headForBase = { revision: op.committed?.revision ?? null, generation: op.committed?.generation ?? null };
          await completeOperation(state, op, headForBase);
          lastPreview = null;
          const result = { status: 'applied', operation: 'recover', code: 'repair-recovered', recovered: true, headGeneration: headForBase.generation };
          recordResult(state, result);
          await writeState(state);
          return result;
        }
        if (op.phase === 'remote-committed' || op.phase === 'local-pending' || op.phase === 'local-unknown') {
          // A remote-only publish is settled by the head classifier, never by
          // the local snapshot: a later local edit must neither block nor
          // change the outcome, and the local capture may be unavailable.
          if (isRemoteOnlyPublish(op)) {
            const remoteOnly = await completeRemoteOnly(state, op, recoveryHead);
            if (remoteOnly) return remoteOnly;
            return {
              status: 'unknown', operation: 'recover', code: 'remote-commit-unverified',
              message: '服务器指针不足以证明本次发布是否落地，保持待核对。',
              pending: sanitizePending(op),
              transaction: { state: 'unknown', reason: 'remote-commit-unverified', restartRequired: false },
            };
          }
          const local = await captureLocal();
          const snapshotNow = fullSnapshotDigest(local);
          if (snapshotNow === op.expectedAfterSnapshotDigest) {
            const revisionToVerify = op.committed?.revision ?? op.remoteBefore?.revision ?? null;
            if (!localOnlyRecovery && revisionToVerify) {
              try {
                await store.readRevision(revisionToVerify);
              } catch {
                return { status: 'unknown', operation: 'recover', code: 'committed-snapshot-unreadable', pending: sanitizePending(op), transaction: { state: 'unknown', reason: 'committed-snapshot-unreadable', restartRequired: false } };
              }
            }
            const landed = await completeWhenLocallyLanded(state, op);
            if (landed) return { ...landed, operation: 'recover' };
            const proof = await verifyLandedProof(state, op);
            if (proof.landed === true) {
              return { status: 'unknown', operation: 'recover', code: proof.code, message: '本机效果无法用可信凭据确认，保持待核对。', pending: sanitizePending(op), transaction: { state: 'unknown', reason: proof.code, restartRequired: false } };
            }
          }
          if (op.replicaAdoption) {
            let desktopStatus = null;
            try { desktopStatus = await desktop.status?.(); } catch { /* keep the durable operation */ }
            if (desktopStatus && snapshotNow !== op.expectedAfterSnapshotDigest) {
              const settled = await settleReplicaWithNewEdits(state, op, local, desktopStatus);
              if (settled) return settled;
            }
            if (await retireReplicaDesktop(state, op, desktopStatus)) return await recoverReplicaPending(state, op);
            const waiting = op.transaction?.restartRequired;
            return { status: waiting ? 'pending' : 'unknown', operation: 'recover',
              code: waiting ? 'desktop-restart-pending' : 'desktop-transaction-unverified',
              pending: sanitizePending(op), transaction: op.transaction };
          }
          if (snapshotNow !== op.approvedSnapshotDigest && snapshotNow !== op.expectedAfterSnapshotDigest) {
            return {
              status: 'unknown', operation: 'recover', code: 'desktop-transaction-unverified',
              message: '本机在写入结果未确认时发生变化，保持待核对记录。',
              pending: sanitizePending(op),
              transaction: { state: 'unknown', reason: 'desktop-transaction-unverified', restartRequired: false },
            };
          }
          if (op.phase === 'remote-committed' || op.phase === 'local-pending' || op.phase === 'local-unknown') {
            if ((op.desktopDispatch === 'started' && !op.desktopSyncAttempt)
              || (op.desktopDispatch === 'not-started' && (!supportsSyncAttempt() || !validPendingHandoff(op)))) {
              return {
                status: 'unknown', operation: 'recover', code: 'desktop-transaction-unverified',
                message: '本机写入许可缺失，保持待核对记录。', pending: sanitizePending(op),
                transaction: { state: 'unknown', reason: 'desktop-transaction-unverified', restartRequired: false },
              };
            }
            let blobs = null;            const blobRevision = localOnlyRecovery ? null : (op.committed?.revision ?? op.remoteBefore?.revision ?? null);
            if (blobRevision) {
              try {
                const revision = await store.readRevision(blobRevision);
                const entries = await snapshots.unpack(revision.bytes, await resolvePassphrase());
                const decoded = await documents.decode(entries);
                blobs = decoded.snapshot?.blobs ?? null;
              } catch (error) {
                const hasRetained = Boolean(op.retainedBlobs ?? op.restoreRecord?.blobs);
                if (!localOnlyRecovery && !hasRetained) {
                  return { status: 'unknown', operation: 'recover', code: 'committed-snapshot-unreadable', pending: sanitizePending(op), transaction: { state: 'unknown', reason: 'committed-snapshot-unreadable', restartRequired: false } };
                }
                blobs = null;
              }
            }
            const retained = op.retainedBlobs ?? op.restoreRecord?.blobs ?? null;
            if (blobs === null && retained) blobs = new Map();
            if (blobs instanceof Map && retained) {
              for (const [digest, encoded] of Object.entries(retained)) blobs.set(digest, Buffer.from(encoded, 'base64'));
            }
            // The pointer must still represent the commit this operation
            // published before the approved local write is replayed: the
            // recorded raw digest and the actual write mode's validator both
            // have to hold.
            if (!publishedPointerStillOwns(op, recoveryHead)) {
              return {
                status: 'pending', operation: 'recover', code: 'head-representation-changed',
                message: '服务器指针不再代表本次提交，保留待核对记录；本机未做修改。',
                pending: sanitizePending(op),
                transaction: { state: 'unknown', reason: 'head-representation-changed', restartRequired: false },
              };
            }
            const replayOriginPhase = op.phase;
            const firstDesktopDispatch = op.desktopDispatch === 'not-started';
            op.phase = 'local-pending';
            // A replay is a new writer call. A legacy durable record has no
            // per-call identity, so the replay would otherwise go to the
            // writer under the bare approved plan revision and could not be
            // correlated with this call afterwards. Give the replay its own
            // identity and persist it before the write, so the modern
            // ordinary proof can name it.
            if (isLegacyBoundRecord(op)) {
              op.desktopAttemptId = `attempt-${randomUUID()}`;
              // The replay is a new transaction; the old binding described the
              // record that failed, not this write.
              op.desktopTransactionId = undefined;
              op.desktopIdentitySource = undefined;
              op.desktopRawAfterDigest = null;
            }
            state.operation = op;
            await writeState(state);
            const applied = await writeThroughDesktop(op, {
              planRevision: op.planRevision,
              expectedLocalDigest: op.approvedTransactionDigest ?? op.approvedLocalDigest,
              approvedSnapshotDigest: op.approvedSnapshotDigest,
              approvedLocalDigest: op.approvedLocalDigest,
              expectedAfterSnapshotDigest: op.expectedAfterSnapshotDigest,
              dshVersion: op.localDshVersion ?? dshVersion,
              actions: (op.localActions ?? []).map(({ previousLocal, ...action }) => action),
              affected: affectedSet(op.localActions ?? [], local),
              retain: (op.localActions ?? []).filter((action) => action.previousLocal !== null).map((action) => action.previousLocal),
              blobs,
            }, op.planRevision, state, !firstDesktopDispatch);
            if (op.desktopTransactionId) {
              state.operation = op;
              await writeState(state);
            }
            const mapped = await mapLocalApply({
              result: applied,
              state,
              operation: op,
              planObject: { items: op.localActions ?? [], categories: op.categories, excluded: (op.excludedKeys ?? []).map((key) => ({ key })) },
              context: { local },
              expectedAfterDigest: op.expectedAfterDigest,
              // A follower pull has no remote publication of its own. Only
              // an operation carrying its candidate/committed revision may
              // classify a local rejection as a remote-committed fence.
              remotePublished: Boolean(op.target?.revisionId || op.committed?.revision),
              replayPhase: firstDesktopDispatch ? null : replayOriginPhase,
              headForBase: {
                revision: op.committed?.revision ?? op.remoteBefore?.revision ?? op.approvedHead?.revision ?? null,
                generation: op.committed?.generation ?? op.remoteBefore?.generation ?? op.approvedHead?.generation ?? null,
              },
            });
            if (mapped) {
              await writeState(state);
              return { ...mapped, operation: 'recover' };
            }
            const result = {
              status: 'applied', operation: 'recover', code: 'local-resumed', recovered: true,
              headGeneration: op.committed?.generation ?? null, undoRevision: op.undo?.revision ?? null,
            };
            recordResult(state, result);
            await writeState(state);
            return result;
          }
        }

        state.operation = null;
        lastPreview = null;
        await writeState(state);
        return { status: 'noop', operation: 'recover', code: 'pending-cleared' };
      } catch (error) {
        return fault('recover', error, { pending: sanitizePending(state.operation) });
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
      upgradeFirst: false,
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

    if (v2) {
      const sync = (await replicaTools()).localReplicaState(state, replicaIdentity);
      try {
        const source = await replicaSource(await resolvePassphrase(), sync, { dshVersion }, activeOperation(state));
        if (source.blocked) {
          result.remote = source.blocked.remote ?? { valid: false, headGeneration: null, invalid: null };
          result.code = source.blocked.code;
        } else {
          const { remote, legacy } = source;
          result.remote = { valid: true, headGeneration: headGenerationOf(remote.headRead), invalid: null };
          result.version = { local: dshVersion, remote: remote.head ? remote.dshVersion : null,
            comparison: remote.head ? 0 : null, equal: Boolean(remote.head), lowerDevice: null };
          const firstImport = Boolean(remote.head && (legacy && sync.legacyRevision !== remote.revisionId
            || settings.categories.some((category) => !sync.adopted[category])));
          result.syncProgress = replicaProgress(state, { remoteRevision: remote.revisionId, firstImport, code: result.code });
        }
      } catch (error) {
        result.code = describeError(error).code;
        result.remote = { valid: false, headGeneration: null, invalid: null, code: result.code };
      }
      result.syncProgress ??= replicaProgress(state, { code: result.code });
      result.baseRevisionId = result.syncProgress.appliedRevision;
      return result;
    }

    try {
      const headRead = await store.readHead({ allowMissingEtag: true });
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
        if (headRead.head) {
          const revision = await revisionStatus(headRead.head.revision);
          if (revision.status !== 'ok') {
            result.remote.valid = false;
            result.remote.reason = `head-revision-${revision.status}`;
            if (revision.status === 'missing' || revision.status === 'hash-mismatch') {
              result.remote.invalid = {
                reason: `head-revision-${revision.status}`,
                confirmationTag: invalidHeadTag({
                  vaultId,
                  headRead: { invalid: { reason: `head-revision-${revision.status}`, etag: headRead.etag, bytes: headRead.raw } },
                }),
              };
            }
          }
        }
      }
    } catch (error) {
      result.remote = { valid: false, headGeneration: null, invalid: null, code: describeError(error).code };
    }

    if ((state.fieldOverrides ?? []).length > 0) {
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
        result.upgradeFirst = false;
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
    if (state.operation) {
      if (state.operation.transaction) return state.operation.transaction;
      if (state.operation.phase === 'remote-pending' || state.operation.phase === 'local-unknown') {
        return { state: 'unknown', reason: state.operation.reason ?? state.operation.phase, restartRequired: false };
      }
      return { state: 'pending', reason: state.operation.reason ?? state.operation.phase, restartRequired: false };
    }
    if (state.localTransaction) return state.localTransaction;
    return { state: 'confirmed', reason: null, restartRequired: false };
  }

  async function devices() {
    const current = await status();
    return { devices: current.devices, paired: current.paired, version: current.version, upgradeFirst: current.upgradeFirst };
  }

  async function configure(patch = {}) {
    return exclusive(async () => {
      const state = await readState();
      const beforeCategories = state.settings.categories ?? [];
      const settings = applySettingsPatch(state.settings, patch);
      const newlyEnabled = settings.categories.filter((category) => !beforeCategories.includes(category));
      state.rejoinCategories = [...(state.rejoinCategories ?? []), ...newlyEnabled]
        .filter((category) => settings.categories.includes(category));
      const beforeSettings = normalizeSettings(state.settings);
      const effectiveChanged = beforeSettings.mode !== settings.mode
        || JSON.stringify(beforeSettings.categories) !== JSON.stringify(settings.categories)
        || newlyEnabled.length > 0;
      state.settings = settings;
      if (effectiveChanged) lastPreview = null;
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

  async function invalidatePreview() {
    return exclusive(async () => {
      lastPreview = null;
      return { status: 'noop', operation: 'invalidatePreview', cleared: true };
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
    observeLocal,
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
    invalidatePreview,
    setIdentity,
    peerRecordVersion,
  };
}
