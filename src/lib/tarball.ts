// 文件职责：tarball 成员布局校验：定位唯一顶层目录下的 package.json。

/**
 * npm 归档通常以 package/ 为顶层目录，但 @types/* 等归档使用包名（如 node/）。
 * 这里只接受唯一顶层目录，并返回其内部 package.json 的成员路径。
 */
export function locatePackageJson(listing: string[]) {
  const roots = new Set<string>();
  for (const entry of listing) {
    const parts = entry.replace(/\/$/, '').split('/');
    if (
      !parts[0] ||
      parts.some((part) => part === '..' || part === '.') ||
      /[\\\0\r\n]/.test(entry)
    )
      throw new Error('Unsafe tarball member');
    roots.add(parts[0]);
  }
  if (roots.size !== 1) throw new Error('Tarball needs a single top-level directory');
  const member = `${[...roots][0]}/package.json`;
  if (listing.filter((entry) => entry === member).length !== 1)
    throw new Error('Tarball needs exactly one top-level package.json');
  return member;
}
