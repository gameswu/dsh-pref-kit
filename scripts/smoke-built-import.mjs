/**
 * Built-host import smoke test.
 *
 * Round-2 QC found that relative runtime imports without an explicit .js
 * extension pass tsc/esbuild but make the published ESM host unloadable by
 * standard Node. This script runs after build and imports both the physical
 * host entry and the package self-reference (exports['.']), so a future
 * extensionless import fails the build instead of reaching users.
 */
const host = await import('../dist/host/plugin.js')
const self = await import('dsh-pref-kit')
if (typeof host.default !== 'function' || typeof self.default !== 'function') {
  throw new Error('built host import smoke: default export is not a class/function')
}
console.log('[dsh-pref-kit] built host import smoke ok')
