/** OCV5-1167: moved to @openclaude/client-core (zero-DOM); wires Web visibility + RuntimeEnv + legacy retired-model compat. */
import { DEFAULT_CODEX_ENGINE_MODEL } from "@openclaude/protocol/engineModels";
import {
  registerRetiredModelAlias,
  setFirstTextPaintVisibilityHost,
} from "@openclaude/client-core/chat/socket/pureHelpers";
import {
  ensureFirstTextPaintVisibilityTracking,
  measureHiddenWindow,
} from "../firstTextPaintVisibility";
import "../../adapters/webRuntimeEnv";

registerRetiredModelAlias("gpt-5.5", DEFAULT_CODEX_ENGINE_MODEL);
setFirstTextPaintVisibilityHost({
  ensureTracking: ensureFirstTextPaintVisibilityTracking,
  wasHiddenBetween: (startedAt, frameAt, backgroundAtFrame) =>
    measureHiddenWindow(startedAt, frameAt, undefined, backgroundAtFrame).wasHidden,
});

export * from "@openclaude/client-core/chat/socket/pureHelpers";
