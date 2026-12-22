import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import type { CronJob, PublicModel } from "../../lib/types";
import { ToastProvider, TooltipProvider } from "../ui";
import {
  CRON_ORIGIN_MODEL_CONFLICT_REASON,
  CronPanel,
  isValidWebchatOriginSessionKey,
} from "./CronPanel";

const auth = createMemoryAuthSession(() => {}, "tok");

const SAMPLE_MODELS: PublicModel[] = [
  { id: "glm-5.3", display_name: "GLM-5.3", engine: "ccb", supports_vision: true },
  { id: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", engine: "codex", supports_vision: true },
  // Master-route-required engines should be excluded from isolated background cron options
  { id: "antigravity-gemini-4-neon", display_name: "Gemini 4 Neon", engine: "antigravity" },
];

function mountPanel(props?: {
  currentSessionKey?: string | null;
  models?: ReadonlyArray<PublicModel>;
}) {
  vi.spyOn(api, "listCronChannels").mockResolvedValue([
    { value: "webchat", available: true },
    { value: "local", available: true },
  ]);
  return render(
    <ToastProvider>
      <TooltipProvider>
        <CronPanel
          auth={auth}
          currentSessionKey={props?.currentSessionKey}
          models={props?.models ?? SAMPLE_MODELS}
        />
      </TooltipProvider>
    </ToastProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("CronPanel origin-session UI & model/effort policy alignment", () => {
  test("isValidWebchatOriginSessionKey accepts only live webchat DM keys", () => {
    expect(isValidWebchatOriginSessionKey("agent:main:webchat:dm:sess-123")).toBe(true);
    expect(isValidWebchatOriginSessionKey("agent:coder:webchat:dm:wsess-abcdef0123456789")).toBe(true);
    expect(isValidWebchatOriginSessionKey("agent:main:cron:dm:remind-1:abc")).toBe(false);
    expect(isValidWebchatOriginSessionKey("agent:main:wechat:dm:wx-1")).toBe(false);
    expect(isValidWebchatOriginSessionKey("sess-123")).toBe(false);
    expect(isValidWebchatOriginSessionKey(null)).toBe(false);
  });

  test("disables origin-session option when no active webchat DM session exists", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([]);
    mountPanel({ currentSessionKey: null });

    fireEvent.click(await screen.findByRole("button", { name: "创建第一个定时任务" }));
    const advDetails = (await screen.findByTestId("cron-advanced-details")) as HTMLDetailsElement;
    expect(advDetails.open).toBe(false);
    expect(advDetails).toHaveTextContent("高级执行选项 ▾");

    const resumeSelect = await screen.findByTestId("cron-resume-mode-select");
    fireEvent.click(resumeSelect);

    const isolatedOpt = document.querySelector('[role="option"][data-value="isolated"]');
    expect(isolatedOpt).toHaveTextContent("独立后台运行（推荐）");
    expect(isolatedOpt?.textContent).not.toContain("isolated");

    const originOpt = document.querySelector('[role="option"][data-value="origin-session"]');
    expect(originOpt).not.toBeNull();
    expect(originOpt).toHaveTextContent("在当前对话里继续执行");
    expect(originOpt?.textContent).not.toContain("origin-session");
    expect(originOpt).toHaveAttribute("aria-disabled", "true");
  });

  test("enables origin-session when active webchat DM session exists, clears/disables model & effort, and submits resume + sourceSessionKey", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([]);
    const createCron = vi.spyOn(api, "createCron").mockResolvedValue({
      ok: true,
      job: {
        id: "origin-1",
        schedule: "0 9 * * *",
        prompt: "带着当前上下文继续推进报告",
        resume: "origin-session",
        enabled: true,
        oneshot: false,
      },
    });
    const sessionKey = "agent:main:webchat:dm:web-active-session-9";
    mountPanel({ currentSessionKey: sessionKey });

    fireEvent.click(await screen.findByRole("button", { name: "创建第一个定时任务" }));

    // First select model + effort in isolated mode
    const modelSelect = await screen.findByTestId("cron-model-select");
    fireEvent.click(modelSelect);
    // Antigravity is filtered out per cronModelPolicy
    expect(document.querySelector('[role="option"][data-value="antigravity-gemini-4-neon"]')).toBeNull();
    fireEvent.click(document.querySelector('[role="option"][data-value="glm-5.3"]')!);
    expect(modelSelect).toHaveAttribute("data-value", "glm-5.3");

    const effortSelect = screen.getByTestId("cron-effort-select");
    expect(effortSelect).toHaveAccessibleName("思考深度");
    fireEvent.click(effortSelect);
    const effortLabels = Array.from(document.querySelectorAll('[role="option"]')).map((el) =>
      el.textContent?.trim(),
    );
    expect(effortLabels).toEqual(["跟随默认", "轻快", "标准", "深度", "极致"]);
    fireEvent.click(document.querySelector('[role="option"][data-value="high"]')!);
    expect(effortSelect).toHaveAttribute("data-value", "high");

    // Switch to origin-session -> model & effort auto-cleared and disabled, reason hint rendered
    const resumeSelect = screen.getByTestId("cron-resume-mode-select");
    fireEvent.click(resumeSelect);
    fireEvent.click(document.querySelector('[role="option"][data-value="origin-session"]')!);

    expect(modelSelect).toBeDisabled();
    expect(effortSelect).toBeDisabled();
    expect(modelSelect).toHaveAttribute("data-value", "");
    expect(effortSelect).toHaveAttribute("data-value", "");
    expect(screen.getByTestId("cron-origin-model-disabled-hint")).toHaveTextContent(
      CRON_ORIGIN_MODEL_CONFLICT_REASON,
    );

    // Fill prompt and submit
    fireEvent.change(screen.getByPlaceholderText(/到点要专家做什么/), {
      target: { value: "带着当前上下文继续推进报告" },
    });
    fireEvent.click(screen.getByRole("button", { name: "创建任务" }));

    await waitFor(() => expect(createCron).toHaveBeenCalledTimes(1));
    const body = createCron.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(body).toMatchObject({
      resume: "origin-session",
      sourceSessionKey: sessionKey,
      originSessionKey: sessionKey,
      prompt: "带着当前上下文继续推进报告",
    });
    expect(body.model).toBeUndefined();
    expect(body.effort).toBeUndefined();
  });

  test("editing an existing job supports switching between origin-session and isolated", async () => {
    const existingOrigin: CronJob & { sourceSessionKey?: string } = {
      id: "job-origin",
      label: "续跑任务",
      schedule: "0 9 * * *",
      prompt: "继续检查构建",
      deliver: "webchat",
      enabled: true,
      oneshot: false,
      resume: "origin-session",
      sourceSessionKey: "agent:main:webchat:dm:sess-orig",
    };
    vi.spyOn(api, "listCron").mockResolvedValue([existingOrigin]);
    const updateCron = vi.spyOn(api, "updateCron").mockResolvedValue({ ok: true });

    mountPanel({ currentSessionKey: "agent:main:webchat:dm:sess-orig" });

    fireEvent.click(await screen.findByRole("button", { name: "编辑「续跑任务」" }));
    const resumeSelect = await screen.findByTestId("cron-resume-mode-select");
    expect(resumeSelect).toHaveAttribute("data-value", "origin-session");
    expect(screen.getByTestId("cron-model-select")).toBeDisabled();

    // Switch back to isolated and set explicit model
    fireEvent.click(resumeSelect);
    fireEvent.click(document.querySelector('[role="option"][data-value="isolated"]')!);

    const modelSelect = screen.getByTestId("cron-model-select");
    expect(modelSelect).not.toBeDisabled();
    fireEvent.click(modelSelect);
    fireEvent.click(document.querySelector('[role="option"][data-value="gpt-6.2-sol"]')!);

    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
    await waitFor(() => expect(updateCron).toHaveBeenCalledTimes(1));
    expect(updateCron).toHaveBeenCalledWith(
      auth,
      "job-origin",
      expect.objectContaining({
        resume: "isolated",
        model: "gpt-6.2-sol",
      }),
    );
  });
});
