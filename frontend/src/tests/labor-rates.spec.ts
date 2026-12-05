import { describe, expect, it } from 'vitest'
import { MockWorkforceRepository } from '../repositories/workforce'
import { proratedLaborCost } from '../domain/labor'
import type { CrewAssignmentInput, LaborEntryUpdateInput, LaborWorkType } from '../domain/workforce'

async function setup(pay_basis: 'daily' | 'hourly' = 'daily') {
  const repo = new MockWorkforceRepository()
  const worker = (await repo.createWorker({ name: '特殊工价测试员', phone: null, notes: null })).data
  const input: CrewAssignmentInput = { worker_id: worker.worker_id, role: '安装',
    scheduled_start_on: '2026-11-01', scheduled_end_on: '2026-11-30', pay_basis,
    rate_cents: 30000, night_shift_rate_cents: 45000, business_trip_rate_cents: 40000, notes: null }
  const assignment = (await repo.assignWorker('SPECIAL-RATES', input)).data
  const entry = (work_type: LaborWorkType = 'regular'): LaborEntryUpdateInput => ({
    assignment_id: assignment.assignment_id, work_date: '2026-11-01', attendance_status: 'present',
    work_type, day_fraction: pay_basis === 'daily' ? '1.000' : null,
    work_minutes: pay_basis === 'hourly' ? 90 : null, work_summary: null, notes: null,
  })
  const save = (data: LaborEntryUpdateInput) => {
    const { work_date, ...item } = data
    return repo.saveLaborEntriesBatch('SPECIAL-RATES', { work_date, entries: [item] })
  }
  return { repo, assignment, input, entry, save }
}

