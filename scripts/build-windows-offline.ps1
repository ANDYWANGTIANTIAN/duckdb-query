<#
.SYNOPSIS
    Build the air-gapped Windows x64 offline NSIS installer (Tauri 2 + PyInstaller sidecar).
.DESCRIPTION
    1. Installs locked backend dependencies + PyInstaller into the root Python environment.
    2. Pre-downloads DuckDB v2.0.0 Windows x64 extensions (`excel`, `autocomplete`, plus
       federated connectors when `-FullExtensions` is enabled, default `$true`).
    3. Builds the frozen Python sidecar via `api/duckquery.spec` and executes `api/scripts/frozen_smoke.py`.
    4. Stages the sidecar into `frontend/src-tauri/binaries/duckquery-api`.
    5. Builds the offline Vite/Monaco frontend bundle and verifies zero external CDN URLs.
    6. Runs `tauri build --config src-tauri/tauri.offline.conf.json` (embeds offline WebView2 installer).
#>
[CmdletBinding()]
param(
    [string]$PythonExe = "",
    [switch]$MinimalExtensions,
    [switch]$BundlePiAgent,
    [string]$PiArchivePath = ""
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ApiDir = Join-Path $RepoRoot "api"
$FrontendDir = Join-Path $RepoRoot "frontend"

if ([string]::IsNullOrWhiteSpace($PythonExe)) {
    $VenvPython = Join-Path $RepoRoot ".venv\Scripts\python.exe"
    if (Test-Path $VenvPython) {
        $PythonExe = $VenvPython
    } else {
        $PythonExe = "python"
    }
}

Write-Host "[1/6] Syncing backend dependencies & PyInstaller ($PythonExe)..."
& $PythonExe -m pip install -r (Join-Path $ApiDir "requirements.txt") pyinstaller
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "[2/6] Pre-fetching DuckDB Windows x64 offline extensions..."
$FetchScript = Join-Path $ApiDir "scripts\fetch_duckdb_extensions.py"
if ($MinimalExtensions) {
    & $PythonExe $FetchScript windows_amd64
} else {
    & $PythonExe $FetchScript windows_amd64 --full
}
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "[3/6] Building PyInstaller sidecar (api/duckquery.spec) & running frozen_smoke.py..."
Push-Location $ApiDir
try {
    & $PythonExe -m PyInstaller duckquery.spec --noconfirm --distpath dist --workpath build
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    if ($BundlePiAgent) {
        $PrebuiltDir = Join-Path $ApiDir "dist\duckquery-api\assets\pi\prebuilt"
        New-Item -ItemType Directory -Force -Path $PrebuiltDir | Out-Null
        $TargetZip = Join-Path $PrebuiltDir "pi-windows-x64.zip"
        if (-not [string]::IsNullOrWhiteSpace($PiArchivePath)) {
            if (-not (Test-Path $PiArchivePath)) {
                throw "Specified -PiArchivePath does not exist: $PiArchivePath"
            }
            Write-Host "  Staging offline Pi archive from $PiArchivePath -> $TargetZip"
            Copy-Item -Force $PiArchivePath $TargetZip
        } else {
            $PinnedUrl = & $PythonExe -c "from core.services.pi_plugin_manager import PLATFORM_ASSETS; print(PLATFORM_ASSETS['windows-x64'].default_url)"
            if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($PinnedUrl)) {
                throw "Failed to resolve pinned Pi Windows x64 download URL; pass -PiArchivePath explicitly."
            }
            Write-Host "  Downloading pinned Pi Windows x64 archive ($PinnedUrl) -> $TargetZip"
            Invoke-WebRequest -Uri $PinnedUrl.Trim() -OutFile $TargetZip -UseBasicParsing
        }
    }

    & $PythonExe "scripts\frozen_smoke.py"
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
    Pop-Location
}

Write-Host "[4/6] Staging sidecar into frontend/src-tauri/binaries/duckquery-api..."
$StagedSidecar = Join-Path $FrontendDir "src-tauri\binaries\duckquery-api"
if (Test-Path $StagedSidecar) {
    Remove-Item -Recurse -Force $StagedSidecar
}
New-Item -ItemType Directory -Force -Path (Split-Path $StagedSidecar -Parent) | Out-Null
Copy-Item -Recurse (Join-Path $ApiDir "dist\duckquery-api") $StagedSidecar

Write-Host "[5/6] Building offline Vite + Monaco frontend and checking for forbidden CDNs..."
Push-Location $FrontendDir
try {
    npm ci
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    npm run build
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    $CdnHits = Select-String -Path (Get-ChildItem -Path "dist" -Recurse -File).FullName `
        -Pattern "cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com|monaco-editor/min/vs" `
        -ErrorAction SilentlyContinue
    if ($CdnHits) {
        $CdnHits | Format-Table Path, LineNumber, Line -AutoSize
        throw "Forbidden external CDN reference found in frontend/dist!"
    }

    Write-Host "[6/6] Packaging Tauri 2 Windows x64 offline NSIS installer..."
    npx tauri build --target x86_64-pc-windows-msvc --bundles nsis --config src-tauri/tauri.offline.conf.json
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
    Pop-Location
}

Write-Host "Windows x64 offline NSIS build complete under frontend/src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/"
