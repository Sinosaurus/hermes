// 文件职责：tarball 成员布局校验：定位唯一顶层目录下的 package.json。
import path from 'node:path';

/** tar 在 Windows 上可能输出 CRLF；统一换行后再按行解析，避免把 `\r` 误判为不安全成员。 */
export function tarOutputLines(output: string) {
  return output.replace(/\r\n?/g, '\n').trim().split('\n');
}

/**
 * npm 归档通常以 package/ 为顶层目录，但 @types/* 等归档使用包名（如 node/）。
 * 这里只接受唯一顶层目录，允许顶层目录内不越界的 `.` 路径段（如 package/./dist/index.cjs），
 * 并返回其内部 package.json 的原始成员路径。
 */
export function locatePackageJson(listing: string[]) {
  const roots = new Set<string>();
  const normalizedEntries: Array<{ raw: string; normalized: string }> = [];
  for (const entry of listing) {
    if (/[\\\0\r\n]/.test(entry)) throw new Error(`Unsafe tarball member: ${entry}`);
    const trimmed = entry.replace(/\/$/, '');
    const parts = trimmed.split('/');
    if (!parts[0] || parts[0] === '.' || parts[0] === '..' || parts.some((part) => part === '..'))
      throw new Error(`Unsafe tarball member: ${entry}`);
    const normalized = path.posix.normalize(trimmed);
    const normalizedParts = normalized.split('/');
    if (
      !normalizedParts[0] ||
      normalizedParts[0] !== parts[0] ||
      normalizedParts.some((part) => part === '..' || part === '.')
    )
      throw new Error(`Unsafe tarball member: ${entry}`);
    roots.add(parts[0]);
    normalizedEntries.push({ raw: entry, normalized });
  }
  if (roots.size !== 1) throw new Error('Tarball needs a single top-level directory');
  const target = `${[...roots][0]}/package.json`;
  const matches = normalizedEntries.filter((item) => item.normalized === target);
  if (matches.length !== 1) throw new Error('Tarball needs exactly one top-level package.json');
  return matches[0].raw;
}
