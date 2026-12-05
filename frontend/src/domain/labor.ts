import type { DemoCrewAssignmentViewModel, DemoLaborEntryViewModel, LaborWorkType, WorkerPayBasis } from './workforce'

export interface LaborPricing {
  pay_basis: WorkerPayBasis
  rate_cents: number | null
}

// 与后端按分计算一致，避免先换算浮点小时后产生一分钱误差。
export function proratedLaborCost(rate: number | null | undefined, quantityUnits: number, unitsPerRate: number): number | null {
  if (rate == null || !Number.isSafeInteger(rate) || rate < 0
    || !Number.isSafeInteger(quantityUnits) || quantityUnits < 0
    || !Number.isSafeInteger(unitsPerRate) || unitsPerRate <= 0) return null
  const result = Number((BigInt(rate) * BigInt(quantityUnits) + BigInt(Math.floor(unitsPerRate / 2))) / BigInt(unitsPerRate))
  return Number.isSafeInteger(result) ? result : null
}

export function assignmentLaborRate(assignment: DemoCrewAssignmentViewModel, type: LaborWorkType): number | null {
  if (type === 'night_shift') return assignment.night_shift_rate_cents ?? null
  if (type === 'business_trip') return assignment.business_trip_rate_cents ?? null
  return assignment.rate_cents
}

// 历史记录保存自己的单价；只有明确改变安排或类型时才读取安排的当前价格。
export function effectiveLaborPricing(
  assignment: DemoCrewAssignmentViewModel,
  type: LaborWorkType,
  previous?: DemoLaborEntryViewModel,
): LaborPricing {
  if (previous?.assignment_id === assignment.assignment_id && (previous.work_type ?? 'regular') === type) {
    return { pay_basis: previous.pay_basis ?? assignment.pay_basis,
      rate_cents: previous.rate_cents ?? assignmentLaborRate(assignment, type) }
  }
  return { pay_basis: assignment.pay_basis, rate_cents: assignmentLaborRate(assignment, type) }
}
