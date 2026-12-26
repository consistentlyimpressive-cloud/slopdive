using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography.X509Certificates;
using System.Text.RegularExpressions;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace Slop
{
    internal static partial class Desktop
    {
        [StructLayout(LayoutKind.Sequential)]
        struct StartupInfo
        {
            public int size;
            public IntPtr reserved,desktop,title;
            public int x,y,width,height,columns,rows,attributes,flags;
            public ushort show,reservedSize;
            public IntPtr reservedData,input,output,error;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct ProcessInfo
        {
            public IntPtr process,thread;
            public int pid,tid;
        }
        [DllImport("kernel32.dll",ExactSpelling=true,CharSet=CharSet.Unicode,SetLastError=true)]
        static extern bool CreateProcessW(string application,System.Text.StringBuilder command,
            IntPtr processAttributes,IntPtr threadAttributes,bool bInheritHandles,uint flags,
            IntPtr environment,string directory,ref StartupInfo startup,out ProcessInfo info);

        // Keep the validated executable explicit and Slop's session pipes private.
        static int StartGuiProcess(string path,string arguments)
        {
            // An opened app belongs to the user, as after a double click. Started as our own child it would
            // close with the AI session, together with any unsaved work in it.
            int started=StartFromExplorer(path,arguments);
            if(started>=0) return started;
            var command=new System.Text.StringBuilder("\""+path+"\"");
            if(arguments.Length!=0) command.Append(' ').Append(arguments);
            var startup=new StartupInfo{size=Marshal.SizeOf(typeof(StartupInfo))};
            ProcessInfo info;
            // Without Explorer, at least leave the caller's job when it allows that (0x01000000).
            if(!CreateProcessW(path,command,IntPtr.Zero,IntPtr.Zero,false,0x01000000,IntPtr.Zero,
                               Path.GetDirectoryName(path),ref startup,out info) &&
               !CreateProcessW(path,command,IntPtr.Zero,IntPtr.Zero,false,0,IntPtr.Zero,
                               Path.GetDirectoryName(path),ref startup,out info))
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            CloseHandle(info.thread);
            CloseHandle(info.process);
            return info.pid;
        }

        static HashSet<int> Running(string path)
        {
            var pids=new HashSet<int>();
            foreach(var p in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(path)))
                using(p)
                {
                    string family;
                    if(string.Equals(ProcessImage(p.Id,out family),path,StringComparison.OrdinalIgnoreCase)) pids.Add(p.Id);
                }
            return pids;
        }
        static object ComMember(object target,string name,System.Reflection.BindingFlags kind,params object[] arguments)
        {
            return target.GetType().InvokeMember(name,kind,null,target,arguments);
        }
        // Ask the desktop's own Explorer window to open the program. Returns its new process, 0 when it
        // was handed to one that already runs, or -1 when Explorer cannot be asked and nothing started.
        static int StartFromExplorer(string path,string arguments)
        {
            object windows=null,browser=null,view=null,shell=null;
            var before=Running(path);
            try
            {
                try
                {
                    const System.Reflection.BindingFlags get=System.Reflection.BindingFlags.GetProperty,call=System.Reflection.BindingFlags.InvokeMethod;
                    windows=Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("9BA05972-F6A8-11CF-A442-00A0C90A8F39"),true));
                    var find=new object[]{0,null,8,0,1}; // The desktop, with its automation object.
                    var byRef=new System.Reflection.ParameterModifier(5);
                    byRef[3]=true;
                    browser=windows.GetType().InvokeMember("FindWindowSW",call,null,windows,find,new[]{byRef},null,null);
                    if(browser==null) return -1;
                    view=ComMember(browser,"Document",get);
                    shell=ComMember(view,"Application",get);
                }
                catch(Exception) { return -1; }
                ComMember(shell,"ShellExecute",System.Reflection.BindingFlags.InvokeMethod,path,arguments,Path.GetDirectoryName(path),"open",1);
            }
            finally
            {
                foreach(var o in new[]{shell,view,browser,windows}) if(o!=null && Marshal.IsComObject(o)) Marshal.ReleaseComObject(o);
            }
            for(var clock=Stopwatch.StartNew();clock.ElapsedMilliseconds<3000;Session.Pause(30))
                foreach(int pid in Running(path)) if(!before.Contains(pid)) return pid;
            return 0;
        }

        static string ExeName(string name)
        {
            if(!Regex.IsMatch(name,@"\A[a-zA-Z0-9_][a-zA-Z0-9_. +()-]{0,119}\z") ||
                Regex.IsMatch(name,@"[. ]\z|\.exe | --",RegexOptions.IgnoreCase))
                throw new Exception("Expected a literal installed GUI app name.");
            return name.EndsWith(".exe",StringComparison.OrdinalIgnoreCase) ? name : name+".exe";
        }

        const string TeamsExe="ms-teams.exe";
        const string TeamsFamily="MSTeams_8wekyb3d8bbwe";
        const string NotepadFamily="Microsoft.WindowsNotepad_8wekyb3d8bbwe";
        const string CalculatorFamily="Microsoft.WindowsCalculator_8wekyb3d8bbwe";
        const string SettingsFamily="windows.immersivecontrolpanel_cw5n1h2txyewy";
        const string SpotifyFamily="SpotifyAB.SpotifyMusic_zpdnekdrzrea0";

        static string OpenName(string requested)
        {
            var name=ExeName(requested);
            switch(name.ToLowerInvariant())
            {
                case "microsoft teams.exe": case "teams.exe": case TeamsExe: return TeamsExe;
                case "calculator.exe": case "calculatorapp.exe": case "calc.exe": return "calc.exe";
                case "settings.exe": case "systemsettings.exe": return "settings.exe";
                case "microsoft edge.exe": case "edge.exe": case "msedge.exe": return "msedge.exe";
                case "google chrome.exe": case "chrome.exe": return "chrome.exe";
                case "file explorer.exe": case "explorer.exe": return "explorer.exe";
                case "notepad.exe": return "notepad.exe";
                case "discord.exe": return "Discord.exe";
                case "spotify.exe": return "Spotify.exe";
                default: return name;
            }
        }

        static readonly Dictionary<string,string> packagedApps=new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);

        // A Store app has no shortcut file. Windows lists it by its display name next to its registered ID.
        // Only one exact name counts, and only an ID that belongs to an installed package.
        static string PackagedApp(string name)
        {
            string label=Path.GetFileNameWithoutExtension(name),found;
            if(packagedApps.TryGetValue(label,out found)) return found;
            object shell=null,folder=null,items=null;
            try
            {
                const System.Reflection.BindingFlags get=System.Reflection.BindingFlags.GetProperty,call=System.Reflection.BindingFlags.InvokeMethod;
                shell=Activator.CreateInstance(Type.GetTypeFromProgID("Shell.Application",true));
                folder=ComMember(shell,"NameSpace",call,"shell:AppsFolder");
                items=folder==null ? null : ComMember(folder,"Items",call);
                int count=items==null ? 0 : (int)ComMember(items,"Count",get);
                for(int i=0;i<count;i++)
                {
                    var item=ComMember(items,"Item",call,i);
                    if(item==null) continue;
                    try
                    {
                        if(!label.Equals(ComMember(item,"Name",get) as string,StringComparison.OrdinalIgnoreCase)) continue;
                        var id=ComMember(item,"Path",get) as string;
                        if(id==null || !Regex.IsMatch(id,@"\A[A-Za-z0-9.-]+_[a-z0-9]{13}![A-Za-z0-9._-]+\z")) continue;
                        if(found!=null && found!=id) return null;
                        found=id;
                    }
                    finally { Marshal.ReleaseComObject(item); }
                }
            }
            catch(COMException) { return null; }
            catch(System.Reflection.TargetInvocationException) { return null; }
            finally { foreach(var o in new[]{items,folder,shell}) if(o!=null && Marshal.IsComObject(o)) Marshal.ReleaseComObject(o); }
            if(found!=null) packagedApps[label]=found;
            return found;
        }

        // Only registered application IDs may reach ActivateApplication.
        static string ActivationId(string name)
        {
            switch(name)
            {
                case TeamsExe: return TeamsFamily+"!MSTeams";
                case "Spotify.exe": return SpotifyFamily+"!Spotify";
                case "settings.exe": return SettingsFamily+"!microsoft.windows.immersivecontrolpanel";
                case "calc.exe": return CalculatorFamily+"!App";
                case "notepad.exe": return NotepadFamily+"!App";
                default: return PackagedApp(name);
            }
        }

        [DllImport("kernel32.dll",ExactSpelling=true,CharSet=CharSet.Unicode)]
        static extern int GetPackageFamilyName(IntPtr process,ref uint length,System.Text.StringBuilder family);

        // Query-limited access works across package boundaries and install volumes.
        static string ProcessImage(int pid,out string family)
        {
            family=null;
            var handle=OpenProcess(0x1000,false,pid);
            if(handle==IntPtr.Zero) return null;
            try
            {
                var path=new System.Text.StringBuilder(32768);
                int size=path.Capacity;
                if(!QueryFullProcessImageName(handle,0,path,ref size)) return null;
                uint length=128;
                var value=new System.Text.StringBuilder((int)length);
                if(GetPackageFamilyName(handle,ref length,value)==0) family=value.ToString();
                return path.ToString();
            }
            finally { CloseHandle(handle); }
        }

        [ComImport,Guid("2E941141-7F97-4756-BA1D-9DECDE894A3D"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IActivationManager
        {
            void ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string id,
                [MarshalAs(UnmanagedType.LPWStr)] string arguments,uint options,out uint pid);
        }
        static IActivationManager ActivationManager()
        {
            var cls=Type.GetTypeFromCLSID(new Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C"),true);
            return (IActivationManager)Activator.CreateInstance(cls);
        }
        static object OpenPackage(string name)
        {
            var manager=ActivationManager();
            try
            {
                uint pid;
                string id=ActivationId(name);
                if(id==null) throw new Exception("App does not support package activation.");
                Session.CheckDesktop();
                Session.CheckDisplay();
                manager.ActivateApplication(id,null,0,out pid);
                string family,file=ProcessImage((int)pid,out family);
                return new { launched=name,app=Path.GetFileNameWithoutExtension(file ?? name),pid=pid };
            }
            finally { Marshal.ReleaseComObject(manager); }
        }

        // Discord's version-independent launcher lives outside App Paths.
        // Trust only the signed launcher at this fixed location. No PATH, cwd,
        // shell arguments, version scans or launch of an arbitrary user file.
        [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]
        sealed class FileInfoTrust
        {
            public int size=Marshal.SizeOf(typeof(FileInfoTrust));
            [MarshalAs(UnmanagedType.LPWStr)] public string path;
            public IntPtr file,subject;
        }
        [StructLayout(LayoutKind.Sequential)]
        sealed class TrustData
        {
            public int size=Marshal.SizeOf(typeof(TrustData));
            public IntPtr policy,sip;
            public uint ui=2,revocation=0,choice=1;
            public IntPtr file;
            public uint state=0;
            public IntPtr data,url;
            public uint flags=0x1000,context=0; // cache only, no network fetch
            public IntPtr settings;
        }
        [DllImport("wintrust.dll",ExactSpelling=true)]
        static extern int WinVerifyTrust(IntPtr hwnd,ref Guid action,[In,Out] TrustData data);

        // Keep the verified image read-locked only for this serialized Open
        // operation. A replacement file can have the same length and timestamp.
        [ThreadStatic] static FileStream verifiedImage;
        [ThreadStatic] static string verifiedPublisher;

        static bool PollPublisher(string path,string publisher)
        {
            if(verifiedImage!=null && SamePath(verifiedImage.Name,path) && verifiedPublisher==publisher) return true;
            if(verifiedImage!=null) verifiedImage.Dispose();
            verifiedPublisher=null;
            verifiedImage=File.OpenRead(path);
            if(!TrustedPublisher(path,publisher)) return false;
            verifiedPublisher=publisher;
            return true;
        }

        static bool TrustedPublisher(string path,string publisher)
        {
            var action=new Guid("00AAC56B-CD44-11D0-8CC2-00C04FC295EE");
            var file=new FileInfoTrust{path=path};
            var ptr=Marshal.AllocHGlobal(file.size);
            try
            {
                Marshal.StructureToPtr(file,ptr,false);
                try
                {
                    if(WinVerifyTrust(new IntPtr(-1),ref action,new TrustData{file=ptr})!=0) return false;
                    using(var signed=X509Certificate.CreateFromSignedFile(path))
                    using(var cert=new X509Certificate2(signed))
                        return cert.GetNameInfo(X509NameType.SimpleName,false)==publisher;
                }
                finally { Marshal.DestroyStructure(ptr,typeof(FileInfoTrust)); }
            }
            finally { Marshal.FreeHGlobal(ptr); }
        }
        static string AppDirectory(Environment.SpecialFolder folder,string name)
        {
            string root=Environment.GetFolderPath(folder);
            if(string.IsNullOrEmpty(root) || !Path.IsPathRooted(root)) throw new Exception("App directory unavailable.");
            return Path.Combine(root,name);
        }
        static string DiscordRoot
        {
            get { return AppDirectory(Environment.SpecialFolder.LocalApplicationData,"Discord"); }
        }
        static string SpotifyPath
        {
            get { return Path.Combine(AppDirectory(Environment.SpecialFolder.ApplicationData,"Spotify"),"Spotify.exe"); }
        }

        static bool RegularPath(string path)
        {
            if(path.Length<4 || path[1]!=':' || path[2]!='\\') return false;
            for(string part=path;part!=null;part=Path.GetDirectoryName(part))
                if((File.GetAttributes(part)&FileAttributes.ReparsePoint)!=0) return false;
            return true;
        }

        [DllImport("kernel32.dll",ExactSpelling=true,CharSet=CharSet.Unicode,SetLastError=true)]
        static extern uint GetFinalPathNameByHandleW(Microsoft.Win32.SafeHandles.SafeFileHandle file,
            System.Text.StringBuilder path,uint size,uint flags);

        // Where a file really is, also behind a substituted or mapped drive.
        // Null unless that is a path on a drive.
        static string FinalPath(string path)
        {
            using(var file=new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.ReadWrite|FileShare.Delete))
            {
                var text=new System.Text.StringBuilder(32768);
                uint length=GetFinalPathNameByHandleW(file.SafeFileHandle,text,(uint)text.Capacity,0);
                string final=text.ToString();
                return length>7 && length<text.Capacity && final.StartsWith(@"\\?\",StringComparison.Ordinal) && final[5]==':' ?
                    final.Substring(4) : null;
            }
        }

        // ---- Start menu shortcuts ----
        // Many installers register an app only here, in a nested folder. Read the
        // shortcuts, never run them: a name selects one local executable, which
        // then passes the same checks as any registered path and gets no arguments.
        const int MenuDepth=4,MenuEntries=4096;

        [ComImport,Guid("000214F9-0000-0000-C000-000000000046"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IShellLink
        {
            void GetPath([Out,MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder file,int size,IntPtr find,uint flags);
            void GetIDList(out IntPtr list);
            void SetIDList(IntPtr list);
            void GetDescription([Out,MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder text,int size);
            void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string text);
            void GetWorkingDirectory([Out,MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder folder,int size);
            void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string folder);
            void GetArguments([Out,MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder arguments,int size);
        }
        [DllImport("msi.dll",ExactSpelling=true,CharSet=CharSet.Unicode)]
        static extern uint MsiGetShortcutTargetW(string shortcut,System.Text.StringBuilder product,
            System.Text.StringBuilder feature,System.Text.StringBuilder component);
        [DllImport("msi.dll",ExactSpelling=true,CharSet=CharSet.Unicode)]
        static extern int MsiGetComponentPathW(string product,string component,System.Text.StringBuilder path,ref int size);

        static void MenuShortcuts(string folder,int depth,List<string> found)
        {
            string[] files,folders;
            try
            {
                files=Directory.GetFiles(folder,"*.lnk");
                folders=depth<MenuDepth ? Directory.GetDirectories(folder) : new string[0];
            }
            catch(IOException) { return; }
            catch(UnauthorizedAccessException) { return; }
            foreach(string file in files)
            {
                if(found.Count>=MenuEntries) return;
                if(file.EndsWith(".lnk",StringComparison.OrdinalIgnoreCase)) found.Add(file);
            }
            foreach(string next in folders)
            {
                // A junction can loop or lead out of the Start menu.
                try { if((File.GetAttributes(next)&FileAttributes.ReparsePoint)!=0) continue; }
                catch(IOException) { continue; }
                catch(UnauthorizedAccessException) { continue; }
                MenuShortcuts(next,depth+1,found);
            }
        }

        // The root of a Start menu, with no link in any part of its path.
        static bool MenuRoot(string root)
        {
            if(string.IsNullOrEmpty(root) || !Path.IsPathRooted(root) || root.StartsWith(@"\\",StringComparison.Ordinal)) return false;
            try { return RegularPath(Path.GetFullPath(root)); }
            catch(ArgumentException) { return false; }
            catch(NotSupportedException) { return false; }
            catch(IOException) { return false; }
            catch(UnauthorizedAccessException) { return false; }
        }

        // Where a shortcut points, or null when it needs arguments. Such an entry
        // means something other than its executable, and Slop never passes any.
        static string ShortcutTarget(string shortcut)
        {
            object link=null;
            try
            {
                // The folders above it were checked on the way here.
                if((File.GetAttributes(shortcut)&FileAttributes.ReparsePoint)!=0) return null;
                var header=new byte[24];
                using(var file=File.OpenRead(shortcut))
                    if(file.Length>1048576 || file.Read(header,0,24)!=24 || BitConverter.ToInt32(header,0)!=0x4C) return null;
                link=Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("00021401-0000-0000-C000-000000000046"),true));
                ((System.Runtime.InteropServices.ComTypes.IPersistFile)link).Load(shortcut,0);
                var text=new System.Text.StringBuilder(1024);
                ((IShellLink)link).GetArguments(text,text.Capacity);
                if(text.ToString().Trim().Length!=0) return null;
                if((BitConverter.ToInt32(header,20)&0x1000)!=0)
                {
                    // Windows Installer shortcuts name a component. Their own
                    // target is only an icon file. Look up, never install.
                    var product=new System.Text.StringBuilder(39);
                    var component=new System.Text.StringBuilder(39);
                    if(MsiGetShortcutTargetW(shortcut,product,new System.Text.StringBuilder(39),component)!=0) return null;
                    int size=text.Capacity;
                    return MsiGetComponentPathW(product.ToString(),component.ToString(),text,ref size)==3 ? text.ToString() : null;
                }
                text.Length=0;
                ((IShellLink)link).GetPath(text,text.Capacity,IntPtr.Zero,0);
                return text.ToString();
            }
            catch(Exception) { return null; } // one damaged shortcut never hides the others
            finally { if(link!=null) Marshal.ReleaseComObject(link); }
        }

        // Only an existing executable on a local drive. Never an uninstaller or
        // the icon file of a Windows Installer shortcut.
        static bool MenuExecutable(string path)
        {
            if(string.IsNullOrEmpty(path) || path.Length<8 || path[1]!=':' || path[2]!='\\' ||
               path.IndexOfAny(Path.GetInvalidPathChars())>=0 || !path.EndsWith(".exe",StringComparison.OrdinalIgnoreCase) ||
               Regex.IsMatch(Path.GetFileName(path),@"\Aunins|uninstall",RegexOptions.IgnoreCase)) return false;
            string icons=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows),"Installer")+"\\";
            try
            {
                return !Path.GetFullPath(path).StartsWith(icons,StringComparison.OrdinalIgnoreCase) &&
                    new DriveInfo(path.Substring(0,1)).DriveType!=DriveType.Network && File.Exists(path);
            }
            catch(ArgumentException) { return false; }
            catch(NotSupportedException) { return false; }
            catch(IOException) { return false; }
        }

        // The path of a menu executable, or null. No part of it may be a link,
        // and the file it really opens must pass the same checks.
        static string MenuTarget(string path)
        {
            if(!MenuExecutable(path)) return null;
            try
            {
                if(!RegularPath(Path.GetFullPath(path))) return null;
                string final=FinalPath(path);
                return MenuExecutable(final) && RegularPath(final) ? final : null;
            }
            catch(ArgumentException) { return null; }
            catch(NotSupportedException) { return null; }
            catch(IOException) { return null; }
            catch(UnauthorizedAccessException) { return null; }
        }

        static string StartMenuPath(string name)
        {
            return StartMenuPath(name,Environment.GetFolderPath(Environment.SpecialFolder.CommonPrograms),
                                 Environment.GetFolderPath(Environment.SpecialFolder.Programs));
        }

        // Match the literal shortcut name first, then the executable's own name.
        // The machine-wide menu wins over the user's. Two different executables
        // under one name are ambiguous, and then nothing matches.
        static string StartMenuPath(string name,params string[] roots)
        {
            string label=Path.GetFileNameWithoutExtension(name);
            if(Regex.IsMatch(label,@"\.(bat|cmd|com|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|hta|msi|msc|lnk|url|scr|pif|cpl|reg)\z",RegexOptions.IgnoreCase))
                return null;
            var menus=new List<List<string>>();
            foreach(string root in roots)
            {
                if(!MenuRoot(root)) continue;
                var found=new List<string>();
                MenuShortcuts(root,0,found);
                menus.Add(found);
            }
            foreach(bool byLabel in new[] {true,false})
            foreach(var menu in menus)
            {
                string match=null;
                foreach(string shortcut in menu)
                {
                    if(byLabel && !SamePath(Path.GetFileNameWithoutExtension(shortcut),label)) continue;
                    string target=ShortcutTarget(shortcut);
                    if(target==null || (!byLabel && !target.EndsWith("\\"+name,StringComparison.OrdinalIgnoreCase)) ||
                       (target=MenuTarget(target))==null) continue;
                    if(match!=null && !SamePath(match,target)) return null;
                    match=target;
                }
                if(match!=null) return match;
            }
            return null;
        }

        static string ResolveApp(string name)
        {
            if(name=="Discord.exe")
            {
                var stub=Path.Combine(DiscordRoot,"Discord.exe");
                if(File.Exists(stub)) return stub;
                var updater=Path.Combine(DiscordRoot,"Update.exe");
                if(File.Exists(updater)) return updater;
            }
            if(name=="Spotify.exe") return File.Exists(SpotifyPath) ? SpotifyPath : null;
            if(name==TeamsExe || name=="settings.exe") return null;
            if(name=="explorer.exe")
            {
                var shell=AppDirectory(Environment.SpecialFolder.Windows,"explorer.exe");
                return File.Exists(shell) ? shell : null;
            }
            if(name=="calc.exe" || name=="notepad.exe")
            {
                var inbox=Path.Combine(Environment.SystemDirectory,name);
                return File.Exists(inbox) ? inbox : null;
            }
            return InstalledPath(name) ?? StartMenuPath(name);
        }

        // The lookup is the only public way to pass an argument, so it takes no
        // Start menu name on trust. Chrome must be registered as chrome.exe, or
        // be in its own folder for all users.
        static string ChromePath()
        {
            var paths=RegisteredPaths("chrome.exe");
            foreach(var folder in new[] {Environment.SpecialFolder.ProgramFiles,Environment.SpecialFolder.ProgramFilesX86})
                paths.Add(AppDirectory(folder,@"Google\Chrome\Application\chrome.exe"));
            foreach(string path in paths)
            {
                string chrome=MenuTarget(path);
                if(chrome!=null && SamePath(Path.GetFileName(chrome),"chrome.exe")) return chrome;
            }
            return null;
        }

        static object LaunchResolved(string name,string path)
        {
            if(path==null && ActivationId(name)!=null) return OpenPackage(name);
            if(path!=null && (name=="Discord.exe" || name=="Spotify.exe"))
            {
                bool updater=name=="Discord.exe" && path.Equals(Path.Combine(DiscordRoot,"Update.exe"),StringComparison.OrdinalIgnoreCase);
                if(!updater && !name.Equals(Path.GetFileName(path),StringComparison.OrdinalIgnoreCase))
                    throw new Exception("Unexpected app launcher. No launch attempted.");
                using(var locked=File.OpenRead(path))
                {
                    string publisher=name=="Discord.exe" ? "Discord Inc." : "Spotify AB";
                    if(!RegularPath(path) || !TrustedPublisher(path,publisher))
                        throw new Exception("Cannot verify "+name+" launcher. No launch attempted.");
                    return LaunchPath(name,path,updater ? "--processStart Discord.exe" : "");
                }
            }
            if(path==null || SamePath(path,InstalledPath(name))) return LaunchPath(name,path);
            return LaunchTarget(name,path);
        }
        // Check a path from the Start menu again while its file is open. Until it
        // closes, neither the file nor a folder above it can be replaced.
        static object LaunchTarget(string name,string path,string arguments="")
        {
            using(File.OpenRead(path))
            {
                if(!SamePath(MenuTarget(path),path)) throw new Exception("The app's executable changed. No launch attempted.");
                return LaunchPath(name,path,arguments);
            }
        }
        public static object Launch(string app)
        {
            var name=OpenName(app);
            return LaunchResolved(name,ResolveApp(name));
        }

        static bool SamePath(string left,string right)
        {
            return left!=null && string.Equals(left,right,StringComparison.OrdinalIgnoreCase);
        }

        static bool IsNotepadProcess(int pid)
        {
            string family;
            var file=ProcessImage(pid,out family);
            return file!=null && NotepadImage(file,family);
        }
        static bool NotepadImage(string file,string family)
        {
            return SamePath(Path.GetFileName(file),"notepad.exe") &&
                (family==NotepadFamily || SamePath(file,Path.Combine(Environment.SystemDirectory,"notepad.exe")) ||
                 SamePath(file,AppDirectory(Environment.SpecialFolder.Windows,"notepad.exe")));
        }
        static bool SettingsImage(string file,string family)
        {
            return SamePath(Path.GetFileName(file),"SystemSettings.exe") &&
                (family==SettingsFamily || SamePath(file,AppDirectory(Environment.SpecialFolder.Windows,@"ImmersiveControlPanel\SystemSettings.exe")));
        }
        static bool CalculatorImage(string file,string family)
        {
            string exe=Path.GetFileName(file);
            return family==CalculatorFamily && (SamePath(exe,"CalculatorApp.exe") || SamePath(exe,"Calculator.exe"));
        }

        static bool SameApp(string name,string path,int pid)
        {
            string family;
            var file=ProcessImage(pid,out family);
            if(file==null) return false;
            if(name=="calc.exe") return CalculatorImage(file,family) || SamePath(path,file);
            if(name=="settings.exe") return SettingsImage(file,family);
            if(name=="notepad.exe") return NotepadImage(file,family);
            if(name=="explorer.exe") return SamePath(path,file);
            string exe=Path.GetFileName(file);
            if(name==TeamsExe) return family==TeamsFamily && SamePath(exe,TeamsExe);
            if(name=="Spotify.exe") return SamePath(exe,name) && (family==SpotifyFamily ||
                (SamePath(file,SpotifyPath) && RegularPath(file) && PollPublisher(file,"Spotify AB")));
            if(name=="Discord.exe")
            {
                if(!SamePath(exe,name)) return false;
                var dir=Path.GetDirectoryName(file);
                bool client=SamePath(DiscordRoot,Path.GetDirectoryName(dir)) &&
                    Regex.IsMatch(Path.GetFileName(dir),@"\Aapp-\d+(\.\d+)+\z",RegexOptions.IgnoreCase);
                return (client || SamePath(path,file)) && RegularPath(file) && PollPublisher(file,"Discord Inc.");
            }
            if(SamePath(path,file)) return true;
            // A file name alone proves nothing. Without a resolved executable,
            // only the identity that Windows gives an installed package counts.
            if(path==null) return family!=null && SamePath(name,exe);
            // A Start menu shortcut can target a small launcher that starts a
            // versioned copy of the same executable from a folder below it.
            if(InstalledPath(name)==null)
                return SamePath(Path.GetFileName(path),exe) &&
                    file.StartsWith(Path.GetDirectoryName(path)+"\\",StringComparison.OrdinalIgnoreCase);
            if(!SamePath(name,exe)) return false;
            // Retain same-name handoff for other registered System32 inbox apps.
            string store=AppDirectory(Environment.SpecialFolder.ProgramFiles,"WindowsApps")+"\\";
            return SamePath(Path.GetDirectoryName(path),Environment.SystemDirectory) && family!=null &&
                file.StartsWith(store,StringComparison.OrdinalIgnoreCase);
        }

        // Report a single verified content owner, never the generic frame's PID.
        static int HostedPid(IntPtr frame,out string contentApp)
        {
            contentApp=null;
            int hostPid=VisiblePid(frame);
            string hostFamily;
            if(hostPid==0 || WClass(frame)!="ApplicationFrameWindow" ||
               !SamePath(ProcessImage(hostPid,out hostFamily),Path.Combine(Environment.SystemDirectory,"ApplicationFrameHost.exe")))
                return 0;
            int found=0;
            IntPtr child=IntPtr.Zero;
            while((child=FindWindowEx(frame,child,"Windows.UI.Core.CoreWindow",null))!=IntPtr.Zero)
            {
                int owner;
                if(GetWindowThreadProcessId(child,out owner)==0 || owner<=0 || owner==hostPid) continue;
                string family;
                var file=ProcessImage(owner,out family);
                if(file==null || (family==null && !SettingsImage(file,family)) || (found!=0 && found!=owner)) return 0;
                string exe=Path.GetFileName(file);
                if((SamePath(exe,"CalculatorApp.exe") || SamePath(exe,"Calculator.exe")) && !CalculatorImage(file,family)) return 0;
                if(SamePath(exe,"SystemSettings.exe") && !SettingsImage(file,family)) return 0;
                if(SamePath(exe,"notepad.exe") && !NotepadImage(file,family)) return 0;
                found=owner;
                contentApp=Path.GetFileNameWithoutExtension(file);
            }
            return found;
        }

        // Windows splits a Store app over two processes: a frame, and the content inside it.
        // True only for the content window of the one verified app that this frame shows.
        static bool HostedContent(IntPtr frame,IntPtr content)
        {
            int owner;
            string app;
            return content!=IntPtr.Zero && content!=frame && GetAncestor(content,2)==frame &&
                WClass(frame)=="ApplicationFrameWindow" && GetWindowThreadProcessId(content,out owner)!=0 &&
                owner>0 && owner==HostedPid(frame,out app);
        }

        static bool SameWindow(Map match,string name,string path,IntPtr h,int pid)
        {
            if(ProcessOf(h)!=pid || (name=="explorer.exe" && WClass(h)!="CabinetWClass")) return false;
            object content;
            if(!match.TryGetValue("contentPid",out content)) return SameApp(name,path,pid);
            string app;
            return content is int && HostedPid(h,out app)==(int)content &&
                SamePath(app,(string)match["contentApp"]) && SameApp(name,path,(int)content);
        }

        sealed class AppSearch
        {
            internal string Name,Path;
            internal bool Found,Incomplete;
            internal bool Accept(Map entry)
            {
                object content;
                if(entry.TryGetValue("contentPid",out content))
                    return content is int && SameApp(Name,Path,(int)content);
                object cls;
                if(Name=="explorer.exe" && (!entry.TryGetValue("className",out cls) || !Object.Equals(cls,"CabinetWClass")))
                    return false;
                return SameApp(Name,Path,(int)entry["pid"]);
            }
        }

        static List<object> AppWindows(string name,string path,Map action,out int unique,out AppSearch search)
        {
            search=new AppSearch{Name=name,Path=path};
            var ids=new HashSet<int>();
            // The launcher can be Update.exe or an inbox stub. Never use an
            // updater's process name as the identity of the client.
            var stems=new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
                Path.GetFileNameWithoutExtension(name),"ApplicationFrameHost"
            };
            if(name=="calc.exe") { stems.Add("Calculator"); stems.Add("CalculatorApp"); }
            if(name=="settings.exe") stems.Add("SystemSettings");
            if(path!=null && name!="Discord.exe") stems.Add(Path.GetFileNameWithoutExtension(path));
            foreach(string stem in stems)
                foreach(var p in Process.GetProcessesByName(stem)) using(p) ids.Add(p.Id);
            string title=Opt.Str(action,"title","");
            bool exact=action.ContainsKey("title") && action.ContainsKey("exact") && (bool)action["exact"];
            return EnumerateWindows(title,out unique,exact,0,ids,search);
        }

        static readonly Dictionary<string,long> PendingOpen=new Dictionary<string,long>(StringComparer.OrdinalIgnoreCase);

        // This operation never clicks or types. One unique app window or a
        // candidate list is returned. A timeout after launch must never retry.
        public static object Open(Map a,List<object> results,Map response)
        {
            var name=OpenName(Opt.Str(a,"app"));
            try { return OpenCore(a,results,response,name); }
            finally
            {
                if(verifiedImage!=null) verifiedImage.Dispose();
                verifiedImage=null;
                verifiedPublisher=null;
            }
        }

        static object OpenCore(Map a,List<object> results,Map response,string name)
        {
            bool lookup=a.ContainsKey("lookupUrl");
            var path=lookup && name=="chrome.exe" ? ChromePath() : ResolveApp(name);
            var clock=Stopwatch.StartNew();
            int unique;
            AppSearch search;
            var matches=AppWindows(name,path,a,out unique,out search);
            // Preserve uncertainty across immediate retries without locking an
            // app out for the rest of the session after a failed handoff.
            foreach(string key in new List<string>(PendingOpen.Keys))
                if(Session.UiTime>=PendingOpen[key]) PendingOpen.Remove(key);
            bool pending=PendingOpen.ContainsKey(name);
            bool launch=!search.Found && !search.Incomplete && !pending;
            // Internal one-shot lookup only. Use Chrome's registered GUI
            // executable with one HTTPS URL, never a shell or the current tab.
            if(lookup)
            {
                string url=Opt.Str(a,"lookupUrl");
                Uri parsed;
                if(!name.Equals("chrome.exe",StringComparison.OrdinalIgnoreCase) || path==null ||
                   pending || search.Incomplete || matches.Count>1 || url.Length>1000 || Regex.IsMatch(url,"[\\s\"\\\\]") ||
                   !Uri.TryCreate(url,UriKind.Absolute,out parsed) || parsed.Scheme!="https" ||
                   parsed.UserInfo.Length!=0 || !parsed.IsDefaultPort)
                    throw new Exception("Cannot verify a single Chrome destination. No URL opened.");
                results.Add(LaunchTarget(name,path,"--new-tab \""+url+"\""));
                PendingOpen[name]=Session.UiTime+15000;
                launch=false;
                Session.Pause(150);
                matches=AppWindows(name,path,a,out unique,out search);
            }
            if(launch)
            {
                if(path==null && ActivationId(name)!=null)
                {
                    PendingOpen[name]=Session.UiTime+15000;
                    try { results.Add(OpenPackage(name)); }
                    catch(COMException)
                    {
                        response["skipped"]="Could not confirm package activation. Inspect windows without relaunching.";
                        return null;
                    }
                }
                else if(path==null)
                {
                    response["skipped"]="No matching window or registered app. Nothing launched. Inspect the Start menu.";
                    return null;
                }
                else
                {
                    results.Add(LaunchResolved(name,path));
                    PendingOpen[name]=Session.UiTime+15000;
                }
            }
            while(true)
            {
                Session.CheckDesktop();
                if(search.Incomplete)
                {
                    results.Add(matches);
                    response["skipped"]="App window search incomplete. Inspect the candidates before continuing.";
                    return null;
                }
                if(search.Found && matches.Count==0 && !launch && !pending)
                {
                    response["skipped"]="No app window matched the routine title. Nothing launched.";
                    return null;
                }
                if(matches.Count>1)
                {
                    if(a.ContainsKey("title") || !a.ContainsKey("strict") || (bool)a["strict"])
                    {
                        PendingOpen.Remove(name);
                        results.Add(matches);
                        response["skipped"]="Multiple app windows. Inspect the candidates and use an explicit ID.";
                        return null;
                    }
                    // An explicit non-strict request permits a foreground/Z-order preference.
                    IntPtr fg=Foreground();
                    object chosen=matches[0];
                    foreach(object row in matches)
                    {
                        if((IntPtr)Convert.ToInt32(((Map)row)["window"])==fg) { chosen=row; break; }
                    }
                    matches=new List<object> { chosen };
                    unique=Convert.ToInt32(((Map)chosen)["window"]);
                }
                if(unique>0)
                {
                    var match=(Map)matches[0];
                    var h=(IntPtr)unique;
                    var pid=(int)match["pid"];
                    // The updater splash also has a title, but it is not the client.
                    bool splash=name=="Discord.exe" && (launch || pending) &&
                        clock.ElapsedMilliseconds<(pending ? 1000 : 4500) && !IsIconic(h) &&
                        string.Equals((string)match["title"],"Discord",StringComparison.OrdinalIgnoreCase);
                    // A starting app often shows a splash without a caption. Take
                    // such a window only when no captioned one arrives in time.
                    bool captioned=((string)match["title"]).Length!=0;
                    splash|=!captioned && (launch || pending) && clock.ElapsedMilliseconds<(pending ? 1000 : 9000);
                    bool same=SameWindow(match,name,path,h,pid);
                    if(!splash && same)
                    {
                        PendingOpen.Remove(name);
                        results.Add(match);
                        if(ActivePopup(h)!=IntPtr.Zero || !IsWindowEnabled(h))
                        {
                            response["skipped"]="Inspect the app's dialog before continuing.";
                            return null;
                        }
                        try { Focus(h); }
                        catch(Exception)
                        {
                            Session.CheckDesktop();
                            response["skipped"]="Focus unavailable. Inspect before acting.";
                            return null;
                        }
                        if(!SameWindow(match,name,path,h,pid) || Foreground()!=h ||
                           (a.ContainsKey("title") && captioned && !CaptionIs(h,(string)match["title"],true)))
                            throw new Exception("App window changed. Inspect the app.");
                        object image=null;
                        if(a.ContainsKey("stream") && (bool)a["stream"]) Live.Start(h,pid,a);
                        else image=Capture.FirstView(h,pid,launch || pending,results);
                        match["waitedMs"]=clock.ElapsedMilliseconds;
                        return image;
                    }
                }
                if(clock.ElapsedMilliseconds>=(pending ? 1500 : 10000))
                {
                    response["skipped"]="Still opening. Inspect windows later without relaunching.";
                    return null;
                }
                Session.Pause(60);
                matches=AppWindows(name,path,a,out unique,out search);
            }
        }
    }
}
