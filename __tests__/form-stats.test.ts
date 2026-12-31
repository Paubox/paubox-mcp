import { describe, expect, it } from '@jest/globals'
import { formAnalyticsLines, formStatsLines } from '../src/form-stats'

const day = (date: string, start_count: number, completion_count: number, submission_count: number) => ({
  day: date,
  start_count,
  completion_count,
  submission_count,
})

describe('formStatsLines', () => {
  const old = { active_form_count: 34, total_submission_count: 590, submissions_last_7_days: 92 }

  it('adds the week before and the completion rate', () => {
    expect(
      formStatsLines({
        ...old,
        submissions_previous_7_days: 0,
        starts_last_7_days: 100,
        completions_last_7_days: 87,
      }),
    ).toEqual([
      'Active forms: 34',
      'Total submissions: 590',
      'Submissions (last 7 days): 92',
      'Submissions (7 days before that): 0',
      'Completion rate (last 7 days): 87% (87 of 100 starts)',
    ])
  })

  it('never prints undefined for an API without the newer counts', () => {
    expect(formStatsLines(old)).toHaveLength(3)
  })

  it('gives no rate, not 0%, when nobody started', () => {
    const lines = formStatsLines({ ...old, starts_last_7_days: 0, completions_last_7_days: 0 })
    expect(lines[3]).toMatch(/not available/)
  })
})

describe('formAnalyticsLines', () => {
  it('totals the range, works the rate out from the totals and leaves out empty days', () => {
    const lines = formAnalyticsLines({
      from: '2026-12-28',
      to: '2026-12-30',
      days: [day('2026-12-28', 40, 37, 37), day('2026-12-29', 0, 0, 0), day('2026-12-30', 20, 15, 15)],
    })
    expect(lines).toEqual([
      'Range: 2026-12-28 to 2026-12-30 (UTC days)',
      'Starts: 60',
      'Completions: 52',
      'Completion rate: 87% (52 of 60 starts)',
      'Submissions: 52',
      '',
      'Days with activity (day: starts, completions, submissions):',
      '2026-12-28: 40, 37, 37',
      '2026-12-30: 20, 15, 15',
    ])
  })

  it.each([
    ['a range from before starts were counted', '2026-12-01', day('2026-12-30', 2, 2, 2)],
    ['more submissions than completions', '2026-12-30', day('2026-12-30', 2, 2, 5)],
  ])('explains the gap for %s', (_, from, only) => {
    expect(formAnalyticsLines({ from, to: '2026-12-30', days: [only] }).join('\n')).toContain('counted since 2026-12-25')
  })

  it('says so when there is nothing', () => {
    const text = formAnalyticsLines({ from: '2026-12-30', to: '2026-12-30', days: [day('2026-12-30', 0, 0, 0)] }).join('\n')
    expect(text).toContain('No activity in this range.')
    expect(text).toContain('Completion rate: not available')
  })

  it('never goes over 100%', () => {
    const text = formAnalyticsLines({ from: '2026-12-30', to: '2026-12-30', days: [day('2026-12-30', 1, 2, 2)] }).join('\n')
    expect(text).toContain('100%')
  })
})
