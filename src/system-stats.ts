import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Live host/process resource readings for the dashboard "System" card. CPU is
 * sampled on a short background interval (not per request) so the percentage
 * reflects the last couple of seconds instead of averaging over however long
 * the dashboard was closed.
 */
export interface SystemStats {
  cpu: {
    /** Whole-host CPU utilisation, percent (0–100). */
    systemPercent: number;
    /** This Node process, percent of one core (may exceed 100). */
    processPercent: number;
    /** Logical cores visible to the process. */
    cores: number;
    /** 1/5/15-minute host load averages. */
    load1: number;
    load5: number;
    load15: number;
  };
  memory: {
    /** Host physical memory in bytes. */
    total: number;
    free: number;
    used: number;
  };
  process: {
    /** Resident set size in bytes. */
    rss: number;
    heapUsed: number;
    heapTotal: number;
    /** Process uptime in seconds. */
    uptimeSec: number;
    pid: number;
  };
}

/** App + runtime identity, read once from package.json. */
export interface VersionInfo {
  app: string;
  node: string;
  platform: string;
  arch: string;
}

interface CpuTimes {
  idle: number;
  total: number;
}

function readCpuTimes(): CpuTimes {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

let lastCpu = readCpuTimes();
let lastCpuAt = Date.now();
let lastProc = process.cpuUsage();
let lastProcAt = Date.now();

let systemPercent = 0;
let processPercent = 0;

function sample(): void {
  const now = Date.now();
  const cpu = readCpuTimes();
  const totalDelta = cpu.total - lastCpu.total;
  const idleDelta = cpu.idle - lastCpu.idle;
  if (totalDelta > 0) {
    const used = 1 - idleDelta / totalDelta;
    systemPercent = Math.min(100, Math.max(0, used * 100));
  }
  lastCpu = cpu;
  lastCpuAt = now;

  const proc = process.cpuUsage(lastProc);
  const elapsedMs = now - lastProcAt;
  if (elapsedMs > 0) {
    processPercent = ((proc.user + proc.system) / 1000 / elapsedMs) * 100;
  }
  lastProc = process.cpuUsage();
  lastProcAt = now;
}

// Keep the reading current even when nobody is polling /api/stats. `unref` so
// the sampler never holds the process open (tests, graceful shutdown).
const sampler = setInterval(sample, 2_000);
sampler.unref();

/** Latest sampled CPU plus fresh memory/uptime readings. */
export function systemStats(): SystemStats {
  const total = os.totalmem();
  const free = os.freemem();
  const mem = process.memoryUsage();
  const [load1, load5, load15] = os.loadavg();
  return {
    cpu: {
      systemPercent: Math.round(systemPercent * 10) / 10,
      processPercent: Math.round(processPercent * 10) / 10,
      cores: os.cpus().length,
      load1: Math.round(load1 * 100) / 100,
      load5: Math.round(load5 * 100) / 100,
      load15: Math.round(load15 * 100) / 100,
    },
    memory: { total, free, used: total - free },
    process: {
      rss: mem.rss,
      heapUsed: mem.heapUsed,
      heapTotal: mem.heapTotal,
      uptimeSec: Math.round(process.uptime()),
      pid: process.pid,
    },
  };
}

let cachedVersion: VersionInfo | undefined;

/** App version from package.json + runtime identity (cached). */
export function versionInfo(): VersionInfo {
  if (!cachedVersion) {
    let app = '0.0.0';
    try {
      const pkg = JSON.parse(
        fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')
      ) as { version?: string };
      if (pkg.version) app = pkg.version;
    } catch {
      // Version is cosmetic; never fail a stats request over it.
    }
    cachedVersion = {
      app,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    };
  }
  return cachedVersion;
}
