/**
 * Responses API 适配
 *
 * Cursor 对 GPT、Claude-Opus 等模型使用 /v1/responses 格式。
 * 本模块负责在 Responses 与 Chat Completions 两种表示之间做双向转换。
 */

import { JsonDict, genId } from '../utils/http';

// ═══════════════════════════════════════════════════════════
//  请求转换: Responses → CC
// ═══════════════════════════════════════════════════════════

export function responsesToCc(payload: JsonDict): JsonDict {
  const messages: JsonDict[] = [];
  if (payload.instructions) {
    messages.push({ role: 'system', content: payload.instructions });
  }
  const inputData = payload.input || [];
  if (typeof inputData === 'string') {
    messages.push({ role: 'user', content: inputData });
  } else if (Array.isArray(inputData)) {
    convertInputItems(inputData, messages);
  }
  const result: JsonDict = {
    model: payload.model || '',
    messages,
    stream: payload.stream || false,
  };
  copyRequestOptions(payload, result);
  return result;
}

export function ccToResponsesRequest(payload: JsonDict): JsonDict {
  const instructions: string[] = [];
  const inputItems: JsonDict[] = [];
  for (const message of (payload.messages || [])) {
    appendResponsesInputItem(message, instructions, inputItems);
  }
  const result: JsonDict = {
    model: payload.model || '',
    input: inputItems,
    stream: payload.stream || false,
  };
  if (instructions.length) result.instructions = instructions.join('\n\n');
  copyResponsesRequestOptions(payload, result);
  return result;
}

// ═══════════════════════════════════════════════════════════
//  非流式响应转换: CC → Responses
// ═══════════════════════════════════════════════════════════

export function ccToResponses(ccResp: JsonDict, model = ''): JsonDict {
  const choice = (ccResp.choices || [{}])[0];
  const message = choice.message || {};
  const finishReason = choice.finish_reason || 'stop';
  return {
    id: ccResp.id || genId('resp_'),
    object: 'response',
    status: responseStatusFromFinishReason(finishReason),
    model: model || ccResp.model || '',
    output: buildResponsesOutput(message),
    usage: buildResponsesUsage(ccResp.usage || {}),
  };
}

export function responsesToCcResponse(responseData: JsonDict, model = ''): JsonDict {
  const outputItems = responseData.output || [];
  const [contentText, reasoningText, toolCalls] = collectCcPartsFromResponsesOutput(outputItems);
  const finishReason = ccFinishReasonFromResponses(responseData, toolCalls);
  const message: JsonDict = { role: 'assistant', content: contentText || null };
  if (reasoningText) message.reasoning_content = reasoningText;
  if (toolCalls.length) message.tool_calls = toolCalls;

  const usage = responseData.usage || {};
  return {
    id: responseData.id || genId('chatcmpl-'),
    object: 'chat.completion',
    model: model || responseData.model || '',
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage: {
      prompt_tokens: usage.input_tokens || 0,
      completion_tokens: usage.output_tokens || 0,
      total_tokens: usage.total_tokens || 0,
    },
  };
}

// ═══════════════════════════════════════════════════════════
//  流式转换器: CC chunks / Anthropic SSE → Responses SSE
// ═══════════════════════════════════════════════════════════

interface ToolBuffer {
  name: string;
  args: string;
  callId: string;
  fcId: string;
}

export class ResponsesStreamConverter {
  respId: string;
  model: string;

  private _rsBuf = '';
  private _rsStarted = false;
  private _rsClosed = false;
  private _rsId: string;

  private _textBuf = '';
  private _textStarted = false;
  private _textClosed = false;
  private _msgId: string;

  private _tools: Map<number, ToolBuffer> = new Map();
  private _outputItems: JsonDict[] = [];
  private _finished = false;
  private _inputTokens = 0;

  constructor(responseId?: string, model = '') {
    this.respId = responseId || genId('resp_');
    this.model = model;
    this._rsId = genId('rs_');
    this._msgId = genId('msg_');
  }

  startEvents(): string[] {
    return [this._sse('response.created', {
      id: this.respId,
      object: 'response',
      status: 'in_progress',
      model: this.model,
      output: [],
    })];
  }

  processCcChunk(chunk: JsonDict): string[] {
    const events: string[] = [];
    const usage = chunk.usage;
    for (const choice of (chunk.choices || [])) {
      events.push(...this._processCcChoice(choice, usage));
    }
    return events;
  }

