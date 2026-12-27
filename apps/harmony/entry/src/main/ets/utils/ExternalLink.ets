export function extractNormalizedHost(rawUrl: string): string {
  const trimmed: string = rawUrl.trim();
  const lower: string = trimmed.toLowerCase();
  let scheme: string = '';
  if (lower.startsWith('https://')) {
    scheme = 'https';
  } else if (lower.startsWith('http://')) {
    scheme = 'http';
  } else {
    return '';
  }
  const rest: string = trimmed.substring(scheme.length + 3);
  if (rest.length === 0) {
    return '';
  }
  let endIdx: number = rest.length;
  for (let i: number = 0; i < rest.length; i++) {
    const ch: string = rest.charAt(i);
    if (ch === '\\') {
      return '';
    }
    if (ch === '/' || ch === '?' || ch === '#') {
      endIdx = i;
      break;
    }
  }
  let authority: string = rest.substring(0, endIdx);
  const atIdx: number = authority.lastIndexOf('@');
  if (atIdx >= 0) {
    authority = authority.substring(atIdx + 1);
  }
  authority = authority.toLowerCase().trim();
  if (authority.length === 0 || /[\s\u0000-\u001f\u007f]/.test(authority)) {
    return '';
  }
  if (scheme === 'https' && authority.endsWith(':443')) {
    authority = authority.substring(0, authority.length - 4);
  } else if (scheme === 'http' && authority.endsWith(':80')) {
    authority = authority.substring(0, authority.length - 3);
  }
  return authority;
}

export function isEmbeddedDocument(url: string): boolean {
  return url === 'about:blank' || url === 'about:srcdoc' || url.startsWith('about:srcdoc#');
}

export function isContactLink(url: string): boolean {
  const lower: string = url.toLowerCase();
  return lower.startsWith('mailto:') || lower.startsWith('tel:');
}

// Display only the destination, never a query containing a message or a token.
export function externalDestination(url: string): string {
  if (!isContactLink(url)) {
    return extractNormalizedHost(url);
  }
  const address: string = url.substring(url.indexOf(':') + 1).split('?')[0].split('#')[0].trim();
  if (address.length === 0 || address.startsWith('//')) {
    return '';
  }
  return address;
}
