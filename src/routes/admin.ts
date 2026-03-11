/**
 * 路由: /admin 管理面板 + /v1/models + /api/admin/* 管理 API
 *
 * - /admin: 管理面板 HTML（SPA）
 * - /api/admin/login: 管理面板鉴权
 * - /api/admin/settings: 全局设置 CRUD
 * - /api/admin/mappings: 模型映射 CRUD
 * - /api/admin/test: 上游连接测试
 * - /v1/models: 模型列表（供 Cursor 查询）
 */

import { Router, Request, Response } from 'express';
import * as path from 'path';
import { Config } from '../config';
import * as settings from '../settings';
import { JsonDict } from '../utils/http';

export const adminRouter = Router();

const STATIC_DIR = path.join(path.dirname(path.dirname(__dirname)), 'static');

// ─── 管理面板页面 ─────────────────────────────────

adminRouter.get('/admin', (_req: Request, res: Response) => {
  res.sendFile(path.join(STATIC_DIR, 'admin.html'));
});

// ─── 管理面板鉴权 ──────────────────────────────────

adminRouter.post('/api/admin/login', (req: Request, res: Response) => {
  const { key, password } = req.body;
  const token = key || password || '';
  const accessKey = Config.ACCESS_API_KEY;

  if (!accessKey) {
    res.json({ ok: true, message: '未设置访问密码，已自动放行' });
    return;
  }
  if (token === accessKey) {
    res.json({ ok: true, message: '登录成功' });
    return;
  }
  res.status(401).json({ ok: false, message: '密码错误' });
});

// ─── 全局设置 CRUD ────────────────────────────────

adminRouter.get('/api/admin/settings', (_req: Request, res: Response) => {
  const current = settings.get();
  res.json({
    proxy_target_url: current.proxy_target_url || Config.PROXY_TARGET_URL,
    proxy_api_key: maskKey(current.proxy_api_key || Config.PROXY_API_KEY),
    env_target_url: Config.PROXY_TARGET_URL,
    env_api_key: maskKey(Config.PROXY_API_KEY),
  });
});

adminRouter.put('/api/admin/settings', (req: Request, res: Response) => {
  const { proxy_target_url, proxy_api_key } = req.body;
  const current = settings.get();

  if (proxy_target_url !== undefined) current.proxy_target_url = proxy_target_url;
  if (proxy_api_key !== undefined) current.proxy_api_key = proxy_api_key;

  settings.save(current);
  console.info('[管理] 全局设置已更新');
  res.json({ ok: true, message: '设置已保存' });
});

// 兼容 POST
adminRouter.post('/api/admin/settings', (req: Request, res: Response) => {
  const { proxy_target_url, proxy_api_key } = req.body;
  const current = settings.get();

  if (proxy_target_url !== undefined) current.proxy_target_url = proxy_target_url;
  if (proxy_api_key !== undefined) current.proxy_api_key = proxy_api_key;

  settings.save(current);
  console.info('[管理] 全局设置已更新');
  res.json({ ok: true, message: '设置已保存' });
});

// ─── 模型映射 CRUD ────────────────────────────────

adminRouter.get('/api/admin/mappings', (_req: Request, res: Response) => {
  const mappings = settings.get().model_mappings || {};
  res.json(mappings);
});

adminRouter.post('/api/admin/mappings', (req: Request, res: Response) => {
  const { name, client_model, upstream_model, backend, target_url, api_key } = req.body;
  const modelName = name || client_model;
  if (!modelName) {
    res.status(400).json({ ok: false, message: '模型名不可为空' });
    return;
  }

  const current = settings.get();
  if (!current.model_mappings) current.model_mappings = {};

  current.model_mappings[modelName] = {
    upstream_model: upstream_model || modelName,
    backend: backend || 'auto',
    target_url: target_url || '',
    api_key: api_key || '',
  };

  settings.save(current);
  console.info(`[管理] 新增/更新映射: ${modelName}`);
  res.json({ ok: true, message: '映射已保存' });
});

adminRouter.put('/api/admin/mappings/:model', (req: Request<{ model: string }>, res: Response) => {
  const oldName = req.params.model;
  const { name, upstream_model, backend, target_url, api_key } = req.body;
  const newName = name || oldName;

  const current = settings.get();
  if (!current.model_mappings) current.model_mappings = {};

  // 如果改名了，删除旧的
  if (newName !== oldName && oldName in current.model_mappings) {
    delete current.model_mappings[oldName];
  }

  current.model_mappings[newName] = {
    upstream_model: upstream_model || newName,
    backend: backend || 'auto',
    target_url: target_url || '',
    api_key: api_key || '',
  };

  settings.save(current);
  console.info(`[管理] 更新映射: ${oldName}${newName !== oldName ? ` → ${newName}` : ''}`);
  res.json({ ok: true, message: '映射已更新' });
});

adminRouter.delete('/api/admin/mappings/:model', (req: Request<{ model: string }>, res: Response) => {
  const modelName = req.params.model;
  const current = settings.get();
  const mappings = current.model_mappings || {};

  if (!(modelName in mappings)) {
    res.status(404).json({ ok: false, message: '映射不存在' });
    return;
  }

  delete mappings[modelName];
  current.model_mappings = mappings;
  settings.save(current);
  console.info(`[管理] 已删除映射: ${modelName}`);
  res.json({ ok: true, message: '映射已删除' });
});

// ─── 上游连接测试 ─────────────────────────────────

adminRouter.post('/api/admin/test', async (req: Request, res: Response) => {
  const { url, api_key } = req.body;
  const targetUrl = url || settings.getUrl();
  const targetKey = api_key || settings.getKey();

  if (!targetUrl) {
    res.json({ ok: false, message: '未配置中转站地址' });
    return;
  }

  try {
    const modelsUrl = `${targetUrl.replace(/\/+$/, '')}/v1/models`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);

    const resp = await fetch(modelsUrl, {
      headers: {
        'Authorization': `Bearer ${targetKey}`,
        'x-api-key': targetKey,
      },
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (resp.ok) {
      const data: any = await resp.json();
      const modelCount = Array.isArray(data.data) ? data.data.length : 0;
      res.json({ ok: true, message: `连接成功，上游返回 ${modelCount} 个模型`, status: resp.status });
    } else {
      const text = await resp.text();
      res.json({ ok: false, message: `上游返回 ${resp.status}: ${text.slice(0, 200)}`, status: resp.status });
    }
  } catch (e: any) {
    const msg = e.name === 'AbortError' ? '连接超时（10秒）' : e.message;
    res.json({ ok: false, message: `连接失败: ${msg}` });
  }
});

// ─── 模型列表 ──────────────────────────────────────

adminRouter.get('/v1/models', (_req: Request, res: Response) => {
  const mappings = settings.get().model_mappings || {};
  const data: JsonDict[] = [];

  for (const [key, value] of Object.entries(mappings)) {
    const mapping = value as JsonDict;
    data.push({
      id: key,
      object: 'model',
      owned_by: mapping.backend || 'custom',
    });
  }

  res.json({ object: 'list', data });
});

// ─── 辅助函数 ──────────────────────────────────────

function maskKey(key: string): string {
  if (!key || key.length <= 8) return key ? '****' : '';
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}

// ─── 管理面板静态资源（放在最后，避免匹配 API 路由）────

adminRouter.get('/static/*', (req: Request, res: Response) => {
  const fileName = req.path.replace('/static/', '');
  res.sendFile(path.join(STATIC_DIR, fileName));
});
