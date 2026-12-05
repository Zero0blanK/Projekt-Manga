/** Resolves a scraped href/src against a source's base URL. */
export function toAbsoluteUrl(url: string, baseUrl: string): string {
  if (!url) {
    return '';
  }

  const trimmed = url.trim();
  if (/^(?:data|javascript|vbscript|blob):/i.test(trimmed)) {
    return '';
  }

  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return trimmed;
  }

  if (trimmed.startsWith('//')) {
    return `https:${trimmed}`;
  }

  if (trimmed.startsWith('/')) {
    return `${baseUrl}${trimmed}`;
  }

  return `${baseUrl}/${trimmed}`;
}
