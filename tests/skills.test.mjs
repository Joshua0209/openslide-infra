import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkSkills, installSkills, OFFICIAL_SKILLS } from '../lib/skills/installer.mjs';
import { resolveAgentHome } from '../lib/skills/omp-home.mjs';
import { resolveCoreLockProvenance } from '../lib/skills/lockfile.mjs';

function pnpmLockfile({ resolvedVersion = '1.0.0', patchHash = 'a'.repeat(64), importerPatchHash = patchHash, patchStyle = 'scalar' } = {}) {
  const patchedDependencies = patchHash
    ? patchStyle === 'structured'
      ? `patchedDependencies:\n  '@open-slide/core@${resolvedVersion}':\n    hash: ${patchHash}\n    path: patches/core.patch\n`
      : `patchedDependencies:\n  '@open-slide/core@${resolvedVersion}': ${patchHash}\n`
    : 'patchedDependencies: {}\n';
  const importerVersion = importerPatchHash
    ? `${resolvedVersion}(patch_hash=${importerPatchHash})(react@19.0.0)`
    : `${resolvedVersion}(react@19.0.0)`;
  return [
    '---',
    "lockfileVersion: '9.0'",
    'importers:',
    '  .:',
    '    packageManagerDependencies:',
    '      pnpm:',
    '        specifier: 12.11.2',
    '        version: 12.11.2',
    'packages:',
    '  pnpm@12.11.2:',
    '    resolution: {integrity: sha512-pnpm-fixture}',
    'snapshots:',
    '  pnpm@12.11.2: {}',
    '---',
    "lockfileVersion: '9.0'",
    patchedDependencies.trimEnd(),
    'importers:',
    '  .:',
    '    dependencies:',
    "      '@open-slide/core':",
    `        specifier: ${resolvedVersion}`,
    `        version: '${importerVersion}'`,
    'packages:',
    `  '@open-slide/core@${resolvedVersion}':`,
    '    resolution: {integrity: sha512-core-fixture}',
    'snapshots: {}',
    '',
  ].join('\n');
}

async function createFixture(hostRoot) {
  const coreLink = path.join(hostRoot, 'node_modules', '@open-slide', 'core');
  const coreRoot = path.join(
    hostRoot,
    'node_modules',
    '.pnpm',
    `@open-slide+core@1.0.0_patch_hash=${'a'.repeat(64)}_fixture`,
    'node_modules',
    '@open-slide',
    'core',
  );
  await mkdir(coreRoot, { recursive: true });
  await mkdir(path.dirname(coreLink), { recursive: true });
  await symlink(coreRoot, coreLink, 'dir');
  await writeFile(path.join(coreRoot, 'package.json'), JSON.stringify({ name: '@open-slide/core', version: '1.0.0' }));
  await writeFile(path.join(hostRoot, 'pnpm-lock.yaml'), pnpmLockfile());

  const amendments = path.join(hostRoot, 'skills', 'amendments');
  await mkdir(amendments, { recursive: true });
  await writeFile(path.join(amendments, 'REVISION'), '1\n');
  for (const name of OFFICIAL_SKILLS) {
    const skillRoot = path.join(coreRoot, 'skills', name);
    await mkdir(skillRoot, { recursive: true });
    await writeFile(path.join(skillRoot, 'SKILL.md'), `# upstream fixture: ${name}\n`);
    await writeFile(path.join(amendments, `${name}.md`), `## routing fixture: ${name}\n`);
  }
  const references = path.join(coreRoot, 'skills', 'slide-authoring', 'references');
  await mkdir(path.join(references, 'nested'), { recursive: true });
  await writeFile(path.join(references, 'nested', 'reference.md'), 'reference fixture\n');
}

async function makeFixtureContext(t) {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'open-slide-skills-'));
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const hostRoot = path.join(temporaryRoot, 'host');
  const agentHome = path.join(temporaryRoot, 'agent');
  await mkdir(hostRoot, { recursive: true });
  await createFixture(hostRoot);
  return { temporaryRoot, hostRoot, agentHome };
}

test('lock provenance selects the unique project importer across pnpm lock documents', () => {
  const patchHash = 'a'.repeat(64);
  assert.deepEqual(resolveCoreLockProvenance(pnpmLockfile(), '1.0.0'), {
    resolutionIntegrity: 'sha512-core-fixture',
    patchHash,
  });
  assert.deepEqual(resolveCoreLockProvenance(pnpmLockfile({ patchStyle: 'structured' }), '1.0.0'), {
    resolutionIntegrity: 'sha512-core-fixture',
    patchHash,
  });

  const installedPrefix = patchHash.slice(0, 40);
  const installedStorePath = path.join(
    os.tmpdir(),
    '.pnpm',
    `@open-slide+core@1.0.0_patch_hash=${installedPrefix}_peerhash`,
    'node_modules',
    '@open-slide',
    'core',
  );
  assert.deepEqual(resolveCoreLockProvenance(pnpmLockfile(), '1.0.0', installedStorePath), {
    resolutionIntegrity: 'sha512-core-fixture',
    patchHash,
  });
});

