using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Runtime.InteropServices;

namespace Slop
{
    // Dark aurora glass "SlopDive | Stop [Esc]" control. Proportions are measured
    // once per DPI so every element sits on the capsule's optical grid.
    internal sealed class AuroraPill : IDisposable
    {
        internal readonly int Pad, PillW, PillH, Width, Height;
        internal readonly float Scale;
        internal int[] Pixels;
        internal float Hover;
        readonly string family;
        readonly float unit; // the approved drawing is 24 units tall
        readonly float cx, cy, rad, hx, bevel;
        readonly float orbX, orbR, glyphX, glyphHalf, glyphRad, keyX, keyHw, keyHh, keyRad, splitX, washL, washR;
        readonly int divX;
        readonly byte[] maskLabel, maskStop, maskKey, maskShadow;
        // Only the rays, rim colours, orb waves and hover change every frame.
        struct Sample
        {
            internal float Distance, Rim, Halo, Edge, Wash, Inner, Key, Shadow, Ink, Stop;
        }
        struct Glass { internal int Index; internal float Mix; }
        readonly Sample[] shape;
        readonly Glass[] glass;
        readonly float[] waves, side;
        readonly float[] rimR, rimG, rimB;
        readonly LightCanvas light = new LightCanvas();
        // Frosted desktop behind the glass, refreshed a few times a second.
        readonly Rectangle source;
        readonly int offX, offY;
        readonly int[] raw, temp, frost;
        ulong backdrop;
        bool hasBackdrop;
        IntPtr captureDc, captureOld, captureBitmap, captureBits;

        internal Size Outer { get { return new Size(Width, Height); } }

        internal AuroraPill(float scale)
        {
            Scale = scale;
            float s = scale, label = 12.5f * s, key = 9.5f * s, wLabel, wStop, wEsc;
            family = PickFont();
            PillH = (int)Math.Round(34f * s);
            unit = PillH / 24f;
            Pad = Math.Max(10, (int)Math.Round(14f * s));
            using (var bmp = new Bitmap(8, 8, PixelFormat.Format32bppPArgb))
            using (var g = Graphics.FromImage(bmp))
            using (var font = new Font(family, label, FontStyle.Regular, GraphicsUnit.Pixel))
            using (var keyFont = new Font(family, key, FontStyle.Regular, GraphicsUnit.Pixel))
            using (var fmt = StringFormat.GenericTypographic)
            {
                g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                wLabel = g.MeasureString("SlopDive", font, PointF.Empty, fmt).Width;
                wStop = g.MeasureString("Stop", font, PointF.Empty, fmt).Width;
                wEsc = g.MeasureString("Esc", keyFont, PointF.Empty, fmt).Width;
            }
            rad = PillH * .5f;
            float orb = 13f * unit;
            orbR = 5.6f * unit;
            float labelX = (float)Math.Round(orb + orbR + 8f * s), div = (float)Math.Floor(labelX + wLabel + 11f * s);
            int glyph = PillH - 2 * (int)Math.Round((PillH - 8.5f * s) * .5f);
            float glyphAt = (float)Math.Round(div + 1f + 11f * s), stopX = (float)Math.Round(glyphAt + glyph + 6f * s);
            int keyGap = (int)Math.Round((PillH - 16f * s) * .5f);
            float keyW = (float)Math.Round(wEsc + 11f * s), keyAt = (float)Math.Round(stopX + wStop + 10f * s);
            PillW = (int)Math.Round(keyAt + keyW + keyGap);
            Width = PillW + 2 * Pad; Height = PillH + 2 * Pad;

            cx = Width * .5f; cy = Pad + PillH * .5f; hx = Math.Max(0, PillW * .5f - rad); bevel = rad * .56f;
            orbX = Pad + orb; divX = Pad + (int)div; splitX = divX + .5f;
            glyphHalf = glyph * .5f; glyphX = Pad + glyphAt + glyphHalf; glyphRad = Math.Min(glyphHalf, 2.2f * s);
            keyHw = keyW * .5f; keyHh = (PillH - 2 * keyGap) * .5f; keyX = Pad + keyAt + keyHw; keyRad = Math.Min(keyHh, 4.4f * s);
            washL = Pad + labelX; washR = keyX + keyHw - 2 * s;

            maskLabel = TextMask("SlopDive", label, Pad + labelX);
            maskStop = TextMask("Stop", label, Pad + stopX);
            maskKey = TextMask("Esc", key, keyX - wEsc * .5f);
            maskShadow = ShadowMask(Math.Max(1, (int)Math.Round(.9f * s)), Math.Max(1, (int)Math.Round(.7f * s)));

            int n = Width * Height;
            Pixels = new int[n];
            shape = new Sample[n]; waves = new float[Width * 3]; side = new float[Width];
            float[] halo = Aurora.HaloProfile(Pad * 2f, 1.25f, 2f, 4f);
            for (int x = 0; x < Width; x++) side[x] = Aurora.Smooth((x + .5f - splitX + 4 * s) / (18 * s));
            for (int y = 0, i = 0; y < Height; y++)
            for (int x = 0; x < Width; x++, i++)
            {
                float dx = Math.Max(0, Math.Abs(x + .5f - cx) - hx), dy = y + .5f - cy;
                float fx = x + .5f, fy = y + .5f;
                float sd = (float)Math.Sqrt(dx * dx + dy * dy) - rad, depth = Math.Max(0, -sd);
                shape[i].Distance = sd;
                shape[i].Rim = Aurora.Clamp(.5f + .65f * unit - Math.Abs(sd), 0, 1);
                if (sd > -1f)
                {
                    shape[i].Halo = Aurora.Sample(halo, sd * 4f);
                    shape[i].Edge = Aurora.Smooth(Math.Min(Math.Min(fx, Width - fx), Math.Min(fy, Height - fy)) / (4f * s));
                }
                if (sd >= .5f && shape[i].Rim <= 0f) continue;
                shape[i].Inner = Aurora.Clamp(1 - Math.Abs(depth - 1.7f * s) / (.8f * s), 0, 1) * (dy < 0 ? .20f : .07f);
                shape[i].Key = Key(fx, fy);
                shape[i].Shadow = 1 - maskShadow[i] * (.55f / 255f);
                shape[i].Ink = Math.Max(Math.Max(maskLabel[i], maskStop[i]) / 255f, maskKey[i] * (.92f / 255f));
                shape[i].Stop = Aurora.Clamp(.5f - Box(fx - glyphX, dy, glyphHalf, glyphHalf, glyphRad), 0, 1);
                // A quiet pool of dark glass under the words, with no edge of its own.
                float wx = Math.Max(0, Math.Max(washL - x, x - washR)), wy = Math.Max(0, Math.Abs(dy) - 5f * unit);
                shape[i].Wash = .30f * Aurora.Smooth(1 - (float)Math.Sqrt(wx * wx + wy * wy) / (9f * unit));
            }
            rimR = new float[Width]; rimG = new float[Width]; rimB = new float[Width];
        }

