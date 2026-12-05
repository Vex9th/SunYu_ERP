import { useEffect, useState, useSyncExternalStore } from 'react'
import { Link, useParams } from 'react-router-dom'
import {
  Alert,
  Button,
  Descriptions,
  Empty,
  Form,
  Input,
  Select,
  Space,
  Table,
  Tabs,
  Tag,
  Typography,
} from 'antd'
import { ReloadOutlined } from '@ant-design/icons'
import type { ColumnsType } from 'antd/es/table'
import type { PagedResult } from '../../domain/contracts'
import type {
  PayrollDetail,
  PayrollEntry,
  PayrollFilter,
  PayrollPayment,
  PayrollSummary,
  PayrollWorker,
} from '../../domain/payroll'
import {
  formatHours,
  paymentMethodLabels,
  workTypeLabels,
} from '../../domain/payroll'
import { formatMoney } from '../../domain/formatters'
import { formatChineseDate, formatChineseDateTime } from '../../domain/dates'
import {
  payrollRepository,
  type PayrollRepository,
} from '../../repositories/payroll'
import { useAccess } from '../access/AccessProvider'
import { DataValue, ErrorNotice, PageHeader, Section } from '../shared'
import { OperationHistory } from '../activity/OperationHistory'
import { usePayrollQuery } from './usePayrollQuery'
import { PaymentDrawer, type PayrollEditor } from './PaymentDrawer'
import styles from '../Workspace.module.css'

