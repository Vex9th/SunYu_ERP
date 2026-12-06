import { Button, Tag, Typography } from 'antd'
import type { PurchaseOrderInvoiceStatus, PurchaseOrderPaymentStatus } from '../../domain/operations-api'
import type { PurchaseOrderRecordDto } from '../../domain/procurement-extensions'
import { formatMoney } from '../../domain/formatters'
import styles from './ProcurementWorkspace.module.css'

export const paymentStatusOptions: Array<{ value: PurchaseOrderPaymentStatus; label: string }> = [
  { value: 'unpaid', label: '未付款' }, { value: 'partial', label: '部分付款' }, { value: 'paid', label: '全部付款' },
  { value: 'draft', label: '草稿待确认' }, { value: 'cancelled', label: '已取消' }, { value: 'not_required', label: '无需付款' },
]
export const invoiceStatusOptions: Array<{ value: PurchaseOrderInvoiceStatus; label: string }> = [
  { value: 'not_invoiced', label: '未开票' }, { value: 'partial', label: '部分开票' }, { value: 'invoiced', label: '全部开票' },
  { value: 'draft', label: '草稿待确认' }, { value: 'cancelled', label: '已取消' }, { value: 'not_required', label: '无需开票' },
]

export default function PurchaseOrderProgress({ order, kind, showAmounts, onOpen }: {
  order: PurchaseOrderRecordDto
  kind: 'payment' | 'invoice'
  showAmounts: boolean
  onOpen: () => void
}) {
  const payment = kind === 'payment'
  const status = payment ? order.payment_status : order.invoice_status
  const options = payment ? paymentStatusOptions : invoiceStatusOptions
  const label = options.find(option => option.value === status)?.label ?? '状态不可用'
  const paid = payment ? order.paid_amount_cents : order.invoiced_amount_cents
  const remaining = payment ? order.unpaid_amount_cents : order.uninvoiced_amount_cents
  const color = status === 'partial' ? 'processing' : status === 'paid' || status === 'invoiced' ? 'success' : status === 'unpaid' || status === 'not_invoiced' ? 'warning' : 'default'
  const inactive = status === 'draft' || status === 'cancelled'
  return <div className={styles.orderProgress}>
    <Button type="text" size="small" className={styles.progressButton} aria-label={`${label}，查看${payment ? '付款记录' : '进项发票'}`} onClick={onOpen}><Tag color={color}>{label}</Tag></Button>
    {showAmounts && paid != null && remaining != null ? <div className={styles.progressAmounts}>
      <span>{payment ? '已付' : '已开'} {formatMoney(paid)}</span>
      <span>{inactive ? payment ? '不计待付' : '不计待开' : `${payment ? '待付' : '待开'} ${formatMoney(remaining)}`}</span>
    </div> : <Typography.Text type="secondary" className={styles.progressHint}>{showAmounts ? '金额不可用' : '金额未授权'}</Typography.Text>}
  </div>
}
