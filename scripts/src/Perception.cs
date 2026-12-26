using System;
using System.Diagnostics;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Threading;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace Slop
{
    // The observer has no input path and shares neither Capture's frame ID nor its mark.
    // Only one tile grid is kept between samples. The timer never queues a second capture.
    internal sealed class Perception
    {
        static Perception current;
        static int serial;
        readonly object gate = new object();
        readonly Stopwatch clock = Stopwatch.StartNew();
        readonly IntPtr host;
        readonly int pid, interval, minimumInterval;
        readonly Rectangle window, client, area;
        Timer timer;
        Changes grid;
        int version, epoch;
        long samples, last, since;
        string state = "watching";
        IntPtr popup;
        Rectangle change;

        Perception(Map a)
        {
            host = Desktop.Window(a);
            pid = Desktop.ProcessOf(host);
            window = Desktop.Bounds(host);
            client = Desktop.Client(host);
            bool crop = a.ContainsKey("x") || a.ContainsKey("y") || a.ContainsKey("w") || a.ContainsKey("h");
            area = crop ? new Rectangle(Opt.Num(a,"x"),Opt.Num(a,"y"),
                Opt.Num(a,"w",1,16384),Opt.Num(a,"h",1,16384)) : client;
            long pixels = (long)area.Width * area.Height;
            if (area.Width <= 0 || area.Height <= 0 || pixels > 10000000 ||
                !client.Contains(area) || !Desktop.OnDisplays(area))
                throw new Exception("Observe a visible client region of at most 10 million pixels.");
            minimumInterval = Math.Max(40,(int)((pixels+49999)/50000));
            interval = Math.Max(Opt.Num(a,"interval",40,500,100),minimumInterval);
        }

        public static object Run(Map a)
        {
            string mode = Opt.Str(a,"mode");
            if (mode == "stop") Stop();
            if (mode == "start")
            {
                Stop();
                var next = new Perception(a);
                lock (next.gate)
                {
                    next.Sample();
                    next.RequireWatching();
                    next.timer = new Timer(next.Tick,null,next.interval,Timeout.Infinite);
                    Interlocked.Exchange(ref current,next);
                    return next.Status();
                }
            }
            var observer = Interlocked.CompareExchange(ref current,null,null);
            if (observer == null)
            {
                if (mode == "stop" || (mode == "status" && !a.ContainsKey("window")))
                    return new {active=false,state="stopped"};
                throw new Exception("Start an observer on a foreground window first.");
            }
            lock (observer.gate)
            {
                if (a.ContainsKey("window") && Opt.Num(a,"window",1,int.MaxValue) != observer.host.ToInt64())
                    throw new Exception("The observer belongs to another window.");
                switch (mode)
                {
                    case "status":
                        // Refresh focus/ownership without waiting for another bitmap.
                        if (observer.timer != null && observer.Ready() && observer.grid == null) observer.Sample();
                        break;
                    case "check":
                        int expected = Opt.Num(a,"version",1,int.MaxValue);
                        observer.Sample();
                        observer.RequireWatching();
                        if (expected != observer.version)
                            throw new Exception("Observed view changed. Inspect before continuing.");
                        break;
                    case "wait": observer.Wait(a); break;
                    default: throw new ArgumentException("Expected observe mode start, status, check, wait or stop.");
                }
                return observer.Status();
            }
        }

        public static void Stop()
        {
            var observer = Interlocked.Exchange(ref current,null);
            if (observer != null) lock (observer.gate) observer.Interrupt("stopped",IntPtr.Zero);
        }

        void Interrupt(string reason, IntPtr dialog)
        {
            if (state != reason || popup != dialog)
            {
                grid = null;
                change = Rectangle.Empty;
                state = reason;
                popup = dialog;
                version = Interlocked.Increment(ref serial);
                Monitor.PulseAll(gate);
            }
            if (reason != "popup" && timer != null)
            {
                timer.Dispose();
                timer = null;
            }
        }

        void Tick(object unused)
        {
            lock (gate)
            {
                if (timer == null) return;
                try
                {
                    // A foreground check may have just captured while this callback
                    // was queued. Keep its fresh sample instead of copying twice.
                    long age = clock.ElapsedMilliseconds - last;
                    if (state == "watching" && age < interval)
                    {
                        timer.Change(interval-(int)age,Timeout.Infinite);
                        return;
                    }
                    Sample();
                    if (timer != null) timer.Change(interval,Timeout.Infinite);
                }
                catch (Exception) { Interrupt("invalid",IntPtr.Zero); }
            }
        }

        bool Ready()
        {
            Session.CheckDesktop();
            try
            {
                if (Desktop.ProcessOf(host) != pid || Desktop.Bounds(host) != window || Desktop.Client(host) != client)
                {
                    Interrupt("invalid",IntPtr.Zero);
                    return false;
                }
                IntPtr other = Desktop.Foreground();
                if (other == host) other = Desktop.ActivePopup(host);
                else if (other == IntPtr.Zero)
                {
                    Interrupt("focus",IntPtr.Zero);
                    return false;
                }
                if (other == IntPtr.Zero) other = Desktop.CoveringWindow(host,area,true);
                if (other != IntPtr.Zero || !Desktop.IsWindowEnabled(host))
                {
                    if (other != IntPtr.Zero && Desktop.ProcessOf(other) != pid)
                        Interrupt("focus",IntPtr.Zero);
                    else Interrupt("popup",other);
                    return false;
                }
                return true;
            }
            catch (Exception) { Interrupt("invalid",IntPtr.Zero); return false; }
        }

        void Sample()
        {
            if (state != "watching" && state != "popup") return;
            if (!Ready()) return;
            Changes next;
            try { next = Desktop.ReadTiles(area); }
            catch (Exception) { Interrupt("invalid",IntPtr.Zero); throw; }
            if (!Ready()) return;
            long now = clock.ElapsedMilliseconds;
            Rectangle diff = grid == null ? Rectangle.Empty : grid.Diff(next);
            if (grid == null || !diff.IsEmpty)
            {
                version = Interlocked.Increment(ref serial);
                if (grid == null) epoch = version;
                if (!diff.IsEmpty) diff.Offset(area.Location);
                change = diff;
                since = now;
            }
            state = "watching";
            popup = IntPtr.Zero;
            grid = next;
            samples++;
            last = now;
            Monitor.PulseAll(gate);
        }

        void RequireWatching()
        {
            if (state != "watching" || grid == null)
                throw new Exception("Observation interrupted (" + state + "). Inspect the foreground window.");
        }

        void Wait(Map a)
        {
            int after = Opt.Num(a,"after",1,int.MaxValue,0);
            int settle = Opt.Num(a,"settle",0,750,100);
            int ms = Opt.Num(a,"ms",50,5000,2000);
            if (settle >= ms) throw new ArgumentException("Settle must be shorter than the observation deadline.");
            long deadline = clock.ElapsedMilliseconds + ms;
            // Count quiet already measured during the model turn, then confirm the live view.
            Sample();
            RequireWatching();
            int start = epoch;
            if (after != 0 && (after < epoch || after > version))
                throw new Exception("Version is outside this uninterrupted observation. Inspect the latest view.");
            while (true)
            {
                Session.CheckDesktop();
                RequireWatching();
                if (epoch != start) throw new Exception("Observation interrupted during wait.");
                long now = clock.ElapsedMilliseconds;
                int remaining = (int)(deadline - now);
                if (remaining <= 0) throw new TimeoutException("Observed change or quiet interval not reached.");
                if (version > after && last - since >= settle) return;
                // During an explicit wait, check a slow background stream sooner
                // while respecting the pixel budget. Once changed, confirm quiet
                // at its actual deadline, crediting time measured while planning.
                long due = version > after ? since + settle : last + minimumInterval;
                if (due <= now) { Sample(); continue; }
                // Session cancellation does not pulse this monitor. Check it
                // independently of sampling without capturing on every wakeup.
                Monitor.Wait(gate, Math.Min(25,Math.Min(remaining,(int)(due-now))));
            }
        }

        object Status()
        {
            return new {active=timer != null,window=host.ToInt64(),pid,state,version,samples,interval,
                ageMs=clock.ElapsedMilliseconds-last,quietMs=grid == null ? 0 : last-since,
                bounds=Desktop.Box(area),change=change.IsEmpty ? null : Desktop.Box(change),
                popup=popup == IntPtr.Zero ? null : new {window=popup.ToInt64(),pid}};
        }
    }

    internal static partial class Desktop
    {
        internal static bool OnDisplays(Rectangle area)
        {
            long visible = 0;
            foreach (var screen in System.Windows.Forms.Screen.AllScreens)
            {
                var part = Rectangle.Intersect(area,screen.Bounds);
                visible += (long)part.Width * part.Height;
            }
            return visible == (long)area.Width * area.Height;
        }

        [System.Runtime.InteropServices.DllImport("user32.dll",EntryPoint="GetWindowLongW")]
        static extern uint ExtendedStyle(IntPtr h,int index);

        // A layered window with LWA_ALPHA == 0 draws zero pixels on screen and
        // cannot visually obscure anything underneath it.
        static bool ZeroAlphaOverlay(IntPtr h)
        {
            const uint layered=0x80000;
            if((ExtendedStyle(h,-20)&layered)==0) return false;
            uint key,flags;
            byte alpha;
            return GetLayeredWindowAttributes(h,out key,out alpha,out flags) && (flags&2)!=0 && alpha==0;
        }

        // Windows draws the shadow of a menu in a click-through window of its own.
        static bool Shadow(IntPtr h)
        {
            const uint flags=0x80000 | 0x20; // LAYERED, TRANSPARENT
            return (ExtendedStyle(h,-20)&flags)==flags && WClass(h)=="SysShadow";
        }
        static bool Taskbar(IntPtr h)
        {
            string cls=WClass(h);
            return cls=="Shell_TrayWnd" || cls=="Shell_SecondaryTrayWnd";
        }

        // Some performance overlays keep a click-through tool window covering an
        // entire monitor even with their HUD off. Such windows can still draw
        // pixels, so exclude them only for passive sampling, visible screenshots
        // and non-commit visual lookups.
        static bool DisplayOverlay(IntPtr h,Rect r)
        {
            const uint flags=0x80000 | 0x20 | 0x80; // LAYERED, TRANSPARENT, TOOLWINDOW
            if ((ExtendedStyle(h,-20)&flags)!=flags) return false;
            var screen=System.Windows.Forms.Screen.FromHandle(h).Bounds;
            return Math.Abs(r.left-screen.Left)<=2 && Math.Abs(r.top-screen.Top)<=2 &&
                   Math.Abs(r.right-screen.Right)<=2 && Math.Abs(r.bottom-screen.Bottom)<=2;
        }

        // Non-secret metadata for an obstructing window so operators can tell a
        // dialog, overlay, shell taskbar or other app apart without guessing.
        internal static string DescribeCoveringWindow(IntPtr h)
        {
            string id=h.ToInt64().ToString();
            try
            {
                var parts=new System.Collections.Generic.List<string>(5);
                int pid;
                if(GetWindowThreadProcessId(h,out pid)!=0 && pid>0)
                {
                    try { using(var p=Process.GetProcessById(pid)) if(!string.IsNullOrEmpty(p.ProcessName)) parts.Add("app=\""+p.ProcessName+"\""); }
                    catch { }
                }
                string cls=WClass(h);
                if(!string.IsNullOrEmpty(cls)) parts.Add("class=\""+cls+"\"");
                Rect r;
                if(GetWindowRect(h,out r)) parts.Add("bounds="+r.left+","+r.top+","+(r.right-r.left)+","+(r.bottom-r.top));
                uint ex=ExtendedStyle(h,-20);
                if((ex&0x8)!=0) parts.Add("topmost");
                if((ex&0x20)!=0) parts.Add("clickThrough");
                return parts.Count>0 ? id+" ("+string.Join(", ",parts)+")" : id;
            }
            catch { return id; }
        }

        // Foreground alone does not exclude topmost windows or non-activating menus.
        // Visible() excludes this session's own indicator windows.
        internal static IntPtr CoveringWindow(IntPtr host, Rectangle area, bool passive=false,List<PopupLayer> layers=null)
        {
            IntPtr found = IntPtr.Zero;
            EnumWindows(delegate(IntPtr h,IntPtr unused) {
                Rect r;
                if (h != host && (!IsWindowVisible(h) || IsIconic(h) || !GetWindowRect(h,out r) ||
                    !area.IntersectsWith(Rectangle.FromLTRB(r.left,r.top,r.right,r.bottom)) || !Visible(h) ||
                    ZeroAlphaOverlay(h) || Shadow(h) || (passive && DisplayOverlay(h,r))))
                    return true;
                // A maximized app that draws its own frame reaches a few pixels under the taskbar. That
                // strip is part of the view, and CheckPoint still refuses a click there.
                if(h!=host && Taskbar(h) && GetWindowRect(h,out r))
                {
                    var strip=Rectangle.Intersect(area,Rectangle.FromLTRB(r.left,r.top,r.right,r.bottom));
                    if((long)strip.Width*strip.Height*20<(long)area.Width*area.Height) return true;
                }
                if(h!=host && layers!=null && Transient(host,h))
                {
                    layers.Add(new PopupLayer {Handle=h,Bounds=Bounds(h)});
                    return true;
                }
                found = h;
                return false;
            },IntPtr.Zero);
            if (found == IntPtr.Zero) throw new Exception("The observed window is unavailable.");
            return found == host ? IntPtr.Zero : found;
        }

        internal static Changes ReadTiles(Rectangle area)
        {
            using (var image = new Bitmap(area.Width,area.Height,PixelFormat.Format24bppRgb))
            {
                using (var g = Graphics.FromImage(image))
                    g.CopyFromScreen(area.Location,Point.Empty,area.Size,CopyPixelOperation.SourceCopy);
                return new Changes(image);
            }
        }
    }
}
