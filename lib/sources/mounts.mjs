import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { validateFolderManifest } from './registry-state.mjs';
import { assertContained, lstatOrNull } from './fs-safety.mjs';
import { stageStampName, validateStageStamp } from './stage-stamp.mjs';
const preparedDirectoryTickets = new WeakSet();

function entryKind(stat) {
  if (stat.isSymbolicLink()) return 'symlink';
  if (stat.isDirectory()) return 'directory';
  if (stat.isFile()) return 'file';
  throw new Error('Generated slides tree contains an unsupported filesystem entry');
}

function statFingerprint(file, relative) {
  const stat = fs.lstatSync(file);
  const kind = entryKind(stat);
  return {
    relative,
    kind,
    dev: stat.dev,
    ino: stat.ino,
    mode: stat.mode,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    link: kind === 'symlink' ? fs.readlinkSync(file) : null,
  };
}

function captureTree(root) {
  const rootStat = fs.lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Generated slides root must be a real directory');
  const entries = [];
  const visit = (directory, relativeBase) => {
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name);
      const relative = relativeBase ? path.join(relativeBase, name) : name;
      const snapshot = statFingerprint(file, relative);
      entries.push(snapshot);
      if (snapshot.kind === 'directory') visit(file, relative);
    }
  };
  visit(root, '');
  return {
    root: { dev: rootStat.dev, ino: rootStat.ino, mode: rootStat.mode },
    entries,
  };
}

function compareTreeSnapshot(root, snapshot) {
  const current = captureTree(root);
  if (current.root.dev !== snapshot.root.dev || current.root.ino !== snapshot.root.ino) {
    throw new Error('Generated slides tree changed during cleanup');
  }
  if (current.entries.length !== snapshot.entries.length) throw new Error('Generated slides tree changed during cleanup');
  const expected = new Map(snapshot.entries.map((entry) => [entry.relative, entry]));
  for (const entry of current.entries) {
    const prior = expected.get(entry.relative);
    if (!prior || prior.kind !== entry.kind || prior.dev !== entry.dev || prior.ino !== entry.ino ||
      prior.mode !== entry.mode || prior.size !== entry.size || prior.mtimeMs !== entry.mtimeMs || prior.link !== entry.link) {
      throw new Error('Generated slides tree changed during cleanup');
    }
  }
}

export function removeSnapshotTree(root, snapshot) {
  if (!snapshot) return;
  compareTreeSnapshot(root, snapshot);
  const ordered = [...snapshot.entries].sort((left, right) => {
    const depth = right.relative.split(path.sep).length - left.relative.split(path.sep).length;
    return depth || right.relative.localeCompare(left.relative);
  });
  for (const entry of ordered) {
    const file = path.join(root, entry.relative);
    const current = statFingerprint(file, entry.relative);
    const contentChanged = entry.kind !== 'directory' &&
      (current.size !== entry.size || current.mtimeMs !== entry.mtimeMs);
    if (current.kind !== entry.kind || current.dev !== entry.dev || current.ino !== entry.ino ||
      current.mode !== entry.mode || contentChanged || current.link !== entry.link) {
      throw new Error('Generated slides tree changed during cleanup');
    }
    if (entry.kind === 'directory') fs.rmdirSync(file);
    else fs.unlinkSync(file);
  }
  const currentRoot = fs.lstatSync(root);
  if (currentRoot.dev !== snapshot.root.dev || currentRoot.ino !== snapshot.root.ino || !currentRoot.isDirectory()) {
    throw new Error('Generated slides root changed during cleanup');
  }
  fs.rmdirSync(root);
}

