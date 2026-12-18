export const platforms = {
  harmony: "原生鸿蒙",
  android: "Android",
  ios: "iOS / iPadOS",
  windows: "Windows",
  macos: "macOS",
  linux: "Linux",
  web: "Web",
} as const;
export type Platform = keyof typeof platforms;
export const actions = {
  create: "新建应用",
  inspect: "接手已有工程",
  build: "构建与测试",
  sample: "离线巡检示例",
} as const;
const status = {
  planned: "已识别，未执行",
  blocked: "缺少条件",
  built: "已构建",
  signed: "测试签名已验证",
  captured: "已截图",
  tested: "测试命令通过",
  failed: "运行失败",
  installed: "已安装",
} as const;
type RecordItem = {
  target: Platform;
  sourceSha256?: string;
  signature?: { verified?: boolean; sha256: string; sourceSha256: string; certificateSha256: string; bytes: number };
  state: keyof typeof status;
  reason: string;
  sha256: string;
  action: string;
};
export function readEvidence(text: string) {
  const data: unknown = JSON.parse(text);
  if (!data || typeof data !== "object" || !("schema" in data) ||
      data.schema !== "clarvy.app/1" || !("results" in data) || !Array.isArray(data.results)
      || data.results.length === 0 || data.results.length > 32) throw Error("记录格式不符");
  return data.results.map((item: RecordItem) => {
    if (!item || typeof item.target !== "string" || !Object.hasOwn(platforms, item.target)
      || typeof item.state !== "string" || !Object.hasOwn(status, item.state)
      || typeof item.action !== "string" || typeof item.reason !== "string"
      || typeof item.sha256 !== "string" || !/^(?:[a-f0-9]{64})?$/.test(item.sha256)
      || (["captured", "built", "installed"].includes(item.state) && !item.sha256)) {
      throw Error("记录字段不完整");
    }
    if (item.state === "signed") {
      const proof = item.signature;
      if (!proof?.verified || proof.verified !== true || item.action !== "sign"
        || !["android","harmony"].includes(item.target) || !item.sha256 || proof.sha256 !== item.sha256
        || !Number.isSafeInteger(proof.bytes) || proof.bytes <= 0
        || typeof item.sourceSha256 !== "string" || !/^[a-f0-9]{64}$/.test(item.sourceSha256)
        || proof.sourceSha256 !== item.sourceSha256 || typeof proof.certificateSha256 !== "string"
        || !/^[a-f0-9]{64}$/.test(proof.certificateSha256)) throw Error("签名证据不完整");
    }
    return { platform: platforms[item.target], state: status[item.state],
      action: item.action.slice(0, 32), reason: item.reason.slice(0, 240), hash: item.sha256,
      signer: item.state === "signed" ? item.signature?.certificateSha256 : undefined };
  });
}
export function appBrief(action: keyof typeof actions, chosen: Platform[], description: string) {
  const target = chosen.map((id) => platforms[id]).join("、");
  const steps = {
    create: "先检查工作区，在新目录创建可导出工程。手机双端优先 Expo，原生鸿蒙用 ArkTS / ArkUI；桌面优先 Tauri。按需适配原生功能。",
    inspect: "只读识别已有仓库、技术栈与依赖，列出各端兼容性、可复用模块和阻塞。不要改写或执行仓库。",
    build: "检查现有工程并在已授权的隔离节点分别构建、测试，保留失败和缺环境证据。不要默认选择设备。",
    sample: "用 appkit 的 sample 在新目录创建离线巡检样例，分别验证拍照、拒绝授权、离线保存、重启和旧草稿兼容。",
  };
  return [
    `[应用开发 · ${actions[action]}] 目标：${target}。`, description.trim(),
    "加载 coding-suite 的 references/app-development.md，调用其 scripts/appkit 做分端识别并交付 JSON 记录。",
    steps[action], "不把网页或模拟器当真机结果；不自动安装 SDK、付费、上传源码、替我签名或上架。",
  ].filter(Boolean).join("\n");
}

export async function fileDigest(file: File) {
  const hash = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("");
}
