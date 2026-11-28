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
const UNKNOWN = FIELD_PORTABILITY.UNKNOWN;

function portable(type, extra = {}) {
  return Object.freeze({ portability: PORTABLE, type, ...extra });
}

function deviceLocal() {
  return Object.freeze({ portability: DEVICE_LOCAL });
}

function secret() {
  return Object.freeze({ portability: SECRET });
}

const VERSION_SHAPE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const PACKAGE_NAME_MAX_LENGTH = 214;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/;
const SAFE_MARKER = /^[A-Za-z0-9.][A-Za-z0-9._ -]{0,127}$/;

function stringArray(extra = {}) {
  return portable('string[]', {
    maxItems: 32,
    maxItemLength: 256,
    maxTotalLength: 2048,
    itemPattern: SAFE_SEGMENT,
    ...extra,
  });
}

/**
 * Default positive allowlists for plugins whose configuration DSHSYNC claims
 * to understand. Portable leaves are typed and range-checked; complex objects
 * (`compat`, `models`, retry policies) are deliberately not portable and stay
 * device-local until a leaf schema is reviewed.
 */
export const DEFAULT_PLUGIN_SCHEMAS = deepFreeze({
  '@deepseek-ai/dsh-skill-filesystem': {
    fields: {
      providerName: portable('string', { maxLength: 64, pattern: SAFE_ID }),
      includeDefaultRoots: portable('boolean'),
      watch: portable('boolean'),
      watchUsePolling: portable('boolean'),
      watchFollowSymlinks: portable('boolean'),
      watchStabilityThresholdMs: portable('integer', { min: 0, max: 60_000 }),
      watchPollIntervalMs: portable('integer', { min: 25, max: 60_000 }),
      watchMaxProjects: portable('integer', { min: 1, max: 1024 }),
      dshHome: deviceLocal(),
      agentsHome: deviceLocal(),
      customSkillDirs: deviceLocal(),
      bundledSkillDir: deviceLocal(),
    },
  },
  '@deepseek-ai/dsh-agent-instructions': {
    fields: {
      projectRootMarkers: stringArray({ maxItems: 16, maxItemLength: 128, itemPattern: SAFE_MARKER }),
      maxBytes: portable('integer', { min: 0, max: 10_000_000 }),
      maxSourceBytes: portable('integer', { min: 1, max: 1_048_576 }),
      instructionFileCandidates: stringArray({ maxItems: 16, maxItemLength: 64, itemPattern: SAFE_MARKER }),
      localInstructionFileCandidates: stringArray({ maxItems: 16, maxItemLength: 64, itemPattern: SAFE_MARKER }),
    },
  },
  '@deepseek-ai/dsh-llm-pi-ai': {
    providerRouteField: 'providers',
    fields: {
      providers: {
        '*': {
          displayName: portable('string', { minLength: 1, maxLength: 128 }),
          api: deviceLocal(),
          baseURL: deviceLocal(),
          apiKey: secret(),
          apiKeyEnv: deviceLocal(),
          requestHeaders: secret(),
          headers: secret(),
        },
      },
    },
  },
});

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
 * schema; a field no schema names is always denied.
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
      maxVisitedEntries: options.limits?.maxVisitedEntries ?? 5000,
      maxOmissions: options.limits?.maxOmissions ?? 200,
    },
  });
}

function schemaFields(policy, pluginName) {
  return policy.pluginSchemas?.[pluginName]?.fields;
}

function childSchema(node, segment) {
  if (node === null || typeof node !== 'object') return undefined;
  if (node.portability !== undefined) return undefined;
  if (Object.hasOwn(node, segment)) return node[segment];
  if (Object.hasOwn(node, '*')) return node['*'];
  return undefined;
}

const UNKNOWN_DESCRIPTOR = Object.freeze({ portability: UNKNOWN });
const SECRET_DESCRIPTOR = secret();

