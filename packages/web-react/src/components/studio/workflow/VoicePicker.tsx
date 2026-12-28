// OCV5-1711 Compact searchable Popover voice picker for workflow gen_tts nodes and StudioCreative.

import { Check, ChevronDown, Loader2, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { studioApi } from "../../../lib/studio/api";
import type {
  StudioAsset,
  StudioVoiceChannel,
  StudioVoiceItem,
  StudioVoicesResponse,
} from "../../../lib/studio/types";
import type { AuthSession } from "../../../lib/types";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/Popover";
import {
  EDGE_FALLBACK_VOICES,
  FALLBACK_VOICES_BY_CHANNEL,
  filterVoicesLocally,
  GEMINI_FALLBACK_VOICES,
  isVoiceCompatibleWithChannel,
  KNOWN_RETIRED_MINIMAX_VOICES,
  mergeChannelVoices,
  MINIMAX_FALLBACK_VOICES,
  normalizeVoiceChannel,
  OPENAI_FALLBACK_VOICES,
} from "./voiceCatalogData";

export {
  EDGE_FALLBACK_VOICES,
  FALLBACK_VOICES_BY_CHANNEL,
  filterVoicesLocally,
  GEMINI_FALLBACK_VOICES,
  isVoiceCompatibleWithChannel,
  KNOWN_RETIRED_MINIMAX_VOICES,
  MINIMAX_FALLBACK_VOICES,
  normalizeVoiceChannel,
  OPENAI_FALLBACK_VOICES,
};

export interface UseStudioChannelVoicesResult {
  voices: readonly StudioVoiceItem[];
  remoteLoaded: boolean;
  findVoice: (voiceId: string) => StudioVoiceItem | undefined;
  isUnavailableVoice: (voiceId: string) => boolean;
}

/**
 * Loads the session-cached `/api/studio/voices` catalog when `activeChannel` is non-null
 * and merges project voice assets + fallback presets without blocking editing on failure.
 */
export function useStudioChannelVoices(
  auth: AuthSession,
  activeChannel: StudioVoiceChannel | null,
  assets?: readonly StudioAsset[],
): UseStudioChannelVoicesResult {
  const [remote, setRemote] = useState<StudioVoicesResponse | null>(null);

  useEffect(() => {
    if (!activeChannel) return;
    const controller = new AbortController();
    studioApi
      .listVoices(auth, { channel: "all", includeUnavailable: true }, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setRemote(res);
        }
      })
      .catch(() => {
        // Silent fallback to built-in presets — never blocks node editing.
      });
    return () => {
      controller.abort();
    };
  }, [auth, activeChannel]);

  const channel: StudioVoiceChannel = activeChannel ?? "minimax";
  const voices = useMemo(
    () => mergeChannelVoices(channel, remote?.voices ?? null, assets),
    [channel, remote, assets],
  );
  const remoteLoaded = Boolean(
    remote && remote.voices.some((v) => v.channel === channel),
  );

  const findVoice = useMemo(() => {
    return (voiceId: string): StudioVoiceItem | undefined => {
      const trimmed = voiceId.trim();
      if (!trimmed) return undefined;
      if (channel === "minimax") {
        return voices.find((v) => v.id === trimmed);
      }
      const lower = trimmed.toLowerCase();
      return voices.find((v) => v.id.toLowerCase() === lower);
    };
  }, [channel, voices]);

  const isUnavailableVoice = useMemo(() => {
    return (voiceId: string): boolean => {
      const trimmed = voiceId.trim();
      if (!trimmed) return false;
      if (channel === "minimax") {
        if (KNOWN_RETIRED_MINIMAX_VOICES.has(trimmed)) return true;
        if (!remoteLoaded) return false;
        return !voices.some((v) => v.id === trimmed);
      }
      const lower = trimmed.toLowerCase();
      return !voices.some((v) => v.id.toLowerCase() === lower);
    };
  }, [channel, remoteLoaded, voices]);

  return {
    voices,
    remoteLoaded,
    findVoice,
    isUnavailableVoice,
  };
}

const CHANNEL_SYSTEM_HEADING: Record<StudioVoiceChannel, string> = {
  minimax: "MiniMax 系统音色",
  gemini: "Gemini 官方音色",
  openai: "OpenAI 官方音色",
  edge: "Edge 神经音色",
};

