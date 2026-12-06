import { chromium } from '@playwright/test';
import { createServer, preview } from 'vite';

/**
 * 启动绑定随机可用端口的 Vite preview 服务，避免测试脚本硬编码端口冲突与僵尸子进程。
 */
export async function startPreviewServer() {
  const server = await preview({ preview: { host: '127.0.0.1', port: 0, open: false } });
  const address = server.httpServer.address();
  const port = typeof address === 'object' && address ? address.port : 4173;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => server.close(),
  };
}

/**
 * 启动绑定随机可用端口的 Vite dev 服务。
 */
export async function startDevServer(cacheDir) {
  const server = await createServer({
    ...(cacheDir ? { cacheDir } : {}),
    server: { host: '127.0.0.1', port: 0 },
  });
  await server.listen();
  const url = server.resolvedUrls?.local?.[0]?.replace(/\/$/, '') ?? '';
  return {
    url,
    close: () => server.close(),
  };
}

/**
 * 统一启动 Playwright 浏览器实例（优先读取 PDFREADER_CHROMIUM，Windows 默认使用系统 Edge）。
 */
export async function launchTestBrowser(extraOptions = {}) {
  const launchOptions = process.env.PDFREADER_CHROMIUM
    ? { executablePath: process.env.PDFREADER_CHROMIUM }
    : process.platform === 'win32'
      ? { channel: 'msedge' }
      : {};
  return chromium.launch({ ...launchOptions, ...extraOptions });
}
