import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createOmpProvider } from '../lib/agent/omp-provider.mjs';

async function fixture(t, config = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openslide-omp-provider-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hostRoot = path.join(root, 'host');
  const cwd = path.join(root, 'registered-source', 'deck');
  await mkdir(hostRoot, { recursive: true });
  await mkdir(cwd, { recursive: true });
  const cli = path.join(root, 'omp-fake.mjs');
  const log = path.join(root, 'rpc-frames.jsonl');
  const startMarker = path.join(root, 'child-started');
  const executedMarker = path.join(root, 'tool-executed');
  const agentEndMarker = path.join(root, 'agent-ended');
  const askResponseMarker = path.join(root, 'ask-response.json');
  const promptYieldMarker = path.join(root, 'prompt-yielded');
  const settleRelease = path.join(root, 'settle-release');
  const source = `#!/usr/bin/env node
import { appendFileSync, existsSync, watch, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const config = ${JSON.stringify({ ...config, root, log, startMarker, executedMarker, agentEndMarker, askResponseMarker, promptYieldMarker, settleRelease })};
if (process.argv.includes('--version')) {
  await new Promise((resolve) => process.stdout.write('Oh My Pi v' + (config.version ?? '18.14.1') + '\\n', resolve));
  process.exit(0);
}
appendFileSync(config.startMarker, 'spawn\\n');
const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
const reply = (frame, data = {}) => send({ type: 'response', id: frame.id, command: frame.type, success: true, data });
const record = (frame) => appendFileSync(config.log, JSON.stringify(frame) + '\\n');
send({ type: 'ready', protocolVersion: 1, supportedProtocolVersions: [1, 2], maxFrameBytes: 1048576, maxReassembledFrameBytes: 67108864 });
let promptId;
let permissionId;
let settleWatcher;
const finish = (status = 'completed') => {
  send({ type: 'agent_end', messages: [], yielded: true, isTerminal: true });
  send({ type: 'prompt_result', id: promptId, agentInvoked: true, status, sessionSettled: true });
};
const runPrompt = (frame) => {
  promptId = frame.id;
  if (config.mode === 'local') {
    reply(frame, { agentInvoked: false });
    return;
  }
  reply(frame, { agentInvoked: true });
  if (config.mode === 'permission' || config.mode === 'abort') {
    send({ type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'bash', args: { command: 'touch /tmp/authorized-only' } });
    permissionId = 'approval-1';
    send({
      type: 'extension_ui_request',
      id: permissionId,
      method: 'select',
      title: 'Allow tool: bash\\nReason: Execute command\\nCommand: touch /tmp/authorized-only',
      options: ['Approve', 'Deny'],
    });
    return;
  }
  if (config.mode === 'duplicate-dialog') {
    const dialog = { type: 'extension_ui_request', id: 'question-1', method: 'select', title: 'Choose deployment', options: ['Deploy', 'Wait'] };
    send(dialog);
    send(dialog);
    return;
  }
  if (config.mode === 'ask-dialog') {
    send({
      type: 'extension_ui_request',
      id: 'ask-1',
      method: 'ask',
      questions: [
        { id: 'free', question: 'Enter a label', options: [{ label: 'One' }] },
        { id: 'multi', question: 'Select or describe', options: [{ label: 'A' }, { label: 'B' }, { label: 'A, B' }], multi: true },
      ],
    });
    return;
  }
  if (config.mode === 'stream') {
    const message = { role: 'assistant', content: [{ type: 'text', text: 'Hello from OMP' }], usage: { cost: { total: 0.125 } } };
    const update = (assistantMessageEvent) => send({
      type: 'message_update',
      messageId: 'message-1',
      message: { role: 'assistant', content: [] },
      assistantMessageEvent,
    });
    send({ type: 'message_start', messageId: 'message-1', message: { role: 'assistant', content: [] } });
    update({ type: 'text_start', contentIndex: 0 });
    update({ type: 'text_delta', contentIndex: 0, delta: 'Hello ' });
    update({ type: 'text_delta', contentIndex: 0, delta: 'from OMP' });
    update({ type: 'text_end', contentIndex: 0, content: 'Stale partial text' });
    send({
      type: 'message_update',
      messageId: 'tool-update',
      message: { role: 'toolResult', content: [] },
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hidden tool output' },
    });
    send({ type: 'message_end', messageId: 'tool-result', message: { role: 'toolResult', content: [{ type: 'text', text: 'Hidden tool output' }] } });
    send({ type: 'message_end', messageId: 'user-result', message: { role: 'user', content: [{ type: 'text', text: 'Hidden user text' }] } });
    send({ type: 'message_end', messageId: 'message-1', message });
    writeFileSync(config.agentEndMarker, 'yielded');
    send({ type: 'agent_end', messages: [message], yielded: false, isTerminal: false });
    setTimeout(() => {
      settleWatcher = watch(config.root, () => {
        if (!existsSync(config.settleRelease)) return;
        settleWatcher.close();
        writeFileSync(config.executedMarker, 'background work completed');
        if (config.backgroundFailure) {
          send({ type: 'agent_start' });
          send({ type: 'message_end', messageId: 'background-error', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'private diagnostic' } });
          send({ type: 'agent_end', yielded: true, isTerminal: true, messages: [] });
        }
        send({ type: 'session_settled' });
      });
      send({ type: 'prompt_result', id: promptId, agentInvoked: true, status: config.yieldStatus ?? 'completed', sessionSettled: false });
      writeFileSync(config.promptYieldMarker, 'yielded with background work');
    }, config.promptResultDelay ?? 200);
    return;
  }
  finish();
};
const input = createInterface({ input: process.stdin });
input.on('close', () => {
  settleWatcher?.close();
  if (config.mode === 'shutdown-error') process.exitCode = 1;
});
input.on('line', (line) => {
  const frame = JSON.parse(line);
  record(frame);
  if (frame.type === 'negotiate_protocol') reply(frame, { protocolVersion: 2 });
  else if (frame.type === 'set_ask_dialog' && config.unsupportedAskDialog) {
    send({ type: 'response', id: frame.id, command: frame.type, success: false, error: 'Unknown command' });
  } else if (frame.type === 'set_ask_dialog') reply(frame, { enabled: frame.enabled });
  else if (frame.type === 'get_available_models') reply(frame, { models: config.models ?? [] });
  else if (frame.type === 'set_model') reply(frame, { model: { provider: frame.provider, id: frame.modelId } });
  else if (frame.type === 'set_thinking_level') reply(frame, { level: frame.level });
  else if (frame.type === 'prompt') runPrompt(frame);
  else if (frame.type === 'extension_ui_response' && frame.id === permissionId) {
    if (frame.value === 'Approve') writeFileSync(config.executedMarker, 'tool ran');
    send({ type: 'tool_execution_end', toolCallId: 'tool-1', toolName: 'bash', isError: frame.value !== 'Approve', result: {} });
    finish();
  } else if (frame.type === 'extension_ui_response' && frame.id === 'question-1') {
    if (frame.value !== 'Deploy') throw new Error('Unexpected generic select response');
    send({ type: 'extension_ui_request', id: 'cancel-1', method: 'cancel', targetId: 'question-1' });
    send({ type: 'extension_ui_request', id: 'question-1', method: 'select', title: 'Choose deployment', options: ['Deploy', 'Wait'] });
    finish();
  } else if (frame.type === 'extension_ui_response' && frame.id === 'ask-1') {
    writeFileSync(config.askResponseMarker, JSON.stringify(frame));
    finish();
  }
});
`;
  await writeFile(cli, source, { mode: 0o700 });
  return { root, hostRoot, cwd, cli, log, startMarker, executedMarker, agentEndMarker, askResponseMarker, promptYieldMarker, settleRelease };
}

