/**
 * 工具参数修复
 *
 * 修复 LLM 生成的工具调用参数中的常见问题：
 *   - 智能引号 → 普通引号
 *   - file_path → path 字段映射
 *   - StrReplace 工具的 old_string 精确匹配修复
 *   - Anthropic tool_use 块的 ID 和 stop_reason 修复
 */

import * as fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { JsonDict } from './http';

// 智能引号字符集
const SMART_DOUBLE = new Set('«»\u201c\u201d\u275e\u201f\u201e\u275d\u00bb');
const SMART_SINGLE = new Set('\u2018\u2019\u201a\u201b');

/** 规范化工具参数：file_path → path */
export function normalizeArgs(args: JsonDict): JsonDict {
  if (typeof args === 'object' && args !== null && 'file_path' in args && !('path' in args)) {
    args.path = args.file_path;
    delete args.file_path;
  }
  return args;
}

/**
 * 修复 StrReplace/search_replace 工具的精确匹配问题
 *
 * 当 old_string 包含智能引号导致无法精确匹配文件内容时，
 * 用容错正则在文件中查找唯一匹配并替换为实际内容。
 */
export function repairStrReplaceArgs(toolName: string, args: JsonDict): JsonDict {
  if (typeof args !== 'object' || args === null) return args;

  const nameLower = (toolName || '').toLowerCase();
  if (!nameLower.includes('str_replace') && !nameLower.includes('search_replace')) {
    return args;
  }

  const oldStr: string | undefined = args.old_string || args.old_str;
  if (!oldStr) return args;

  const filePath: string | undefined = args.path || args.file_path;
  if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return args;
  }

  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return args;
  }

  // 已精确匹配，无需修复
  if (content.includes(oldStr)) return args;

  // 构建容错正则尝试匹配
  const pattern = buildFuzzyPattern(oldStr);
  let matches: RegExpMatchArray[];
  try {
    const regex = new RegExp(pattern, 'g');
    matches = Array.from(content.matchAll(regex));
  } catch {
    return args;
  }

  // 仅在唯一匹配时修复
  if (matches.length !== 1) return args;

  const matched = matches[0][0];
  if ('old_string' in args) args.old_string = matched;
  else if ('old_str' in args) args.old_str = matched;

  // 同步修复 new_string 中的智能引号
  const newStr = args.new_string || args.new_str;
  if (newStr) {
    const fixed = replaceSmartQuotes(newStr);
    if ('new_string' in args) args.new_string = fixed;
    else if ('new_str' in args) args.new_str = fixed;
  }

  return args;
}

/** 修复 Anthropic 响应中的 tool_use 块（补全 ID、修正 stop_reason） */
export function fixAnthropicToolUse(responseData: JsonDict): JsonDict {
  if (typeof responseData !== 'object' || responseData === null) return responseData;

  const content = responseData.content;
  if (!Array.isArray(content)) return responseData;

  let hasToolUse = false;
  for (const block of content) {
    if (typeof block === 'object' && block !== null && block.type === 'tool_use') {
      hasToolUse = true;
      if (!block.id) {
        block.id = `toolu_${uuidv4().replace(/-/g, '').slice(0, 24)}`;
      }
    }
  }

  if (hasToolUse && responseData.stop_reason !== 'tool_use') {
    responseData.stop_reason = 'tool_use';
  }

  return responseData;
}

// ─── 内部辅助 ──────────────────────────────────────

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildFuzzyPattern(text: string): string {
  const parts: string[] = [];
  for (const ch of text) {
    if (SMART_DOUBLE.has(ch) || ch === '"') {
      parts.push('["\u00ab\u201c\u201d\u275e\u201f\u201e\u275d\u00bb]');
    } else if (SMART_SINGLE.has(ch) || ch === "'") {
      parts.push("['\\u2018\\u2019\\u201a\\u201b]");
    } else if (ch === ' ' || ch === '\t') {
      parts.push('\\s+');
    } else if (ch === '\\') {
      parts.push('\\\\{1,2}');
    } else {
      parts.push(escapeRegExp(ch));
    }
  }
  return parts.join('');
}

function replaceSmartQuotes(text: string): string {
  return Array.from(text)
    .map((ch) => {
      if (SMART_DOUBLE.has(ch)) return '"';
      if (SMART_SINGLE.has(ch)) return "'";
      return ch;
    })
    .join('');
}
