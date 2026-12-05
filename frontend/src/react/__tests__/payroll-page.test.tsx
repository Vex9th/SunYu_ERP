import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { MemoryRouter, Route, Routes, Link } from 'react-router-dom'
import { ConfigProvider } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import { AccessProvider } from '../access/AccessProvider'
import { ownerSession } from './access-fixtures'
import PayrollPage from '../payroll/PayrollPage'
import { createPayrollRepository } from '../../repositories/payroll'
import { setAccountNamespace } from '../../api'
import type { SessionState } from '../../types'

beforeAll(() => {
  const style = window.getComputedStyle.bind(window)
  window.getComputedStyle = (element) => style(element)
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: () => ({
      matches: false,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return true
      },
    }),
  })
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})
afterEach(() => {
  cleanup()
  setAccountNamespace(null)
  vi.unstubAllGlobals()
})
const summary = {
  earned_cents: 45000,
  paid_cents: 15000,
  balance_cents: 30000,
  unpaid_cents: 30000,
  credit_cents: 0,
  regular_wage_cents: 30000,
  night_shift_wage_cents: 10000,
  business_trip_wage_cents: 5000,
  day_milli: 1500,
  attendance_days: 1,
  business_trip_days: 1,
  night_shift_days: 1,
  work_minutes: 90,
}
const payment = {
  id: 7,
  kind: 'opening',
  amount_cents: 15000,
  paid_on: null,
  cutoff_on: '2026-11-30',
  payment_method: null,
  notes: '纸账累计',
  status: 'active',
  void_reason: null,
  revision: 1,
  actor_name: '登记员甲',
  created_at: '2026-12-01T10:00:00Z',
  partially_visible: false,
  allocations: [],
}
const detail = (initialized = true, name = '王师傅') => ({
  worker: { id: 1, name, status: 'active' },
  summary,
  initialized,
  opening_payment: initialized ? payment : null,
  can_initialize: !initialized,
  scope_limited: false,
  projects: [
    { project_code: 'A', project_name: '甲项目' },
    { project_code: 'B', project_name: '乙项目' },
  ],
})
const page = (items: unknown[], total = items.length) => ({
  items,
  total,
  page: 1,
  page_size: 10,
})
const response = (value: unknown) =>
  new Response(JSON.stringify(value), { status: 200 })