function options(f, overrides = {}) {
  return {
    cwd: f.cwd,
    writableRoots: [f.cwd],
    prompt: 'Make the requested change',
    systemPromptAppend: 'Use the registered source.',
    resume: null,
    model: null,
    effort: null,
    workspaceKey: 'deck:owner:canonical-path',
    signal: new AbortController().signal,
    emit: (event) => overrides.events?.push(event),
    askUser: async () => null,
    requestPermission: async () => false,
    ...overrides,
  };
}

async function readFrames(file) {
  try {
    const text = await readFile(file, 'utf8');
    return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function fileExists(file) {
  try { await access(file); return true; }
  catch { return false; }
}

async function waitForFile(file) {
  const end = Date.now() + 3_000;
  while (!(await fileExists(file))) {
    if (Date.now() >= end) throw new Error('Fake OMP did not reach the expected event.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('native approval denial is bound to the full operation and prevents tool execution', async (t) => {
  const f = await fixture(t, { mode: 'permission' });
  const provider = createOmpProvider({ hostRoot: f.hostRoot, command: f.cli });
  const events = [];
  const approvals = [];
  await provider.run(options(f, {
    events,
    requestPermission: async (request) => { approvals.push(request); return false; },
  }));

  assert.equal(approvals.length, 1);
  assert.deepEqual(approvals[0], {
    tool: 'bash',
    title: 'Allow tool: bash',
    detail: 'Reason: Execute command\nCommand: touch /tmp/authorized-only',
  });
  assert.equal(await fileExists(f.executedMarker), false);
  assert.equal(events.find((event) => event.type === 'tool-end')?.ok, false);
  assert.equal(events.filter((event) => event.type === 'result').length, 1);
});

test('aborting a pending native approval terminates the child without running its tool', async (t) => {
  const f = await fixture(t, { mode: 'abort' });
  const provider = createOmpProvider({ hostRoot: f.hostRoot, command: f.cli });
  const controller = new AbortController();
  let approvalSeen;
  const seen = new Promise((resolve) => { approvalSeen = resolve; });
  const running = provider.run(options(f, {
    signal: controller.signal,
    requestPermission: async () => {
      approvalSeen();
      return new Promise(() => {});
    },
  }));

  await seen;
  controller.abort();
  await running;
  assert.equal(await fileExists(f.executedMarker), false);
  assert.equal(await fileExists(f.startMarker), true);
});

test('malformed and cross-workspace resume tokens fail before a child process starts', async (t) => {
  const f = await fixture(t, { mode: 'immediate' });
  const provider = createOmpProvider({ hostRoot: f.hostRoot, command: f.cli });
  const events = [];
  await provider.run(options(f, { events }));
  const token = events.find((event) => event.type === 'session-id')?.id;
  assert.match(token, /^[0-9a-f-]{36}$/i);

  await rm(f.startMarker, { force: true });
  await assert.rejects(provider.run(options(f, { resume: '../outside' })), /invalid|unavailable/i);
  await assert.equal(await fileExists(f.startMarker), false);
  await assert.rejects(provider.run(options(f, { resume: token, workspaceKey: 'another:source:path' })), /different workspace/i);
  assert.equal(await fileExists(f.startMarker), false);
});

test('local prompt completion returns without waiting for prompt_result', async (t) => {
  const f = await fixture(t, { mode: 'local' });
  const provider = createOmpProvider({ hostRoot: f.hostRoot, command: f.cli });
  const events = [];
  await provider.run(options(f, { events }));
  assert.equal(events.filter((event) => event.type === 'result').length, 1);
  assert.equal(events.find((event) => event.type === 'result')?.costUsd, null);
});

test('authoritative assistant text streams through yield until pending background work settles', async (t) => {
  const f = await fixture(t, { mode: 'stream', promptResultDelay: 250, backgroundFailure: true });
  const provider = createOmpProvider({ hostRoot: f.hostRoot, command: f.cli });
  const events = [];
  let finished = false;
  const running = provider.run(options(f, { events })).finally(() => { finished = true; });

  await waitForFile(f.agentEndMarker);
  assert.equal(finished, false);
  await waitForFile(f.promptYieldMarker);
  assert.equal(finished, false);
  await writeFile(f.settleRelease, 'finish background work');
  await running;
  assert.equal(await readFile(f.executedMarker, 'utf8'), 'background work completed');
  const finalized = events.filter((event) => event.type === 'text-end');
  assert.deepEqual(finalized.map((event) => event.text), ['Hello from OMP']);
  assert.equal(events.filter((event) => event.type === 'text-delta').map((event) => event.text).join(''), 'Hello from OMP');
  assert.equal(events.some((event) => event.type === 'error'), true);
  assert.equal(events.findIndex((event) => event.type === 'error') < events.findIndex((event) => event.type === 'result'), true);
  const result = events.find((event) => event.type === 'result');
  assert.equal(result.costUsd, 0.125);
  assert.equal(typeof result.durationMs, 'number');
});

test('native ask accepts free text and preserves ambiguous multi-select answers', async (t) => {
  const f = await fixture(t, { mode: 'ask-dialog' });
  const provider = createOmpProvider({ hostRoot: f.hostRoot, command: f.cli });
  const events = [];
  const questions = [];
  await provider.run(options(f, {
    events,
    askUser: async (received) => {
      questions.push(received);
      return { 'Enter a label': 'Custom label', 'Select or describe': 'A, B' };
    },
  }));

  assert.equal(questions.length, 1);
  const response = JSON.parse(await readFile(f.askResponseMarker, 'utf8'));
  assert.deepEqual(response.answers, [
    { id: 'free', selectedOptions: [], customInput: 'Custom label' },
    { id: 'multi', selectedOptions: [], customInput: 'A, B' },
  ]);
});

test('duplicate and stale generic dialogs are presented once and remain separate from approval', async (t) => {
  const f = await fixture(t, { mode: 'duplicate-dialog' });
  const provider = createOmpProvider({ hostRoot: f.hostRoot, command: f.cli });
  const events = [];
  const questions = [];
  await provider.run(options(f, {
    events,
    askUser: async (received) => {
      questions.push(received);
      return { 'Choose deployment': 'Deploy' };
    },
  }));

  assert.equal(questions.length, 1);
  assert.deepEqual(questions[0][0], {
    header: 'Choose deployment',
    question: 'Choose deployment',
    options: [{ label: 'Deploy' }, { label: 'Wait' }],
    multiSelect: false,
  });
  const responses = (await readFrames(f.log)).filter((frame) => frame.type === 'extension_ui_response');
  assert.deepEqual(responses.map((frame) => frame.value), ['Deploy']);
});

test('status discovers exact provider/model pairs without asking a model to run', async (t) => {
  const f = await fixture(t, {
    mode: 'immediate',
    models: [{ provider: 'openai', id: 'reasoning/large', name: 'Reasoning Large', thinking: { efforts: ['low', 'high'] } }],
  });
  const provider = createOmpProvider({ hostRoot: f.hostRoot, command: f.cli });
  const status = await provider.status();
  assert.equal(status.cliFound, true);
  assert.equal(status.cliVersion, '18.14.1');
  assert.equal(status.ready, true);
  assert.equal(status.models[0].id, '');
  assert.deepEqual(status.models.find((model) => model.id === 'openai/reasoning/large')?.efforts, ['low', 'high']);
  assert.equal((await readFrames(f.log)).some((frame) => frame.type === 'prompt'), false);
});

test('status does not report an incompatible RPC UI as ready', async (t) => {
  const f = await fixture(t, { unsupportedAskDialog: true });
  const provider = createOmpProvider({ hostRoot: f.hostRoot, command: f.cli });
  const status = await provider.status();
  assert.equal(status.cliFound, true);
  assert.equal(status.cliVersion, '18.14.1');
  assert.equal(status.ready, false);
  assert.deepEqual(status.models, []);
});

test('older OMP runtimes are not advertised as ready or launched for turns', async (t) => {
  const f = await fixture(t, { version: '18.14.0', mode: 'immediate' });
  const provider = createOmpProvider({ hostRoot: f.hostRoot, command: f.cli });
  const status = await provider.status();
  assert.equal(status.cliFound, true);
  assert.equal(status.cliVersion, '18.14.0');
  assert.equal(status.ready, false);
  await assert.rejects(provider.run(options(f)), /18\.14\.1 or newer/i);
  assert.equal(await fileExists(f.startMarker), false);
});

test('an unset model leaves OMP on its configured default', async (t) => {
  const f = await fixture(t, { mode: 'immediate' });
  const provider = createOmpProvider({ hostRoot: f.hostRoot, command: f.cli });
  await provider.run(options(f, { model: null }));
  assert.equal((await readFrames(f.log)).some((frame) => frame.type === 'set_model'), false);
});

test('model selection splits only the provider prefix and preserves slashes in model ids', async (t) => {
  const f = await fixture(t, {
    mode: 'immediate',
    models: [{ provider: 'openai', id: 'reasoning/large', name: 'Reasoning Large', thinking: { efforts: ['high'] } }],
  });
  const provider = createOmpProvider({ hostRoot: f.hostRoot, command: f.cli });
  await provider.run(options(f, { model: 'openai/reasoning/large' }));
  const selected = (await readFrames(f.log)).find((frame) => frame.type === 'set_model');
  assert.deepEqual({ provider: selected.provider, modelId: selected.modelId }, {
    provider: 'openai',
    modelId: 'reasoning/large',
  });
});

test('an errored yield does not dispose approved background work before settlement', async (t) => {
  const f = await fixture(t, { mode: 'stream', yieldStatus: 'error' });
  const provider = createOmpProvider({ hostRoot: f.hostRoot, command: f.cli });
  const events = [];
  const running = provider.run(options(f, { events }));
  await waitForFile(f.promptYieldMarker);
  await writeFile(f.settleRelease, 'finish background work');
  await running;
  assert.equal(await readFile(f.executedMarker, 'utf8'), 'background work completed');
  assert.equal(events.some((event) => event.type === 'error'), true);
});

test('nonzero shutdown cannot record a successful provider result', async (t) => {
  const f = await fixture(t, { mode: 'shutdown-error' });
  const provider = createOmpProvider({ hostRoot: f.hostRoot, command: f.cli });
  const events = [];
  await assert.rejects(provider.run(options(f, { events })), (error) => error.name === 'OmpProviderError');
  assert.equal(events.some((event) => event.type === 'result'), false);
});
