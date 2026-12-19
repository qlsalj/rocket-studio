$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Use a disposable Windows runner' }
$installer = @(Get-ChildItem packages -Recurse -Filter '*-setup.exe')
if ($installer.Count -ne 1) { throw 'Expected one NSIS installer' }
$target = Join-Path $env:RUNNER_TEMP 'RocketTest'
$setup = Start-Process $installer[0].FullName -ArgumentList "/S /D=$target" -Wait -PassThru
if ($setup.ExitCode) { throw "Setup failed ($($setup.ExitCode))" }
$exe = Get-Item "$target/rocket-studio.exe"
Write-Host "Installed Rocket Studio $($exe.VersionInfo.ProductVersion)"
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class Capture {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint flags);
}
'@
New-Item -ItemType Directory -Force smoke-shots | Out-Null
function Find-Control([string]$pattern, [string]$type = '', [int]$seconds = 15) {
  $deadline = [DateTime]::UtcNow.AddSeconds($seconds)
  do {
    if ($app.HasExited) { throw "App exited ($($app.ExitCode))" }
    $app.Refresh()
    $window = [System.Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
    $items = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($item in $items) {
      if ($item.Current.Name -notmatch $pattern) { continue }
      if ($type -eq 'Action') {
        if ($item.GetSupportedPatterns().ProgrammaticName -match 'InvokePattern|TogglePattern|SelectionItemPattern') { return $item }
      } elseif (!$type -or $item.Current.ControlType.ProgrammaticName -eq "ControlType.$type") { return $item }
    }
    Start-Sleep -Milliseconds 300
  } while ([DateTime]::UtcNow -lt $deadline)
  Write-Host "Controls found $($items.Count)"
  $items | Select-Object -First 50 | ForEach-Object { Write-Host $_.Current.ControlType.ProgrammaticName $_.Current.Name }
  throw "Control missing: $pattern ($type)"
}
function Invoke-Control([string]$pattern, [string]$type = 'Button') {
  Write-Host "Looking for $pattern"
  $element = Find-Control $pattern $type
  $patterns = @{
    Invoke = [System.Windows.Automation.InvokePattern]::Pattern
    SelectionItem = [System.Windows.Automation.SelectionItemPattern]::Pattern
    Toggle = [System.Windows.Automation.TogglePattern]::Pattern
  }
  foreach ($name in 'Invoke','SelectionItem','Toggle') {
    $patternId = $patterns[$name]
    $action = $null
    if ($element.TryGetCurrentPattern($patternId, [ref]$action)) {
      switch ($name) {
        Invoke { $action.Invoke() }
        SelectionItem { $action.Select() }
        Toggle { $action.Toggle() }
      }
      Start-Sleep -Milliseconds 500
      return
    }
  }
  throw "Cannot activate $pattern"
}
function Set-Control([string]$pattern, [string]$value, [string]$type = 'Edit') {
  Write-Host "Looking for $pattern"
  $element = Find-Control $pattern $type
  $element.SetFocus()
  $element.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($value)
  Start-Sleep -Milliseconds 500
}
function Save-Window([string]$name) {
  $rect = $window.Current.BoundingRectangle
  $bitmap = [System.Drawing.Bitmap]::new([int]$rect.Width, [int]$rect.Height)
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $dc = $graphics.GetHdc()
  try { $ok = [Capture]::PrintWindow($app.MainWindowHandle, $dc, 2) }
  finally { $graphics.ReleaseHdc($dc); $graphics.Dispose() }
  if (!$ok) { throw 'Window capture failed' }
  $bitmap.Save("$pwd/smoke-shots/$name.png", [System.Drawing.Imaging.ImageFormat]::Png)
  $bitmap.Dispose()
  Write-Host "Rendered $name"
}
$app = Start-Process $exe.FullName -PassThru
try {
  if (!$app.WaitForInputIdle(30000)) { throw 'No application window' }
  Start-Sleep -Seconds 10
  $app.Refresh()
  Write-Host "Title $($app.MainWindowTitle) window $($app.MainWindowHandle)"
  $window = [System.Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
  Invoke-Control '^导入配置'
  Invoke-Control '^粘贴文本'
  Set-Control '.*' @'
[General]
dns-server = system
[Proxy Group]
DemoExit = select,DIRECT,REJECT
[Rule]
DOMAIN,media.example.invalid,DemoExit
DOMAIN,ads.example.invalid,REJECT
FINAL,DIRECT
'@
  Invoke-Control '识别并导入'
  $next = Find-Control '^(导入并开始编辑|拓扑)$'
  if ($next.Current.Name -eq '导入并开始编辑') { Invoke-Control '导入并开始编辑' }
  Invoke-Control '^分流$' TabItem
  $null = Find-Control 'media.example.invalid'
  Save-Window '01-routes'
  Invoke-Control '^拓扑$' TabItem
  $null = Find-Control 'DemoExit'
  Start-Sleep -Seconds 1
  Save-Window '02-topology'
  Invoke-Control '^命令面板'
  Set-Control '搜索命令|命令面板' 'Agent 接入' ComboBox
  Invoke-Control '^Agent 接入' ListItem
  Invoke-Control '^允许 Agent 访问当前项目' Action
  $null = Find-Control '运行中 ·'
  node scripts/windows-smoke.cjs
  if ($LASTEXITCODE) { throw 'MCP validation failed' }
  Invoke-Control '^允许 Agent 访问当前项目' Action
  Invoke-Control '^关闭$'
  Invoke-Control '^导出$'
  $null = Find-Control '关闭导出对话框'
  Save-Window '03-export'
  $core = Get-ChildItem core -Recurse -Filter 'mihomo*.exe' | Select-Object -First 1
  & $core.FullName -t -d "$env:RUNNER_TEMP" -f "$env:RUNNER_TEMP/smoke.yaml"
  if ($LASTEXITCODE -or $app.HasExited) { throw 'Invalid export or application crash' }
} finally {
  if (!$app.HasExited) { Stop-Process -Id $app.Id -Force }
}
