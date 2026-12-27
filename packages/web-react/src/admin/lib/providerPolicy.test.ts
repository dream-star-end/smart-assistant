import { expect, test } from "vitest";
import { accountCredentials, accountProviderPolicy, emailDeliveryPolicy } from "./providerPolicy";

test("OAuth accounts and unknown legacy rows cannot inherit direct or Sand-only fields", () => {
  for (const provider of ["claude", "codex", "unknown", "CURSOR", "constructor"]) {
    const policy = accountProviderPolicy(provider);
    expect(policy).toEqual({ login: "authorization-code", quota: "upstream", requiresEgress: true });
    expect(accountCredentials(policy, "session", true)).toMatchObject({
      supportsSand: false, isCursorSession: false, label: "oauth_token (必填)", showRefreshFields: true,
    });
  }
  expect(accountProviderPolicy("grok")).toEqual({ login: "device-code", quota: "weekly-credits", requiresEgress: true });
});

test("an active stub warns but does not disable; disabling the worker takes precedence", () => {
  expect(emailDeliveryPolicy({ enabled: true, provider: "stub" })).toMatchObject({
    warning: true, disabled: false, hint: expect.stringContaining("只打日志"),
  });
  for (const provider of ["resend", "stub"]) {
    expect(emailDeliveryPolicy({ enabled: false, provider })).toMatchObject({
      warning: true, disabled: true, hint: expect.stringContaining("worker 已禁用"),
    });
  }
  expect(emailDeliveryPolicy({ enabled: true, provider: "resend" })).toMatchObject({
    warning: false, disabled: false, hint: expect.stringContaining("provider=resend"),
  });
});
