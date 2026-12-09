// Focused test for the NNTP connection's rolling stall timer and absolute
// per-request deadline. Runs the real compiled connection class against a
// scripted in-process server, with short timeouts, and asserts:
//   1. a steady drip never trips the stall window and does not re-arm a timer
//      per read (the fix: arming is lazy, the handler re-checks on fire);
//   2. a peer that goes silent after the status line is destroyed after a full
//      stall window (not before);
//   3. a peer that trickles forever is still cut off at the absolute deadline;
//   4. a pipelined request that waited behind a slow body is measured from the
//      last progress, not from when its command was written (no false stall).
import net from 'node:net';
import { NntpConnection } from '../dist/usenet/nntp/connection.js';

const realSetTimeout = globalThis.setTimeout;
const sleep = (ms) => new Promise((r) => realSetTimeout(r, ms));

let fails = 0;
const check = (name, ok, extra = '') => {
  console.log(ok ? 'PASS' : 'FAIL', name, extra ? `(${extra})` : '');
  if (!ok) fails++;
};

// Count global timer allocations so we can prove arming is not per-read.
let timerCalls = 0;
globalThis.setTimeout = (fn, ms, ...args) => {
  timerCalls++;
  return realSetTimeout(fn, ms, ...args);
};

const BODY = 'x'.repeat(1024);
/** Send raw latin1 (NNTP is byte-oriented; the parser reads latin1 lines). */
const send = (sock, s) => sock.write(Buffer.from(s, 'latin1'));
const terminator = '\r\n.\r\n';

/**
 * Scripted server. Each BODY message-id chooses a behaviour; timers are cleared
 * when the socket closes so a test case can't leak into the next one.
 */
