import { useAccess } from '../access/AccessProvider'
import { ActivitySummary } from '../activity/ActivitySummary'
import { OperationHistory } from '../activity/OperationHistory'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, Button, Card, Descriptions, Drawer, Empty, Form, Input, Modal, Select, Space, Table, Tag, Typography } from 'antd'
import { MinusCircleOutlined, PlusOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import type { PagedResult } from '../../domain/contracts'
import type { InventoryItemDto, InventoryMovementDto } from '../../domain/operations-api'
import type { InventoryUsageDetail } from '../../domain/inventory-usage'
import { createHttpInventoryUsageRepository, type InventoryUsageRepository } from '../../repositories/inventory-usage.live'
import { InventoryUsageProjectPicker } from './InventoryUsageProjectPicker'
import { localISODate } from '../../domain/dates'
import { formatMoney as rawFormatMoney } from '../../domain/formatters'
import { createHttpInventoryRepository, type InventoryHttpRepository, type InventoryIssueProjectOption, type InventoryIssueWorkerOption, type InventoryListQuery } from '../../repositories/inventory.live'
import { mutationScope, optional, quantityMilli, required, textValue } from '../procurement/model'
import { ActionFeedback, errorText, FormModal, TextField, useBusinessActions, type FormValues } from '../procurement/ui'
import { adjustmentInput, inventoryInput, issueInput, movementLabel } from './model'
import styles from './InventoryWorkspace.module.css'

const defaultRepository = createHttpInventoryRepository()
const defaultUsageRepository = createHttpInventoryUsageRepository()
const emptyPage = <T,>(): PagedResult<T> => ({ items: [], page: 1, page_size: 20, total: 0 })
const statusLabels = { all: '全部库存', in_stock: '有库存', out_of_stock: '零库存' }
type Dialog = 'create' | 'edit' | 'adjust' | 'issue' | 'reverse-adjustment' | 'reverse-issue' | null

export default function InventoryWorkspace({ repository = defaultRepository, usageRepository = defaultUsageRepository }: { repository?: InventoryHttpRepository; usageRepository?: InventoryUsageRepository }) {
  const { can, namespace, accessRevision } = useAccess()
  const accessKey = `${namespace}:${accessRevision}:${['inventory.view', 'inventory.manage', 'inventory.shared.view', 'inventory.shared.manage', 'dispatches.view', 'sensitive.procurement_prices'].map(permission => can(permission)).join(':')}`
  const isOutOfStock = (item: InventoryItemDto) => can('inventory.shared.view') && item.quantity !== null && quantityMilli(item.quantity) === 0n
  const balanceText = (item: InventoryItemDto) => !can('inventory.shared.view') || item.quantity === null ? '无权限' : `${item.quantity} ${item.unit}`
  const formatMoney = (value: number | null | undefined) => can('sensitive.procurement_prices') ? rawFormatMoney(value ?? null) : '无权限'
  const allowed = (kind: Exclude<Dialog, null>) => can(['create', 'edit', 'adjust', 'reverse-adjustment'].includes(kind) ? 'inventory.shared.manage' : 'inventory.manage')
  const [page, setPage] = useState(emptyPage<InventoryItemDto>)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [appliedQuery, setAppliedQuery] = useState('')
  const [status, setStatus] = useState<InventoryListQuery['status']>('all')
  const [checkedItems, setCheckedItems] = useState<InventoryItemDto[]>([])
  const [selected, setSelected] = useState<InventoryItemDto | null>(null)
  const [drawer, setDrawer] = useState(false)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState('')
  const [movements, setMovements] = useState(emptyPage<InventoryMovementDto>)
  const [movementLoading, setMovementLoading] = useState(false)
  const [movementError, setMovementError] = useState('')
  const [dialog, setDialog] = useState<Dialog>(null)
  const [targetItem, setTargetItem] = useState<InventoryItemDto | null>(null)
  const [targetMovement, setTargetMovement] = useState<InventoryMovementDto | null>(null)
  const [issueItems, setIssueItems] = useState<InventoryItemDto[]>([])
  const [issueCandidateIds, setIssueCandidateIds] = useState<number[]>([])
  const [projects, setProjects] = useState<InventoryIssueProjectOption[]>([])
  const [workers, setWorkers] = useState<InventoryIssueWorkerOption[]>([])
  const [optionsLoading, setOptionsLoading] = useState(false)
  const [optionsError, setOptionsError] = useState('')
  const [reverseLines, setReverseLines] = useState<InventoryUsageDetail[]>([])
  const [reverseLoading, setReverseLoading] = useState(false)
  const [reverseError, setReverseError] = useState('')
  const reverseRequest = useRef<AbortController | null>(null)
  const [form] = Form.useForm()
  const [confirm, confirmContext] = Modal.useModal()
  const scope = mutationScope(repository, 'inventory')
  const context = useRef({ repository, accessKey, list: 0, detail: 0, items: 0, workers: 0, mounted: true })
  context.current.repository = repository
  context.current.accessKey = accessKey
  const issueProject = Form.useWatch('project_code', form) as string | undefined
  const selectedIssueLines = Form.useWatch('lines', form) as Array<{ inventory_item_id?: number }> | undefined
  const selectedIssueIds = new Set((selectedIssueLines ?? []).map((line) => line.inventory_item_id))
  const issueOptions = issueItems.filter((item) => issueCandidateIds.includes(item.id) || selectedIssueIds.has(item.id))
  const adjustmentQuantity = Form.useWatch('quantity_delta', form) as string | undefined

  const loadList = useCallback(async (requestedPage = page.page, pageSize = page.page_size, requestedQuery = appliedQuery, requestedStatus = status) => {
    const sequence = ++context.current.list
    setLoading(true); setError('')
    try {
      const result = await repository.listInventoryItems({ page: requestedPage, page_size: pageSize, status: requestedStatus, ...(requestedQuery ? { query: requestedQuery } : {}) })
      if (context.current.mounted && context.current.accessKey === accessKey && context.current.repository === repository && sequence === context.current.list) setPage(result.data)
    } catch (failure) {
      if (context.current.mounted && context.current.accessKey === accessKey && context.current.repository === repository && sequence === context.current.list) setError(errorText(failure))
      throw failure
    } finally { if (context.current.mounted && context.current.accessKey === accessKey && context.current.repository === repository && sequence === context.current.list) setLoading(false) }
  }, [repository, accessKey, page.page, page.page_size, appliedQuery, status])

  function applyFilters(nextQuery: string, nextStatus = status) {
    setAppliedQuery(nextQuery.trim()); setStatus(nextStatus)
    void loadList(1, page.page_size, nextQuery.trim(), nextStatus).catch(() => undefined)
  }
  function clearFilters() { setQuery(''); applyFilters('', 'all') }

  async function loadDetail(item: InventoryItemDto, movementPage = 1) {
    const sequence = ++context.current.detail
    const current = () => context.current.mounted && context.current.accessKey === accessKey && context.current.repository === repository && sequence === context.current.detail
    setDetailLoading(true); setMovementLoading(true); setDetailError(''); setMovementError('')
    await Promise.allSettled([
      repository.getInventoryItem(item.id).then((result) => { if (current()) setSelected(result.data) }).catch((failure) => { if (current()) setDetailError(`详情读取失败，当前显示已载入资料：${errorText(failure)}`) }).finally(() => { if (current()) setDetailLoading(false) }),
      repository.listInventoryMovements(item.id, { page: movementPage, page_size: 20 }).then((result) => { if (current()) setMovements(result.data) }).catch((failure) => { if (current()) setMovementError(`流水读取失败：${errorText(failure)}`) }).finally(() => { if (current()) setMovementLoading(false) }),
    ])
  }
  async function refresh() { await loadList(); if (drawer && selected) await loadDetail(selected, movements.page) }
  const actions = useBusinessActions(scope, refresh, () => { setDialog(null); setCheckedItems([]) })

  useEffect(() => {
    context.current.mounted = true; context.current.list++; context.current.detail++
    setSelected(null); setDrawer(false); setDialog(null); setPage(emptyPage()); setMovements(emptyPage())
    setQuery(''); setAppliedQuery(''); setStatus('all'); setCheckedItems([])
    if (can('inventory.view')) void loadList(1, 20, '', 'all').catch(() => undefined)
    return () => { context.current.mounted = false; context.current.list++; context.current.detail++; context.current.items++; context.current.workers++; reverseRequest.current?.abort() }
  // 账号、权限或数据源改变后，旧响应不能回填到新的工作区。
  }, [repository, accessKey])

  async function loadIssueItems(search = '') {
    const sequence = ++context.current.items
    setOptionsLoading(true); setOptionsError('')
    try {
      const result = await repository.listInventoryItems({ page: 1, page_size: 200, status: can('inventory.shared.view') ? 'in_stock' : 'all', ...(search ? { query: search } : {}) })
      if (sequence === context.current.items && context.current.accessKey === accessKey && context.current.repository === repository && context.current.mounted) {
        setIssueItems((previous) => [...new Map([...previous, ...result.data.items].map((item) => [item.id, item])).values()])
        setIssueCandidateIds(result.data.items.map((item) => item.id))
      }
    } catch (failure) { if (sequence === context.current.items && context.current.accessKey === accessKey && context.current.mounted) setOptionsError(errorText(failure)) }
    finally { if (sequence === context.current.items && context.current.accessKey === accessKey && context.current.mounted) setOptionsLoading(false) }
  }
  async function loadIssueProjects() {
    const activeRepository = repository
    try {
      const result = await repository.listIssueProjects()
      if (context.current.mounted && context.current.accessKey === accessKey && context.current.repository === activeRepository) setProjects(result.data)
    } catch (failure) { if (context.current.mounted && context.current.accessKey === accessKey && context.current.repository === activeRepository) setOptionsError(errorText(failure)) }
  }
  async function loadIssueWorkers(projectCode: string) {
    if (!can('dispatches.view')) return
    const sequence = ++context.current.workers
    try {
      const result = await repository.listProjectIssueWorkers(projectCode)
      if (sequence === context.current.workers && context.current.accessKey === accessKey && context.current.repository === repository && context.current.mounted) setWorkers(result.data)
    } catch (failure) {
      if (sequence === context.current.workers && context.current.accessKey === accessKey && context.current.repository === repository && context.current.mounted) setOptionsError(errorText(failure))
    }
  }
  useEffect(() => {
    context.current.workers++
    setWorkers([]); form.setFieldValue('worker_id', null)
    if (dialog !== 'issue' || !issueProject || !can('dispatches.view')) return
    void loadIssueWorkers(issueProject)
  }, [issueProject, dialog, repository, form, accessKey])

  async function loadReverseIssue(movement: InventoryMovementDto) {
    reverseRequest.current?.abort()
    const controller = new AbortController(); reverseRequest.current = controller
    const activeAccess = accessKey
    setReverseLines([]); setReverseLoading(true); setReverseError('')
    try {
      const lines = await usageRepository.getIssueLines(required(movement.project_code, '原领用项目'), movement.source_id, controller.signal)
      if (!lines.length || lines.some(line => line.status !== 'active' || line.issue_revision !== lines[0]?.issue_revision)) throw new Error('领用单已变化或已冲销，请刷新流水后重试')
      if (!controller.signal.aborted && context.current.accessKey === activeAccess) setReverseLines(lines)
    } catch (failure) { if (!controller.signal.aborted && context.current.accessKey === activeAccess) setReverseError(errorText(failure)) }
    finally { if (!controller.signal.aborted && context.current.accessKey === activeAccess) setReverseLoading(false) }
  }
  useEffect(() => {
    if (dialog === 'reverse-issue' && targetMovement) void loadReverseIssue(targetMovement)
    return () => reverseRequest.current?.abort()
  }, [dialog, targetMovement, usageRepository, accessKey])

  function open(kind: Exclude<Dialog, null>, item?: InventoryItemDto, movement?: InventoryMovementDto) {
    if (actions.pending || !allowed(kind)) return
    actions.setError(''); setOptionsError(''); setTargetItem(item ?? null); setTargetMovement(movement ?? null)
    form.resetFields()
    const initialItems = item ? [item] : checkedItems
    form.setFieldsValue({ ...(kind === 'edit' ? item : {}), opening_quantity: '0', occurred_on: localISODate(), issued_on: localISODate(), lines: initialItems.length ? initialItems.map(entry => ({ inventory_item_id: entry.id, quantity: '' })) : [{ quantity: '' }] })
    setDialog(kind)
    if (kind === 'issue') {
      setIssueItems(initialItems); setIssueCandidateIds(initialItems.map(entry => entry.id)); setProjects([]); setWorkers([])
      void loadIssueProjects()
      void loadIssueItems()
    }
  }
  function openDetail(item: InventoryItemDto) {
    setSelected(item); setMovements(emptyPage()); setDrawer(true); void loadDetail(item)
  }
  async function submit(values: FormValues) {
    if (actions.pending || !dialog || !allowed(dialog)) return
    try {
      if (dialog === 'create') {
        const input = inventoryInput(values)
        await actions.run('新增库存', () => repository.createInventoryItem(input), () => repository.discardCreateInventoryItem(input))
      } else if (dialog === 'edit' && targetItem) {
        const input = { name: required(values.name, '物料名称'), unit: required(values.unit, '计量单位'), brand: optional(values.brand), model: optional(values.model), specification: optional(values.specification), notes: optional(values.notes), expected_revision: targetItem.revision }
        const id = targetItem.id
        await actions.run('库存资料', () => repository.updateInventoryItem(id, input))
      } else if (dialog === 'adjust' && targetItem) {
        const input = adjustmentInput(targetItem.id, values)
        await actions.run('库存调整', () => repository.createInventoryAdjustment(input), () => repository.discardCreateInventoryAdjustment(input))
      } else if (dialog === 'issue') {
        const project = required(values.project_code, '领用项目')
        if (!projects.some((entry) => entry.project_code === project)) throw new Error('请选择有效的在建项目')
        const input = issueInput(values, can('inventory.shared.view') ? issueItems : issueItems.map(item => ({ ...item, quantity: null })))
        if (input.worker_id !== null && !workers.some((worker) => worker.worker_id === input.worker_id)) throw new Error('请选择当前项目施工员')
        await actions.run('项目领用', () => repository.createProjectInventoryIssue(project, input), () => repository.discardCreateProjectInventoryIssue(project, input))
      } else if (targetMovement && (dialog === 'reverse-adjustment' || dialog === 'reverse-issue')) {
        const movement = targetMovement
        const adjustment = dialog === 'reverse-adjustment'
        if (!adjustment && (reverseLoading || reverseError || !reverseLines.length)) throw new Error('请先完整读取并核对领用单明细')
        const revision = adjustment ? movement.adjustment_revision : reverseLines[0]?.issue_revision
        if (!revision) throw new Error('记录版本无效，请刷新后重试')
        const input = { reason: required(values.reason, '冲销原因'), expected_revision: revision }
        const activeScope = scope
        const activeAccess = accessKey
        const approved = await confirm.confirm({ title: adjustment ? '确认冲销库存调整？' : `确认冲销整张领用单 #${movement.source_id}？`, content: adjustment ? `按原记录 #${movement.source_id} 回退数量和成本，保留历史流水。` : <><p>以下全部材料将一起回退库存及项目成本，历史记录保留。</p><ul style={{ maxHeight: 240, overflowY: 'auto' }}>{reverseLines.map(line => <li key={line.id}>{line.name}：{line.quantity} {line.unit}</li>)}</ul></>, okText: adjustment ? '确认冲销' : '确认冲销整单', cancelText: '返回检查', okButtonProps: { danger: true } })
        if (!approved || activeAccess !== context.current.accessKey || activeScope !== mutationScope(context.current.repository, 'inventory') || !context.current.mounted) return
        if (adjustment) await actions.run('调整冲销', () => repository.reverseInventoryAdjustment(movement.source_id, input), () => repository.discardReverseInventoryAdjustment(movement.source_id, input))
        else {
          const project = required(movement.project_code, '原领用项目')
          await actions.run('领用冲销', () => repository.reverseProjectInventoryIssue(project, movement.source_id, input), () => repository.discardReverseProjectInventoryIssue(project, movement.source_id, input))
        }
      }
    } catch (failure) { actions.setError(errorText(failure)) }
  }
  const titles: Record<Exclude<Dialog, null>, string> = { create: '新增库存', edit: '编辑物料资料', adjust: '库存调整', issue: '项目领用', 'reverse-adjustment': '冲销库存调整', 'reverse-issue': '冲销项目领用' }

  if (!can('inventory.view')) return <Alert type="info" title="当前账号没有库存查看权限" showIcon />

  return <section className={styles.workspace}>
    {confirmContext}
    <div className={styles.header}><div><Typography.Title level={3}>库存中心</Typography.Title><Typography.Text type="secondary">跟踪物料数量、库存价值和每一笔出入库</Typography.Text></div>
      <Space wrap><InventoryUsageProjectPicker repository={usageRepository} /><Button icon={<ReloadOutlined />} loading={loading} onClick={() => void refresh().catch(() => undefined)}>刷新</Button><Button icon={<PlusOutlined />} disabled={Boolean(actions.pending) || loading || !allowed('create')} onClick={() => open('create')}>新增库存</Button><Button type="primary" disabled={Boolean(actions.pending) || !allowed('issue')} onClick={() => open('issue')}>批量领用{checkedItems.length ? `（${checkedItems.length}）` : ''}</Button></Space></div>
    <ActionFeedback actions={actions} readonly={actions.pending && ['项目领用', '领用冲销'].includes(actions.pending.title) ? !can('inventory.manage') : !can('inventory.shared.manage')} />
    {error && <Alert type="error" showIcon title={error} description={page.items.length ? '当前保留上次成功读取的库存，本次筛选结果尚未更新。' : undefined} action={<Button onClick={() => void loadList().catch(() => undefined)}>重新读取</Button>} />}
    <Card styles={{ body: { padding: 16 } }}>
      <div className={styles.toolbar}>
        <div><Typography.Title level={5}>{appliedQuery || status !== 'all' ? '筛选结果' : '当前库存'} <Typography.Text type="secondary">{page.total} 项</Typography.Text></Typography.Title><Typography.Text type="secondary">点击物料名称查看资料与出入库流水。</Typography.Text></div>
        <div className={styles.filters}>
          <label className={styles.filterField}><span>库存状态</span><Select aria-label="库存状态" disabled={!can('inventory.shared.view')} value={status} options={Object.entries(statusLabels).map(([value, label]) => ({ value, label }))} onChange={(value) => applyFilters(appliedQuery, value)} /></label>
          <label className={styles.filterField} htmlFor="inventory-search"><span>物料搜索</span><Input id="inventory-search" prefix={<SearchOutlined />} placeholder="搜索品牌、名称、型号" value={query} onChange={(event) => {
            const next = event.target.value
            setQuery(next)
            if (!next.trim() && appliedQuery) applyFilters('')
          }} onPressEnter={() => applyFilters(query)} allowClear /></label>
          <Button onClick={() => applyFilters(query)}>查询</Button>
        </div>
      </div>
      {(appliedQuery || status !== 'all') && <div className={styles.filterTags} aria-label="当前库存筛选">
        <Typography.Text type="secondary">当前筛选</Typography.Text>
        {appliedQuery && <Tag closable onClose={(event) => { event.preventDefault(); setQuery(''); applyFilters('') }}>关键词：{appliedQuery}</Tag>}
        {status !== 'all' && <Tag closable onClose={(event) => { event.preventDefault(); applyFilters(appliedQuery, 'all') }}>状态：{statusLabels[status ?? 'all']}</Tag>}
        <Button type="link" size="small" onClick={clearFilters}>清除筛选</Button>
      </div>}
      {checkedItems.length > 0 && <div className={styles.filterTags}><Typography.Text>已选择 {checkedItems.length} 项物料，翻页与筛选后仍保留</Typography.Text><Button type="link" size="small" disabled={Boolean(actions.pending)} onClick={() => setCheckedItems([])}>清空选择</Button></div>}
      <Table<InventoryItemDto> size="small" rowKey="id" rowSelection={{ selectedRowKeys: checkedItems.map(item => item.id), preserveSelectedRowKeys: true, onChange: (_keys, rows) => setCheckedItems(rows), getCheckboxProps: item => ({ disabled: Boolean(actions.pending) || !allowed('issue') || isOutOfStock(item) }) }} loading={loading} dataSource={page.items} scroll={{ x: 720 }} locale={{ emptyText: <Empty description={error ? '库存读取失败，请重新读取' : appliedQuery || status !== 'all' ? '没有符合当前条件的物料' : '尚未建立库存，先登记物料和期初数量'}>{!error && (appliedQuery || status !== 'all' ? <Button onClick={clearFilters}>清除筛选</Button> : <Button type="primary" disabled={Boolean(actions.pending) || !allowed('create')} onClick={() => open('create')}>登记第一项库存</Button>)}</Empty> }} pagination={{ current: page.page, pageSize: page.page_size, total: page.total, showSizeChanger: true, pageSizeOptions: [20, 50, 100], showTotal: (total) => `共 ${total} 项`, onChange: (number, size) => void loadList(size !== page.page_size ? 1 : number, size).catch(() => undefined) }} columns={[
        { title: '物料', key: 'name', width: 280, render: (_, item) => <><Button className={styles.materialLink} type="link" onClick={() => openDetail(item)}>{item.name}</Button><div className={styles.secondary}>{[item.brand, item.model, item.specification].filter(Boolean).join(' · ') || '暂无品牌、型号和规格说明'}</div></> },
        { title: '可用数量', key: 'quantity', width: 140, align: 'right', render: (_, item) => <><strong className={styles.number}>{balanceText(item)}</strong>{isOutOfStock(item) && <div className={styles.secondary}>暂无库存</div>}</> },
        { title: '库存价值', key: 'value', width: 160, align: 'right', render: (_, item) => <><strong className={styles.number}>{formatMoney(item.inventory_value_cents)}</strong><div className={styles.secondary}>均价 {formatMoney(item.average_unit_cost_cents)} / {item.unit}</div></> },
        { title: '操作', key: 'actions', fixed: 'right', width: 160, render: (_, item) => <Space size={4}><Button type="link" disabled={Boolean(actions.pending) || !allowed('adjust')} onClick={() => open('adjust', item)}>调整</Button><Button type="link" disabled={Boolean(actions.pending) || isOutOfStock(item) || !allowed('issue')} onClick={() => open('issue', item)}>项目领用</Button></Space> },
      ]} />
    </Card>
    <Drawer title={selected?.name ?? '物料详情'} open={drawer} size={900} onClose={() => { setDrawer(false); context.current.detail++ }} extra={<Button disabled={detailLoading || Boolean(actions.pending) || !allowed('edit')} onClick={() => selected && open('edit', selected)}>编辑资料</Button>}>
      <Space orientation="vertical" style={{ width: '100%' }}>
        {detailError && <Alert type="warning" showIcon title={detailError} action={<Button onClick={() => selected && void loadDetail(selected, movements.page)}>重试</Button>} />}
        {selected && <><Space><ActivitySummary summary={selected.activity_summary} /><OperationHistory resourceType="inventory_item" resourceId={selected.id} /></Space>
          <div className={styles.detailSummary}>
            <div><span>现存数量</span><strong>{balanceText(selected)}</strong></div>
            <div><span>库存价值</span><strong>{formatMoney(selected.inventory_value_cents)}</strong></div>
            <div><span>平均单价</span><strong>{formatMoney(selected.average_unit_cost_cents)} <small>/ {selected.unit}</small></strong></div>
          </div>
          <div className={styles.detailActions}><Typography.Text type="secondary">出入库会同步更新数量和库存价值。</Typography.Text><Space><Button disabled={detailLoading || Boolean(actions.pending) || !allowed('adjust')} onClick={() => open('adjust', selected)}>调整库存</Button><Button type="primary" disabled={detailLoading || Boolean(actions.pending) || isOutOfStock(selected) || !allowed('issue')} onClick={() => open('issue', selected)}>领用到项目</Button></Space></div>
          <Typography.Title level={5}>物料资料</Typography.Title>
          <Descriptions size="small" column={{ xs: 1, sm: 2 }} items={[
            { key: 'brand', label: '品牌', children: selected.brand || '—' }, { key: 'model', label: '型号', children: selected.model || '—' },
            { key: 'specification', label: '规格', span: 'filled', children: selected.specification || '—' },
            { key: 'notes', label: '备注', span: 'filled', children: selected.notes || '—' },
          ]} />
        </>}
        <div className={styles.sectionHeading}><Typography.Title level={5}>出入库流水</Typography.Title><Typography.Text type="secondary">按原记录核对数量、金额与去向。错误登记可冲销，历史记录仍会保留。</Typography.Text></div>
        {movementError && <Alert type="warning" showIcon title={movementError} action={<Button onClick={() => selected && void loadDetail(selected, movements.page)}>重试</Button>} />}
        <Table<InventoryMovementDto> size="small" rowKey="id" dataSource={movements.items} loading={movementLoading} scroll={{ x: 790 }} locale={{ emptyText: movementError ? '流水读取失败，请重新读取' : '此物料暂无出入库流水' }} pagination={{ current: movements.page, pageSize: movements.page_size, total: movements.total, onChange: (number) => selected && void loadDetail(selected, number) }} columns={[
            { title: '操作记录', width: 210, render: (_, movement) => <Space orientation="vertical" size={0}><ActivitySummary summary={movement.activity_summary} /><OperationHistory resourceType="inventory_movement" resourceId={movement.id} /></Space> },
          { title: '日期', dataIndex: 'occurred_on', width: 110 }, { title: '类型', key: 'type', render: (_, item) => <Tag>{movementLabel(item)}</Tag> },
          { title: '数量变化', dataIndex: 'quantity_delta', align: 'right' }, { title: '金额变化', dataIndex: 'value_delta_cents', render: formatMoney, align: 'right' },
          { title: '项目 / 说明', key: 'reason', render: (_, item) => [item.project_code, item.reason].filter(Boolean).join(' · ') || '—' },
          { title: '操作', key: 'action', render: (_, item) => item.movement_type === 'adjustment' && item.source_type === 'inventory_adjustment' && item.adjustment_status === 'active' && item.adjustment_revision
            ? <Button type="link" danger disabled={Boolean(actions.pending) || !allowed('reverse-adjustment')} onClick={() => open('reverse-adjustment', selected ?? undefined, item)}>冲销调整</Button>
            : item.movement_type === 'project_issue' && item.source_type === 'inventory_issue' && item.issue_status === 'active' && item.issue_revision && item.project_code
              ? <Button type="link" danger disabled={Boolean(actions.pending) || !allowed('reverse-issue')} onClick={() => open('reverse-issue', selected ?? undefined, item)}>冲销领用</Button> : '—' },
        ]} />
      </Space>
    </Drawer>
    <FormModal title={dialog ? titles[dialog] : ''} form={form} open={dialog !== null} onClose={() => setDialog(null)} onSubmit={submit} busy={actions.busy} locked={Boolean(actions.pending) || (dialog === 'reverse-issue' && reverseLoading)} error={actions.error} width={dialog === 'issue' ? 860 : 660}>
      {(dialog === 'create' || dialog === 'edit') && <>
        <div className={styles.formGrid}><TextField name="name" label="物料名称" required /><TextField name="unit" label="计量单位" required /><TextField name="brand" label="品牌" /><TextField name="model" label="型号" /></div>
        <TextField name="specification" label="规格" />
        {dialog === 'create' && <section className={styles.formSection}><Typography.Title level={5}>期初库存</Typography.Title><p>登记当前已有的数量；没有库存时保留为 0。数量大于 0 时需填写成本单价。</p><div className={styles.formGrid}><TextField name="opening_quantity" label="期初数量" required /><TextField name="cost" label="期初成本单价（元）" /></div></section>}
        <TextField name="notes" label="备注" type="textarea" />
      </>}
      {dialog === 'adjust' && <><Alert type="info" title={`调整 ${targetItem?.name}，当前 ${targetItem?.quantity} ${targetItem?.unit}`} /><TextField name="quantity_delta" label="数量变化" required placeholder="增加填 2.000，减少填 -0.500" extra={`填写变化量，单位：${targetItem?.unit ?? '物料单位'}。最多保留三位小数。`} />{!textValue(adjustmentQuantity).startsWith('-') && <TextField name="cost" label="本次成本单价（元）" required extra="增加库存按本次成本入账；减少库存沿用当前平均成本。" />}<TextField name="occurred_on" label="发生日期" type="date" required /><TextField name="reason" label="调整原因" required type="textarea" /></>}
      {dialog === 'issue' && <>
        {optionsError && <Alert type="error" title={optionsError} showIcon action={<Button onClick={() => { void loadIssueProjects(); void loadIssueItems(); if (issueProject) void loadIssueWorkers(issueProject) }}>重新读取选项</Button>} />}
        <section className={styles.formSection}><Typography.Title level={5}>领用去向</Typography.Title><p>领用会减少库存，并计入所选项目的材料成本。请核对项目后再保存。</p>
          <div className={styles.formGrid}><Form.Item name="project_code" label="领用项目" rules={[{ required: true, message: '请选择领用项目' }]}><Select placeholder="请选择在建项目" showSearch optionFilterProp="label" options={projects.map((project) => ({ value: project.project_code, label: `${project.name} · ${project.project_code}` }))} /></Form.Item>
            <Form.Item name="worker_id" label="项目施工员" extra={can('dispatches.view') ? '可选，选择项目后可指定施工员。' : '无施工员列表查看权限，可不指定施工员完成领用。'}><Select allowClear disabled={!issueProject || !can('dispatches.view')} placeholder={issueProject ? '可不指定施工员' : '先选择领用项目'} options={workers.map((worker) => ({ value: worker.worker_id, label: `${worker.name} · ${worker.role}` }))} /></Form.Item></div>
          <TextField name="issued_on" label="领用日期" type="date" required />
        </section>
        <section className={styles.formSection}><Typography.Title level={5}>领用物料</Typography.Title><p>所有物料保存为同一张领用单，使用相同项目、日期和施工员；任一物料库存不足时，整单不会保存。</p>
          <Form.List name="lines">{(fields, { add, remove }) => <Space orientation="vertical" style={{ width: '100%' }}>{fields.map((field) => {
            const item = issueItems.find((entry) => entry.id === selectedIssueLines?.[field.name]?.inventory_item_id)
            return <div className={styles.issueRow} key={field.key}>
              <Form.Item name={[field.name, 'inventory_item_id']} label="库存物料" rules={[{ required: true, message: '请选择物料' }]}><Select showSearch placeholder="搜索并选择库存物料" filterOption={false} loading={optionsLoading} onSearch={(value) => void loadIssueItems(value)} options={issueOptions.map((entry) => ({ value: entry.id, label: `${entry.name} · ${entry.model || ''} · 库存 ${balanceText(entry)}` }))} /></Form.Item>
              <TextField name={[field.name, 'quantity']} label="领用数量" required placeholder="本次领用量" extra={item ? !can('inventory.shared.view') || item.quantity === null ? '可用数量无权限查看，提交时校验库存' : `可用 ${item.quantity} ${item.unit}` : '请先选择物料'} />
              <Button aria-label="移除领用物料" icon={<MinusCircleOutlined />} onClick={() => remove(field.name)} />
            </div>
          })}<Button block type="dashed" icon={<PlusOutlined />} onClick={() => add({ quantity: '' })}>添加领用物料</Button></Space>}</Form.List>
        </section>
        <TextField name="notes" label="领用说明" type="textarea" />
      </>}
      {dialog === 'reverse-adjustment' && <Alert type="warning" title={`冲销原记录 #${targetMovement?.source_id}，数量 ${targetMovement?.quantity_delta}`} />}
      {dialog === 'reverse-issue' && <Space orientation="vertical" style={{ width: '100%', marginBottom: 16 }}><Alert type="warning" showIcon title={`整张领用单 #${targetMovement?.source_id} 的全部材料将一起回退库存和项目成本`} description="请核对完整明细；不能只冲销当前查看的一项物料。" />{reverseError && <Alert type="error" title={reverseError} action={<Button onClick={() => targetMovement && void loadReverseIssue(targetMovement)}>重新读取整单</Button>} />}<Table<InventoryUsageDetail> size="small" rowKey="id" loading={reverseLoading} dataSource={reverseLines} pagination={false} scroll={{ y: 320 }} columns={[{ title: '物料', dataIndex: 'name' }, { title: '原领用数量', render: (_, line) => `${line.quantity} ${line.unit}` }, { title: '原领用金额', dataIndex: 'value_cents', render: formatMoney }]} /></Space>}
      {(dialog === 'reverse-adjustment' || dialog === 'reverse-issue') && <TextField name="reason" label="冲销原因" required type="textarea" />}
    </FormModal>
  </section>
}
