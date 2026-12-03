import test from 'node:test';
import assert from 'node:assert/strict';
import { itemFingerprint, sha256Digest } from '../../src/snapshot/canonical.mjs';
import { snapshotEntries, snapshotFromEntries } from '../../src/snapshot/archive.mjs';
import {
  captureReplica,
  emptyReplica,
  materializeReplica,
  mergeReplicas,
  validateReplica,
} from '../../src/plan/replica.mjs';

const categories = ['instruction', 'plugin', 'skill'];
const plugin = '@acme/tool';
const rowId = 'configured#1';
const markerPath = 'alpha/SKILL.md';

function item(key, kind, category, value) {
  return { key, kind, category, value, fingerprint: itemFingerprint(kind, value) };
}

function file(text, { category = 'instruction', root = 'dsh-home', path = 'AGENTS.md', mode = 0o644 } = {}) {
  const bytes = Buffer.from(text);
  const contentDigest = sha256Digest(bytes);
  return {
    ...item(`file:${category}/${root}/${path}`, 'file', category, { root, path, mode, contentDigest }),
    ref: `blob:${contentDigest}`,
    bytes,
  };
}

function skill(path, text, extra) {
  return file(text, { category: 'skill', path, ...extra });
}

function pkg(slot = plugin, version = '1.0.0') {
  return item(`plugin:${slot}`, 'plugin', 'plugin', {
    name: plugin,
    slot,
    version,
    source: { kind: 'registry', name: plugin, version, ...(slot === plugin ? {} : { alias: slot }) },
    contentFingerprint: sha256Digest(`${slot}@${version}`),
  });
}

function row(id = rowId, { name = plugin, disabled = false, slot } = {}) {
  return item(`plugin-row:${encodeURIComponent(id)}#${name}`, 'setting', 'plugin', {
    name, disabled, ...(slot === undefined ? {} : { slot }),
  });
}

function config(path, value, id = rowId, name = plugin) {
  return item(`plugin-config:${encodeURIComponent(id)}#${name}#${path}`, 'setting', 'plugin', value);
}

function order(values, type = 'rows') {
  return item(`order:${type}`, 'order', 'plugin', values);
}

function capture(deviceId, entries, { base = emptyReplica(), editTimes, previous, omissions, scope = categories } = {}) {
  return captureReplica({
    base,
    previous,
    deviceId,
    editTimes,
    categories: scope,
    omissions,
    items: entries.map(({ bytes, ...entry }) => entry),
    blobs: new Map(entries.filter((entry) => entry.bytes).map((entry) => [entry.value.contentDigest, entry.bytes])),
  });
}

function values(replica) {
  return Object.fromEntries(materializeReplica(replica).items.map(({ key, value }) => [key, value]));
}

function text(replica, entry) {
  const { items, blobs } = materializeReplica(replica);
  const found = items.find(({ key }) => key === entry.key);
  return found && blobs.get(found.value.contentDigest).toString();
}

function editTime(entry, time) {
  return { [entry.key]: time };
}

test('an empty baseline produces a standalone JSON ledger with verified M4 file bytes and modes', async () => {
  const instruction = file('instruction');
  const marker = skill(markerPath, 'marker');
  const script = skill('alpha/bin/run.sh', 'run', { mode: 0o755 });
  const base = capture('seed', [script, marker, instruction]);
  const restored = JSON.parse(JSON.stringify(base));
  assert.equal(restored.formatVersion, 2);
  assert.doesNotThrow(() => validateReplica(restored));
  const projected = materializeReplica(restored);
  assert.deepEqual(projected.items.map(({ key }) => key), [instruction.key, marker.key, script.key]);
  const entries = snapshotEntries({ source: { kind: 'dshsync' }, ...projected });
  const decoded = await snapshotFromEntries(entries);
  assert.equal(decoded.items.find(({ key }) => key === script.key).value.mode, 0o755);
  assert.equal(decoded.blobs.get(script.value.contentDigest).toString(), 'run');
  assert.deepEqual(mergeReplicas(restored, emptyReplica()), restored);
});

test('causal edits dominate the time of the predecessor and independent configuration fields both survive', () => {
  const packageItem = pkg();
  const rowItem = row();
  const x = config('nested.x', 1);
  const y = config('nested.y', 2);
  const initial = [packageItem, rowItem, x, y];
  const base = capture('seed', initial, { editTimes: editTime(x, 900) });
  const a = capture('a', [packageItem, rowItem, config('nested.x', 3), y], { base, editTimes: editTime(x, 100) });
  const b = capture('b', [packageItem, rowItem, x, config('nested.y', 4)], { base });
  const merged = values(mergeReplicas(a, b));
  assert.equal(merged[x.key], 3);
  assert.equal(merged[y.key], 4);
});

