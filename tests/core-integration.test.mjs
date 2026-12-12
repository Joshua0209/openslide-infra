import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createViteConfig } from '@open-slide/core/vite';

const hostInstallation = fileURLToPath(new URL('../', import.meta.url));
const coreRequire = createRequire(import.meta.resolve('@open-slide/core/vite'));
const { build, createServer, transformWithOxc } = await import(pathToFileURL(coreRequire.resolve('vite')).href);
const { parse } = coreRequire('@babel/parser');
const { traverseFast } = coreRequire('@babel/types');
const SOURCE = `import logo from '@assets/only-external.svg';
const Artwork = ({ src }: { src: string }) => <svg><image href={src} /></svg>;
const Page = () => <div><h1>External fixture</h1><Artwork src={logo} /></div>;
export const notes = ['Before editing'];
export const meta = { title: 'External fixture' };
export default [Page];
`;

async function writeJson(file, value) {
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function prepareFiles(root, { sourceMode = 'local', agent = false, dialogFixture = false, sourceDirectory = 'external' } = {}) {
  const host = path.join(root, 'host');
  const source = path.join(root, 'source');
  const directory = `slides/${sourceDirectory}`;
  const deck = path.join(source, directory);
  await mkdir(path.join(deck, 'assets'), { recursive: true });
  await mkdir(path.join(host, 'node_modules/@open-slide'), { recursive: true });
  await mkdir(path.join(host, 'assets'), { recursive: true });
  await mkdir(path.join(host, 'themes'), { recursive: true });
  await writeJson(path.join(host, 'package.json'), { private: true, type: 'module' });
  for (const name of ['react', 'react-dom', 'react-router-dom', '@open-slide/core']) {
    await symlink(path.join(hostInstallation, 'node_modules', name), path.join(host, 'node_modules', name), 'dir');
  }
  await writeFile(path.join(host, 'assets/only-external.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>');
  const entry = path.join(deck, 'index.tsx');
  await writeFile(entry, SOURCE);
  await writeJson(path.join(host, 'deck-sources.json'), {
    version: 1,
    sources: { fixture: { origin: null, revision: '1'.repeat(40), contentRoot: 'slides' } },
    decks: [{ id: 'external', source: 'fixture', directory }],
    folders: { folders: [], assignments: {} },
  });
  await writeJson(path.join(host, 'deck-sources.local.json'), { checkouts: { fixture: source } });
  const registryUrl = pathToFileURL(path.join(hostInstallation, 'lib/source-registry.mjs')).href;
  const agentUrl = pathToFileURL(path.join(hostInstallation, 'lib/agent/adapter.mjs')).href;
  await writeFile(path.join(host, 'open-slide.sources.mjs'), [
    `import { loadRegistry } from ${JSON.stringify(registryUrl)};`,
    `const sources = await loadRegistry(${JSON.stringify(host)}, { mode: ${JSON.stringify(sourceMode)} });`,
    'export default sources;',
    ...(agent ? [
      `import { createHostAgent } from ${JSON.stringify(agentUrl)};`,
      `const hostAgent = createHostAgent(${JSON.stringify(host)}, sources);`,
      ...(dialogFixture ? [
        'export const requestController = new AbortController();',
        'let resolveTurn;',
        'const turnFinished = new Promise((resolve) => { resolveTurn = resolve; });',
        'export const finishTurn = () => resolveTurn();',
        `export const agent = { ...hostAgent, providers: { omp: { ...hostAgent.providers.omp, async run(opts) {
          await opts.askUser([{ header: 'Fixture', question: 'Choose an option', options: [{label:'Alpha'}, {label:'Beta'}], multiSelect: false }], requestController.signal);
          await turnFinished;
        } } } };`,
      ] : ['export const agent = hostAgent;']),
    ] : []),
  ].join('\n'));
  const { loadRegistry } = await import(registryUrl);
  const registry = await loadRegistry(host);
  if (sourceMode === 'staged') {
    const { stageRegisteredDecks } = await import('../lib/sources/staging.mjs');
    await stageRegisteredDecks(host, registry);
  } else {
    await registry.mount();
  }
  return { host, source, deck, entry };
}

async function fixture(t, { agent = false, enabled = true, dialogFixture = false, sourceDirectory } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'openslide-runtime-')));
  let server;
  t.after(async () => {
    await server?.close();
    await rm(root, { recursive: true, force: true });
  });
  const files = await prepareFiles(root, { agent, dialogFixture, sourceDirectory });
  const config = await createViteConfig({ userCwd: files.host, config: { slidesDir: 'slides', agent: { enabled } }, mode: 'serve' });
  server = await createServer({
    ...config,
    cacheDir: path.join(files.host, 'node_modules/.vite'),
    logLevel: 'error',
    server: { ...config.server, host: '127.0.0.1', port: 0, strictPort: true },
  });
  await server.listen();
  const initialPort = server.httpServer.address().port;
  return {
    ...files,
    root,
    loadRegistryModule: () => server.ssrLoadModule('virtual:open-slide/slides'),
    get hmrUrl() {
      return new URL(`/?token=${server.config.webSocketToken}`, this.url);
    },
    markHmrStream: () => server.ws.send('fixture:stream-end'),
    get url() {
      const address = server.httpServer?.address();
      return `http://127.0.0.1:${address?.port ?? initialPort}`;
    },
    stop: async () => {
      await server?.close();
      server = undefined;
    },
  };
}

