param([int]$AppProcessId, [string]$TargetPath)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class PdfreaderSaveControl {
 public delegate bool EnumProc(IntPtr handle, IntPtr parameter);
 [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumProc callback, IntPtr parameter);
 [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr handle);
 [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr handle);
 [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr handle);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr handle);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr handle, StringBuilder name, int count);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr handle, uint message, IntPtr wParam, string text);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr handle, uint message, IntPtr wParam, StringBuilder text);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr handle, uint message, IntPtr wParam, IntPtr lParam);
 [DllImport("user32.dll", SetLastError=true)] public static extern bool PostMessage(IntPtr handle, uint message, IntPtr wParam, IntPtr lParam);
 public static string ClassOf(IntPtr handle) {
  if (handle == IntPtr.Zero) return "";
  var name = new StringBuilder(128);
  GetClassName(handle, name, 128);
  return name.ToString();
 }
 public static string TextOf(IntPtr handle) {
  var text = new StringBuilder(1024);
  SendMessage(handle, 0x000D, (IntPtr)text.Capacity, text);
  return text.ToString();
 }
 public static string Dump(IntPtr dialog) {
  var result = new StringBuilder();
  EnumChildWindows(dialog, (handle, parameter) => {
   var cls = ClassOf(handle);
   if (cls.Contains("Edit") || cls.Contains("Combo") || GetDlgCtrlID(handle) == 1001) {
    var parent = GetParent(handle);
    var grand = GetParent(parent);
    result.AppendLine(GetDlgCtrlID(handle) + " " + cls + " parent=" + ClassOf(parent) + " grand=" + ClassOf(grand) + " text=" + TextOf(handle));
   }
   return true;
  }, IntPtr.Zero);
  return result.ToString();
 }
 public static IntPtr FindFilename(IntPtr dialog) {
  IntPtr fallback = IntPtr.Zero;
  IntPtr matched = IntPtr.Zero;
  EnumChildWindows(dialog, (handle, parameter) => {
   int id = GetDlgCtrlID(handle);
   if ((id == 1001 || id == 1148) && ClassOf(handle) == "Edit" && IsWindowVisible(handle)) {
    var parent = GetParent(handle);
    var grand = GetParent(parent);
    var text = TextOf(handle);
    if (ClassOf(grand) == "FloatNotifySink" || text.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase) || text.EndsWith(".md", StringComparison.OrdinalIgnoreCase) || text.EndsWith(".txt", StringComparison.OrdinalIgnoreCase)) {
     matched = handle;
     return false;
    }
    if (fallback == IntPtr.Zero && ClassOf(parent) != "SearchEditBoxWrapperClass" && ClassOf(grand) != "ComboBoxEx32") {
     fallback = handle;
    }
   }
   return true;
  }, IntPtr.Zero);
  return matched != IntPtr.Zero ? matched : fallback;
 }
 public static void NotifyEditChanged(IntPtr edit) {
  int editId = GetDlgCtrlID(edit) & 0xFFFF;
  IntPtr combo = GetParent(edit);
  if (combo != IntPtr.Zero) {
   SendMessage(combo, 0x0111, (IntPtr)((0x0300 << 16) | editId), edit);
   int comboId = GetDlgCtrlID(combo) & 0xFFFF;
   IntPtr sink = GetParent(combo);
   if (sink != IntPtr.Zero) {
    SendMessage(sink, 0x0111, (IntPtr)((5 << 16) | comboId), combo);
   }
  }
 }
 public static IntPtr FindSave(IntPtr dialog) {
  IntPtr result = IntPtr.Zero;
  EnumChildWindows(dialog, (handle, parameter) => {
   if (GetDlgCtrlID(handle) == 1 && ClassOf(handle) == "Button") { result = handle; return false; }
   return true;
  }, IntPtr.Zero);
  return result;
 }
}
'@
$root = [System.Windows.Automation.AutomationElement]::RootElement
$condition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $AppProcessId)
$deadline = [DateTime]::UtcNow.AddSeconds(12)
$edit = $null
$dialog = $null
$diagnostics = @()
$nativeEdit = [IntPtr]::Zero
while ([DateTime]::UtcNow -lt $deadline) {
    foreach ($window in $root.FindAll([System.Windows.Automation.TreeScope]::Children, $condition)) {
        if ($window.Current.ClassName -ne '#32770') { continue }
        $handle = [IntPtr]$window.Current.NativeWindowHandle
        [PdfreaderSaveControl]::Dump($handle) | Set-Content -LiteralPath (Join-Path (Split-Path $TargetPath) 'dialog-native-controls.txt') -Encoding UTF8
        $candidateEdit = [PdfreaderSaveControl]::FindFilename($handle)
        if ($candidateEdit -ne [IntPtr]::Zero -and [PdfreaderSaveControl]::FindSave($handle) -ne [IntPtr]::Zero) {
            $nativeEdit = $candidateEdit
            $dialog = $window
            break
        }
        $editCondition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
        foreach ($candidate in $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $editCondition)) {
            if (-not $candidate.GetCurrentPropertyValue([System.Windows.Automation.AutomationElement]::IsValuePatternAvailableProperty)) { continue }
            $pattern = $candidate.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
            $diagnostics += @{ name = $candidate.Current.Name; id = $candidate.Current.AutomationId; value = $pattern.Current.Value }
            if ($candidate.Current.AutomationId -eq '1001' -or $candidate.Current.Name -match '文件名|File name' -or $pattern.Current.Value -match 'PDFreader|\.(md|pdf)$') { $edit = $candidate; $dialog = $window; break }
        }
        if ($edit) { break }
    }
    if ($edit -or $nativeEdit -ne [IntPtr]::Zero) { break }
    Start-Sleep -Milliseconds 150
}

