import type { ActivityTracked } from '../types'
import type { DecimalString, ISODate, ISODateTime, MoneyCents } from './contracts'

export type WorkerPayBasis = 'daily' | 'hourly'
export type LaborWorkType = 'regular' | 'night_shift' | 'business_trip'
export type WorkerStatus = 'active' | 'inactive'
export type CrewAssignmentStatus = 'planned' | 'active' | 'completed' | 'cancelled'
export type AttendanceStatus = 'present' | 'absent' | 'leave'
export type LaborEntryStatus = 'active' | 'voided'
export type SiteDailyReportStatus = 'draft' | 'confirmed'
export type MaterialAdvanceStatus = 'unreimbursed' | 'partial' | 'reimbursed' | 'voided'
export type WorkforcePreviewSection =
  | 'workers'
  | 'crew_assignments'
  | 'labor_entries'
  | 'site_daily_reports'
  | 'material_advances'

export interface WorkforceLoadWarning {
  section: WorkforcePreviewSection
  message: string
}

export interface DemoWorkerViewModel extends ActivityTracked {
  revision?: number | null
  worker_id: number
  name: string
  phone: string | null
  notes: string | null
  status: WorkerStatus
}

export interface DemoCrewAssignmentViewModel extends ActivityTracked {
  revision?: number | null
  assignment_id: number
  worker_id: number
  role: string
  scheduled_start_on: ISODate
  scheduled_end_on: ISODate
  pay_basis: WorkerPayBasis
  rate_cents: MoneyCents
  night_shift_rate_cents?: MoneyCents | null
  business_trip_rate_cents?: MoneyCents | null
  notes: string | null
  status: CrewAssignmentStatus
}

export interface DemoLaborEntryViewModel extends ActivityTracked {
  worker_id?: number
  worker_name?: string
  work_type?: LaborWorkType
  pay_basis?: WorkerPayBasis
  rate_cents?: MoneyCents
  revision?: number | null
  entry_id: number
  assignment_id: number
  replaces_entry_id: number | null
  work_date: ISODate
  attendance_status: AttendanceStatus
  day_fraction: DecimalString | null
  work_minutes: number | null
  work_summary: string | null
  notes: string | null
  cost_cents: MoneyCents
  status: LaborEntryStatus
  void_reason: string | null
}

export interface LaborEntryBatchItemInput {
  work_type?: LaborWorkType
  expected_revision?: number | null
  assignment_id: number
  attendance_status: AttendanceStatus
  day_fraction: DecimalString | null
  work_minutes: number | null
  work_summary: string | null
  notes: string | null
}

export interface LaborEntryBatchInput {
  work_date: ISODate
  entries: LaborEntryBatchItemInput[]
}

export interface DemoSiteDailyReportViewModel extends ActivityTracked {
  report_id?: number
  revision?: number | null
  work_date: ISODate
  location: string | null
  weather: string | null
  work_summary: string | null
  blockers: string | null
  next_plan: string | null
  notes: string | null
  status: SiteDailyReportStatus
  versions: DemoSiteDailyReportVersionViewModel[]
  events: DemoSiteDailyReportEventViewModel[]
}

export interface DemoSiteDailyReportVersionViewModel extends ActivityTracked {
  id: number
  version_number: number
  work_date: ISODate
  location: string | null
  weather: string | null
  work_summary: string | null
  blockers: string | null
  next_plan: string | null
  notes: string | null
  confirmed_at: ISODateTime
  created_at: ISODateTime
}

export interface DemoSiteDailyReportEventViewModel extends ActivityTracked {
  id: number
  from_status: SiteDailyReportStatus
  to_status: SiteDailyReportStatus
  reason: string | null
  occurred_at: ISODateTime
  created_at: ISODateTime
  report_version_id: number | null
}

export interface DemoMaterialAdvanceItemViewModel extends ActivityTracked {
  name: string
  specification: string | null
  brand: string | null
  quantity: DecimalString
  unit: string
  unit_price_cents: MoneyCents
  line_amount_cents: MoneyCents
}

export interface DemoReimbursementViewModel extends ActivityTracked {
  revision?: number | null
  reimbursement_id: number
  amount_cents: MoneyCents
  reimbursed_on: ISODate
  payment_method: 'bank_transfer' | 'cash' | 'other'
  notes: string | null
  status: 'active' | 'voided'
  void_reason: string | null
  voided_at: ISODateTime | null
}

