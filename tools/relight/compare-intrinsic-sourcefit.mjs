/** Hold cached geometry, preview kernel, light and protection fixed; change only albedo source. */
import assert from 'node:assert/strict'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareSourceLightPreview, renderSourceLightPreview } from './source-light-preview.mjs'
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..')
const out=path.join(root,'.tmp/relight-intrinsic-lighting-2026-11-30')
await mkdir(path.join(out,'renders'),{recursive:true})
const suffix=process.argv.includes('--res768')?'-res768':''
const model=JSON.parse(await readFile(path.join(out,`report${suffix}.json`),'utf8'))
const qualityDir=path.join(root,'.tmp/relight-quality-preview-2026-11-30')
const manifest=JSON.parse(await readFile(path.join(qualityDir,'manifest.json'),'utf8'))
const floats=buf=>new Float32Array(buf.buffer.slice(buf.byteOffset,buf.byteOffset+buf.byteLength))
const rows=[]
for(const sample of model.samples){
  const fixture=manifest.fixtures.find(row=>row.name===sample.name),{width,height}=fixture
  const source=new Uint8ClampedArray(await readFile(path.join(qualityDir,fixture.files.rgba.file)))
  const normals=floats(await readFile(path.join(qualityDir,fixture.files.normals.file)))
  const depth=floats(await readFile(path.join(qualityDir,fixture.files.depth.file)))
  for(const albedoKind of ['shadenet','marigold']){
    let albedo=floats(await readFile(albedoKind==='shadenet'?path.join(qualityDir,fixture.files.albedo.file):path.join(out,sample.files.albedo.file)))
    if(albedo.length!==width*height*3){
      const spec=sample.files.albedo,scaled=new Float32Array(width*height*3)
      for(let y=0;y<height;y++)for(let x=0;x<width;x++){
        const sx=Math.max(0,Math.min(spec.width-1,(x+.5)/width*spec.width-.5)),sy=Math.max(0,Math.min(spec.height-1,(y+.5)/height*spec.height-.5))
        const x0=Math.floor(sx),y0=Math.floor(sy),x1=Math.min(spec.width-1,x0+1),y1=Math.min(spec.height-1,y0+1),fx=sx-x0,fy=sy-y0
        for(let c=0;c<3;c++)scaled[(y*width+x)*3+c]=(albedo[(y0*spec.width+x0)*3+c]*(1-fx)+albedo[(y0*spec.width+x1)*3+c]*fx)*(1-fy)+(albedo[(y1*spec.width+x0)*3+c]*(1-fx)+albedo[(y1*spec.width+x1)*3+c]*fx)*fy
      }
      albedo=scaled
    }
    const started=performance.now(),asset=prepareSourceLightPreview({width,height,rgba:source,normals,depth,albedo})
    const prepareMs=performance.now()-started
    for(const direction of ['left','right']){
      const t=performance.now(),rendered=renderSourceLightPreview(asset,{lightX:direction==='left'?-.7:.7,exposure:0,amount:.9,maxStops:1.5})
      const ms=performance.now()-t
      assert.equal(rendered.stats.clippedPixels,0)
      const file=`renders/${sample.name}-${direction}-fit-${albedoKind}${suffix}.rgba`
      await writeFile(path.join(out,file),rendered.data)
      rows.push({name:sample.name,albedoKind,direction,width,height,file,prepareMs,renderMs:ms,coefficients:asset.coefficients,fitSamples:asset.fitSamples,stats:rendered.stats})
    }
  }
}
await writeFile(path.join(out,`sourcefit-comparison${suffix}.json`),JSON.stringify({rows,kernelSha256:createHash('sha256').update(await readFile(path.join(root,'tools/relight/source-light-preview.mjs'))).digest('hex'),processingResolution:model.processingResolution,scope:'Same kernel, normals, source and lighting; only source-fit albedo changes. Node CPU timings, not browser-worker timing.'},null,2))
console.log(JSON.stringify(rows.map(row=>({name:row.name,albedo:row.albedoKind,direction:row.direction,prepareMs:row.prepareMs,renderMs:row.renderMs}))))
