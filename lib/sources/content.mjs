import fs from 'node:fs';
import path from 'node:path';
import { assertContained, canonicalDirectoryWithin, canonicalFileWithin } from './fs-safety.mjs';

function recordTreeEntry(file, relative, containmentRoot, entries, { allowBrokenSymlinks = false } = {}) {
  const stat = fs.lstatSync(file);
  let target = file;
  let link = null;
  if (stat.isSymbolicLink()) {
    link = fs.readlinkSync(file);
    try {
      target = fs.realpathSync.native(file);
    } catch {
      if (!allowBrokenSymlinks) throw new Error('Deck content contains a broken symlink');
      target = null;
    }
    if (target !== null && !allowBrokenSymlinks) {
      assertContained(containmentRoot, target, 'Deck content symlink', { allowEqual: false });
    }
  }
  const targetStat = target === null ? null : fs.statSync(target);
  const kind = stat.isSymbolicLink() ? 'symlink' : targetStat.isDirectory() ? 'directory' : targetStat.isFile() ? 'file' : 'other';
  if (kind === 'other') throw new Error('Deck content contains an unsupported filesystem entry');
  entries.push({ relative, kind, dev: stat.dev, ino: stat.ino, mode: stat.mode, size: stat.size, mtimeMs: stat.mtimeMs, link });
  if (kind === 'directory') {
    for (const name of fs.readdirSync(target)) {
      recordTreeEntry(path.join(target, name), path.join(relative, name), containmentRoot, entries, { allowBrokenSymlinks });
    }
  }
}

export function captureOwnedTree(root, options = {}) {
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Deck content root must be a real directory');
  const canonicalRoot = fs.realpathSync.native(root);
  if (canonicalRoot !== root) throw new Error('Deck content root changed canonical location');
  const entries = [];
  for (const name of fs.readdirSync(root)) {
    recordTreeEntry(path.join(root, name), name, canonicalRoot, entries, options);
  }
  return { root: { dev: stat.dev, ino: stat.ino, mode: stat.mode }, entries };
}

function assertSnapshotUnchanged(root, snapshot, options) {
  const current = captureOwnedTree(root, options);
  if (current.root.dev !== snapshot.root.dev || current.root.ino !== snapshot.root.ino || current.entries.length !== snapshot.entries.length) {
    throw new Error('Deck content changed during deletion');
  }
  const expected = new Map(snapshot.entries.map((entry) => [entry.relative, entry]));
  for (const entry of current.entries) {
    const prior = expected.get(entry.relative);
    if (!prior || prior.kind !== entry.kind || prior.dev !== entry.dev || prior.ino !== entry.ino ||
      prior.mode !== entry.mode || prior.size !== entry.size || prior.mtimeMs !== entry.mtimeMs || prior.link !== entry.link) {
      throw new Error('Deck content changed during deletion');
    }
  }
}
export function verifyOwnedTree(root, snapshot, options = {}) {
  assertSnapshotUnchanged(root, snapshot, options);
}

export function removeOwnedTree(root, snapshot, options = {}) {
  assertSnapshotUnchanged(root, snapshot, options);
  const ordered = [...snapshot.entries].sort((left, right) => {
    const depth = right.relative.split(path.sep).length - left.relative.split(path.sep).length;
    return depth || right.relative.localeCompare(left.relative);
  });
  for (const entry of ordered) {
    const file = path.join(root, entry.relative);
    const stat = fs.lstatSync(file);
    const kind = stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other';
    const link = kind === 'symlink' ? fs.readlinkSync(file) : null;
    const contentChanged = kind !== 'directory' && (stat.size !== entry.size || stat.mtimeMs !== entry.mtimeMs);
    if (kind !== entry.kind || stat.dev !== entry.dev || stat.ino !== entry.ino ||
      stat.mode !== entry.mode || contentChanged || link !== entry.link) {
      throw new Error('Deck content changed during deletion');
    }
    if (kind === 'directory') fs.rmdirSync(file);
    else fs.unlinkSync(file);
  }
  const rootStat = fs.lstatSync(root);
  if (rootStat.dev !== snapshot.root.dev || rootStat.ino !== snapshot.root.ino || !rootStat.isDirectory()) {
    throw new Error('Deck content root changed during deletion');
  }
  fs.rmdirSync(root);
}

function copyFileBytes(source, destination, mode) {
  const bytes = fs.readFileSync(source);
  fs.writeFileSync(destination, bytes, { flag: 'wx', mode: mode & 0o777 });
}

