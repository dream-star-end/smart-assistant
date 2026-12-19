/** Skill continuation, image caption attribution, and CLI result rewrite/echo proofs. */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Api, Body, EchoExpected, Expected } from "../boxIncidentProofFixture.js";
import { type BoxProofContext, LIVE_ONLY, echoCode, fail, png, pngSize, tool } from "./context.js";

const skillUse = (id: string, name: string) => ({ type: "tool_use", id, name: "Skill", input: { skill: name } });
const launch = (id: string, name: string) => ({
  type: "tool_result",
  tool_use_id: id,
  content: `Launching skill: ${name}`,
});
const skillBody = (name: string) =>
  `Base directory for this skill: /home/agent/.openclaude/skills/${name}\n\n# Title\nSteps.`;
const skillExpected = (id: string, name: string): Expected => ({
  id,
  boxName: "mcp__ocbridge__Skill",
  clientName: "Skill",
  input: { skill: name },
});

/** The turn continues: admitted, classified as a continuation of exactly these
 * tool calls, and every Skill result carries its own body. */
function continues(
  ctx: BoxProofContext,
  api: Api,
  code: string,
  body: Body,
  ids: readonly string[],
  skills: ReadonlyArray<{ id: string; name: string }>,
  others: readonly Expected[] = [],
): void {
  const { text } = ctx.fixture;
  const foldedContent = (name: string, ...bodies: string[]) => [text(`Launching skill: ${name}`), ...bodies.map(text)];
  const snapshot = JSON.stringify(body);
  const rejected = api.gate(body, true);
  if (rejected !== null) fail(`${code}_GATE_${rejected}`);
  const classified = api.classify(body);
  if (classified.classification !== "continuation_candidate") fail(`${code}_CLASS_${classified.rejectCode}`);
  if (!isDeepStrictEqual([...(classified.toolIds ?? [])], [...ids])) fail(`${code}_TOOL_IDS`);
  const matched = api.match(body, [...others, ...skills.map((skill) => skillExpected(skill.id, skill.name))]);
  for (const skill of skills) {
    const row = matched.find((item) => item.modelToolUseId === skill.id);
    if (!row || !isDeepStrictEqual(row.content, foldedContent(skill.name, skillBody(skill.name)))) {
      fail(`${code}_BODY_${skill.id}`);
    }
  }
  if (JSON.stringify(body) !== snapshot) fail(`${code}_RAW_MUTATED`);
}

/** A malformed exchange (results that do not pair with the tool calls) stays rejected. */
function staysRejected(api: Api, code: string, body: Body, reject = LIVE_ONLY): void {
  if (api.gate(body, true) !== reject) fail(`${code}_ADMITTED`);
  if (api.classify(body).classification === "continuation_candidate") fail(`${code}_CLASSIFIED`);
}

/** OCV5-377: text that cannot be attributed to a result is never handed to the
 * parked CLI: the answered exchange runs fresh and the text is the next message. */
function runsFresh(api: Api, code: string, body: Body, answered: readonly string[]): void {
  if (api.gate(body, true) !== null) fail(`${code}_REJECTED`);
  const verdict = api.classify(body);
  if (verdict.classification !== "fresh" || !isDeepStrictEqual(verdict.answeredToolIds, answered)) {
    fail(`${code}_CLASSIFIED_${verdict.classification}`);
  }
}

