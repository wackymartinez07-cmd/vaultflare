export function httpsOrigin(value: string | undefined): string | null {
  if (
    !value ||
    !/^https:\/\/[^/?#]+/i.test(value) ||
    /[\s\\]/.test(value) ||
    /^https:\/\/[^/?#]*@/i.test(value)
  )
    return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.origin : null;
  } catch {
    return null;
  }
}
export function vaultOrigin(value: string): string | null {
  const origin = httpsOrigin(value);
  return origin && /^https:\/\/[^/?#]+\/?$/i.test(value) ? origin : null;
}
export function matchOrigin(a: string | undefined, b: string | undefined): boolean {
  const origin = httpsOrigin(a);
  return !!origin && origin === httpsOrigin(b);
}
export function hostnamePattern(origin: string): string {
  return `https://${new URL(origin).hostname}/*`;
}
