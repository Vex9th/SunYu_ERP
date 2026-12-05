import { afterEach, expect, it, vi } from 'vitest'
import { createHttpProcurementRepository } from '../../repositories/procurement.live'

afterEach(() => vi.unstubAllGlobals())
it('采购导出使用全项目端点，选中清单以重复参数传递', async () => {
  const fetch = vi.fn().mockImplementation(async () => new Response('excel', { status: 200 }))
  vi.stubGlobal('fetch', fetch)
  const repository = createHttpProcurementRepository()
  await repository.exportProcurementLists('SY/001')
  expect(fetch.mock.calls[0]![0]).toBe('/api/projects/SY%2F001/procurement-list-export.xlsx')
  await repository.exportProcurementLists('SY/001', [3, 21])
  expect(fetch.mock.calls[1]![0]).toBe('/api/projects/SY%2F001/procurement-list-export.xlsx?list_ids=3&list_ids=21')
})
