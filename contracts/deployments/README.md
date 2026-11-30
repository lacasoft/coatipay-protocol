# Deployments

Deployed contract addresses per network.

## Files

- `sepolia.json` — Base Sepolia deployment (testnet, chain 84532)
- `mainnet.json` — Base mainnet deployment (TBD, blocked on external audit)

These files are written by hand after each deployment and checked against the
chain. No service reads them at startup: the API and the node daemon carry the
addresses in their own configuration.

## Format

```json
{
  "schemaVersion": 2,
  "chain": "base-sepolia",
  "chainId": 84532,
  "activeDeployment": {
    "name": "ADR-009",
    "deployer": "0x...",
    "contracts": {
      "settlementHub": {
        "address": "0x...",
        "deployBlock": 49897658,
        "deployedAt": "2026-10-25T04:10:00Z",
        "deployTx": "0x...",
        "runtimeCodeHash": "0x...",
        "sourceCommit": "82cceb3",
        "basescan": "https://..."
      }
    },
    "parameters": { "usdc": "0x...", "protocolFeeBps": 150 },
    "roles": { "treasury": "0x...", "guardian": "0x..." }
  },
  "history": [
    { "name": "...", "replacedAt": "...", "reason": "...", "contracts": {} }
  ]
}
```

- `activeDeployment` is what is in use now: `stakeManager`, `nodeRegistry`,
  `intentSignerGate` and `settlementHub`.
- `history` is what was replaced, newest first. An address is in one or the
  other, never in both.
- `runtimeCodeHash` is the keccak256 of the code on chain (`cast codehash`).
- `sourceCommit` is the commit the contract was built from.

## Check

```bash
cd protocol
npm run check:despliegues               # manifest vs. chain
npm run check:despliegues -- --fuente   # also this checkout's build (run `forge build` first)
```

It prints `MATCH` or `MISMATCH` for each value and exits with 1 on a mismatch.
Differences in the source are a warning, unless `--estricto` is given: a contract
fix is merged before it is deployed. CI runs the second form.

## After a deployment

1. Move the replaced contracts to `history`, with `replacedAt` and `reason`.
2. Write the new ones in `activeDeployment`.
3. Run the check.
