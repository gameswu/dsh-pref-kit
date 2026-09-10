// Verify session event integrity + coalescer effect on this session's log.
//
// DSH 0.1.5 session format v3 stores the log as one zstd frame per flush, so a
// file holds hundreds of concatenated frames. Node's zstd decompressor stops at
// the first frame, so a single stream decode silently yields a header-only log.
// Walk the frame structure (RFC 8878) and decompress every frame explicitly.
import { zstdDecompressSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const ZSTD_MAGIC = 0xFD2FB528;
const SKIPPABLE_MAGIC_MIN = 0x184D2A50;
const SKIPPABLE_MAGIC_MAX = 0x184D2A5F;

/**
 * Return the [start, end) byte range of every zstd frame in a session log.
 * @param {Buffer} data - raw session file bytes.
 * @returns {Array<[number, number]>} frame ranges in file order.
 */
export function zstdFrameRanges(data) {
  const ranges = [];
  let offset = 0;
  while (offset + 4 <= data.length) {
    const magic = data.readUInt32LE(offset);
    if (magic >= SKIPPABLE_MAGIC_MIN && magic <= SKIPPABLE_MAGIC_MAX) {
      if (offset + 8 > data.length) break;
      offset += 8 + data.readUInt32LE(offset + 4);
      continue;
    }
    if (magic !== ZSTD_MAGIC) break;
    const start = offset;
    offset += 4;
    const descriptor = data[offset];
    offset += 1;
    const contentSizeFlag = descriptor >> 6;
    const singleSegment = (descriptor >> 5) & 1;
    const hasChecksum = (descriptor >> 2) & 1;
    const dictionaryIdFlag = descriptor & 3;
    if (singleSegment === 0) offset += 1; // window descriptor
    offset += [0, 1, 2, 4][dictionaryIdFlag];
    offset += contentSizeFlag === 0
      ? (singleSegment === 1 ? 1 : 0)
      : [0, 2, 4, 8][contentSizeFlag];
    for (;;) {
      if (offset + 3 > data.length) throw new Error('truncated zstd block header');
      const header = data.readUIntLE(offset, 3);
      offset += 3;
      const last = header & 1;
      const type = (header >> 1) & 3;
      const size = header >> 3;
      if (type === 1) offset += 1; // RLE block: one byte
      else if (type <= 2) offset += size; // raw or compressed payload
      else throw new Error('reserved zstd block type');
      if (last === 1) break;
    }
    if (hasChecksum === 1) offset += 4;
    if (offset > data.length) throw new Error('truncated zstd frame');
    ranges.push([start, offset]);
  }
  return ranges;
}

/**
 * Decode a v3 session log file and print the integrity summary.
 * @param {string} file - path to session.v3.jsonl.zstd.
 */
function main(file) {
  const buf = readFileSync(file);
  const frames = zstdFrameRanges(buf);
  if (frames.length === 0) {
    console.error('no zstd frames found in', file);
    process.exit(1);
  }
  const parts = [];
  let failed = 0;
  for (const [start, end] of frames) {
    try {
      parts.push(zstdDecompressSync(buf.subarray(start, end)).toString('utf8'));
    } catch (err) {
      failed += 1;
      console.error('zstd frame ' + start + '-' + end + ' error: ' + err.message);
    }
  }
  const consumed = frames[frames.length - 1][1];
  if (consumed < buf.length && buf.subarray(consumed).some((byte) => byte !== 0)) {
    console.error('warning: ' + (buf.length - consumed) + ' trailing non-frame bytes ignored');
  }
  if (failed > 0) console.error('warning: ' + failed + '/' + frames.length + ' zstd frames failed to decode');
  if (parts.length === 0) process.exit(1);
  run(parts.join(''));
}

// Only run when invoked as a CLI (the frame walker is unit-tested directly).
const invoked = process.argv[1];
if (invoked !== undefined && import.meta.url === pathToFileURL(invoked).href) {
  main(process.argv[2]);
}

function run(text) {


// header line then events
const lines = text.split('\n').filter((l) => l.trim() !== '');
const events = [];
let header = null;
for (const line of lines) {
  try {
    const rec = JSON.parse(line);
    if (rec.type === 'session') header = rec;
    else if (typeof rec.seq === 'number') events.push(rec);
  } catch (e) { /* skip */ }
}
events.sort((a, b) => a.seq - b.seq);
console.log('header:', header ? header.id + ' preset=' + header.agentPreset : 'none');
const byType = new Map();
for (const e of events) byType.set(e.type, (byType.get(e.type) ?? 0) + 1);
console.log('total events:', events.length);
for (const [t, n] of [...byType.entries()].sort((a, b) => b[1] - a[1])) console.log(' ', t, n);

// Integrity of tool calls
let badArgs = 0, badNames = 0, toolCalls = 0;
const toolNames = new Map();
for (const e of events) {
  if (e.type !== 'tool/call') continue;
  toolCalls++;
  if (typeof e.data?.name !== 'string' || e.data.name === '') badNames++;
  if (typeof e.data?.arguments !== 'string') { badArgs++; continue; }
  try { JSON.parse(e.data.arguments); } catch { badArgs++; }
  toolNames.set(e.data.name, (toolNames.get(e.data.name) ?? 0) + 1);
}
console.log('tool/call:', toolCalls, 'badNames:', badNames, 'badArgs:', badArgs, JSON.stringify([...toolNames.entries()]));

// assistant/message integrity
let msgs = 0, msgBlockProblems = 0;
for (const e of events) {
  if (e.type !== 'assistant/message') continue;
  msgs++;
  const content = e.data?.message?.content;
  if (!Array.isArray(content)) { msgBlockProblems++; continue; }
  for (const b of content) {
    if (b.type === 'tool-call') {
      if (typeof b.name !== 'string' || b.name === '') msgBlockProblems++;
      try { JSON.parse(b.arguments); } catch { msgBlockProblems++; }
    }
  }
}
console.log('assistant/message:', msgs, 'blockProblems:', msgBlockProblems);

// Last turn chunk stats (coalescer effect)
const lastTurnStart = [...events].reverse().find((e) => e.type === 'turn/start');
console.log('last turn/start seq:', lastTurnStart?.seq);
if (lastTurnStart) {
  const tail = events.filter((e) => e.seq > lastTurnStart.seq);
  const chunks = tail.filter((e) => e.type === 'assistant/chunk');
  let textBytes = 0, deltaCount = 0;
  for (const c of chunks) {
    const ch = c.data?.chunk;
    if (ch && (ch.type === 'text-delta' || ch.type === 'reasoning-delta')) { textBytes += (ch.text ?? '').length; deltaCount++; }
  }
  console.log('tail events:', tail.length, '| assistant/chunk:', chunks.length, '| delta chunks:', deltaCount, '| delta text bytes:', textBytes);
  const msgs2 = tail.filter((e) => e.type === 'assistant/message');
  for (const m of msgs2) {
    const textLen = (m.data?.message?.content ?? []).filter((b) => b.type === 'text' || b.type === 'reasoning').reduce((s, b) => s + b.text.length, 0);
    console.log(' assistant/message seq', m.seq, 'textLen', textLen, 'usage', JSON.stringify(m.data?.usage ?? null));
  }
}
}

