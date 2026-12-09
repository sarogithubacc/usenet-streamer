// End-to-end test: fake NNTP server (yEnc segments) -> streamer -> HTTP Range requests.
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import yenc from 'yencode';

/** CI images expose 7zz (7zip) or 7z (p7zip); prefer the newer binary. */
const sevenZip = (() => {
  for (const cmd of ['7zz', '7z']) {
    try { execFileSync(cmd, ['--help'], { stdio: 'ignore' }); return cmd; } catch { /* try next */ }
  }
  throw new Error('7z/7zz not found; install 7zip or p7zip-full');
})();

const FILE_SIZE = 2_345_678, PART = 200_000;
const data = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), crypto.randomBytes(FILE_SIZE - 4)]);
const nParts = Math.ceil(FILE_SIZE / PART);
const ids = Array.from({ length: nParts }, (_, i) => `seg${i + 1}@test`);
const crcHex = (b) => Buffer.from(yenc.crc32(b)).toString('hex');

function articleFor(payload, name, i, partSize) {
  const begin = i * partSize, end = Math.min(payload.length, begin + partSize), chunk = payload.subarray(begin, end);
  const total = Math.ceil(payload.length / partSize);
  const head = `=ybegin part=${i + 1} total=${total} line=128 size=${payload.length} name=${name}\r\n=ypart begin=${begin + 1} end=${end}\r\n`;
  const tail = `\r\n=yend size=${chunk.length} part=${i + 1} pcrc32=${crcHex(chunk)}\r\n`;
  let body = Buffer.concat([Buffer.from(head), Buffer.from(yenc.encode(chunk, 128)), Buffer.from(tail)]);
  // NNTP dot-stuffing
  const lines = body.toString('latin1').split('\r\n').map((l) => (l.startsWith('.') ? '.' + l : l));
  return Buffer.from(lines.join('\r\n') + '\r\n.\r\n', 'latin1');
}

const articleRegistry = new Map();
ids.forEach((id, i) => articleRegistry.set(id, () => articleFor(data, 'Show.S01E01.1080p.mkv', i, PART)));

// Raw numeric split of the same bytes: Movie.mkv.001..003, each its own post.
const SPLIT_NAMES = ['Join.Test.mkv.001', 'Join.Test.mkv.002', 'Join.Test.mkv.003'];
const splitSize = Math.ceil(FILE_SIZE / SPLIT_NAMES.length);
const splitParts = SPLIT_NAMES.map((name, fi) => {
  const payload = data.subarray(fi * splitSize, Math.min(FILE_SIZE, (fi + 1) * splitSize));
  const n = Math.ceil(payload.length / PART);
  const sids = Array.from({ length: n }, (_, i) => `sp${fi + 1}-${i + 1}@test`);
  sids.forEach((id, i) => articleRegistry.set(id, () => articleFor(payload, name, i, PART)));
  return { name, ids: sids };
});
const splitNzbXml = `<?xml version="1.0" encoding="UTF-8"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">${splitParts.map((f) => `<file poster="a@b" date="1700000000" subject="[1/1] - &quot;${f.name}&quot; yEnc (1/${f.ids.length})"><groups><group>alt.binaries.test</group></groups><segments>${f.ids.map((id, i) => `<segment bytes="${PART}" number="${i + 1}">${id}</segment>`).join('')}</segments></file>`).join('')}</nzb>`;

// Minimal two-part numeric split: Pair.Only.mkv.001/.002 -> one joined file.
const pairSplitAt = Math.floor(FILE_SIZE / 2);
const pairParts = ['Pair.Only.mkv.001', 'Pair.Only.mkv.002'].map((name, fi) => {
  const begin = fi === 0 ? 0 : pairSplitAt;
  const payload = data.subarray(begin, fi === 0 ? pairSplitAt : FILE_SIZE);
  const n = Math.ceil(payload.length / PART);
  const pids = Array.from({ length: n }, (_, i) => `pp${fi + 1}-${i + 1}@test`);
  pids.forEach((id, i) => articleRegistry.set(id, () => articleFor(payload, name, i, PART)));
  return { name, ids: pids, sizes: Array.from({ length: n }, (_, i) => Math.min(PART, payload.length - i * PART)) };
});
const pairNzbXml = `<?xml version="1.0" encoding="UTF-8"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">${pairParts.map((f) => `<file poster="a@b" date="1700000000" subject="[1/1] - &quot;${f.name}&quot; yEnc (1/${f.ids.length})"><groups><group>alt.binaries.test</group></groups><segments>${f.ids.map((id, i) => `<segment bytes="${f.sizes[i]}" number="${i + 1}">${id}</segment>`).join('')}</segments></file>`).join('')}</nzb>`;

