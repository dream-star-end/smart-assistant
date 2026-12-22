import { Readable } from "node:stream";
import type Docker from "dockerode";
import { removeContainerSavingLogs } from "./containerLogArchive.js";

// Science stdout is a private data transport (CSV and user error frames),
// not a normal redacted gateway log. Preserve the lifecycle diagnostic only.
// The archive helper still bounds collection, owns retention and removes the
// exact verified container even on a best-effort archive failure.
export function scienceRemover(dir?: string) {
  return async (container: Docker.Container, reason: string): Promise<void> => {
    await removeContainerSavingLogs(container, reason, {
      dir,
      openLogs: async () => {
        const { State: s } = await container.inspect();
        const event = {
          type: "science_sandbox_exit", status: s.Status, running: s.Running,
          exitCode: s.ExitCode, oom: s.OOMKilled, startedAt: s.StartedAt, finishedAt: s.FinishedAt,
        };
        return Readable.from([JSON.stringify(event) + "\n"]);
      },
    });
  };
}
