import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadRegistry } from '../lib/source-registry.mjs';
import { stageRegisteredDecks } from '../lib/sources/staging.mjs';

function fixture({ decks = [{ id: 'deck-one', source: 'local', directory: 'slides/deck-one' }], folders } = {}) {
  const hostRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'open-slide-host-')));
  const sourceRoot = path.join(hostRoot, '..', `${path.basename(hostRoot)}-source`);
  fs.mkdirSync(path.join(sourceRoot, 'slides', 'deck-one', 'assets'), { recursive: true });
  fs.mkdirSync(path.join(hostRoot, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(sourceRoot, 'slides', 'deck-one', 'index.tsx'), Buffer.from([0x69, 0x6e, 0x64, 0x65, 0x78, 0x00, 0xff]));
  fs.writeFileSync(path.join(sourceRoot, 'slides', 'deck-one', 'assets', 'pixel.bin'), Buffer.from([0x00, 0x80, 0xff, 0x10]));
  fs.mkdirSync(path.join(sourceRoot, 'slides', 'deck-one', 'references', 'subdir'), { recursive: true });
  fs.writeFileSync(path.join(sourceRoot, 'slides', 'deck-one', 'references.txt'), Buffer.from([0x52, 0x01, 0x02]));
  fs.writeFileSync(path.join(sourceRoot, 'slides', 'deck-one', 'references', 'subdir', 'paper.pdf'), Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]));
  fs.writeFileSync(path.join(sourceRoot, 'slides', 'deck-one', 'private-notes.txt'), Buffer.from([0x71, 0x72, 0x73, 0x00]));
  const manifest = {
    version: 1,
    sources: { local: { origin: null, revision: null, contentRoot: 'slides' } },
    decks,
    folders: folders ?? { folders: ['Research'], assignments: { 'deck-one': 'Research' } },
  };
  fs.writeFileSync(path.join(hostRoot, 'deck-sources.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(hostRoot, 'deck-sources.local.json'), JSON.stringify({ checkouts: { local: sourceRoot } }));
  return {
    hostRoot,
    sourceRoot,
    deckRoot: path.join(sourceRoot, 'slides', 'deck-one'),
    manifest,
    cleanup() {
      fs.rmSync(hostRoot, { recursive: true, force: true });
      fs.rmSync(sourceRoot, { recursive: true, force: true });
    },
  };
}

function addOwner(data, t, id = 'archive') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'open-slide-owner-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const manifestPath = path.join(data.hostRoot, 'deck-sources.json');
  const localPath = path.join(data.hostRoot, 'deck-sources.local.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const local = JSON.parse(fs.readFileSync(localPath, 'utf8'));
  fs.writeFileSync(manifestPath, JSON.stringify({
    ...manifest,
    sources: { ...manifest.sources, [id]: { origin: null, revision: null, contentRoot: 'slides' } },
  }));
  fs.writeFileSync(localPath, JSON.stringify({ ...local, checkouts: { ...local.checkouts, [id]: root } }));
  return root;
}

test('duplicate creates an independent whole-deck copy and preserves original bytes', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const registry = await loadRegistry(data.hostRoot);
  const originals = {
    entry: fs.readFileSync(path.join(data.deckRoot, 'index.tsx')),
    asset: fs.readFileSync(path.join(data.deckRoot, 'assets', 'pixel.bin')),
    reference: fs.readFileSync(path.join(data.deckRoot, 'references', 'subdir', 'paper.pdf')),
    document: fs.readFileSync(path.join(data.deckRoot, 'private-notes.txt')),
  };

  const duplicate = await registry.duplicate('deck-one', { newId: 'deck-copy', source: 'local' });
  const duplicateRoot = path.join(data.sourceRoot, duplicate.directory);
  const duplicateFiles = {
    entry: path.join(duplicateRoot, 'index.tsx'),
    asset: path.join(duplicateRoot, 'assets', 'pixel.bin'),
    reference: path.join(duplicateRoot, 'references', 'subdir', 'paper.pdf'),
    document: path.join(duplicateRoot, 'private-notes.txt'),
  };
  for (const file of Object.values(duplicateFiles)) {
    assert.equal(fs.lstatSync(file).isSymbolicLink(), false);
  }
  assert.deepEqual(fs.readFileSync(duplicateFiles.reference), originals.reference);
  assert.deepEqual(fs.readFileSync(duplicateFiles.document), originals.document);

  fs.writeFileSync(duplicateFiles.entry, Buffer.from([0x00, 0x44]));
  fs.writeFileSync(duplicateFiles.asset, Buffer.from([0xff, 0x55]));
  fs.writeFileSync(duplicateFiles.reference, Buffer.from([0x99]));
  fs.writeFileSync(duplicateFiles.document, Buffer.from([0x98]));
  assert.deepEqual(fs.readFileSync(path.join(data.deckRoot, 'index.tsx')), originals.entry);
  assert.deepEqual(fs.readFileSync(path.join(data.deckRoot, 'assets', 'pixel.bin')), originals.asset);
  assert.deepEqual(fs.readFileSync(path.join(data.deckRoot, 'references', 'subdir', 'paper.pdf')), originals.reference);
  assert.deepEqual(fs.readFileSync(path.join(data.deckRoot, 'private-notes.txt')), originals.document);
});

