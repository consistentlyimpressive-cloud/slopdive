using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;
using P = System.IntPtr;

namespace Slop
{
    // One duplication and immediate context per output. Only the broker lock
    // reaches D3D. No COM reference or mapped GPU memory escapes Acquire.
    internal static class DxgiCapture
    {
        static readonly object gate=new object();
        // By monitor handle. A Dictionary would box every IntPtr it compares.
        static readonly Dictionary<long,Output> outputs=new Dictionary<long,Output>();
        static readonly Dictionary<long,long> retry=new Dictionary<long,long>();
        static int revision,generation;
        // Only this generation can own a pending open for a given monitor.
        static readonly Dictionary<long,int> opening=new Dictionary<long,int>();
        static long dispatched,barrier;
        static P foreground;
        static int foregroundPid;
        static Rectangle target;
        static DxgiCapture()
        {
            AppDomain.CurrentDomain.ProcessExit+=delegate { Clear(); };
        }
        internal static void Clear()
        {
            lock(gate)
            {
                foreach(var output in outputs.Values) output.Dispose();
                outputs.Clear();
                retry.Clear();
                opening.Clear();
                generation++;
                barrier=0;
                foreground=P.Zero;
                foregroundPid=0;
                target=Rectangle.Empty;
                dispatched=Session.Dispatches;
            }
        }

        // A stamp holds only a bounded damage journal, never a D3D object or
        // pixels. A slow reader, lost device or missing record costs a reread.
        internal sealed class History
        {
            const int Capacity=16;
            static long origin;
            readonly Rectangle[][] damage=new Rectangle[Capacity][];
            // Records of a present that refreshed more than its damage names.
            readonly bool[] partial=new bool[Capacity];
            // Every history counts from its own range, so a sequence of a
            // lost duplication reads as unknown damage in the next one.
            long sequence=Interlocked.Add(ref origin,1L<<32);
            internal Stamp Advance(long present,Rectangle[] changed,bool incomplete=false)
            {
                lock(damage)
                {
                    damage[++sequence%Capacity]=changed;
                    partial[sequence%Capacity]=incomplete;
                    return new Stamp(this,sequence,present);
                }
            }
            // The bounds of all damage inside box after from. False if any of it
            // is unknown. Slop's own border can never be what changed.
            internal bool TryUnion(long from,long to,Rectangle box,Rectangle[] halo,out Rectangle union)
            {
                union=Rectangle.Empty;
                lock(damage)
                {
                    if(from>to || to>sequence || sequence-from>Capacity) return false;
                    for(long i=from+1;i<=to;i++)
                    {
                        var rects=damage[i%Capacity];
                        if(rects==null || partial[i%Capacity]) return false;
                        foreach(var rect in rects)
                        {
                            var part=Rectangle.Intersect(rect,box);
                            if(part.Width<=0 || part.Height<=0 ||
                               (halo!=null && Array.Exists(halo,edge=>edge.Contains(part)))) continue;
                            union=union.IsEmpty ? part : Rectangle.Union(union,part);
                        }
                    }
                    return true;
                }
            }
            internal bool Changed(long from,long to,Rectangle box)
            {
                lock(damage)
                {
                    if(from>to || to>sequence || sequence-from>Capacity) return true;
                    for(long i=from+1;i<=to;i++)
                    {
                        var rects=damage[i%Capacity];
                        if(rects==null) return true;
                        foreach(var rect in rects) if(rect.IntersectsWith(box)) return true;
                    }
                    return false;
                }
            }
        }
        internal sealed class Stamp
        {
            readonly History history;
            readonly long sequence;
            internal readonly long Present;
            internal long Sequence { get { return sequence; } }
            internal Stamp(History history,long sequence,long present)
            {
                this.history=history; this.sequence=sequence; Present=present;
            }
            internal bool ChangedSince(long before,Rectangle screen)
            {
                return before!=sequence && history.Changed(before,sequence,screen);
            }
            internal bool TryUnion(long before,Rectangle screen,Rectangle[] halo,out Rectangle union)
            {
                return history.TryUnion(before,sequence,screen,halo,out union);
            }
            internal bool ChangedSince(Stamp before,Rectangle screen)
            {
                return before!=this && (before==null || before.history!=history ||
                    history.Changed(before.sequence,sequence,screen));
            }
        }

