#!/usr/bin/env node
/*
 * toadz-baseuri.mjs — prepare, rehearse and verify ONE Safe transaction:
 *
 *   CrypToadz (0x1CB1…49C6).setBaseURI("web3://<CrypToadzChained>:1/tokenURI/")
 *
 * after which every token's tokenURI is an ERC-4804 web3:// URL that resolves,
 * in auto mode, to CrypToadzChained.tokenURI(id) — metadata and art from chain.
 *
 *   node toadz-baseuri.mjs              preflight mainnet, rehearse on an anvil
 *                                       fork (apply AND rollback, through the real
 *                                       Safe contract), then write the files and
 *                                       print the hashes the signers check
 *   node toadz-baseuri.mjs verify       after the Safe executes: confirm mainnet
 *
 *   --samples 1,2,4911   token ids to render in the rehearsal (default below)
 *   --nonce N            Safe nonce to hash for (default: the Safe's current one)
 *
 * THIS TOOL NEVER SIGNS AND NEVER SENDS TO MAINNET. It holds no key. Every write
 * it makes goes to a local anvil fork that is thrown away. What it produces is a
 * Safe Transaction Builder file plus the hashes to compare on the hardware wallet.
 *
 * Needs foundry (anvil, cast) on PATH and MAINNET_RPC_URL in .env.
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// ---- the change, in full ------------------------------------------------------
const TOADZ = "0x1CB1A5e65610AEFF2551A50f76a87a7d3fB649C6";   // original CrypToadz ERC-721
const CHAINED = "0xE8D8C0A6f174e08C44aB399b7CE810Bc4Dce096A"; // CrypToadzChained renderer
const SAFE = "0x794B675C0E69fE8F586909ca98915243CF689672";    // owner of TOADZ (Safe 1.3.0)
const OLD_BASE = "https://arweave.net/OVAmf1xgB6atP0uZg1U0fMd0Lw6DlsVqdvab-WTXZ1Q/";
const NEW_BASE = `web3://${CHAINED}:1/tokenURI/`;
// One id per path through CrypToadzChained.tokenURI: built short, built+delta,
// built tall, tall+delta, custom image, heaviest-class animation, last id.
const DEFAULT_SAMPLES = [1, 2, 9, 66, 123, 4911, 6969];

const ROOT = dirname(fileURLToPath(import.meta.url));
const OUT = join(ROOT, "out");
const ZERO = "0x0000000000000000000000000000000000000000";
const SAFE_TX_TYPEHASH = "0xbb8310d486368db6bd6f849402fdd73ad53d316b5a4b2644ad6efe0f941286d8";
const EXECUTION_SUCCESS = "0x442e715f626346e8c54381002da614f62bee8d27386535b2521ec8540898556e";
const HUGE_GAS = "3000000000"; // the renderer needs 27M–210M gas per call

const argv = process.argv.slice(2);
const command = argv[0] && !argv[0].startsWith("--") ? argv.shift() : "prepare";
let anvil = null;
function die(m) { if (anvil) anvil.kill(); console.error(`\nFAILED: ${m}`); process.exit(1); }
function opt(n) {
  const i = argv.indexOf(`--${n}`);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("--")) die(`--${n} needs a value`);
  return v;
}
{
  if (!["prepare", "verify"].includes(command)) die(`unknown command "${command}" (prepare, verify)`);
  const bad = argv.filter((a, i) => !["--samples", "--nonce"].includes(a) && !["--samples", "--nonce"].includes(argv[i - 1]));
  if (bad.length) die(`unknown argument(s): ${bad.join(" ")}  (accepted: --samples 1,2,3  --nonce N)`);
}
const SAMPLES = (() => {
  const s = opt("samples");
  if (s === undefined) return DEFAULT_SAMPLES;
  if (!/^[0-9]+(,[0-9]+)*$/.test(s)) die("--samples needs comma-separated token ids, e.g. --samples 1,4911");
  return s.split(",").map(Number);
})();

// .env; a real shell variable still wins. The RPC is never a flag and never printed.
if (existsSync(join(ROOT, ".env"))) {
  for (const line of readFileSync(join(ROOT, ".env"), "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || m[1] in process.env) continue;
    process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
const MAINNET = process.env.MAINNET_RPC_URL || die("MAINNET_RPC_URL is not set (copy .env.example to .env)");
const mask = (s) => String(s).split(MAINNET).join("<MAINNET_RPC_URL>");

// ---- cast helpers -------------------------------------------------------------
function cast(args, { soft = false } = {}) {
  try {
    return execFileSync("cast", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 }).trim();
  } catch (e) {
    const msg = String(e.stderr || e.stdout || e.message || "").trim().split("\n").slice(0, 3).join("\n  ");
    if (soft) return null;
    return die(`cast ${mask(args.join(" ")).slice(0, 300)}\n  ${mask(msg) || "no output"}`);
  }
}
const unq = (s) => (s === null ? null : s.replace(/^"|"$/g, ""));
const call = (rpc, to, sig, ...a) => unq(cast(["call", to, sig, ...a, "--rpc-url", rpc]));
const tryCall = (rpc, to, sig, ...a) => unq(cast(["call", to, sig, ...a, "--rpc-url", rpc], { soft: true }));
const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const ok = (m) => console.log(`  ok    ${m}`);
const info = (m) => console.log(`        ${m}`);
const warn = (m) => console.log(`  WARN  ${m}`);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// ---- the Safe transaction -----------------------------------------------------
const calldata = (uri) => cast(["calldata", "setBaseURI(string)", uri]);
function safeTx(rpc, uri, nonce) {
  const data = calldata(uri);
  const fields = [TOADZ, "0", data, "0", "0", "0", "0", ZERO, ZERO, String(nonce)];
  const safeTxHash = call(rpc, SAFE,
    "getTransactionHash(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,uint256)(bytes32)", ...fields);
  // The two values a Ledger shows when it cannot decode the Safe transaction.
  const domainHash = call(rpc, SAFE, "domainSeparator()(bytes32)");
  const messageHash = cast(["keccak", cast(["abi-encode",
    "f(bytes32,address,uint256,bytes32,uint8,uint256,uint256,uint256,address,address,uint256)",
    SAFE_TX_TYPEHASH, TOADZ, "0", cast(["keccak", data]), "0", "0", "0", "0", ZERO, ZERO, String(nonce)])]);
  // Independent recomputation: the hash the Safe contract reports must equal
  // keccak(0x19 0x01 ‖ domain ‖ message), or one of the three is wrong.
  const again = cast(["keccak", `0x1901${domainHash.slice(2)}${messageHash.slice(2)}`]);
  if (!eq(again, safeTxHash)) die(`safeTxHash mismatch: contract says ${safeTxHash}, recomputed ${again}`);
  return { to: TOADZ, value: "0", data, operation: 0, nonce: Number(nonce), safeTxHash, domainHash, messageHash, fields };
}

function builderFile(uri, name, description) {
  return {
    version: "1.0",
    chainId: "1",
    createdAt: Date.now(),
    meta: { name, description, txBuilderVersion: "1.16.5", createdFromSafeAddress: SAFE, createdFromOwnerAddress: "" },
    transactions: [{
      to: TOADZ,
      value: "0",
      data: null,
      contractMethod: { inputs: [{ internalType: "string", name: "_baseURI", type: "string" }], name: "setBaseURI", payable: false },
      contractInputsValues: { _baseURI: uri },
    }],
  };
}

// ---- preflight: is mainnet in the state this change assumes? -------------------
function preflight(rpc) {
  console.log("\n=== preflight (mainnet, read-only) ===");
  if (cast(["chain-id", "--rpc-url", rpc]) !== "1") die("MAINNET_RPC_URL is not Ethereum mainnet");
  const owner = call(rpc, TOADZ, "owner()(address)");
  if (!eq(owner, SAFE)) die(`CrypToadz is owned by ${owner}, not the Safe ${SAFE}`);
  ok(`CrypToadz ${TOADZ} is owned by the Safe ${SAFE}`);

  const version = call(rpc, SAFE, "VERSION()(string)");
  const threshold = Number(call(rpc, SAFE, "getThreshold()(uint256)"));
  const owners = call(rpc, SAFE, "getOwners()(address[])").replace(/[\[\]\s]/g, "").split(",");
  const nonce = Number(call(rpc, SAFE, "nonce()(uint256)"));
  if (version !== "1.3.0") warn(`Safe version is ${version}; this tool was rehearsed against 1.3.0`);
  ok(`Safe ${version}, ${threshold}-of-${owners.length}, nonce ${nonce}`);
  for (const o of owners) info(`signer ${o}`);

  const base = call(rpc, TOADZ, "baseURI()(string)");
  if (cast(["code", CHAINED, "--rpc-url", rpc]) === "0x") die(`no contract at CrypToadzChained ${CHAINED}`);
  // web3:// auto mode is what NEW_BASE relies on: the target must NOT declare a
  // resolve mode. If resolveMode() ever answered, the URL would mean something else.
  const mode = tryCall(rpc, CHAINED, "resolveMode()(bytes32)");
  if (mode !== null && !/^0x0*$/.test(mode)) die(`CrypToadzChained declares resolveMode ${mode}; auto mode is assumed`);
  ok(`CrypToadzChained ${CHAINED} has code and no resolveMode (web3:// auto mode)`);

  // Can anyone still change what the renderer returns? Walk CrypToadzChained and
  // the contracts it delegates to; each is either not ownable or must have
  // renounced ownership. An owner anywhere could repoint part of the art.
  const tree = [["CrypToadzChained", CHAINED]];
  for (const f of ["builder", "metadata", "strings", "customImages", "customAnimations", "encoder"]) {
    tree.push([f, call(rpc, CHAINED, `${f}()(address)`)]);
  }
  for (const f of ["any", "short", "tall", "deltas", "renderer"]) tree.push([`builder.${f}`, call(rpc, tree[1][1], `${f}()(address)`)]);
  const owned = tree.map(([n, a]) => [n, a, tryCall(rpc, a, "owner()(address)")]).filter(([, , o]) => o !== null && !eq(o, ZERO));
  if (owned.length) for (const [n, a, o] of owned) warn(`${n} ${a} is still owned by ${o} and can be changed`);
  else ok(`renderer is frozen: none of its ${tree.length} contracts has an owner`);
  return { owners, threshold, nonce, base, version };
}

// ---- web3:// auto-mode resolution, the way an ERC-4804 client does it ----------
function resolveWeb3(rpc, url) {
  const m = url.match(/^web3:\/\/(0x[0-9a-fA-F]{40})(?::([0-9]+))?\/([A-Za-z_][A-Za-z0-9_]*)\/([0-9]+)$/);
  if (!m) die(`not a web3:// auto-mode URL this tool understands: ${url}`);
  if ((m[2] ?? "1") !== "1") die(`web3:// URL targets chain ${m[2]}, expected 1: ${url}`);
  // Auto mode: a numeric path segment is a uint256 argument; with no ?returns=
  // the result is ABI-decoded as bytes, which is byte-identical to a string.
  return call(rpc, m[1], `${m[3]}(uint256)(string)`, m[4], "--gas-limit", HUGE_GAS);
}
function readMetadata(uri, id) {
  const p = "data:application/json;base64,";
  if (!uri.startsWith(p)) die(`token ${id}: renderer did not return ${p}… (got ${uri.slice(0, 60)})`);
  let json;
  try { json = JSON.parse(Buffer.from(uri.slice(p.length), "base64").toString("utf8")); }
  catch (e) { die(`token ${id}: metadata is not valid JSON (${e.message})`); }
  if (typeof json.image !== "string" || !json.image.startsWith("data:image/")) die(`token ${id}: image is not an on-chain data:image/ URI`);
  if (!Array.isArray(json.attributes) || !json.attributes.length) die(`token ${id}: no attributes`);
  return json;
}
const traitSet = (attrs) => attrs.map((a) => `${a.trait_type}=${a.value}`).sort();

// ---- rehearsal ----------------------------------------------------------------
const freePort = () => new Promise((res, rej) => {
  const s = createServer();
  s.once("error", rej);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); });
});

async function startFork() {
  const block = Number(cast(["block-number", "--rpc-url", MAINNET])) - 3; // a few back, so the provider has it everywhere
  const port = await freePort();
  const rpc = `http://127.0.0.1:${port}`;
  anvil = spawn("anvil", ["--fork-url", MAINNET, "--fork-block-number", String(block), "--port", String(port),
    "--gas-limit", HUGE_GAS, "--silent"], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "", exited = false;
  anvil.stderr.on("data", (d) => { stderr += d; });
  anvil.on("error", (e) => { stderr += e.message; exited = true; });
  anvil.on("exit", () => { exited = true; });
  process.on("exit", () => anvil && anvil.kill());
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 500)); // async, so anvil's exit and stderr are seen
    if (exited) return die(`anvil exited before it was ready (is foundry installed?)\n  ${mask(stderr.trim().split("\n")[0] || "no output")}`);
    if (cast(["chain-id", "--rpc-url", rpc], { soft: true }) === "1") return { rpc, block };
  }
  return die("anvil did not come up within 60s");
}

/// Push one setBaseURI through the REAL Safe on the fork: `threshold` owners
/// approve the hash on-chain, then execTransaction runs with those approvals.
/// No key is involved and the Safe's own signature checks are what pass or fail.
function execViaSafe(rpc, uri, state) {
  const nonce = Number(call(rpc, SAFE, "nonce()(uint256)"));
  const tx = safeTx(rpc, uri, nonce);
  const approvers = [...state.owners].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)).slice(0, state.threshold);
  for (const o of approvers) {
    cast(["rpc", "anvil_impersonateAccount", o, "--rpc-url", rpc]);
    cast(["rpc", "anvil_setBalance", o, "0x56BC75E2D63100000", "--rpc-url", rpc]);
    cast(["send", SAFE, "approveHash(bytes32)", tx.safeTxHash, "--from", o, "--unlocked", "--rpc-url", rpc]);
  }
  // Pre-approved-hash signature: r = owner, s = 0, v = 1, owners ascending.
  const sigs = `0x${approvers.map((o) => `${o.slice(2).toLowerCase().padStart(64, "0")}${"0".repeat(64)}01`).join("")}`;
  const receipt = JSON.parse(cast(["send", SAFE,
    "execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes)",
    ...tx.fields.slice(0, 9), sigs, "--from", approvers[0], "--unlocked", "--rpc-url", rpc, "--json"]));
  if (receipt.status !== "0x1") die("execTransaction reverted on the fork");
  if (!receipt.logs.some((l) => l.topics[0] === EXECUTION_SUCCESS)) die("execTransaction mined without ExecutionSuccess");
  if (Number(call(rpc, SAFE, "nonce()(uint256)")) !== nonce + 1) die("Safe nonce did not advance");
  return { tx, gasUsed: Number(receipt.gasUsed) };
}

async function rehearse(state) {
  const { rpc, block } = await startFork();
  console.log(`\n=== rehearsal on an anvil fork of mainnet block ${block} ===`);

  // What each sample returns today, and what Arweave serves for it: the
  // reference the on-chain metadata is compared against.
  const before = {};
  for (const id of SAMPLES) {
    const uri = call(rpc, TOADZ, "tokenURI(uint256)(string)", String(id));
    if (uri !== OLD_BASE + id) die(`token ${id}: tokenURI is ${uri}, expected ${OLD_BASE + id}`);
    let arweave = null;
    try {
      const r = await fetch(uri, { signal: AbortSignal.timeout(30000) });
      if (r.ok) arweave = await r.json();
    } catch { /* comparison is skipped for this token and reported below */ }
    before[id] = { uri, arweave };
  }

  const apply = execViaSafe(rpc, NEW_BASE, state);
  ok(`apply: Safe executed setBaseURI through ${state.threshold} owner approvals (${apply.gasUsed.toLocaleString()} gas)`);
  if (call(rpc, TOADZ, "baseURI()(string)") !== NEW_BASE) die("baseURI() is not the new value after apply");
  if (!eq(call(rpc, TOADZ, "owner()(address)"), SAFE)) die("ownership changed during apply");

  const results = [];
  for (const id of SAMPLES) {
    const uri = call(rpc, TOADZ, "tokenURI(uint256)(string)", String(id));
    if (uri !== NEW_BASE + id) die(`token ${id}: tokenURI is ${uri}, expected ${NEW_BASE + id}`);
    const json = readMetadata(resolveWeb3(rpc, uri), id);
    const ref = before[id].arweave;
    let compared = "arweave unreachable, not compared";
    if (ref) {
      if (json.name !== ref.name) die(`token ${id}: name "${json.name}" differs from Arweave "${ref.name}"`);
      const a = traitSet(json.attributes), b = traitSet(ref.attributes || []);
      if (a.join("|") !== b.join("|")) {
        die(`token ${id}: traits differ from Arweave\n  on-chain: ${a.join(", ")}\n  arweave:  ${b.join(", ")}`);
      }
      compared = `name + ${a.length} traits match Arweave`;
    }
    const mime = json.image.slice(5, json.image.indexOf(";"));
    ok(`token ${String(id).padEnd(7)} -> "${json.name}", ${mime} ${Math.round(json.image.length / 1024)} KB, ${compared}`);
    results.push({ id, tokenURI: uri, name: json.name, image: mime, imageChars: json.image.length, traits: json.attributes.length, compared });
  }

  // The undo, rehearsed the same way: after it, every sample must return
  // exactly what it returned before.
  const rollback = execViaSafe(rpc, OLD_BASE, state);
  for (const id of SAMPLES) {
    const uri = call(rpc, TOADZ, "tokenURI(uint256)(string)", String(id));
    if (uri !== before[id].uri) die(`rollback: token ${id} returns ${uri}, expected ${before[id].uri}`);
  }
  ok(`rollback: Safe restored the Arweave base URI; all ${SAMPLES.length} samples return their original tokenURI`);
  anvil.kill(); anvil = null;
  return { block, results, applyGas: apply.gasUsed, rollbackGas: rollback.gasUsed };
}

