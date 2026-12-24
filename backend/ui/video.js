;(() => {
  'use strict'
  const $ = id => document.getElementById(id)
  const surface = $('surface'), canvas = document.querySelector('canvas'), stage = $('stage')
  const context = canvas.getContext('2d',{alpha:false,desynchronized:true})
  const config = codec => ({
    codec:codec==='h265'?'hvc1.1.6.L150.B0':'avc1.640033',
    optimizeForLatency:true,hardwareAcceleration:'no-preference'
  })
  let socket, decoder, heartbeat, timeout, last, meter, frame=0, inputReady=false
  let pointer, motion, scroll, raf, epoch=0, lastMotion=0, rightClickEnabled=false
  // The OS owns mouse motion. Only touch needs a transient visual marker.
  const cursor = $('cursor'), ime = $('ime')
  let composing=false, committed=null, endedAt=-Infinity, insertTimer
  let touchHide
  const hud=$('hud')
  // A transparent hot zone must never consume a remote click or drag.
  const indicator=$('indicator')
  let hideTimer, nearTop=false, atEdge=false
  function updateStatus(label) {
    $('state').textContent=label
    indicator.dataset.mode=label==='控制中'?'live':label==='未连接'?'offline':'pending'
    indicator.title=label+' · 显示或隐藏工具栏'
  }
  function revealBar() {
    clearTimeout(hideTimer)
    if (!hud.classList.contains('shown')) {
      hud.classList.add('shown')
      refreshGlass()
    }
  }
  function hideBar() {
    clearTimeout(hideTimer)
    nearTop=false
    hud.classList.remove('shown')
  }
  function deferHide(delay=240) {
    clearTimeout(hideTimer)
    hideTimer=setTimeout(hideBar,delay)
  }
  window.addEventListener('pointermove',e=>{
    if (e.pointerType==='touch' || e.buttons || pointer || closeDialog.open || menuID) return
    // A direct click on the corner dot must toggle only once.
    if (indicator.contains(e.target)) return
    atEdge=e.clientY<=12
    const atTop=atEdge || (hud.classList.contains('shown') &&
      e.clientY<=hud.offsetHeight+8)
    if (atTop===nearTop) return
    nearTop=atTop
    if (nearTop) revealBar()
    else deferHide()
  },true)
  document.documentElement.addEventListener('pointerleave',()=>{
    nearTop=false
    deferHide()
  })
  window.addEventListener('blur',hideBar)
  hud.addEventListener('pointerdown',e=>{
    if (e.pointerType==='touch') {
      revealBar()
      deferHide(4500)
    }
  })
  hud.addEventListener('focusin',e=>{
    if (e.target.matches(':focus-visible')) refreshGlass()
  })
  indicator.onclick=()=>{
    if (!document.body.classList.contains('live')) return
    if (!compact || hud.classList.contains('shown')) {
      showHud(true)
      hideBar()
    } else {
      revealBar()
      deferHide(4500)
    }
    focusInput()
  }

  // At most twice per second reduce the source to a coarse luminance grid.
  // The contrast probe reads only this grid, never the full frame.
  const sample=document.createElement('canvas')
  sample.width=24
  sample.height=16
  const probe=sample.getContext('2d',{willReadFrequently:true})
  const lightness=new Uint8Array(sample.width*sample.height)
  let lastProbe=-Infinity, glassFrame=0, hasLight=false
  function sampleGlass(source,now,first) {
    if (!probe || document.hidden || (!first && now-lastProbe<500)) return
    lastProbe=now
    try {
      probe.drawImage(source,0,0,sample.width,sample.height)
      const data=probe.getImageData(0,0,sample.width,sample.height).data
      for(let i=0;i<lightness.length;i++) {
        lightness[i]=(data[4*i]*54+data[4*i+1]*183+data[4*i+2]*19)>>8
      }
      hasLight=true
      refreshGlass()
    } catch {
      // A platform may prohibit video readback. Keep the dark material.
      hasLight=false
      refreshGlass()
    } finally {
      probe.clearRect(0,0,sample.width,sample.height)
    }
  }
  function refreshGlass() {
    if (glassFrame) return
    glassFrame=requestAnimationFrame(()=>{
      glassFrame=0
      const src=canvas.getBoundingClientRect()
      const tones=[]
      for(const lens of document.querySelectorAll('.glass')) {
        const rect=lens.getBoundingClientRect()
        if (!rect.width || !rect.height) continue
        let sum=0, low=255, high=0
        if (frame && hasLight && src.width && src.height) {
          for (let i=0;i<6;i++) for (let j=0;j<4;j++) {
            const x=(rect.left+rect.width*(i+.5)/6-src.left)/src.width
            const y=(rect.top+rect.height*(j+.5)/4-src.top)/src.height
            const level=x>=0 && x<1 && y>=0 && y<1?
              lightness[Math.floor(y*sample.height)*sample.width+Math.floor(x*sample.width)]:0
            sum+=level
            low=Math.min(low,level)
            high=Math.max(high,level)
          }
        }
        // Hysteresis avoids flickering as the remote document scrolls.
        tones.push([lens,sum/24>(lens.classList.contains('light')?112:144),high-low>160])
      }
      for (const [lens,light,mixed] of tones) {
        lens.classList.toggle('light',light)
        lens.classList.toggle('mixed',mixed)
      }
    })
  }
  function clearGlass() {
    lightness.fill(0)
    hasLight=false
    lastProbe=-Infinity
    refreshGlass()
  }
  const glassObserver=new ResizeObserver(refreshGlass)
  for (const el of document.querySelectorAll('.glass')) glassObserver.observe(el)
  if (matchMedia('(hover:hover) and (prefers-reduced-motion:no-preference)').matches) {
    hud.addEventListener('pointermove',e=>{
      const lens=e.target.closest('.glass')
      if (!lens) return
      const box=lens.getBoundingClientRect()
      lens.style.setProperty('--shine',Math.round(100*(e.clientX-box.left)/box.width)+'%')
    })
  }

  // Touch keeps the platform picker. Pointer devices get the same labelled
  // field with a local, keyboard-accessible menu above the scrolling panel.
  const picker=$('picker'), choices=$('choices')
  const fields=new Map()
  let owner
  function setChoice(field,value) {
    field.value=value
    if (!fields.has(field)) return
    const {label,options}=fields.get(field)
    field.textContent=options.find(item=>item.value===value).text
    field.setAttribute('aria-label',label+'，'+field.textContent)
  }
  function dismissPicker(commit) {
    if (!owner) return
    const field=owner
    owner=null
    field.setAttribute('aria-expanded','false')
    picker.close()
    field.focus({preventScroll:true})
    if (commit!==undefined && field.value!==commit) {
      setChoice(field,commit)
      field.dispatchEvent(new Event('change',{bubbles:true}))
    }
  }
  function openPicker(field) {
    if (field.disabled || picker.open) return
    finishInsert()
    const {label,options}=fields.get(field)
    owner=field
    field.setAttribute('aria-expanded','true')
    picker.setAttribute('aria-label',label)
    choices.setAttribute('aria-label',label)
    choices.replaceChildren(...options.map(({value,text})=>{
      const option=document.createElement('button')
      option.type='button'
      option.value=value
      option.textContent=text
      option.setAttribute('role','option')
      option.setAttribute('aria-selected',String(value===field.value))
      option.tabIndex=value===field.value?0:-1
      option.onclick=()=>dismissPicker(value)
      return option
    }))
    const r=field.getBoundingClientRect(), gap=6, edge=10
    const width=Math.min(innerWidth-edge*2,Math.max(164,r.width))
    const below=innerHeight-r.bottom-edge-gap, above=r.top-edge-gap
    // Prefer whole rows. Overlap the button on short screens to keep the
    // selected row near the pointer without cutting off either end.
    const row=40, inset=6, full=options.length*row+2*inset
    const capacity=Math.max(1,Math.floor((innerHeight-2*(edge+inset))/row))
    const height=Math.min(full,capacity*row+2*inset)
    const index=options.findIndex(item=>item.value===field.value)
    const aligned=r.top+(r.height-row)/2-inset-index*row
    const top=below>=full?r.bottom+gap:above>=full?r.top-gap-full:
      Math.max(edge,Math.min(innerHeight-height-edge,aligned))
    const left=getComputedStyle(field).direction==='rtl'?r.right-width:r.left
    picker.style.width=width+'px'
    picker.style.left=Math.max(edge,Math.min(innerWidth-width-edge,left))+'px'
    picker.style.top=top+'px'
    picker.style.maxHeight=height+'px'
    picker.classList.toggle('light',$('details').classList.contains('light'))
    picker.showModal()
    choices.querySelector('[aria-selected=true]').focus()
    refreshGlass()
  }
  if (!matchMedia('(pointer:coarse)').matches && typeof picker.showModal==='function') {
    for (const select of document.querySelectorAll('#actions select')) {
      const field=document.createElement('button')
      field.type='button'
      field.id=select.id
      field.disabled=select.disabled
      field.setAttribute('aria-haspopup','listbox')
      field.setAttribute('aria-controls','choices')
      field.setAttribute('aria-expanded','false')
      fields.set(field,{label:select.getAttribute('aria-label'),options:Array.from(select.options)})
      setChoice(field,select.value)
      select.replaceWith(field)
      field.onclick=()=>openPicker(field)
      field.onkeydown=e=>{
        if (e.key==='ArrowUp' || e.key==='ArrowDown') {
          e.preventDefault()
          openPicker(field)
        }
      }
    }
  }
  picker.oncancel=e=>{ e.preventDefault();dismissPicker() }
  picker.onclick=e=>{ if (e.target===picker) dismissPicker() }
  picker.onkeydown=e=>{
    const rows=Array.from(choices.children), index=rows.indexOf(document.activeElement)
    if (e.key==='Tab') { dismissPicker();return }
    const next={ArrowDown:index+1,ArrowUp:index-1,Home:0,End:rows.length-1}[e.key]
    if (typeof next!=='number') return
    e.preventDefault()
    rows[(next+rows.length)%rows.length].focus()
  }
  window.addEventListener('resize',()=>dismissPicker())

  // The popover never participates in sizing the remote surface.
  let compact=true
  $('host').textContent=location.host
  function showHud(folded) {
    if (folded) dismissPicker()
    compact=folded
    $('hud').classList.toggle('compact',folded)
    $('toggleHud').setAttribute('aria-expanded',String(!folded))
    if (!folded) {
      refreshGlass()
      if (touchScreen.matches) ime.blur()
      showTotals()
      $('details').scrollTop=0
    }
  }
  // Collapse both overlays without moving the surface or cancelling the
  // gesture. A stationary pointer at the top must leave before revealing again.
  function dismissForInput() {
    const focused=hud.contains(document.activeElement)
    if (compact && !hud.classList.contains('shown') && !focused) return
    if (focused) {
      if (touchScreen.matches) document.activeElement.blur()
      else focusInput()
    }
    if (!compact) showHud(true)
    hideBar()
    nearTop=atEdge
  }
  function togglePanel() {
    showHud(!compact)
    if (inputReady) focusInput()
    else if (compact) $('toggleHud').focus({preventScroll:true})
  }
  $('toggleHud').onclick=$('closePanel').onclick=togglePanel
  window.addEventListener('keydown',e=>{
    if (picker.open || compact || closeDialog.open || menuID || composing || e.isComposing || e.key!=='Escape') return
    e.preventDefault()
    e.stopPropagation()
    togglePanel()
  },true)
  $('reconnect').onclick=()=>connect()
  const connectionActions={
    disconnect:['断开连接','M12 3v9M6.6 5.9a8.5 8.5 0 1 0 10.8 0'],
    reconnect:['重新连接','M20 10a8.3 8.3 0 1 0-1.8 7M20 4v6h-6'],
    cancel:['取消重连','M4 12a8 8 0 1 0 16 0 8 8 0 1 0-16 0M9 9l6 6m0-6-6 6']
  }
  function connectionAction(action) {
    const button=$('stop'), [label,path]=connectionActions[action]
    button.dataset.action=action
    button.title=label
    button.setAttribute('aria-label',label)
    button.querySelector('path').setAttribute('d',path)
    button.disabled=false
  }

  // Only byte counts are persisted. Keep the rate samples per connection
  // so clearing totals never changes the current rate or the next sample.
  const utf8=new TextEncoder()
  const trafficKey='windowrelay.traffic'
  let downloaded=0, uploaded=0
  try {
    const saved=JSON.parse(localStorage.getItem(trafficKey))
    if (Number.isSafeInteger(saved?.down) && saved.down>=0 &&
        Number.isSafeInteger(saved.up) && saved.up>=0 && Number.isSafeInteger(saved.down+saved.up)) {
      downloaded=saved.down
      uploaded=saved.up
    }
  } catch {}
  function saveTotals() {
    try {
      localStorage.setItem(trafficKey,JSON.stringify({down:downloaded,up:uploaded}))
      $('totalLabel').textContent='累计流量'
    } catch {
      $('totalLabel').textContent='未保存'
    }
  }
  function volume(bytes) {
    if (!bytes) return '0 KB'
    const [size,unit]=bytes>=1e9?[1e9,'GB']:bytes>=1e6?[1e6,'MB']:[1e3,'KB']
    const value=bytes/size
    return value.toFixed(value<1?3:2)+' '+unit
  }
  function showTotals() {
    for (const [id,bytes] of [['downTotal',downloaded],['upTotal',uploaded],['trafficTotal',downloaded+uploaded]]) {
      $(id).textContent=volume(bytes)
      $(id).title=bytes+' 字节'
    }
  }
  $('resetTraffic').onclick=()=>{
    downloaded=uploaded=0
    saveTotals()
    showTotals()
    if (inputReady) focusInput()
  }

  // Keep timing on the browser's monotonic clock. The relay replies with
  // a plain "pong", so never start a second probe while one is outstanding.
  function connectionMeter() {
    const arrivals=new Map()
    let start=performance.now(), bytes=0, received=0, drawn=0, count=0, cost=0, missing=0
    const connectedAt=start, samples=[]
    $('duration').textContent='00:00:00'
    function latency(sample) {
      const timeout=sample===null
      const level=timeout?3:sample<80?0:sample<200?1:2
      hud.dataset.signal=level
      $('latency').textContent=['低延迟','延迟适中','延迟较高','心跳超时'][level]
      $('rtt').textContent=timeout?'≥2000':sample.toFixed(sample<10?1:0)
      if (timeout) return
      samples.push(sample)
      if (samples.length>30) samples.shift()
      $('avgRtt').textContent=ms(samples.reduce((sum,n)=>sum+n,0)/samples.length)
      const peak=Math.max(10,...samples)
      const points=samples.map((n,i)=>[230-7.8*(samples.length-i-1),36-32*n/peak])
      $('history').setAttribute('points',points.join(' '))
      $('latest').setAttribute('cy',points.at(-1)[1])
      $('latest').setAttribute('opacity',1)
    }
    let downBytes=0, upBytes=0
    let ping=null, late=false, probes=0, expired=0, previous=null, jitter=null
    let action=null, response=null, responseAt=0
    const ms=n=>n===null?'—':n.toFixed(1)+' ms'
    const number=n=>n<10000?String(n):(n/1000).toFixed(0)+'k'
    function probeStatus() {
      $('timeouts').textContent=probes?(100*expired/probes).toFixed(1)+'%':'—'
      $('timeouts').title=expired+' / '+probes+' 次心跳超时'
    }
    function tick() {
      const now=performance.now(), elapsed=now-start
      const seconds=Math.floor((now-connectedAt)/1000)
      $('duration').textContent=[Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60]
        .map(n=>String(n).padStart(2,'0')).join(':')
      // Rapid density changes can be coalesced without a final resize event.
      if (measuredScale!==pixelScale()) displayChanged()
      $('downRate').textContent=volume(downBytes*1000/elapsed)+'/s'
      $('upRate').textContent=volume(upBytes*1000/elapsed)+'/s'
      downBytes=upBytes=0
      saveTotals()
      showTotals()
      $('fps').textContent=(count*1000/elapsed).toFixed(1)
      const kbps=bytes*8/elapsed
      $('bitrate').textContent=kbps>=1000?(kbps/1000).toFixed(2)+' Mbps':Math.round(kbps)+' kbps'
      $('decode').textContent=ms(count?cost/count:null)
      $('frames').textContent=number(drawn)+' / '+number(received)
      $('missing').textContent=String(missing)
      $('response').textContent=ms(now-responseAt<5000?response:null)
      start=now
      bytes=count=cost=0
      if (ping!==null && !late && now-ping>=2000) {
        late=true
        expired++
        probes++
        latency(null)
        probeStatus()
      }
    }
    return {
      tick,
      resetStream() {
        arrivals.clear()
        received=drawn=missing=count=cost=bytes=0
        action=response=null
      },
      download(size) { downBytes+=size; downloaded+=size },
      upload(size) { upBytes+=size; uploaded+=size },
      probe() {
        if (ping!==null) return true
        ping=performance.now()
        late=false
        return send({op:'ping'})
      },
      pong(now) {
        if (ping===null) return
        const sample=now-ping
        ping=null
        if (!late) { probes++; if (sample>=2000) expired++ }
        if (previous!==null) {
          const diff=Math.abs(sample-previous)
          jitter=jitter===null?diff:jitter+(diff-jitter)/8
        }
        previous=sample
        latency(sample)
        $('jitter').textContent=ms(jitter)
        probeStatus()
      },
      interact() { action=performance.now() },
      receive(id,size,now) {
        missing+=Math.max(0,id-received-missing-1)
        received++
        bytes+=size
        arrivals.set(id,now)
      },
      paint(id,decoded) {
        const receivedAt=arrivals.get(id)
        arrivals.delete(id)
        if (receivedAt===undefined) return
        count++
        drawn++
        cost+=decoded-receivedAt
        // Only time a frame received after the action. This is an observation,
        // not an acknowledgment that the app has applied the action.
        if (action!==null && receivedAt>=action) {
          responseAt=performance.now()
          response=responseAt-action<5000?responseAt-action:null
          action=null
        }
      }
    }
  }
  function hideCursor() {
    clearTimeout(touchHide)
    cursor.hidden=true
  }
  const viewport=window.visualViewport
  const pixelScale=()=>devicePixelRatio*(viewport?.scale || 1)
  let displayRaf=0, measuredScale=0
  function measureDisplay() {
    displayRaf=0
    if (!frame) return
    // Intersect the canvas with its scrollport and the visual viewport.
    // Floating UI covers pixels but never changes the video layout.
    const box=canvas.getBoundingClientRect(), area=stage.getBoundingClientRect()
    const left=viewport?.offsetLeft ?? 0, top=viewport?.offsetTop ?? 0
    const right=left+(viewport?.width ?? innerWidth), bottom=top+(viewport?.height ?? innerHeight)
    measuredScale=pixelScale()
    const pixels=n=>Math.max(0,Math.round(n*measuredScale))
    const w=pixels(Math.min(box.right,area.left+stage.clientWidth,right)-Math.max(box.left,area.left,left))
    const h=pixels(Math.min(box.bottom,area.top+stage.clientHeight,bottom)-Math.max(box.top,area.top,top))
    const label=w+' × '+h
    if ($('displaySize').textContent!==label) $('displaySize').textContent=label
  }
  function displayChanged() {
    refreshGlass()
    if (frame && !displayRaf) displayRaf=requestAnimationFrame(measureDisplay)
  }
  function watchDensity() {
    matchMedia('(resolution: '+devicePixelRatio+'dppx)').addEventListener('change',watchDensity,{once:true})
    displayChanged()
  }
  watchDensity()
  viewport?.addEventListener('resize',displayChanged)
  viewport?.addEventListener('scroll',displayChanged)
  // Handles monitor changes even when the CSS box stays the same size.
  const surfaceObserver=new ResizeObserver(displayChanged)
  if ('devicePixelContentBoxSize' in ResizeObserverEntry.prototype)
    surfaceObserver.observe(surface,{box:'device-pixel-content-box'})
  else surfaceObserver.observe(surface)
  // One zoom choice per Codex tab. Keep scroll offsets separate for the
  // editor and each level of the native picker, even if EOF arrives first.
  const views=new Map()
  const layer=w=>w.nameField?'folder':w.panel?'picker':'editor'
  function saveView() {
    if (!frame || !captured || !windows.some(w=>w.key===captured.key)) return
    const view=views.get(captured.key) || {}
    view.mode=$('scale').value
    view[layer(captured)]={mode:view.mode,x:stage.scrollLeft,y:stage.scrollTop}
    if (!captured.panel) {
      view.width=captured.width
      view.height=captured.height
      view.density=canvas.width/captured.width
    }
    views.set(captured.key,view)
  }
  // Keep the previous layer visible through an in-tab handoff. These
  // noninteractive canvases live only for this tab and never leave memory.
  const stills=[]
  const depth=w=>w.nameField?2:w.panel?1:0
  let holdTimer
  function releaseStills(from=0) {
    clearTimeout(holdTimer)
    while (stills.length && stills.at(-1).depth>=from) {
      const {image}=stills.pop()
      image.remove()
      image.width=image.height=1
    }
  }
  function endHold() {
    releaseStills()
    if (frame) return
    $('notice').hidden=false
    if (idle) {
      selected=null
      switching=false
      document.body.classList.remove('live')
      renderWindows()
    }
  }
  function holdPicture(key) {
    if (!key || !windows.some(w=>w.key===key) || (captured && captured.key!==key) ||
        (stills.length && stills[0].key!==key)) return releaseStills()
    if (frame && captured) {
      releaseStills(depth(captured))
      const image=document.createElement('canvas')
      // Limit memory even for two retina windows and a nested sheet.
      const factor=Math.min(1,2048/Math.max(canvas.width,canvas.height))
      image.width=Math.max(1,Math.round(canvas.width*factor))
      image.height=Math.max(1,Math.round(canvas.height*factor))
      const ctx=image.getContext('2d',{alpha:false})
      if (!ctx) return releaseStills()
      ctx.drawImage(canvas,0,0,image.width,image.height)
      const box=canvas.getBoundingClientRect()
      image.className='still'
      image.setAttribute('aria-hidden','true')
      Object.assign(image.style,{left:box.left+'px',top:box.top+'px',width:box.width+'px',height:box.height+'px'})
      stage.append(image)
      stills.push({key,depth:depth(captured),image,width:captured.width,height:captured.height,
        x:stage.scrollLeft/box.width,y:stage.scrollTop/box.height})
    }
    clearTimeout(holdTimer)
    if (stills.length) holdTimer=setTimeout(endHold,1800)
  }
  function positionStills(scale) {
    const sw=stage.clientWidth, sh=stage.clientHeight
    const origin=(space,size,offset)=>size<=space?(space-size)/2:-Math.min(size-space,offset*size)
    for (const item of stills) {
      const w=Math.floor(item.width*scale), h=Math.floor(item.height*scale)
      Object.assign(item.image.style,{width:w+'px',height:h+'px',
        left:origin(sw,w,item.x)+'px',top:origin(sh,h,item.y)+'px'})
      item.image.classList.add('dim')
    }
  }
  function resize() {
    if (!frame) return
    finishSelection()
    const mode=$('scale').value
    // Hide the old scrollbars before measuring. In particular, a previous
    // 200% session must not narrow the viewport for the next codec.
    stage.classList.toggle('fit',mode==='fit')
    // Sheets are separate streams. Scale their Mac points against the
    // editor, independent of the sheet's backing pixels or validation text.
    const panel=captured?.panel && captured
    const view=panel && views.get(panel.key)
    const parentWidth=panel && (panel.parentWidth || view?.width)
    const parentHeight=panel && (panel.parentHeight || view?.height)
    const relative=parentWidth>0 && parentHeight>0
    const width=relative ? panel.width : canvas.width
    const height=relative ? panel.height : panel?.nameField ? width*panel.height/panel.width : canvas.height
    const fitWidth=stage.clientWidth/(relative ? parentWidth : width)
    const fitHeight=stage.clientHeight/(relative ? parentHeight : height)
    const density=relative ? view?.density || canvas.width/width : 1
    const ratio=mode==='fit' ? Math.min(fitWidth,fitHeight) :
      mode==='width' ? fitWidth : Number(mode)*density
    surface.style.width=Math.max(1,Math.floor(width*ratio))+'px'
    surface.style.height=Math.max(1,Math.floor(height*ratio))+'px'
    if (relative && mode==='fit' && (width*ratio>stage.clientWidth+0.5 || height*ratio>stage.clientHeight+0.5))
      stage.classList.remove('fit')
    if (stills.length && relative) positionStills(ratio)
    if (mode==='fit') stage.scrollTo(0,0)
    hideCursor()
    pointer=motion=scroll=null
    displayChanged()
  }
  new ResizeObserver(resize).observe(stage)
  window.addEventListener('resize',resize)
  $('scale').onchange=()=>{
    const cx=(stage.scrollLeft+stage.clientWidth/2)/stage.scrollWidth
    const cy=(stage.scrollTop+stage.clientHeight/2)/stage.scrollHeight
    resize()
    if ($('scale').value!=='fit')
      stage.scrollTo(cx*stage.scrollWidth-stage.clientWidth/2,cy*stage.scrollHeight-stage.clientHeight/2)
    if (inputReady) focusInput()
  }
  stage.addEventListener('scroll',()=>{
    hideCursor()
    displayChanged()
  })
  const clamp=(value,max)=>Math.min(max,Math.max(0,value))
  // A canvas cannot host an input method. Keep an actual editable element
  // focused and anchor the OS candidate window near the last remote click.
  const touchScreen=matchMedia('(pointer:coarse)')
  function focusInput(e) {
    // On iOS a programmatic focus during a toolbar tap opens the keyboard.
    // Leave focus with the controls until an actual canvas interaction.
    if (!e && touchScreen.matches) return
    if (!inputReady || document.hidden || picker.open || closeDialog.open || menuID) return
    if (e) {
      const touch=e.pointerType==='touch' || (!e.pointerType && touchScreen.matches)
      let keyboard=!touch
      if (touch && captured?.nameField) {
        const [x,y,w,h]=captured.nameField, box=canvas.getBoundingClientRect()
        const u=(e.clientX-box.left)/box.width, v=(e.clientY-box.top)/box.height
        keyboard=u>=x && u<=x+w && v>=y && v<=y+h
        if (!keyboard) { ime.blur();return }
      }
      ime.inputMode=keyboard?'text':'none'
      ime.style.left=clamp(e.clientX-8,Math.max(0,innerWidth-ime.offsetWidth))+'px'
      ime.style.top=clamp(e.clientY-16,Math.max(0,innerHeight-ime.offsetHeight))+'px'
    }
    ime.focus({preventScroll:true})
  }
  // Discard unfinished gestures and queued paste fragments on blur. The
  // next click still belongs to the remote window, including after refocus.
  function resetGestures() {
    closeMenu(-1)
    finishSelection()
    finishInsert()
    composing=false
    committed=null
    endedAt=-Infinity
    ime.value=''
    hideCursor()
    pointer=motion=scroll=null
  }
  function syncInput() {
    resetGestures()
    inputReady=!!frame && !switching && !creating && !closing
    ime.disabled=!inputReady
    surface.classList.toggle('active',inputReady)
    syncCreate()
    if (inputReady) {
      updateStatus('控制中')
      focusInput()
    }
  }
  canvas.onfocus=()=>focusInput()
  canvas.onclick=e=>{ if (e.button===0) focusInput(e) }
  let running=false, resume=false
  let windows=[], selected=null, stream=0, request=0, switching=false
  let multi=false, creating=false, idle=false, creationTimer, noticeTimer
  let captured, resizeRetry, resizeTimer, createCooldown
  const closeDialog=$('confirmClose')
  let confirming, closing, closeTimer
  function cancelClose() {
    confirming=null
    if (closeDialog.open) closeDialog.close()
    if (inputReady) focusInput()
  }
  $('cancelClose').onclick=cancelClose
  closeDialog.oncancel=e=>{ e.preventDefault();cancelClose() }
  function askClose(key,name) {
    if (!inputReady || creating || switching || closing || closeDialog.open) return
    const target=windows.find(w=>w.key===key)
    if (!target || target.panel) return
    confirming=target
    showHud(true)
    $('closeName').textContent=name
    closeDialog.showModal()
  }
  function finishClose(ok) {
    if (!closing) return
    clearTimeout(closeTimer)
    const {neighbors}=closing
    closing=null
    if (ok && neighbors) {
      const next=neighbors.find(key=>windows.some(w=>w.key===key))
      if (next) return choose(next)
    }
    syncInput()
    if (!ok) {
      clearTimeout(noticeTimer)
      $('windowNotice').textContent='未确认窗口关闭，请检查会话是否变化或 Mac 是否有提示。'
      $('windowNotice').hidden=false
      noticeTimer=setTimeout(()=>{ $('windowNotice').hidden=true },5500)
    }
  }
  $('acceptClose').onclick=()=>{
    const target=confirming
    cancelClose()
    if (!target || !inputReady || !frame || closing || switching || creating) return
    const {key,title}=target
    const at=windows.findIndex(w=>w.key===key && w.title===title)
    if (at<0) return
    // Stay on the current capture for a background close. For the selected
    // tab prefer the one on its right, then the closest surviving left tab.
    const neighbors=key===selected?
      [...windows.slice(at+1),...windows.slice(0,at).reverse()].map(w=>w.key):null
    closing={key,neighbors}
    syncInput()
    updateStatus('关闭中')
    if (!send({op:'close',request,key,title})) return finishClose(false)
    closeTimer=setTimeout(()=>finishClose(false),5500)
  }
  function syncCreate() {
    for (const b of $('tabs').querySelectorAll('.closeTab'))
      b.disabled=busyClip() || !inputReady || switching || creating || !!closing || b.dataset.panel==='true'

    $('createWindow').disabled=busyClip() || !multi || windows.some(w=>w.panel) || switching || creating || !!closing || !!createCooldown || !(inputReady || idle)
    $('createWindow').setAttribute('aria-busy',String(creating))
  }
  function cancelCreate() {
    clearTimeout(creationTimer)
    clearTimeout(noticeTimer)
    $('windowNotice').hidden=true
    creating=false
  }
  function finishCreate(key) {
    if (!creating) return
    cancelCreate()
    if (key && windows.some(w=>w.key===key) && key!==selected) return choose(key)
    syncInput()
    if (!frame) updateStatus('待选择')
    $('windowNotice').textContent='未确认新窗口。请查看窗口栏，或检查 Mac 的「文件 → 新建窗口」菜单。'
    $('windowNotice').hidden=false
    noticeTimer=setTimeout(()=>{ $('windowNotice').hidden=true },6500)
  }
  $('createWindow').onclick=()=>{
    if ($('createWindow').disabled) return
    showHud(true)
    creating=true
    createCooldown=setTimeout(()=>{createCooldown=null;syncCreate()},2050)
    syncInput()
    updateStatus('新建中')
    if (!send({op:'create'})) return stop('连接中断，请先确认 Mac 是否已新建窗口。')
    creationTimer=setTimeout(()=>finishCreate(null),10000)
  }
  // A resize or native panel can stop capture before or after the catalogue
  // reports the new dimensions. Retry only the same still-live token.
  function checkResize() {
    clearTimeout(resizeTimer)
    if (!idle || !resizeRetry || performance.now()>resizeRetry.until) return
    const old=resizeRetry, current=windows.find(w=>w.key===old.key)
    if (!current) { resizeRetry=null;return }
    if (current.panel===old.panel && current.width===old.width && current.height===old.height) return
    resizeTimer=setTimeout(()=>{
      if (idle && !creating && resizeRetry===old) choose(old.key,true)
    },current.panel!==old.panel?0:300)
  }
  function renderWindows() {
    const rail=$('windows'), tabs=$('tabs')
    rail.hidden=!multi
    let reveal=tabs.querySelector('[aria-current=true]')?.dataset.key!==selected
    const existing=new Map([...tabs.children].map(b=>[b.dataset.key,b]))
    const buttons=windows.map(({key,title,width,height,focused,panel,nameField},index)=>{
      const tab=existing.get(key) || document.createElement('div')
      tab.className='tab'
      tab.dataset.key=key
      const button=tab.querySelector('.pick') || document.createElement('button')
      button.className='pick'
      button.dataset.key=key
      const label=button.querySelector('span') || document.createElement('span')
      const number=button.querySelector('small') || document.createElement('small')
      if (number.textContent!==String(index+1)) number.textContent=String(index+1)
      const name=title.replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu,'').trim() || '未命名会话'
      if (label.textContent!==name) {
        label.dir='auto'
        label.textContent=name
        reveal=true
      }
      button.setAttribute('aria-label','窗口 '+(index+1)+'，'+name)
      button.title=label.textContent+(nameField?' · 新建文件夹':panel?' · Mac 目录选择器':'')+' · '+width+' × '+height+(focused?' · Mac 当前窗口':'')+
        (index<9?' · Alt + '+(index+1):'')
      button.setAttribute('aria-current',String(key===selected))
      button.setAttribute('aria-busy',String(key===selected && switching))
      if (!button.childElementCount) button.append(number,label)
      button.onclick=()=>choose(key)
      const close=tab.querySelector('.closeTab') || document.createElement('button')
      close.className='closeTab'
      close.dataset.panel=String(!!panel)
      close.title=panel?'请先完成或取消目录选择':'关闭 Mac 窗口 '+(index+1)+' · '+name
      close.setAttribute('aria-label',close.title)
      close.onclick=()=>askClose(key,'窗口 '+(index+1)+' · '+name)
      if (!tab.childElementCount) tab.append(button,close)
      return tab
    })
    if (buttons.length!==tabs.childElementCount || buttons.some((b,i)=>tabs.children[i]!==b)) {
      tabs.replaceChildren(...buttons)
      reveal=true
    }
    syncCreate()
    if (!rail.hidden && reveal) revealSelected()
  }
  function revealSelected() {
    const tabs=$('tabs'), current=tabs.querySelector('[aria-current=true]')
    if (!current) return
    const box=tabs.getBoundingClientRect(), tab=current.parentElement.getBoundingClientRect()
    tabs.scrollLeft+=Math.min(0,tab.left-box.left)+Math.max(0,tab.right-box.right)
  }
  new ResizeObserver(revealSelected).observe($('tabs'))
  $('tabs').addEventListener('wheel',e=>{
    const tabs=$('tabs')
    if (e.ctrlKey || e.shiftKey || Math.abs(e.deltaX)>=Math.abs(e.deltaY) || tabs.scrollWidth<=tabs.clientWidth) return
    e.preventDefault()
    tabs.scrollLeft+=e.deltaY*(e.deltaMode===1?16:e.deltaMode===2?tabs.clientWidth:1)
  },{passive:false})
  function cycle(step) {
    const at=windows.findIndex(w=>w.key===selected)
    const index=at<0?(step>0?0:windows.length-1):(at+step+windows.length)%windows.length
    if (windows[index]) choose(windows[index].key)
  }
  window.addEventListener('keydown',e=>{
    if (picker.open || closeDialog.open || !windows.length || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || composing || e.isComposing) return
    const digit=/^Digit([1-9])$/.exec(e.code)
    if (digit && windows[digit[1]-1]) choose(windows[digit[1]-1].key)
    else if (e.code==='BracketLeft' || e.code==='BracketRight') cycle(e.code==='BracketLeft'?-1:1)
    else return
    e.preventDefault()
  })
  function resetPicture(key) {
    if (busyClip()) clipMessage('原窗口已不可用，传输已停止')
    clearTransfer()
    saveView()
    holdPicture(key)
    cancelCreate()
    clearTimeout(resizeTimer)
    idle=false
    captured=resizeRetry=null
    clearTimeout(timeout)
    cancelAnimationFrame(raf)
    raf=0
    frame=0
    clearGlass()
    stream=0
    closeMenu()
    syncInput()
    if (decoder && decoder.state!=='closed') decoder.close()
    decoder=null
    meter?.resetStream()
    surface.hidden=true
    canvas.width=canvas.height=1
    stage.scrollTo(0,0)
    $('scale').disabled=true
    $('notice').hidden=!!stills.length
    for (const id of ['streamSize','displaySize','frames','response','fps','decode','bitrate','missing'])
      $(id).textContent='—'
  }
  function choose(key,refresh=false) {
    if (closing || closeDialog.open) return
    showHud(true)
    if (!refresh && transfer && windows.some(w=>w.key===key)) {
      queuedTab=key
      if (busyClip()) updateStatus('传输中')
      return
    }
    if (key===selected && !refresh) { if (inputReady) focusInput(); return }
    if (!running || !windows.some(w=>w.key===key)) return
    resetPicture(key)
    selected=key
    switching=true
    updateStatus('切换中')
    const next=windows.find(w=>w.key===key)
    $('message').textContent=next?.nameField?'正在显示新建文件夹窗口…':
      next?.panel?'正在显示 Mac 目录选择器…':'正在切换 Codex 窗口…'
    renderWindows()
    if (!send({op:'switch',key,request:++request})) return stop('切换失败，请重新连接。')
    timeout=setTimeout(()=>stop('切换超时，请检查 Mac 窗口后重连。'),12000)
  }
  const autoRetry=$('autoRetry')
  try { autoRetry.checked=localStorage.getItem('windowrelay.retry')!=='0' } catch {}
  autoRetry.onchange=()=>{
    try { localStorage.setItem('windowrelay.retry',autoRetry.checked?'1':'0') } catch {}
    if (!autoRetry.checked && (retryTimer || resume)) stop()
    if (inputReady) focusInput()
  }
  let retryTimer, delay=700
  function retry(message) {
    if (!autoRetry.checked) return stop(message)
    stop(message+' 正在自动重连…')
    if (document.hidden) { resume=true;return }
    connectionAction('cancel')
    retryTimer=setTimeout(()=>connect(),delay)
    delay=Math.min(5000,delay*2)
  }
  function stop(message='已断开。') {
    clearTimeout(retryTimer)
    retryTimer=null
    resume=false
    cancelCreate()
    clearTimeout(resizeTimer)
    cancelClose()
    clearTimeout(closeTimer)
    closing=null
    clearTimeout(createCooldown)
    createCooldown=null
    captured=resizeRetry=null
    idle=multi=false
    clearTransfer()
    deferredWrite=null
    hideClipMessage()
    views.clear()
    releaseStills()
    windows=[]
    selected=null
    stream=request=0
    switching=false
    renderWindows()
    closeMenu()
    // Flush the partial second on reload, page hide and codec switches.
    if (meter) saveTotals()
    running=false
    rightClickEnabled=false
    epoch++
    pointer=null
    clearInterval(heartbeat)
    clearTimeout(timeout)
    cancelAnimationFrame(raf)
    cancelAnimationFrame(displayRaf)
    displayRaf=0
    raf=0
    if (socket) socket.close()
    if (decoder && decoder.state!=='closed') decoder.close()
    socket=decoder=null
    meter=null
    showHud(true)
    delete hud.dataset.signal
    $('history').setAttribute('points','')
    $('latest').setAttribute('opacity',0)
    $('duration').textContent='—'
    $('latency').textContent=''
    for (const id of ['fps','rtt','avgRtt','jitter','bitrate','response','frames','missing','decode','timeouts',
        'displaySize','streamSize','downRate','upRate'])
      $(id).textContent='—'
    $('timeouts').removeAttribute('title')
    frame=0
    clearGlass()
    syncInput()
    updateStatus('未连接')
    $('message').textContent=message
    connectionAction('reconnect')
    $('scale').disabled=true
    surface.hidden=true
    stage.classList.remove('fit')
    surface.style.removeProperty('width')
    surface.style.removeProperty('height')
    stage.scrollTo(0,0)
    canvas.width=canvas.height=1
    document.body.classList.remove('live')
    hideBar()
    $('notice').hidden=false
  }
  function send(data) {
    if (socket?.readyState!==1 || socket.bufferedAmount>256*1024) return false
    const message=JSON.stringify({...data,...(data.clip?{limit:transfer?.limit}:{}),frame,...(stream?{stream}:{})})
    socket.send(message)
    meter.upload(utf8.encode(message).byteLength)
    return true
  }
  function act(op,args={},insertion=false) {
    if (busyClip() || !inputReady || menuID || picker.open || closeDialog.open || !frame || document.hidden || (insertTimer && !insertion)) return false
    if (!send({op,...args})) {retry('输入连接中断，请核对最后一次操作。');return false}
    // Passive pointer tracking also runs while approaching the toolbar.
    if (op!=='move') {
      dismissForInput()
      meter.interact()
    }
    return true
  }
  const post=(url,body={})=>(window.DeviceSession?.fetch || fetch)(url,{
    method:'POST',body:JSON.stringify(body),headers:{'Content-Type':'application/json','X-Lan':'1'}
  })
  $('stop').onclick=()=>running||retryTimer?stop():connect()
  $('codec').onchange=()=>connect()
  window.addEventListener('pagehide',()=>stop())
  function restore() {
    if (document.hidden) return
    if (resume) connect()
    else focusInput()
  }
  document.addEventListener('visibilitychange',restore)
  window.addEventListener('focus',restore)
  window.addEventListener('blur',()=>{
    if (closeDialog.open) cancelClose()
    if (inputReady) resetGestures()
  })

  async function connect(fallback=false) {
    if (running || retryTimer) stop()
    resume=false
    showHud(true)
    running=true
    const serial=++epoch, codec=$('codec').value
    let geometry=null
    setChoice($('scale'),'fit')
    $('join').hidden=true
    connectionAction('disconnect')
    updateStatus('连接中')
    $('message').textContent=fallback?'H.265 解码尺寸异常，正在切换 H.264…':'正在连接 Mac…'
    const error = msg=>{if (epoch===serial) retry(msg)}
    const failed = ()=>{
      if (serial!==epoch) return
      if (codec!=='h265') return error('视频解码失败，请检查浏览器硬件加速。')
      setChoice($('codec'),'h264')
      connect(true)
    }
    timeout=setTimeout(()=>error('等待首帧超时，请检查 Mac 终端和窗口状态。'),12000)
    try {
      if (!window.VideoDecoder || !window.isSecureContext) return stop('需要安全的 HTTPS 连接和支持 WebCodecs 的浏览器。')
      // A codec switch releases the old helper first. Wait for its EOF
      // barrier before requesting a new stream on the same paired session.
      const until=performance.now()+4300
      while (serial===epoch) {
        const res=await post('/api/video')
        if (serial!==epoch) return
        if (res.status===401) {
          stop('请输入 Mac 上 TabRelay 显示的一次性配对码。')
          $('join').hidden=false
          $('code').focus()
          return
        }
        const status=await res.json()
        if (serial!==epoch) return
        if (!status.enabled) return error('请在 Mac 上打开 TabRelay 并开始共享，然后点右上角重连。')
        if (!status.busy) {
          // A running service can still be serving this page from disk
          // before it has reloaded its input allowlist.
          rightClickEnabled=status.rightClick===true
          break
        }
        if (performance.now()>=until) return error('已有页面正在连接，请关闭原页面后重连。')
        await new Promise(resolve=>setTimeout(resolve,125))
      }
      if (serial!==epoch) return
      void window.DeviceSession?.enroll()
      function openDecoder() {
        const target=stream
        decoder=new VideoDecoder({
          error:()=>{if (target===stream) failed()},
          output(image) {
            const decoded=performance.now()
            let corrected
            try {
              if (serial!==epoch || target!==stream) return
              if (image.timestamp!==frame+1) return error('视频帧顺序异常，请重新连接。')
              const width=geometry?.width ?? image.displayWidth, height=geometry?.height ?? image.displayHeight
              if (geometry && (image.visibleRect.width!==width || image.visibleRect.height!==height ||
                  image.visibleRect.x!==geometry.x || image.visibleRect.y!==geometry.y)) {
                const {x,y}=geometry
                if (x+width>image.codedWidth || y+height>image.codedHeight) return failed()
                corrected=new VideoFrame(image,{visibleRect:{x,y,width,height},displayWidth:width,displayHeight:height})
              }
              const changed=canvas.width!==width || canvas.height!==height
              if (changed) {
                canvas.width=width
                canvas.height=height
              }
              if (!frame) {
                clearTimeout(timeout)
                $('notice').hidden=true
                surface.hidden=false
                document.body.classList.add('live')
                $('scale').disabled=false
                try { localStorage.setItem('windowrelay.codec',codec) } catch {}
              }
              context.drawImage(corrected || image,0,0,width,height)
              frame=image.timestamp
              meter.paint(frame,decoded)
              if (frame===1) {
                releaseStills(captured && stills[0]?.key===captured.key ? depth(captured) : 0)
                switching=false
                renderWindows()
                delay=700
                syncInput()
              }
              if (frame===1 || changed) {
                $('streamSize').textContent=width+' × '+height+(fallback?' · 已回退 H.264':'')
                resize()
                if (frame===1 && captured) {
                  const offset=views.get(captured.key)?.[layer(captured)]
                  if (offset && offset.mode!=='fit' && offset.mode===$('scale').value)
                    stage.scrollTo(offset.x,offset.y)
                }
              }
              if (!send({op:'ack'})) error('网络拥堵，请重新连接。')
              sampleGlass(corrected || image,decoded,frame===1)
              if (frame===1) showTotals()
            } catch { failed() } finally { corrected?.close();image.close() }
          }
        })
      }
      socket=new WebSocket('wss://'+location.host+'/api/video/multi/'+codec)
      socket.binaryType='arraybuffer'
      socket.onopen=()=>{
        if (serial!==epoch) return
        last=performance.now()
        meter=connectionMeter()
        if (!meter.probe()) return error('连接已中断，请重新连接。')
        heartbeat=setInterval(()=>{
          if (serial!==epoch) return
          meter.tick()
          if (performance.now()-last>15000 || !meter.probe()) error('连接已中断，请重新连接。')
        },1000)
      }
      socket.onmessage=({data})=>{
        if (serial!==epoch) return
        meter.download(typeof data==='string'?utf8.encode(data).byteLength:data.byteLength)
        last=performance.now()
        if (data==='waiting' && !frame) {
          clearTimeout(timeout)
          timeout=setTimeout(()=>error('等待窗口超时。'),18000)
          $('message').textContent='等待 Codex 和 Mac 桌面就绪…'
          return
        }
        if (data==='pong') return meter.pong(last)
        try {
          if (typeof data==='string') {
            const info=JSON.parse(data)
            if (info.op==='windows') {
              multi=true
              windows=info.windows
              if (stills.length && !windows.some(w=>w.key===stills[0].key)) endHold()
              for (const key of views.keys()) if (!windows.some(w=>w.key===key)) views.delete(key)
              if (confirming && !windows.some(w=>w.key===confirming.key && !w.panel && w.title===confirming.title)) cancelClose()
              renderWindows()
              if (closing && !windows.some(w=>w.key===closing.key)) finishClose(true)
              // The parent keeps its tab. Reuse the switch barrier so that
              // no queued click, paste, or decoder crosses the sheet boundary.
              const current=windows.find(w=>w.key===selected)
              if (captured && current && current.panel!==captured.panel) {
                cancelClose()
                if (closing) finishClose(false)
                choose(current.key,true)
              } else if (current?.panel && captured?.panel) {
                const resized=captured.width!==current.width || captured.height!==current.height ||
                  captured.parentWidth!==current.parentWidth || captured.parentHeight!==current.parentHeight
                captured=current
                if (resized) resize()
              } else checkResize()
              return
            }
            if (info.request!==request) return
            if (info.op==='closeRejected' && closing?.key===info.key) return finishClose(false)
            if (info.op==='created') return finishCreate(info.key)
            if (info.op==='stream') {
              captured=windows.find(w=>w.key===info.key)
              setChoice($('scale'),views.get(info.key)?.mode || 'fit')
              stream=info.stream
              selected=info.key
              geometry=null
              renderWindows()
            } else if (info.op==='idle') {
              cancelClose()
              const retry=captured ? {...captured,until:performance.now()+3500} : null
              resetPicture(retry?.key)
              idle=true
              resizeRetry=retry
              checkResize()
              switching=!!stills.length
              if (!switching) {
                selected=null
                document.body.classList.remove('live')
              }
              showHud(true)
              updateStatus('待选择')
              $('message').textContent='在顶部选择或新建 Codex 窗口。最小化的窗口请先在 Mac 上恢复。'
              renderWindows()
            }
            return
          }
          if (switching && !stream) return
          const bytes=new DataView(data)
          if (bytes.getUint8(0)===5) {acceptClipboard(bytes);return}
          if (bytes.getUint8(0)===3) {
            showMenu(JSON.parse(new TextDecoder().decode(new Uint8Array(data,1))))
            return
          }
          const id=bytes.getUint32(1), payload=new Uint8Array(data,5)
          meter.receive(id,payload.byteLength,last)
          if (id===1) {
            openDecoder()
            const settings=config(codec)
            if (codec==='h265') {
              geometry=hevcGeometry(payload)
              // Avoid the 1280x720 default aperture used by some Windows
              // decoders. The SPS carries the alignment padding separately.
              settings.codedWidth=geometry.codedWidth
              settings.codedHeight=geometry.codedHeight
              settings.displayAspectWidth=geometry.width
              settings.displayAspectHeight=geometry.height
            }
            decoder.configure(settings)
          }
          decoder.decode(new EncodedVideoChunk({type:bytes.getUint8(0)===1?'key':'delta',timestamp:id,data:payload}))
        } catch {failed()}
      }
      socket.onclose=e=>error(e.reason || '等待 Mac 和 Codex 窗口就绪。')
    } catch {error('连接失败，请核对 HTTPS 证书和 Mac 服务。')}
  }
  if (/^#[A-F0-9]{12}$/i.test(location.hash)) {
    $('code').value=location.hash.slice(1)
    history.replaceState(null,'',location.pathname)
  }
  $('join').onsubmit=async e=>{
    e.preventDefault()
    const button=$('join').querySelector('button')
    button.disabled=true
    try {
      const res=await post('/api/pair',{code:$('code').value})
      if (!res.ok) { $('message').textContent=(await res.json()).error || '配对失败';return }
      $('code').value=''
      connect()
    } catch { $('message').textContent='配对失败，请检查连接。' }
    finally { button.disabled=false }
  }
  try { if (localStorage.getItem('windowrelay.codec')==='h265') setChoice($('codec'),'h265') } catch {}
  // An AppKit popup has its own window. The Mac supplies only a short-lived
  // list of labels, never commands or HTML for the browser to execute.
  const menu=document.createElement('div')
  menu.id='remoteMenu'
  menu.className='glass'
  glassObserver.observe(menu)
  menu.hidden=true
  menu.tabIndex=-1
  menu.setAttribute('role','menu')
  menu.setAttribute('aria-label','Codex 快捷菜单')
  document.body.append(menu)
  let menuID=0
  function closeMenu(index,title) {
    if (!menuID) return
    const id=menuID
    menuID=0
    menu.hidden=true
    menu.replaceChildren()
    if (index!==undefined && frame) {
      if (/^(paste|粘贴|黏贴|粘贴并匹配样式|貼上)$/i.test(title?.trim()) && !busyClip()) {
        // Cancel the native action so an older Mac clipboard cannot be pasted.
        if (send({op:'menu',menu:id,index:-1})) pasteFromMenu()
        if (inputReady) focusInput()
        return
      }
      const copy=/^(copy( (file|image|code|message|text|to clipboard))?|复制(文件|图片|图像|文本|代码|消息|到剪贴板)?|拷贝(图像|文件)?)$/i.test(title?.trim())
      const sent=send({op:'menu',menu:id,index,...(copy && !busyClip()?{clip:beginClipboard('copy').id}:{})})
      if (sent && index>=0) dismissForInput()
    }
    if (inputReady) focusInput()
  }
  function showMenu({menu:id,x,y,items}) {
    closeMenu()
    if (!id) return
    if (!inputReady || picker.open || document.hidden || !frame) {
      send({op:'menu',menu:id,index:-1})
      return
    }
    finishSelection()
    menuID=id
    scroll=null
    hideCursor()
    const box=canvas.getBoundingClientRect()
    let divider=false
    items.forEach(({title,enabled,checked},index)=>{
      if (!title) { divider=!!menu.childElementCount;return }
      if (divider) menu.append(document.createElement('hr'))
      divider=false
      const b=document.createElement('button')
      b.type='button'
      b.setAttribute('role','menuitem')
      b.disabled=!enabled
      b.textContent=(checked?'✓  ':'')+title
      b.onclick=()=>{if(menuID===id) closeMenu(index,title)}
      menu.append(b)
    })
    menu.hidden=false
    menu.style.left=Math.max(5,Math.min(box.left+x*box.width,innerWidth-menu.offsetWidth-5))+'px'
    menu.style.top=Math.max(5,Math.min(box.top+y*box.height,innerHeight-menu.offsetHeight-5))+'px'
    menu.focus({preventScroll:true})
  }
  menu.oncontextmenu=e=>e.preventDefault()
  menu.onkeydown=e=>{
    if (e.key==='Escape' || e.key==='Tab') { e.preventDefault();closeMenu(-1);return }
    if (e.key!=='ArrowDown' && e.key!=='ArrowUp') return
    e.preventDefault()
    const choices=Array.from(menu.querySelectorAll('button:enabled'))
    const i=choices.indexOf(document.activeElement), n=choices.length
    if (n) choices[(e.key==='ArrowDown'?i+1:(i<0?n:i)-1+n)%n].focus()
  }
  document.addEventListener('pointerdown',e=>{
    if (!menuID || menu.contains(e.target)) return
    closeMenu(-1)
    if (e.target===canvas) {e.preventDefault();e.stopPropagation()}
  },true)
  window.addEventListener('resize',()=>closeMenu(-1))
  // The paste event supplies a fresh snapshot even when the user copied in
  // another app while this tab was blurred. Never read on focus or on a timer.
  const clipNotice=document.createElement('button')
  clipNotice.id='clipNotice'
  clipNotice.className='glass'
  clipNotice.hidden=true
  clipNotice.setAttribute('aria-live','polite')
  document.body.append(clipNotice)
  let clipSerial=0, transfer, clipTimeout, noticeTimeout, queuedTab, deferredWrite
  const fileLimit=$('fileLimit'), MB=1024*1024
  let limitMB=20
  try {
    const saved=Number(localStorage.getItem('tabrelay.fileMB'))
    if (Number.isInteger(saved) && saved>=1 && saved<=20) limitMB=saved
  } catch {}
  fileLimit.value=limitMB
  fileLimit.onchange=()=>{
    if (!fileLimit.checkValidity() || !fileLimit.value) {
      fileLimit.value=limitMB
      clipMessage('文件上限请输入 1 到 20 的整数')
      return
    }
    limitMB=Number(fileLimit.value)
    try { localStorage.setItem('tabrelay.fileMB',String(limitMB)) } catch {}
  }
  const overLimit=job=>'超过 '+job.limit/MB+' MB 上限，未传输'
  const validName=name=>name && name!=='.' && name!=='..' && utf8.encode(name).length<=255 &&
    !/[\\/:\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name)
  function pasteFiles(files) {
    if (files.length!==1) return clipMessage('请每次粘贴一个文件')
    if (!inputReady || captured?.panel) return clipMessage('请先点击 Codex 输入框')
    pastePayload(files[0],null)
  }
  let picking
  $('attachFile').onclick=()=>{
    if (!inputReady || captured?.panel || busyClip()) return clipMessage('请先点击 Codex 输入框')
    picking={stream,epoch}
    $('localFile').click()
  }
  $('localFile').onchange=e=>{
    const files=Array.from(e.target.files)
    e.target.value=''
    if (files.length && picking?.epoch===epoch && picking.stream===stream) pasteFiles(files)
    picking=null
  }
  stage.addEventListener('dragover',e=>{if (e.dataTransfer.types.includes('Files')) e.preventDefault()})
  stage.addEventListener('drop',e=>{
    e.preventDefault()
    if (e.dataTransfer.files.length) pasteFiles(e.dataTransfer.files)
  })
  function hideClipMessage() {
    clearTimeout(noticeTimeout)
    clipNotice.hidden=true
    clipNotice.onclick=null
  }
  function clipMessage(message,retryWrite) {
    hideClipMessage()
    clipNotice.textContent=message
    clipNotice.onclick=retryWrite || null
    clipNotice.disabled=!retryWrite
    clipNotice.hidden=false
    if (!retryWrite) noticeTimeout=setTimeout(hideClipMessage,3200)
  }
  function busyClip() { return transfer && transfer.op!=='click' }
  function clearTransfer() {
    clearTimeout(clipTimeout)
    transfer=null
    queuedTab=null
  }
  function endTransfer(message) {
    const next=queuedTab
    clearTransfer()
    syncCreate()
    if (message) clipMessage(message)
    if (next && next!==selected && windows.some(w=>w.key===next)) choose(next)
    else if (inputReady) updateStatus('控制中')
  }
  function armTransfer(job) {
    clearTimeout(clipTimeout)
    clipTimeout=setTimeout(()=>{
      if (transfer===job) endTransfer(job.op==='click'?null:'传输超时，请确认原窗口的内容')
    },job.op==='click'?1800:30000)
  }
  function beginClipboard(op) {
    if (busyClip()) { clipMessage('请等待本次传输完成');return }
    if (op!=='click') {
      deferredWrite=null
      hideClipMessage()
      finishInsert()
    }
    clipSerial=(clipSerial+1)>>>0 || 1
    const job=transfer={id:clipSerial,op,stream,epoch,key:selected,socket,limit:limitMB*MB}
    armTransfer(job)
    if (op!=='click') syncCreate()
    return job
  }
  function liveClip(job) {
    return job && transfer===job && job.epoch===epoch && stream===job.stream &&
      socket===job.socket && selected===job.key && inputReady && !captured?.panel
  }
  function clipTarget(e) {
    return inputReady && !composing && !menuID && !picker.open && !closeDialog.open &&
      !document.hidden && document.hasFocus() &&
      [ime,canvas,document.body,document.documentElement,stage].includes(e.target)
  }
  // Batch acknowledgements drive the upload. Hidden tabs throttle timers,
  // so the next batch is dispatched from the Mac's receipt, not a timer.
  function pumpPaste(job) {
    if (!liveClip(job) || !job.bytes) return
    const {bytes}=job
    armTransfer(job)
    for (let i=0;i<4 && job.offset<bytes.length;i++) {
      const offset=job.offset, part=bytes.subarray(offset,offset+36*1024)
      let binary=''
      for (let p=0;p<part.length;p+=8192) binary+=String.fromCharCode(...part.subarray(p,p+8192))
      if (!send({op:'paste',clip:job.id,key:job.kind,filename:job.filename,offset,total:bytes.length,text:btoa(binary)}))
        return endTransfer('粘贴中断，请检查连接')
      job.offset+=part.length
    }
  }
  async function pasteFromMenu() {
    const job=beginClipboard('paste')
    if (!job) return
    dismissForInput()
    try {
      const items=await navigator.clipboard.read()
      for (const item of items) {
        const type=item.types.find(t=>t.startsWith('image/')) || item.types.find(t=>t==='text/plain')
        if (!type) continue
        const blob=await item.getType(type)
        const text=type==='text/plain'?await blob.text():null
        if (liveClip(job)) await pastePayload(text===null?blob:null,text,job)
        return
      }
      if (liveClip(job)) endTransfer('剪贴板中没有图片或文字')
    } catch {
      if (liveClip(job)) endTransfer('请用 Ctrl 或 ⌘ + V 粘贴')
    }
  }
  async function pastePayload(file,text,job=beginClipboard('paste')) {
    if (!job) return
    dismissForInput()
    try {
      if (file && file.size>job.limit) throw Error(overLimit(job))
      const image=file && /^image\/(png|jpe?g|webp|gif|tiff|heic)$/i.test(file.type)
      if (file && !image && !validName(file.name)) throw Error('文件名无效，请重命名后重试')
      if (file && !file.size) throw Error('文件为空，未传输')
      const bytes=file?new Uint8Array(await file.arrayBuffer()):utf8.encode(text)
      if (!bytes.length || bytes.length>(file?job.limit:MB))
        throw Error(file?'无法读取图片':'文字为空或超过 1 MB')
      if (!liveClip(job)) return
      Object.assign(job,{bytes,offset:0,kind:image?'image':file?'file':'text',
        filename:file && !image ? file.name : undefined})
      pumpPaste(job)
    } catch (err) {
      if (liveClip(job)) endTransfer(err.message || '无法读取粘贴内容')
    }
  }
  document.addEventListener('paste',e=>{
    if (!clipTarget(e) || !e.clipboardData) return
    const files=Array.from(e.clipboardData.files)
    const text=e.clipboardData.getData('text/plain')
    if (!files.length && !text) return
    e.preventDefault()
    if (files.length) return pasteFiles(files)
    if (captured?.panel) {
      typeText(text)
      return
    }
    pastePayload(null,text)
  })
  function copyGesture(e) {
    if (!clipTarget(e) || captured?.panel) return
    e.preventDefault()
    if (e.repeat || busyClip()) return
    const job=beginClipboard('copy')
    dismissForInput()
    if (!send({op:'copy',clip:job.id})) endTransfer('复制失败，请检查连接')
  }
  document.addEventListener('copy',copyGesture)
  document.addEventListener('keydown',e=>{
    if (e.isTrusted && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase()==='c')
      copyGesture(e)
  },true)
  async function writeLocal(result,confirmed=false) {
    if (deferredWrite!==result) return
    const {kind,bytes}=result
    const prompt=()=>clipMessage(kind===1?'点按复制图片':'点按复制文字',()=>writeLocal(result,true))
    if (document.hidden || !document.hasFocus() || (result.blurred && !confirmed)) return prompt()
    try {
      if (kind===1) {
        const blob=new Blob([bytes],{type:'image/png'})
        await navigator.clipboard.write([new ClipboardItem({'image/png':blob})])
      } else await navigator.clipboard.writeText(new TextDecoder().decode(bytes))
      if (deferredWrite===result) {
        deferredWrite=null
        clipMessage(kind===1?'图片已复制':'文字已复制')
      }
    } catch {
      if (deferredWrite!==result) return
      if (!confirmed) prompt()
      else { deferredWrite=null;clipMessage('浏览器未允许写入剪贴板') }
    }
  }
  function acceptClipboard(data) {
    const job=transfer
    if (data.byteLength<6 || !liveClip(job) || data.getUint32(1)!==job.id) return
    const kind=data.getUint8(5)
    if (kind===5 && job.op==='paste') return pumpPaste(job)
    if (kind===6 && job.op==='click') return endTransfer()
    if (kind===3 && job.op==='paste') return endTransfer()
    if (kind===8 || (kind===1 && data.byteLength-6>job.limit)) return endTransfer(overLimit(job))
    if (kind===7 && job.op!=='paste' && data.byteLength>=11) {
      const n=data.getUint32(6)
      if (!n || n>255 || n+10>data.byteLength) return endTransfer('无效的文件名')
      const filename=new TextDecoder().decode(new Uint8Array(data.buffer,data.byteOffset+10,n))
      if (!validName(filename)) return endTransfer('无效的文件名')
      if (data.byteLength-10-n>job.limit) return endTransfer(overLimit(job))
      const file=new Blob([new Uint8Array(data.buffer,data.byteOffset+10+n,data.byteLength-10-n)])
      const result=deferredWrite={file}
      endTransfer()
      clipMessage('保存 '+filename,()=>{
        if (result!==deferredWrite) return
        const link=document.createElement('a')
        link.download=filename
        link.href=URL.createObjectURL(file)
        link.click()
        setTimeout(()=>URL.revokeObjectURL(link.href),30000)
        deferredWrite=null
        hideClipMessage()
      })
      return
    }
    if (kind===0 || kind===4)
      return endTransfer(kind===4?'内容格式不支持或图片过大':job.op==='paste'?'请先点一下 Mac 上的 Codex 输入框':'没有可复制的内容')
    if (job.op==='paste' || ![1,2].includes(kind) || data.byteLength<=6 || data.byteLength>20*MB+6)
      return endTransfer('复制格式不支持')
    const bytes=new Uint8Array(data.buffer,data.byteOffset+6,data.byteLength-6)
    const result=deferredWrite={kind,bytes,blurred:job.blurred}
    endTransfer()
    writeLocal(result)
  }
  // Losing browser focus does not cancel or retarget an explicit action.
  // Never silently overwrite something newer copied in a different app.
  window.addEventListener('blur',()=>{if (transfer) transfer.blurred=true})
  document.addEventListener('visibilitychange',()=>{if(document.hidden && transfer) transfer.blurred=true})
  if (!document.hidden) connect()
  else resume=true
  function point(e) {
    const box=canvas.getBoundingClientRect()
    const x=(e.clientX-box.left)/box.width, y=(e.clientY-box.top)/box.height
    if (x<0 || y<0 || x>=1 || y>=1) { hideCursor(); return }
    if (e.pointerType==='touch') {
      clearTimeout(touchHide)
      cursor.style.transform='translate3d('+e.clientX+'px,'+e.clientY+'px,0)'
      cursor.hidden=false
      touchHide=setTimeout(hideCursor,900)
    } else if (!cursor.hidden) hideCursor()
    return {x,y}
  }
  function flush(now) {
    raf=0
    if (now-lastMotion<30) return schedule()
    lastMotion=now
    if (scroll) act('scroll',scroll)
    else if (motion) act(motion.phase?'select':'move',motion)
    scroll=motion=null
  }
  function schedule() {if (!raf) raf=requestAnimationFrame(flush)}
  function wheel(p,x,y) {
    const clamp=n=>Math.max(-1200,Math.min(1200,Math.round(n)))
    scroll={...p,dx:clamp((scroll?.dx||0)+x),dy:clamp((scroll?.dy||0)+y)}
    schedule()
  }
  canvas.onwheel=e=>{
    if (!inputReady || e.ctrlKey) return
    e.preventDefault()
    if (pointer || menuID) return
    const p=point(e), ratio=e.deltaMode===1?24:e.deltaMode===2?500:1
    if (p && (e.deltaX || e.deltaY)) {
      dismissForInput()
      wheel(p,e.deltaX*ratio,e.deltaY*ratio)
    }
  }
  // Chromium fires contextmenu on different sides of pointerup across OSes.
  // Route the gesture only here so a single right-click never sends two taps.
  canvas.oncontextmenu=e=>{
    if (!inputReady || !frame) return
    e.preventDefault()
    if (!rightClickEnabled || (e.button!==2 && !e.ctrlKey)) return
    if (pointer) {
      const selecting=pointer.selecting
      finishSelection()
      if (selecting) return
    }
    motion=scroll=null
    const p=point(e)
    if (!p) return
    focusInput(e)
    act('rightClick',p)
  }
  canvas.onpointerdown=e=>{
    if (!inputReady || !e.isPrimary || e.button!==0) return
    const p=point(e)
    if (!p) return
    dismissForInput()
    canvas.setPointerCapture(e.pointerId)
    motion=scroll=null
    pointer={...p,id:e.pointerId,left:e.clientX,top:e.clientY,selecting:false,last:p}
  }
  function finishSelection(p) {
    const gesture=pointer
    pointer=motion=null
    if (gesture?.selecting) act('select',{phase:'end',...(p || gesture.last)})
  }
  function startSelection() {
    if (!pointer || pointer.selecting) return
    pointer.selecting=true
    act('select',{phase:'start',x:pointer.x,y:pointer.y})
  }
  canvas.onpointermove=e=>{
    if (!inputReady || menuID || !e.isPrimary) return
    const p=point(e)
    if (!p) {
      if (pointer) finishSelection()
      return
    }
    if (captured?.panel) {
      // Keep the initial column under the wheel, even across a diagonal swipe.
      // Moving over a sheet must never start a remote text selection.
      if (!captured.nameField && pointer && e.pointerType==='touch' &&
          (pointer.scrolling || Math.hypot(pointer.left-e.clientX,pointer.top-e.clientY)>=4)) {
        pointer.scrolling=true
        wheel({x:pointer.x,y:pointer.y},(pointer.last.x-p.x)*captured.width,
          (pointer.last.y-p.y)*captured.height)
        pointer.last=p
      }
      return
    }
    if (pointer) {
      if (!pointer.selecting && Math.hypot(pointer.left-e.clientX,pointer.top-e.clientY)<4) return
      pointer.last=p
      startSelection()
      motion={...p,phase:'extend'}
      schedule()
    } else {motion=p;schedule()}
  }
  canvas.onpointerup=e=>{
    if (!inputReady || pointer?.id!==e.pointerId) return
    if (e.button!==0) {finishSelection();return}
    const p=point(e)
    const moved=p && Math.hypot(pointer.left-e.clientX,pointer.top-e.clientY)>=4
    if (moved && !captured?.panel) startSelection()
    const click=p && pointer && !pointer.selecting && !pointer.scrolling && !moved
    finishSelection(p)
    if (click && !busyClip()) act('click',captured?.panel?p:{...p,clip:beginClipboard('click').id})
  }
  canvas.onpointercancel=()=>{finishSelection();hideCursor()}
  canvas.onlostpointercapture=()=>{if(pointer) finishSelection()}
  canvas.onpointerleave=e=>{
    if (!pointer) motion=null
    clearTimeout(touchHide)
    if(e.pointerType==='touch') touchHide=setTimeout(hideCursor,900)
    else hideCursor()
  }
  function finishInsert() {
    clearTimeout(insertTimer)
    insertTimer=null
  }
  function typeText(text) {
    if (!text || insertTimer) return false
    text=text.replace(/\r\n?/g,'\n')
    if (/[\p{Cc}\p{Cs}]/u.test(text.replaceAll('\n',''))) return false
    if (!text.includes('\n') && text.length<=1000) return act('text',{text})
    // Pace large pastes so they cannot overflow the socket or the Mac
    // input queue. Blur or a target change cancels unsent parts.
    const pieces=[]
    for (const line of text.split('\n')) {
      if (pieces.length) pieces.push('\n')
      if (line.length<=1000) { pieces.push(line); continue }
      let part=''
      for (const {segment} of new Intl.Segmenter().segment(line)) {
        if (segment.length>1000) return false
        if (part.length+segment.length>1000) { pieces.push(part); part='' }
        part+=segment
      }
      pieces.push(part)
    }
    let index=0
    function next() {
      const piece=pieces[index++]
      if (piece && !(piece==='\n' ? act('key',{key:'ShiftEnter'},true) : act('text',{text:piece},true))) {
        finishInsert()
        return
      }
      if (index===pieces.length) finishInsert()
      else insertTimer=setTimeout(next,Math.max(20,piece.length/2))
    }
    next()
    return true
  }
  // Printable characters come exclusively from the browser's text service.
  // The textarea can still hold phonetic preedit text at compositionend.
  // Chromium emits composition events but exposes no oncompositionend
  // handler property. The final input can still have isComposing=true.
  ime.addEventListener('compositionstart',()=>{composing=true;committed=null})
  ime.addEventListener('compositionend',e=>{
    if (!composing) return
    composing=false
    if (!inputReady) return
    endedAt=performance.now()
    committed=e.data
    ime.value=''
    if (committed) typeText(committed)
  })
  ime.oninput=e=>{
    if (composing || e.isComposing || !inputReady) return
    const text=e.data ?? ime.value
    ime.value=''
    // Some engines follow compositionend with the same final input event.
    const duplicate=committed!==null && text===committed &&
      (e.inputType==='insertFromComposition' || e.inputType==='insertCompositionText' || performance.now()-endedAt<100)
    committed=null
    if (!duplicate && text) {
      if (e.inputType==='insertFromPaste' && !captured?.panel) pastePayload(null,text)
      else typeText(text)
    }
  }
  function editShortcut(e) {
    if ((!e.ctrlKey && !e.metaKey) || e.altKey || e.isComposing || e.keyCode===229) return
    const k=e.key.toLowerCase()
    if (k==='a' && !e.shiftKey) return 'SelectAll'
    if (k==='z') return e.shiftKey?'Redo':'Undo'
    if (k==='y' && !e.shiftKey) return 'Redo'
  }
  ime.onkeyup=()=>{endedAt=-Infinity}
  ime.onkeydown=e=>{
    if (!inputReady || e.isComposing || composing || e.keyCode===229) return
    if (busyClip() && e.key==='Enter') { e.preventDefault();return }
    const shortcut=editShortcut(e)
    if (shortcut) {
      e.preventDefault()
      if (!e.repeat) act('key',{key:shortcut})
      return
    }
    if (e.metaKey || e.altKey || e.ctrlKey) return
    const key=e.key
    if (key==='Enter' && !e.shiftKey && performance.now()-endedAt<80) { e.preventDefault();return }
    committed=null
    if (['Enter','Backspace','Escape','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Delete'].includes(key)) {
      e.preventDefault()
      if (!e.repeat || key!=='Enter') act('key',{key:key==='Enter' && e.shiftKey?'ShiftEnter':key})
    }
  }
})()
