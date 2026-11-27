import { SnapshotError } from './canonical.mjs';

/** How one configuration field travels between devices. */
export const FIELD_PORTABILITY = Object.freeze({
  PORTABLE: 'portable',
  DEVICE_LOCAL: 'device-local',
  SECRET: 'secret',
  UNKNOWN: 'unknown',
});

const PORTABLE = FIELD_PORTABILITY.PORTABLE;
const DEVICE_LOCAL = FIELD_PORTABILITY.DEVICE_LOCAL;
const SECRET = FIELD_PORTABILITY.SECRET;

/**
 * Default positive allowlists for the plugins whose configuration DSHSYNC
 * claims to understand. Any field absent here is denied, including fields of
 * plugins without an entry.
 */
export const DEFAULT_PLUGIN_SCHEMAS = deepFreeze({
  '@deepseek-ai/dsh-skill-filesystem': {
    fields: {
      providerName: PORTABLE,
      includeDefaultRoots: PORTABLE,
      watch: PORTABLE,
      watchUsePolling: PORTABLE,
      watchStabilityThresholdMs: PORTABLE,
      watchPollIntervalMs: PORTABLE,
      watchMaxProjects: PORTABLE,
      watchFollowSymlinks: PORTABLE,
      dshHome: DEVICE_LOCAL,
      agentsHome: DEVICE_LOCAL,
      customSkillDirs: DEVICE_LOCAL,
      bundledSkillDir: DEVICE_LOCAL,
    },
  },
  '@deepseek-ai/dsh-agent-instructions': {
    fields: {
      projectRootMarkers: PORTABLE,
      maxBytes: PORTABLE,
      maxSourceBytes: PORTABLE,
      instructionFileCandidates: PORTABLE,
      localInstructionFileCandidates: PORTABLE,
    },
  },
  '@deepseek-ai/dsh-llm-pi-ai': {
    fields: {
      providers: {
        '*': {
          displayName: PORTABLE,
          api: PORTABLE,
          baseURL: PORTABLE,
          models: PORTABLE,
          compat: PORTABLE,
          retryPolicy: PORTABLE,
          reasoningEfforts: PORTABLE,
          apiKey: SECRET,
          apiKeyEnv: DEVICE_LOCAL,
          requestHeaders: SECRET,
          headers: SECRET,
        },
      },
    },
  },
});

const DEVICE_NAME_HINTS = new Set([
  'home', 'path', 'paths', 'dir', 'dirs', 'directory', 'directories', 'cwd', 'root', 'roots',
  'profilehome', 'profiledir', 'profilepath', 'device', 'deviceid', 'host', 'hostname', 'local',
]);

const SECRET_NAME_HINTS = new Set([
  'apikey', 'apikeys', 'token', 'tokens', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken',
  'secret', 'secrets', 'clientsecret', 'password', 'passphrase', 'credential', 'credentials',
  'cookie', 'cookies', 'authorization', 'auth', 'login', 'loginstates', 'logintoken', 'bearer',
  'privatekey', 'subscriptionkey', 'sessionkey', 'sessiontoken', 'headers', 'requestheaders',
]);

function normalizeName(name) {
  return name.toLowerCase().replace(/[-_]/g, '');
}

