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
    internal static partial class ReadText
    {
        static OcrEngine engine;
        static OcrEngine[] team;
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
            team=null;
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
        public static Reading Read(Bitmap image, Rectangle bounds, Map a, bool exact=false,long deadline=long.MaxValue,
                                   bool bypassCache=false)
        {
            return ReadCore(image,bounds,a,exact,deadline,bypassCache,null);
        }
        internal static Reading ReadDesktop(Bitmap image,Capture.Region area,Map a,DxgiCapture.Stamp version)
        {
            return ReadCore(image,area.Box,a,false,long.MaxValue,false,new Observation(area,area.Box,version));
        }
        static Reading ReadCore(Bitmap image,Rectangle bounds,Map a,bool exact,long deadline,bool bypassCache,Observation live)
        {
            var reader = Engine(Opt.Str(a,"language","auto"));
            string match = Opt.Str(a,"title","");
            int limit = Opt.Num(a,"limit",1,200,60);
            int w,h;
            var recognized = RecognizeCore(image,reader,Opt.Num(a,"max",128,4096,4096),deadline,bypassCache,live,out w,out h);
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
        internal static List<Capture.Spot>[] Find(Bitmap image,Rectangle bounds,string[] texts,List<Capture.Spot> rows=null,
                                                   bool bypassCache=false)
        {
            return FindCore(image,bounds,texts,rows,bypassCache,null);
        }
        internal static List<Capture.Spot>[] FindDesktop(Bitmap image,Capture.Region area,Rectangle bounds,string[] texts,
                                                       List<Capture.Spot> rows,DxgiCapture.Stamp version)
        {
            return FindCore(image,bounds,texts,rows,false,new Observation(area,bounds,version));
        }
        static List<Capture.Spot>[] FindCore(Bitmap image,Rectangle bounds,string[] texts,List<Capture.Spot> rows,
                                            bool bypassCache,Observation live)
        {
            int w,h;
            var recognized=RecognizeCore(image,Engine("auto"),int.MaxValue,long.MaxValue,bypassCache,live,out w,out h);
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

        sealed class Word
        {
            internal string Text;
            internal Windows.Foundation.Rect BoundingRect;
        }
        sealed class Line
        {
            internal string Text;
            internal List<Word> Words;
            internal double Top { get { return Words.Min(w=>w.BoundingRect.Top); } }
            internal double Bottom { get { return Words.Max(w=>w.BoundingRect.Bottom); } }
            internal double Left { get { return Words.Min(w=>w.BoundingRect.Left); } }
            internal double Right { get { return Words.Max(w=>w.BoundingRect.Right); } }
        }
        static List<Line> Lines(OcrResult result)
        {
            var lines=new List<Line>();
            foreach(var line in result.Lines)
            {
                var words=new List<Word>();
                foreach(var word in line.Words) words.Add(new Word {Text=word.Text,BoundingRect=word.BoundingRect});
                if(words.Count!=0) lines.Add(new Line {Text=line.Text,Words=words});
            }
            return lines;
        }
        // Merging edits lines in place, so every caller gets its own copy.
        static List<Line> At(List<Line> lines,Point origin)
        {
            return lines.Select(line=>new Line {Text=line.Text,Words=line.Words.Select(word=>
            {
                var box=word.BoundingRect;
                box.X+=origin.X;
                box.Y+=origin.Y;
                return new Word {Text=word.Text,BoundingRect=box};
            }).ToList()}).ToList();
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
        static bool Share(Line a,Line b) { return a.Words.Any(x=>b.Words.Any(y=>Duplicate(x,y))); }

        // Pieces of one broken word overlap or touch. Two words have a space.
        static bool Apart(List<Word> parts)
        {
            var boxes=parts.Select(w=>w.BoundingRect).OrderBy(r=>r.Left).ToList();
            for(int i=1;i<boxes.Count;i++)
                if(boxes[i].Left-boxes[i-1].Right>Math.Min(boxes[i].Height,boxes[i-1].Height)*.2) return true;
            return false;
        }

        // Add another reading of the same pixels. A line that covers all the
        // words of the lines it meets replaces them. Otherwise add its new
        // words, and any that it shows in full where they had pieces. Words
        // that it runs together, as in "PlaceOrder", stay as they were.
        static void Adopt(List<Line> lines,Line line,bool rtl)
        {
            var matches=lines.Where(other=>Share(other,line)).ToList();
            if(matches.Count==0) { lines.Add(line); return; }
            var words=matches.SelectMany(l=>l.Words).ToList();
            var glued=line.Words.Where(b=>Apart(words.Where(a=>Duplicate(a,b)).ToList())).ToList();
            words.RemoveAll(a=>line.Words.Any(b=>Duplicate(a,b) && b.BoundingRect.Width>a.BoundingRect.Width*1.1 && !glued.Contains(b)));
            var added=line.Words.Where(b=>!glued.Contains(b) && !words.Any(a=>Duplicate(a,b))).ToList();
            if(matches.Count==1 && added.Count==0) return;
            lines.RemoveAll(matches.Contains);
            if(glued.Count!=0 || !words.All(a=>line.Words.Any(b=>Duplicate(a,b)))) Order(line=matches[0],words.Concat(added),rtl);
            lines.Add(line);
        }
        // Add only the words that no line has, each to the row it was read in.
        // Nothing already there is replaced.
        static void Fill(List<Line> lines,Line line,bool rtl)
        {
            var missing=line.Words.Where(b=>!lines.Any(other=>other.Words.Any(a=>Duplicate(a,b)))).ToList();
            if(missing.Count==0) return;
            if(missing.Count==line.Words.Count) { lines.Add(line); return; }
            var row=lines.First(other=>Share(other,line));
            Order(row,row.Words.Concat(missing),rtl);
        }
        static bool SameRow(Windows.Foundation.Rect a,Windows.Foundation.Rect b)
        {
            double h=Math.Min(a.Height,b.Height);
            return h>0 && Math.Min(a.Bottom,b.Bottom)-Math.Max(a.Top,b.Top)>=h*.5;
        }

        // A word wider than the overlap is clipped at both cuts, and either
        // engine may even omit its fragment. Return the lines that hold such
        // pieces. Check before trimming either side.
        static List<Line> Broken(List<Line> left,List<Line> right,int seam,int pad)
        {
            // WinRT can omit the last partial glyph from the bounding box.
            // Allow a glyph's width at the cut, especially for large type.
            int start=seam-pad,end=seam+pad;
            var before=left.SelectMany(l=>l.Words).Where(w=>w.BoundingRect.Right>=start).ToList();
            var after=right.SelectMany(l=>l.Words).Where(w=>w.BoundingRect.Left<=end).ToList();
            var ends=before.Where(w=>w.BoundingRect.Right>=end-Math.Max(3,w.BoundingRect.Height)).ToList();
            var starts=after.Where(w=>w.BoundingRect.Left<=start+Math.Max(3,w.BoundingRect.Height)).ToList();
            var broken=new List<Word>();
            broken.AddRange(ends.Where(a=>a.BoundingRect.Left<=start+3));
            broken.AddRange(starts.Where(b=>b.BoundingRect.Right>=end-3));
            foreach(var a in ends) foreach(var b in starts)
            {
                var x=a.BoundingRect;
                var y=b.BoundingRect;
                if(!SameRow(x,y) || x.Left>y.Right+Math.Min(x.Height,y.Height)) continue;
                // Two neighbors, each complete in the other tile, are no break.
                if(after.Any(w=>!starts.Contains(w) && Duplicate(w,a)) &&
                    before.Any(w=>!ends.Contains(w) && Duplicate(w,b))) continue;
                broken.Add(a);
                broken.Add(b);
            }
            if(broken.Count==0) return new List<Line>();
            Func<Line,bool> hit=line=>line.Words.Any(w=>w.BoundingRect.Right>=start && w.BoundingRect.Left<=end &&
                broken.Any(b=>SameRow(w.BoundingRect,b.BoundingRect)));
            return left.Where(hit).Concat(right.Where(hit)).ToList();
        }

        // Read only the rows with a broken word again, over the full extent of
        // their lines. Everything else keeps its first reading.
        static List<Line> Mend(List<Line> left,List<Line> right,int seam,int pad,Rectangle area,
                               Func<Rectangle[],List<Line>[]> read)
        {
            var mended=new List<Line>();
            var broken=Broken(left,right,seam,pad);
            if(broken.Count==0) return mended;
            var groups=new List<List<Line>>();
            double bottom=0;
            foreach(var line in broken.OrderBy(l=>l.Top))
            {
                if(groups.Count==0 || line.Top>=bottom) { groups.Add(new List<Line>()); bottom=line.Bottom; }
                groups[groups.Count-1].Add(line);
                bottom=Math.Max(bottom,line.Bottom);
            }
            int limit=(int)OcrEngine.MaxImageDimension;
            var boxes=new List<Rectangle>();
            foreach(var group in groups.ToList())
            {
                int margin=(int)Math.Max(12,Math.Min(72,group.Max(l=>l.Words.Max(w=>w.BoundingRect.Height))*.75));
                // An engine can miss its piece altogether. Then the end of the
                // word is unknown, so read on to the edge of that side.
                var box=Rectangle.Intersect(area,Rectangle.FromLTRB(
                    group.Any(left.Contains) ? (int)group.Min(l=>l.Left)-margin : area.Left,(int)group.Min(l=>l.Top)-margin,
                    group.Any(right.Contains) ? (int)Math.Ceiling(group.Max(l=>l.Right))+margin : area.Right,
                    (int)Math.Ceiling(group.Max(l=>l.Bottom))+margin));
                if(box.Width<16 || box.Height<16 || Math.Max(box.Width,box.Height)>limit) groups.Remove(group);
                else boxes.Add(box);
            }
            var again=read(boxes.ToArray());
            for(int k=0;k<groups.Count;k++)
            {
                var group=groups[k];
                double top=group.Min(l=>l.Top),low=group.Max(l=>l.Bottom);
                // The margin can also show parts of the rows above and below.
                mended.AddRange(again[k].Where(l=>{ double y=(l.Top+l.Bottom)/2; return y>=top && y<=low; }));
            }
            return mended;
        }

        // If a word touches the cut edge well inside the other tile,
        // withhold that fragment even if the other engine missed the word.
        static void TrimEdge(Line line,int cut,bool left)
        {
            int removed=line.Words.RemoveAll(w=>left ? w.BoundingRect.Right>=cut-3 : w.BoundingRect.Left<=cut+3);
            if(removed!=0) line.Text=string.Join(" ",line.Words.Select(w=>w.Text));
        }
        // Neighboring words of one row, each complete in only one of the tiles.
        // The seam itself can lie in either word or in the space between them.
        static bool Adjacent(Line left,Line right,int seam,int pad)
        {
            var a=left.Words.OrderByDescending(w=>w.BoundingRect.Right).First().BoundingRect;
            var b=right.Words.OrderBy(w=>w.BoundingRect.Left).First().BoundingRect;
            double h=Math.Min(a.Height,b.Height);
            double gap=b.Left-a.Right;
            return h>0 && a.Right<=seam+pad && b.Left>=seam-pad && gap>=-h*.25 && gap<=h*.75 &&
                Math.Min(a.Bottom,b.Bottom)-Math.Max(a.Top,b.Top)>=h*.6;
        }

        // Join two columns of tiles that share 2*pad pixels around the seam.
        static List<Line> Merge(List<Line> left,List<Line> right,int seam,int pad,bool rtl,Rectangle area,
                                Func<Rectangle[],List<Line>[]> read)
        {
            var mended=Mend(left,right,seam,pad,area,read);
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
                var matches=boundary.Where(other=>Share(other,line)).ToList();
                if(matches.Count==0)
                {
                    var near=boundary.FirstOrDefault(other=>Adjacent(other,line,seam,pad));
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
                Order(joined,words,rtl);
            }
            foreach(var line in mended) Adopt(left,line,rtl);
            return left;
        }
        static void Order(Line line,IEnumerable<Word> words,bool rtl)
        {
            line.Words=words.OrderBy(w=>rtl ? -w.BoundingRect.Right : w.BoundingRect.Left).ToList();
            line.Text=string.Join(" ",line.Words.Select(w=>w.Text));
        }

        // Join two tiles of one column that share 2*lap rows around the cut.
        // The cut normally runs between lines. Otherwise the lines on it come
        // from the upper tile, unless its edge clips them.
        static List<Line> Stack(List<Line> upper,List<Line> lower,int cut,int lap,bool rtl,Rectangle area,
                                Func<Rectangle[],List<Line>[]> read)
        {
            // Clipped type can report a box that ends short of the edge.
            Func<Line,double> slack=l=>Math.Max(3,(l.Bottom-l.Top)*.2);
            var clipped=new List<Line>();
            var lines=new List<Line>();
            // Whole lines past the cut. The other tile reads them too, but can miss a word.
            var spare=new List<Line>();
            foreach(var line in upper)
            {
                bool whole=line.Bottom<cut+lap-slack(line);
                if(line.Top<cut) (whole ? lines : clipped).Add(line);
                else if(whole) spare.Add(line);
            }
            foreach(var line in lower)
            {
                bool whole=line.Top>cut-lap+slack(line);
                if(line.Bottom<=cut) { if(whole) spare.Add(line); }
                else if(!whole) clipped.Add(line);
                else if(line.Top>=cut+lap) lines.Add(line);
                else Adopt(lines,line,rtl);
            }
            // Type taller than the overlap can be clipped in both tiles.
            clipped.RemoveAll(line=>line.Words.All(b=>lines.Any(o=>o.Words.Any(a=>Duplicate(a,b)))));
            if(clipped.Count!=0)
            {
                int top=(int)clipped.Min(l=>l.Top),low=(int)Math.Ceiling(clipped.Max(l=>l.Bottom));
                int margin=Math.Max(24,(low-top)/2);
                var box=Rectangle.Intersect(area,Rectangle.FromLTRB(area.Left,top-margin,area.Right,low+margin));
                var again=read(new[]{box})[0].Where(l=>l.Top<cut && l.Bottom>cut).ToList();
                foreach(var line in again.Count==0 ? clipped : again) Adopt(lines,line,rtl);
                // A repair answers for its own words. Keep the piece of any other.
                if(again.Count!=0) foreach(var line in clipped) Fill(lines,line,rtl);
            }
            foreach(var line in spare) Fill(lines,line,rtl);
            return lines;
        }

        // What OCR needs from the locked pixels of one image.
        sealed class View : Raster
        {
            internal View(Bitmap image) : base(image) { }

            // One BGRA copy of a tile. WinRT ignores the fourth byte.
            internal byte[] Copy(Rectangle box)
            {
                int w=box.Width,wide=w*4;
                var pixels=new byte[checked(wide*box.Height)];
                if(Bytes==4)
                {
                    for(int y=0;y<box.Height;y++) Marshal.Copy(Row(box.X,box.Y+y),pixels,y*wide,wide);
                    return pixels;
                }
                // Four pixels are three words. Only whole groups are unpacked
                // that way, so no read passes the end of the row.
                int groups=w/4,rest=w-groups*4;
                var packed=new int[groups*3+1];
                var row=new int[groups*4];
                var tail=new byte[9];
                for(int y=0;y<box.Height;y++)
                {
                    Marshal.Copy(Row(box.X,box.Y+y),packed,0,groups*3);
                    for(int i=0,j=0;j<row.Length;i+=3,j+=4)
                    {
                        uint a=(uint)packed[i],b=(uint)packed[i+1],c=(uint)packed[i+2];
                        row[j]=(int)a; row[j+1]=(int)(a>>24|b<<8); row[j+2]=(int)(b>>16|c<<16); row[j+3]=(int)(c>>8);
                    }
                    Buffer.BlockCopy(row,0,pixels,y*wide,row.Length*4);
                    if(rest==0) continue;
                    Marshal.Copy(Row(box.X+groups*4,box.Y+y),tail,0,rest*3);
                    for(int i=0;i<rest;i++) for(int c=0;c<3;c++) pixels[y*wide+(groups*4+i)*4+c]=tail[i*3+c];
                }
                return pixels;
            }

            // Two keyed 64-bit lanes over every byte of the tile, never a
            // sample. Each step is a bijection, so a change within any eight
            // bytes always changes both lanes.
            internal void Print(Rectangle box,out ulong one,out ulong two)
            {
                int wide=box.Width*Bytes,whole=wide/8,rest=wide-whole*8;
                var row=new long[whole+1];
                var tail=new byte[8];
                ulong a=Keys[0],b=Keys[1],p=Keys[2]|1,q=Keys[3]|1;
                for(int y=box.Top;y<box.Bottom;y++)
                {
                    var from=Row(box.X,y);
                    Marshal.Copy(from,row,0,whole);
                    if(rest!=0)
                    {
                        Marshal.Copy(IntPtr.Add(from,whole*8),tail,0,rest);
                        row[whole]=BitConverter.ToInt64(tail,0);
                    }
                    for(int i=0;i<row.Length;i++)
                    {
                        ulong v=(ulong)row[i];
                        a=unchecked((a^v)*p); a^=a>>32;
                        b=unchecked((b+v)*q); b^=b>>29;
                    }
                }
                one=a;
                two=b;
            }

            // For each x in the band, count the rows with an edge nearby.
            internal int[] Columns(int left,int right,int height)
            {
                const int near=5,step=2;
                int x0=Math.Max(0,left-near-1),n=Math.Min(Size.Width,right+near+1)-x0;
                var cost=new int[right-left];
                var row=new byte[n*Bytes];
                for(int y=0;y<height;y+=step)
                {
                    Marshal.Copy(Row(x0,y),row,0,row.Length);
                    int until=0;
                    for(int x=1;x<n;x++)
                    {
                        if(!Edge(row,x*Bytes)) continue;
                        int stop=Math.Min(cost.Length-1,x0+x+near-left);
                        for(int i=Math.Max(until,x0+x-near-left);i<=stop;i++) cost[i]++;
                        until=Math.Max(until,stop+1);
                    }
                }
                return cost;
            }
            // For each y in the band, count the edges on it and beside it.
            internal int[] Rows(int top,int bottom,int left,int right)
            {
                const int near=2;
                int y0=Math.Max(0,top-near),n=Math.Min(Size.Height,bottom+near)-y0;
                var edges=new int[n];
                var row=new byte[(right-left)*Bytes];
                for(int y=0;y<n;y++)
                {
                    Marshal.Copy(Row(left,y0+y),row,0,row.Length);
                    for(int i=Bytes;i<row.Length;i+=Bytes) if(Edge(row,i)) edges[y]++;
                }
                var cost=new int[bottom-top];
                for(int i=0;i<cost.Length;i++)
                    for(int y=Math.Max(0,top+i-near-y0);y<=Math.Min(n-1,top+i+near-y0);y++) cost[i]+=edges[y];
                return cost;
            }
            bool Edge(byte[] row,int i)
            {
                return Math.Abs(row[i]-row[i-Bytes])+Math.Abs(row[i+1]-row[i+1-Bytes])+Math.Abs(row[i+2]-row[i+2-Bytes])>=40;
            }
        }
        // A new key in every process. No page can prepare two views that collide.
        static readonly ulong[] Keys=NewKeys();
        static ulong[] NewKeys()
        {
            var bytes=new byte[32];
            using(var random=new System.Security.Cryptography.RNGCryptoServiceProvider()) random.GetBytes(bytes);
            return Enumerable.Range(0,4).Select(i=>BitConverter.ToUInt64(bytes,i*8)).ToArray();
        }

        // Readings of recent frames and of their tiles, so a small change reads
        // only its own tile again. The key covers every pixel, so an entry can
        // only answer for identical pixels. Age just bounds what is kept.
        sealed class Known
        {
            internal ulong One,Two;
            internal int Width,Height,Bytes,Scaled;
            internal string Language;
            internal long Time;
            internal List<Line> Lines;
            internal bool Same(Known k)
            {
                return One==k.One && Two==k.Two && Width==k.Width && Height==k.Height && Bytes==k.Bytes &&
                    Scaled==k.Scaled && Language==k.Language;
            }
        }
        const int KeepMs=15000,Keep=48; // At least four full frames with their tiles.
        // Only observations tied to a live, immutable duplication lease can
        // bypass the hash. Keep tile-local lines before Stack/Merge edits.
        sealed class Observation
        {
            internal readonly DxgiCapture.Stamp Version;
            readonly Capture.Region area;
            readonly Rectangle bounds;
            readonly long dispatch=Session.Dispatches;
            readonly long time=Session.UiTime;
            internal string Language;
            internal Size Scale;
            internal List<Line> Lines;
            internal Dictionary<Rectangle,List<Line>> Tiles=new Dictionary<Rectangle,List<Line>>();
            internal Observation(Capture.Region area,Rectangle bounds,DxgiCapture.Stamp version)
            {
                this.area=area; this.bounds=bounds; Version=version;
            }
            internal bool Matches(Observation other)
            {
                return dispatch==other.dispatch && bounds==other.bounds && area.Target==other.area.Target &&
                    area.Pid==other.area.Pid && area.Bounds==other.area.Bounds && area.ClientBounds==other.area.ClientBounds &&
                    area.LookTitle==other.area.LookTitle && Language==other.Language && Scale==other.Scale;
            }
            internal bool Dirty(Observation previous,Rectangle tile)
            {
                tile.Offset(bounds.Location);
                return Version.ChangedSince(previous.Version,tile);
            }
            internal Observation Previous()
            {
                lock(recent)
                {
                    recent.RemoveAll(o=>time-o.time>KeepMs);
                    return recent.FindLast(Matches);
                }
            }
            internal List<Line> Save(List<Line> lines)
            {
                Lines=lines;
                lock(recent)
                {
                    recent.RemoveAll(Matches);
                    if(recent.Count>=4) recent.RemoveAt(0);
                    recent.Add(this);
                }
                return lines;
            }
        }
        static readonly List<Observation> recent=new List<Observation>();
        static readonly List<Known> known=new List<Known>();
        static List<Line> Recall(Known key)
        {
            lock(known)
            {
                known.RemoveAll(k=>key.Time-k.Time>KeepMs);
                var hit=known.Find(k=>k.Same(key));
                return hit==null ? null : hit.Lines;
            }
        }
        static void Remember(Known key)
        {
            lock(known)
            {
                known.RemoveAll(k=>k.Same(key));
                if(known.Count>=Keep) known.RemoveAt(0);
                known.Add(key);
            }
        }

        // The same key for a whole image, computed in bands side by side.
        static Known Frame(Bitmap image,int scaled,string tag)
        {
            var key=new Known {Width=image.Width,Height=image.Height,Scaled=scaled,Language=tag,Time=Session.UiTime};
            int bands=Math.Max(1,Math.Min(8,image.Height/120));
            var one=new ulong[bands];
            var two=new ulong[bands];
            using(var view=new View(image))
            {
                key.Bytes=view.Bytes;
                Raster.Each(bands,i=>
                {
                    int top=key.Height*i/bands;
                    view.Print(new Rectangle(0,top,key.Width,key.Height*(i+1)/bands-top),out one[i],out two[i]);
                });
            }
            for(int i=0;i<bands;i++)
            {
                key.One=unchecked((key.One^one[i])*(Keys[2]|1)); key.One^=key.One>>32;
                key.Two=unchecked((key.Two+two[i])*(Keys[3]|1)); key.Two^=key.Two>>29;
            }
            return key;
        }

        // One engine refuses a second read while it is busy. Creating another
        // takes well under a millisecond once the language is loaded.
        static OcrEngine[] Team(OcrEngine reader,int count)
        {
            if(team==null || team[0]!=reader) team=new[]{reader};
            while(team.Length<count)
            {
                var next=OcrEngine.TryCreateFromLanguage(reader.RecognizerLanguage);
                if(next==null) break;
                team=team.Concat(new[]{next}).ToArray();
            }
            return team;
        }

        // Read each box of the image. Unchanged tiles come from memory.
        static List<Line>[] Tiles(Bitmap image,Rectangle[] boxes,OcrEngine reader,long deadline,bool bypass,
                                  Observation current,Observation previous)
        {
            var result=new List<Line>[boxes.Length];
            if(boxes.Length==0) return result;
            Session.Check();
            if(Session.UiTime>=deadline) throw new TimeoutException("OCR deadline reached.");
            var keys=new Known[boxes.Length];
            var pixels=new byte[boxes.Length][];
            string tag=reader.RecognizerLanguage.LanguageTag;
            long time=Session.UiTime;
            using(var view=new View(image)) Raster.Each(boxes.Length,i=>
            {
                // Coordinates include Pad/Lap and any repair regions. A moved
                // seam cannot reuse a tile with a different origin or extent.
                if(previous!=null && !current.Dirty(previous,boxes[i]) &&
                    previous.Tiles.TryGetValue(boxes[i],out result[i])) return;
                var key=keys[i]=new Known {Width=boxes[i].Width,Height=boxes[i].Height,Bytes=view.Bytes,Language=tag,Time=time};
                view.Print(boxes[i],out key.One,out key.Two);
                if(!bypass) result[i]=Recall(key);
                if(result[i]==null) pixels[i]=view.Copy(boxes[i]);
            });
            var missing=Enumerable.Range(0,boxes.Length).Where(i=>result[i]==null).ToArray();
            if(missing.Length!=0)
            {
                var readers=Team(reader,Math.Min(missing.Length,MaxTiles));
                WaitTiles(Task.WhenAll(readers.Take(missing.Length).Select((worker,first)=>Task.Run(()=>
                    Work(worker,missing.Where((_,k)=>k%readers.Length==first).ToArray(),boxes,pixels,result,deadline)))),deadline);
                foreach(int i in missing) { keys[i].Lines=result[i]; Remember(keys[i]); }
            }
            for(int i=0;i<boxes.Length;i++)
            {
                if(current!=null && current.Tiles.Count<Keep) current.Tiles[boxes[i]]=result[i];
                result[i]=At(result[i],boxes[i].Location);
            }
            return result;
        }
        static async Task Work(OcrEngine reader,int[] mine,Rectangle[] boxes,byte[][] pixels,List<Line>[] result,long deadline)
        {
            foreach(int i in mine)
            {
                if(Session.UiTime>=deadline) throw new TimeoutException("OCR deadline reached.");
                using(var input=SoftwareBitmap.CreateCopyFromBuffer(WinRt.Buffer(pixels[i]),
                    BitmapPixelFormat.Bgra8,boxes[i].Width,boxes[i].Height,BitmapAlphaMode.Ignore))
                {
                    pixels[i]=null;
                    result[i]=Lines(await reader.RecognizeAsync(input).TaskFor().ConfigureAwait(false));
                }
            }
        }

        // Tiles run side by side, so a frame takes as long as its slowest tile.
        // More than eight only adds seams. A strip of a few rows stays in one
        // piece, so a check of the line around a point never meets a seam.
        const int MaxTiles=8,Pad=96,Lap=40; // Keep long UI labels intact across a seam.
        static Size Grid(int w,int h)
        {
            int most=Math.Max(2,Math.Min(MaxTiles,Environment.ProcessorCount/2));
            int columns=h<320 ? 1 : Math.Max(1,Math.Min(4,(int)Math.Round(w/860.0)));
            int rows=w<160 ? 1 : Math.Max(1,Math.Min(4,(int)(h/(columns==1 ? 300.0 : 540.0))));
            while(columns*rows>most) { if(rows>1 && (columns==1 || h/rows<w/columns)) rows--; else columns--; }
            return new Size(columns,rows);
        }
        // Prefer the emptiest line, then the one nearest to an even split.
        static int Quietest(int[] cost)
        {
            int best=cost.Length/2;
            for(int d=1;d<=cost.Length/2;d++)
            {
                int low=cost.Length/2-d,high=cost.Length/2+d;
                if(low>=0 && cost[low]<cost[best]) best=low;
                if(high<cost.Length && cost[high]<cost[best]) best=high;
            }
            return best;
        }

        static List<Line> Recognize(Bitmap image,OcrEngine reader,int max,long deadline,bool bypass,out int w,out int h)
        {
            return RecognizeCore(image,reader,max,deadline,bypass,null,out w,out h);
        }
        static List<Line> RecognizeCore(Bitmap image,OcrEngine reader,int max,long deadline,bool bypass,Observation current,
                                        out int w,out int h)
        {
            int limit=(int)OcrEngine.MaxImageDimension;
            double longest=Math.Max(image.Width,image.Height),ratio=Math.Min(1,max/longest);
            Size grid;
            for(;;)
            {
                w=Math.Max(1,(int)Math.Round(image.Width*ratio));
                h=Math.Max(1,(int)Math.Round(image.Height*ratio));
                grid=Grid(w,h);
                // Each tile has to fit the engine, not the whole frame.
                int widest=grid.Width==1 ? w : w/grid.Width*4/3+2*Pad+2,tallest=grid.Height==1 ? h : h/grid.Height*7/5+2*Lap+2;
                if(Math.Max(widest,tallest)<=limit || Math.Max(w,h)<=limit) break;
                ratio=Math.Min(ratio,limit/longest);
            }
            if (w < 16 || h < 16) throw new Exception("OCR region too small. Increase the crop padding.");
            Observation previous=null;
            if(current!=null)
            {
                Session.Check();
                current.Language=reader.RecognizerLanguage.LanguageTag;
                current.Scale=new Size(w,h);
                previous=current.Previous();
                // Read and Find only filter the final merged lines. Reapply
                // each request's title, labels and limit to that immutable set.
                if(previous!=null && !current.Dirty(previous,new Rectangle(Point.Empty,image.Size)))
                {
                    current.Tiles=previous.Tiles;
                    return current.Save(previous.Lines);
                }
                // Scaling and sharpening spread damage beyond the source box.
                if(w!=image.Width || h!=image.Height) previous=null;
            }
            // One tile covers a small image by itself and is remembered as a tile.
            bool split=grid.Width*grid.Height>1;
            var frame=previous==null && (split || w!=image.Width) ? Frame(image,w,reader.RecognizerLanguage.LanguageTag) : null;
            var same=frame==null || bypass ? null : Recall(frame);
            if(same!=null) return current==null ? At(same,Point.Empty) : current.Save(same);
            using(var small=w==image.Width && h==image.Height ? null : Capture.Shrink(image,w,h))
            {
                var source=small ?? image;
                bool rtl=reader.RecognizerLanguage.LayoutDirection==LanguageLayoutDirection.Rtl;
                Func<Rectangle[],List<Line>[]> read=some=>Tiles(source,some,reader,deadline,bypass,current,previous);
                if(!split) return Finish(read(new[]{new Rectangle(0,0,w,h)})[0],frame,current);

                // Cut between columns of the layout, then between the lines of
                // each column, so almost no text crosses a cut.
                int columns=grid.Width,rows=grid.Height,wide=w,high=h;
                var xs=new int[columns+1];
                var ys=new int[columns][];
                xs[columns]=w;
                using(var view=new View(source))
                {
                    if(columns>1) Raster.Each(columns-1,i=>
                    {
                        int at=wide*(i+1)/columns,reach=wide/columns/6;
                        xs[i+1]=at-reach+Quietest(view.Columns(at-reach,at+reach+1,high));
                    });
                    Raster.Each(columns,c=>
                    {
                        ys[c]=new int[rows+1];
                        ys[c][rows]=high;
                        for(int r=1;r<rows;r++)
                        {
                            int at=high*r/rows,reach=high/rows/5;
                            ys[c][r]=at-reach+Quietest(view.Rows(at-reach,at+reach+1,xs[c],xs[c+1]));
                        }
                    });
                }
                var boxes=new Rectangle[columns*rows];
                for(int c=0;c<columns;c++) for(int r=0;r<rows;r++)
                    boxes[c*rows+r]=Rectangle.Intersect(new Rectangle(0,0,w,h),Rectangle.FromLTRB(
                        c==0 ? 0 : xs[c]-Pad,r==0 ? 0 : ys[c][r]-Lap,
                        c==columns-1 ? w : xs[c+1]+Pad,r==rows-1 ? h : ys[c][r+1]+Lap));
                var tiles=read(boxes);
                List<Line> all=null;
                for(int c=0;c<columns;c++)
                {
                    int left=boxes[c*rows].Left,right=boxes[c*rows].Right;
                    var column=tiles[c*rows];
                    for(int r=1;r<rows;r++)
                        column=Stack(column,tiles[c*rows+r],ys[c][r],Lap,rtl,new Rectangle(left,0,right-left,h),read);
                    all=c==0 ? column : Merge(all,column,xs[c],Pad,rtl,new Rectangle(0,0,right,h),read);
                }
                if(Session.UiTime>=deadline) throw new TimeoutException("OCR deadline reached.");
                return Finish(all.OrderBy(l=>l.Top).ThenBy(l=>rtl ? -l.Right : l.Left).ToList(),frame,current);
            }
        }
        static List<Line> Finish(List<Line> lines,Known frame,Observation current)
        {
            if(frame!=null)
            {
                frame.Lines=lines;
                Remember(frame);
            }
            if(current!=null) return current.Save(lines);
            return frame==null ? lines : At(lines,Point.Empty);
        }

        static void WaitTiles(Task pending,long deadline)
        {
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
                pending.GetAwaiter().GetResult();
            }
            finally
            {
                if(!pending.IsCompleted)
                {
                    // Each worker owns its input until WinRT finishes. A later
                    // request must not reuse a busy engine after a stop.
                    engine=null;
                    team=null;
                    pending.ContinueWith(t=>{ if(t.IsFaulted) t.Exception.Handle(e=>true); },TaskScheduler.Default);
                }
            }
            Session.Check();
            Session.CheckDisplay();
            if(Session.UiTime>=deadline) throw new TimeoutException("OCR deadline reached.");
        }
    }
}
