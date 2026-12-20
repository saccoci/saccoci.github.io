// Nostrcoin Continuous Miner v0.1.0 - Using nostr-tools
//
// v0.1.0 adds rules v2 support. Which rules apply is decided by the indexer
// (GET /stats -> rules.v2ActivationEpoch), falling back to the constant in
// nostrcoin-validator.js if the indexer can't be reached.
//
//   v1 epochs: hash until the first valid block, publish it, wait for the next epoch.
//   v2 epochs: the LOWEST valid hash in the epoch wins, so keep hashing for the whole
//              epoch and publish your single best block just before it ends.
require('dotenv').config();
const crypto = require('crypto');
const { WebSocket } = require('ws');
const { finalizeEvent } = require('nostr-tools/pure');
const validator = require('./nostrcoin-validator.js');

// Configuration
const CONFIG = {
  relays: [
    'wss://relay.damus.io',
    'wss://relay.nostr.band',
    'wss://nostr.mom',
    'wss://relay.primal.net',
    'wss://nos.lol',
    'wss://relay.snort.social',
    'wss://offchain.pub'
  ],
  eventKind: 30333,
  difficulty: 4,
  protocolTag: 'nostrcoin',
  indexerUrl: 'http://localhost:3000',
  v2StopBeforeEndMs: 5000   // v2: stop hashing this long before the epoch ends, then sign + publish
};

// State
let mining = false;
let stats = {
  attempts: 0,
  blocksFound: 0,
  startTime: null,
  lastBlockTime: null
};

// Your Nostr keys
let privateKeyHex = process.env.NOSTR_PRIVATE_KEY_HEX || null;
let privateKey = null;
let publicKey = null;

// Custom mining message
let miningMessage = 'Mining NSTC';

const GENESIS = validator.NOSTRCOIN.GENESIS_TIME;
const EPOCH_MS = validator.NOSTRCOIN.BLOCK_INTERVAL;
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const hexToBytes = h => Uint8Array.from(Buffer.from(h, 'hex'));

/**
 * Publish event to relays
 */
async function publishToRelays(event) {
  const promises = CONFIG.relays.map(relayUrl => {
    return new Promise((resolve) => {
      const ws = new WebSocket(relayUrl);
      let receivedOK = false;
      let receivedMessage = false;

      ws.on('open', () => {
        ws.send(JSON.stringify(['EVENT', event]));
      });

      ws.on('message', (data) => {
        receivedMessage = true;
        try {
          const msg = JSON.parse(data.toString());
          if (msg[0] === 'OK') {
            receivedOK = true;
            if (msg[2]) {
              console.log(`  ✓ ${relayUrl}: Accepted`);
            } else {
              console.log(`  ✗ ${relayUrl}: Rejected - ${msg[3] || 'unknown'}`);
            }
          }
        } catch (e) {}
      });

      ws.on('error', () => {
        resolve(false);
      });

      setTimeout(() => {
        if (!receivedMessage) {
          console.log(`  ? ${relayUrl}: No response`);
        }
        ws.close();
        resolve(receivedOK);
      }, 3000);
    });
  });

  const results = await Promise.allSettled(promises);
  const successful = results.filter(r => r.value === true).length;
  return successful;
}

/**
 * Check balance from indexer (returns the confirmed balance, or null if unreachable)
 */
async function checkBalance() {
  try {
    const response = await fetch(`${CONFIG.indexerUrl}/balance/${publicKey}`);
    const data = await response.json();
    return data;
  } catch (error) {
    return null;
  }
}

/**
 * Which rules are in force? Ask the indexer, fall back to the local validator constant.
 * Returns the v2 activation epoch (number) or null when v2 is not active.
 */
async function getV2ActivationEpoch() {
  try {
    const r = await fetch(`${CONFIG.indexerUrl}/stats`, { signal: AbortSignal.timeout(4000) });
    const data = await r.json();
    if (data && data.rules) return data.rules.v2ActivationEpoch;
  } catch (e) { /* fall through */ }
  return validator.NOSTRCOIN.V2_ACTIVATION_EPOCH;
}

