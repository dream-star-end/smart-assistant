import "./clarvyCrew.css";
import { memo, type CSSProperties } from "react";
import type { SwarmMemberSnapshot } from "@openclaude/protocol/browser";
import { crewNames, resolveStudioRoleMeta, type DeskKind } from "./clarvyCrewIdentity";
import { cn } from "../../lib/utils";

// Derive the pastel shells from the theme hues, keeping the face dark in either theme.
function palette(tone: string, shell: string, delay: string): CSSProperties {
  return {
    "--desk-tone": tone,
    "--bot-shell": shell,
    "--bot-ink": "color-mix(in oklch, var(--brand-obsidian-bottom) 70%, var(--desk-tone))",
    "--bot-shade": "color-mix(in oklch, var(--bot-shell) 60%, var(--desk-tone))",
    "--bot-light": "color-mix(in oklch, var(--brand-ivory) 85%, var(--bot-shell))",
    "--bot-delay": delay,
  } as CSSProperties;
}

export const deskPalette: Record<DeskKind, CSSProperties> = {
  writer: palette("var(--warning)", "oklch(from var(--warning) .83 .15 calc(h + 8))", "0s"),
  developer: palette("color-mix(in oklch, var(--accent) 65%, var(--danger))", "oklch(from var(--accent) .76 .13 calc(h + 34))", "-1.4s"),
  captain: palette("var(--accent)", "oklch(from var(--accent) .77 .13 calc(h - 10))", "-.8s"),
  verifier: palette("var(--danger)", "oklch(from var(--danger) .81 .125 calc(h - 22))", "-2s"),
  scout: palette("var(--success)", "oklch(from var(--success) .82 .13 calc(h - 30))", "-3.4s"),
  operator: palette("color-mix(in oklch, var(--success) 80%, var(--accent))", "oklch(from var(--success) .79 .105 calc(h + 15))", "-2.8s"),
};

const shell = "var(--bot-shell)";
const ink = "var(--bot-ink)";
const light = "var(--bot-light)";
const shade = "var(--bot-shade)";

const faces = {
  writer: {
    tilt: -7, radius: 19,
    antenna: <><path d="M88 28 83 15" /><circle cx="82" cy="12" r="5" fill={shell} /></>,
    eyes: <><rect x="83" y="46" width="5" height="12" rx="2.5" /><rect x="109" y="46" width="5" height="12" rx="2.5" /></>,
  },
  developer: {
    tilt: 3, radius: 21,
    antenna: <>
      <path d="M70 41C63 2 130 1 128 42" strokeWidth="7" />
      <path d="M70 41C63 2 130 1 128 42" stroke={shell} strokeWidth="3" />
    </>,
    eyes: <path d="M82 52l5-4-5-4m33 8-5-4 5-4" fill="none" stroke={light} strokeWidth="3.5" />,
  },
  operator: {
    tilt: 5, radius: 14,
    antenna: <>
      <path d="M99 36V17M87 31V22" /><rect x="82" y="11" width="34" height="12" rx="6" fill={shell} />
      <path d="M89 17h5m4 0h3m4 0h4" />
    </>,
    eyes: <><rect x="80" y="48" width="10" height="9" rx="3" /><rect x="107" y="48" width="10" height="9" rx="3" /></>,
  },
  captain: {
    tilt: -3, radius: 18,
    antenna: <>
      <path d="M99 25V14" /><path d="m89 12 12-7 10 8-12 5Z" fill={shell} />
      <path d="M104 15v6" />
    </>,
    eyes: <><path d="m81 46 7 1m21 0 7-1" fill="none" stroke={light} /><rect x="83" y="48" width="5" height="8" rx="2" /><rect x="109" y="48" width="5" height="8" rx="2" /></>,
  },
  verifier: {
    tilt: 5, radius: 15,
    antenna: <>
      <path d="M99 25V15" /><circle cx="99" cy="13" r="9" fill={shell} />
      <path d="m95 13 3 3 5-6" />
    </>,
    eyes: <>
      <rect x="83" y="46" width="5" height="10" rx="2.5" />
      <circle cx="111" cy="50" r="8" fill="none" stroke={shell} />
      <path d="m108 50 2 2 4-5" stroke={light} fill="none" strokeWidth="2" />
    </>,
  },
  scout: {
    tilt: -6, radius: 22,
    antenna: <>
      <path d="m104 25 7-10m-2 0 9-6" />
      <path d="M100 8q10 20 23 8Z" fill={shell} />
      <circle cx="115" cy="8" r="3" fill={light} />
    </>,
    eyes: <>
      <circle cx="86" cy="50" r="5" /><path d="m110 42 2 6 6 2-6 2-2 6-2-6-6-2 6-2Z" />
    </>,
  },
};

