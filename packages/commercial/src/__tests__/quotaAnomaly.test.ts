import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  checkUserQuotaAnomaly,
  detectQuotaAnomalyFromStats,
  type QuotaAnomalyQueryRunner,
} from "../billing/quotaAnomaly.js";

describe("quotaAnomaly detector (OCV5-1361)", () => {
  const NOW = Date.UTC(2026, 11, 17, 14, 30, 0);

  test("returns null for normal usage and quiet accounts", () => {
    assert.equal(
      detectQuotaAnomalyFromStats(
        {
          last1hCredits: 120,
          last1hRequests: 4,
          last24hCredits: 900,
          prior7dDailyAvgCredits: 600,
          prior7dActiveDays: 5,
        },
        NOW,
      ),
      null,
    );
    assert.equal(
      detectQuotaAnomalyFromStats(
        {
          last1hCredits: 1_500,
          last1hRequests: 20,
          last24hCredits: 4_000,
          prior7dDailyAvgCredits: 200,
          prior7dActiveDays: 1,
        },
        NOW,
      ),
      null,
    );
  });

  test("uses the absolute threshold when there is no reliable hourly history", () => {
    const anomaly = detectQuotaAnomalyFromStats(
      {
        last1hCredits: 5_200,
        last1hRequests: 60,
        last24hCredits: 5_200,
        prior7dDailyAvgCredits: 0,
        prior7dActiveDays: 0,
        topModel1h: "gpt-6.3-astra",
        topSessionId1h: "web-runaway-1",
      },
      NOW,
    );
    assert.ok(anomaly);
    assert.equal(anomaly.reason, "hourly_spike");
    assert.equal(anomaly.windowLabel, "近 1 小时");
    assert.equal(anomaly.credits, 5_200);
    assert.equal(anomaly.baselineCredits, null);
    assert.equal(anomaly.topModel, "gpt-6.3-astra");
    assert.equal(anomaly.topSessionId, "web-runaway-1");
    assert.match(anomaly.fingerprint, /^hourly_spike:\d+$/);
  });

  test("fires hourly_spike when 1h spend >= 2000 and >= 6x user hourly baseline", () => {
    const anomaly = detectQuotaAnomalyFromStats(
      {
        last1hCredits: 2_400,
        last1hRequests: 35,
        last24hCredits: 2_600,
        // 2400/day -> 100/hour baseline -> 24x ratio
        prior7dDailyAvgCredits: 2_400,
        prior7dActiveDays: 4,
      },
      NOW,
    );
    assert.ok(anomaly);
    assert.equal(anomaly.reason, "hourly_spike");
    assert.equal(anomaly.baselineCredits, 100);
    assert.equal(anomaly.ratio, 24);
  });

  test("does NOT fire hourly_spike on heavy power-user whose 1h spend is near normal baseline", () => {
    const anomaly = detectQuotaAnomalyFromStats(
      {
        last1hCredits: 2_500,
        last1hRequests: 25,
        last24hCredits: 18_000,
        // 24000/day -> 1000/hour baseline -> 2.5x ratio (< 6x) and 24h ratio 0.75x (< 4x)
        prior7dDailyAvgCredits: 24_000,
        prior7dActiveDays: 6,
      },
      NOW,
    );
    assert.equal(anomaly, null);
  });

  test("a busy hour above 5000 is not a spike for a regular heavy user; still check the daily window", () => {
    const stats = {
      last1hCredits: 5_263,
      last1hRequests: 30,
      last24hCredits: 70_000,
      prior7dDailyAvgCredits: 68_400,
      prior7dActiveDays: 7,
    };
    for (const last1hCredits of [5_263, 5_755, 7_442]) {
      assert.equal(detectQuotaAnomalyFromStats({ ...stats, last1hCredits }, NOW), null);
    }
    const daily = detectQuotaAnomalyFromStats({ ...stats, last24hCredits: 273_600 }, NOW);
    assert.equal(daily?.reason, "daily_spike");
    assert.equal(daily?.ratio, 4);
    const surge = detectQuotaAnomalyFromStats({ ...stats, last1hCredits: 17_100 }, NOW);
    assert.equal(surge?.reason, "hourly_spike");
    assert.equal(surge?.ratio, 6);
  });

  test("fires daily_spike when 24h spend >= 8000 and >= 4x established 7d daily average", () => {
    const anomaly = detectQuotaAnomalyFromStats(
      {
        last1hCredits: 600,
        last1hRequests: 10,
        last24hCredits: 9_600,
        prior7dDailyAvgCredits: 1_500,
        prior7dActiveDays: 5,
      },
      NOW,
    );
    assert.ok(anomaly);
    assert.equal(anomaly.reason, "daily_spike");
    assert.equal(anomaly.windowLabel, "近 24 小时");
    assert.equal(anomaly.credits, 9_600);
    assert.equal(anomaly.baselineCredits, 1_500);
    assert.equal(anomaly.ratio, 6.4);
    assert.match(anomaly.fingerprint, /^daily_spike:\d+$/);
  });

  test("checkUserQuotaAnomaly queries usage_records and enriches top model/session only on anomaly", async () => {
    const queries: string[] = [];
    const normalRunner: QuotaAnomalyQueryRunner = {
      async query(sql) {
        queries.push(sql);
        return {
          rows: [
            {
              last_1h_credits: "80",
              last_1h_requests: "3",
              last_24h_credits: "400",
              prior_7d_credits: "2000",
              prior_7d_active_days: "4",
            },
          ] as any,
        };
      },
    };
    assert.equal(await checkUserQuotaAnomaly(normalRunner, "3", NOW), null);
    assert.equal(queries.length, 1, "should not run enrichment query when no anomaly");

    const spikeQueries: string[] = [];
    const spikeRunner: QuotaAnomalyQueryRunner = {
      async query(sql) {
        spikeQueries.push(sql);
        if (spikeQueries.length === 1) {
          return {
            rows: [
              {
                last_1h_credits: "5500",
                last_1h_requests: "42",
                last_24h_credits: "6000",
                prior_7d_credits: "1400",
                prior_7d_active_days: "3",
              },
            ] as any,
          };
        }
        return {
          rows: [{ model: "gpt-6.3-astra", session_id: "web-heavy-loop" }] as any,
        };
      },
    };
    const res = await checkUserQuotaAnomaly(spikeRunner, "3", NOW);
    assert.ok(res);
    assert.equal(spikeQueries.length, 2);
    assert.equal(res.reason, "hourly_spike");
    assert.equal(res.topModel, "gpt-6.3-astra");
    assert.equal(res.topSessionId, "web-heavy-loop");
  });
});
