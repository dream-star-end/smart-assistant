import { z } from "zod";

export type Audience = "all" | "user";
export type Level = "info" | "notice" | "promo" | "warning";
export const LEVELS: readonly Level[] = ["info", "notice", "promo", "warning"];
export type InboxCategory = "user" | "automation" | "billing" | "operations" | "marketing";
export const INBOX_CATEGORIES: readonly InboxCategory[] = [
  "user",
  "automation",
  "billing",
  "operations",
  "marketing",
];
export function isInboxCategory(v: unknown): v is InboxCategory {
  return typeof v === "string" && (INBOX_CATEGORIES as readonly string[]).includes(v);
}

export interface InboxMessage {
  id: string;
  audience: Audience;
  user_id: string | null;
  title: string;
  body_md: string;
  level: Level;
  created_by: string;
  created_at: string; // ISO
  expires_at: string | null;
}

export interface InboxMessageView extends InboxMessage {
  read: boolean;
  category: InboxCategory;
  thread_key: string | null;
  thread_count: number;
  source_type: string | null;
  source_id: string | null;
  source_phase: string | null;
}

/** Plan C — 邮件群发状态汇总(jsonb).每条 inbox_messages 一份. */
export interface EmailSummary {
  /** 创建时锁定的快照行数(后续注册的用户不会补) */
  total: number;
  sent: number;
  failed: number;
  /** 进程崩前卡 sending,启动清扫后归入此项 */
  interrupted: number;
  /** worker 跑时发现 email 为空/账号被删/被禁等异常,主动跳过 */
  dropped: number;
}

/** inbox_messages.email_send_status 状态机. NULL = 未启用邮件推送. */
export type EmailSendStatus =
  | null
  | "queued"
  | "done"
  | "partial"
  | "interrupted";

/** Admin 列表 / 创建返回中带 email 字段的扩展(普通用户读 inbox 不暴露邮件状态). */
export interface InboxEmailFields {
  notify_email: boolean;
  email_send_status: EmailSendStatus;
  email_sent_at: string | null;
  email_summary: EmailSummary | null;
}

export class InboxError extends Error {
  constructor(
    public code: "VALIDATION" | "NOT_FOUND" | "USER_NOT_FOUND",
    message: string,
    public details?: unknown,
  ) {
    super(message);
    this.name = "InboxError";
  }
}

export const createSchema = z
  .object({
    audience: z.enum(["all", "user"]),
    user_id: z.union([z.string().regex(/^[1-9]\d{0,19}$/), z.number().int().positive()]).optional(),
    title: z.string().min(1).max(200),
    body_md: z.string().min(1).max(16384),
    level: z.enum(["info", "notice", "promo", "warning"]).optional(),
    category: z
      .enum(["user", "automation", "billing", "operations", "marketing"])
      .optional(),
    thread_key: z
      .string()
      .regex(/^[a-z0-9:_-]{1,160}$/)
      .optional(),
    expires_at: z.string().datetime({ offset: true }).optional(),
    // Plan C:勾选后同事务给 audience 对应的 active+email_verified 用户写
    // inbox_email_jobs 快照,worker drain 后异步发邮件。详见 0065 migration 注释。
    notify_email: z.boolean().optional(),
    assets: z
      .array(
        z
          .object({
            client_id: z.string().uuid(),
            filename: z.string().min(1).max(512),
            mime_type: z.enum(["image/png", "image/jpeg", "image/webp"]),
            data_base64: z.string().min(1).max(7_100_000),
          })
          .strict(),
      )
      .max(8)
      .optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.category === "operations") {
      ctx.addIssue({
        code: "custom",
        path: ["category"],
        message: "operations incident notices must use the selfheal approval workflow",
      });
    }
    if (v.audience === "all" && v.user_id != null) {
      ctx.addIssue({
        code: "custom",
        path: ["user_id"],
        message: "user_id must be omitted when audience='all'",
      });
    }
    if (v.audience === "user" && v.user_id == null) {
      ctx.addIssue({
        code: "custom",
        path: ["user_id"],
        message: "user_id is required when audience='user'",
      });
    }
  });

export type CreateInboxInput = z.infer<typeof createSchema>;

export interface ListMyInboxInput {
  userId: string | bigint;
  unreadOnly?: boolean;
  category?: InboxCategory;
  limit?: number;
  offset?: number;
}

export interface ListMyInboxResult {
  messages: InboxMessageView[];
  unread_count: number;
}

export type UnreadByCategory = Record<InboxCategory, number>;

export interface UnreadSummary {
  unread_count: number;
  unread_by_category: UnreadByCategory;
}
