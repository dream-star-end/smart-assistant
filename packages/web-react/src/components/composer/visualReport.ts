// Derive the visual outcome from the two independent run records. Never display
// application labels, free text or paths from external evidence.
export function visualSummary(data: unknown) {
  function check(ok: unknown): asserts ok { if (!ok) throw Error("视觉报告无效"); }
  function obj(x: unknown) {
    check(x && typeof x === "object" && !Array.isArray(x));
    return x as Record<string, unknown>;
  }
  function digest(x: unknown) { check(typeof x === "string" && /^[a-f0-9]{64}$/.test(x)); return x; }
  function count(x: unknown, limit: number) {
    check(typeof x === "number" && Number.isSafeInteger(x) && x >= 0 && x <= limit);
    return x;
  }
  const input = obj(data);
  check(input.schema === "clarvy.visual/1" && Array.isArray(input.attempts) &&
    input.attempts.length >= 1 && input.attempts.length <= 3);
  digest(input.specSha256); digest(input.referenceSha256);
  const seen = new Set<string>();
  function once(x: unknown) {
    const id = digest(x);
    check(!seen.has(id));
    seen.add(id);
  }
  let signature = "";
  const attempts = input.attempts.map((raw: unknown) => {
    const item = obj(raw);
    once(item.sourceSha256); once(item.apkSha256);
    check(Array.isArray(item.samples) && item.samples.length === 2);
    const results = item.samples.map((value: unknown) => {
      const sample = obj(value);
      once(sample.batchSha256); digest(sample.imageSha256);
      check(Array.isArray(sample.checks) && sample.checks.length > 0 && sample.checks.length <= 12);
      const ids = new Set<string>();
      const checks = sample.checks.map((c: unknown) => {
        const row = obj(c);
        check(typeof row.id === "string" && /^[a-z][a-z0-9_]{0,31}$/.test(row.id) && !ids.has(row.id));
        ids.add(row.id);
        const pixels = count(row.pixels, 2160 * 3840);
        check(pixels >= 64);
        const changed = count(row.changed, pixels), limit = count(row.maxBps, 1000);
        check(row.passed === (changed * 10000 <= pixels * limit));
        return { id: row.id, pixels, limit, passed: row.passed };
      });
      const key = JSON.stringify(checks.map(c => [c.id, c.pixels, c.limit]));
      if (!signature) signature = key;
      check(signature === key);
      return checks;
    });
    check(JSON.stringify(results[0]) === JSON.stringify(results[1]));
    const passed = results[0].filter(x => x.passed).length, total = results[0].length;
    check(item.state === (passed === total ? "passed" : "failed"));
    return { passed, total, ok: passed === total };
  });
  const last = attempts[attempts.length - 1];
  check(attempts.slice(0, -1).every(a => !a.ok) && input.state === (last.ok ? "passed" : "failed"));
  return { attempts, ok: last.ok, fixed: last.ok && attempts.length > 1 };
}