        // With a screen rectangle the glass also frosts the live desktop behind it.
        // Never use it while the pill itself is visible to capture: it would feed back.
        internal AuroraPill(float scale, Point at, Rectangle monitor) : this(scale)
        {
            int margin = Math.Max(10, (int)Math.Round(14 * scale));
            var outer = new Rectangle(at, Outer);
            source = Rectangle.Intersect(monitor, Rectangle.Inflate(outer, margin, margin));
            offX = outer.Left - source.Left; offY = outer.Top - source.Top;
            int n = source.Width * source.Height;
            raw = new int[n]; temp = new int[n]; frost = new int[n];
            glass = new Glass[Width * Height];
            float[] lens = BuildLens();
            for (int y = 0, i = 0; y < Height; y++)
            for (int x = 0; x < Width; x++, i++)
            {
                float fx = x + .5f, fy = y + .5f, ry = fy - cy, depth = Math.Max(0, -shape[i].Distance);
                // Snell refraction bends the frosted desktop hardest at the rim.
                float k = Math.Max(0, 1 - depth / bevel), dx = fx - Aurora.Clamp(fx, cx - hx, cx + hx);
                float len = (float)Math.Sqrt(dx * dx + ry * ry), bend = lens[(int)Math.Min(lens.Length - 1, depth * 8)];
                int bx = (int)Aurora.Clamp(fx + offX - (len > 0 ? dx / len * bend : 0), 0, source.Width - 1);
                int by = (int)Aurora.Clamp(fy + offY - (len > 0 ? ry / len * bend : 0), 0, source.Height - 1);
                glass[i].Index = by * source.Width + bx;
                glass[i].Mix = .10f + .16f * k * k;
            }
            captureBitmap = Overlay.CreateTopDownDib(source.Width, source.Height, out captureDc, out captureOld, out captureBits);
        }

