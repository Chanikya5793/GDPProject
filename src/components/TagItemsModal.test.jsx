import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import TagItemsModal, { itemsWithTag } from './TagItemsModal'

const lab = { id: 'tag_lab', name: 'Lab', color: '#FEE2E2' }
const records = {
  tasks: [
    { id: 't1', title: 'Lab report', dueDate: '2026-12-02', tagIds: ['tag_lab'] },
    { id: 't2', title: 'Essay', tagIds: ['cs'] },
  ],
  reminders: [{ id: 'r1', title: 'Book the lab', date: '2026-12-01', tagIds: ['tag_lab', 'cs'] }],
  notes: [{ id: 'n1', title: 'Lab notes', tagIds: [1] }, { id: 'n2', title: 'Results', tagIds: ['tag_lab'] }],
}

describe('itemsWithTag', () => {
  it('keeps every kind that carries the tag and nothing else', () => {
    const found = itemsWithTag('tag_lab', records)
    expect(found.tasks.map(item => item.id)).toEqual(['t1'])
    expect(found.reminders.map(item => item.id)).toEqual(['r1'])
    expect(found.notes.map(item => item.id)).toEqual(['n2'])
  })

  it('matches numeric legacy ids as strings', () => {
    expect(itemsWithTag('1', records).notes.map(item => item.id)).toEqual(['n1'])
  })
})

describe('TagItemsModal', () => {
  it('lists tagged items grouped by kind with a total', () => {
    render(<MemoryRouter><TagItemsModal tag={lab} records={records} onClose={() => {}} /></MemoryRouter>)
    expect(screen.getByText('3 items')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Lab report/ })).toHaveAttribute('href', '/tasks')
    expect(screen.getByRole('link', { name: /Book the lab/ })).toHaveAttribute('href', '/reminders')
    expect(screen.getByRole('link', { name: /Results/ })).toHaveAttribute('href', '/notes')
    expect(screen.queryByText('Essay')).not.toBeInTheDocument()
  })

  it('says so when nothing has the tag, and closes on Escape', () => {
    const onClose = vi.fn()
    render(<MemoryRouter><TagItemsModal tag={{ ...lab, id: 'none' }} records={records} onClose={onClose} /></MemoryRouter>)
    expect(screen.getByText('Nothing has this tag yet.')).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
  })
})
