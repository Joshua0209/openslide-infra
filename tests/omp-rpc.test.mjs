import assert from 'node:assert/strict';
import test from 'node:test';
import { createOmpRpc } from '../lib/agent/omp-rpc.mjs';

const nodePath = process.execPath;
const cwd = process.cwd();

function eventWaiter(predicate, timeoutMs = 2_000) {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  const timer = setTimeout(() => reject(new Error('Timed out waiting for RPC event')), timeoutMs);
  return {
    promise,
    notify(frame) {
      if (!predicate(frame)) return;
      clearTimeout(timer);
      resolve(frame);
    },
  };
}

function startRpc(t, source, options = {}) {
  const rpc = createOmpRpc({
    command: nodePath,
    args: ['-e', source],
    cwd,
    ...options,
  });
  t.after(() => rpc.close());
  return rpc;
}

test('handles split and coalesced lines, correlates out-of-order responses, and preserves prompt_result events', async (t) => {
  const drained = eventWaiter((frame) => frame.type === 'shutdown-drained');
  const promptResult = eventWaiter((frame) => frame.type === 'prompt_result' && frame.id === 'second');
  const events = [];
  const source = `
    const ready = Buffer.from(JSON.stringify({type:'ready', protocolVersion:1, supportedProtocolVersions:[1]}) + '\\n');
    process.stdout.write(ready.subarray(0, 5));
    setTimeout(() => process.stdout.write(ready.subarray(5)), 5);
    let input = '';
    const requests = [];
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (part) => {
      input += part;
      let newline;
      while ((newline = input.indexOf('\\n')) >= 0) {
        const request = JSON.parse(input.slice(0, newline));
        input = input.slice(newline + 1);
        requests.push(request);
        if (requests.length === 2) {
          const [first, second] = requests;
          const frames = [
            {id:second.id, type:'response', command:second.type, success:true, data:{which:'second'}},
            {type:'prompt_result', id:second.id, agentInvoked:true, status:'completed', sessionSettled:true},
            {id:first.id, type:'response', command:first.type, success:true, data:{which:'first'}},
          ];
          process.stdout.write(frames.map((frame) => JSON.stringify(frame)).join('\\n') + '\\n');
        }
      }
    });
    process.stdin.on('end', () => process.stdout.write(JSON.stringify({type:'shutdown-drained'}) + '\\n'));
  `;
  const rpc = startRpc(t, source, {
    onEvent(frame) {
      events.push(frame);
      drained.notify(frame);
      promptResult.notify(frame);
      if (frame.type === 'prompt_result') return new Promise(() => {});
    },
  });

  await rpc.ready;
  const first = rpc.request({ type: 'get_state', id: 'first' });
  const second = rpc.request({ type: 'prompt', id: 'second', message: 'hello' });
  const [firstData, secondData] = await Promise.all([first, second]);

  assert.deepEqual(firstData, { which: 'first' });
  assert.deepEqual(secondData, { which: 'second' });
  assert.equal((await promptResult.promise).id, 'second');

  await rpc.close();
  assert.equal((await drained.promise).type, 'shutdown-drained');
  assert.equal(events.some((frame) => frame.type === 'prompt_result'), true);
});

test('negotiates v2 and reassembles ordered chunk frames', async (t) => {
  const promptResult = eventWaiter((frame) => frame.type === 'prompt_result' && frame.id === 'prompt-1');
  const source = `
    process.stdout.write(JSON.stringify({type:'ready', protocolVersion:1, supportedProtocolVersions:[1,2], maxFrameBytes:1048576, maxReassembledFrameBytes:67108864}) + '\\n');
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (part) => {
      input += part;
      let newline;
      while ((newline = input.indexOf('\\n')) >= 0) {
        const request = JSON.parse(input.slice(0, newline));
        input = input.slice(newline + 1);
        if (request.type !== 'negotiate_protocol') continue;
        const logical = Buffer.from(JSON.stringify({type:'prompt_result', id:'prompt-1', agentInvoked:true, status:'completed', sessionSettled:true}));
        const split = Math.ceil(logical.length / 2);
        const pieces = [logical.subarray(0, split), logical.subarray(split)];
        const frames = [
          {id:request.id, type:'response', command:request.type, success:true, data:{protocolVersion:2}},
          ...pieces.map((piece, index) => ({type:'rpc_chunk', chunkId:'chunks-1', index, count:pieces.length, byteLength:logical.length, data:piece.toString('base64')})),
        ];
        process.stdout.write(frames.map((frame) => JSON.stringify(frame)).join('\\n') + '\\n');
      }
    });
  `;
  const rpc = startRpc(t, source, { onEvent: promptResult.notify });

  const ready = await rpc.ready;
  assert.equal(ready.protocolVersion, 1);
  assert.equal((await promptResult.promise).status, 'completed');
  await rpc.close();
});

