[CmdletBinding()]
param([Parameter(Mandatory)][string]$OutputDirectory)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or [Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
  throw 'This profiler runs only in a disposable Windows GitHub-hosted runner.'
}

$work = Join-Path $env:RUNNER_TEMP ('keyline-wpr-' + [Guid]::NewGuid().ToString('N'))
[void](New-Item -ItemType Directory -Path $work)
$etl = Join-Path $work 'cpu.etl'
$exe = Join-Path $work 'Keyline-Setup-v0.4.4.exe'
$project = Join-Path $PSScriptRoot 'windows-first-open-profile\GpuStacks.csproj'
$helper = Join-Path $work 'exporter\GpuStacks.dll'
$wpr = (Get-Command wpr.exe -ErrorAction Stop).Source
$instance = 'KeylineFirstOpen' + [Guid]::NewGuid().ToString('N').Substring(0, 10)
$recording = $false

try {
  & dotnet build $project --configuration Release --output (Split-Path $helper) --nologo
  if ($LASTEXITCODE) { throw 'Could not build the Windows CPU stack exporter.' }
  $url = 'https://github.com/iHeyTang/Keyline/releases/download/v0.4.4/Keyline-Setup-x86_64-pc-windows-msvc.exe'
  Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $exe -TimeoutSec 90

  & $wpr -start CPU -filemode -recordtempto $work -instancename $instance
  if ($LASTEXITCODE) { throw 'Windows Performance Recorder could not start CPU stack samples.' }
  $recording = $true
  try {
    & (Join-Path $PSScriptRoot 'repro-windows-first-open.ps1') -InstallerPath $exe -OutputDirectory $OutputDirectory -FrameIntervalMs 500 -CaptureDelayMs 11000
  } finally {
    & $wpr -stop $etl -instancename $instance
    if ($LASTEXITCODE -eq 0) { $recording = $false }
  }
  if ($recording -or -not (Test-Path -LiteralPath $etl)) { throw 'Windows Performance Recorder did not write its trace.' }

  $open = Get-Content -LiteralPath (Join-Path $OutputDirectory 'timeline.jsonl') |
    ForEach-Object { $_ | ConvertFrom-Json } |
    Where-Object { $_.kind -in 'clicked-open', 'clicked-open-native-finish' } |
    Select-Object -First 1
  if ($null -eq $open) { throw 'No graphical installer first-open timestamp.' }

  $openUtc = if ($open.utc -is [DateTime]) { $open.utc.ToUniversalTime().ToString('o') } else { [string]$open.utc }
  & dotnet $helper $etl $openUtc (Join-Path $OutputDirectory 'gpu-cpu-stacks.json')
  if ($LASTEXITCODE) { throw 'The CPU trace did not yield a stack for a Keyline GPU process. See the filtered summary.' }
} finally {
  if ($recording) { & $wpr -cancel -instancename $instance }
  # Whole-runner ETL and ETLX stay in this transient directory and are never uploaded.
  Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
