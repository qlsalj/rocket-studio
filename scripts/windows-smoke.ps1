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
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=19295'
$app = Start-Process $exe.FullName -PassThru
try {
  Start-Sleep -Seconds 4
  $app.Refresh()
  if ($app.HasExited) { throw "Rocket Studio exited with code $($app.ExitCode)" }
  Write-Host "App responding: $($app.Responding), main window: $($app.MainWindowHandle)"
  Write-Host "Title: $($app.MainWindowTitle)"
  $views = @(Get-Process -Name msedgewebview2 -ErrorAction SilentlyContinue)
  Write-Host "WebView2 processes: $($views.Count)"
  Get-CimInstance Win32_Process -Filter "name='msedgewebview2.exe'" |
    Where-Object { $_.ParentProcessId -eq $app.Id } |
    ForEach-Object { Write-Host "Debug port requested: $($_.CommandLine.Contains('remote-debugging-port=19295'))" }
  if (!$views.Count) {
    Add-Type -AssemblyName UIAutomationClient
    $window = [System.Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
    $window.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition) |
      ForEach-Object { Write-Host $_.Current.Name }
  }
  node scripts/windows-smoke.cjs
  if ($LASTEXITCODE -or $app.HasExited) { throw 'WebView smoke failed or the process exited' }
  $core = Get-ChildItem core -Recurse -Filter 'mihomo*.exe' | Select-Object -First 1
  & $core.FullName -t -d "$env:RUNNER_TEMP" -f "$env:RUNNER_TEMP/smoke.yaml"
  if ($LASTEXITCODE) { throw 'Invalid Mihomo export' }
} finally {
  if (!$app.HasExited) { Stop-Process -Id $app.Id -Force }
}
