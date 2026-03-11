/**
 * 路由: /v1/chat/completions
 *
 * 处理 Cursor 发来的 OpenAI Chat Completions 格式请求。
 * 根据模型映射的后端类型，转发到 OpenAI 兼容接口、Anthropic Messages 接口，
 * 或原生 OpenAI Responses 接口。
 */

import { Router, Request, Response } from 'express';
import { Config } from '../config';
import { JsonDict, forwardRequest, iterOpenaiSse, iterAnthropicSse, iterResponsesSse, setupSseResponse, bindClientDisconnect } from '../utils/http';
import { ThinkTagExtractor } from '../utils/thinkTag';
import {
  AnthropicStreamConverter, ccToMessagesRequest, messagesToCcResponse,
} from '../adapters/ccAnthropicAdapter';
import { fixResponse, fixStreamChunk, normalizeRequest } from '../adapters/openaiCompatFixer';
import {
  ResponsesToCCStreamConverter, ccToResponsesRequest, responsesToCc, responsesToCcResponse,
} from '../adapters/responsesCcAdapter';
import {
  RouteContext, buildRouteContext, buildOpenaiTarget, buildAnthropicTarget,
  buildResponsesTarget, logRouteContext, logUsage, chatErrorChunk, sseDataMessage,
} from './common';

export const chatRouter = Router();

function dbg(message: string): void {
  if (Config.DEBUG) console.info(`[聊天补全调试] ${message}`);
}

chatRouter.post('/v1/chat/completions', async (req: Request, res: Response) => {
  try {
    let payload = req.body;
    const [normalized, messageCount] = normalizeChatPayload(payload);
    payload = normalized;

    const clientModel = payload.model || 'unknown';
    const isStream = payload.stream || false;
    const ctx = buildRouteContext(clientModel, isStream);

    logRouteContext('聊天补全', ctx, `消息数=${messageCount}`);
    logMessages(payload);

    if (ctx.backend === 'openai') {
      await handleOpenaiBackend(ctx, payload, res);
    } else if (ctx.backend === 'responses') {
      await handleResponsesBackend(ctx, payload, res);
    } else {
      await handleAnthropicBackend(ctx, payload, res);
    }
  } catch (e: any) {
    if (e.name === 'AbortError') return;
    console.error(`[聊天补全] 处理异常: ${e.message}`);
    if (!res.headersSent) {
      res.status(500).json({ error: { message: '服务器内部错误', type: 'server_error' } });
    }
  }
});

function normalizeChatPayload(payload: JsonDict): [JsonDict, number] {
  let messageCount = (payload.messages || []).length;
  if (messageCount === 0 && payload.input) {
    console.info('检测到 Responses 格式误入聊天补全接口，已自动转换为 Chat Completions 格式');
    const { responsesToCc } = require('../adapters/responsesCcAdapter');
    payload = responsesToCc(payload);
    messageCount = (payload.messages || []).length;
  } else if (messageCount === 0) {
    console.warn(`消息列表为空，请求字段=${Object.keys(payload)}`);
  }
  return [payload, messageCount];
}

async function handleOpenaiBackend(ctx: RouteContext, payload: JsonDict, res: Response): Promise<void> {
  dbg(`原始请求字段=${Object.keys(payload)} 附加字段=${JSON.stringify(
    Object.fromEntries(Object.entries(payload).filter(([k]) => k !== 'messages')),
  ).slice(0, 500)}`);

  payload = normalizeRequest(payload, ctx.upstreamModel);
  dbg(`标准化完成：模型=${payload.model} 工具数=${(payload.tools || []).length}`);

  const [url, headers] = buildOpenaiTarget(ctx);

  if (ctx.isStream) {
    await handleOpenaiStream(ctx, payload, url, headers, res);
  } else {
    await handleOpenaiNonStream(ctx, payload, url, headers, res);
  }
}

