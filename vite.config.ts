// @ts-expect-error -- 项目未安装 @types/node，vite.config.ts 仅在 Node 构建期执行
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
// @ts-expect-error -- 项目未安装 @types/node，vite.config.ts 仅在 Node 构建期执行
import { join, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

type DirentLike = { name: string; isDirectory(): boolean; isFile(): boolean };

function optimizeDesktopDist(): Plugin {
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
    name: 'optimize-desktop-dist',
    apply: 'build',
    configResolved(config) {
      outDir = config.build.outDir;
    },
    closeBundle() {
      removeMaps(resolve(outDir, 'pdfjs'));
      // Windows WebView2 原生完整支持 woff2，剥离 KaTeX 冗余 .woff / .ttf 字体及其 CSS fallback
      const assetsDir = resolve(outDir, 'assets');
      if (!existsSync(assetsDir)) return;
      for (const entry of readdirSync(assetsDir, { withFileTypes: true }) as DirentLike[]) {
        if (!entry.isFile()) continue;
        const full = join(assetsDir, entry.name);
        if (/^KaTeX_.*\.(?:ttf|woff)$/.test(entry.name)) {
          rmSync(full);
        } else if (entry.name.endsWith('.css')) {
          const css = readFileSync(full, 'utf8');
          const trimmed = css.replace(/,url\([^)]*KaTeX_[^)]*\.(?:woff|ttf)\)\s*format\([^)]+\)/g, '');
          if (trimmed !== css) writeFileSync(full, trimmed);
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), optimizeDesktopDist()],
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
    target: 'chrome120',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (/\/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'react';
          if (/\/node_modules\/@codemirror\//.test(id)) return 'codemirror';
          if (/\/node_modules\/katex\//.test(id)) return 'katex';
          if (/\/node_modules\/(unified|remark-|rehype-|micromark|mdast-|hast-|unist-|vfile|lowlight|highlight\.js|character-entities|decode-named-character-reference|parse-entities|property-information|react-markdown|devlop|bail|trough|zwitch|ccount|markdown-table|longest-streak|trim-lines|comma-separated-tokens|space-separated-tokens|estree-)/.test(id)) return 'markdown';
        },
      },
    },
  },
});
