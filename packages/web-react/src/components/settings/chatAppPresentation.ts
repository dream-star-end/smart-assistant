import type { AppBinding, ChatPlatform } from "../../lib/api/chatApps";

export const apps = {
  wechat: {
    permission: "需启用微信 ClawBot 并完成本人授权。",
    name: "微信",
    reply: "支持“正在输入”提示，回复完成后一次发出。",
    media: "支持图片、文件、语音和视频。",
    mediaTip: "不支持直接播放的音频按文件发回。",
    intro: "在微信 ClawBot 里私聊从简",
    scan: true,
    href: "",
    guide: "在微信「我 → 设置 → 插件」启用 ClawBot。",
  },
  qq: {
    permission: "需单聊收发权限；主动提醒另需平台授权。",
    name: "QQ",
    reply: "私聊长回复在同一条 QQ 消息内逐步输出。",
    media: "支持图片、文件、语音和视频；多份文件可经限时入口领取。",
    mediaTip: "领取入口过期后可在网页原会话查看。",
    intro: "把助手添加为 QQ 机器人",
    scan: true,
    href: "https://q.qq.com/",
    guide: "在 QQ 开放平台创建机器人，启用单聊并添加自己为体验成员。",
  },
  wecom: {
    permission: "请用长连接模式；群聊需 @ 机器人，语音只接收转写文字。",
    name: "企业微信",
    reply: "长回复在同一条消息内逐步输出。",
    media: "支持图片、文件和视频，语音只接收转写文字；群聊请 @ 机器人。",
    mediaTip: "图片/视频限 10 MB，语音 2 MB，单个文件上限 20 MB。",
    intro: "接入企业微信智能机器人",
    scan: false,
    href: "https://work.weixin.qq.com/",
    guide: "创建智能机器人 → API 模式 → 长连接，复制 Bot ID 与专用密钥（勿复用告警机器人）。",
  },
  feishu: {
    permission: "请开通消息收发及获取与上传图片或文件资源权限。",
    name: "飞书",
    reply: "长回复在同一张飞书卡片内逐步输出。",
    media: "支持图片、文件、语音和视频（需开通获取与上传图片或文件资源权限）。",
    mediaTip: "单文件限 30 MB；读取引用需对应会话的消息读取权限。",
    intro: "创建或关联飞书应用",
    scan: true,
    href: "https://open.feishu.cn/app",
    guide: "在飞书开放平台开启机器人与长连接，订阅接收消息事件并发布。",
  },
  dingtalk: {
    permission: "请开通机器人发消息和企业 API 基本权限；逐步输出另需 AI 卡片权限。",
    name: "钉钉",
    reply: "钉钉 8.5.10+ 且开通 AI 卡片权限时，长回复在卡片内逐步输出。",
    media: "支持图片、文件、语音和视频；群聊请 @ 机器人发文字或图片。",
    mediaTip: "需开通企业 API 基本权限；文件/视频限 20 MB，语音 2 MB。",
    intro: "使用钉钉应用机器人",
    scan: false,
    href: "https://open-dev.dingtalk.com/",
    guide: "创建企业内部应用并启用 Stream 机器人，发布到可用范围。",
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
export const statusTone = (r: AppBinding): "done" | "failed" | "attention" | "idle" =>
  r.state === "failed"
    ? "failed"
    : r.state === "paused"
      ? "idle"
      : r.verified && r.state === "online"
        ? "done"
        : "attention";
