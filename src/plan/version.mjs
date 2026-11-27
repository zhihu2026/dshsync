import { PlanInputError } from './canonical.mjs';

const SEMVER_PATTERN =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function invalidVersion(raw, reason) {
  return new PlanInputError('invalid-version', `Invalid DSH version ${JSON.stringify(raw)}: ${reason}`, { raw });
}

function assertNoLeadingZero(text, raw, label) {
  if (text.length > 1 && text.startsWith('0')) {
    throw invalidVersion(raw, `${label} has a leading zero`);
  }
}

export function parseDshVersion(raw) {
  if (typeof raw !== 'string') {
    throw invalidVersion(raw, 'version must be a string');
  }

  const text = raw.trim();
  const match = SEMVER_PATTERN.exec(text);
  if (!match) {
    throw invalidVersion(raw, 'version is not valid SemVer');
  }

  const [, majorText, minorText, patchText, prereleaseText, buildText] = match;
  assertNoLeadingZero(majorText, raw, 'major version');
  assertNoLeadingZero(minorText, raw, 'minor version');
  assertNoLeadingZero(patchText, raw, 'patch version');

  const prerelease = prereleaseText ? prereleaseText.split('.') : [];
  for (const identifier of prerelease) {
    if (/^\d+$/.test(identifier)) assertNoLeadingZero(identifier, raw, 'prerelease identifier');
  }
  const build = buildText ? buildText.split('.') : [];

  return {
    raw,
    source: text,
    major: Number(majorText),
    minor: Number(minorText),
    patch: Number(patchText),
    prerelease,
    build,
  };
}

export function versionIdentity(version) {
  const parsed = typeof version === 'string' ? parseDshVersion(version) : version;
  const core = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
  const prerelease = parsed.prerelease.length > 0 ? `-${parsed.prerelease.join('.')}` : '';
  const build = parsed.build.length > 0 ? `+${parsed.build.join('.')}` : '';
  return `${core}${prerelease}${build}`;
}

function compareIdentifiers(left, right) {
  const leftIsNumber = /^\d+$/.test(left);
  const rightIsNumber = /^\d+$/.test(right);
  if (leftIsNumber && rightIsNumber) {
    return Math.sign(Number(left) - Number(right));
  }
  if (leftIsNumber) return -1;
  if (rightIsNumber) return 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

export function compareParsedVersions(left, right) {
  for (const field of ['major', 'minor', 'patch']) {
    if (left[field] !== right[field]) return Math.sign(left[field] - right[field]);
  }

  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0;
  if (left.prerelease.length === 0) return 1;
  if (right.prerelease.length === 0) return -1;

  const shared = Math.min(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < shared; index += 1) {
    const compared = compareIdentifiers(left.prerelease[index], right.prerelease[index]);
    if (compared !== 0) return compared;
  }

  return Math.sign(left.prerelease.length - right.prerelease.length);
}

export function compareDshVersions(left, right) {
  return compareParsedVersions(parseDshVersion(left), parseDshVersion(right));
}