function noteValues(source) {
  const ast = parse(source, { sourceType: 'module', plugins: ['typescript', 'jsx'] });
  const declaration = ast.program.body.find((node) => node.type === 'ExportNamedDeclaration'
    && node.declaration?.type === 'VariableDeclaration'
    && node.declaration.declarations.some((item) => item.id.name === 'notes'));
  return declaration.declaration.declarations.find((item) => item.id.name === 'notes').init.elements.map((item) => item.value);
}

function headingElement(source) {
  const ast = parse(source, { sourceType: 'module', plugins: ['typescript', 'jsx'] });
  let heading;
  traverseFast(ast, (node) => {
    if (!heading && node.type === 'JSXElement' && node.openingElement.name.name === 'h1') heading = node;
  });
  return heading;
}

function headingText(source) {
  return headingElement(source).children.map((node) =>
    node.type === 'JSXText' ? node.value : node.expression?.type === 'StringLiteral' ? node.expression.value : '',
  ).join('');
}

async function mutate(url, pathname, method, body) {
  return fetch(`${url}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json', origin: url },
    body: JSON.stringify(body),
  });
}

async function waitForStatus(f, pathname, expectedStatus) {
  const deadline = Date.now() + 10_000;
  let lastResult;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${f.url}${pathname}`);
      lastResult = response.status;
      await response.arrayBuffer();
      if (response.status === expectedStatus) return;
    } catch (error) {
      lastResult = error.message;
    }
    await setTimeout(30);
  }
  assert.fail(`Expected HTTP ${expectedStatus} for ${pathname}; last result: ${lastResult}`);
}

test('production loading dispatches staged entries by their registered deck IDs', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'openslide-build-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = await prepareFiles(root, { sourceMode: 'staged' });
  const entry = path.join(f.host, 'staged-loader.mjs');
  await writeFile(entry, "export { slideIds, loadSlide } from 'virtual:open-slide/slides';\n");
  const config = await createViteConfig({ userCwd: f.host, config: { slidesDir: 'slides' }, mode: 'build' });
  const output = path.join(f.host, 'compiled');
  await build({
    ...config,
    cacheDir: path.join(f.host, 'node_modules/.vite'),
    logLevel: 'error',
    build: {
      ...config.build,
      ssr: entry,
      outDir: output,
      emptyOutDir: true,
      minify: false,
      rolldownOptions: { output: { entryFileNames: 'loader.mjs', chunkFileNames: '[name]-[hash].mjs' } },
    },
  });
  const module = await import(pathToFileURL(path.join(output, 'loader.mjs')).href);
  assert.deepEqual(module.slideIds, ['external']);
  assert.equal((await module.loadSlide('external')).meta.title, 'External fixture');
  await assert.rejects(module.loadSlide('unregistered'), /Slide not found: unregistered/);
});