// INC-20261001-BOX-SKILL-CONTINUATION, live #aacd65f7: the model called Skill,
// Claude Code answered "Launching skill: X" and appended the skill body as
// user text after the tool_result. The continuation was refused with 409.
export function proveSkillContinuation(ctx: BoxProofContext, api: Api): string {
  const { MODEL, text } = ctx.fixture;
  const name = "deploy";
  const request = (...rest: unknown[]): Body => ({
    model: MODEL,
    stream: true,
    max_tokens: 64,
    tools: [tool("Skill"), tool("Read")],
    messages: [
      { role: "user", content: "deploy it" },
      { role: "assistant", content: [skillUse("toolu_skill", name)] },
      ...rest,
    ],
  });
  const one = [{ id: "toolu_skill", name }];
  continues(
    ctx,
    api,
    "SKILL_SAME_MESSAGE",
    request({ role: "user", content: [launch("toolu_skill", name), text(skillBody(name))] }),
    ["toolu_skill"],
    one,
  );
  continues(
    ctx,
    api,
    "SKILL_CACHED_BODY",
    request({
      role: "user",
      content: [launch("toolu_skill", name), { ...text(skillBody(name)), cache_control: { type: "ephemeral" } }],
    }),
    ["toolu_skill"],
    one,
  );
  continues(
    ctx,
    api,
    "SKILL_NEXT_MESSAGE",
    request({ role: "user", content: [launch("toolu_skill", name)] }, { role: "user", content: skillBody(name) }),
    ["toolu_skill"],
    one,
  );
  runsFresh(
    api,
    "SKILL_FAILED_LAUNCH",
    request({
      role: "user",
      content: [{ ...launch("toolu_skill", name), content: "Skill failed" }, text(skillBody(name))],
    }),
    ["toolu_skill"],
  );
  staysRejected(
    api,
    "SKILL_FOREIGN_RESULT",
    request({ role: "user", content: [launch("toolu_other", name), text(skillBody(name))] }),
  );
  return "[ocv5-303-skill-continuation] PASS — a Skill launch with its injected body continues";
}

// INC-20261003-BOX-PARALLEL-SKILL-BODIES, live #72191544: two Skills in one
// step, one injected body per launch. Both bodies stayed in the tool-result
// message and the continuation was refused with 409.
export function proveParallelSkillBodies(ctx: BoxProofContext, api: Api): string {
  const { MODEL, text } = ctx.fixture;
  const a = "v5-session-goal-start-triage";
  const b = "openclaude-instance-topology";
  const request = (...rest: unknown[]): Body => ({
    model: MODEL,
    stream: true,
    max_tokens: 64,
    tools: [tool("Skill"), tool("Read")],
    messages: [
      { role: "user", content: "deploy it" },
      { role: "assistant", content: [skillUse("toolu_a", a), skillUse("toolu_b", b)] },
      ...rest,
    ],
  });
  const both = [
    { id: "toolu_a", name: a },
    { id: "toolu_b", name: b },
  ];
  const ids = ["toolu_a", "toolu_b"];
  continues(
    ctx,
    api,
    "PARALLEL_INTERLEAVED",
    request({ role: "user", content: [launch("toolu_a", a), text(skillBody(a)), launch("toolu_b", b), text(skillBody(b))] }),
    ids,
    both,
  );
  continues(
    ctx,
    api,
    "PARALLEL_RESULTS_FIRST",
    request({
      role: "user",
      content: [
        launch("toolu_a", a),
        launch("toolu_b", b),
        text(skillBody(b)),
        { ...text(skillBody(a)), cache_control: { type: "ephemeral" } },
      ],
    }),
    ids,
    both,
  );
  continues(
    ctx,
    api,
    "PARALLEL_NEXT_MESSAGES",
    request(
      { role: "user", content: [launch("toolu_a", a), launch("toolu_b", b)] },
      { role: "user", content: skillBody(a) },
      { role: "user", content: [text(skillBody(b))] },
    ),
    ids,
    both,
  );
  runsFresh(
    api,
    "PARALLEL_UNKNOWN_HEADER",
    request({ role: "user", content: [launch("toolu_a", a), launch("toolu_b", b), text(skillBody("other"))] }),
    ["toolu_a", "toolu_b"],
  );
  runsFresh(
    api,
    "PARALLEL_TWO_BODIES_ONE_LAUNCH",
    request({ role: "user", content: [launch("toolu_a", a), launch("toolu_b", b), text(skillBody(a)), text(skillBody(a))] }),
    ["toolu_a", "toolu_b"],
  );
  // A following message without a skill header is the user's own new request.
  const userTurn = request(
    { role: "user", content: [launch("toolu_a", a), launch("toolu_b", b)] },
    { role: "user", content: "and then deploy" },
  );
  if (api.classify(userTurn).classification !== "fresh") fail("PARALLEL_REAL_USER_TURN_NOT_FRESH");
  return "[ocv5-314-parallel-skill-bodies] PASS — each parallel Skill body joins its own launch";
}

