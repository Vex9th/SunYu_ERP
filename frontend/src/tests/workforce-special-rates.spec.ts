import { mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus, { ElSelect } from 'element-plus'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import WorkforceCenter from '../components/workforce/WorkforceCenter.vue'
import { MockWorkforceRepository } from '../repositories/workforce'

const settle = async () => { await new Promise(resolve => setTimeout(resolve, 0)); await new Promise(resolve => setTimeout(resolve, 0)) }
let wrapper: VueWrapper | undefined
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-09-10T09:00:00+08:00')) })
afterEach(() => { wrapper?.unmount(); wrapper = undefined; document.body.innerHTML = ''; vi.restoreAllMocks(); vi.useRealTimers() })

it('旧施工入口支持独立夜班价格和单条历史更正', async () => {
  const repository = new MockWorkforceRepository()
  const assignment = (await repository.getWorkforcePreview('SY-2026-001')).data.crew_assignments.find(row => row.assignment_id === 201)!
  await repository.updateCrewAssignment('SY-2026-001', 201, { ...assignment, night_shift_rate_cents: 90000, business_trip_rate_cents: 120000 })
  const save = vi.spyOn(repository, 'saveLaborEntriesBatch')
  const update = vi.spyOn(repository, 'updateLaborEntry')
  wrapper = mount(WorkforceCenter, { attachTo: document.body, props: { projectCode: 'SY-2026-001', repository }, global: { plugins: [ElementPlus] } })
  await settle()
  await wrapper.get('[data-testid="labor-select-201"]').trigger('click')
  const row = wrapper.get('[data-testid="labor-row-201"]')
  row.findAllComponents(ElSelect)[1]!.vm.$emit('update:modelValue', 'night_shift')
  await settle()
  expect(row.text()).toContain('¥900.00')
  await wrapper.get('[data-testid="workforce-save-labor"]').trigger('click')
  await settle()
  expect(save).toHaveBeenCalledWith('SY-2026-001', expect.objectContaining({ entries: [expect.objectContaining({ work_type: 'night_shift', day_fraction: '1.000' })] }))
  await wrapper.get('[data-testid="labor-edit-301"]').trigger('click')
  const dialog = wrapper.get('[data-testid="labor-edit-dialog"]')
  dialog.findAllComponents(ElSelect).find((select: VueWrapper) => select.attributes('data-testid') === 'labor-edit-work-type')!.vm.$emit('update:modelValue', 'business_trip')
  await settle()
  expect((dialog.get('[data-testid="labor-edit-rate"] input').element as HTMLInputElement).value).toBe('1200.00')
  await dialog.get('[data-testid="labor-edit-rate"] input').setValue('1100.50')
  await dialog.get('form').trigger('submit')
  await settle()
  expect(update).toHaveBeenCalledWith('SY-2026-001', 301, expect.objectContaining({ work_type: 'business_trip', rate_cents: 110050, day_fraction: '1.000' }))
})

it('夜班请假保留类型但历史上工量显示不计薪', async () => {
  const repository = new MockWorkforceRepository()
  const preview = await repository.getWorkforcePreview('SY-2026-001')
  Object.assign(preview.data.labor_entries.find(entry => entry.entry_id === 301)!, { work_type: 'night_shift', attendance_status: 'leave', day_fraction: null, work_minutes: null, cost_cents: 0 })
  vi.spyOn(repository, 'getWorkforcePreview').mockResolvedValue(preview)
  wrapper = mount(WorkforceCenter, { attachTo: document.body, props: { projectCode: 'SY-2026-001', repository }, global: { plugins: [ElementPlus] } })
  await settle()
  const row = wrapper.get('[data-testid="labor-edit-301"]').element.closest('tr')!
  expect(row.textContent).toContain('不计薪')
  expect(row.textContent).not.toContain('1 天')
})