test('compiler diagnostics match the canonical directory when the registered ID differs', async (t) => {
  const f = await fixture(t, { sourceDirectory: 'source-name' });
  const { slideSourceDirs } = await f.loadRegistryModule();
  const matcherSource = fileURLToPath(new URL('../src/app/lib/slide-errors.ts', import.meta.resolve('@open-slide/core')));
  const { code } = await transformWithOxc(await readFile(matcherSource, 'utf8'), matcherSource);
  const matcher = path.join(f.host, 'diagnostic-matcher.mjs');
  await writeFile(matcher, code);
  const { isDeckError } = await import(pathToFileURL(matcher).href);
  const directory = slideSourceDirs?.get('external') ?? 'slides/external';
  assert.equal(isDeckError({ id: f.entry }, directory), true);
  assert.equal(isDeckError({ id: path.join(f.source, 'slides/source-name-other/index.tsx') }, directory), false);
});

test('blank creation cannot bypass the registered source owner workflow', async (t) => {
  const f = await fixture(t);
  const before = await readFile(path.join(f.host, 'deck-sources.json'));
  const response = await mutate(f.url, '/__slides', 'POST', {});
  assert.equal(response.status, 409, await response.text());
  assert.deepEqual(await readFile(path.join(f.host, 'deck-sources.json')), before);
  await assert.rejects(lstat(path.join(f.host, 'slides/untitled')), { code: 'ENOENT' });
  assert.equal((await lstat(path.join(f.host, 'slides/external'))).isSymbolicLink(), true);
});

test('the editor cannot replace the host-managed patched runtime', async (t) => {
  const f = await fixture(t);
  const before = await readFile(path.join(f.host, 'package.json'));
  const check = await fetch(`${f.url}/__update-check`).then((response) => response.json());
  assert.equal(check.outdated, false);
  assert.equal(check.latest, null);
  const update = await mutate(f.url, '/__update-package', 'POST', {});
  assert.equal(update.status, 409, await update.text());
  assert.deepEqual(await readFile(path.join(f.host, 'package.json')), before);
});

test('browser restart flushes newly created agent sessions before exiting', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'openslide-restart-')));
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit', { signal: AbortSignal.timeout(3_000) });
      child.kill();
      await stopped;
    }
    await rm(root, { recursive: true, force: true });
  });
  const { host } = await prepareFiles(root, { agent: true });
  child = fork(path.join(host, 'node_modules/@open-slide/core/bin.js'), [
    'dev', '--no-skills-check', '--host', '127.0.0.1', '--port', '0',
  ], {
    cwd: host,
    env: { ...process.env, OPEN_SLIDE_DEV_SUPERVISED: '1' },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const timeout = AbortSignal.timeout(6_000);
  const [ready] = await once(child, 'message', { signal: timeout });
  assert.equal(ready.type, 'open-slide:listening');
  const url = `http://127.0.0.1:${ready.port}`;
  const created = await mutate(url, '/__agent/sessions', 'POST', { provider: 'omp', slideId: 'external' });
  const body = await created.text();
  assert.equal(created.status, 200, body);
  const { id } = JSON.parse(body);
  const [exit, restarting] = await Promise.all([
    once(child, 'exit', { signal: timeout }),
    mutate(url, '/__restart-server', 'POST', {}),
  ]);
  assert.equal(restarting.status, 200, await restarting.text());
  assert.deepEqual(exit, [52, null]);
  const stored = JSON.parse(await readFile(path.join(host, 'node_modules/.open-slide/agent-sessions.json'), 'utf8'));
  assert.ok(stored.sessions.some((session) => session.id === id && session.slideId === 'external'));
});

