using System;
using System.Collections.Generic;
using System.Drawing;

namespace Slop
{
    // Shared colour, noise and falloff tables for the Boreal Veil look. Lanes are
    // premultiplied A,R,G,B in 16 bits each, so light can be summed in one add.
    internal static class Aurora
    {
        internal static readonly float[] Mint = { 3, 226, 163 }, Aqua = { 4, 236, 203 }, Cyan = { 13, 185, 203 },
                                         Violet = { 162, 84, 195 }, Magenta = { 206, 113, 228 };
        const ulong Fine = 0x0FFF0FFF0FFF0FFFUL, Bytes = 0x00FF00FF00FF00FFUL;
        internal static readonly float[] Hash = BuildHash();
        static readonly float[] ExpTable = BuildExp();
        static readonly float[] PalR = new float[256], PalG = new float[256], PalB = new float[256];
        internal static readonly ulong[] Bayer = BuildBayer();
        // Vertical profile of one curtain ray, hem to tip.
        internal static readonly ulong[] Ray = Gradient(256,
            new[] { 0f, .07f, .17f, .42f, .75f, 1f }, new[] { 0f, .95f, .92f, .62f, .34f, 0f },
            Mint, new float[] { 150, 255, 222 }, Mint, Cyan, Violet, Violet);
        internal static readonly ulong[][] Motes = {
            Mote(Mint, new float[] { 4, 165, 127 }), Mote(Cyan, new float[] { 10, 134, 180 }),
            Mote(Violet, new float[] { 122, 47, 176 }), Mote(Magenta, new float[] { 160, 60, 196 }) };

        static Aurora()
        {
            float[][] keys = { Mint, Aqua, Cyan, Violet, Magenta, Violet, Cyan, Aqua };
            int n = keys.Length;
            for (int i = 0; i < 256; i++)
            {
                float s = i / 256f * n;
                int j = (int)s;
                float f = s - j;
                var c = new float[3];
                for (int q = 0; q < 3; q++)
                {
                    float a = keys[(j + n - 1) % n][q], b = keys[j][q], d = keys[(j + 1) % n][q], e = keys[(j + 2) % n][q];
                    c[q] = Clamp(.5f * (2 * b + (d - a) * f + (2 * a - 5 * b + 4 * d - e) * f * f + (3 * b - a - 3 * d + e) * f * f * f), 0, 255);
                }
                PalR[i] = c[0]; PalG[i] = c[1]; PalB[i] = c[2];
            }
        }

        static float[] BuildHash()
        {
            var h = new float[65536];
            long s = 1337;
            for (int i = 0; i < h.Length; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; h[i] = ((s >> 8) & 0xffff) / 65535f; }
            return h;
        }

        static float[] BuildExp()
        {
            var e = new float[4097];
            for (int i = 0; i < 4096; i++) e[i] = (float)Math.Exp(-i / 512.0);
            return e;
        }

        static ulong[] BuildBayer()
        {
            int[] m = { 0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5 };
            var b = new ulong[16];
            for (int i = 0; i < 16; i++) b[i] = (ulong)(m[i] * 16 + 8) * 0x0001000100010001UL;
            return b;
        }

        static ulong[] Gradient(int n, float[] stops, float[] alpha, params float[][] colors)
        {
            var lut = new ulong[n + 1];
            for (int i = 0; i <= n; i++)
            {
                float u = i / (float)n;
                int k = 0;
                while (k < stops.Length - 2 && u > stops[k + 1]) k++;
                float f = Clamp((u - stops[k]) / (stops[k + 1] - stops[k]), 0, 1), a = Mix(alpha[k], alpha[k + 1], f);
                lut[i] = Lanes(a * 255, Mix(colors[k][0], colors[k + 1][0], f) * a, Mix(colors[k][1], colors[k + 1][1], f) * a,
                               Mix(colors[k][2], colors[k + 1][2], f) * a);
            }
            return lut;
        }

        // Indexed by squared distance so drawing a mote never needs a root.
        static ulong[] Mote(float[] c, float[] deep)
        {
            var hot = new[] { Mix(c[0], 255, .45f), Mix(c[1], 255, .45f), Mix(c[2], 255, .45f) };
            ulong[] line = Gradient(512, new[] { 0f, .14f, .26f, .46f, 1f }, new[] { 1f, 1f, .85f, .34f, 0f }, hot, c, c, deep, deep);
            var lut = new ulong[513];
            for (int i = 0; i <= 512; i++) lut[i] = line[(int)(Math.Sqrt(i / 512.0) * 512)];
            return lut;
        }

        internal static float Clamp(float v, float a, float b) { return v < a ? a : v > b ? b : v; }
        internal static float Mix(float a, float b, float t) { return a + (b - a) * t; }
        internal static float Smooth(float v)
        {
            if (v <= 0f) return 0f;
            if (v >= 1f) return 1f;
            return v * v * (3f - 2f * v);
        }
        // exp(-v) for v >= 0.
        internal static float Fall(float v) { return v >= 8f ? 0f : ExpTable[(int)(v * 512f)]; }

        internal static void Palette(float u, out float r, out float g, out float b)
        {
            float s = (u - (float)Math.Floor(u)) * 256f;
            int i = (int)s & 255, j = (i + 1) & 255;
            float f = s - (int)s;
            r = Mix(PalR[i], PalR[j], f); g = Mix(PalG[i], PalG[j], f); b = Mix(PalB[i], PalB[j], f);
        }

        // Smooth value noise, periodic in x.
        internal static float Noise(double x, int per, double y, int seed)
        {
            double bx = Math.Floor(x), by = Math.Floor(y);
            float fx = Smooth((float)(x - bx)), fy = Smooth((float)(y - by));
            int a = (int)(((long)bx % per + per) % per), b = a + 1 == per ? 0 : a + 1, iy = (int)by;
            int p = ((iy * 157 + seed * 911) & 255) << 8, q = (((iy + 1) * 157 + seed * 911) & 255) << 8;
            return Mix(Mix(Hash[(p + a * 7) & 65535], Hash[(p + b * 7) & 65535], fx),
                       Mix(Hash[(q + a * 7) & 65535], Hash[(q + b * 7) & 65535], fx), fy);
        }

