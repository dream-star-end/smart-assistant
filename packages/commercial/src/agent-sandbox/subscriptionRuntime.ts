import type Docker from "dockerode";
import type { SubscriptionRuntime } from "../agent/lifecycle.js";
import { createContainer, removeContainer, stopContainer } from "./supervisor.js";
import { removeUserVolumes } from "./volumes.js";

/** One binding per host client. Never share a mutable Docker handle across jobs. */
export function subscriptionRuntime(docker: Docker): SubscriptionRuntime {
  return {
    create: (uid, options) => createContainer(docker, uid, options),
    stop: (uid) => stopContainer(docker, uid),
    remove: (uid) => removeContainer(docker, uid),
    removeVolumes: (uid) => removeUserVolumes(docker, uid),
  };
}
