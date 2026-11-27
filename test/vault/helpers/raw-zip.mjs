import { crc32 } from 'node:zlib';

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;
const UTF8_FLAG = 0x0800;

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

function dosDateTime(date) {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

/**
 * Independent, deliberately literal writer used only by tests. It can emit
 * archives that the production writer refuses to produce (unsafe names,
 * duplicate names, bad CRCs, unsupported methods, encrypted flags).
 */
export function buildStoredZip(entries, options = {}) {
  const now = new Date(2024, 0, 2, 3, 4, 6);
  const stamp = dosDateTime(now);
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const name = entry.nameBytes ? Buffer.from(entry.nameBytes) : Buffer.from(entry.name, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '');
    const method = entry.method ?? 0;
    const flags = (entry.flags ?? 0) | UTF8_FLAG;
    const checksum = entry.crcOverride ?? crc32(data);
    const uncompressedSize = entry.uncompressedSize ?? data.length;
    const externalAttributes = entry.externalAttributes
      ?? ((entry.mode ?? (name.toString().endsWith('/') ? 0o40755 : 0o100644)) << 16)
      | (name.toString().endsWith('/') ? 0x10 : 0);

    const local = Buffer.concat([
      u32(LOCAL_SIGNATURE),
      u16(entry.versionNeeded ?? 20),
      u16(entry.localFlags ?? flags),
      u16(method),
      u16(stamp.time),
      u16(stamp.date),
      u32(entry.localCrc ?? checksum),
      u32(entry.localCompressedSize ?? data.length),
      u32(entry.localUncompressedSize ?? uncompressedSize),
      u16(name.length),
      u16(0),
      name,
      data,
    ]);
    localParts.push(local);

    centralParts.push(Buffer.concat([
      u32(CENTRAL_SIGNATURE),
      u16(entry.versionMadeBy ?? 0x0314),
      u16(entry.versionNeeded ?? 20),
      u16(flags),
      u16(method),
      u16(stamp.time),
      u16(stamp.date),
      u32(checksum),
      u32(data.length),
      u32(uncompressedSize),
      u16(name.length),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(externalAttributes),
      u32(offset),
      name,
    ]));

    offset += local.length;
  }

  const localBlock = Buffer.concat(localParts);
  const centralBlock = Buffer.concat(centralParts);
  const eocd = Buffer.concat([
    u32(EOCD_SIGNATURE),
    u16(0),
    u16(0),
    u16(entries.length),
    u16(entries.length),
    u32(Math.max(0, centralBlock.length + (options.eocdCentralSizeDelta ?? 0))),
    u32(localBlock.length),
    u16(0),
  ]);

  return Buffer.concat([localBlock, centralBlock, eocd]);
}
