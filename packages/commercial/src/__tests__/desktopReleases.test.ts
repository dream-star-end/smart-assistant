import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, test } from "node:test";
import {
  buildDesktopReleaseManifest,
  handleDesktopReleasesLatest,
  handleDesktopReleasesLatestYml,
  renderElectronUpdaterLatestYml,
} from "../http/desktopReleases.js";
import type { CommercialHttpDeps, RequestContext } from "../http/handlers.js";
import { HttpError } from "../http/util.js";
import { commercialDesktopReleaseSettings, createDesktopReleaseSettings, personalDesktopReleaseSettings } from "../configRegistry/desktopReleaseSettings.js";
import { rootLogger } from "../logging/logger.js";

function makeCtx(): RequestContext {
  return {
    requestId: "rel-test",
    clientIp: "127.0.0.1",
    authBoundIp: "127.0.0.1",
    userAgent: "test",
    log: rootLogger.child({ subsys: "test" }),
  };
}

function makeDeps(rateCount = 1): CommercialHttpDeps {
  return {
    jwtSecret: "test-secret",
    mailer: { send: async () => {} },
    redis: {
      async incr() {
        return rateCount;
      },
      async expire() {
        return 1;
      },
    },
  } as CommercialHttpDeps;
}

function makeRes() {
  const headers = new Map<string, string | string[]>();
  let statusCode = 0;
  let body = "";
  const res = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code: number) {
      statusCode = code;
    },
    setHeader(k: string, v: string | string[]) {
      headers.set(k.toLowerCase(), v);
    },
    getHeader(k: string) {
      return headers.get(k.toLowerCase());
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          headers.set(k.toLowerCase(), v);
        }
      }
      return res;
    },
    end(chunk?: string | Buffer) {
      if (chunk) body += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
    },
  } as unknown as ServerResponse;
  return {
    res,
    getStatus: () => statusCode,
    getHeader: (k: string) => headers.get(k.toLowerCase()),
    getBody: () => body,
  };
}

