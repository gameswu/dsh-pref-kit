/**
 * Shared row-manager policy for dsh-pref-kit.
 *
 * Browser-safe: no Node or DSH imports so the host plugin and the client card
 * compile/bundle the exact same allowlist and normalization rules.
 *
 * DSH 0.1.5-rc.1 state:
 * - ROW_ALLOWLIST: optional official rows the user may disable. All five still
 *   exist as loader rows in the base/web composition: ui-trajectory (web-app),
 *   session-telemetry-otel (base), token-meter (base), session-stats (web-app),
 *   session-projection-cache (base).
 * - RETIRED_FORCE_ENABLED_ROWS: rows that older dsh-pref-kit versions could
 *   persist as disabled, but that 0.1.5-rc.1 needs enabled.
 *   'session-query-sqlite' is still the only concrete ctx.sessionQuery provider
 *   in the base/web composition (schema default openAt: startup; base/web
 *   override it to never), so it must not stay disabled.
 * - Rows that must NEVER be added to ROW_ALLOWLIST: Agent Teams rows
 *   ('agent-team', 'tool-agent-team', 'ui-agent-team'), their durability/query
 *   prerequisites ('session-persistence-jsonl', 'session-projection') and the
 *   official right-sidebar rows ('ui-sidebar-right', 'ui-sidebar-documentpreview',
 *   'ui-sidebar-files'). Disabling session-persistence-jsonl breaks Team
 *   activation, so the row manager must leave these rows untouched.
 * - Unknown ids from old configs are removed from the durable value.
 */

/** Optional official rows the user may disable/enable. */
export const ROW_ALLOWLIST: readonly string[] = [
  'ui-trajectory',
  'session-telemetry-otel',
  'token-meter',
  'session-stats',
  'session-projection-cache',
]

/**
 * Rows that older versions could have persisted as disabled but that
 * 0.1.5-rc.1 must force-enable. They are intentionally absent from ROW_ALLOWLIST so the
 * settings card never offers a checkbox for them again.
 */
export const RETIRED_FORCE_ENABLED_ROWS: readonly string[] = [
  'session-query-sqlite',
]

/** Every row id the host row manager is allowed to inspect. */
export const MANAGED_ROWS: readonly string[] = [...ROW_ALLOWLIST, ...RETIRED_FORCE_ENABLED_ROWS]

/** Result of normalizing a persisted disabledRows list. */
export interface NormalizedDisabledRows {
  /** Duplicate-free ids that remain user-disableable. */
  readonly disabledRows: string[]
  /** Deduplicated ids removed from the old value (retired or unknown). */
  readonly removed: string[]
}

/**
 * Normalize a persisted disabledRows array:
 * - keep only current ROW_ALLOWLIST ids, in first-seen order;
 * - drop duplicates;
 * - report every removed id exactly once so the owner can persist the cleanup.
 * @param ids - Raw durable/composition disabled rows.
 * @returns The normalized disabled list and the removed legacy ids.
 */
export function normalizeDisabledRows(ids: readonly string[] | null | undefined): NormalizedDisabledRows {
  const disabledRows: string[] = []
  const removed: string[] = []
  const seenDisabled = new Set<string>()
  const seenRemoved = new Set<string>()
  for (const id of ids ?? []) {
    if (typeof id !== 'string' || id === '') continue
    if (ROW_ALLOWLIST.includes(id)) {
      if (!seenDisabled.has(id)) {
        seenDisabled.add(id)
        disabledRows.push(id)
      }
      continue
    }
    if (!seenRemoved.has(id)) {
      seenRemoved.add(id)
      removed.push(id)
    }
  }
  return { disabledRows, removed }
}

/**
 * Build the desired host row map for applyRowManager.
 *
 * The supplied list is the effective disabledRows array (already empty when
 * row management is disabled). Retired forced rows are always present with
 * disabled=false, regardless of old persisted values.
 * @param disabledRows - Effective user-disabled rows.
 * @returns id -> desired disabled state for every managed row.
 */
export function buildWantedRows(disabledRows: readonly string[]): ReadonlyMap<string, boolean> {
  const disabled = new Set(normalizeDisabledRows(disabledRows).disabledRows)
  const wanted = new Map<string, boolean>()
  for (const id of ROW_ALLOWLIST) wanted.set(id, disabled.has(id))
  for (const id of RETIRED_FORCE_ENABLED_ROWS) wanted.set(id, false)
  return wanted
}
