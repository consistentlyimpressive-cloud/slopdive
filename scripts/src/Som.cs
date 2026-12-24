using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Collections.Generic;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.Globalization;
using System.IO;
using System.Windows.Automation;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace Slop
{
    internal static partial class Capture
    {
        // Called by Encode with the same checked frame as an ordinary shot.
        // Paint only the outgoing JPEG. Refresh always issues a new table,
        // even if an earlier, undecorated view of the source was identical.
        static object EncodeSom(Map a,Region area,Bitmap full,bool refresh,Changes grid,FrameBuffer buffer)
        {
            Rectangle r=area.Box;
            int max=Opt.Num(a,"max",128,4096,refresh ? Math.Max(pixels.Width,pixels.Height) : 1440);
            int quality=Opt.Num(a,"quality",40,95,85);
            double scale=Math.Min(1,max/(double)Math.Max(r.Width,r.Height));
            int w=Math.Max(1,(int)Math.Round(scale*r.Width)),h=Math.Max(1,(int)Math.Round(scale*r.Height));
            var halo=Session.HaloBounds;
            var ignore=halo==null ? null : (Rectangle[])halo.Clone();
            if(ignore!=null) for(int i=0;i<ignore.Length;i++) ignore[i].Offset(-r.X,-r.Y);
            Session.Check();
            var words=ReadText.SomWords(full,area,buffer==null ? null : buffer.Version);
            var controls=Desktop.SomControls(area);
            // Display and desktop crops may be annotated for inspection only.
            var window=default(Desktop.WindowIdentity);
            if(area.Target!=IntPtr.Zero)
            {
                window=new Desktop.WindowIdentity(new Map{{"window",area.Target.ToInt32()}});
                if(window.Pid!=area.Pid) throw new Exception("Window changed during capture. Take a new shot.");
            }
            using(var view=scale<1 ? Shrink(full,w,h,buffer) : (Bitmap)full.Clone())
            using(var encoded=new MemoryStream())
            using(var options=new EncoderParameters(1))
            {
                var marks=Som.Annotate(checked(frame+1),full,view,r,words,controls,ignore,delegate {
                    Session.Check();
                    options.Param[0]=new EncoderParameter(Encoder.Quality,(long)quality);
                    view.Save(encoded,Jpeg,options);
                    if(encoded.Length>7000000) throw new Exception("Image too large. Reduce max.");
                    area.Check();
                    // A later plain refresh must never reuse the annotated image.
                    Publish(area,full,grid ?? new Changes(full,r.Location),view.Size,new byte[0]);
                },window);
                return new {frame=frame,window=owner.ToInt64(),guide=Desktop.Guide(owner,ownerPid),
                    bounds=Desktop.Box(r),width=w,height=h,marks,
                    data=Convert.ToBase64String(encoded.GetBuffer(),0,(int)encoded.Length)};
            }
        }
    }

    internal static partial class ReadText
    {
        // A ready DXGI observation also covers partially re-read frames which
        // have no whole-frame hash. Use the OCR cache's own identity, age and
        // damage checks. Never start or wait for a recognition task.
        internal static List<Som.Hint> SomWords(Bitmap image,Capture.Region area=null,DxgiCapture.Stamp version=null)
        {
            Size size=image.Size;
            var bounds=new Rectangle(Point.Empty,size);
            if(version!=null)
            {
                var probe=new Observation(area,area.Box,version);
                Observation previous=null;
                lock(recent)
                {
                    for(int i=recent.Count-1;i>=0;i--)
                    {
                        probe.Language=recent[i].Language;
                        probe.Scale=recent[i].Scale;
                        if(!probe.Matches(recent[i])) continue;
                        previous=probe.Previous();
                        break;
                    }
                }
                if(previous!=null && !probe.Dirty(previous,bounds))
                    return SomHints(previous.Lines,bounds,previous.Scale);
            }
            // GDI or cache miss. Only hash if there is a native-size reading
            // with the correct geometry, then verify every pixel.
            Known candidate;
            lock(known) candidate=known.FindLast(k=>k.Width==size.Width && k.Height==size.Height &&
                (k.Scaled==0 || k.Scaled==size.Width) && Session.UiTime-k.Time<=KeepMs);
            if(candidate==null) return null;
            Known key;
            if(candidate.Scaled!=0) key=Frame(image,size.Width,candidate.Language);
            else using(var view=new View(image))
            {
                key=new Known {Width=size.Width,Height=size.Height,Bytes=view.Bytes,
                    Language=candidate.Language,Time=Session.UiTime};
                view.Print(bounds,out key.One,out key.Two);
            }
            return SomHints(Recall(key),bounds,size);
        }

        static List<Som.Hint> SomHints(List<Line> lines,Rectangle bounds,Size size)
        {
            if(lines==null) return null;
            var words=new List<Som.Hint>();
            int lineId=0;
            foreach(var line in lines)
            {
                lineId++;
                foreach(var word in line.Words)
                {
                    if(string.IsNullOrWhiteSpace(word.Text) || word.Text.Length>40) continue;
                    var box=Span(new[]{word},bounds,size.Width,size.Height);
                    if(box.Width>0 && box.Height>0) words.Add(new Som.Hint(box,word.Text,lineId));
                    if(words.Count==512) return words;
                }
            }
            return words;
        }
    }

    internal static partial class Desktop
    {
        // Reuse only the public, password-free mirror with the same window
        // proof as UI(). Cached accessors never query a live UIA provider.
        internal static List<Som.Hint> SomControls(Capture.Region area)
        {
            UiMirror mirror;
            if(area.Target==IntPtr.Zero || !mirrors.TryGetValue(area.Target,out mirror) ||
               area.Pid!=mirror.Pid || Dirty.Now-mirror.At>MirrorMs || Session.LastDispatchTick>mirror.At)
                return null;
            var proof=MirrorProof.Read(area.Target,area.Pid);
            if(proof==null || !proof.Matches(mirror.Proof)) return null;
            var hints=new List<Som.Hint>();
            foreach(var item in mirror.Controls.Values)
            {
                var type=item.Type;
                bool field=type==ControlType.Edit || type==ControlType.ComboBox;
                if(!field && type!=ControlType.Button && type!=ControlType.Hyperlink && type!=ControlType.MenuItem &&
                   type!=ControlType.CheckBox && type!=ControlType.RadioButton && type!=ControlType.TabItem &&
                   type!=ControlType.ListItem && type!=ControlType.TreeItem && type!=ControlType.SplitButton) continue;
                try
                {
                    var info=item.Element.Cached;
                    if(info.IsOffscreen || !info.IsEnabled || info.IsPassword) continue;
                    var b=info.BoundingRectangle;
                    if(b.IsEmpty || b.Left<area.Box.Left || b.Top<area.Box.Top ||
                       b.Right>area.Box.Right || b.Bottom>area.Box.Bottom) continue;
                    var box=Rectangle.FromLTRB((int)Math.Floor(b.Left),(int)Math.Floor(b.Top),
                        (int)Math.Ceiling(b.Right),(int)Math.Ceiling(b.Bottom));
                    if(GetAncestor(WindowFromPoint(new Point(box.X+box.Width/2,box.Y+box.Height/2)),2)!=area.Target) continue;
                    box.Offset(-area.Box.X,-area.Box.Y);
                    hints.Add(new Som.Hint(box,item.Name.Length<=64 ? item.Name : null,0,field ? "field" : "uia"));
                    if(hints.Count==200) break;
                }
                catch(ElementNotAvailableException) { }
                catch(InvalidOperationException) { } // Property absent from this cache.
            }
            return hints;
        }
    }

    // Boxes are half-open and local to the unscaled capture. Only projected
    // boxes and their integer centers are published to the frame consumer.
    internal sealed class Som
    {
        const int MaxMarks=200, History=16;
        // The worker is serial but can change threads between shots. Reuse its
        // scan buffers without ever sharing a locked bitmap or a mutable table.
        static readonly Som detector=new Som();
        sealed class FrameMarks
        {
            internal int Frame;
            internal Target[] Targets;
        }

        // Keep native pixels from the pristine capture, independent of the
        // projected wire table, JPEG badges and reusable capture surfaces.
        internal sealed class Target
        {
            internal readonly Desktop.WindowIdentity Window;
            internal readonly Point Center;
            readonly Rectangle screen;
            readonly byte[] pixels;

            internal Target(Desktop.WindowIdentity window,Mark mark,Point origin,Raster source)
            {
                Window=window;
                Center=new Point(X(mark.View),Y(mark.View));
                var box=Rectangle.Intersect(mark.Box,new Rectangle(Point.Empty,source.Size));
                if(box.Width<=0 || box.Height<=0) throw new ArgumentException("Invalid mark bounds.");
                // Include the whole glyph or label on ordinary controls. Bound
                // the read around the center even for very large UIA elements.
                if(Area(box)>120*40)
                {
                    int w=Math.Min(box.Width,120),h=Math.Min(box.Height,40);
                    box=new Rectangle(X(box)-w/2,Y(box)-h/2,w,h);
                }
                screen=new Rectangle(origin.X+box.X,origin.Y+box.Y,box.Width,box.Height);
                pixels=new byte[box.Width*box.Height*3];
                var row=source.Bytes==4 ? new byte[box.Width*4] : null;
                for(int y=0,p=0;y<box.Height;y++)
                {
                    var address=source.Row(box.X,box.Y+y);
                    if(row==null)
                    {
                        Marshal.Copy(address,pixels,p,box.Width*3);
                        p+=box.Width*3;
                    }
                    else
                    {
                        Marshal.Copy(address,row,0,row.Length);
                        for(int x=0;x<row.Length;x+=4)
                        {
                            pixels[p++]=row[x];
                            pixels[p++]=row[x+1];
                            pixels[p++]=row[x+2];
                        }
                    }
                }
            }

            internal bool Contains(int x,int y) { return screen.Contains(x,y); }

            // Check all eight neighbors, including diagonal strokes. Only a
            // high-contrast outlier needs this extra look at the padded DIB.
            bool HasChangedNeighbor(byte[] live,int stride,int x,int y)
            {
                for(int j=Math.Max(0,y-1);j<=Math.Min(screen.Height-1,y+1);j++)
                    for(int i=Math.Max(0,x-1);i<=Math.Min(screen.Width-1,x+1);i++)
                    {
                        if(i==x && j==y) continue;
                        int p=(j*screen.Width+i)*3,q=j*stride+i*3;
                        for(int c=0;c<3;c++)
                            if(Math.Abs(pixels[p+c]-live[q+c])>32) return true;
                    }
                return false;
            }

            bool Matches(byte[] live)
            {
                int stride=(screen.Width*3+3)&~3,delta=0,changed=0,outliers=0;
                for(int y=0,p=0;y<screen.Height;y++)
                    for(int x=0,q=y*stride;x<screen.Width;x++)
                    {
                        int b=Math.Abs(pixels[p++]-live[q++]);
                        int g=Math.Abs(pixels[p++]-live[q++]);
                        int r=Math.Abs(pixels[p++]-live[q++]);
                        // Keep a fixed cap even on a large flat button where
                        // a changed letter could fit inside a percentage limit.
                        int peak=Math.Max(b,Math.Max(g,r));
                        if(peak>32 && ++outliers>4) return false;
                        if(peak>96 && HasChangedNeighbor(live,stride,x,y)) return false;
                        if(peak>12) changed++;
                        delta+=b+g+r;
                    }
                return delta<=8*pixels.Length && changed*100<=12*Area(screen);
            }

            internal void Verify()
            {
                // Force a fresh cursor-free GDI BitBlt after the approach.
                using(var probe=new Capture.FrameBuffer(screen.Size))
                {
                    probe.Acquire(screen,true,0);
                    if(!Matches(probe.Sample()))
                        throw new InvalidOperationException("Mark target changed since capture. Take a new som shot.");
                }
            }
        }
        static readonly List<FrameMarks> frames=new List<FrameMarks>(History);

        internal static void Clear() { lock(frames) frames.Clear(); }

        internal static Target Resolve(int frame,int mark)
        {
            if(frame<=0 || mark<1 || mark>MaxMarks) return null;
            lock(frames)
            {
                for(int i=frames.Count-1;i>=0;i--)
                {
                    var entry=frames[i];
                    if(entry.Frame!=frame) continue;
                    if(mark>entry.Targets.Length) return null;
                    var target=entry.Targets[mark-1];
                    return target.Window.Handle==IntPtr.Zero ? null : target;
                }
            }
            return null;
        }

        // The optional publication step encodes the painted preview and
        // commits Capture's frame. A failed JPEG must never leave a resolvable
        // mark under the id of the next successful (possibly ordinary) shot.
        internal static Map[] Annotate(int frame,Bitmap full,Bitmap preview,Rectangle screen,
            IList<Hint> words=null,IList<Hint> controls=null,Rectangle[] ignore=null,Action publish=null,
            Desktop.WindowIdentity window=default(Desktop.WindowIdentity))
        {
            if(frame<1 || full.Size!=screen.Size) throw new ArgumentException("Invalid mark frame.");
            List<Mark> marks;
            lock(detector)
            {
                marks=detector.Detect(full,words,controls,ignore);
                detector.pool.Clear();
            }
            Layout(marks,full.Size,preview.Size);
            var entry=new FrameMarks {Frame=frame,Targets=new Target[marks.Count]};
            var table=new Map[marks.Count];
            using(var source=new Raster(full))
            {
                for(int i=0;i<table.Length;i++)
                {
                    var m=marks[i];
                    entry.Targets[i]=new Target(window,m,screen.Location,source);
                    var b=m.View;
                    var row=table[i]=new Map(7) {{"id",m.Id},{"x",b.X},{"y",b.Y},{"w",b.Width},{"h",b.Height},{"kind",m.Kind}};
                    if(!string.IsNullOrWhiteSpace(m.Label)) row["label"]=m.Label;
                }
            }
            if(marks.Count!=0) Draw(preview,marks);
            if(publish!=null) publish();
            lock(frames)
            {
                frames.RemoveAll(old=>old.Frame==frame);
                if(frames.Count==History) frames.RemoveAt(0);
                frames.Add(entry);
            }
            return table;
        }

        internal sealed class Hint {
            public Rectangle Box;
            public string Text,Kind;
            public int Line;
            public Hint(Rectangle r,string label,int line=0,string kind=null){Box=r;Text=label;Line=line;Kind=kind;}
        }
        internal sealed class Mark {
            public Rectangle Box,Badge=Rectangle.Empty,View=Rectangle.Empty;
            public int Id,Score;
            public string Label,Kind;
            public Point Center {get{return new Point(Box.X+Box.Width/2,Box.Y+Box.Height/2);}}
            public Mark(Rectangle b,string source,int score,string text=null){Box=b;Kind=source;Score=score;Label=text;}
        }
        struct Run { public int Left,Right,Index; }
        struct Blob { public int X,Y,R,B,Count,Parent; }
        struct Edge { public int X,R,Y,D; }
        sealed class Band {
            internal byte[] raw;
            internal readonly List<Edge> lines=new List<Edge>();
        }
        sealed class Row { public Run[] Runs; public int Count; }
        int w,h,step;
        byte[] luma;
        Band[] bands;
        Row[] rows;
        Blob[] blobs;
        readonly List<Rectangle> icons=new List<Rectangle>();
        readonly List<Mark> pool=new List<Mark>();
        readonly List<Edge> edges=new List<Edge>();
        Rectangle bounds;
        static int X(Rectangle b){return b.X+(b.Width>>1);}
        static int Y(Rectangle b){return b.Y+(b.Height>>1);}
        static int Area(Rectangle b){return b.Width*b.Height;}
        void Setup(Size size, int bytes)
        {
            bounds = new Rectangle(Point.Empty, size);
            step = size.Width > 2200 || size.Height > 1000 ? 2 : 1;
            // Keep scan memory bounded even on multi-monitor desktop crops.
            while ((long)size.Width * size.Height > 2200000L * step * step)
                step++;
            if (rows != null && w != size.Width / step)
                rows = null;
            w = size.Width / step;
            h = size.Height / step;
            int n = Raster.Bands(size, h);
            if (luma == null || luma.Length < w * h)
                luma = new byte[w * h];
            if (bands == null || bands.Length != n)
            {
                bands = new Band[n];
                for (int i = 0; i < n; i++)
                    bands[i] = new Band();
            }

            foreach (var b in bands)
                if (b.raw == null || b.raw.Length < size.Width * bytes)
                    b.raw = new byte[size.Width * bytes];
            if (rows == null || rows.Length < h)
                rows = new Row[h];
            for (int y = 0; y < h; y++)
                if (rows[y] == null || rows[y].Runs.Length < w / 2 + 1)
                    rows[y] = new Row{Runs = new Run[w / 2 + 1]};
        }

        void Sample(Raster raster, int band)
        {
            int first = h * band / bands.Length, last = h * (band + 1) / bands.Length;
            var raw = bands[band].raw;
            var a = luma;
            int jump = step * raster.Bytes;
            for (int y = first; y < last; y++)
            {
                Marshal.Copy(raster.Row(0, y * step), raw, 0, w * jump);
                int off = y * w;
                for (int x = 0, p = 0; x < w; x++, p += jump)
                    a[off + x] = (byte)((raw[p] + raw[p + 1] * 2 + raw[p + 2]) >> 2);
            }
        }

        // One pass for strong connected gradients and faint, straight button edges.
        void Scan(int band)
        {
            var lines = bands[band].lines;
            lines.Clear();
            int first = h * band / bands.Length, last = h * (band + 1) / bands.Length;
            byte[] a = luma;
            int width = w;
            for (int y = first; y < last; y++)
            {
                Row row = rows[y];
                var rr = row.Runs;
                int nr = 0, lo = -1, end = -1, start = -1, refD = 0, refL = 0;
                int off = y * width, prev = y == 0 ? 0 : off - width;
                int left = a[off];
                for (int x = 1; x < width; x++)
                {
                    int c = a[off + x], dy = c - a[prev + x], dx = c - left;
                    left = c;
                    if (dx > 29 || dx < -29 || dy > 29 || dy < -29)
                    {
                        if (lo < 0)
                            lo = x;
                        end = x;
                    }
                    else if (lo >= 0 && x - end >= 2)
                    {
                        rr[nr].Left = lo;
                        rr[nr++].Right = end;
                        lo = -1;
                    }

                    if (start >= 0 && (dy - refD > 8 || refD - dy > 8 || c - refL > 7 || refL - c > 7))
                    {
                        if (x - start >= 15 && x - start <= 230 && lines.Count < 4096)
                            lines.Add(new Edge{X = start, R = x, Y = y, D = refD});
                        start = -1;
                    }

                    if (start < 0 && (dy >= 9 || dy <= -9))
                    {
                        start = x;
                        refD = dy;
                        refL = c;
                    }
                }

                if (start >= 0 && width - start >= 15 && width - start <= 230 && lines.Count < 4096)
                    lines.Add(new Edge{X = start, R = width, Y = y, D = refD});
                if (lo >= 0)
                {
                    rr[nr].Left = lo;
                    rr[nr++].Right = end;
                }

                row.Count = nr;
            }
        }

        int Root(int i)
        {
            while (blobs[i].Parent != i)
            {
                blobs[i].Parent = blobs[blobs[i].Parent].Parent;
                i = blobs[i].Parent;
            }

            return i;
        }

        void Merge(int i, int j)
        {
            blobs[i].X = Math.Min(blobs[i].X, blobs[j].X);
            blobs[i].R = Math.Max(blobs[i].R, blobs[j].R);
            blobs[i].Y = Math.Min(blobs[i].Y, blobs[j].Y);
            blobs[i].B = Math.Max(blobs[i].B, blobs[j].B);
            blobs[i].Count += blobs[j].Count;
            blobs[j].Parent = i;
        }

        // Abstain on photos without enough constant-colour UI surfaces. Also suppress OCR-only
        // guesses in this case. Real controls supplied by the caller still take precedence.
        bool HasPanels()
        {
            if (w < 64 || h < 64)
                return true;
            int good = 0, total = 0;
            for (int y = 0; y + 20 < h; y += 8)
                for (int x = 0; x + 20 < w; x += 8)
                {
                    int p = y * w + x, q = p + 20 * w;
                    byte v = luma[p];
                    total++;
                    if (v == luma[p + 20] && v == luma[q] && v == luma[q + 20])
                        good++;
                }

            return good * 100 >= total * 3;
        }

        void Components()
        {
            int capacity = 0;
            for (int y = 0; y < h; y++)
                capacity += rows[y].Count;
            if (capacity > 130000)
                return; // abstain on extreme texture
            if (blobs == null || blobs.Length < capacity)
                blobs = new Blob[capacity + 512];
            int n = 0;
            for (int y = 0; y < h; y++)
            {
                var row = rows[y];
                var prev = rows[Math.Max(y - 1, 0)].Runs;
                int last = y == 0 ? 0 : rows[y - 1].Count;
                for (int k = 0, p = 0; k < row.Count; k++)
                {
                    int l = row.Runs[k].Left, r = row.Runs[k].Right;
                    while (p < last && prev[p].Right < l - 1)
                        p++;
                    int id = -1;
                    for (int t = p; t < last && prev[t].Left <= r + 1; t++)
                    {
                        int j = Root(prev[t].Index);
                        if (id < 0)
                            id = j;
                        else if (id != j)
                            Merge(id, j);
                    }

                    if (id < 0)
                    {
                        id = n++;
                        blobs[id] = new Blob{X = l, R = r, Y = y, Parent = id};
                    }

                    row.Runs[k].Index = id;
                    blobs[id].X = Math.Min(l, blobs[id].X);
                    blobs[id].R = Math.Max(r, blobs[id].R);
                    blobs[id].B = y;
                    blobs[id].Count += r - l + 1;
                }
            }

            for (int i = 0; i < n; i++)
            {
                var b = blobs[i];
                int dx = b.R - b.X + 1, dy = b.B - b.Y + 1;
                if (b.Parent != i || dx < 5 || dy < 5 || dx > 24 || dy > 24 ||
                    dx * 2 < dy || dy * 2 < dx || b.Count < 13 || b.Count * 5 < dx * dy)
                    continue;
                if (icons.Count >= 800)
                    break;
                icons.Add(new Rectangle(b.X, b.Y, dx, dy));
            }
        }

        // Noise guard: look for quiet space around compact glyphs, plus neighbours along an axis.
        int Busy(Rectangle b)
        {
            int x0 = Math.Max(0, b.Left - 3), x1 = Math.Min(w - 1, b.Right + 2);
            int y0 = Math.Max(0, b.Top - 3), y1 = Math.Min(h - 1, b.Bottom + 2), n = 0;
            for (int x = x0 + 1; x <= x1; x++)
            {
                if (Math.Abs(luma[y0 * w + x] - luma[y0 * w + x - 1]) > 20)
                    n++;
                if (Math.Abs(luma[y1 * w + x] - luma[y1 * w + x - 1]) > 20)
                    n++;
            }

            for (int y = y0 + 1; y <= y1; y++)
            {
                if (Math.Abs(luma[y * w + x0] - luma[(y - 1) * w + x0]) > 20)
                    n++;
                if (Math.Abs(luma[y * w + x1] - luma[(y - 1) * w + x1]) > 20)
                    n++;
            }

            return n;
        }

        Rectangle Source(Rectangle b)
        {
            return new Rectangle(b.X * step, b.Y * step, b.Width * step, b.Height * step);
        }

        void Strips()
        {
            for (int i = 0; i < icons.Count; i++)
            {
                Rectangle b = icons[i];
                int x = X(b), y = Y(b);
                int busy = Busy(b);
                if (busy > 6)
                    continue;
                int vertical = 0, horizontal = 0;
                for (int j = 0; j < icons.Count; j++)
                {
                    Rectangle c = icons[j];
                    int dx = Math.Abs(x - X(c)), dy = Math.Abs(y - Y(c));
                    if (dy > 100 || dx > 100 || Math.Abs(c.Height - b.Height) > 7)
                        continue;
                    if (dx <= 3 && dy >= 9 && dy >= (b.Height + c.Height) / 2 + 2)
                        vertical++;
                    if (dy <= 3 && dx >= 9 && dx >= (b.Width + c.Width) / 2 + 2)
                        horizontal++;
                }

                int support = Math.Max(vertical, horizontal);
                bool rim = x < 0.12 * w || x > 0.87 * w || y < 0.14 * h || y > 0.90 * h;
                if (support < 2 && !(rim && support == 1 && busy <= 2))
                    continue;
                if (!rim && support < 3)
                    continue;
                pool.Add(new Mark(Source(b), "icon", 61 + Math.Min(12, support * 2) + (rim ? 5 : 0)));
            }
        }

        // Recover a missing item on a regularly spaced rail only with visible ink.
        void Recover()
        {
            int n = pool.Count;
            if (n > 256)
                return; // Skip inference on dense grids.
            for (int i = 0; i < n; i++)
            {
                var a = pool[i].Box;
                int x = X(a) / step, y = Y(a) / step;
                if (x > w / 6 && x < 5 * w / 6)
                    continue;
                for (int j = 0; j < n; j++)
                {
                    var b = pool[j].Box;
                    int d = (Y(b) - Y(a)) / step;
                    if (Math.Abs(d) < 14 || Math.Abs(d) > 27 || Math.Abs(X(b) - X(a)) > step * 2)
                        continue;
                    int cy = y + d * 2;
                    bool next = false, present = false;
                    for (int k = 0; k < n; k++)
                    {
                        var c = pool[k].Box;
                        if (Math.Abs(X(c) / step - x) > 3)
                            continue;
                        if (Math.Abs(Y(c) / step - cy) < Math.Abs(d) / 2)
                            present = true;
                        if (Math.Abs(Y(c) / step - cy - d) <= 4)
                            next = true;
                    }

                    int pad = Math.Abs(d) / 3;
                    if (next && !present && x >= pad && x + pad < w && cy >= pad && cy + pad < h &&
                        Ink(x - pad, x + pad, cy - pad, cy + pad) >= 8)
                        pool.Add(new Mark(Source(new Rectangle(x - pad, cy - pad, pad * 2, pad * 2)), "rail", 77));
                }
            }
        }

        // A filled control has opposing parallel edges and visible ink inside.
        int Ink(int x0, int x1, int y0, int y1)
        {
            int count = 0;
            for (int y = Math.Max(0, y0); y < Math.Min(h, y1); y++)
                for (int i = y * w + Math.Max(1, x0), to = y * w + Math.Min(w, x1); i < to; i++)
                    if (Math.Abs(luma[i] - luma[i - 1]) > 32)
                        count++;
            return count;
        }

        void Panels()
        {
            foreach (var band in bands)
                edges.AddRange(band.lines);
            if (edges.Count > 6500)
                return;
            int comparisons = 0;
            for (int i = 0; i < edges.Count; i++)
            {
                Edge e = edges[i];
                int len = e.R - e.X;
                if (e.D > 42 && e.Y >= 11 && e.Y + 5 < h)
                {
                    int l = e.X, r = e.R, p = e.Y * w;
                    while (l > 1 && Math.Abs(luma[p + l - 1] - luma[p + e.X]) <= 12)
                        l--;
                    while (r < w && Math.Abs(luma[p + r] - luma[p + e.X]) <= 12)
                        r++;
                    // A node has a bright underline, ink above and quiet space below.
                    if (r - l >= 28 && r - l <= 115 && Ink(l + 4, r - 4, e.Y - 9, e.Y - 1) >= 9 &&
                        Ink(l + 4, r - 4, e.Y + 2, e.Y + 5) < 12 &&
                        luma[p + (l + r) / 2] - luma[p + w + (l + r) / 2] >= 32)
                        pool.Add(new Mark(Source(new Rectangle(l, e.Y - 10, r - l, 11)), "node", 93));
                }

                for (int j = i + 1; j < edges.Count; j++)
                {
                    if (++comparisons > 500000)
                        return;
                    Edge f = edges[j];
                    int dy = f.Y - e.Y;
                    if (dy > 35)
                        break;
                    if (dy < 9 || e.D * f.D >= 0 || Math.Abs(e.X - f.X) > 4 || Math.Abs(e.R - f.R) > 4 || len < dy * 1.2 || len > dy * 10)
                        continue;
                    if (Ink(e.X + 2, e.R - 2, e.Y + 2, f.Y - 1) < 8)
                        continue;
                    pool.Add(new Mark(Source(new Rectangle(e.X, e.Y, len, dy)), len >= 6 * dy ? "field" : "button", 85));
                    break;
                }
            }
        }

        void Words(IList<Hint> words)
        {
            if (words == null || words.Count == 0)
                return;
            // Suppress letter fragments and counters before assigning captions.
            foreach (var m in pool)
                if (m.Kind == "icon" || m.Kind == "rail")
                {
                    foreach (var word in words)
                    {
                        if (word.Text.Length == 1 && (!char.IsLower(word.Text[0]) || word.Box.Height < step * 9))
                            continue;
                        if (Rectangle.Inflate(word.Box, step, step).Contains(m.Center) && word.Box.Height >= m.Box.Height * 0.35)
                        {
                            m.Score = -1;
                            break;
                        }
                    }
                }

            pool.RemoveAll(m => m.Score < 0);
            var segments = new Dictionary<Mark, List<Hint>>();
            for (int i = 0; i < words.Count; i++)
            {
                Hint start = words[i];
                Rectangle r = start.Box;
                string label = start.Text;
                int n = 1;
                while (i + 1 < words.Count && words[i + 1].Line == start.Line)
                {
                    var other = words[i + 1];
                    int gap = other.Box.Left - r.Right;
                    if (gap > Math.Max(3, r.Height * 0.78) || gap < -2 || Math.Abs(Y(r) - Y(other.Box)) > r.Height * 0.6)
                        break;
                    r = Rectangle.Union(r, other.Box);
                    if (n < 5 && label.Length <= 40) label += " " + other.Text;
                    n++;
                    i++;
                }

                if (!bounds.Contains(r) || r.Height < 5 || r.Height > step * 19 || r.Width < 5 ||
                    label.Length < 2 || label.Length > 40 || n > 5)
                    continue;
                Mark hit = null;
                for (int k = 0; k < pool.Count; k++)
                {
                    var m = pool[k];
                    if (m.Kind == "text")
                        continue;
                    if (m.Box.Contains(X(r), Y(r)) && m.Box.Width >= r.Width * 0.7 && (hit == null || m.Score > hit.Score))
                        hit = m;
                }

                if (hit != null)
                {
                    if (string.IsNullOrEmpty(hit.Label))
                        hit.Label = label;
                    if ((hit.Kind == "button" || hit.Kind == "field") && hit.Box.Width >= 4 * hit.Box.Height)
                    {
                        List<Hint> group;
                        if (!segments.TryGetValue(hit, out group))
                            segments[hit] = group = new List<Hint>();
                        group.Add(new Hint(r, label));
                    }

                    continue;
                }

                // Fold a nearby caption into the icon to avoid duplicate marks.
                if (label.Length >= 3 && char.IsLetter(label[0]) && !label.EndsWith(":"))
                    foreach (var m in pool)
                    {
                        if (m.Kind != "icon" || m.Label != null)
                            continue;
                        int gap = r.Left - m.Box.Right;
                        if (gap >= 2 * step && gap <= Math.Max(r.Height * 1.65, step * 9) &&
                            Math.Abs(Y(r) - Y(m.Box)) <= Math.Max(3, r.Height / 3))
                        {
                            m.Label = label;
                            hit = m;
                            break;
                        }
                    }

                if (hit != null || n > 3 || label.Length > 26 || label.EndsWith(":") || label.EndsWith("."))
                    continue;
                int letters = 0;
                foreach (char c in label)
                    if (char.IsLetter(c))
                        letters++;
                if (letters < 2)
                    continue;
                bool menu = Y(r) < bounds.Height * 0.055;
                bool side = (X(r) > bounds.Width * 0.83 || X(r) < bounds.Width * 0.14);
                if (!menu && !side)
                    continue;
                bool peer = false;
                foreach (var word in words)
                {
                    int gap = Math.Max(word.Box.Left - r.Right, r.Left - word.Box.Right);
                    if (gap >= r.Height * 0.65 && gap <= r.Height * 3.5 &&
                        Math.Abs(Y(word.Box) - Y(r)) <= r.Height / 3 &&
                        word.Text.Length >= 2 && char.IsLetter(word.Text[0]))
                    {
                        peer = true;
                        break;
                    }
                }

                if (side && n == 1 && label.Length >= 4 && r.Height < step * 10 && X(r) > bounds.Width * 0.89 && Y(r) < bounds.Height * 0.8)
                    foreach (var m in pool)
                        if ((m.Kind == "button" || m.Kind == "icon") && Math.Abs(Y(m.Box) - Y(r)) <= r.Height / 2 &&
                            r.Left - m.Box.Right >= 0 && r.Left - m.Box.Right <= r.Height * 2)
                        {
                            peer = true;
                            break;
                        }

                if (peer && char.IsLetter(label[0]) && (label.Length == 1 || label[1] != ' ') && n <= 2 && r.Height <= step * 14)
                    pool.Add(new Mark(r, "text", menu ? 76 : 73, label));
            }

            // A bezel around multiple spaced labels may be a segmented control.
            foreach (var pair in segments)
            {
                var group = pair.Value;
                if (group.Count < 2 || group.Count > 6)
                    continue;
                group.Sort((a, b) => a.Box.Left.CompareTo(b.Box.Left));
                bool separate = true;
                for (int j = 1; j < group.Count; j++)
                {
                    var a = group[j - 1].Box;
                    var b = group[j].Box;
                    if (b.Left - a.Right < Math.Max(a.Height, b.Height) || Math.Abs(Y(b) - Y(a)) > a.Height / 2)
                        separate = false;
                }

                if (!separate)
                    continue;
                pool.Remove(pair.Key);
                foreach (var seg in group)
                    pool.Add(new Mark(seg.Box, "segment", 86, seg.Text));
            }
        }

        static bool Same(Rectangle a, Rectangle b)
        {
            if (Math.Abs(X(a) - X(b)) * 5 <= Math.Max(a.Width, b.Width) * 3 &&
                Math.Abs(Y(a) - Y(b)) * 5 <= Math.Max(a.Height, b.Height) * 3 &&
                Math.Max(a.Width, b.Width) <= 2 * Math.Min(a.Width, b.Width) &&
                Math.Max(a.Height, b.Height) <= 2 * Math.Min(a.Height, b.Height))
                return true;
            if (!a.IntersectsWith(b))
                return false;
            if (a.Contains(X(b), Y(b)) && b.Contains(X(a), Y(a)))
                return true;
            long ab = Area(Rectangle.Intersect(a, b)), aa = Area(a), bb = Area(b);
            return ab * 100 >= (aa + bb - ab) * 39 || ab * 100 >= Math.Min(aa, bb) * 74;
        }

        static int Order(Mark a, Mark b)
        {
            int d = b.Score.CompareTo(a.Score);
            if (d != 0)
                return d;
            d = Y(a.Box).CompareTo(Y(b.Box));
            if (d != 0)
                return d;
            d = X(a.Box).CompareTo(X(b.Box));
            if (d != 0)
                return d;
            return string.CompareOrdinal(a.Label, b.Label);
        }

        internal List<Mark> Detect(Bitmap image, IList<Hint> words = null, IList<Hint> controls = null, Rectangle[] ignore = null)
        {
            pool.Clear();
            icons.Clear();
            edges.Clear();
            if (image.Width < 1 || image.Height < 1 || (long)image.Width * image.Height > 64000000)
                throw new ArgumentOutOfRangeException();
            using (var r = new Raster(image))
            {
                Setup(r.Size, r.Bytes);
                if (w >= 8 && h >= 8)
                    Raster.Each(bands.Length, i => Sample(r, i));
            }

            if (w >= 8 && h >= 8 && HasPanels())
            {
                Raster.Each(bands.Length, Scan);
                Components();
                Strips();
                Recover();
                Panels();
                Words(words);
            }

            if (controls != null)
                foreach (var c in controls)
                    if (c.Box.Width > 0 && c.Box.Height > 0 && bounds.Contains(c.Box) && Area(c.Box) < Area(bounds) / 6)
                        pool.Add(new Mark(c.Box, c.Kind ?? "uia", 100, c.Text));
            if (ignore != null)
                foreach (var r in ignore)
                    pool.RemoveAll(m => r.Contains(m.Center));
            pool.Sort(Order);
            var result = new List<Mark>();
            foreach (var m in pool)
            {
                if (result.Count == MaxMarks)
                    break;
                Mark other = null;
                foreach (var b in result)
                    if (Same(m.Box, b.Box))
                    {
                        other = b;
                        break;
                    }

                if (other != null)
                {
                    if (string.IsNullOrEmpty(other.Label) && !string.IsNullOrEmpty(m.Label))
                        other.Label = m.Label;
                    continue;
                }

                result.Add(m);
            }

            result.Sort(delegate (Mark a, Mark b)
            {
                int d = ((Y(a.Box) + step * 4) / (step * 8)).CompareTo((Y(b.Box) + step * 4) / (step * 8));
                if (d == 0)
                    d = X(a.Box).CompareTo(X(b.Box));
                return d == 0 ? Order(a, b) : d;
            });
            for (int i = 0; i < result.Count; i++)
                result[i].Id = i + 1;
            return result;
        }

        static Rectangle Project(Rectangle b, Size src, Size dst)
        {
            return Rectangle.FromLTRB(b.X * dst.Width / src.Width, b.Y * dst.Height / src.Height,
                (b.Right * dst.Width + src.Width - 1) / src.Width,
                (b.Bottom * dst.Height + src.Height - 1) / src.Height);
        }

        // A sidebar caption may be absent from the detected target boxes.
        static readonly int[] SidebarSides = { 1, 2, 3, 0 }; // left, above, below, right

        static bool Place(List<Mark> all, int k, Size size)
        {
            var m = all[k];
            var r = m.View;
            int bw = k < 9 ? 19 : k < 99 ? 25 : 31, bh = 16, x = X(r), y = Y(r);
            if (size.Width < bw + 2 || size.Height < bh + 2)
                return false;
            bool sidebar = x < size.Width / 5 && r.Width <= 48 &&
                (m.Kind == "icon" || m.Kind == "rail" || m.Kind == "button");
            for (int radius = 0; radius <= 3; radius++)
                for (int z = 0; z <= 2 * radius; z++)
                    for (int j = 0; j < 4; j++)
                    {
                        int shift = z % 2 == 0 ? z / 2 : -(z + 1) / 2;
                        int side = sidebar ? SidebarSides[j] : m.Kind == "icon" && m.Label != null && j < 2 ? 1 - j : j;
                        int along = shift * (side < 2 ? bh + 1 : bw + 1), extra = (radius - Math.Abs(shift)) * (side < 2 ? bw + 1 : bh + 1);
                        int l = side == 0 ? r.Right + 2 + extra : side == 1 ? r.Left - 2 - bw - extra : x - bw / 2 + along;
                        int t = side == 2 ? r.Top - 2 - bh - extra : side == 3 ? r.Bottom + 2 + extra : y - bh / 2 + along;
                        if (l < 1 || t < 1 || l + bw >= size.Width || t + bh >= size.Height)
                            continue;
                        var candidate = new Rectangle(l, t, bw, bh);
                        var safe = Rectangle.Inflate(candidate, 1, 1);
                        bool clean = true;
                        for (int i = 0; i < all.Count; i++)
                        {
                            if (i < k && safe.IntersectsWith(all[i].Badge))
                            {
                                clean = false;
                                break;
                            }

                            var target = all[i].View;
                            if (safe.IntersectsWith(target))
                            {
                                clean = false;
                                break;
                            }
                        }

                        if (clean)
                        {
                            m.Badge = candidate;
                            return true;
                        }
                    }

            return false;
        }

        // If no collision-free local placement exists, omit the candidate from BOTH outputs.
        internal static void Layout(List<Mark> marks, Size src, Size dst)
        {
            foreach (var m in marks)
            {
                m.View = Project(m.Box, src, dst);
                m.Badge = Rectangle.Empty;
            }

            for (int i = 0; i < marks.Count;)
            {
                if (!Place(marks, i, dst))
                {
                    marks.RemoveAt(i);
                    continue;
                }

                marks[i].Id = i + 1;
                i++;
            }
        }

        internal static void Draw(Bitmap preview,List<Mark> marks){
            var mint=Color.FromArgb(108,255,217);
            var dark=Color.FromArgb(4,23,32);
            using(var g=Graphics.FromImage(preview))
            using(var edge=new Pen(mint,1))
            using(var shadow=new Pen(dark,3))
            using(var fill=new SolidBrush(mint))
            using(var ink=new SolidBrush(dark))
            using(var font=new Font("Segoe UI",11,FontStyle.Bold,GraphicsUnit.Pixel))
            using(var format=new StringFormat{Alignment=StringAlignment.Center,LineAlignment=StringAlignment.Center,FormatFlags=StringFormatFlags.NoWrap}){
                g.SmoothingMode=SmoothingMode.None;
                foreach(var m in marks){
                    var r=m.View;var badge=m.Badge;
                    int x=X(badge),y=Y(badge),tx=Math.Max(r.Left,Math.Min(x,r.Right-1)),ty=Math.Max(r.Top,Math.Min(y,r.Bottom-1));
                    g.DrawLine(shadow,tx,ty,x,y);g.DrawLine(edge,tx,ty,x,y);
                    g.DrawRectangle(edge,r.X,r.Y,r.Width-1,r.Height-1);
                }
                g.TextRenderingHint=TextRenderingHint.AntiAliasGridFit;
                g.SmoothingMode=SmoothingMode.AntiAlias;
                using(var border=new Pen(dark,1)){
                    foreach(var m in marks){
                        var b=m.Badge;
                        using(var path=new GraphicsPath()){
                            path.AddArc(b.Left,b.Top,8,b.Height-1,90,180);
                            path.AddArc(b.Right-9,b.Top,8,b.Height-1,270,180);
                            path.CloseFigure();
                            g.FillPath(fill,path);g.DrawPath(border,path);
                        }
                        g.DrawString("["+m.Id.ToString(CultureInfo.InvariantCulture)+"]",font,ink,b,format);
                    }
                }
            }
        }
    }
}