test('default duplicate IDs skip registered and physically occupied names', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const registeredRoot = path.join(data.sourceRoot, 'slides', 'deck-one-copy');
  const unregisteredRoot = path.join(data.sourceRoot, 'slides', 'deck-one-copy-2');
  fs.mkdirSync(registeredRoot, { recursive: true });
  fs.mkdirSync(unregisteredRoot, { recursive: true });
  fs.writeFileSync(path.join(registeredRoot, 'index.tsx'), Buffer.from([0x31]));
  const unregisteredEntry = path.join(unregisteredRoot, 'index.tsx');
  const unregisteredBytes = Buffer.from([0x32, 0x33]);
  fs.writeFileSync(unregisteredEntry, unregisteredBytes);
  const manifestPath = path.join(data.hostRoot, 'deck-sources.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.decks.push({ id: 'deck-one-copy', source: 'local', directory: 'slides/deck-one-copy' });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const registry = await loadRegistry(data.hostRoot);

  await assert.rejects(
    registry.duplicate('deck-one', { newId: 'deck-one-copy', source: 'local' }),
    /already registered/,
  );
  await assert.rejects(
    registry.duplicate('deck-one', { newId: 'deck-one-copy-2', source: 'local' }),
    /destination.*already exists/,
  );
  const first = await registry.duplicate('deck-one');
  const second = await registry.duplicate('deck-one');

  assert.equal(first.id, 'deck-one-copy-3');
  assert.equal(second.id, 'deck-one-copy-4');
  assert.deepEqual(fs.readFileSync(unregisteredEntry), unregisteredBytes);
});

test('registry rejects entry symlinks that escape the registered deck root', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const outside = path.join(data.hostRoot, 'outside.tsx');
  fs.writeFileSync(outside, 'outside');
  fs.unlinkSync(path.join(data.deckRoot, 'index.tsx'));
  fs.symlinkSync(outside, path.join(data.deckRoot, 'index.tsx'));

  await assert.rejects(loadRegistry(data.hostRoot), /must stay within its owning root/);
});

test('duplicate rejects an escaping symlink before publishing a partial deck copy', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const registry = await loadRegistry(data.hostRoot);
  const outside = path.join(data.hostRoot, 'outside.pdf');
  const escape = path.join(data.deckRoot, 'references', 'subdir', 'escape.pdf');
  fs.writeFileSync(outside, Buffer.from([0x01]));
  fs.symlinkSync(outside, escape);

  await assert.rejects(
    registry.duplicate('deck-one', { newId: 'rejected-copy', source: 'local' }),
    /must stay within its owning root/,
  );
  const slidesRoot = path.join(data.sourceRoot, 'slides');
  assert.equal(fs.existsSync(path.join(slidesRoot, 'rejected-copy')), false);
  assert.equal(fs.readdirSync(slidesRoot).some((name) => name.startsWith('.deck-rejected-copy-')), false);
  const manifest = JSON.parse(fs.readFileSync(path.join(data.hostRoot, 'deck-sources.json'), 'utf8'));
  assert.deepEqual(manifest.decks.map((deck) => deck.id), ['deck-one']);
});