test('lock provenance rejects installed-version and selected-patch drift', () => {
  assert.throws(
    () => resolveCoreLockProvenance(pnpmLockfile({ resolvedVersion: '2.0.0' }), '1.0.0'),
    /does not match root importer resolution/,
  );
  const installedStorePath = path.join(
    os.tmpdir(),
    '.pnpm',
    `@open-slide+core@1.0.0_patch_hash=${'b'.repeat(40)}_peerhash`,
    'node_modules',
    '@open-slide',
    'core',
  );
  assert.throws(
    () => resolveCoreLockProvenance(pnpmLockfile(), '1.0.0', installedStorePath),
    /Installed @open-slide\/core patch identity does not match/,
  );
  assert.throws(
    () => resolveCoreLockProvenance(pnpmLockfile({ importerPatchHash: 'b'.repeat(64) }), '1.0.0'),
    /does not match patchedDependencies/,
  );
  assert.throws(
    () => resolveCoreLockProvenance(pnpmLockfile({ patchStyle: 'structured', importerPatchHash: 'b'.repeat(64) }), '1.0.0'),
    /does not match patchedDependencies/,
  );
  const patchHash = 'a'.repeat(64);
  assert.throws(
    () => resolveCoreLockProvenance(pnpmLockfile({ patchHash: null, importerPatchHash: patchHash }), '1.0.0'),
    /does not declare/,
  );
  const unsupportedPatch = pnpmLockfile({ patchStyle: 'structured' })
    .replace(`    hash: ${patchHash}`, `    checksum: ${patchHash}`);
  assert.throws(
    () => resolveCoreLockProvenance(unsupportedPatch, '1.0.0'),
    /Unsupported structured patch metadata/,
  );
});

test('install refuses unowned or changed skill trees unless backup is explicit', async t => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'open-slide-skills-'));
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const hostRoot = path.join(temporaryRoot, 'host');
  const agentHome = path.join(temporaryRoot, 'agent');
  await mkdir(hostRoot, { recursive: true });
  await createFixture(hostRoot);
  assert.equal((await checkSkills({ hostRoot, agentHome, ifInstalled: true })).skipped, true);

  const unownedSkill = path.join(agentHome, 'skills', 'create-slide');
  await mkdir(unownedSkill, { recursive: true });
  await writeFile(path.join(unownedSkill, 'SKILL.md'), 'user-owned content\n');
  const presentWithoutOwnership = await checkSkills({ hostRoot, agentHome, ifInstalled: true });
  assert.ok(presentWithoutOwnership.issues.some(issue => issue.includes('ownership manifest is missing')));
  await assert.rejects(installSkills({ hostRoot, agentHome }), /Refusing to overwrite unowned or modified/);
  assert.equal(await readFile(path.join(unownedSkill, 'SKILL.md'), 'utf8'), 'user-owned content\n');

  const adopted = await installSkills({ hostRoot, agentHome, backup: true });
  assert.ok(adopted.backupPath);
  assert.equal(
    await readFile(path.join(adopted.backupPath, 'skills', 'create-slide', 'SKILL.md'), 'utf8'),
    'user-owned content\n',
  );
  assert.deepEqual((await checkSkills({ hostRoot, agentHome })).issues, []);

  const nestedReference = path.join(agentHome, 'skills', 'slide-authoring', 'references', 'nested', 'reference.md');
  await writeFile(nestedReference, 'user-edited reference\n');
  await assert.rejects(installSkills({ hostRoot, agentHome }), /Refusing to overwrite unowned or modified/);
  assert.equal(await readFile(nestedReference, 'utf8'), 'user-edited reference\n');

  const refreshed = await installSkills({ hostRoot, agentHome, backup: true });
  assert.ok(refreshed.backupPath);
  assert.equal(
    await readFile(path.join(refreshed.backupPath, 'skills', 'slide-authoring', 'references', 'nested', 'reference.md'), 'utf8'),
    'user-edited reference\n',
  );
  assert.deepEqual((await checkSkills({ hostRoot, agentHome })).issues, []);
});
test('OMP home resolution follows profile precedence and the default agent override', () => {
  const home = '/Users/example';
  const namedProfile = resolveAgentHome({
    env: { OMP_PROFILE: 'work', PI_PROFILE: 'legacy', PI_CODING_AGENT_DIR: '/ignored' },
    home,
    cwd: '/workspace',
  });
  assert.equal(namedProfile, path.join(home, '.omp', 'profiles', 'work', 'agent'));

  const defaultProfile = resolveAgentHome({
    env: { OMP_PROFILE: '', PI_PROFILE: 'legacy', PI_CODING_AGENT_DIR: '/custom/agent' },
    home,
    cwd: '/workspace',
  });
  assert.equal(defaultProfile, '/custom/agent');

  const legacyProfile = resolveAgentHome({ env: { PI_PROFILE: 'legacy' }, home, cwd: '/workspace' });
  assert.equal(legacyProfile, path.join(home, '.omp', 'profiles', 'legacy', 'agent'));

  const cliProfile = resolveAgentHome({
    profile: 'cli-choice',
    env: { OMP_PROFILE: 'work' },
    home,
    cwd: '/workspace',
  });
  assert.equal(cliProfile, path.join(home, '.omp', 'profiles', 'cli-choice', 'agent'));

  const propagatedProfileHome = path.join(home, '.omp', 'profiles', 'work', 'agent');
  const resetDefaultHome = resolveAgentHome({
    env: { OMP_PROFILE: '', PI_PROFILE: 'work', PI_CODING_AGENT_DIR: propagatedProfileHome },
    home,
    cwd: '/workspace',
  });
  assert.equal(resetDefaultHome, path.join(home, '.omp', 'agent'));
});

