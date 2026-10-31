import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createOmpEventMapper, createOmpUiBridge } from '../lib/agent/omp-events.mjs';

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('fresh OMP processes cannot reuse persisted assistant or tool transcript identities', () => {
  const events = [];
  for (const promptId of ['first-turn', 'resumed-turn']) {
    const mapper = createOmpEventMapper({ emit: (event) => events.push(event), promptId });
    mapper.handle({
      type: 'message_end', messageId: 'msg-2',
      message: { role: 'assistant', content: [{ type: 'text', text: promptId }] },
    });
    mapper.handle({ type: 'tool_execution_start', toolCallId: 'call-0', toolName: 'edit', args: {} });
    mapper.handle({ type: 'tool_execution_end', toolCallId: 'call-0', toolName: 'edit', isError: false });
  }
  const starts = events.filter((event) => event.type === 'text-start' || event.type === 'tool-start');
  assert.equal(new Set(starts.map((event) => event.id)).size, 4);
  const ends = events.filter((event) => event.type === 'text-end' || event.type === 'tool-end');
  assert.deepEqual(ends.map((event) => event.id), starts.map((event) => event.id));
});

test('native dismissal cancels only its own pending question and cannot send a stale answer', async () => {
  const question = deferred();
  const permission = deferred();
  const closed = deferred();
  const sent = [];
  const controller = new AbortController();
  let questionSignal;
  let permissionSignal;
  const bridge = createOmpUiBridge({
    rpc: { closed: closed.promise, send: (frame) => sent.push(frame) },
    signal: controller.signal,
    askUser: (_questions, signal) => { questionSignal = signal; return question.promise; },
    requestPermission: (_request, signal) => { permissionSignal = signal; return permission.promise; },
    onFatal: () => assert.fail('Valid native dialogs must not fail the transport'),
  });
  try {
    bridge.handle({ type: 'extension_ui_request', id: 'question', method: 'select', title: 'Choose a theme', options: ['Light', 'Dark'] });
    bridge.handle({ type: 'extension_ui_request', id: 'permission', method: 'select', title: 'Allow tool: edit\nFile: fixture.tsx', options: ['Approve', 'Deny'] });
    await setImmediate();
    bridge.handle({ type: 'extension_ui_request', method: 'cancel', targetId: 'question' });
    assert.equal(questionSignal?.aborted, true);
    assert.equal(permissionSignal?.aborted, false);
    question.resolve({ 'Choose a theme': 'Dark' });
    permission.resolve(true);
    await setImmediate();
    assert.deepEqual(sent.map((frame) => [frame.id, frame.value]), [['permission', 'Approve']]);
  } finally {
    bridge.close();
    closed.resolve();
  }
});

test('recovered retry attempts do not mask success but yielded continuation failures remain errors', () => {
  const mapper = createOmpEventMapper({ emit: () => {}, promptId: 'retry-turn' });
  const assistant = (id, stopReason) => mapper.handle({
    type: 'message_end', messageId: id, message: { role: 'assistant', content: [], stopReason },
  });
  mapper.handle({ type: 'agent_start' });
  assistant('failed-attempt', 'error');
  mapper.handle({ type: 'agent_end', yielded: false, isTerminal: false });
  assert.equal(mapper.hasError, false);
  mapper.handle({ type: 'agent_start' });
  assistant('successful-retry', 'stop');
  mapper.handle({ type: 'agent_end', yielded: true, isTerminal: true });
  assert.equal(mapper.hasError, false);
  mapper.handle({ type: 'agent_start' });
  assistant('failed-continuation', 'error');
  mapper.handle({ type: 'agent_end', yielded: true, isTerminal: true });
  assert.equal(mapper.hasError, true);
});