test('registered-source hosts cannot install or run the single-workspace agent', async (t) => {
  const f = await fixture(t);
  const before = await readFile(path.join(f.host, 'package.json'));
  const status = await fetch(`${f.url}/__agent/status`).then((response) => response.json());
  assert.equal(status.enabled, false);
  const install = await mutate(f.url, '/__agent/install', 'POST', { provider: 'codex' });
  assert.equal(install.status, 404, await install.text());
  const session = await mutate(f.url, '/__agent/sessions', 'POST', { provider: 'codex' });
  assert.equal(session.status, 404, await session.text());
  assert.deepEqual(await readFile(path.join(f.host, 'package.json')), before);
  await f.stop();
  await assert.rejects(lstat(path.join(f.host, 'node_modules/.open-slide/agent-sessions.json')), { code: 'ENOENT' });
});

test('OMP source hosts reject SDK installs, unknown providers, unregistered decks, and cross-origin mutations', async (t) => {
  const f = await fixture(t, { agent: true });
  const before = await readFile(path.join(f.host, 'package.json'));
  const install = await mutate(f.url, '/__agent/install', 'POST', { provider: 'codex' });
  assert.equal(install.status, 409, await install.text());
  const unsupported = await mutate(f.url, '/__agent/sessions', 'POST', { provider: 'codex', slideId: 'external' });
  assert.equal(unsupported.status, 400, await unsupported.text());
  const missing = await mutate(f.url, '/__agent/sessions', 'POST', { provider: 'omp', slideId: 'missing' });
  assert.equal(missing.status, 404, await missing.text());
  const crossOrigin = await fetch(`${f.url}/__agent/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://untrusted.example' },
    body: JSON.stringify({ provider: 'omp', slideId: 'external' }),
  });
  assert.equal(crossOrigin.status, 403, await crossOrigin.text());
  assert.deepEqual(await readFile(path.join(f.host, 'package.json')), before);
  assert.deepEqual((await fetch(`${f.url}/__agent/sessions`).then((r) => r.json())).sessions, []);
});

test('explicitly disabling OMP leaves no agent persistence behind', async (t) => {
  const f = await fixture(t, { agent: true, enabled: false });
  const status = await fetch(`${f.url}/__agent/status`).then((r) => r.json());
  assert.equal(status.enabled, false);
  const response = await mutate(f.url, '/__agent/sessions', 'POST', { provider: 'omp', slideId: 'external' });
  assert.equal(response.status, 404, await response.text());
  await f.stop();
  await assert.rejects(lstat(path.join(f.host, 'node_modules/.open-slide/agent-sessions.json')), { code: 'ENOENT' });
});

test('other localhost origins cannot read agent history or bypass mutation guards with forwarded headers', async (t) => {
  const f = await fixture(t, { agent: true });
  const otherOrigin = 'http://127.0.0.1:1';
  for (const route of ['/status', '/sessions']) {
    const response = await fetch(`${f.url}/__agent${route}`, { headers: { origin: otherOrigin } });
    assert.equal(response.status, 403, await response.text());
  }
  const spoofed = await fetch(`${f.url}/__agent/sessions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: otherOrigin,
      'sec-fetch-site': 'same-site',
      'x-forwarded-host': '127.0.0.1:1',
      'x-forwarded-proto': 'http',
    },
    body: JSON.stringify({ provider: 'omp', slideId: 'external' }),
  });
  assert.equal(spoofed.status, 403, await spoofed.text());
  const direct = await mutate(f.url, '/__agent/sessions', 'POST', { provider: 'omp', slideId: 'external' });
  assert.equal(direct.status, 200, await direct.text());
  const sessions = await fetch(`${f.url}/__agent/sessions`).then((r) => r.json());
  assert.deepEqual(sessions.sessions.map((s) => [s.provider, s.slideId]), [['omp', 'external']]);
});