test('three-way merges keep timed candidates through an unknown time and use one fallback for the whole frontier', () => {
  const original = file('base');
  const base = capture('seed', [original]);
  const a = capture('a', [file('later edit')], { base, editTimes: editTime(original, 900) });
  const b = capture('z', [file('earlier edit')], { base, editTimes: editTime(original, 400) });
  const c = capture('m', [file('time unknown')], { base });
  assert.equal(text(mergeReplicas(a, b), original), 'later edit');
  const expected = mergeReplicas(mergeReplicas(a, b), c);
  assert.equal(text(expected, original), 'earlier edit');
  for (const [left, middle, right] of [[a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]]) {
    assert.equal(JSON.stringify(mergeReplicas(left, mergeReplicas(middle, right))), JSON.stringify(expected));
  }
  assert.deepEqual(mergeReplicas(expected, expected), expected);
  const cAgain = capture('m', [file('known again')], { base: c, editTimes: editTime(original, 500) });
  assert.equal(text(mergeReplicas(JSON.parse(JSON.stringify(expected)), cAgain), original), 'later edit');
});

test('equal edit times use the persistent sequence and device identity', () => {
  const original = file('base');
  const base = capture('seed', [original]);
  const a = capture('a', [file('device a')], { base, editTimes: editTime(original, 400) });
  const z = capture('z', [file('device z')], { base, editTimes: editTime(original, 400) });
  assert.equal(text(mergeReplicas(a, z), original), 'device z');
  const nextA = capture('a', [file('a edited twice')], { base, previous: a, editTimes: editTime(original, 400) });
  assert.equal(text(mergeReplicas(nextA, z), original), 'a edited twice');
});

test('a backwards timestamp falls back to the logical order of concurrent edits', () => {
  const original = file('base');
  const base = capture('seed', [original], { editTimes: editTime(original, 700) });
  const a = capture('a', [file('clock advanced')], { base, editTimes: editTime(original, 900) });
  const z = capture('z', [file('clock regressed')], { base, editTimes: editTime(original, 500) });
  assert.equal(text(mergeReplicas(a, z), original), 'clock regressed');
});

test('an unchanged pending write retains its identity and an observed revert is still a write', () => {
  const original = file('base');
  const change = file('intermediate');
  const separate = file('second root', { root: 'agents-home' });
  const base = capture('seed', [original]);
  const pending = capture('z', [change], { base, editTimes: editTime(change, 100) });
  const retry = capture('z', [change], { base, previous: JSON.parse(JSON.stringify(pending)), editTimes: editTime(change, 900) });
  assert.equal(JSON.stringify(retry), JSON.stringify(pending));
  const second = capture('z', [separate, change], { base, previous: pending });
  assert.doesNotThrow(() => mergeReplicas(second, pending));
  const revert = capture('z', [separate, original], { base, previous: second, editTimes: editTime(original, 550) });
  const other = capture('a', [file('concurrent edit')], { base, editTimes: editTime(original, 300) });
  const merged = mergeReplicas(revert, other);
  assert.equal(text(merged, original), 'base');
  assert.equal(text(merged, separate), 'second root');
  assert.equal(text(mergeReplicas(merged, pending), original), 'base');
});

test('a parent skill deletion removes a later old-generation script and a rebuild survives stale deletes', () => {
  const marker = skill(markerPath, 'original marker');
  const sibling = skill(markerPath, 'separate root', { root: 'agents-home' });
  const script = skill('alpha/start.sh', 'original script');
  const newScript = skill('alpha/new.sh', 'offline addition');
  const base = capture('seed', [marker, script, sibling]);
  const deleted = capture('a', [sibling], { base });
  const staleDelete = capture('c', [sibling], { base });
  const offline = capture('b', [marker, skill('alpha/start.sh', 'offline script edit'), newScript, sibling], { base });
  const merged = mergeReplicas(deleted, offline);
  assert.deepEqual(Object.keys(values(merged)), [sibling.key]);
  const rebuilt = capture('a', [marker, sibling, skill('alpha/rebuilt.sh', 'new generation')], { base: merged });
  const late = mergeReplicas(mergeReplicas(rebuilt, staleDelete), offline);
  assert.equal(text(late, marker), 'original marker');
  assert.equal(text(late, sibling), 'separate root');
  assert.equal(text(late, skill('alpha/rebuilt.sh', 'new generation')), 'new generation');
  assert.equal(text(late, script), undefined);
  assert.equal(text(late, newScript), undefined);
});

