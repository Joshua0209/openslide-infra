#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRegistry } from '../lib/source-registry.mjs';
import { stageRegisteredDecks } from '../lib/sources/staging.mjs';

const HOST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function fail(message) {
  throw new Error(message);
}

function parseFlags(args, valueFlags, booleanFlags = []) {
  const values = {};
  const positionals = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (valueFlags.includes(argument)) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--')) fail(`${argument} requires a value`);
      if (Object.hasOwn(values, argument)) fail(`${argument} may only be supplied once`);
      values[argument] = value;
      index += 1;
    } else if (booleanFlags.includes(argument)) {
      if (Object.hasOwn(values, argument)) fail(`${argument} may only be supplied once`);
      values[argument] = true;
    } else if (argument.startsWith('--')) {
      fail(`Unknown option ${argument}`);
    } else {
      positionals.push(argument);
    }
  }
  return { values, positionals };
}

function required(values, option) {
  const value = values[option];
  if (!value) fail(`${option} is required`);
  return value;
}

function outputJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function run(argv) {
  const [command, ...args] = argv;
  if (!command) fail('Usage: sources.mjs <list|resolve|mount|register|unregister|create|duplicate|delete|stage|typecheck-config>');

  if (command === 'list') {
    const { values, positionals } = parseFlags(args, [], ['--json']);
    if (positionals.length > 0) fail('list does not accept positional arguments');
    const registry = await loadRegistry(HOST_ROOT, { mode: process.env.OPENSLIDE_SOURCE_MODE ?? 'local' });
    const decks = registry.list();
    if (values['--json']) outputJson(decks);
    else for (const deck of decks) process.stdout.write(`${deck.id}\t${deck.source}\t${deck.root}\n`);
    return;
  }

  if (command === 'resolve') {
    const { values, positionals } = parseFlags(args, [], ['--json']);
    if (positionals.length !== 1) fail('resolve requires exactly one deck ID');
    const registry = await loadRegistry(HOST_ROOT, { mode: process.env.OPENSLIDE_SOURCE_MODE ?? 'local' });
    const deck = registry.deck(positionals[0]);
    if (!deck) fail(`Deck ${positionals[0]} is not registered`);
    outputJson(deck);
    return;
  }

  if (command === 'mount') {
    const { positionals } = parseFlags(args, [], []);
    if (positionals.length > 0) fail('mount does not accept arguments');
    const registry = await loadRegistry(HOST_ROOT, { mode: 'local' });
    outputJson(await registry.mount());
    return;
  }

  if (command === 'register') {
    const { values, positionals } = parseFlags(args, ['--source', '--id', '--directory']);
    if (positionals.length > 0) fail('register does not accept positional arguments');
    const registry = await loadRegistry(HOST_ROOT, { mode: 'local' });
    const deck = await registry.register({
      source: required(values, '--source'),
      id: required(values, '--id'),
      directory: required(values, '--directory'),
    });
    outputJson(deck);
    return;
  }

  if (command === 'unregister') {
    const { positionals } = parseFlags(args, [], []);
    if (positionals.length !== 1) fail('unregister requires exactly one deck ID');
    const registry = await loadRegistry(HOST_ROOT, { mode: 'local' });
    outputJson(await registry.unregister(positionals[0]));
    return;
  }

  if (command === 'create') {
    const { values, positionals } = parseFlags(args, ['--source', '--id', '--title']);
    if (positionals.length > 0) fail('create does not accept positional arguments');
    const registry = await loadRegistry(HOST_ROOT, { mode: 'local' });
    outputJson(await registry.create({
      source: required(values, '--source'),
      id: required(values, '--id'),
      title: required(values, '--title'),
    }));
    return;
  }

  if (command === 'duplicate') {
    const { values, positionals } = parseFlags(args, ['--source', '--id']);
    if (positionals.length !== 1) fail('duplicate requires exactly one source deck ID');
    const registry = await loadRegistry(HOST_ROOT, { mode: 'local' });
    outputJson(await registry.duplicate(positionals[0], {
      source: required(values, '--source'),
      newId: required(values, '--id'),
    }));
    return;
  }

  if (command === 'delete') {
    const { values, positionals } = parseFlags(args, [], ['--delete-content']);
    if (positionals.length !== 1) fail('delete requires exactly one deck ID');
    if (!values['--delete-content']) fail('delete requires explicit --delete-content confirmation');
    const registry = await loadRegistry(HOST_ROOT, { mode: 'local' });
    outputJson(await registry.deleteContent(positionals[0]));
    return;
  }

  if (command === 'stage') {
    const { values, positionals } = parseFlags(args, ['--checkout-root']);
    if (positionals.length > 0) fail('stage does not accept positional arguments');
    const registry = await loadRegistry(HOST_ROOT, {
      mode: 'local',
      ...(values['--checkout-root'] ? { checkoutRoot: path.resolve(values['--checkout-root']) } : {}),
    });
    outputJson(stageRegisteredDecks(HOST_ROOT, registry));
    return;
  }

  if (command === 'typecheck-config') {
    const { positionals } = parseFlags(args, [], []);
    if (positionals.length > 0) fail('typecheck-config does not accept arguments');
    const registry = await loadRegistry(HOST_ROOT, { mode: process.env.OPENSLIDE_SOURCE_MODE ?? 'local' });
    process.stdout.write(`${await registry.typecheckConfig()}\n`);
    return;
  }

  fail(`Unknown source command: ${command}`);
}

try {
  await run(process.argv.slice(2));
} catch (error) {
  const message = error instanceof Error ? error.message : 'Unexpected source registry failure';
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
