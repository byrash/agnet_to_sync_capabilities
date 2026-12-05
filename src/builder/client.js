import { spawnSync } from 'node:child_process';
import { validateToolCall } from '../policy/kernel.js';

export class BuilderClient {
  constructor({
    image, token, capability, seedPath, artifactsPath,
    network = `sandbox-${capability}`, port = 8090,
    kernelUrl, kernelToken, kernelContainer = '',
    exec = spawnSync, fetchImpl = globalThis.fetch, timeoutMs = 30_000,
    healthTimeoutMs = 30_000, cpus = '2', memory = '4g', pids = 512,
    protectedPaths = [],
  }) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(capability)) throw new Error('invalid capability id');
    if (!/^sandbox-[A-Za-z0-9][A-Za-z0-9._-]*$/.test(network)) throw new Error('invalid sandbox network');
    if (!token) throw new Error('builder token is required');
    if (!kernelUrl || !kernelToken) throw new Error('container builder requires policy kernel URL and token');
    if (String(kernelToken).includes('${') || String(kernelToken).includes('REPLACE_')) {
      throw new Error('policy kernel token is not configured');
    }
    this.image = image;
    this.token = token;
    this.capability = capability;
    this.seedPath = seedPath;
    this.artifactsPath = artifactsPath;
    this.network = network;
    this.port = port;
    this.kernelUrl = String(kernelUrl).replace(/\/+$/, '');
    this.kernelToken = kernelToken;
    this.kernelContainer = kernelContainer;
    this.kernelContainerId = null;
    this.kernelConnected = false;
    this.exec = exec;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.healthTimeoutMs = healthTimeoutMs;
    this.protectedPaths = protectedPaths;
    this.container = `exec-${capability}`;
    this.cpu = cpus;
    this.memory = memory;
    this.pids = pids;
    this.started = false;
    this.networkCreated = false;
  }

  #docker(args) {
    const result = this.exec('docker', args, {
      encoding: 'utf8', shell: false, timeout: this.timeoutMs,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`docker ${args.join(' ')} failed: ${result.stderr?.trim()}`);
    return result.stdout ?? '';
  }

  #execStatus(args) {
    return this.exec('docker', args, {
      encoding: 'utf8', shell: false, timeout: this.timeoutMs,
    });
  }

  #args() {
    return [
      'run', '-d', '--rm', '--read-only',
      '--user', '1000:1000',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--cpus', this.cpu, '--memory', this.memory, '--pids-limit', String(this.pids),
      '--network', this.network,
      '--tmpfs', '/work:uid=1000,gid=1000,mode=0755',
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

  #ensureNetwork() {
    const inspected = this.#execStatus(['network', 'inspect', '--format', '{{.Internal}}', this.network]);
    if (inspected.status === 0 && String(inspected.stdout ?? '').trim() === 'true') {
      this.networkCreated = true;
      return;
    }
    if (inspected.status === 0) this.#docker(['network', 'rm', this.network]);
    this.#docker(['network', 'create', '--internal', this.network]);
    this.networkCreated = true;
  }

  #resolveKernelContainer() {
    if (this.kernelContainer) return this.kernelContainer;
    const output = this.#docker([
      'ps', '-q', '--filter', 'label=com.docker.compose.service=policy-kernel', '-n', '1',
    ]);
    const id = output.split(/\s+/).filter(Boolean)[0];
    if (!id) throw new Error('policy kernel container not found; start Compose policy-kernel or set kernelContainer');
    return id;
  }

  #connectKernel() {
    this.kernelContainerId = this.#resolveKernelContainer();
    try {
      this.#docker(['network', 'connect', this.network, this.kernelContainerId]);
    } catch (error) {
      if (!/already exists|already connected/i.test(error.message)) throw error;
    }
    this.kernelConnected = true;
  }

  #disconnectKernel() {
    if (!this.kernelConnected || !this.kernelContainerId) return;
    try {
      this.#docker(['network', 'disconnect', this.network, this.kernelContainerId]);
    } catch {
      // Best effort: network removal below also detaches remaining endpoints.
    }
    this.kernelConnected = false;
  }

  #removeStaleContainer() {
    const inspected = this.#execStatus(['container', 'inspect', this.container]);
    if (inspected.status === 0) this.#docker(['rm', '-f', this.container]);
  }

  async #kernelPost(path, body, timeoutMs = this.timeoutMs) {
    return this.fetchImpl(`${this.kernelUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.kernelToken}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(timeoutMs, 1000)),
    });
  }

  async start() {
    if (this.started) return this;
    this.#ensureNetwork();
    try {
      this.#connectKernel();
      this.#removeStaleContainer();
      this.#docker(this.#args());
      this.started = true;
      const deadline = Date.now() + this.healthTimeoutMs;
      let lastError;
      while (Date.now() < deadline) {
        try {
          const response = await this.#kernelPost('/sandbox-health', {
            container: this.container, port: this.port,
          }, 5000);
          if (response.ok) return this;
          lastError = new Error(`sandbox health returned ${response.status}`);
        } catch (error) {
          lastError = error;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      throw new Error(`builder ${this.container} did not become healthy: ${lastError?.message ?? 'timeout'}`);
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  async call(tool, args = {}, { roots } = {}) {
    const verdict = validateToolCall({ tool, args: { ...args, capability: this.capability } }, {
      capability: this.capability,
      protectedPaths: this.protectedPaths,
      roots: roots ?? { work: '/work', seed: '/seed', artifacts: '/artifacts/out' },
    });
    if (!verdict.ok) throw new Error(`tool call rejected: ${verdict.reasons.join('; ')}`);
    const response = await this.#kernelPost('/execute', {
      container: this.container,
      port: this.port,
      token: this.token,
      capability: this.capability,
      tool,
      args,
      protectedPaths: this.protectedPaths,
      timeoutMs: this.timeoutMs,
    }, this.timeoutMs + 5000);
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`builder tool ${tool} failed: ${body.error ?? body.reasons?.join('; ') ?? response.status}`);
    return body.result;
  }

  stop() {
    if (!this.started && !this.kernelConnected && !this.networkCreated) return;
    try {
      if (this.started) this.#docker(['stop', this.container]);
    } catch {
      // --rm removes the stopped container; cleanup failure must not mask the build result.
    }
    this.started = false;
    this.#disconnectKernel();
    if (this.networkCreated) {
      try {
        this.#docker(['network', 'rm', this.network]);
      } catch {
        // A concurrent/orphan endpoint may keep the network; the next start reconciles it.
      }
      this.networkCreated = false;
    }
    this.kernelContainerId = null;
  }
}
