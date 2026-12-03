import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { replaceFileDurable } from '../backup/atomic.mjs';
import { readBackupImportFile, validateBackupImport } from '../backup/import.mjs';
import { BACKUP_COVERAGE_VERSION } from '../backup/shape.mjs';
import { withProfileLock } from '../desktop/locks.mjs';
import { buildPlan, createUndoRecord, digestOf, itemCategory, sameItem, stateDigest, undoPlan } from '../plan/index.mjs';
import { legacyRowsForApply } from '../plan/replica-rows.mjs';
import { itemFingerprint } from '../snapshot/canonical.mjs';
import { projectEmptyPluginOrders } from './empty-plugin-orders.mjs';
import { SyncError } from './errors.mjs';
import { normalizeOmissions, omissionCovers, parsePluginKey } from './omissions.mjs';
import { sha256Hex } from './observation.mjs';
import { SYNC_CATEGORIES } from './settings.mjs';
const MAX_RETAINED_BYTES = 64 * 1024 * 1024;
const EMPTY_STATE = { version: 1, pending: null, undo: null };
const DIGEST = /^sha256:[0-9a-f]{64}$/u;
const TAG = /^[0-9a-f-]{36}$/u;
const SCAN_TRUNCATIONS = new Set(['too-many-files', 'total-too-large', 'work-limit', 'omissions-truncated']);

function result(status, code, fields = {}) {
  return { ok: ['ready', 'applied', 'undone', 'noop'].includes(status), status, code, ...fields };
}

function desktopCode(value, fallback) {
  return typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/u.test(value) ? value : fallback;
}

function pendingResult(operation) {
  const reason = desktopCode(operation.reason, 'import-outcome-unknown');
  const restartRequired = operation.restartRequired === true;
  return result(restartRequired ? 'pending' : 'unknown', reason, {
    transaction: { state: restartRequired ? 'restart-required' : 'unknown', reason, restartRequired },
  });
}

function digestSnapshot(items, blobs, coverage) {
  const sorted = [...items].sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0);
  const fileDigests = new Set(sorted.filter(item => item.kind === 'file').map(item => item.value.contentDigest));
  const verified = [...fileDigests].sort().map(digest => {
    const bytes = blobs.get(digest);
    if (bytes === undefined || `sha256:${sha256Hex(bytes)}` !== digest) {
      throw new SyncError('blob-digest-mismatch', 'Portable file bytes could not be verified');
    }
    return [digest, digest.slice('sha256:'.length)];
  });
  // This is the M4 capture identity checked by Desktop at the writer boundary.
  return digestOf({ items: sorted, blobs: verified, coverage: coverage ?? null });
}

function omissionThreatens(omissions, item, items, observed, deleting = false) {
  return omissions.some(omission => {
    if (item.kind === 'file' && SCAN_TRUNCATIONS.has(omission.reason)) return !observed.has(item.key);
    return (omission.subject === 'global' || omission.category === null || omission.category === itemCategory(item))
      && omissionCovers(omission, item, items, deleting ? undefined : observed);
  });
}

function skillCoverage(omissions, observed) {
  return omissions.map(omission => {
    if (omission.subject !== 'file' || omission.category !== 'skill') return omission;
    const marker = /^([^/]+)\/SKILL\.md$/u.exec(omission.filePath ?? '');
    if (!marker || observed.has(`file:skill/${omission.scope}/${omission.filePath}`)) return omission;
    return { ...omission, filePath: marker[1] };
  });
}

function projectOrder(current, reported, retainsMember) {
  const reportedSet = new Set(reported);
  const order = [];
  let next = 0;
  for (const member of current) {
    if (!reportedSet.has(member) && retainsMember(member)) order.push(member);
    else if (next < reported.length) order.push(reported[next++]);
  }
  return [...order, ...reported.slice(next)];
}

function projectImportOrders(left, right, preserve, covered) {
  const enabledRows = new Set();
  const retainedRows = new Set();
  for (const key of new Set([...left.keys(), ...right.keys()])) {
    const row = parsePluginKey(key);
    if (row?.kind !== 'row') continue;
    const retained = preserve.has(key);
    const proposed = retained ? left.get(key) : right.get(key);
    if (proposed?.value?.disabled !== false) continue;
    enabledRows.add(row.id);
    if (retained) retainedRows.add(row.id);
  }
  for (const key of ['order:bundles', 'order:rows']) {
    const before = left.get(key);
    const retained = preserve.has(key);
    const reported = retained ? before : right.get(key);
    if (reported === undefined) continue;
    const isRows = key === 'order:rows';
    const order = projectOrder(before?.value ?? [], reported.value, member => !covered || (isRows && retainedRows.has(member)));
    const value = isRows ? order.filter(member => enabledRows.has(member)) : order;
    const fingerprint = itemFingerprint('order', value);
    if (fingerprint === reported.fingerprint) continue;
    right.set(key, { ...reported, value, fingerprint });
    preserve.delete(key);
  }
}

