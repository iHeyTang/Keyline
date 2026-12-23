[CmdletBinding()]
param(
  [string]$InstallerPath,
  [ValidatePattern('^[0-9a-fA-F]{64}$')][string]$ExpectedInstallerSha256,
  [Alias('EvidenceDir')][string]$OutputDirectory = (Join-Path $env:RUNNER_TEMP 'keyline-v044-first-open'),
  [ValidateRange(12, 90)][int]$CaptureSeconds = 35,
  [ValidateRange(60, 500)][int]$FrameIntervalMs = 100,
  [switch]$ProbeOnboardingClick,
  [switch]$EnableWebViewCdp
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Run only on a disposable Windows GitHub-hosted runner.'
}
if ($PSVersionTable.PSEdition -ne 'Desktop') { throw 'Run this fixture with Windows PowerShell 5.1 (shell: powershell).' }
if ([System.Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0 -or -not [Environment]::UserInteractive) {
  throw 'No interactive Windows desktop. This run cannot verify the graphical installer.'
}
$appProfile = Join-Path $env:APPDATA 'dev.keyline.launcher'
$appPath = Join-Path $env:LOCALAPPDATA 'Keyline\keyline.exe'
$regPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Keyline'
if ((Test-Path $appProfile) -or (Test-Path $appPath) -or (Test-Path $regPath)) { throw 'Expected a clean Keyline profile.' }
if ((Test-Path -LiteralPath $OutputDirectory) -and @(Get-ChildItem -LiteralPath $OutputDirectory -Force).Count) { throw 'Use an empty output directory for this run.' }
[void](New-Item -ItemType Directory -Path $OutputDirectory -Force)
$trace = Join-Path $OutputDirectory 'timeline.jsonl'
$frames = Join-Path $OutputDirectory 'frames'
[void](New-Item -ItemType Directory -Path $frames)
$clock = [Diagnostics.Stopwatch]::StartNew()
function Write-Trace([string]$Kind, [hashtable]$Fields = @{}) {
  $data = [ordered]@{ elapsedMs = $clock.ElapsedMilliseconds; utc = [DateTime]::UtcNow.ToString('o'); kind = $Kind }
  foreach ($key in $Fields.Keys) { $data[$key] = $Fields[$key] }
  [IO.File]::AppendAllText($trace, ($data | ConvertTo-Json -Depth 8 -Compress) + [Environment]::NewLine)
}

# P/Invoke and UI Automation both run inside the runner's own disposable desktop.
Add-Type -AssemblyName 'System.Drawing', 'System.Windows.Forms', 'UIAutomationClient', 'UIAutomationTypes', 'WindowsBase'
Add-Type -ReferencedAssemblies 'System.dll', 'System.Core.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll' -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public static class KeylineFirstOpen {
    public delegate bool EnumCallback(IntPtr h, IntPtr data);
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X, Y; }
    public sealed class WindowInfo {
        public IntPtr Hwnd;
        public uint ProcessId;
        public string Title;
        public RECT ClientScreen;
    }
    public sealed class NativeControl {
        public IntPtr Hwnd;
        public string Name, ClassName;
        public bool IsCheckBox, Enabled;
        public RECT Screen;
    }
    public sealed class PaintSample {
        public bool InForeground;
        public bool CompleteClientCapture;
        public int Width, Height, BlueX1, BlueX2, BlueY, BlueRun, SampledColors;
        public string Saved;
    }
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumCallback cb, IntPtr d);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumCallback cb, IntPtr d);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr h);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", EntryPoint="GetWindowLongW")] static extern int GetWindowLong(IntPtr h, int index);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr h, uint message, IntPtr w,
        StringBuilder l, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr mode);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
    [DllImport("user32.dll", CharSet=CharSet.Auto)] static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);

    public static int NativeCheckboxState(IntPtr hwnd) {
        return SendMessage(hwnd, 0x00f0, IntPtr.Zero, IntPtr.Zero).ToInt32();
    }

    public static void SetDpiMode() {
        try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch (EntryPointNotFoundException) {}
        SetProcessDPIAware();
    }
    public static WindowInfo[] Windows() {
        List<WindowInfo> list = new List<WindowInfo>();
        EnumWindows(delegate(IntPtr hwnd, IntPtr data) {
            if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) return true;
            RECT client;
            if (!GetClientRect(hwnd, out client) || client.Bottom <= 0 || client.Right <= 0) return true;
            POINT origin = new POINT();
            if (!ClientToScreen(hwnd, ref origin)) return true;
            StringBuilder name = new StringBuilder(512);
            GetWindowText(hwnd, name, name.Capacity);
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            client.Left += origin.X; client.Right += origin.X;
            client.Top += origin.Y; client.Bottom += origin.Y;
            list.Add(new WindowInfo { Hwnd=hwnd, Title=name.ToString(), ProcessId=pid, ClientScreen=client });
            return true;
        }, IntPtr.Zero);
        return list.ToArray();
    }
    public static NativeControl[] Controls(IntPtr parent) {
        var items = new List<NativeControl>();
        EnumChildWindows(parent, delegate(IntPtr hwnd, IntPtr data) {
            if (!IsWindowVisible(hwnd)) return true;
            var cls = new StringBuilder(128);
            GetClassName(hwnd, cls, cls.Capacity);
            var kind = cls.ToString();
            if (kind != "Button" && kind != "Static") return true;
            RECT bounds;
            if (!GetWindowRect(hwnd, out bounds) || bounds.Right <= bounds.Left || bounds.Bottom <= bounds.Top) return true;
            var name = new StringBuilder(512);
            IntPtr copied;
            if (SendMessageTimeout(hwnd, 0x000d, new IntPtr(name.Capacity), name, 0x0002, 150, out copied) == IntPtr.Zero)
                GetWindowText(hwnd, name, name.Capacity);
            int style = GetWindowLong(hwnd, -16) & 0xf;
            items.Add(new NativeControl { Hwnd=hwnd, Name=name.ToString(), ClassName=kind, Enabled=IsWindowEnabled(hwnd), Screen=bounds,
                IsCheckBox=kind=="Button" && (style==2 || style==3 || style==5 || style==6) });
            return true;
        }, IntPtr.Zero);
        return items.ToArray();
    }
    static bool Foreground(IntPtr hwnd) {
        IntPtr fg = GetForegroundWindow();
        return fg == hwnd || GetAncestor(fg, 2) == hwnd;
    }
    public static void Click(IntPtr hwnd, int x, int y) {
        POINT pt; pt.X=x; pt.Y=y;
        for (int attempt=0; attempt<24; ++attempt) {
            if (!Foreground(hwnd)) SetForegroundWindow(hwnd);
            if (CanClick(hwnd, pt)) {
                if (!SetCursorPos(x, y)) throw new InvalidOperationException("Cannot position cursor on runner desktop.");
                if (CanClick(hwnd, pt)) {
                    mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
                    mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
                    return;
                }
            }
            System.Threading.Thread.Sleep(75);
        }
        throw new InvalidOperationException("Named installer button did not become safe to click in the foreground.");
    }
    static bool CanClick(IntPtr hwnd, POINT pt) {
        IntPtr target = WindowFromPoint(pt);
        return Foreground(hwnd) && (target == hwnd || GetAncestor(target, 2) == hwnd);
    }
    public static PaintSample Capture(WindowInfo w, string path, bool accent) {
        RECT c=w.ClientScreen;
        Rectangle rect=Rectangle.FromLTRB(c.Left,c.Top,c.Right,c.Bottom);
        Rectangle visible=Rectangle.Intersect(rect,SystemInformation.VirtualScreen);
        PaintSample result=new PaintSample { InForeground=Foreground(w.Hwnd), CompleteClientCapture=rect==visible,
            Width=rect.Width, Height=rect.Height, BlueX1=-1, BlueX2=-1, BlueY=-1 };
        if (!result.InForeground || !result.CompleteClientCapture || visible.Width<=0 || visible.Height<=0) return result;
        using (Bitmap image=new Bitmap(rect.Width,rect.Height,PixelFormat.Format24bppRgb)) {
            using (Graphics g=Graphics.FromImage(image)) g.CopyFromScreen(rect.Location,Point.Empty,rect.Size,CopyPixelOperation.SourceCopy);
            if (accent) ScanBlue(image, w.Hwnd, result);
            if (!String.IsNullOrEmpty(path)) { image.Save(path, ImageFormat.Png); result.Saved=System.IO.Path.GetFileName(path); }
        }
        return result;
    }
    public static int ChangedPixels(string before, string after, RECT screen, int left, int top, int right, int bottom) {
        using (Bitmap first=new Bitmap(before))
        using (Bitmap second=new Bitmap(after)) {
            if (first.Size != second.Size) return -1;
            Rectangle rect=Rectangle.FromLTRB(left-screen.Left,top-screen.Top,right-screen.Left,bottom-screen.Top);
            Rectangle bounds=new Rectangle(Point.Empty,first.Size);
            if (rect.Width<=0 || rect.Height<=0 || !bounds.Contains(rect)) return -1;
            int changed=0;
            for (int y=rect.Top; y<rect.Bottom; ++y) {
                for (int x=rect.Left; x<rect.Right; ++x) {
                    Color a=first.GetPixel(x,y), b=second.GetPixel(x,y);
                    if (Math.Abs(a.R-b.R)+Math.Abs(a.G-b.G)+Math.Abs(a.B-b.B)>=90) ++changed;
                }
            }
            return changed;
        }
    }
    static void ScanBlue(Bitmap image, IntPtr hwnd, PaintSample result) {
        double dpi=1; try { dpi=Math.Max(1.0,GetDpiForWindow(hwnd)/96.0); } catch(EntryPointNotFoundException) {}
        int centerX=image.Width/2, centerY=image.Height/2;
        int left=Math.Max(0,centerX-(int)(61*dpi)), top=Math.Max(0,centerY+(int)(32*dpi));
        int width=Math.Min(image.Width-left,(int)(122*dpi)), height=Math.Min(image.Height-top,(int)(102*dpi));
        if (width<=0 || height<=0) return;
        Rectangle area=new Rectangle(left,top,width,height);
        BitmapData locked=image.LockBits(area,ImageLockMode.ReadOnly,PixelFormat.Format24bppRgb);
        int maxRun=(int)Math.Ceiling(47*dpi);
        HashSet<int> colors=new HashSet<int>();
        int[] first=new int[height], last=new int[height];
        for(int y=0;y<height;++y) { first[y]=-1; last[y]=-1; }
        try {
            byte[] row=new byte[width*3];
            for(int y=0;y<height;++y) {
                Marshal.Copy(IntPtr.Add(locked.Scan0,y*locked.Stride),row,0,row.Length);
                int runStart=-1;
                for(int x=0;x<=width;++x) {
                    bool blue=false;
                    if(x<width) {
                        int b=row[3*x],g=row[3*x+1],r=row[3*x+2];
                        if(x%12==0 && y%5==0) colors.Add((r<<16)|(g<<8)|b);
                        blue=b>=175 && b-r>=45 && b-g>=18 && g-r>=10;
                    }
                    if(blue && runStart<0) runStart=x;
                    if(!blue && runStart>=0) {
                        int run=x-runStart;
                        if(run>=3 && run<=maxRun && (first[y]<0 || run>last[y]-first[y]+1)) { first[y]=runStart; last[y]=x-1; }
                        runStart=-1;
                    }
                }
            }
        } finally { image.UnlockBits(locked); }
        result.SampledColors=colors.Count;
        for(int y=0;y+1<height;++y) {
            if(first[y]<0 || first[y+1]<0 || Math.Abs(first[y]-first[y+1])>2 || Math.Abs(last[y]-last[y+1])>2) continue;
            int run=last[y]-first[y]+1;
            if(run>result.BlueRun) { result.BlueRun=run; result.BlueX1=left+first[y]; result.BlueX2=left+last[y]; result.BlueY=top+y; }
        }
    }
}
'@
[KeylineFirstOpen]::SetDpiMode()

