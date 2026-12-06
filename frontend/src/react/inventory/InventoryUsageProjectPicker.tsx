import { useEffect, useRef, useState } from 'react'
import { Alert, Button, Modal, Select, Space, Typography } from 'antd'
import type { InventoryUsageProject } from '../../domain/inventory-usage'
import type { InventoryUsageRepository } from '../../repositories/inventory-usage.live'
import { useAccess } from '../access/AccessProvider'
import { errorText } from '../procurement/ui'

export function InventoryUsageProjectPicker({ repository }: { repository: InventoryUsageRepository }) {
  const { can, namespace, accessRevision } = useAccess()
  const [open, setOpen] = useState(false)
  const [projects, setProjects] = useState<InventoryUsageProject[]>([])
  const [projectCode, setProjectCode] = useState<string>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const key = `${namespace}:${accessRevision}:${can('inventory.view')}`
  const current = useRef(key); current.current = key
  const request = useRef<AbortController | null>(null)
  useEffect(() => { setOpen(false); setProjects([]); setProjectCode(undefined); return () => request.current?.abort() }, [key, repository])
  async function load() {
    request.current?.abort()
    const controller = new AbortController(); request.current = controller
    const active = key
    setLoading(true); setError('')
    try {
      const result = await repository.listProjects(controller.signal)
      if (current.current === active && !controller.signal.aborted) setProjects(result.data)
    } catch (failure) { if (current.current === active && !controller.signal.aborted) setError(errorText(failure)) }
    finally { if (current.current === active && !controller.signal.aborted) setLoading(false) }
  }
  return <><Button disabled={!can('inventory.view')} onClick={() => { setOpen(true); setProjectCode(undefined); void load() }}>项目领用统计</Button>
    <Modal title="选择统计项目" open={open && can('inventory.view')} onCancel={() => { setOpen(false); request.current?.abort() }} footer={<Space><Button onClick={() => setOpen(false)}>取消</Button><Button type="primary" disabled={!projectCode || loading || Boolean(error)} href={projectCode ? `/projects/${encodeURIComponent(projectCode)}/inventory-usage` : undefined}>查看统计</Button></Space>}>
      <Space orientation="vertical" style={{ width: '100%' }}>
        <Typography.Text type="secondary">可查看有权限的在建及归档项目历史领用。</Typography.Text>
        {error && <Alert type="error" title={error} action={<Button onClick={() => void load()}>重新读取项目</Button>} />}
        <Select aria-label="统计项目" style={{ width: '100%' }} placeholder="搜索项目名称或编号" showSearch optionFilterProp="label" loading={loading} value={projectCode} onChange={setProjectCode} notFoundContent={loading ? '读取项目中…' : '没有可查看的项目'} options={projects.map(project => ({ value: project.project_code, label: `${project.name} · ${project.project_code}${project.status === 'archived' ? '（已归档）' : ''}` }))} />
      </Space>
    </Modal></>
}
