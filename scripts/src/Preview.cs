using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace Slop
{
    // Copy on the input thread so the screenshot precedes the next gesture.
    // Only the immutable copy reaches the encoder. It has no input path and
    // cannot mutate Capture's frame, watch baseline or remembered targets.
    internal static class Preview
    {
        [DllImport("dwmapi.dll")] static extern int DwmFlush();
        static readonly ImageCodecInfo Jpeg=ImageCodecInfo.GetImageEncoders().First(c=>c.FormatID==ImageFormat.Jpeg.Guid);

        static void GuardCrop(Capture.Region region,Rectangle client,int revision,bool strict)
        {
            var host=region.Target;
            var area=region.Box;
            Session.CheckDisplay();
            region.Check();
            if(Desktop.Foreground()!=host || !Desktop.IsWindowEnabled(host) || Desktop.Client(host)!=client ||
               Desktop.ActivePopup(host)!=IntPtr.Zero)
                throw new Exception("Peek requires an unchanged, unobstructed foreground window.");
            // Strict reads include click-through overlays. A full-window frame
            // may extend beyond the client only for a non-strict live read.
            var cover=strict ? Desktop.CoveringWindow(host,area,false) : Desktop.CoveringWindow(host,client,true);
            if(cover!=IntPtr.Zero || (!client.Contains(area) && Desktop.CoveringWindow(host,area,true)!=IntPtr.Zero))
                throw new Exception("Peek region is covered. Inspect the window.");
            if(revision<0 || Session.DisplayRevision!=revision)
                throw new Exception("Display changed during peek. Inspect again.");
        }

        public static Task<object> Begin(Map a,bool changed)
        {
            int max=Opt.Num(a,"max",128,1440,1200);
            bool strict=Opt.Flag(a,"strict",false),framed=a.ContainsKey("frame");
            int id=framed ? Opt.Num(a,"frame",1,int.MaxValue) : 0;
            int revision=Session.DisplayRevision;
            Rectangle requested;
            var region=Capture.PeekArea(a,strict,out requested);
            IntPtr host=region.Target;
            var client=Desktop.Client(host);
            var area=region.Box;
            if(area.Width<=0 || area.Height<=0 || (long)area.Width*area.Height>10000000 ||
               !Desktop.OnDisplays(client) || !Desktop.OnDisplays(area) || ((strict || !framed) && !client.Contains(area)))
                throw new Exception("Peek needs a visible client area up to 10 megapixels.");
            bool retained=!strict && framed && !changed && client.Contains(area) && Capture.CanReusePeek(id);
            long after=(strict || changed || framed) && !retained ? Stopwatch.GetTimestamp() : 0;
            if(after!=0)
            {
                int status=DwmFlush();
                if(strict && status!=0) throw new Exception("Cannot synchronize strict peek with the desktop.");
            }
            GuardCrop(region,client,revision,strict);
            var buffer=retained ? null : new Capture.FrameBuffer(area.Size);
            Bitmap saved=null;
            try
            {
                if(retained) saved=Desktop.CopyFrame(id,host,area);
                else buffer.Acquire(area,strict || framed,after);
                GuardCrop(region,client,revision,strict);
                // OCR shares the serialized worker's engine. The encoder then
                // owns this same exclusive bitmap until the JPEG is complete.
                var copy=saved ?? buffer.Image;
                var ocr=strict ? ReadText.Read(copy,area,new Map(),bypassCache:true) : null;
                return Task.Run<object>(delegate {
                    using(buffer)
                    using(saved)
                    {
                        Session.Check();
                        double scale=Math.Min(1.0,(double)max/Math.Max(area.Width,area.Height));
                        int w=Math.Max(1,(int)Math.Round(area.Width*scale));
                        int h=Math.Max(1,(int)Math.Round(area.Height*scale));
                        using(var small=new Bitmap(w,h,PixelFormat.Format24bppRgb))
                        using(var bytes=new MemoryStream())
                        using(var options=new EncoderParameters(1))
                        {
                            using(var g=Graphics.FromImage(small))
                            {
                                g.InterpolationMode=InterpolationMode.Bilinear;
                                g.PixelOffsetMode=PixelOffsetMode.Half;
                                g.DrawImage(copy,new Rectangle(0,0,w,h));
                            }
                            // Render into a clean raster. No source properties,
                            // EXIF, comments or frame identity reach the JPEG.
                            options.Param[0]=new EncoderParameter(Encoder.Quality,80L);
                            small.Save(bytes,Jpeg,options);
                            Session.Check();
                            Session.CheckDisplay();
                            string data=Convert.ToBase64String(bytes.GetBuffer(),0,(int)bytes.Length);
                            if(strict) return new {window=host.ToInt64(),width=w,height=h,source=Desktop.Box(requested),
                                strict=true,ocr,intermediate=true,data};
                            return new {window=host.ToInt64(),width=w,height=h,intermediate=true,data};
                        }
                    }
                });
            }
            catch
            {
                if(buffer!=null) buffer.Dispose();
                if(saved!=null) saved.Dispose();
                throw;
            }
        }
    }
}
