#!/usr/bin/env node
/**
 * contract-info — one-shot smart contract inspector for any EVM chain.
 *
 * Usage:
 *   node contract-info.mjs <address> <chain-name-or-id> [--json] [--no-save]
 *
 * Examples:
 *   node contract-info.mjs 0x1234... stable
 *   node contract-info.mjs 0x1234... 988
 *   node contract-info.mjs 0x1234... robinhood
 *   node contract-info.mjs 0x1234... ethereum
 *
 * What it does, automatically:
 *   1. Resolves the chain (RPC + explorer) from a bundled registry of 2600+ EVM chains
 *   2. Fetches verified source code + ABI (Blockscout v2 -> Sourcify -> Etherscan v2)
 *   3. Reads key on-chain state (code, balance, token metadata, owner, proxy impl)
 *   4. Pulls deployment info (deployer, creation tx)
 *   5. Prints a report and saves source files to ./output/<chain>-<address>/
 *
 * Optional: export ETHERSCAN_API_KEY to enable the Etherscan v2 multichain fallback.
 */

import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REGISTRY = join(__dirname, 'chains.json');

// ---------------------------------------------------------------- helpers

const c = {
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
};

async function fetchJson(url, opts = {}, timeoutMs = 20000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    if (!res.ok) return { _httpError: res.status };
    return await res.json();
  } catch (e) {
    return { _fetchError: String(e.message || e) };
  } finally {
    clearTimeout(t);
  }
}

// ---------------------------------------------------------------- chain resolution

function loadRegistry() {
  return JSON.parse(readFileSync(REGISTRY, 'utf8'));
}

function resolveChain(query, chains) {
  const q = String(query).trim().toLowerCase();

  // numeric chain id
  if (/^\d+$/.test(q)) {
    const hit = chains.find((ch) => ch.chainId === Number(q));
    if (hit) return { chain: hit, candidates: [] };
    return { chain: null, candidates: [] };
  }

  // exact name / shortName match first
  let hit = chains.find(
    (ch) => ch.name.toLowerCase() === q || (ch.shortName || '').toLowerCase() === q
  );
  if (hit) return { chain: hit, candidates: [] };

  // common aliases
  const aliases = {
    ethereum: 1, eth: 1, mainnet: 1,
    base: 8453, arbitrum: 42161, optimism: 10, polygon: 137,
    bsc: 56, bnb: 56, avalanche: 43114, avax: 43114,
    stable: 988, robinhood: 4663, plasma: 9745, megaeth: 4326,
    monad: 143, tempo: 4217, codex: 81224, hyperevm: 999,
    linea: 59144, scroll: 534352, blast: 81457, mantle: 5000,
    sonic: 146, berachain: 80094, unichain: 130, ink: 57073,
    sei: 1329, celo: 42220, gnosis: 100, fantom: 250, zksync: 324,
  };
  if (aliases[q]) {
    hit = chains.find((ch) => ch.chainId === aliases[q]);
    if (hit) return { chain: hit, candidates: [] };
  }

  // fuzzy: name contains query — prefer mainnets over testnets
  const matches = chains.filter((ch) => ch.name.toLowerCase().includes(q));
  const isTest = (ch) => /test|devnet|sepolia|goerli|deprecated/i.test(ch.name);
  matches.sort((a, b) => isTest(a) - isTest(b) || a.chainId - b.chainId);
  if (matches.length === 1) return { chain: matches[0], candidates: [] };
  if (matches.length > 1) return { chain: matches[0], candidates: matches.slice(0, 8) };
  return { chain: null, candidates: [] };
}

function pickRpc(chain) {
  return (chain.rpc || [])
    .filter((u) => u.startsWith('http') && !u.includes('${') && !u.includes('INFURA'))
    .slice(0, 4);
}

function pickExplorer(chain) {
  return (chain.explorers || [])[0]?.url?.replace(/\/$/, '') || null;
}

// ---------------------------------------------------------------- JSON-RPC

let rpcUrls = [];
let rpcId = 1;