test('deleting a selected nested leaf wins over its old edit and preserves sibling and literal-dot fields', () => {
  const rowItem = row();
  const x = config('nested.x', 1);
  const y = config('nested.y', 2);
  const literalDot = config('nested%2Ex', 3);
  const base = capture('seed', [rowItem, x, y, literalDot]);
  const deleted = capture('a', [rowItem, y, literalDot], { base });
  const offline = capture('z', [rowItem, config('nested.x', 9), config('nested.y', 8), literalDot], { base });
  const merged = mergeReplicas(deleted, offline);
  assert.equal(values(merged)[x.key], undefined);
  assert.equal(values(merged)[y.key], 8);
  assert.equal(values(merged)[literalDot.key], 3);
  const restored = capture('a', [rowItem, x, config('nested.y', 8), literalDot], { base: merged });
  assert.equal(values(mergeReplicas(restored, deleted))[x.key], 1);
});

test('a removed instance suppresses its fields and order even when a peer edits its fields while offline', () => {
  const packageItem = pkg();
  const first = row('first');
  const second = row('second');
  const field = config('nested.x', 1, 'first');
  const secondField = config('nested.x', 2, 'second');
  const base = capture('seed', [packageItem, first, second, field, secondField, order(['first', 'second'])]);
  const removed = capture('a', [packageItem, second, secondField, order(['second'])], { base });
  const offline = capture('z', [packageItem, first, second, field, config('added', 7, 'first'), secondField, order(['second', 'first'])], { base });
  const merged = values(mergeReplicas(offline, removed));
  assert.equal(merged[first.key], undefined);
  assert.equal(merged[field.key], undefined);
  assert.equal(merged[config('added', 7, 'first').key], undefined);
  assert.equal(merged[secondField.key], 2);
  assert.deepEqual(merged['order:rows'], ['second']);
});

test('uninstall cascades only through rows bound to the removed installation slot', () => {
  const leftSlot = '@acme/left';
  const rightSlot = '@acme/right';
  const leftPackage = pkg(leftSlot);
  const rightPackage = pkg(rightSlot);
  const leftRow = row('left', { slot: leftSlot });
  const rightRow = row('right', { slot: rightSlot });
  const leftField = config('nested.x', 1, 'left');
  const rightField = config('nested.x', 2, 'right');
  const base = capture('seed', [leftPackage, rightPackage, leftRow, rightRow, leftField, rightField]);
  const removed = capture('a', [rightPackage, leftRow, rightRow, leftField, rightField], { base });
  const lateRow = row('left-offline', { slot: leftSlot });
  const offline = capture('z', [leftPackage, rightPackage, leftRow, rightRow, leftField, rightField, lateRow, config('nested.x', 7, 'left-offline')], { base });
  const merged = values(mergeReplicas(removed, offline));
  assert.equal(merged[leftPackage.key], undefined);
  assert.equal(merged[leftRow.key], undefined);
  assert.equal(merged[leftField.key], undefined);
  assert.equal(merged[lateRow.key], undefined);
  assert.equal(merged[rightRow.key].slot, rightSlot);
  assert.equal(merged[rightField.key], 2);
});

test('package updates are atomic and preserve existing row generations', () => {
  const versionOne = pkg();
  const versionTwo = pkg(plugin, '2.0.0');
  const versionThree = pkg(plugin, '3.0.0');
  const rowItem = row();
  const field = config('nested.x', 1);
  const base = capture('seed', [versionOne, rowItem, field]);
  const two = capture('a', [versionTwo, rowItem, field], { base, editTimes: editTime(versionOne, 300) });
  const three = capture('z', [versionThree, rowItem, config('nested.x', 7)], { base, editTimes: editTime(versionOne, 100) });
  const merged = values(mergeReplicas(two, three));
  assert.deepEqual(merged[versionOne.key], versionTwo.value);
  assert.equal(merged[field.key], 7);
});

