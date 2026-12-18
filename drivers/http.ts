export function http(
  origin: string,
  headers: HeadersInit,
  signal: AbortSignal,
) {
  const base = new URL(origin);
  if (!["https:", "http:"].includes(base.protocol))
    throw Error("invalid scheme");
  return async (path: string) => {
    const url = new URL(path, base);
    if (url.origin !== base.origin) throw Error("cross-origin request");
    return fetch(url, { headers, signal, redirect: "error" });
  };
}