  processAnthropicEvent(eventType: string, eventData: JsonDict): string[] {
    if (eventType === 'message_start') return this._handleAnthropicMessageStart(eventData);
    if (eventType === 'content_block_start') return this._handleAnthropicContentBlockStart(eventData);
    if (eventType === 'content_block_delta') return this._handleAnthropicContentBlockDelta(eventData);
    if (eventType === 'message_delta') return this._handleAnthropicMessageDelta(eventData);
    return [];
  }

  finalize(): string[] {
    if (this._finished) return [];
    this._finished = true;
    return this._finishStream('stop', null);
  }

  processResponsesEvent(eventType: string, eventData: JsonDict): string[] {
    if (eventType === 'response.created') {
      return [this._sse(eventType, this._rewriteTopLevelModel(eventData))];
    }
    if (eventType === 'response.completed') {
      this._finished = true;
      return [this._sse(eventType, this._rewriteTopLevelModel(eventData))];
    }
    return [this._sse(eventType, eventData)];
  }

  private _processCcChoice(choice: JsonDict, usage: any): string[] {
    const events: string[] = [];
    const delta = choice.delta || {};
    const finishReason = choice.finish_reason;

    if (delta.reasoning_content) events.push(...this._appendReasoningDelta(delta.reasoning_content));
    if (delta.content !== undefined && delta.content !== null && delta.content !== '') {
      events.push(...this._appendTextDelta(delta.content));
    }
    for (const toolCall of (delta.tool_calls || [])) {
      events.push(...this._onToolCall(toolCall));
    }

    if (finishReason && !this._finished) {
      this._finished = true;
      events.push(...this._finishStream(finishReason, usage));
    }
    return events;
  }

  private _handleAnthropicMessageStart(eventData: JsonDict): string[] {
    const usage = (eventData.message || {}).usage || {};
    this._inputTokens = usage.input_tokens || 0;
    return [];
  }

  private _handleAnthropicContentBlockStart(eventData: JsonDict): string[] {
    const block = eventData.content_block || {};
    const blockType = block.type || '';
    if (blockType === 'thinking') return this._ensureReasoningStarted();
    if (blockType === 'text') return this._ensureTextStarted();
    if (blockType === 'tool_use') return this._startToolFromBlock(block);
    return [];
  }

  private _handleAnthropicContentBlockDelta(eventData: JsonDict): string[] {
    const delta = eventData.delta || {};
    const deltaType = delta.type || '';
    if (deltaType === 'thinking_delta' && delta.thinking) {
      return this._appendReasoningDelta(delta.thinking);
    }
    if (deltaType === 'text_delta' && delta.text) {
      return this._appendTextDelta(delta.text);
    }
    if (deltaType === 'input_json_delta' && delta.partial_json && this._tools.size) {
      const index = Math.max(...this._tools.keys());
      return this._appendToolArguments(index, delta.partial_json);
    }
    return [];
  }

  private _handleAnthropicMessageDelta(eventData: JsonDict): string[] {
    if (this._finished) return [];
    const delta = eventData.delta || {};
    const usage = eventData.usage || {};
    const finishReason = mapAnthropicStopReason(delta.stop_reason || 'end_turn');
    this._finished = true;
    const usagePayload = {
      input_tokens: this._inputTokens,
      output_tokens: usage.output_tokens || 0,
      total_tokens: this._inputTokens + (usage.output_tokens || 0),
    };
    return this._finishStream(finishReason, usagePayload);
  }

  private _ensureReasoningStarted(): string[] {
    if (this._rsStarted) return [];
    this._rsStarted = true;
    return [this._sse('response.output_item.added', {
      type: 'reasoning', id: this._rsId, summary: [],
    })];
  }

  private _appendReasoningDelta(text: string): string[] {
    const events = this._ensureReasoningStarted();
    this._rsBuf += text;
    events.push(this._sse('response.reasoning_summary_text.delta', {
      type: 'summary_text', delta: text,
    }));
    return events;
  }

  private _appendTextDelta(text: string): string[] {
    const events = this._ensureTextStarted();
    this._textBuf += text;
    events.push(this._sse('response.output_text.delta', {
      type: 'output_text', delta: text,
    }));
    return events;
  }

  private _onToolCall(toolCall: JsonDict): string[] {
    const events: string[] = [];
    const index = toolCall.index ?? 0;
    const functionData = toolCall.function || {};

    if (!this._tools.has(index)) {
      const callId = toolCall.id || genId('call_');
      const name = functionData.name || '';
      events.push(...this._startTool(index, callId, name));
    }

    if (functionData.name) this._tools.get(index)!.name = functionData.name;
    if (functionData.arguments) {
      events.push(...this._appendToolArguments(index, functionData.arguments));
    }
    return events;
  }

