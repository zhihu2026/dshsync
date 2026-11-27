import { deflateRawSync, inflateRawSync } from 'node:zlib';

export const ZIP_LIMITS = Object.freeze({
  maxEntries: 20000,
  maxEntryBytes: 64 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
  maxPathBytes: 1024,
  maxCompressionRatio: 250,
  ratioMinBytes: 1024 * 1024,
  maxArchiveBytes: 1024 * 1024 * 1024,
});

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;
const EOCD_MIN_BYTES = 22;
const MAX_COMMENT_BYTES = 0xffff;
const UTF8_FLAG = 0x0800;
const ENCRYPTED_FLAG = 0x0001;
const DATA_DESCRIPTOR_FLAG = 0x0008;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const VERSION_MADE_BY_UNIX = 0x0314;
const VERSION_NEEDED = 20;
const DEFAULT_TIME = { time: 0, date: (1980 - 1980) << 9 | 1 << 5 | 1 };

export class ZipError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ZipError';
    this.code = code;
  }
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodeUtf8(bytes, label) {
  try {
    return UTF8_DECODER.decode(bytes);
  } catch {
    throw new ZipError('BAD_ARCHIVE', `ZIP ${label} is not valid UTF-8`);
  }
}

function crc32(buffer) {
  let value = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    value = CRC_TABLE[(value ^ buffer[index]) & 0xff] ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
}

function limitsWith(options) {
  const limits = { ...ZIP_LIMITS };
  for (const key of Object.keys(ZIP_LIMITS)) {
    const value = options?.[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new ZipError('INVALID_OPTION', `ZIP limit ${key} must be a non-negative integer`);
    }
    limits[key] = value;
  }
  return limits;
}

function dosDateTime(value) {
  const date = value instanceof Date && !Number.isNaN(value.getTime()) ? value : new Date(1980, 0, 1, 0, 0, 0);
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

function normalizeEntryPath(rawPath, directory, maxPathBytes) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new ZipError('INVALID_PATH', 'ZIP entry path must be a non-empty string');
  }
  if (!rawPath.isWellFormed()) {
    throw new ZipError('INVALID_PATH', 'ZIP entry path contains ill-formed Unicode');
  }
  if (rawPath.includes('\u0000') || /[\u0000-\u001f\u007f]/.test(rawPath)) {
    throw new ZipError('INVALID_PATH', `ZIP entry path contains control characters: ${JSON.stringify(rawPath)}`);
  }
  if (rawPath.includes('\\')) {
    throw new ZipError('INVALID_PATH', `ZIP entry path must use forward slashes: ${rawPath}`);
  }
  if (rawPath.startsWith('/') || /^[A-Za-z]:/.test(rawPath)) {
    throw new ZipError('INVALID_PATH', `ZIP entry path must be relative: ${rawPath}`);
  }

  const name = directory && !rawPath.endsWith('/') ? `${rawPath}/` : rawPath;
  if (!directory && name.endsWith('/')) {
    throw new ZipError('INVALID_PATH', `file ZIP entries must not end with a slash: ${rawPath}`);
  }
  const path = name.endsWith('/') ? name.slice(0, -1) : name;
  if (path.length === 0) {
    throw new ZipError('INVALID_PATH', 'ZIP entry path must not be the archive root');
  }

  const segments = path.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new ZipError('INVALID_PATH', `ZIP entry path is not a safe relative path: ${rawPath}`);
    }
    if (segment.includes(':')) {
      throw new ZipError('INVALID_PATH', `ZIP entry path segment contains a colon: ${rawPath}`);
    }
    if (segment.endsWith('.') || segment.endsWith(' ')) {
      throw new ZipError('INVALID_PATH', `ZIP entry path segment is ambiguous on some platforms: ${rawPath}`);
    }
  }

  if (Buffer.byteLength(name, 'utf8') > maxPathBytes) {
    throw new ZipError('PATH_TOO_LONG', `ZIP entry path exceeds ${maxPathBytes} bytes`);
  }
  return { path, name };
}

function u16(value) {
  const buffer = Buffer.allocUnsafe(2);
  buffer.writeUInt16LE(value, 0);
  return buffer;
}

function u32(value) {
  const buffer = Buffer.allocUnsafe(4);
  buffer.writeUInt32LE(value >>> 0, 0);
  return buffer;
}

function validMode(mode) {
  if (mode === undefined) return undefined;
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
    throw new ZipError('INVALID_ENTRY', 'ZIP entry mode must be an integer between 0 and 0o7777');
  }
  return mode;
}

