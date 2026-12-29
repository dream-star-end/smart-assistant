import { renderHook, act } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useUnsavedChangesGuard } from "./useUnsavedChangesGuard";

describe("useUnsavedChangesGuard", () => {
  it("proceeds immediately without confirmation when not dirty", async () => {
    const confirm = vi.fn().mockResolvedValue(true);
    const proceed = vi.fn();
    const { result } = renderHook(() => useUnsavedChangesGuard(false, confirm));

    let allowed = false;
    await act(async () => {
      allowed = await result.current(proceed);
    });

    expect(allowed).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(proceed).toHaveBeenCalledTimes(1);
  });

  it("prompts confirmation and blocks proceed when user cancels", async () => {
    const confirm = vi.fn().mockResolvedValue(false);
    const proceed = vi.fn();
    const { result } = renderHook(() =>
      useUnsavedChangesGuard(true, confirm, { title: "放弃草稿？" }),
    );

    let allowed = true;
    await act(async () => {
      allowed = await result.current(proceed);
    });

    expect(allowed).toBe(false);
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: "放弃草稿？", danger: true }),
    );
    expect(proceed).not.toHaveBeenCalled();
  });

  it("proceeds when user confirms discarding unsaved changes", async () => {
    const confirm = vi.fn().mockResolvedValue(true);
    const proceed = vi.fn();
    const { result } = renderHook(() => useUnsavedChangesGuard(true, confirm));

    let allowed = false;
    await act(async () => {
      allowed = await result.current(proceed);
    });

    expect(allowed).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(proceed).toHaveBeenCalledTimes(1);
  });
});