  private _ensureTextStarted(): string[] {
    const events: string[] = [];
    if (this._rsStarted && !this._rsClosed) events.push(...this._closeReasoning());
    if (!this._textStarted) {
      this._textStarted = true;
      events.push(this._sse('response.output_item.added', {
        type: 'message', id: this._msgId, status: 'in_progress', role: 'assistant', content: [],
      }));
      events.push(this._sse('response.content_part.added', { type: 'output_text', text: '' }));
    }
    return events;
  }

  private _startToolFromBlock(block: JsonDict): string[] {
    return this._startTool(
      this._tools.size,
      block.id || genId('toolu_'),
      block.name || '',
    );
  }

  private _startTool(index: number, callId: string, name: string): string[] {
    const events: string[] = [];
    if (this._rsStarted && !this._rsClosed) events.push(...this._closeReasoning());
    if (this._textStarted && !this._textClosed) events.push(...this._closeText());

    const fcId = genId('fc_');
    this._tools.set(index, { name, args: '', callId, fcId });
    events.push(this._sse('response.output_item.added', {
      type: 'function_call', id: fcId, status: 'in_progress',
      call_id: callId, name, arguments: '',
    }));
    return events;
  }

  private _appendToolArguments(index: number, argumentsDelta: string): string[] {
    const buffer = this._tools.get(index)!;
    buffer.args += argumentsDelta;
    return [this._sse('response.function_call_arguments.delta', {
      type: 'function_call', delta: argumentsDelta,
    })];
  }

  private _closeReasoning(): string[] {
    if (this._rsClosed) return [];
    this._rsClosed = true;
    const reasoningItem = {
      type: 'reasoning', id: this._rsId,
      summary: [{ type: 'summary_text', text: this._rsBuf }],
    };
    this._outputItems.push(reasoningItem);
    return [
      this._sse('response.reasoning_summary_text.done', { type: 'summary_text', text: this._rsBuf }),
      this._sse('response.output_item.done', reasoningItem),
    ];
  }

