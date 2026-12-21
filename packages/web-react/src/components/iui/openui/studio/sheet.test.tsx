import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { prepareSheet } from "./sheet";
import { VisualSheet } from "./VisualSheet";

afterEach(cleanup);

const html = "<section class='sky'><h3>晨光</h3><svg viewBox='0 0 240 80'><defs>" +
  "<linearGradient id='dawn'><stop offset='0%' stop-color='teal'/><stop offset='100%' stop-color='gold'/></linearGradient>" +
  "</defs><path d='M6 68 Q112 2 234 55' fill='none' stroke='url(#dawn)' stroke-width='3'/></svg></section>";
const css = ".sky{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));padding:16px;" +
  "background:linear-gradient(120deg,aliceblue,ivory);color:navy;border-radius:18px}path{animation:rise 1.4s ease-out}";

it("rebuilds a visual document under an early deny-by-default policy, with motion disabled until requested", () => {
  const { rerender } = render(<VisualSheet title="日出" html={html} css={css} height={240} />);
  const frame = () => screen.getByTitle("日出");
  expect(frame()).toHaveAttribute("sandbox", "");
  expect(frame()).toHaveAttribute("referrerpolicy", "no-referrer");
  expect(frame()).toHaveAttribute("height", "240");
  const doc = frame().getAttribute("srcdoc")!;
  expect(doc.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\';')).toBe(true);
  expect(doc).toContain('stroke="url(#dawn)"');
  expect(doc).toContain("prefers-reduced-motion:reduce");
  expect(doc).toContain("*{animation:none!important}</style>");
  fireEvent.click(screen.getByRole("button", { name: "播放动效" }));
  expect(frame().getAttribute("srcdoc")).not.toContain("*{animation:none!important}</style>");
  rerender(<VisualSheet title="日出" html={html} css={css + "h3{font-weight:700}"} height={5000} />);
  expect(frame()).toHaveAttribute("height", "720");
  expect(screen.getByRole("button", { name: "播放动效" })).toBeEnabled();
});

it("repairs narrow layouts, tiny labels and explicit low contrast, and reports the changes", () => {
  const sheet = prepareSheet("<div style='font-size:9px' class='banner'>温度</div>", ".banner{width:900px;color:white;background:white}");
  expect(sheet.repairs).toHaveLength(3);
  expect(sheet.doc).toContain("width:min(100%, 900px)");
  expect(sheet.doc).toContain("color:black");
  expect(sheet.doc).toContain("font-size:12px");
  expect(sheet.doc).toContain("@media(max-width:420px)");
});

it("accepts bounded custom opacity and transform keyframes", () => {
  const custom = "@keyframes bloom {from {opacity:0;transform:scale(0.9)} 100% {opacity:1;transform:scale(1)}}" +
    ".sky{animation:bloom 800ms ease-out 2 alternate}";
  expect(prepareSheet(html, custom).motion).toBe(true);
});

it.each([
  "<img src='https://outside.invalid/pixel'>", "<script>void 0</script>", "<div onClick='void 0'>X</div>",
  "<form></form>", "<a href='/'>link</a>", "<iframe></iframe>", "<meta http-equiv='refresh'>",
  "<div style='background:url(abc)'>X</div>", "<svg><foreignObject/></svg>", "<svg><use href='#x'/></svg>",
  "<svg><path fill='url(https://outside.invalid)'/></svg>", "<svg><animate/></svg>", "<svg><path d='M0 0 L50000 0'/></svg>",
  "<svg viewBox='0 0 0 0'></svg>", "<div class='a' class='b'></div>", "<div></div>".repeat(129),
  "<div>".repeat(13) + "</div>".repeat(13), "<div><span></div>", "<div>" + "x".repeat(12288) + "</div>",
])("does not emit unsupported markup (case %#)", source => {
  expect(() => prepareSheet(source, "")).toThrow();
});

it.each([
  "@import 'theme';", "h3{background:url(x)}", "h3{background:image-set(x)}", "h3{background:u\\72l(x)}",
  "h3{position:fixed}", "h3{background:red}</style><script>", ".sky{animation:rise 2s infinite}",
  ".sky{animation:rise 0.01s}", ".sky{grid-template-columns:repeat(1000,1fr)}",
  ".sky{width:1e6px}", ".sky{width:calc(900px + 4px)}", "@keyframes slide{from{width:0px}to{width:320px}}",
])("rejects unapproved styles (case %#)", source => {
  expect(() => prepareSheet(html, source)).toThrow();
});

it("leaves no iframe after invalid input replaces a good design", () => {
  const { container, rerender } = render(<VisualSheet title="轨迹" html={html} css="" />);
  expect(container.querySelector("[data-oui-sheet]")).toBeInTheDocument();
  rerender(<VisualSheet title="轨迹" html="<img>" css="" />);
  expect(container.querySelector("iframe")).toBeNull();
  expect(container.querySelector("[data-sheet-fallback]")).toBeInTheDocument();
});
