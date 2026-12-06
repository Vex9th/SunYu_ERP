import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { render, ownerSession } from '../__tests__/access-fixtures'
import { AccessProvider } from '../access/AccessProvider'
import InventoryUsageWorkspace from './InventoryUsageWorkspace'
import type { InventoryUsageRepository } from '../../repositories/inventory-usage.live'
import type { InventoryUsageResult, InventoryUsageSummary } from '../../domain/inventory-usage'

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', { writable: true, value: () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true } }) })
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  const original = window.getComputedStyle.bind(window)
  window.getComputedStyle = element => original(element)
})
afterEach(cleanup)
const summary: InventoryUsageSummary = { inventory_item_id: 1, name: '配线箱', brand: null, model: 'XL', specification: null, unit: '台', quantity: '5.000', reversed_quantity: '2.000', net_quantity: '3.000', value_cents: 5000, reversed_value_cents: 2000, net_value_cents: 3000, issue_count: 2, line_count: 2, last_issued_on: '2026-12-01' }
const result: InventoryUsageResult = { items: [summary], page: 1, page_size: 20, total: 1, view: 'summary', project: { id: 1, project_code: 'SY-1', name: '一号项目' }, workers: [{ id: 4, name: '张工' }], totals: { material_count: 1, issue_count: 2, line_count: 2, gross_value_cents: 5000, reversed_value_cents: 2000, net_value_cents: 3000 } }
function repository(): InventoryUsageRepository {
  return {
    listUsage: vi.fn<InventoryUsageRepository['listUsage']>(async () => ({ source: 'live', data: result })),
    exportUsage: vi.fn<InventoryUsageRepository['exportUsage']>(async () => new Blob(['excel'])),
    listProjects: vi.fn<InventoryUsageRepository['listProjects']>(async () => ({ source: 'live', data: [] })),
    getIssueLines: vi.fn<InventoryUsageRepository['getIssueLines']>(async () => []),
  }
}
describe('项目领用统计', () => {
  it('筛选发送给服务端，导出使用当前筛选且不带当前页分页', async () => {
    const repo = repository()
    const createObjectURL = vi.fn(() => 'blob:test')
    vi.stubGlobal('URL', class extends URL { static createObjectURL = createObjectURL; static revokeObjectURL = vi.fn() })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    render(<InventoryUsageWorkspace projectCode="SY-1" repository={repo} />)
    await screen.findByText('配线箱')
    fireEvent.change(screen.getByLabelText('物料搜索'), { target: { value: '配线' } })
    fireEvent.change(screen.getByLabelText('开始日期'), { target: { value: '2026-11-01' } })
    fireEvent.click(screen.getByRole('button', { name: /查.*询/ }))
    await waitFor(() => expect(repo.listUsage).toHaveBeenLastCalledWith('SY-1', expect.objectContaining({ query: '配线', date_from: '2026-11-01' }), expect.anything()))
    fireEvent.click(screen.getByRole('button', { name: /导出 Excel/ }))
    await waitFor(() => expect(repo.exportUsage).toHaveBeenCalledWith('SY-1', { query: '配线', date_from: '2026-11-01', status: 'all' }, expect.anything()))
    await waitFor(() => expect(click).toHaveBeenCalled())
    click.mockRestore(); vi.unstubAllGlobals()
  })
  it('切换项目时清空旧数据并忽略迟到响应', async () => {
    const repo = repository()
    let finish!: (value: { source: 'live'; data: InventoryUsageResult }) => void
    repo.listUsage = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve })).mockResolvedValue({ source: 'live', data: { ...result, project: { id: 2, name: '二号项目', project_code: 'SY-2' }, items: [{ ...summary, name: '新项目物料' }] } })
    const view = render(<InventoryUsageWorkspace projectCode="SY-1" repository={repo} />)
    view.rerender(<InventoryUsageWorkspace projectCode="SY-2" repository={repo} />)
    await screen.findByText('新项目物料')
    await act(async () => finish({ source: 'live', data: result }))
    expect(screen.queryByText('配线箱')).toBeNull()
  })
  it('读取失败可重试，隐藏价格权限仍显示数量，明细不编造历史操作人', async () => {
    const repo = repository()
    repo.listUsage = vi.fn().mockRejectedValueOnce(new Error('统计服务暂不可用')).mockResolvedValueOnce({ source: 'live', data: result }).mockResolvedValueOnce({ source: 'live', data: { ...result, view: 'details', items: [{ ...summary, id: 1, issue_id: 3, issued_on: '2026-12-01', worker_name: null, actor_name: null, status: 'reversed', notes: null, reversal_reason: '重复登记', reversed_at: null }] } })
    const session = { ...ownerSession, user: { ...ownerSession.user!, is_owner: false, group_id: 1 }, permissions: ['inventory.view'], project_ids: [1] }
    render(<AccessProvider session={session} refresh={async () => undefined}><InventoryUsageWorkspace projectCode="SY-1" repository={repo} /></AccessProvider>)
    await screen.findByText('统计服务暂不可用')
    fireEvent.click(screen.getByRole('button', { name: '重新读取' }))
    await screen.findByText('配线箱')
    expect(screen.getByText('3.000')).toBeTruthy()
    expect(screen.getAllByText('无权限').length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('tab', { name: '领用明细' }))
    await screen.findByText('历史记录，未记录操作人')
    expect(screen.getByText('冲销：重复登记')).toBeTruthy()
  })
  it('权限撤销后立即隐藏统计且不接受未完成的导出', async () => {
    const repo = repository()
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    let finish!: (blob: Blob) => void
    repo.exportUsage = vi.fn(() => new Promise<Blob>(resolve => { finish = resolve }))
    const view = render(<InventoryUsageWorkspace projectCode="SY-1" repository={repo} />)
    await screen.findByText('配线箱')
    fireEvent.click(screen.getByRole('button', { name: /导出 Excel/ }))
    view.rerender(<AccessProvider session={{ ...ownerSession, access_revision: 2, user: { ...ownerSession.user!, is_owner: false, group_id: 1 }, permissions: [], project_ids: [] }} refresh={async () => undefined}><InventoryUsageWorkspace projectCode="SY-1" repository={repo} /></AccessProvider>)
    expect(screen.queryByText('配线箱')).toBeNull()
    await act(async () => finish(new Blob(['late'])))
    expect(click).not.toHaveBeenCalled()
    click.mockRestore()
  })
})