test('agent events reach only direct same-origin localhost HMR connections', async (t) => {
  const f = await fixture(t, { agent: true });
  const connections = [
    { origin: f.url },
    { origin: 'http://127.0.0.1:1' },
    { origin: f.url, 'x-forwarded-host': new URL(f.url).host },
    {},
  ];
  const streams = await Promise.all(connections.map(async (headers) => {
    const socket = new WebSocket(f.hmrUrl, { protocols: ['vite-hmr'], headers });
    const events = new EventTarget();
    const agentEvents = [];
    t.after(() => socket.close());
    socket.addEventListener('message', (message) => {
      const { event, data } = JSON.parse(message.data);
      if (event === 'open-slide:agent') agentEvents.push(data);
      if (event === 'fixture:stream-end') events.dispatchEvent(new Event('end'));
    });
    await once(socket, 'open', { signal: AbortSignal.timeout(3_000) });
    return { events, agentEvents };
  }));

  const response = await mutate(f.url, '/__agent/sessions', 'POST', { provider: 'omp', slideId: 'external' });
  assert.equal(response.status, 200, await response.text());
  const end = Promise.all(streams.map(({ events }) => once(events, 'end', { signal: AbortSignal.timeout(3_000) })));
  f.markHmrStream();
  await end;
  const [direct, otherOrigin, forwarded, noOrigin] = streams.map(({ agentEvents }) => agentEvents);
  assert.ok(direct.length > 0, 'The editor must receive updates for the new session');
  assert.deepEqual(otherOrigin, []);
  assert.deepEqual(forwarded, []);
  assert.deepEqual(noOrigin, []);
});

test('raw filesystem routes cannot disclose runtime metadata or OMP transcripts', async (t) => {
  const f = await fixture(t, { agent: true });
  const privateRoot = path.join(f.host, 'node_modules/.open-slide');
  await mkdir(path.join(privateRoot, 'omp-sessions/conversation'), { recursive: true });
  for (const name of ['agent-sessions.json', 'agent-sessions.json.tmp', 'omp-sessions/conversation/session.jsonl']) {
    const file = path.join(privateRoot, name);
    await writeFile(file, 'private fixture conversation');
    const response = await fetch(`${f.url}/@fs/${file}?raw`);
    assert.equal(response.status, 403, await response.text());
  }
  for (const name of ['.env.local', '.npmrc', '.yarnrc.yml', 'tls.key']) {
    const file = path.join(f.host, name);
    await writeFile(file, 'private fixture configuration');
    const response = await fetch(`${f.url}/@fs/${file}?raw`);
    assert.equal(response.status, 403, await response.text());
  }
});

test('cancelled native requests stop accepting answers while their turn continues', async (t) => {
  const f = await fixture(t, { agent: true, dialogFixture: true });
  const adapter = await import(pathToFileURL(path.join(f.host, 'open-slide.sources.mjs')).href);
  try {
    const created = await mutate(f.url, '/__agent/sessions', 'POST', { provider: 'omp', slideId: 'external' });
    const session = await created.json();
    const sent = await mutate(f.url, `/__agent/sessions/${session.id}/messages`, 'POST', { text: 'Ask the fixture question', context: { slideId: 'external' } });
    assert.equal(sent.status, 202, await sent.text());
    let current;
    const deadline = Date.now() + 3_000;
    do {
      current = await fetch(`${f.url}/__agent/sessions/${session.id}`).then((r) => r.json());
      if (current.items.some((item) => item.kind === 'question')) break;
      await setTimeout(5);
    } while (Date.now() < deadline);
    const question = current.items.find((item) => item.kind === 'question');
    assert.equal(question?.status, 'pending');
    adapter.requestController.abort();
    const cancelled = await fetch(`${f.url}/__agent/sessions/${session.id}`).then((r) => r.json());
    assert.equal(cancelled.status, 'running');
    assert.equal(cancelled.items.find((item) => item.id === question.id).status, 'cancelled');
    const stale = await mutate(f.url, `/__agent/sessions/${session.id}/respond`, 'POST', { itemId: question.id, answers: { 'Choose an option': 'Beta' } });
    assert.equal(stale.status, 409, await stale.text());
  } finally {
    adapter.finishTurn();
    await new Promise((resolve) => setImmediate(resolve));
  }
});