const currentEpochNow = () => Math.floor((Date.now() - GENESIS) / EPOCH_MS);

/**
 * v1: mine a single block - stop at the first valid hash
 */
async function mineBlock(targetEpoch) {
  const target = '0'.repeat(CONFIG.difficulty);
  let attempts = 0;
  const startTime = Date.now();

  const spinners = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let spinnerIndex = 0;

  while (mining) {
    const nonce = crypto.randomBytes(8).toString('hex');

    const event = {
      kind: CONFIG.eventKind,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ['protocol', CONFIG.protocolTag],
        ['difficulty', CONFIG.difficulty.toString()],
        ['nonce', nonce]
      ],
      content: miningMessage,
      pubkey: publicKey
    };

    // Calculate event ID
    const serialized = JSON.stringify([
      0,
      event.pubkey,
      event.created_at,
      event.kind,
      event.tags,
      event.content
    ]);
    const eventId = sha256(serialized);

    const currentEpoch = currentEpochNow();

    // Check if we've moved to a new epoch
    if (currentEpoch !== targetEpoch) {
      process.stdout.write('\r' + ' '.repeat(80) + '\r');
      return false;
    }

    attempts++;
    stats.attempts++;

    // Update display every 1000 attempts
    if (attempts % 1000 === 0) {
      const elapsed = (Date.now() - startTime) / 1000;
      const hashRate = Math.round(attempts / elapsed);
      spinnerIndex = (spinnerIndex + 1) % spinners.length;
      process.stdout.write(
        `\r${spinners[spinnerIndex]} Mining epoch ${currentEpoch} | ` +
        `${attempts.toLocaleString()} attempts | ` +
        `${hashRate.toLocaleString()} H/s`
      );
    }

    // Check if valid proof-of-work
    if (eventId.startsWith(target)) {
      const elapsed = (Date.now() - startTime) / 1000;
      process.stdout.write('\r' + ' '.repeat(80) + '\r');
      console.log(`✨ BLOCK FOUND! Event ID: ${eventId}`);
      console.log(`   Attempts: ${attempts.toLocaleString()} | Time: ${elapsed.toFixed(2)}s`);
      console.log(`   Message: "${miningMessage}"`);

      // Sign the event properly with nostr-tools
      event.id = eventId;
      const signedEvent = finalizeEvent(event, privateKey);

      console.log('📡 Publishing to relays...');
      const successful = await publishToRelays(signedEvent);
      console.log(`   Published to ${successful}/${CONFIG.relays.length} relays`);

      stats.blocksFound++;
      stats.lastBlockTime = new Date().toLocaleString();

      // Wait 5 seconds for indexer to process
      console.log('⏳ Waiting for indexer to process...');
      await new Promise(resolve => setTimeout(resolve, 5000));

      const b = await checkBalance();
      if (b !== null) {
        console.log(`💰 Current balance: ${b.balance} NSTC`);
      } else {
        console.log('⚠️ Could not fetch balance from indexer');
      }

      return true;
    }
  }

  return false;
}

/**
 * v2: hash for the whole epoch, keep the lowest valid id, publish it just before the epoch ends.
 * opts.deadlineMs / opts.publish are for tests.
 */
