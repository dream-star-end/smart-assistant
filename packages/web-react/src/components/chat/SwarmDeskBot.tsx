import { memo } from "react";
import { CrewFace } from "../ui/ClarvyCrew";
import type { DeskKind } from "../ui/clarvyCrewIdentity";

const shell = "var(--bot-shell)";
const ink = "var(--bot-ink)";
const light = "var(--bot-light)";
const shade = "var(--bot-shade)";

const portraits = {
  writer: {
    backdrop: <>
      <path d="M32 39l10-8m-4 14 9-6m103 31 11-2m-11 6 8 1" />
      <g transform="rotate(17 156 43)" fill={light}>
        <path d="M147 30h20v26h-20Z" /><path d="M152 37h10m-10 5h8m-8 5h6" />
      </g>
    </>,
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
    backdrop: <path d="m41 38-8 7 8 7m13-14 7 7-7 7m-5-17-4 20m105-17 9-5m-7 12h11m-11 6 7 3" />,
    tools: <>
      <path d="M60 74Q59 70 64 70H115Q120 70 121 74L125 94H65Z" fill={shell} />
      <path d="M65 94H137v1q0 4-6 4H71q-6 0-6-5Z" fill={light} />
      <path d="M86 79l-4 4 5 3m11-7 5 4-4 3m-5-9-3 11" strokeWidth="2" />
    </>,
  },
  operator: {
    backdrop: <>
      <path d="M35 65V43H49M145 65H166V44" />
      <g fill={light}>
        <circle cx="35" cy="65" r="4" /><circle cx="49" cy="43" r="4" />
        <circle cx="166" cy="44" r="4" /><circle cx="145" cy="65" r="4" />
      </g>
    </>,
    tools: <>
      <rect x="65" y="77" width="67" height="12" rx="4" fill={light} />
      <rect x="65" y="89" width="67" height="11" rx="4" fill={shell} />
      <path d="M76 83h11m-11 11h11" /><path d="M115 83h1m5 0h1m-7 11h1m5 0h1" strokeWidth="3" />
      <circle cx="65" cy="85" r="8" fill={light} /><circle cx="131" cy="85" r="8" fill={light} />
    </>,
  },
  captain: {
    backdrop: <path d="m33 48 8-7 8 7m-16 9 8-7 8 7m97-18h17l-8 9 8 9h-17" />,
    tools: <>
      <circle cx="99" cy="87" r="16" fill={light} />
      <path d="m90 96 6-13 12-5-6 13Z" fill={shell} />
      <g fill={shell}><circle cx="78" cy="87" r="8" /><circle cx="120" cy="87" r="8" /></g>
    </>,
  },
  verifier: {
    backdrop: <path d="m31 43 5 5 12-14m102 7h16m-16 7h12m-12 7h6" />,
    tools: <>
      <path d="m99 70 20 7q0 17-20 27-20-10-20-27Z" fill={light} />
      <path d="m90 85 7 7 12-14" strokeWidth="4" />
      <g fill={shell}><circle cx="77" cy="86" r="8" /><circle cx="121" cy="86" r="8" /></g>
    </>,
  },
  scout: {
    backdrop: <path d="M31 45q12-15 22-12m-17 18q7-10 16-10m96-10 6 9 13 3-11 7-3 11-7-11-9-4" />,
    tools: <>
      <circle cx="86" cy="80" r="15" fill={light} /><path d="m75 91-10 10" strokeWidth="7" />
      <path d="m80 80 4-5 6-1" stroke={shade} /><circle cx="68" cy="96" r="7" fill={shell} />
      <ellipse cx="123" cy="90" rx="10" ry="8" fill={light} />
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
        <CrewFace kind={kind} working={working} />
        {art.tools}
      </g>
    </svg>
  );
});