// ---- commands -----------------------------------------------------------------
async function prepare() {
  console.log("toadz-baseuri: prepare (no key, nothing is sent to mainnet)");
  const state = preflight(MAINNET);
  if (state.base === NEW_BASE) { console.log("\nAlready applied: baseURI() is the web3:// value. Run `verify`."); return; }
  if (state.base !== OLD_BASE) die(`baseURI() is "${state.base}", not the Arweave value this tool expects`);
  ok(`current baseURI is the Arweave value`);

  const rehearsal = await rehearse(state);

  const nonce = opt("nonce") !== undefined ? Number(opt("nonce")) : state.nonce;
  const tx = safeTx(MAINNET, NEW_BASE, nonce);
  mkdirSync(OUT, { recursive: true });
  const applyFile = join(OUT, "apply.safe-tx-builder.json");
  const rollbackFile = join(OUT, "rollback.safe-tx-builder.json");
  writeFileSync(applyFile, JSON.stringify(builderFile(NEW_BASE, "CrypToadz: serve metadata on-chain",
    `setBaseURI("${NEW_BASE}") on CrypToadz ${TOADZ}`), null, 2) + "\n");
  writeFileSync(rollbackFile, JSON.stringify(builderFile(OLD_BASE, "CrypToadz: restore Arweave metadata",
    `setBaseURI("${OLD_BASE}") on CrypToadz ${TOADZ}`), null, 2) + "\n");
  writeFileSync(join(OUT, "rehearsal.json"), JSON.stringify({
    rehearsedAt: new Date().toISOString(), forkBlock: rehearsal.block, safe: SAFE, safeVersion: state.version,
    threshold: state.threshold, owners: state.owners, oldBase: OLD_BASE, newBase: NEW_BASE,
    transaction: { to: tx.to, value: tx.value, data: tx.data, operation: tx.operation, nonce: tx.nonce,
      safeTxHash: tx.safeTxHash, domainHash: tx.domainHash, messageHash: tx.messageHash },
    applyGas: rehearsal.applyGas, rollbackGas: rehearsal.rollbackGas, samples: rehearsal.results,
  }, null, 2) + "\n");

  console.log(`
=== REHEARSAL PASSED — what the Safe signers do ===

  1. Open the Safe ${SAFE} at app.safe.global
     Apps -> Transaction Builder -> load  out/apply.safe-tx-builder.json
  2. Check the single transaction before creating it:
       to         ${tx.to}
       value      0
       method     setBaseURI(string)
       _baseURI   ${NEW_BASE}
       data       ${tx.data}
  3. Each signer compares what their wallet shows against (Safe nonce ${tx.nonce}):
       safeTxHash   ${tx.safeTxHash}
       domain hash  ${tx.domainHash}
       message hash ${tx.messageHash}
     A different hash means a different transaction or a different nonce. Do not sign it.
  4. ${state.threshold} of ${state.owners.length} sign, one executes, then run:  node toadz-baseuri.mjs verify

  Undo, any time while the Safe owns the contract: out/rollback.safe-tx-builder.json
  (rehearsed above; restores ${OLD_BASE})

  These hashes are for nonce ${tx.nonce}. If the Safe executes anything else first,
  re-run this command (or pass --nonce N) to get the hashes for the new nonce.`);
}

