/** 离线同步队列：localStorage 暂存未同步数据，在线时批量回传。
 *
 * 迁移约定（新旧版本共用同一份队列，换版本不丢数据）：
 * - 每条离线条目有稳定 id（client_id），服务端按它幂等签收，
 *   重复回传只落一条记录、只出一份回执；
 * - 已回传的条目保留在队列里并标记回执编号，新旧版本都能辨认已办与未办；
 * - 在途路线的条目携带路线接续证明（proofId），复网后据此核认。
 */
import { request } from '@/api/client'

const OFFLINE_KEY = 'watershed_patrol_offline_queue'
const SYNC_STATUS_KEY = 'watershed_patrol_sync_status'

export interface OfflineEntry {
  id: string // uuid，服务端幂等签收键
  module: string
  routeId?: number
  proofId?: string // 路线接续证明编号
  values: Record<string, string>
  createdAt: string
  status: 'pending' | 'synced'
  receiptNo?: string // 服务端签收回执编号
  entryId?: number // 服务端落库后的记录 id
  syncedAt?: string
}

export interface SyncReceipt {
  client_id: string
  module: string
  entry_id: number
  receipt_no: string
  proof_id?: string | null
  created_at?: string
  deduped: boolean
}

export interface SyncStatus {
  lastSyncTime: string | null
  pendingCount: number
  totalSynced: number
  totalFailed: number
  lastError: string | null
  isOnline: boolean
}

/** 获取当前在线状态 */
export function isOnline(): boolean {
  return typeof navigator !== 'undefined' ? navigator.onLine : true
}

/** 旧版本写入的条目没有 status 字段，读取时归一化为待回传 */
function normalize(raw: Partial<OfflineEntry> & { id: string }): OfflineEntry {
  return {
    module: raw.module || '',
    values: raw.values || {},
    createdAt: raw.createdAt || new Date().toISOString(),
    ...raw,
    status: raw.status === 'synced' ? 'synced' : 'pending',
  }
}

/** 获取离线队列（含已回传条目，用于辨认已办与未办） */
export function getOfflineQueue(): OfflineEntry[] {
  try {
    const raw = localStorage.getItem(OFFLINE_KEY)
    if (!raw) return []
    return (JSON.parse(raw) as Array<Partial<OfflineEntry> & { id: string }>).map(normalize)
  } catch {
    return []
  }
}

/** 待回传条目 */
export function getPendingEntries(): OfflineEntry[] {
  return getOfflineQueue().filter((e) => e.status !== 'synced')
}

/** 待回传条数 */
export function getPendingCount(): number {
  return getPendingEntries().length
}

/** 获取同步状态 */
export function getSyncStatus(): SyncStatus {
  try {
    const raw = localStorage.getItem(SYNC_STATUS_KEY)
    if (raw) {
      const saved = JSON.parse(raw) as Partial<SyncStatus>
      return {
        lastSyncTime: saved.lastSyncTime || null,
        pendingCount: saved.pendingCount || 0,
        totalSynced: saved.totalSynced || 0,
        totalFailed: saved.totalFailed || 0,
        lastError: saved.lastError || null,
        isOnline: isOnline(),
      }
    }
  } catch { /* ignore */ }
  return {
    lastSyncTime: null,
    pendingCount: 0,
    totalSynced: 0,
    totalFailed: 0,
    lastError: null,
    isOnline: isOnline(),
  }
}

/** 保存同步状态 */
function saveSyncStatus(status: Partial<SyncStatus>): void {
  const current = getSyncStatus()
  const merged = { ...current, ...status }
  localStorage.setItem(SYNC_STATUS_KEY, JSON.stringify(merged))
}

function saveQueue(queue: OfflineEntry[]): void {
  localStorage.setItem(OFFLINE_KEY, JSON.stringify(queue))
  saveSyncStatus({ pendingCount: queue.filter((e) => e.status !== 'synced').length })
}