async function handleOpenaiNonStream(
  ctx: RouteContext, payload: JsonDict, url: string, headers: Record<string, string>, res: Response,
): Promise<void> {
  payload.stream = false;
  const { response, error } = await forwardRequest(url, headers, payload);
  if (error) { res.status(502).json({ error: { message: error, type: 'upstream_error' } }); return; }

  const raw: any = await response!.json();
  dbg(`上游原始响应=${JSON.stringify(raw).slice(0, 1000)}`);

  const data = fixResponse(raw);
  finalizeChatResponse(ctx, data, res, '修复后响应');
}

async function handleOpenaiStream(
  ctx: RouteContext, payload: JsonDict, url: string, headers: Record<string, string>, res: Response,
): Promise<void> {
  payload.stream = true;
  setupSseResponse(res);

  const { response, error, abort } = await forwardRequest(url, headers, payload, true);
  if (error) { res.write(chatErrorChunk(error)); res.end(); return; }

  bindClientDisconnect(res, abort);
  const thinkExtractor = new ThinkTagExtractor();
  let chunkCount = 0;

  for await (const chunk of iterOpenaiSse(response!)) {
    if (chunk === null) {
      dbg(`流式响应结束，共 ${chunkCount} 个数据片段`);
      res.write(sseDataMessage('[DONE]'));
      res.end();
      return;
    }

    if (chunkCount < 10) dbg(`上游原始片段#${chunkCount}=${JSON.stringify(chunk).slice(0, 500)}`);

    const fixed = fixStreamChunk(chunk);
    fixed.model = ctx.clientModel;

    for (const out of thinkExtractor.processChunk(fixed)) {
      if (chunkCount < 10) dbg(`返回片段#${chunkCount}=${JSON.stringify(out).slice(0, 500)}`);
      res.write(sseDataMessage(out));
    }
    chunkCount++;
  }
  res.end();
}

async function handleResponsesBackend(ctx: RouteContext, payload: JsonDict, res: Response): Promise<void> {
  const responsesPayload = ccToResponsesRequest(payload);
  responsesPayload.model = ctx.upstreamModel;
  dbg(`已转换为 Responses 请求：字段=${Object.keys(responsesPayload)} 输入项数=${(responsesPayload.input || []).length}`);

  const [url, headers] = buildResponsesTarget(ctx);

  if (ctx.isStream) {
    await handleResponsesStream(ctx, responsesPayload, url, headers, res);
  } else {
    await handleResponsesNonStream(ctx, responsesPayload, url, headers, res);
  }
}

async function handleResponsesNonStream(
  ctx: RouteContext, payload: JsonDict, url: string, headers: Record<string, string>, res: Response,
): Promise<void> {
  payload.stream = false;
  const { response, error } = await forwardRequest(url, headers, payload);
  if (error) { res.status(502).json({ error: { message: error, type: 'upstream_error' } }); return; }

  const raw: any = await response!.json();
  dbg(`上游原始响应=${JSON.stringify(raw).slice(0, 1000)}`);

  const data = responsesToCcResponse(raw, ctx.clientModel);
  finalizeChatResponse(ctx, data, res, 'Responses 转回聊天补全后');
}

async function handleResponsesStream(
  ctx: RouteContext, payload: JsonDict, url: string, headers: Record<string, string>, res: Response,
): Promise<void> {
  payload.stream = true;
  const converter = new ResponsesToCCStreamConverter(undefined, ctx.clientModel);
  setupSseResponse(res);

  const { response, error, abort } = await forwardRequest(url, headers, payload, true);
  if (error) { res.write(chatErrorChunk(error)); res.end(); return; }

  bindClientDisconnect(res, abort);
  let eventCount = 0;
  for await (const [eventType, eventData] of iterResponsesSse(response!)) {
    if (eventCount < 10) {
      dbg(`上游事件#${eventCount} 类型=${eventType} 数据=${JSON.stringify(eventData).slice(0, 500)}`);
    }
    for (const chunk of converter.processEvent(eventType, eventData)) {
      if (eventCount < 10) dbg(`返回片段#${eventCount}=${JSON.stringify(chunk).slice(0, 500)}`);
      res.write(sseDataMessage(chunk));
    }
    eventCount++;
  }
  dbg(`流式响应结束，共 ${eventCount} 个事件`);
  res.write(sseDataMessage('[DONE]'));
  res.end();
}

