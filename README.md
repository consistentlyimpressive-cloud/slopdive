# SlopDive v6.4.0

SlopDive gives Claude Code, Codex, Antigravity, T3 Code, Cursor, and other MCP assistants fast, reliable control of your Windows desktop — combining a zero-focus-hijack Chrome DevTools Protocol (CDP) lane (multi-tab, delta snapshots, loopback Chrome attach) for heavy web apps, panel-pruned native UIA Turbo for desktop apps, and a universal auto-diff + 1:1 physical Loupe + zero-bridge `ink` v3 lane for creative suites and canvases. Ask your AI to fill out a form, drive a React SPA, paint or wire nodes in native apps, or check what changed, and watch it work.

![Boreal Veil’s glowing cursor trail and the Stop button at the top of the screen](assets/boreal-veil-showcase.png)

## How it works

- **Reads buttons and fields directly.** Windows UI Automation tells SlopDive what's on screen without a screenshot for every click.
- **Does several things in one go.** Your AI can fill a whole form in one request instead of going back and forth for each field.
- **Works with pixels too.** For canvases, games, and apps without standard buttons, your AI can turn on automatic visual fallback or use `reflex` to track fast-moving targets.

## Built for real desktops

- A translucent aurora called **Boreal Veil** and a glowing black cursor stay visible while the AI has control. They disappear when it lets go.
- Press **Esc** or click **Stop** to take control back immediately.
- SlopDive automatically hides recognized passwords, card numbers, and CVCs in text results.
- A separate helper restores your normal cursor if SlopDive crashes.

## Benchmarks

Same Windows PC, same 20-action Dispatch app (form, dropdowns, toggles, ticket approval, and 4 moving canvas targets), and the **exact same AI model** (`gpt-6.3-astra` Low) with a **zero-hint pure-goal prompt** (no `reflex` coaching, no hex codes). Both scored **20/20** with **0 misses**.

| Metric | SlopDive v6.3.0 | Codex Computer Use |
| --- | --- | --- |
| **On-screen time (20 actions)** | **8.12 s** (**10.9× faster**) | 88.77 s |
| **Total wall time** | **25.67 s** (**4.5× faster**) | 114.23 s |
| **Tool calls** | **5** to deploy (`9` w/ post-verify) | 34 |
| **Screenshots sent** | **0** to complete (`1` post-verify) | 20 |
| **4 moving canvas targets** | **0.08 s** (0 misses) | Multi-turn vision |

![Dispatch benchmark comparison chart: SlopDive v6.3.0 finishes 20 actions in 8.12 seconds vs 88.77 seconds for Codex Computer Use](assets/command-center-times.png)

| SlopDive v6.3.0 (`08.12s` · 20/20) | Codex Computer Use (`88.77s` · 20/20) |
| :---: | :---: |
| ![SlopDive v6.3.0 completed Dispatch in 8.12 seconds](assets/command-center-slopdive.png) | ![Codex Computer Use completed Dispatch in 88.77 seconds](assets/command-center-codex.png) |

### Aim Trainer · 30 Moving Targets (Same Seed `309288832`)

All runs hit **30/30** with **100% accuracy** and **0 misses**:

| Metric | SlopDive v6.3.0 (zero-hint, default `stableFrames: 2`) | SlopDive v5.2.0 (`stableFrames: 1`) | Codex Computer Use |
| --- | --- | --- | --- |
| **Active time (Hit 1 → Hit 30)** | **2.25 s** (**39.5× faster**) | **1.45 s** (**61.4× faster**) | 88.97 s |
| **Average reaction per target** | **77.7 ms** (`12.9 /s`) | **50.0 ms** (`20.0 /s`) | 3,068.1 ms (`0.33 /s`) |
| **Tool calls / Screenshots** | **1 `reflex` call** (`color: "blue"`) | **1 `reflex` call / 0 shots** | 62 calls / 31 screenshots |

![Aim Trainer side-by-side: SlopDive finishes 30/30 in 1.449s vs 88.974s for Codex Computer Use](assets/aim-trainer-head2head.png)

In standalone runs on this same PC, SlopDive also cleared a 24-check multi-section Checkout (`24/24` in **25–36 s**).

