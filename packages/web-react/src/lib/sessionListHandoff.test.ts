import { afterEach, expect, test, vi } from "vitest";
import { api } from "./api";
import { createMemoryAuthSession } from "./authSession";
import { captureIdentityAttempt, resolveIdentity, revokeResolvedIdentity } from "./resolvedIdentity";
import { createSessionListHandoff } from "./sessionListHandoff";

function setup() {
  const auth = createMemoryAuthSession(() => {}, "initial");
  const identity = resolveIdentity(captureIdentityAttempt(auth, "initial"), "a");
  const list = vi.spyOn(api, "listSessions").mockResolvedValue([]);
  return { auth, identity, list, handoff: createSessionListHandoff(auth, identity) };
}

afterEach(() => { vi.restoreAllMocks(); });

test("only a suspended workspace starts the read and hands it over once", async () => {
  const { auth, list, handoff } = setup();
  expect(list).not.toHaveBeenCalled();
  handoff.start();
  handoff.start();
  const shared = handoff.take(auth, "a")!;
  expect(shared.request).toBe(list.mock.results[0]!.value);
  expect(await shared.request).toEqual([]);
  expect(shared.current()).toBe(true);
  handoff.start();
  expect(handoff.take(auth, "a")).toBeUndefined();
  expect(list).toHaveBeenCalledTimes(1);
});

test("a rejected warmup or an old snapshot leaves the regular initial fetch in charge", async () => {
  const { auth, list, handoff, identity } = setup();
  list.mockRejectedValueOnce(new Error("offline"));
  handoff.start();
  await Promise.resolve();
  expect(handoff.take(auth, "a")).toBeUndefined();
  const next = createSessionListHandoff(auth, identity);
  const clock = vi.spyOn(performance, "now").mockReturnValue(1);
  next.start();
  await Promise.resolve();
  clock.mockReturnValue(5000);
  expect(next.take(auth, "a")).toBeUndefined();
});

test("a switch before launch, before claim or while waiting cannot reuse the list", async () => {
  const { auth, identity, list, handoff } = setup();
  const other = createSessionListHandoff(auth, identity);
  other.start();
  expect(other.take(auth, "b")).toBeUndefined();
  handoff.start();
  const read = handoff.take(auth, "a")!;
  auth.commitToken(0, "next");
  await read.request;
  expect(read.current()).toBe(false);
  revokeResolvedIdentity(identity);
  createSessionListHandoff(auth, identity).start();
  expect(list).toHaveBeenCalledTimes(2);
});