/** Classify one dotted configuration path against a plugin schema. */
export function classifyField(policy, pluginName, fieldPath) {
  const segments = Array.isArray(fieldPath) ? fieldPath : String(fieldPath).split('.');
  let node = schemaFields(policy, pluginName);
  if (node === undefined) return UNKNOWN_DESCRIPTOR;
  for (const [index, segment] of segments.entries()) {
    if (isSensitiveFieldName(segment)) return SECRET_DESCRIPTOR;
    node = childSchema(node, segment);
    if (node === undefined) return UNKNOWN_DESCRIPTOR;
    if (typeof node.portability === 'string') {
      return index === segments.length - 1 ? node : UNKNOWN_DESCRIPTOR;
    }
  }
  return typeof node?.portability === 'string' ? node : UNKNOWN_DESCRIPTOR;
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

function validString(value, descriptor) {
  if (typeof value !== 'string') return false;
  if (descriptor.minLength !== undefined && value.length < descriptor.minLength) return false;
  if (descriptor.maxLength !== undefined && value.length > descriptor.maxLength) return false;
  if (descriptor.values !== undefined && !descriptor.values.includes(value)) return false;
  if (descriptor.pattern !== undefined && !descriptor.pattern.test(value)) return false;
  return true;
}

function validUrl(value, descriptor) {
  if (!validString(value, descriptor)) return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.search !== '' || parsed.hash !== '') return false;
  return true;
}

function isExactVersion(value) {
  if (typeof value !== 'string') return false;
  const match = VERSION_SHAPE.exec(value);
  if (match === null) return false;
  for (const component of [match[1], match[2], match[3]]) {
    if (component.length > 1 && component.startsWith('0')) return false;
  }
  if (match[4] !== undefined) {
    for (const identifier of match[4].split('.')) {
      if (identifier.length === 0) return false;
      if (/^\d+$/.test(identifier) && identifier.length > 1 && identifier.startsWith('0')) return false;
    }
  }
  if (match[5] !== undefined) {
    for (const identifier of match[5].split('.')) {
      if (identifier.length === 0) return false;
    }
  }
  return true;
}

export function isPackageName(value) {
  return typeof value === 'string'
    && value.length <= PACKAGE_NAME_MAX_LENGTH
    && PACKAGE_NAME.test(value);
}

function validGitSubdirectory(value) {
  if (typeof value !== 'string' || !GIT_SUBDIRECTORY.test(value)) return false;
  return value.split('/').every((segment) => segment !== '.' && segment !== '..');
}

const GIT_SUBDIRECTORY = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const CANONICAL_GIT_URL = /^https:\/\/[^/?#]+\/[^/?#]+(?:\/[^/?#]+)*(?:\.git)?$/;
const TARBALL_URL_PATH = /\.(?:tgz|tar\.gz)$/i;

/**
 * One value validator used by both capture and projection. Only explicit
 * scalar/list/URL descriptors pass; objects and untyped portable fields fail.
 */
export function validatePortableValue(descriptor, value) {
  if (descriptor === undefined || descriptor === null || descriptor.portability !== PORTABLE) {
    return { ok: false, reason: 'nonportable-field' };
  }
  switch (descriptor.type) {
    case 'boolean':
      return typeof value === 'boolean' ? { ok: true } : { ok: false, reason: 'invalid-value' };
    case 'integer':
      if (!Number.isInteger(value)) return { ok: false, reason: 'invalid-value' };
      if (descriptor.min !== undefined && value < descriptor.min) return { ok: false, reason: 'invalid-value' };
      if (descriptor.max !== undefined && value > descriptor.max) return { ok: false, reason: 'invalid-value' };
      return { ok: true };
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return { ok: false, reason: 'invalid-value' };
      if (descriptor.min !== undefined && value < descriptor.min) return { ok: false, reason: 'invalid-value' };
      if (descriptor.max !== undefined && value > descriptor.max) return { ok: false, reason: 'invalid-value' };
      return { ok: true };
    case 'string':
      return validString(value, descriptor) ? { ok: true } : { ok: false, reason: 'invalid-value' };
    case 'url':
      return validUrl(value, descriptor) ? { ok: true } : { ok: false, reason: 'invalid-value' };
    case 'string[]': {
      if (!Array.isArray(value)) return { ok: false, reason: 'invalid-value' };
      if (descriptor.maxItems !== undefined && value.length > descriptor.maxItems) {
        return { ok: false, reason: 'invalid-value' };
      }
      if (!value.every((entry) => (
        typeof entry === 'string'
        && (descriptor.maxItemLength === undefined || entry.length <= descriptor.maxItemLength)
        && (descriptor.itemPattern === undefined || descriptor.itemPattern.test(entry))
      ))) return { ok: false, reason: 'invalid-value' };
      const total = value.reduce((sum, entry) => sum + entry.length, 0);
      if (descriptor.maxTotalLength !== undefined && total > descriptor.maxTotalLength) {
        return { ok: false, reason: 'invalid-value' };
      }
      return { ok: true };
    }
    case 'integer[]': {
      if (!Array.isArray(value) || !value.every((entry) => Number.isInteger(entry))) {
        return { ok: false, reason: 'invalid-value' };
      }
      if (descriptor.maxItems !== undefined && value.length > descriptor.maxItems) {
        return { ok: false, reason: 'invalid-value' };
      }
      return { ok: true };
    }
    default:
      return { ok: false, reason: 'invalid-value' };
  }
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

function encodeConfigSegment(segment) {
  return segment.replace(/%/g, '%25').replace(/\./g, '%2E');
}

function decodeConfigSegment(segment) {
  let output = '';
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index];
    if (char !== '%') {
      output += char;
      continue;
    }
    const hex = segment.slice(index + 1, index + 3);
    if (hex === '2E' || hex === '2e') {
      output += '.';
      index += 2;
    } else if (hex === '25') {
      output += '%';
      index += 2;
    } else {
      return undefined;
    }
  }
  return output.length === 0 ? undefined : output;
}

