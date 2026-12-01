/** Service Worker 版本切换协调：新版缓存就绪后，先办在途数据再切换。
 *
 * 状态机：
 * - idle：当前版本正常运行；
 * - downloading：新版缓存正在预取（断网中断会回到 idle，可重试）；
 * - ready：新版已就绪，等待切换（此时旧页面仍在旧版本上正常工作）；
 * - blocked：有待回传数据或在途路线，先同步再切换；
 * - switching：已通知新版接管，页面即将刷新。
 */
import { ref } from 'vue'

import { getPendingCount, syncOfflineQueue, isOnline } from './offline-queue'
import { getRouteSession } from './route-session'

export type SwPhase = 'idle' | 'downloading' | 'ready' | 'blocked' | 'switching' | 'unsupported'

export interface CacheStatus {
  current: string
  retained: string[]
}

export const swPhase = ref<SwPhase>('idle')
export const cacheStatus = ref<CacheStatus | null>(null)
export const swNotice = ref('')

let registration: ServiceWorkerRegistration | null = null

/** 是否还有在途工作（待回传数据或在巡路线）：用于旧缓存清理的保守判断 */
export function hasOngoingWork(): boolean {
  return getPendingCount() > 0 || getRouteSession() !== null
}

/** 是否还有未回传的离线数据：版本切换前先办妥这些数据 */
export function hasPendingSync(): boolean {
  return getPendingCount() > 0
}

function askCacheStatus(): void {
  const worker = navigator.serviceWorker?.controller
  if (!worker) return
  const channel = new MessageChannel()
  channel.port1.onmessage = (event) => {
    const data = event.data || {}
    if (data.type === 'CACHE_STATUS') {
      cacheStatus.value = { current: data.current, retained: data.retained || [] }
    }
  }
  worker.postMessage({ type: 'CACHE_STATUS' }, [channel.port2])
}

/** 在途数据全部回传后，通知 SW 清理旧版本缓存 */
export function retireLegacyCaches(): void {
  const worker = navigator.serviceWorker?.controller
  if (!worker) return
  const channel = new MessageChannel()
  channel.port1.onmessage = (event) => {
    const data = event.data || {}
    if (data.type === 'CACHE_STATUS') {
      cacheStatus.value = { current: data.current, retained: data.retained || [] }
    }
  }
  worker.postMessage({ type: 'RETIRE_LEGACY' }, [channel.port2])
}

/** 请求切换到新版本：有待回传数据先同步， sync 完成后再放行；
 * 在途路线会话随 localStorage 跨版本保留，不阻塞切换。 */
export async function requestSwitch(): Promise<void> {
  if (!registration?.waiting) {
    swPhase.value = 'idle'
    return
  }
  if (hasPendingSync()) {
    swPhase.value = 'blocked'
    if (isOnline()) {
      swNotice.value = '正在先回传在途离线数据…'
      await syncOfflineQueue()
    }
    if (hasPendingSync()) {
      swNotice.value = '仍有待回传数据，已暂缓切换；数据不会丢失，可稍后继续。'
      return
    }
  }
  swPhase.value = 'switching'
  swNotice.value = '正在切换到新版本…'
  registration.waiting.postMessage({ type: 'SKIP_WAITING' })
}

/** 重试被断网中断的新版下载 */
export async function retryDownload(): Promise<void> {
  if (!registration) return
  try {
    await registration.update()
  } catch {
    swNotice.value = '新版本下载仍未成功，将在恢复网络后自动重试。'
  }
}

function watchInstalling(worker: ServiceWorker): void {
  swPhase.value = 'downloading'
  swNotice.value = '新版本离线缓存下载中…'
  worker.addEventListener('statechange', () => {
    if (worker.state === 'installed' && navigator.serviceWorker.controller) {
      // 新版缓存已完整就绪；是否立即切换由 requestSwitch 按待回传数据决定
      swPhase.value = 'ready'
      swNotice.value = hasPendingSync()
        ? '新版本已就绪。当前有待回传数据，将先保留旧版本可用。'
        : '新版本已就绪，可以切换。'
    } else if (worker.state === 'redundant') {
      // 下载中断：保持现状，重开后可接着尝试切换
      swPhase.value = 'idle'
      swNotice.value = '新版本下载中断，当前工作不受影响，联网后可继续切换。'
    }
  })
}

/** 初始化 Service Worker 注册与版本切换协调 */
export function initSwUpdater(): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    swPhase.value = 'unsupported'
    return
  }

  navigator.serviceWorker
    .register('/sw.js')
    .then((reg) => {
      registration = reg

      // 重开页面时恢复切换进度：已就绪的新版继续等待用户处理
      if (reg.waiting && navigator.serviceWorker.controller) {
        swPhase.value = 'ready'
        swNotice.value = '新版本已就绪，可在处理完在途数据后切换。'
      }
      if (reg.installing) {
        watchInstalling(reg.installing)
      }

      reg.addEventListener('updatefound', () => {
        const worker = reg.installing
        if (worker) watchInstalling(worker)
      })

      // 新版接管后刷新页面，加载与缓存版本完全对应的新页壳
      let refreshing = false
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (refreshing) return
        refreshing = true
        window.location.reload()
      })

      askCacheStatus()
    })
    .catch(() => {
      // 静默失败，非关键功能
    })
}
