import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { render } from './access-fixtures'
import WorkforceWorkspace from '../workforce/WorkforceWorkspace'
import { createHttpWorkforceWorkspaceRepository } from '../../repositories/workforce.live'

beforeAll(() => {
  const computed = window.getComputedStyle.bind(window)
  window.getComputedStyle = (element) => computed(element)
  Object.defineProperty(window, 'matchMedia', { writable: true, value: () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true } }) })
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

function repository() {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (path) => {
    const url = String(path).split('?')[0]!
    const items = url === '/api/workers' ? [
      { id: 1, name: '原施工员', status: 'inactive', revision: 1 },
      { id: 2, name: '新施工员', status: 'active', revision: 1 },
    ] : url.endsWith('/crew-assignments') ? [{
      id: 1, worker_id: 2, role: '安装', scheduled_start_on: '2026-11-01', scheduled_end_on: '2026-11-30',
      pay_basis: 'daily', rate_cents: 30000, status: 'completed', revision: 2, notes: null,
    }] : url.endsWith('/labor-entries') ? [{
      id: 9, assignment_id: 1, worker_id: 1, worker_name: '原施工员', work_date: '2026-11-10',
      attendance_status: 'present', day_fraction: '1.000', work_minutes: null, pay_basis: 'daily',
      rate_cents: 30000, cost_cents: 30000, status: 'active', revision: 1, work_summary: '历史安装', notes: null,
    }] : []
    return new Response(JSON.stringify({ items, total: items.length, page: 1, page_size: 200 }))
  }))
  return createHttpWorkforceWorkspaceRepository()
}

it('派工换人后HTTP映射保留原上工人员身份', async () => {
  const model = (await repository().getWorkforcePreview('IDENTITY')).data
  expect(model.crew_assignments[0]?.worker_id).toBe(2)
  expect(model.labor_entries[0]).toMatchObject({ worker_id: 1, worker_name: '原施工员' })
})

it('历史列表与工资链接都指向原施工员，按原姓名可检索', async () => {
  render(<MemoryRouter><WorkforceWorkspace projectCode="IDENTITY" repository={repository()} /></MemoryRouter>)
  fireEvent.click(await screen.findByRole('tab', { name: '上工历史' }))
  const row = await screen.findByRole('row', { name: /2026-11-10/ })
  expect(within(row).getByRole('link', { name: '原施工员' }).getAttribute('href')).toBe('/payroll/workers/1')
  expect(within(row).queryByText('新施工员')).toBeNull()
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索上工历史' }), { target: { value: '原施工员' } })
  expect(await screen.findByRole('row', { name: /2026-11-10/ })).toBeTruthy()
})
