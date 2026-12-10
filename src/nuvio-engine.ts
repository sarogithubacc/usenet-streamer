/**
 * Client for the vendored Nuvio usenet engine sidecar
 * (third_party/nuvio-usenet-engine, GPL-3.0; see go/README.md).
 *
 * The engine is a standalone Go process: it reads a JSON bootstrap record
 * (control token, memory cap, NZB cache dir) from stdin, binds 127.0.0.1 on
 * an ephemeral port, and prints {"protocol":1,"port":N} on stdout. Stdin is
 * held open for the child's lifetime (EOF = parent gone = child exits).
 * Control requests use the bearer token; media is served from unguessable
 * capability paths. Provider credentials travel only inside server URLs on
 * the loopback control call — never log them.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createLogger } from './logging/logger.js';

const logger = createLogger('nuvio-engine');

export interface NuvioOpened {
  id: string;
  /** Capability path on the engine, e.g. /stream/<id>/<filename>. */
  path: string;
  filename: string;
  size: number;
}

export interface NuvioServerInput {
  host: string;
  port: number;
  tls: boolean;
  username?: string;
  password?: string;
  maxConnections: number;
  priority: number;
}

/** Map one provider config to the engine's server URL form. Never log output. */
export function providerToEngineUrl(p: NuvioServerInput): string {
  const scheme = p.tls ? 'nntps' : 'nntp';
  const userinfo = p.username
    ? `${encodeURIComponent(p.username)}${p.password !== undefined ? ':' + encodeURIComponent(p.password) : ''}@`
    : '';
  const host = p.host.includes(':') && !p.host.startsWith('[') ? `[${p.host}]` : p.host;
  const conns = Math.max(1, Math.min(4096, Math.floor(p.maxConnections) || 1));
  return `${scheme}://${userinfo}${host}:${p.port}/${conns}?priority=${Math.max(0, Math.floor(p.priority) || 0)}`;
}

export interface NuvioOpenConfig {
  profile: string;
  maxConnections: number;
  fastNZBFetch: boolean;
  cacheNZB: boolean;
  allowPrivateNetwork: boolean;
  holeFilling: boolean;
  maxMissingArticles: number;
  maxConsecutiveMissing: number;
}

const scrub = (s: string) => s.replace(/https?:\/\/\S+/g, '<url>').slice(0, 300);

export class NuvioEngineClient {
  private child: ChildProcess | null = null;
  private ready: Promise<number> | null = null;
  private portNum = 0;
  private readonly token = crypto.randomBytes(24).toString('hex');

  constructor(
    private readonly binPath: string,
    private readonly memoryMiB: number,
    private readonly nzbCacheDir: string
  ) {}

  /** Engine TCP port, or 0 while not started. */
  get port(): number {
    return this.portNum;
  }

  /** Control token; the shell uses it to gate its loopback NZB route. */
  get controlToken(): string {
    return this.token;
  }

  /** Spawn (once) and resolve with the engine port once it reports ready. */
  private ensureStarted(): Promise<number> {
    if (this.ready) return this.ready;
    this.ready = new Promise<number>((resolve, reject) => {
      try {
        fs.mkdirSync(this.nzbCacheDir, { recursive: true });
      } catch {
        /* engine will surface cache errors itself; opening still works */
      }
      const child = spawn(this.binPath, [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, GODEBUG: process.env.GODEBUG ?? 'madvdontneed=1' },
      });
      this.child = child;
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        this.ready = null;
        this.child = null;
        this.portNum = 0;
        reject(err);
      };
      child.on('error', (err) => fail(err));
      child.on('exit', (code, signal) => {
        if (this.child === child) {
          this.child = null;
          this.portNum = 0;
          this.ready = null;
        }
        if (!settled) fail(new Error(`nuvio engine exited before ready (code=${code} signal=${signal})`));
        else logger.warn({ code, signal }, 'nuvio engine process exited');
      });
      child.stderr?.on('data', (d: Buffer) => {
        const line = d.toString().trim();
        if (line) logger.warn({ engine: scrub(line) }, 'nuvio engine stderr');
      });
      let buf = '';
      child.stdout?.on('data', (d: Buffer) => {
        buf += d.toString();
        const nl = buf.indexOf('\n');
        if (nl < 0 || settled) return;
        try {
          const ready = JSON.parse(buf.slice(0, nl)) as { protocol?: number; port?: number };
          if (!ready.port) throw new Error('missing port');
          this.portNum = ready.port;
          settled = true;
          logger.info({ port: ready.port }, 'nuvio engine ready');
          resolve(ready.port);
        } catch (err) {
          fail(new Error(`nuvio engine bad readiness record: ${(err as Error).message}`));
        }
      });
      const bootstrap = JSON.stringify({
        token: this.token,
        memoryMiB: this.memoryMiB,
        nzbCacheDir: this.nzbCacheDir,
      });
      child.stdin?.on('error', () => { /* surfaced via exit handler */ });
      child.stdin?.write(bootstrap + '\n');
      // stdin intentionally left open: EOF tells the engine the parent died.
    });
    return this.ready;
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 30_000
  ): Promise<{ status: number; text: string }> {
    const port = await this.ensureStarted();
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: res.status, text: await res.text() };
  }

  /** Open a streaming session for an NZB URL. Throws on failure. */
  async openSession(opts: {
    nzbUrl: string;
    servers: string[];
    config: NuvioOpenConfig;
    headers?: Record<string, string>;
  }): Promise<NuvioOpened> {
    const { status, text } = await this.request(
      'POST',
      '/sessions',
      { nzbUrl: opts.nzbUrl, servers: opts.servers, headers: opts.headers, config: opts.config },
      180_000
    );
    if (status < 200 || status >= 300) {
      throw new Error(`nuvio open failed (HTTP ${status}): ${scrub(text.trim())}`);
    }
    let parsed: { id?: string; path?: string; filename?: string; size?: number };
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('nuvio open failed: bad response');
    }
    if (!parsed.id || !parsed.path || !parsed.filename || typeof parsed.size !== 'number') {
      throw new Error('nuvio open failed: incomplete response');
    }
    return { id: parsed.id, path: parsed.path, filename: parsed.filename, size: parsed.size };
  }

  /** Close a session. Best-effort: never throws. */
  async closeSession(id: string): Promise<void> {
    try {
      await this.request('DELETE', `/sessions/${encodeURIComponent(id)}`, undefined, 10_000);
    } catch (err) {
      logger.debug({ err: (err as Error)?.message }, 'nuvio close session failed');
    }
  }

  /** Stop the child (stdin EOF + SIGTERM fallback). */
  stop(): void {
    const child = this.child;
    if (!child) return;
    this.child = null;
    this.portNum = 0;
    this.ready = null;
    try {
      child.stdin?.end();
    } catch {
      /* ignore */
    }
    try {
      child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
}
