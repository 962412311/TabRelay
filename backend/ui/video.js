;(() => {
  'use strict'
  const $ = id => document.getElementById(id)
  const surface = $('surface'), canvas = document.querySelector('canvas'), stage = $('stage')
  const context = canvas.getContext('2d',{alpha:false,desynchronized:true})
  const config = codec => ({
    codec:codec==='h265'?'hvc1.1.6.L150.B0':'avc1.640033',
    optimizeForLatency:true,hardwareAcceleration:'no-preference'
  })
  let socket, decoder, heartbeat, timeout, last, meter, frame=0, controlling=false
  let pointer, motion, scroll, raf, epoch=0, lastMotion=0, rightClickEnabled=false
  // The OS owns mouse motion. Only touch needs a transient visual marker.
  const cursor = $('cursor'), ime = $('ime')
  let composing=false, committed=null, endedAt=-Infinity, insertTimer
  let touchHide
  let compact=false
  try { compact=localStorage.getItem('windowrelay.compact')==='1' } catch {}
  function showHud(folded) {
    $('hud').classList.toggle('compact',folded)
    const button=$('toggleHud')
    button.setAttribute('aria-expanded',String(!folded))
    button.title=folded?'展开控制栏':'收起控制栏'
    button.setAttribute('aria-label',button.title)
  }
  $('toggleHud').onclick=()=>{
    compact=!compact
    showHud(compact)
    try { localStorage.setItem('windowrelay.compact',compact?'1':'0') } catch {}
    if (!compact) showTotals()
    if (controlling) focusInput()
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
    if (controlling) focusInput()
  }

  // Keep timing on the browser's monotonic clock. The relay replies with
  // a plain "pong", so never start a second probe while one is outstanding.
  function connectionMeter() {
    const arrivals=new Map()
    let start=performance.now(), bytes=0, received=0, drawn=0, count=0, cost=0, missing=0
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
        $('rtt').textContent='≥2000'
        probeStatus()
      }
    }
    return {
      tick,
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
        $('rtt').textContent=sample.toFixed(sample<10?1:0)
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
  function resize() {
    if (!frame) return
    finishSelection()
    const mode=$('scale').value
    // Hide the old scrollbars before measuring. In particular, a previous
    // 200% session must not narrow the viewport for the next codec.
    stage.classList.toggle('fit',mode==='fit')
    const fitWidth=stage.clientWidth/canvas.width
    const ratio=mode==='fit' ? Math.min(fitWidth,stage.clientHeight/canvas.height) :
      mode==='width' ? fitWidth : Number(mode)
    surface.style.width=Math.max(1,Math.floor(canvas.width*ratio))+'px'
    surface.style.height=Math.max(1,Math.floor(canvas.height*ratio))+'px'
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
    if (controlling) focusInput()
  }
  stage.addEventListener('scroll',()=>{
    hideCursor()
    displayChanged()
  })
  const clamp=(value,max)=>Math.min(max,Math.max(0,value))
  // A canvas cannot host an input method. Keep an actual editable element
  // focused and anchor the OS candidate window near the last remote click.
  function focusInput(e) {
    if (!controlling) return
    if (e) {
      ime.inputMode=e.pointerType==='touch'?'none':'text'
      ime.style.left=clamp(e.clientX-8,Math.max(0,innerWidth-ime.offsetWidth))+'px'
      ime.style.top=clamp(e.clientY-16,Math.max(0,innerHeight-ime.offsetHeight))+'px'
    }
    ime.focus({preventScroll:true})
  }
  function control(on,event) {
    if (!on) closeMenu(-1)
    if (!on) finishSelection()
    controlling=on && !!frame
    $('control').setAttribute('aria-pressed',String(controlling))
    $('control').textContent=controlling?'仅查看':'接管'
    $('state').textContent=controlling?'控制中':'仅查看'
    canvas.title=controlling?'':'点击画面开启接管，首次点击不会传给 Mac'
    finishInsert()
    composing=false
    committed=null
    endedAt=-Infinity
    ime.value=''
    ime.disabled=!controlling
    surface.classList.toggle('active',controlling)
    hideCursor()
    pointer=motion=scroll=null
    if (controlling) focusInput(event)
  }
  $('control').onclick=e=>control(!controlling,e)
  canvas.onfocus=()=>focusInput()
  // Activation is deliberately later than pointerup. This gesture cannot
  // also generate a remote click.
  canvas.onclick=e=>{
    if (!frame || e.button!==0) return
    if (!controlling) {
      control(true,e)
      point(e)
      return
    }
    focusInput(e)
  }
  let running=false, resume=false
  function stop(message='已断开。') {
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
    showHud(false)
    for (const id of ['fps','rtt','jitter','bitrate','response','frames','missing','decode','timeouts',
        'displaySize','streamSize','downRate','upRate'])
      $(id).textContent='—'
    $('timeouts').removeAttribute('title')
    frame=0
    control(false)
    $('state').textContent='未连接'
    $('message').textContent=message
    $('stop').textContent='重连'
    $('stop').disabled=false
    $('scale').disabled=$('control').disabled=true
    surface.hidden=true
    stage.classList.remove('fit')
    surface.style.removeProperty('width')
    surface.style.removeProperty('height')
    stage.scrollTo(0,0)
    canvas.width=canvas.height=1
    document.body.classList.remove('live')
    $('notice').hidden=false
  }
  function send(data) {
    if (socket?.readyState!==1 || socket.bufferedAmount>16000) return false
    const message=JSON.stringify({...data,frame})
    socket.send(message)
    meter.upload(utf8.encode(message).byteLength)
    return true
  }
  function act(op,args={},insertion=false) {
    if (!controlling || menuID || !frame || document.hidden || (insertTimer && !insertion)) return false
    if (!send({op,...args})) {stop('输入连接中断，请核对最后一次操作。');return false}
    if (op!=='move') meter.interact()
    return true
  }
  const post=(url,body={})=>(window.DeviceSession?.fetch || fetch)(url,{
    method:'POST',body:JSON.stringify(body),headers:{'Content-Type':'application/json','X-Lan':'1'}
  })
  $('stop').onclick=()=>running?stop():connect()
  $('codec').onchange=()=>connect(frame?controlling:true)
  window.addEventListener('pagehide',()=>stop())
  document.addEventListener('visibilitychange',()=>{
    if (document.hidden) { resume=running;stop() }
    else if (resume) { resume=false;connect() }
  })
  window.addEventListener('blur',()=>{if(controlling)control(false)})

  async function connect(take=true,fallback=false) {
    if (running) stop()
    running=true
    const serial=++epoch, codec=$('codec').value
    let geometry=null
    $('scale').value='fit'
    $('join').hidden=true
    $('stop').textContent='断开'
    $('stop').disabled=false
    $('state').textContent='连接中'
    $('message').textContent=fallback?'H.265 解码尺寸异常，正在切换 H.264…':'正在连接 Mac…'
    const error = msg=>{if (epoch===serial) stop(msg)}
    const failed = ()=>{
      if (serial!==epoch) return
      if (codec!=='h265') return error('视频解码失败，请检查浏览器硬件加速。')
      $('codec').value='h264'
      connect(take,true)
    }
    timeout=setTimeout(()=>error('等待首帧超时，请检查 Mac 共享状态和窗口状态。'),12000)
    try {
      if (!window.VideoDecoder || !window.isSecureContext) return error('需要安全的 HTTPS 连接和支持 WebCodecs 的浏览器。')
      // A codec switch releases the old helper first. Wait for its EOF
      // barrier before requesting a new stream on the same paired session.
      const until=performance.now()+4300
      while (serial===epoch) {
        const res=await post('/api/video')
        if (serial!==epoch) return
        if (res.status===401) {
          stop('请在 Mac 上打开 WindowRelay，输入一次性配对码。')
          $('join').hidden=false
          $('code').focus()
          return
        }
        const status=await res.json()
        if (serial!==epoch) return
        if (!status.enabled) return error('请在 Mac 打开 WindowRelay 并开始共享，然后点右上角重连。')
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
      decoder=new VideoDecoder({
        error:failed,
        output(image) {
          const decoded=performance.now()
          let corrected
          try {
            if (serial!==epoch) return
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
              showHud(compact)
              $('scale').disabled=$('control').disabled=false
              try { localStorage.setItem('windowrelay.codec',codec) } catch {}
            }
            context.drawImage(corrected || image,0,0,width,height)
            frame=image.timestamp
            meter.paint(frame,decoded)
            if (frame===1) control(take)
            if (frame===1 || changed) {
              $('streamSize').textContent=width+' × '+height+(fallback?' · 已回退 H.264':'')
              resize()
            }
            if (!send({op:'ack'})) error('网络拥堵，请重新连接。')
            if (frame===1) showTotals()
          } catch { failed() } finally { corrected?.close();image.close() }
        }
      })
      socket=new WebSocket('wss://'+location.host+'/api/video/'+codec)
      socket.binaryType='arraybuffer'
      socket.onopen=()=>{
        if (serial!==epoch) return
        last=performance.now()
        meter=connectionMeter()
        if (!meter.probe()) return error('连接已中断，请重新连接。')
        heartbeat=setInterval(()=>{
          if (serial!==epoch) return
          meter.tick()
          if (performance.now()-last>5000 || !meter.probe()) error('连接已中断，请重新连接。')
        },1000)
      }
      socket.onmessage=({data})=>{
        if (serial!==epoch) return
        meter.download(typeof data==='string'?utf8.encode(data).byteLength:data.byteLength)
        last=performance.now()
        if (data==='pong') return meter.pong(last)
        try {
          const bytes=new DataView(data)
          if (bytes.getUint8(0)===3) {
            showMenu(JSON.parse(new TextDecoder().decode(new Uint8Array(data,1))))
            return
          }
          const id=bytes.getUint32(1), payload=new Uint8Array(data,5)
          meter.receive(id,payload.byteLength,last)
          if (id===1) {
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
      socket.onclose=e=>error(e.reason || '连接已结束，请检查 Mac 共享状态或设备授权。')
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
  try { if (localStorage.getItem('windowrelay.codec')==='h265') $('codec').value='h265' } catch {}
  // An AppKit popup has its own window. The Mac supplies only a short-lived
  // list of labels, never commands or HTML for the browser to execute.
  const menu=document.createElement('div')
  menu.id='remoteMenu'
  menu.hidden=true
  menu.tabIndex=-1
  menu.setAttribute('role','menu')
  menu.setAttribute('aria-label','Codex 快捷菜单')
  document.body.append(menu)
  let menuID=0
  function closeMenu(index) {
    if (!menuID) return
    const id=menuID
    menuID=0
    menu.hidden=true
    menu.replaceChildren()
    if (index!==undefined && frame) send({op:'menu',menu:id,index})
    if (controlling) focusInput()
  }
  function showMenu({menu:id,x,y,items}) {
    closeMenu()
    if (!id) return
    if (!controlling || document.hidden || !frame) {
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
      b.onclick=()=>{if(menuID===id) closeMenu(index)}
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
    if (!controlling || e.ctrlKey) return
    e.preventDefault()
    if (pointer || menuID) return
    const p=point(e), ratio=e.deltaMode===1?24:e.deltaMode===2?500:1
    if(p) wheel(p,e.deltaX*ratio,e.deltaY*ratio)
  }
  // Chromium fires contextmenu on different sides of pointerup across OSes.
  // Route the gesture only here so a single right-click never sends two taps.
  canvas.oncontextmenu=e=>{
    if (!controlling || !frame) return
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
    if (!controlling || !e.isPrimary || e.button!==0) return
    const p=point(e)
    if (!p) return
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
    if (!controlling || menuID || !e.isPrimary) return
    const p=point(e)
    if (!p) {
      if (pointer) finishSelection()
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
    if (!controlling || pointer?.id!==e.pointerId) return
    if (e.button!==0) {finishSelection();return}
    const p=point(e)
    if (p && Math.hypot(pointer.left-e.clientX,pointer.top-e.clientY)>=4) startSelection()
    const click=p && pointer && !pointer.selecting
    finishSelection(p)
    if (click) act('click',p)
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
    // input queue. Losing control cancels all unsent parts.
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
    composing=false
    if (!controlling) return
    endedAt=performance.now()
    committed=e.data
    ime.value=''
    if (committed) typeText(committed)
  })
  ime.oninput=e=>{
    if (composing || e.isComposing || !controlling) return
    const text=e.data ?? ime.value
    ime.value=''
    // Some engines follow compositionend with the same final input event.
    const duplicate=committed!==null && text===committed &&
      (e.inputType==='insertFromComposition' || e.inputType==='insertCompositionText' || performance.now()-endedAt<100)
    committed=null
    if (!duplicate && text) typeText(text)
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
    if (!controlling || e.isComposing || composing || e.keyCode===229) return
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
