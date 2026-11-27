import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createZip, readZip, ZipError } from '../../src/vault/zip.mjs';
import { buildStoredZip } from './helpers/raw-zip.mjs';

function assertZipError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof ZipError, `expected ZipError, got ${error?.constructor?.name}: ${error?.message}`);
    assert.equal(error.code, code);
    return true;
  });
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-vault-zip-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('roundtrips real ZIP bytes with UTF-8 paths, empty files and executable mode', () => {
  const zip = createZip([
    { path: 'dsh/说明.txt', data: Buffer.from('hello world\n'), mode: 0o644 },
    { path: 'dsh/bin/tool', data: Buffer.from('#!/bin/sh\necho ok\n'), mode: 0o755 },
    { path: 'dsh/empty', data: Buffer.alloc(0), mode: 0o600 },
    { path: 'dsh/', type: 'directory', mode: 0o755 },
  ]);

  assert.equal(zip.subarray(0, 4).toString('binary'), 'PK\u0003\u0004');

  const entries = readZip(zip);
  assert.deepEqual(entries.map((entry) => entry.path), [
    'dsh/说明.txt',
    'dsh/bin/tool',
    'dsh/empty',
    'dsh',
  ]);
  assert.equal(entries[0].data.toString('utf8'), 'hello world\n');
  assert.equal(entries[0].executable, false);
  assert.equal(entries[1].data.toString('utf8'), '#!/bin/sh\necho ok\n');
  assert.equal(entries[1].executable, true);
  assert.equal(entries[1].mode & 0o777, 0o755);
  assert.equal(entries[2].data.length, 0);
  assert.equal(entries[3].type, 'directory');
});

test('produces a ZIP that macOS unzip validates and extracts byte for byte', { skip: !existsSync('/usr/bin/unzip') }, () => {
  withTempDir((dir) => {
    const archivePath = join(dir, 'snapshot.zip');
    writeFileSync(archivePath, createZip([
      { path: 'dsh/data.json', data: Buffer.from('{"ok":true}\n') },
      { path: 'dsh/run', data: Buffer.from('#!/bin/sh\nexit 0\n'), mode: 0o755 },
    ]));

    const tested = spawnSync('/usr/bin/unzip', ['-t', archivePath], { encoding: 'utf8' });
    assert.equal(tested.status, 0, tested.stderr || tested.stdout);
    assert.match(tested.stdout, /No errors detected/);

    const extracted = spawnSync('/usr/bin/unzip', ['-p', archivePath, 'dsh/data.json']);
    assert.equal(extracted.status, 0, extracted.stderr?.toString());
    assert.equal(extracted.stdout.toString('utf8'), '{"ok":true}\n');

    const listing = spawnSync('/usr/bin/unzip', ['-Z', '-1', archivePath], { encoding: 'utf8' });
    assert.equal(listing.status, 0, listing.stderr);
    assert.deepEqual(listing.stdout.trim().split('\n').sort(), ['dsh/data.json', 'dsh/run']);
  });
});

test('reads a ZIP produced by macOS zip, including executable bits', { skip: !existsSync('/usr/bin/zip') }, () => {
  withTempDir((dir) => {
    mkdirSync(join(dir, 'dsh/bin'), { recursive: true });
    writeFileSync(join(dir, 'dsh/note.txt'), 'from system zip\n');
    writeFileSync(join(dir, 'dsh/bin/tool'), '#!/bin/sh\n');
    spawnSync('/bin/chmod', ['755', join(dir, 'dsh/bin/tool')]);

    const archivePath = join(dir, 'system.zip');
    const zipped = spawnSync('/usr/bin/zip', ['-q', '-r', archivePath, 'dsh'], { cwd: dir, encoding: 'utf8' });
    assert.equal(zipped.status, 0, zipped.stderr);

    const entries = readZip(readFileSync(archivePath));
    const note = entries.find((entry) => entry.path === 'dsh/note.txt');
    const tool = entries.find((entry) => entry.path === 'dsh/bin/tool');
    assert.ok(note, `missing note entry in ${entries.map((entry) => entry.path).join(', ')}`);
    assert.ok(tool, `missing tool entry in ${entries.map((entry) => entry.path).join(', ')}`);
    assert.equal(note.data.toString('utf8'), 'from system zip\n');
    assert.equal(note.type, 'file');
    assert.equal(tool.data.toString('utf8'), '#!/bin/sh\n');
    assert.equal(tool.executable, true);
  });
});

test('rejects unsafe or ambiguous paths when writing', () => {
  const unsafe = [
    '',
    '/absolute.txt',
    '../escape.txt',
    'a/../../escape.txt',
    'a//b.txt',
    './a.txt',
    'a\\b.txt',
    'C:/windows.txt',
    'a\u0000b.txt',
    'a/\u0001b.txt',
    'trailing/',
  ];
  for (const path of unsafe) {
    assertZipError(() => createZip([{ path, data: Buffer.from('x') }]), 'INVALID_PATH');
  }
  assertZipError(() => createZip([{ path: 42, data: Buffer.from('x') }]), 'INVALID_PATH');
  assertZipError(() => createZip([{ path: 'ok.txt', data: 'not a buffer' }]), 'INVALID_ENTRY');
});

