/**
 * dsh-billing-balance — Host 半边（可安装的 dsh.bundle 插件）
 *
 * 职责：读取 DSH 凭据服务 → 抓取 DeepSeek 余额、火山方舟 Coding/Agent Plan 额度窗口，
 * 以及 OpenCode Go（5h/周/月）与 CommandCode（GOAT 等套餐的 credits 池 + 5h/周/月）
 * → 通过 /api/billing-balance/* 路由提供给浏览器 Client 半边。
 *
 * 安装版（dsh plugin add github:YZz-S/dsh-billing-balance）由 cordis.patch.yml
 * 插入本插件行；安装版宿主进程自带 fetch，因此不再需要动态插件的子进程 node -e 方案。
 */
import { createHash, createHmac } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'billing-balance'
// 必须显式声明依赖：Cordis 按“服务可用才激活”调度，若不声明 credentials/settings/fs，
// 插件可能在它们就绪前被激活，导致 ctx.get('credentials') 为 undefined，
// 保存火山密钥时间歇性报「credentials 服务不可用」。
export const inject = ['webServer', 'credentials', 'settings', 'fs']

function sha256hex(s) {
  return createHash('sha256').update(s, 'utf8').digest('hex')
}

function hmac(key, data) {
  return createHmac('sha256', key).update(data, 'utf8').digest('hex')
}

function hmacBuf(keyHex, data) {
  return createHmac('sha256', Buffer.from(keyHex, 'hex')).update(data, 'utf8').digest('hex')
}

function uriEncode(s) {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

function readBody(req, cap) {
  cap = cap || 4096
  return new Promise((resolve) => {
    let size = 0
    const parts = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size <= cap) parts.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}'))
      } catch {
        resolve(null)
      }
    })
    req.on('error', () => resolve(null))
  })
}

// 对写凭据这类会偶发失败的 IO 做有限重试：只重试“快速失败”（如 Windows 上
// 文件被占用/杀软导致的 EPERM/EBUSY）；慢失败（如凭据文件跨进程锁等待超时）
// 重试也拿不到锁，直接上抛，避免把 30s 锁等待放大到 90s+。
async function withRetry(fn, tries, baseDelayMs) {
  let lastErr
  for (let i = 0; i < tries; i += 1) {
    const started = Date.now()
    try {
      return await fn()
    } catch (e) {
      lastErr = e
      const slow = Date.now() - started > 5000
      if (i < tries - 1 && !slow) {
        await new Promise((r) => setTimeout(r, baseDelayMs * (i + 1)))
      }
    }
  }
  throw lastErr
}

// ── OpenCode Go / CommandCode ────────────────────────────────────────────────
// 端点与字段口径对齐 api_usage_show_widget / PerfPanel（cc-switch coding_plan.rs）实测：
// · OpenCode Go: GET https://opencode.ai/zen/go/v1/usage（Bearer sk-…）→ usage.{rolling,weekly,monthly}
// · CommandCode: 官方 CLI 私有 /alpha 路由，credits 池给的是「剩余」，月使用率 = 已花 ÷(已花+剩余)

// 显示控制：哪些供应商参与查询与展示（默认全开），持久化到 ~/.dsh/billing-balance.json
const PROVIDERS = ['deepseek', 'volc', 'opencode', 'commandcode']
const VISIBILITY_FILE = join(homedir(), '.dsh', 'billing-balance.json')

function loadVisibility() {
  const out = { deepseek: true, volc: true, opencode: true, commandcode: true }
  try {
    const body = JSON.parse(readFileSync(VISIBILITY_FILE, 'utf8'))
    const src = (body && body.visible) || body || {}
    for (const key of PROVIDERS) {
      if (typeof src[key] === 'boolean') out[key] = src[key]
    }
  } catch {
    // 首次运行或文件损坏：全部显示
  }
  return out
}

function saveVisibility(visible) {
  const body = { visible: {} }
  for (const key of PROVIDERS) body.visible[key] = visible[key] !== false
  writeFileSync(VISIBILITY_FILE, JSON.stringify(body, null, 2) + '\n')
}

const OPENCODE_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage'
const COMMANDCODE_BASE = 'https://api.commandcode.ai'

function num(v) {
  if (v === null || v === undefined || v === '') return null
  const n = typeof v === 'number' ? v : parseFloat(v)
  return Number.isFinite(n) ? n : null
}

function round1(n) {
  return Math.round(n * 10) / 10
}

