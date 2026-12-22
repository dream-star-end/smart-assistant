import { Mail } from "lucide-react";
import { useState } from "react";
import { PageHeader } from "../../components";
import { getAdminPage } from "../../routesMeta";
import { ComposeCard } from "./ComposeCard";
import { HistoryTable } from "./HistoryTable";

/**
 * 用户触达 · 站内信页：桌面端采用「左撰写、右历史」双栏布局，避免撰写表单独占整屏把发送历史压出首屏；
 * 发送成功后 bump reloadKey 触发右侧历史记录表与触达统计同步刷新。
 */
export default function InboxPage() {
  const meta = getAdminPage("inbox");
  const [reloadKey, setReloadKey] = useState(0);

  return (
    <div className="flex flex-col gap-5">
      <PageHeader icon={Mail} title={meta.title} desc={meta.desc} />
      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-12">
        <div className="min-w-0 xl:sticky xl:top-4 xl:col-span-5">
          <ComposeCard onSent={() => setReloadKey((n) => n + 1)} />
        </div>
        <div className="min-w-0 xl:col-span-7">
          <HistoryTable reloadKey={reloadKey} />
        </div>
      </div>
    </div>
  );
}
