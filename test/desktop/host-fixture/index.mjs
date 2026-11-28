// Fixed-action test-only Cordis bundle. One owner-only endpoint runs one exact
// replacement scenario; it accepts no file paths, commands or arbitrary input.
import { randomUUID } from 'node:crypto'
import { readFile, mkdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDesktopHostAdapter, createDesktopTransaction } from './desktop/index.mjs'
import { stagedPackageFingerprint } from './desktop/fingerprint.mjs'

const proto = await import('@deepseek-ai/dsh-typert-protocol').catch(() => null)
class FallbackService { constructor(ctx, name) { this.ctx = ctx; this.name = name } }
class FallbackRemoteError extends Error { constructor(code, message, details) { super(message); this.code = code; this.details = details; this.isDSHRemoteError = true } }
const ServiceBase = proto?.TypertRemoteService ?? FallbackService
const RemoteError = proto?.RemoteError ?? FallbackRemoteError
const DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'
const ROOT = dirname(fileURLToPath(import.meta.url))
const fixture = JSON.parse(await readFile(join(ROOT, 'fixture.json'), 'utf8'))
const BOOT = Symbol.for('@m5hostsmoke/boot')
globalThis[BOOT] ??= randomUUID()

class M5HostSmokeService extends ServiceBase {
  constructor(ctx) { super(ctx, 'm5hostsmoke'); this.ctx = ctx }
  owner() {
    const invocation = this.ctx?.invocation
    if (invocation !== undefined && invocation?.peer?.principal?.kind !== 'owner') {
      throw new RemoteError('m5hostsmoke/owner-only', 'fixture smoke is owner-only', {})
    }
  }
  async run() {
    this.owner()
    const profile = this.ctx.get('profileContext')
    const stageRoot = join(profile.dir, '.m5hostsmoke-stage')
    await mkdir(stageRoot, { recursive: true, mode: 0o700 })
    const adapter = createDesktopHostAdapter({
      services: {
        pluginManager: this.ctx.get('pluginManager'), configEditor: this.ctx.get('configEditor'),
        pluginInventory: this.ctx.get('pluginInventory'), loader: this.ctx.get('loader'),
        pluginPackages: this.ctx.get('pluginPackages'),
      },
      profileContext: profile,
      dshVersion: process.env.DSH_CLIENT_VERSION,
      hostProtocolVersion: 4,
      hmr: this.ctx.get('hmr') !== undefined,
      bootId: globalThis[BOOT],
      roots: { 'dsh-home': profile.home, 'agents-home': process.env.DSH_AGENTS_HOME ?? join(profile.home, '.agents') },
      excludePackages: [/m5hostsmoke/i],
      fingerprintPackage: stagedPackageFingerprint,
    })
    const tx = createDesktopTransaction(adapter.transactionOptions({ stageRoot }))
    const before = await adapter.readInventory()
    const slot = fixture.slot
    const source = (path) => ({ kind: 'tarball', url: `file:${join(ROOT, path)}`, requiresContentVerification: true })
    const target = { installed: before.plugins.map((plugin) => ({ slot: plugin.slot, name: plugin.name, version: plugin.version, contentFingerprint: plugin.contentFingerprint, source: plugin.source })), localMappings: [], roots: { 'dsh-home': profile.home, 'agents-home': process.env.DSH_AGENTS_HOME ?? join(profile.home, '.agents') }, rows: before.rows }
    const v1 = await tx.apply({
      planRevision: 'm5hostsmoke-v1', dshVersion: '0.2.2-rc.5',
      packages: { actions: [{ slot, name: fixture.name, packageName: fixture.name, action: 'install', version: fixture.v1.version, source: source(fixture.v1Path), contentFingerprint: fixture.v1.fingerprint }], blocked: false },
      rows: { rows: before.rows, changes: [], applied: [], unset: [], blocked: false },
      order: { bundles: [slot], rows: [], managedSlots: [slot] }, files: { writes: [], deletes: [] }, approvals: { builds: [] }, affected: [], target,
    })
    const afterV1 = await adapter.readInventory()
    const v1b = await tx.apply({
      planRevision: 'm5hostsmoke-v1-same-version', dshVersion: '0.2.2-rc.5',
      packages: { actions: [{ slot, name: fixture.name, packageName: fixture.name, action: 'install', version: fixture.v1.version, source: source(fixture.v1Path), contentFingerprint: fixture.v1.fingerprint, replacesVersion: fixture.v1.version, replacesFingerprint: fixture.v1.fingerprint }], blocked: false },
      rows: { rows: afterV1.rows, changes: [], applied: [], unset: [], blocked: false },
      order: { bundles: [slot], rows: [], managedSlots: [slot] }, files: { writes: [], deletes: [] }, approvals: { builds: [] }, affected: [],
      target: { ...target, installed: afterV1.plugins.map((plugin) => ({ slot: plugin.slot, name: plugin.name, version: plugin.version, contentFingerprint: plugin.contentFingerprint, source: plugin.source })) },
    })
    const afterV1b = await adapter.readInventory()
    const v2 = await tx.apply({
      planRevision: 'm5hostsmoke-v2', dshVersion: '0.2.2-rc.5',
      packages: { actions: [{ slot, name: fixture.name, packageName: fixture.name, action: 'install', version: fixture.v2.version, source: source(fixture.v2Path), contentFingerprint: fixture.v2.fingerprint, replacesVersion: fixture.v1.version, replacesFingerprint: fixture.v1.fingerprint }], blocked: false },
      rows: { rows: afterV1.rows, changes: [], applied: [], unset: [], blocked: false },
      order: { bundles: [slot], rows: [], managedSlots: [slot] }, files: { writes: [], deletes: [] }, approvals: { builds: [] }, affected: [],
      target: { ...target, installed: afterV1.plugins.map((plugin) => ({ slot: plugin.slot, name: plugin.name, version: plugin.version, contentFingerprint: plugin.contentFingerprint, source: plugin.source })) },
    })
    const after = await adapter.readInventory()
    return {
      bootId: globalThis[BOOT], profileDir: profile.dir, slot,
      before: { plugins: before.plugins, bundleOrder: before.bundleOrder },
      afterV1: { plugins: afterV1.plugins, bundleOrder: afterV1.bundleOrder },
      afterV1b: { plugins: afterV1b.plugins, bundleOrder: afterV1b.bundleOrder },
      after: { plugins: after.plugins, bundleOrder: after.bundleOrder },
      v1: { status: v1.status, code: v1.code ?? null, verification: v1.verification ?? null, rollback: v1.rollback ?? null },
      v1b: { status: v1b.status, code: v1b.code ?? null, verification: v1b.verification ?? null, rollback: v1b.rollback ?? null },
      v2: { status: v2.status, code: v2.code ?? null, verification: v2.verification ?? null, rollback: v2.rollback ?? null },
    }
  }
}
Object.defineProperty(M5HostSmokeService.prototype, DESCRIPTOR, {
  configurable: true,
  value: Object.freeze({ version: 1, methods: Object.freeze([{ method: 'run', invocation: Object.freeze({ kind: 'direct' }) }]) }),
})
export const name = 'm5hostsmoke'
export function apply(ctx) { new M5HostSmokeService(ctx) }
