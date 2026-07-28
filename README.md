# contract-info

One-shot smart contract inspector for **any EVM chain**. Give it an address + chain, get back:
verified source code, ABI (readable function/event list), key on-chain state (token metadata,
owner, proxy implementation, balance), and deployment info — no manual `cast` commands needed.

## Usage

### Web UI

```bash
node server.mjs        # then open http://localhost:3789
```

Paste an address, type a chain name (autocomplete over all 2,600+ chains), hit **Inspect**.
Tabs for read/write functions, events, ABI JSON, browsable source files, and the raw report.
Proxies get a banner with a one-click jump to the implementation contract.

### CLI

```bash
./ci <0xaddress> <chain>          # human-readable report + saves files
./ci <0xaddress> <chain> --json   # machine-readable JSON to stdout
./ci <0xaddress> <chain> --no-save
```

`<chain>` can be a **chain ID** (`988`), a **name** (`"Stable Mainnet"`), or a common **alias**:
`ethereum`, `base`, `arbitrum`, `bsc`, `polygon`, `stable`, `robinhood`, `plasma`, `megaeth`,
`monad`, `tempo`, `hyperevm`, `sonic`, `berachain`, `unichain`, … (2,600+ chains bundled in
`chains.json` from chainid.network — refresh it anytime with:
`curl -s https://chainid.network/chains.json -o chains.json`).

## Examples

```bash
./ci 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48 ethereum   # USDC (detects proxy → tells you the impl)
./ci 0x04438A73409D0808FAE0e12DD95ec787dFD365F7 stable      # Stable chain (988)
./ci 0x06092adb7e8b6BC9Db744f282daB634eD0F7CC43 robinhood   # Robinhood Chain (4663)
```

## How it gets the data

| Data | Source (tried in order) |
|---|---|
| Source code + ABI | Blockscout API v2 → Sourcify → Etherscan v2 (needs `ETHERSCAN_API_KEY`) |
| On-chain state | Chain's public RPC (from registry): code, balance, ERC-20 metadata, `owner()`, `paused()`, EIP-1967 proxy slots, EIP-1167 minimal-proxy detection |
| Deployment | Blockscout address API → Etherscan v2 `getcontractcreation` |

Notes:
- **Stable (988)**: its explorer (stablescan.xyz) is Etherscan-style, not Blockscout — source comes via **Sourcify**, which supports the chain. Works out of the box.
- **Robinhood (4663)**: full Blockscout support. Works out of the box.
- Set `ETHERSCAN_API_KEY` (free at etherscan.io) to add Etherscan as a fallback for chains it covers.
- Proxies: the tool detects EIP-1967/EIP-1167 proxies and prints the exact command to inspect the implementation.

## Output files

Saved to `./output/<chainId>-<address>/`:
- `src/` — all verified source files
- `abi.json` — the contract ABI
- `report.json` — everything the tool found, as JSON

## Requirements

Node.js ≥ 18 (no npm dependencies). Foundry's `cast` is **not** required — the tool speaks
JSON-RPC directly.