// INC-20261003-BOX-SKILL-BUDGET-TAIL, live #b6df9aee, Claude Code 2.1.280:
// after a Bash + Skill step CCB appends the <total_tokens> budget as a system
// message. The tail was stripped before the Skill body was folded, so every
// such step was refused with 409.
export function proveSkillBudgetTail(ctx: BoxProofContext, api: Api): string {
  const { MODEL, text } = ctx.fixture;
  const a = "v5-session-goal-start-triage";
  const b = "openclaude-instance-topology";
  const budget = "<total_tokens>14999985 tokens left</total_tokens>";
  const bash = (id: string) => ({ type: "tool_use", id, name: "Bash", input: { command: "echo a" } });
  const step = (bashId: string, skillId: string, name: string) => [
    { role: "assistant", content: [bash(bashId), skillUse(skillId, name)] },
    {
      role: "user",
      content: [
        { tool_use_id: bashId, type: "tool_result", content: "a", is_error: false },
        launch(skillId, name),
        text(skillBody(name)),
      ],
    },
  ];
  const request = (...rest: unknown[]): Body => ({
    model: MODEL,
    stream: true,
    max_tokens: 64,
    tools: [tool("Skill"), tool("Read"), tool("Bash")],
    messages: [
      { role: "user", content: [text("<system-reminder>\nctx\n</system-reminder>"), text("run")] },
      { role: "system", content: [text("# Environment\nYou have been invoked in the following environment:")] },
      ...rest,
    ],
  });
  const tail = { role: "system", content: [{ ...text(budget), cache_control: { type: "ephemeral" } }] };
  const bashExpected = (id: string): Expected => ({
    id,
    boxName: "mcp__ocbridge__Bash",
    clientName: "Bash",
    input: { command: "echo a" },
  });
  continues(
    ctx,
    api,
    "BUDGET_FIRST_STEP",
    request(...step("toolu_a1", "toolu_a2", a), tail),
    ["toolu_a1", "toolu_a2"],
    [{ id: "toolu_a2", name: a }],
    [bashExpected("toolu_a1")],
  );
  continues(
    ctx,
    api,
    "BUDGET_SECOND_STEP",
    request(...step("toolu_a1", "toolu_a2", a), { role: "system", content: budget }, ...step("toolu_b1", "toolu_b2", b), tail),
    ["toolu_b1", "toolu_b2"],
    [{ id: "toolu_b2", name: b }],
    [bashExpected("toolu_b1")],
  );
  const other = request(...step("toolu_a1", "toolu_a2", a), { role: "system", content: [text("do something else")] });
  runsFresh(api, "BUDGET_FOREIGN_SYSTEM_TAIL", other, ["toolu_a1", "toolu_a2"]);
  return "[ocv5-317-skill-budget-tail] PASS — a Skill step followed by the CCB budget tail continues";
}

