import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import TagChips from './TagChips'

const TAGS = [
  { id: 'lab', name: 'Lab', color: '#FEE2E2' },
  { id: 'cs', name: 'CS', color: '#DCFCE7' },
]

describe('showing an item’s tags', () => {
  it('draws each tag in its own color', () => {
    render(<TagChips ids={['lab']} tags={TAGS} />)
    expect(screen.getByText('#Lab')).toHaveStyle({ background: '#FEE2E2' })
    expect(screen.queryByText('#CS')).not.toBeInTheDocument()
  })

  it('skips ids that are no longer in the catalog', () => {
    render(<TagChips ids={['gone', 'cs']} tags={TAGS} />)
    expect(screen.getAllByText(/^#/)).toHaveLength(1)
  })

  it('renders nothing for an untagged item', () => {
    const { container } = render(<TagChips ids={[]} tags={TAGS} />)
    expect(container).toBeEmptyDOMElement()
  })
})
