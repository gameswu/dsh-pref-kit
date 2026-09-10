/**
 * Regression spec for the v3 session-log reader: a 0.1.5 log concatenates one
 * zstd frame per flush, and Node's zstd decompressor stops after the first
 * frame, so the reader must walk every frame (RFC 8878).
 */
import { describe, expect, it } from 'vitest'
import { zstdFrameRanges } from '../scripts/verify-session-log.js'

/** One minimal single-segment raw-block zstd frame (no checksum). */
function rawFrame(payload: string): Buffer {
  const data = Buffer.from(payload, 'utf8')
  if (data.length > 0xff) throw new Error('fixture payload too large')
  const block = Buffer.alloc(3)
  block.writeUIntLE(1 | (data.length << 3), 0, 3) // last block, type=raw, size=payload
  return Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x20, data.length]), block, data])
}

describe('session log zstd frames', () => {
  it('walks every frame of a concatenated v3 log', () => {
    const header = rawFrame('{"type":"session","version":3}\n')
    const event = rawFrame('{"type":"turn/start","seq":0}\n')
    const ranges = zstdFrameRanges(Buffer.concat([header, event]))
    expect(ranges).toEqual([
      [0, header.length],
      [header.length, header.length + event.length],
    ])
  })

  it('stops at trailing non-frame bytes', () => {
    const frame = rawFrame('{"type":"session","version":3}\n')
    const ranges = zstdFrameRanges(Buffer.concat([frame, Buffer.from([0, 0, 0, 0])]))
    expect(ranges).toEqual([[0, frame.length]])
  })
})
