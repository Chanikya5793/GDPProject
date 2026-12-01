import { useEffect, useRef } from 'react'

const EVENT = 'planner:changed'

/** Tell every open page that records or tags changed outside its own forms,
 * e.g. a Bobby change the student just confirmed. */
export function notifyPlannerChanged(detail = {}) {
  window.dispatchEvent(new CustomEvent(EVENT, { detail }))
}

/** Run `reload` when another part of the app changes planner data, and when
 * the tab comes back into view (another tab or the phone may have changed it). */
export function usePlannerRefresh(reload) {
  const latest = useRef(reload)
  useEffect(() => { latest.current = reload })
  useEffect(() => {
    const run = () => { void latest.current() }
    const onVisible = () => { if (document.visibilityState === 'visible') run() }
    window.addEventListener(EVENT, run)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener(EVENT, run)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])
}
