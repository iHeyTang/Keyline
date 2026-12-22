$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Requires a disposable GitHub runner' }
$setup = @(Get-ChildItem -LiteralPath $env:NSIS_DIR -File -Filter '*-setup.exe')
if ($setup.Count -ne 1) { throw 'Expected a single NSIS installer' }
$registry = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Keyline'
if ((Test-Path $registry) -or (Test-Path "$env:LOCALAPPDATA\Keyline")) {
  throw 'Refusing to replace an existing installation'
}
$scratch = New-Item -ItemType Directory -Path (Join-Path $env:RUNNER_TEMP "安装 test-$([guid]::NewGuid())")
$dir = Join-Path $scratch.FullName 'Keyline'
$data = (New-Item -ItemType Directory -Path (Join-Path $scratch.FullName 'agent-data')).FullName
$app = Join-Path $dir 'keyline.exe'
$node = Join-Path $dir 'keyline-node.exe'
$agent = Join-Path $dir 'raycast-runtime\agent-runner.mjs'
$npm = Join-Path $dir 'raycast-runtime\npm\bin\npm-cli.js'
$uninstaller = Join-Path $dir 'uninstall.exe'
try {
  # NSIS consumes the entire unquoted tail after /D=, including spaces.
  $process = Start-Process $setup[0].FullName -ArgumentList "/S /NS /D=$dir" -Wait -PassThru
  if ($process.ExitCode -ne 0) { throw "Install failed ($($process.ExitCode))" }
  foreach ($path in @($app, $node, $agent, $npm, $uninstaller)) {
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "Missing $path" }
  }
  $version = (Get-Item -LiteralPath $app).VersionInfo.ProductVersion
  if ("v$version" -cne $env:TAG) { throw "Unexpected installed version $version" }
  $runtime = & $node -p "process.platform + ' ' + process.arch + ' ' + process.versions.node"
  if ($LASTEXITCODE -ne 0 -or $runtime -notmatch '^win32 x64 22\.') { throw "Unexpected Node runtime $runtime" }
  $output = '{"id":1,"method":"snapshot","args":{}}' | & $node $agent --data-dir $data
  if ($LASTEXITCODE -ne 0) { throw 'Installed Agent failed to start' }
  $reply = @($output | ForEach-Object { $_ | ConvertFrom-Json -AsHashtable } | Where-Object { $_.id -eq 1 })
  if ($reply.Count -ne 1 -or $reply[0].ok -ne $true -or $reply[0].result.messages -isnot [array]) {
    throw 'No valid Agent snapshot'
  }
  Write-Host "Verified Keyline $version and Agent snapshot with $runtime"
  $node18Archive = Join-Path $scratch.FullName 'node-v18.20.4-win-x64.zip'
  Invoke-WebRequest -Uri 'https://nodejs.org/dist/v18.20.4/node-v18.20.4-win-x64.zip' -OutFile $node18Archive -TimeoutSec 60
  if ((Get-FileHash -LiteralPath $node18Archive -Algorithm SHA256).Hash -ine 'a2864d9048fb83cc85e3b2c3d18f5731b69cae8964bb029f5cdecbb0820eccd7') {
    throw 'Official Windows Node 18 archive checksum mismatch'
  }
  Expand-Archive -LiteralPath $node18Archive -DestinationPath $scratch.FullName
  $node18 = Join-Path $scratch.FullName 'node-v18.20.4-win-x64'
  node scripts/check-windows-installed-agent.mjs $dir $node18 $scratch.FullName
  if ($LASTEXITCODE -ne 0) { throw 'Installed desktop Agent smoke test failed' }
} finally {
  if (Test-Path -LiteralPath $uninstaller -PathType Leaf) {
    $process = Start-Process $uninstaller -ArgumentList '/S' -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "Uninstall failed ($($process.ExitCode))" }
  }
}
foreach ($path in @($app, $node, $agent, $npm, $uninstaller, $registry)) {
  if (Test-Path -LiteralPath $path) { throw "Uninstall left $path" }
}
Copy-Item -LiteralPath $setup[0].FullName -Destination Keyline-Setup-x86_64-pc-windows-msvc.exe
