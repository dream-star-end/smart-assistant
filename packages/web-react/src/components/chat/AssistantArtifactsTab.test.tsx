import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createMemoryAuthSession } from '../../lib/authSession'
import { AssistantArtifactsTab } from './AssistantArtifactsTab'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function row(n: number, kind = 'markdown') {
  const name = `市场报告年度体检数据分析长文件名-v${n}.${kind === 'image' ? 'png' : 'md'}`
  return { name, kind, path: '/generated/' + name, jobId: 'job', createdAt: 1000, taskTitle: '测试' }
}

it('finds the image beyond 30 documents, keeps the version suffix and reuses the loaded category', async () => {
  const auth = createMemoryAuthSession(() => {}, 'token')
  const image = row(31, 'image')
  const fetcher = vi.fn(async (url: string) => Response.json(url.endsWith('?kind=image')
    ? { ok: true, items: [image], total: 1 }
    : { ok: true, items: Array.from({ length: 30 }, (_, i) => row(i)), total: 31 }))
  vi.stubGlobal('fetch', fetcher)
  const onPreviewArtifact = vi.fn()
  render(<AssistantArtifactsTab auth={auth} onPreviewArtifact={onPreviewArtifact} />)
  expect(await screen.findAllByTestId('assistant-artifact-shelf-item')).toHaveLength(30)
  fireEvent.click(screen.getByTestId('assistant-artifacts-filter-image'))
  const item = await screen.findByTestId('assistant-artifact-shelf-item')
  expect(item).toHaveTextContent(image.name)
  expect(item.querySelector('[title] > :last-child')).toHaveTextContent('v31.png')
  fireEvent.click(item)
  expect(onPreviewArtifact).toHaveBeenCalledWith({ path: image.path, name: image.name, kind: 'image' })
  fireEvent.click(screen.getByTestId('assistant-artifacts-filter-all'))
  fireEvent.click(screen.getByTestId('assistant-artifacts-filter-image'))
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(screen.getByTestId('assistant-artifact-shelf-item')).toHaveTextContent(image.name)
})

it('distinguishes a sparse window from a final empty result; retries the same cursor and deduplicates paths', async () => {
  const auth = createMemoryAuthSession(() => {}, 'token')
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ ok: true, items: [], total: 0, nextCursor: 'all:1:2:0' }))
    .mockResolvedValueOnce(Response.json({ ok: true, items: [row(2)], total: 2, nextCursor: 'all:1:1:0' }))
    .mockResolvedValueOnce(Response.json({ ok: false }))
    .mockResolvedValueOnce(Response.json({ ok: true, items: [row(2), row(1)], total: 2 }))
  vi.stubGlobal('fetch', fetcher)
  render(<AssistantArtifactsTab auth={auth} />)
  expect(await screen.findByText('这批记录中没有匹配的成果。')).toBeVisible()
  fireEvent.click(screen.getByTestId('assistant-artifacts-more'))
  await screen.findByTestId('assistant-artifact-shelf-item')
  fireEvent.click(screen.getByTestId('assistant-artifacts-more'))
  const retry = await screen.findByTestId('assistant-artifacts-retry')
  expect(screen.getByTestId('assistant-artifact-shelf-item')).toHaveTextContent(row(2).name)
  await act(async () => { fireEvent.click(retry) })
  expect(fetcher.mock.calls[2]?.[0]).toBe('/api/assistant/artifacts?cursor=all%3A1%3A1%3A0')
  expect(fetcher.mock.calls[3]?.[0]).toBe(fetcher.mock.calls[2]?.[0])
  expect(screen.getAllByTestId('assistant-artifact-shelf-item')).toHaveLength(2)
  expect(screen.queryByTestId('assistant-artifacts-more')).toBeNull()
})
