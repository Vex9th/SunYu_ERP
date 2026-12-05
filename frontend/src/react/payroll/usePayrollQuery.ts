import { useEffect, useRef, useState } from 'react'
import { errorText } from '../shared'

/** 响应带查询身份；切换筛选的首帧也不会显示旧范围金额。 */
export function usePayrollQuery<T>(
  key: string,
  loader: (signal: AbortSignal) => Promise<T>,
) {
  const currentLoader = useRef(loader)
  currentLoader.current = loader
  const [reloadVersion, setReloadVersion] = useState(0)
  const identity = `${key}:${reloadVersion}`
  const [state, setState] = useState<{
    key: string
    data: T | null
    error: string | null
    loading: boolean
  }>({ key: '', data: null, error: null, loading: true })
  useEffect(() => {
    const controller = new AbortController()
    setState({ key: identity, data: null, error: null, loading: true })
    currentLoader.current(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted)
          setState({ key: identity, data, error: null, loading: false })
      },
      (cause) => {
        if (!controller.signal.aborted)
          setState({
            key: identity,
            data: null,
            error: errorText(cause),
            loading: false,
          })
      },
    )
    return () => controller.abort()
  }, [identity])
  return {
    data: state.key === identity ? state.data : null,
    error: state.key === identity ? state.error : null,
    loading: state.key !== identity || state.loading,
    reload: () => setReloadVersion((value) => value + 1),
  }
}
