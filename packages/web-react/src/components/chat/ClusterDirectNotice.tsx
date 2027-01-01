import { useEffect, useState } from "react";
import { onAssistantInflightPush } from "../../lib/assistantPush";

// Only a hint on the authenticated socket. Never put report text in a global toast.
export function ClusterDirectNotice({onOpen}: { onOpen: () => void }) {
  const [job,setJob] = useState("");
  useEffect(() => onAssistantInflightPush(({frame}) => {
    if (frame?.reason === "cluster" && frame.jobId?.startsWith("cluster-notify-") &&
      frame.jobId.includes("-direct_")) setJob(frame.jobId);
    if (frame?.reason === "mark_read") setJob(old=>!frame.jobId || frame.jobId===old ? "" : old);
  }), []);
  if (!job) return null;
  return <div role="status" className="flex shrink-0 items-center justify-center gap-2 border-b border-border bg-accent-soft px-3 text-meta">
    <span>常驻岗位有新直报</span>
    <button type="button" className="min-h-11 px-2 font-medium text-accent" onClick={()=>{setJob("");onOpen();}}>查看集群</button>
    <button type="button" className="min-h-11 px-2 text-muted" onClick={()=>setJob("")}>收起</button>
  </div>;
}
