import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import ProcurementWorkspace from '../procurement/ProcurementWorkspace'
import { WorkspaceNavigationProvider } from '../navigationState'
import type { ProcurementHttpRepository } from '../../repositories/procurement.live'
import type { ProcurementImportPreviewDto, PurchaseOrderRecordDto } from '../../domain/procurement-extensions'
import type { ProcurementLineDto } from '../../domain/operations-api'

vi.mock('../access/useAccess', () => ({ useAccess: () => ({ can: () => true, namespace: 'user:1', accessRevision: 1 }) }))
vi.mock('../activity/OperationHistory', () => ({ OperationHistory: () => <span>操作记录</span> }))
vi.mock('../activity/ActivitySummary', () => ({ ActivitySummary: () => <span>历史未记录</span> }))

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', { writable: true, value: () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true } }) })
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  const original = window.getComputedStyle.bind(window)
  window.getComputedStyle = (element) => original(element)
})
afterEach(cleanup)
function repository() {
  const list = { id: 1, project_code: 'SY-001', name: '弱电物料', notes: null, status: 'draft', revision: 1, line_count: 0, lines: [], cost_total_cents: 0, quoted_total_cents: 0, confirmed_at: null, created_at: '', updated_at: '' }
  const result = <T,>(data: T) => Promise.resolve({ source: 'live', data })
  return { listSupplierCompanies: () => result([{ id: 1, name: '供应商甲' }]), listProcurementLists: () => result({ items: [list], total: 1, page: 1, page_size: 20 }), getProcurementList: () => result(list), listPurchaseOrders: () => result({ items: [], total: 0, page: 1, page_size: 20 }), getProcurementOverview: () => result({ project_code: 'SY-001', line_count: 0, line_status_counts: {}, procurement_committed_cents: 0, procurement_received_cents: 0, procurement_paid_cents: 0, material_consumed_cents: 0 }), listDocumentVersionOptions: () => Promise.resolve([]), listQuoteExports: () => result({ items: [], total: 0, page: 1, page_size: 20 }), createProcurementList: vi.fn(() => result(list)), discardCreateProcurementList: () => true } as unknown as ProcurementHttpRepository
}
function material(id: number, name: string, quantity: string): ProcurementLineDto {
  return { confirmation_status: 'confirmed', confirmed_at: '2026-10-31', can_reopen: true, edit_block_reason: '此项已确认，请先撤回确认后编辑', id, procurement_list_id: 1, inventory_item_id: null, sequence_no: id, category: '弱电', name, specification: null, brand: null, model: null, quantity, unit: '件', unit_cost_cents: 1234, quoted_unit_price_cents: 2000, cost_total_cents: 2468, quoted_total_cents: 4000, ordered_quantity: '0.000', ordered_amount_cents: 0, paid_amount_cents: 0, received_quantity: '0.000', invoiced_amount_cents: 0, issued_quantity: '0.000', order_status: 'not_ordered', payment_status: 'unpaid', receipt_status: 'not_received', invoice_status: 'not_invoiced', usage_status: 'unused', revision: 1, created_at: '', updated_at: '' }
}
function LocationProbe() { return <output aria-label="当前地址">{useLocation().search}</output> }
describe('React 采购工作区', () => {
  it('含税单价可填写，修改税率保留手填的一侧，提交原含税报价', async () => {
    const repo = repository()
    const list = (await repo.getProcurementList('SY-GROSS', 1)).data
    repo.getProcurementList = async () => ({ source: 'live', data: { ...list, status: 'confirmed', lines: [material(1, '含税报价物料', '39.000')] } })
    Object.assign(repo, { previewPurchaseOrderNumber: async () => ({ order_no: 'PO_GROSS_001' }) })
    repo.createPurchaseOrder = vi.fn().mockResolvedValue({ source: 'live', data: { id: 27 } })
    repo.discardCreatePurchaseOrder = () => true
    render(<ProcurementWorkspace projectCode="SY-GROSS" repository={repo} />)
    fireEvent.click(await screen.findByRole('button', { name: '建立采购单' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.mouseDown(within(dialog).getByLabelText('供应商'))
    fireEvent.click(await screen.findByText('供应商甲'))
    const net = within(dialog).getByLabelText('未税成本单价（元）') as HTMLInputElement
    const gross = within(dialog).getByLabelText('含税成本单价（元）') as HTMLInputElement
    fireEvent.click(within(dialog).getByRole('button', { name: '13%' }))
    fireEvent.change(gross, { target: { value: '750' } })
    fireEvent.blur(gross)
    await waitFor(() => expect(net.value).toBe('663.72'))
    expect(gross.value).toBe('750.00')
    expect(await within(dialog).findByText('¥29,250.00')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '6%' }))
    await waitFor(() => expect(net.value).toBe('707.55'))
    expect(gross.value).toBe('750.00')
    fireEvent.change(net, { target: { value: '100' } })
    fireEvent.blur(net)
    await waitFor(() => expect(gross.value).toBe('106.00'))
    expect(net.value).toBe('100.00')
    fireEvent.click(within(dialog).getByRole('button', { name: '13%' }))
    await waitFor(() => expect(gross.value).toBe('113.00'))
    fireEvent.change(gross, { target: { value: '' } })
    await waitFor(() => expect(net.value).toBe(''))
    fireEvent.change(gross, { target: { value: '750' } })
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await waitFor(() => expect(repo.createPurchaseOrder).toHaveBeenCalledWith('SY-GROSS', expect.objectContaining({ tax_rate_bps: 1300, lines: [{ procurement_line_id: 1, quantity: '39.000', unit_cost_cents: 66372, gross_unit_cost_cents: 75000, overage_reason: null }] }), []))
  })

  it('新采购单预览自动编号但提交空号，让后台分配唯一号码', async () => {
    const repo = repository()
    const list = (await repo.getProcurementList('SY-AUTO', 1)).data
    repo.getProcurementList = async () => ({ source: 'live', data: { ...list, status: 'confirmed', lines: [material(1, '自动编号物料', '2.000')] } })
    const preview = vi.fn(async () => ({ order_no: 'PO_CSXM_20261011_GYS_001' }))
    Object.assign(repo, { previewPurchaseOrderNumber: preview })
    repo.createPurchaseOrder = vi.fn().mockResolvedValue({ source: 'live', data: { id: 17, order_no: 'PO_CSXM_20261011_GYS_002' } })
    repo.discardCreatePurchaseOrder = () => true
    render(<ProcurementWorkspace projectCode="SY-AUTO" repository={repo} />)
    fireEvent.click(await screen.findByRole('button', { name: '建立采购单' }))
    const dialog = await screen.findByRole('dialog')
    expect((within(dialog).getByRole('radio', { name: '自动生成' }) as HTMLInputElement).checked).toBe(true)
    fireEvent.change(within(dialog).getByLabelText('下单日期'), { target: { value: '2026-10-11' } })
    fireEvent.mouseDown(within(dialog).getByLabelText('供应商'))
    fireEvent.click(await screen.findByText('供应商甲'))
    expect(await within(dialog).findByDisplayValue('PO_CSXM_20261011_GYS_001')).toBeTruthy()
    fireEvent.change(within(dialog).getByLabelText('未税成本单价（元）'), { target: { value: '50' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '13%' }))
    expect(await within(dialog).findByText('¥113.00')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await waitFor(() => expect(repo.createPurchaseOrder).toHaveBeenCalledWith('SY-AUTO', expect.objectContaining({ order_no: '', supplier_company_id: 1, ordered_on: '2026-10-11', tax_rate_bps: 1300, lines: [{ procurement_line_id: 1, quantity: '2.000', unit_cost_cents: 5000, overage_reason: null }] }), []))
  })

  it('重新编辑含税报价草稿保留计价依据和原金额', async () => {
    const repo = repository()
    const record: PurchaseOrderRecordDto = { id: 28, project_code: 'SY-GROSS-EDIT', order_no: 'GROSS-028', supplier_company_id: 1, supplier_company_name: '供应商甲', status: 'draft', ordered_on: '2026-10-19', expected_delivery_on: null, notes: null, document_version_ids: [], revision: 2, tax_rate_bps: 1300, ordered_amount_cents: 2925000, created_at: '', updated_at: '', lines: [{ id: 281, purchase_order_id: 28, procurement_line_id: 7, quantity: '39.000', unit_cost_cents: 66372, gross_unit_cost_cents: 75000, line_amount_cents: 2925000, overage_reason: null, received_quantity: '0.000' }] }
    repo.listPurchaseOrders = async () => ({ source: 'live', data: { items: [record], total: 1, page: 1, page_size: 20 } })
    repo.getPurchaseOrder = async () => ({ source: 'live', data: record })
    repo.updatePurchaseOrder = vi.fn().mockResolvedValue({ source: 'live', data: record })
    render(<ProcurementWorkspace projectCode="SY-GROSS-EDIT" repository={repo} />)
    fireEvent.click(await screen.findByRole('tab', { name: /采购单/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'GROSS-028' }))
    fireEvent.click(await screen.findByRole('button', { name: '编辑采购单' }))
    const dialogs = screen.getAllByRole('dialog')
    const dialog = dialogs[dialogs.length - 1]!
    await waitFor(() => expect((within(dialog).getByLabelText('含税成本单价（元）') as HTMLInputElement).value).toBe('750.00'))
    expect((within(dialog).getByLabelText('未税成本单价（元）') as HTMLInputElement).value).toBe('663.72')
    expect(within(dialog).getByText('¥29,250.00')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await waitFor(() => expect(repo.updatePurchaseOrder).toHaveBeenCalledWith('SY-GROSS-EDIT', 28, expect.objectContaining({ lines: [{ procurement_line_id: 7, quantity: '39.000', unit_cost_cents: 66372, gross_unit_cost_cents: 75000, overage_reason: null }], expected_revision: 2 })))
  })

  it.each([undefined, 0, 125])('编辑草稿回填税率 %s，保留未税单价和原单号', async (rate) => {
    const repo = repository()
    const record: PurchaseOrderRecordDto = { id: 8, project_code: 'SY-EDIT-TAX', order_no: 'OLD-008', supplier_company_id: 1, supplier_company_name: '供应商甲', status: 'draft', ordered_on: '2026-10-06', expected_delivery_on: null, notes: null, document_version_ids: [], revision: 2, tax_rate_bps: rate, ordered_amount_cents: rate ? 10125 : 10000, created_at: '', updated_at: '', lines: [{ id: 81, purchase_order_id: 8, procurement_line_id: 7, quantity: '1.000', unit_cost_cents: 10000, line_amount_cents: rate ? 10125 : 10000, overage_reason: null, received_quantity: '0.000' }] }
    repo.listPurchaseOrders = async () => ({ source: 'live', data: { items: [record], total: 1, page: 1, page_size: 20 } })
    repo.getPurchaseOrder = async () => ({ source: 'live', data: record })
    repo.updatePurchaseOrder = vi.fn().mockResolvedValue({ source: 'live', data: record })
    render(<ProcurementWorkspace projectCode="SY-EDIT-TAX" repository={repo} />)
    await screen.findByRole('button', { name: '查看清单 弱电物料' })
    fireEvent.click(screen.getByRole('tab', { name: /采购单/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'OLD-008' }))
    fireEvent.click(await screen.findByRole('button', { name: '编辑采购单' }))
    const dialogs = screen.getAllByRole('dialog')
    const dialog = dialogs[dialogs.length - 1]!
    expect((within(dialog).getByLabelText('采购税率（%）') as HTMLInputElement).value).toBe(rate == null ? '' : rate === 0 ? '0' : '1.25')
    expect((within(dialog).getByLabelText('未税成本单价（元）') as HTMLInputElement).value).toBe('100.00')
    expect((within(dialog).getByLabelText('采购单号') as HTMLInputElement).value).toBe('OLD-008')
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await waitFor(() => expect(repo.updatePurchaseOrder).toHaveBeenCalledWith('SY-EDIT-TAX', 8, expect.objectContaining({ tax_rate_bps: rate ?? null, expected_revision: 2, lines: [{ procurement_line_id: 7, quantity: '1.000', unit_cost_cents: 10000, overage_reason: null }] })))
  })

  it('含税单据按服务器含税行金额付款，超额仍被阻止', async () => {
    const repo = repository()
    const record: PurchaseOrderRecordDto = { id: 18, project_code: 'SY-PAY-TAX', order_no: 'PO-TAX-018', supplier_company_id: 1, supplier_company_name: '供应商甲', status: 'confirmed', ordered_on: '2026-10-12', expected_delivery_on: null, notes: null, document_version_ids: [], revision: 2, tax_rate_bps: 1300, net_amount_cents: 10000, tax_amount_cents: 1300, ordered_amount_cents: 11300, paid_amount_cents: 0, created_at: '', updated_at: '', lines: [{ id: 181, purchase_order_id: 18, procurement_line_id: 7, quantity: '1.000', unit_cost_cents: 10000, net_amount_cents: 10000, tax_amount_cents: 1300, line_amount_cents: 11300, overage_reason: null, received_quantity: '0.000' }] }
    repo.listPurchaseOrders = async () => ({ source: 'live', data: { items: [record], total: 1, page: 1, page_size: 20 } })
    repo.getPurchaseOrder = async () => ({ source: 'live', data: record })
    repo.createSupplierPayment = vi.fn().mockResolvedValue({ source: 'live', data: {} })
    repo.discardCreateSupplierPayment = () => true
    render(<ProcurementWorkspace projectCode="SY-PAY-TAX" repository={repo} />)
    await screen.findByRole('button', { name: '查看清单 弱电物料' })
    fireEvent.click(screen.getByRole('tab', { name: /采购单/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'PO-TAX-018' }))
    expect(await screen.findByText('13%')).toBeTruthy()
    fireEvent.click(await screen.findByRole('button', { name: '登记付款' }))
    const dialogs = screen.getAllByRole('dialog')
    const dialog = dialogs[dialogs.length - 1]!
    expect(within(dialog).getByText('采购总额 ¥113.00 · 未付金额 ¥113.00')).toBeTruthy()
    fireEvent.change(within(dialog).getByLabelText('付款金额（元）'), { target: { value: '114' } })
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await within(dialog).findByText('付款金额超过采购单未付金额')
    expect(repo.createSupplierPayment).not.toHaveBeenCalled()
    fireEvent.change(within(dialog).getByLabelText('付款金额（元）'), { target: { value: '113' } })
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await waitFor(() => expect(repo.createSupplierPayment).toHaveBeenCalledWith('SY-PAY-TAX', 18, expect.objectContaining({ amount_cents: 11300, allocations: [{ purchase_order_line_id: 181, amount_cents: 11300 }] })))
  })

  it('从公司往来深链打开不在当前页的采购单，关闭时清除链接中的单据选择', async () => {
    const repo = repository()
    repo.getPurchaseOrder = vi.fn().mockResolvedValue({ source: 'live', data: { id: 900, project_code: 'SY-DEEP', order_no: 'OLD-900', supplier_company_id: 1, supplier_company_name: '供应商甲', status: 'confirmed', ordered_on: '2026-10-10', expected_delivery_on: null, notes: null, document_version_ids: [], revision: 2, ordered_amount_cents: 4000, created_at: '', updated_at: '', lines: [], payments: [], invoices: [], receipts: [] } })
    render(<MemoryRouter initialEntries={['/projects/SY-DEEP/procurement?section=orders&order=900&keep=1']}><WorkspaceNavigationProvider>
      <ProcurementWorkspace projectCode="SY-DEEP" repository={repo} /><LocationProbe />
    </WorkspaceNavigationProvider></MemoryRouter>)
    const drawer = await screen.findByRole('dialog')
    expect(await within(drawer).findByText('采购单 · OLD-900')).toBeTruthy()
    expect(repo.getPurchaseOrder).toHaveBeenCalledWith('SY-DEEP', 900)
    fireEvent.click(within(drawer).getByRole('button', { name: /close/i }))
    await waitFor(() => expect(screen.getByLabelText('当前地址').textContent).not.toContain('order=900'))
    expect(screen.getByLabelText('当前地址').textContent).toContain('keep=1')
  })
  it('采购与报价可选择当前清单页之外的已确认物料', async () => {
    const repo = repository()
    const list = { id: 21, name: '第二页清单', status: 'confirmed', revision: 1 }
    const line = { ...material(21, '第二页电机', '2.000'), procurement_list_id: 21 }
    Object.assign(repo, { getProcurementOptions: async () => ({ source: 'live', data: { lists: [list], lines: [line] } }) })
    render(<ProcurementWorkspace projectCode="SY-CROSS-PAGE" repository={repo} customerCompany={{ id: 2, name: '客户甲' }} />)
    await screen.findByRole('button', { name: '查看清单 弱电物料' })
    fireEvent.click(screen.getByRole('tab', { name: /采购单/ }))
    await waitFor(() => expect((screen.getByRole('button', { name: /新建采购单/ }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: /新建采购单/ }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.mouseDown(within(dialog).getByLabelText('采购物料'))
    expect(await screen.findByText(/第二页电机 · 第二页清单/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: /取\s*消/ }))
    fireEvent.click(screen.getByRole('tab', { name: '客户报价' }))
    fireEvent.click(screen.getByRole('button', { name: /生成报价单/ }))
    const quote = await screen.findByRole('dialog')
    fireEvent.mouseDown(within(quote).getByLabelText('含已确认项的清单'))
    expect(await screen.findByText('第二页清单')).toBeTruthy()
  })

  it('已满额物料保留补采入口，补采数量与原因由用户填写', async () => {
    const repo = repository()
    const full = { ...(await repo.getProcurementList('SY-001', 1)).data, status: 'confirmed' as const, lines: [{ ...material(1, '已满额电机', '10.000'), ordered_quantity: '10.000', order_status: 'ordered' as const }] }
    repo.getProcurementList = async () => ({ source: 'live', data: full })
    render(<ProcurementWorkspace projectCode="SY-SUPPLEMENT" repository={repo} customerCompany={{ id: 2, name: '客户甲' }} />)
    await screen.findByText('已满额电机')
    const entry = screen.getByRole('button', { name: /补充采购|建立采购单/ }) as HTMLButtonElement
    expect(entry.disabled).toBe(false)
    fireEvent.click(entry)
    const dialog = await screen.findByRole('dialog')
    expect((within(dialog).getByLabelText('采购数量') as HTMLInputElement).value).toBe('')
    expect(within(dialog).getByLabelText('超采原因（超出剩余数量时必填）')).toBeTruthy()
  })

  it('读取 URL 的采购页签，切换页签时保留其他查询条件', async () => {
    render(<MemoryRouter initialEntries={['/projects/SY-URL-001/procurement?section=orders&keep=1']}><WorkspaceNavigationProvider>
      <ProcurementWorkspace projectCode="SY-URL-001" repository={repository()} customerCompany={{ id: 2, name: '客户甲' }} /><LocationProbe />
    </WorkspaceNavigationProvider></MemoryRouter>)
    await waitFor(() => expect(screen.getByRole('tab', { name: /采购单/ }).getAttribute('aria-selected')).toBe('true'))
    expect(screen.queryByRole('button', { name: /新建清单/ })).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: '客户报价' }))
    await waitFor(() => expect(screen.getByLabelText('当前地址').textContent).toContain('section=quotes'))
    expect(screen.getByLabelText('当前地址').textContent).toContain('keep=1')
  })

  it('只显示当前清单物料，切换清单后新增操作使用明确的当前清单', async () => {
    const repo = repository()
    const first = { ...(await repo.getProcurementList('SY-001', 1)).data, lines: [material(1, '网络交换机', '2.000')] }
    const second = { ...first, id: 2, name: '电气清单', lines: [{ ...material(2, '电气柜', '1.000'), procurement_list_id: 2 }] }
    repo.listProcurementLists = async () => ({ source: 'live', data: { items: [first, second], total: 2, page: 1, page_size: 20 } })
    repo.getProcurementList = async (_code, id) => ({ source: 'live', data: id === 1 ? first : second })
    repo.createProcurementLine = vi.fn<ProcurementHttpRepository['createProcurementLine']>().mockResolvedValue({ source: 'live', data: { ...material(3, '接线端子', '2.000'), procurement_list_id: 2 } })
    repo.discardCreateProcurementLine = () => true
    render(<ProcurementWorkspace projectCode="SY-001" repository={repo} customerCompany={{ id: 2, name: '客户甲' }} />)
    await screen.findByText('网络交换机')
    expect(screen.queryByText('电气柜')).toBeNull()
    expect(screen.queryByText('累计付款')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '展开网络交换机明细' }))
    expect(await screen.findByText('累计付款')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '查看清单 电气清单' }))
    await screen.findByText('电气柜')
    expect(screen.queryByText('网络交换机')).toBeNull()
    expect(screen.queryByText('累计付款')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '添加物料' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('电气清单')).toBeTruthy()
    for (const [label, value] of [['物料名称', '接线端子'], ['计量单位', '件'], ['需求数量', '2.000'], ['成本单价（元）', '1.00'], ['报价单价（元）', '2.00']]) fireEvent.change(within(dialog).getByLabelText(label!), { target: { value } })
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await waitFor(() => expect(repo.createProcurementLine).toHaveBeenCalledWith('SY-001', 2, expect.objectContaining({ name: '接线端子' })))
  })

  it('报价页签没有新建清单操作，未指定上下文时必须主动选择报价清单', async () => {
    const repo = repository()
    const list = (await repo.getProcurementList('SY-001', 1)).data
    repo.getProcurementList = async () => ({ source: 'live', data: { ...list, status: 'confirmed', lines: [material(1, '报价物料', '1.000')] } })
    repo.createQuoteExport = vi.fn()
    render(<ProcurementWorkspace projectCode="SY-001" repository={repo} customerCompany={{ id: 2, name: '客户甲' }} />)
    await screen.findByRole('button', { name: '查看清单 弱电物料' })
    fireEvent.click(screen.getByRole('tab', { name: '客户报价' }))
    expect(screen.queryByRole('button', { name: /新建清单/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /生成报价单/ }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('报价标题'), { target: { value: '客户正式报价' } })
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await within(dialog).findByText('请选择含已确认项的清单')
    expect(repo.createQuoteExport).not.toHaveBeenCalled()
  })

  it('添加采购物料时默认数字序号 1 可直接提交，无需重新输入', async () => {
    const repo = repository()
    repo.createProcurementLine = vi.fn<ProcurementHttpRepository['createProcurementLine']>().mockResolvedValue({ source: 'live', data: { ...material(1, '测试交换机', '2.000'), unit: '台' } })
    repo.discardCreateProcurementLine = () => true
    render(<ProcurementWorkspace projectCode="SY-001" repository={repo} customerCompany={{ id: 2, name: '客户甲' }} />)
    await screen.findByRole('button', { name: '查看清单 弱电物料' })
    fireEvent.click(screen.getAllByRole('button', { name: '添加物料' })[0]!)
    const dialog = await screen.findByRole('dialog')
    expect((within(dialog).getByLabelText('序号') as HTMLInputElement).value).toBe('1')
    for (const [label, value] of [['物料名称', '测试交换机'], ['计量单位', '台'], ['需求数量', '2.000'], ['成本单价（元）', '12.34'], ['报价单价（元）', '20.00']]) fireEvent.change(within(dialog).getByLabelText(label!), { target: { value } })
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await waitFor(() => expect(repo.createProcurementLine).toHaveBeenCalledWith('SY-001', 1, expect.objectContaining({ sequence_no: 1, name: '测试交换机', unit: '台', quantity: '2.000', unit_cost_cents: 1234, quoted_unit_price_cents: 2000 })))
  })
  it('归档只读仍能浏览清单，不出现新建、导入和确认写入入口', async () => {
    render(<ProcurementWorkspace projectCode="SY-001" readonly repository={repository()} customerCompany={{ id: 2, name: '客户甲' }} />)
    await screen.findByRole('button', { name: '查看清单 弱电物料' })
    expect(screen.queryByRole('button', { name: /新建清单/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /确认清单/ })).toBeNull()
    expect(screen.getByText(/项目已归档/)).toBeTruthy()
  })
  it('清单创建结果未知后卸载重挂仍保留原请求并原样重试', async () => {
    const repo = repository()
    const create = vi.mocked(repo.createProcurementList)
    create.mockRejectedValueOnce(new Error('连接中断'))
    const view = render(<ProcurementWorkspace projectCode="SY-001" repository={repo} customerCompany={{ id: 2, name: '客户甲' }} />)
    await screen.findByRole('button', { name: '查看清单 弱电物料' })
    fireEvent.click(screen.getByRole('button', { name: /新建清单/ }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('清单名称'), { target: { value: '设备清单' } })
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await screen.findByText(/结果未知，原始请求已保留/)
    const original = create.mock.calls[0]![1]
    view.unmount()
    render(<ProcurementWorkspace projectCode="SY-001" repository={repo} customerCompany={{ id: 2, name: '客户甲' }} />)
    fireEvent.click(await screen.findByRole('button', { name: '原样重试' }))
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2))
    expect(create.mock.calls[1]![0]).toBe('SY-001')
    expect(create.mock.calls[1]![1]).toBe(original)
    await waitFor(() => expect(screen.queryByText(/结果未知，原始请求已保留/)).toBeNull())
  })
  it('写入中卸载重挂，原请求迟到成功后刷新当前清单', async () => {
    const repo = repository()
    const original = (await repo.getProcurementList('SY-001', 1)).data
    let saved = false
    let resolve!: () => void
    repo.getProcurementList = async () => ({ source: 'live', data: { ...original, name: saved ? '保存后的清单' : '弱电物料' } })
    repo.createProcurementList = () => new Promise((done) => { resolve = () => { saved = true; done({ source: 'live', data: original }) } })
    const view = render(<ProcurementWorkspace projectCode="SY-001" repository={repo} customerCompany={{ id: 2, name: '客户甲' }} />)
    await screen.findByRole('button', { name: '查看清单 弱电物料' })
    fireEvent.click(screen.getByRole('button', { name: /新建清单/ }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('清单名称'), { target: { value: '设备清单' } })
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await waitFor(() => expect(resolve).toBeTypeOf('function'))
    view.unmount()
    render(<ProcurementWorkspace projectCode="SY-001" repository={repo} customerCompany={{ id: 2, name: '客户甲' }} />)
    await screen.findByRole('button', { name: '查看清单 弱电物料' })
    await act(async () => resolve())
    expect(await screen.findByRole('button', { name: '查看清单 保存后的清单' })).toBeTruthy()
  })
  it('已生成报价下载失败后，卸载重试只下载原报价，不再次生成', async () => {
    const repo = repository()
    const list = (await repo.getProcurementList('SY-001', 1)).data
    repo.getProcurementList = async () => ({ source: 'live', data: { ...list, status: 'confirmed', lines: [material(1, '报价物料', '1.000')] } })
    repo.createQuoteExport = vi.fn<ProcurementHttpRepository['createQuoteExport']>(async (_code, _id, input) => ({ source: 'live', data: { ...input, line_count: 1, id: 42, project_code: 'SY-001', procurement_list_id: 1, customer_company_name: '客户甲', created_at: '', download_url: '' } }))
    repo.downloadQuoteExport = vi.fn().mockRejectedValueOnce(new Error('下载连接中断')).mockResolvedValue(new Blob(['quote']))
    URL.createObjectURL = vi.fn(() => 'blob:test-quote')
    URL.revokeObjectURL = vi.fn()
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    const view = render(<ProcurementWorkspace projectCode="SY-001" repository={repo} customerCompany={{ id: 2, name: '客户甲' }} />)
    await screen.findByRole('button', { name: '查看清单 弱电物料' })
    fireEvent.click(screen.getByRole('button', { name: '客户报价' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await screen.findByText(/客户报价单结果未知/)
    view.unmount()
    render(<ProcurementWorkspace projectCode="SY-001" repository={repo} customerCompany={{ id: 2, name: '客户甲' }} />)
    fireEvent.click(await screen.findByRole('button', { name: '原样重试' }))
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1))
    expect(repo.createQuoteExport).toHaveBeenCalledTimes(1)
    expect(repo.downloadQuoteExport).toHaveBeenNthCalledWith(2, 'SY-001', 42)
    click.mockRestore()
  })
  it.each([
    { stage: '生成', navigation: '切换项目' },
    { stage: '生成', navigation: '卸载重挂' },
    { stage: '下载', navigation: '切换项目' },
    { stage: '下载', navigation: '卸载' },
  ])('报价 $stage 请求等待中 $navigation，不自动下载原页面文件', async ({ stage, navigation }) => {
    const repo = repository()
    const list = (await repo.getProcurementList('SY-001', 1)).data
    repo.getProcurementList = async () => ({ source: 'live', data: { ...list, status: 'confirmed', lines: [material(1, '报价物料', '1.000')] } })
    let finish!: () => void
    repo.createQuoteExport = vi.fn<ProcurementHttpRepository['createQuoteExport']>((_code, _id, input) => {
      const result = { source: 'live' as const, data: { ...input, line_count: 1, id: 42, project_code: 'SY-001', procurement_list_id: 1, customer_company_name: '客户甲', created_at: '', download_url: '' } }
      return stage === '生成' ? new Promise((resolve) => { finish = () => resolve(result) }) : Promise.resolve(result)
    })
    repo.downloadQuoteExport = vi.fn<ProcurementHttpRepository['downloadQuoteExport']>(() => stage === '下载' ? new Promise((resolve) => { finish = () => resolve(new Blob(['quote'])) }) : Promise.resolve(new Blob(['quote'])))
    URL.createObjectURL = vi.fn(() => 'blob:test-stale-quote')
    URL.revokeObjectURL = vi.fn()
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    try {
      const view = render(<ProcurementWorkspace projectCode="SY-001" repository={repo} customerCompany={{ id: 2, name: '客户甲' }} />)
      await screen.findByRole('button', { name: '查看清单 弱电物料' })
      fireEvent.click(screen.getByRole('button', { name: '客户报价' }))
      const dialog = await screen.findByRole('dialog')
      fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
      await waitFor(() => expect(finish).toBeTypeOf('function'))
      if (navigation === '切换项目') {
        view.rerender(<ProcurementWorkspace projectCode="SY-002" repository={repo} customerCompany={{ id: 3, name: '客户乙' }} />)
      } else {
        view.unmount()
        if (navigation === '卸载重挂') render(<ProcurementWorkspace projectCode="SY-001" repository={repo} customerCompany={{ id: 2, name: '客户甲' }} />)
      }
      await act(async () => finish())
      expect(repo.createQuoteExport).toHaveBeenCalledTimes(1)
      expect(repo.downloadQuoteExport).toHaveBeenCalledTimes(stage === '生成' ? 0 : 1)
      expect(click).not.toHaveBeenCalled()
      expect(URL.createObjectURL).not.toHaveBeenCalled()
      expect(screen.queryByText(/客户报价单结果未知/)).toBeNull()
    } finally { click.mockRestore() }
  })
  it('Excel 预览存在错误时显示行列位置并禁止确认导入', async () => {
    const repo = repository()
    repo.previewProcurementImport = vi.fn<ProcurementHttpRepository['previewProcurementImport']>(async () => ({ source: 'live', data: { id: 3, project_code: 'SY-001', filename: '材料.xlsx', sha256: '', status: 'preview', revision: 1, expires_at: '', confirmed_list_id: null, rows: [], errors: [{ row: 2, column: 4, field: 'quantity', message: '数量必须为正数' }], created_at: '', updated_at: '' } satisfies ProcurementImportPreviewDto }))
    repo.discardPreviewProcurementImport = () => true
    repo.confirmProcurementImport = vi.fn()
    const view = render(<ProcurementWorkspace projectCode="SY-001" repository={repo} customerCompany={{ id: 2, name: '客户甲' }} />)
    await screen.findByRole('button', { name: '查看清单 弱电物料' })
    fireEvent.click(screen.getByRole('tab', { name: 'Excel 导入' }))
    fireEvent.change(view.container.querySelector('input[type="file"]')!, { target: { files: [new File(['xlsx'], '材料.xlsx')] } })
    await screen.findByText('第 2 行，第 4 列 · 数量必须为正数')
    expect((screen.getByRole('button', { name: '确认导入' }) as HTMLButtonElement).disabled).toBe(true)
    expect(repo.confirmProcurementImport).not.toHaveBeenCalled()
  })
  it('到货数量默认零，填写实际数量后保留采购单行身份提交', async () => {
    const repo = repository()
    const record: PurchaseOrderRecordDto = { id: 9, project_code: 'SY-001', order_no: 'PO-009', supplier_company_id: 1, supplier_company_name: '供应商甲', status: 'confirmed', ordered_on: '2026-10-06', expected_delivery_on: null, notes: null, document_version_ids: [], revision: 2, ordered_amount_cents: 5000, created_at: '', updated_at: '', lines: [{ id: 91, purchase_order_id: 9, procurement_line_id: 7, quantity: '5.000', unit_cost_cents: 1000, line_amount_cents: 5000, overage_reason: null, received_quantity: '2.000' }] }
    repo.listPurchaseOrders = async () => ({ source: 'live', data: { items: [record], total: 1, page: 1, page_size: 20 } })
    repo.getPurchaseOrder = async () => ({ source: 'live', data: record })
    repo.receiveGoods = vi.fn<ProcurementHttpRepository['receiveGoods']>(async (_code, orderId, input) => ({ source: 'live', data: { ...input, id: 1, purchase_order_id: orderId, status: 'active', reversal_reason: null, reversed_at: null, revision: 1, lines: input.lines.map((line, index) => ({ ...line, id: index + 1, inventory_item_id: 3, material_name: '测试物料', material_model: null, unit: '件', value_cents: 1500, movement_id: 5 })), created_at: '', updated_at: '' } }))
    repo.discardReceiveGoods = () => true
    render(<ProcurementWorkspace projectCode="SY-001" repository={repo} customerCompany={{ id: 2, name: '客户甲' }} />)
    await screen.findByRole('button', { name: '查看清单 弱电物料' })
    fireEvent.click(screen.getByRole('tab', { name: /采购单/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'PO-009' }))
    fireEvent.click(await screen.findByRole('button', { name: '登记到货' }))
    const dialogs = screen.getAllByRole('dialog')
    const dialog = dialogs[dialogs.length - 1]!
    const quantity = within(dialog).getByLabelText('本次到货数量') as HTMLInputElement
    expect(quantity.value).toBe('0')
    fireEvent.change(within(dialog).getByLabelText('仓库名称'), { target: { value: '项目仓库' } })
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await within(dialog).findByText('请填写本次实际到货数量')
    expect(repo.receiveGoods).not.toHaveBeenCalled()
    fireEvent.change(quantity, { target: { value: '1.500' } })
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await waitFor(() => expect(repo.receiveGoods).toHaveBeenCalledWith('SY-001', 9, expect.objectContaining({ warehouse_name: '项目仓库', lines: [{ purchase_order_line_id: 91, quantity: '1.500' }] })))
  })
  it('建立多行采购单必须明确选择供应商，并发送各物料数量和分单位成本', async () => {
    const repo = repository()
    const list = (await repo.getProcurementList('SY-001', 1)).data
    repo.getProcurementList = async () => ({ source: 'live', data: { ...list, status: 'confirmed', lines: [material(1, '交换机', '2.000'), material(2, '接头', '3.000')] } })
    repo.createPurchaseOrder = vi.fn<ProcurementHttpRepository['createPurchaseOrder']>(async (_code, input) => ({ source: 'live', data: { ...input, id: 4, project_code: 'SY-001', supplier_company_name: '供应商甲', status: 'draft', revision: 1, ordered_amount_cents: 6170, created_at: '', updated_at: '', lines: input.lines.map((line, index) => ({ ...line, id: index + 1, purchase_order_id: 4, received_quantity: '0.000', line_amount_cents: 1234 })) } }))
    repo.discardCreatePurchaseOrder = () => true
    render(<ProcurementWorkspace projectCode="SY-001" repository={repo} customerCompany={{ id: 2, name: '客户甲' }} />)
    await screen.findByText('交换机')
    fireEvent.click(screen.getAllByRole('button', { name: '建立采购单' })[0]!)
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('radio', { name: '手动填写' }))
    await waitFor(() => expect((within(dialog).getByLabelText('采购单号') as HTMLInputElement).readOnly).toBe(false))
    fireEvent.change(within(dialog).getByLabelText('采购单号'), { target: { value: 'PO-010' } })
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await within(dialog).findByText('请选择供应商')
    expect(repo.createPurchaseOrder).not.toHaveBeenCalled()
    fireEvent.mouseDown(within(dialog).getByLabelText('供应商'))
    fireEvent.click(await screen.findByText('供应商甲'))
    fireEvent.click(within(dialog).getByRole('button', { name: /添加采购物料/ }))
    fireEvent.mouseDown(within(dialog).getAllByLabelText('采购物料')[1]!)
    fireEvent.click(await screen.findByText('接头 · 弱电物料 · 剩余 3.000 件'))
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await waitFor(() => expect(repo.createPurchaseOrder).toHaveBeenCalledWith('SY-001', expect.objectContaining({ order_no: 'PO-010', supplier_company_id: 1, lines: [{ procurement_line_id: 1, quantity: '2.000', unit_cost_cents: 1234, overage_reason: null }, { procurement_line_id: 2, quantity: '3.000', unit_cost_cents: 1234, overage_reason: null }] }), []))
  })
})

