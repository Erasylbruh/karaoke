param(
  [Parameter(Mandatory)][string]$Audio,
  [string]$Out = 'previews/music-map',
  [string]$FFmpeg,
  [ValidateRange(2,600)][double]$Seconds
)
$ErrorActionPreference = 'Stop'
$py = Join-Path $env:LOCALAPPDATA 'KaraokeCraft/music-map-runtime/venv/Scripts/python.exe'
if (-not (Test-Path -LiteralPath $py)) { throw 'Music map Python environment is missing. See README.md.' }
if (-not $FFmpeg) {
  $command = Get-Command ffmpeg -ErrorAction SilentlyContinue
  if ($command) { $FFmpeg = $command.Source }
  else { $FFmpeg = Join-Path $env:LOCALAPPDATA 'KaraokeCraft/music-map-runtime/bin/ffmpeg.exe' }
}
$opts = @($Audio,'--out',$Out,'--ffmpeg',$FFmpeg)
if ($PSBoundParameters.ContainsKey('Seconds')) { $opts += @('--seconds',$Seconds.ToString([cultureinfo]::InvariantCulture)) }
& $py (Join-Path $PSScriptRoot 'analyze.py') @opts
exit $LASTEXITCODE