test('fails visibly on interrupted v2 chunk sequences', async (t) => {
  const frameError = eventWaiter((frame) => frame.type === 'rpc_frame_error');
  const source = `
    process.stdout.write(JSON.stringify({type:'ready', protocolVersion:1, supportedProtocolVersions:[1,2]}) + '\\n');
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (part) => {
      input += part;
      let newline;
      while ((newline = input.indexOf('\\n')) >= 0) {
        const request = JSON.parse(input.slice(0, newline));
        input = input.slice(newline + 1);
        if (request.type !== 'negotiate_protocol') continue;
        const logical = Buffer.from(JSON.stringify({type:'prompt_result', id:'interrupted'}));
        const frames = [
          {id:request.id, type:'response', command:request.type, success:true, data:{protocolVersion:2}},
          {type:'rpc_chunk', chunkId:'chunks-bad', index:0, count:2, byteLength:logical.length, data:logical.subarray(0, 8).toString('base64')},
          {type:'session_settled'},
        ];
        process.stdout.write(frames.map((frame) => JSON.stringify(frame)).join('\\n') + '\\n');
      }
    });
  `;
  const rpc = startRpc(t, source, { onEvent: frameError.notify });

  await assert.rejects(rpc.ready, /protocol error/);
  assert.match((await frameError.promise).error, /Interrupted/);
  await rpc.close();
});

test('accepts startup UI replies while v2 negotiation is pending', async (t) => {
  const startupUi = eventWaiter((frame) => frame.type === 'extension_ui_request');
  const source = `
    process.stdout.write(JSON.stringify({type:'ready', protocolVersion:1, supportedProtocolVersions:[1,2]}) + '\\n');
    let input = '';
    let negotiationId;
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (part) => {
      input += part;
      let newline;
      while ((newline = input.indexOf('\\n')) >= 0) {
        const request = JSON.parse(input.slice(0, newline));
        input = input.slice(newline + 1);
        if (request.type === 'negotiate_protocol') {
          negotiationId = request.id;
          process.stdout.write(JSON.stringify({type:'extension_ui_request', id:'startup-ui', method:'input', title:'Startup'}) + '\\n');
        } else if (request.type === 'extension_ui_response') {
          process.stdout.write(JSON.stringify({id:negotiationId, type:'response', command:'negotiate_protocol', success:true, data:{protocolVersion:2}}) + '\\n');
        }
      }
    });
  `;
  let rpc;
  rpc = startRpc(t, source, {
    onEvent(frame) {
      startupUi.notify(frame);
      if (frame.type === 'extension_ui_request') {
        rpc.send({ type: 'extension_ui_response', id: frame.id, value: 'ready' });
      }
    },
  });

  await rpc.ready;
  assert.equal((await startupUi.promise).id, 'startup-ui');
  await rpc.close();
});

