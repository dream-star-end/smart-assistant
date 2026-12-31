import { useState } from "react";
import { musicSources, type MusicTrack } from "../../../lib/studio/music";
import type { ProvidersView } from "../../../lib/studio/types";
import type { AuthSession } from "../../../lib/types";
import { StudioDialog } from "../Dialog";
import { usePagedSearch } from "../music/usePagedSearch";
import { usePreview } from "../music/usePreview";

type Source = "mine" | "catalog";

interface PickerProps {
  auth: AuthSession;
  providers: ProvidersView;
  current: string;
  onPick: (track: MusicTrack | null, providerId: string) => void;
  onClose: () => void;
}

const action = "min-h-11 rounded-lg px-2 text-caption text-accent hover:bg-accent-soft disabled:text-faint";

/** The picker only changes this graph input, never the project-wide soundtrack.
 * Mount on demand: opening/panning the canvas must not query or play tracks. */
export function WorkflowMusicChoice({ providers, ...props }: PickerProps) {
  const sources = musicSources(providers);
  const [tab, setTab] = useState<Source>(sources.mine?.state === "ready" ? "mine" : "catalog");
  const selected = sources[tab];
  return (
    <StudioDialog label="选择背景音乐" onClose={props.onClose}>
      <div
        className="flex min-w-0 flex-col gap-2 text-body"
        onPointerDown={e => e.stopPropagation()}
        onWheel={e => e.stopPropagation()}
        onKeyDown={e => { if (e.key !== "Escape") e.stopPropagation(); }}
      >
        <div className="flex items-center justify-between">
          <b>选择背景音乐</b>
          <button type="button" className={action} onClick={props.onClose}>取消</button>
        </div>
        <div className="flex items-center">
          {(["mine", "catalog"] as const).map(t => (
            <button type="button" key={t} className={action} disabled={sources[t]?.state !== "ready"}
              aria-pressed={tab === t} onClick={() => setTab(t)}>
              {t === "mine" ? "我的音乐" : "平台曲库"}
            </button>
          ))}
          <button type="button" className={action + " ml-auto"}
            onClick={() => props.onPick(null, selected?.id ?? "music-catalog")}>不加配乐</button>
        </div>
        {selected?.state === "ready"
          ? <TrackList key={selected.id} auth={props.auth} providerId={selected.id} current={props.current} onPick={props.onPick} />
          : <span className="text-meta text-muted">曲库暂不可用，仍可不加配乐。</span>}
      </div>
    </StudioDialog>
  );
}

function TrackList({ auth, providerId, current, onPick }: Pick<PickerProps, "auth" | "current" | "onPick"> & { providerId: string }) {
  const [text, setText] = useState("");
  const [notice, setNotice] = useState("");
  const preview = usePreview(auth, () => setNotice("暂时无法试听该曲目。"));
  const search = usePagedSearch(auth, providerId, { text: text.trim() }, () => setNotice("曲目加载失败，请重试。"), preview.stop, 250);
  return (
    <>
      <input aria-label="查找音乐" placeholder="按曲名搜索" value={text}
        className="min-h-11 min-w-0 rounded-lg border border-border bg-bg px-3 text-fg max-md:text-base"
        onChange={event => { setNotice(""); setText(event.target.value); }} />
      {search.loading && <div role="status" className="text-meta text-muted">查找中…</div>}
      {notice && <span role="alert" className="text-caption text-warning">{notice}</span>}
      {search.failed && <button type="button" className={action} onClick={() => { setNotice(""); search.reload(); }}>重试</button>}
      {search.tracks?.length === 0 && <p className="text-meta text-muted">暂无匹配曲目。可选择不加配乐。</p>}
      <div className="max-h-[48dvh] overflow-y-auto overscroll-contain">
        {search.tracks?.map(track => (
          <div className="border-b border-border py-1" key={track.id}>
            <div className="flex items-center gap-1">
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium" title={track.title}>{track.title}</div>
                <div className="truncate text-caption text-muted">
                  {track.sourceProjectTitle || track.artist || track.license}
                  {track.durationMs ? " · " + (track.durationMs / 1000).toFixed(1) + " 秒" : ""}
                </div>
              </div>
              <button type="button" className={action} disabled={!track.previewSha}
                onClick={() => { setNotice(""); preview.toggle(track.previewSha); }}>
                {preview.playing === track.previewSha || preview.loading === track.previewSha ? "停止" : "试听"}
              </button>
              <button type="button" className={action} aria-label={"选择 " + track.title}
                onClick={() => onPick(track, providerId)}>{current === track.id ? "已选" : "选用"}</button>
            </div>
            {track.attributionRequired && <p className="break-words text-caption text-muted">需署名：{track.attributionText}</p>}
          </div>
        ))}
        {search.next && <button type="button" className={action} disabled={search.loadingMore} onClick={search.more}>加载更多</button>}
      </div>
    </>
  );
}
