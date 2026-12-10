<#
.SYNOPSIS
  构建带归因补丁的 sd-server（Windows + Vulkan）。

.DESCRIPTION
  Clone 上游 stable-diffusion.cpp 的固定 tag、应用本目录两个补丁、用 CMake 构建
  sd-server，并把可运行文件收集到 -OutDir。

  本脚本只做「一条命令可复现」，不替用户安装工具链：缺 cmake / 编译器时立即报错并
  说明要装什么，绝不静默跳过（静默跳过会产出一个没有补丁的二进制，比失败更难排查）。

.EXAMPLE
  pwsh patches/sd-cpp/build.ps1 -OutDir ./patches/sd-cpp/out
#>
[CmdletBinding()]
param(
    # 与 models/_shared/sd-cpp.json 的 engine.releaseTag 保持一致。
    [string]$Tag = 'master-1203-da1c031',
    [string]$Repo = 'https://github.com/leejet/stable-diffusion.cpp',
    [string]$WorkDir = '',
    [string]$OutDir = '',
    [switch]$SkipSubmodules,
    [switch]$Clean
)

$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $WorkDir) { $WorkDir = Join-Path $scriptDir '.build' }
if (-not $OutDir) { $OutDir = Join-Path $scriptDir 'out' }

function Require-Command {
    param([string]$Name, [string]$InstallHint)
    $cmd = Get-Command $Name -ErrorAction SilentlyContinue
    if (-not $cmd) {
        throw "缺少必需工具 '$Name'。$InstallHint"
    }
    return $cmd.Source
}

Write-Host "[1/6] 检查工具链" -ForegroundColor Cyan
$git = Require-Command -Name 'git' -InstallHint '请安装 Git for Windows：https://git-scm.com/download/win'
$cmake = Require-Command -Name 'cmake' -InstallHint '请安装 CMake >= 3.20：winget install Kitware.CMake'

# 编译器探测：MSVC 需要 vswhere，clang 直接看 PATH。两者都没有就明确失败。
$hasMsvc = $false
$vsWhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (Test-Path $vsWhere) {
    $installed = & $vsWhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null
    if ($installed) { $hasMsvc = $true }
}
$hasClang = [bool](Get-Command 'clang++' -ErrorAction SilentlyContinue)
if (-not $hasMsvc -and -not $hasClang) {
    throw @'
没有可用的 C++ 编译器。请任选其一后重试：
  - Visual Studio 2022（勾选「使用 C++ 的桌面开发」）：https://visualstudio.microsoft.com/downloads/
  - LLVM/Clang：winget install LLVM.LLVM
'@
}

if ($Clean) {
    if (Test-Path $WorkDir) { Remove-Item -Recurse -Force $WorkDir }
    if (Test-Path $OutDir) { Remove-Item -Recurse -Force $OutDir }
}

New-Item -ItemType Directory -Force -Path $WorkDir, $OutDir | Out-Null
$src = Join-Path $WorkDir 'stable-diffusion.cpp'

Write-Host "[2/6] 获取上游 $Tag" -ForegroundColor Cyan
if (Test-Path (Join-Path $src '.git')) {
    Push-Location $src
    try {
        & $git fetch --depth 1 origin "refs/tags/$Tag:refs/tags/$Tag" 2>&1 | Out-Null
        & $git checkout -f "tags/$Tag" 2>&1 | Out-Null
        & $git clean -xdf 2>&1 | Out-Null
    } finally { Pop-Location }
} else {
    & $git clone --depth 1 --branch $Tag $Repo $src
    if ($LASTEXITCODE -ne 0) { throw "clone 失败：$Repo@$Tag" }
}

if (-not $SkipSubmodules) {
    Write-Host "[3/6] 更新子模块（ggml / thirdparty）" -ForegroundColor Cyan
    Push-Location $src
    try {
        & $git submodule update --init --recursive --depth 1
        if ($LASTEXITCODE -ne 0) { throw '子模块更新失败；如已有本地子模块可加 -SkipSubmodules 重试' }
    } finally { Pop-Location }
} else {
    Write-Host "[3/6] 跳过子模块更新（-SkipSubmodules）" -ForegroundColor Yellow
}

Write-Host "[4/6] 应用补丁" -ForegroundColor Cyan
Push-Location $src
try {
    foreach ($patch in @('0001-save-probe-latents.patch', '0002-attribution-delta-endpoint.patch')) {
        $path = Join-Path $scriptDir $patch
        if (-not (Test-Path $path)) { throw "补丁缺失：$path" }
        & $git apply --check $path
        if ($LASTEXITCODE -ne 0) {
            throw "补丁 $patch 无法应用：上游 $Tag 的对应代码已变动，需要更新补丁的上下文行"
        }
        & $git apply $path
        if ($LASTEXITCODE -ne 0) { throw "应用补丁失败：$patch" }
        Write-Host "      applied $patch" -ForegroundColor Green
    }
} finally { Pop-Location }

Write-Host "[5/6] CMake 配置与构建（Vulkan / Release）" -ForegroundColor Cyan
$build = Join-Path $WorkDir 'build'
& $cmake -S $src -B $build `
    -DSD_VULKAN=ON `
    -DSD_BUILD_SHARED_LIBS=ON `
    -DGGML_NATIVE=OFF `
    -DSD_BUILD_SHARED_GGML_LIB=ON `
    -DGGML_BACKEND_DL=ON `
    -DGGML_CPU_ALL_VARIANTS=ON `
    -DCMAKE_BUILD_TYPE=Release `
    -DSD_SERVER_BUILD_FRONTEND=OFF `
    "-DCMAKE_CXX_FLAGS=/bigobj"
if ($LASTEXITCODE -ne 0) { throw 'CMake 配置失败（查看上方输出定位缺失依赖）' }

& $cmake --build $build --config Release --target sd-server -j ([Environment]::ProcessorCount)
if ($LASTEXITCODE -ne 0) { throw '构建失败' }

Write-Host "[6/6] 收集产物" -ForegroundColor Cyan
$exe = Get-ChildItem -Path $build -Recurse -Filter 'sd-server.exe' -ErrorAction SilentlyContinue |
    Select-Object -First 1
if (-not $exe) { throw "构建完成但未找到 sd-server.exe（查找目录：$build）" }

# 运行所需：主程序 + 同目录 DLL（ggml / stable-diffusion / 后端）+ 许可证。
$copied = 0
Get-ChildItem -Path $exe.Directory -File | Where-Object {
    $_.Name -eq 'sd-server.exe' -or $_.Extension -eq '.dll' -or $_.Name -like 'LICENSE*' -or $_.Name -like '*.txt'
} | ForEach-Object {
    Copy-Item $_.FullName -Destination $OutDir -Force
    $copied += 1
}

$hash = (Get-FileHash -Path (Join-Path $OutDir 'sd-server.exe') -Algorithm SHA256).Hash.ToLower()
Write-Host ""
Write-Host "完成：$copied 个文件 → $OutDir" -ForegroundColor Green
Write-Host "sd-server.exe SHA-256 = $hash"
Write-Host ""
Write-Host "下一步：把整个目录替换到本机引擎目录，并同步更新 shared/models.local-gpu.generated.js"
Write-Host "里的 engine.sha256 / bytes（通过 models/_shared/sd-cpp.json 覆盖后跑 npm run models:build）。"