test('reports malformed and oversized physical frames as errors and terminates the child', async (t) => {
  const malformedEvent = eventWaiter((frame) => frame.type === 'rpc_frame_error');
  const malformedSource = `
    process.stdout.write(JSON.stringify({type:'ready', protocolVersion:1, supportedProtocolVersions:[1]}) + '\\nnot-json\\n');
    setInterval(() => {}, 1000);
  `;
  const malformed = startRpc(t, malformedSource, { onEvent: malformedEvent.notify });
  await malformed.ready;
  assert.match((await malformedEvent.promise).error, /valid JSON/);
  await malformed.close();

  const oversizedEvent = eventWaiter((frame) => frame.type === 'rpc_frame_error');
  const oversizedSource = `
    process.stdout.write(JSON.stringify({type:'ready', protocolVersion:1, supportedProtocolVersions:[1]}) + '\\n');
    process.stdout.write('x'.repeat(1048577) + '\\n');
    setInterval(() => {}, 1000);
  `;
  const oversized = startRpc(t, oversizedSource, { onEvent: oversizedEvent.notify });
  await oversized.ready;
  assert.match((await oversizedEvent.promise).error, /transport limit/);
  await oversized.close();
});

test('enforces startup and command deadlines, rejects pending calls on abort, and resolves closed safely', async (t) => {
  const startup = startRpc(t, 'setInterval(() => {}, 1000);', {
    startupTimeoutMs: 35,
    terminationGraceMs: 30,
  });
  await assert.rejects(startup.ready, /startup timed out/);
  const startupExit = await startup.closed;
  assert.equal(startupExit.stderrBytes, 0);
  assert.equal(startupExit.stderrTruncated, false);

  const noResponseSource = `
    process.stdout.write(JSON.stringify({type:'ready', protocolVersion:1, supportedProtocolVersions:[1]}) + '\\n');
    process.stdin.on('data', () => {});
    setInterval(() => {}, 1000);
  `;
  const timedOut = startRpc(t, noResponseSource, {
    requestTimeoutMs: 35,
    gracefulCloseTimeoutMs: 30,
    terminationGraceMs: 30,
  });
  await timedOut.ready;
  await assert.rejects(timedOut.request({ type: 'get_state', id: 'timed-out' }), /command timed out/);
  await assert.rejects(
    timedOut.request({ type: 'get_state', id: 'timed-out' }),
    (error) => error.code === 'duplicate_id',
  );
  await timedOut.close();

  const received = eventWaiter((frame) => frame.type === 'request-received');
  const controller = new AbortController();
  const abortSource = `
    process.stdout.write(JSON.stringify({type:'ready', protocolVersion:1, supportedProtocolVersions:[1]}) + '\\n');
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (part) => {
      input += part;
      if (input.includes('\\n')) process.stdout.write(JSON.stringify({type:'request-received'}) + '\\n');
    });
    setInterval(() => {}, 1000);
  `;
  const aborted = startRpc(t, abortSource, {
    signal: controller.signal,
    terminationGraceMs: 30,
    onEvent: received.notify,
  });
  await aborted.ready;
  const pending = aborted.request({ type: 'get_state' });
  await received.promise;
  controller.abort();
  await assert.rejects(pending, /aborted/);
  const abortedExit = await aborted.closed;
  assert.equal(abortedExit.aborted, true);
});


test('abort terminates descendants in the detached process group', async (t) => {
  if (process.platform === 'win32') {
    t.skip('process-group semantics are POSIX-specific');
    return;
  }
  const descendantStarted = eventWaiter((frame) => frame.type === 'descendant_started');
  const controller = new AbortController();
  const source = `
    const {spawn} = process.getBuiltinModule('node:child_process');
    const descendant = spawn(process.execPath, [
      '-e',
      "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);",
    ], {stdio:'ignore'});
    descendant.once('spawn', () => {
      process.stdout.write(JSON.stringify({type:'descendant_started', pid:descendant.pid}) + '\\n');
    });
    process.stdout.write(JSON.stringify({type:'ready', protocolVersion:1, supportedProtocolVersions:[1]}) + '\\n');
    setInterval(() => {}, 1000);
  `;
  const rpc = startRpc(t, source, {
    signal: controller.signal,
    terminationGraceMs: 30,
    onEvent: descendantStarted.notify,
  });
  await rpc.ready;
  const { pid } = await descendantStarted.promise;
  controller.abort();
  assert.equal((await rpc.closed).aborted, true);

  const deadline = Date.now() + 2_000;
  let isAlive = true;
  while (isAlive && Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') isAlive = false;
      else throw error;
    }
    if (isAlive) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(isAlive, false);
});

