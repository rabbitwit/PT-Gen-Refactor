/**
 * 安全访问 localStorage。
 *
 * 隐私模式、禁用 Cookie 或存储配额耗尽时，访问 localStorage 可能直接抛出
 * SecurityError / QuotaExceededError；这里统一降级为内存中的无操作，避免
 * 应用初始化或主题/语言切换时崩溃。
 */
export function readLocalStorage(key) {
    try {
        return globalThis.localStorage?.getItem(key) ?? null
    } catch {
        return null
    }
}

export function writeLocalStorage(key, value) {
    try {
        globalThis.localStorage?.setItem(key, value)
    } catch {
        /* 存储不可用时忽略，仅影响偏好持久化 */
    }
}
