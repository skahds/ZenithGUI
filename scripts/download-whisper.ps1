# Install the local English preview and final models. whisper.cpp is linked by Cargo.
$ErrorActionPreference = "Stop"
$target = Join-Path (Split-Path -Parent $PSScriptRoot) "src-tauri\resources\whisper"
New-Item -ItemType Directory -Force -Path $target | Out-Null
$models = @{
    "ggml-base.en.bin"       = "A03779C86DF3323075F5E796CB2CE5029F00EC8869EEE3FDFB897AFE36C6D002"
    "ggml-small.en-q5_1.bin" = "BFDFF4894DCB76BBF647D56263EA2A96645423F1669176F4844A1BF8E478AD30"
}
foreach ($name in $models.Keys) {
    $path = Join-Path $target $name
    if ((Test-Path -LiteralPath $path) -and (Get-FileHash -LiteralPath $path).Hash -eq $models[$name]) {
        Write-Host "Verified $name"
        continue
    }
    $temp = "$path.$PID.tmp"
    try {
        Invoke-WebRequest -Uri "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$name" -OutFile $temp -UseBasicParsing
        if ((Get-FileHash -LiteralPath $temp).Hash -ne $models[$name]) {
            throw "Checksum mismatch for $name"
        }
        Move-Item -LiteralPath $temp -Destination $path -Force
    } finally {
        if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp }
    }
}