// Real 7z multi-volume archive built at test time (stored video, no password).
const arcDir = fs.mkdtempSync('/tmp/ms-arc-');
fs.writeFileSync(path.join(arcDir, 'Feature.mkv'), data);
execFileSync(sevenZip, ['a', '-t7z', '-mx0', '-v800k', 'Arc.7z', 'Feature.mkv'], {
  cwd: arcDir,
  stdio: 'ignore',
});
const arcVolumes = fs
  .readdirSync(arcDir)
  .filter((n) => /^Arc\.7z\.\d+$/.test(n))
  .sort();
const arcParts = arcVolumes.map((name, fi) => {
  const payload = fs.readFileSync(path.join(arcDir, name));
  const n = Math.ceil(payload.length / PART);
  const aids = Array.from({ length: n }, (_, i) => `arc${fi + 1}-${i + 1}@test`);
  aids.forEach((id, i) => articleRegistry.set(id, () => articleFor(payload, name, i, PART)));
  return { name, ids: aids, sizes: Array.from({ length: n }, (_, i) => Math.min(PART, payload.length - i * PART)) };
});
const arcNzbXml = `<?xml version="1.0" encoding="UTF-8"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">${arcParts.map((f) => `<file poster="a@b" date="1700000000" subject="[1/1] - &quot;${f.name}&quot; yEnc (1/${f.ids.length})"><groups><group>alt.binaries.test</group></groups><segments>${f.ids.map((id, i) => `<segment bytes="${f.sizes[i]}" number="${i + 1}">${id}</segment>`).join('')}</segments></file>`).join('')}</nzb>`;

// Minimal valid RAR4 single-volume archive with one STORED file. This exercises
// the native RAR parser without depending on external rar creation tools.
function rar4Stored(name, payload) {
  const sig = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]);
  const main = Buffer.alloc(13);
  main[2] = 0x73;
  main.writeUInt16LE(13, 5);
  const nameBuf = Buffer.from(name, 'utf8');
  const fileHeader = Buffer.alloc(32 + nameBuf.length);
  fileHeader[2] = 0x74;
  fileHeader.writeUInt16LE(0x8000, 3);
  fileHeader.writeUInt16LE(fileHeader.length, 5);
  fileHeader.writeUInt32LE(payload.length, 7);
  fileHeader.writeUInt32LE(payload.length, 11);
  fileHeader[15] = 3;
  fileHeader[24] = 20;
  fileHeader[25] = 0x30;
  fileHeader.writeUInt16LE(nameBuf.length, 26);
  fileHeader.writeUInt32LE(0x20, 28);
  nameBuf.copy(fileHeader, 32);
  return Buffer.concat([sig, main, fileHeader, payload]);
}
const rarBytes = rar4Stored('Rar.Feature.mkv', data);
const rarPartCount = Math.ceil(rarBytes.length / PART);
const rarIds = Array.from({ length: rarPartCount }, (_, i) => `rar${i + 1}@test`);
rarIds.forEach((id, i) => articleRegistry.set(id, () => articleFor(rarBytes, 'Rar.Release.rar', i, PART)));
const rarSizes = Array.from({ length: rarPartCount }, (_, i) => Math.min(PART, rarBytes.length - i * PART));
const rarNzbXml = `<?xml version="1.0" encoding="UTF-8"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="a@b" date="1700000000" subject="[1/1] - &quot;Rar.Release.rar&quot; yEnc (1/${rarPartCount})"><groups><group>alt.binaries.test</group></groups><segments>${rarIds.map((id, i) => `<segment bytes="${rarSizes[i]}" number="${i + 1}">${id}</segment>`).join('')}</segments></file></nzb>`;

