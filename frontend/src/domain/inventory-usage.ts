import type { PagedResult } from './contracts'

export type InventoryUsageView = 'summary' | 'details'
export interface InventoryUsageFilters {
  query?: string
  date_from?: string
  date_to?: string
  worker_id?: number
  status?: 'all' | 'active' | 'reversed'
  issue_id?: number
}
export interface InventoryUsageQuery extends InventoryUsageFilters {
  view?: InventoryUsageView
  page?: number
  page_size?: number
}
interface InventoryUsageMaterial {
  inventory_item_id: number
  name: string
  brand: string | null
  model: string | null
  specification: string | null
  unit: string
  quantity: string
  net_quantity: string
  value_cents: number | null
  net_value_cents: number | null
}
export interface InventoryUsageSummary extends InventoryUsageMaterial {
  issue_count: number
  line_count: number
  reversed_quantity: string
  reversed_value_cents: number | null
  last_issued_on: string | null
}
export interface InventoryUsageDetail extends InventoryUsageMaterial {
  id: number
  issue_id: number
  issue_revision: number
  project_id: number
  project_code: string
  project_name: string
  issued_on: string
  procurement_line_id: number | null
  unit_cost_cents: string | null
  worker_id: number | null
  worker_name: string | null
  actor_name: string | null
  notes: string | null
  status: 'active' | 'reversed'
  created_at: string
  reversed_at: string | null
  reversal_reason: string | null
}
export interface InventoryUsageResult extends PagedResult<InventoryUsageSummary | InventoryUsageDetail> {
  view: InventoryUsageView
  project: { id: number; project_code: string; name: string }
  totals: { material_count: number; issue_count: number; line_count: number; gross_value_cents: number | null; reversed_value_cents: number | null; net_value_cents: number | null }
  workers: Array<{ id: number; name: string }>
}
export interface InventoryUsageProject {
  project_code: string
  name: string
  status?: string
}
