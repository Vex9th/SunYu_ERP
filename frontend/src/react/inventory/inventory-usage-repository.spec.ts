import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHttpInventoryUsageRepository } from '../../repositories/inventory-usage.live'
import { createHttpInventoryRepository } from '../../repositories/inventory.live'
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
describe('领用统计 HTTP 契约', () => {
  it('编码项目编号和筛选，导出移除分页与页签且传递取消信号', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('excel'))
    vi.stubGlobal('fetch', fetcher)
    const controller = new AbortController()
    await createHttpInventoryUsageRepository().exportUsage('SY/01', { query: '箱 & 线', date_from: '2026-01-01', status: 'active', worker_id: 4, ...{ page: 7, page_size: 20, view: 'details' } }, controller.signal)
    const [url, options] = fetcher.mock.calls[0]!
    expect(url).toBe('/api/projects/SY%2F01/inventory-usage/export.xlsx?date_from=2026-01-01&query=%E7%AE%B1+%26+%E7%BA%BF&worker_id=4&status=active')
    expect(options?.signal).toBeInstanceOf(AbortSignal)
  })
  it('二进制导出失败使用统一 JSON 错误信息，不下载错误文件', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(json({ detail: '当前账号无权导出该项目' }, 403)))
    await expect(createHttpInventoryUsageRepository().exportUsage('SY-01', {})).rejects.toThrow('当前账号无权导出该项目')
  })
  it('整单冲销预览读取所有分页并拒绝混入另一张领用单', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ view: 'details', total: 201, items: Array.from({ length: 200 }, (_, id) => ({ id, issue_id: 7 })) }))
      .mockResolvedValueOnce(json({ view: 'details', total: 201, items: [{ id: 201, issue_id: 7 }] }))
      .mockResolvedValueOnce(json({ view: 'details', total: 1, items: [{ id: 300, issue_id: 8 }] }))
    vi.stubGlobal('fetch', fetcher)
    const repo = createHttpInventoryUsageRepository()
    expect(await repo.getIssueLines('SY-01', 7)).toHaveLength(201)
    expect(fetcher.mock.calls[1]?.[0]).toBe('/api/projects/SY-01/inventory-usage?view=details&issue_id=7&page=2&page_size=200&status=all')
    await expect(repo.getIssueLines('SY-01', 7)).rejects.toThrow('领用单明细不一致')
  })
  it('查询统计项目时明确包含归档范围', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json([{ project_code: 'SY-OLD', name: '已归档项目', status: 'archived' }]))
    vi.stubGlobal('fetch', fetcher)
    const result = await createHttpInventoryUsageRepository().listProjects()
    expect(fetcher.mock.calls[0]?.[0]).toBe('/api/projects?status=all')
    expect(result.data[0]?.status).toBe('archived')
  })
  it('多材料领用结果未知时重试使用原始完整内容和相同幂等键', async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError('network interrupted')).mockResolvedValueOnce(json({ id: 7 }))
    vi.stubGlobal('fetch', fetcher)
    const repository = createHttpInventoryRepository()
    const input = { issued_on: '2026-12-06', worker_id: null, notes: null, lines: [{ inventory_item_id: 1, quantity: '2.000', procurement_line_id: null }, { inventory_item_id: 2, quantity: '3.000', procurement_line_id: null }] }
    await expect(repository.createProjectInventoryIssue('SY/01', input)).rejects.toThrow()
    await repository.createProjectInventoryIssue('SY/01', input)
    expect(fetcher.mock.calls[0]?.[0]).toBe('/api/projects/SY%2F01/inventory-issues')
    const first = fetcher.mock.calls[0]?.[1]; const retry = fetcher.mock.calls[1]?.[1]
    expect(JSON.parse(String(retry?.body)).lines).toEqual([{ inventory_item_id: 1, quantity: '2.000', procurement_line_id: null }, { inventory_item_id: 2, quantity: '3.000', procurement_line_id: null }])
    expect(retry?.body).toBe(first?.body)
    expect((retry?.headers as Record<string, string>)['Idempotency-Key']).toBe((first?.headers as Record<string, string>)['Idempotency-Key'])
  })
})
