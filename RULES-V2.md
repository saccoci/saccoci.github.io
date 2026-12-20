# Nostrcoin Rules v2

Status: implemented, **off by default**. Nothing changes until `V2_ACTIVATION_EPOCH` is set.

Files: `nostrcoin-validator.js` v0.1.0, `indexer.js` v0.2.0, `miner.js` v0.1.0, `check-history.js`,
plus the site pages (`wallet.html`, `explorer.html`, `stats.html`).

## Why

Under rules v1 the epoch winner is the event with the **earliest claimed `created_at`**, and transfers replay in
`created_at` order. Both are chosen by the sender. In testing, a backdated block displaced an honest one in
~40 ms of hashing, any empty past epoch could be claimed retroactively, and a backdated transfer could erase an
earlier payment (a double spend).

## What changes (epochs >= activation)

| | v1 | v2 |
|---|---|---|
| Epoch winner | earliest `created_at` | **lowest event id** among valid blocks |
| Event ids | trusted as claimed | recomputed from content; signatures verified by the indexer |
| Block tags | `protocol`, `difficulty`, `nonce` | adds `["d", "<epoch>"]` |
| Transfer ordering | by `created_at` | **per-account `seq`** (0, 1, 2 ...); timestamps cannot reorder |
| Transfer tags | `protocol`, `p`, `amount` | adds `["seq", "n"]` and `["d", "n"]` |
| Amounts | floats, lenient (`"5abc"` = 5) | integer noks (1 NSTC = 1e8), strict `^\d+(\.\d{1,8})?$` |
| Within an epoch | sequential | spends use the balance at the **start** of the epoch; credits land at epoch end |
| Late / future events | accepted | indexers refuse events for **closed** epochs and `created_at` > now + 60 s |
| Old history | re-validated every time | frozen into a **checkpoint** (balance snapshot) |

**Epoch lifecycle.** An epoch is *open* while it runs, then for a 2-minute grace period after it ends, then *closed*.
While open, a better (lower) block replaces the current candidate. Once closed, nothing about that epoch changes.
A reward or transfer is **confirmed** when its epoch closes (up to ~12 minutes after it was submitted).
`/balance/:pubkey` returns the confirmed `balance`, a `pending` delta, `nextSeq` and `nextSeqPending`.

**Mining.** The lowest hash wins, so miners hash for the whole epoch and submit one best block just before it ends
(`miner.js` and the wallet do this automatically). A miner that stops at its first valid hash will lose to one that
keeps going; hashrate decides winners, as in Bitcoin.

## Activation runbook

1. **Back up** `nostrcoin.db`.
2. **Check your real history** (nothing is modified):
   `node check-history.js http://localhost:3000/export --activate N`
   where `N` is an epoch at least a day away (one day = 144 epochs). Every line should be a tick. See
   "A bug in rules v1" below if it lists uncounted blocks.
3. **Deploy everything while still inactive**: new validator, indexer and miner on the VPS (restart the indexer and
   miner), and the site pages. v1 behaviour continues.
4. **Announce** epoch `N` (forum + Nostr). Old miners and wallets stop earning/transferring at `N`.
5. **Activate**: set `V2_ACTIVATION_EPOCH: N` in `nostrcoin-validator.js` on every indexer and miner, restart them
   comfortably before `N`.
6. **After epoch `N-1` closes** (about 2 minutes into epoch `N`) the indexer writes `checkpoint.json` and logs its hash.
   Compare it with other indexers (`GET /checkpoint`, `GET /stats` -> `checkpoint.hash`) and publish it in the repo.

To roll back before `N`: set the constant back to `null` and restart. After `N`, rolling back would discard v2 blocks.

## Trust model and known limits

* **Closure uses each indexer's own clock.** Two indexers can disagree about an event that arrives right at the
  closing time. Compare `GET /stats` -> `stateHash` between indexers (it is a hash of the confirmed state).
* **A new or long-offline indexer is open to late events for a 15-minute catch-up window**
  (`catchupMs`), so it can recover what it missed. Bootstrap new indexers from a copy of `nostrcoin.db` or a peer
  rather than from relays alone.
* **The checkpoint trusts the operator.** It is a snapshot of balances at epoch `N-1`, protected by a published hash,
  not by work. Rewriting pre-activation history after the freeze is impossible only because indexers refuse to.
* **Difficulty 4 is cheap** (about 65,000 hashes per block). Proof-of-work alone does not make history expensive to
  rewrite. The principled next step is for each block to commit to its parent's id and for indexers to prefer the
  chain with the most cumulative work. That is a larger change than this one and is not included.
* **Signature verification is the indexer's job.** The validator checks event ids (it has no secp256k1); the indexer
  verifies signatures with `nostr-tools` before storing anything. Anyone replaying events with only the validator must
  verify signatures themselves.
* Stored history is **not** re-verified at startup (so an unexpected old event cannot disable the indexer);
  `check-history.js` reports any that would fail.

## A bug in rules v1 (found while testing)

`validateMiningEvent` (v0.0.5) treats **any** earlier event in the same epoch, including a *transfer*, as the epoch's
winner. If a transfer is stamped earlier in an epoch than a block, that block is shown by the explorer but earns no
reward in anyone's balance. Rules v2 handles blocks and transfers separately, so it cannot happen from the activation
epoch on. Past epochs are untouched by this change: the checkpoint freezes balances **exactly as indexers compute them
today**. `check-history.js` lists every affected block on your real data. If it reports any, the choice is yours:
freeze as is (everyone sees the same balances they see now) or correct v1 first so those miners are credited.

## Tests

From the folder containing these files (needs `nostr-tools`, `ws`, `better-sqlite3`):

```
for t in test/*.test.js; do node $t || break; done
```

`validator.test.js` (rules, attacks replayed), `indexer.test.js` (ingest, closure, checkpoint, catch-up, HTTP),
`miner.test.js` (v2 mining loop), `e2e.test.js` (real miner + mock relay + real indexer over WebSocket).

## Text that needs updating at activation

README: "First valid event in each 10-minute epoch wins the block reward" and "Only one attempt per user per epoch"
(now: lowest hash wins); the transfer tag list (add `seq`, `d`); the indexer config snippet (no more
`pollInterval`). Whitepaper: the epoch-winner rule and the transfer rules.
