import { isAbsolute, join, resolve } from 'node:path';
import { isDynamicValue } from './policy.mjs';

export const CREDENTIALS_FILENAME = '.credentials.yaml';
export const CREDENTIALS_LOCAL_PATTERN = /^(?:@[^/]+\/)?dsh-credentials-local$/;

export function isCredentialsLocalRecord(record) {
  return [record?.name, record?.slot].some((name) => (
    typeof name === 'string' && CREDENTIALS_LOCAL_PATTERN.test(name)
  ));
}

function isLiteralConfigRoot(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Tagged rc.5 `resolveDshHome` keeps an explicitly empty value and expands
 * only `~`, `~/` and `~\\` against the account home.
 */
function expandProviderHome(value, hostHome) {
  if (!value.startsWith('~')) return { value };
  if (value !== '~' && !value.startsWith('~/') && !value.startsWith('~\\')) return { value };
  if (typeof hostHome !== 'string' || !isAbsolute(hostHome)) return { incomplete: true };
  if (value === '~') return { value: hostHome };
  return { value: join(hostHome, value.slice(2)) };
}

function providerLocation(value, hostCwd) {
  if (isAbsolute(value)) return resolve(value);
  if (typeof hostCwd === 'string' && isAbsolute(hostCwd)) return resolve(hostCwd, value);
  return undefined;
}

/**
 * Resolve one credentials-local store from trusted Host facts using tagged
 * rc.5 `resolveSpec`/`resolveDshHome` precedence. Only a literal object root is
 * accepted; a whole-config Loader expression (or any other non-literal root)
 * leaves the store unresolved because it can select an arbitrary location at
 * runtime. An explicit literal `path` wins even when empty; otherwise `dshHome`
 * plus the fixed filename. Every byte of a configured value is preserved before
 * resolution; a missing fact leaves the store unresolved rather than guessing.
 */
export function resolveCredentialsLocalStore(config, facts = {}) {
  if (!isLiteralConfigRoot(config) || Object.hasOwn(config, '__jsExpr') || isDynamicValue(config)) {
    return { incomplete: true };
  }
  if (config.path !== undefined) {
    if (typeof config.path !== 'string') return { incomplete: true };
    const resolved = providerLocation(config.path, facts.hostCwd);
    return resolved === undefined ? { incomplete: true } : { paths: [resolved] };
  }
  if (config.dshHome !== undefined) {
    if (typeof config.dshHome !== 'string') return { incomplete: true };
    const expanded = expandProviderHome(config.dshHome, facts.hostHome);
    if (expanded.incomplete) return expanded;
    const resolved = providerLocation(expanded.value, facts.hostCwd);
    if (resolved === undefined) return { incomplete: true };
    return { paths: [join(resolved, CREDENTIALS_FILENAME)] };
  }
  return { paths: [] };
}

/** Materialize at most `limit` provider candidates, stopping before overflow. */
export function credentialsLocalPrivatePaths(pluginConfigs, facts, limit) {
  const paths = [];
  let candidates = 0;
  let complete = true;
  for (const record of Array.isArray(pluginConfigs) ? pluginConfigs : []) {
    if (record === null || typeof record !== 'object' || !isCredentialsLocalRecord(record)) continue;
    candidates += 1;
    if (candidates > limit) {
      complete = false;
      break;
    }
    const stores = resolveCredentialsLocalStore(record.config, facts);
    if (stores.incomplete) {
      complete = false;
      break;
    }
    paths.push(...stores.paths);
  }
  return { paths, complete };
}
