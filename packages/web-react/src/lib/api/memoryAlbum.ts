import type { AuthSession } from "../types";
import { fetchAuthenticatedJson } from "./http";

export type AlbumItem = {
  id: string;
  revision: string;
  title: string;
  kind: "image" | "audio" | "video" | "document";
  createdAt: number;
  task?: string;
  project?: string;
  group?: string;
  version?: string;
  summary?: string;
  preference?: string;
  preview: boolean;
};

const album = "/api/agents/main/memory/media";

export const memoryAlbum = {
  async list(auth: AuthSession, signal: AbortSignal) {
    const { items } = await fetchAuthenticatedJson<{ items: AlbumItem[] }>(auth, album, { signal });
    return items.sort((a, b) => b.createdAt - a.createdAt);
  },
  async previews(auth: AuthSession, ids: string, signal: AbortSignal) {
    const data = await fetchAuthenticatedJson<{ previews: Record<string, string> }>(
      auth, `${album}?previews=${encodeURIComponent(ids)}`, { signal },
    );
    return data.previews;
  },
  async change(auth: AuthSession, { id, revision }: AlbumItem, note: string | null) {
    const result = await fetchAuthenticatedJson<{ ok: boolean }>(auth, album, {
      method: "PUT", body: JSON.stringify({ id, revision, note }),
    });
    if (result.ok !== true) throw new Error("素材更新未确认");
  },
};
