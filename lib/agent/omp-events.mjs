const PRESENTATION_METHODS = new Set(['notify', 'setStatus', 'setWidget', 'setTitle', 'set_editor_text', 'open_url']);
const APPROVE_LABELS = new Set(['Approve', 'Approve Once']);
const MAX_TOOL_DETAIL = 12 * 1024;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function boundedJson(value) {
  if (value === undefined || value === null) return null;
  let text;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    return null;
  }
  if (!text) return null;
  return text.length > MAX_TOOL_DETAIL ? `${text.slice(0, MAX_TOOL_DETAIL - 1)}…` : text;
}

function parseAgentQuestions(rawQuestions) {
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return null;
  const questions = [];
  for (const raw of rawQuestions) {
    if (!isRecord(raw) || typeof raw.question !== 'string' || !raw.question.trim()) return null;
    if (typeof raw.id !== 'string' || !raw.id) return null;
    const rawOptions = Array.isArray(raw.options) ? raw.options : [];
    const options = [];
    for (const option of rawOptions) {
      if (!isRecord(option) || typeof option.label !== 'string') return null;
      options.push({
        label: option.label,
        ...(typeof option.description === 'string' ? { description: option.description } : {}),
      });
    }
    if (new Set(options.map((option) => option.label)).size !== options.length) return null;
    questions.push({
      id: raw.id,
      header: typeof raw.header === 'string' ? raw.header : '',
      question: raw.question,
      options,
      multiSelect: raw.multi === true,
    });
  }
  return questions;
}

function parseSelectedOptions(value, options, multiSelect) {
  const labels = options.map((option) => option.label);
  if (!multiSelect) {
    return labels.includes(value)
      ? { selectedOptions: [value] }
      : { selectedOptions: [], ...(value ? { customInput: value } : {}) };
  }
  if (!value) return { selectedOptions: [] };
  if (labels.includes(value) && !value.includes(', ')) return { selectedOptions: [value] };
  if (value.includes(', ') && labels.some((label) => label.includes(', '))) {
    return { selectedOptions: [], customInput: value };
  }
  const parts = value.split(', ');
  if (parts.every((part) => labels.includes(part)) && new Set(parts).size === parts.length) {
    return { selectedOptions: parts };
  }
  return { selectedOptions: [], customInput: value };
}

function isNativeApproval(frame) {
  if (frame.method !== 'select' || typeof frame.title !== 'string') return null;
  const lines = frame.title.split('\n');
  const header = /^Allow tool: (.+)$/.exec(lines[0] ?? '');
  if (!header) return null;
  const optionsValid = Array.isArray(frame.options) && frame.options.every((option) => typeof option === 'string');
  const oneTime = optionsValid ? frame.options.filter((option) => APPROVE_LABELS.has(option)) : [];
  const deny = optionsValid ? frame.options.filter((option) => option === 'Deny') : [];
  return {
    tool: header[1],
    title: lines[0],
    detail: lines.slice(1).join('\n') || null,
    approveLabel: oneTime.length === 1 && deny.length === 1 ? oneTime[0] : null,
    denyLabel: deny.length === 1 ? deny[0] : null,
  };
}

function eventText(message) {
  if (!isRecord(message) || !Array.isArray(message.content)) return [];
  return message.content
    .map((block, index) => block?.type === 'text' && typeof block.text === 'string' ? { index, text: block.text } : null)
    .filter(Boolean);
}

function textEventId(messageId, index) {
  return `${messageId}:${index}`;
}

