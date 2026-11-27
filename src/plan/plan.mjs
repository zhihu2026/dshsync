import {
  PlanInputError,
  cloneItem,
  digestOf,
  indexItems,
  itemCategory,
  sameItem,
} from './canonical.mjs';
import { digestMap, filterItems, normalizeCategories } from './scope.mjs';
import { compareParsedVersions, parseDshVersion, versionIdentity } from './version.mjs';

export const MODES = Object.freeze(['bidirectional', 'follow-server']);
export const CONFLICT_CHOICES = Object.freeze(['local', 'remote', 'delete']);
export const FIRST_JOIN_AUTHORITIES = Object.freeze(['server', 'local']);

const LOCAL_MUTATING = new Set(['pull', 'delete-local', 'delete-both']);
const REMOTE_MUTATING = new Set(['push', 'delete-remote', 'delete-both']);

const ACTION_SUMMARY_KEY = {
  keep: 'keep',
  pull: 'pull',
  push: 'push',
  'delete-local': 'deleteLocal',
  'delete-remote': 'deleteRemote',
  'delete-both': 'deleteBoth',
  conflict: 'conflict',
};

function emptySummary() {
  return {
    total: 0,
    keep: 0,
    pull: 0,
    push: 0,
    deleteLocal: 0,
    deleteRemote: 0,
    deleteBoth: 0,
    conflict: 0,
    conflicts: 0,
    resolved: 0,
    overwritesLocal: 0,
    overwritesRemote: 0,
    excluded: 0,
  };
}