it('采购复用导出覆盖全项目，也能选择当前页之外的清单', async () => {
  const repo = repository()
  const base = (await repo.getProcurementList('SY-EXPORT', 1)).data
  const lists = Array.from({ length: 23 }, (_, index) => ({ ...base, id: index + 1, name: `复用清单 ${index + 1}` }))
  repo.listProcurementLists = async () => ({ source: 'live', data: { items: lists.slice(0, 20), total: 23, page: 1, page_size: 20 } })
  repo.getProcurementList = async (_, id) => ({ source: 'live', data: lists[id - 1]! })
  repo.getProcurementOptions = async () => ({ source: 'live', data: { lists, lines: [] } })
  const exported = vi.fn().mockResolvedValue(new Blob(['excel']))
  Object.assign(repo, { exportProcurementLists: exported })
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:export') })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() })
  try {
    render(<ProcurementWorkspace projectCode="SY-EXPORT" repository={repo} customerCompany={{ id: 2, name: '客户甲' }} />)
    fireEvent.click(await screen.findByRole('tab', { name: /采购清单/ }))
    fireEvent.click(await screen.findByRole('button', { name: '导出清单' }))
    let dialog = await screen.findByRole('dialog')
    await within(dialog).findByText('全部 23 份清单')
    fireEvent.click(within(dialog).getByRole('button', { name: '下载 Excel' }))
    await waitFor(() => expect(exported).toHaveBeenCalledWith('SY-EXPORT', undefined))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '导出清单' }))
    dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('radio', { name: '选择清单' }))
    fireEvent.mouseDown(within(dialog).getByRole('combobox', { name: '选择导出的清单' }))
    fireEvent.change(within(dialog).getByRole('combobox', { name: '选择导出的清单' }), { target: { value: '23' } })
    fireEvent.click(await screen.findByText('复用清单 23'))
    fireEvent.click(within(dialog).getByRole('button', { name: '下载 Excel' }))
    await waitFor(() => expect(exported).toHaveBeenLastCalledWith('SY-EXPORT', [23]))
    expect(click).toHaveBeenCalledTimes(2)
  } finally { click.mockRestore() }
})

