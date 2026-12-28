// net-guard.js — 出站地址安全校验（缓解 SSRF 与「改地址即外发已有凭据」）
// 规则：只允许 http/https；默认禁止把凭据请求发往本机、内网、链路本地与云元数据地址；
// 域名会先做 DNS 解析再判断，全部记录都必须是公网地址。
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

const BLOCKED_NAMES = new Set([
  'localhost', 'localhost.localdomain', 'metadata', 'metadata.google.internal',
  'instance-data', 'instance-data.ec2.internal', 'metadata.azure.com',
])

function v4Private (ip) {
  const p = ip.split('.').map((x) => Number(x))
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = p
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 192 && b === 0 && p[2] === 0) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true
  return false
}

export function isPrivateIp (raw) {
  const ip = String(raw || '').replace(/^\[|\]$/g, '').split('%')[0].toLowerCase()
  if (!ip) return true
  const fam = isIP(ip)
  if (fam === 4) return v4Private(ip)
  if (fam === 6) {
    if (ip === '::' || ip === '::1') return true
    // 默认只放行全球单播地址 2000::/3；其它特殊 IPv6 地址（含 ::ffff: 映射、fc00::/7、fe80::/10、ff00::/8）均不发送凭据。
    const parts = ip.split(':')
    const h0 = parseInt(parts[0] || '0', 16)
    if ((h0 & 0xe000) !== 0x2000) return true
    const h1 = parts[1] === '' ? 0 : parseInt(parts[1] || '0', 16)
    if (h0 === 0x2001 && (h1 === 0x0db8 || h1 === 0x0000)) return true // 文档地址 2001:db8::/32（含前导零）与 Teredo 2001::/32
    if (h0 === 0x2002) return true // 6to4 2002::/16
    return false
  }
  return true
}

export function isPrivateHost (rawHost) {
  const host = String(rawHost || '').trim().replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '')
  if (!host) return true
  if (BLOCKED_NAMES.has(host)) return true
  if (host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true
  if (isIP(host)) return isPrivateIp(host)
  if (/^[\d.]+$/.test(host)) return true
  if (/^(0x[0-9a-f]+|\d+)$/.test(host)) return true
  return false
}

/** 校验出站基址；返回 { ok, url } 或 { ok:false, code, message } */
export async function guardOutboundUrl (rawUrl, { allowPrivate = false } = {}) {
  let u
  try { u = new URL(String(rawUrl || '')) } catch {
    return { ok: false, code: 'invalid_base_url', message: '接口地址不合法：需以 http:// 或 https:// 开头' }
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, code: 'invalid_base_url', message: '接口地址只支持 http:// 或 https://' }
  }
  if (u.username || u.password) {
    return { ok: false, code: 'private_address_blocked', message: '接口地址不允许在 URL 中携带用户名或密码' }
  }
  if (allowPrivate) return { ok: true, url: u }
  const host = u.hostname.replace(/^\[|\]$/g, '')
  if (isPrivateHost(host)) {
    return { ok: false, code: 'private_address_blocked', message: `出于安全考虑，不会把凭据发送到本机/内网/元数据地址（${host}）；请改用公网官方地址，或使用「自定义兼容服务」并确认地址可信` }
  }
  if (!isIP(host)) {
    try {
      const addrs = await lookup(host, { all: true })
      if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) {
        return { ok: false, code: 'private_address_blocked', message: `域名 ${host} 解析到本机/内网/保留地址，已拒绝发送凭据` }
      }
    } catch { return { ok: false, code: 'dns_unavailable', message: '无法验证接口域名解析结果' } }
  }
  return { ok: true, url: u }
}

/** 取 URL 的 host（失败返回空串） */
export function hostOfUrl (raw) {
  try { return new URL(String(raw || '')).host } catch { return '' }
}