function Find-AppWindow([string]$ProcessName, [string]$TitlePattern = '.+') {
  $ids = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
  if (-not $ids.Count) { return $null }
  return [KeylineFirstOpen]::Windows() | Where-Object { $_.ProcessId -in $ids -and $_.Title -match $TitlePattern } | Select-Object -First 1
}
function Capture-Png($Window, [string]$Filename) {
  $result = [KeylineFirstOpen]::Capture($Window, (Join-Path $OutputDirectory $Filename), $false)
  Write-Trace 'milestone-screenshot' @{ file = $result.Saved; title = $Window.Title; foreground = $result.InForeground; complete = $result.CompleteClientCapture }
}
function Get-KeylineWindows {
  $ids = @(Get-Process -Name 'keyline','keyline-setup','Keyline-Setup-v0.4.4' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
  return [KeylineFirstOpen]::Windows() | Where-Object { $_.ProcessId -in $ids } | ForEach-Object { @{ title = $_.Title; pid = $_.ProcessId } }
}
function Find-Button([IntPtr]$Hwnd, [string[]]$Names) {
  $parent = [System.Windows.Automation.AutomationElement]::FromHandle($Hwnd)
  if ($null -eq $parent) { return $null }
  foreach ($name in $Names) {
    $conditions = [System.Windows.Automation.Condition[]]@(
      [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, $name),
      [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
    )
    $filter = [System.Windows.Automation.AndCondition]::new($conditions)
    $element = $parent.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $filter)
    if ($null -ne $element -and $element.Current.IsEnabled -and -not $element.Current.IsOffscreen) { return $element }
  }
  return $null
}
function Find-OnboardingChoice([IntPtr]$Hwnd) {
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($Hwnd)
  if ($null -eq $root) { return $null }
  $buttonType = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
  foreach ($element in $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $buttonType)) {
    $name = ([string]$element.Current.Name).Trim()
    if (($name.StartsWith('Connect another AI tool', [StringComparison]::Ordinal) -or
        $name.StartsWith('连接其他 AI 工具', [StringComparison]::Ordinal)) -and
        $element.Current.IsEnabled -and !$element.Current.IsOffscreen) { return $element }
  }
  return $null
}

