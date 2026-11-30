/**
 * Minimal stand-in for the DSH Typert protocol peer dependency.
 *
 * The protocol is installed by the Desktop app, not by this package, so the
 * real mount path cannot resolve it in a plain test run. The stub mirrors the
 * two members the host service uses: the Cordis service base (which registers
 * the instance under its key through `ctx.reflect.provide`) and `RemoteError`.
 * The service under test is the real one, created by the real mount path.
 * @module dshsync/plugin/helpers/typert-protocol-stub
 */

export class TypertRemoteService {
  constructor(ctx, serviceKey, options = {}) {
    this.ctx = ctx
    this.name = serviceKey
    // Cordis registers the instance under its key; the Host finds it there.
    ctx?.reflect?.provide?.(serviceKey, this)
    this.typertRemote = Object.freeze({ service: this, serviceKey, namespace: options.namespace ?? serviceKey })
  }
}

export class RemoteError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'RemoteError'
    this.code = code
    this.details = details
    this.isDSHRemoteError = true
  }
}
