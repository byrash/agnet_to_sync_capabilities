import { spawnSync } from 'node:child_process';

export class DockerAdapter {
  constructor({ profile, dryRun = true, exec = spawnSync }) {
    this.dryRun = dryRun;
    this.profile = profile;
    this.exec = exec;
  }

  assertNoHostSocket(args) {
    if (args.some((arg) => String(arg).includes('/var/run/docker.sock'))) {
      throw new Error('host Docker socket must never be mounted into a sandbox or sidecar');
    }
  }

  docker(args) {
    this.assertNoHostSocket(args);
    if (this.dryRun) return { argv: ['docker', ...args] };
    const result = this.exec('docker', args, { encoding: 'utf8', shell: false });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`docker ${args.join(' ')} failed: ${result.stderr?.trim()}`);
    return result.stdout;
  }

  builder({ capability, network, seedPath, artifactsPath, tmpfs = true }) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(capability)) throw new Error('invalid capability id');
    if (!/^sandbox-[A-Za-z0-9][A-Za-z0-9._-]*$/.test(network ?? `sandbox-${capability}`)) {
      throw new Error('invalid sandbox network');
    }
    return this.docker([
      'run', '--rm', '--read-only', '--user', '1000:1000', '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--cpus', '2', '--memory', '4g', '--pids-limit', '512',
      ...(tmpfs ? ['--tmpfs', '/work:uid=1000,gid=1000,mode=0755'] : []),
      '--network', network ?? `sandbox-${capability}`,
      '-v', `${seedPath}:/seed:ro`,
      '-v', `${artifactsPath}:/artifacts/out:rw`,
      '--name', `exec-${capability}`,
      this.profile.builder?.image ?? 'calm-sync-builder:0.1.0',
    ]);
  }
}