function Find-OnboardingToolsHeading([IntPtr]$Hwnd) {
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($Hwnd)
  if ($null -eq $root) { return $null }
  foreach ($name in @('Choose an AI tool', '选择 AI 工具')) {
    $condition = [System.Windows.Automation.PropertyCondition]::new(
      [System.Windows.Automation.AutomationElement]::NameProperty, $name)
    $element = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition)
    if ($null -ne $element -and !$element.Current.IsOffscreen) { return $element }
  }
  return $null
}

function Invoke-OnboardingClickProbe($Workspace, [long]$AfterClick) {
  $before = Join-Path $OutputDirectory 'onboarding-before-click.png'
  $after = Join-Path $OutputDirectory 'onboarding-after-click.png'
  $choice = $null
  while ($clock.ElapsedMilliseconds -lt $AfterClick + 9000) {
    try { $choice = Find-OnboardingChoice $Workspace.Hwnd } catch {
      Write-Trace 'onboarding-uia-retry' @{ errorType=$_.Exception.GetType().Name; afterOpenMs=$clock.ElapsedMilliseconds-$AfterClick }
    }
    if ($null -ne $choice) { break }
    Start-Sleep -Milliseconds 180
  }
  if ($null -eq $choice) {
    Write-Trace 'onboarding-choice-missing' @{ afterOpenMs=$clock.ElapsedMilliseconds-$AfterClick }
    [void][KeylineFirstOpen]::Capture($Workspace, $before, $false)
    return $false
  }
  $bounds = $choice.Current.BoundingRectangle
  if ($bounds.IsEmpty -or $bounds.Width -le 0 -or $bounds.Height -le 0) { return $false }
  if ($null -ne (Find-OnboardingToolsHeading $Workspace.Hwnd)) { return $false }
  $name = $choice.Current.Name
  $x = [int][Math]::Round($bounds.X + $bounds.Width / 2)
  $y = [int][Math]::Round($bounds.Y + $bounds.Height / 2)
  $initial = [KeylineFirstOpen]::Capture($Workspace, $before, $false)
  if (!$initial.Saved) { return $false }
  [KeylineFirstOpen]::Click($Workspace.Hwnd, $x, $y)
  $clickedAt = $clock.ElapsedMilliseconds
  Write-Trace 'onboarding-choice-clicked' @{ name=$name; x=$x; y=$y; pid=$Workspace.ProcessId;
    afterOpenMs=$clickedAt-$AfterClick; before=$initial.Saved }

  $headingSeen = $false
  $changed = -1
  while ($clock.ElapsedMilliseconds -lt $AfterClick + 12500) {
    $heading = $null
    try { $heading = Find-OnboardingToolsHeading $Workspace.Hwnd } catch {
      Write-Trace 'onboarding-uia-retry' @{ errorType=$_.Exception.GetType().Name; afterOpenMs=$clock.ElapsedMilliseconds-$AfterClick }
    }
    if ($null -ne $heading) {
      $headingSeen = $true
      $headingBounds = $heading.Current.BoundingRectangle
      if (!$headingBounds.IsEmpty -and $headingBounds.Width -gt 0 -and $headingBounds.Height -gt 0) {
        $current = [KeylineFirstOpen]::Capture($Workspace, $after, $false)
        if ($current.Saved) {
          $changed = [KeylineFirstOpen]::ChangedPixels($before, $after, $Workspace.ClientScreen,
            [int][Math]::Floor($headingBounds.Left), [int][Math]::Floor($headingBounds.Top),
            [int][Math]::Ceiling($headingBounds.Right), [int][Math]::Ceiling($headingBounds.Bottom))
          if ($changed -ge 40) {
            Write-Trace 'onboarding-tools-painted' @{ heading=$heading.Current.Name; changedHeadingPixels=$changed;
              afterOpenMs=$clock.ElapsedMilliseconds-$AfterClick; afterInputMs=$clock.ElapsedMilliseconds-$clickedAt; after=$current.Saved }
            return $true
          }
        }
      }
    }
    Start-Sleep -Milliseconds 180
  }
  [void][KeylineFirstOpen]::Capture($Workspace, $after, $false)
  Write-Trace 'onboarding-tools-not-painted' @{ headingSeen=$headingSeen; changedHeadingPixels=$changed;
    afterOpenMs=$clock.ElapsedMilliseconds-$AfterClick }
  return $false
}

