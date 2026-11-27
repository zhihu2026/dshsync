// M5 public surface: the Desktop profile transaction. M6 projects the plan and
// M7 renders status; nothing here captures snapshots or writes the remote.
export { createDesktopTransaction } from './transaction.mjs'
export { PINNED_RELEASE, REFUSAL_CODES } from './constants.mjs'
export { isExactVersion, normalizeSource, sourceFamily } from './provenance.mjs'
export { verifyReleaseToolchain } from './toolchain.mjs'
export { buildExpectedProof, proofFromInventory, verifyInventoryProof } from './verify.mjs'
export { readJournal, readRecord } from './journal.mjs'
export { createDesktopHostAdapter, hostAdapterFromContext, createProfileRunner, HostAdapterError } from './host-adapter.mjs'
export { PACKAGE_TREE_ALGORITHM, stagedPackageFingerprint } from './fingerprint.mjs'