test('unregister preserves source content and folder assignments through mount regeneration', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const registry = await loadRegistry(data.hostRoot);
  await registry.mount();
  await registry.setFolderManifest({ folders: ['Research', 'Archive'], assignments: { 'deck-one': 'Archive' } });
  await registry.mount();
  const removed = await registry.unregister('deck-one');

  assert.equal(removed.id, 'deck-one');
  assert.equal(fs.existsSync(path.join(data.deckRoot, 'index.tsx')), true);
  await registry.mount();
  const stored = JSON.parse(fs.readFileSync(path.join(data.hostRoot, 'deck-sources.json'), 'utf8'));
  const generated = JSON.parse(fs.readFileSync(path.join(data.hostRoot, 'slides', '.folders.json'), 'utf8'));
  assert.deepEqual(stored.folders, { folders: ['Research', 'Archive'], assignments: { 'deck-one': 'Archive' } });
  assert.deepEqual(generated, stored.folders);
  assert.equal(fs.readdirSync(path.join(data.hostRoot, 'slides')).includes('deck-one'), false);
});

test('registry rejects two logical IDs that resolve to the same physical deck', async (t) => {
  const data = fixture({
    decks: [
      { id: 'deck-one', source: 'local', directory: 'slides/deck-one' },
      { id: 'deck-two', source: 'local', directory: 'slides/deck-one' },
    ],
  });
  t.after(data.cleanup);

  await assert.rejects(loadRegistry(data.hostRoot), /ambiguous physical ownership/);
});

test('canonical and mounted paths, including HMR queries, map back to the deck ID', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const registry = await loadRegistry(data.hostRoot);
  await registry.mount();
  const canonicalEntry = path.join(data.deckRoot, 'index.tsx');
  const mountedEntry = path.join(data.hostRoot, 'slides', 'deck-one', 'index.tsx');

  assert.equal(registry.idForPath(canonicalEntry), 'deck-one');
  assert.equal(registry.idForPath(`${mountedEntry}?t=1720000000000`), 'deck-one');
  assert.equal(registry.idForPath(path.join(data.hostRoot, 'assets', 'unrelated.png')), null);
});

test('reverse lookup keeps ownership for removed assets but rejects unrelated and staged paths', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const registry = await loadRegistry(data.hostRoot);
  await registry.mount();
  const sourceAsset = path.join(data.deckRoot, 'assets', 'pixel.bin');
  const mountedAsset = path.join(data.hostRoot, 'slides', 'deck-one', 'assets', 'pixel.bin');

  fs.unlinkSync(sourceAsset);
  assert.equal(registry.idForPath(sourceAsset), 'deck-one');
  assert.equal(registry.idForPath(mountedAsset), 'deck-one');
  fs.rmdirSync(path.join(data.deckRoot, 'assets'));
  assert.equal(registry.idForPath(sourceAsset), 'deck-one');
  assert.equal(registry.idForPath(mountedAsset), 'deck-one');

  const unregistered = path.join(data.sourceRoot, 'slides', 'unregistered', 'index.tsx');
  fs.mkdirSync(path.dirname(unregistered), { recursive: true });
  fs.writeFileSync(unregistered, Buffer.from([0x01]));
  const outside = path.join(data.hostRoot, 'outside.tsx');
  fs.writeFileSync(outside, Buffer.from([0x02]));
  assert.equal(registry.idForPath(unregistered), null);
  assert.equal(registry.idForPath(outside), null);

  stageRegisteredDecks(data.hostRoot, registry);
  assert.equal(registry.idForPath(path.join(data.hostRoot, 'slides', 'deck-one', 'index.tsx')), null);
  const stagedRegistry = await loadRegistry(data.hostRoot, { mode: 'staged' });
  assert.equal(stagedRegistry.idForPath(path.join(data.hostRoot, 'slides', 'deck-one', 'index.tsx')), 'deck-one');
});

test('staging writes real entry and asset files without copying references', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const registry = await loadRegistry(data.hostRoot);

  stageRegisteredDecks(data.hostRoot, registry);

  const stagedRoot = path.join(data.hostRoot, 'slides', 'deck-one');
  assert.equal(fs.lstatSync(stagedRoot).isSymbolicLink(), false);
  assert.equal(fs.lstatSync(path.join(stagedRoot, 'index.tsx')).isSymbolicLink(), false);
  assert.equal(fs.existsSync(path.join(stagedRoot, 'references.txt')), false);
  assert.equal(fs.existsSync(path.join(stagedRoot, 'references', 'subdir', 'paper.pdf')), false);
  assert.equal(fs.existsSync(path.join(stagedRoot, 'private-notes.txt')), false);
  assert.deepEqual(
    fs.readFileSync(path.join(stagedRoot, 'assets', 'pixel.bin')),
    Buffer.from([0x00, 0x80, 0xff, 0x10]),
  );
});

