# cryptoadz-baseuri

One Safe transaction moves CrypToadz metadata and art on-chain:

```
CrypToadz 0x1CB1A5e65610AEFF2551A50f76a87a7d3fB649C6
  .setBaseURI("web3://0xE8D8C0A6f174e08C44aB399b7CE810Bc4Dce096A:1/tokenURI/")
```

After it, `tokenURI(id)` returns `web3://0xE8D8…096A:1/tokenURI/<id>`, an
ERC-4804 URL that resolves (auto mode) to `CrypToadzChained.tokenURI(id)`.
Today it returns `https://arweave.net/OVAmf1xgB6atP0uZg1U0fMd0Lw6DlsVqdvab-WTXZ1Q/<id>`.

This repo is the tool that rehearses that transaction and prepares it for the
Safe's signers. **It never signs and never sends to mainnet. It holds no key.**

## Use

Needs [foundry](https://getfoundry.sh) (`anvil`, `cast`) and Node 20+. No npm install.

```
cp .env.example .env        # set MAINNET_RPC_URL
node toadz-baseuri.mjs      # preflight + rehearse + write the signer files
```

Then, after the Safe has executed:

```
node toadz-baseuri.mjs verify
```

## What `node toadz-baseuri.mjs` does

1. **Preflight, on mainnet, read-only.** The Safe owns CrypToadz; the Safe's
   version, threshold, signers and nonce; the base URI is still the Arweave
   value; CrypToadzChained has code and declares no `resolveMode` (so the URL is
   read in auto mode); none of the renderer's contracts has an owner who could
   change the art later.
2. **Rehearsal, on a throwaway anvil fork of current mainnet.** The transaction
   goes through the real Safe contract: `threshold` owners are impersonated to
   call `approveHash`, then `execTransaction` runs. For each sample token it then
   - reads `tokenURI(id)` from the original contract,
   - resolves that `web3://` URL the way an ERC-4804 client does,
   - checks the result is valid JSON with an on-chain `data:image/` image,
   - checks the name and traits equal what Arweave serves today.
3. **Rollback rehearsal.** A second Safe transaction restores the Arweave base
   URI, and every sample must return exactly its original `tokenURI`.
4. **Output**, only if everything above passed, in `out/`:
   - `apply.safe-tx-builder.json`: load in the Safe app's Transaction Builder
   - `rollback.safe-tx-builder.json`: the undo, same way
   - `rehearsal.json`: the fork block, hashes and per-token results

It also prints the `safeTxHash`, domain hash and message hash for the Safe's
current nonce. Signers compare these with what their wallet displays. The
`safeTxHash` is read from the Safe contract and recomputed independently; the
tool stops if the two disagree.

Options: `--samples 1,2,4911` to change the tokens rendered, `--nonce N` to
print hashes for a different Safe nonce.

Default samples cover each path through the renderer: built short (1), built
with a delta patch (2), built tall (9), tall with a delta patch (66), custom
image (123), a 585 KB custom animation (4911) and the last id (6969).

## What this does not prove

- **Marketplace behaviour.** The rehearsal shows the chain returns the right
  thing. Whether OpenSea or anyone else resolves and refreshes it is a separate
  question; see the live probe tokens at
  https://etherscan.io/address/0x89e485F7B1fAC85BbD536CB53CEAD2b461eF7a41. The contract emits
  no event when the base URI changes, so marketplaces keep cached metadata until
  each token is re-fetched.
- **Every token.** Seven samples are rendered, not the whole collection.
- **The Safe web UI.** The Transaction Builder file follows the app's batch
  format but has not been loaded into the live UI from here. The printed `to`,
  `data` and hashes are the source of truth; if the import looks wrong, enter
  the transaction by hand and compare against them.

## Reversibility

`setBaseURI` has no lock in the original contract, so the Safe can restore the
Arweave value at any time with `rollback.safe-tx-builder.json`. That stops being
true only if the Safe gives up ownership of the contract.
