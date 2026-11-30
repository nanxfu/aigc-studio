/** Independent analytic mixed-pixel targets plus actual portrait/diorama matte ablation. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareLayerGains, relightMixedBoundary } from './mixed-boundary-relight.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const out = path.join(root, '.tmp/relight-mixed-boundaries-2026-11-30')
await mkdir(path.join(out, 'renders'), { recursive: true })
const report = { synthetic: [], real: [], scope: 'Analytic targets isolate mixed-pixel shading. Real masks/F/B are estimated; no real target truth. Layer colors retain source lighting and cannot erase baked rim light or hard shadows.' }
const bytes = values => Uint8ClampedArray.from(values, v => Math.round(Math.max(0,Math.min(1,v)) ** (1/2.2)*255))
const emit = async (name,image) => { const file=`renders/${name}.rgba`; await writeFile(path.join(out,file),image.data);return {file,width:image.width,height:image.height} }
const error = (pred,target,alpha) => {
  let sum=0,n=0,maximum=0,fgSum=0,fgN=0
  for(let i=0;i<alpha.length;i++)for(let c=0;c<3;c++){
    const delta=Math.abs((pred[i*4+c]/255)**2.2-target[i*3+c])
    if(alpha[i]>.02&&alpha[i]<.98){sum+=delta;n++;maximum=Math.max(maximum,delta)}
    if(alpha[i]>.98){fgSum+=delta;fgN++}
  }
  return {mixedLinearMae:sum/Math.max(n,1),mixedLinearMax:maximum,mixedChannels:n,opaqueForegroundLinearMae:fgSum/Math.max(fgN,1)}
}
for(const scene of ['soft-disc','strands','fence','low-contrast','baked-rim','hard-shadow']){
  const width=256,height=160,n=width*height,alpha=new Float32Array(n),f=new Float32Array(n*3),b=new Float32Array(n*3),target=new Float32Array(n*3),source=new Uint8ClampedArray(n*4),direct=new Uint8ClampedArray(n*4)
  const fgGain=.8,bgGain=.35
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    const i=y*width+x,j=i*3,p=i*4,u=(x+.5)/width,v=(y+.5)/height
    let distance=Math.hypot((u-.5)/.25,(v-.52)/.36)
    let a=Math.max(0,Math.min(1,(1.02-distance)*15))
    if(scene==='strands')a=Math.max(a,Math.exp(-(((v-(.25+.05*Math.sin(u*30)))/.007)**2))*(u>.14&&u<.85?1:0))
    if(scene==='fence')a=Math.max(0,Math.min(1,(.08-Math.abs(((u*9)%1)-.5))*90))*(v>.15&&v<.85?1:0)
    alpha[i]=a
    const base=scene==='low-contrast'?[.48,.50,.53]:[.18+.06*u,.10+.03*v,.045]
    const background=[.68+.05*v,.76,.85-.05*u]
    const oldRim=scene==='baked-rim'?.32*Math.exp(-(((distance-.9)/.08)**2)):0
    const oldShadow=scene==='hard-shadow'&&(u>.45&&u<.6)?.22:1
    for(let c=0;c<3;c++){
      f[j+c]=base[c]*oldShadow+oldRim;b[j+c]=background[c]
      const src=a*f[j+c]+(1-a)*b[j+c]
      source[p+c]=bytes([src])[0]
      direct[p+c]=bytes([src*(a*fgGain+(1-a)*bgGain)])[0]
      target[j+c]=a*base[c]*fgGain+(1-a)*background[c]*bgGain
    }
    source[p+3]=direct[p+3]=255
  }
  const sourceImage={width,height,data:source},directImage={width,height,data:direct}
  const gains=prepareLayerGains({width,height,source,relit:direct,alpha})
  const oracleGains={foreground:new Float32Array(n).fill(fgGain),background:new Float32Array(n).fill(bgGain),direct:gains.direct}
  const corrected=relightMixedBoundary({width,height,source,direct,alpha,foreground:f,background:b,gains})
  const oracle=relightMixedBoundary({width,height,source,direct,alpha,foreground:f,background:b,gains:oracleGains})
  const stats={direct:error(direct,target,alpha),extended:error(corrected.data,target,alpha),knownLayerGains:error(oracle.data,target,alpha)}
  if(!['baked-rim','hard-shadow'].includes(scene))assert.ok(stats.extended.mixedLinearMae<stats.direct.mixedLinearMae*.2,`${scene}: mixed-pixel treatment must improve against independent target`)
  const identity=relightMixedBoundary({width,height,source,direct:source,alpha,foreground:f,background:b,gains:{foreground:new Float32Array(n).fill(1),background:new Float32Array(n).fill(1),direct:new Float32Array(n).fill(1)}})
  assert.deepEqual(identity.data,source,'Layer reconstruction residual must preserve unit-gain source')
  for(let i=0;i<n;i++)assert.equal(corrected.data[i*4+3],source[i*4+3])
  const targetRgba=new Uint8ClampedArray(n*4)
  for(let i=0;i<n;i++){for(let c=0;c<3;c++)targetRgba[i*4+c]=bytes([target[i*3+c]])[0];targetRgba[i*4+3]=255}
  report.synthetic.push({name:scene,stats,inputScope:'Analytic source alpha and source-lit F/B supplied as a diagnostic upper bound; layer gains extended from pure source/relit pixels. Real scenes below use estimated alpha/F/B.',source:await emit(`${scene}-source`,sourceImage),direct:await emit(`${scene}-direct`,directImage),corrected:await emit(`${scene}-corrected`,corrected),target:await emit(`${scene}-target`,{width,height,data:targetRgba})})
}
const prepared=JSON.parse(await readFile(path.join(out,'prepared.json'),'utf8'))
assert.deepEqual(prepared.errors,[])
const float=buffer=>new Float32Array(buffer.buffer.slice(buffer.byteOffset,buffer.byteOffset+buffer.byteLength))
for(const fixture of prepared.real){
  const {name,width,height,files}=fixture,n=width*height
  const source=new Uint8ClampedArray(await readFile(path.join(root,'.tmp/relight-quality-preview-2026-11-30',fixture.source.files.rgba.file)))
  const alpha=float(await readFile(path.join(out,files.alpha.file))),foreground=float(await readFile(path.join(out,files.foreground.file))),background=float(await readFile(path.join(out,files.background.file)))
  const rows=[]
  for(const direction of ['left','right']){
    // The prior preview's source bytes match the prepared buffers. Decode PNG in
    // the Python helper to keep this Node experiment dependency-free.
    const directFile=path.join(out,'assets',`${name}-${direction}-direct.rgba`)
    const direct=new Uint8ClampedArray(await readFile(directFile))
    assert.equal(direct.length,n*4)
    const started=performance.now(),gains=prepareLayerGains({width,height,source,relit:direct,alpha})
    const corrected=relightMixedBoundary({width,height,source,direct,alpha,foreground,background,gains})
    const ms=performance.now()-started
    let unchangedPure=0,pure=0,alphaChanges=0
    for(let i=0;i<n;i++){
      if(alpha[i]<=.001||alpha[i]>=.999){pure++;if([0,1,2,3].every(c=>direct[i*4+c]===corrected.data[i*4+c]))unchangedPure++}
      if(corrected.data[i*4+3]!==source[i*4+3])alphaChanges++
    }
    assert.equal(unchangedPure,pure)
    assert.equal(alphaChanges,0)
    rows.push({direction,ms,stats:corrected.stats,purePixels:pure,unchangedPure,alphaChanges,directInputSha256:createHash('sha256').update(direct).digest('hex'),direct:await emit(`${name}-${direction}-direct`,{width,height,data:direct}),corrected:await emit(`${name}-${direction}-corrected`,corrected)})
  }
  report.real.push({name,rows,mattePrepareMs:fixture.modelMs+fixture.alphaMs+fixture.colorMs})
}
report.implementationSha256=createHash('sha256').update(await readFile(path.join(root,'tools/relight/mixed-boundary-relight.mjs'))).digest('hex')
await writeFile(path.join(out,'report.json'),JSON.stringify(report,null,2))
console.log(JSON.stringify({synthetic:report.synthetic.map(s=>({name:s.name,...s.stats})),real:report.real},null,2))
