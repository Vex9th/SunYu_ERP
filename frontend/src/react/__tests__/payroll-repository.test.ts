import { afterEach, describe, expect, it, vi } from 'vitest'
import { setAccountNamespace } from '../../api'
import { createPayrollRepository } from '../../repositories/payroll'
const response = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status })
afterEach(() => {
  setAccountNamespace(null)
  vi.unstubAllGlobals()
})
describe('工资写入恢复与查询合同', () => {
  it('响应丢失后冻结原载荷并以同一key重试，阻止重复点击和新付款', async () => {
    const seen: RequestInit[] = []
    let release!: () => void
    const first = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.stubGlobal('fetch', async (_: unknown, init: RequestInit) => {
      seen.push(init)
      if (seen.length === 1) {
        await first
        throw new TypeError('响应丢失')
      }
      return response({ id: 8 })
    })
    const repo = createPayrollRepository()
    const payload = {
      cutoff_on: '2026-11-30',
      amount_cents: 10000,
      notes: null,
    }
    const p1 = repo.opening(1, payload)
    const p2 = repo.opening(1, payload)
    payload.amount_cents = 99999
    release()
    await expect(p1).rejects.toThrow()
    await expect(p2).rejects.toThrow()
    expect(seen).toHaveLength(1)
    expect(repo.pending(1)?.payload).toEqual({
      cutoff_on: '2026-11-30',
      amount_cents: 10000,
      notes: null,
    })
    await expect(
      repo.opening(1, {
        cutoff_on: '2026-11-30',
        amount_cents: 20000,
        notes: null,
      }),
    ).rejects.toThrow('原样重试')
    await repo.retry(1)
    expect(seen[1].body).toBe(seen[0].body)
    expect(new Headers(seen[1].headers).get('Idempotency-Key')).toBe(
      new Headers(seen[0].headers).get('Idempotency-Key'),
    )
    expect(repo.pending(1)).toBeNull()
  })

  it.each([401, 403, 404])(
    '未知结果后重试收到%s仍保留原请求，恢复权限只确认一次付款',
    async (status) => {
      const writes: RequestInit[] = []
      const committed = new Map<string, { id: number }>()
      let authorized = true
      let loseResponse = true
      vi.stubGlobal('fetch', async (_: unknown, init: RequestInit) => {
        writes.push(init)
        if (!authorized)
          return response({ detail: '当前不可访问此记录' }, status)
        const key = new Headers(init.headers).get('Idempotency-Key')!
        let result = committed.get(key)
        if (!result) {
          result = { id: committed.size + 1 }
          committed.set(key, result)
        }
        if (loseResponse) {
          loseResponse = false
          throw new TypeError('服务器已保存，响应丢失')
        }
        return response(result, 201)
      })
      const repo = createPayrollRepository()
      const input = {
        paid_on: '2026-12-05',
        amount_cents: 10000,
        payment_method: 'cash' as const,
        notes: null,
        allocations: [
          { entry_id: 1, expected_revision: 2, amount_cents: 10000 },
        ],
      }
      await expect(repo.pay(1, input)).rejects.toThrow()
      authorized = false
      await expect(repo.retry(1)).rejects.toThrow('当前不可访问此记录')
      expect(repo.pending(1)?.busy).toBe(false)
      expect(repo.pending(1)?.payload).toEqual(input)
      authorized = true
      await expect(repo.pay(1, input)).rejects.toThrow('原样重试')
      expect(writes).toHaveLength(2)
      await expect(repo.retry(1)).resolves.toEqual({ id: 1 })
      expect(committed.size).toBe(1)
      expect(
        new Set(
          writes.map((write) =>
            new Headers(write.headers).get('Idempotency-Key'),
          ),
        ).size,
      ).toBe(1)
      expect(writes.map((write) => write.body)).toEqual([
        JSON.stringify(input),
        JSON.stringify(input),
        JSON.stringify(input),
      ])
      expect(repo.pending(1)).toBeNull()
    },
  )
  it.each([409, 422])(
    '首次明确%s拒绝后允许修正，切换账号清除原付款载荷',
    async (status) => {
      vi.stubGlobal('fetch', async () =>
        response({ detail: '数据已变更' }, status),
      )
      const repo = createPayrollRepository()
      await expect(
        repo.opening(1, {
          cutoff_on: '2026-11-30',
          amount_cents: 0,
          notes: null,
        }),
      ).rejects.toThrow()
      expect(repo.pending(1)).toBeNull()
      vi.stubGlobal('fetch', async () => {
        throw new TypeError('断网')
      })
      await expect(
        repo.opening(1, {
          cutoff_on: '2026-11-30',
          amount_cents: 0,
          notes: null,
        }),
      ).rejects.toThrow()
      setAccountNamespace(9)
      expect(repo.pending(1)).toBeNull()
      await expect(repo.retry(1)).rejects.toThrow()
    },
  )
  it('列表、上工和付款分页均向服务端提交相同筛选范围', async () => {
    const paths: string[] = []
    vi.stubGlobal('fetch', async (path: string) => {
      paths.push(path)
      return response({ items: [], total: 0, page: 2, page_size: 20 })
    })
    const repo = createPayrollRepository()
    const filter = {
      from: '2026-11-01',
      to: '2026-11-30',
      project_code: '项目 A',
      page: 2,
      page_size: 20,
    }
    await repo.workers({ ...filter, query: '王' })
    await repo.entries(1, filter)
    await repo.payments(1, filter)
    for (const path of paths) {
      const url = new URL(path, 'http://local')
      expect(url.searchParams.get('project_code')).toBe('项目 A')
      expect(url.searchParams.get('from')).toBe('2026-11-01')
      expect(url.searchParams.get('page')).toBe('2')
    }
    expect(paths[0]).toContain('/workers?')
    expect(paths[1]).toContain('/workers/1/entries?')
    expect(paths[2]).toContain('/workers/1/payments?')
  })
})