const sockets = new Set();
const server = net.createServer((sock) => {
  sockets.add(sock);
  const timers = new Set();
  const every = (ms, fn) => {
    const t = setInterval(fn, ms);
    timers.add(t);
    return t;
  };
  const stop = (t) => {
    clearInterval(t);
    timers.delete(t);
  };
  sock.on('close', () => {
    for (const t of timers) clearInterval(t);
    timers.clear();
    sockets.delete(sock);
  });
  sock.on('error', () => {});
  send(sock, '200 fake nntp ready\r\n');
  let buf = '';
  sock.on('data', (d) => {
    buf += d.toString('latin1');
    let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const sp = line.indexOf(' ');
      const cmd = (sp < 0 ? line : line.slice(0, sp)).toUpperCase();
      const arg = sp < 0 ? '' : line.slice(sp + 1);
      if (cmd === 'QUIT') {
        send(sock, '205 bye\r\n');
        sock.end();
        return;
      }
      if (cmd !== 'BODY') {
        if (cmd === 'DATE') send(sock, '111 20261201000000\r\n');
        else if (cmd === 'CAPABILITIES')
          send(sock, '101 caps\r\nVERSION 2\r\nREADER\r\n.\r\n');
        else send(sock, '500 unknown\r\n');
        continue;
      }
      const id = arg.replace(/[<>]/g, '');
      if (id === 'drip@test') {
        send(sock, `222 0 <${id}>\r\n`);
        let n = 0;
        const t = every(100, () => {
          if (++n > 12) {
            stop(t);
            send(sock, terminator);
          } else {
            send(sock, BODY + '\r\n');
          }
        });
      } else if (id === 'silent@test') {
        send(sock, `222 0 <${id}>\r\n`);
        // ...and nothing ever again.
      } else if (id === 'deadline@test') {
        send(sock, `222 0 <${id}>\r\n`);
        every(100, () => send(sock, BODY + '\r\n'));
      } else if (id === 'p1@test') {
        send(sock, `222 0 <${id}>\r\n`);
        let n = 0;
        const t = every(100, () => {
          if (++n > 10) {
            stop(t);
            send(sock, terminator);
            // The pipelined request behind p1 answers 250ms later: under the
            // 400ms stall window, but well past p2's command-write time.
            realSetTimeout(() => {
              if (sock.destroyed) return;
              send(sock, '222 0 <p2@test>\r\n');
              send(sock, BODY + '\r\n');
              send(sock, terminator);
            }, 250);
          } else {
            send(sock, BODY + '\r\n');
          }
        });
      } else if (id === 'p2@test') {
        // Handled by p1@test's completion above.
      } else {
        send(sock, '430 no such article\r\n');
      }
    }
  });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

async function connect() {
  return NntpConnection.connect(
    { id: 'test', name: 'test', host: '127.0.0.1', port, tls: false },
    { dialTimeoutMs: 2000, idleConnectionMs: 60_000 }
  );
}

async function expectReject(promise, label) {
  const t0 = Date.now();
  try {
    await promise;
    return { label, ok: false, why: 'resolved', ms: Date.now() - t0 };
  } catch (err) {
    return { label, ok: true, err, ms: Date.now() - t0 };
  }
}

// 1. Steady drip: no stall, and the timer is not re-armed on every read.
{
  const conn = await connect();
  timerCalls = 0;
  const t0 = Date.now();
  const body = await conn.body('drip@test', undefined, 400);
  const elapsed = Date.now() - t0;
  const calls = timerCalls;
  check(
    'drip completes',
    body.length === 12 * (BODY.length + 2),
    `${body.length} bytes`
  );
  check('drip takes the drip duration', elapsed >= 1000, `${elapsed}ms`);
  // Old behaviour: one clearTimeout+setTimeout per read (~13+). Lazy arming:
  // one arm plus a wakeup roughly per stall window (~4).
  check('drip does not re-arm per read', calls <= 8, `${calls} timer calls`);
  conn.quit();
  conn.destroy();
}

// 2. Silent after the status line: destroyed after a full stall window.
{
  const conn = await connect();
  const r = await expectReject(
    conn.body('silent@test', undefined, 300),
    'silent'
  );
  check('silent body rejects', r.ok, r.why);
  check(
    'silent rejection is a stall timeout',
    r.ok && r.err.kind === 'timeout' && /no response progress/.test(r.err.message),
    r.ok ? `${r.err.kind}: ${r.err.message}` : ''
  );
  check(
    'silent rejection waits a full window',
    r.ok && r.ms >= 250 && r.ms < 2000,
    `${r.ms}ms`
  );
  conn.destroy();
}

// 3. Endless trickle: the absolute deadline still cuts it off.
{
  const conn = await connect();
  const r = await expectReject(
    conn.body('deadline@test', undefined, 400, 700),
    'deadline'
  );
  check('endless trickle rejects', r.ok, r.why);
  check(
    'endless trickle is the total-budget error',
    r.ok && r.err.kind === 'timeout' && /total budget/.test(r.err.message),
    r.ok ? `${r.err.kind}: ${r.err.message}` : ''
  );
  check(
    'endless trickle rejected at the deadline',
    r.ok && r.ms >= 600 && r.ms < 2000,
    `${r.ms}ms`
  );
  conn.destroy();
}

// 4. Pipelined head promoted after a slow body: window restarts at progress,
//    so a 250ms wait behind a 1.1s body is not a false stall.
{
  const conn = await connect();
  const p1 = conn.body('p1@test', undefined, 400);
  const p2 = conn.body('p2@test', undefined, 400);
  const r = await Promise.allSettled([p1, p2]);
  const both = r.every((x) => x.status === 'fulfilled');
  check(
    'pipelined bodies both resolve',
    both,
    r
      .map((x) => (x.status === 'fulfilled' ? `${x.value.length}B` : x.reason?.message))
      .join(' / ')
  );
  conn.quit();
  conn.destroy();
}

server.close();
for (const s of sockets) s.destroy();
console.log(fails === 0 ? 'ALL PASSED' : `${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
