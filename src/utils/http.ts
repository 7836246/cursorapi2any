/**
 * HTTP 工具 - 请求头构建、上游转发、SSE 流解析、响应构建
 */

import { v4 as uuidv4 } from 'uuid';
import { Response as ExpressResponse } from 'express';
import { Config } from '../config';

export type JsonDict = Record<string, any>;

export function genId(prefix = ''): string {
  return `${prefix}${uuidv4().replace(/-/g, '').slice(0, 24)}`;
}

// ─── 请求头构建 ────────────────────────────────────

export function buildOpenaiHeaders(apiKey: string): Record<string, string> {
  return {
    'Authorization': `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };
}

export function buildAnthropicHeaders(apiKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    'anthropic-version': '2023-06-01',
    'Content-Type': 'application/json',
  };
  if (apiKey.startsWith('sk-')) {
    headers['x-api-key'] = apiKey;
  } else {
    headers['Authorization'] = `Bearer ${apiKey}`;
  }
  return headers;
}

// ─── 响应构建 ──────────────────────────────────────

export function setupSseResponse(res: ExpressResponse): void {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
}

export function errorJson(
  message: string,
  errorType = 'proxy_error',
  status = 502,
): { body: JsonDict; status: number } {
  return {
    body: { error: { message, type: errorType } },
    status,
  };
}

// ─── 上游请求转发 ──────────────────────────────────

export interface ForwardResult {
  response: Response | null;
  error: string | null;
  /** 调用 abort() 可中止上游请求（用于客户端断开时释放资源） */
  abort: () => void;
}

export async function forwardRequest(
  url: string,
  headers: Record<string, string>,
  payload: JsonDict,
  stream = false,
): Promise<ForwardResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Config.API_TIMEOUT);
  const abort = () => {
    clearTimeout(timeout);
    controller.abort();
  };

  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (resp.status !== 200) {
      const body = await resp.text();
      console.warn(`上游返回 ${resp.status}: ${body.slice(0, 300)}`);
      if (stream) {
        return { response: null, error: `上游错误 ${resp.status}: ${body}`, abort };
      }
      return { response: null, error: body, abort };
    }
    return { response: resp, error: null, abort };
  } catch (e: any) {
    clearTimeout(timeout);
    console.error(`请求上游失败: ${e.message}`);
    return { response: null, error: e.message, abort };
  }
}

/**
 * 绑定客户端断开事件：当 Express response 关闭时自动 abort 上游请求。
 * 返回一个标志函数，调用后可检查客户端是否已断开。
 */
export function bindClientDisconnect(
  res: ExpressResponse,
  abort: () => void,
): () => boolean {
  let disconnected = false;
  res.on('close', () => {
    if (!res.writableFinished) {
      disconnected = true;
      abort();
      console.info('⚡ 客户端断开，已中止上游请求');
    }
  });
  return () => disconnected;
}

// ─── SSE 流解析 ───────────────────────────────────

/**
 * 解析 OpenAI SSE 流，yield chunk 字典；yield null 表示 [DONE]
 */
export async function* iterOpenaiSse(
  response: Response,
): AsyncGenerator<JsonDict | null> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop()!;

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;
        const dataStr = trimmed.slice(5).trim();
        if (dataStr === '[DONE]') {
          yield null;
          return;
        }
        try {
          yield JSON.parse(dataStr);
        } catch {
          continue;
        }
      }
    }
  } catch (e: any) {
    // AbortError 是正常的客户端断开，不需要报错
    if (e.name !== 'AbortError') throw e;
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

/**
 * 解析带 event/data 的通用 SSE 流
 */
async function* iterEventSse(
  response: Response,
): AsyncGenerator<[string, JsonDict]> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let eventType = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop()!;

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (trimmed.startsWith('event:')) {
          eventType = trimmed.slice(6).trim();
        } else if (trimmed.startsWith('data:')) {
          const dataStr = trimmed.slice(5).trim();
          if (!dataStr) continue;
          try {
            yield [eventType, JSON.parse(dataStr)];
          } catch {
            continue;
          }
        }
      }
    }
  } catch (e: any) {
    if (e.name !== 'AbortError') throw e;
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

/** 解析 Anthropic SSE 流 */
export async function* iterAnthropicSse(
  response: Response,
): AsyncGenerator<[string, JsonDict]> {
  yield* iterEventSse(response);
}

/** 解析 OpenAI Responses SSE 流 */
export async function* iterResponsesSse(
  response: Response,
): AsyncGenerator<[string, JsonDict]> {
  yield* iterEventSse(response);
}