        internal void Refresh()
        {
            if (captureDc == IntPtr.Zero || !Overlay.CopyScreen(captureDc, source)) return;
            Marshal.Copy(captureBits, raw, 0, raw.Length);
            ulong hash = 14695981039346656037UL;
            foreach (int pixel in raw) hash = unchecked((hash ^ (uint)pixel) * 1099511628211UL);
            if (hasBackdrop && hash == backdrop) return;
            Gaussian(raw, frost, temp, source.Width, source.Height, Math.Max(2, (int)(2.2f * Scale + .5f)));
            backdrop = hash;
            hasBackdrop = true;
        }

        internal void Render(double t, bool hovered)
        {
            Hover += ((hovered ? 1f : 0f) - Hover) * .22f;
            if (Hover < .002f) Hover = 0f;
            Shade(t, Hover);
        }

        // The approved aurora: rays standing on the lower rim, moving inside the glass.
        void Rays(double t, float hover)
        {
            light.Reset(Width, Height);
            float wide = PillW / unit;
            for (float i = -3; i < wide; i += .8f)
            {
                float a = Aurora.Noise(i * .13 + t * .5 + 40, 911, t * .6, 81), l = Aurora.Noise(i * .035 - t * .22 + 40, 911, t * .25, 82);
                light.Ray(Pad + (i - 2) * unit, Pad + (27 - 4 * l) * unit, 7 * unit, (9 + 24 * a * (.4f + l)) * unit,
                          .08f + .46f * a * Aurora.Smooth((l - .12f) * 1.8f) + hover * .06f);
            }
        }

        void Shade(double t, float hover)
        {
            Rays(t, hover);
            float glow = 1 + .6f * hover, body = hasBackdrop ? 1f : .92f;
            for (int x = 0; x < Width; x++)
                Aurora.Palette((float)(Aurora.Clamp((x - Pad) / (float)PillW, 0, 1) * .667 - t * .07), out rimR[x], out rimG[x], out rimB[x]);
            float wave = (float)(t * 1.6 % 6.2831853);
            int orbLeft = Math.Max(0, (int)(orbX - 6.6f * unit - .5f));
            int orbRight = Math.Min(Width - 1, (int)(orbX + 6.6f * unit));
            for (int x = orbLeft; x <= orbRight; x++)
            for (int j = 0; j < 3; j++)
                waves[x * 3 + j] = 1.9f * (float)Math.Sin((x + .5f - orbX) / unit * .55f + wave + j);
            for (int y = 0, i = 0; y < Height; y++)
            {
                float fy = y + .5f, ry = fy - cy, gloss = .20f * Aurora.Clamp(1 - (fy - Pad) / (11f * unit), 0, 1);
                for (int x = 0; x < Width; x++, i++)
                {
                    float sd = shape[i].Distance, rim = shape[i].Rim;
                    float outA = Math.Min(1, shape[i].Halo * glow) * shape[i].Edge;
                    if (sd >= .5f && rim <= 0f)
                    {
                        Pixels[i] = Premultiply(rimR[x], rimG[x], rimB[x], outA, x, y);
                        continue;
                    }
                    float r = 12, g = 8, b = 36;
                    if (hasBackdrop)
                    {
                        int c = frost[glass[i].Index];
                        float mix = glass[i].Mix;
                        r += (((c >> 16) & 255) - r) * mix; g += (((c >> 8) & 255) - g) * mix; b += ((c & 255) - b) * mix;
                    }
                    ulong ray = light.Light[i];
                    if (ray != 0)
                    {
                        float open = 1 - .35f * Math.Min(1, (int)(ray >> 48) / 4080f);
                        r = r * open + (int)((ray >> 32) & 0xffff) * .0625f; g = g * open + (int)((ray >> 16) & 0xffff) * .0625f; b = b * open + (int)(ray & 0xffff) * .0625f;
                    }
                    if (hover > 0)
                    {
                        float hotSide = side[x] * hover * .42f;
                        r += (214 - r) * hotSide; g += (38 - g) * hotSide; b += (62 - b) * hotSide;
                    }
                    float wash = shape[i].Wash * (1 - .5f * hover);
                    r += (9 - r) * wash; g += (6 - g) * wash; b += (30 - b) * wash;
                    r += (255 - r) * gloss; g += (255 - g) * gloss; b += (255 - b) * gloss;
                    // A hairline catchlight just inside the rim gives the glass its thickness.
                    float inner = shape[i].Inner;
                    r += (255 - r) * inner; g += (255 - g) * inner; b += (255 - b) * inner;

                    if (x >= orbLeft && x <= orbRight) Orb(x, fy, ref r, ref g, ref b);
                    if (x == divX) { float v = .26f * Aurora.Smooth(2.2f - Math.Abs(ry) / (.13f * PillH)); r += (255 - r) * v; g += (255 - g) * v; b += (255 - b) * v; }
                    float key = shape[i].Key;
                    if (key > 0) { r += (255 - r) * key; g += (255 - g) * key; b += (255 - b) * key; }
                    float shadow = shape[i].Shadow, ink = shape[i].Ink;
                    r *= shadow; g *= shadow; b *= shadow;
                    r += (255 - r) * ink; g += (255 - g) * ink; b += (255 - b) * ink;
                    float stop = shape[i].Stop;
                    if (stop > 0)
                    {
                        r += (255 - r) * stop; g += (77 + 178 * hover - g) * stop; b += (94 + 161 * hover - b) * stop;
                    }
                    if (rim > 0) { r += (rimR[x] - r) * rim; g += (rimG[x] - g) * rim; b += (rimB[x] - b) * rim; }

                    float cover = Math.Max(Aurora.Clamp(.5f - sd, 0, 1) * body, rim), rest = outA * (1 - cover), a = cover + rest;
                    if (a <= 0) { Pixels[i] = 0; continue; }
                    Pixels[i] = Premultiply((r * cover + rimR[x] * rest) / a, (g * cover + rimG[x] * rest) / a, (b * cover + rimB[x] * rest) / a, a, x, y);
                }
            }
        }

