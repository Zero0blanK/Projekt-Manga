import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { TranslationAccelerator } from '@projekt-manga/schemas';
import { ServiceUnavailableError, UpstreamError } from '../utils/customErrors.js';
import {
  findLlamaServer,
  localPath,
  modelsDir,
  type TranslationModel,
} from './translationModels.service.js';

/**
 * The llama.cpp `llama-server` that runs the GGUF translation models: started on first use
 * on a loopback port of its own, kept warm across pages, and stopped after five idle minutes,
 * when the model or where it runs changes, and when this server exits.
 *
 * Where it runs: on the GPU when the model fits there, partly on it when it nearly fits
 * (llama.cpp's own --fit chooses the layers), else on the CPU with llama.cpp's own threads.
 */

export interface GpuDevice {
  name: string;
  vramBytes: number;
}

const IDLE_MS = 5 * 60_000;
const START_TIMEOUT_MS = 120_000;
export const MIN_CONTEXT = 2048;
const GiB = 1024 ** 3;

/** `llama-server --list-devices`: lines like `  Vulkan0: AMD Radeon RX 7700 XT (12272 MiB, 11312 MiB free)`. */
export function parseDevices(output: string): GpuDevice[] {
  return [...output.matchAll(/^\s*[A-Za-z]+\d+:\s*(.+?)\s*\((\d+)\s*MiB/gm)].map((match) => ({
    name: match[1],
    vramBytes: Number(match[2]) * 1024 * 1024,
  }));
}

/** `reg query <display class> /s /v <name>`: each adapter's key and that value. */
export function parseRegistry(output: string, name: string): Map<string, string> {
  const found = new Map<string, string>();
  let key = '';
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith('HKEY_')) key = line.trim();
    const match = line.match(/^\s+(\S+)\s+REG_\w+\s+(.*)$/);
    if (key && match && match[1] === name) found.set(key, match[2].trim());
  }
  return found;
}

const run = (file: string, args: string[]) =>
  new Promise<string>((resolve) =>
    execFile(file, args, { timeout: 15_000, windowsHide: true, maxBuffer: 4 << 20 }, (_, out) =>
      resolve(String(out ?? '')),
    ),
  );

const DISPLAY_CLASS =
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}';

/**
 * The GPUs as the operating system reports them, for recommending a model before llama.cpp
 * is downloaded. llama.cpp's own list replaces this once it is.
 */
async function systemDevices(): Promise<GpuDevice[]> {
  if (process.platform === 'win32') {
    const [memory, names] = await Promise.all([
      run('reg', ['query', DISPLAY_CLASS, '/s', '/v', 'HardwareInformation.qwMemorySize']),
      run('reg', ['query', DISPLAY_CLASS, '/s', '/v', 'DriverDesc']),
    ]);
    const described = parseRegistry(names, 'DriverDesc');
    return [...parseRegistry(memory, 'HardwareInformation.qwMemorySize')]
      .map(([key, value]) => ({ name: described.get(key) ?? 'GPU', vramBytes: Number(value) }))
      .filter((gpu) => Number.isFinite(gpu.vramBytes) && gpu.vramBytes > 0);
  }
  if (process.platform === 'darwin') {
    // Apple silicon shares memory with the GPU; Metal lets it use about two thirds.
    return process.arch === 'arm64'
      ? [{ name: 'Apple GPU', vramBytes: Math.floor((os.totalmem() * 2) / 3) }]
      : [];
  }
  const nvidia = (
    await run('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'])
  )
    .split('\n')
    .map((line) => line.split(','))
    .filter((parts) => parts.length === 2 && Number(parts[1]) > 0)
    .map(([name, mib]) => ({ name: name.trim(), vramBytes: Number(mib) * 1024 * 1024 }));
  if (nvidia.length > 0) return nvidia;
  const cards = await fs.promises.readdir('/sys/class/drm').catch(() => [] as string[]);
  const amd: GpuDevice[] = [];
  for (const card of cards.filter((name) => /^card\d+$/.test(name))) {
    const total = await fs.promises
      .readFile(`/sys/class/drm/${card}/device/mem_info_vram_total`, 'utf8')
      .catch(() => '');
    if (Number(total) > 0) amd.push({ name: 'AMD GPU', vramBytes: Number(total) });
  }
  return amd;
}

