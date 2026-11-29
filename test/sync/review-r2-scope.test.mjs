import test from 'node:test';
import assert from 'node:assert/strict';
import { loadUpstream, upstreamSkipReason } from './helpers/availability.mjs';

const upstream = await loadUpstream();
const SKIP = upstream ? false : upstreamSkipReason;
const { pluginItem, orderItem, settingItem, fileItem } = upstream?.items ?? {};
const {
  DEVICE_A, DEVICE_B, setupWorld,
} = upstream?.world ?? {};

const COLOR = 'plugin-config:row-1#alpha#color';

function seed(world) {
  const file = fileItem('instruction', 'agents-home', 'AGENTS.md', 'v1\n');
  for (const item of [pluginItem('alpha', '1.0.0'), orderItem('order:bundles', ['alpha']), settingItem(COLOR, 'blue'), file.item]) {
    world.desktops[DEVICE_A].setItem(item, item.kind === 'file' ? file.blob : undefined);
  }
}

async function bootstrap(world) {
  seed(world);
  await world.engines[DEVICE_A].configure({ mode: 'bidirectional' });
  await world.engines[DEVICE_A].syncNow({ seed: true });
  const preview = await world.engines[DEVICE_B].preview({});
  await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision, confirmFirstPull: true });
}

test('an empty category scope stays empty and never reports a category rejoin', { skip: SKIP }, async (t) => {
  const world = await setupWorld(t);
  await bootstrap(world);
  await world.engines[DEVICE_B].configure({ categories: [] });
  const preview = await world.engines[DEVICE_B].preview({});
  assert.ok(['ready', 'noop'].includes(preview.status), JSON.stringify(preview));
  assert.equal((preview.confirmation?.reasons ?? []).includes('category-rejoin'), false, JSON.stringify(preview.confirmation));
  const applied = await world.engines[DEVICE_B].apply({ revision: preview.observation.planRevision });
  assert.ok(['applied', 'noop'].includes(applied.status), JSON.stringify(applied));
  const state = await world.stateOf(DEVICE_B);
  const bases = state.categoryBases;
  if (bases !== null && bases !== undefined) {
    const values = Object.values(bases);
    assert.equal(values.some((value) => value === null), false, 'an empty scope must not record a null category base');
    assert.equal(values.length, 0, 'an empty scope must not record any category base');
  }
});
