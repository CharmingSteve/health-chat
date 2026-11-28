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

export const APPLE_WORKOUT_FACTS_SQL = `WITH legacy_stats AS (
  SELECT
    activity_type,
    parse_datetime(start_date, 'yyyy-MM-dd HH:mm:ss Z') AS start_ts,
    CASE duration_unit
      WHEN 'min' THEN duration * 60
      WHEN 'h' THEN duration * 3600
      ELSE duration
    END AS duration_seconds,
    CASE WHEN total_energy_unit IN ('Cal', 'kcal') THEN total_energy ELSE null END AS total_energy_kcal,
    CASE WHEN total_distance_unit = 'km' THEN total_distance * 1000
         WHEN total_distance_unit = 'm' THEN total_distance ELSE null END AS distance_meters,
    max(CASE WHEN json_extract_scalar(stat, '$.type') = 'HKQuantityTypeIdentifierActiveEnergyBurned'
      THEN cast(json_extract_scalar(stat, '$.sum') AS double) END) AS active_energy_kcal,
    max(CASE WHEN json_extract_scalar(stat, '$.type') = 'HKQuantityTypeIdentifierHeartRate'
      THEN cast(json_extract_scalar(stat, '$.average') AS double) END) AS avg_heart_rate,
    max(CASE WHEN json_extract_scalar(stat, '$.type') = 'HKQuantityTypeIdentifierHeartRate'
      THEN cast(json_extract_scalar(stat, '$.minimum') AS double) END) AS min_heart_rate,
    max(CASE WHEN json_extract_scalar(stat, '$.type') = 'HKQuantityTypeIdentifierHeartRate'
      THEN cast(json_extract_scalar(stat, '$.maximum') AS double) END) AS max_heart_rate
  FROM apple_workouts
  , UNNEST(CAST(json_parse(statistics) AS array(json))) AS stats(stat)
  GROUP BY activity_type, start_date, end_date, duration, duration_unit,
    total_energy, total_energy_unit, total_distance, total_distance_unit
), legacy_workouts AS (
  SELECT
    activity_type,
    start_ts,
    duration_seconds,
    total_energy_kcal,
    active_energy_kcal,
    distance_meters,
    avg_heart_rate,
    min_heart_rate,
    max_heart_rate,
    'manual_export' AS data_source
  FROM legacy_stats
), current_workouts AS (
  SELECT
    activity_type,
    from_iso8601_timestamp(start_at) AS start_ts,
    duration_seconds,
    total_energy_kcal,
    active_energy_kcal,
    distance_meters
    ,
    cast(json_extract_scalar(json_parse(metadata_json), '$.average_heart_rate_bpm') AS double) AS avg_heart_rate,
    null AS min_heart_rate,
    cast(json_extract_scalar(json_parse(metadata_json), '$.max_heart_rate_bpm') AS double) AS max_heart_rate,
    'healthsync' AS data_source
  FROM apple_sync_workouts
),
all_workouts AS (
  SELECT * FROM legacy_workouts
  UNION ALL
  SELECT * FROM current_workouts
),
normalized AS (
  SELECT
    CASE
      WHEN lower(activity_type) LIKE '%skating%' THEN 'skateboarding/skating'
      WHEN lower(activity_type) LIKE '%cross%' THEN 'CrossFit/cross training'
      ELSE activity_type
    END AS normalized_type,
    *
  FROM all_workouts
),
ranked AS (
  SELECT *, row_number() OVER (PARTITION BY normalized_type ORDER BY start_ts DESC) AS recency_rank
  FROM normalized
)
SELECT
  normalized_type AS activity_type,
  max(date_format(start_ts AT TIME ZONE 'Asia/Jerusalem', '%Y-%m-%d')) AS latest_workout_day,
  min(date_format(start_ts AT TIME ZONE 'Asia/Jerusalem', '%Y-%m-%d')) AS earliest_workout_day,
  array_join(array_distinct(array_agg(data_source)), ', ') AS data_sources,
  count(*) AS workouts,
  round(sum(duration_seconds) / 60, 2) AS duration_minutes,
  round(sum(COALESCE(active_energy_kcal, 0)), 1) AS active_energy_kcal,
  round(sum(COALESCE(total_energy_kcal, 0)), 1) AS total_energy_kcal,
  round(sum(COALESCE(distance_meters, 0)), 1) AS distance_meters,
  round(avg(avg_heart_rate), 1) AS avg_heart_rate,
  round(min(min_heart_rate), 1) AS min_heart_rate,
  round(max(max_heart_rate), 1) AS max_heart_rate,
  count(avg_heart_rate) AS heart_rate_samples
FROM ranked
WHERE recency_rank <= 10
GROUP BY normalized_type
ORDER BY max(start_ts) DESC, activity_type`;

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
    "Verified Apple workout comparison figures (computed by the database just now):",
    `- Analysis scope: each activity uses its ten most recent workouts across HealthSync and the manual Apple export, checked on ${today.toISOString().slice(0, 10)}.`,
    "- Heart rate averages come from Apple workout statistics and are already aggregated by activity. Do not recompute averages or query raw workout rows again for this answer.",
  ].join("\n");
  if (!result.ok) return `${header}\n- Unavailable: ${result.error ?? "unknown query error"}`;
  if (!result.rows.length) return `${header}\n- No workouts were found in this period.`;
  const lines = result.rows.map((values) => {
    const row = Object.fromEntries(result.columns.map((column, index) => [column, values[index] ?? null]));
    return [
      `- ${row.activity_type}: ${row.workouts} most-recent workout(s), ${row.earliest_workout_day} through ${row.latest_workout_day}, sources ${row.data_sources}, ${row.duration_minutes} min,`,
      `active ${row.active_energy_kcal} kcal, total ${row.total_energy_kcal} kcal, distance ${row.distance_meters} m,`,
      `heart rate avg ${row.avg_heart_rate} bpm (range ${row.min_heart_rate}-${row.max_heart_rate}; ${row.heart_rate_samples} workouts with HR).`,
    ].join(" ");
  });
  return [header, ...lines].join("\n");
}
