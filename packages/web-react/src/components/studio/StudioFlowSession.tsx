import { useMemo } from 'react'
import type { AuthSession } from '../../lib/types'
import { LiveBrowserStage } from '../chat/LiveBrowserStage'
import '../chat/liveBrowser.css'

/** The browser stays alive when the panel unmounts. Never mark the user logged in on handback. */
export default function StudioFlowSession({ auth, compact }: { auth: AuthSession; compact: boolean }) {
  const request = useMemo(
    () => ({ nonce: 1, url: 'https://flow.google.com/', takeover: true, expand: !compact }),
    [compact],
  )
  return (
    <section aria-label="Google Flow 专用浏览器">
      <p className="st-cap">
        生成时会自动连接，无需保持窗口打开。仅首次授权或 Google 要求验证时，请在此完成操作，再交还控制并返回创作。
      </p>
      <LiveBrowserStage auth={auth} agentId="studio-flow" handoffRequest={request} />
    </section>
  )
}
