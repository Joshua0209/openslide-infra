import { randomUUID } from 'node:crypto';
import { open, lstat, readFile, readlink, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { hashTree, isMissing, sha256, readDiskTree } from './tree.mjs';

function statIdentity(stat) {
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

export async function captureDirectoryIdentity(directory) {
  const stat = await lstat(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Expected a real directory at ${directory}.`);
  }
  const canonical = await realpath(directory);
  const after = await lstat(directory);
  if (!sameIdentity(statIdentity(stat), statIdentity(after)) || after.isSymbolicLink() || !after.isDirectory()) {
    throw new Error(`Directory changed while its identity was being captured: ${directory}`);
  }
  return { path: directory, canonical, ...statIdentity(stat) };
}

export async function assertDirectoryIdentity(expected) {
  let current;
  try {
    current = await captureDirectoryIdentity(expected.path);
  } catch (error) {
    throw new Error(`Directory identity changed for ${expected.path}: ${error.message}`);
  }
  if (current.canonical !== expected.canonical || !sameIdentity(current, expected)) {
    throw new Error(`Directory identity changed for ${expected.path}.`);
  }
}

export async function capturePathSnapshot(target) {
  let stat;
  try {
    stat = await lstat(target);
  } catch (error) {
    if (isMissing(error)) return { path: target, exists: false };
    throw error;
  }

  const identity = statIdentity(stat);
  let kind;
  let canonical = null;
  let digest;
  let linkTarget = null;
  let tree = null;
  let content = null;
  if (stat.isSymbolicLink()) {
    kind = 'symlink';
    linkTarget = await readlink(target);
    digest = `symlink:${linkTarget}`;
  } else if (stat.isDirectory()) {
    kind = 'directory';
    canonical = await realpath(target);
    tree = await readDiskTree(target);
    if (tree.rootIssue || !tree.exists) throw new Error(`Directory changed while its contents were being read: ${target}`);
    digest = hashTree(tree.files);
  } else if (stat.isFile()) {
    kind = 'file';
    canonical = await realpath(target);
    content = await readFile(target);
    digest = sha256(content);
  } else {
    kind = 'special';
    digest = `special:${stat.mode}`;
  }

  const after = await lstat(target);
  if (!sameIdentity(identity, statIdentity(after)) ||
    (kind === 'symlink' && (!after.isSymbolicLink() || await readlink(target) !== linkTarget)) ||
    (kind === 'directory' && (!after.isDirectory() || after.isSymbolicLink())) ||
    (kind === 'file' && (!after.isFile() || after.isSymbolicLink()))) {
    throw new Error(`Path changed while its snapshot was being captured: ${target}`);
  }
  return { path: target, exists: true, kind, canonical, ...identity, digest, linkTarget, tree, content };
}

export function snapshotsEqual(expected, actual, { location = true } = {}) {
  if (expected.exists !== actual.exists) return false;
  if (!expected.exists) return true;
  return expected.kind === actual.kind && sameIdentity(expected, actual) &&
    expected.digest === actual.digest && expected.linkTarget === actual.linkTarget &&
    (!location || expected.canonical === actual.canonical);
}

export async function assertPathSnapshot(expected) {
  const actual = await capturePathSnapshot(expected.path);
  if (!snapshotsEqual(expected, actual)) {
    throw new Error(`Path contents or identity changed: ${expected.path}`);
  }
}

export async function assertMovedSnapshot(expected, destination) {
  const actual = await capturePathSnapshot(destination);
  if (!snapshotsEqual(expected, actual, { location: false })) {
    throw new Error(`Moved path contents or identity changed: ${destination}`);
  }
}

export async function assertPathAbsent(target) {
  try {
    await lstat(target);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  throw new Error(`Refusing to replace a path created during installation: ${target}`);
}

async function assertLockOwnership({ homeIdentity, lockPath, lockSnapshot, token }) {
  await assertDirectoryIdentity(homeIdentity);
  await assertPathSnapshot(lockSnapshot);
  const content = await readFile(lockPath, 'utf8');
  if (!content.includes(`"token":"${token}"`)) {
    throw new Error(`Installer lock ownership changed at ${lockPath}.`);
  }
}

async function releaseLock(lockState) {
  await assertLockOwnership(lockState);
  await unlink(lockState.lockPath);
}

export async function withInstallLock(homeIdentity, operation) {
  await assertDirectoryIdentity(homeIdentity);
  const lockPath = path.join(homeIdentity.path, '.open-slide-skills.lock');
  let handle;
  try {
    handle = await open(lockPath, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw new Error(`Another skills installation is active or left a lock at ${lockPath}; verify no installer is running before removing a stale lock.`);
    }
    throw error;
  }

  const token = randomUUID();
  let lockSnapshot;
  let result;
  let operationError;
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), token }));
    await handle.sync();
    lockSnapshot = await capturePathSnapshot(lockPath);
    await assertDirectoryIdentity(homeIdentity);
    const lockState = { homeIdentity, lockPath, lockSnapshot, token, handle };
    await assertLockOwnership(lockState);
    result = await operation({ assertLockHeld: () => assertLockOwnership(lockState) });
  } catch (error) {
    operationError = error;
  }

  let releaseError;
  if (lockSnapshot) {
    try {
      await releaseLock({ homeIdentity, lockPath, lockSnapshot, token, handle });
    } catch (error) {
      releaseError = error;
    }
  } else {
    releaseError = new Error(`Could not establish installer lock ownership at ${lockPath}; preserve it for recovery.`);
  }
  await handle.close().catch(() => {});

  if (releaseError) {
    const note = `Installer lock was retained or could not be safely released at ${lockPath}: ${releaseError.message}`;
    throw new Error(operationError ? `${operationError.message}; ${note}` : note);
  }
  if (operationError) throw operationError;
  return result;
}
