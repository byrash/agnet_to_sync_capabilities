import { spawnSync } from 'node:child_process';
import { validateToolCall } from '../policy/kernel.js';

function dockerRun(args, { timeoutMs = 30_000, exec = spawnSync } = {}) {
  const result = exec('docker', args, { encoding: 'utf8', shell: false, timeout: timeoutMs });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`docker ${args.join(' ')} failed: ${result.stderr?.trim()}`);
  return result.stdout ?? '';
}

export class BuilderClient {
  constructor({
    image, token, capability, seedPath, artifactsPath,
    network = `sandbox-${capability}`, port = 8090,
    exec = spawnSync, timeoutMs = 30_000,
    cpus = '2', memory = '4g', pids = 512,
    protectedPaths = [],
  }) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(capability)) throw new Error('invalid capability id');
    if (!/^sandbox-[A-Za-z0-9][A-Za-z0-9._-]*$/.test(network)) throw new Error('invalid sandbox network');
    if (!token) throw new Error('builder token is required');
    this.image = image;
    this.token = token;
    this.capability = capability;
    this.seedPath = seedPath;
    this.artifactsPath = artifactsPath;
    this.network = network;
    this.port = port;
    this.exec = exec;
    this.timeoutMs = timeoutMs;
    this.protectedPaths = protectedPaths;
    this.container = `exec-${capability}`;
    this.cpu = cpus;
    this.memory = memory;
    this.pids = pids;
    this.started = false;
  }

  #args() {
    return [
      'run', '-d', '--rm', '--read-only', '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--cpus', this.cpu, '--memory', this.memory, '--pids-limit', String(this.pids),
      '--network', this.network,
      '--tmpfs', '/work',
      '-v', `${this.seedPath}:/seed:ro`,
      '-v', `${this.artifactsPath}:/artifacts/out:rw`,
      '--name', this.container,
      '-e', `MCP_TOKEN=${this.token}`,
      '-e', `PORT=${this.port}`,
      '-e', `CAPABILITY=${this.capability}`,
      '-e', `PROTECTED_PATHS=${this.protectedPaths.join(',')}`,
      this.image,
    ];
  }

  async start() {
    if (this.started) return this;
    const inspected = this.exec('docker', ['network', 'inspect', this.network], {
      encoding: 'utf8', shell: false, timeout: this.timeoutMs,
    });
    if (inspected.status !== 0) {
      dockerRun(['network', 'create', this.network], { timeoutMs: this.timeoutMs, exec: this.exec });
    }
    dockerRun(this.#args(), { timeoutMs: this.timeoutMs, exec: this.exec });
    this.started = true;
    const deadline = Date.now() + this.timeoutMs;
    let lastError;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://${this.container}:${this.port}/health`);
        if (response.ok) return this;
      } catch (error) {
        lastError = error;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`builder ${this.container} did not become healthy: ${lastError?.message ?? 'timeout'}`);
  }

  async call(tool, args = {}, { roots } = {}) {
    const verdict = validateToolCall({ tool, args: { ...args, capability: this.capability } }, {
      capability: this.capability,
      protectedPaths: this.protectedPaths,
      roots: roots ?? { work: '/work', seed: '/seed', artifacts: '/artifacts/out' },
    });
    if (!verdict.ok) throw new Error(`tool call rejected: ${verdict.reasons.join('; ')}`);
    const response = await fetch(`http://${this.container}:${this.port}/tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ tool, args, capability: this.capability }),
      signal: AbortSignal.timeout(this.timeoutMs * 4),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`builder tool ${tool} failed: ${body.error ?? response.status}`);
    return body.result;
  }

  stop() {
    if (!this.started) return;
    try {
      dockerRun(['stop', this.container], { timeoutMs: this.timeoutMs, exec: this.exec });
    } catch {
      // --rm removes the stopped container; a cleanup failure never masks the build result.
    } finally {
      this.started = false;
    }
  }
}
