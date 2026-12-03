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

  dindSidecar() {
    if (!this.profile.dind?.enabled) throw new Error('DinD is disabled in the profile');
    return this.docker([
      'run', '--rm', '-d', '--name', 'calm-sync-dind',
      '--network', 'factory-net',
      '--privileged',
      '-v', `${this.profile.dind.artifacts_volume}:/artifacts:ro`,
      this.profile.dind.image,
      '--host', 'tcp://0.0.0.0:2376',
    ]);
  }

  builder({ capability, network, seedPath, artifactsPath }) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(capability)) throw new Error('invalid capability id');
    if (!/^sandbox-[A-Za-z0-9][A-Za-z0-9._-]*$/.test(network ?? `sandbox-${capability}`)) {
      throw new Error('invalid sandbox network');
    }
    return this.docker([
      'run', '--rm', '--read-only', '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--cpus', '2', '--memory', '4g', '--pids-limit', '512',
      '--network', network ?? `sandbox-${capability}`,
      '-v', `${seedPath}:/seed:ro`,
      '-v', `${artifactsPath}:/artifacts/out:rw`,
      '--name', `exec-${capability}`,
      'calm-sync-builder:REPLACE_WITH_IMAGE_DIGEST',
    ]);
  }
}