export function createZip(entries, options = {}) {
  if (!Array.isArray(entries)) {
    throw new ZipError('INVALID_ENTRY', 'ZIP entries must be an array');
  }
  const limits = limitsWith(options);
  if (entries.length > limits.maxEntries) {
    throw new ZipError('TOO_MANY_ENTRIES', `ZIP contains more than ${limits.maxEntries} entries`);
  }

  const seen = new Set();
  const prepared = [];
  let totalBytes = 0;

  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') {
      throw new ZipError('INVALID_ENTRY', 'ZIP entry must be an object');
    }
    const directory = entry.type === 'directory';
    if (entry.type !== undefined && entry.type !== 'file' && entry.type !== 'directory') {
      throw new ZipError('INVALID_ENTRY', `unsupported ZIP entry type: ${String(entry.type)}`);
    }
    if (entry.executable !== undefined && typeof entry.executable !== 'boolean') {
      throw new ZipError('INVALID_ENTRY', 'ZIP entry executable must be a boolean');
    }
    if (directory && entry.executable !== undefined) {
      throw new ZipError('INVALID_ENTRY', 'directory ZIP entries do not accept an executable marker');
    }
    const explicitMode = validMode(entry.mode);
    let mode;
    if (explicitMode !== undefined) {
      if (entry.executable !== undefined && ((explicitMode & 0o111) !== 0) !== entry.executable) {
        throw new ZipError('INVALID_ENTRY', 'ZIP entry executable disagrees with the supplied mode');
      }
      mode = explicitMode;
    } else {
      mode = directory ? 0o755 : entry.executable === true ? 0o755 : 0o644;
    }
    const { path, name } = normalizeEntryPath(entry.path, directory, limits.maxPathBytes);
    if (!allowedByOptions(path, options)) {
      throw new ZipError('ENTRY_NOT_ALLOWED', `ZIP entry is outside the allowlist: ${path}`);
    }
    if (seen.has(path)) {
      throw new ZipError('DUPLICATE_ENTRY', `duplicate ZIP entry path: ${path}`);
    }
    seen.add(path);

    let data;
    if (directory) {
      if (entry.data !== undefined && Buffer.byteLength(entry.data) !== 0) {
        throw new ZipError('INVALID_ENTRY', `directory ZIP entry must be empty: ${path}`);
      }
      data = Buffer.alloc(0);
    } else {
      if (!Buffer.isBuffer(entry.data) && !(entry.data instanceof Uint8Array)) {
        throw new ZipError('INVALID_ENTRY', `file ZIP entry data must be Buffer or Uint8Array: ${path}`);
      }
      data = Buffer.from(entry.data);
    }

    if (data.length > limits.maxEntryBytes) {
      throw new ZipError('ENTRY_TOO_LARGE', `ZIP entry ${path} exceeds ${limits.maxEntryBytes} bytes`);
    }
    totalBytes += data.length;
    if (totalBytes > limits.maxTotalBytes) {
      throw new ZipError('TOTAL_TOO_LARGE', `ZIP contents exceed ${limits.maxTotalBytes} bytes`);
    }

    prepared.push({ path, name, directory, data, mode, mtime: entry.mtime });
  }

  const entryTypes = new Map(prepared.map((entry) => [entry.path, entry.directory ? 'directory' : 'file']));
  const requiredDirectories = new Set();
  for (const entry of prepared) {
    const segments = entry.path.split('/');
    let prefix = '';
    for (let index = 0; index < segments.length - 1; index += 1) {
      prefix = prefix === '' ? segments[index] : `${prefix}/${segments[index]}`;
      requiredDirectories.add(prefix);
      if (entryTypes.get(prefix) === 'file') {
        throw new ZipError('INVALID_ENTRY', `ZIP path tree conflict beneath file ${prefix}`);
      }
    }
  }
  for (const entry of prepared) {
    if (!entry.directory && requiredDirectories.has(entry.path)) {
      throw new ZipError('INVALID_ENTRY', `ZIP path tree conflict: ${entry.path} is both a file and a directory`);
    }
  }

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of prepared) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const compressed = entry.directory || entry.data.length === 0
      ? entry.data
      : deflateRawSync(entry.data);
    const ratioExceeded = !entry.directory
      && entry.data.length >= limits.ratioMinBytes
      && compressed.length > 0
      && entry.data.length / compressed.length > limits.maxCompressionRatio;
    const useDeflate = !entry.directory && compressed.length < entry.data.length && !ratioExceeded;
    const body = useDeflate ? compressed : entry.data;
    const method = useDeflate ? METHOD_DEFLATE : METHOD_STORE;
    const checksum = crc32(entry.data);
    const stamp = entry.mtime === undefined ? DEFAULT_TIME : dosDateTime(entry.mtime);
    const externalAttributes = entry.directory
      ? (((0o040000 | entry.mode) << 16) | 0x10) >>> 0
      : (((0o100000 | entry.mode) << 16) >>> 0);

    const localHeader = Buffer.concat([
      u32(LOCAL_SIGNATURE),
      u16(VERSION_NEEDED),
      u16(UTF8_FLAG),
      u16(method),
      u16(stamp.time),
      u16(stamp.date),
      u32(checksum),
      u32(body.length),
      u32(entry.data.length),
      u16(nameBytes.length),
      u16(0),
      nameBytes,
    ]);
    localParts.push(localHeader, body);

    centralParts.push(Buffer.concat([
      u32(CENTRAL_SIGNATURE),
      u16(VERSION_MADE_BY_UNIX),
      u16(VERSION_NEEDED),
      u16(UTF8_FLAG),
      u16(method),
      u16(stamp.time),
      u16(stamp.date),
      u32(checksum),
      u32(body.length),
      u32(entry.data.length),
      u16(nameBytes.length),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(externalAttributes),
      u32(offset),
      nameBytes,
    ]));

    offset += localHeader.length + body.length;
  }

  const localBlock = Buffer.concat(localParts);
  const centralBlock = Buffer.concat(centralParts);
  if (prepared.length >= 0xffff || localBlock.length > 0xffffffff || centralBlock.length > 0xffffffff) {
    throw new ZipError('ARCHIVE_TOO_LARGE', 'ZIP archive exceeds the non-ZIP64 limits');
  }
  const archiveLength = localBlock.length + centralBlock.length + EOCD_MIN_BYTES;
  if (archiveLength > limits.maxArchiveBytes) {
    throw new ZipError('ARCHIVE_TOO_LARGE', `ZIP archive exceeds ${limits.maxArchiveBytes} bytes`);
  }
  const eocd = Buffer.concat([
    u32(EOCD_SIGNATURE),
    u16(0),
    u16(0),
    u16(prepared.length),
    u16(prepared.length),
    u32(centralBlock.length),
    u32(localBlock.length),
    u16(0),
  ]);

  return Buffer.concat([localBlock, centralBlock, eocd]);
}

