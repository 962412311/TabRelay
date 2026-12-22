const { chromium } =require(process.env.VIDEO_PLAYWRIGHT || 'playwright')
const fs=require('node:fs')
const assert=require('assert/strict')
// No network or real window is used. Only assets present byte-for-byte in Relay are exercised.
const {execFileSync}=require('node:child_process')
const script=execFileSync(process.env.ESBUILD || 'esbuild',[
 'backend/ui/video.js','--minify','--legal-comments=none','--target=chrome110'
])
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
   window.events=[]
   window.WebSocket=class {
     static OPEN=1
     readyState=1
     bufferedAmount=0
     constructor(){
       window.fakeMenu=obj=>this.onmessage({data:new Uint8Array([3,...new TextEncoder().encode(JSON.stringify(obj))]).buffer})
       setTimeout(()=>{
         this.onopen()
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
   assert.deepEqual(colors,Array(4).fill('rgb(0, 0, 0)'))
 }
 await checkBackground()
 await page.click('#toggleHud')
 await checkBackground()
 await page.click('#toggleHud')
 await page.click('canvas')
 const cdp=await page.context().newCDPSession(page)
 const compose=text=>cdp.send('Input.imeSetComposition',{text,selectionStart:text.length,selectionEnd:text.length})
 for(let i=0;i<2;i++){await compose('z');await compose('zhongwen');await cdp.send('Input.insertText',{text:'中文'})}
 await compose('cancel');await compose('')
 await page.keyboard.press('a')
 for (const key of ['Shift+Enter','Control+a','Control+z','Control+y','Meta+Shift+z','Enter']) await page.keyboard.press(key)
 const pass=await page.locator('#ime').evaluate(el=>['c','v'].every(key=>
        el.dispatchEvent(new KeyboardEvent('keydown',{key,ctrlKey:true,cancelable:true}))))
 assert(pass)
 await page.mouse.move(450,460);await page.mouse.down();await page.mouse.move(710,461,{steps:6});await page.waitForTimeout(100);await page.mouse.up()
 await page.mouse.click(430,380,{button:'right'})
 await page.evaluate(()=>window.fakeMenu({menu:55,x:.8,y:.95,items:[{title:"复制",enabled:true},{title:"灰显",enabled:false}]}))
 assert.equal(await page.locator('#remoteMenu button:disabled').count(),1)
 await page.locator('#remoteMenu button:enabled').click()
 const list=await page.evaluate(()=>window.events)
 assert.deepEqual(list.filter(e=>e.key||e.text).map(e=>e.text||e.key),['中文','中文','a','ShiftEnter','SelectAll','Undo','Redo','Redo','Enter'])
 assert.equal(list.filter(e=>e.op==='click').length,1)
 assert.equal(list.filter(e=>e.op==='rightClick').length,1)
 assert.equal(list.filter(e=>e.op==='menu'&&e.index===0&&e.menu===55).length,1)
 assert.ok(['start','extend','end'].every(p=>list.some(e=>e.phase===p)))
 console.log(channel,'embedded UI, Chinese composition and cancel, Shift+Enter, Ctrl+A/Z/Y, copy/paste key pass-through, click, selection, right click and native menu dispatch OK')
 }finally{await browser.close()}
}
test('chrome').then(()=>test('msedge')).catch(e=>{console.error(e.message);process.exitCode=1})
