import { yuanToCents } from './formatters'
import type {
  LaborWorkType,
  AttendanceStatus,
  WorkerPayBasis,
} from './workforce'

export interface PayrollSummary {
  earned_cents: number
  paid_cents: number
  balance_cents: number
  unpaid_cents: number
  credit_cents: number
  regular_wage_cents: number
  night_shift_wage_cents: number
  business_trip_wage_cents: number
  day_milli: number
  attendance_days: number
  business_trip_days: number
  night_shift_days: number
  work_minutes: number
}
export interface PayrollWorker {
  worker_id: number
  worker_name: string
  worker_status: string
  summary: PayrollSummary
  initialized: boolean
}
export interface PayrollDetail {
  worker: { id: number; name: string; status: string }
  summary: PayrollSummary
  initialized: boolean
  opening_payment: PayrollPayment | null
  can_initialize: boolean
  scope_limited: boolean
  projects: { project_code: string; project_name: string }[]
}
export interface PayrollEntry {
  id: number
  worker_id: number
  project_code: string
  project_name: string
  work_date: string
  work_type: LaborWorkType
  attendance_status: AttendanceStatus
  pay_basis: WorkerPayBasis
  day_fraction: string | number | null
  work_minutes: number | null
  rate_cents: number
  cost_cents: number
  paid_cents: number
  balance_cents: number
  status: string
  revision: number
}
export interface PayrollAllocation {
  entry_id: number
  project_code: string
  project_name: string
  work_date: string
  amount_cents: number
}
export interface PayrollPayment {
  id: number
  kind: 'opening' | 'payment'
  amount_cents: number
  paid_on: string | null
  cutoff_on: string | null
  payment_method: PaymentMethod | null
  notes: string | null
  status: string
  void_reason: string | null
  revision: number
  actor_name: string | null
  created_at: string
  partially_visible: boolean
  allocations: PayrollAllocation[]
}
export type PaymentMethod = 'bank_transfer' | 'cash' | 'other'
export interface PayrollFilter {
  from?: string
  to?: string
  project_code?: string
}
export interface PayrollPageFilter extends PayrollFilter {
  page?: number
  page_size?: number
  query?: string
}
export interface PayrollCandidate extends PayrollAllocation {
  expected_revision: number
  unpaid_cents: number
}
export interface PayrollPreview {
  available_cents: number
  allocations: PayrollCandidate[]
}
export interface PayrollPreviewInput {
  amount_cents: number
  from_date: string | null
  to_date: string | null
  project_code: string | null
}
export interface OpeningInput {
  cutoff_on: string
  amount_cents: number
  notes: string | null
}
export interface PaymentInput {
  paid_on: string
  amount_cents: number
  payment_method: PaymentMethod
  notes: string | null
  allocations: {
    entry_id: number
    expected_revision: number
    amount_cents: number
  }[]
}
export interface VoidPaymentInput {
  expected_revision: number
  reason: string
}
export interface PaymentFields {
  paid_on: string
  amount: string
  payment_method: PaymentMethod
  notes?: string
}

export const workTypeLabels: Record<LaborWorkType, string> = {
  regular: '普通',
  night_shift: '夜班',
  business_trip: '出差',
}
export const paymentMethodLabels: Record<PaymentMethod, string> = {
  bank_transfer: '银行转账',
  cash: '现金',
  other: '其他',
}
export function formatHours(minutes: number): string {
  return Number((minutes / 60).toFixed(2)).toString()
}
export function paymentAllocationTotal(rows: PayrollCandidate[]): number {
  let total = 0
  const ids = new Set<number>()
  for (const row of rows) {
    if (ids.has(row.entry_id)) throw new Error('分配记录不能重复')
    ids.add(row.entry_id)
    if (!Number.isSafeInteger(row.amount_cents) || row.amount_cents < 0)
      throw new Error('分配金额必须是非负整数分')
    if (row.amount_cents > row.unpaid_cents)
      throw new Error('分配金额不能超过上工记录的未付余额')
    total += row.amount_cents
    if (!Number.isSafeInteger(total)) throw new Error('分配金额超出可保存范围')
  }
  return total
}
export function buildPaymentInput(
  fields: PaymentFields,
  rows: PayrollCandidate[],
  cutoff: string | null,
): PaymentInput {
  const amount = yuanToCents(fields.amount)
  if (amount <= 0) throw new Error('付款金额必须大于零')
  if (!fields.paid_on || (cutoff && fields.paid_on <= cutoff))
    throw new Error('付款日期必须晚于期初截止日')
  if (paymentAllocationTotal(rows) !== amount)
    throw new Error('分配合计必须等于本次付款金额')
  return {
    paid_on: fields.paid_on,
    amount_cents: amount,
    payment_method: fields.payment_method,
    notes: fields.notes?.trim() || null,
    allocations: rows
      .filter((row) => row.amount_cents > 0)
      .map((row) => ({
        entry_id: row.entry_id,
        expected_revision: row.expected_revision,
        amount_cents: row.amount_cents,
      })),
  }
}
