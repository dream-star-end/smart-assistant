import { describe, expect, it } from "vitest";
import { isTechnicalErrorText, userFacingError } from "./userErrorView";

describe("错误展示与诊断分离", () => {
  const fallback = "无法加载记录";
  it.each([
    "AssertionError", "Failed to fetch（追踪号 req-demo）", "请求失败 (502)", "请求失败 HTTP 503",
    "上游模型网关返回 429 Too Many Requests，请稍后重试", "任务出错：SESSION_COMPACT_IN_PROGRESS",
    "暂时不可用：connect ECONNREFUSED", "解析失败：SyntaxError: Unexpected token '<'",
    '保存失败：{"message":"内容"}', "未找到 /home/agent/test", "访问失败：https://example.invalid",
    "同步失败：invalid credentials", "连接异常：not found", "请求失败 Bearer example", "记录失败：token=example", "登录异常 <html>页面</html>",
    "加载失败\n at handler (bundle.js:20:4)", "请求失败 [object Object]", "处理失败：requestId=example",
    "生成失败：CUDA out of memory on worker gpu-h3-02", "已成功，但发生异常：EPIPE", "x".repeat(800) + "错误",
  ])("原文不当作正文：%s", (raw) => {
    const error = new Error(raw);
    expect(userFacingError(error, fallback)).toBe(fallback);
    expect(userFacingError(raw, fallback)).toBe(fallback);
    expect(error.message).toBe(raw);
  });
  it("保留业务含义、数字、文件类型和普通英文人工备注，追踪号不进正文", () => {
    expect(userFacingError("当天额度已用完，明天 08:00:00 恢复", fallback)).toBe("当天额度已用完，明天 08:00:00 恢复");
    expect(userFacingError("仅支持 PNG、JPEG，文件不能超过 25 MB（追踪号 req-a）", fallback)).toBe("仅支持 PNG、JPEG，文件不能超过 25 MB");
    expect(userFacingError("API 密钥已过期，请更新后重试", fallback)).toBe("API 密钥已过期，请更新后重试");
    expect(isTechnicalErrorText("Waiting for client approval")).toBe(false);
  });
  it("未知错误和结构化错误同等检查，不传递异常的原始对象", () => {
    const userError = { code: "expired", message: "链接已过期", actions: [] };
    const e = { message: "加载失败：HTTP 500", body: { userError } };
    expect(userFacingError(e, fallback)).toBe(userError.message);
    expect(userFacingError({ userError: { ...userError, message: "错误：EACCES" } }, fallback)).toBe(fallback);
    expect(userFacingError({ message: { detail: "未知" } }, fallback)).toBe(fallback);
  });
});