async function rpc(method, params) {
  let lastErr;
  for (const url of rpcUrls) {
    const res = await fetchJson(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }),
    });
    if (res && res.result !== undefined) return res.result;
    lastErr = res?.error?.message || res?._fetchError || `HTTP ${res?._httpError}`;
  }
  throw new Error(`${method} failed on all RPCs: ${lastErr}`);
}

async function ethCall(to, data) {
  try {
    return await rpc('eth_call', [{ to, data }, 'latest']);
  } catch {
    return null;
  }
}

// minimal ABI decoding for common return types
function decodeString(hex) {
  if (!hex || hex === '0x') return null;
  const raw = hex.slice(2);
  try {
    if (raw.length === 64) {
      // bytes32-style (e.g. MKR): strip trailing zeros
      const s = Buffer.from(raw, 'hex').toString('utf8').replace(/\0+$/, '');
      return /^[\x20-\x7e]+$/.test(s) && s.length ? s : null;
    }
    const len = parseInt(raw.slice(64, 128), 16);
    const s = Buffer.from(raw.slice(128, 128 + len * 2), 'hex').toString('utf8');
    return s || null;
  } catch {
    return null;
  }
}

function decodeUint(hex) {
  if (!hex || hex === '0x') return null;
  try { return BigInt(hex); } catch { return null; }
}

function decodeAddress(hex) {
  if (!hex || hex === '0x' || hex.length < 42) return null;
  const addr = '0x' + hex.slice(-40);
  return /^0x0{40}$/.test(addr) ? null : addr;
}