let devices: Promise<GpuDevice[]> | null = null;

/** The GPUs llama.cpp can use; before it is downloaded, those the system reports. */
export function listDevices(): Promise<GpuDevice[]> {
  devices ??= (async () => {
    const exe = await findLlamaServer();
    if (!exe) return null;
    const output = await new Promise<string>((resolve) =>
      execFile(exe, ['--list-devices'], { timeout: 30_000, windowsHide: true }, (_, out, err) =>
        resolve(`${out}\n${err}`),
      ),
    );
    return parseDevices(output);
  })().then((found) => {
    if (found !== null) return found;
    devices = null;
    return systemDevices().catch(() => []);
  });
  return devices;
}

export type Placement = 'cpu' | 'all' | 'auto';

/** Where a model of `modelBytes` runs: all on the GPU, as much as fits, or on the CPU. */
export function placement(
  modelBytes: number,
  gpus: readonly GpuDevice[],
  accelerator: TranslationAccelerator,
): Placement {
  const vram = Math.max(0, ...gpus.map((gpu) => gpu.vramBytes));
  if (accelerator === 'cpu' || vram === 0) return 'cpu';
  // The weights, the KV cache and the GPU's own working room.
  if (vram >= modelBytes * 1.2 + GiB) return 'all';
  return accelerator === 'gpu' || vram >= 2 * GiB ? 'auto' : 'cpu';
}

export function serverArgs(options: {
  model: string;
  family: TranslationModel['family'];
  port: number;
  context: number;
  placement: Placement;
}): string[] {
  return [
    '-m',
    options.model,
    '--host',
    '127.0.0.1',
    '--port',
    String(options.port),
    '-c',
    String(options.context),
    // One slot: each request reuses the last one's prompt cache.
    '-np',
    '1',
    '--jinja',
    ...(options.family === 'plamo' ? ['--no-prefill-assistant'] : []),
    ...(options.placement === 'cpu'
      ? ['-ngl', '0', '--device', 'none']
      : ['-ngl', options.placement, '-fa', 'on', '-ctk', 'q8_0', '-ctv', 'q8_0']),
  ];
}

interface Running {
  key: string;
  context: number;
  port: number;
  process: ChildProcess;
}

let running: Running | null = null;
let idle: NodeJS.Timeout | null = null;
let exitHooked = false;
let swept = false;

/** Where the running llama-server's process id is kept, for after a crash of this server. */
const pidFile = () => path.join(modelsDir(), 'llama-server.pid');

/** Stops llama-server, if it runs. */
export function stopLlama(): void {
  if (idle) clearTimeout(idle);
  idle = null;
  const stopping = running;
  running = null;
  if (stopping && stopping.process.exitCode === null) stopping.process.kill();
  if (stopping) fs.rmSync(pidFile(), { force: true });
}

export type ProcessNameReader = (pid: number) => Promise<string>;

const defaultReadProcessName: ProcessNameReader = (pid) =>
  process.platform === 'win32'
    ? run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'])
    : run('ps', ['-p', String(pid), '-o', 'comm=']);

/**
 * Stops a llama-server left running when this server was killed or crashed (its exit hook
 * never ran): the process in the pid file, if it is still a llama-server.
 */
export async function stopOrphanedLlama(
  readProcessName: ProcessNameReader = defaultReadProcessName,
): Promise<void> {
  swept = true;
  const pid = Number(await fs.promises.readFile(pidFile(), 'utf8').catch(() => ''));
  if (!Number.isInteger(pid) || pid <= 0 || pid === running?.process.pid) return;
  const name = await readProcessName(pid);
  // A recycled id belongs to some other program: leave it alone.
  if (name.toLowerCase().includes('llama-server')) {
    try {
      process.kill(pid);
    } catch {
      // Already gone.
    }
  }
  await fs.promises.rm(pidFile(), { force: true });
}