test('asset-copy failure removes only the owned stage temp and preserves existing mounts', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const registry = await loadRegistry(data.hostRoot);
  await registry.mount();
  const slidesRoot = path.join(data.hostRoot, 'slides');
  const mountPath = path.join(slidesRoot, 'deck-one');
  const originalMount = fs.readlinkSync(mountPath);
  const originalFolders = fs.readFileSync(path.join(slidesRoot, '.folders.json'));
  const originalManifest = fs.readFileSync(path.join(data.hostRoot, 'deck-sources.json'));
  const originalSlidesEntries = fs.readdirSync(slidesRoot).sort();
  const originalAssetBytes = fs.readFileSync(path.join(data.deckRoot, 'assets', 'pixel.bin'));
  const originalSourceEntries = fs.readdirSync(path.join(data.sourceRoot, 'slides')).sort();
  const assetPath = fs.realpathSync.native(path.join(data.deckRoot, 'assets', 'pixel.bin'));
  const readFileSync = fs.readFileSync;
  fs.readFileSync = function (file, ...options) {
    if (typeof file === 'string' && path.resolve(file) === assetPath) {
      throw new Error('injected asset read failure');
    }
    return Reflect.apply(readFileSync, fs, [file, ...options]);
  };
  try {
    assert.throws(() => stageRegisteredDecks(data.hostRoot, registry), /injected asset read failure/);
  } finally {
    fs.readFileSync = readFileSync;
  }

  assert.equal(fs.readlinkSync(mountPath), originalMount);
  assert.deepEqual(fs.readFileSync(path.join(slidesRoot, '.folders.json')), originalFolders);
  assert.deepEqual(fs.readFileSync(path.join(data.hostRoot, 'deck-sources.json')), originalManifest);
  assert.deepEqual(fs.readdirSync(path.join(data.sourceRoot, 'slides')).sort(), originalSourceEntries);
  assert.deepEqual(fs.readdirSync(slidesRoot).sort(), originalSlidesEntries);
  assert.deepEqual(fs.readFileSync(path.join(data.deckRoot, 'assets', 'pixel.bin')), originalAssetBytes);
  assert.equal(fs.readdirSync(data.hostRoot).some((name) => name.startsWith('.slides-stage-')), false);
});
test('registry rejects source content roots that escape the checkout', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const manifest = { ...data.manifest, sources: { local: { ...data.manifest.sources.local, contentRoot: '../outside' } } };
  fs.writeFileSync(path.join(data.hostRoot, 'deck-sources.json'), JSON.stringify(manifest));

  await assert.rejects(loadRegistry(data.hostRoot), /must not contain empty, dot, or parent path segments/);
});

test('registry rejects deck asset symlinks that escape the registered root', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const outside = path.join(data.hostRoot, 'outside.bin');
  fs.writeFileSync(outside, Buffer.from([0x42]));
  fs.symlinkSync(outside, path.join(data.deckRoot, 'assets', 'outside.bin'));

  await assert.rejects(loadRegistry(data.hostRoot), /must stay within its owning root/);
});

test('deleteContent explicitly removes registered source content and its folder assignment', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const registry = await loadRegistry(data.hostRoot);
  await registry.mount();

  await registry.deleteContent('deck-one');

  assert.equal(fs.existsSync(data.deckRoot), false);
  assert.equal(registry.deck('deck-one'), null);
  const manifest = JSON.parse(fs.readFileSync(path.join(data.hostRoot, 'deck-sources.json'), 'utf8'));
  const generated = JSON.parse(fs.readFileSync(path.join(data.hostRoot, 'slides', '.folders.json'), 'utf8'));
  assert.deepEqual(manifest.decks, []);
  assert.deepEqual(manifest.folders.assignments, {});
  assert.deepEqual(generated, manifest.folders);
});

