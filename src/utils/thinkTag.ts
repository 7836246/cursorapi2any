/**
 * <think> 标签提取器
 *
 * 部分上游 API（如 DeepSeek）使用 <think>...</think> 标签包裹思考内容，
 * 而 Cursor 期望 reasoning_content 字段。本模块在流式和非流式响应中
 * 提取 <think> 标签内容并转为 reasoning_content。
 */

import { JsonDict } from './http';

const THINK_RE = /<think>([\s\S]*?)<\/think>/;

/**
 * 从文本中提取 <think> 标签（非流式）
 * 返回: [cleanedContent, reasoningContent]
 */
export function extractFromText(content: string): [string | null, string | null] {
  if (typeof content !== 'string' || !content.includes('<think>')) {
    return [content, null];
  }
  const match = THINK_RE.exec(content);
  if (!match) {
    return [content, null];
  }
  const reasoning = match[1].trim();
  const cleaned = (content.slice(0, match.index) + content.slice(match.index + match[0].length)).trim() || null;
  return [cleaned, reasoning];
}

/**
 * 流式 <think> 标签提取器
 *
 * 处理跨 chunk 的 <think>...</think> 标签，将标签内的文本
 * 转为 reasoning_content delta，标签外的文本保持为 content delta。
 */
export class ThinkTagExtractor {
  private _inThinking = false;

  /** 处理一个流式 chunk，返回转换后的 chunk 列表 */
  processChunk(chunk: JsonDict): JsonDict[] {
    for (const choice of (chunk.choices || [])) {
      const delta = choice.delta || {};
      if (delta.reasoning_content) {
        return [chunk];
      }
      const content = delta.content;
      if (content === undefined || content === null || content === '') {
        return [chunk];
      }
      return this._split(chunk, content as string);
    }
    return [chunk];
  }

  private _split(chunk: JsonDict, text: string): JsonDict[] {
    const results: JsonDict[] = [];

    if (this._inThinking) {
      const end = text.indexOf('</think>');
      if (end >= 0) {
        this._inThinking = false;
        if (text.slice(0, end)) {
          results.push(ThinkTagExtractor._make(chunk, undefined, text.slice(0, end)));
        }
        const rest = text.slice(end + 8).replace(/^\n+/, '');
        if (rest) {
          results.push(ThinkTagExtractor._make(chunk, rest));
        }
      } else {
        results.push(ThinkTagExtractor._make(chunk, undefined, text));
      }
    } else {
      const start = text.indexOf('<think>');
      if (start >= 0) {
        const before = text.slice(0, start);
        const after = text.slice(start + 7);
        if (before) {
          results.push(ThinkTagExtractor._make(chunk, before));
        }
        const end = after.indexOf('</think>');
        if (end >= 0) {
          if (after.slice(0, end)) {
            results.push(ThinkTagExtractor._make(chunk, undefined, after.slice(0, end)));
          }
          const rest = after.slice(end + 8).replace(/^\n+/, '');
          if (rest) {
            results.push(ThinkTagExtractor._make(chunk, rest));
          }
        } else {
          this._inThinking = true;
          if (after) {
            results.push(ThinkTagExtractor._make(chunk, undefined, after));
          }
        }
      } else {
        results.push(chunk);
      }
    }

    return results.length ? results : [chunk];
  }

  /** 根据模板 chunk 构造新的 delta chunk */
  private static _make(
    template: JsonDict,
    content?: string,
    reasoning?: string,
  ): JsonDict {
    const delta: JsonDict = {};
    if (content !== undefined) {
      delta.content = content;
    }
    if (reasoning !== undefined) {
      delta.reasoning_content = reasoning;
    }
    return {
      id: template.id || '',
      object: 'chat.completion.chunk',
      model: template.model || '',
      choices: [{ index: 0, delta, finish_reason: null }],
    };
  }
}
