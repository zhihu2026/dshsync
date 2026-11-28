import test from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { createTransaction, makeFixture, makeLiveHost } from '../desktop/helpers.mjs';
import { captureSnapshot, itemFingerprint } from '../../src/snapshot/index.mjs';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import { setupWorld, DEVICE_A as A, DEVICE_B as B } from './helpers/world.mjs';

const version = '0.2.2-rc.5';
const oldVersion = '0.2.1-rc.4';
const name = '@deepseek-ai/dsh-skill-filesystem';

test('a source migration is refused by the real M5 check before the remote publish', async (t) => {
  const fixture = await makeFixture({ packages: { [name]: { name, version, bundle: true } } });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const roots = { 'dsh-home': fixture.dshHome, 'agents-home': fixture.agentsHome };
  const host = makeLiveHost(fixture, { hmr: false });
  const capture = async () => {
    const inventory = await host.inventory();
    return captureSnapshot({
      profileDir: fixture.profileDir,
      dshHome: fixture.dshHome,
      agentsHome: fixture.agentsHome,
      dshVersion: version,
      inventory: { ...inventory, plugins: [], rows: [], bundleOrder: [], rowOrder: [] },
      pluginConfigs: [],
    });
  };
  const target = async () => ({ roots, installed: (await host.inventory()).plugins, rows: [], localMappings: [], bundleOrder: [] });
  const tx = await createTransaction(fixture, { host });
  const m4 = await import('../../src/snapshot/index.mjs');
  const port = buildDesktopPort({ profileDir: fixture.profileDir, dshVersion: version, captureSnapshot: capture, projectSnapshot: m4.projectSnapshot, transaction: tx, target });
  const w = await setupWorld(t, { desktopB: port });
  await w.engines[B].configure({ mode: 'bidirectional' });
  const local = await port.capture();
  const value = { name, slot: name, version, source: { kind: 'registry', name, version }, contentFingerprint: await fixture.packageFingerprint(name, version) };
  const plugin = { key: `plugin:${name}`, kind: 'plugin', category: 'plugin', value, fingerprint: itemFingerprint('plugin', value) };
  const setting = {
    key: 'plugin-config:portable-row#@deepseek-ai/dsh-skill-filesystem#watch',
    kind: 'setting',
    category: 'plugin',
    value: true,
    fingerprint: itemFingerprint('setting', true),
  };
  await w.publishDirect({
    items: [...local.items, plugin, setting],
    blobs: local.blobs,
    source: { kind: 'dsh-desktop', dshVersion: oldVersion, os: 'test', profile: 'seed' },
  });
  const preview = await w.engines[B].preview({});
  assert.equal(preview.status, 'ready', JSON.stringify(preview));
  assert.ok(preview.migration, 'the preview must report a source migration');
  const headBefore = (await w.stores[A].readHead()).head.revision;
  const applied = await w.engines[B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
  assert.equal(applied.status, 'blocked', JSON.stringify(applied));
  assert.equal(applied.code, 'live-hmr-required', JSON.stringify(applied));
  assert.equal((await w.stores[A].readHead()).head.revision, headBefore, 'a refused local effect must not publish');
});
