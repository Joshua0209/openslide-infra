import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { prepareAgentTurn } from '../lib/agent/workspace.mjs';
import { loadRegistry } from '../lib/source-registry.mjs';

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'openslide-agent-workspace-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const host = path.join(root, 'host');
  const source = path.join(root, 'source');
  const deck = path.join(source, 'content/canonical-name');
  await mkdir(host);
  await mkdir(deck, { recursive: true });
  await writeFile(path.join(deck, 'index.tsx'), 'export default [];');
  await writeFile(path.join(host, 'deck-sources.json'), JSON.stringify({
    version: 1,
    sources: { owner: { origin: null, revision: null, contentRoot: 'content' } },
    decks: [{ id: 'logical-id', source: 'owner', directory: 'content/canonical-name' }],
    folders: { folders: [], assignments: {} },
  }));
  await writeFile(path.join(host, 'deck-sources.local.json'), JSON.stringify({ checkouts: { owner: source } }));
  return { host, source, deck, registry: await loadRegistry(host) };
}

test('bound conversations cannot silently switch to another deck or create an unowned deck', async (t) => {
  const f = await fixture(t);
  const session = { slideId: 'logical-id' };
  assert.throws(() => prepareAgentTurn(f.host, f.registry, session, { slideId: 'elsewhere' }, 'Edit'), /new conversation/);
  assert.throws(() => prepareAgentTurn(f.host, f.registry, session, { newDeck: true }, 'Create'), /explicit source owner/);
  assert.throws(() => prepareAgentTurn(f.host, f.registry, { slideId: null }, { slideId: '../outside' }, 'Edit'), /Deck ID/);
  assert.throws(() => prepareAgentTurn(f.host, f.registry, { slideId: null }, { slideId: 'missing' }, 'Edit'), /not registered/);
});

test('turn resolution rejects a canonical deck replaced with an escaping symlink', async (t) => {
  const f = await fixture(t);
  await rm(f.deck, { recursive: true });
  const outside = path.join(f.host, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'index.tsx'), 'export default [];');
  await symlink(outside, f.deck, 'dir');
  assert.throws(() => prepareAgentTurn(f.host, f.registry, { slideId: 'logical-id' }, undefined, 'Edit'), /outside|escape|changed|contain|symlink/i);
});

test('a persisted conversation rejects a logical ID re-registered at a different canonical root', async (t) => {
  const f = await fixture(t);
  const original = prepareAgentTurn(f.host, f.registry, { slideId: 'logical-id' }, undefined, 'Edit');
  const replacement = path.join(f.source, 'content/replacement');
  await mkdir(replacement);
  await writeFile(path.join(replacement, 'index.tsx'), 'export default [];');
  const manifestPath = path.join(f.host, 'deck-sources.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await writeFile(manifestPath, JSON.stringify({
    ...manifest,
    decks: [{ id: 'logical-id', source: 'owner', directory: 'content/replacement' }],
  }));
  await f.registry.reload();
  const session = { slideId: 'logical-id', workspaceKey: original.workspaceKey };
  assert.throws(() => prepareAgentTurn(f.host, f.registry, session, undefined, 'Continue'), /different source workspace/);
});
