import { itemFingerprint, sha256Digest } from '../../../src/snapshot/index.mjs';

export function pluginItem(name, version, options = {}) {
  const value = {
    name,
    version,
    source: options.source ?? { kind: 'registry', spec: `npm:${name}@${version}` },
    contentFingerprint: options.contentFingerprint ?? sha256Digest(`${name}@${version}`),
  };
  return {
    key: `plugin:${name}`,
    kind: 'plugin',
    category: 'plugin',
    value,
    fingerprint: itemFingerprint('plugin', value),
  };
}

export function settingItem(key, value, category = 'plugin') {
  return {
    key,
    kind: 'setting',
    category,
    value,
    fingerprint: itemFingerprint('setting', value),
  };
}

export function orderItem(key, value) {
  return {
    key,
    kind: 'order',
    category: 'plugin',
    value,
    fingerprint: itemFingerprint('order', value),
  };
}

export function fileItem(category, root, path, content, mode = 0o644) {
  const bytes = Buffer.from(content);
  const contentDigest = sha256Digest(bytes);
  const value = { root, path, contentDigest, mode };
  return {
    item: {
      key: `file:${category}/${root}/${path}`,
      kind: 'file',
      category,
      value,
      fingerprint: itemFingerprint('file', value),
      ref: `blob:${contentDigest}`,
    },
    blob: bytes,
  };
}