function findEndOfCentralDirectory(buffer) {
  const earliest = Math.max(0, buffer.length - EOCD_MIN_BYTES - MAX_COMMENT_BYTES);
  for (let offset = buffer.length - EOCD_MIN_BYTES; offset >= earliest; offset -= 1) {
    if (buffer.readUInt32LE(offset) !== EOCD_SIGNATURE) continue;
    const commentLength = buffer.readUInt16LE(offset + 20);
    if (offset + EOCD_MIN_BYTES + commentLength === buffer.length) return offset;
  }
  return -1;
}

function allowedByOptions(path, options) {
  const prefixes = options?.allowPathPrefixes;
  const paths = options?.allowPaths;
  if (prefixes === undefined && paths === undefined) return true;
  if (prefixes !== undefined && !Array.isArray(prefixes)) {
    throw new ZipError('INVALID_OPTION', 'allowPathPrefixes must be an array of strings');
  }
  if (paths !== undefined && !Array.isArray(paths)) {
    throw new ZipError('INVALID_OPTION', 'allowPaths must be an array of strings');
  }
  if (paths?.includes(path)) return true;
  for (const prefix of prefixes ?? []) {
    if (typeof prefix !== 'string' || prefix.length === 0) {
      throw new ZipError('INVALID_OPTION', 'allowPathPrefixes entries must be non-empty strings');
    }
    const normalizedPrefix = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
    if (path === normalizedPrefix || path.startsWith(`${normalizedPrefix}/`)) return true;
  }
  return false;
}