        // Readers pin only while borrowing a bitmap. An overlapping acquisition
        // writes to a new array, so e.g. a preview encoder can never see a tear.
        internal sealed class Surface
        {
            internal readonly int[] Pixels;
            internal int Readers;
            internal Surface(Size size)
            {
                // Allow the final row of an offset view to include stride padding.
                Pixels=new int[checked(size.Width*(size.Height+1))];
            }
        }
        internal sealed class Lease : IDisposable
        {
            readonly Surface surface;
            readonly int offset,stride;
            readonly Size size;
            internal readonly Stamp Version;
            GCHandle pinned;
            Bitmap image;
            bool disposed;
            internal Lease(Surface value,Rectangle bounds,Rectangle box,Stamp version)
            {
                surface=value;
                stride=bounds.Width;
                size=box.Size;
                offset=(box.Top-bounds.Top)*stride+box.Left-bounds.Left;
                Version=version;
                Interlocked.Increment(ref surface.Readers);
            }
            internal Bitmap Image
            {
                get
                {
                    if(disposed) throw new ObjectDisposedException("DXGI lease");
                    if(image==null)
                    {
                        if(!pinned.IsAllocated) pinned=GCHandle.Alloc(surface.Pixels,GCHandleType.Pinned);
                        image=new Bitmap(size.Width,size.Height,stride*4,PixelFormat.Format32bppRgb,
                            pinned.AddrOfPinnedObject()+offset*4);
                    }
                    return image;
                }
            }
            internal void CopyTo(int[] dest)
            {
                if(disposed) throw new ObjectDisposedException("DXGI lease");
                if(size.Width==stride) Array.Copy(surface.Pixels,offset,dest,0,size.Width*size.Height);
                else for(int y=0;y<size.Height;y++)
                    Array.Copy(surface.Pixels,offset+y*stride,dest,y*size.Width,size.Width);
            }
            public void Dispose()
            {
                if(disposed) return;
                disposed=true;
                try { if(image!=null) image.Dispose(); }
                finally
                {
                    if(pinned.IsAllocated) pinned.Free();
                    Interlocked.Decrement(ref surface.Readers);
                }
            }
        }

