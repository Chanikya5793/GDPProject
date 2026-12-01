import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import TagPicker from './TagPicker'
import { getTags } from '../api/tags'

vi.mock('../api/tags', () => ({ getTags: vi.fn() }))

describe('choosing tags for one item', () => {
  beforeEach(() => vi.mocked(getTags).mockReset())

  it('unticking a tag removes only that tag from the item', async () => {
    vi.mocked(getTags).mockResolvedValue([
      { id: 'lab', name: 'Lab', color: '#FEE2E2' },
      { id: 'cs', name: 'CS', color: '#DCFCE7' },
    ])
    const onChange = vi.fn()
    render(<TagPicker value={['lab', 'cs']} onChange={onChange} />)
    const lab = await screen.findByRole('checkbox', { name: '#Lab' })
    expect(lab).toBeChecked()
    fireEvent.click(lab)
    expect(onChange).toHaveBeenCalledWith(['cs'])
  })

  it('points to Settings when there are no tags yet', async () => {
    vi.mocked(getTags).mockResolvedValue([])
    render(<TagPicker value={[]} onChange={() => {}} />)
    expect(await screen.findByRole('link', { name: 'Settings' })).toHaveAttribute('href', '#/settings')
  })
})
