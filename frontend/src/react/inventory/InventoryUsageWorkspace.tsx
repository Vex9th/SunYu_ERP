import { useEffect, useRef, useState } from 'react'
import { Alert, Button, Card, Empty, Input, Select, Space, Table, Tabs, Tag, Typography } from 'antd'
import { DownloadOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import type { ColumnsType } from 'antd/es/table'
import type { InventoryUsageDetail, InventoryUsageFilters, InventoryUsageResult, InventoryUsageSummary, InventoryUsageView } from '../../domain/inventory-usage'
import { formatMoney } from '../../domain/formatters'
import { createHttpInventoryUsageRepository, type InventoryUsageRepository } from '../../repositories/inventory-usage.live'
import { useAccess } from '../access/AccessProvider'
import { downloadBlob, errorText } from '../procurement/ui'
import styles from './InventoryWorkspace.module.css'

const defaultRepository = createHttpInventoryUsageRepository()
const initialFilters: InventoryUsageFilters = { status: 'all' }

export function InventoryUsageWorkspace({ projectCode, repository = defaultRepository }: { projectCode: string; repository?: InventoryUsageRepository }) {
  const { can, namespace, accessRevision } = useAccess()
  const canView = can('inventory.view')
  const canPrices = can('sensitive.procurement_prices')
  const key = `${namespace}:${accessRevision}:${projectCode}:${canView}:${canPrices}`
  const context = useRef({ key, repository, sequence: 0 })
  context.current.key = key; context.current.repository = repository
  const request = useRef<AbortController | null>(null)
  const exportingRequest = useRef<AbortController | null>(null)
  const [snapshot, setSnapshot] = useState<{ key: string; repository: InventoryUsageRepository; result: InventoryUsageResult } | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [exportError, setExportError] = useState('')
  const [exporting, setExporting] = useState(false)
  const [filters, setFilters] = useState<InventoryUsageFilters>(initialFilters)
  const [applied, setApplied] = useState<InventoryUsageFilters>(initialFilters)
  const [view, setView] = useState<InventoryUsageView>('summary')
  const data = snapshot?.key === key && snapshot.repository === repository && canView ? snapshot.result : null
  const money = (value: number | null) => canPrices ? formatMoney(value) : '无权限'
  const current = (activeKey: string, activeRepository = repository) => context.current.key === activeKey && context.current.repository === activeRepository

  async function load(nextFilters: InventoryUsageFilters, nextView: InventoryUsageView, page = 1, pageSize = 20) {
    if (!canView) return
    request.current?.abort()
    const controller = new AbortController(); request.current = controller
    const sequence = ++context.current.sequence
    const activeKey = key
    setLoading(true); setError(''); setSnapshot(null)
    try {
      const { data: result } = await repository.listUsage(projectCode, { ...nextFilters, view: nextView, page, page_size: pageSize }, controller.signal)
      if (current(activeKey) && sequence === context.current.sequence && !controller.signal.aborted) setSnapshot({ key: activeKey, repository, result })
    } catch (failure) {
      if (current(activeKey) && sequence === context.current.sequence && !controller.signal.aborted) setError(errorText(failure))
    } finally {
      if (current(activeKey) && sequence === context.current.sequence && !controller.signal.aborted) setLoading(false)
    }
  }
  useEffect(() => {
    setSnapshot(null); setFilters(initialFilters); setApplied(initialFilters); setView('summary'); setError(''); setExportError(''); setExporting(false)
    if (canView) void load(initialFilters, 'summary')
    else setLoading(false)
    return () => { request.current?.abort(); exportingRequest.current?.abort(); context.current.sequence++ }
  }, [key, repository])

  function search(next = filters) {
    if (next.date_from && next.date_to && next.date_from > next.date_to) { setError('开始日期不能晚于结束日期'); return }
    const query: InventoryUsageFilters = { status: next.status ?? 'all', ...(next.query?.trim() ? { query: next.query.trim() } : {}), ...(next.date_from ? { date_from: next.date_from } : {}), ...(next.date_to ? { date_to: next.date_to } : {}), ...(next.worker_id ? { worker_id: next.worker_id } : {}) }
    setApplied(query); setExportError(''); void load(query, view)
  }
  async function exportExcel() {
    if (!canView || exporting || !data) return
    const controller = new AbortController(); exportingRequest.current = controller
    const activeKey = key
    setExporting(true); setExportError('')
    try {
      const blob = await repository.exportUsage(projectCode, applied, controller.signal)
      if (current(activeKey) && !controller.signal.aborted) downloadBlob(blob, `${projectCode}-项目领用统计.xlsx`)
    } catch (failure) { if (current(activeKey) && !controller.signal.aborted) setExportError(errorText(failure)) }
    finally { if (current(activeKey) && !controller.signal.aborted) setExporting(false) }
  }
  const material = (_: unknown, item: InventoryUsageSummary | InventoryUsageDetail) => <><Typography.Text strong>{item.name}</Typography.Text><div className={styles.secondary}>{[item.brand, item.model, item.specification].filter(Boolean).join(' · ') || '—'}</div></>
  const summaryColumns: ColumnsType<InventoryUsageSummary> = [
    { title: '物料', width: 240, render: material },
    { title: '单位', dataIndex: 'unit', width: 70 },
    { title: '原领用数量', dataIndex: 'quantity', align: 'right', width: 130 },
    { title: '已冲销数量', dataIndex: 'reversed_quantity', align: 'right', width: 130 },
    { title: '净领用数量', dataIndex: 'net_quantity', align: 'right', width: 130, render: value => <strong>{value}</strong> },
    { title: '净领用金额', dataIndex: 'net_value_cents', align: 'right', width: 140, render: money },
    { title: '领用单数', dataIndex: 'issue_count', align: 'right', width: 100 },
    { title: '最近领用', dataIndex: 'last_issued_on', width: 120 },
  ]
  const detailColumns: ColumnsType<InventoryUsageDetail> = [
    { title: '领用单 / 日期', width: 150, render: (_, item) => <><Typography.Text strong>#{item.issue_id}</Typography.Text><div className={styles.secondary}>{item.issued_on}</div></> },
    { title: '物料', width: 220, render: material },
    { title: '领用数量', width: 130, align: 'right', render: (_, item) => `${item.quantity} ${item.unit}` },
    { title: '领用金额', dataIndex: 'value_cents', width: 130, align: 'right', render: money },
    { title: '施工员', dataIndex: 'worker_name', width: 120, render: value => value || '未指定' },
    { title: '操作人', dataIndex: 'actor_name', width: 180, render: value => value || '历史记录，未记录操作人' },
    { title: '状态', width: 100, render: (_, item) => <Tag color={item.status === 'active' ? 'green' : 'default'}>{item.status === 'active' ? '有效' : '已冲销'}</Tag> },
    { title: '说明 / 冲销原因', width: 260, render: (_, item) => <><div>{item.notes || '—'}</div>{item.status === 'reversed' && <div className={styles.secondary}>冲销：{item.reversal_reason || '未记录原因'}{item.reversed_at ? ` · ${item.reversed_at.slice(0, 10)}` : ''}</div>}</> },
  ]
  if (!canView) return <Alert type="info" showIcon title="当前账号没有项目领用统计查看权限" />
  const pagination = { current: data?.page ?? 1, pageSize: data?.page_size ?? 20, total: data?.total ?? 0, showSizeChanger: true, pageSizeOptions: [20, 50, 100], showTotal: (total: number) => `共 ${total} 项`, onChange: (page: number, size: number) => void load(applied, view, size !== data?.page_size ? 1 : page, size) }
  const emptyText = <Empty description={error ? '统计读取失败，请重新读取' : '当前筛选范围内没有领用记录'} />
  return <section className={styles.workspace}>
    <div className={styles.header}><div><Typography.Title level={3}>项目领用统计</Typography.Title><Typography.Text type="secondary">{data ? `${data.project.name} · ` : ''}{projectCode} · 按当前筛选核对领用、冲销和净用量</Typography.Text></div><Space wrap><Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load(applied, view, data?.page, data?.page_size)}>刷新</Button><Button icon={<DownloadOutlined />} disabled={!data || loading} loading={exporting} onClick={() => void exportExcel()}>导出 Excel</Button></Space></div>
    {error && <Alert type="error" showIcon title={error} action={<Button onClick={() => void load(applied, view)}>重新读取</Button>} />}
    {exportError && <Alert type="error" showIcon title={`导出失败：${exportError}`} />}
    <Card styles={{ body: { padding: 16 } }}>
      <div className={styles.filters}>
        <label className={styles.filterField}><span>开始日期</span><Input aria-label="开始日期" type="date" value={filters.date_from ?? ''} onChange={event => setFilters({ ...filters, date_from: event.target.value })} /></label>
        <label className={styles.filterField}><span>结束日期</span><Input aria-label="结束日期" type="date" value={filters.date_to ?? ''} onChange={event => setFilters({ ...filters, date_to: event.target.value })} /></label>
        <label className={styles.filterField}><span>物料搜索</span><Input aria-label="物料搜索" allowClear prefix={<SearchOutlined />} placeholder="名称、品牌、型号或规格" value={filters.query ?? ''} onChange={event => setFilters({ ...filters, query: event.target.value })} onPressEnter={() => search()} /></label>
        <label className={styles.filterField}><span>施工员</span><Select aria-label="施工员筛选" allowClear placeholder="全部施工员" value={filters.worker_id} options={(data?.workers ?? []).map(worker => ({ value: worker.id, label: worker.name }))} onChange={value => setFilters({ ...filters, worker_id: value })} /></label>
        <label className={styles.filterField}><span>领用状态</span><Select aria-label="领用状态" value={filters.status} options={[{ value: 'all', label: '全部状态' }, { value: 'active', label: '有效' }, { value: 'reversed', label: '已冲销' }]} onChange={value => setFilters({ ...filters, status: value })} /></label>
        <Button type="primary" onClick={() => search()}>查询</Button><Button onClick={() => { setFilters(initialFilters); search(initialFilters) }}>清除筛选</Button>
      </div>
      {data && <div className={styles.usageTotals}><span>物料 <strong>{data.totals.material_count}</strong> 种</span><span>领用单 <strong>{data.totals.issue_count}</strong> 张</span><span>原领用金额 <strong>{money(data.totals.gross_value_cents)}</strong></span><span>已冲销金额 <strong>{money(data.totals.reversed_value_cents)}</strong></span><span>净领用金额 <strong>{money(data.totals.net_value_cents)}</strong></span></div>}
      <Tabs activeKey={view} onChange={value => { const next = value as InventoryUsageView; setView(next); void load(applied, next) }} items={[{ key: 'summary', label: '物料汇总' }, { key: 'details', label: '领用明细' }]} />
      {view === 'summary' ? <Table<InventoryUsageSummary> size="small" rowKey="inventory_item_id" loading={loading} dataSource={data?.view === 'summary' ? data.items as InventoryUsageSummary[] : []} columns={summaryColumns} pagination={pagination} scroll={{ x: 1060 }} locale={{ emptyText }} /> : <Table<InventoryUsageDetail> size="small" rowKey="id" loading={loading} dataSource={data?.view === 'details' ? data.items as InventoryUsageDetail[] : []} columns={detailColumns} pagination={pagination} scroll={{ x: 1290 }} locale={{ emptyText }} />}
      <Typography.Text type="secondary">原领用包含已冲销记录；净领用已扣除冲销。不同单位的数量不合计。导出包含当前筛选的全部物料汇总和领用明细。</Typography.Text>
    </Card>
  </section>
}
export default InventoryUsageWorkspace
