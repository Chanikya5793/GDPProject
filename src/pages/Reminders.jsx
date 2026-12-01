import TagPicker from '../components/TagPicker'
import TagChips from '../components/TagChips'
import { getTags } from '../api/tags'
import { useState, useEffect } from 'react'
import { useAuth } from '../context/AuthContext'
import { getReminders, createReminder, updateReminder, deleteReminder } from '../api/reminders'
import { Bell, Pencil, Trash2, List, LayoutGrid, X, ShieldCheck } from 'lucide-react'
import RepeatBadge from '../components/RepeatBadge'
import ConfirmDialog from '../components/ConfirmDialog'
import AskAiButton from '../components/AskAiButton'
import '../css/Reminders.css'
import LoadFailed from '../components/LoadFailed'
import SubmitButton, { SubmitError, useSubmit } from '../components/SubmitButton'
import { usePlannerRefresh } from '../api/plannerEvents'

function localDateStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function today() {
  return localDateStr()
}

function formatTime(t) {
  if (!t) return ''
  const [h, m] = t.split(':')
  const hour = parseInt(h)
  const ampm = hour >= 12 ? 'PM' : 'AM'
  return `${hour % 12 || 12}:${m} ${ampm}`
}

function formatGroupDate(dateStr) {
  const d = new Date(dateStr + 'T00:00:00')
  const todayStr = today()
  if (dateStr === todayStr) {
    return 'Today - ' + d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })
  }
  return d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })
}

function ReminderModal({ reminder, onSave, onClose }) {
  const [form, setForm] = useState({
    title: reminder?.title || '',
    date: reminder?.date || today(),
    time: reminder?.time || '',
    tagIds: reminder?.tagIds ?? [],
    notes: reminder?.notes || '',
    _approvedForAi: reminder?._approvedForAi ?? true,
  })

  const [titleError, setTitleError] = useState(false)
  const { submit, busy, error } = useSubmit(onSave)

  const set = (k, v) => setForm(prev => ({ ...prev, [k]: v }))

  const handleSubmit = (e) => {
  e.preventDefault()

  if (!form.title.trim()) {
    setTitleError(true)
    return
  }

  setTitleError(false)
  submit({ ...form, title: form.title.trim() })
}

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">{reminder ? 'Edit Reminder' : 'New Reminder'}</h2>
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
                placeholder="What do you need to remember?"
                autoFocus
              />{titleError && (
              <div className="form-error">* This is a required field</div>)}
            </div>
            <div className="form-grid-2">
              <div className="form-group">
                <label className="form-label">Date</label>
                <input className="form-input" type="date" value={form.date} onChange={e => set('date', e.target.value)}/>
              </div>
              <div className="form-group">
                <label className="form-label">Time</label>
                <input className="form-input" type="time" value={form.time} onChange={e => set('time', e.target.value)} />
              </div>
            </div>
            <TagPicker value={form.tagIds} onChange={ids => set('tagIds', ids)} />
            <div className="form-group">
              <label className="form-label">Notes</label>
              <textarea className="form-textarea" rows={3} value={form.notes} onChange={e => set('notes', e.target.value)} placeholder="Any additional details..." />
            </div>
            <label className="form-checkbox">
              <input type="checkbox" checked={form._approvedForAi}
                onChange={e => set('_approvedForAi', e.target.checked)} />
              <ShieldCheck size={14} />
              <span>Approve this reminder for AI retrieval</span>
            </label>
          </div>
          <SubmitError message={error} />
          <div className="form-actions">
            <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
            <SubmitButton busy={busy}>{reminder ? 'Save Changes' : 'Add Reminder'}</SubmitButton>
          </div>
        </form>
      </div>
    </div>
  )
}

function ReminderCard({ reminder, tags, onEdit, onDelete }) {
  const todayStr = today()
  const isOverdue = reminder.date < todayStr
  const isToday = reminder.date === todayStr

  return (
    <div
      className={`rem-card${isOverdue ? ' rem-overdue' : ''}${isToday ? ' rem-today' : ''}`}
      onMouseDown={e => { if (e.detail > 1) e.preventDefault() }}
      onDoubleClick={e => { if (!e.target.closest('button')) onEdit(reminder) }}
      title="Double-click to edit"
    >
      <div className="rem-card-left">
        <div className="rem-bell-wrap"><Bell size={18} /></div>
        <div className="rem-time-block">
          <div className="rem-time">{formatTime(reminder.time) || '--:--'}</div>
        </div>
      </div>
      <div className="rem-card-body">
        <div className="rem-card-title">{reminder.title}</div>
        <div className="rem-card-meta">
          {isOverdue && <span style={{ color: 'var(--red)', fontWeight: 600, fontSize: '0.75rem' }}>⚠ Overdue</span>}
          {isToday && !isOverdue && <span style={{ color: 'var(--green)', fontWeight: 600, fontSize: '0.75rem' }}>📅 Today</span>}
          {!isOverdue && !isToday && <span style={{ fontSize: '0.75rem', color: 'var(--muted)' }}>Upcoming</span>}
          <RepeatBadge recurrence={reminder.recurrence} />
          <TagChips ids={reminder.tagIds} tags={tags} />
        </div>
        {reminder.notes && <div className="rem-notes">{reminder.notes}</div>}
      </div>
      <div className="rem-card-actions">
        <AskAiButton record={reminder} kind="reminder" />
        <button className="btn-icon" title="Edit" onClick={() => onEdit(reminder)}>
          <Pencil size={14} />
        </button>
        <button className="btn-icon btn-icon-danger" title="Delete" onClick={() => onDelete(reminder.id)}>
          <Trash2 size={14} />
        </button>
      </div>
    </div>
  )
}