/** Same vector face at desk, portrait and message sizes. No animation in history or miniature stacks. */
export const CrewFace = memo(function CrewFace({ kind, working }: { kind: DeskKind; working: boolean }) {
  const art = faces[kind];
  return (
    <g className={working ? "origin-center motion-safe:animate-[oc-desk-nod_4s_ease-in-out_var(--bot-delay)_infinite]" : undefined}>
      <g transform={`rotate(${art.tilt} 99 48)`}>
        {art.antenna}
        <rect x="59" y="39" width="80" height="20" rx="7" fill={shade} />
        <rect x="65" y="24" width="68" height="48" rx={art.radius} fill={shell} />
        <path d="M72 37q3-8 13-8h12" stroke={light} strokeWidth="3.5" />
        <path d="m109 31 2-4 2 4m2 0 2-4 2 4" stroke={ink} strokeWidth="1.7" />
        <rect x="71" y="35" width="56" height="31" rx="14" fill={ink} stroke="none" />
        <g className={working ? "origin-center [transform-box:fill-box] motion-safe:animate-[oc-desk-blink_6s_linear_var(--bot-delay)_infinite]" : undefined} stroke="none" fill={light}>{art.eyes}</g>
        <path d="M96 55q3 4 6 0" stroke={light} strokeWidth="2" />
        <path d="M78 56h3m36 0h3" stroke={shell} />
        {kind === "developer" && <g fill={shell}>
          <rect x="57" y="35" width="12" height="26" rx="6" />
          <rect x="129" y="35" width="12" height="26" rx="6" />
        </g>}
      </g>
    </g>
  );
});

const sizes = { mini: "size-5", message: "size-6", row: "size-10", profile: "size-12" };

export const CrewAvatar = memo(function CrewAvatar({
  kind, size = "row", working = false, resting = false,
}: {
  kind: DeskKind; size?: keyof typeof sizes; working?: boolean; resting?: boolean;
}) {
  const tiny = size === "mini" || size === "message";
  return (
    <span
      data-crew={kind}
      title={`从简小队 · ${crewNames[kind]}`}
      aria-hidden="true"
      style={deskPalette[kind]}
      className={cn(
        "inline-flex shrink-0 items-center justify-center overflow-hidden bg-[color-mix(in_oklch,var(--bot-shell)_24%,var(--surface))]",
        tiny ? "rounded-full ring-1 ring-surface" : "rounded-2xl border border-[color-mix(in_oklch,var(--bot-shell)_42%,var(--border))]",
        sizes[size], resting && "saturate-50",
      )}
    >
      <svg aria-hidden="true" viewBox="51 -4 96 96" className="size-full" focusable="false" fill="none"
        stroke={ink} strokeWidth={tiny ? 3.5 : 2.6} strokeLinecap="round" strokeLinejoin="round">
        <path d="M69 94V87Q69 64 99 64T129 87V94Z" fill={shell} />
        <rect x="89" y="74" width="20" height="12" rx="5" fill={light} />
        <CrewFace kind={kind} working={working && !resting && !tiny} />
      </svg>
    </span>
  );
});

export function CrewStack({ members, resting = false }: {
  members: readonly (Pick<SwarmMemberSnapshot, "name" | "role" | "agentId"> & { portraitKey?: string })[];
  resting?: boolean;
}) {
  return (
    <span className="inline-flex shrink-0 items-center -space-x-1" aria-hidden="true">
      {members.slice(0, 3).map((m) => (
        <CrewAvatar key={m.portraitKey ?? `${m.agentId}:${m.name}`} kind={resolveStudioRoleMeta(m).desk} size="mini" resting={resting} />
      ))}
    </span>
  );
}
