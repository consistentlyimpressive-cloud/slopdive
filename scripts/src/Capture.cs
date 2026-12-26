using System;
using System.Drawing;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Threading;
using System.Windows.Forms;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace Slop
{
    // The STA owns the payload once started. Timeout closes the write gate
    // even if a guard, WinForms or the clipboard owner has blocked the STA.
    internal static class ClipboardWriter
    {
        internal static void Write(Func<object> prepare, Action guard, Action verify, Action onDispatch,
                                   IDisposable owned = null)
        {
            const int idle=0, writing=1, closed=2;
            int state=idle, attempted=0;
            long deadline=Session.UiTime+Math.Min(1500L,Session.BatchRemaining());
            Exception failure=null;
            Thread worker;
            try
            {
                worker=new Thread(delegate()
                {
                    try
                    {
                        using(owned)
                        {
                            object data=prepare();
                            for(int retry=0;;retry++)
                            {
                                if(Volatile.Read(ref state)==closed) return;
                                if(guard!=null) guard();
                                Session.CheckDesktop();
                                if(Interlocked.CompareExchange(ref state,writing,idle)!=idle) return;
                                try
                                {
                                    if(Volatile.Read(ref state)==closed) return;
                                    Session.Check();
                                    Session.CheckDisplay();
                                    if(Session.UiTime>=deadline) throw new TimeoutException("Clipboard copy timed out.");
                                    Volatile.Write(ref attempted,1);
                                    Clipboard.SetDataObject(data,true,0,0);
                                    break;
                                }
                                catch(ExternalException)
                                {
                                    if(retry>=3) throw;
                                }
                                finally { Interlocked.CompareExchange(ref state,idle,writing); }
                                if(Volatile.Read(ref state)==closed) return;
                                Session.Pause(25);
                            }
                            if(verify!=null) verify();
                        }
                    }
                    catch(Exception ex) { failure=ex; }
                }) { IsBackground=true, Name="Slop clipboard" };
                worker.SetApartmentState(ApartmentState.STA);
                worker.Start();
            }
            catch { if(owned!=null) owned.Dispose(); throw; }
            try
            {
                while(true)
                {
                    long remaining=deadline-Session.UiTime;
                    if(remaining<=0) throw new TimeoutException("Clipboard copy timed out. Inspect before retrying.");
                    if(worker.Join((int)Math.Min(25L,remaining))) break;
                    Session.Check();
                }
                if(failure!=null) throw failure;
            }
            finally
            {
                bool inFlight=Interlocked.Exchange(ref state,closed)==writing;
                if(inFlight) Session.Stop("clipboard_write_uncertain");
                if((inFlight || Volatile.Read(ref attempted)!=0) && onDispatch!=null) onDispatch();
            }
        }
    }

    internal static partial class Capture
    {
        [DllImport("dwmapi.dll")] static extern int DwmFlush();
        static int frame;
        static Rectangle source;
        static Size pixels;
        static IntPtr owner;
        static Rectangle ownerBounds;
        static int ownerPid;
        // Only the coordinate transform of a delivered full client survives
        // a diff or zoom crop. The bitmap, digest and watch grid belong to frame.
        static int fullFrame,fullOwnerPid,fullDisplayRevision;
        static IntPtr fullOwner;
        static Rectangle fullOwnerBounds,fullClientBounds,fullSource;
        static Size fullPixels;
        static byte[] lastDigest;
        static readonly ImageCodecInfo Jpeg = ImageCodecInfo.GetImageEncoders().First(c => c.FormatID == ImageFormat.Jpeg.Guid);

        internal static Region GuardedLook
        {
            get {return snapshot!=null && snapshot.Area.LookTitle!=null ? snapshot.Area : null;}
        }
        static void ClearSnapshot()
        {
            fullFrame=0;
            snapshot=null;
            lastDigest=null;
            owner=IntPtr.Zero;
            ownerPid=0;
            ownerBounds=source=Rectangle.Empty;
            pixels=Size.Empty;
        }
        internal static void ClearForDisplayReset()
        {
            mark=null;
            seen=null;
            DxgiCapture.Clear();
            FrameBuffer.Clear();
            ClearSnapshot();
        }
        internal static void RetireWindow(IntPtr window)
        {
            if(mark!=null && mark.Area.Target==window) mark=null;
            if(seen!=null && seen.Area.Target==window) seen=null;
            if(owner==window) ClearSnapshot();
        }
        static bool MatchesFull(Region area)
        {
            return fullFrame>0 && fullOwner==area.Target && fullOwnerPid==area.Pid &&
                fullOwnerBounds==area.Bounds && fullClientBounds==area.ClientBounds && fullSource==area.Box &&
                fullDisplayRevision>=0 && fullDisplayRevision==Session.DisplayRevision;
        }
        // A second coordinate system cannot stand in for the latest image
        // in consumers such as watch, objective binding or a pixel search.
        static bool CoordinateRequest(Map a)
        {
            if(!a.ContainsKey("frame") || a.ContainsKey("mark") || a.ContainsKey("control")) return false;
            switch(Opt.Str(a,"op",""))
            {
                case "": return a.ContainsKey("x"); // Direct translation, including stroke vertices.
                case "click": case "tap": case "drag": case "stroke": case "move": return true;
                default: return false;
            }
        }
        internal static bool RequireFrame(Map a)
        {
            int id=Opt.Num(a,a.ContainsKey("sourceFrame")?"sourceFrame":"frame",1,int.MaxValue);
            bool retained=id!=frame;
            if (snapshot==null || frame==0 || (retained && (id!=fullFrame || !snapshot.Area.GuardedCrop || !CoordinateRequest(a))) ||
                (a.ContainsKey("frame") && Opt.Num(a,"frame",1,int.MaxValue)!=id))
                throw new Exception("Stale screenshot. Use the latest frame or absolute coordinates.");
            var area=snapshot.Area;
            try
            {
                if (owner != IntPtr.Zero && (Desktop.ProcessOf(owner) != ownerPid || Desktop.Bounds(owner) != ownerBounds))
                    throw new Exception("The captured window moved or changed. Take a new shot.");
                area.CheckClient();
                area.CheckTitle();
                // Check the entire compared area, including points outside the
                // crop. A transient obstruction must retire both ids for good.
                if(area.GuardedCrop)
                {
                    if(seen==null || (!area.Zoom && seen.Frame!=frame) || !seen.SameWindow(area) ||
                       (retained && !MatchesFull(seen.Area)) || !ClearView(owner,ownerPid,seen.Area.Box) ||
                       !Desktop.OnDisplays(seen.Area.Box))
                        throw new Exception("The compared window changed or is covered.");
                }
                // A standalone shot keeps its existing input guards, but it
                // cannot become a second coordinate frame after losing focus.
                else if(fullFrame>0 && (!MatchesFull(area) || !ClearView(owner,ownerPid,area.Box))) fullFrame=0;
            }
            catch(Exception e)
            {
                InvalidateDiff();
                if(!area.GuardedCrop || e is OperationCanceledException) throw;
                throw new Exception("Stale screenshot. "+e.Message,e);
            }
            if(owner==IntPtr.Zero && Opt.Str(a,"op","")=="tap")
                throw new ArgumentException("A framed tap needs a window frame.");
            if(owner!=IntPtr.Zero && a.ContainsKey("window") && Desktop.Window(a)!=owner)
                throw new Exception("The frame belongs to another window. Inspect the intended window.");
            return retained;
        }
        // Z order matters for overlapping submenus. An older retained whole
        // frame must never borrow a popup from the latest crop.
        static List<Desktop.PopupLayer> fullLayers;
        // The caller has already validated and translated the frame.
        internal static Desktop.PopupLayer PopupAt(Map a,IntPtr host,Point point)
        {
            if(owner==host && snapshot!=null)
            {
                int id=Opt.Num(a,a.ContainsKey("sourceFrame")?"sourceFrame":"frame",1,int.MaxValue);
                var layers=id==frame ? snapshot.Layers : id==fullFrame ? fullLayers : null;
                if(layers!=null) foreach(var layer in layers)
                    if(layer.Bounds.Contains(point)) return layer;
            }
            return default(Desktop.PopupLayer);
        }

        public static void Translate(Map a)
        {
            if (!a.ContainsKey("frame")) return;
            bool retained=RequireFrame(a);
            if(owner!=IntPtr.Zero) a["window"]=owner.ToInt32();
            Pair(a,"x","y",retained);
            if (a.ContainsKey("toX") || a.ContainsKey("toY")) Pair(a,"toX","toY",retained);
        }
        internal static void TranslateFocus(Map a,IntPtr host)
        {
            bool retained=RequireFrame(a);
            if(owner!=host || owner==IntPtr.Zero)
                throw new Exception("Use a screenshot of the same window for point focus.");
            Pair(a,"x","y",retained);
        }
        static void Pair(Map a,string x,string y,bool retained)
        {
            var size=retained ? fullPixels : pixels;
            var box=retained ? fullSource : source;
            int px = Opt.Num(a,x,0,size.Width-1), py = Opt.Num(a,y,0,size.Height-1);
            a[x] = box.X + (int)((px + 0.5) * box.Width / size.Width);
            a[y] = box.Y + (int)((py + 0.5) * box.Height / size.Height);
        }

        static Rectangle Area(Map a,Region region)
        {
            if (a.ContainsKey("frame"))
            {
                if (!a.ContainsKey("x")) return source;
                int x = Opt.Num(a,"x",0,pixels.Width-1), y = Opt.Num(a,"y",0,pixels.Height-1);
                int w = Opt.Num(a,"w",1,pixels.Width-x), h = Opt.Num(a,"h",1,pixels.Height-y);
                // Round outwards so a boundary pixel never gets lost on a scaled monitor.
                return Rectangle.FromLTRB(source.X + x * source.Width / pixels.Width,
                    source.Y + y * source.Height / pixels.Height,
                    source.X + (int)Math.Ceiling((x+w) * (double)source.Width / pixels.Width),
                    source.Y + (int)Math.Ceiling((y+h) * (double)source.Height / pixels.Height));
            }
            bool crop = a.ContainsKey("w") || a.ContainsKey("h") || a.ContainsKey("x") || a.ContainsKey("y");
            if ((crop ? 1 : 0) + (a.ContainsKey("window") ? 1 : 0) + (a.ContainsKey("display") ? 1 : 0) > 1)
                throw new Exception("Choose one screenshot target: display, window or x/y/w/h.");
            Rectangle r;
            if (crop)
                r = new Rectangle(Opt.Num(a,"x"),Opt.Num(a,"y"),Opt.Num(a,"w",1,16384),Opt.Num(a,"h",1,16384));
            else if (a.ContainsKey("window"))
            {
                var window = region.Target;
                r = a.ContainsKey("control") ? Desktop.ControlBounds(window,a)
                    : region.ClientBounds ?? region.Bounds;
            }
            else
            {
                Screen[] screens = Screen.AllScreens;
                int d = Opt.Num(a,"display",0,screens.Length,Array.FindIndex(screens,s => s.Primary) + 1);
                r = d == 0 ? SystemInformation.VirtualScreen : screens[d-1].Bounds;
            }
            r.Intersect(SystemInformation.VirtualScreen);
            if (r.Width <= 0 || r.Height <= 0 || (long)r.Width * r.Height > 64000000 ||
                !Screen.AllScreens.Any(s => s.Bounds.IntersectsWith(r)))
                throw new Exception("No visible pixels or capture too large. Use a smaller region.");
            return r;
        }


        internal sealed class Region
        {
            public readonly IntPtr Target;
            public readonly Rectangle Bounds, Box;
            internal readonly Rectangle? ClientBounds;
            public readonly int Pid;
            internal readonly string LookTitle;
            internal readonly bool GuardedCrop,Zoom;
            internal bool PeekUnobstructed,DiffUnobstructed;
            internal List<Desktop.PopupLayer> Layers;
            bool expired, clientExpired;
            public Region(Map a, bool changed,Desktop.WindowIdentity? verified=null)
            {
                if (changed) DwmFlush();
                if(a.ContainsKey("frame"))
                {
                    RequireFrame(a);
                    Target=owner;
                    ClientBounds=snapshot.Area.ClientBounds;
                    Pid=ownerPid;
                }
                else if(a.ContainsKey("window"))
                {
                    var target=verified ?? new Desktop.WindowIdentity(a);
                    Target=target.Handle;
                    Pid=target.Pid;
                    // Preserve the original client even when Area clips it
                    // to the virtual screen or a later frame crops it again.
                    if(!a.ContainsKey("control") && Opt.Str(a,"crop","full")=="client")
                        ClientBounds=Desktop.Client(Target);
                }
                if (Target!=IntPtr.Zero)
                {
                    Bounds=a.ContainsKey("frame") ? ownerBounds : Desktop.Bounds(Target);
                    if(a.ContainsKey("lookPid") && Pid!=Opt.Num(a,"lookPid",1,int.MaxValue))
                        throw new Exception("The look window changed before capture.");
                    if(a.ContainsKey("lookTitle")) LookTitle=Opt.Str(a,"lookTitle");
                    else if(a.ContainsKey("frame") && snapshot!=null) LookTitle=snapshot.Area.LookTitle;
                }
                Box=Area(a,this);
            }
            public Region(Region original,Rectangle cropped,bool diffCrop=false,bool zoom=false)
            {
                GuardedCrop=diffCrop || zoom;
                Zoom=zoom;
                Target=original.Target; Bounds=original.Bounds; Pid=original.Pid;
                ClientBounds=original.ClientBounds;
                LookTitle=original.LookTitle;
                Box=cropped;
                Layers=original.Layers;
                PeekUnobstructed=original.PeekUnobstructed && original.Box.Contains(cropped);
                DiffUnobstructed=original.DiffUnobstructed && original.Box.Contains(cropped);
            }
            internal void CheckClient()
            {
                if(ClientBounds.HasValue && (clientExpired || Desktop.Client(Target)!=ClientBounds.Value))
                {
                    clientExpired=true;
                    throw new Exception("Client area changed. Take a new shot.");
                }
            }
            internal void CheckTitle()
            {
                if(LookTitle!=null && (expired || !Desktop.CaptionIs(Target,LookTitle,true))) {
                    expired=true;
                    throw new Exception("The look title changed. Inspect a fresh frame.");
                }
            }
            public void Check()
            {
                Session.CheckDesktop();
                if (Target!=IntPtr.Zero && Desktop.ProcessOf(Target)!=Pid)
                    throw new Exception("Window changed owner during capture. Refresh windows.");
                if (Target!=IntPtr.Zero && Desktop.Bounds(Target)!=Bounds)
                    throw new Exception("Window moved during capture. Take a new shot.");
                CheckClient();
                CheckTitle();
            }
            // Only a verified foreground client can supply retained peek pixels.
            // An ordinary shot may still show a covered or non-client window.
            bool FitsPeek()
            {
                return Target!=IntPtr.Zero && (long)Box.Width*Box.Height<=10000000 &&
                    (ClientBounds ?? Desktop.Client(Target)).Contains(Box);
            }
            bool ClearForPeek()
            {
                return FitsPeek() && Desktop.Foreground()==Target && Desktop.CoveringWindow(Target,Box,true)==IntPtr.Zero;
            }
            bool ClearForFrame(bool diff,Region settleTarget,List<Desktop.PopupLayer> layers)
            {
                if(settleTarget!=null && (Target!=settleTarget.Target || Pid!=settleTarget.Pid))
                    throw new Exception("The foreground window changed owner during settle. Refresh windows.");
                var guarded=Zoom ? ClientBounds.Value : Box;
                if(Target!=IntPtr.Zero && (!Zoom || (seen!=null && MatchesFull(seen.Area))) &&
                   ClearView(Target,Pid,guarded,settleTarget!=null,layers) && Desktop.OnDisplays(guarded)) return true;
                if(diff || Target!=IntPtr.Zero) InvalidateDiff();
                if(diff || Zoom) throw new Exception((Zoom ? "Zoom" : "Diff")+" needs an unobstructed foreground window. Check for a covering window or a change of owner.");
                return false;
            }
            public void Copy(Bitmap image,bool uncovered=false)
            {
                Check();
                if(uncovered) CheckUncovered(this);
                bool clear=!Live.Active && ClearForPeek();
                using (var g = Graphics.FromImage(image))
                    g.CopyFromScreen(Box.Location,Point.Empty,Box.Size,CopyPixelOperation.SourceCopy);
                Check();
                if(uncovered) CheckUncovered(this);
                PeekUnobstructed=clear && ClearForPeek();
            }
            internal void Copy(FrameBuffer buffer,bool uncovered=false)
            {
                Acquire(buffer,uncovered,uncovered,0);
            }
            internal void Acquire(FrameBuffer buffer,bool uncovered,bool forceGdi,long after,bool forFrame=false,Region settleTarget=null,
                                  bool diff=false)
            {
                DiffUnobstructed=PeekUnobstructed=false;
                Session.CheckDisplay();
                Check();
                if(uncovered) CheckUncovered(this);
                Layers=null;
                var before=forFrame ? new List<Desktop.PopupLayer>() : null;
                bool clear=forFrame && !uncovered && ClearForFrame(diff,settleTarget,before);
                // A timeout can otherwise return pixels from a rejected read
                // or a different reader of this monitor's duplication.
                DxgiCapture.WindowGuard? guard=null;
                if(clear) guard=new DxgiCapture.WindowGuard {Handle=Target,Pid=Pid,
                    Sequence=seen!=null && seen.Matches(this) ? seen.Sequence : 0};
                // A cached duplication can predate the menu. Its foreground
                // guard also cannot describe a non-activating popup itself.
                bool popup=clear && (before.Count!=0 || Desktop.Foreground()!=Target);
                buffer.Acquire(Box,forceGdi || uncovered || popup,after,guard,popup);
                Session.CheckDisplay();
                var post=forFrame ? new List<Desktop.PopupLayer>() : null;
                DiffUnobstructed=forFrame && !uncovered && ClearForFrame(diff,settleTarget,post) && clear;
                if(DiffUnobstructed && before.SequenceEqual(post)) Layers=before;
                Check();
                if(uncovered) CheckUncovered(this);
                PeekUnobstructed=forFrame && (uncovered || (Layers!=null && Layers.Count==0 && Desktop.Foreground()==Target && FitsPeek()));
            }
            public Bitmap Buffer() { return new Bitmap(Box.Width,Box.Height,PixelFormat.Format24bppRgb); }
        }

        [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr window);
        [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr window,IntPtr dc);
        [DllImport("gdi32.dll")] static extern IntPtr CreateDIBSection(IntPtr dc,int[] header,uint usage,out IntPtr bits,IntPtr section,uint offset);
        [DllImport("gdi32.dll")] static extern bool BitBlt(IntPtr dst,int x,int y,int w,int h,IntPtr src,int sx,int sy,int rop);
        [DllImport("gdi32.dll")] static extern bool GdiFlush();

        // Exclusive leases, including while GDI+ encodes or scans the pixels.
        // Never keep a screen DC between captures or share it across threads.
        internal sealed class FrameBuffer : IDisposable
        {
            sealed class Surface : IDisposable
            {
                internal IntPtr Handle,Bits;
                internal readonly Bitmap Image;
                internal readonly Size Size;
                internal readonly int Stride;

                internal Surface(Size size)
                {
                    Size=size;
                    Stride=checked((size.Width*3+3)&~3);
                    int[] header={40,size.Width,-size.Height,1|(24<<16),0,0,0,0,0,0};
                    Handle=CreateDIBSection(IntPtr.Zero,header,0,out Bits,IntPtr.Zero,0);
                    try
                    {
                        if(Handle==IntPtr.Zero || Bits==IntPtr.Zero) throw new ExternalException("Cannot allocate capture buffer.");
                        Image=new Bitmap(size.Width,size.Height,Stride,PixelFormat.Format24bppRgb,Bits);
                    }
                    catch { Dispose(); throw; }
                }
                public void Dispose()
                {
                    if(Image!=null) Image.Dispose();
                    if(Handle!=IntPtr.Zero) DeleteObject(Handle);
                    Handle=Bits=IntPtr.Zero;
                }
            }

            static Surface idle,preview;
            static FrameBuffer()
            {
                AppDomain.CurrentDomain.ProcessExit+=delegate { Clear(); };
            }
            internal static void Clear()
            {
                using(Interlocked.Exchange(ref idle,null)) { }
                using(Interlocked.Exchange(ref preview,null)) { }
            }

            Surface surface;
            DxgiCapture.Lease lease;
            readonly Size size;
            readonly bool sample;
            bool disposed;
            internal Bitmap Image { get { return lease!=null ? lease.Image : Gdi.Image; } }
            internal DxgiCapture.Stamp Version { get { return lease==null ? null : lease.Version; } }
            internal IntPtr Handle { get { return Gdi.Handle; } }
            internal FrameBuffer(Size size,bool sample=false)
            {
                this.size=size;
                this.sample=sample;
            }
            Surface Gdi
            {
                get
                {
                    if(disposed) throw new ObjectDisposedException("FrameBuffer");
                    if(surface==null)
                    {
                        surface=sample ? Interlocked.Exchange(ref preview,null) : Interlocked.Exchange(ref idle,null);
                        if(surface!=null && surface.Size!=size) { surface.Dispose(); surface=null; }
                        if(surface==null) surface=new Surface(size);
                    }
                    return surface;
                }
            }

            internal void Copy(Rectangle box)
            {
                Acquire(box,false,0);
            }
            internal void Acquire(Rectangle box,bool forceGdi,long after,DxgiCapture.WindowGuard? guard=null,bool layered=false)
            {
                if(disposed) throw new ObjectDisposedException("FrameBuffer");
                if(lease!=null) { lease.Dispose(); lease=null; }
                if(!sample && !forceGdi && box.Size==size)
                {
                    lease=DxgiCapture.TryAcquire(box,after,guard);
                    if(lease!=null) return;
                }
                if(!sample) DxgiCapture.Fence();
                IntPtr screen=GetDC(IntPtr.Zero);
                if(screen==IntPtr.Zero) throw new ExternalException("Cannot acquire the screen.");
                try { Blit(screen,box,layered); }
                finally { ReleaseDC(IntPtr.Zero,screen); }
            }
            internal void Blit(IntPtr from,Rectangle box,bool layered=false)
            {
                if(lease!=null) { lease.Dispose(); lease=null; }
                IntPtr dc=CreateCompatibleDC(from),old=IntPtr.Zero;
                if(dc==IntPtr.Zero) throw new ExternalException("Cannot initialize screen capture.");
                try
                {
                    old=SelectObject(dc,Handle);
                    var size=surface.Size;
                    if(old==IntPtr.Zero || old==(IntPtr)(-1) ||
                       !(sample ? SetStretchBltMode(dc,3)!=0 && StretchBlt(dc,0,0,size.Width,size.Height,from,
                                    box.X,box.Y,box.Width,box.Height,0x00cc0020)
                                : box.Size==size && BitBlt(dc,0,0,size.Width,size.Height,from,box.X,box.Y,layered ? 0x40cc0020 : 0x00cc0020)) ||
                       !GdiFlush()) throw new ExternalException("Screen capture failed.");
                }
                finally
                {
                    if(old!=IntPtr.Zero && old!=(IntPtr)(-1)) SelectObject(dc,old);
                    DeleteDC(dc);
                }
            }
            internal byte[] Sample()
            {
                int stride=(size.Width*3+3)&~3;
                var pixels=new byte[checked(stride*size.Height)];
                if(lease==null) Marshal.Copy(Gdi.Bits,pixels,0,pixels.Length);
                else
                {
                    var image=lease.Image;
                    var bits=image.LockBits(new Rectangle(Point.Empty,size),ImageLockMode.ReadOnly,PixelFormat.Format24bppRgb);
                    try
                    {
                        for(int y=0;y<size.Height;y++)
                            Marshal.Copy(bits.Scan0+y*bits.Stride,pixels,y*stride,size.Width*3);
                    }
                    finally { image.UnlockBits(bits); }
                }
                return pixels;
            }
            public void Dispose()
            {
                disposed=true;
                using(Interlocked.Exchange(ref lease,null)) { }
                var value=Interlocked.Exchange(ref surface,null);
                if(value==null) return;
                // Keep at most one idle frame of <=30 MB plus one tiny probe.
                if(value.Size.Width*(long)value.Size.Height>10000000 ||
                    (sample ? Interlocked.CompareExchange(ref preview,value,null)
                            : Interlocked.CompareExchange(ref idle,value,null))!=null) value.Dispose();
            }
        }

        internal sealed class PixelProbe
        {
            readonly Rectangle box;
            readonly byte[] pixels;
            internal PixelProbe(Rectangle box,byte[] pixels) { this.box=box; this.pixels=pixels; }
            internal bool Same(PixelProbe other)
            {
                if(other==null || other.box!=box) return false;
                for(int i=0;i<pixels.Length;i++)
                    if(Math.Abs(pixels[i]-other.pixels[i])>=6) return false;
                return true;
            }
        }

        // This hint is never published as a frame or used by explicit pixel
        // waits. COLORONCOLOR samples without HALFTONE's full-source averaging.
        internal static PixelProbe Probe(IntPtr host,int pid)
        {
            Session.CheckDesktop();
            if(Desktop.IsSettling(host,pid)) return null;
            var box=Desktop.Client(host);
            if(box.Width<=0 || box.Height<=0 || !Desktop.OnDisplays(box)) return null;
            try
            {
                using(var buffer=new FrameBuffer(new Size(128,72),true))
                {
                    buffer.Copy(box);
                    return new PixelProbe(box,buffer.Sample());
                }
            }
            catch(ExternalException) { return null; } // Fall back to comparing UI walks.
        }

        sealed class Baseline
        {
            public readonly Region Area;
            public readonly Changes Grid;
            // A watch can sample Area again without replacing this frame.
            public readonly bool PeekUnobstructed;
            internal readonly List<Desktop.PopupLayer> Layers;
            public Baseline(Region a,Changes grid) { Area=a; Grid=grid; Layers=a.Layers; PeekUnobstructed=a.PeekUnobstructed; }
        }
        static Baseline mark,snapshot;

        public static void Mark(Map a,bool changed)
        {
            mark=null;
            long after=changed ? Stopwatch.GetTimestamp() : 0;
            var area=new Region(a,changed);
            using (var buffer=new FrameBuffer(area.Box.Size))
            {
                area.Acquire(buffer,false,false,after);
                mark=new Baseline(area,new Changes(buffer.Image,area.Box.Location));
            }
        }
        static void CheckUncovered(Region area,bool screenshot=false)
        {
            if(area.Target==IntPtr.Zero || Desktop.Foreground()!=area.Target || !Desktop.IsWindowEnabled(area.Target)
                || Desktop.Client(area.Target)!=area.Box || !Desktop.OnDisplays(area.Box))
                throw new Exception("Expected a visible, unobstructed foreground client. Inspect the window.");
            var popup=Desktop.ActivePopup(area.Target);
            if(popup!=IntPtr.Zero)
                throw new Exception("Owned popup "+popup+" is active. Inspect the dialog before continuing.");
            var cover=Desktop.CoveringWindow(area.Target,area.Box,screenshot);
            if(cover!=IntPtr.Zero)
                throw new Exception("Client covered by window "+Desktop.DescribeCoveringWindow(cover)+". Inspect the obstruction before retrying.");
        }
        // A frame can still map coordinates after input, but its pixels can
        // only answer an ordinary read made before the next dispatch.
        static bool NeedsLiveText(Map a,bool changed,bool guard)
        {
            return changed || guard ||
                (a.ContainsKey("frame") && !Desktop.HasUntouchedFrame(frame));
        }
        public static object Text(Map a,bool changed)
        {
            bool guard=Opt.Flag(a,"uncovered"),fresh=Opt.Flag(a,"fresh");
            bool forceLive=NeedsLiveText(a,changed,guard || fresh);
            long after=forceLive ? Stopwatch.GetTimestamp() : 0;
            var area=new Region(a,forceLive);
            bool retained=a.ContainsKey("frame") && area.Target!=IntPtr.Zero && !forceLive;
            // Retained pixels answer only for the foreground window. So do fresh
            // ones, or another window's text could pass for that of the frame.
            Action front=delegate {
                if(fresh && area.Target!=IntPtr.Zero && Desktop.Foreground()!=area.Target)
                    throw new Exception("The captured window is no longer in front. Take a new shot.");
            };
            front();
            using (var buffer=retained ? null : new FrameBuffer(area.Box.Size))
            using (var image=retained ? Desktop.CopyFrame(frame,area.Target,area.Box) : null)
            {
                if(!retained) area.Acquire(buffer,guard,guard || fresh,after);
                front();
                // Remembered text always belongs to these very pixels. A guarded
                // or fresh read still never relies on it.
                var result=!forceLive && !retained && buffer.Version!=null
                    ? ReadText.ReadDesktop(buffer.Image,area,a,buffer.Version)
                    : ReadText.Read(image ?? buffer.Image,area.Box,a,bypassCache:guard || fresh);
                Session.CheckDisplay();
                area.Check();
                front();
                if(guard) CheckUncovered(area);
                return result;
            }
        }
        // One located target in screen pixels. X and Y are where to click.
        // Box can be larger, for example around a hollow shape.
        internal sealed class Spot
        {
            internal int X,Y,Area,Rank;
            internal Rectangle Box;
            internal string Text;
        }

        // Convert a spot to the current frame. Pair maps x and y back to it.
        static Map InFrame(Spot spot)
        {
            double sx=pixels.Width/(double)source.Width,sy=pixels.Height/(double)source.Height;
            var row=new Map();
            if(spot.Text!=null) row["text"]=spot.Text;
            row["x"]=(int)((spot.X-source.X+0.5)*sx);
            row["y"]=(int)((spot.Y-source.Y+0.5)*sy);
            row["w"]=Math.Max(1,(int)Math.Round(spot.Box.Width*sx));
            row["h"]=Math.Max(1,(int)Math.Round(spot.Box.Height*sy));
            if(spot.Area>0) row["area"]=spot.Area;
            return row;
        }

        // The supplied frame is the latest one and still describes this unmoved
        // client. Its pixels can be out of date, but its coordinates are not.
        static bool IsLatest(Map a,Region area)
        {
            if(!a.ContainsKey("frame") || Opt.Num(a,"frame",1,int.MaxValue)!=frame || snapshot==null ||
                owner!=area.Target || ownerPid!=area.Pid || ownerBounds!=area.Bounds) return false;
            RequireFrame(a);
            return true;
        }

        // Search region in screen pixels, clamped to the client. Coordinates
        // belong to the supplied frame, or to the client without one.
        static Rectangle SearchRegion(Map a,Region area,bool latest,out Rectangle requested,bool exact=false)
        {
            if(a.ContainsKey("frame") && !latest)
                throw new Exception("Stale screenshot. Omit frame, or use the latest one for this region.");
            var box=RegionBox(a);
            var size=latest ? pixels : area.Box.Size;
            int x=Math.Min(size.Width,Opt.Num(box,"x",0,int.MaxValue)),y=Math.Min(size.Height,Opt.Num(box,"y",0,int.MaxValue));
            int w=Math.Min(size.Width-x,Opt.Num(box,"w",1,exact ? size.Width-x : int.MaxValue));
            int h=Math.Min(size.Height-y,Opt.Num(box,"h",1,exact ? size.Height-y : int.MaxValue));
            if(w<=0 || h<=0) throw new Exception("Empty search region.");
            requested=new Rectangle(x,y,w,h);
            if(!latest) return new Rectangle(area.Box.X+x,area.Box.Y+y,w,h);
            return Rectangle.Intersect(area.Box,Area(new Map{{"frame",frame},{"x",x},{"y",y},{"w",w},{"h",h}},area));
        }

        // Keep the caller's coordinate mapping even if input means that the
        // preview must re-read this crop from the screen.
        internal static bool CanReusePeek(int id)
        {
            return id==frame && snapshot!=null && snapshot.PeekUnobstructed && Desktop.HasUntouchedFrame(id);
        }
        internal static Region PeekArea(Map a,bool strict,out Rectangle requested)
        {
            fullFrame=0;
            bool framed=a.ContainsKey("frame");
            if(framed)
            {
                RequireFrame(a);
                if(owner==IntPtr.Zero)
                    throw new Exception("Peek needs a retained foreground window frame.");
            }
            var area=framed ? snapshot.Area : ClientRegion(Desktop.Window(a));
            requested=new Rectangle(Point.Empty,framed ? pixels : area.Box.Size);
            if(!a.ContainsKey("region")) return area;
            var box=SearchRegion(a,area,framed,out requested,strict);
            if(box.Width<=0 || box.Height<=0) throw new Exception("Empty preview region.");
            return new Region(area,box);
        }

        // Capture the client and publish it as a 1:1 frame without encoding an
        // image. Return the requested part of the same pixels.
        static Bitmap Observe(Region area,Rectangle part,FrameBuffer buffer)
        {
            fullFrame=0;
            DwmFlush();
            Session.CheckDisplay();
            // Passive lookup permits a click-through display HUD on both
            // sides of the read. Explicit uncovered evidence stays strict.
            VerifyLive(area);
            area.Copy(buffer);
            VerifyLive(area);
            area.PeekUnobstructed=true; // VerifyLive checked the full client on both sides.
            var full=buffer.Image;
            // There is no JPEG for a later refresh to compare with.
            Publish(area,full,new Changes(full,area.Box.Location),full.Size,new byte[0]);
            if(part==area.Box) return null; // Caller borrows the buffer directly.
            part.Offset(-area.Box.X,-area.Box.Y);
            return full.Clone(part,full.PixelFormat);
        }

        static string Label(object raw)
        {
            string text=raw as string;
            text=text==null ? "" : string.Join(" ",text.Split((char[])null,StringSplitOptions.RemoveEmptyEntries));
            if(text.Length==0) throw new Exception("Expected visible text.");
            return text;
        }
        // Several equally good matches are a tie. Never guess between them.
        static bool Tied(List<Spot> spots) { return spots.Count(spot=>spot.Rank==spots[0].Rank)>1; }

        // One OCR pass for a whole panel: every requested label, or its lines as
        // compact [text,x,y] rows. Both use the published frame.
        static Map Panel(string[] texts,List<Spot>[] spots,List<Spot> rows,int limit)
        {
            var result=new Map{{"found",texts.Length==0 ? rows.Count!=0 : spots.All(s=>s.Count!=0 && !Tied(s))},{"source","ocr"},
                {"frame",frame},{"width",pixels.Width},{"height",pixels.Height}};
            if(texts.Length!=0)
            {
                result["targets"]=texts.Select((text,i)=>
                {
                    bool found=spots[i].Count!=0 && !Tied(spots[i]);
                    var row=new Map{{"target",text},{"found",found}};
                    if(found) foreach(var pair in InFrame(spots[i][0])) row[pair.Key]=pair.Value;
                    else if(spots[i].Count!=0) row["candidates"]=spots[i].Take(6).Select(InFrame).ToList();
                    return row;
                }).ToList();
                return result;
            }
            result["rows"]=rows.Take(limit).Select(InFrame).Select(p=>new[]{p["text"],p["x"],p["y"]}).ToList();
            if(rows.Count>limit) result["more"]=rows.Count-limit;
            return result;
        }

        // Locate text, a color or a remembered icon without input. The result
        // names a frame, so a guarded click can use its x and y unchanged.
        internal static void FindVisual(Map a,Map response)
        {
            if(Live.Active) throw new Exception("findVisual needs a snapshot session.");
            bool panel=a.ContainsKey("labels"),ocr=panel || a.ContainsKey("text"),blob=a.ContainsKey("color"),icon=a.ContainsKey("icon");
            if((ocr ? 1 : 0)+(blob ? 1 : 0)+(icon ? 1 : 0)!=1 || (panel && a.ContainsKey("text"))) throw new Exception("Choose one of text, color or icon.");
            bool unique=a.ContainsKey("unique") && (bool)a["unique"];
            var area=ClientRegion(Desktop.Window(a));
            bool latest=IsLatest(a,area),reuse=latest && Desktop.HasUntouchedFrame(frame);
            // A recapture must keep the title guard and the crop of the frame it replaces.
            if(latest && snapshot.Area.LookTitle!=null)
                area=new Region(new Map{{"window",area.Target.ToInt32()},{"crop","client"},{"lookTitle",snapshot.Area.LookTitle}},false);
            var crop=latest ? Rectangle.Intersect(source,area.Box) : area.Box;
            var view=reuse ? crop : area.Box;
            Rectangle requested;
            var scan=a.ContainsKey("region") ? SearchRegion(a,area,latest,out requested) : crop;
            if(scan.Width<=0 || scan.Height<=0) throw new Exception("Empty search region.");
            // Reject bad options before a new frame replaces the caller's.
            string name=null;
            string[] texts=null;
            int limit=60;
            var rows=panel ? new List<Spot>() : null;
            var rule=new ColorRule();
            if(ocr)
            {
                var labels=panel ? a["labels"] as System.Collections.IList : new object[]{Opt.Str(a,"text")};
                if(labels==null || labels.Count>20) throw new Exception("Expected up to 20 labels.");
                texts=labels.Cast<object>().Select(Label).ToArray();
                if(panel) limit=Opt.Num(a,"limit",1,200,60);
                if(scan.Width<16 || scan.Height<16) throw new Exception("OCR region too small. Search at least 16 by 16 pixels.");
            }
            else if(blob) rule.Seed(a,area,scan);
            else Desktop.RequireIcon(name=Opt.Str(a,"icon"),area);

            // An icon patch extends beyond a region that only holds its point.
            var part=icon ? view : scan;
            List<Spot> spots=null;
            List<Spot>[] matches=null;
            using(var buffer=reuse ? null : new FrameBuffer(area.Box.Size))
            using(var copy=reuse ? Desktop.CopyFrame(frame,area.Target,part) : Observe(area,part,buffer))
            {
                var image=copy ?? buffer.Image;
                if(ocr) matches=!reuse && buffer.Version!=null
                    ? ReadText.FindDesktop(image,area,scan,texts,rows,buffer.Version)
                    : ReadText.Find(image,scan,texts,rows);
                else if(icon) spots=Desktop.FindPatch(name,area,image,view,scan);
                else spots=FindColor(image,scan,rule);
            }
            area.Check();
            if(panel) { response["findVisual"]=Panel(texts,matches,rows,limit); return; }
            if(ocr) spots=matches[0];
            bool several=ocr ? spots.Count>1 && Tied(spots) : spots.Count>1,found=spots.Count>0 && !(unique && several);
            var result=new Map{{"found",found},{"source",ocr ? "ocr" : blob ? "blob" : "icon"}};
            if(found) foreach(var pair in InFrame(spots[0])) result[pair.Key]=pair.Value;
            result["frame"]=frame;
            result["width"]=pixels.Width;
            result["height"]=pixels.Height;
            if(!blob) result["matches"]=spots.Count;
            if(blob || !found) result["ambiguous"]=several;
            if(!found && several) result["candidates"]=spots.Take(6).Select(InFrame).ToList();
            response["findVisual"]=result;
        }

        // One row's stretch of matching pixels.
        struct Run { internal int Row,From,To; }
        struct Shape
        {
            internal int Count,First,Left,Top,Right,Bottom;
            internal long SumX,SumY;
        }
        // Shared across bands. Including list slack, the flat copy, roots
        // and shapes, 256K runs need at most about 20 MiB of working storage.
        const int MaxColorRuns=1<<18;
        static void AddRun(List<Run> runs,ref int count,int y,int from,int to)
        {
            if(Interlocked.Increment(ref count)>MaxColorRuns)
                throw new InvalidOperationException("Color search is too fragmented. Use a smaller region or a narrower tolerance.");
            runs.Add(new Run {Row=y,From=from,To=to});
        }

        // The largest 4-connected area of a color, then its rival if that is at
        // least half as large. The answers are those of ColorRule.Find with
        // unique, but whole runs of pixels are joined instead of single ones.
        static List<Spot> FindColor(Bitmap image,Rectangle r,ColorRule rule)
        {
            Session.Check();
            int w=r.Width,h=r.Height,tol=rule.tol,count=0;
            int blue=(rule.rgb&255)-tol,green=((rule.rgb>>8)&255)-tol,red=(rule.rgb>>16)-tol;
            uint span=(uint)(2*tol);
            var halo=Session.HaloBounds;
            var cancel=Session.ScanCancellation;
            var bands=new List<Run>[Raster.Bands(r.Size,h)];
            using(var raster=new Raster(image)) Raster.Each(bands.Length,i=>
            {
                int size=raster.Bytes,end=(int)((long)h*(i+1)/bands.Length);
                var found=bands[i]=new List<Run>();
                var row=new byte[w*size];
                for(int y=(int)((long)h*i/bands.Length);y<end;y++)
                {
                    cancel.ThrowIfCancellationRequested();
                    Marshal.Copy(raster.Row(0,y),row,0,row.Length);
                    if(halo!=null) foreach(var edge in halo)
                    {
                        if(r.Y+y<edge.Top || r.Y+y>=edge.Bottom) continue;
                        // Half a channel away never matches, as tol is at most 80.
                        int stop=Math.Min(w,edge.Right-r.X)*size;
                        for(int p=Math.Max(0,edge.Left-r.X)*size;p<stop;p+=size) row[p]=(byte)(rule.rgb^0x80);
                    }
                    int from=-1;
                    for(int x=0,p=0;p<row.Length;x++,p+=size)
                    {
                        if((uint)(row[p]-blue)<=span && (uint)(row[p+1]-green)<=span && (uint)(row[p+2]-red)<=span)
                        { if(from<0) from=x; }
                        else if(from>=0) { AddRun(found,ref count,y,from,x); from=-1; }
                    }
                    if(from>=0) AddRun(found,ref count,y,from,w);
                }
            });
            cancel.ThrowIfCancellationRequested();
            var runs=new Run[count];
            count=0;
            foreach(var band in bands) { band.CopyTo(runs,count); count+=band.Count; }

            // Runs are in raster order. The root is always the earliest one.
            var root=new int[count];
            for(int i=0,above=0;i<count;i++)
            {
                if((i&4095)==0) cancel.ThrowIfCancellationRequested();
                root[i]=i;
                while(runs[above].Row<runs[i].Row-1 || (runs[above].Row==runs[i].Row-1 && runs[above].To<=runs[i].From)) above++;
                for(int j=above;j<i && runs[j].Row==runs[i].Row-1 && runs[j].From<runs[i].To;j++)
                {
                    int a=Root(root,i),b=Root(root,j);
                    if(a<b) root[b]=a; else root[a]=b;
                }
            }
            var shapes=new Shape[count];
            for(int i=0;i<count;i++)
            {
                if((i&4095)==0) cancel.ThrowIfCancellationRequested();
                int k=root[i]=Root(root,i),y=runs[i].Row,from=runs[i].From,to=runs[i].To,n=to-from;
                if(k==i) shapes[k]=new Shape {First=y*w+from,Left=from,Top=y,Right=to,Bottom=y};
                shapes[k].Count+=n;
                shapes[k].SumX+=(from+to-1L)*n/2;
                shapes[k].SumY+=(long)y*n;
                if(from<shapes[k].Left) shapes[k].Left=from;
                if(to>shapes[k].Right) shapes[k].Right=to;
                shapes[k].Bottom=y;
            }
            int best=-1,rival=-1;
            for(int i=0;i<count;i++)
            {
                if((i&4095)==0) cancel.ThrowIfCancellationRequested();
                if(shapes[i].Count<rule.min) continue;
                if(best<0 || shapes[i].Count>shapes[best].Count) { rival=best; best=i; }
                else if(rival<0 || shapes[i].Count>shapes[rival].Count) rival=i;
            }
            var spots=new List<Spot>();
            if(best>=0) spots.Add(Center(runs,root,best,shapes[best],r));
            if(rival>=0 && shapes[rival].Count*2L>=shapes[best].Count) spots.Add(Center(runs,root,rival,shapes[rival],r));
            return spots;
        }
        static int Root(int[] root,int i)
        {
            while(root[i]!=i) i=root[i]=root[root[i]];
            return i;
        }
        // Its centroid, or the nearest real pixel of a concave or hollow shape.
        static Spot Center(Run[] runs,int[] root,int id,Shape s,Rectangle r)
        {
            int cx=(int)(s.SumX/s.Count),cy=(int)(s.SumY/s.Count);
            var spot=new Spot {X=r.X+cx,Y=r.Y+cy,Area=s.Count,
                Box=new Rectangle(r.X+s.Left,r.Y+s.Top,s.Right-s.Left,s.Bottom-s.Top+1)};
            if(s.Count==(long)spot.Box.Width*spot.Box.Height) return spot;
            int distance=int.MaxValue;
            for(int i=id;i<runs.Length;i++)
            {
                if((i&4095)==0) Session.ScanCancellation.ThrowIfCancellationRequested();
                if(root[i]!=id) continue;
                int x=Math.Max(runs[i].From,Math.Min(cx,runs[i].To-1)),d=Math.Abs(x-cx)+Math.Abs(runs[i].Row-cy);
                if(d>=distance) continue;
                distance=d; spot.X=r.X+x; spot.Y=r.Y+runs[i].Row;
            }
            return spot;
        }

        public static object Watch(Map a,List<object> results)
        {
            bool byFrame=a.ContainsKey("frame");
            if (byFrame) RequireFrame(a);
            var baseline=byFrame ? snapshot : mark;
            if (baseline==null) throw new Exception("Use mark before the action, or watch the latest frame.");
            if (!byFrame) mark=null;
            var region=baseline.Area;
            string output=Opt.Str(a,"output","shot");
            int ms=Opt.Num(a,"ms",50,5000,2000);
            int settle=Opt.Num(a,"settle",0,750,Math.Min(150,ms/2));
            int pad=Opt.Num(a,"pad",0,500,48);
            long since=0;
            Changes previous=null;
            bool inspected=false;
            bool waitForText=output=="ocr" && Opt.Str(a,"title","").Length!=0;
            var clock=Stopwatch.StartNew();
            long after=Stopwatch.GetTimestamp();
            DwmFlush();
            using (var buffer=new FrameBuffer(region.Box.Size))
            {
                var poll=new Changes.Poll(region.Box.Size,region.Box.Location);
                while (true)
                {
                    region.Acquire(buffer,false,false,after,forFrame:output=="shot");
                    var current=buffer.Image;
                    var next=poll.Sample(current);
                    var diff=baseline.Grid.Diff(next);
                    if (diff.IsEmpty) previous=null;
                    else
                    {
                        if (previous==null || previous.HasChanges(next))
                        {
                            since=clock.ElapsedMilliseconds;
                            inspected=false;
                        }
                        previous=next;
                        if (!inspected && clock.ElapsedMilliseconds-since >= settle)
                        {
                            if(output=="regions")
                            {
                                region.Check();
                                var view=byFrame ? pixels : current.Size;
                                var boxes=baseline.Grid.Regions(next,view);
                                var union=Rectangle.FromLTRB((int)((long)diff.Left*view.Width/current.Width),
                                    (int)((long)diff.Top*view.Height/current.Height),
                                    (int)Math.Ceiling(diff.Right*(double)view.Width/current.Width),
                                    (int)Math.Ceiling(diff.Bottom*(double)view.Height/current.Height));
                                results.Add(new {changed=true,waitedMs=clock.ElapsedMilliseconds,regions=boxes,
                                    box=Desktop.Box(union),bounds=Desktop.Box(new Rectangle(region.Box.X+diff.X,region.Box.Y+diff.Y,diff.Width,diff.Height))});
                                return null;
                            }
                            var details=new {changed=true,waitedMs=clock.ElapsedMilliseconds,
                                bounds=Desktop.Box(new Rectangle(region.Box.X+diff.X,region.Box.Y+diff.Y,diff.Width,diff.Height))};
                            if (output=="none") { results.Add(details); return null; }
                            var full=new Rectangle(Point.Empty,current.Size);
                            diff.Inflate(pad,pad);
                            diff.Intersect(full);
                            if (Opt.Str(a,"crop","changed")=="full" || diff.Width*(long)diff.Height >= .75*current.Width*current.Height)
                                diff=full;
                            var area=new Region(region,new Rectangle(region.Box.X+diff.X,region.Box.Y+diff.Y,diff.Width,diff.Height));
                            using (var part=diff==full?null:current.Clone(diff,PixelFormat.Format24bppRgb))
                            {
                                area.Check();
                                if (output=="shot")
                                {
                                    results.Add(details);
                                    return Encode(a,area,part ?? current,false,part==null ? next : null,buffer:part==null ? buffer : null);
                                }
                                var reading=ReadText.Read(part ?? current,area.Box,a);
                                area.Check();
                                if (!waitForText || reading.lines.Count!=0)
                                {
                                    results.Add(details); results.Add(reading); return null;
                                }
                                // A hover or intermediate loading state can settle before the answer.
                                // Only retry recognition when the pixels change again.
                                inspected=true;
                            }
                        }
                    }
                    long now=clock.ElapsedMilliseconds;
                    long remaining=ms-now;
                    if (remaining<=0) break;
                    long delay=previous==null ? 45 : 30;
                    if(previous!=null && !inspected) delay=Math.Min(delay,Math.Max(0,since+settle-now));
                    Session.Pause((int)Math.Min(remaining,delay));
                }
            }
            if (waitForText)
            {
                results.Add(new {changed=previous!=null,matched=false,waitedMs=clock.ElapsedMilliseconds});
                throw new TimeoutException("Expected OCR text did not appear before timeout. Inspect before continuing. Do not repeat the action.");
            }
            results.Add(new {changed=false, waitedMs=clock.ElapsedMilliseconds});
            throw new TimeoutException("No stable visible change before timeout. Inspect before continuing. Do not repeat the action.");
        }

        // Owned by one batch, solely for a client shot immediately after a
        // foreground wait. The final quiet sample and its grid describe the
        // same pixels. Never cache these between requests or save them as PNG.
        internal sealed class Settled : IDisposable
        {
            internal readonly Region Area;
            internal readonly Changes Grid;
            internal FrameBuffer Buffer;
            readonly long captured;
            internal Settled(Region area,FrameBuffer buffer,Changes grid,long time)
            {
                Area=area; Buffer=buffer; Grid=grid; captured=time;
            }
            internal bool Matches(Map a)
            {
                if(Buffer==null || !a.ContainsKey("window") || a.ContainsKey("control") ||
                   Opt.Str(a,"crop","full")!="client" || Desktop.Window(a)!=Area.Target) return false;
                Area.Check();
                if(Desktop.IsSettling(Area.Target,Area.Pid))
                    throw new Exception("Window changed after settling. Inspect before continuing.");
                // Recompute the crop for a clipped or resized client. A delayed
                // consumer must also sample again even in the same batch.
                return Desktop.Client(Area.Target)==Area.Box &&
                       Stopwatch.GetTimestamp()-captured<=Stopwatch.Frequency/60;
            }
            public void Dispose()
            {
                if(Buffer!=null) { Buffer.Dispose(); Buffer=null; }
            }
        }

        // Foreground can return before the app finishes painting an import or
        // dismissing a dialog. Observe locally without consuming a mark or frame.
        public static Settled Settle(IntPtr host,int ms,int quiet,bool beforeShot=false)
        {
            if(quiet<=0) return null;
            var clock=Stopwatch.StartNew();
            long after=Stopwatch.GetTimestamp();
            var area=new Region(new Map{{"window",host.ToInt32()},{"crop","client"}},true);
            Changes previous=null;
            long since=0;
            var buffer=new FrameBuffer(area.Box.Size);
            try
            {
                var poll=new Changes.Poll(area.Box.Size,area.Box.Location);
                while(true)
                {
                    area.Check();
                    Changes next=null;
                    long captured=0;
                    if(!Desktop.IsSettling(host,area.Pid))
                    {
                        area.Acquire(buffer,false,false,after,forFrame:beforeShot);
                        captured=Stopwatch.GetTimestamp();
                        next=poll.Sample(buffer.Image);
                        if(Desktop.IsSettling(host,area.Pid)) next=null;
                    }
                    long now=clock.ElapsedMilliseconds;
                    if(next==null || previous==null || previous.HasChanges(next))
                        since=now;
                    else if(now-since>=quiet && Desktop.Foreground()==host)
                    {
                        if(!beforeShot) return null;
                        var result=new Settled(area,buffer,next,captured);
                        buffer=null; // Ownership moves to Session.Execute until its finally block.
                        return result;
                    }
                    if(now>=ms) break;
                    previous=next;
                    // Confirm the quiet interval at its deadline rather than
                    // sleeping through it for another entire polling period.
                    long delay=next==null ? 40 : Math.Min(40,Math.Max(1,since+quiet-now));
                    Session.Pause((int)Math.Min(ms-now,delay));
                }
            }
            finally { if(buffer!=null) buffer.Dispose(); }
            throw new TimeoutException("Window did not settle. Inspect the current result before continuing.");
        }

        // What a wait for calm pixels saw. An aborted wait proves nothing.
        internal sealed class SettleResult
        {
            internal bool Settled,Changed;
            internal long ElapsedMs;
            internal int Changes;
            internal string Source="dxgi",Aborted; // cancelled, display or window
            internal Map Row()
            {
                return new Map{{"settled",Settled},{"changed",Changed},{"elapsedMs",ElapsedMs},{"changes",Changes},{"source",Source}};
            }
        }

        // Unlike PNG export, a diff or settled shot can include non-client
        // pixels. Guard exactly the box about to be read.
        static bool ClearView(IntPtr window,int pid,Rectangle box,bool settling=false,List<Desktop.PopupLayer> layers=null)
        {
            var active=Desktop.Foreground();
            bool front=Desktop.ProcessOf(window)==pid && (active==window || Desktop.Transient(active,window)) && Desktop.IsWindowEnabled(window);
            if(front && (Desktop.ActivePopup(window)!=IntPtr.Zero ||
               Desktop.CoveringWindow(window,box,layers:layers ?? new List<Desktop.PopupLayer>())!=IntPtr.Zero))
            {
                if(settling) throw new Exception("The window was covered during settle. Inspect the obstruction before retrying.");
                return false;
            }
            if(front && Desktop.Foreground()==active && Desktop.ProcessOf(window)==pid) return true;
            if(settling) throw new Exception("The foreground window or its owner changed during settle. Inspect the window.");
            return false;
        }

        // Return as soon as a client stops changing. Before its first change,
        // allow minChangeMs for a reaction to begin. Read only: no input, focus,
        // frame, mark or cached image depends on this wait.
        internal static SettleResult WaitForSettle(IntPtr hwnd,int pid,int minChangeMs,int stableMs,int maxMs,
                                                   Func<bool> isCancelled,Func<bool> isWindowAlive)
        {
            return WaitForSettle(delegate { return Desktop.Client(hwnd); },minChangeMs,stableMs,maxMs,isCancelled,isWindowAlive,
                                 box=>ClearView(hwnd,pid,box,true));
        }
        internal static SettleResult WaitForSettle(Func<Rectangle> view,int minChangeMs,int stableMs,int maxMs,
                                                   Func<bool> isCancelled,Func<bool> isWindowAlive,Action<Rectangle> guard=null)
        {
            const int poll=16;
            minChangeMs=Math.Max(0,Math.Min(3000,minChangeMs));
            stableMs=Math.Max(40,Math.Min(1000,stableMs));
            maxMs=Math.Max(100,Math.Min(15000,maxMs));
            var clock=Stopwatch.StartNew();
            var result=new SettleResult();
            int display=Session.DisplayRevision;
            var box=Rectangle.Empty;
            FrameBuffer buffer=null;
            int[] row=null;
            // Calm counts from the last change, or from a sample that had
            // nothing to compare with. Zero for seq means no DXGI baseline.
            long calmFrom=0,seq=0;
            ulong signature=0;
            bool hashed=false;
            try
            {
                while(true)
                {
                    if(isCancelled()) result.Aborted="cancelled";
                    else if(display<0 || Session.DisplayRevision!=display) result.Aborted="display";
                    else if(!isWindowAlive()) result.Aborted="window";
                    if(result.Aborted!=null) break;

                    // This sample vouches for calm only until just before it.
                    long now=clock.ElapsedMilliseconds;
                    Rectangle next;
                    try { next=Rectangle.Intersect(SystemInformation.VirtualScreen,view()); }
                    catch(Exception) { next=Rectangle.Empty; }
                    if(next.Width<=0 || next.Height<=0) { result.Aborted="window"; break; }
                    bool changed=!box.IsEmpty && next!=box,compared=false;
                    if(next!=box)
                    {
                        box=next;
                        seq=0;
                        hashed=false;
                        if(buffer!=null) { buffer.Dispose(); buffer=null; }
                    }

                    if(guard!=null) guard(box);
                    bool hit=false,live=false,based=seq!=0;
                    // Overlays in the image animate forever. Only the pixel
                    // comparison can leave them out.
                    if(!ShowsHalo(box)) DxgiCapture.ProbeChange(box,ref seq,out hit,out live);
                    else seq=0;
                    if(live && based) { compared=true; changed|=hit; }
                    // Without DXGI, or once more while handing over to it, so
                    // that no change can fall between the two sources.
                    if(!live || hashed)
                    {
                        result.Source="gdi";
                        try
                        {
                            if(buffer==null) buffer=new FrameBuffer(box.Size);
                            buffer.Acquire(box,true,0);
                            ulong value=Signature(buffer.Image,box,ref row);
                            if(hashed) { compared=true; changed|=value!=signature; }
                            signature=value;
                            hashed=!live;
                        }
                        catch(ExternalException) { hashed=compared=false; }
                    }

                    if(guard!=null) guard(box);
                    long after=clock.ElapsedMilliseconds;
                    if(changed) result.Changes++;
                    if(changed || !compared) calmFrom=after;
                    long quiet=calmFrom+stableMs;
                    if(result.Changes==0) quiet=Math.Max(quiet,minChangeMs);
                    if(now>=quiet || after>=maxMs)
                    {
                        // A still view can also run out of time to react.
                        result.Settled=now-calmFrom>=stableMs;
                        break;
                    }
                    // Sleep until the next poll or verdict. Leave the display
                    // some air after a slow GDI copy.
                    long rest=Math.Max(poll/2,poll-(after-now));
                    Thread.Sleep((int)Math.Max(1,Math.Min(rest,Math.Min(quiet,maxMs)-after)));
                }
            }
            catch(OperationCanceledException) { result.Aborted="cancelled"; }
            finally { if(buffer!=null) buffer.Dispose(); }
            result.Changed=result.Changes>0;
            result.ElapsedMs=clock.ElapsedMilliseconds;
            return result;
        }

        static bool ShowsHalo(Rectangle box)
        {
            var halo=Session.HaloBounds;
            if(halo!=null) foreach(var edge in halo) if(edge.IntersectsWith(box)) return true;
            return false;
        }

        // Include every row, even a one-pixel progress bar between scan lines.
        static ulong Signature(Bitmap image,Rectangle box,ref int[] row)
        {
            ulong hash=14695981039346656037UL;
            var halo=Session.HaloBounds;
            using(var raster=new Raster(image))
            {
                int size=raster.Bytes,bytes=box.Width*size,words=(bytes+3)/4;
                if(row==null || row.Length<words) row=new int[words];
                for(int y=0;y<box.Height;y++)
                {
                    Marshal.Copy(raster.Row(0,y),row,0,words);
                    // Ignore stride padding and only the actual halo bytes.
                    // A word can also contain a neighboring 24-bit pixel.
                    row[words-1]&=unchecked((int)(uint.MaxValue>>((words*4-bytes)*8)));
                    if(halo!=null) foreach(var edge in halo)
                    {
                        if(box.Y+y<edge.Top || box.Y+y>=edge.Bottom) continue;
                        int from=Math.Max(0,edge.Left-box.X)*size,to=Math.Min(box.Width,edge.Right-box.X)*size;
                        while(from<to && (from&3)!=0) Buffer.SetByte(row,from++,0);
                        while(from<to && (to&3)!=0) Buffer.SetByte(row,--to,0);
                        if(to>from) Array.Clear(row,from/4,(to-from)/4);
                    }
                    for(int i=0;i<words;i++) hash=unchecked((hash^(uint)row[i])*1099511628211UL);
                }
            }
            return hash;
        }

        static void RequireForeground(Region area)
        {
            area.Check();
            if(area.Target==IntPtr.Zero || Desktop.Foreground()!=area.Target || Desktop.Client(area.Target)!=area.Box)
                throw new Exception("PNG needs the whole visible client area of the foreground window.");
            CheckUncovered(area,true);
        }

        // GDI+ Clone alone can still reference the external DIB. A raw BitBlt
        // bypasses copy-on-write. Keep independent pixels for consumers that
        // can outlive the lease (retained frame and asynchronous clipboard).
        [DllImport("kernel32.dll",EntryPoint="RtlMoveMemory")]
        static extern void CopyMemory(IntPtr to,IntPtr from,UIntPtr length);
        static Bitmap Detached(Bitmap image)
        {
            var box=new Rectangle(Point.Empty,image.Size);
            var copy=new Bitmap(box.Width,box.Height,PixelFormat.Format24bppRgb);
            try
            {
                var src=image.LockBits(box,ImageLockMode.ReadOnly,copy.PixelFormat);
                try
                {
                    var dst=copy.LockBits(box,ImageLockMode.WriteOnly,copy.PixelFormat);
                    try
                    {
                        // Most of the time goes to the first touch of new memory.
                        int bands=Raster.Bands(box.Size,box.Height);
                        Raster.Each(bands,i=>
                        {
                            int top=(int)((long)box.Height*i/bands),rows=(int)((long)box.Height*(i+1)/bands)-top;
                            if(src.Stride==dst.Stride && src.Stride>0)
                                CopyMemory(IntPtr.Add(dst.Scan0,top*dst.Stride),IntPtr.Add(src.Scan0,top*src.Stride),(UIntPtr)((long)src.Stride*(rows-1)+box.Width*3));
                            else for(int row=top;row<top+rows;row++)
                                CopyMemory(IntPtr.Add(dst.Scan0,row*dst.Stride),IntPtr.Add(src.Scan0,row*src.Stride),(UIntPtr)(box.Width*3));
                        });
                    }
                    finally { copy.UnlockBits(dst); }
                }
                finally { image.UnlockBits(src); }
                return copy;
            }
            catch { copy.Dispose(); throw; }
        }
        static void CopyBitmapToClipboard(Bitmap bmp, Action onDispatch)
        {
            var clone=Detached(bmp);
            ClipboardWriter.Write(delegate { return clone; },null,null,onDispatch,clone);
        }

        static string SavePng(Region area,Bitmap full)
        {
            using(var png=new MemoryStream())
            {
                full.Save(png,ImageFormat.Png);
                var folder=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Slop","Captures");
                Directory.CreateDirectory(folder);
                string path=Path.Combine(folder,Guid.NewGuid().ToString("N")+".png");
                RequireForeground(area);
                using(var file=new FileStream(path,FileMode.CreateNew,FileAccess.Write,FileShare.None))
                    png.WriteTo(file);
                return path;
            }
        }

        // A lookup starts with a private identity check, followed by a fresh
        // task scan. No image is delivered or usable for pointer coordinates.
        static object LookupGuard(Map a, bool changed)
        {
            if (!(a["lookupGuard"] is bool) || !(bool)a["lookupGuard"] ||
                !a.ContainsKey("window") || !a.ContainsKey("lookPid") || Opt.Str(a,"crop","")!="client" ||
                a.Keys.Any(k=>k!="op" && k!="window" && k!="lookPid" && k!="lookTitle" &&
                              k!="crop" && k!="lookupGuard" && k!="max"))
                throw new Exception("Expected a guarded client lookup.");
            Opt.Num(a,"max",128,4096,1024);
            var area=new Region(a,changed);
            // A change during a PID, title or bounds read also invalidates
            // the client. Check the foreground and client after each scan.
            for(int pass=0;pass<2;pass++)
            {
                area.Check();
                if(Desktop.Foreground()!=area.Target || !Desktop.IsWindowEnabled(area.Target) ||
                   Desktop.ActivePopup(area.Target)!=IntPtr.Zero || Area(a,area)!=area.Box)
                    throw new Exception("The foreground client changed during lookup. Inspect again.");
                area.CheckClient();
            }
            return new {lookupGuard=++frame,window=area.Target.ToInt64(),pid=area.Pid,
                        bounds=Desktop.Box(area.Bounds),client=Desktop.Box(area.Box)};
        }

        public static object Take(Map a, bool changed,List<object> results,Settled settled=null,Desktop.WindowIdentity? verified=null,
                                  Action onDispatch=null,Region settleTarget=null)
        {
            // Even a failed private lookup invalidates the old image.
            // Mark/Watch baselines are separate from coordinate frames.
            bool lookup=a.ContainsKey("lookupGuard"), evidence=a.ContainsKey("uncovered");
            bool diff=Opt.Diff(a),zoom=a.ContainsKey("zoom");
            if(!diff && !zoom) fullFrame=0;
            if(lookup || evidence)
            {
                ClearSnapshot();
                Desktop.ForgetFrame();
                if(zoom) throw new ArgumentException("Use zoom without lookupGuard or uncovered.");
                if(diff) throw new ArgumentException("Use diff without lookupGuard or uncovered.");
            }
            if(evidence && (!(a["uncovered"] is bool) || !(bool)a["uncovered"] ||
               settled!=null || Live.Active || Opt.Str(a,"crop","")!="client" ||
               !a.ContainsKey("window") || !a.ContainsKey("lookPid") ||
               a.Keys.Any(k=>k!="op" && k!="window" && k!="lookPid" && k!="lookTitle" &&
                             k!="crop" && k!="uncovered" && k!="max")))
                throw new Exception("Expected guarded client evidence.");
            if(lookup)
            {
                if(settled!=null || Live.Active) throw new Exception("A lookup needs a snapshot session.");
                results.Add(LookupGuard(a,changed));
                return null;
            }
            if(zoom)
            {
                if(settled!=null) settled.Dispose();
                return TakeZoom(a,changed,settleTarget);
            }
            bool save=a.ContainsKey("png") && (bool)a["png"];
            bool copy=a.ContainsKey("copyToClipboard") && (bool)a["copyToClipboard"];
            if(settled!=null)
            {
                if(!save && !copy && !diff && settled.Matches(a))
                    return EncodeShot(a,settled.Area,settled.Buffer.Image,settled.Buffer,settled.Grid);
                settled.Dispose();
            }
            long after=changed ? Stopwatch.GetTimestamp() : 0;
            var area=ShotArea(a,changed,verified);
            var client=area;
            if(save && copy && (a.ContainsKey("control") || a.ContainsKey("x")))
            {
                // Guard the entire foreground client even when exporting a subset.
                var target=area.Target==IntPtr.Zero ? Desktop.Foreground() : area.Target;
                client=new Region(new Map{{"window",target.ToInt32()},{"crop","client"}},false);
                if(!client.Box.Contains(area.Box))
                    throw new Exception("PNG crop must be inside the foreground client.");
            }
            using (var buffer=new FrameBuffer(area.Box.Size))
            {
                if(save) RequireForeground(client);
                area.Acquire(buffer,evidence,save || copy || evidence,after,forFrame:true,settleTarget:settleTarget,diff:diff);
                Func<Region,Bitmap,object> deliver=(view,image)=>
                {
                    if(save || copy)
                    {
                        var result=new Map{{"width",image.Width},{"height",image.Height}};
                        if(save)
                        {
                            RequireForeground(client);
                            result["png"]=SavePng(client,image);
                        }
                        if(copy)
                        {
                            CopyBitmapToClipboard(image,onDispatch);
                            result["clipboardCopied"]=true;
                        }
                        results.Add(result);
                    }
                    return EncodeShot(a,view,image,buffer);
                };
                return diff ? Difference(a,area,buffer,deliver) : deliver(area,buffer.Image);
            }
        }

        const int ZoomLimit=1600;
        static Region ZoomArea(Map a,bool changed)
        {
            if(a.ContainsKey("diff") || a.ContainsKey("diffPad") || a.ContainsKey("png") || a.ContainsKey("copyToClipboard") ||
               a.ContainsKey("pad") || Opt.Str(a,"crop","client")!="client" ||
               a.ContainsKey("control") || a.ContainsKey("display") || a.ContainsKey("x") ||
               a.ContainsKey("y") || a.ContainsKey("w") || a.ContainsKey("h"))
                throw new ArgumentException("Use zoom on the client without diff, export, display, control, padding or x/y/w/h.");
            var box=Opt.Box(a,"zoom",16,nonNegativeOrigin:true);
            if(fullFrame==0 || snapshot==null || seen==null)
                throw new ArgumentException("Zoom needs a delivered, unobstructed full client shot. Take one full {op:\"shot\"} first, then pass zoom:[x,y,w,h] in that frame's coordinates.");
            int id=Opt.Num(a,"frame",1,int.MaxValue,fullFrame);
            if((id!=fullFrame && id!=frame) || (a.ContainsKey("window") && Opt.Num(a,"window",1,int.MaxValue)!=fullOwner.ToInt32()))
                throw new ArgumentException("Stale screenshot. Use the same window and current fullFrame for zoom.");
            if(a.ContainsKey("lookPid") || a.ContainsKey("lookTitle"))
                throw new ArgumentException("Use zoom separately from a guarded lookup.");

            // Clip in delivered coordinates first. Round outwards in physical
            // pixels and limit the extent, never resample a loupe image.
            long x=box.X,y=box.Y;
            long right=Math.Min(fullPixels.Width,x+box.Width);
            long bottom=Math.Min(fullPixels.Height,y+box.Height);
            if(right<=x || bottom<=y) throw new ArgumentException("Zoom is outside the full frame.");
            int left=(int)(x*fullSource.Width/fullPixels.Width);
            int top=(int)(y*fullSource.Height/fullPixels.Height);
            int w=(int)((right*fullSource.Width+fullPixels.Width-1)/fullPixels.Width)-left;
            int h=(int)((bottom*fullSource.Height+fullPixels.Height-1)/fullPixels.Height)-top;
            var crop=new Rectangle(fullSource.X+left,fullSource.Y+top,Math.Min(ZoomLimit,w),Math.Min(ZoomLimit,h));
            if(changed) DwmFlush();
            return new Region(seen.Area,crop,zoom:true);
        }
        static object TakeZoom(Map a,bool changed,Region settleTarget)
        {
            long after=changed ? Stopwatch.GetTimestamp() : 0;
            var area=ZoomArea(a,changed);
            var options=new Map(a);
            options["max"]=ZoomLimit;
            try
            {
                using(var buffer=new FrameBuffer(area.Box.Size))
                {
                    area.Acquire(buffer,false,false,after,forFrame:true,settleTarget:settleTarget);
                    // Publish just the coordinate frame. Leave Seen's full
                    // comparison pixels, presentation and DXGI sequence alone.
                    var reply=Row(Encode(options,area,buffer.Image,false,showGrid:Opt.Flag(a,"grid"),buffer:buffer));
                    RequireFrame(new Map{{"frame",frame}});
                    var box=area.Box;
                    reply["zoom"]=true;
                    reply["zoomBounds"]=new[]{box.X-fullSource.X,box.Y-fullSource.Y,box.Width,box.Height};
                    reply["fullBounds"]=new[]{0,0,fullSource.Width,fullSource.Height};
                    reply["fullFrame"]=fullFrame;
                    return reply;
                }
            }
            catch(ArgumentException) { throw; }
            catch
            {
                ClearSnapshot();
                InvalidateDiff();
                throw;
            }
        }

        // Only an actual shot can seed or advance the caller's diff. Internal
        // observations also publish coordinate frames, but deliver no image.
        static object EncodeShot(Map a,Region view,Bitmap image,FrameBuffer buffer,Changes grid=null)
        {
            int before=frame;
            bool diff=Opt.Diff(a);
            var result=Encode(a,view,image,!diff && snapshot!=null && a.ContainsKey("frame") && !a.ContainsKey("x"),
                              grid,Opt.Flag(a,"grid"),buffer);
            if(frame==before || !view.DiffUnobstructed) return result;

            bool client=view.ClientBounds==view.Box && !a.ContainsKey("x") && !a.ContainsKey("control");
            var known=seen;
            // A failed copy must not pass for pixels that the caller has.
            seen=null;
            if((diff && known==null) || (client && (known==null || !known.Matches(view))))
                known=new Seen(view,image,a);
            else if(known!=null) known.Update(view,image,a);
            if(known!=null && known.Updated==frame && (diff || known.Matches(view)) && buffer.Version!=null)
                known.Sequence=buffer.Version.Sequence;
            seen=known;
            if(client && seen!=null && seen.Frame==frame && seen.Matches(view))
            {
                fullOwner=owner;
                fullOwnerPid=ownerPid;
                fullOwnerBounds=ownerBounds;
                fullClientBounds=view.ClientBounds.Value;
                fullSource=source;
                fullLayers=view.Layers;
                fullPixels=pixels;
                fullDisplayRevision=Session.DisplayRevision;
                if(fullDisplayRevision>=0) fullFrame=frame;
            }
            return result;
        }

        // The delivered pixels of one verified window area, in BGRX.
        sealed class Seen
        {
            internal readonly Region Area;
            readonly int display=Session.DisplayRevision;
            readonly int[] pixels;
            // The DXGI image these pixels equal, or zero if there is none.
            internal long Sequence;
            // The latest frame id that updated them.
            internal int Updated;
            // The latest delivered frame of this area and what it showed.
            internal int Frame;
            internal Rectangle Shown;
            internal Size View;

            bool som,grid,marks;
            internal Seen(Region area,Bitmap image,Map options)
            {
                Area=area;
                pixels=new int[checked(area.Box.Width*area.Box.Height)];
                Update(area,image,options);
            }
            internal bool SameWindow(Region other)
            {
                return other.Target==Area.Target && other.Pid==Area.Pid && other.Bounds==Area.Bounds &&
                    other.ClientBounds==Area.ClientBounds && other.LookTitle==Area.LookTitle && display==Session.DisplayRevision;
            }
            internal bool Matches(Region other) { return SameWindow(other) && other.Box==Area.Box; }
            internal bool NeedsAnnotation(Map a)
            {
                return (Opt.Flag(a,"som") && !som) || (Opt.Flag(a,"grid") && !grid) ||
                    (Opt.Flag(a,"marks") && (!marks || a.ContainsKey("boxes")));
            }
            internal void RenewFrame()
            {
                Frame=frame;
                som=false; // A new coordinate frame has no numbered target table.
            }
            // Call after the frame was published.
            internal void Update(Region view,Bitmap image,Map options)
            {
                if(!SameWindow(view) || !Area.Box.Contains(view.Box)) return;
                var box=view.Box;
                using(var raster=new Raster(image))
                {
                    int bands=Raster.Bands(box.Size,box.Height);
                    Raster.Each(bands,i=>Copy(raster,view.Box.Location,Band(box,i,bands)));
                }
                Updated=frame;
                Sequence=0;
                Frame=frame; Shown=source; View=Capture.pixels;
                som=Opt.Flag(options,"som");
                grid=Opt.Flag(options,"grid");
                marks=Opt.Flag(options,"marks") && !options.ContainsKey("boxes");
            }
            static Rectangle Band(Rectangle r,int i,int bands)
            {
                return Rectangle.FromLTRB(r.Left,r.Top+(int)((long)r.Height*i/bands),r.Right,r.Top+(int)((long)r.Height*(i+1)/bands));
            }
            int Index(int x,int y) { return (y-Area.Box.Top)*Area.Box.Width+x-Area.Box.Left; }

            void Copy(Raster image,Point origin,Rectangle part)
            {
                var row=image.Bytes==4 ? null : new byte[part.Width*3];
                for(int y=part.Top;y<part.Bottom;y++)
                {
                    var from=image.Row(part.Left-origin.X,y-origin.Y);
                    int to=Index(part.Left,y);
                    if(row==null) { Marshal.Copy(from,pixels,to,part.Width); continue; }
                    Marshal.Copy(from,row,0,row.Length);
                    for(int p=0;p<row.Length;p+=3) pixels[to++]=row[p]|row[p+1]<<8|row[p+2]<<16;
                }
            }

            // Exact screen bounds of all pixels in part that differ from image,
            // which shows the whole area. Leave out Slop's own border, if
            // captures contain it.
            internal Rectangle Changed(Bitmap image,Rectangle part)
            {
                var found=Rectangle.Empty;
                using(var raster=new Raster(image)) foreach(var piece in BesideHalo(part))
                {
                    int bands=Raster.Bands(piece.Size,piece.Height);
                    var changed=new Rectangle[bands];
                    Raster.Each(bands,i=>changed[i]=Scan(raster,Band(piece,i,bands)));
                    foreach(var r in changed) if(!r.IsEmpty) found=found.IsEmpty ? r : Rectangle.Union(found,r);
                }
                return found;
            }
            Rectangle Scan(Raster image,Rectangle part)
            {
                int size=image.Bytes,left=part.Width,right=0,top=0,bottom=0;
                byte[] row=null;
                for(int y=part.Top;y<part.Bottom;y++)
                {
                    int at=Index(part.Left,y);
                    var now=image.Row(part.Left-Area.Box.Left,y-Area.Box.Top);
                    if(size==4 && DxgiCapture.memcmp(ref pixels[at],now,(IntPtr)(part.Width*4))==0) continue;
                    if(row==null) row=new byte[part.Width*size];
                    Marshal.Copy(now,row,0,row.Length);
                    // The fourth byte has no meaning.
                    int a=0,b=part.Width-1,p=0;
                    while(a<=b && (((row[p]|row[p+1]<<8|row[p+2]<<16)^pixels[at+a])&0xffffff)==0) { a++; p+=size; }
                    if(a>b) continue;
                    p=b*size;
                    while((((row[p]|row[p+1]<<8|row[p+2]<<16)^pixels[at+b])&0xffffff)==0) { b--; p-=size; }
                    if(right==0) top=y;
                    left=Math.Min(left,a); right=Math.Max(right,b+1); bottom=y+1;
                }
                return right==0 ? Rectangle.Empty : Rectangle.FromLTRB(part.Left+left,top,part.Left+right,bottom);
            }
            static List<Rectangle> BesideHalo(Rectangle part)
            {
                var pieces=new List<Rectangle>{part};
                var halo=Session.HaloBounds;
                if(halo!=null) foreach(var edge in halo)
                    for(int i=pieces.Count-1;i>=0;i--)
                    {
                        var r=pieces[i];
                        var hole=Rectangle.Intersect(r,edge);
                        if(hole.Width<=0 || hole.Height<=0) continue;
                        pieces.RemoveAt(i);
                        foreach(var rest in new[]{Rectangle.FromLTRB(r.Left,r.Top,r.Right,hole.Top),
                            Rectangle.FromLTRB(r.Left,hole.Top,hole.Left,hole.Bottom),
                            Rectangle.FromLTRB(hole.Right,hole.Top,r.Right,hole.Bottom),
                            Rectangle.FromLTRB(r.Left,hole.Bottom,r.Right,r.Bottom)})
                            if(rest.Width>0 && rest.Height>0) pieces.Add(rest);
                    }
                return pieces;
            }
        }
        static Seen seen;

        internal static void InvalidateDiff()
        {
            fullFrame=0;
            seen=null;
            if(snapshot!=null && snapshot.Area.GuardedCrop) ClearSnapshot();
        }
        internal static int LatestFrame { get { return frame; } }
        // A request that fails after its image was published returns no image.
        internal static void Undelivered(int before)
        {
            if(frame>before) ClearSnapshot();
            if(seen!=null && seen.Updated>before) InvalidateDiff();
        }

        // The area of a shot. A diff of the latest frame covers everything that
        // frame was compared with, even if its image showed only the change.
        internal static Region ShotArea(Map a,bool changed,Desktop.WindowIdentity? verified)
        {
            if(a.ContainsKey("zoom")) return ZoomArea(a,changed);
            var area=new Region(a,changed,verified);
            if(seen!=null && area.Target!=IntPtr.Zero && !seen.SameWindow(area)) InvalidateDiff();
            return Opt.Diff(a) && a.ContainsKey("frame") && seen!=null && (seen.Frame==frame || snapshot.Area.Zoom)
                ? new Region(area,seen.Area.Box) : area;
        }
        internal static Map Row(object shot)
        {
            var row=shot as Map;
            if(row!=null) return row;
            row=new Map();
            foreach(var property in shot.GetType().GetProperties()) row[property.Name]=property.GetValue(shot,null);
            return row;
        }

        // The changed pixels with some context, at least 64 wide and high
        // where the area allows it.
        static Rectangle Around(Rectangle changed,int pad,Rectangle area)
        {
            changed.Inflate(pad,pad);
            changed.Intersect(area);
            int w=Math.Max(changed.Width,Math.Min(64,area.Width)),h=Math.Max(changed.Height,Math.Min(64,area.Height));
            return new Rectangle(Math.Max(area.Left,Math.Min(area.Right-w,changed.Left-(w-changed.Width)/2)),
                Math.Max(area.Top,Math.Min(area.Bottom-h,changed.Top-(h-changed.Height)/2)),w,h);
        }
        static Bitmap Cut(Bitmap full,Region area,Rectangle part)
        {
            part.Offset(-area.Box.X,-area.Box.Y);
            return full.Clone(part,full.PixelFormat);
        }

        // Deliver only what changed since the caller's last image of this area,
        // as a frame of its own, or nothing at all.
        static object Difference(Map a,Region area,FrameBuffer buffer,Func<Region,Bitmap,object> deliver)
        {
            int pad=Math.Max(0,Math.Min(300,Opt.Num(a,"diffPad",fallback:48)));
            bool automatic=Equals(a["diff"],"auto");
            var full=buffer.Image;
            long sequence=buffer.Version==null ? 0 : buffer.Version.Sequence,latest;
            var box=area.Box;
            Map reply;
            if(seen!=null && !seen.Matches(area)) InvalidateDiff();
            if(!area.DiffUnobstructed || !MatchesFull(area)) fullFrame=0;
            // Another shot has retired the frame of the last image. Its marks
            // cannot be renewed, so a som shot has to start over.
            bool zoomed=snapshot!=null && snapshot.Area.Zoom;
            bool retired=seen!=null && !zoomed && (snapshot==null || seen.Frame!=frame);
            if(retired && Opt.Flag(a,"som")) seen=null;
            if(seen==null)
            {
                reply=Row(deliver(area,full));
                reply["diff"]=true;
                reply["diffFallback"]="first";
                // The original first-shot reply has only frame. EncodeShot
                // retains that new id for either mode.
                if(automatic && fullFrame==frame) reply["fullFrame"]=frame;
                return reply;
            }
            // Damage only narrows the search. The pixels decide.
            Rectangle search;
            bool overflow;
            if(sequence==0 || !DxgiCapture.TryChangedBounds(box,seen.Sequence,out search,out latest,out overflow)) search=box;
            var changed=search.IsEmpty ? search : seen.Changed(full,search);
            if(changed.IsEmpty)
            {
                if(seen.NeedsAnnotation(a) || (zoomed && (Opt.Flag(a,"som") || Opt.Flag(a,"grid") || Opt.Flag(a,"marks"))))
                {
                    reply=Row(deliver(area,full));
                    reply["diff"]=reply["changed"]=true;
                    reply["diffFallback"]="annotate";
                    if(fullFrame==frame) reply["fullFrame"]=frame;
                    return reply;
                }
                // Give the last image a current id, so its coordinates still work.
                if(retired) using(var part=Cut(full,area,seen.Shown))
                {
                    Publish(new Region(area,seen.Shown,diffCrop:seen.Shown!=box),part,new Changes(part,seen.Shown.Location),seen.View,new byte[0]);
                    seen.RenewFrame();
                }
                seen.Sequence=sequence;
                reply=new Map{{"frame",frame},{"window",area.Target.ToInt64()},{"diff",true},{"changed",false},{"width",0},{"height",0}};
                if(MatchesFull(area)) reply["fullFrame"]=fullFrame;
                return reply;
            }
            var crop=Around(changed,pad,box);
            double share=crop.Width*(double)crop.Height/(box.Width*(double)box.Height);
            bool whole=share>=(automatic ? 0.45 : 0.55);
            using(var part=whole ? null : Cut(full,area,crop))
                reply=Row(whole ? deliver(area,full) : deliver(new Region(area,crop,diffCrop:true),part));
            reply["diff"]=true;
            reply["changed"]=true;
            if(whole)
            {
                reply["diffFallback"]="full";
                if(fullFrame==frame) reply["fullFrame"]=frame;
            }
            else
            {
                if(MatchesFull(area)) reply["fullFrame"]=fullFrame;
                reply["cropBounds"]=new[]{crop.X-box.X,crop.Y-box.Y,crop.Width,crop.Height};
                reply["fullBounds"]=new[]{0,0,box.Width,box.Height};
                reply["savedPixelsPct"]=Math.Round(100*(1-share),1);
            }
            return reply;
        }
        static void GridLabel(Graphics g,Font font,Brush chip,Brush ink,StringFormat format,
                              Size size,int value,bool horizontal)
        {
            string text=value.ToString(System.Globalization.CultureInfo.InvariantCulture);
            SizeF measured=g.MeasureString(text,font);
            int w=(int)Math.Ceiling(measured.Width)+6, h=(int)Math.Ceiling(measured.Height)+2;
            if(w>size.Width || h>size.Height) return;
            int x=horizontal ? Math.Min(value-w/2,size.Width-w) : 0;
            int y=horizontal ? 0 : Math.Min(value-h/2,size.Height-h);
            using(var path=new GraphicsPath())
            {
                path.AddArc(x,y,h,h,90,180);
                path.AddArc(x+w-h,y,h,h,270,180);
                path.CloseFigure();
                g.FillPath(chip,path);
            }
            g.DrawString(text,font,ink,new RectangleF(x,y,w,h),format);
        }

        static void DrawGrid(Bitmap image)
        {
            Size size=image.Size;
            int step=size.Width<500 ? 50 : 100;
            using(var g=Graphics.FromImage(image))
            using(var shadow=new Pen(Color.FromArgb(85,0,0,0)))
            using(var line=new Pen(Color.FromArgb(135,130,240,255)))
            using(var font=new Font("Consolas",12,FontStyle.Bold,GraphicsUnit.Pixel))
            using(var chip=new SolidBrush(Color.FromArgb(190,8,18,28)))
            using(var ink=new SolidBrush(Color.White))
            using(var format=new StringFormat { Alignment=StringAlignment.Center, LineAlignment=StringAlignment.Center })
            {
                // Integer hairlines in frame coordinates. Half steps only mark the edges.
                g.SmoothingMode=SmoothingMode.None;
                for(int x=50;x<size.Width;x+=50)
                {
                    int end=x%step==0 ? size.Height-1 : 7;
                    g.DrawLine(shadow,x+1,0,x+1,end);
                    g.DrawLine(line,x,0,x,end);
                }
                for(int y=50;y<size.Height;y+=50)
                {
                    int end=y%step==0 ? size.Width-1 : 7;
                    g.DrawLine(shadow,0,y+1,end,y+1);
                    g.DrawLine(line,0,y,end,y);
                }
                g.SmoothingMode=SmoothingMode.AntiAlias;
                g.TextRenderingHint=System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
                for(int x=step;x<size.Width;x+=step)
                    GridLabel(g,font,chip,ink,format,size,x,true);
                for(int y=step;y<size.Height;y+=step)
                    GridLabel(g,font,chip,ink,format,size,y,false);
            }
        }

        static void DrawMarks(Bitmap image,Map a,Region area,Changes grid)
        {
            System.Collections.IEnumerable boxes;
            if(a.ContainsKey("boxes")) boxes=(System.Collections.IEnumerable)a["boxes"];
            else
            {
                var prior=mark!=null && mark.Area.Box==area.Box && mark.Area.Target==area.Target &&
                    mark.Area.Pid==area.Pid ? mark : snapshot;
                if(prior==null || prior.Area.Box!=area.Box || prior.Area.Target!=area.Target || prior.Area.Pid!=area.Pid) return;
                boxes=prior.Grid.Regions(grid,image.Size);
            }
            using(var g=Graphics.FromImage(image))
            using(var font=new Font("Segoe UI",13,FontStyle.Bold,GraphicsUnit.Pixel))
            using(var format=new StringFormat {Alignment=StringAlignment.Center,LineAlignment=StringAlignment.Center})
            {
                g.TextRenderingHint=System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
                g.SmoothingMode=SmoothingMode.None;
                var badges=new List<Rectangle>();
                var targets=new List<Rectangle>();
                foreach(object raw in boxes)
                {
                    var box=raw as Map;
                    if(box==null)
                    {
                        var tuple=(System.Collections.IList)raw;
                        box=new Map{{"x",tuple[0]},{"y",tuple[1]},{"w",tuple[2]},{"h",tuple[3]}};
                    }
                    int x=Opt.Num(box,"x",0,image.Width-1),y=Opt.Num(box,"y",0,image.Height-1);
                    int w=Opt.Num(box,"w",1,image.Width-x),h=Opt.Num(box,"h",1,image.Height-y);
                    targets.Add(new Rectangle(x,y,w,h));
                    if(targets.Count==99) break;
                }
                foreach(var target in targets)
                {
                    g.DrawRectangle(Pens.Yellow,target.X,target.Y,target.Width-1,target.Height-1);
                    var badge=PlaceBadge(target,image.Size,badges);
                    badges.Add(badge);
                    int x=badge.X+badge.Width/2,y=badge.Y+badge.Height/2;
                    g.DrawLine(Pens.Yellow,x,y,Math.Max(target.Left,Math.Min(x,target.Right-1)),
                        Math.Max(target.Top,Math.Min(y,target.Bottom-1)));
                }
                // Draw labels last so subsequent boxes and leaders cannot overwrite the digits.
                int id=0;
                foreach(var badge in badges)
                {
                    g.FillRectangle(Brushes.Black,badge);
                    g.DrawRectangle(Pens.Yellow,badge.X,badge.Y,badge.Width-1,badge.Height-1);
                    g.DrawString((++id).ToString(System.Globalization.CultureInfo.InvariantCulture),font,Brushes.White,badge,format);
                }
            }
        }

        static Rectangle PlaceBadge(Rectangle target,Size size,List<Rectangle> used)
        {
            const int w=26,h=20;
            int left=Math.Min(target.Left,size.Width-w),top=Math.Max(0,target.Top-h-1);
            if(size.Width>=w && size.Height>=h)
            {
                // Try progressively wider rings, clamping at the frame edges.
                for(int radius=0;radius<=used.Count+1;radius++)
                for(int dy=-radius;dy<=radius;dy++)
                for(int dx=-radius;dx<=radius;dx++)
                {
                    if(Math.Max(Math.Abs(dx),Math.Abs(dy))!=radius) continue;
                    var candidate=new Rectangle(Math.Max(0,Math.Min(size.Width-w,left+dx*(w+1))),
                        Math.Max(0,Math.Min(size.Height-h,top+dy*(h+1))),w,h);
                    if(!used.Exists(candidate.IntersectsWith)) return candidate;
                }
            }
            throw new Exception("Frame too small for distinct marks. Increase max or use fewer boxes.");
        }

        // Make one verified view the latest coordinate frame.
        static void Publish(Region area,Bitmap full,Changes grid,Size view,byte[] digest)
        {
            if(!area.GuardedCrop) fullFrame=0;
            var next=new Baseline(area,grid);
            // NoteFrame retains only window views of at most ten million pixels.
            using(var retained=area.Target!=IntPtr.Zero && (long)full.Width*full.Height<=10000000 ? Detached(full) : null)
                Desktop.NoteFrame(frame+1,area.Target,area.Pid,area.Bounds,area.Box,retained ?? full);
            lastDigest=digest;
            owner=area.Target;
            ownerBounds=area.Bounds;
            ownerPid=area.Pid;
            snapshot=next;
            source=area.Box;
            pixels=view;
            ++frame;
        }

        [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
        [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
        [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc,IntPtr item);
        [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr item);
        [DllImport("gdi32.dll")] static extern int SetStretchBltMode(IntPtr dc,int mode);
        [DllImport("gdi32.dll")] static extern bool StretchBlt(IntPtr to,int x,int y,int w,int h,IntPtr from,int fx,int fy,int fw,int fh,int rop);

        // Which source pixels one output pixel covers, and how much of each.
        sealed class Cover
        {
            internal readonly int[] First,Weights,Offset;
            // Weights sum to total exactly, so a flat area keeps its color.
            internal Cover(int from,int to,int total)
            {
                First=new int[to];
                Offset=new int[to+1];
                var weights=new List<int>();
                for(int i=0;i<to;i++)
                {
                    long low=(long)i*from,high=low+from;
                    First[i]=(int)(low/to);
                    int given=0;
                    for(long s=First[i];s*to<high;s++)
                    {
                        int sum=(int)(((Math.Min(high,(s+1)*to)-low)*total+from/2)/from);
                        weights.Add(sum-given);
                        given=sum;
                    }
                    Offset[i+1]=weights.Count;
                }
                Weights=weights.ToArray();
            }
        }

        // Average every source pixel by area and sharpen by an eighth, so small
        // text survives. This matches GDI's HALFTONE, which uses only one core.
        // The buffer is no longer needed.
        internal static Bitmap Shrink(Bitmap full,int w,int h,FrameBuffer buffer=null)
        {
            var small=new Bitmap(w,h,PixelFormat.Format24bppRgb);
            try
            {
                var to=small.LockBits(new Rectangle(0,0,w,h),ImageLockMode.WriteOnly,small.PixelFormat);
                try
                {
                    using(var from=new Raster(full))
                    {
                        Cover across=new Cover(from.Size.Width,w,128),down=new Cover(from.Size.Height,h,64);
                        int bands=Raster.Bands(from.Size,h);
                        Raster.Each(bands,i=>Average(from,to,across,down,(int)((long)h*i/bands),(int)((long)h*(i+1)/bands)));
                    }
                }
                finally { small.UnlockBits(to); }
                return small;
            }
            catch { small.Dispose(); throw; }
        }
        static void Average(Raster from,BitmapData to,Cover across,Cover down,int top,int bottom)
        {
            int w=to.Width,held=-1,size=from.Bytes;
            var source=new byte[from.Size.Width*size];
            // One sum holds all three channels, 21 bits each: 8 bits of color,
            // 7 of horizontal and 6 of vertical weight.
            var line=new ulong[w];
            var sum=new ulong[w];
            var output=new byte[w*3];
            byte[] above=null,here=null,spare=null;
            // Each row is written once the one below it is known.
            for(int y=Math.Max(0,top-1);y<=bottom;y++)
            {
                if(y==to.Height) { Sharpen(to,y-1,above ?? here,here,here,output); break; }
                Array.Clear(sum,0,w);
                for(int k=down.Offset[y];k<down.Offset[y+1];k++)
                {
                    int row=down.First[y]+k-down.Offset[y];
                    ulong part=(ulong)down.Weights[k];
                    if(part==0) continue;
                    if(row!=held)
                    {
                        Marshal.Copy(from.Row(0,row),source,0,source.Length);
                        for(int x=0;x<w;x++)
                        {
                            int b=0,g=0,r=0,p=across.First[x]*size;
                            for(int j=across.Offset[x];j<across.Offset[x+1];j++,p+=size)
                            {
                                int weight=across.Weights[j];
                                b+=source[p]*weight; g+=source[p+1]*weight; r+=source[p+2]*weight;
                            }
                            line[x]=(uint)b|(ulong)(uint)g<<21|(ulong)(uint)r<<42;
                        }
                        held=row;
                    }
                    for(int x=0;x<sum.Length;x++) sum[x]+=line[x]*part;
                }
                const ulong half=4096UL|4096UL<<21|4096UL<<42;
                var next=spare ?? new byte[w*3];
                for(int x=0,p=0;x<w;x++,p+=3)
                {
                    ulong v=sum[x]+half;
                    next[p]=(byte)(v>>13); next[p+1]=(byte)(v>>34); next[p+2]=(byte)(v>>55);
                }
                if(y>top) Sharpen(to,y-1,above ?? here,here,next,output);
                spare=above; above=here; here=next;
            }
        }
        static void Sharpen(BitmapData to,int y,byte[] above,byte[] here,byte[] below,byte[] output)
        {
            for(int p=0;p<output.Length;p++)
            {
                int v=here[p],left=p<3 ? v : here[p-3],right=p+3<output.Length ? here[p+3] : v;
                v=(12*v-left-right-above[p]-below[p]+4)>>3;
                output[p]=(byte)(v<0 ? 0 : v>255 ? 255 : v);
            }
            Marshal.Copy(output,0,IntPtr.Add(to.Scan0,y*to.Stride),output.Length);
        }

        static object Encode(Map a,Region area,Bitmap full,bool refresh,Changes grid=null,bool showGrid=false,FrameBuffer buffer=null)
        {
            if(Opt.Flag(a,"som")) return EncodeSom(a,area,full,refresh,grid,buffer);
            Rectangle r=area.Box;
            int max = Opt.Num(a,"max",128,4096,refresh ? Math.Max(pixels.Width,pixels.Height) : 1440);
            double scale = Math.Min(1, max / (double)Math.Max(r.Width,r.Height));
            int w = Math.Max(1,(int)Math.Round(scale * r.Width)), h = Math.Max(1,(int)Math.Round(scale * r.Height));
            bool marks=a.ContainsKey("marks") && (bool)a["marks"];
            // Keep full pristine for change detection and visual memory, even at 1:1.
            using (var small = scale < 1 ? Shrink(full,w,h,buffer) : showGrid || marks ? (Bitmap)full.Clone() : null)
            using (var encoded = new MemoryStream())
            using (var options = new EncoderParameters(1))
            {
                if (showGrid) DrawGrid(small);
                if(marks) DrawMarks(small,a,area,grid=grid ?? new Changes(full,r.Location));
                Session.Check();
                options.Param[0] = new EncoderParameter(Encoder.Quality,(long)Opt.Num(a,"quality",40,95,85));
                (small ?? full).Save(encoded,Jpeg,options);
                if (encoded.Length > 7000000) throw new Exception("Image too large. Reduce max.");
                // Compare encoded views by digest. Visual memory separately keeps
                // at most one bounded foreground source frame.
                byte[] digest;
                using (var sha = new SHA256Cng())
                    digest = sha.ComputeHash(encoded.GetBuffer(),0,(int)encoded.Length);
                area.CheckClient();
                if (refresh && digest.SequenceEqual(lastDigest))
                    return new {frame=frame,window=owner.ToInt64(),bounds=Desktop.Box(r),width=w,height=h,unchanged=true};
                Publish(area,full,grid ?? new Changes(full,r.Location),new Size(w,h),digest);
                return new {frame=frame,window=owner.ToInt64(),guide=Desktop.Guide(owner,ownerPid),bounds=Desktop.Box(r),width=w,height=h,data=Convert.ToBase64String(encoded.GetBuffer(),0,(int)encoded.Length)};
            }
        }
    }
}
