param(
  [string]$Data = (Join-Path $env:USERPROFILE '.claude\read-aloud'),
  [string[]]$Voices = @('en_US-lessac-medium', 'en_US-ryan-medium', 'en_GB-cori-medium', 'en_GB-alan-medium')
)
# One-time setup for read-aloud: a Python environment with Piper (offline voices) and
# edge-tts (online voices), and the Piper voice models (about 63 MB each, from Hugging Face).
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force (Join-Path $Data 'voices') | Out-Null

$venv = Join-Path $Data 'venv'
if (-not (Test-Path (Join-Path $venv 'Scripts\python.exe'))) {
  # Piper needs onnxruntime, which lags new Python releases: prefer 3.12.
  if (Get-Command py -ErrorAction SilentlyContinue) { & py -3.12 -m venv $venv } else { & python -m venv $venv }
}
& (Join-Path $venv 'Scripts\python.exe') -m pip install --quiet --disable-pip-version-check --upgrade edge-tts piper-tts

foreach ($v in $Voices) {
  $lang, $name, $quality = $v.Split('-')
  $family = $lang.Split('_')[0]
  foreach ($ext in 'onnx', 'onnx.json') {
    $out = Join-Path $Data "voices\$v.$ext"
    if (Test-Path $out) { continue }
    $url = "https://huggingface.co/rhasspy/piper-voices/resolve/main/$family/$lang/$name/$quality/$v.$ext"
    Write-Host "Downloading $v.$ext"
    Invoke-WebRequest $url -OutFile $out
  }
}
& (Join-Path $venv 'Scripts\python.exe') (Join-Path $PSScriptRoot 'speaker.py') --list | Out-Null
Write-Host "Read-aloud is set up in $Data"
