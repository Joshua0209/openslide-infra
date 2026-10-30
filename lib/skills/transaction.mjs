import { randomUUID } from 'node:crypto';
import { lstat, link, mkdir, mkdtemp, readdir, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  assertDirectoryIdentity,
  assertMovedSnapshot,
  assertPathAbsent,
  assertPathSnapshot,
  captureDirectoryIdentity,
  capturePathSnapshot,
  snapshotsEqual,
  withInstallLock,
} from './guard.mjs';
import { compareDiskTree, compareManifestFiles, isMissing, readDiskTree, sha256, writeTree } from './tree.mjs';

function backupRootName() {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`;
}

async function pathExists(pathname) {
  try {
    await lstat(pathname);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function makeBackupDirectory(agentHome, homeIdentity) {
  const base = path.join(agentHome, 'open-slide-skill-backups');
  await assertDirectoryIdentity(homeIdentity);
  if (!(await pathExists(base))) await mkdir(base);
  const baseIdentity = await captureDirectoryIdentity(base);
  const backupPath = path.join(base, backupRootName());
  await assertDirectoryIdentity(homeIdentity);
  await assertDirectoryIdentity(baseIdentity);
  await mkdir(backupPath);
  const identity = await captureDirectoryIdentity(backupPath);
  const skillsPath = path.join(backupPath, 'skills');
  const manifestPath = path.join(backupPath, 'manifest');
  await mkdir(skillsPath);
  await mkdir(manifestPath);
  return {
    path: backupPath,
    baseIdentity,
    identity,
    skillsIdentity: await captureDirectoryIdentity(skillsPath),
    manifestIdentity: await captureDirectoryIdentity(manifestPath),
  };
}

async function assertRootAnchors(anchors) {
  await anchors.assertLockHeld();
  await assertDirectoryIdentity(anchors.homeIdentity);
  if (anchors.skillsIdentity) await assertDirectoryIdentity(anchors.skillsIdentity);
  else await assertPathAbsent(anchors.skillsPath);
  await assertDirectoryIdentity(anchors.stage.identity);
  if (anchors.backup) {
    await assertDirectoryIdentity(anchors.backup.baseIdentity);
    await assertDirectoryIdentity(anchors.backup.identity);
    await assertDirectoryIdentity(anchors.backup.skillsIdentity);
    await assertDirectoryIdentity(anchors.backup.manifestIdentity);
  }
}

async function assertInstallAnchors(anchors) {
  await assertRootAnchors(anchors);
  await assertDirectoryIdentity(anchors.stage.newIdentity);
  await assertDirectoryIdentity(anchors.stage.oldIdentity);
  await assertDirectoryIdentity(anchors.stage.recoveryIdentity);
}

async function assertInitialState(anchors, targetSnapshots, manifestSnapshot) {
  await assertInstallAnchors(anchors);
  for (const snapshot of targetSnapshots.values()) await assertPathSnapshot(snapshot);
  await assertPathSnapshot(manifestSnapshot);
}

async function inspectInstallTargets(skillsRoot, ownership, manifestSnapshot, officialSkills, manifestName) {
  const priorManifest = ownership.kind === 'valid' ? ownership.value : null;
  const currentTrees = new Map();
  const targetSnapshots = new Map();
  const owned = new Set();
  const conflicts = [];
  for (const name of officialSkills) {
    const target = path.join(skillsRoot.path, name);
    const snapshot = await capturePathSnapshot(target);
    const tree = snapshot.tree ?? await readDiskTree(target);
    targetSnapshots.set(name, snapshot);
    currentTrees.set(name, tree);
    if (!snapshot.exists) continue;
    const recorded = priorManifest?.skills[name];
    if (recorded && compareManifestFiles(recorded.files, tree)) owned.add(name);
    else conflicts.push({ kind: 'skill', name, source: target, snapshot });
  }
  if (ownership.kind === 'invalid' && manifestSnapshot.exists) {
    conflicts.push({ kind: 'manifest', name: manifestName, source: manifestSnapshot.path, snapshot: manifestSnapshot });
  }
  return { priorManifest, currentTrees, targetSnapshots, owned, conflicts };
}

function isPlanCurrent(priorManifest, ownership, plan, currentTrees, officialSkills) {
  return priorManifest && ownership.kind === 'valid' && JSON.stringify(priorManifest) === JSON.stringify(plan.manifest) &&
    officialSkills.every(name => {
      const diff = compareDiskTree(plan.generatedTrees.get(name), currentTrees.get(name));
      return currentTrees.get(name).exists && !diff.rootIssue && !diff.missing.length && !diff.changed.length && !diff.extra.length;
    });
}

async function prepareInstallStage(agentHome, plan, officialSkills) {
  const staging = await mkdtemp(path.join(agentHome, '.open-slide-skills-stage-'));
  const stage = {
    staging,
    identity: null,
    stagedNew: path.join(staging, 'new'),
    stagedOld: path.join(staging, 'old'),
    stagedRecovery: path.join(staging, 'recovery'),
    stagedTrees: new Map(),
  };
  try {
    stage.identity = await captureDirectoryIdentity(staging);
    await mkdir(stage.stagedNew);
    await mkdir(stage.stagedOld);
    await mkdir(stage.stagedRecovery);
    for (const name of officialSkills) {
      const destination = path.join(stage.stagedNew, name);
      await writeTree(destination, plan.generatedTrees.get(name));
      stage.stagedTrees.set(name, await capturePathSnapshot(destination));
    }
    stage.newIdentity = await captureDirectoryIdentity(stage.stagedNew);
    stage.oldIdentity = await captureDirectoryIdentity(stage.stagedOld);
    stage.recoveryIdentity = await captureDirectoryIdentity(stage.stagedRecovery);
    return stage;
  } catch (error) {
    throw new Error(`Skill staging failed; recovery data was retained at ${staging}: ${error.message}`);
  }
}

async function ensureSkillsRoot(anchors) {
  if (anchors.skillsIdentity) {
    await assertDirectoryIdentity(anchors.skillsIdentity);
    return;
  }
  await assertRootAnchors(anchors);
  await assertPathAbsent(anchors.skillsPath);
  await mkdir(anchors.skillsPath);
  anchors.skillsIdentity = await captureDirectoryIdentity(anchors.skillsPath);
  await assertInstallAnchors(anchors);
}

async function preserveConflicts(conflicts, anchors, transaction, manifestName) {
  for (const conflict of conflicts) {
    await assertInstallAnchors(anchors);
    await assertPathSnapshot(conflict.snapshot);
    const category = conflict.kind === 'skill' ? 'skills' : 'manifest';
    const name = conflict.name === manifestName ? 'manifest.json' : conflict.name;
    const destination = path.join(anchors.backup.path, category, name);
    await assertPathAbsent(destination);
    const moved = { original: conflict.source, saved: destination, snapshot: conflict.snapshot, moved: false };
    transaction.backupsMoved.push(moved);
    await rename(conflict.source, destination);
    moved.moved = true;
    await assertPathAbsent(conflict.source);
    await assertMovedSnapshot(moved.snapshot, moved.saved);
  }
}

async function preserveOwnedTrees(owned, skillsRoot, targetSnapshots, anchors, transaction) {
  for (const name of owned) {
    await assertInstallAnchors(anchors);
    const original = path.join(skillsRoot.path, name);
    const snapshot = targetSnapshots.get(name);
    await assertPathSnapshot(snapshot);
    const saved = path.join(anchors.stage.stagedOld, name);
    await assertPathAbsent(saved);
    const moved = { name, original, saved, snapshot, moved: false };
    transaction.ownedMoved.push(moved);
    await rename(original, saved);
    moved.moved = true;
    await assertPathAbsent(original);
    await assertMovedSnapshot(snapshot, saved);
  }
}

async function installStagedTrees(officialSkills, skillsRoot, anchors, transaction) {
  for (const name of officialSkills) {
    await assertInstallAnchors(anchors);
    const target = path.join(skillsRoot.path, name);
    const staged = anchors.stage.stagedTrees.get(name);
    const source = path.join(anchors.stage.stagedNew, name);
    await assertPathSnapshot(staged);
    await assertPathAbsent(target);
    const installed = { name, target, snapshot: staged, moved: false };
    transaction.installed.push(installed);
    await rename(source, target);
    installed.moved = true;
    await assertPathAbsent(source);
    await assertMovedSnapshot(staged, target);
  }
}

async function verifyInstalledTrees(officialSkills, anchors) {
  for (const name of officialSkills) {
    await assertInstallAnchors(anchors);
    await assertMovedSnapshot(anchors.stage.stagedTrees.get(name), path.join(anchors.skillsPath, name));
  }
}

async function replaceManifest(agentHome, ownership, manifestSnapshot, conflicts, anchors, plan, transaction, manifestName) {
  const manifestPath = path.join(agentHome, manifestName);
  const conflictBackup = conflicts.some(conflict => conflict.kind === 'manifest');
  if (ownership.kind === 'valid') {
    await assertInstallAnchors(anchors);
    await assertPathSnapshot(manifestSnapshot);
    const saved = path.join(anchors.stage.stagedOld, manifestName);
    await assertPathAbsent(saved);
    const oldManifest = { original: manifestPath, saved, snapshot: manifestSnapshot, moved: false };
    transaction.oldManifest = oldManifest;
    await rename(manifestPath, saved);
    oldManifest.moved = true;
    await assertPathAbsent(manifestPath);
    await assertMovedSnapshot(manifestSnapshot, saved);
  } else if (conflictBackup || ownership.kind === 'missing') {
    await assertPathAbsent(manifestPath);
  } else {
    await assertPathSnapshot(manifestSnapshot);
  }

  const content = Buffer.from(`${JSON.stringify(plan.manifest, null, 2)}\n`);
  const temporaryPath = path.join(agentHome, `${manifestName}.tmp-${randomUUID()}`);
  transaction.manifestTemp = { path: temporaryPath, snapshot: null };
  await assertInstallAnchors(anchors);
  await writeFile(temporaryPath, content, { flag: 'wx' });
  const temporarySnapshot = await capturePathSnapshot(temporaryPath);
  if (temporarySnapshot.digest !== sha256(content)) throw new Error('Temporary ownership manifest changed during write.');
  transaction.manifestTemp.snapshot = temporarySnapshot;
  await assertInstallAnchors(anchors);
  await assertPathSnapshot(temporarySnapshot);
  await assertPathAbsent(manifestPath);
  const installedManifest = { path: manifestPath, snapshot: temporarySnapshot, moved: false };
  transaction.newManifest = installedManifest;
  await link(temporaryPath, manifestPath);
  installedManifest.moved = true;
  transaction.committed = true;
  await assertMovedSnapshot(temporarySnapshot, manifestPath);
  await assertPathSnapshot(temporarySnapshot);
  await unlink(temporaryPath);
  transaction.manifestTemp = null;
}

async function removeVerifiedPath(source, snapshot, anchors) {
  await assertInstallAnchors(anchors);
  if (source === snapshot.path) await assertPathSnapshot(snapshot);
  else await assertMovedSnapshot(snapshot, source);
  const recovery = path.join(anchors.stage.stagedRecovery, `recovery-${randomUUID()}`);
  await assertPathAbsent(recovery);
  await rename(source, recovery);
  await assertPathAbsent(source);
  await assertMovedSnapshot(snapshot, recovery);
  await assertInstallAnchors(anchors);
  await assertMovedSnapshot(snapshot, recovery);
  if (snapshot.kind === 'directory') await rm(recovery, { recursive: true });
  else await unlink(recovery);
  await assertPathAbsent(recovery);
}

async function restoreMovedPath(item, destination, anchors) {
  if (!item.moved) return;
  await assertInstallAnchors(anchors);
  await assertMovedSnapshot(item.snapshot, item.saved);
  await assertPathAbsent(destination);
  await rename(item.saved, destination);
  item.moved = false;
  await assertMovedSnapshot(item.snapshot, destination);
}

async function assertDirectoryContents(identity, expectedNames) {
  await assertDirectoryIdentity(identity);
  const names = (await readdir(identity.path)).sort();
  const expected = [...expectedNames].sort();
  if (JSON.stringify(names) !== JSON.stringify(expected)) {
    throw new Error(`Unexpected entries in transaction directory ${identity.path}.`);
  }
}

async function removeEmptyStage(stage, anchors) {
  await assertDirectoryContents(stage.newIdentity, []);
  await assertDirectoryContents(stage.oldIdentity, []);
  await assertDirectoryContents(stage.recoveryIdentity, []);
  await assertRootAnchors(anchors);
  await rmdir(stage.stagedNew);
  await rmdir(stage.stagedOld);
  await rmdir(stage.stagedRecovery);
  await assertDirectoryIdentity(stage.identity);
  await assertDirectoryContents(stage.identity, []);
  await rmdir(stage.staging);
}

async function cleanupCommittedStage(stage, anchors, ownedMoved, oldManifest, manifestName) {
  const oldNames = [
    ...ownedMoved.filter(item => item.moved).map(item => item.name),
    ...(oldManifest?.moved ? [manifestName] : []),
  ];
  await assertDirectoryContents(stage.newIdentity, []);
  await assertDirectoryContents(stage.recoveryIdentity, []);
  await assertDirectoryContents(stage.oldIdentity, oldNames);
  for (const item of ownedMoved) {
    if (item.moved) await assertMovedSnapshot(item.snapshot, item.saved);
  }
  if (oldManifest?.moved) await assertMovedSnapshot(oldManifest.snapshot, oldManifest.saved);

  for (const item of ownedMoved) {
    if (item.moved) await removeVerifiedPath(item.saved, item.snapshot, anchors);
  }
  if (oldManifest?.moved) await removeVerifiedPath(oldManifest.saved, oldManifest.snapshot, anchors);
  await removeEmptyStage(stage, anchors);
}

async function cleanupRollbackStage(stage, anchors) {
  await assertDirectoryContents(stage.oldIdentity, []);
  await assertDirectoryContents(stage.recoveryIdentity, []);
  const stagedNames = (await readdir(stage.stagedNew)).sort();
  if (stagedNames.some(name => !stage.stagedTrees.has(name))) {
    throw new Error(`Unexpected staged skill appeared in ${stage.stagedNew}.`);
  }
  for (const name of stagedNames) {
    const snapshot = stage.stagedTrees.get(name);
    await assertPathSnapshot(snapshot);
    await removeVerifiedPath(snapshot.path, snapshot, anchors);
  }
  await removeEmptyStage(stage, anchors);
}

async function removeInstallArtifacts(transaction, failures) {
  if (transaction.newManifest?.moved) {
    try {
      await removeVerifiedPath(transaction.newManifest.path, transaction.newManifest.snapshot, transaction.anchors);
      transaction.newManifest.moved = false;
    } catch (error) {
      failures.push(`preserved changed ownership manifest ${transaction.newManifest.path}: ${error.message}`);
    }
  }
  for (const installed of [...transaction.installed].reverse()) {
    if (!installed.moved) continue;
    try {
      await removeVerifiedPath(installed.target, installed.snapshot, transaction.anchors);
      installed.moved = false;
    } catch (error) {
      failures.push(`preserved changed installed skill ${installed.target}: ${error.message}`);
    }
  }
  if (transaction.manifestTemp?.snapshot) {
    try {
      await removeVerifiedPath(transaction.manifestTemp.path, transaction.manifestTemp.snapshot, transaction.anchors);
    } catch (error) {
      failures.push(`preserved temporary manifest at ${transaction.manifestTemp.path}: ${error.message}`);
    }
  } else if (transaction.manifestTemp && await pathExists(transaction.manifestTemp.path)) {
    failures.push(`unverified temporary manifest was retained at ${transaction.manifestTemp.path}.`);
  }
}

async function restoreOriginalArtifacts(transaction, failures) {
  for (const item of [...transaction.ownedMoved].reverse()) {
    try {
      await restoreMovedPath(item, item.original, transaction.anchors);
    } catch (error) {
      failures.push(`preserved original skill data at ${item.saved}: ${error.message}`);
    }
  }
  for (const item of [...transaction.backupsMoved].reverse()) {
    try {
      await restoreMovedPath(item, item.original, transaction.anchors);
    } catch (error) {
      failures.push(`preserved backup data at ${item.saved}: ${error.message}`);
    }
  }
  if (transaction.oldManifest) {
    try {
      await restoreMovedPath(transaction.oldManifest, transaction.oldManifest.original, transaction.anchors);
    } catch (error) {
      failures.push(`preserved prior ownership manifest at ${transaction.oldManifest.saved}: ${error.message}`);
    }
  }
}

async function rollbackInstall(transaction) {
  const failures = [];
  try {
    await assertInstallAnchors(transaction.anchors);
  } catch (error) {
    return [`Rollback refused after an ancestor or directory identity changed: ${error.message}`];
  }

  await removeInstallArtifacts(transaction, failures);
  await restoreOriginalArtifacts(transaction, failures);
  if (!failures.length) {
    try {
      await cleanupRollbackStage(transaction.anchors.stage, transaction.anchors);
    } catch (error) {
      failures.push(`recovery staging was retained at ${transaction.anchors.stage.staging}: ${error.message}`);
    }
  }
  return failures;
}

async function commitInstall({ activeHome, homeIdentity, assertLockHeld, skillsRoot, skillsIdentity, ownership, manifestSnapshot, plan, stage, owned, conflicts, targetSnapshots, backup, afterStaging, officialSkills, manifestName }) {
  const anchors = {
    homeIdentity,
    assertLockHeld,
    skillsPath: skillsRoot.path,
    skillsIdentity,
    stage,
    backup: null,
  };
  const transaction = { anchors, installed: [], ownedMoved: [], backupsMoved: [], oldManifest: null, manifestTemp: null, newManifest: null, committed: false };
  try {
    await assertInstallAnchors(anchors);
    if (afterStaging) await afterStaging({ agentHome: activeHome, skillsPath: skillsRoot.path, stagingPath: stage.staging });
    await assertInstallAnchors(anchors);
    if (conflicts.length && backup) anchors.backup = await makeBackupDirectory(activeHome, homeIdentity);
    await assertInitialState(anchors, targetSnapshots, manifestSnapshot);
    if (!skillsRoot.exists) await ensureSkillsRoot(anchors);
    if (conflicts.length) await preserveConflicts(conflicts, anchors, transaction, manifestName);
    await preserveOwnedTrees(owned, skillsRoot, targetSnapshots, anchors, transaction);
    await installStagedTrees(officialSkills, skillsRoot, anchors, transaction);
    await verifyInstalledTrees(officialSkills, anchors);
    await replaceManifest(activeHome, ownership, manifestSnapshot, conflicts, anchors, plan, transaction, manifestName);
    await verifyInstalledTrees(officialSkills, anchors);
  } catch (error) {
    if (transaction.committed) {
      const temporaryNote = transaction.manifestTemp
        ? ` Temporary manifest retained at ${transaction.manifestTemp.path}.`
        : '';
      throw new Error(`Skills were installed but post-commit verification failed; recovery data was retained at ${stage.staging}.${temporaryNote} ${error.message}`);
    }
    const rollbackFailures = await rollbackInstall(transaction);
    const detail = rollbackFailures.length ? ` Recovery data was retained at ${stage.staging}. ${rollbackFailures.join('; ')}` : '';
    throw new Error(`Skill installation failed: ${error.message}.${detail}`);
  }

  try {
    await cleanupCommittedStage(stage, anchors, transaction.ownedMoved, transaction.oldManifest, manifestName);
  } catch (error) {
    throw new Error(`Skills were installed, but safe staging cleanup failed; recovery data was retained at ${stage.staging}: ${error.message}`);
  }
  return anchors.backup?.path ?? null;
}

export async function installSkillPlan({ plan, agentHome, backup = false, officialSkills, manifestName, inspectManifest, inspectSkillsRoot, afterStaging }) {
  const homeIdentity = await captureDirectoryIdentity(agentHome);
  return withInstallLock(homeIdentity, async ({ assertLockHeld }) => {
    await assertLockHeld();
    const skillsRoot = await inspectSkillsRoot(agentHome);
    const skillsIdentity = skillsRoot.exists ? await captureDirectoryIdentity(skillsRoot.path) : null;
    const manifestPath = path.join(agentHome, manifestName);
    const manifestBefore = await capturePathSnapshot(manifestPath);
    const ownership = await inspectManifest(agentHome);
    const manifestSnapshot = await capturePathSnapshot(manifestPath);
    if (!snapshotsEqual(manifestBefore, manifestSnapshot)) {
      throw new Error(`Ownership manifest changed while it was being read: ${manifestPath}`);
    }
    await assertLockHeld();
    if (ownership.kind === 'invalid' && !backup) {
      throw new Error(`${ownership.reason} (${ownership.path}); use --install --backup to preserve and replace the conflicting state.`);
    }

    const { priorManifest, currentTrees, targetSnapshots, owned, conflicts } =
      await inspectInstallTargets(skillsRoot, ownership, manifestSnapshot, officialSkills, manifestName);
    await assertLockHeld();
    if (conflicts.length && !backup) {
      const names = conflicts.map(item => item.name).join(', ');
      throw new Error(`Refusing to overwrite unowned or modified OpenSlide skill content (${names}); use --install --backup to retain it before replacement.`);
    }
    if (isPlanCurrent(priorManifest, ownership, plan, currentTrees, officialSkills)) {
      return { agentHome, changed: false, backupPath: null, coreVersion: plan.core.version, routingRevision: plan.routing.revision };
    }
    await assertLockHeld();

    const stage = await prepareInstallStage(agentHome, plan, officialSkills);
    const backupPath = await commitInstall({
      activeHome: agentHome,
      homeIdentity,
      assertLockHeld,
      skillsRoot,
      skillsIdentity,
      ownership,
      manifestSnapshot,
      plan,
      stage,
      owned,
      conflicts,
      targetSnapshots,
      backup,
      afterStaging,
      officialSkills,
      manifestName,
    });
    return { agentHome, changed: true, backupPath, coreVersion: plan.core.version, routingRevision: plan.routing.revision };
  });
}
