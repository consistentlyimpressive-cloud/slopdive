using System;
using System.Collections.Generic;
using Map = System.Collections.Generic.Dictionary<string,object>;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading.Tasks;

namespace Slop
{
    // The rows of one locked bitmap, readable from several threads. 24-bit and
    // 32-bit images are locked as they are, so GDI+ copies nothing.
    internal class Raster : IDisposable
    {
        readonly Bitmap image;
        readonly BitmapData data;
        // GDI+ refuses even a size query while another thread makes one.
        internal readonly Size Size;
        internal readonly int Bytes;
        internal Raster(Bitmap image)
        {
            this.image=image;
            Size=image.Size;
            var format=image.PixelFormat==PixelFormat.Format24bppRgb ? PixelFormat.Format24bppRgb : PixelFormat.Format32bppRgb;
            Bytes=format==PixelFormat.Format24bppRgb ? 3 : 4;
            data=image.LockBits(new Rectangle(Point.Empty,Size),ImageLockMode.ReadOnly,format);
        }
        internal IntPtr Row(int x,int y) { return IntPtr.Add(data.Scan0,y*data.Stride+x*Bytes); }
        public void Dispose() { image.UnlockBits(data); }

        // Session guards belong to the calling thread. Never check them in body.
        internal static void Each(int count,Action<int> body)
        {
            if(count==1) { body(0); return; }
            try { Parallel.For(0,count,body); }
            catch(AggregateException e) { throw e.InnerException; }
        }
        // Split rows into even bands. A small image is not worth the threads.
        internal static int Bands(Size size,int rows)
        {
            return size.Width*(long)size.Height<500000 ? 1 : Math.Max(1,Math.Min(rows,Math.Min(16,Environment.ProcessorCount)));
        }
    }

    // Sample the same grid on each poll. Only coarse tile signatures survive a capture.
    internal sealed class Changes
    {
        const int Tile = 8;
        readonly int columns;
        readonly uint[] hashes;
        readonly int[] colors;
        internal int Bytes { get { return hashes.Length*8; } }
        readonly Size size;
        Changes(Size dimensions)
        {
            size = dimensions;
            columns=(size.Width+Tile-1)/Tile;
            hashes=new uint[columns*((size.Height+Tile-1)/Tile)];
            colors=new int[hashes.Length];
        }
        public Changes(Bitmap image,Point? origin=null) : this(image.Size)
        {
            Read(image,Buffers(),origin);
        }

        // Hold the four sampled rows of one tile row, for each thread its own.
        // Accumulate each tile in locals and overwrite both signatures even
        // when masked.
        sealed class Scratch
        {
            internal byte[] pixels;
            internal bool[] mask;
        }

        // A poll needs only the current grid and its predecessor. Keep
        // scratch storage local to this loop, never on a published baseline.
        internal sealed class Poll
        {
            readonly Scratch[] scratch;
            readonly Point? origin;
            Changes first, second;
            internal Poll(Size size,Point? origin=null)
            {
                this.origin=origin;
                first=new Changes(size);
                second=new Changes(size);
                scratch=first.Buffers();
            }
            // A returned grid can be retained only through the next sample,
            // or indefinitely once the loop exits.
            internal Changes Sample(Bitmap image)
            {
                if(image.Size!=first.size) throw new Exception("Observation size changed. Inspect the new view.");
                var reuse=second;
                second=first;
                first=reuse;
                first.Read(image,scratch,origin);
                return first;
            }
        }
        Scratch[] Buffers()
        {
            var buffers=new Scratch[Raster.Bands(size,(size.Height+Tile-1)/Tile)];
            for(int i=0;i<buffers.Length;i++) buffers[i]=new Scratch();
            return buffers;
        }
        void Read(Bitmap image,Scratch[] scratch,Point? origin)
        {
            Session.Check();
            var halo=origin.HasValue ? Session.HaloBounds : null;
            int tiles=(size.Height+Tile-1)/Tile;
            using(var raster=new Raster(image)) Raster.Each(scratch.Length,i=>
                Read(raster,scratch[i],halo,origin,tiles*i/scratch.Length,tiles*(i+1)/scratch.Length));
        }
        void Read(Raster image,Scratch scratch,Rectangle[] halo,Point? origin,int first,int last)
        {
            int width=size.Width,height=size.Height,bytes=image.Bytes;
            if(scratch.pixels==null || scratch.pixels.Length<width*bytes*(Tile/2)) scratch.pixels=new byte[width*bytes*(Tile/2)];
            var pixels=scratch.pixels;
            if(halo!=null && scratch.mask==null) scratch.mask=new bool[width*(Tile/2)];
            var masked=halo==null ? null : scratch.mask;
            for(int top=first*Tile,k=first*columns;top<Math.Min(height,last*Tile);top+=Tile)
            {
                int rows=(Math.Min(Tile,height-top)+1)/2;
                if(masked!=null) Array.Clear(masked,0,rows*width);
                for(int j=0;j<rows;j++)
                {
                    int y=top+j*2;
                    Marshal.Copy(image.Row(0,y),pixels,j*width*bytes,width*bytes);
                    if(halo==null) continue;
                    int sy=origin.Value.Y+y;
                    foreach(var edge in halo)
                    {
                        if(sy<edge.Top || sy>=edge.Bottom) continue;
                        int end=Math.Min(width,edge.Right-origin.Value.X);
                        for(int x=Math.Max(0,edge.Left-origin.Value.X);x<end;x++) masked[j*width+x]=true;
                    }
                }
                for(int left=0;left<width;left+=Tile,k++)
                {
                    uint hash=0;
                    int red=0,green=0,blue=0,n=0,right=Math.Min(left+Tile,width);
                    for(int j=0;j<rows;j++)
                    for(int x=left;x<right;x+=2)
                    {
                        int index=j*width+x;
                        if(masked!=null && masked[index]) continue;
                        int p=index*bytes;
                        int b=pixels[p],g=pixels[p+1],r=pixels[p+2];
                        hash=unchecked((hash^((uint)(r<<16|g<<8|b)&0xfcfcfcu))*16777619u);
                        red+=r; green+=g; blue+=b; n++;
                    }
                    hashes[k]=hash;
                    colors[k]=n==0 ? 0 : (red/n<<16)|(green/n<<8)|blue/n;
                }
            }
        }

