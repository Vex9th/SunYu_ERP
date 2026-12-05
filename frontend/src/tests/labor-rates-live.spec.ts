import { afterEach, expect, it, vi } from 'vitest'
import { createHttpWorkforceWorkspaceRepository } from '../repositories/workforce.live'

afterEach(() => vi.unstubAllGlobals())

it('HTTP 工作区保留独立工价、历史类型并发送明确的单条改价', async () => {
  const writes: unknown[] = []
  const assignment = { id: 1, worker_id: 1, role: '安装', scheduled_start_on: '2026-11-01',
    scheduled_end_on: '2026-11-30', pay_basis: 'daily', rate_cents: 30000,
    night_shift_rate_cents: null, business_trip_rate_cents: 0, status: 'active', revision: 1, notes: null }
  const entry = { id: 5, assignment_id: 1, worker_id: 1, work_date: '2026-11-01',
    attendance_status: 'present', work_type: 'business_trip', day_fraction: '1.000',
    work_minutes: null, pay_basis: 'daily', rate_cents: 42001, cost_cents: 42001,
    status: 'active', revision: 3, work_summary: '历史出差', notes: null, replaces_entry_id: null }
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (path, init) => {
    const url = String(path).split('?')[0]!
    if (init?.method === 'PUT') {
      const payload = JSON.parse(String(init.body))
      writes.push(payload)
      return new Response(JSON.stringify({ ...entry, ...payload, revision: 4, cost_cents: 45000 }))
    }
    const items = url === '/api/workers' ? [{ id: 1, name: '测试施工员', status: 'active', revision: 1 }]
      : url.endsWith('/crew-assignments') ? [assignment]
      : url.endsWith('/labor-entries') ? [entry] : []
    return new Response(JSON.stringify({ items, total: items.length, page: 1, page_size: 200 }))
  }))
  const repo = createHttpWorkforceWorkspaceRepository()
  const model = (await repo.getWorkforcePreview('LABOR-TEST')).data
  expect(model.crew_assignments[0]).toMatchObject({ night_shift_rate_cents: null, business_trip_rate_cents: 0 })
  expect(model.labor_entries[0]).toMatchObject({ work_type: 'business_trip', rate_cents: 42001 })
  const payload = { expected_revision: 3, assignment_id: 1, work_date: '2026-11-01',
    attendance_status: 'present' as const, work_type: 'night_shift' as const,
    day_fraction: '1.000', work_minutes: null, rate_cents: 45000, work_summary: '历史更正', notes: null }
  await repo.updateLaborEntry('LABOR-TEST', 5, payload)
  expect(writes).toEqual([payload])
})
