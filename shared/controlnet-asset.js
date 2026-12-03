/**
 * SDXL ControlNet Union ProMax 共享权重（纯数据，无模型目录依赖）。
 *
 * 单独成文件的原因：契约需要把固定 revision / 字节数 / SHA-256 下发给 Worker；
 * 而 `local-gpu-assets.js` 会引入整张本机权重表，不能让浏览器契约包连带下载地址。
 */

export const SDXL_CONTROLNET_UNION_PROMAX = Object.freeze({
  id: 'sdxl-controlnet-union-promax',
  label: 'SDXL ControlNet Union ProMax',
  family: 'sdxl',
  file: 'diffusion_pytorch_model_promax.safetensors',
  url: 'https://huggingface.co/xinsir/controlnet-union-sdxl-1.0/resolve/801a4a3fa3d4c936f4feea95b98607bc6726f80c/diffusion_pytorch_model_promax.safetensors',
  bytes: 2_513_342_408,
  sha256: '9fae2e50cb431bfcbe05822b59ec2228df545ef27f711dea8949e9f4ed9f7cdc',
  revision: '801a4a3fa3d4c936f4feea95b98607bc6726f80c',
  license: 'Apache-2.0',
})
