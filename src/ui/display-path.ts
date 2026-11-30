/** 剥离 Windows canonicalize 产生的 `\\?\` 扩展路径前缀，仅用于界面展示与提示。 */
export function displayPath(path = ''): string {
  if (path.startsWith('\\\\?\\UNC\\')) return '\\\\' + path.slice(8);
  if (path.startsWith('\\\\?\\')) return path.slice(4);
  return path;
}
