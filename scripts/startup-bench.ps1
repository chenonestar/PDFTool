# 启动测速：在 Windows 上反复启动 PDFTool，比较冷、热启动和不同 WebView2 参数的用时（读 data/startup.log）。
# 「冷」= 结束所有 WebView2 进程，并清空系统的磁盘缓存，接近刚开机的状态。需要管理员权限，只在构建机上用。
param([string]$App = "build\bin", [int]$Rounds = 3)
$ErrorActionPreference = "Continue"
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class Cold {
  [DllImport("ntdll.dll")] static extern int NtSetSystemInformation(int cls, ref int info, int len);
  [DllImport("ntdll.dll")] static extern int RtlAdjustPrivilege(int priv, bool enable, bool thread, out bool old);
  // 13 = SeProfileSingleProcess，5 = SeIncreaseQuota；2 清工作集，3 写回已修改的页，4 清备用列表（磁盘缓存）
  public static string Purge() {
    bool o; RtlAdjustPrivilege(13, true, false, out o); RtlAdjustPrivilege(5, true, false, out o);
    string s = "";
    foreach (int c in new[] { 2, 3, 4 }) { int x = c; s += NtSetSystemInformation(80, ref x, 4).ToString("x") + " "; }
    return s;
  }
}
'@
$root = Join-Path $env:SystemDrive "PDFTool-bench"
Remove-Item -Recurse -Force $root -ErrorAction SilentlyContinue
Copy-Item -Recurse $App $root
$exe = Join-Path $root "PDFTool.exe"; $data = Join-Path $root "data"; $log = Join-Path $data "startup.log"

function KillAll {
  Get-Process PDFTool, msedgewebview2 -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 1500
}
function Run([string]$name, [bool]$cold, [string]$flags, [bool]$fresh, [switch]$tree) {
  KillAll
  if ($fresh) { Remove-Item -Recurse -Force (Join-Path $data "webview") -ErrorAction SilentlyContinue }
  if ($cold) { $r = [Cold]::Purge(); if ($r -ne "0 0 0 ") { "清缓存返回 $r" }; Start-Sleep 1 }
  Remove-Item $log -ErrorAction SilentlyContinue
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $flags
  $p = Start-Process $exe -PassThru -WorkingDirectory $root
  for ($i = 0; $i -lt 300 -and -not (Test-Path $log); $i++) { Start-Sleep -Milliseconds 100 }
  $line = if (Test-Path $log) { (Get-Content $log -Encoding UTF8 | Select-Object -Last 1).Substring(21) } else { "没有启动" }
  $line -match "^([\d.]+) 秒" | Out-Null
  $script:results += [pscustomobject]@{ Name = $name; Sec = [double]$Matches[1]; Line = $line }
  Write-Host ("{0,-30} {1}" -f $name, $line)
  if ($tree) {
    $t0 = $p.StartTime
    Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | Sort-Object CreationDate | ForEach-Object {
      $type = if ($_.CommandLine -match "--type=(\S+)") { $Matches[1] } else { "browser" }
      if ($_.CommandLine -match "--utility-sub-type=(\S+)") { $type += " " + $Matches[1] }
      Write-Host ("    +{0:n2} 秒 {1}" -f ($_.CreationDate - $t0).TotalSeconds, $type)
    }
  }
}
$results = @()
"系统：$((Get-CimInstance Win32_OperatingSystem).Caption)；处理器 $env:NUMBER_OF_PROCESSORS 个；Defender 实时防护：$((Get-MpComputerStatus -ErrorAction SilentlyContinue).RealTimeProtectionEnabled)"
Run "第一次启动" $false "" $true -tree
Run "热启动" $false "" $false -tree
Run "冷启动" $true "" $false -tree
$variants = [ordered]@{
  "冷"                 = ""
  "冷 no-proxy"        = "--no-proxy-server"
  "冷 无后台联网"      = "--disable-background-networking --disable-component-update --disable-sync --no-first-run"
  "冷 disable-gpu"     = "--disable-gpu"
  "冷 in-process-gpu"  = "--in-process-gpu"
  "冷 关扩展"          = "--disable-extensions --disable-component-extensions-with-background-pages"
}
for ($n = 0; $n -lt $Rounds; $n++) {
  foreach ($k in $variants.Keys) { Run $k $true $variants[$k] $false }
  Run "冷，新 profile" $true "" $true
  Run "热" $false "" $false
}
KillAll
""
"== 汇总（中位数）"
$results | Group-Object Name | ForEach-Object {
  $s = @($_.Group.Sec | Sort-Object)
  "{0,-30} {1,6:n2} 秒  （{2}）" -f $_.Name, $s[[int][math]::Floor($s.Count / 2)], ($s -join "、")
}