export interface DemoMaterialAdvanceViewModel extends ActivityTracked {
  revision?: number | null
  advance_id: number
  worker_id: number
  spent_on: ISODate
  vendor_name: string
  items: DemoMaterialAdvanceItemViewModel[]
  notes: string | null
  document_version_ids: number[]
  status: MaterialAdvanceStatus
  void_reason: string | null
  voided_at: ISODateTime | null
  reimbursements: DemoReimbursementViewModel[]
}

export interface WorkforceDemoViewModel {
  project_code: string
  load_warnings?: WorkforceLoadWarning[]
  workers: DemoWorkerViewModel[]
  crew_assignments: DemoCrewAssignmentViewModel[]
  labor_entries: DemoLaborEntryViewModel[]
  site_daily_reports: DemoSiteDailyReportViewModel[]
  material_advances: DemoMaterialAdvanceViewModel[]
}

export interface WorkerInput {
  expected_revision?: number | null
  name: string
  phone: string | null
  notes: string | null
}

export interface CrewAssignmentInput {
  expected_revision?: number | null
  worker_id: number
  role: string
  scheduled_start_on: ISODate
  scheduled_end_on: ISODate
  pay_basis: WorkerPayBasis
  rate_cents: MoneyCents
  night_shift_rate_cents?: MoneyCents | null
  business_trip_rate_cents?: MoneyCents | null
  notes: string | null
}

export type LaborEntryUpdateInput = LaborEntryBatchItemInput & { work_date: ISODate; rate_cents?: MoneyCents }
export type SiteDailyReportInput = Omit<
  DemoSiteDailyReportViewModel,
  'status' | 'versions' | 'events' | 'revision'
> & { expected_revision?: number | null }

export interface MaterialAdvanceItemInput {
  name: string
  specification: string | null
  brand: string | null
  quantity: DecimalString
  unit: string
  unit_price_cents: MoneyCents
}

export interface MaterialAdvanceInput {
  expected_revision?: number | null
  worker_id: number
  spent_on: ISODate
  vendor_name: string
  items: MaterialAdvanceItemInput[]
  notes: string | null
  document_version_ids: number[]
}

export type MaterialAdvanceReimbursementInput = Pick<
  DemoReimbursementViewModel,
  'amount_cents' | 'reimbursed_on' | 'payment_method' | 'notes'
>

export type DrawingDiscipline = 'mechanical' | 'electrical'
export type DrawingSignoffStatus = 'pending' | 'confirmed' | 'not_required'
export type CommissioningStatus = 'planned' | 'in_progress' | 'blocked' | 'completed' | 'cancelled'
export type EngineeringChangeStatus = 'proposed' | 'approved' | 'rejected' | 'implemented' | 'cancelled'
export type EngineeringChangeSource =
  | 'commissioning'
  | 'customer_request'
  | 'site_condition'
  | 'technical_agreement'
  | 'other'
export type AcceptanceType = 'pre_acceptance' | 'final' | 'reinspection'
export type AcceptanceStatus = 'scheduled' | 'passed' | 'passed_with_punch' | 'failed' | 'cancelled'
export type WarrantyStatus = 'not_started' | 'active' | 'expiring' | 'expired'
export type InvoiceType = 'contract_payment' | 'additional_work' | 'warranty_service' | 'other'
export type InvoiceStatus = 'planned' | 'requested' | 'recorded' | 'void'
export type AfterSalesCoverageType = 'warranty' | 'paid' | 'goodwill'
export type AfterSalesStatus = 'open' | 'in_progress' | 'completed' | 'cancelled'

export interface DemoDrawingSignoffViewModel extends ActivityTracked {
  signoff_id?: number | null
  revision?: number | null
  discipline: DrawingDiscipline
  status: DrawingSignoffStatus
  confirmed_on: ISODate | null
  not_required_reason: string | null
  notes: string | null
  document_version_ids: number[]
}

export interface DemoCommissioningSessionViewModel extends ActivityTracked {
  revision?: number | null
  session_id: number
  started_at: ISODateTime
  ended_at: ISODateTime | null
  status: CommissioningStatus
  summary: string | null
  issues: string | null
  next_action: string | null
  notes: string | null
  document_version_ids: number[]
}

export interface DemoEngineeringChangeViewModel extends ActivityTracked {
  revision?: number | null
  change_id: number
  source: EngineeringChangeSource
  title: string
  description: string
  reason: string
  contract_delta_cents: MoneyCents
  estimated_cost_delta_cents: MoneyCents
  schedule_delta_days: number
  proposed_on: ISODate
  notes: string | null
  document_version_ids: number[]
  status: EngineeringChangeStatus
}

