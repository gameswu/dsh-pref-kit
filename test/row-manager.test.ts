import { describe, expect, it, vi } from 'vitest'
import { applyRowManagerToLoader, normalizeAndPersistRowManagerDisabledRows, type RowLoaderEntry } from '../src/host/row-manager'
import { buildWantedRows } from '../src/shared/rows'

function makeEntry(id: string, disabled: boolean): RowLoaderEntry & {
  updateMock: ReturnType<typeof vi.fn>
  writeMock: ReturnType<typeof vi.fn>
} {
  const entry = {
    options: { id, disabled },
    updateMock: vi.fn(async (patch: { disabled?: boolean }) => {
      entry.options.disabled = patch.disabled ?? entry.options.disabled
    }),
    writeMock: vi.fn(() => undefined),
    async update(patch: { disabled?: boolean }): Promise<unknown> {
      return entry.updateMock(patch)
    },
    parent: {
      get tree() {
        return { write: entry.writeMock }
      },
    },
  }
  return entry
}

describe('applyRowManagerToLoader', () => {
  it('force-enables a persisted-disabled session-query-sqlite and persists via tree.write', async () => {
    const sqlite = makeEntry('session-query-sqlite', true)
    const trajectory = makeEntry('ui-trajectory', false)
    const loader = { entries: () => [sqlite, trajectory] }
    const rowStates = new Map<string, boolean>()
    const logger = { info: vi.fn(), error: vi.fn() }
    const wanted = buildWantedRows(['ui-trajectory', 'session-query-sqlite'])

    await applyRowManagerToLoader(loader, wanted, rowStates, logger)

    expect(sqlite.updateMock).toHaveBeenCalledTimes(1)
    expect(sqlite.updateMock).toHaveBeenCalledWith({ disabled: false })
    expect(sqlite.writeMock).toHaveBeenCalledTimes(1)
    expect(sqlite.options.disabled).toBe(false)
    expect(trajectory.updateMock).toHaveBeenCalledWith({ disabled: true })
    expect(trajectory.writeMock).toHaveBeenCalledTimes(1)
    expect(rowStates.get('session-query-sqlite')).toBe(false)
    expect(rowStates.get('ui-trajectory')).toBe(true)
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('is idempotent when invoked twice with the same rowStates', async () => {
    const sqlite = makeEntry('session-query-sqlite', true)
    const loader = { entries: () => [sqlite] }
    const rowStates = new Map<string, boolean>()
    const logger = { info: vi.fn(), error: vi.fn() }
    const wanted = buildWantedRows([])

    await applyRowManagerToLoader(loader, wanted, rowStates, logger)
    await applyRowManagerToLoader(loader, wanted, rowStates, logger)

    expect(sqlite.updateMock).toHaveBeenCalledTimes(1)
    expect(sqlite.writeMock).toHaveBeenCalledTimes(1)
  })

  it('normalizes legacy disabled rows and persists the filtered list exactly once', () => {
    const persist = vi.fn()
    const normalized = normalizeAndPersistRowManagerDisabledRows(
      ['session-query-sqlite', 'ui-trajectory', 'bogus-row'],
      persist,
    )
    expect(normalized).toEqual(['ui-trajectory'])
    expect(persist).toHaveBeenCalledTimes(1)
    expect(persist).toHaveBeenCalledWith(['ui-trajectory'])

    // A second adopt with no removed ids must not write again.
    expect(normalizeAndPersistRowManagerDisabledRows(['ui-trajectory'], persist)).toEqual(['ui-trajectory'])
    expect(persist).toHaveBeenCalledTimes(1)
  })

  it('logs and continues when one entry update rejects', async () => {
    const failing = makeEntry('session-query-sqlite', true)
    failing.updateMock.mockRejectedValueOnce(new Error('update failed'))
    const trajectory = makeEntry('ui-trajectory', false)
    const loader = { entries: () => [failing, trajectory] }
    const rowStates = new Map<string, boolean>()
    const logger = { info: vi.fn(), error: vi.fn() }

    await applyRowManagerToLoader(loader, buildWantedRows(['ui-trajectory']), rowStates, logger)

    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(rowStates.has('session-query-sqlite')).toBe(false)
    expect(rowStates.get('ui-trajectory')).toBe(true)
  })
})
