using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

namespace Slop
{
    internal static class Dirty
    {
        // TickSeq set LastTickMs. Attention counts events that can outdate a
        // scan but never prove that a window reacted: focus, selection, scroll,
        // and the page text or load reports of Firefox and Chromium.
        sealed class Entry { internal long Seq,LastTickMs,TickSeq,Attention; internal bool Seen,Inner; }
        static readonly Dictionary<IntPtr,Entry> entries=new Dictionary<IntPtr,Entry>();
        // WinEvent's timestamp is the low DWORD of system uptime at emission.
        // Using callback arrival time would credit queued pre-dispatch events.
        [DllImport("kernel32.dll")] static extern long GetTickCount64();
        internal static long Now { get { return GetTickCount64(); } }
        static long sequence;
        // A dispatch records this count, so an event stamped with the
        // dispatch's own tick can still be placed before or after it.
        internal static long Sequence { get { lock(entries) return sequence; } }
        static volatile bool stopping;
        static readonly HashSet<IntPtr> closed=new HashSet<IntPtr>();
        static readonly ManualResetEvent ready=new ManualResetEvent(false);
        static Thread thread;
        static uint threadId;
        delegate void WinEventDelegate(IntPtr hook,uint kind,IntPtr hwnd,int obj,int child,uint tid,uint time);
        static readonly WinEventDelegate callback=Changed;
        [StructLayout(LayoutKind.Sequential)]
        struct Message { public IntPtr hwnd; public uint msg; public UIntPtr w; public IntPtr l; public uint time; public int x,y; public uint reserved; }
        [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint first,uint last,IntPtr module,WinEventDelegate proc,uint pid,uint tid,uint flags);
        [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
        [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h,uint flags);
        [DllImport("user32.dll")] static extern int GetMessage(out Message m,IntPtr h,uint first,uint last);
        [DllImport("user32.dll")] static extern bool PeekMessage(out Message m,IntPtr h,uint first,uint last,uint flags);
        [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref Message m);
        [DllImport("user32.dll")] static extern bool PostThreadMessage(uint tid,uint msg,UIntPtr w,IntPtr l);
        [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

        static void Changed(IntPtr hook,uint kind,IntPtr hwnd,int obj,int child,uint tid,uint time)
        {
            if(hwnd==IntPtr.Zero || stopping) return;
            var root=GetAncestor(hwnd,2);
            if(root==IntPtr.Zero) root=hwnd;
            lock(entries)
            {
                if(kind==0x8001 && obj==0 && child==0 && root==hwnd)
                {
                    entries.Remove(hwnd);
                    if(closed.Count>=4096) closed.Clear();
                    closed.Add(hwnd);
                    return;
                }
                Entry e;
                if(!entries.TryGetValue(root,out e))
                {
                    if(entries.Count>=4096) entries.Clear();
                    entries[root]=e=new Entry();
                }
                bool attention=kind<0x8000 || (kind>=0x8005 && kind<=0x8009) || kind>=0x800F;
                // Windows itself reports every frame, child window, focus change
                // and child order (REORDER of a client as a whole), even for a
                // toolkit that is silent about its content. Only another event
                // from a client object or item shows that the content reports.
                if(!attention && (obj==-4 || obj>0) && (kind!=0x8004 || child!=0)) e.Inner=true;
                if(attention) { e.Attention++; return; }
                e.Seq=++sequence;
                e.Seen=true;
                long now=Now;
                long at=now-unchecked((uint)now-time);
                if(at>=e.LastTickMs) { e.LastTickMs=at; e.TickSeq=e.Seq; }
            }
        }

        internal static IntPtr[] TakeClosed()
        {
            lock(entries)
            {
                var handles=new IntPtr[closed.Count];
                closed.CopyTo(handles);
                closed.Clear();
                return handles;
            }
        }

        internal static void Snapshot(IntPtr hwnd,out long seq,out long lastTick,out bool seen)
        {
            lock(entries)
            {
                Entry e;
                entries.TryGetValue(hwnd,out e);
                seq=e==null ? 0 : e.Seq;
                lastTick=e==null ? 0 : e.LastTickMs;
                seen=e!=null && e.Seen;
            }
        }

        // Silence is evidence only from a window whose content reports changes.
        // Some toolkits raise UIA events alone and never satisfy this.
        internal static bool Reports(IntPtr hwnd,out long seq,out long attention)
        {
            lock(entries)
            {
                long lastTick;
                bool seen;
                Snapshot(hwnd,out seq,out lastTick,out seen);
                Entry e;
                attention=entries.TryGetValue(hwnd,out e) ? e.Attention : 0;
                return seen && e!=null && e.Inner;
            }
        }

        // Reacted means the window reported a change after the dispatch. The
        // tick only advances every 10 to 16 ms, so a fast reaction often shares
        // it. Credit an equal tick only if the callback for that very event ran
        // after the dispatch was noted. A late older event must not vouch for it.
        internal static void Snapshot(IntPtr hwnd,long sinceTick,long sinceSeq,
                                      out long seq,out long lastTick,out bool seen,out bool reacted)
        {
            lock(entries)
            {
                Snapshot(hwnd,out seq,out lastTick,out seen);
                reacted=seen && (lastTick>sinceTick || (lastTick==sinceTick && entries[hwnd].TickSeq>sinceSeq));
            }
        }

        static void Pump()
        {
            // CREATE through REORDER, STATECHANGE through NAMECHANGE, VALUECHANGE,
            // then FOCUS through SELECTIONWITHIN, PARENTCHANGE to CONTENTSCROLLED,
            // SCROLLINGSTART to SCROLLINGEND and the OEM range, which holds the
            // IAccessible2 text and document events of Firefox and Chromium.
            // OUTOFCONTEXT (0) | SKIPOWNPROCESS (2).
            var hooks=new List<IntPtr>();
            try
            {
                Message m;
                PeekMessage(out m,IntPtr.Zero,0,0,0);
                threadId=GetCurrentThreadId();
                hooks.Add(SetWinEventHook(0x8000,0x8004,IntPtr.Zero,callback,0,0,2));
                hooks.Add(SetWinEventHook(0x800A,0x800C,IntPtr.Zero,callback,0,0,2));
                hooks.Add(SetWinEventHook(0x800E,0x800E,IntPtr.Zero,callback,0,0,2));
                hooks.Add(SetWinEventHook(0x8005,0x8009,IntPtr.Zero,callback,0,0,2));
                hooks.Add(SetWinEventHook(0x800F,0x8015,IntPtr.Zero,callback,0,0,2));
                hooks.Add(SetWinEventHook(0x0012,0x0013,IntPtr.Zero,callback,0,0,2));
                hooks.Add(SetWinEventHook(0x0101,0x01FF,IntPtr.Zero,callback,0,0,2));
                if(hooks.Contains(IntPtr.Zero)) return;
                ready.Set();
                while(!stopping && GetMessage(out m,IntPtr.Zero,0,0)>0) DispatchMessage(ref m);
            }
            finally
            {
                foreach(var hook in hooks) if(hook!=IntPtr.Zero) UnhookWinEvent(hook);
                lock(entries) entries.Clear(); // no one-walk credit without a working pump
                threadId=0;
                ready.Set();
            }
        }

        internal static void Start()
        {
            if(thread!=null && thread.IsAlive) return;
            stopping=false;
            ready.Reset();
            thread=new Thread(Pump){IsBackground=true};
            thread.Start();
            if(!ready.WaitOne(1500)) Stop();
        }

        internal static void Stop()
        {
            if(thread==null || !thread.IsAlive) return;
            stopping=true;
            uint id=threadId;
            if(id!=0) PostThreadMessage(id,0x12,UIntPtr.Zero,IntPtr.Zero);
            thread.Join(1000);
        }
    }
}