export function createOmpEventMapper({ emit, promptId, onPromptResult, onSessionSettled, onUiRequest, onProtocolError }) {
  const openText = new Map();
  const endedText = new Set();
  const startedTools = new Map();
  let nextToolId = 0;
  let costTotal = 0;
  let hasCost = false;
  let resultSeen = false;
  let hasError = false;
  let runFailed = false;
  const transcriptId = (id) => `${promptId}:${id}`;

  const startText = (messageId, index) => {
    const key = textEventId(messageId, index);
    if (openText.has(key) || endedText.has(key)) return key;
    openText.set(key, '');
    emit({ type: 'text-start', id: transcriptId(key) });
    return key;
  };

  const endText = (messageId, index, text) => {
    const key = textEventId(messageId, index);
    if (endedText.has(key)) return;
    if (!openText.has(key)) startText(messageId, index);
    emit({ type: 'text-end', id: transcriptId(key), text: typeof text === 'string' ? text : null });
    openText.delete(key);
    endedText.add(key);
  };

  const finishMessageText = (messageId, message) => {
    const blocks = eventText(message);
    const completedIndices = new Set(blocks.map(({ index }) => index));
    for (const { index, text } of blocks) endText(messageId, index, text);
    for (const key of openText.keys()) {
      if (!key.startsWith(`${messageId}:`)) continue;
      const index = Number(key.slice(messageId.length + 1));
      if (!completedIndices.has(index)) endText(messageId, index, '');
    }
    const usage = message?.usage?.cost?.total;
    if (message?.role === 'assistant' && typeof usage === 'number' && Number.isFinite(usage) && usage >= 0) {
      costTotal += usage;
      hasCost = true;
    }
  };

  const startTool = (frame) => {
    const toolId = typeof frame.toolCallId === 'string' && frame.toolCallId
      ? frame.toolCallId
      : `omp-tool-${++nextToolId}`;
    if (startedTools.has(toolId)) return toolId;
    const name = typeof frame.toolName === 'string' && frame.toolName ? frame.toolName : 'tool';
    startedTools.set(toolId, name);
    emit({
      type: 'tool-start',
      id: transcriptId(toolId),
      name,
      title: name,
      detail: boundedJson(frame.args),
    });
    return toolId;
  };

  return Object.freeze({
    handle(frame) {
      if (!isRecord(frame)) return;
      if (frame.type === 'agent_start') {
        runFailed = false;
        return;
      }
      if (frame.type === 'agent_end') {
        // Failed attempts that OMP retries have not yielded a final outcome.
        const yielded = frame.yielded === true || (frame.yielded === undefined && frame.isTerminal !== false);
        if (yielded && runFailed) hasError = true;
        return;
      }
      if (frame.type === 'session_settled' && resultSeen) {
        onSessionSettled?.();
        return;
      }
      if (frame.type === 'extension_ui_request') {
        onUiRequest(frame);
        return;
      }
      if (frame.type === 'rpc_frame_error') {
        onProtocolError();
        return;
      }
      if (frame.type === 'prompt_result') {
        if (frame.id !== promptId || resultSeen) return;
        resultSeen = true;
        onPromptResult({
          status: frame.status === 'completed' || frame.status === 'aborted' ? frame.status : 'error',
          agentInvoked: frame.agentInvoked === true,
          sessionSettled: frame.sessionSettled !== false,
        });
        return;
      }
      if (frame.type === 'tool_execution_start') {
        startTool(frame);
        return;
      }
      if (frame.type === 'tool_execution_end') {
        const id = typeof frame.toolCallId === 'string' && frame.toolCallId
          ? frame.toolCallId
          : `omp-tool-${++nextToolId}`;
        if (!startedTools.has(id)) startTool({ ...frame, toolCallId: id });
        emit({
          type: 'tool-end',
          id: transcriptId(id),
          ok: frame.isError !== true && frame.result?.isError !== true,
        });
        startedTools.delete(id);
        return;
      }
      if (frame.type === 'message_update') {
        const messageId = typeof frame.messageId === 'string' ? frame.messageId : null;
        const update = frame.assistantMessageEvent;
        if (!messageId || frame.message?.role !== 'assistant' || !isRecord(update)) return;
        const contentIndex = Number.isInteger(update.contentIndex) && update.contentIndex >= 0 ? update.contentIndex : 0;
        const key = textEventId(messageId, contentIndex);
        if (update.type === 'text_start') {
          startText(messageId, contentIndex);
        } else if (update.type === 'text_delta' && typeof update.delta === 'string') {
          startText(messageId, contentIndex);
          if (update.delta) {
            emit({ type: 'text-delta', id: transcriptId(key), text: update.delta });
            openText.set(key, `${openText.get(key) ?? ''}${update.delta}`);
          }
        } else if (update.type === 'text_end') {
          startText(messageId, contentIndex);
          openText.set(key, typeof update.content === 'string' ? update.content : openText.get(key) ?? '');
        }
        return;
      }
      if (frame.type === 'message_end' && frame.message?.role === 'assistant' && typeof frame.messageId === 'string') {
        runFailed = frame.message.stopReason === 'error';
        finishMessageText(frame.messageId, frame.message);
      }
    },
    get costUsd() {
      return hasCost ? costTotal : null;
    },
    get hasError() {
      return hasError;
    },
  });
}