function copyAssetsDirectory(source, destination, containmentRoot, active = new Set()) {
  let canonical;
  try {
    canonical = fs.realpathSync.native(source);
  } catch {
    throw new Error('Deck assets contain a broken symlink');
  }
  assertContained(containmentRoot, canonical, 'Deck assets', { allowEqual: false });
  if (active.has(canonical)) throw new Error('Deck assets contain a directory symlink cycle');
  const stat = fs.statSync(canonical);
  if (!stat.isDirectory()) throw new Error('Deck assets must be directories and regular files');
  active.add(canonical);
  fs.mkdirSync(destination, { mode: 0o755 });
  try {
    for (const name of fs.readdirSync(canonical)) {
      const sourceEntry = path.join(canonical, name);
      const destinationEntry = path.join(destination, name);
      const sourceStat = fs.lstatSync(sourceEntry);
      let real = sourceEntry;
      if (sourceStat.isSymbolicLink()) {
        try {
          real = fs.realpathSync.native(sourceEntry);
        } catch {
          throw new Error('Deck assets contain a broken symlink');
        }
        assertContained(containmentRoot, real, 'Deck asset symlink', { allowEqual: false });
      }
      const targetStat = fs.statSync(real);
      if (targetStat.isDirectory()) copyAssetsDirectory(real, destinationEntry, containmentRoot, active);
      else if (targetStat.isFile()) copyFileBytes(real, destinationEntry, targetStat.mode || sourceStat.mode);
      else throw new Error('Deck assets contain an unsupported filesystem entry');
    }
  } finally {
    active.delete(canonical);
  }
}