function shortDisplayName(item: StudioVoiceItem): string {
  const idx = item.name.indexOf(" · ");
  if (item.channel !== "minimax" && idx > 0) {
    return item.name.replace(/（推荐）|（官方推荐）/g, "");
  }
  return item.name;
}

export interface VoicePickerProps {
  auth: AuthSession;
  channel: StudioVoiceChannel;
  value: string;
  voices: readonly StudioVoiceItem[];
  selectedItem?: StudioVoiceItem;
  isInvalid?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onSelect: (voiceId: string) => void;
  triggerClassName?: string;
}

export function VoicePicker(props: VoicePickerProps) {
  const {
    auth,
    channel,
    value,
    voices,
    selectedItem,
    isInvalid,
    open: controlledOpen,
    onOpenChange,
    onSelect,
    triggerClassName,
  } = props;

  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  const [query, setQuery] = useState("");
  const [remoteSearch, setRemoteSearch] = useState<{
    key: string;
    voices: readonly StudioVoiceItem[];
    mode: StudioVoicesResponse["mode"];
  } | null>(null);
  const [searching, setSearching] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setSearching(false);
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open]);

  const trimmedQuery = query.trim();
  const searchKey = `${channel}::${trimmedQuery}`;

  // Debounced backend semantic/lexical search (`GET /api/studio/voices?channel=...&q=...`) with AbortController cancellation.
  useEffect(() => {
    if (!open || !trimmedQuery) {
      setSearching(false);
      return;
    }
    const controller = new AbortController();
    setSearching(true);
    const timer = window.setTimeout(() => {
      studioApi
        .listVoices(
          auth,
          { channel, q: trimmedQuery, limit: 30, includeUnavailable: true },
          controller.signal,
        )
        .then((res) => {
          if (controller.signal.aborted) return;
          setRemoteSearch({
            key: searchKey,
            voices: res.voices,
            mode: res.mode,
          });
          setSearching(false);
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setSearching(false);
        });
    }, 220);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [auth, channel, open, trimmedQuery, searchKey]);

  const localMatches = useMemo(
    () => (trimmedQuery ? filterVoicesLocally(voices, trimmedQuery) : voices),
    [voices, trimmedQuery],
  );

  const displayedSearchVoices = useMemo(() => {
    if (!trimmedQuery) return voices;
    if (remoteSearch && remoteSearch.key === searchKey) {
      // Preserve any locally-matched project voice assets not yet in server DB.
      const seen = new Set(remoteSearch.voices.map((v) => v.id));
      const extraOwned = localMatches.filter((v) => v.source === "owned" && !seen.has(v.id));
      return extraOwned.length > 0
        ? [...extraOwned, ...remoteSearch.voices]
        : remoteSearch.voices;
    }
    return localMatches;
  }, [trimmedQuery, voices, remoteSearch, searchKey, localMatches]);

  const { ownedGroup, systemGroup } = useMemo(() => {
    const owned: StudioVoiceItem[] = [];
    const sys: StudioVoiceItem[] = [];
    for (const v of voices) {
      if (v.source === "owned") owned.push(v);
      else sys.push(v);
    }
    return { ownedGroup: owned, systemGroup: sys };
  }, [voices]);

  const trimmedValue = value.trim();
  const triggerText = !trimmedValue
    ? `默认音色 (${voices.length})`
    : selectedItem
      ? shortDisplayName(selectedItem)
      : isInvalid
        ? "失效音色 · 重选"
        : "自定义音色";

  const pick = (nextId: string) => {
    onSelect(nextId);
    setOpen(false);
  };

  const renderVoiceOption = (item: StudioVoiceItem) => {
    const active =
      channel === "minimax"
        ? trimmedValue === item.id
        : trimmedValue.toLowerCase() === item.id.toLowerCase();
    const desc = item.description.join(" · ");
    return (
      <button
        key={`${item.source}:${item.id}`}
        type="button"
        role="option"
        aria-selected={active}
        onClick={() => pick(item.id)}
        className={`flex w-full items-start justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors cursor-pointer ${
          active
            ? "bg-accent-soft text-fg ring-1 ring-accent/30"
            : "hover:bg-hover text-fg"
        }`}
      >
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-meta font-medium text-fg">
              {shortDisplayName(item)}
            </span>
            {item.source === "owned" && (
              <span className="shrink-0 rounded bg-accent-soft px-1 py-0.2 text-micro font-medium text-accent">
                我的音色
              </span>
            )}
          </div>
          {desc && (
            <p className="line-clamp-2 text-micro text-muted leading-snug">
              {desc}
            </p>
          )}
          <div className="truncate font-mono text-micro text-faint">
            {item.id}
          </div>
        </div>
        {active && (
          <Check size={14} className="mt-0.5 shrink-0 text-accent" />
        )}
      </button>
    );
  };

  const activeSearchMode =
    trimmedQuery && remoteSearch?.key === searchKey ? remoteSearch.mode : null;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="选择音色"
          title={selectedItem ? `${selectedItem.name} (${selectedItem.id})` : `浏览或搜索全部 ${voices.length} 个音色`}
          onPointerDown={(e) => e.stopPropagation()}
          className={
            triggerClassName ??
            `inline-flex items-center justify-between gap-1 rounded-sm border h-7 px-[7px] text-meta outline-none transition-colors duration-150 cursor-pointer ${
              isInvalid
                ? "border-accent/50 bg-accent-soft/40 text-accent"
                : "border-border-strong bg-bg text-fg hover:bg-hover focus:border-accent"
            }`
          }
        >
          <span className="truncate">{triggerText}</span>
          <ChevronDown size={12} className="shrink-0 text-faint" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={6}
        className="w-[324px] p-2.5"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        onWheel={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key !== "Escape") e.stopPropagation();
        }}
      >
        <div className="space-y-2">
          <div className="relative flex items-center">
            <Search size={13} className="pointer-events-none absolute left-2.5 text-faint" />
            <input
              ref={searchInputRef}
              type="text"
              aria-label="搜索音色"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜音色：温婉纪录片女声、磁性男主播、英式…"
              className="h-8 w-full rounded-md border border-border-strong bg-bg pl-7 pr-7 text-meta text-fg outline-none transition-colors focus:border-accent"
            />
            {searching ? (
              <Loader2 size={13} className=" absolute right-2.5 animate-spin text-accent" />
            ) : query ? (
              <button
                type="button"
                aria-label="清空音色搜索"
                onClick={() => {
                  setQuery("");
                  searchInputRef.current?.focus();
                }}
                className="absolute right-2 rounded p-0.5 text-faint hover:bg-hover hover:text-fg cursor-pointer"
              >
                <X size={12} />
              </button>
            ) : null}
          </div>

          <div className="flex items-center justify-between px-1 text-micro text-muted">
            <span>
              {trimmedQuery
                ? `${activeSearchMode === "semantic" ? "语义匹配" : "搜索结果"} · ${displayedSearchVoices.length} 个音色`
                : `共 ${voices.length} 个可用音色`}
            </span>
            {trimmedValue && (
              <button
                type="button"
                onClick={() => pick("")}
                className="text-accent hover:underline cursor-pointer"
              >
                恢复默认音色
              </button>
            )}
          </div>

          <div
            role="listbox"
            aria-label="音色列表"
            className="max-h-[268px] overflow-y-auto space-y-1 pr-0.5"
          >
            {!trimmedQuery && (
              <button
                type="button"
                role="option"
                aria-selected={!trimmedValue}
                onClick={() => pick("")}
                className={`flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-meta transition-colors cursor-pointer ${
                  !trimmedValue
                    ? "bg-accent-soft text-fg font-medium ring-1 ring-accent/30"
                    : "hover:bg-hover text-muted"
                }`}
              >
                <span>默认音色（通道自动推荐）</span>
                {!trimmedValue && <Check size={14} className="shrink-0 text-accent" />}
              </button>
            )}

            {trimmedQuery ? (
              displayedSearchVoices.length > 0 ? (
                displayedSearchVoices.map(renderVoiceOption)
              ) : (
                <div className="py-6 text-center text-caption text-muted">
                  未找到匹配「{trimmedQuery}」的音色，也可直接在右侧输入自定义音色 ID
                </div>
              )
            ) : (
              <>
                {ownedGroup.length > 0 && (
                  <div className="space-y-0.5 pt-1">
                    <div className="px-2 py-0.5 text-micro font-semibold text-muted">
                      我的音色 / 项目音色 ({ownedGroup.length})
                    </div>
                    {ownedGroup.map(renderVoiceOption)}
                  </div>
                )}
                <div className="space-y-0.5 pt-1">
                  <div className="px-2 py-0.5 text-micro font-semibold text-muted">
                    {CHANNEL_SYSTEM_HEADING[channel]} ({systemGroup.length})
                  </div>
                  {systemGroup.map(renderVoiceOption)}
                </div>
              </>
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
