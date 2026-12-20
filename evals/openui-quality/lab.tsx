import { useState } from "react";
import { createRoot } from "react-dom/client";
import Current from "../../packages/web-react/src/components/iui/openui/OpenUiBlock";
import "../../packages/web-react/src/styles/prose.css";
import Previous from "quality-baseline";
import { scenes } from "./scenes";

function Demo() {
  const [index, select] = useState(0);
  const [current, version] = useState(true);
  const [dark, theme] = useState(false);
  const scene = scenes[index];
  const Panel = current ? Current : Previous;
  return <main>
    <header><b>从简<span> / </span>交互设计实验室</b>
      <button onClick={() => { theme(!dark); document.documentElement.classList.toggle("dark", !dark); }}>
        {dark ? "浅色" : "深色"}模式
      </button>
    </header>
    <nav aria-label="场景">{scenes.map((s, i) =>
      <button key={s.tag} aria-pressed={i === index} onClick={() => select(i)}>{s.tag}</button>)}</nav>
    <section>
      <div className="switch" role="group" aria-label="版本">
        <button aria-pressed={!current} onClick={() => version(false)}>五期</button>
        <button aria-pressed={current} onClick={() => version(true)}>六期</button>
      </div>
      <small>0{index + 1} / 04</small>
    </section>
    <h1>{scene.title}</h1>
    <p>{scene.tip}</p>
    <div className="prose"><Panel key={index + ":" + current} code={current ? scene.after : scene.before} /></div>
    <aside><b>设计变化</b>{scene.change}</aside>
    <footer>{scene.basis}<br />离线示例 · 使用两版真实组件，切换版本或场景会重置。前三组调整了面板编写方式，最后一组仅换渲染器。</footer>
  </main>;
}

createRoot(document.getElementById("root")!).render(<Demo />);