### Vision & Non-UIA Speedups (`v5.2.0` → `v5.4.0` → `v6.0.0` · Live `3440×1440` Desktop)

Measured live back-to-back on the exact same maximized `3440×1440` studio window (`n = 15` medians):

| Operation (`3440×1440`) | v5.2.0 | v5.4.0 | **v6.0.0 (DXGI)** | Speedup vs v5.2 |
| --- | ---: | ---: | ---: | ---: |
| **Full-screen `shot` (`1024px` clean JPEG)** | `86.9 ms` | `30.9 ms` | **`10.8 ms`** | **8.0× faster** |
| **Full-screen `shot` (`1400px` grid JPEG)** | `84.7 ms` | `33.5 ms` | **`13.6 ms`** | **6.2× faster** |
| **Full-screen `shot` + Set-of-Mark (`som: true`, 25 badges)** | — | — | **`13.8 ms`** | **+0.2 ms over grid** |
| **`findVisual` text (`"Glow Size"`, full frame)** | `100.7 ms` | `33.0 ms` | **`13.1 ms`** | **7.7× faster** |
| **`findVisual` color (`#2563eb`, full frame)** | `53.4 ms` | `33.3 ms` | **`12.2 ms`** | **4.4× faster** |
| **`findVisual` template `icon` (`SlopVision.exe`)** | `55.7 ms` | `38.4 ms` | **`24.8 ms`** | **2.2× faster** |
| **Full-frame WinRT OCR (unchanged repeat)** | `99.2 ms` | `26.0 ms` | **`21.8 ms`** | **4.5× faster** |
| **Panel OCR (`420×900` inspector)** | `13.4 ms` | `6.4 ms` | **`6.2 ms`** | **2.2× faster** |

### What's New in `v6.4.0`