function Clean-ControlName([string]$Name) {
  return ($Name -replace '\s*\(&[A-Za-z]\)', '' -replace '&','').Trim()
}
function Find-NativeControl([IntPtr]$Hwnd, $Type, [string[]]$Names) {
  $check = $Type -eq [System.Windows.Automation.ControlType]::CheckBox
  return [KeylineFirstOpen]::Controls($Hwnd) | Where-Object {
    $_.ClassName -eq 'Button' -and $_.Enabled -and $_.IsCheckBox -eq $check -and (Clean-ControlName $_.Name) -in $Names
  } | Select-Object -First 1
}
function Trace-NativeControls($Window, [string]$Kind, [int]$Step) {
  $controls = @([KeylineFirstOpen]::Controls($Window.Hwnd) | ForEach-Object {
    @{ className=$_.ClassName; name=$_.Name; enabled=$_.Enabled; checkbox=$_.IsCheckBox }
  })
  Write-Trace $Kind @{ seq=$Step; title=$Window.Title; pid=$Window.ProcessId; controls=$controls }
}
function Click-VisibleControl($Window, $Item, [string]$EventName) {
  $bounds = $Item.Screen
  $x = [int][Math]::Round(($bounds.Left + $bounds.Right) / 2)
  $y = [int][Math]::Round(($bounds.Top + $bounds.Bottom) / 2)
  [KeylineFirstOpen]::Click($Window.Hwnd, $x, $y)
  Write-Trace $EventName @{ title = $Window.Title; control = $Item.Name; hwnd = "$($Window.Hwnd)"; pid = $Window.ProcessId; x = $x; y = $y }
}
function Get-RunCheckboxState($Element) {
  switch ([KeylineFirstOpen]::NativeCheckboxState($Element.Hwnd)) {
    0 { return 'Off' }
    1 { return 'On' }
    default { return 'Unknown' }
  }
}
function Find-NsisWindow([int]$InstallerPid) {
  return [KeylineFirstOpen]::Windows() | Where-Object {
    $_.ProcessId -eq $InstallerPid -and $_.Title -match '^(Keyline (Setup|Installer)|Keyline 安装|安装 Keyline)'
  } | Select-Object -First 1
}
function Set-StartupPetControl {
  if ($env:KEYLINE_QA_DISABLE_STARTUP_PET -ne '1') { return }
  if (Test-Path -LiteralPath $appProfile) { throw 'This comparison requires a fresh Keyline profile before launch' }
  New-Item -ItemType Directory -Path $appProfile | Out-Null
  [IO.File]::WriteAllText((Join-Path $appProfile 'desktop-pet.json'), '{"showOnStartup":false}')
  Write-Trace 'startup-pet-test-setting' @{ enabled=$false }
}
function Run-NsisWizard([int]$InstallerPid) {
  $buttonType = [System.Windows.Automation.ControlType]::Button
  $checkboxType = [System.Windows.Automation.ControlType]::CheckBox
  $next = @('Next >', 'Next', '下一步 >', '下一步')
  $installNames = @('Install', '安装')
  $finishNames = @('Finish', '完成')
  $runNames = @('Run Keyline','Launch Keyline','Start Keyline','Open Keyline','Run Keyline 0.4.4','Launch Keyline 0.4.4',
    '运行 Keyline','启动 Keyline','打开 Keyline','运行 Keyline 0.4.4')
  $deadline = $clock.ElapsedMilliseconds + 215000
  $steps = 0
  $installClicked = $false
  while ($clock.ElapsedMilliseconds -lt $deadline) {
    $win = Find-NsisWindow $InstallerPid
    if ($null -eq $win) {
      if ($null -ne (Get-Process -Name 'keyline' -ErrorAction SilentlyContinue | Select-Object -First 1)) {
        Write-Trace 'native-installer-autolaunched' @{ pid=$InstallerPid }
        return
      }
      Start-Sleep -Milliseconds 100
      continue
    }
    $finish = Find-NativeControl $win.Hwnd $buttonType $finishNames
    if ($null -ne $finish) {
      Trace-NativeControls $win 'native-finish-controls' $steps
      Capture-Png $win 'native-finish-before-open.png'
      $run = Find-NativeControl $win.Hwnd $checkboxType $runNames
      if ($null -eq $run) { throw 'Finish page did not expose the known Run Keyline checkbox.' }
      $before = Get-RunCheckboxState $run
      $desired = if ($env:KEYLINE_QA_MANUAL_FIRST_LAUNCH -eq '1') { 'Off' } else { 'On' }
      Write-Trace 'native-run-checkbox' @{ initial=$before; name=$run.Name; requested=$desired }
      if ($before -in @('Off','On') -and $before -ne $desired) {
        Click-VisibleControl $win $run 'native-run-checkbox-click'
        Start-Sleep -Milliseconds 170
        $run = Find-NativeControl $win.Hwnd $checkboxType $runNames
      }
      if ($null -eq $run -or (Get-RunCheckboxState $run) -ne $desired) { throw 'Could not confirm the Run Keyline checkbox state.' }
      Write-Trace 'native-run-checkbox-confirmed' @{ selected=$desired -eq 'On' }
      Set-StartupPetControl
      $eventName = if ($desired -eq 'On') { 'clicked-open-native-finish' } else { 'clicked-finish-for-manual-control' }
      Click-VisibleControl $win $finish $eventName
      return
    }
    $button = Find-NativeControl $win.Hwnd $buttonType $installNames
    $kind = 'native-install-click'
    if ($null -ne $button -and $installClicked) { $button = $null }
    if ($null -eq $button) {
      $button = Find-NativeControl $win.Hwnd $buttonType $next
      $kind = 'native-next-click'
    }
    if ($null -ne $button) {
      $steps += 1
      if ($steps -gt 8) { Trace-NativeControls $win 'native-step-limit' $steps; throw 'Stopped before an unexpected wizard transition.' }
      if ($kind -eq 'native-install-click') { $installClicked = $true }
      Trace-NativeControls $win 'native-controls-before-click' $steps
      Capture-Png $win ('native-step-{0:D2}.png' -f $steps)
      Click-VisibleControl $win $button $kind
      Start-Sleep -Milliseconds 375
    } else {
      Start-Sleep -Milliseconds 125
    }
  }
  if ($null -ne $win) {
    Trace-NativeControls $win 'native-wizard-stalled' $steps
    Capture-Png $win 'native-wizard-stalled.png'
  }
  Write-Trace 'native-wizard-visible-windows' @{ visible=@(Get-KeylineWindows) }
  throw 'The outer NSIS wizard did not reach a recognized Finish page.'
}
function Wait-InstallerMode([int]$InstallerPid) {
  $buttonType = [System.Windows.Automation.ControlType]::Button
  $deadline = $clock.ElapsedMilliseconds + 45000
  $guide = $null; $wizard = $null
  while ($clock.ElapsedMilliseconds -lt $deadline) {
    $guide = Find-AppWindow 'keyline-setup'
    if ($null -ne $guide -and $null -ne (Find-Button $guide.Hwnd @('立即安装','Install Now','Install'))) { return 'custom-guide' }
    $wizard = Find-NsisWindow $InstallerPid
    if ($null -ne $wizard -and $null -ne (Find-NativeControl $wizard.Hwnd $buttonType @('Next >','Next','下一步 >','下一步','Install','安装'))) {
      return 'native-nsis'
    }
    Start-Sleep -Milliseconds 125
  }
  foreach ($win in @($guide, $wizard)) {
    if ($null -ne $win) {
      Trace-NativeControls $win 'installer-mode-control-dump' 0
      Capture-Png $win ('unknown-installer-' + $win.ProcessId + '.png')
    }
  }
  Write-Trace 'installer-mode-unknown' @{ visible=@(Get-KeylineWindows) }
  throw 'Neither graphical installer path showed a recognized first action.'
}
function Click-GuideButton([string[]]$Names, [string]$EventName, [int]$Timeout, [string]$Screenshot) {
  $deadline = $clock.ElapsedMilliseconds + 1000 * $Timeout
  while ($clock.ElapsedMilliseconds -lt $deadline) {
    $win = Find-AppWindow 'keyline-setup'
    if ($null -ne $win) {
      $button = $null
      try { $button = Find-Button $win.Hwnd $Names } catch {
        Write-Trace 'guide-uia-error' @{ message = $_.Exception.Message; title = $win.Title }
      }
      if ($null -ne $button) {
        Capture-Png $win $Screenshot
        $bounds = $button.Current.BoundingRectangle
        if ($bounds.IsEmpty -or $bounds.Width -le 0 -or $bounds.Height -le 0) { throw 'Named installer button has no visible bounds.' }
        $x = [int][Math]::Round($bounds.X + $bounds.Width / 2)
        $y = [int][Math]::Round($bounds.Y + $bounds.Height / 2)
        $buttonName = $button.Current.Name
        [KeylineFirstOpen]::Click($win.Hwnd, $x, $y)
        Write-Trace $EventName @{ title = $win.Title; button = $buttonName; hwnd = "$($win.Hwnd)"; pid = $win.ProcessId; x = $x; y = $y }
        return
      }
    }
    Start-Sleep -Milliseconds 125
  }
  $visible = @(Get-KeylineWindows)
  Write-Trace 'guide-button-missing' @{ expected = $Names; visible = $visible }
  throw "Could not find the graphical installer button: $($Names -join ', ')."
}