function planImport(local, snapshot, selected, version) {
  const declared = snapshot.categories ?? (snapshot.backupCoverage === BACKUP_COVERAGE_VERSION ? SYNC_CATEGORIES : []);
  const categories = selected.filter(category => (snapshot.categories ?? SYNC_CATEGORIES).includes(category));
  const left = new Map(local.items.map(item => [item.key, item]));
  const targetItems = projectEmptyPluginOrders({ localItems: local.items,
    targetItems: legacyRowsForApply(snapshot.items, local.items, snapshot.replica), categories: snapshot.categories });
  const right = new Map(targetItems.map(item => [item.key, item]));
  const keys = new Set([...left.keys(), ...right.keys()]);
  const fromLocal = skillCoverage(local.omissions, left);
  const fromArchive = skillCoverage(normalizeOmissions(snapshot.omissions), right);
  const preserve = new Set();
  const items = [...left.values(), ...right.values()];
  for (const key of keys) {
    const before = left.get(key);
    const after = right.get(key);
    if (!categories.includes(itemCategory(after ?? before)) || sameItem(before, after)) continue;
    const covered = declared.includes(itemCategory(after ?? before));
    if ((!after && !covered) || omissionThreatens(fromLocal, after ?? before, items, left, !after)
      || omissionThreatens(fromArchive, before ?? after, items, right)) {
      preserve.add(key);
    }
  }
  if (categories.includes('plugin')) projectImportOrders(left, right, preserve, declared.includes('plugin'));
  const plan = buildPlan({
    mode: 'follow-server',
    local: local.items.filter(item => !preserve.has(item.key)),
    remote: [...right.values()].filter(item => !preserve.has(item.key)),
    categories,
    versions: { local: local.dshVersion, remote: version },
  });
  const replaced = plan.summary.overwritesLocal - plan.summary.deleteLocal;
  return { plan, summary: {
    added: plan.summary.pull - replaced,
    replaced,
    removed: plan.summary.deleteLocal,
    skipped: plan.summary.excluded + preserve.size,
  } };
}

function fileDescriptor(item) {
  return item ? { digest: item.value.contentDigest, mode: item.value.mode } : { absent: true };
}

function prepareWrite(local, rawDigest, actions, blobs, dshVersion) {
  const before = new Map(local.items.map(item => [item.key, item]));
  const after = new Map(before);
  const affected = actions.map(action => {
    const previous = before.get(action.key);
    const next = action.item;
    if (next === null) after.delete(action.key);
    else after.set(action.key, next);
    if (action.kind === 'file') {
      return { key: action.key, kind: action.kind, action: action.action, before: fileDescriptor(previous), after: fileDescriptor(next) };
    }
    return { key: action.key, kind: action.kind, action: action.action,
      beforeFingerprint: previous?.fingerprint ?? null, afterFingerprint: next?.fingerprint ?? null };
  });
  return {
    planRevision: `file-import-${randomUUID()}`,
    dshVersion,
    expectedLocalDigest: rawDigest,
    approvedSnapshotDigest: digestSnapshot(local.items, local.blobs, local.coverage),
    approvedLocalDigest: stateDigest(local.items),
    expectedAfterSnapshotDigest: digestSnapshot([...after.values()], new Map([...local.blobs, ...blobs]), local.coverage),
    actions,
    affected,
    blobs,
  };
}

function retainUndo(plan, local) {
  const record = createUndoRecord({ plan });
  const blobs = {};
  let total = 0;
  for (const { before } of record.affected) {
    if (before?.kind !== 'file') continue;
    const digest = before.value.contentDigest;
    if (Object.hasOwn(blobs, digest)) continue;
    const bytes = local.blobs.get(digest);
    if (bytes === undefined) throw new SyncError('missing-local-blob', 'The previous bytes are required for undo');
    total += bytes.length;
    if (total > MAX_RETAINED_BYTES) throw new SyncError('retention-limit', 'The file import exceeds the local undo limit');
    blobs[digest] = bytes.toString('base64');
  }
  return { tag: randomUUID(), record, blobs, dshVersion: local.dshVersion };
}

