import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import ProcurementWorkspace from '../procurement/ProcurementWorkspace'
import type { ProcurementHttpRepository, PurchaseOrderListQuery } from '../../repositories/procurement.live'
import type { PurchaseOrderRecordDto } from '../../domain/procurement-extensions'

const permissions = vi.hoisted(() => ({ denied: new Set<string>() }))
vi.mock('../access/useAccess', () => ({ useAccess: () => ({ can: (key: string) => !permissions.denied.has(key), namespace: 'progress-user', accessRevision: 1 }) }))
vi.mock('../activity/OperationHistory', () => ({ OperationHistory: () => null }))
vi.mock('../activity/ActivitySummary', () => ({ ActivitySummary: () => null }))

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', { writable: true, value: () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true } }) })
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  const original = window.getComputedStyle.bind(window)
  window.getComputedStyle = element => original(element)
})
beforeEach(() => permissions.denied.clear())
afterEach(cleanup)

function order() {
  return {
    id: 41, project_code: 'PROGRESS', order_no: 'PO-PROGRESS', supplier_company_id: 1, supplier_company_name: '进度供应商',
    status: 'confirmed', ordered_on: '2026-12-06', expected_delivery_on: null, notes: null, document_version_ids: [], revision: 2,
    ordered_amount_cents: 10000, paid_amount_cents: 4000, invoiced_amount_cents: 10000,
    payment_status: 'partial', invoice_status: 'invoiced', unpaid_amount_cents: 6000, uninvoiced_amount_cents: 0,
    lines: [], supplier_payments: [], supplier_invoices: [], goods_receipts: [], created_at: '', updated_at: '',
  } as PurchaseOrderRecordDto
}

function repository(record = order()) {
  const result = <T,>(data: T) => Promise.resolve({ source: 'live', data })
  const empty = { items: [], total: 0, page: 1, page_size: 20 }
  return {
    listProcurementLists: () => result(empty), listSupplierCompanies: () => result([]), listDocumentVersionOptions: () => Promise.resolve([]),
    listQuoteExports: () => result(empty), getProcurementOverview: () => result({}),
    listPurchaseOrders: vi.fn((_project: string, query: PurchaseOrderListQuery = {}) => result({ items: [record], total: 30, page: query.page ?? 1, page_size: query.page_size ?? 20 })),
    getPurchaseOrder: vi.fn(() => result(record)),
  } as unknown as ProcurementHttpRepository
}

async function showOrders(repo: ProcurementHttpRepository) {
  render(<ProcurementWorkspace projectCode="PROGRESS" repository={repo} customerCompany={{ id: 1, name: '测试客户' }} />)
  fireEvent.click(await screen.findByRole('tab', { name: /采购单/ }))
  await screen.findByRole('button', { name: 'PO-PROGRESS' })
}

describe('采购单付款与开票进度', () => {
  it('显示服务器状态与已付、剩余金额，并直接打开对应记录页签', async () => {
    await showOrders(repository())
    expect(screen.getByText('已付 ¥40.00')).toBeTruthy()
    expect(screen.getByText('待付 ¥60.00')).toBeTruthy()
    expect(screen.getByText('已开 ¥100.00')).toBeTruthy()
    expect(screen.getByText('待开 ¥0.00')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '部分付款，查看付款记录' }))
    let drawer = await screen.findByRole('dialog')
    await waitFor(() => expect(within(drawer).getByRole('tab', { name: '付款记录' }).getAttribute('aria-selected')).toBe('true'))
    fireEvent.click(within(drawer).getByRole('button', { name: /close/i }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '全部开票，查看进项发票' }))
    drawer = await screen.findByRole('dialog')
    await waitFor(() => expect(within(drawer).getByRole('tab', { name: '进项发票' }).getAttribute('aria-selected')).toBe('true'))
  })

  it('筛选发往服务器并在翻页与刷新时保留', async () => {
    const repo = repository()
    await showOrders(repo)
    fireEvent.mouseDown(screen.getByLabelText('付款状态筛选'))
    fireEvent.click(await screen.findByTitle('未付款'))
    await waitFor(() => expect(repo.listPurchaseOrders).toHaveBeenLastCalledWith('PROGRESS', { page: 1, page_size: 20, payment_status: 'unpaid' }))
    fireEvent.click(screen.getByTitle('2'))
    await waitFor(() => expect(repo.listPurchaseOrders).toHaveBeenLastCalledWith('PROGRESS', { page: 2, page_size: 20, payment_status: 'unpaid' }))
    fireEvent.click(screen.getByRole('button', { name: /刷新/ }))
    await waitFor(() => expect(repo.listPurchaseOrders).toHaveBeenLastCalledWith('PROGRESS', { page: 2, page_size: 20, payment_status: 'unpaid' }))
  })

  it('金额无权限时保留服务器状态且不把隐藏金额显示为零', async () => {
    permissions.denied.add('sensitive.procurement_prices')
    const record = { ...order(), ordered_amount_cents: null, paid_amount_cents: null, invoiced_amount_cents: null, unpaid_amount_cents: null, uninvoiced_amount_cents: null } as unknown as PurchaseOrderRecordDto
    await showOrders(repository(record))
    expect(screen.getByRole('button', { name: '部分付款，查看付款记录' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '全部开票，查看进项发票' })).toBeTruthy()
    expect(screen.queryByText(/已付 ¥|待付 ¥|已开 ¥|待开 ¥/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '部分付款，查看付款记录' }))
    const drawer = await screen.findByRole('dialog')
    await within(drawer).findByText('采购单 · PO-PROGRESS')
    expect(within(drawer).queryAllByText('¥0.00')).toHaveLength(0)
  })

  it('缺少付款或开票查看权限时不显示对应列和筛选', async () => {
    permissions.denied.add('procurement.payments.view')
    permissions.denied.add('procurement.invoices.view')
    await showOrders(repository())
    expect(screen.queryByLabelText('付款状态筛选')).toBeNull()
    expect(screen.queryByLabelText('开票状态筛选')).toBeNull()
    expect(screen.queryByRole('button', { name: /查看付款记录|查看进项发票/ })).toBeNull()
  })
})
