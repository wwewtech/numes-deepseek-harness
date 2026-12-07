/**
 * index.mjs — the package root face of `numes-deepseek-harness`.
 *
 * Re-exports the proxy API (`createProxy`, `assertFree`, `resolveKey`) so existing
 * consumers of the package root keep working, and additionally re-exports the
 * Cordis plugin face (`apply`, `name`, `inject`) from `tools/dsh-plugin.mjs`.
 *
 * Why this file exists: DSH's `dsh-client-modules` resolves a Loader row's
 * package manifest through `exactPackageSpecifier()`, which only accepts a *bare*
 * package name (or a two-segment `@scope/name`) — a subpath row such as
 * `numes-deepseek-harness/plugin` yields no manifest, so the `dsh.client`
 * declaration would never be scanned and the Settings tab would not load.
 * Pointing the Loader row at the bare package name fixes that, and this module
 * makes the root specifier a valid Host plugin entry as well.
 *
 * Zero external dependencies. Node 18+.
 */
export {
  createProxy,
  assertFree,
  resolveKey,
} from './tools/numes-free-failover.mjs';

export {
  apply,
  name,
  inject,
} from './tools/dsh-plugin.mjs';
