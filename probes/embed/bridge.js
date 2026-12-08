// 注入到项目页面里的桥脚本（探针版）：改写 fetch/XHR/WebSocket/EventSource 的地址与模拟规则，并响应画布的 postMessage 指令。
;(() => {
  if (window.__miyoo) return
  const cfg = window.__MIYOO_CFG || { rules: [], base: '' }
  window.__miyoo = { cfg, hits: [] }
  const loc = location
  const toUrl = (u) => new URL(String(u), loc.href)
  // 逻辑 URL（模拟规则用）与真实 URL（P 形态下要补前缀）
  function norm(u) {
    const x = toUrl(u)
    const logical = x.origin === loc.origin ? x.pathname.slice(cfg.base.length > 0 && x.pathname.startsWith(cfg.base) ? cfg.base.length : 0) + x.search : x.href
    let real = x
    if (cfg.base && x.origin === loc.origin && !x.pathname.startsWith(cfg.base + '/')) { real = new URL(x.href); real.pathname = cfg.base + x.pathname }
    return { logical, logicalPath: x.origin === loc.origin ? logical.split('?')[0] : x.href.split('?')[0], real: real.href }
  }
  const match = (method, n) => cfg.rules.find((r) => r.method === method.toUpperCase() && (r.url === n.logicalPath || r.url === n.logical || r.url === n.real))
  const note = (kind, method, n, rule) => { const e = { kind, method, url: n.logicalPath, status: rule.status }; window.__miyoo.hits.push(e); parent.postMessage({ miyoo: 1, event: 'intercepted', ...e }, '*') }

  const _fetch = window.fetch
  window.fetch = function (input, init) {
    const method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase()
    const n = norm(input && input.url ? input.url : input)
    const rule = match(method, n)
    if (rule) { note('fetch', method, n, rule); return Promise.resolve(new Response(JSON.stringify(rule.body), { status: rule.status, headers: { 'content-type': 'application/json', 'x-miyoo-mock': 'bridge' } })) }
    return _fetch.call(this, n.real, init)
  }
  const _open = XMLHttpRequest.prototype.open, _send = XMLHttpRequest.prototype.send
  XMLHttpRequest.prototype.open = function (method, url, ...rest) { this.__m = { method: String(method).toUpperCase(), n: norm(url) }; return _open.call(this, method, this.__m.n.real, ...rest) }
  XMLHttpRequest.prototype.send = function (body) {
    const m = this.__m, rule = m && match(m.method, m.n)
    if (rule) { // 模拟 XHR：同步改写响应属性并触发 load
      note('xhr', m.method, m.n, rule)
      const self = this
      setTimeout(() => { for (const [k, v] of [['readyState', 4], ['status', rule.status], ['responseText', JSON.stringify(rule.body)], ['response', JSON.stringify(rule.body)]]) Object.defineProperty(self, k, { value: v, configurable: true }); self.dispatchEvent(new Event('readystatechange')); self.dispatchEvent(new Event('load')); self.dispatchEvent(new Event('loadend')) }, 0)
      return
    }
    return _send.call(this, body)
  }
  if (cfg.base) { // P 形态：根路径的 WebSocket / EventSource 补前缀
    const _WS = window.WebSocket
    window.WebSocket = function (url, p) { const x = new URL(String(url), loc.href); if (x.host === loc.host && !x.pathname.startsWith(cfg.base + '/')) x.pathname = cfg.base + x.pathname; return new _WS(x.href, p) }
    window.WebSocket.prototype = _WS.prototype; Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 })
    const _ES = window.EventSource
    window.EventSource = function (url, o) { return new _ES(norm(url).real, o) }
  }

  // 画布 → 页面 指令
  const cssPath = (el) => { if (el.id) return '#' + el.id; const p = []; while (el && el.nodeType === 1 && p.length < 4) { p.unshift(el.tagName.toLowerCase()); el = el.parentElement } return p.join('>') }
  window.addEventListener('message', (ev) => {
    if (ev.source !== window.parent || !ev.data || ev.data.miyoo !== 1 || !ev.data.cmd) return
    const { id, cmd, selector, x, y } = ev.data
    let result
    try {
      if (cmd === 'ping') result = 'pong'
      else if (cmd === 'text') result = document.querySelector(selector)?.textContent ?? null
      else if (cmd === 'click') { document.querySelector(selector).click(); result = true }
      else if (cmd === 'pick') { const el = document.elementFromPoint(x, y); const r = el.getBoundingClientRect(); result = { selector: cssPath(el), tag: el.tagName, text: (el.textContent || '').trim().slice(0, 40), rect: [r.x, r.y, r.width, r.height] } }
      else if (cmd === 'cookie') result = document.cookie.split(';').map((c) => c.trim().split('=')[0]).filter(Boolean).sort()
      else if (cmd === 'hits') result = window.__miyoo.hits
      else if (cmd === 'dump') result = Object.fromEntries([...document.querySelectorAll('td[id^=r-]')].map((e) => [e.id.slice(2), e.textContent]).concat([['click', document.querySelector('#click')?.textContent], ['title', document.title], ['absScript', String(window.__abs_loaded)]]))
      ev.source.postMessage({ miyoo: 1, id, ok: true, result }, '*')
    } catch (e) { ev.source.postMessage({ miyoo: 1, id, ok: false, error: String(e) }, '*') }
  })
  parent.postMessage({ miyoo: 1, event: 'ready', url: loc.href }, '*')
})()
