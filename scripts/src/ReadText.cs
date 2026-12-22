using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using Windows.Globalization;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace Slop
{
    // The engine lives only in the armed helper. Pixels go directly into WinRT memory.
    internal static class ReadText
    {
        static OcrEngine engine,second;
        static string language;
        static OcrEngine Engine(string tag)
        {
            if (engine != null && language == tag) return engine;
            var installed = OcrEngine.AvailableRecognizerLanguages;
            var chosen = installed.FirstOrDefault(x => tag.Equals(x.LanguageTag, StringComparison.OrdinalIgnoreCase));
            if (chosen == null && tag.Length == 2)
                chosen = installed.FirstOrDefault(x => x.LanguageTag.StartsWith(tag+"-", StringComparison.OrdinalIgnoreCase));
            var candidate = tag == "auto" ? OcrEngine.TryCreateFromUserProfileLanguages() :
                chosen == null ? null : OcrEngine.TryCreateFromLanguage(chosen);
            if (candidate == null)
                throw new Exception("OCR language unavailable. Installed languages: " +
                    string.Join(", ", installed.Select(x => x.LanguageTag)));
            second=null;
            language = tag;
            return engine = candidate;
        }

        internal sealed class Reading
        {
            public string language;
            public object bounds;
            public List<object> lines;
            public bool partial;
        }
        public static Reading Read(Bitmap image, Rectangle bounds, Map a, bool exact=false,long deadline=long.MaxValue)
        {
            var reader = Engine(Opt.Str(a,"language","auto"));
            string match = Opt.Str(a,"title","");
            int limit = Opt.Num(a,"limit",1,200,60);
            int w,h;
            var recognized = Recognize(image,reader,Opt.Num(a,"max",128,4096,4096),deadline,out w,out h);
            var lines = new List<object>();
            bool more = false;
            foreach (var line in recognized)
            {
                if (line.Words.Count == 0 || (exact ?
                    !String.Equals(line.Text,match,StringComparison.OrdinalIgnoreCase) :
                    line.Text.IndexOf(match,StringComparison.OrdinalIgnoreCase) < 0)) continue;
                int start=line.Text.IndexOf(match,StringComparison.OrdinalIgnoreCase), cursor=0;
                var words=new List<Word>();
                foreach(var word in line.Words)
                {
                    if(match.Length==0 || exact)
                    {
                        if(word.BoundingRect.Width>0 && word.BoundingRect.Height>0) words.Add(word);
                        continue;
                    }
                    if(cursor>=start+match.Length) break;
                    int pos=line.Text.IndexOf(word.Text,cursor,StringComparison.OrdinalIgnoreCase);
                    if(pos<0) { words.Clear(); break; }
                    cursor=pos+word.Text.Length;
                    if(cursor>start && pos<start+match.Length &&
                        word.BoundingRect.Width>0 && word.BoundingRect.Height>0) words.Add(word);
                }
                if(words.Count==0) continue;
                var r=Span(words,bounds,w,h);
                if(r.Width<=0 || r.Height<=0) continue;
                if (lines.Count == limit) { more=true; break; }
                lines.Add(new {text=line.Text, x=r.X+r.Width/2, y=r.Y+r.Height/2, bounds=Desktop.Box(r)});
            }
            return new Reading {language=reader.RecognizerLanguage.LanguageTag,bounds=Desktop.Box(bounds),lines=lines,partial=more};
        }

        // Look up every text in one pass at full resolution, best matches first.
        // With rows, also collect the text itself, split where a line has a wide
        // gap, so a label and its value stay apart.
        internal static List<Capture.Spot>[] Find(Bitmap image,Rectangle bounds,string[] texts,List<Capture.Spot> rows=null)
        {
            int w,h;
            var recognized=Recognize(image,Engine("auto"),int.MaxValue,long.MaxValue,out w,out h);
            var lines=recognized.Select(line=>
                line.Words.Where(word=>word.BoundingRect.Width>0 && word.BoundingRect.Height>0).ToArray()).ToArray();
            var names=lines.Select(line=>line.Select(word=>word.Text).ToArray()).ToArray();
            Action<List<Capture.Spot>,int,int,int,int> add=delegate(List<Capture.Spot> spots,int line,int first,int last,int rank)
            {
                var r=Span(lines[line].Skip(first).Take(last-first+1),bounds,w,h);
                if(r.Width>0 && r.Height>0) spots.Add(new Capture.Spot {Text=string.Join(" ",names[line],first,last-first+1),
                    X=r.X+r.Width/2,Y=r.Y+r.Height/2,Box=r,Rank=rank});
            };
            if(rows!=null) for(int i=0;i<lines.Length;i++)
                for(int first=0,last=0;last<lines[i].Length;last++)
                {
                    var word=lines[i][last].BoundingRect;
                    if(last+1<lines[i].Length && lines[i][last+1].BoundingRect.Left-word.Right<=1.5*word.Height) continue;
                    add(rows,i,first,last,LabelMatch.Exact);
                    first=last+1;
                }
            return texts.Select(text=>
            {
                var spots=new List<Capture.Spot>();
                foreach(var run in LabelMatch.Search(names,text)) add(spots,run.Line,run.First,run.Last,run.Rank);
                return spots;
            }).ToArray();
        }

        // Screen bounds of recognized words, clipped to the source image.
        static Rectangle Span(IEnumerable<Word> words,Rectangle bounds,int w,int h)
        {
            double sx=bounds.Width/(double)w, sy=bounds.Height/(double)h;
            return Rectangle.FromLTRB(
                bounds.X+Math.Max(0,(int)Math.Floor(words.Min(word=>word.BoundingRect.Left)*sx)),
                bounds.Y+Math.Max(0,(int)Math.Floor(words.Min(word=>word.BoundingRect.Top)*sy)),
                bounds.X+Math.Min(bounds.Width,(int)Math.Ceiling(words.Max(word=>word.BoundingRect.Right)*sx)),
                bounds.Y+Math.Min(bounds.Height,(int)Math.Ceiling(words.Max(word=>word.BoundingRect.Bottom)*sy)));
        }

        static byte[] Pixels(Bitmap image,Rectangle tile)
        {
            int w=tile.Width,h=tile.Height;
            var pixels=new byte[checked(w*h*4)];
            // GDI+ expands 24-bit pixels here. A same-size redraw is not needed.
            var data=image.LockBits(tile,ImageLockMode.ReadOnly,PixelFormat.Format32bppRgb);
            try
            {
                if(data.Stride==w*4) Marshal.Copy(data.Scan0,pixels,0,pixels.Length);
                else for(int row=0;row<h;row++)
                    Marshal.Copy(IntPtr.Add(data.Scan0,row*data.Stride),pixels,row*w*4,w*4);
            }
            finally { image.UnlockBits(data); }
            return pixels;
        }

        sealed class Word
        {
            internal string Text;
            internal Windows.Foundation.Rect BoundingRect;
        }
        sealed class Line
        {
            internal string Text;
            internal List<Word> Words;
        }
        static IEnumerable<Line> Lines(OcrResult result,int offset)
        {
            foreach(var line in result.Lines)
            {
                var words=new List<Word>();
                foreach(var word in line.Words)
                {
                    var box=word.BoundingRect;
                    box.X+=offset;
                    words.Add(new Word {Text=word.Text,BoundingRect=box});
                }
                if(words.Count!=0) yield return new Line {Text=line.Text,Words=words};
            }
        }

        // Identify duplicate ink geometrically. The clipped version of a word
        // can have entirely different spelling. Equal text elsewhere is a tie.
        static bool Duplicate(Word a,Word b)
        {
            var x=a.BoundingRect;
            var y=b.BoundingRect;
            double w=Math.Min(x.Width,y.Width),h=Math.Min(x.Height,y.Height);
            return w>0 && h>0 && Math.Min(x.Right,y.Right)-Math.Max(x.Left,y.Left)>=w*.55 &&
                Math.Min(x.Bottom,y.Bottom)-Math.Max(x.Top,y.Top)>=h*.6;
        }

        // A word wider than the overlap can be clipped at both cuts. Either
        // engine may even omit its fragment. Check before trimming either side.
        static bool NeedsUnsplit(List<Line> left,List<Line> right,int seam,int pad)
        {
            // WinRT can omit the last partial glyph from the bounding box.
            // Allow a glyph's width at the cut, especially for large type.
            int start=seam-pad,end=seam+pad;
            var ends=left.SelectMany(l=>l.Words).Select(w=>w.BoundingRect)
                .Where(r=>r.Right>=end-Math.Max(3,r.Height)).ToList();
            if(ends.Any(a=>a.Left<=start+3)) return true;
            foreach(var b in right.SelectMany(l=>l.Words).Select(w=>w.BoundingRect))
            {
                if(b.Left>start+Math.Max(3,b.Height)) continue;
                if(b.Right>=end-3) return true;
                foreach(var a in ends)
                {
                    double h=Math.Min(a.Height,b.Height);
                    if(h>0 && a.Left<=b.Right+h && Math.Min(a.Bottom,b.Bottom)-Math.Max(a.Top,b.Top)>=h*.5)
                        return true;
                }
            }
            return false;
        }

        // If a word touches the cut edge well inside the other tile,
        // withhold that fragment even if the other engine missed the word.
        static void TrimEdge(Line line,int cut,bool left)
        {
            int removed=line.Words.RemoveAll(w=>left ? w.BoundingRect.Right>=cut-3 : w.BoundingRect.Left<=cut+3);
            if(removed!=0) line.Text=string.Join(" ",line.Words.Select(w=>w.Text));
        }
        static bool Adjacent(Line left,Line right,int seam)
        {
            var a=left.Words.OrderByDescending(w=>w.BoundingRect.Right).First().BoundingRect;
            var b=right.Words.OrderBy(w=>w.BoundingRect.Left).First().BoundingRect;
            double h=Math.Min(a.Height,b.Height);
            return h>0 && a.Right<=seam && b.Left>=seam && b.Left-a.Right<=h*.75 &&
                Math.Min(a.Bottom,b.Bottom)-Math.Max(a.Top,b.Top)>=h*.6;
        }

        static List<Line> Merge(List<Line> left,List<Line> right,int seam,int pad,bool rtl,Func<List<Line>> unsplit)
        {
            if(NeedsUnsplit(left,right,seam,pad)) return unsplit();
            var boundary=left.Where(l=>l.Words.Any(w=>w.BoundingRect.Right>=seam-pad)).ToList();
            foreach(var line in boundary) TrimEdge(line,seam+pad,true);
            boundary.RemoveAll(line=>line.Words.Count==0);
            left.RemoveAll(line=>line.Words.Count==0);
            foreach(var line in right)
            {
                Session.Check();
                if(!line.Words.Any(w=>w.BoundingRect.Left<=seam+pad)) { left.Add(line); continue; }
                TrimEdge(line,seam-pad,false);
                if(line.Words.Count==0) continue;
                // The engines can split a row differently. Consume all groups
                // sharing actual ink, including a split of one merged label.
                var matches=boundary.Where(other=>line.Words.Any(b=>other.Words.Any(a=>Duplicate(a,b)))).ToList();
                if(matches.Count==0)
                {
                    var near=boundary.FirstOrDefault(other=>Adjacent(other,line,seam));
                    if(near==null) { left.Add(line); continue; }
                    matches.Add(near);
                }
                var joined=matches[0];
                var words=matches.SelectMany(l=>l.Words).ToList();
                for(int i=1;i<matches.Count;i++) { boundary.Remove(matches[i]); left.Remove(matches[i]); }

                // Prefer complete words, then the tile farther from its cut.
                // Preserve WinRT's original spacing for intact lines.
                foreach(var b in line.Words)
                {
                    var hit=words.Find(a=>Duplicate(a,b));
                    if(hit!=null)
                    {
                        var x=hit.BoundingRect;
                        var y=b.BoundingRect;
                        if(y.Width<x.Width*.90 || (x.Width>=y.Width*.90 && x.Left+x.Right<2*seam)) continue;
                        words.RemoveAll(a=>Duplicate(a,b));
                    }
                    words.Add(b);
                }
                if(words.SequenceEqual(joined.Words)) continue;
                if(words.SequenceEqual(line.Words)) { joined.Words=words; joined.Text=line.Text; continue; }
                joined.Words=words.OrderBy(w=>rtl ? -w.BoundingRect.Right : w.BoundingRect.Left).ToList();
                joined.Text=string.Join(" ",joined.Words.Select(w=>w.Text));
            }
            return left.OrderBy(l=>l.Words.Min(w=>w.BoundingRect.Top))
                .ThenBy(l=>rtl ? -l.Words.Max(w=>w.BoundingRect.Right) : l.Words.Min(w=>w.BoundingRect.Left)).ToList();
        }

        // Prepare each tile synchronously, so two locks never overlap on the
        // GDI+ image. WinRT can recognize the first while we copy the second.
        static async Task<OcrResult> Tile(Bitmap image,Rectangle box,OcrEngine reader,long deadline)
        {
            Session.Check();
            if(Session.UiTime>=deadline) throw new TimeoutException("OCR deadline reached.");
            using(var input=SoftwareBitmap.CreateCopyFromBuffer(WinRt.Buffer(Pixels(image,box)),
                BitmapPixelFormat.Bgra8,box.Width,box.Height,BitmapAlphaMode.Ignore))
            {
                if(Session.UiTime>=deadline) throw new TimeoutException("OCR deadline reached.");
                return await reader.RecognizeAsync(input).TaskFor().ConfigureAwait(false);
            }
        }

        static List<Line> Recognize(Bitmap image,OcrEngine reader,int max,long deadline,out int w,out int h)
        {
            max = Math.Min((int)OcrEngine.MaxImageDimension,max);
            double ratio = Math.Min(1, max / (double)Math.Max(image.Width,image.Height));
            w = Math.Max(1,(int)Math.Round(image.Width * ratio));
            h = Math.Max(1,(int)Math.Round(image.Height * ratio));
            if (w < 16 || h < 16) throw new Exception("OCR region too small. Increase the crop padding.");
            int seam=w/2;
            const int pad=96; // Keep long UI labels intact across the seam.
            bool split=w>=1600 && h>=900;
            if(split && second==null) second=OcrEngine.TryCreateFromLanguage(reader.RecognizerLanguage);
            split=split && second!=null;
            var full=new Rectangle(0,0,w,h);
            using(var rgb=w==image.Width && h==image.Height ? null : new Bitmap(w,h,PixelFormat.Format32bppRgb))
            {
                if(rgb!=null) using(var g=Graphics.FromImage(rgb)) g.DrawImage(image,new Rectangle(0,0,w,h));
                var source=rgb ?? image;
                var first=Tile(source,new Rectangle(0,0,split ? seam+pad : w,h),reader,deadline);
                var pending=split ? Task.WhenAll(first,Tile(source,new Rectangle(seam-pad,0,w-seam+pad,h),second,deadline))
                                  : Task.WhenAll(first);
                var recognized=WaitTiles(pending,deadline);
                var lines=Lines(recognized[0],0).ToList();
                if(split) lines=Merge(lines,Lines(recognized[1],seam-pad).ToList(),seam,pad,
                    reader.RecognizerLanguage.LayoutDirection==LanguageLayoutDirection.Rtl,
                    delegate {
                        var single=WaitTiles(Task.WhenAll(Tile(source,full,reader,deadline)),deadline);
                        return Lines(single[0],0).ToList();
                    });
                if(Session.UiTime>=deadline) throw new TimeoutException("OCR deadline reached.");
                return lines;
            }
        }

        static OcrResult[] WaitTiles(Task<OcrResult[]> pending,long deadline)
        {
            OcrResult[] recognized;
            try
            {
                while(!pending.IsCompleted)
                {
                    Session.Check();
                    Session.CheckDisplay();
                    long left=deadline-Session.UiTime;
                    if(left<=0) throw new TimeoutException("OCR deadline reached.");
                    try { pending.Wait((int)Math.Min(25L,left)); }
                    catch(AggregateException) { break; } // GetAwaiter unwraps the original failure.
                }
                recognized=pending.GetAwaiter().GetResult();
            }
            finally
            {
                if(!pending.IsCompleted)
                {
                    // Each Tile owns its input until WinRT finishes. A later
                    // request must not reuse either busy engine after a stop.
                    engine=second=null;
                    pending.ContinueWith(t=>{ if(t.IsFaulted) t.Exception.Handle(e=>true); },TaskScheduler.Default);
                }
            }
            Session.Check();
            Session.CheckDisplay();
            if(Session.UiTime>=deadline) throw new TimeoutException("OCR deadline reached.");
            return recognized;
        }
    }
}