/** 秒/毫秒时间戳或 ISO 字符串 → 毫秒；无法识别时返回 0 */
function dateMs(v) {
  if (v === null || v === undefined) return 0
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) return 0
    return v < 1000000000000 ? v * 1000 : v
  }
  if (typeof v === 'string') {
    const t = Date.parse(v)
    return Number.isFinite(t) ? t : 0
  }
  return 0
}

/** 解析 OpenCode Go usage 响应；percent 实测 0-100，防御式兼容 0-1 分数形态 */
export function parseOpenCodeUsage(body) {
  const usage = body && body.usage
  if (!usage || typeof usage !== 'object') {
    return { ok: false, windows: [], plan: '', error: '响应中没有 usage 字段' }
  }
  const raw = []
  for (const key of ['rolling', 'weekly', 'monthly']) {
    const node = usage[key]
    if (node && typeof node === 'object') raw.push([key, node])
  }
  if (!raw.length) {
    return { ok: false, windows: [], plan: '', error: '响应中没有 rolling/weekly/monthly 窗口' }
  }
  const values = raw.map((pair) => num(pair[1].percent) ?? 0)
  const fraction = values.every((v) => v >= 0 && v <= 1) && values.some((v) => v > 0)
  const windows = raw.map((pair) => {
    const key = pair[0]
    const node = pair[1]
    let percent = num(node.percent) ?? num(node.usagePercent) ?? 0
    if (fraction) percent *= 100
    const used = num(node.usedDollars) ?? num(node.usageDollars)
    const limit = num(node.limitDollars) ?? num(node.limit)
    return {
      level: key,
      percent: round1(Math.min(100, Math.max(0, percent))),
      used: used,
      total: limit,
      unit: limit === null ? '' : 'USD',
      resetMs: dateMs(node.resetsAt ?? node.resetAt ?? node.reset_at),
    }
  })
  const plan = String((body && body.plan) || usage.plan || '')
  return { ok: true, windows: windows, plan: plan, error: '' }
}

function commandCodePlanLabel(planID) {
  const id = String(planID || '').toLowerCase()
  if (!id) return ''
  if (id === 'go') return 'Go'
  if (id === 'individual-goat' || id === 'goat') return 'GOAT'
  if (id === 'pro') return 'Pro'
  if (id === 'max10' || id === 'max_10x' || id === 'max-10x') return 'Max 10x'
  if (id === 'max20' || id === 'max_20x' || id === 'max-20x') return 'Max 20x'
  if (id === 'provider') return 'Provider'
  return planID
}

/**
 * credits + 已花费 → 窗口列表（与参考实现同口径）：
 * · 5h/周 = windowLimits 的 used/cap，单位是 credits（不是 USD）
 * · 月 = totalMonthlyCredits ÷(已花 + monthlyCredits 剩余)；monthly 池是「剩余」，直接
 *   spent/remaining 会在周期后段严重高估
 * · purchasedCredits/freeCredits 是不随周期清零的付费额度，单独作为 paidBalance 返回
 */
export function parseCommandCode(root, spent, planID, periodEnd, monthlySpent) {
  const credits = (root && root.credits) || root || {}
  const monthlyRemain = Math.max(0, num(credits.monthlyCredits) ?? 0)
  const paidRemain = Math.max(0, num(credits.purchasedCredits) ?? 0)
    + Math.max(0, num(credits.freeCredits) ?? 0)
  const pool = monthlyRemain + paidRemain
  const monthSpent = (monthlySpent !== null && monthlySpent !== undefined)
    ? monthlySpent
    : spent * (monthlyRemain / (pool > 0 ? pool : 1))

  const windowLimits = (root && root.windowLimits) || credits.windowLimits || {}
  const paygOnly = windowLimits.limited === false

  const windows = []
  if (!paygOnly) {
    for (const pair of [['fiveHour', 'five_hour'], ['weekly', 'weekly']]) {
      const win = windowLimits[pair[0]]
      if (!win || typeof win !== 'object') continue
      const cap = num(win.cap) ?? 0
      if (!(cap > 0)) continue                       // 未配置的窗口跳过
      const used = num(win.used) ?? 0
      windows.push({
        level: pair[1],
        percent: round1(Math.min(100, Math.max(0, used / cap * 100))),
        used: used,
        total: cap,
        unit: 'credits',
        resetMs: dateMs(win.resetAt),
      })
    }
  }
  if (monthlyRemain > 0 || monthSpent > 0) {
    const allotment = monthSpent + monthlyRemain
    windows.push({
      level: 'monthly',
      percent: allotment > 0 ? round1(Math.min(100, Math.max(0, monthSpent / allotment * 100))) : 0,
      used: monthSpent,
      total: allotment,
      unit: 'credits',
      resetMs: periodEnd || 0,
    })
  }

  const ok = windows.length > 0 || paidRemain > 0
  return {
    ok: ok,
    windows: windows,
    subtitle: commandCodePlanLabel(planID),
    balance: monthlyRemain > 0 ? monthlyRemain : null,
    balanceUnit: 'credits',
    paidBalance: paidRemain > 0 ? paidRemain : null,
    currency: pool > 0 ? 'USD' : '',
    error: ok ? '' : 'credits 池为 0 且无滚动窗口（套餐可能未生效，检查 Studio › Billing）',
  }
}

