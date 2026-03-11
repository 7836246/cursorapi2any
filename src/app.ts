/**
 * Express 应用工厂
 *
 * 创建并配置 Express 应用，包含：
 * - CORS
 * - JSON body 解析
 * - 请求日志中间件
 * - 全局鉴权中间件
 * - 标准 JSON 错误处理
 * - 健康检查端点
 * - 路由注册
 */

import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import { Config } from './config';
import * as settings from './settings';
import { registerRoutes } from './routes';

export function createApp(): express.Express {
  const app = express();

  // CORS
  app.use(cors());

  // body 解析
  app.use(express.json({ limit: '50mb' }));

  // 加载持久化设置
  settings.load();

  // 请求日志（仅记录 API 请求）
  app.use(requestLogger);

  // 全局鉴权中间件
  app.use(authMiddleware);

  // 健康检查
  app.get('/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      uptime: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  // 注册路由
  registerRoutes(app);

  // JSON 错误处理
  app.use(errorHandler);

  return app;
}

// ─── 请求日志中间件 ──────────────────────────────

function requestLogger(req: Request, res: Response, next: NextFunction): void {
  // 只记录 /v1/ 和 /api/ 路径
  const path = req.path;
  if (!path.startsWith('/v1/') && !path.startsWith('/api/')) {
    next();
    return;
  }

  const start = Date.now();
  const originalEnd = res.end;

  res.end = function (this: Response, ...args: any[]) {
    const duration = Date.now() - start;
    const status = res.statusCode;
    const statusIcon = status < 400 ? '✓' : status < 500 ? '⚠' : '✗';
    console.info(`${statusIcon} ${req.method} ${path} → ${status} (${duration}ms)`);
    return (originalEnd as Function).apply(this, args);
  } as typeof res.end;

  next();
}

// ─── 鉴权中间件 ───────────────────────────────────

function authMiddleware(req: Request, res: Response, next: NextFunction): void {
  const accessKey = Config.ACCESS_API_KEY;
  if (!accessKey) { next(); return; }

  // 只对 /v1/ 开头的 API 路径做鉴权，管理面板和其他路径放行
  const path = req.path;
  if (!path.startsWith('/v1/')) { next(); return; }

  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7)
    : (req.headers['x-api-key'] as string || '');

  if (token === accessKey) { next(); return; }

  console.warn(`⛔ 鉴权拒绝: ${req.method} ${path}`);
  res.status(401).json({
    error: { message: '未授权访问', type: 'invalid_api_key' },
  });
}

// ─── 错误处理 ──────────────────────────────────────

function errorHandler(err: any, req: Request, res: Response, next: NextFunction): void {
  console.error(`✗ 未捕获异常 ${req.method} ${req.path}: ${err.message || err}`);
  if (res.headersSent) { next(err); return; }
  res.status(500).json({
    error: { message: '服务器内部错误', type: 'server_error' },
  });
}