export function readZip(input, options = {}) {
  if (!Buffer.isBuffer(input) && !(input instanceof Uint8Array)) {
    throw new ZipError('INVALID_OPTION', 'ZIP input must be a Buffer or Uint8Array');
  }
  const buffer = Buffer.from(input);
  const limits = limitsWith(options);
  if (buffer.length > limits.maxArchiveBytes) {
    throw new ZipError('ARCHIVE_TOO_LARGE', `ZIP archive exceeds ${limits.maxArchiveBytes} bytes`);
  }
  if (buffer.length < EOCD_MIN_BYTES) {
    throw new ZipError('BAD_ARCHIVE', 'ZIP archive is too short');
  }

  const eocdOffset = findEndOfCentralDirectory(buffer);
  if (eocdOffset < 0) {
    throw new ZipError('BAD_ARCHIVE', 'ZIP end-of-central-directory record not found');
  }

  const diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  const centralDisk = buffer.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocdOffset + 8);
  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  const centralSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (diskNumber !== 0 || centralDisk !== 0) {
    throw new ZipError('UNSUPPORTED_FEATURE', 'multi-disk ZIP archives are not supported');
  }
  if (entriesOnDisk !== entryCount) {
    throw new ZipError('BAD_ARCHIVE', 'ZIP end-of-central-directory entry counts disagree');
  }
  if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new ZipError('UNSUPPORTED_FEATURE', 'ZIP64 archives are not supported');
  }
  if (entryCount > limits.maxEntries) {
    throw new ZipError('TOO_MANY_ENTRIES', `ZIP contains more than ${limits.maxEntries} entries`);
  }
  if (centralOffset + centralSize > eocdOffset) {
    throw new ZipError('BAD_ARCHIVE', 'ZIP central directory lies outside the archive');
  }

  const entries = [];
  const seen = new Set();
  let totalBytes = 0;
  let cursor = centralOffset;

  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw new ZipError('BAD_ARCHIVE', 'invalid ZIP central directory entry');
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const checksum = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const externalAttributes = buffer.readUInt32LE(cursor + 38);
    const diskStart = buffer.readUInt16LE(cursor + 34);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const recordEnd = cursor + 46 + nameLength + extraLength + commentLength;
    if (recordEnd > buffer.length || localOffset + 30 > buffer.length) {
      throw new ZipError('BAD_ARCHIVE', 'truncated ZIP central directory entry');
    }
    if (diskStart !== 0) {
      throw new ZipError('BAD_ARCHIVE', 'ZIP central entry declares a different disk');
    }

    const rawName = decodeUtf8(buffer.subarray(cursor + 46, cursor + 46 + nameLength), 'central entry name');
    if ((flags & ENCRYPTED_FLAG) !== 0) {
      throw new ZipError('UNSUPPORTED_FEATURE', `encrypted ZIP entry is not supported: ${rawName}`);
    }
    if ((flags & DATA_DESCRIPTOR_FLAG) !== 0) {
      throw new ZipError('UNSUPPORTED_FEATURE', `data-descriptor ZIP entry is not supported: ${rawName}`);
    }
    if (method !== METHOD_STORE && method !== METHOD_DEFLATE) {
      throw new ZipError('UNSUPPORTED_METHOD', `unsupported ZIP compression method ${method} for ${rawName}`);
    }

    const directory = rawName.endsWith('/');
    const { path, name } = normalizeEntryPath(rawName, directory, limits.maxPathBytes);
    if (seen.has(path)) {
      throw new ZipError('DUPLICATE_ENTRY', `duplicate ZIP entry path: ${path}`);
    }
    seen.add(path);
    if (!allowedByOptions(path, options)) {
      throw new ZipError('ENTRY_NOT_ALLOWED', `ZIP entry is outside the allowlist: ${path}`);
    }
    if (directory && uncompressedSize !== 0) {
      throw new ZipError('BAD_ARCHIVE', `directory ZIP entry has content: ${path}`);
    }
    if (uncompressedSize > limits.maxEntryBytes) {
      throw new ZipError('ENTRY_TOO_LARGE', `ZIP entry ${path} exceeds ${limits.maxEntryBytes} bytes`);
    }
    totalBytes += uncompressedSize;
    if (totalBytes > limits.maxTotalBytes) {
      throw new ZipError('TOTAL_TOO_LARGE', `ZIP contents exceed ${limits.maxTotalBytes} bytes`);
    }
    if (compressedSize === 0 && uncompressedSize > 0) {
      throw new ZipError('BAD_ARCHIVE', `ZIP entry ${path} has no compressed content`);
    }
    if (method === METHOD_DEFLATE && uncompressedSize >= limits.ratioMinBytes && compressedSize > 0) {
      if (uncompressedSize / compressedSize > limits.maxCompressionRatio) {
        throw new ZipError('ZIP_BOMB', `ZIP entry ${path} exceeds the compression ratio limit`);
      }
    }

    if (buffer.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
      throw new ZipError('BAD_ARCHIVE', `invalid ZIP local header for ${path}`);
    }
    const localFlags = buffer.readUInt16LE(localOffset + 6);
    const localMethod = buffer.readUInt16LE(localOffset + 8);
    const localChecksum = buffer.readUInt32LE(localOffset + 14);
    const localCompressedSize = buffer.readUInt32LE(localOffset + 18);
    const localUncompressedSize = buffer.readUInt32LE(localOffset + 22);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const localNameStart = localOffset + 30;
    const localNameEnd = localNameStart + localNameLength;
    const dataStart = localNameEnd + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (localNameEnd > buffer.length || dataEnd > buffer.length) {
      throw new ZipError('BAD_ARCHIVE', `truncated ZIP local entry for ${path}`);
    }
    if (localOffset >= centralOffset || dataEnd > centralOffset) {
      throw new ZipError('BAD_ARCHIVE', `ZIP local entry ${path} overlaps the central directory`);
    }
    if (localFlags !== flags) {
      throw new ZipError('BAD_ARCHIVE', `ZIP local and central flags differ for ${path}`);
    }
    if ((localFlags & ENCRYPTED_FLAG) !== 0 || (localFlags & DATA_DESCRIPTOR_FLAG) !== 0) {
      throw new ZipError('UNSUPPORTED_FEATURE', `unsupported ZIP local flags for ${path}`);
    }
    if (localMethod !== method) {
      throw new ZipError('BAD_ARCHIVE', `ZIP local and central methods differ for ${path}`);
    }
    if (localChecksum !== checksum
      || localCompressedSize !== compressedSize
      || localUncompressedSize !== uncompressedSize) {
      throw new ZipError('BAD_ARCHIVE', `ZIP local and central sizes or CRC differ for ${path}`);
    }
    const localName = decodeUtf8(buffer.subarray(localNameStart, localNameEnd), 'local entry name');
    if (localName !== name) {
      throw new ZipError('BAD_ARCHIVE', `ZIP local and central names differ for ${path}`);
    }

    let data;
    if (directory) {
      data = Buffer.alloc(0);
    } else if (method === METHOD_STORE) {
      if (compressedSize !== uncompressedSize) {
        throw new ZipError('BAD_ARCHIVE', `stored ZIP entry ${path} has inconsistent sizes`);
      }
      data = Buffer.from(buffer.subarray(dataStart, dataEnd));
    } else {
      try {
        data = inflateRawSync(buffer.subarray(dataStart, dataEnd), {
          maxOutputLength: Math.max(1, uncompressedSize),
        });
      } catch {
        throw new ZipError('BAD_ARCHIVE', `ZIP entry ${path} cannot be decompressed within its declared size`);
      }
      if (data.length !== uncompressedSize) {
        throw new ZipError('BAD_ARCHIVE', `ZIP entry ${path} has an unexpected decompressed size`);
      }
    }

    if (crc32(data) !== checksum) {
      throw new ZipError('INTEGRITY', `ZIP entry ${path} failed its CRC check`);
    }

    const rawModeFull = externalAttributes >>> 16;
    const typeBits = rawModeFull & 0o170000;
    if (typeBits !== 0) {
      if (typeBits === 0o120000) {
        throw new ZipError('UNSUPPORTED_FEATURE', `symlink ZIP entry is not supported: ${path}`);
      }
      if (typeBits !== 0o100000 && typeBits !== 0o040000) {
        throw new ZipError('UNSUPPORTED_FEATURE', `unsupported Unix file kind for ZIP entry: ${path}`);
      }
      if ((typeBits === 0o040000) !== directory) {
        throw new ZipError('BAD_ARCHIVE', `ZIP entry type disagrees with its path: ${path}`);
      }
    }
    const rawMode = rawModeFull & 0o7777;
    const mode = rawMode === 0 ? (directory ? 0o755 : 0o644) : rawMode;
    const entry = {
      path,
      type: directory ? 'directory' : 'file',
      data,
      mode,
      crc32: checksum,
    };
    if (!directory) entry.executable = (mode & 0o111) !== 0;
    entries.push(entry);

    cursor = recordEnd;
  }

  if (cursor !== centralOffset + centralSize) {
    throw new ZipError('BAD_ARCHIVE', 'ZIP central directory length does not match its declared range');
  }

  const entryTypes = new Map(entries.map((entry) => [entry.path, entry.type]));
  const requiredDirectories = new Set();
  for (const entry of entries) {
    const segments = entry.path.split('/');
    let prefix = '';
    for (let index = 0; index < segments.length - 1; index += 1) {
      prefix = prefix === '' ? segments[index] : `${prefix}/${segments[index]}`;
      requiredDirectories.add(prefix);
      if (entryTypes.get(prefix) === 'file') {
        throw new ZipError('BAD_ARCHIVE', `ZIP path tree conflict beneath file ${prefix}`);
      }
    }
  }
  for (const entry of entries) {
    if (entry.type === 'file' && requiredDirectories.has(entry.path)) {
      throw new ZipError('BAD_ARCHIVE', `ZIP path tree conflict: ${entry.path} is both a file and a directory`);
    }
  }

  return entries;
}
