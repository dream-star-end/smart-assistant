/** Preserve the package's Docker-facing lifecycle API at its assembly boundary. */
import type Docker from "dockerode";
import {
  provisionContainer as provision,
  runLifecycleTick as tick,
  startLifecycleScheduler as start,
  type ProvisionContainerOptions,
  type LifecycleTickOptions,
  type StartLifecycleSchedulerOptions,
} from "../agent/lifecycle.js";
import { subscriptionRuntime } from "../agent-sandbox/subscriptionRuntime.js";

export function provisionContainer(docker: Docker, uid: number, opts: ProvisionContainerOptions) {
  return provision(subscriptionRuntime(docker), uid, opts);
}

export function runLifecycleTick(docker: Docker, opts: LifecycleTickOptions = {}) {
  return tick(subscriptionRuntime(docker), opts);
}

export function startLifecycleScheduler(docker: Docker, opts: StartLifecycleSchedulerOptions = {}) {
  return start(subscriptionRuntime(docker), opts);
}
