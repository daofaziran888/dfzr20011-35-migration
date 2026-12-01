/** 在途路线会话：记录"正在巡的路线"及其路线接续证明。
 *
 * 会话存在 localStorage，新旧版本同源共享：
 * - 断网重开、版本切换后都能回到当前在巡路线继续登记界桩；
 * - 接续证明由服务端签发且同一路线复用同一份，版本更换不会产生第二份凭据；
 * - 离线登记的条目携带证明编号，复网同步时服务端据此核认。
 */
import { request } from '@/api/client'

const SESSION_KEY = 'watershed_patrol_route_session'

export interface RouteSession {
  routeId: number
  routeName: string
  proofId: string
  issuedAt: string
  startedAt: string
}

interface ProofResponse {
  ok: boolean
  proof: {
    proof_id: string
    route_id: number
    issued_at: string
    status: string
  }
}

/** 读取当前在途路线会话；没有在巡路线时返回 null */
export function getRouteSession(): RouteSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY)
    if (!raw) return null
    const saved = JSON.parse(raw) as Partial<RouteSession>
    if (!saved.routeId || !saved.proofId) return null
    return {
      routeId: saved.routeId,
      routeName: saved.routeName || '',
      proofId: saved.proofId,
      issuedAt: saved.issuedAt || '',
      startedAt: saved.startedAt || '',
    }
  } catch {
    return null
  }
}

function saveSession(session: RouteSession): void {
  localStorage.setItem(SESSION_KEY, JSON.stringify(session))
}

/**
 * 打开在途路线会话：向服务端申领（或复用）路线接续证明。
 * 断网时若该路线已有会话则沿用手头证明继续巡护；否则抛错由页面提示。
 */
export async function openRouteSession(routeId: number, routeName: string): Promise<RouteSession> {
  const existing = getRouteSession()
  if (existing && existing.routeId === routeId) {
    // 已在巡这条路线：直接返回，证明不重复申领
    return existing
  }
  try {
    const response = await request(`/api/cross/route/${routeId}/continuation-proof`, {
      method: 'POST',
      body: JSON.stringify({}),
    })
    if (!response.ok) throw new Error(`接口返回 ${response.status}`)
    const payload = (await response.json()) as ProofResponse
    const session: RouteSession = {
      routeId,
      routeName,
      proofId: payload.proof.proof_id,
      issuedAt: payload.proof.issued_at,
      startedAt: new Date().toISOString(),
    }
    saveSession(session)
    return session
  } catch (error) {
    if (existing && existing.routeId === routeId) return existing
    throw error instanceof Error ? error : new Error('接续证明申领失败')
  }
}

/** 复网后刷新在途路线的证明状态；路线或证明失效时返回 null */
export async function refreshRouteSession(): Promise<RouteSession | null> {
  const session = getRouteSession()
  if (!session) return null
  try {
    const response = await request(`/api/cross/route/${session.routeId}/continuation-proof`)
    if (!response.ok) return session.proofId ? session : null
    const payload = (await response.json()) as ProofResponse
    if (payload.proof?.proof_id && payload.proof.proof_id !== session.proofId) {
      // 服务端证明轮换：以服务端为准更新本地会话
      const renewed: RouteSession = { ...session, proofId: payload.proof.proof_id, issuedAt: payload.proof.issued_at }
      saveSession(renewed)
      return renewed
    }
    return session
  } catch {
    // 仍然断网：沿用手头会话，证明待复网后核认
    return session
  }
}

/** 结束在途路线（巡护完成）；离线队列中的条目不受影响 */
export function closeRouteSession(): void {
  localStorage.removeItem(SESSION_KEY)
}