function Write-WebViewVersion([string]$Phase) {
  $client = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
  $keys = @("HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\$client", "HKCU:\Software\Microsoft\EdgeUpdate\Clients\$client")
  $versions = @(foreach ($key in $keys) {
    if (Test-Path -LiteralPath $key) {
      $version = Get-ItemPropertyValue -LiteralPath $key -Name pv -ErrorAction SilentlyContinue
      if ($version) { $version }
    }
  })
  Write-Trace 'webview2-runtime' @{ phase=$Phase; registeredVersions=$versions }
}
Write-WebViewVersion 'before-installer'
$devices = @(Get-CimInstance Win32_VideoController | Select-Object Name, DriverVersion)
Write-Trace 'display-adapters' @{ devices=$devices }

$downloadUri = 'https://github.com/iHeyTang/Keyline/releases/download/v0.4.4/Keyline-Setup-x86_64-pc-windows-msvc.exe'
$expected = '1c81d91ec78bc8b97d3d1ce6086f66d9ee220447397f29c62671a21bb24201eb'
$isCandidate = [bool]$ExpectedInstallerSha256
if ($isCandidate) {
  if (-not $InstallerPath) { throw 'A candidate digest requires a local installer path.' }
  $expected = $ExpectedInstallerSha256.ToLowerInvariant()
}
Write-Trace 'environment' @{ os = [Environment]::OSVersion.VersionString; session = [Diagnostics.Process]::GetCurrentProcess().SessionId; virtualScreen="$([System.Windows.Forms.SystemInformation]::VirtualScreen)"; optionalCdp=$EnableWebViewCdp.IsPresent }
if ($InstallerPath) {
  $exe = (Get-Item -LiteralPath $InstallerPath).FullName
} else {
  $exe = Join-Path $env:RUNNER_TEMP 'Keyline-Setup-v0.4.4.exe'
  if (Test-Path -LiteralPath $exe) { throw 'A previous installer file exists.' }
  Invoke-WebRequest -UseBasicParsing -Uri $downloadUri -OutFile $exe -TimeoutSec 120
}
$actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $exe).Hash.ToLowerInvariant()
if ($actual -cne $expected) { throw 'Installer SHA-256 mismatch.' }
$kind = if ($isCandidate) { 'candidate-installer-verified' } else { 'official-installer-verified' }
Write-Trace $kind @{ sha256=$actual; bytes=(Get-Item -LiteralPath $exe).Length }
if ($EnableWebViewCdp) {
    # Diagnostic run only. Both original installer and installed app inherit this opt-in.
    # Use a separate fresh runner for the unmodified baseline.
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9222'
}
$setup = Start-Process -FilePath $exe -PassThru
$kind = if ($isCandidate) { 'candidate-installer-launched' } else { 'official-installer-launched' }
Write-Trace $kind @{ pid=$setup.Id }
$installerMode = Wait-InstallerMode $setup.Id
Write-Trace 'installer-mode' @{ choice=$installerMode; pid=$setup.Id }
if ($installerMode -eq 'custom-guide') {
  Click-GuideButton @('立即安装', 'Install Now', 'Install') 'clicked-install' 40 'guide-before-install.png'
  Set-StartupPetControl
  Click-GuideButton @('打开 Keyline', 'Open Keyline') 'clicked-open' 180 'guide-installed-before-open.png'
} else {
  Run-NsisWizard $setup.Id
}
if ($env:KEYLINE_QA_MANUAL_FIRST_LAUNCH -eq '1') {
  if ($installerMode -ne 'native-nsis') { throw 'The renderer comparison requires the standard Finish page.' }
  if (!$setup.WaitForExit(15000)) { throw 'Installer did not exit after the Finish click' }
  if (Get-Process -Name keyline -ErrorAction SilentlyContinue) { throw 'Expected the app to have never started before this comparison' }
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $env:KEYLINE_QA_BROWSER_ARGS
  Write-Trace 'manual-first-launch' @{ flags=$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS }
  $keyline = Start-Process -FilePath $appPath -WorkingDirectory (Split-Path -Parent $appPath) -PassThru
  Write-Trace 'manual-first-launch-process' @{ pid=$keyline.Id }
}
$afterClick = $clock.ElapsedMilliseconds
Write-WebViewVersion 'installer-launched-app'
$deadline = $afterClick + 1000 * $CaptureSeconds
$workspaceTitle = '^(Keyline 指挥台|Keyline Workspace)$'
$processSeen = $false
$nodeSeen = $false
$dbSeen = $false
$bridgeSeen = $false
$windowSeen = $false
$onboardingProbeStarted = $false
$onboardingProbePassed = $false
$reportedPet = $false
$previousBlue = $false
$frame = 0
$db = Join-Path $appProfile 'agent\agent.sqlite'
$bridge = Join-Path $appProfile 'agent\cli-bridge.json'
$nextPoll = 0L
$typesCaptured = $false

