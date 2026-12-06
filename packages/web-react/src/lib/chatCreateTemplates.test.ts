import { describe, expect, it } from "vitest";
import { CHAT_CREATE_TEMPLATES, buildPluginAiPrompt } from "./chatCreateTemplates";

describe("chat creation templates use engine-specific ask channels", () => {
  it("skill 按引擎选择提问通道", () => {
    const template = CHAT_CREATE_TEMPLATES.skill;
    expect(template).toContain("AskUserQuestion");
    expect(template).toContain("request_user_input");
    expect(template).toContain("专用问答 UI");
    expect(template).toContain("```options");
    expect(template).toContain("一条回复最多 4 个 options 块");
    expect(template).toContain("同一条回复里的多块会聚合成一次提交");
  });
});

describe("agent chat creation template (P1-2 consumer-friendly)", () => {
  it("使用面向普通用户的自然语言引导创建专家，不含内部工程黑话", () => {
    const template = CHAT_CREATE_TEMPLATES.agent;
    expect(template).toContain("专属专家");
    expect(template).toContain("专家方案确认单");
    expect(template).toContain("新建私用专家");
    expect(template).toContain("发布专家到社区");
    for (const jargon of [
      "CCB",
      "AskUserQuestion",
      "Codex",
      "request_user_input",
      "Cursor",
      "```options",
      "oc-market",
      "slug",
      "persona",
      "智能体",
    ]) {
      expect(template).not.toContain(jargon);
    }
  });
});

describe("connector chat creation template & buildPluginAiPrompt", () => {
  it("CHAT_CREATE_TEMPLATES.connector 引导 Agent 区分 Remote MCP 探活挂载与蓝图发布，不含过时路径或引擎黑话", () => {
    const template = CHAT_CREATE_TEMPLATES.connector;
    expect(template).toContain("oc-plugin mcp probe");
    expect(template).toContain("oc-plugin mcp add");
    expect(template).toContain("插件 → 添加插件 → 粘贴 MCP 地址或配置");
    expect(template).toContain("oc-market plugin examples");
    expect(template).toContain("plugin-blueprint-v1");
    expect(template).toContain("oc-market plugin prepare");
    expect(template).toContain("publishCommand");

    for (const outdated of [
      "CCB",
      "Codex",
      "Cursor",
      "AskUserQuestion",
      "request_user_input",
      "```options",
      "插件与技能 → 插件",
      "市场 → 发现",
      "市场 → 发布",
      "--security-decision-file",
      "packages/commercial/src/connectors",
    ]) {
      expect(template).not.toContain(outdated);
    }
  });

  it("buildPluginAiPrompt(connect / publish) 嵌入用户想法并保持安全护栏", () => {
    const connectPrompt = buildPluginAiPrompt("connect", "帮我接入 Linear 工单工具");
    expect(connectPrompt).toContain("我的需求：帮我接入 Linear 工单工具");
    expect(connectPrompt).toContain("oc-plugin mcp probe");
    expect(connectPrompt).toContain("绝对不要在对话中向我索要密钥");

    const publishPrompt = buildPluginAiPrompt("publish", "封装气象局天气 API https://api.weather.example/docs");
    expect(publishPrompt).toContain("我想发布的插件：封装气象局天气 API https://api.weather.example/docs");
    expect(publishPrompt).toContain("oc-market plugin examples");
    expect(publishPrompt).toContain("plugin-blueprint-v1");
    expect(publishPrompt).toContain("oc-market plugin prepare");
    expect(publishPrompt).toContain("白话发布确认单");
    expect(publishPrompt).toContain("publishCommand");
    expect(publishPrompt).toContain("插件 → 添加插件 → 高级管理与发布记录");
  });
});