describe("desktopReleases (OCV5-1274)", () => {
  test("selfhost JSON + yml only expose this site's verified tag for Win and both Macs", async () => {
    const host = "personal.example.org";
    const tag = "desktop-v0.5.4-personal-3b4c25c3b559a494";
    const base = `https://github.com/dream-star-end/smart-assistant/releases/download/${tag}/`;
    const env = {
      OC_DESKTOP_RELEASE_VERSION: "0.5.4",
      OC_DESKTOP_RELEASE_PUBLIC: "1",
      OC_DESKTOP_WIN_DOWNLOAD_URL: `${base}Clarvy-Setup-0.5.4-x64.exe`,
      OC_DESKTOP_WIN_SHA256: "a".repeat(64),
      OC_DESKTOP_MAC_ARM64_URL: `${base}Clarvy-0.5.4-arm64.dmg`,
      OC_DESKTOP_MAC_ARM64_SHA256: "b".repeat(64),
      OC_DESKTOP_MAC_X64_URL: `${base}Clarvy-0.5.4-x64.dmg`,
      OC_DESKTOP_MAC_X64_SHA256: "c".repeat(64),
    };
    const deps = { ...makeDeps(), isSelfhostV5: true };
    const req = { headers: { host } } as IncomingMessage;
    const json = makeRes();
    await handleDesktopReleasesLatest(req, json.res, makeCtx(), deps, env);
    const manifest = JSON.parse(json.getBody()) as ReturnType<typeof buildDesktopReleaseManifest>;
    assert.equal(manifest.edition, "personal");
    assert.equal(manifest.installOrigin, `https://${host}`);
    assert.ok(manifest.releasePageUrl.endsWith(`/tag/${tag}`));
    assert.deepEqual(Object.values(manifest.platforms).map(asset => asset.url),
      [env.OC_DESKTOP_WIN_DOWNLOAD_URL, env.OC_DESKTOP_MAC_ARM64_URL, env.OC_DESKTOP_MAC_X64_URL]);
    const yml = makeRes();
    await handleDesktopReleasesLatestYml(req, yml.res, makeCtx(), deps, env);
    assert.ok(yml.getBody().includes(env.OC_DESKTOP_WIN_DOWNLOAD_URL));
    for (const badHost of ["", "new.example.org", "claudeai.chat", `user@${host}`, `${host}/other`]) {
      const bad = buildDesktopReleaseManifest(env, badHost);
      assert.equal(bad.configured, false);
      assert.equal(bad.releasePageUrl, "");
      assert.ok(Object.values(bad.platforms).every(asset => !asset.url && !asset.sha256));
      assert.equal(renderElectronUpdaterLatestYml(bad, env), null);
    }
    const prod = buildDesktopReleaseManifest(env);
    assert.equal(prod.edition, "commercial");
    assert.ok(Object.values(prod.platforms).every(asset => !asset.url));
    const mixed = buildDesktopReleaseManifest({
      ...env, OC_DESKTOP_WIN_DOWNLOAD_URL: env.OC_DESKTOP_WIN_DOWNLOAD_URL.replace(tag, "desktop-v0.5.4"),
      OC_DESKTOP_MAC_ARM64_SHA256: "", OC_DESKTOP_MAC_X64_URL: env.OC_DESKTOP_MAC_ARM64_URL,
    }, host);
    assert.ok(Object.values(mixed.platforms).every(asset => !asset.url));
    assert.equal(mixed.releasePageUrl, "");
  });

  test("personal Quick Tunnel and fixed IP serve the same pinned build without trusting arbitrary aliases", () => {
    const host = "192.0.2.12";
    const browser = "temporary-site.trycloudflare.com";
    const base = "https://github.com/dream-star-end/smart-assistant/releases/download/desktop-v0.5.4-personal-d3556c72ba876a61";
    const env = {
      OC_DESKTOP_PUBLIC_HOST: host, COMMERCIAL_BASE_URL: `https://${host}`,
      OC_DESKTOP_RELEASE_VERSION: "0.5.4",
      OC_DESKTOP_WIN_DOWNLOAD_URL: `${base}/Clarvy-Setup-0.5.4-x64.exe`,
      OC_DESKTOP_WIN_SHA256: "a".repeat(64),
    };
    const direct = buildDesktopReleaseManifest(env, host);
    const alias = buildDesktopReleaseManifest(env, browser);
    assert.equal(direct.configured, true);
    assert.equal(alias.installOrigin, env.COMMERCIAL_BASE_URL);
    assert.deepEqual(alias, { ...direct, downloadOrigin: `https://${browser}` });
    assert.equal(buildDesktopReleaseManifest(env, "rotated.trycloudflare.com").configured, true);
    for (const untrusted of ["example.org", "x.trycloudflare.com.invalid", "claudeai.chat", "192.0.2.13"]) {
      assert.equal(buildDesktopReleaseManifest(env, untrusted).configured, false);
    }
    assert.equal(buildDesktopReleaseManifest({ ...env, COMMERCIAL_BASE_URL: "https://192.0.2.13" }, browser).configured, false);
    assert.equal(buildDesktopReleaseManifest({ ...env, OC_DESKTOP_PUBLIC_HOST: "" }, browser).configured, false);
    assert.equal(buildDesktopReleaseManifest(env).configured, false);
  });

  test("unconfigured env returns configured=false with GitHub fallback page and latest.yml 404", async () => {
    const manifest = buildDesktopReleaseManifest({});
    assert.equal(manifest.version, "0.5.0");
    assert.equal(manifest.configured, false);
    assert.equal(manifest.releasePageUrl, "https://github.com/dream-star-end/smart-assistant/releases/latest");
    assert.equal(manifest.platforms["win32-x64"].url, null);
    assert.equal(manifest.platforms["win32-x64"].fileName, "Clarvy-Setup-0.5.0-x64.exe");
    assert.equal(renderElectronUpdaterLatestYml(manifest, {}), null);

    const r1 = makeRes();
    await handleDesktopReleasesLatest({} as IncomingMessage, r1.res, makeCtx(), makeDeps(), {});
    assert.equal(r1.getStatus(), 200);
    assert.equal(r1.getHeader("cache-control"), "public, max-age=120");

    const r2 = makeRes();
    await assert.rejects(
      () => handleDesktopReleasesLatestYml({} as IncomingMessage, r2.res, makeCtx(), makeDeps(), {}),
      (err: unknown) => err instanceof HttpError && err.status === 404,
    );
  });

  test("staged commercial installers and fallback stay on the official site for browser and legacy updaters", async () => {
    const base = "https://claudeai.chat/desktop-downloads/0.7.0/";
    const env = {
      OC_DESKTOP_RELEASE_VERSION: "0.7.0",
      OC_DESKTOP_WIN_DOWNLOAD_URL: `${base}Clarvy-Setup-0.7.0-x64.exe`,
      OC_DESKTOP_WIN_SHA256: "a".repeat(64),
      OC_DESKTOP_MAC_ARM64_URL: `${base}Clarvy-0.7.0-arm64.dmg`,
      OC_DESKTOP_MAC_ARM64_SHA256: "b".repeat(64),
      OC_DESKTOP_MAC_X64_URL: `${base}Clarvy-0.7.0-x64.dmg`,
      OC_DESKTOP_MAC_X64_SHA256: "c".repeat(64),
    };
    const manifest = buildDesktopReleaseManifest(env);
    assert.equal(manifest.releasePageUrl, base);
    assert.doesNotMatch(JSON.stringify(manifest), /github/i);
    assert.ok(renderElectronUpdaterLatestYml(manifest, env)?.includes(env.OC_DESKTOP_WIN_DOWNLOAD_URL));
    for (const entry of Object.values(manifest.platforms)) {
      assert.equal(entry.url, base + entry.fileName);
      assert.equal(entry.sha256?.length, 64);
    }
    assert.equal(buildDesktopReleaseManifest(env, "personal.example.org").configured, false);
  });

  test("explicit OC_DESKTOP_WIN_DOWNLOAD_URL configures manifest and renders latest.yml", async () => {
    const env: NodeJS.ProcessEnv = {
      OC_DESKTOP_RELEASE_VERSION: "0.6.1",
      OC_DESKTOP_WIN_DOWNLOAD_URL: "https://cdn.example.com/Clarvy-Setup-0.6.1-x64.exe",
      OC_DESKTOP_WIN_SHA256: "a".repeat(64),
      OC_DESKTOP_WIN_SHA512: "B".repeat(88),
      OC_DESKTOP_WIN_SIZE: "98765432",
      OC_DESKTOP_RELEASE_NOTES: "Windows local mode E2E",
      OC_DESKTOP_RELEASE_PUBLISHED_AT: "2026-12-13T19:00:00.000Z",
    };

    const rJson = makeRes();
    await handleDesktopReleasesLatest({} as IncomingMessage, rJson.res, makeCtx(), makeDeps(), env);
    assert.equal(rJson.getStatus(), 200);
    const parsed = JSON.parse(rJson.getBody()) as ReturnType<typeof buildDesktopReleaseManifest>;
    assert.equal(parsed.configured, true);
    assert.equal(parsed.version, "0.6.1");
    assert.equal(parsed.platforms["win32-x64"].url, "https://cdn.example.com/Clarvy-Setup-0.6.1-x64.exe");
    assert.equal(parsed.platforms["win32-x64"].sha256, "a".repeat(64));
    assert.equal(parsed.platforms["win32-x64"].size, 98765432);

    const rYml = makeRes();
    await handleDesktopReleasesLatestYml({} as IncomingMessage, rYml.res, makeCtx(), makeDeps(), env);
    assert.equal(rYml.getStatus(), 200);
    assert.equal(rYml.getHeader("content-type"), "text/yaml; charset=utf-8");
    assert.equal(rYml.getHeader("cache-control"), "public, max-age=120");
    const yml = rYml.getBody();
    assert.match(yml, /version: '0\.6\.1'/);
    assert.match(yml, /url: 'https:\/\/cdn\.example\.com\/Clarvy-Setup-0\.6\.1-x64\.exe'/);
    assert.match(yml, /size: 98765432/);
    assert.match(yml, /path: 'Clarvy-Setup-0\.6\.1-x64\.exe'/);
    assert.match(yml, /releaseDate: '2026-12-13T19:00:00\.000Z'/);
  });

  test("rejects unsafe download URLs and synthesizes public GitHub URL when OC_DESKTOP_RELEASE_PUBLIC=1", () => {
    const unsafe = buildDesktopReleaseManifest({
      OC_DESKTOP_WIN_DOWNLOAD_URL: "javascript:alert(1)",
      OC_DESKTOP_RELEASE_VERSION: "bad\nversion: hacked",
    });
    assert.equal(unsafe.configured, false);
    assert.equal(unsafe.version, "0.5.0");
    assert.equal(unsafe.platforms["win32-x64"].url, null);

    const pub = buildDesktopReleaseManifest({
      OC_DESKTOP_RELEASE_VERSION: "0.7.0",
      OC_DESKTOP_GITHUB_REPO: "acme/clarvy",
      OC_DESKTOP_RELEASE_PUBLIC: "1",
    });
    assert.equal(pub.configured, true);
    assert.equal(
      pub.platforms["win32-x64"].url,
      "https://github.com/acme/clarvy/releases/download/desktop-v0.7.0/Clarvy-Setup-0.7.0-x64.exe",
    );
  });

  test("populates macOS arm64/x64 sha256, size, signed and degrades invalid values to null", () => {
    const armHash = "A".repeat(64);
    const x64Hash = "f0".repeat(32);
    const valid = buildDesktopReleaseManifest({
      OC_DESKTOP_RELEASE_VERSION: "0.7.1",
      OC_DESKTOP_MAC_ARM64_URL: "https://cdn.example.com/Clarvy-0.7.1-arm64.dmg",
      OC_DESKTOP_MAC_ARM64_SHA256: armHash,
      OC_DESKTOP_MAC_ARM64_SIZE: "104857600",
      OC_DESKTOP_MAC_X64_URL: "https://cdn.example.com/Clarvy-0.7.1-x64.dmg",
      OC_DESKTOP_MAC_X64_SHA256: `  ${x64Hash}  `,
      OC_DESKTOP_MAC_X64_SIZE: "109051904",
      OC_DESKTOP_MAC_SIGNED: "true",
    });

    assert.equal(valid.platforms["darwin-arm64"].url, "https://cdn.example.com/Clarvy-0.7.1-arm64.dmg");
    assert.equal(valid.platforms["darwin-arm64"].sha256, "a".repeat(64));
    assert.equal(valid.platforms["darwin-arm64"].size, 104857600);
    assert.equal(valid.platforms["darwin-arm64"].signed, true);

    assert.equal(valid.platforms["darwin-x64"].url, "https://cdn.example.com/Clarvy-0.7.1-x64.dmg");
    assert.equal(valid.platforms["darwin-x64"].sha256, x64Hash);
    assert.equal(valid.platforms["darwin-x64"].size, 109051904);
    assert.equal(valid.platforms["darwin-x64"].signed, true);

    const invalid = buildDesktopReleaseManifest({
      OC_DESKTOP_MAC_ARM64_SHA256: "not-a-sha256",
      OC_DESKTOP_MAC_ARM64_SIZE: "0",
      OC_DESKTOP_MAC_X64_SHA256: "b".repeat(63),
      OC_DESKTOP_MAC_X64_SIZE: "-123",
    });

    assert.equal(invalid.platforms["darwin-arm64"].sha256, null);
    assert.equal(invalid.platforms["darwin-arm64"].size, null);
    assert.equal(invalid.platforms["darwin-arm64"].signed, false);
    assert.equal(invalid.platforms["darwin-x64"].sha256, null);
    assert.equal(invalid.platforms["darwin-x64"].size, null);
    assert.equal(invalid.platforms["darwin-x64"].signed, false);
  });
});