while ($clock.ElapsedMilliseconds -lt $deadline) {
  $frameStart = $clock.ElapsedMilliseconds
  if ($frameStart -ge $nextPoll) {
    $procList = @(Get-Process -Name 'keyline','keyline-node','msedgewebview2' -ErrorAction SilentlyContinue)
    $app = @($procList | Where-Object ProcessName -eq 'keyline')
    $sidecar = @($procList | Where-Object ProcessName -eq 'keyline-node')
    if (!$typesCaptured -and $frameStart -ge $afterClick + 13000) {
      $typesCaptured = $true
      foreach ($v in @($procList | Where-Object ProcessName -eq 'msedgewebview2')) {
        $details = Get-CimInstance Win32_Process -Filter "ProcessId=$($v.Id)" -ErrorAction SilentlyContinue
        if ($details) {
          $role = if ($details.CommandLine -match '--type=([a-z-]+)') { $Matches[1] } else { 'browser' }
          $appIds = @($app | Select-Object -ExpandProperty Id)
          Write-Trace 'webview-process-type' @{ pid=$v.Id; parent=$details.ParentProcessId; role=$role; afterOpenMs=$frameStart-$afterClick;
            keylineOwnedBrowser=($role -eq 'browser' -and $details.ParentProcessId -in $appIds);
            gpuOff=$details.CommandLine -match '(?:^|\s)--disable-gpu(?:\s|$)';
            compositingOff=$details.CommandLine -match '(?:^|\s)--disable-gpu-compositing(?:\s|$)';
            softwareRasterizerOff=$details.CommandLine -match '(?:^|\s)--disable-software-rasterizer(?:\s|$)' }
        }
      }
    }
    if (-not $processSeen -and $app.Count) {
      $processSeen = $true
      $installedImageVersion = $null
      if (Test-Path -LiteralPath $appPath) { $installedImageVersion = (Get-Item -LiteralPath $appPath).VersionInfo.ProductVersion }
      Write-Trace 'installed-process-seen' @{ pids=@($app | Select-Object -ExpandProperty Id); afterOpenMs=$frameStart-$afterClick; version=$installedImageVersion; through=$installerMode }
    }
    if (-not $nodeSeen -and $sidecar.Count) {
      $nodeSeen = $true
      Write-Trace 'agent-node-process-seen' @{ pids=@($sidecar | Select-Object -ExpandProperty Id); afterOpenMs=$frameStart-$afterClick }
    }
    if (-not $dbSeen -and (Test-Path -LiteralPath $db)) {
      $dbSeen = $true
      Write-Trace 'local-sqlite-created' @{ bytes=(Get-Item -LiteralPath $db).Length; afterOpenMs=$frameStart-$afterClick }
    }
    if (-not $bridgeSeen -and (Test-Path -LiteralPath $bridge)) {
      $bridgeSeen = $true
      Write-Trace 'agent-cli-bridge-created' @{ afterOpenMs=$frameStart-$afterClick }
    }
    $processVitals = @($procList | ForEach-Object {
      $cpuMs=0
      try { $cpuMs = [int64]$_.TotalProcessorTime.TotalMilliseconds } catch {}
      @{ name=$_.ProcessName; pid=$_.Id; cpuMs=$cpuMs }
    })
    Write-Trace 'process-cpu' @{ process=$processVitals; afterOpenMs=$frameStart-$afterClick }
    if (!$reportedPet -and $app.Count) {
      $appIds = @($app | Select-Object -ExpandProperty Id)
      $visiblePet = [KeylineFirstOpen]::Windows() | Where-Object { $_.ProcessId -in $appIds -and $_.Title -match '(Desktop Pet|桌面宠物)$' } | Select-Object -First 1
      if ($null -ne $visiblePet) {
        $reportedPet = $true
        Write-Trace 'desktop-pet-window-visible' @{ title=$visiblePet.Title; afterOpenMs=$frameStart-$afterClick }
      }
    }
    $nextPoll = $frameStart + 333
  }
  $workspace = Find-AppWindow 'keyline' $workspaceTitle
  if ($null -ne $workspace) {
    if (-not $windowSeen) {
      $windowSeen = $true
      Write-Trace 'workspace-window-visible' @{ title=$workspace.Title; pid=$workspace.ProcessId; afterOpenMs=$frameStart-$afterClick }
    }
    $frame += 1
    $filename = if ($frame -eq 1 -or $frame % 5 -eq 0) { Join-Path $frames ('frame-{0:D4}.png' -f $frame) } else { $null }
    $pic = [KeylineFirstOpen]::Capture($workspace, $filename, $true)
    Write-Trace 'workspace-frame' @{ frame=$frame; afterOpenMs=$frameStart-$afterClick; width=$pic.Width; height=$pic.Height; foreground=$pic.InForeground;
      complete=$pic.CompleteClientCapture; blueX1=$pic.BlueX1; blueX2=$pic.BlueX2; blueY=$pic.BlueY; blueRun=$pic.BlueRun;
      sampledColors=$pic.SampledColors; file=$pic.Saved; sampleCostMs=$clock.ElapsedMilliseconds-$frameStart }
    if ($pic.BlueRun -gt 0 -and -not $previousBlue) {
      Write-Trace 'blue-stripe-candidate-visible' @{ frame=$frame; afterOpenMs=$frameStart-$afterClick }
    }
    $previousBlue = $pic.BlueRun -gt 0
    if ($ProbeOnboardingClick -and !$onboardingProbeStarted -and $frameStart -ge $afterClick + 7000) {
      $onboardingProbeStarted = $true
      $onboardingProbePassed = Invoke-OnboardingClickProbe $workspace $afterClick
    }
  }
  $sleep = $FrameIntervalMs - ($clock.ElapsedMilliseconds - $frameStart)
  if ($sleep -gt 0) { Start-Sleep -Milliseconds $sleep }
}

if (-not $windowSeen) {
  $visible = @([KeylineFirstOpen]::Windows() | ForEach-Object { @{ title=$_.Title; pid=$_.ProcessId } })
  Write-Trace 'workspace-not-visible' @{ visible=$visible }
  throw 'Keyline workspace did not become visible after clicking its real installer.'
}
$installed = Get-Item -LiteralPath $appPath
if ($installed.VersionInfo.ProductVersion -ne '0.4.4') { throw "Unexpected installed ProductVersion $($installed.VersionInfo.ProductVersion)." }
Write-Trace 'finished' @{ route=$installerMode; version=$installed.VersionInfo.ProductVersion; frames=$frame; desktopPetWindowSeen=$reportedPet; agentProcessSeen=$nodeSeen; dbSeen=$dbSeen; cliBridgeSeen=$bridgeSeen }
if ($ProbeOnboardingClick -and !$onboardingProbePassed) { throw 'Could not verify early onboarding navigation in the physical window.' }
Write-Host "Saved graphical Windows installer and first-open evidence in $OutputDirectory"
