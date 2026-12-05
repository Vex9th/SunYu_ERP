import { Link, useInRouterContext } from 'react-router-dom'
import { useAccess } from '../access/AccessProvider'

export function WorkerPayrollLink({ id, name }: { id: number; name: string }) {
  const { can } = useAccess()
  const inRouter = useInRouterContext()
  return inRouter && id > 0 && can('payroll.view')
    ? <Link to={`/payroll/workers/${id}`} title="查看人员工资">{name}</Link>
    : <>{name}</>
}