// Multi-volume obfuscated RAR (RAR4): two volumes with random names and no
// PAR2, split by content. Volume identity recovery must rebuild the set from
// the RAR headers and play the inner video byte-exactly.
function rar4Volume({ name, payload, beginsBefore, continuesAfter, firstVolume, unpSize }) {
  const sig = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]);
  const main = Buffer.alloc(13);
  main[2] = 0x73;
  main.writeUInt16LE(firstVolume ? 0x0100 : 0, 3);
  main.writeUInt16LE(13, 5);
  const nameBuf = Buffer.from(name, 'utf8');
  const fh = Buffer.alloc(32 + nameBuf.length);
  fh[2] = 0x74;
  fh.writeUInt16LE(0x8000, 3);
  fh.writeUInt16LE(fh.length, 5);
  fh.writeUInt32LE(payload.length, 7);
  fh.writeUInt32LE(unpSize, 11);
  fh[15] = 3;
  fh[24] = 20;
  fh[25] = 0x30;
  fh.writeUInt16LE(nameBuf.length, 26);
  fh.writeUInt32LE(0x20, 28);
  nameBuf.copy(fh, 32);
  fh.writeUInt16LE(0x8000 | (beginsBefore ? 0x0001 : 0) | (continuesAfter ? 0x0002 : 0), 3);
  return Buffer.concat([sig, main, fh, payload]);
}
const rarNameA = 'a8f3c9d2e1', rarNameB = 'b2c4d6e8f0a';
const rarSplitAt = 1_400_000;
const rarVolA = rar4Volume({ name: 'Rar.Feat.mkv', payload: data.subarray(0, rarSplitAt), beginsBefore: false, continuesAfter: true, firstVolume: true, unpSize: data.length });
const rarVolB = rar4Volume({ name: 'Rar.Feat.mkv', payload: data.subarray(rarSplitAt), beginsBefore: true, continuesAfter: false, firstVolume: false, unpSize: data.length });
articleRegistry.set('rm0@test', () => articleFor(rarVolA, 'Rar.Feat.mkv', 0, rarVolA.length));
articleRegistry.set('rm1@test', () => articleFor(rarVolB, 'Rar.Feat.mkv', 0, rarVolB.length));
const rarNzbFiles = [
  { subject: rarNameA, id: 'rm0@test', size: rarVolA.length },
  { subject: rarNameB, id: 'rm1@test', size: rarVolB.length },
];
const rar2NzbXml = `<?xml version="1.0" encoding="UTF-8"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">${rarNzbFiles.map((f) => `<file poster="a@b" date="1700000000" subject="[1/1] - &quot;${f.subject}&quot; yEnc (1/1)"><groups><group>alt.binaries.test</group></groups><segments><segment bytes="${f.size}" number="1">${f.id}</segment></segments></file>`).join('')}</nzb>`;

// Large archive with one data article dead on every provider: playback must
// pad the affected 1 MiB window, and a replay must reuse the persisted hole
// map instead of asking providers again. Sized so one window is under the
// 2%-of-file damage cap.
const deadArcId = 'arcdead@test';
let deadArcAttempts = 0;
const BIG_SIZE = 64 * 1024 * 1024;
const bigData = Buffer.alloc(BIG_SIZE, 0x5a);
const bigDir = fs.mkdtempSync('/tmp/ms-bigarc-');
fs.writeFileSync(path.join(bigDir, 'Feature.mkv'), bigData);
execFileSync(sevenZip, ['a', '-t7z', '-mx0', '-v16m', 'Big.7z', 'Feature.mkv'], {
  cwd: bigDir,
  stdio: 'ignore',
});
const bigVolumes = fs
  .readdirSync(bigDir)
  .filter((n) => /^Big\.7z\.\d+$/.test(n))
  .sort();
