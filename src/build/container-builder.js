import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveSecret } from '../config.js';
import { changedFiles, configureIdentity, diffHash, git } from '../git/util.js';
import { isArgvSafeBranch } from '../policy/kernel.js';
import { BuilderClient } from '../builder/client.js';

function landedMeta(repo, sha, index) {
  const fields = git(repo, ['log', '-1', '--format=%an%x00%ae%x00%aI%x00%B', sha]).split('\0');
  if (fields.length < 4) throw new Error(`cannot read landed commit metadata for ${sha}`);
  const [name, email, date, message] = fields;
  let parent = null;
  try {
    parent = git(repo, ['rev-parse', `${sha}^`]);
  } catch {
    parent = null;
  }
  const patch = parent
    ? git(repo, ['diff', `${parent}..${sha}`])
    : git(repo, ['show', '--format=', '--no-ext-diff', sha]);
  const files = parent
    ? changedFiles(repo, parent, sha)
    : git(repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', sha]).split('\n').filter(Boolean);
  return {
    sha,
    index,
    patchName: `patch-${index}.diff`,
    patch,
    files,
    author: `${name} <${email}>`,
    authorDate: date,
    message: message.trimEnd(),
  };
}

// Container path (plan §9): the host builds a seed bundle, starts one ephemeral
// builder container, and drives every build step through the policy kernel to
// validated MCP tools. The container itself commits and bundles; the trusted
// host only imports, signs and verifies that bundle.
export async function buildContainerCapability({
  repo, baseSha, landedSha, capability, profile, scratchRoot = tmpdir(), env = process.env,
  clientFactory = (options) => new BuilderClient(options),
}) {
  const branch = `${profile.pr?.branch_prefix ?? 'calm-sync/'}${capability.id}`;
  if (!isArgvSafeBranch(branch)) throw new Error(`invalid capability branch ${branch}`);
  const scratch = mkdtempSync(join(scratchRoot, 'calm-sync-container-'));
  chmodSync(scratch, 0o755);
  const seed = join(scratch, 'seed');
  const artifactsRoot = join(scratch, 'artifacts', 'out');
  const artifacts = join(artifactsRoot, capability.id);
  mkdirSync(seed, { recursive: true });
  mkdirSync(artifacts, { recursive: true });
  chmodSync(seed, 0o755);
  chmodSync(join(scratch, 'artifacts'), 0o755);
  chmodSync(artifactsRoot, 0o755);
  chmodSync(artifacts, 0o777);
  let client;
  try {
    const seedRepo = join(scratch, 'seedrepo');
    git(scratch, ['clone', '--no-local', repo, seedRepo]);
    const baseRef = `refs/heads/calm-sync-seed/${capability.id}/base`;
    const ossRef = `refs/heads/calm-sync-seed/${capability.id}/oss`;
    git(seedRepo, ['update-ref', baseRef, baseSha]);
    git(seedRepo, ['update-ref', ossRef, landedSha]);
    git(seedRepo, ['bundle', 'create', join(seed, 'seed.bundle'), baseRef, ossRef]);
    git(seedRepo, ['bundle', 'verify', join(seed, 'seed.bundle')]);

    const landed = capability.landedShas?.length ? capability.landedShas : [landedSha];
    const landedCommits = landed.map((sha, index) => landedMeta(seedRepo, sha, index));
    for (const commit of landedCommits) {
      writeFileSync(join(seed, commit.patchName), `${commit.patch}\n`);
    }

    const kernelToken = resolveSecret(profile.builder?.kernelTokenRef ?? '${CALM_SYNC_KERNEL_TOKEN}', env);
    client = clientFactory({
      image: profile.builder?.image ?? 'calm-sync-builder:0.1.0',
      token: randomBytes(24).toString('hex'),
      capability: capability.id,
      seedPath: seed,
      artifactsPath: artifactsRoot,
      port: profile.builder?.port ?? 8090,
      kernelUrl: profile.builder?.kernelUrl ?? env.CALM_SYNC_KERNEL_URL ?? 'http://127.0.0.1:8081',
      kernelToken,
      kernelContainer: profile.builder?.kernelContainer ?? env.CALM_SYNC_KERNEL_CONTAINER ?? '',
      protectedPaths: profile.protected_paths ?? [],
      timeoutMs: profile.limits?.perCapabilityTimeoutMs ?? 60_000,
    });
    await client.start();
    await client.call('clone_seed', { seed: 'seed.bundle', base_ref: baseRef });

    let containerBundle = null;
    for (const commit of landedCommits) {
      await client.call('apply_patch', {
        patch_ref: commit.patchName,
        changedPaths: commit.files,
      });
      containerBundle = await client.call('bundle_commit', {
        ref: `refs/heads/${branch}`,
        out: `${capability.id}/commit.bundle`,
        message: commit.message,
        author: commit.author,
        authorDate: commit.authorDate,
        trailers: [
          `Capability-ID: ${capability.id}`,
          `OSS-PR: ${capability.prNumber ?? 'unknown'}`,
          `OSS-Commit: ${commit.sha}`,
          `Plan-Version: ${capability.planVersion ?? 1}`,
        ],
      });
    }
    if (!containerBundle?.out || !existsSync(containerBundle.out)) {
      // The fake-client path in tests writes to the same host-visible mount.
      const expected = join(artifactsRoot, capability.id, 'commit.bundle');
      if (!existsSync(expected)) throw new Error('container did not produce commit.bundle');
      containerBundle = { out: expected };
    }
    const firstFile = landedCommits.flatMap((commit) => commit.files)[0];
    if (firstFile) await client.call('read_file', { path: firstFile }).catch(() => null);
    const builderCommands = profile.verification?.builderCommands ?? [];
    if (builderCommands.length) {
      await client.call('run_verification', { commands: builderCommands });
    }
    await client.call('post_evidence', {
      diff_ref: landed.at(-1), log_ref: 'container-build',
    });

    const work = join(scratch, 'work');
    git(scratch, ['init', work]);
    git(work, ['fetch', containerBundle.out, `refs/heads/${branch}:refs/heads/${branch}`]);
    git(work, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
    git(work, ['reset', '--hard', branch]);
    configureIdentity(work);
    const containerSha = git(work, ['rev-parse', branch]);

    const signing = profile.commit_signing ?? 'none';
    const keyRef = resolveSecret(profile.signing_key_ref ?? '', env);
    if (signing === 'all' || signing === 'tip') {
      if (!keyRef || keyRef.includes('REPLACE_') || keyRef.startsWith('${')) {
        throw new Error('commit signing requires a configured signing_key_ref');
      }
      if (signing === 'all') git(work, ['rebase', '--exec', `git commit --amend --no-edit -S${keyRef}`, baseSha]);
      else git(work, ['commit', '--amend', '--no-edit', `-S${keyRef}`, '--no-verify']);
    } else if (signing !== 'none') {
      throw new Error(`unknown commit_signing policy ${signing}`);
    }

    const finalSha = git(work, ['rev-parse', 'HEAD']);
    const bundle = join(scratch, 'commit.bundle');
    git(work, ['update-ref', `refs/heads/calm-sync-seed/${capability.id}/base`, baseSha]);
    git(work, ['update-ref', `refs/heads/calm-sync-seed/${capability.id}/out`, finalSha]);
    git(work, ['bundle', 'create', bundle,
      `refs/heads/calm-sync-seed/${capability.id}/base`,
      `refs/heads/calm-sync-seed/${capability.id}/out`, branch]);
    git(work, ['bundle', 'verify', bundle]);
    return {
      scratch, work, branch, bundle, containerBundle: containerBundle.out,
      containerSha, finalSha,
      diffHash: diffHash(work, baseSha, finalSha), signing, mode: 'container',
    };
  } catch (error) {
    rmSync(scratch, { recursive: true, force: true });
    throw error;
  } finally {
    client?.stop();
  }
}
