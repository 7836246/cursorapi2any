/**
 * 路由: /v1/responses
 *
 * 处理 Cursor 发来的 Responses API 格式请求。
 * 根据后端类型转换为 CC 或 Anthropic 格式发送到上游，
 * 再将上游响应转换回 Responses 格式返回给 Cursor。
 */

import { Router, Request, Response } from 'express';
import { Config } from '../config';
import { JsonDict, forwardRequest, iterOpenaiSse, iterAnthropicSse, iterResponsesSse, setupSseResponse, genId, bindClientDisconnect } from '../utils/http';
import { ThinkTagExtractor } from '../utils/thinkTag';
import { normalizeRequest, fixStreamChunk, fixResponse } from '../adapters/openaiCompatFixer';
import { ccToMessagesRequest, messagesToCcResponse, AnthropicStreamConverter } from '../adapters/ccAnthropicAdapter';
import {
  responsesToCc, ccToResponses, ResponsesStreamConverter,
} from '../adapters/responsesCcAdapter';
import {
  RouteContext, buildRouteContext, buildOpenaiTarget, buildAnthropicTarget,
  buildResponsesTarget, logRouteContext, logUsage, responsesErrorEvent,
} from './common';

export const responsesRouter = Router();

function dbg(message: string): void {
  if (Config.DEBUG) console.info(`[Responses调试] ${message}`);
}

responsesRouter.post('/v1/responses', async (req: Request, res: Response) => {
  try {
    const payload = req.body;
    const clientModel = payload.model || 'unknown';
    const isStream = payload.stream || false;
    const ctx = buildRouteContext(clientModel, isStream);

    const inputLen = Array.isArray(payload.input) ? payload.input.length
      : typeof payload.input === 'string' ? 1 : 0;

    logRouteContext('Responses', ctx, `输入项数=${inputLen}`);
    dbg(`原始请求字段=${Object.keys(payload)} 输入类型=${typeof payload.input}`);

    if (ctx.backend === 'responses') {
      await handleNativeResponsesBackend(ctx, payload, res);
    } else if (ctx.backend === 'anthropic') {
      await handleAnthropicBackend(ctx, payload, res);
    } else {
      await handleOpenaiBackend(ctx, payload, res);
    }
  } catch (e: any) {
    if (e.name === 'AbortError') return;
    console.error(`[Responses] 处理异常: ${e.message}`);
    if (!res.headersSent) {
      res.status(500).json({ error: { message: '服务器内部错误', type: 'server_error' } });
    }
  }
});

// ═══════════════════════════════════════════════════════════
//  原生 Responses 后端
// ═══════════════════════════════════════════════════════════

async function handleNativeResponsesBackend(
  ctx: RouteContext, payload: JsonDict, res: Response,
): Promise<void> {
  payload.model = ctx.upstreamModel;

  const [url, headers] = buildResponsesTarget(ctx);

  if (ctx.isStream) {
    await handleNativeResponsesStream(ctx, payload, url, headers, res);
  } else {
    const { response, error } = await forwardRequest(url, headers, payload);
    if (error) { res.status(502).json({ error: { message: error, type: 'upstream_error' } }); return; }

    const data: any = await response!.json();
    dbg(`上游原始响应=${JSON.stringify(data).slice(0, 1000)}`);
    data.model = ctx.clientModel;
    res.json(data);
  }
}

async function handleNativeResponsesStream(
  ctx: RouteContext, payload: JsonDict, url: string, headers: Record<string, string>, res: Response,
): Promise<void> {
  payload.stream = true;
  const converter = new ResponsesStreamConverter(genId('resp_'), ctx.clientModel);
  setupSseResponse(res);

  const { response, error, abort } = await forwardRequest(url, headers, payload, true);
  if (error) { res.write(responsesErrorEvent(error)); res.end(); return; }

  bindClientDisconnect(res, abort);
  let eventCount = 0;
  for await (const [eventType, eventData] of iterResponsesSse(response!)) {
    if (eventCount < 10) {
      dbg(`上游事件#${eventCount} 类型=${eventType} 数据=${JSON.stringify(eventData).slice(0, 500)}`);
    }
    for (const sseFrame of converter.processResponsesEvent(eventType, eventData)) {
      res.write(sseFrame);
    }
    eventCount++;
  }
  for (const finalFrame of converter.finalize()) {
    res.write(finalFrame);
  }
  dbg(`流式响应结束，共 ${eventCount} 个事件`);
  res.end();
}

// ═══════════════════════════════════════════════════════════
//  OpenAI (CC) 后端
// ═══════════════════════════════════════════════════════════

