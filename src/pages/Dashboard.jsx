import { apiConfigured, apiFetch } from '../api/client'
import TagPicker from '../components/TagPicker'
import TagItemsModal from '../components/TagItemsModal'
import { useState, useEffect, useRef } from "react"
import { Link } from "react-router-dom"
import { useAuth } from "../context/AuthContext"
import { useSettings } from "../context/SettingsContext"
import { useAi } from "../context/AiContext"
import { AgentSteps, CitationList, ProposalList, ThinkingIndicator } from "../components/AiSidebar"
import { getTasks, toggleTask, createTask } from "../api/tasks"
import { getReminders, createReminder } from "../api/reminders"
import { getNotes, updateNote, getTags } from "../api/notes"
import { Check, Bell, X, GripVertical, RotateCcw, Bot, Send, Trash2, PanelRightOpen, StickyNote, ChevronDown, PinIcon, ChevronsUpDown, ChevronsDownUp } from "lucide-react"
import { getEffectivePriority } from "../utils/priority"
import LoadFailed from "../components/LoadFailed"
import SubmitButton, { SubmitError, useSubmit } from "../components/SubmitButton"
import "../css/Dashboard.css"

/* ─── Helpers ─── */

function formatDate(dateStr) {
  const d = new Date(dateStr + 'T00:00:00')
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
}

function formatTime(timeStr) {
  if (!timeStr) return ''
  const [h, m] = timeStr.split(':')
  const hour = parseInt(h)
  const ampm = hour >= 12 ? 'PM' : 'AM'
  const display = hour % 12 || 12
  return `${display}:${m} ${ampm}`
}

function localDateStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function today() {
  return localDateStr()
}

function daysFromNow(n) {
  const d = new Date()
  d.setDate(d.getDate() + n)
  return localDateStr(d)
}

/* ─── Pie Chart ─── */

const PIE_SIZE = 120
function PieChart({ data }) {
  const [hovered, setHovered] = useState(null)
  const [pos, setPos] = useState({ x: 0, y: 0 })
  const total = data.reduce((s, d) => s + d.value, 0)
  const size = PIE_SIZE
  const c = size / 2, r = c - 2, ir = r * 0.58

  if (total === 0) return (
    <span className="pie-wrap" aria-hidden="true">
      <svg viewBox={`0 0 ${size} ${size}`} className="pie-svg">
        <circle cx={c} cy={c} r={r} fill="var(--off)" stroke="var(--border)" />
        <circle cx={c} cy={c} r={ir} fill="var(--white)" />
        <text x={c} y={c} textAnchor="middle" dominantBaseline="middle" fill="var(--muted)" fontSize="12">No data</text>
      </svg>
    </span>
  )

  let a = -90
  const segs = data.filter(d => d.value > 0).map(d => {
    const sw = (d.value / total) * 360, sa = a; a += sw
    if (sw >= 359.99) return { ...d, full: true, pct: 100 }
    const sr = sa * Math.PI / 180, er = (sa + sw) * Math.PI / 180
    return {
      ...d, full: false, pct: Math.round(d.value / total * 100),
      d: `M${c} ${c}L${c + r * Math.cos(sr)} ${c + r * Math.sin(sr)}A${r} ${r} 0 ${sw > 180 ? 1 : 0} 1 ${c + r * Math.cos(er)} ${c + r * Math.sin(er)}Z`
    }
  })

  return (
    <span className="pie-wrap" aria-hidden="true" onMouseMove={e => { const b = e.currentTarget.getBoundingClientRect(); setPos({ x: e.clientX - b.left, y: e.clientY - b.top }) }}>
      <svg viewBox={`0 0 ${size} ${size}`} className="pie-svg">
        {segs.map((s, i) => s.full
          ? <circle key={i} cx={c} cy={c} r={r} fill={s.color} onMouseEnter={() => setHovered(i)} onMouseLeave={() => setHovered(null)} className="pie-seg" />
          : <path key={i} d={s.d} fill={s.color} stroke="var(--white)" strokeWidth="2" onMouseEnter={() => setHovered(i)} onMouseLeave={() => setHovered(null)} className="pie-seg" />
        )}
        <circle cx={c} cy={c} r={ir} fill="var(--white)" />
        <text x={c} y={c - 5} textAnchor="middle" dominantBaseline="middle" fontSize="22" fontWeight="800" fill="var(--text)">{total}</text>
        <text x={c} y={c + 13} textAnchor="middle" dominantBaseline="middle" fontSize="9" fontWeight="700" fill="var(--muted)" letterSpacing=".08em">TOTAL</text>
      </svg>
      {segs[hovered] && (
        <span className="pie-tip" style={{ left: pos.x + 14, top: pos.y - 34 }}>
          <span className="pie-tip-dot" style={{ background: segs[hovered].color }} />
          <span className="pie-tip-label">{segs[hovered].label}</span>
          <span className="pie-tip-val">{segs[hovered].value} ({segs[hovered].pct}%)</span>
        </span>
      )}
    </span>
  )
}

function usageTimezone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' } catch { return 'UTC' }
}

export function summarizeUsage(days = []) {
  const sum = (rows, key) => rows.reduce((total, row) => total + (row[key] || 0), 0)
  const week = days.slice(-7)
  return {
    week: sum(week, 'prompts'),
    month: sum(days, 'prompts'),
    confirmed: sum(days, 'confirmed'),
    rejected: sum(days, 'rejected'),
    strip: days.slice(-14),
  }
}

export function UsageSummary({ summary }) {
  const peak = Math.max(1, ...summary.strip.map(day => day.prompts))
  const width = 112, height = 28, gap = 2
  const bar = summary.strip.length ? (width - gap * (summary.strip.length - 1)) / summary.strip.length : 0
  return (
    <span className="usage-summary">
      <span className="usage-figure">{summary.week}</span>
      <span className="usage-caption">prompts in the last 7 days</span>
      <svg className="usage-strip" viewBox={`0 0 ${width} ${height}`} role="img"
        aria-label={`Prompts per day for the last ${summary.strip.length} days`}>
        {summary.strip.map((day, index) => {
          const barHeight = day.prompts ? Math.max(3, (day.prompts / peak) * height) : 1
          return (
            <rect key={day.date} x={index * (bar + gap)} y={height - barHeight} width={bar} height={barHeight}
              rx="1.5" className={day.prompts ? 'usage-bar' : 'usage-bar usage-bar-empty'}>
              <title>{`${day.date}: ${day.prompts} prompt${day.prompts === 1 ? '' : 's'}`}</title>
            </rect>
          )
        })}
      </svg>
      <span className="usage-caption">{summary.month} in 30 days · {summary.confirmed} change{summary.confirmed === 1 ? '' : 's'} confirmed</span>
    </span>
  )
}

