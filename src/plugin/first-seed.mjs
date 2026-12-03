/** First-publication eligibility for an empty sync space. */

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
  if (preview.status !== undefined && preview.status !== 'ready' && preview.status !== 'noop') return null
  const configuredMode = mode === FIRST_SEED_MODE ? FIRST_SEED_MODE : 'follow-server'
  const modeChangeRequired = configuredMode !== FIRST_SEED_MODE
  const confirmation = preview.confirmation
  if (!modeChangeRequired && confirmation?.seedRequired !== true && confirmation?.requiredInput !== 'seed') return null
  return {
    code: modeChangeRequired ? 'first-seed-requires-bidirectional' : 'first-seed-bidirectional',
    serverEmpty: true,
    configuredMode,
    requiredMode: FIRST_SEED_MODE,
    modeChangeRequired,
    seedAllowed: !modeChangeRequired,
  }
}