const bigParts = bigVolumes.map((name, fi) => {
  const payload = fs.readFileSync(path.join(bigDir, name));
  const n = Math.ceil(payload.length / PART);
  const bids = Array.from({ length: n }, (_, i) => `big${fi + 1}-${i + 1}@test`);
  bids.forEach((id, i) => articleRegistry.set(id, () => articleFor(payload, name, i, PART)));
  return { name, ids: bids, sizes: Array.from({ length: n }, (_, i) => Math.min(PART, payload.length - i * PART)) };
});
// A middle data part of volume 2 (headers live at the volume starts/ends).
bigParts[1].ids[20] = deadArcId;
const bigDeadXml = `<?xml version="1.0" encoding="UTF-8"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">${bigParts.map((f) => `<file poster="a@b" date="1700000000" subject="[1/1] - &quot;${f.name}&quot; yEnc (1/${f.ids.length})"><groups><group>alt.binaries.test</group></groups><segments>${f.ids.map((id, i) => `<segment bytes="${f.sizes[i]}" number="${i + 1}">${id}</segment>`).join('')}</segments></file>`).join('')}</nzb>`;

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
        const id = arg.replace(/[<>]/g, '');
        if (id === deadArcId && cmd === 'BODY') deadArcAttempts++;
        const article = articleRegistry.get(id);
        if (!article) sock.write('430 no such article\r\n');
        else if (cmd === 'STAT') sock.write(`223 0 <${id}>\r\n`);
        else { bodyCount++; sock.write(`222 0 <${id}>\r\n`); sock.write(article()); }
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
// Every article gone on every provider: listing-time pre-check must drop it.
const goneIds = Array.from({ length: nParts }, (_, i) => `gone${i + 1}@test`);
const allDeadNzbXml = `<?xml version="1.0" encoding="UTF-8"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="a@b" date="1700000000" subject="[1/1] - &quot;Dead.Release.2160p.mkv&quot; yEnc (1/${nParts})"><groups><group>alt.binaries.test</group></groups><segments>${goneIds.map((id, i) => `<segment bytes="${PART}" number="${i + 1}">${id}</segment>`).join('')}</segments></file></nzb>`;
// Obfuscated post: the subject filename carries no useful extension; playback
// must identify the Matroska magic in the first article and serve it as video.
const obfNzbXml = `<?xml version="1.0" encoding="UTF-8"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="a@b" date="1700000000" subject="[1/1] - &quot;a8f3c9d2e1&quot; yEnc (1/${nParts})"><groups><group>alt.binaries.test</group></groups><segments>${ids.map((id, i) => `<segment bytes="${PART}" number="${i + 1}">${id}</segment>`).join('')}</segments></file></nzb>`;

// Minimal PAR2 FileDescription index naming the obfuscated file. Playback must
// recover the descriptor name (or a player would only see the random stem).
function par2DescPacket(name, payload) {
  const rawName = Buffer.from(name + '\0', 'utf8');
  const nameBuf = Buffer.alloc(Math.ceil(rawName.length / 4) * 4);
  rawName.copy(nameBuf);
  const body = Buffer.alloc(56 + nameBuf.length);
  crypto.randomBytes(16).copy(body, 0);
  crypto.createHash('md5').update(payload).digest().copy(body, 16);
  crypto.createHash('md5').update(payload.subarray(0, 16 * 1024)).digest().copy(body, 32);
  body.writeBigUInt64LE(BigInt(payload.length), 48);
  nameBuf.copy(body, 56);
  const packet = Buffer.alloc(64 + body.length);
  Buffer.from('PAR2\x00PKT', 'latin1').copy(packet, 0);
  packet.writeBigUInt64LE(BigInt(packet.length), 8);
  Buffer.from('PAR 2.0\x00FileDesc', 'latin1').copy(packet, 48);
  body.copy(packet, 64);
  return packet;
}
const par2Bytes = par2DescPacket('Real.Movie.2024.mkv', data);
articleRegistry.set('par2idx@test', () => articleFor(par2Bytes, 'Index.par2', 0, par2Bytes.length));
const par2NzbXml = `<?xml version="1.0" encoding="UTF-8"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="a@b" date="1700000000" subject="[1/1] - &quot;Index.par2&quot; yEnc (1/1)"><groups><group>alt.binaries.test</group></groups><segments><segment bytes="${par2Bytes.length}" number="1">par2idx@test</segment></segments></file><file poster="a@b" date="1700000000" subject="[1/1] - &quot;a8f3c9d2e1&quot; yEnc (1/${nParts})"><groups><group>alt.binaries.test</group></groups><segments>${ids.map((id, i) => `<segment bytes="${PART}" number="${i + 1}">${id}</segment>`).join('')}</segments></file></nzb>`;
let nzbFetches = 0;
let xFetches = 0;
const nzbSrv = http.createServer((q, r) => {
  nzbFetches++;
  if (q.url.endsWith('/x.nzb')) xFetches++;
  const xml = q.url.includes('par2') ? par2NzbXml : q.url.includes('arcdead') ? bigDeadXml : q.url.includes('alldead') ? allDeadNzbXml : q.url.includes('dead') ? deadNzbXml : q.url.includes('obf') ? obfNzbXml : q.url.includes('split') ? splitNzbXml : q.url.includes('arc') ? arcNzbXml : q.url.includes('rar2') ? rar2NzbXml : q.url.includes('rar') ? rarNzbXml : q.url.includes('pair') ? pairNzbXml : nzbXml;
  r.writeHead(200, { 'Content-Type': 'application/x-nzb' }).end(xml);
});
await new Promise((r) => nzbSrv.listen(11920, r));