test('reports late responses for timed-out requests without reusing their IDs', async (t) => {
  const lateResponse = eventWaiter((frame) => frame.type === 'rpc_frame_error');
  const source = `
    process.stdout.write(JSON.stringify({type:'ready', protocolVersion:1, supportedProtocolVersions:[1]}) + '\\n');
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (part) => {
      input += part;
      let newline;
      while ((newline = input.indexOf('\\n')) >= 0) {
        const request = JSON.parse(input.slice(0, newline));
        input = input.slice(newline + 1);
        setTimeout(() => {
          process.stdout.write(JSON.stringify({id:request.id, type:'response', command:request.type, success:true, data:{late:true}}) + '\\n');
        }, 100);
      }
    });
  `;
  const rpc = startRpc(t, source, {
    requestTimeoutMs: 35,
    onEvent: lateResponse.notify,
  });
  await rpc.ready;

  await assert.rejects(rpc.request({ type: 'get_state', id: 'late-id' }), /command timed out/);
  await assert.rejects(rpc.request({ type: 'get_state', id: 'late-id' }), (error) => error.code === 'duplicate_id');
  assert.match((await lateResponse.promise).error, /timed-out RPC request/);
  await rpc.close();
});

test('reserves accepted prompt IDs until their terminal prompt_result', async (t) => {
  const promptResult = eventWaiter((frame) => frame.type === 'prompt_result' && frame.id === 'active-prompt');
  const source = `
    process.stdout.write(JSON.stringify({type:'ready', protocolVersion:1, supportedProtocolVersions:[1]}) + '\\n');
    let input = '';
    let promptId;
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (part) => {
      input += part;
      let newline;
      while ((newline = input.indexOf('\\n')) >= 0) {
        const request = JSON.parse(input.slice(0, newline));
        input = input.slice(newline + 1);
        if (request.type === 'prompt') {
          promptId = request.id;
          process.stdout.write(JSON.stringify({
            id:request.id, type:'response', command:'prompt', success:true, data:{agentInvoked:true},
          }) + '\\n');
        } else if (request.type === 'test_control' && request.step === 'terminal') {
          process.stdout.write(JSON.stringify({
            type:'prompt_result', id:promptId, agentInvoked:true, status:'completed', sessionSettled:true,
          }) + '\\n');
        } else if (request.type === 'get_state') {
          process.stdout.write(JSON.stringify({
            id:request.id, type:'response', command:'get_state', success:true, data:{reused:true},
          }) + '\\n');
        }
      }
    });
  `;
  const rpc = startRpc(t, source, { onEvent: promptResult.notify });
  await rpc.ready;

  assert.deepEqual(
    await rpc.request({ type: 'prompt', id: 'active-prompt', message: 'work' }),
    { agentInvoked: true },
  );
  await assert.rejects(
    rpc.request({ type: 'get_state', id: 'active-prompt' }),
    (error) => error.code === 'duplicate_id',
  );
  rpc.send({ type: 'test_control', step: 'terminal' });
  await promptResult.promise;
  assert.deepEqual(await rpc.request({ type: 'get_state', id: 'active-prompt' }), { reused: true });
  await rpc.close();
});

test('releases prompt IDs after terminal admission failures', async (t) => {
  const source = `
    process.stdout.write(JSON.stringify({type:'ready', protocolVersion:1, supportedProtocolVersions:[1]}) + '\\n');
    let input = '';
    let promptAttempts = 0;
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (part) => {
      input += part;
      let newline;
      while ((newline = input.indexOf('\\n')) >= 0) {
        const request = JSON.parse(input.slice(0, newline));
        input = input.slice(newline + 1);
        if (request.type !== 'prompt') continue;
        const failed = ++promptAttempts === 1;
        process.stdout.write(JSON.stringify({
          id:request.id, type:'response', command:'prompt', success:!failed,
          error:failed ? 'admission failed' : undefined,
          data:failed ? undefined : {agentInvoked:false},
        }) + '\\n');
      }
    });
  `;
  const rpc = startRpc(t, source);
  await rpc.ready;

  await assert.rejects(
    rpc.request({ type: 'prompt', id: 'failed-prompt', message: 'work' }),
    /RPC command failed/,
  );
  assert.deepEqual(
    await rpc.request({ type: 'prompt', id: 'failed-prompt', message: 'retry' }),
    { agentInvoked: false },
  );
  await rpc.close();
});

