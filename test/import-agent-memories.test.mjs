// import-agent-memories.mjs con un agentmemory finto: un giro interrotto riprende da dove
// era arrivato e due giri insieme non salvano due volte le stesse memorie
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { REPO, isolatedEnv, tmpdir, write } from './helpers.mjs';

const BLOCKS = 6;

// stallAt: la richiesta numero N resta senza risposta (il giro si blocca li')
async function setup({ stallAt = 0 } = {}) {
  const home = tmpdir('kb-home-');
  write(path.join(home, '.claude', 'CLAUDE.md'),
    Array.from({ length: BLOCKS }, (_, i) => `## Blocco ${i}\n${'testo di prova '.repeat(5)}${i}\n`).join('\n'));
  const am = { saved: [], requests: 0, stallAt, onStall: null };
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      am.requests++;
      if (am.requests === am.stallAt) { am.onStall?.(); return; }
      am.saved.push(JSON.parse(body).content);
      res.setHeader('Content-Type', 'application/json');
      res.end('{"success":true}');
    });
  }).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const start = () => {
    const p = spawn(process.execPath, [path.join(REPO, 'scripts', 'import-agent-memories.mjs')], {
      env: isolatedEnv(home, { KB_MEMORY_URL: `http://127.0.0.1:${srv.address().port}`, AGENTMEMORY_SECRET: '' }),
    });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    return { p, done: new Promise((r) => { p.on('close', (code) => r({ code, out })); }) };
  };
  const state = path.join(home, '.agentmemory', 'imported-agent-memories.json');
  return { home, am, state, lock: `${state}.lock`, start, close: () => { srv.closeAllConnections(); srv.close(); } };
}

test('import: un giro ucciso a meta riprende senza rimandare i blocchi gia salvati', async () => {
  const s = await setup({ stallAt: 4 });
  try {
    const stalled = new Promise((r) => { s.am.onStall = r; });
    const first = s.start();
    await stalled;
    first.p.kill('SIGTERM'); // come il timeout di kb-auto-sync
    await first.done;
    assert.equal(s.am.saved.length, 3);
    const second = await s.start().done;
    assert.equal(second.code, 0, second.out);
    assert.equal(s.am.saved.length, BLOCKS);
    assert.equal(new Set(s.am.saved).size, BLOCKS);
    const third = await s.start().done;
    assert.match(third.out, new RegExp(`0 blocchi importati, ${BLOCKS} invariati`));
  } finally { s.close(); }
});

test('import: con un altro giro in corso esce subito senza salvare', async () => {
  const s = await setup({ stallAt: 1 });
  try {
    const stalled = new Promise((r) => { s.am.onStall = r; });
    const first = s.start();
    await stalled;
    const second = await s.start().done;
    assert.equal(second.code, 0, second.out);
    assert.match(second.out, /gia' in corso/);
    assert.equal(s.am.saved.length, 0);
    first.p.kill('SIGTERM');
    await first.done;
  } finally { s.close(); }
});

test('import: registro e lock vuoti (disco pieno) non bloccano il giro', async () => {
  const s = await setup();
  try {
    write(s.state, '');
    write(s.lock, '');
    const r = await s.start().done;
    assert.equal(r.code, 0, r.out);
    assert.equal(s.am.saved.length, BLOCKS);
    assert.equal(Object.keys(JSON.parse(fs.readFileSync(s.state, 'utf8'))).length, BLOCKS);
    assert.ok(!fs.existsSync(s.lock), 'lock tolto a fine giro');
  } finally { s.close(); }
});

test('import: se il registro non si puo scrivere non salva nulla in agentmemory', async () => {
  const s = await setup();
  try {
    fs.mkdirSync(`${s.state}.tmp`, { recursive: true }); // fa fallire la scrittura anche da root
    const r = await s.start().done;
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /registro non scrivibile/);
    assert.equal(s.am.saved.length, 0);
  } finally { s.close(); }
});
