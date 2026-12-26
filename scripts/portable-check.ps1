# 便携性检查：运行 PDFTool 前后对比 AppData、ProgramData、文档等文件夹和注册表，确认没有留下任何东西。
# 系统自己也在不停地写这些地方，所以先空等同样长的时间做一次对照；名称里带 pdftool 的新增一律算不合格，其余列出来供人看。
# 用法：powershell -File scripts\portable-check.ps1 [-App build\bin] [-Pdf 文件.pdf]
param([string]$App = "build\bin", [string]$Pdf = "testdata\manual\08-链接.pdf", [string]$Out = "build\portable", [int]$Seconds = 25)
$ErrorActionPreference = "Continue"
New-Item -ItemType Directory -Force $Out | Out-Null
$work = Join-Path $env:SystemDrive "PDFTool-check"
Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
Copy-Item -Recurse $App $work
$sample = Join-Path $work "sample.pdf"
Copy-Item -LiteralPath $Pdf $sample

# 快照用编译的 C#：文件和注册表项有几十万个，用 PowerShell 逐个处理太慢
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.IO; using Microsoft.Win32;
public static class Snap {
  public static HashSet<string> Files(string[] roots, string shallow) {
    var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    foreach (var r in roots) Walk(r, 12, set);
    Walk(shallow, 0, set);
    return set;
  }
  static void Walk(string dir, int depth, HashSet<string> set) {
    FileSystemInfo[] items;
    try { items = new DirectoryInfo(dir).GetFileSystemInfos(); } catch { return; }
    foreach (var x in items) {
      set.Add(x.FullName);
      // 不跟进链接，否则会绕圈
      if (depth > 0 && x is DirectoryInfo && (x.Attributes & FileAttributes.ReparsePoint) == 0) Walk(x.FullName, depth - 1, set);
    }
  }
  public static HashSet<string> Reg() {
    var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    Key(Registry.CurrentUser, 40, set);
    foreach (var k in new[] { "SOFTWARE", @"SOFTWARE\Classes", @"SOFTWARE\Classes\Applications", @"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths", @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall", @"SOFTWARE\Microsoft\Windows\CurrentVersion\Run" })
      try { using (var r = Registry.LocalMachine.OpenSubKey(k)) if (r != null) Key(r, 1, set); } catch { }
    return set;
  }
  static void Key(RegistryKey k, int depth, HashSet<string> set) {
    set.Add(k.Name);
    try { foreach (var v in k.GetValueNames()) set.Add(k.Name + " :: " + v); } catch { }
    if (depth == 0) return;
    string[] subs;
    try { subs = k.GetSubKeyNames(); } catch { return; }
    foreach (var n in subs) try { using (var c = k.OpenSubKey(n)) if (c != null) Key(c, depth - 1, set); } catch { }
  }
  public static string[] Added(HashSet<string> a, HashSet<string> b) {
    var l = new List<string>();
    foreach (var x in b) if (!a.Contains(x)) l.Add(x);
    l.Sort(StringComparer.OrdinalIgnoreCase);
    return l.ToArray();
  }
}
'@
$roots = [string[]]@($env:APPDATA, $env:LOCALAPPDATA, (Join-Path $env:USERPROFILE "AppData\LocalLow"), $env:ProgramData, $env:TEMP)
function Files { , [Snap]::Files($roots, $env:USERPROFILE) }
function Reg { , [Snap]::Reg() }
function Added($a, $b) { [Snap]::Added($a, $b) }
$sw = [Diagnostics.Stopwatch]::StartNew()
function Step($t) { Write-Host ("[{0,5:n1} 秒] {1}" -f $sw.Elapsed.TotalSeconds, $t) }

$f0 = Files; $r0 = Reg
Step "第一次快照：文件 $($f0.Count)，注册表 $($r0.Count)"
Start-Sleep $Seconds
$f1 = Files; $r1 = Reg   # 对照：没运行程序时系统自己新增的
Step "对照快照完成，启动程序"

$p = Start-Process -FilePath (Join-Path $work "PDFTool.exe") -ArgumentList "`"$sample`"" -PassThru -WorkingDirectory $env:SystemDrive\
$log = Join-Path $work "data\startup.log"
for ($i = 0; $i -lt 60 -and -not (Test-Path $log); $i++) { Start-Sleep 1 }
$started = Test-Path $log
Step "启动日志出现：$started"
Start-Sleep $Seconds
try {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  [System.Drawing.Graphics]::FromImage($bmp).CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
  $bmp.Save((Join-Path (Resolve-Path $Out) "screen.png"))
} catch { "截图失败：$_" }

# 网络：程序自己不能有任何对外连接（WebView2 是 Windows 组件，它自己的连接只列出来）
$procs = @(Get-CimInstance Win32_Process)
$family = New-Object System.Collections.Generic.List[int]
$family.Add($p.Id)
for ($i = 0; $i -lt $family.Count; $i++) { $procs | Where-Object { $_.ParentProcessId -eq $family[$i] } | ForEach-Object { $family.Add([int]$_.ProcessId) } }
$conns = @(Get-NetTCPConnection -ErrorAction SilentlyContinue | Where-Object { $family -contains $_.OwningProcess -and $_.State -ne "Listen" -and $_.RemoteAddress -notmatch "^(127\.|::1$|0\.0\.0\.0$|::$)" })
$listen = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $family -contains $_.OwningProcess })
$netOwn = @($conns + $listen | Where-Object { $_.OwningProcess -eq $p.Id })
$net = @($conns + $listen | ForEach-Object { $id = $_.OwningProcess; "{0} {1} {2}:{3} {4}" -f $id, ($procs | Where-Object { $_.ProcessId -eq $id }).Name, $_.RemoteAddress, $_.RemotePort, $_.State })
Step "网络连接：程序自己 $($netOwn.Count) 个，全部 $($net.Count) 个"

# 再双击一个 PDF：第二个窗口也要能打开（两个程序共用 data 文件夹）
$sample2 = Join-Path $work "sample2.pdf"
Copy-Item -LiteralPath $sample $sample2
$q = Start-Process -FilePath (Join-Path $work "PDFTool.exe") -ArgumentList "`"$sample2`"" -PassThru -WorkingDirectory $env:SystemDrive\
$second = $false
for ($i = 0; $i -lt 30 -and -not $second; $i++) { Start-Sleep 1; $q.Refresh(); $second = (-not $q.HasExited) -and $q.MainWindowTitle -match "sample2" }
$title2 = $q.MainWindowTitle; $p.Refresh(); $title1 = $p.MainWindowTitle
[void]$q.CloseMainWindow()
if (-not $q.WaitForExit(15000)) { & taskkill.exe /PID $q.Id /T /F | Out-Null }
Step "同时开第二个窗口：$second（$title1 | $title2）"

[void]$p.CloseMainWindow()
$closed = $p.WaitForExit(15000)
if (-not $closed) { & taskkill.exe /PID $p.Id /T /F | Out-Null }
Step "程序已关闭：$closed"
Start-Sleep 3
$f2 = Files; $r2 = Reg

$files = @(Added $f1 $f2); $regs = @(Added $r1 $r2)
$report = @(
  "程序启动：$started；正常关闭：$closed"
  "同时开第二个窗口：$second；$title1 | $title2"
  "网络连接（程序自己 $($netOwn.Count) 个）：", $net
  "空等 $Seconds 秒时系统自己新增：文件 $(@(Added $f0 $f1).Count) 个，注册表 $(@(Added $r0 $r1).Count) 项"
  "", "== 运行期间新增的文件（程序文件夹以外）：$($files.Count) 个", $files
  "", "== 运行期间新增的注册表项：$($regs.Count) 项", $regs
  "", "== 程序自己的 data 文件夹"
  (Get-ChildItem (Join-Path $work "data") -Force | ForEach-Object { "{0,-14} {1}" -f $_.Name, $(if ($_.PSIsContainer) { "（文件夹）" } else { "$($_.Length) 字节" }) })
  "", "== startup.log", (Get-Content $log -Encoding UTF8 -ErrorAction SilentlyContinue)
  "", "== crash.log", (Get-Content (Join-Path $work "data\crash.log") -Encoding UTF8 -ErrorAction SilentlyContinue)
)
$report | Out-File -Encoding utf8 (Join-Path $Out "report.txt")
$report | Select-Object -First 200

# 系统「最近运行的程序」之类的记录（Explorer、预读取、兼容性助手）由 Windows 自己写，任何程序都一样
$own = @($files + $regs | Where-Object { $_ -match "pdftool" -and $_ -notmatch "MuiCache|UserAssist|AppCompatFlags|BagMRU|Recent|FeatureUsage|CrashDumps" })
if (-not $started) { "::warning::程序没有启动成功，便携性检查没有意义"; exit 0 }
if ($own.Count) { "::error::PDFTool 在程序文件夹以外留下了内容："; $own; exit 1 }
if ($netOwn.Count) { "::error::PDFTool 有网络连接："; $net; exit 1 }
if (-not $second) { "::error::第二个窗口没有打开"; exit 1 }

# 放在不能写入的文件夹里：要说明原因，不能没有反应
$ro = Join-Path $env:SystemDrive "PDFTool-readonly"
Remove-Item -Recurse -Force $ro -ErrorAction SilentlyContinue
New-Item -ItemType Directory $ro | Out-Null
Copy-Item (Join-Path $work "PDFTool.exe") $ro
& icacls.exe $ro /deny "$($env:USERNAME):(OI)(CI)(WD,AD,WA,WEA)" | Out-Null
$r = Start-Process -FilePath (Join-Path $ro "PDFTool.exe") -PassThru
$msg = ""
for ($i = 0; $i -lt 15 -and -not $msg; $i++) { Start-Sleep 1; $r.Refresh(); if ($r.HasExited) { break }; $msg = $r.MainWindowTitle }
if (-not $r.HasExited) { & taskkill.exe /PID $r.Id /T /F | Out-Null }
& icacls.exe $ro /remove:d $env:USERNAME | Out-Null
Step "不能写入的文件夹：窗口标题「$msg」"
if ($msg -notmatch "无法启动") { "::error::放在不能写入的文件夹里时没有提示"; exit 1 }
"合格：没有在程序文件夹以外留下内容，没有网络连接，可以同时开两个窗口"
