// No screenshots, traces, keystrokes or pointer events reach the shared window.
const {chromium} = require(process.env.VIDEO_PLAYWRIGHT || 'playwright')
const {spawn} = require('child_process')
const {createInterface} = require('readline')
const {once} = require('events')
const assert = require('assert/strict')
const fs = require('fs')
const path = require('path')
async function smoke(channel) {
 const home = fs.mkdtempSync(path.join(process.env.QA_ROOT,'smoke-'))
 const folder = path.join(home,'Library/Application Support/WindowRelay')
 assert.equal(fs.existsSync(folder),false)
 const child=spawn(path.resolve(process.argv[2]),['--local-only'],{
   env:{...process.env,HOME:home,CODEX_HOME:process.env.CODEX_HOME || path.join(process.env.HOME,'.codex')},
   stdio:['pipe','pipe','ignore']})
 const done=once(child,'exit')
 const lines=createInterface({input:child.stdout})
 let current={},browser,page
 lines.on('line',line=>{current=JSON.parse(line);if(current.error)console.error('Mac:',current.error)})
 try{
  await Promise.race([once(lines,'line'),done])
  assert.ok(current.url?.startsWith('https://127.0.0.1:') && current.code?.length===12)
  assert.equal(fs.statSync(folder).mode & 0o777,0o700)
  assert.deepEqual(fs.readdirSync(folder),['server.pem'])
  const url=current.url
  browser=await chromium.launch({channel,headless:true})
  const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:1268,height:1100}})
  page=await context.newPage()
  page.setDefaultTimeout(14000)
  await page.addInitScript(()=>{
    // Exercise the pre-rename preference keys in this fresh browser profile.
    if (!localStorage.getItem('windowrelay.traffic')) {
      localStorage.setItem('windowrelay.traffic', JSON.stringify({down:1e9,up:2e9}))
    }
    const send=WebSocket.prototype.send
    WebSocket.prototype.send=function(str){
      if(!['ack','ping'].includes(JSON.parse(str).op))throw Error('unexpected input')
      window.testSocket=this
      send.call(this,str)
    }
  })
  await page.goto(url)
  assert.equal(await page.title(),'TabRelay · Codex 网页远控')
  const manifest=await page.evaluate(async()=> (await fetch('/app.webmanifest')).json())
  assert.equal(manifest.short_name,'TabRelay')
  assert.equal(manifest.name,await page.title())
  await page.waitForSelector('#code')
  await page.locator('#code').fill('000000000000')
  await page.locator('#join button').click()
  await page.waitForFunction(()=>document.querySelector('#message').textContent.includes('无效'))
  await page.locator('#code').fill(current.code)
  await page.locator('#join button').click()
  const ready=async codec=>{
    await page.waitForFunction(c=>document.querySelector('#state').textContent==='控制中' &&
      document.querySelector('#codec').value===c && document.querySelector('#rtt').textContent!=='—',codec)
    return page.evaluate(()=>{
      const canvas=document.querySelector('canvas'), stage=document.querySelector('#stage').getBoundingClientRect()
      const box=canvas.getBoundingClientRect()
      if(box.left<stage.left-1 || box.right>stage.right+1 || box.bottom>stage.bottom+1 || box.top<stage.top-1)throw Error("crop")
      return [canvas.width,canvas.height,box.width,box.height]
    })
  }
  const res=await ready('h264')
  await page.evaluate(()=>window.testSocket.close())
  await page.waitForSelector('#notice')
  assert.deepEqual(await ready('h264'),res)
  assert.ok(res[0]>100&&res[1]>100)
  await page.mouse.move(110,4)
  await page.locator('#toggleHud').click()
  assert.deepEqual(await ready('h264'),res)
  await page.click('#codec')
  await page.click('#choices [value=h265]')
  assert.deepEqual(await ready('h265'),res)
  await page.reload()
  assert.deepEqual(await ready('h265'),res)
  await page.waitForFunction(()=>{
    const saved=JSON.parse(localStorage.getItem('windowrelay.traffic'))
    return saved?.down>1e9 && saved.up>2e9
  })
  await page.mouse.move(110,4)
  await page.locator('#stop').click()
  await page.waitForTimeout(1200)
  assert.equal(await page.locator('#state').textContent(),'未连接')
  await context.clearCookies()
  await page.reload()
  await ready('h265')
  child.stdin.write('revoke\n')
  await page.waitForSelector('#notice')
  await page.reload()
  await page.waitForSelector('#code')
  assert.ok(current.code?.length===12 && !current.paired)
  console.log(channel,'pair, H264 & H265, fit, HUD, refresh, traffic, session renewal and revoke OK',res.slice(0,2))
 }catch(e){
   if(page)console.log('state:',await page.evaluate(()=>['state','message','streamSize','codec'].map(k=>{
     let n=document.getElementById(k);return n?.value??n?.textContent})).catch(()=>null))
   console.error(e.name,e.message.slice(0,85))
   process.exitCode=1
 }finally{
   if(browser)await browser.close()
   child.stdin.end('stop\n')
   const [code]=await done
   console.log('exit',code)
   if(code!==0)process.exitCode=1
   fs.rmSync(home,{recursive:true,force:true})
 }
}
smoke(process.argv[3]||'chrome')