test('a global asset used by an external SVG helper is attributed and not unused', async (t) => {
  const f = await fixture(t);
  const usages = await fetch(`${f.url}/__assets/@global/only-external.svg/usages`).then((response) => response.json());
  assert.deepEqual(usages.usages, [{ slideId: 'external', count: 1 }]);
  assert.equal(usages.totalCount, 1);
  const listing = await fetch(`${f.url}/__assets/@global`).then((response) => response.json());
  assert.equal(listing.assets.find((asset) => asset.name === 'only-external.svg').unused, false);
});

test('presenter-note edits persist in the owning entry, not an authored host copy', async (t) => {
  const f = await fixture(t);
  const response = await mutate(f.url, '/__notes', 'PUT', { slideId: 'external', index: 0, text: 'After editing' });
  assert.equal(response.status, 200, await response.text());
  assert.deepEqual(noteValues(await readFile(f.entry, 'utf8')), ['After editing']);
  assert.equal((await lstat(path.join(f.host, 'slides/external'))).isSymbolicLink(), true);
});

test('inspector text edits mutate the canonical owning JSX entry', async (t) => {
  const f = await fixture(t);
  const heading = headingElement(await readFile(f.entry, 'utf8'));
  const location = heading.openingElement.loc.start;
  const response = await mutate(f.url, '/__edit', 'POST', {
    slideId: 'external', line: location.line, column: location.column,
    ops: [{ kind: 'set-text', value: 'Edited external heading' }],
  });
  assert.equal(response.status, 200, await response.text());
  assert.equal(headingText(await readFile(f.entry, 'utf8')), 'Edited external heading');
  assert.equal((await lstat(path.join(f.host, 'slides/external'))).isSymbolicLink(), true);
});

test('deck-local uploads and renames persist only in their owning source', async (t) => {
  const f = await fixture(t);
  const original = path.join(f.deck, 'assets/uploaded.svg');
  const renamed = path.join(f.deck, 'assets/renamed.svg');
  const artwork = '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="8"/>';
  const uploaded = await fetch(`${f.url}/__assets/external/uploaded.svg`, {
    method: 'POST', headers: { origin: f.url }, body: artwork,
  });
  assert.equal(uploaded.status, 200, await uploaded.text());
  const response = await mutate(f.url, '/__assets/external/uploaded.svg', 'PATCH', { name: 'renamed.svg' });
  assert.equal(response.status, 200, await response.text());
  assert.equal(await readFile(renamed, 'utf8'), artwork);
  await assert.rejects(readFile(original), { code: 'ENOENT' });
  assert.equal(await fetch(`${f.url}/__assets/external/renamed.svg`).then((result) => result.text()), artwork);
});

test('post-registration asset symlinks cannot write outside their deck', async (t) => {
  const f = await fixture(t);
  const unrelated = path.join(f.root, 'unrelated.svg');
  await writeFile(unrelated, 'Unrelated source content');
  await symlink(unrelated, path.join(f.deck, 'assets/escape.svg'));
  const response = await fetch(`${f.url}/__assets/external/escape.svg?overwrite=1`, {
    method: 'POST', headers: { origin: f.url }, body: 'Unexpected overwrite',
  });
  assert.ok(response.status >= 400 && response.status < 600, 'Unsafe asset uploads must be rejected');
  assert.equal(await readFile(unrelated, 'utf8'), 'Unrelated source content');
  const served = await fetch(`${f.url}/@fs${unrelated}`);
  assert.equal(served.status, 403);
  assert.equal((await served.text()).includes('Unrelated source content'), false);
});

