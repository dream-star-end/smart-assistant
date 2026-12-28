import { ApiError } from "../../lib/api/http";
import type { AuthSession } from "../../lib/types";
import { supportsNativeOfficePreview } from "../../lib/api/wave4Api";
import { OfficeRichPreview } from "./OfficeRichPreview";
import type { SignedDownloadSlot } from "../../hooks/useSignedMedia";
import { PdfPreviewView } from "../../hooks/assets/PdfPreviewView";
import { FilePreview, MediaPreview } from "./OutputPreview";
import { mediaKindOf, outputKindOf } from "./workbench";
import "../ui/workbenchPreview.css";

function officeFallback(error?: unknown) {
  const status = error instanceof ApiError ? error.status : undefined;
  const hint = status === 409 ? "原件已变化，请回原会话确认版本。" :
    status === 410 || status === 403 ? "原件暂时不可访问，请回原会话重新领取。" :
      "暂时无法预览，请返回清单下载原件。";
  return <p className="text-meta text-muted">{hint}</p>;
}

// The version is a signed delivery, not a workspace file. Do not send it to the
// assistant preview/annotation APIs or try to match a similarly named output.
export default function ChatDeliveryPreview({ auth, path, name, slot, back }: {
  auth: AuthSession;
  path: string; name: string; slot: SignedDownloadSlot; back: () => void;
}) {
  const media = mediaKindOf(path);
  if (media) return <MediaPreview src={path} kind={media} name={name} />;
  if (/\.pdf$/i.test(path))
    return <PdfPreviewView path={path} name={name} downloadSlot={slot} onBackToList={back} />;
  if (supportsNativeOfficePreview(path))
    return <OfficeRichPreview auth={auth} path={path} name={name} fallback={officeFallback} />;
  const kind = outputKindOf(path);
  if (kind === "file") return <p className="text-meta text-muted">请返回清单，下载原件后查看。</p>;
  return <FilePreview path={path} name={name} kind={kind} replayed={null} view="source" onBackToList={back} />;
}
