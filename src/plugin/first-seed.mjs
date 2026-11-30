/**
 * First-seed mode fact for the Desktop preview.
 *
 * M6's first-join confirmation is mode-blind at rc.5: an empty remote in
 * `follow-server` mode still reports `initialize-publish`/`seedRequired`, while
 * the plan itself is `noop`. The product behavior is that follow mode only
 * reads, and the first upload requires an explicit switch to `bidirectional`.
 * This module derives that requirement from the plan mode and an empty remote
 * without changing the configured mode.
 * @module dshsync/plugin/first-seed
 */

export const FIRST_SEED_MODE = 'bidirectional'

/**
 * Derive the first-seed mode fact from an M6 preview.
 * @param {object} preview - the coordinator preview result.
 * @param {'follow-server' | 'bidirectional'} mode - the device-local configured mode.
 * @returns {null | {
 *   code: string,
 *   serverEmpty: true,
 *   configuredMode: string,
 *   requiredMode: 'bidirectional',
 *   modeChangeRequired: boolean,
 *   seedAllowed: boolean,
 * }} null when the preview is not a first join with an empty remote.
 */
export function firstSeedOf(preview, mode) {
  const plan = preview?.plan
  if (plan === null || typeof plan !== 'object') return null
  if (plan.firstJoin !== true) return null
  if (plan.digests?.remote !== null) return null
  if (plan.status !== 'ready' && plan.status !== 'noop') return null
  const configuredMode = mode === FIRST_SEED_MODE ? FIRST_SEED_MODE : 'follow-server'
  const modeChangeRequired = configuredMode !== FIRST_SEED_MODE
  return {
    code: modeChangeRequired ? 'first-seed-requires-bidirectional' : 'first-seed-bidirectional',
    serverEmpty: true,
    configuredMode,
    requiredMode: FIRST_SEED_MODE,
    modeChangeRequired,
    seedAllowed: !modeChangeRequired,
  }
}
