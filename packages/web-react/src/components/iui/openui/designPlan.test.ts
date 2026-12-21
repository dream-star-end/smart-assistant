import { describe, expect, it } from "vitest";
import { normalizeDesignPlan, planLayout, stateDiff } from "./designPlan";
import { evaluateDesignPlan } from "./quality";

describe("semantic UI plan", () => {
  it("normalizes a bounded plan without carrying DOM state", () => {
    const plan = normalizeDesignPlan({
      version: 1, intent: "compare", density: "comfortable", title: "  对比  ",
      components: ["Metric", "Metric", "CompareTrend"], responsive: true, reducedMotion: true,
    });
    expect(plan).toEqual({
      version: 1, intent: "compare", density: "comfortable", title: "对比",
      components: ["Metric", "CompareTrend"], responsive: true, reducedMotion: true,
    });
    expect(planLayout(plan!)).toEqual({ layout: "split", columns: 2 });
  });

  it("returns only changed scalar state", () => {
    expect(stateDiff({ $step: 1, $name: "A" }, { $step: 2, $name: "A", extra: true })).toEqual({ $step: 2 });
  });

  it("caps context and rejects malformed plans", () => {
    expect(stateDiff({ $n: 1, $s: "", $a: false }, {
      $n: Infinity, $s: "x".repeat(241), $a: { dom: 1 }, $unknown: "leak",
    })).toEqual({});
    expect(normalizeDesignPlan({ version: 1, intent: "answer", density: "compact", components: Array(33).fill("Text") })).toBeNull();
    expect(normalizeDesignPlan({ version: 1, intent: "answer", density: "compact", components: ["Metric"], css: "color:red" })).toBeNull();
    expect(normalizeDesignPlan({ version: 1, intent: "answer", density: "compact", components: ["<script>"] })).toBeNull();
  });
});

describe("deterministic quality report", () => {
  it("scores a safe plan and warns about non-default flags", () => {
    const report = evaluateDesignPlan({ version: 1, intent: "explore", density: "spacious", components: ["AdaptiveLayout"], responsive: false, reducedMotion: false });
    expect(report.ok).toBe(true);
    expect(report.score).toBe(80);
    expect(report.issues.map((issue) => issue.code)).toEqual(["responsive", "motion"]);
  });
});