function verify() {
  console.log("toadz-baseuri: verify (mainnet, read-only)");
  if (cast(["chain-id", "--rpc-url", MAINNET]) !== "1") die("MAINNET_RPC_URL is not Ethereum mainnet");
  const base = call(MAINNET, TOADZ, "baseURI()(string)");
  if (base === OLD_BASE) { console.log("\n  NOT APPLIED: baseURI() is still the Arweave value."); process.exit(2); }
  if (base !== NEW_BASE) die(`baseURI() is "${base}" — neither the Arweave value nor the intended web3:// value`);
  ok(`baseURI() = ${base}`);
  if (!eq(call(MAINNET, TOADZ, "owner()(address)"), SAFE)) die("CrypToadz is no longer owned by the Safe");
  ok("CrypToadz is still owned by the Safe (rollback remains possible)");
  for (const id of SAMPLES) {
    const uri = call(MAINNET, TOADZ, "tokenURI(uint256)(string)", String(id));
    if (uri !== NEW_BASE + id) die(`token ${id}: tokenURI is ${uri}`);
    ok(`tokenURI(${id}) = ${uri}`);
  }
  console.log("\nAPPLIED. Marketplaces keep their cached metadata until each token is re-fetched;\nthe contract emits no event announcing the change.");
}

if (command === "verify") verify(); else await prepare();
