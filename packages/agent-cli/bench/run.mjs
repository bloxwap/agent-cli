import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { performance } from 'node:perf_hooks';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { PaperEngine } from '../src/paper/engine.ts';
import { PaperStore } from '../src/paper/store.ts';
import { paperAccountState } from '../src/paper/services.ts';
import {
  applyFill,
  initialPaperState,
  matchOrders,
  restOrder,
} from '../src/paper/simulator.ts';
import { Runner } from '../src/runner/lifecycle.ts';
import { migrate } from '../src/core/config.ts';
import { AuditStore, readAudit, verifyAudit } from '../src/core/audit.ts';
import { EventStore, readEvents } from '../src/runner/events.ts';
import { redact } from '../src/core/logger.ts';
import { assertSafeInput } from '../src/wallet/safety.ts';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
const distDir = join(pkgRoot, 'dist');
const cliPath = join(distDir, 'cli.js');
const jsonMode = process.argv.includes('--json');

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0
      ? (sorted[mid - 1] + sorted[mid]) / 2
      : sorted[mid];
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  return {
    medianMs: Number(median.toFixed(2)),
    meanMs: Number((sum / sorted.length).toFixed(2)),
    p95Ms: Number(p95.toFixed(2)),
    minMs: Number(sorted[0].toFixed(2)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

async function benchBundleSizes() {
  const entries = (await readdir(distDir)).filter((name) => name.endsWith('.js'));
  const files = new Map();
  let totalRaw = 0;
  let totalGzip = 0;
  for (const name of entries) {
    const content = await readFile(join(distDir, name));
    const raw = content.length;
    const gzip = gzipSync(content, { level: 9 }).length;
    totalRaw += raw;
    totalGzip += gzip;
    files.set(name, { raw, gzip, text: content.toString('utf8') });
  }
  // Trace static import closure starting from cli.js
  const eager = new Set();
  const stack = ['cli.js'];
  const staticImportRe =
    /\b(?:import|export)[\s{][^'"]*?\bfrom\s*['"]\.\/([^'"]+\.js)['"]/g;
  while (stack.length) {
    const current = stack.pop();
    if (!current || eager.has(current)) continue;
    const entry = files.get(current);
    if (!entry) continue;
    eager.add(current);
    for (const match of entry.text.matchAll(staticImportRe)) {
      if (!eager.has(match[1])) stack.push(match[1]);
    }
  }
  let eagerRaw = 0;
  let eagerGzip = 0;
  for (const name of eager) {
    const entry = files.get(name);
    eagerRaw += entry.raw;
    eagerGzip += entry.gzip;
  }
  const cli = files.get('cli.js') ?? { raw: 0, gzip: 0 };
  const lazyRaw = totalRaw - eagerRaw;
  const lazyGzip = totalGzip - eagerGzip;
  return {
    fileCount: entries.length,
    totalRawKB: Number((totalRaw / 1024).toFixed(2)),
    totalGzipKB: Number((totalGzip / 1024).toFixed(2)),
    cliRawKB: Number((cli.raw / 1024).toFixed(2)),
    cliGzipKB: Number((cli.gzip / 1024).toFixed(2)),
    eagerChunkCount: eager.size,
    eagerRawKB: Number((eagerRaw / 1024).toFixed(2)),
    eagerGzipKB: Number((eagerGzip / 1024).toFixed(2)),
    lazyRawKB: Number((lazyRaw / 1024).toFixed(2)),
    lazyGzipKB: Number((lazyGzip / 1024).toFixed(2)),
  };
}

function benchCliStartup(runs = 10) {
  const cases = [
    { name: 'node --help', bin: 'node', args: [cliPath, '--help'] },
    { name: 'node schema order', bin: 'node', args: [cliPath, 'schema', 'order'] },
    { name: 'node schema --all', bin: 'node', args: [cliPath, 'schema', '--all'] },
    { name: 'bun --help', bin: 'bun', args: [cliPath, '--help'] },
  ];
  const results = {};
  for (const { name, bin, args } of cases) {
    // 1 warmup run
    execFileSync(bin, args, { stdio: 'pipe' });
    const samples = [];
    for (let i = 0; i < runs; i++) {
      const start = performance.now();
      execFileSync(bin, args, { stdio: 'pipe' });
      samples.push(performance.now() - start);
    }
    results[name] = stats(samples);
  }
  return results;
}

async function benchPaperEngineTicks() {
  const dir = await mkdtemp(join(tmpdir(), 'agent-cli-bench-engine-'));
  try {
    const runner = new Runner(
      migrate({ mode: 'paper', allowedMarkets: ['BTC'] }),
      dir,
    );
    const store = new PaperStore(join(dir, 'paper'));
    await store.reset(10_000);
    // Rest 10 orders away from top of book (non-filling steady-state load)
    await store.update((state) => {
      for (let i = 0; i < 10; i++) {
        restOrder(state, {
          coin: 'BTC',
          side: 'B',
          sz: '0.1',
          limitPx: String(80 + i),
          reduceOnly: false,
          tif: 'Gtc',
          now: 1,
        });
      }
    });

    // Track state.json writes (both store.update calls and actual state.json inode replacements)
    let updateCalls = 0;
    const origUpdate = store.update.bind(store);
    store.update = async (mutate) => {
      updateCalls++;
      return origUpdate(mutate);
    };

    const listeners = [];
    const backend = {
      subscribe: async (type, params, listener) => {
        const entry = { type, coin: params.coin, listener };
        listeners.push(entry);
        return {
          unsubscribe: async () => {
            const idx = listeners.indexOf(entry);
            if (idx >= 0) listeners.splice(idx, 1);
          },
        };
      },
      onState: () => {},
      close: async () => {},
    };
    const push = (type, coin, payload) => {
      for (const entry of listeners) {
        if (entry.type === type && entry.coin === coin) entry.listener(payload);
      }
    };
    const data = {
      book: async () => ({ bids: [], asks: [] }),
      marks: async () => ({ BTC: '100' }),
      fundingRates: async () => ({ BTC: '0' }),
      mids: async () => ({ BTC: '100' }),
      coinOfAsset: async () => 'BTC',
      maxLeverageOf: async () => 40,
    };

    const engine = new PaperEngine(
      runner,
      store,
      backend,
      async () => {},
      data,
    );
    await engine.start();
    await engine.flush();
    // Reset counters after initial startup tick
    updateCalls = 0;

    // Seed initial 20-level book snapshot
    const now = Date.now();
    const bids = Array.from({ length: 20 }, (_, i) => ({
      px: (99.9 - i * 0.1).toFixed(1),
      sz: '5',
      n: 1,
    }));
    const asks = Array.from({ length: 20 }, (_, i) => ({
      px: (100.1 + i * 0.1).toFixed(1),
      sz: '5',
      n: 1,
    }));
    push('l2Book', 'BTC', { coin: 'BTC', time: now, levels: [bids, asks] });
    await engine.flush();
    updateCalls = 0;

    const frames = 90; // 30 l2Book deltas + 30 bbo + 30 5-trade batches (210 market events)
    const start = performance.now();
    let t = Date.now();
    for (let i = 0; i < frames; i++) {
      t += 1;
      const mod = i % 3;
      if (mod === 0) {
        push('l2Book', 'BTC', {
          coin: 'BTC',
          side: i % 2 === 0 ? 'B' : 'A',
          time: t,
          levels: [[{ px: i % 2 === 0 ? '99.8' : '100.2', sz: String(4 + (i % 5)), n: 1 }]],
        });
      } else if (mod === 1) {
        push('bbo', 'BTC', {
          coin: 'BTC',
          time: t,
          bbo: [
            { px: '99.9', sz: String(5 + (i % 3)) },
            { px: '100.1', sz: String(5 + (i % 3)) },
          ],
        });
      } else {
        push('trades', 'BTC', {
          coin: 'BTC',
          trades: Array.from({ length: 5 }, (_, k) => ({
            coin: 'BTC',
            px: (99.95 + k * 0.02).toFixed(2),
            sz: '0.1',
            side: k % 2 === 0 ? 'B' : 'A',
            time: t,
          })),
        });
      }
    }
    await engine.flush();
    const elapsedMs = performance.now() - start;
    const totalEvents = frames / 3 + frames / 3 + (frames / 3) * 5;
    await runner.shutdown();

    return {
      frames,
      events: totalEvents,
      elapsedMs: Number(elapsedMs.toFixed(2)),
      framesPerSec: Math.round((frames / elapsedMs) * 1000),
      eventsPerSec: Math.round((totalEvents / elapsedMs) * 1000),
      diskWrites: updateCalls,
      diskWritesPerSec: Number(((updateCalls / elapsedMs) * 1000).toFixed(1)),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function benchL2BookApply() {
  const dir = await mkdtemp(join(tmpdir(), 'agent-cli-bench-book-'));
  try {
    const runner = new Runner(migrate({ mode: 'paper' }), dir);
    const store = new PaperStore(join(dir, 'paper'));
    const engine = new PaperEngine(
      runner,
      store,
      { subscribe: async () => ({ unsubscribe: async () => {} }), onState: () => {}, close: async () => {} },
      async () => {},
    );
    const bids = Array.from({ length: 20 }, (_, i) => ({
      px: (50000 - i * 0.5).toFixed(1),
      sz: '2.5',
    }));
    const asks = Array.from({ length: 20 }, (_, i) => ({
      px: (50000.5 + i * 0.5).toFixed(1),
      sz: '2.5',
    }));
    const now = Date.now();
    engine.applyBookMessage('BTC', { coin: 'BTC', time: now, levels: [bids, asks] });

    const iterations = 5_000;
    const deltas = Array.from({ length: iterations }, (_, i) => {
      const side = i % 2 === 0 ? 'B' : 'A';
      const op = i % 3;
      if (op === 0) {
        // Update existing level size
        return {
          coin: 'BTC',
          side,
          time: now + i,
          levels: [[{ px: side === 'B' ? '49995.0' : '50005.5', sz: (1 + (i % 7) * 0.25).toFixed(2) }]],
        };
      }
      if (op === 1) {
        // Insert new level
        return {
          coin: 'BTC',
          side,
          time: now + i,
          levels: [[{ px: side === 'B' ? '49997.25' : '50003.25', sz: '1.5' }]],
        };
      }
      // Remove inserted level
      return {
        coin: 'BTC',
        side,
        time: now + i,
        levels: [[{ px: side === 'B' ? '49997.25' : '50003.25', sz: '0' }]],
      };
    });

    const start = performance.now();
    for (let i = 0; i < iterations; i++) {
      engine.applyBookMessage('BTC', deltas[i]);
    }
    const elapsedMs = performance.now() - start;
    return {
      iterations,
      elapsedMs: Number(elapsedMs.toFixed(2)),
      usPerOp: Number(((elapsedMs * 1000) / iterations).toFixed(2)),
      opsPerSec: Math.round((iterations / elapsedMs) * 1000),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function benchAuditAndEvents() {
  const dir = await mkdtemp(join(tmpdir(), 'agent-cli-bench-audit-'));
  try {
    const auditPath = join(dir, 'audit.jsonl');
    const store = new AuditStore(auditPath);
    const seedCount = 500;
    for (let i = 0; i < seedCount; i++) {
      await store.append(
        i % 3 === 0 ? 'intent' : i % 3 === 1 ? 'decision' : 'response',
        { coin: 'BTC', size: '0.1', price: String(50000 + i), seq: i },
        { intentId: `intent-${Math.floor(i / 3)}`, mode: 'paper', scope: 'paper:bench' },
      );
    }
    const entries = await readAudit(auditPath);

    // Benchmark verifyAudit throughput (500 entries x 50 iterations)
    const verifyIters = 50;
    const verifyStart = performance.now();
    for (let i = 0; i < verifyIters; i++) {
      verifyAudit(entries);
    }
    const verifyElapsedMs = performance.now() - verifyStart;

    // Benchmark cold AuditStore.append on a 500-entry chain (simulates new CLI process)
    const coldAppends = 10;
    const coldSamples = [];
    for (let i = 0; i < coldAppends; i++) {
      const freshStore = new AuditStore(auditPath);
      const t0 = performance.now();
      await freshStore.append(
        'decision',
        { allowed: true, index: i },
        { intentId: `cold-${i}`, mode: 'paper', scope: 'paper:bench' },
      );
      coldSamples.push(performance.now() - t0);
    }

    // Benchmark EventStore.append (ephemeral runner_state events) & readEvents
    const eventsPath = join(dir, 'events.jsonl');
    const eventStore = new EventStore(eventsPath, true);
    const eventCount = 50;
    const evStart = performance.now();
    for (let i = 0; i < eventCount; i++) {
      await eventStore.append('runner_state', { wsState: 'connected', seq: i, paper: true });
    }
    const evElapsedMs = performance.now() - evStart;

    const readIters = 20;
    const readStart = performance.now();
    let lastCount = 0;
    for (let i = 0; i < readIters; i++) {
      const list = await readEvents(eventsPath);
      lastCount = list.length;
    }
    const readElapsedMs = performance.now() - readStart;

    const auditSizeBytes = (await stat(auditPath)).size;
    return {
      auditEntries: entries.length,
      auditSizeKB: Number((auditSizeBytes / 1024).toFixed(1)),
      verifyAuditUsPerBatch: Number(((verifyElapsedMs * 1000) / verifyIters).toFixed(1)),
      verifyAuditEntriesPerSec: Math.round(((entries.length * verifyIters) / verifyElapsedMs) * 1000),
      coldAuditAppend: stats(coldSamples),
      eventAppendCount: eventCount,
      eventAppendMsPerOp: Number((evElapsedMs / eventCount).toFixed(2)),
      eventAppendOpsPerSec: Math.round((eventCount / evElapsedMs) * 1000),
      readEventsCount: lastCount,
      readEventsUsPerOp: Number(((readElapsedMs * 1000) / readIters).toFixed(1)),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function benchHotPaths() {
  // matchOrders (50 resting orders, no-fill tick)
  const state = initialPaperState(100_000, 1);
  for (let i = 0; i < 50; i++) {
    restOrder(state, {
      coin: 'BTC',
      side: i % 2 === 0 ? 'B' : 'A',
      sz: '0.1',
      limitPx: i % 2 === 0 ? String(90 - i * 0.1) : String(110 + i * 0.1),
      reduceOnly: false,
      tif: 'Gtc',
      now: 1,
    });
  }
  const book = {
    bids: [{ px: '99.9', sz: '10' }],
    asks: [{ px: '100.1', sz: '10' }],
  };
  const matchIters = 2_000;
  const matchStart = performance.now();
  for (let i = 0; i < matchIters; i++) {
    matchOrders(
      state,
      'BTC',
      { bestBid: '99.9', bestAsk: '100.1', markPx: '100', time: 100 + i, bookTime: 100 + i },
      book,
      10,
      100 + i,
    );
  }
  const matchMs = performance.now() - matchStart;

  // paperAccountState (20 positions)
  const posState = initialPaperState(500_000, 1);
  const marks = {};
  for (let i = 0; i < 20; i++) {
    const coin = `COIN${i}`;
    marks[coin] = String(100 + i);
    applyFill(posState, {
      coin,
      side: i % 2 === 0 ? 'B' : 'A',
      sz: '1',
      px: String(99 + i),
      taker: true,
      builderFee: 10,
      now: 1,
    });
  }
  const acctIters = 2_000;
  const acctStart = performance.now();
  for (let i = 0; i < acctIters; i++) {
    paperAccountState(posState, marks, () => 20);
  }
  const acctMs = performance.now() - acctStart;

  // redact + assertSafeInput
  const payload = {
    coin: 'BTC',
    side: 'buy',
    size: '0.25',
    price: '95432.5',
    tif: 'Gtc',
    cloid: '0x1234567890abcdef1234567890abcdef',
    intentId: '550e8400-e29b-41d4-a716-446655440000',
  };
  const redactIters = 20_000;
  const redactStart = performance.now();
  for (let i = 0; i < redactIters; i++) redact(payload);
  const redactMs = performance.now() - redactStart;

  const safetyIters = 20_000;
  const safetyStart = performance.now();
  for (let i = 0; i < safetyIters; i++) assertSafeInput(payload);
  const safetyMs = performance.now() - safetyStart;

  return {
    matchOrders50UsPerOp: Number(((matchMs * 1000) / matchIters).toFixed(2)),
    paperAccountState20UsPerOp: Number(((acctMs * 1000) / acctIters).toFixed(2)),
    redactUsPerOp: Number(((redactMs * 1000) / redactIters).toFixed(2)),
    assertSafeInputUsPerOp: Number(((safetyMs * 1000) / safetyIters).toFixed(2)),
  };
}

async function main() {
  const results = {
    timestamp: new Date().toISOString(),
    runtime: {
      bun: process.versions.bun ?? null,
      node: execFileSync('node', ['-v'], { encoding: 'utf8' }).trim(),
      platform: `${process.platform}-${process.arch}`,
    },
    bundle: await benchBundleSizes(),
    cliStartup: benchCliStartup(),
    paperEngineTicks: await benchPaperEngineTicks(),
    l2BookApply: await benchL2BookApply(),
    auditAndEvents: await benchAuditAndEvents(),
    hotPaths: benchHotPaths(),
  };

  if (jsonMode) {
    console.log(JSON.stringify(results, null, 2));
    return;
  }

  console.log(`\n@bloxwap/agent-cli offline benchmark (${results.runtime.platform}, Node ${results.runtime.node}, Bun ${results.runtime.bun})`);
  console.log('='.repeat(78));
  console.log(
    `Bundle (${relative(pkgRoot, distDir)}): ${results.bundle.fileCount} files | ` +
      `total ${results.bundle.totalRawKB} KB raw / ${results.bundle.totalGzipKB} KB gzip | ` +
      `eager (${results.bundle.eagerChunkCount} chunks) ${results.bundle.eagerRawKB} KB raw / ${results.bundle.eagerGzipKB} KB gzip | ` +
      `cli.js ${results.bundle.cliRawKB} KB raw / ${results.bundle.cliGzipKB} KB gzip`,
  );
  console.log('\nCLI Cold-Start Latency (10 runs):');
  for (const [name, s] of Object.entries(results.cliStartup)) {
    console.log(`  ${name.padEnd(20)} median ${s.medianMs} ms | p95 ${s.p95Ms} ms | min ${s.minMs} ms | max ${s.maxMs} ms`);
  }
  const pe = results.paperEngineTicks;
  console.log('\nPaperEngine WS Tick Ingestion (real fsync PaperStore):');
  console.log(
    `  ${pe.frames} frames (${pe.events} events) in ${pe.elapsedMs} ms -> ${pe.framesPerSec} frames/s (${pe.eventsPerSec} events/s) | ` +
      `disk writes: ${pe.diskWrites} (${pe.diskWritesPerSec} writes/s)`,
  );
  const l2 = results.l2BookApply;
  console.log('\nL2 Orderbook Delta Apply (20-level book):');
  console.log(`  ${l2.iterations} ops in ${l2.elapsedMs} ms -> ${l2.usPerOp} us/op (${l2.opsPerSec.toLocaleString()} ops/s)`);
  const ae = results.auditAndEvents;
  console.log('\nHash-Chained Audit & Event Log:');
  console.log(
    `  verifyAudit (${ae.auditEntries} entries): ${ae.verifyAuditUsPerBatch} us/batch (${ae.verifyAuditEntriesPerSec.toLocaleString()} entries/s)`,
  );
  console.log(
    `  cold AuditStore.append (${ae.auditEntries}-entry chain): median ${ae.coldAuditAppend.medianMs} ms | p95 ${ae.coldAuditAppend.p95Ms} ms`,
  );
  console.log(
    `  EventStore.append (${ae.eventAppendCount} runner_state): ${ae.eventAppendMsPerOp} ms/op (${ae.eventAppendOpsPerSec} ops/s) | ` +
      `readEvents (${ae.readEventsCount}): ${ae.readEventsUsPerOp} us/op`,
  );
  const hp = results.hotPaths;
  console.log('\nCore Hot Paths:');
  console.log(
    `  matchOrders(50): ${hp.matchOrders50UsPerOp} us/op | paperAccountState(20): ${hp.paperAccountState20UsPerOp} us/op | ` +
      `redact: ${hp.redactUsPerOp} us/op | assertSafeInput: ${hp.assertSafeInputUsPerOp} us/op`,
  );
  console.log('');
}

await main();
