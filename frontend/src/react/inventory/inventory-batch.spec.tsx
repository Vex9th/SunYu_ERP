import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { render } from '../__tests__/access-fixtures'
import InventoryWorkspace from './InventoryWorkspace'
import type { InventoryHttpRepository } from '../../repositories/inventory.live'
import type { InventoryUsageRepository } from '../../repositories/inventory-usage.live'
import { AccessProvider } from '../access/AccessProvider'
import { ownerSession } from '../__tests__/access-fixtures'

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', { writable: true, value: () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true } }) })
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  const original = window.getComputedStyle.bind(window)
  window.getComputedStyle = element => original(element)
})
afterEach(cleanup)
const first = { id: 1, name: '网线', brand: null, model: 'CAT6', specification: null, unit: '米', quantity: '12.000', average_unit_cost_cents: 300, inventory_value_cents: 3600, notes: null, revision: 2, created_at: '', updated_at: '' }
const second = { ...first, id: 2, name: '接头', unit: '个', quantity: null }
function repository() {
  return {
    listInventoryItems: vi.fn(async (query) => ({ source: 'live', data: { items: query?.page_size === 200 ? [first, second] : query?.page === 2 ? [second] : [first], page: query?.page ?? 1, page_size: query?.page_size ?? 20, total: 21 } })),
    listIssueProjects: async () => ({ source: 'live', data: [{ project_code: 'SY-001', name: '现场改造' }] }),
    listProjectIssueWorkers: async () => ({ source: 'live', data: [] }),
    createProjectInventoryIssue: vi.fn(async () => ({ source: 'live', data: {} })),
    discardCreateProjectInventoryIssue: () => true,
  } as unknown as InventoryHttpRepository
}
describe('库存批量领用', () => {
  it('跨页保留所选材料并以一张领用单提交，隐藏库存余额不阻止领用', async () => {
    const repo = repository()
    render(<InventoryWorkspace repository={repo} />)
    await screen.findByRole('button', { name: '网线' })
    fireEvent.click(screen.getAllByRole('checkbox')[1]!)
    fireEvent.click(screen.getByTitle('2'))
    await screen.findByRole('button', { name: '接头' })
    fireEvent.click(screen.getAllByRole('checkbox')[1]!)
    fireEvent.click(screen.getByRole('button', { name: /批量领用.*2/ }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getAllByLabelText('领用数量')).toHaveLength(2)
    expect(within(dialog).getByText('可用数量无权限查看，提交时校验库存')).toBeTruthy()
    fireEvent.mouseDown(within(dialog).getByLabelText('领用项目'))
    fireEvent.click(await screen.findByText('现场改造 · SY-001'))
    within(dialog).getAllByLabelText('领用数量').forEach((input, index) => fireEvent.change(input, { target: { value: index ? '3.000' : '2.000' } }))
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await waitFor(() => expect(repo.createProjectInventoryIssue).toHaveBeenCalledWith('SY-001', expect.objectContaining({ lines: [{ inventory_item_id: 1, procurement_line_id: null, quantity: '2.000' }, { inventory_item_id: 2, procurement_line_id: null, quantity: '3.000' }] })))
    expect(repo.createProjectInventoryIssue).toHaveBeenCalledTimes(1)
  })
  it('未勾选也能进入多行表单并选择材料', async () => {
    render(<InventoryWorkspace repository={repository()} />)
    await screen.findByRole('button', { name: '网线' })
    fireEvent.click(screen.getByRole('button', { name: '批量领用' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByLabelText('库存物料')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: /添加领用物料/ }))
    expect(within(dialog).getAllByLabelText('库存物料')).toHaveLength(2)
  })
  it('只有库存领用权限时不请求施工员接口，仍可不指定施工员提交', async () => {
    const repo = repository()
    repo.listProjectIssueWorkers = vi.fn()
    const session = { ...ownerSession, user: { ...ownerSession.user!, is_owner: false, group_id: 1 }, permissions: ['inventory.view', 'inventory.manage'], project_ids: [1] }
    render(<AccessProvider session={session} refresh={async () => undefined}><InventoryWorkspace repository={repo} /></AccessProvider>)
    await screen.findByRole('button', { name: '网线' })
    fireEvent.click(screen.getByRole('button', { name: '项目领用' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.mouseDown(within(dialog).getByLabelText('领用项目'))
    fireEvent.click(await screen.findByText('现场改造 · SY-001'))
    expect((within(dialog).getByLabelText('项目施工员') as HTMLInputElement).disabled).toBe(true)
    fireEvent.change(within(dialog).getByLabelText('领用数量'), { target: { value: '2.000' } })
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await waitFor(() => expect(repo.createProjectInventoryIssue).toHaveBeenCalledWith('SY-001', expect.objectContaining({ worker_id: null })))
    expect(repo.listProjectIssueWorkers).not.toHaveBeenCalled()
  })
  it('统计项目选择包含归档项目并链接到其独立工作区', async () => {
    const usageRepository = { listProjects: vi.fn(async () => ({ source: 'live', data: [{ project_code: 'ARCHIVE/1', name: '旧改造项目', status: 'archived' }] })) } as unknown as InventoryUsageRepository
    render(<InventoryWorkspace repository={repository()} usageRepository={usageRepository} />)
    await screen.findByRole('button', { name: '网线' })
    fireEvent.click(screen.getByRole('button', { name: '项目领用统计' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.mouseDown(within(dialog).getByRole('combobox'))
    fireEvent.click(await screen.findByText('旧改造项目 · ARCHIVE/1（已归档）'))
    expect(within(dialog).getByRole('link', { name: '查看统计' }).getAttribute('href')).toBe('/projects/ARCHIVE%2F1/inventory-usage')
  })
  it('从单物料流水冲销时先读取并展示整单的全部物料', async () => {
    const repo = repository()
    const movement = { id: 4, inventory_item_id: 1, project_id: 1, project_code: 'SY-001', procurement_line_id: null, movement_type: 'project_issue' as const, quantity_delta: '-2.000', value_delta_cents: -600, quantity_after: '12.000', value_after_cents: 3600, source_type: 'inventory_issue', source_id: 12, occurred_on: '2026-12-01', reason: null, created_at: '', issue_status: 'active' as const, issue_revision: 3 }
    repo.getInventoryItem = async () => ({ source: 'live', data: { ...first, movements: [movement] } })
    repo.listInventoryMovements = async () => ({ source: 'live', data: { items: [movement], page: 1, page_size: 20, total: 1 } })
    repo.reverseProjectInventoryIssue = vi.fn<InventoryHttpRepository['reverseProjectInventoryIssue']>(async () => ({ source: 'live', data: {
      id: 12, project_id: 1, issued_on: '2026-12-01', worker_id: null, notes: null,
      status: 'reversed', total_cost_cents: 1300, revision: 4,
      lines: [
        { id: 1, inventory_item_id: 1, procurement_line_id: null, quantity: '2.000', cost_cents: 600, movement_id: 4 },
        { id: 2, inventory_item_id: 2, procurement_line_id: null, quantity: '7.000', cost_cents: 700, movement_id: 5 },
      ],
      created_at: '2026-12-01T10:00:00', updated_at: '2026-12-06T10:00:00',
    } }))
    repo.discardReverseProjectInventoryIssue = () => true
    const usageRepository = { getIssueLines: vi.fn(async () => [{ id: 1, issue_id: 12, issue_revision: 3, status: 'active', name: '网线', quantity: '2.000', unit: '米' }, { id: 2, issue_id: 12, issue_revision: 3, status: 'active', name: '整单另一物料', quantity: '7.000', unit: '个' }]) } as unknown as InventoryUsageRepository
    render(<InventoryWorkspace repository={repo} usageRepository={usageRepository} />)
    fireEvent.click(await screen.findByRole('button', { name: '网线' }))
    fireEvent.click(await screen.findByRole('button', { name: '冲销领用' }))
    const dialogs = screen.getAllByRole('dialog'); const dialog = dialogs[dialogs.length - 1]!
    await within(dialog).findByText('整单另一物料')
    expect(within(dialog).getByText(/全部材料.*回退/)).toBeTruthy()
    fireEvent.change(within(dialog).getByLabelText('冲销原因'), { target: { value: '整单重复' } })
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    const confirmation = await screen.findByRole('button', { name: '确认冲销整单' })
    expect(repo.reverseProjectInventoryIssue).not.toHaveBeenCalled()
    fireEvent.click(confirmation)
    await waitFor(() => expect(repo.reverseProjectInventoryIssue).toHaveBeenCalledWith('SY-001', 12, { reason: '整单重复', expected_revision: 3 }))
  })
})
