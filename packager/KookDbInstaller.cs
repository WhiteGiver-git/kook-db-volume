using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

namespace KookDbInstaller
{
    internal static class NativeMethods
    {
        [DllImport("user32.dll")]
        internal static extern bool SetProcessDPIAware();
    }

    internal sealed class KookInstallLocation
    {
        public string Mode;
        public string Root;
        public List<string> AppDirs;
    }

    internal sealed class AppDirStatus
    {
        public string AppDir;
        public bool Active;
        public bool Installed;
        public bool ShadowedByAsar;
        public bool HasOrigAsar;
        public bool JunctionOk;
        public string Version;
        public long AsarBytes;
        public long OrigAsarBytes;
    }

    internal sealed class InstallResult
    {
        public string AppDir;
        public string TargetAppDir;
        public string Version;
        public long AsarBytes;
        public bool Locked;
        public bool NeedsElevation;
        public string ErrorMessage;
    }

    internal sealed class UninstallResult
    {
        public string AppDir;
        public string Status;
        public bool Locked;
        public bool NeedsElevation;
        public string ErrorMessage;
    }

    internal static class CoreInstaller
    {
        private const string LoaderMarker = "kookDbVolumeLoader";

        internal static readonly string[] EmbeddedFiles = new string[]
        {
            "index.js",
            "preload-inject.js",
            "kook-db-volume.js"
        };

        internal static byte[] ReadEmbeddedResource(string fileName)
        {
            string resName = "KookDbInstaller." + fileName;
            Assembly asm = Assembly.GetExecutingAssembly();
            using (Stream stream = asm.GetManifestResourceStream(resName))
            {
                if (stream == null)
                {
                    throw new InvalidOperationException("找不到内嵌资源: " + resName);
                }
                using (MemoryStream ms = new MemoryStream())
                {
                    byte[] buffer = new byte[8192];
                    int read;
                    while ((read = stream.Read(buffer, 0, buffer.Length)) > 0)
                    {
                        ms.Write(buffer, 0, read);
                    }
                    return ms.ToArray();
                }
            }
        }

        private static bool HasAsarInResources(string appDir)
        {
            string resDir = Path.Combine(appDir, "resources");
            return File.Exists(Path.Combine(resDir, "app.asar")) ||
                   File.Exists(Path.Combine(resDir, "app-orig.asar"));
        }

        private static int CompareVersionDirNames(string a, string b)
        {
            string sa = Path.GetFileName(a);
            string sb = Path.GetFileName(b);
            if (sa.StartsWith("app-", StringComparison.OrdinalIgnoreCase)) sa = sa.Substring(4);
            if (sb.StartsWith("app-", StringComparison.OrdinalIgnoreCase)) sb = sb.Substring(4);

            string[] pa = sa.Split('.');
            string[] pb = sb.Split('.');
            int len = Math.Max(pa.Length, pb.Length);
            for (int i = 0; i < len; i++)
            {
                int na = 0;
                int nb = 0;
                if (i < pa.Length) int.TryParse(pa[i], out na);
                if (i < pb.Length) int.TryParse(pb[i], out nb);
                if (na != nb) return na.CompareTo(nb);
            }
            return string.Compare(a, b, StringComparison.OrdinalIgnoreCase);
        }