Object.assign(process.env, { NNTP_HOST: '127.0.0.1', NNTP_PORT: '11919', NNTP_TLS: '0', NNTP_USER: 'u', NNTP_PASS: 'p', NNTP_CONNS: '4', PORT: '8788', CACHE_GB: '0', KEY: 'k', DATA_DIR: '/tmp/ms-data-' + Date.now(), CINEMETA_URL: 'http://127.0.0.1:11922', PRECHECK_SYNC: '2', PRECHECK_BUDGET_MS: '2500' });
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
const nab = http.createServer((q, r) => {
  if (q.url.includes('t=caps')) {
    return r.writeHead(200, { 'Content-Type': 'application/xml' }).end('<?xml version="1.0"?><caps><server title="mock"/></caps>');
  }
  const item = (title, size, url) => `<item><title>${title}</title><link>${url}</link><pubDate>Mon, 30 Nov 2026 00:00:00 +0000</pubDate><enclosure url="${url}" length="${size}" type="application/x-nzb"/></item>`;
  const items = q.url.includes('imdbid=999')
    ? item('Dead.Release.2160p', 2345678, 'http://127.0.0.1:11920/alldead.nzb') +
      item('Good.Release.1080p', 2345678, 'http://127.0.0.1:11920/x.nzb')
    : item('Show.S01E01.1080p', 2345678, 'http://127.0.0.1:11920/x.nzb');
  r.writeHead(200, { 'Content-Type': 'application/xml' }).end(`<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>${items}</channel></rss>`);
});
await new Promise((r) => nab.listen(11921, r));
// Minimal Cinemeta replacement so the addon /stream route resolves without
// the public internet (which CI may not have).
const cinemeta = http.createServer((q, r) =>
  r.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ meta: { name: 'Precheck Test', year: '2026' } })));
