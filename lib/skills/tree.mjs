import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, readlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

export function sha256(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function lexicalCompare(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function entryDigest(entry) {
  if (Buffer.isBuffer(entry)) return sha256(entry);
  return entry.kind === 'directory' ? 'directory' : entry.hash;
}

export function hashTree(files) {
  const hash = createHash('sha256');
  for (const [relativePath, content] of [...files].sort(([left], [right]) => lexicalCompare(left, right))) {
    hash.update(relativePath);
    hash.update('\0');
    hash.update(entryDigest(content));
    hash.update('\n');
  }
  return `sha256:${hash.digest('hex')}`;
}

export function fileHashes(files) {
  return Object.fromEntries(
    [...files]
      .sort(([left], [right]) => lexicalCompare(left, right))
      .map(([relativePath, content]) => [relativePath, entryDigest(content)]),
  );
}

export function hashTreeHashes(files) {
  const hash = createHash('sha256');
  for (const [relativePath, digest] of Object.entries(files).sort(([left], [right]) => lexicalCompare(left, right))) {
    hash.update(relativePath);
    hash.update('\0');
    hash.update(digest);
    hash.update('\n');
  }
  return `sha256:${hash.digest('hex')}`;
}

export function isMissing(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
}

export async function readDiskTree(root) {
  const files = new Map();
  let rootStat;
  try {
    rootStat = await lstat(root);
  } catch (error) {
    if (isMissing(error)) return { exists: false, rootIssue: null, files };
    throw error;
  }
  if (rootStat.isSymbolicLink()) return { exists: true, rootIssue: 'symlink', files };
  if (!rootStat.isDirectory()) return { exists: true, rootIssue: 'not a directory', files };

  async function visit(directory, prefix) {
    const entries = (await readdir(directory, { withFileTypes: true })).sort((left, right) => lexicalCompare(left.name, right.name));
    for (const entry of entries) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolutePath = path.join(directory, entry.name);
      const stat = await lstat(absolutePath);
      if (stat.isSymbolicLink()) {
        files.set(relativePath, { kind: 'symlink', hash: `symlink:${await readlink(absolutePath)}` });
      } else if (stat.isDirectory()) {
        files.set(relativePath, { kind: 'directory', hash: 'directory' });
        await visit(absolutePath, relativePath);
      } else if (stat.isFile()) {
        files.set(relativePath, await readFile(absolutePath));
      } else {
        files.set(relativePath, { kind: 'special', hash: 'special-file' });
      }
    }
  }

  await visit(root, '');
  return { exists: true, rootIssue: null, files };
}

export function compareDiskTree(expectedFiles, actualTree) {
  const expected = new Map([...expectedFiles].map(([name, content]) => [name, entryDigest(content)]));
  const actual = new Map([...actualTree.files].map(([name, entry]) => [name, entryDigest(entry)]));
  const missing = [];
  const extra = [];
  const changed = [];

  for (const [name, digest] of expected) {
    if (!actual.has(name)) missing.push(name);
    else if (actual.get(name) !== digest) changed.push(name);
  }
  for (const name of actual.keys()) {
    if (!expected.has(name)) extra.push(name);
  }
  return { missing, extra, changed, rootIssue: actualTree.rootIssue, exists: actualTree.exists };
}

export function compareManifestFiles(expectedFiles, actualTree) {
  const actual = Object.fromEntries(
    [...actualTree.files]
      .sort(([left], [right]) => lexicalCompare(left, right))
      .map(([name, entry]) => [name, entryDigest(entry)]),
  );
  const expected = Object.fromEntries(Object.entries(expectedFiles).sort(([left], [right]) => lexicalCompare(left, right)));
  return JSON.stringify(actual) === JSON.stringify(expected) && actualTree.rootIssue === null && actualTree.exists;
}

export async function writeTree(root, files) {
  await mkdir(root, { recursive: true });
  for (const [relativePath, content] of [...files].sort(([left], [right]) => lexicalCompare(left, right))) {
    const segments = relativePath.split('/');
    if (segments.some(segment => !segment || segment === '.' || segment === '..' || segment.includes('\\'))) {
      throw new Error(`Unsafe skill source path: ${relativePath}`);
    }
    const destination = path.join(root, ...segments);
    if (!Buffer.isBuffer(content)) {
      if (content.kind !== 'directory') throw new Error(`Unsupported skill source entry: ${relativePath}`);
      await mkdir(destination, { recursive: true });
      continue;
    }
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, content, { flag: 'wx' });
  }
}