async function fetchJSON(url, key, timeoutMs) {
  const ctl = new AbortController()
  const to = setTimeout(() => ctl.abort(), timeoutMs || 30000)
  try {
    const r = await fetch(url, {
      headers: { authorization: 'Bearer ' + key, accept: 'application/json' },
      signal: ctl.signal,
    })
    const text = await r.text()
    let body = null
    try { body = JSON.parse(text) } catch { /* 非 JSON，由调用方按状态码报错 */ }
    return { status: r.status, body: body, text: text }
  } finally {
    clearTimeout(to)
  }
}

async function fetchOpenCodeGo(creds) {
  if (!creds.opencodeKey) {
    return { ok: false, at: 0, windows: [], subtitle: '', error: '未配置 OpenCode Go API Key（opencode.ai/console 的 sk- 密钥）' }
  }
  try {
    const r = await fetchJSON(OPENCODE_USAGE_URL, creds.opencodeKey, 30000)
    if (r.status === 401 || r.status === 403) {
      return { ok: false, at: 0, windows: [], subtitle: '', error: '鉴权失败 (HTTP ' + r.status + ')，请检查 OpenCode Go API Key' }
    }
    if (!r.body || typeof r.body !== 'object') {
      return { ok: false, at: 0, windows: [], subtitle: '', error: '响应解析失败 (HTTP ' + r.status + ')' }
    }
    if (r.status !== 200) {
      const msg = (r.body.error && r.body.error.message) ? String(r.body.error.message) : 'HTTP ' + r.status
      return { ok: false, at: 0, windows: [], subtitle: '', error: msg }
    }
    const parsed = parseOpenCodeUsage(r.body)
    return { ok: parsed.ok, at: Date.now(), windows: parsed.windows, subtitle: parsed.plan || 'Go', error: parsed.error }
  } catch (e) {
    return { ok: false, at: 0, windows: [], subtitle: '', error: String(e && e.message).slice(0, 300) }
  }
}

async function commandCodeGet(key, path) {
  const r = await fetchJSON(COMMANDCODE_BASE + path, key, 25000)
  if (r.status === 401 || r.status === 403) {
    throw new Error('鉴权失败 (HTTP ' + r.status + ')，请检查 API Key（commandcode.ai › Studio › API Keys）')
  }
  if (r.status !== 200) {
    throw new Error('HTTP ' + r.status + ' ' + String(path).split('?')[0])
  }
  if (!r.body || typeof r.body !== 'object') {
    throw new Error('响应解析失败 ' + String(path).split('?')[0])
  }
  if (r.body.success === false) {
    const err = r.body.error || {}
    throw new Error(String(err.message || err.code || '未知错误'))
  }
  return r.body
}

async function fetchCommandCode(creds) {
  if (!creds.commandcodeKey) {
    return { ok: false, at: 0, windows: [], subtitle: '', error: '未配置 CommandCode API Key（commandcode.ai › Studio › API Keys）' }
  }
  const key = creds.commandcodeKey
  try {
    const who = await commandCodeGet(key, '/alpha/whoami?limits=1')
    const org = who.org || (who.data && who.data.org) || {}
    const orgID = org && org.id ? String(org.id) : ''
    const query = (extra) => {
      const parts = []
      if (orgID) parts.push('orgId=' + encodeURIComponent(orgID))
      if (extra) parts.push(extra)
      return parts.length ? '?' + parts.join('&') : ''
    }

    const both = await Promise.all([
      commandCodeGet(key, '/alpha/billing/credits' + query()),
      commandCodeGet(key, '/alpha/billing/subscriptions' + query()),
    ])
    const creditsJSON = both[0]
    const subsJSON = both[1]

    let periodStart = ''
    let planID = ''
    let periodEnd = 0
    if (subsJSON.data && typeof subsJSON.data === 'object') {
      periodStart = String(subsJSON.data.currentPeriodStart || '')
      planID = String(subsJSON.data.planId || '')
      periodEnd = dateMs(subsJSON.data.currentPeriodEnd)
    }
    const summary = await commandCodeGet(
      key,
      '/alpha/usage/summary' + query(periodStart ? 'since=' + encodeURIComponent(periodStart) : '')
    )
    const totalCost = num(summary.totalCost)
    if (totalCost === null) {
      return { ok: false, at: 0, windows: [], subtitle: '', error: 'usage/summary 缺少 totalCost 字段（接口口径可能有变）' }
    }
    const parsed = parseCommandCode(creditsJSON, totalCost, planID, periodEnd, num(summary.totalMonthlyCredits))
    return {
      ok: parsed.ok,
      at: Date.now(),
      windows: parsed.windows,
      subtitle: parsed.subtitle,
      balance: parsed.balance,
      balanceUnit: parsed.balanceUnit,
      paidBalance: parsed.paidBalance,
      currency: parsed.currency,
      error: parsed.error,
    }
  } catch (e) {
    return { ok: false, at: 0, windows: [], subtitle: '', error: String(e && e.message).slice(0, 300) }
  }
}