function keyOrder(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function unionKeys(...maps) {
  const keys = new Set();
  for (const map of maps) {
    if (!map) continue;
    for (const key of map.keys()) keys.add(key);
  }
  return [...keys].sort(keyOrder);
}

function stabilizeKeyClassification(categories, ...maps) {
  const observed = new Map();
  for (const map of maps) {
    if (!map) continue;
    for (const [key, item] of map) {
      let classification = observed.get(key);
      if (!classification) {
        classification = { kinds: new Set(), categories: new Set() };
        observed.set(key, classification);
      }
      classification.kinds.add(item.kind);
      classification.categories.add(itemCategory(item));
    }
  }

  const excluded = [];
  const excludedKeys = new Set();
  for (const [key, classification] of observed) {
    const kinds = [...classification.kinds].sort(keyOrder);
    const observedCategories = [...classification.categories].sort(keyOrder);
    if (kinds.length > 1) {
      if (categories && !observedCategories.some((category) => categories.includes(category))) {
        continue;
      }
      excludedKeys.add(key);
      excluded.push({ key, reason: 'ambiguous-kind', kinds });
      continue;
    }

    if (observedCategories.length < 2) continue;
    if (categories && !observedCategories.some((category) => categories.includes(category))) {
      continue;
    }
    excludedKeys.add(key);
    excluded.push({ key, reason: 'ambiguous-category', categories: observedCategories });
  }

  excluded.sort((left, right) => keyOrder(left.key, right.key));
  return { excluded, excludedKeys };
}

function makeEntry({ key, kind, action, result = null, local = null, remote = null, resolution }) {
  const entry = {
    key,
    kind,
    action,
    item: result === null || result === undefined ? null : cloneItem(result),
    previousLocal: local === null || local === undefined ? null : cloneItem(local),
    previousRemote: remote === null || remote === undefined ? null : cloneItem(remote),
    overwritesLocal: LOCAL_MUTATING.has(action) && local !== null && local !== undefined,
    overwritesRemote: REMOTE_MUTATING.has(action) && remote !== null && remote !== undefined,
  };
  if (resolution) entry.resolution = resolution;
  return entry;
}

function makeConflictEntry(key, kind, reason, base, local, remote) {
  return {
    conflict: {
      key,
      kind,
      reason,
      base: base ? cloneItem(base) : null,
      local: local ? cloneItem(local) : null,
      remote: remote ? cloneItem(remote) : null,
      choices: [...CONFLICT_CHOICES],
    },
    entry: makeEntry({ key, kind, action: 'conflict', local, remote }),
  };
}

function serverAuthorityItems(localMap, remoteMap) {
  const entries = [];
  const conflicts = [];
  for (const key of unionKeys(localMap, remoteMap)) {
    const local = localMap.get(key) ?? null;
    const remote = remoteMap.get(key) ?? null;
    if (remote) {
      if (local && sameItem(local, remote)) {
        entries.push(makeEntry({ key, kind: local.kind, action: 'keep', result: local, local, remote }));
      } else {
        entries.push(makeEntry({ key, kind: remote.kind, action: 'pull', result: remote, local, remote }));
      }
    } else {
      entries.push(makeEntry({ key, kind: local.kind, action: 'delete-local', local, remote: null }));
    }
  }
  return { entries, conflicts };
}

function localAuthorityItems(localMap, remoteMap) {
  const entries = [];
  const conflicts = [];
  for (const key of unionKeys(localMap, remoteMap)) {
    const local = localMap.get(key) ?? null;
    const remote = remoteMap.get(key) ?? null;
    if (local) {
      if (remote && sameItem(local, remote)) {
        entries.push(makeEntry({ key, kind: local.kind, action: 'keep', result: local, local, remote }));
      } else {
        entries.push(makeEntry({ key, kind: local.kind, action: 'push', result: local, local, remote }));
      }
    } else {
      entries.push(makeEntry({ key, kind: remote.kind, action: 'delete-remote', local: null, remote }));
    }
  }
  return { entries, conflicts };
}

function publishLocalItems(localMap) {
  const entries = [];
  for (const key of [...localMap.keys()].sort(keyOrder)) {
    const local = localMap.get(key);
    entries.push(makeEntry({ key, kind: local.kind, action: 'push', result: local, local, remote: null }));
  }
  return { entries, conflicts: [] };
}

function threeWayItems(baseMap, localMap, remoteMap) {
  const entries = [];
  const conflicts = [];

  for (const key of unionKeys(baseMap, localMap, remoteMap)) {
    const base = baseMap.get(key) ?? null;
    const local = localMap.get(key) ?? null;
    const remote = remoteMap.get(key) ?? null;

    if (local && remote) {
      if (sameItem(local, remote)) {
        entries.push(makeEntry({ key, kind: local.kind, action: 'keep', result: local, local, remote }));
      } else if (!base) {
        const conflict = makeConflictEntry(key, local.kind, 'add-add', base, local, remote);
        conflicts.push(conflict.conflict);
        entries.push(conflict.entry);
      } else if (sameItem(local, base)) {
        entries.push(makeEntry({ key, kind: remote.kind, action: 'pull', result: remote, local, remote }));
      } else if (sameItem(remote, base)) {
        entries.push(makeEntry({ key, kind: local.kind, action: 'push', result: local, local, remote }));
      } else {
        const reason = local.kind === 'order' || remote.kind === 'order' ? 'order-changed' : 'same-item';
        const conflict = makeConflictEntry(key, local.kind, reason, base, local, remote);
        conflicts.push(conflict.conflict);
        entries.push(conflict.entry);
      }
      continue;
    }

    if (local) {
      if (!base) {
        entries.push(makeEntry({ key, kind: local.kind, action: 'push', result: local, local, remote: null }));
      } else if (sameItem(local, base)) {
        entries.push(makeEntry({ key, kind: local.kind, action: 'delete-local', local, remote: null }));
      } else {
        const conflict = makeConflictEntry(key, local.kind, 'edit-vs-delete', base, local, null);
        conflicts.push(conflict.conflict);
        entries.push(conflict.entry);
      }
      continue;
    }

    if (remote) {
      if (!base) {
        entries.push(makeEntry({ key, kind: remote.kind, action: 'pull', result: remote, local: null, remote }));
      } else if (sameItem(remote, base)) {
        entries.push(makeEntry({ key, kind: remote.kind, action: 'delete-remote', local: null, remote }));
      } else {
        const conflict = makeConflictEntry(key, remote.kind, 'delete-vs-edit', base, null, remote);
        conflicts.push(conflict.conflict);
        entries.push(conflict.entry);
      }
      continue;
    }

    entries.push(makeEntry({ key, kind: base.kind, action: 'keep', result: null, local: null, remote: null }));
  }

  return { entries, conflicts };
}

function resolveConflict(conflict, choice) {
  const { key, kind, local, remote } = conflict;

  if (choice === 'local') {
    if (local) {
      return makeEntry({ key, kind, action: 'push', result: local, local, remote, resolution: 'local' });
    }
    return makeEntry({ key, kind, action: 'delete-remote', local: null, remote, resolution: 'local' });
  }

  if (choice === 'remote') {
    if (remote) {
      return makeEntry({ key, kind, action: 'pull', result: remote, local, remote, resolution: 'remote' });
    }
    return makeEntry({ key, kind, action: 'delete-local', local, remote: null, resolution: 'remote' });
  }

  if (local && remote) {
    return makeEntry({ key, kind, action: 'delete-both', local, remote, resolution: 'delete' });
  }
  if (local) {
    return makeEntry({ key, kind, action: 'delete-local', local, remote: null, resolution: 'delete' });
  }
  return makeEntry({ key, kind, action: 'delete-remote', local: null, remote, resolution: 'delete' });
}

function applyChoices(entries, conflicts, choices) {
  if (choices === undefined || choices === null) {
    return { entries, conflicts, resolved: [] };
  }
  if (!Array.isArray(choices)) {
    throw new PlanInputError('invalid-choices', 'choices must be an array');
  }

  const conflictByKey = new Map(conflicts.map((conflict) => [conflict.key, conflict]));
  const chosen = new Map();
  let nextEntries = entries;

  for (const choice of choices) {
    if (!choice || typeof choice !== 'object' || Array.isArray(choice)) {
      throw new PlanInputError('invalid-choice', 'each choice must be an object');
    }
    const { key, choice: value } = choice;
    if (typeof key !== 'string' || key.length === 0) {
      throw new PlanInputError('invalid-choice', 'each choice needs a logical key');
    }
    if (!CONFLICT_CHOICES.includes(value)) {
      throw new PlanInputError('invalid-choice', `choice ${String(value)} for ${key} is not supported`);
    }
    if (chosen.has(key)) {
      throw new PlanInputError('duplicate-choice', `duplicate choice for ${key}`);
    }
    const conflict = conflictByKey.get(key);
    if (!conflict) {
      throw new PlanInputError('choice-without-conflict', `${key} has no conflict to resolve`);
    }

    chosen.set(key, value);
    const replacement = resolveConflict(conflict, value);
    nextEntries = nextEntries.map((entry) => (entry.key === key ? replacement : entry));
  }

  return {
    entries: nextEntries,
    conflicts: conflicts.filter((conflict) => !chosen.has(conflict.key)),
    resolved: [...chosen.entries()]
      .map(([key, choice]) => ({ key, choice }))
      .sort((left, right) => keyOrder(left.key, right.key)),
  };
}

function summarize(entries, conflicts, resolved, excludedCount = 0) {
  const summary = emptySummary();
  summary.total = entries.length;
  for (const entry of entries) {
    summary[ACTION_SUMMARY_KEY[entry.action]] += 1;
    if (entry.overwritesLocal) summary.overwritesLocal += 1;
    if (entry.overwritesRemote) summary.overwritesRemote += 1;
  }
  summary.conflicts = conflicts.length;
  summary.resolved = resolved.length;
  summary.excluded = excludedCount;
  return summary;
}

function makeSides(entries) {
  const local = entries
    .filter((entry) => LOCAL_MUTATING.has(entry.action))
    .map((entry) => ({
      key: entry.key,
      kind: entry.kind,
      action: entry.action,
      from: entry.previousLocal,
      to: entry.item,
    }));
  const remote = entries
    .filter((entry) => REMOTE_MUTATING.has(entry.action))
    .map((entry) => ({
      key: entry.key,
      kind: entry.kind,
      action: entry.action,
      from: entry.previousRemote,
      to: entry.item,
    }));
  return { local, remote };
}

function finalizePlan(body) {
  return { ...body, revision: digestOf(body) };
}

function checkVersions(versions) {
  const emptyVersion = {
    local: null,
    remote: null,
    localIdentity: null,
    remoteIdentity: null,
    comparison: null,
    equal: false,
    lowerDevice: null,
  };
  const unknown = {
    ok: false,
    version: emptyVersion,
    guidance: {
      code: 'version-unknown',
      device: null,
      message: '无法确认两端 DSH 版本一致，已暂停同步。请提供本机与远端的 DSH 版本。',
    },
  };

  if (!versions || typeof versions !== 'object' || Array.isArray(versions)) {
    return unknown;
  }

  const { local, remote } = versions;
  if (typeof local !== 'string' || local.length === 0 || typeof remote !== 'string' || remote.length === 0) {
    return {
      ...unknown,
      version: { ...emptyVersion, local: local ?? null, remote: remote ?? null },
    };
  }

  let parsedLocal;
  try {
    parsedLocal = parseDshVersion(local);
  } catch {
    return {
      ok: false,
      version: { ...emptyVersion, local, remote },
      guidance: {
        code: 'invalid-version',
        device: 'local',
        message: `无法解析本机 DSH 版本 “${local}”，已暂停同步。请确认安装的 DSH 版本。`,
      },
    };
  }

  let parsedRemote;
  try {
    parsedRemote = parseDshVersion(remote);
  } catch {
    return {
      ok: false,
      version: { ...emptyVersion, local, remote },
      guidance: {
        code: 'invalid-version',
        device: 'remote',
        message: `无法解析远端 DSH 版本 “${remote}”，已暂停同步。请确认对端安装的 DSH 版本。`,
      },
    };
  }

  const comparison = compareParsedVersions(parsedLocal, parsedRemote);
  const localIdentity = versionIdentity(parsedLocal);
  const remoteIdentity = versionIdentity(parsedRemote);
  const equal = localIdentity === remoteIdentity;
  const lowerDevice = equal || comparison === 0 ? null : comparison < 0 ? 'local' : 'remote';
  const version = { local, remote, localIdentity, remoteIdentity, comparison, equal, lowerDevice };

  if (equal) {
    return { ok: true, version, guidance: null };
  }

  if (comparison === 0) {
    return {
      ok: false,
      version,
      guidance: {
        code: 'same-version-alignment',
        device: null,
        message: `两端 DSH 版本语义序相同但完整版本标识不同（${localIdentity} vs ${remoteIdentity}），请对齐为完全相同的版本后重试。`,
      },
    };
  }

  return {
    ok: false,
    version,
    guidance: {
      code: comparison < 0 ? 'local-outdated' : 'remote-outdated',
      device: lowerDevice,
      lowerVersion: comparison < 0 ? local : remote,
      higherVersion: comparison < 0 ? remote : local,
      message:
        comparison < 0
          ? `本机 DSH 版本 ${local} 低于远端 ${remote}，请先升级本机 DSH 到 ${remote} 后再同步。`
          : `远端 DSH 版本 ${remote} 低于本机 ${local}，请先在低版本设备上升级 DSH 到 ${local} 后再同步。`,
    },
  };
}

function blockedPlan({ mode, firstJoin, firstJoinAuthority, categories, version, guidance }) {
  return finalizePlan({
    mode,
    status: 'blocked',
    firstJoin,
    firstJoinAuthority,
    categories,
    version,
    guidance,
    digests: { base: null, local: null, remote: null },
    items: [],
    sides: { local: [], remote: [] },
    conflicts: [],
    resolved: [],
    excluded: [],
    summary: emptySummary(),
  });
}

export function buildPlan(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new PlanInputError('invalid-input', 'buildPlan expects a plain object');
  }

  const mode = input.mode ?? 'bidirectional';
  if (!MODES.includes(mode)) {
    throw new PlanInputError('invalid-mode', `mode ${String(mode)} is not supported`);
  }

  const firstJoin = input.base === undefined || input.base === null;
  const remoteProvided = input.remote !== undefined && input.remote !== null;

  const gate = checkVersions(input.versions);
  if (!gate.ok) {
    return blockedPlan({
      mode,
      firstJoin,
      firstJoinAuthority: firstJoin ? (mode === 'follow-server' ? 'server' : (input.firstJoinAuthority ?? 'server')) : null,
      categories: null,
      version: gate.version,
      guidance: gate.guidance,
    });
  }

  if (!firstJoin && !remoteProvided) {
    return blockedPlan({
      mode,
      firstJoin,
      firstJoinAuthority: null,
      categories: null,
      version: gate.version,
      guidance: {
        code: 'remote-snapshot-missing',
        device: null,
        message: '之前已同步，但当前缺少远端快照，已暂停同步以避免误删本地配置。',
      },
    });
  }

  const categories = normalizeCategories(input.categories);
  const authorityInput = input.firstJoinAuthority ?? 'server';
  if (!FIRST_JOIN_AUTHORITIES.includes(authorityInput)) {
    throw new PlanInputError('invalid-authority', `firstJoinAuthority ${String(authorityInput)} is not supported`);
  }
  const firstJoinAuthority = firstJoin ? (mode === 'follow-server' ? 'server' : authorityInput) : null;

  const rawBaseMap = firstJoin ? null : indexItems(input.base, 'base');
  const rawLocalMap = indexItems(input.local, 'local');
  const rawRemoteMap = remoteProvided ? indexItems(input.remote, 'remote') : null;

  const { excluded, excludedKeys } = stabilizeKeyClassification(categories, rawBaseMap, rawLocalMap, rawRemoteMap);
  const baseMap = rawBaseMap ? filterItems(rawBaseMap, categories, excludedKeys) : null;
  const localMap = filterItems(rawLocalMap, categories, excludedKeys);
  const remoteMap = rawRemoteMap ? filterItems(rawRemoteMap, categories, excludedKeys) : null;

  let entries;
  let conflicts;

  if (mode === 'follow-server') {
    if (remoteMap === null) {
      entries = [];
      conflicts = [];
    } else {
      ({ entries, conflicts } = serverAuthorityItems(localMap, remoteMap));
    }
  } else if (firstJoin) {
    if (remoteMap === null) {
      ({ entries, conflicts } = publishLocalItems(localMap));
    } else if (firstJoinAuthority === 'local') {
      ({ entries, conflicts } = localAuthorityItems(localMap, remoteMap));
    } else {
      ({ entries, conflicts } = serverAuthorityItems(localMap, remoteMap));
    }
  } else {
    ({ entries, conflicts } = threeWayItems(baseMap, localMap, remoteMap));
  }

  const resolvedPlan = applyChoices(entries, conflicts, input.choices);
  entries = resolvedPlan.entries;
  conflicts = resolvedPlan.conflicts;
  const resolved = resolvedPlan.resolved;

  const summary = summarize(entries, conflicts, resolved, excluded.length);
  const actionable = entries.some((entry) => entry.action !== 'keep' && entry.action !== 'conflict');
  const status = conflicts.length > 0 ? 'conflict' : actionable ? 'ready' : 'noop';

  const digests = {
    base: baseMap ? digestMap(baseMap) : null,
    local: digestMap(localMap),
    remote: remoteMap ? digestMap(remoteMap) : null,
  };

  return finalizePlan({
    mode,
    status,
    firstJoin,
    firstJoinAuthority,
    categories,
    version: gate.version,
    guidance: null,
    digests,
    items: entries,
    sides: makeSides(entries),
    conflicts,
    resolved,
    excluded,
    summary,
  });
}

export const preview = buildPlan;
