// The text of get_form_stats and get_form_analytics, shared by both builds (the hosted server
// reaches it through lib/form-stats.ts). Imports no sibling modules, like src/project-config.ts.

/** The three counts older API versions send; the rest arrived with pb_rforms v1.22.0. */
export type FormStats = {
  active_form_count: number
  total_submission_count: number
  submissions_last_7_days: number
  submissions_previous_7_days?: number
  starts_last_7_days?: number
  completions_last_7_days?: number
}

export type FormDayCounts = {
  day: string
  start_count: number
  completion_count: number
  submission_count: number
}

export type FormAnalytics = {
  /** UTC days, both included. */
  from: string
  to: string
  /** Every day in the range, oldest first. */
  days: FormDayCounts[]
}

const STARTS_COUNTED_SINCE = '2026-12-25'
const NOT_COUNTED_NOTE =
  'Starts and completions have been counted since 2026-12-25, on the public form page only, so submissions can be higher than completions.'

export const GET_FORM_STATS_DESCRIPTION =
  'Get aggregate Paubox Forms statistics across all of a customer\'s forms: active forms, total submissions, submissions in the last 7 days compared with the 7 days before, and the last 7 days\' completion rate. For one form, use get_form_analytics.'

export const GET_FORM_ANALYTICS_DESCRIPTION =
  'Get one Paubox Form\'s starts, completions, completion rate and submissions, in total and for each day. Use it to see how a form is doing or whether people start it without finishing. A start is the first answer someone enters on the public form page. It can\'t say which question people stop at. Get the form\'s ID from list_forms.'

export const ANALYTICS_FROM_DESCRIPTION =
  'First UTC day, YYYY-MM-DD, included. Defaults to 29 days before `to`. A range can cover at most 366 days.'
export const ANALYTICS_TO_DESCRIPTION = 'Last UTC day, YYYY-MM-DD, included. Defaults to today.'
export const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/** Capped at 100%: a form started before midnight or before a range can complete inside it. */
function completionRate(completions: number, starts: number): string {
  if (starts <= 0) return 'not available, because no starts were counted in this period'
  return `${Math.min(100, Math.round((100 * completions) / starts))}% (${completions} of ${starts} starts)`
}

/** One `label: value` per line, so each build can add its own heading. */
export function formStatsLines(stats: FormStats): string[] {
  const lines = [
    `Active forms: ${stats.active_form_count}`,
    `Total submissions: ${stats.total_submission_count}`,
    `Submissions (last 7 days): ${stats.submissions_last_7_days}`,
  ]
  if (stats.submissions_previous_7_days !== undefined) {
    lines.push(`Submissions (7 days before that): ${stats.submissions_previous_7_days}`)
  }
  if (stats.starts_last_7_days !== undefined && stats.completions_last_7_days !== undefined) {
    lines.push(
      `Completion rate (last 7 days): ${completionRate(stats.completions_last_7_days, stats.starts_last_7_days)}`,
    )
  }
  return lines
}

export function formAnalyticsLines({ from, to, days }: FormAnalytics): string[] {
  const sum = (key: 'start_count' | 'completion_count' | 'submission_count') =>
    days.reduce((total, day) => total + day[key], 0)
  const starts = sum('start_count')
  const completions = sum('completion_count')
  const lines = [
    `Range: ${from} to ${to} (UTC days)`,
    `Starts: ${starts}`,
    `Completions: ${completions}`,
    `Completion rate: ${completionRate(completions, starts)}`,
    `Submissions: ${sum('submission_count')}`,
  ]

  // A year of empty days would bury the ones that say something.
  const active = days.filter((day) => day.start_count || day.completion_count || day.submission_count)
  if (active.length === 0) {
    lines.push('', 'No activity in this range.')
  } else {
    lines.push('', 'Days with activity (day: starts, completions, submissions):')
    for (const day of active) {
      lines.push(`${day.day}: ${day.start_count}, ${day.completion_count}, ${day.submission_count}`)
    }
  }
  if (from < STARTS_COUNTED_SINCE || sum('submission_count') > completions) lines.push('', NOT_COUNTED_NOTE)
  return lines
}
