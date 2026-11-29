import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createFileStateStore, createInitialState, createMemoryStateStore, normalizeState, StateError,
} from '../../src/sync/state.mjs';

test('corrupted durable state is refused instead of treated as fresh', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'm6-state-'));
  await writeFile(join(dir, 'coordinator.json'), '{not-json');
  const store = await createFileStateStore({ directory: dir });
  await assert.rejects(store.read(), (error) => error instanceof StateError && error.code === 'STATE_CORRUPTED');
});

test('malformed operation write-ahead records fail closed', () => {
  const state = createInitialState({ deviceId: 'device-a' });
  state.operation = { id: 'op-1', phase: 'not-a-phase' };
  assert.throws(() => normalizeState(state), (error) => error instanceof StateError && error.code === 'OPERATION_WAL_INVALID');
});

test('valid durable state and operation roundtrip', async () => {
  const memory = createMemoryStateStore(createInitialState({ deviceId: 'device-a' }));
  const state = await memory.read();
  state.operation = {
    id: 'op-1', kind: 'apply', phase: 'remote-pending', planRevision: 'sha256:p', vaultId: 'vault-a', deviceId: 'device-a',
    localActions: [], undo: null, reason: null, transaction: null,
    target: { revisionId: 'a'.repeat(64) }, committed: null,
    remoteBefore: { generation: null, revision: null, validator: null, peerFingerprint: null },
  };
  await memory.write(state);
  const read = await memory.read();
  assert.equal(read.operation.phase, 'remote-pending');
});