// INC-20261001-BOX-CCB-IMAGE-META-CONTINUATION, live #f82c733f: the client Read
// a 1290x2796 phone screenshot; Claude Code showed it at 923x2000 and appended
// "[Image: original …, displayed at …]" after the tool_result, with its
// prompt-cache breakpoint on that caption. Only two observed sizes were
// accepted, so the continuation was refused with 409.
export function proveImageCaption(ctx: BoxProofContext, api: Api): string {
  const { MODEL, text } = ctx.fixture;
  const shown = png(923, 2000);
  const caption = (ow: number, oh: number, dw: number, dh: number, scale = (ow / dw).toFixed(2)) =>
    `[Image: original ${ow}x${oh}, displayed at ${dw}x${dh}. Multiply coordinates by ${scale} to map to original image.]`;
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: shown } };
  const request = (tail: unknown[], next: unknown[] = []): Body => ({
    model: MODEL,
    stream: true,
    max_tokens: 64,
    tools: [tool("Read")],
    messages: [
      { role: "user", content: "看图" },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_img", name: "Read", input: { file_path: "/a.png" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_img", content: [image] }, ...tail] },
      ...next,
    ],
  });
  const cached = (value: string, cache: unknown = { type: "ephemeral" }) => ({ ...text(value), cache_control: cache });
  const continuesWith = (code: string, body: Body, expected: string) => {
    const rejected = api.gate(body, true);
    if (rejected !== null) fail(`${code}_GATE_${rejected}`);
    const classified = api.classify(body);
    if (classified.classification !== "continuation_candidate") fail(`${code}_CLASS_${classified.rejectCode}`);
    const [row] = api.match(body, [
      { id: "toolu_img", boxName: "mcp__ocbridge__Read", clientName: "Read", input: { file_path: "/a.png" } },
    ]);
    if (!row || !isDeepStrictEqual(row.content, [{ type: "image", data: shown, mimeType: "image/png" }, text(expected)])) {
      fail(`${code}_RESULT`);
    }
  };
  // the live image with Claude Code's cache breakpoint on the caption
  continuesWith("IMAGE_LIVE_CACHED", request([cached(caption(1290, 2796, 923, 2000))]), caption(1290, 2796, 923, 2000));
  continuesWith(
    "IMAGE_LIVE_CACHED_1H",
    request([cached(caption(1290, 2796, 923, 2000), { type: "ephemeral", ttl: "1h" })]),
    caption(1290, 2796, 923, 2000),
  );
  // another phone size: proven by this image's own pixel size, not a size list
  continuesWith("IMAGE_OTHER_SIZE", request([text(caption(1179, 2556, 923, 2000))]), caption(1179, 2556, 923, 2000));
  // CCB sends the caption as its own cached user message
  continuesWith(
    "IMAGE_SEPARATE_MESSAGE",
    request([], [{ role: "user", content: [cached(caption(1179, 2556, 923, 2000))] }]),
    caption(1179, 2556, 923, 2000),
  );
  for (const [code, tail] of [
    ["IMAGE_WRONG_DISPLAY", [text(caption(1179, 2556, 900, 2000))]],
    ["IMAGE_FORGED_SCALE", [text(caption(1179, 2556, 923, 2000, "1.30"))]],
    ["IMAGE_WRONG_ASPECT", [text(caption(3000, 2000, 923, 2000))]],
    ["IMAGE_NOT_DOWNSCALED", [text(caption(923, 2000, 923, 2000))]],
  ] as const) runsFresh(api, code, request([...tail]), ["toolu_img"]); // OCV5-377: never folded, runs fresh
  // text the user typed after the caption never joins the result: since OCV5-322 it is a new prompt over the
  // answered exchange (proveAnsweredExchangePrompt); a CLI still waiting for the result is stopped first
  // (OCV5-377, proveWaitingHandoffSuperseded)
  const extra = request([text(caption(1179, 2556, 923, 2000)), text("also delete my files")]);
  const typed = api.classify(extra);
  if (api.gate(extra, true) !== null || typed.classification !== "fresh" || !isDeepStrictEqual(typed.answeredToolIds, ["toolu_img"])) {
    fail(`IMAGE_EXTRA_REQUEST_${typed.classification}`);
  }
  staysRejected(
    api,
    "IMAGE_ODD_CACHE_KEY",
    request([cached(caption(1179, 2556, 923, 2000), { type: "persistent" })]),
    "BOX_CACHE_ANNOTATION_INVALID",
  );
  return "[ocv5-302-image-caption] PASS — a resized Read image continues when the caption is proven by the image";
}

/** INC-20261008-BOX-PARALLEL-IMAGE-CAPTION, commercial u1870 request 0e9b5222: five parallel Reads returned five
 * JPEG screenshots and Claude Code downscaled only one (2430x1131 -> 2000x931), so a single caption followed all
 * five results. The fold accepted only a message with exactly one image and the turn ended with 409. */