/** Encode path segments so dots inside a key never read as separators. */
export function encodeConfigFieldPath(segments) {
  if (!Array.isArray(segments) || segments.length === 0) return undefined;
  return segments.map(encodeConfigSegment).join('.');
}

/** Decode an encoded dotted field path back into exact key segments. */
export function decodeConfigFieldPath(path) {
  if (typeof path !== 'string' || path.length === 0) return undefined;
  const segments = [];
  for (const raw of path.split('.')) {
    const segment = decodeConfigSegment(raw);
    if (segment === undefined || PROTECTED_FIELD_KEYS.has(segment)) return undefined;
    segments.push(segment);
  }
  return segments;
}

const PROTECTED_FIELD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Extract only explicitly portable, typed and valid leaves. Omissions carry
 * paths and reasons, never values.
 */
export function collectPortableConfig({ pluginName, config, policy }) {
  if (!isPlainObject(config)) {
    return { fields: [], omissions: [{ path: '$', reason: 'invalid-config' }] };
  }
  const fieldsSchema = schemaFields(policy, pluginName);
  const fields = [];
  const omissions = [];

  const walk = (value, segments, node) => {
    const path = segments.join('.');
    if (PROTECTED_FIELD_KEYS.has(segments.at(-1))) {
      omissions.push({ path, segments: [...segments], reason: 'protected-field' });
      return;
    }
    if (isDynamicValue(value)) {
      omissions.push({ path, reason: 'dynamic-value' });
      return;
    }
    if (isSensitiveFieldName(segments.at(-1))) {
      omissions.push({ path, reason: 'secret-field' });
      return;
    }
    if (node === undefined) {
      omissions.push({ path, reason: 'unknown-field' });
      return;
    }
    if (typeof node?.portability === 'string') {
      if (node.portability === SECRET) omissions.push({ path, reason: 'secret-field' });
      else if (node.portability === DEVICE_LOCAL) omissions.push({ path, reason: 'device-local-field' });
      else if (node.portability !== PORTABLE) omissions.push({ path, reason: 'unknown-field' });
      else {
        const result = validatePortableValue(node, value);
        if (!result.ok) omissions.push({ path, segments: [...segments], reason: result.reason });
        else fields.push({ path, segments: [...segments], value: cloneJson(value, path) });
      }
      return;
    }
    if (typeof node !== 'object' || node === null) {
      omissions.push({ path, reason: 'unknown-field' });
      return;
    }
    if (!isPlainObject(value)) {
      omissions.push({ path, reason: 'invalid-value' });
      return;
    }
    for (const key of Object.keys(value).sort()) {
      walk(value[key], [...segments, key], childSchema(node, key));
    }
  };

  for (const key of Object.keys(config).sort()) {
    walk(config[key], [key], fieldsSchema === undefined ? undefined : childSchema({ ...fieldsSchema }, key));
  }
  return { fields, omissions };
}

