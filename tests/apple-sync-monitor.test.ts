import { describe, expect, it } from "vitest";
import { intakeIsStale, shouldSkipAlert, localCalendarState } from "../src/apple-sync-monitor.js";

describe("Apple Sync freshness alerts", () => {
  it("suppresses alerts throughout Friday and Saturday in Asia/Jerusalem", () => {
    expect(shouldSkipAlert(new Date("2026-11-27T00:00:00.000Z"))).toBe(true);
    expect(shouldSkipAlert(new Date("2026-11-28T21:59:59.000Z"))).toBe(true);
    expect(shouldSkipAlert(new Date("2026-11-28T22:00:00.000Z"))).toBe(false);
  });

  it("uses the local calendar date rather than UTC near midnight", () => {
    expect(localCalendarState(new Date("2026-11-28T22:30:00.000Z"))).toEqual({
      day: "2026-11-29",
      weekday: "Sunday",
    });
  });

  it("alerts after 36 hours and treats the boundary as fresh", () => {
    const now = new Date("2026-11-29T12:00:00.000Z");
    expect(intakeIsStale(new Date("2026-11-28T00:00:00.000Z"), now)).toBe(false);
    expect(intakeIsStale(new Date("2026-11-27T23:59:59.000Z"), now)).toBe(true);
    expect(intakeIsStale(null, now)).toBe(true);
  });
});