export function createOmpUiBridge({ rpc, askUser, requestPermission, signal, onFatal }) {
  const seenIds = new Set();
  const pending = new Map();
  let closed = false;

  const dismiss = (id) => {
    const dialog = pending.get(id);
    if (dialog) dialog.cancel(true);
  };

  const cancelAll = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', cancelAll);
    for (const dialog of pending.values()) dialog.cancel();
  };

  signal.addEventListener('abort', cancelAll, { once: true });
  if (signal.aborted) cancelAll();
  void rpc.closed.then(cancelAll);

  const sendResponse = (id, fields) => {
    if (closed || signal.aborted) return;
    try {
      rpc.send({ type: 'extension_ui_response', id, ...fields });
    } catch {
      cancelAll();
    }
  };

  const beginDialog = (id) => {
    const dialog = { cancelled: null, cancel: null, isCancelled: false, controller: new AbortController() };
    dialog.cancelled = new Promise((resolve) => {
      dialog.cancel = (remote = false) => {
        if (dialog.isCancelled) return;
        dialog.isCancelled = true;
        resolve({ kind: 'cancelled', suppress: remote });
        dialog.controller.abort();
      };
    });
    pending.set(id, dialog);
    return dialog;
  };
  const requestAnswers = async (questions, requestSignal) => {
    if (!questions || new Set(questions.map((question) => question.question)).size !== questions.length) {
      return { kind: 'cancelled' };
    }
    const uiQuestions = questions.map(({ id: _id, ...question }) => question);
    const answers = await askUser(uiQuestions, requestSignal);
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return { kind: 'cancelled' };
    return { kind: 'answered', answers };
  };

  const ask = async (questions, requestSignal) => {
    const result = await requestAnswers(questions, requestSignal);
    if (result.kind === 'cancelled') return result;
    const encoded = questions.map((question) => {
      const value = result.answers[question.question];
      if (typeof value !== 'string') return null;
      return { id: question.id, ...parseSelectedOptions(value, question.options, question.multiSelect) };
    });
    if (encoded.some((answer) => answer === null)) return { kind: 'cancelled' };
    return { kind: 'answered', fields: { answers: encoded } };
  };

  const answerRequest = async (frame, dialog) => {
    if (dialog.isCancelled) return { kind: 'cancelled', suppress: true };
    const requestSignal = dialog.controller.signal;
    const nativeApproval = isNativeApproval(frame);
    if (nativeApproval) {
      const approved = await requestPermission({
        tool: nativeApproval.tool,
        title: nativeApproval.title,
        detail: nativeApproval.detail,
      }, requestSignal);
      if (approved === true && nativeApproval.approveLabel) {
        return { kind: 'answered', fields: { value: nativeApproval.approveLabel } };
      }
      if (nativeApproval.denyLabel) {
        return { kind: 'answered', fields: { value: nativeApproval.denyLabel } };
      }
      return { kind: 'cancelled' };
    }
    if (frame.method === 'ask') return ask(parseAgentQuestions(frame.questions), requestSignal);
    if (frame.method === 'select') {
      if (!Array.isArray(frame.options) || !frame.options.every((option) => typeof option === 'string') ||
        new Set(frame.options).size !== frame.options.length) {
        return { kind: 'cancelled' };
      }
      const title = typeof frame.title === 'string' ? frame.title : 'Choose an option';
      const question = {
        id: frame.id,
        header: title,
        question: title,
        options: frame.options.map((label, index) => ({
          label,
          ...(typeof frame.optionDetails?.[index]?.description === 'string'
            ? { description: frame.optionDetails[index].description }
            : {}),
        })),
        multiSelect: false,
      };
      const result = await requestAnswers([question], requestSignal);
      if (result.kind === 'cancelled') return result;
      const answer = result.answers[title];
      return typeof answer === 'string' && frame.options.includes(answer)
        ? { kind: 'answered', fields: { value: answer } }
        : { kind: 'cancelled' };
    }
    if (frame.method === 'confirm') {
      const question = {
        id: frame.id,
        header: typeof frame.title === 'string' ? frame.title : '',
        question: [frame.title, frame.message].filter((value) => typeof value === 'string' && value).join('\n'),
        options: [{ label: 'Yes' }, { label: 'No' }],
        multiSelect: false,
      };
      const result = await ask([question], requestSignal);
      if (result.kind === 'cancelled') return result;
      const selection = result.fields.answers[0]?.selectedOptions?.[0];
      return { kind: 'answered', fields: { confirmed: selection === 'Yes' } };
    }
    if (frame.method === 'input' || frame.method === 'editor') {
      if (frame.secret === true) return { kind: 'cancelled' };
      const question = {
        id: frame.id,
        header: typeof frame.title === 'string' ? frame.title : '',
        question: typeof frame.title === 'string' ? frame.title : 'Enter a value',
        options: [],
        multiSelect: false,
      };
      const result = await ask([question], requestSignal);
      if (result.kind === 'cancelled') return result;
      const answer = result.fields.answers[0]?.customInput ?? '';
      return { kind: 'answered', fields: { value: answer } };
    }
    return { kind: 'cancelled' };
  };

  const handle = (frame) => {
    if (!isRecord(frame) || closed || signal.aborted) return;
    if (frame.method === 'cancel') {
      if (typeof frame.targetId === 'string') dismiss(frame.targetId);
      return;
    }
    if (PRESENTATION_METHODS.has(frame.method)) return;
    if (typeof frame.id !== 'string' || !frame.id) {
      onFatal();
      return;
    }
    if (seenIds.has(frame.id)) return;
    seenIds.add(frame.id);
    const dialog = beginDialog(frame.id);
    const answerTask = Promise.resolve().then(() => answerRequest(frame, dialog));
    void Promise.race([answerTask, dialog.cancelled])
      .then((result) => {
        if (dialog.isCancelled) return;
        if (result.kind === 'answered') sendResponse(frame.id, result.fields);
        else if (!result.suppress && !closed && !signal.aborted) sendResponse(frame.id, { cancelled: true });
      })
      .catch(() => {
        if (!closed && !signal.aborted) sendResponse(frame.id, { cancelled: true });
      })
      .finally(() => pending.delete(frame.id));
  };

  return Object.freeze({ handle, close: cancelAll });
}
