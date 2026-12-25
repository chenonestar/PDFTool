# 启动测速：在 Windows 上反复启动 PDFTool，比较冷、热启动和不同 WebView2 参数的用时（读 data/startup.log）。
# 「冷」= 结束所有 WebView2 进程，并清空系统的磁盘缓存，接近刚开机的状态。需要管理员权限，只在构建机上用。
param([string]$App = "build\bin", [int]$Rounds = 7)
$ErrorActionPreference = "Continue"
Add-Type -TypeDefinition @'
using System; using System.IO; using System.Threading; using System.Runtime.InteropServices;
public static class Cold {
  [DllImport("ntdll.dll")] static extern int NtSetSystemInformation(int cls, ref int info, int len);
  [DllImport("ntdll.dll")] static extern int RtlAdjustPrivilege(int priv, bool enable, bool thread, out bool old);
  // 13 = SeProfileSingleProcess，5 = SeIncreaseQuota；3 写回已修改的页，4 清备用列表（磁盘缓存）。
  // 不清各进程的工作集：那会让整个系统都去读盘，比真的刚开机还慢，结果也乱
  public static string Purge() {
    bool o; RtlAdjustPrivilege(13, true, false, out o); RtlAdjustPrivilege(5, true, false, out o);
    string s = "";
    foreach (int c in new[] { 3, 4 }) { int x = c; s += NtSetSystemInformation(80, ref x, 4).ToString("x") + " "; }
    return s;
  }
  // 在后台按顺序整块读文件（几个文件同时读），返回时不等待；Report 等它们读完并给出用时
  static Thread[] ts = new Thread[0]; static string rep = "";
  public static void PreRead(string[] files) {
    rep = ""; ts = new Thread[files.Length]; var sw = System.Diagnostics.Stopwatch.StartNew();
    for (int i = 0; i < files.Length; i++) {
      string f = files[i];
      ts[i] = new Thread(() => {
        long n = 0; var buf = new byte[1 << 20];
        try { using (var s = new FileStream(f, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1, FileOptions.SequentialScan)) { int k; while ((k = s.Read(buf, 0, buf.Length)) > 0) n += k; } } catch (Exception e) { lock (ts) rep += e.Message; }
        lock (ts) rep += string.Format(" {0} {1}MB {2:n2}s", Path.GetFileName(f), n >> 20, sw.Elapsed.TotalSeconds);
      });
      ts[i].Start();
    }
  }
  public static string Report() { foreach (var t in ts) t.Join(); ts = new Thread[0]; var r = rep; rep = ""; return r; }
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
function Run([string]$name, [bool]$cold, [string]$flags, [bool]$fresh, [string[]]$pre = @(), [switch]$tree) {
  KillAll
  if ($fresh) { Remove-Item -Recurse -Force (Join-Path $data "webview") -ErrorAction SilentlyContinue }
  if ($cold) { $r = [Cold]::Purge(); if ($r -ne "0 0 ") { "清缓存返回 $r" }; Start-Sleep 1 }
  Remove-Item $log -ErrorAction SilentlyContinue
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $flags
  if ($pre.Count) { [Cold]::PreRead($pre) }
  $p = Start-Process $exe -PassThru -WorkingDirectory $root
  for ($i = 0; $i -lt 300 -and -not (Test-Path $log); $i++) { Start-Sleep -Milliseconds 100 }
  $line = if (Test-Path $log) { (Get-Content $log -Encoding UTF8 | Select-Object -Last 1).Substring(21) } else { "没有启动" }
  $line -match "^([\d.]+) 秒" | Out-Null
  $script:results += [pscustomobject]@{ Name = $name; Sec = [double]$Matches[1]; Line = $line }
  Write-Host ("{0,-24} {1}{2}" -f $name, $line, $(if ($pre.Count) { " 预读：" + [Cold]::Report() }))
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
$wv = Get-ChildItem "${env:ProgramFiles(x86)}\Microsoft\EdgeWebView\Application" -Directory | Where-Object { Test-Path (Join-Path $_.FullName "msedge.dll") } | Sort-Object { [version]$_.Name } | Select-Object -Last 1
"WebView2 $($wv.Name)，较大的文件："
Get-ChildItem $wv.FullName -Recurse -File | Sort-Object Length -Descending | Select-Object -First 14 | ForEach-Object { "  {0,6:n1} MB  {1}" -f ($_.Length / 1MB), $_.FullName.Substring($wv.FullName.Length + 1) }
$dll = Join-Path $wv.FullName "msedge.dll"
Run "第一次启动" $false "" $true
Run "冷" $true "" $false
# 冷启动后，浏览器各进程实际载入了哪些 WebView2 的文件
Get-Process msedgewebview2 -ErrorAction SilentlyContinue | ForEach-Object { $_.Modules } | Where-Object { $_.FileName -like "$($wv.FullName)*" } | Select-Object -Unique FileName | ForEach-Object { "  载入 " + $_.FileName.Substring($wv.FullName.Length + 1) }
# 单独读 msedge.dll 要多久（硬盘顺序读的速度）
KillAll; [void][Cold]::Purge(); [Cold]::PreRead(@($dll)); "单独预读：" + [Cold]::Report()
for ($n = 0; $n -lt $Rounds; $n++) {
  Run "冷" $true "" $false
  Run "冷，预读 msedge.dll" $true "" $false -pre @($dll)
  Run "冷，关预读功能" $true "--no-pre-read-main-dll" $false
}
Run "热" $false "" $false
KillAll
""
"== 汇总（中位数）"
$results | Group-Object Name | ForEach-Object {
  $s = @($_.Group.Sec | Sort-Object)
  "{0,-30} {1,6:n2} 秒  （{2}）" -f $_.Name, $s[[int][math]::Floor($s.Count / 2)], ($s -join "、")
}