export interface PayrollPageProps {
  repository?: PayrollRepository
}
const pagination = (
  data: PagedResult<unknown> | null,
  page: number,
  size: number,
  change: (page: number, size: number) => void,
) => ({
  current: page,
  pageSize: size,
  total: data?.total ?? 0,
  showSizeChanger: true,
  pageSizeOptions: [10, 20, 50, 100],
  showTotal: (total: number) => `共 ${total} 条`,
  onChange: change,
})
export default function PayrollPage({
  repository = payrollRepository,
}: PayrollPageProps) {
  const { workerId } = useParams<{ workerId: string }>()
  const { can, namespace, accessRevision } = useAccess()
  if (!can('payroll.view'))
    return (
      <Alert
        type="warning"
        showIcon
        title="无权查看工资台账"
        description="请联系主账号配置工资查看权限。"
      />
    )
  const id = workerId === undefined ? null : Number(workerId)
  if (id !== null && (!Number.isSafeInteger(id) || id <= 0))
    return <Alert type="error" showIcon title="工人编号无效" />
  return (
    <PayrollWorkspace
      key={`${namespace}:${accessRevision}:${id ?? 'list'}`}
      workerId={id}
      repository={repository}
    />
  )
}
function PayrollWorkspace({
  workerId,
  repository,
}: {
  workerId: number | null
  repository: PayrollRepository
}) {
  const [filters, setFilters] = useState<PayrollFilter & { query?: string }>({})
  const [filterError, setFilterError] = useState<string | null>(null)
  const [version, setVersion] = useState(0)
  const filterKey = JSON.stringify(filters)
  const [form] = Form.useForm()
  const [projects, setProjects] = useState<PayrollDetail['projects']>([])
  return (
    <div className={styles.stack}>
      {workerId === null && (
        <PageHeader
          title="人员工资"
          description="按工人核对各项目上工工资、期初累计已付和后续付款。"
          extra={
            <Button
              icon={<ReloadOutlined />}
              onClick={() => setVersion((value) => value + 1)}
            >
              刷新
            </Button>
          }
        />
      )}
      {workerId !== null && <Link to="/payroll">返回人员工资</Link>}
      <Section
        title="统计范围"
        description="日期按上工日期筛选；付款记录显示该范围内的账务分配金额。"
      >
        <Form
          form={form}
          layout="inline"
          onFinish={(values: {
            query?: string
            project_code?: string
            from?: string
            to?: string
          }) => {
            if (values.from && values.to && values.from > values.to) {
              setFilterError('开始日期不能晚于结束日期')
              return
            }
            setFilterError(null)
            setFilters(
              Object.fromEntries(
                Object.entries(values)
                  .filter(([, value]) => value?.trim())
                  .map(([key, value]) => [key, value!.trim()]),
              ),
            )
          }}
          style={{ gap: 12 }}
        >
          {workerId === null && (
            <Form.Item name="query">
              <Input
                aria-label="工人姓名"
                placeholder="搜索工人姓名"
                allowClear
              />
            </Form.Item>
          )}
          <Form.Item name="project_code">
            {workerId === null ? (
              <Input
                aria-label="项目编号"
                placeholder="全部项目（输入编号筛选）"
                allowClear
              />
            ) : (
              <Select
                aria-label="项目编号"
                placeholder="全部项目"
                allowClear
                showSearch
                optionFilterProp="label"
                style={{ minWidth: 220 }}
                options={projects.map((project) => ({
                  value: project.project_code,
                  label: `${project.project_name}（${project.project_code}）`,
                }))}
              />
            )}
          </Form.Item>
          <Form.Item name="from" label="上工起日">
            <Input type="date" aria-label="上工起日" />
          </Form.Item>
          <Form.Item name="to" label="上工止日">
            <Input type="date" aria-label="上工止日" />
          </Form.Item>
          <Form.Item>
            <Space>
              <Button htmlType="submit" type="primary">
                查询
              </Button>
              <Button
                onClick={() => {
                  form.resetFields()
                  setFilters({})
                  setFilterError(null)
                }}
              >
                重置
              </Button>
            </Space>
          </Form.Item>
        </Form>
        <ErrorNotice error={filterError} />
      </Section>
      {workerId === null ? (
        <WorkerList
          key={filterKey}
          repository={repository}
          filters={filters}
          version={version}
        />
      ) : (
        <WorkerDetail
          key={filterKey}
          workerId={workerId}
          repository={repository}
          filters={filters}
          onProjects={setProjects}
        />
      )}
    </div>
  )
}
function WorkerList({
  repository,
  filters,
  version,
}: {
  repository: PayrollRepository
  filters: PayrollFilter & { query?: string }
  version: number
}) {
  const [page, setPage] = useState(1),
    [size, setSize] = useState(10)
  const query = usePayrollQuery(
    JSON.stringify([filters, page, size, version]),
    (signal) =>
      repository.workers({ ...filters, page, page_size: size }, signal),
  )
  const columns: ColumnsType<PayrollWorker> = [
    {
      title: '工人',
      key: 'worker',
      fixed: 'left',
      width: 150,
      render: (_, row) => (
        <Space orientation="vertical" size={4}>
          <Link to={`/payroll/workers/${row.worker_id}`}>
            {row.worker_name}
          </Link>
          {row.worker_status !== 'active' && <Tag>已停用</Tag>}
        </Space>
      ),
    },
    {
      title: '应付工资',
      key: 'earned',
      align: 'right',
      render: (_, row) => formatMoney(row.summary.earned_cents),
    },
    {
      title: '累计已付',
      key: 'paid',
      align: 'right',
      render: (_, row) =>
        row.initialized ? (
          formatMoney(row.summary.paid_cents)
        ) : (
          <Tag color="gold">历史已付待补录</Tag>
        ),
    },
    {
      title: '未付余额',
      key: 'unpaid',
      align: 'right',
      render: (_, row) =>
        row.initialized ? formatMoney(row.summary.unpaid_cents) : '待核对',
    },
    {
      title: '多付余额',
      key: 'credit',
      align: 'right',
      render: (_, row) =>
        row.initialized ? formatMoney(row.summary.credit_cents) : '待核对',
    },
    {
      title: '日薪工日',
      key: 'days',
      align: 'right',
      render: (_, row) => `${row.summary.day_milli / 1000} 天`,
    },
    {
      title: '出勤日期',
      key: 'attendance',
      align: 'right',
      render: (_, row) => `${row.summary.attendance_days} 天`,
    },
    {
      title: '出差 / 夜班',
      key: 'special',
      align: 'right',
      render: (_, row) =>
        `${row.summary.business_trip_days} / ${row.summary.night_shift_days} 天`,
    },
    {
      title: '计时工时',
      key: 'hours',
      align: 'right',
      render: (_, row) => `${formatHours(row.summary.work_minutes)} 小时`,
    },
  ]
  return (
    <Section
      title="工人工资汇总"
      description="日薪工日按计薪份额累计；出勤日期跨项目去重；计时工时单独统计。"
    >
      <ErrorNotice error={query.error} retry={query.reload} />
      <Table
        rowKey="worker_id"
        size="small"
        loading={query.loading}
        columns={columns}
        dataSource={query.data?.items ?? []}
        locale={{ emptyText: <Empty description="当前范围没有工资记录" /> }}
        scroll={{ x: 1140 }}
        pagination={pagination(query.data, page, size, (next, pageSize) => {
          setPage(pageSize !== size ? 1 : next)
          setSize(pageSize)
        })}
      />
    </Section>
  )
}
function Summary({
  summary,
  initialized,
}: {
  summary: PayrollSummary
  initialized: boolean
}) {
  return (
    <Space orientation="vertical" size={18} style={{ width: '100%' }}>
      <div className={styles.metrics}>
        <DataValue label="应付工资" value={formatMoney(summary.earned_cents)} />
        <DataValue
          label="累计已付"
          value={initialized ? formatMoney(summary.paid_cents) : '待补录'}
        />
        <DataValue
          label="未付余额"
          value={initialized ? formatMoney(summary.unpaid_cents) : '待核对'}
        />
        <DataValue
          label="多付余额"
          value={initialized ? formatMoney(summary.credit_cents) : '待核对'}
        />
      </div>
      <Descriptions
        bordered
        size="small"
        column={{ xs: 1, sm: 2, lg: 3 }}
        items={[
          {
            key: 'regular',
            label: '普通工资',
            children: formatMoney(summary.regular_wage_cents),
          },
          {
            key: 'trip',
            label: '出差工资',
            children: formatMoney(summary.business_trip_wage_cents),
          },
          {
            key: 'night',
            label: '夜班工资',
            children: formatMoney(summary.night_shift_wage_cents),
          },
          {
            key: 'days',
            label: '日薪工日',
            children: `${summary.day_milli / 1000} 天`,
          },
          {
            key: 'attendance',
            label: '出勤日期（跨项目去重）',
            children: `${summary.attendance_days} 天`,
          },
          {
            key: 'hours',
            label: '计时工时',
            children: `${formatHours(summary.work_minutes)} 小时`,
          },
          {
            key: 'tripDays',
            label: '出差日期',
            children: `${summary.business_trip_days} 天`,
          },
          {
            key: 'nightDays',
            label: '夜班日期',
            children: `${summary.night_shift_days} 天`,
          },
        ]}
      />
    </Space>
  )
}
function WorkerDetail({
  workerId,
  repository,
  filters,
  onProjects,
}: {
  workerId: number
  repository: PayrollRepository
  filters: PayrollFilter
  onProjects: (projects: PayrollDetail['projects']) => void
}) {
  const { can } = useAccess()
  const [version, setVersion] = useState(0)
  const query = usePayrollQuery(
    JSON.stringify([workerId, filters, version]),
    (signal) => repository.detail(workerId, filters, signal),
  )
  const [editor, setEditor] = useState<PayrollEditor | null>(null)
  useSyncExternalStore(repository.subscribe, repository.getSnapshot)
  const pending = repository.pending(workerId)
  const detail = query.data
  useEffect(() => {
    if (detail) onProjects(detail.projects)
  }, [detail, onProjects])
  const fullScope = Object.keys(filters).length === 0
  const canOpen =
    can('payroll.initialize') &&
    Boolean(detail?.can_initialize) &&
    fullScope &&
    !detail?.scope_limited
  const canPay =
    can('payroll.pay') &&
    Boolean(detail?.initialized) &&
    !detail?.summary.credit_cents
  const canRestore =
    pending &&
    can(
      pending.kind === 'opening'
        ? 'payroll.initialize'
        : pending.kind === 'payment'
          ? 'payroll.pay'
          : 'payroll.reverse',
    )
  const saved = () => {
    setEditor(null)
    setVersion((value) => value + 1)
  }
  return (
    <>
      <ErrorNotice error={query.error} retry={query.reload} />
      {detail && (
        <>
          <PageHeader
            title={`${detail.worker.name} · 工资台账`}
            description={
              detail.scope_limited
                ? '仅显示当前账号有权查看的项目工资。'
                : '汇总当前统计范围内的上工工资与结算分配。'
            }
            extra={
              <>
                <Button
                  icon={<ReloadOutlined />}
                  onClick={() => setVersion((value) => value + 1)}
                  loading={query.loading}
                >
                  刷新
                </Button>
                {!detail.initialized && (
                  <Button
                    disabled={!canOpen || Boolean(pending)}
                    onClick={() => setEditor({ kind: 'opening' })}
                  >
                    补录期初已付
                  </Button>
                )}
                <Button
                  type="primary"
                  disabled={!canPay || Boolean(pending)}
                  onClick={() => setEditor({ kind: 'payment' })}
                >
                  登记付款
                </Button>
              </>
            }
          />
          {!detail.initialized && (
            <Alert
              showIcon
              type="warning"
              title="历史已付待补录"
              description={
                canOpen
                  ? '请先按纸质记录补录截至某日的累计已付；确无历史付款时可填 0 元启用。'
                  : '需要覆盖该工人全部相关项目的期初补录权限，并清除项目和日期筛选后补录。当前应付尚不能视为实际欠款。'
              }
            />
          )}
          {detail.summary.credit_cents > 0 && detail.initialized && (
            <Alert
              showIcon
              type="warning"
              title="存在多付余额，请先核对"
              description="历史上工更正或作废不会抹去付款事实。请核对付款与上工记录，处理多付余额后再登记付款。"
            />
          )}
          {canRestore && (
            <Alert
              showIcon
              type="warning"
              title="有一笔工资请求尚未确认"
              description="原始内容和请求标识已保留，请先恢复原请求。"
              action={
                <Button
                  loading={pending.busy}
                  onClick={() =>
                    setEditor(
                      pending.kind === 'void'
                        ? {
                            kind: 'void',
                            paymentId: pending.paymentId,
                            revision: pending.payload.expected_revision,
                          }
                        : { kind: pending.kind },
                    )
                  }
                >
                  恢复原请求
                </Button>
              }
            />
          )}
          <Section>
            <Tabs
              defaultActiveKey="summary"
              items={[
                {
                  key: 'summary',
                  label: '工资汇总',
                  children: (
                    <Summary
                      summary={detail.summary}
                      initialized={detail.initialized}
                    />
                  ),
                },
                {
                  key: 'entries',
                  label: '上工记录',
                  children: (
                    <Entries
                      repository={repository}
                      workerId={workerId}
                      filters={filters}
                      version={version}
                      initialized={detail.initialized}
                    />
                  ),
                },
                {
                  key: 'payments',
                  label: '付款记录',
                  children: (
                    <Payments
                      repository={repository}
                      workerId={workerId}
                      filters={filters}
                      version={version}
                      onVoid={(row) =>
                        setEditor({
                          kind: 'void',
                          paymentId: row.id,
                          revision: row.revision,
                        })
                      }
                      canReverse={can('payroll.reverse') && !pending}
                    />
                  ),
                },
              ]}
            />
          </Section>
          {editor && (
            <PaymentDrawer
              key={`${workerId}:${editor.kind}:${editor.kind === 'void' ? editor.paymentId : ''}`}
              editor={editor}
              detail={detail}
              filters={filters}
              repository={repository}
              onClose={() => setEditor(null)}
              onSaved={saved}
            />
          )}
        </>
      )}
      {query.loading && !detail && (
        <Table
          loading
          columns={[]}
          dataSource={[]}
          pagination={false}
          locale={{ emptyText: '正在读取工资台账' }}
        />
      )}
    </>
  )
}
function Entries({
  repository,
  workerId,
  filters,
  version,
  initialized,
}: {
  repository: PayrollRepository
  workerId: number
  filters: PayrollFilter
  version: number
  initialized: boolean
}) {
  const [page, setPage] = useState(1),
    [size, setSize] = useState(10)
  const query = usePayrollQuery(
    JSON.stringify([workerId, filters, page, size, version]),
    (signal) =>
      repository.entries(
        workerId,
        { ...filters, page, page_size: size },
        signal,
      ),
  )
  const columns: ColumnsType<PayrollEntry> = [
    {
      title: '上工日期',
      dataIndex: 'work_date',
      width: 120,
      render: formatChineseDate,
    },
    {
      title: '项目',
      key: 'project',
      width: 180,
      render: (_, row) => (
        <Space orientation="vertical" size={0}>
          <Typography.Text>{row.project_name}</Typography.Text>
          <Typography.Text type="secondary">{row.project_code}</Typography.Text>
        </Space>
      ),
    },
    {
      title: '类型',
      dataIndex: 'work_type',
      render: (value: PayrollEntry['work_type']) =>
        workTypeLabels[value] ?? value,
    },
    {
      title: '数量',
      key: 'quantity',
      render: (_, row) =>
        row.pay_basis === 'hourly'
          ? `${formatHours(row.work_minutes ?? 0)} 小时`
          : `${Number(row.day_fraction ?? 0)} 天`,
    },
    {
      title: '单价',
      key: 'rate',
      align: 'right',
      render: (_, row) =>
        `${formatMoney(row.rate_cents)} / ${row.pay_basis === 'hourly' ? '时' : '天'}`,
    },
    {
      title: '应付',
      key: 'earned',
      align: 'right',
      render: (_, row) =>
        formatMoney(
          row.status === 'active' && row.attendance_status === 'present'
            ? row.cost_cents
            : 0,
        ),
    },
    {
      title: '已付分配',
      dataIndex: 'paid_cents',
      align: 'right',
      render: (value: number) => (initialized ? formatMoney(value) : '待补录'),
    },
    {
      title: '余额',
      dataIndex: 'balance_cents',
      align: 'right',
      render: (value: number) =>
        initialized ? (
          <Typography.Text type={value < 0 ? 'warning' : undefined}>
            {value < 0 ? `多付 ${formatMoney(-value)}` : formatMoney(value)}
          </Typography.Text>
        ) : (
          '待核对'
        ),
    },
    {
      title: '记录状态',
      key: 'status',
      render: (_, row) =>
        row.status === 'voided' ? (
          <Tag color="default">已作废</Tag>
        ) : row.attendance_status === 'present' ? (
          <Tag color="green">到场</Tag>
        ) : (
          <Tag>{row.attendance_status === 'leave' ? '请假' : '缺勤'}</Tag>
        ),
    },
  ]
  return (
    <>
      <ErrorNotice error={query.error} retry={query.reload} />
      <Table
        rowKey="id"
        size="small"
        columns={columns}
        dataSource={query.data?.items ?? []}
        loading={query.loading}
        scroll={{ x: 1150 }}
        locale={{ emptyText: <Empty description="当前范围没有上工记录" /> }}
        pagination={pagination(query.data, page, size, (next, pageSize) => {
          setPage(pageSize !== size ? 1 : next)
          setSize(pageSize)
        })}
      />
    </>
  )
}
function Payments({
  repository,
  workerId,
  filters,
  version,
  onVoid,
  canReverse,
}: {
  repository: PayrollRepository
  workerId: number
  filters: PayrollFilter
  version: number
  onVoid: (row: PayrollPayment) => void
  canReverse: boolean
}) {
  const [page, setPage] = useState(1),
    [size, setSize] = useState(10)
  const query = usePayrollQuery(
    JSON.stringify([workerId, filters, page, size, version]),
    (signal) =>
      repository.payments(
        workerId,
        { ...filters, page, page_size: size },
        signal,
      ),
  )
  const columns: ColumnsType<PayrollPayment> = [
    {
      title: '类型 / 日期',
      key: 'date',
      width: 180,
      render: (_, row) => (
        <Space orientation="vertical" size={3}>
          <Tag color={row.kind === 'opening' ? 'gold' : 'blue'}>
            {row.kind === 'opening' ? '期初累计已付' : '工资付款'}
          </Tag>
          <span>
            {row.kind === 'opening'
              ? `截至 ${formatChineseDate(row.cutoff_on ?? '')}`
              : formatChineseDate(row.paid_on ?? '')}
          </span>
        </Space>
      ),
    },
    {
      title: '金额',
      key: 'amount',
      align: 'right',
      render: (_, row) => (
        <Space orientation="vertical" size={3}>
          <strong>{formatMoney(row.amount_cents)}</strong>
          {row.partially_visible && (
            <Typography.Text type="secondary">当前范围金额</Typography.Text>
          )}
        </Space>
      ),
    },
    {
      title: '方式',
      key: 'method',
      render: (_, row) =>
        row.kind === 'opening'
          ? '期初账务分配'
          : row.payment_method
            ? paymentMethodLabels[row.payment_method]
            : '—',
    },
    {
      title: '系统登记',
      key: 'actor',
      render: (_, row) => (
        <Space orientation="vertical" size={3}>
          <span>{row.actor_name ?? '历史记录，未记录操作人'}</span>
          <Typography.Text type="secondary">
            {formatChineseDateTime(row.created_at)}
          </Typography.Text>
        </Space>
      ),
    },
    {
      title: '状态 / 备注',
      key: 'status',
      render: (_, row) => (
        <Space orientation="vertical" size={3}>
          <Tag color={row.status === 'active' ? 'green' : 'default'}>
            {row.status === 'active' ? '有效' : '已冲销'}
          </Tag>
          {!row.partially_visible && (
            <Typography.Text>
              {row.void_reason ?? row.notes ?? '—'}
            </Typography.Text>
          )}
        </Space>
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 160,
      render: (_, row) =>
        !row.partially_visible && (
          <Space wrap>
            {canReverse && row.status === 'active' && (
              <Button
                type="link"
                danger
                size="small"
                onClick={() => onVoid(row)}
              >
                冲销
              </Button>
            )}
            <OperationHistory
              resourceType="payroll_payment"
              resourceId={row.id}
            />
          </Space>
        ),
    },
  ]
  return (
    <>
      <Typography.Paragraph type="secondary">
        期初记录仅将纸质累计已付分配到上工记录，未补造历史付款日期或经手人。展开记录查看项目及上工日期分配。
      </Typography.Paragraph>
      <ErrorNotice error={query.error} retry={query.reload} />
      <Table
        rowKey="id"
        size="small"
        columns={columns}
        dataSource={query.data?.items ?? []}
        loading={query.loading}
        scroll={{ x: 1050 }}
        expandable={{
          expandedRowRender: (row) => (
            <Table
              rowKey="entry_id"
              size="small"
              pagination={false}
              dataSource={row.allocations}
              columns={[
                { title: '项目', dataIndex: 'project_name' },
                { title: '项目编号', dataIndex: 'project_code' },
                {
                  title: '上工日期',
                  dataIndex: 'work_date',
                  render: formatChineseDate,
                },
                {
                  title: '分配金额',
                  dataIndex: 'amount_cents',
                  align: 'right',
                  render: formatMoney,
                },
              ]}
              locale={{
                emptyText:
                  row.kind === 'opening' ? '零元期初，无需分配' : '无分配记录',
              }}
            />
          ),
        }}
        locale={{ emptyText: <Empty description="当前范围没有付款记录" /> }}
        pagination={pagination(query.data, page, size, (next, pageSize) => {
          setPage(pageSize !== size ? 1 : next)
          setSize(pageSize)
        })}
      />
    </>
  )
}