function matchesDesktop(identity, operation) {
  return identity?.identityVersion === 1 && identity.direction === 'apply'
    && typeof identity.id === 'string' && identity.planRevision === operation.planRevision
    && identity.dshVersion === operation.dshVersion
    && identity.approvedSnapshotDigest === operation.approvedSnapshotDigest
    && identity.approvedLocalDigest === operation.approvedLocalDigest
    && identity.expectedAfterSnapshotDigest === operation.expectedAfterSnapshotDigest;
}

function receiptValid(receipt) {
  return receipt && TAG.test(receipt.tag) && typeof receipt.dshVersion === 'string'
    && DIGEST.test(receipt.record?.recordDigest) && receipt.blobs && typeof receipt.blobs === 'object';
}

function stateValid(state) {
  if (state?.version !== 1 || (state.undo !== null && !receiptValid(state.undo))) return false;
  const operation = state.pending;
  return operation === null || (operation && ['import', 'undo'].includes(operation.kind)
    && /^file-import-[0-9a-f-]{36}$/u.test(operation.planRevision)
    && typeof operation.dshVersion === 'string'
    && [operation.approvedSnapshotDigest, operation.approvedLocalDigest, operation.expectedAfterSnapshotDigest, operation.expectedLocalDigest].every(digest => DIGEST.test(digest))
    && Number.isSafeInteger(operation.changed) && operation.changed > 0
    && (operation.kind === 'undo' ? operation.nextUndo === null : receiptValid(operation.nextUndo)));
}

