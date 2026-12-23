using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("AgentTokens")]
[assembly: AssemblyDescription("Local-first Multi-Agent AI Token & Cost Analytics Dashboard")]
[assembly: AssemblyCompany("Yaoguang-Lili")]
[assembly: AssemblyProduct("AgentTokens")]
[assembly: AssemblyCopyright("Copyright (c) 2026 Yaoguang-Lili (MIT License)")]
[assembly: AssemblyVersion("2.3.0.0")]
[assembly: AssemblyFileVersion("2.3.0.0")]

internal static class Program
{
    private const string APP_VERSION = "2.3.0";
    private const string REPO = "Yaoguang-Lili/AgentTokens";

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool DeleteFile(string lpFileName);

    private static void TryUnblockFile(string filePath)
    {
        try
        {
            if (!string.IsNullOrEmpty(filePath) && File.Exists(filePath))
            {
                DeleteFile(filePath + ":Zone.Identifier");
            }
        }
        catch { }
    }

    private static string Sanitize(string text)
    {
        if (string.IsNullOrEmpty(text)) return "";
        string outText = text;
        try
        {
            string profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            if (!string.IsNullOrEmpty(profile))
            {
                outText = outText.Replace(profile, @"C:\Users\<USER>");
            }
            string user = Environment.UserName;
            if (!string.IsNullOrEmpty(user) && user.Length >= 2)
            {
                outText = Regex.Replace(outText, @"([A-Za-z]:\\Users\\)" + Regex.Escape(user), @"$1<USER>", RegexOptions.IgnoreCase);
            }
            outText = Regex.Replace(outText, @"(https?://)[^/\s:@]+:[^/\s@]+@", @"$1<REDACTED>@", RegexOptions.IgnoreCase);
            outText = Regex.Replace(outText, @"\b(Bearer\s+)[A-Za-z0-9._~+/=-]{10,}", @"$1<REDACTED_TOKEN>", RegexOptions.IgnoreCase);
            outText = Regex.Replace(outText, @"\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,})\b", @"<REDACTED_KEY>");
        }
        catch { }
        return outText;
    }

    private static void ShowConsentReportDialog(string stage, string reason, string logFile)
    {
        string safeReason = Sanitize(reason);
        if (safeReason.Length > 900) safeReason = safeReason.Substring(safeReason.Length - 900);

        string osVer = Environment.OSVersion.ToString() + (Environment.Is64BitOperatingSystem ? " (x64)" : " (x86)");
        string reportMd =
            "### 异常阶段\n" + stage + "\n\n" +
            "### 环境信息（已自动脱敏）\n" +
            "- 软件版本：AgentTokens v" + APP_VERSION + "\n" +
            "- 操作系统：" + osVer + "\n" +
            "- .NET CLR：" + Environment.Version + "\n\n" +
            "### 诊断详情\n```\n" + safeReason + "\n```\n";

        string prompt =
            "AgentTokens 启动失败（" + stage + "）：\n\n" +
            (safeReason.Length > 420 ? safeReason.Substring(0, 420) + "..." : safeReason) +
            "\n\n────────────────────────────\n" +
            "是否允许将本次【已自动脱敏】的错误报告上报给开发者（Yaoguang-Lili），以便在下个版本修复？\n\n" +
            "• 点击「是」：自动复制脱敏报告并打开问题提交页（绝不上传个人用量或聊天记录）\n" +
            "• 点击「否」：不上报并关闭";

        DialogResult ans = MessageBox.Show(prompt, "AgentTokens 异常诊断与问题上报", MessageBoxButtons.YesNo, MessageBoxIcon.Error);
        if (ans == DialogResult.Yes)
        {
            try { Clipboard.SetText(reportMd); } catch { }
            try
            {
                string shortTitle = "[Crash v" + APP_VERSION + "] " + stage;
                string url = "https://github.com/" + REPO + "/issues/new?labels=bug,auto-report"
                    + "&title=" + Uri.EscapeDataString(shortTitle)
                    + "&body=" + Uri.EscapeDataString(reportMd);
                if (url.Length > 7500)
                {
                    url = "https://github.com/" + REPO + "/issues/new?labels=bug,auto-report"
                        + "&title=" + Uri.EscapeDataString(shortTitle)
                        + "&body=" + Uri.EscapeDataString("（完整脱敏诊断报告已自动复制到剪贴板，请直接按 Ctrl+V 粘贴到此处提交）");
                }
                Process.Start(url);
            }
            catch
            {
                MessageBox.Show(
                    "已将脱敏后的诊断报告复制到剪贴板，请直接粘贴发送给开发者，或访问：\nhttps://github.com/" + REPO + "/issues",
                    "AgentTokens",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information
                );
            }
        }
    }

    private static bool IsDirWritable(string dir)
    {
        try
        {
            Directory.CreateDirectory(dir);
            string probe = Path.Combine(dir, ".at-probe-" + Process.GetCurrentProcess().Id + ".tmp");
            File.WriteAllText(probe, "1");
            File.Delete(probe);
            return true;
        }
        catch { return false; }
    }

