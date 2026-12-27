using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

namespace Slop
{
    internal static class Input
    {
        [StructLayout(LayoutKind.Sequential)]
        private struct Mouse
        {
            public int x, y, data, flags, time;
            public UIntPtr extra;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Keyboard
        {
            public ushort vk, scan;
            public int flags, time;
            public UIntPtr extra;
        }

        [StructLayout(LayoutKind.Explicit)]
        private struct Payload
        {
            [FieldOffset(0)] public Mouse mouse;
            [FieldOffset(0)] public Keyboard key;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Event
        {
            public int type;
            public Payload payload;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Point { public int x, y; }
        [StructLayout(LayoutKind.Sequential)]
        private struct Rect { public int left, top, right, bottom; }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint SendInput(uint count, [In] Event[] events, int size);
        [DllImport("user32.dll")] private static extern int GetSystemMetrics(int index);
        [DllImport("user32.dll")] private static extern IntPtr MonitorFromPoint(Point pt, uint flags);
        [DllImport("user32.dll")] private static extern bool GetClipCursor(out Rect bounds);
        [DllImport("user32.dll")] private static extern bool GetCursorPos(out Point pt);
        [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);

        private static readonly int EventSize = Marshal.SizeOf(typeof(Event));
        private const int MoveAbsolute = 0x8000 | 0x4000 | 0x0001; // ABSOLUTE | VIRTUALDESK | MOVE
        private const int MoveSeparately = 0x2000; // MOVE_NOCOALESCE
        private const int KeyExtended = 1, KeyUp = 2, KeyUnicode = 4;
        internal static readonly UIntPtr Marker = (UIntPtr)0x534C4F50u;

        [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint ms);
        [DllImport("winmm.dll")] static extern uint timeEndPeriod(uint ms);
        [DllImport("user32.dll")] static extern uint MapVirtualKeyEx(uint vk, uint mode, IntPtr layout);
        [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, IntPtr pid);
        [DllImport("user32.dll")] static extern IntPtr GetKeyboardLayout(uint tid);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern short VkKeyScanEx(char c, IntPtr layout);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, System.Text.StringBuilder name, int size);
        [StructLayout(LayoutKind.Sequential)]
        struct GuiInfo
        {
            public int size, flags;
            public IntPtr active, focus, capture, menu, move, caret;
            public Rect bounds;
        }
        [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint tid, ref GuiInfo info);

        static IntPtr FocusHandle()
        {
            IntPtr hwnd = GetForegroundWindow();
            var info = new GuiInfo { size = Marshal.SizeOf(typeof(GuiInfo)) };
            if (GetGUIThreadInfo(GetWindowThreadProcessId(hwnd, IntPtr.Zero), ref info) && info.focus != IntPtr.Zero)
                hwnd = info.focus;
            return hwnd;
        }

        static string FocusClass(IntPtr hwnd)
        {
            var name = new System.Text.StringBuilder(256);
            GetClassName(hwnd, name, name.Capacity);
            return name.ToString();
        }

        static readonly object TimerLock = new object();
        static int timerUsers;
        static bool timerActive;
        internal static void BeginHighResTimer()
        {
            lock (TimerLock)
                if (timerUsers++ == 0) timerActive = timeBeginPeriod(1) == 0;
        }

        internal static void EndHighResTimer()
        {
            lock (TimerLock)
                if (timerUsers > 0 && --timerUsers == 0 && timerActive)
                {
                    timeEndPeriod(1);
                    timerActive = false;
                }
        }

        private static int Modifier(string token)
        {
            switch (token.Trim().ToLowerInvariant())
            {
                case "ctrl": case "control": return 0x11;
                case "alt": return 0x12;
                case "shift": return 0x10;
                default: throw new ArgumentException("Expected ctrl, alt or shift, got " + token);
            }
        }