        private static string TryQueryRegistryKookDir()
        {
            RegistryKey[] roots = new RegistryKey[]
            {
                Registry.CurrentUser,
                Registry.LocalMachine
            };
            string[] subPaths = new string[]
            {
                @"Software\Microsoft\Windows\CurrentVersion\Uninstall",
                @"Software\Wow6432Node\Microsoft\Windows\CurrentVersion\Uninstall"
            };

            foreach (RegistryKey root in roots)
            {
                foreach (string subPath in subPaths)
                {
                    try
                    {
                        using (RegistryKey uninstallKey = root.OpenSubKey(subPath))
                        {
                            if (uninstallKey == null) continue;
                            foreach (string subName in uninstallKey.GetSubKeyNames())
                            {
                                using (RegistryKey item = uninstallKey.OpenSubKey(subName))
                                {
                                    if (item == null) continue;
                                    object dnObj = item.GetValue("DisplayName");
                                    string dn = dnObj != null ? dnObj.ToString().Trim() : "";
                                    if (!string.Equals(dn, "KOOK", StringComparison.OrdinalIgnoreCase))
                                    {
                                        continue;
                                    }

                                    object locObj = item.GetValue("InstallLocation");
                                    if (locObj != null)
                                    {
                                        string loc = locObj.ToString().Trim().Trim('"');
                                        if (!string.IsNullOrEmpty(loc) && Directory.Exists(loc))
                                        {
                                            return loc;
                                        }
                                    }

                                    object uninstObj = item.GetValue("UninstallString");
                                    if (uninstObj != null)
                                    {
                                        string parsed = ExtractDirFromCommand(uninstObj.ToString());
                                        if (!string.IsNullOrEmpty(parsed) && Directory.Exists(parsed))
                                        {
                                            return parsed;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    catch
                    {
                    }
                }
            }
            return null;
        }

        private static string ExtractDirFromCommand(string cmd)
        {
            if (string.IsNullOrEmpty(cmd)) return null;
            string trimmed = cmd.Trim();
            if (trimmed.StartsWith("\""))
            {
                int endQuote = trimmed.IndexOf('"', 1);
                if (endQuote > 1)
                {
                    string exePath = trimmed.Substring(1, endQuote - 1);
                    return Path.GetDirectoryName(exePath);
                }
            }
            int exeIdx = trimmed.IndexOf(".exe", StringComparison.OrdinalIgnoreCase);
            if (exeIdx > 0)
            {
                string exePath = trimmed.Substring(0, exeIdx + 4).Trim('"');
                return Path.GetDirectoryName(exePath);
            }
            return null;
        }

        private static string TryFindFromRunningProcess()
        {
            try
            {
                Process[] procs = Process.GetProcessesByName("KOOK");
                foreach (Process p in procs)
                {
                    try
                    {
                        if (p.MainModule != null && !string.IsNullOrEmpty(p.MainModule.FileName))
                        {
                            string exeDir = Path.GetDirectoryName(p.MainModule.FileName);
                            if (string.IsNullOrEmpty(exeDir)) continue;
                            if (HasAsarInResources(exeDir))
                            {
                                string parent = Path.GetDirectoryName(exeDir);
                                if (!string.IsNullOrEmpty(parent) && File.Exists(Path.Combine(parent, "Update.exe")))
                                {
                                    return parent;
                                }
                                return exeDir;
                            }
                            if (Directory.Exists(exeDir))
                            {
                                return exeDir;
                            }
                        }
                    }
                    catch
                    {
                    }
                    finally
                    {
                        p.Dispose();
                    }
                }
            }
            catch
            {
            }
            return null;
        }

        internal static KookInstallLocation FindKookRoot(string explicitDir)
        {
            List<string> candidates = new List<string>();
            if (!string.IsNullOrEmpty(explicitDir))
            {
                candidates.Add(explicitDir);
            }
            else
            {
                string regDir = TryQueryRegistryKookDir();
                if (!string.IsNullOrEmpty(regDir)) candidates.Add(regDir);

                string procDir = TryFindFromRunningProcess();
                if (!string.IsNullOrEmpty(procDir)) candidates.Add(procDir);

                string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                candidates.Add(@"D:\Program Files\KOOK");
                candidates.Add(@"C:\Program Files\KOOK");
                candidates.Add(@"C:\Program Files (x86)\KOOK");
                if (!string.IsNullOrEmpty(localAppData))
                {
                    candidates.Add(Path.Combine(localAppData, "KOOK"));
                    candidates.Add(Path.Combine(Path.Combine(localAppData, "Programs"), "KOOK"));
                }
            }

            foreach (string rawDir in candidates)
            {
                if (string.IsNullOrEmpty(rawDir)) continue;
                string resolved;
                try
                {
                    resolved = Path.GetFullPath(rawDir.Trim().Trim('"'));
                }
                catch
                {
                    continue;
                }
                if (!Directory.Exists(resolved)) continue;

                if (HasAsarInResources(resolved))
                {
                    KookInstallLocation direct = new KookInstallLocation();
                    direct.Mode = "direct-app";
                    direct.Root = resolved;
                    direct.AppDirs = new List<string>(new string[] { resolved });
                    return direct;
                }

                List<string> appDirs = new List<string>();
                try
                {
                    string[] subDirs = Directory.GetDirectories(resolved);
                    foreach (string sub in subDirs)
                    {
                        string name = Path.GetFileName(sub);
                        if (name.StartsWith("app-", StringComparison.OrdinalIgnoreCase) &&
                            name.Length > 4 &&
                            char.IsDigit(name[4]) &&
                            HasAsarInResources(sub))
                        {
                            appDirs.Add(sub);
                        }
                    }
                }
                catch
                {
                    continue;
                }

                if (appDirs.Count > 0)
                {
                    appDirs.Sort(CompareVersionDirNames);
                    KookInstallLocation rootLoc = new KookInstallLocation();
                    rootLoc.Mode = "squirrel-root";
                    rootLoc.Root = resolved;
                    rootLoc.AppDirs = appDirs;
                    return rootLoc;
                }
            }
            return null;
        }

        internal static Dictionary<string, object> ReadPackageJsonFromAsar(string asarPath)
        {
            JavaScriptSerializer serializer = new JavaScriptSerializer();
            serializer.MaxJsonLength = 64 * 1024 * 1024;

            using (FileStream fs = new FileStream(asarPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            {
                byte[] header = new byte[16];
                int hdrRead = fs.Read(header, 0, 16);
                if (hdrRead < 16)
                {
                    throw new InvalidDataException("无效的 asar 头部");
                }
                uint jsonLen = BitConverter.ToUInt32(header, 12);
                byte[] jsonBytes = new byte[jsonLen];
                int readTotal = 0;
                while (readTotal < jsonBytes.Length)
                {
                    int n = fs.Read(jsonBytes, readTotal, jsonBytes.Length - readTotal);
                    if (n <= 0) break;
                    readTotal += n;
                }
                string treeJson = Encoding.UTF8.GetString(jsonBytes, 0, readTotal);
                Dictionary<string, object> tree = serializer.Deserialize<Dictionary<string, object>>(treeJson);
                Dictionary<string, object> files = tree["files"] as Dictionary<string, object>;
                if (files == null || !files.ContainsKey("package.json"))
                {
                    throw new InvalidDataException("asar 中未找到 package.json");
                }

                Dictionary<string, object> pkgNode = files["package.json"] as Dictionary<string, object>;
                if (pkgNode == null || (pkgNode.ContainsKey("unpacked") && Convert.ToBoolean(pkgNode["unpacked"])))
                {
                    throw new InvalidDataException("asar 中 package.json 状态异常");
                }

                int size = Convert.ToInt32(pkgNode["size"]);
                long offset = Convert.ToInt64(pkgNode["offset"]);
                long alignPad = (4L - (jsonLen % 4L)) % 4L;
                long baseOffset = 16L + jsonLen + alignPad;

                fs.Seek(baseOffset + offset, SeekOrigin.Begin);
                byte[] pkgBytes = new byte[size];
                int pkgRead = 0;
                while (pkgRead < size)
                {
                    int n = fs.Read(pkgBytes, pkgRead, size - pkgRead);
                    if (n <= 0) break;
                    pkgRead += n;
                }
                string pkgJson = Encoding.UTF8.GetString(pkgBytes, 0, pkgRead);
                return serializer.Deserialize<Dictionary<string, object>>(pkgJson);
            }
        }

        internal static bool IsKookProcessRunning()
        {
            try
            {
                Process[] procs = Process.GetProcessesByName("KOOK");
                bool any = procs.Length > 0;
                foreach (Process p in procs)
                {
                    p.Dispose();
                }
                return any;
            }
            catch
            {
                return false;
            }
        }

        internal static bool StopKookAndWait(int timeoutMs)
        {
            if (!IsKookProcessRunning()) return false;

            try
            {
                ProcessStartInfo psi = new ProcessStartInfo("taskkill", "/IM KOOK.exe /F");
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                using (Process proc = Process.Start(psi))
                {
                    if (proc != null) proc.WaitForExit(3000);
                }
            }
            catch
            {
            }

            Stopwatch sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < timeoutMs)
            {
                if (!IsKookProcessRunning())
                {
                    Thread.Sleep(500);
                    return true;
                }
                Thread.Sleep(250);
            }
            return true;
        }

        internal static bool RelaunchKook(KookInstallLocation loc)
        {
            if (loc == null || string.IsNullOrEmpty(loc.Root)) return false;

            string updateExe = Path.Combine(loc.Root, "Update.exe");
            if (File.Exists(updateExe))
            {
                ProcessStartInfo psi = new ProcessStartInfo(updateExe, "--processStart KOOK.exe");
                psi.UseShellExecute = true;
                Process.Start(psi);
                return true;
            }

            string directExe = Path.Combine(loc.Root, "KOOK.exe");
            if (File.Exists(directExe))
            {
                ProcessStartInfo psi = new ProcessStartInfo(directExe);
                psi.UseShellExecute = true;
                Process.Start(psi);
                return true;
            }

            string parent = Path.GetDirectoryName(loc.Root);
            if (!string.IsNullOrEmpty(parent))
            {
                string parentUpdate = Path.Combine(parent, "Update.exe");
                if (File.Exists(parentUpdate))
                {
                    ProcessStartInfo psi = new ProcessStartInfo(parentUpdate, "--processStart KOOK.exe");
                    psi.UseShellExecute = true;
                    Process.Start(psi);
                    return true;
                }
            }
            return false;
        }

        private static bool IsLockException(Exception ex)
        {
            if (ex is IOException)
            {
                int hr = Marshal.GetHRForException(ex) & 0xFFFF;
                if (hr == 32 || hr == 33) return true;
                return IsKookProcessRunning();
            }
            if (ex is UnauthorizedAccessException)
            {
                return IsKookProcessRunning();
            }
            return false;
        }

        private static bool IsReparsePoint(string dirPath)
        {
            try
            {
                if (!Directory.Exists(dirPath)) return false;
                FileAttributes attrs = File.GetAttributes(dirPath);
                return (attrs & FileAttributes.ReparsePoint) != 0;
            }
            catch
            {
                return false;
            }
        }

        private static void CreateJunction(string junctionPath, string targetPath)
        {
            string args = string.Format("/c mklink /J \"{0}\" \"{1}\"", junctionPath, targetPath);
            ProcessStartInfo psi = new ProcessStartInfo("cmd.exe", args);
            psi.CreateNoWindow = true;
            psi.UseShellExecute = false;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            using (Process p = Process.Start(psi))
            {
                string stdOut = p.StandardOutput.ReadToEnd();
                string stdErr = p.StandardError.ReadToEnd();
                p.WaitForExit();
                if (p.ExitCode != 0 || !IsReparsePoint(junctionPath))
                {
                    throw new IOException(string.Format("创建目录联接失败 (exit={0}): {1} {2}", p.ExitCode, stdOut, stdErr));
                }
            }
        }

        private static void RemoveJunctionSafely(string junctionPath)
        {
            if (IsReparsePoint(junctionPath))
            {
                // 严禁递归删除，只删除 ReparsePoint 本身
                Directory.Delete(junctionPath, false);
            }
        }

        internal static InstallResult InstallToAppDir(string appDir)
        {
            InstallResult res = new InstallResult();
            res.AppDir = appDir;

            string resourcesDir = Path.Combine(appDir, "resources");
            string asarPath = Path.Combine(resourcesDir, "app.asar");
            string origAsarPath = Path.Combine(resourcesDir, "app-orig.asar");
            string unpackedSrc = Path.Combine(resourcesDir, "app.asar.unpacked");
            string unpackedJunction = Path.Combine(resourcesDir, "app-orig.asar.unpacked");
            string targetAppDir = Path.Combine(resourcesDir, "app");

            bool hasAsar = File.Exists(asarPath);
            bool hasOrigAsar = File.Exists(origAsarPath);

            if (!hasAsar && !hasOrigAsar)
            {
                throw new FileNotFoundException("未找到 app.asar 或 app-orig.asar", asarPath);
            }

            try
            {
                if (hasAsar && !hasOrigAsar)
                {
                    File.Move(asarPath, origAsarPath);
                }
                else if (hasAsar && hasOrigAsar)
                {
                    string backupPath = Path.Combine(resourcesDir, "app-orig.asar.bak");
                    if (File.Exists(backupPath)) File.Delete(backupPath);
                    File.Move(origAsarPath, backupPath);
                    try
                    {
                        File.Move(asarPath, origAsarPath);
                        File.Delete(backupPath);
                    }
                    catch
                    {
                        if (!File.Exists(origAsarPath) && File.Exists(backupPath))
                        {
                            try { File.Move(backupPath, origAsarPath); } catch { }
                        }
                        throw;
                    }
                }

                if (Directory.Exists(unpackedSrc) && !Directory.Exists(unpackedJunction))
                {
                    CreateJunction(unpackedJunction, unpackedSrc);
                }

                Dictionary<string, object> origPkg = ReadPackageJsonFromAsar(origAsarPath);
                string pkgName = origPkg.ContainsKey("name") ? Convert.ToString(origPkg["name"]) : "KOOK";
                string pkgVersion = origPkg.ContainsKey("version") ? Convert.ToString(origPkg["version"]) : "0.0.0";
                string pkgBuildVersion = origPkg.ContainsKey("buildVersion") ? Convert.ToString(origPkg["buildVersion"]) : pkgVersion;
                string pkgHomepage = origPkg.ContainsKey("homepage") ? Convert.ToString(origPkg["homepage"]) : "https://www.kookapp.cn";
                object pkgAuthor = origPkg.ContainsKey("author") ? origPkg["author"] : new Dictionary<string, object> { { "name", "KOOK" } };

                Dictionary<string, object> loaderPkg = new Dictionary<string, object>();
                loaderPkg["name"] = pkgName;
                loaderPkg["version"] = pkgVersion;
                loaderPkg["buildVersion"] = pkgBuildVersion;
                loaderPkg["private"] = true;
                loaderPkg["author"] = pkgAuthor;
                loaderPkg["homepage"] = pkgHomepage;
                loaderPkg["main"] = "index.js";
                loaderPkg[LoaderMarker] = true;

                Directory.CreateDirectory(targetAppDir);
                JavaScriptSerializer serializer = new JavaScriptSerializer();
                string loaderPkgJson = serializer.Serialize(loaderPkg) + Environment.NewLine;
                File.WriteAllText(Path.Combine(targetAppDir, "package.json"), loaderPkgJson, new UTF8Encoding(false));

                foreach (string fileName in EmbeddedFiles)
                {
                    byte[] data = ReadEmbeddedResource(fileName);
                    File.WriteAllBytes(Path.Combine(targetAppDir, fileName), data);
                }

                res.TargetAppDir = targetAppDir;
                res.Version = pkgVersion;
                res.AsarBytes = new FileInfo(origAsarPath).Length;
                return res;
            }
            catch (Exception ex)
            {
                if (IsLockException(ex))
                {
                    res.Locked = true;
                    res.ErrorMessage = ex.Message;
                    return res;
                }
                if (ex is UnauthorizedAccessException)
                {
                    res.NeedsElevation = true;
                    res.ErrorMessage = ex.Message;
                    return res;
                }
                throw;
            }
        }

        internal static UninstallResult UninstallFromAppDir(string appDir)
        {
            UninstallResult res = new UninstallResult();
            res.AppDir = appDir;

            string resourcesDir = Path.Combine(appDir, "resources");
            string asarPath = Path.Combine(resourcesDir, "app.asar");
            string origAsarPath = Path.Combine(resourcesDir, "app-orig.asar");
            string unpackedJunction = Path.Combine(resourcesDir, "app-orig.asar.unpacked");
            string targetAppDir = Path.Combine(resourcesDir, "app");
            string pkgPath = Path.Combine(targetAppDir, "package.json");

            try
            {
                bool loaderRemoved = false;
                if (Directory.Exists(targetAppDir))
                {
                    if (!File.Exists(pkgPath))
                    {
                        res.Status = "skipped-unknown-app-dir";
                        return res;
                    }
                    JavaScriptSerializer serializer = new JavaScriptSerializer();
                    Dictionary<string, object> pkg = serializer.Deserialize<Dictionary<string, object>>(
                        File.ReadAllText(pkgPath, Encoding.UTF8)
                    );
                    if (pkg == null || !pkg.ContainsKey(LoaderMarker) || !Convert.ToBoolean(pkg[LoaderMarker]))
                    {
                        res.Status = "skipped-non-plugin-dir";
                        return res;
                    }
                    Directory.Delete(targetAppDir, true);
                    loaderRemoved = true;
                }

                RemoveJunctionSafely(unpackedJunction);

                bool asarRestored = false;
                if (File.Exists(origAsarPath) && !File.Exists(asarPath))
                {
                    File.Move(origAsarPath, asarPath);
                    asarRestored = true;
                }

                res.Status = (loaderRemoved || asarRestored) ? "uninstalled" : "not-installed";
                return res;
            }
            catch (Exception ex)
            {
                if (IsLockException(ex))
                {
                    res.Status = "locked";
                    res.Locked = true;
                    res.ErrorMessage = ex.Message;
                    return res;
                }
                if (ex is UnauthorizedAccessException)
                {
                    res.Status = "unauthorized";
                    res.NeedsElevation = true;
                    res.ErrorMessage = ex.Message;
                    return res;
                }
                throw;
            }
        }

        internal static AppDirStatus GetAppDirStatus(string appDir)
        {
            AppDirStatus st = new AppDirStatus();
            st.AppDir = appDir;

            string resourcesDir = Path.Combine(appDir, "resources");
            string asarPath = Path.Combine(resourcesDir, "app.asar");
            string origAsarPath = Path.Combine(resourcesDir, "app-orig.asar");
            string unpackedSrc = Path.Combine(resourcesDir, "app.asar.unpacked");
            string unpackedJunction = Path.Combine(resourcesDir, "app-orig.asar.unpacked");
            string targetAppDir = Path.Combine(resourcesDir, "app");

            bool hasAsar = File.Exists(asarPath);
            bool hasOrigAsar = File.Exists(origAsarPath);
            st.ShadowedByAsar = hasAsar;
            st.HasOrigAsar = hasOrigAsar;
            st.OrigAsarBytes = hasOrigAsar ? new FileInfo(origAsarPath).Length : 0;
            st.AsarBytes = hasOrigAsar ? st.OrigAsarBytes : (hasAsar ? new FileInfo(asarPath).Length : 0);

            bool unpackedExists = Directory.Exists(unpackedSrc);
            st.JunctionOk = !unpackedExists || IsReparsePoint(unpackedJunction);

            bool isOurLoader = false;
            bool filesOk = false;
            if (Directory.Exists(targetAppDir))
            {
                string pkgPath = Path.Combine(targetAppDir, "package.json");
                if (File.Exists(pkgPath))
                {
                    try
                    {
                        JavaScriptSerializer serializer = new JavaScriptSerializer();
                        Dictionary<string, object> pkg = serializer.Deserialize<Dictionary<string, object>>(
                            File.ReadAllText(pkgPath, Encoding.UTF8)
                        );
                        if (pkg != null && pkg.ContainsKey(LoaderMarker))
                        {
                            isOurLoader = Convert.ToBoolean(pkg[LoaderMarker]);
                        }
                        if (pkg != null && pkg.ContainsKey("version"))
                        {
                            st.Version = Convert.ToString(pkg["version"]);
                        }
                    }
                    catch
                    {
                    }
                }

                filesOk = isOurLoader && File.Exists(pkgPath);
                if (filesOk)
                {
                    foreach (string name in EmbeddedFiles)
                    {
                        string fp = Path.Combine(targetAppDir, name);
                        if (!File.Exists(fp) || new FileInfo(fp).Length <= 0)
                        {
                            filesOk = false;
                            break;
                        }
                    }
                }
            }

            st.Installed = filesOk;
            st.Active = filesOk && !st.ShadowedByAsar && st.HasOrigAsar && st.JunctionOk;
            return st;
        }
    }

    internal sealed class MainForm : Form
    {
        private readonly TextBox txtKookDir;
        private readonly Button btnBrowse;
        private readonly Button btnRefresh;
        private readonly Label lblSummary;
        private readonly Button btnInstall;
        private readonly Button btnUninstall;
        private readonly Button btnOpenLog;
        private readonly TextBox txtLog;

        public MainForm(string initialDir)
        {
            Text = "KOOK 语音 dB 音量调节插件 - 安装器 v1.2.0";
            ClientSize = new Size(560, 456);
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(30, 31, 36);
            ForeColor = Color.FromArgb(235, 238, 245);
            Font = new Font("Microsoft YaHei UI", 9F, FontStyle.Regular, GraphicsUnit.Point);

            Panel headerPanel = new Panel();
            headerPanel.Dock = DockStyle.Top;
            headerPanel.Height = 68;
            headerPanel.BackColor = Color.FromArgb(38, 40, 46);
            headerPanel.Padding = new Padding(16, 12, 16, 10);

            Label lblTitle = new Label();
            lblTitle.Text = "KOOK 语音用户音量 dB 调节插件";
            lblTitle.Font = new Font("Microsoft YaHei UI", 12F, FontStyle.Bold, GraphicsUnit.Point);
            lblTitle.ForeColor = Color.FromArgb(103, 212, 43);
            lblTitle.AutoSize = true;
            lblTitle.Location = new Point(16, 11);

            Label lblSub = new Label();
            lblSub.Text = "对数 dB 刻度 (-40 ~ +12 dB) · 独立入场/离场音效与伴奏混音 · 无损不改 app.asar";
            lblSub.Font = new Font("Microsoft YaHei UI", 8.5F, FontStyle.Regular, GraphicsUnit.Point);
            lblSub.ForeColor = Color.FromArgb(175, 180, 192);
            lblSub.AutoSize = true;
            lblSub.Location = new Point(16, 39);

            headerPanel.Controls.Add(lblTitle);
            headerPanel.Controls.Add(lblSub);
            Controls.Add(headerPanel);

            Label lblPathTitle = new Label();
            lblPathTitle.Text = "KOOK 安装目录：";
            lblPathTitle.AutoSize = true;
            lblPathTitle.Location = new Point(16, 84);
            Controls.Add(lblPathTitle);

            txtKookDir = new TextBox();
            txtKookDir.Location = new Point(16, 106);
            txtKookDir.Size = new Size(376, 25);
            txtKookDir.BackColor = Color.FromArgb(43, 45, 51);
            txtKookDir.ForeColor = Color.White;
            txtKookDir.BorderStyle = BorderStyle.FixedSingle;
            Controls.Add(txtKookDir);

            btnBrowse = CreateButton("浏览...", new Point(400, 105), new Size(70, 26), Color.FromArgb(62, 66, 75), Color.White);
            btnBrowse.Click += new EventHandler(OnBrowseClick);
            Controls.Add(btnBrowse);

            btnRefresh = CreateButton("刷新", new Point(476, 105), new Size(68, 26), Color.FromArgb(62, 66, 75), Color.White);
            btnRefresh.Click += new EventHandler(OnRefreshClick);
            Controls.Add(btnRefresh);

            Panel statusCard = new Panel();
            statusCard.Location = new Point(16, 142);
            statusCard.Size = new Size(528, 72);
            statusCard.BackColor = Color.FromArgb(40, 42, 48);
            statusCard.Padding = new Padding(12);

            lblSummary = new Label();
            lblSummary.Location = new Point(12, 10);
            lblSummary.Size = new Size(504, 52);
            lblSummary.ForeColor = Color.FromArgb(220, 224, 232);
            lblSummary.Text = "正在检测 KOOK 安装状态...";
            statusCard.Controls.Add(lblSummary);
            Controls.Add(statusCard);

            btnInstall = CreateButton("一键安装 / 更新插件", new Point(16, 226), new Size(192, 36), Color.FromArgb(88, 185, 36), Color.White);
            btnInstall.Font = new Font("Microsoft YaHei UI", 9.5F, FontStyle.Bold, GraphicsUnit.Point);
            btnInstall.Click += new EventHandler(OnInstallClick);
            Controls.Add(btnInstall);

            btnUninstall = CreateButton("一键卸载还原", new Point(220, 226), new Size(160, 36), Color.FromArgb(180, 65, 65), Color.White);
            btnUninstall.Font = new Font("Microsoft YaHei UI", 9.5F, FontStyle.Bold, GraphicsUnit.Point);
            btnUninstall.Click += new EventHandler(OnUninstallClick);
            Controls.Add(btnUninstall);

            btnOpenLog = CreateButton("查看注入诊断日志", new Point(392, 226), new Size(152, 36), Color.FromArgb(62, 66, 75), Color.White);
            btnOpenLog.Click += new EventHandler(OnOpenLogClick);
            Controls.Add(btnOpenLog);

            txtLog = new TextBox();
            txtLog.Location = new Point(16, 274);
            txtLog.Size = new Size(528, 134);
            txtLog.Multiline = true;
            txtLog.ReadOnly = true;
            txtLog.ScrollBars = ScrollBars.Vertical;
            txtLog.BackColor = Color.FromArgb(22, 23, 27);
            txtLog.ForeColor = Color.FromArgb(200, 206, 218);
            txtLog.BorderStyle = BorderStyle.FixedSingle;
            txtLog.Font = new Font("Consolas", 8.5F, FontStyle.Regular, GraphicsUnit.Point);
            Controls.Add(txtLog);

            Label lblTip = new Label();
            lblTip.Location = new Point(16, 418);
            lblTip.Size = new Size(528, 28);
            lblTip.Font = new Font("Microsoft YaHei UI", 8F, FontStyle.Regular, GraphicsUnit.Point);
            lblTip.ForeColor = Color.FromArgb(148, 154, 168);
            lblTip.Text = "使用技巧：滚轮微调 ±0.5 dB（Shift ±0.1 dB）· 双击复位 · 右键 dB 切换量程 · 左下角混音按钮调音效/伴奏";
            Controls.Add(lblTip);

            KookInstallLocation found = CoreInstaller.FindKookRoot(initialDir);
            if (found != null)
            {
                txtKookDir.Text = found.Root;
            }
            RefreshStatus();
        }

        private static Button CreateButton(string text, Point location, Size size, Color back, Color fore)
        {
            Button btn = new Button();
            btn.Text = text;
            btn.Location = location;
            btn.Size = size;
            btn.FlatStyle = FlatStyle.Flat;
            btn.FlatAppearance.BorderSize = 0;
            btn.BackColor = back;
            btn.ForeColor = fore;
            btn.Cursor = Cursors.Hand;
            return btn;
        }

        private void AppendLog(string msg)
        {
            if (txtLog.TextLength > 0)
            {
                txtLog.AppendText(Environment.NewLine);
            }
            txtLog.AppendText(msg);
        }

        private void RefreshStatus()
        {
            string explicitPath = string.IsNullOrEmpty(txtKookDir.Text.Trim()) ? null : txtKookDir.Text.Trim();
            KookInstallLocation found = CoreInstaller.FindKookRoot(explicitPath);
            bool kookRunning = CoreInstaller.IsKookProcessRunning();

            if (found == null)
            {
                lblSummary.ForeColor = Color.FromArgb(245, 166, 35);
                lblSummary.Text = string.Format(
                    "未检测到 KOOK 安装目录，请点击「浏览...」手动选择。\r\nKOOK 运行状态：{0}",
                    kookRunning ? "正在运行" : "未运行"
                );
                return;
            }

            if (!string.Equals(txtKookDir.Text.Trim(), found.Root, StringComparison.OrdinalIgnoreCase))
            {
                txtKookDir.Text = found.Root;
            }

            List<string> verSummaries = new List<string>();
            bool anyActive = false;
            bool anyShadowed = false;
            foreach (string dir in found.AppDirs)
            {
                AppDirStatus st = CoreInstaller.GetAppDirStatus(dir);
                if (st.Active) anyActive = true;
                if (st.ShadowedByAsar && st.Installed) anyShadowed = true;
                string tag = st.Active ? "已激活" : (st.ShadowedByAsar && st.Installed ? "待切换重启" : "原版未安装");
                verSummaries.Add(string.Format("{0} ({1})", Path.GetFileName(dir), tag));
            }

            lblSummary.ForeColor = anyActive
                ? Color.FromArgb(103, 212, 43)
                : (anyShadowed ? Color.FromArgb(245, 166, 35) : Color.FromArgb(220, 224, 232));

            lblSummary.Text = string.Format(
                "版本状态：{0}\r\nKOOK 运行状态：{1}",
                string.Join(" | ", verSummaries.ToArray()),
                kookRunning ? "正在运行（安装/卸载时可自动关闭并重启）" : "未运行"
            );
        }

        private void OnBrowseClick(object sender, EventArgs e)
        {
            using (FolderBrowserDialog dlg = new FolderBrowserDialog())
            {
                dlg.Description = "请选择 KOOK 安装根目录（包含 app-x.x.x 或 resources\\app.asar）";
                if (Directory.Exists(txtKookDir.Text.Trim()))
                {
                    dlg.SelectedPath = txtKookDir.Text.Trim();
                }
                if (dlg.ShowDialog(this) == DialogResult.OK)
                {
                    txtKookDir.Text = dlg.SelectedPath;
                    RefreshStatus();
                }
            }
        }

        private void OnRefreshClick(object sender, EventArgs e)
        {
            RefreshStatus();
            AppendLog("[状态已刷新]");
        }

        private bool ConfirmAndStopIfRunning(string actionLabel)
        {
            if (!CoreInstaller.IsKookProcessRunning()) return false;
            DialogResult dr = MessageBox.Show(
                this,
                string.Format("检测到 KOOK.exe 正在运行，需先关闭才能{0}。\r\n是否自动关闭并在完成后重启 KOOK？", actionLabel),
                "需要关闭 KOOK",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Question
            );
            if (dr != DialogResult.Yes)
            {
                AppendLog("[已取消] 用户选择暂不关闭 KOOK。");
                return false;
            }
            AppendLog("正在关闭 KOOK.exe ...");
            Application.DoEvents();
            CoreInstaller.StopKookAndWait(6000);
            return true;
        }

        private void PromptElevationIfNeeded(string cliFlag, string kookRoot)
        {
            DialogResult dr = MessageBox.Show(
                this,
                "目标目录没有写入权限（可能安装于 C:\\Program Files 等系统目录）。\r\n是否以管理员身份重新启动本安装器继续执行？",
                "需要管理员权限",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Warning
            );
            if (dr == DialogResult.Yes)
            {
                try
                {
                    string exePath = Assembly.GetExecutingAssembly().Location;
                    ProcessStartInfo psi = new ProcessStartInfo(exePath, string.Format("--kook-dir \"{0}\"", kookRoot));
                    psi.Verb = "runas";
                    psi.UseShellExecute = true;
                    Process.Start(psi);
                    Close();
                }
                catch (Exception ex)
                {
                    AppendLog("[提权失败] " + ex.Message);
                }
            }
        }

        private void OnInstallClick(object sender, EventArgs e)
        {
            string explicitPath = string.IsNullOrEmpty(txtKookDir.Text.Trim()) ? null : txtKookDir.Text.Trim();
            KookInstallLocation found = CoreInstaller.FindKookRoot(explicitPath);
            if (found == null)
            {
                MessageBox.Show(this, "未找到有效的 KOOK 安装目录，请先手动选择路径。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            bool wasRunning = CoreInstaller.IsKookProcessRunning();
            bool stoppedByUs = false;
            if (wasRunning)
            {
                stoppedByUs = ConfirmAndStopIfRunning("切换加载入口");
                if (!stoppedByUs && CoreInstaller.IsKookProcessRunning())
                {
                    return;
                }
            }

            try
            {
                bool anyLocked = false;
                bool needsElev = false;
                foreach (string dir in found.AppDirs)
                {
                    InstallResult res = CoreInstaller.InstallToAppDir(dir);
                    if (res.Locked)
                    {
                        anyLocked = true;
                        AppendLog(string.Format("[{0}] 失败：文件被 KOOK 占用 ({1})", Path.GetFileName(dir), res.ErrorMessage));
                    }
                    else if (res.NeedsElevation)
                    {
                        needsElev = true;
                        AppendLog(string.Format("[{0}] 失败：权限不足 ({1})", Path.GetFileName(dir), res.ErrorMessage));
                    }
                    else
                    {
                        AppendLog(string.Format("[{0}] 安装成功 -> KOOK v{1} (app-orig.asar: {2} bytes)", Path.GetFileName(dir), res.Version, res.AsarBytes));
                    }
                }

                RefreshStatus();

                if (needsElev)
                {
                    PromptElevationIfNeeded("--install", found.Root);
                    return;
                }

                if (anyLocked)
                {
                    MessageBox.Show(this, "部分版本仍被进程占用，请彻底退出托盘中的 KOOK 后再试。", "文件被占用", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }

                if (stoppedByUs)
                {
                    CoreInstaller.RelaunchKook(found);
                    AppendLog("已自动重启 KOOK！请进入语音频道右键成员测试 dB 滑块。");
                    MessageBox.Show(this, "插件安装成功，并已自动重启 KOOK！", "安装完成", MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
                else
                {
                    MessageBox.Show(this, "插件安装成功！现在启动 KOOK 客户端即可使用 dB 音量调节。", "安装完成", MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
            }
            catch (Exception ex)
            {
                AppendLog("[安装异常] " + ex.Message);
                MessageBox.Show(this, "安装出错：\r\n" + ex.Message, "错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void OnUninstallClick(object sender, EventArgs e)
        {
            string explicitPath = string.IsNullOrEmpty(txtKookDir.Text.Trim()) ? null : txtKookDir.Text.Trim();
            KookInstallLocation found = CoreInstaller.FindKookRoot(explicitPath);
            if (found == null)
            {
                MessageBox.Show(this, "未找到有效的 KOOK 安装目录。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            bool wasRunning = CoreInstaller.IsKookProcessRunning();
            bool stoppedByUs = false;
            if (wasRunning)
            {
                stoppedByUs = ConfirmAndStopIfRunning("恢复原版 app.asar");
                if (!stoppedByUs && CoreInstaller.IsKookProcessRunning())
                {
                    return;
                }
            }

            try
            {
                bool anyLocked = false;
                bool needsElev = false;
                foreach (string dir in found.AppDirs)
                {
                    UninstallResult res = CoreInstaller.UninstallFromAppDir(dir);
                    if (res.Locked)
                    {
                        anyLocked = true;
                        AppendLog(string.Format("[{0}] 卸载被占用：{1}", Path.GetFileName(dir), res.ErrorMessage));
                    }
                    else if (res.NeedsElevation)
                    {
                        needsElev = true;
                        AppendLog(string.Format("[{0}] 权限不足：{1}", Path.GetFileName(dir), res.ErrorMessage));
                    }
                    else
                    {
                        AppendLog(string.Format("[{0}] 卸载结果：{1}", Path.GetFileName(dir), res.Status));
                    }
                }

                RefreshStatus();

                if (needsElev)
                {
                    PromptElevationIfNeeded("--uninstall", found.Root);
                    return;
                }

                if (anyLocked)
                {
                    MessageBox.Show(this, "app.asar 仍被占用，请完全退出 KOOK 后重试。", "文件被占用", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }

                if (stoppedByUs)
                {
                    CoreInstaller.RelaunchKook(found);
                    AppendLog("已卸载并自动重启 KOOK，恢复官方原版。");
                }
                MessageBox.Show(this, "插件已安全卸载，KOOK 已恢复原版状态。", "卸载完成", MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            catch (Exception ex)
            {
                AppendLog("[卸载异常] " + ex.Message);
                MessageBox.Show(this, "卸载出错：\r\n" + ex.Message, "错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void OnOpenLogClick(object sender, EventArgs e)
        {
            string logPath = Path.Combine(Path.GetTempPath(), "kook-db-volume.log");
            if (!File.Exists(logPath))
            {
                AppendLog("暂无运行诊断日志（需安装插件并启动一次 KOOK 后才会生成）：" + logPath);
                return;
            }
            try
            {
                string content = File.ReadAllText(logPath, Encoding.UTF8);
                AppendLog("=== " + logPath + " ===");
                AppendLog(content.TrimEnd());
            }
            catch (Exception ex)
            {
                AppendLog("[读取日志失败] " + ex.Message);
            }
        }
    }

    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            string command = null;
            string kookDir = null;
            string logFile = null;
            bool restart = false;

            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (a == "--install") command = "install";
                else if (a == "--uninstall") command = "uninstall";
                else if (a == "--status") command = "status";
                else if (a == "--restart") restart = true;
                else if (a == "--kook-dir" && i + 1 < args.Length) kookDir = args[++i];
                else if (a.StartsWith("--kook-dir=")) kookDir = a.Substring("--kook-dir=".Length);
                else if (a == "--log-file" && i + 1 < args.Length) logFile = args[++i];
                else if (a.StartsWith("--log-file=")) logFile = a.Substring("--log-file=".Length);
            }

            if (command != null)
            {
                return RunCli(command, kookDir, restart, logFile);
            }

            try { NativeMethods.SetProcessDPIAware(); } catch { }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new MainForm(kookDir));
            return 0;
        }

        private static int RunCli(string command, string kookDir, bool restart, string logFile)
        {
            StringBuilder sb = new StringBuilder();
            Action<string> emit = delegate(string line)
            {
                sb.AppendLine(line);
                Console.WriteLine(line);
            };

            int exitCode = 0;
            try
            {
                KookInstallLocation found = CoreInstaller.FindKookRoot(kookDir);
                if (found == null)
                {
                    emit("未找到 KOOK 客户端安装目录，请使用 --kook-dir 指定。");
                    exitCode = 1;
                }
                else
                {
                    emit("检测到 KOOK 目录: " + found.Root);
                    List<string> dirNames = new List<string>();
                    foreach (string d in found.AppDirs) dirNames.Add(Path.GetFileName(d));
                    emit(string.Format("发现版本目录 ({0} 个): {1}", found.AppDirs.Count, string.Join(", ", dirNames.ToArray())));

                    if (command == "status")
                    {
                        foreach (string dir in found.AppDirs)
                        {
                            AppDirStatus st = CoreInstaller.GetAppDirStatus(dir);
                            emit(string.Format(
                                "[{0}] active={1} installed={2} shadowedByAsar={3} origAsarBytes={4} junctionOk={5} version={6}",
                                Path.GetFileName(dir),
                                st.Active,
                                st.Installed,
                                st.ShadowedByAsar,
                                st.OrigAsarBytes,
                                st.JunctionOk,
                                string.IsNullOrEmpty(st.Version) ? "-" : st.Version
                            ));
                        }
                    }
                    else
                    {
                        bool stoppedByUs = false;
                        if (restart)
                        {
                            stoppedByUs = CoreInstaller.StopKookAndWait(6000);
                            if (stoppedByUs) emit("已关闭运行中的 KOOK.exe，继续执行...");
                        }

                        if (command == "uninstall")
                        {
                            foreach (string dir in found.AppDirs)
                            {
                                UninstallResult res = CoreInstaller.UninstallFromAppDir(dir);
                                emit(string.Format("[{0}] 卸载结果: {1}", Path.GetFileName(dir), res.Status));
                                if (res.Locked) exitCode = 2;
                                else if (res.NeedsElevation && exitCode == 0) exitCode = 1;
                            }
                            if (exitCode == 0 && stoppedByUs)
                            {
                                CoreInstaller.RelaunchKook(found);
                                emit("已重新启动 KOOK。");
                            }
                        }
                        else
                        {
                            foreach (string dir in found.AppDirs)
                            {
                                InstallResult res = CoreInstaller.InstallToAppDir(dir);
                                if (res.Locked)
                                {
                                    emit(string.Format("[{0}] 文件被占用: {1}", Path.GetFileName(dir), res.ErrorMessage));
                                    exitCode = 2;
                                }
                                else if (res.NeedsElevation)
                                {
                                    emit(string.Format("[{0}] 权限不足: {1}", Path.GetFileName(dir), res.ErrorMessage));
                                    if (exitCode == 0) exitCode = 1;
                                }
                                else
                                {
                                    emit(string.Format(
                                        "[{0}] 安装成功 -> {1} (KOOK v{2}, app-orig.asar: {3} bytes)",
                                        Path.GetFileName(dir),
                                        res.TargetAppDir,
                                        res.Version,
                                        res.AsarBytes
                                    ));
                                }
                            }
                            if (exitCode == 0 && stoppedByUs)
                            {
                                CoreInstaller.RelaunchKook(found);
                                emit("已重新启动 KOOK。");
                            }
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                emit("错误: " + ex.ToString());
                exitCode = 1;
            }

            if (!string.IsNullOrEmpty(logFile))
            {
                try
                {
                    string parent = Path.GetDirectoryName(Path.GetFullPath(logFile));
                    if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                    File.WriteAllText(logFile, sb.ToString(), new UTF8Encoding(false));
                }
                catch
                {
                }
            }
            return exitCode;
        }
    }
}