  private _closeText(): string[] {
    if (this._textClosed) return [];
    this._textClosed = true;
    const messageItem = {
      type: 'message', id: this._msgId, status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: this._textBuf }],
    };
    this._outputItems.push(messageItem);
    return [
      this._sse('response.output_text.done', { type: 'output_text', text: this._textBuf }),
      this._sse('response.output_item.done', messageItem),
    ];
  }

  private _finishStream(finishReason: string, usage: any): string[] {
    const events: string[] = [];
    if (this._rsStarted && !this._rsClosed) events.push(...this._closeReasoning());
    if (this._textStarted && !this._textClosed) events.push(...this._closeText());
    events.push(...this._finishToolCalls());

    const usageData = (typeof usage === 'object' && usage !== null) ? usage : {};
    events.push(this._sse('response.completed', {
      id: this.respId, object: 'response',
      status: responseStatusFromFinishReason(finishReason),
      model: this.model, output: this._outputItems, usage: usageData,
    }));
    return events;
  }

  private _finishToolCalls(): string[] {
    const events: string[] = [];
    const sortedKeys = [...this._tools.keys()].sort((a, b) => a - b);
    for (const index of sortedKeys) {
      const buffer = this._tools.get(index)!;
      events.push(this._sse('response.function_call_arguments.done', {
        type: 'function_call', arguments: buffer.args,
      }));
      const fcItem = {
        type: 'function_call', id: buffer.fcId, status: 'completed',
        call_id: buffer.callId, name: buffer.name, arguments: buffer.args,
      };
      events.push(this._sse('response.output_item.done', fcItem));
      this._outputItems.push(fcItem);
    }
    return events;
  }

  private _sse(eventType: string, data: JsonDict): string {
    return `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  private _rewriteTopLevelModel(payload: JsonDict): JsonDict {
    if (typeof payload !== 'object' || payload === null) return payload;
    const copied = { ...payload };
    if (copied.model) copied.model = this.model || copied.model;
    return copied;
  }
}

export class ResponsesToCCStreamConverter {
  private _id: string;
  private _model: string;
  private _toolIndex = 0;
  private _toolSlots: Map<string, number> = new Map();
  private _usage: JsonDict = {};

  constructor(requestId?: string, model = '') {
    this._id = requestId || genId('chatcmpl-');
    this._model = model;
  }

  processEvent(eventType: string, eventData: JsonDict): JsonDict[] {
    if (eventType === 'response.created') {
      return [this._makeChunk({ role: 'assistant', content: '' })];
    }
    if (eventType === 'response.output_text.delta') {
      return [this._makeChunk({ content: eventData.delta || '' })];
    }
    if (eventType === 'response.reasoning_summary_text.delta') {
      return [this._makeChunk({ reasoning_content: eventData.delta || '' })];
    }
    if (eventType === 'response.output_item.added') {
      return this._handleOutputItemAdded(eventData);
    }
    if (eventType === 'response.function_call_arguments.delta') {
      return this._handleFunctionArgumentsDelta(eventData);
    }
    if (eventType === 'response.completed') {
      return this._handleCompleted(eventData);
    }
    return [];
  }

  private _handleOutputItemAdded(eventData: JsonDict): JsonDict[] {
    if (eventData.type !== 'function_call') return [];
    const callId = eventData.call_id || genId('call_');
    let index: number;
    if (this._toolSlots.has(callId)) {
      index = this._toolSlots.get(callId)!;
    } else {
      index = this._toolIndex;
      this._toolSlots.set(callId, index);
      this._toolIndex++;
    }
    return [this._makeChunk({
      tool_calls: [{
        index, id: callId, type: 'function',
        function: { name: eventData.name || '', arguments: '' },
      }],
    })];
  }

  private _handleFunctionArgumentsDelta(eventData: JsonDict): JsonDict[] {
    if (!this._toolSlots.size) return [];
    const index = Math.max(...this._toolSlots.values());
    return [this._makeChunk({
      tool_calls: [{
        index, function: { arguments: eventData.delta || '' },
      }],
    })];
  }

  private _handleCompleted(eventData: JsonDict): JsonDict[] {
    this._usage = eventData.usage || {};
    const finishReason = (eventData.output || []).some(
      (item: any) => typeof item === 'object' && item?.type === 'function_call',
    ) ? 'tool_calls' : 'stop';
    const chunk = this._makeChunk({}, finishReason);
    chunk.usage = {
      prompt_tokens: this._usage.input_tokens || 0,
      completion_tokens: this._usage.output_tokens || 0,
      total_tokens: this._usage.total_tokens || 0,
    };
    return [chunk];
  }

  private _makeChunk(delta: JsonDict, finishReason?: string): JsonDict {
    const choice: JsonDict = { index: 0, delta };
    if (finishReason) choice.finish_reason = finishReason;
    return {
      id: this._id, object: 'chat.completion.chunk',
      model: this._model, choices: [choice],
    };
  }
}

// ═══════════════════════════════════════════════════════════
//  请求转换辅助
// ═══════════════════════════════════════════════════════════

function copyRequestOptions(payload: JsonDict, result: JsonDict): void {
  if (payload.tools) result.tools = convertTools(payload.tools);
  for (const key of ['temperature', 'top_p']) {
    if (key in payload) result[key] = payload[key];
  }
  if ('max_output_tokens' in payload) result.max_tokens = payload.max_output_tokens;
  if ('tool_choice' in payload) result.tool_choice = payload.tool_choice;
}

function copyResponsesRequestOptions(payload: JsonDict, result: JsonDict): void {
  if (payload.tools) result.tools = convertCcToolsToResponses(payload.tools);
  for (const key of ['temperature', 'top_p', 'tool_choice']) {
    if (key in payload) result[key] = payload[key];
  }
  if ('max_tokens' in payload) result.max_output_tokens = payload.max_tokens;
}

function appendResponsesInputItem(
  message: any, instructions: string[], inputItems: JsonDict[],
): void {
  if (typeof message !== 'object' || message === null) return;
  const role = message.role || '';
  const content = message.content;

  if (role === 'system') {
    const text = contentToText(content);
    if (text) instructions.push(text);
    return;
  }
  if (role === 'tool') {
    inputItems.push({
      type: 'function_call_output',
      call_id: message.tool_call_id || '',
      output: stringifyOutput(content),
    });
    return;
  }
  const item: JsonDict = {
    type: 'message', role: role || 'user',
    content: contentToResponsesParts(content),
  };
  inputItems.push(item);
  if (role === 'assistant') {
    for (const toolCall of (message.tool_calls || [])) {
      inputItems.push(buildResponsesFunctionCallItem(toolCall));
    }
  }
}

function convertInputItems(items: any[], messages: JsonDict[]): void {
  let index = 0;
  while (index < items.length) {
    const item = items[index];
    if (typeof item === 'string') {
      messages.push({ role: 'user', content: item });
      index++;
      continue;
    }
    if (typeof item !== 'object' || item === null) { index++; continue; }

    const itemType = item.type || '';
    const role = item.role || '';

    if (role && !itemType) {
      messages.push({ role, content: normalizeSimpleContent(item.content || '') });
      index++;
      continue;
    }
    if (itemType === 'message') {
      const consumed = appendMessageItem(items, index, messages);
      index += consumed;
      continue;
    }
    if (itemType === 'function_call') {
      appendFunctionCallItem(item, messages);
      index++;
      continue;
    }
    if (itemType === 'function_call_output') {
      messages.push(convertFunctionCallOutputItem(item));
      index++;
      continue;
    }
    if (role) messages.push({ role, content: String(item.content || '') });
    index++;
  }
}

function appendMessageItem(items: any[], start: number, messages: JsonDict[]): number {
  const item = items[start];
  const role = item.role || 'assistant';
  const content = extractText(item.content || []);
  const message: JsonDict = { role, content: content || '' };

  if (role === 'assistant') {
    const [toolCalls, consumed] = collectFunctionCalls(items, start + 1);
    if (toolCalls.length) {
      message.tool_calls = toolCalls;
      if (!message.content) message.content = null;
      messages.push(message);
      return 1 + consumed;
    }
  }
  messages.push(message);
  return 1;
}

function appendFunctionCallItem(item: JsonDict, messages: JsonDict[]): void {
  const toolCall = buildCcToolCall(item);
  if (messages.length && messages[messages.length - 1].role === 'assistant') {
    if (!messages[messages.length - 1].tool_calls) messages[messages.length - 1].tool_calls = [];
    messages[messages.length - 1].tool_calls.push(toolCall);
    if (!messages[messages.length - 1].content) messages[messages.length - 1].content = null;
    return;
  }
  messages.push({ role: 'assistant', content: null, tool_calls: [toolCall] });
}

function convertFunctionCallOutputItem(item: JsonDict): JsonDict {
  let output = item.output || '';
  if (typeof output !== 'string') output = JSON.stringify(output);
  return { role: 'tool', tool_call_id: item.call_id || '', content: output };
}

function normalizeSimpleContent(content: any): string {
  if (Array.isArray(content)) return extractText(content) || '';
  return content != null ? String(content) : '';
}

function collectFunctionCalls(items: any[], start: number): [JsonDict[], number] {
  const toolCalls: JsonDict[] = [];
  let index = start;
  while (index < items.length) {
    const nextItem = items[index];
    if (typeof nextItem === 'object' && nextItem !== null && nextItem.type === 'function_call') {
      toolCalls.push(buildCcToolCall(nextItem));
      index++;
    } else {
      break;
    }
  }
  return [toolCalls, index - start];
}

function buildCcToolCall(item: JsonDict): JsonDict {
  return {
    id: item.call_id || genId('call_'),
    type: 'function',
    function: { name: item.name || '', arguments: item.arguments || '{}' },
  };
}

// ═══════════════════════════════════════════════════════════
//  非流式响应转换辅助
// ═══════════════════════════════════════════════════════════

function buildResponsesOutput(message: JsonDict): JsonDict[] {
  const output: JsonDict[] = [];
  if (message.reasoning_content) output.push(makeReasoningOutputItem(message.reasoning_content));
  if (message.content) output.push(makeMessageOutputItem(message.content));
  for (const toolCall of (message.tool_calls || [])) {
    output.push(makeFunctionCallOutputItem(toolCall));
  }
  return output;
}

function makeReasoningOutputItem(text: string): JsonDict {
  return { type: 'reasoning', id: genId('rs_'), summary: [{ type: 'summary_text', text }] };
}

function makeMessageOutputItem(text: string): JsonDict {
  return {
    type: 'message', id: genId('msg_'), status: 'completed', role: 'assistant',
    content: [{ type: 'output_text', text }],
  };
}

function makeFunctionCallOutputItem(toolCall: JsonDict): JsonDict {
  const fd = toolCall.function || {};
  return {
    type: 'function_call', id: genId('fc_'), status: 'completed',
    call_id: toolCall.id || genId('call_'), name: fd.name || '', arguments: fd.arguments || '{}',
  };
}

function buildResponsesUsage(usage: JsonDict): JsonDict {
  return {
    input_tokens: usage.prompt_tokens || 0,
    output_tokens: usage.completion_tokens || 0,
    total_tokens: usage.total_tokens || 0,
  };
}

function collectCcPartsFromResponsesOutput(outputItems: any): [string, string, JsonDict[]] {
  let contentText = '';
  let reasoningText = '';
  const toolCalls: JsonDict[] = [];
  if (!Array.isArray(outputItems)) return [contentText, reasoningText, toolCalls];

  for (const item of outputItems) {
    if (typeof item !== 'object' || item === null) continue;
    const itemType = item.type || '';
    if (itemType === 'message') contentText += extractText(item.content || []);
    else if (itemType === 'reasoning') reasoningText += extractReasoningText(item);
    else if (itemType === 'function_call') {
      toolCalls.push(buildCcToolCallFromResponsesOutput(item, toolCalls.length));
    }
  }
  return [contentText, reasoningText, toolCalls];
}

function extractReasoningText(item: JsonDict): string {
  const summary = item.summary || [];
  if (!Array.isArray(summary)) return '';
  return summary
    .filter((p: any) => typeof p === 'object' && p?.type === 'summary_text')
    .map((p: any) => p.text || '')
    .join('');
}

function buildCcToolCallFromResponsesOutput(item: JsonDict, index: number): JsonDict {
  return {
    index, id: item.call_id || genId('call_'), type: 'function',
    function: { name: item.name || '', arguments: item.arguments || '{}' },
  };
}

function ccFinishReasonFromResponses(responseData: JsonDict, toolCalls: JsonDict[]): string {
  if (toolCalls.length) return 'tool_calls';
  if (responseData.status === 'incomplete') return 'length';
  return 'stop';
}

function responseStatusFromFinishReason(finishReason: string): string {
  return finishReason === 'length' ? 'incomplete' : 'completed';
}

function mapAnthropicStopReason(stopReason: string): string {
  return ({ tool_use: 'tool_calls', max_tokens: 'length' } as Record<string, string>)[stopReason] || 'stop';
}

// ═══════════════════════════════════════════════════════════
//  通用辅助
// ═══════════════════════════════════════════════════════════

function extractText(content: any): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content ? String(content) : '';
  const texts: string[] = [];
  for (const part of content) {
    if (typeof part === 'string') texts.push(part);
    else if (typeof part === 'object' && part !== null) {
      const pt = part.type || '';
      if (['output_text', 'input_text', 'text'].includes(pt)) texts.push(part.text || '');
      else if (pt === 'refusal') texts.push(part.refusal || '');
    }
  }
  return texts.join('\n');
}

function contentToText(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return extractText(content);
  return content != null ? String(content) : '';
}

function contentToResponsesParts(content: any): JsonDict[] {
  const text = Array.isArray(content) ? extractText(content) : contentToText(content);
  return text ? [{ type: 'input_text', text }] : [];
}

function stringifyOutput(content: any): string {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  return JSON.stringify(content);
}

function buildResponsesFunctionCallItem(toolCall: JsonDict): JsonDict {
  const fd = toolCall.function || {};
  return {
    type: 'function_call', call_id: toolCall.id || genId('call_'),
    name: fd.name || '', arguments: fd.arguments || '{}',
  };
}

function convertCcToolsToResponses(tools: any): JsonDict[] {
  if (!Array.isArray(tools)) return [];
  const result: JsonDict[] = [];
  for (const tool of tools) {
    if (typeof tool !== 'object' || tool === null) continue;
    if (tool.type === 'function' && tool.function) {
      const fd = tool.function;
      result.push({
        type: 'function', name: fd.name || '', description: fd.description || '',
        parameters: fd.parameters || { type: 'object', properties: {} },
      });
    } else if (tool.type === 'function') {
      result.push(tool);
    }
  }
  return result;
}

function convertTools(tools: any): JsonDict[] {
  if (!Array.isArray(tools)) return [];
  const result: JsonDict[] = [];
  for (const tool of tools) {
    const converted = convertToolDefinition(tool);
    if (converted !== null) result.push(converted);
  }
  return result;
}

function convertToolDefinition(tool: any): JsonDict | null {
  if (typeof tool !== 'object' || tool === null) return null;
  if (tool.type !== 'function') return null;
  if (tool.function) return tool;
  return {
    type: 'function',
    function: {
      name: tool.name || '', description: tool.description || '',
      parameters: tool.parameters || { type: 'object', properties: {} },
    },
  };
}
