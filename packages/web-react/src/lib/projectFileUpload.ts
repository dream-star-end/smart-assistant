import { ApiError, AuthEpochStaleError, api, apiErrorMessage } from "./api";
import type { AuthSession } from "./types";

export type ProjectFileUploadError = {
  fileName: string;
  reason: string;
};

export type ProjectFileUploadResult = {
  uploaded: number;
  failed: number;
  aborted: boolean;
  errors: ProjectFileUploadError[];
};

function uploadFailureFallback(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 413) return "文件体积超过上限";
    if (err.status === 415) return "不支持该文件类型";
    if (err.status === 507) return "项目存储空间不足";
  }
  return "上传失败";
}

/**
 * Upload files into a project for the identity that started the action.
 * Stops as soon as that identity changes (logout / account switch / token
 * epoch bump), so a file chosen as account A never lands in account B.
 */
export async function uploadFilesToProject(opts: {
  auth: AuthSession;
  projectId: string;
  files: readonly File[];
  identityChanged: () => boolean;
}): Promise<ProjectFileUploadResult> {
  let uploaded = 0;
  let failed = 0;
  const errors: ProjectFileUploadError[] = [];
  for (const file of opts.files) {
    if (opts.identityChanged()) return { uploaded, failed, aborted: true, errors };
    try {
      const stored = await api.uploadFile(opts.auth, file);
      if (opts.identityChanged()) return { uploaded, failed, aborted: true, errors };
      await api.createProjectAsset(opts.auth, {
        projectId: opts.projectId,
        source: "upload",
        name: file.name,
        url: stored.url,
        mime: stored.mimeType,
        size: stored.size ?? file.size,
        digest: stored.digest,
      });
      uploaded += 1;
    } catch (e) {
      if (e instanceof AuthEpochStaleError || opts.identityChanged()) {
        return { uploaded, failed, aborted: true, errors };
      }
      failed += 1;
      errors.push({ fileName: file.name, reason: apiErrorMessage(e, uploadFailureFallback(e)) });
      console.warn("project file upload failed", e);
    }
  }
  return { uploaded, failed, aborted: false, errors };
}