/** Secret-looking leaf names stay local even if a policy declares them portable. */
export function isSensitiveFieldName(name) {
  const normalized = normalizeName(name);
  if (SECRET_NAME_HINTS.has(normalized)) return true;
  return ['apikey', 'token', 'secret', 'password', 'passphrase', 'credential', 'privatekey', 'cookie']
    .some((suffix) => normalized.endsWith(suffix));
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

/**
 * Build a frozen policy. Supplied schemas replace the matching default
 * schema; `denyUnknown` is always true, so an omission is the only outcome
 * for a field no schema names.
 */
export function createPortablePolicy(options = {}) {
  const pluginSchemas = { ...DEFAULT_PLUGIN_SCHEMAS, ...(options.pluginSchemas ?? {}) };
  return deepFreeze({
    pluginSchemas,
    denyUnknown: true,
    limits: {
      maxFileBytes: options.limits?.maxFileBytes ?? 2 * 1024 * 1024,
      maxTotalBytes: options.limits?.maxTotalBytes ?? 16 * 1024 * 1024,
      maxFiles: options.limits?.maxFiles ?? 2000,
      maxDepth: options.limits?.maxDepth ?? 12,
    },
  });
}

function schemaFields(policy, pluginName) {
  return policy.pluginSchemas?.[pluginName]?.fields;
}

function childSchema(node, segment) {
  if (node === null || typeof node !== 'object') return undefined;
  if (Object.hasOwn(node, segment)) return node[segment];
  if (Object.hasOwn(node, '*')) return node['*'];
  return undefined;
}

/** Classify one dotted configuration path against a plugin schema. */
export function classifyField(policy, pluginName, fieldPath) {
  const segments = Array.isArray(fieldPath) ? fieldPath : String(fieldPath).split('.');
  let node = schemaFields(policy, pluginName);
  if (node === undefined) return FIELD_PORTABILITY.UNKNOWN;
  for (const [index, segment] of segments.entries()) {
    if (node === null || typeof node !== 'object') {
      return typeof node === 'string' ? node : FIELD_PORTABILITY.UNKNOWN;
    }
    if (isSensitiveFieldName(segment)) return FIELD_PORTABILITY.SECRET;
    node = childSchema(node, segment);
    if (node === undefined) return FIELD_PORTABILITY.UNKNOWN;
    if (typeof node === 'string' && index < segments.length - 1) return node;
  }
  return typeof node === 'string' ? node : FIELD_PORTABILITY.UNKNOWN;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** rc5 represents a literal `!!js` expression as `{ __jsExpr }`. */
export function isDynamicValue(value) {
  return isPlainObject(value) && Object.hasOwn(value, '__jsExpr') && typeof value.__jsExpr === 'string';
}

function containsSensitiveName(value, depth = 0) {
  if (depth > 8) return true;
  if (Array.isArray(value)) return value.some((entry) => containsSensitiveName(entry, depth + 1));
  if (!isPlainObject(value)) return false;
  for (const [key, child] of Object.entries(value)) {
    if (isSensitiveFieldName(key)) return true;
    if (containsSensitiveName(child, depth + 1)) return true;
  }
  return false;
}

function schemaNodeAt(fields, segments) {
  let node = fields;
  for (const segment of segments) {
    if (node === null || typeof node !== 'object') return node;
    node = childSchema(node, segment);
    if (node === undefined) return undefined;
  }
  return node;
}

/**
 * Extract only explicitly portable fields. Omissions carry paths and reasons,
 * never field values, so a caller can report them without leaking a secret.
 */
export function collectPortableConfig({ pluginName, config, policy }) {
  if (!isPlainObject(config)) {
    return { fields: [], omissions: [{ path: '$', reason: 'invalid-config' }] };
  }
  const fieldsSchema = schemaFields(policy, pluginName);
  const fields = [];
  const omissions = [];

  const walk = (value, segments) => {
    const path = segments.join('.');
    if (isDynamicValue(value)) {
      omissions.push({ path, reason: 'dynamic-value' });
      return;
    }
    const node = fieldsSchema === undefined ? undefined : schemaNodeAt(fieldsSchema, segments);
    const last = segments.at(-1);

    if (isPlainObject(value) && node !== null && typeof node === 'object' && node !== undefined) {
      if (isSensitiveFieldName(last)) {
        omissions.push({ path, reason: 'secret-field' });
        return;
      }
      for (const key of Object.keys(value).sort()) walk(value[key], [...segments, key]);
      return;
    }

    const portability = isSensitiveFieldName(last)
      ? FIELD_PORTABILITY.SECRET
      : typeof node === 'string' ? node : FIELD_PORTABILITY.UNKNOWN;

    if (portability === FIELD_PORTABILITY.SECRET) {
      omissions.push({ path, reason: 'secret-field' });
      return;
    }
    if (portability === FIELD_PORTABILITY.DEVICE_LOCAL) {
      omissions.push({ path, reason: 'device-local-field' });
      return;
    }
    if (portability !== FIELD_PORTABILITY.PORTABLE) {
      omissions.push({ path, reason: 'unknown-field' });
      return;
    }
    if (containsSensitiveName(value)) {
      omissions.push({ path, reason: 'secret-field' });
      return;
    }
    fields.push({ path, value: cloneJson(value, path) });
  };

  for (const key of Object.keys(config).sort()) walk(config[key], [key]);
  return { fields, omissions };
}

function cloneJson(value, path) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new SnapshotError('INVALID_VALUE', `${path} is not a finite number`);
    return value;
  }
  if (Array.isArray(value)) return value.map((entry, index) => cloneJson(entry, `${path}[${index}]`));
  if (isPlainObject(value)) {
    const copy = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new SnapshotError('INVALID_VALUE', `${path} contains a prototype-polluting key`);
      }
      copy[key] = cloneJson(child, `${path}.${key}`);
    }
    return copy;
  }
  throw new SnapshotError('INVALID_VALUE', `${path} is not JSON-compatible`);
}

