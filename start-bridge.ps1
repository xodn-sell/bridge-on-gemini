$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

if (-not (Test-Path (Join-Path $root "node_modules"))) {
  Write-Host "[bridge] Installing dependencies..." -ForegroundColor Cyan
  npm install
}

node (Join-Path $root "src\cli.mjs") @args
