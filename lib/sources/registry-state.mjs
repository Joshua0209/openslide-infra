import fs from 'node:fs';
import path from 'node:path';
import {
  assertContained,
  assertSafeRepositoryOrigin,
  canonicalDeckPath,
  canonicalDirectory,
  canonicalDirectoryWithin,
  canonicalFileWithin,
  canonicalSourceContentRoot,
  isWithin,
  lstatOrNull,
  revalidateCanonicalDirectory,
  validateId,
  validateRelativePath,
} from './fs-safety.mjs';
import { validateStageStamp } from './stage-stamp.mjs';

const REVISION_PATTERN = /^[a-f0-9]{40}$/i;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readJson(file, label, { optional = false } = {}) {
  const stat = lstatOrNull(file);
  if (!stat) {
    if (optional) return null;
    throw new Error(`${label} is missing`);
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${label} must be a regular file`);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`${label} must contain valid JSON`);
  }
}

export function validateFolderManifest(value) {
  if (!isPlainObject(value) || !Array.isArray(value.folders) || !isPlainObject(value.assignments)) {
    throw new Error('folders must be an object with folders[] and assignments{}');
  }
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    throw new Error('folders must contain JSON-serializable values');
  }
}

export function validateManifest(value) {
  if (!isPlainObject(value) || value.version !== 1 || !isPlainObject(value.sources) || !Array.isArray(value.decks)) {
    throw new Error('deck-sources.json must have version: 1, sources{}, and decks[]');
  }
  const sources = {};
  for (const [sourceId, rawSource] of Object.entries(value.sources)) {
    validateId(sourceId, 'Source ID');
    if (!isPlainObject(rawSource)) throw new Error(`Source ${sourceId} must be an object`);
    const { origin, revision, contentRoot } = rawSource;
    assertSafeRepositoryOrigin(origin, sourceId);
    validateRelativePath(contentRoot, `Source ${sourceId} contentRoot`);
    if (revision === null && origin === null) {
      sources[sourceId] = { origin, revision: null, contentRoot };
    } else {
      if (typeof revision !== 'string' || !REVISION_PATTERN.test(revision)) {
        throw new Error(`Source ${sourceId} revision must be a 40-character Git commit, except for unpublished local-only sources`);
      }
      sources[sourceId] = { origin, revision: revision.toLowerCase(), contentRoot };
    }
  }
  const ids = new Set();
  const decks = value.decks.map((rawDeck) => {
    if (!isPlainObject(rawDeck)) throw new Error('Each deck registration must be an object');
    const id = validateId(rawDeck.id, 'Deck ID');
    if (ids.has(id)) throw new Error(`Deck ID ${id} is registered more than once`);
    ids.add(id);
    const source = validateId(rawDeck.source, 'Deck source');
    if (!Object.hasOwn(sources, source)) throw new Error(`Deck ${id} references unknown source ${source}`);
    const directory = validateRelativePath(rawDeck.directory, `Deck ${id} directory`);
    canonicalDeckPath(path.sep, directory, sources[source].contentRoot);
    return { id, source, directory };
  });
  const folders = validateFolderManifest(value.folders);
  return { version: 1, sources, decks, folders };
}

function loadLocalCheckouts(localConfigPath, sourceIds) {
  const local = readJson(localConfigPath, 'deck-sources.local.json', { optional: true }) ?? { checkouts: {} };
  if (!isPlainObject(local) || !isPlainObject(local.checkouts)) {
    throw new Error('deck-sources.local.json must contain a checkouts{} object');
  }
  for (const [sourceId, checkout] of Object.entries(local.checkouts)) {
    if (!sourceIds.has(sourceId)) throw new Error(`Local checkout override names unknown source ${sourceId}`);
    if (typeof checkout !== 'string' || !path.isAbsolute(checkout)) {
      throw new Error(`Local checkout for ${sourceId} must be an absolute path`);
    }
  }
  return local.checkouts;
}

function canonicalCheckout(checkout, sourceId, options) {
  const root = canonicalDirectory(checkout, `Checkout for ${sourceId}`);
  if (options.checkoutRoot) {
    assertContained(options.checkoutRoot, root, `Checkout for ${sourceId}`, { allowEqual: false });
  }
  if (isWithin(root, options.hostRoot)) throw new Error(`Checkout for ${sourceId} must not contain the infrastructure host`);
  const generatedSlides = path.join(options.hostRoot, 'slides');
  if (isWithin(generatedSlides, root) || isWithin(root, generatedSlides)) {
    throw new Error(`Checkout for ${sourceId} must not overlap the generated host slides tree`);
  }
  return root;
}

function resolveSourceRoots(hostRoot, manifest, options, localConfigPath) {
  const sourceIds = new Set(Object.keys(manifest.sources));
  const localCheckouts = loadLocalCheckouts(localConfigPath, sourceIds);
  let checkoutRoot = null;
  if (options.checkoutRoot) {
    if (!path.isAbsolute(options.checkoutRoot)) throw new Error('checkoutRoot must be an absolute path');
    checkoutRoot = canonicalDirectory(options.checkoutRoot, 'Checkout root');
  }
  const roots = {};
  for (const sourceId of sourceIds) {
    let checkout;
    if (checkoutRoot) {
      checkout = path.join(checkoutRoot, sourceId);
    } else if (localCheckouts[sourceId]) {
      checkout = localCheckouts[sourceId];
    } else {
      checkout = path.join(hostRoot, '.source-checkouts', sourceId);
    }
    const canonical = canonicalCheckout(checkout, sourceId, { ...options, hostRoot, checkoutRoot });
    const content = canonicalSourceContentRoot(canonical, manifest.sources[sourceId].contentRoot, sourceId);
    roots[sourceId] = {
      sourceId,
      root: canonical,
      contentRoot: content.resolved,
    };
  }
  return roots;
}

function assertRuntimeTree(deckRoot, deckId) {
  const entryPath = path.join(deckRoot, 'index.tsx');
  if (!canonicalFileWithin(deckRoot, entryPath, `Deck ${deckId} entry`)) {
    throw new Error(`Deck ${deckId} must contain index.tsx`);
  }
  const assetsPath = path.join(deckRoot, 'assets');
  const assetsRoot = canonicalDirectoryWithin(deckRoot, assetsPath, `Deck ${deckId} assets`);
  if (assetsRoot) scanContainedTree(assetsRoot, deckRoot, `Deck ${deckId} assets`);
  return { entryPath };
}

function scanContainedTree(directory, containmentRoot, label, active = new Set()) {
  const realDirectory = fs.realpathSync.native(directory);
  assertContained(containmentRoot, realDirectory, label, { allowEqual: false });
  if (active.has(realDirectory)) throw new Error(`${label} contains a directory symlink cycle`);
  active.add(realDirectory);
  try {
    for (const name of fs.readdirSync(directory)) {
      const entry = path.join(directory, name);
      const stat = fs.lstatSync(entry);
      let real = entry;
      if (stat.isSymbolicLink()) {
        try {
          real = fs.realpathSync.native(entry);
        } catch {
          throw new Error(`${label} contains a broken symlink`);
        }
        assertContained(containmentRoot, real, `${label} symlink`, { allowEqual: false });
      }
      const target = fs.statSync(real);
      if (target.isDirectory()) scanContainedTree(real, containmentRoot, label, active);
      else if (!target.isFile()) throw new Error(`${label} contains an unsupported filesystem entry`);
    }
  } finally {
    active.delete(realDirectory);
  }
}

function resolveSourceDeck(sourceRoot, sourceConfig, contentRoot, deck) {
  const lexicalRoot = canonicalDeckPath(sourceRoot, deck.directory, sourceConfig.contentRoot);
  const stat = lstatOrNull(lexicalRoot);
  if (!stat) throw new Error(`Deck ${deck.id} directory does not exist`);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Deck ${deck.id} root must be a real directory, not a symlink`);
  let root;
  try {
    root = fs.realpathSync.native(lexicalRoot);
  } catch {
    throw new Error(`Deck ${deck.id} root is unavailable`);
  }
  assertContained(sourceRoot, root, `Deck ${deck.id} root`, { allowEqual: false });
  if (!isWithin(contentRoot, root)) throw new Error(`Deck ${deck.id} root must be beneath its canonical content root`);
  return { lexicalRoot, root, ...assertRuntimeTree(root, deck.id) };
}

