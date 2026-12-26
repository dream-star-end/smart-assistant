import { describe, expect, test } from "vitest";
import { attachedSkillCopy } from "./attachedSkillCopy";

describe("插件附带技能的中文文案", () => {
  test("当前可安装目录各包完整，标题和简介均含中文，包内标题可区分", () => {
    const titles = new Map<string, Set<string>>();
    for (const [key, [title, description]] of attachedSkillCopy) {
      expect(key).toMatch(/^[a-z0-9-]+:[A-Za-z0-9_-]+$/);
      expect(title, key).toMatch(/\p{Script=Han}/u);
      expect(description, key).toMatch(/\p{Script=Han}.*。$/u);
      const plugin = key.split(":")[0];
      const names = titles.get(plugin) ?? new Set();
      expect(names.has(title), key).toBe(false);
      names.add(title);
      titles.set(plugin, names);
    }
    expect(Object.fromEntries([...titles].map(([name, group]) => [name, group.size]))).toEqual({
      "game-studio": 9, superpowers: 14, circleci: 4, sentry: 1, "build-macos-apps": 11,
      "build-web-apps": 6, "build-web-data-visualization": 18, "test-android-apps": 2,
      "life-science-research": 50, zotero: 1, expo: 13, coderabbit: 1, remotion: 1,
      "plugin-eval": 5, render: 21, temporal: 1, hyperframes: 5, "twilio-developer-kit": 55,
      "mixpanel-headless": 4, nvidia: 11, "ngs-analysis": 18, magicpath: 1,
      "openai-ads-conversions": 1, "boltz-api-cli": 8,
    });
  });

  test("按带插件前缀的精确原名取文案，不覆盖同名或未知技能", () => {
    expect(attachedSkillCopy.get("zotero:Zotero")?.[0]).toBe("Zotero 本地文献检索");
    expect(attachedSkillCopy.has("zotero:zotero")).toBe(false);
    expect(attachedSkillCopy.has("other:Zotero")).toBe(false);
    expect(attachedSkillCopy.has("Zotero")).toBe(false);
  });
});