/**
 * Parse a dependency spec into a portable source descriptor. Registry keeps the
 * exact installed version. Git accepts only HTTPS with a full commit and at
 * most one safe `path:` subdirectory. Tarballs require HTTPS and staged
 * content verification. Local paths never serialize their path. Credentials,
 * SSH/SCP, HTTP, queries, fragments and unrecognized specs become blocked
 * local mappings with no raw URL.
 */
export function parsePackageSource({ name, spec, actualName, actualVersion }) {
  if (typeof spec !== 'string' || spec.trim().length === 0) {
    return { source: null, reason: 'invalid-source' };
  }
  const trimmed = spec.trim();
  const resolvedName = actualName ?? name;
  const registry = () => {
    if (!isExactVersion(actualVersion)) {
      return { source: null, reason: 'mutable-version' };
    }
    return {
      source: {
        kind: 'registry',
        name: resolvedName,
        version: actualVersion,
        ...(resolvedName === name ? {} : { alias: name }),
      },
    };
  };

  if (trimmed.startsWith('npm:')) return registry();
  if (/^(file:|link:)/.test(trimmed)) {
    const path = trimmed.replace(/^(file:|link:)/, '');
    if (!path.startsWith('/')) return { source: { kind: 'local' }, reason: 'invalid-path-source' };
    return { source: { kind: 'local' } };
  }
  if (trimmed.startsWith('/')) return { source: { kind: 'local' } };
  if (trimmed.startsWith('.') || trimmed.startsWith('~')) {
    return { source: { kind: 'local' }, reason: 'invalid-path-source' };
  }
  if (/^(git\+ssh:|ssh:|git@)/.test(trimmed)) return { source: { kind: 'local' }, reason: 'auth-bearing-source' };
  if (/^(git:\/\/)/.test(trimmed)) return { source: { kind: 'local' }, reason: 'insecure-source' };
  if (/^(git\+|github:|gitlab:|bitbucket:|gist:)/.test(trimmed)
    || /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(#.*)?$/.test(trimmed)) {
    return parseGitSource(trimmed);
  }
  if (/^https?:\/\//i.test(trimmed)) {
    if (!trimmed.startsWith('https://')) return { source: { kind: 'local' }, reason: 'insecure-source' };
    const rawBase = trimmed.split('#')[0];
    if (/^https:\/\/[^/]*@/.test(rawBase) || rawBase.includes('?')) {
      return { source: { kind: 'local' }, reason: 'auth-bearing-source' };
    }
    let parsed;
    try {
      parsed = new URL(rawBase);
    } catch {
      return { source: { kind: 'local' }, reason: 'unverified-source' };
    }
    if (/\.(tgz|tar\.gz)$/i.test(parsed.pathname)) {
      return {
        source: {
          kind: 'tarball',
          url: rawBase,
          requiresContentVerification: true,
        },
      };
    }
    const repositoryPath = parsed.pathname.replace(/^\/+|\/+$/g, '');
    const segments = repositoryPath.split('/');
    if (!parsed.pathname.endsWith('/') && segments.length === 2
      && segments.every((segment) => segment.length > 0)) {
      return parseGitSource(trimmed);
    }
    if (/^https:\/\/[^?#]*\.git(#.*)?$/i.test(trimmed)) return parseGitSource(trimmed);
    return { source: { kind: 'local' }, reason: 'unverified-source' };
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)) {
    return { source: { kind: 'local' }, reason: 'unverified-source' };
  }
  return registry();
}

function parseGitSource(rawSpec) {
  const hashIndex = rawSpec.lastIndexOf('#');
  const base = hashIndex === -1 ? rawSpec : rawSpec.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? '' : rawSpec.slice(hashIndex + 1);
  if (/^(git\+ssh:|ssh:|git@)/.test(base)) return { source: { kind: 'local' }, reason: 'auth-bearing-source' };
  if (base.startsWith('git://') || base.startsWith('http://') || base.startsWith('git+http://')) {
    return { source: { kind: 'local' }, reason: 'insecure-source' };
  }
  if (/^https:\/\/[^/]*@/.test(base)) return { source: { kind: 'local' }, reason: 'auth-bearing-source' };
  const parameters = fragment.length === 0 ? [] : fragment.split('&');
  const commits = parameters.filter((part) => /^[0-9a-f]{40}$/i.test(part));
  const paths = parameters.filter((part) => part.startsWith('path:'));
  const others = parameters.filter((part) => !/^[0-9a-f]{40}$/i.test(part) && !part.startsWith('path:'));
  if (commits.length !== 1 || paths.length > 1 || others.length > 0) {
    return { source: { kind: 'local' }, reason: 'mutable-source' };
  }
  let subdirectory;
  if (paths.length === 1) {
    subdirectory = paths[0].slice('path:'.length).replace(/^\/+|\/+$/g, '');
    if (!validGitSubdirectory(subdirectory)) {
      return { source: { kind: 'local' }, reason: 'invalid-source' };
    }
  }
  let url;
  if (base.startsWith('github:')) url = `https://github.com/${base.slice('github:'.length)}.git`;
  else if (base.startsWith('gitlab:')) url = `https://gitlab.com/${base.slice('gitlab:'.length)}.git`;
  else if (base.startsWith('bitbucket:')) url = `https://bitbucket.org/${base.slice('bitbucket:'.length)}.git`;
  else if (base.startsWith('gist:')) url = `https://gist.github.com/${base.slice('gist:'.length)}.git`;
  else if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(base)) url = `https://github.com/${base}.git`;
  else url = base.startsWith('git+') ? base.slice(4) : base;
  if (!/^https:\/\//i.test(url) || /^https:\/\/[^/]*@/.test(url)) {
    return { source: { kind: 'local' }, reason: 'auth-bearing-source' };
  }
  return {
    source: {
      kind: 'git',
      url,
      commit: commits[0],
      ...(subdirectory === undefined ? {} : { subdirectory }),
    },
  };
}

function urlValidationReason(url) {
  if (typeof url !== 'string' || url !== url.trim() || /[\u0000-\u0020\u007f]/.test(url)) return 'invalid-source';
  if (url.startsWith('http://')) return 'insecure-source';
  if (!url.startsWith('https://')) return 'invalid-source';
  const hashIndex = url.indexOf('#');
  if (hashIndex !== -1) return url.slice(hashIndex + 1).length === 0 ? 'invalid-source' : 'auth-bearing-source';
  const queryIndex = url.indexOf('?');
  if (queryIndex !== -1) return url.slice(queryIndex + 1).length === 0 ? 'invalid-source' : 'auth-bearing-source';
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return 'invalid-source';
  }
  if (parsed.protocol !== 'https:') return 'insecure-source';
  if (parsed.username !== '' || parsed.password !== '') return 'auth-bearing-source';
  if (parsed.search !== '' || parsed.hash !== '') return 'auth-bearing-source';
  return undefined;
}

