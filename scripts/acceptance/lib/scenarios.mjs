/**
 * The product-level acceptance catalogue. Each entry names the owner RPC methods
 * it needs and the exact property it must observe; a scenario whose surface is
 * missing is recorded as blocked with the probe evidence, never as passed.
 */
export const PRODUCT_SCENARIOS = [
  {
    id: 'P1',
    title: 'Owner-only status and device identity',
    requires: ['status', 'devices'],
    property: 'status answers only on the owner transport and carries no passphrase, credential or raw DAV URL',
  },
  {
    id: 'P2',
    title: 'Preview is read-only on both sides',
    requires: ['status', 'preview'],
    property: 'preview leaves every local profile byte and the remote head/revision set unchanged',
  },
  {
    id: 'P3',
    title: 'Publish then auto follow converges the second device',
    requires: ['connect', 'preview', 'apply', 'follow'],
    property: 'remote bytes and active plugin version/order match the publisher; the follower never publishes',
  },
  {
    id: 'P4',
    title: 'Disjoint edits merge without clobbering',
    requires: ['preview', 'apply'],
    property: 'both devices keep both changes and the merged order is applied once',
  },
  {
    id: 'P5',
    title: 'Same-item conflict pauses the whole plan',
    requires: ['preview', 'apply'],
    property: 'a same-item two-way change yields status conflict, no partial application, explicit choices resolve it',
  },
  {
    id: 'P6',
    title: 'Wrong passphrase leaves the target exactly unchanged',
    requires: ['status', 'preview', 'apply'],
    property: 'byte-for-byte identical local profile and no remote write after a wrong passphrase or a corrupt remote head',
  },
  {
    id: 'P7',
    title: 'Version mismatch blocks until the lower device upgrades',
    requires: ['status', 'preview', 'devices'],
    property: 'mismatch is blocked with guidance naming the device; after a real upgrade alignment the same plan becomes ready',
  },
  {
    id: 'P8',
    title: 'Failed installation rolls back to the prior usable target',
    requires: ['apply', 'status'],
    property: 'the previous plugin version/order stays loadable and the transaction journal reports rollback',
  },
  {
    id: 'P9',
    title: 'Undo of an applied plan writes locally only',
    requires: ['apply', 'undo'],
    property: 'undo restores the affected local keys and performs zero remote writes',
  },
  {
    id: 'P10',
    title: 'Stale preview cannot be applied after either side edits',
    requires: ['preview', 'apply'],
    property: 'apply after a local or remote edit in between returns stale-preview and changes nothing',
  },
  {
    id: 'P11',
    title: 'Follow keeps a local copy and publishes nothing',
    requires: ['follow', 'status'],
    property: 'disabled categories retain their local data, remote untouched, and no snapshot write occurs while following',
  },
  {
    id: 'P12',
    title: 'Server restore and its undo are independent of the follow loop',
    requires: ['restore', 'restoreUndo', 'preview'],
    property: 'restore applies a generation-bound snapshot and restoreUndo reverts exactly that restore',
  },
  {
    id: 'P13',
    title: 'Invalid remote head needs explicit repair that preserves the original bytes',
    requires: ['status', 'repairRemote'],
    property: 'the invalid head is quarantined with exact bytes before any overwrite; repair refuses a stale generation',
  },
  {
    id: 'P14',
    title: 'Changing DAV address or user requires a fresh password',
    requires: ['saveWebDav', 'status'],
    property: 'the stored password is never reused across baseUrl/username change',
  },
  {
    id: 'P16',
    title: 'Weak-validator server uses the standard DAV lock path',
    requires: ['preview', 'apply'],
    property: 'on stock Apache the product selects lock-token mode, refuses stale/mid-write conflicts, never presents an indeterminate response as success, and shuts down/cleans up on both sides',
  },
  {
    id: 'P15',
    title: 'Exact version reinstall keeps privacy fields out of the snapshot',
    requires: ['preview', 'apply'],
    property: 'the sealed archive, opened with an independent unsealer, contains no credential/login/device-private marker and keeps exact plugin versions',
  },
]

/** Record every catalogue scenario whose required surface is missing as blocked. */
export function recordMissingSurface(report, { surface }) {
  const blocked = []
  for (const scenario of PRODUCT_SCENARIOS) {
    const missing = scenario.requires.filter(method => surface[method]?.present !== true)
    if (missing.length > 0) {
      const reason = `owner RPC dshSync/${missing.join(', dshSync/')} not installed: ${surface[missing[0]]?.status === 404 ? 'HTTP 404' : String(surface[missing[0]]?.status)} (M7 package pending)`
      blocked.push({ scenario, reason })
    }
  }
  return blocked
}
