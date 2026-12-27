import { fetchWithExecutionGuard } from './browserTransport'
/**
 * Lightweight F1 fetch helpers for signed/static resources (no auth/http.ts dependency so entry chunks stay slim).
 */

export function fetchResource(url: string, init?: RequestInit): Promise<Response> {
  return fetchWithExecutionGuard(url, init);
}

export async function fetchSignedResource(
  resolveUrl: (opts?: { forceResign?: boolean }) => Promise<string | null>,
  init?: RequestInit,
): Promise<{ response: Response; resigned: boolean; url: string } | null> {
  const first = await resolveUrl();
  if (!first) return null;
  let url = first;
  let response = await fetchResource(url, init);
  let resigned = false;
  if (response.status === 403 || response.status === 410) {
    const next = await resolveUrl({ forceResign: true });
    if (next) {
      resigned = true;
      url = next;
      response = await fetchResource(url, init);
    }
  }
  return { response, resigned, url };
}

export async function fetchResourceText(url: string, init?: RequestInit): Promise<string> {
  const res = await fetchResource(url, init);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

export async function fetchResourceJson<T = unknown>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetchResource(url, init);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

export async function fetchResourceArrayBuffer(url: string, init?: RequestInit): Promise<ArrayBuffer> {
  const res = await fetchResource(url, init);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.arrayBuffer();
}
