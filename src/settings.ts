/**
 * 持久化配置管理
 *
 * 使用 data/settings.json 存储可通过管理面板修改的设置：
 *   - proxy_target_url / proxy_api_key: 可覆盖环境变量的全局配置
 *   - model_mappings: Cursor 模型名 → {upstream_model, backend, target_url, api_key}
 */

import * as fs from 'fs';
import * as path from 'path';
import { Config } from './config';
import { JsonDict } from './utils/http';

const ROOT_DIR = path.dirname(__dirname);
const DATA_DIR = path.join(ROOT_DIR, 'data');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

let cache: JsonDict | null = null;

const DEFAULTS: JsonDict = {
  proxy_target_url: '',
  proxy_api_key: '',
  model_mappings: {},
};

/** 从持久化文件读取配置并刷新内存缓存 */
export function load(): JsonDict {
  if (fs.existsSync(SETTINGS_FILE)) {
    try {
      const raw = fs.readFileSync(SETTINGS_FILE, 'utf-8');
      cache = { ...DEFAULTS, ...JSON.parse(raw) };
    } catch {
      cache = { ...DEFAULTS };
    }
  } else {
    cache = { ...DEFAULTS };
  }
  return { ...cache };
}

/** 将当前配置写回到持久化文件并同步缓存 */
export function save(data: JsonDict): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  cache = { ...DEFAULTS, ...data };
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(cache, null, 2), 'utf-8');
}

/** 获取当前配置快照 */
export function get(): JsonDict {
  if (cache === null) return load();
  return { ...cache };
}

/** 获取当前生效的上游 URL */
export function getUrl(): string {
  return get().proxy_target_url || Config.PROXY_TARGET_URL;
}

/** 获取当前生效的 API 密钥 */
export function getKey(): string {
  return get().proxy_api_key || Config.PROXY_API_KEY;
}

/** 解析模型映射并返回完整的上游路由信息 */
export function resolveModel(modelName: string): JsonDict {
  const settings = get();
  const mappings = settings.model_mappings || {};
  const baseUrl = getUrl();
  const baseKey = getKey();

  if (modelName in mappings) {
    const m = mappings[modelName];
    let backend = m.backend;
    if (!backend || backend === 'auto') {
      backend = autoDetect(modelName);
    }
    return {
      upstream_model: m.upstream_model || modelName,
      backend,
      target_url: m.target_url || baseUrl,
      api_key: m.api_key || baseKey,
    };
  }

  return {
    upstream_model: modelName,
    backend: autoDetect(modelName),
    target_url: baseUrl,
    api_key: baseKey,
  };
}

/**
 * 根据模型名关键字推断默认后端协议类型。
 * 命中 claude 或 anthropic 走 Anthropic，其余默认 OpenAI 兼容。
 */
function autoDetect(name: string): string {
  const lower = (name || '').toLowerCase();
  return lower.includes('claude') || lower.includes('anthropic') ? 'anthropic' : 'openai';
}
