import { useEffect, useState } from 'react'
import { Tags } from 'lucide-react'
import { createTag, deleteTag, getTags, updateTag } from '../api/tags'
import { DEFAULT_TAG_COLOR, TAG_SWATCHES, isPresetColor } from '../utils/tagColors'

const EMPTY = { name: '', color: DEFAULT_TAG_COLOR }

function ColorChoice({ value, disabled, onChange }) {
  const custom = !isPresetColor(value)
  return (
    <fieldset className="tag-swatches">
      <legend className="form-label">Tag color</legend>
      {TAG_SWATCHES.map(swatch => {
        const checked = swatch.color.toLowerCase() === String(value).toLowerCase()
        return (
          <label key={swatch.color} className={`tag-swatch${checked ? ' selected' : ''}`}
            style={{ background: swatch.color }} title={swatch.name}>
            <input type="radio" name="tag-color" value={swatch.color} aria-label={swatch.name}
              checked={checked} disabled={disabled} onChange={() => onChange(swatch.color)} />
          </label>
        )
      })}
      <label className={`tag-swatch-custom${custom ? ' selected' : ''}`}>
        <input type="color" aria-label="Custom color" value={value} disabled={disabled}
          onChange={event => onChange(event.target.value)} />
        Custom
      </label>
    </fieldset>
  )
}

export default function TagSettings() {
  const [tags, setTags] = useState(null)
  const [editing, setEditing] = useState(null)
  const [form, setForm] = useState(EMPTY)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    getTags().then(value => { if (active) setTags(value) })
      .catch(() => { if (active) setError('Could not load tags.') })
    return () => { active = false }
  }, [])

  async function changeTag(action) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await action()
      setEditing(null)
      setForm(EMPTY)
      setTags(await getTags())
    } catch (failure) {
      setError(failure.message || 'Could not save tags.')
    } finally {
      setBusy(false)
    }
  }

  function confirmDelete(tag) {
    const message = `Delete the “${tag.name}” tag? It disappears from every task, reminder, and note that uses it. The items themselves are kept.`
    if (window.confirm(message)) void changeTag(() => deleteTag(tag.id))
  }

  return (
    <section className="settings-section">
      <div className="settings-section-header"><Tags size={18} /><h2>Tags</h2></div>
      {tags === null && !error && <p role="status">Loading tags…</p>}
      {tags?.length === 0 && <p className="tag-picker-empty">No tags yet. Add one below.</p>}
      {tags?.map(tag => (
        <div className="settings-row" key={tag.id}>
          <span className="tag-chip" style={{ background: tag.color }}>#{tag.name}</span>
          <div className="settings-profile-actions">
            <button className="btn-ghost" disabled={busy} onClick={() => {
              setEditing(tag.id)
              setForm({ name: tag.name, color: tag.color })
            }} aria-label={`Edit ${tag.name}`}>Edit</button>
            <button className="btn-ghost" disabled={busy} onClick={() => confirmDelete(tag)}
              aria-label={`Delete ${tag.name}`}>Delete</button>
          </div>
        </div>
      ))}
      <form className="settings-profile-form" onSubmit={event => {
        event.preventDefault()
        if (!form.name.trim()) return
        const data = { ...form, name: form.name.trim() }
        void changeTag(() => editing === null ? createTag(data) : updateTag(editing, data))
      }}>
        <label className="form-group">
          <span className="form-label">{editing === null ? 'New tag name' : 'Tag name'}</span>
          <input className="form-input" value={form.name} maxLength={80} disabled={busy} required
            onChange={event => setForm({ ...form, name: event.target.value })} />
        </label>
        <ColorChoice value={form.color} disabled={busy} onChange={color => setForm({ ...form, color })} />
        {form.name.trim() && (
          <p className="tag-picker-empty">Preview: <span className="tag-chip" style={{ background: form.color }}>#{form.name.trim()}</span></p>
        )}
        {error && <p role="alert" className="login-error">{error}</p>}
        <div className="settings-profile-actions">
          {editing !== null && <button type="button" className="btn-ghost" disabled={busy} onClick={() => {
            setEditing(null)
            setForm(EMPTY)
          }}>Cancel</button>}
          <button type="submit" className="btn-primary" disabled={busy || !form.name.trim()}>
            {editing === null ? 'Add tag' : 'Save tag'}
          </button>
        </div>
      </form>
    </section>
  )
}
