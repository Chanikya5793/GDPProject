import TagPicker from '../components/TagPicker'
import TagChips from '../components/TagChips'
import { getTags } from '../api/tags'

import { useState, useEffect, useRef } from 'react'
import { useAuth } from '../context/AuthContext'
import { useSettings } from '../context/SettingsContext'
import { getTasks, createTask, updateTask, deleteTask, toggleTask, batchUpdateTasks } from '../api/tasks'
import { createReminder } from '../api/reminders'
import { getCategories } from '../api/categories'

import { Pencil, Trash2, List, LayoutGrid, Check, X, Bell, ChevronDown, AlertTriangle, Shuffle, ShieldCheck, Pin } from 'lucide-react'
import RepeatBadge from '../components/RepeatBadge'
import ConfirmDialog from '../components/ConfirmDialog'
import AskAiButton from '../components/AskAiButton'
import { getDaysUntilDue, getEffectivePriority } from '../utils/priority'
import { DEFAULT_DAILY_TASK_LIMIT, detectOverloadedDays, suggestReschedule } from '../utils/schedule'
import { groupTasksByDate } from '../utils/taskGroups'
import '../css/Tasks.css'
import LoadFailed from '../components/LoadFailed'
import SubmitButton, { SubmitError, useSubmit } from '../components/SubmitButton'
import { usePlannerRefresh } from '../api/plannerEvents'

// ─── date helpers ────────────────────────────────────────────────────────────

function localDateStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function today() { return localDateStr() }

function formatDate(dateStr) {
  if (!dateStr) return ''
  const todayStr = today()
  const tom = new Date(); tom.setDate(tom.getDate() + 1)
  const tomorrowStr = localDateStr(tom)
  if (dateStr === todayStr) return 'Today'
  if (dateStr === tomorrowStr) return 'Tomorrow'
  // A date in another year needs it, or last October's overdue work reads as this week's.
  const year = dateStr.slice(0, 4) === todayStr.slice(0, 4) ? undefined : 'numeric'
  return new Date(dateStr + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year })
}