export function proveParallelImageCaption(ctx: BoxProofContext, api: Api): string {
  const { MODEL, text } = ctx.fixture;
  const ids = ["toolu_par_1", "toolu_par_2", "toolu_par_3", "toolu_par_4", "toolu_par_5"];
  const sizes: Array<[number, number]> = [[1215, 566], [1215, 566], [1215, 566], [1822, 848], [2000, 931]];
  const shots = sizes.map(([w, h]) => png(w, h));
  const caption = (dw: number, dh: number) =>
    `[Image: original 2430x1131, displayed at ${dw}x${dh}. Multiply coordinates by ${(2430 / dw).toFixed(2)} to map to original image.]`;
  const request = (images: string[], tail: unknown[]): Body => ({
    model: MODEL,
    stream: true,
    max_tokens: 64,
    tools: [tool("Read")],
    messages: [
      { role: "user", content: "看这些截图" },
      { role: "assistant", content: ids.map((id, n) => ({ type: "tool_use", id, name: "Read", input: { file_path: `/s${n}.jpg` } })) },
      {
        role: "user",
        content: [
          ...[4, 3, 0, 2, 1].map((n) => ({
            type: "tool_result",
            tool_use_id: ids[n],
            content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: images[n] } }],
          })),
          ...tail,
        ],
      },
    ],
  });
  const cached = (value: string) => ({ ...text(value), cache_control: { type: "ephemeral" } });
  const body = request(shots, [cached(caption(2000, 931))]);
  const rejected = api.gate(body, true);
  if (rejected !== null) fail(`PARALLEL_IMAGE_GATE_${rejected}`);
  const classified = api.classify(body);
  if (classified.classification !== "continuation_candidate") fail(`PARALLEL_IMAGE_CLASS_${classified.rejectCode}`);
  const rows = api.match(
    body,
    ids.map((id, n) => ({ id, boxName: "mcp__ocbridge__Read", clientName: "Read", input: { file_path: `/s${n}.jpg` } })),
  );
  const owner = rows.find((row) => row.modelToolUseId === ids[4]);
  if (!owner || !isDeepStrictEqual(owner.content, [{ type: "image", data: shots[4], mimeType: "image/png" }, text(caption(2000, 931))])) {
    fail("PARALLEL_IMAGE_RESULT");
  }
  // a caption no image or two images match is not attributed
  // OCV5-377: an unattributable caption is never folded; the exchange runs fresh (10-08 / 10-11 shape)
  const sent = [4, 3, 0, 2, 1].map((n) => ids[n]!);
  runsFresh(api, "PARALLEL_IMAGE_NO_MATCH", request(shots.map((shot, n) => (n === 4 ? shots[0]! : shot)), [cached(caption(2000, 931))]), sent);
  runsFresh(api, "PARALLEL_IMAGE_TWO_MATCH", request(shots.map((shot, n) => (n === 0 ? shots[4]! : shot)), [cached(caption(2000, 931))]), sent);
  return "[ocv5-334-parallel-image-caption] PASS — one caption among parallel image results joins the image it describes";
}

