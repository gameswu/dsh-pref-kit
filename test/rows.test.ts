import { describe, expect, it } from 'vitest'
import {
  MANAGED_ROWS,
  RETIRED_FORCE_ENABLED_ROWS,
  ROW_ALLOWLIST,
  buildWantedRows,
  normalizeDisabledRows,
} from '../src/shared/rows'

describe('row policy', () => {
  it('never offers retired force-enabled providers as user-disableable', () => {
    expect(RETIRED_FORCE_ENABLED_ROWS).toContain('session-query-sqlite')
    expect(ROW_ALLOWLIST).not.toContain('session-query-sqlite')
    expect(MANAGED_ROWS).toEqual([...ROW_ALLOWLIST, ...RETIRED_FORCE_ENABLED_ROWS])
  })

  it('pins the optional row allowlist to the verified 0.1.5-rc.1 set', () => {
    expect([...ROW_ALLOWLIST].sort()).toEqual(
      ['session-projection-cache', 'session-stats', 'session-telemetry-otel', 'token-meter', 'ui-trajectory'].sort(),
    )
  })

  it('never manages protected Agent Teams, durability or official right-sidebar rows', () => {
    const protectedRows = [
      'agent-team',
      'tool-agent-team',
      'ui-agent-team',
      'session-persistence-jsonl',
      'session-projection',
      'ui-sidebar-right',
      'ui-sidebar-documentpreview',
      'ui-sidebar-files',
    ]
    for (const id of protectedRows) {
      expect(ROW_ALLOWLIST).not.toContain(id)
      expect(MANAGED_ROWS).not.toContain(id)
      expect(buildWantedRows([id]).has(id)).toBe(false)
    }
    const normalized = normalizeDisabledRows(protectedRows)
    expect(normalized.disabledRows).toEqual([])
    expect(normalized.removed).toEqual(protectedRows)
  })

  it('normalizes legacy disabled rows by filtering retired and unknown ids', () => {
    const result = normalizeDisabledRows([
      'ui-trajectory',
      'session-query-sqlite',
      'ui-trajectory',
      'session-persistence-sqlite',
      '',
      'not-a-row',
    ])
    expect(result.disabledRows).toEqual(['ui-trajectory'])
    expect(result.removed).toEqual(['session-query-sqlite', 'session-persistence-sqlite', 'not-a-row'])
  })

  it('treats null/undefined as empty', () => {
    expect(normalizeDisabledRows(undefined)).toEqual({ disabledRows: [], removed: [] })
    expect(normalizeDisabledRows(null)).toEqual({ disabledRows: [], removed: [] })
  })

  it('maps wanted rows with retired providers forced enabled and allowlist disabled state', () => {
    const wanted = buildWantedRows(['ui-trajectory', 'session-query-sqlite', 'bogus'])
    expect(wanted.get('ui-trajectory')).toBe(true)
    expect(wanted.get('session-telemetry-otel')).toBe(false)
    expect(wanted.get('session-query-sqlite')).toBe(false)
    expect(wanted.has('bogus')).toBe(false)
  })

  it('returns a fresh map each call and covers every managed row', () => {
    const first = buildWantedRows([])
    const second = buildWantedRows([])
    expect(first).not.toBe(second)
    expect([...first.keys()].sort()).toEqual([...MANAGED_ROWS].sort())
    for (const disabled of first.values()) expect(disabled).toBe(false)
  })
})