function resolveStagedDeck(hostRoot, deck) {
  const slidesRoot = path.join(hostRoot, 'slides');
  const slidesStat = lstatOrNull(slidesRoot);
  if (!slidesStat || !slidesStat.isDirectory() || slidesStat.isSymbolicLink()) {
    throw new Error('Staged slides directory must be a real directory');
  }
  const slidesCanonical = fs.realpathSync.native(slidesRoot);
  if (slidesCanonical !== slidesRoot) throw new Error('Staged slides directory changed canonical location');
  const lexicalRoot = path.join(slidesRoot, deck.id);
  const stat = lstatOrNull(lexicalRoot);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Staged deck ${deck.id} must be a real directory`);
  }
  const root = fs.realpathSync.native(lexicalRoot);
  assertContained(slidesCanonical, root, `Staged deck ${deck.id}`, { allowEqual: false });
  const runtime = assertRuntimeTree(root, deck.id);
  return { lexicalRoot, root, ...runtime };
}

function rejectAmbiguousDeckRoots(records, field, label) {
  const roots = records.map((record) => ({ id: record.id, root: record[field] }));
  for (let left = 0; left < roots.length; left += 1) {
    for (let right = left + 1; right < roots.length; right += 1) {
      if (isWithin(roots[left].root, roots[right].root) || isWithin(roots[right].root, roots[left].root)) {
        throw new Error(`Decks ${roots[left].id} and ${roots[right].id} have ambiguous ${label} ownership`);
      }
    }
  }
}

export function readManifestFiles(hostRoot) {
  const canonicalHostRoot = canonicalDirectory(hostRoot, 'Host root');
  const manifestPath = path.join(canonicalHostRoot, 'deck-sources.json');
  const localConfigPath = path.join(canonicalHostRoot, 'deck-sources.local.json');
  const manifest = validateManifest(readJson(manifestPath, 'deck-sources.json'));
  return { hostRoot: canonicalHostRoot, manifestPath, localConfigPath, manifest };
}

export function buildRegistryState(hostRoot, manifestValue, options = {}) {
  const canonicalHostRoot = canonicalDirectory(hostRoot, 'Host root');
  const mode = options.mode ?? 'local';
  if (mode !== 'local' && mode !== 'staged') throw new Error(`Unknown source mode: ${mode}`);
  const manifest = validateManifest(manifestValue);
  const manifestPath = path.join(canonicalHostRoot, 'deck-sources.json');
  const localConfigPath = path.join(canonicalHostRoot, 'deck-sources.local.json');
  const sourceRoots = resolveSourceRoots(canonicalHostRoot, manifest, { ...options, mode }, localConfigPath);
  const sourceDecks = manifest.decks.map((deck) => {
    const sourceConfig = manifest.sources[deck.source];
    const ownerRoot = sourceRoots[deck.source];
    const sourceDeck = resolveSourceDeck(ownerRoot.root, sourceConfig, ownerRoot.contentRoot, deck);
    const visible = mode === 'staged' ? resolveStagedDeck(canonicalHostRoot, deck) : sourceDeck;
    return {
      id: deck.id,
      source: deck.source,
      directory: deck.directory,
      root: visible.root,
      entry: canonicalFileWithin(visible.root, path.join(visible.root, 'index.tsx'), `Deck ${deck.id} entry`),
      sourceRoot: ownerRoot.root,
      sourceDeckRoot: sourceDeck.root,
      sourceEntry: fs.realpathSync.native(sourceDeck.entryPath),
      mountPath: path.join(canonicalHostRoot, 'slides', deck.id),
      lexicalSourceDeckRoot: sourceDeck.lexicalRoot,
      contentRoot: ownerRoot.contentRoot,
      owner: {
        source: deck.source,
        origin: sourceConfig.origin,
        revision: sourceConfig.revision,
        sourceRoot: ownerRoot.root,
      },
    };
  });
  rejectAmbiguousDeckRoots(sourceDecks, 'sourceDeckRoot', 'physical');
  const generatedSlides = path.join(canonicalHostRoot, 'slides');
  for (const record of sourceDecks) {
    if (
      isWithin(generatedSlides, record.sourceDeckRoot) ||
      isWithin(record.sourceDeckRoot, generatedSlides) ||
      isWithin(record.mountPath, record.sourceDeckRoot) ||
      isWithin(record.sourceDeckRoot, record.mountPath)
    ) {
      throw new Error(`Deck ${record.id} source overlaps its generated host mount`);
    }
  }
  const state = {
    hostRoot: canonicalHostRoot,
    manifestPath,
    localConfigPath,
    mode,
    options: { ...options, mode },
    manifest,
    records: sourceDecks,
    sourceRoots,
  };
  revalidateState(state);
  return state;
}

export function loadState(hostRoot, options = {}) {
  const files = readManifestFiles(hostRoot);
  return buildRegistryState(files.hostRoot, files.manifest, options);
}

export function revalidateState(state) {
  revalidateCanonicalDirectory(state.hostRoot, 'Host root');
  for (const source of Object.values(state.sourceRoots)) {
    revalidateCanonicalDirectory(source.root, `Checkout for ${source.sourceId}`);
    const currentContent = canonicalSourceContentRoot(
      source.root,
      state.manifest.sources[source.sourceId].contentRoot,
      source.sourceId,
    );
    if (currentContent.resolved !== source.contentRoot) {
      throw new Error(`Source ${source.sourceId} content root changed canonical location`);
    }
  }
  for (const record of state.records) {
    revalidateCanonicalDirectory(record.sourceRoot, `Checkout for ${record.source}`);
    const sourceRoot = record.sourceRoot;
    let sourceDeckRoot;
    try {
      sourceDeckRoot = fs.realpathSync.native(record.lexicalSourceDeckRoot);
    } catch {
      throw new Error(`Deck ${record.id} source is no longer available`);
    }
    if (sourceDeckRoot !== record.sourceDeckRoot) throw new Error(`Deck ${record.id} source changed canonical location`);
    assertContained(sourceRoot, sourceDeckRoot, `Deck ${record.id} source`, { allowEqual: false });
    const sourceEntry = canonicalFileWithin(sourceDeckRoot, path.join(sourceDeckRoot, 'index.tsx'), `Deck ${record.id} entry`);
    if (sourceEntry !== record.sourceEntry) throw new Error(`Deck ${record.id} entry changed canonical location`);
    const sourceAssets = canonicalDirectoryWithin(sourceDeckRoot, path.join(sourceDeckRoot, 'assets'), `Deck ${record.id} assets`);
    if (sourceAssets) scanContainedTree(sourceAssets, sourceDeckRoot, `Deck ${record.id} assets`);
    if (state.mode === 'staged') {
      const currentRoot = revalidateCanonicalDirectory(record.root, `Staged deck ${record.id}`);
      if (currentRoot !== record.root) throw new Error(`Staged deck ${record.id} changed canonical location`);
      const entry = canonicalFileWithin(currentRoot, path.join(currentRoot, 'index.tsx'), `Staged deck ${record.id} entry`);
      if (entry !== record.entry) throw new Error(`Staged deck ${record.id} entry changed canonical location`);
      const assets = canonicalDirectoryWithin(currentRoot, path.join(currentRoot, 'assets'), `Staged deck ${record.id} assets`);
      if (assets) scanContainedTree(assets, currentRoot, `Staged deck ${record.id} assets`);
    }
  }
  if (state.mode === 'staged') validateStageStamp(path.join(state.hostRoot, 'slides'), state.records);
  rejectAmbiguousDeckRoots(state.records, 'sourceDeckRoot', 'physical');
}

export function publicRecord(record) {
  return {
    id: record.id,
    source: record.source,
    directory: record.directory,
    root: record.root,
    entry: record.entry,
    assetsRoot: canonicalDirectoryWithin(record.root, path.join(record.root, 'assets'), `Deck ${record.id} assets`),
    sourceRoot: record.sourceRoot,
    mountPath: record.mountPath,
    owner: { ...record.owner },
  };
}

export function sourceManifestFromState(state) {
  return JSON.parse(JSON.stringify(state.manifest));
}