await new Promise((r) => cinemeta.listen(11922, r));
const post = (p, b) => fetch(`${base}${p}?key=k`, { method: 'POST', body: JSON.stringify(b) }).then((r) => r.json());
const c = await post('/api/save', { kind: 'indexer', item: { name: 'mock', url: 'http://127.0.0.1:11921', apiKey: 'secret' } });
check('indexer saved, key not leaked', c.indexers.length === 1 && !JSON.stringify(c).includes('secret'));
const ix = c.indexers[0].id;
check('indexer test', (await post('/api/test', { kind: 'indexer', id: ix })).message === 'Connected');
const found = await (await fetch(`${base}/api/search?q=show&key=k`)).json();
check('search via indexer', found.length === 1 && found[0].size === 2345678 && found[0].indexer === 'mock');
// Addon listing pre-check: a release whose sampled articles are absent on
// every provider must be dropped before it is offered; the live release stays.
const listing = await (await fetch(`${base}/stream/movie/tt999.json?key=k`)).json();
check(
  'listing pre-check drops dead release',
  Array.isArray(listing.streams) && listing.streams.length === 1 && /Good\.Release/.test(listing.streams[0].title)
);
// Editing keeps the stored secret when the field is left blank.
const editedIx = await post('/api/save', { kind: 'indexer', item: { id: ix, name: 'mock-renamed', url: 'http://127.0.0.1:11921', apiKey: '' } });
check('indexer edit keeps stored key', editedIx.indexers[0].id === ix && editedIx.indexers[0].name === 'mock-renamed' && editedIx.indexers[0].hasKey === true && !('apiKey' in editedIx.indexers[0]));
const pc = await (await fetch(`${base}/api/config?key=k`)).json();
const editedProv = await post('/api/save', { kind: 'provider', item: { id: pc.providers[0].id, name: pc.providers[0].name, host: pc.providers[0].host, port: pc.providers[0].port, tls: pc.providers[0].tls, username: pc.providers[0].username, maxConnections: pc.providers[0].maxConnections, password: '' } });
check('provider edit keeps stored password', editedProv.providers[0].id === pc.providers[0].id && editedProv.providers[0].hasPassword === true && !('password' in editedProv.providers[0]));
check('provider test (fake NNTP)', (await post('/api/test', { kind: 'provider', id: pc.providers[0].id })).ok === true);
const man = await (await fetch(`${base}/k/manifest.json`)).json();
check('stremio manifest at /<key>/manifest.json', man.resources[0] === 'stream' && man.idPrefixes[0] === 'tt');
check('no key -> 401', (await fetch(`${base}/api/config`)).status === 401);
// Obfuscated release: no recognizable extension, magic-based detection.
const obfPlay = await fetch(`${base}/play?nzb=${encodeURIComponent('http://127.0.0.1:11920/obf.nzb')}&key=k`, { redirect: 'manual' });
const obfLoc = obfPlay.headers.get('location');
check('obfuscated release plays via magic detection', obfPlay.status === 302 && /\.mkv$/.test(obfLoc ?? ''));
if (obfLoc) {
  const obf = Buffer.from(await (await fetch(base + obfLoc, { headers: { Range: 'bytes=0-9999' } })).arrayBuffer());
  check('obfuscated stream is byte-exact', obf.equals(data.subarray(0, 10000)));
}
// PAR2 FileDescription recovers the real name even though the article subject
// and yEnc name are random.
const par2Play = await fetch(`${base}/play?nzb=${encodeURIComponent('http://127.0.0.1:11920/par2.nzb')}&key=k`, { redirect: 'manual' });
const par2Loc = par2Play.headers.get('location');
check('PAR2 recovers obfuscated filename', par2Play.status === 302 && /Real\.Movie\.2024\.mkv$/.test(par2Loc ?? ''));
if (par2Loc) {
  const recovered = Buffer.from(await (await fetch(base + par2Loc)).arrayBuffer());
  check('PAR2-recovered stream is byte-exact', recovered.equals(data));
}
// Numeric-split media: Movie.mkv.001..003 must play as one concatenated file.
const splitPlay = await fetch(`${base}/play?nzb=${encodeURIComponent('http://127.0.0.1:11920/split.nzb')}&key=k`, { redirect: 'manual' });
const splitLoc = splitPlay.headers.get('location');
check('numeric-split media joins', splitPlay.status === 302 && /Join\.Test\.mkv$/.test(splitLoc ?? ''));
if (splitLoc) {
  const joined = Buffer.from(await (await fetch(base + splitLoc)).arrayBuffer());
  check(`numeric-split stream is byte-exact (${joined.length} B)`, joined.equals(data));
}
// Multi-volume 7z: inspect headers, map the stored inner video, stream by
// random access (no extraction).
const arcPlay = await fetch(`${base}/play?nzb=${encodeURIComponent('http://127.0.0.1:11920/arc.nzb')}&key=k`, { redirect: 'manual' });
const arcLoc = arcPlay.headers.get('location');
check('7z multi-volume archive opens', arcPlay.status === 302 && /Feature\.mkv$/.test(arcLoc ?? ''));
if (arcLoc) {
  const fromArc = Buffer.from(await (await fetch(base + arcLoc)).arrayBuffer());
  check(`7z inner stream is byte-exact (${fromArc.length} B)`, fromArc.equals(data));
  const mid = await fetch(base + arcLoc, { headers: { Range: `bytes=${PART - 10}-${PART + 5000}` } });
  check('7z inner mid-range byte-exact', mid.status === 206 && Buffer.from(await mid.arrayBuffer()).equals(data.subarray(PART - 10, PART + 5001)));

  // Drop the warm session: reopening must rebuild from the persisted layout
  // (no archive header re-parse) and still serve byte-exact data.
  const arcHash = /\/stream\/([0-9a-f]+)\//.exec(arcLoc)?.[1];
  const closed = await (await fetch(`${base}/api/sessions/close?key=k`, { method: 'POST', body: JSON.stringify({ hash: arcHash }) })).json();
  check('archive session closed for replay', closed.closed === 1);
  const replay = await fetch(`${base}/play?nzb=${encodeURIComponent('http://127.0.0.1:11920/arc.nzb')}&key=k`, { redirect: 'manual' });
  const replayLoc = replay.headers.get('location');
  const live = await (await fetch(`${base}/api/sessions?key=k`)).json();
  check('archive replay used cached layout', replay.status === 302 && live.find((x) => x.hash === arcHash)?.cachedLayout === true);
  if (replayLoc) {
    const replayBytes = Buffer.from(await (await fetch(base + replayLoc)).arrayBuffer());
    check('archive replay byte-exact', replayBytes.equals(data));
  }
}
// Two-part numeric split: Pair.Only.mkv.001/.002 must join into one stream.
const pairPlay = await fetch(`${base}/play?nzb=${encodeURIComponent('http://127.0.0.1:11920/pair.nzb')}&key=k`, { redirect: 'manual' });
const pairLoc = pairPlay.headers.get('location');
check('two-part numeric split joins', pairPlay.status === 302 && /Pair\.Only\.mkv$/.test(pairLoc ?? ''));
if (pairLoc) {
  const pair = Buffer.from(await (await fetch(base + pairLoc)).arrayBuffer());
  check(`two-part joined stream is byte-exact (${pair.length} B)`, pair.equals(data));
}
// Single-volume RAR via name-based grouping.
const rarPlay = await fetch(`${base}/play?nzb=${encodeURIComponent('http://127.0.0.1:11920/rar.nzb')}&key=k`, { redirect: 'manual' });
const rarLoc = rarPlay.headers.get('location');
check('rar single-volume opens via name group', rarPlay.status === 302 && /Rar\.Feature\.mkv$/.test(rarLoc ?? ''));
if (rarLoc) {
  const rar = Buffer.from(await (await fetch(base + rarLoc)).arrayBuffer());
  check(`rar inner stream is byte-exact (${rar.length} B)`, rar.equals(data));
}
// Obfuscated multi-volume RAR: no volume names survived, so content-derived
// volume identity must recover the split chain and play the inner video.
const rar2Play = await fetch(`${base}/play?nzb=${encodeURIComponent('http://127.0.0.1:11920/rar2.nzb')}&key=k`, { redirect: 'manual' });
const rar2Loc = rar2Play.headers.get('location');
check('obfuscated multi-volume RAR opens via identity', rar2Play.status === 302 && /Rar\.Feat\.mkv$/.test(rar2Loc ?? ''));
if (rar2Loc) {
  const rar2 = Buffer.from(await (await fetch(base + rar2Loc)).arrayBuffer());
  check(`obfuscated RAR inner stream is byte-exact (${rar2.length} B)`, rar2.equals(data));
}
// Damaged archive: the dead data article pads exactly one 1 MiB window; the
// rest stays byte-exact, and the replay pre-pads from the persisted hole map
// without another provider attempt.
const W0 = 128 * 1024, W = 1 << 20;
const deadArcPlay = await fetch(`${base}/play?nzb=${encodeURIComponent('http://127.0.0.1:11920/arcdead.nzb')}&key=k`, { redirect: 'manual' });
const deadArcLoc = deadArcPlay.headers.get('location');
check('damaged archive opens', deadArcPlay.status === 302 && !!deadArcLoc);
if (deadArcLoc) {
  const got = Buffer.from(await (await fetch(base + deadArcLoc)).arrayBuffer());
  check('damaged archive keeps total length', got.length === BIG_SIZE);
  let firstDiff = -1, lastDiff = -1, diffs = 0, onlyZeros = true;
  for (let i = 0; i < BIG_SIZE; i++) {
    if (got[i] === bigData[i]) continue;
    if (got[i] !== 0) onlyZeros = false;
    if (firstDiff < 0) firstDiff = i;
    lastDiff = i;
    diffs++;
  }
  check('damaged archive pads exactly one window', diffs === W && onlyZeros);
  check('padded window is window-aligned', firstDiff >= W0 && (firstDiff - W0) % W === 0);
  if (firstDiff >= 0) {
    check('damaged archive head byte-exact', got.subarray(0, firstDiff).equals(bigData.subarray(0, firstDiff)));
    check('damaged archive tail byte-exact', lastDiff + 1 >= BIG_SIZE || got.subarray(lastDiff + 1).equals(bigData.subarray(lastDiff + 1)));
  }
  check('damaged archive attempted the dead article', deadArcAttempts > 0);

  const deadArcHash = /\/stream\/([0-9a-f]+)\//.exec(deadArcLoc)?.[1];
  await fetch(`${base}/api/sessions/close?key=k`, { method: 'POST', body: JSON.stringify({ hash: deadArcHash }) });
  deadArcAttempts = 0;
  const replay = await fetch(`${base}/play?nzb=${encodeURIComponent('http://127.0.0.1:11920/arcdead.nzb')}&key=k`, { redirect: 'manual' });
  const replayLoc = replay.headers.get('location');
  if (replayLoc && firstDiff >= 0) {
    // Prime window at the same file offset is fully inside the persisted hole,
    // so it must be served as zeros with no provider attempt.
    const pre = await fetch(base + replayLoc, { headers: { Range: `bytes=${firstDiff}-${firstDiff + W0 - 1}` } });
    const pad = Buffer.from(await pre.arrayBuffer());
    check('damaged archive replay pre-pads from hole map', pre.status === 206 && pad.length === W0 && pad.every((b) => b === 0));
    check('damaged archive replay made no provider attempt', deadArcAttempts === 0);
  }
}
fs.rmSync(arcDir, { recursive: true, force: true });
fs.rmSync(bigDir, { recursive: true, force: true });
const nzbB64 = Buffer.from(found[0].nzb).toString('base64url');
const pl = await fetch(`${base}/k/play?n=${nzbB64}`, { redirect: 'manual' });
check('addon-style /<key>/play?n= redirects', pl.status === 302 && pl.headers.get('location').startsWith('/k/stream/'));
check('NZB cached: repeated play did not re-fetch', xFetches === 1);

