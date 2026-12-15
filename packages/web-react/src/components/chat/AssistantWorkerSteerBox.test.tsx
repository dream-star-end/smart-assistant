import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { AssistantWorkerSteerBox } from './AssistantWorkerSteerBox'

afterEach(cleanup)

it('keeps the draft after rejection and prevents a second submission before React commits', async () => {
  const onClose = vi.fn()
  let requests = 0
  const onSubmit = async () => {
    requests++
    if (requests === 1) {
      fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', ctrlKey: true })
      throw new Error('connection lost')
    }
    return true
  }
  render(<AssistantWorkerSteerBox itemId="row" jobId="job" onSubmit={onSubmit} onClose={onClose} />)
  const input = screen.getByRole('textbox')
  fireEvent.change(input, { target: { value: '补充价格' } })
  const submit = screen.getByRole('button', { name: '发送' })
  await act(async () => { fireEvent.click(submit) })
  expect(requests).toBe(1)
  expect(onClose).not.toHaveBeenCalled()
  expect(input).toHaveValue('补充价格')
  expect(screen.getByRole('status')).toHaveTextContent('待确认')
  expect(submit).toBeEnabled()
  await act(async () => { fireEvent.click(submit) })
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(input).toHaveValue('')
})

it('a late response cannot clear or close another worker’s draft', async () => {
  const onClose = vi.fn()
  let finish!: (ok: boolean) => void
  const pending = new Promise<boolean>(resolve => { finish = resolve })
  const props = { itemId: 'row', jobId: 'first', onSubmit: () => pending, onClose }
  const { rerender } = render(<AssistantWorkerSteerBox {...props} />)
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '第一项' } })
  fireEvent.click(screen.getByRole('button', { name: '发送' }))
  expect(screen.getByRole('textbox')).toBeDisabled()
  rerender(<AssistantWorkerSteerBox {...props} jobId="second" />)
  const next = screen.getByRole('textbox')
  expect(next).toBeEnabled()
  expect(next).toHaveValue('')
  fireEvent.change(next, { target: { value: '第二项' } })
  await act(async () => { finish(true) })
  expect(onClose).not.toHaveBeenCalled()
  expect(next).toHaveValue('第二项')
})