        [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.AggressiveInlining)]
        static int Premultiply(float r, float g, float b, float a, int x, int y)
        {
            if (a < .002f) return 0;
            float k = Math.Min(1, a);
            return Aurora.Pack(Aurora.Lanes(k * 65280, Aurora.Clamp(r, 0, 255) * k * 256, Aurora.Clamp(g, 0, 255) * k * 256, Aurora.Clamp(b, 0, 255) * k * 256),
                               Aurora.Bayer[((y & 3) << 2) | (x & 3)]);
        }

        // A small porthole of violet, cyan and mint waves.
        void Orb(int x, float fy, ref float r, ref float g, ref float b)
        {
            float dx = (x + .5f - orbX) / unit, dy = (fy - cy) / unit, d = (float)Math.Sqrt(dx * dx + dy * dy);
            if (d > 6.6f) return;
            float cover = Aurora.Clamp((5.6f - d) * unit + .5f, 0, 1);
            if (cover > 0)
            {
                float or = 12, og = 8, ob = 36;
                for (int i = 0; i < 3; i++)
                {
                    float[] c = i == 0 ? Aurora.Violet : i == 1 ? Aurora.Cyan : Aurora.Mint;
                    float v = Aurora.Clamp((1.35f - Math.Abs(dy - (i - 1) * 2.8f - waves[x * 3 + i])) * unit + .5f, 0, 1) * .95f;
                    or += (c[0] - or) * v; og += (c[1] - og) * v; ob += (c[2] - ob) * v;
                }
                r += (or - r) * cover; g += (og - g) * cover; b += (ob - b) * cover;
            }
            float ring = Aurora.Clamp(.5f + (.35f - Math.Abs(d - 5.6f)) * unit, 0, 1) * .6f;
            r += (255 - r) * ring; g += (255 - g) * ring; b += (255 - b) * ring;
        }

        float Key(float fx, float fy)
        {
            float d = Box(fx - keyX, fy - cy, keyHw, keyHh, keyRad);
            if (d > 1.5f) return 0;
            float v = Aurora.Clamp(.5f - d, 0, 1) * .08f, ring = Aurora.Clamp(1.1f * Math.Max(1, Scale * .8f) - Math.Abs(d + .5f), 0, 1) * .46f;
            return Math.Max(v, ring);
        }

        static float Box(float x, float y, float hw, float hh, float radius)
        {
            float qx = Math.Abs(x) - hw + radius, qy = Math.Abs(y) - hh + radius, mx = Math.Max(0, qx), my = Math.Max(0, qy);
            return (float)Math.Sqrt(mx * mx + my * my) + Math.Min(0, Math.Max(qx, qy)) - radius;
        }

        // Convex squircle glass, refracted through its own thickness (n = 1.5).
        float[] BuildLens()
        {
            var lut = new float[(int)Math.Ceiling(bevel * 8) + 2];
            double most = 1e-6;
            for (int pass = 0; pass < 2; pass++)
            for (int i = 0; i < lut.Length; i++)
            {
                double m = 1 - Math.Min(1, i / 8.0 / bevel), m3 = m * m * m, q = Math.Max(1e-5, 1 - m3 * m), slope = .6 * m3 * Math.Pow(q, -.75);
                double len = Math.Sqrt(1 + slope * slope), nz = 1 / len, coef = nz / 1.5 - Math.Sqrt(Math.Max(0, 1 - (1 - nz * nz) / 2.25));
                double bend = .6 * Math.Pow(q, .25) * -coef * slope / len / Math.Max(1e-4, 1 / 1.5 - coef * nz);
                if (pass == 0) most = Math.Max(most, bend); else lut[i] = (float)(bend / most * bevel * .5);
            }
            return lut;
        }

