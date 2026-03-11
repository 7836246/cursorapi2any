/**
 * OpenAI Chat Completions ↔ Anthropic Messages 格式转换
 *
 * 负责在两套主流对话协议之间做双向适配：
 * - 请求方向：OpenAI Chat Completions → Anthropic Messages
 * - 响应方向：Anthropic Messages → OpenAI Chat Completions
 * - 流式方向：Anthropic SSE 事件 → OpenAI Chat Completions chunk
 */

import { JsonDict, genId } from '../utils/http';
import { fixAnthropicToolUse, normalizeArgs, repairStrReplaceArgs } from '../utils/toolFixer';

// Anthropic stop_reason → OpenAI finish_reason
const STOP_REASON_MAP: Record<string, string> = {
  end_turn: 'stop',
  max_tokens: 'length',
  tool_use: 'tool_calls',
  stop_sequence: 'stop',
};

// ═══════════════════════════════════════════════════════════
//  请求转换: CC → Messages
// ═══════════════════════════════════════════════════════════

export function ccToMessagesRequest(payload: JsonDict): JsonDict {
  const messages = payload.messages || [];
  const anthropicMessages: JsonDict[] = [];
  const systemParts: string[] = [];

  for (const message of messages) {
    const [converted, systemText] = convertRequestMessage(message);
    if (systemText !== null) {
      systemParts.push(systemText);
      continue;
    }
    if (converted !== null) {
      anthropicMessages.push(converted);
    }
  }

  const merged = mergeSameRole(anthropicMessages);
  return buildMessagesRequest(payload, merged, systemParts);
}

// ═══════════════════════════════════════════════════════════
//  非流式响应转换: Messages → CC
// ═══════════════════════════════════════════════════════════

export function messagesToCcResponse(data: JsonDict, requestId?: string): JsonDict {
  requestId = requestId || genId('chatcmpl-');
  const fixed = fixAnthropicToolUse(data);

  const [contentText, reasoningText, toolCalls] = collectResponseParts(fixed.content || []);
  const message = buildCcMessage(contentText, reasoningText, toolCalls);
  const usage = fixed.usage || {};

  return {
    id: requestId,
    object: 'chat.completion',
    model: fixed.model || 'claude',
    choices: [{
      index: 0,
      message,
      finish_reason: STOP_REASON_MAP[fixed.stop_reason || 'end_turn'] || 'stop',
    }],
    usage: buildCcUsage(usage.input_tokens || 0, usage.output_tokens || 0),
  };
}

// ═══════════════════════════════════════════════════════════
//  流式响应转换: Anthropic SSE → CC chunks
// ═══════════════════════════════════════════════════════════

export class AnthropicStreamConverter {
  private _id: string;
  private _toolIndex = -1;
  private _inputTokens = 0;
  private _outputTokens = 0;

  constructor(requestId?: string) {
    this._id = requestId || genId('chatcmpl-');
  }

  processEvent(eventType: string, eventData: JsonDict): string[] {
    if (eventType === 'message_start') return this._handleMessageStart(eventData);
    if (eventType === 'content_block_start') return this._handleContentBlockStart(eventData);
    if (eventType === 'content_block_delta') return this._handleContentBlockDelta(eventData);
    if (eventType === 'message_delta') return this._handleMessageDelta(eventData);
    return [];
  }

  private _handleMessageStart(eventData: JsonDict): string[] {
    const message = eventData.message || {};
    this._inputTokens = (message.usage || {}).input_tokens || 0;

    const chunk = this._makeChunk({ role: 'assistant', content: '' });
    if (message.model) chunk.model = message.model;
    return [JSON.stringify(chunk)];
  }

  private _handleContentBlockStart(eventData: JsonDict): string[] {
    const block = eventData.content_block || {};
    if (block.type !== 'tool_use') return [];

    this._toolIndex++;
    return [JSON.stringify(this._makeChunk({
      tool_calls: [{
        index: this._toolIndex,
        id: block.id || genId('toolu_'),
        type: 'function',
        function: { name: block.name || '', arguments: '' },
      }],
    }))];
  }