export function createFileImport({ desktop, stateDir, dshVersion, selectedCategories, runningHostProvider }) {
  const directory = typeof stateDir === 'string' ? join(stateDir, 'file-import') : null;
  const statePath = directory === null ? null : join(directory, 'state.json');
  const canWrite = directory !== null && ['capture', 'localDigest', 'preflight', 'apply', 'recover', 'status'].every(method => typeof desktop?.[method] === 'function');
  let approval = null;

  async function checkDirectory() {
    if (directory === null) return false;
    try {
      const info = await lstat(directory);
      if (info.isDirectory() && (info.mode & 0o077) === 0) return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
    }
    throw new SyncError('import-state-unavailable', 'The private file import state directory is unavailable');
  }

  async function readState() {
    if (!(await checkDirectory())) return EMPTY_STATE;
    try {
      const info = await lstat(statePath);
      if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 4 * MAX_RETAINED_BYTES) throw new Error('invalid state file');
      const state = JSON.parse(await readFile(statePath, 'utf8'));
      if (stateValid(state)) return state;
    } catch (error) {
      if (error?.code === 'ENOENT') return EMPTY_STATE;
    }
    throw new SyncError('import-state-unavailable', 'The private file import state cannot be verified');
  }

  async function writeState(state) {
    const content = Buffer.from(JSON.stringify(state));
    if (content.length > 4 * MAX_RETAINED_BYTES) throw new SyncError('retention-limit', 'The file import state exceeds the local undo limit');
    await replaceFileDurable(statePath, content);
  }

  async function exclusive(work) {
    if (!canWrite) return result('blocked', 'desktop-unavailable');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await checkDirectory();
    return withProfileLock(directory, { isProcessAlive(pid) {
      try { process.kill(pid, 0); return true; } catch (error) { return error?.code !== 'ESRCH'; }
    } }, work);
  }

  async function capture() {
    const local = await desktop.capture({ categories: null });
    if (local?.dshVersion !== dshVersion || !Array.isArray(local.items) || !(local.blobs instanceof Map)) {
      throw new SyncError('desktop-invalid', 'Exact-version local capture is unavailable');
    }
    return { ...local, omissions: normalizeOmissions(local.omissions) };
  }

  async function preflight(request) {
    const observed = await desktop.status();
    if (observed?.transaction || observed?.invalidJournal !== false) return result('blocked', 'desktop-transaction-pending');
    const checked = await desktop.preflight(request);
    return checked.status === 'ready' ? null : result('blocked', desktopCode(checked.code, 'desktop-preflight-failed'));
  }

  async function preview({ path, passphrase }) {
    approval = null;
    const state = await readState();
    if (state.pending) return pendingResult(state.pending);
    const bytes = await readBackupImportFile(path);
    const validated = await validateBackupImport(bytes, { passphrase, dshVersion });
    if (!validated.ok) {
      return result('blocked', validated.code, { preview: null, issues: validated.issues.map(issue => issue.code) });
    }
    const { snapshot, schema, itemCount, fileCount, entries, formatVersion = 1 } = validated.preview;
    const info = { source: snapshot.source.kind, schema, itemCount, fileCount, entriesCount: entries.length };
    if (!canWrite) return { ...result('blocked', 'desktop-unavailable', { preview: info, issues: [] }), ok: true };
    const selected = [...selectedCategories()].sort();
    const local = await capture();
    const { plan, summary } = planImport(local, snapshot, selected, dshVersion);
    const fields = { preview: { ...info, formatVersion, categories: plan.categories }, summary, issues: [] };
    if (plan.status !== 'ready') return result(plan.status, plan.status === 'noop' ? 'ok' : 'invalid-import-plan', fields);
    const record = retainUndo(plan, local);
    const request = prepareWrite(local, await desktop.localDigest(), actionsOf(record.record), snapshot.blobs, dshVersion);
    const blocked = await preflight(request);
    if (blocked) return { ...blocked, ...fields };
    const tag = randomUUID();
    const { items, blobs, omissions, categories, replica, backupCoverage } = snapshot;
    approval = { tag, path, archiveDigest: sha256Hex(bytes), selected, snapshot: { items, blobs, omissions, categories, replica, backupCoverage },
      revision: plan.revision, omissions: digestOf(local.omissions), rawDigest: request.expectedLocalDigest,
      localDigest: request.approvedSnapshotDigest };
    return result('ready', 'ok', { ...fields, confirmationTag: tag });
  }

  function actionsOf(record) {
    return record.affected.map(({ key, kind, after }) => ({ key, kind, item: after, action: after === null ? 'delete' : 'restore' }));
  }

  async function apply(confirmationTag) {
    return exclusive(async () => {
      const state = await readState();
      if (state.pending) return pendingResult(state.pending);
      const approved = approval;
      if (!approved || confirmationTag !== approved.tag) return result('stale-preview', 'import-confirmation-invalid');
      approval = null;
      const categories = [...selectedCategories()].sort();
      if (digestOf(categories) !== digestOf(approved.selected)) return result('stale-preview', 'import-scope-changed');
      let digest;
      try { digest = sha256Hex(await readBackupImportFile(approved.path)); } catch { digest = null; }
      if (digest !== approved.archiveDigest) return result('stale-preview', 'import-file-changed');
      const local = await capture();
      const rawDigest = await desktop.localDigest();
      if (rawDigest !== approved.rawDigest || digestSnapshot(local.items, local.blobs, local.coverage) !== approved.localDigest
        || digestOf(local.omissions) !== approved.omissions) {
        return result('stale-preview', 'local-changed-after-approval');
      }
      const { plan } = planImport(local, approved.snapshot, categories, dshVersion);
      if (plan.status !== 'ready' || plan.revision !== approved.revision) return result('stale-preview', 'import-scope-changed');
      const undo = retainUndo(plan, local);
      const request = prepareWrite(local, rawDigest, actionsOf(undo.record), approved.snapshot.blobs, dshVersion);
      return dispatch(state, 'import', request, undo);
    });
  }

  async function undo(undoTag) {
    return exclusive(async () => {
      const state = await readState();
      if (state.pending) return pendingResult(state.pending);
      if (!state.undo || undoTag !== state.undo.tag) return result('blocked', 'stale-undo');
      if (state.undo.dshVersion !== dshVersion) return result('blocked', 'DSH_VERSION_MISMATCH');
      const local = await capture();
      const indexed = new Map(local.items.map(item => [item.key, item]));
      const absent = [];
      for (const entry of state.undo.record.affected) {
        const item = entry.after ?? entry.before;
        if (indexed.has(entry.key)) continue;
        if (omissionThreatens(local.omissions, item, local.items, indexed)
          || (Array.isArray(local.absentKeys) && !local.absentKeys.includes(entry.key))) {
          return result('blocked', 'undo-unverified');
        }
        absent.push(entry.key);
      }
      const inverse = undoPlan({ record: state.undo.record, current: { items: local.items, absentKeys: absent } });
      if (inverse.status !== 'ready') return result('blocked', inverse.reason ?? 'undo-unverified');
      const blobs = new Map(Object.entries(state.undo.blobs).map(([digest, bytes]) => [digest, Buffer.from(bytes, 'base64')]));
      const request = prepareWrite(local, await desktop.localDigest(), inverse.actions, blobs, dshVersion);
      approval = null;
      return dispatch(state, 'undo', request, null);
    });
  }

  async function dispatch(state, kind, request, nextUndo) {
    const blocked = await preflight(request);
    if (blocked) return blocked;
    const { actions, affected, blobs, ...identity } = request;
    const operation = { ...identity, kind, nextUndo, changed: actions.length, reason: null, restartRequired: false };
    await writeState({ ...state, pending: operation });
    let applied;
    try { applied = await desktop.apply(request); } catch { applied = null; }
    return settle(state, operation, applied);
  }

  async function clearPending(state, status, code) {
    await writeState({ ...state, pending: null });
    return result(status, code);
  }

  async function verifyLocal(expectedDigest, expectedRawDigest = null) {
    try {
      if (expectedRawDigest !== null && expectedRawDigest !== await desktop.localDigest()) return false;
      const local = await capture();
      return digestSnapshot(local.items, local.blobs, local.coverage) === expectedDigest;
    } catch { return false; }
  }

  async function complete(state, operation) {
    const undo = operation.nextUndo;
    await writeState({ ...state, pending: null, undo });
    const changed = { local: operation.changed, remote: 0 };
    return result(operation.kind === 'import' ? 'applied' : 'undone', 'ok', { changed, ...(undo ? { undoTag: undo.tag } : {}) });
  }

  async function settle(state, operation, applied) {
    const status = applied?.status;
    if (['committed', 'applied'].includes(status) && applied?.ok !== false) {
      if (await verifyLocal(operation.expectedAfterSnapshotDigest)) return complete(state, operation);
      operation = { ...operation, reason: 'import-state-mismatch', restartRequired: false };
    } else if (status === 'rejected' || applied?.targetUntouched === true
      || (status === 'rolled-back' && applied?.ok === true)
      || (applied?.rollback?.ok === true && applied.rollback.previousUsable === true)) {
      return clearPending(state, 'blocked', desktopCode(applied?.code, 'desktop-apply-rejected'));
    } else {
      const restartRequired = ['restart-pending', 'activation-deferred'].includes(status) || applied?.code === 'restart-not-observed';
      operation = { ...operation, reason: desktopCode(applied?.code ?? status, 'import-outcome-unknown'), restartRequired };
    }
    await writeState({ ...state, pending: operation });
    return pendingResult(operation);
  }

  async function recover() {
    return exclusive(async () => {
      const state = await readState();
      const operation = state.pending;
      if (!operation) return result('noop', 'nothing-to-recover');
      if (operation.dshVersion !== dshVersion) return result('blocked', 'DSH_VERSION_MISMATCH');
      const observed = await desktop.status();
      if (observed?.invalidJournal !== false) return pendingResult(operation);
      const journal = observed.transaction;
      if (journal) {
        if (!matchesDesktop(journal, operation) || journal.rawBeforeDigest !== operation.expectedLocalDigest) return pendingResult(operation);
        let recovered;
        try { recovered = await desktop.recover({ expectedTransaction: journal, runningHostProvider }); } catch { recovered = null; }
        if (recovered?.status === 'rejected' || recovered?.status === 'nothing') return pendingResult(operation);
        return settle(state, operation, recovered);
      }
      const committed = observed.lastCommitted;
      const proof = committed?.proof ?? committed?.receipt;
      if (matchesDesktop(proof, operation) && proof.id === committed.transactionId && proof.verificationState === 'verified'
        && (proof === committed.receipt || proof.rawBeforeDigest === operation.expectedLocalDigest)
        && DIGEST.test(proof.rawAfterDigest) && await verifyLocal(operation.expectedAfterSnapshotDigest, proof.rawAfterDigest)) {
        return complete(state, operation);
      }
      if (await verifyLocal(operation.approvedSnapshotDigest, operation.expectedLocalDigest)) {
        return clearPending(state, 'blocked', 'import-not-applied');
      }
      return pendingResult(operation);
    });
  }

  async function status() {
    const state = await readState();
    if (state.pending) return pendingResult(state.pending);
    if (!canWrite) return result('blocked', 'desktop-unavailable');
    return state.undo ? result('applied', 'ok', { undoTag: state.undo.tag }) : result('noop', 'nothing-to-undo');
  }

  return { preview, apply, undo, recover, status };
}
