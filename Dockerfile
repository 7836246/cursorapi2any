# ---- 阶段 1: 构建 ----
FROM node:22-alpine AS builder

WORKDIR /build
COPY package.json package-lock.json* ./
RUN npm ci --production=false
COPY tsconfig.json ./
COPY src/ src/
RUN npm run build

# ---- 阶段 2: 运行环境 ----
FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --production
COPY --from=builder /build/dist dist/
COPY static/ static/

RUN mkdir -p data

EXPOSE 3029

CMD ["node", "dist/index.js"]
