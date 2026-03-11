/**
 * 环境变量配置
 *
 * 集中声明服务运行依赖的环境变量配置。
 * 使用 getter 确保在 dotenv 加载完成后才读取环境变量。
 */

export const Config = {
  /** 上游 API 地址 */
  get PROXY_TARGET_URL() { return process.env.PROXY_TARGET_URL || 'https://api.anthropic.com'; },
  /** 上游 API 密钥 */
  get PROXY_API_KEY() { return process.env.PROXY_API_KEY || ''; },
  /** 服务监听端口 */
  get PROXY_PORT() { return parseInt(process.env.PROXY_PORT || '3029', 10); },
  /** 请求超时时间（毫秒） */
  get API_TIMEOUT() { return parseInt(process.env.API_TIMEOUT || '300', 10) * 1000; },
  /** 访问鉴权密钥，留空则不启用鉴权 */
  get ACCESS_API_KEY() { return process.env.ACCESS_API_KEY || ''; },
  /** 调试模式：开启后输出详细的请求/响应日志 */
  get DEBUG() { return ['1', 'true', 'yes', 'on'].includes((process.env.DEBUG || '').toLowerCase()); },
};