/** 添加到离线队列（断网时使用） */
export function enqueueOffline(entry: Omit<OfflineEntry, 'id' | 'createdAt' | 'status'>): OfflineEntry {
  const queue = getOfflineQueue()
  const id = crypto.randomUUID ? crypto.randomUUID() : `offline_${Date.now()}_${Math.random().toString(36).slice(2)}`
  const saved: OfflineEntry = {
    ...entry,
    id,
    createdAt: new Date().toISOString(),
    status: 'pending',
  }
  queue.push(saved)
  saveQueue(queue)
  return saved
}

/** 按服务端回执把条目标记为已回传（条目保留，可回查回执编号） */
function applyReceipts(receipts: SyncReceipt[]): number {
  if (!receipts.length) return 0
  const byClientId = new Map(receipts.map((r) => [r.client_id, r]))
  const queue = getOfflineQueue()
  let marked = 0
  const syncedAt = new Date().toISOString()
  for (const entry of queue) {
    const receipt = byClientId.get(entry.id)
    if (receipt && entry.status !== 'synced') {
      entry.status = 'synced'
      entry.receiptNo = receipt.receipt_no
      entry.entryId = receipt.entry_id
      entry.syncedAt = syncedAt
      marked += 1
    }
  }
  if (marked > 0) saveQueue(queue)
  return marked
}

/** 批量同步离线队列到后端；服务端按 client_id 幂等签收，重复同步不会产生重复记录 */
export async function syncOfflineQueue(): Promise<{
  synced: number
  failed: number
  errors: string[]
}> {
  const pending = getPendingEntries()
  if (pending.length === 0) {
    return { synced: 0, failed: 0, errors: [] }
  }

  // 构造批量数据：_client_id 是幂等键，_proof 是路线接续证明
  const batch = pending.map((entry) => ({
    _module: entry.module,
    _route_id: entry.routeId,
    _client_id: entry.id,
    _proof: entry.proofId,
    ...entry.values,
  }))

  try {
    const response = await request('/api/offline/sync', {
      method: 'POST',
      body: JSON.stringify({ batch }),
    })
    const result = await response.json()

    let marked = 0
    if (Array.isArray(result.receipts)) {
      marked = applyReceipts(result.receipts as SyncReceipt[])
    } else if (result.synced > 0) {
      // 兼容旧服务端：没有逐条回执时按顺序标记前 N 条
      const queue = getOfflineQueue()
      const syncedAt = new Date().toISOString()
      let remain = Math.min(result.synced, queue.length)
      for (const entry of queue) {
        if (remain <= 0) break
        if (entry.status !== 'synced') {
          entry.status = 'synced'
          entry.syncedAt = syncedAt
          remain -= 1
          marked += 1
        }
      }
      if (marked > 0) saveQueue(queue)
    }

    saveSyncStatus({
      lastSyncTime: new Date().toISOString(),
      totalSynced: getSyncStatus().totalSynced + (result.synced || 0),
      totalFailed: getSyncStatus().totalFailed + (result.failed || 0),
      lastError: result.errors?.length ? result.errors[0] : null,
    })

    return {
      synced: result.synced ?? marked,
      failed: result.failed || 0,
      errors: result.errors || [],
    }
  } catch (error) {
    // 请求未送达或响应丢失：条目保持待回传，下次重传由服务端幂等去重
    const msg = error instanceof Error ? error.message : '同步请求失败'
    saveSyncStatus({
      lastError: msg,
      totalFailed: getSyncStatus().totalFailed + pending.length,
    })
    return { synced: 0, failed: pending.length, errors: [msg] }
  }
}

/** 监听网络状态变化，自动触发同步 */
export function setupAutoSync(): void {
  if (typeof window === 'undefined') return

  const handleOnline = async () => {
    saveSyncStatus({ isOnline: true })
    if (getPendingCount() > 0) {
      console.log(`[离线同步] 恢复在线，尝试同步 ${getPendingCount()} 条数据`)
      await syncOfflineQueue()
    }
  }

  const handleOffline = () => {
    saveSyncStatus({ isOnline: false })
    console.log('[离线同步] 网络已断开，数据将暂存本地')
  }

  window.addEventListener('online', handleOnline)
  window.addEventListener('offline', handleOffline)
}