        string ComponentColor(int[] queue,int count)
        {
            long r=0,g=0,b=0;
            for(int i=0;i<count;i++)
            {
                int color=colors[queue[i]];
                r+=color>>16; g+=(color>>8)&255; b+=color&255;
            }
            long mean=((r+count/2)/count<<16)|((g+count/2)/count<<8)|(b+count/2)/count;
            return "#"+mean.ToString("X6");
        }

        internal int ChangedTiles(Changes other)
        {
            if(size!=other.size) throw new Exception("Observation size changed. Inspect the new view.");
            int count=0;
            for(int i=0;i<hashes.Length;i++) if(hashes[i]!=other.hashes[i]) count++;
            return count;
        }
        internal Rectangle Diff(Changes other)
        {
            return Compare(other,new Rectangle(Point.Empty,size),false,null);
        }
        internal bool HasChanges(Changes other)
        {
            if(size!=other.size) throw new Exception("Observation size changed. Inspect the new view.");
            for(int i=0;i<colors.Length;i++) if(Different(other,i)) return true;
            return false;
        }
        // A live poll reuses its two grids. A pass baseline must outlive both.
        internal Changes Freeze()
        {
            var copy=new Changes(size);
            Array.Copy(colors,copy.colors,colors.Length);
            Array.Copy(hashes,copy.hashes,hashes.Length);
            return copy;
        }
        internal Rectangle Diff(Changes other,Rectangle region)
        {
            return Compare(other,region,true,null);
        }
        bool Different(Changes other,int i)
        {
            int a=colors[i],b=other.colors[i];
            return Math.Abs((a>>16)-(b>>16))>=6 || Math.Abs(((a>>8)&255)-((b>>8)&255))>=6 ||
                Math.Abs((a&255)-(b&255))>=6;
        }
        Rectangle Compare(Changes other,Rectangle region,bool strict,bool[] mask)
        {
            if (size!=other.size) throw new Exception("Observation size changed. Inspect the new view.");
            int x1=columns,x2=-1,y1=size.Height,y2=-1;
            for (int i=0; i<hashes.Length; i++)
            {
                if (strict ? hashes[i]==other.hashes[i] : !Different(other,i)) continue;
                if(mask!=null) mask[i]=true;
                int col=i%columns,row=i/columns;
                if(col*Tile>=region.Right || (col+1)*Tile<=region.Left ||
                   row*Tile>=region.Bottom || (row+1)*Tile<=region.Top) continue;
                x1=Math.Min(x1,col); x2=Math.Max(x2,col);
                y1=Math.Min(y1,row); y2=Math.Max(y2,row);
            }
            if (x2<0) return Rectangle.Empty;
            return Rectangle.FromLTRB(x1*Tile,y1*Tile,Math.Min(size.Width,(x2+1)*Tile),Math.Min(size.Height,(y2+1)*Tile));
        }

        internal List<Map> Regions(Changes other,Size output)
        {
            var mask=new bool[colors.Length];
            Compare(other,new Rectangle(Point.Empty,size),false,mask);
            var queue=new int[mask.Length];
            var result=new List<Map>();
            for(int i=0;i<mask.Length;i++)
            {
                if(!mask[i]) continue;
                int left=columns,right=0,top=i/columns,bottom=top,end=1;
                queue[0]=i;
                mask[i]=false;
                for(int j=0;j<end;j++)
                {
                    int x=queue[j]%columns,y=queue[j]/columns;
                    left=Math.Min(left,x); right=Math.Max(right,x); bottom=Math.Max(bottom,y);
                    for(int dy=-1;dy<=1;dy++)
                    for(int dx=-1;dx<=1;dx++)
                    {
                        int k=queue[j]+dy*columns+dx;
                        if(x+dx<0 || x+dx>=columns || k<0 || k>=mask.Length || !mask[k]) continue;
                        mask[k]=false; queue[end++]=k;
                    }
                }
                int pos=0;
                while(pos<result.Count && (int)result[pos]["tiles"]>=end) pos++;
                if(pos>=16) continue;
                int l=(int)((long)left*Tile*output.Width/size.Width),t=(int)((long)top*Tile*output.Height/size.Height);
                int r=(int)Math.Min(output.Width,((long)(right+1)*Tile*output.Width+size.Width-1)/size.Width);
                int b=(int)Math.Min(output.Height,((long)(bottom+1)*Tile*output.Height+size.Height-1)/size.Height);
                result.Insert(pos,new Map{{"tiles",end},{"x",l},{"y",t},{"w",r-l},{"h",b-t},
                    {"cx",(l+r)/2},{"cy",(t+b)/2},{"beforeHex",ComponentColor(queue,end)},
                    {"afterHex",other.ComponentColor(queue,end)}});
                if(result.Count>16) result.RemoveAt(16);
            }
            foreach(var item in result) item.Remove("tiles");
            return result;
        }
    }
}
