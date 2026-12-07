import { describe, expect, test } from "vitest";
import { ApiError } from "../../lib/api";
import {
  MAX_SKILL_DESCRIPTION_LENGTH,
  formatSkillErrorMessage,
  isSecretSkill,
  skillDisplayTitle,
  skillHeading,
  validateSkillDescription,
} from "../../lib/skillDisplay";

describe("isSecretSkill", () => {
  test("改造前写死的三个 slug 都按规则命中", () => {
    for (const name of [
      "v5-selfhost-cursor-account-pool",
      "v5-selfhost-cursor-key-rotation",
      "v5-selfhost-moonshot-k3-key-sync",
    ]) {
      expect(isSecretSkill({ name })).toBe(true);
    }
  });

  test("按名称分段与标签判定，普通技能不误判", () => {
    expect(isSecretSkill({ name: "github-token-refresh" })).toBe(true);
    expect(isSecretSkill({ name: "vault_secret_sync" })).toBe(true);
    expect(isSecretSkill({ name: "zsxq-publish", tags: ["发布", "密钥"] })).toBe(true);
    expect(isSecretSkill({ name: "zsxq-publish", tags: ["发布"] })).toBe(false);
    // 「keyboard」「monkey」这类只是含子串、不是独立分段的名字不能误判。
    expect(isSecretSkill({ name: "keyboard-shortcuts" })).toBe(false);
    expect(isSecretSkill({ name: "monkey-test" })).toBe(false);
    expect(isSecretSkill({ name: "longform-infographic" })).toBe(false);
  });
});

describe("skillDisplayTitle", () => {
  test("无 description 时回退 name 作标题、无 caption", () => {
    expect(skillDisplayTitle({ name: "写作助手" })).toEqual({ title: "写作助手" });
    expect(skillDisplayTitle({ name: "写作助手", description: "" })).toEqual({ title: "写作助手" });
    expect(skillDisplayTitle({ name: "写作助手", description: "  \n第二行" })).toEqual({
      title: "写作助手",
    });
  });

  test("有 description 时第一行作标题、name 作 caption", () => {
    expect(skillDisplayTitle({ name: "write-helper", description: "写作助手" })).toEqual({
      title: "写作助手",
      caption: "write-helper",
    });
    expect(
      skillDisplayTitle({ name: "write-helper", description: "写作助手\n第二行说明" }),
    ).toEqual({ title: "写作助手", caption: "write-helper", rest: "第二行说明" });
    expect(
      skillDisplayTitle({ name: "write-helper", description: "写作助手\r\n第二行说明" }),
    ).toEqual({ title: "写作助手", caption: "write-helper", rest: "第二行说明" });
  });

  test("触发句:第一句作短标题并去掉「时使用」,其余作灰色补充行(OCV5-362 列表拥挤)", () => {
    expect(
      skillDisplayTitle({
        name: "advisor",
        description: "设计或核验 Claude Code 风格的顾问模式时使用。先核验官方机制，再检查边界；不代表方案已经批准。",
      }),
    ).toEqual({
      title: "设计或核验 Claude Code 风格的顾问模式",
      caption: "advisor",
      rest: "先核验官方机制，再检查边界；不代表方案已经批准。",
    });
    expect(skillDisplayTitle({ name: "a", description: "评价审查员近期委派审计的实际效果。用户说「评一下」时使用。" }).title).toBe(
      "评价审查员近期委派审计的实际效果",
    );
    // 英文句点只有后跟空白/行尾才断句:版本号、文件名里的点不断。
    expect(skillDisplayTitle({ name: "a", description: "Deploy v5.3 via deploy-v5.sh. Then verify." })).toEqual({
      title: "Deploy v5.3 via deploy-v5.sh",
      caption: "a",
      rest: "Then verify.",
    });
    // 没有断句符:整行作标题,无 rest。
    expect(skillDisplayTitle({ name: "a", description: "Bash 租约超时排查，且不能放宽 TTL 时使用" })).toEqual({
      title: "Bash 租约超时排查，且不能放宽 TTL 时使用",
      caption: "a",
    });
    // 只有「时 / 的时候」+ 使用/调用 才是套话;句尾普通的「调用」「使用」保留。
    expect(skillDisplayTitle({ name: "a", description: "检测工具调用。其余" }).title).toBe("检测工具调用");
    expect(skillDisplayTitle({ name: "a", description: "需要翻译的时候调用。其余" }).title).toBe("需要翻译");
    // 去掉套话后太短 → 保留原句。
    expect(skillDisplayTitle({ name: "a", description: "写作时使用。其余" }).title).toBe("写作时使用");
  });
});

