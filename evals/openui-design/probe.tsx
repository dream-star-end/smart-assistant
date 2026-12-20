import "../../packages/web-react/src/appLazyViews";
import { createRoot } from "react-dom/client";
import Markdown from "../../packages/web-react/src/components/MarkdownImpl";
import "../../packages/web-react/src/components/iui/iui.css";
import "../../packages/web-react/src/styles/prose.css";

const root = createRoot(document.getElementById("root")!);
let id = 0;
Object.assign(window, {
  setAnswer: (fence: string, dark: boolean) => {
    document.documentElement.classList.toggle("dark", dark);
    root.render(<div className="min-w-0 px-5" key={++id}><Markdown>{fence}</Markdown></div>);
    return new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  },
});
