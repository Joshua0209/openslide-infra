import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  buildRegistryState,
  loadState,
  publicRecord,
  revalidateState,
  sourceManifestFromState,
  validateFolderManifest,
  validateManifest,
} from './sources/registry-state.mjs';
import { copyOwnedDeck, writeNewDeckEntry, captureOwnedTree, removeOwnedTree, verifyOwnedTree } from './sources/content.mjs';
import {
  clearBackupSlides,
  createBackupPath,
  createMountTree,
  createTreeSnapshot,
  discardPreparedSlides,
  finishSlidesReplacement,
  inspectExistingSlides,
  installSlidesTree,
  moveSlidesAside,
  removeSnapshotTree,
  replaceSlidesTree,
} from './sources/mounts.mjs';
import {
  assertContained,
  isWithin,
  lstatOrNull,
  resolveNearestExisting,
  validateId,
  validateRelativePath,
} from './sources/fs-safety.mjs';

const DEFAULT_HOST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function publicDeck(state, id) {
  validateId(id, 'Deck ID');
  const record = state.records.find((candidate) => candidate.id === id);
  return record ? publicRecord(record) : null;
}

function safeReadState(state) {
  revalidateState(state);
  return state;
}

function findRecord(state, id) {
  validateId(id, 'Deck ID');
  const record = state.records.find((candidate) => candidate.id === id);
  if (!record) throw new Error(`Deck ${id} is not registered`);
  return record;
}

function sourceFor(state, sourceId) {
  validateId(sourceId, 'Source ID');
  if (!Object.hasOwn(state.sourceRoots, sourceId)) throw new Error(`Unknown source ${sourceId}`);
  const source = state.sourceRoots[sourceId];
  return source;
}

function ensureDirectoryChain(sourceRoot, relativeSegments) {
  let current = sourceRoot;
  for (const segment of relativeSegments) {
    const candidate = path.join(current, segment);
    const stat = lstatOrNull(candidate);
    if (!stat) {
      fs.mkdirSync(candidate, { mode: 0o755 });
    } else {
      const canonical = fs.realpathSync.native(candidate);
      assertContained(sourceRoot, canonical, 'Deck destination parent', { allowEqual: false });
      if (!fs.statSync(canonical).isDirectory()) throw new Error('Deck destination parent must be a directory');
      current = canonical;
      continue;
    }
    current = fs.realpathSync.native(candidate);
    assertContained(sourceRoot, current, 'Deck destination parent', { allowEqual: false });
  }
  return current;
}

function destinationFor(source, sourceConfig, id) {
  const contentRoot = ensureDirectoryChain(source.root, sourceConfig.contentRoot.split('/'));
  const destination = path.join(contentRoot, id);
  assertContained(source.root, destination, 'Deck destination', { allowEqual: false });
  if (lstatOrNull(destination)) throw new Error(`Deck destination for ${id} already exists`);
  const manifestDirectory = `${sourceConfig.contentRoot}/${id}`;
  validateRelativePath(manifestDirectory, `Deck ${id} directory`);
  return { destination, parent: contentRoot, manifestDirectory };
}
function physicalDeckDestinationExists(source, sourceConfig, id) {
  const directory = `${sourceConfig.contentRoot}/${id}`;
  validateRelativePath(directory, `Deck ${id} directory`);
  const contentRoot = path.resolve(source.root, ...sourceConfig.contentRoot.split('/'));
  const destination = path.join(contentRoot, id);
  assertContained(source.root, destination, 'Deck destination', { allowEqual: false });
  return lstatOrNull(destination) !== null;
}

function allocateDuplicateId(state, source, sourceConfig, originalId) {
  for (let suffix = 1; ; suffix += 1) {
    const candidate = suffix === 1 ? `${originalId}-copy` : `${originalId}-copy-${suffix}`;
    validateId(candidate, 'New deck ID');
    if (state.records.some((record) => record.id === candidate)) continue;
    if (!physicalDeckDestinationExists(source, sourceConfig, candidate)) return candidate;
  }
}