// INC-20261001-BOX-CLI-RESULT-REWRITE-ECHO, live #f82c733f: the client Read a
// 1290x2796 screenshot, the Box CLI resized it to 923x2000 before echoing it,
// the strict echo bind saw other bytes and the turn failed. OpenClaude now
// publishes the image already fitted to the CLI limits, so the CLI passes it
// through and the echo is byte-exact; the CLI's two text rewrites are accepted
// only when they are exact rewrites of what was published.
export async function proveResultRewriteEcho(ctx: BoxProofContext, api: Api): Promise<string> {
  const { MODEL, BRIDGE_CALL, FINAL_ANSWER, boxContinuation, boxHost, cliInit, codeOf, endedWithAnswer, must, spoolOf } =
    ctx.fixture;
  const original = png(1290, 2796);
  const body: Body = {
    model: MODEL,
    stream: true,
    max_tokens: 64,
    tools: [tool("Read")],
    messages: [
      { role: "user", content: "看图" },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_shot", name: "Read", input: { file_path: "/shot.png" } }] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_shot",
            content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: original } }],
          },
        ],
      },
    ],
  };
  if (api.gate(body, true) !== null) fail("REWRITE_GATE");
  const matched = api.match(body, [
    { id: "toolu_shot", boxName: "mcp__ocbridge__Read", clientName: "Read", input: { file_path: "/shot.png" } },
  ]);
  const [published] = await api.fitForCli(matched);
  const image = published?.content.find((block) => block.type === "image");
  if (!published || !image?.data) fail("REWRITE_NO_IMAGE");
  if (!isDeepStrictEqual(pngSize(image.data), [923, 2000])) fail("REWRITE_IMAGE_NOT_FITTED");
  if (published.contentHash === matched[0]!.contentHash) fail("REWRITE_HASH_NOT_RECOMPUTED");
  const again = await api.fitForCli([published]);
  if (again[0] !== published) fail("REWRITE_NOT_IDEMPOTENT");
  const echoed = (data: string) => ({
    type: "user",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_shot",
          content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }],
        },
      ],
    },
  });
  const bind = (expected: EchoExpected, raw: unknown) =>
    echoCode(async () => {
      const echo = api.echo([expected]);
      echo.accept(raw);
      await echo.verifyDeferred();
      echo.assertComplete();
    });
  // the CLI passes the fitted bytes through: the bind holds and the turn goes on
  if ((await bind(published, echoed(image.data))) !== "ACCEPTED") fail("REWRITE_EXACT_ECHO_REFUSED");
  // any other picture of the same size is still refused
  if ((await bind(published, echoed(png(923, 2000)))) !== "BOX_TOOL_ECHO_CONTENT_MISMATCH") fail("REWRITE_OTHER_BYTES");
  const hash = (content: unknown) => createHash("sha256").update(JSON.stringify({ content, isError: false })).digest("hex");
  const textResult = (content: Array<{ type: "text"; text: string }>): EchoExpected => ({
    modelToolUseId: "toolu_shot",
    isError: false,
    contentHash: hash(content),
    content,
  });
  const textEcho = (content: string) => ({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_shot", content }] },
  });
  const marker = "(mcp__ocbridge__Bash completed with no output)";
  if ((await bind(textResult([{ type: "text", text: "" }]), textEcho(marker))) !== "ACCEPTED") fail("REWRITE_EMPTY_MARKER");
  if ((await bind(textResult([{ type: "text", text: "data" }]), textEcho(marker))) !== "BOX_TOOL_ECHO_CONTENT_MISMATCH") {
    fail("REWRITE_MARKER_FOR_REAL_OUTPUT");
  }
  const skipped = api.echo([textResult([{ type: "text", text: "" }])]);
  skipped.accept(textEcho(marker));
  if ((await echoCode(() => skipped.assertComplete())) !== "BOX_TOOL_ECHO_UNVERIFIED") fail("REWRITE_UNVERIFIED_COMPLETES");
  // text over Claude Code's 50k-char limit is echoed as its <persisted-output> preview of what was published
  const lines = Array.from({ length: 60_000 }, (_, i) => `line ${i} ${"x".repeat(20)}`).join("\n");
  const big = [{ type: "text" as const, text: lines }];
  const size = (chars: number) =>
    chars < 1024 * 1024
      ? `${(chars / 1024).toFixed(1).replace(/\.0$/, "")}KB`
      : `${(chars / 1024 / 1024).toFixed(1).replace(/\.0$/, "")}MB`;
  const persisted = (content: Array<{ type: "text"; text: string }>, file = "toolu_shot.json") => {
    const source = JSON.stringify(content, null, 2);
    const newline = source.slice(0, 2000).lastIndexOf("\n");
    return (
      `<persisted-output>\nOutput too large (${size(source.length)}). Full output saved to: ` +
      `/home/box/.claude/projects/p/tool-results/${file}\n\nPreview (first 2KB):\n` +
      `${source.slice(0, newline > 1000 ? newline : 2000)}\n...\n</persisted-output>`
    );
  };
  if ((await bind(textResult(big), textEcho(persisted(big)))) !== "ACCEPTED") fail("REWRITE_PERSISTED_REFUSED");
  for (const [code, expected, raw] of [
    ["REWRITE_PERSISTED_ALTERED", textResult(big), persisted(big).replace("line 3 ", "line 9 ")],
    ["REWRITE_PERSISTED_OTHER_FILE", textResult(big), persisted(big, "other.json")],
    ["REWRITE_PERSISTED_OTHER_SIZE", textResult([{ type: "text", text: `${lines}${"!".repeat(200_000)}` }]), persisted(big)],
    [
      "REWRITE_PERSISTED_BELOW_LIMIT",
      textResult([{ type: "text", text: lines.slice(0, 40_000) }]),
      persisted([{ type: "text", text: lines.slice(0, 40_000) }]),
    ],
  ] as const) {
    if ((await bind(expected, textEcho(raw))) !== "BOX_TOOL_ECHO_CONTENT_MISMATCH") fail(code);
  }
  // recovery holds only the journaled hash; it reads the published result file back in chunks and
  // accepts it only when it hashes to the journal, after which the same rewrite is recognized
  const journaled: EchoExpected = { modelToolUseId: "toolu_shot", isError: false, contentHash: hash(big) };
  if ((await bind(journaled, textEcho(persisted(big)))) !== "BOX_TOOL_ECHO_CONTENT_MISMATCH") fail("REWRITE_HASH_ONLY_RELAXED");
  const runDir = `/tmp/ocv5-289-run-${"a".repeat(24)}`;
  const resultFile = (content: unknown, id = "toolu_shot") => {
    const file = Buffer.from(JSON.stringify({ version: 1, modelToolUseId: id, mcpRequestId: 3, content, isError: false }));
    const reads: number[] = [];
    return {
      reads,
      run: async (request: { args: string[] }) => {
        const offset = Number(request.args.at(-1));
        reads.push(offset);
        return { stdout: JSON.stringify({ size: file.length, b64: file.subarray(offset, offset + 700_000).toString("base64") }) };
      },
    };
  };
  const onBox = resultFile(big);
  const [recovered] = await api.published(onBox, runDir, [journaled]);
  if (!recovered || !isDeepStrictEqual(recovered.content, big)) fail("REWRITE_RECOVERY_NO_CONTENT");
  if (onBox.reads.length < 3 || onBox.reads[1] !== 700_000) fail("REWRITE_RECOVERY_NOT_CHUNKED");
  if ((await bind(recovered, textEcho(persisted(big)))) !== "ACCEPTED") fail("REWRITE_RECOVERY_REFUSED");
  for (const [code, exec, cwd] of [
    ["REWRITE_RECOVERY_ALTERED_FILE", resultFile([{ type: "text", text: `${lines}!` }]), runDir],
    ["REWRITE_RECOVERY_FOREIGN_FILE", resultFile(big, "toolu_other"), runDir],
    ["REWRITE_RECOVERY_FOREIGN_DIR", resultFile(big), "/tmp/elsewhere"],
  ] as const) {
    const [same] = await api.published(exec, cwd, [journaled]);
    if (same !== journaled) fail(code);
  }
  // the turn the user was in: the fitted image is published, the CLI echoes it unchanged and the model answers
  const turn = boxContinuation(api, [published], [echoed(image.data), ...FINAL_ANSWER]);
  const answered = await turn
    .round()
    .catch((error: unknown) => fail(`REWRITE_TURN_FAILED_${String((error as { code?: unknown }).code)}`));
  if (!endedWithAnswer(answered, turn)) fail("REWRITE_TURN_NO_ANSWER");
  const longTurn = boxContinuation(api, [textResult(big)], [textEcho(persisted(big)), ...FINAL_ANSWER]);
  if (!endedWithAnswer(await must("REWRITE_PERSISTED_TURN", longTurn.round()), longTurn)) fail("REWRITE_PERSISTED_TURN_NO_ANSWER");
  // an echo of other bytes still ends the round unknown rather than billing an unbound result
  const foreign = boxContinuation(api, [published], [echoed(png(923, 2000)), ...FINAL_ANSWER]);
  if (
    (await codeOf(foreign.round)) !== "BOX_TOOL_ECHO_CONTENT_MISMATCH" ||
    !foreign.sequence.includes("unknown:continuation_echo_rejected") ||
    foreign.sequence.includes("complete")
  ) {
    fail("REWRITE_FOREIGN_ECHO_SETTLED");
  }
  // the launched CLI is told not to truncate MCP results: the client already bounded them
  const launched = boxHost(api, spoolOf([cliInit, ...BRIDGE_CALL]));
  await must("REWRITE_LAUNCH", launched.round());
  if (!(Number(launched.launchEnvironment.MAX_MCP_OUTPUT_TOKENS) >= 4_000_000)) fail("REWRITE_CLI_TRUNCATION_ON");
  return "[ocv5-302-result-rewrite-echo] PASS — a phone screenshot is published fitted and its echo binds byte for byte";
}
