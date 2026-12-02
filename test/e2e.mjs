// End-to-end test: fake NNTP server (yEnc segments) -> streamer -> HTTP Range requests.
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import yenc from 'yencode';

const FILE_SIZE = 2_345_678, PART = 200_000;
const data = crypto.randomBytes(FILE_SIZE);
const nParts = Math.ceil(FILE_SIZE / PART);
const ids = Array.from({ length: nParts }, (_, i) => `seg${i + 1}@test`);
const crcHex = (b) => Buffer.from(yenc.crc32(b)).toString('hex');

function article(i) {
  const begin = i * PART, end = Math.min(FILE_SIZE, begin + PART), chunk = data.subarray(begin, end);
  const head = `=ybegin part=${i + 1} total=${nParts} line=128 size=${FILE_SIZE} name=Show.S01E01.1080p.mkv\r\n=ypart begin=${begin + 1} end=${end}\r\n`;
  const tail = `\r\n=yend size=${chunk.length} part=${i + 1} pcrc32=${crcHex(chunk)}\r\n`;
  let body = Buffer.concat([Buffer.from(head), Buffer.from(yenc.encode(chunk, 128)), Buffer.from(tail)]);
  // NNTP dot-stuffing
  const lines = body.toString('latin1').split('\r\n').map((l) => (l.startsWith('.') ? '.' + l : l));
  return Buffer.from(lines.join('\r\n') + '\r\n.\r\n', 'latin1');
}

let bodyCount = 0;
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
      else if (cmd === 'CAPABILITIES') sock.write('101 caps\r\nVERSION 2\r\nREADER\r\n.\r\n');
      else if (cmd === 'DATE') sock.write('111 20261201000000\r\n');
      else if (cmd === 'BODY' || cmd === 'STAT') {
        const idx = ids.indexOf(arg.replace(/[<>]/g, ''));
        if (idx < 0) sock.write('430 no such article\r\n');
        else if (cmd === 'STAT') sock.write(`223 0 <${ids[idx]}>\r\n`);
        else { bodyCount++; sock.write(`222 0 <${ids[idx]}>\r\n`); sock.write(article(idx)); }
      } else if (cmd === 'QUIT') { sock.write('205 bye\r\n'); sock.end(); }
      else sock.write('500 unknown\r\n');
    }
  });
  sock.on('error', () => {});
});
await new Promise((r) => nntp.listen(11919, r));

const nzbXml = `<?xml version="1.0" encoding="UTF-8"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="a@b" date="1700000000" subject="[1/1] - &quot;Show.S01E01.1080p.mkv&quot; yEnc (1/${nParts})"><groups><group>alt.binaries.test</group></groups><segments>${ids.map((id, i) => `<segment bytes="${PART}" number="${i + 1}">${id}</segment>`).join('')}</segments></file></nzb>`;
// Same file, but the first two articles are dead on every provider.
const deadIds = ['dead0@test', 'dead1@test', ...ids.slice(2)];
const deadNzbXml = `<?xml version="1.0" encoding="UTF-8"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="a@b" date="1700000000" subject="[1/1] - &quot;Dead.Head.1080p.mkv&quot; yEnc (1/${nParts})"><groups><group>alt.binaries.test</group></groups><segments>${deadIds.map((id, i) => `<segment bytes="${PART}" number="${i + 1}">${id}</segment>`).join('')}</segments></file></nzb>`;
let nzbFetches = 0;
const nzbSrv = http.createServer((q, r) => {
  nzbFetches++;
  r.writeHead(200, { 'Content-Type': 'application/x-nzb' }).end(q.url.includes('dead') ? deadNzbXml : nzbXml);
});
await new Promise((r) => nzbSrv.listen(11920, r));

Object.assign(process.env, { NNTP_HOST: '127.0.0.1', NNTP_PORT: '11919', NNTP_TLS: '0', NNTP_USER: 'u', NNTP_PASS: 'p', NNTP_CONNS: '4', PORT: '8788', CACHE_GB: '0', KEY: 'k', DATA_DIR: '/tmp/ms-data-' + Date.now() });
await import('../dist/server.js');
await new Promise((r) => setTimeout(r, 300));

const base = 'http://127.0.0.1:8788';
const redir = await fetch(`${base}/play?nzb=${encodeURIComponent('http://127.0.0.1:11920/x.nzb')}&key=k`, { redirect: 'manual' });
const loc = redir.headers.get('location');
console.log('play ->', redir.status, loc);

let fails = 0;
const check = (name, ok) => { console.log(ok ? 'PASS' : 'FAIL', name); if (!ok) fails++; };

