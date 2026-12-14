import { useMemo } from "react";
import { LiveBrowserStage } from "../../../components/chat/LiveBrowserStage";
import "../../../components/chat/liveBrowser.css";
import { adminSession } from "../../auth";

export default function FlowPoolBrowser({ slot, music = false }: { slot: number; music?: boolean }) {
  const handoff = useMemo(() => ({
    nonce: slot, url: music ? "https://www.flowmusic.app/" : "https://flow.google.com/", takeover: true, expand: true,
  }), [slot, music]);
  return <LiveBrowserStage auth={adminSession} agentId={(music ? "flow-music-" : "flow-pool-") + slot} handoffRequest={handoff} />;
}
