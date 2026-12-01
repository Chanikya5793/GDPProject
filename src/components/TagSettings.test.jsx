import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import TagSettings from './TagSettings'
import { createTag, deleteTag, getTags, updateTag } from '../api/tags'

vi.mock('../api/tags', () => ({
  getTags: vi.fn(), createTag: vi.fn(), updateTag: vi.fn(), deleteTag: vi.fn(),
}))

describe('managing tags in Settings', () => {
  beforeEach(() => {
    vi.mocked(getTags).mockResolvedValue([{ id: 'lab', name: 'Lab', color: '#DBEAFE' }])
    vi.mocked(updateTag).mockResolvedValue({})
    vi.mocked(createTag).mockResolvedValue({})
    vi.mocked(deleteTag).mockResolvedValue({ success: true })
  })

  it('recolors a tag with a preset swatch', async () => {
    render(<TagSettings />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Lab' }))
    fireEvent.click(screen.getByRole('radio', { name: 'Red' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save tag' }))
    await waitFor(() => expect(updateTag).toHaveBeenCalledWith('lab', { name: 'Lab', color: '#FEE2E2' }))
  })

  it('creates a tag on its own, without any item', async () => {
    render(<TagSettings />)
    await screen.findByText('#Lab')
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Exam' } })
    fireEvent.click(screen.getByRole('radio', { name: 'Teal' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add tag' }))
    await waitFor(() => expect(createTag).toHaveBeenCalledWith({ name: 'Exam', color: '#CCFBF1' }))
  })

  it('deletes after a confirmation that says items are kept', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<TagSettings />)
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Lab' }))
    expect(confirm.mock.calls[0][0]).toMatch(/items themselves are kept/)
    await waitFor(() => expect(deleteTag).toHaveBeenCalledWith('lab'))
    confirm.mockRestore()
  })
})
