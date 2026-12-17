// Some interactive sites wrap a sandboxed child to isolate it from the
// guide. An already opaque same-origin frame can load the child directly,
// keeping the guide as its origin-checkable parent for remote controls.
export function sandboxSource(url: string, guideOrigin: string, isolated: boolean): string {
  if (!isolated) return url;
  const directory = new URL(url);
  if (directory.origin !== guideOrigin || !directory.pathname.endsWith("/") || directory.username || directory.password) return url;
  const child = /^#cable-sandbox=([A-Za-z0-9_-]+\/)$/.exec(directory.hash)?.[1];
  if (!child) return url;
  directory.pathname += child;
  directory.hash = "";
  return directory.href;
}
