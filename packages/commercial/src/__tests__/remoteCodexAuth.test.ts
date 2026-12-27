// remoteCodexAuth.test.ts — v1.0.72 client-side path validation 单测。
//
// 覆盖:
//   1. putRemoteCodexContainerAuth: 非数字 containerId → 抛 (远端 PUT 不发出)
//   2. putRemoteCodexContainerAuth: 数字 containerId → putFile 被以正确 path/mode/uid/gid 调用
//   3. deleteRemoteCodexContainerAuth: 非数字 containerId → silent noop (与本地 remove 一致)
//   4. deleteRemoteCodexContainerAuth: 数字 containerId → deleteFile 被以正确 path 调用
//
// 显式将 node-agent 文件端口注入下层，保留 guard 与真实 RPC 拒绝测试。
// 另外验证上层绑定只使用本次取得的 host，成功/失败均清理临时材料。

import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  putRemoteCodexContainerAuth as putAuth,
  deleteRemoteCodexContainerAuth as removeAuth,
} from "../codex-auth/remoteCodexAuth.js";
import { type NodeAgentTarget, putFile, deleteFile } from "../compute-pool/nodeAgentClient.js";
import { bindCodexContainerFiles } from "../compute-pool/codexContainerFiles.js";
import { DEFAULT_V3_CODEX_CONTAINER_DIR } from "../codex-auth/constants.js";

function putRemoteCodexContainerAuth(target: NodeAgentTarget, id: string, token: string, at: string) {
  return putAuth(target, id, token, at, putFile);
}
function deleteRemoteCodexContainerAuth(target: NodeAgentTarget, id: string) {
  return removeAuth(target, id, deleteFile);
}

// 一个明显无效的 target;只要 path validation 不通过就根本走不到 rpcCall。
const fakeTarget = {
  url: "https://invalid.example:1",
  spiffe: "spiffe://test/node/00000000-0000-0000-0000-000000000000",
  psk: Buffer.alloc(32),
  caPem: "",
  certPem: "",
  keyPem: "",
  fingerprintSha256Hex: "00",
} as unknown as NodeAgentTarget;

describe("remoteCodexAuth — containerId 输入校验 (client 第一道防线)", () => {
  it("putRemoteCodexContainerAuth: 含 .. 的 containerId → 抛 invalid", async () => {
    await assert.rejects(
      () =>
        putRemoteCodexContainerAuth(
          fakeTarget,
          "../etc/passwd",
          "tok",
          "2026-01-01T00:00:00Z",
        ),
      /invalid containerId/,
    );
  });

  it("putRemoteCodexContainerAuth: 含斜杠的 containerId → 抛 invalid", async () => {
    await assert.rejects(
      () =>
        putRemoteCodexContainerAuth(
          fakeTarget,
          "1/2",
          "tok",
          "2026-01-01T00:00:00Z",
        ),
      /invalid containerId/,
    );
  });

  it("putRemoteCodexContainerAuth: 空字符串 containerId → 抛 invalid", async () => {
    await assert.rejects(
      () =>
        putRemoteCodexContainerAuth(fakeTarget, "", "tok", "2026-01-01T00:00:00Z"),
      /invalid containerId/,
    );
  });

  it("deleteRemoteCodexContainerAuth: 非数字 containerId → silent noop(不抛且不发 RPC)", async () => {
    // 与本地 removeCodexContainerAuthDir 同语义:silently noop。
    // fakeTarget 指向 https://invalid.example:1 —— 只要真发出 RPC 必然连接失败抛错,
    // 所以"resolve 且返回 undefined"同时锁住两件事:① 不抛 ② 根本没走到网络。
    assert.equal(await deleteRemoteCodexContainerAuth(fakeTarget, "../bad"), undefined);
    assert.equal(await deleteRemoteCodexContainerAuth(fakeTarget, ""), undefined);
  });

  it("deleteRemoteCodexContainerAuth: 数字 containerId → 放行到 RPC(反证 noop 由 guard 造成)", async () => {
    // 没有这条,上一条的"不抛"可能只是因为函数整体是空实现 —— 无法区分
    // "guard 挡住了" 和 "根本没实现删除"。合法 id 必须真的走到 deleteFile,
    // 于是被这个不可达 target 打成连接错误。
    await assert.rejects(
      () => deleteRemoteCodexContainerAuth(fakeTarget, "12345"),
      (err: Error) => {
        assert.ok(
          !/invalid containerId/.test(err.message),
          `合法 id 不该被 guard 拦:${err.message}`,
        );
        return true;
      },
    );
  });
});

describe("remote container file ownership", () => {
  for (const rejectWrite of [false, true]) {
    it(`binds a fresh serviceable host and clears temporary buffers: failure=${rejectWrite}`, async () => {
      const targets: NodeAgentTarget[] = [];
      const writes: Buffer[] = [];
      const failure = new Error("simulated file service unavailable");
      const path = `${DEFAULT_V3_CODEX_CONTAINER_DIR}/7/auth.json`;
      const io = bindCodexContainerFiles({
        async resolve(id) {
          if (id !== "selected") throw new Error("unserviceable");
          const target = { ...fakeTarget, psk: Buffer.alloc(32, 7) };
          targets.push(target);
          return target;
        },
        async put(target, name, body, mode, uid, gid) {
          assert.equal(target, targets[0]);
          assert.equal(name, path);
          assert.deepEqual([mode, uid, gid], [0o400, 1000, 1000]);
          assert.ok(body.length > 0 && body.some(byte => byte !== 0));
          writes.push(body);
          if (rejectWrite) throw failure;
        },
        async remove(target, name) {
          assert.equal(target, targets[1]);
          assert.equal(name, path);
          throw failure;
        },
      });
      const write = io.putRemoteCodexAuthViaServiceableHost("selected", "7", "fixture", "2026-01-01T00:00:00Z");
      if (rejectWrite) await assert.rejects(write, err => err === failure);
      else await write;
      assert.equal(writes.length, 1);
      assert.ok(writes[0].every(byte => byte === 0));
      assert.deepEqual(targets[0].psk, Buffer.alloc(32));
      await assert.rejects(io.deleteRemoteCodexAuthViaServiceableHost("selected", "7"), err => err === failure);
      assert.deepEqual(targets[1].psk, Buffer.alloc(32));
      await assert.rejects(io.deleteRemoteCodexAuthViaServiceableHost("denied", "7"), /unserviceable/);
      assert.equal(targets.length, 2);
      assert.notEqual(targets[0], targets[1]);
      await assert.rejects(io.putRemoteCodexAuthViaServiceableHost("selected", "../bad", "fixture", ""), /invalid containerId/);
      assert.deepEqual(targets[2].psk, Buffer.alloc(32));
      assert.equal(writes.length, 1);
    });
  }
});
