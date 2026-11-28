import { createHash } from 'node:crypto';

function digestBuffer(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function clone(value) {
  return structuredClone(value);
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function createFakeDesktop(options = {}) {
  let dshVersion = options.dshVersion ?? '0.2.2-rc.5';
  let items = (options.items ?? []).map(clone);
  const blobs = new Map(options.blobs ?? []);
  const archive = new Map(blobs);
  const omissions = options.omissions ?? [];
  let absentKeys = options.absentKeys ?? null;
  const retained = [];
  let captureCount = 0;
  let applyCount = 0;
  let lastCaptureDigest = null;
  let failNext = null;
  let coverage = options.coverage ?? null;
  let lastCommitted = null;
  let transactionSeq = 0;

  function ensureItem(item) {
    if (item && item.kind === 'file') {
      const digest = item.value?.contentDigest;
      if (typeof digest === 'string' && blobs.has(digest) && archive.has(digest) === false) archive.set(digest, blobs.get(digest));
    }
  }

  function stateBytes() {
    const blobRows = [...archive.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([digest, bytes]) => [digest, Buffer.from(bytes).toString('base64')]);
    const records = [...items].sort((left, right) => left.key.localeCompare(right.key));
    return Buffer.from(canonical({ items: records, blobs: blobRows }));
  }

  function stateDigest() {
    return digestBuffer(stateBytes());
  }

  function capture() {
    captureCount += 1;
    lastCaptureDigest = stateDigest();
    return {
      items: clone(items).sort((left, right) => left.key.localeCompare(right.key)),
      blobs: new Map(blobs),
      dshVersion,
      omissions: clone(omissions),
      absentKeys: absentKeys === null ? null : [...absentKeys],
      coverage,
      source: {
        kind: 'dsh-desktop',
        dshVersion,
        os: 'test',
        profile: (options.profile ?? 'desktop'),
      },
    };
  }

  function applyActions(actions) {
    for (const action of actions) {
      if (action.action === 'delete') {
        items = items.filter((item) => item.key !== action.key);
        continue;
      }
      const item = clone(action.item);
      const existing = items.findIndex((current) => current.key === item.key);
      if (existing >= 0) items[existing] = item;
      else items.push(item);
      if (item.kind === 'file') {
        const digest = item.value?.contentDigest;
        if (typeof digest === 'string') {
          const bytes = action.blobs?.get?.(digest) ?? options.blobs?.get?.(digest);
          if (bytes) {
            blobs.set(digest, Buffer.from(bytes));
            archive.set(digest, Buffer.from(bytes));
          }
        }
      }
    }
    const sort = (list) => [...list].sort((left, right) => left.key.localeCompare(right.key));
    items = sort(items);
  }

  function apply(request) {
    applyCount += 1;
    if (request?.actions === undefined || !Array.isArray(request.actions)) {
      return Promise.resolve({ status: 'rejected', code: 'invalid-request' });
    }
    if (failNext) {
      const failure = failNext;
      failNext = null;
      if (failure.mutate) {
        applyActions(request.actions.map((action) => ({ ...action, blobs: request.blobs })));
        if (options.committedProof === true) {
          // A mutating write whose reply was lost still committed: the Desktop
          // reports it with M13's correlated ordinary proof.
          transactionSeq += 1;
          const transactionId = `tx-fake-${transactionSeq}`;
          const identity = request.semanticIdentity ?? request;
          lastCommitted = {
            state: 'committed',
            transactionId,
            committedAt: new Date().toISOString(),
            proof: {
              identityVersion: 1,
              id: transactionId,
              direction: 'apply',
              planRevision: request.planRevision ?? null,
              dshVersion: request.dshVersion ?? null,
              approvedSnapshotDigest: identity.approvedSnapshotDigest ?? null,
              approvedLocalDigest: identity.approvedLocalDigest ?? null,
              expectedAfterSnapshotDigest: identity.expectedAfterSnapshotDigest ?? null,
              rawBeforeDigest: request.expectedLocalDigest ?? null,
              rawAfterDigest: stateDigest(),
              verificationState: 'verified',
            },
          };
        }
      }
      return Promise.resolve(failure.status === undefined
        ? { status: 'rejected', code: failure.code ?? 'injected' }
        : { status: failure.status, code: failure.code });
    }
    if (lastCaptureDigest !== null && stateDigest() !== lastCaptureDigest) {
      return Promise.resolve({ status: 'rejected', code: 'plan-mismatch' });
    }
    applyActions(request.actions.map((action) => ({ ...action, blobs: request.blobs })));
    if (Array.isArray(request.retain)) {
      retained.push({ planRevision: request.planRevision, items: clone(request.retain) });
    }
    lastCaptureDigest = stateDigest();
    transactionSeq += 1;
    const transactionId = `tx-fake-${transactionSeq}`;
    lastCommitted = { state: 'committed', transactionId, committedAt: new Date().toISOString() };
    return Promise.resolve({ status: 'committed', transactionId, verification: { localDigest: stateDigest() } });
  }

  return {
    capture,
    apply,
    lastCommitted() {
      return clone(lastCommitted);
    },
    ...(options.status === true
      ? {
        status: async () => ({
          transaction: null,
          invalidJournal: false,
          lastCommitted: clone(lastCommitted),
        }),
        ...(options.committedProof === true ? { localDigest: () => stateDigest() } : {}),
      }
      : {}),
    readBlob(ref) {
      const digest = typeof ref === 'string' && ref.startsWith('blob:') ? ref.slice('blob:'.length) : ref;
      const bytes = archive.get(digest) ?? blobs.get(digest);
      if (!bytes) throw new Error(`missing test blob ${digest}`);
      return Promise.resolve(Buffer.from(bytes));
    },
    stateBytes,
    stateDigest,
    listItems() {
      return clone(items).sort((left, right) => left.key.localeCompare(right.key));
    },
    setItem(item, blob) {
      if (blob !== undefined) {
        blobs.set(item.value.contentDigest, Buffer.from(blob));
        archive.set(item.value.contentDigest, Buffer.from(blob));
      }
      const index = items.findIndex((current) => current.key === item.key);
      if (index >= 0) items[index] = clone(item);
      else items.push(clone(item));
    },
    removeItem(key) {
      items = items.filter((item) => item.key !== key);
    },
    setOmissions(next) {
      omissions.splice(0, omissions.length, ...next);
    },
    setAbsentKeys(next) {
      absentKeys = next;
    },
    setCoverage(next) {
      coverage = next;
    },
    failNextApply(failure) {
      failNext = failure;
    },
    setDshVersion(next) {
      dshVersion = next;
    },
    captureCount() {
      return captureCount;
    },
    applyCount() {
      return applyCount;
    },
    retainedCopies() {
      return clone(retained);
    },
  };
}
