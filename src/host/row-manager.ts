import { normalizeDisabledRows } from '../shared/rows.js'

/** Minimal loader-entry face used by the runtime row manager. */
export interface RowLoaderEntry {
  options: { id?: string; name?: string; disabled?: boolean }
  update(patch: { disabled?: boolean }): Promise<unknown>
  parent: { tree: { write(): unknown } }
}

/** Minimal loader-service face returned by ctx.get('loader'). */
export interface RowLoader {
  entries(): RowLoaderEntry[]
}

/** Logger face used so the host and tests can share this function. */
export interface RowManagerLogger {
  info(message: string): void
  error(message: string): void
}

/**
 * Apply one desired row map to a loader snapshot.
 *
 * Kept host-free so tests can prove persisted-disabled retired rows are
 * re-enabled and persisted, without constructing the decorated Cordis plugin.
 * @param loader - Loader service, or undefined when not available.
 * @param wanted - id -> desired disabled state from buildWantedRows().
 * @param rowStates - Process-local cache of the last applied disabled state.
 * @param logger - Host logger.
 */
export async function applyRowManagerToLoader(
  loader: RowLoader | undefined,
  wanted: ReadonlyMap<string, boolean>,
  rowStates: Map<string, boolean>,
  logger: RowManagerLogger,
): Promise<void> {
  if (loader === undefined) return
  for (const entry of loader.entries()) {
    const id = entry.options?.id
    if (id === undefined || !wanted.has(id)) continue
    const disabled = wanted.get(id) === true
    if (rowStates.get(id) === disabled) continue
    try {
      await entry.update({ disabled })
      entry.parent?.tree.write()
      rowStates.set(id, disabled)
      logger.info('[dsh-pref-kit] rowManager ' + id + ' -> disabled=' + disabled)
    } catch (error) {
      logger.error('[dsh-pref-kit] rowManager failed for ' + id + ': ' + String(error))
    }
  }
}

/**
 * Normalize a row-manager disabled list and report retired/unknown ids.
 * Used by the host settings adopt and setExperimental paths.
 * @param disabledRows - Raw persisted/composition disabled rows.
 * @returns Normalized rows plus the removed legacy ids.
 */
export function normalizeRowManagerDisabledRows(disabledRows: readonly string[] | null | undefined): {
  disabledRows: string[]
  removed: string[]
} {
  return normalizeDisabledRows(disabledRows)
}

/**
 * Normalize a disabled list and invoke `persist` exactly once when legacy or
 * unknown ids were present. Returns the normalized list for the caller to
 * install into its in-memory config either before or after persistence.
 * @param disabledRows - Raw persisted/composition disabled rows.
 * @param persist - Callback receiving the filtered list one time.
 * @returns The normalized disabled rows.
 */
export function normalizeAndPersistRowManagerDisabledRows(
  disabledRows: readonly string[] | null | undefined,
  persist: (normalized: string[]) => void,
): string[] {
  const normalized = normalizeDisabledRows(disabledRows)
  if (normalized.removed.length > 0) persist(normalized.disabledRows)
  return normalized.disabledRows
}
