#!/bin/bash
# ═══════════════════════════════════════════════════
#  API2Cursor-TS PM2 部署脚本
# ═══════════════════════════════════════════════════

set -e

GREEN='\033[0;32m'
RED='\033[0;31m'
NC='\033[0m'

log() { echo -e "${GREEN}[✓]${NC} $1"; }
err() { echo -e "${RED}[✗]${NC} $1"; exit 1; }

echo ""
echo "══════════════════════════════════════════════"
echo "  API2Cursor-TS 部署"
echo "══════════════════════════════════════════════"
echo ""

# 检查环境
command -v node &>/dev/null || err "未找到 Node.js"
command -v pm2  &>/dev/null || err "未找到 PM2，请运行: npm i -g pm2"

log "Node $(node -v) | PM2 $(pm2 -v)"

# 安装依赖
log "安装依赖..."
npm ci --production=false

# 编译 TypeScript
log "编译 TypeScript..."
npx tsc

# 创建目录
mkdir -p data logs

# 如果已有旧进程，先停掉
pm2 delete api2cursor 2>/dev/null || true

# 用 PM2 启动
log "启动服务..."
pm2 start ecosystem.config.js

# 保存 PM2 进程列表（开机自启）
pm2 save

echo ""
echo "══════════════════════════════════════════════"
echo "  部署完成!"
echo "══════════════════════════════════════════════"

PORT=$(grep -oP 'PROXY_PORT=\K\d+' .env 2>/dev/null || echo "18923")
IP=$(hostname -I 2>/dev/null | awk '{print $1}' || echo "YOUR_IP")

echo ""
log "服务地址:"
echo "  API:    http://${IP}:${PORT}/v1"
echo "  管理:   http://${IP}:${PORT}/admin"
echo "  健康:   http://${IP}:${PORT}/health"
echo ""
log "常用命令:"
echo "  查看状态:  pm2 status"
echo "  查看日志:  pm2 logs api2cursor"
echo "  重启服务:  pm2 restart api2cursor"
echo "  停止服务:  pm2 stop api2cursor"
echo ""
