import type { QueryResult } from "./query.js";

// Headline diet figures, computed by the database for every question. The model is told to quote these,
// not to recompute them, so counts and averages cannot drift from what is stored.
export const FACTS_SQL = `SELECT count(*) AS tracked_days, min(day) AS first_day, max(day) AS last_day,
  count_if(completeness = 'complete') AS complete_days, count_if(completeness = 'partial') AS partial_days,
  count_if(completeness = 'missing') AS missing_days,
  round(avg(intake), 1) AS avg_intake_all_days, round(avg(burn_effective), 1) AS avg_burn_all_days,
  round(avg(intake - burn_effective), 1) AS avg_net_all_days,
  round(avg(CASE WHEN net_reliable THEN intake - burn_effective END), 1) AS avg_net_complete_days,
  count_if(net_reliable) AS days_in_complete_average
FROM (SELECT d.day, d.completeness, d.net_reliable, d.burn_effective, COALESCE(SUM(e.calories), 0) AS intake
  FROM diet_days d LEFT JOIN diet_entries e ON e.day = d.day AND NOT e.superseded
  GROUP BY d.day, d.completeness, d.net_reliable, d.burn_effective)`;

const APPLE_TREND_INTENTS: { pattern: RegExp; types: string[] }[] = [
  {
    pattern: /\b(sleep|vitals|hrv|respirat|oxygen|sicker|sick|temperature|resting heart|better)\b/i,
    types: ["hrv_sdnn", "respiratory_rate", "resting_heart_rate", "walking_heart_rate_average", "sleep_analysis", "oxygen_saturation", "apple_sleeping_wrist_temperature"],
  },
  {
    pattern: /\b(gait|limp|mobility|walking|steadiness|stride|asymmetr|stairs?)\b/i,
    types: ["walking_speed", "walking_step_length", "walking_asymmetry_percentage", "walking_double_support_percentage", "apple_walking_steadiness", "running_stride_length", "running_ground_contact_time", "stair_ascent_speed", "stair_descent_speed", "step_count", "distance_walking_running"],
  },
  {
    pattern: /\b(weight|body fat|lean body|bmi|body mass|mass)\b/i,
    types: ["body_mass", "body_fat_percentage", "lean_body_mass", "body_mass_index", "waist_circumference"],
  },
  {
    pattern: /\b(active energy|basal energy|burned|calories|exercise)\b/i,
    types: ["active_energy", "basal_energy", "apple_exercise_time", "apple_move_time", "apple_stand_time", "step_count"],
  },
  {
    pattern: /\b(vo2|cardio fitness|heart rate|recovery|pulse)\b/i,
    types: ["vo2_max", "heart_rate", "resting_heart_rate", "walking_heart_rate_average", "heart_rate_recovery_one_minute", "hrv_sdnn"],
  },
];

export function appleTrendTypes(question: string): string[] | null {
  const matched = APPLE_TREND_INTENTS.filter((intent) => intent.pattern.test(question));
  if (!matched.length) return null;
  return [...new Set(matched.flatMap((intent) => intent.types))];
}

export function appleTrendSql(question: string): string | null {
  const types = appleTrendTypes(question);
  if (!types) return null;
  const list = types.map((type) => `'${type}'`).join(", ");
  return `SELECT
  date_format(from_iso8601_timestamp(start_at) AT TIME ZONE 'Asia/Jerusalem', '%Y-%m-%d') AS local_day,
  type, unit, count(*) AS samples,
  round(avg(CASE WHEN type <> 'sleep_analysis' THEN value END), 2) AS avg_value,
  round(min(CASE WHEN type <> 'sleep_analysis' THEN value END), 2) AS min_value,
  round(max(CASE WHEN type <> 'sleep_analysis' THEN value END), 2) AS max_value,
  round(sum(CASE WHEN type = 'sleep_analysis' THEN value ELSE 0 END) / 3600, 2) AS sleep_hours,
  max(received_at) AS latest_received_at
FROM apple_sync_metrics
WHERE type IN (${list})
  AND from_iso8601_timestamp(start_at) >= date_add('day', -8, current_timestamp)
GROUP BY date_format(from_iso8601_timestamp(start_at) AT TIME ZONE 'Asia/Jerusalem', '%Y-%m-%d'), type, unit
ORDER BY local_day, type`;
}

export function needsAppleWorkoutFacts(question: string): boolean {
  return /\b(workout|skate|skateboard|skating|crossfit|cross training|run|running|cycling|swim|rowing|elliptical|yoga|hiking|sport|exercise|training|calories burned)\b/i.test(question);
}

