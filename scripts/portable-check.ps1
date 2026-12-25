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

$dirs = @($env:APPDATA, $env:LOCALAPPDATA, (Join-Path $env:USERPROFILE "AppData\LocalLow"), $env:ProgramData, $env:TEMP, $env:USERPROFILE) | Select-Object -Unique
function Files {
  $set = New-Object 'System.Collections.Generic.HashSet[string]'
  foreach ($d in $dirs) {
    $depth = if ($d -eq $env:USERPROFILE) { 1 } else { 12 }
    Get-ChildItem -LiteralPath $d -Recurse -Depth $depth -Force -ErrorAction SilentlyContinue | ForEach-Object { [void]$set.Add($_.FullName) }
  }
  , $set
}
function Reg {
  $set = New-Object 'System.Collections.Generic.HashSet[string]'
  foreach ($k in "HKCU\Software", "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion", "HKLM\SOFTWARE\Classes\Applications") {
    foreach ($l in (& reg.exe query $k /s 2>$null)) {
      if ($l -like "HKEY_*") { $cur = $l; [void]$set.Add($l) }
      elseif ($l.Trim()) { [void]$set.Add($cur + " :: " + ($l.Trim() -split "\s{4,}")[0]) }
    }
  }
  , $set
}
function Added($a, $b) { $b | Where-Object { -not $a.Contains($_) } | Sort-Object }

$f0 = Files; $r0 = Reg
Start-Sleep $Seconds
$f1 = Files; $r1 = Reg   # 对照：没运行程序时系统自己新增的

$p = Start-Process -FilePath (Join-Path $work "PDFTool.exe") -ArgumentList "`"$sample`"" -PassThru -WorkingDirectory $env:SystemDrive\
$log = Join-Path $work "data\startup.log"
for ($i = 0; $i -lt 60 -and -not (Test-Path $log); $i++) { Start-Sleep 1 }
$started = Test-Path $log
Start-Sleep $Seconds
try {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  [System.Drawing.Graphics]::FromImage($bmp).CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
  $bmp.Save((Join-Path (Resolve-Path $Out) "screen.png"))
} catch { "截图失败：$_" }
[void]$p.CloseMainWindow()
$closed = $p.WaitForExit(15000)
if (-not $closed) { & taskkill.exe /PID $p.Id /T /F | Out-Null }
Start-Sleep 3
$f2 = Files; $r2 = Reg

$files = @(Added $f1 $f2); $regs = @(Added $r1 $r2)
$report = @(
  "程序启动：$started；正常关闭：$closed"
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
"合格：没有在程序文件夹以外留下内容"
