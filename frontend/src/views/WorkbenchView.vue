<template>
  <section class="page" :data-module="meta.key">
    <header class="page-head">
      <div>
        <h2>{{ meta.name }}</h2>
        <p class="page-desc">{{ meta.desc }}</p>
      </div>
      <div class="page-actions">
        <span v-if="!onlineStatus" class="offline-badge" data-testid="offline-indicator">离线模式</span>
        <button
          v-if="pendingCount > 0"
          class="btn"
          data-testid="sync-now"
          type="button"
          :disabled="!onlineStatus"
          :title="onlineStatus ? '回传离线暂存数据' : '恢复网络后可回传'"
          @click="triggerSync"
        >
          同步离线数据({{ pendingCount }})
        </button>
        <button class="btn primary" data-testid="open-create" type="button" @click="openCreate">
          登记{{ meta.entity }}
        </button>
        <button class="btn" data-testid="export" type="button" @click="exportRows">
          导出{{ meta.name }}清单
        </button>
      </div>
    </header>

    <div v-if="meta.key === 'patrol_route' && routeSession" class="route-session-panel" data-testid="route-session-panel">
      <span>
        正在巡：{{ routeSession.routeName || `#${routeSession.routeId}` }}
        （接续证明 {{ routeSession.proofId }}）。断网可继续登记界桩，复网后凭证明核认回传。
      </span>
      <button class="btn ghost" type="button" data-testid="close-session" @click="endRouteSession">结束在途路线</button>
    </div>

    <div class="stat-row">
      <article v-for="item in stats" :key="item.label" class="stat-card">
        <span class="stat-label">{{ item.label }}</span>
        <strong class="stat-value">{{ item.value }}</strong>
      </article>
    </div>

    <p class="status-legend">
      <span v-for="item in statusSummary" :key="item.status" class="legend-item">
        {{ item.status }}：{{ item.count }}
      </span>
    </p>

    <form class="filter-bar" @submit.prevent="reload">
      <label v-for="field in filterFields" :key="field" class="filter-item">
        <span>{{ field }}</span>
        <input v-model="filters[field]" :data-testid="`filter-${field}`" :placeholder="`按${field}检索`" />
      </label>
      <button class="btn" data-testid="query" type="submit">查询</button>
      <button class="btn ghost" data-testid="reset" type="button" @click="resetFilters">重置条件</button>
    </form>

    <div class="table-scroll"><table class="data-table">
      <thead>
        <tr>
          <th v-for="column in meta.fields" :key="column">{{ column }}</th>
          <th>当前状态</th>
          <th>可执行动作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in rows" :key="String(row.id)" :data-testid="`row-${row.id}`" :data-status="String(row.status)">
          <td v-for="column in meta.fields" :key="column">{{ row[column] ?? '—' }}</td>
          <td>{{ row.status }}</td>
          <td class="row-actions">
            <button
              v-if="meta.key === 'patrol_route'"
              class="link"
              type="button"
              :data-testid="`session-${row.id}`"
              @click="beginRouteSession(row)"
            >
              接续巡护
            </button>
            <button
              v-for="action in meta.actions"
              :key="action"
              class="link"
              type="button"
              :data-testid="`action-${row.id}-${action}`"
              @click="runAction(action, row)"
            >
              {{ action }}
            </button>
          </td>
        </tr>
        <tr v-if="!rows.length">
          <td :colspan="meta.fields.length + 2" class="empty-state">
            暂无{{ meta.name }}数据，可先登记{{ meta.entity }}
          </td>
        </tr>
      </tbody>
    </table></div>

    <div v-if="moduleOfflineEntries.length" class="offline-panel" data-testid="offline-panel">
      <h3>本机离线登记（{{ meta.name }}）</h3>
      <table class="data-table">
        <thead>
          <tr>
            <th>登记内容</th>
            <th>登记时间</th>
            <th>办理状态</th>
            <th>签收回执</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="entry in moduleOfflineEntries" :key="entry.id" :data-testid="`offline-${entry.id}`">
            <td>{{ summarize(entry) }}</td>
            <td>{{ entry.createdAt.slice(0, 19).replace('T', ' ') }}</td>
            <td>
              <span v-if="entry.status === 'synced'" class="receipt-done">已回传</span>
              <span v-else class="receipt-pending">待回传</span>
            </td>
            <td>{{ entry.receiptNo || '—' }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-if="showCreate" class="modal-backdrop" data-testid="create-modal">
      <form class="modal" @submit.prevent="submitCreate">
        <h3>登记{{ meta.entity }}</h3>
        <p v-if="routeSession && attachesToRoute" class="proof-note" data-testid="proof-note">
          将挂到在途路线「{{ routeSession.routeName || `#${routeSession.routeId}` }}」，凭接续证明 {{ routeSession.proofId }} 核认。
        </p>
        <label v-for="field in meta.fields" :key="field" class="create-field">
          <span>{{ field }}</span>
          <input v-model="createValues[field]" :data-testid="`create-${field}`" :required="meta.fields.slice(0, 3).includes(field)" />
        </label>
        <div class="page-actions">
          <button class="btn" type="button" @click="showCreate = false">取消</button>
          <button class="btn primary" data-testid="submit-create" type="submit" :disabled="creating">
            {{ creating ? '提交中…' : '确认登记' }}
          </button>
        </div>
      </form>
    </div>

    <footer class="page-foot">
      <span>共 {{ total }} 条{{ meta.name }}记录</span>
      <span v-if="errorMessage" class="error-text">{{ errorMessage }}</span>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'

import {
  createEntry,
  downloadEntries,
  listEntries,
  moduleMeta,
  runAction as applyAction,
} from '@/api/backend-service'
import type { EntryRow } from '@/data/types'
import {
  enqueueOffline,
  isOnline,
  getOfflineQueue,
  getPendingCount,
  syncOfflineQueue,
  type OfflineEntry,
} from '@/utils/offline-queue'
import {
  closeRouteSession,
  getRouteSession,
  openRouteSession,
  refreshRouteSession,
  type RouteSession,
} from '@/utils/route-session'
import { retireLegacyCaches } from '@/utils/sw-updater'

const props = defineProps<{ moduleKey: string }>()
const meta = moduleMeta(props.moduleKey)
const rows = ref<EntryRow[]>([])
const total = ref(0)
const errorMessage = ref('')
const filters = ref<Record<string, string>>({})
const filterFields = meta.fields.slice(0, 3)
const showCreate = ref(false)
const creating = ref(false)
const createValues = ref<Record<string, string>>({})
const onlineStatus = ref(isOnline())
const offlineEntries = ref<OfflineEntry[]>([])
const routeSession = ref<RouteSession | null>(getRouteSession())

// 在途路线会话下，这些模块的离线登记携带路线与接续证明
const ROUTE_LINKED_MODULES = ['marker', 'water_sample', 'species']
const attachesToRoute = computed(() => ROUTE_LINKED_MODULES.includes(meta.key))

const pendingCount = computed(() => offlineEntries.value.filter((e) => e.status !== 'synced').length)
const moduleOfflineEntries = computed(() =>
  offlineEntries.value.filter((e) => e.module === meta.key),
)

const stats = computed(() => [
  { label: meta.metrics[0], value: total.value },
  { label: meta.metrics[1], value: rows.value.filter((row) => row.status === meta.statuses[1]).length },
  {
    label: meta.metrics[2],
    value: rows.value.filter((row) => row.status === (meta.statuses.includes('已确认') ? '已确认' : meta.statuses[meta.statuses.length - 1])).length,
  },
])
const statusSummary = computed(() =>
  meta.statuses.map((status) => ({
    status,
    count: rows.value.filter((row) => String(row.status) === status).length,
  })),
)

function refreshOfflineState() {
  offlineEntries.value = getOfflineQueue()
  routeSession.value = getRouteSession()
}

function summarize(entry: OfflineEntry): string {
  const firstField = meta.fields[0]
  const main = entry.values[firstField] || Object.values(entry.values)[0] || entry.id
  const regNo = entry.values['登记编号']
  return regNo && regNo !== main ? `${main}（${regNo}）` : String(main)
}

function resetFilters() {
  filters.value = {}
  void reload()
}

async function exportRows() {
  errorMessage.value = ''
  try {
    await downloadEntries(meta.key, filters.value)
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '导出失败'
  }
}

function openCreate() {
  createValues.value = Object.fromEntries(meta.fields.map((field) => [field, '']))
  errorMessage.value = ''
  showCreate.value = true
}

async function submitCreate() {
  creating.value = true
  errorMessage.value = ''
  try {
    // 离线模式：暂存到本地队列；在途路线的模块携带路线与接续证明
    if (!onlineStatus.value) {
      const session = attachesToRoute.value ? routeSession.value : null
      enqueueOffline({
        module: meta.key,
        routeId: session?.routeId,
        proofId: session?.proofId,
        values: { ...createValues.value },
      })
      showCreate.value = false
      refreshOfflineState()
      errorMessage.value = session
        ? `已暂存至离线队列（在途路线证明 ${session.proofId}），恢复网络后自动同步`
        : '已暂存至离线队列，恢复网络后自动同步'
      creating.value = false
      return
    }
    const result = await createEntry(meta.key, createValues.value)
    if (!result.ok) throw new Error(result.message)
    showCreate.value = false
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '登记失败'
  } finally {
    creating.value = false
  }
}

async function runAction(action: string, row: EntryRow) {
  errorMessage.value = ''
  try {
    const result = await applyAction(meta.key, Number(row.id), action)
    if (!result.ok) throw new Error(result.message)
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '操作失败'
  }
}

async function beginRouteSession(row: EntryRow) {
  errorMessage.value = ''
  try {
    const session = await openRouteSession(Number(row.id), String(row['路线名称'] || ''))
    routeSession.value = session
    errorMessage.value = `已在巡「${session.routeName || session.routeId}」，接续证明 ${session.proofId}`
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '接续证明申领失败'
  }
}

function endRouteSession() {
  closeRouteSession()
  routeSession.value = null
  // 在途路线结束且队列已清空时，可以清理旧版缓存
  if (getPendingCount() === 0) retireLegacyCaches()
}

let requestNumber = 0
async function reload() {
  const current = ++requestNumber
  errorMessage.value = ''
  try {
    const payload = await listEntries(meta.key, filters.value)
    if (current !== requestNumber) return
    rows.value = payload.items
    total.value = payload.total
  } catch (error) {
    if (current === requestNumber) errorMessage.value = error instanceof Error ? error.message : '业务列表读取失败'
  }
}

async function triggerSync() {
  errorMessage.value = ''
  try {
    const result = await syncOfflineQueue()
    refreshOfflineState()
    if (result.synced > 0) {
      await reload()
    }
    if (result.failed > 0) {
      errorMessage.value = `同步完成：成功${result.synced}条，失败${result.failed}条`
    } else if (result.synced > 0) {
      errorMessage.value = `已回传 ${result.synced} 条，签收回执可在下方离线登记中核对`
    }
    // 队列清空且没有在途路线时，通知 SW 清理旧版缓存
    if (getPendingCount() === 0 && !getRouteSession()) retireLegacyCaches()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '同步失败'
  }
}

let checkInterval: ReturnType<typeof setInterval> | null = null

onMounted(() => {
  reload()
  refreshOfflineState()
  // 重开在途路线时在线核验一次接续证明（断网则沿用手头证明）
  if (routeSession.value && onlineStatus.value) {
    void refreshRouteSession().then((session) => {
      routeSession.value = session
    })
  }
  // 定期检查在线状态和队列
  checkInterval = setInterval(() => {
    onlineStatus.value = isOnline()
    refreshOfflineState()
  }, 3000)
})

onUnmounted(() => {
  if (checkInterval) {
    clearInterval(checkInterval)
    checkInterval = null
  }
})
</script>
