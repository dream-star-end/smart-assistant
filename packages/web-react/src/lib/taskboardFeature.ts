/** OCV5-1167: pure ticket-approval state machine moved to @openclaude/client-core; Web keeps Vite build-time flag. */
import {
  setDefaultTaskboardEnabled,
  taskboardEnabledFromBuildEnv,
} from "@openclaude/client-core/taskboardFeature";

/** Selfhost/default stays enabled; official commercial deploy sets the flag to 0. */
export const TASKBOARD_ENABLED = taskboardEnabledFromBuildEnv(
  import.meta.env?.VITE_TASKBOARD_ENABLED,
);
setDefaultTaskboardEnabled(TASKBOARD_ENABLED);

export * from "@openclaude/client-core/taskboardFeature";