const head = await fetch(base + loc, { method: 'HEAD' });
check('HEAD size', Number(head.headers.get('content-length')) === FILE_SIZE && head.headers.get('accept-ranges') === 'bytes');

let t = Date.now();
const full = Buffer.from(await (await fetch(base + loc)).arrayBuffer());
check(`full download byte-exact (${full.length} B, ${Date.now() - t} ms)`, full.equals(data));

for (const [a, b] of [[0, 99], [PART - 10, PART + 10], [1_234_567, 1_300_000], [FILE_SIZE - 5000, FILE_SIZE - 1]]) {
  const r = await fetch(base + loc, { headers: { Range: `bytes=${a}-${b}` } });
  const got = Buffer.from(await r.arrayBuffer());
  check(`range ${a}-${b} status=${r.status} content-range=${r.headers.get('content-range')}`, r.status === 206 && got.equals(data.subarray(a, b + 1)));
}
const suffix = await fetch(base + loc, { headers: { Range: 'bytes=-1000' } });
check('suffix range -1000', Buffer.from(await suffix.arrayBuffer()).equals(data.subarray(FILE_SIZE - 1000)));
const bad = await fetch(base + loc, { headers: { Range: `bytes=${FILE_SIZE + 5}-` } });
check('out-of-range -> 416', bad.status === 416);
// Setup API + mock Newznab indexer + Stremio manifest
const nab = http.createServer((q, r) => r.writeHead(200, { 'Content-Type': 'application/xml' }).end(q.url.includes('t=caps') ? '<?xml version="1.0"?><caps><server title="mock"/></caps>' : `<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><item><title>Show.S01E01.1080p</title><link>http://127.0.0.1:11920/x.nzb</link><pubDate>Mon, 30 Nov 2026 00:00:00 +0000</pubDate><enclosure url="http://127.0.0.1:11920/x.nzb" length="2345678" type="application/x-nzb"/></item></channel></rss>`));
await new Promise((r) => nab.listen(11921, r));
const post = (p, b) => fetch(`${base}${p}?key=k`, { method: 'POST', body: JSON.stringify(b) }).then((r) => r.json());
const c = await post('/api/save', { kind: 'indexer', item: { name: 'mock', url: 'http://127.0.0.1:11921', apiKey: 'secret' } });
check('indexer saved, key not leaked', c.indexers.length === 1 && !JSON.stringify(c).includes('secret'));
const ix = c.indexers[0].id;
check('indexer test', (await post('/api/test', { kind: 'indexer', id: ix })).message === 'Connected');
const found = await (await fetch(`${base}/api/search?q=show&key=k`)).json();
check('search via indexer', found.length === 1 && found[0].size === 2345678 && found[0].indexer === 'mock');
const pc = await (await fetch(`${base}/api/config?key=k`)).json();
check('provider test (fake NNTP)', (await post('/api/test', { kind: 'provider', id: pc.providers[0].id })).ok === true);
const man = await (await fetch(`${base}/k/manifest.json`)).json();
check('stremio manifest at /<key>/manifest.json', man.resources[0] === 'stream' && man.idPrefixes[0] === 'tt');
check('no key -> 401', (await fetch(`${base}/api/config`)).status === 401);
const nzbB64 = Buffer.from(found[0].nzb).toString('base64url');
const pl = await fetch(`${base}/k/play?n=${nzbB64}`, { redirect: 'manual' });
check('addon-style /<key>/play?n= redirects', pl.status === 302 && pl.headers.get('location').startsWith('/k/stream/'));
check('NZB cached: repeated play did not re-fetch', nzbFetches === 1);

// Dead first two articles: playback must pad them and still serve byte-exact
// data from the first live segment onwards.
const deadPlay = await fetch(`${base}/play?nzb=${encodeURIComponent('http://127.0.0.1:11920/dead.nzb')}&key=k`, { redirect: 'manual' });
const deadLoc = deadPlay.headers.get('location');
check('dead-head play redirects', deadPlay.status === 302 && !!deadLoc);
const deadFull = Buffer.from(await (await fetch(base + deadLoc)).arrayBuffer());
const deadExpected = Buffer.concat([Buffer.alloc(2 * PART), data.subarray(2 * PART)]);
check(`dead-head padded byte-exact (${deadFull.length} B)`, deadFull.length === FILE_SIZE && deadFull.equals(deadExpected));
const deadTail = await fetch(base + deadLoc, { headers: { Range: `bytes=${FILE_SIZE - 2000}-${FILE_SIZE - 1}` } });
check('dead-head tail range', deadTail.status === 206 && Buffer.from(await deadTail.arrayBuffer()).equals(data.subarray(FILE_SIZE - 2000)));
console.log('NNTP BODY commands issued:', bodyCount);
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