  private _handleContentBlockDelta(eventData: JsonDict): string[] {
    const delta = eventData.delta || {};
    const deltaType = delta.type || '';

    if (deltaType === 'text_delta' && delta.text) {
      return [JSON.stringify(this._makeChunk({ content: delta.text }))];
    }
    if (deltaType === 'thinking_delta' && delta.thinking) {
      return [JSON.stringify(this._makeChunk({ reasoning_content: delta.thinking }))];
    }
    if (deltaType === 'input_json_delta' && delta.partial_json) {
      return [JSON.stringify(this._makeChunk({
        tool_calls: [{
          index: this._toolIndex,
          function: { arguments: delta.partial_json },
        }],
      }))];
    }
    return [];
  }

  private _handleMessageDelta(eventData: JsonDict): string[] {
    const delta = eventData.delta || {};
    const usage = eventData.usage || {};
    this._outputTokens = usage.output_tokens || 0;

    const chunk = this._makeChunk({}, STOP_REASON_MAP[delta.stop_reason || ''] || 'stop');
    chunk.usage = buildCcUsage(this._inputTokens, this._outputTokens);
    return [JSON.stringify(chunk)];
  }

  private _makeChunk(delta: JsonDict, finishReason?: string): JsonDict {
    const choice: JsonDict = { index: 0, delta };
    if (finishReason) choice.finish_reason = finishReason;
    return {
      id: this._id,
      object: 'chat.completion.chunk',
      model: 'claude',
      choices: [choice],
    };
  }
}

// ═══════════════════════════════════════════════════════════
//  请求转换辅助
// ═══════════════════════════════════════════════════════════

function convertRequestMessage(message: any): [JsonDict | null, string | null] {
  if (typeof message !== 'object' || message === null) return [null, null];

  const role = message.role || '';
  const content = message.content ?? '';

  if (role === 'system') return [null, flattenText(content)];
  if (role === 'tool') return [convertToolRoleMessage(message), null];

  const anthropicRole = role === 'assistant' ? 'assistant' : 'user';
  let anthropicContent = convertContent(message);

  if (role === 'assistant' && message.tool_calls) {
    anthropicContent = appendToolUseBlocks(anthropicContent, message.tool_calls || []);
  }

  if (!anthropicContent && anthropicContent !== 0) return [null, null];
  return [{ role: anthropicRole, content: anthropicContent }, null];
}

function convertToolRoleMessage(message: JsonDict): JsonDict | null {
  const content = message.content ?? '';
  const text = typeof content === 'string' ? content : JSON.stringify(content);
  return {
    role: 'user',
    content: [{
      type: 'tool_result',
      tool_use_id: message.tool_call_id || '',
      content: text,
    }],
  };
}

function appendToolUseBlocks(content: any, toolCalls: any[]): JsonDict[] {
  const blocks = toBlocks(content);
  for (const toolCall of toolCalls) {
    if (typeof toolCall !== 'object' || toolCall === null) continue;
    const functionData = toolCall.function || {};
    blocks.push({
      type: 'tool_use',
      id: toolCall.id || genId('toolu_'),
      name: functionData.name || '',
      input: parseToolArguments(functionData.arguments || '{}'),
    });
  }
  return blocks;
}

function buildMessagesRequest(
  payload: JsonDict,
  anthropicMessages: JsonDict[],
  systemParts: string[],
): JsonDict {
  const result: JsonDict = {
    model: payload.model || 'claude-sonnet-4-20250514',
    messages: anthropicMessages,
    max_tokens: Math.max(payload.max_tokens || 8192, 8192),
  };

  if (systemParts.length) result.system = systemParts.join('\n\n');
  if (payload.tools) result.tools = convertTools(payload.tools);
  for (const key of ['temperature', 'top_p', 'stream']) {
    if (key in payload) result[key] = payload[key];
  }
  return result;
}

// ═══════════════════════════════════════════════════════════
//  非流式响应转换辅助
// ═══════════════════════════════════════════════════════════

function collectResponseParts(contentBlocks: any): [string, string, JsonDict[]] {
  let contentText = '';
  let reasoningText = '';
  const toolCalls: JsonDict[] = [];

  if (!Array.isArray(contentBlocks)) return [contentText, reasoningText, toolCalls];

  for (const block of contentBlocks) {
    if (typeof block !== 'object' || block === null) continue;
    const blockType = block.type || '';
    if (blockType === 'text') contentText += block.text || '';
    else if (blockType === 'thinking') reasoningText += block.thinking || '';
    else if (blockType === 'tool_use') toolCalls.push(convertToolUseBlock(block, toolCalls.length));
  }
  return [contentText, reasoningText, toolCalls];
}

