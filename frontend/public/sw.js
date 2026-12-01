/// <reference lib="webworker" />

/**
 * PWA Service Worker（v2）：版本化离线缓存与安全迁移。
 *
 * 迁移约定：
 * - 每个版本使用独立缓存（watershed-patrol-vN），安装时原子预缓存页壳；
 *   预缓存失败则安装失败，旧版本继续服役，断网重开后可再次尝试切换。
 * - 导航请求只回本版本缓存里的页壳，绝不跨版本拼合，
 *   新页壳配旧脚本导致界桩记录错列的情况不会发生。
 * - 旧版本缓存只读保留：旧页面引用的旧脚本/样式仍可命中，
 *   直到页面确认在途数据全部回传后发来 RETIRE_LEGACY 才清理。
 */
const CACHE_NAME = 'watershed-patrol-v2'
const CACHE_PREFIX = 'watershed-patrol-'

const STATIC_ASSETS = [
  '/',
  '/index.html',
]

function legacyCacheNames() {
  return caches.keys().then((names) =>
    names.filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
  )
}

function cacheStatus() {
  return legacyCacheNames().then((legacy) => ({
    type: 'CACHE_STATUS',
    current: CACHE_NAME,
    retained: legacy,
  }))
}

// 安装：原子预缓存页壳。任何资源拉取失败都会让安装整体失败，
// 浏览器保留旧 SW，不会出现"新缓存装到一半"被启用的状态。
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS))
    // 不自动 skipWaiting：是否有在途路线/待回传数据由页面判断，
    // 页面发来 SKIP_WAITING 后才切换，重开时可接着尝试。
  )
})

// 激活：接管客户端，但不在这里清理旧缓存——
// 旧页面可能还开着、在途路线可能还没回传完，清理由页面显式触发。
self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)

  // 只接管同源 GET；API 请求与离线回传直连网络
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) {
    return
  }
  if (url.pathname.startsWith('/api/')) {
    return
  }

  // 导航请求：网络优先，成功则回写本版本缓存；断网时只回本版本页壳。
  // 页壳与其引用的哈希资源始终同属一个版本，保证离线页面完整对应。
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response.ok) {
            const clone = response.clone()
            caches.open(CACHE_NAME).then((cache) => cache.put('/index.html', clone))
          }
          return response
        })
        .catch(() =>
          caches.open(CACHE_NAME).then((cache) =>
            cache.match('/index.html').then((cached) =>
              cached || new Response('离线状态', { status: 503 })
            )
          )
        )
    )
    return
  }

  // 构建产物（内容哈希命名，不可变）：缓存优先；本版本未命中时
  // 回查旧版本缓存（只读），保证后台旧页面的脚本样式仍可加载。
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        if (cached) return cached
        return legacyCacheNames()
          .then((legacy) => Promise.all(legacy.map((name) => caches.open(name))))
          .then((stores) => {
            let chain = Promise.resolve(undefined)
            for (const store of stores) {
              chain = chain.then((hit) => hit || store.match(event.request))
            }
            return chain
          })
          .then((legacyHit) => {
            if (legacyHit) return legacyHit
            return fetch(event.request).then((response) => {
              if (response.ok) {
                const clone = response.clone()
                caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone))
              }
              return response
            })
          })
      })
    )
    return
  }

  // 其余同源资源（开发模式模块、图片等）：网络优先，断网回退缓存
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok) {
          const clone = response.clone()
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone))
        }
        return response
      })
      .catch(() =>
        caches.match(event.request).then(
          (cached) => cached || new Response('离线状态', { status: 503 })
        )
      )
  )
})

// 页面消息：切换版本、查询缓存状态、确认清理旧缓存
self.addEventListener('message', (event) => {
  const data = event.data || {}
  const reply = (payload) => {
    if (event.source && 'postMessage' in event.source) event.source.postMessage(payload)
  }
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting()
    return
  }
  if (data.type === 'CACHE_STATUS') {
    cacheStatus().then(reply)
    return
  }
  if (data.type === 'RETIRE_LEGACY') {
    // 页面已确认在途数据全部回传，才清理旧版本缓存
    legacyCacheNames()
      .then((legacy) => Promise.all(legacy.map((name) => caches.delete(name))))
      .then(() => cacheStatus())
      .then(reply)
  }
})
