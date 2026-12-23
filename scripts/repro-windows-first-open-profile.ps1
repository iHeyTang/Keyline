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
$timeline = Join-Path $OutputDirectory 'timeline.jsonl'
$stop = Join-Path $work 'stop'
$profiler = $null

try {
  & dotnet build $project --configuration Release --output (Split-Path $helper) --nologo
  if ($LASTEXITCODE) { throw 'Could not build the Windows CPU stack exporter.' }
  $url = 'https://github.com/iHeyTang/Keyline/releases/download/v0.4.4/Keyline-Setup-x86_64-pc-windows-msvc.exe'
  Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $exe -TimeoutSec 90

  # WPR starts only after the real installer launch produces a visible workspace window.
  $profiler = Start-Job -ArgumentList $wpr, $instance, $work, $etl, $timeline, $stop -ScriptBlock {
    param($Wpr, $Instance, $Work, $Etl, $Timeline, $Stop)
    $visible = $null
    while (-not (Test-Path -LiteralPath $Stop)) {
      if (Test-Path -LiteralPath $Timeline) {
        $visible = Select-String -LiteralPath $Timeline -Pattern '"kind":"workspace-window-visible"' -SimpleMatch -List -ErrorAction SilentlyContinue
        if ($null -ne $visible) { break }
      }
      Start-Sleep -Milliseconds 125
    }
    if ($null -eq $visible -or (Test-Path -LiteralPath $Stop)) { return }

    $marker = $visible.Line | ConvertFrom-Json
    $requestedUtc = [DateTime]::UtcNow.ToString('o')
    $startOutput = & $Wpr -start CPU -filemode -recordtempto $Work -instancename $Instance 2>&1
    if ($LASTEXITCODE) { throw "Windows Performance Recorder could not start CPU samples: $startOutput" }
    $startedUtc = [DateTime]::UtcNow.ToString('o')
    try {
      while (-not (Test-Path -LiteralPath $Stop)) { Start-Sleep -Milliseconds 125 }
    } finally {
      $stopOutput = & $Wpr -stop $Etl -instancename $Instance 2>&1
      if ($LASTEXITCODE) {
        & $Wpr -cancel -instancename $Instance 2>&1 | Out-Null
        throw "Windows Performance Recorder could not save the trace: $stopOutput"
      }
      $stopOutput | ForEach-Object { Write-Host $_ }
    }
    [pscustomobject]@{
      trigger = 'workspace-window-visible'
      workspaceVisibleUtc = $marker.utc
      startRequestedUtc = $requestedUtc
      recordingStartedUtc = $startedUtc
      recordingSavedUtc = [DateTime]::UtcNow.ToString('o')
    }
  }
  try {
    & (Join-Path $PSScriptRoot 'repro-windows-first-open.ps1') -InstallerPath $exe -OutputDirectory $OutputDirectory -FrameIntervalMs 500 -CaptureSeconds 55 -DisableStartupPet
  } finally {
    [IO.File]::WriteAllText($stop, '')
    if (-not (Wait-Job $profiler -Timeout 65)) {
      Stop-Job $profiler
      & $wpr -cancel -instancename $instance 2>&1 | Out-Null
    }
  }
  $timing = Receive-Job $profiler -ErrorAction Stop
  if ($null -eq $timing -or -not (Test-Path -LiteralPath $etl)) { throw 'WPR did not write a trace after the workspace became visible.' }
  $timing | Select-Object trigger, workspaceVisibleUtc, startRequestedUtc, recordingStartedUtc, recordingSavedUtc |
    ConvertTo-Json | Set-Content -Encoding UTF8 (Join-Path $OutputDirectory 'wpr-timing.json')

  $open = Get-Content -LiteralPath $timeline |
    ForEach-Object { $_ | ConvertFrom-Json } |
    Where-Object { $_.kind -in 'clicked-open', 'clicked-open-native-finish' } |
    Select-Object -First 1
  if ($null -eq $open) { throw 'No graphical installer first-open timestamp.' }

  $openUtc = if ($open.utc -is [DateTime]) { $open.utc.ToUniversalTime().ToString('o') } else { [string]$open.utc }
  & dotnet $helper $etl $openUtc (Join-Path $OutputDirectory 'gpu-cpu-stacks.json')
  if ($LASTEXITCODE) { throw 'The CPU trace did not yield a stack for a Keyline WebView2 process. See the filtered summary.' }
} finally {
  if ($null -ne $profiler) { Remove-Job $profiler -Force -ErrorAction SilentlyContinue }
  # Whole-runner ETL and ETLX stay in this transient directory and are never uploaded.
  Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