        [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.AggressiveInlining)]
        internal static ulong Lanes(float a, float r, float g, float b)
        {
            return ((ulong)(uint)(int)(a + .5f) << 48) | ((ulong)(uint)(int)(r + .5f) << 32) | ((ulong)(uint)(int)(g + .5f) << 16) | (ulong)(uint)(int)(b + .5f);
        }

        // Byte lanes times an opacity of 0 to 256, in sixteenths of a level.
        internal static ulong Scale(ulong bytes, int opacity) { return ((bytes * (ulong)opacity) >> 4) & Fine; }

        // Lanes of 16 bits (256 per level), dithered and packed to a premultiplied ARGB pixel.
        [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.AggressiveInlining)]
        internal static int Pack(ulong wide, ulong dither)
        {
            ulong v = ((wide + dither) >> 8) & Bytes;
            v = (v | (v >> 8)) & 0x0000FFFF0000FFFFUL;
            return unchecked((int)(uint)(v | (v >> 16)));
        }

        internal static int AddLight(int under, ulong fine)
        {
            int a = ((under >> 24) & 255) + (int)((fine >> 52) & 255), r = ((under >> 16) & 255) + (int)((fine >> 36) & 255);
            int g = ((under >> 8) & 255) + (int)((fine >> 20) & 255), b = (under & 255) + (int)((fine >> 4) & 255);
            return ((a > 255 ? 255 : a) << 24) | ((r > 255 ? 255 : r) << 16) | ((g > 255 ? 255 : g) << 8) | (b > 255 ? 255 : b);
        }

        // Many thin strokes that sum to a soft falloff without a visible ring:
        // the opacity left at a given distance from the outline.
        internal static float[] HaloProfile(float width, float strength, float core, float perUnit)
        {
            var lut = new float[(int)Math.Ceiling(width * .5f * perUnit) + 2];
            for (int i = 0; i < lut.Length; i++)
            {
                float d = i / perUnit, clear = 1f;
                for (int n = 0; n < 72; n++)
                {
                    float u = n / 71f, half = .5f * (core + (width - core) * (float)Math.Pow(1 - u, 1.25));
                    if (half >= d) clear *= (float)Math.Pow(1 - Math.Min(.95f, strength * (.018f + .085f * u * u * u)), .25);
                }
                lut[i] = 1 - clear;
            }
            return lut;
        }

        internal static float Sample(float[] lut, float at)
        {
            if (at <= 0) return lut[0];
            int i = (int)at;
            return i >= lut.Length - 1 ? 0f : Mix(lut[i], lut[i + 1], at - i);
        }
    }

    // One row of periodic noise with its time axis already resolved.
    internal sealed class NoiseRow
    {
        readonly float[] v;
        readonly int per, seed;
        float shift;
        internal NoiseRow(int period, int seed) { per = Math.Max(1, period); this.seed = seed; v = new float[per + 1]; }
        internal void Set(double offset, double y)
        {
            shift = (float)(offset - Math.Floor(offset / per) * per);
            double by = Math.Floor(y);
            float fy = Aurora.Smooth((float)(y - by));
            int iy = (int)by, p = ((iy * 157 + seed * 911) & 255) << 8, q = (((iy + 1) * 157 + seed * 911) & 255) << 8;
            for (int i = 0; i < per; i++) v[i] = Aurora.Mix(Aurora.Hash[(p + i * 7) & 65535], Aurora.Hash[(q + i * 7) & 65535], fy);
            v[per] = v[0];
        }
        // u is the fraction of the perimeter, slightly outside 0..1 at most.
        internal float At(float u)
        {
            float x = u * per + shift + per;
            int i = (int)x;
            float f = x - i;
            f = f * f * (3f - 2f * f);
            while (i >= per) i -= per;
            return v[i] + (v[i + 1] - v[i]) * f;
        }
    }

    // Additive light for the pointer effects and the inside of the pill.
    internal sealed class LightCanvas
    {
        internal ulong[] Light = new ulong[0];
        internal int Width, Height;
        const ulong Full = 60000UL << 48; // leave headroom so no lane can carry
        readonly float[] coronaV = new float[65];
        struct CoronaSample { internal float Distance, Blend, Accent; internal int Ray; }
        CoronaSample[] corona;
        int coronaRadius;
        float coronaX, coronaY;
        // The lit columns of each row. A sweep covers a large box but lights only
        // a small part of it, so clearing and resolving skip everything else.
        int[] first = new int[0], end = new int[0];
        int[] columns = new int[32];

        internal void Reset(int w, int h)
        {
            // A growing pointer sweep should not allocate a new large object for
            // every small increase in width or height.
            if (Light.Length < w * h) Light = new ulong[Math.Max(w * h, Light.Length + Light.Length / 2)];
            else
                for (int y = 0; y < Height; y++)
                    if (first[y] < end[y]) Array.Clear(Light, y * Width + first[y], end[y] - first[y]);
            if (first.Length < h) { first = new int[h]; end = new int[h]; }
            for (int y = 0; y < h; y++) { first[y] = int.MaxValue; end[y] = 0; }
            Width = w; Height = h;
        }

        void Mark(int y0, int y1, int x0, int x1)
        {
            for (int y = y0; y <= y1; y++)
            {
                if (x0 < first[y]) first[y] = x0;
                if (x1 >= end[y]) end[y] = x1 + 1;
            }
        }

        // False when nothing in this row is lit. The end is exclusive.
        internal bool Lit(int row, out int from, out int to) { from = first[row]; to = end[row]; return from < to; }

        // One soft vertical ray standing on the point (x, foot).
        internal void Ray(float x, float foot, float w, float h, float alpha)
        {
            if (alpha <= .004f || h < 1f) return;
            int x0 = Math.Max(0, (int)(x - .5f)), x1 = Math.Min(Width - 1, (int)(x + w + .5f));
            int y0 = Math.Max(0, (int)(foot - h)), y1 = Math.Min(Height - 1, (int)foot);
            if (x0 > x1 || y0 > y1) return;
            float scale = Math.Min(1f, alpha) * 256f, step = 256f / h;
            int from = int.MaxValue, to = -1;
            if (columns.Length < x1 - x0 + 1) columns = new int[x1 - x0 + 1];
            int[] opacity = columns;
            for (int px = x0; px <= x1; px++)
            {
                float u = (px + .5f - x) / w;
                u = u > .5f ? 1f - u : u;
                float m = u <= 0f ? 0f : u < .2f ? u * 1.5f : .3f + (u - .2f) * 2.3333f;
                if ((opacity[px - x0] = (int)(scale * m)) == 0) continue;
                if (to < 0) from = px;
                to = px;
            }
            if (to < 0) return;
            Mark(y0, y1, from, to);
            // Along the rows, since a whole ray is far wider in memory than any cache line.
            ulong[] light = Light, ray = Aurora.Ray;
            float v = (foot - y0 - .5f) * step;
            for (int py = y0; py <= y1; py++, v -= step)
            {
                if (v <= 0f || v >= 256f) continue;
                ulong level = ray[(int)v];
                for (int i = py * Width + from, c = from - x0, stop = i + to - from; i <= stop; i++, c++)
                    if (light[i] <= Full) light[i] += Aurora.Scale(level, opacity[c]);
            }
        }

        internal void Dot(ulong[] mote, float x, float y, float r, float alpha)
        {
            int opacity = (int)(Aurora.Clamp(alpha, 0, 1) * 256f);
            if (opacity < 3) return;
            int x0 = Math.Max(0, (int)(x - r)), x1 = Math.Min(Width - 1, (int)(x + r));
            int y0 = Math.Max(0, (int)(y - r)), y1 = Math.Min(Height - 1, (int)(y + r));
            float k = 512f / (r * r);
            Mark(y0, y1, x0, x1);
            for (int py = y0; py <= y1; py++)
            for (int px = x0; px <= x1; px++)
            {
                float dx = px + .5f - x, dy = py + .5f - y, q = (dx * dx + dy * dy) * k;
                int i = py * Width + px;
                if (q < 512f && Light[i] <= Full) Light[i] += Aurora.Scale(mote[(int)q], opacity);
            }
        }

        // Breathing haze behind the pointer: mint through cyan to violet around it.
        internal void Haze(float x, float y, float r, float alpha, float turn)
        {
            int x0 = Math.Max(0, (int)(x - r)), x1 = Math.Min(Width - 1, (int)(x + r));
            int y0 = Math.Max(0, (int)(y - r)), y1 = Math.Min(Height - 1, (int)(y + r));
            float inv = 1f / (r * r);
            Mark(y0, y1, x0, x1);
            for (int py = y0; py <= y1; py++)
            for (int px = x0; px <= x1; px++)
            {
                float dx = px + .5f - x, dy = py + .5f - y, q = 1f - (dx * dx + dy * dy) * inv;
                if (q <= 0f) continue;
                float a = q * q * q * alpha * 16f, cr, cg, cb;
                Aurora.Palette((float)Math.Atan2(dy, dx) * .15915494f + turn, out cr, out cg, out cb);
                Light[py * Width + px] += Aurora.Lanes(a * 255f, cr * a, cg * a, cb * a);
            }
        }

        // The rays animate, but their angles relative to the click never
        // change. Reuse the same polar grid for all integer pointer positions.
        void PrepareCorona(int radius, float x, float y)
        {
            if (coronaRadius == radius && coronaX == x && coronaY == y) return;
            int width = radius * 2 + 1;
            if (corona == null || corona.Length < width * width) corona = new CoronaSample[width * width];
            for (int py = -radius, i = 0; py <= radius; py++)
            for (int px = -radius; px <= radius; px++, i++)
            {
                float dx = px + .5f - x, dy = py + .5f - y;
                float turn = ((float)Math.Atan2(dy, dx) * .15915494f + .5f) * 64f;
                int j = Math.Min(63, (int)turn);
                float f = turn - j;
                corona[i].Distance = (float)Math.Sqrt(dx * dx + dy * dy);
                corona[i].Ray = j;
                corona[i].Blend = Aurora.Smooth(f);
                corona[i].Accent = .82f + .18f * (float)Math.Cos(f * 6.2831853f);
            }
            coronaRadius = radius; coronaX = x; coronaY = y;
        }

        // Click corona: 64 uneven rays opening from a thin mint ring. age is 0..1.
        internal void Corona(float x, float y, float unit, float age, double seed, float strength = 1f)
        {
            float m = age, open = 1f - (1f - m) * (1f - m) * (1f - m), r = (5f + 30f * open) * unit;
            float grow = Aurora.Smooth(m * 5f) * (1f - m * .4f) * unit, fade = (float)Math.Pow(1f - m, 1.4) * strength, ring = (1f - m) * .9f * strength;
            for (int j = 0; j < 64; j++) coronaV[j] = Aurora.Noise(j * .421875, 27, seed + m * 2, 71);
            coronaV[64] = coronaV[0];
            float reach = r + 31f * grow + 2f, half = .65f * unit;
            int x0 = Math.Max(0, (int)(x - reach)), x1 = Math.Min(Width - 1, (int)(x + reach));
            int y0 = Math.Max(0, (int)(y - reach)), y1 = Math.Min(Height - 1, (int)(y + reach));
            int cx = (int)Math.Floor(x), cy = (int)Math.Floor(y);
            PrepareCorona((int)Math.Ceiling(66 * unit + 3), x - cx, y - cy);
            int stride = 2 * coronaRadius + 1;
            Mark(y0, y1, x0, x1);
            for (int py = y0; py <= y1; py++)
            for (int px = x0, p = (py - cy + coronaRadius) * stride + x0 - cx + coronaRadius; px <= x1; px++, p++)
            {
                float d = corona[p].Distance;
                if (d < r - half - 1f || d > reach) continue;
                int i = py * Width + px;
                if (Light[i] > Full) continue;
                int j = corona[p].Ray;
                float z = Aurora.Mix(coronaV[j], coronaV[j + 1], corona[p].Blend);
                float v = (d - r) / Math.Max(1f, (6f + 24f * z) * grow);
                if (v > 0f && v < 1f)
                    Light[i] += Aurora.Scale(Aurora.Ray[(int)(v * 256f)], (int)(256f * Math.Min(1f, fade * (.25f + .95f * z) * corona[p].Accent)));
                float line = Aurora.Clamp(half + .5f - Math.Abs(d - r), 0f, 1f) * ring;
                if (line > .01f) Light[i] += Aurora.Scale(Aurora.Motes[0][24], (int)(256f * line));
            }
        }

        internal void Resolve(int row, int[] pixels, int at)
        {
            int from, to;
            Array.Clear(pixels, at, Width);
            if (Lit(row, out from, out to)) Resolve(row, pixels, at, from, to);
        }

        // Only the given columns.
        internal void Resolve(int row, int[] pixels, int at, int from, int to)
        {
            for (int x = from, i = row * Width + from; x < to; x++, i++)
            {
                ulong v = Light[i];
                if (v == 0) { pixels[at + x] = 0; continue; }
                // Everything is premultiplied, so only alpha can pass white first.
                ulong a = v >> 48;
                if (a > 4080)
                {
                    ulong r = Math.Min(4080, (v >> 32) & 0xffff), g = Math.Min(4080, (v >> 16) & 0xffff), b = Math.Min(4080, v & 0xffff);
                    v = (4080UL << 48) | (r << 32) | (g << 16) | b;
                }
                pixels[at + x] = Aurora.Pack(v << 4, Aurora.Bayer[((row & 3) << 2) | (x & 3)]);
            }
        }
    }

    // The Boreal Veil around one display: a few uneven pockets of light swell,
    // lean, wander and dissolve. The stretches between them stay nearly clear and
    // nothing dark is ever drawn behind the light.
    internal sealed class AuroraBorder
    {
        internal sealed class Strip
        {
            internal Rectangle Bounds;
            internal int LowW, LowH;
            internal int[] Along, Pixels;
            // A curtain row needs one copy. A mote needs another when lifted
            // off next frame, even if the underlying field is unchanged.
            internal byte[] Pending;
            internal float[] Deep, Haze;
            internal ulong[] Low;
        }
        struct Gust { internal double U, V, Left, Right, Amp, Reach, Lean, Hue, Born, Life, Up, Down; }
        struct Speck { internal float X, Y, NX, NY, R, Phase, V; internal double Age, Life; internal int Kind; }

        internal readonly Strip[] Strips = new Strip[4];
        internal readonly Rectangle Monitor;
        readonly float scale, W, H, D, R, L1, L2, Q, P;
        readonly int step, N, M;
        int field;
        readonly Random random;
        readonly List<Gust> gusts = new List<Gust>();
        struct Under { internal int[] Pixels; internal int Index, Value; }
        readonly List<Under> under = new List<Under>(8192);
        readonly List<Speck> specks = new List<Speck>(80);
        static readonly int[] Kinds = { 0, 0, 1, 2, 3 };
        readonly float[] cE, cR, cL, cH, cW, cZ0, cZ1; // slow terms, on every eighth sample
        readonly float[] glow, lean, deepest;
        struct Curtain { internal float Height, Light, Fold; internal int Tint; }
        readonly Curtain[][] layers = new Curtain[2][];
        static readonly float[] Opacity = new float[4097];
        readonly NoiseRow nA, nB, nC, nHue, nWarp, nWarp2, nGust;
        readonly NoiseRow[] nRay = new NoiseRow[2], nFine = new NoiseRow[2], nBank = new NoiseRow[2], nFold = new NoiseRow[2];
        readonly ulong[] line, weight;
        readonly int[] skip;
        const int TintSteps = 32, DepthSteps = 64;
        struct Tint { internal float R, G, B; }
        static readonly Tint[] Tints = new Tint[TintSteps * (DepthSteps + 1)];

        static AuroraBorder()
        {
            for (int i = 0; i < Opacity.Length; i++) Opacity[i] = .56f * (1f - Aurora.Fall(i / 512f));
            // Emerald and mint at the inner hem, glacial cyan, then violet at the screen edge.
            for (int ci = 0; ci < TintSteps; ci++)
            for (int mi = 0; mi <= DepthSteps; mi++)
            {
                float c = ci / (TintSteps - 1f), m = mi / (float)DepthSteps;
                float x1 = Aurora.Clamp(m * 1.7f - .1f + c * .45f, 0, 1), x2 = Aurora.Clamp((m - .36f) * 1.8f + (c - .38f) * 1.15f, 0, 1);
                int i = ci * (DepthSteps + 1) + mi;
                Tints[i].R = Aurora.Mix(14, Aurora.Mix(146, 214, c), x2);
                Tints[i].G = Aurora.Mix(Aurora.Mix(240, 190, x1), Aurora.Mix(70, 88, c), x2);
                Tints[i].B = Aurora.Mix(Aurora.Mix(148, 232, x1), Aurora.Mix(230, 242, c), x2);
            }
        }

        internal AuroraBorder(Rectangle monitor, float scale, bool narrow, int seed)
        {
            Monitor = monitor;
            this.scale = scale;
            random = new Random(seed);
            W = monitor.Width / scale; H = monitor.Height / scale;
            int band = (int)Math.Round((narrow ? 30f : Aurora.Clamp(Math.Min(W, H) * .085f, 72f, 100f)) * scale);
            D = band / scale;
            R = D + 20f; L1 = W - 2 * R; L2 = H - 2 * R;
            Q = (R - D * .35f) * 1.5707963f;
            P = 2 * (L1 + L2) + 4 * Q;
            step = Math.Max(2, (int)Math.Round(1.6f * scale));
            weight = new ulong[step];
            skip = new int[step];
            for (int i = 0; i < step; i++)
            {
                float f = (i + .5f) / step + .5f;
                skip[i] = (int)f;
                weight[i] = (ulong)((f - skip[i]) * 16f + .5f);
            }
            M = Math.Max(16, (int)Math.Round(P * scale / step / 8));
            N = M * 8;
            int fine = Math.Max(1, (int)Math.Round(P / 19)), quick = Math.Max(1, (int)Math.Round(P / 6.5)), bank = Math.Max(1, (int)Math.Round(P / 120));
            nA = new NoiseRow(7, 91); nB = new NoiseRow(19, 92); nC = new NoiseRow(43, 93); nHue = new NoiseRow(9, 94);
            nWarp = new NoiseRow(9, 51); nWarp2 = new NoiseRow(29, 52); nGust = new NoiseRow(31, 95);
            for (int k = 0; k < 2; k++)
            {
                nRay[k] = new NoiseRow(fine, k + 21); nFine[k] = new NoiseRow(quick, k + 31);
                nBank[k] = new NoiseRow(bank, k + 41); nFold[k] = new NoiseRow((fine + 1) / 2, k + 61);
                layers[k] = new Curtain[N];
            }
            cE = new float[M + 1]; cR = new float[M + 1]; cL = new float[M + 1]; cH = new float[M + 1];
            cW = new float[M + 1]; cZ0 = new float[M + 1]; cZ1 = new float[M + 1];
            glow = new float[N]; lean = new float[N]; deepest = new float[N];

            Strips[0] = Create(new Rectangle(monitor.Left, monitor.Top, monitor.Width, band));
            Strips[1] = Create(new Rectangle(monitor.Right - band, monitor.Top + band, band, monitor.Height - 2 * band));
            Strips[2] = Create(new Rectangle(monitor.Left, monitor.Bottom - band, monitor.Width, band));
            Strips[3] = Create(new Rectangle(monitor.Left, monitor.Top + band, band, monitor.Height - 2 * band));
            int widest = 0;
            foreach (Strip s in Strips) widest = Math.Max(widest, s.LowW);
            line = new ulong[widest + 1];

            // Open on the approved uneven arrangement, never two displays alike.
            double at = random.NextDouble();
            gusts.Add(Blow(0, at + .285, .075, .034, 1.08, 1, .55, -.25, 3, 17));
            gusts.Add(Blow(0, at + .625, .03, .088, .95, .8, -.35, .15, 3, 13));
            gusts.Add(Blow(0, at + .925, .024, .03, .8, .62, .2, .7, 2.5, 11));
            gusts.Add(Blow(0, at + .47, .02, .016, .5, .45, -.7, .4, 1, 15));
        }

        double Between(double a, double b) { return a + random.NextDouble() * (b - a); }
        static double Unit(double v) { return v - Math.Floor(v); }

        Gust Blow(double t, double u, double left, double right, double amp, double reach, double tilt, double hue, double age, double life)
        {
            // Long desktop edges get proportionally shorter pockets, so most of the edge stays clear.
            double k = Math.Sqrt(Math.Min(1, 4200 / P));
            return new Gust { U = Unit(u), V = (random.Next(2) == 0 ? -1 : 1) * Between(.0015, .006) * k, Left = left * k, Right = right * k, Amp = amp,
                              Reach = reach, Lean = tilt, Hue = hue, Born = t - age, Life = life, Up = Between(1.6, 3.2), Down = Between(2.4, 4.2) };
        }

        Gust Fresh(double t, double u)
        {
            double wide = random.NextDouble() < .45 ? .085 : .045;
            return Blow(t, u, Between(.018, wide), Between(.018, wide), Between(.78, 1.15), Between(.45, 1),
                        Between(-.85, .85), Between(-.6, .8), 0, Between(9, 17));
        }

        static double Level(Gust g, double t)
        {
            double a = t - g.Born;
            return g.Amp * Aurora.Smooth((float)(a / g.Up)) * Aurora.Smooth((float)((g.Life - a) / g.Down));
        }

        Strip Create(Rectangle bounds)
        {
            var s = new Strip { Bounds = bounds };
            // One sample beyond every side, so neighbouring strips interpolate to the same seam.
            s.LowW = (bounds.Width + step - 1) / step + 2;
            s.LowH = (bounds.Height + step - 1) / step + 2;
            int n = s.LowW * s.LowH;
            s.Along = new int[n]; s.Deep = new float[n]; s.Haze = new float[n]; s.Low = new ulong[n];
            s.Pixels = new int[bounds.Width * bounds.Height];
            s.Pending = new byte[bounds.Height];
            for (int j = 0; j < s.LowH; j++)
            for (int i = 0; i < s.LowW; i++)
            {
                float at, deep;
                Locate(Aurora.Clamp((bounds.Left - Monitor.Left + (i - .5f) * step) / scale, 0, W),
                       Aurora.Clamp((bounds.Top - Monitor.Top + (j - .5f) * step) / scale, 0, H), out at, out deep);
                int k = (int)(at / P * N) % N;
                s.Along[j * s.LowW + i] = k < 0 ? k + N : k;
                s.Deep[j * s.LowW + i] = deep;
                s.Haze[j * s.LowW + i] = Aurora.Fall(deep * (2.6f / D));
            }
            return s;
        }

        // Screen point to distance along the perimeter and depth from it. Corners
        // follow a squircle, so a curtain wraps them without a mitre.
        void Locate(float x, float y, out float s, out float d)
        {
            bool l = x < R, r = x > W - R, t = y < R, b = y > H - R;
            float k = Q / 1.5707963f, vx, vy;
            if (t && !l && !r) { s = x - R; d = y; return; }
            if (r && !t && !b) { s = L1 + Q + y - R; d = W - x; return; }
            if (b && !l && !r) { s = L1 + 2 * Q + L2 + (W - R - x); d = H - y; return; }
            if (l && !t && !b) { s = 2 * L1 + 3 * Q + L2 + (H - R - y); d = x; return; }
            if (r && t) { vx = x - (W - R); vy = R - y; s = L1 + (float)Math.Atan2(vx, vy) * k; }
            else if (r && b) { vx = x - (W - R); vy = y - (H - R); s = L1 + Q + L2 + (float)Math.Atan2(vy, vx) * k; }
            else if (l && b) { vx = R - x; vy = y - (H - R); s = 2 * L1 + 2 * Q + L2 + (float)Math.Atan2(vx, vy) * k; }
            else if (l && t) { vx = R - x; vy = R - y; s = 2 * L1 + 3 * Q + 2 * L2 + (float)Math.Atan2(vy, vx) * k; }
            else { s = 0; d = D; return; }
            d = Math.Max(0, R - (float)Math.Sqrt(Math.Sqrt((double)vx * vx * vx * vx + (double)vy * vy * vy * vy)));
        }

        // Inverse of Locate, for motes leaving a curtain: position and inward normal.
        void Place(float s, float d, out float x, out float y, out float nx, out float ny)
        {
            s = (float)Unit(s / P) * P;
            for (int side = 0; ; side++)
            {
                float len = (side & 1) == 0 ? L1 : L2, e = len + Q;
                if (s >= e && side < 3) { s -= e; continue; }
                float along = R + s, deep = d, ax = 0, ay = 1;
                if (s >= len)
                {
                    double a = (s - len) / Q * 1.5707963, c = Math.Cos(a), n = Math.Sin(a);
                    double q = (R - d) / Math.Sqrt(Math.Sqrt(c * c * c * c + n * n * n * n));
                    along = R + len + (float)(n * q); deep = R - (float)(c * q); ax = (float)-n; ay = (float)c;
                }
                if (side == 0) { x = along; y = deep; nx = ax; ny = ay; }
                else if (side == 1) { x = W - deep; y = along; nx = -ay; ny = ax; }
                else if (side == 2) { x = W - along; y = H - deep; nx = -ax; ny = -ay; }
                else { x = deep; y = H - along; nx = ay; ny = -ax; }
                return;
            }
        }

        void Weather(double t)
        {
            for (int j = 0; j < gusts.Count; j++)
            {
                if (t - gusts[j].Born <= gusts[j].Life) continue;
                double best = 0, room = -1; // the next one appears somewhere quiet
                for (int i = 0; i < 5; i++)
                {
                    double c = random.NextDouble(), m = 1;
                    for (int q = 0; q < gusts.Count; q++)
                        if (q != j) { double g = Unit(gusts[q].U - c); m = Math.Min(m, Math.Min(g, 1 - g)); }
                    m += Between(0, .1);
                    if (m > room) { room = m; best = c; }
                }
                gusts[j] = Fresh(t, best);
            }
            nA.Set(t * .05, t * .07); nB.Set(-t * .12, t * .13); nC.Set(t * .2, t * .24); nHue.Set(-t * .04, t * .05);
            nWarp.Set(0, t * .05); nWarp2.Set(0, t * .09); nGust.Set(t * .14, t * .2);
            nBank[0].Set(t * .09, t * .15); nBank[1].Set(-t * .09, t * .15);
            for (int i = 0; i < M; i++)
            {
                float u = i / (float)M, a = nA.At(u), b = nB.At(u);
                cE[i] = .02f + .26f * Aurora.Smooth((a * .62f + b * .38f - .50f) * 3.6f) * (.4f + 1.1f * nC.At(u));
                cR[i] = .22f + .25f * b; cL[i] = (a - .5f) * .9f; cH[i] = (nHue.At(u) - .5f) * 1.5f;
                float wp = u + .021f * (nWarp.At(u) * 2 - 1) + .006f * (nWarp2.At(u) * 2 - 1);
                cW[i] = wp - u; cZ0[i] = nBank[0].At(wp); cZ1[i] = nBank[1].At(wp + .137f);
            }
            for (int j = 0; j < gusts.Count; j++)
            {
                Gust g = gusts[j];
                double level = Level(g, t), p = g.U + g.V * (t - g.Born);
                for (int i = 0; i < M; i++)
                {
                    double d = i / (double)M - p;
                    d -= Math.Round(d);
                    double x = d / (d < 0 ? g.Left : g.Right);
                    if (x > 2.6 || x < -2.6) continue;
                    // Ragged, never a clean bell.
                    float w = (float)(Math.Exp(-x * x) * level) * (.42f + 1.05f * nGust.At(i / (float)M + j * .173f));
                    cE[i] += w;
                    cR[i] += ((float)g.Reach - cR[i]) * Math.Min(1, w * 1.25f);
                    cL[i] += ((float)g.Lean - cL[i]) * Math.Min(1, w);
                    cH[i] += ((float)g.Hue - cH[i]) * Math.Min(1, w) * .7f;
                }
            }
            cE[M] = cE[0]; cR[M] = cR[0]; cL[M] = cL[0]; cH[M] = cH[0];
            cW[M] = cW[0]; cZ0[M] = cZ0[0]; cZ1[M] = cZ1[0];
        }

        void Curtains(double t, float power)
        {
            float perCss = N / P;
            for (int k = 0; k < 2; k++)
            {
                int dir = k == 0 ? 1 : -1;
                nRay[k].Set(dir * t * .34, t * .42); nFine[k].Set(-dir * t * .26, t * .8); nFold[k].Set(0, t * .3);
            }
            for (int i = 0; i < N; i++)
            {
                int c = i >> 3;
                float f = (i & 7) * .125f, u = i / (float)N, e = cE[c] + (cE[c + 1] - cE[c]) * f;
                float reach = cR[c] + (cR[c + 1] - cR[c]) * f, hue = cH[c] + (cH[c + 1] - cH[c]) * f, warp = u + cW[c] + (cW[c + 1] - cW[c]) * f;
                glow[i] = Math.Min(1, e) * .12f * power;
                lean[i] = (cL[c] + (cL[c + 1] - cL[c]) * f) * perCss;
                deepest[i] = 0;
                for (int k = 0; k < 2; k++)
                {
                    float q = warp + k * .137f, x = nRay[k].At(q), y = nFine[k].At(q);
                    float z = k == 0 ? cZ0[c] + (cZ0[c + 1] - cZ0[c]) * f : cZ1[c] + (cZ1[c + 1] - cZ1[c]) * f;
                    float ry = Aurora.Smooth((x - .2f) * 1.5f), gate = k == 0 ? .55f + .65f * z : Aurora.Smooth((z - .40f) * 3.2f);
                    float hh = Aurora.Clamp(D * reach * (k == 0 ? .78f : .62f) * (.62f + .72f * z) + ((ry - .5f) * 17 + (y - .5f) * 8) * Math.Min(1, .25f + e), 6, D - 9);
                    layers[k][i].Height = hh;
                    layers[k][i].Light = e * gate * (.20f + 1.25f * ry * (.5f + .75f * y)) * (k == 0 ? 1f : .85f) * power;
                    layers[k][i].Tint = (int)(Aurora.Clamp(.30f + hue * .55f + (z - .5f) * .7f, 0, 1) * (TintSteps - 1) + .5f) * (DepthSteps + 1);
                    layers[k][i].Fold = 1.25f - (.22f + .85f * nFold[k].At(q)) * .55f;
                    if (hh > deepest[i]) deepest[i] = hh;
                }
                deepest[i] = Math.Min(D, deepest[i] + 24f);
            }
        }

        // Both curtains share the same colour and falloff tables. Keep each
        // ray's four properties together since the slanted lookup varies by depth.
        [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.AggressiveInlining)]
        static void AddRay(ref Curtain ray, float d, ref float a, ref float r, ref float g, ref float b)
        {
            float light = ray.Light;
            if (light < .006f) return;
            float e = ray.Height - d, v;
            int c = ray.Tint;
            if (e >= 0)
            {
                float m = e / ray.Height, up = 1f - m * ray.Fold;
                v = light * (.44f * Aurora.Fall(e * .10f) + (up > 0 ? .74f * up : 0f));
                c += (int)(m * DepthSteps + .5f);
            }
            else v = light * 1.18f * Aurora.Fall(-e * .19f);
            int opacity = (int)(v * (1.55f * 512));
            // The first two entries are below the original .002 opacity cutoff.
            if (opacity < 2) return;
            v = Opacity[opacity >= 4096 ? 4096 : opacity];

            float w = v * (1f - a * .5f);
            r += Tints[c].R * w; g += Tints[c].G * w; b += Tints[c].B * w;
            a = 1f - (1f - a) * (1f - v);
        }

        // Interleave the slowly moving curtains. Motes update on every frame.
        void Shade(Strip strip, int field)
        {
            Curtain[] first = layers[0], second = layers[1];
            float[] deep = strip.Deep, fall = strip.Haze;
            int[] along = strip.Along;
            ulong[] low = strip.Low;
            for (int j = field; j < strip.LowH; j += 2)
            for (int p = j * strip.LowW, stop = p + strip.LowW; p < stop; p++)
            {
                float d = deep[p];
                int s = along[p];
                float end = deepest[s] - d;
                if (end <= 0) { low[p] = 0; continue; }
                float r = 0, g = 0, b = 0, a = 0, slant = lean[s] * d;
                int i = (int)(s + slant + N), k = (int)(s + slant * .6f + N);
                while (i >= N) i -= N;
                while (k >= N) k -= N;
                AddRay(ref first[i], d, ref a, ref r, ref g, ref b);
                AddRay(ref second[k], d, ref a, ref r, ref g, ref b);
                float haze = glow[s] * fall[p] * (1f - a);
                r += 96 * haze; g += 72 * haze; b += 214 * haze; a += haze;
                if (end < 14f)
                {
                    float o = Aurora.Smooth(end / 14f);
                    r *= o; g *= o; b *= o; a *= o;
                }
                float top = a * 255f;
                if (r > top) r = top;
                if (g > top) g = top;
                if (b > top) b = top;
                low[p] = Aurora.Lanes(top * 16f, r * 16f, g * 16f, b * 16f);
            }
        }

        // Bilinear, four lanes at once, dithered from 12 bits so slow gradients never band.
        // Rewrites only the rows of one field, like Shade.
        void Enlarge(Strip strip, int field)
        {
            const ulong Fine = 0x0FFF0FFF0FFF0FFFUL;
            int w = strip.Bounds.Width, h = strip.Bounds.Height, lw = strip.LowW;
            ulong[] low = strip.Low, dither = Aurora.Bayer;
            int[] px = strip.Pixels;
            for (int y = 0; y < h; y++)
            {
                if ((y / step & 1) != field) continue;
                strip.Pending[y] = 1;
                int sub = y % step, at = (y / step + skip[sub]) * lw, o = y * w, by = (y & 3) << 2;
                if (step == 2)
                {
                    int mid = at + (sub == 0 ? lw : 0), side = at + (sub == 0 ? 0 : lw);
                    DoubleRow(low, mid, side, px, o, w, by);
                    continue;
                }
                ulong wy = weight[sub], iy = 16 - wy, any = 0;
                for (int i = 0; i < lw; i++)
                {
                    ulong v = low[at + i] | low[at + lw + i];
                    if (v != 0) v = ((low[at + i] * iy + low[at + lw + i] * wy) >> 4) & Fine;
                    line[i] = v;
                    any |= v;
                }
                if (any == 0) { Array.Clear(px, o, w); continue; }
                for (int x = 0, cell = 0; x < w; cell++)
                {
                    int end = Math.Min(w, x + step);
                    if ((line[cell] | line[cell + 1] | line[cell + 2 < lw ? cell + 2 : cell + 1]) == 0)
                    {
                        while (x < end) px[o + x++] = 0;
                        continue;
                    }
                    for (int n = 0; x < end; x++, n++)
                    {
                        int i = cell + skip[n];
                        ulong wx = weight[n];
                        px[o + x] = Aurora.Pack(line[i] * (16 - wx) + line[i + 1] * wx, dither[by | (x & 3)]);
                    }
                }
            }
        }

        // At 2x both axes use 3:1 weights. Keep the vertical result scaled by
        // four, dropping the same two fractional bits as the general filter.
        // Fuse both passes, reusing adjacent samples and a complete Bayer cycle.
        static void DoubleRow(ulong[] low, int mid, int side, int[] px, int o, int w, int by)
        {
            const ulong mask = 0x3FFC3FFC3FFC3FFCUL;
            ulong[] dither = Aurora.Bayer;
            ulong d0 = dither[by], d1 = dither[by + 1], d2 = dither[by + 2], d3 = dither[by + 3];
            ulong a = (low[mid] * 3 + low[side]) & mask, b = (low[mid + 1] * 3 + low[side + 1]) & mask;
            int end = o + w;
            mid += 2; side += 2;
            for (; o <= end - 4; o += 4, mid += 2, side += 2)
            {
                ulong c = (low[mid] * 3 + low[side]) & mask, d = (low[mid + 1] * 3 + low[side + 1]) & mask;
                if ((a | b | c | d) == 0) px[o] = px[o + 1] = px[o + 2] = px[o + 3] = 0;
                else
                {
                    px[o] = Aurora.Pack(a + 3 * b, d0);
                    px[o + 1] = Aurora.Pack(3 * b + c, d1);
                    px[o + 2] = Aurora.Pack(b + 3 * c, d2);
                    px[o + 3] = Aurora.Pack(3 * c + d, d3);
                }
                a = c; b = d;
            }
            if (o >= end) return;
            px[o] = Aurora.Pack(a + 3 * b, d0);
            if (o + 1 >= end) return;
            ulong last = (low[mid] * 3 + low[side]) & mask;
            px[o + 1] = Aurora.Pack(3 * b + last, d1);
            if (o + 2 < end) px[o + 2] = Aurora.Pack(b + 3 * last, d2);
        }

        // Slow motes lift off the brighter pockets and drift inward.
        void Drift(double t, float dt, float power)
        {
            // Keep the same emission rate even on a display paced below 20 Hz.
            int ticks = Math.Max(1, (int)Math.Ceiling(dt * 20));
            for (int tick = 0; tick < ticks && specks.Count < Math.Min(80, P / 24); tick++)
            {
                if (random.NextDouble() >= dt * 20 * power / ticks) continue;
                double u = random.NextDouble(), total = 0;
                if (random.NextDouble() < .88)
                {
                    foreach (Gust g in gusts) total += Math.Pow(Level(g, t), 1.4);
                    double pick = random.NextDouble() * total;
                    foreach (Gust g in gusts)
                    {
                        double x = random.NextDouble() + random.NextDouble() - 1;
                        u = g.U + g.V * (t - g.Born) + x * 1.5 * (x < 0 ? g.Left : g.Right);
                        if ((pick -= Math.Pow(Level(g, t), 1.4)) <= 0) break;
                    }
                }
                u = Unit(u);
                var q = new Speck { Life = Between(3, 6.5), Kind = Kinds[random.Next(5)], R = (float)Between(1.8, 4.6),
                                    Phase = (float)Between(0, 9), V = (float)Between(4, 17) };
                Place((float)(u * P), Aurora.Clamp(layers[0][(int)(u * N) % N].Height * (float)Between(.55, 1.05), 6, D), out q.X, out q.Y, out q.NX, out q.NY);
                specks.Add(q);
            }
            for (int i = specks.Count - 1; i >= 0; i--)
            {
                Speck q = specks[i];
                q.Age += dt;
                if (q.Age > q.Life) { specks.RemoveAt(i); continue; }
                q.X += (q.NX * q.V + (float)Math.Sin(q.Age * 1.3 + q.Phase) * 5) * dt;
                q.Y += (q.NY * q.V * .6f - 7 + (float)Math.Cos(q.Age * 1.1 + q.Phase) * 3) * dt;
                specks[i] = q;
                float life = (float)(q.Age / q.Life), f = Math.Min(1, life * 5) * (1 - life) * 1.5f * (.75f + .25f * (float)Math.Sin(q.Age * 4 + q.Phase));
                float inside = Math.Min(Math.Min(q.X, W - q.X), Math.Min(q.Y, H - q.Y));
                Sprinkle(Aurora.Motes[q.Kind], q.X * scale, q.Y * scale, q.R * 1.15f * scale, f * power * Aurora.Clamp((D - 2 - inside) / 12f, 0, 1));
            }
        }

        void Sprinkle(ulong[] mote, float x, float y, float r, float alpha)
        {
            int opacity = (int)(Aurora.Clamp(alpha, 0, 1) * 256f);
            if (opacity < 3) return;
            float k = 512f / (r * r);
            foreach (Strip s in Strips)
            {
                float ox = x - (s.Bounds.Left - Monitor.Left), oy = y - (s.Bounds.Top - Monitor.Top);
                int w = s.Bounds.Width, x0 = Math.Max(0, (int)(ox - r)), x1 = Math.Min(w - 1, (int)(ox + r));
                int y0 = Math.Max(0, (int)(oy - r)), y1 = Math.Min(s.Bounds.Height - 1, (int)(oy + r));
                for (int py = y0; py <= y1; py++)
                for (int px = x0; px <= x1; px++)
                {
                    float dx = px + .5f - ox, dy = py + .5f - oy, q = (dx * dx + dy * dy) * k;
                    if (q >= 512f) continue;
                    int i = py * w + px;
                    s.Pending[py] = 2;
                    under.Add(new Under { Pixels = s.Pixels, Index = i, Value = s.Pixels[i] });
                    s.Pixels[i] = Aurora.AddLight(s.Pixels[i], Aurora.Scale(mote[(int)q], opacity));
                }
            }
        }

        internal void Render(double t, float dt, float power)
        {
            // Lift last frame's motes off first, since half of the rows are kept.
            for (int i = under.Count - 1; i >= 0; i--)
            {
                Under u = under[i];
                u.Pixels[u.Index] = u.Value;
            }
            under.Clear();
            Weather(t);
            Curtains(t, power);
            foreach (Strip s in Strips) { Shade(s, field); Enlarge(s, field); }
            field ^= 1;
            Drift(t, dt, power);
        }
    }
}
