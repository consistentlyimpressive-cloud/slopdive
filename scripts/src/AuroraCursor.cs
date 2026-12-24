using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace Slop
{
    // Obsidian pointers with a glowing aurora edge. Windows draws them itself, so
    // they move with no added lag. They are a system-wide setting: replace them
    // only while a guard outside this process is waiting to put the user's back.
    internal static class AuroraCursors
    {
        internal sealed class Art { internal int Width, Height, HotX, HotY; internal int[] Pixels; }
        delegate float Shape(float x, float y);
        static readonly object Gate = new object();
        static bool replaced, closed;

        // ---- Shapes: signed distance in drawing units, negative inside ----
        static float Capsule(float x, float y, float ax, float ay, float bx, float by, float r)
        {
            float px = x - ax, py = y - ay, dx = bx - ax, dy = by - ay, h = Aurora.Clamp((px * dx + py * dy) / Math.Max(1e-4f, dx * dx + dy * dy), 0, 1);
            px -= dx * h; py -= dy * h;
            return (float)Math.Sqrt(px * px + py * py) - r;
        }

        static float Polygon(float[] p, float x, float y)
        {
            float best = float.MaxValue;
            bool inside = false;
            for (int i = 0, j = p.Length - 2; i < p.Length; j = i, i += 2)
            {
                best = Math.Min(best, Capsule(x, y, p[j], p[j + 1], p[i], p[i + 1], 0));
                if (p[i + 1] > y != p[j + 1] > y && x < (p[j] - p[i]) * (y - p[i + 1]) / (p[j + 1] - p[i + 1]) + p[i]) inside = !inside;
            }
            return inside ? -best : best;
        }

        static float[] ArrowPath()
        {
            // The approved outline: a line then a curve at each softened corner.
            float[] c = { .9f, 1.5f, .55f, .55f, 1.5f, -.2f, 2.4f, .25f, 15f, 6.7f, 16.1f, 7.25f, 15.95f, 8.8f, 14.8f, 9.15f,
                          10.1f, 10.55f, 9.6f, 10.7f, 9.2f, 11.05f, 8.95f, 11.5f, 6.7f, 15.9f, 6.15f, 16.95f, 4.6f, 16.8f, 4.25f, 15.65f };
            var p = new List<float>();
            for (int i = 0; i < c.Length; i += 8)
            for (int n = 0; n <= 10; n++)
            {
                float t = n / 10f, u = 1 - t, a = u * u * u, b = 3 * u * u * t, d = 3 * u * t * t, e = t * t * t;
                p.Add(a * c[i] + b * c[i + 2] + d * c[i + 4] + e * c[i + 6]);
                p.Add(a * c[i + 1] + b * c[i + 3] + d * c[i + 5] + e * c[i + 7]);
            }
            return p.ToArray();
        }

        static float Hand(float x, float y)
        {
            float d = Capsule(x, y, 6, 2.2f, 6, 11, 1.75f);
            d = Math.Min(d, Capsule(x, y, 9.2f, 8.2f, 9.2f, 12, 1.65f));
            d = Math.Min(d, Capsule(x, y, 12.2f, 9, 12.2f, 13, 1.6f));
            d = Math.Min(d, Capsule(x, y, 14.9f, 10.3f, 14.9f, 14, 1.45f));
            d = Math.Min(d, Capsule(x, y, 2.3f, 10.9f, 6.2f, 15.6f, 1.6f));
            float qx = Math.Abs(x - 10.5f) - 3.2f, qy = Math.Abs(y - 14.2f) - 2.3f, mx = Math.Max(0, qx), my = Math.Max(0, qy);
            return Math.Min(d, (float)Math.Sqrt(mx * mx + my * my) + Math.Min(0, Math.Max(qx, qy)) - 2.6f);
        }

        static float Beam(float x, float y)
        {
            x = Math.Abs(x); y = Math.Abs(y);
            return Math.Min(Capsule(x, y, 0, 0, 0, 7.4f, .62f), Capsule(x, y, 0, 7.4f, 2.6f, 8.6f, .62f));
        }

        static readonly float[] Double = { -9, 0, -4.8f, -4, -4.8f, -1.2f, 4.8f, -1.2f, 4.8f, -4, 9, 0, 4.8f, 4, 4.8f, 1.2f, -4.8f, 1.2f, -4.8f, 4 };
        // Slimmer heads, so four of them read as one move cross.
        static readonly float[] Slim = { -10, 0, -6.6f, -3, -6.6f, -.9f, 6.6f, -.9f, 6.6f, -3, 10, 0, 6.6f, 3, 6.6f, .9f, -6.6f, .9f, -6.6f, 3 };
        static Shape Resize(double degrees, float[] path = null)
        {
            float c = (float)Math.Cos(degrees * Math.PI / 180), s = (float)Math.Sin(degrees * Math.PI / 180);
            path = path ?? Double;
            return (x, y) => Polygon(path, x * c + y * s, y * c - x * s) - .35f;
        }

        static Art Draw(Shape shape, RectangleF box, PointF hot, PointF centre, float k, bool slim)
        {
            float line = slim ? 0.95f : 1.40f, glow = slim ? 11f : 15f, pad = glow * .5f;
            float[] halo = Aurora.HaloProfile(glow, slim ? 1.5f : 1.3f, line * 2, 8);
            var art = new Art { HotX = (int)Math.Ceiling((hot.X - box.X + pad) * k), HotY = (int)Math.Ceiling((hot.Y - box.Y + pad) * k),
                                Width = (int)Math.Ceiling((box.Width + 2 * pad) * k) + 1, Height = (int)Math.Ceiling((box.Height + 2 * pad) * k) + 1 };
            art.Pixels = new int[art.Width * art.Height];
            float[][] ring = { Aurora.Mint, Aurora.Aqua, Aurora.Cyan, Aurora.Violet, Aurora.Magenta, Aurora.Cyan, Aurora.Mint };
            float[] stops = { 0, .22f, .42f, .60f, .76f, .90f, 1 };
            for (int py = 0, i = 0; py < art.Height; py++)
            for (int px = 0; px < art.Width; px++, i++)
            {
                float x = (px - art.HotX) / k + hot.X, y = (py - art.HotY) / k + hot.Y, d = shape(x, y), away = Math.Abs(d);
                if (d > pad) continue;
                // Emerald leads at the tip, then cyan and violet follow around the edge.
                float turn = (float)(Math.Atan2(y - centre.Y, x - centre.X) / 6.2831853 + .36);
                turn -= (float)Math.Floor(turn);
                int n = 0;
                while (turn > stops[n + 1]) n++;
                float f = (turn - stops[n]) / (stops[n + 1] - stops[n]);
                float r = Aurora.Mix(ring[n][0], ring[n + 1][0], f), g = Aurora.Mix(ring[n][1], ring[n + 1][1], f), b = Aurora.Mix(ring[n][2], ring[n + 1][2], f);
                float fade = Aurora.Smooth((pad - d) / (pad * .5f)), a = Aurora.Sample(halo, Math.Max(0, d) * 8) * fade;
                float pr = r * a, pg = g * a, pb = b * a;
                Over(ref pr, ref pg, ref pb, ref a, 11, 7, 38, .5f * Aurora.Clamp(.5f + (line + .75f - away) * k, 0, 1));
                Over(ref pr, ref pg, ref pb, ref a, r, g, b, Aurora.Clamp(.5f + (line - away) * k, 0, 1));
                float sheen = Math.Max(0, 1 - ((x - box.X) * 8 + (y - box.Y) * 12) / 208f) * (slim ? 0 : .20f);
                Over(ref pr, ref pg, ref pb, ref a, 3 + 130 * sheen, 3 + 200 * sheen, 7 + 230 * sheen, Aurora.Clamp(.5f - d * k, 0, 1));
                if (a < .004f) continue;
                // Cursors carry straight alpha.
                art.Pixels[i] = ((int)(a * 255 + .5f) << 24) | ((int)Math.Min(255, pr / a + .5f) << 16) | ((int)Math.Min(255, pg / a + .5f) << 8) | (int)Math.Min(255, pb / a + .5f);
            }
            return art;
        }

        static void Over(ref float pr, ref float pg, ref float pb, ref float pa, float r, float g, float b, float a)
        {
            float q = 1 - a;
            pr = pr * q + r * a; pg = pg * q + g * a; pb = pb * q + b * a; pa = pa * q + a;
        }

        // Match normal Windows pointer scale cleanly without double-scaling by CursorBaseSize.
        internal static float Unit(float scale)
        {
            return 1.08f * scale;
        }

        internal static Dictionary<int, Art> Create(float k)
        {
            var origin = new PointF(0, 0);
            float[] arrow = ArrowPath();
            var span = new RectangleF(-9.4f, -9.4f, 18.8f, 18.8f);
            Shape we = Resize(0), ns = Resize(90), across = Resize(0, Slim), up = Resize(90, Slim);
            return new Dictionary<int, Art> {
                { 32512, Draw((x, y) => Polygon(arrow, x, y), new RectangleF(0, 0, 16, 17), origin, new PointF(6, 7.5f), k, false) },
                // "Working in the background" stays distinct: the arrow with a small ring.
                { 32650, Draw((x, y) => Math.Min(Polygon(arrow, x, y), Math.Abs(Capsule(x, y, 18.6f, 14.6f, 18.6f, 14.6f, 2.9f)) - .75f),
                              new RectangleF(0, 0, 22.4f, 18.4f), origin, new PointF(6, 7.5f), k, false) },
                { 32649, Draw(Hand, new RectangleF(.5f, .3f, 16, 19), new PointF(6, .6f), new PointF(9, 10.5f), k, false) },
                { 32513, Draw(Beam, new RectangleF(-3.3f, -9.3f, 6.6f, 18.6f), origin, origin, k, true) },
                { 32515, Draw((x, y) => Math.Min(Capsule(x, y, -8, 0, 8, 0, .62f), Capsule(x, y, 0, -8, 0, 8, .62f)), span, origin, origin, k, true) },
                { 32644, Draw(we, span, origin, origin, k * .92f, true) },
                { 32645, Draw(ns, span, origin, origin, k * .92f, true) },
                { 32642, Draw(Resize(45), span, origin, origin, k * .92f, true) },
                { 32643, Draw(Resize(-45), span, origin, origin, k * .92f, true) },
                { 32646, Draw((x, y) => Math.Min(across(x, y), up(x, y)), RectangleF.Inflate(span, 1, 1), origin, origin, k * 1.05f, true) } };
        }

        internal static IntPtr ToCursor(Art art)
        {
            IntPtr dc, old, bits, bitmap = Overlay.CreateTopDownDib(art.Width, art.Height, out dc, out old, out bits), mask = IntPtr.Zero;
            try
            {
                Marshal.Copy(art.Pixels, 0, bits, art.Pixels.Length);
                int stride = (art.Width + 15) / 16 * 2;
                var and = new byte[stride * art.Height];
                for (int i = 0; i < art.Pixels.Length; i++)
                    if ((art.Pixels[i] >> 24 & 255) < 128) and[i / art.Width * stride + i % art.Width / 8] |= (byte)(128 >> (i % art.Width & 7));
                mask = CreateBitmap(art.Width, art.Height, 1, 1, and);
                var info = new IconInfo { hotX = art.HotX, hotY = art.HotY, mask = mask, color = bitmap };
                return CreateIconIndirect(ref info);
            }
            finally
            {
                if (mask != IntPtr.Zero) DeleteObject(mask);
                Overlay.ReleaseDib(dc, old, bitmap);
            }
        }

        // The user's own scheme, reloaded from their settings.
        internal static bool Reload() { return SystemParametersInfo(0x57 /* SPI_SETCURSORS */, 0, IntPtr.Zero, 0); }

        internal static void Replace(Dictionary<int, Art> arts)
        {
            lock (Gate)
            {
                if (closed) return;
                Reload();
                replaced = true;
                foreach (var item in arts)
                {
                    IntPtr cursor = ToCursor(item.Value);
                    // Windows takes ownership of a cursor it accepts.
                    if (cursor != IntPtr.Zero && !SetSystemCursor(cursor, (uint)item.Key)) DestroyCursor(cursor);
                }
            }
        }

        // Safe from any thread and any number of times. A closed set stays closed.
        internal static void Restore(bool final)
        {
            lock (Gate)
            {
                if (final) closed = true;
                if (replaced && Reload()) replaced = false;
            }
        }
        internal static void Open() { lock (Gate) closed = false; }

        // ---- The guard process ----
        // It outlives Slop by design. A short-lived middle process starts it, so
        // "taskkill /T" on Slop cannot find it as a descendant either.
        internal static int RunGuard(string[] args)
        {
            int pid;
            if (args.Length < 3 || !int.TryParse(args[1], out pid)) return 1;
            if (args.Length == 3) return Launch("--cursor-guard " + pid + " " + args[2] + " detached") ? 0 : 2;
            IntPtr owner = OpenProcess(0x100000 /* SYNCHRONIZE */, false, pid);
            if (owner == IntPtr.Zero) { Reload(); return 2; }
            try
            {
                using (var alive = Mutex.OpenExisting(args[2] + ".alive"))
                using (var ready = EventWaitHandle.OpenExisting(args[2] + ".ready"))
                {
                    if (!alive.WaitOne(0)) return 1;
                    ready.Set();
                    WaitForSingleObject(owner, 0xFFFFFFFF);
                }
                return 0;
            }
            finally
            {
                for (int i = 0; i < 5 && !Reload(); i++) Thread.Sleep(50);
                CloseHandle(owner);
            }
        }

        internal sealed class Guard : IDisposable
        {
            readonly Mutex alive;
            readonly EventWaitHandle ready;
            readonly bool started;
            internal Guard()
            {
                int pid;
                using (var self = Process.GetCurrentProcess()) pid = self.Id;
                string name = @"Local\Slop.Cursor." + pid + "." + Guid.NewGuid().ToString("N");
                alive = new Mutex(false, name + ".alive");
                ready = new EventWaitHandle(false, EventResetMode.ManualReset, name + ".ready");
                started = Launch("--cursor-guard " + pid + " " + name);
            }
            internal bool Ready { get { return started && ready.WaitOne(0); } }
            // The guard holds this mutex for life. Getting it means the guard died.
            internal bool Lost
            {
                get
                {
                    try { if (!alive.WaitOne(0)) return false; }
                    catch (AbandonedMutexException) { }
                    alive.ReleaseMutex();
                    return true;
                }
            }
            public void Dispose() { alive.Dispose(); ready.Dispose(); }
        }

        static bool Launch(string arguments)
        {
            string exe;
            using (var self = Process.GetCurrentProcess()) exe = self.MainModule.FileName;
            var start = new StartupInfo { size = Marshal.SizeOf(typeof(StartupInfo)) };
            ProcessInfo made;
            // Inherit nothing: a guard holding Slop's pipes would delay its host's end-of-file.
            // Leave the job when it allows that (0x01000000), or a closing job takes the guard too.
            foreach (uint flags in new uint[] { 0x09000000, 0x08000000 })
            {
                var line = new System.Text.StringBuilder("\"" + exe + "\" " + arguments);
                if (!CreateProcess(exe, line, IntPtr.Zero, IntPtr.Zero, false, flags, IntPtr.Zero, null, ref start, out made)) continue;
                CloseHandle(made.thread); CloseHandle(made.process);
                return true;
            }
            return false;
        }

        [StructLayout(LayoutKind.Sequential)] struct IconInfo { public int icon, hotX, hotY; public IntPtr mask, color; }
        [StructLayout(LayoutKind.Sequential)]
        struct StartupInfo
        {
            public int size; public IntPtr reserved, desktop, title;
            public int x, y, width, height, columns, rows, fill, flags; public short show, reserved2; public IntPtr reserved3, input, output, error;
        }
        [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr process, thread; public int pid, tid; }
        [DllImport("user32.dll", SetLastError = true)] static extern IntPtr CreateIconIndirect(ref IconInfo info);
        [DllImport("user32.dll", SetLastError = true)] static extern bool SetSystemCursor(IntPtr cursor, uint id);
        [DllImport("user32.dll")] static extern bool DestroyCursor(IntPtr cursor);
        [DllImport("user32.dll", EntryPoint = "SystemParametersInfoW", SetLastError = true)] static extern bool SystemParametersInfo(uint action, uint value, IntPtr data, uint flags);
        [DllImport("gdi32.dll")] static extern IntPtr CreateBitmap(int w, int h, uint planes, uint depth, byte[] bits);
        [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
        [DllImport("kernel32.dll", EntryPoint = "CreateProcessW", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool CreateProcess(string app, System.Text.StringBuilder line, IntPtr process, IntPtr thread, bool inherit, uint flags,
                                         IntPtr environment, string folder, ref StartupInfo start, out ProcessInfo made);
        [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
        [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    }

    // The light that follows the pointer: a breathing haze, a small curtain over
    // its path and a corona on each click. One click-through window on its own
    // thread. It is decoration only: no failure here may ever end a session.
    internal sealed class AuroraTrail : IDisposable
    {
        struct Trace { internal float X, Y; internal double Born; }
        struct Spark { internal float X, Y, VX, VY, R; internal double Age, Life; internal int Kind; }
        struct Burst { internal float X, Y; internal double Born, Seed, Ends; internal bool Leaving; }
        const double TraceLife = .95, BurstLife = 1.0, BurstExit = .12;
        const int MaxW = 1920, MaxH = 1088, MaxArea = 1300000;
        // Rapid strokes lay a very long path within one lifetime. Cutting its tail
        // off would flicker, so past this many rays all of it dissolves sooner.
        const int MaxTraces = 1600, MaxRays = 3600, MaxSparks = 240;

        readonly List<Trace> traces = new List<Trace>(400);
        readonly List<Spark> sparks = new List<Spark>(128);
        readonly List<Burst> bursts = new List<Burst>(4);
        readonly LightCanvas canvas = new LightCanvas();
        readonly Random random = new Random();
        readonly float css, unit;
        float x, y, travelled, presence;
        double life = TraceLife;
        bool has;
        internal Rectangle Box { get; private set; }
        internal LightCanvas Canvas { get { return canvas; } }
        internal bool Lively { get { return traces.Count > 1 || sparks.Count > 0 || bursts.Count > 0; } }

        internal AuroraTrail(float css, float unit) { this.css = css; this.unit = unit; }

        float Between(double a, double b) { return (float)(a + random.NextDouble() * (b - a)); }

        internal void Move(float px, float py, double t)
        {
            if (!has) { has = true; x = px; y = py; traces.Add(new Trace { X = x, Y = y, Born = t }); return; }
            float dx = px - x, dy = py - y, l = (float)Math.Sqrt(dx * dx + dy * dy);
            if (l < .35f) return;
            // Slop places the pointer in one step. Lay the curtain along the way as
            // if it had been swept, so it dissolves from the start towards the target.
            int n = Math.Max(1, (int)Math.Ceiling(l / (14 * css)));
            double sweep = n < 5 ? 0 : Math.Min(.42, l / (3200 * css));
            for (int i = 1; i <= n; i++)
            {
                float u = i / (float)n, qx = x + dx * u, qy = y + dy * u;
                traces.Add(new Trace { X = qx, Y = qy, Born = t - sweep * (1 - u) });
                travelled += l / n;
                if (travelled < (n < 5 ? 16 : 44) * css) continue;
                travelled = 0;
                if (sparks.Count < 90)
                    sparks.Add(new Spark { X = qx + 3 * css, Y = qy + 6 * css, VX = Between(-14, 14) * css, VY = Between(-23, 5) * css,
                                           Life = Between(.9, 1.8), Kind = random.Next(4), R = Between(2, 3.6) * css });
            }
            x = px; y = py;
            if (traces.Count > MaxTraces) traces.RemoveRange(0, traces.Count - MaxTraces);
        }

        internal void Click(float px, float py, double t)
        {
            // Four coronas at a time. During rapid strokes an older one leaves
            // through a short fade, since cutting it off would flicker.
            int staying = 0, oldest = -1;
            for (int i = bursts.Count - 1; i >= 0; i--)
                if (!bursts[i].Leaving) { staying++; oldest = i; }
            if (staying >= 4)
            {
                Burst old = bursts[oldest];
                old.Leaving = true;
                old.Ends = Math.Min(old.Ends, t + BurstExit);
                bursts[oldest] = old;
            }
            if (bursts.Count >= 12) bursts.RemoveAt(0);
            bursts.Add(new Burst { X = px, Y = py, Born = t, Seed = random.NextDouble() * 99, Ends = t + BurstLife });
            for (int i = 0; i < 14 && sparks.Count < MaxSparks; i++)
            {
                double a = i / 14.0 * Math.PI * 2 + Between(-.2, .2);
                float v = Between(18, 48) * css;
                sparks.Add(new Spark { X = px, Y = py, VX = (float)Math.Cos(a) * v, VY = (float)Math.Sin(a) * v - 10 * css,
                                       Life = Between(.8, 1.5), Kind = random.Next(4), R = Between(2.2, 4) * css });
            }
        }

        internal void Forget() { traces.Clear(); has = false; }

        // Draws the light and leaves its screen rectangle in Box. Shown is false
        // while an application hides the pointer.
        internal void Render(double t, float dt, bool shown)
        {
            presence = Aurora.Clamp(presence + (shown ? dt : -dt) * 4, 0, 1);
            int expired = 0;
            while (expired + 1 < traces.Count && t - traces[expired].Born > TraceLife) expired++;
            if (expired != 0) traces.RemoveRange(0, expired);
            for (int i = bursts.Count - 1; i >= 0; i--)
                if (t >= bursts[i].Ends) bursts.RemoveAt(i);
            float slow = (float)Math.Exp(-dt * 1.8);
            for (int i = sparks.Count - 1; i >= 0; i--)
            {
                Spark q = sparks[i];
                q.Age += dt; q.VX *= slow; q.VY *= slow; q.X += q.VX * dt; q.Y += q.VY * dt;
                sparks[i] = q;
                if (q.Age >= q.Life) sparks.RemoveAt(i);
            }

            float path = 0;
            for (int i = 1; i < traces.Count; i++)
            {
                float dx = traces[i].X - traces[i - 1].X, dy = traces[i].Y - traces[i - 1].Y;
                path += (float)Math.Sqrt(dx * dx + dy * dy);
            }
            double aim = TraceLife * Aurora.Clamp(MaxRays * 1.4f * css / Math.Max(1, path), .3f, 1);
            // Slow enough on the way back that no fading ray brightens again.
            life += (aim - life) * (1 - Math.Exp(-dt * (aim < life ? 9 : 1.5)));
            if (Math.Abs(aim - life) < .002) life = aim;

            float hx = x + 6.5f * unit, hy = y + 8 * unit, hr = 25 * unit;
            float left = hx - hr, top = hy - hr, right = hx + hr, bottom = hy + hr;
            foreach (Burst b in bursts) Grow(b.X, b.Y, 68 * css, 68 * css, ref left, ref top, ref right, ref bottom);
            int first = traces.Count;
            while (first > 0)
            {
                Trace q = traces[first - 1];
                // Nothing of a segment shows once both of its ends have dissolved.
                if (life < TraceLife && t - q.Born >= life && (first == traces.Count || t - traces[first].Born >= life)) { first--; continue; }
                float l = left, r = right, u = top, d = bottom;
                Grow(q.X, q.Y, 10 * css, 0, ref l, ref u, ref r, ref d);
                u = Math.Min(u, q.Y - 56 * css); d = Math.Max(d, q.Y + 14 * css);
                // A very long sweep loses its oldest, faintest end first.
                if (r - l > MaxW - 64 || d - u > MaxH - 64 || (r - l + 64) * (d - u + 64) > MaxArea) break;
                left = l; right = r; top = u; bottom = d;
                first--;
            }
            foreach (Spark q in sparks)
                if (q.X > left - 40 * css && q.X < right + 40 * css && q.Y > top - 40 * css && q.Y < bottom + 40 * css && right - left < MaxW - 200 && bottom - top < MaxH - 200)
                    Grow(q.X, q.Y, q.R * 1.5f, q.R * 1.5f, ref left, ref top, ref right, ref bottom);
            // Stepped sizes keep the compositor from reallocating the surface every frame.
            int bx = (int)Math.Floor(left), by = (int)Math.Floor(top);
            Box = new Rectangle(bx, by, Math.Min(MaxW, ((int)Math.Ceiling(right) - bx + 63) & ~63), Math.Min(MaxH, ((int)Math.Ceiling(bottom) - by + 63) & ~63));
            canvas.Reset(Box.Width, Box.Height);

            if (presence > 0) canvas.Haze(hx - bx, hy - by, hr, presence * (.17f + .035f * (float)Math.Sin(t * 2.2)), (float)(t * .11 % 1));
            for (int i = traces.Count - 1; i > first; i--)
            {
                Trace p = traces[i], q = traces[i - 1];
                float dx = q.X - p.X, dy = q.Y - p.Y, l = (float)Math.Sqrt(dx * dx + dy * dy);
                int n = Math.Max(1, (int)Math.Ceiling(l / (1.4f * css)));
                float share = (.40f + .60f * Math.Abs(dx) / Math.Max(.01f, l)) * 1.05f * Math.Min(1, l / (1.4f * css));
                for (int j = 0; j < n; j++)
                {
                    float u = j / (float)n, a = (float)((t - p.Born - (q.Born - p.Born) * u) / life);
                    if (a >= 1) break;
                    if (a < 0) a = 0;
                    float sx = p.X + dx * u, sy = p.Y + dy * u, cx = sx / css, cy = sy / css;
                    float z = Aurora.Noise(cx * .10, 997, t * 1.3 + cy * .03, 61), z2 = Aurora.Noise(cx * .035, 997, t * .8, 62);
                    float h = (14 + 40 * z * (.4f + z2)) * Aurora.Smooth(a * 7 + .12f) * (1 - a * .35f);
                    float foot = sy + (5 + 3 * (float)Math.Sin(cx * .07 + t * 3) + a * 3) * css;
                    canvas.Ray(sx - css - bx, foot - by, 8 * css, h * css, (1 - a) * (float)Math.Sqrt(1 - a) * (.14f + .34f * z) * share);
                }
            }
            foreach (Spark q in sparks)
            {
                float f = 1 - (float)(q.Age / q.Life);
                canvas.Dot(Aurora.Motes[q.Kind], q.X - bx, q.Y - by, q.R * (1 + .4f * (1 - f)), f);
            }
            foreach (Burst b in bursts)
            {
                float m = (float)((t - b.Born) / BurstLife);
                if (m >= 0) canvas.Corona(b.X - bx, b.Y - by, css, m, b.Seed, b.Leaving ? (float)((b.Ends - t) / BurstExit) : 1f);
            }
        }

        // The columns of each bitmap row that still hold light from an earlier frame.
        readonly int[] heldFrom = new int[MaxH], heldTo = new int[MaxH];

        // Brings the bitmap, MaxW wide and MaxH high, up to date with the canvas.
        // Copies only what is lit now or was lit before.
        internal void Paint(IntPtr bits, int[] row)
        {
            for (int j = 0; j < Box.Height; j++)
            {
                int from, to;
                bool lit = canvas.Lit(j, out from, out to);
                int left = lit ? from : MaxW, right = lit ? to : 0;
                if (heldFrom[j] < heldTo[j]) { left = Math.Min(left, heldFrom[j]); right = Math.Max(right, heldTo[j]); }
                heldFrom[j] = lit ? from : 0; heldTo[j] = lit ? to : 0;
                if (left >= right) continue;
                Array.Clear(row, left, right - left);
                if (lit) canvas.Resolve(j, row, 0, from, to);
                Marshal.Copy(row, left, IntPtr.Add(bits, (j * MaxW + left) * 4), right - left);
            }
        }

        static void Grow(float x, float y, float rx, float ry, ref float left, ref float top, ref float right, ref float bottom)
        {
            left = Math.Min(left, x - rx); right = Math.Max(right, x + rx); top = Math.Min(top, y - ry); bottom = Math.Max(bottom, y + ry);
        }

        // ---- Live window ----
        sealed class Glass : NativeWindow
        {
            internal Glass()
            {
                // LAYERED | TRANSPARENT | NOACTIVATE | TOOLWINDOW | TOPMOST
                CreateHandle(new CreateParams { Style = unchecked((int)0x80000000), ExStyle = 0x080800A8, X = 0, Y = 0, Width = 1, Height = 1 });
            }
            protected override void WndProc(ref Message m)
            {
                if (m.Msg == 0x84) { m.Result = (IntPtr)(-1); return; } // never a hit target
                if (m.Msg == 0x21) { m.Result = (IntPtr)3; return; }    // never activated
                base.WndProc(ref m);
            }
        }

        static AuroraTrail live;
        readonly ManualResetEvent quit = new ManualResetEvent(false);
        readonly ManualResetEvent opened = new ManualResetEvent(false);
        readonly AutoResetEvent pressed = new AutoResetEvent(false);
        readonly List<PointF> clicks = new List<PointF>(8);
        bool suppress, paused;
        long lastClick;
        Thread thread;
        internal bool Hidden { get; private set; } // from capture

        // The trail thread owns the window. Wake it even when idle and wait
        // for SW_HIDE before Reflex fences the next desktop composition.
        internal void SuppressTrail(bool value)
        {
            lock (clicks)
            {
                suppress = value;
                pressed.Set();
                if (!value) return;
                long until = Session.UiTime + 1000;
                while (!paused && thread != null && thread.IsAlive)
                {
                    Session.Check();
                    if (Session.UiTime >= until) throw new TimeoutException("Pointer trail did not pause.");
                    Monitor.Wait(clicks, 25);
                }
            }
        }

        // Called right after Slop's own button press reaches Windows.
        internal static void NoteClick()
        {
            AuroraTrail trail = Volatile.Read(ref live);
            CursorInfo info;
            if (trail == null || !Pointer(out info)) return;
            lock (trail.clicks)
            {
                if (trail.suppress) return;
                if (trail.clicks.Count < 8) trail.clicks.Add(new PointF(info.x, info.y));
            }
            Interlocked.Exchange(ref trail.lastClick, Environment.TickCount);
            // Answer the press now, even from the slow idle poll.
            trail.pressed.Set();
        }

        // Returns whether captures leave this window out.
        internal bool Start(bool hide)
        {
            Hidden = hide;
            AuroraCursors.Open();
            thread = new Thread(Loop) { IsBackground = true, Name = "Slop pointer aurora" };
            thread.Start();
            opened.WaitOne(1500);
            return Hidden;
        }

        static bool Pointer(out CursorInfo info)
        {
            info = new CursorInfo { size = Marshal.SizeOf(typeof(CursorInfo)) };
            return GetCursorInfo(ref info);
        }

        void Loop()
        {
            Glass glass = null;
            AuroraCursors.Guard guard = null;
            IntPtr dc = IntPtr.Zero, old = IntPtr.Zero, bits = IntPtr.Zero, bitmap = IntPtr.Zero;
            try
            {
                glass = new Glass();
                ShowWindow(glass.Handle, 8);
                if (Hidden) Hidden = Overlay.HideFromCapture(glass.Handle);
                opened.Set();
                bitmap = Overlay.CreateTopDownDib(MaxW, MaxH, out dc, out old, out bits);
                var row = new int[MaxW];
                Dictionary<int, AuroraCursors.Art> arts = AuroraCursors.Create(unit);
                guard = new AuroraCursors.Guard();
                bool dressed = false, held = false, presented = false, reshow = false;
                var clock = Stopwatch.StartNew();
                double before = 0, raised = -9, still = 0, due = 0, cost = 0;
                var presses = new List<PointF>(8);
                var signals = new WaitHandle[] { quit, pressed };
                Volatile.Write(ref live, this);
                int wait = 1;
                while (WaitHandle.WaitAny(signals, wait) != 0)
                {
                    double t = clock.Elapsed.TotalSeconds;
                    PumpMessage msg;
                    while (PeekMessage(out msg, IntPtr.Zero, 0, 0, 1)) DispatchMessage(ref msg);
                    if (guard != null && !dressed && guard.Ready) { AuroraCursors.Replace(arts); dressed = true; }
                    if (t - raised > 1)
                    {
                        raised = t;
                        SetWindowPos(glass.Handle, (IntPtr)(-1), 0, 0, 0, 0, 0x13);
                        // Never leave the pointers changed without a guard behind them.
                        if (dressed && guard != null && guard.Lost) { AuroraCursors.Restore(false); guard.Dispose(); guard = null; }
                    }
                    CursorInfo at;
                    bool shown = Pointer(out at) && (at.flags & 1) != 0;
                    bool moved = shown && (!has || at.x != x || at.y != y);
                    presses.Clear();
                    lock (clicks)
                    {
                        if (suppress)
                        {
                            if (!paused)
                            {
                                ShowWindow(glass.Handle, 0);
                                Forget();
                                sparks.Clear();
                                bursts.Clear();
                                clicks.Clear();
                                travelled = presence = 0;
                                presented = false;
                                reshow = paused = true;
                                Monitor.PulseAll(clicks);
                            }
                            wait = 33;
                            continue;
                        }
                        paused = false;
                        presses.AddRange(clicks);
                        clicks.Clear();
                    }
                    if (!shown) Forget();
                    else
                    {
                        if (moved) still = t;
                        // A quick stroke has already left its first point behind.
                        foreach (PointF c in presses) Move(c.X, c.Y, t);
                        Move(at.x, at.y, t);
                    }
                    foreach (PointF c in presses) Click(c.X, c.Y, t);
                    bool down = (GetAsyncKeyState(1) & 0x8000) != 0;
                    if (down && !held && shown && unchecked(Environment.TickCount - (int)Interlocked.Read(ref lastClick)) > 200) Click(at.x, at.y, t);
                    held = down;
                    // Follow the pointer twice per frame, so short strokes keep
                    // their corners, but draw at the display's pace.
                    double left = due - t;
                    if (left > .002) { wait = Math.Max(1, (int)(Math.Min(left, .008) * 1000)); continue; }
                    float dt = (float)Math.Min(.1, t - before);
                    before = t;
                    // Keep polling and checking the guard, but retain the last
                    // stationary glow in the window. Render the final fade frame
                    // (including a fully hidden pointer) before going idle.
                    if (presented && !moved && !Lively && presence == (shown ? 1f : 0f))
                    {
                        wait = 33;
                        continue;
                    }
                    Render(t, dt, shown);
                    Paint(bits, row);
                    Point dest = Box.Location, origin = Point.Empty;
                    Size size = Box.Size;
                    uint blend = 0x01FF0000;
                    presented = UpdateLayeredWindow(glass.Handle, IntPtr.Zero, ref dest, ref size, dc, ref origin, 0, ref blend, 2);
                    // Never flash the pre-Reflex path or replay its click bursts.
                    if (reshow && presented) { ShowWindow(glass.Handle, 8); reshow = false; }
                    // 60 fps while moving, 30 for visibility fades and idle polling.
                    // On a machine that cannot keep up, never use over a third of a core.
                    double period = Lively || t - still < .2 ? .0166 : .0333, spent = clock.Elapsed.TotalSeconds - t;
                    cost += (spent - cost) * .2;
                    due = t + Math.Max(period, cost * 3);
                    wait = Math.Max(1, (int)(Math.Min(due - t - spent, .008) * 1000));
                }
            }
            catch (Exception) { } // decoration: the Stop controls and Esc do not depend on it
            finally
            {
                Volatile.Write(ref live, null);
                AuroraCursors.Restore(true);
                if (glass != null && glass.Handle != IntPtr.Zero) glass.DestroyHandle();
                if (dc != IntPtr.Zero) Overlay.ReleaseDib(dc, old, bitmap);
                if (guard != null) guard.Dispose();
                opened.Set();
            }
        }

        public void Dispose()
        {
            quit.Set();
            // Give the user's pointers back first, even if the thread is slow to leave.
            AuroraCursors.Restore(true);
            if (thread != null && thread.IsAlive) thread.Join(400);
        }

        [StructLayout(LayoutKind.Sequential)] struct CursorInfo { public int size, flags; public IntPtr cursor; public int x, y; }
        [StructLayout(LayoutKind.Sequential)] struct PumpMessage { public IntPtr window; public uint message; public UIntPtr w; public IntPtr l; public uint time; public int x, y; public uint reserved; }
        [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CursorInfo info);
        [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int command);
        [DllImport("user32.dll", EntryPoint = "PeekMessageW")] static extern bool PeekMessage(out PumpMessage msg, IntPtr hwnd, uint min, uint max, uint remove);
        [DllImport("user32.dll", EntryPoint = "DispatchMessageW")] static extern IntPtr DispatchMessage(ref PumpMessage msg);
        [DllImport("user32.dll", SetLastError = true)] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
        [DllImport("user32.dll", SetLastError = true)] static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr dest, ref Point xy, ref Size size, IntPtr src, ref Point origin, int key, ref uint blend, uint flags);
    }
}
