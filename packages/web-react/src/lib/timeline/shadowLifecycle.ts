/** OCV5-1167: moved to @openclaude/client-core (zero-DOM); binds Web clientFriction reporter. */
import { setShadowFrictionReporter } from "@openclaude/client-core/timeline/shadowLifecycle";
import { reportClientFriction } from "../clientFriction";

setShadowFrictionReporter((signal) => {
  reportClientFriction(signal);
});

export * from "@openclaude/client-core/timeline/shadowLifecycle";
