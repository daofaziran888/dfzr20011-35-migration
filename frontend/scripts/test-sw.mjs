/**
 * Service Worker 迁移行为测试（Node 模拟 Cache/事件，不起浏览器）。
 *
 * 验证需求要点：
 *  - 安装原子性：预缓存失败则整体失败，旧版本继续服役；
 *  - 版本对应：导航只回本版本页壳，绝不跨版本拼合（新页壳不配旧脚本）；
 *  - 旧缓存只读保留：旧页面的哈希资源仍可命中，清理由页面显式触发；
 *  - 状态可查：CACHE_STATUS 报告当前版本与保留的旧缓存。
 *
 * 运行：node scripts/test-sw.mjs
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

// ── Cache API 模拟 ──
class MockCache {
  constructor() { this.store = new Map() }
  static keyOf(req) {
    const raw = typeof req === 'string' ? req : req.url
    return new URL(raw, 'http://localhost').href
  }
  async addAll(urls) {
    for (const url of urls) {
      const res = await fetch(url) // 故意走全局 mock fetch：失败则整体拒绝
      if (!res.ok) throw new Error(`预缓存失败 ${url}`)
      this.store.set(MockCache.keyOf(url), res)
    }
  }
  async put(req, res) { this.store.set(MockCache.keyOf(req), res) }
  async match(req) { return this.store.get(MockCache.keyOf(req)) }
  async keys() { return [...this.store.keys()] }
}
const cacheStores = new Map()
globalThis.caches = {
  async open(name) {
    if (!cacheStores.has(name)) cacheStores.set(name, new MockCache())
    return cacheStores.get(name)
  },
  async match(req) {
    for (const store of cacheStores.values()) {
      const hit = await store.match(req)
      if (hit) return hit
    }
    return undefined
  },
  async keys() { return [...cacheStores.keys()] },
  async delete(name) { return cacheStores.delete(name) },
}

// ── 网络模拟：online 时按路由表应答，offline 时全部拒绝 ──
let online = true
const routes = new Map()
globalThis.fetch = async (input) => {
  const url = typeof input === 'string' ? input : input.url
  if (!online) throw new TypeError('fetch failed（离线）')
  const pathname = new URL(url, 'http://localhost').pathname
  const body = routes.get(pathname) ?? `net:${pathname}`
  return new Response(body, { status: 200 })
}

// ── Service Worker 全局模拟 ──
const listeners = {}
let skipWaitingCalls = 0
let claimCalls = 0
globalThis.self = {
  location: { origin: 'http://localhost' },
  addEventListener: (type, fn) => { listeners[type] = fn },
  skipWaiting: () => { skipWaitingCalls += 1 },
  clients: { claim: async () => { claimCalls += 1 } },
}

await import(path.join(here, '../public/sw.js') + `?t=${Date.now()}`)

let failures = 0
function check(label, cond, extra = '') {
  if (cond) console.log(`  ✓ ${label}`)
  else { failures += 1; console.error(`  ✗ ${label} ${extra}`) }
}
function req(url, mode = 'cors') { return { url: `http://localhost${url}`, method: 'GET', mode } }
function fetchEvent(request) {
  const event = { request }
  event.respondWith = (p) => { event.response = p }
  return event
}
function messageEvent(data) {
  const replies = []
  return { data, source: { postMessage: (p) => replies.push(p) }, replies }
}

// 预置旧版本缓存：v1 页壳 + v1 哈希脚本（模拟旧版离线应用已在服役）
const v1 = await caches.open('watershed-patrol-v1')
await v1.put('/index.html', new Response('v1 shell'))
await v1.put('/assets/index-OLD.js', new Response('v1 script'))

console.log('1) 安装原子性')
routes.set('/', 'v2 shell')
routes.set('/index.html', 'v2 shell')
let installEvent = { waitUntil(p) { this.done = p } }
listeners.install(installEvent)
await installEvent.done
check('预缓存成功后 v2 缓存含页壳', !!(await (await caches.open('watershed-patrol-v2')).match('/index.html')))
check('安装后不自动 skipWaiting（由页面按在途工作决定）', skipWaitingCalls === 0)

// 安装失败场景：新实例重新装载 sw，预缓存请求被拒
online = false
cacheStores.delete('watershed-patrol-v2')
await import(path.join(here, '../public/sw.js') + `?t=${Date.now()}x`)
installEvent = { waitUntil(p) { this.done = p } }
listeners.install(installEvent)
const installFailed = await installEvent.done.then(() => false, () => true)
check('断网时预缓存整体失败（不会装到一半被启用）', installFailed)
check('失败后 v2 缓存不含页壳', !(await (await caches.open('watershed-patrol-v2')).match('/index.html')))
online = true

console.log('2) 激活不清理旧缓存')
const activateEvent = { waitUntil(p) { this.done = p } }
listeners.activate(activateEvent)
await activateEvent.done
check('激活后接管客户端', claimCalls > 0)
check('旧版缓存 watershed-patrol-v1 仍保留', (await caches.keys()).includes('watershed-patrol-v1'))

console.log('3) 导航版本对应')
// 断网导航：只能回 v2 页壳（先补装成功的 v2）
routes.set('/index.html', 'v2 shell')
installEvent = { waitUntil(p) { this.done = p } }
listeners.install(installEvent)
await installEvent.done
online = false
let event = fetchEvent(req('/marker', 'navigate'))
listeners.fetch(event)
let res = await event.response
const offlineShell = await res.text()
check('断网导航回本版本 v2 页壳', offlineShell === 'v2 shell')
check('绝不回旧版 v1 页壳（不混搭新路由与旧页壳）', offlineShell !== 'v1 shell')
online = true
routes.set('/marker', 'v2 shell online')
event = fetchEvent(req('/marker', 'navigate'))
listeners.fetch(event)
res = await event.response
check('在线导航走网络取新页壳', (await res.text()) === 'v2 shell online')

console.log('4) 旧页面静态资源只读保留')
event = fetchEvent(req('/assets/index-OLD.js'))
listeners.fetch(event)
res = await event.response
check('v2 未命中的旧哈希脚本回查 v1 缓存', (await res.text()) === 'v1 script')
check('旧资源不回写进 v2 缓存（只读）', !(await (await caches.open('watershed-patrol-v2')).match('/assets/index-OLD.js')))
routes.set('/assets/index-NEW.js', 'v2 script')
event = fetchEvent(req('/assets/index-NEW.js'))
listeners.fetch(event)
res = await event.response
check('新版哈希脚本正常加载', (await res.text()) === 'v2 script')

console.log('5) 缓存状态与显式清理')
let msg = messageEvent({ type: 'CACHE_STATUS' })
listeners.message(msg)
await new Promise((r) => setTimeout(r, 10))
check('CACHE_STATUS 报告当前版本', msg.replies[0]?.current === 'watershed-patrol-v2', JSON.stringify(msg.replies))
check('CACHE_STATUS 报告保留的旧缓存', JSON.stringify(msg.replies[0]?.retained) === JSON.stringify(['watershed-patrol-v1']))
msg = messageEvent({ type: 'RETIRE_LEGACY' })
listeners.message(msg)
await new Promise((r) => setTimeout(r, 10))
check('页面确认后旧缓存被清理', !(await caches.keys()).includes('watershed-patrol-v1'))
check('清理后回执状态 retained 为空', JSON.stringify(msg.replies.at(-1)?.retained) === JSON.stringify([]))
msg = messageEvent({ type: 'SKIP_WAITING' })
listeners.message(msg)
check('页面可显式触发切换', skipWaitingCalls === 1)

console.log(failures === 0 ? '\n全部通过 ✅' : `\n${failures} 项未通过 ❌`)
process.exit(failures === 0 ? 0 : 1)
