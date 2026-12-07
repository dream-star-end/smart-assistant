import {
  connectorActionEffectLabel,
  connectorActionLabel,
  connectorAuthModeLabel,
} from "../../../lib/marketplace";
import type { MarketplaceDetail } from "../../../lib/types";

export interface DisclosedPluginTool {
  id: string;
  displayName: string;
  effect: string;
  effectLabel: string;
  isSensitive: boolean;
  description: string;
}

export interface PluginContractDisclosure {
  authMode: string;
  authLabel: string;
  authHint: string;
  readCount: number;
  writeCount: number;
  permissionSummary: string;
  hasSensitiveWrite: boolean;
  riskHint: string;
  approvedOrigins: string[];
  tools: DisclosedPluginTool[];
}

function authModeHint(authMode: string): string {
  switch (authMode) {
    case "none":
      return "免鉴权，安装后无需填写账号或密钥即可直接使用。";
    case "oauth2-auth-code":
    case "oauth1a":
    case "token-exchange":
      return "安装后需完成 OAuth 授权登录，凭据由服务端加密托管。";
    case "static-token":
    case "hmac-signing":
      return "安装后需配置 API Key 或签名密钥，仅在服务端加密保存。";
    case "imap-smtp":
    case "webdav-basic":
      return "安装后需填写对应服务的账号与密码/授权码，仅在服务端加密托管。";
    case "managed_browser":
      return "安装后通过平台托管浏览器完成登录态授权，支持随时撤销。";
    default:
      return "凭据仅在服务端加密托管，不会暴露给对话容器。";
  }
}

interface RawActionMeta {
  title?: string;
  description?: string;
}

function extractActionMetaFromRawArtifact(rawArtifact?: string | null): Map<string, RawActionMeta> {
  const map = new Map<string, RawActionMeta>();
  const trimmed = rawArtifact?.trim();
  if (!trimmed) return map;

  // 1) Try JSON ConnectorSpec first
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const collectFromList = (list: unknown) => {
        if (!Array.isArray(list)) return;
        for (const item of list) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          const id =
            typeof rec.id === "string"
              ? rec.id
              : typeof rec.name === "string"
                ? rec.name
                : "";
          if (!id) continue;
          const title =
            typeof rec.title === "string"
              ? rec.title.trim()
              : typeof rec.label === "string"
                ? rec.label.trim()
                : "";
          const description =
            typeof rec.description === "string"
              ? rec.description.trim()
              : typeof rec.summary === "string"
                ? rec.summary.trim()
                : "";
          if (title || description) {
            map.set(id, {
              ...(title ? { title } : {}),
              ...(description ? { description } : {}),
            });
          }
        }
      };

      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        collectFromList(obj.actions);
        collectFromList(obj.tools);
        if (obj.actions && typeof obj.actions === "object" && !Array.isArray(obj.actions)) {
          for (const [id, val] of Object.entries(obj.actions as Record<string, unknown>)) {
            if (!val || typeof val !== "object") continue;
            const rec = val as Record<string, unknown>;
            const title =
              typeof rec.title === "string"
                ? rec.title.trim()
                : typeof rec.label === "string"
                  ? rec.label.trim()
                  : "";
            const description =
              typeof rec.description === "string"
                ? rec.description.trim()
                : typeof rec.summary === "string"
                  ? rec.summary.trim()
                  : "";
            if (title || description) {
              map.set(id, {
                ...(title ? { title } : {}),
                ...(description ? { description } : {}),
              });
            }
          }
        }
      }
    } catch {
      // Ignore malformed rawArtifact; contract actions remain authoritative.
    }
  }

  return map;
}

/**
 * 将 `getMarketplaceDetail` 返回的已签 `connectorContract` 归一化为安装前透明披露模型。
 * 若契约不可用（null/undefined），返回 null 由调用方温和降级。
 */
export function buildPluginContractDisclosure(
  detail: MarketplaceDetail | null | undefined,
): PluginContractDisclosure | null {
  const contract = detail?.connectorContract;
  if (!contract) return null;

  const rawMeta = extractActionMetaFromRawArtifact(detail?.rawArtifact);
  const actions = Array.isArray(contract.actions) ? contract.actions : [];

  let readCount = 0;
  let writeCount = 0;

  const tools: DisclosedPluginTool[] = actions.map((action) => {
    const effect = action.effect || "write";
    const isSensitive = effect !== "read";
    if (isSensitive) writeCount += 1;
    else readCount += 1;

    const meta = rawMeta.get(action.id);
    const effectLabel = connectorActionEffectLabel(effect);
    const displayName = meta?.title || connectorActionLabel(action.id);
    const description =
      meta?.description ||
      (isSensitive
        ? `用于执行「${displayName}」相关的${effectLabel}操作`
        : `用于查询或读取「${displayName}」相关数据`);

    return {
      id: action.id,
      displayName,
      effect,
      effectLabel,
      isSensitive,
      description,
    };
  });

  const hasSensitiveWrite = writeCount > 0;
  let permissionSummary: string;
  if (tools.length === 0) {
    permissionSummary = "未声明具体操作";
  } else if (!hasSensitiveWrite) {
    permissionSummary = `仅读取权限（${readCount} 项）`;
  } else if (readCount > 0) {
    permissionSummary = `读取（${readCount}）+ 写入/外发（${writeCount}）`;
  } else {
    permissionSummary = `含写入/外发权限（${writeCount} 项）`;
  }

  const riskHint = hasSensitiveWrite
    ? `包含 ${writeCount} 项写入或外发类操作，可能修改外部数据或向外发送内容，安装与授权前请确认权限范围。`
    : tools.length > 0
      ? "仅声明读取类操作，不会主动修改或向外发送你的数据。"
      : "当前未声明具体工具动作，请按需评估后再安装。";

  const approvedOrigins = Array.from(
    new Set(
      (Array.isArray(contract.approvedOrigins) ? contract.approvedOrigins : [])
        .map((origin) => origin.trim())
        .filter(Boolean),
    ),
  );

  return {
    authMode: contract.authMode,
    authLabel: connectorAuthModeLabel(contract.authMode),
    authHint: authModeHint(contract.authMode),
    readCount,
    writeCount,
    permissionSummary,
    hasSensitiveWrite,
    riskHint,
    approvedOrigins,
    tools,
  };
}
