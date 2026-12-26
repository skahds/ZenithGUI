# Downloads standalone whisper.cpp (Windows x64 CPU) and the ggml-base.en model
# into src-tauri/resources/whisper/ so ZenithGUI can run offline speech-to-text
# and bundle Whisper into release installers via Tauri resources.

param(
    [string]$Model = "base.en",
    [string]$ReleaseTag = "b5907"
)

$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$TargetDir = Join-Path $RepoRoot "src-tauri\resources\whisper"
$TmpDir = Join-Path $env:TEMP "zenithgui-whisper-dl"

New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null

$ZipUrl = "https://github.com/ggml-org/whisper.cpp/releases/download/$ReleaseTag/whisper-bin-x64.zip"
$ZipPath = Join-Path $TmpDir "whisper-bin-x64.zip"

$ExePath = Join-Path $TargetDir "whisper-cli.exe"
if (-not (Test-Path $ExePath)) {
    Write-Host "Downloading whisper.cpp ($ReleaseTag) from $ZipUrl ..."
    Invoke-WebRequest -Uri $ZipUrl -OutFile $ZipPath -UseBasicParsing

    $ExtractDir = Join-Path $TmpDir "extracted"
    if (Test-Path $ExtractDir) {
        Remove-Item -Recurse -Force $ExtractDir
    }
    Expand-Archive -Path $ZipPath -DestinationPath $ExtractDir -Force

    # Copy whisper-cli.exe and all required DLLs flat into resources/whisper
    $CliFound = Get-ChildItem -Path $ExtractDir -Recurse -Filter "whisper-cli.exe" | Select-Object -First 1
    if (-not $CliFound) {
        throw "Could not find whisper-cli.exe inside $ZipPath"
    }
    $BinDir = $CliFound.Directory.FullName
    Copy-Item -Path (Join-Path $BinDir "*.dll") -Destination $TargetDir -Force -ErrorAction SilentlyContinue
    Copy-Item -Path $CliFound.FullName -Destination $TargetDir -Force
    Write-Host "Installed whisper-cli.exe and DLLs to $TargetDir"
} else {
    Write-Host "whisper-cli.exe already exists at $ExePath (skipping binary download)."
}

$ModelFile = "ggml-$Model.bin"
$ModelUrl = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$ModelFile"
$ModelPath = Join-Path $TargetDir $ModelFile

if (-not (Test-Path $ModelPath)) {
    Write-Host "Downloading Whisper model '$ModelFile' from $ModelUrl ..."
    Invoke-WebRequest -Uri $ModelUrl -OutFile $ModelPath -UseBasicParsing
    Write-Host "Saved model to $ModelPath"
} else {
    Write-Host "Model $ModelFile already exists at $ModelPath (skipping model download)."
}

Remove-Item -Recurse -Force $TmpDir -ErrorAction SilentlyContinue
Write-Host "Done! Whisper is ready in $TargetDir"
