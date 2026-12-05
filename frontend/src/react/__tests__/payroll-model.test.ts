import { describe, expect, it } from 'vitest'
import {
  buildPaymentInput,
  formatHours,
  paymentAllocationTotal,
} from '../../domain/payroll'

const allocations = [
  {
    entry_id: 11,
    expected_revision: 2,
    project_code: 'A',
    project_name: '一项目',
    work_date: '2026-11-01',
    unpaid_cents: 20000,
    amount_cents: 10000,
  },
  {
    entry_id: 22,
    expected_revision: 4,
    project_code: 'B',
    project_name: '二项目',
    work_date: '2026-11-02',
    unpaid_cents: 5000,
    amount_cents: 5000,
  },
]
const fields = {
  paid_on: '2026-12-05',
  amount: '150.00',
  payment_method: 'cash' as const,
  notes: ' 工资 ',
}
describe('工资付款分配边界', () => {
  it('跨项目金额以整数分提交，保留每条上工版本', () => {
    expect(buildPaymentInput(fields, allocations, '2026-11-30')).toEqual({
      paid_on: '2026-12-05',
      amount_cents: 15000,
      payment_method: 'cash',
      notes: '工资',
      allocations: [
        { entry_id: 11, expected_revision: 2, amount_cents: 10000 },
        { entry_id: 22, expected_revision: 4, amount_cents: 5000 },
      ],
    })
  })
  it('拒绝金额合计不符、超过单条余额、重复记录及截止日前付款', () => {
    expect(() =>
      buildPaymentInput(
        { ...fields, amount: '149' },
        allocations,
        '2026-11-30',
      ),
    ).toThrow('合计')
    expect(() =>
      buildPaymentInput(
        fields,
        [{ ...allocations[0], unpaid_cents: 9999 }, allocations[1]],
        '2026-11-30',
      ),
    ).toThrow('余额')
    expect(() =>
      buildPaymentInput(
        { ...fields, amount: '200' },
        [allocations[0], allocations[0]],
        '2026-11-30',
      ),
    ).toThrow('重复')
    expect(() =>
      buildPaymentInput(
        { ...fields, paid_on: '2026-11-30' },
        allocations,
        '2026-11-30',
      ),
    ).toThrow('晚于')
  })
  it('不把分钟直接当作小时，拒绝不安全金额及负分配', () => {
    expect(formatHours(90)).toBe('1.5')
    expect(formatHours(30)).toBe('0.5')
    expect(paymentAllocationTotal(allocations)).toBe(15000)
    expect(() =>
      paymentAllocationTotal([{ ...allocations[0], amount_cents: -1 }]),
    ).toThrow()
    expect(() =>
      buildPaymentInput(
        { ...fields, amount: '90071992547410' },
        allocations,
        '2026-11-30',
      ),
    ).toThrow()
  })
})