        private static int VirtualKey(string token, out int shift)
        {
            shift = 0;
            string name = token.Trim().ToLowerInvariant();
            if (name.Length == 1)
            {
                char c = Char.ToUpperInvariant(name[0]);
                if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return c;
            }
            string[] aliases = { "semicolon", "equal", "comma", "minus", "period", "slash", "backtick",
                                 "openbracket", "backslash", "closebracket", "quote" };
            int alias = Array.IndexOf(aliases, name == "plus" ? "equal" : name);
            if (alias >= 0 || name.Length == 1)
            {
                char symbol = alias < 0 ? name[0] : ";=,-./`[\\]'"[alias];
                uint tid = GetWindowThreadProcessId(GetForegroundWindow(), IntPtr.Zero);
                short mapped = VkKeyScanEx(symbol, GetKeyboardLayout(tid));
                if (mapped != -1 && (mapped & 0xF800) == 0)
                {
                    shift = mapped >> 8;
                    return mapped & 255;
                }
            }
            int n;
            if (name.StartsWith("f") && Int32.TryParse(name.Substring(1), out n) && n >= 1 && n <= 24)
                return 0x70 + n - 1;
            if (name.StartsWith("numpad") && name.Length == 7 && name[6] >= '0' && name[6] <= '9')
                return 0x60 + name[6] - '0';
            switch (name)
            {
                case "backspace": case "back": return 0x08;
                case "tab": return 0x09;
                case "enter": case "return": return 0x0D;
                case "esc": case "escape": return 0x1B;
                case "space": return 0x20;
                case "pageup": case "pgup": return 0x21;
                case "pagedown": case "pgdn": return 0x22;
                case "end": return 0x23;
                case "home": return 0x24;
                case "arrowleft": case "left": return 0x25;
                case "arrowup": case "up": return 0x26;
                case "arrowright": case "right": return 0x27;
                case "arrowdown": case "down": return 0x28;
                case "insert": case "ins": return 0x2D;
                case "delete": case "del": return 0x2E;
                case "menu": case "apps": return 0x5D;
                case "multiply": return 0x6A;
                case "add": return 0x6B;
                case "subtract": return 0x6D;
                case "decimal": return 0x6E;
                case "divide": return 0x6F;
                case ";": case "semicolon": return 0xBA;
                case "=": case "plus": case "equal": return 0xBB;
                case ",": case "comma": return 0xBC;
                case "-": case "minus": return 0xBD;
                case ".": case "period": return 0xBE;
                case "/": case "slash": return 0xBF;
                case "`": case "backtick": return 0xC0;
                case "[": case "openbracket": return 0xDB;
                case "\\": case "backslash": return 0xDC;
                case "]": case "closebracket": return 0xDD;
                case "'": case "quote": return 0xDE;
                default: throw new ArgumentException("Unknown final key '" + token + "'. Use text for literal characters.");
            }
        }