describe('上工独立工价与历史更正', () => {
  it('按整数分钟预览金额，半分四舍五入且非法输入不显示金额', () => {
    expect(proratedLaborCost(3050, 69, 60)).toBe(3508)
    expect(proratedLaborCost(30001, 500, 1000)).toBe(15001)
    expect(proratedLaborCost(null, 60, 60)).toBeNull()
    expect(proratedLaborCost(30000, NaN, 60)).toBeNull()
    expect(proratedLaborCost(Number.MAX_SAFE_INTEGER, 1440, 60)).toBeNull()
  })

  it('未出勤不要求特殊工价，已有记录保留原计薪快照', async () => {
    const { repo, input, assignment, entry, save } = await setup()
    const prior = (await save(entry('business_trip'))).data[0]!
    await repo.updateCrewAssignment('SPECIAL-RATES', assignment.assignment_id,
      { ...input, night_shift_rate_cents: null, business_trip_rate_cents: null })
    const leave = { ...entry('night_shift'), attendance_status: 'leave' as const, day_fraction: null, work_minutes: null }
    expect((await save(leave)).data[0]).toMatchObject({ entry_id: prior.entry_id,
      work_type: 'business_trip', rate_cents: 40000, cost_cents: 0 })
    expect((await save({ ...leave, work_date: '2026-11-02' })).data[0]).toMatchObject({
      work_type: 'regular', rate_cents: 30000, cost_cents: 0 })
  })

  it('夜班和出差取各自独立价格，时薪沿用分钟计薪', async () => {
    for (const basis of ['daily', 'hourly'] as const) {
      const { entry, save } = await setup(basis)
      const night = (await save(entry('night_shift'))).data[0]!
      expect(night).toMatchObject({ work_type: 'night_shift', rate_cents: 45000,
        cost_cents: basis === 'daily' ? 45000 : 67500 })
      const trip = (await save({ ...entry('business_trip'), work_date: '2026-11-02' })).data[0]!
      expect(trip).toMatchObject({ work_type: 'business_trip', rate_cents: 40000,
        cost_cents: basis === 'daily' ? 40000 : 60000 })
    }
  })

  it('安排改价不回溯旧金额，历史可明确改类型及当条价格', async () => {
    const { repo, input, assignment, entry, save } = await setup()
    const old = (await save(entry())).data[0]!
    await repo.updateCrewAssignment('SPECIAL-RATES', assignment.assignment_id,
      { ...input, rate_cents: 35000, business_trip_rate_cents: 50000 })
    expect((await save(entry())).data[0]).toMatchObject({ rate_cents: 30000, cost_cents: 30000 })
    await repo.updateLaborEntry('SPECIAL-RATES', old.entry_id,
      { ...entry('business_trip'), rate_cents: 42001 })
    let current = (await repo.getWorkforcePreview('SPECIAL-RATES')).data.labor_entries.find(x => x.entry_id === old.entry_id)!
    expect(current).toMatchObject({ work_type: 'business_trip', rate_cents: 42001, cost_cents: 42001 })
    const { work_type: _ignored, ...legacy } = entry()
    expect((await save(legacy)).data[0]).toMatchObject({ work_type: 'business_trip', rate_cents: 42001, cost_cents: 42001 })
    await repo.updateLaborEntry('SPECIAL-RATES', old.entry_id, entry('night_shift'))
    current = (await repo.getWorkforcePreview('SPECIAL-RATES')).data.labor_entries.find(x => x.entry_id === old.entry_id)!
    expect(current).toMatchObject({ work_type: 'night_shift', rate_cents: 45000, cost_cents: 45000 })
  })

  it('未配置不默认为零，显式零价有效，缺价批量不部分保存', async () => {
    const { repo, input, assignment, entry, save } = await setup()
    await repo.updateCrewAssignment('SPECIAL-RATES', assignment.assignment_id,
      { ...input, night_shift_rate_cents: null, business_trip_rate_cents: 0 })
    await expect(save(entry('night_shift'))).rejects.toThrow(/工价/)
    expect((await save(entry('business_trip'))).data[0]).toMatchObject({ rate_cents: 0, cost_cents: 0 })
    await expect(repo.updateLaborEntry('SPECIAL-RATES', (await save(entry('business_trip'))).data[0]!.entry_id,
      { ...entry('night_shift'), rate_cents: -1 })).rejects.toThrow(/工价|金额/)
    await expect(save({ ...entry('night_shift'), day_fraction: '0.500' })).rejects.toThrow()
    const secondWorker = (await repo.createWorker({ name: '批量对照人员', phone: null, notes: null })).data
    const second = (await repo.assignWorker('SPECIAL-RATES', { ...input, worker_id: secondWorker.worker_id })).data
    const { work_date: _date, ...first } = entry('night_shift')
    await expect(repo.saveLaborEntriesBatch('SPECIAL-RATES', { work_date: '2026-11-03', entries: [
      { ...first, assignment_id: second.assignment_id, work_type: 'regular' }, first,
    ] })).rejects.toThrow(/工价/)
    expect((await repo.getWorkforcePreview('SPECIAL-RATES')).data.labor_entries.filter(x => x.work_date === '2026-11-03')).toEqual([])
    const old = (await save(entry('business_trip'))).data[0]!
    await repo.updateLaborEntry('SPECIAL-RATES', old.entry_id, { ...entry('night_shift'), rate_cents: 43001 })
    expect((await repo.getWorkforcePreview('SPECIAL-RATES')).data.labor_entries.find(x => x.entry_id === old.entry_id))
      .toMatchObject({ work_type: 'night_shift', rate_cents: 43001, cost_cents: 43001 })
  })

  it('普通半天按分四舍五入，计薪方式改变也不改同类型旧快照', async () => {
    const { repo, input, assignment, entry, save } = await setup()
    await repo.updateCrewAssignment('SPECIAL-RATES', assignment.assignment_id, { ...input, rate_cents: 30001 })
    expect((await save({ ...entry(), day_fraction: '0.500' })).data[0]).toMatchObject({ cost_cents: 15001 })
    await repo.updateCrewAssignment('SPECIAL-RATES', assignment.assignment_id, { ...input, pay_basis: 'hourly', rate_cents: 1000 })
    expect((await save({ ...entry(), day_fraction: '0.500' })).data[0])
      .toMatchObject({ pay_basis: 'daily', rate_cents: 30001, cost_cents: 15001 })
  })
})
