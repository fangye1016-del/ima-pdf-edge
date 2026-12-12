using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;
using System.Windows.Automation;

static class EdgeHost
{
    static string DownloadFolder
    {
        get
        {
            string root = AppDomain.CurrentDomain.BaseDirectory;
            string settings = Path.Combine(root, "download-folder.txt");
            return File.Exists(settings) ? Path.GetFullPath(File.ReadAllText(settings, Encoding.UTF8).Trim()) :
                Path.Combine(root, "下载文件");
        }
    }

    [STAThread]
    static void Main()
    {
        Stream output = Console.OpenStandardOutput();
        try
        {
            BinaryReader input = new BinaryReader(Console.OpenStandardInput());
            int length = input.ReadInt32();
            if (length < 1 || length > 1048576) throw new IOException();
            byte[] message = input.ReadBytes(length);
            if (message.Length != length) throw new IOException();

            string json = Encoding.UTF8.GetString(message);
            if (json == "{\"action\":\"files-open-folder\"}")
            {
                OpenDownloadFolder(output);
                return;
            }
            if (json == "{\"action\":\"save-viewer-pdf\"}")
            {
                SaveViewerPdf(output);
                return;
            }

            // Only uploads share the upload mutex. Translation has its own quota lock.
            if (json.StartsWith("{\"action\":\"pdf-", StringComparison.Ordinal) ||
                json.StartsWith("{\"action\":\"files-", StringComparison.Ordinal) ||
                json.StartsWith("{\"action\":\"baidu-", StringComparison.Ordinal) ||
                json.StartsWith("{\"action\":\"azure-", StringComparison.Ordinal) ||
                json.StartsWith("{\"action\":\"crossref-title\"", StringComparison.Ordinal))
            {
                Forward(message, output);
                return;
            }

            using (var mutex = new Mutex(false, @"Local\CodexImaPdfUpload"))
            {
                bool locked;
                try { locked = mutex.WaitOne(0); }
                catch (AbandonedMutexException) { locked = true; }
                if (!locked)
                {
                    Reply(output, "上传组件正忙，请关闭旧版命令窗口或稍后再试");
                    return;
                }
                try { Forward(message, output); }
                finally { mutex.ReleaseMutex(); }
            }
        }
        catch
        {
            Reply(output, "无法启动 PDF 上传组件，请重新运行连接脚本");
        }
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    static extern int SHParseDisplayName(string name, IntPtr bindingContext, out IntPtr item, uint attributes, out uint resultAttributes);

    [DllImport("shell32.dll")]
    static extern int SHOpenFolderAndSelectItems(IntPtr folder, uint count, IntPtr items, uint flags);

    static void OpenDownloadFolder(Stream output)
    {
        if (!Directory.Exists(DownloadFolder))
        {
            Reply(output, "找不到下载目录");
            return;
        }
        IntPtr folder;
        uint attributes;
        int result = SHParseDisplayName(DownloadFolder, IntPtr.Zero, out folder, 0, out attributes);
        try
        {
            if (result >= 0 && folder != IntPtr.Zero)
                result = SHOpenFolderAndSelectItems(folder, 0, IntPtr.Zero, 0);
            if (result < 0 || folder == IntPtr.Zero)
                Reply(output, "资源管理器无法打开下载目录");
            else
                WriteFrame(output, "{\"ok\":true}");
        }
        finally
        {
            if (folder != IntPtr.Zero) Marshal.FreeCoTaskMem(folder);
        }
    }

    [DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();

    delegate bool EnumChildCallback(IntPtr window, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr window, EnumChildCallback callback, IntPtr data);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int count);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int count);
    [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetParent(IntPtr window);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr window, uint msg, IntPtr arg, StringBuilder text);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint msg, IntPtr arg, IntPtr data);

    [DllImport("user32.dll")] static extern bool EnumWindows(EnumChildCallback callback, IntPtr data);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);

    static void SaveViewerPdf(Stream output)
    {
        AutomationElement window = AutomationElement.FromHandle(GetForegroundWindow());
        using (Process owner = Process.GetProcessById(window.Current.ProcessId))
        {
            if (!string.Equals(owner.ProcessName, "msedge", StringComparison.OrdinalIgnoreCase))
            {
                Reply(output, "请在 Edge 的 PDF 页面点击扩展");
                return;
            }
        }
        var names = new OrCondition(
            new PropertyCondition(AutomationElement.NameProperty, "为自己保存"),
            new PropertyCondition(AutomationElement.NameProperty, "Save for yourself"),
            new AndCondition(new PropertyCondition(AutomationElement.AutomationIdProperty, "save"),
                new PropertyCondition(AutomationElement.NameProperty, "保存(Ctrl+S)")));
        var condition = new AndCondition(names,
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button),
            new PropertyCondition(AutomationElement.IsEnabledProperty, true),
            new PropertyCondition(AutomationElement.IsOffscreenProperty, false));
        var buttons = window.FindAll(TreeScope.Descendants, condition);
        object pattern;
        if (buttons.Count != 1 || !buttons[0].TryGetCurrentPattern(InvokePattern.Pattern, out pattern))
        {
            Reply(output, "Edge 未提供可调用的「为自己保存」按钮");
            return;
        }
        int ownerId = window.Current.ProcessId;
        var invoke = new Thread(() => {
            try { ((InvokePattern)pattern).Invoke(); }
            catch (ElementNotAvailableException) { }
            catch (InvalidOperationException) { }
            catch (COMException) { }
        });
        invoke.IsBackground = true;
        invoke.Start();
        for (int attempt = 0; attempt < 40; attempt++)
        {
            Thread.Sleep(100);
            IntPtr dialog = IntPtr.Zero;
            EnumWindows((candidate, unused) => {
                if (!IsWindowVisible(candidate)) return true;
                var title = new StringBuilder(260);
                GetWindowText(candidate, title, title.Capacity);
                if (title.ToString() != "另存为" && title.ToString() != "Save As") return true;
                if (GetAncestor(candidate, 3) != new IntPtr(window.Current.NativeWindowHandle)) return true;
                dialog = candidate;
                return false;
            }, IntPtr.Zero);
            if (dialog == IntPtr.Zero) continue;
            IntPtr filename = IntPtr.Zero, save = IntPtr.Zero;
            EnumChildWindows(dialog, (child, unused) => {
                int id = GetDlgCtrlID(child);
                var kind = new StringBuilder(64);
                GetClassName(child, kind, kind.Capacity);
                if (id == 1001 && kind.ToString() == "Edit") filename = child;
                if (id == 1) save = child;
                return true;
            }, IntPtr.Zero);
            if (filename == IntPtr.Zero || save == IntPtr.Zero) continue;

            var text = new StringBuilder(1024);
            SendMessage(filename, 0x000D, (IntPtr)text.Capacity, text);
            string name = Path.GetFileName(text.ToString());
            if (string.IsNullOrWhiteSpace(name)) name = "ScienceDirect-" + Guid.NewGuid().ToString("N").Substring(0, 12) + ".pdf";
            if (!string.Equals(Path.GetExtension(name), ".pdf", StringComparison.OrdinalIgnoreCase))
            {
                Reply(output, "保存窗口没有提供 PDF 文件名");
                return;
            }
            string folder = DownloadFolder;
            string destination = Path.Combine(folder, name);
            if (File.Exists(destination))
                destination = Path.Combine(folder, Path.GetFileNameWithoutExtension(name) + "-" +
                    Guid.NewGuid().ToString("N").Substring(0, 8) + ".pdf");
            SendMessage(filename, 0x000C, IntPtr.Zero, new StringBuilder(destination));
            text.Clear();
            SendMessage(filename, 0x000D, (IntPtr)text.Capacity, text);
            if (!string.Equals(text.ToString(), destination, StringComparison.OrdinalIgnoreCase))
            {
                Reply(output, "未能确认 PDF 保存路径");
                return;
            }
            if (!PostMessage(dialog, 0x0111, (IntPtr)1, save))
            {
                Reply(output, "未能提交 Edge 的保存操作");
                return;
            }
            WriteFrame(output, "{\"ok\":true,\"file\":\"" + destination.Replace("\\", "\\\\") + "\"}");
            return;
        }
        Reply(output, "未能自动确认 Edge 的另存为窗口");
    }

    static void Forward(byte[] message, Stream output)
    {
        string root = AppDomain.CurrentDomain.BaseDirectory;
        string node = File.ReadAllText(Path.Combine(root, "edge-node.txt")).Trim();
        var settings = new ProcessStartInfo(node, "\"" + Path.Combine(root, "edge-host.cjs") + "\"");
        settings.UseShellExecute = false;
        settings.CreateNoWindow = true;
        settings.RedirectStandardInput = true;
        settings.RedirectStandardOutput = true;
        settings.RedirectStandardError = true;
        using (Process child = Process.Start(settings))
        {
            var error = child.StandardError.ReadToEndAsync();
            using (var writer = new BinaryWriter(child.StandardInput.BaseStream))
            {
                writer.Write(message.Length);
                writer.Write(message);
            }
            using (var reader = new BinaryReader(child.StandardOutput.BaseStream))
            {
                int length = reader.ReadInt32();
                if (length < 1 || length > 1048576) throw new IOException();
                byte[] reply = reader.ReadBytes(length);
                if (reply.Length != length) throw new IOException();
                output.Write(BitConverter.GetBytes(length), 0, 4);
                output.Write(reply, 0, length);
                output.Flush();
            }
            child.WaitForExit();
        }
    }

    static void Reply(Stream output, string message)
    {
        WriteFrame(output, "{\"ok\":false,\"error\":\"" + message + "\"}");
    }

    static void WriteFrame(Stream output, string json)
    {
        byte[] reply = Encoding.UTF8.GetBytes(json);
        output.Write(BitConverter.GetBytes(reply.Length), 0, 4);
        output.Write(reply, 0, reply.Length);
        output.Flush();
    }
}
