import { registerDomainViews } from '../src/hooks/domainViews'
import { Markdown } from '../src/components/Markdown'
registerDomainViews({
  Markdown,
  iui: () => import('../src/components/iui/IuiBlock'),
  studioCards: () => import('../src/components/iui/StudioWorkflowBlocks'),
  studioMedia: () => import('../src/components/studio/MediaThumb'),
  containerPreview: () => import('../src/components/ContainerWebPreview'),
  messages: () => import('../src/components/MessageRenderer'),
  cards: () => import('../src/components/chat/cards'),
  agentGroup: () => import('../src/components/chat/AgentGroupCard'),
  processList: () => import('../src/components/chat/delegateProcessList'),
  toolCard: () => import('../src/components/chat/toolCardSlot'),
  bodies: () => import('../src/components/tool/bodies'),
  team: () => import('../src/components/chat/TeamPanel'),
} as never)
import { createRoot } from 'react-dom/client'
import { StudioApp } from '../src/components/studio/StudioApp'
import { ToastProvider, TooltipProvider } from '../src/components/ui'
import { createMemoryAuthSession } from '../src/lib/authSession'
import { emitStudioPush } from '../src/lib/studio/push'

const ID = '11111111-2222-4333-8444-555555555555'
const requested = new URLSearchParams(location.search).get('page')
const firstPage = requested === 'voice' || requested === 'board' ? requested : 'brief'
// Match index.html in Chromium's device emulation; the generic test harness
// omits a mobile viewport and would otherwise render a 980 CSS-pixel page.
const viewport = document.createElement('meta')
viewport.name = 'viewport'
viewport.content = 'width=device-width, initial-scale=1.0, viewport-fit=cover'
document.head.append(viewport)
history.replaceState(null, '', requested === 'home' ? '/studio' : `/studio/p/${ID}/${firstPage}`)
const auth = createMemoryAuthSession(() => {
  throw new Error('Unexpected fixture auth expiration')
}, 'fixture.' + btoa(JSON.stringify({ sub: '123' })) + '.fixture')

declare global {
  interface Window {
    studioStepFollow: { push: () => void }
  }
}
// Only the real socket-to-hook refresh signal is exposed. HTTP aggregates remain at the
// network boundary; product state, route navigation, form input and dirty latch are real.
window.studioStepFollow = { push: () => emitStudioPush(ID) }

createRoot(document.getElementById('root')!).render(
  <ToastProvider>
    <TooltipProvider>
      <StudioApp auth={auth} theme="light" onCycleTheme={() => {}} />
    </TooltipProvider>
  </ToastProvider>,
)