test('explicit row reorder wins over membership changes and fills new members by exact stable ID', () => {
  const a = row('a');
  const m = row('m');
  const z = row('z');
  const field = config('nested.x', 5, 'a');
  const base = capture('seed', [a, m, z, field, order(['a', 'm', 'z'])]);
  const reordered = capture('a', [a, m, z, field, order(['z', 'm', 'a'])], { base });
  const more = capture('z', [row('a', { disabled: true }), m, z, field, row('b'), row('A'), order(['m', 'z', 'b', 'A'])], { base });
  const merged = values(mergeReplicas(reordered, more));
  assert.deepEqual(merged['order:rows'], ['z', 'm', 'A', 'b']);
  assert.equal(merged[a.key].disabled, true);
  assert.equal(merged[field.key], 5);
});

test('retrying a membership-only scan preserves its pending order identity', () => {
  const a = row('a');
  const b = row('b');
  const c = row('c');
  const d = row('d');
  const base = capture('seed', [a, b, order(['a', 'b'])]);
  const local = [a, b, c, d, order(['a', 'd', 'b', 'c'])];
  const pending = capture('a', local, { base });
  assert.deepEqual(values(pending)['order:rows'], ['a', 'b', 'c', 'd']);
  const retry = capture('a', local, { base, previous: JSON.parse(JSON.stringify(pending)) });
  assert.equal(JSON.stringify(retry), JSON.stringify(pending));
  const manual = capture('a', [a, b, c, d, order(['d', 'a', 'b', 'c'])], { base, previous: retry });
  assert.deepEqual(values(manual)['order:rows'], ['d', 'a', 'b', 'c']);
});

test('order membership from a deleted generation does not reclaim the old row position', () => {
  const a = row('a');
  const b = row('b');
  const base = capture('seed', [a, b, order(['a', 'b'])]);
  const removed = capture('a', [b, order(['b'])], { base });
  const rebuilt = capture('a', [a, b, order(['b', 'a'])], { base: removed });
  assert.deepEqual(values(mergeReplicas(rebuilt, base))['order:rows'], ['b', 'a']);
});

test('bundle order tracks actual membership independently of installed packages', () => {
  const builtIn = '@acme/built-in';
  const another = '@acme/another-built-in';
  const dependency = pkg('@acme/dependency');
  const baseOrder = order([builtIn, another], 'bundles');
  const base = capture('seed', [dependency, baseOrder]);
  assert.deepEqual(values(base)[baseOrder.key], [builtIn, another]);
  const reordered = capture('a', [dependency, order([another, builtIn], 'bundles')], { base });
  const added = capture('z', [dependency, order([builtIn, another, dependency.value.slot], 'bundles')], { base });
  assert.deepEqual(values(mergeReplicas(reordered, added))[baseOrder.key], [another, builtIn, dependency.value.slot]);
});

test('a selected category cannot delete a different category or upload its observed changes', () => {
  const marker = skill(markerPath, 'keep');
  const instruction = file('old instruction');
  const base = capture('seed', [marker, instruction]);
  const update = file('new instruction');
  const scoped = capture('a', [update, skill(markerPath, 'unselected edit')], { base, scope: ['instruction'] });
  assert.equal(text(scoped, instruction), 'new instruction');
  assert.equal(text(scoped, marker), 'keep');
  assert.deepEqual(capture('a', [], { base, scope: [] }), base);
});

test('an unreadable marker protects the old directory, while a fully observed deletion in another root still propagates', () => {
  const marker = skill(markerPath, 'old marker');
  const script = skill('alpha/run.sh', 'old script');
  const sibling = skill(markerPath, 'other root', { root: 'agents-home' });
  const base = capture('seed', [marker, script, sibling]);
  const partial = capture('a', [], {
    base,
    omissions: [{ category: 'skill', scope: 'dsh-home', path: markerPath, reason: 'marker-unreadable' }],
  });
  assert.equal(text(partial, marker), 'old marker');
  assert.equal(text(partial, script), 'old script');
  assert.equal(text(partial, sibling), undefined);
  assert.deepEqual(capture('b', [], { base, omissions: [{ category: 'global', scope: '$', reason: 'omissions-truncated' }] }), base);
});

test('an unresolved row protects its fields and order without protecting a different row', () => {
  const managed = row('managed');
  const missing = row('missing');
  const field = config('nested.x', 5, 'managed');
  const base = capture('seed', [managed, missing, field, order(['managed', 'missing'])]);
  const partial = capture('a', [order([])], {
    base,
    omissions: [{ category: 'plugin', subject: 'row', scope: plugin, rowId: 'managed', reason: 'slot-conflict' }],
  });
  assert.equal(values(partial)[managed.key].disabled, false);
  assert.equal(values(partial)[missing.key], undefined);
  assert.equal(values(partial)[field.key], 5);
  assert.deepEqual(values(partial)['order:rows'], ['managed']);
});

