#!/usr/bin/env node
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSkills, installSkills } from '../lib/skills/installer.mjs';
import { resolveAgentHome } from '../lib/skills/omp-home.mjs';

const hostRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function usage() {
  return [
    'Usage:',
    '  node scripts/skills.mjs --check [--if-installed] [--profile <name>]',
    '  node scripts/skills.mjs --install [--backup] [--profile <name>]',
    '',
    '--check    Compare all five managed skills with lockfile-resolved core and routing amendments.',
    '--install  Install or update the five managed skills in the active OMP agent home.',
    '--backup   Preserve conflicting/unowned or user-modified skill trees before replacing them.',
    '--if-installed  Skip --check only when no managed skill suite is present.',
  ].join('\n');
}

function parseArgs(args) {
  const options = { action: null, backup: false, ifInstalled: false, profile: undefined, help: false };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--help' || argument === '-h') {
      options.help = true;
      continue;
    }
    if (argument === '--check' || argument === '--install') {
      if (options.action) throw new Error('Choose exactly one of --check or --install.');
      options.action = argument.slice(2);
      continue;
    }
    if (argument === '--backup') {
      options.backup = true;
      continue;
    }
    if (argument === '--if-installed') {
      options.ifInstalled = true;
      continue;
    }
    if (argument === '--profile' || argument.startsWith('--profile=')) {
      if (options.profile !== undefined) throw new Error('--profile may be specified only once.');
      if (argument.startsWith('--profile=')) options.profile = argument.slice('--profile='.length);
      else {
        const value = args[index + 1];
        if (value === undefined || value.startsWith('--')) throw new Error('--profile requires a value.');
        options.profile = value;
        index += 1;
      }
      continue;
    }
    throw new Error(`Unknown argument: ${argument}`);
  }
  if (!options.help && !options.action) throw new Error('Choose --check or --install.');
  if (options.backup && options.action !== 'install') throw new Error('--backup is only valid with --install.');
  if (options.ifInstalled && options.action !== 'check') throw new Error('--if-installed is only valid with --check.');
  if (options.help && (options.action || options.backup || options.ifInstalled || options.profile !== undefined)) {
    throw new Error('--help cannot be combined with other options.');
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  const agentHome = resolveAgentHome({ profile: options.profile });
  if (options.action === 'check') {
    const result = await checkSkills({ hostRoot, agentHome, ifInstalled: options.ifInstalled });
    if (result.skipped) {
      process.stdout.write(`No managed OpenSlide skill suite is present in ${result.agentHome}; skipping the drift check.\n`);
      return;
    }
    if (result.issues.length) {
      process.stderr.write(`OpenSlide skill drift detected for ${result.agentHome}:\n`);
      for (const issue of result.issues) process.stderr.write(`- ${issue}\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`OpenSlide skills are current in ${result.agentHome} (core ${result.coreVersion}, routing revision ${result.routingRevision}).\n`);
    return;
  }

  const result = await installSkills({ hostRoot, agentHome, backup: options.backup });
  const verb = result.changed ? 'Installed/updated' : 'Already current';
  process.stdout.write(`${verb} the five managed OpenSlide skills in ${result.agentHome} (core ${result.coreVersion}, routing revision ${result.routingRevision}).\n`);
  if (result.backupPath) process.stdout.write(`Conflicting or user-modified content was preserved at ${result.backupPath}.\n`);
}

main().catch(error => {
  process.stderr.write(`OpenSlide skills: ${error.message}\n`);
  process.exitCode = 1;
});
