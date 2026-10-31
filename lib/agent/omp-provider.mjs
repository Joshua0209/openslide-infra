import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { createOmpRpc } from './omp-rpc.mjs';
import { createOmpEventMapper, createOmpUiBridge } from './omp-events.mjs';
import { createOmpSessionStore, OmpSessionError } from './omp-sessions.mjs';

const SDK_PACKAGE = '@oh-my-pi/pi-coding-agent';
const PROVIDER_ID = 'omp';
const PROVIDER_NAME = 'Oh My Pi';
const SUPPORTED_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const MINIMUM_OMP_VERSION = [18, 14, 1];
const VERSION_TIMEOUT_MS = 3_000;
const PROBE_TIMEOUT_MS = 20_000;
const SNAPSHOT_TTL_MS = 2_000;

class OmpProviderError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OmpProviderError';
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeEnvironment() {
  const env = { ...process.env };
  if (typeof env.PATH === 'string') {
    env.PATH = env.PATH
      .split(path.delimiter)
      .filter((entry) => entry && path.isAbsolute(entry))
      .join(path.delimiter);
  }
  return env;
}

async function isExecutable(file) {
  try {
    const info = await fs.stat(file);
    if (!info.isFile()) return false;
    await fs.access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveOmpExecutable(command, hostRoot) {
  const requested = typeof command === 'string' && command ? command : 'omp';
  if (path.isAbsolute(requested)) return await isExecutable(requested) ? requested : null;
  if (requested.includes('/') || requested.includes('\\')) {
    const rooted = path.resolve(hostRoot, requested);
    return await isExecutable(rooted) ? rooted : null;
  }

  const searchPath = safeEnvironment().PATH ?? '';
  const extensions = process.platform === 'win32' && !path.extname(requested)
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';')
    : [''];
  for (const directory of searchPath.split(path.delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = path.join(directory, `${requested}${extension}`);
      if (await isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

function parseVersion(stdout) {
  const match = /(?:^|[^0-9])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?:$|[^0-9A-Za-z.+-])/.exec(stdout);
  return match?.[1] ?? null;
}
function supportsRequiredOmpVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?/.exec(version ?? '');
  if (!match) return false;
  const actual = match.slice(1, 4).map(Number);
  for (let index = 0; index < MINIMUM_OMP_VERSION.length; index += 1) {
    if (actual[index] !== MINIMUM_OMP_VERSION[index]) return actual[index] > MINIMUM_OMP_VERSION[index];
  }
  return match[4] === undefined;
}

function readCliVersion(command, hostRoot, env, signal) {
  return new Promise((resolve) => {
    let child;
    let output = '';
    let settled = false;
    let timer;
    const terminate = () => {
      if (!child) return;
      if (child.pid && process.platform !== 'win32') {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch { child.kill('SIGKILL'); }
      } else {
        child.kill('SIGKILL');
      }
    };
    const finish = (version) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(version);
    };
    const onAbort = () => {
      terminate();
      finish(null);
    };
    if (signal?.aborted) {
      finish(null);
      return;
    }
    try {
      child = spawn(command, ['--version'], {
        cwd: hostRoot,
        env,
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      finish(null);
      return;
    }
    timer = setTimeout(() => {
      terminate();
      finish(null);
    }, VERSION_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.stdout.on('data', (chunk) => {
      if (output.length < 4096) output += chunk.toString('utf8').slice(0, 4096 - output.length);
    });
    child.once('error', () => finish(null));
    child.once('close', (code) => finish(code === 0 ? parseVersion(output) : null));
  });
}

function assertReadyFrame(frame) {
  if (!isRecord(frame) || frame.type !== 'ready' || !Number.isInteger(frame.protocolVersion)) {
    throw new OmpProviderError('Oh My Pi did not advertise a supported RPC protocol.');
  }
  if (frame.protocolVersion !== 1 && frame.protocolVersion !== 2) {
    throw new OmpProviderError('Oh My Pi RPC protocol is incompatible with OpenSlide.');
  }
  if (Array.isArray(frame.supportedProtocolVersions) && !frame.supportedProtocolVersions.includes(frame.protocolVersion)) {
    throw new OmpProviderError('Oh My Pi RPC protocol is incompatible with OpenSlide.');
  }
}

function modelEfforts(model) {
  const values = model.thinking?.efforts ?? model.efforts ?? model.supportedEfforts ?? model.reasoningEfforts ?? model.supported_reasoning_levels;
  if (!Array.isArray(values)) return [];
  return [...new Set(values
    .map((entry) => isRecord(entry) ? entry.effort : entry)
    .filter((entry) => typeof entry === 'string' && SUPPORTED_EFFORTS.has(entry)))];
}

function mapModels(value) {
  if (!Array.isArray(value)) throw new OmpProviderError('Oh My Pi returned an invalid model catalog.');
  const models = [{ id: '', label: 'OMP default', efforts: [] }];
  const seen = new Set();
  for (const candidate of value) {
    if (!isRecord(candidate) || typeof candidate.provider !== 'string' || !candidate.provider ||
      typeof candidate.id !== 'string' || !candidate.id) continue;
    const id = `${candidate.provider}/${candidate.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const label = typeof candidate.name === 'string' && candidate.name ? candidate.name : id;
    models.push({ id, label, efforts: modelEfforts(candidate) });
  }
  return models;
}

function baseProbeArgs(hostRoot) {
  return [
    '--mode', 'rpc-ui',
    '--approval-mode', 'always-ask',
    '--no-extensions',
    '--no-tools',
    '--no-session',
    '--no-title',
    '--cwd', hostRoot,
  ];
}

function baseRunArgs({ cwd, sessionDirectory, resume, model, systemPromptAppend }) {
  return [
    '--mode', 'rpc-ui',
    '--approval-mode', 'always-ask',
    '--no-extensions',
    '--no-title',
    '--cwd', cwd,
    '--session-dir', sessionDirectory,
    ...(resume ? ['--continue'] : []),
    ...(model ? ['--model', `${model.provider}/${model.modelId}`] : []),
    ...(systemPromptAppend ? ['--append-system-prompt', systemPromptAppend] : []),
  ];
}

async function probe(command, hostRoot) {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), PROBE_TIMEOUT_MS);
  let rpc;
  try {
    rpc = createOmpRpc({
      command,
      args: baseProbeArgs(hostRoot),
      cwd: hostRoot,
      signal: timeout.signal,
      onEvent(frame) {
        if (frame?.type === 'rpc_frame_error') timeout.abort();
      },
    });
    const ready = await rpc.ready;
    assertReadyFrame(ready);
    const ask = await rpc.request({ type: 'set_ask_dialog', enabled: true });
    if (!isRecord(ask) || ask.enabled !== true) {
      throw new OmpProviderError('Oh My Pi RPC UI is incompatible with OpenSlide.');
    }
    const response = await rpc.request({ type: 'get_available_models' });
    if (!isRecord(response)) throw new OmpProviderError('Oh My Pi returned an invalid model catalog.');
    return { models: mapModels(response.models) };
  } finally {
    clearTimeout(timer);
    if (rpc) await rpc.close().catch(() => {});
  }
}

function splitModelKey(value) {
  if (typeof value !== 'string') return null;
  const separator = value.indexOf('/');
  if (separator <= 0 || separator === value.length - 1) return null;
  return { provider: value.slice(0, separator), modelId: value.slice(separator + 1) };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function publicRunError(error) {
  if (error instanceof OmpProviderError || error instanceof OmpSessionError) return error;
  return new OmpProviderError('Oh My Pi could not start or complete the turn.');
}

export function createOmpProvider({ hostRoot, command } = {}) {
  const root = path.resolve(hostRoot ?? process.cwd());
  const sessionStore = createOmpSessionStore(root);
  let snapshotPromise = null;
  let snapshotExpiresAt = 0;

  const getSnapshot = async () => {
    if (snapshotPromise && Date.now() < snapshotExpiresAt) return snapshotPromise;
    const promise = (async () => {
      const executable = await resolveOmpExecutable(command, root);
      if (!executable) return { cliFound: false, cliVersion: null, ready: false, models: [] };
      const env = safeEnvironment();
      const cliVersion = await readCliVersion(executable, root, env);
      if (!cliVersion || !supportsRequiredOmpVersion(cliVersion)) {
        return { cliFound: true, cliVersion, ready: false, models: [] };
      }
      try {
        const compatible = await probe(executable, root);
        return { cliFound: true, cliVersion, ready: true, models: compatible.models };
      } catch {
        return { cliFound: true, cliVersion, ready: false, models: [] };
      }
    })();
    snapshotPromise = promise;
    snapshotExpiresAt = Number.POSITIVE_INFINITY;
    void promise.then(
      () => { snapshotExpiresAt = Date.now() + SNAPSHOT_TTL_MS; },
      () => { snapshotExpiresAt = 0; },
    );
    return promise;
  };

  const provider = {
    id: PROVIDER_ID,
    name: PROVIDER_NAME,
    cliCommand: 'omp',
    sdkPackage: SDK_PACKAGE,
    askInstruction: 'Use the native ask tool when you need answers from the user; do not ask questions as plain text.',
    canRewind: false,
    async models() {
      return (await getSnapshot()).models.map((model) => ({ ...model, efforts: [...model.efforts] }));
    },
    async status() {
      const snapshot = await getSnapshot();
      return {
        id: PROVIDER_ID,
        name: PROVIDER_NAME,
        sdkPackage: SDK_PACKAGE,
        sdkVersion: null,
        cliCommand: 'omp',
        cliFound: snapshot.cliFound,
        cliVersion: snapshot.cliVersion,
        ready: snapshot.ready,
        models: snapshot.models.map((model) => ({ ...model, efforts: [...model.efforts] })),
      };
    },
    async run(opts) {
      if (opts.signal.aborted) return;
      if (typeof opts.cwd !== 'string' || !path.isAbsolute(opts.cwd)) {
        throw new OmpProviderError('Oh My Pi requires an absolute registered workspace path.');
      }
      if (typeof opts.workspaceKey !== 'string' || !opts.workspaceKey) {
        throw new OmpProviderError('Oh My Pi workspace binding is unavailable.');
      }
      const selectedModel = opts.model == null || opts.model === '' ? null : splitModelKey(opts.model);
      if (opts.model != null && opts.model !== '' && !selectedModel) {
        throw new OmpProviderError('The selected Oh My Pi model is unavailable.');
      }

      let session;
      if (opts.resume != null) {
        session = { token: opts.resume, directory: await sessionStore.resolve(opts.resume, opts.workspaceKey) };
      }
      const executable = await resolveOmpExecutable(command, root);
      if (!executable) throw new OmpProviderError('Oh My Pi CLI was not found on the host PATH.');
      if (opts.signal.aborted) return;
      const cliVersion = await readCliVersion(executable, root, safeEnvironment(), opts.signal);
      if (opts.signal.aborted) return;
      if (!cliVersion || !supportsRequiredOmpVersion(cliVersion)) {
        throw new OmpProviderError('Oh My Pi 18.14.1 or newer with RPC UI support is required.');
      }
      if (!session) session = await sessionStore.create(opts.workspaceKey);

      const processController = new AbortController();
      const signal = AbortSignal.any([opts.signal, processController.signal]);
      const promptId = `openslide-${randomUUID()}`;
      const promptCompletion = deferred();
      const sessionSettled = deferred();
      let fatalProtocolError = null;
      let sessionIdEmitted = false;
      let rpc;
      let rpcClosed = false;
      let uiBridge;
      const mapper = createOmpEventMapper({
        emit: opts.emit,
        promptId,
        onPromptResult: promptCompletion.resolve,
        onSessionSettled: () => sessionSettled.resolve({ settled: true }),
        onUiRequest: (frame) => uiBridge?.handle(frame),
        onProtocolError: () => {
          fatalProtocolError = new OmpProviderError('Oh My Pi sent an invalid RPC frame.');
          processController.abort();
        },
      });

      try {
        rpc = createOmpRpc({
          command: executable,
          args: baseRunArgs({
            cwd: opts.cwd,
            sessionDirectory: session.directory,
            resume: opts.resume != null,
            model: selectedModel,
            systemPromptAppend: opts.systemPromptAppend,
          }),
          cwd: opts.cwd,
          signal,
          onEvent: (frame) => mapper.handle(frame),
        });
        uiBridge = createOmpUiBridge({
          rpc,
          askUser: opts.askUser,
          requestPermission: opts.requestPermission,
          signal,
          onFatal: () => {
            fatalProtocolError = new OmpProviderError('Oh My Pi sent an invalid UI request.');
            processController.abort();
          },
        });

        assertReadyFrame(await rpc.ready);
        const askDialog = await rpc.request({ type: 'set_ask_dialog', enabled: true });
        if (!isRecord(askDialog) || askDialog.enabled !== true) {
          throw new OmpProviderError('Oh My Pi RPC UI is incompatible with OpenSlide.');
        }
        const catalog = await rpc.request({ type: 'get_available_models' });
        if (!isRecord(catalog) || !Array.isArray(catalog.models)) {
          throw new OmpProviderError('Oh My Pi returned an invalid model catalog.');
        }
        if (selectedModel) {
          try {
            await rpc.request({ type: 'set_model', ...selectedModel });
          } catch {
            throw new OmpProviderError('Oh My Pi rejected the selected model.');
          }
        }
        if (opts.effort != null) {
          if (typeof opts.effort !== 'string' || !SUPPORTED_EFFORTS.has(opts.effort)) {
            throw new OmpProviderError('The selected Oh My Pi reasoning effort is unsupported.');
          }
          try {
            await rpc.request({ type: 'set_thinking_level', level: opts.effort });
          } catch {
            throw new OmpProviderError('Oh My Pi rejected the selected reasoning effort.');
          }
        }

        opts.emit({ type: 'session-id', id: session.token });
        sessionIdEmitted = true;
        const startedAt = performance.now();
        const response = await rpc.request({ id: promptId, type: 'prompt', message: opts.prompt });
        let completion;
        if (isRecord(response) && response.agentInvoked === false) {
          completion = { status: 'completed', agentInvoked: false };
        } else {
          const closedBeforeCompletion = rpc.closed.then(() => ({ status: 'error', closedEarly: true }));
          completion = await Promise.race([promptCompletion.promise, closedBeforeCompletion]);
          if (completion.closedEarly) throw new OmpProviderError('Oh My Pi exited before completing the turn.');
          if (completion.sessionSettled === false) {
            const settled = await Promise.race([sessionSettled.promise, closedBeforeCompletion]);
            if (settled.closedEarly) throw new OmpProviderError('Oh My Pi exited with background work still pending.');
          }
        }
        const shutdown = await rpc.close();
        rpcClosed = true;
        if (opts.signal.aborted) return;
        if (shutdown.code !== 0 || shutdown.signal !== null || shutdown.aborted) {
          throw new OmpProviderError('Oh My Pi could not save or close this conversation cleanly.');
        }
        if (completion.status === 'error' || mapper.hasError) opts.emit({ type: 'error', text: 'Oh My Pi could not complete the turn.' });
        opts.emit({
          type: 'result',
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          costUsd: mapper.costUsd,
        });
      } catch (error) {
        if (opts.signal.aborted) return;
        if (fatalProtocolError) throw fatalProtocolError;
        throw publicRunError(error);
      } finally {
        uiBridge?.close();
        let cleanupFailed = false;
        if (rpc && !rpcClosed) {
          try { await rpc.close(); }
          catch { cleanupFailed = true; }
        }
        if (!sessionIdEmitted && opts.resume == null && session) {
          try { await sessionStore.discard(session); }
          catch { cleanupFailed = true; }
        }
        if (cleanupFailed) throw new OmpProviderError('Oh My Pi process or session cleanup failed.');
      }
    },
  };

  return provider;
}