function convertToolUseBlock(block: JsonDict, index: number): JsonDict {
  const toolName = block.name || '';
  let inputData = block.input || {};

  if (typeof inputData === 'object' && inputData !== null) {
    inputData = normalizeArgs(inputData);
    inputData = repairStrReplaceArgs(toolName, inputData);
    return {
      index,
      id: block.id || genId('toolu_'),
      type: 'function',
      function: { name: toolName, arguments: JSON.stringify(inputData) },
    };
  }
  return {
    index,
    id: block.id || genId('toolu_'),
    type: 'function',
    function: { name: toolName, arguments: String(inputData) },
  };
}

function buildCcMessage(contentText: string, reasoningText: string, toolCalls: JsonDict[]): JsonDict {
  const message: JsonDict = {
    role: 'assistant',
    content: contentText || null,
  };
  if (reasoningText) message.reasoning_content = reasoningText;
  if (toolCalls.length) message.tool_calls = toolCalls;
  return message;
}

function buildCcUsage(inputTokens: number, outputTokens: number): JsonDict {
  return {
    prompt_tokens: inputTokens,
    completion_tokens: outputTokens,
    total_tokens: inputTokens + outputTokens,
  };
}

// ═══════════════════════════════════════════════════════════
//  通用辅助
// ═══════════════════════════════════════════════════════════

function parseToolArguments(args: any): any {
  if (typeof args !== 'string') return args ?? {};
  try {
    return JSON.parse(args);
  } catch {
    return {};
  }
}

function flattenText(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') parts.push(part);
      else if (typeof part === 'object' && part?.type === 'text') parts.push(part.text || '');
    }
    return parts.join('\n');
  }
  return String(content);
}

function convertContent(message: JsonDict): any {
  const content = message.content ?? '';
  if (content === null) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content);

  const blocks: JsonDict[] = [];
  for (const part of content) {
    const converted = convertContentPart(part);
    if (converted !== null) blocks.push(converted);
  }
  return blocks;
}

function convertContentPart(part: any): JsonDict | null {
  if (typeof part === 'string') return { type: 'text', text: part };
  if (typeof part !== 'object' || part === null) return null;

  const partType = part.type || '';
  if (partType === 'text') return { type: 'text', text: part.text || '' };
  if (partType === 'image_url') return convertImage(part);
  if (partType === 'tool_use' || partType === 'tool_result') return part;
  return null;
}

function convertImage(part: JsonDict): JsonDict {
  const urlData = part.image_url || {};
  const url = typeof urlData === 'object' ? (urlData.url || '') : String(urlData);

  if (url.startsWith('data:')) {
    const commaIndex = url.indexOf(',');
    if (commaIndex > 0) {
      // data:image/png;base64,iVBOR...
      const meta = url.slice(5, commaIndex); // "image/png;base64"
      const mediaType = meta.split(';')[0] || 'image/png';
      const base64Data = url.slice(commaIndex + 1);
      return {
        type: 'image',
        source: {
          type: 'base64',
          media_type: mediaType,
          data: base64Data,
        },
      };
    }
  }

  return { type: 'image', source: { type: 'url', url } };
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
  if (tool.type === 'function' && tool.function) {
    const fd = tool.function;
    return {
      name: fd.name || '',
      description: fd.description || '',
      input_schema: fd.parameters || { type: 'object', properties: {} },
    };
  }
  if (tool.name && tool.input_schema) {
    return {
      name: tool.name || '',
      description: tool.description || '',
      input_schema: tool.input_schema || { type: 'object', properties: {} },
    };
  }
  return null;
}

function toBlocks(content: any): JsonDict[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (Array.isArray(content)) return [...content];
  return content ? [{ type: 'text', text: String(content) }] : [];
}

function mergeSameRole(messages: JsonDict[]): JsonDict[] {
  if (!messages.length) return messages;
  const merged = [messages[0]];
  for (let i = 1; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === merged[merged.length - 1].role) {
      const previousBlocks = toBlocks(merged[merged.length - 1].content);
      const currentBlocks = toBlocks(msg.content);
      merged[merged.length - 1].content = [...previousBlocks, ...currentBlocks];
    } else {
      merged.push(msg);
    }
  }
  return merged;
}
