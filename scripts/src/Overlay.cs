using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace Slop
{
    // Windows are owned by the message-pump thread. All pixel math, desktop capture
    // and frame uploads run on a low-priority background thread, so drawing never
    // delays the message pump or the Stop controls.
    internal sealed class Overlay : IDisposable
    {
        readonly List<Surface> windows = new List<Surface>();
        readonly List<Veil> veils = new List<Veil>();
        AuroraTrail trail;
        readonly Rectangle[] buttons;
        readonly System.Windows.Forms.Timer watchdog = new System.Windows.Forms.Timer { Interval = 400 };
        readonly System.Windows.Forms.Timer settle = new System.Windows.Forms.Timer { Interval = 100 };
        readonly KeyboardProc keyboardProc;
        readonly string layout;
        readonly ManualResetEvent renderStop = new ManualResetEvent(false);
        Thread renderThread;
        [StructLayout(LayoutKind.Sequential)]
        struct HookMessage
        {
            public IntPtr window;
            public uint message;
            public UIntPtr wParam;
            public IntPtr lParam;
            public uint time;
            public Point point;
            public uint reserved;
        }
        [DllImport("user32.dll")] static extern bool PeekMessage(out HookMessage msg, IntPtr hwnd, uint min, uint max, uint flags);
        [DllImport("user32.dll")] static extern int GetMessage(out HookMessage msg, IntPtr hwnd, uint min, uint max);
        [DllImport("user32.dll")] static extern bool PostThreadMessage(uint id, uint msg, UIntPtr w, IntPtr l);
        [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
        Thread hookThread;
        uint hookId;
        static int marked;
        static volatile bool monitoring;
        internal static int HookCount { get { return Volatile.Read(ref marked); } }

        internal static void VerifyHook(int previous)
        {
            if (!monitoring || previous != HookCount) return;
            // Only callers with a successfully delivered key packet enter here.
            // Allow a busy hook chain to drain and never replace a user stop.
            if (SpinWait.SpinUntil(delegate {
                Session.Check();
                return !monitoring || previous != HookCount;
            }, 500) || !monitoring || previous != HookCount) return;
            Session.Stop("keyboard_hook_lost");
            throw new InvalidOperationException("Emergency stop hook did not acknowledge keyboard input.");
        }

        void HookLoop(object state)
        {
            var ready = (System.Threading.Tasks.TaskCompletionSource<Exception>)state;
            IntPtr hook = IntPtr.Zero;
            try
            {
                try
                {
                    HookMessage initial;
                    PeekMessage(out initial, IntPtr.Zero, 0, 0, 0);
                    hookId = GetCurrentThreadId();
                    hook = SetWindowsHookEx(13, keyboardProc, GetModuleHandle(null), 0);
                    if (hook == IntPtr.Zero) throw new Win32Exception();
                    monitoring = true;
                }
                catch (Exception ex) { ready.TrySetResult(ex); return; }
                ready.TrySetResult(null);
                HookMessage msg;
                while (!disposed && GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) { }
            }
            finally
            {
                if (hook != IntPtr.Zero) UnhookWindowsHookEx(hook);
                if (!disposed && hook != IntPtr.Zero) Cancel("keyboard_hook_lost");
                monitoring = false;
            }
        }
        Action<string> stop;
        bool escaped; // Only the hook thread uses it.
        internal volatile bool Checking;
        const int DisplayQuietMs = 1000, DisplaySettleMaxMs = 10000;
        long displayFirst, displayLast, displaySerial;
        int displayEpoch;
        volatile bool displaySettling;
        volatile bool disposed;
        internal bool DisplaySettling { get { return displaySettling; } }
        internal int DisplayEpoch { get { return Interlocked.CompareExchange(ref displayEpoch, 0, 0); } }

        public int Count { get { return buttons.Length; } }
        public Rectangle[] StopBounds { get { return (Rectangle[])buttons.Clone(); } }
        // Screen areas that captures can contain aurora in. Null when Windows leaves
        // every decoration out of captures, so nothing near an edge is ever masked.
        internal Rectangle[] HaloBounds { get; private set; }
        // Opt in to a visible overlay in OBS and other recordings, demo videos included.
        internal static readonly bool Recordable = Environment.GetEnvironmentVariable("SLOP_SHOW_OVERLAY_IN_RECORDINGS") == "1"
            || File.Exists(Path.Combine(Path.GetTempPath(), "slop-record-overlay.flag"));
        internal void SuppressTrail(bool value)
        {
            if (Recordable && trail != null) trail.SuppressTrail(value);
        }
        public bool IsStopPoint(int x, int y)
        {
            foreach (Rectangle rect in buttons) if (rect.Contains(x, y)) return true;
            return false;
        }

        public Overlay(Action<string> stop)
        {
            if (stop == null) throw new ArgumentNullException("stop");
            this.stop = stop;
            keyboardProc = OnKeyboard;
            Input.BeginHighResTimer();
            try
            {
                layout = Layout();
                Screen[] screens = Screen.AllScreens;
                if (screens.Length == 0 || layout == null) throw new InvalidOperationException("No display available.");
                buttons = new Rectangle[screens.Length];
                AddBorders(screens, false);
                bool hidden = !Recordable && windows.TrueForAll(w => w.Hidden);
                if (!hidden && !Recordable)
                {
                    // Captures would contain the border. Keep it slim and mask it instead.
                    foreach (Surface window in windows) window.DisposeSurface();
                    windows.Clear();
                    veils.Clear();
                    AddBorders(screens, true);
                }
                if (!hidden)
                {
                    HaloBounds = windows.ConvertAll(w => w.Bounds).ToArray();
                }
                for (int i = 0; i < screens.Length; i++) AddPill(i);
                if (HaloBounds != null)
                {
                    var areas = new List<Rectangle>(HaloBounds);
                    foreach (Veil v in veils) if (!v.PillSurface.Hidden) areas.Add(v.PillSurface.Bounds);
                    HaloBounds = areas.ToArray();
                }

                var ready = new System.Threading.Tasks.TaskCompletionSource<Exception>();
                hookThread = new Thread(HookLoop) { IsBackground = true, Name = "Slop emergency stop" };
                hookThread.Start(ready);
                if (!ready.Task.Wait(2000)) throw new TimeoutException("Emergency stop hook startup timed out.");
                if (ready.Task.Result != null) throw ready.Task.Result;
                if (GetAsyncKeyState(27) < 0) Cancel("escape");
                CheckIndicators(null, EventArgs.Empty);
                if (this.stop == null) throw new InvalidOperationException("Control stopped at startup.");

                watchdog.Tick += CheckIndicators;
                watchdog.Start();
                settle.Tick += Settle;

                renderThread = new Thread(RenderLoop)
                {
                    IsBackground = true,
                    Priority = ThreadPriority.BelowNormal,
                    Name = "Slop overlay renderer"
                };
                renderThread.Start();

                float scale = Scaling(Screen.PrimaryScreen.Bounds), unit = AuroraCursors.Unit(scale);
                trail = new AuroraTrail(scale * (float)Math.Sqrt(unit / (1.22f * scale)), unit);
                trail.Start(!Recordable);
            }
            catch { Dispose(); throw; }
        }

        void Cancel(string reason)
        {
            var callback = Interlocked.Exchange(ref stop, null);
            if (callback != null) callback(reason);
        }

        IntPtr OnKeyboard(int code, IntPtr message, IntPtr data)
        {
            if (disposed) return CallNextHookEx(IntPtr.Zero, code, message, data);
            if (code == 0 && (Marshal.ReadInt32(data, 8) & 0x10) != 0 &&
                Marshal.ReadIntPtr(data, 16).ToInt64() == (long)Input.Marker.ToUInt64())
                Interlocked.Increment(ref marked);
            else if (code == 0 && (message == (IntPtr)0x100 || message == (IntPtr)0x104)
                && Marshal.ReadInt32(data) == 27)
            {
                // Swallow it only if this session can still report it. Otherwise the listener hears it.
                if (stop != null) escaped = true;
                Cancel("escape");
                if (escaped) return (IntPtr)1;
            }
            return CallNextHookEx(IntPtr.Zero, code, message, data);
        }

        void DisplayMessage()
        {
            if (stop == null) return;
            long now = Session.UiTime;
            if (!displaySettling)
            {
                displaySettling = true;
                displayFirst = now;
                Interlocked.Increment(ref displayEpoch);
            }
            ++displaySerial;
            displayLast = now;
            if (!settle.Enabled) settle.Start();
        }

        void Settle(object sender, EventArgs args)
        {
            if (stop == null) { settle.Stop(); return; }
            if (Checking || !displaySettling) return;
            long now = Session.UiTime;
            if (now - displayLast < DisplayQuietMs)
            {
                if (now - displayFirst > DisplaySettleMaxMs) Cancel("display_changed");
                return;
            }
            // Layout and restoration can dispatch another display message.
            // Leave the timer and input barrier in place for the new quiet period.
            long serial = displaySerial;
            Checking = true;
            try
            {
                string current = Layout();
                if (serial != displaySerial) return;
                if (current == null || current != layout) { Cancel("display_changed"); return; }
                foreach (Surface window in windows)
                {
                    bool restored = window.Restore();
                    if (serial != displaySerial || stop == null) return;
                    if (!restored) { Cancel("indicator_lost"); return; }
                }
            }
            finally { Checking = false; }
            settle.Stop();
            if (serial != displaySerial)
            {
                if (stop != null) settle.Start();
                return;
            }
            displaySettling = false;
        }

        static string Layout()
        {
            var parts = new List<string>();
            bool ok = true;
            MonitorEnumProc proc = delegate(IntPtr monitor, IntPtr dc, ref Rect clip, IntPtr data)
            {
                var info = new MonitorInfo { size = Marshal.SizeOf(typeof(MonitorInfo)) };
                uint dx, dy;
                if (!GetMonitorInfo(monitor, ref info) || GetDpiForMonitor(monitor, 0, out dx, out dy) != 0 || dx == 0)
                { ok = false; return false; }
                parts.Add(string.Join(",", info.monitor.Left, info.monitor.Top, info.monitor.Right,
                                      info.monitor.Bottom, info.flags & 1, dx));
                return true;
            };
            bool enumerated = EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, proc, IntPtr.Zero);
            GC.KeepAlive(proc);
            if (!enumerated || !ok || parts.Count == 0) return null;
            parts.Sort(StringComparer.Ordinal);
            return string.Join(";", parts);
        }

        void CheckIndicators(object sender, EventArgs args)
        {
            if (stop == null || displaySettling || Checking) return;
            Checking = true;
            try
            {
                foreach (Surface window in windows)
                {
                    bool visible = (!window.Failed || window.Restore()) && window.CheckVisible();
                    if (displaySettling) return;
                    if (!visible) { Cancel("indicator_lost"); return; }
                }
            }
            finally { Checking = false; }
        }

        // Use a common clock so switching displays never resets the animation.
        // A 60 Hz time base gives even intervals at 30, 20 and 15 Hz. Wake at
        // 30 Hz for hover and motion, adding only the intervening 20 Hz deadlines
        // needed for a moving pointer on a multi-display desktop.
        void RenderLoop()
        {
            const double Period = 1 / 60.0;
            var clock = System.Diagnostics.Stopwatch.StartNew();
            double before = 0, next = 0, cost = 0, t = 0;
            Point previous = Point.Empty;
            double movingUntil = 0;
            string dump = Environment.GetEnvironmentVariable("SLOP_OVERLAY_DUMP");
            for (int frame = 0; !disposed; )
            {
                double began = clock.Elapsed.TotalSeconds;
                if (renderStop.WaitOne(Math.Max(1, (int)((next - began) * 1000)))) return;
                if (disposed) return;
                if (stop == null || displaySettling) { next = clock.Elapsed.TotalSeconds + .1; continue; }
                began = clock.Elapsed.TotalSeconds;
                float dt = (float)Math.Min(.1, began - before);
                before = began;
                t += dt;
                int activePeriod = veils.Count > 1 && t >= 1.2 ? 3 : 2;
                try
                {
                    Point pointer;
                    bool located = GetCursorPos(out pointer);
                    if (located && pointer != previous)
                    {
                        previous = pointer;
                        movingUntil = t + .6;
                    }
                    bool slowTick = frame % 4 == 0, fastTick = (frame & 1) == 0;
                    foreach (Veil v in veils)
                    {
                        if (disposed || stop == null) return;
                        bool hovered = v.PillSurface.Hovered;
                        bool active = located && t < movingUntil && v.Monitor.Contains(pointer);
                        int borderPeriod = t < 1.2 || hovered ? 2 : active ? activePeriod : 4;
                        if (frame % borderPeriod == 0)
                        {
                            float elapsed = (float)Math.Min(.1, t - v.LastBorder);
                            v.LastBorder = t;
                            v.Border.Render(t, elapsed, Aurora.Smooth((float)(t / 1.2)));
                            for (int i = 0; i < 4; i++)
                            {
                                AuroraBorder.Strip strip = v.Border.Strips[i];
                                v.Edges[i].Present(strip.Pixels, strip.Pending);
                            }
                        }
                        if (frame % 12 == 0) v.Pill.Refresh();
                        // Preserve the original hover response in both directions.
                        if (slowTick || (fastTick && Math.Abs((hovered ? 1f : 0f) - v.Pill.Hover) > .002f))
                        {
                            v.Pill.Render(t, hovered);
                            v.PillSurface.Present(v.Pill.Pixels);
                        }
                    }
                    if (!string.IsNullOrEmpty(dump) && t > 2.5)
                    {
                        string path = dump;
                        dump = null;
                        WriteDumps(veils[0], path, t, cost);
                    }
                }
                catch
                {
                    // Never crash background renderer on transient desktop transitions.
                }
                cost += (clock.Elapsed.TotalSeconds - began - cost) * .1;
                int ticks = (frame & 1) == 0 ? 2 : 1;
                if (activePeriod == 3 && t < movingUntil && frame % 3 == 2) ticks = 1;
                frame = (frame + ticks) % 12;
                next = Math.Max(next + Math.Max(ticks * Period, cost * 2), clock.Elapsed.TotalSeconds);
            }
        }

        public void Dispose()
        {
            if (disposed) return;
            disposed = true;
            Interlocked.Exchange(ref stop, null);
            renderStop.Set();
            // The user's pointers come back before anything that could fail or wait.
            if (trail != null) trail.Dispose();
            Input.ReleaseHeld();
            Input.EndHighResTimer();
            Thread renderer = renderThread;
            renderThread = null;
            watchdog.Dispose();
            settle.Dispose();
            if (hookThread != null && hookThread.IsAlive && hookId!=0)
            {
                PostThreadMessage(hookId, 0x12, UIntPtr.Zero, IntPtr.Zero);
                hookThread.Join(300);
            }
            // HWNDs and presentation DIBs belong to the message pump. The
            // renderer may still be inside BitBlt using a separate capture DC.
            foreach (Surface window in windows) window.DisposeSurface();
            windows.Clear();
            if (renderer != null && renderer.IsAlive && !renderer.Join(300))
            {
                ThreadPool.QueueUserWorkItem(delegate { renderer.Join(); DisposeRenderer(); });
                return;
            }
            DisposeRenderer();
        }

        void DisposeRenderer()
        {
            foreach (Veil v in veils) if (v.Pill != null) v.Pill.Dispose();
            veils.Clear();
            renderStop.Dispose();
        }

        // One display: its border strips and its Stop control.
        sealed class Veil
        {
            internal Rectangle Monitor;
            internal float Scale;
            internal AuroraBorder Border;
            internal double LastBorder;
            internal readonly Surface[] Edges = new Surface[4];
            internal AuroraPill Pill;
            internal Surface PillSurface;
        }

        static float Scaling(Rectangle b)
        {
            uint dpi, dy;
            IntPtr monitor = MonitorFromPoint(b.Location, 0);
            if (monitor == IntPtr.Zero || GetDpiForMonitor(monitor, 0, out dpi, out dy) != 0 || dpi == 0)
                throw new InvalidOperationException("Cannot determine monitor scaling.");
            return dpi / 96f;
        }

        void AddBorders(Screen[] screens, bool slim)
        {
            for (int n = 0; n < screens.Length; n++)
            {
                Rectangle b = screens[n].Bounds;
                var v = new Veil { Monitor = b, Scale = Scaling(b) };
                if (b.Width < 320 * v.Scale || b.Height < 260 * v.Scale)
                    throw new InvalidOperationException("Display too small for a visible stop button.");
                v.Border = new AuroraBorder(b, v.Scale, slim, unchecked(Environment.TickCount * 31 + n * 7919));
                veils.Add(v);
                for (int i = 0; i < 4; i++)
                {
                    // Opens clear. The renderer fades the light in.
                    AuroraBorder.Strip strip = v.Border.Strips[i];
                    var surface = v.Edges[i] = new Surface(Cancel, DisplayMessage, strip.Bounds, false);
                    windows.Add(surface);
                    surface.DisplayLayered(strip.Pixels, !Recordable);
                }
            }
        }

        void AddPill(int index)
        {
            Veil v = veils[index];
            Rectangle b = v.Monitor;
            var first = new AuroraPill(v.Scale);
            Size outer = first.Outer;
            if (b.Width < outer.Width || b.Height < outer.Height)
                throw new InvalidOperationException("Display too small for a visible stop button.");
            int gap = Math.Max(first.Pad, (int)Math.Round(14 * v.Scale));
            var bounds = new Rectangle(new Point(b.Left + (b.Width - outer.Width) / 2, b.Top + gap - first.Pad), outer);
            buttons[index] = bounds;
            v.PillSurface = new Surface(Cancel, DisplayMessage, bounds, true);
            windows.Add(v.PillSurface);
            first.Render(0, false);
            v.PillSurface.DisplayLayered(first.Pixels, !Recordable);
            // Frost the live desktop only when the pill cannot photograph itself.
            v.Pill = v.PillSurface.Hidden ? new AuroraPill(v.Scale, bounds.Location, b) : first;
        }

        // Leave a window out of screenshots and recordings (Windows 10 2004 or later).
        internal static bool HideFromCapture(IntPtr hwnd)
        {
            uint affinity;
            return SetWindowDisplayAffinity(hwnd, 0x11) && GetWindowDisplayAffinity(hwnd, out affinity) && affinity == 0x11;
        }

        internal static bool CopyScreen(IntPtr target, Rectangle area)
        {
            IntPtr screen = GetDC(IntPtr.Zero);
            if (screen == IntPtr.Zero) return false;
            try { return BitBlt(target, 0, 0, area.Width, area.Height, screen, area.Left, area.Top, 0x00CC0020) && GdiFlush(); }
            finally { ReleaseDC(IntPtr.Zero, screen); }
        }

        // ------------------------------------------------------------------
        //  SLOP_OVERLAY_DUMP: a faithful composite of the real desktop, the
        //  aurora border and the live glass pill (plus a hovered variant).
        // ------------------------------------------------------------------
        static void WriteDumps(Veil v, string path, double t, double cost)
        {
            int[] desk = CaptureScreen(v.Monitor);
            if (desk == null) return;
            for (int i = 0; i < 4; i++) CompositeOver(desk, v.Monitor, v.Border.Strips[i].Pixels, v.Border.Strips[i].Bounds);
            int[] plain = (int[])desk.Clone();
            CompositeOver(desk, v.Monitor, v.Pill.Pixels, v.PillSurface.Bounds);
            Save(desk, v.Monitor.Size, path);
            v.Pill.Hover = 1;
            v.Pill.Render(t, true);
            CompositeOver(plain, v.Monitor, v.Pill.Pixels, v.PillSurface.Bounds);
            Save(plain, v.Monitor.Size, Variant(path, "-hover"));
            File.WriteAllText(Path.ChangeExtension(Variant(path, "-timing"), ".txt"), string.Format(System.Globalization.CultureInfo.InvariantCulture,
                "frame {0:F2} ms for all displays; scale {1}; step target 33.3 ms\r\n", cost * 1000, v.Scale));
        }

        static string Variant(string path, string suffix)
        {
            string dir = Path.GetDirectoryName(path);
            string name = Path.GetFileNameWithoutExtension(path) + suffix + Path.GetExtension(path);
            return string.IsNullOrEmpty(dir) ? name : Path.Combine(dir, name);
        }

        static int[] CaptureScreen(Rectangle r)
        {
            IntPtr dc, old, bits;
            IntPtr bmp = CreateTopDownDib(r.Width, r.Height, out dc, out old, out bits);
            try
            {
                if (!CopyScreen(dc, r)) return null;
                var px = new int[r.Width * r.Height];
                Marshal.Copy(bits, px, 0, px.Length);
                for (int i = 0; i < px.Length; i++) px[i] |= unchecked((int)0xFF000000);
                return px;
            }
            finally
            {
                ReleaseDib(dc, old, bmp);
            }
        }

        internal static void CompositeOver(int[] dst, Rectangle dstRect, int[] src, Rectangle srcRect)
        {
            Rectangle hit = Rectangle.Intersect(dstRect, srcRect);
            if (hit.Width <= 0 || hit.Height <= 0) return;
            for (int y = hit.Top; y < hit.Bottom; y++)
            {
                int drow = (y - dstRect.Top) * dstRect.Width - dstRect.Left;
                int srow = (y - srcRect.Top) * srcRect.Width - srcRect.Left;
                for (int x = hit.Left; x < hit.Right; x++)
                {
                    int sp = src[srow + x];
                    int a = (sp >> 24) & 255;
                    if (a == 0) continue;
                    int dp = dst[drow + x];
                    int inv = 255 - a;
                    int r = ((sp >> 16) & 255) + (((dp >> 16) & 255) * inv + 127) / 255;
                    int g = ((sp >> 8) & 255) + (((dp >> 8) & 255) * inv + 127) / 255;
                    int b = (sp & 255) + ((dp & 255) * inv + 127) / 255;
                    if (r > 255) r = 255;
                    if (g > 255) g = 255;
                    if (b > 255) b = 255;
                    dst[drow + x] = unchecked((int)0xFF000000) | (r << 16) | (g << 8) | b;
                }
            }
        }

        internal static void Save(int[] pixels, Size size, string path)
        {
            using (var bmp = new Bitmap(size.Width, size.Height, PixelFormat.Format32bppArgb))
            {
                BitmapData bd = bmp.LockBits(new Rectangle(Point.Empty, size), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
                try { Marshal.Copy(pixels, 0, bd.Scan0, pixels.Length); }
                finally { bmp.UnlockBits(bd); }
                bmp.Save(path, ImageFormat.Png);
            }
        }

        internal static IntPtr CreateTopDownDib(int width, int height, out IntPtr hdc, out IntPtr oldObj, out IntPtr bits)
        {
            hdc = CreateCompatibleDC(IntPtr.Zero);
            if (hdc == IntPtr.Zero) throw new Win32Exception();
            var bmi = new BitmapInfo
            {
                biSize = 40,
                biWidth = width,
                biHeight = -height, // top-down DIB
                biPlanes = 1,
                biBitCount = 32,
                biCompression = 0 // BI_RGB
            };
            IntPtr hbm = CreateDIBSection(hdc, ref bmi, 0, out bits, IntPtr.Zero, 0);
            oldObj = hbm != IntPtr.Zero && bits != IntPtr.Zero ? SelectObject(hdc, hbm) : IntPtr.Zero;
            if (oldObj == IntPtr.Zero || oldObj == (IntPtr)(-1))
            {
                var error = new Win32Exception();
                DeleteDC(hdc);
                if (hbm != IntPtr.Zero) DeleteObject(hbm);
                hdc = bits = oldObj = IntPtr.Zero;
                throw error;
            }
            return hbm;
        }

        internal static void ReleaseDib(IntPtr dc, IntPtr old, IntPtr bitmap)
        {
            // If restoring the old selection fails, deleting the DC first
            // releases the selection before we delete our bitmap.
            IntPtr removed = SelectObject(dc, old);
            if (removed == IntPtr.Zero || removed == (IntPtr)(-1))
            {
                DeleteDC(dc);
                DeleteObject(bitmap);
                return;
            }
            DeleteObject(bitmap);
            DeleteDC(dc);
        }

        // The DIB persists across frames. Copy adjacent changed rows together,
        // leaving the other interleaved field untouched except for moving motes.
        internal static void CopyRows(int[] pixels, byte[] pending, int width, IntPtr bits)
        {
            for (int y = 0; y < pending.Length; )
            {
                if (pending[y] == 0) { y++; continue; }
                int first = y;
                while (y < pending.Length && pending[y] != 0) { pending[y]--; y++; }
                int at = first * width;
                Marshal.Copy(pixels, at, IntPtr.Add(bits, at * sizeof(int)), (y - first) * width);
            }
        }

        sealed class Surface : NativeWindow
        {
            readonly Rectangle bounds;
            readonly object gate = new object(); // the DIB is shared with the renderer
            readonly bool button;
            readonly Action<string> cancel;
            readonly Action display;
            IntPtr dibDc, dibOld, dibBitmap, dibBits;
            bool trackingLeave;
            volatile bool retired;
            internal volatile bool Hovered, Failed;
            internal bool Hidden { get; private set; } // from capture
            internal Rectangle Bounds { get { return bounds; } }

            public Surface(Action<string> cancel, Action display, Rectangle bounds, bool button)
            {
                this.cancel = cancel;
                this.display = display;
                this.bounds = bounds;
                this.button = button;
            }

            public void DisplayLayered(int[] initialPixels, bool hide)
            {
                dibBitmap = CreateTopDownDib(bounds.Width, bounds.Height, out dibDc, out dibOld, out dibBits);
                CreateHandle(new CreateParams
                {
                    Caption = button ? "SlopDive - AI in control - Stop (Esc)" : "",
                    Style = unchecked((int)0x80000000),
                    ExStyle = 0x08080088 | (button ? 0 : 0x20),
                    X = bounds.X, Y = bounds.Y, Width = bounds.Width, Height = bounds.Height
                });
                Marshal.Copy(initialPixels, 0, dibBits, initialPixels.Length);
                if (!Upload()) throw new Win32Exception();
                if (!SetWindowPos(Handle, (IntPtr)(-1), 0, 0, 0, 0, 0x53)) throw new Win32Exception();
                // Only after DWM maps the window. Screenshots then see the real desktop.
                Hidden = hide && HideFromCapture(Handle);
            }

            // Renderer thread. A pixel-only update sends no message to the owner, so it
            // can neither wait for the message pump nor hold it up. CheckIndicators
            // restores a failed surface or stops the session.
            public void Present(int[] pixels, byte[] pending = null)
            {
                lock (gate)
                {
                    if (retired || Failed || dibBits == IntPtr.Zero) return;
                    if (pending == null) Marshal.Copy(pixels, 0, dibBits, pixels.Length);
                    else CopyRows(pixels, pending, bounds.Width, dibBits);
                    Point origin = Point.Empty;
                    Size size = bounds.Size;
                    uint blend = 0x01FF0000; // AC_SRC_OVER, opacity 255, AC_SRC_ALPHA
                    if (!UpdateLayeredPixels(Handle, IntPtr.Zero, IntPtr.Zero, ref size, dibDc, ref origin, 0, ref blend, 2)) Failed = true;
                }
            }

            bool Upload()
            {
                if (Handle == IntPtr.Zero || dibDc == IntPtr.Zero || !Monitor.TryEnter(gate, 250)) return false;
                try
                {
                    Point dest = bounds.Location, origin = Point.Empty;
                    Size size = bounds.Size;
                    uint blend = 0x01FF0000;
                    bool ok = UpdateLayeredWindow(Handle, IntPtr.Zero, ref dest, ref size, dibDc, ref origin, 0, ref blend, 2);
                    if (ok) Failed = false;
                    return ok;
                }
                finally { Monitor.Exit(gate); }
            }

            public void DisposeSurface()
            {
                retired = true;
                bool mine = Monitor.TryEnter(gate, 250);
                try
                {
                    if (Handle != IntPtr.Zero) DestroyHandle();
                    // A renderer stuck inside GDI keeps the DIB. The process is ending.
                    if (!mine || dibDc == IntPtr.Zero) return;
                    ReleaseDib(dibDc, dibOld, dibBitmap);
                    dibDc = dibOld = dibBitmap = dibBits = IntPtr.Zero;
                }
                finally { if (mine) Monitor.Exit(gate); }
            }

            public bool CheckVisible()
            {
                Rect rect;
                int cloaked;
                return IsWindowVisible(Handle) && !IsIconic(Handle)
                    && GetWindowRect(Handle, out rect) && rect.Left == bounds.Left && rect.Top == bounds.Top
                    && rect.Right == bounds.Right && rect.Bottom == bounds.Bottom
                    && (DwmGetWindowAttribute(Handle, 14, out cloaked, 4) != 0 || cloaked == 0)
                    && SetWindowPos(Handle, (IntPtr)(-1), 0, 0, 0, 0, 0x13);
            }

            public bool Restore()
            {
                return SetWindowPos(Handle, (IntPtr)(-1), bounds.X, bounds.Y, bounds.Width, bounds.Height, 0x50)
                    && Upload() && CheckVisible();
            }

            protected override void WndProc(ref Message m)
            {
                if (retired) { base.WndProc(ref m); return; }
                switch (m.Msg)
                {
                    case 0x0084: // WM_NCHITTEST: only the Stop control is ever a target
                        if (button) break;
                        m.Result = (IntPtr)(-1);
                        return;
                    case 0x0021: m.Result = (IntPtr)3; return; // MA_NOACTIVATE
                    case 0x0020: // WM_SETCURSOR
                        if (button) { SetCursor(LoadCursor(IntPtr.Zero, (IntPtr)32649)); m.Result = (IntPtr)1; return; }
                        break;
                    case 0x0200: // WM_MOUSEMOVE
                        if (button)
                        {
                            Hovered = true;
                            if (!trackingLeave)
                            {
                                var tme = new TrackMouseEventStruct { cbSize = Marshal.SizeOf(typeof(TrackMouseEventStruct)), dwFlags = 2 /* TME_LEAVE */, hwndTrack = Handle };
                                if (TrackMouseEvent(ref tme)) trackingLeave = true;
                            }
                        }
                        break;
                    case 0x02A3: // WM_MOUSELEAVE
                        if (button) { Hovered = false; trackingLeave = false; }
                        break;
                    case 0x0201: // WM_LBUTTONDOWN
                        if (button) cancel("button");
                        return;
                    case 0x007E: case 0x02E0: // display or DPI change
                        display();
                        break;
                    case 0x0218:
                        if (m.WParam == (IntPtr)4) cancel("suspend");
                        break;
                    case 0x0018:
                        if (m.WParam == IntPtr.Zero) cancel("indicator_lost");
                        break;
                    case 0x0010: case 0x0002: // WM_CLOSE or WM_DESTROY
                        cancel("indicator_lost");
                        break;
                }
                base.WndProc(ref m);
            }
        }

        delegate IntPtr KeyboardProc(int code, IntPtr message, IntPtr data);
        [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
        [StructLayout(LayoutKind.Sequential)] struct MonitorInfo { public int size; public Rect monitor, work; public uint flags; }
        [StructLayout(LayoutKind.Sequential)] struct TrackMouseEventStruct { public int cbSize, dwFlags; public IntPtr hwndTrack; public int dwHoverTime; }
        [StructLayout(LayoutKind.Sequential)] struct BitmapInfo
        {
            public int biSize, biWidth, biHeight;
            public short biPlanes, biBitCount;
            public int biCompression, biSizeImage, biXPelsPerMeter, biYPelsPerMeter, biClrUsed, biClrImportant;
        }
        delegate bool MonitorEnumProc(IntPtr monitor, IntPtr dc, ref Rect clip, IntPtr data);
        [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonitorEnumProc callback, IntPtr data);
        [DllImport("user32.dll", EntryPoint = "GetMonitorInfoW")] static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
        [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int kind, KeyboardProc callback, IntPtr module, uint thread);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
        [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h, int code, IntPtr message, IntPtr data);
        [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr h);
        [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
        [DllImport("user32.dll")] static extern bool GetCursorPos(out Point point);
        [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(Point point, uint flags);
        [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint x, out uint y);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
        [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
        [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int value, int size);
        [DllImport("user32.dll", SetLastError = true)] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
        [DllImport("user32.dll", SetLastError = true)] static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr dest, ref Point xy, ref Size size, IntPtr src, ref Point origin, int key, ref uint blend, uint flags);
        [DllImport("user32.dll", SetLastError = true)] static extern bool SetWindowDisplayAffinity(IntPtr hwnd, uint affinity);
        [DllImport("user32.dll", EntryPoint = "UpdateLayeredWindow", SetLastError = true)] static extern bool UpdateLayeredPixels(IntPtr hwnd, IntPtr dest, IntPtr xy, ref Size size, IntPtr src, ref Point origin, int key, ref uint blend, uint flags);
        // The live system hand. WinForms' own Cursors.Hand is a separate, unthemed bitmap.
        [DllImport("user32.dll", EntryPoint = "LoadCursorW")] static extern IntPtr LoadCursor(IntPtr module, IntPtr id);
        [DllImport("user32.dll")] static extern IntPtr SetCursor(IntPtr cursor);
        [DllImport("user32.dll")] static extern bool GetWindowDisplayAffinity(IntPtr hwnd, out uint affinity);
        [DllImport("user32.dll")] static extern bool TrackMouseEvent(ref TrackMouseEventStruct lpEventTrack);
        [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr hwnd);
        [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hwnd, IntPtr hdc);
        [DllImport("gdi32.dll")] static extern bool BitBlt(IntPtr dst, int dx, int dy, int w, int h, IntPtr src, int sx, int sy, int rop);
        [DllImport("gdi32.dll")] static extern bool GdiFlush();
        [DllImport("gdi32.dll", SetLastError = true)] static extern IntPtr CreateDIBSection(IntPtr hdc, ref BitmapInfo pbmi, uint usage, out IntPtr ppvBits, IntPtr hSection, uint offset);
        [DllImport("gdi32.dll", SetLastError = true)] static extern IntPtr CreateCompatibleDC(IntPtr dc);
        [DllImport("gdi32.dll", SetLastError = true)] static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);
        [DllImport("gdi32.dll", SetLastError = true)] static extern bool DeleteObject(IntPtr obj);
        [DllImport("gdi32.dll", SetLastError = true)] static extern bool DeleteDC(IntPtr dc);
    }
}
