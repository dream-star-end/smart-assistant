import type { AppBinding, ChatPlatform } from "../../lib/api/chatApps";

export const apps = {
  wechat: {
    permission: "需先启用 ClawBot 并完成本人授权。微信只显示输入提示，回复完成后一次发出。",
    name: "微信",
    reply: "等待时，微信可显示“正在输入”；较久时可能收到进度提示。回复写好后一次发出。",
    media: "私聊可发图片、文件、语音和视频。",
    mediaTip: "微信不支持直接播放的音频会作为文件发回。",
    intro: "在微信 ClawBot 里私聊从简",
    scan: true,
    href: "",
    guide: "在微信「我 → 设置 → 插件」中启用微信 ClawBot。",
  },
  qq: {
    permission: "需有单聊收发权限。主动提醒另需平台授权；多份文件可能分批领取。",
    name: "QQ",
    reply: "私聊时，长回复会在同一条 QQ 消息里逐步显示。",
    media: "私聊可发图片、文件、语音和视频。多份文件可能通过限时入口领取。",
    mediaTip: "QQ 限制每条消息的回复次数。如领取入口已过期，请回到网页会话查看。",
    intro: "把助手添加为 QQ 机器人",
    scan: true,
    href: "https://q.qq.com/",
    guide: "在 QQ 开放平台创建机器人，启用单聊并将自己添加为体验成员。",
  },
  wecom: {
    permission: "请选择长连接模式。群聊需 @ 机器人；语音只接收转写文字。",
    name: "企业微信",
    reply: "长回复会在同一条消息里逐步显示。",
    media: "私聊可发图片、文件和视频，语音只接收转写文字。群聊请 @ 机器人发图文或引用消息。",
    mediaTip: "发回时，图片和视频各限 10 MB，语音限 2 MB。超过这些限制时尝试按文件发送，单个文件上限 20 MB。",
    intro: "接入企业微信智能机器人",
    scan: false,
    href: "https://work.weixin.qq.com/",
    guide:
      "创建智能机器人，选择「API 模式 → 长连接」，复制机器人 ID 和长连接专用密钥。请勿使用已有告警机器人。",
  },
  feishu: {
    permission: "请开通消息收发、获取与上传图片或文件资源权限。读取引用还需对应会话的消息读取权限。",
    name: "飞书",
    reply: "长回复会在同一张飞书卡片里逐步显示。",
    media: "可发图片、文件、语音和视频。机器人需开通「获取与上传图片或文件资源」权限。",
    mediaTip: "飞书发回的单个文件最多 30 MB。读取引用内容还需要对应会话的消息读取权限。",
    intro: "创建或关联飞书应用",
    scan: true,
    href: "https://open.feishu.cn/app",
    guide: "在飞书开放平台开启机器人能力和长连接，订阅接收消息事件，开通收发消息权限后发布。",
  },
  dingtalk: {
    permission: "请开通企业内机器人发消息权限和企业 API 基本权限。逐步显示长回复还需要 AI 卡片权限和钉钉 8.5.10 或更高版本。",
    name: "钉钉",
    reply: "使用钉钉 8.5.10 或更高版本并为机器人开通 AI 卡片权限后，长回复会在同一张卡片里逐步显示。",
    media: "私聊可发图片、文件、语音和视频。群聊请 @ 机器人发文字或图片。",
    mediaTip: "请开通企业内机器人发消息权限和企业 API 基本权限。发回的文件和视频各限 20 MB，语音限 2 MB。",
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