test('asset mapping returns validated lexical destinations for new assets', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const registry = await loadRegistry(data.hostRoot);

  const deckDestination = path.join(data.deckRoot, 'assets', 'new', 'upload.bin');
  const globalDestination = path.join(data.hostRoot, 'assets', 'new', 'logo.png');
  assert.equal(registry.assetFile('deck-one', 'new/upload.bin'), deckDestination);
  assert.equal(registry.assetFile('@global', 'new/logo.png'), globalDestination);

  fs.rmSync(path.join(data.deckRoot, 'assets'), { recursive: true, force: true });
  const assetsDirectory = path.join(data.deckRoot, 'assets');
  assert.equal(registry.assetsDir('deck-one'), assetsDirectory);
  const createdAsset = registry.assetFile('deck-one', 'nested/upload.bin');
  assert.equal(createdAsset, path.join(assetsDirectory, 'nested', 'upload.bin'));
  fs.mkdirSync(path.dirname(createdAsset), { recursive: true });
  fs.writeFileSync(createdAsset, Buffer.from([0x15]));
  assert.equal(registry.deck('deck-one').assetsRoot, fs.realpathSync(assetsDirectory));
});

test('mount refuses real slide directories without a valid staging ownership stamp', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const registry = await loadRegistry(data.hostRoot);
  const stagedRoot = path.join(data.hostRoot, 'slides', 'deck-one');
  fs.mkdirSync(path.join(stagedRoot, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(stagedRoot, 'index.tsx'), Buffer.from([0x01]));

  await assert.rejects(registry.mount(), /ownership stamp/);
  assert.equal(fs.lstatSync(stagedRoot).isDirectory(), true);
});

test('stamped staged trees restore to mounts only while their files match the stamp', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const registry = await loadRegistry(data.hostRoot);

  stageRegisteredDecks(data.hostRoot, registry);
  const stagedRegistry = await loadRegistry(data.hostRoot, { mode: 'staged' });
  assert.equal(stagedRegistry.entry('deck-one'), path.join(data.hostRoot, 'slides', 'deck-one', 'index.tsx'));
  await registry.mount();
  assert.equal(fs.lstatSync(path.join(data.hostRoot, 'slides', 'deck-one')).isSymbolicLink(), true);

  stageRegisteredDecks(data.hostRoot, registry);
  const stagedRoot = path.join(data.hostRoot, 'slides', 'deck-one');
  fs.writeFileSync(path.join(stagedRoot, 'assets', 'pixel.bin'), Buffer.from([0x77]));
  await assert.rejects(registry.mount(), /ownership stamp does not match registered content/);
  assert.equal(fs.lstatSync(stagedRoot).isSymbolicLink(), false);
});

test('source checkouts cannot overlap the generated host slides tree', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const hostSlides = path.join(data.hostRoot, 'slides');
  const deckRoot = path.join(hostSlides, 'slides', 'deck-one');
  fs.mkdirSync(path.join(deckRoot, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(deckRoot, 'index.tsx'), Buffer.from([0x01]));
  fs.writeFileSync(
    path.join(data.hostRoot, 'deck-sources.local.json'),
    JSON.stringify({ checkouts: { local: hostSlides } }),
  );

  await assert.rejects(loadRegistry(data.hostRoot), /must not overlap the generated host slides tree/);
});

test('global asset mapping preserves leaf symlink pathname semantics', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const target = path.join(data.hostRoot, 'design-system', 'logo.png');
  const alias = path.join(data.hostRoot, 'assets', 'logo.png');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, Buffer.from([0x22]));
  fs.symlinkSync(target, alias);
  const registry = await loadRegistry(data.hostRoot);

  assert.equal(registry.assetFile('@global', 'logo.png'), alias);
  fs.unlinkSync(registry.assetFile('@global', 'logo.png'));
  assert.equal(fs.existsSync(target), true);
});

test('physical path aliases resolve to the same registered owner', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const alias = path.join(data.hostRoot, 'checkout-link');
  fs.symlinkSync(data.sourceRoot, alias, 'dir');
  const registry = await loadRegistry(data.hostRoot);

  assert.equal(registry.idForPath(path.join(alias, 'slides', 'deck-one', 'index.tsx')), 'deck-one');
  assert.equal(registry.idForPath(`${path.join(alias, 'slides', 'deck-one', 'index.tsx')}?t=123`), 'deck-one');
});

test('staging accepts its canonical host alias and rejects another host', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const alias = path.join(data.hostRoot, 'host-link');
  fs.symlinkSync(data.hostRoot, alias, 'dir');
  const registry = await loadRegistry(data.hostRoot);
  stageRegisteredDecks(alias, registry);
  assert.deepEqual(
    fs.readFileSync(path.join(data.hostRoot, 'slides', 'deck-one', 'index.tsx')),
    fs.readFileSync(path.join(data.deckRoot, 'index.tsx')),
  );
  assert.throws(() => stageRegisteredDecks(data.sourceRoot, registry), /must use its registry host/);
});

