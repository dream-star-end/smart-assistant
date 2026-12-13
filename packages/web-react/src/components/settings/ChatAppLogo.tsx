import type { ChatPlatform } from "../../lib/api/chatApps";

const marks = {
  wechat: (
    <>
      <rect width="40" height="40" rx="11" fill="var(--color-chat-wechat)" />
      <g fill="var(--color-white)">
        <path d="M8 23 6 28 12 25" />
        <ellipse cx="16" cy="16.5" rx="12" ry="10" />
        <ellipse cx="25.5" cy="24" rx="10" ry="8.5" stroke="var(--color-chat-wechat)" strokeWidth="1.4" />
        <path d="m27 30 6 4-2-6" />
      </g>
      <g fill="var(--color-chat-wechat)">
        {[
          [12, 14],
          [20, 14],
          [22, 22],
          [29, 22],
        ].map(([x, y]) => (
          <circle key={x} cx={x} cy={y} r="1.3" />
        ))}
      </g>
    </>
  ),
  qq: (
    <>
      <g fill="var(--color-chat-qq)">
        <ellipse cx="14" cy="34" rx="7" ry="2.8" />
        <ellipse cx="26" cy="34" rx="7" ry="2.8" />
      </g>
      <path
        d="M9 18C8-1 32-1 31 18Q39 34 31 27Q29 36 20 34Q11 36 9 27Q1 34 9 18"
        fill="var(--brand-obsidian-top)"
        stroke="var(--color-white)"
      />
      <g fill="var(--color-white)">
        <ellipse cx="20" cy="25" rx="9" ry="8" />
        <ellipse cx="17" cy="12" rx="2.5" ry="4" />
        <ellipse cx="23" cy="12" rx="2.5" ry="4" />
      </g>
      <circle cx="18" cy="12" r="1" />
      <circle cx="22" cy="12" r="1" />
      <ellipse cx="20" cy="16.5" rx="6" ry="1.8" fill="var(--color-chat-qq)" />
      <path d="M9 19Q20 22 31 19V23L15 24V29H11V23H9Z" fill="var(--danger)" />
    </>
  ),
  wecom: (
    <>
      <rect width="40" height="40" rx="11" fill="var(--color-brand)" />
      <path d="M10 27 8 33 17 30A14 11 0 1 0 10 27" fill="var(--color-white)" />
      <path d="M11 19Q20 26 30 12Q24 30 11 19" fill="var(--color-brand)" />
      <circle cx="30" cy="10" r="6" fill="var(--color-chat-wechat)" />
      <path d="m27 10 2 2 4-4" fill="none" stroke="var(--color-white)" strokeWidth="1.6" />
    </>
  ),
  feishu: (
    <>
      <path d="M3 9Q11 19 21 18L10 30Q7 25 3 9" fill="var(--color-chat-feishu)" />
      <path d="M8 30Q22 23 31 10L37 9Q30 28 19 33L7 34Z" fill="var(--color-brand)" />
      <path d="M14 21 29 5 37 8 20 25Z" fill="var(--brand-cobalt-top)" />
    </>
  ),
  dingtalk: (
    <>
      <rect width="40" height="40" rx="11" fill="var(--color-brand)" />
      <path
        d="M6 7 34 13Q35 15 31 20L25 28 29 28 17 38 19 29 14 29 19 23Q9 24 8 18L22 20Q8 16 6 7"
        fill="var(--color-white)"
      />
    </>
  ),
};
export function ChatAppLogo({ platform }: { platform: ChatPlatform }) {
  return (
    <svg viewBox="0 0 40 40" className="size-10 shrink-0 rounded-xl bg-hover" aria-hidden>
      {marks[platform]}
    </svg>
  );
}