function DashboardAnalytics({ priority, status, tasks, reminders, notes, tags, userId }) {
  const [expanded, setExpanded] = useState(null)
  const [openTag, setOpenTag] = useState(null)
  const [usage, setUsage] = useState(null)
  const [usageError, setUsageError] = useState(false)
  const connected = apiConfigured()
  const { typing, messages } = useAi()
  // Settled proposals: a confirmation or rejection changes the counts.
  const settled = messages.reduce((total, message) => (
    total + (message.proposals || []).filter(proposal => proposal.status && proposal.status !== 'pending').length
  ), 0)

  useEffect(() => {
    // Refetch once a reply has finished, not on every streamed word.
    if (!connected || typing) return
    let active = true
    const load = () => apiFetch(`/v1/bobby/usage?days=30&timezone=${encodeURIComponent(usageTimezone())}`)
      .then(result => { if (active) { setUsage(result); setUsageError(false) } })
      .catch(() => { if (active) setUsageError(true) })
    load()
    const onFocus = () => { if (document.visibilityState !== 'hidden') load() }
    window.addEventListener('focus', onFocus)
    return () => { active = false; window.removeEventListener('focus', onFocus) }
  }, [connected, userId, typing, settled])

  const counts = new Map()
  for (const record of [...tasks, ...reminders, ...notes]) {
    for (const id of new Set((record.tagIds || []).map(String))) {
      counts.set(id, (counts.get(id) || 0) + 1)
    }
  }
  const tagData = tags.map(tag => ({
    id: tag.id, label: tag.name, value: counts.get(String(tag.id)) || 0, color: tag.color,
  })).sort((first, second) => second.value - first.value || first.label.localeCompare(second.label))
  const tagChart = tagData.slice(0, 5)
  const other = tagData.slice(5).reduce((sum, item) => sum + item.value, 0)
  if (other) tagChart.push({ label: 'Other tags', value: other, color: '#94A3B8' })

  const usageSummary = usage ? summarizeUsage(usage.days) : null
  const usageDetails = usageSummary ? [
    { label: 'Prompts, last 7 days', value: usageSummary.week },
    { label: 'Prompts, last 30 days', value: usageSummary.month },
    { label: 'Changes confirmed', value: usageSummary.confirmed },
    { label: 'Changes declined', value: usageSummary.rejected },
  ] : []
  const charts = [
    { id: 'priority', title: 'Tasks by Priority', data: priority },
    { id: 'status', title: 'Task Status', data: status },
    { id: 'tags', title: 'Count by Tag', data: tagChart, details: tagData,
      description: 'Tasks, reminders, and notes. Items with multiple tags count once per tag. Click a tag to see everything that has it.' },
    { id: 'usage', title: 'Bobby Usage', data: [], details: usageDetails,
      description: 'Questions you asked Bobby and the changes you confirmed, counted per day on your own calendar. Only the counts are kept, never what was said, whether or not chats are saved. Counting began with this update.' },
  ]

  return (
    <div className="dash-charts-inner">
      {charts.map(({ id, title, data, details = data, description }) => (
        <div className="dash-chart-card" key={id}>
          <button type="button" className="dash-chart-trigger" aria-expanded={expanded === id}
            onClick={() => setExpanded(current => current === id ? null : id)}>
            <span className="dash-chart-title">{title}</span>
            {id === 'usage' ? (usageSummary ? <UsageSummary summary={usageSummary} /> : (
              <span className="dash-chart-unavailable">{!connected || usageError ? 'Unavailable' : 'Loading…'}</span>
            )) : (
              <PieChart data={data} />
            )}
          </button>
          {expanded === id && (
            <div className="dash-chart-details">
              {description && <p>{description}</p>}
              {details.length ? (
                <ul>
                  {details.map(item => (
                    <li key={item.id ?? item.label}>
                      {id === 'tags' ? (
                        <button type="button" className="dash-tag-row" aria-label={`Show everything tagged ${item.label}`}
                          onClick={() => setOpenTag(tags.find(tag => String(tag.id) === String(item.id)))}>
                          <span><span className="tag-chip" style={{ background: item.color }}>#{item.label}</span></span>
                          <strong>{item.value} ›</strong>
                        </button>
                      ) : <><span>{item.label}</span><strong>{item.value}</strong></>}
                    </li>
                  ))}
                </ul>
              ) : <p>{id === 'tags' ? 'No tags yet.' : 'No usage data available.'}</p>}
            </div>
          )}
        </div>
      ))}
      {openTag && (
        <TagItemsModal tag={openTag} records={{ tasks, reminders, notes }} onClose={() => setOpenTag(null)} />
      )}
    </div>
  )
}

/* ─── Quick Task Modal ─── */