test('ambiguous deletion is rejected and unregistering retains source files', async (t) => {
  const f = await fixture(t);
  const before = await readFile(f.entry);
  const ambiguous = await fetch(`${f.url}/__slides/external`, { method: 'DELETE', headers: { origin: f.url } });
  assert.equal(ambiguous.status, 400);
  assert.deepEqual(await readFile(f.entry), before);
  const removed = await fetch(`${f.url}/__slides/external?mode=unregister`, { method: 'DELETE', headers: { origin: f.url } });
  assert.equal(removed.status, 200);
  assert.deepEqual(await readFile(f.entry), before);
  const manifest = JSON.parse(await readFile(path.join(f.host, 'deck-sources.json'), 'utf8'));
  assert.equal(manifest.decks.some((deck) => deck.id === 'external'), false);
});

test('successive inventory changes expose new decks while unregistering preserves their content', async (t) => {
  const f = await fixture(t);
  const original = await readFile(f.entry);
  const response = await mutate(f.url, '/__slides/external/duplicate', 'POST', { newId: 'external-copy', source: 'fixture' });
  assert.equal(response.status, 200, await response.text());
  const copiedEntry = await realpath(path.join(f.source, 'slides/external-copy/index.tsx'));
  await waitForStatus(f, `/@fs${copiedEntry}`, 200);
  assert.deepEqual(await readFile(f.entry), original);
  const usages = await fetch(`${f.url}/__assets/@global/only-external.svg/usages`).then((result) => result.json());
  assert.deepEqual(new Set(usages.usages.map((usage) => usage.slideId)), new Set(['external', 'external-copy']));
  const beforeRemoval = await readFile(copiedEntry);
  const removed = await fetch(`${f.url}/__slides/external-copy?mode=unregister`, { method: 'DELETE', headers: { origin: f.url } });
  assert.equal(removed.status, 200);
  assert.equal((await fetch(`${f.url}/__assets/external-copy`)).status, 400);
  const repeated = await fetch(`${f.url}/__slides/external-copy?mode=unregister`, { method: 'DELETE', headers: { origin: f.url } });
  assert.equal(repeated.status, 404);
  assert.deepEqual(await readFile(copiedEntry), beforeRemoval);
  assert.equal((await fetch(`${f.url}/@fs${f.entry}`)).status, 200);
  const next = await mutate(f.url, '/__slides/external/duplicate', 'POST', { newId: 'external-next', source: 'fixture' });
  assert.equal(next.status, 200, await next.text());
  const nextEntry = await realpath(path.join(f.source, 'slides/external-next/index.tsx'));
  await waitForStatus(f, `/@fs${nextEntry}`, 200);
});

test('newly created decks have sortable metadata and remain editable and duplicable', async (t) => {
  const f = await fixture(t);
  const { loadRegistry } = await import('../lib/source-registry.mjs');
  const sourceRegistry = await loadRegistry(f.host);
  const beforeCreation = Date.now();
  const created = await sourceRegistry.create({ id: 'created-deck', source: 'fixture', title: 'New "quoted" <deck>' });
  await waitForStatus(f, '/__assets/created-deck', 200);
  await waitForStatus(f, `/@fs${created.entry}`, 200);

  const module = await f.loadRegistryModule();
  assert.ok(module.slideCreatedAt['created-deck'] >= beforeCreation);
  assert.ok(module.slideCreatedAt['created-deck'] <= Date.now());
  const location = headingElement(await readFile(created.entry, 'utf8')).openingElement.loc.start;
  const edited = await mutate(f.url, '/__edit', 'POST', {
    slideId: 'created-deck', line: location.line, column: location.column,
    ops: [{ kind: 'set-text', value: 'Edited created deck' }],
  });
  assert.equal(edited.status, 200, await edited.text());
  assert.equal(headingText(await readFile(created.entry, 'utf8')), 'Edited created deck');
  const original = await readFile(created.entry);
  const duplicated = await mutate(f.url, '/__slides/created-deck/duplicate', 'POST', { newId: 'created-copy', source: 'fixture' });
  assert.equal(duplicated.status, 200, await duplicated.text());
  assert.deepEqual(await readFile(created.entry), original);
  assert.equal((await lstat(path.join(f.source, 'slides/created-copy/index.tsx'))).isFile(), true);
});