test('installer preserves edits made after staging instead of overwriting them', async t => {
  const { hostRoot, agentHome } = await makeFixtureContext(t);
  await installSkills({ hostRoot, agentHome });
  const coreRoot = path.join(hostRoot, 'node_modules', '@open-slide', 'core');
  await writeFile(path.join(coreRoot, 'skills', 'create-slide', 'SKILL.md'), '# updated upstream fixture\n');

  const reference = path.join(agentHome, 'skills', 'slide-authoring', 'references', 'nested', 'reference.md');
  await assert.rejects(
    installSkills({ hostRoot, agentHome }, { afterStaging: () => writeFile(reference, 'user edit after stage\n') }),
    /Path contents or identity changed/,
  );
  assert.equal(await readFile(reference, 'utf8'), 'user edit after stage\n');
});

test('exclusive installer lock serializes concurrent installs', async t => {
  const { hostRoot, agentHome } = await makeFixtureContext(t);
  let markStaged;
  let resume;
  const staged = new Promise(resolve => { markStaged = resolve; });
  const gate = new Promise(resolve => { resume = resolve; });
  const first = installSkills({ hostRoot, agentHome }, {
    afterStaging: async () => {
      markStaged();
      await gate;
    },
  });

  await staged;
  await assert.rejects(installSkills({ hostRoot, agentHome }), /Another skills installation is active or left a lock/);
  resume();
  await first;
  assert.deepEqual((await checkSkills({ hostRoot, agentHome })).issues, []);
});

test('ancestor replacement after staging stops writes and retains recovery data', async t => {
  const { temporaryRoot, hostRoot, agentHome } = await makeFixtureContext(t);
  await installSkills({ hostRoot, agentHome });
  const coreRoot = path.join(hostRoot, 'node_modules', '@open-slide', 'core');
  await writeFile(path.join(coreRoot, 'skills', 'create-slide', 'SKILL.md'), '# changed upstream fixture\n');

  const externalSkills = path.join(temporaryRoot, 'external-skills');
  const detachedSkills = path.join(temporaryRoot, 'detached-skills');
  await mkdir(path.join(externalSkills, 'create-slide'), { recursive: true });
  await writeFile(path.join(externalSkills, 'create-slide', 'sentinel.txt'), 'keep external content\n');
  const skillsPath = path.join(agentHome, 'skills');
  await assert.rejects(
    installSkills({ hostRoot, agentHome }, {
      afterStaging: async () => {
        await rename(skillsPath, detachedSkills);
        await symlink(externalSkills, skillsPath, 'dir');
      },
    }),
    /Rollback refused after an ancestor or directory identity changed/,
  );

  await access(path.join(detachedSkills, 'create-slide', 'SKILL.md'));
  assert.equal(await readFile(path.join(externalSkills, 'create-slide', 'sentinel.txt'), 'utf8'), 'keep external content\n');
});
