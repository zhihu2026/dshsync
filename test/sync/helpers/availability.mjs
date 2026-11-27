import { existsSync } from 'node:fs';

function check(relative) {
  try {
    return existsSync(new URL(relative, import.meta.url));
  } catch {
    return false;
  }
}

export function upstreamAvailable() {
  return check('../../../src/plan/index.mjs')
    && check('../../../src/vault/index.mjs')
    && check('../../../src/snapshot/index.mjs');
}

export async function loadUpstream() {
  if (!upstreamAvailable()) return null;
  const [world, items, vault] = await Promise.all([
    import('./world.mjs'),
    import('./items.mjs'),
    import('../../../src/vault/index.mjs'),
  ]);
  return { world, items, vault };
}

export const upstreamSkipReason = 'requires M2 vault and M4 snapshot branches; run test/sync/harness.sh (see test/sync/EVIDENCE.md)';
