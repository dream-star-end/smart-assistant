/**
 * 登出/换号时清掉本机经验分享草稿（含历史未隔离的共用键）。
 * 键前缀与 components/tutorials/blog/blogLib.ts 保持完全一致，
 * 拆成极轻量模块避免 useAuth 静态拉入整份 332 行 blogLib 到首屏闭包。
 */
const DRAFT_OWNER = "oc:draft-owner";

function cleanBlogDrafts(owner: string | null): void {
  if (typeof window === "undefined") return;
  try {
    const storage = window.localStorage;
    // 编辑草稿只以文章 ID 为键，只有上次已验证的归属一致时才能保留。
    const keepEdits = !!owner && storage.getItem(DRAFT_OWNER) === owner;
    const keepDraft = owner ? `oc:blog-draft:${owner}` : null;
    storage.removeItem("oc:blog-draft");
    for (let i = storage.length - 1; i >= 0; i--) {
      const key = storage.key(i);
      if (!key) continue;
      if ((key.startsWith("oc:blog-draft:") && key !== keepDraft) ||
          (key.startsWith("oc:blog-edit:") && !keepEdits)) {
        storage.removeItem(key);
      }
    }
    if (!owner) storage.removeItem(DRAFT_OWNER);
    else if (!keepEdits) storage.setItem(DRAFT_OWNER, owner);
  } catch {
    /* private mode */
  }
}

export function purgeForeignBlogLocalDrafts(accountId: string): void {
  cleanBlogDrafts(accountId);
}

export function clearAllBlogLocalDrafts(): void {
  cleanBlogDrafts(null);
}
