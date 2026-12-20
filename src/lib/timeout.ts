import {redactUrl} from './redact'

export function isTimeoutError(error: unknown): boolean {
    return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
}

export function createTimeoutError(url: string, timeoutMs: number): Error {
    const error = new Error(`Request timed out after ${timeoutMs}ms: ${redactUrl(url)}`)
    error.name = 'TimeoutError'
    return error
}

export function abortableTimeout(timeoutMs: number): { signal: AbortSignal; clear: () => void } {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    return {signal: controller.signal, clear: () => clearTimeout(timer)}
}

/**
 * 把响应体读取绑定到同一个超时计时器。
 *
 * 只对 `fetch()` 返回的 Response 包一层可取消的流：响应头到达后计时器不能停，
 * 直到响应体读完 / 出错 / 被取消才释放；超时触发时底层 fetch 的 body 读取会被
 * abort，这里把该错误统一转成 `TimeoutError`。
 */
export function withResponseTimeout(
    response: Response,
    signal: AbortSignal,
    clear: () => void,
    timeoutMs: number,
    url: string,
): Response {
    if (!response.body) {
        clear()
        return response
    }

    const reader = response.body.getReader()
    let released = false
    let removeAbortListener: (() => void) | undefined
    const release = () => {
        if (released) return
        released = true
        removeAbortListener?.()
        clear()
    }

    const abortPromise = new Promise<never>((_, reject) => {
        const fail = () => reject(createTimeoutError(url, timeoutMs))
        if (signal.aborted) {
            fail()
            return
        }
        signal.addEventListener('abort', fail, {once: true})
        removeAbortListener = () => signal.removeEventListener('abort', fail)
    })
    // abortPromise 可能在 caller 尚未读取 body 时先 reject，避免触发 unhandled rejection
    abortPromise.catch(() => undefined)

    const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
            try {
                const readPromise = reader.read()
                readPromise.catch(() => undefined)
                const {done, value} = await Promise.race([readPromise, abortPromise])
                if (done) {
                    release()
                    controller.close()
                    return
                }
                controller.enqueue(value)
            } catch (error) {
                release()
                void reader.cancel().catch(() => undefined)
                try {
                    controller.error(signal.aborted ? createTimeoutError(url, timeoutMs) : error)
                } catch {
                    /* stream already closed/cancelled */
                }
            }
        },
        async cancel(reason) {
            release()
            try {
                await reader.cancel(reason)
            } catch {
                /* ignore */
            }
        },
    })

    return new Response(stream, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
    })
}

export async function fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs = 8_000,
): Promise<Response> {
    const timeout = abortableTimeout(timeoutMs)
    const external = init.signal ?? undefined
    let fetchSignal = timeout.signal
    let detachExternal: (() => void) | undefined

    if (external) {
        if (external.aborted) {
            timeout.clear()
            const error = new Error('The operation was aborted')
            error.name = 'AbortError'
            throw error
        }
        const controller = new AbortController()
        const abort = () => controller.abort()
        external.addEventListener('abort', abort, {once: true})
        timeout.signal.addEventListener('abort', abort, {once: true})
        detachExternal = () => {
            external.removeEventListener('abort', abort)
            timeout.signal.removeEventListener('abort', abort)
        }
        fetchSignal = controller.signal
    }

    const release = () => {
        timeout.clear()
        detachExternal?.()
    }

    try {
        const response = await fetch(url, {...init, signal: fetchSignal})
        return withResponseTimeout(response, timeout.signal, release, timeoutMs, url)
    } catch (error) {
        release()
        if (external?.aborted) throw error instanceof Error ? error : new Error(String(error))
        if (isTimeoutError(error) || timeout.signal.aborted) throw createTimeoutError(url, timeoutMs)
        throw error
    }
}

/** Node / Bun 后台任务：不阻塞退出，且只在常驻进程里有意义 */
export function scheduleUnrefRepeat(
    run: () => void | Promise<void>,
    intervalMs: number,
    delayMs = 0,
): void {
    setTimeout(() => void run(), delayMs).unref?.()
    setInterval(() => void run(), intervalMs).unref?.()
}