async function mineBlockV2(targetEpoch, opts = {}) {
  const target = '0'.repeat(CONFIG.difficulty);
  const epochEnd = validator.epochEndMs(targetEpoch);
  const deadline = opts.deadlineMs !== undefined ? opts.deadlineMs : epochEnd - CONFIG.v2StopBeforeEndMs;
  const publish = opts.publish || publishToRelays;
  const startTime = Date.now();
  const spinners = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let spinnerIndex = 0;
  let attempts = 0;
  let best = null;   // { id, created_at, tags }

  while (mining && Date.now() < deadline) {
    const created_at = Math.floor(Date.now() / 1000);
    if (validator.getEpoch(created_at * 1000) !== targetEpoch) break;   // epoch rolled over under us

    const prefix = crypto.randomBytes(6).toString('hex');                // unique per batch; counter makes each attempt unique
    for (let i = 0; i < 4000; i++) {
      const tags = [
        ['protocol', CONFIG.protocolTag],
        ['difficulty', CONFIG.difficulty.toString()],
        ['nonce', prefix + i.toString(16)],
        ['d', String(targetEpoch)]
      ];
      const id = sha256(JSON.stringify([0, publicKey, created_at, CONFIG.eventKind, tags, miningMessage]));
      if (id.startsWith(target) && (!best || id < best.id)) {
        best = { id, created_at, tags };
        process.stdout.write('\r' + ' '.repeat(80) + '\r');
        console.log(`   ⭐ New best for epoch ${targetEpoch}: ${id.slice(0, 16)}…`);
      }
    }
    attempts += 4000;
    stats.attempts += 4000;

    const elapsed = (Date.now() - startTime) / 1000;
    const hashRate = Math.round(attempts / Math.max(elapsed, 0.001));
    const left = Math.max(0, Math.round((deadline - Date.now()) / 1000));
    spinnerIndex = (spinnerIndex + 1) % spinners.length;
    process.stdout.write(
      `\r${spinners[spinnerIndex]} Epoch ${targetEpoch} | ${attempts.toLocaleString()} attempts | ` +
      `${hashRate.toLocaleString()} H/s | best ${best ? best.id.slice(0, 10) + '…' : 'none yet'} | ${left}s left   `
    );
    await new Promise(r => setImmediate(r));   // let Ctrl+C and timers run
  }
  process.stdout.write('\r' + ' '.repeat(100) + '\r');

  if (!best) {
    console.log(`⏹️  Epoch ${targetEpoch}: no valid block found (${attempts.toLocaleString()} attempts)`);
    return false;
  }
  if (!mining) return false;

  console.log(`✨ BEST BLOCK for epoch ${targetEpoch}: ${best.id}`);
  console.log(`   Attempts: ${attempts.toLocaleString()} | Message: "${miningMessage}"`);
  const event = { kind: CONFIG.eventKind, created_at: best.created_at, tags: best.tags, content: miningMessage, pubkey: publicKey };
  const signed = finalizeEvent(event, privateKey);
  if (signed.id !== best.id) {
    console.log('❌ Signed id does not match the mined id — not publishing');
    return false;
  }

  console.log('📡 Publishing to relays...');
  const successful = await publish(signed);
  console.log(`   Published to ${successful}/${CONFIG.relays.length} relays`);
  stats.blocksFound++;
  stats.lastBlockTime = new Date().toLocaleString();
  console.log(`🕒 Under rules v2 the reward is confirmed once epoch ${targetEpoch} closes (~2 min after it ends)`);
  console.log('   and only if no other miner submitted a lower hash.');
  return signed;
}

/**
 * Continuous mining loop
 */
async function startMining() {
  mining = true;
  stats.startTime = new Date().toLocaleString();

  console.log('\n🚀 Starting epoch-aware continuous mining...');
  console.log(`👤 Public key: ${publicKey.substring(0, 16)}...`);
  console.log(`💬 Block message: "${miningMessage}"\n`);

  while (mining) {
    const currentEpoch = currentEpochNow();
    const nextEpochStart = GENESIS + (currentEpoch + 1) * EPOCH_MS;

    const act = await getV2ActivationEpoch();
    const useV2 = act !== null && act !== undefined && currentEpoch >= act;

    if (useV2) {
      console.log(`⛏️  Epoch ${currentEpoch}: rules v2 (best hash wins) — hashing until ${new Date(nextEpochStart - CONFIG.v2StopBeforeEndMs).toLocaleTimeString()}`);
      await mineBlockV2(currentEpoch);
      const b = await checkBalance();
      if (b !== null) console.log(`💰 Confirmed balance: ${b.balance} NSTC${b.pending ? ` (pending ${b.pending >= 0 ? '+' : ''}${b.pending})` : ''}`);
    } else {
      if (act !== null && act !== undefined) console.log(`ℹ️  Rules v2 start at epoch ${act} (${act - currentEpoch} epochs from now)`);
      await mineBlock(currentEpoch);
    }

    // Always wait for next epoch
    const waitMs = nextEpochStart - Date.now();
    if (waitMs > 0 && mining) {
      console.log(`⏸️ Waiting ${(waitMs / 1000).toFixed(0)}s for epoch ${currentEpoch + 1}...`);
      await new Promise(r => setTimeout(r, waitMs + 1000));
    }
  }
}

