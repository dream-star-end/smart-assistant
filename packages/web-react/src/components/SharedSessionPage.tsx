import { AlertCircle, ArrowLeft, FileCode2, Printer, RotateCw, Share2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { ApiError } from "../lib/api/http";
import { getPublicSessionShare, type PublicSessionShare } from "../lib/api/sessionShareApi";
import { BRAND } from "../lib/brand";
import { saveBlob } from "../lib/chat/download";
import { buildExportHtmlDocument, printHtmlDocument, sessionHtmlFilename } from "../lib/chat/exportHtml";
import { userFacingError } from "../lib/userErrorView";
import { Markdown } from "./Markdown";
import { Button } from "./ui/Button";
import { Spinner } from "./ui/Spinner";

type LoadState =
  | { phase: "loading" }
  | { phase: "ready"; share: PublicSessionShare }
  | { phase: "gone"; code: string; message: string }
  | { phase: "error"; message: string };

function formatDate(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** 公开只读分享页（`/share/:token`），无需登录即可浏览冻结会话快照。 */
export function SharedSessionPage({ token }: { token: string }) {
  const [state, setState] = useState<LoadState>({ phase: "loading" });

  const load = useCallback(async () => {
    setState({ phase: "loading" });
    try {
      const share = await getPublicSessionShare(token);
      setState({ phase: "ready", share });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 410)) {
        const message =
          err.code === "SHARE_REVOKED"
            ? "该分享链接已被创建者撤销，无法继续查看。"
            : err.code === "SHARE_EXPIRED"
              ? "该分享链接已超过有效期。"
              : "分享链接不存在或已失效。";
        setState({ phase: "gone", code: err.code ?? String(err.status), message });
        return;
      }
      setState({
        phase: "error",
        message: userFacingError(err, "暂时无法加载分享内容，请稍后重试。"),
      });
    }
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleExportHtml = () => {
    if (state.phase !== "ready") return;
    const html = buildExportHtmlDocument({
      title: state.share.title,
      agentName: state.share.agentName,
      messages: state.share.messages,
      exportedAt: new Date(state.share.createdAt),
    });
    saveBlob(
      new Blob([html], { type: "text/html;charset=utf-8" }),
      sessionHtmlFilename(state.share.title),
    );
  };

  const handlePrintPdf = () => {
    if (state.phase !== "ready") return;
    const html = buildExportHtmlDocument({
      title: state.share.title,
      agentName: state.share.agentName,
      messages: state.share.messages,
      exportedAt: new Date(state.share.createdAt),
    });
    printHtmlDocument(html);
  };

  return (
    <div className="min-h-screen bg-bg text-fg" data-testid="shared-session-page">
      <header className="sticky top-0 z-10 border-b border-border/80 bg-surface/95 backdrop-blur">
        <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-2.5">
            <span className="oc-icon-badge oc-icon-badge-accent flex size-8 items-center justify-center rounded-lg">
              <Share2 size={15} strokeWidth={1.8} />
            </span>
            <div>
              <div className="text-body font-semibold text-fg">{BRAND.name}</div>
              <div className="text-caption text-muted">由 {BRAND.name} 分享 · 只读会话快照</div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {state.phase === "ready" && (
              <>
                <Button variant="secondary" size="sm" onClick={handleExportHtml}>
                  <FileCode2 size={14} />
                  导出 HTML
                </Button>
                <Button variant="secondary" size="sm" onClick={handlePrintPdf}>
                  <Printer size={14} />
                  打印 / PDF
                </Button>
              </>
            )}
            <a
              href="/"
              className="oc-btn-tactile inline-flex min-h-8 items-center gap-1 rounded-lg px-3 py-1.5 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg"
            >
              <ArrowLeft size={13} />
              前往 {BRAND.name}
            </a>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-4 py-8">
        {state.phase === "loading" && (
          <div className="flex flex-col items-center justify-center gap-3 py-24 text-meta text-muted" data-testid="shared-session-loading">
            <Spinner size={20} />
            <span>正在加载分享内容…</span>
          </div>
        )}

        {state.phase === "gone" && (
          <div
            className="oc-surface-card mx-auto flex max-w-md flex-col items-center gap-3 rounded-2xl p-8 text-center"
            data-testid="shared-session-gone"
          >
            <span className="oc-icon-badge flex size-11 items-center justify-center rounded-xl text-muted">
              <AlertCircle size={20} />
            </span>
            <h1 className="text-title font-semibold text-fg">无法查看此分享</h1>
            <p className="text-meta leading-relaxed text-muted">{state.message}</p>
            <a
              href="/"
              className="oc-btn-tactile oc-btn-secondary-craft mt-2 inline-flex min-h-9 items-center gap-1.5 rounded-full px-4 py-1.5 text-caption font-medium text-fg"
            >
              <ArrowLeft size={13} />
              返回首页
            </a>
          </div>
        )}

        {state.phase === "error" && (
          <div
            className="oc-surface-card mx-auto flex max-w-md flex-col items-center gap-3 rounded-2xl p-8 text-center"
            data-testid="shared-session-error"
          >
            <span className="oc-icon-badge flex size-11 items-center justify-center rounded-xl text-danger">
              <AlertCircle size={20} />
            </span>
            <h1 className="text-title font-semibold text-fg">加载失败</h1>
            <p className="text-meta leading-relaxed text-muted">{state.message}</p>
            <Button variant="secondary" size="sm" onClick={() => void load()}>
              <RotateCw size={13} />
              重试
            </Button>
          </div>
        )}

        {state.phase === "ready" && (
          <div className="space-y-6" data-testid="shared-session-content">
            <div className="space-y-1.5 border-b border-border/80 pb-4">
              <h1 className="text-xl font-semibold tracking-tight text-fg">{state.share.title}</h1>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption text-muted">
                <span>助手：{state.share.agentName}</span>
                <span>分享于 {formatDate(state.share.createdAt)}</span>
                {state.share.expiresAt && <span>有效期至 {formatDate(state.share.expiresAt)}</span>}
              </div>
            </div>

            <div className="space-y-4">
              {state.share.messages.map((msg, idx) => (
                <article
                  key={`${msg.role}-${idx}`}
                  data-testid={`shared-msg-${msg.role}`}
                  className={
                    msg.role === "user"
                      ? "rounded-2xl border border-border/80 bg-surface-subtle/70 px-5 py-4"
                      : "oc-surface-card rounded-2xl px-5 py-4"
                  }
                >
                  <div className="mb-2 text-caption font-medium text-muted">
                    {msg.role === "user" ? "用户" : state.share.agentName}
                  </div>
                  <div className="prose-chat text-body leading-relaxed text-fg">
                    <Markdown readOnly autoDetectCode={false}>
                      {msg.text}
                    </Markdown>
                  </div>
                </article>
              ))}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