function QuickTaskModal({ onSave, onClose }) {
  const [tagIds, setTagIds] = useState([])
  const [title, setTitle] = useState('')
  const [dueDate, setDueDate] = useState(today())
  const [priority, setPriority] = useState('medium')
  const [addReminders, setAddReminders] = useState(false)
  const [reminders, setReminders] = useState([{ date: today(), time: '' }])
  const [titleError, setTitleError] = useState(false)
  const { submit, busy, error } = useSubmit(onSave)

  const toggleReminders = (checked) => {
    setAddReminders(checked)
    if (checked && reminders.length === 0) {
      setReminders([{ date: dueDate, time: '' }])
    }
  }

  const addReminderEntry = () => {
    setReminders(prev => [...prev, { date: dueDate, time: '' }])
  }

  const updateReminderEntry = (i, field, value) => {
    setReminders(prev => prev.map((r, idx) => idx === i ? { ...r, [field]: value } : r))
  }

  const removeReminderEntry = (i) => {
    const next = reminders.filter((_, idx) => idx !== i)
    if (next.length === 0) {
      setAddReminders(false)
      setReminders([{ date: dueDate, time: '' }])
    } else {
      setReminders(next)
    }
  }

  const handleSubmit = (e) => {
    e.preventDefault()
    if (!title.trim()) {
      setTitleError(true)
      return
    }
    submit({ tagIds, title: title.trim(), dueDate, priority, category: 'Homework', dueTime: '', notes: '', reminders: addReminders ? reminders : [] })
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={e => e.stopPropagation()} style={{ maxWidth: '460px' }}>
        <div className="modal-header">
          <h2 className="modal-title">Quick Task</h2>
          <button className="modal-close" onClick={onClose}><X size={16} /></button>
        </div>
        <form onSubmit={handleSubmit}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div className="form-group">
              <label className="form-label">Title</label>
              <input className={`form-input${titleError ? ' input-error' : ''}`} value={title}
                onChange={e => { setTitle(e.target.value); if (e.target.value.trim()) setTitleError(false) }}
                placeholder="What needs to be done?" autoFocus />
              {titleError && <div className="form-error">* Add a title for the task</div>}
            </div>
            <div className="form-grid-2">
              <div className="form-group">
                <label className="form-label">Due Date</label>
                <input className="form-input" type="date" value={dueDate} onChange={e => setDueDate(e.target.value)} />
              </div>
              <div className="form-group">
                <label className="form-label">Priority</label>
                <select className="form-select" value={priority} onChange={e => setPriority(e.target.value)}>
                  <option value="high">High</option>
                  <option value="medium">Medium</option>
                  <option value="low">Low</option>
                </select>
              </div>
            </div>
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
                      <button type="button" className="btn-icon btn-icon-danger" onClick={() => removeReminderEntry(i)} title="Remove">
                        <X size={14} />
                      </button>
                    </div>
                  ))}
                  <button type="button" className="reminder-add-btn" onClick={addReminderEntry}>
                    + Add another reminder
                  </button>
                </div>
              )}
            </div>
          </div>
          <TagPicker value={tagIds} onChange={setTagIds} />
          <SubmitError message={error} />
          <div className="form-actions">
            <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
            <SubmitButton busy={busy}>Add Task</SubmitButton>
          </div>
        </form>
      </div>
    </div>
  )
}

/* ─── Quick Reminder Modal ─── */

function QuickReminderModal({ onSave, onClose }) {
  const [tagIds, setTagIds] = useState([])
  const [title, setTitle] = useState('')
  const [date, setDate] = useState(today())
  const [time, setTime] = useState('')
  const [titleError, setTitleError] = useState(false)
  const { submit, busy, error } = useSubmit(onSave)

  const handleSubmit = (e) => {
    e.preventDefault()
    if (!title.trim()) {
      setTitleError(true)
      return
    }
    submit({ tagIds, title: title.trim(), date, time, notes: '' })
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={e => e.stopPropagation()} style={{ maxWidth: '420px' }}>
        <div className="modal-header">
          <h2 className="modal-title">Quick Reminder</h2>
          <button className="modal-close" onClick={onClose}><X size={16} /></button>
        </div>
        <form onSubmit={handleSubmit}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div className="form-group">
              <label className="form-label">Title</label>
              <input className={`form-input${titleError ? ' input-error' : ''}`} value={title}
                onChange={e => { setTitle(e.target.value); if (e.target.value.trim()) setTitleError(false) }}
                placeholder="What do you need to remember?" autoFocus />
              {titleError && <div className="form-error">* Add a title for the reminder</div>}
            </div>
            <div className="form-grid-2">
              <div className="form-group">
                <label className="form-label">Date</label>
                <input className="form-input" type="date" value={date} onChange={e => setDate(e.target.value)} />
              </div>
              <div className="form-group">
                <label className="form-label">Time</label>
                <input className="form-input" type="time" value={time} onChange={e => setTime(e.target.value)} />
              </div>
            </div>
          </div>
          <TagPicker value={tagIds} onChange={setTagIds} />
          <SubmitError message={error} />
          <div className="form-actions">
            <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
            <SubmitButton busy={busy}>Add Reminder</SubmitButton>
          </div>
        </form>
      </div>
    </div>
  )
}

/* ─── Row Components ─── */

function getDashUrgency(task, alertsEnabled) {
  if (task.completed || !task.dueDate || !alertsEnabled) return ''
  const todayStr = localDateStr()
  const tom = new Date(); tom.setDate(tom.getDate() + 1)
  const tomorrowStr = localDateStr(tom)
  if (task.dueDate < todayStr) return ' dash-row-alert-overdue'
  if (task.dueDate === todayStr || task.dueDate === tomorrowStr) return ' dash-row-alert-nearing'
  return ''
}

function TaskRow({ task, onToggle, showDate = false, dueDateAlerts = true }) {
  // Mirror the Tasks page: upcoming tasks show their deadline-escalated priority,
  // overdue tasks show their real stored priority (the row border already flags them).
  const ep = getEffectivePriority(task)
  const isOverdue = !task.completed && task.dueDate && task.dueDate < localDateStr()
  const badgePriority = isOverdue ? (task.priority || 'medium') : ep.effective
  return (
    <div className={`dash-row${task.completed ? ' dash-row-done' : ''}${getDashUrgency(task, dueDateAlerts)}`}>
      <button
        className={`dash-check${task.completed ? ' checked' : ''}`}
        onClick={() => onToggle(task.id)}
        title={task.completed ? 'Mark incomplete' : 'Mark complete'}
      >
        {task.completed && <Check size={10} color="#FFF" strokeWidth={3} />}
      </button>
      <div className="dash-row-body">
        <div className="dash-row-title">{task.title}</div>
        <div className="dash-row-meta">
          {showDate && <span>{formatDate(task.dueDate)}</span>}
          {!showDate && task.category && <span>{task.category}</span>}
          <span className={`badge badge-${badgePriority}`}>{badgePriority}</span>
        </div>
      </div>
    </div>
  )
}