- **Escape holds.** Pressing Esc pauses SlopDive until you tell the assistant to go on, including between steps, during long calls, and while a session is closing.
- **Batched key presses.** Plain keys are sent together instead of one at a time.
- **Typing at the caret.** SlopDive can type in fields that Windows does not expose, once the caret is placed there.
- **Helpful errors.** A command in the wrong format is answered with a correct example.
- **Fewer pictures.** Waits and screenshots follow an app's own popup, and extra pictures are skipped.
- **More Windows apps work by name.** SlopDive now reads and clicks inside Store apps, Settings, and newer Windows apps such as Paint and File Explorer. `open` finds Store apps by their display name.
- **Typing goes where it should.** Rich web editors (such as Discord's message box) and text boxes on a canvas now accept real typing.
- **Follows the app.** Macros continue into menus and dialogs, including in apps whose control list keeps changing. A window that closes after a close shortcut is reported as closed, not as an error.
- **One mode per window.** Each result can say how the window was read (`via window=uia`, `web` or `vision`). Windows with nothing to read automatically fall back to finding text on screen.
- **Clearer dead ends.** If another app's dialog, such as a sign-in prompt, blocks a window, SlopDive names it and leaves the decision to the assistant.

### What's New in `v6.3.0` ("Adaptive Precision & Zero-Waste Context")

- **Native apps with limited UI Automation** support pixel `hover` and `scroll` with `frame,x,y` and unverified `type` in focused inputs. SlopDive recognizes dialogs that close after success, skips caption rows and protected values during `visualFallback`, keeps SoM badges clear of sidebar labels where possible, and reports `ClipCursor` bounds when they block a move.
- **Universal Smart Auto-Diff (`diff: "auto"` Default) & 1:1 Physical Loupe (`zoom: [x, y, w, h]`):** Repeat client screenshots across **every** vision app now default automatically to adaptive ROI diff-crops (or 0-byte `unchanged` replies when nothing moved) with `fullFrame` retention — no per-app prompting required. Pass `zoom: [x, y, w, h]` to inspect tiny targets (node pins, sliders, small icons) at **1:1 native physical resolution** without losing your full-window click coordinates.
- **Delta UIA & CDP Snapshots (`delta: true`), Multi-Tab CDP & Loopback Attach (`cdpUrl`):** `delta: true` emits only new, changed, and focused controls (`+ unchanged=N`) computed over the complete candidate list before presentation limits — cutting context bloat and TTFT on large SPAs and desktop trees while preserving internal full-page target lookup and password redaction. Added `op: "tab"` (`list`, `new`, `switch`, `close`) and loopback-only `cdpUrl` attach (disconnect-only on `close()`, never killing your browser).
- **Zero-Bridge `ink` v3 (True Stationary `tap` & Post-Ink Pen-Up Dwell):** `D x,y` dabs and 1-pixel strokes now compile to native single-point `op: "tap"` actions (eliminating 2-pixel drags), and clicks immediately following an `ink` batch wait at least 18 ms after pen-up to prevent diagonal brush bridging.
- **Region & Panel-Scoped UIA Pruning (`region` & `scope: "panel"`):** Walks only the focused panel or client-relative bounding box instead of the entire window tree (reducing simulated UIA walks from **359 → 22 nodes** while keeping results safely marked `partial: true` and preserving password guards).
- **Reflex & Zero-Hint Agent Ergonomics:** Hue-aware named color matching (`"blue"`, `"red"`, `"green"`, `"orange"`, `"yellow"`, `"purple"`, `"cyan"`, `"white"` — no hex codes or screenshots required), `target`/`within` UIA canvas scoping, partial hit receipts + `REFLEX_SHORT` guard, transient `unique: true` retry, and automatic recorded Boreal Veil trail suppression during `reflex` — cutting zero-hint Dispatch active time to **8.12 s** (`0.08 s` across 4 moving canvas targets).
- **Pro-App Structured Accelerators (`references/pro-apps.md`) & Independent Review:** Added optional zero-MCP-bloat structured workflow shortcuts (Fusion `.setting`, Blender Python, Excel shortcuts) and completed a full 11-finding independent review + hardening pass (including `docGen` TOCTOU guards across CDP `click`/`fill`/`select`, reinserted-DOM ID restoration, and full MCP schema parity inside **5,993 characters**).

### What's New in `v6.2.0` ("Vision Velocity")

- **DXGI Dirty-Rect ROI Diff-Crop (`shot({ diff: true })`) with `fullFrame` Retention:** Compares against the last unobstructed client frame in `0.2–0.75 ms`, skips unchanged screens with **`0` image bytes** (`changed: false`), and crops localized popups/edits to the changed region only (**`90.7–94%` fewer pixels**, **`5×–8.2×` smaller JPEGs** in `6.7 ms` live). Retains the full-window coordinate frame (`fullFrame`) across ROI crops so toolbar/canvas clicks never require a full re-shot until the window moves, resizes, or resets.
- **Compact Procedural `ink` `draw` Grammar + `D` 1 px Dabs:** Semicolon-separated shorthand (`L`, `E`, `A`, `B`, `R`, `P`, `H`, `D`, `M`) cuts drawing tool-call payloads by **`56–63%`** with exact stroke parity and `0.36 ms` compile time, plus `D x,y ...` (and `L x,y x,y`) 1-pixel brush dabs. On our apples-to-apples PhotoCraft Sid painting benchmark (exact same `gpt-6.3-astra` medium/priority model & reference), **v6.2.0 finished in `57.5 s` (`17.0 s` slop, `8` calls, `6` shots — `4` diff crops)** vs **`90.0 s`** (`v6.0.0`, **36.1% faster**) and **`124.5 s`** (`v5.2.0`, **2.16× faster**).
- **Opt-In Local GPU Visual Grounder (`SLOP_LOCAL_GROUND=1`):** Loopback-only Ollama/local-VLM fast tier (`qwen3-vl:2b`, auto-unloads VRAM after `60 s` idle) with strict privacy preflight parity, single-flight cold loads, and automatic fallback to cloud `gemini-decision-2` on uncertainty or timeout (`800 ms` cap). On 6 real 720px studio frames (even under heavy GPU contention), `qwen3-vl:2b` answered at **`127.6 ms` median** (`106–154 ms`, **`6.1×` faster than cloud** at `779.1 ms`, `4/4` precision with `2` honest abstentions seamlessly caught by cloud for `6/6` combined).
- **Visual Landmark Playbook (`vjit`) & Compile-Error Session Safety:** Resolution-scaled pixel-center visual recipes (`Capture.Pair()` exact match, `0.01 ms` hot snapshot compile, 2-run streak promotion, lockfile + reparse-point guards, strict key allowlist), plus retained sessions stay open if a macro hits a pre-execution compile typo before step 0 — all inside the **5,989-character** MCP tool schema.
- **Independent Security & Systems Audit:** Full 21-finding audit pass (`H1–H11`, `M1–M8`, `L1–L2`) hardening shared privacy preflight, local-model locality verification, full-width commit-label OCR checks on diff crops, cross-macro `visualDepended` persistence, unobstructed diff guards, and bounded `FindColor` memory.

### What's New in `v6.1.0`

- **Chrome CDP Ghost Mode v2 (`backend: "cdp"`):** Zero-dependency Chromium DevTools Protocol backend (Chrome/Edge) with `1.0 ms` clicks, `1.1 ms` verified fills, `2.3 ms` custom React combobox portal selection, `MutationObserver` DOM settle, and **zero focus/mouse/clipboard hijack** (headless by default, or `headless: false` to watch it work live). Opt into `persistent: true` (`~/.slop/cdp-profile`, strictly isolated from your personal `User Data`) to keep logins across sessions. On an apples-to-apples 1,200-control Ads Campaign Builder SPA (`claude-sonnet-5-6` Low, 8/8 checks), `backend: "cdp"` finished in **49.3 s** with **0 screenshots** vs **77.9 s** and **13 screenshots** on Desktop Chrome (**−28.7 s / 36.8% faster**).
- **DXGI Smart Auto-Settle (`waitStable` & `shot({ settle: true })`):** Uses DXGI dirty-rect pixel verification (`0.59 ms` median probe, Boreal Veil halo-masked) to capture the instant a UI finishes repainting (`~406–438 ms` on a 4-frame animation, `250 ms` on static screens) instead of blind `wait(1500–2500 ms)` sleeps.
- **Native C# UIA Turbo (`CacheRequest` Batching):** Cuts cross-process COM round-trips on live desktop apps while keeping exact row parity — measured live on `fresh: true` scans: **Discord `2.19×` faster** (`616 → 281 ms`), **PhotoCraft `1.90×`** (`97 → 51 ms`), **T3 Code `1.79×`** (`253 → 141 ms`), and **Chrome Ads Manager `1.69×`** (`174 → 103 ms`), with `partial: false` preserved on Chrome, Resolve, and T3 Code.
- **Reactive Macros (`until`, `branch`, `dismiss`) & Self-Healing Disk JIT v2:** Execute bounded loops, three-valued conditional branches (halting safely on uncertainty), one-shot non-commit popup dismissals, batched `visual` checks, and structural `automationId`-based JIT healing — all within the compact **5,998-character** MCP tool schema.
- **Security Hardening:** Full 22-finding audit pass covering CDP document-generation locks, live pre-press commit verification, indirect URL/redirect scheme blocking, sensitive screenshot refusal, `fill({ enter: true })` commit guards, and reparse-point-safe JIT persistence.

### What's New in `v6.0.0`

- **DXGI Desktop Duplication + Dirty-Rect OCR Cache:** Persistent GPU frame duplication with transition fences, dirty-tile OCR reuse, and atomic `strict: true` `peek` crops (`12.5 ms` median).
- **Native Set-of-Mark (`som: true`):** Pure-C# detector paints collision-free numbered badges in `~2.5 ms` (`13.8 ms` total at `3440×1440`) with live pre-press pixel-patch verification (`0.05 ms`).
- **64-Action Wire Coalescing, Procedural `ink` & Native `gapMs`:** Packs up to 64 strokes per wire packet, compiles 8 geometric shape primitives (`arc`, `ellipse`, `bezier`, `hatch`, `fill`, `svgPath`, `line`, `polyline`) in `0.02 ms`, and adds native post-release dwell (`gapMs`) to prevent bridged strokes. On apples-to-apples studio benchmarks (same model), `v6.0.0` finished a PhotoCraft portrait in **89.99 s** vs **124.55 s** (`v5.2`, **27.7% faster**) and a DaVinci Resolve Fusion motion-graphics build in **103.7 s** total (~**62 s** pure build) vs **170.0 s** (`v5.2`, **39.0% faster**).
- **Bounded Reactive Loops (`repeat.until`) & Opt-In Cloud Visual Checks:** Run bounded loops locally without extra model round-trips, or opt into `SLOP_DECIDE=cloud` (`SLOP_DECIDE_APPS` allowlist) with single-capture OCR/password/secret filtering before any pixel leaves the PC.
- **Multi-Monitor Obstruction & Edge Fixes:** Improved auto-hide taskbar edge trimming across monitor seams, `alpha == 0` ghost-window filtering, descriptive covering-window errors (`app`, `class`, `bounds`), and `scope:"page"` browser-chrome hints.

## Models & subscriptions (BYOK)

SlopDive runs **100% locally** as a Windows MCP server — no SlopDive account, cloud relay, or extra subscription. Use **your own API key (BYOK)** or **any AI subscription you already have** (Claude Pro/Max, ChatGPT Plus/Pro, Cursor, Gemini, Antigravity, T3 Code, etc.).

- **Best overall (speed + reliability):** **Claude Sonnet 5.6 / 5.5 (Low)** and **GPT-6.3 Astra (Low)** / **GPT-6.2 Sol (Low)** — fastest turn times, clean action batching, and rock-solid UIA accuracy.
- **Heavy visual / non-UIA apps** (creative suites, canvases, games): **Claude Opus 5.6**, **Gemini Neon**, or **Gemini Helium (High)** — strongest pixel grounding when screenshots are needed.
- **Speed tip:** Keep reasoning effort on **Low** for everyday UI tasks. SlopDive verifies actions locally, so extra thinking mostly adds wait time.
- **Budget & local models:** Works with **DeepSeek V4.1 Flash** and local tool-calling models too (tested down to 9B local VLMs), though frontier models make fewer missteps on long multi-step workflows.

## 1-command install

Use **Windows 10 or 11 (x64)** and **Node.js 22 or newer (x64)**. Open PowerShell and run:

```powershell
git clone https://github.com/consistentlyimpressive-cloud/slopdive.git
node .\slopdive\install.mjs
```

No Git? Download and unzip this repository from **Code → Download ZIP**, open PowerShell in its folder, and run `node install.mjs` (or `powershell -ExecutionPolicy Bypass -File install.ps1`).

Windows builds both helpers locally. The installer backs up changed settings and connects **Claude Code, Codex, Antigravity, and Cursor** when it finds them. **T3 Code** automatically picks up the MCP servers of the Claude Code, Codex, or Antigravity provider you use.

Restart your app and try **“Use SlopDive to open Notepad, type Hello, and give control back to me.”**

<details>
<summary>Preview, choose apps, or uninstall</summary>

```powershell
node install.mjs --dry-run
node install.mjs --clients claude,codex
node install.mjs --clients all
node install.mjs --uninstall
```

The default is `--clients auto`. Use `all` to set up all four clients, even ones you haven't opened yet. Uninstall removes the managed files and restores earlier launch settings. Keep the timestamped backups beside your config files until then.

</details>

<details>
<summary>Other MCP apps</summary>

Run the installer and paste the JSON it prints into your app's MCP settings. If you use this example, replace `HOME` with your full Windows home folder, using forward slashes.

```json
{
  "mcpServers": {
    "slop": { "command": "node",
      "args": ["HOME/.slopdive/runtime/scripts/mcp.mjs"] }
  }
}
```

</details>

## Safety & controls

**Esc** or **Stop** ends control immediately, and the assistant is told to wait until you say to go on. SlopDive also watches for Esc between steps and for up to two minutes after the last one, so an Esc meant for another app in that time can pause it too. Stay nearby and check before sending, paying, or deleting. Screenshots can still contain private information.

For OBS or a demo, set `SLOP_SHOW_OVERLAY_IN_RECORDINGS=1` before starting your AI app to include the aurora in recordings.

[Usage guide](SKILL.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT license](LICENSE)
