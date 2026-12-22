# SlopDive v5.4.0

SlopDive gives Claude Code, Codex, Antigravity, T3 Code, Cursor, and other MCP assistants fast, reliable control of your Windows desktop. Ask your AI to fill out a form, move between apps, or check what changed, and watch it work.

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

Same Windows PC, same 20-action Dispatch app (form, dropdowns, toggles, ticket approval, and 4 moving canvas targets), and the **exact same AI model** (`gpt-6.3-astra` Low). Both scored **20/20** with **0 misses**.

| Metric | SlopDive v5.2.0 | Codex Computer Use |
| --- | --- | --- |
| **On-screen time (20 actions)** | **9.55 s** (**9.3× faster**) | 88.77 s |
| **Total wall time** | **22.01 s** (**5.2× faster**) | 114.23 s |
| **Tool calls** | **4** | 34 |
| **Screenshots sent** | **0** | 20 |
| **4 moving canvas targets** | **0.28 s** (0 misses) | Multi-turn vision |

![Dispatch benchmark comparison chart: SlopDive v5.2.0 finishes 20 actions in 9.55 seconds vs 88.77 seconds for Codex Computer Use](assets/command-center-times.png)

| SlopDive v5.2.0 (`09.54s` · 20/20) | Codex Computer Use (`88.77s` · 20/20) |
| :---: | :---: |
| ![SlopDive v5.2.0 completed Dispatch in 9.54 seconds](assets/command-center-slopdive.png) | ![Codex Computer Use completed Dispatch in 88.77 seconds](assets/command-center-codex.png) |

### Aim Trainer · 30 Moving Targets (Same Seed `309288832`)

Both hit **30/30** with **100% accuracy**:

| Metric | SlopDive v5.2.0 (`reflex`) | Codex Computer Use |
| --- | --- | --- |
| **Active time (Hit 1 → Hit 30)** | **1.45 s** (**61.4× faster**) | 88.97 s |
| **Average reaction per target** | **50.0 ms** (`20.0 /s`) | 3,068.1 ms (`0.33 /s`) |
| **Tool calls / Screenshots** | **1 call / 0 screenshots** | 62 calls / 31 screenshots |

![Aim Trainer side-by-side: SlopDive v5.2.0 finishes 30/30 in 1.449s vs 88.974s for Codex Computer Use](assets/aim-trainer-head2head.png)

In standalone runs on this same PC, SlopDive also cleared a 24-check multi-section Checkout (`24/24` in **25–36 s**).

### Vision & Non-UIA Speedups (`v5.2.0` → `v5.4.0` · Live `3440×1440` Desktop)

Measured live on the same maximized `3440×1440` studio window (`n = 15` runs each):

| Operation (`3440×1440`) | v5.2.0 | **v5.4.0** | Speedup |
| --- | ---: | ---: | ---: |
| **Full-screen `shot` (`1400px` grid JPEG)** | `117.8 ms` | **`34.5 ms`** | **3.4× faster** |
| **Full-screen `shot` (`1024px` clean JPEG)** | `113.5 ms` | **`31.1 ms`** | **3.7× faster** |
| **Full-frame WinRT OCR (cold / unchanged pixels)** | `134.3 / 108.4 ms` | **`90.8 / 23.3 ms`** | **1.5× / 4.7× faster** |
| **Panel OCR (`420×900`)** | `14.3 ms` | **`6.3 ms`** | **2.3× faster** |
| **`findVisual` text (`1/l/I` & `0/O` folded)** | `114.5 ms` | **`30.6 ms`** | **3.7× faster** |
| **`findVisual` color / template `icon`** | `57.6 / 64.0 ms` | **`35.2 / 44.4 ms`** | **1.6× / 1.4× faster** |

`v5.4.0` also adds multi-point `stroke` canvas drawing (`2–64` vertices per stroke, up to `64` steps/macro), nested Start Menu app discovery, title-less frameless Qt window support, and faster Boreal Veil cursor trails.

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

**Esc** or **Stop** ends control immediately. Stay nearby and check before sending, paying, or deleting. Screenshots can still contain private information.

For OBS or a demo, set `SLOP_SHOW_OVERLAY_IN_RECORDINGS=1` before starting your AI app to include the aurora in recordings.

[Usage guide](SKILL.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT license](LICENSE)
