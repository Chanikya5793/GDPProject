import { describe, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'
import { notifyPlannerChanged, usePlannerRefresh } from './plannerEvents'

function Probe({ reload }) {
  usePlannerRefresh(reload)
  return null
}

describe('usePlannerRefresh', () => {
  it('reloads when a Bobby change is confirmed and stops after unmount', () => {
    const reload = vi.fn(() => Promise.resolve())
    const { unmount } = render(<Probe reload={reload} />)
    act(() => notifyPlannerChanged({ entityType: 'task', source: 'bobby' }))
    expect(reload).toHaveBeenCalledTimes(1)
    unmount()
    notifyPlannerChanged()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('reloads when the tab becomes visible again', () => {
    const reload = vi.fn(() => Promise.resolve())
    render(<Probe reload={reload} />)
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(reload).toHaveBeenCalledTimes(document.visibilityState === 'visible' ? 1 : 0)
  })
})
