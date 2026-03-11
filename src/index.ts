/**
 * 服务入口
 *
 * 加载 .env 并启动 HTTP 服务，支持 graceful shutdown。
 */

// 必须在所有 import 之前加载环境变量
// eslint-disable-next-line @typescript-eslint/no-var-requires
require('dotenv').config();

import { Config } from './config';
import { createApp } from './app';

const app = createApp();

const server = app.listen(Config.PROXY_PORT, '0.0.0.0', () => {
  console.log('');
  console.log('  ⚡ API → Cursor 代理服务 (TypeScript Edition)');
  console.log('  ─'.repeat(24));
  console.log(`  监听端口  : ${Config.PROXY_PORT}`);
  console.log(`  管理面板  : http://localhost:${Config.PROXY_PORT}/admin`);
  console.log(`  健康检查  : http://localhost:${Config.PROXY_PORT}/health`);
  console.log(`  调试模式  : ${Config.DEBUG ? '✓ 开启' : '✗ 关闭'}`);
  console.log(`  鉴权      : ${Config.ACCESS_API_KEY ? '✓ 已启用' : '⚠ 未设置'}`);
  console.log('  ─'.repeat(24));
  console.log('');
});

// ─── Graceful Shutdown ────────────────────────────

function shutdown(signal: string) {
  console.log(`\n  ⏹ 收到 ${signal}，正在优雅关闭...`);
  server.close(() => {
    console.log('  ✓ 服务已停止\n');
    process.exit(0);
  });
  // 10 秒后强制退出
  setTimeout(() => {
    console.error('  ✗ 强制退出（超时 10s）');
    process.exit(1);
  }, 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