test('a global file capture limit protects every unvisited file without freezing plugin edits', () => {
  const instruction = file('keep');
  const skillFile = skill('alpha.md', 'keep too');
  const rowItem = row();
  const base = capture('seed', [instruction, skillFile, rowItem]);
  const bounded = capture('a', [row(rowId, { disabled: true })], {
    base,
    omissions: [{ category: 'skill', scope: 'dsh-home', path: 'last-read.md', reason: 'too-many-files' }],
  });
  assert.equal(text(bounded, instruction), 'keep');
  assert.equal(text(bounded, skillFile), 'keep too');
  assert.equal(values(bounded)[rowItem.key].disabled, true);
});

test('a configuration omission covers a config-only instance until it can be observed again', () => {
  const field = config('nested.x', 5);
  const base = capture('seed', [field]);
  assert.equal(values(base)[field.key], 5);
  const uncertain = capture('a', [], {
    base,
    omissions: [{ category: 'plugin', subject: 'config', scope: plugin, path: 'nested.x', reason: 'dynamic-value' }],
  });
  assert.deepEqual(uncertain, base);
  const removed = capture('z', [], { base });
  assert.deepEqual(values(removed), {});
});

test('an explicitly device-local instance cannot turn into a shared deletion', () => {
  const managed = row('keep');
  const field = config('nested.x', 5, 'keep');
  const removed = row('remove');
  const base = capture('seed', [managed, field, removed]);
  const partial = capture('a', [], {
    base,
    omissions: [{ category: 'plugin', subject: 'none', scope: plugin, path: 'keep', reason: 'row-excluded' }],
  });
  assert.equal(values(partial)[managed.key].disabled, false);
  assert.equal(values(partial)[field.key], 5);
  assert.equal(values(partial)[removed.key], undefined);
});

test('case variants of a skill directory materialize in one M4-compatible spelling', () => {
  const up = skill('Alpha/SKILL.md', 'upper marker');
  const down = skill('alpha/SKILL.md', 'lower marker');
  const a = capture('a', [up, skill('Alpha/Scripts/edit.sh', 'first')]);
  const z = capture('z', [down, skill('alpha/scripts/run.sh', 'second')]);
  const merged = materializeReplica(mergeReplicas(a, z));
  assert.deepEqual(merged.items.map(({ value }) => value.path), ['alpha/Scripts/edit.sh', 'alpha/Scripts/run.sh', 'alpha/SKILL.md'].sort());
  assert.doesNotThrow(() => snapshotEntries({ source: { kind: 'dshsync' }, ...merged }));
});

test('replica validation rejects bad version, missing content bytes and invalid capture inputs', () => {
  const entry = file('original');
  const base = capture('seed', [entry]);
  assert.throws(() => validateReplica({ ...base, formatVersion: '2' }));
  const blobMissing = JSON.parse(JSON.stringify(base));
  blobMissing.blobs = {};
  assert.throws(() => validateReplica(blobMissing));
  const wrongContent = { ...entry, bytes: Buffer.from('other') };
  assert.throws(() => capture('seed', [wrongContent]));
  assert.throws(() => capture('a', [entry, entry]));
  assert.throws(() => capture('a', [entry], { editTimes: editTime(entry, -1) }));
  assert.throws(() => capture('a', [entry], { scope: ['unexpected'] }));
  assert.throws(() => capture('a', [row(), config('nested.apiToken', 'private value')]));
  assert.throws(() => capture('a', [row(), config('nested.x', { unexpected: true })]));
});

test('strict validation rejects a forged generation parent and impossible cross-device context', () => {
  const marker = skill(markerPath, 'keep');
  const resource = skill('alpha/run.sh', 'run');
  const instruction = file('original');
  const base = capture('seed', [marker, resource, instruction]);
  const misplaced = structuredClone(base);
  misplaced.generations.find(({ key }) => key.endsWith('/run.sh')).parent = sha256Digest('invented-parent');
  assert.throws(() => validateReplica(misplaced));

  const left = capture('a', [marker, resource, file('second')], { base });
  const right = capture('b', [marker, resource, file('second'), file('other root', { root: 'agents-home' })], { base: left });
  const fabricated = structuredClone(right);
  const newRoot = fabricated.generations.find(({ key }) => key === 'file:instruction/agents-home/agents.md');
  delete newRoot.writes[0].context.seed;
  assert.throws(() => validateReplica(fabricated));
});
