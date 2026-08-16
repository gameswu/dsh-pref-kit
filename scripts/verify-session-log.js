// Verify session event integrity + coalescer effect on this session's log.
import { createZstdDecompress } from 'node:zlib';
import { readFileSync } from 'node:fs';

const file = process.argv[2];
const buf = readFileSync(file);

// concatenated zstd frames: stream through createZstdDecompress
const chunks = [];
const dec = createZstdDecompress();
dec.on('data', (c) => chunks.push(c));
dec.on('error', (err) => { console.error('zstd error:', err.message); process.exit(1); });
dec.on('end', () => run(Buffer.concat(chunks).toString('utf8')));
dec.end(buf);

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

