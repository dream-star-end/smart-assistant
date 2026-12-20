import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import OpenUiBlock from '../../packages/web-react/src/components/iui/openui/OpenUiBlock'
import { TableBlock } from '../../packages/web-react/src/components/iui/TableBlock'
import { validateSpec } from '../../packages/web-react/src/components/iui/schema'
import '../../packages/web-react/src/components/iui/iui.css'
import '../../packages/web-react/src/styles/prose.css'

const root = createRoot(document.getElementById('root')!)
const settle = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
const host = (view: React.ReactNode) => {
  flushSync(() => root.render(<div className="prose min-w-0 px-5">{view}</div>))
  return settle()
}
Object.assign(window, {
  setAnswer: (source: string, live: boolean) => host(source ? <OpenUiBlock code={source} live={live} /> : null),
  setTable: (spec: Record<string, unknown>) => {
    const parsed = validateSpec(spec, false)
    return host(parsed.ok && parsed.spec.type === 'table'
      ? <div className="oc-iui"><TableBlock spec={parsed.spec} notes={parsed.notes} streaming={false} /></div>
      : null)
  },
})