// Dead first articles: the release must fail fast, be blocklisted, and /play
// must fall over to the next candidate in the same play token.
const deadUrl = 'http://127.0.0.1:11920/dead.nzb';
const goodUrl = 'http://127.0.0.1:11920/x.nzb';
const token = Buffer.from(JSON.stringify({ u: [deadUrl, goodUrl] })).toString('base64url');
const fb = await fetch(`${base}/play?n=${token}&key=k`, { redirect: 'manual' });
const fbLoc = fb.headers.get('location');
check('dead release fails over to next candidate', fb.status === 302 && !!fbLoc);
if (fbLoc) {
  const got = Buffer.from(await (await fetch(base + fbLoc, { headers: { Range: 'bytes=0-999' } })).arrayBuffer());
  check('failover stream is byte-exact', got.equals(data.subarray(0, 1000)));
}
const directDead = await fetch(`${base}/play?nzb=${encodeURIComponent(deadUrl)}&key=k`, { redirect: 'manual' });
check('blocklisted release is refused without re-opening', directDead.status === 422);
// Live stats endpoint backing the dashboard.
const stats = await (await fetch(`${base}/api/stats?key=k`)).json();
check('api stats returns tiles', stats.tiles && typeof stats.tiles.currentBytesPerSec === 'number' && typeof stats.tiles.activeStreams === 'number');
check('api stats lists live streams', Array.isArray(stats.streams));
check('api stats lists providers with names', Array.isArray(stats.providers) && !!stats.providers[0]?.name);
check('api stats has system/version', stats.system?.cpu?.cores > 0 && !!stats.version?.node);
check('api stats records lifetime totals', stats.totals?.bytesDownloaded > 0 && stats.totals?.bytesServed > 0);
check('api stats records logical cache lookups', stats.cache && stats.cache.hits + stats.cache.misses > 0);
check('api stats has persisted bandwidth', stats.bandwidth && stats.bandwidth.today.downloaded > 0);
check('api stats reports tracking start', typeof stats.bandwidth.trackedSince === 'string');
check('api stats lists recent sessions', Array.isArray(stats.sessions) && stats.sessions.length > 0);
check('api stats has recent logs array', Array.isArray(stats.recentLogs) && stats.recentLogs.length > 0);
check('recent activity records playback/NZB info', stats.recentLogs.some((l) => l.level === 'info'));
check('activity entries include timing', stats.recentLogs.some((l) => l.level === 'info' && /\d+\.\d+s/.test(l.msg)));
check('api stats reports provider configured', stats.providersConfigured === true);
const a24 = await (await fetch(`${base}/api/activity?range=24h&key=k`)).json();
const a10 = await (await fetch(`${base}/api/activity?range=10d&key=k`)).json();
check('api activity 24h returns entries and counts', a24.range === '24h' && a24.entries.length > 0 && a24.counts['24h'] >= a24.entries.length);
check('api activity 10d includes the 24h window', a10.range === '10d' && a10.counts['10d'] >= a10.counts['24h'] && a10.entries.length > 0);
check('api activity is newest first', a10.entries[0].at >= a10.entries[a10.entries.length - 1].at);
const cleared = await post('/api/activity/clear', {});
check('api activity clear removes rows', cleared.cleared > 0);
const afterClear = await (await fetch(`${base}/api/activity?range=10d&key=k`)).json();
check('api activity empty after clear', afterClear.entries.length === 0 && afterClear.counts['24h'] === 0 && afterClear.counts['10d'] === 0);
console.log('NNTP BODY commands issued:', bodyCount);
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
