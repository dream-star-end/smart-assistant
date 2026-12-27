import type { AppBinding, ChatPlatform } from "../../lib/api/chatApps";

export const apps = {
  wechat: {
    name: "微信",
    reply: "等待时，微信可显示“正在输入”。回复写好后一次发出。",
    intro: "在微信 ClawBot 里私聊从简",
    scan: true,
    href: "",
    guide: "在微信「我 → 设置 → 插件」中启用微信 ClawBot。",
  },
  qq: {
    name: "QQ",
    reply: "私聊时，长回复会在同一条 QQ 消息里逐步显示。",
    intro: "把助手添加为 QQ 机器人",
    scan: true,
    href: "https://q.qq.com/",
    guide: "在 QQ 开放平台创建机器人，启用单聊并将自己添加为体验成员。",
  },
  wecom: {
    name: "企业微信",
    reply: "长回复会在同一条消息里逐步显示。",
    intro: "接入企业微信智能机器人",
    scan: false,
    href: "https://work.weixin.qq.com/",
    guide:
      "创建智能机器人，选择「API 模式 → 长连接」，复制机器人 ID 和长连接专用密钥。请勿使用已有告警机器人。",
  },
  feishu: {
    name: "飞书",
    reply: "长回复会在同一张飞书卡片里逐步显示。",
    intro: "创建或关联飞书应用",
    scan: true,
    href: "https://open.feishu.cn/app",
    guide: "在飞书开放平台开启机器人能力和长连接，订阅接收消息事件，开通收发消息权限后发布。",
  },
  dingtalk: {
    name: "钉钉",
    reply: "使用钉钉 8.5.10 或更高版本并为机器人开通 AI 卡片权限后，长回复会在同一张卡片里逐步显示。",
    intro: "使用钉钉应用机器人",
    scan: false,
    href: "https://open-dev.dingtalk.com/",
    guide:
      "创建企业内部应用，添加机器人并选择 Stream 模式，发布到可用范围。没有开发权限时请联系组织管理员。",
  },
};
export const sections: [string, ChatPlatform[]][] = [
  ["个人使用", ["wechat", "qq"]],
  ["团队协作", ["wecom", "feishu", "dingtalk"]],
];
export const status = (r: AppBinding) =>
  r.state === "failed"
    ? "授权异常"
    : r.state === "paused"
      ? "已暂停"
      : r.state === "retrying"
        ? "正在重连"
        : !r.verified
          ? "待配对"
          : r.state === "online"
            ? "已连接"
            : "连接中";
