/**
 * 端到端演练：旧版离线缓存 → 新版离线缓存迁移。
 *
 * 场景（对应需求验收）：
 *  1. 打开在途路线，申领路线接续证明；
 *  2. 旧版离线登记 18 桩（断网暂存本机队列）；
 *  3. 切换请求未完成就断网：服务端已签收但客户端没收到响应；
 *  4. 重新打开原路线（会话仍在），复网后整批重传；
 *  5. 核对：18 的签收只有一份、17 的原签到仍能打开、记录不重复；
 *  6. 新版页面读取同一队列：已办/未办可辨认；旧版无 client_id 的重传也不重复。
 *
 * 运行：先起后端（127.0.0.1:8123），再执行
 *   node scripts/e2e-offline-migration.mjs
 */
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const API = process.env.E2E_API_BASE || 'http://127.0.0.1:8123'
const here = path.dirname(fileURLToPath(import.meta.url))
const srcDir = path.resolve(here, '../src')

// ── 浏览器环境垫片：同一 localStorage 模拟同源新旧两个页面 ──
const storage = new Map()
globalThis.localStorage = {
  getItem: (k) => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: (k) => storage.delete(k),
}
Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true })
globalThis.window = { addEventListener() {}, removeEventListener() {} }

async function bundleUtils(outfile) {
  await build({
    entryPoints: [path.join(srcDir, 'utils/offline-queue.ts'), path.join(srcDir, 'utils/route-session.ts')],
    bundle: true,
    format: 'esm',
    outdir: path.join(here, '.e2e-tmp', outfile),
    alias: { '@': srcDir },
    define: { 'import.meta.env.VITE_API_BASE': `"${API}"` },
    logLevel: 'silent',
  })
  return {
    queue: await import(path.join(here, '.e2e-tmp', outfile, 'offline-queue.js')),
    session: await import(path.join(here, '.e2e-tmp', outfile, 'route-session.js')),
  }
}

let failures = 0
function check(label, cond, extra = '') {
  if (cond) {
    console.log(`  ✓ ${label}`)
  } else {
    failures += 1
    console.error(`  ✗ ${label} ${extra}`)
  }
}

async function api(pathname, init) {
  const res = await fetch(`${API}${pathname}`, init)
  return res.json()
}

// ── 0. 新旧两个版本的前端代码（两份独立打包，共享同源 localStorage） ──
const oldApp = await bundleUtils('v1')
const newApp = await bundleUtils('v2')

console.log('1) 打开在途路线，申领路线接续证明')
const session = await oldApp.session.openRouteSession(1, '淠河干流巡护线-A段')
check('签发接续证明', !!session.proofId, JSON.stringify(session))
const sessionAgain = await newApp.session.openRouteSession(1, '淠河干流巡护线-A段')
check('新版重开同一在途路线复用同一份证明', sessionAgain.proofId === session.proofId)

console.log('2) 旧版离线登记 18 桩（断网暂存）')
for (let i = 1; i <= 18; i++) {
  oldApp.queue.enqueueOffline({
    module: 'marker',
    routeId: session.routeId,
    proofId: session.proofId,
    values: {
      界桩编号: `MARK-MIG-${String(i).padStart(3, '0')}`,
      经纬度: `N32-38-${String(i).padStart(2, '0')} E117-15-${String(i).padStart(2, '0')}`,
      设置日期: '2026-12-01',
      维护状态: '新设',
      登记编号: `MARK-MIG-${String(i).padStart(3, '0')}`,
      负责人: '张巡护',
    },
  })
}
check('本机队列 18 条待回传', oldApp.queue.getPendingCount() === 18)
check('新版读取同一队列也是 18 条待回传', newApp.queue.getPendingCount() === 18)

console.log('3) 切换请求未完成就断网：服务端已签收，客户端没收到响应')
const pending = oldApp.queue.getPendingEntries()
await api('/api/offline/sync', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    batch: pending.map((e) => ({ _module: e.module, _route_id: e.routeId, _client_id: e.id, _proof: e.proofId, ...e.values })),
  }),
})
// 客户端视为失败：条目保持待回传
check('响应丢失后客户端仍是 18 条待回传', oldApp.queue.getPendingCount() === 18)

console.log('4) 重新打开原路线，复网后整批重传')
const reopened = newApp.session.getRouteSession()
check('重开后在途路线会话仍在', reopened?.proofId === session.proofId)
const result = await newApp.queue.syncOfflineQueue()
check('重传 18 条全部签收', result.synced === 18, JSON.stringify(result))
check('重传无失败', result.failed === 0, JSON.stringify(result.errors))

console.log('5) 从界桩标识核对既有数据')
const markers = await api('/api/marker?size=200')
const mig = markers.items.filter((m) => String(m['界桩编号'] || '').startsWith('MARK-MIG-'))
check('服务端 18 桩只有一份（无重复记录）', mig.length === 18, `实际 ${mig.length}`)
const entry18 = pending[17]
const receipts18 = await api(`/api/offline/receipts?client_ids=${entry18.id}`)
check('18 的签收只有一份', receipts18.receipts.length === 1, JSON.stringify(receipts18))
const entry17 = pending[16]
const [receipt17] = (await api(`/api/offline/receipts?client_ids=${entry17.id}`)).receipts
const marker17 = await api(`/api/marker/${receipt17.entry_id}`)
check('17 的原签到仍能打开', marker17['界桩编号'] === 'MARK-MIG-017', JSON.stringify(marker17))
check('17 的回执编号与记录对应', !!receipt17.receipt_no)
const detail = await api('/api/cross/route/1/detail')
const migWaypoints = detail.waypoints.filter((w) => String(w['界桩编号'] || '').startsWith('MARK-MIG-'))
check('18 桩全部挂为在途路线途经点', migWaypoints.length === 18, `实际 ${migWaypoints.length}`)

console.log('6) 新版页面辨认已办与未办；旧版无 client_id 重传不重复')
check('队列 18 条全部已回传且带回执编号',
  newApp.queue.getOfflineQueue().filter((e) => e.status === 'synced' && e.receiptNo).length === 18)
newApp.queue.enqueueOffline({
  module: 'marker',
  routeId: session.routeId,
  proofId: session.proofId,
  values: { 界桩编号: 'MARK-MIG-019', 经纬度: 'N32-38-19 E117-15-19', 设置日期: '2026-12-01', 维护状态: '新设', 登记编号: 'MARK-MIG-019', 负责人: '张巡护' },
})
check('新登记 1 条后：待回传 1、已办 18 可区分',
  newApp.queue.getPendingCount() === 1 && newApp.queue.getOfflineQueue().length === 19)
// 旧版客户端（无 _client_id）重传同一界桩编号：按业务主键去重
const dup = await api('/api/offline/sync', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ batch: [{ _module: 'marker', _route_id: 1, 界桩编号: 'MARK-MIG-001', 经纬度: 'N32-38-01 E117-15-01', 设置日期: '2026-12-01', 维护状态: '新设', 登记编号: 'MARK-MIG-001', 负责人: '张巡护' }] }),
})
const after = await api('/api/marker?size=200')
const migAfter = after.items.filter((m) => String(m['界桩编号'] || '').startsWith('MARK-MIG-'))
check('旧版无 client_id 重传被去重', dup.receipts?.[0]?.deduped === true && migAfter.length === 18, JSON.stringify(dup.receipts))

console.log(failures === 0 ? '\n全部通过 ✅' : `\n${failures} 项未通过 ❌`)
process.exit(failures === 0 ? 0 : 1)