export interface DemoAcceptanceViewModel extends ActivityTracked {
  revision?: number | null
  acceptance_id: number
  acceptance_type: AcceptanceType
  status: AcceptanceStatus
  scheduled_on: ISODate
  performed_on: ISODate | null
  notes: string | null
  document_version_ids: number[]
  cancel_reason: string | null
  cancelled_at: ISODate | null
}

export interface DemoWarrantyViewModel extends ActivityTracked {
  warranty_id?: number
  revision?: number | null
  starts_on: ISODate
  duration_months: number
  renewal_price_cents: MoneyCents | null
  notes: string | null
  ends_on: ISODate
  days_remaining: number
  status: WarrantyStatus
}

export interface DemoInvoiceViewModel extends ActivityTracked {
  revision?: number | null
  invoice_id: number
  invoice_type: InvoiceType
  status: InvoiceStatus
  requested_on: ISODate | null
  recorded_on: ISODate | null
  invoice_number: string | null
  amount_cents: MoneyCents | null
  counterparty_name: string | null
  notes: string | null
  document_version_ids: number[]
  void_reason: string | null
}

export interface DemoAfterSalesCaseViewModel extends ActivityTracked {
  revision?: number | null
  case_id: number
  reported_on: ISODate
  service_on: ISODate | null
  reason: string
  contact_name: string
  contact_phone: string
  coverage_type: AfterSalesCoverageType
  is_under_warranty: boolean
  notes: string | null
  status: AfterSalesStatus
  resolution: string | null
  completed_at: ISODateTime | null
}

export interface DeliveryDemoViewModel {
  project_code: string
  load_warnings?: string[]
  drawing_signoffs: DemoDrawingSignoffViewModel[]
  commissioning_sessions: DemoCommissioningSessionViewModel[]
  engineering_changes: DemoEngineeringChangeViewModel[]
  acceptances: DemoAcceptanceViewModel[]
  warranty: DemoWarrantyViewModel | null
  invoices: DemoInvoiceViewModel[]
  after_sales: DemoAfterSalesCaseViewModel[]
}

export interface DeliverySummaryViewModel {
  project_code: string
  final_payment: {
    due_on: ISODate | null
    planned_amount_cents: MoneyCents
    received_amount_cents: MoneyCents
    outstanding_amount_cents: MoneyCents
  }
}

export type DrawingSignoffInput = Omit<DemoDrawingSignoffViewModel, 'discipline' | 'revision'> & { expected_revision?: number | null }
export type CommissioningSessionInput = Omit<DemoCommissioningSessionViewModel, 'session_id' | 'revision'> & { expected_revision?: number | null }
export type EngineeringChangeInput = Omit<DemoEngineeringChangeViewModel, 'change_id' | 'status' | 'revision'> & { expected_revision?: number | null }
export type AcceptanceInput = Pick<DemoAcceptanceViewModel, 'acceptance_type' | 'scheduled_on' | 'notes'> & { expected_revision?: number | null }
export type AcceptanceCompletionInput = { expected_revision?: number | null } & Pick<DemoAcceptanceViewModel, 'performed_on' | 'notes'> & {
  status: Extract<AcceptanceStatus, 'passed' | 'passed_with_punch' | 'failed'>
  document_version_ids?: number[]
  warranty?: WarrantyInput | null
}
export type WarrantyInput = { expected_revision?: number | null } & Pick<DemoWarrantyViewModel, 'starts_on' | 'duration_months' | 'notes'> & {
  renewal_price_cents: MoneyCents
}
export type InvoiceInput = Omit<DemoInvoiceViewModel, 'invoice_id' | 'void_reason' | 'revision'> & { expected_revision?: number | null }
export type AfterSalesInput = Omit<DemoAfterSalesCaseViewModel, 'case_id' | 'status' | 'resolution' | 'completed_at' | 'is_under_warranty' | 'revision'> & { expected_revision?: number | null }

export function optionalYuanToCents(value: string): MoneyCents | null {
  const normalized = value.trim()
  if (!normalized) return null
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(normalized)) {
    throw new Error('金额必须是最多两位小数的非负元金额')
  }
  return parsedYuanToCents(normalized)
}

export function signedYuanToCents(value: string): MoneyCents {
  const normalized = value.trim()
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(normalized)) {
    throw new Error('变更金额必须是最多两位小数的元金额')
  }
  const negative = normalized.startsWith('-')
  const result = parsedYuanToCents(negative ? normalized.slice(1) : normalized)
  return negative ? -result : result
}

function parsedYuanToCents(value: string): MoneyCents {
  const [yuan, fraction = ''] = value.split('.')
  const result = Number(yuan) * 100 + Number(fraction.padEnd(2, '0'))
  if (!Number.isSafeInteger(result)) throw new Error('金额超出可保存范围')
  return result
}