async function handleAnthropicBackend(ctx: RouteContext, payload: JsonDict, res: Response): Promise<void> {
  payload.model = ctx.upstreamModel;
  const anthropicPayload = ccToMessagesRequest(payload);
  dbg(`已转换为 Messages 请求：字段=${Object.keys(anthropicPayload)} 消息数=${(anthropicPayload.messages || []).length}`);

  const [url, headers] = buildAnthropicTarget(ctx);

  if (ctx.isStream) {
    await handleAnthropicStream(ctx, anthropicPayload, url, headers, res);
  } else {
    await handleAnthropicNonStream(ctx, anthropicPayload, url, headers, res);
  }
}

async function handleAnthropicNonStream(
  ctx: RouteContext, payload: JsonDict, url: string, headers: Record<string, string>, res: Response,
): Promise<void> {
  payload.stream = false;
  const { response, error } = await forwardRequest(url, headers, payload);
  if (error) { res.status(502).json({ error: { message: error, type: 'upstream_error' } }); return; }

  const raw: any = await response!.json();
  dbg(`上游原始响应=${JSON.stringify(raw).slice(0, 1000)}`);

  const data = messagesToCcResponse(raw);
  finalizeChatResponse(ctx, data, res, 'Messages 转回聊天补全后');
}

async function handleAnthropicStream(
  ctx: RouteContext, payload: JsonDict, url: string, headers: Record<string, string>, res: Response,
): Promise<void> {
  payload.stream = true;
  const converter = new AnthropicStreamConverter();
  setupSseResponse(res);

  const { response, error, abort } = await forwardRequest(url, headers, payload, true);
  if (error) { res.write(chatErrorChunk(error)); res.end(); return; }

  bindClientDisconnect(res, abort);
  let eventCount = 0;
  for await (const [eventType, eventData] of iterAnthropicSse(response!)) {
    if (eventCount < 10) {
      dbg(`上游事件#${eventCount} 类型=${eventType} 数据=${JSON.stringify(eventData).slice(0, 500)}`);
    }
    for (let chunkStr of converter.processEvent(eventType, eventData)) {
      try {
        const chunkObj = JSON.parse(chunkStr);
        chunkObj.model = ctx.clientModel;
        chunkStr = JSON.stringify(chunkObj);
      } catch { /* keep original */ }
      if (eventCount < 10) dbg(`返回片段#${eventCount}=${chunkStr.slice(0, 500)}`);
      res.write(sseDataMessage(chunkStr));
    }
    eventCount++;
  }
  dbg(`流式响应结束，共 ${eventCount} 个事件`);
  res.write(sseDataMessage('[DONE]'));
  res.end();
}

function finalizeChatResponse(ctx: RouteContext, data: JsonDict, res: Response, debugLabel: string): void {
  data.model = ctx.clientModel;
  dbg(`${debugLabel}=${JSON.stringify(data).slice(0, 1000)}`);
  logUsage('聊天补全', data.usage || {}, 'prompt_tokens', 'completion_tokens');
  res.json(data);
}

function logMessages(payload: JsonDict): void {
  for (let i = 0; i < (payload.messages || []).length; i++) {
    const msg = payload.messages[i];
    const role = msg.role || '?';
    const content = msg.content;
    let extra = '';
    if (msg.tool_calls) extra += ` 工具调用数=${msg.tool_calls.length}`;
    if (msg.tool_call_id) extra += ` 工具调用ID=${msg.tool_call_id}`;

    let contentInfo: string;
    if (Array.isArray(content)) contentInfo = `列表[${content.length}]`;
    else if (typeof content === 'string') contentInfo = `文本[${content.length}]`;
    else contentInfo = typeof content;

    console.info(`  消息[${i}] 角色=${role} 内容=${contentInfo}${extra}`);
  }
}
