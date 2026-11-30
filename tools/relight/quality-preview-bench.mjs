/** Real CPU worker preview, protected highlight ablations, continuous light trajectory and readback. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const out = path.join(root, '.tmp/relight-quality-preview-2026-11-30')
const manifest = JSON.parse(await readFile(path.join(out,'manifest.json'),'utf8'))
const sourceFiles = ['tools/relight/source-light-preview.mjs','tools/relight/quality-preview.worker.mjs']
const hash = data => createHash('sha256').update(data).digest('hex')
const sources = await Promise.all(sourceFiles.map(async file => ({ file, sha256: hash(await readFile(path.join(root,file))) })))
for (const fixture of manifest.fixtures) for (const file of Object.values(fixture.files)) assert.equal(hash(await readFile(path.join(out,file.file))),file.sha256)
await mkdir(path.join(out,'renders'),{ recursive: true })
const server = createServer((req,res) => {
  const url = new URL(req.url,'http://127.0.0.1')
  if (url.pathname === '/') { res.setHeader('Content-Type','text/html');res.end('<!doctype html><title>Actual relighting CPU worker probe</title><canvas id="preview"></canvas>'); return }
  const base = url.pathname.startsWith('/out/') ? out : root
  const relative = decodeURIComponent(url.pathname.replace(/^\/(?:root|out)\//,''))
  const file = path.resolve(base,relative)
  if (!file.startsWith(base+path.sep)||!existsSync(file)) { res.writeHead(404);res.end();return }
  res.setHeader('Content-Type',/\.m?js$/.test(file)?'text/javascript':'application/octet-stream')
  createReadStream(file).pipe(res)
})
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
const { chromium } = createRequire(path.join(root,'tools/promo/package.json'))('playwright-core')
const report = { sources,manifest,real: [],errors: [],scope:'Actual cached-geometry CPU worker preparation and lighting updates. No model inference in worker. Input/output transfers included in roundtrip; export PNG encoding measured separately.' }
let browser
try {
  browser = await chromium.launch({ executablePath:['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync),headless:true })
  report.browser=browser.version()
  const page=await browser.newPage()
  page.on('pageerror',error => report.errors.push(error.message))
  await page.goto(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(() => {
    const worker=new Worker('/root/tools/relight/quality-preview.worker.mjs',{type:'module'})
    const pending=new Map();let id=0
    worker.onmessage=({data}) => { const p=pending.get(data.id);if(p){pending.delete(data.id);data.ok?p.resolve(data):p.reject(new Error(data.error))} }
    const call=(op,body={},transfer=[]) => new Promise((resolve,reject) => { const next=++id;pending.set(next,{resolve,reject});worker.postMessage({id:next,op,...body},transfer) })
    const encode=image => {const c=document.createElement('canvas');c.width=image.width;c.height=image.height;c.getContext('2d').putImageData(new ImageData(image.data,image.width,image.height),0,0);return c.toDataURL('image/png')}
    window.probe={call,encode,worker}
  })
  for(const fixture of manifest.fixtures){
    const result=await page.evaluate(async fixture => {
      const {call,encode}=window.probe
      const buffers=await Promise.all(['rgba','normals','albedo','depth'].map(async key => (await fetch(`/out/${fixture.files[key].file}`)).arrayBuffer()))
      const source=new Uint8ClampedArray(buffers[0].slice(0))
      const asset={width:fixture.width,height:fixture.height,rgba:new Uint8ClampedArray(buffers[0]),normals:new Float32Array(buffers[1]),albedo:new Float32Array(buffers[2]),depth:new Float32Array(buffers[3])}
      const prepStart=performance.now(),prepared=await call('prepare',{asset},buffers),prepRoundtripMs=performance.now()-prepStart
      const images={source:encode({width:fixture.width,height:fixture.height,data:source})},rows=[]
      const variants=[
        {name:'unprotected',highlightProtection:false,confidenceProtection:false},
        {name:'highlight-only',highlightProtection:true,confidenceProtection:false},
        {name:'protected',highlightProtection:true,confidenceProtection:true},
        {name:'no-source-compensation',highlightProtection:true,confidenceProtection:true,compensateSource:false},
      ]
      for(const exposure of [0,1])for(const direction of [{name:'right',x:.7},{name:'left',x:-.7}])for(const variant of variants){
        const {name,...options}=variant,t=performance.now()
        const response=await call('render',{options:{...options,lightX:direction.x,exposure,amount:.9,maxStops:1.5}})
        const roundtripMs=performance.now()-t,image=response.image
        let alphaChanges=0,newClipped=0,stopSquare=0,stopCount=0
        for(let i=0;i<source.length;i+=4){
          if(source[i+3]!==image.data[i+3])alphaChanges++
          if(Math.max(source[i],source[i+1],source[i+2])<254&&Math.max(image.data[i],image.data[i+1],image.data[i+2])===255)newClipped++
          const lum=p=>.2126*(p[i]/255)**2.2+.7152*(p[i+1]/255)**2.2+.0722*(p[i+2]/255)**2.2
          const before=lum(source)
          if(before>.03&&before<.75){const stops=Math.log2((lum(image.data)+1e-5)/(before+1e-5));stopSquare+=stops*stops;stopCount++}
        }
        const key=`${direction.name}-${name}-ev${exposure}`,encodeStart=performance.now()
        images[key]=encode(image)
        rows.push({name,direction:direction.name,exposure,computeMs:response.computeMs,roundtripMs,encodeMs:performance.now()-encodeStart,alphaChanges,newSaturatedFraction:newClipped/(fixture.width*fixture.height),sourceChangeStopsRms:Math.sqrt(stopSquare/Math.max(1,stopCount)),...image.stats})
      }
      // Small regular position increments: measure actual gain changes independent of source texture.
      let previous=null;const trajectory=[],times=[],frameGaps=[];let live=true,last=performance.now()
      const tick=() => {const now=performance.now();frameGaps.push(now-last);last=now;if(live)requestAnimationFrame(tick)}
      requestAnimationFrame(tick)
      for(let i=0;i<=24;i++){
        const t=performance.now(),response=await call('render',{options:{lightX:-.8+i/24*1.6,exposure:.4,amount:.9,maxStops:1.5}})
        const roundtripMs=performance.now()-t;times.push(roundtripMs)
        const pixels=response.image.data
        const canvas=document.querySelector('#preview');canvas.width=fixture.width;canvas.height=fixture.height
        canvas.getContext('2d').putImageData(new ImageData(pixels,fixture.width,fixture.height),0,0)
        if(previous){let delta=0,maxDelta=0;for(let j=0;j<pixels.length;j+=4){if(source[j+3]===0)continue;const d=Math.abs(pixels[j]-previous[j]);delta+=d;maxDelta=Math.max(maxDelta,d)}trajectory.push({index:i,meanRedByteDelta:delta/(fixture.width*fixture.height),maxRedByteDelta:maxDelta})}
        previous=new Uint8ClampedArray(pixels)
        await new Promise(resolve=>requestAnimationFrame(resolve))
      }
      live=false
      // Exercise the exact research queue with this actual renderer; suppress
      // obsolete results while the browser controls continue producing input.
      const {createLatestPreviewQueue}=await import('/root/tools/relight/latest-preview-queue.mjs')
      const queueStarted=[],queuePublished=[]
      let active=0,maxActive=0,resolveLatest
      const finalVisible=new Promise(resolve=>{resolveLatest=resolve})
      const queue=createLatestPreviewQueue({
        async render(value,context){
          active++;maxActive=Math.max(maxActive,active);queueStarted.push({value,context,at:performance.now()})
          try{return await call('render',{options:{lightX:-.8+value/29*1.6,exposure:.4}})}finally{active--}
        },
        publish(response,request){
          const image=response.image,canvas=document.querySelector('#preview')
          canvas.getContext('2d').putImageData(new ImageData(image.data,image.width,image.height),0,0)
          queuePublished.push({value:request.value,context:request.context,at:performance.now(),computeMs:response.computeMs})
          if(request.value===29)resolveLatest()
        },
      })
      let finalInputAt=0
      for(let i=0;i<30;i++){queue.request(i,fixture.name);finalInputAt=performance.now();await new Promise(resolve=>setTimeout(resolve,20))}
      queue.flush()
      await Promise.race([finalVisible,new Promise((_,reject)=>setTimeout(()=>reject(new Error('Actual render queue did not publish final state')),7000))])
      queue.dispose()
      const sorted=times.slice(3).sort((a,b)=>a-b),gaps=frameGaps.slice(3).sort((a,b)=>a-b)
      await call('release')
      return {name:fixture.name,prepared:prepared.prepared,prepareComputeMs:prepared.computeMs,prepareRoundtripMs:prepRoundtripMs,rows,trajectory,queue:{inputs:30,started:queueStarted,published:queuePublished,maxActive,finalInputToVisibleMs:queuePublished.at(-1).at-finalInputAt},timing:{samples:sorted.length,roundtripMedianMs:sorted[Math.floor(sorted.length/2)],roundtripP95Ms:sorted[Math.ceil(sorted.length*.95)-1],rAFIntervalP95Ms:gaps[Math.ceil(gaps.length*.95)-1]},images}
    },fixture)
    assert.ok(result.rows.every(row=>row.alphaChanges===0))
    assert.ok(result.rows.filter(row=>row.name!=='unprotected').every(row=>row.clippedPixels===0))
    assert.equal(result.queue.maxActive,1)
    assert.ok(result.queue.started.length<=3)
    assert.equal(result.queue.published.at(-1).value,29)
    for(const [name,data]of Object.entries(result.images))await writeFile(path.join(out,'renders',`${fixture.name}-${name}.png`),Buffer.from(data.split(',')[1],'base64'))
    delete result.images;report.real.push(result)
    console.log(JSON.stringify({name:result.name,prepareMs:result.prepareRoundtripMs,...result.timing,unprotectedClips:result.rows.filter(r=>r.name==='unprotected').map(r=>r.clippedPixels),protectedClips:result.rows.filter(r=>r.name==='protected').map(r=>r.clippedPixels)}))
    await writeFile(path.join(out,'report.json'),JSON.stringify(report,null,2))
  }
  assert.deepEqual(report.errors,[])
  for(const file of sources)assert.equal(hash(await readFile(path.join(root,file.file))),file.sha256,'Concurrent edit invalidated experiment')
}catch(error){report.errors.push(String(error.stack||error));process.exitCode=1}
finally{await writeFile(path.join(out,'report.json'),JSON.stringify(report,null,2));await browser?.close();await new Promise(resolve=>server.close(resolve))}
