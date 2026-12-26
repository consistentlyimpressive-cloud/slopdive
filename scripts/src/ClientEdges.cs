using System;
using System.Collections.Generic;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace Slop
{
    internal static partial class Desktop
    {
        [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
        [DllImport("user32.dll",CharSet=CharSet.Unicode)]
        static extern IntPtr FindWindowEx(IntPtr parent,IntPtr after,string cls,string title);

        // An auto-hidden taskbar leaves a narrow activation edge inside maximized
        // or edge-snapped clients (including windows overhanging slightly onto an
        // adjacent monitor). Exclude those <= 4 px edges from capture and frame
        // mapping. An expanded taskbar never counts as part of a click.
        const int ActivationEdge=4;
        internal static Rectangle TrimEdge(Rectangle client,Rectangle screen,Rectangle bar)
        {
            const int overhang=16;
            var edge=Rectangle.Intersect(bar,screen);
            if(edge.Width<=0 || edge.Height<=0 || !client.IntersectsWith(edge)) return client;
            if(edge.Width==screen.Width && edge.Height<=ActivationEdge && edge.Height<bar.Height)
            {
                if(edge.Top==screen.Top && client.Top<=edge.Bottom && client.Top>=screen.Top-overhang && client.Bottom>edge.Bottom)
                    return Rectangle.FromLTRB(client.Left,edge.Bottom,client.Right,client.Bottom);
                if(edge.Bottom==screen.Bottom && client.Bottom>=edge.Top && client.Bottom<=screen.Bottom+overhang && client.Top<edge.Top)
                    return Rectangle.FromLTRB(client.Left,client.Top,client.Right,edge.Top);
            }
            if(edge.Height==screen.Height && edge.Width<=ActivationEdge && edge.Width<bar.Width)
            {
                if(edge.Left==screen.Left && client.Left<=edge.Right && client.Left>=screen.Left-overhang && client.Right>edge.Right)
                    return Rectangle.FromLTRB(edge.Right,client.Top,client.Right,client.Bottom);
                if(edge.Right==screen.Right && client.Right>=edge.Left && client.Right<=screen.Right+overhang && client.Left<edge.Left)
                    return Rectangle.FromLTRB(client.Left,client.Top,edge.Left,client.Bottom);
            }
            return client;
        }

        // Count the union of visible rows (or columns). Adjacent screens may
        // show the same rows, or an expanded bar may straddle their boundary.
        static bool ThinTaskbar(Rectangle bar,Rectangle[] screens,bool horizontal)
        {
            if((horizontal ? bar.Height : bar.Width)<=ActivationEdge) return true;
            var visible=new HashSet<int>();
            foreach(var screen in screens)
            {
                var part=Rectangle.Intersect(bar,screen);
                if(part.Width<=0 || part.Height<=0) continue;
                int start=horizontal ? part.Top : part.Left;
                int length=horizontal ? part.Height : part.Width;
                if(length>ActivationEdge) return false;
                for(int i=0;i<length;i++) if(visible.Add(start+i) && visible.Count>ActivationEdge) return false;
            }
            return true;
        }

        internal static Rectangle TrimTaskbar(Rectangle client,Rectangle[] screens,Rectangle bar)
        {
            foreach(var screen in screens)
            {
                var trimmed=TrimEdge(client,screen,bar);
                if(trimmed!=client && ThinTaskbar(bar,screens,trimmed.Height!=client.Height))
                    client=trimmed;
            }
            return client;
        }

        [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
        // A maximized app that draws its own frame reaches a few pixels past the screen or under the
        // taskbar. Nobody sees those, and no picture of them can ever be whole.
        internal static Rectangle TrimMaximized(Rectangle client,Rectangle work)
        {
            const int overhang=16;
            var seen=Rectangle.Intersect(client,work);
            return seen.Width>0 && seen.Height>0 && seen.Left-client.Left<=overhang && seen.Top-client.Top<=overhang &&
                client.Right-seen.Right<=overhang && client.Bottom-seen.Bottom<=overhang ? seen : client;
        }

        static Rectangle VisibleClient(Rectangle client)
        {
            var screens=Screen.AllScreens;
            bool nearEdge=false;
            for(int i=0;i<screens.Length;i++)
            {
                var b=screens[i].Bounds;
                if(!b.IntersectsWith(client)) continue;
                if(Math.Abs(client.Left-b.Left)<=16 || Math.Abs(client.Top-b.Top)<=16 ||
                   Math.Abs(client.Right-b.Right)<=16 || Math.Abs(client.Bottom-b.Bottom)<=16)
                {
                    nearEdge=true;
                    break;
                }
            }
            if(!nearEdge) return client;
            int shell;
            var owner=GetShellWindow();
            if(owner==IntPtr.Zero || GetWindowThreadProcessId(owner,out shell)==0) return client;
            var bounds=Array.ConvertAll(screens,s=>s.Bounds);
            foreach(string cls in new[]{"Shell_TrayWnd","Shell_SecondaryTrayWnd"})
            {
                IntPtr h=IntPtr.Zero;
                for(int n=0;n<32;n++)
                {
                    h=FindWindowEx(IntPtr.Zero,h,cls,null);
                    if(h==IntPtr.Zero) break;
                    int pid;
                    Rect r;
                    if(GetWindowThreadProcessId(h,out pid)==0 || pid!=shell || !Visible(h) ||
                       !GetWindowRect(h,out r)) continue;
                    var bar=Rectangle.FromLTRB(r.left,r.top,r.right,r.bottom);
                    client=TrimTaskbar(client,bounds,bar);
                }
            }
            return client;
        }
    }
}
