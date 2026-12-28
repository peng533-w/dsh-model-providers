// connect-strategy.js — 连接方式链：优先直连供应商，直连不通时按顺序尝试备用方式，
// 本机网关（127.0.0.1:9934）作为备用手段之一。纯函数，便于单测。

export const METHOD_META = {
  direct: {
    label: '直连供应商',
    en: 'Direct',
    desc: '用保存的凭据直接请求供应商官方接口（最快、不经过任何中转）',
  },
  relay: {
    label: '自定义中转',
    en: 'Relay',
    desc: '通过你填写的 OpenAI 兼容中转地址转发（直连被墙或需要代理时用）',
  },
  client: {
    label: '本机客户端 / CLI',
    en: 'Local client',
    desc: '读取本机已登录客户端或 CLI 的凭据（只读，不写回）',
  },
  manual: {
    label: '网页登录 / 官方授权',
    en: 'Web login',
    desc: '打开官方登录或授权页面；登录成功后由受支持的授权回调完成接入',
  },
  gateway: {
    label: '本机网关（备用）',
    en: 'Local gateway',
    desc: '通过本机 DSH 模型网关转发；实际自动切换由宿主决定',
  },
}

// 优先级：直连 → 中转 → 本机客户端 → 网页登录 → 本机网关（备用永远排在最后）
const ORDER = ['direct', 'relay', 'client', 'manual', 'gateway']

/**
 * 生成某个来源的连接方式计划。
 * ctx: { kind, hasCred, hasRelay, hasClient, hasManual, hasGateway, gatewayPort }
 */
export function buildPlan(ctx = {}) {
  const kind = String(ctx.kind || 'apikey')
  const has = {
    // API 类来源永远列出直连（没配凭据时显示为「未配置/未测」）；本机客户端类渠道不走直连
    direct: kind !== 'channel' && kind !== 'local' && kind !== 'workbuddy',
    relay: !!ctx.hasRelay,
    client: !!ctx.hasClient || kind === 'local' || kind === 'workbuddy' || kind === 'channel',
    manual: !!ctx.hasManual || kind === 'engine' || kind === 'channel',
    gateway: !!ctx.hasGateway,
  }
  // 直连是否「可测」取决于是否真的存了凭据
  const testable = {
    direct: !!ctx.hasCred,
    relay: !!ctx.hasRelay,
    client: has.client,
    manual: false, // 人工交互，无法自动测
    gateway: !!ctx.hasGateway,
  }
  return ORDER.filter((id) => has[id]).map((id) => ({
    id,
    ...METHOD_META[id],
    available: has[id],
    testable: testable[id],
    note: id === 'gateway'
      ? (ctx.hasGateway ? `本机网关 http://127.0.0.1:${ctx.gatewayPort || 9934}/v1 待探测` : '本机网关未启用或没有引擎密钥')
      : '',
  }))
}

/** 从探测结果里挑出推荐方式：第一个测通的；都没通就退回第一个可用的 */
export function pickRecommended(methods = []) {
  const okOne = methods.find((m) => m && m.ok === true)
  if (okOne) return okOne.id
  const anyAvailable = methods.find((m) => m && m.available)
  return anyAvailable ? anyAvailable.id : ''
}

/** 把探测结果翻译成一句人话建议 */
export function adviceFor(methods = [], recommended = '') {
  const ok = methods.filter((m) => m && m.ok === true).map((m) => m.label)
  if (ok.length) return `可用方式：${ok.join('、')}；已推荐「${(METHOD_META[recommended] || {}).label || recommended}」`
  const direct = methods.find((m) => m && m.id === 'direct')
  if (direct && direct.ok === false) {
    return '直连不通：请检查 Key 是否有效、账号是否有额度，或改走「自定义中转」/「本机网关」'
  }
  const client = methods.find((m) => m && m.id === 'client')
  if (client && client.ok === false) {
    return `本机客户端暂未就绪：${client.detail || '请先打开本机客户端登录或在登录页配置凭据'}`
  }
  return '暂时没有可测通的连接方式，请先配置凭据或在中转/网关里接入该来源'
}
