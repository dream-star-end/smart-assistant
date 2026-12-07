/**
 * P1 (OCV5-957): Container runtime release parent-directory + `runtime-current` atomic symlink mount.
 *
 * Layer: app-container (L4). Zero `process.env`, zero `syncIo` (uses `node:fs/promises`),
 * all functions <= 60L, CC <= 10, maxNesting <= 3.
 */
import { readlink as fsReadlink, realpath as fsRealpath } from "node:fs/promises";
import { join as pathJoin, sep as pathSep } from "node:path";
import { SupervisorError } from "./types.js";

/** Read-only parent directory mount target inside container for runtime releases. */
export const RUNTIME_RELEASES_MOUNT_TARGET = "/run/oc/runtime-releases";
/** Canonical relative symlink name inside releasesRoot (`runtime-current -> rel-<12hex>`). */
export const RUNTIME_CURRENT_LINK_NAME = "runtime-current";
/** Container path pointing through the atomic symlink to the active runtime release. */
export const OPENCLAUDE_RUNTIME_CURRENT_DIR_VALUE = `${RUNTIME_RELEASES_MOUNT_TARGET}/${RUNTIME_CURRENT_LINK_NAME}`;

/** Container label marking symlink-mounted runtime release (no container kill on release-only updates). */
export const RUNTIME_MOUNT_MODE_LABEL_KEY = "com.openclaude.runtime.mount_mode";
export const RUNTIME_MOUNT_MODE_SYMLINK = "symlink";

const RUNTIME_CURRENT_LINK_TARGET_RE = /^rel-[0-9a-f]{12}$/;

export interface AsyncRuntimeSymlinkFsPort {
  readlink(targetPath: string): Promise<string>;
  realpath(targetPath: string): Promise<string>;
}

const DEFAULT_ASYNC_FS: AsyncRuntimeSymlinkFsPort = {
  readlink: (targetPath) => fsReadlink(targetPath),
  realpath: (targetPath) => fsRealpath(targetPath),
};

/**
 * Verify `${releasesRoot}/runtime-current` is a canonical relative symlink `rel-<12hex>`
 * whose realpath lives strictly under `${releasesRoot}` and matches `expectedReleasePath`.
 * Returns canonical `${releasesRoot}` realpath for read-only bind-mount.
 */
export async function assertRuntimeCurrentMatches(
  releasesRoot: string,
  expectedReleasePath: string,
  fsPort: AsyncRuntimeSymlinkFsPort = DEFAULT_ASYNC_FS,
): Promise<string> {
  const currentLink = pathJoin(releasesRoot, RUNTIME_CURRENT_LINK_NAME);
  let rawTarget: string;
  try {
    rawTarget = await fsPort.readlink(currentLink);
  } catch (e) {
    throw new SupervisorError(
      "RuntimeActivationInProgress",
      `runtime current symlink unreadable (${currentLink}): ${(e as Error).message}`,
    );
  }
  if (!RUNTIME_CURRENT_LINK_TARGET_RE.test(rawTarget)) {
    throw new SupervisorError(
      "RuntimeActivationInProgress",
      `runtime current target must be canonical relative "rel-<12hex>"; got ${JSON.stringify(rawTarget)}`,
    );
  }
  let releasesRootReal: string;
  let currentReal: string;
  let expectedReal: string;
  try {
    [releasesRootReal, currentReal, expectedReal] = await Promise.all([
      fsPort.realpath(releasesRoot),
      fsPort.realpath(currentLink),
      fsPort.realpath(expectedReleasePath),
    ]);
  } catch (e) {
    throw new SupervisorError(
      "RuntimeActivationInProgress",
      `runtime current symlink unresolvable (${currentLink}): ${(e as Error).message}`,
    );
  }
  if (!currentReal.startsWith(releasesRootReal + pathSep)) {
    throw new SupervisorError(
      "RuntimeActivationInProgress",
      `runtime current symlink escapes releases root: ${currentReal} not under ${releasesRootReal}`,
    );
  }
  if (currentReal !== expectedReal) {
    throw new SupervisorError(
      "RuntimeActivationInProgress",
      `runtime activation mid-state: runtime-current=${currentReal} != expected=${expectedReal}`,
    );
  }
  return releasesRootReal;
}

/**
 * Resolve optional / auto-detected parent-directory + atomic symlink mount mode.
 * - `mode === false`: disabled (legacy direct bind-mount only).
 * - `mode === true`: required; throws `RuntimeActivationInProgress` on missing/mismatched symlink.
 * - `mode === undefined`: auto-detect; enables iff valid matching `runtime-current` exists, else legacy fallback.
 */
export async function resolveV5ReleaseSymlinkMount(
  releasesRoot: string,
  releaseResolvedPath: string,
  mode: boolean | undefined,
  fsPort: AsyncRuntimeSymlinkFsPort = DEFAULT_ASYNC_FS,
): Promise<{ enabled: true; releasesRootReal: string } | { enabled: false }> {
  if (mode === false) return { enabled: false };
  try {
    const releasesRootReal = await assertRuntimeCurrentMatches(
      releasesRoot,
      releaseResolvedPath,
      fsPort,
    );
    return { enabled: true, releasesRootReal };
  } catch (err) {
    if (mode === true) {
      if (err instanceof SupervisorError) throw err;
      throw new SupervisorError(
        "RuntimeActivationInProgress",
        `runtime current symlink unresolvable: ${(err as Error).message}`,
      );
    }
    return { enabled: false };
  }
}
