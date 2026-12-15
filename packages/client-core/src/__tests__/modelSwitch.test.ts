import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MODEL_SWITCH_CONTEXT_SAFE_RATIO,
  freshSessionRequiredForSwitch,
  isFreshSessionOnlyModel,
  modelSwitchCompactionReason,
} from "../modelSwitch";
import type { PublicModel } from "../types";

const MODELS: PublicModel[] = [
  { id: "vision-long", supports_vision: true, context_window: 1_000_000 },
  { id: "text-long", supports_vision: false, context_window: 1_000_000 },
  { id: "text-short", supports_vision: false, context_window: 200_000 },
  { id: "gpt-5.6-sol-1m", supports_vision: false, context_window: 1_000_000 },
  { id: "gpt-5.6-sol", supports_vision: false, context_window: null },
  { id: "cursor-opus-5-high", supports_vision: true, context_window: 200_000 },
];

describe("client-core modelSwitch context watermark guards (ODF-03)", () => {
  it("offers compaction for a full Astra 400K session returning to the implicit standard window only", () => {
    const standard = "gpt-6.3-astra";
    const middle = "gpt-6.3-astra-400k";
    const models = [{ id: standard, context_window: null }, { id: middle, context_window: 400_000 }];
    assert.equal(modelSwitchCompactionReason(models, standard, middle, true, 210_000), null);
    assert.equal(modelSwitchCompactionReason(models, middle, standard, true, 500), null);
    assert.equal(modelSwitchCompactionReason(models, middle, standard, true, 310_000)?.contextDowngrade, true);
  });

  it("preserves legacy 4-arg compaction behavior when estimatedContextTokens is omitted", () => {
    assert.deepEqual(modelSwitchCompactionReason(MODELS, "vision-long", "text-short", true), {
      visionDowngrade: true,
      contextDowngrade: true,
    });
    assert.deepEqual(modelSwitchCompactionReason(MODELS, "gpt-5.6-sol-1m", "gpt-5.6-sol", true), {
      visionDowngrade: false,
      contextDowngrade: true,
    });
  });

  it("skips contextDowngrade compaction for short conversations below 75% of targetWindow", () => {
    assert.equal(MODEL_SWITCH_CONTEXT_SAFE_RATIO, 0.75);
    assert.equal(
      modelSwitchCompactionReason(MODELS, "text-long", "text-short", true, 50),
      null,
    );
    assert.equal(
      modelSwitchCompactionReason(MODELS, "gpt-5.6-sol-1m", "gpt-5.6-sol", true, {
        estimatedContextTokens: 150_000,
      }),
      null,
    );
    assert.deepEqual(
      modelSwitchCompactionReason(MODELS, "text-long", "text-short", true, {
        estimatedContextTokens: 150_001,
      }),
      {
        visionDowngrade: false,
        contextDowngrade: true,
      },
    );
    // Vision downgrade still flags even when token watermark is low
    assert.deepEqual(
      modelSwitchCompactionReason(MODELS, "vision-long", "text-short", true, 120),
      {
        visionDowngrade: true,
        contextDowngrade: false,
      },
    );
  });

  it("only requires fresh session for Opus/Fable when estimatedContextTokens exceeds targetWindow * 0.75", () => {
    assert.equal(isFreshSessionOnlyModel("cursor-opus-5-high"), true);
    // Legacy 3-arg call remains strict
    assert.equal(freshSessionRequiredForSwitch("gpt-5.6-sol", "cursor-opus-5-high", true), true);
    // Short 1-message conversation (e.g. 40 tokens) is not blocked
    assert.equal(
      freshSessionRequiredForSwitch("gpt-5.6-sol", "cursor-opus-5-high", true, {
        estimatedContextTokens: 40,
        models: MODELS,
      }),
      false,
    );
    assert.equal(
      freshSessionRequiredForSwitch("gpt-5.6-sol", "cursor-opus-5-high", true, 150_000),
      false,
    );
    // Heavy session exceeding 75% of 200k target window requires fresh session
    assert.equal(
      freshSessionRequiredForSwitch("gpt-5.6-sol", "cursor-opus-5-high", true, {
        estimatedContextTokens: 150_001,
        models: MODELS,
      }),
      true,
    );
  });
});