const LOCAL_SPEC_PREFIXES = ['file:', 'link:', 'workspace:', 'portal:'];

function blockedLocal(reason) {
  return { source: { kind: 'local' }, reason };
}

function authBearingUrl(rawUrl) {
  const authority = rawUrl.match(/^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)/);
  if (authority !== null && authority[2].includes('@')) return true;
  if (/^git@[^:]+:/.test(rawUrl)) return true;
  return rawUrl.includes('?');
}

function immutableCommit(ref) {
  return typeof ref === 'string' && /^[0-9a-f]{40,64}$/i.test(ref) ? ref : undefined;
}

function splitGitRef(spec) {
  const hashIndex = spec.lastIndexOf('#');
  if (hashIndex === -1) return { base: spec, ref: undefined };
  return { base: spec.slice(0, hashIndex), ref: spec.slice(hashIndex + 1) };
}

function normalizedGitUrl(base) {
  let url = base.startsWith('git+') ? base.slice(4) : base;
  if (url.startsWith('github:')) url = `https://github.com/${url.slice('github:'.length)}.git`;
  else if (url.startsWith('gitlab:')) url = `https://gitlab.com/${url.slice('gitlab:'.length)}.git`;
  else if (url.startsWith('bitbucket:')) url = `https://bitbucket.org/${url.slice('bitbucket:'.length)}.git`;
  else if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(url)) url = `https://github.com/${url}.git`;
  return url;
}

function gitSource(rawSpec) {
  const { base, ref } = splitGitRef(rawSpec);
  if (/^(git\+ssh:|ssh:|git@)/.test(base)) return blockedLocal('auth-bearing-source');
  if (authBearingUrl(base)) return blockedLocal('auth-bearing-source');
  const commit = immutableCommit(ref);
  if (commit === undefined) return blockedLocal('mutable-source');
  return {
    source: {
      kind: 'git',
      url: normalizedGitUrl(base),
      commit,
    },
  };
}

/**
 * Parse a dependency spec into a portable source descriptor.
 *
 * Registry entries retain the exact installed version. Git sources must name a
 * full immutable commit and use an HTTPS URL without credentials. Every URL
 * that embeds credentials, carries any query, uses SSH, or cannot be classified
 * becomes a blocked local mapping: the raw URL is not archived, so the target
 * can only keep a matching local package, never install a different source.
 * A plain tarball URL is explicitly mutable and requires content verification
 * before activation.
 */
export function parsePackageSource({ name, spec, actualName, actualVersion }) {
  if (typeof spec !== 'string' || spec.trim().length === 0) {
    return { source: null, reason: 'invalid-source' };
  }
  const trimmed = spec.trim();
  const resolvedName = actualName ?? name;
  const registry = () => ({
    source: {
      kind: 'registry',
      name: resolvedName,
      version: actualVersion,
      ...(resolvedName === name ? {} : { alias: name }),
    },
  });

  if (trimmed.startsWith('npm:')) {
    if (typeof actualVersion !== 'string' || actualVersion.length === 0) {
      return { source: null, reason: 'invalid-source' };
    }
    return registry();
  }
  if (LOCAL_SPEC_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
    || trimmed.startsWith('.') || trimmed.startsWith('/') || trimmed.startsWith('~')) {
    return { source: { kind: 'local' } };
  }
  if (/^(git\+ssh:|ssh:|git@)/.test(trimmed)) return blockedLocal('auth-bearing-source');
  if (/^(git\+|github:|gitlab:|bitbucket:)/.test(trimmed)
    || /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(#.*)?$/.test(trimmed)
    || /^https?:\/\/[^?#]*\.git(#.*)?$/i.test(trimmed)) {
    return gitSource(trimmed);
  }
  if (/^https?:\/\//i.test(trimmed)) {
    if (authBearingUrl(trimmed) || trimmed.includes('#')) return blockedLocal('auth-bearing-source');
    return {
      source: {
        kind: 'tarball',
        url: trimmed,
        requiresContentVerification: true,
      },
    };
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)) {
    return blockedLocal('unverified-source');
  }
  if (typeof actualVersion === 'string' && actualVersion.length > 0) return registry();
  return { source: null, reason: 'invalid-source' };
}
