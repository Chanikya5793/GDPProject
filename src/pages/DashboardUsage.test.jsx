import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { summarizeUsage, UsageSummary } from './Dashboard'

function days(prompts) {
  return prompts.map((count, index) => ({
    date: `2026-11-${String(index + 1).padStart(2, '0')}`, prompts: count,
    confirmed: count > 1 ? 1 : 0, rejected: 0,
  }))
}

describe('Bobby usage summary', () => {
  it('splits the last week from the month and keeps a 14-day strip', () => {
    const summary = summarizeUsage(days([...Array(23).fill(1), 0, 2, 0, 3, 0, 0, 4]))
    expect(summary.week).toBe(9)
    expect(summary.month).toBe(32)
    expect(summary.confirmed).toBe(3)
    expect(summary.strip).toHaveLength(14)
  })

  it('handles an account with no usage yet', () => {
    const summary = summarizeUsage(days(Array(30).fill(0)))
    render(<UsageSummary summary={summary} />)
    expect(screen.getByText('0')).toBeInTheDocument()
    expect(screen.getByText('prompts in the last 7 days')).toBeInTheDocument()
    expect(screen.getByText(/0 in 30 days · 0 changes confirmed/)).toBeInTheDocument()
  })

  it('draws one bar per day with a readable label', () => {
    const { container } = render(<UsageSummary summary={summarizeUsage(days([1, 0, 5]))} />)
    expect(container.querySelectorAll('rect')).toHaveLength(3)
    expect(screen.getByRole('img', { name: 'Prompts per day for the last 3 days' })).toBeInTheDocument()
    expect(screen.getByText('6 in 30 days · 1 change confirmed')).toBeInTheDocument()
  })
})
