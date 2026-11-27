import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { normalizeSettings, DEFAULT_SETTINGS } from './settings.mjs';

export const STATE_VERSION = 1;
export const STATE_MAX_BYTES = 256 * 1024 * 1024;
const OPERATION_PHASES = new Set(['prepared', 'remote-pending', 'remote-committed', 'local-pending', 'local-unknown', 'completed']);

export class StateError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'StateError';
    this.code = code;
  }
}
export const STATE_FILE = 'coordinator.json';

export function createInitialState({ deviceId = null } = {}) {
  return {
    version: STATE_VERSION,
    deviceId,
    vaultId: null,
    pairedDeviceIds: [],
    settings: { ...DEFAULT_SETTINGS, categories: [...DEFAULT_SETTINGS.categories] },
    baseRevisionId: null,
    lastPreview: null,
    pending: null,
    operation: null,
    localTransaction: null,
    undo: null,
    restoreUndo: null,
    resumeFollow: null,
    lastResult: null,
    fieldOverrides: [],
    rejoinCategories: [],
  };
}

export function normalizeState(value) {
  const initial = createInitialState();
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return initial;
  if (value.version !== STATE_VERSION) throw new StateError('STATE_VERSION_UNSUPPORTED', 'coordinator state version is not supported');
  if (value.operation !== null && value.operation !== undefined) {
    if (typeof value.operation !== 'object' || Array.isArray(value.operation)
      || typeof value.operation.phase !== 'string' || !OPERATION_PHASES.has(value.operation.phase)
      || typeof value.operation.id !== 'string' || value.operation.id.length === 0) {
      throw new StateError('OPERATION_WAL_INVALID', 'durable operation record is corrupted');
    }
  }
  const state = {
    ...initial,
    ...value,
    settings: normalizeSettings(value.settings),
    pairedDeviceIds: Array.isArray(value.pairedDeviceIds)
      ? [...new Set(value.pairedDeviceIds.filter((id) => typeof id === 'string' && id.length > 0))]
      : [],
  };
  state.fieldOverrides = Array.isArray(value.fieldOverrides)
    ? value.fieldOverrides.filter((entry) => entry !== null && typeof entry === 'object' && !Array.isArray(entry)).map((entry) => ({ ...entry }))
    : [];
  state.rejoinCategories = Array.isArray(value.rejoinCategories)
    ? value.rejoinCategories.filter((category) => typeof category === 'string' && category.length > 0)
    : [];
  for (const key of ['lastPreview', 'pending', 'localTransaction', 'undo', 'restoreUndo', 'lastResult', 'resumeFollow', 'operation']) {
    const entry = state[key];
    if (entry !== null && (typeof entry !== 'object' || Array.isArray(entry))) state[key] = null;
  }
  return state;
}

function clone(value) {
  return value === null || value === undefined ? null : structuredClone(value);
}

export function createMemoryStateStore(initial = null) {
  let state = normalizeState(initial);
  return {
    async read() {
      return clone(state);
    },
    async write(next) {
      state = normalizeState(next);
      return clone(state);
    },
    async clear() {
      state = createInitialState({ deviceId: state.deviceId, vaultId: state.vaultId });
    },
    snapshot() {
      return clone(state);
    },
  };
}

export async function createFileStateStore({ directory }) {
  if (typeof directory !== 'string' || directory.length === 0) {
    throw new TypeError('a state directory is required');
  }
  const file = join(directory, STATE_FILE);

  async function read() {
    try {
      const bytes = await readFile(file, 'utf8');
      if (Buffer.byteLength(bytes, 'utf8') > STATE_MAX_BYTES) {
        throw new StateError('STATE_TOO_LARGE', 'coordinator state exceeds the retention limit');
      }
      return normalizeState(JSON.parse(bytes));
    } catch (error) {
      if (error && error.code === 'ENOENT') return createInitialState();
      if (error instanceof SyntaxError) throw new StateError('STATE_CORRUPTED', 'coordinator state is not valid JSON');
      throw error;
    }
  }

  async function write(next) {
    const normalized = normalizeState(next);
    await mkdir(dirname(file), { recursive: true });
    const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(temp, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, file);
    return clone(normalized);
  }

  async function clear() {
    const current = await read();
    return write(createInitialState({ deviceId: current.deviceId, vaultId: current.vaultId }));
  }

  return { file, read, write, clear };
}