/** 从 cc-switch 已启用的 provider 里识别 OpenCode Go / CommandCode 的 Key（只读，5 分钟缓存） */
let ccSwitchCache = { at: 0, value: null }

async function detectCcSwitchKeys() {
  if (ccSwitchCache.value !== null && Date.now() - ccSwitchCache.at < 300000) return ccSwitchCache.value
  const out = { opencode: '', commandcode: '' }
  try {
    const dbPath = join(homedir(), '.cc-switch', 'cc-switch.db')
    if (existsSync(dbPath)) {
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const rows = db.prepare('SELECT settings_config, meta FROM providers ORDER BY sort_index, created_at').all()
        for (const row of rows) {
          let settings = {}
          let meta = {}
          try { settings = JSON.parse(row.settings_config || '{}') } catch { continue }
          try { meta = JSON.parse(row.meta || '{}') } catch { continue }
          const script = meta.usage_script || {}
          if (script.enabled !== true) continue
          const env = settings.env || {}
          let key = ''
          for (const cand of [settings.api_key, settings.apiKey, env.ANTHROPIC_API_KEY, env.ANTHROPIC_AUTH_TOKEN]) {
            if (typeof cand === 'string' && cand.trim()) { key = cand.trim(); break }
          }
          if (!key) continue
          const cp = String(script.codingPlanProvider || '').toLowerCase()
          const base = String(env.ANTHROPIC_BASE_URL || '') + ' ' + String(settings.base_url || '')
          if (!out.opencode && (cp === 'opencode_go' || base.includes('opencode.ai/zen/go'))) out.opencode = key
          else if (!out.commandcode && cp === 'command_code') out.commandcode = key
        }
      } finally {
        try { db.close() } catch { /* ignore */ }
      }
    }
  } catch {
    // 没有 node:sqlite / 数据库被占用都只是「自动识别」不可用，不影响手动配置
  }
  ccSwitchCache = { at: Date.now(), value: out }
  return out
}

