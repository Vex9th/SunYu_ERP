import { ConfigProvider } from 'antd'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { render } from './access-fixtures'
import WorkforceWorkspace from '../workforce/WorkforceWorkspace'
import { MockWorkforceRepository } from '../../repositories/workforce'
import { localISODate } from '../../domain/dates'
import type { DemoLaborEntryViewModel, WorkforceDemoViewModel } from '../../domain/workforce'

beforeAll(() => {
  const computed = window.getComputedStyle.bind(window)
  window.getComputedStyle = (element) => computed(element)
  Object.defineProperty(window, 'matchMedia', { writable: true, value: () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true } }) })
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

function workspace(entry?: Partial<DemoLaborEntryViewModel>, missingTravelRate = false) {
  const repo = new MockWorkforceRepository()
  const model: WorkforceDemoViewModel = {
    project_code: 'SPECIAL-RATE',
    workers: [{ worker_id: 1, name: '测试施工员', status: 'active', phone: null, notes: null }],
    crew_assignments: [{ assignment_id: 1, worker_id: 1, role: '安装', scheduled_start_on: '2020-01-01', scheduled_end_on: '2099-12-31', pay_basis: 'daily', rate_cents: 30000, night_shift_rate_cents: 50000, business_trip_rate_cents: missingTravelRate ? null : 40000, status: 'active', revision: 1, notes: null }],
    labor_entries: entry ? [{ entry_id: 1, assignment_id: 1, work_date: localISODate(), attendance_status: 'present', day_fraction: '1.000', work_minutes: null, pay_basis: 'daily', rate_cents: 30000, cost_cents: 30000, work_type: 'regular', work_summary: '历史记录', notes: null, replaces_entry_id: null, status: 'active', void_reason: null, revision: 1, ...entry }] : [],
    site_daily_reports: [], material_advances: [],
  }
  vi.spyOn(repo, 'getWorkforcePreview').mockResolvedValue({ source: 'demo', data: model })
  const save = vi.spyOn(repo, 'saveLaborEntriesBatch').mockResolvedValue({ source: 'demo', data: [] })
  const update = vi.spyOn(repo, 'updateLaborEntry').mockResolvedValue()
  const assign = vi.spyOn(repo, 'updateCrewAssignment').mockResolvedValue()
  const view = render(<ConfigProvider theme={{ token: { motion: false } }}><WorkforceWorkspace projectCode={model.project_code} repository={repo} /></ConfigProvider>)
  return { repo, model, save, update, assign, view }
}

async function choose(control: HTMLElement, label: string) {
  fireEvent.mouseDown(control)
  fireEvent.click(await screen.findByText(label, { selector: '.ant-select-item-option-content' }))
}

it('安排中可设置独立工价，保留未填写与零元的区别', async () => {
  const { assign } = workspace()
  fireEvent.click(await screen.findByRole('tab', { name: '项目安排' }))
  fireEvent.click(await screen.findByRole('button', { name: '编辑' }))
  const dialog = await screen.findByRole('dialog')
  fireEvent.change(within(dialog).getByLabelText('夜班工价'), { target: { value: '0.00' } })
  fireEvent.change(within(dialog).getByLabelText('出差工价'), { target: { value: '' } })
  fireEvent.click(within(dialog).getByRole('button', { name: '保存项目安排' }))
  await waitFor(() => expect(assign).toHaveBeenCalledWith('SPECIAL-RATE', 1, expect.objectContaining({ night_shift_rate_cents: 0, business_trip_rate_cents: null })))
})

it('登记出差按独立工价预览并提交一整天，不叠加普通日薪', async () => {
  const { save } = workspace()
  fireEvent.click(await screen.findByRole('button', { name: '全选到场' }))
  await choose(screen.getByLabelText('测试施工员的上工量'), '出差')
  expect(screen.getAllByText('¥400.00').length).toBeGreaterThan(0)
  expect(screen.queryByText('¥700.00')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '保存 1 人上工记录' }))
  await waitFor(() => expect(save).toHaveBeenCalledWith('SPECIAL-RATE', expect.objectContaining({ entries: [expect.objectContaining({ work_type: 'business_trip', day_fraction: '1.000', work_minutes: null })] })))
})

it('未设置出差工价时阻止登记，不能悄悄套普通价或零元', async () => {
  const { save } = workspace(undefined, true)
  fireEvent.click(await screen.findByRole('button', { name: '全选到场' }))
  await choose(screen.getByLabelText('测试施工员的上工量'), '出差')
  fireEvent.click(screen.getByRole('button', { name: '保存 1 人上工记录' }))
  await screen.findByText(/未设置出差工价/)
  expect(save).not.toHaveBeenCalled()
})