        private static Event Key(int vk)
        {
            Event e = new Event();
            e.type = 1;
            e.payload.key.vk = (ushort)vk;
            if (vk != 0)
            {
                uint tid=GetWindowThreadProcessId(GetForegroundWindow(),IntPtr.Zero);
                e.payload.key.scan = (ushort)MapVirtualKeyEx((uint)vk, 0, GetKeyboardLayout(tid));
            }
            e.payload.key.extra = Marker;
            if ((vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x5D || vk == 0x6F)
                e.payload.key.flags = KeyExtended;
            return e;
        }

        private static List<Event> Chord(string spec, bool withKey)
        {
            var events = new List<Event>(4);
            if (!withKey && String.IsNullOrWhiteSpace(spec)) return events;
            string[] parts = spec.Split('+');
            int modifiers = parts.Length - (withKey ? 1 : 0);
            if (modifiers > 3) throw new ArgumentException("Too many modifiers");
            int seen = 0;
            for (int i = 0; i < modifiers; ++i)
            {
                int vk = Modifier(parts[i]);
                if ((seen & (1 << vk)) != 0) throw new ArgumentException("Duplicate modifier");
                seen |= 1 << vk;
                events.Add(Key(vk));
            }
            if (withKey)
            {
                int shift;
                int finalKey = VirtualKey(parts[modifiers], out shift);
                for (int i = 0; i < 3; ++i)
                    if ((shift & (1 << i)) != 0 && (seen & (1 << (16 + i))) == 0)
                        events.Add(Key(16 + i));
                events.Add(Key(finalKey));
            }
            return events;
        }

        private static Event Pointer(int flags, int data = 0)
        {
            Event e = new Event();
            e.payload.mouse.flags = flags;
            e.payload.mouse.extra = Marker;
            e.payload.mouse.data = data;
            return e;
        }

        private static Event Release(Event e)
        {
            if (e.type == 1) e.payload.key.flags |= KeyUp;
            else e.payload.mouse.flags <<= 1; // Each button's UP flag follows DOWN.
            return e;
        }

        private static void EnsureFree()
        {
            // Only inspect the modifier/button states that would change the requested gesture.
            if (GetAsyncKeyState(0x10) < 0 || GetAsyncKeyState(0x11) < 0 || GetAsyncKeyState(0x12) < 0 ||
                GetAsyncKeyState(0x5B) < 0 || GetAsyncKeyState(0x5C) < 0 ||
                GetAsyncKeyState(1) < 0 || GetAsyncKeyState(2) < 0 || GetAsyncKeyState(4) < 0)
                throw new InvalidOperationException("A modifier or mouse button is held. Input paused.");
        }

        private static Exception Failed(int sent, int expected)
        {
            return new InvalidOperationException("SendInput delivered " + sent + "/" + expected +
                " events. Windows error " + Marshal.GetLastWin32Error() + ". Reobserve before retrying.");
        }

        private static void Send(Event e, Action dispatching = null)
        {
            if (dispatching != null) dispatching();
            Session.Check();
            Session.CheckDisplay();
            Session.NoteDispatch();
            Deliver(e);
        }

        // Releases must still reach Windows after a display reset.
        private static void Deliver(Event e)
        {
            if (SendInput(1, new[] { e }, EventSize) != 1) throw Failed(0, 1);
        }

        static readonly List<Event> Held = new List<Event>(4);

        static Exception ReleasePending()
        {
            Exception error = null;
            lock (Held)
            {
                if(Held.Count!=0) Session.NoteDispatch();
                for (int i = Held.Count - 1; i >= 0; --i)
                {
                    var up = new[] { Held[i] };
                    for (int attempt = 0; attempt <= 3; ++attempt)
                    {
                        if (SendInput(1, up, EventSize) == 1) { Held.RemoveAt(i); break; }
                        if (attempt == 3) error = Failed(0, 1);
                        else Thread.Sleep(2);
                    }
                }
            }
            return error;
        }

        internal static void ReleaseHeld()
        {
            // Shutdown must not wait indefinitely for a worker inside SendInput.
            if(!Monitor.TryEnter(Held,100)) return;
            try { if(ReleasePending()!=null) Session.Stop("input_release_failed"); }
            finally { Monitor.Exit(Held); }
        }

        // Short chords/clicks are indivisible. A drag holds its down events across
        // the callback. If interrupted, release just the successfully pressed inputs.
        private static void Gesture(List<Event> down, Action check, Action during = null, Action dispatching = null)
        {
            int n = down.Count;
            Event[] packet = new Event[during == null ? 2 * n : n];
            down.CopyTo(packet);
            if (during == null)
                for (int i = 0; i < n; ++i) packet[2 * n - 1 - i] = Release(packet[i]);
            check();
            EnsureFree();
            if(dispatching!=null) dispatching();
            Session.Check();
            Session.CheckDisplay();
            int previous;
            int sent;
            lock (Held)
            {
                Session.Check();
                Session.CheckDisplay();
                Session.NoteDispatch();
                previous = Overlay.HookCount;
                sent = (int)SendInput((uint)packet.Length, packet, EventSize);
                int held = Math.Min(sent, 2 * n - sent);
                for (int i = 0; i < held; ++i) Held.Add(Release(packet[i]));
            }
            try
            {
                if (sent != packet.Length) throw Failed(sent, packet.Length);
                if (packet[0].type == 1) Overlay.VerifyHook(previous);
                if (packet[n - 1].type == 0) AuroraTrail.NoteClick();
                if (during != null) during();
            }
            finally
            {
                Exception error = ReleasePending();
                if (error != null) { Session.Stop("input_release_failed"); throw error; }
            }
        }

        // A native picker can acknowledge each previous scalar by reading the
        // verified edit field. Keep the usual cancellation and modifier gates
        // after that read, immediately before the next SendInput packet.
        internal static void TypeFileName(string value,Action check,Action<int> acknowledge)
        {
            Type(value,check,acknowledge);
        }

        private static void Type(string value, Action check, Action<int> acknowledge=null, Action dispatching=null, bool guardRecipient=false)
        {
            // Do not let a control character accidentally submit a form.
            for (int i = 0; i < value.Length; ++i)
            {
                if (Char.IsControl(value[i])) throw new ArgumentException("Use key for Enter, Tab and other controls");
                if (!Char.IsSurrogate(value[i])) continue;
                if (!Char.IsSurrogatePair(value, i)) throw new ArgumentException("Invalid UTF-16 text");
                ++i;
            }
            // Batch only Chrome. Keep surrogate pairs and picker acknowledgements intact.
            IntPtr focus = FocusHandle();
            string cls = FocusClass(focus);
            bool chrome = cls.StartsWith("Chrome_", StringComparison.Ordinal);
            int batch = chrome && acknowledge == null ? 8 : 1;
            int gap = chrome || cls == "Edit" ? 2 : 15;
            Event[] buffer = new Event[4 * batch];
            int pos = 0;
            while (pos < value.Length)
            {
                int end = pos;
                for (int i = 0; i < batch && end < value.Length; ++i)
                    end += Char.IsHighSurrogate(value[end]) ? 2 : 1;
                if (pos!=0 && acknowledge!=null) acknowledge(pos);
                int count = 0;
                while (pos < end)
                {
                    Event e = Key(0);
                    e.payload.key.flags = KeyUnicode;
                    e.payload.key.scan = value[pos++];
                    buffer[count++] = e;
                    buffer[count++] = Release(e);
                }
                check();
                // Macro caret input already checks the current child, root and PID in check().
                if (!guardRecipient && (focus==IntPtr.Zero || FocusHandle()!=focus))
                    throw new InvalidOperationException("Keyboard focus changed during typing.");
                EnsureFree();
                if(dispatching!=null) {dispatching();dispatching=null;}
                Session.Check();
                Session.CheckDisplay();
                int previous;
                lock (Held)
                {
                    Session.Check();
                    Session.CheckDisplay();
                    Session.NoteDispatch();
                    previous = Overlay.HookCount;
                    int sent = (int)SendInput((uint)count, buffer, EventSize);
                    if (sent != count)
                    {
                        Exception error = Failed(sent, count);
                        if ((sent & 1) != 0)
                        {
                            Held.Add(buffer[sent]);
                            ReleaseHeld();
                        }
                        throw error;
                    }
                }
                Overlay.VerifyHook(previous);
                if (pos < value.Length) Thread.Sleep(gap);
            }
        }

        private sealed class Desktop
        {
            private readonly int left = GetSystemMetrics(76), top = GetSystemMetrics(77);
            private readonly int width = GetSystemMetrics(78), height = GetSystemMetrics(79);
            private readonly Func<int, int, bool> stop;
            private readonly Rect clip;

            internal Desktop(Func<int, int, bool> isStopPoint)
            {
                stop = isStopPoint;
                if (width <= 0 || height <= 0 || width > 65536 || height > 65536 || !GetClipCursor(out clip))
                    throw new InvalidOperationException("Desktop geometry unavailable or unsupported");
            }

            internal Event Move(int x, int y)
            {
                bool clipped = x < clip.left || x >= clip.right || y < clip.top || y >= clip.bottom;
                if (clipped || MonitorFromPoint(new Point { x = x, y = y }, 0) == IntPtr.Zero)
                {
                    string message = "Offscreen or clipped point (" + x + ", " + y + ")";
                    if (clipped && (clip.left > left || clip.top > top || clip.right < left + width || clip.bottom < top + height))
                        message += "; cursor clipped to [" + clip.left + "," + clip.top + "," +
                            (clip.right - clip.left) + "x" + (clip.bottom - clip.top) + "] (app may have mouse-lock active)";
                    throw new ArgumentException(message);
                }
                if (stop(x, y)) throw new ArgumentException("Point intersects a Stop button");
                Event e = Pointer(MoveAbsolute);
                // Aim for the middle of this physical pixel in the 16-bit virtual desktop.
                e.payload.mouse.x = (int)(((x - left) * 65536L + 32768) / width);
                e.payload.mouse.y = (int)(((y - top) * 65536L + 32768) / height);
                return e;
            }
        }

        // Thread.Sleep follows the system timer: 15.6 ms when Windows ignores
        // timeBeginPeriod, which it may do for a process without a visible window.
        // This timer keeps about half a millisecond on its own.
        private sealed class PreciseTimer : WaitHandle
        {
            [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
            static extern Microsoft.Win32.SafeHandles.SafeWaitHandle CreateWaitableTimerEx(IntPtr security, string name, uint flags, uint access);
            [DllImport("kernel32.dll")]
            static extern bool SetWaitableTimer(Microsoft.Win32.SafeHandles.SafeWaitHandle timer, ref long due, int period, IntPtr done, IntPtr state, bool resume);
            [ThreadStatic] static PreciseTimer current;

            PreciseTimer() { SafeWaitHandle = CreateWaitableTimerEx(IntPtr.Zero, null, 2, 0x00100002); } // HIGH_RESOLUTION, SYNCHRONIZE | MODIFY_STATE

            internal static void Sleep(double ms)
            {
                Sleep(ms,null);
            }

            internal static void Sleep(double ms, WaitHandle cancel)
            {
                PreciseTimer timer = current ?? (current = new PreciseTimer());
                long due = -(long)(ms * 10000);
                if (due >= 0) return;
                // Windows before 10.0.17134 has no such timer.
                if (timer.SafeWaitHandle.IsInvalid || !SetWaitableTimer(timer.SafeWaitHandle, ref due, 0, IntPtr.Zero, IntPtr.Zero, false))
                {
                    int delay=Math.Max(1,(int)ms);
                    if(cancel==null) Thread.Sleep(delay);
                    else cancel.WaitOne(delay);
                }
                else if(cancel!=null) WaitAny(new WaitHandle[]{cancel,timer},(int)ms+50);
                else timer.WaitOne((int)ms + 50);
            }
        }

        // Always runs the check after the last wait, right before the caller sends.
        private static void WaitUntil(Stopwatch clock, double ms, Action check, WaitHandle cancel=null)
        {
            while (true)
            {
                check();
                double remaining = ms - clock.Elapsed.TotalMilliseconds;
                if (remaining <= 0) return;
                // Wake a little early and spin the rest, never more than about a millisecond.
                if (remaining > 1.2) PreciseTimer.Sleep(Math.Min(remaining - .7, 8),cancel);
                else while (clock.Elapsed.TotalMilliseconds < ms) Thread.SpinWait(40);
            }
        }

        internal static void ReleaseGap(int ms, WaitHandle cancel)
        {
            WaitUntil(Stopwatch.StartNew(),ms,Session.Check,cancel);
        }

        private static void VerifyCursor(int x, int y, Action check)
        {
            // Hooks can delay the move. Do not press a button at a stale or displaced cursor.
            Stopwatch late = null;
            while (true)
            {
                check();
                Point current;
                if (!GetCursorPos(out current)) break;
                if (current.x == x && current.y == y) return;
                if (late == null) late = Stopwatch.StartNew();
                if (late.ElapsedMilliseconds >= 8) break;
                // Most late moves land within a few hundred microseconds.
                if (late.ElapsedMilliseconds < 1) Thread.SpinWait(400); else PreciseTimer.Sleep(.5);
            }
            throw new InvalidOperationException("Pointer moved or was blocked. Inspect the target before retrying.");
        }

        private static Event Press(string button, bool exact = false)
        {
            bool swapped = GetSystemMetrics(23) != 0;
            switch (exact ? button : button.ToLowerInvariant())
            {
                case "left": return Pointer(swapped ? 8 : 2);
                case "right": return Pointer(swapped ? 2 : 8);
                case "middle": return Pointer(32);
                default: throw new ArgumentException("Expected left, right or middle button");
            }
        }

        private struct Sample
        {
            internal System.Drawing.Point Spot;
            internal double At;
            internal bool Corner;
        }

        // A live drawing spaces its own points. Take one every 8 ms.
        internal static void Stroke(System.Drawing.Point[] path,Action check,Func<int,int,bool> isStopPoint)
        {
            var samples=new Sample[path.Length];
            for(int i=0;i<path.Length;i++) samples[i]=new Sample {Spot=path[i],At=i*8};
            Trace(samples,new List<Event>{Press("left")},delegate { check(); },null,isStopPoint,null);
        }

        // One press along a polyline in ms. The guard receives the pixel that
        // the pointer is about to enter, or has just entered. The lighter clear
        // receives points on the way there.
        internal static void Stroke(System.Drawing.Point[] points,string button,int ms,Action<System.Drawing.Point> guard,
            Action<System.Drawing.Point> clear,Func<int,int,bool> isStopPoint,Action dispatching)
        {
            Trace(Plan(points,ms),new List<Event>{Press(button)},guard,clear,isStopPoint,dispatching);
        }

        // Samples are spaced in time, so a fast stroke can cross a whole window
        // in one move. Test every pixel on the way for a Stop button, and look
        // for another window each few pixels, whatever the duration. True when
        // it looked for windows.
        const int ClearStep=24;
        private static bool Sweep(System.Drawing.Point from,System.Drawing.Point to,Action<System.Drawing.Point> clear,
            Func<int,int,bool> isStopPoint)
        {
            double dx=(double)to.X-from.X,dy=(double)to.Y-from.Y;
            int length=(int)Math.Max(Math.Abs(dx),Math.Abs(dy));
            for(int i=1;i<length;i++)
            {
                var spot=new System.Drawing.Point(from.X+(int)Math.Round(dx*i/length),from.Y+(int)Math.Round(dy*i/length));
                if(isStopPoint(spot.X,spot.Y)) throw new ArgumentException("Stroke crosses a Stop button");
                if(clear!=null && i%ClearStep==0) clear(spot);
            }
            return clear!=null && length>ClearStep;
        }

        // Constant speed over the whole length. Every vertex is a sample of its
        // own, so a fast stroke never cuts a corner. Others are 8 ms apart at most.
        private static Sample[] Plan(System.Drawing.Point[] points,int ms,bool corners=true)
        {
            int last=points.Length-1;
            var length=new double[points.Length];
            for(int i=1;i<=last;i++)
            {
                double dx=(double)points[i].X-points[i-1].X,dy=(double)points[i].Y-points[i-1].Y;
                length[i]=length[i-1]+Math.Sqrt(dx*dx+dy*dy);
            }
            var samples=new List<Sample>{new Sample {Spot=points[0],Corner=true}};
            for(int i=1;i<=last;i++)
            {
                // Equal points are a dab. Hold it for the whole time.
                double from=length[last]==0 ? (double)ms*(i-1)/last : ms*length[i-1]/length[last];
                double to=i==last ? ms : length[last]==0 ? (double)ms*i/last : ms*length[i]/length[last];
                int steps=Math.Max(1,(int)Math.Ceiling((to-from)/8));
                for(int j=1;j<=steps;j++)
                {
                    double u=(double)j/steps;
                    samples.Add(new Sample {At=from+(to-from)*u,Corner=corners && j==steps,Spot=new System.Drawing.Point(
                        points[i-1].X+(int)Math.Round(((double)points[i].X-points[i-1].X)*u),
                        points[i-1].Y+(int)Math.Round(((double)points[i].Y-points[i-1].Y)*u))});
                }
            }
            return samples.ToArray();
        }

        private static void Trace(Sample[] path,List<Event> down,Action<System.Drawing.Point> guard,
            Action<System.Drawing.Point> clear,Func<int,int,bool> isStopPoint,Action dispatching,Action beforePress=null)
        {
            int next=0;
            Action check=delegate { guard(path[next].Spot); };
            check();
            Slop.Desktop.CheckInputLevel(path[0].Spot);
            // No sample may be offscreen or on a Stop button. Know that before pressing.
            var desktop=new Desktop(isStopPoint);
            var moves=new Event[path.Length];
            for(int i=0;i<path.Length;i++)
            {
                if(clear!=null) guard(path[i].Spot);
                else if((i&63)==0) check();
                moves[i]=desktop.Move(path[i].Spot.X,path[i].Spot.Y);
                // Windows merges queued moves. A slow canvas still needs every vertex.
                if(path[i].Corner && i>0) moves[i].payload.mouse.flags|=MoveSeparately;
                if(i>0) Sweep(path[i-1].Spot,path[i].Spot,clear,isStopPoint);
            }
            check();
            EnsureFree();
            Send(moves[0]);
            VerifyCursor(path[0].Spot.X,path[0].Spot.Y,check);
            if(beforePress!=null)
            {
                beforePress();
                VerifyCursor(path[0].Spot.X,path[0].Spot.Y,check);
            }
            Gesture(down,check,delegate {
                var clock=Stopwatch.StartNew();
                for(next=1;next<path.Length;next++)
                {
                    WaitUntil(clock,path[next].At,check);
                    // A window can have appeared on the way since the press.
                    if(Sweep(path[next-1].Spot,path[next].Spot,clear,isStopPoint)) check();
                    Send(moves[next]);
                    VerifyCursor(path[next].Spot.X,path[next].Spot.Y,check);
                }
            },dispatching);
        }

        internal static void Run(Dictionary<string, object> action, Action check, Func<int, int, bool> isStopPoint,
            Action beforePress = null, Action dispatching = null, Action<System.Drawing.Point> clear = null, bool guardRecipient = false)
        {
            check();
            string op = Opt.Str(action, "op");
            if(op=="key" || op=="text" || op=="moveRel") Slop.Desktop.CheckInputLevel(null);
            if (op == "text")
            {
                Type(Opt.Str(action, "text"), check, null, dispatching, guardRecipient);
                return;
            }
            if (op == "moveRel")
            {
                Event relative = Pointer(1);
                relative.payload.mouse.x = Opt.Num(action, "dx", Int32.MinValue, Int32.MaxValue);
                relative.payload.mouse.y = Opt.Num(action, "dy", Int32.MinValue, Int32.MaxValue);
                check();
                EnsureFree();
                Send(relative, dispatching);
                return;
            }
            Action hold = null;
            if (action.ContainsKey("hold"))
            {
                if (op != "key" && op != "click") throw new ArgumentException("hold requires key or click");
                int ms = Opt.Num(action, "hold", 10, 5000);
                IntPtr foreground = GetForegroundWindow();
                hold = delegate {
                    WaitUntil(Stopwatch.StartNew(), ms, delegate {
                        Session.Check();
                        Session.CheckDisplay();
                        if (foreground==IntPtr.Zero || GetForegroundWindow()!=foreground)
                            throw new InvalidOperationException("Focus changed during hold.");
                        if(op=="click")
                        {
                            Point cursor;
                            if(!GetCursorPos(out cursor) || isStopPoint(cursor.x,cursor.y))
                                throw new InvalidOperationException("Pointer unavailable or over Stop during hold.");
                        }
                    });
                };
            }
            if (op == "key") { Gesture(Chord(Opt.Str(action, "keys"), true), check,hold,dispatching); return; }
            if (op != "move" && op != "click" && op != "tap" && op != "scroll" && op != "drag")
                throw new ArgumentException("Unknown input operation " + op);

            int x = Opt.Num(action, "x", Int32.MinValue, Int32.MaxValue);
            int y = Opt.Num(action, "y", Int32.MinValue, Int32.MaxValue);
            var down = Chord(Opt.Str(action, "modifiers", ""), false);
            if (op == "drag")
            {
                int tx = Opt.Num(action, "toX", Int32.MinValue, Int32.MaxValue);
                int ty = Opt.Num(action, "toY", Int32.MinValue, Int32.MaxValue);
                int duration = Opt.Num(action, "ms", 0, 20000, 200);
                down.Add(Press(Opt.Str(action, "button", "left")));
                // Use the stroke sweep and cursor checks. A drag retains its
                // modifier chord and ordinary coalescible pointer moves.
                var path=Plan(new[]{new System.Drawing.Point(x,y),new System.Drawing.Point(tx,ty)},duration,false);
                Trace(path,down,delegate(System.Drawing.Point spot) {
                    check();
                    if(clear!=null) clear(spot);
                },clear,isStopPoint,dispatching,beforePress);
                return;
            }
            var desktop = new Desktop(isStopPoint);
            Event origin = desktop.Move(x, y);
            if(op!="move") Slop.Desktop.CheckInputLevel(new System.Drawing.Point(x,y));
            int count = 1, dx = 0, dy = 0;
            if (op == "click" || op == "tap")
            {
                down.Add(Press(Opt.Str(action, "button", "left"), exact: op=="tap"));
                if(op=="click") count = Opt.Num(action, "count", 1, 3, 1);
                else
                {
                    int ms=Opt.Num(action,"ms",1,50,12);
                    // Keep the stroke's target guard during the hold. Gesture
                    // releases in finally without moving a displaced cursor.
                    hold=delegate {
                        WaitUntil(Stopwatch.StartNew(),ms,delegate {
                            check();
                            Session.CheckDisplay();
                            Point p;
                            if(!GetCursorPos(out p) || p.x!=x || p.y!=y || isStopPoint(x,y))
                                throw new InvalidOperationException("Pointer moved or was blocked during tap.");
                        });
                    };
                }
            }
            else if (op == "scroll")
            {
                dx = Opt.Num(action, "dx", -1000, 1000, 0);
                dy = Opt.Num(action, "dy", -1000, 1000, 0);
                if (dx == 0 && dy == 0) throw new ArgumentException("Specify a nonzero dx or dy in wheel ticks");
            }
            else if (down.Count != 0) throw new ArgumentException("move does not take modifiers");

            check();
            EnsureFree();
            Send(origin, op == "move" ? dispatching : null);
            VerifyCursor(x, y, check);
            if (beforePress != null && op != "click" && op != "tap")
            {
                beforePress();
                VerifyCursor(x,y,check);
            }
            if (op == "move") return;
            if (op == "scroll")
            {
                Action scroll = delegate
                {
                    if (dy != 0) { VerifyCursor(x,y,check); Send(Pointer(0x0800, -120 * dy), dispatching); }
                    if (dx != 0) { VerifyCursor(x,y,check); Send(Pointer(0x1000, 120 * dx), dispatching); }
                };
                if (down.Count == 0) scroll(); else Gesture(down, check, scroll, dispatching);
                return;
            }
            for (int i = 0; i < count; ++i)
            {
                if (i > 0)
                {
                    WaitUntil(Stopwatch.StartNew(), 25, check);
                    VerifyCursor(x, y, check);
                }
                if (beforePress != null)
                {
                    beforePress();
                    VerifyCursor(x,y,check);
                }
                Gesture(down, check,hold,dispatching);
            }
        }
    }
}