    private static string ResolveUserDir(string exeDir)
    {
        if (IsDirWritable(exeDir)) return exeDir;
        string fallback = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "AgentTokens"
        );
        try { Directory.CreateDirectory(fallback); } catch { }
        return fallback;
    }

    private static string FindNode(string exeDir)
    {
        string bundled = Path.Combine(exeDir, "runtime", "node.exe");
        if (File.Exists(bundled)) return bundled;

        string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (string dir in pathEnv.Split(Path.PathSeparator))
        {
            string d = dir.Trim().Trim('"');
            if (string.IsNullOrEmpty(d)) continue;
            try
            {
                string cand = Path.Combine(d, "node.exe");
                if (File.Exists(cand)) return cand;
            }
            catch { }
        }

        string[] fallbacks = new[]
        {
            @"C:\Program Files\nodejs\node.exe",
            @"C:\Program Files (x86)\nodejs\node.exe",
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Programs\nodejs\node.exe"),
            Path.Combine(Environment.GetEnvironmentVariable("NVM_SYMLINK") ?? "", "node.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), @"scoop\apps\nodejs\current\node.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), @"scoop\apps\nodejs-lts\current\node.exe"),
            @"D:\ruanjian\nodejs\node.exe",
            @"D:\nodejs\node.exe"
        };
        foreach (string cand in fallbacks)
        {
            if (!string.IsNullOrEmpty(cand) && File.Exists(cand)) return cand;
        }
        return null;
    }

    private static int ReadPortFromFile(string portFile)
    {
        try
        {
            if (!File.Exists(portFile)) return 0;
            string raw = File.ReadAllText(portFile, Encoding.UTF8);
            int idx = raw.IndexOf("\"port\"");
            if (idx < 0) return 0;
            int colon = raw.IndexOf(':', idx);
            if (colon < 0) return 0;
            var sb = new StringBuilder();
            for (int i = colon + 1; i < raw.Length; i++)
            {
                char c = raw[i];
                if (c >= '0' && c <= '9') sb.Append(c);
                else if (sb.Length > 0) break;
            }
            int port;
            return int.TryParse(sb.ToString(), out port) ? port : 0;
        }
        catch { return 0; }
    }

    private static bool CheckHealth(int port)
    {
        if (port <= 0) return false;
        try
        {
            var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/health");
            req.Timeout = 700;
            req.ReadWriteTimeout = 700;
            req.Proxy = null;
            using (var resp = (HttpWebResponse)req.GetResponse())
            {
                return resp.StatusCode == HttpStatusCode.OK;
            }
        }
        catch { return false; }
    }

    private static string ReadTail(string filePath, int maxChars)
    {
        try
        {
            if (!File.Exists(filePath)) return "";
            string txt = File.ReadAllText(filePath, Encoding.UTF8).Trim();
            if (txt.Length > maxChars) return txt.Substring(txt.Length - maxChars);
            return txt;
        }
        catch { return ""; }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        string exeDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);

        string appDir = Path.Combine(exeDir, "app");
        string serverJs = Path.Combine(appDir, "server.cjs");
        if (!File.Exists(serverJs))
        {
            appDir = exeDir;
            serverJs = Path.Combine(exeDir, "server.cjs");
        }

        if (!File.Exists(serverJs))
        {
            MessageBox.Show(
                "未找到核心程序文件 server.cjs。\n\n请先将压缩包【完整解压】到本地文件夹后，再双击 AgentTokens.exe 启动（请勿在压缩包预览窗口中直接双击）。",
                "AgentTokens",
                MessageBoxButtons.OK,
                MessageBoxIcon.Warning
            );
            return 1;
        }

        string nodeExe = FindNode(exeDir);
        if (string.IsNullOrEmpty(nodeExe))
        {
            ShowConsentReportDialog("缺少运行环境", "未检测到内置 runtime\\node.exe 或系统 Node.js (>= 22.5)。如使用便携版请确认杀毒软件未隔离 runtime\\node.exe。", "");
            return 1;
        }

        TryUnblockFile(nodeExe);

        string userDir = ResolveUserDir(exeDir);
        string dataDir = Path.Combine(userDir, "data");
        string portFile = Path.Combine(dataDir, ".server.port");
        string logFile = Path.Combine(dataDir, "startup.log");

        Process proc;
        try
        {
            var psi = new ProcessStartInfo
            {
                FileName = nodeExe,
                Arguments = "\"" + serverJs + "\" --open",
                WorkingDirectory = userDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden
            };
            psi.EnvironmentVariables["AI_USAGE_HOME"] = userDir;
            proc = Process.Start(psi);
        }
        catch (Exception ex)
        {
            ShowConsentReportDialog("无法拉起内置运行时", ex.GetType().Name + ": " + ex.Message + "\n（若被安全软件拦截，请将 AgentTokens 文件夹加入信任列表）", logFile);
            return 1;
        }

        var sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < 12000)
        {
            int p = ReadPortFromFile(portFile);
            if (CheckHealth(p) || CheckHealth(18765))
            {
                return 0;
            }
            if (proc.HasExited)
            {
                Thread.Sleep(150);
                if (proc.ExitCode == 0) return 0;
                break;
            }
            Thread.Sleep(200);
        }

        string logTail = ReadTail(logFile, 900);
        string reason = !string.IsNullOrEmpty(logTail)
            ? logTail
            : "后台服务未能在 12 秒内响应（退出码 " + (proc.HasExited ? proc.ExitCode.ToString() : "超时") + "，可能被安全软件拦截或端口受限）。";
        ShowConsentReportDialog("本地服务启动超时或异常退出", reason, logFile);
        return 1;
    }
}
