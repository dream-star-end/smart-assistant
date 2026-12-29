import { ImageOff } from "lucide-react";
import type { Attach } from "../../lib/composerAttachments";
import { useDeveloperMode } from "../../lib/developerMode";
import {
  IMAGE_CAPABILITY_NOTICE_DEV_TEXT,
  IMAGE_CAPABILITY_NOTICE_TEXT,
  modelLacksNativeImageInput,
} from "../../lib/engineCapabilityHints";
import type { PublicModel } from "../../lib/types";

export { IMAGE_CAPABILITY_NOTICE_DEV_TEXT, IMAGE_CAPABILITY_NOTICE_TEXT, modelLacksNativeImageInput };

export interface ImageCapabilityNoticeProps {
  attachments: ReadonlyArray<Pick<Attach, "id" | "kind">>;
  model?: Pick<PublicModel, "id" | "engine" | "supports_vision"> | null;
  modelId?: string | null;
  onSwitchModel?: () => void;
}

/**
 * Non-blocking capability notice shown beneath Composer attachments when the user attaches
 * one or more images while the active model lacks native vision input (`supports_vision === false`
 * or `engine` in `grok` / `zcode`, which replace binary blocks with text placeholders).
 */
export function ImageCapabilityNotice({
  attachments,
  model,
  modelId,
  onSwitchModel,
}: ImageCapabilityNoticeProps) {
  const [developerMode] = useDeveloperMode();
  const hasImage = attachments.some((item) => item.kind === "image");
  if (!hasImage || !modelLacksNativeImageInput(model, modelId)) {
    return null;
  }

  return (
    <output
      data-testid="composer-image-capability-notice"
      aria-live="polite"
      className="mx-3 mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/25 bg-warning-soft/55 px-3 py-1.5 text-caption text-muted sm:mx-4"
    >
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <ImageOff size={13} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-warning" />
        <span>{developerMode ? IMAGE_CAPABILITY_NOTICE_DEV_TEXT : IMAGE_CAPABILITY_NOTICE_TEXT}</span>
      </span>
      {onSwitchModel && (
        <button
          type="button"
          onClick={onSwitchModel}
          data-testid="composer-image-capability-switch"
          className="shrink-0 font-medium text-accent underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          切换模型
        </button>
      )}
    </output>
  );
}