        static string PickFont()
        {
            foreach (string name in new[] { "Segoe UI Variable Text Semibold", "Segoe UI Semibold" })
                try { using (var f = new FontFamily(name)) return f.Name; } catch (ArgumentException) { }
            return FontFamily.GenericSansSerif.Name;
        }

        int[] Draw(string text, float px, float x, float y, int w, int h)
        {
            using (var bmp = new Bitmap(w, h, PixelFormat.Format32bppPArgb))
            {
                using (var g = Graphics.FromImage(bmp))
                using (var font = new Font(family, px, FontStyle.Regular, GraphicsUnit.Pixel))
                using (var fmt = StringFormat.GenericTypographic)
                {
                    g.Clear(Color.Transparent);
                    g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                    g.DrawString(text, font, Brushes.White, new PointF(x, y), fmt);
                }
                BitmapData bits = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppPArgb);
                try
                {
                    var pixels = new int[w * h];
                    Marshal.Copy(bits.Scan0, pixels, 0, pixels.Length);
                    return pixels;
                }
                finally { bmp.UnlockBits(bits); }
            }
        }

        // Cap-height centred, baseline-snapped, grid-fitted glyph coverage.
        byte[] TextMask(string text, float px, float x)
        {
            int size = (int)Math.Ceiling(px * 2.2f) + 4, cap = -1, baseline = -1;
            int[] probe = Draw("H", px, 2, 0, size, size);
            for (int i = 0; i < probe.Length; i++)
                if (((probe[i] >> 24) & 255) > 110) { if (cap < 0) cap = i / size; baseline = i / size + 1; }
            if (cap < 0) { cap = (int)(px * .25f); baseline = (int)(px * .95f); }
            int[] drawn = Draw(text, px, (float)Math.Round(x), (float)Math.Round(cy - (cap + baseline) * .5f), Width, Height);
            var mask = new byte[drawn.Length];
            for (int i = 0; i < mask.Length; i++) mask[i] = (byte)((drawn[i] >> 24) & 255);
            return mask;
        }

        byte[] ShadowMask(int radius, int shift)
        {
            int n = Width * Height;
            int[] src = new int[n], tmp = new int[n], dst = new int[n];
            for (int i = 0; i < n; i++) src[i] = Math.Max(maskLabel[i], Math.Max(maskStop[i], maskKey[i]));
            Gaussian(src, dst, tmp, Width, Height, radius);
            var mask = new byte[n];
            for (int i = shift * Width; i < n; i++) mask[i] = (byte)(dst[i - shift * Width] & 255);
            return mask;
        }

        static void Gaussian(int[] src, int[] dst, int[] tmp, int w, int h, int radius)
        {
            for (int pass = 0; pass < 3; pass++)
            {
                Box(pass == 0 ? src : dst, tmp, w, h, 1, w, radius);
                Box(tmp, dst, h, w, w, 1, radius);
            }
        }

        // One running box blur over "lines" lines of "count" pixels.
        static void Box(int[] src, int[] dst, int count, int lines, int next, int line, int radius)
        {
            int span = radius * 2 + 1;
            for (int j = 0; j < lines; j++)
            {
                int o = j * line, r = 0, g = 0, b = 0;
                for (int k = -radius; k <= radius; k++)
                {
                    int c = src[o + Math.Max(0, Math.Min(count - 1, k)) * next];
                    r += (c >> 16) & 255; g += (c >> 8) & 255; b += c & 255;
                }
                for (int x = 0; x < count; x++)
                {
                    dst[o + x * next] = ((r / span) << 16) | ((g / span) << 8) | (b / span);
                    int gone = src[o + Math.Max(0, x - radius) * next], come = src[o + Math.Min(count - 1, x + radius + 1) * next];
                    r += ((come >> 16) & 255) - ((gone >> 16) & 255); g += ((come >> 8) & 255) - ((gone >> 8) & 255); b += (come & 255) - (gone & 255);
                }
            }
        }

        public void Dispose()
        {
            if (captureDc == IntPtr.Zero) return;
            Overlay.ReleaseDib(captureDc, captureOld, captureBitmap);
            captureDc = IntPtr.Zero;
        }
    }
}
