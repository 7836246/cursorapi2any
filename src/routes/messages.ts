/**
 * 路由: /v1/messages
 *
 * Anthropic Messages API 透传。当 Cursor 直接发送 Anthropic 格式请求时，
 * 根据模型映射找到上游地址和密钥，转发到上游并原样返回。
 * 处理非标准的 reasoning_content 字段，将其注入为标准的 thinking blocks。
 */

import { Router, Request, Response } from 'express';
import * as settings from '../settings';
import {
  JsonDict, buildAnthropicHeaders, forwardRequest,
  setupSseResponse, bindClientDisconnect,
} from '../utils/http';

export const messagesRouter = Router();

messagesRouter.post('/v1/messages', async (req: Request, res: Response) => {
  try {
    const payload = req.body;
    const model = payload.model || 'unknown';
    const isStream = payload.stream || false;

    // 走模型映射，获取该模型对应的上游地址和密钥
    const mapping = settings.resolveModel(model);
    const urlBase = mapping.target_url;
    const apiKey = mapping.api_key;

    console.info(`[透传] model=${model} 上游=${mapping.upstream_model} 后端=${mapping.backend} 流式=${isStream}`);

    // 替换为上游模型名
    payload.model = mapping.upstream_model;

    const headers = buildAnthropicHeaders(apiKey);
    const url = `${urlBase.replace(/\/+$/, '')}/v1/messages`;

    if (!isStream) {
      const { response, error } = await forwardRequest(url, headers, payload);
      if (error) {
        res.status(502).json({ error: { message: error, type: 'upstream_error' } });
        return;
      }
      const data: any = await response!.json();
      injectThinking(data);
      res.json(data);
      return;
    }

    // 流式透传
    setupSseResponse(res);

    const { response, error, abort } = await forwardRequest(url, headers, payload, true);
    if (error) {
      res.write(`data: ${JSON.stringify({ error: { message: error, type: 'upstream_error' } })}\n\n`);
      res.end();
      return;
    }

    // 客户端断开时中止上游
    bindClientDisconnect(res, abort);

    await processStream(response!, res);
  } catch (e: any) {
    // AbortError 是客户端主动断开，静默处理
    if (e.name === 'AbortError') return;
    console.error(`[透传] 处理异常: ${e.message}`);
    if (!res.headersSent) {
      res.status(500).json({ error: { message: '服务器内部错误', type: 'server_error' } });
    }
  }
});

// ─── 内部辅助 ─────────────────────────────────────

function injectThinking(data: JsonDict): void {
  const rc = data.reasoning_content || data.reasoningContent;
  delete data.reasoning_content;
  delete data.reasoningContent;
  if (!rc) return;

  let content = data.content;
  if (!Array.isArray(content)) content = [];

  // 避免重复注入
  if (content.some((b: any) => typeof b === 'object' && b?.type === 'thinking')) return;

  content.unshift({ type: 'thinking', thinking: rc });
  data.content = content;
  console.info(`已注入 thinking block (${rc.length} 字符)`);
}

async function processStream(resp: globalThis.Response, res: Response): Promise<void> {
  const reader = resp.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let reasoningBuf = '';
  let injected = false;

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

        if (!trimmed.startsWith('data:')) {
          res.write(trimmed + '\n\n');
          continue;
        }

        const dataStr = trimmed.slice(5).trim();
        if (!dataStr) {
          res.write(trimmed + '\n\n');
          continue;
        }

        let eventData: JsonDict;
        try {
          eventData = JSON.parse(dataStr);
        } catch {
          res.write(trimmed + '\n\n');
          continue;
        }

        let modified = false;

        // 提取 reasoning_content
        for (const containerKey of ['message', 'delta']) {
          const container = eventData[containerKey];
          if (!container) continue;
          const rc = container.reasoning_content || container.reasoningContent;
          if (rc) {
            delete container.reasoning_content;
            delete container.reasoningContent;
            reasoningBuf += rc;
            modified = true;
          }
        }

        // 在首个 text_delta 前注入 thinking blocks
        if (reasoningBuf && !injected) {
          if (eventData.delta?.type === 'text_delta') {
            injected = true;
            for (const block of emitThinkingBlocks(reasoningBuf)) {
              res.write(block);
            }
            reasoningBuf = '';
          }
        }

        if (modified) {
          res.write(`data: ${JSON.stringify(eventData)}\n\n`);
        } else {
          res.write(trimmed + '\n\n');
        }
      }
    }
  } catch (e: any) {
    if (e.name !== 'AbortError') throw e;
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  res.end();
}

function* emitThinkingBlocks(text: string): Generator<string> {
  yield `event: content_block_start\ndata: ${JSON.stringify({
    type: 'content_block_start', index: 0,
    content_block: { type: 'thinking', thinking: '' },
  })}\n\n`;
  yield `event: content_block_delta\ndata: ${JSON.stringify({
    type: 'content_block_delta', index: 0,
    delta: { type: 'thinking_delta', thinking: text },
  })}\n\n`;
  yield `event: content_block_stop\ndata: ${JSON.stringify({
    type: 'content_block_stop', index: 0,
  })}\n\n`;
}