function server(
  options: {
    initialized?: boolean
    partial?: boolean
    lost?: boolean
    voided?: boolean
    credit?: number
    limited?: boolean
  } = {},
) {
  const writes: RequestInit[] = []
  const paths: string[] = []
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    paths.push(path)
    if (path.endsWith('/preview'))
      return response({
        available_cents: 30000,
        allocations: [
          {
            entry_id: 11,
            expected_revision: 2,
            project_code: 'A',
            project_name: '甲项目',
            work_date: '2026-12-01',
            unpaid_cents: 20000,
            amount_cents: 10000,
          },
          {
            entry_id: 22,
            expected_revision: 3,
            project_code: 'B',
            project_name: '乙项目',
            work_date: '2026-12-02',
            unpaid_cents: 10000,
            amount_cents: 5000,
          },
        ],
      })
    if (init?.method === 'POST') {
      writes.push(init)
      if (options.lost && writes.length === 1) throw new TypeError('响应丢失')
      return response({ ...payment, kind: 'payment' })
    }
    if (path.includes('/entries?'))
      return response(
        page(
          [
            {
              id: 11,
              worker_id: 1,
              project_code: 'A',
              project_name: '甲项目',
              work_date: '2026-12-01',
              work_type: 'night_shift',
              attendance_status: 'present',
              pay_basis: 'hourly',
              day_fraction: null,
              work_minutes: 90,
              rate_cents: 10000,
              cost_cents: 15000,
              paid_cents: 5000,
              balance_cents: options.voided ? -5000 : 10000,
              status: options.voided ? 'voided' : 'active',
              revision: 2,
            },
          ],
          21,
        ),
      )
    if (path.includes('/payments?'))
      return response(
        page([{ ...payment, partially_visible: options.partial ?? false }]),
      )
    if (/\/workers\/\d/.test(path))
      return response({
        ...detail(options.initialized ?? true),
        summary: { ...summary, credit_cents: options.credit ?? 0 },
        scope_limited: options.limited ?? false,
      })
    return response(
      page(
        [
          {
            worker_id: 1,
            worker_name: '王师傅',
            worker_status: 'active',
            summary,
            initialized: options.initialized ?? true,
          },
        ],
        21,
      ),
    )
  })
  vi.stubGlobal('fetch', fetch)
  return { writes, paths }
}
function ui(
  route = '/payroll/workers/1',
  session: SessionState = ownerSession,
  repository = createPayrollRepository(),
) {
  return (
    <ConfigProvider locale={zhCN}>
      <AccessProvider session={session} refresh={async () => undefined}>
        <MemoryRouter initialEntries={[route]}>
          <Link to="/payroll/workers/2">另一个工人</Link>
          <Routes>
            <Route
              path="/payroll"
              element={<PayrollPage repository={repository} />}
            />
            <Route
              path="/payroll/workers/:workerId"
              element={<PayrollPage repository={repository} />}
            />
          </Routes>
        </MemoryRouter>
      </AccessProvider>
    </ConfigProvider>
  )
}
describe('工资页面', { timeout: 15000 }, () => {
  it('未补录期初时显示待核对，不把应付当作欠款；列表可跳工人', async () => {
    server({ initialized: false })
    render(ui('/payroll'))
    const worker = await screen.findByRole('link', { name: '王师傅' })
    expect(worker.getAttribute('href')).toBe('/payroll/workers/1')
    expect(screen.getByText('历史已付待补录')).toBeTruthy()
    expect(screen.queryByText('¥300.00')).toBeNull()
    fireEvent.click(worker)
    await screen.findByRole('button', { name: '补录期初已付' })
    expect(
      screen.getByRole('button', { name: '登记付款' }).hasAttribute('disabled'),
    ).toBe(true)
  })
  it('服务端统计保留日薪工日、去重出勤和小时，明细可翻页', async () => {
    const api = server()
    render(ui())
    await screen.findByRole('heading', { name: '王师傅 · 工资台账' })
    expect(screen.getByText('1.5 天')).toBeTruthy()
    expect(screen.getByText('1.5 小时')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: '上工记录' }))
    await screen.findByText('甲项目')
    fireEvent.click(screen.getByTitle('2'))
    await waitFor(() =>
      expect(
        api.paths.some(
          (path) => path.includes('/entries?') && path.includes('page=2'),
        ),
      ).toBe(true),
    )
  })
  it('部分可见付款不能冲销和打开整笔操作记录', async () => {
    server({ partial: true })
    render(ui())
    await screen.findByRole('heading', { name: '王师傅 · 工资台账' })
    fireEvent.click(screen.getByRole('tab', { name: '付款记录' }))
    await screen.findByText('当前范围金额')
    expect(screen.queryByRole('button', { name: '冲销' })).toBeNull()
    expect(screen.queryByRole('button', { name: '查看操作记录' })).toBeNull()
    expect(screen.queryByText('纸账累计')).toBeNull()
  })
  it('付款预览可调整分配，合计错误不写入，响应丢失时冻结并恢复原请求', async () => {
    const api = server({ lost: true })
    render(ui())
    fireEvent.click(await screen.findByRole('button', { name: '登记付款' }))
    fireEvent.change(screen.getByLabelText('付款金额（元）'), {
      target: { value: '150.00' },
    })
    fireEvent.click(screen.getByRole('button', { name: '预览分配' }))
    const first = await screen.findByLabelText('上工记录 11 分配金额')
    fireEvent.change(first, { target: { value: '99' } })
    fireEvent.blur(first)
    fireEvent.click(screen.getByRole('button', { name: '确认付款' }))
    await screen.findByText('分配合计必须等于本次付款金额')
    expect(api.writes).toHaveLength(0)
    fireEvent.change(first, { target: { value: '100' } })
    fireEvent.blur(first)
    fireEvent.click(screen.getByRole('button', { name: '确认付款' }))
    await screen.findByText('上次提交结果尚未确认')
    expect(
      (screen.getByLabelText('付款金额（元）') as HTMLInputElement).disabled,
    ).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '原样重试' }))
    await waitFor(() => expect(api.writes).toHaveLength(2))
    expect(api.writes[1].body).toBe(api.writes[0].body)
    expect(new Headers(api.writes[1].headers).get('Idempotency-Key')).toBe(
      new Headers(api.writes[0].headers).get('Idempotency-Key'),
    )
    const body = JSON.parse(String(api.writes[1].body))
    expect(body.allocations).toEqual([
      { entry_id: 11, expected_revision: 2, amount_cents: 10000 },
      { entry_id: 22, expected_revision: 3, amount_cents: 5000 },
    ])
  })
  it('权限丢失立即清除工资和编辑器', async () => {
    server()
    const repository = createPayrollRepository()
    const mounted = render(ui('/payroll/workers/1', ownerSession, repository))
    fireEvent.click(await screen.findByRole('button', { name: '登记付款' }))
    const denied = {
      ...ownerSession,
      access_revision: 2,
      user: { ...ownerSession.user!, is_owner: false, group_id: 2 },
      permissions: [],
    }
    mounted.rerender(ui('/payroll/workers/1', denied, repository))
    await waitFor(() =>
      expect(screen.queryByText('王师傅 · 工资台账')).toBeNull(),
    )
    expect(screen.queryByLabelText('付款金额（元）')).toBeNull()
  })
  it('切换工人后忽略较慢的前一个工人响应', async () => {
    let release!: (value: Response) => void
    vi.stubGlobal('fetch', async (path: string) => {
      if (path.includes('/workers/1?') || path.endsWith('/workers/1'))
        return new Promise<Response>((resolve) => {
          release = resolve
        })
      if (path.includes('/entries') || path.includes('/payments'))
        return response(page([]))
      return response(detail(true, '李师傅'))
    })
    render(ui())
    await waitFor(() => expect(release).toBeTypeOf('function'))
    fireEvent.click(screen.getByRole('link', { name: '另一个工人' }))
    await screen.findByRole('heading', { name: '李师傅 · 工资台账' })
    release(response(detail(true, '旧工人')))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.queryByText('旧工人 · 工资台账')).toBeNull()
  })
  it('作废上工保留原工资快照和付款事实，但应付显示零，多付单列', async () => {
    server({ voided: true, credit: 5000 })
    render(ui())
    await screen.findByRole('heading', { name: '王师傅 · 工资台账' })
    expect(
      screen.getByRole('button', { name: '登记付款' }).hasAttribute('disabled'),
    ).toBe(true)
    fireEvent.click(screen.getByRole('tab', { name: '上工记录' }))
    const voided = await screen.findByText('已作废')
    const row = voided.closest('tr')!
    expect(within(row).getByText('¥0.00')).toBeTruthy()
    expect(within(row).getByText('多付 ¥50.00')).toBeTruthy()
    expect(within(row).queryByText('¥150.00')).toBeNull()
  })
  it('零元期初可保存，并提交真实截止日', async () => {
    const api = server({ initialized: false })
    render(ui())
    fireEvent.click(await screen.findByRole('button', { name: '补录期初已付' }))
    fireEvent.change(screen.getByLabelText('期初截止日'), {
      target: { value: '2026-11-30' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存期初' }))
    await waitFor(() => expect(api.writes).toHaveLength(1))
    expect(JSON.parse(String(api.writes[0].body))).toEqual({
      cutoff_on: '2026-11-30',
      amount_cents: 0,
      notes: null,
    })
  })
  it('冲销要求理由并提交付款版本，不静默删除原记录', async () => {
    const api = server()
    render(ui())
    await screen.findByRole('heading', { name: '王师傅 · 工资台账' })
    fireEvent.click(screen.getByRole('tab', { name: '付款记录' }))
    fireEvent.click(await screen.findByRole('button', { name: '冲销' }))
    fireEvent.click(screen.getByRole('button', { name: '确认冲销' }))
    await screen.findByText('请填写冲销原因')
    expect(api.writes).toHaveLength(0)
    fireEvent.change(screen.getByLabelText('冲销原因'), {
      target: { value: '核对纸账，原金额录错' },
    })
    fireEvent.click(screen.getByRole('button', { name: '确认冲销' }))
    await waitFor(() => expect(api.writes).toHaveLength(1))
    expect(JSON.parse(String(api.writes[0].body))).toEqual({
      expected_revision: 1,
      reason: '核对纸账，原金额录错',
    })
  })
  it('项目筛选由已可见项目选择，切换范围后期初补录不可操作', async () => {
    const api = server({ initialized: false })
    render(ui())
    await screen.findByRole('button', { name: '补录期初已付' })
    fireEvent.mouseDown(screen.getByRole('combobox', { name: '项目编号' }))
    fireEvent.click(await screen.findByText('甲项目（A）'))
    fireEvent.click(screen.getByRole('button', { name: /查\s*询/ }))
    await waitFor(() =>
      expect(
        api.paths.some((path) => path.includes('/workers/1?project_code=A')),
      ).toBe(true),
    )
    expect(
      (
        await screen.findByRole('button', { name: '补录期初已付' })
      ).hasAttribute('disabled'),
    ).toBe(true)
  })
  it('读取失败提供重试并在恢复后显示服务端汇总', async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('服务暂不可用'))
      .mockImplementation(async () => response(detail()))
    vi.stubGlobal('fetch', fetch)
    render(ui())
    fireEvent.click(await screen.findByRole('button', { name: '重新读取' }))
    await screen.findByRole('heading', { name: '王师傅 · 工资台账' })
    expect(screen.getByText('¥450.00')).toBeTruthy()
  })
  it('部分项目范围恢复未确认付款时不泄露原请求的金额和备注', async () => {
    const api = server({ lost: true, limited: true })
    render(ui())
    fireEvent.click(await screen.findByRole('button', { name: '登记付款' }))
    fireEvent.change(screen.getByLabelText('付款金额（元）'), {
      target: { value: '150.00' },
    })
    fireEvent.change(screen.getByLabelText('备注'), {
      target: { value: '原范围保密备注' },
    })
    fireEvent.click(screen.getByRole('button', { name: '预览分配' }))
    await screen.findByLabelText('上工记录 11 分配金额')
    fireEvent.click(screen.getByRole('button', { name: '确认付款' }))
    await screen.findByText('上次提交结果尚未确认')
    expect(screen.queryByDisplayValue('原范围保密备注')).toBeNull()
    expect(screen.queryByLabelText('付款金额（元）')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '原样重试' }))
    await waitFor(() => expect(api.writes).toHaveLength(2))
    expect(api.writes[1].body).toBe(api.writes[0].body)
  })
})