        [DllImport("user32.dll")] static extern P MonitorFromRect(ref Rect rect,int flags);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(P window,out int pid);
        [DllImport("user32.dll")] static extern P GetThreadDpiAwarenessContext();
        [DllImport("user32.dll")] static extern bool AreDpiAwarenessContextsEqual(P a,P b);
        [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
        static bool Supported()
        {
            // Output coordinates and GDI must both refer to physical pixels.
            try
            {
                return P.Size==8 && Environment.UserInteractive && GetSystemMetrics(0x1000)==0 &&
                    AreDpiAwarenessContextsEqual(GetThreadDpiAwarenessContext(),(P)(-4));
            }
            catch(EntryPointNotFoundException) { return false; }
        }

        // Don't regress to an older duplication image after a forced GDI read.
        internal static void Fence()
        {
            lock(gate) barrier=Stopwatch.GetTimestamp();
        }

        internal struct WindowGuard
        {
            internal P Handle;
            internal int Pid;
            internal long Sequence;
        }

        // An unchanged output can outlive the foreground window or the crop
        // it described. Keep the fence across timeouts and pointer-only polls.
        static bool TrackTarget(Rectangle box,WindowGuard? guard)
        {
            P front=Desktop.Foreground();
            int pid;
            if(front==P.Zero || GetWindowThreadProcessId(front,out pid)==0 || pid==0)
            {
                // Restoring even the previous foreground is another transition.
                front=P.Zero;
                pid=0;
                barrier=Stopwatch.GetTimestamp();
            }
            else if(!target.IsEmpty && (front!=foreground || pid!=foregroundPid || box!=target))
                barrier=Stopwatch.GetTimestamp();
            foreground=front;
            foregroundPid=pid;
            target=box;
            // A known focus loss must abort the read even if focus comes
            // back before a GDI fallback could finish.
            if(guard.HasValue && (front!=guard.Value.Handle || pid!=guard.Value.Pid))
                throw new InvalidOperationException("The foreground window or its owner changed during capture.");
            return front!=P.Zero;
        }

        // Retire every output after a display change. Caller holds the gate.
        static bool Usable(bool settings=true)
        {
            Session.Check();
            int epoch=Session.DisplayRevision;
            if(epoch!=revision) { Clear(); revision=epoch; }
            if(epoch<0 || (settings && Environment.GetEnvironmentVariable("SLOP_NO_DXGI")=="1") || !Supported())
            {
                if(outputs.Count!=0 || opening.Count!=0) Clear();
                return false;
            }
            return true;
        }
        // The one output that shows the whole box, or null. The monitor is
        // known before anything can fail, so the caller can retire it.
        static Output Find(Rectangle box,ref P found,bool open=true)
        {
            Rect rect=new Rect { l=box.Left,t=box.Top,r=box.Right,b=box.Bottom };
            P monitor=MonitorFromRect(ref rect,0);
            long until;
            if(monitor==P.Zero || opening.ContainsKey((long)monitor) ||
               (retry.TryGetValue((long)monitor,out until) && Session.UiTime<until)) return null;
            found=monitor;
            Output output;
            outputs.TryGetValue((long)monitor,out output);
            if(!open && (output==null || !output.Ready)) { Warm(monitor); return null; }
            if(output==null) outputs.Add((long)monitor,output=new Output());
            if(!output.Ready) output.Open(monitor);
            return output.Bounds.Contains(box) ? output : null;
        }
        // Creating a device can take over 100 ms. Do so beside a watch and
        // outside of the gate, which every GDI capture passes as well. Until
        // then readers of that output use GDI, as it allows only one duplication.
        static void Warm(P monitor)
        {
            long key=(long)monitor;
            int current=generation;
            opening.Add(key,current);
            if(!ThreadPool.QueueUserWorkItem(delegate {
                var output=new Output();
                Exception failure=null;
                try { output.Open(monitor); }
                catch(Exception e) { failure=e; }
                lock(gate)
                {
                    int owner;
                    if(current==generation && opening.TryGetValue(key,out owner) && owner==current)
                    {
                        opening.Remove(key);
                        if(failure==null) { Retire(monitor); outputs.Add(key,output); return; }
                        Postpone(monitor,failure);
                    }
                }
                // A stale worker owns only this private output, even on failure.
                output.Dispose();
            })) opening.Remove(key);
        }
        static void Retire(P monitor)
        {
            Output output;
            if(!outputs.TryGetValue((long)monitor,out output)) return;
            outputs.Remove((long)monitor);
            output.Dispose();
        }
        static bool Recoverable(Exception e)
        {
            return e is ExternalException || e is NotSupportedException || e is DllNotFoundException ||
                e is EntryPointNotFoundException || e is BadImageFormatException;
        }

        // For a watch, which leaves the desktop and display guards to its caller.
        static void Postpone(P monitor,Exception e)
        {
            Retire(monitor);
            retry[(long)monitor]=Session.UiTime+(e.HResult==AccessLost || e.HResult==AccessDenied ||
                e.HResult==Disconnected ? 100 : 2000);
        }

        // Caller owns desktop, foreground and geometry guards on both sides.
        // Spanning windows use one BitBlt: independent presents don't describe
        // a single instant across displays. For a guarded shot compare the
        // whole box, as damage metadata can leave out a change. On timeout
        // only a sequence already verified for this window is safe to reuse.
        internal static Lease TryAcquire(Rectangle box,long after=0,WindowGuard? guard=null)
        {
            if(box.Width<=0 || box.Height<=0) return null;
            lock(gate)
            {
                if(!Usable()) return null;
                if(dispatched!=Session.Dispatches)
                {
                    dispatched=Session.Dispatches;
                    barrier=Math.Max(barrier,after>0 ? after : Stopwatch.GetTimestamp());
                }
                if(!TrackTarget(box,guard)) return null;
                P monitor=P.Zero;
                try
                {
                    var output=Find(box,ref monitor);
                    if(output==null) return null;
                    // Many drivers send a pointer shape before the first
                    // desktop image. Release it before the bounded seed retry.
                    bool ignored;
                    var previous=output.Version;
                    if(guard.HasValue && previous!=null) output.Poll(box,out ignored);
                    else output.Poll();
                    if(output.Version==null) output.Poll();
                    var version=output.Version;
                    if(!TrackTarget(box,guard) || version==null || version.Present<=Math.Max(after,barrier)) return null;
                    if(guard.HasValue && version==previous && version.Sequence!=guard.Value.Sequence) return null;
                    return new Lease(output.Shadow,output.Bounds,box,version);
                }
                catch(Exception e)
                {
                    Retire(monitor);
                    if(e.HResult==AccessDenied || e.HResult==Disconnected)
                        throw new InvalidOperationException("Desktop capture access changed. Inspect the desktop again.",e);
                    if(!Recoverable(e)) throw;
                    // Re-enumerate on the next stable request, including after
                    // DXGI_ERROR_ACCESS_LOST and device removal/reset.
                    retry[(long)monitor]=Session.UiTime+(e.HResult==AccessLost ? 100 : 2000);
                    Session.CheckDesktop();
                    Session.CheckDisplay();
                    return null;
                }
            }
        }

        // Tell whether any pixel of screenArea changed since lastSeq. This never
        // waits for a frame or a new device, hands out pixels or moves a barrier.
        // Zero for lastSeq only takes a baseline. Without one output that shows
        // the whole area, available is false, lastSeq returns to zero and the
        // caller must compare pixels of its own.
        internal static void ProbeChange(Rectangle screenArea,ref long lastSeq,out bool changed,out bool available)
        {
            long since=lastSeq;
            changed=available=false;
            lastSeq=0;
            if(screenArea.Width<=0 || screenArea.Height<=0 ) return;
            lock(gate)
            {
                if(!Usable(since==0)) return;
                P monitor=P.Zero;
                try
                {
                    var output=Find(screenArea,ref monitor,false);
                    if(output==null) return;
                    var before=output.Version;
                    bool hit;
                    output.Poll(screenArea,out hit);
                    var version=output.Version;
                    if(version==null) return; // No desktop image yet.
                    available=true;
                    // Use the exact pixel comparison for this present. Only
                    // earlier presents consumed by another reader need the journal.
                    changed=since!=0 && (hit || before==null || before.ChangedSince(since,screenArea));
                    lastSeq=version.Sequence;
                }
                catch(Exception e)
                {
                    Postpone(monitor,e);
                    if(!Recoverable(e)) throw;
                }
            }
        }

        // The bounds of everything that changed inside screenArea after sinceSeq,
        // the sequence of an earlier lease. Unlike ProbeChange, this takes no new
        // image: after an acquisition it covers at least that image. False, with
        // overflow, means that any pixel can differ: the journal no longer
        // reaches back, or its duplication or display is gone.
        internal static bool TryChangedBounds(Rectangle screenArea,long sinceSeq,out Rectangle screenUnion,
                                              out long latestSeq,out bool overflow)
        {
            screenUnion=Rectangle.Empty;
            latestSeq=0;
            overflow=true;
            if(screenArea.Width<=0 || screenArea.Height<=0) return false;
            lock(gate)
            {
                if(!Usable()) return false;
                foreach(var output in outputs.Values)
                {
                    if(output.Version==null || !output.Bounds.Contains(screenArea)) continue;
                    latestSeq=output.Version.Sequence;
                    overflow=!output.Version.TryUnion(sinceSeq,screenArea,Session.HaloBounds,out screenUnion);
                    break;
                }
                return !overflow;
            }
        }

        const int NotFound=unchecked((int)0x887A0002), More=unchecked((int)0x887A0003),
            AccessLost=unchecked((int)0x887A0026), Timeout=unchecked((int)0x887A0027),
            Disconnected=unchecked((int)0x887A0028), AccessDenied=unchecked((int)0x80070005);
        static void Check(int hr) { if(hr<0) throw new COMException("Desktop duplication failed.",hr); }
        static T Method<T>(P p,int slot) where T:class
        {
            if(p==P.Zero) throw new NotSupportedException();
            P fn=Marshal.ReadIntPtr(Marshal.ReadIntPtr(p),slot*P.Size);
            return (T)(object)Marshal.GetDelegateForFunctionPointer(fn,typeof(T));
        }
        static P Query(P p,string guid)
        {
            P q;
            Guid id=new Guid(guid);
            Check(Marshal.QueryInterface(p,ref id,out q));
            return q;
        }
        static void Drop(ref P p) { if(p!=P.Zero) Marshal.Release(p); p=P.Zero; }

        [StructLayout(LayoutKind.Sequential)] struct Rect { internal int l,t,r,b; }
        [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]
        struct OutputDesc
        {
            [MarshalAs(UnmanagedType.ByValTStr,SizeConst=32)] internal string name;
            internal Rect rect;
            internal int attached,rotation;
            internal P monitor;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct FrameInfo
        {
            internal long present,mouse;
            internal int accumulated,coalesced,masked,x,y,visible,bytes,shape;
        }
        [StructLayout(LayoutKind.Sequential)] struct Texture { internal int w,h,levels,array,format,samples,quality,usage,bind,cpu,misc; }
        [StructLayout(LayoutKind.Sequential)] struct Mapping { internal P data; internal int pitch,depth; }
        [StructLayout(LayoutKind.Sequential)] struct Box { internal int l,t,front,r,b,back; }
        delegate int EnumFn(P self,int index,out P value);
        delegate int Describe(P self,out OutputDesc value);
        delegate int Describe1(P self,P dest);
        delegate int Duplicate(P self,P device,out P value);
        delegate int Acquire(P self,int wait,out FrameInfo frame,out P resource);
        delegate int ReleaseFrame(P self);
        delegate int Metadata(P self,int size,P dest,out int count);
        delegate void GetTexture(P self,out Texture desc);
        delegate int CreateTexture(P self,ref Texture desc,P init,out P value);
        delegate void Copy(P self,P to,P from);
        delegate void CopyPart(P self,P to,int sub,int x,int y,int z,P from,int sourceSub,ref Box box);
        delegate int Map(P self,P resource,int sub,int read,int flags,out Mapping m);
        delegate void Unmap(P self,P resource,int sub);
        [DllImport("msvcrt.dll",CallingConvention=CallingConvention.Cdecl)] internal static extern int memcmp(ref int a,P b,P bytes);
        [DllImport("dxgi.dll")] static extern int CreateDXGIFactory1(ref Guid id,out P factory);
        [DllImport("d3d11.dll")] static extern int D3D11CreateDevice(P adapter,int type,P sw,int flags,P levels,int count,int sdk,out P dev,out int level,out P ctx);

        sealed class Output : IDisposable
        {
            P device,context,duplication,stage,metadata;
            int w,h,rotation,capacity;
            bool masked;
            Acquire acquire;
            ReleaseFrame release;
            Metadata dirty,moves;
            Copy copy;
            CopyPart part;
            Map map;
            Unmap unmap;
            readonly History history=new History();
            readonly List<Rectangle> rects=new List<Rectangle>();
            int[] scratch;
            internal Surface Shadow;
            internal Stamp Version;
            internal Rectangle Bounds;
            internal bool Ready { get { return duplication!=P.Zero; } }

            public void Dispose()
            {
                Drop(ref stage); Drop(ref duplication); Drop(ref context); Drop(ref device);
                Marshal.FreeHGlobal(metadata); metadata=P.Zero;
                Shadow=null;
            }
            internal void Open(P monitor)
            {
                Guid factoryId=new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
                P factory=P.Zero,adapter=P.Zero,output=P.Zero,output1=P.Zero;
                Check(CreateDXGIFactory1(ref factoryId,out factory));
                try
                {
                    for(int i=0;;i++)
                    {
                        Drop(ref adapter);
                        int hr=Method<EnumFn>(factory,12)(factory,i,out adapter); // EnumAdapters1
                        if(hr==NotFound) break;
                        Check(hr);
                        for(int j=0;;j++)
                        {
                            Drop(ref output);
                            hr=Method<EnumFn>(adapter,7)(adapter,j,out output); // EnumOutputs
                            if(hr==NotFound) break;
                            Check(hr);
                            OutputDesc d;
                            Check(Method<Describe>(output,7)(output,out d));
                            if(d.attached==0 || d.monitor!=monitor) continue;
                            Bounds=Rectangle.FromLTRB(d.rect.l,d.rect.t,d.rect.r,d.rect.b);
                            rotation=d.rotation;
                            if(rotation<1 || rotation>4) throw new NotSupportedException();
                            CheckColorSpace(output);
                            int level;
                            Check(D3D11CreateDevice(adapter,0,P.Zero,32,P.Zero,0,7,out device,out level,out context));
                            output1=Query(output,"00cddea8-939b-4b83-a340-a685226666cc");
                            Check(Method<Duplicate>(output1,22)(output1,device,out duplication));
                            acquire=Method<Acquire>(duplication,8);
                            release=Method<ReleaseFrame>(duplication,14);
                            dirty=Method<Metadata>(duplication,9);
                            moves=Method<Metadata>(duplication,10);
                            copy=Method<Copy>(context,47);
                            part=Method<CopyPart>(context,46);
                            map=Method<Map>(context,14);
                            unmap=Method<Unmap>(context,15);
                            return;
                        }
                    }
                    throw new NotSupportedException();
                }
                finally { Drop(ref output1); Drop(ref output); Drop(ref adapter); Drop(ref factory); }
            }

            // Legacy duplication always supplies BGRA8. Avoid treating a
            // tone-mapped HDR image as exact SDR colors.
            static void CheckColorSpace(P output)
            {
                Guid id=new Guid("068346e8-aaec-4b84-add7-137f513f77a1");
                P output6;
                if(Marshal.QueryInterface(output,ref id,out output6)<0) return;
                P desc=P.Zero;
                try
                {
                    desc=Marshal.AllocHGlobal(160);
                    Check(Method<Describe1>(output6,27)(output6,desc)); // IDXGIOutput6.GetDesc1
                    if(Marshal.ReadInt32(desc,100)!=0) throw new NotSupportedException();
                }
                finally { Marshal.FreeHGlobal(desc); Drop(ref output6); }
            }

            internal void Poll()
            {
                bool ignored;
                Poll(Rectangle.Empty,out ignored);
            }

            // A verified poll never waits and records only pixels that differ
            // from the last image. DWM also reports damage below windows it
            // leaves out of captures, so Slop's own moving border would keep a
            // still window busy, as would repainting the same content.
            internal void Poll(Rectangle screenArea,out bool hit)
            {
                hit=false;
                bool verify=!screenArea.IsEmpty;
                FrameInfo info;
                P resource,texture=P.Zero;
                int hr=acquire(duplication,Version==null && !verify ? 32 : 0,out info,out resource);
                if(hr==Timeout) return;
                Check(hr);
                try
                {
                    if(info.present==0) return; // Hardware pointer only.
                    if(Version!=null && info.present<=Version.Present) Check(AccessLost);
                    texture=Query(resource,"6f15aaf2-d208-4e89-9ab4-489535d34f9c");
                    if(stage==P.Zero) Setup(texture);
                    rects.Clear();
                    // Keep the OS-composited mask exactly as delivered, even
                    // when an excluded overlay sets this flag on every frame.
                    // Never try to fill hidden pixels from a different source.
                    bool full=Version==null || masked!=(info.masked!=0) || info.bytes<=0 || info.bytes>1024*1024 ||
                        !ReadRects(moves,24) || !ReadRects(dirty,16) || rects.Count==0;
                    Rectangle[] damage=null;
                    if(!full)
                    {
                        if(!verify) damage=new Rectangle[rects.Count];
                        long total=0;
                        for(int i=0;i<rects.Count;i++)
                        {
                            Rectangle r=rects[i];
                            total+=(long)r.Width*r.Height;
                            if(!verify) damage[i]=ToScreen(r,Bounds,rotation);
                        }
                        full=total>=(long)w*h/2;
                    }
                    var before=verify && Version!=null ? Shadow : null;
                    if(Shadow==null || Volatile.Read(ref Shadow.Readers)!=0)
                    {
                        Shadow=new Surface(Bounds.Size);
                        full=true;
                    }
                    var watch=verify ? WatchArea(screenArea,full) : Rectangle.Empty;
                    if(full) copy(context,stage,texture);
                    else foreach(var r in rects)
                    {
                        Box src=new Box {l=r.Left,t=r.Top,r=r.Right,b=r.Bottom,back=1};
                        part(context,stage,0,r.Left,r.Top,0,texture,0,ref src);
                    }
                    Mapping m;
                    Check(map(context,stage,0,1,0,out m));
                    try
                    {
                        if(m.data==P.Zero || m.pitch<w*4 || (long)m.pitch*h>int.MaxValue)
                            throw new NotSupportedException();
                        if(before!=null) damage=Altered(m,before.Pixels,full,watch,out hit);
                        if(full && before!=Shadow) Pull(m,new Rectangle(0,0,w,h));
                        else foreach(var r in rects) Pull(m,r);
                    }
                    finally { unmap(context,stage,0); }
                    masked=info.masked!=0;
                    // A full unverified refresh can also hold what its metadata omits.
                    Version=history.Advance(info.present,damage,!verify && full);
                }
                finally
                {
                    Drop(ref texture); Drop(ref resource);
                    Check(release(duplication));
                }
            }

            void Setup(P texture)
            {
                Texture d;
                Method<GetTexture>(texture,10)(texture,out d);
                w=d.w; h=d.h;
                bool swap=rotation==2 || rotation==4;
                if(d.format!=87 || d.samples!=1 || w<1 || h<1 || (long)w*h>64000000 ||
                   Bounds.Width!=(swap ? h : w) || Bounds.Height!=(swap ? w : h))
                    throw new NotSupportedException();
                d.usage=3; d.bind=0; d.cpu=0x20000; d.misc=0; // staging, CPU read
                Check(Method<CreateTexture>(device,5)(device,ref d,P.Zero,out stage));
                if(rotation!=1) scratch=new int[w];
            }

            // Read final pixels from the acquired resource for both ends of
            // moves. Replaying moves in-place would corrupt overlapping moves.
            // Invalid or excessive metadata refreshes the whole surface.
            bool ReadRects(Metadata read,int unit)
            {
                if(metadata==P.Zero)
                {
                    capacity=4096;
                    metadata=Marshal.AllocHGlobal(capacity);
                }
                int bytes,hr=read(duplication,capacity,metadata,out bytes);
                if(hr==More)
                {
                    if(bytes<=capacity || bytes>256*unit) return false;
                    metadata=Marshal.ReAllocHGlobal(metadata,(P)bytes);
                    capacity=bytes;
                    hr=read(duplication,capacity,metadata,out bytes);
                    if(hr==More) return false;
                }
                Check(hr);
                if(bytes<0 || bytes>capacity || bytes%unit!=0 ||
                    rects.Count+(unit==24 ? 2 : 1)*(bytes/unit)>256) return false;
                for(int i=0;i<bytes;i+=unit)
                {
                    P p=metadata+i+unit-16;
                    int l=Marshal.ReadInt32(p),t=Marshal.ReadInt32(p,4),r=Marshal.ReadInt32(p,8),b=Marshal.ReadInt32(p,12);
                    if(l<0 || t<0 || r>w || b>h || l>=r || t>=b) return false;
                    rects.Add(Rectangle.FromLTRB(l,t,r,b));
                    if(unit==24)
                    {
                        int x=Marshal.ReadInt32(p,-8),y=Marshal.ReadInt32(p,-4);
                        if(x<0 || y<0 || x>w-(r-l) || y>h-(b-t)) return false;
                        rects.Add(new Rectangle(x,y,r-l,b-t));
                    }
                }
                return true;
            }

            // A nonempty dirty list can still omit the client. Invert the
            // display rotation and include the entire watched area, retaining
            // all other damage for subsequent captures of this output.
            Rectangle WatchArea(Rectangle screen,bool full)
            {
                screen.Offset(-Bounds.Left,-Bounds.Top);
                int inverse=rotation==2 ? 4 : rotation==4 ? 2 : rotation;
                var watch=ToScreen(screen,new Rectangle(0,0,w,h),inverse);
                if(full) return watch;
                for(int i=rects.Count-1;i>=0;i--)
                {
                    if(rects[i].Contains(watch)) return watch;
                    if(watch.Contains(rects[i])) rects.RemoveAt(i);
                }
                rects.Add(watch);
                return watch;
            }

            // Compare before updating the shadow. Keep only non-identical
            // rectangles for readback, and only RGB damage for the journal.
            Rectangle[] Altered(Mapping m,int[] old,bool full,Rectangle watch,out bool hit)
            {
                hit=false;
                if(full)
                {
                    rects.Clear();
                    rects.Add(new Rectangle(0,0,w,h));
                }
                var result=new Rectangle[rects.Count];
                int count=0,copies=0;
                for(int i=0;i<rects.Count;i++)
                {
                    var r=rects[i];
                    bool identical;
                    var part=Altered(m,old,r,out identical);
                    if(!identical) rects[copies++]=r;
                    if(part.IsEmpty) continue;
                    result[count++]=ToScreen(part,Bounds,rotation);
                    // Two changes outside the window can enclose it. When
                    // the damage straddles an edge, check only the overlap.
                    if(!hit && watch.IntersectsWith(part))
                        hit=watch.Contains(part) || !Altered(m,old,Rectangle.Intersect(watch,part),out identical).IsEmpty;
                }
                rects.RemoveRange(copies,rects.Count-copies);
                Array.Resize(ref result,count);
                return result;
            }
            Rectangle Altered(Mapping m,int[] old,Rectangle r,out bool identical)
            {
                identical=true;
                int left=r.Right,right=r.Left,top=r.Bottom,bottom=r.Top;
                for(int y=r.Top;y<r.Bottom;y++)
                {
                    P row=m.data+y*m.pitch+r.Left*4;
                    int step,at=Place(r.Left,y,out step);
                    if(step==1 && memcmp(ref old[at],row,(P)(r.Width*4))==0) continue;
                    identical=false;
                    if(scratch==null) scratch=new int[w];
                    Marshal.Copy(row,scratch,0,r.Width);
                    // The fourth byte has no meaning.
                    int a=0,b=r.Width-1;
                    while(a<=b && ((scratch[a]^old[at+a*step])&0xffffff)==0) a++;
                    if(a>b) continue;
                    while(((scratch[b]^old[at+b*step])&0xffffff)==0) b--;
                    left=Math.Min(left,r.Left+a); right=Math.Max(right,r.Left+b+1);
                    top=Math.Min(top,y); bottom=y+1;
                }
                return right<=left ? Rectangle.Empty : Rectangle.FromLTRB(left,top,right,bottom);
            }
            // Where a surface pixel lands in the unrotated image, and the
            // distance from there to its right-hand neighbor.
            int Place(int x,int y,out int step)
            {
                int stride=Bounds.Width;
                step=rotation==1 ? 1 : rotation==2 ? stride : rotation==3 ? -1 : -stride;
                return rotation==1 ? y*stride+x : rotation==2 ? x*stride+h-1-y :
                    rotation==3 ? (h-1-y)*stride+w-1-x : (w-1-x)*stride+y;
            }

            void Pull(Mapping m,Rectangle r)
            {
                var pixels=Shadow.Pixels;
                if(rotation==1 && m.pitch==w*4 && r.Width==w)
                {
                    Marshal.Copy(m.data+r.Top*m.pitch,pixels,r.Top*w,r.Height*w);
                    return;
                }
                for(int y=r.Top;y<r.Bottom;y++)
                {
                    P row=m.data+y*m.pitch+r.Left*4;
                    if(rotation==1) Marshal.Copy(row,pixels,y*w+r.Left,r.Width);
                    else
                    {
                        Marshal.Copy(row,scratch,0,r.Width);
                        int step,dst=Place(r.Left,y,out step);
                        for(int i=0;i<r.Width;i++,dst+=step) pixels[dst]=scratch[i];
                    }
                }
            }
        }

        // DXGI supplies unrotated surface coordinates. Apply the same rotation
        // to damage as to the pixels, then translate to physical screen space.
        internal static Rectangle ToScreen(Rectangle r,Rectangle bounds,int rotation)
        {
            switch(rotation)
            {
                case 2: r=new Rectangle(bounds.Width-r.Bottom,r.Left,r.Height,r.Width); break;
                case 3: r=new Rectangle(bounds.Width-r.Right,bounds.Height-r.Bottom,r.Width,r.Height); break;
                case 4: r=new Rectangle(r.Top,bounds.Height-r.Right,r.Height,r.Width); break;
            }
            r.Offset(bounds.Location);
            return r;
        }
    }
}