export function apply(ctx) {
  const credSvc = ctx.get('credentials')
  const settingsSvc = ctx.get('settings')
  const fsSvc = ctx.get('fs')

  const state = { deepseek: null, volc: null, opencode: null, commandcode: null, at: 0, keys: null, sources: null, visibility: loadVisibility(), region: 'cn-beijing' }
  // 最近一次成功抓取的数据：上游偶发失败时用它顶住页面，避免正确余额/额度被 500 清空
  const lastGood = { deepseek: null, volc: null, opencode: null, commandcode: null }
  let inFlight = null

  async function readCredentials() {
    const out = {
      deepseekKey: '', volcAk: '', volcSk: '',
      opencodeKey: '', commandcodeKey: '',
      region: 'cn-beijing', error: '',
      sources: { opencode: '', commandcode: '' },
    }
    if (credSvc === undefined) {
      out.error = 'credentials 服务不可用'
      const detected = await detectCcSwitchKeys()
      if (detected.opencode) { out.opencodeKey = detected.opencode; out.sources.opencode = 'cc-switch' }
      if (detected.commandcode) { out.commandcodeKey = detected.commandcode; out.sources.commandcode = 'cc-switch' }
      return out
    }
    try {
      const ds = await credSvc.resolve('DEEPSEEK_API_KEY')
      if (ds !== undefined && typeof ds.value === 'string') out.deepseekKey = ds.value
      let ak = await credSvc.resolve('VOLC_ACCESS_KEY')
      if (ak === undefined) ak = await credSvc.resolve('VOLCENGINE_ACCESS_KEY')
      let sk = await credSvc.resolve('VOLC_SECRET_KEY')
      if (sk === undefined) sk = await credSvc.resolve('VOLCENGINE_SECRET_KEY')
      if (ak !== undefined && typeof ak.value === 'string') out.volcAk = ak.value
      if (sk !== undefined && typeof sk.value === 'string') out.volcSk = sk.value

      for (const name of ['OPENCODE_GO_API_KEY', 'OPENCODE_API_KEY', 'OPENCODE_ZEN_API_KEY']) {
        if (out.opencodeKey) break
        const v = await credSvc.resolve(name)
        if (v !== undefined && typeof v.value === 'string' && v.value.trim()) {
          out.opencodeKey = v.value.trim()
          out.sources.opencode = 'credentials'
        }
      }
      for (const name of ['COMMANDCODE_API_KEY', 'COMMAND_CODE_API_KEY']) {
        if (out.commandcodeKey) break
        const v = await credSvc.resolve(name)
        if (v !== undefined && typeof v.value === 'string' && v.value.trim()) {
          out.commandcodeKey = v.value.trim()
          out.sources.commandcode = 'credentials'
        }
      }

      if (settingsSvc !== undefined && fsSvc !== undefined) {
        const doc = await settingsSvc.prepareDocument()
        if (doc !== undefined) {
          const setTarget = await fsSvc.resolve(doc)
          if (setTarget !== undefined) {
            const text = await fsSvc.readText(setTarget)
            const m = text.match(/baseURL:\s*https:\/\/ark\.([a-z0-9-]+)\.volces\.com/)
            if (m) out.region = m[1]
          }
        }
      }
    } catch (e) {
      out.error = '读取配置失败: ' + String(e && e.message)
    }

    // DSH 凭据里没有时，退回 cc-switch 已启用的 provider（与参考项目同源，省去重复粘贴）
    if (!out.opencodeKey || !out.commandcodeKey) {
      const detected = await detectCcSwitchKeys()
      if (!out.opencodeKey && detected.opencode) {
        out.opencodeKey = detected.opencode
        out.sources.opencode = 'cc-switch'
      }
      if (!out.commandcodeKey && detected.commandcode) {
        out.commandcodeKey = detected.commandcode
        out.sources.commandcode = 'cc-switch'
      }
    }
    return out
  }

  async function fetchDeepSeek(creds) {
    if (!creds.deepseekKey) {
      return { ok: false, at: 0, balances: [], error: '未配置 DEEPSEEK_API_KEY（~/.dsh/.credentials.yaml）' }
    }
    const ctl = new AbortController()
    const to = setTimeout(() => ctl.abort(), 30000)
    try {
      const r = await fetch('https://api.deepseek.com/user/balance', {
        headers: { authorization: 'Bearer ' + creds.deepseekKey },
        signal: ctl.signal,
      })
      const text = await r.text()
      if (r.status !== 200) {
        let msg = 'HTTP ' + r.status
        try {
          const b = JSON.parse(text)
          if (b && b.error && b.error.message) msg += ': ' + b.error.message
        } catch (e) { msg += ': ' + String(text).slice(0, 200) }
        return { ok: false, at: Date.now(), balances: [], error: msg }
      }
      const body = JSON.parse(text)
      const balances = []
      if (Array.isArray(body.balance_infos)) {
        for (const b of body.balance_infos) {
          balances.push({
            currency: String(b.currency || ''),
            total: String(b.total_balance == null ? '' : b.total_balance),
            granted: String(b.granted_balance == null ? '' : b.granted_balance),
            toppedUp: String(b.topped_up_balance == null ? '' : b.topped_up_balance),
          })
        }
      }
      return { ok: true, at: Date.now(), isAvailable: body.is_available === true, balances: balances, error: '' }
    } catch (e) {
      return { ok: false, at: 0, balances: [], error: String(e && e.message).slice(0, 300) }
    } finally {
      clearTimeout(to)
    }
  }

  // 火山 OpenAPI V4 签名（HMAC-SHA256，credential scope {date}/{region}/ark/request）
  async function volcCall(region, ak, sk, action) {
    const pairs = [['Action', action], ['Region', region], ['Version', '2024-01-01']]
    pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    const canonicalQuery = pairs.map((p) => uriEncode(p[0]) + '=' + uriEncode(p[1])).join('&')
    const xdate = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
    const shortDate = xdate.slice(0, 8)
    const body = ''
    const xContent = sha256hex(body)
    const host = 'open.volcengineapi.com'
    const signedHeaders = 'host;x-date;x-content-sha256;content-type'
    const contentType = 'application/json; charset=utf-8'
    const canonicalHeaders = 'host:' + host + '\n' + 'x-date:' + xdate + '\n' + 'x-content-sha256:' + xContent + '\n' + 'content-type:' + contentType + '\n'
    const canonicalRequest = 'POST\n/\n' + canonicalQuery + '\n' + canonicalHeaders + '\n' + signedHeaders + '\n' + xContent
    const scope = shortDate + '/' + region + '/ark/request'
    const stringToSign = 'HMAC-SHA256\n' + xdate + '\n' + scope + '\n' + sha256hex(canonicalRequest)
    const kDate = hmac(sk, shortDate)
    const kRegion = hmacBuf(kDate, region)
    const kService = hmacBuf(kRegion, 'ark')
    const kSigning = hmacBuf(kService, 'request')
    const signature = hmacBuf(kSigning, stringToSign)
    const authorization = 'HMAC-SHA256 Credential=' + ak + '/' + scope + ', SignedHeaders=' + signedHeaders + ', Signature=' + signature
    const ctl = new AbortController()
    const to = setTimeout(() => ctl.abort(), 25000)
    try {
      const r = await fetch('https://' + host + '/?' + canonicalQuery, {
        method: 'POST',
        headers: {
          'X-Date': xdate,
          'X-Content-Sha256': xContent,
          'Content-Type': contentType,
          'Authorization': authorization,
        },
        body: body,
        signal: ctl.signal,
      })
      const text = await r.text()
      return { status: r.status, text: text }
    } finally {
      clearTimeout(to)
    }
  }

  function finiteNumber(value) {
    if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null
    const number = Number(value)
    return Number.isFinite(number) ? number : null
  }

  function parsePlan(product, resp) {
    let body = null
    try { body = JSON.parse(resp.text) } catch (e) { return { product: product, periods: [], error: '响应解析失败' } }
    if (body && body.ResponseMetadata && body.ResponseMetadata.Error) {
      const e = body.ResponseMetadata.Error
      return { product: product, periods: [], error: String(e.Code || '') + ': ' + String(e.Message || '') }
    }
    const result = (body && body.Result) || body || {}
    const arr = Array.isArray(result.QuotaUsage) ? result.QuotaUsage : (Array.isArray(result.Usages) ? result.Usages : (Array.isArray(result.Details) ? result.Details : []))
    // Agent Plan 的 GetAFPUsage 返回 AFPDaily/AFPFiveHour/AFPWeekly/AFPMonthly 对象结构
    // （不是 QuotaUsage[] 数组），这里把对象桶转成与 QuotaUsage 相同形状的 items。
    const AFP_WINDOWS = [
      ['AFPDaily', 'daily'], ['AFPFiveHour', '5h'], ['AFPWeekly', 'weekly'], ['AFPMonthly', 'monthly'],
    ]
    const afpItems = []
    if (product === 'agent-plan' && !arr.length) {
      for (const [key, label] of AFP_WINDOWS) {
        const bucket = result[key]
        if (bucket && typeof bucket === 'object') {
          const quota = finiteNumber(bucket.Quota)
          if (quota !== null && quota <= 0) continue
          const used = bucket.Used == null ? 0 : finiteNumber(bucket.Used)
          afpItems.push({
            Level: label,
            Percent: quota ? ((used || 0) / quota) * 100 : 0,
            ResetTime: bucket.ResetTime,
            Used: used,
            Total: quota,
          })
        }
      }
    }
    const merged = arr.length ? arr : afpItems
    const periods = []
    for (const item of merged) {
      const level = String(item.Level || item.Type || item.Period || item.Label || item.Window || '')
      if (!level) continue
      const total = product === 'agent-plan'
        ? finiteNumber(item.Total == null ? item.Quota : item.Total)
        : (typeof item.Total === 'number' && isFinite(item.Total) ? item.Total : null)
      const used = product === 'agent-plan'
        ? finiteNumber(item.Used)
        : (typeof item.Used === 'number' && isFinite(item.Used) ? item.Used : null)
      if (product === 'agent-plan' && total !== null && total <= 0) continue
      let pct = item.Percent
      if (pct == null) pct = item.UsedPercent
      if (pct == null) pct = item.UsagePercent
      if (pct == null && product === 'agent-plan' && total !== null && total > 0 && used !== null) pct = (used / total) * 100
      if (typeof pct !== 'number') pct = parseFloat(pct)
      if (typeof pct !== 'number' || !isFinite(pct)) pct = 0
      let resetMs = 0
      const rt = item.ResetTime != null ? item.ResetTime : item.ResetTimestamp
      if (rt != null) {
        if (typeof rt === 'string') { const d = Date.parse(rt); if (isFinite(d)) resetMs = d }
        else if (typeof rt === 'number' && rt > 0) { resetMs = rt < 1000000000000 ? rt * 1000 : rt }
      }
      periods.push({ level: level, percent: Math.round(pct * 10) / 10, used: used, total: total, resetMs: resetMs })
    }
    return { product: product, periods: periods, error: '' }
  }

  async function fetchVolc(creds) {
    if (!creds.volcAk || !creds.volcSk) {
      return { ok: false, at: 0, keysPresent: false, plans: [], error: '未配置火山访问密钥（AK/SK），可在下方输入保存' }
    }
    try {
      const coding = await volcCall(creds.region, creds.volcAk, creds.volcSk, 'GetCodingPlanUsage')
      const codingPlan = parsePlan('coding-plan', coding)
      if (coding.status !== 200 && !codingPlan.error) codingPlan.error = 'HTTP ' + coding.status
      const afp = await volcCall(creds.region, creds.volcAk, creds.volcSk, 'GetAFPUsage')
      const afpPlan = parsePlan('agent-plan', afp)
      if (afp.status !== 200 && !afpPlan.error) afpPlan.error = 'HTTP ' + afp.status
      return { ok: true, at: Date.now(), keysPresent: true, plans: [codingPlan, afpPlan], error: '' }
    } catch (e) {
      return { ok: false, at: 0, keysPresent: true, plans: [], error: String(e && e.message).slice(0, 300) }
    }
  }

  // 合并一次抓取结果：成功则记录为 lastGood；失败则尽量保留上次成功数据并标记 stale，
  // 只有从未成功过（或没有可保留的数据）时才把错误结果放进 state。
  function mergeState(key, fresh) {
    if (fresh && fresh.ok) {
      lastGood[key] = fresh
      state[key] = fresh
      return true
    }
    const keep = lastGood[key]
    if (keep) {
      const merged = { ...keep, stale: true, error: fresh && fresh.error ? fresh.error : '' }
      if (fresh && typeof fresh.keysPresent === 'boolean') merged.keysPresent = fresh.keysPresent
      state[key] = merged
    } else {
      state[key] = fresh
    }
    return false
  }

  async function refresh() {
    if (inFlight !== null) return inFlight
    inFlight = (async () => {
      const creds = await readCredentials()
      state.region = creds.region || 'cn-beijing'
      state.keys = {
        deepseek: !!creds.deepseekKey,
        volc: !!(creds.volcAk && creds.volcSk),
        opencode: !!creds.opencodeKey,
        commandcode: !!creds.commandcodeKey,
      }
      state.sources = creds.sources
      // 隐藏的供应商不查询，并清空其缓存，避免读数条/悬浮提示残留旧数据
      const fetchers = { deepseek: fetchDeepSeek, volc: fetchVolc, opencode: fetchOpenCodeGo, commandcode: fetchCommandCode }
      const visible = PROVIDERS.filter((key) => state.visibility[key] !== false)
      for (const key of PROVIDERS) {
        if (!visible.includes(key)) state[key] = null
      }
      const results = await Promise.all(visible.map((key) => fetchers[key](creds)))
      const oks = visible.map((key, i) => mergeState(key, results[i]))
      const freshAt = Math.max(
        ...visible.map((key, i) => (oks[i] ? (results[i].at || 0) : 0)),
        0
      )
      if (freshAt > 0) state.at = freshAt
      return snapshot()
    })().catch((e) => {
      return { error: '刷新失败: ' + String(e && e.message) }
    })
    try { return await inFlight } finally { inFlight = null }
  }

  function snapshot() {
    return {
      deepseek: state.deepseek,
      volc: state.volc,
      opencode: state.opencode,
      commandcode: state.commandcode,
      at: state.at,
      keys: state.keys,
      sources: state.sources,
      visibility: state.visibility,
      region: state.region,
    }
  }

  ctx.effect(() => {
    const disposeStatus = ctx.webServer.register({
      kind: 'exact',
      path: '/api/billing-balance/status',
      handler: (req, res) => {
        if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'method-not-allowed' })
        return json(res, 200, snapshot())
      },
    })
    const disposeRefresh = ctx.webServer.register({
      kind: 'exact',
      path: '/api/billing-balance/refresh',
      handler: async (req, res) => {
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method-not-allowed' })
        await refresh()
        return json(res, 200, snapshot())
      },
    })
    const disposeKeys = ctx.webServer.register({
      kind: 'exact',
      path: '/api/billing-balance/volc-keys',
      handler: async (req, res) => {
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method-not-allowed' })
        const body = await readBody(req)
        const ak = body && typeof body.ak === 'string' ? body.ak.trim() : ''
        const sk = body && typeof body.sk === 'string' ? body.sk.trim() : ''
        if ((ak && !sk) || (!ak && sk)) {
          return json(res, 400, { ok: false, error: 'AK 与 SK 需要同时填写或同时留空' })
        }
        if (credSvc === undefined) {
          return json(res, 500, { ok: false, error: 'credentials 服务不可用，请手动编辑 ~/.dsh/.credentials.yaml' })
        }
        try {
          if (ak && sk) {
            await withRetry(() => credSvc.set('VOLC_ACCESS_KEY', ak), 3, 250)
            await withRetry(() => credSvc.set('VOLC_SECRET_KEY', sk), 3, 250)
          } else {
            await withRetry(() => credSvc.unset('VOLC_ACCESS_KEY'), 3, 250)
            await withRetry(() => credSvc.unset('VOLC_SECRET_KEY'), 3, 250)
          }
        } catch (e) {
          ctx.logger.warn('billing-balance: 保存火山密钥失败: ' + String(e && e.message))
          return json(res, 500, { ok: false, error: '保存失败: ' + String(e && e.message) })
        }
        await refresh()
        return json(res, 200, snapshot())
      },
    })
    const disposeApiKeys = ctx.webServer.register({
      kind: 'exact',
      path: '/api/billing-balance/api-keys',
      handler: async (req, res) => {
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method-not-allowed' })
        const body = await readBody(req)
        const provider = body && typeof body.provider === 'string' ? body.provider.trim().toLowerCase() : ''
        const key = body && typeof body.key === 'string' ? body.key.trim() : ''
        const spec = {
          opencode: { name: 'OPENCODE_GO_API_KEY', aliases: ['OPENCODE_API_KEY', 'OPENCODE_ZEN_API_KEY'] },
          commandcode: { name: 'COMMANDCODE_API_KEY', aliases: ['COMMAND_CODE_API_KEY'] },
        }[provider]
        if (!spec) return json(res, 400, { ok: false, error: 'provider 必须是 opencode 或 commandcode' })
        if (credSvc === undefined) {
          return json(res, 500, { ok: false, error: 'credentials 服务不可用，请手动编辑 ~/.dsh/.credentials.yaml' })
        }
        try {
          if (key) {
            await withRetry(() => credSvc.set(spec.name, key), 3, 250)
            for (const alias of spec.aliases) {
              try { await credSvc.unset(alias) } catch { /* 旧别名不存在时忽略 */ }
            }
          } else {
            for (const name of [spec.name].concat(spec.aliases)) {
              try { await withRetry(() => credSvc.unset(name), 3, 250) } catch { /* 不存在时忽略 */ }
            }
          }
        } catch (e) {
          ctx.logger.warn('billing-balance: 保存 ' + provider + ' API Key 失败: ' + String(e && e.message))
          return json(res, 500, { ok: false, error: '保存失败: ' + String(e && e.message) })
        }
        await refresh()
        return json(res, 200, snapshot())
      },
    })

    const disposeVisibility = ctx.webServer.register({
      kind: 'exact',
      path: '/api/billing-balance/visibility',
      handler: async (req, res) => {
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method-not-allowed' })
        const body = await readBody(req)
        const provider = body && typeof body.provider === 'string' ? body.provider.trim().toLowerCase() : ''
        const visible = body && typeof body.visible === 'boolean' ? body.visible : null
        if (!PROVIDERS.includes(provider)) {
          return json(res, 400, { ok: false, error: 'provider 必须是 ' + PROVIDERS.join(' / ') })
        }
        if (visible === null) {
          return json(res, 400, { ok: false, error: 'visible 必须是布尔值' })
        }
        const next = { ...state.visibility, [provider]: visible }
        try {
          saveVisibility(next)
        } catch (e) {
          ctx.logger.warn('billing-balance: 保存显示设置失败: ' + String(e && e.message))
          return json(res, 500, { ok: false, error: '保存显示设置失败: ' + String(e && e.message) })
        }
        state.visibility = next
        await refresh()
        return json(res, 200, snapshot())
      },
    })

    const timer = setInterval(() => { refresh().catch(() => {}) }, 60000)
    if (typeof timer.unref === 'function') timer.unref()
    refresh().catch(() => {})

    return () => {
      disposeStatus()
      disposeRefresh()
      disposeKeys()
      disposeApiKeys()
      disposeVisibility()
      clearInterval(timer)
    }
  }, 'dsh-billing-balance: routes')
}
