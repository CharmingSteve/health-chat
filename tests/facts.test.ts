import { describe, expect, it } from "vitest";
import {
  appleTrendSql,
  APPLE_WORKOUT_FACTS_SQL,
  FACTS_SQL,
  formatAppleSleepVitals,
  formatFacts,
  appleTrendTypes,
  needsAppleWorkoutFacts,
} from "../src/facts.js";
import { validateSql } from "../src/query.js";

describe("verified diet figures", () => {
  it("the fixed summary query passes the same checks as any model query", () => {
    expect(validateSql(FACTS_SQL).ok).toBe(true);
    expect(validateSql(appleTrendSql("sleep vitals") ?? "").ok).toBe(true);
    expect(validateSql(APPLE_WORKOUT_FACTS_SQL).ok).toBe(true);
  });

  it("selects the fixed sleep-vitals query only for relevant questions", () => {
    expect(appleTrendTypes("Was I getting sicker during my sleep last week?")).toContain("hrv_sdnn");
    expect(appleTrendTypes("Do I have a limp in my gait?")).toContain("walking_asymmetry_percentage");
    expect(appleTrendTypes("How much did my diet cost last week?")).toBeNull();
    expect(needsAppleWorkoutFacts("Calories burned while skateboarding versus CrossFit")).toBe(true);
  });

  it("formats bounded Apple Sleep and vitals aggregates without requiring another query", () => {
    const text = formatAppleSleepVitals({
      ok: true, sql_run: "", row_count: 1, truncated: false, bytes_scanned: 1,
      columns: ["local_day", "type", "unit", "samples", "avg_value", "min_value", "max_value", "sleep_hours", "latest_received_at"],
      rows: [["2026-11-27", "hrv_sdnn", "ms", "27", "50.37", "9.97", "89.46", null, "2026-11-28T00:00:00Z"]],
    }, new Date("2026-11-29T00:00:00Z"));
    expect(text).toContain("Do not query raw apple_sync_metrics rows again");
    expect(text).toContain("2026-11-27 hrv_sdnn: avg 50.37 ms");
  });
  it("formats the single row as exact figures", () => {
    const text = formatFacts({
      ok: true, sql_run: "", row_count: 1, truncated: false, bytes_scanned: 0, error: undefined,
      columns: ["tracked_days", "first_day", "last_day", "complete_days", "partial_days", "missing_days", "avg_intake_all_days", "avg_burn_all_days", "avg_net_all_days", "avg_net_complete_days", "days_in_complete_average"],
      rows: [["176", "2025-05-01", "2026-11-16", "161", "14", "1", "2192.7", "2039.1", "153.7", "178.8", "161"]],
    });
    expect(text).toContain("Tracked days: 176 (from 2025-05-01 to 2026-11-16)");
    expect(text).toContain("Complete: 161; partial: 14; missing: 1");
    expect(text).toContain("Average net, complete days only (161 days): 178.8 kcal");
  });
  it("says it is unavailable instead of guessing when the query fails", () => {
    const text = formatFacts({ ok: false, columns: [], rows: [], row_count: 0, truncated: false, bytes_scanned: 0, sql_run: "", error: "Athena rejected" });
    expect(text).toContain("(unavailable: Athena rejected)");
  });
});
