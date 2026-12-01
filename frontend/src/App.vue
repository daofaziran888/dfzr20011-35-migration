<template>
  <div class="app-shell">
    <aside class="app-side">
      <h1 class="app-title">水域生态巡护记录</h1>
      <nav class="nav-list">
        <RouterLink v-for="item in navItems" :key="item.path" :to="item.path" class="nav-item">
          {{ item.label }}
        </RouterLink>
      </nav>
    </aside>
    <main class="app-main">
      <header class="app-head">
        <span class="head-desc">巡护员、监测员和河长在移动端中记录水域生态巡护路线、水质采样与岸线变化，支持离线工作、断网回传和现场照片归档。</span>
      </header>

      <div v-if="routeSession" class="route-session-banner" data-testid="route-session">
        <span>
          在途路线：{{ routeSession.routeName || `#${routeSession.routeId}` }}
          （接续证明 {{ routeSession.proofId }}）——断网重开、版本切换后可回到本路线继续登记界桩。
        </span>
      </div>

      <div v-if="showSwBanner" class="sw-banner" :data-phase="swPhase" data-testid="sw-banner">
        <span>{{ swNotice }}</span>
        <span class="sw-banner-actions">
          <button v-if="swPhase === 'ready' || swPhase === 'blocked'" class="btn" type="button" data-testid="sw-switch" @click="requestSwitch">
            {{ swPhase === 'blocked' ? '同步并切换' : '立即切换' }}
          </button>
          <button v-if="swPhase === 'idle'" class="btn" type="button" data-testid="sw-retry" @click="retryDownload">重试下载</button>
        </span>
      </div>
      <p v-if="cacheStatus && cacheStatus.retained.length" class="cache-note" data-testid="cache-note">
        旧版离线缓存（{{ cacheStatus.retained.join('、') }}）保留中：在途数据全部回传后自动清理，旧版页面仍可打开核对已办与未办。
      </p>

      <RouterView :key="$route.path" />
    </main>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'

import { cacheStatus, requestSwitch, retryDownload, swNotice, swPhase } from '@/utils/sw-updater'
import { getRouteSession, type RouteSession } from '@/utils/route-session'

const navItems = [{ label: "运营概览", path: "/" }, { label: "巡护路线", path: "/patrol_route" }, { label: "水质采样", path: "/water_sample" }, { label: "岸线变化", path: "/bankline" }, { label: "物种观察", path: "/species" }, { label: "气象观测", path: "/weather" }, { label: "现场影像", path: "/photo" }, { label: "污染事件", path: "/pollution" }, { label: "监测设备", path: "/device" }, { label: "离线同步", path: "/offline_sync" }, { label: "任务派发", path: "/dispatch" }, { label: "月度简报", path: "/report" }, { label: "整改督办", path: "/rectify" }, { label: "季度评估", path: "/season_report" }, { label: "本底调查", path: "/baseline" }, { label: "预警阈值", path: "/warning" }, { label: "巡护船艇", path: "/vehicle" }, { label: "协调会议", path: "/meeting" }, { label: "界桩标识", path: "/marker" }]

const routeSession = ref<RouteSession | null>(getRouteSession())

// 有切换进度或中断提示时显示横幅；下载中断回到 idle 后仍保留提示与重试入口
const showSwBanner = computed(
  () => swPhase.value !== 'unsupported' && (swPhase.value !== 'idle' || !!swNotice.value),
)

let sessionTimer: ReturnType<typeof setInterval> | null = null
onMounted(() => {
  // 定期重读在途路线会话（其他页面/标签可能开始或结束了巡护）
  sessionTimer = setInterval(() => {
    routeSession.value = getRouteSession()
  }, 3000)
})
onUnmounted(() => {
  if (sessionTimer) clearInterval(sessionTimer)
})
</script>
