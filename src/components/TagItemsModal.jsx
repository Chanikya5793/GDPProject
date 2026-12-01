import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import dayjs from 'dayjs'
import { Link } from 'react-router-dom'
import { X } from 'lucide-react'
import TagChips from './TagChips'

const KINDS = [
  { key: 'tasks', label: 'Tasks', path: '/tasks', date: item => item.dueDate },
  { key: 'reminders', label: 'Reminders', path: '/reminders', date: item => item.date },
  { key: 'notes', label: 'Notes', path: '/notes', date: () => null },
]

function formatDay(value) {
  const day = dayjs(value)
  if (!day.isValid()) return value
  return day.format(day.year() === dayjs().year() ? 'ddd, MMM D' : 'MMM D, YYYY')
}

/** Every task, reminder and note that carries one tag, grouped by kind. */
export function itemsWithTag(tagId, { tasks = [], reminders = [], notes = [] }) {
  const has = item => (item.tagIds || []).some(id => String(id) === String(tagId))
  return { tasks: tasks.filter(has), reminders: reminders.filter(has), notes: notes.filter(has) }
}

export default function TagItemsModal({ tag, records, onClose }) {
  useEffect(() => {
    const onKey = event => { if (event.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const groups = itemsWithTag(tag.id, records)
  const total = KINDS.reduce((sum, kind) => sum + groups[kind.key].length, 0)

  // Portaled: the dashboard grid transforms its widgets, which would trap a
  // fixed overlay inside the analytics card.
  return createPortal(
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal tag-items-modal" role="dialog" aria-modal="true" aria-labelledby="tag-items-title"
        onClick={event => event.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title" id="tag-items-title">
            <TagChips ids={[tag.id]} tags={[tag]} /> <span>{total} {total === 1 ? 'item' : 'items'}</span>
          </h2>
          <button type="button" className="modal-close" aria-label="Close" onClick={onClose}><X size={16} /></button>
        </div>
        {total === 0 && <p className="tag-items-empty">Nothing has this tag yet.</p>}
        {KINDS.map(kind => groups[kind.key].length > 0 && (
          <section key={kind.key} className="tag-items-group">
            <h3>{kind.label} <span>{groups[kind.key].length}</span></h3>
            <ul>
              {groups[kind.key].map(item => (
                <li key={item.id} className={item.completed ? 'tag-item-done' : undefined}>
                  <Link to={kind.path} onClick={onClose}>
                    <span className="tag-item-title">{item.title || 'Untitled'}</span>
                    {kind.date(item) && <span className="tag-item-date">{formatDay(kind.date(item))}</span>}
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>,
    document.body,
  )
}
