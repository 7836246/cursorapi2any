/**
 * 路由层公共辅助
 *
 * 收敛多个数据面路由都会用到的上下文解析、上游目标构造、日志输出和
 * SSE 消息拼装逻辑。
 */

import { JsonDict, buildOpenaiHeaders, buildAnthropicHeaders } from '../utils/http';
import * as settings from '../settings';

export interface RouteContext {
  clientModel: string;
  upstreamModel: string;
  backend: string;
  targetUrl: string;
  apiKey: string;
  isStream: boolean;
}

export function buildRouteContext(clientModel: string, isStream: boolean): RouteContext {
  const mapping = settings.resolveModel(clientModel);
  return {
    clientModel,
    upstreamModel: mapping.upstream_model,
    backend: mapping.backend,
    targetUrl: mapping.target_url,
    apiKey: mapping.api_key,
    isStream,
  };
}

export function buildOpenaiTarget(ctx: RouteContext): [string, Record<string, string>] {
  const url = `${ctx.targetUrl.replace(/\/+$/, '')}/v1/chat/completions`;
  const headers = buildOpenaiHeaders(ctx.apiKey);
  return [url, headers];
}

export function buildResponsesTarget(ctx: RouteContext): [string, Record<string, string>] {
  const url = `${ctx.targetUrl.replace(/\/+$/, '')}/v1/responses`;
  const headers = buildOpenaiHeaders(ctx.apiKey);
  return [url, headers];
}

export function buildAnthropicTarget(ctx: RouteContext): [string, Record<string, string>] {
  const url = `${ctx.targetUrl.replace(/\/+$/, '')}/v1/messages`;
  const headers = buildAnthropicHeaders(ctx.apiKey);
  return [url, headers];
}

export function logRouteContext(routeName: string, ctx: RouteContext, extra = ''): void {
  const parts = [
    `[${routeName}]`,
    `模型=${ctx.clientModel}`,
    `上游模型=${ctx.upstreamModel}`,
    `后端=${ctx.backend}`,
    `流式=${ctx.isStream}`,
  ];
  if (extra) parts.push(extra);
  console.info(parts.join(' '));
}

export function logUsage(
  routeName: string,
  usage: JsonDict,
  inputKey: string,
  outputKey: string,
): void {
  console.info(
    `[${routeName}] 请求完成 输入令牌=${usage[inputKey] || 0} 输出令牌=${usage[outputKey] || 0}`,
  );
}

export function sseDataMessage(data: any): string {
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  return `data: ${payload}\n\n`;
}

export function sseEventMessage(eventType: string, data: any): string {
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  return `event: ${eventType}\ndata: ${payload}\n\n`;
}

export function chatErrorChunk(message: string, errorType = 'upstream_error'): string {
  return sseDataMessage({ error: { message, type: errorType } });
}

export function responsesErrorEvent(message: string): string {
  return sseEventMessage('error', { error: message });
}
