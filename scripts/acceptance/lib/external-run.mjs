import { externalCredentialRotationScenario, externalFirstPublishScenario, externalRollbackMeasurementScenario, plainHttpEndpointFor, productBaseUrl } from './external-publish.mjs'
import { externalPrivacyScenario, externalRestoreScenario, externalUnsupportedScenario } from './external-scenarios.mjs'

/** External-only drivers that have no counterpart in the local product suite. */
export const EXTERNAL_ONLY_DRIVERS = Object.freeze({
  F3: externalFirstPublishScenario,
  P8: externalRollbackMeasurementScenario,
  P12: externalRestoreScenario,
  P14: externalCredentialRotationScenario,
})

/** Publication and version cases that must not precede the first-publish proof. */
export const EXTERNAL_PUBLICATION_CASES = Object.freeze(['P3', 'P15', 'P20'])
export const EXTERNAL_SKEW_CASE = 'P7'

/**
 * The version-skew case needs its own launch with a lower app, so it can never
 * share a session with the same-version cases: F3 must observe a converged
 * pair, and P7 must start at skew before its upgrade.
 */
export function assertSeparateSessions(requested) {
  if (requested.includes('F3') && requested.includes(EXTERNAL_SKEW_CASE)) {
    throw new Error('external F3 and P7 need separate sessions: F3 needs a same-version pair, P7 starts at skew')
  }
  if (requested.includes(EXTERNAL_SKEW_CASE) && requested.some(id => EXTERNAL_PUBLICATION_CASES.includes(id))) {
    throw new Error('external P7 must run in its own session')
  }
  return requested
}

/**
 * Resolve the selected external scenarios to real drivers. Local cases keep
 * their own driver, external-only cases use the external driver, and cases
 * without an external adaptation report their own blocker.
 */
export function resolveExternalScenarios(requested, baseScenarios) {
  if (!Array.isArray(requested) || requested.length === 0) throw new Error('external runs need an explicit scenario list')
  return requested.map(id => {
    if (EXTERNAL_ONLY_DRIVERS[id] !== undefined) return EXTERNAL_ONLY_DRIVERS[id]
    const base = baseScenarios.find(scenario => scenario.id === id)
    if (base === undefined) throw new Error(`unknown external scenario ${String(id)}`)
    if (id === 'P21') return externalPrivacyScenario(base)
    return externalUnsupportedScenario(id) ?? base
  })
}

/**
 * The external order is part of the evidence: the first-publish proof runs on
 * the converged-version pair, so it precedes every publication case and the
 * version-skew case; binding-changing cases run last and separately.
 */
export function assertExternalScenarioOrder(requested) {
  const indexOf = id => requested.indexOf(id)
  assertSeparateSessions(requested)
  if (requested.includes('F3')) {
    for (const id of [...EXTERNAL_PUBLICATION_CASES, EXTERNAL_SKEW_CASE]) {
      if (requested.includes(id) && indexOf('F3') > indexOf(id)) {
        throw new Error(`external F3 must run before ${String(id)}`)
      }
    }
  }
  for (const id of ['F3', 'P12', 'P14', 'P21']) {
    if (requested.includes(id) && indexOf('F0') !== 0) throw new Error(`external ${String(id)} requires F0 as the first scenario`)
  }
  if (requested.includes('P21') && requested.includes('P14')) {
    throw new Error('external P14 and P21 change the shared binding and must run in separate runs')
  }
  const last = requested.length - 1
  if (requested.includes('P21') && indexOf('P21') !== last) throw new Error('external P21 must be the last selected scenario')
  if (requested.includes('P14') && indexOf('P14') !== last) throw new Error('external P14 must be the last selected scenario')
  return requested
}

/**
 * The external run plan: the resolved drivers, the product base URL (always
 * under the owned collection) and the exact plain-HTTP approval endpoint.
 */
export function externalRunPlan({ requested, baseScenarios, origin, namespace, folder = null }) {
  const requestedIds = assertExternalScenarioOrder(requested)
  const drivers = resolveExternalScenarios(requestedIds, baseScenarios)
  const baseUrl = productBaseUrl({ origin, namespace, folder })
  if (baseUrl === null) throw new Error('external folder must be one safe path segment')
  return { requestedIds, drivers, baseUrl, endpoint: plainHttpEndpointFor(baseUrl), folder }
}
