using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace Slop
{
    internal static partial class Capture
    {
        sealed class ScreenDib : IDisposable
        {
            IntPtr screen,dc,dib,bits,old;
            readonly Rectangle rect;
            internal readonly int[] data;
            readonly long refresh=RefreshTicks();
            long flushed,shown; // the last flush, and the newest frame when the last sample ended
            bool waits;         // a copy waits for a frame of its own here
            DxgiCapture.Lease desktop;
            long observed=Stopwatch.GetTimestamp();
            long pendingFence;
            DxgiCapture.Stamp empty;
            Rectangle[] emptyHalo;
            Point? emptyHotspot;

            internal ScreenDib(Rectangle r)
            {
                rect=r;
                data=new int[checked(r.Width*r.Height)];
                try
                {
                    screen=GetDC(IntPtr.Zero);
                    dc=CreateCompatibleDC(screen);
                    int[] header={40,r.Width,-r.Height,1|(32<<16),0,0,0,0,0,0};
                    dib=CreateDIBSection(screen,header,0,out bits,IntPtr.Zero,0);
                    if(screen==IntPtr.Zero || dc==IntPtr.Zero || dib==IntPtr.Zero || bits==IntPtr.Zero ||
                        (old=SelectObject(dc,dib))==IntPtr.Zero || old==(IntPtr)(-1))
                        throw new Exception("Cannot initialize screen capture.");
                }
                catch { Dispose(); throw; }
            }
            void Blit(int x,int y,int width,int height)
            {
                if(!BitBlt(dc,0,0,width,height,screen,x,y,0xcc0020) || !GdiFlush())
                    throw new Exception("Screen capture failed.");
            }
            internal void Grab()
            {
                // Confirmation after pointer motion always re-reads the entire
                // ROI from the screen, even on a timeout or pointer-only update.
                ReleaseDesktop();
                empty=null;
                Blit(rect.X,rect.Y,rect.Width,rect.Height);
                Marshal.Copy(bits,data,0,data.Length);
                observed=Stopwatch.GetTimestamp();
            }
            void ReleaseDesktop()
            {
                if(desktop!=null) { desktop.Dispose(); desktop=null; }
            }
            internal void AfterPress()
            {
                // Confirm samples before dispatch. Fence the next acquisition
                // at the completed gesture, including the button release.
                pendingFence=Stopwatch.GetTimestamp();
            }
            // When the newest frame was composed. Without that time, count whole
            // refreshes from the last flush, which returns just after a frame.
            long Newest()
            {
                long at=ComposeTime(),now=Stopwatch.GetTimestamp();
                return at!=0 || refresh==0 ? at : flushed+(now-flushed+refresh/8)/refresh*refresh;
            }
            bool Flush()
            {
                bool shows=NextFrame();
                flushed=Stopwatch.GetTimestamp();
                return shows;
            }
            // A screen copy often waits for the next frame by itself, so a flush
            // before every copy skips each second frame. A sample taken soon
            // copies at once. Elapsed time never proves that it shows another
            // frame than the last sample. That takes a flush, a frame composed
            // before the copy began, or one composed during a copy that waits.
            // Whether copies wait shows after each flush: that copy has most of a
            // frame ahead of it. True only with such a proof.
            // Null discards the entire observation, including a first vote
            // at a new location, until a post-release composition is proven.
            internal bool? Sample(bool soon,bool agree,Action guard)
            {
                bool wasDesktop=desktop!=null;
                ReleaseDesktop();
                guard();
                // Only a strictly later desktop presentation counts. Damage
                // outside the ROI still represents one new observation, never
                // multiple votes for accumulated or pointer-only frames.
                desktop=DxgiCapture.TryAcquire(rect,Math.Max(observed,pendingFence));
                if(desktop!=null)
                {
                    observed=desktop.Version.Present;
                    guard();
                    pendingFence=0;
                    return true;
                }
                // A static target can still be verified across DWM refreshes.
                // Start a fresh timing baseline when switching back to GDI.
                bool flush=pendingFence!=0 || wasDesktop || !soon || refresh==0 || (agree && !waits),next=flush && Flush();
                if(pendingFence!=0 && !next) return null;
                guard();
                long before=Newest(),began=Stopwatch.GetTimestamp();
                Grab();
                long after=Newest();
                if(pendingFence!=0)
                {
                    guard();
                    pendingFence=0;
                }
                if(flush) waits=after>before && Stopwatch.GetTimestamp()-began>=refresh/2;
                else next=before>shown || (waits && after>shown);
                shown=after;
                if(flush || next || !agree) return next;
                waits=false;
                return Sample(false,true,guard);
            }
            internal Blob? Locate(ColorRule rule,bool unique,Point? hotspot)
            {
                var halo=Session.HaloBounds;
                if(desktop!=null)
                {
                    // Only reuse a negative scan. A positive candidate must
                    // earn every stability vote with another full search.
                    if(empty!=null && halo==emptyHalo && hotspot==emptyHotspot &&
                       !desktop.Version.ChangedSince(empty,rect))
                    {
                        empty=desktop.Version;
                        return null;
                    }
                    desktop.CopyTo(data); // Find mutates only this scratch copy.
                }
                var result=rule.Find(data,rect,-1,unique,hotspot);
                empty=result.HasValue || desktop==null ? null : desktop.Version;
                emptyHalo=halo;
                emptyHotspot=hotspot;
                return result;
            }
            // A trail may briefly obscure the point. Start every attempt with
            // a new scan, including the rest of the region for possible rivals.
            internal bool Confirm(Blob blob,ColorRule rule,bool unique,Action wait)
            {
                int x=blob.X,y=blob.Y;
                if(!rect.Contains(x,y)) throw new Exception("Target outside search region.");
                int point=(y-rect.Top)*rect.Width+x-rect.Left;
                for(int attempt=0;;attempt++)
                {
                    Grab();
                    int center=data[point];
                    if(rule.Confirms(data,rect,blob,unique,Overlay.Recordable)) return true;
                    if(attempt>=4 || !Overlay.Recordable || rule.Matches(center) || !TrailTint(center)) return false;
                    wait();
                }
            }
            // The finder modifies only data. This view borrows the unmodified
            // top-down DIB until the next blit and must be disposed before it.
            internal Bitmap View()
            {
                if(desktop!=null) return (Bitmap)desktop.Image.Clone();
                return new Bitmap(rect.Width,rect.Height,rect.Width*4,PixelFormat.Format32bppRgb,bits);
            }
            public void Dispose()
            {
                ReleaseDesktop();
                if(old!=IntPtr.Zero && old!=(IntPtr)(-1)) SelectObject(dc,old);
                // Even a failed restore must deselect the bitmap before deletion.
                if(dc!=IntPtr.Zero) DeleteDC(dc);
                if(dib!=IntPtr.Zero) DeleteObject(dib);
                if(screen!=IntPtr.Zero) ReleaseDC(IntPtr.Zero,screen);
                old=bits=dib=dc=screen=IntPtr.Zero;
            }
        }

        [DllImport("user32.dll")] static extern bool GetCursorPos(out Point cursor);
        [DllImport("dwmapi.dll")] static extern int DwmGetCompositionTimingInfo(IntPtr window,byte[] info);

        // Block until the display shows another frame. False when only time passed.
        static bool NextFrame()
        {
            try { if(DwmFlush()==0) return true; }
            catch(DllNotFoundException) { }
            catch(EntryPointNotFoundException) { }
            Thread.Sleep(8);
            return false;
        }

        // DWM_TIMING_INFO is packed: size, rateRefresh, then qpcRefreshPeriod at
        // 12 and qpcCompose at 48. Never use its frame and refresh counters as a
        // clock. Windows 11 advances them on every call, whether or not anything
        // was presented. The compose time moves only with a new frame.
        static byte[] CompositionTiming()
        {
            var info=new byte[292];
            BitConverter.GetBytes(info.Length).CopyTo(info,0);
            try { return Stopwatch.IsHighResolution && DwmGetCompositionTimingInfo(IntPtr.Zero,info)==0 ? info : null; }
            catch(DllNotFoundException) { return null; }
            catch(EntryPointNotFoundException) { return null; }
        }
        // In Stopwatch ticks. Zero when it is unknown.
        static long ComposeTime()
        {
            var info=CompositionTiming();
            return info==null ? 0 : BitConverter.ToInt64(info,48);
        }

        // One display refresh in Stopwatch ticks. Zero when it is unknown.
        static long RefreshTicks()
        {
            var info=CompositionTiming();
            long ticks=info==null ? 0 : BitConverter.ToInt64(info,12);
            return ticks>Stopwatch.Frequency/1000 && ticks<Stopwatch.Frequency/10 ? ticks : 0;
        }

        static bool TrailTint(int c)
        {
            int r=(c>>16)&255,g=(c>>8)&255,b=c&255;
            return g>=105 && g*2>=b && g>r+18 && b>r && b>=75;
        }

        struct Blob
        {
            internal int X,Y,Count;
            internal bool HasPress;
            internal Rectangle Box;
            internal bool Near(Blob b)
            {
                return Math.Abs(X-b.X)<=4 && Math.Abs(Y-b.Y)<=4;
            }
        }

        // Copy any bitmap to packed 32-bit pixels that the finder may overwrite.
        static int[] Raw(Bitmap image)
        {
            int w=image.Width,h=image.Height;
            var raw=new int[checked(w*h)];
            var bits=image.LockBits(new Rectangle(0,0,w,h),ImageLockMode.ReadOnly,PixelFormat.Format32bppRgb);
            try
            {
                if(bits.Stride==w*4) Marshal.Copy(bits.Scan0,raw,0,raw.Length);
                else for(int row=0;row<h;row++)
                    Marshal.Copy(IntPtr.Add(bits.Scan0,row*bits.Stride),raw,row*w,w);
            }
            finally { image.UnlockBits(bits); }
            return raw;
        }

        sealed class ColorRule
        {
            internal int rgb,tol,min;
            KnownColor family;
            int[] queue;
            int[] data;
            int tail,visited,press;
            Blob best,rival;
            Rectangle hotspot;
            // Another component is at least half as large. Reliable only
            // after a unique search, which samples finely enough to see it.
            internal bool Ambiguous { get { return best.Count>0 && rival.Count*2>=best.Count; } }
            internal Blob Rival { get { return rival; } }
            internal bool Matches(int c)
            {
                if(family!=0) return MatchesFamily((c>>16)&255,(c>>8)&255,c&255);
                // One unsigned comparison per channel covers both ends of the range.
                uint span=(uint)(2*tol);
                return (uint)((c&255)-(rgb&255)+tol)<=span && (uint)(((c>>8)&255)-((rgb>>8)&255)+tol)<=span &&
                    (uint)(((c>>16)&255)-(rgb>>16)+tol)<=span;
            }

            bool MatchesFamily(int r,int g,int b)
            {
                int hi=Math.Max(r,Math.Max(g,b)),lo=Math.Min(r,Math.Min(g,b)),delta=hi-lo;
                if(family==KnownColor.White) return lo>=255-Math.Min(tol,40);
                // Reject shadows and near-neutrals. Tolerance adjusts the minimum
                // saturation (50% by default) without crossing into another hue.
                if(hi<96 || delta<64 || delta*256<hi*(160-tol)) return false;
                // HSV hue in degrees times delta, avoiding division per pixel.
                int h=hi==r ? 60*(g-b) : hi==g ? 120*delta+60*(b-r) : 240*delta+60*(r-g);
                if(h<0) h+=360*delta;
                switch(family)
                {
                    case KnownColor.Red:    return h>=345*delta || h<15*delta;
                    case KnownColor.Orange: return h>=15*delta && h<46*delta;
                    case KnownColor.Yellow: return h>=46*delta && h<75*delta;
                    case KnownColor.Green:  return h>=80*delta && h<165*delta;
                    case KnownColor.Cyan:   return h>=165*delta && h<200*delta;
                    case KnownColor.Blue:   return h>=200*delta && h<255*delta;
                    case KnownColor.Purple: return h>=255*delta && h<315*delta;
                    default: return false;
                }
            }

            void Visit(int i)
            {
                if(!Matches(data[i])) return;
                data[i]=visited;
                // Each pixel enters once, so a full-size queue never grows again.
                if(tail==queue.Length) Array.Resize(ref queue,Math.Min(data.Length,tail*2));
                queue[tail++]=i;
            }

            // Flood only matching components, at full resolution. A seed can
            // be anywhere in the shape, including a thin arm of a larger blob.
            void Refine(int start,Rectangle r,ref int first)
            {
                int w=r.Width,left=w,right=0,top=r.Height,bottom=0,earliest=start;
                long sx=0,sy=0;
                tail=1;
                queue[0]=start;
                data[start]=visited;
                for(int j=0;j<tail;j++)
                {
                    if((j&65535)==65535) Session.Check();
                    int k=queue[j],y=k/w,x=k-y*w;
                    earliest=Math.Min(earliest,k);
                    left=Math.Min(left,x); right=Math.Max(right,x);
                    top=Math.Min(top,y); bottom=Math.Max(bottom,y);
                    sx+=x; sy+=y;
                    if(x>0) Visit(k-1);
                    if(x<w-1) Visit(k+1);
                    if(k>=w) Visit(k-w);
                    if(k<data.Length-w) Visit(k+w);
                }
                if(tail<min) return;
                // Ignore only an entire small trail-colored sprite. Cutting a
                // hole out of a larger blob could split it or move its centroid.
                if(!hotspot.IsEmpty && hotspot.Contains(r.X+left,r.Y+top) &&
                    hotspot.Contains(r.X+right,r.Y+bottom)) return;
                // Preserve raster-order ties regardless of which seed was found first.
                bool smaller=tail<best.Count || (tail==best.Count && earliest>=first);
                if(smaller && tail<=rival.Count) return;
                var blob=Shape(r,left,top,right,bottom,(int)(sx/tail),(int)(sy/tail));
                if(smaller) { rival=blob; return; }
                // The flood queue still holds precisely this component. A
                // matching pixel inside a hole may belong to a different one.
                blob.HasPress=press>=0 && Array.IndexOf(queue,press,0,tail)>=0;
                rival=best;
                first=earliest;
                best=blob;
            }

            Blob Shape(Rectangle r,int left,int top,int right,int bottom,int cx,int cy)
            {
                int w=r.Width;
                var blob=new Blob {Count=tail,X=r.X+cx,Y=r.Y+cy,
                    Box=new Rectangle(r.X+left,r.Y+top,right-left+1,bottom-top+1)};
                if(tail==blob.Box.Width*blob.Box.Height) return blob;
                // A concave or hollow component needs a real pixel nearest the centroid.
                int distance=int.MaxValue,nearest=int.MaxValue;
                for(int j=0;j<tail;j++)
                {
                    if((j&65535)==65535) Session.Check();
                    int k=queue[j],y=k/w,x=k-y*w,d=Math.Abs(x-cx)+Math.Abs(y-cy);
                    if(d>distance || (d==distance && k>=nearest)) continue;
                    distance=d; nearest=k; blob.X=r.X+x; blob.Y=r.Y+y;
                    if(d==0) break;
                }
                return blob;
            }

            internal bool Confirms(int[] buffer,Rectangle r,Blob target,bool unique,bool recordable)
            {
                if(!r.Contains(target.X,target.Y)) return false;
                int point=(target.Y-r.Top)*r.Width+target.X-r.Left;
                Point? cursor=recordable && !unique ? new Point(target.X,target.Y) : (Point?)null;
                var current=Find(buffer,r,-1,unique,cursor,point);
                return current.HasValue && current.Value.HasPress && target.Near(current.Value) &&
                    (!unique || !Ambiguous);
            }

            internal Blob? Find(int[] buffer,Rectangle r,int seed,bool unique,Point? cursor=null,int pressPoint=-1)
            {
                press=pressPoint;
                hotspot=cursor.HasValue && TrailTint(rgb)
                    ? new Rectangle(cursor.Value.X-10,cursor.Value.Y-10,21,21) : Rectangle.Empty;
                data=buffer;
                // Targets are small. Do not reserve a queue as large as the client.
                if(queue==null) queue=new int[Math.Min(65536,data.Length)];
                // Flipping each channel's high bit puts it 128 away (tol <= 80),
                // even for black targets. Black itself matches no named family.
                visited=family==0 ? rgb^0x808080 : 0;
                int w=r.Width;
                Session.Check();
                var halo=Session.HaloBounds;
                if(halo!=null) foreach(var edge in halo)
                {
                    var overlap=Rectangle.Intersect(r,edge);
                    if(overlap.Width<=0) continue;
                    for(int y=overlap.Top;y<overlap.Bottom;y++)
                    {
                        int start=(y-r.Top)*w+overlap.Left-r.Left;
                        for(int i=start;i<start+overlap.Width;i++) data[i]=visited;
                    }
                }
                best=rival=new Blob();
                int first=int.MaxValue;
                if(seed>=0)
                {
                    if(!Matches(data[seed])) throw new Exception("Seed intersects a display indicator.");
                    Refine(seed,r,ref first);
                    return new Blob {Count=tail};
                }
                // First sample one pixel per 4x4 block. A thin component could
                // miss every sample. Check sparse horizontal and vertical lines
                // too: each unsampled interior has (gap-1)^2 < threshold pixels.
                // No 4-connected rival large enough to matter can hide in one.
                const int stride=4;
                int gap=0,blue=(rgb&255)-tol;
                uint range=(uint)(2*tol);
                // The blue-channel shortcut only bounds a fixed RGB box.
                if(family!=0) { blue=0; range=255; }
                for(int pass=0;pass<2;pass++)
                {
                    for(int y=0;y<r.Height;y+=pass==0 ? stride : 1)
                    {
                        if((y&63)==0) Session.Check();
                        int step=pass==0 ? stride : (y%gap==0 ? 1 : gap);
                        int end=(y+1)*w;
                        for(int i=y*w;i<end;i+=step)
                        {
                            // Reject most background on one channel, held in registers.
                            int c=buffer[i];
                            if((uint)((c&255)-blue)<=range && Matches(c)) Refine(i,r,ref first);
                        }
                    }
                    int threshold=Math.Max(min,unique ? (best.Count+1)/2 : best.Count);
                    gap=(int)Math.Ceiling(Math.Sqrt(threshold));
                }
                return best.Count==0 ? (Blob?)null : best;
            }

            internal void Seed(Map a,Region area,Rectangle scan)
            {
                family=0;
                bool explicitColor=a.ContainsKey("color");
                tol=Opt.Num(a,"tol",4,80,explicitColor?32:28);
                int minimum=400;
                if(explicitColor)
                {
                    if(a.ContainsKey("x") || a.ContainsKey("y")) throw new Exception("Choose color or a frame seed.");
                    string name=Opt.Str(a,"color").ToLowerInvariant();
                    switch(name)
                    {
                        case "blue": case "red": case "green": case "yellow": case "cyan":
                        case "orange": case "purple": case "white":
                            var color=Color.FromName(name);
                            rgb=color.ToArgb()&0xffffff;
                            family=color.ToKnownColor();
                            break;
                        default:
                            if(name.Length!=7 || name[0]!='#' || !int.TryParse(name.Substring(1),
                                System.Globalization.NumberStyles.AllowHexSpecifier,System.Globalization.CultureInfo.InvariantCulture,out rgb))
                                throw new Exception("Expected a named color or #RRGGBB.");
                            break;
                    }
                }
                else
                {
                    var point=new Map(a);
                    TranslateFocus(point,area.Target);
                    Rectangle crop=Rectangle.Intersect(scan,source);
                    int x=(int)point["x"],y=(int)point["y"];
                    if(!crop.Contains(x,y) || Session.IsStopPoint(x,y)) throw new Exception("Seed outside usable search region.");
                    using(var image=Desktop.CopyFrame(frame,area.Target,crop))
                    {
                        var raw=Raw(image);
                        int seed=(y-crop.Y)*crop.Width+x-crop.X;
                        rgb=raw[seed]&0xffffff;
                        minimum=Math.Max(16,Math.Min(1000000,Find(raw,crop,seed,false).Value.Count/2));
                    }
                }
                min=Opt.Num(a,"minArea",16,1000000,minimum);
            }
        }

        static Map RegionBox(Map a)
        {
            var v=a["region"] as IList;
            if(v==null || v.Count!=4) throw new Exception("Expected region [x,y,w,h].");
            return new Map{{"x",v[0]},{"y",v[1]},{"w",v[2]},{"h",v[3]}};
        }

        internal static void Reflex(Map a,Map response,Func<int,int,bool> stop,Action onDispatch)
        {
            var hits=new List<object>();
            var report=new Map{{"hits",hits},{"count",0},{"reason","aborted"},{"elapsedMs",0}};
            response["reflex"]=report;
            var clock=Stopwatch.StartNew();
            try
            {
                if(Overlay.Recordable)
                {
                    Session.SuppressTrail(true);
                    NextFrame();
                }
                bool framed=a.ContainsKey("frame");
                bool guarded=framed || a.ContainsKey("sourceFrame");
                if(guarded) RequireFrame(a);
                if(!framed && !a.ContainsKey("color")) throw new Exception("Provide color or a frame seed.");
                if(!a.ContainsKey("window") && (!framed || owner==IntPtr.Zero))
                    throw new Exception("Reflex needs a window or foreground window frame.");
                var area=ClientRegion(a.ContainsKey("window") ? Desktop.Window(a) : owner);
                if(framed && area.Target!=owner) throw new Exception("Frame belongs to another window.");
                VerifyLive(area);
                Rectangle scan=framed ? Rectangle.Intersect(area.Box,source) : area.Box;
                if(a.ContainsKey("region"))
                {
                    var box=RegionBox(a);
                    if(framed)
                    {
                        box["frame"]=frame;
                        scan.Intersect(Area(box,area));
                    }
                    else
                    {
                        int x=Opt.Num(box,"x",0,area.Box.Width-1),y=Opt.Num(box,"y",0,area.Box.Height-1);
                        scan.Intersect(new Rectangle(area.Box.X+x,area.Box.Y+y,
                            Opt.Num(box,"w",1,area.Box.Width-x),Opt.Num(box,"h",1,area.Box.Height-y)));
                    }
                }
                if(scan.Width<=0 || scan.Height<=0) throw new Exception("Empty search region.");
                var rule=new ColorRule();
                rule.Seed(a,area,scan);
                int want=Opt.Num(a,"times",1,50,1),ms=Opt.Num(a,"ms",100,20000,8000);
                int stableFrames=Opt.Num(a,"stableFrames",1,5,2),stable=0;
                bool unique=a.ContainsKey("unique") && (bool)a["unique"];
                bool sawAmbiguous=false,ambiguous=false;
                string until=Opt.Str(a,"untilText","");
                var query=new Map{{"title",until},{"limit",1}};
                long lastHit=0,nextRead=0,gone=-1,deadline=Session.UiTime+ms-clock.ElapsedMilliseconds;
                Blob? clicked=null;
                Blob candidate=new Blob();
                Action guard=delegate {
                    Session.CheckDisplay();
                    VerifyLive(area);
                    if(guarded) RequireFrame(a);
                };
                using(var dib=new ScreenDib(scan))
                while(clock.ElapsedMilliseconds<ms)
                {
                    // Copy every frame only while the next target is due.
                    bool? next=dib.Sample(stable>0 || (hits.Count>0 && clock.ElapsedMilliseconds-lastHit<500),stable>0,guard);
                    if(!next.HasValue) continue;
                    Point cursor;
                    Point? hotspot=Overlay.Recordable && !unique && GetCursorPos(out cursor) ? cursor : (Point?)null;
                    var b=dib.Locate(rule,unique,hotspot);
                    ambiguous=unique && rule.Ambiguous;
                    if(ambiguous) { sawAmbiguous=true; stable=0; }
                    long now=clock.ElapsedMilliseconds;
                    if(now>=ms) break;
                    // The next target can appear where the last one was. Skip that
                    // place until it stays empty for longer than a repaint or flash.
                    if(b.HasValue) gone=-1;
                    else if(gone<0) gone=now;
                    else if(now-gone>=250) clicked=null;
                    // On slow displays a confirmation can span the OCR interval.
                    // Don't repeatedly discard a run of agreeing samples.
                    bool confirming=stable>0 && b.HasValue && candidate.Near(b.Value);
                    if(until.Length>0 && now>=nextRead && (b==null || (!confirming && now-lastHit>=500)))
                    {
                        // Completion text can be anywhere in the client. Reuse the
                        // same capture when it covers the entire client.
                        bool full=scan==area.Box;
                        VerifyLive(area);
                        using(var buffer=full ? null : new FrameBuffer(area.Box.Size))
                        using(var image=full ? dib.View() : null)
                        {
                            if(!full) area.Acquire(buffer,false,true,0);
                            try
                            {
                                if(ReadText.Read(image ?? buffer.Image,area.Box,query,deadline:deadline).lines.Count>0)
                                { report["reason"]="untilText"; return; }
                            }
                            catch(TimeoutException) { break; }
                        }
                        nextRead=clock.ElapsedMilliseconds+300;
                        VerifyLive(area);
                        // OCR can outlive the candidate. Require fresh samples.
                        stable=0;
                        continue;
                    }
                    // Rivals interrupt agreement, but are neither an empty frame
                    // nor a reason to stop watching for completion text.
                    if(ambiguous) continue;
                    if(b==null || (clicked.HasValue && clicked.Value.Near(b.Value)))
                    {
                        stable=0;
                        if(hits.Count>0 && until.Length==0 && now-lastHit>=1500)
                        { report["reason"]="empty"; return; }
                        continue;
                    }
                    // Count the first frame at a different location immediately.
                    // Anchor agreement to that frame so slowly drifting blobs reset.
                    if(!confirming) { candidate=b.Value; stable=0; }
                    else if(!next.Value) continue; // perhaps the same frame again
                    if(++stable<stableFrames) continue;
                    Press(a,area,guarded,b.Value,rule,dib,clock,ms,report,stop,onDispatch);
                    dib.AfterPress();
                    lastHit=clock.ElapsedMilliseconds;
                    hits.Add(new {x=b.Value.X,y=b.Value.Y,ms=lastHit});
                    report["count"]=hits.Count;
                    report["elapsedMs"]=lastHit;
                    clicked=b; stable=0;
                    // Allow a brief blank repaint between consecutive targets.
                    nextRead=Math.Max(nextRead,lastHit+100);
                    if(hits.Count==want) { report["reason"]="times"; return; }
                }
                if(sawAmbiguous && (hits.Count==0 || ambiguous))
                    throw new Exception("Multiple comparable targets. Narrow the region.");
                report["reason"]="deadline";
            }
            finally
            {
                if(Overlay.Recordable) Session.SuppressTrail(false);
                report["elapsedMs"]=clock.ElapsedMilliseconds;
            }
        }

        // Allocate the input callbacks only for a confirmed target. Exceptions
        // propagate out of Reflex, including partial or uncertain dispatch.
        static void Press(Map a,Region area,bool guarded,Blob b,ColorRule rule,ScreenDib dib,
                          Stopwatch clock,int ms,Map report,Func<int,int,bool> stop,Action onDispatch)
        {
            var click=new Map{{"op","click"},{"x",b.X},{"y",b.Y}};
            Action guard=delegate {
                Session.CheckDisplay();
                VerifyLive(area);
                if(guarded) RequireFrame(a);
                Desktop.CheckPoint(click,area.Target);
                if(stop(b.X,b.Y)) throw new Exception("Target intersects a Stop button.");
                if(clock.ElapsedMilliseconds>=ms)
                {
                    report["reason"]="deadline";
                    throw new TimeoutException("Reflex deadline reached before press.");
                }
            };
            Input.Run(click,guard,stop,delegate {
                // A recorded cursor can cover the target after the pointer
                // moves. A real disappearance or persistent occlusion fails shut.
                if(!dib.Confirm(b,rule,Opt.Flag(a,"unique"),delegate { Session.Pause(8); guard(); }))
                    throw new Exception("Reflex target changed before press.");
            },onDispatch);
        }
    }
}
