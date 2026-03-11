/**
 * OpenAI 格式修复
 *
 * 专门处理 OpenAI Chat Completions 兼容层里的"脏活"：
 * - 请求方向：把 Cursor 发来的近似 OpenAI 格式修整成更标准的请求
 * - 响应方向：把上游返回的近似 OpenAI 格式修整成 Cursor 更容易消费的结果
 */

import { JsonDict, genId } from '../utils/http';
import { extractFromText } from '../utils/thinkTag';
import { normalizeArgs, repairStrReplaceArgs } from '../utils/toolFixer';

// ─── 请求预处理 ───────────────────────────────────

export function normalizeRequest(payload: JsonDict, upstreamModel?: string): JsonDict {
  if (upstreamModel) payload.model = upstreamModel;
  if (payload.messages) {
    payload.messages = convertAnthropicMessages(payload.messages);
  }
  if (!payload.tools) return payload;
  payload.tools = payload.tools.map(normalizeToolDefinition);
  normalizeToolChoice(payload);
  return payload;
}

// ─── 消息兼容转换 ─────────────────────────────────

function convertAnthropicMessages(messages: any): any {
  if (!Array.isArray(messages)) return messages;
  const converted: JsonDict[] = [];
  for (const message of messages) {
    converted.push(...convertSingleMessage(message));
  }
  return converted;
}

function convertSingleMessage(message: any): JsonDict[] {
  if (typeof message !== 'object' || message === null) return [message];
  const content = message.content;
  if (!Array.isArray(content)) return [message];

  const [hasToolUse, hasToolResult] = detectToolBlocks(content);
  if (!hasToolUse && !hasToolResult) return [message];

  const role = message.role || '';
  if (role === 'assistant' && hasToolUse) return [convertAssistantToolUseMessage(content)];
  if (hasToolResult) return convertToolResultMessage(role, content);
  return [message];
}

function detectToolBlocks(content: any[]): [boolean, boolean] {
  const hasToolUse = content.some(
    (b: any) => typeof b === 'object' && b !== null && b.type === 'tool_use',
  );
  const hasToolResult = content.some(
    (b: any) => typeof b === 'object' && b !== null && b.type === 'tool_result',
  );
  return [hasToolUse, hasToolResult];
}

function convertAssistantToolUseMessage(content: any[]): JsonDict {
  const textParts: string[] = [];
  const toolCalls: JsonDict[] = [];

  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue;
    if (block.type === 'text') textParts.push(block.text || '');
    else if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id || genId('call_'),
        type: 'function',
        function: {
          name: block.name || '',
          arguments: JSON.stringify(block.input || {}),
        },
      });
    }
  }

  const result: JsonDict = {
    role: 'assistant',
    content: textParts.length ? textParts.join('\n') : null,
  };
  if (toolCalls.length) result.tool_calls = toolCalls;
  return result;
}

function convertToolResultMessage(role: string, content: any[]): JsonDict[] {
  const converted: JsonDict[] = [];
  const otherParts: any[] = [];

  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue;
    if (block.type === 'tool_result') {
      converted.push({
        role: 'tool',
        tool_call_id: block.tool_use_id || '',
        content: stringifyToolResultContent(block.content || ''),
      });
    } else {
      otherParts.push(block);
    }
  }

  if (otherParts.length) converted.push({ role, content: otherParts });
  return converted;
}

function stringifyToolResultContent(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b: any) => typeof b === 'object' && b !== null && b.type === 'text')
      .map((b: any) => b.text || '')
      .join('\n');
  }
  return String(content);
}

function normalizeToolDefinition(tool: any): any {
  if (typeof tool !== 'object' || tool === null) return tool;
  if (tool.type === 'function' && tool.function) return tool;
  if (!tool.name) return tool;
  return {
    type: 'function',
    function: {
      name: tool.name || '',
      description: tool.description || '',
      parameters: tool.input_schema || tool.parameters || { type: 'object', properties: {} },
    },
  };
}

function normalizeToolChoice(payload: JsonDict): void {
  const toolChoice = payload.tool_choice;
  if (typeof toolChoice !== 'object' || toolChoice === null) return;
  if (toolChoice.type === 'auto') payload.tool_choice = 'auto';
  else if (toolChoice.type === 'any') payload.tool_choice = 'required';
}

// ─── 非流式响应修复 ───────────────────────────────

export function fixResponse(data: any): any {
  if (typeof data !== 'object' || data === null) return data;
  for (const choice of (data.choices || [])) {
    fixResponseChoice(choice);
  }
  return data;
}