function ReminderRow({ reminder, showDate = false }) {
  return (
    <div className="dash-row dash-row-reminder">
      <div className="dash-bell"><Bell size={18} /></div>
      <div className="dash-row-body">
        <div className="dash-row-title">{reminder.title}</div>
        <div className="dash-row-meta">
          {showDate && <span>{formatDate(reminder.date)}</span>}
          {reminder.time && <span>{formatTime(reminder.time)}</span>}
        </div>
      </div>
    </div>
  )
}

/* ─── Markdown renderer (shared with Notes) ─── */

function renderMarkdown(text) {
  if (!text) return '<p style="color: var(--muted)">Empty note.</p>'
  let html = text
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/^### (.+)$/gm, '<h3>$1</h3>')
    .replace(/^## (.+)$/gm, '<h2>$1</h2>')
    .replace(/^# (.+)$/gm, '<h1>$1</h1>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/`(.+?)`/g, '<code class="ai-inline-code">$1</code>')
    .replace(/^&gt; (.+)$/gm, '<blockquote style="border-left:3px solid var(--green-mid);padding-left:12px;color:var(--muted)">$1</blockquote>')
    .replace(/^- (.+)$/gm, '<li>$1</li>')
    .replace(/^(\d+)\. (.+)$/gm, '<li>$2</li>')
    .replace(/\n/g, '<br/>')
  html = html.replace(/((?:<li>.*?<\/li>(?:<br\/?>)*)+)/g, '<ul>$1</ul>')
  return html
}

/* ─── Dashboard Note Widget ─── */

function DashNoteWidget({ notes, tags, pinnedNoteId, onPinNote, onUpdateNote }) {
  const [mode, setMode] = useState('preview') // 'preview' | 'write'
  const [editTitle, setEditTitle] = useState('')
  const [editBody, setEditBody] = useState('')
  const [dirty, setDirty] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const pickerRef = useRef(null)

  const note = notes.find(n => String(n.id) === String(pinnedNoteId))

  useEffect(() => {
    if (note) {
      setEditTitle(note.title)
      setEditBody(note.body)
      setDirty(false)
      setMode('preview')
    }
  }, [pinnedNoteId])

  useEffect(() => {
    const handler = (e) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target)) setPickerOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  const handleSave = async () => {
    if (!note) return
    await onUpdateNote(note.id, { title: editTitle, body: editBody })
    setDirty(false)
    setMode('preview')
  }

  const noteTags = note ? tags.filter(t => note.tagIds?.some(id => String(id) === String(t.id))) : []

  // No note pinned — show picker
  if (!note) {
    return (
      <div className="dash-note-empty">
        <StickyNote size={28} style={{ color: 'var(--muted)', marginBottom: '8px' }} />
        <p>Pin a note to your dashboard for quick access.</p>
        <div className="dash-note-picker-wrap" ref={pickerRef}>
          <button className="btn-primary" onClick={() => setPickerOpen(!pickerOpen)}>Choose Note</button>
          {pickerOpen && (
            <div className="dash-note-picker">
              {notes.length === 0
                ? <div className="dash-note-picker-empty">No notes yet. Create one in Notes.</div>
                : notes.map(n => (
                  <button key={n.id} className="dash-note-picker-item" onClick={() => { onPinNote(n.id); setPickerOpen(false) }}>
                    <span className="dash-note-picker-title">{n.title || 'Untitled'}</span>
                    <span className="dash-note-picker-preview">{n.body.replace(/[#*_`>\u005B\u005D-]/g, '').slice(0, 50)}</span>
                  </button>
                ))
              }
            </div>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="dash-note-content">
      <div className="dash-note-head">
        <div className="dash-note-head-left">
          {mode === 'write' ? (
            <input className="dash-note-title-input" value={editTitle}
              onChange={e => { setEditTitle(e.target.value); setDirty(true) }}
              placeholder="Title..." />
          ) : (
            <div className="dash-note-title">{note.title || 'Untitled'}</div>
          )}
          {noteTags.length > 0 && (
            <div className="dash-note-tags">
              {noteTags.map(t => (
                <span key={t.id} className="dash-note-tag" style={{ background: t.color }}>#{t.name}</span>
              ))}
            </div>
          )}
        </div>
        <div className="dash-note-actions">
          <div className="editor-mode-toggle" style={{ fontSize: '0.6875rem' }}>
            <button className={`editor-mode-btn${mode === 'preview' ? ' active' : ''}`}
              onClick={() => { if (dirty) handleSave(); setMode('preview') }}>Preview</button>
            <button className={`editor-mode-btn${mode === 'write' ? ' active' : ''}`}
              onClick={() => setMode('write')}>Edit</button>
          </div>
          <div className="dash-note-picker-wrap" ref={pickerRef}>
            <button className="btn-ghost" style={{ fontSize: '0.6875rem', padding: '3px 8px' }}
              onClick={() => setPickerOpen(!pickerOpen)}>
              Switch <ChevronDown size={10} />
            </button>
            {pickerOpen && (
              <div className="dash-note-picker">
                {notes.map(n => (
                  <button key={n.id}
                    className={`dash-note-picker-item${String(n.id) === String(pinnedNoteId) ? ' active' : ''}`}
                    onClick={() => { onPinNote(n.id); setPickerOpen(false) }}>
                    <span className="dash-note-picker-title">{n.title || 'Untitled'}</span>
                    <span className="dash-note-picker-preview">{n.body.replace(/[#*_`>\u005B\u005D-]/g, '').slice(0, 50)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
      {mode === 'write' ? (
        <div className="dash-note-edit-area">
          <textarea className="dash-note-textarea" value={editBody}
            onChange={e => { setEditBody(e.target.value); setDirty(true) }}
            placeholder="Start writing..." />
          {dirty && <button className="btn-primary dash-note-save" onClick={handleSave}>Save</button>}
        </div>
      ) : (
        <div className="dash-note-preview" dangerouslySetInnerHTML={{ __html: renderMarkdown(note.body) }} />
      )}
    </div>
  )
}

/* ─── Individual Pinned Note Card ─── */

function PinnedNoteCard({ note, tags, onUpdate }) {
  const [mode, setMode] = useState('preview')
  const [expanded, setExpanded] = useState(false)
  const [editTitle, setEditTitle] = useState(note.title)
  const [editBody, setEditBody] = useState(note.body)
  const [dirty, setDirty] = useState(false)

  useEffect(() => {
    setEditTitle(note.title)
    setEditBody(note.body)
    setDirty(false)
    setMode('preview')
  }, [note.id, note.title, note.body])

  const noteTags = tags.filter(t => note.tagIds?.some(id => String(id) === String(t.id)))

  const handleSave = async () => {
    await onUpdate(note.id, { title: editTitle, body: editBody })
    setDirty(false)
    setMode('preview')
  }

  return (
    <div className="dash-note-content">
      <div className="dash-note-head">
        <div className="dash-note-head-left">
          {mode === 'write' ? (
            <input className="dash-note-title-input" value={editTitle}
              onChange={e => { setEditTitle(e.target.value); setDirty(true) }}
              placeholder="Title..." />
          ) : (
            <div className="dash-note-title">{note.title || 'Untitled'}</div>
          )}
          {noteTags.length > 0 && (
            <div className="dash-note-tags">
              {noteTags.map(t => (
                <span key={t.id} className="dash-note-tag" style={{ background: t.color }}>#{t.name}</span>
              ))}
            </div>
          )}
        </div>
        <div className="dash-note-actions">
          <button
            className={`dash-note-expand-btn${expanded ? ' expanded' : ''}`}
            onClick={() => setExpanded(!expanded)}
            title={expanded ? 'Collapse note' : 'Expand note'}
          >
            {expanded ? <ChevronsDownUp size={12} /> : <ChevronsUpDown size={12} />}
            {expanded ? 'Less' : 'More'}
          </button>
          <div className="editor-mode-toggle" style={{ fontSize: '0.6875rem' }}>
            <button className={`editor-mode-btn${mode === 'preview' ? ' active' : ''}`}
              onClick={() => { if (dirty) handleSave(); setMode('preview') }}>Preview</button>
            <button className={`editor-mode-btn${mode === 'write' ? ' active' : ''}`}
              onClick={() => setMode('write')}>Edit</button>
          </div>
        </div>
      </div>
      {mode === 'write' ? (
        <div className="dash-note-edit-area">
          <textarea className={`dash-note-textarea${expanded ? ' expanded' : ''}`} value={editBody}
            onChange={e => { setEditBody(e.target.value); setDirty(true) }}
            placeholder="Start writing..." />
          {dirty && <button className="btn-primary dash-note-save" onClick={handleSave}>Save</button>}
        </div>
      ) : (
        <div className={`dash-note-preview${expanded ? ' expanded' : ''}`} dangerouslySetInnerHTML={{ __html: renderMarkdown(note.body) }} />
      )}
    </div>
  )
}

/* ─── Widget System ─── */

const WIDGET_META = {
  stats:       { title: 'Overview' },
  overdue:     { title: 'Overdue', link: { to: '/tasks', text: 'View all' } },
  'due-today': { title: 'Due Today', link: { to: '/tasks', text: 'View all tasks' } },
  upcoming:    { title: 'Upcoming — Next 7 Days', link: { to: '/calendar', text: 'Open calendar' } },
  charts:      { title: 'Analytics' },
  'pinned-note': { title: 'Quick Note', link: { to: '/notes', text: 'All Notes' } },
  'ai-chat':   { title: 'Bobby' },
}

/* ─── AI Chat Panel (popped-out widget) ─── */

const CHAT_SUGGESTIONS = [
  'What tasks are due today?',
  'Show my overdue items',
]

function AiChatPanel() {
  const {
    messages, typing, sendMessage, cancelResponse, confirmProposal, rejectProposal,
    confirmProposals, rejectProposals,
  } = useAi()
  const [input, setInput] = useState('')
  const msgsRef = useRef(null)

  useEffect(() => {
    if (msgsRef.current) {
      msgsRef.current.scrollTop = msgsRef.current.scrollHeight
    }
  }, [messages, typing])

  const handleSend = () => {
    if (!input.trim() || typing) return
    sendMessage(input)
    setInput('')
  }

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      handleSend()
    }
  }

  return (
    <>
      <div className="ai-messages" ref={msgsRef}>
        {messages.map(msg => (
          <div key={msg.id} className={`ai-msg ai-msg-${msg.role}`}>
            {msg.role === 'bot' && (
              <div className="ai-msg-avatar"><Bot size={14} /></div>
            )}
            <div className="ai-msg-content">
              <AgentSteps steps={msg.steps} />
              <div className="ai-msg-bubble">{msg.text}</div>
              <CitationList citations={msg.citations} />
              {msg.retrieval?.attempted && (
                <div className="ai-retrieval-disclosure">
                  {msg.retrieval.abstained
                    ? `Abstained: ${msg.retrieval.reason || 'insufficient approved evidence'}`
                    : `Retrieved ${msg.retrieval.result_count} approved records`}
                </div>
              )}
              <ProposalList proposals={msg.proposals}
                onConfirm={confirmProposal} onReject={rejectProposal}
                onConfirmAll={confirmProposals} onRejectAll={rejectProposals} />
            </div>
          </div>
        ))}
        {typing && <ThinkingIndicator onCancel={cancelResponse} />}
        {messages.length <= 2 && !typing && (
          <div className="ai-suggestions">
            {CHAT_SUGGESTIONS.map((s, i) => (
              <button key={i} className="ai-suggestion" onClick={() => sendMessage(s)}>{s}</button>
            ))}
          </div>
        )}
      </div>
      <div className="ai-input-bar">
        <textarea
          className="ai-input"
          value={input}
          onChange={e => setInput(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Ask anything..."
          rows={1}
        />
        <button
          className={`ai-send${input.trim() ? ' ai-send-active' : ''}`}
          onClick={handleSend}
          disabled={!input.trim()}
        >
          <Send size={16} />
        </button>
      </div>
    </>
  )
}

const DEFAULT_LAYOUT = [
  { id: 'stats', size: 'full' },
  { id: 'charts', size: 'full' },
  { id: 'due-today', size: 'half' },
  { id: 'pinned-note', size: 'half' },
  { id: 'overdue', size: 'half' },
  { id: 'upcoming', size: 'half' },
]

function loadLayout() {
  try {
    const raw = localStorage.getItem('nw_dash_layout')
    if (raw) {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed) && parsed.length > 0 && parsed.every(w => w.id && (WIDGET_META[w.id] || w.id.startsWith('note-')))) {
        return parsed
      }
    }
  } catch { /* use default */ }
  return DEFAULT_LAYOUT
}

function persistLayout(layout) {
  localStorage.setItem('nw_dash_layout', JSON.stringify(layout))
}

// A pinned note's widget id is `note-<record id>`, and record ids contain
// hyphens themselves, so only the prefix is stripped.
function pinnedNoteIdOf(widgetId) {
  return widgetId.slice('note-'.length)
}

/* ─── Dashboard ─── */

export default function Dashboard() {
  const { user } = useAuth()
  const { settings } = useSettings()
  const { poppedOut, togglePopOut, clearChat } = useAi()
  const [tasks, setTasks] = useState([])
  const [reminders, setReminders] = useState([])
  const [allNotes, setAllNotes] = useState([])
  const [allTags, setAllTags] = useState([])
  // Record ids are strings (UUIDs, legacy_* hashes); pins written before the
  // planner store were numbers. Everything is compared as a string.
  const [pinnedNoteId, setPinnedNoteId] = useState(() => {
    const saved = localStorage.getItem('nw_pinned_note')
    return saved ? String(saved) : null
  })
  const [pinnedNoteIds, setPinnedNoteIds] = useState(() => {
    try {
      const saved = localStorage.getItem('nw_pinned_notes')
      return saved ? JSON.parse(saved).map(String) : []
    } catch { return [] }
  })
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [actionError, setActionError] = useState('')
  const [quickMode, setQuickMode] = useState(null)
  const [layout, setLayout] = useState(loadLayout)
  const [dragIdx, setDragIdx] = useState(null)
  const [overIdx, setOverIdx] = useState(null)
  const [activeStat, setActiveStat] = useState(null) // 'overdue'|'today'|'week'|'completed'|null

  const handlePinNote = (id) => {
    setPinnedNoteId(String(id))
    localStorage.setItem('nw_pinned_note', String(id))
  }

  const handleUpdateNote = async (id, updates) => {
    const updated = await updateNote(id, updates)
    setAllNotes(prev => prev.map(n => n.id === id ? updated : n))
  }

  const handleUnpinNote = (id) => {
    setPinnedNoteIds(prev => {
      const next = prev.filter(nid => String(nid) !== String(id))
      localStorage.setItem('nw_pinned_notes', JSON.stringify(next))
      return next
    })
  }

  useEffect(() => {
    let cancelled = false
    async function load() {
      try {
        const [t, r, n, tg] = await Promise.all([
          getTasks(user.id),
          getReminders(user.id),
          getNotes(user.id),
          getTags(),
        ])
        if (cancelled) return
        setTasks(t)
        setReminders(r)
        setAllNotes(n)
        setAllTags(tg)
        // Prune pinned note IDs that reference deleted notes
        const noteIds = new Set(n.map(note => String(note.id)))
        setPinnedNoteIds(prev => {
          const pruned = prev.filter(id => noteIds.has(String(id)))
          if (pruned.length !== prev.length) {
            localStorage.setItem('nw_pinned_notes', JSON.stringify(pruned))
          }
          return pruned
        })
      } catch (error) {
        // A first load with nothing cached and no server used to leave the
        // page on its spinner for good.
        if (!cancelled) setLoadError(error.message || 'Could not load your planner.')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    // Bobby confirmations and changes from other tabs or the phone.
    const onChange = () => { if (document.visibilityState !== 'hidden') void load() }
    window.addEventListener('planner:changed', onChange)
    document.addEventListener('visibilitychange', onChange)
    return () => {
      cancelled = true
      window.removeEventListener('planner:changed', onChange)
      document.removeEventListener('visibilitychange', onChange)
    }
  }, [user.id])

  /* Sync ai-chat widget with pop-out state */
  useEffect(() => {
    setLayout(prev => {
      const hasChat = prev.some(w => w.id === 'ai-chat')
      if (poppedOut && !hasChat) {
        const next = [...prev, { id: 'ai-chat', size: 'half' }]
        persistLayout(next)
        return next
      }
      if (!poppedOut && hasChat) {
        const next = prev.filter(w => w.id !== 'ai-chat')
        persistLayout(next)
        return next
      }
      return prev
    })
  }, [poppedOut])

  /* Sync pinned notes into the layout */
  useEffect(() => {
    setLayout(prev => {
      let next = [...prev]
      // Remove note widgets no longer pinned
      next = next.filter(w => !w.id.startsWith('note-') || pinnedNoteIds.includes(pinnedNoteIdOf(w.id)))
      // Add newly pinned notes not yet in layout
      for (const noteId of pinnedNoteIds) {
        const wid = `note-${noteId}`
        if (!next.some(w => w.id === wid)) {
          next.push({ id: wid, size: 'half' })
        }
      }
      // Only persist if changed
      if (JSON.stringify(next) !== JSON.stringify(prev)) {
        persistLayout(next)
        return next
      }
      return prev
    })
  }, [pinnedNoteIds])

  const todayStr = today()
  const weekStr = daysFromNow(7)

  // A task with no due date is neither overdue nor on a timeline.
  const overdue = tasks.filter(t => !t.completed && t.dueDate && t.dueDate < todayStr)
  const dueToday = tasks.filter(t => !t.completed && t.dueDate === todayStr)
  const upcoming = tasks.filter(t => !t.completed && t.dueDate > todayStr && t.dueDate <= weekStr)
  const remToday = reminders.filter(r => r.date === todayStr)
  const remUpcoming = reminders.filter(r => r.date > todayStr && r.date <= weekStr)
  const completedTasks = tasks.filter(t => t.completed)
  const completed = completedTasks.length

  const priorityData = [
    { label: 'High', value: tasks.filter(t => !t.completed && t.priority === 'high').length, color: '#D57272' },
    { label: 'Medium', value: tasks.filter(t => !t.completed && t.priority === 'medium').length, color: '#EDC78F' },
    { label: 'Low', value: tasks.filter(t => !t.completed && t.priority === 'low').length, color: '#8BD4A0' },
  ]

  const statusData = [
    { label: 'Overdue', value: overdue.length, color: '#DC2626' },
    { label: 'On Track', value: tasks.filter(t => !t.completed && (!t.dueDate || t.dueDate >= todayStr)).length, color: '#006A4E' },
    { label: 'Completed', value: completed, color: '#0AA56F' },
  ]

  const timeline = [
    ...upcoming.map(t => ({ ...t, _type: 'task' })),
    ...remUpcoming.map(r => ({ ...r, _type: 'reminder' })),
  ].sort((a, b) => {
    const aDate = a.dueDate || a.date
    const bDate = b.dueDate || b.date
    return aDate < bDate ? -1 : aDate > bDate ? 1 : 0
  })

  const handleToggle = async (id) => {
    setActionError('')
    try {
      const updated = await toggleTask(id)
      setTasks(prev => prev.map(t => t.id === id ? updated : t))
    } catch (error) {
      setActionError(error.message || 'Could not update the task.')
    }
  }

  const handleQuickTask = async (form) => {
    const { reminders: remindersList = [], ...taskData } = form
    setActionError('')
    // A failure here throws to the modal, which shows it next to the button.
    const created = await createTask({ ...taskData, userId: user.id })
    setTasks(prev => [...prev, created])
    // The task exists now, so the dialog closes here: a reminder failing
    // below used to leave it open, and a retry made a second task.
    setQuickMode(null)
    for (const rem of remindersList) {
      try {
        const reminder = await createReminder({
          userId: user.id,
          title: taskData.title,
          date: rem.date,
          time: rem.time,
          notes: '',
        })
        setReminders(prev => [...prev, reminder])
      } catch (error) {
        setActionError(`The task was added, but a reminder could not be: ${error.message}`)
      }
    }
  }

  const handleQuickReminder = async (form) => {
    setActionError('')
    const created = await createReminder({ ...form, userId: user.id })
    setReminders(prev => [...prev, created])
    setQuickMode(null)
  }

  /* ── Drag-and-drop handlers ── */

  const handleDragStart = (e, idx) => {
    setDragIdx(idx)
    e.dataTransfer.effectAllowed = 'move'
  }

  const handleDragOver = (e, idx) => {
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    if (idx !== dragIdx) setOverIdx(idx)
  }

  const handleDragLeave = () => setOverIdx(null)

  const handleDrop = (e, idx) => {
    e.preventDefault()
    if (dragIdx === null || dragIdx === idx) {
      setDragIdx(null)
      setOverIdx(null)
      return
    }
    const next = [...layout]
    const [moved] = next.splice(dragIdx, 1)
    next.splice(idx, 0, moved)
    setLayout(next)
    persistLayout(next)
    setDragIdx(null)
    setOverIdx(null)
  }

  const handleDragEnd = () => {
    setDragIdx(null)
    setOverIdx(null)
  }

  const resetLayout = () => {
    const noteWidgets = pinnedNoteIds.map(id => ({ id: `note-${id}`, size: 'half' }))
    // Preserve the popped-out AI chat widget — otherwise it disappears on reset
    // and only reappears after a page refresh (the pop-out sync effect only runs
    // when `poppedOut` itself changes).
    const chatWidget = poppedOut ? [{ id: 'ai-chat', size: 'half' }] : []
    const reset = [...DEFAULT_LAYOUT, ...noteWidgets, ...chatWidget]
    setLayout(reset)
    persistLayout(reset)
  }

  /* ── Widget content renderer ── */

  const widgetContent = (id) => {
    switch (id) {
      case 'stats': {
        const statItems = [
          { key: 'overdue', label: 'Overdue', count: overdue.length, bg: '#FFA6A6', color: '#9C4848' },
          { key: 'today', label: 'Due Today', count: dueToday.length + remToday.length, bg: '#FFEFB5', color: '#92400E' },
          { key: 'week', label: 'This Week', count: upcoming.length + remUpcoming.length, bg: '#E2FFAF', color: '#2D5016' },
          { key: 'completed', label: 'Completed', count: completed, bg: '#6ACE8D', color: '#000000' },
        ]
        const drawerItems = activeStat === 'overdue' ? overdue
          : activeStat === 'today' ? [...dueToday, ...remToday.map(r => ({ ...r, _type: 'reminder' }))]
          : activeStat === 'week' ? [...upcoming, ...remUpcoming.map(r => ({ ...r, _type: 'reminder' }))]
          : activeStat === 'completed' ? completedTasks
          : []
        const drawerLabel = statItems.find(s => s.key === activeStat)?.label || ''
        return (
          <>
            <div className="dash-stats-row">
              {statItems.map(s => (
                <div key={s.key}
                  className={`dash-stat-mini dash-stat-click dash-stat-${s.key}${activeStat === s.key ? ' dash-stat-active' : ''}`}
                  style={{ background: s.bg, '--stat-color': s.color }}
                  onClick={() => setActiveStat(prev => prev === s.key ? null : s.key)}>
                  <div className="dash-stat-n" style={{ color: s.color }}>{s.count}</div>
                  <div className="dash-stat-l">{s.label}</div>
                </div>
              ))}
            </div>
            {activeStat && (
              <div className="dash-stat-drawer">
                <div className="dash-stat-drawer-head">
                  <span className="dash-stat-drawer-title">{drawerLabel}</span>
                  <span className="dash-stat-drawer-count">{drawerItems.length} item{drawerItems.length !== 1 ? 's' : ''}</span>
                </div>
                {drawerItems.length === 0 ? (
                  <p className="dash-empty">
                    {activeStat === 'overdue' ? 'No overdue items — you\'re on track!'
                      : activeStat === 'today' ? 'Nothing due today — enjoy your day!'
                      : activeStat === 'week' ? 'Nothing scheduled this week.'
                      : 'No completed tasks yet.'}
                  </p>
                ) : (
                  <div className="dash-stat-drawer-list">
                    {drawerItems.map(item =>
                      item._type === 'reminder'
                        ? <ReminderRow key={`r-${item.id}`} reminder={item} showDate />
                        : <TaskRow key={`t-${item.id}`} task={item} onToggle={handleToggle} showDate dueDateAlerts={settings.dueDateAlerts} />
                    )}
                  </div>
                )}
              </div>
            )}
          </>
        )
      }

      case 'overdue':
        return overdue.length === 0
          ? <p className="dash-empty">No overdue items — you're on track!</p>
          : overdue.map(task => <TaskRow key={task.id} task={task} onToggle={handleToggle} dueDateAlerts={settings.dueDateAlerts} />)

      case 'due-today':
        return dueToday.length === 0 && remToday.length === 0
          ? <p className="dash-empty">Nothing due today — enjoy your day!</p>
          : <>
              {dueToday.map(task => <TaskRow key={task.id} task={task} onToggle={handleToggle} dueDateAlerts={settings.dueDateAlerts} />)}
              {remToday.map(rem => <ReminderRow key={rem.id} reminder={rem} />)}
            </>

      case 'upcoming':
        return timeline.length === 0
          ? <p className="dash-empty">Nothing scheduled for the next 7 days.</p>
          : timeline.map(item =>
              item._type === 'task'
                ? <TaskRow key={`t-${item.id}`} task={item} onToggle={handleToggle} showDate dueDateAlerts={settings.dueDateAlerts} />
                : <ReminderRow key={`r-${item.id}`} reminder={item} showDate />
            )

      case 'charts':
        return <DashboardAnalytics key={user.id} userId={user.id} priority={priorityData}
          status={statusData} tasks={tasks} reminders={reminders} notes={allNotes} tags={allTags} />

      case 'pinned-note':
        return <DashNoteWidget notes={allNotes} tags={allTags}
          pinnedNoteId={pinnedNoteId} onPinNote={handlePinNote}
          onUpdateNote={handleUpdateNote} />

      case 'ai-chat':
        return <AiChatPanel />

      default:
        if (id.startsWith('note-')) {
          const noteId = pinnedNoteIdOf(id)
          const note = allNotes.find(n => String(n.id) === noteId)
          if (!note) return <p className="dash-empty">Note not found.</p>
          return <PinnedNoteCard note={note} tags={allTags} onUpdate={handleUpdateNote} />
        }
        return null
    }
  }

  /* ── Render ── */

  if (loading) return (
    <div className="page-body" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '60vh' }}>
      <p style={{ color: 'var(--muted)' }}>Loading your planner...</p>
    </div>
  )

  if (loadError) return <LoadFailed message={loadError} />

  const hour = new Date().getHours()
  const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening'
  const firstName = user.name?.split(' ')[0] || ''

  return (
    <>
      <div className="page-header">
        <div className="page-header-left">
          <h1>{greeting}, {firstName}</h1>
          <p>{new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}</p>
        </div>
        <div className="dash-quick-btns">
          <button className="btn-ghost" onClick={resetLayout} title="Reset dashboard layout">
            <RotateCcw size={14} /> Reset
          </button>
          <button className="btn-primary" onClick={() => setQuickMode('task')}>+ Quick Task</button>
          <button className="btn-secondary" onClick={() => setQuickMode('reminder')}>+ Quick Reminder</button>
        </div>
      </div>

      <div className="page-body">
        {actionError && <p className="login-error" role="alert">{actionError}</p>}
        <div className="dash-widget-grid">
          {layout.map((widget, idx) => {
            const isNote = widget.id.startsWith('note-')
            const noteId = isNote ? pinnedNoteIdOf(widget.id) : null
            const noteObj = isNote ? allNotes.find(n => String(n.id) === noteId) : null
            const meta = WIDGET_META[widget.id] || (isNote ? { title: noteObj?.title || 'Note' } : { title: '?' })
            return (
              <div
                key={widget.id}
                className={
                  'dash-widget'
                  + ` dash-widget-${widget.size}`
                  + (widget.id === 'ai-chat' ? ' dash-widget-chat' : '')
                  + (widget.id === 'pinned-note' ? ' dash-widget-note' : '')
                  + (isNote ? ' dash-widget-pinned' : '')
                  + (widget.id === 'overdue' && overdue.length > 0 ? ' dash-widget-alert' : '')
                  + (dragIdx === idx ? ' dash-widget-dragging' : '')
                  + (overIdx === idx ? ' dash-widget-dragover' : '')
                }
                draggable
                onDragStart={(e) => handleDragStart(e, idx)}
                onDragOver={(e) => handleDragOver(e, idx)}
                onDragLeave={handleDragLeave}
                onDrop={(e) => handleDrop(e, idx)}
                onDragEnd={handleDragEnd}
              >
                <div className="dash-widget-handle">
                  <div className="dash-widget-grip"><GripVertical size={14} /></div>
                  {widget.id === 'ai-chat' && <Bot size={14} className="dash-widget-icon" />}
                  {isNote && <StickyNote size={14} className="dash-widget-icon" />}
                  <span className="dash-widget-title">{meta.title}</span>
                  {widget.id === 'ai-chat' && <span className="ai-badge">Beta</span>}
                  {isNote && (
                    <button className="dash-unpin-btn" onClick={() => handleUnpinNote(noteId)} title="Unpin from Dashboard">
                      <PinIcon size={11} /> Unpin
                    </button>
                  )}
                  {meta.link && (
                    <Link to={meta.link.to} className="dash-widget-link">{meta.link.text}</Link>
                  )}
                  {isNote && <Link to="/notes" className="dash-widget-link">Open</Link>}
                  {widget.id === 'ai-chat' && (
                    <div className="dash-widget-chat-actions">
                      <button className="ai-header-btn" onClick={clearChat} title="Clear chat"><Trash2 size={12} /></button>
                      <button className="ai-header-btn" onClick={togglePopOut} title="Dock to sidebar"><PanelRightOpen size={14} /></button>
                    </div>
                  )}
                </div>
                <div className="dash-widget-body">
                  {widgetContent(widget.id)}
                </div>
              </div>
            )
          })}

        </div>
      </div>

      {quickMode === 'task' && <QuickTaskModal onSave={handleQuickTask} onClose={() => setQuickMode(null)} />}
      {quickMode === 'reminder' && <QuickReminderModal onSave={handleQuickReminder} onClose={() => setQuickMode(null)} />}
    </>
  )
}
