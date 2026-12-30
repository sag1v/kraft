export function normPath(p: string) {
  return p.replace(/\/+$/, '');
}

export function isPathWithinRoot(filePath: string, root: string): boolean {
  const f = normPath(filePath);
  const r = normPath(root);
  return f === r || f.startsWith(r + '/');
}

export function shortenPath(path: string, homeDir: string): string {
  if (!path || !homeDir || !isPathWithinRoot(path, homeDir)) return path;
  return '~' + path.slice(normPath(homeDir).length);
}

/** Quotes a string so that a POSIX shell takes it literally. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Quotes a path for the default shell of the platform. Windows paths cannot contain a double quote. */
export function quotePathForShell(path: string, platform: string): string {
  return platform === 'win32' ? `"${path}"` : shellQuote(path);
}