function removeCreatedDeck(directory, snapshot) {
  if (!lstatOrNull(directory)) return;
  removeOwnedTree(directory, snapshot);
}

function writeManifestTemporary(state, manifest) {
  const current = lstatOrNull(state.manifestPath);
  if (!current || !current.isFile() || current.isSymbolicLink()) {
    throw new Error('deck-sources.json must remain a regular file');
  }
  const temporary = path.join(state.hostRoot, `.deck-sources-${randomUUID()}.tmp`);
  let descriptor;
  let ownedStat;
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o644);
    ownedStat = fs.fstatSync(descriptor);
    fs.writeFileSync(descriptor, `${JSON.stringify(manifest, null, 2)}\n`);
    fs.closeSync(descriptor);
    descriptor = undefined;
    return temporary;
  } catch (error) {
    const cleanupErrors = [];
    if (descriptor !== undefined) {
      try {
        fs.closeSync(descriptor);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (ownedStat) {
      try {
        const created = lstatOrNull(temporary);
        if (created && created.dev === ownedStat.dev && created.ino === ownedStat.ino) fs.unlinkSync(temporary);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], 'Could not clean up temporary registry file');
    throw error;
  }
}

function removeTemporaryFile(file, expected = null) {
  const stat = lstatOrNull(file);
  if (!stat) return;
  if (!stat.isFile() || stat.isSymbolicLink() || (expected && (stat.dev !== expected.dev || stat.ino !== expected.ino))) {
    throw new Error('Temporary registry file changed unexpectedly');
  }
  fs.unlinkSync(file);
}


function writeManifestCommit(state, manifest, nextState, options = {}) {
  const slidesPath = path.join(state.hostRoot, 'slides');
  const priorManifest = fs.lstatSync(state.manifestPath);
  if (!priorManifest.isFile() || priorManifest.isSymbolicLink()) {
    throw new Error('deck-sources.json must remain a regular file');
  }
  const previousSlides = inspectExistingSlides(state.hostRoot, state, { allowPhysical: true });
  const preparedSlides = createMountTree(state.hostRoot, nextState, manifest.folders);
  let preparedManifest;
  let preparedManifestStat;
  let preparedSlideSnapshot;
  try {
    preparedManifest = writeManifestTemporary(state, manifest);
    preparedManifestStat = fs.lstatSync(preparedManifest);
    preparedSlideSnapshot = createTreeSnapshot(preparedSlides);
  } catch (error) {
    const cleanupErrors = [];
    if (lstatOrNull(preparedSlides)) {
      try {
        discardPreparedSlides(preparedSlides, nextState);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (preparedManifest && preparedManifestStat && lstatOrNull(preparedManifest)) {
      try {
        removeTemporaryFile(preparedManifest, preparedManifestStat);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], 'Could not clean up prepared registry files');
    throw error;
  }
  const backupSlides = createBackupPath(state.hostRoot, 'slides-backup');
  const backupManifest = createBackupPath(state.hostRoot, 'manifest-backup');
  let slidesMoved = false;
  let manifestMoved = false;
  let beforeStarted = false;
  let slidesInstalled = false;
  let manifestInstalled = false;
  try {
    const manifestCurrent = fs.lstatSync(state.manifestPath);
    if (!manifestCurrent.isFile() || manifestCurrent.isSymbolicLink() || manifestCurrent.dev !== priorManifest.dev || manifestCurrent.ino !== priorManifest.ino) {
      throw new Error('deck-sources.json changed during registry update');
    }
    if (previousSlides) {
      moveSlidesAside(slidesPath, backupSlides, previousSlides);
      slidesMoved = true;
    }
    fs.renameSync(state.manifestPath, backupManifest);
    manifestMoved = true;
    if (options.beforeSwap) {
      beforeStarted = true;
      options.beforeSwap();
    }
    installSlidesTree(preparedSlides, slidesPath);
    slidesInstalled = true;
    fs.renameSync(preparedManifest, state.manifestPath);
    manifestInstalled = true;
  } catch (error) {
    const rollbackErrors = [];
    if (beforeStarted && options.rollbackBeforeSwap) {
      try {
        options.rollbackBeforeSwap();
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (slidesInstalled && lstatOrNull(slidesPath)) {
      try {
        removeSnapshotTree(slidesPath, preparedSlideSnapshot);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (manifestInstalled && lstatOrNull(state.manifestPath)) {
      try {
        const current = fs.lstatSync(state.manifestPath);
        if (!current.isFile() || current.dev !== preparedManifestStat.dev || current.ino !== preparedManifestStat.ino) {
          throw new Error('Updated deck-sources.json changed before rollback');
        }
        fs.unlinkSync(state.manifestPath);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (manifestMoved && lstatOrNull(backupManifest)) {
      try {
        if (lstatOrNull(state.manifestPath)) throw new Error('Cannot restore registry over an unrecognized file');
        fs.renameSync(backupManifest, state.manifestPath);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (slidesMoved && lstatOrNull(backupSlides)) {
      try {
        if (lstatOrNull(slidesPath)) throw new Error('Cannot restore slides over an unrecognized tree');
        fs.renameSync(backupSlides, slidesPath);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (lstatOrNull(preparedSlides)) {
      try {
        discardPreparedSlides(preparedSlides, nextState);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (lstatOrNull(preparedManifest)) {
      try {
        removeTemporaryFile(preparedManifest, preparedManifestStat);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length > 0) throw new AggregateError([error, ...rollbackErrors], 'Registry update failed and rollback was incomplete');
    throw error;
  }

  const committed = loadState(state.hostRoot, state.options);
  if (options.onCommitted) options.onCommitted(committed);
  const postCommitErrors = [];
  if (options.afterCommit) {
    try {
      options.afterCommit();
    } catch (error) {
      postCommitErrors.push(error);
    }
  }
  if (slidesMoved) {
    try {
      clearBackupSlides(backupSlides, previousSlides);
    } catch (error) {
      postCommitErrors.push(error);
    }
  }
  try {
    const previous = fs.lstatSync(backupManifest);
    if (!previous.isFile() || previous.isSymbolicLink() || previous.dev !== priorManifest.dev || previous.ino !== priorManifest.ino) {
      throw new Error('Previous deck-sources.json changed during registry update');
    }
    fs.unlinkSync(backupManifest);
  } catch (error) {
    postCommitErrors.push(error);
  }
  if (postCommitErrors.length > 0) {
    throw new AggregateError(postCommitErrors, 'Registry update committed, but post-commit cleanup failed');
  }
  return committed;
}

function updateManifest(state, updater, options = {}) {
  if (state.mode !== 'local') throw new Error('Source lifecycle changes require local source mode');
  const fresh = loadState(state.hostRoot, state.options);
  inspectExistingSlides(fresh.hostRoot, fresh, { allowPhysical: true });
  const manifest = validateManifest(updater(sourceManifestFromState(fresh)));
  const nextState = buildRegistryState(fresh.hostRoot, manifest, fresh.options);
  return writeManifestCommit(fresh, manifest, nextState, options);
}


function ensureCurrentRecordPath(state, record) {
  const root = fs.realpathSync.native(record.lexicalSourceDeckRoot);
  if (root !== record.sourceDeckRoot) throw new Error(`Deck ${record.id} changed canonical location`);
  assertContained(record.sourceRoot, root, `Deck ${record.id} source`, { allowEqual: false });
  return root;
}

function pathForInput(file) {
  if (typeof file !== 'string' || file.length === 0) return null;
  const stripped = file.replace(/\\/g, path.sep);
  const clean = stripped.split(/[?#]/, 1)[0];
  let absolute;
  try {
    absolute = clean.startsWith('file://') ? fileURLToPath(clean) : path.resolve(clean);
    return fs.realpathSync.native(absolute);
  } catch (error) {
    if (!absolute || !['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    try {
      return path.join(resolveNearestExisting(path.dirname(absolute)).resolved, path.basename(absolute));
    } catch {
      return null;
    }
  }
}

function pathRecordCandidate(record, absolute) {
  return isWithin(record.sourceDeckRoot, absolute) || isWithin(record.root, absolute);
}

function validateAssetPath(state, record, scope, name) {
  validateRelativePath(name, 'Asset name');
  const isGlobal = scope === '@global';
  const containingRoot = isGlobal ? state.hostRoot : record.root;
  const lexicalRoot = path.join(containingRoot, 'assets');
  const lexicalFile = path.resolve(lexicalRoot, ...name.split('/'));
  assertContained(lexicalRoot, lexicalFile, 'Asset path', { allowEqual: false });
  let current = containingRoot;
  const segments = ['assets', ...name.split('/')];
  for (let index = 0; index < segments.length; index += 1) {
    const candidate = path.join(current, segments[index]);
    const stat = lstatOrNull(candidate);
    if (!stat) return lexicalFile;
    let canonical;
    try {
      canonical = fs.realpathSync.native(candidate);
    } catch {
      return null;
    }
    if (!isWithin(containingRoot, canonical) || canonical === containingRoot) return null;
    const target = fs.statSync(canonical);
    const isLast = index === segments.length - 1;
    if (isLast ? !target.isFile() : !target.isDirectory()) return null;
    current = candidate;
  }
  return lexicalFile;
}
function assetDirectoryPath(root) {
  const lexical = path.join(root, 'assets');
  if (!lstatOrNull(lexical)) return lexical;
  let canonical;
  try {
    canonical = fs.realpathSync.native(lexical);
  } catch {
    return null;
  }
  if (!isWithin(root, canonical) || canonical === root || !fs.statSync(canonical).isDirectory()) return null;
  return canonical;
}

function createRegistryObject(initialState, originalOptions) {
  let state = initialState;
  let registry;
  const requireFresh = () => safeReadState(state);
  const reload = async () => {
    state = loadState(state.hostRoot, originalOptions);
    return registry;
  };
  const persistManifest = (fresh, updater, options = {}) => updateManifest(fresh, updater, {
    ...options,
    onCommitted: (committed) => {
      state = committed;
      options.onCommitted?.(committed);
    },
  });
  registry = {
    list() {
      const current = requireFresh();
      return current.records.map(publicRecord);
    },
    deck(id) {
      return publicDeck(requireFresh(), id);
    },
    entry(id) {
      const current = requireFresh();
      const record = current.records.find((candidate) => candidate.id === id);
      return record ? record.entry : null;
    },
    idForPath(file) {
      const absolute = pathForInput(file);
      if (!absolute) return null;
      const couldBeRegistered = state.records.some((record) =>
        isWithin(record.sourceDeckRoot, absolute) ||
        (state.mode === 'staged' && isWithin(record.root, absolute)) ||
        (state.mode === 'local' && isWithin(record.mountPath, absolute)));
      if (!couldBeRegistered) return null;
      const current = requireFresh();
      for (const record of current.records) {
        if (pathRecordCandidate(record, absolute)) return record.id;
      }
      return null;
    },
    assetsDir(scope) {
      const current = requireFresh();
      if (scope === '@global') return assetDirectoryPath(current.hostRoot);
      const record = current.records.find((candidate) => candidate.id === scope);
      return record ? assetDirectoryPath(record.root) : null;
    },
    assetFile(scope, name) {
      const current = requireFresh();
      if (scope === '@global') return validateAssetPath(current, null, scope, name);
      const record = current.records.find((candidate) => candidate.id === scope);
      if (!record) return null;
      return validateAssetPath(current, record, scope, name);
    },
    allowedRoots() {
      const current = requireFresh();
      return current.records.map((record) => record.root);
    },
    async mount() {
      if (state.mode !== 'local') throw new Error('Symlink mount generation requires local source mode');
      const fresh = loadState(state.hostRoot, originalOptions);
      const previous = inspectExistingSlides(fresh.hostRoot, fresh, { allowPhysical: true });
      const prepared = createMountTree(fresh.hostRoot, fresh, fresh.manifest.folders);
      const replacement = replaceSlidesTree(fresh.hostRoot, prepared, fresh, previous);
      finishSlidesReplacement(replacement);
      state = loadState(fresh.hostRoot, originalOptions);
      return registry.list();
    },
    async register({ id, source, directory }) {
      validateId(id, 'Deck ID');
      validateId(source, 'Source ID');
      validateRelativePath(directory, `Deck ${id} directory`);
      if (requireFresh().records.some((record) => record.id === id)) throw new Error(`Deck ID ${id} is already registered`);
      state = persistManifest(requireFresh(), (manifest) => ({
        ...manifest,
        decks: [...manifest.decks, { id, source, directory }],
      }));
      return registry.deck(id);
    },
    async unregister(id) {
      const fresh = requireFresh();
      const removed = publicDeck(fresh, id);
      if (!removed) throw new Error(`Deck ${id} is not registered`);
      state = persistManifest(fresh, (manifest) => ({
        ...manifest,
        decks: manifest.decks.filter((deck) => deck.id !== id),
      }));
      return removed;
    },
    async create({ id, source, title }) {
      validateId(id, 'Deck ID');
      const fresh = requireFresh();
      if (fresh.records.some((record) => record.id === id)) throw new Error(`Deck ID ${id} is already registered`);
      inspectExistingSlides(fresh.hostRoot, fresh, { allowPhysical: true });
      const owner = sourceFor(fresh, source);
      const sourceConfig = fresh.manifest.sources[source];
      const destination = destinationFor(owner, sourceConfig, id);
      const temporary = path.join(destination.parent, `.deck-${id}-${randomUUID()}`);
      fs.mkdirSync(temporary, { mode: 0o755 });
      try {
        writeNewDeckEntry(temporary, title, { destinationExists: true });
        fs.renameSync(temporary, destination.destination);
      } catch (error) {
        if (lstatOrNull(temporary)) removeCreatedDeck(temporary, captureOwnedTree(temporary));
        throw error;
      }
      const snapshot = captureOwnedTree(destination.destination);
      try {
        const updated = persistManifest(fresh, (manifest) => ({
          ...manifest,
          decks: [...manifest.decks, { id, source, directory: destination.manifestDirectory }],
        }));
        state = updated;
      } catch (error) {
        if (!state.records.some((record) => record.id === id)) removeCreatedDeck(destination.destination, snapshot);
        throw error;
      }
      return registry.deck(id);
    },
    async duplicate(id, { newId, source, transform } = {}) {
      const fresh = requireFresh();
      const original = findRecord(fresh, id);
      inspectExistingSlides(fresh.hostRoot, fresh, { allowPhysical: true });
      const targetSource = source ?? original.source;
      const owner = sourceFor(fresh, targetSource);
      const sourceConfig = fresh.manifest.sources[targetSource];
      if (newId === undefined) newId = allocateDuplicateId(fresh, owner, sourceConfig, id);
      else validateId(newId, 'New deck ID');
      if (fresh.records.some((record) => record.id === newId)) throw new Error(`Deck ID ${newId} is already registered`);
      const destination = destinationFor(owner, sourceConfig, newId);
      if (transform !== undefined && transform !== null && typeof transform !== 'function') {
        throw new Error('Deck transform must be a function');
      }
      const temporary = path.join(destination.parent, `.deck-${newId}-${randomUUID()}`);
      const sourceRoot = ensureCurrentRecordPath(fresh, original);
      fs.mkdirSync(temporary, { mode: 0o755 });
      try {
        copyOwnedDeck(sourceRoot, temporary, { transform: transform ?? null, destinationExists: true });
        fs.renameSync(temporary, destination.destination);
      } catch (error) {
        if (lstatOrNull(temporary)) removeCreatedDeck(temporary, captureOwnedTree(temporary));
        throw error;
      }
      const snapshot = captureOwnedTree(destination.destination);
      try {
        state = persistManifest(fresh, (manifest) => ({
          ...manifest,
          decks: [...manifest.decks, { id: newId, source: targetSource, directory: destination.manifestDirectory }],
        }));
      } catch (error) {
        if (!state.records.some((record) => record.id === newId)) removeCreatedDeck(destination.destination, snapshot);
        throw error;
      }
      return registry.deck(newId);
    },
    async deleteContent(id) {
      const fresh = requireFresh();
      const record = findRecord(fresh, id);
      const root = ensureCurrentRecordPath(fresh, record);
      const contentSnapshot = captureOwnedTree(root);
      const tombstone = createBackupPath(path.dirname(root), `deck-${id}-deleted`);
      if (lstatOrNull(tombstone)) throw new Error('Deck deletion backup path unexpectedly exists');
      const removed = publicRecord(record);
      state = persistManifest(fresh, (manifest) => {
        const assignments = { ...manifest.folders.assignments };
        delete assignments[id];
        return {
          ...manifest,
          decks: manifest.decks.filter((deck) => deck.id !== id),
          folders: { ...manifest.folders, assignments },
        };
      }, {
        beforeSwap: () => {
          verifyOwnedTree(root, contentSnapshot);
          fs.renameSync(root, tombstone);
        },
        rollbackBeforeSwap: () => {
          if (lstatOrNull(tombstone) && !lstatOrNull(root)) fs.renameSync(tombstone, root);
        },
        afterCommit: () => removeOwnedTree(tombstone, contentSnapshot, { allowBrokenSymlinks: true }),
      });
      return removed;
    },
    folderManifest() {
      return cloneJson(requireFresh().manifest.folders);
    },
    async setFolderManifest(manifest) {
      const folders = validateFolderManifest(manifest);
      state = persistManifest(requireFresh(), (current) => ({ ...current, folders }));
      return registry.folderManifest();
    },
    async typecheckConfig() {
      const current = requireFresh();
      return writeTypecheckConfig(current);
    },
    async reload() {
      return reload();
    },
  };
  Object.defineProperties(registry, {
    manifestPath: { value: initialState.manifestPath, enumerable: true, writable: false, configurable: false },
    localConfigPath: { value: initialState.localConfigPath, enumerable: true, writable: false, configurable: false },
  });
  return registry;
}

function writeTypecheckConfig(state) {
  const entries = state.records.map((record) => record.entry);
  const declarations = [
    path.join(state.hostRoot, 'env.d.ts'),
    path.join(state.hostRoot, 'node_modules', '@open-slide', 'core', 'env.d.ts'),
  ];
  const envDeclaration = declarations.find((candidate) => {
    const stat = lstatOrNull(candidate);
    return stat?.isFile() && !stat.isSymbolicLink();
  });
  if (!envDeclaration) throw new Error('Host env.d.ts declaration file is required for registered-source typechecking');
  const output = path.join(state.hostRoot, 'tsconfig.sources.json');
  const existing = lstatOrNull(output);
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) {
    throw new Error('tsconfig.sources.json must be a regular file');
  }
  const temporary = path.join(state.hostRoot, `.tsconfig-sources-${randomUUID()}.tmp`);
  const config = {
    extends: './tsconfig.json',
    files: [...new Set([...entries, envDeclaration])],
  };
  fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode: 0o644 });
  fs.renameSync(temporary, output);
  return output;
}

export async function loadRegistry(hostRoot = DEFAULT_HOST_ROOT, options = {}) {
  const state = loadState(hostRoot, options);
  const registry = createRegistryObject(state, options);
  return registry;
}

