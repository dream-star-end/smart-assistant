import { useCallback, useState } from "react";
import { Immersion } from "../../cinema/Immersion";
import { button, row } from "../Controls";
import { Subplot } from "./chart";
import type { Panel } from "./process";

// Use the same vector geometry at a larger scale, not an enlarged screenshot.
// The dialog is owned by a single button here; other linked views stay mounted.
export function Inspect({ panels }: { panels: Panel[] }) {
  const [open, show] = useState(false);
  const [index, select] = useState(0);
  const [scale, zoom] = useState(1);
  const exit = useCallback(() => show(false), []);
  if (!panels.length) return null;
  const panel = panels[index] ?? panels[0];
  return <>
    <button type="button" className={button} onClick={() => {
      select(panels.length > 2 ? 2 : 0); zoom(1); show(true);
    }}>大图查看</button>
    {open && <div style={{ position:"absolute", width:0, height:0 }}>
      <Immersion open title="查看科研图" close={exit}>
        <div className="grid h-full min-w-0 grid-cols-1 gap-2 p-3" style={{ gridTemplateRows:"auto minmax(0,1fr)" }}>
          <div className={row}>
            <select className={button} value={index} aria-label="查看图形" onChange={e => select(+e.target.value)}>
              {panels.map((_,i) => <option key={i} value={i}>{["主图","选段","分析图","残差图"][i]}</option>)}
            </select>
            <select className={button} value={scale} aria-label="查看倍率" onChange={e => zoom(+e.target.value)}>
              {[1,1.5,2,3].map(v => <option key={v} value={v}>{100*v}%</option>)}
            </select>
            <button type="button" className={button} onClick={exit}>返回</button>
          </div>
          <div className="overflow-auto" style={{ overscrollBehavior:"contain" }}>
            <div style={{ width:scale*100+"%" }}>
              <Subplot panel={panel} />
            </div>
          </div>
        </div>
      </Immersion>
    </div>}
  </>;
}
