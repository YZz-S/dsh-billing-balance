/**
 * dsh-billing-balance — Host 半边（DeepSeek Harness 动态 Cordis 插件）
 *
 * 职责：读取 DSH 凭据 → 抓取 DeepSeek 余额与火山方舟 Coding/Agent Plan 额度窗口
 * → 通过 Package 私有 RPC 提供给 Client 半边。
 * RPC 方法：get-status（读缓存）/ refresh（强制重拉）/ set-volc-keys（保存或清除火山 AK/SK 后重拉）
 *
 * 用法：将本文件内容作为 cordis_define 的 code.host 传入。
 */
return {
  // 显式声明依赖：Cordis 按“服务可用才激活”调度，若不声明 credentials/settings/fs，
  // 插件可能在它们就绪前被激活，导致 ctx.get('credentials') 为 undefined，
  // 保存火山密钥时间歇性报「credentials 服务不可用」。
  // sandboxPolicy / subprocess 由 PR #1 补充声明，保证 cwdHint 能读到真实 workspaceRoot。
  inject: ['timer', 'fs', 'settings', 'subprocess', 'credentials', 'sandboxPolicy'],
  apply(ctx) {
    const fsSvc = ctx.get('fs')
    const settingsSvc = ctx.get('settings')
    const subprocessSvc = ctx.get('subprocess')
    const credSvc = ctx.get('credentials')
    const sandboxPolicySvc = ctx.get('sandboxPolicy')

    const cwdHint = sandboxPolicySvc !== undefined ? sandboxPolicySvc.workspaceRoot : 'C:\\'
    // 显示控制：哪些供应商参与查询与展示（默认全开），持久化到 ~/.dsh/billing-balance.json
    const PROVIDERS = ['deepseek', 'volc', 'opencode', 'commandcode']
    const state = { deepseek: null, volc: null, opencode: null, commandcode: null, at: 0, keys: null, sources: null, visibility: null }
    // 最近一次成功抓取的数据：上游偶发失败时用它顶住页面，避免正确余额/额度被 500 清空
    const lastGood = { deepseek: null, volc: null, opencode: null, commandcode: null }
    let inFlight = null
    let nodeExe = ''
    let ccSwitchCache = { at: 0, value: null }

    async function readCredentials() {
      const out = {
        deepseekKey: '', volcAk: '', volcSk: '',
        opencodeKey: '', commandcodeKey: '',
        region: 'cn-beijing', error: '',
        sources: { opencode: '', commandcode: '' },
      }
      if (settingsSvc === undefined || fsSvc === undefined) {
        out.error = 'settings/fs 服务不可用'
        const detected = await detectCcSwitchKeys()
        if (detected.opencode) { out.opencodeKey = detected.opencode; out.sources.opencode = 'cc-switch' }
        if (detected.commandcode) { out.commandcodeKey = detected.commandcode; out.sources.commandcode = 'cc-switch' }
        return out
      }
      try {
        const doc = await settingsSvc.prepareDocument()
        if (doc === undefined) { out.error = '找不到 settings 文档'; return out }
        const base = doc.replace(/[\\/][^\\/]+$/, '')
        const credTarget = await fsSvc.resolve(base + '/.credentials.yaml')
        if (credTarget !== undefined) {
          const text = await fsSvc.readText(credTarget)
          const grab = function (name) {
            const m = text.match(new RegExp('^\\s*' + name + '\\s*:\\s*(\\S+)', 'm'))
            return m ? m[1].replace(/^["']|["']$/g, '') : ''
          }
          out.deepseekKey = grab('DEEPSEEK_API_KEY')
          out.volcAk = grab('VOLC_ACCESS_KEY') || grab('VOLCENGINE_ACCESS_KEY')
          out.volcSk = grab('VOLC_SECRET_KEY') || grab('VOLCENGINE_SECRET_KEY')
          out.opencodeKey = grab('OPENCODE_GO_API_KEY') || grab('OPENCODE_API_KEY') || grab('OPENCODE_ZEN_API_KEY')
          out.commandcodeKey = grab('COMMANDCODE_API_KEY') || grab('COMMAND_CODE_API_KEY')
          if (out.opencodeKey) out.sources.opencode = 'credentials'
          if (out.commandcodeKey) out.sources.commandcode = 'credentials'
        }
        const setTarget = await fsSvc.resolve(doc)
        if (setTarget !== undefined) {
          const text = await fsSvc.readText(setTarget)
          const m = text.match(/baseURL:\s*https:\/\/ark\.([a-z0-9-]+)\.volces\.com/)
          if (m) out.region = m[1]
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

    /** 用子进程只读 cc-switch 的 SQLite，识别已启用的 OpenCode Go / CommandCode Key（5 分钟缓存） */
    async function detectCcSwitchKeys() {
      if (ccSwitchCache.value !== null && Date.now() - ccSwitchCache.at < 300000) return ccSwitchCache.value
      const out = { opencode: '', commandcode: '' }
      const script = [
        'try {',
        '  const { DatabaseSync } = require("node:sqlite")',
        '  const os = require("os"), path = require("path")',
        '  const db = new DatabaseSync(path.join(os.homedir(), ".cc-switch", "cc-switch.db"), { readOnly: true })',
        '  const rows = db.prepare("SELECT settings_config, meta FROM providers ORDER BY sort_index, created_at").all()',
        '  const out = { opencode: "", commandcode: "" }',
        '  for (const row of rows) {',
        '    let settings = {}, meta = {}',
        '    try { settings = JSON.parse(row.settings_config || "{}") } catch (e) { continue }',
        '    try { meta = JSON.parse(row.meta || "{}") } catch (e) { continue }',
        '    const script = meta.usage_script || {}',
        '    if (script.enabled !== true) continue',
        '    const env = settings.env || {}',
        '    let key = ""',
        '    for (const cand of [settings.api_key, settings.apiKey, env.ANTHROPIC_API_KEY, env.ANTHROPIC_AUTH_TOKEN]) {',
        '      if (typeof cand === "string" && cand.trim()) { key = cand.trim(); break }',
        '    }',
        '    if (!key) continue',
        '    const cp = String(script.codingPlanProvider || "").toLowerCase()',
        '    const base = String(env.ANTHROPIC_BASE_URL || "") + " " + String(settings.base_url || "")',
        '    if (!out.opencode && (cp === "opencode_go" || base.indexOf("opencode.ai/zen/go") >= 0)) out.opencode = key',
        '    else if (!out.commandcode && cp === "command_code") out.commandcode = key',
        '  }',
        '  console.log(JSON.stringify(out))',
        '} catch (e) { console.log(JSON.stringify({ opencode: "", commandcode: "" })) }',
      ].join('\n')
      const res = await runNode(script, [], 20000)
      if (res.exitCode === 0 && res.text.trim()) {
        try {
          const parsed = JSON.parse(res.text.trim())
          if (parsed && typeof parsed.opencode === 'string') out.opencode = parsed.opencode
          if (parsed && typeof parsed.commandcode === 'string') out.commandcode = parsed.commandcode
        } catch (e) { /* 自动识别失败不影响手动配置 */ }
      }
      ccSwitchCache = { at: Date.now(), value: out }
      return out
    }

    async function resolveNode() {
      if (nodeExe) return nodeExe
      if (subprocessSvc === undefined) return ''
      for (const cand of ['node', 'node.exe']) {
        try {
          const exe = await subprocessSvc.resolveExecutable(cand)
          if (exe) { nodeExe = exe; return exe }
        } catch (e) { }
      }
      return ''
    }

    async function runNode(script, args, timeoutMs) {
      if (subprocessSvc === undefined) return { exitCode: -1, text: '', errText: '无 subprocess 服务' }
      const exe = await resolveNode()
      if (!exe) return { exitCode: -1, text: '', errText: '找不到 node 可执行文件' }
      try {
        const handle = subprocessSvc.spawn({
          argv: [exe, '-e', script].concat(args),
          cwd: cwdHint,
          stdio: { stdin: 'ignore', stdout: { maxBytes: 262144 }, stderr: { maxBytes: 65536 } },
          graceMs: timeoutMs || 45000,
        })
        const outcome = await handle.done
        const out = handle.collected.stdout
        const err = handle.collected.stderr
        return { exitCode: outcome.exitCode, text: out ? out.readFrom(0).text : '', errText: err ? err.readFrom(0).text : '' }
      } catch (e) {
        return { exitCode: -2, text: '', errText: 'spawn 失败: ' + String(e && e.message) }
      }
    }

    async function loadVisibility() {
      const out = { deepseek: true, volc: true, opencode: true, commandcode: true }
      const script = [
        'try {',
        '  const fs = require("fs"), os = require("os"), path = require("path")',
        '  console.log(fs.readFileSync(path.join(os.homedir(), ".dsh", "billing-balance.json"), "utf8"))',
        '} catch (e) { console.log("{}") }',
      ].join('\n')
      const res = await runNode(script, [], 15000)
      try {
        const body = JSON.parse((res.text || '{}').trim())
        const src = (body && body.visible) || body || {}
        for (const key of PROVIDERS) {
          if (typeof src[key] === 'boolean') out[key] = src[key]
        }
      } catch (e) { }
      return out
    }

    async function saveVisibility(visible) {
      const body = { visible: {} }
      for (const key of PROVIDERS) body.visible[key] = visible[key] !== false
      const script = [
        'const fs = require("fs"), os = require("os"), path = require("path")',
        'const dir = path.join(os.homedir(), ".dsh")',
        'fs.mkdirSync(dir, { recursive: true })',
        'fs.writeFileSync(path.join(dir, "billing-balance.json"), process.argv[1])',
      ].join('\n')
      const res = await runNode(script, [JSON.stringify(body, null, 2) + '\n'], 15000)
      if (res.exitCode !== 0) throw new Error(String(res.errText || res.text || '写入失败'))
    }

    async function fetchDeepSeek(creds) {
      if (!creds.deepseekKey) return { ok: false, at: 0, balances: [], error: '未配置 DEEPSEEK_API_KEY（~/.dsh/.credentials.yaml）' }
      const script = [
        'async function main() {',
        '  try {',
        '    const r = await fetch(process.argv[1], { headers: { Authorization: "Bearer " + process.argv[2] } })',
        '    const t = await r.text()',
        '    console.log(JSON.stringify({ status: r.status, at: Date.now(), text: t }))',
        '  } catch (e) {',
        '    console.log(JSON.stringify({ status: -1, at: Date.now(), text: "ERR " + (e && e.message) }))',
        '  }',
        '}',
        'main()',
      ].join('\n')
      const res = await runNode(script, ['https://api.deepseek.com/user/balance', creds.deepseekKey], 30000)
      if (res.exitCode !== 0) return { ok: false, at: 0, balances: [], error: String(res.errText || res.text || 'node 退出码 ' + res.exitCode).slice(0, 300) }
      try {
        const parsed = JSON.parse(res.text.trim())
        if (parsed.status !== 200) {
          let msg = 'HTTP ' + parsed.status
          try {
            const b = JSON.parse(parsed.text)
            if (b && b.error && b.error.message) msg += ': ' + b.error.message
          } catch (e) { msg += ': ' + String(parsed.text).slice(0, 200) }
          return { ok: false, at: parsed.at || 0, balances: [], error: msg }
        }
        const body = JSON.parse(parsed.text)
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
        return { ok: true, at: parsed.at || 0, isAvailable: body.is_available === true, balances: balances, error: '' }
      } catch (e) {
        return { ok: false, at: 0, balances: [], error: '响应解析失败: ' + String(e && e.message) }
      }
    }

    async function fetchVolc(creds) {
      if (!creds.volcAk || !creds.volcSk) {
        return { ok: false, at: 0, keysPresent: false, plans: [], error: '未配置火山访问密钥（AK/SK），可在下方输入保存' }
      }
      const script = [
        'const crypto = require("crypto")',
        'function sha256hex(s) { return crypto.createHash("sha256").update(s, "utf8").digest("hex") }',
        'function hmac(key, data) { return crypto.createHmac("sha256", key).update(data, "utf8").digest("hex") }',
        'function hmacBuf(keyHex, data) { return crypto.createHmac("sha256", Buffer.from(keyHex, "hex")).update(data, "utf8").digest("hex") }',
        'function uriEncode(s) { return encodeURIComponent(s).replace(/[!\'()*]/g, function (c) { return "%" + c.charCodeAt(0).toString(16).toUpperCase() }) }',
        'async function call(region, ak, sk, action) {',
        '  const pairs = [["Action", action], ["Region", region], ["Version", "2024-01-01"]]',
        '  pairs.sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0 })',
        '  const canonicalQuery = pairs.map(function (p) { return uriEncode(p[0]) + "=" + uriEncode(p[1]) }).join("&")',
        '  const xdate = new Date().toISOString().replace(/[-:]/g, "").replace(/\\.\\d{3}Z$/, "Z")',
        '  const shortDate = xdate.slice(0, 8)',
        '  const body = ""',
        '  const xContent = sha256hex(body)',
        '  const host = "open.volcengineapi.com"',
        '  const signedHeaders = "host;x-date;x-content-sha256;content-type"',
        '  const contentType = "application/json; charset=utf-8"',
        '  const canonicalHeaders = "host:" + host + "\\n" + "x-date:" + xdate + "\\n" + "x-content-sha256:" + xContent + "\\n" + "content-type:" + contentType + "\\n"',
        '  const canonicalRequest = "POST\\n/\\n" + canonicalQuery + "\\n" + canonicalHeaders + "\\n" + signedHeaders + "\\n" + xContent',
        '  const scope = shortDate + "/" + region + "/ark/request"',
        '  const stringToSign = "HMAC-SHA256\\n" + xdate + "\\n" + scope + "\\n" + sha256hex(canonicalRequest)',
        '  const kDate = hmac(sk, shortDate)',
        '  const kRegion = hmacBuf(kDate, region)',
        '  const kService = hmacBuf(kRegion, "ark")',
        '  const kSigning = hmacBuf(kService, "request")',
        '  const signature = hmacBuf(kSigning, stringToSign)',
        '  const authorization = "HMAC-SHA256 Credential=" + ak + "/" + scope + ", SignedHeaders=" + signedHeaders + ", Signature=" + signature',
        '  const ctl = new AbortController()',
        '  const to = setTimeout(function () { ctl.abort() }, 25000)',
        '  try {',
        '    const r = await fetch("https://" + host + "/?" + canonicalQuery, {',
        '      method: "POST",',
        '      headers: { "X-Date": xdate, "X-Content-Sha256": xContent, "Content-Type": contentType, "Authorization": authorization },',
        '      body: body,',
        '      signal: ctl.signal,',
        '    })',
        '    const t = await r.text()',
        '    return { status: r.status, text: t }',
        '  } finally { clearTimeout(to) }',
        '}',
        'function finiteNumber(value) {',
        '  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null',
        '  const number = Number(value)',
        '  return Number.isFinite(number) ? number : null',
        '}',
        'function parsePlan(product, resp) {',
        '  let body = null',
        '  try { body = JSON.parse(resp.text) } catch (e) { return { product: product, periods: [], error: "响应解析失败" } }',
        '  if (body && body.ResponseMetadata && body.ResponseMetadata.Error) {',
        '    const e = body.ResponseMetadata.Error',
        '    return { product: product, periods: [], error: String(e.Code || "") + ": " + String(e.Message || "") }',
        '  }',
        '  const result = (body && body.Result) || body || {}',
        '  const arr = Array.isArray(result.QuotaUsage) ? result.QuotaUsage : (Array.isArray(result.Usages) ? result.Usages : (Array.isArray(result.Details) ? result.Details : []))',
        '  // Agent Plan 未开通时也可能返回零额度窗口；仅显示正额度窗口。',
        '  const AFP_WINDOWS = [["AFPDaily", "daily"], ["AFPFiveHour", "5h"], ["AFPWeekly", "weekly"], ["AFPMonthly", "monthly"]]',
        '  const afpItems = []',
        '  if (product === "agent-plan" && !arr.length) {',
        '    for (let j = 0; j < AFP_WINDOWS.length; j++) {',
        '      const key = AFP_WINDOWS[j][0], label = AFP_WINDOWS[j][1]',
        '      const bucket = result[key]',
        '      if (!bucket || typeof bucket !== "object") continue',
        '      const quota = finiteNumber(bucket.Quota)',
        '      if (quota !== null && quota <= 0) continue',
        '      const used = bucket.Used == null ? 0 : finiteNumber(bucket.Used)',
        '      afpItems.push({ Level: label, Percent: quota ? ((used || 0) / quota) * 100 : 0, ResetTime: bucket.ResetTime, Used: used, Total: quota })',
        '    }',
        '  }',
        '  const merged = arr.length ? arr : afpItems',
        '  const periods = []',
        '  for (let i = 0; i < merged.length; i++) {',
        '    const item = merged[i]',
        '    const level = String(item.Level || item.Type || item.Period || item.Label || item.Window || "")',
        '    if (!level) continue',
        '    const total = product === "agent-plan" ? finiteNumber(item.Total == null ? item.Quota : item.Total) : (typeof item.Total === "number" && isFinite(item.Total) ? item.Total : null)',
        '    const used = product === "agent-plan" ? finiteNumber(item.Used) : (typeof item.Used === "number" && isFinite(item.Used) ? item.Used : null)',
        '    if (product === "agent-plan" && total !== null && total <= 0) continue',
        '    let pct = item.Percent',
        '    if (pct == null) pct = item.UsedPercent',
        '    if (pct == null) pct = item.UsagePercent',
        '    if (pct == null && product === "agent-plan" && total !== null && total > 0 && used !== null) pct = (used / total) * 100',
        '    if (typeof pct !== "number") pct = parseFloat(pct)',
        '    if (typeof pct !== "number" || !isFinite(pct)) pct = 0',
        '    let resetMs = 0',
        '    const rt = item.ResetTime != null ? item.ResetTime : item.ResetTimestamp',
        '    if (rt != null) {',
        '      if (typeof rt === "string") { const d = Date.parse(rt); if (isFinite(d)) resetMs = d }',
        '      else if (typeof rt === "number" && rt > 0) { resetMs = rt < 1000000000000 ? rt * 1000 : rt }',
        '    }',
        '    periods.push({ level: level, percent: Math.round(pct * 10) / 10, used: used, total: total, resetMs: resetMs })',
        '  }',
        '  return { product: product, periods: periods, error: "" }',
        '}',
        'async function main() {',
        '  const region = process.argv[1], ak = process.argv[2], sk = process.argv[3]',
        '  try {',
        '    const coding = await call(region, ak, sk, "GetCodingPlanUsage")',
        '    const codingPlan = parsePlan("coding-plan", coding)',
        '    if (coding.status !== 200 && !codingPlan.error) codingPlan.error = "HTTP " + coding.status',
        '    const afp = await call(region, ak, sk, "GetAFPUsage")',
        '    const afpPlan = parsePlan("agent-plan", afp)',
        '    if (afp.status !== 200 && !afpPlan.error) afpPlan.error = "HTTP " + afp.status',
        '    console.log(JSON.stringify({ status: 200, at: Date.now(), plans: [codingPlan, afpPlan] }))',
        '  } catch (e) {',
        '    console.log(JSON.stringify({ status: -1, at: Date.now(), text: "ERR " + (e && e.message) }))',
        '  }',
        '}',
        'main()',
      ].join('\n')
      const res = await runNode(script, [creds.region, creds.volcAk, creds.volcSk], 60000)
      if (res.exitCode !== 0) return { ok: false, at: 0, keysPresent: true, plans: [], error: String(res.errText || res.text || 'node 退出码 ' + res.exitCode).slice(0, 300) }
      try {
        const parsed = JSON.parse(res.text.trim())
        if (parsed.status !== 200) return { ok: false, at: parsed.at || 0, keysPresent: true, plans: [], error: 'HTTP ' + parsed.status + ' ' + String(parsed.text || '').slice(0, 300) }
        return { ok: true, at: parsed.at || 0, keysPresent: true, plans: parsed.plans || [], error: '' }
      } catch (e) {
        return { ok: false, at: 0, keysPresent: true, plans: [], error: '响应解析失败: ' + String(e && e.message) }
      }
    }

    // ── OpenCode Go / CommandCode ─────────────────────────────────────────────
    // 端点与字段口径对齐 api_usage_show_widget / PerfPanel（cc-switch coding_plan.rs）实测：
    // · OpenCode Go: GET https://opencode.ai/zen/go/v1/usage（Bearer sk-…）→ usage.{rolling,weekly,monthly}
    // · CommandCode: 官方 CLI 私有 /alpha 路由，credits 池给的是「剩余」，月使用率 = 已花 ÷(已花+剩余)
    const num = function (v) {
      if (v === null || v === undefined || v === '') return null
      const n = typeof v === 'number' ? v : parseFloat(v)
      return Number.isFinite(n) ? n : null
    }
    const round1 = function (n) { return Math.round(n * 10) / 10 }
    const dateMs = function (v) {
      if (v === null || v === undefined) return 0
      if (typeof v === 'number') {
        if (!Number.isFinite(v) || v <= 0) return 0
        return v < 1000000000000 ? v * 1000 : v
      }
      if (typeof v === 'string') { const t = Date.parse(v); return Number.isFinite(t) ? t : 0 }
      return 0
    }
    const parseOpenCodeUsage = function (body) {
      const usage = body && body.usage
      if (!usage || typeof usage !== 'object') return { ok: false, windows: [], plan: '', error: '响应中没有 usage 字段' }
      const raw = []
      for (const key of ['rolling', 'weekly', 'monthly']) {
        const node = usage[key]
        if (node && typeof node === 'object') raw.push([key, node])
      }
      if (!raw.length) return { ok: false, windows: [], plan: '', error: '响应中没有 rolling/weekly/monthly 窗口' }
      const values = raw.map((pair) => num(pair[1].percent) ?? 0)
      const fraction = values.every((v) => v >= 0 && v <= 1) && values.some((v) => v > 0)
      const windows = raw.map((pair) => {
        let percent = num(pair[1].percent) ?? num(pair[1].usagePercent) ?? 0
        if (fraction) percent *= 100
        const used = num(pair[1].usedDollars) ?? num(pair[1].usageDollars)
        const limit = num(pair[1].limitDollars) ?? num(pair[1].limit)
        return {
          level: pair[0],
          percent: round1(Math.min(100, Math.max(0, percent))),
          used: used, total: limit, unit: limit === null ? '' : 'USD',
          resetMs: dateMs(pair[1].resetsAt ?? pair[1].resetAt ?? pair[1].reset_at),
        }
      })
      return { ok: true, windows: windows, plan: String((body && body.plan) || usage.plan || ''), error: '' }
    }
    const commandCodePlanLabel = function (planID) {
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
    const parseCommandCode = function (root, spent, planID, periodEnd, monthlySpent) {
      const credits = (root && root.credits) || root || {}
      const monthlyRemain = Math.max(0, num(credits.monthlyCredits) ?? 0)
      const paidRemain = Math.max(0, num(credits.purchasedCredits) ?? 0) + Math.max(0, num(credits.freeCredits) ?? 0)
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
          if (!(cap > 0)) continue
          const used = num(win.used) ?? 0
          windows.push({ level: pair[1], percent: round1(Math.min(100, Math.max(0, used / cap * 100))), used: used, total: cap, unit: 'credits', resetMs: dateMs(win.resetAt) })
        }
      }
      if (monthlyRemain > 0 || monthSpent > 0) {
        const allotment = monthSpent + monthlyRemain
        windows.push({
          level: 'monthly',
          percent: allotment > 0 ? round1(Math.min(100, Math.max(0, monthSpent / allotment * 100))) : 0,
          used: monthSpent, total: allotment, unit: 'credits', resetMs: periodEnd || 0,
        })
      }
      const ok = windows.length > 0 || paidRemain > 0
      return {
        ok: ok, windows: windows, subtitle: commandCodePlanLabel(planID),
        balance: monthlyRemain > 0 ? monthlyRemain : null, balanceUnit: 'credits',
        paidBalance: paidRemain > 0 ? paidRemain : null, currency: pool > 0 ? 'USD' : '',
        error: ok ? '' : 'credits 池为 0 且无滚动窗口（套餐可能未生效，检查 Studio › Billing）',
      }
    }

    async function fetchOpenCodeGo(creds) {
      if (!creds.opencodeKey) {
        return { ok: false, at: 0, windows: [], subtitle: '', error: '未配置 OpenCode Go API Key（opencode.ai/console 的 sk- 密钥）' }
      }
      const script = [
        'async function main() {',
        '  try {',
        '    const ctl = new AbortController(); const to = setTimeout(function () { ctl.abort() }, 30000)',
        '    const r = await fetch(process.argv[1], { headers: { Authorization: "Bearer " + process.argv[2], Accept: "application/json" }, signal: ctl.signal })',
        '    const t = await r.text(); clearTimeout(to)',
        '    console.log(JSON.stringify({ status: r.status, text: t, at: Date.now() }))',
        '  } catch (e) { console.log(JSON.stringify({ status: -1, text: "ERR " + (e && e.message) })) }',
        '}',
        'main()',
      ].join('\n')
      const res = await runNode(script, ['https://opencode.ai/zen/go/v1/usage', creds.opencodeKey], 45000)
      if (res.exitCode !== 0) return { ok: false, at: 0, windows: [], subtitle: '', error: String(res.errText || res.text || 'node 退出码 ' + res.exitCode).slice(0, 300) }
      try {
        const parsed = JSON.parse(res.text.trim())
        if (parsed.status === 401 || parsed.status === 403) {
          return { ok: false, at: 0, windows: [], subtitle: '', error: '鉴权失败 (HTTP ' + parsed.status + ')，请检查 OpenCode Go API Key' }
        }
        if (parsed.status !== 200) {
          let msg = 'HTTP ' + parsed.status
          try { const b = JSON.parse(parsed.text); if (b && b.error && b.error.message) msg += ': ' + b.error.message } catch (e) { msg += ': ' + String(parsed.text).slice(0, 200) }
          return { ok: false, at: 0, windows: [], subtitle: '', error: msg }
        }
        const body = JSON.parse(parsed.text)
        const out = parseOpenCodeUsage(body)
        return { ok: out.ok, at: parsed.at || 0, windows: out.windows, subtitle: out.plan || 'Go', error: out.error }
      } catch (e) {
        return { ok: false, at: 0, windows: [], subtitle: '', error: '响应解析失败: ' + String(e && e.message) }
      }
    }

    async function fetchCommandCode(creds) {
      if (!creds.commandcodeKey) {
        return { ok: false, at: 0, windows: [], subtitle: '', error: '未配置 CommandCode API Key（commandcode.ai › Studio › API Keys）' }
      }
      const script = [
        'const base = "https://api.commandcode.ai"',
        'async function get(path, key) {',
        '  const ctl = new AbortController(); const to = setTimeout(function () { ctl.abort() }, 25000)',
        '  try {',
        '    const r = await fetch(base + path, { headers: { Authorization: "Bearer " + key, Accept: "application/json" }, signal: ctl.signal })',
        '    const t = await r.text(); let b = null; try { b = JSON.parse(t) } catch (e) { }',
        '    return { status: r.status, body: b, text: t }',
        '  } finally { clearTimeout(to) }',
        '}',
        'async function main() {',
        '  const key = process.argv[1]',
        '  try {',
        '    const who = await get("/alpha/whoami?limits=1", key)',
        '    const org = (who.body && (who.body.org || (who.body.data && who.body.data.org))) || {}',
        '    const orgId = org && org.id ? String(org.id) : ""',
        '    const query = function (extra) { const p = []; if (orgId) p.push("orgId=" + encodeURIComponent(orgId)); if (extra) p.push(extra); return p.length ? "?" + p.join("&") : "" }',
        '    const credits = await get("/alpha/billing/credits" + query(), key)',
        '    const subs = await get("/alpha/billing/subscriptions" + query(), key)',
        '    let since = ""',
        '    if (subs.body && subs.body.data && subs.body.data.currentPeriodStart) since = "since=" + encodeURIComponent(subs.body.data.currentPeriodStart)',
        '    const summary = await get("/alpha/usage/summary" + query(since), key)',
        '    console.log(JSON.stringify({ status: 200, at: Date.now(), who: who, credits: credits, subs: subs, summary: summary }))',
        '  } catch (e) { console.log(JSON.stringify({ status: -1, text: "ERR " + (e && e.message) })) }',
        '}',
        'main()',
      ].join('\n')
      const res = await runNode(script, [creds.commandcodeKey], 60000)
      if (res.exitCode !== 0) return { ok: false, at: 0, windows: [], subtitle: '', error: String(res.errText || res.text || 'node 退出码 ' + res.exitCode).slice(0, 300) }
      try {
        const parsed = JSON.parse(res.text.trim())
        if (parsed.status !== 200) return { ok: false, at: 0, windows: [], subtitle: '', error: String(parsed.text || 'HTTP ' + parsed.status).slice(0, 300) }
        for (const part of [parsed.who, parsed.credits, parsed.subs, parsed.summary]) {
          if (!part || part.status === 401 || part.status === 403) {
            return { ok: false, at: 0, windows: [], subtitle: '', error: '鉴权失败 (HTTP ' + (part ? part.status : '?') + ')，请检查 CommandCode API Key' }
          }
          if (part.status !== 200) return { ok: false, at: 0, windows: [], subtitle: '', error: 'HTTP ' + part.status }
        }
        let periodStart = '', planID = '', periodEnd = 0
        if (parsed.subs.body && parsed.subs.body.data) {
          periodStart = String(parsed.subs.body.data.currentPeriodStart || '')
          planID = String(parsed.subs.body.data.planId || '')
          periodEnd = dateMs(parsed.subs.body.data.currentPeriodEnd)
        }
        const totalCost = num(parsed.summary.body && parsed.summary.body.totalCost)
        if (totalCost === null) return { ok: false, at: 0, windows: [], subtitle: '', error: 'usage/summary 缺少 totalCost 字段（接口口径可能有变）' }
        const out = parseCommandCode(parsed.credits.body, totalCost, planID, periodEnd, num(parsed.summary.body.totalMonthlyCredits))
        return {
          ok: out.ok, at: parsed.at || 0, windows: out.windows, subtitle: out.subtitle,
          balance: out.balance, balanceUnit: out.balanceUnit, paidBalance: out.paidBalance,
          currency: out.currency, error: out.error,
        }
      } catch (e) {
        return { ok: false, at: 0, windows: [], subtitle: '', error: '响应解析失败: ' + String(e && e.message) }
      }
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
        state.keys = {
          deepseek: !!creds.deepseekKey,
          volc: !!(creds.volcAk && creds.volcSk),
          opencode: !!creds.opencodeKey,
          commandcode: !!creds.commandcodeKey,
        }
        state.sources = creds.sources
        if (state.visibility === null) state.visibility = await loadVisibility()
        // 隐藏的供应商不查询，并清空其缓存，避免读数条/悬浮提示残留旧数据
        const fetchers = { deepseek: fetchDeepSeek, volc: fetchVolc, opencode: fetchOpenCodeGo, commandcode: fetchCommandCode }
        const visible = PROVIDERS.filter((key) => state.visibility[key] !== false)
        for (const key of PROVIDERS) {
          if (!visible.includes(key)) state[key] = null
        }
        const results = await Promise.all(visible.map((key) => fetchers[key](creds)))
        const oks = visible.map((key, i) => mergeState(key, results[i]))
        const freshAt = Math.max(...visible.map((key, i) => (oks[i] ? (results[i].at || 0) : 0)), 0)
        if (freshAt > 0) state.at = freshAt
        return snapshot()
      })().catch((e) => {
        return { error: '刷新失败: ' + String(e && e.message) }
      })
      try { return await inFlight } finally { inFlight = null }
    }

    function snapshot() {
      return {
        deepseek: state.deepseek, volc: state.volc,
        opencode: state.opencode, commandcode: state.commandcode,
        at: state.at, keys: state.keys, sources: state.sources, visibility: state.visibility, region: 'cn-beijing',
      }
    }

    harness.handle('get-status', async () => snapshot())
    harness.handle('refresh', async () => { await refresh(); return snapshot() })
    harness.handle('set-volc-keys', async (args) => {
      if (credSvc === undefined) return { ok: false, error: 'credentials 服务不可用，请手动编辑 ~/.dsh/.credentials.yaml' }
      const ak = args && typeof args.ak === 'string' ? args.ak.trim() : ''
      const sk = args && typeof args.sk === 'string' ? args.sk.trim() : ''
      if ((ak && !sk) || (!ak && sk)) return { ok: false, error: 'AK 与 SK 需要同时填写或同时留空' }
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
        return { ok: false, error: '保存失败: ' + String(e && e.message) }
      }
      await refresh()
      return snapshot()
    })
    harness.handle('set-visibility', async (args) => {
      const provider = args && typeof args.provider === 'string' ? args.provider.trim().toLowerCase() : ''
      const visible = args && typeof args.visible === 'boolean' ? args.visible : null
      if (!PROVIDERS.includes(provider)) return { ok: false, error: 'provider 必须是 ' + PROVIDERS.join(' / ') }
      if (visible === null) return { ok: false, error: 'visible 必须是布尔值' }
      if (state.visibility === null) state.visibility = await loadVisibility()
      const next = { ...state.visibility, [provider]: visible }
      try {
        await saveVisibility(next)
      } catch (e) {
        ctx.logger.warn('billing-balance: 保存显示设置失败: ' + String(e && e.message))
        return { ok: false, error: '保存显示设置失败: ' + String(e && e.message) }
      }
      state.visibility = next
      await refresh()
      return snapshot()
    })
    harness.handle('set-api-keys', async (args) => {
      if (credSvc === undefined) return { ok: false, error: 'credentials 服务不可用，请手动编辑 ~/.dsh/.credentials.yaml' }
      const provider = args && typeof args.provider === 'string' ? args.provider.trim().toLowerCase() : ''
      const key = args && typeof args.key === 'string' ? args.key.trim() : ''
      const spec = {
        opencode: { name: 'OPENCODE_GO_API_KEY', aliases: ['OPENCODE_API_KEY', 'OPENCODE_ZEN_API_KEY'] },
        commandcode: { name: 'COMMANDCODE_API_KEY', aliases: ['COMMAND_CODE_API_KEY'] },
      }[provider]
      if (!spec) return { ok: false, error: 'provider 必须是 opencode 或 commandcode' }
      try {
        if (key) {
          await withRetry(() => credSvc.set(spec.name, key), 3, 250)
          for (const alias of spec.aliases) {
            try { await credSvc.unset(alias) } catch (e) { }
          }
        } else {
          for (const name of [spec.name].concat(spec.aliases)) {
            try { await withRetry(() => credSvc.unset(name), 3, 250) } catch (e) { }
          }
        }
      } catch (e) {
        ctx.logger.warn('billing-balance: 保存 ' + provider + ' API Key 失败: ' + String(e && e.message))
        return { ok: false, error: '保存失败: ' + String(e && e.message) }
      }
      await refresh()
      return snapshot()
    })

    ctx.interval(() => { refresh().catch(() => {}) }, 60000)
    refresh().catch(() => {})
  },
}
