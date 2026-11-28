import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { itemFingerprint, sha256Digest, snapshotEntries } from '../../src/snapshot/index.mjs';
import { packSnapshot } from '../../src/vault/index.mjs';
import { createLocalBackupService, versionFileName } from '../../src/backup/index.mjs';

export const PASSPHRASE = 'm11 independent backup passphrase 7c1d';
export const DSH_VERSION = '0.2.2-rc.5';

/** Synthetic values only; none of these may ever reach an archive or export. */
export const CANARY = Object.freeze({
  apiKey: 'M11-CANARY-APIKEY-a3f19c',
  login: 'M11-CANARY-LOGIN-user',
  deviceProfile: 'M11-CANARY-DEVICE-PROFILE-c4b2',
  credential: 'M11-CANARY-CREDENTIAL-9e77',
});

export async function makeTemp(t, label = 'backup') {
  const dir = await realpath(await mkdtemp(join(tmpdir(), `dshsync-${label}-`)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export async function writeText(path, text, mode) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text, mode === undefined ? undefined : { mode });
}

export async function writeBytes(path, bytes, mode) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes, mode === undefined ? undefined : { mode });
}

export async function writeJson(path, value, mode) {
  await writeText(path, `${JSON.stringify(value, null, 2)}\n`, mode);
}

function addFile(blobs, items, { category, root, path, text, mode }) {
  const bytes = Buffer.from(text, 'utf8');
  const contentDigest = sha256Digest(bytes);
  const value = { root, path, mode, contentDigest };
  const key = `file:${category}/${root}/${path}`;
  items.push({
    key,
    kind: 'file',
    category,
    value,
    fingerprint: itemFingerprint('file', value),
    ref: `blob:${contentDigest}`,
  });
  blobs.set(contentDigest, bytes);
}

/**
 * Minimal valid M4 snapshot: one user-global AGENTS.md plus optional flat
 * skill files. Uses the same schema, item shapes and blobs Map that
 * `captureSnapshot` returns and `snapshotEntries` accepts.
 */
export function makeSnapshot(options = {}) {
  const {
    dshVersion = DSH_VERSION,
    agentsText = '# Agents\n\nPortable instructions only.\n',
    skills = [],
  } = options;
  const blobs = new Map();
  const items = [];
  if (agentsText !== null) {
    addFile(blobs, items, {
      category: 'instruction',
      root: 'agents-home',
      path: 'AGENTS.md',
      text: agentsText,
      mode: 0o644,
    });
  }
  for (const skill of skills) {
    addFile(blobs, items, {
      category: 'skill',
      root: skill.root ?? 'agents-home',
      path: skill.path,
      text: skill.text,
      mode: skill.mode ?? 0o644,
    });
  }
  items.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  return {
    schema: 'dshsync/snapshot@1',
    source: { kind: 'dsh-desktop', dshVersion, os: 'darwin', profile: 'desktop' },
    items,
    omissions: [],
    blobs,
    stats: {
      itemCount: items.length,
      fileCount: items.filter((item) => item.kind === 'file').length,
      totalFileBytes: [...blobs.values()].reduce((total, bytes) => total + bytes.length, 0),
      omissionCount: 0,
    },
  };
}

export function entryText(entry) {
  return Buffer.from(entry.data).toString('utf8');
}

export function scanEntries(entries, needles) {
  const hits = [];
  for (const entry of entries) {
    const text = entryText(entry);
    for (const needle of needles) {
      if (text.includes(needle)) hits.push({ path: entry.path, needle });
    }
  }
  return hits;
}

export function scanLatin1(buffer, needles) {
  const text = Buffer.from(buffer).toString('latin1');
  return needles.filter((needle) => text.includes(needle));
}

export async function snapshotTree(root, files) {
  const result = {};
  for (const [path, text] of Object.entries(files)) {
    result[path] = text;
    await writeText(join(root, path), text);
  }
  return result;
}

export async function makeCaptureProfile(t, label = 'capture') {
  const home = await makeTemp(t, label);
  const dshHome = join(home, 'dsh');
  const agentsHome = join(home, 'agents');
  const profileDir = join(dshHome, 'profiles', 'desktop');
  await mkdir(profileDir, { recursive: true });
  await mkdir(agentsHome, { recursive: true });
  await writeJson(join(profileDir, 'package.json'), {
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: [] } },
  });
  const setAgents = async (text) => {
    await writeText(join(agentsHome, 'AGENTS.md'), text);
  };
  await setAgents('# Agents\n\nPortable test instructions.\n');
  return {
    home,
    dshHome,
    agentsHome,
    profileDir,
    setAgents,
    captureOptions: {
      profileDir,
      dshHome,
      agentsHome,
      hostCwd: home,
      hostHome: home,
    },
  };
}

export async function makeBackupService(t, options = {}) {
  const root = await makeTemp(t, 'service');
  const directory = join(root, 'dedicated backups');
  await mkdir(directory);
  const clock = { current: options.start ?? Date.parse('2026-11-28T06:00:00Z') };
  const service = await createLocalBackupService({
    directory,
    passphrase: options.passphrase ?? PASSPHRASE,
    dshVersion: options.dshVersion ?? DSH_VERSION,
    settings: options.settings,
    now: () => new Date(clock.current),
    lockWaitMs: options.lockWaitMs,
    classificationLimit: options.classificationLimit,
    syncDirectory: options.syncDirectory,
  });
  return { root, directory, clock, service };
}

export async function installArchive(directory, {
  snapshot,
  passphrase = PASSPHRASE,
  createdAt = new Date('2026-11-28T05:00:00Z'),
  sequence = 1,
}) {
  const bytes = packSnapshot(snapshotEntries(snapshot), passphrase);
  const digest8 = createHash('sha256').update(bytes).digest('hex').slice(0, 8);
  const id = versionFileName({ createdAt, sequence, digest8 });
  const path = join(directory, id);
  await writeBytes(path, bytes, 0o600);
  return { id, path, bytes, digest8 };
}
