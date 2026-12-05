import { useEffect, useRef, useState } from 'react'
import { Alert, Button, Modal, Radio, Select, Space, Typography } from 'antd'
import { DownloadOutlined } from '@ant-design/icons'
import type { ProcurementHttpRepository, ProcurementOptions } from '../../repositories/procurement.live'
import { useAccess } from '../access/useAccess'
import { downloadBlob, errorText } from './ui'

export default function ProcurementExport({ projectCode, repository, lists, total, locked }: {
  projectCode: string
  repository: ProcurementHttpRepository
  lists: ProcurementOptions['lists']
  total: number
  locked: boolean
}) {
  const access = useAccess()
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<'all' | 'selected'>('all')
  const [selected, setSelected] = useState<number[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const permitted = access.can('procurement.lines.export') && access.can('sensitive.procurement_prices')
  const current = useRef({ mounted: true, projectCode, repository, permitted })
  current.current.projectCode = projectCode; current.current.repository = repository; current.current.permitted = permitted
  useEffect(() => { current.current.mounted = true; return () => { current.current.mounted = false } }, [])
  const isCurrent = () => current.current.mounted && current.current.projectCode === projectCode && current.current.repository === repository && current.current.permitted
  async function download() {
    if (busy || locked || !isCurrent() || (mode === 'selected' && !selected.length)) return
    setBusy(true); setError('')
    try {
      const blob = await repository.exportProcurementLists(projectCode, mode === 'selected' ? selected : undefined)
      if (isCurrent()) { downloadBlob(blob, `${projectCode}-采购清单.xlsx`); setOpen(false) }
    } catch (failure) { if (isCurrent()) setError(errorText(failure)) }
    finally { if (current.current.mounted) setBusy(false) }
  }
  return <>
    <Button icon={<DownloadOutlined aria-hidden="true" />} disabled={!permitted || locked || !total} onClick={() => { setError(''); setOpen(true) }}>导出清单</Button>
    <Modal open={open && permitted} title="导出采购清单" onCancel={() => setOpen(false)} destroyOnHidden
      footer={<Space><Button onClick={() => setOpen(false)}>取消</Button><Button type="primary" icon={<DownloadOutlined aria-hidden="true" />} loading={busy} disabled={locked || !total || (mode === 'selected' && !selected.length)} onClick={() => void download()}>下载 Excel</Button></Space>}>
      <Space orientation="vertical" size="middle" style={{ width: '100%' }}>
        <Typography.Paragraph style={{ marginBottom: 0 }}>保留清单分组、物料、成本价和报价。编辑 Excel 后，可在其他项目导入为新的待确认清单。</Typography.Paragraph>
        {error && <Alert type="error" showIcon title={error} />}
        <Radio.Group value={mode} onChange={event => setMode(event.target.value)} disabled={busy}>
          <Radio value="all">全部 {total} 份清单</Radio><Radio value="selected">选择清单</Radio>
        </Radio.Group>
        {mode === 'selected' && <>
          <Select mode="multiple" aria-label="选择导出的清单" placeholder="搜索并选择清单，可多选" style={{ width: '100%' }}
            disabled={busy} value={selected} onChange={setSelected} optionFilterProp="label"
            options={lists.map(list => ({ value: list.id, label: list.name }))} />
          {lists.length < total && <Typography.Text type="secondary">当前可选 {lists.length} 份已读取清单；选择「全部」可导出整个项目。</Typography.Text>}
        </>}
        <Typography.Text type="secondary">每份清单保留独立分组，包括空清单。采购、付款与库存记录不会带入新项目。</Typography.Text>
      </Space>
    </Modal>
  </>
}