export function copyRuntimeDeck(sourceDeckRoot, destination, { transform = null, destinationExists = false } = {}) {
  const root = fs.realpathSync.native(sourceDeckRoot);
  const entrySource = canonicalFileWithin(root, path.join(root, 'index.tsx'), 'Deck entry');
  const originalBytes = fs.readFileSync(entrySource);
  let entryBytes = originalBytes;
  if (transform) {
    const transformed = transform(originalBytes.toString('utf8'));
    if (typeof transformed !== 'string') throw new Error('Deck transform must return a string');
    entryBytes = Buffer.from(transformed, 'utf8');
  }
  if (destinationExists) {
    const destinationStat = fs.lstatSync(destination);
    if (!destinationStat.isDirectory() || destinationStat.isSymbolicLink() || fs.readdirSync(destination).length > 0) {
      throw new Error('Reserved deck copy destination changed unexpectedly');
    }
  } else {
    fs.mkdirSync(destination, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(destination, 'index.tsx'), entryBytes, { flag: 'wx', mode: 0o644 });
  const sourceAssets = path.join(root, 'assets');
  const assetsRoot = canonicalDirectoryWithin(root, sourceAssets, 'Deck assets');
  if (assetsRoot) copyAssetsDirectory(sourceAssets, path.join(destination, 'assets'), root);
}
function validateOwnedCopyTree(directory, deckRoot, active = new Set(), isRoot = false) {
  const canonical = fs.realpathSync.native(directory);
  assertContained(deckRoot, canonical, 'Deck copy source', { allowEqual: isRoot });
  if (active.has(canonical)) throw new Error('Deck content contains a directory symlink cycle');
  active.add(canonical);
  try {
    for (const name of fs.readdirSync(canonical)) {
      const entry = path.join(canonical, name);
      const stat = fs.lstatSync(entry);
      let target = entry;
      if (stat.isSymbolicLink()) {
        try {
          target = fs.realpathSync.native(entry);
        } catch {
          throw new Error('Deck content contains a broken symlink');
        }
        assertContained(deckRoot, target, 'Deck content symlink', { allowEqual: false });
      }
      const targetStat = fs.statSync(target);
      if (targetStat.isDirectory()) validateOwnedCopyTree(target, deckRoot, active);
      else if (!targetStat.isFile()) throw new Error('Deck content contains an unsupported filesystem entry');
    }
  } finally {
    active.delete(canonical);
  }
}

function copyOwnedEntry(source, destination, deckRoot, relative, active, transformedEntry) {
  const stat = fs.lstatSync(source);
  let target = source;
  if (stat.isSymbolicLink()) {
    try {
      target = fs.realpathSync.native(source);
    } catch {
      throw new Error('Deck content contains a broken symlink');
    }
    assertContained(deckRoot, target, 'Deck content symlink', { allowEqual: false });
  }
  const targetStat = fs.statSync(target);
  if (targetStat.isDirectory()) {
    const canonical = fs.realpathSync.native(target);
    assertContained(deckRoot, canonical, 'Deck content directory', { allowEqual: false });
    if (active.has(canonical)) throw new Error('Deck content contains a directory symlink cycle');
    active.add(canonical);
    fs.mkdirSync(destination, { mode: 0o755 });
    try {
      for (const name of fs.readdirSync(canonical).sort()) {
        copyOwnedEntry(
          path.join(canonical, name),
          path.join(destination, name),
          deckRoot,
          path.join(relative, name),
          active,
          transformedEntry,
        );
      }
    } finally {
      active.delete(canonical);
    }
    return;
  }
  if (!targetStat.isFile()) throw new Error('Deck content contains an unsupported filesystem entry');
  if (relative === 'index.tsx' && transformedEntry) {
    fs.writeFileSync(destination, transformedEntry, { flag: 'wx', mode: targetStat.mode & 0o777 });
  } else {
    copyFileBytes(target, destination, targetStat.mode);
  }
}

export function copyOwnedDeck(sourceDeckRoot, destination, { transform = null, destinationExists = false } = {}) {
  const root = fs.realpathSync.native(sourceDeckRoot);
  if (root !== path.resolve(sourceDeckRoot)) throw new Error('Deck copy source changed canonical location');
  const rootStat = fs.lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Deck copy source must be a real directory');
  const snapshot = captureOwnedTree(root);
  validateOwnedCopyTree(root, root, new Set(), true);
  const sourceEntry = canonicalFileWithin(root, path.join(root, 'index.tsx'), 'Deck entry');
  if (!sourceEntry) throw new Error('Deck copy source must contain index.tsx');
  let transformedEntry = null;
  if (transform) {
    const transformed = transform(fs.readFileSync(sourceEntry, 'utf8'));
    if (typeof transformed !== 'string') throw new Error('Deck transform must return a string');
    transformedEntry = Buffer.from(transformed, 'utf8');
  }
  if (destinationExists) {
    const destinationStat = fs.lstatSync(destination);
    if (!destinationStat.isDirectory() || destinationStat.isSymbolicLink() || fs.readdirSync(destination).length > 0) {
      throw new Error('Reserved deck copy destination changed unexpectedly');
    }
  } else {
    fs.mkdirSync(destination, { mode: 0o755 });
  }
  const active = new Set([root]);
  for (const name of fs.readdirSync(root).sort()) {
    copyOwnedEntry(path.join(root, name), path.join(destination, name), root, name, active, transformedEntry);
  }
  verifyOwnedTree(root, snapshot);
}

export function createDeckEntry(title) {
  if (typeof title !== 'string' || title.trim().length === 0) throw new Error('Deck title must be a non-empty string');
  const titleLiteral = JSON.stringify(title);
  const createdAtLiteral = JSON.stringify(new Date().toISOString());
  return `import type { DesignSystem, Page, SlideMeta } from '@open-slide/core';

export const design: DesignSystem = {
  palette: { bg: '#ffffff', text: '#111827', accent: '#2563eb' },
  fonts: { display: 'system-ui, sans-serif', body: 'system-ui, sans-serif' },
  typeScale: { hero: 120, body: 40 },
  radius: 0,
};

const Cover: Page = () => (
  <main style={{ width: '100%', height: '100%', display: 'grid', placeItems: 'center', padding: 120, boxSizing: 'border-box', background: 'var(--osd-bg)', color: 'var(--osd-text)' }}>
    <h1 style={{ margin: 0, fontFamily: 'var(--osd-font-display)', fontSize: 'var(--osd-size-hero)', lineHeight: 1.1, textAlign: 'center' }}>{${titleLiteral}}</h1>
  </main>
);

export const meta: SlideMeta = {
  title: ${titleLiteral},
  createdAt: ${createdAtLiteral},
};
export default [Cover] satisfies Page[];
`;
}

export function writeNewDeckEntry(destination, title, { destinationExists = false } = {}) {
  const contents = createDeckEntry(title);
  const entry = path.join(destination, 'index.tsx');
  if (destinationExists) {
    const stat = fs.lstatSync(destination);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.readdirSync(destination).length > 0) {
      throw new Error('Reserved deck creation destination changed unexpectedly');
    }
  } else {
    fs.mkdirSync(destination, { mode: 0o755 });
  }
  fs.writeFileSync(entry, contents, { flag: 'wx', mode: 0o644 });
}
