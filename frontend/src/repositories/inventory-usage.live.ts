import { requestBlob, requestJson, withQuery } from '../api'
import type { InventoryUsageDetail, InventoryUsageFilters, InventoryUsageProject, InventoryUsageQuery, InventoryUsageResult } from '../domain/inventory-usage'
import type { RepositoryResult } from './common'

export interface InventoryUsageRepository {
  listUsage(projectCode: string, query: InventoryUsageQuery, signal?: AbortSignal): Promise<RepositoryResult<InventoryUsageResult>>
  exportUsage(projectCode: string, query: InventoryUsageFilters, signal?: AbortSignal): Promise<Blob>
  listProjects(signal?: AbortSignal): Promise<RepositoryResult<InventoryUsageProject[]>>
  getIssueLines(projectCode: string, issueId: number, signal?: AbortSignal): Promise<InventoryUsageDetail[]>
}
const path = (projectCode: string) => `/api/projects/${encodeURIComponent(projectCode)}/inventory-usage`
export function createHttpInventoryUsageRepository(): InventoryUsageRepository {
  const repository: InventoryUsageRepository = {
    async listUsage(projectCode, query, signal) {
      return { source: 'live', data: await requestJson(withQuery(path(projectCode), { ...query }), { signal }) }
    },
    exportUsage(projectCode, query, signal) {
      // 导出始终使用筛选全范围，不携带列表页码或当前页签。
      const { date_from, date_to, query: search, worker_id, status, issue_id } = query
      return requestBlob(withQuery(`${path(projectCode)}/export.xlsx`, { date_from, date_to, query: search, worker_id, status, issue_id }), { signal })
    },
    async listProjects(signal) {
      return { source: 'live', data: await requestJson<InventoryUsageProject[]>('/api/projects?status=all', { signal }) }
    },
    async getIssueLines(projectCode, issueId, signal) {
      const lines: InventoryUsageDetail[] = []
      for (let page = 1; ; page++) {
        const { data } = await repository.listUsage(projectCode, { view: 'details', issue_id: issueId, page, page_size: 200, status: 'all' }, signal)
        if (data.view !== 'details') throw new Error('领用单明细格式无效，请重新读取')
        if (data.items.some(item => !('issue_id' in item) || item.issue_id !== issueId)) throw new Error('领用单明细不一致，请重新读取')
        lines.push(...data.items as InventoryUsageDetail[])
        if (lines.length >= data.total) break
        if (!data.items.length) throw new Error('领用单明细未完整读取，请重试')
      }
      if (!lines.length) throw new Error('领用单不存在或无权查看，无法冲销')
      return lines
    },
  }
  return repository
}
