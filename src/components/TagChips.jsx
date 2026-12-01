export default function TagChips({ ids = [], tags = [], className = '' }) {
  const wanted = new Set(ids.map(String))
  const shown = tags.filter(tag => wanted.has(String(tag.id)))
  if (!shown.length) return null
  return (
    <span className={`tag-chips ${className}`.trim()} aria-label="Tags">
      {shown.map(tag => (
        <span key={tag.id} className="tag-chip" style={{ background: tag.color }}>#{tag.name}</span>
      ))}
    </span>
  )
}
