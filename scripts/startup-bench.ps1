# 启动测速：在 Windows 上反复启动 PDFTool，比较冷、热启动和不同 WebView2 参数的用时（读 data/startup.log）。
# 结论（2026-12，每种情况多次取中位数）：平时启动 0.5 秒左右；新文件夹第一次启动多 1 秒；清空磁盘缓存后 2～3 秒；
# 一台机器第一次用 WebView2 要 8 秒左右，时间都在 WebView2 内部。以下办法都试过，没有效果，不用再试：
# 预读 msedge.dll、--no-pre-read-main-dll、--no-proxy-server、关后台联网、--disable-gpu、--in-process-gpu、--disable-extensions。
# 「冷」= 结束所有 WebView2 进程，并清空系统的磁盘缓存，接近刚开机的状态。需要管理员权限，只在构建机上用。
param([string]$App = "build\bin", [int]$Rounds = 3, [string]$First = "")
$ErrorActionPreference = "Continue"
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System; using System.IO; using System.Drawing; using System.Drawing.Imaging; using System.Threading; using System.Runtime.InteropServices;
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
  // 盯着启动提示窗口：出现、消失的时间（相对进程创建），出现后截一张图
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindow(string cls, string title);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  static int gen; static Thread th; public static double Shown, Gone; public static bool Focus; public static string Png;
  public static void Watch(DateTime start, bool shot) {
    Shown = Gone = 0; Png = null; Focus = false; int me = ++gen;
    th = new Thread(() => {
      while (me == gen && (DateTime.Now - start).TotalSeconds < 40) {
        var h = FindWindow("PDFToolSplash", null);
        bool v = h != IntPtr.Zero && IsWindowVisible(h);
        if (v && Shown == 0) Shown = (DateTime.Now - start).TotalSeconds;
        if (v && GetForegroundWindow() == h) Focus = true;
        if (v && shot && Png == null && (DateTime.Now - start).TotalSeconds > Shown + 0.3) {
          RECT r; GetWindowRect(h, out r);
          using (var b = new Bitmap(r.R - r.L + 20, r.B - r.T + 20)) using (var g = Graphics.FromImage(b)) using (var m = new MemoryStream()) {
            g.CopyFromScreen(r.L - 10, r.T - 10, 0, 0, b.Size); b.Save(m, ImageFormat.Png); Png = Convert.ToBase64String(m.ToArray());
          }
        }
        if (!v && Shown > 0) { Gone = (DateTime.Now - start).TotalSeconds; return; }
        Thread.Sleep(15);
      }
    });
    th.IsBackground = true; th.Start();
  }
  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
  public static int ForegroundPid() { int p; GetWindowThreadProcessId(GetForegroundWindow(), out p); return p; }
  public static string Splash() { th.Join(400); return Shown == 0 ? "没有出现提示窗口" : string.Format("提示窗口 {0:n2} → {1:n2} 秒{2}", Shown, Gone, Focus ? "，抢了焦点！" : ""); }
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
function Run([string]$name, [bool]$cold, [string]$flags, [bool]$fresh, [switch]$shot, [switch]$tree) {
  KillAll
  if ($fresh) { Remove-Item -Recurse -Force (Join-Path $data "webview") -ErrorAction SilentlyContinue }
  if ($cold) { $r = [Cold]::Purge(); if ($r -ne "0 0 ") { "清缓存返回 $r" }; Start-Sleep 1 }
  Remove-Item $log -ErrorAction SilentlyContinue
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $flags
  $p = Start-Process $exe -PassThru -WorkingDirectory $root
  [Cold]::Watch($p.StartTime, $shot)
  for ($i = 0; $i -lt 300 -and -not (Test-Path $log); $i++) { Start-Sleep -Milliseconds 100 }
  $line = if (Test-Path $log) { (Get-Content $log -Encoding UTF8 | Select-Object -Last 1).Substring(21) } else { "没有启动" }
  $line -match "^([\d.]+) 秒" | Out-Null
  $script:results += [pscustomobject]@{ Name = $name; Sec = [double]$Matches[1]; Line = $line }
  Write-Host ("{0,-24} {1}{2}" -f $name, $line, " " + [Cold]::Splash() + "；主窗口在最前：" + ([Cold]::ForegroundPid() -eq $p.Id))
  if ($shot -and [Cold]::Png) { $b = [Cold]::Png; for ($i = 0; $i -lt $b.Length; $i += 2000) { "PNG:" + $b.Substring($i, [math]::Min(2000, $b.Length - $i)) } }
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
if ($First) {
  # 每台新机器只能量一次「这台机器第一次启动」。看浏览器进程在等什么：记下期间启动的服务和进程
  $svc0 = @(Get-Service | Where-Object Status -eq Running | ForEach-Object Name); $t0 = Get-Date
  $flags = $First.Trim()
  Run "第一次启动 [$First]" $false $flags.Trim() $true -tree
  "期间启动的服务：" + (@(Get-Service | Where-Object { $_.Status -eq "Running" -and $svc0 -notcontains $_.Name } | ForEach-Object Name) -join "、")
  "期间启动的进程："
  Get-CimInstance Win32_Process | Where-Object { $_.CreationDate -gt $t0 -and $_.Name -ne "msedgewebview2.exe" } | Sort-Object CreationDate | ForEach-Object { "    +{0:n2} {1} {2}" -f ($_.CreationDate - $t0).TotalSeconds, $_.Name, $(if ($_.CommandLine) { $_.CommandLine.Substring(0, [math]::Min(110, $_.CommandLine.Length)) }) }
  Run "第二次启动 [$First]" $false $First $false
  Get-PhysicalDisk | ForEach-Object { "硬盘：$($_.FriendlyName) $($_.MediaType)" }
  KillAll
  exit 0
}
Run "第一次启动" $false "" $true -shot -tree
# 第一次启动慢，是因为新文件夹里没有 WebView2 配置，还是这台机器第一次用 WebView2？
for ($n = 0; $n -lt $Rounds; $n++) {
  Run "热" $false "" $false
  Run "热，新配置" $false "" $true
  Run "冷" $true "" $false
  Run "冷，新配置" $true "" $true
}
Run "冷，新配置（截图）" $true "" $true -shot
KillAll
""
"== 汇总（中位数）"
$results | Group-Object Name | ForEach-Object {
  $s = @($_.Group.Sec | Sort-Object)
  "{0,-30} {1,6:n2} 秒  （{2}）" -f $_.Name, $s[[int][math]::Floor($s.Count / 2)], ($s -join "、")
}