function fixResponseChoice(choice: any): void {
  if (typeof choice !== 'object' || choice === null) return;
  const message = choice.message || {};
  if (typeof message !== 'object') return;

  promoteReasoningField(message);
  extractReasoningFromContent(message);
  convertLegacyMessageFunctionCall(message, choice);
  fixToolCalls(message, choice);
}

function promoteReasoningField(container: JsonDict): void {
  if ('reasoningContent' in container && !('reasoning_content' in container)) {
    container.reasoning_content = container.reasoningContent;
    delete container.reasoningContent;
  }
}

function extractReasoningFromContent(message: JsonDict): void {
  const content = message.content || '';
  if (typeof content !== 'string') return;
  if (!content.includes('<think>') || message.reasoning_content) return;

  const [cleaned, reasoning] = extractFromText(content);
  if (!reasoning) return;

  message.reasoning_content = reasoning;
  message.content = cleaned;
  console.info(`已提取 <think> 标签内容并映射为 reasoning_content，长度=${reasoning.length}`);
}

function convertLegacyMessageFunctionCall(message: JsonDict, choice: JsonDict): void {
  if (!('function_call' in message) || 'tool_calls' in message) return;

  const functionCall = message.function_call || {};
  delete message.function_call;
  message.tool_calls = [{
    id: genId('call_'),
    type: 'function',
    function: {
      name: functionCall.name || '',
      arguments: functionCall.arguments || '{}',
    },
  }];
  rewriteFunctionCallFinishReason(choice);
}

// ─── 流式 chunk 修复 ──────────────────────────────

export function fixStreamChunk(data: any): any {
  if (typeof data !== 'object' || data === null) return data;
  for (const choice of (data.choices || [])) {
    fixStreamChoice(choice);
  }
  return data;
}

function fixStreamChoice(choice: any): void {
  if (typeof choice !== 'object' || choice === null) return;
  const delta = choice.delta || {};
  if (typeof delta !== 'object') return;

  promoteReasoningField(delta);
  convertLegacyDeltaFunctionCall(delta, choice);
  ensureStreamToolCalls(delta);
  rewriteFunctionCallFinishReason(choice);
}

function convertLegacyDeltaFunctionCall(delta: JsonDict, choice: JsonDict): void {
  if (!('function_call' in delta) || 'tool_calls' in delta) return;

  const functionCall = delta.function_call || {};
  delete delta.function_call;
  const toolCall: JsonDict = { index: 0, type: 'function', function: {} };
  if ('name' in functionCall) {
    toolCall.id = genId('call_');
    toolCall.function.name = functionCall.name;
  }
  if ('arguments' in functionCall) {
    toolCall.function.arguments = functionCall.arguments;
  }
  delta.tool_calls = [toolCall];
  rewriteFunctionCallFinishReason(choice);
}

function ensureStreamToolCalls(delta: JsonDict): void {
  for (const toolCall of (delta.tool_calls || [])) {
    if (!('index' in toolCall)) toolCall.index = 0;
    const functionData = toolCall.function || {};
    if ('id' in toolCall || 'name' in functionData) {
      if (!toolCall.id) toolCall.id = genId('call_');
      if (!('type' in toolCall)) toolCall.type = 'function';
    }
  }
}

// ─── tool_calls 修复 ──────────────────────────────

function fixToolCalls(message: JsonDict, choice: JsonDict): void {
  const toolCalls = message.tool_calls;
  if (!toolCalls) return;

  for (let index = 0; index < toolCalls.length; index++) {
    fillToolCallMetadata(toolCalls[index], index);
    normalizeToolCallArguments(toolCalls[index]);
  }

  if (choice.finish_reason !== 'tool_calls' && choice.finish_reason !== 'function_call') {
    choice.finish_reason = 'tool_calls';
  }
}

function fillToolCallMetadata(toolCall: JsonDict, index: number): void {
  if (!toolCall.id) toolCall.id = genId('call_');
  if (!('index' in toolCall)) toolCall.index = index;
  if (toolCall.type !== 'function') toolCall.type = 'function';
}

function normalizeToolCallArguments(toolCall: JsonDict): void {
  const functionData = toolCall.function || {};
  const rawArguments = functionData.arguments || '{}';

  let args: any;
  try {
    args = typeof rawArguments === 'string' ? JSON.parse(rawArguments) : (rawArguments || {});
  } catch {
    args = {};
  }

  args = normalizeArgs(args);
  args = repairStrReplaceArgs(functionData.name || '', args);
  functionData.arguments = JSON.stringify(args);
}

function rewriteFunctionCallFinishReason(choice: JsonDict): void {
  if (choice.finish_reason === 'function_call') {
    choice.finish_reason = 'tool_calls';
  }
}