async function handleOpenaiBackend(
  ctx: RouteContext, payload: JsonDict, res: Response,
): Promise<void> {
  let ccPayload = responsesToCc(payload);
  ccPayload = normalizeRequest(ccPayload, ctx.upstreamModel);
  dbg(`已转换为 CC 请求：字段=${Object.keys(ccPayload)} 消息数=${(ccPayload.messages || []).length}`);

  const [url, headers] = buildOpenaiTarget(ctx);

  if (ctx.isStream) {
    await handleOpenaiStream(ctx, ccPayload, url, headers, res);
  } else {
    const { response, error } = await forwardRequest(url, headers, ccPayload);
    if (error) { res.status(502).json({ error: { message: error, type: 'upstream_error' } }); return; }

    const raw: any = await response!.json();
    const fixed = fixResponse(raw);
    dbg(`上游原始响应=${JSON.stringify(fixed).slice(0, 1000)}`);

    const data = ccToResponses(fixed, ctx.clientModel);
    logUsage('Responses', data.usage || {}, 'input_tokens', 'output_tokens');
    res.json(data);
  }
}

async function handleOpenaiStream(
  ctx: RouteContext, payload: JsonDict, url: string, headers: Record<string, string>, res: Response,
): Promise<void> {
  payload.stream = true;
  const converter = new ResponsesStreamConverter(genId('resp_'), ctx.clientModel);
  const thinkExtractor = new ThinkTagExtractor();
  setupSseResponse(res);

  const { response, error, abort } = await forwardRequest(url, headers, payload, true);
  if (error) { res.write(responsesErrorEvent(error)); res.end(); return; }

  bindClientDisconnect(res, abort);
  for (const startEvt of converter.startEvents()) {
    res.write(startEvt);
  }

  let chunkCount = 0;
  for await (const chunk of iterOpenaiSse(response!)) {
    if (chunk === null) break;
    if (chunkCount < 10) dbg(`CC片段#${chunkCount}=${JSON.stringify(chunk).slice(0, 500)}`);

    const fixed = fixStreamChunk(chunk);
    for (const thinkChunk of thinkExtractor.processChunk(fixed)) {
      for (const sseFrame of converter.processCcChunk(thinkChunk)) {
        res.write(sseFrame);
      }
    }
    chunkCount++;
  }

  for (const finalFrame of converter.finalize()) {
    res.write(finalFrame);
  }
  dbg(`流式响应结束，共 ${chunkCount} 个CC片段`);
  res.end();
}

// ═══════════════════════════════════════════════════════════
//  Anthropic 后端
// ═══════════════════════════════════════════════════════════

async function handleAnthropicBackend(
  ctx: RouteContext, payload: JsonDict, res: Response,
): Promise<void> {
  let ccPayload = responsesToCc(payload);
  ccPayload.model = ctx.upstreamModel;
  const anthropicPayload = ccToMessagesRequest(ccPayload);
  dbg(`已转换为 Messages 请求：字段=${Object.keys(anthropicPayload)} 消息数=${(anthropicPayload.messages || []).length}`);

  const [url, headers] = buildAnthropicTarget(ctx);

  if (ctx.isStream) {
    await handleAnthropicStream(ctx, anthropicPayload, url, headers, res);
  } else {
    const { response, error } = await forwardRequest(url, headers, anthropicPayload);
    if (error) { res.status(502).json({ error: { message: error, type: 'upstream_error' } }); return; }

    const raw: any = await response!.json();
    dbg(`上游原始响应=${JSON.stringify(raw).slice(0, 1000)}`);

    const ccResp = messagesToCcResponse(raw);
    const data = ccToResponses(ccResp, ctx.clientModel);
    logUsage('Responses', data.usage || {}, 'input_tokens', 'output_tokens');
    res.json(data);
  }
}

async function handleAnthropicStream(
  ctx: RouteContext, payload: JsonDict, url: string, headers: Record<string, string>, res: Response,
): Promise<void> {
  payload.stream = true;
  const converter = new ResponsesStreamConverter(genId('resp_'), ctx.clientModel);
  setupSseResponse(res);

  const { response, error, abort } = await forwardRequest(url, headers, payload, true);
  if (error) { res.write(responsesErrorEvent(error)); res.end(); return; }

  bindClientDisconnect(res, abort);
  for (const startEvt of converter.startEvents()) {
    res.write(startEvt);
  }

  let eventCount = 0;
  for await (const [eventType, eventData] of iterAnthropicSse(response!)) {
    if (eventCount < 10) {
      dbg(`上游事件#${eventCount} 类型=${eventType} 数据=${JSON.stringify(eventData).slice(0, 500)}`);
    }
    for (const sseFrame of converter.processAnthropicEvent(eventType, eventData)) {
      res.write(sseFrame);
    }
    eventCount++;
  }

  for (const finalFrame of converter.finalize()) {
    res.write(finalFrame);
  }
  dbg(`流式响应结束，共 ${eventCount} 个事件`);
  res.end();
}