it('采购复用多清单预览展示分组与空清单，确认后列出新草稿结果', async () => {
  const repo = repository()
  const first = (await repo.getProcurementList('SY-MULTI', 1)).data
  const line = material(1, '复用物料', '2.000')
  const preview: ProcurementImportPreviewDto = { id: 8, project_code: 'SY-MULTI', filename: '复用.xlsx', sha256: '', status: 'preview', revision: 3, expires_at: '', confirmed_list_id: null, rows: [line], errors: [], created_at: '', updated_at: '' }
  Object.assign(preview, { lists: [{ group_key: 'A', name: '动力清单', notes: '机房', rows: [line] }, { group_key: 'B', name: '空白备用清单', notes: null, rows: [] }] })
  repo.previewProcurementImport = async () => ({ source: 'live', data: preview })
  repo.discardPreviewProcurementImport = () => true
  repo.discardConfirmProcurementImport = () => true
  const imported = [{ ...first, id: 10, name: '动力清单', lines: [line], line_count: 1 }, { ...first, id: 11, name: '空白备用清单' }]
  repo.confirmProcurementImport = vi.fn().mockResolvedValue({ source: 'live', data: { import: preview, procurement_list: imported[0], procurement_lists: imported } })
  const view = render(<ProcurementWorkspace projectCode="SY-MULTI" repository={repo} customerCompany={{ id: 2, name: '客户甲' }} />)
  await screen.findByRole('button', { name: '查看清单 弱电物料' })
  fireEvent.click(screen.getByRole('tab', { name: 'Excel 导入' }))
  fireEvent.change(view.container.querySelector('input[type="file"]')!, { target: { files: [new File(['xlsx'], '复用.xlsx')] } })
  await screen.findByText('将新建 2 份待确认清单，共 1 项物料')
  expect(screen.getByText('空白备用清单')).toBeTruthy()
  expect(screen.queryByLabelText('导入后的清单名称')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '确认导入 2 份清单' }))
  await waitFor(() => expect(repo.confirmProcurementImport).toHaveBeenCalledWith('SY-MULTI', 8, { expected_revision: 3 }))
  expect(await screen.findByText('已新建 2 份待确认清单')).toBeTruthy()
  expect(screen.getByRole('button', { name: '查看导入清单 动力清单' })).toBeTruthy()
})
