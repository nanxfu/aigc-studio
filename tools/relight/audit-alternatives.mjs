/** Revision-pinned follow-up audit of alternative relighting architectures; metadata only. */
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..')
const out=path.join(root,'.tmp/relight-alternative-architecture-2026-11-30')
await mkdir(out,{recursive:true})
const repos=['mlfarinha/pixlrelight','nycu-acm/Freelit','chedgekorea/scriblit','diffusion-face-relighting-pp/difareli-pp_code','Rex0191/POLARNet','zju3dv/DynOLAT','facebookresearch/luxremix-dataset','Luh1124/NeAR','Haian-Jin/Neural_Gaffer','CVC-Color/synclight','Dixin-Lab/CFT','ZhexinLiang/PI-Light','eric-venti-seeds/Sphere-Light-Render-ComfyUI','sbharadwajj/genlit']
// Frozen from the first successful public audit; avoid exhausting GitHub's
// anonymous API quota when expanding the same evidence packet.
const pinnedRevisions={
  'mlfarinha/pixlrelight':'f8cb2dba4d08b3dfcd392cf9b2946a11f1f48c23',
  'nycu-acm/Freelit':'46208e6d8fc4076231f934965d9069c138f1740f',
  'chedgekorea/scriblit':'bbe69d63fbee3215744934a16af2d89d2b039d28',
  'diffusion-face-relighting-pp/difareli-pp_code':'c37f881fceafc7fa9383f1a98cb2f2617870b0f7',
  'Rex0191/POLARNet':'9580844bf52cce3ddfa19200c3deec3358e8be7c',
  'zju3dv/DynOLAT':'e600a5921348b1ad282f4c87a9d59b2b352feb54',
  'facebookresearch/luxremix-dataset':'0f02c9c0510e9564761a30fbf87d86a300de8ffa',
  'Luh1124/NeAR':'9d8c6579bb95b501b467d9a188a34ce07ac67ad4',
  'Haian-Jin/Neural_Gaffer':'754ae817cff70985efe9f825c6a014e968bb1067',
  'CVC-Color/synclight':'16f2fcbbafc348571372ecef4cd1ebc03ffeb2d1',
  'Dixin-Lab/CFT':'9648cb7a112b1437c3e07020272fe54141de5a5e',
  'ZhexinLiang/PI-Light':'4e918eef3c0d131a9f8f809bd3e5528bac1e0ba5',
  'eric-venti-seeds/Sphere-Light-Render-ComfyUI':'cc89da68f898ddabb6fddbfb0781d3999550ac18',
  'sbharadwajj/genlit':'a1a8a811c917443fa41ccc910523aea555d01e38',
}
const models=['mlfarinha/pixlrelight','Miayan/freelit-checkpoint','luh0502/NeAR','eric-venti-seeds/Sun-Direction-Lora-Flux2Klein4B','eric-venti-seeds/Sun-Direction-Lora-Flux2Klein9B','dx8152/Qwen-Image-Edit-2509-Relight','linoyts/Flux2-Klein-Delight-LoRA']
const get=async url=>{const response=await fetch(url,{headers:{'User-Agent':'aigc-studio-research'},signal:AbortSignal.timeout(30000)});if(!response.ok)throw new Error(`${response.status}: ${url}`);return response.text()}
const repositories=await Promise.all(repos.map(async repo=>{
  try{
    const revision=pinnedRevisions[repo]
    const files=[]
    const results=await Promise.allSettled(['README.md','LICENSE','LICENSE.md','LICENSE.txt','TRAINING.md'].map(async filename=>{
      const body=await get(`https://raw.githubusercontent.com/${repo}/${revision}/${filename}`)
      const local=`${repo.replaceAll('/','--')}--${filename}`
      await writeFile(path.join(out,local),body)
      return{path:filename,local,bytes:Buffer.byteLength(body)}
    }))
    for(let i=0;i<results.length;i++){
      const result=results[i]
      files.push(result.status==='fulfilled'?result.value:{path:['README.md','LICENSE','LICENSE.md','LICENSE.txt','TRAINING.md'][i],error:String(result.reason)})
    }
    if(!files.some(file=>file.path==='README.md'&&file.bytes))throw new Error('Pinned README not retrieved')
    return{repo,revision,files,revisionScope:'Frozen public revision; no current HEAD query on this run'}
  }catch(error){return{repo,error:String(error)}}
}))
const modelCards=await Promise.all(models.map(async model=>{
  try{
    const metadata=JSON.parse(await get(`https://huggingface.co/api/models/${model}?blobs=true`))
    let cardError
    try{await writeFile(path.join(out,`hf--${model.replaceAll('/','--')}--README.md`),await get(`https://huggingface.co/${model}/raw/${metadata.sha}/README.md`))}catch(error){cardError=String(error)}
    return{model,revision:metadata.sha,license:metadata.cardData?.license,gated:metadata.gated,cardError,weights:metadata.siblings.filter(f=>/\.(pt|pth|safetensors|bin)$/.test(f.rfilename)).map(f=>({file:f.rfilename,bytes:f.size,sha256:f.lfs?.sha256}))}
  }catch(error){return{model,error:String(error)}}
}))
const spaces=await Promise.all(['linoyts/FLUX.2-klein-relight-brush','linoyts/sun-direction-flux2-klein','multimodalart/Qwen-Image-Relight'].map(async space=>{
  try{
    const metadata=JSON.parse(await get(`https://huggingface.co/api/spaces/${space}`))
    const filename=`space--${space.replaceAll('/','--')}--app.py`
    await writeFile(path.join(out,filename),await get(`https://huggingface.co/spaces/${space}/raw/${metadata.sha}/app.py`))
    return{space,revision:metadata.sha,file:filename}
  }catch(error){return{space,error:String(error)}}
}))
const report={checkedAt:new Date().toISOString(),repositories,modelCards,spaces,scope:'Read-only public metadata, code/readme/license availability; no weight download or inference, no terms accepted.'}
await writeFile(path.join(out,'sources.json'),JSON.stringify(report,null,2))
for(const row of repositories)console.log(JSON.stringify({repo:row.repo,revision:row.revision,error:row.error}))
for(const row of modelCards)console.log(JSON.stringify({model:row.model,revision:row.revision,license:row.license,weightFiles:row.weights?.length,error:row.error}))
for(const row of spaces)console.log(JSON.stringify(row))
