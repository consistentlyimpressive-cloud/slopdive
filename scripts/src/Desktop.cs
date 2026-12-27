using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Automation;
using System.Windows.Forms;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace Slop
{
    internal static partial class Desktop
    {
        [StructLayout(LayoutKind.Sequential)] struct Rect { public int left, top, right, bottom; }
        delegate bool WindowCallback(IntPtr h, IntPtr data);
        [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback cb, IntPtr arg);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder sb, int size);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out Rect rect);
        [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out Rect rect);
        [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref Point origin);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out int id);
        [DllImport("user32.dll", EntryPoint="GetForegroundWindow")] public static extern IntPtr Foreground();
        [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
        [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr h, int command);
        [DllImport("user32.dll", SetLastError=true)] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int height, uint flags);
        [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
        [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
        [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int value, int size);
        [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
        [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr handle);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr h, int type, StringBuilder s, int bytes, out int length);
        static readonly int MyId = Process.GetCurrentProcess().Id;

        [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process,uint access,out IntPtr token);
        [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr token,int kind,IntPtr info,int size,out int needed);
        [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
        [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthority(IntPtr sid,uint index);
        static int IntegrityLevel(int pid)
        {
            var process=OpenProcess(0x1000,false,pid);
            if(process==IntPtr.Zero) return -1;
            try
            {
                IntPtr token;
                if(!OpenProcessToken(process,8,out token)) return -1; // TOKEN_QUERY
                try
                {
                    var info=Marshal.AllocHGlobal(256);
                    try
                    {
                        int needed;
                        if(!GetTokenInformation(token,25,info,256,out needed)) return -1; // TokenIntegrityLevel
                        var sid=Marshal.ReadIntPtr(info);
                        int count=Marshal.ReadByte(GetSidSubAuthorityCount(sid));
                        return count==0 ? -1 : Marshal.ReadInt32(GetSidSubAuthority(sid,(uint)(count-1)));
                    }
                    finally { Marshal.FreeHGlobal(info); }
                }
                finally { CloseHandle(token); }
            }
            finally { CloseHandle(process); }
        }

        static bool InputLevelAllowed(int pid)
        {
            int level=IntegrityLevel(pid);
            return level>=0 && level<=IntegrityLevel(MyId);
        }

        // UIPI can discard input without a useful SendInput error. Check the
        // destination once per gesture, before any pointer movement or key down.
        internal static void CheckInputLevel(Point? point)
        {
            var hwnd=point.HasValue ? WindowFromPoint(point.Value) : Foreground();
            int pid;
            if(hwnd==IntPtr.Zero || GetWindowThreadProcessId(hwnd,out pid)==0)
                throw new Exception("Cannot identify input destination.");
            if(!InputLevelAllowed(pid))
                throw new Exception("Input destination is elevated or its integrity level cannot be verified.");
        }

        public static bool Available()
        {
            var h = OpenInputDesktop(0, false, 1);
            if (h == IntPtr.Zero) return false;
            try
            {
                int used;
                var name = new StringBuilder(128);
                return GetUserObjectInformation(h,2,name,256,out used) && name.ToString().Equals("Default",StringComparison.OrdinalIgnoreCase);
            }
            finally { CloseDesktop(h); }
        }

        public static object Box(Rectangle r) { return new {x=r.X,y=r.Y,w=r.Width,h=r.Height}; }
        public static object Displays(Rectangle[] buttons)
        {
            return Screen.AllScreens.Select((s,i) => new {display=i+1,primary=s.Primary,bounds=Box(s.Bounds),work=Box(s.WorkingArea),stop=Box(buttons[i])}).ToArray();
        }
        public static Rectangle Bounds(IntPtr h)
        {
            Rect r;
            if (!GetWindowRect(h,out r)) throw new Exception("Cannot get window bounds.");
            return Rectangle.FromLTRB(r.left,r.top,r.right,r.bottom);
        }
        public static Rectangle Client(IntPtr h)
        {
            var origin=Point.Empty;
            Rect r;
            if (IsIconic(h) || !GetClientRect(h,out r) || !ClientToScreen(h,ref origin))
                throw new Exception("The window client area is unavailable.");
            var client=new Rectangle(origin.X,origin.Y,r.right,r.bottom);
            return VisibleClient(IsZoomed(h) ? TrimMaximized(client,System.Windows.Forms.Screen.FromHandle(h).WorkingArea) : client);
        }
        public static Rectangle ControlBounds(IntPtr h, Map a)
        {
            var item = GetObserved(a,h);
            var b = item.Element.Current.BoundingRectangle;
            if (b.IsEmpty || b.Width <= 0 || b.Height <= 0) throw new Exception("Control has no visible bounds.");
            var r = Rectangle.FromLTRB((int)Math.Floor(b.Left),(int)Math.Floor(b.Top),(int)Math.Ceiling(b.Right),(int)Math.Ceiling(b.Bottom));
            int pad = Opt.Num(a,"pad",0,500,24);
            r.Inflate(pad,pad);
            r.Intersect(Bounds(h));
            return r;
        }
        static int VisiblePid(IntPtr h)
        {
            int pid, cloaked;
            return h != IntPtr.Zero && IsWindowVisible(h) && GetAncestor(h,2) == h &&
                GetWindowThreadProcessId(h,out pid) != 0 && pid != MyId &&
                (DwmGetWindowAttribute(h,14,out cloaked,4) != 0 || cloaked == 0) ? pid : 0;
        }
        static bool Visible(IntPtr h) { return VisiblePid(h)!=0; }
        public static int ProcessOf(IntPtr h)
        {
            int pid=VisiblePid(h);
            if (pid==0) throw new Exception("Window unavailable. Refresh windows.");
            return pid;
        }
        // One validated identity per observation step. Never reuse across
        // actions: the window can disappear or be recycled during a UIA walk.
        internal struct WindowIdentity
        {
            internal readonly IntPtr Handle;
            internal readonly int Pid;
            internal WindowIdentity(Map a)
            {
                Handle=(IntPtr)Opt.Num(a,"window",1,int.MaxValue);
                Pid=ProcessOf(Handle);
            }
        }
        public static IntPtr Window(Map a)
        {
            return new WindowIdentity(a).Handle;
        }
        public static List<object> Windows(string match, out int unique, bool exact=false, int pid=0, HashSet<int> apps=null)
        {
            return EnumerateWindows(match,out unique,exact,pid,apps,null);
        }

        [DllImport("user32.dll")] static extern bool GetLayeredWindowAttributes(IntPtr h,out uint key,out byte alpha,out uint flags);

        // Surfaces Windows itself draws without a caption. A frame host counts
        // only while it shows the content of an identified app.
        static readonly HashSet<string> ShellProcesses=new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
            "explorer","SearchHost","SearchApp","SearchUI","ShellExperienceHost","ShellHost","StartMenuExperienceHost",
            "TextInputHost","LockApp","LogonUI","Widgets","WidgetBoard","dwm","csrss"
        };

        // A caption is optional: frameless Qt, Electron and game windows draw
        // their own title bar and leave the Win32 one empty. Everything else
        // about the window must then prove that it is an application window.
        static bool UntitledWindow(string process,string content,uint extended,bool owned,bool minimized,int width,int height)
        {
            const uint tool=0x80,clickThrough=0x20,noActivate=0x08000000,appWindow=0x40000;
            if(string.IsNullOrEmpty(process) || owned || minimized || width<300 || height<200 ||
               (extended&(tool|clickThrough))!=0 || (extended&(noActivate|appWindow))==noActivate) return false;
            return process.Equals("ApplicationFrameHost",StringComparison.OrdinalIgnoreCase) ?
                !string.IsNullOrEmpty(content) : !ShellProcesses.Contains(process);
        }

        // The process name of a visible window without a caption, or null when it
        // is not a genuine application window. The caller has checked VisiblePid.
        static string UntitledApp(IntPtr h,int owner,string content,Dictionary<int,string> names)
        {
            Rect r;
            uint key,flags,extended=WindowStyle(h,-20);
            byte alpha;
            bool owned=GetWindow(h,4)!=IntPtr.Zero,minimized=IsIconic(h);
            // Settle everything cheap before asking for the process.
            if(!GetWindowRect(h,out r) || !UntitledWindow("?",content,extended,owned,minimized,r.right-r.left,r.bottom-r.top)) return null;
            if((extended&0x80000)!=0 && GetLayeredWindowAttributes(h,out key,out alpha,out flags) && (flags&2)!=0 && alpha==0) return null;
            var area=Rectangle.FromLTRB(r.left,r.top,r.right,r.bottom);
            if(!Screen.AllScreens.Any(s=>s.Bounds.IntersectsWith(area))) return null;
            string app=ProcessTitle(owner,names);
            return UntitledWindow(app,content,extended,owned,minimized,area.Width,area.Height) ? app : null;
        }

        static string ProcessTitle(int pid,Dictionary<int,string> names)
        {
            string name;
            if(!names.TryGetValue(pid,out name))
            {
                try { using(var p=Process.GetProcessById(pid)) name=p.ProcessName; }
                catch { name=null; }
                names[pid]=name;
            }
            return name;
        }

        // The window text just read, or "" when it shows nothing. Callers trim a
        // caption as JavaScript does, which also drops a byte order mark.
        static string Caption(int length,StringBuilder text)
        {
            string caption=length==0 ? "" : text.ToString();
            return string.IsNullOrWhiteSpace(caption.Replace("\uFEFF","")) ? "" : caption;
        }

        static bool Matches(string text,string match,bool exact)
        {
            return exact ? string.Equals(text,match,StringComparison.OrdinalIgnoreCase)
                         : text.IndexOf(match,StringComparison.OrdinalIgnoreCase)>=0;
        }

        static List<object> EnumerateWindows(string match,out int unique,bool exact,int pid,HashSet<int> apps,AppSearch search)
        {
            int candidate=0,untitled=0,captioned=0;
            var list=new List<object>();
            var procNames=new Dictionary<int,string>();
            var name=new StringBuilder(search!=null ? 32768 : exact ? Math.Max(256,match.Length+2) : 256);
            bool complete=EnumWindows(delegate(IntPtr h,IntPtr unused) {
                int owner=VisiblePid(h);
                if(owner==0 || (pid!=0 && owner!=pid)) return true;
                if(apps!=null && (!apps.Contains(owner) || GetWindow(h,4)!=IntPtr.Zero || (WindowStyle(h,-20)&0x80)!=0)) return true;
                try
                {
                    var entry=new Map{{"window",h.ToInt64()},{"pid",owner}};
                    string cls=WClass(h),content=null;
                    if(cls.Length!=0) entry["className"]=cls;
                    if(cls=="ApplicationFrameWindow")
                    {
                        int app=HostedPid(h,out content);
                        if(app>0)
                        {
                            entry["contentApp"]=content;
                            entry["contentPid"]=app;
                        }
                        else content=null;
                    }
                    if(search!=null && !search.Accept(entry)) return true;
                    int length=GetWindowText(h,name,name.Capacity);
                    string title=Caption(length,name),appName=null;
                    bool blank=title.Length==0;
                    if(blank)
                    {
                        appName=UntitledApp(h,owner,content,procNames);
                        if(appName==null) return true;
                    }
                    if(search!=null)
                    {
                        search.Found=true;
                        if(length==name.Capacity-1) { search.Incomplete=true; return true; }
                    }
                    // Only the app name can identify a window without a caption.
                    // An app search already knows the app, so there a requested
                    // title means the caption alone.
                    if(!Matches(title,match,exact) && (!blank || search!=null ||
                       !(Matches(appName,match,exact) || (content!=null && Matches(content,match,exact))))) return true;
                    if(ProcessOf(h)!=owner) throw new Exception("Window changed during enumeration.");
                    if(!blank) appName=ProcessTitle(owner,procNames);
                    entry["title"]=title;
                    entry["bounds"]=IsIconic(h) ? null : Box(Bounds(h));
                    if(!string.IsNullOrEmpty(appName)) entry["app"]=appName;
                    // No caption, border, menu or minimize button: a loading screen, not the app itself.
                    if((WindowStyle(h,-16)&0x00ce0000)==0) entry["bare"]=true;
                    var popup=ActivePopup(h);
                    if(popup!=IntPtr.Zero) entry["popup"]=DialogInfo(popup);
                    list.Add(entry);
                    if(blank) untitled=h.ToInt32();
                    else { candidate=h.ToInt32(); captioned++; }
                }
                catch(Exception) { if(search!=null) search.Incomplete=true; }
                return list.Count<60;
            },IntPtr.Zero);
            if(!complete && search!=null) search.Incomplete=true;
            // A caption is the stronger identity. A window without one never makes
            // a single captioned match ambiguous, nor stands in for an app's own.
            if(search!=null && captioned!=0) list.RemoveAll(row=>((string)((Map)row)["title"]).Length==0);
            unique=!complete || (search!=null && search.Incomplete) ? 0 :
                captioned==1 ? candidate : captioned==0 && list.Count==1 ? untitled : 0;
            return list;
        }
        // A non-activating surface can share its foreground owner's input.
        // Ownerless transient windows must belong to that exact GUI thread.
        internal static bool Transient(IntPtr host,IntPtr popup)
        {
            if(host==IntPtr.Zero || popup==IntPtr.Zero || host==popup || Foreground()!=host ||
               !IsWindowEnabled(host) || IsIconic(host) || IsIconic(popup)) return false;
            int pid=VisiblePid(host);
            if(pid==0 || VisiblePid(popup)!=pid) return false;
            const uint WS_POPUP=0x80000000, WS_CAPTION=0x00c00000, WS_EX_NOACTIVATE=0x08000000;
            uint style=WindowStyle(popup,-16);
            if((style&WS_POPUP)==0 || ((style&WS_CAPTION)==WS_CAPTION &&
               (WindowStyle(popup,-20)&WS_EX_NOACTIVATE)==0)) return false;
            var parent=GetWindow(popup,4);
            if(parent==IntPtr.Zero)
            {
                int id;
                uint thread=GetWindowThreadProcessId(host,out id);
                if(thread==0 || thread!=GetWindowThreadProcessId(popup,out id)) return false;
                // A frameless document can also use WS_POPUP on this thread.
                const uint WS_EX_TOOLWINDOW=0x80;
                if((WindowStyle(popup,-20)&(WS_EX_TOOLWINDOW|WS_EX_NOACTIVATE))!=0) return true;
                var info=new ThreadInfo{size=ThreadInfoSize};
                return GetGUIThreadInfo(thread,ref info) && info.active==host &&
                    (info.menuOwner==host || info.capture==popup || info.capture==host);
            }
            for(int i=0;i<16 && parent!=IntPtr.Zero;i++,parent=GetWindow(parent,4))
            {
                if(parent==host) return true;
                if(VisiblePid(parent)!=pid || !IsWindowEnabled(parent)) break;
            }
            return false;
        }

        internal struct PopupLayer
        {
            internal IntPtr Handle;
            internal Rectangle Bounds;
        }

        public static IntPtr CheckPoint(Map a, IntPtr target,bool click=false)
        {
            var pt = new Point(Opt.Num(a,"x"),Opt.Num(a,"y"));
            var leaf=WindowFromPoint(pt);
            var hit=GetAncestor(leaf,2);
            int leafPid;
            if(click && leaf!=hit && (GetWindowThreadProcessId(leaf,out leafPid)==0 || leafPid!=VisiblePid(target)) &&
               !(hit==target && HostedContent(target,leaf)))
                throw new Exception("Point is covered by another process. Inspect before acting.");
            if(click && !IsWindowEnabled(target))
            {
                var modal=ActivePopup(target);
                if(modal!=IntPtr.Zero) throw new Exception("Inspect owned popup window "+modal+" before acting.");
            }
            bool separate=click && Opt.Flag(a,"popup");
            bool framed=click && (a.ContainsKey("frame") || a.ContainsKey("sourceFrame"));
            var shown=framed ? Capture.PopupAt(a,target,pt) : default(PopupLayer);
            if(hit==target && target!=IntPtr.Zero && IsWindowEnabled(target) && !separate)
            {
                if(shown.Handle!=IntPtr.Zero)
                    throw new Exception("Popup window "+shown.Handle+" disappeared or moved. Inspect before acting.");
                return hit;
            }
            bool transient=click && Transient(target,hit);
            if(transient && IsWindowEnabled(hit) && (framed ? shown.Handle==hit && shown.Bounds==Bounds(hit) : separate)) return hit;
            // Keep the refusal recognizable to guarded popup handling. Only
            // identify a popup after proving its ownership, never by title.
            string hint = transient || (hit!=target && Visible(hit) && OwnedBy(hit,target))
                ? "Inspect owned popup window " + hit.ToInt64() + " before acting."
                : "Inspect before acting.";
            throw new Exception("Point is outside the requested window or covered. " + hint);
        }
        // A press that lasts belongs to one window until its release. A popup or
        // menu can take the input and still leave the canvas enabled and in view,
        // where CheckPoint finds nothing wrong.
        internal static void RequireActive(WindowIdentity target,IntPtr click=default(IntPtr))
        {
            var h=target.Handle;
            if(ProcessOf(h)!=target.Pid) throw new Exception("Window changed. Inspect before acting.");
            var popup=ActivePopup(h);
            if(popup!=IntPtr.Zero) throw new Exception("Inspect owned popup window "+popup.ToInt64()+" before acting.");
            if(click!=IntPtr.Zero)
            {
                var front=Foreground();
                if((click==h || front==h) && IsWindowEnabled(click) && Transient(front,click) && Foreground()==front) return;
                if(click!=h) throw new Exception("Popup window "+click+" changed. Inspect before acting.");
            }
            // Read the focus again after the menu state, which belongs to whatever
            // thread was in front at that moment.
            if(Foreground()!=h || !IsWindowEnabled(h) || IsIconic(h) || MenuMode() || Foreground()!=h)
                throw new Exception("Focus changed or a menu opened. Inspect before acting.");
        }
        // Whether the foreground thread shows a menu or a native drop-down list.
        // Unknown counts as open.
        static bool MenuMode()
        {
            var info=new ThreadInfo{size=ThreadInfoSize};
            if(!GetGUIThreadInfo(0,ref info) || info.menuOwner!=IntPtr.Zero || (info.flags&(4|8|16))!=0) return true;
            if(info.capture==IntPtr.Zero) return false;
            string cls=WClass(info.capture);
            return cls=="#32768" || cls=="ComboLBox";
        }
        public static void FocusAt(Map a,IntPtr host,Func<int,int,bool> stopPoint)
        {
            Capture.TranslateFocus(a,host);
            if(Foreground()==host) return;
            int pid=ProcessOf(host);
            var click=new Map{{"op","click"},{"x",a["x"]},{"y",a["y"]}};
            Input.Run(click,delegate {
                Session.CheckDesktop();
                Capture.RequireFrame(a);
                if(ProcessOf(host)!=pid || !IsWindowEnabled(host) || IsIconic(host) ||
                   ActivePopup(host)!=IntPtr.Zero || !Client(host).Contains((int)click["x"],(int)click["y"]))
                    throw new Exception("Point focus requires an enabled, visible client without a popup.");
                CheckPoint(click,host);
            },stopPoint);
            WaitActive(host,pid,"",700);
            if(ActivePopup(host)!=IntPtr.Zero) throw new Exception("Inspect the popup before further input.");
        }
        public static void Focus(IntPtr h)
        {
            if (IsIconic(h))
            {
                Session.CheckDesktop();
                Session.CheckDisplay();
                ShowWindowAsync(h,9);
                for (int i = 0; i < 40 && IsIconic(h); i++) { Session.Check(); Thread.Sleep(10); }
            }
            Session.Check();
            if (Foreground() == h) return;
            Session.CheckDesktop();
            Session.CheckDisplay();
            for (int i = 0, attempts=SetForegroundWindow(h) ? 25 : 0; i < attempts; i++)
            {
                if (Foreground() == h) return;
                Session.Check(); Thread.Sleep(10);
            }
            // Windows refuses the foreground to a process without the latest
            // input. One tap of an unassigned virtual key (0xE8) lifts that
            // lock without reaching any app shortcut, menu or text field.
            Session.CheckDesktop();
            Session.CheckDisplay();
            keybd_event(0xE8,0,0,Input.Marker);
            keybd_event(0xE8,0,2,Input.Marker);
            Session.CheckDesktop();
            Session.CheckDisplay();
            for (int i = 0, attempts=SetForegroundWindow(h) ? 25 : 0; i < attempts; i++)
            {
                if (Foreground() == h) return;
                Session.Check(); Thread.Sleep(10);
            }
            throw new Exception("Windows did not switch focus. Inspect the window. If visible and unblocked, use focus X Y on a neutral point in its latest frame.");
        }
        public static void Place(Map a)
        {
            IntPtr h = Window(a);
            string mode = Opt.Str(a,"mode","bounds");
            if (mode == "minimize" || mode == "maximize" || mode == "restore")
            {
                Session.CheckDesktop();
                Session.CheckDisplay();
                if (!ShowWindowAsync(h,mode == "minimize" ? 6 : mode == "maximize" ? 3 : 9))
                    throw new Exception("Window state change failed.");
                return;
            }
            if (mode != "bounds") throw new Exception("Expected bounds, minimize, maximize or restore.");
            var r = new Rectangle(Opt.Num(a,"x"),Opt.Num(a,"y"),Opt.Num(a,"w",48,16384),Opt.Num(a,"h",48,16384));
            if (!Screen.AllScreens.Any(s => s.WorkingArea.IntersectsWith(new Rectangle(r.Left,r.Top,r.Width,30))))
                throw new Exception("Keep the title bar on a display.");
            Session.CheckDesktop();
            Session.CheckDisplay();
            if (!SetWindowPos(h,IntPtr.Zero,r.X,r.Y,r.Width,r.Height,0x4014))
                throw new Exception("Could not move the window.");
        }

        static string InstalledPath(string app)
        {
            string path = Path.Combine(Environment.SystemDirectory,app);
            if (!File.Exists(path)) path = RegisteredPaths(app).FirstOrDefault();
            return path!=null && path.EndsWith(".exe",StringComparison.OrdinalIgnoreCase) ? Path.GetFullPath(path) : null;
        }

        // The App Paths entries of this user, then of the machine.
        static List<string> RegisteredPaths(string app)
        {
            var found = new List<string>();
            foreach (var hive in new[] {Microsoft.Win32.Registry.CurrentUser,Microsoft.Win32.Registry.LocalMachine})
            using (var k = hive.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\App Paths\" + app))
            {
                if (k == null) continue;
                string p = (k.GetValue("") as string ?? "").Trim('"');
                if (p.Length > 3 && p[1] == ':' && p[2]=='\\' && File.Exists(p)) found.Add(p);
            }
            return found;
        }

        // Public launch takes a literal installed GUI application. Only the
        // private lookup and verified updater supply arguments. Never use a shell.
        static object LaunchPath(string app, string path, string arguments="")
        {
            if(path==null) throw new Exception("App not registered. Inspect the Start menu or use a registered executable name.");
            using (var file = new BinaryReader(File.OpenRead(path)))
            {
                file.BaseStream.Position = 0x3c;
                int offset = file.ReadInt32();
                file.BaseStream.Position = offset;
                if (file.ReadInt32() != 0x4550) throw new Exception("Expected a Windows executable.");
                file.BaseStream.Position = offset + 24 + 68;
                if (file.ReadUInt16() != 2) throw new Exception("Only graphical applications can be launched.");
            }
            Session.CheckDesktop();
            Session.CheckDisplay();
            // A Start menu name differs from the process that then owns the window.
            return new { launched = app, app = Path.GetFileNameWithoutExtension(arguments.Length==0 ? path : app), pid = StartGuiProcess(path,arguments) };
        }

        // Keep references only for the last bounded inspection. Never reuse cached
        // coordinates, focus or enabled state when issuing input.
        sealed class Observed
        {
            public AutomationElement Element;
            public string Name;
            public ControlType Type;
            public IntPtr Window;
            public int Pid;
        }
        static readonly Dictionary<int,Observed> controls = new Dictionary<int,Observed>();
        static int nextControl;
        sealed class WindowIds
        {
            internal int Pid;
            internal readonly Dictionary<string,int> Ids=new Dictionary<string,int>();
        }
        static readonly Dictionary<IntPtr,WindowIds> stableIds=new Dictionary<IntPtr,WindowIds>();

        // The WinEvent thread only queues handles. The serialized worker owns UIA
        // references, including those retained for the next request.
        internal static void RetireClosedWindows()
        {
            var retired=new HashSet<IntPtr>(Dirty.TakeClosed());
            int pid;
            foreach(var pair in stableIds)
                if(GetWindowThreadProcessId(pair.Key,out pid)==0 || pid!=pair.Value.Pid) retired.Add(pair.Key);
            foreach(var pair in scanned)
                if(GetWindowThreadProcessId(pair.Key,out pid)==0 || pid!=pair.Value) retired.Add(pair.Key);
            foreach(var pair in pageRoots)
                if(GetWindowThreadProcessId(pair.Key,out pid)==0 || pid!=pair.Value.Pid) retired.Add(pair.Key);
            // Expired mirrors would only pin provider references.
            foreach(var h in mirrors.Keys.ToArray())
                if(GetWindowThreadProcessId(h,out pid)==0 || pid!=mirrors[h].Pid || Dirty.Now-mirrors[h].At>MirrorMs)
                    mirrors.Remove(h);
            foreach(var h in retired)
            {
                stableIds.Remove(h);
                mirrors.Remove(h);
                scanned.Remove(h);
                pageRoots.Remove(h);
                shapes.Remove(h);
                if(lastWindowFrame!=null && lastWindowFrame.Window==h) ForgetFrame();
                Capture.RetireWindow(h);
            }
            if(retired.Count==0) return;
            foreach(var id in controls.Where(p=>retired.Contains(p.Value.Window)).Select(p=>p.Key).ToArray())
                controls.Remove(id);
            foreach(var name in targets.Where(p=>retired.Contains(p.Value.Window)).Select(p=>p.Key).ToArray())
                targets.Remove(name);
        }

        static bool Flag(Map a,string key)
        {
            object value;
            if(!a.TryGetValue(key,out value)) return false;
            if(!(value is bool)) throw new ArgumentException("Expected boolean "+key);
            return (bool)value;
        }

        static object CachedProperty(AutomationElement el,AutomationProperty property)
        {
            try { return el.GetCachedPropertyValue(property,true); }
            catch(InvalidOperationException) { return null; }
        }

        static int ScanId(IntPtr h,int pid,AutomationElement el)
        {
            var runtime=CachedProperty(el,AutomationElement.RuntimeIdProperty) as int[];
            if(runtime==null || runtime.Length<2 || runtime.Length>64) return ++nextControl;
            WindowIds window;
            if(!stableIds.TryGetValue(h,out window) || window.Pid!=pid)
            {
                if(stableIds.Count>=64) stableIds.Clear();
                stableIds[h]=window=new WindowIds{Pid=pid};
            }
            string key=String.Join(".",runtime);
            int id;
            if(!window.Ids.TryGetValue(key,out id))
            {
                // Virtualized lists may mint a fresh runtime ID for every row.
                if(window.Ids.Count>=4096) window.Ids.Clear();
                window.Ids[key]=id=++nextControl;
            }
            return controls.ContainsKey(id) ? ++nextControl : id;
        }

        static void AddSemantics(AutomationElement el,ControlType type,Map row)
        {
            if(Equals(CachedProperty(el,AutomationElement.IsDialogProperty),true)) row["isDialog"]=true;
            if(type!=ControlType.Button && type!=ControlType.Edit && type!=ControlType.ComboBox) return;
            string id=CachedProperty(el,AutomationElement.AutomationIdProperty) as string;
            if(!string.IsNullOrEmpty(id)) row["automationId"]=id;
        }

        internal static void ClearForDisplayReset()
        {
            ForgetFrame();
            controls.Clear();
            targets.Clear();
            lastShell=null;
            scanned.Clear();
            shapes.Clear();
            stableIds.Clear();
            pageRoots.Clear();
            mirrors.Clear();
        }

        static int Center(double start,double length)
        {
            return checked((int)Math.Floor(start + length / 2.0));
        }

        static object Describe(int id, Observed item, AutomationElement.AutomationElementInformation cur, System.Windows.Rect b,
                               ScanReader reader=null)
        {
            var result = new Map(12) {
                {"control",id},{"type",item.Type.ProgrammaticName.Substring("ControlType.".Length)},
                {"name",item.Name.Substring(0,Math.Min(180,item.Name.Length))},{"x",Center(b.X,b.Width)},
                {"bounds",Box(Rectangle.FromLTRB((int)Math.Floor(b.Left),(int)Math.Floor(b.Top),
                          (int)Math.Ceiling(b.Right),(int)Math.Ceiling(b.Bottom)))},
                {"y",Center(b.Y,b.Height)},{"enabled",cur.IsEnabled},{"focused",cur.HasKeyboardFocus}
            };
            AddSemantics(item.Element,item.Type,result);
            if(item.Name.Length>180) result["truncated"]=true;
            if(reader==null) { ReadSelection(item,result,false); return result; }
            bool retry;
            try
            {
                ReadSelection(item,result,true);
                // Missing state is normal on buttons that don't toggle. Retry
                // only if the provider actually exposed the matching pattern.
                object pattern;
                retry=!result.ContainsKey("selected") && !result.ContainsKey("toggle") &&
                   (item.Element.TryGetCachedPattern(SelectionItemPattern.Pattern,out pattern) ||
                    item.Element.TryGetCachedPattern(TogglePattern.Pattern,out pattern));
            }
            catch(InvalidOperationException) { retry=true; }
            if(retry) reader.Read(delegate { ReadSelection(item,result,false); return result; });
            return result;
        }

        // Composite rows such as a Discord ListItem report their deepest child
        // at the center: the row's own text, avatar or primary link. Accept a
        // passive descendant, and a link only when it spans most of the row
        // (the row's own action). A separate button, field, nested row or a
        // small link inside a message is not the target, so a click is refused.
        internal static bool HitsTarget(AutomationElement el, ControlType type, AutomationElement hit)
        {
            if (hit == null) return false;
            if (Automation.Compare(el,hit)) return true;
            bool row = type == ControlType.ListItem || type == ControlType.TreeItem || type == ControlType.DataItem;
            var walker = TreeWalker.ControlViewWalker;
            var node = hit;
            for (int depth = 0; depth < 6 && node != null; depth++)
            {
                var cur = node.Current;
                var kind = cur.ControlType;
                if(kind==ControlType.Window || Object.Equals(node.GetCurrentPropertyValue(AutomationElement.IsDialogProperty),true))
                    return false;
                bool passive = kind == ControlType.Text || kind == ControlType.Image || kind == ControlType.Group;
                if (!passive && row && kind == ControlType.Hyperlink)
                {
                    var area = el.Current.BoundingRectangle;
                    var link = cur.BoundingRectangle;
                    passive = !link.IsEmpty && !area.IsEmpty && area.Width > 0 && area.Height > 0 &&
                        link.Width * link.Height >= 0.6 * area.Width * area.Height;
                }
                // Details views expose each row's columns as read-only Edit
                // cells. Clicking one selects the row and cannot change text.
                if (!passive && row && kind == ControlType.Edit && cur.IsEnabled)
                {
                    object pattern;
                    passive = node.TryGetCurrentPattern(ValuePattern.Pattern,out pattern) &&
                        ((ValuePattern)pattern).Current.IsReadOnly;
                }
                // Stop climbing, but still check whether hit is a web control's wrapper.
                if (!passive) break;
                node = walker.GetParent(node);
                if (node != null && Automation.Compare(el,node))
                    return type!=ControlType.Window && !Object.Equals(node.GetCurrentPropertyValue(AutomationElement.IsDialogProperty),true);
            }
            // Polymer/Shadow DOM web controls (e.g. YouTube searchbox) often resolve
            // ElementFromPoint to their own unnamed Group wrapper or page Document.
            try
            {
                var hCur = hit.Current;
                bool passiveGroup = hCur.ControlType == ControlType.Group && string.IsNullOrEmpty(hCur.Name);
                bool document = hCur.ControlType == ControlType.Document &&
                    (type == ControlType.Edit || type == ControlType.ComboBox || type == ControlType.Button ||
                     type == ControlType.Hyperlink || type == ControlType.TabItem || type == ControlType.MenuItem ||
                     type == ControlType.RadioButton || type == ControlType.CheckBox);
                if (passiveGroup || document)
                {
                    var up = el;
                    for (int depth = 0; depth < (document ? 24 : 16); depth++)
                    {
                        up = walker.GetParent(up);
                        if (up == null || up.Current.ControlType == ControlType.Window ||
                            Object.Equals(up.GetCurrentPropertyValue(AutomationElement.IsDialogProperty), true))
                            return false;
                        if (Automation.Compare(up, hit)) return true;
                    }
                }
            }
            catch (ElementNotAvailableException) { }
            return false;
        }

        [DllImport("user32.dll")] static extern bool GetCursorPos(out System.Drawing.Point p);

        // Name the covering element's role so the operator can tell a tooltip,
        // a popup or a nested button apart. Never include values.
        static string Covering(AutomationElement hit)
        {
            if (hit == null) return " (nothing)";
            try
            {
                var c = hit.Current;
                string name = c.IsPassword ? "" : (c.Name ?? "");
                if (name.Length > 60) name = name.Substring(0,60);
                return " (" + c.ControlType.ProgrammaticName.Substring("ControlType.".Length) +
                    (name.Length > 0 ? " \"" + name + "\"" : "") + ")";
            }
            catch (ElementNotAvailableException) { return ""; }
        }

        static bool Within(AutomationElement el,AutomationElement ancestor)
        {
            var walker=TreeWalker.ControlViewWalker;
            for(int depth=0;depth<48 && el!=null;depth++,el=walker.GetParent(el))
                if(Automation.Compare(el,ancestor)) return true;
            return false;
        }

        // Newer Windows apps draw everything in one surface, and Windows then names only that surface for a point.
        // Their own list of elements still tells whether something lies over the target.
        static AutomationElement ElementAt(AutomationElement el,System.Windows.Point point)
        {
            var hit=AutomationElement.FromPoint(point);
            if(hit==null || Automation.Compare(el,hit)) return hit;
            var surface=new IntPtr(hit.Current.NativeWindowHandle);
            if(surface==IntPtr.Zero || !WClass(surface).EndsWith("SiteBridge",StringComparison.Ordinal)) return hit;
            var id=el.GetRuntimeId();
            var content=id!=null && id.Length>2 ? new IntPtr(id[1]) : IntPtr.Zero;
            if(content==IntPtr.Zero || WClass(content)!="InputSiteWindowClass" ||
               GetAncestor(content,2)!=GetAncestor(surface,2)) return hit;
            var wanted=new CacheRequest();
            wanted.Add(AutomationElement.BoundingRectangleProperty);
            wanted.Add(AutomationElement.ControlTypeProperty);
            wanted.Add(WindowPattern.Pattern);
            wanted.Add(WindowPattern.IsModalProperty);
            AutomationElementCollection others;
            using(wanted.Activate())
                others=AutomationElement.FromHandle(content).FindAll(TreeScope.Descendants,new AndCondition(
                    new PropertyCondition(AutomationElement.IsOffscreenProperty,false),
                    new OrCondition(new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Window),
                                    new PropertyCondition(AutomationElement.IsKeyboardFocusableProperty,true),
                                    new PropertyCondition(AutomationElement.RuntimeIdProperty,id))));
            // Popups come first in the list, the lowest one first, and lie over all content after them.
            AutomationElement popup=null;
            foreach(AutomationElement other in others)
                if(other.Cached.ControlType==ControlType.Window && !Automation.Compare(other,el) && Within(el,other)) popup=other;
            bool past=false;
            foreach(AutomationElement other in others)
            {
                if(Automation.Compare(other,el)) { past=true; continue; }
                var type=other.Cached.ControlType;
                bool over=other.Cached.BoundingRectangle.Contains(point);
                if(type==ControlType.Window)
                {
                    object pattern;
                    bool modal=other.TryGetCachedPattern(WindowPattern.Pattern,out pattern) && ((WindowPattern)pattern).Cached.IsModal;
                    if((over || modal) && (popup==null || past) && !Within(el,other)) return other;
                }
                // What comes later is drawn on top. Its own parts belong to the target.
                else if(past && over && type!=ControlType.Pane && type!=ControlType.Group && type!=ControlType.Custom &&
                        !Within(other,el) && (popup==null || Within(other,popup)))
                    return other;
            }
            return past ? el : hit;
        }

        // A tooltip or hover card left by the previous action can cover the
        // next target for a moment. A guarded click always moves the pointer
        // to the target and rechecks before pressing, so the first check
        // defers to that hover recheck. The recheck stays strict: it waits up
        // to 400 ms for the target itself to be under the pointer.
        static AutomationElement HitWhenClear(AutomationElement el, ControlType type, int x, int y, bool beforePress = false)
        {
            var point = new System.Windows.Point(x,y);

            System.Drawing.Point cursor;
            bool hovering = GetCursorPos(out cursor) && cursor.X == x && cursor.Y == y;
            if (!hovering)
            {
                // A pre-move probe chooses a safe quadrant. Only retry once hovering.
                if (!beforePress) return ElementAt(el,point);
                throw new InvalidOperationException("Pointer moved before click. Inspect ui.");
            }
            var hit = ElementAt(el,point);
            for (int waited = 0; waited < 400 && !HitsTarget(el,type,hit); waited += 50)
            {
                Session.Pause(50);
                hit = ElementAt(el,point);
            }
            return hit;
        }

        static Observed GetObserved(Map a, IntPtr h)
        {
            AutomationElement.AutomationElementInformation cur;
            return GetObserved(a,h,null,out cur);
        }

        // Resolve a control against its original reference on every call. A
        // request batches this check's properties only. Never read the cached
        // snapshot retained by discovery or replace the observed reference.
        static Observed GetObserved(Map a, IntPtr h, CacheRequest request, out AutomationElement.AutomationElementInformation cur,
                                    bool allowOffscreen=false)
        {
            int id = Opt.Num(a,"control",1,int.MaxValue);
            Observed item;
            if (!controls.TryGetValue(id,out item) || item.Window != h || ProcessOf(h) != item.Pid)
                throw new Exception("Stale control or wrong window. Refresh ui.");
            var el = item.Element;
            try
            {
                if(request==null) cur=el.Current;
                else
                {
                    try { cur=ScanInfo(el.GetUpdatedCache(request)); }
                    catch(InvalidOperationException) { cur=el.Current; }
                    catch(COMException) { cur=el.Current; }
                }
                if (cur.IsPassword) throw new Exception("Password read-back refused");
                if ((!allowOffscreen && !Flag(a,"allowOffscreen") && cur.IsOffscreen) || cur.ControlType != item.Type || (cur.Name ?? "") != item.Name)
                    throw new Exception("Control changed or left the screen. Refresh ui.");
            }
            catch(ElementNotAvailableException) { throw new Exception("Control changed or left the screen. Refresh ui."); }
            catch(COMException) { throw new Exception("Control changed or left the screen. Refresh ui."); }
            return item;
        }
        // A page Document is never an editor. Notepad's RichEdit may expose
        // only TextPattern, so verify both process identity and the native child.
        static bool RequiresNotepadProof(Observed item)
        {
            if(item.Type==ControlType.Document) return true;
            if(item.Type!=ControlType.Edit) return false;
            int handle=item.Element.Current.NativeWindowHandle;
            return handle!=0 && WClass(new IntPtr(handle))=="RichEditD2DPT";
        }

        static bool IsNotepadEditor(Observed item)
        {
            if(item.Type!=ControlType.Document && item.Type!=ControlType.Edit) return false;
            var cur=item.Element.Current;
            var edit=new IntPtr(cur.NativeWindowHandle);
            if(edit==IntPtr.Zero || WClass(edit)!="RichEditD2DPT" || cur.ControlType!=item.Type ||
               cur.IsPassword || cur.IsOffscreen || !cur.IsEnabled || cur.ProcessId!=item.Pid ||
               VisiblePid(item.Window)!=item.Pid || !IsNativeChild(edit,item.Window,item.Pid)) return false;
            var bounds=cur.BoundingRectangle;
            uint style=WindowStyle(edit,-16);
            return !bounds.IsEmpty && bounds.Width>0 && bounds.Height>0 &&
                style!=0 && (style&0x820)==0 && IsNotepadProcess(item.Pid) && TaskValueAllowed(item.Element);
        }

        internal static bool IsNotepadEditor(Map a,IntPtr host)
        {
            return IsNotepadEditor(GetObserved(a,host));
        }

        static bool MultilineEditor(Observed item,AutomationElement el,bool walk=false)
        {
            var cur=walk ? el.Cached : el.Current;
            var edit=new IntPtr(cur.NativeWindowHandle);
            if(edit==IntPtr.Zero)
            {
                if(item.Type!=ControlType.Edit || cur.BoundingRectangle.Height<48) return false;
                return Equals(walk ? CachedProperty(el,AutomationElement.IsTextPatternAvailableProperty) :
                    el.GetCurrentPropertyValue(AutomationElement.IsTextPatternAvailableProperty),true) &&
                    Equals(walk ? CachedProperty(el,AutomationElement.IsValuePatternAvailableProperty) :
                    el.GetCurrentPropertyValue(AutomationElement.IsValuePatternAvailableProperty),true);
            }
            if(cur.IsOffscreen || !cur.IsEnabled || cur.IsPassword || cur.ProcessId!=item.Pid ||
               !IsNativeChild(edit,item.Window,item.Pid)) return false;
            string cls=WClass(edit);
            uint style=WindowStyle(edit,-16);
            if((style&0x824)!=4) return false; // ES_MULTILINE, neither password nor read-only
            if(cls=="RichEditD2DPT") return el==item.Element && IsNotepadEditor(item);
            return cur.ControlType==ControlType.Edit && (cls.Equals("Edit",StringComparison.OrdinalIgnoreCase) ||
                cls.StartsWith("WindowsForms10.EDIT.",StringComparison.OrdinalIgnoreCase));
        }

        // Never descend into the combo dropdown or choose between multiple edits.
        static AutomationElement ComboEditor(AutomationElement combo)
        {
            var edits=combo.FindAll(TreeScope.Children,
                new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Edit));
            if(edits.Count>1) throw new Exception("Ambiguous ComboBox editor. Refresh ui.");
            if(edits.Count==0) return null;
            var child=edits[0];
            var c=child.Current;
            if(c.IsPassword || c.IsOffscreen || !c.IsEnabled || c.ProcessId!=combo.Current.ProcessId)
                throw new Exception("ComboBox editor is protected, unavailable or changed.");
            return child;
        }

        static AutomationElement WritableEditor(Observed item)
        {
            var el=item.Element;
            var type=item.Type;
            if(type!=ControlType.Edit && type!=ControlType.ComboBox && type!=ControlType.Document)
                throw new Exception("Expected an Edit or editable ComboBox. Refresh ui.");
            var cur=el.Current;
            if(cur.IsPassword || !cur.IsEnabled || cur.IsOffscreen || cur.ControlType!=type)
                throw new Exception("Field is protected, unavailable or changed.");
            bool notepad=RequiresNotepadProof(item);
            if(notepad && !IsNotepadEditor(item))
                throw new Exception("Cannot verify a writable document.");
            object pattern;
            bool hasValue=el.TryGetCurrentPattern(ValuePattern.Pattern,out pattern);
            if(hasValue && ((ValuePattern)pattern).Current.IsReadOnly)
                throw new Exception("The selected field is read-only.");
            if(type==ControlType.ComboBox)
            {
                var child=ComboEditor(el);
                if(child!=null)
                {
                    if(!child.TryGetCurrentPattern(ValuePattern.Pattern,out pattern))
                        throw new Exception("Cannot verify a writable ValuePattern for this field.");
                    if(((ValuePattern)pattern).Current.IsReadOnly)
                        throw new Exception("The selected field is read-only.");
                    return child;
                }
            }
            if(!hasValue && !notepad) throw new Exception("Cannot verify a writable ValuePattern for this field.");
            return el;
        }

        public static object ResolveControl(Map a, bool editOnly, bool beforePress = false)
        {
            return ResolveControl(a,Window(a),beforePress:beforePress,editOnly:editOnly);
        }

        public static object ResolveControl(Map a, IntPtr h, Map predicates=null, bool publicValues=false,
                                            bool beforePress=false, bool editOnly=false)
        {
            AutomationElement.AutomationElementInformation cur;
            var item = GetObserved(a,h,ScanCache(),out cur);
            int id = (int)a["control"];
            var el = item.Element;
            var b = cur.BoundingRectangle;
            var op = Opt.Str(a,"op");
            if(op=="ui" && Flag(a,"allowOffscreen") && cur.IsOffscreen)
            {
                var offscreen=new Map {{"control",id},{"type",item.Type.ProgrammaticName.Substring("ControlType.".Length)},
                    {"name",item.Name},{"offscreen",true},{"enabled",cur.IsEnabled}};
                AddSemantics(el,item.Type,offscreen);
                if(predicates!=null) ComparePredicates(predicates,h,offscreen);
                return new {window=h.ToInt64(),controls=new[]{offscreen},partial=false};
            }
            if (b.IsEmpty || b.Width <= 0 || b.Height <= 0) throw new Exception("Control has no visible bounds.");
            if (op == "ui")
            {
                var row=(Map)Describe(id,item,cur,b);
                if(publicValues) AddFieldValue(item,row);
                if(predicates!=null) ComparePredicates(predicates,h,row);
                return new {window=h.ToInt64(),controls=new[]{row},partial=false};
            }
            if (!cur.IsEnabled) throw new Exception("Control is disabled.");
            if (op == "click" || op == "move")
            {
                bool editing=op=="click" && (editOnly || (a.ContainsKey("editOnly") && (bool)a["editOnly"]));
                if (editing)
                {
                    var editor=WritableEditor(item);
                    if(editor!=el)
                    {
                        var bounds=editor.Current.BoundingRectangle;
                        b.Intersect(bounds);
                        if(b.IsEmpty || b.Width<=0 || b.Height<=0)
                            throw new Exception("ComboBox editor has no visible bounds.");
                        el=editor;
                    }
                }
                if (a.ContainsKey("sourceFrame") && a.ContainsKey("taskPid") && item.Name=="")
                {
                    var previous=item.Element.Cached.BoundingRectangle;
                    if(previous!=b) throw new Exception("The visual control moved.");
                }
                int x = Center(b.X,b.Width), y = Center(b.Y,b.Height);
                var clickType=el==item.Element ? item.Type : ControlType.Edit;
                if(beforePress)
                {
                    x=Opt.Num(a,"x");
                    y=Opt.Num(a,"y");
                    if(!b.Contains(x,y)) throw new Exception("Control moved before click.");
                }
                else if(Session.IsStopPoint(x,y) || GetAncestor(WindowFromPoint(new Point(x,y)),2)!=h ||
                    !HitsTarget(el,clickType,HitWhenClear(el,clickType,x,y)))
                {
                    bool found=false;
                    for(int q=0;q<4;q++)
                    {
                        x=(int)Math.Floor(b.X+b.Width*((q&1)==0 ? .25 : .75));
                        y=(int)Math.Floor(b.Y+b.Height*((q&2)==0 ? .25 : .75));
                        if(b.Contains(x,y) && !Session.IsStopPoint(x,y) && GetAncestor(WindowFromPoint(new Point(x,y)),2)==h &&
                            HitsTarget(el,clickType,ElementAt(el,new System.Windows.Point(x,y))))
                        { found=true; break; }
                    }
                    if(!found) throw new Exception("Control covered. Inspect ui.");
                }
                var hit = beforePress ? HitWhenClear(el,clickType,x,y,true) : el;
                if (el.Current.ControlType != clickType || (el!=item.Element && item.Element.Current.ControlType != item.Type))
                    throw new Exception("Control changed during hit testing. Refresh ui.");
                // Never click through an overlapping sibling, even in the same window.
                if (!HitsTarget(el,clickType,hit))
                    throw new Exception("Another element covers the control center" + Covering(hit) + ". Inspect ui or shot.");
                if(beforePress)
                {
                    var current=GetObserved(a,h);
                    var live=current.Element.Current;
                    var bounds=live.BoundingRectangle;
                    if(current!=item || !live.IsEnabled || (editing && !Automation.Compare(el,WritableEditor(current))))
                        throw new Exception("Control changed during hit testing. Refresh ui.");
                    if(el!=item.Element) bounds.Intersect(el.Current.BoundingRectangle);
                    if(bounds.IsEmpty || bounds.Width<=0 || bounds.Height<=0 ||
                       bounds!=b || !bounds.Contains(x,y) || Session.IsStopPoint(x,y))
                        throw new Exception("Control moved before click. Inspect ui.");
                }
                a["x"] = x;
                a["y"] = y;
            }
            else if (op != "key" && op != "text" && op != "pasteText") throw new Exception("Control IDs are for ui, click, move, key, text and pasteText.");
            return null;
        }

        // A transient child editor may replace its HWND between characters.
        // Pin the foreground root and process, and inspect each new recipient
        // before using it. A canvas can have no UIA focus provider at all.
        internal static IntPtr KeyboardRecipient(IntPtr host,int pid,IntPtr previous,bool typing)
        {
            for(int attempt=0;attempt<3;attempt++)
            {
                Session.Check();
                IntPtr focus=KeyboardChild(host,pid,typing);
                if(focus==IntPtr.Zero) { Session.Pause(5); continue; }
                // A virtual editor can change without changing its host HWND.
                // Only the same native Edit has its own per-character style proof.
                if(!typing || (previous==focus && FocusedEdit(host,pid,focus))) return focus;
                try { CheckCaretProvider(host,pid); }
                catch(ElementNotAvailableException) { continue; }
                // UIA may have pumped messages while querying the provider.
                if(KeyboardChild(host,pid,true)==focus) return focus;
            }
            throw new Exception("Could not verify the focused editor.");
        }

        static IntPtr KeyboardChild(IntPtr host,int pid,bool typing)
        {
            var info=new ThreadInfo{size=ThreadInfoSize};
            int owner;
            if(Foreground()!=host || GetWindowThreadProcessId(host,out owner)==0 || owner!=pid ||
               !GetGUIThreadInfo(0,ref info) || info.active!=host)
                throw new Exception("Focus changed. Inspect windows before typing.");
            if(info.focus==IntPtr.Zero) return IntPtr.Zero;
            if(GetAncestor(info.focus,2)!=host || GetWindowThreadProcessId(info.focus,out owner)==0 || owner!=pid)
                throw new Exception("Focus changed. Inspect windows before typing.");
            var focus=info.focus;
            if(!typing) return focus;
            if(info.menuOwner!=IntPtr.Zero || !IsWindowEnabled(focus))
                throw new Exception("Expected a focused writable editor.");
            string cls=WClass(focus);
            bool edit=cls.Equals("Edit",StringComparison.OrdinalIgnoreCase) ||
                cls.StartsWith("RichEdit",StringComparison.OrdinalIgnoreCase) ||
                cls.StartsWith("WindowsForms10.EDIT.",StringComparison.OrdinalIgnoreCase);
            const uint Password=0x20,ReadOnly=0x800;
            if((edit && (WindowStyle(focus,-16)&(Password|ReadOnly))!=0) || cls.Equals("Button",StringComparison.OrdinalIgnoreCase) ||
                cls.StartsWith("WindowsForms10.BUTTON.",StringComparison.OrdinalIgnoreCase))
                throw new Exception("Expected a focused writable editor.");
            return focus;
        }

        static void CheckCaretProvider(IntPtr host,int pid)
        {
            var element=AutomationElement.FocusedElement;
            if(element!=null)
            {
                var current=element.Current;
                var type=current.ControlType;
                var handle=new IntPtr(current.NativeWindowHandle);
                if(current.ProcessId!=pid || (handle!=IntPtr.Zero && GetAncestor(handle,2)!=host) ||
                   current.IsPassword || !current.IsEnabled || type==ControlType.Button || type==ControlType.SplitButton ||
                   type==ControlType.CheckBox || type==ControlType.RadioButton || type==ControlType.Hyperlink ||
                   type==ControlType.MenuItem || type==ControlType.Slider || type==ControlType.ScrollBar)
                    throw new Exception("Expected a focused writable editor.");
                object value;
                if((type==ControlType.Edit || type==ControlType.ComboBox) &&
                   element.TryGetCurrentPattern(ValuePattern.Pattern,out value) && ((ValuePattern)value).Current.IsReadOnly)
                    throw new Exception("Expected a focused writable editor.");
            }
        }

        // Only a native Edit can prove its input destination directly. Virtual
        // controls (including browser editors) retain the full UIA comparison.
        static bool FocusedEdit(IntPtr host,int pid,IntPtr edit)
        {
            if(!IsNativeChild(edit,host,pid)) return false;
            string cls=WClass(edit);
            if(!cls.Equals("Edit",StringComparison.OrdinalIgnoreCase) &&
               !cls.StartsWith("WindowsForms10.EDIT.",StringComparison.OrdinalIgnoreCase)) return false;
            uint style=WindowStyle(edit,-16);
            const uint Password=0x20,ReadOnly=0x800;
            if(style==0 || (style&(Password|ReadOnly))!=0) return false;
            var info=new ThreadInfo{size=ThreadInfoSize};
            return GetGUIThreadInfo(0,ref info) && info.active==host &&
                info.focus==edit && info.menuOwner==IntPtr.Zero && Foreground()==host;
        }

        // Some toolkits draw their own edits and answer the focus query with a container, or
        // with a second object for the same edit. Trust the edit itself only then, never
        // while another input holds the focus.
        static bool SelfFocused(Observed item,AutomationElement focus)
        {
            if(item.Type!=ControlType.Edit) return false;
            var own=item.Element.Current;
            if(!own.HasKeyboardFocus || own.NativeWindowHandle!=0) return false;
            if(focus==null) return true;
            var now=focus.Current;
            if(now.ProcessId!=own.ProcessId) return false;
            if(now.ControlType==ControlType.Edit) return now.BoundingRectangle==own.BoundingRectangle;
            return (now.ControlType==ControlType.Window || now.ControlType==ControlType.Pane ||
                now.ControlType==ControlType.Group || now.ControlType==ControlType.Custom) &&
                now.BoundingRectangle.Contains(own.BoundingRectangle);
        }

        // A click can transfer focus asynchronously. Permit a brief initial delay
        // only. A focus change partway through text must cancel the rest at once.
        // A native handle can be retained only for this one guarded text action,
        // after the full focused-element comparison succeeds on the first check.
        public static IntPtr CheckFocus(Map a, bool initial, IntPtr? editor=null)
        {
            var item = controls[(int)a["control"]];
            string focusError = initial
                ? "Requested control lacks keyboard focus before typing."
                : "Requested control lost keyboard focus while typing.";
            if(editor.HasValue && editor.Value!=IntPtr.Zero)
            {
                var edit=editor.Value;
                var current=GetObserved(a,item.Window).Element.Current;
                if(item.Type!=ControlType.Edit || current.NativeWindowHandle!=edit.ToInt32() ||
                   !current.IsEnabled || current.IsOffscreen || current.IsPassword || !current.HasKeyboardFocus || !FocusedEdit(item.Window,item.Pid,edit))
                    throw new Exception(focusError);
                return edit;
            }
            var clock = Stopwatch.StartNew();
            do
            {
                Session.Check();
                GetObserved(a,item.Window);
                var focus = AutomationElement.FocusedElement;
                bool same=focus!=null && Automation.Compare(focus,item.Element);
                if(!same && focus!=null && item.Type==ControlType.ComboBox && focus.Current.ControlType==ControlType.Edit)
                {
                    same=Automation.Compare(focus,WritableEditor(item));
                }
                if(!same && SelfFocused(item,focus)) { focus=item.Element; same=true; }
                if (same && focus.Current.IsEnabled && !focus.Current.IsOffscreen &&
                    !focus.Current.IsPassword && focus.Current.HasKeyboardFocus && Foreground()==item.Window)
                {
                    if(RequiresNotepadProof(item))
                    {
                        if(IsNotepadEditor(item))
                        {
                            var info=new ThreadInfo{size=ThreadInfoSize};
                            if(!GetGUIThreadInfo(0,ref info) || info.active!=item.Window || info.menuOwner!=IntPtr.Zero ||
                               info.focus!=new IntPtr(focus.Current.NativeWindowHandle)) throw new Exception(focusError);
                        }
                        else if(Opt.Str(a,"op","")=="text")
                            throw new Exception("Cannot verify a writable document.");
                    }
                    // A click can cause autofill after the controller inspected
                    // an empty edit. Check again just before the first packet.
                    if(initial && a.ContainsKey("hybridEmpty")) RequireEmptyEdit(focus,item.Type);
                    if(initial && editor.HasValue && item.Type==ControlType.Edit)
                    {
                        int handle=focus.Current.NativeWindowHandle;
                        if(handle!=0 && handle==item.Element.Current.NativeWindowHandle &&
                           FocusedEdit(item.Window,item.Pid,new IntPtr(handle))) return new IntPtr(handle);
                    }
                    return IntPtr.Zero;
                }
                if (!initial || clock.ElapsedMilliseconds >= 250) throw new Exception(focusError);
                Thread.Sleep(10);
            } while (true);
        }

        // Chromium creates its provider lazily. Only the first scan of each
        // client may wait for a bare Window/Pane tree. Check the unfiltered
        // tree, so a missing exact label in a populated tree costs no delay.
        static readonly Dictionary<IntPtr,int> scanned = new Dictionary<IntPtr,int>();
        static int WarmupDelay(int elapsed,int delay,int cap=600)
        {
            return Math.Max(0,Math.Min(cap-elapsed,delay));
        }

        // The last complete public scan of each window. A repeat read may reuse
        // it only while every fact below still holds. Private lookups, task scans
        // and single controls always walk or read live. Input never trusts these
        // rows, because GetObserved revalidates the retained element each time.
        const int MirrorMs=2500;
        static readonly string[] MirrorOptions={"op","window","scope","includeText","limit","title","exact","fresh","quietMs","ms"};
        static readonly Dictionary<IntPtr,UiMirror> mirrors=new Dictionary<IntPtr,UiMirror>();
        // WalkUI met a password field, so a later reveal or mask could expose it.
        static bool passwordMet;
        sealed class UiMirror
        {
            internal int Pid;
            internal long At; // tick before the walk began
            internal string View;
            internal MirrorProof Proof;
            internal Map Result;
            internal Dictionary<int,Observed> Controls;
        }

        // Native facts beside the window's own events. Reading them sends no
        // message to the target, so an unresponsive app cannot delay them.
        sealed class MirrorProof
        {
            long seq,attention,dispatches;
            int display,children;
            bool active,enabled,minimized;
            IntPtr focus;
            Rect bounds,client;
            Point origin;
            string title;

            // Null means that silence proves nothing about this window now.
            internal static MirrorProof Read(IntPtr h,int pid)
            {
                var p=new MirrorProof {display=Session.DisplayRevision,dispatches=Session.Dispatches};
                if(p.display<0 || PatternRunning || VisiblePid(h)!=pid || !GetWindowRect(h,out p.bounds) ||
                   !GetClientRect(h,out p.client) || !ClientToScreen(h,ref p.origin)) return null;
                int owner;
                uint thread=GetWindowThreadProcessId(h,out owner);
                var info=new ThreadInfo{size=ThreadInfoSize};
                // An open menu, list or drag changes in a window of its own.
                if(thread==0 || owner!=pid || !GetGUIThreadInfo(thread,ref info) || info.capture!=IntPtr.Zero ||
                   info.menuOwner!=IntPtr.Zero || (info.flags&(4|16))!=0 || OwnsVisibleWindow(h)) return null;
                p.focus=info.focus;
                p.active=Foreground()==h;
                p.enabled=IsWindowEnabled(h);
                p.minimized=IsIconic(h);
                p.title=ReadTitle(h);
                p.children=ChildSignature(h);
                return Dirty.Reports(h,out p.seq,out p.attention) ? p : null;
            }

            internal bool Matches(MirrorProof p)
            {
                return seq==p.seq && attention==p.attention && dispatches==p.dispatches && display==p.display &&
                    children==p.children && active==p.active && enabled==p.enabled && minimized==p.minimized &&
                    focus==p.focus && title==p.title && bounds.Equals(p.bounds) && client.Equals(p.client) &&
                    origin==p.origin;
            }
        }

        // UIA places owned dialogs and popups below their owner, but their
        // events carry their own root window.
        static bool OwnsVisibleWindow(IntPtr h)
        {
            bool found=false;
            EnumWindows(delegate(IntPtr w,IntPtr unused) {
                if(w==h || !IsWindowVisible(w)) return true;
                var owner=GetWindow(w,4);
                for(int depth=0;depth<16 && owner!=IntPtr.Zero && owner!=h;depth++) owner=GetWindow(owner,4);
                found=owner==h;
                return !found;
            },IntPtr.Zero);
            return found;
        }

        // A destroyed child can no longer name its root when its event arrives.
        static int ChildSignature(IntPtr h)
        {
            int hash=17;
            EnumChildWindows(h,delegate(IntPtr child,IntPtr unused) {
                hash=unchecked(hash*31+child.GetHashCode()*2+(IsWindowVisible(child) ? 1 : 0));
                return true;
            },IntPtr.Zero);
            return hash;
        }

        // Null means that this request carries an option which needs a live walk.
        static string MirrorView(Map a,bool page,bool includeText)
        {
            foreach(string key in a.Keys) if(Array.IndexOf(MirrorOptions,key)<0) return null;
            return page+"|"+includeText+"|"+Flag(a,"exact")+"|"+Opt.Num(a,"limit",1,500,60)+"|"+Opt.Str(a,"title","");
        }

        // Rows hold only immutable values, so one level of copying isolates them.
        static Map CloneView(Map source)
        {
            var rows=(List<object>)source["controls"];
            var copies=new List<object>(rows.Count);
            foreach(Map row in rows) copies.Add(new Map(row));
            var copy=new Map(source);
            copy["controls"]=copies;
            return copy;
        }

        internal static void ForgetMirrors() { mirrors.Clear(); }

        static Map MirroredUI(IntPtr h,int pid,string view)
        {
            Session.Check();
            UiMirror mirror;
            if(!mirrors.TryGetValue(h,out mirror) || mirror.View!=view) return null;
            MirrorProof now=null;
            if(mirror.Pid==pid && Dirty.Now-mirror.At<=MirrorMs && Session.LastDispatchTick<=mirror.At)
                now=MirrorProof.Read(h,pid);
            if(now==null || !now.Matches(mirror.Proof))
            {
                mirrors.Remove(h);
                return null;
            }
            // Leave the control table as the walk did, with the same IDs.
            controls.Clear();
            foreach(var pair in mirror.Controls) controls.Add(pair.Key,pair.Value);
            var result=CloneView(mirror.Result);
            result["mirrorHit"]=true;
            return result;
        }

        // Call right after the walk that filled the control table. The proof
        // read before that walk must still hold, or the rows may mix two states.
        static void RetainMirror(IntPtr h,int pid,string view,MirrorProof before,long at,Map result)
        {
            mirrors.Remove(h);
            if(view==null || before==null || passwordMet || (bool)result["timedOut"] || result.ContainsKey("changed") ||
               Session.LastDispatchTick>at) return;
            // An empty or bare tree is often still loading. Never repeat it.
            bool populated=false;
            foreach(Map row in (List<object>)result["controls"])
            {
                string type=(string)row["type"];
                if(type!="Window" && type!="Pane" && type!="Document") { populated=true; break; }
            }
            if(!populated) return;
            var after=MirrorProof.Read(h,pid);
            if(after==null || !after.Matches(before)) return;
            if(mirrors.Count>=8) mirrors.Clear();
            mirrors[h]=new UiMirror {Pid=pid,At=at,View=view,Proof=before,Result=CloneView(result),
                                     Controls=new Dictionary<int,Observed>(controls)};
        }

        public static object UI(Map a,List<object> related=null,HashSet<string> exactNames=null,WindowIdentity? verified=null,
                                bool publicValues=false)
        {
            var target=verified ?? new WindowIdentity(a);
            IntPtr h = target.Handle;
            bool panel=Opt.Str(a,"scope","window")=="panel",scoped=panel || a.ContainsKey("region");
            bool page=!panel && PageScope(a),includeText=publicValues && IncludeText(a),fresh=Opt.Flag(a,"fresh",false);
            if(scoped && a.ContainsKey("control")) throw new ArgumentException("Use region or panel scope without a control ID.");
            if (a.ContainsKey("control")) return ResolveControl(a,h,publicValues:publicValues);
            int pid=target.Pid,previous;
            string view=!scoped && publicValues && related==null && exactNames==null && Opt.Str(a,"op")=="ui" ?
                MirrorView(a,page,includeText) : null;
            if(fresh) mirrors.Remove(h);
            else if(view!=null)
            {
                var mirrored=MirroredUI(h,pid,view);
                if(mirrored!=null) return mirrored;
            }
            bool first=Session.Accessibility.Active && Opt.Str(a,"op")!="until" &&
                (!scanned.TryGetValue(h,out previous) || previous!=pid);
            if(first)
            {
                if(scanned.Count>=256) scanned.Clear();
                scanned[h]=pid;
            }
            bool warming=first && WClass(h)=="Chrome_WidgetWin_1";
            int warmupCap=page ? 1500 : 600;
            var sw=Stopwatch.StartNew();
            for(int delay=40;;delay=Math.Min(160,delay*2))
            {
                controls.Clear();
                bool bare=warming;
                long at=Dirty.Now;
                var proof=view==null ? null : MirrorProof.Read(h,pid);
                var result=ScanUI(a,h,pid,sw,related,exactNames,ref bare,page,publicValues,includeText);
                if(view!=null && !bare) RetainMirror(h,pid,view,proof,at,result);
                if(!bare || ((bool)result["partial"] && !result.ContainsKey("changed"))) return result;
                int wait=WarmupDelay((int)sw.ElapsedMilliseconds,delay,warmupCap);
                if(wait==0) return result;
                Session.Pause(wait);
                if(ProcessOf(h)!=pid) throw new Exception("Window changed during accessibility startup.");
                if(related!=null) related.Clear();
            }
        }

        // Read-only lookup for the one-shot snapshot. Prefer the foreground, then
        // the top restored window in Z order. Owned popups and tool windows only
        // match while they hold the foreground. A window without a caption matches
        // by its app name and ranks below a restored one that has a caption.
        static IntPtr SnapshotWindow(int pid,string title,out int matches)
        {
            var foreground=Foreground();
            matches=1;
            if(pid==0 && title==null) return foreground;
            var best=IntPtr.Zero;
            int rank=0,count=0;
            var name=new StringBuilder(1024);
            var names=new Dictionary<int,string>();
            EnumWindows(delegate(IntPtr h,IntPtr unused) {
                int owner=VisiblePid(h);
                if(owner==0 || (pid!=0 && owner!=pid)) return true;
                if(h!=foreground && (GetWindow(h,4)!=IntPtr.Zero || (WindowStyle(h,-20)&0x80)!=0)) return true;
                string text=Caption(GetWindowText(h,name,name.Capacity),name),content=null;
                bool caption=text.Length!=0;
                if(!caption && WClass(h)=="ApplicationFrameWindow" && HostedPid(h,out content)==0) content=null;
                if(!caption) text=UntitledApp(h,owner,content,names);
                if(text==null || (title!=null && !Matches(text,title,false))) return true;
                count++;
                int score=h==foreground ? 4 : IsIconic(h) ? 1 : caption ? 3 : 2;
                if(score>rank) { best=h; rank=score; }
                return true;
            },IntPtr.Zero);
            matches=count;
            return best;
        }

        internal static Map Snapshot(int pid,string title,bool page,bool includeText)
        {
            int matches;
            var h=SnapshotWindow(pid,title,out matches);
            if(h==IntPtr.Zero) throw new Exception("No visible window matches the snapshot request.");
            var a=new Map {{"op","ui"},{"window",h.ToInt32()},{"limit",200},
                {"scope",page ? "page" : "window"},{"includeText",includeText}};
            var target=new WindowIdentity(a);
            var scan=(Map)UI(a,verified:target,publicValues:true);
            var rows=new List<object>();
            var text=new List<string>();
            bool document=false;
            foreach(Map row in (List<object>)scan["controls"])
            {
                string type=(string)row["type"];
                document|=type=="Document";
                // IDs die with this process. A live session would resolve the
                // same number to a different control, so never publish them.
                row.Remove("control");
                if(type=="Text") text.Add((string)row["name"]);
                else rows.Add(row);
            }
            if(ProcessOf(h)!=target.Pid) throw new Exception("Window changed during the snapshot.");
            // Report the scope that was walked. A cold browser exposes no page
            // document yet, and the walk then covers the window instead.
            var result=new Map {{"ok",true},{"window",h.ToInt64()},{"pid",target.Pid},{"title",ReadTitle(h) ?? ""},
                {"scope",page && document ? "page" : "window"},{"partial",scan["partial"]},{"controls",rows},{"text",text}};
            if(matches>1) result["matches"]=matches;
            if(IsIconic(h)) result["minimized"]=true;
            return result;
        }

        const int ScanNodes = 4000;
        const int ScanMilliseconds = 2000;
        // Nameless wrappers never become a row. They have an allowance of their
        // own, so that thousands of them cannot crowd out the real controls.
        const int ScanWrappers = 12000;
        // HTML parsers stop nesting at 512 levels. Anything deeper is a loop.
        const int ScanDepth = 512;
        static readonly AutomationProperty[] ScanProperties={
            AutomationElement.NameProperty,AutomationElement.ControlTypeProperty,
            AutomationElement.BoundingRectangleProperty,AutomationElement.IsOffscreenProperty,
            AutomationElement.IsPasswordProperty,AutomationElement.IsEnabledProperty,
            AutomationElement.HasKeyboardFocusProperty
        };

        static CacheRequest ScanCache(bool walk=false)
        {
            var cache=new CacheRequest {TreeScope=TreeScope.Element,AutomationElementMode=AutomationElementMode.Full,
                                        TreeFilter=Automation.ControlViewCondition};
            foreach(var p in ScanProperties) cache.Add(p);
            if(walk)
            {
                cache.Add(AutomationElement.NativeWindowHandleProperty);
                cache.Add(AutomationElement.AutomationIdProperty);
                cache.Add(AutomationElement.IsDialogProperty);
                cache.Add(AutomationElement.RuntimeIdProperty);
                cache.Add(AutomationElement.IsTextPatternAvailableProperty);
                cache.Add(AutomationElement.IsValuePatternAvailableProperty);
                cache.Add(AutomationElement.ProcessIdProperty);
                cache.Add(AutomationElement.FrameworkIdProperty);
                cache.Add(SelectionItemPattern.Pattern);
                cache.Add(SelectionItemPattern.IsSelectedProperty);
                cache.Add(TogglePattern.Pattern);
                cache.Add(TogglePattern.ToggleStateProperty);
            }
            return cache;
        }

        // UIA's typed Cached accessors silently substitute defaults for omitted
        // properties. Retry those snapshots live before trusting their flags.
        static AutomationElement.AutomationElementInformation ScanInfo(AutomationElement el,AutomationProperty[] properties=null)
        {
            try
            {
                foreach(var property in properties ?? ScanProperties)
                    if(el.GetCachedPropertyValue(property,true)==AutomationElement.NotSupported) return el.Current;
                return el.Cached;
            }
            catch(InvalidOperationException) { return el.Current; }
        }

        static object CachedPassword(AutomationElement el)
        {
            try { return el.GetCachedPropertyValue(AutomationElement.IsPasswordProperty,true); }
            catch(OperationCanceledException) { throw; }
            catch(ElementNotAvailableException) { throw; }
            catch(Exception) { return null; }
        }

        // Chromium's D3D host pane and Qt's Win32 title bar omit IsPassword.
        // Only a known structural role without either field pattern can omit
        // the property. An unreadable cache entry is not NotSupported.
        static readonly HashSet<ControlType> StructuralRoles=new HashSet<ControlType> {
            ControlType.Pane,ControlType.Group,ControlType.Custom,ControlType.Button,
            ControlType.Tab,ControlType.TabItem,ControlType.Header,ControlType.HeaderItem,
            ControlType.ToolBar,ControlType.Image,ControlType.ScrollBar,ControlType.Thumb,
            ControlType.TitleBar,ControlType.MenuBar,ControlType.MenuItem,ControlType.Menu,
            ControlType.StatusBar,ControlType.Separator,ControlType.CheckBox,ControlType.RadioButton
        };
        static bool NoFieldPatterns(AutomationElement el)
        {
            var text=CachedProperty(el,AutomationElement.IsTextPatternAvailableProperty);
            var value=CachedProperty(el,AutomationElement.IsValuePatternAvailableProperty);
            return (Equals(text,false) || text==AutomationElement.NotSupported) &&
                   (Equals(value,false) || value==AutomationElement.NotSupported);
        }
        static bool StructuralRole(AutomationElement el)
        {
            var framework=CachedProperty(el,AutomationElement.FrameworkIdProperty) as string;
            var type=CachedProperty(el,AutomationElement.ControlTypeProperty) as ControlType;
            // Modern Windows apps (Explorer, Paint, Notepad) keep their whole content in one such pane.
            if(framework=="XAML")
            {
                var handle=CachedProperty(el,AutomationElement.NativeWindowHandleProperty) as int?;
                return type==ControlType.Pane && handle.HasValue && handle.Value!=0 && NoFieldPatterns(el);
            }
            return (framework=="Win32" || framework=="Chrome" || framework=="Chromium" || framework=="Qt") &&
                   StructuralRoles.Contains(CachedProperty(el,AutomationElement.ControlTypeProperty) as ControlType) &&
                   NoFieldPatterns(el);
        }

        // Native window chrome may expose protection only through MSAA.
        // Require an explicit state from the backing control. Never use
        // this for an edit, a failed read or a flag lost during refresh.
        [ComImport,Guid("618736E0-3C3D-11CF-810C-00AA00389B71"),InterfaceType(ComInterfaceType.InterfaceIsIDispatch)]
        interface AccessibleState
        {
            [DispId(-5007)] object this[object child] { get; } // IAccessible.accState
        }
        [DllImport("oleacc.dll")]
        static extern int AccessibleObjectFromWindow(IntPtr window,int objectId,ref Guid id,out AccessibleState accessible);

        static bool NativeUnprotected(IntPtr hwnd,int child)
        {
            const int ClientObject=-4,Protected=0x20000000;
            var id=typeof(AccessibleState).GUID;
            AccessibleState accessible;
            if(AccessibleObjectFromWindow(hwnd,ClientObject,ref id,out accessible)!=0 || accessible==null) return false;
            try
            {
                var state=accessible[child];
                return state is int && ((int)state & Protected)==0;
            }
            finally { Marshal.ReleaseComObject(accessible); }
        }

        static bool NativeStructure(AutomationElement el,IntPtr host,out IntPtr hwnd,out int child)
        {
            hwnd=host;
            child=0;
            var type=CachedProperty(el,AutomationElement.ControlTypeProperty) as ControlType;
            var framework=CachedProperty(el,AutomationElement.FrameworkIdProperty) as string;
            var handle=CachedProperty(el,AutomationElement.NativeWindowHandleProperty) as int?;
            if(!NoFieldPatterns(el)) return false;
            // Only HWND-backed runtime IDs, not a web or custom provider
            // claiming the name or role of a native frame.
            var id=CachedProperty(el,AutomationElement.RuntimeIdProperty) as int[];
            if(id==null || id.Length<2 || id[0]!=42) return false;
            hwnd=(IntPtr)id[1];
            if(hwnd==IntPtr.Zero || GetAncestor(hwnd,2)!=host) return false;
            if(framework=="Win32" || framework=="XAML") return type==ControlType.Window && id.Length==2 && handle==id[1] &&
                (hwnd==host ? framework=="Win32" : HostedContent(host,hwnd));
            if(framework!="WinForm") return false;
            string cls=WClass(hwnd);
            if(cls.StartsWith("WindowsForms10.LISTBOX.",StringComparison.Ordinal))
            {
                // The WinForms list proxy uses a zero-based row index. MSAA
                // numbers those children from one (zero means the control).
                if(type==ControlType.ListItem && id.Length==4 && id[2]==4 && id[3]>=0 && id[3]<int.MaxValue)
                { child=id[3]+1; return true; }
                return type==ControlType.List || type==ControlType.ScrollBar ||
                    type==ControlType.Thumb || type==ControlType.Button;
            }
            if(handle!=id[1] || id.Length!=2) return false;
            if(cls.StartsWith("WindowsForms10.Window.",StringComparison.Ordinal))
                return type==ControlType.Pane || type==ControlType.Group || type==ControlType.Window;
            return cls.StartsWith("WindowsForms10.BUTTON.",StringComparison.Ordinal) &&
                (type==ControlType.Button || type==ControlType.CheckBox || type==ControlType.RadioButton);
        }

        static bool ScanLate(Stopwatch sw) { return sw.ElapsedMilliseconds>=ScanMilliseconds; }

        // Never request ValueProperty in the traversal cache. Check password status first.
        static Map ScanUI(Map a,IntPtr h,int pid,Stopwatch sw,List<object> related,
                          HashSet<string> exactNames,ref bool bare,bool page,bool publicValues,bool includeText)
        {
            // Only complete, unfiltered scans can teach us about a native
            // wrapper chain. Only owner-guarded task reads use the hint.
            bool scoped=a.ContainsKey("region") || Opt.Str(a,"scope","window")=="panel";
            var prior=lastShell;
            if(!scoped) lastShell=null;
            bool broad=!page && !scoped &&
                !includeText && related==null && exactNames==null && Opt.Str(a,"op")=="ui" &&
                !a.ContainsKey("title") && !a.ContainsKey("exact");
            var path=broad ? new List<AutomationElement>(4) : null;
            NativeShell read=null;
            if(broad && prior!=null && a.ContainsKey("taskPid") && a.ContainsKey("taskValues"))
                read=prior.Start(h,pid);
            Map result;
            try
            {
                result=WalkUI(a,h,pid,delegate { return ScanMilliseconds-sw.ElapsedMilliseconds; },
                              related,exactNames,ref bare,path,read,page,publicValues,includeText);
            }
            finally { if(read!=null) read.Join(); }
            if(read!=null && (!read.Valid || ScanLate(sw) ||
               Foreground()!=h || ProcessOf(h)!=pid))
            {
                shapes.Remove(h);
                controls.Clear();
                return new Map {{"window",h.ToInt64()},{"controls",new List<object>()},{"partial",true},{"changed",true},{"timedOut",true},{"visibleCut",false},{"offscreenCut",false}};
            }
            if(broad && !(bool)result["partial"])
                lastShell=read ?? NativeShell.Remember(h,pid,path);
            return result;
        }

        // What earlier walks proved about a window's tree. It only chooses how the
        // next walk fetches that tree, never what is in it, and it holds no
        // provider reference. Another process or title starts over.
        sealed class TreeShape
        {
            internal int Pid;
            internal string Title;
            // Nodes met by the last complete walk of the window and of its page.
            internal readonly int[] Nodes=new int[2];
            internal bool Wide; // one parent held very many children
            internal bool Slow; // one subtree took too long for a single call
        }
        static readonly Dictionary<IntPtr,TreeShape> shapes=new Dictionary<IntPtr,TreeShape>();

        static TreeShape ShapeOf(IntPtr h,int pid,bool remember=true)
        {
            TreeShape shape;
            string title=ReadTitle(h);
            if(shapes.TryGetValue(h,out shape) && shape.Pid==pid && shape.Title==title) return shape;
            shape=new TreeShape {Pid=pid,Title=title};
            if(!remember) return shape; // A scoped walk must not replace or evict a full walk.
            if(title==null) { shapes.Remove(h); return shape; } // no cheap way to notice another page
            if(shapes.Count>=64) shapes.Clear();
            return shapes[h]=shape;
        }

        // Without a name these can never become a row.
        static readonly HashSet<ControlType> WrapperTypes=new HashSet<ControlType> {
            ControlType.Group,ControlType.Pane,ControlType.Custom,ControlType.Image,ControlType.Separator
        };
        // Native parents with a modest number of children. Native lists, tables
        // and trees can hold a hundred thousand, and an unknown type may be one.
        static readonly HashSet<ControlType> NativeGroups=new HashSet<ControlType> {
            ControlType.Window,ControlType.Pane,ControlType.Group,ControlType.ToolBar,ControlType.MenuBar,
            ControlType.TitleBar,ControlType.StatusBar,ControlType.Tab
        };
        static readonly HashSet<ControlType> ItemContainers=new HashSet<ControlType> {
            ControlType.List,ControlType.Tree,ControlType.DataGrid,ControlType.Table,ControlType.ComboBox
        };
        // One row, link or button of a page, whose whole content is small.
        static readonly HashSet<ControlType> CompactTypes=new HashSet<ControlType> {
            ControlType.Text,ControlType.Button,ControlType.Hyperlink,ControlType.Image,ControlType.CheckBox,
            ControlType.RadioButton,ControlType.TabItem,ControlType.ListItem,ControlType.DataItem,ControlType.HeaderItem
        };

        // Round trips of the last walk: to move through the tree, and to read
        // again an element whose snapshot was incomplete.
        internal static int ScanTrips,ScanReads;

        struct ScanNode
        {
            internal AutomationElement Element;
            internal int Depth,Known; // Known counts the levels below it already in the snapshot
            internal bool InList;     // below a native list, table or tree
        }

        // Fetches the children of one parent, each with every property of a scan.
        // One call per sibling and one more per leaf used to cost two round trips
        // for each node. Web trees come in blocks instead. A native provider must
        // first prove, by one complete walk, that its siblings end. Even after
        // that, no provider call can be trusted to finish in time.
        sealed class ScanTimeout : TimeoutException { }
        static Rectangle? ScanRegion(Map a,IntPtr h)
        {
            if(!a.ContainsKey("region")) return null;
            var box=Opt.Box(a,"region",1,nonNegativeOrigin:true);
            var client=Client(h);
            long x=(long)client.X+box.X,y=(long)client.Y+box.Y;
            if(x<int.MinValue || y<int.MinValue || x+box.Width>int.MaxValue || y+box.Height>int.MaxValue)
                throw new ArgumentException("UI region is outside the screen coordinate range.");
            return new Rectangle((int)x,(int)y,box.Width,box.Height);
        }
        static bool ValidBounds(System.Windows.Rect b)
        {
            return !b.IsEmpty && b.Width>0 && b.Height>0 && b.Left>=int.MinValue && b.Top>=int.MinValue &&
                   b.Right<=int.MaxValue && b.Bottom<=int.MaxValue;
        }
        sealed class ScanReader
        {
            const int WideChildren=400,SlowMs=600;
            internal readonly CacheRequest Element=ScanCache(true);
            readonly CacheRequest level=ScanCache(true),whole=ScanCache(true);
            readonly TreeShape shape;
            readonly IntPtr host;
            readonly int scope;
            readonly bool chromium,small;
            readonly Func<long> remaining;
            readonly Stopwatch clock=Stopwatch.StartNew();
            AutomationElement last;
            AutomationElement.AutomationElementInformation info;
            bool password,wide,slow;
            internal bool TooDeep,Incomplete;
            internal readonly Rectangle? Region;
            internal readonly bool Panel;
            internal bool Scoped { get { return Region.HasValue || Panel; } }
            internal bool FoundPanel,Outside,Unlocated;

            internal ScanReader(IntPtr h,int pid,bool page,Func<long> remaining,Rectangle? region=null,bool panel=false)
            {
                Region=region;
                Panel=panel;
                this.remaining=remaining;
                host=h;
                shape=ShapeOf(h,pid,remember:!Scoped);
                wide=shape.Wide;
                slow=shape.Slow;
                scope=page ? 1 : 0;
                level.TreeScope=TreeScope.Element|TreeScope.Children;
                whole.TreeScope=TreeScope.Subtree;
                // The host element of a Chromium window names Win32 instead.
                chromium=WClass(h).StartsWith("Chrome_WidgetWin_",StringComparison.Ordinal);
                small=shape.Nodes[scope]>0 && shape.Nodes[scope]<=ScanNodes;
                ScanTrips=ScanReads=0;
            }

            long Remaining() { return Math.Min(remaining(),Session.BatchRemaining()); }
            internal bool Done() { return Remaining()<=0; }

            // UIA cannot interrupt a COM call. Bound the wait, including queue
            // time, and never let stalled providers fill the thread pool.
            // Workers only return local results. The caller alone updates
            // shape, page and control state, and only before the deadline.
            static readonly SemaphoreSlim slots=new SemaphoreSlim(2,2);
            internal T Read<T>(Func<T> read)
            {
                Session.Check();
                long until=clock.ElapsedMilliseconds+Remaining();
                if(until<=clock.ElapsedMilliseconds || !slots.Wait(0)) throw new ScanTimeout();
                Exception failure=null;
                var token=Session.ScanCancellation;
                var work=Task.Run(delegate {
                    try
                    {
                        token.ThrowIfCancellationRequested();
                        if(clock.ElapsedMilliseconds>=until) throw new ScanTimeout();
                        return read();
                    }
                    catch(Exception e) { failure=e; return default(T); }
                    finally { slots.Release(); }
                });
                int left=(int)Math.Max(0,until-clock.ElapsedMilliseconds);
                if(!work.Wait(left,token) || Done()) throw new ScanTimeout();
                Session.Check();
                if(failure!=null) throw failure;
                return work.Result;
            }

            // The flags of one element. A provider reports no bounds at all for an
            // element without an area, which web pages hold by the thousand. Each
            // flag of the live fallback then took a call of its own, eight or nine
            // for one element. Read them again together, or not at all when the
            // bounds cannot matter.
            internal AutomationElement.AutomationElementInformation Info(AutomationElement el)
            {
                if(el==last) return info;
                last=el;
                info=Snapshot(el);
                if(Region.HasValue)
                {
                    var b=info.BoundingRectangle;
                    var r=Region.Value;
                    Unlocated=!ValidBounds(b);
                    Outside=!Unlocated && (b.Right<=r.Left || b.Bottom<=r.Top || b.Left>=r.Right || b.Top>=r.Bottom);
                }
                return info;
            }
            AutomationElement.AutomationElementInformation Snapshot(AutomationElement el)
            {
                object flag=CachedPassword(el);
                password=!Equals(flag,false) && flag!=AutomationElement.NotSupported;
                if(password)
                {
                    if(!Equals(flag,true))
                    {
                        Incomplete=true;
                        if(!(CachedProperty(el,AutomationElement.ControlTypeProperty) is ControlType)) throw new ElementNotAvailableException();
                    }
                    return el.Cached;
                }
                try
                {
                    IntPtr hwnd=IntPtr.Zero;
                    int child;
                    bool native=false,structural=false;
                    if(flag==AutomationElement.NotSupported)
                    {
                        if(!(CachedProperty(el,AutomationElement.ControlTypeProperty) is ControlType))
                        {
                            Protect();
                            throw new ElementNotAvailableException();
                        }
                        if(NativeStructure(el,host,out hwnd,out child))
                        {
                            native=Read(()=>NativeUnprotected(hwnd,child));
                            if(!native) { password=Incomplete=true; return el.Cached; }
                        }
                        else structural=StructuralRole(el);
                    }
                    bool missing=!native && !structural && flag==AutomationElement.NotSupported,bounds=false;
                    foreach(var property in ScanProperties)
                    {
                        if(property==AutomationElement.IsPasswordProperty) continue;
                        if(el.GetCachedPropertyValue(property,true)!=AutomationElement.NotSupported) continue;
                        if(property==AutomationElement.IsOffscreenProperty &&
                           ((native && (hwnd==host || HostedContent(host,hwnd)) && el.Cached.NativeWindowHandle==hwnd.ToInt32()) || (structural && Nameless(el.Cached)))) continue;
                        if(property==AutomationElement.BoundingRectangleProperty) bounds=true;
                        else missing=true;
                    }
                    if(!missing && (!bounds || el.Cached.IsOffscreen || Nameless(el.Cached))) return el.Cached;
                    ScanReads++;
                    var live=Read(()=>el.GetUpdatedCache(Element));
                    flag=CachedPassword(live);
                    // Never excuse a lost flag, a failed refresh or a new field role.
                    if(structural && flag==AutomationElement.NotSupported && StructuralRole(live)) return live.Cached;
                    password=!Equals(flag,false);
                    if(!(flag is bool)) Incomplete=true;
                    // A newer role, such as the app bars of Explorer, has no name here. The element is still there
                    // when it answers for itself: it gets no row, but its children do.
                    if(!password && !(CachedProperty(live,AutomationElement.ControlTypeProperty) is ControlType) &&
                       (!(flag is bool) || !(CachedProperty(live,AutomationElement.RuntimeIdProperty) is int[]) ||
                        CachedProperty(live,AutomationElement.FrameworkIdProperty)==AutomationElement.NotSupported))
                        throw new ElementNotAvailableException();
                    return live.Cached;
                }
                catch(ElementNotAvailableException) { throw; }
                catch(InvalidOperationException) { throw new ElementNotAvailableException(); }
                catch(COMException) { }
                password=Incomplete=true;
                return el.Cached;
            }

            // Listing and descending must use the same password decision.
            internal bool Password(AutomationElement el)
            {
                if(el!=last) Info(el);
                return password;
            }

            internal bool Descend(AutomationElement el)
            {
                // Virtualized roots can have no geometry and visible children.
                return !Password(el) && !Outside;
            }

            internal AutomationElement ScopedRoot(AutomationElement root)
            {
                if(Foreground()!=host) return root;
                if(Password(root)) { passwordMet=true; return root; }
                try
                {
                    // Verify ancestry before using a candidate. Focus belongs
                    // to the desktop and can change while the cache is read.
                    var path=Read(delegate {
                        var chain=new List<AutomationElement>();
                        var tree=TreeWalker.ControlViewWalker;
                        AutomationElement node;
                        using(Element.Activate()) node=AutomationElement.FocusedElement;
                        // A region can prune the focused field's entire branch.
                        // Only climb for a potential password or to locate a panel.
                        if(!Panel && node!=null && Equals(CachedPassword(node),false)) return null;
                        while(node!=null && node!=root && chain.Count<64)
                        {
                            Session.Check();
                            if(Done()) throw new ScanTimeout();
                            chain.Add(node);
                            node=tree.GetParent(node,Element);
                        }
                        return node==root ? chain : null;
                    });
                    if(path==null || Foreground()!=host) return root;
                    var panel=root;
                    // Check protection from the window down. Never start a
                    // walk inside a protected or unverified ancestor.
                    for(int i=path.Count-1;i>=0;i--)
                    {
                        var node=path[i];
                        if(Password(node)) { passwordMet=true; break; }
                        if(!Panel) continue;
                        var cur=Info(node);
                        var type=cur.ControlType;
                        var b=cur.BoundingRectangle;
                        if(!cur.IsOffscreen && ValidBounds(b) && b.Width>=120 && b.Height>=80 &&
                           (type==ControlType.Pane || type==ControlType.Group || type==ControlType.ToolBar ||
                            type==ControlType.Window || Equals(CachedProperty(node,AutomationElement.IsDialogProperty),true)))
                            panel=node;
                    }
                    FoundPanel=panel!=root;
                    return panel;
                }
                catch(OperationCanceledException) { throw; }
                catch(ScanTimeout) { throw; }
                catch(ElementNotAvailableException) { return root; }
                catch(InvalidOperationException) { return root; }
                catch(COMException) { return root; }
            }

            internal void Protect() { password=Incomplete=passwordMet=true; }

            // While a modern Windows app shows a popup, Windows reports the content of the window twice, once below
            // the popup. The same ID with the same role, name and place is the same element.
            readonly HashSet<string> met=new HashSet<string>();
            internal bool Repeated(AutomationElement el)
            {
                if((CachedProperty(el,AutomationElement.FrameworkIdProperty) as string)!="XAML") return false;
                var runtime=CachedProperty(el,AutomationElement.RuntimeIdProperty) as int[];
                var name=CachedProperty(el,AutomationElement.NameProperty) as string;
                object bounds=CachedProperty(el,AutomationElement.BoundingRectangleProperty);
                var type=CachedProperty(el,AutomationElement.ControlTypeProperty) as ControlType;
                if(runtime==null || runtime.Length<2 || runtime.Length>64 || type==null || string.IsNullOrEmpty(name) ||
                   !(bounds is System.Windows.Rect) || !ValidBounds((System.Windows.Rect)bounds)) return false;
                return !met.Add(String.Join(".",runtime)+"|"+type.Id+"|"+bounds+"|"+name);
            }

            // Call only after a walk that met every node.
            internal void Learn(int nodes)
            {
                shape.Nodes[scope]=nodes;
                shape.Wide=wide;
                shape.Slow=slow;
            }
            internal void Forget() { shape.Nodes[scope]=0; }

            internal IEnumerable<ScanNode> Children(ScanNode parent)
            {
                int known=parent.Known-1;
                AutomationElementCollection batch=known>=0 ? parent.Element.CachedChildren : null;
                if(batch==null && Done()) yield break;
                if(parent.Depth>=ScanDepth && (batch==null || batch.Count!=0)) { TooDeep=true; yield break; }
                var type=CachedProperty(parent.Element,AutomationElement.ControlTypeProperty) as ControlType;
                string framework=CachedProperty(parent.Element,AutomationElement.FrameworkIdProperty) as string;
                bool web=framework=="Chrome" || (chromium && parent.Depth==0);
                var next=new ScanNode {Depth=parent.Depth+1,InList=!web && (parent.InList || ItemContainers.Contains(type))};
                if(batch==null) batch=Fetch(parent,type,framework,web,out known);
                if(batch!=null)
                {
                    next.Known=known;
                    foreach(AutomationElement child in batch) { next.Element=child; yield return next; }
                    yield break;
                }
                if(Done()) yield break;
                var tree=TreeWalker.ControlViewWalker;
                ScanTrips++;
                for(next.Element=Read(()=>tree.GetFirstChild(parent.Element,Element));next.Element!=null;
                    next.Element=Read(()=>tree.GetNextSibling(next.Element,Element)))
                {
                    yield return next;
                    ScanTrips++;
                }
            }

            // Null means that this parent must be read one sibling at a time.
            AutomationElementCollection Fetch(ScanNode parent,ControlType type,string framework,bool web,out int known)
            {
                known=0;
                if(!web && (parent.InList || shape.Nodes[scope]==0 ||
                   !(NativeGroups.Contains(type) || (type==ControlType.Custom && framework=="Qt")))) return null;
                var el=parent.Element;
                // A Qt top-level window can also be fetched in one call once
                // a complete walk has established its size. Never promote an
                // arbitrary native parent or a list to a subtree request.
                bool qtWindow=framework=="Qt" && type==ControlType.Window;
                // With geometry filtering, fetch one level at a time so even
                // a previously learned tree stops at an excluded container.
                bool subtree=!Region.HasValue && !slow && ((small && parent.Depth==0 && (web || qtWindow)) ||
                    (web && shape.Nodes[scope]>0 && CompactTypes.Contains(type)));
                long start=clock.ElapsedMilliseconds;
                try
                {
                    ScanTrips++;
                    AutomationElementCollection found;
                    if(subtree)
                    {
                        found=Read(()=>el.GetUpdatedCache(whole).CachedChildren);
                        known=int.MaxValue;
                        slow=clock.ElapsedMilliseconds-start>=SlowMs;
                    }
                    else if(!Region.HasValue && web && !wide && !ItemContainers.Contains(type) && type!=ControlType.Edit)
                    {
                        // The children and theirs, so that no leaf needs a call.
                        found=Read(delegate {
                            using(level.Activate()) return el.FindAll(TreeScope.Children,Automation.ControlViewCondition);
                        });
                        known=1;
                        if(found.Count>WideChildren || clock.ElapsedMilliseconds-start>=SlowMs) wide=true;
                    }
                    else found=Read(()=>el.GetUpdatedCache(level).CachedChildren);
                    return found;
                }
                catch(OperationCanceledException) { throw; }
                catch(ScanTimeout) { throw; }
                catch(Exception)
                {
                    // Some providers fail a batch over a single child. Walk this
                    // parent as before, which also reports one that is gone.
                    if(subtree) slow=true;
                    known=0;
                    return null;
                }
            }
        }

        static bool Nameless(AutomationElement.AutomationElementInformation cur)
        {
            return string.IsNullOrEmpty(cur.Name) && WrapperTypes.Contains(cur.ControlType);
        }

        // An offscreen wrapper without a name or an area. Its content can still
        // hold offscreen controls or a password field, so it is walked last and
        // never skipped.
        static bool Hollow(AutomationElement el)
        {
            if(!Equals(CachedProperty(el,AutomationElement.IsOffscreenProperty),true) ||
               !WrapperTypes.Contains(CachedProperty(el,AutomationElement.ControlTypeProperty) as ControlType) ||
               !string.IsNullOrEmpty(CachedProperty(el,AutomationElement.NameProperty) as string)) return false;
            object bounds=CachedProperty(el,AutomationElement.BoundingRectangleProperty);
            if(!(bounds is System.Windows.Rect)) return bounds==AutomationElement.NotSupported; // empty, or never fetched
            var b=(System.Windows.Rect)bounds;
            return b.IsEmpty || b.Width<=0 || b.Height<=0;
        }

        // Stream the selected subtree in document order for text reads.
        // Default scans stream siblings breadth-first to fill wide lists
        // before probing each row for children.
        static IEnumerable<AutomationElement> ScanElements(IntPtr h,int pid,ScanReader reader,
                                                           List<AutomationElement> path,NativeShell shell,bool page,bool includeText)
        {
            AutomationElement root=page && shell==null ? CachedPage(h,pid,reader.Element,reader) : null;
            if(shell!=null)
            {
                path=null;
                for(int i=0;i<shell.Nodes.Length-1;i++)
                {
                    yield return shell.Nodes[i];
                    if(reader.Password(shell.Nodes[i])) yield break;
                }
                root=shell.Nodes[shell.Nodes.Length-1];
            }
            else if(root==null)
            {
                root=reader.Read(delegate { using(reader.Element.Activate()) return AutomationElement.FromHandle(h); });
                if(page && !reader.Password(root) && root.Cached.ControlType!=ControlType.Document)
                    root=PageDocument(root,h,pid,reader) ?? root;
            }
            if(reader.Scoped) root=reader.ScopedRoot(root);
            yield return root;
            if(!reader.Descend(root)) yield break;
            var top=new ScanNode {Element=root};
            if(includeText)
            {
                // Visit each card's descendants before its next sibling. Keep
                // only the current branch and never step outside the scan root.
                var branch=new Stack<IEnumerator<ScanNode>>();
                branch.Push(reader.Children(top).GetEnumerator());
                while(branch.Count!=0 && !reader.Done())
                {
                    Session.Check();
                    var siblings=branch.Peek();
                    if(!siblings.MoveNext()) { branch.Pop(); continue; }
                    var node=siblings.Current;
                    if(reader.Repeated(node.Element)) continue;
                    yield return node.Element;
                    if(reader.Done()) yield break;
                    if(reader.Descend(node.Element)) branch.Push(reader.Children(node).GetEnumerator());
                }
                yield break;
            }
            Queue<ScanNode> parents=new Queue<ScanNode>(),hollow=new Queue<ScanNode>();
            parents.Enqueue(top);
            while(parents.Count+hollow.Count!=0 && !reader.Done())
            {
                Session.Check();
                var parent=(parents.Count!=0 ? parents : hollow).Dequeue();
                if(path!=null)
                {
                    var kind=parent.Element.Cached.ControlType;
                    if(path.Count<4 && (kind==ControlType.Window || kind==ControlType.Pane)) path.Add(parent.Element);
                    else path=null;
                }
                bool first=true;
                foreach(var child in reader.Children(parent))
                {
                    if(!first) path=null;
                    first=false;
                    if(reader.Repeated(child.Element)) continue;
                    yield return child.Element;
                    if(reader.Done()) yield break;
                    if(reader.Descend(child.Element)) (Hollow(child.Element) ? hollow : parents).Enqueue(child);
                    Session.Check();
                }
            }
        }

        static readonly HashSet<ControlType> ScrollTargets=new HashSet<ControlType> {
            ControlType.Button,ControlType.Edit,ControlType.ComboBox,ControlType.CheckBox,
            ControlType.RadioButton,ControlType.Hyperlink,ControlType.TabItem,ControlType.MenuItem,
            ControlType.ListItem,ControlType.DataItem,ControlType.Slider,ControlType.Spinner,ControlType.TreeItem
        };

        static Map WalkUI(Map a,IntPtr h,int pid,Func<long> remaining,List<object> related,
                          HashSet<string> exactNames,ref bool bare,List<AutomationElement> path,NativeShell shell,
                          bool page,bool publicValues,bool includeText)
        {
            bool exact = Opt.Str(a,"op")=="until" || (a.ContainsKey("exact") && (bool)a["exact"]);
            int limit = Opt.Num(a,"limit",1,Opt.Str(a,"op")=="until" ? 200 : 500,60);
            string match = Opt.Str(a,"title","");
            bool values = a.ContainsKey("taskValues") && a["taskValues"] is bool && (bool)a["taskValues"];
            // Fetch the properties every row needs with each navigation call.
            // Electron apps with the screen reader flag expose 1,000+ nodes, and
            // a cached walk reads them about three times faster than Current.
            var reader = new ScanReader(h,pid,page,remaining,ScanRegion(a,h),Opt.Str(a,"scope","window")=="panel");
            // Stable IDs use cached runtime IDs. Only hybrid scans expose them.
            bool identities = values && a.ContainsKey("hybridIds");

            // Only public observations can offer scroll targets. Private lookups
            // and "until" require visible controls with actionable coordinates.
            bool collectOffscreen=publicValues && !values && related==null && exactNames==null && Opt.Str(a,"op")!="until";
            includeText=includeText && collectOffscreen;
            int scrollLimit=!collectOffscreen ? 0 : includeText ? 220 : 120;
            var deferred=collectOffscreen && !includeText ? new List<object>() : null;
            var results = new List<object>(limit);
            int seen=0,wrappers=0,visibleCount=0,offscreenCount=0;
            bool visibleCut=false,offscreenCut=false,changed=false,ended=false,timedOut=false;
            passwordMet=false;
            try
            {
                foreach(var el in ScanElements(h,pid,reader,path,shell,page,includeText))
                {
                    Session.Check();
                    if(reader.Done()) break;
                    if(visibleCount==limit && offscreenCount==scrollLimit) { ended=true; break; }
                    var cur = reader.Info(el);
                    bool password=reader.Password(el);
                    if(password && (!reader.Outside || cur.HasKeyboardFocus)) passwordMet=true;
                    // Probe one more node so an exact fit is still complete.
                    if(!password && Nameless(cur) ?
                       wrappers++>=ScanWrappers : seen++>=ScanNodes) { ended=true; break; }
                    if(password || reader.Outside || reader.Unlocated) continue;
                    if(bare)
                    {
                        var kind=cur.ControlType;
                        bare=page ? kind!=ControlType.Document : (kind==ControlType.Window || kind==ControlType.Pane);
                    }
                    if(cur.ControlType==null) continue;
                    var name = cur.Name ?? "";
                    // Only private objective scans request these read-only
                    // labels. They never enter the actionable controls map.
                    if(related!=null && related.Count<4 && name.Length>match.Length &&
                        name.Length<=96 && name.IndexOf(match,StringComparison.OrdinalIgnoreCase)>=0)
                        RelatedLabel(related,cur,name,match);
                    if (exactNames!=null ? exactNames.Contains(name) : exact ? name.Equals(match,StringComparison.OrdinalIgnoreCase) :
                         name.IndexOf(match,StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        var type = cur.ControlType;
                        if(cur.IsOffscreen)
                        {
                            bool text=includeText && type==ControlType.Text;
                            if(!collectOffscreen || (text ? name.Length>240 : !ScrollTargets.Contains(type)) ||
                               string.IsNullOrWhiteSpace(name)) continue;
                            bool enabled=cur.IsEnabled;
                            if(!text && !enabled) continue;
                            if(offscreenCount==scrollLimit) { offscreenCut=true; continue; }
                            int scrollId=ScanId(h,pid,el);
                            var scrollRow=new Map {
                                {"control",scrollId},{"type",type.ProgrammaticName.Substring("ControlType.".Length)},
                                {"name",text ? name.Trim() : name.Substring(0,Math.Min(180,name.Length))},
                                {"enabled",enabled},{"offscreen",true}
                            };
                            AddSemantics(el,type,scrollRow);
                            if(!enabled) scrollRow["disabled"]=true;
                            if(!text && name.Length>180) scrollRow["truncated"]=true;
                            controls.Add(scrollId,new Observed {Element=el,Name=name,Type=type,Window=h,Pid=pid});
                            (deferred ?? results).Add(scrollRow);
                            offscreenCount++;
                            continue;
                        }
                        if(visibleCount==limit) { visibleCut=true; continue; }
                        var b = cur.BoundingRectangle;
                        if (ValidBounds(b) &&
                            (name.Length > 0 || type == ControlType.Edit || type == ControlType.Document ||
                             (publicValues && (type==ControlType.ComboBox || type==ControlType.Button)) ||
                             (values && a.ContainsKey("lookup") && (type==ControlType.Button || type==ControlType.Hyperlink))))
                        {
                            var item = new Observed {Element=el,Name=name,Type=type,Window=h,Pid=pid};
                            int id = ScanId(h,pid,el);
                            var row = (Map)Describe(id,item,cur,b,reader);
                            if(values && (type==ControlType.Edit || type==ControlType.ComboBox))
                            {
                                if(shell!=null)
                                {
                                    shell.Join();
                                    if(!shell.Valid) throw new ElementNotAvailableException();
                                }
                                if(!reader.Read(delegate { ReadValue(el,type,row); return TaskValueAllowed(el); }))
                                { reader.Protect(); continue; }
                            }
                            if(publicValues && !AddFieldValue(item,row,reader)) { reader.Protect(); continue; }
                            if(identities && type==ControlType.Edit)
                            {
                                var runtime=el.GetCachedPropertyValue(AutomationElement.RuntimeIdProperty,true) as int[];
                                if(runtime!=null && runtime.Length>=2 && runtime.Length<=32)
                                    row["runtime"]=String.Join(".",runtime);
                            }
                            results.Add(row);
                            visibleCount++;
                            controls.Add(id,item);
                        }
                    }
                }
            }
            // A disappearing subtree can hide a second match. Never treat
            // provider failure as a unique result or swallow cancellation.
            catch(OperationCanceledException) { throw; }
            catch(ScanTimeout) { timedOut=true; }
            catch(Exception)
            {
                changed=true;
                if(page) pageRoots.Remove(h);
            }
            if(deferred!=null) results.AddRange(deferred);
            if(shell!=null) shell.Join();
            timedOut=timedOut || changed || reader.Done() || (shell!=null && !shell.Valid);
            if(ended || reader.TooDeep)
            {
                visibleCut=true;
                offscreenCut=collectOffscreen;
            }
            bool partial=reader.Scoped || timedOut || visibleCut || offscreenCut || reader.Incomplete;
            if(!reader.Scoped)
            {
                if(!partial && !bare) reader.Learn(seen+wrappers);
                else reader.Forget();
            }
            var result=new Map {{"window",h.ToInt64()},{"controls",results},{"partial",partial},
                {"timedOut",timedOut},{"visibleCut",visibleCut},{"offscreenCut",offscreenCut}};
            if(changed) result["changed"]=true;
            if(reader.Panel) result["scope"]=reader.FoundPanel ? "panel" : "window";
            if(passwordMet) result["hasPassword"]=true;
            return result;
        }
    }
}