function formatUnits(v, decimals) {
  if (v === null) return null;
  const d = BigInt(10) ** BigInt(decimals);
  const whole = v / d;
  const frac = (v % d).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

// ---------------------------------------------------------------- source fetching

async function fromBlockscout(explorer, address) {
  const j = await fetchJson(`${explorer}/api/v2/smart-contracts/${address}`);
  if (!j || j._httpError || j._fetchError || !j.name) return null;
  const files = {};
  const mainPath = j.file_path && j.file_path !== '.sol' ? j.file_path : `${j.name}.sol`;
  if (j.source_code) files[mainPath] = j.source_code;
  for (const f of j.additional_sources || []) files[f.file_path] = f.source_code;
  return {
    via: 'blockscout',
    name: j.name,
    compiler: j.compiler_version,
    optimization: j.optimization_enabled,
    optimizationRuns: j.optimization_runs,
    evmVersion: j.evm_version,
    license: j.license_type,
    isProxy: j.proxy_type || null,
    implementations: (j.implementations || []).map((i) => i.address || i.address_hash),
    constructorArgs: j.constructor_args || null,
    verifiedAt: j.verified_at || null,
    abi: j.abi || null,
    files,
  };
}

async function fromSourcify(chainId, address) {
  const j = await fetchJson(
    `https://sourcify.dev/server/v2/contract/${chainId}/${address}?fields=sources,abi,compilation,proxyResolution`
  );
  if (!j || j._httpError || j._fetchError || !j.match) return null;
  const files = {};
  for (const [path, src] of Object.entries(j.sources || {})) {
    files[path] = typeof src === 'string' ? src : src.content;
  }
  return {
    via: `sourcify (${j.match} match)`,
    name: j.compilation?.name || null,
    compiler: j.compilation?.compilerVersion || null,
    license: null,
    isProxy: j.proxyResolution?.isProxy ? j.proxyResolution?.proxyType : null,
    implementations: (j.proxyResolution?.implementations || []).map((i) => i.address),
    abi: j.abi || null,
    files,
  };
}

async function fromEtherscanV2(chainId, address, apiKey) {
  const base = `https://api.etherscan.io/v2/api?chainid=${chainId}&apikey=${apiKey}`;
  const j = await fetchJson(`${base}&module=contract&action=getsourcecode&address=${address}`);
  const r = j?.result?.[0];
  if (!r || !r.SourceCode) return null;
  const files = {};
  let src = r.SourceCode;
  if (src.startsWith('{{')) {
    // standard-json wrapped in extra braces
    try {
      const parsed = JSON.parse(src.slice(1, -1));
      for (const [path, o] of Object.entries(parsed.sources || {})) files[path] = o.content;
    } catch { files[`${r.ContractName}.sol`] = src; }
  } else if (src.startsWith('{')) {
    try {
      const parsed = JSON.parse(src);
      for (const [path, o] of Object.entries(parsed.sources || parsed)) {
        files[path] = o.content || o;
      }
    } catch { files[`${r.ContractName}.sol`] = src; }
  } else {
    files[`${r.ContractName}.sol`] = src;
  }
  let abi = null;
  try { abi = JSON.parse(r.ABI); } catch {}
  return {
    via: 'etherscan-v2',
    name: r.ContractName,
    compiler: r.CompilerVersion,
    optimization: r.OptimizationUsed === '1',
    optimizationRuns: Number(r.Runs) || null,
    evmVersion: r.EVMVersion,
    license: r.LicenseType,
    isProxy: r.Proxy === '1' ? 'proxy' : null,
    implementations: r.Implementation ? [r.Implementation] : [],
    constructorArgs: r.ConstructorArguments || null,
    abi,
    files,
  };
}

async function fetchDeployment(explorer, chainId, address, apiKey) {
  // Blockscout v2 address endpoint carries creation info
  if (explorer) {
    const j = await fetchJson(`${explorer}/api/v2/addresses/${address}`);
    if (j && !j._httpError && !j._fetchError && (j.creation_tx_hash || j.creation_transaction_hash)) {
      return {
        creator: j.creator_address_hash || null,
        creationTx: j.creation_tx_hash || j.creation_transaction_hash,
      };
    }
  }
  if (apiKey) {
    const j = await fetchJson(
      `https://api.etherscan.io/v2/api?chainid=${chainId}&apikey=${apiKey}&module=contract&action=getcontractcreation&contractaddresses=${address}`
    );
    const r = j?.result?.[0];
    if (r) return { creator: r.contractCreator, creationTx: r.txHash };
  }
  return null;
}

// ---------------------------------------------------------------- on-chain state

const SEL = {
  name: '0x06fdde03',
  symbol: '0x95d89b41',
  decimals: '0x313ce567',
  totalSupply: '0x18160ddd',
  owner: '0x8da5cb5b',
  getOwner: '0x893d20e8',
  paused: '0x5c975abb',
};

// EIP-1967 slots
const SLOT_IMPL = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const SLOT_ADMIN = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
const SLOT_BEACON = '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50';

async function readOnChain(address, nativeSymbol, nativeDecimals) {
  const out = {};
  const code = await rpc('eth_getCode', [address, 'latest']);
  out.hasCode = code && code !== '0x';
  out.codeSize = out.hasCode ? (code.length - 2) / 2 : 0;

  const bal = await rpc('eth_getBalance', [address, 'latest']);
  out.balance = formatUnits(BigInt(bal), nativeDecimals) + ' ' + nativeSymbol;

  if (!out.hasCode) return out;

  // EIP-1167 minimal proxy
  const m = code.match(/^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/i);
  if (m) out.minimalProxyTarget = '0x' + m[1];

  // EIP-1967 slots
  for (const [key, slot] of [['implementation', SLOT_IMPL], ['proxyAdmin', SLOT_ADMIN], ['beacon', SLOT_BEACON]]) {
    try {
      const v = await rpc('eth_getStorageAt', [address, slot, 'latest']);
      const a = decodeAddress(v);
      if (a) out[key] = a;
    } catch {}
  }

  // token-ish metadata (harmless no-ops on non-tokens)
  const [name, symbol, dec, supply, owner, getOwner, paused] = await Promise.all([
    ethCall(address, SEL.name), ethCall(address, SEL.symbol),
    ethCall(address, SEL.decimals), ethCall(address, SEL.totalSupply),
    ethCall(address, SEL.owner), ethCall(address, SEL.getOwner),
    ethCall(address, SEL.paused),
  ]);
  out.tokenName = decodeString(name);
  out.tokenSymbol = decodeString(symbol);
  const d = decodeUint(dec);
  out.tokenDecimals = d !== null && d < 78n ? Number(d) : null;
  const s = decodeUint(supply);
  if (s !== null && out.tokenDecimals !== null) {
    out.totalSupply = formatUnits(s, out.tokenDecimals);
  }
  out.owner = decodeAddress(owner) || decodeAddress(getOwner);
  if (paused && paused !== '0x') out.paused = decodeUint(paused) === 1n;

  return out;
}

// ---------------------------------------------------------------- ABI rendering

function fnSignature(item) {
  const args = (item.inputs || []).map((i) => `${i.type}${i.name ? ' ' + i.name : ''}`).join(', ');
  const rets = (item.outputs || []).map((o) => o.type).join(', ');
  const mut = item.stateMutability && item.stateMutability !== 'nonpayable' ? ` ${item.stateMutability}` : '';
  return `${item.name}(${args})${mut}${rets ? ` returns (${rets})` : ''}`;
}

function renderAbi(abi) {
  const reads = [], writes = [], events = [];
  for (const item of abi || []) {
    if (item.type === 'function') {
      (['view', 'pure'].includes(item.stateMutability) ? reads : writes).push(fnSignature(item));
    } else if (item.type === 'event') {
      const args = (item.inputs || []).map((i) => `${i.type}${i.indexed ? ' indexed' : ''}${i.name ? ' ' + i.name : ''}`).join(', ');
      events.push(`${item.name}(${args})`);
    }
  }
  return { reads: reads.sort(), writes: writes.sort(), events: events.sort() };
}

// ---------------------------------------------------------------- main

async function main() {
  const argv = process.argv.slice(2);
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  const args = argv.filter((a) => !a.startsWith('--'));
  const [address, chainQuery] = args;

  if (!address || !/^0x[0-9a-fA-F]{40}$/.test(address) || !chainQuery) {
    console.error('Usage: contract-info <0xaddress> <chain-name-or-id> [--json] [--no-save]');
    console.error('Examples: contract-info 0xabc... stable | robinhood | 988 | ethereum | base');
    process.exit(1);
  }

  const chains = loadRegistry();
  const { chain, candidates } = resolveChain(chainQuery, chains);
  if (!chain) {
    console.error(c.red(`Chain "${chainQuery}" not found in registry (${chains.length} chains).`));
    process.exit(1);
  }
  if (candidates.length > 1) {
    console.error(c.dim(`Multiple matches for "${chainQuery}" — using "${chain.name}" (${chain.chainId}).`));
    console.error(c.dim(`Others: ${candidates.slice(1).map((x) => `${x.name} (${x.chainId})`).join(', ')}`));
  }

  rpcUrls = pickRpc(chain);
  const explorer = pickExplorer(chain);
  const nativeSymbol = chain.nativeCurrency?.symbol || 'ETH';
  const nativeDecimals = chain.nativeCurrency?.decimals ?? 18;
  const apiKey = process.env.ETHERSCAN_API_KEY || null;

  console.error(c.dim(`Chain: ${chain.name} (id ${chain.chainId}) | RPC: ${rpcUrls[0] || 'none'} | Explorer: ${explorer || 'none'}`));

  // run on-chain reads and source fetch concurrently
  const [state, ...sources] = await Promise.all([
    rpcUrls.length
      ? readOnChain(address, nativeSymbol, nativeDecimals).catch((e) => ({ error: String(e.message) }))
      : { error: 'no public RPC in registry' },
    explorer ? fromBlockscout(explorer, address) : null,
    fromSourcify(chain.chainId, address),
    apiKey ? fromEtherscanV2(chain.chainId, address, apiKey) : null,
  ]);
  const source = sources.find(Boolean) || null;
  const deployment = await fetchDeployment(explorer, chain.chainId, address, apiKey);

  const report = { address, chain: { name: chain.name, chainId: chain.chainId, explorer }, state, deployment, source };

  if (flags.has('--json')) {
    console.log(JSON.stringify(report, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
  } else {
    printReport(report);
  }

  // save artifacts
  if (!flags.has('--no-save') && source) {
    const outDir = join(process.cwd(), 'output', `${chain.chainId}-${address.toLowerCase()}`);
    mkdirSync(join(outDir, 'src'), { recursive: true });
    for (const [path, content] of Object.entries(source.files)) {
      const safe = path.replace(/\.\./g, '_').replace(/^\/+/, '');
      const full = join(outDir, 'src', safe);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content ?? '');
    }
    if (source.abi) writeFileSync(join(outDir, 'abi.json'), JSON.stringify(source.abi, null, 2));
    writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
    console.log(c.dim(`\nSaved source (${Object.keys(source.files).length} files), abi.json, report.json -> ${outDir}`));
  }
}

function printReport({ address, chain, state, deployment, source }) {
  const line = (label, value) => value != null && console.log(`  ${c.dim(label.padEnd(18))} ${value}`);
  console.log('\n' + c.bold(`Contract ${address}`) + c.dim(` on ${chain.name} (${chain.chainId})`));
  if (chain.explorer) line('Explorer', `${chain.explorer}/address/${address}`);

  console.log('\n' + c.bold('On-chain state'));
  if (state.error) {
    line('Error', c.red(state.error));
  } else {
    line('Is contract', state.hasCode ? c.green('yes') : c.red('NO — this is an EOA / empty address'));
    line('Code size', state.codeSize ? `${state.codeSize} bytes` : null);
    line('Native balance', state.balance);
    line('Token', state.tokenName && `${state.tokenName} (${state.tokenSymbol || '?'}) — ${state.tokenDecimals ?? '?'} decimals`);
    line('Total supply', state.totalSupply);
    line('Owner', state.owner);
    line('Paused', state.paused === undefined ? null : String(state.paused));
    line('Proxy impl', state.implementation && c.yellow(state.implementation));
    line('Proxy admin', state.proxyAdmin);
    line('Beacon', state.beacon);
    line('Minimal proxy →', state.minimalProxyTarget && c.yellow(state.minimalProxyTarget));
  }

  if (deployment) {
    console.log('\n' + c.bold('Deployment'));
    line('Deployer', deployment.creator);
    line('Creation tx', deployment.creationTx);
  }

  console.log('\n' + c.bold('Verified source'));
  if (!source) {
    console.log(c.yellow('  Not verified on Blockscout/Sourcify' + (process.env.ETHERSCAN_API_KEY ? '/Etherscan' : ' (set ETHERSCAN_API_KEY to also try Etherscan)')));
  } else {
    line('Contract name', c.cyan(source.name));
    line('Fetched via', source.via);
    line('Compiler', source.compiler);
    line('Optimization', source.optimization != null ? `${source.optimization}${source.optimizationRuns ? ` (${source.optimizationRuns} runs)` : ''}` : null);
    line('EVM version', source.evmVersion);
    line('License', source.license);
    line('Proxy type', source.isProxy);
    line('Implementations', source.implementations?.length ? source.implementations.join(', ') : null);
    line('Source files', String(Object.keys(source.files).length));

    if (source.abi) {
      const { reads, writes, events } = renderAbi(source.abi);
      const section = (title, items) => {
        if (!items.length) return;
        console.log('\n' + c.bold(`${title} (${items.length})`));
        for (const s of items) console.log(`  ${s}`);
      };
      section('Read functions', reads);
      section('Write functions', writes);
      section('Events', events);
    }
  }
  // proxy hint
  const impl = state?.implementation || state?.minimalProxyTarget;
  if (impl && (!source || source.isProxy)) {
    console.log('\n' + c.yellow(`This is a proxy — re-run against the implementation for its logic:`));
    console.log(c.yellow(`  contract-info ${impl} ${chain.chainId}`));
  }
}

main().catch((e) => {
  console.error(c.red(`Fatal: ${e.message}`));
  process.exit(1);
});
