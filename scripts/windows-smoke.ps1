$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Use a disposable Windows runner' }
$installer = @(Get-ChildItem packages -Recurse -Filter '*-setup.exe')
if ($installer.Count -ne 1) { throw 'Expected one NSIS installer' }
$target = Join-Path $env:RUNNER_TEMP 'RocketTest'
$setup = Start-Process $installer[0].FullName -ArgumentList "/S /D=$target" -Wait -PassThru
if ($setup.ExitCode) { throw "Setup failed ($($setup.ExitCode))" }
$exe = Get-Item "$target/rocket-studio.exe"
Write-Host "Installed Rocket Studio $($exe.VersionInfo.ProductVersion)"
$env:NODE_PATH = "$env:RUNNER_TEMP/driver/node_modules"
$env:WEBVIEW2_USER_DATA_FOLDER = "$env:RUNNER_TEMP/rocket-profile"
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=19295 --remote-debugging-address=127.0.0.1'
$app = Start-Process $exe.FullName -PassThru
try {
  Start-Sleep -Seconds 4
  $app.Refresh()
  if ($app.HasExited) { throw "Rocket Studio exited with code $($app.ExitCode)" }
  Write-Host "App responding: $($app.Responding), main window: $($app.MainWindowHandle)"
  Get-Process -Name msedgewebview2 -ErrorAction SilentlyContinue | Select-Object Id,ProductVersion
  Get-NetTCPConnection -LocalPort 19295 -ErrorAction SilentlyContinue | Select-Object LocalAddress,State
  node scripts/windows-smoke.cjs
  if ($LASTEXITCODE -or $app.HasExited) { throw 'WebView smoke failed or the process exited' }
  $core = Get-ChildItem core -Recurse -Filter 'mihomo*.exe' | Select-Object -First 1
  & $core.FullName -t -d "$env:RUNNER_TEMP" -f "$env:RUNNER_TEMP/smoke.yaml"
  if ($LASTEXITCODE) { throw 'Invalid Mihomo export' }
} finally {
  if (!$app.HasExited) { Stop-Process -Id $app.Id -Force }
}
