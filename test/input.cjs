const { chromium } =require(process.env.VIDEO_PLAYWRIGHT || 'playwright')
const fs=require('node:fs')
const assert=require('assert/strict')
// No network or real window is used. Only assets present byte-for-byte in Relay are exercised.
const script=fs.readFileSync('backend/ui/video.js')
async function test(channel){
 const binary=fs.readFileSync(process.argv[2])
 const browser=await chromium.launch({channel,headless:true})
 try{
 const page=await browser.newPage({viewport:{width:1300,height:1020}})
 page.setDefaultTimeout(5000)
 await page.route('**/*',async route=>{
   const item=new URL(route.request().url()).pathname.slice(1) || 'video.html'
   if(item==='api/video')return route.fulfill({json:{enabled:true,busy:false,rightClick:true}})
   if(!['video.html','video.css','video.js'].includes(item))return route.fulfill({status:404})
   const body=item==='video.js' ? script : fs.readFileSync('backend/ui/'+item)
   assert(binary.includes(body))
   return route.fulfill({body,contentType:item==='video.js'?'text/javascript':item==='video.css'?'text/css':'text/html'})
 })
 await page.addInitScript(()=>{
   localStorage.setItem('windowrelay.glass.transparency','0')
   window.events=[]
   window.WebSocket=class {
     static OPEN=1
     readyState=1
     bufferedAmount=0
     constructor(){
       window.fakeSocket=this
       window.fakeMenu=obj=>this.onmessage({data:new Uint8Array([3,...new TextEncoder().encode(JSON.stringify(obj))]).buffer})
       setTimeout(()=>{
         this.onopen()
         if (location.search==='?sheet') {
           const windows=[{key:'a'.repeat(36),title:'Test',width:320,height:158,focused:true,
             panel:'b'.repeat(36),parentWidth:1600,parentHeight:1000,nameField:[.05,.44,.9,.17]}]
           this.onmessage({data:JSON.stringify({op:'windows',windows})})
           this.onmessage({data:JSON.stringify({op:'stream',key:windows[0].key,request:0,stream:1})})
         }
         this.onmessage({data:new Uint8Array([1,0,0,0,1,9]).buffer})
       },1)
     }
     send(s){window.events.push(JSON.parse(s))}
     close(){}
   }
   window.VideoDecoder=class{
     constructor({output}){this.emit=output}
     configure(){}
     close(){}
     decode(){const c=new OffscreenCanvas(1300,900);c.getContext("2d").fillRect(0,0,1300,900);this.emit(new VideoFrame(c,{timestamp:1}))}
   }
 })
 await page.goto('https://tabrelay.test')
 await page.waitForSelector('canvas').catch(async e=>{console.error(await page.locator('#message').textContent());throw e})
 const checkBackground=async()=>{
   const colors=await page.evaluate(()=>['html','body','#stage','#hud'].map(
     selector=>getComputedStyle(document.querySelector(selector)).backgroundColor))
   assert.deepEqual(colors,[...Array(3).fill('rgb(0, 0, 0)'),'rgba(0, 0, 0, 0)'])
   assert.ok(await page.evaluate(()=>document.querySelector('#stage').clientHeight===innerHeight &&
     getComputedStyle(document.querySelector('#toggleHud')).backdropFilter.includes('blur')))
   assert.ok(await page.evaluate(()=>document.elementFromPoint(100,30).id==='stage'))
 }
 const openPanel=async()=>{
   await page.mouse.move(110,4)
   await page.click('#toggleHud')
   await page.waitForSelector('#details',{state:'visible'})
 }
 const expectDismissed=async()=>{
   assert.equal(await page.getAttribute('#toggleHud','aria-expanded'),'false')
   assert.ok(await page.locator('#details').isHidden())
   assert.ok(await page.locator('#hud').evaluate(el=>!el.classList.contains('shown')))
   await page.waitForFunction(()=>getComputedStyle(document.getElementById('hud')).opacity==='0')
   assert.equal(await page.locator('#stop').evaluate(el=>getComputedStyle(el).pointerEvents),'none')
 }
 const checkCorner=async(size)=>{
   assert.deepEqual(await page.locator('#indicator').evaluate(el=>{
     const b=el.getBoundingClientRect(),dot=getComputedStyle(el,'::after')
     return [innerWidth-b.right,b.top,b.width,b.height,dot.top,dot.right,
       b.left>=document.getElementById('stop').getBoundingClientRect().right]
   }),[0,0,size,size,'6px','6px',true])
 }
 await checkBackground()
 await checkCorner(18)
 await page.mouse.move(110,4)
 await page.click('#toggleHud')
 await checkBackground()
 assert.equal(await page.locator('#tint,#tintValue,.tint').count(),0)
 assert.deepEqual(await page.evaluate(()=>{
   const css=getComputedStyle(document.documentElement)
   return ['--glass-opacity','--glass-blur'].map(k=>css.getPropertyValue(k).trim())
 }),['.16','14px'])
 for (const id of ['#reconnect','#resetTraffic','#join button','#createWindow']) {
   const b=page.locator(id)
   assert.equal(await b.textContent(),'')
   assert.ok(await b.getAttribute('aria-label'))
   assert.equal(await b.locator('svg').count(),1)
 }
 await page.mouse.move(110,4)
 await page.click('#toggleHud')
 await page.mouse.move(750,500)
 await page.waitForFunction(()=>getComputedStyle(document.getElementById('hud')).opacity==='0')
 assert.equal(await page.getAttribute('#indicator','data-mode'),'live')
 assert.equal(await page.locator('#control,#full,#summary,#previous,#next').count(),0)
 await page.mouse.move(110,4)
 await page.click('#toggleHud')
 await page.click('#scale')
 assert.equal(await page.getAttribute('#choices [aria-selected=true]','value'),'fit')
 await page.keyboard.press('ArrowDown')
 await page.keyboard.press('Escape')
 assert.equal(await page.locator('#scale').evaluate(b=>b.value),'fit')
 assert.equal(await page.evaluate(()=>document.activeElement.id),'scale')
 await page.click('#scale')
 await page.mouse.click(450,460)
 assert.ok(await page.locator('#picker').isHidden())
 assert.ok(await page.locator('#details').isVisible())
 assert.equal(await page.evaluate(()=>window.events.filter(e=>e.op==='click'||e.op==='key').length),0)
 await page.mouse.move(110,4)
 await page.click('#toggleHud')
 assert.deepEqual(await page.locator('#tools button').allInnerTexts(),['',''])
 assert.equal(await page.locator('#tools button svg').count(),2)
 assert.equal(await page.getAttribute('#stop','aria-label'),'断开连接')
 await page.evaluate(()=>window.dispatchEvent(new Event('blur')))
 assert.equal(await page.innerText('#state'),'控制中')
 await page.evaluate(()=>window.dispatchEvent(new Event('focus')))
 assert.equal(await page.evaluate(()=>document.activeElement.id),'ime')
 await openPanel()
 await page.mouse.move(450,460)
 await page.waitForTimeout(530)
 assert.ok(await page.locator('#details').isVisible(),'Hover must not dismiss the panel')
 await page.mouse.wheel(0,120)
 await page.waitForFunction(()=>window.events.some(e=>e.op==='scroll'))
 await expectDismissed()
 assert.equal(await page.evaluate(()=>window.events.filter(e=>e.op==='scroll').length),1)
 await openPanel()
 await page.click('canvas')
 await expectDismissed()
 await openPanel()
 const cdp=await page.context().newCDPSession(page)
 const compose=text=>cdp.send('Input.imeSetComposition',{text,selectionStart:text.length,selectionEnd:text.length})
 for(let i=0;i<2;i++){await compose('z');await compose('zhongwen');await cdp.send('Input.insertText',{text:'中文'})}
 await expectDismissed()
 await compose('cancel');await compose('')
 await page.keyboard.press('a')
 await openPanel()
 for (const key of ['Shift+Enter','Control+a','Control+z','Control+y','Meta+Shift+z','Enter']) await page.keyboard.press(key)
 await expectDismissed()
 const pass=await page.locator('#ime').evaluate(el=>['c','v'].every(key=>
        el.dispatchEvent(new KeyboardEvent('keydown',{key,ctrlKey:true,cancelable:true}))))
 assert(pass)
 await openPanel()
 await page.mouse.move(450,460);await page.mouse.down()
 assert.ok(await page.locator('#details').isHidden())
 await page.mouse.move(710,461,{steps:6});await page.waitForTimeout(100);await page.mouse.up()
 await expectDismissed()
 await openPanel()
 await page.mouse.click(430,380,{button:'right'})
 await expectDismissed()
 await page.evaluate(()=>window.fakeMenu({menu:55,x:.8,y:.95,items:[{title:"复制",enabled:true},{title:"灰显",enabled:false}]}))
 assert.equal(await page.locator('#remoteMenu button:disabled').count(),1)
 await page.locator('#remoteMenu button:enabled').click()
 const list=await page.evaluate(()=>window.events)
 assert.deepEqual(list.filter(e=>e.key||e.text).map(e=>e.text||e.key),['中文','中文','a','ShiftEnter','SelectAll','Undo','Redo','Redo','Enter'])
 assert.equal(list.filter(e=>e.op==='click').length,1)
 assert.equal(list.filter(e=>e.op==='rightClick').length,1)
 assert.equal(list.filter(e=>e.op==='menu'&&e.index===0&&e.menu===55).length,1)
 assert.ok(['start','extend','end'].every(p=>list.some(e=>e.phase===p)))
 await page.mouse.move(110,4)
 await page.click('#toggleHud')
 await page.uncheck('#autoRetry')
 await page.evaluate(()=>window.fakeSocket.onclose({}))
 await page.waitForTimeout(900)
 assert.equal(await page.innerText('#state'),'未连接')
 assert.equal(await page.getAttribute('#stop','aria-label'),'重新连接')
 await page.click('#stop')
 await page.waitForSelector('canvas')
 await page.mouse.move(110,4)
 await page.click('#toggleHud')
 assert.equal(await page.isChecked('#autoRetry'),false)
 await page.check('#autoRetry')
 await page.evaluate(()=>window.fakeSocket.onclose({}))
 assert.equal(await page.getAttribute('#stop','aria-label'),'取消重连')
 await page.waitForSelector('canvas')
 assert.equal(await page.innerText('#state'),'控制中')
 await page.mouse.move(110,4)
 await page.click('#toggleHud')
 await page.click('#reconnect')
 await page.waitForSelector('canvas')
 assert.equal(await page.innerText('#state'),'控制中')
 await page.click('canvas')
 assert.equal(await page.evaluate(()=>window.events.filter(e=>e.op==='click').length),2)
 // Without a panel, a key must also dismiss the bar while the pointer
 // stays in the reveal strip. A new entry should still reveal it.
 await page.mouse.move(110,4)
 await page.keyboard.press('ArrowLeft')
 await page.mouse.move(120,5)
 await expectDismissed()
 await page.mouse.move(220,100)
 await page.mouse.move(110,4)
 await page.waitForFunction(()=>document.querySelector('#hud').classList.contains('shown'))
 await page.mouse.move(450,460)
 await page.mouse.wheel(0,90)
 await page.waitForFunction(()=>window.events.filter(e=>e.op==='scroll').length===2)
 await expectDismissed()
 await page.setViewportSize({width:390,height:844})
 await cdp.send('Emulation.setTouchEmulationEnabled',{enabled:true})
 await checkCorner(44)
 const tap=async(x,y)=>{
   await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]})
   await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
 }
 await tap(381,9)
 await page.waitForFunction(()=>document.querySelector('#hud').classList.contains('shown'))
 await checkCorner(44)
 const box=await page.locator('#toggleHud').boundingBox()
 await tap(box.x+22,box.y+22)
 await page.waitForSelector('#details',{state:'visible'})
 await tap(100,537)
 await page.waitForFunction(()=>window.events.filter(e=>e.op==='click').length===3)
 await expectDismissed()
 assert.equal(await page.evaluate(()=>window.events.filter(e=>e.op==='click').length),3)
 console.log(channel,'remote input dismisses overlays on mouse, scroll, touch, selection, IME and keys')
 console.log(channel,'automatic and manual reconnection OK')
 console.log(channel,'embedded UI, Chinese composition and cancel, Shift+Enter, Ctrl+A/Z/Y, paste key pass-through, click, selection, right click and native menu dispatch OK')
 // Isolate the browser's clipboard from the user's general pasteboard.
 await page.goto('https://tabrelay.test')
 await page.waitForSelector('canvas')
 await page.evaluate(()=>{
   window.saved=[]
   window.readCount=0
   Object.defineProperty(navigator,'clipboard',{value:{
     async read(){ window.readCount++;return [new ClipboardItem({'text/plain':new Blob(['菜单粘贴'],{type:'text/plain'})})] },
     async writeText(text){window.saved.push(text)},
     async write(items){window.saved.push((await items[0].getType('image/png')).type)}
   }})
   window.clipReply=(id,kind,payload=[])=>{
     const data=new Uint8Array(6+payload.length)
     data[0]=5
     new DataView(data.buffer).setUint32(1,id)
     data[5]=kind
     data.set(payload,6)
     window.fakeSocket.onmessage({data:data.buffer})
   }
   window.dispatchEvent(new Event('blur'))
   window.dispatchEvent(new Event('focus'))
   const dt=new DataTransfer()
   dt.setData('text/plain','新内容🌿\n第二行')
   document.getElementById('ime').dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:dt}))
 })
 const pasted=await page.evaluate(()=>window.events.find(e=>e.op==='paste'))
 assert.equal(Buffer.from(pasted.text,'base64').toString(),'新内容🌿\n第二行')
 assert.equal(await page.evaluate(()=>window.readCount),0)
 await page.evaluate(id=>window.clipReply(id,3),pasted.clip)
 await page.keyboard.press('Control+c')
 await page.waitForFunction(()=>window.events.some(e=>e.op==='copy'))
 await page.evaluate(()=>{
   const request=window.events.find(e=>e.op==='copy')
   const c=document.createElement('canvas')
   c.width=c.height=2
   window.clipReply(request.clip,1,Uint8Array.from(atob(c.toDataURL().split(',')[1]),ch=>ch.charCodeAt(0)))
 })
 await page.waitForFunction(()=>window.saved[0]==='image/png')
 await page.evaluate(()=>window.fakeMenu({menu:81,x:.4,y:.3,items:[{title:'粘贴',enabled:true}]}))
 await page.locator('#remoteMenu button').click()
 await page.waitForFunction(()=>window.events.filter(e=>e.op==='paste').length===2)
 const menuPaste=await page.evaluate(()=>window.events.findLast(e=>e.op==='paste'))
 assert.equal(Buffer.from(menuPaste.text,'base64').toString(),'菜单粘贴')
 assert.equal(await page.evaluate(()=>window.readCount),1)
 assert.ok(await page.evaluate(()=>window.events.some(e=>e.op==='menu' && e.menu===81 && e.index===-1)))
 console.log(channel,'no read on refocus, explicit text and image clipboard, native menu paste OK')
 await page.evaluate(id=>window.clipReply(id,3),menuPaste.clip)
 await page.evaluate(()=>{
   window.sendFile=(size,name)=>{
     const dt=new DataTransfer()
     dt.items.add(new File([new Uint8Array(size).fill(0x52)],name,{type:'application/octet-stream'}))
     document.getElementById('ime').dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:dt}))
   }
   const setting=document.querySelector('#fileLimit')
   setting.value=1
   setting.dispatchEvent(new Event('change'))
   window.sendFile(1048577,'too-large.bin')
 })
 assert.match(await page.locator('#clipNotice').innerText(),/1 MB/)
 assert.equal(await page.evaluate(()=>window.events.filter(e=>e.op==='paste').length),2)
 await page.evaluate(()=>window.sendFile(1048576,'中文 🌿.bin'))
 await page.waitForFunction(()=>window.events.filter(e=>e.key==='file').length===4)
 const complete=await page.evaluate(()=>{
   const chunks=()=>window.events.filter(e=>e.key==='file')
   const id=chunks()[0].clip
   let iterations=0
   window.dispatchEvent(new Event('blur'))
   while (chunks().length<29 && ++iterations<=10) window.clipReply(id,5)
   window.clipReply(id,3)
   window.dispatchEvent(new Event('focus'))
   return chunks().map(p=>[p.offset,p.total,p.filename,atob(p.text).length,p.limit])
 })
 assert.equal(complete.length,29)
 assert.ok(complete.every(([o,t,n,l,limit],i)=>o===36864*i && t===1048576 && n==='中文 🌿.bin' && l===Math.min(36864,1048576-o) && limit===1048576))
 await page.keyboard.press('Control+c')
 await page.waitForFunction(()=>window.events.filter(e=>e.op==='copy').length===2)
 await page.evaluate(()=>{
   const id=window.events.findLast(e=>e.op==='copy').clip
   const name=new TextEncoder().encode('返回.txt')
   window.clipReply(id,7,[0,0,0,name.length,...name,1,2,3])
 })
 const saved=page.waitForEvent('download')
 await page.click('#clipNotice')
 const download=await saved
 assert.equal(download.suggestedFilename(),'返回.txt')
 assert.deepEqual(fs.readFileSync(await download.path()),Buffer.from([1,2,3]))
 console.log(channel,'file size limit, background upload, Unicode basename and file download OK')
 // Attaching inside a naming sheet must use its parent's points even
 // without an earlier editor frame. Keep the input mapping on the sheet.
 await page.setViewportSize({width:1280,height:800})
 await page.goto('https://tabrelay.test/?sheet')
 const live=page.locator('#surface canvas')
 await live.waitFor()
 const box2=await live.boundingBox()
 assert.equal(box2.width,256)
 assert.equal(box2.height,126)
 assert.equal(box2.x,512)
 await page.mouse.click(640,400)
 await page.waitForFunction(()=>window.events.some(e=>e.op==='click'))
 const click2=await page.evaluate(()=>window.events.find(e=>e.op==='click'))
 assert.ok(Math.abs(click2.x-.5)<.01 && Math.abs(click2.y-.5)<.01)
 await page.evaluate(()=>{
   const sheet={key:'a'.repeat(36),title:'Test',width:800,height:500,panel:'d'.repeat(36),parentWidth:1600,parentHeight:1000}
   window.fakeSocket.onmessage({data:JSON.stringify({op:'windows',windows:[sheet]})})
 })
 assert.ok(await page.locator('canvas.still').isVisible())
 assert.ok(await page.locator('#notice').isHidden())
 assert.ok(await page.locator('#ime').isDisabled())
 await page.evaluate(()=>document.querySelector('#stop').click())
 assert.equal(await page.locator('canvas.still').count(),0)
 console.log(channel,'attach to sheet, parent scale, hit testing, handoff and disconnect OK')
 }finally{await browser.close()}
}
test('chrome').then(()=>test('msedge')).catch(e=>{console.error(e.stack);process.exitCode=1})
