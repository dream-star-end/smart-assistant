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
        登录后打开一个空白 Flow 项目，交还控制，再点「返回创作」。请保留该标签页，生成时会直接使用它。
      </p>
      <LiveBrowserStage auth={auth} agentId="studio-flow" handoffRequest={request} />
    </section>
  )
}
