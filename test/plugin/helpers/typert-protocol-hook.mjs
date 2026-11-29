/**
 * Resolver hook that maps the DSH Typert protocol peer dependency to the
 * test stub, so the real plugin mount path can run in a plain test run.
 * @module dshsync/plugin/helpers/typert-protocol-hook
 */

export async function resolve(specifier, context, next) {
  if (specifier === '@deepseek-ai/dsh-typert-protocol') {
    return { url: new URL('./typert-protocol-stub.mjs', import.meta.url).href, shortCircuit: true }
  }
  return next(specifier, context)
}
