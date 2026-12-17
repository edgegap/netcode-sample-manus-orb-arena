#!/usr/bin/env node
// End-to-end test through the Edgegap matchmaker, the path the browser clients take:
// group of one (Edgegap JS SDK) -> HOST_ASSIGNED -> wss to the deployment -> full match -> the server stops itself.
//
//   cd tests && npm install
//   MM_URL=https://<id>.edgegap.net MM_TOKEN=<matchmaker auth token> node tests/e2e.mjs [players] [--short]
//
// --short leaves 20 s after the first snapshots instead of playing the whole 3-minute match.
// Needs Node.js 22 (built-in WebSocket). Uses only the matchmaker's client token, never the Edgegap API token.
import { getConnectionUrl } from '@edgegap/sdk';
import { GroupAgent } from '@edgegap/sdk/matchmaking';

const MM = (process.env.MM_URL ?? '').replace(/\/+$/, '');
const TOKEN = process.env.MM_TOKEN;
const args = process.argv.slice(2);
const SHORT = args.includes('--short');
const PLAYERS = Number(args.find((a) => /^\d+$/.test(a)) ?? 2);
if (!MM || !TOKEN) { console.error('Usage: MM_URL=... MM_TOKEN=... node tests/e2e.mjs [players] [--short]'); process.exit(1); }

async function queue(name) {
  const t0 = Date.now();
  const agent = new GroupAgent({ baseUrl: MM, authToken: TOKEN, requestTimeoutSeconds: 15, pollingBackoffSeconds: 2, logGroupUpdates: false });
  agent.initialize(undefined, (_g, _t, _m, event) => { if (event.code === 'updated') console.log(`${name}: ${event.status} after ${((Date.now() - t0) / 1000).toFixed(0)}s`); });
  agent.createGroup({ profile: 'arena', attributes: {}, is_ready: true }, true);
  try {
    const assignment = await agent.nextAssignment();
    return { ticket: agent.group.current.ticket_id, fqdn: assignment.fqdn, url: `${getConnectionUrl(assignment, 'gameport')}/ws` };
  } finally { agent.dispose(); }
}

function play(seat, name) {
  return new Promise((resolve) => {
    const r = { name, snaps: 0, matchStart: false, matchEnd: null, error: null };
    let ws, tries = 0, mover, done = false;
    const finish = () => { if (done) return; done = true; clearInterval(mover); try { ws.close(); } catch {} resolve(r); };
    const open = () => {
      ws = new WebSocket(seat.url);
      ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'join', room: 'MATCH', name, ticket: seat.ticket })));
      ws.addEventListener('message', (ev) => {
        const m = JSON.parse(ev.data);
        if (m.type === 'match_start') r.matchStart = true;
        if (m.type === 'snapshot' && ++r.snaps === 1) mover = setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'input', x: Math.random() * 2 - 1, y: Math.random() * 2 - 1, angle: 0 })), 100);
        if (m.type === 'error') { r.error = m.code; finish(); }
        if (m.type === 'match_end') { r.matchEnd = m.winner ?? 'draw'; finish(); }
        if (SHORT && r.snaps >= 20 * 15) finish();
      });
      ws.addEventListener('error', () => { if (!r.snaps && ++tries < 12) setTimeout(open, 3000); else { r.error ??= 'connection failed'; finish(); } });
    };
    open();
    setTimeout(() => { r.error ??= 'timeout'; finish(); }, 400000);
  });
}

const problems = [];
const names = Array.from({ length: PLAYERS }, (_, i) => `e2e-${i + 1}`);
const seats = await Promise.all(names.map((n, i) => new Promise((r) => setTimeout(r, i * 300)).then(() => queue(n))));
console.log(`server: ${seats[0].url}`);
if (new Set(seats.map((s) => s.fqdn)).size !== 1) problems.push('players were split across deployments (stale tickets? restart the matchmaker)');
const reports = await Promise.all(seats.map((s, i) => play(s, names[i])));
for (const r of reports) {
  console.log(JSON.stringify(r));
  if (r.error) problems.push(`${r.name}: ${r.error}`);
  if (!r.matchStart) problems.push(`${r.name}: no match_start`);
  if (r.snaps < 30) problems.push(`${r.name}: only ${r.snaps} snapshots`);
  if (!SHORT && !r.matchEnd) problems.push(`${r.name}: no match_end`);
}
// Both players have left or the results window is over: the deployment should stop itself.
const t0 = Date.now();
let stopped = false;
while (Date.now() - t0 < 120000 && !stopped) {
  try { await fetch(seats[0].url.replace(/^wss:/, 'https:').replace(/\/ws$/, ''), { signal: AbortSignal.timeout(4000) }); await new Promise((r) => setTimeout(r, 3000)); }
  catch { stopped = true; }
}
if (stopped) console.log(`deployment stopped itself ${((Date.now() - t0) / 1000).toFixed(0)}s after the players left`);
else problems.push('deployment still answering 120s after the players left');
console.log(problems.length ? `FAIL\n - ${problems.join('\n - ')}` : 'PASS');
process.exit(problems.length ? 1 : 0);