describe("skillHeading", () => {
  test("取正文第一个一级标题,去掉首尾空白与收尾 #", () => {
    expect(skillHeading("# 顾问模式：参考核验与设计检查\n\n## 何时使用")).toBe("顾问模式：参考核验与设计检查");
    expect(skillHeading("引言\n\n#  部署清单  ##\n# 第二个")).toBe("部署清单");
  });
  test("没有一级标题(只有二级 / 空正文)返回 null", () => {
    expect(skillHeading("## 只有二级标题\n正文")).toBeNull();
    expect(skillHeading("")).toBeNull();
    expect(skillHeading(undefined)).toBeNull();
    expect(skillHeading("#没有空格不算标题")).toBeNull();
  });
  test("收尾 # 要隔空格才去掉;围栏代码块里的 # 注释不算标题(Codex r1)", () => {
    expect(skillHeading("# C#")).toBe("C#");
    expect(skillHeading("# 发布 #")).toBe("发布");
    expect(skillHeading("```bash\n# Install dependencies\nnpm i\n```\n# 真正的标题")).toBe("真正的标题");
    expect(skillHeading("~~~\n# 注释\n~~~")).toBeNull();
  });
  test("围栏按 CommonMark 收栏(同字符、不短于开栏、无尾随内容);空标题返回 null(Codex r2)", () => {
    expect(skillHeading("~~~~\n~~~\n# 假的\n~~~~\n# 真的")).toBe("真的");
    expect(skillHeading("~~~\n~~~oops\n# 假的\n~~~\n# 真的")).toBe("真的");
    expect(skillHeading("\t~~~\n# 真的")).toBe("真的");
    expect(skillHeading("``` a`b\n# 真的")).toBe("真的");
    expect(skillHeading("# ###")).toBeNull();
    expect(skillHeading("#")).toBeNull();
  });
});

describe("validateSkillDescription 与 formatSkillErrorMessage（Skill-P2-4）", () => {
  test("校验技能描述空值、边界 1024 字与超限红字文案", () => {
    expect(validateSkillDescription("   ")).toEqual({
      length: 0,
      isEmpty: true,
      isTooLong: false,
      error: "请填写技能描述（触发该技能的重要依据）",
    });

    const atLimit = validateSkillDescription("测".repeat(MAX_SKILL_DESCRIPTION_LENGTH));
    expect(atLimit).toEqual({
      length: 1024,
      isEmpty: false,
      isTooLong: false,
      error: null,
    });

    const overLimit = validateSkillDescription("测".repeat(MAX_SKILL_DESCRIPTION_LENGTH + 5));
    expect(overLimit.isTooLong).toBe(true);
    expect(overLimit.length).toBe(1029);
    expect(overLimit.error).toContain("1024");
    expect(overLimit.error).toContain("超出 5 字");
  });

  test("将后端英文保留名与字段校验错误映射为友好中文提示", () => {
    expect(
      formatSkillErrorMessage(
        new ApiError({
          status: 400,
          message: "name 'advisor' reserved for platform baseline skill — choose a different name",
        }),
        "创建技能失败",
      ),
    ).toBe("技能标识「advisor」为平台内置保留名称，请更换其他标识后重试。");

    expect(
      formatSkillErrorMessage(
        new ApiError({
          status: 400,
          message: "name 'daily-seed' reserved for a platform agent-seed skill — choose a different name",
        }),
        "创建技能失败",
      ),
    ).toBe("技能标识「daily-seed」为平台内置保留名称，请更换其他标识后重试。");

    expect(
      formatSkillErrorMessage(
        new ApiError({ status: 400, message: "description required, max 1024 chars" }),
        "保存失败",
      ),
    ).toContain("1024");

    expect(
      formatSkillErrorMessage(
        new ApiError({ status: 400, message: "name must be lowercase a-z 0-9 hyphens" }),
        "创建失败",
      ),
    ).toContain("仅支持小写字母、数字和连字符");

    expect(
      formatSkillErrorMessage(
        new ApiError({ status: 400, message: "slug must match /^[a-z0-9-]+$/" }),
        "创建失败",
      ),
    ).toContain("技能标识格式不正确");

    expect(
      formatSkillErrorMessage(
        new ApiError({ status: 400, message: "name too long (max 64)" }),
        "创建失败",
      ),
    ).toBe("技能标识长度不能超过 64 个字符。");

    expect(
      formatSkillErrorMessage(
        new ApiError({ status: 412, message: "already exists" }),
        "创建失败",
        { slug: "weekly-report" },
      ),
    ).toBe("技能标识「weekly-report」已存在，请修改标识后重试。");

    expect(formatSkillErrorMessage(new Error("unknown internal error"), "保存正文失败")).toBe(
      "保存正文失败",
    );
  });
});
