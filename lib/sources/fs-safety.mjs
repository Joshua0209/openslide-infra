import fs from 'node:fs';
import path from 'node:path';

export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function isWithin(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

export function assertContained(root, target, label, { allowEqual = true } = {}) {
  if (!isWithin(root, target) || (!allowEqual && root === target)) {
    throw new Error(`${label} must stay within its owning root`);
  }
  return target;
}

export function validateId(value, label = 'ID') {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw new Error(`${label} must match /^[A-Za-z0-9][A-Za-z0-9_-]*$/`);
  }
  return value;
}

export function validateRelativePath(value, label) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\\') || value.includes('\0') || path.posix.isAbsolute(value)) {
    throw new Error(`${label} must be a non-empty relative POSIX path`);
  }
  const segments = value.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`${label} must not contain empty, dot, or parent path segments`);
  }
  return value;
}

export function lstatOrNull(file) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && ['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    throw error;
  }
}

export function realpathOrNull(file) {
  try {
    return fs.realpathSync.native(file);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && ['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    throw error;
  }
}

export function resolveNearestExisting(file) {
  let candidate = path.resolve(file);
  const missing = [];
  while (true) {
    const real = realpathOrNull(candidate);
    if (real !== null) {
      if (!fs.statSync(real).isDirectory()) throw new Error('Content root ancestor must be a directory');
      return { real, resolved: path.resolve(real, ...missing.reverse()) };
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) throw new Error('No existing ancestor for path');
    missing.push(path.basename(candidate));
    candidate = parent;
  }
}

export function canonicalDirectory(file, label) {
  let real;
  try {
    real = fs.realpathSync.native(file);
  } catch {
    throw new Error(`${label} must exist and resolve to a directory`);
  }
  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    throw new Error(`${label} must exist and resolve to a directory`);
  }
  if (!stat.isDirectory()) throw new Error(`${label} must resolve to a directory`);
  return real;
}

export function canonicalFileWithin(root, file, label) {
  const stat = lstatOrNull(file);
  if (!stat) return null;
  let real;
  try {
    real = fs.realpathSync.native(file);
  } catch {
    throw new Error(`${label} is a broken or invalid symlink`);
  }
  assertContained(root, real, label, { allowEqual: false });
  if (!fs.statSync(real).isFile()) throw new Error(`${label} must resolve to a regular file`);
  return real;
}

export function canonicalDirectoryWithin(root, file, label) {
  const stat = lstatOrNull(file);
  if (!stat) return null;
  let real;
  try {
    real = fs.realpathSync.native(file);
  } catch {
    throw new Error(`${label} is a broken or invalid symlink`);
  }
  assertContained(root, real, label, { allowEqual: false });
  if (!fs.statSync(real).isDirectory()) throw new Error(`${label} must resolve to a directory`);
  return real;
}

export function assertSafeRepositoryOrigin(origin, sourceId) {
  if (origin === null) return;
  if (typeof origin !== 'string' || origin.trim() !== origin || origin.length === 0 || origin.includes('\0')) {
    throw new Error(`Source ${sourceId} must have a valid origin string or null`);
  }
  const scheme = origin.match(/^([A-Za-z][A-Za-z0-9+.-]*):\/\//);
  if (scheme) {
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error(`Source ${sourceId} has an invalid origin URL`);
    }
    const protocol = scheme[1].toLowerCase();
    const hasCredentials = Boolean(parsed.password) ||
      (Boolean(parsed.username) && (!['ssh', 'git+ssh'].includes(protocol) || parsed.username !== 'git'));
    if (hasCredentials || parsed.search || parsed.hash) {
      throw new Error(`Source ${sourceId} origin must not contain credentials, query parameters, or fragments`);
    }
  } else {
    const scpStyle = origin.match(/^([^/:@]+)@[^/:]+:.+$/);
    if (scpStyle && scpStyle[1] !== 'git') {
      throw new Error(`Source ${sourceId} origin must not contain credentials`);
    }
  }
}

export function canonicalDeckPath(sourceRoot, directory, contentRoot) {
  validateRelativePath(directory, 'Deck directory');
  const contentSegments = contentRoot.split('/');
  const directorySegments = directory.split('/');
  if (directorySegments.length <= contentSegments.length || contentSegments.some((part, index) => directorySegments[index] !== part)) {
    throw new Error(`Deck directory must be beneath its source content root (${contentRoot})`);
  }
  const lexical = path.resolve(sourceRoot, ...directorySegments);
  const source = path.resolve(sourceRoot);
  assertContained(source, lexical, 'Deck directory', { allowEqual: false });
  return lexical;
}

export function canonicalSourceContentRoot(sourceRoot, contentRoot, sourceId) {
  validateRelativePath(contentRoot, `Source ${sourceId} contentRoot`);
  const lexical = path.resolve(sourceRoot, ...contentRoot.split('/'));
  const source = path.resolve(sourceRoot);
  assertContained(source, lexical, `Source ${sourceId} contentRoot`, { allowEqual: false });
  const { real, resolved } = resolveNearestExisting(lexical);
  // The checkout itself is the existing ancestor before its first deck is created.
  assertContained(sourceRoot, real, `Source ${sourceId} contentRoot ancestor`, { allowEqual: true });
  assertContained(sourceRoot, resolved, `Source ${sourceId} contentRoot`, { allowEqual: false });
  return { lexical, resolved, existingAncestor: real };
}

export function revalidateCanonicalDirectory(expected, label) {
  let real;
  try {
    real = fs.realpathSync.native(expected);
  } catch {
    throw new Error(`${label} is no longer available`);
  }
  if (real !== expected || !fs.statSync(real).isDirectory()) {
    throw new Error(`${label} changed canonical location`);
  }
  return real;
}