/**
 * Display statistics
 */
function displayStats() {
  console.log('\n📊 Mining Statistics:');
  console.log(`   Started: ${stats.startTime}`);
  console.log(`   Blocks submitted: ${stats.blocksFound}`);
  console.log(`   Total attempts: ${stats.attempts.toLocaleString()}`);
  if (stats.lastBlockTime) {
    console.log(`   Last block: ${stats.lastBlockTime}`);
  }
  console.log('');
}

/**
 * Parse command line arguments
 */
function parseArgs() {
  const args = process.argv.slice(2);

  // Look for --message or -m flag
  const messageIndex = args.indexOf('--message');
  const mIndex = args.indexOf('-m');

  if (messageIndex !== -1 && args[messageIndex + 1]) {
    miningMessage = args[messageIndex + 1];
  } else if (mIndex !== -1 && args[mIndex + 1]) {
    miningMessage = args[mIndex + 1];
  }

  // Validate message length (280 chars max, like Twitter)
  if (miningMessage.length > 280) {
    console.log('⚠️  Warning: Message truncated to 280 characters');
    miningMessage = miningMessage.substring(0, 280);
  }
}

/**
 * Main entry point
 */
async function main() {
  console.log('╔═══════════════════════════════════════╗');
  console.log('║   Nostrcoin Continuous Miner v0.1.0   ║');
  console.log('╚═══════════════════════════════════════╝\n');

  parseArgs();

  if (!privateKeyHex) {
    console.log('❌ Missing NOSTR_PRIVATE_KEY_HEX environment variable.');
    console.log('   Set it in your .env file.\n');
    process.exit(1);
  }

  privateKeyHex = privateKeyHex.trim();

  if (!/^[0-9a-fA-F]{64}$/.test(privateKeyHex)) {
    console.log('\n❌ Invalid private key. Must be exactly 64 hex characters.');
    process.exit(1);
  }

  try {
    privateKey = hexToBytes(privateKeyHex);
    const { getPublicKey } = require('nostr-tools/pure');
    publicKey = getPublicKey(privateKey);

    console.log(`✓ Public key derived: ${publicKey.substring(0, 16)}...`);
    console.log(`✓ Public key length: ${publicKey.length}\n`);
  } catch (error) {
    console.log('\n❌ Invalid private key:', error.message);
    process.exit(1);
  }

  // Handle Ctrl+C
  process.on('SIGINT', () => {
    console.log('\n\n🛑 Stopping miner...\n');
    mining = false;
    displayStats();
    process.exit(0);
  });

  // Check connection to indexer
  console.log('🔍 Checking connection to indexer...');
  const b = await checkBalance();
  if (b !== null) {
    console.log('✓ Connected to indexer');
    console.log(`💰 Current balance: ${b.balance} NSTC\n`);
  } else {
    console.log('⚠️ Could not connect to indexer, but mining will continue\n');
  }

  await startMining();
}

if (require.main === module) {
  main().catch(error => {
    console.error('Fatal error:', error);
    process.exit(1);
  });
}

module.exports = {
  CONFIG, mineBlockV2, getV2ActivationEpoch,
  _setKeys: (sk, pk) => { privateKey = sk; publicKey = pk; },
  _setMining: v => { mining = v; }
};
