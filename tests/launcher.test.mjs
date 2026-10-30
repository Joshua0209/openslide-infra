import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const launcher = new URL('../scripts/run.mjs', import.meta.url).href;

function waitForReady(child) {
  return new Promise((resolve, reject) => {
    let output = '';
    const onData = (data) => {
      output += data;
      if (output.includes('child-ready\n')) {
        child.stdout.off('data', onData);
        child.off('exit', onExit);
        resolve();
      }
    };
    const onExit = (code, signal) => reject(new Error(`Driver exited before readiness: ${code ?? signal}`));
    child.once('error', reject);
    child.once('exit', onExit);
    child.stdout.on('data', onData);
  });
}

async function cancellationFixture(t, signal, exitCode, gracefulChild) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openslide-cancel-'));
  const worker = path.join(root, 'worker.mjs');
  const driver = path.join(root, 'driver.mjs');
  const marker = path.join(root, 'continued.txt');
  await writeFile(worker, `${gracefulChild ? "process.on('SIGINT', () => process.exit(0));" : ''}\nprocess.stdout.write('child-ready\\n');\nsetInterval(() => {}, 1000);\n`);
  await writeFile(driver, `import { runNode } from ${JSON.stringify(launcher)};
import { writeFileSync } from 'node:fs';
try {
  await runNode(${JSON.stringify(worker)});
  writeFileSync(${JSON.stringify(marker)}, 'continued');
} catch (error) {
  process.stderr.write(error.message + '\\n');
  process.exitCode = error.exitCode ?? 1;
}
`);
  const child = spawn(process.execPath, [driver], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (data) => { stderr += data; });
  t.after(async () => {
    if (child.exitCode !== exitCode) {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    await rm(root, { recursive: true, force: true });
  });
  const closed = once(child, 'close');
  await waitForReady(child);
  child.kill(signal);
  const [code] = await closed;
  assert.equal(code, exitCode, stderr);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
}

test('SIGINT stops the pipeline even when the child handles it and exits cleanly', {
  timeout: 10_000, skip: process.platform === 'win32',
}, async (t) => cancellationFixture(t, 'SIGINT', 130, true));

test('SIGTERM stops the pipeline instead of starting its next command', {
  timeout: 10_000, skip: process.platform === 'win32',
}, async (t) => cancellationFixture(t, 'SIGTERM', 143, false));