it('历史更正可改为出差并明确改当条工价，保存前不修改安排', async () => {
  const { update, assign } = workspace({ rate_cents: 25000, cost_cents: 25000 })
  fireEvent.click(await screen.findByRole('tab', { name: '上工历史' }))
  fireEvent.click(await screen.findByRole('button', { name: '更正' }))
  const dialog = await screen.findByRole('dialog')
  expect((within(dialog).getByLabelText('本条工价') as HTMLInputElement).value).toBe('250.00')
  await choose(within(dialog).getByLabelText('上工类型'), '出差')
  await waitFor(() => expect((within(dialog).getByLabelText('本条工价') as HTMLInputElement).value).toBe('400.00'))
  fireEvent.change(within(dialog).getByLabelText('本条工价'), { target: { value: '450.50' } })
  fireEvent.click(within(dialog).getByRole('button', { name: '更正上工记录' }))
  await waitFor(() => expect(update).toHaveBeenCalledWith('SPECIAL-RATE', 1, expect.objectContaining({ work_type: 'business_trip', rate_cents: 45050, day_fraction: '1.000', expected_revision: 1 })))
  expect(assign).not.toHaveBeenCalled()
})

it('安排涨价后再次保存原出差记录继续使用历史工价', async () => {
  const { save } = workspace({ work_type: 'business_trip', rate_cents: 35000, cost_cents: 35000 })
  expect(await screen.findByText('¥350.00')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '保存 1 人上工记录' }))
  await waitFor(() => expect(save).toHaveBeenCalledWith('SPECIAL-RATE', expect.objectContaining({ entries: [expect.objectContaining({ work_type: 'business_trip', day_fraction: '1.000' })] })))
  expect(screen.queryByText('¥400.00')).toBeNull()
})

it('切换类型自动回填的价格随未保存草稿一起恢复', async () => {
  const { repo, view, update } = workspace({ rate_cents: 25000, cost_cents: 25000 })
  fireEvent.click(await screen.findByRole('tab', { name: '上工历史' }))
  fireEvent.click(await screen.findByRole('button', { name: '更正' }))
  await choose(within(await screen.findByRole('dialog')).getByLabelText('上工类型'), '出差')
  await waitFor(() => expect((screen.getByLabelText('本条工价') as HTMLInputElement).value).toBe('400.00'))
  view.unmount()
  render(<WorkforceWorkspace projectCode="SPECIAL-RATE" repository={repo} />)
  fireEvent.click(await screen.findByRole('button', { name: '继续填写' }))
  const dialog = await screen.findByRole('dialog')
  expect((within(dialog).getByLabelText('本条工价') as HTMLInputElement).value).toBe('400.00')
  fireEvent.click(within(dialog).getByRole('button', { name: '更正上工记录' }))
  await waitFor(() => expect(update).toHaveBeenCalledWith('SPECIAL-RATE', 1, expect.objectContaining({ work_type: 'business_trip', rate_cents: 40000 })))
})

it('历史时薪预览按整数分钟四舍五入，与保存金额一致', async () => {
  const { update } = workspace({ pay_basis: 'hourly', rate_cents: 3050, work_type: 'night_shift', work_minutes: 69, day_fraction: null, cost_cents: 3508 })
  fireEvent.click(await screen.findByRole('tab', { name: '上工历史' }))
  fireEvent.click(await screen.findByRole('button', { name: '更正' }))
  const dialog = await screen.findByRole('dialog')
  expect(await within(dialog).findByText('历史计薪：¥30.50 / 小时；更正费用预览：¥35.08')).toBeTruthy()
  fireEvent.click(within(dialog).getByRole('button', { name: '更正上工记录' }))
  await waitFor(() => expect(update).toHaveBeenCalledWith('SPECIAL-RATE', 1, expect.objectContaining({ work_type: 'night_shift', rate_cents: 3050, day_fraction: null, work_minutes: 69 })))
})

it('历史出差未配置价格时可手填零元更正，输入无效金额不会发送请求', async () => {
  const { update } = workspace({ rate_cents: 25000, cost_cents: 25000 }, true)
  fireEvent.click(await screen.findByRole('tab', { name: '上工历史' }))
  fireEvent.click(await screen.findByRole('button', { name: '更正' }))
  const dialog = await screen.findByRole('dialog')
  await choose(within(dialog).getByLabelText('上工类型'), '出差')
  expect((within(dialog).getByLabelText('本条工价') as HTMLInputElement).value).toBe('')
  fireEvent.change(within(dialog).getByLabelText('本条工价'), { target: { value: '1.234' } })
  fireEvent.click(within(dialog).getByRole('button', { name: '更正上工记录' }))
  await screen.findAllByText('金额必须是最多两位小数的非负元金额')
  expect(update).not.toHaveBeenCalled()
  fireEvent.change(within(dialog).getByLabelText('本条工价'), { target: { value: '0.00' } })
  fireEvent.click(within(dialog).getByRole('button', { name: '更正上工记录' }))
  await waitFor(() => expect(update).toHaveBeenCalledWith('SPECIAL-RATE', 1, expect.objectContaining({ work_type: 'business_trip', rate_cents: 0, day_fraction: '1.000' })))
})
