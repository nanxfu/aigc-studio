/** Read-only, revision-pinned upstream audit; does not download model weights. */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const out = path.resolve(root, process.argv[2] || '.tmp/relight-research-2026-11-29/sources')
await mkdir(out, { recursive: true })
const repositories = [
  'nv-tlabs/cosmos-transfer1-diffusion-renderer', 'gojasper/LBM',
  'mayuelala/LiveLight', 'neu-3dvi/LumiTokens', 'TQTQliu/Light-X',
  'charlieguo0610/lightcrafter', 'EnVision-Research/Lotus',
  'baegwangbin/DSINE', 'Stable-X/StableNormal', 'zheng95z/rgbx',
  'nv-tlabs/UniRelight', 'mlfarinha/pixlrelight', 'NadMag/LightLab',
]
const models = ['jasperai/LBM_relighting', 'nvidia/Cosmos-Transfer1-7B', 'nvidia/Diffusion_Renderer_Inverse_Cosmos_7B', 'nvidia/Diffusion_Renderer_Forward_Cosmos_7B', 'jingheya/lotus-normal-d-v1-1', 'mlfarinha/pixlrelight', 'lllyasviel/ic-light', 'stablediffusionapi/realistic-vision-v51']
const previous = process.argv.includes('--supplement') ? JSON.parse(await readFile(path.join(out, 'report.json'), 'utf8')) : { repositories: [], models: [] }
const text = async url => {
  const response = await fetch(url, { headers: { 'User-Agent': 'aigc-studio-research' }, signal: AbortSignal.timeout(30000) })
  if (!response.ok) throw new Error(`${response.status}: ${url}`)
  return response.text()
}
const rows = await Promise.allSettled(repositories.map(async repository => {
  const cached = previous.repositories.find(row => row.repository === repository && !row.error)
  if (cached) {
    // A repository and its Hub model can have the same slug; keep their cards separate.
    if (models.includes(repository)) await writeFile(path.join(out, `${repository.replaceAll('/', '--')}-README.md`), await text(`https://raw.githubusercontent.com/${repository}/${cached.revision}/README.md`))
    return cached
  }
  const commit = JSON.parse(await text(`https://api.github.com/repos/${repository}/commits?per_page=1`))[0]
  const revision = commit.sha
  const slug = repository.replaceAll('/', '--')
  const files = await Promise.allSettled(['README.md', 'LICENSE', 'LICENSE.md'].map(async filename => {
    const url = `https://raw.githubusercontent.com/${repository}/${revision}/${filename}`
    const body = await text(url)
    await writeFile(path.join(out, `${slug}-${filename}`), body)
    return { filename, url, bytes: Buffer.byteLength(body) }
  }))
  return { repository, revision, committedAt: commit.commit.committer.date, files: files.map(result => result.status === 'fulfilled' ? result.value : { error: result.reason.message }) }
}).map((promise, index) => promise.catch(error => ({ repository: repositories[index], error: String(error) }))))
const modelRows = await Promise.allSettled(models.map(async model => {
  const cached = previous.models.find(row => row.model === model && !row.error)
  const cardFile = path.join(out, `hf--${model.replaceAll('/', '--')}-README.md`)
  if (cached && (existsSync(cardFile) || cached.gated)) return cached
  const metadata = cached ? null : JSON.parse(await text(`https://huggingface.co/api/models/${model}?blobs=true`))
  const revision = cached?.revision || metadata.sha
  let cardReadError
  try {
    const body = await text(`https://huggingface.co/${model}/raw/${revision}/README.md`)
    await writeFile(cardFile, body)
  } catch (error) { cardReadError = String(error) }
  return cached ? { ...cached, cardReadError } : { model, revision, license: metadata.cardData?.license, gated: metadata.gated, cardReadError, files: metadata.siblings.map(file => ({ name: file.rfilename, bytes: file.size, sha256: file.lfs?.sha256 })) }
}).map((promise, index) => promise.catch(error => ({ model: models[index], error: String(error) }))))
const serialize = result => result.status === 'fulfilled' ? result.value : { error: String(result.reason) }
const report = { checkedAt: new Date().toISOString(), repositories: rows.map(serialize), models: modelRows.map(serialize) }
await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2))
for (const row of report.repositories) console.log(JSON.stringify({ repository: row.repository, revision: row.revision, error: row.error }))
for (const row of report.models) console.log(JSON.stringify({ model: row.model, license: row.license, publishedWeightBytes: row.files?.filter(file => /\.(?:safetensors|pt|bin)$/.test(file.name)).reduce((sum, file) => sum + (file.bytes || 0), 0), error: row.error }))
