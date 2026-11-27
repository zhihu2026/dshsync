import { relative, sep } from 'node:path';

export const EXCLUDED_DIRECTORIES = new Set([
  'node_modules', '.git', '.ssh', '.aws', '.gnupg', '.docker', '.kube', '.hg', '.svn',
]);

export const EXCLUDED_FILES = new Set(['.DS_Store']);

const CREDENTIAL_BASENAMES = new Set([
  '.netrc', '.npmrc', '.pypirc', '.git-credentials', '.htpasswd', '.dockercfg',
  'auth.json', 'credentials.json', 'secrets.json', 'cookies.json', 'login.json',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_rsa.pub', 'id_ed25519.pub',
]);

/** Whether a basename is a known credential store and must stay device-local. */
export function isCredentialFile(name) {
  const lower = name.toLowerCase();
  if (lower.startsWith('.env')) return true;
  if (CREDENTIAL_BASENAMES.has(lower)) return true;
  if (/\.(pem|key|p12|pfx|kdbx|jks|ppk)$/i.test(lower)) return true;
  if (/(^|\.)(credentials|secrets|cookies|auth)\.(json|yml|yaml|toml|ini)$/i.test(lower)) return true;
  return false;
}

export function isExcludedDirectory(name) {
  return EXCLUDED_DIRECTORIES.has(name.toLowerCase());
}

const CREDENTIAL_DIRECTORY_NAMES = new Set([
  'credentials', 'secrets', 'cookies', 'auth', 'keys', 'private-keys', '.credentials',
  '.secrets', '.cookies', '.auth', '.keys', '.private', '.password-store',
]);

export function isCredentialDirectory(name) {
  return CREDENTIAL_DIRECTORY_NAMES.has(name.toLowerCase());
}

const PROTECTED_DIRECTORY_NAMES = new Set([
  '.ssh', '.aws', '.gnupg', '.docker', '.kube', '.hg', '.svn',
]);

export function isProtectedDirectory(name) {
  return PROTECTED_DIRECTORY_NAMES.has(name.toLowerCase());
}

/** Classify a logical path's credential component for an omission reason. */
export function credentialPathReason(logicalPath) {
  if (typeof logicalPath !== 'string') return undefined;
  const segments = logicalPath.split('/');
  for (const [index, segment] of segments.entries()) {
    const final = index === segments.length - 1;
    if (isCredentialFile(segment)) return final ? 'credential-file' : 'credential-ancestry';
    if (isCredentialDirectory(segment) || isExcludedDirectory(segment)) return 'credential-ancestry';
  }
  return undefined;
}

/** Whether any logical component names a credential store or excluded directory. */
export function hasCredentialComponent(logicalPath) {
  return credentialPathReason(logicalPath) !== undefined;
}

/** Whether `candidate` is `root` or lies below it, without resolving file contents. */
export function isWithin(root, candidate) {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../'));
}
