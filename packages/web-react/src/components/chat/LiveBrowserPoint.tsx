import * as Dialog from "@radix-ui/react-dialog";
import { useRef, useState, type PointerEvent } from "react";

type Point = { x: number; y: number };
type Selection = { from: Point; to: Point };
const bound = (v: number) => Math.max(0, Math.min(100, Math.round(v)));

function position(e: PointerEvent<HTMLButtonElement>): Point {
  const r = e.currentTarget.getBoundingClientRect();
  return { x: bound((e.clientX - r.left) * 100 / r.width), y: bound((e.clientY - r.top) * 100 / r.height) };
}

export function describeSelection({ from, to }: Selection) {
  const x = Math.min(from.x, to.x);
  const y = Math.min(from.y, to.y);
  const w = Math.abs(from.x - to.x);
  const h = Math.abs(from.y - to.y);
  const area = w >= 2 && h >= 2;
  const label = area
    ? "横向 " + x + "%–" + (x + w) + "%，纵向 " + y + "%–" + (y + h) + "%"
    : "横向 " + to.x + "%，纵向 " + to.y + "%";
  return { label, area, x: area ? x : to.x, y: area ? y : to.y, w, h };
}

// Only the chosen coordinates and the user's own words leave this local, frozen view.
export function LiveBrowserPoint({ image, onClose, onSubmit, action }: {
  image: string;
  onClose: () => void;
  action: string;
  onSubmit: (text: string) => void;
}) {
  const [selection, select] = useState<Selection | null>(null);
  const [note, setNote] = useState("");
  const drag = useRef<{ id: number; from: Point } | null>(null);
  const box = selection && describeSelection(selection);
  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="lb-theater-backdrop" />
        <Dialog.Content className="lb-theater-dialog flex flex-col gap-2 lb-point oc-surface-popover" data-testid="live-browser-point-dialog">
          <Dialog.Title className="text-section font-semibold">指给助手</Dialog.Title>
          <Dialog.Description className="text-meta text-muted">
            在静止画面上点选或拖框，不会点击网页。只发送位置和要求，不发送截图。请避开敏感信息。
          </Dialog.Description>
          <button
            type="button"
            className="lb-point-image relative max-w-full block overflow-hidden"
            aria-label="选择页面位置，方向键移动，按住 Shift 加速"
            data-testid="live-browser-point-surface"
            onKeyDown={(e) => {
              if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", " ", "Enter"].includes(e.key)) return;
              e.preventDefault();
              const p = selection?.to ?? { x: 50, y: 50 };
              const step = e.shiftKey ? 10 : 1;
              const to = {
                x: bound(p.x + (e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0)),
                y: bound(p.y + (e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0)),
              };
              select({ from: to, to });
            }}
            onPointerDown={(e) => {
              if (!e.isPrimary || e.button !== 0) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              const from = position(e);
              drag.current = { id: e.pointerId, from };
              select({ from, to: from });
            }}
            onPointerMove={(e) => {
              if (drag.current?.id === e.pointerId) select({ from: drag.current.from, to: position(e) });
            }}
            onPointerCancel={() => { drag.current = null; select(null); }}
            onPointerUp={(e) => {
              if (drag.current?.id !== e.pointerId) return;
              select({ from: drag.current.from, to: position(e) });
              drag.current = null;
            }}
          >
            <img src={image} draggable={false} alt="当前页面的只读快照" />
            {box && <span className="lb-point-mark" data-area={box.area} style={{
              left: box.x + "%", top: box.y + "%", ...(box.area ? { width: box.w + "%", height: box.h + "%" } : {}),
            }} />}
          </button>
          <output className="text-caption text-muted">{box?.label ?? "选择一个目标，或用方向键定位。"}</output>
          <input
            aria-label="对选中位置的要求"
            className="lb-launch-input flex-auto min-w-0 font-mono oc-surface-recessed"
            placeholder="请解释这里的内容（可修改）"
            autoComplete="off" maxLength={500} value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className="lb-launch-btn inline-flex items-center justify-center gap-1.5 shrink-0 whitespace-nowrap oc-btn-secondary-craft" onClick={onClose}>取消</button>
            <button type="button" className="lb-launch-btn inline-flex items-center justify-center gap-1.5 shrink-0 whitespace-nowrap oc-btn-accent-craft" disabled={!box}
              data-testid="live-browser-point-submit"
              onClick={() => {
                if (!box || drag.current) return;
                onSubmit("请用云端浏览器重新核对当前可见页面（从左上角起，" + box.label +
                  "）。仅作内容定位，不要按坐标点击；如页面已变化，先向我确认。要求：" + (note.trim() || "请解释这里的内容。"));
              }}
            >{action}</button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
