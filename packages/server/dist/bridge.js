(() => {
  'use strict';
  const script = document.currentScript;
  const bridgeURL = script?.src;
  let canvasOrigin = script?.dataset.miyooCanvasOrigin;
  try {
    if (window.parent.document.documentElement.hasAttribute('data-miyoo-bridge')) canvasOrigin = window.parent.origin;
  } catch { /* 根画板与宿主跨源。 */ }
  if (!canvasOrigin || window.parent === window || document.documentElement.hasAttribute('data-miyoo-bridge')) return;
  document.documentElement.setAttribute('data-miyoo-bridge', '');

  const channel = 'miyoo-bridge/1';
  const sandboxed = window.origin === 'null';
  const loadFailed = script?.dataset.miyooLoadFailed === 'true';
  let binding;
  let scheduled = false, publishedState;

  const send = message => window.parent.postMessage({ channel, ...message }, canvasOrigin);
  const snapshot = () => {
    const root = document.documentElement;
    return {
      url: location.href, route: location.pathname + location.search + location.hash,
      ...(loadFailed && { loadFailed }),
      title: document.title, scrollX: window.scrollX, scrollY: window.scrollY,
      viewport: { w: window.innerWidth, h: window.innerHeight },
      documentSize: { w: root.scrollWidth, h: root.scrollHeight }, sandboxed,
    };
  };
  function publish() {
    if (!binding || scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      if (!binding) return;
      const state = snapshot();
      const signature = JSON.stringify(state);
      if (signature !== publishedState) {
        publishedState = signature;
        signal('state', { state });
      }
    });
  }


  let canvas = false, canvasInteractive = false, canvasTool = 'preview', canvasZoomShortcuts = false, editTarget, editHit, canvasHover;
  let restoring = 0, locatingElement = false, mode = false, disclosureAction = 0;
  let canvasMetrics={x:0,y:0,sx:1,sy:1,dpr:window.devicePixelRatio||1};
  function nestedMetrics(record) {
    const rect=record.frame.getBoundingClientRect(), sx=rect.width/record.frame.offsetWidth, sy=rect.height/record.frame.offsetHeight;
    return {x:canvasMetrics.x+(rect.left+record.frame.clientLeft*sx)*canvasMetrics.sx,
      y:canvasMetrics.y+(rect.top+record.frame.clientTop*sy)*canvasMetrics.sy,
      sx:canvasMetrics.sx*sx,sy:canvasMetrics.sy*sy,dpr:canvasMetrics.dpr,clip:canvasMetrics.clip};
  }
  const properties = Object.fromEntries([
    'left', 'top', 'width', 'height', 'margin', 'gap', 'padding', 'opacity', 'borderRadius',
    'fontWeight', 'fontSize', 'lineHeight', 'letterSpacing', 'textAlign',
    'color', 'backgroundColor', 'fill', 'borderColor', 'stroke', 'borderWidth', 'border', 'display',
  ].map(prop => [prop, prop.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase())]));
  const tokenName = /^--[a-z\d_-]+$/i;
  const tokenReference = /^var\((--[a-z\d_-]+)\)$/i;
  const unsafeValue = /[;\\\x00-\x1f\x7f]|\/\*|(?:url|attr|image|expression)\s*\(|javascript\s*:/i;
  const originals = new WeakMap();
  const modified = new Set();

  function find(selector) {
    if (typeof selector !== 'string') return null;
    try {
      const element = document.querySelector(selector);
      return element?.closest('[data-miyoo-overlay]') ? null : element;
    } catch {
      return null;
    }
  }

  function selectorOf(element) {
    const unique = candidate => find(candidate) === element && document.querySelectorAll(candidate).length === 1;
    if (element.id) {
      const id = '#' + CSS.escape(element.id);
      if (unique(id)) return id;
    }
    if (element.hasAttribute('data-testid')) {
      const testId = '[data-testid="' + CSS.escape(element.getAttribute('data-testid')) + '"]';
      if (unique(testId)) return testId;
    }
    let path = '';
    for (let node = element; node; node = node.parentElement) {
      const tag = CSS.escape(node.localName);
      const classes = [...node.classList].map(name => '.' + CSS.escape(name)).join('');
      const siblings = [...(node.parentElement?.children ?? [])].filter(sibling => sibling.localName === node.localName);
      const suffix = siblings.length > 1 ? ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')' : '';
      const tail = path ? ' > ' + path : '';
      if (unique(tag + classes + tail)) return tag + classes + tail;
      path = tag + classes + suffix + tail;
      if (unique(path)) return path;
    }
    return null;
  }

  function collectTokens(element, computed) {
    const tokens = new Map();
    const names = new Set();
    const visited = new Set();
    let budget = 8192;
    const canScan = () => tokens.size < 256 && budget > 0;
    function scanStyle(style) {
      for (let i = 0; style && i < style.length && canScan(); i += 1) {
        budget -= 1;
        const name = style.item(i);
        if (!tokenName.test(name) || names.has(name)) continue;
        names.add(name);
        const value = computed.getPropertyValue(name).trim();
        if (value && !/\bvar\s*\(/i.test(value)) tokens.set(name, value);
      }
    }
    function scanRules(rules) {
      for (let i = 0; rules && i < rules.length && canScan(); i += 1) {
        budget -= 1;
        const rule = rules[i];
        scanStyle(rule.style);
        if (rule.cssRules) scanRules(rule.cssRules);
        if (rule.styleSheet) scanSheet(rule.styleSheet);
      }
    }
    function scanSheet(sheet) {
      if (visited.has(sheet)) return;
      visited.add(sheet);
      try { scanRules(sheet.cssRules); } catch { /* 跨域样式表不可读。 */ }
    }
    scanStyle(element.style);
    scanStyle(document.documentElement.style);
    for (const sheet of document.styleSheets) {
      if (!canScan()) break;
      budget -= 1;
      scanSheet(sheet);
    }
    return [...tokens].map(([name, value]) => ({ name, value }));
  }

  function describe(element, selector = selectorOf(element), includeTokens = true) {
    if (!selector || !element.isConnected) return null;
    const { x, y, width: w, height: h } = element.getBoundingClientRect();
    const computed = getComputedStyle(element);
    const text = element.getClientRects().length && computed.visibility === 'visible'
      ? (element.innerText ?? element.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 80) : '';
    return {
      selector, canSelectParent: Boolean(element.parentElement), tag: element.localName, id: element.id, classes: [...element.classList],
      text,
      rect: { x, y, w, h },
      ...(includeTokens && { tokens: collectTokens(element, computed) }),
      styles: Object.fromEntries(Object.entries(properties).map(([prop, css]) => [prop, {
        computed: computed.getPropertyValue(css), inline: element.style?.getPropertyValue(css) ?? '',
      }])),
    };
  }

  let host, measurement;
  const accentBlue = '#009bff';

  function mountSurface() {
    if (host) return;
    host = document.createElement('miyoo-review-surface');
    const shadow = host.attachShadow({mode: 'open'});
    const style = document.createElement('style');
    host.setAttribute('data-miyoo-overlay', '');
    host.setAttribute('aria-hidden', 'true');
    style.textContent = `:host{all:initial;--review-bubble-blue:${accentBlue};position:fixed;inset:0;z-index:2147483647;pointer-events:none}*{box-sizing:border-box}
    .measure{position:fixed;pointer-events:none;overflow:hidden;inset:0}
    .measure-area{position:fixed;pointer-events:none;overflow:hidden}
    .measure-label{position:fixed;pointer-events:none;max-width:min(180px,100vw);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 4px;border-radius:3px;background:var(--review-bubble-blue);color:white;font:11px/16px system-ui,sans-serif}
    .measure-label.size{background:#9533ec}`;
    shadow.append(style);
    measurement = document.createElement('div'); measurement.className = 'measure'; measurement.setAttribute('aria-hidden','true'); shadow.append(measurement);
    (document.body || document.documentElement).append(host);
    const selectionStyle = document.createElement('style');
    selectionStyle.textContent = `
    :root:is([data-miyoo-canvas-tool="edit"], [data-miyoo-canvas-tool="comment"]) [data-miyoo-canvas-hover] { outline: 1px dashed #9533ec !important; outline-offset: -1px !important; }
  `;
    (document.head || document.documentElement).append(selectionStyle);
  }

  function renderOverlay() {
    if (!host) return;
    const modal = document.querySelector('dialog:modal');
    const container = modal || document.body || document.documentElement;
    if (host.parentElement !== container) container.append(host);
    renderMeasurement();
    scheduleAnchors();
  }

  const cleanURL = () => location.pathname + location.search + location.hash;
  function selector(el) {
    if (!el || el === document.body) return 'body';
    if (el === document.documentElement) return 'html';
    if (el.id && document.querySelectorAll('#'+CSS.escape(el.id)).length === 1) return '#'+CSS.escape(el.id);
    const parts=[];
    for (let node=el; node?.parentElement && node!==document.body && parts.length<12; node=node.parentElement) {
      const peers=[...node.parentElement.children].filter(x=>x.tagName===node.tagName);
      parts.unshift(node.tagName.toLowerCase()+':nth-of-type('+(peers.indexOf(node)+1)+')');
      if (node.parentElement===document.body) parts.unshift('body');
    }
    return parts.join(' > ');
  }
  const textOf = el => (el?.getAttribute('aria-label') || el?.textContent || '').trim().replace(/\s+/g,' ').slice(0,160);
  function locator(el) { return {css:selector(el),tag:el.tagName,text:textOf(el)}; }
  function resolve(l) {
    if (!l) return null;
    let el; try { el=document.querySelector(l.css); } catch {}
    if (el?.tagName===l.tag && textOf(el)===l.text) return el;
    if (!l.text) return null;
    const matches=[...document.getElementsByTagName(l.tag)].filter(x=>textOf(x)===l.text);
    return matches.length===1 ? matches[0] : null;
  }
  function visible(el) {
    if (!el?.isConnected || el.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    const r=el.getBoundingClientRect(), s=getComputedStyle(el);
    return r.width>0 && r.height>0 && s.visibility!=='hidden' && s.display!=='none';
  }
  function point(el, anchor) {
    if (!visible(el)) return null;
    const r=el.getBoundingClientRect();
    const x=r.left+r.width*anchor.x, y=r.top+r.height*anchor.y;
    if (x<0 || x>innerWidth || y<0 || y>innerHeight) return null;
    for(let p=el.parentElement;p;p=p.parentElement) {
      const s=getComputedStyle(p), b=p.getBoundingClientRect();
      if (/(auto|scroll|hidden|clip)/.test(s.overflowY) && (y<b.top || y>b.bottom)) return null;
      if (/(auto|scroll|hidden|clip)/.test(s.overflowX) && (x<b.left || x>b.right)) return null;
    }
    const hit=document.elementsFromPoint(x,y).find(e=>e!==host);
    if (hit && hit!==el && !el.contains(hit) && !hit.contains(el)) return null;
    return {x,y,r};
  }
  function scrollState(el) {
    const out=[];
    for(let p=el.parentElement;p;p=p.parentElement) if(p.scrollHeight>p.clientHeight+2 || p.scrollWidth>p.clientWidth+2) out.push({target:locator(p),top:p.scrollTop,left:p.scrollLeft});
    return {window:{x:scrollX,y:scrollY},containers:out};
  }
  // Only UI disclosure actions that actually reveal an overlay are eligible for replay.
  const overlaySelector='[role="dialog"],[aria-modal="true"],dialog[open],[popover]:popover-open,[class*="modal"],[class*="Modal"],[class*="drawer"],[class*="Drawer"],[class*="popup"],[class*="Popup"],[class*="sheet"],[class*="Sheet"]';
  const overlays=()=>[...document.querySelectorAll(overlaySelector)].filter(visible);
  let trail=[], lastRoute=cleanURL();
  const unsafe = el => el.closest('form') || /保存|提交|确认支付|删除|清空|发送|发放|下单|购买|充值|启用|停用|退出|登录/.test(textOf(el));
  document.addEventListener('click', e=>{
    if(mode || restoring || e.composedPath().includes(host) || !e.isTrusted) return;
    const el=e.target.closest('button,a,[role="button"],[role="tab"],[aria-controls],[tabindex]') || e.target;
    if (unsafe(el)) return;
    const before=new Set(overlays()), route=cleanURL(), target=locator(el);
    scheduleDisclosure(()=>{
      if (route!==cleanURL()) {trail=[];lastRoute=cleanURL();return;}
      const opened=overlays().filter(x=>!before.has(x));
      if(opened.length && !trail.some(a=>a.target.css===target.css)) trail.push({target,overlay:locator(opened[opened.length-1])});
      else if(el.getAttribute('role')==='tab' && overlays().length) trail.push({target});
      if(trail.length>8) trail=trail.slice(-8);
    },180);
  },true);
  function context(el,x,y) {
    const r=el.getBoundingClientRect();
    const open=overlays();
    return {route:cleanURL(),title:document.title,target:locator(el),x:(x-r.left)/r.width,y:(y-r.top)/r.height,scroll:scrollState(el),trail:open.length?trail:[],overlay:open.length?locator(open[open.length-1]):null};
  }

  function scheduleDisclosure(callback, delay) {
    const action = ++disclosureAction;
    setTimeout(() => {
      if (action === disclosureAction) callback();
    }, delay);
  }

  const wait=ms=>new Promise(r=>setTimeout(r,ms));
  async function focus(note,request) {
    restoring=request;
    try {
      if(cleanURL()!==note.anchor.route) return navigateAnchor(note.anchor.route);
      if (note.anchor.frames?.length) return await focusNested(note,request);
      if(note.anchor.overlay && !visible(resolve(note.anchor.overlay))) {
        for(const action of note.anchor.trail||[]){
          if(restoring!==request)return;
          let opener;
          for(let i=0;i<30;i++){opener=resolve(action.target);if(visible(opener))break;await wait(100);}
          if(!visible(opener)||unsafe(opener))throw Error('无法恢复弹窗入口，请先打开对应弹窗');
          if(action.overlay && visible(resolve(action.overlay)))continue;
          opener.click();await wait(250);
        }
      }
      let el;
      for(let i=0;i<60;i++){
        if(restoring!==request)return;
        el=resolve(note.anchor.target);
        if(visible(el) && (!note.anchor.overlay||visible(resolve(note.anchor.overlay))))break;
        await wait(100);
      }
      if(!visible(el)||note.anchor.overlay&&!visible(resolve(note.anchor.overlay)))throw Error('目标模块尚未加载，请打开对应页面后重试');
      for(const s of [...(note.anchor.scroll?.containers||[])].reverse()){const c=resolve(s.target);if(c)c.scrollTo({top:s.top,left:s.left,behavior:'instant'});}
      window.scrollTo({top:note.anchor.scroll?.window.y||0,left:note.anchor.scroll?.window.x||0,behavior:'instant'});
      await wait(100);if(!point(el,note.anchor))el.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
      await wait(160);if(restoring!==request)return;
      if(!point(el,note.anchor))throw Error('目标被遮挡，请关闭遮挡层后重试');
      return { located: true };
    } catch(error) {if(restoring===request) throw error;}
    finally {if(restoring===request)restoring=0;}
  }
  async function focusNested(note,request) {
    const frame = find(note.anchor.frames[0].selector), record=nestedFrames.get(frame);
    if (!record || !visible(frame)) throw Error('请先打开对应的组件页面');
    frame.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
    const child = { ...note, anchor: { ...note.anchor, route: note.anchor.frames[0].route,
      frames: note.anchor.frames.slice(1) } };
    const result = await nestedRequest(record,'focusAnchor',{note:child,request});
    if (!result?.navigating) return result;
    for (let i=0;i<20;i++) {
      await wait(100);
      if (restoring !== request) return;
      if (record.synced && (await nestedRequest(record,'getState')).route === child.anchor.route) {
        return await nestedRequest(record,'focusAnchor',{note:child,request});
      }
    }
    throw Error('请先打开对应的组件页面');
  }

  const block = event => { if(event.cancelable)event.preventDefault();event.stopImmediatePropagation(); };
  function canvasHit(event){
    if (canvasTool === 'preview' || space || restoring) return true;
    if(!canvasInteractive || !canvasMetrics.clip)return false;
    const points=event.touches?.length?[...event.touches]:event.changedTouches?.length?[...event.changedTouches]:[event];
    return points.every(point=>{
      let x=point.clientX,y=point.clientY;
      if(!Number.isFinite(x)||!Number.isFinite(y)||x<0||y<0||x>=innerWidth||y>=innerHeight)return false;
      const screenX=canvasMetrics.x+x*canvasMetrics.sx,screenY=canvasMetrics.y+y*canvasMetrics.sy,c=canvasMetrics.clip;
      if(screenX<c.left||screenX>=c.right||screenY<c.top||screenY>=c.bottom)return false;
      const hit=document.elementFromPoint(x,y),target=event.target;
      if(target instanceof Element && hit && target!==hit && !target.contains(hit) && !hit.contains(target))return false;
      let child=window;
      try {while(child!==child.parent){const element=child.frameElement;if(!element)break;const rect=element.getBoundingClientRect(),sx=rect.width/element.offsetWidth,sy=rect.height/element.offsetHeight;
        x=rect.left+(element.clientLeft+x)*sx;y=rect.top+(element.clientTop+y)*sy;
        if(element.ownerDocument.elementFromPoint(x,y)!==element)return false;child=child.parent;}}
      catch { /* Cross-origin parents can only supply the visible bounds. */ }
      return true;
    });
  }
  for(const type of ['pointerdown','pointerup','pointermove','mousedown','mouseup','click','dblclick','auxclick','contextmenu','touchstart','touchmove','touchend','wheel']){
    window.addEventListener(type,event=>{if(!canvas || event.composedPath().includes(host))return;if(!canvasHit(event)){setCanvasHover(null);block(event);}}, {capture:true,passive:false});
  }

  function reportContextMenu(event) {
    if (!binding || event.defaultPrevented) return;
    event.preventDefault();
    signal('contextmenu', { x: event.clientX, y: event.clientY });
  }

  // 点选态先报告画板菜单，再由页面输入隔离器阻止事件。
  window.addEventListener('contextmenu', event => {
    if (canvasTool !== 'preview') reportContextMenu(event);
  }, true);
  window.addEventListener('contextmenu', event => {
    if (canvasTool === 'preview') reportContextMenu(event);
  });

  function setCanvasHover(element) {
    if (canvasHover === element) return;
    canvasHover?.removeAttribute('data-miyoo-canvas-hover');
    canvasHover = element;
    canvasHover?.setAttribute('data-miyoo-canvas-hover', '');
  }
  function setCanvasTool(tool) {
    if (canvasTool === tool) return;
    editTarget?.removeAttribute('data-miyoo-canvas-selected');
    editTarget = null;
    editHit = null;
    renderMeasurement();
    setCanvasHover(null);
    canvasTool = tool;
    for (const record of nestedFrames.values()) nestedPost(record,'setCanvasTool',{tool});
    mode = tool === 'comment';
    document.documentElement.dataset.miyooCanvasTool = tool;
    if (mode) {
      const modal = document.querySelector('dialog:modal');
      if (modal) modal.append(host);
    } else if (host.parentElement !== document.body) {
      document.body.append(host);
    }
  }

  function changeCanvasTool(tool) {
    if (canvasTool === tool) return;
    disclosureAction += 1;
    locatingElement = false;
    suppressTouchClick = false;
    setCanvasTool(tool);
    renderOverlay();
  }

  function pickedElement(event) {
    const element = event.composedPath().find(node => node instanceof Element);
    // Icons and inline spans inside a control are selected as their control.
    return element?.closest('button,a,input,textarea,select,[role="button"]')
      || element?.closest('svg') || element;
  }

  function selectForEdit(el, selector, locating = false) {
    if (!el?.style) return null;
    activeNested=null;
    for (const record of nestedFrames.values()) nestedPost(record,'clearSelection');
    editTarget?.removeAttribute('data-miyoo-canvas-selected');
    editTarget = el;
    editTarget.setAttribute('data-miyoo-canvas-selected','');
    locatingElement = locating;
    mountSurface();
    renderOverlay();
    const element = describe(el, selector);
    signal('inspect-select',{ element });
    return element;
  }
  function selectForHit(el) {
    if(!el?.style)return;
    if(editHit===el && editTarget?.isConnected && (editTarget===el || editTarget.contains(el))) {
      selectForEdit(editTarget.parentElement || el);
    } else {editHit=el;selectForEdit(el);}
  }
  let measureSignature = '';
  function renderMeasurement() {
    const el = (canvasTool === 'edit' || locatingElement) && editTarget;
    if (!el || !visible(el)) {
      if (measureSignature) { measurement.replaceChildren(); measureSignature=''; }
      return;
    }
    // Axis-aligned boxes only: a rotated or skewed ancestor cannot be represented by rectangular bands.
    for (let node=el;node;node=node.parentElement) {
      const transform=getComputedStyle(node).transform;
      if (transform !== 'none') {
        try { const m=new DOMMatrixReadOnly(transform); if (Math.abs(m.b)>0.001 || Math.abs(m.c)>0.001 || m.a<=0 || m.d<=0) { measurement.replaceChildren(); measureSignature=''; return; } }
        catch { measurement.replaceChildren(); measureSignature=''; return; }
      }
    }
    const s=getComputedStyle(el), r=el.getBoundingClientRect();
    if(r.right<=0 || r.bottom<=0 || r.left>=innerWidth || r.top>=innerHeight) { measurement.replaceChildren(); measureSignature=''; return; }
    const n=v=>Number.parseFloat(v)||0, px=v=>Math.round(v*10)/10;
    const p={top:n(s.paddingTop),right:n(s.paddingRight),bottom:n(s.paddingBottom),left:n(s.paddingLeft)};
    const b={top:n(s.borderTopWidth),right:n(s.borderRightWidth),bottom:n(s.borderBottomWidth),left:n(s.borderLeftWidth)};
    const width=s.width==='auto'?el.offsetWidth:n(s.width)+(s.boxSizing==='border-box'?0:p.left+p.right+b.left+b.right);
    const height=s.height==='auto'?el.offsetHeight:n(s.height)+(s.boxSizing==='border-box'?0:p.top+p.bottom+b.top+b.bottom);
    if (!(width>0 && height>0)) { measurement.replaceChildren(); measureSignature=''; return; }
    const sx=r.width/width, sy=r.height/height;
    const inner={left:r.left+b.left*sx,right:r.right-b.right*sx,top:r.top+b.top*sy,bottom:r.bottom-b.bottom*sy};
    const areas=[],labels=[];
    function area(kind,x,y,w,h,value) {
      if(w<=0 || h<=0)return;
      areas.push({kind,x,y,w,h});
      labels.push({kind,x:x+w/2,y:y+h/2,text:value});
    }
    area('padding',inner.left,inner.top,inner.right-inner.left,p.top*sy,String(px(p.top)));
    area('padding',inner.left,inner.bottom-p.bottom*sy,inner.right-inner.left,p.bottom*sy,String(px(p.bottom)));
    area('padding',inner.left,inner.top+p.top*sy,p.left*sx,Math.max(0,inner.bottom-inner.top-(p.top+p.bottom)*sy),String(px(p.left)));
    area('padding',inner.right-p.right*sx,inner.top+p.top*sy,p.right*sx,Math.max(0,inner.bottom-inner.top-(p.top+p.bottom)*sy),String(px(p.right)));
    const isFlex=/^(inline-)?flex$/.test(s.display),isGrid=/^(inline-)?grid$/.test(s.display);
    if (isFlex || isGrid) {
      const children=[...el.children].filter(child=>{const cs=getComputedStyle(child);return visible(child)&&cs.display!=='contents'&&!['absolute','fixed'].includes(cs.position);}).slice(0,100)
        .map(child=>({rect:child.getBoundingClientRect(),style:getComputedStyle(child)}));
      for (const axis of ['x','y']) {
        if (isFlex && axis !== (s.flexDirection.startsWith('row')?'x':'y')) continue;
        const sorted=[...children].sort((a,c)=>axis==='x'?a.rect.left-c.rect.left:a.rect.top-c.rect.top);
        const used=new Set();
        for (const a of sorted) {
          let best=null;
          for (const c of sorted) {
            if(a===c)continue;
            const crossStart=axis==='x'?Math.max(a.rect.top,c.rect.top):Math.max(a.rect.left,c.rect.left);
            const crossEnd=axis==='x'?Math.min(a.rect.bottom,c.rect.bottom):Math.min(a.rect.right,c.rect.right);
            const start=axis==='x'?a.rect.right+n(a.style.marginRight)*sx:a.rect.bottom+n(a.style.marginBottom)*sy;
            const end=axis==='x'?c.rect.left-n(c.style.marginLeft)*sx:c.rect.top-n(c.style.marginTop)*sy;
            if(crossEnd<=crossStart || end-start<=0.5)continue;
            if(!best || end-start<best.length) best={start,end,crossStart,crossEnd,length:end-start};
          }
          if(!best)continue;
          const scale=axis==='x'?sx:sy, actual=best.length/scale, declared=n(axis==='x'?s.columnGap:s.rowGap);
          const auto=isFlex && /^(space-between|space-around|space-evenly)$/.test(s.justifyContent) && actual>declared+0.5;
          if(!auto && (declared<=0 || Math.abs(actual-declared)>0.75))continue;
          const key=[axis,Math.round(best.start),Math.round(best.end),Math.round(best.crossStart),Math.round(best.crossEnd)].join(':');
          if(used.has(key))continue;used.add(key);
          const text=auto?'自动':String(px(actual));
          if(axis==='x')area('gap',best.start,best.crossStart,best.length,best.crossEnd-best.crossStart,text);
          else area('gap',best.crossStart,best.start,best.crossEnd-best.crossStart,best.length,text);
        }
      }
    }
    const name=(el.getAttribute('aria-label') || (el.matches('input,textarea,select')?'':textOf(el)) || el.tagName.toLowerCase()).trim().slice(0,40);
    labels.unshift({kind:'size',x:Math.max(0,r.left),y:Math.max(0,r.top-20),text:name+' · '+px(width)+' × '+px(height)+' px'});
    const signature=JSON.stringify({areas,labels,rect:[r.left,r.top,r.right,r.bottom],metrics:canvasMetrics,viewport:[innerWidth,innerHeight]});if(signature===measureSignature)return;measureSignature=signature;
    const fragment=document.createDocumentFragment();
    const ns='http://www.w3.org/2000/svg', svg=document.createElementNS(ns,'svg');
    svg.setAttribute('width','100%');svg.setAttribute('height','100%');svg.style.cssText='position:fixed;inset:0;overflow:hidden;pointer-events:none';
    const defs=document.createElementNS(ns,'defs'), dx=1/(canvasMetrics.sx*canvasMetrics.dpr),dy=1/(canvasMetrics.sy*canvasMetrics.dpr);
    for(const [kind,color] of [['padding',accentBlue],['gap','#d932b9']]){
      const pattern=document.createElementNS(ns,'pattern');pattern.id='measure-'+kind;pattern.setAttribute('patternUnits','userSpaceOnUse');pattern.setAttribute('width',8*dx);pattern.setAttribute('height',8*dy);
      const background=document.createElementNS(ns,'rect');background.setAttribute('width',8*dx);background.setAttribute('height',8*dy);background.setAttribute('fill',color);background.setAttribute('opacity','.07');pattern.append(background);
      const stripe=document.createElementNS(ns,'path');stripe.setAttribute('d',`M ${-2*dx} ${8*dy} L ${0} ${8*dy} L ${8*dx} ${0} L ${6*dx} ${0} Z M ${6*dx} ${8*dy} L ${8*dx} ${8*dy} L ${10*dx} ${6*dy} L ${8*dx} ${6*dy} Z`);stripe.setAttribute('fill',color);stripe.setAttribute('opacity','.27');pattern.append(stripe);defs.append(pattern);
    }
    svg.append(defs);
    for(const a of areas){const rect=document.createElementNS(ns,'rect');for(const [k,v] of Object.entries({x:a.x,y:a.y,width:a.w,height:a.h}))rect.setAttribute(k,v);rect.setAttribute('fill',`url(#measure-${a.kind})`);svg.append(rect);}
    const snapX=x=>(Math.round((canvasMetrics.x+x*canvasMetrics.sx)*canvasMetrics.dpr)/canvasMetrics.dpr-canvasMetrics.x)/canvasMetrics.sx;
    const snapY=y=>(Math.round((canvasMetrics.y+y*canvasMetrics.sy)*canvasMetrics.dpr)/canvasMetrics.dpr-canvasMetrics.y)/canvasMetrics.sy;
    const left=snapX(r.left),right=snapX(r.right),top=snapY(r.top),bottom=snapY(r.bottom);
    for(const box of [{x:left,y:top,width:right-left,height:dy},{x:left,y:bottom-dy,width:right-left,height:dy},{x:left,y:top,width:dx,height:bottom-top},{x:right-dx,y:top,width:dx,height:bottom-top}]){
      const rect=document.createElementNS(ns,'rect');for(const [k,v] of Object.entries(box))rect.setAttribute(k,Math.max(k==='width'||k==='height'?0:-Infinity,v));rect.setAttribute('fill','#9533ec');svg.append(rect);
    }
    fragment.append(svg);
    for(const label of labels){const div=document.createElement('div');div.className='measure-label '+label.kind;div.textContent=label.text;Object.assign(div.style,{left:label.x+'px',top:label.y+'px'});fragment.append(div);}
    measurement.replaceChildren(fragment);
    const occupied=[];
    for(const [index,node] of [...measurement.querySelectorAll('.measure-label')].entries()){
      const width=node.offsetWidth,height=node.offsetHeight,anchor=labels[index];
      const left=Math.max(0,Math.min(innerWidth-width,anchor.kind==='size'?anchor.x:anchor.x-width/2));
      const base=Math.max(0,Math.min(innerHeight-height,anchor.kind==='size'?anchor.y:anchor.y-height/2));
      let top=base;
      const overlaps=y=>occupied.some(r=>left<r.right+2&&left+width>r.left-2&&y<r.bottom+2&&y+height>r.top-2);
      if(overlaps(top)) for(let step=1;step<=occupied.length+1;step++){
        const candidates=[base+step*(height+2),base-step*(height+2)];
        const fit=candidates.find(y=>y>=0&&y+height<=innerHeight&&!overlaps(y));
        if(fit!==undefined){top=fit;break;}
      }
      Object.assign(node.style,{left:left+'px',top:top+'px'});occupied.push({left,right:left+width,top,bottom:top+height});
    }
  }

  function clearSelection() {
    editTarget?.removeAttribute('data-miyoo-canvas-selected');
    editTarget = editHit = null;
    locatingElement = false;
    for (const record of nestedFrames.values()) nestedPost(record,'clearSelection');
    activeNested = null;
    renderOverlay();
  }

  let multiTouch=false, suppressTouchClick=false, touchReset;
  window.addEventListener('touchstart',event=>{clearTimeout(touchReset);if(event.touches.length===1 && !multiTouch)suppressTouchClick=false;if(event.touches.length>=2)multiTouch=true;},true);
  for(const type of ['touchend','touchcancel'])window.addEventListener(type,event=>{if(!event.touches.length)touchReset=setTimeout(()=>{multiTouch=false;},0);},true);
  window.addEventListener('pointerup',event=>{if(canvas && canvasTool!=='preview' && multiTouch && event.pointerType==='touch'){suppressTouchClick=true;block(event);}},true);
  window.addEventListener('click',event=>{if(canvas && suppressTouchClick){suppressTouchClick=false;block(event);}},true);
  window.addEventListener('pointerdown', event => {
    if(event.pointerType==='touch')return;
    suppressTouchClick=false;
  }, true);

  function edit(el,x,y) {
    signal('annotation-add', { anchor: context(el,x,y), point: { x,y,width:innerWidth,height:innerHeight } });
  }

  window.addEventListener('pointermove', event => {
    if (!canvas || canvasTool === 'preview' || space || restoring || event.composedPath().includes(host)) return;
    const el = canvasTool === 'comment' ? pickedElement(event) : event.composedPath().find(node => node instanceof Element);
    if (canvasHover === el) return;
    signal('inspect-hover', { element: el ? describe(el, undefined, false) : null });
  }, true);

  for (const type of ['pointerdown','pointerup','mousedown','mouseup',
    'pointermove','click','dblclick','auxclick','contextmenu','dragstart']) {
    window.addEventListener(type, event => {
      if (!canvas || canvasTool === 'preview' || restoring || event.composedPath().includes(host)) return;
      const picking = type === 'click' || (type === 'pointerup' && event.pointerType === 'touch');
      if (type !== 'pointermove' && !picking) { block(event); return; }
      if (type === 'click' && event.pointerType === 'touch') { block(event); return; }
      if(type==='pointerup' && event.pointerType==='touch'){suppressTouchClick=true;setTimeout(()=>{suppressTouchClick=false;},700);}
      const el = canvasTool === 'comment' ? pickedElement(event) : event.composedPath().find(node => node instanceof Element);
      block(event);
      if (type === 'pointermove') {
        setCanvasHover(el);
      } else if (el && canvasTool === 'comment') {
        setCanvasHover(null);
        edit(el,event.clientX,event.clientY);
      } else if (el) selectForHit(pickedElement(event));
    },{capture:true,passive:false});
  }

  for (const type of ['touchstart','touchmove','touchend','touchcancel','wheel']) {
    window.addEventListener(type, event => {
      if (canvas && canvasTool !== 'preview' && !space) block(event);
    }, {capture:true,passive:false});
  }
  window.addEventListener('pointerout', event => {
    if (!event.relatedTarget) setCanvasHover(null);
  },true);

  window.addEventListener('keydown', event => {
    if (!canvasInteractive || event.code === 'Space') return;
    forwardCanvasKey(event,signal);
  }, true);

  function forwardCanvasKey(event,send) {
    if(!canvas||!channel||event.isComposing||event.defaultPrevented)return;
    if (event.isTrusted && !event.repeat && event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey &&
        event.key === '.' && !document.querySelector('dialog[open]')) {
      // The iframe can keep keyboard focus after the pointer moves back to the canvas.
      if (document.documentElement.matches(':hover')) block(event);
      send('shortcut',{key:'toggle-panels'});
      return;
    }
    if(event.composedPath().includes(host)) {
      return;
    }
    const picking=canvasTool!=='preview', key=event.key.toLowerCase();
    const input=event.composedPath().some(node=>node.isContentEditable||
      node.matches?.('input,textarea,select,[role="textbox"],[role="searchbox"],[role="combobox"],[role="spinbutton"]'));
    if (input && key !== 'escape') return;
    if (canvasZoomShortcuts && event.isTrusted && event.metaKey && !event.ctrlKey && !event.altKey) {
      const zoom = key === '0' ? 'zoom-fit' : key === '-' || key === '−' ? 'zoom-out'
        : key === '+' || key === '=' ? 'zoom-in' : '';
      if (zoom) {
        block(event);
        send('shortcut',{key:zoom});
        return;
      }
    }
    if (canvasTool === 'edit' && event.isTrusted && key === 'z' && !event.repeat && !event.altKey && !event.shiftKey
      && event.ctrlKey !== event.metaKey) {
      block(event);
      send('shortcut',{key:'undo-style'});
      return;
    }
    if (event.isTrusted && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey &&
      ((picking && key==='escape') || (!input && (key==='v'||key==='c'||(picking&&key==='z'))))) {
      block(event);
      send('shortcut',{key});
    } else if (picking && key!=='tab' && !event.metaKey && !event.ctrlKey) block(event);
  }

  window.addEventListener('keydown', event => {
    if (!canvas || !canvasInteractive || canvasTool !== 'edit' || event.defaultPrevented ||
        !event.isTrusted || event.isComposing || event.repeat || event.altKey || !event.shiftKey ||
        event.ctrlKey === event.metaKey || event.key.toLowerCase() !== 'z' ||
        event.composedPath().some(node=>node.isContentEditable||
          node.matches?.('input,textarea,select,[role="textbox"],[role="searchbox"],[role="combobox"],[role="spinbutton"]'))) return;
    block(event);
    signal('shortcut',{key:'undo-style',redo:true});
  }, true);
  // 展开简写属性，保留混用长写与 !important 的内联声明。
  const shorthandParts = {
    padding: ['top', 'right', 'bottom', 'left'].map(side => 'padding-' + side),
    margin: ['top', 'right', 'bottom', 'left'].map(side => 'margin-' + side),
    borderRadius: ['top-left', 'top-right', 'bottom-right', 'bottom-left'].map(corner => 'border-' + corner + '-radius'),
    borderColor: ['top', 'right', 'bottom', 'left'].map(side => 'border-' + side + '-color'),
    borderWidth: ['top', 'right', 'bottom', 'left'].map(side => 'border-' + side + '-width'),
    border: ['top', 'right', 'bottom', 'left'].flatMap(side =>
      ['width', 'style', 'color'].map(part => 'border-' + side + '-' + part))
      .concat(['source', 'slice', 'width', 'outset', 'repeat'].map(part => 'border-image-' + part)),
    gap: ['row-gap', 'column-gap'],
  };

  const styleFamily = prop => ['border', 'borderWidth', 'borderColor'].includes(prop) ? 'border' : prop;
  const relatedShorthands = {
    border: ['border-color', 'border-width', 'border-style', 'border-top', 'border-right',
      'border-bottom', 'border-left', 'border-image'],
  };

  function variableShorthands(source, names) {
    if (!source || !/\bvar\s*\(/i.test(source)) return [];
    const declarations = [];
    let start = 0;
    let depth = 0;
    // 只按顶层分号切分，跳过字符串、注释、转义及函数参数。
    const boundaries = source.matchAll(/\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\\[\s\S]|[()[\]{};]/g);
    function collect(end) {
      const declaration = source.slice(start, end).replace(/^(?:\s|\/\*[\s\S]*?\*\/)+/, '');
      const colon = declaration.indexOf(':');
      if (colon < 0) return;
      const name = declaration.slice(0, colon).trim().toLowerCase();
      if (!names.includes(name)) return;
      const value = declaration.slice(colon + 1).trim();
      if (!/\bvar\s*\(/i.test(value)) return;
      const important = /!\s*important\s*$/i.exec(value);
      declarations.push([name, important ? value.slice(0, important.index).trim() : value, important ? 'important' : '']);
    }
    for (const { 0: token, index } of boundaries) {
      if ('([{'.includes(token)) depth += 1;
      else if (')]}'.includes(token)) depth = Math.max(0, depth - 1);
      else if (token === ';' && depth === 0) {
        collect(index);
        start = index + 1;
      }
    }
    collect(source.length);
    return declarations.sort((a, b) => a[2].length - b[2].length);
  }

  function snapshotInline(style, family, source) {
    const css = properties[family];
    const shorthands = [css, ...(relatedShorthands[family] ?? [])];
    const parts = shorthandParts[family];
    const names = parts ? [...shorthands, ...parts] : [css];
    // 含变量的简写会将长写留在 CSSOM 的待替换状态，需要保留原始简写。
    const read = name => [name, style.getPropertyValue(name), style.getPropertyPriority(name)];
    const longhands = (parts ?? names).map(read);
    const variables = parts ? shorthands.map(read).filter(([, value]) => /\bvar\s*\(/i.test(value)) : [];
    const pending = parts && Array.from(style, (_, index) => style.item(index))
      .some(name => parts.includes(name) && !style.getPropertyValue(name));
    // Chrome 的 CSSOM 在变量简写被部分长写覆盖时返回空值，原声明仍可从初始内联文本取回。
    const raw = pending ? variableShorthands(source, shorthands) : [];
    return { names, declarations: [...(raw.length ? raw : variables), ...longhands.filter(([, value]) => value)] };
  }

  function restore(style, { names, declarations }) {
    for (const name of names) style.removeProperty(name);
    for (const [name, value, priority] of declarations) style.setProperty(name, value, priority);
  }


  function applyStyles({ selector, patch = {}, reset = false }, element = find(selector), replay = false, overwritten = []) {
    if (!element?.style) return null;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('样式草稿格式无效');
    const entries = Object.entries(patch);
    const style = element.style;
    const computed = getComputedStyle(element);
    function validValue(css, value) {
      if (typeof value !== 'string' || unsafeValue.test(value) || !CSS.supports(css, value)) return false;
      if (!/\bvar\s*\(/i.test(value)) return true;
      const name = tokenReference.exec(value.trim())?.[1];
      if (!name) return false;
      const resolved = computed.getPropertyValue(name).trim();
      return resolved !== '' && !unsafeValue.test(resolved) && !/\bvar\s*\(/i.test(resolved) && CSS.supports(css, resolved);
    }
    for (const [prop, value] of entries) {
      if (!Object.hasOwn(properties, prop) || (value !== null && value !== '' &&
          !validValue(properties[prop], value))) throw new Error('样式值或属性无效：' + prop);
    }
    const { tracked, inline, source } = originals.get(element) ??
      { tracked: new Map(), inline: new Map(), source: element.getAttribute('style') };
    for (const family of overwritten) {
      const baseline = inline.get(family);
      const prior = new Map(baseline.declarations.map(([name, value, priority]) => [name, [value, priority]]));
      const expected = new Map(originals.get(element).expected.get(family).map(([name, value, priority]) => [name, [value, priority]]));
      const declarations = baseline.names.flatMap(name => {
        const value = [style.getPropertyValue(name), style.getPropertyPriority(name)];
        const previous = expected.get(name);
        const effective = value[0] === previous[0] && value[1] === previous[1] ? prior.get(name) : value;
        return effective?.[0] ? [[name, ...effective]] : [];
      });
      inline.set(family, { ...baseline, declarations });
    }
    const updates = reset ? [...tracked.keys()].map(prop => [prop, null]) : entries;
    const affected = new Set(updates.map(([prop]) => styleFamily(prop)));
    for (const family of affected) {
      if (inline.has(family)) restore(style, inline.get(family));
    }
    // 相互覆盖的简写与长写共享内联基线，撤销一项后重放同组仍生效的草稿。
    for (const [prop, value] of updates) {
      const family = styleFamily(prop);
      if (!value) {
        tracked.delete(prop);
        continue;
      }
      if (!inline.has(family)) inline.set(family, snapshotInline(style, family, source));
      const before = tracked.get(prop)?.before ?? computed.getPropertyValue(properties[prop]);
      tracked.set(prop, { before, value });
    }
    for (const family of affected) {
      const group = [...tracked].filter(([prop]) => styleFamily(prop) === family);
      // 兼容旧版 border 草稿，颜色与宽度的显式修改优先。
      group.sort(([a], [b]) => Number(b === 'border') - Number(a === 'border'));
      for (const [prop, { before, value }] of group) {
        const css = properties[prop];
        style.setProperty(css, value, 'important');
        const hasToken = tokenReference.test(value.trim());
        if (!hasToken && group.length === 1 && computed.getPropertyValue(css) === before) {
          restore(style, inline.get(family));
          tracked.delete(prop);
        }
      }
      if (!group.some(([prop]) => tracked.has(prop))) inline.delete(family);
    }
    if (tracked.size) {
      const expected = new Map([...inline].map(([family, { names }]) =>
        [family, names.map(name => [name, style.getPropertyValue(name), style.getPropertyPriority(name)])]));
      originals.set(element, { tracked, inline, source, expected });
      if (!replay) styleEntries.set(selector, { element, route: cleanURL(),
        properties: Object.fromEntries([...tracked].map(([prop, info]) => [prop, info.value])) });
      modified.add(element);
    } else {
      modified.delete(element);
      originals.delete(element);
      if (!replay || styleEntries.get(selector)?.element === element) styleEntries.delete(selector);
    }
    renderOverlay();
    if (replay) return;
    const snapshot = describe(element, selector);
    return { element: snapshot, changes: [...tracked].map(([prop, { before, value }]) => {
      const token = tokenReference.exec(value.trim());
      return {
        prop, before, after: snapshot.styles[prop].computed, value,
        ...(token && { token: { reference: token[0], value: computed.getPropertyValue(token[1]).trim() } }),
      };
    }) };
  }

  function resetAllStyles() {
    for (const element of modified) {
      for (const original of originals.get(element).inline.values()) restore(element.style, original);
      originals.delete(element);
    }
    modified.clear();
    styleEntries.clear();
    for (const record of nestedFrames.values()) nestedPost(record,'resetAllStyles');
    renderOverlay();
  }


  const styleEntries = new Map();

  function reconcileStyles() {
    const route = cleanURL();
    for (const [selector, entry] of styleEntries) {
      const el = entry.route === route ? find(selector) : null;
      const previous = originals.get(entry.element);
      if (entry.element !== el && previous) {
        for (const original of previous.inline.values()) restore(entry.element.style, original);
        originals.delete(entry.element);
        modified.delete(entry.element);
      }
      if (!el?.style || el.closest('script,style,link')) continue;
      const current = originals.get(el);
      const overwritten = [...current?.expected ?? []].filter(([, declarations]) => declarations.some(
        ([name, value, priority]) => el.style.getPropertyValue(name) !== value || el.style.getPropertyPriority(name) !== priority));
      if (current && !overwritten.length) continue;
      try {
        applyStyles({ selector, patch: entry.properties }, el, true, overwritten.map(([family]) => family));
        entry.element = el;
      } catch { /* 页面令牌变化时，继续校验其它元素的草稿。 */ }
    }
  }
  let pendingStyleUpdate = 0;
  function scheduleStyles() {
    if (pendingStyleUpdate) return;
    pendingStyleUpdate = requestAnimationFrame(() => { pendingStyleUpdate = 0; reconcileStyles(); });
  }
  const navigation = {
    back: () => history.back(),
    forward: () => history.forward(),
    reload: () => location.reload(),
  };

  const nestedFrames = new Map();
  let activeNested, nestedObserver;
  let notes = [], anchorFrame = 0, anchorSignature = '';

  function nestedPost(record, cmd, payload = {}, id = crypto.randomUUID()) {
    if (!record.connected) return;
    record.frame.contentWindow.postMessage({
      channel, type: 'request', frameId: record.frameId, token: record.token, id, cmd, payload,
    }, window.origin);
  }

  function nestedRequest(record, cmd, payload) {
    if (!record.connected) throw new Error('组件页面尚未就绪');
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        record.pending.delete(id);
        reject(new Error('组件页面桥响应超时'));
      }, cmd === 'focusAnchor' ? 14000 : 1500);
      record.pending.set(id, { resolve, reject, timer });
      nestedPost(record, cmd, payload, id);
    });
  }

  function nestedPoint(record,point) {
    if (!point) return null;
    const rect=record.frame.getBoundingClientRect(),scaleX=rect.width/record.frame.offsetWidth,scaleY=rect.height/record.frame.offsetHeight;
    return {x:rect.left+(record.frame.clientLeft+point.x)*scaleX,
      y:rect.top+(record.frame.clientTop+point.y)*scaleY,width:innerWidth,height:innerHeight};
  }

  function setCanvasZoomShortcuts(active) {
    if (canvasZoomShortcuts === active) return;
    canvasZoomShortcuts = active;
    for (const record of nestedFrames.values()) nestedPost(record,'canvas-zoom-shortcuts',{active});
  }

  function nestedNotes(record) {
    const css = selectorOf(record.frame);
    return notes.filter(note => note.anchor.frames?.[0]?.selector === css).map(note => ({...note,anchor:{...note.anchor,
      route:note.anchor.frames[0].route,frames:note.anchor.frames.slice(1)}}));
  }

  function syncNested(record) {
    if (!record.connected) return;
    nestedPost(record,'setCanvasTool',{tool:canvasTool});
    nestedPost(record,'canvas-zoom-shortcuts',{active:canvasZoomShortcuts});
    nestedPost(record,'canvas-metrics',{active:canvasInteractive,metrics:nestedMetrics(record)});
    nestedPost(record,'syncAnchors',{notes:nestedNotes(record)});
  }

  function disconnectNested(record) {
    record.connected = false;
    record.synced = false;
    record.points = {};
    for (const pending of record.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('组件页面桥已断开'));
    }
    record.pending.clear();
    if (activeNested === record) activeNested = null;
    scheduleAnchors();
  }

  function sameOriginFrame(frame) {
    try {
      return !sandboxed && frame.contentDocument?.head && frame.contentWindow.origin === window.origin
        ? frame.contentDocument : null;
    } catch { return null; }
  }

  function nestedDocument(record) {
    const doc = sameOriginFrame(record.frame);
    if (doc !== record.document) {
      disconnectNested(record);
      record.document = doc;
    }
    return doc;
  }

  function scanNested() {
    for (const [frame,record] of nestedFrames) if (!frame.isConnected) {
      disconnectNested(record);
      frame.removeEventListener('load',record.load);
      nestedFrames.delete(frame);
    }
    for (const frame of document.querySelectorAll('iframe')) {
      if (nestedFrames.has(frame)) continue;
      const record = {frame,frameId:crypto.randomUUID(),pending:new Map(),points:{}};
      const connect = () => {
        const doc = nestedDocument(record);
        if (!doc || !bridgeURL) return;
        if (doc.URL === 'about:blank' && (frame.hasAttribute('src') || frame.hasAttribute('srcdoc'))) return;
        if (doc.documentElement.hasAttribute('data-miyoo-bridge')) bindNested(record);
        if (!doc.documentElement.hasAttribute('data-miyoo-bridge') && !doc.querySelector('script[data-miyoo-canvas-origin]')) {
          const script = doc.createElement('script');
          script.dataset.miyooCanvasOrigin = window.origin;
          script.src=bridgeURL;doc.head.append(script);
        }
      };
      record.load = connect;
      nestedFrames.set(frame,record);frame.addEventListener('load',connect);connect();
    }
  }

  function startNested() {
    if (nestedObserver) return;
    nestedObserver = new MutationObserver(scanNested);
    nestedObserver.observe(document.documentElement,{childList:true,subtree:true});scanNested();
  }

  function nestedSelector(record, selector) {
    return 'miyoo-frame:' + JSON.stringify([selectorOf(record.frame), selector]);
  }

  function viaNested(cmd, payload, local) {
    if (!payload.selector?.startsWith?.('miyoo-frame:')) return local(payload);
    const [frame, selector] = JSON.parse(payload.selector.slice('miyoo-frame:'.length));
    const record = nestedFrames.get(find(frame));
    if (!record?.connected || !nestedDocument(record)) return null;
    return nestedRequest(record, cmd, { ...payload, selector });
  }

  function bindNested(record) {
    if (record.connected) return;
    record.token = crypto.randomUUID();
    record.connected = true;
    record.frame.contentWindow.postMessage({ channel, type: 'init', frameId: record.frameId, token: record.token }, window.origin);
  }

  function receiveNested(event) {
    if (!binding || sandboxed || event.origin !== window.origin) return;
    const data = event.data;
    if (data?.channel !== channel) return;
    let record = [...nestedFrames.values()].find(record => event.source === record.frame.contentWindow);
    if (!record && data.type === 'hello') {
      scanNested();
      record = [...nestedFrames.values()].find(record => event.source === record.frame.contentWindow);
    }
    if (!record || !nestedDocument(record)) return;
    if (data.type === 'hello' && data.sandboxed === false) {
      bindNested(record);
      return;
    }
    if (!record.connected || data.frameId !== record.frameId || data.token !== record.token) return;
    if (data.type === 'pagehide') {
      disconnectNested(record);
    } else if (data.type === 'state') {
      if (!record.synced) {
        record.synced = true;
        syncNested(record);
      }
      scheduleAnchors();
    } else if (data.type === 'response') {
      const pending = record.pending.get(data.id);
      if (!pending) return;
      record.pending.delete(data.id);
      clearTimeout(pending.timer);
      if (!data.ok) pending.reject(new Error(data.error));
      else {
        const result = data.result;
        const element = result?.element ?? result;
        if (element?.selector) element.selector = nestedSelector(record, element.selector);
        pending.resolve(result);
      }
    } else if (data.type === 'inspect-select' && canvasTool === 'edit') {
      activeNested=record;
      editTarget?.removeAttribute('data-miyoo-canvas-selected');editTarget=null;editHit=null;
      renderMeasurement();
      for (const other of nestedFrames.values()) if (other !== record) nestedPost(other,'clearSelection');
      const element = data.element && { ...data.element, selector: nestedSelector(record, data.element.selector) };
      signal('inspect-select', { element });
    } else if (data.type === 'annotation-add' && canvasTool === 'comment') {
      const { anchor, point } = data;
      signal('annotation-add', { point: nestedPoint(record, point), anchor: {
        ...anchor, route: cleanURL(), frames: [{ selector: selectorOf(record.frame), route: anchor.route }, ...anchor.frames || []],
      } });
    } else if (data.type === 'anchor-points') {
      record.points = data.points;
      scheduleAnchors();
    } else if (data.type === 'shortcut') {
      signal('shortcut', { key: data.key, redo: data.redo });
    } else if (data.type === 'space') {
      signal('space', { active: data.active === true });
    }
  }

  function syncAnchors({ notes: entries }) {
    notes = Array.isArray(entries) ? entries : [];
    for (const record of nestedFrames.values()) nestedPost(record,'syncAnchors',{notes:nestedNotes(record)});
    scheduleAnchors();
  }

  function scheduleAnchors() {
    if (!binding || anchorFrame || !notes.length && !anchorSignature) return;
    anchorFrame = requestAnimationFrame(() => {
      anchorFrame = 0;
      const route = cleanURL();
      const points = Object.create(null);
      for (const { id, anchor } of notes) {
        if (anchor?.route !== route) continue;
        if (anchor.frames?.length) {
          const record = nestedFrames.get(find(anchor.frames[0].selector));
          const local = record?.points?.[id];
          if (local === null || record && !visible(record.frame)) points[id] = null;
          else if (local) {
            const screen = nestedPoint(record,local);
            const hit = document.elementFromPoint(screen.x,screen.y);
            points[id] = hit === record.frame ? screen : null;
          }
          continue;
        }
        const el = resolve(anchor.target);
        if (!el) continue;
        const visiblePoint = point(el, anchor);
        points[id] = visiblePoint ? { x: visiblePoint.x, y: visiblePoint.y, width: innerWidth, height: innerHeight } : null;
      }
      const signature = JSON.stringify(points);
      if (signature !== anchorSignature) {
        anchorSignature = signature;
        signal('anchor-points', { points });
      }
      if (notes.length) scheduleAnchors();
    });
  }

  function navigateAnchor(route) {
    if (typeof route !== 'string' || !route.startsWith('/') || route.startsWith('//')) return null;
    const url = new URL(route,location.href);
    if (url.origin !== location.origin) return null;
    setTimeout(() => location.assign(url.href), 0);
    return { navigating: true };
  }

  function targetAt(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('点选坐标无效');
    return document.elementsFromPoint(x, y).find(element => !element.closest('[data-miyoo-overlay]'));
  }

  const commands = {
    setInspectMode({ active }) {
      changeCanvasTool(active ? 'edit' : 'preview');
    },
    setCanvasTool({ tool }) {
      if (!['preview','edit','comment'].includes(tool)) throw new Error('画布工具无效');
      changeCanvasTool(tool);
    },
    'canvas-zoom-shortcuts'({ active }) {
      setCanvasZoomShortcuts(active === true);
    },
    'canvas-metrics'({ active, metrics }) {
      if (!metrics || !(metrics.sx > 0 && metrics.sy > 0 && metrics.dpr > 0)) return;
      canvasInteractive = active === true;
      canvasMetrics = metrics;
      if (!canvasInteractive) setCanvasHover(null);
      for (const record of nestedFrames.values()) {
        nestedPost(record,'canvas-metrics',{active:canvasInteractive,metrics:nestedMetrics(record)});
      }
      renderOverlay();
    },
    'canvas-select-parent'() {
      if (activeNested) return nestedRequest(activeNested,'canvas-select-parent');
      return selectForEdit(editTarget?.parentElement);
    },
    pickAt: ({ x,y }) => selectForEdit(targetAt(x,y)),
    selectElement: payload => viaNested('selectElement', payload, ({ selector }) => {
      const element = find(selector);
      element?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      return selectForEdit(element, selector, true);
    }),
    clearSelection,
    applyStyles: payload => viaNested('applyStyles', payload, applyStyles),
    resetAllStyles,
    syncAnchors,
    syncLinkAnchors,
    captureAnchor({ x,y }) {
      const el = targetAt(x,y);
      return el ? context(el,x,y) : null;
    },
    focusAnchor: ({ note, request }) => focus(note,request),
    ping: () => 'pong',
    getState: snapshot,
    navigate({ action }) {
      if (!Object.hasOwn(navigation, action)) throw new Error('导航操作无效');
      setTimeout(navigation[action], 0);
    },
    scrollTo({ x, y }) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('滚动坐标无效');
      window.scrollTo({ left: x, top: y, behavior: 'instant' });
      updatePage();
      return { scrollX: window.scrollX, scrollY: window.scrollY };
    },
    setTheme({ theme }) {
      if (typeof theme !== 'string') throw new Error('主题无效');
      window.dispatchEvent(new CustomEvent('miyoo:theme', { detail: { theme } }));
    },
  };

  function announce() {
    setTimeout(() => send({ type: 'hello', sandboxed }), 0);
  }

  function updatePage() {
    if (!binding) return;
    if (lastRoute !== cleanURL()) {
      trail = [];
      lastRoute = cleanURL();
    }
    publish();
    renderOverlay();
    if (styleEntries.size) scheduleStyles();
    if (linkAnchorEntries.length || linkAnchorSignature) scheduleLinkAnchors();
    for (const record of nestedFrames.values()) {
      nestedPost(record,'canvas-metrics',{active:canvasInteractive,metrics:nestedMetrics(record)});
    }
  }

  for (const name of ['scroll', 'resize', 'hashchange', 'popstate', 'toggle', 'close']) {
    window.addEventListener(name, updatePage, { capture: true, passive: true });
  }
  for (const name of ['pushState', 'replaceState']) {
    const original = history[name];
    history[name] = function (...args) {
      const result = Reflect.apply(original, this, args);
      updatePage();
      return result;
    };
  }
  window.addEventListener('pageshow', event => {
    if (event.persisted) binding = undefined;
    announce();
  });
  if (document.readyState === 'complete') announce();

  function signal(type, detail) {
    if (binding) send({ type, ...binding, ...detail });
  }
  window.addEventListener('pagehide', () => {
    changeCanvasTool('preview');
    resetAllStyles();
    clearLinkAnchors();
    signal('pagehide');
    binding = undefined;
    canvas = false;
  });
  let space = false;
  function releaseSpace() {
    if (!space) return;
    space = false;
    signal('space', { active: false });
  }
  window.addEventListener('keydown', event => {
    if (!binding || !canvasInteractive || event.code !== 'Space' || event.altKey || event.ctrlKey || event.metaKey ||
        event.isComposing || event.defaultPrevented || event.target.closest?.('input,textarea,select,button,a,[contenteditable],[role="button"]')) return;
    event.preventDefault();
    space = true;
    signal('space', { active: true });
  }, true);
  window.addEventListener('keyup', event => { if (event.code === 'Space') releaseSpace(); });
  window.addEventListener('blur', releaseSpace);

  let pageObserver;
  window.addEventListener('message', async event => {
    const data = event.data;
    if (event.source !== window.parent) {
      receiveNested(event);
      receiveNestedLinkEvent(event);
      return;
    }
    if (event.origin !== canvasOrigin || data?.channel !== channel) return;
    if (!binding && data.type === 'init' && typeof data.frameId === 'string' && typeof data.token === 'string') {
      binding = { frameId: data.frameId, token: data.token };
      canvas = true;
      mountSurface();
      if (!sandboxed) startNested();
      pageObserver ??= new MutationObserver(updatePage);
      pageObserver.observe(document.documentElement,{childList:true,subtree:true,attributes:true,characterData:true});
      const state = snapshot();
      publishedState = JSON.stringify(state);
      signal('state', { state });
      return;
    }
    if (!binding || data.frameId !== binding.frameId || data.token !== binding.token ||
        data.type !== 'request' || typeof data.id !== 'string') return;
    const received = binding;
    let reply;
    try {
      if (!Object.hasOwn(commands, data.cmd)) throw new Error('桥接指令不受支持');
      reply = { ok: true, result: await commands[data.cmd](data.payload ?? {}) };
    } catch (error) {
      reply = { ok: false, error: error.message };
    }
    if (received === binding) signal('response', { id: data.id, ...reply });
  });
  let linkAnchorEntries = [], linkAnchorFrame = 0, linkAnchorSignature = '', linkResizeObserver;
  const roundCoord = value => Math.round(value * 100) / 100;
  const normAnchorText = value => String(value ?? '').trim().replace(/\s+/g, ' ');
  const interactiveAnchorSelector = 'button,a,[role="button"],[role="tab"],[role="menuitem"],[role="link"],input,select,textarea,[tabindex]';

  function anchorRouteMatches(expected) {
    if (typeof expected !== 'string' || !expected.trim()) return true;
    const target = expected.trim();
    const current = cleanURL();
    if (current === target) return true;
    return !/[?#]/.test(target) && location.pathname === target;
  }

  function isLinkTargetVisible(el) {
    if (!el?.isConnected) return false;
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      if (node.hasAttribute('hidden') || node.hasAttribute('inert') || node.getAttribute('aria-hidden') === 'true') return false;
      if (node.tagName === 'DETAILS' && !node.open && !el.closest('summary')) return false;
      const cs = getComputedStyle(node);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number.parseFloat(cs.opacity) === 0) return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function clipRectToAncestors(rect, referenceEl) {
    let left = Math.max(rect.left, 0), top = Math.max(rect.top, 0);
    let right = Math.min(rect.right, innerWidth), bottom = Math.min(rect.bottom, innerHeight);
    for (let p = referenceEl?.parentElement; p; p = p.parentElement) {
      const s = getComputedStyle(p);
      const overflowX = /(auto|scroll|hidden|clip)/.test(s.overflowX);
      const overflowY = /(auto|scroll|hidden|clip)/.test(s.overflowY);
      if (!overflowX && !overflowY) continue;
      const b = p.getBoundingClientRect();
      if (overflowX) { left = Math.max(left, b.left); right = Math.min(right, b.right); }
      if (overflowY) { top = Math.max(top, b.top); bottom = Math.min(bottom, b.bottom); }
    }
    if (right <= left || bottom <= top) return null;
    return { x: roundCoord(left), y: roundCoord(top), w: roundCoord(right - left), h: roundCoord(bottom - top) };
  }

  function resolveLinkByText(rawText) {
    const target = normAnchorText(rawText);
    if (!target) return null;
    const matches = [];
    for (const el of document.querySelectorAll('*')) {
      if (el === document.documentElement || el === document.body) continue;
      if (el.closest('[data-miyoo-overlay],script,style,noscript,template,svg')) continue;
      const aria = normAnchorText(el.getAttribute('aria-label'));
      const text = el.tagName === 'INPUT' && /^(button|submit|reset)$/i.test(el.type)
        ? normAnchorText(el.value)
        : normAnchorText(el.textContent);
      if (aria !== target && text !== target) continue;
      matches.push(el);
    }
    if (!matches.length) return null;
    const matchSet = new Set(matches);
    const hasChildMatch = (el, onlyInteractive) => matches.some(other =>
      other !== el && el.contains(other) && (!onlyInteractive || other.matches(interactiveAnchorSelector)));
    matches.sort((a, b) => {
      const visDiff = Number(isLinkTargetVisible(b)) - Number(isLinkTargetVisible(a));
      if (visDiff) return visDiff;
      const intLeafA = a.matches(interactiveAnchorSelector) && !hasChildMatch(a, true) ? 0 : 1;
      const intLeafB = b.matches(interactiveAnchorSelector) && !hasChildMatch(b, true) ? 0 : 1;
      if (intLeafA !== intLeafB) return intLeafA - intLeafB;
      const leafA = hasChildMatch(a, false) ? 1 : 0;
      const leafB = hasChildMatch(b, false) ? 1 : 0;
      if (leafA !== leafB) return leafA - leafB;
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return (ra.width * ra.height) - (rb.width * rb.height);
    });
    return matches[0];
  }

  function resolveLinkByPoint(pt) {
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return null;
    if (pt.x < 0 || pt.x > 1 || pt.y < 0 || pt.y > 1) return null;
    const px = Math.min(Math.max(pt.x * innerWidth, 0), Math.max(0, innerWidth - 0.5));
    const py = Math.min(Math.max(pt.y * innerHeight, 0), Math.max(0, innerHeight - 0.5));
    const hits = document.elementsFromPoint(px, py);
    const vpArea = innerWidth * innerHeight || 1;
    for (const hit of hits) {
      if (!hit || hit === document.documentElement || hit === document.body) continue;
      if (hit.closest('[data-miyoo-overlay]')) continue;
      const interactive = hit.closest(interactiveAnchorSelector);
      const candidate = interactive && interactive !== document.body && interactive !== document.documentElement ? interactive : hit;
      const r = candidate.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if ((r.width * r.height) / vpArea >= 0.85) continue;
      return candidate;
    }
    return null;
  }

  function parseNestedLinkSelector(selector) {
    if (typeof selector !== 'string' || !selector.startsWith('miyoo-frame:')) return null;
    try {
      const parsed = JSON.parse(selector.slice('miyoo-frame:'.length));
      if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
        return { frameSelector: parsed[0], innerSelector: parsed[1] };
      }
    } catch {}
    return null;
  }

  function nestedLinkAnchors(record) {
    const out = [];
    for (const entry of linkAnchorEntries) {
      const parsed = parseNestedLinkSelector(entry?.anchor?.selector);
      if (!parsed) continue;
      if (find(parsed.frameSelector) !== record.frame) continue;
      out.push({ id: entry.id, anchor: { ...entry.anchor, selector: parsed.innerSelector, route: undefined } });
    }
    return out;
  }

  function measureLinkAnchor(entry, viewport) {
    const id = entry?.id;
    const anchor = entry?.anchor;
    if (typeof id !== 'string' || !anchor || typeof anchor !== 'object') {
      return { status: 'not-found', rect: null, viewport };
    }
    if (!anchorRouteMatches(anchor.route)) {
      return { status: 'not-found', rect: null, viewport };
    }
    const selector = typeof anchor.selector === 'string' ? anchor.selector.trim() : '';
    const nested = parseNestedLinkSelector(selector);
    if (nested) {
      const frame = find(nested.frameSelector);
      const record = frame && nestedFrames.get(frame);
      if (!frame || !record || !nestedDocument(record)) {
        return { status: 'not-found', rect: null, viewport };
      }
      if (!isLinkTargetVisible(frame)) {
        return { status: 'hidden', rect: null, viewport };
      }
      const inner = record.linkAnchors?.[id];
      if (!inner) return { status: 'not-found', rect: null, viewport };
      if (inner.status !== 'resolved' || !inner.rect) {
        return { status: inner.status ?? 'not-found', rect: null, viewport };
      }
      const fr = frame.getBoundingClientRect();
      const sx = frame.offsetWidth ? fr.width / frame.offsetWidth : 1;
      const sy = frame.offsetHeight ? fr.height / frame.offsetHeight : 1;
      const ox = fr.left + frame.clientLeft * sx + inner.rect.x * sx;
      const oy = fr.top + frame.clientTop * sy + inner.rect.y * sy;
      const clipped = clipRectToAncestors({
        left: ox, top: oy, right: ox + inner.rect.w * sx, bottom: oy + inner.rect.h * sy,
      }, frame);
      return clipped ? { status: 'resolved', rect: clipped, viewport } : { status: 'offscreen', rect: null, viewport };
    }
    let el = null;
    if (selector) el = find(selector);
    else if (typeof anchor.text === 'string' && anchor.text.trim()) el = resolveLinkByText(anchor.text);
    else if (anchor.point) el = resolveLinkByPoint(anchor.point);
    if (!el) return { status: 'not-found', rect: null, viewport };
    if (!isLinkTargetVisible(el)) return { status: 'hidden', rect: null, viewport };
    const clipped = clipRectToAncestors(el.getBoundingClientRect(), el);
    return clipped ? { status: 'resolved', rect: clipped, viewport } : { status: 'offscreen', rect: null, viewport };
  }

  function updateLinkResizeObserver() {
    if (typeof ResizeObserver === 'undefined') return;
    if (!linkAnchorEntries.length) {
      linkResizeObserver?.disconnect();
      return;
    }
    linkResizeObserver ??= new ResizeObserver(() => scheduleLinkAnchors());
    linkResizeObserver.disconnect();
    linkResizeObserver.observe(document.documentElement);
    if (document.body) linkResizeObserver.observe(document.body);
  }

  function scheduleLinkAnchors() {
    if (!binding || linkAnchorFrame || (!linkAnchorEntries.length && !linkAnchorSignature)) return;
    linkAnchorFrame = requestAnimationFrame(() => {
      linkAnchorFrame = 0;
      if (!binding) return;
      const viewport = { w: innerWidth, h: innerHeight };
      const anchors = Object.create(null);
      for (const entry of linkAnchorEntries) {
        if (typeof entry?.id !== 'string') continue;
        anchors[entry.id] = measureLinkAnchor(entry, viewport);
      }
      const signature = JSON.stringify(anchors);
      if (signature !== linkAnchorSignature) {
        linkAnchorSignature = signature;
        signal('link-anchors', { anchors });
      }
    });
  }

  function syncLinkAnchors({ anchors: entries }) {
    linkAnchorEntries = Array.isArray(entries) ? entries : [];
    for (const record of nestedFrames.values()) {
      if (record.connected) nestedPost(record, 'syncLinkAnchors', { anchors: nestedLinkAnchors(record) });
    }
    updateLinkResizeObserver();
    scheduleLinkAnchors();
  }

  function clearLinkAnchors() {
    linkAnchorEntries = [];
    linkAnchorSignature = '';
    linkResizeObserver?.disconnect();
    if (linkAnchorFrame) { cancelAnimationFrame(linkAnchorFrame); linkAnchorFrame = 0; }
  }

  for (const name of ['transitionend', 'animationend']) {
    window.addEventListener(name, () => {
      if (linkAnchorEntries.length) scheduleLinkAnchors();
    }, { capture: true, passive: true });
  }
  function receiveNestedLinkEvent(event) {
    if (!binding || sandboxed || event.origin !== window.origin) return;
    const data = event.data;
    if (data?.channel !== channel) return;
    const record = [...nestedFrames.values()].find(item => event.source === item.frame.contentWindow);
    if (!record) return;
    if (data.type === 'pagehide') {
      record.linkAnchors = {};
      record.linkToken = undefined;
      if (linkAnchorEntries.length) scheduleLinkAnchors();
      return;
    }
    if (!nestedDocument(record) || !record.connected || data.frameId !== record.frameId || data.token !== record.token) return;
    if (data.type === 'state') {
      if (record.linkToken !== record.token) {
        record.linkToken = record.token;
        if (linkAnchorEntries.length) nestedPost(record, 'syncLinkAnchors', { anchors: nestedLinkAnchors(record) });
      }
      if (linkAnchorEntries.length) scheduleLinkAnchors();
    } else if (data.type === 'link-anchors') {
      record.linkAnchors = data.anchors && typeof data.anchors === 'object' ? data.anchors : {};
      if (linkAnchorEntries.length) scheduleLinkAnchors();
    }
  }
})();