test("promoted commercial metadata is complete, read as a single version and never mixed with legacy config", async () => {
  const old = createDesktopReleaseSettings({ OC_DESKTOP_RELEASE_VERSION: "0.7.0" });
  const base = "https://claudeai.chat/desktop-downloads/0.7.1/";
  const valid = [
    "OC_DESKTOP_RELEASE_VERSION=0.7.1",
    "OC_DESKTOP_RELEASE_PUBLISHED_AT=2026-12-30T11:42:00Z",
    "OC_DESKTOP_WIN_SIGNED=1",
    "OC_DESKTOP_MAC_SIGNED=1",
    `OC_DESKTOP_WIN_SHA512=${"a".repeat(86)}==`,
    `OC_DESKTOP_WIN_DOWNLOAD_URL=${base}Clarvy-Setup-0.7.1-x64.exe`,
    `OC_DESKTOP_MAC_ARM64_URL=${base}Clarvy-0.7.1-arm64.dmg`,
    `OC_DESKTOP_MAC_X64_URL=${base}Clarvy-0.7.1-x64.dmg`,
    ...["WIN", "MAC_ARM64", "MAC_X64"].flatMap(key => [
      `OC_DESKTOP_${key}_SHA256=${"b".repeat(64)}`,
      `OC_DESKTOP_${key}_SIZE=1024`,
    ]),
  ].join("\n");
  const release = await commercialDesktopReleaseSettings(old, async () => valid);
  assert.equal(release.readManifest().version, "0.7.1");
  assert.equal(release.readManifest().winSigned, true);
  assert.equal(release.readManifest().macX64.size, 1024);
  assert.equal(release.readWinSha512(), `${"a".repeat(86)}==`);
  const prefix = "https://github.com/dream-star-end/smart-assistant/releases/download/desktop-v";
  const site = "d3556c72ba876a61";
  const boot = createDesktopReleaseSettings({
    OC_DESKTOP_RELEASE_VERSION: "0.6.12",
    OC_DESKTOP_WIN_DOWNLOAD_URL: `${prefix}0.6.12-personal-${site}/Clarvy-Setup-0.6.12-x64.exe`,
    OC_DESKTOP_PUBLIC_HOST: "192.0.2.12", COMMERCIAL_BASE_URL: "https://192.0.2.12",
  });
  const personal = valid.replaceAll(base, `${prefix}0.7.1-personal-${site}/`).replaceAll("SIGNED=1", "SIGNED=0");
  const published = await personalDesktopReleaseSettings(boot, async () => personal);
  const fields = published.readManifest();
  assert.equal(fields.version, "0.7.1");
  assert.equal(fields.macArm64.url, `${prefix}0.7.1-personal-${site}/Clarvy-0.7.1-arm64.dmg`);
  assert.equal(fields.winSigned, false);
  assert.equal(fields.publicHost, "192.0.2.12");
  assert.equal(fields.baseUrl, "https://192.0.2.12");
  assert.equal(published.readWinSha512(), release.readWinSha512());
  assert.equal(await personalDesktopReleaseSettings(old, async () => personal), old);
  assert.equal(await personalDesktopReleaseSettings(boot, async () => personal.replaceAll("0.7.1", "0.6.9")), boot);
  assert.equal(await personalDesktopReleaseSettings(boot, async () => {
    throw Object.assign(new Error("missing"), { code: "ENOENT" });
  }), boot);
  await assert.rejects(commercialDesktopReleaseSettings(boot, async () => personal), /Invalid commercial/);
  for (const bad of [valid, personal.replace(site, "abcdef0123456789"), personal.replace("dream-star-end", "fork"),
    personal.replaceAll("SIGNED=0", "SIGNED=1"), personal.replace("WIN_SIZE=1024", "WIN_SIZE=0"),
    `${personal}\nOC_DESKTOP_PUBLIC_HOST=other.example`]) {
    await assert.rejects(personalDesktopReleaseSettings(boot, async () => bad), /Invalid personal/);
  }
  assert.equal(await commercialDesktopReleaseSettings(old, async () => {
    throw Object.assign(new Error("missing"), { code: "ENOENT" });
  }), old);
  await assert.rejects(commercialDesktopReleaseSettings(old, async () => {
    throw Object.assign(new Error("permission"), { code: "EACCES" });
  }), /permission/);
  for (const raw of [valid.slice(0, -4), valid.replace("0.7.1", "0.7.2"), valid.replace("claudeai.chat", "other.test"),
    valid.replace("WIN_SIGNED=1", "WIN_SIGNED=0"), `${valid}\nOC_DESKTOP_WIN_SIGNED=0`, valid.replace("ARM64_SIZE", "X64_SIZE")]) {
    await assert.rejects(commercialDesktopReleaseSettings(old, async () => raw), /Invalid commercial desktop release/);
  }
});
