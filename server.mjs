#!/usr/bin/env node
/**
 * contract-info web UI — local server wrapping contract-info.mjs
 *
 * Usage:  node server.mjs [port]     (default 3789)
 * Then open http://localhost:3789
 */

import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.argv[2]) || 3789;

// slim chain list for the autocomplete
const chains = JSON.parse(readFileSync(join(__dirname, 'chains.json'), 'utf8'))
  .map((ch) => ({ id: ch.chainId, name: ch.name, symbol: ch.nativeCurrency?.symbol }));

function inspect(address, chain) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [join(__dirname, 'contract-info.mjs'), address, chain, '--json', '--no-save'],
      { timeout: 120_000, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (stdout) {
          try { return resolve({ ok: true, report: JSON.parse(stdout) }); } catch {}
        }
        const clean = (stderr || err?.message || 'unknown error')
          .replace(/\x1b\[[0-9;]*m/g, '').trim();
        resolve({ ok: false, error: clean });
      }
    );
  });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(readFileSync(join(__dirname, 'index.html')));
  }

  if (url.pathname === '/api/chains') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(chains));
  }

  if (url.pathname === '/api/inspect') {
    const address = (url.searchParams.get('address') || '').trim();
    const chain = (url.searchParams.get('chain') || '').trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(address) || !chain) {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: 'Provide a valid 0x address and a chain.' }));
    }
    const result = await inspect(address, chain);
    res.writeHead(result.ok ? 200 : 502, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(result));
  }

  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`contract-info UI → http://localhost:${PORT}`);
});
