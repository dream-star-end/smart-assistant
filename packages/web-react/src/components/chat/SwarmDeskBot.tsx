import { memo, type CSSProperties } from "react";

export type DeskKind = "writer" | "developer" | "operator";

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
  operator: palette("color-mix(in oklch, var(--success) 80%, var(--accent))", "oklch(from var(--success) .79 .105 calc(h + 15))", "-2.8s"),
};

// The illustrations are static. Only the head and eyes move, via the working seat's CSS.
const shell = "var(--bot-shell)";
const ink = "var(--bot-ink)";
const light = "var(--bot-light)";
const shade = "var(--bot-shade)";

const portraits = {
  writer: {
    tilt: -7, radius: 19,
    backdrop: <>
      <path d="M32 39l10-8m-4 14 9-6m103 31 11-2m-11 6 8 1" />
      <g transform="rotate(17 156 43)" fill={light}>
        <path d="M147 30h20v26h-20Z" /><path d="M152 37h10m-10 5h8m-8 5h6" />
      </g>
    </>,
    antenna: <><path d="M88 28 83 15" /><circle cx="82" cy="12" r="5" fill={shell} /></>,
    eyes: <><rect x="83" y="46" width="5" height="12" rx="2.5" /><rect x="109" y="46" width="5" height="12" rx="2.5" /></>,
    tools: <>
      <g transform="rotate(-31 61 75)">
        <path fill={shell} d="M55 53Q55 48 61 48T67 53V87L61 99 55 87Z" />
        <path d="M55 58H67M55 62H67" /><path fill={light} d="M55 87H67L61 99Z" />
      </g>
      <ellipse cx="60" cy="83" rx="9" ry="8" fill={light} />
      <path d="m76 90 32-5 31 7-31 10z" fill={light} />
      <path d="m95 90 11 3m-6-5 11 3" strokeWidth="1.5" />
      <ellipse cx="131" cy="85" rx="8" ry="6" fill={light} />
    </>,
  },
  developer: {
    tilt: 3, radius: 21,
    backdrop: <path d="m41 38-8 7 8 7m13-14 7 7-7 7m-5-17-4 20m105-17 9-5m-7 12h11m-11 6 7 3" />,
    antenna: <>
      <path d="M70 41C63 2 130 1 128 42" strokeWidth="7" />
      <path d="M70 41C63 2 130 1 128 42" stroke={shell} strokeWidth="3" />
    </>,
    eyes: <path d="M82 52l5-4-5-4m33 8-5-4 5-4" fill="none" stroke={light} strokeWidth="3.5" />,
    tools: <>
      <path d="M60 74Q59 70 64 70H115Q120 70 121 74L125 94H65Z" fill={shell} />
      <path d="M65 94H137v1q0 4-6 4H71q-6 0-6-5Z" fill={light} />
      <path d="M86 79l-4 4 5 3m11-7 5 4-4 3m-5-9-3 11" strokeWidth="2" />
    </>,
  },
  operator: {
    tilt: 5, radius: 14,
    backdrop: <>
      <path d="M35 65V43H49M145 65H166V44" />
      <g fill={light}>
        <circle cx="35" cy="65" r="4" /><circle cx="49" cy="43" r="4" />
        <circle cx="166" cy="44" r="4" /><circle cx="145" cy="65" r="4" />
      </g>
    </>,
    antenna: <>
      <path d="M99 36V17M87 31V22" /><rect x="82" y="11" width="34" height="12" rx="6" fill={shell} />
      <path d="M89 17h5m4 0h3m4 0h4" />
    </>,
    eyes: <><rect x="80" y="48" width="10" height="9" rx="3" /><rect x="107" y="48" width="10" height="9" rx="3" /></>,
    tools: <>
      <rect x="65" y="77" width="67" height="12" rx="4" fill={light} />
      <rect x="65" y="89" width="67" height="11" rx="4" fill={shell} />
      <path d="M76 83h11m-11 11h11" /><path d="M115 83h1m5 0h1m-7 11h1m5 0h1" strokeWidth="3" />
      <circle cx="65" cy="85" r="8" fill={light} /><circle cx="131" cy="85" r="8" fill={light} />
    </>,
  },
};

export const SwarmDeskBot = memo(function SwarmDeskBot({ kind, tiled, working }: { kind: DeskKind; tiled: boolean; working: boolean }) {
  const art = portraits[kind];
  return (
    <svg viewBox="0 0 198 110" aria-hidden="true" focusable="false" className={tiled
        ? "oc-desk-bot block w-1/4 max-w-24 shrink-0 @[560px]:h-[clamp(5rem,17cqi,7rem)] @[560px]:w-full @[560px]:max-w-52"
        : "oc-desk-bot block w-1/4 max-w-24 shrink-0"}>
      <ellipse cx="99" cy="95" rx="70" ry="7" fill={shade} opacity=".19" />
      <g stroke={ink} fill="none" strokeWidth="2.6" strokeLinejoin="round" strokeLinecap="round">
        <g stroke={shade} opacity=".72" strokeWidth="2">{art.backdrop}</g>
        <path d="M57 12q0 8 7 8-7 0-7 7 0-7-7-7 7 0 7-8M151 69q0 8 6 8-6 0-6 6 0-6-6-6 6 0 6-8" stroke={shade} fill={shell} strokeWidth="1.7" />
        <path d="M70 94V87Q70 64 99 64T128 87V94Z" fill={shell} />
        <rect x="88" y="72" width="22" height="16" rx="5" fill={light} />
        <g className={working ? "origin-center motion-safe:animate-[oc-desk-nod_4s_ease-in-out_var(--bot-delay)_infinite]" : undefined}>
          <g transform={`rotate(${art.tilt} 99 48)`}>
            {art.antenna}
            <rect x="59" y="39" width="80" height="20" rx="7" fill={shade} />
            <rect x="65" y="24" width="68" height="48" rx={art.radius} fill={shell} />
            <path d="M72 37q3-8 13-8h12" stroke={light} strokeWidth="3.5" />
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
        {art.tools}
      </g>
    </svg>
  );
});
