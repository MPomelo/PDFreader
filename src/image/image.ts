import { invoke, isTauri } from '@tauri-apps/api/core';
import type { Rotation } from './useImageTransform';

export interface ImageMeta {
  name: string;
  path: string;
  format: string;
  mime: string;
  fileSize: number;
  width: number;
  height: number;
  pageCount: number;
  needsTranscode: boolean;
}

export interface ImageTab {
  kind: 'image';
  id: string;
  name: string;
  path: string;
  format: string;
  mime: string;
  fileSize: number;
  width: number;
  height: number;
  pageCount: number;
  needsTranscode: boolean;
  file?: File;
  error?: string;
}

const MAX_OCR_PIXELS = 12_000_000;

export function inferBrowserImageInfo(name: string, fileType: string): { format: string; mime: string } {
  const ext = name.match(/\.([^.\\/]+)$/)?.[1]?.toLowerCase() ?? '';
  const map: Record<string, [string, string]> = {
    png: ['PNG', 'image/png'],
    jpg: ['JPEG', 'image/jpeg'],
    jpeg: ['JPEG', 'image/jpeg'],
    webp: ['WebP', 'image/webp'],
    gif: ['GIF', 'image/gif'],
    bmp: ['BMP', 'image/bmp'],
    ico: ['ICO', 'image/x-icon'],
    svg: ['SVG', 'image/svg+xml'],
    avif: ['AVIF', 'image/avif'],
    tif: ['TIFF', 'image/tiff'],
    tiff: ['TIFF', 'image/tiff'],
    heic: ['HEIC', 'image/heic'],
    heif: ['HEIC', 'image/heif'],
  };
  const found = map[ext];
  if (found) return { format: found[0], mime: found[1] };
  return { format: ext ? ext.toUpperCase() : 'IMAGE', mime: fileType || 'application/octet-stream' };
}

export function openedImageTab(meta: ImageMeta, id: string = crypto.randomUUID()): ImageTab {
  return {
    kind: 'image',
    id,
    name: meta.name,
    path: meta.path,
    format: meta.format,
    mime: meta.mime,
    fileSize: meta.fileSize,
    width: meta.width,
    height: meta.height,
    pageCount: Math.max(1, meta.pageCount || 1),
    needsTranscode: meta.needsTranscode,
  };
}

export function browserImageTab(file: File, id: string = crypto.randomUUID()): ImageTab {
  const { format, mime } = inferBrowserImageInfo(file.name, file.type);
  return {
    kind: 'image',
    id,
    name: file.name,
    path: '',
    format,
    mime,
    fileSize: file.size,
    width: 0,
    height: 0,
    pageCount: 1,
    needsTranscode: false,
    file,
  };
}

export function readNativeImageMeta(path: string) {
  return invoke<ImageMeta>('read_image_meta', { path });
}

export async function loadImageBlobUrl(tab: ImageTab, page = 0, maxEdge?: number): Promise<string> {
  if (tab.file) {
    return URL.createObjectURL(tab.file);
  }
  if (!isTauri() || !tab.path) {
    throw Error('图片数据不可用，请重新打开。');
  }
  const buffer = await invoke<ArrayBuffer>('read_image_bytes', {
    path: tab.path,
    page,
    maxEdge,
  });
  const mime = tab.needsTranscode || maxEdge ? 'image/png' : tab.mime;
  const blob = new Blob([buffer], { type: mime });
  return URL.createObjectURL(blob);
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function isLargeImage(tab: ImageTab): boolean {
  return tab.fileSize > 4 * 1024 * 1024 || tab.width * tab.height > 4_000_000;
}

export async function copyImageElementToClipboard(img: HTMLImageElement): Promise<void> {
  const width = img.naturalWidth;
  const height = img.naturalHeight;
  if (!width || !height) throw Error('图片尚未加载完成。');
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
    throw Error('当前环境不支持复制图片到剪贴板。');
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw Error('无法初始化图像画布。');
  ctx.drawImage(img, 0, 0, width, height);
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(result => (result ? resolve(result) : reject(Error('导出图片失败。'))), 'image/png');
  });
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
}

export async function rasterizeImageElementForOcr(
  img: HTMLImageElement,
  rotation: Rotation,
  maxDimension: number,
): Promise<{ pixels: Uint8Array; width: number; height: number }> {
  const naturalW = img.naturalWidth;
  const naturalH = img.naturalHeight;
  if (!naturalW || !naturalH) throw Error('图片尚未加载完成，无法识别。');
  const quarter = rotation === 90 || rotation === 270;
  const baseW = quarter ? naturalH : naturalW;
  const baseH = quarter ? naturalW : naturalH;

  let scale = 1;
  const longest = Math.max(baseW, baseH);
  if (maxDimension > 0 && longest > maxDimension) {
    scale = Math.min(scale, maxDimension / longest);
  }
  if (baseW * baseH * scale * scale > MAX_OCR_PIXELS) {
    scale = Math.min(scale, Math.sqrt(MAX_OCR_PIXELS / (baseW * baseH)));
  }
  const width = Math.max(1, Math.floor(baseW * scale));
  const height = Math.max(1, Math.floor(baseH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw Error('无法初始化 OCR 画布。');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.translate(width / 2, height / 2);
  ctx.rotate((rotation * Math.PI) / 180);
  const drawW = quarter ? height : width;
  const drawH = quarter ? width : height;
  ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);

  const rgba = ctx.getImageData(0, 0, width, height).data;
  const pixels = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < pixels.length; i++, p += 4) {
    pixels[i] = Math.round(0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]);
  }
  return { pixels, width, height };
}
