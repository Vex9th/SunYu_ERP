import {
  ApiError,
  createPlannedPostRequest,
  getAccountNamespace,
  registerAccountCleanup,
  requestJson,
  withQuery,
} from '../api'
import type { PagedResult } from '../domain/contracts'
import type {
  OpeningInput,
  PaymentInput,
  PayrollDetail,
  PayrollEntry,
  PayrollFilter,
  PayrollPageFilter,
  PayrollPayment,
  PayrollPreview,
  PayrollPreviewInput,
  PayrollWorker,
  VoidPaymentInput,
} from '../domain/payroll'
import { protectPendingWrites } from '../react/pendingUnload'

export type PayrollWrite =
  | { kind: 'opening'; workerId: number; payload: OpeningInput }
  | { kind: 'payment'; workerId: number; payload: PaymentInput }
  | {
      kind: 'void'
      workerId: number
      paymentId: number
      payload: VoidPaymentInput
    }
export type PendingPayrollWrite = PayrollWrite & {
  busy: boolean
  error: string | null
}
export interface PayrollRepository {
  workers(
    filter: PayrollPageFilter,
    signal?: AbortSignal,
  ): Promise<PagedResult<PayrollWorker>>
  detail(
    id: number,
    filter: PayrollFilter,
    signal?: AbortSignal,
  ): Promise<PayrollDetail>
  entries(
    id: number,
    filter: PayrollPageFilter,
    signal?: AbortSignal,
  ): Promise<PagedResult<PayrollEntry>>
  payments(
    id: number,
    filter: PayrollPageFilter,
    signal?: AbortSignal,
  ): Promise<PagedResult<PayrollPayment>>
  preview(
    id: number,
    input: PayrollPreviewInput,
    signal?: AbortSignal,
  ): Promise<PayrollPreview>
  opening(id: number, input: OpeningInput): Promise<PayrollPayment>
  pay(id: number, input: PaymentInput): Promise<PayrollPayment>
  voidPayment(
    workerId: number,
    paymentId: number,
    input: VoidPaymentInput,
  ): Promise<PayrollPayment>
  pending(workerId: number): PendingPayrollWrite | null
  retry(workerId: number): Promise<PayrollPayment>
  subscribe(listener: () => void): () => void
  getSnapshot(): number
}
interface PendingRequest {
  everUnknown: boolean
  signature: string
  value: PendingPayrollWrite
  send: () => Promise<PayrollPayment>
  inFlight?: Promise<PayrollPayment>
}
export function createPayrollRepository(): PayrollRepository {
  const pending = new Map<number, PendingRequest>()
  const listeners = new Set<() => void>()
  let revision = 0
  const notify = () => {
    revision++
    listeners.forEach((listener) => listener())
  }
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }
  registerAccountCleanup(() => {
    pending.clear()
    notify()
  })
  if (typeof window !== 'undefined')
    protectPendingWrites(() => pending.size > 0, subscribe)
  function send(record: PendingRequest): Promise<PayrollPayment> {
    if (record.inFlight) return record.inFlight
    record.value = { ...record.value, busy: true, error: null }
    const namespace = getAccountNamespace()
    const promise = record.send().then(
      (result) => {
        if (
          getAccountNamespace() === namespace &&
          pending.get(record.value.workerId) === record
        ) {
          pending.delete(record.value.workerId)
          notify()
        }
        return result
      },
      (error: unknown) => {
        if (
          getAccountNamespace() === namespace &&
          pending.get(record.value.workerId) === record
        ) {
          const definitiveRejection =
            error instanceof ApiError &&
            error.status >= 400 &&
            error.status < 500 &&
            ![408, 425, 429].includes(error.status)
          // 权限或可见性变化不能证明之前的未知请求没有落库。
          const cannotConfirmPrevious =
            record.everUnknown &&
            error instanceof ApiError &&
            [401, 403, 404].includes(error.status)
          if (definitiveRejection && !cannotConfirmPrevious)
            pending.delete(record.value.workerId)
          else {
            record.everUnknown = true
            record.value = {
              ...record.value,
              busy: false,
              error:
                error instanceof Error
                  ? error.message
                  : '付款结果未知，请原样重试',
            }
            record.inFlight = undefined
          }
          notify()
        }
        throw error
      },
    )
    record.inFlight = promise
    notify()
    return promise
  }
  function write(write: PayrollWrite): Promise<PayrollPayment> {
    const previous = pending.get(write.workerId)
    if (previous) {
      if (previous.inFlight && JSON.stringify(write) === previous.signature)
        return previous.inFlight
      return Promise.reject(new Error('上一笔请求结果未确认，请原样重试'))
    }
    const snapshot = structuredClone(write)
    const path =
      snapshot.kind === 'void'
        ? `/api/payroll/payments/${snapshot.paymentId}/void`
        : `/api/payroll/workers/${snapshot.workerId}/${snapshot.kind === 'opening' ? 'opening' : 'payments'}`
    const planned = createPlannedPostRequest<PayrollPayment>(
      path,
      snapshot.payload,
    )
    const record: PendingRequest = {
      everUnknown: false,
      signature: JSON.stringify(snapshot),
      value: { ...snapshot, busy: false, error: null },
      send: planned.send,
    }
    pending.set(snapshot.workerId, record)
    return send(record)
  }
  return {
    workers: (filter, signal) =>
      requestJson(withQuery('/api/payroll/workers', { ...filter }), { signal }),
    detail: (id, filter, signal) =>
      requestJson(withQuery(`/api/payroll/workers/${id}`, { ...filter }), {
        signal,
      }),
    entries: (id, filter, signal) =>
      requestJson(
        withQuery(`/api/payroll/workers/${id}/entries`, { ...filter }),
        { signal },
      ),
    payments: (id, filter, signal) =>
      requestJson(
        withQuery(`/api/payroll/workers/${id}/payments`, { ...filter }),
        { signal },
      ),
    preview: (id, body, signal) =>
      requestJson(`/api/payroll/workers/${id}/preview`, {
        method: 'POST',
        body,
        signal,
      }),
    opening: (workerId, payload) =>
      write({ kind: 'opening', workerId, payload }),
    pay: (workerId, payload) => write({ kind: 'payment', workerId, payload }),
    voidPayment: (workerId, paymentId, payload) =>
      write({ kind: 'void', workerId, paymentId, payload }),
    pending: (workerId) => pending.get(workerId)?.value ?? null,
    retry: (workerId) => {
      const record = pending.get(workerId)
      return record
        ? send(record)
        : Promise.reject(new Error('没有可恢复的工资请求'))
    },
    subscribe,
    getSnapshot: () => revision,
  }
}
export const payrollRepository = createPayrollRepository()
