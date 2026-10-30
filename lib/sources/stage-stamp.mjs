import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { lstatOrNull } from './fs-safety.mjs';

const STAMP_NAME = '.source-stage.json';
const HASH_BUFFER_SIZE = 64 * 1024;

function updateFile(hash, file, relative, buffer) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Staged files must be regular files');
  hash.update(`file\0${relative}\0${stat.size}\0`);
  const descriptor = fs.openSync(file, 'r');
  try {
    while (true) {
      const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(descriptor);
  }
  hash.update('\0');
}

function hashAssets(hash, directory, relative, buffer) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Staged assets must be real directories');
  hash.update(`directory\0${relative}\0`);
  for (const name of fs.readdirSync(directory).sort()) {
    const file = path.join(directory, name);
    const childRelative = path.join(relative, name);
    const child = fs.lstatSync(file);
    if (child.isSymbolicLink()) throw new Error('Staged assets must not contain symlinks');
    if (child.isDirectory()) hashAssets(hash, file, childRelative, buffer);
    else if (child.isFile()) updateFile(hash, file, childRelative, buffer);
    else throw new Error('Staged assets contain an unsupported filesystem entry');
  }
}

export function stagedDeckDigest(deckRoot) {
  const rootStat = fs.lstatSync(deckRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Staged decks must be real directories');
  const entries = fs.readdirSync(deckRoot).sort();
  if (entries.some((name) => name !== 'index.tsx' && name !== 'assets')) {
    throw new Error('Staged deck contains an unrecognized file');
  }
  const entry = path.join(deckRoot, 'index.tsx');
  const entryStat = lstatOrNull(entry);
  if (!entryStat || !entryStat.isFile() || entryStat.isSymbolicLink()) {
    throw new Error('Staged deck must contain a real index.tsx');
  }
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(HASH_BUFFER_SIZE);
  updateFile(hash, entry, 'index.tsx', buffer);
  const assets = path.join(deckRoot, 'assets');
  if (lstatOrNull(assets)) hashAssets(hash, assets, 'assets', buffer);
  return hash.digest('hex');
}

function identity(record) {
  return {
    id: record.id,
    source: record.source,
    directory: record.directory,
    origin: record.owner.origin,
    revision: record.owner.revision,
  };
}

function stageStampValue(slidesRoot, records) {
  const decks = records.map((record) => ({
    ...identity(record),
    digest: stagedDeckDigest(path.join(slidesRoot, record.id)),
  })).sort((left, right) => left.id.localeCompare(right.id));
  return { version: 1, decks };
}

export function writeStageStamp(slidesRoot, records) {
  const stampPath = path.join(slidesRoot, STAMP_NAME);
  fs.writeFileSync(stampPath, `${JSON.stringify(stageStampValue(slidesRoot, records), null, 2)}\n`, {
    flag: 'wx',
    mode: 0o644,
  });
  return stampPath;
}

export function validateStageStamp(slidesRoot, records) {
  const stampPath = path.join(slidesRoot, STAMP_NAME);
  const stat = lstatOrNull(stampPath);
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) {
    throw new Error('Staged slides require a regular .source-stage.json ownership stamp');
  }
  let actual;
  try {
    actual = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
  } catch {
    throw new Error('Staged slides ownership stamp must contain valid JSON');
  }
  if (!actual || actual.version !== 1 || !Array.isArray(actual.decks)) {
    throw new Error('Staged slides ownership stamp has an invalid shape');
  }
  const expected = stageStampValue(slidesRoot, records);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error('Staged slides ownership stamp does not match registered content');
  }
  return true;
}

export function stageStampName() {
  return STAMP_NAME;
}