test('rejects unsafe paths and invalid entry types when reading', () => {
  const unsafeNames = [
    '/absolute.txt',
    '../escape.txt',
    'a/../../escape.txt',
    'a//b.txt',
    './a.txt',
    'a\\b.txt',
    'C:/windows.txt',
    'a\u0000b.txt',
  ];
  for (const name of unsafeNames) {
    const zip = buildStoredZip([{ name, data: Buffer.from('x') }]);
    assertZipError(() => readZip(zip), 'INVALID_PATH');
  }
});

test('rejects duplicate paths on both write and read', () => {
  assertZipError(
    () => createZip([
      { path: 'dsh/a.txt', data: Buffer.from('one') },
      { path: 'dsh/a.txt', data: Buffer.from('two') },
    ]),
    'DUPLICATE_ENTRY',
  );

  const duplicate = buildStoredZip([
    { name: 'dsh/a.txt', data: Buffer.from('one') },
    { name: 'dsh/a.txt', data: Buffer.from('two') },
  ]);
  assertZipError(() => readZip(duplicate), 'DUPLICATE_ENTRY');
});

test('enforces writer entry, path and size bounds', () => {
  assertZipError(
    () => createZip([
      { path: 'a.txt', data: Buffer.from('1') },
      { path: 'b.txt', data: Buffer.from('2') },
    ], { maxEntries: 1 }),
    'TOO_MANY_ENTRIES',
  );
  assertZipError(
    () => createZip([{ path: 'long-name.txt', data: Buffer.from('x') }], { maxPathBytes: 4 }),
    'PATH_TOO_LONG',
  );
  assertZipError(
    () => createZip([{ path: 'a.txt', data: Buffer.alloc(5) }], { maxEntryBytes: 4 }),
    'ENTRY_TOO_LARGE',
  );
  assertZipError(
    () => createZip([
      { path: 'a.txt', data: Buffer.alloc(4) },
      { path: 'b.txt', data: Buffer.alloc(4) },
    ], { maxTotalBytes: 5 }),
    'TOTAL_TOO_LARGE',
  );
});

test('enforces reader count, size and allowlist bounds', () => {
  const zip = createZip([
    { path: 'plugins/a.txt', data: Buffer.from('a') },
    { path: 'plugins/b.txt', data: Buffer.from('b') },
  ]);

  assertZipError(() => readZip(zip, { maxEntries: 1 }), 'TOO_MANY_ENTRIES');
  assertZipError(() => readZip(zip, { maxEntryBytes: 0 }), 'ENTRY_TOO_LARGE');
  assertZipError(() => readZip(zip, { maxTotalBytes: 1 }), 'TOTAL_TOO_LARGE');
  assertZipError(() => readZip(zip, { allowPathPrefixes: ['settings/'] }), 'ENTRY_NOT_ALLOWED');
  assertZipError(() => readZip(zip, { allowPaths: ['plugins/a.txt'] }), 'ENTRY_NOT_ALLOWED');

  const allowed = readZip(zip, { allowPathPrefixes: ['plugins/'] });
  assert.deepEqual(allowed.map((entry) => entry.path), ['plugins/a.txt', 'plugins/b.txt']);
});

test('rejects compression-ratio bombs on read', () => {
  const zip = createZip([{ path: 'dsh/big.txt', data: Buffer.alloc(64 * 1024, 0x41) }]);
  assertZipError(
    () => readZip(zip, { maxCompressionRatio: 5, ratioMinBytes: 1024 }),
    'ZIP_BOMB',
  );
});

test('rejects corrupted CRCs, truncated archives, unsupported methods and encryption', () => {
  const badCrc = buildStoredZip([{ name: 'a.txt', data: Buffer.from('hello'), crcOverride: 0 }]);
  assertZipError(() => readZip(badCrc), 'INTEGRITY');

  const valid = createZip([{ path: 'a.txt', data: Buffer.from('hello') }]);
  const flipped = Buffer.from(valid);
  const dataAt = flipped.indexOf(Buffer.from('hello'));
  assert.notEqual(dataAt, -1);
  flipped[dataAt] ^= 0xff;
  assertZipError(() => readZip(flipped), 'INTEGRITY');

  assertZipError(() => readZip(valid.subarray(0, valid.length - 10)), 'BAD_ARCHIVE');

  const unsupported = buildStoredZip([{ name: 'a.txt', data: Buffer.from('x'), method: 99 }]);
  assertZipError(() => readZip(unsupported), 'UNSUPPORTED_METHOD');

  const encrypted = buildStoredZip([{ name: 'a.txt', data: Buffer.from('x'), flags: 0x0001 }]);
  assertZipError(() => readZip(encrypted), 'UNSUPPORTED_FEATURE');
});

test('reads directory records and applies allowlists without the trailing slash', () => {
  const zip = buildStoredZip([
    { name: 'dsh/', data: Buffer.alloc(0) },
    { name: 'dsh/a.txt', data: Buffer.from('a') },
  ]);
  const entries = readZip(zip, { allowPathPrefixes: ['dsh/'] });
  assert.equal(entries[0].type, 'directory');
  assert.equal(entries[0].path, 'dsh');
  assert.equal(entries[1].path, 'dsh/a.txt');
});
