import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRegistry } from '../lib/source-registry.mjs';

const hostRoot = fileURLToPath(new URL('../', import.meta.url));

/**
 * @param {string} file
 * @param {string[]} args
 * @param {Record<string, string>} environment
 * @returns {Promise<void>}
 */
export function runNode(file, args = [], environment = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve(hostRoot, file), ...args], {
      cwd: hostRoot,
      env: { ...process.env, ...environment },
      stdio: 'inherit',
    });
    let requestedSignal = null;
    const forwardSignal = (signal) => {
      requestedSignal = signal;
      child.kill(signal);
    };
    const interrupt = () => forwardSignal('SIGINT');
    const terminate = () => forwardSignal('SIGTERM');
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    const cleanup = () => {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
    };
    child.once('error', (error) => {
      cleanup();
      reject(error);
    });
    child.once('exit', (code, signal) => {
      cleanup();
      const cancellation = requestedSignal ?? signal;
      if (cancellation) {
        reject(Object.assign(new Error(`${path.basename(file)} interrupted by ${cancellation}`), {
          exitCode: cancellation === 'SIGINT' ? 130 : cancellation === 'SIGTERM' ? 143 : 1,
        }));
      } else if (code === 0) resolve();
      else reject(new Error(`${path.basename(file)} exited with ${code}`));
    });
  });
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const core = 'node_modules/@open-slide/core/bin.js';
  if (command === 'dev') {
    await runNode('scripts/skills.mjs', ['--check', '--if-installed']);
    await (await loadRegistry(hostRoot)).mount();
    await runNode(core, ['dev', '--no-skills-check', ...args]);
    return;
  }
  if (command === 'typecheck') {
    await runNode('scripts/sources.mjs', ['typecheck-config']);
    await runNode('node_modules/typescript/bin/tsc', ['--project', 'tsconfig.sources.json', '--noEmit', ...args]);
    return;
  }
  if (command === 'build') {
    const environment = { OPENSLIDE_SOURCE_MODE: 'staged' };
    try {
      await runNode('scripts/sources.mjs', ['stage']);
      await runNode('scripts/sources.mjs', ['typecheck-config'], environment);
      await runNode('node_modules/typescript/bin/tsc', ['--project', 'tsconfig.sources.json', '--noEmit'], environment);
      await runNode(core, ['build', ...args], environment);
    } finally {
      await (await loadRegistry(hostRoot)).mount();
    }
    return;
  }
  if (command === 'preview') {
    await runNode(core, ['preview', ...args]);
    return;
  }
  throw new Error('Expected dev, typecheck, build, or preview');
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = error.exitCode ?? 1;
  });
}
