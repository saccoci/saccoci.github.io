#!/usr/bin/env node
// Nostrcoin history checker - run this BEFORE activating rules v2.
//
//   node check-history.js http://localhost:3000/export
//   node check-history.js export.json --activate 53500
//
// It replays your indexer's stored events and reports:
//   - how many events fail id / signature verification (these would be rejected by indexer 0.2.0 on ingest)
//   - today's balances under rules v1
//   - with --activate N: the checkpoint that would be frozen at epoch N-1, and whether every
//     balance is IDENTICAL after the switch (it must be: v2 only changes what happens from N on)
// Exit code 0 = safe to activate, 1 = something needs a look.
const fs = require('fs');
const validator = require('./nostrcoin-validator.js');
const { verifyEvent } = require('nostr-tools/pure');
const K = validator.NOSTRCOIN.NOKS_PER_NSTC;

async function load(src) {
  if (/^https?:\/\//.test(src)) return (await (await fetch(src)).json()).events;
  const j = JSON.parse(fs.readFileSync(src, 'utf8'));
  return Array.isArray(j) ? j : j.events;
}

(async () => {
  const args = process.argv.slice(2);
  const src = args.find(a => !a.startsWith('--') && !/^\d+$/.test(a));
  const ai = args.indexOf('--activate');
  const act = ai >= 0 ? Number(args[ai + 1]) : null;
  if (!src) { console.log('usage: node check-history.js <export.json | http://host:3000/export> [--activate EPOCH]'); process.exit(2); }

  const events = await load(src);
  let problems = 0;
  const line = (ok, msg) => { console.log(`${ok ? '  ✓' : '  ✗'} ${msg}`); if (!ok) problems++; };
  console.log(`\nLoaded ${events.length} events from ${src}`);
  const mining = events.filter(e => e.kind === validator.NOSTRCOIN.KIND_MINING);
  const transfers = events.filter(e => e.kind === validator.NOSTRCOIN.KIND_TRANSFER);
  console.log(`  ${mining.length} mining events, ${transfers.length} transfers`);

  // 1) integrity of what is stored
  const idBad = events.filter(e => !validator.verifyEventId(e));
  const sigBad = events.filter(e => validator.verifyEventId(e) && !verifyEvent({
    id: e.id, pubkey: e.pubkey, created_at: e.created_at, kind: e.kind, tags: e.tags, content: e.content || '', sig: e.sig }));
  console.log('\nIntegrity');
  line(idBad.length === 0, `event ids match their content (${idBad.length} mismatches)`);
  line(sigBad.length === 0, `signatures verify (${sigBad.length} failures)`);
  for (const e of [...idBad, ...sigBad].slice(0, 5)) console.log(`      e.g. kind ${e.kind} ${e.id.slice(0, 16)}… epoch ${validator.getEpoch(e.created_at * 1000)}`);

  // 2) balances today (rules v1)
  const v1 = validator.computeBalancesV1(events);
  const holders = Object.values(v1.balances).filter(b => b > 0).length;
  console.log('\nRules v1 today');
  console.log(`  supply ${v1.totalSupply} NSTC, ${holders} holders with a balance, ${v1.blockHeight} blocks counted`);
  const epochsWithBlocks = new Set(mining.map(e => validator.getEpoch(e.created_at * 1000)));
  // blocks that are stored (and shown in the explorer) but earn nothing under rules v1
  const countedIds = new Set(v1.applied.filter(a => a.type === 'mined').map(a => a.id));
  const uncounted = mining.filter(e => !countedIds.has(e.id));
  line(v1.blockHeight === mining.length, `every stored block is counted by rules v1 (${v1.blockHeight} of ${mining.length} counted)`);
  if (uncounted.length) {
    console.log(`\n  ${uncounted.length} stored block(s) are NOT credited under rules v1:`);
    for (const e of uncounted.slice(0, 10)) {
      const ep = validator.getEpoch(e.created_at * 1000);
      const earlier = events.filter(x => x.id !== e.id && validator.getEpoch(x.created_at * 1000) === ep && x.created_at <= e.created_at)
        .sort((a, b) => a.created_at - b.created_at)[0];
      const why = earlier
        ? `an earlier ${earlier.kind === validator.NOSTRCOIN.KIND_TRANSFER ? 'TRANSFER' : 'block'} in the same epoch (${e.created_at - earlier.created_at}s before it)`
        : 'no earlier event found (check manually)';
      console.log(`      epoch ${ep}, miner ${e.pubkey.slice(0, 12)}…, ${e.id.slice(0, 12)}…  <- blocked by ${why}`);
    }
    console.log('      Cause: the v0.0.5 validator treats ANY earlier event in an epoch as "the winner". See RULES-V2.md, section "A bug in rules v1".\n');
  }
  line(epochsWithBlocks.size === mining.length, `one stored block per epoch (${mining.length} blocks over ${epochsWithBlocks.size} epochs)`);
  const lastEvent = events.reduce((m, e) => Math.max(m, e.created_at), 0);
  console.log(`  newest event: epoch ${validator.getEpoch(lastEvent * 1000)} (${new Date(lastEvent * 1000).toISOString()})`);

  // 3) what activation at epoch N would do
  if (act !== null) {
    console.log(`\nActivation at epoch ${act} (history through epoch ${act - 1} would be frozen)`);
    const nowEpoch = validator.getEpoch(Date.now());
    line(act > nowEpoch, `activation epoch is in the future (current epoch ${nowEpoch}, starts in ~${Math.max(0, Math.round((validator.epochStartMs(act) - Date.now()) / 60000))} min)`);
    const after = events.filter(e => validator.getEpoch(e.created_at * 1000) >= act).length;
    line(after === 0, `no stored events at or after epoch ${act} (${after})`);
    const cp = validator.makeCheckpoint(events, act - 1);
    console.log(`  checkpoint hash ${cp.hash}`);
    let diffs = 0;
    for (const [pk, b] of Object.entries(v1.balances)) {
      const want = Math.round(b * K), got = cp.balances[pk] || 0;
      if (want !== got) { diffs++; if (diffs <= 5) console.log(`      balance differs for ${pk.slice(0, 12)}…: v1 ${want} noks vs checkpoint ${got}`); }
    }
    line(diffs === 0, `every balance is identical under the checkpoint (${diffs} differences)`);
    line(cp.blockHeight === v1.blockHeight, `block height carried over (${cp.blockHeight} = ${v1.blockHeight})`);
    validator.NOSTRCOIN.V2_ACTIVATION_EPOCH = act;
    const s = validator.computeBalances(events);
    line(Math.abs(s.totalSupply - v1.totalSupply) < 1e-6, `supply unchanged after switching rules (${s.totalSupply})`);
    line(validator.verifyCheckpoint(cp), 'checkpoint hash verifies');
  }

  if (mining.length > 0 && v1.totalSupply === 0) { console.log('  ✗ blocks exist but the supply is 0 - nothing was counted'); problems++; }
  console.log(problems ? `\n${problems} problem(s) found - look at the lines marked ✗ before activating.\n` : '\nAll checks passed.\n');
  process.exit(problems ? 1 : 0);
})().catch(e => { console.error(e.message); process.exit(2); });