export const APPLE_WORKOUT_FACTS_SQL = `WITH workouts AS (
  SELECT
    id,
    activity_type,
    start_at,
    end_at,
    duration_seconds,
    total_energy_kcal,
    active_energy_kcal,
    distance_meters
  FROM apple_sync_workouts
  WHERE from_iso8601_timestamp(start_at) >= date_add('day', -8, current_timestamp)
), heart_rate AS (
  SELECT value, start_at AS sample_at
  FROM apple_sync_metrics
  WHERE type = 'heart_rate'
    AND from_iso8601_timestamp(start_at) >= date_add('day', -8, current_timestamp)
),
workout_summary AS (
  SELECT
    w.id,
    w.activity_type,
    date_format(from_iso8601_timestamp(w.start_at) AT TIME ZONE 'Asia/Jerusalem', '%Y-%m-%d') AS local_day,
    w.duration_seconds,
    w.active_energy_kcal,
    w.total_energy_kcal,
    w.distance_meters,
    avg(h.value) AS avg_heart_rate,
    min(h.value) AS min_heart_rate,
    max(h.value) AS max_heart_rate,
    count(h.value) AS heart_rate_samples
  FROM workouts w
  LEFT JOIN heart_rate h
    ON from_iso8601_timestamp(h.sample_at) >= from_iso8601_timestamp(w.start_at)
   AND from_iso8601_timestamp(h.sample_at) <= from_iso8601_timestamp(w.end_at)
  GROUP BY w.id, w.activity_type, w.start_at, w.duration_seconds,
    w.active_energy_kcal, w.total_energy_kcal, w.distance_meters
)
SELECT
  local_day,
  activity_type,
  count(*) AS workouts,
  round(sum(duration_seconds) / 60, 2) AS duration_minutes,
  round(sum(COALESCE(active_energy_kcal, 0)), 1) AS active_energy_kcal,
  round(sum(COALESCE(total_energy_kcal, 0)), 1) AS total_energy_kcal,
  round(sum(COALESCE(distance_meters, 0)), 1) AS distance_meters,
  round(sum(avg_heart_rate * heart_rate_samples) / nullif(sum(heart_rate_samples), 0), 1) AS avg_heart_rate,
  round(min(min_heart_rate), 1) AS min_heart_rate,
  round(max(max_heart_rate), 1) AS max_heart_rate,
  sum(heart_rate_samples) AS heart_rate_samples
FROM workout_summary
GROUP BY local_day, activity_type
ORDER BY local_day, activity_type`;

/** Turns the one result row into text for the model. Returns an explanation instead of guessing when the query failed. */
export function formatFacts(result: QueryResult): string {
  const header = "Verified diet figures (computed by the database just now; quote these exactly for totals and averages):";
  if (!result.ok || result.rows.length === 0) return `${header}\n(unavailable: ${result.error ?? "no rows"})`;
  const row = Object.fromEntries(result.columns.map((c, i) => [c, result.rows[0]?.[i] ?? null]));
  return [
    header,
    `- Tracked days: ${row.tracked_days} (from ${row.first_day} to ${row.last_day})`,
    `- Complete: ${row.complete_days}; partial: ${row.partial_days}; missing: ${row.missing_days}`,
    `- Average intake, all tracked days: ${row.avg_intake_all_days} kcal; average burn: ${row.avg_burn_all_days} kcal`,
    `- Average net, all tracked days: ${row.avg_net_all_days} kcal`,
    `- Average net, complete days only (${row.days_in_complete_average} days): ${row.avg_net_complete_days} kcal`,
  ].join("\n");
}

export function formatAppleSleepVitals(result: QueryResult, today = new Date()): string {
  const header = [
    "Verified Apple trend daily figures (computed by the database just now):",
    `- Analysis scope: the eight local days ending ${today.toISOString().slice(0, 10)}; timestamps are grouped in Asia/Jerusalem.`,
    "- The rows are already deduplicated. Do not query raw apple_sync_metrics rows again to widen, enumerate, or recalculate this answer.",
    "- Do not interpret these measurements as a diagnosis or classify sickness from them.",
  ].join("\n");
  if (!result.ok) return `${header}\n- Unavailable: ${result.error ?? "unknown query error"}`;
  if (!result.rows.length) return `${header}\n- No selected sleep/vitals measurements were found.`;
  const columns = result.columns;
  const lines = result.rows.map((values) => {
    const row = Object.fromEntries(columns.map((column, index) => [column, values[index] ?? null]));
    if (row.type === "sleep_analysis") {
      return `- ${row.local_day} sleep: ${row.sleep_hours} hours across ${row.samples} segments; latest arrival ${row.latest_received_at}.`;
    }
    return `- ${row.local_day} ${row.type}: avg ${row.avg_value} ${row.unit}; range ${row.min_value}-${row.max_value}; samples ${row.samples}; latest arrival ${row.latest_received_at}.`;
  });
  return [header, ...lines].join("\n");
}

export function formatAppleWorkoutFacts(result: QueryResult, today = new Date()): string {
  const header = [
    "Verified Apple workout daily figures (computed by the database just now):",
    `- Analysis scope: workouts in the eight days ending ${today.toISOString().slice(0, 10)}; heart rate includes samples occurring inside each workout interval.`,
    "- The workout rows are already deduplicated and grouped by day/activity. Do not query raw Apple Sync workout or heart-rate rows again for this answer.",
  ].join("\n");
  if (!result.ok) return `${header}\n- Unavailable: ${result.error ?? "unknown query error"}`;
  if (!result.rows.length) return `${header}\n- No workouts were found in this period.`;
  const lines = result.rows.map((values) => {
    const row = Object.fromEntries(result.columns.map((column, index) => [column, values[index] ?? null]));
    return [
      `- ${row.local_day} ${row.activity_type}: ${row.workouts} workout(s), ${row.duration_minutes} min,`,
      `active ${row.active_energy_kcal} kcal, total ${row.total_energy_kcal} kcal, distance ${row.distance_meters} m,`,
      `heart rate avg ${row.avg_heart_rate} bpm (range ${row.min_heart_rate}-${row.max_heart_rate}; ${row.heart_rate_samples} samples).`,
    ].join(" ");
  });
  return [header, ...lines].join("\n");
}
