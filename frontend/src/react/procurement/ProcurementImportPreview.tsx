import { Alert, Space, Table, Typography } from 'antd'
import type { ProcurementImportList, ProcurementImportPreviewDto } from '../../domain/procurement-extensions'
import type { ProcurementLineInput } from '../../domain/operations-api'
import { formatMoney } from '../../domain/formatters'

function ImportLines({ rows }: { rows: ProcurementLineInput[] }) {
  return <Table<ProcurementLineInput> size="small" rowKey="previewKey" dataSource={rows.map((row, index) => ({ ...row, previewKey: index }))}
    scroll={{ x: 950 }} pagination={{ pageSize: 20 }} locale={{ emptyText: '空清单，将保留分组' }} columns={[
      { title: '序号', dataIndex: 'sequence_no' }, { title: '名称', dataIndex: 'name' },
      { title: '规格', dataIndex: 'specification' }, { title: '品牌', dataIndex: 'brand' }, { title: '型号', dataIndex: 'model' },
      { title: '数量', dataIndex: 'quantity' }, { title: '单位', dataIndex: 'unit' },
      { title: '成本单价', dataIndex: 'unit_cost_cents', render: formatMoney }, { title: '报价单价', dataIndex: 'quoted_unit_price_cents', render: formatMoney },
    ]} />
}

export default function ProcurementImportPreview({ preview }: { preview: ProcurementImportPreviewDto }) {
  const groups = preview.lists ?? []
  return <Space orientation="vertical" style={{ width: '100%' }}>
    {preview.errors.length > 0 && <Alert type="error" showIcon title={`发现 ${preview.errors.length} 处错误，请修正 Excel 后重新上传`} description={<ul>{preview.errors.map((error, index) => <li key={index}>第 {error.row} 行，第 {error.column} 列 · {error.message}</li>)}</ul>} />}
    {groups.length ? <>
      <Typography.Text strong>将新建 {groups.length} 份待确认清单，共 {preview.rows.length} 项物料</Typography.Text>
      <Table<ProcurementImportList> size="small" rowKey="group_key" dataSource={groups} pagination={groups.length > 20 ? { pageSize: 20 } : false}
        expandable={{ defaultExpandedRowKeys: groups[0] ? [groups[0].group_key] : [], expandedRowRender: group => <ImportLines rows={group.rows} /> }} columns={[
          { title: '清单分组', dataIndex: 'group_key', width: 100 }, { title: '清单名称', dataIndex: 'name' },
          { title: '物料项数', render: (_, group) => group.rows.length }, { title: '备注', dataIndex: 'notes' },
        ]} />
    </> : <ImportLines rows={preview.rows} />}
  </Space>
}