function validatePhysicalDeck(root, record, { allowPartial = false } = {}) {
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Mount for ${record.id} is not a generated directory or symlink`);
  const realRoot = fs.realpathSync.native(root);
  const slidesRoot = fs.realpathSync.native(path.dirname(root));
  assertContained(slidesRoot, realRoot, `Generated deck ${record.id}`, { allowEqual: false });
  const entries = fs.readdirSync(root).sort();
  if (entries.some((name) => name !== 'index.tsx' && name !== 'assets')) {
    throw new Error(`Generated deck ${record.id} contains an unrecognized file`);
  }
  const entryPath = path.join(root, 'index.tsx');
  const entryStat = lstatOrNull(entryPath);
  if (entryStat && (!entryStat.isFile() || entryStat.isSymbolicLink())) {
    throw new Error(`Generated deck ${record.id} entry must be a real file`);
  }
  if (!allowPartial && !entryStat) throw new Error(`Generated deck ${record.id} must contain a real index.tsx`);
  const assetsPath = path.join(root, 'assets');
  const assetsStat = lstatOrNull(assetsPath);
  if (!assetsStat) return;
  if (!assetsStat.isDirectory() || assetsStat.isSymbolicLink()) throw new Error(`Generated deck ${record.id} assets must be a real directory`);
  const visitAssets = (directory) => {
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name);
      const child = fs.lstatSync(file);
      if (child.isSymbolicLink()) throw new Error(`Generated deck ${record.id} assets must not contain symlinks`);
      if (child.isDirectory()) visitAssets(file);
      else if (!child.isFile()) throw new Error(`Generated deck ${record.id} assets contain an unsupported entry`);
    }
  };
  visitAssets(assetsPath);
}

export function inspectSlidesTree(slidesPath, state, { allowPhysical = true } = {}) {
  const rootStat = lstatOrNull(slidesPath);
  if (!rootStat) return null;
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Host slides path must be a real directory');
  const realRoot = fs.realpathSync.native(slidesPath);
  if (realRoot !== slidesPath) throw new Error('Host slides path changed canonical location');
  const records = new Map(state.records.map((record) => [record.id, record]));
  const markerName = stageStampName();
  let stageStampSeen = false;
  let physicalCount = 0;
  let symlinkCount = 0;
  for (const name of fs.readdirSync(slidesPath)) {
    const file = path.join(slidesPath, name);
    const stat = fs.lstatSync(file);
    if (name === '.folders.json') {
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('slides/.folders.json must be a regular file');
      let folders;
      try {
        folders = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        throw new Error('slides/.folders.json must contain valid JSON');
      }
      validateFolderManifest(folders);
      continue;
    }
    if (name === markerName) {
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Staged slides ownership stamp must be a regular file');
      stageStampSeen = true;
      continue;
    }
    const record = records.get(name);
    if (!record) throw new Error(`Host slides contains an unregistered entry: ${name}`);
    if (stat.isSymbolicLink()) {
      symlinkCount += 1;
      const target = path.resolve(path.dirname(file), fs.readlinkSync(file));
      if (target !== record.sourceDeckRoot) throw new Error(`Mount for ${name} targets an unrecognized path`);
      let realTarget;
      try {
        realTarget = fs.realpathSync.native(file);
      } catch {
        throw new Error(`Mount for ${name} is dangling or invalid`);
      }
      if (realTarget !== record.sourceDeckRoot) throw new Error(`Mount for ${name} does not resolve to its registered source`);
    } else if (allowPhysical && stat.isDirectory()) {
      physicalCount += 1;
      validatePhysicalDeck(file, record);
    } else {
      throw new Error(`Mount for ${name} must be a registered symlink or staged deck directory`);
    }
  }
  if (stageStampSeen) {
    if (symlinkCount > 0) throw new Error('Staged slides ownership stamp cannot accompany symlink mounts');
    validateStageStamp(slidesPath, state.records);
  } else if (physicalCount > 0) {
    throw new Error('Physical host slides require a valid .source-stage.json ownership stamp');
  }
  return captureTree(slidesPath);
}


export function inspectExistingSlides(hostRoot, state, options) {
  return inspectSlidesTree(path.join(hostRoot, 'slides'), state, options);
}

export function createPreparedDirectory(hostRoot, prefix = 'slides') {
  const directory = path.join(hostRoot, `.${prefix}-${randomUUID()}`);
  fs.mkdirSync(directory, { mode: 0o755 });
  return directory;
}
export function createPreparedDirectoryWithOwnership(hostRoot, prefix = 'slides') {
  const directory = createPreparedDirectory(hostRoot, prefix);
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Prepared slides root must be a real directory');
  const ticket = Object.freeze({ directory, dev: stat.dev, ino: stat.ino });
  preparedDirectoryTickets.add(ticket);
  return { directory, ticket };
}

export function writeFolderManifest(directory, folders) {
  const validated = validateFolderManifest(folders);
  fs.writeFileSync(path.join(directory, '.folders.json'), `${JSON.stringify(validated, null, 2)}\n`, { flag: 'wx', mode: 0o644 });
}

function discardPartialMountTree(directory, state) {
  const records = new Map(state.records.map((record) => [record.id, record]));
  for (const name of fs.readdirSync(directory)) {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file);
    if (name === '.folders.json') {
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Temporary mount metadata changed unexpectedly');
      fs.unlinkSync(file);
      continue;
    }
    const record = records.get(name);
    if (!record || !stat.isSymbolicLink()) throw new Error('Temporary mount contains an unrecognized entry');
    const target = path.resolve(path.dirname(file), fs.readlinkSync(file));
    if (target !== record.sourceDeckRoot) throw new Error('Temporary mount targets an unrecognized path');
    fs.unlinkSync(file);
  }
  fs.rmdirSync(directory);
}

export function createMountTree(hostRoot, state, folders) {
  const directory = createPreparedDirectory(hostRoot, 'slides-mount');
  try {
    for (const record of state.records) fs.symlinkSync(record.sourceDeckRoot, path.join(directory, record.id), 'dir');
    writeFolderManifest(directory, folders);
    return directory;
  } catch (error) {
    discardPartialMountTree(directory, state);
    throw error;
  }
}

export function createBackupPath(hostRoot, prefix) {
  return path.join(hostRoot, `.${prefix}-${randomUUID()}`);
}

export function moveSlidesAside(slidesPath, backupPath, snapshot) {
  if (!snapshot) return false;
  fs.renameSync(slidesPath, backupPath);
  return true;
}

export function installSlidesTree(preparedPath, slidesPath) {
  fs.renameSync(preparedPath, slidesPath);
}

function validatePartialOwnedPreparedTree(directory, state) {
  const records = new Map(state.records.map((record) => [record.id, record]));
  for (const name of fs.readdirSync(directory)) {
    const entry = path.join(directory, name);
    const stat = fs.lstatSync(entry);
    if (name === '.folders.json' || name === stageStampName()) {
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Temporary stage metadata changed unexpectedly');
      continue;
    }
    const record = records.get(name);
    if (!record || !stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('Temporary stage tree contains an unrecognized entry');
    }
    validatePhysicalDeck(entry, record, { allowPartial: true });
  }
}

function discardOwnedPreparedSlides(directory, state, ticket) {
  if (!preparedDirectoryTickets.has(ticket)) throw new Error('Prepared slides ownership ticket is not recognized');
  const rootStat = lstatOrNull(directory);
  if (!rootStat) return;
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.dev !== ticket.dev || rootStat.ino !== ticket.ino) {
    throw new Error('Prepared slides root no longer matches its ownership ticket');
  }
  if (fs.realpathSync.native(directory) !== directory) throw new Error('Prepared slides root changed canonical location');
  const snapshot = captureTree(directory);
  validatePartialOwnedPreparedTree(directory, state);
  removeSnapshotTree(directory, snapshot);
}


export function discardPreparedSlides(directory, state, { ownershipTicket = null } = {}) {
  if (ownershipTicket) {
    discardOwnedPreparedSlides(directory, state, ownershipTicket);
    return;
  }
  if (!lstatOrNull(directory)) return;
  const snapshot = inspectSlidesTree(directory, state, { allowPhysical: true });
  if (snapshot) removeSnapshotTree(directory, snapshot);
}

export function clearBackupSlides(backupPath, snapshot) {
  if (!snapshot) return;
  removeSnapshotTree(backupPath, snapshot);
}

export function createTreeSnapshot(root) {
  return captureTree(root);
}

export function replaceSlidesTree(hostRoot, preparedPath, state, previousSnapshot) {
  const slidesPath = path.join(hostRoot, 'slides');
  const backupPath = createBackupPath(hostRoot, 'slides-backup');
  const preparedSnapshot = createTreeSnapshot(preparedPath);
  let oldMoved = false;
  let newInstalled = false;
  try {
    if (previousSnapshot) {
      moveSlidesAside(slidesPath, backupPath, previousSnapshot);
      oldMoved = true;
    }
    installSlidesTree(preparedPath, slidesPath);
    newInstalled = true;
    inspectSlidesTree(slidesPath, state, { allowPhysical: true });
    return { backupPath: oldMoved ? backupPath : null, previousSnapshot };
  } catch (error) {
    if (newInstalled) removeSnapshotTree(slidesPath, preparedSnapshot);
    if (oldMoved && lstatOrNull(backupPath)) {
      if (lstatOrNull(slidesPath)) throw new Error('Cannot restore slides over an unrecognized tree');
      fs.renameSync(backupPath, slidesPath);
    }
    throw error;
  }
}

export function finishSlidesReplacement(replacement) {
  if (replacement.backupPath) clearBackupSlides(replacement.backupPath, replacement.previousSnapshot);
}