test('keeps timed-out prompt IDs reserved until prompt_result', async (t) => {
  const firstLateResponse = eventWaiter((frame) => frame.sequence === 1);
  const secondLateResponse = eventWaiter((frame) => frame.sequence === 2);
  const promptResult = eventWaiter((frame) => frame.type === 'prompt_result' && frame.id === 'timed-prompt');
  const source = `
    process.stdout.write(JSON.stringify({type:'ready', protocolVersion:1, supportedProtocolVersions:[1]}) + '\\n');
    let input = '';
    let promptId;
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (part) => {
      input += part;
      let newline;
      while ((newline = input.indexOf('\\n')) >= 0) {
        const request = JSON.parse(input.slice(0, newline));
        input = input.slice(newline + 1);
        if (request.type === 'prompt') {
          promptId = request.id;
        } else if (request.type === 'test_control' && request.step === 'ack') {
          process.stdout.write(JSON.stringify({
            id:promptId, type:'response', command:'prompt', success:true, data:{agentInvoked:true},
          }) + '\\n');
        } else if (request.type === 'test_control' && request.step === 'error') {
          process.stdout.write(JSON.stringify({
            id:promptId, type:'response', command:'prompt', success:false, error:'late turn error',
          }) + '\\n');
        } else if (request.type === 'test_control' && request.step === 'terminal') {
          process.stdout.write(JSON.stringify({
            type:'prompt_result', id:promptId, agentInvoked:true, status:'error', sessionSettled:true,
          }) + '\\n');
        } else if (request.type === 'get_state') {
          process.stdout.write(JSON.stringify({
            id:request.id, type:'response', command:'get_state', success:true, data:{reused:true},
          }) + '\\n');
        }
      }
    });
  `;
  let lateErrorCount = 0;
  const rpc = startRpc(t, source, {
    requestTimeoutMs: 35,
    onEvent(frame) {
      if (frame.type === 'rpc_frame_error') {
        const event = { ...frame, sequence: ++lateErrorCount };
        firstLateResponse.notify(event);
        secondLateResponse.notify(event);
      }
      promptResult.notify(frame);
    },
  });
  await rpc.ready;

  await assert.rejects(
    rpc.request({ type: 'prompt', id: 'timed-prompt', message: 'work' }),
    /command timed out/,
  );
  const duplicatePromptRequest = () => rpc.request({ type: 'get_state', id: 'timed-prompt' });
  await assert.rejects(duplicatePromptRequest(), (error) => error.code === 'duplicate_id');
  rpc.send({ type: 'test_control', step: 'ack' });
  await firstLateResponse.promise;
  await assert.rejects(duplicatePromptRequest(), (error) => error.code === 'duplicate_id');
  rpc.send({ type: 'test_control', step: 'error' });
  await secondLateResponse.promise;
  await assert.rejects(duplicatePromptRequest(), (error) => error.code === 'duplicate_id');
  rpc.send({ type: 'test_control', step: 'terminal' });
  await promptResult.promise;
  assert.deepEqual(await duplicatePromptRequest(), { reused: true });
  await rpc.close();
});

test('rejects pending RPC requests when the child exits unexpectedly', async (t) => {
  const source = `
    process.stdout.write(JSON.stringify({type:'ready', protocolVersion:1, supportedProtocolVersions:[1]}) + '\\n');
    process.stdin.on('data', () => process.exit(17));
  `;
  const rpc = startRpc(t, source);
  await rpc.ready;

  await assert.rejects(rpc.request({ type: 'get_state' }));
  assert.equal((await rpc.closed).code, 17);
});

