import { createHash } from 'node:crypto';

export function sha256Hex(bytesOrText) {
  return createHash('sha256').update(bytesOrText).digest('hex');
}

export function digestValue(value) {
  return `sha256:${sha256Hex(JSON.stringify(value))}`;
}

export function headGenerationOf(headRead) {
  if (headRead?.head?.generation) return headRead.head.generation;
  if (headRead?.invalid) {
    return `invalid:${digestValue({ reason: headRead.invalid.reason, etag: headRead.invalid.etag ?? null }).slice('sha256:'.length)}`;
  }
  return null;
}

export function invalidHeadTag({ vaultId, headRead }) {
  return `dshsync-tag:${digestValue({
    vaultId,
    reason: headRead?.invalid?.reason ?? null,
    etag: headRead?.invalid?.etag ?? null,
    bytesDigest: headRead?.invalid?.bytes
      ? `sha256:${sha256Hex(headRead.invalid.bytes)}`
      : null,
  }).slice('sha256:'.length)}`;
}

export function confirmationTagOf(observation) {
  return `dshsync-tag:${digestValue({
    vaultId: observation.vaultId,
    headGeneration: observation.headGeneration,
    headRevision: observation.headRevision ?? null,
    planRevision: observation.planRevision,
    localDigest: observation.localDigest,
    mode: observation.mode,
    categories: observation.categories,
    firstJoin: observation.firstJoin,
    overrides: observation.overrides ?? [],
    migration: observation.migration ?? null,
    rejoinCategories: observation.rejoinCategories ?? [],
    releasedKeys: observation.releasedKeys ?? [],
    coverage: observation.coverage ?? null,
    ...(observation.replicaProof ? { replicaProof: observation.replicaProof } : {}),
    peers: observation.peers,
  }).slice('sha256:'.length)}`;
}

export function peerFingerprint(rows) {
  return digestValue(
    (rows ?? [])
      .map((row) => ({
        deviceId: row.deviceId,
        dshVersion: row.dshVersion,
        etag: row.etag,
      }))
      .sort((left, right) => left.deviceId.localeCompare(right.deviceId)),
  );
}

export function redactItem(item) {
  if (item === null || item === undefined) return null;
  const out = {};
  for (const [key, value] of Object.entries(item)) {
    if (key === 'value') out.value = '[redacted]';
    else if (key === 'ref') out.ref = value ? '[blob-ref]' : value;
    else out[key] = value;
  }
  return out;
}

function redactEntry(entry) {
  if (!entry) return null;
  return {
    key: entry.key,
    kind: entry.kind,
    category: entry.category ?? null,
    action: entry.action,
    item: redactItem(entry.item),
    previousLocal: redactItem(entry.previousLocal),
    previousRemote: redactItem(entry.previousRemote),
    overwritesLocal: entry.overwritesLocal,
    overwritesRemote: entry.overwritesRemote,
    ...(entry.resolution ? { resolution: entry.resolution } : {}),
  };
}

function redactConflict(conflict) {
  return {
    key: conflict.key,
    kind: conflict.kind,
    reason: conflict.reason,
    base: redactItem(conflict.base),
    local: redactItem(conflict.local),
    remote: redactItem(conflict.remote),
    choices: conflict.choices,
  };
}

export function sanitizePlan(plan) {
  if (!plan) return null;
  return {
    mode: plan.mode,
    status: plan.status,
    firstJoin: plan.firstJoin,
    firstJoinAuthority: plan.firstJoinAuthority,
    categories: plan.categories,
    version: plan.version,
    guidance: plan.guidance,
    digests: plan.digests,
    items: plan.items.map(redactEntry),
    sides: {
      local: (plan.sides?.local ?? []).map((side) => ({
        key: side.key,
        kind: side.kind,
        action: side.action,
        from: redactItem(side.from),
        to: redactItem(side.to),
      })),
      remote: (plan.sides?.remote ?? []).map((side) => ({
        key: side.key,
        kind: side.kind,
        action: side.action,
        from: redactItem(side.from),
        to: redactItem(side.to),
      })),
    },
    conflicts: (plan.conflicts ?? []).map(redactConflict),
    resolved: plan.resolved,
    excluded: plan.excluded,
    summary: plan.summary,
    ...(plan.replicaChanges === undefined ? {} : {
      replicaChanges: plan.replicaChanges,
      omittedCategories: plan.omittedCategories,
    }),
    revision: plan.revision,
  };
}

export function sanitizeObservation(observation) {
  if (!observation) return null;
  return {
    planRevision: observation.planRevision,
    headGeneration: observation.headGeneration,
    confirmationTag: observation.confirmationTag,
    categories: observation.categories,
    mode: observation.mode,
    firstJoin: observation.firstJoin,
    localDigest: observation.localDigest,
    localDshVersion: observation.localDshVersion,
    remoteDshVersion: observation.remoteDshVersion,
    observedAt: observation.observedAt,
  };
}

export function sanitizeLastResult(result) {
  if (!result) return null;
  return {
    at: result.at,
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
  };
}
