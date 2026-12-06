// @ts-expect-error -- 项目未安装 @types/node，vite.config.ts 仅在 Node 构建期执行
import { existsSync, readdirSync, rmSync } from 'node:fs';
// @ts-expect-error -- 项目未安装 @types/node，vite.config.ts 仅在 Node 构建期执行
import { join, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

type DirentLike = { name: string; isDirectory(): boolean; isFile(): boolean };

function stripPdfjsSourceMaps(): Plugin {
  let outDir = 'dist';
  const removeMaps = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true }) as DirentLike[]) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) removeMaps(full);
      else if (entry.isFile() && entry.name.endsWith('.map')) rmSync(full);
    }
  };
  return {
    name: 'strip-pdfjs-sourcemaps',
    apply: 'build',
    configResolved(config) {
      outDir = config.build.outDir;
    },
    closeBundle() {
      removeMaps(resolve(outDir, 'pdfjs'));
    },
  };
}

export default defineConfig({
  plugins: [react(), stripPdfjsSourceMaps()],
  clearScreen: false,
  server: {
    host: '127.0.0.1',
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ['**/src-tauri/target/**', '**/.local/**', '**/dist/**'],
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (/\/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'react';
        },
      },
    },
  },
});
