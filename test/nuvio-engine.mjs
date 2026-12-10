// Integration test for the Nuvio engine sidecar path (USE_NUVIO_ENGINE=1):
// the TS shell must open the session on the Go engine and proxy byte-exact
// full/range reads. Run inside the production image (which contains
// /usr/local/bin/nuvio-usenet), e.g.:
//   docker run --rm -v $PWD/test:/app/test:ro -w /app \
//     --entrypoint node usenet-streamer-mystreamer:latest test/nuvio-engine.mjs
// Skips (exit 0) when no engine binary is present, e.g. plain CI runners.
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import yenc from 'yencode';

const ENGINE_BIN = process.env.NUVIO_ENGINE_BIN ?? '/usr/local/bin/nuvio-usenet';
if (!fs.existsSync(ENGINE_BIN)) {
  console.log(`SKIP nuvio engine binary not found at ${ENGINE_BIN}`);
  process.exit(0);
}

const crcHex = (b) => Buffer.from(yenc.crc32(b)).toString('hex');
const FILE_SIZE = 600_000, PART = 200_000;
const data = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), crypto.randomBytes(FILE_SIZE - 4)]);
const nParts = Math.ceil(FILE_SIZE / PART);

function articleFor(payload, name, i, partSize) {
  const begin = i * partSize, end = Math.min(payload.length, begin + partSize), chunk = payload.subarray(begin, end);
  const total = Math.ceil(payload.length / partSize);
  const head = `=ybegin part=${i + 1} total=${total} line=128 size=${payload.length} name=${name}\r\n=ypart begin=${begin + 1} end=${end}\r\n`;
  const tail = `\r\n=yend size=${chunk.length} part=${i + 1} pcrc32=${crcHex(chunk)}\r\n`;
  let body = Buffer.concat([Buffer.from(head), Buffer.from(yenc.encode(chunk, 128)), Buffer.from(tail)]);
  const lines = body.toString('latin1').split('\r\n').map((l) => (l.startsWith('.') ? '.' + l : l));
  return Buffer.from(lines.join('\r\n') + '\r\n.\r\n', 'latin1');
}

const registry = new Map();
for (let i = 0; i < nParts; i++) {
  registry.set(`nseg${i + 1}@test`, () => articleFor(data, 'Show.S01E01.1080p.mkv', i, PART));
}

const nntp = net.createServer((sock) => {
  sock.write('200 fake nntp ready\r\n');
  let buf = '';
  sock.on('data', (d) => {
    buf += d.toString('latin1');
    let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      const [cmd, arg] = [line.split(' ')[0].toUpperCase(), line.slice(line.indexOf(' ') + 1)];
      if (cmd === 'AUTHINFO') sock.write(arg.toUpperCase().startsWith('USER') ? '381 pass?\r\n' : '281 ok\r\n');
      else if (cmd === 'MODE') sock.write('200 reader\r\n');
      else if (cmd === 'BODY' || cmd === 'STAT') {
        const id = arg.replace(/[<>]/g, '');
        const article = registry.get(id);
        if (!article) sock.write('430 no such article\r\n');
        else if (cmd === 'STAT') sock.write(`223 0 <${id}>\r\n`);
        else { sock.write(`222 0 <${id}>\r\n`); sock.write(article()); }
      } else if (cmd === 'QUIT') { sock.write('205 bye\r\n'); sock.end(); }
      else sock.write('500 unknown\r\n');
    }
  });
  sock.on('error', () => {});
});
await new Promise((r) => nntp.listen(11931, r));

const nzbXml = `<?xml version="1.0" encoding="UTF-8"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="a@b" date="1700000000" subject="[1/1] - &quot;Show.S01E01.1080p.mkv&quot; yEnc (1/${nParts})"><groups><group>alt.binaries.test</group></groups><segments>${Array.from({ length: nParts }, (_, i) => `<segment bytes="${PART}" number="${i + 1}">nseg${i + 1}@test</segment>`).join('')}</segments></file></nzb>`;
const nzbSrv = http.createServer((q, r) => {
  r.writeHead(200, { 'Content-Type': 'application/x-nzb' }).end(nzbXml);
});
await new Promise((r) => nzbSrv.listen(11932, r));

Object.assign(process.env, {
  NNTP_HOST: '127.0.0.1', NNTP_PORT: '11931', NNTP_TLS: '0', NNTP_USER: 'u', NNTP_PASS: 'p',
  NNTP_CONNS: '2', PORT: '8791', CACHE_GB: '0', KEY: 'k',
  DATA_DIR: '/tmp/ms-nuvio-data-' + Date.now(),
  USE_NUVIO_ENGINE: '1', NUVIO_ENGINE_BIN: ENGINE_BIN, NUVIO_ALLOW_PRIVATE: '1',
});
await import('../dist/server.js');
await new Promise((r) => setTimeout(r, 500));

const base = 'http://127.0.0.1:8791';
let fails = 0;
const check = (name, ok) => { console.log(ok ? 'PASS' : 'FAIL', name); if (!ok) fails++; };

const redir = await fetch(`${base}/play?nzb=${encodeURIComponent('http://127.0.0.1:11932/x.nzb')}&key=k`, { redirect: 'manual' });
const loc = redir.headers.get('location') ?? '';
console.log('play ->', redir.status, loc);
check('play redirects to stream', redir.status === 302 && /\/stream\/[0-9a-f]+\//.test(loc));
const hash = /\/stream\/([0-9a-f]+)\//.exec(loc)?.[1] ?? '';

const full = await fetch(`${base}${loc}`);
const fullBuf = Buffer.from(await full.arrayBuffer());
check('full stream is byte-exact via nuvio engine', full.status === 200 && fullBuf.equals(data));

const range = await fetch(`${base}${loc}`, { headers: { Range: 'bytes=1000-1999' } });
const rangeBuf = Buffer.from(await range.arrayBuffer());
check('range stream is byte-exact via nuvio engine', range.status === 206 && rangeBuf.equals(data.subarray(1000, 2000)));

const stats = await (await fetch(`${base}/api/stats?key=k`)).json();
check('session served by nuvio engine (activity)', (stats.recentLogs ?? []).some((l) => /nuvio engine/.test(l.msg ?? '')));

const closed = await (await fetch(`${base}/api/sessions/close?key=k`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hash }),
})).json();
check('session close drops shell session', closed.closed === 1);

const gone = await fetch(`${base}${loc}`);
check('stream 404s after close', gone.status === 404);

console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