test('creation and cross-owner duplication honor the explicitly selected destination', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const destinationRoot = addOwner(data, t);
  const original = fs.readFileSync(path.join(data.deckRoot, 'index.tsx'));
  const registry = await loadRegistry(data.hostRoot);

  const created = await registry.create({ id: 'new-deck', source: 'archive', title: 'An independent deck' });
  assert.equal(created.sourceRoot, destinationRoot);
  assert.equal(created.root, path.join(destinationRoot, 'slides', 'new-deck'));
  assert.equal(fs.existsSync(path.join(data.sourceRoot, 'slides', 'new-deck')), false);
  const copied = await registry.duplicate('deck-one', { newId: 'archived-deck', source: 'archive' });
  assert.equal(copied.sourceRoot, destinationRoot);
  assert.equal(copied.root, path.join(destinationRoot, 'slides', 'archived-deck'));
  assert.deepEqual(fs.readFileSync(copied.entry), original);
  assert.deepEqual(fs.readFileSync(path.join(data.deckRoot, 'index.tsx')), original);
});

test('registration preserves logical IDs independently of physical folder names', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const ownerRoot = addOwner(data, t);
  const physical = path.join(ownerRoot, 'slides', 'different-folder-name');
  fs.mkdirSync(physical, { recursive: true });
  fs.writeFileSync(path.join(physical, 'index.tsx'), 'export default [() => null];');
  const registry = await loadRegistry(data.hostRoot);

  await registry.register({ id: 'logical-deck', source: 'archive', directory: 'slides/different-folder-name' });
  assert.equal(registry.entry('logical-deck'), path.join(physical, 'index.tsx'));
  assert.equal(registry.idForPath(path.join(physical, 'index.tsx')), 'logical-deck');
  assert.equal(fs.realpathSync(path.join(data.hostRoot, 'slides', 'logical-deck')), physical);
  assert.equal(registry.deck('different-folder-name'), null);
});

test('unknown prototype-named owners cannot create content or change mounts', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const registry = await loadRegistry(data.hostRoot);
  await registry.mount();
  const manifest = fs.readFileSync(path.join(data.hostRoot, 'deck-sources.json'));

  await assert.rejects(registry.create({ id: 'not-created', source: 'constructor', title: 'Rejected' }), /Unknown source/);
  assert.deepEqual(fs.readFileSync(path.join(data.hostRoot, 'deck-sources.json')), manifest);
  assert.equal(fs.existsSync(path.join(data.sourceRoot, 'slides', 'not-created')), false);
  assert.equal(fs.realpathSync(path.join(data.hostRoot, 'slides', 'deck-one')), data.deckRoot);
});

test('failed deletion publication restores source content, registration, and the original mount', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const registry = await loadRegistry(data.hostRoot);
  await registry.mount();
  const manifestPath = path.join(data.hostRoot, 'deck-sources.json');
  const manifest = fs.readFileSync(manifestPath);
  const entry = fs.readFileSync(path.join(data.deckRoot, 'index.tsx'));
  const reference = fs.readFileSync(path.join(data.deckRoot, 'references/subdir/paper.pdf'));
  const rename = fs.renameSync;
  let failed = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!failed && to === manifestPath && from.endsWith('.tmp')) {
      failed = true;
      throw Object.assign(new Error('Publication failed'), { code: 'EIO' });
    }
    return rename(from, to);
  });

  await assert.rejects(registry.deleteContent('deck-one'));
  assert.equal(failed, true);
  assert.deepEqual(fs.readFileSync(manifestPath), manifest);
  assert.deepEqual(fs.readFileSync(path.join(data.deckRoot, 'index.tsx')), entry);
  assert.deepEqual(fs.readFileSync(path.join(data.deckRoot, 'references/subdir/paper.pdf')), reference);
  assert.equal(fs.realpathSync(path.join(data.hostRoot, 'slides/deck-one')), data.deckRoot);
  assert.deepEqual(fs.readdirSync(path.join(data.sourceRoot, 'slides')), ['deck-one']);
  assert.equal(registry.entry('deck-one'), path.join(data.deckRoot, 'index.tsx'));
});