function keepWarm() {
  if (idle) clearTimeout(idle);
  idle = setTimeout(stopLlama, IDLE_MS);
  idle.unref();
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

/** Why llama-server didn't start, from the end of its log. */
export function startFailure(log: string): string {
  // The Linux build runs on Vulkan, whose loader some systems don't have.
  if (/libvulkan/i.test(log))
    return "The translation model couldn't start: it needs the Vulkan loader. Install libvulkan1 (Debian, Ubuntu) or vulkan-loader (Fedora, Arch), then try again.";
  const last = log.trim().split(/\r?\n/).pop() ?? '';
  return `The translation model couldn't start${last ? `: ${last.slice(0, 200)}` : ''}`;
}

async function waitUntilHealthy(port: number, child: ChildProcess, log: () => string) {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) break;
    const healthy = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(2000),
    }).then(
      (response) => response.ok,
      () => false,
    );
    if (healthy) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  child.kill();
  throw new ServiceUnavailableError(startFailure(log()));
}

async function ensureRunning(
  model: TranslationModel,
  accelerator: TranslationAccelerator,
  context: number,
): Promise<Running> {
  const exe = await findLlamaServer();
  if (!exe) throw new ServiceUnavailableError("The translation model's runtime isn't downloaded");
  const bytes = model.files.reduce((sum, file) => sum + file.bytes, 0);
  const where = placement(bytes, accelerator === 'cpu' ? [] : await listDevices(), accelerator);
  const key = `${model.id}|${where}`;
  if (running && running.key === key && running.context >= context) {
    if (running.process.exitCode === null && running.process.signalCode === null) return running;
  }
  // A larger page keeps the larger context: restarting costs more than the memory.
  const size = Math.max(context, MIN_CONTEXT, running?.key === key ? running.context : 0);
  stopLlama();
  if (!swept) await stopOrphanedLlama();
  const port = await freePort();
  const child = spawn(
    exe,
    serverArgs({
      model: localPath(model.files[0]),
      family: model.family,
      port,
      context: size,
      placement: where,
    }),
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
  );
  let log = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    log = (log + chunk.toString('utf8')).slice(-4000);
  });
  child.on('error', () => undefined);
  if (child.pid) fs.writeFileSync(pidFile(), String(child.pid));
  if (!exitHooked) {
    exitHooked = true;
    process.once('exit', stopLlama);
  }
  const started: Running = { key, context: size, port, process: child };
  running = started;
  try {
    await waitUntilHealthy(port, child, () => log);
  } catch (error) {
    if (running === started) running = null;
    throw error;
  }
  return started;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** One chat completion from `model`, started (or restarted) as needed. */
export async function chat(
  model: TranslationModel,
  accelerator: TranslationAccelerator,
  context: number,
  messages: ChatMessage[],
  options: Record<string, unknown> = {},
): Promise<string> {
  const server = await ensureRunning(model, accelerator, context);
  keepWarm();
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages,
        temperature: 0,
        repeat_penalty: 1.05,
        ...options,
      }),
      signal: AbortSignal.timeout(120_000),
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError')
      throw new UpstreamError('The translation model took too long');
    throw new UpstreamError("Couldn't reach the translation model");
  } finally {
    keepWarm();
  }
  if (!response.ok)
    throw new UpstreamError(`The translation model answered HTTP ${response.status}`);
  const data = (await response.json().catch(() => null)) as {
    choices?: Array<{ message?: { content?: unknown } }>;
  } | null;
  const content = data?.choices?.[0]?.message?.content;
  return typeof content === 'string' ? content.trim() : '';
}

/** For tests. */
export function resetLlamaState(): void {
  stopLlama();
  devices = null;
  swept = false;
}
