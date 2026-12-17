using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("AgentTokens")]
[assembly: AssemblyDescription("Local-first Multi-Agent AI Token & Cost Analytics Dashboard")]
[assembly: AssemblyCompany("Yaoguang-Lili")]
[assembly: AssemblyProduct("AgentTokens")]
[assembly: AssemblyCopyright("Copyright (c) 2026 Yaoguang-Lili (MIT License)")]
[assembly: AssemblyVersion("2.0.2.0")]
[assembly: AssemblyFileVersion("2.0.2.0")]

internal static class Program
{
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
        catch
        {
            return false;
        }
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
        catch
        {
            return 0;
        }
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
        catch
        {
            return false;
        }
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
        catch
        {
            return "";
        }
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
            DialogResult ans = MessageBox.Show(
                "未检测到内置运行时或系统 Node.js（需要 Node.js >= 22.5）。\n\n点击「是」打开 Node.js 官网下载页面；安装完成后重新启动即可。",
                "AgentTokens",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Warning
            );
            if (ans == DialogResult.Yes)
            {
                try { Process.Start("https://nodejs.org/"); } catch { }
            }
            return 1;
        }

        // Unblock bundled runtime\node.exe if marked from Internet download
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
            MessageBox.Show(
                "无法启动内置运行环境：" + ex.Message + "\n\n如果被安全软件拦截，请将 AgentTokens 文件夹加入信任后重试。",
                "AgentTokens 启动失败",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error
            );
            return 1;
        }

        // Wait up to 12 seconds to confirm either healthy server or clean reuse-exit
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
                // Exit code 0 means it reused an already-running instance and opened the window
                if (proc.ExitCode == 0) return 0;
                break;
            }
            Thread.Sleep(200);
        }

        // If we get here, either process crashed or server failed to become healthy within 12s
        string logTail = ReadTail(logFile, 900);
        string reason = !string.IsNullOrEmpty(logTail) ? logTail : "后台服务未能在 12 秒内响应（退出码 " + (proc.HasExited ? proc.ExitCode.ToString() : "超时") + "，可能被安全软件拦截或端口受限）。";
        MessageBox.Show(
            "AgentTokens 启动失败：\n\n" + reason + "\n\n日志文件：" + logFile,
            "AgentTokens 启动诊断",
            MessageBoxButtons.OK,
            MessageBoxIcon.Error
        );
        return 1;
    }
}
