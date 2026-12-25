/** `/s/<id>` → 会话 id（形态对齐后端 peer.id 约束 `[A-Za-z0-9_-]`；不匹配返回 null）。 */
export function parseSessionPath(pathname: string): string | null {
  const m = /^\/s\/([A-Za-z0-9_-]{1,64})$/.exec(pathname)
  return m ? m[1] : null
}
