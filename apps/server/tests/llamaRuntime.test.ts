import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  parseDevices,
  parseRegistry,
  placement,
  serverArgs,
  startFailure,
  stopOrphanedLlama,
} from '../src/services/llamaRuntime.service.js';
import { llamaAsset } from '../src/services/translationModels.service.js';

const GiB = 1024 ** 3;

describe("llama.cpp's devices", () => {
  it('reads the GPUs and their memory from --list-devices', () => {
    const output = [
      'load_backend: loaded Vulkan backend',
      'Available devices:',
      '  Vulkan0: AMD Radeon RX 7700 XT (12272 MiB, 11312 MiB free)',
      '  Vulkan1: Intel(R) UHD Graphics (2048 MiB, 1900 MiB free)',
    ].join('\n');
    expect(parseDevices(output)).toEqual([
      { name: 'AMD Radeon RX 7700 XT', vramBytes: 12272 * 1024 * 1024 },
      { name: 'Intel(R) UHD Graphics', vramBytes: 2048 * 1024 * 1024 },
    ]);
    expect(parseDevices('Available devices:\n')).toEqual([]);
  });
});

describe('where a model runs', () => {
  const gpu = [{ name: 'GPU', vramBytes: 12 * GiB }];
  const small = [{ name: 'GPU', vramBytes: 4 * GiB }];
  it('puts the whole model on a GPU that holds it', () => {
    expect(placement(5 * GiB, gpu, 'auto')).toBe('all');
  });
  it("lets llama.cpp fit what it can on a GPU that doesn't", () => {
    expect(placement(5 * GiB, small, 'auto')).toBe('auto');
    expect(placement(5 * GiB, [{ name: 'GPU', vramBytes: GiB }], 'gpu')).toBe('auto');
  });
  it('uses the CPU when asked, without a GPU, or with too little of one', () => {
    expect(placement(5 * GiB, gpu, 'cpu')).toBe('cpu');
    expect(placement(5 * GiB, [], 'gpu')).toBe('cpu');
    expect(placement(5 * GiB, [{ name: 'GPU', vramBytes: GiB }], 'auto')).toBe('cpu');
  });

  it('starts llama-server on loopback with the tuned flags', () => {
    const args = serverArgs({
      model: 'm.gguf',
      family: 'hymt3',
      port: 4000,
      context: 2048,
      placement: 'all',
    });
    expect(args.join(' ')).toBe(
      '-m m.gguf --host 127.0.0.1 --port 4000 -c 2048 -np 1 --jinja -ngl all -fa on -ctk q8_0 -ctv q8_0',
    );
    const cpu = serverArgs({
      model: 'p.gguf',
      family: 'plamo',
      port: 4000,
      context: 4096,
      placement: 'cpu',
    });
    expect(cpu).toContain('--no-prefill-assistant');
    expect(cpu.join(' ')).toContain('-ngl 0 --device none');
    expect(cpu).not.toContain('-t');
  });
});

describe("llama.cpp's builds", () => {
  it('has a pinned build for each desktop platform', () => {
    for (const [platform, arch] of [
      ['win32', 'x64'],
      ['win32', 'arm64'],
      ['darwin', 'arm64'],
      ['darwin', 'x64'],
      ['linux', 'x64'],
      ['linux', 'arm64'],
    ]) {
      expect(llamaAsset(platform, arch)?.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(llamaAsset('freebsd', 'x64')).toBeNull();
  });
});

describe('before llama.cpp is downloaded', () => {
  it("reads each display adapter's memory and name from the registry", () => {
    const key = String.raw`HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Class\{4d36e968}\0000`;
    const memory = [
      key,
      '    HardwareInformation.qwMemorySize    REG_QWORD    0x2ff000000',
      '',
      'End of search: 1 match(es) found.',
    ].join('\r\n');
    const names = [key, '    DriverDesc    REG_SZ    AMD Radeon RX 7700 XT'].join('\r\n');
    expect(Number(parseRegistry(memory, 'HardwareInformation.qwMemorySize').get(key))).toBe(
      12_868_124_672,
    );
    expect(parseRegistry(names, 'DriverDesc').get(key)).toBe('AMD Radeon RX 7700 XT');
  });
});

describe('when llama-server does not start', () => {
  it('says what to install when the Vulkan loader is missing', () => {
    expect(
      startFailure(
        'llama-server: error while loading shared libraries: libvulkan.so.1: cannot open shared object file',
      ),
    ).toMatch(/Install libvulkan1/);
    expect(startFailure('load failed\nout of memory')).toBe(
      "The translation model couldn't start: out of memory",
    );
  });

  it('leaves a process that is no longer llama-server alone, and forgets it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-pid-'));
    const before = process.env.TRANSLATION_MODELS_DIR;
    process.env.TRANSLATION_MODELS_DIR = dir;
    try {
      // This test's own process stands in for one that took over the id.
      fs.writeFileSync(path.join(dir, 'llama-server.pid'), String(process.pid));
      const readProcessName = async (pid: number) =>
        pid === process.pid ? '"node.exe","1234","Console","1","10,000 K"' : '';
      await stopOrphanedLlama(readProcessName);
      expect(fs.existsSync(path.join(dir, 'llama-server.pid'))).toBe(false);
    } finally {
      process.env.TRANSLATION_MODELS_DIR = before;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('kills an orphaned llama-server process and removes the pid file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-pid-'));
    const before = process.env.TRANSLATION_MODELS_DIR;
    process.env.TRANSLATION_MODELS_DIR = dir;
    const dummy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    try {
      const pid = dummy.pid!;
      fs.writeFileSync(path.join(dir, 'llama-server.pid'), String(pid));
      await stopOrphanedLlama(async (queriedPid) =>
        queriedPid === pid ? `"llama-server.exe","${pid}","Console","1","100,000 K"` : '',
      );
      expect(fs.existsSync(path.join(dir, 'llama-server.pid'))).toBe(false);
      await expect
        .poll(() => dummy.exitCode !== null || dummy.signalCode !== null, { timeout: 5_000 })
        .toBe(true);
    } finally {
      if (dummy.exitCode === null && dummy.signalCode === null) dummy.kill('SIGKILL');
      process.env.TRANSLATION_MODELS_DIR = before;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
