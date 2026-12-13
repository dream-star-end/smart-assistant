import { useMemo } from "react";
import { LiveBrowserStage } from "../../../components/chat/LiveBrowserStage";
import "../../../components/chat/liveBrowser.css";
import { adminSession } from "../../auth";

export default function FlowPoolBrowser({ slot }: { slot: number }) {
  const handoff = useMemo(() => ({
    nonce: slot, url: "https://flow.google.com/", takeover: true, expand: true,
  }), [slot]);
  return <LiveBrowserStage auth={adminSession} agentId={"flow-pool-" + slot} handoffRequest={handoff} />;
}
