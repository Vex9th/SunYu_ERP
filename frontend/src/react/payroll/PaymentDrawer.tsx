import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  Alert,
  Button,
  Drawer,
  Form,
  Input,
  InputNumber,
  Modal,
  Select,
  Space,
  Table,
  Typography,
} from 'antd'
import type { ColumnsType } from 'antd/es/table'
import { ApiError } from '../../api'
import type {
  PaymentFields,
  PayrollCandidate,
  PayrollDetail,
  PayrollFilter,
} from '../../domain/payroll'
import {
  buildPaymentInput,
  paymentAllocationTotal,
  paymentMethodLabels,
} from '../../domain/payroll'
import { centsToYuan, formatMoney, yuanToCents } from '../../domain/formatters'
import { formatChineseDate, localISODate } from '../../domain/dates'
import type { PayrollRepository } from '../../repositories/payroll'
import { errorText, ErrorNotice } from '../shared'

export type PayrollEditor =
  | { kind: 'opening' | 'payment' }
  | { kind: 'void'; paymentId: number; revision: number }
interface Fields extends PaymentFields {
  cutoff_on: string
  reason: string
}
export function PaymentDrawer({
  editor,
  detail,
  filters,
  repository,
  onClose,
  onSaved,
}: {
  editor: PayrollEditor
  detail: PayrollDetail
  filters: PayrollFilter
  repository: PayrollRepository
  onClose: () => void
  onSaved: () => void
}) {
  useSyncExternalStore(repository.subscribe, repository.getSnapshot)
  const pending = repository.pending(detail.worker.id)
  const [form] = Form.useForm<Fields>()
  const [modal, modalHolder] = Modal.useModal()
  const [dirty, setDirty] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [previewBusy, setPreviewBusy] = useState(false)
  const [previewed, setPreviewed] = useState(false)
  const [available, setAvailable] = useState<number | null>(null)
  const [rows, setRows] = useState<PayrollCandidate[]>([])
  const controller = useRef<AbortController | null>(null)
  const busy = Boolean(pending?.busy) || previewBusy
  const locked = Boolean(pending)
  const hidePendingDetails = locked && detail.scope_limited
  useEffect(() => () => controller.current?.abort(), [])
  useEffect(() => {
    if (!dirty || locked) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty, locked])
  const initial: Partial<Fields> = {
    paid_on: localISODate(),
    cutoff_on: localISODate(),
    amount: editor.kind === 'opening' ? '0.00' : '',
    payment_method: 'bank_transfer',
    notes: '',
  }
  if (pending?.kind === 'payment')
    Object.assign(initial, {
      ...pending.payload,
      amount: centsToYuan(pending.payload.amount_cents),
      notes: pending.payload.notes ?? '',
    })
  if (pending?.kind === 'opening')
    Object.assign(initial, {
      cutoff_on: pending.payload.cutoff_on,
      amount: centsToYuan(pending.payload.amount_cents),
      notes: pending.payload.notes ?? '',
    })
  if (pending?.kind === 'void') initial.reason = pending.payload.reason
  function close() {
    if (busy) return
    if (dirty && !locked)
      modal.confirm({
        title: '放弃未保存的工资草稿？',
        content: '已输入的内容尚未保存，关闭后需要重新填写。',
        okText: '放弃草稿',
        cancelText: '继续编辑',
        onOk: onClose,
      })
    else onClose()
  }
  async function preview() {
    setError(null)
    try {
      const fields = await form.validateFields(['paid_on', 'amount'])
      const amount = yuanToCents(fields.amount)
      if (amount <= 0) throw new Error('付款金额必须大于零')
      const cutoff = detail.opening_payment?.cutoff_on
      if (cutoff && fields.paid_on <= cutoff)
        throw new Error('付款日期必须晚于期初截止日')
      controller.current?.abort()
      const current = new AbortController()
      controller.current = current
      setPreviewBusy(true)
      setPreviewed(false)
      try {
        const result = await repository.preview(
          detail.worker.id,
          {
            amount_cents: amount,
            from_date: filters.from ?? null,
            to_date: filters.to ?? null,
            project_code: filters.project_code ?? null,
          },
          current.signal,
        )
        if (current.signal.aborted) return
        setRows(result.allocations)
        setAvailable(result.available_cents)
        setPreviewed(true)
      } finally {
        if (!current.signal.aborted) setPreviewBusy(false)
      }
    } catch (cause) {
      if (cause instanceof Error && !controller.current?.signal.aborted)
        setError(errorText(cause))
    }
  }
  async function submit(values: Fields) {
    setError(null)
    try {
      if (pending) {
        await repository.retry(detail.worker.id)
        onSaved()
        return
      }
      if (editor.kind === 'opening') {
        await repository.opening(detail.worker.id, {
          cutoff_on: values.cutoff_on,
          amount_cents: yuanToCents(values.amount),
          notes: values.notes?.trim() || null,
        })
      } else if (editor.kind === 'void') {
        await repository.voidPayment(detail.worker.id, editor.paymentId, {
          expected_revision: editor.revision,
          reason: values.reason.trim(),
        })
      } else {
        if (!previewed) throw new Error('请先预览本次付款分配')
        await repository.pay(
          detail.worker.id,
          buildPaymentInput(
            values,
            rows,
            detail.opening_payment?.cutoff_on ?? null,
          ),
        )
      }
      onSaved()
    } catch (cause) {
      if (!repository.pending(detail.worker.id)) setError(errorText(cause))
      if (
        cause instanceof ApiError &&
        cause.status === 409 &&
        editor.kind === 'payment'
      ) {
        setPreviewed(false)
        setRows([])
      }
    }
  }
  let total: number | null = null
  try {
    total = paymentAllocationTotal(rows)
  } catch {
    /* 具体校验原因在确认付款时展示。 */
  }
  const columns: ColumnsType<PayrollCandidate> = [
    {
      title: '上工日期',
      dataIndex: 'work_date',
      width: 110,
      render: formatChineseDate,
    },
    {
      title: '项目',
      key: 'project',
      render: (_, row) => (
        <Space orientation="vertical" size={0}>
          <span>{row.project_name}</span>
          <Typography.Text type="secondary">{row.project_code}</Typography.Text>
        </Space>
      ),
    },
    {
      title: '未付余额',
      dataIndex: 'unpaid_cents',
      align: 'right',
      render: formatMoney,
    },
    {
      title: '本次分配（元）',
      key: 'allocation',
      width: 180,
      render: (_, row) => (
        <InputNumber
          aria-label={`上工记录 ${row.entry_id} 分配金额`}
          stringMode
          min="0"
          precision={2}
          value={centsToYuan(row.amount_cents)}
          disabled={busy || locked}
          onChange={(value) => {
            setDirty(true)
            setError(null)
            try {
              const cents = yuanToCents(String(value ?? '0'))
              setRows((previous) =>
                previous.map((item) =>
                  item.entry_id === row.entry_id
                    ? { ...item, amount_cents: cents }
                    : item,
                ),
              )
            } catch (cause) {
              setError(errorText(cause))
            }
          }}
          style={{ width: '100%' }}
        />
      ),
    },
  ]
  const title =
    editor.kind === 'opening'
      ? '补录期初累计已付'
      : editor.kind === 'void'
        ? '冲销工资记录'
        : '登记工资付款'
  return (
    <Drawer
      open
      title={`${detail.worker.name} · ${title}`}
      size={800}
      onClose={close}
      closable={!busy}
      mask={{ closable: !busy }}
      keyboard={!busy}
      footer={
        <Space wrap>
          <Button disabled={busy} onClick={close}>
            关闭
          </Button>
          <Button
            type="primary"
            danger={editor.kind === 'void'}
            loading={busy}
            disabled={editor.kind === 'payment' && !previewed && !pending}
            onClick={() =>
              pending ? void submit(form.getFieldsValue()) : form.submit()
            }
          >
            {locked
              ? '原样重试'
              : editor.kind === 'opening'
                ? '保存期初'
                : editor.kind === 'void'
                  ? '确认冲销'
                  : '确认付款'}
          </Button>
        </Space>
      }
    >
      {modalHolder}
      <Space orientation="vertical" size={16} style={{ width: '100%' }}>
        {pending && !pending.busy && (
          <Alert
            type="warning"
            showIcon
            title="上次提交结果尚未确认"
            description="已冻结原始内容并保留同一请求标识。请原样重试确认结果，关闭抽屉后仍可从此工人的工资台账恢复。"
          />
        )}
        <ErrorNotice error={pending?.error ?? error} />
        {editor.kind === 'opening' && (
          <Alert
            type="info"
            showIcon
            title="按纸质记录补录累计已付"
            description="输入截止日与截至该日的累计已付金额。系统从较早的有效上工记录开始分配，仅表示期初账务归属；不补造历史付款日期或经手人。零元可启用后续付款。"
          />
        )}
        {editor.kind === 'payment' && (
          <Alert
            type="info"
            showIcon
            title="先预览分配，再确认付款"
            description={`本次仅登记 ${detail.worker.name} 的付款，可跨项目或分次支付。默认先结算较早的上工记录，可调整各记录分配；付款日期须晚于期初截止日${detail.opening_payment?.cutoff_on ? ` ${formatChineseDate(detail.opening_payment.cutoff_on)}` : ''}。`}
          />
        )}
        {editor.kind === 'void' && (
          <Alert
            type="warning"
            showIcon
            title="冲销将释放该记录的结算分配"
            description="原始记录与冲销原因会保留。期初存在有效后续付款时，必须先冲销后续付款才能更正期初。"
          />
        )}
        {hidePendingDetails && (
          <Alert
            type="info"
            showIcon
            title="当前仅可见部分项目，已隐藏原请求明细"
            description="可使用原样重试确认原请求结果；服务端会重新核对当前权限。"
          />
        )}
        {!hidePendingDetails && (
          <Form
            form={form}
            initialValues={initial}
            layout="vertical"
            disabled={busy || locked}
            onFinish={(values) => void submit(values)}
            onValuesChange={(changed) => {
              setDirty(true)
              setError(null)
              if ('amount' in changed) {
                setPreviewed(false)
                setRows([])
                setAvailable(null)
              }
            }}
            scrollToFirstError={{ focus: true }}
          >
            {editor.kind === 'void' ? (
              <Form.Item
                label="冲销原因"
                name="reason"
                rules={[
                  {
                    required: true,
                    whitespace: true,
                    message: '请填写冲销原因',
                  },
                ]}
              >
                <Input.TextArea maxLength={2000} rows={4} />
              </Form.Item>
            ) : (
              <>
                {editor.kind === 'opening' ? (
                  <Form.Item
                    label="期初截止日"
                    name="cutoff_on"
                    rules={[{ required: true, message: '请选择期初截止日' }]}
                  >
                    <Input type="date" />
                  </Form.Item>
                ) : (
                  <Form.Item
                    label="付款日期"
                    name="paid_on"
                    rules={[{ required: true, message: '请选择付款日期' }]}
                  >
                    <Input type="date" />
                  </Form.Item>
                )}
                <Form.Item
                  label={
                    editor.kind === 'opening'
                      ? '累计已付金额（元）'
                      : '付款金额（元）'
                  }
                  name="amount"
                  rules={[
                    { required: true, message: '请填写金额' },
                    {
                      validator: (_, value) => {
                        try {
                          yuanToCents(String(value ?? ''))
                          return Promise.resolve()
                        } catch (cause) {
                          return Promise.reject(cause)
                        }
                      },
                    },
                  ]}
                >
                  <Input inputMode="decimal" placeholder="0.00" />
                </Form.Item>
                {editor.kind === 'payment' && (
                  <Form.Item
                    label="付款方式"
                    name="payment_method"
                    rules={[{ required: true, message: '请选择付款方式' }]}
                  >
                    <Select
                      options={Object.entries(paymentMethodLabels).map(
                        ([value, label]) => ({ value, label }),
                      )}
                    />
                  </Form.Item>
                )}
                <Form.Item label="备注" name="notes">
                  <Input.TextArea rows={3} maxLength={2000} />
                </Form.Item>
                {editor.kind === 'payment' && !locked && (
                  <Button loading={previewBusy} onClick={() => void preview()}>
                    预览分配
                  </Button>
                )}
              </>
            )}
          </Form>
        )}
        {editor.kind === 'payment' && previewed && !hidePendingDetails && (
          <>
            <Space wrap>
              <Typography.Text>
                当前范围可付 {formatMoney(available)}
              </Typography.Text>
              <Typography.Text strong>
                分配合计{' '}
                {total === null ? '请检查分配金额' : formatMoney(total)}
              </Typography.Text>
            </Space>
            <Table
              rowKey="entry_id"
              size="small"
              columns={columns}
              dataSource={rows}
              pagination={{
                defaultPageSize: 10,
                showSizeChanger: true,
                showTotal: (count) => `共 ${count} 条上工记录`,
              }}
              scroll={{ x: 650 }}
            />
          </>
        )}
        <Typography.Text type="secondary">
          系统会记录当前账号为登记人。确认时重新校验权限、上工版本与余额。
        </Typography.Text>
      </Space>
    </Drawer>
  )
}