function friendlyDate(dateStr) {
  const d = getDaysUntilDue(dateStr)
  if (d < 0) return 'Overdue'
  if (d === 0) return 'Today'
  if (d === 1) return 'Tomorrow'
  return new Date(dateStr + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
}

function formatTime(t) {
  if (!t) return ''
  const [h, m] = t.split(':')
  const hour = parseInt(h)
  return `${hour % 12 || 12}:${m} ${hour >= 12 ? 'PM' : 'AM'}`
}

// ─── priority escalation ─────────────────────────────────────────────────────
// getDaysUntilDue + getEffectivePriority live in ../utils/priority (shared with
// the Dashboard) so deadline escalation stays consistent across both views.

const PRIO_ORDER = { high: 0, medium: 1, low: 2 }

// ─── existing UI helpers (unchanged) ─────────────────────────────────────────

const PRIORITY_STYLES = {
  high:   { bg: '#FFA6A6', border: '#E68E8E' },
  medium: { bg: '#FFEFB5', border: '#F4DAB2' },
  low:    { bg: '#E2FFAF', border: '#CEFFB0' },
  // overdue tasks render in a muted gray (past-due); the red left border + ⚠ still flag them
  escalated: { bg: '#E5E7EB', border: '#D1D5DB' },
}
const DONE_STYLE = { bg: '#F9FAFB', border: '#E5E7EB', accent: '#9CA3AF' }

function getUrgencyClass(task, alertsEnabled) {
  if (task.completed || !task.dueDate || !alertsEnabled) return ''
  const todayStr = today()
  const tom = new Date(); tom.setDate(tom.getDate() + 1)
  const tomorrowStr = localDateStr(tom)
  if (task.dueDate < todayStr) return ' task-alert-overdue'
  if (task.dueDate === todayStr || task.dueDate === tomorrowStr) return ' task-alert-nearing'
  return ''
}

// ─── FilterDropdown (unchanged) ──────────────────────────────────────────────

function FilterDropdown({ value, options, onChange }) {
  return (
    <div className="filter-dd">
      <div className="filter-dd-btn">
        {options.find(o => o.value === value)?.label || value}
        <ChevronDown size={12} />
      </div>
      <div className="filter-dd-menu">
        <div className="filter-dd-menu-inner">
          {options.map(o => (
            <div key={o.value} className={`filter-dd-opt${o.value === value ? ' active' : ''}`}
              onClick={() => onChange(o.value)}>
              {o.label}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

// ─── TaskModal (unchanged) ────────────────────────────────────────────────────

function TaskModal({ task, categories, onSave, onClose, defaultPriority, defaultCategory }) {
  const [form, setForm] = useState({
    title: task?.title || '',
    dueDate: task?.dueDate || today(),
    dueTime: task?.dueTime || '',
    priority: task?.priority || defaultPriority || 'medium',
    category: task?.category || defaultCategory || 'Homework',
    tagIds: task?.tagIds ?? [],
    notes: task?.notes || '',
    _approvedForAi: task?._approvedForAi ?? true,
    keepScheduled: task?.keepScheduled ?? false,
  })
  const [addReminders, setAddReminders] = useState(false)
  const [reminders, setReminders] = useState([{ date: task?.dueDate || today(), time: task?.dueTime || '' }])
  const [titleError, setTitleError] = useState(false)
  const { submit, busy, error } = useSubmit(onSave)

  const set = (k, v) => setForm(prev => ({ ...prev, [k]: v }))

  const toggleReminders = (checked) => {
    setAddReminders(checked)
    if (checked && reminders.length === 0) setReminders([{ date: form.dueDate, time: form.dueTime }])
  }

  const addReminderEntry = () => setReminders(prev => [...prev, { date: form.dueDate, time: form.dueTime }])

  const updateReminderEntry = (i, field, value) =>
    setReminders(prev => prev.map((r, idx) => idx === i ? { ...r, [field]: value } : r))

  const removeReminderEntry = (i) => {
    const next = reminders.filter((_, idx) => idx !== i)
    if (next.length === 0) { setAddReminders(false); setReminders([{ date: form.dueDate, time: form.dueTime }]) }
    else setReminders(next)
  }

  const handleSubmit = (e) => {
    e.preventDefault()
    if (!form.title.trim()) {
      setTitleError(true)
      return
    }
    setTitleError(false)
    submit({ ...form, title: form.title.trim(), reminders: addReminders ? reminders : [] })
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">{task ? 'Edit Task' : 'New Task'}</h2>
          <button className="modal-close" onClick={onClose}><X size={16} /></button>
        </div>
        <form onSubmit={handleSubmit}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div className="form-group">
              <label className="form-label">Title</label>
              <input className={`form-input${titleError ? ' input-error' : ''}`} value={form.title}
                onChange={e => {
                  set('title', e.target.value)
                  if (e.target.value.trim()) setTitleError(false)
                }}
                placeholder="What needs to be done?"
                autoFocus
              />{titleError && (
              <div className="form-error">* This is a required field</div>)}
            </div>
            <label className="form-checkbox">
              <input type="checkbox" checked={form._approvedForAi}
                onChange={e => set('_approvedForAi', e.target.checked)} />
              <ShieldCheck size={14} />
              <span>Approve this task for AI retrieval</span>
            </label>
            <label className="form-checkbox">
              <input type="checkbox" checked={form.keepScheduled}
                onChange={e => set('keepScheduled', e.target.checked)} />
              <Pin size={14} />
              <span>Keep where I put it &mdash; never move or escalate this one</span>
            </label>
            <div className="form-grid-2">
              <div className="form-group">
                <label className="form-label">Due Date</label>
                <input className="form-input" type="date" value={form.dueDate} onChange={e => set('dueDate', e.target.value)} />
              </div>
              <div className="form-group">
                <label className="form-label">Due Time</label>
                <input className="form-input" type="time" value={form.dueTime} onChange={e => set('dueTime', e.target.value)} />
              </div>
            </div>
            <div className="form-grid-2">
              <div className="form-group">
                <label className="form-label">Priority</label>
                <select className="form-select" value={form.priority} onChange={e => set('priority', e.target.value)}>
                  <option value="high">High</option>
                  <option value="medium">Medium</option>
                  <option value="low">Low</option>
                </select>
              </div>
              <div className="form-group">
                <label className="form-label">Category</label>
                <select className="form-select" value={form.category} onChange={e => set('category', e.target.value)}>
                  {categories.map(c => <option key={c.id} value={c.name}>{c.name}</option>)}
                </select>
              </div>
            </div>
            <TagPicker value={form.tagIds} onChange={ids => set('tagIds', ids)} />
            <div className="form-group">
              <label className="form-label">Notes</label>
              <textarea className="form-textarea" rows={3} value={form.notes} onChange={e => set('notes', e.target.value)} placeholder="Any additional details..." />
            </div>
            {!task && (
              <div className="reminder-section">
                <label className="form-checkbox">
                  <input type="checkbox" checked={addReminders} onChange={e => toggleReminders(e.target.checked)} />
                  <Bell size={14} />
                  <span>Also create reminders</span>
                </label>
                {addReminders && (
                  <div className="reminder-entries">
                    {reminders.map((rem, i) => (
                      <div key={i} className="reminder-entry">
                        <input type="date" className="form-input" value={rem.date} onChange={e => updateReminderEntry(i, 'date', e.target.value)} />
                        <input type="time" className="form-input" value={rem.time} onChange={e => updateReminderEntry(i, 'time', e.target.value)} />
                        <button type="button" className="btn-icon btn-icon-danger" onClick={() => removeReminderEntry(i)} title="Remove"><X size={14} /></button>
                      </div>
                    ))}
                    <button type="button" className="reminder-add-btn" onClick={addReminderEntry}>+ Add another reminder</button>
                  </div>
                )}
              </div>
            )}
          </div>
          <SubmitError message={error} />
          <div className="form-actions">
            <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
            <SubmitButton busy={busy}>{task ? 'Save Changes' : 'Add Task'}</SubmitButton>
          </div>
        </form>
      </div>
    </div>
  )
}

// ─── TaskCard (updated: escalation badges, fixed overdue color) ───────────────

function TaskCard({ task, tags, onToggle, onEdit, onDelete, dueDateAlerts }) {
  const isOverdue = !task.completed && task.dueDate && task.dueDate < today()
  const ep = getEffectivePriority(task)
  // Overdue → muted gray "past-due" card (the red left border + ⚠ flag it);
  // upcoming tasks use their effective (possibly escalated) priority color.
  const styleKey = isOverdue ? 'escalated' : ep.effective
  const colors = task.completed ? DONE_STYLE : (PRIORITY_STYLES[styleKey] || PRIORITY_STYLES.medium)
  const urgency = getUrgencyClass(task, dueDateAlerts)

  // Escalation badge: only for UPCOMING tasks bumped by proximity (tomorrow … a few days out).
  // Overdue/today are already obvious from the ⚠ date + red border, so no badge there.
  let escalationLabel = null
  if (ep.wasEscalated && !task.completed && ep.daysUntilDue >= 1) {
    escalationLabel = ep.daysUntilDue === 1 ? 'tmr' : `${ep.daysUntilDue}d`
  }

  return (
    <div className="task-card-slot">
      <div
        className={`task-card${task.completed ? ' task-done' : ` task-priority-${styleKey}${ep.wasEscalated && !isOverdue ? ' task-escalated' : ''}`}${urgency}`}
        onMouseDown={e => { if (e.detail > 1) e.preventDefault() }}
        onDoubleClick={e => { if (!e.target.closest('button')) onEdit(task) }}
        title="Double-click to edit"
        style={{
          background: colors.bg,
          // Base border color; when due-date alerts are on, the .task-alert-*
          // classes add the red/amber urgency border (via !important) on top.
          borderColor: colors.border,
        }}
      >
        {/* Compact row */}
        <div className="task-card-compact">
          <div className="task-card-title-row">
            <div className="task-card-title">{task.title}</div>
            {escalationLabel && (
              <span className="task-escalation-badge">↑ {escalationLabel}</span>
            )}
            <RepeatBadge recurrence={task.recurrence} />
          </div>
          <TagChips ids={task.tagIds} tags={tags} />
          <span className={`task-date-compact${isOverdue ? ' overdue' : ''}`}>
            {isOverdue && '⚠ '}{formatDate(task.dueDate)}
          </span>
        </div>

        {/* Expanded details */}
        <div className="task-card-details">
          <div className="task-card-details-inner">
            <div className="task-card-reveal-top">
              <button className={`task-check${task.completed ? ' checked' : ''}`} onClick={() => onToggle(task.id)}>
                {task.completed && <Check size={10} color="#FFF" strokeWidth={3} />}
              </button>
              <div className="task-card-reveal-info">
                <div className="task-card-meta">
                  {task.dueDate && (
                    <span className={`task-date${isOverdue ? ' overdue' : ''}`}>
                      {isOverdue ? '⚠ Overdue · ' : ''}{formatDate(task.dueDate)}
                      {task.dueTime ? ` · ${formatTime(task.dueTime)}` : ''}
                    </span>
                  )}
                  {task.category && <span className="task-cat">{task.category}</span>}
                  <RepeatBadge recurrence={task.recurrence} />
                  <span className={`task-priority-badge${ep.wasEscalated && !task.completed && !isOverdue ? ' escalated' : ''}`}>
                    {isOverdue ? (task.priority || 'medium') : ep.effective}{ep.wasEscalated && !task.completed && !isOverdue ? ' ↑' : ''}
                  </span>
                </div>
              </div>
              <div className="task-card-actions">
                <AskAiButton record={task} kind="task" />
                <button className="btn-icon" title="Edit" onClick={() => onEdit(task)}><Pencil size={14} /></button>
                <button className="btn-icon btn-icon-danger" title="Delete" onClick={() => onDelete(task.id)}><Trash2 size={14} /></button>
              </div>
            </div>
            {task.notes && <div className="task-notes">{task.notes}</div>}
          </div>
        </div>
      </div>
    </div>
  )
}

// ─── RescheduleModal ──────────────────────────────────────────────────────────

function RescheduleModal({ overloadedDays, suggestions, onApply, onClose }) {
  const [accepted, setAccepted] = useState(() => new Set(suggestions.map(s => s.task.id)))

  const toggle = (id) => setAccepted(prev => {
    const next = new Set(prev)
    next.has(id) ? next.delete(id) : next.add(id)
    return next
  })

  const acceptedList = suggestions.filter(s => accepted.has(s.task.id))

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal reschedule-modal" onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">
            <Shuffle size={16} style={{ marginRight: 8, verticalAlign: 'middle' }} />
            Optimize Schedule
          </h2>
          <button className="modal-close" onClick={onClose}><X size={16} /></button>
        </div>

        <div className="reschedule-info-box">
          <AlertTriangle size={15} />
          <span>
            {overloadedDays.length === 1
              ? `${overloadedDays[0].tasks.length} tasks are due on ${friendlyDate(overloadedDays[0].date)}.`
              : `${overloadedDays.length} days have 3+ tasks due.`
            }
            {' '}High-priority tasks stay; lower-priority ones can be pulled to earlier free days.
          </span>
        </div>

        {/* Overloaded days summary */}
        {overloadedDays.map(day => {
          const ep_tasks = day.tasks.map(t => ({ t, ep: getEffectivePriority(t) }))
          return (
            <div key={day.date} className="reschedule-day-block">
              <div className="reschedule-day-header">
                <strong>{friendlyDate(day.date)}</strong>
                <span className="reschedule-day-count">{day.tasks.length} tasks due</span>
              </div>
              <ul className="reschedule-day-tasks">
                {ep_tasks.map(({ t, ep }) => (
                  <li key={t.id}>
                    {t.title}
                    {ep.wasEscalated && <span className="reschedule-escalated-tag">↑ escalated</span>}
                  </li>
                ))}
              </ul>
            </div>
          )
        })}

        {suggestions.length > 0 ? (
          <>
            <p className="reschedule-section-label">SUGGESTED MOVES — pulled to earlier free days</p>
            <div className="reschedule-suggestions">
              {suggestions.map(s => {
                const isOn = accepted.has(s.task.id)
                return (
                  <label key={s.task.id} className={`reschedule-suggestion${isOn ? ' selected' : ''}`}>
                    <input type="checkbox" checked={isOn} onChange={() => toggle(s.task.id)} />
                    <div className="reschedule-suggestion-body">
                      <span className="reschedule-task-title">{s.task.title}</span>
                      <span className="reschedule-move-row">
                        <span className="reschedule-from">{friendlyDate(s.from)}</span>
                        <span className="reschedule-arrow">→</span>
                        <span className="reschedule-to">{friendlyDate(s.to)}</span>
                      </span>
                    </div>
                    <span className={`reschedule-prio-dot prio-${s.task.priority}`} />
                  </label>
                )
              })}
            </div>

            <div className="reschedule-footer">
              <button className="btn-ghost" onClick={onClose}>Cancel</button>
              <button
                className="btn-primary"
                disabled={acceptedList.length === 0}
                onClick={() => onApply(acceptedList)}
              >
                <Shuffle size={14} />
                Pull {acceptedList.length} Task{acceptedList.length !== 1 ? 's' : ''} Earlier
              </button>
            </div>
          </>
        ) : (
          <div className="reschedule-empty">
            <p>No earlier free slots found within the next 14 days. Try adding tasks to earlier dates manually.</p>
            <button className="btn-ghost" onClick={onClose}>Close</button>
          </div>
        )}
      </div>
    </div>
  )
}

// ─── main Tasks page ──────────────────────────────────────────────────────────

export default function Tasks() {
  const { user } = useAuth()
  const { settings } = useSettings()
  const dailyLimit = Number(settings.dailyTaskLimit) || DEFAULT_DAILY_TASK_LIMIT
  const [tasks, setTasks] = useState([])
  const [categories, setCategories] = useState([])
  const [tags, setTags] = useState([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [actionError, setActionError] = useState('')
  const [view, setView] = useState('grid')
  const [statusFilter, setStatusFilter] = useState('active')
  const [priorityFilter, setPriorityFilter] = useState('all')
  const [categoryFilter, setCategoryFilter] = useState('all')
  const [sortBy, setSortBy] = useState('dueDate')
  const [modalTask, setModalTask] = useState(null)
  const [showModal, setShowModal] = useState(false)
  const [confirmDeleteId, setConfirmDeleteId] = useState(null)
  const [showReschedule, setShowReschedule] = useState(false)
  const [autoBalanced, setAutoBalanced] = useState(null)
  // Tasks auto-balance has already relocated this session. Re-proposing them is
  // what would make the automatic pass shuffle the same task back and forth.
  const autoMovedIds = useRef(new Set())

  useEffect(() => {
    Promise.all([getTasks(user.id), getCategories(user.id)]).then(([t, c]) => {
      setTasks(t)
      setCategories(c)
    }).catch(error => setLoadError(error.message || 'Could not load your tasks.'))
      .finally(() => setLoading(false))
  }, [user.id])

  const refreshTags = () => getTags().then(setTags).catch(() => {})
  usePlannerRefresh(() => Promise.all([getTasks(user.id), getTags()])
    .then(([t, tg]) => { setTasks(t); setTags(tg) }).catch(() => {}))
  useEffect(() => {
    let active = true
    getTags().then(value => { if (active) setTags(value) }).catch(() => {})
    return () => { active = false }
  }, [user.id])

  // Auto-balance: pull overflow off crowded future days without waiting for the
  // user to open the optimize dialog. Ids are banked in autoMovedIds *before*
  // the write so a re-render mid-flight cannot queue the same move twice; that
  // plus the finite task count is what makes this settle instead of looping.
  useEffect(() => {
    if (loading || !settings.autoBalance) return undefined
    const days = detectOverloadedDays(tasks, dailyLimit)
    if (!days.length) return undefined
    const moves = suggestReschedule(days, tasks, dailyLimit, undefined, autoMovedIds.current)
    if (!moves.length) return undefined

    let cancelled = false
    moves.forEach(move => autoMovedIds.current.add(move.task.id))
    applyMoves(moves).then(() => {
      if (!cancelled) {
        setAutoBalanced(previous => ({ moves: [...(previous?.moves || []), ...moves] }))
      }
    })
    return () => { cancelled = true }
  }, [tasks, loading, settings.autoBalance, dailyLimit])

  const handleToggle = async (id) => {
    const updated = await toggleTask(id)
    setTasks(prev => prev.map(t => t.id === id ? updated : t))
  }

  const handleSave = async (form) => {
    const { reminders: remindersList = [], ...taskData } = form
    setActionError('')
    void refreshTags()
    // Save failures throw to the modal, which shows them next to the button.
    if (modalTask) {
      const updated = await updateTask(modalTask.id, taskData)
      setTasks(prev => prev.map(t => t.id === modalTask.id ? updated : t))
      setShowModal(false)
      setModalTask(null)
      return
    }
    const created = await createTask({ ...taskData, userId: user.id })
    setTasks(prev => [...prev, created])
    // The task exists now, so the dialog closes before the reminders: a
    // reminder failing must not leave it open for a retry that adds the task twice.
    setShowModal(false)
    setModalTask(null)
    for (const rem of remindersList) {
      try {
        await createReminder({ userId: user.id, title: taskData.title, date: rem.date, time: rem.time, notes: '' })
      } catch (error) {
        setActionError(`The task was added, but a reminder could not be: ${error.message}`)
      }
    }
  }

  const handleDelete = async () => {
    const id = confirmDeleteId
    await deleteTask(id)
    setTasks(prev => prev.filter(t => t.id !== id))
    setConfirmDeleteId(null)
  }

  const handleEdit = (task) => { setModalTask(task); setShowModal(true) }

  const applyMoves = async (moves) => {
    const updates = moves.map(move => ({ id: move.task.id, changes: { dueDate: move.to } }))
    const updatedTasks = await batchUpdateTasks(updates)
    setTasks(prev => prev.map(task => updatedTasks.find(u => u.id === task.id) || task))
    return updatedTasks
  }

  const handleUndoAutoBalance = async () => {
    const moves = autoBalanced?.moves || []
    // Restore the original dates, but leave the ids marked as already moved so
    // the automatic pass does not immediately undo the undo.
    await applyMoves(moves.map(move => ({ task: move.task, to: move.from })))
    setAutoBalanced(null)
  }

  const handleApplyReschedule = async (acceptedSuggestions) => {
    await applyMoves(acceptedSuggestions)
    setShowReschedule(false)
  }

  // ── filtering & sorting ──
  const todayStr = today()
  let filtered = [...tasks]
  if (!settings.showCompleted && statusFilter === 'all') filtered = filtered.filter(t => !t.completed)
  else if (statusFilter === 'active') filtered = filtered.filter(t => !t.completed)
  else if (statusFilter === 'completed') filtered = filtered.filter(t => t.completed)
  if (priorityFilter !== 'all') filtered = filtered.filter(t => t.priority === priorityFilter)
  if (categoryFilter !== 'all') filtered = filtered.filter(t => t.category === categoryFilter)
  filtered.sort((a, b) => {
    if (sortBy === 'dueDate') {
      // Within a day, timed tasks first in clock order, then the untimed ones.
      return (a.dueDate || '').localeCompare(b.dueDate || '')
        || (a.dueTime || '24:00').localeCompare(b.dueTime || '24:00')
    }
    if (sortBy === 'priority') return (PRIO_ORDER[a.priority] ?? 3) - (PRIO_ORDER[b.priority] ?? 3)
    return a.title.localeCompare(b.title)
  })
  // Sections per day only when sorting by date; split by day, a priority or
  // title sort would only order each day rather than the whole list.
  const dateGroups = sortBy === 'dueDate' ? groupTasksByDate(filtered, todayStr) : null
  const renderCards = list => (
    <div className={view === 'grid' ? 'task-grid' : 'task-list'}>
      {list.map(task => (
        <TaskCard key={task.id} task={task} tags={tags} onToggle={handleToggle} onEdit={handleEdit} onDelete={setConfirmDeleteId} dueDateAlerts={settings.dueDateAlerts} />
      ))}
    </div>
  )

  const activeCount = tasks.filter(t => !t.completed).length
  const completedCount = tasks.filter(t => t.completed).length
  const overdueCount = tasks.filter(t => !t.completed && t.dueDate && t.dueDate < todayStr).length

  // ── overload detection (future days only) ──
  const overloadedDays = statusFilter !== 'completed' ? detectOverloadedDays(tasks, dailyLimit) : []
  // No skip set here: the automatic pass avoids re-moving a task, but if the
  // user opens the optimize dialog themselves they should see every option.
  const rescheduleSuggestions = overloadedDays.length > 0
    ? suggestReschedule(overloadedDays, tasks, dailyLimit)
    : []

  const usedCategories = [...new Set(tasks.map(t => t.category).filter(Boolean))]

  if (loadError) return <LoadFailed message={loadError} />
  if (loading) return (
    <div className="page-body" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '60vh' }}>
      <p style={{ color: 'var(--muted)' }}>Loading tasks...</p>
    </div>
  )

  return (
    <>
      <div className="page-header">
        <div className="page-header-left">
          <h1>Tasks</h1>
          <p>
            {activeCount} active · {completedCount} completed
            {overdueCount > 0 && <span style={{ color: 'var(--red)', marginLeft: '4px' }}> · {overdueCount} overdue</span>}
          </p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <button className="btn-primary" onClick={() => { setModalTask(null); setShowModal(true) }}>+ Add Task</button>
          <div className="view-toggle">
            <button className={`view-toggle-btn${view === 'list' ? ' active' : ''}`} title="List view" onClick={() => setView('list')}><List size={16} /></button>
            <button className={`view-toggle-btn${view === 'grid' ? ' active' : ''}`} title="Grid view" onClick={() => setView('grid')}><LayoutGrid size={16} /></button>
          </div>
        </div>
      </div>

      <div className="page-body">
        {actionError && <p className="modal-submit-error" role="alert" style={{ marginTop: 0, marginBottom: '14px' }}>{actionError}</p>}
        {/* ── Auto-balance result (dismissible, undoable) ── */}
        {autoBalanced?.moves?.length > 0 && (
          <div className="auto-balance-notice">
            <ShieldCheck size={15} className="auto-balance-notice-icon" />
            <div className="overload-banner-text">
              <strong>
                Auto-balanced {autoBalanced.moves.length} task{autoBalanced.moves.length !== 1 ? 's' : ''}
              </strong>
              <span>
                Pulled to earlier free days to stay under {dailyLimit} task{dailyLimit !== 1 ? 's' : ''} a day.
              </span>
            </div>
            <button type="button" className="auto-balance-undo" onClick={handleUndoAutoBalance}>
              Undo
            </button>
            <button
              type="button"
              className="auto-balance-dismiss"
              aria-label="Dismiss auto-balance notice"
              onClick={() => setAutoBalanced(null)}
            >
              <X size={15} />
            </button>
          </div>
        )}

        {/* ── Overload banner (future days only) ── */}
        {overloadedDays.length > 0 && (
          <button className="overload-banner" onClick={() => setShowReschedule(true)}>
            <AlertTriangle size={15} className="overload-banner-icon" />
            <div className="overload-banner-text">
              <strong>
                {overloadedDays.length === 1
                  ? `${overloadedDays[0].tasks.length} tasks due on ${friendlyDate(overloadedDays[0].date)}`
                  : `${overloadedDays.reduce((s, d) => s + d.tasks.length, 0)} tasks across ${overloadedDays.length} busy days`
                }
              </strong>
              <span>Pull some tasks to earlier free days · {rescheduleSuggestions.length} suggestion{rescheduleSuggestions.length !== 1 ? 's' : ''}</span>
            </div>
            <span className="overload-banner-cta">Optimize →</span>
          </button>
        )}

        {/* ── Filter bar ── */}
        <div className="task-filter-bar">
          <div className="task-filter-group">
            <span className="task-filter-label">Status</span>
            <FilterDropdown value={statusFilter} onChange={setStatusFilter} options={[
              { value: 'all', label: 'All' }, { value: 'active', label: 'Active' }, { value: 'completed', label: 'Completed' },
            ]} />
          </div>
          <div className="task-filter-group">
            <span className="task-filter-label">Priority</span>
            <FilterDropdown value={priorityFilter} onChange={setPriorityFilter} options={[
              { value: 'all', label: 'All' }, { value: 'high', label: 'High' }, { value: 'medium', label: 'Medium' }, { value: 'low', label: 'Low' },
            ]} />
          </div>
          <div className="task-filter-group">
            <span className="task-filter-label">Category</span>
            <FilterDropdown value={categoryFilter} onChange={setCategoryFilter} options={[
              { value: 'all', label: 'All Categories' }, ...usedCategories.map(c => ({ value: c, label: c })),
            ]} />
          </div>
          <div className="task-filter-group" style={{ marginLeft: 'auto' }}>
            <span className="task-filter-label">Sort</span>
            <FilterDropdown value={sortBy} onChange={setSortBy} options={[
              { value: 'dueDate', label: 'Due Date' }, { value: 'priority', label: 'Priority' }, { value: 'title', label: 'Title' },
            ]} />
          </div>
        </div>

        {filtered.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-icon">📋</div>
            <h3>No tasks found</h3>
            <p>Try adjusting your filters or add a new task.</p>
          </div>
        ) : dateGroups ? (
          <div className="task-date-groups">
            {dateGroups.map(group => (
              <section key={group.date || 'no-due-date'} className="task-date-group">
                <h2 className={`task-date-group-label${group.isToday ? ' today' : ''}${group.overdue ? ' past' : ''}`}>
                  {group.overdue && <AlertTriangle size={14} aria-hidden="true" />}
                  {group.date ? formatDate(group.date) : 'No due date'}
                  {group.overdue && <span className="task-visually-hidden">, overdue</span>}
                </h2>
                {renderCards(group.tasks)}
              </section>
            ))}
          </div>
        ) : renderCards(filtered)}
      </div>

      {showModal && (
        <TaskModal
          task={modalTask}
          categories={categories}
          defaultPriority={settings.defaultPriority}
          defaultCategory={settings.defaultCategory}
          onSave={handleSave}
          onClose={() => { setShowModal(false); setModalTask(null) }}
        />
      )}

      {confirmDeleteId !== null && (
        <ConfirmDialog
          title="Delete task?"
          message={`"${tasks.find(t => t.id === confirmDeleteId)?.title || 'This task'}" will be moved to the Recycle Bin. You can restore it later from Settings.`}
          confirmLabel="Delete"
          onConfirm={handleDelete}
          onClose={() => setConfirmDeleteId(null)}
        />
      )}

      {showReschedule && (
        <RescheduleModal
          overloadedDays={overloadedDays}
          suggestions={rescheduleSuggestions}
          onApply={handleApplyReschedule}
          onClose={() => setShowReschedule(false)}
        />
      )}
    </>
  )
}