test('drains a final correlated response before settling on child exit', async (t) => {
  const source = `
    process.stdout.write(JSON.stringify({type:'ready', protocolVersion:1, supportedProtocolVersions:[1]}) + '\\n');
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (part) => {
      input += part;
      const newline = input.indexOf('\\n');
      if (newline < 0) return;
      const request = JSON.parse(input.slice(0, newline));
      const response = {id:request.id, type:'response', command:request.type, success:true, data:{drained:true}};
      process.stdout.write(JSON.stringify(response) + '\\n', () => process.exit(23));
    });
  `;
  const rpc = startRpc(t, source);
  await rpc.ready;

  assert.deepEqual(await rpc.request({ type: 'get_state' }), { drained: true });
  assert.equal((await rpc.closed).code, 23);
});

test('drains stderr while returning only bounded non-content diagnostics', async (t) => {
  const source = `
    process.stderr.write('diagnostic-secret-'.repeat(1000));
    process.stdout.write(JSON.stringify({type:'ready', protocolVersion:1, supportedProtocolVersions:[1]}) + '\\n');
    process.stdin.on('end', () => {});
  `;
  const rpc = startRpc(t, source);
  await rpc.ready;

  const exit = await rpc.close();
  assert.equal(exit.stderrBytes, 4_096);
  assert.equal(exit.stderrTruncated, true);
  assert.equal('stderr' in exit, false);
});

test('rejects oversized outbound frames before writing', async (t) => {
  const source = `
    process.stdout.write(JSON.stringify({type:'ready', protocolVersion:1, supportedProtocolVersions:[1]}) + '\\n');
    process.stdin.on('end', () => {});
  `;
  const rpc = startRpc(t, source);
  await rpc.ready;

  await assert.rejects(
    rpc.request({ type: 'prompt', message: 'x'.repeat(1_048_576) }),
    (error) => error.code === 'frame_too_large',
  );
  await rpc.close();
});

test('contains spawn diagnostics and resolves closed after an executable is missing', async () => {
  const rpc = createOmpRpc({
    command: '/definitely-not-a-real-omp-executable',
    args: [],
    cwd,
  });
  await assert.rejects(rpc.ready, (error) => {
    assert.equal(error.code, 'spawn_failed');
    assert.equal(error.message.includes('/definitely-not-a-real-omp-executable'), false);
    return true;
  });
  const exit = await rpc.closed;
  assert.equal(exit.code, null);
  assert.equal(exit.signal, null);
  assert.equal(exit.stderrBytes, 0);
});

test('acknowledged prompts accept native late failures until their terminal result', async (t) => {
  const completion = eventWaiter((frame) => frame.type === 'prompt_result');
  const events = [];
  const source = `
    const { createInterface } = require('node:readline');
    process.stdout.write(JSON.stringify({type:'ready', protocolVersion:1, supportedProtocolVersions:[1]}) + '\\n');
    createInterface({input:process.stdin}).on('line', (line) => {
      const request = JSON.parse(line);
      if (request.type !== 'prompt') return;
      const frames = [
        {type:'response', id:request.id, command:'prompt', success:true, data:{agentInvoked:true}},
        {type:'response', id:request.id, command:'prompt', success:false, error:'native admission follow-up failure'},
        {type:'prompt_result', id:request.id, agentInvoked:true, status:'error', sessionSettled:true},
      ];
      process.stdout.write(frames.map(frame => JSON.stringify(frame)).join('\\n') + '\\n');
    });
  `;
  const rpc = startRpc(t, source, { onEvent(frame) { events.push(frame); completion.notify(frame); } });
  await rpc.request({ type: 'prompt', message: 'Handle the native failure' });
  assert.equal((await completion.promise).status, 'error');
  assert.equal(events.some((frame) => frame.type === 'rpc_frame_error'), false);
  assert.equal((await rpc.close()).code, 0);
});