# Allow Common Item Dialog initial filename population to settle before overriding it.
Start-Sleep -Milliseconds 150

if ($nativeEdit -ne [IntPtr]::Zero) {
    $valueSet = $false
    try {
        $uiaEdit = [System.Windows.Automation.AutomationElement]::FromHandle($nativeEdit)
        $uiaValue = $uiaEdit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
        $uiaValue.SetValue($TargetPath)
        $valueSet = $true
    } catch {}
    if (-not $valueSet -and $dialog) {
        try {
            $editCondition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
            foreach ($candidate in $dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants, $editCondition)) {
                if (-not $candidate.GetCurrentPropertyValue([System.Windows.Automation.AutomationElement]::IsValuePatternAvailableProperty)) { continue }
                $pattern = $candidate.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
                if ($candidate.Current.AutomationId -eq '1001' -or $candidate.Current.Name -match '文件名|File name' -or $pattern.Current.Value -match '\.(md|pdf|txt)$') {
                    $pattern.SetValue($TargetPath)
                    break
                }
            }
        } catch {}
    }
    if ([PdfreaderSaveControl]::TextOf($nativeEdit) -ne $TargetPath) {
        if ([PdfreaderSaveControl]::SendMessage($nativeEdit, 0x000C, [IntPtr]::Zero, $TargetPath) -eq [IntPtr]::Zero) {
            throw 'Cannot enter the test filename in the native dialog'
        }
    }
    [PdfreaderSaveControl]::NotifyEditChanged($nativeEdit)
} elseif ($edit) {
    $value = $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    $value.SetValue($TargetPath)
} else {
    $diagnostics | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath (Join-Path (Split-Path $TargetPath) 'native-save-controls.json') -Encoding UTF8
    throw 'Native save filename control not found; control diagnostics saved'
}

$dialogHandle = [IntPtr]$dialog.Current.NativeWindowHandle
$nativeSave = [PdfreaderSaveControl]::FindSave($dialogHandle)
if ($nativeSave -eq [IntPtr]::Zero) { throw 'Native save button not found' }

$invoked = $false
try {
    $uiaSave = [System.Windows.Automation.AutomationElement]::FromHandle($nativeSave)
    $invokePattern = $uiaSave.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    $invokePattern.Invoke()
    $invoked = $true
} catch {}

if (-not $invoked) {
    if (-not [PdfreaderSaveControl]::PostMessage($dialogHandle, 0x0111, [IntPtr]1, $nativeSave)) {
        throw 'Cannot submit the native save dialog'
    }
}

$closeDeadline = [DateTime]::UtcNow.AddSeconds(4)
while ([DateTime]::UtcNow -lt $closeDeadline -and [PdfreaderSaveControl]::IsWindow($dialogHandle)) {
    Start-Sleep -Milliseconds 150
    if ([PdfreaderSaveControl]::IsWindow($dialogHandle) -and $invoked) {
        $invoked = $false
        if ($nativeEdit -ne [IntPtr]::Zero -and [PdfreaderSaveControl]::TextOf($nativeEdit) -ne $TargetPath) {
            [void][PdfreaderSaveControl]::SendMessage($nativeEdit, 0x000C, [IntPtr]::Zero, $TargetPath)
            [PdfreaderSaveControl]::NotifyEditChanged($nativeEdit)
        }
        [void][PdfreaderSaveControl]::PostMessage($dialogHandle, 0x0111, [IntPtr]1, $nativeSave)
    }
}
Write-Output 'Completed the native file dialog'
