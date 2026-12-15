using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Windows.Forms;

[assembly: AssemblyTitle("AI Usage Dashboard")]
[assembly: AssemblyDescription("Local-first Multi-Agent AI Usage & Cost Analytics Dashboard")]
[assembly: AssemblyCompany("Yaoguang-Lili")]
[assembly: AssemblyProduct("AI Usage Dashboard")]
[assembly: AssemblyCopyright("Copyright (c) 2026 Yaoguang-Lili (MIT License)")]
[assembly: AssemblyVersion("2.0.0.0")]
[assembly: AssemblyFileVersion("2.0.0.0")]

internal static class Program
{
    private static string FindNode(string exeDir)
    {
        // 1. Prefer bundled portable runtime\node.exe (zero-install!)
        string bundled = Path.Combine(exeDir, "runtime", "node.exe");
        if (File.Exists(bundled)) return bundled;

        // 2. Check PATH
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

        // 3. Common Windows Node.js locations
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

    [STAThread]
    private static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        string exeDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);

        string appDir = Path.Combine(exeDir, "app");
        string serverJs = Path.Combine(appDir, "server.cjs");
        bool isPortableLayout = File.Exists(serverJs);
        if (!isPortableLayout)
        {
            appDir = exeDir;
            serverJs = Path.Combine(exeDir, "server.cjs");
        }

        if (!File.Exists(serverJs))
        {
            MessageBox.Show(
                "未找到核心程序文件 server.cjs。\n\n请先将压缩包【完整解压】到本地文件夹后，再双击 AIUsageDashboard.exe 启动（请勿在压缩包预览窗口中直接双击）。",
                "AI Usage Dashboard",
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
                "AI Usage Dashboard",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Warning
            );
            if (ans == DialogResult.Yes)
            {
                try { Process.Start("https://nodejs.org/"); } catch { }
            }
            return 1;
        }

        try
        {
            var psi = new ProcessStartInfo
            {
                FileName = nodeExe,
                Arguments = "\"" + serverJs + "\" --open",
                WorkingDirectory = exeDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden
            };
            psi.EnvironmentVariables["AI_USAGE_HOME"] = exeDir;
            Process.Start(psi);
            return 0;
        }
        catch (Exception ex)
        {
            MessageBox.Show(
                "启动失败：" + ex.Message,
                "AI Usage Dashboard",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error
            );
            return 1;
        }
    }
}
