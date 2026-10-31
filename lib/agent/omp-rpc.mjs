import { spawn } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { TextDecoder } from 'node:util';

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_GRACEFUL_CLOSE_TIMEOUT_MS = 5_000;
const DEFAULT_TERMINATION_GRACE_MS = 300;
const DEFAULT_MAX_FRAME_BYTES = 1_048_576;
const DEFAULT_MAX_REASSEMBLED_FRAME_BYTES = 64 * 1024 * 1024;
const MAX_RPC_CHUNKS = 4_096;
const MAX_STDERR_DIAGNOSTIC_BYTES = 4_096;
const MAX_STDIN_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_PENDING_REQUESTS = 256;
const MAX_REQUEST_ID_LENGTH = 256;

function rpcError(code, message) {
  const error = new Error(message);
  error.name = 'OmpRpcError';
  error.code = code;
  return error;
}

function timeoutValue(value, fallback, name) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive integer`);
  }
  return value;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateFrame(frame) {
  if (!isRecord(frame)) throw rpcError('invalid_frame', 'Invalid Oh My Pi RPC frame');
  const descriptor = Object.getOwnPropertyDescriptor(frame, 'type');
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value') ||
    typeof descriptor.value !== 'string' || descriptor.value.length === 0) {
    throw rpcError('invalid_frame', 'Invalid Oh My Pi RPC frame');
  }
}

function safeResponseError() {
  return rpcError('command_failed', 'Oh My Pi RPC command failed');
}

/**
 * @param {{ command: string, args: string[], cwd: string, signal?: AbortSignal, onEvent?: (frame: Record<string, unknown>) => unknown, startupTimeoutMs?: number, requestTimeoutMs?: number, gracefulCloseTimeoutMs?: number, terminationGraceMs?: number }} options
 * @returns {{ ready: Promise<Record<string, unknown>>, request: (frame: Record<string, unknown>) => Promise<unknown>, send: (frame: Record<string, unknown>) => void, close: () => Promise<{code: number|null, signal: string|null, aborted: boolean, stderrBytes: number, stderrTruncated: boolean}>, closed: Promise<{code: number|null, signal: string|null, aborted: boolean, stderrBytes: number, stderrTruncated: boolean}> }}
 */
export function createOmpRpc({
  command,
  args,
  cwd,
  signal,
  onEvent,
  startupTimeoutMs,
  requestTimeoutMs,
  gracefulCloseTimeoutMs,
  terminationGraceMs,
}) {
  if (typeof command !== 'string' || command.length === 0 || !path.isAbsolute(command) || command.includes('\0')) {
    throw new TypeError('command must be an absolute resolved executable path');
  }
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
    throw new TypeError('args must be an array of strings');
  }
  if (typeof cwd !== 'string' || cwd.length === 0 || cwd.includes('\0')) {
    throw new TypeError('cwd must be a non-empty path');
  }
  if (signal !== undefined && (!signal || typeof signal.addEventListener !== 'function' || typeof signal.aborted !== 'boolean')) {
    throw new TypeError('signal must be an AbortSignal');
  }
  if (onEvent !== undefined && typeof onEvent !== 'function') {
    throw new TypeError('onEvent must be a function');
  }

  const startupBudgetMs = timeoutValue(startupTimeoutMs, DEFAULT_STARTUP_TIMEOUT_MS, 'startupTimeoutMs');
  const requestBudgetMs = timeoutValue(requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, 'requestTimeoutMs');
  const gracefulCloseBudgetMs = timeoutValue(gracefulCloseTimeoutMs, DEFAULT_GRACEFUL_CLOSE_TIMEOUT_MS, 'gracefulCloseTimeoutMs');
  const terminationBudgetMs = timeoutValue(terminationGraceMs, DEFAULT_TERMINATION_GRACE_MS, 'terminationGraceMs');

  let child = null;
  let readyFrame = null;
  let readySettled = false;
  let closedSettled = false;
  let closing = false;
  let aborted = false;
  let fatalError = null;
  let observedExit = null;
  let startupTimer = null;
  let closePromise = null;
  let terminationPromise = null;
  let stdoutBuffer = Buffer.alloc(0);
  let stdoutBufferLength = 0;
  let maxFrameBytes = DEFAULT_MAX_FRAME_BYTES;
  let maxReassembledFrameBytes = DEFAULT_MAX_REASSEMBLED_FRAME_BYTES;
  let v2Enabled = false;
  let protocolNegotiationId = null;
  let chunkAssembly = null;
  let stderrBytes = 0;
  let stderrTruncated = false;
  const pending = new Map();
  const retiredIds = new Map();
  const activePromptIds = new Set();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const startupDeadline = Date.now() + startupBudgetMs;

  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  // The transport may be used through request() without separately awaiting ready.
  ready.catch(() => {});

  let resolveClosed;
  const closed = new Promise((resolve) => {
    resolveClosed = resolve;
  });

  const exitInfo = () => ({
    code: observedExit?.code ?? null,
    signal: observedExit?.signal ?? null,
    aborted,
    stderrBytes,
    stderrTruncated,
  });

  function settleReadyFailure(error) {
    if (readySettled) return;
    readySettled = true;
    clearTimeout(startupTimer);
    startupTimer = null;
    rejectReady(error);
  }

  function settleReadySuccess(frame) {
    if (readySettled) return;
    readySettled = true;
    clearTimeout(startupTimer);
    startupTimer = null;
    resolveReady(frame);
  }

  function settleClosed() {
    if (closedSettled) return;
    closedSettled = true;
    retiredIds.clear();
    activePromptIds.clear();
    clearTimeout(startupTimer);
    startupTimer = null;
    signal?.removeEventListener('abort', handleAbort);
    resolveClosed(exitInfo());
  }

  function rejectPending(error) {
    for (const [id, request] of pending) {
      clearTimeout(request.timer);
      request.reject(error);
      pending.delete(id);
    }
  }

  function processGroupExists() {
    if (!child?.pid) return false;
    if (process.platform === 'win32') return child.exitCode === null && child.signalCode === null;
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch (error) {
      return error?.code === 'EPERM';
    }
  }

  function signalProcessGroup(signalName) {
    if (!child?.pid) return;
    try {
      if (process.platform === 'win32') child.kill(signalName);
      else process.kill(-child.pid, signalName);
    } catch (error) {
      if (error?.code !== 'ESRCH' && error?.code !== 'EPERM') {
        // A failed signal must not leak OS error text to callers.
      }
    }
  }

  async function waitForCloseOrTimeout(timeoutMs) {
    if (closedSettled) return;
    let timer;
    await Promise.race([
      closed,
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    clearTimeout(timer);
  }
  async function waitForGroupExit(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (processGroupExists() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(40, Math.max(1, deadline - Date.now()))));
    }
    return !processGroupExists();
  }

  function beginGroupTermination() {
    if (terminationPromise) return terminationPromise;
    if (!child?.pid) return Promise.resolve();
    terminationPromise = (async () => {
      signalProcessGroup('SIGTERM');
      if (!(await waitForGroupExit(terminationBudgetMs))) {
        signalProcessGroup('SIGKILL');
        await waitForGroupExit(terminationBudgetMs);
      }
    })();
    terminationPromise.catch(() => {});
    return terminationPromise;
  }

  function makeFrameError(message, fatal = false) {
    const frame = { type: 'rpc_frame_error', error: message };
    dispatchEvent(frame);
    if (fatal) failTransport('protocol_error', 'Oh My Pi RPC protocol error');
  }

  function dispatchEvent(frame) {
    if (typeof onEvent !== 'function' || aborted || closedSettled) return;
    try {
      const result = onEvent(frame);
      if (result && typeof result.then === 'function') {
        Promise.resolve(result).catch(() => {
          failTransport('event_handler_failed', 'Oh My Pi RPC event handler failed');
        });
      }
    } catch {
      failTransport('event_handler_failed', 'Oh My Pi RPC event handler failed');
    }
  }

  function failTransport(code, message) {
    if (fatalError || closedSettled) return;
    fatalError = rpcError(code, message);
    settleReadyFailure(fatalError);
    rejectPending(fatalError);
    closing = true;
    try {
      if (child?.stdin && !child.stdin.destroyed && child.stdin.writable) child.stdin.end();
    } catch {
      // Process termination below remains authoritative.
    }
    beginGroupTermination();
  }

  function writeJsonLine(frame) {
    if (!child || closedSettled || closing || aborted) {
      throw rpcError('closed', 'Oh My Pi RPC transport is closed');
    }
    let json;
    try {
      json = JSON.stringify(frame);
    } catch {
      throw rpcError('invalid_frame', 'Invalid Oh My Pi RPC frame');
    }
    if (typeof json !== 'string') throw rpcError('invalid_frame', 'Invalid Oh My Pi RPC frame');
    const bytes = Buffer.from(`${json}\n`, 'utf8');
    if (bytes.byteLength > maxFrameBytes) {
      throw rpcError('frame_too_large', 'Oh My Pi RPC request exceeded the transport limit');
    }
    if (child.stdin.destroyed || !child.stdin.writable) {
      throw rpcError('closed', 'Oh My Pi RPC transport is closed');
    }
    if (child.stdin.writableLength + bytes.byteLength > MAX_STDIN_BUFFER_BYTES) {
      failTransport('input_backpressure', 'Oh My Pi RPC input buffer exceeded its limit');
      throw rpcError('input_backpressure', 'Oh My Pi RPC input buffer exceeded its limit');
    }
    try {
      child.stdin.write(bytes, (error) => {
        if (error && !closing && !closedSettled) {
          failTransport('write_failed', 'Unable to write to Oh My Pi RPC process');
        }
      });
    } catch {
      failTransport('write_failed', 'Unable to write to Oh My Pi RPC process');
      throw rpcError('write_failed', 'Unable to write to Oh My Pi RPC process');
    }
  }

  function sendRequest(frame, id, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (fatalError) {
        reject(fatalError);
        return;
      }
      const isPrompt = frame.type === 'prompt' || frame.type === 'abort_and_prompt';
      if (pending.has(id) || retiredIds.has(id) || activePromptIds.has(id)) {
        reject(rpcError('duplicate_id', 'Oh My Pi RPC request id is already pending or active'));
        return;
      }
      if (pending.size >= MAX_PENDING_REQUESTS ||
        (isPrompt && activePromptIds.size >= MAX_PENDING_REQUESTS)) {
        reject(rpcError('too_many_requests', 'Too many pending Oh My Pi RPC requests'));
        return;
      }
      const outgoing = { ...frame, id };
      let json;
      let bytes;
      try {
        json = JSON.stringify(outgoing);
        if (typeof json !== 'string') throw new Error('not serializable');
        bytes = Buffer.from(`${json}\n`, 'utf8');
      } catch {
        reject(rpcError('invalid_frame', 'Invalid Oh My Pi RPC frame'));
        return;
      }
      if (bytes.byteLength > maxFrameBytes) {
        reject(rpcError('frame_too_large', 'Oh My Pi RPC request exceeded the transport limit'));
        return;
      }
      const timer = setTimeout(() => {
        const request = pending.get(id);
        if (!request) return;
        pending.delete(id);
        if (request.isPrompt) activePromptIds.delete(id);
        if (retiredIds.size >= MAX_PENDING_REQUESTS) {
          failTransport('retired_id_limit', 'Too many timed-out Oh My Pi RPC requests');
        } else {
          retiredIds.set(id, { isPrompt: request.isPrompt, acknowledged: false });
        }
        reject(rpcError('request_timeout', 'Oh My Pi RPC command timed out'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, isPrompt });
      if (isPrompt) activePromptIds.add(id);
      try {
        if (!child || child.stdin.destroyed || !child.stdin.writable || closing || aborted) {
          throw rpcError('closed', 'Oh My Pi RPC transport is closed');
        }
        if (child.stdin.writableLength + bytes.byteLength > MAX_STDIN_BUFFER_BYTES) {
          throw rpcError('input_backpressure', 'Oh My Pi RPC input buffer exceeded its limit');
        }
        child.stdin.write(bytes, (error) => {
          if (error && !closing && !closedSettled) {
            failTransport('write_failed', 'Unable to write to Oh My Pi RPC process');
          }
        });
      } catch (error) {
        pending.delete(id);
        if (isPrompt) activePromptIds.delete(id);
        clearTimeout(timer);
        if (error?.code === 'input_backpressure') {
          failTransport('input_backpressure', 'Oh My Pi RPC input buffer exceeded its limit');
        }
        reject(error?.code ? error : rpcError('write_failed', 'Unable to write to Oh My Pi RPC process'));
      }
    });
  }

  function handleResponse(frame) {
    const id = typeof frame.id === 'string' ? frame.id : null;
    if (id && retiredIds.has(id)) {
      const retired = retiredIds.get(id);
      const terminalFailure = frame.success === false;
      const localCompletion = frame.success === true && frame.data?.agentInvoked === false;
      if (!retired.isPrompt || (!retired.acknowledged && (terminalFailure || localCompletion))) {
        retiredIds.delete(id);
      } else if (retired.isPrompt && frame.success === true) {
        retiredIds.set(id, { ...retired, acknowledged: true });
      }
      makeFrameError('Received a response for a timed-out RPC request');
      return;
    }
    const request = id ? pending.get(id) : null;
    if (!request) {
      if (id && activePromptIds.has(id) && frame.success === false &&
        (frame.command === 'prompt' || frame.command === 'abort_and_prompt')) {
        dispatchEvent(frame);
        return;
      }
      makeFrameError('Received an uncorrelated Oh My Pi RPC response');
      return;
    }
    pending.delete(id);
    clearTimeout(request.timer);
    if (frame.success === true) {
      if (id === protocolNegotiationId) v2Enabled = true;
      if (request.isPrompt && frame.data?.agentInvoked === false) activePromptIds.delete(id);
      request.resolve(frame.data);
    } else {
      if (request.isPrompt) activePromptIds.delete(id);
      request.reject(safeResponseError());
    }
  }

  function handleLogicalFrame(frame) {
    if (frame.type === 'response') {
      handleResponse(frame);
      return;
    }
    if (frame.type === 'ready') {
      makeFrameError('Received an unexpected Oh My Pi RPC ready frame', true);
      return;
    }
    if (frame.type === 'rpc_frame_error') {
      dispatchEvent(frame);
      failTransport('remote_frame_error', 'Oh My Pi reported an RPC frame error');
      return;
    }
    if (frame.type === 'prompt_result' && typeof frame.id === 'string') {
      retiredIds.delete(frame.id);
      activePromptIds.delete(frame.id);
    }
    // prompt_result is deliberately an event, even when its id matches a completed prompt request.
    dispatchEvent(frame);
  }

  function parseLogicalBytes(bytes) {
    let text;
    try {
      text = decoder.decode(bytes);
    } catch {
      makeFrameError('Oh My Pi RPC frame was not valid UTF-8', true);
      return null;
    }
    let frame;
    try {
      frame = JSON.parse(text);
      validateFrame(frame);
    } catch {
      makeFrameError('Oh My Pi RPC frame was not valid JSON', true);
      return null;
    }
    return frame;
  }

  function handleChunk(frame) {
    if (!v2Enabled) {
      makeFrameError('Received an Oh My Pi RPC chunk before v2 negotiation', true);
      return;
    }
    const chunkId = frame.chunkId;
    const index = frame.index;
    const count = frame.count;
    const byteLength = frame.byteLength;
    const data = frame.data;
    if (
      typeof chunkId !== 'string' || chunkId.length === 0 || chunkId.length > MAX_REQUEST_ID_LENGTH ||
      !Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(count) || count <= 0 ||
      count > MAX_RPC_CHUNKS || index >= count ||
      !Number.isSafeInteger(byteLength) || byteLength <= 0 || byteLength > maxReassembledFrameBytes ||
      typeof data !== 'string' || data.length === 0 || data.length % 4 !== 0 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)
    ) {
      makeFrameError('Invalid Oh My Pi RPC chunk sequence', true);
      return;
    }
    const part = Buffer.from(data, 'base64');
    if (part.byteLength === 0 || part.toString('base64') !== data) {
      makeFrameError('Invalid Oh My Pi RPC chunk sequence', true);
      return;
    }
    if (!chunkAssembly) {
      if (index !== 0) {
        makeFrameError('Invalid Oh My Pi RPC chunk sequence', true);
        return;
      }
      chunkAssembly = {
        chunkId,
        nextIndex: 0,
        count,
        byteLength,
        written: 0,
        bytes: Buffer.alloc(byteLength),
      };
    }
    const assembly = chunkAssembly;
    if (
      assembly.chunkId !== chunkId || assembly.nextIndex !== index ||
      assembly.count !== count || assembly.byteLength !== byteLength ||
      assembly.written + part.byteLength > assembly.byteLength
    ) {
      chunkAssembly = null;
      makeFrameError('Invalid Oh My Pi RPC chunk sequence', true);
      return;
    }
    part.copy(assembly.bytes, assembly.written);
    assembly.written += part.byteLength;
    assembly.nextIndex += 1;
    if (assembly.nextIndex < assembly.count) {
      if (assembly.written >= assembly.byteLength) {
        chunkAssembly = null;
        makeFrameError('Invalid Oh My Pi RPC chunk sequence', true);
      }
      return;
    }
    chunkAssembly = null;
    if (assembly.written !== assembly.byteLength) {
      makeFrameError('Invalid Oh My Pi RPC chunk sequence', true);
      return;
    }
    const logicalFrame = parseLogicalBytes(assembly.bytes);
    if (!logicalFrame) return;
    if (logicalFrame.type === 'rpc_chunk') {
      makeFrameError('Nested Oh My Pi RPC chunk frame is invalid', true);
      return;
    }
    handleLogicalFrame(logicalFrame);
  }

  function handleFrame(frame) {
    if (!readyFrame) {
      if (frame.type !== 'ready') {
        makeFrameError('Oh My Pi RPC process did not send a ready frame', true);
        return;
      }
      if (frame.protocolVersion !== undefined && frame.protocolVersion !== 1) {
        makeFrameError('Unsupported Oh My Pi RPC protocol version', true);
        return;
      }
      if (frame.supportedProtocolVersions !== undefined &&
        (!Array.isArray(frame.supportedProtocolVersions) || frame.supportedProtocolVersions.some((version) => !Number.isSafeInteger(version)))) {
        makeFrameError('Invalid Oh My Pi RPC ready frame', true);
        return;
      }
      if (frame.maxFrameBytes !== undefined && (!Number.isSafeInteger(frame.maxFrameBytes) || frame.maxFrameBytes < 2)) {
        makeFrameError('Invalid Oh My Pi RPC ready frame', true);
        return;
      }
      if (frame.maxReassembledFrameBytes !== undefined &&
        (!Number.isSafeInteger(frame.maxReassembledFrameBytes) || frame.maxReassembledFrameBytes <= 0)) {
        makeFrameError('Invalid Oh My Pi RPC ready frame', true);
        return;
      }
      readyFrame = frame;
      maxFrameBytes = Math.min(frame.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES, DEFAULT_MAX_FRAME_BYTES);
      maxReassembledFrameBytes = Math.min(
        frame.maxReassembledFrameBytes ?? DEFAULT_MAX_REASSEMBLED_FRAME_BYTES,
        DEFAULT_MAX_REASSEMBLED_FRAME_BYTES,
      );
      const supportsV2 = frame.supportedProtocolVersions?.includes(2) === true;
      if (!supportsV2) {
        settleReadySuccess(frame);
        return;
      }
      const timeLeft = startupDeadline - Date.now();
      if (timeLeft <= 0) {
        failTransport('startup_timeout', 'Oh My Pi RPC startup timed out');
        return;
      }
      protocolNegotiationId = `openslide-${randomUUID()}`;
      sendRequest({ type: 'negotiate_protocol', protocolVersion: 2 }, protocolNegotiationId, timeLeft)
        .then(() => {
          if (fatalError || closing || closedSettled) return;
          settleReadySuccess(frame);
        })
        .catch(() => {
          failTransport('protocol_negotiation_failed', 'Unable to negotiate Oh My Pi RPC protocol');
        });
      return;
    }
    if (chunkAssembly && frame.type !== 'rpc_chunk') {
      makeFrameError('Interrupted Oh My Pi RPC chunk sequence', true);
      return;
    }
    if (frame.type === 'rpc_chunk') {
      handleChunk(frame);
      return;
    }
    handleLogicalFrame(frame);
  }

  function handleStdout(data) {
    if (fatalError || closedSettled) return;
    let offset = 0;
    while (offset < data.byteLength) {
      const newlineIndex = data.indexOf(0x0a, offset);
      const hasNewline = newlineIndex !== -1;
      const segmentEnd = hasNewline ? newlineIndex + 1 : data.byteLength;
      const segment = data.subarray(offset, segmentEnd);
      const frameLength = stdoutBufferLength + segment.byteLength;
      if (frameLength > maxFrameBytes || (!hasNewline && frameLength >= maxFrameBytes)) {
        makeFrameError('Oh My Pi RPC frame exceeded the transport limit', true);
        return;
      }
      if (stdoutBuffer.byteLength < frameLength) {
        let capacity = Math.min(maxFrameBytes, Math.max(4_096, stdoutBuffer.byteLength));
        while (capacity < frameLength) capacity = Math.min(maxFrameBytes, capacity * 2);
        const nextBuffer = Buffer.allocUnsafe(capacity);
        stdoutBuffer.copy(nextBuffer, 0, 0, stdoutBufferLength);
        stdoutBuffer = nextBuffer;
      }
      segment.copy(stdoutBuffer, stdoutBufferLength);
      stdoutBufferLength = frameLength;
      offset = segmentEnd;
      if (!hasNewline) return;

      const line = stdoutBuffer.subarray(0, stdoutBufferLength - 1);
      stdoutBufferLength = 0;
      if (line.byteLength === 0) {
        makeFrameError('Oh My Pi RPC frame was empty', true);
        return;
      }
      const frame = parseLogicalBytes(line);
      if (!frame) return;
      handleFrame(frame);
      if (fatalError) return;
    }
  }

  function handleAbort() {
    if (closedSettled || aborted) return;
    aborted = true;
    closing = true;
    const error = rpcError('aborted', 'Oh My Pi RPC process was aborted');
    settleReadyFailure(error);
    rejectPending(error);
    try {
      if (child?.stdin && !child.stdin.destroyed && child.stdin.writable) child.stdin.end();
    } catch {
      // Group termination below is authoritative.
    }
    beginGroupTermination();
  }

  async function finishFromClose(code, exitSignal) {
    if (stdoutBufferLength > 0 || chunkAssembly) {
      if (!fatalError) makeFrameError('Oh My Pi RPC process closed with an incomplete frame', true);
    }
    observedExit = { code, signal: exitSignal };
    if (!readySettled) {
      settleReadyFailure(fatalError ?? rpcError('process_closed', 'Oh My Pi RPC process closed before becoming ready'));
    }
    rejectPending(fatalError ?? rpcError('process_closed', 'Oh My Pi RPC process closed before responding'));
    await beginGroupTermination().catch(() => {});
    settleClosed();
  }

  function createTransport() {
    return {
      ready,
      request(frame) {
        try {
          validateFrame(frame);
        } catch (error) {
          return Promise.reject(error);
        }
        const requestedId = frame.id;
        if (requestedId !== undefined && requestedId !== null &&
          (typeof requestedId !== 'string' || requestedId.length === 0 || requestedId.length > MAX_REQUEST_ID_LENGTH)) {
          return Promise.reject(rpcError('invalid_id', 'Invalid Oh My Pi RPC request id'));
        }
        const id = typeof requestedId === 'string' ? requestedId : `openslide-${randomUUID()}`;
        return ready.then(() => {
          if (closing || aborted || closedSettled) throw rpcError('closed', 'Oh My Pi RPC transport is closed');
          return sendRequest(frame, id, requestBudgetMs);
        });
      },
      send(frame) {
        validateFrame(frame);
        const canAnswerStartup = !readySettled &&
          frame.type === 'extension_ui_response';
        if (!readyFrame || (!readySettled && !canAnswerStartup) || closing || aborted || closedSettled) {
          throw rpcError('not_ready', 'Oh My Pi RPC transport is not ready');
        }
        writeJsonLine(frame);
      },
      close() {
        if (closePromise) return closePromise;
        closePromise = (async () => {
          if (!child) return closed;
          if (closedSettled) {
            if (terminationPromise) await terminationPromise;
            else await beginGroupTermination();
            return closed;
          }
          closing = true;
          try {
            if (!child.stdin.destroyed && child.stdin.writable) child.stdin.end();
          } catch {
            // Continue to bounded group termination.
          }
          await waitForCloseOrTimeout(gracefulCloseBudgetMs);
          await beginGroupTermination();
          if (!closedSettled) await closed;
          return closed;
        })();
        closePromise.catch(() => {});
        return closePromise;
      },
      closed,
    };
  }

  const transport = createTransport();
  if (signal?.aborted) {
    aborted = true;
    settleReadyFailure(rpcError('aborted', 'Oh My Pi RPC process was aborted'));
    settleClosed();
    return transport;
  }

  startupTimer = setTimeout(() => {
    failTransport('startup_timeout', 'Oh My Pi RPC startup timed out');
  }, startupBudgetMs);

  try {
    child = spawn(command, [...args], {
      cwd,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch {
    settleReadyFailure(rpcError('spawn_failed', 'Unable to start Oh My Pi RPC process'));
    settleClosed();
    return transport;
  }

  child.stdout.on('data', handleStdout);
  child.stdout.on('error', () => {
    failTransport('stdout_failed', 'Unable to read from Oh My Pi RPC process');
  });
  child.stderr.on('data', (data) => {
    if (stderrBytes + data.byteLength > MAX_STDERR_DIAGNOSTIC_BYTES) stderrTruncated = true;
    stderrBytes = Math.min(MAX_STDERR_DIAGNOSTIC_BYTES, stderrBytes + data.byteLength);
  });
  child.stderr.on('error', () => {
    if (!closing && !closedSettled) failTransport('stderr_failed', 'Unable to read Oh My Pi RPC diagnostics');
  });
  child.stdin.on('error', () => {
    if (!closing && !closedSettled) failTransport('stdin_failed', 'Unable to write to Oh My Pi RPC process');
  });
  child.on('error', () => {
    if (!child.pid) {
      settleReadyFailure(rpcError('spawn_failed', 'Unable to start Oh My Pi RPC process'));
      rejectPending(rpcError('spawn_failed', 'Unable to start Oh My Pi RPC process'));
      observedExit = { code: null, signal: null };
      settleClosed();
      return;
    }
    failTransport('process_error', 'Oh My Pi RPC process failed');
  });
  child.on('spawn', () => {
    if (closing || aborted || fatalError) beginGroupTermination();
  });
  child.on('exit', (code, exitSignal) => {
    observedExit = { code, signal: exitSignal };
    closing = true;
    beginGroupTermination();
  });
  child.on('close', finishFromClose);
  signal?.addEventListener('abort', handleAbort, { once: true });
  if (signal?.aborted) handleAbort();

  return transport;
}
