import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { captureSnapshot, createPortablePolicy, projectSnapshot, snapshotEntries } from '../../src/snapshot/index.mjs';
import { buildDesktopPort } from '../../src/sync/desktop-port.mjs';
import { byKey, makeProfile, writeText } from '../snapshot/helpers.mjs';

const name = '@acme/reporting';
const slot = '@acme/reporting-alias';
const localSlot = '@acme/reporting-local';
const dshVersion = '0.2.2-rc.5';

test('Desktop capture supplies actual M4 explicit exclusion identities only to the local ledger', async (t) => {
  const profile = await makeProfile(t, { plugins: [{ name: slot, manifestName: name, version: '1.0.0', spec: `npm:${name}@1.0.0` }] });
  const credentialFile = join(profile.dshHome, 'skills', 'sample', 'credentials.json');
  const credentialFieldPath = join(profile.home, 'fixture', 'token');
  await writeText(join(profile.dshHome, 'skills', 'sample', 'SKILL.md'), '# Sample');
  await writeText(credentialFile, 'fixture private data');
  const inventory = {
    dshVersion,
    plugins: [{ slot, name, patchId: 'active', enabled: true, version: '1.0.0',
      source: { kind: 'registry', alias: slot, name, version: '1.0.0' } }],
    rows: [
      { id: 'active', entryId: 'loader-active', slot, name, managed: true, disabled: false },
      { id: 'local-instance', entryId: 'loader-local-fixture', slot: localSlot, name, managed: true, disabled: false },
    ],
    bundleOrder: [slot],
    rowOrder: ['active'],
  };
  const capture = {
    ...profile,
    inventory,
    excludePackages: [localSlot],
    pluginConfigs: [
      { id: 'active', name, slot, config: {
        credentialFile, privateText: 'fixture-private-value', [credentialFieldPath]: 'fixture-private-value', enabledFlag: true,
      } },
      { id: 'local-instance', name, slot: localSlot, config: {} },
    ],
  };
  const policy = createPortablePolicy({ pluginSchemas: { [name]: { fields: {
    credentialFile: { portability: 'device-local' },
    privateText: { portability: 'secret' },
    enabledFlag: { portability: 'portable', type: 'boolean' },
  } } } });
  const port = buildDesktopPort({
    captureSnapshot, projectSnapshot, transaction: { apply() {} }, profileDir: profile.profileDir,
    dshVersion, policy, capture,
  });
  const local = await port.capture();
  assert.equal(byKey(local.items, `plugin-config:active#${name}#enabledFlag`)?.value, true);
  assert.ok(local.omissions.some(omission => omission.reason === 'row-excluded' && omission.rowId === null));
  assert.ok(local.omissions.some(omission => omission.reason === 'device-local-field' && omission.field === null));

  assert.ok(Array.isArray(local.replicaOmissions), 'the ledger should receive explicit local omissions');
  const identities = local.replicaOmissions.map(({ reason, scope, slot, rowId, field }) => [reason, scope, slot, rowId ?? field]);
  assert.deepEqual(identities.sort(), [
    ['device-local-field', name, slot, 'credentialFile'],
    ['row-excluded', name, localSlot, 'local-instance'],
    ['secret-field', name, slot, 'privateText'],
  ]);
  const encoded = JSON.stringify(local.replicaOmissions);
  for (const privateData of [credentialFile, credentialFieldPath, 'credentials.json', 'fixture-private-value', 'loader-local-fixture']) {
    assert.equal(encoded.includes(privateData), false);
  }
  assert.equal(Object.hasOwn(local.snapshot, 'replicaOmissions'), false);
  assert.equal(snapshotEntries(local.snapshot).some(entry => entry.data.includes('replicaOmissions')), false);
});