/**
 * Validate a source descriptor in both directions: capture loaded it and
 * projection must re-check it before any install. Name/version agreement and
 * staged fingerprint are required for every installable kind.
 */
export function validatePackageSource({ name, version, source, contentFingerprint, alias }) {
  if (typeof name !== 'string' || name.length === 0) return { ok: false, reason: 'missing-name' };
  if (typeof version !== 'string' || version.length === 0) return { ok: false, reason: 'missing-version' };
  if (!isExactVersion(version)) return { ok: false, reason: 'mutable-version' };
  if (typeof contentFingerprint !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(contentFingerprint)) {
    return { ok: false, reason: 'missing-content-fingerprint' };
  }
  if (alias !== undefined && !isPackageName(alias)) return { ok: false, reason: 'invalid-alias' };
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    return { ok: false, reason: 'unsupported-source' };
  }
  if (source.alias !== undefined) {
    if (typeof source.alias !== 'string' || !isPackageName(source.alias)) {
      return { ok: false, reason: 'invalid-alias' };
    }
    if (source.alias !== alias) return { ok: false, reason: 'source-alias-mismatch' };
  }
  if (source.kind === 'local'
    && (Object.hasOwn(source, 'path') || Object.hasOwn(source, 'url') || Object.hasOwn(source, 'location'))) {
    return { ok: false, reason: 'local-source-has-path' };
  }
  const allowedFields = {
    registry: ['kind', 'name', 'version', 'alias'],
    git: ['kind', 'url', 'commit', 'subdirectory', 'alias'],
    tarball: ['kind', 'url', 'requiresContentVerification', 'alias'],
    local: ['kind', 'alias'],
    'built-in': [],
  };
  const allowed = Object.hasOwn(allowedFields, source.kind) ? allowedFields[source.kind] : undefined;
  if (allowed === undefined) return { ok: false, reason: 'unsupported-source' };
  if (Object.keys(source).some((key) => !allowed.includes(key))) {
    return { ok: false, reason: 'unexpected-source-field' };
  }
  switch (source.kind) {
    case 'built-in':
      return { ok: false, reason: 'built-in-not-portable' };
    case 'registry':
      if (!isPackageName(source.name)) {
        return { ok: false, reason: 'missing-source-name' };
      }
      if (source.name !== name) return { ok: false, reason: 'source-name-mismatch' };
      if (source.alias !== undefined) {
        if (typeof source.alias !== 'string' || !isPackageName(source.alias)) {
          return { ok: false, reason: 'invalid-alias' };
        }
        if (source.alias !== alias) return { ok: false, reason: 'source-alias-mismatch' };
      } else if (typeof alias === 'string' && alias !== name) {
        return { ok: false, reason: 'source-alias-mismatch' };
      }
      if (!isExactVersion(source.version)) {
        return { ok: false, reason: 'mutable-version' };
      }
      if (source.version !== version) return { ok: false, reason: 'source-version-mismatch' };
      return { ok: true };
    case 'git': {
      const urlReason = typeof source.url === 'string' ? urlValidationReason(source.url) : 'invalid-source';
      if (urlReason !== undefined) return { ok: false, reason: urlReason };
      if (typeof source.url !== 'string' || !CANONICAL_GIT_URL.test(source.url)) {
        return { ok: false, reason: 'invalid-source' };
      }
      if (typeof source.commit !== 'string' || !/^[0-9a-f]{40}$/i.test(source.commit)) {
        return { ok: false, reason: 'mutable-source' };
      }
      if (source.subdirectory !== undefined && !validGitSubdirectory(source.subdirectory)) {
        return { ok: false, reason: 'invalid-source' };
      }
      return { ok: true };
    }
    case 'tarball': {
      const urlReason = typeof source.url === 'string' ? urlValidationReason(source.url) : 'invalid-source';
      if (urlReason !== undefined) return { ok: false, reason: urlReason };
      let tarballUrl;
      try {
        tarballUrl = new URL(source.url);
      } catch {
        return { ok: false, reason: 'invalid-source' };
      }
      if (!TARBALL_URL_PATH.test(tarballUrl.pathname)) return { ok: false, reason: 'invalid-source' };
      if (source.requiresContentVerification !== true) return { ok: false, reason: 'unverified-source' };
      return { ok: true };
    }
    case 'local':
      if (Object.hasOwn(source, 'path') || Object.hasOwn(source, 'url') || Object.hasOwn(source, 'location')) {
        return { ok: false, reason: 'local-source-has-path' };
      }
      return { ok: true };
    default:
      return { ok: false, reason: 'unsupported-source' };
  }
}

/** Keep only reviewed descriptor fields so trusted metadata cannot smuggle paths or extra state. */
export function sanitizePackageSource(source) {
  switch (source?.kind) {
    case 'registry':
      return {
        kind: 'registry',
        name: source.name,
        version: source.version,
        ...(typeof source.alias === 'string' ? { alias: source.alias } : {}),
      };
    case 'git':
      return {
        kind: 'git',
        url: source.url,
        commit: source.commit,
        ...(typeof source.subdirectory === 'string' ? { subdirectory: source.subdirectory } : {}),
        ...(typeof source.alias === 'string' ? { alias: source.alias } : {}),
      };
    case 'tarball':
      return {
        kind: 'tarball',
        url: source.url,
        requiresContentVerification: true,
        ...(typeof source.alias === 'string' ? { alias: source.alias } : {}),
      };
    case 'local':
      return { kind: 'local', ...(typeof source.alias === 'string' ? { alias: source.alias } : {}) };
    default:
      return null;
  }
}