export default function Reminders() {
  const { user } = useAuth()
  const [reminders, setReminders] = useState([])
  const [tags, setTags] = useState([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [view, setView] = useState('list')
  const [filter, setFilter] = useState('upcoming')
  const [modalReminder, setModalReminder] = useState(null)
  const [showModal, setShowModal] = useState(false)
  const [confirmDeleteId, setConfirmDeleteId] = useState(null)

  useEffect(() => {
    getReminders(user.id).then(r => setReminders(r))
      .catch(error => setLoadError(error.message || 'Could not load your reminders.'))
      .finally(() => setLoading(false))
  }, [user.id])

  const refreshTags = () => getTags().then(setTags).catch(() => {})
  usePlannerRefresh(() => Promise.all([getReminders(user.id), getTags()])
    .then(([r, tg]) => { setReminders(r); setTags(tg) }).catch(() => {}))
  useEffect(() => {
    let active = true
    getTags().then(value => { if (active) setTags(value) }).catch(() => {})
    return () => { active = false }
  }, [user.id])

  const handleSave = async (form) => {
    void refreshTags()
    if (modalReminder) {
      const updated = await updateReminder(modalReminder.id, form)
      setReminders(prev => prev.map(r => r.id === modalReminder.id ? updated : r))
    } else {
      const created = await createReminder({ ...form, userId: user.id })
      setReminders(prev => [...prev, created])
    }
    setShowModal(false)
    setModalReminder(null)
  }

  const handleDelete = async () => {
    const id = confirmDeleteId
    await deleteReminder(id)
    setReminders(prev => prev.filter(r => r.id !== id))
    setConfirmDeleteId(null)
  }

  const handleEdit = (rem) => {
    setModalReminder(rem)
    setShowModal(true)
  }

  const todayStr = today()
  let filtered = [...reminders]
  if (filter === 'upcoming') filtered = filtered.filter(r => r.date >= todayStr)
  if (filter === 'past') filtered = filtered.filter(r => r.date < todayStr)

  filtered.sort((a, b) => a.date.localeCompare(b.date) || (a.time || '').localeCompare(b.time || ''))

  const groups = []
  let lastDate = null
  for (const rem of filtered) {
    if (rem.date !== lastDate) {
      groups.push({ date: rem.date, reminders: [rem] })
      lastDate = rem.date
    } else {
      groups[groups.length - 1].reminders.push(rem)
    }
  }

  const totalToday = reminders.filter(r => r.date === todayStr).length
  const totalUpcoming = reminders.filter(r => r.date > todayStr).length
  const totalOverdue = reminders.filter(r => r.date < todayStr).length

  if (loadError) return <LoadFailed message={loadError} />
  if (loading) return <div className="page-body" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '60vh' }}><p style={{ color: 'var(--muted)' }}>Loading reminders...</p></div>

  return (
    <>
      <div className="page-header">
        <div className="page-header-left">
          <h1>Reminders</h1>
          <p>
            {totalToday > 0 && <span style={{ color: 'var(--green)', fontWeight: 600 }}>{totalToday} today · </span>}
            {totalUpcoming} upcoming
            {totalOverdue > 0 && <span style={{ color: 'var(--red)' }}> · {totalOverdue} overdue</span>}
          </p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <button className="btn-primary" onClick={() => { setModalReminder(null); setShowModal(true) }}>+ Add Reminder</button>
          <div className="view-toggle">
            <button className={`view-toggle-btn${view === 'list' ? ' active' : ''}`} title="List view" onClick={() => setView('list')}><List size={16} /></button>
            <button className={`view-toggle-btn${view === 'grid' ? ' active' : ''}`} title="Grid view" onClick={() => setView('grid')}><LayoutGrid size={16} /></button>
          </div>
        </div>
      </div>

      <div className="page-body">
        <div className="rem-filter-bar">
          {['upcoming', 'past', 'all'].map(f => (
            <button key={f} className={`filter-pill${filter === f ? ' active' : ''}`} onClick={() => setFilter(f)}>
              {f.charAt(0).toUpperCase() + f.slice(1)}
            </button>
          ))}
        </div>

        {groups.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-icon">🔔</div>
            <h3>No reminders found</h3>
            <p>Try adjusting your filter or add a new reminder.</p>
          </div>
        ) : (
          <div className="rem-list">
            {groups.map(group => (
              <div key={group.date} className="rem-group">
                <div className={`rem-group-label${group.date === todayStr ? ' rem-group-today' : ''}${group.date < todayStr ? ' rem-group-past' : ''}`}>
                  {group.date < todayStr ? '⚠ ' : ''}{formatGroupDate(group.date)}
                </div>
                {view === 'grid' ? (
                  <div className="rem-grid">
                    {group.reminders.map(r => <ReminderCard key={r.id} reminder={r} tags={tags} onEdit={handleEdit} onDelete={setConfirmDeleteId} />)}
                  </div>
                ) : (
                  group.reminders.map(r => <ReminderCard key={r.id} reminder={r} tags={tags} onEdit={handleEdit} onDelete={setConfirmDeleteId} />)
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {showModal && (
        <ReminderModal
          reminder={modalReminder}
          onSave={handleSave}
          onClose={() => { setShowModal(false); setModalReminder(null) }}
        />
      )}

      {confirmDeleteId !== null && (
        <ConfirmDialog
          title="Delete reminder?"
          message={`"${reminders.find(r => r.id === confirmDeleteId)?.title || 'This reminder'}" will be moved to the Recycle Bin. You can restore it later from Settings.`}
          confirmLabel="Delete"
          onConfirm={handleDelete}
          onClose={() => setConfirmDeleteId(null)}
        />
      )}
    </>
  )
}
