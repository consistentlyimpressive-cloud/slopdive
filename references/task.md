# Task mode

Use [everyday navigation](everyday.md) for known website and Teams paths, labeled text and final screenshots. Keep meeting joins and subscription cancellations with the operator. An allow entry cannot override the local checks on recognized join and cancellation controls.

`task` hands a simple goal on one window to a local model that proposes one named action per turn. Slop checks each proposal locally. The checks below apply to this loop. Other commands such as objectives and routines have separate safeguards.

Use it for named-control windows: forms, settings pages, dialogs, search boxes, tabs and lists. Use an objective or a plan for canvases, drawing, coordinates, unnamed controls, long text and anything you must verify step by step.

Use ordinary language. For example, “Mark ticket 7842 as resolved” or “Create a weekly subscription for Pia Hall”. Slop supplies evidence from the current screen. It associates repeated buttons with row IDs when the geometry is unambiguous and reports verified progress through short forms. Paging, scrolling and unnamed controls may still need a separate look or objective.

The provisional default is Fara 1.5 9B with vision. Use [hybrid plans](hybrid.md) or verified objectives. Fara returns a review for unplanned tasks before input. The free-form instructions below apply to Slop9. To restore that profile for one launch, stop the idle server and start it with `-ModelName Slop9`. To restore it as the default, rename the launcher's adjacent `fara9.enabled` marker before restarting. Only Slop9 uses the previous rank-16 adapter and stable chat template.

## Start the model

The model runs locally on the GPU. From the original Slop project root, start the model once with the commands below. The optional model launcher and weights live outside the skill archive. An existing compatible local server can also supply the model. It stays resident until you stop it.

```powershell
& ".\overnight\llm\task-model.ps1"        # start on 127.0.0.1:8090 (allow 7.2 GiB of free VRAM for Fara)
& ".\overnight\llm\task-model.ps1" -Stop  # stop it and free the GPU
```

If the model is not running, `task` returns outcome `unavailable` and nothing is typed. `SLOP_TASK_MODEL` overrides the address, which must be loopback. On the default address, Slop uses llama.cpp's native `/completion` with Slop's serialized text format. It prefills the instructions and goal while it reads the window, and may start the next decision during a read it would do anyway. A guess is used only when the fresh scan produces exactly the same conversation. Any other address uses plain chat completions.

## Call

Task mode needs a snapshot session: `start`, or `open` with `stream:false`. The task window must be in the foreground.

```json
{"command":"task","session":"ID","task":{"window":123,
  "goal":"Fill the contact form: name \"Nadia Omar\", email \"nadia@example.org\", tick \"Subscribe\", then Save.",
  "allow":["Save"]}}
```

- Preserve exact text to enter in `goal`. Quotes are optional. Slop rejects invented text.
- `allow` lists exact names of gated actions such as Send, Delete or `"enter"`. Include only explicitly authorized actions. Some changes, including Save, can run without an entry. Permission never overrides a failed target check.
- `reviewImage:true` requests a fresh client image if the model needs help after a guarded look. The same window, owner and original title must still match. Only the current operator gets the image. The local model receives control data. A review image cannot authorize input.
- `steps` (1 to 16, default 8) and `ms` (1000 to 20000, default 15000) bound the run.

## Result

`task.outcome` is one of these:

| Outcome | Meaning | Next |
|---|---|---|
| `done` | The model reports the goal finished, and the UI stayed stable afterwards. | Verify `controls` before you report success. |
| `pending` | The proposed action needs authorization. `task.pending` names it. | Verify the current state and authorization. Do not restart the whole task. |
| `review` | The verifier could not establish the target, action or outcome. | Read `task.review`, inspect the evidence and continue only if safe. An order needs independent review of the cart, currency, payment method and total. |
| `ask` | The target is unclear or information is missing. | Check the current controls and the original request. Ask only if the remaining choice requires the user. |
| `limit`, `stuck` | It ran out of steps or time, or repeated an action that changed nothing. | Look, then finish with an objective. |
| `window` | Another window took the foreground. | Look before doing anything else. |
| `error`, `unavailable`, `stopped` | A failed scan, five refused actions, no model, or an Esc or Stop. | Esc or Stop ends control: report and wait. |

- `steps` includes proposals and model replies. `completed` counts successful action batches.
- `task` gives turns and model, scan and input milliseconds. If `task.uncertainWrite` is true, inspect read-only. Never resubmit. An interruption still ends the session.
- `controls` is the final named-control list: `t` type, `n` name, `on` toggle, `s` selected, `f` focus, `e:0` disabled. `v` appears only on fields Slop typed into. Other field values are never returned.

## Built-in guards

- **Window ownership.** The loop pins the process and checks the foreground window, title and popup state before dispatch. An unreadable title or popup can stop an otherwise legitimate task. Inspect the window independently.
- **Messages.** The verifier looks for a single matching recipient and exact visible draft. Conflicting selections, additional addresses, attachments and ambiguous controls can trigger review. Identical display names are not proof of identity.
- **Recovery.** The loop checks for changed fields, repeated submissions, cycles and negative or stale receipts. A generic receipt may refer to something else. Verify the outcome independently, especially if an app updates asynchronously.

- **Record identity.** For recognized English record references Slop rechecks the target before opening or changing it. A row association can guide navigation only. A mismatch can restrict the model to a single safe return link or a request for help. Unknown labels, status wording and fast changes after verification can still defeat these checks. Verify the result independently before reporting success. Never repeat an unverified submission.

- **Commits.** Recognized high-risk buttons and Enter outside search fields require explicit permission. The verifier can still block them. English label matching can miss unfamiliar words, translations and custom controls. Checks do not persist across separate task calls.
- **Fields.** A fill replaces a short single-line value. Long or multi-line fields are refused. A field that already holds the value is left alone.
- **Drop-down lists.** A native drop-down list that takes no text, or whose list opens outside the window, is set with one guarded native choice of the exact item: the same check as an objective `choose`. A web page's drop-down opens in the browser's own popup: Slop clicks the exact goal item there, or shows the open list to the model.
- **Browsers.** In a window with a browser address bar, the model sees only the page. Tabs, toolbar, address bar and hover cards are hidden, so it cannot navigate away or start a web search. A fresh tab is read again for up to 2 seconds until its page appears.
- **Switches.** Switches already in the state the goal asks for are left alone. Each switch can be changed at most once per task.
- **Waiting.** Window change notifications wake the next read. Every decision still comes from a real scan. A clear change (a new control, value, toggle or selection) is read once. Anything ambiguous falls back to short repeated reads. Short "Loading…" or "Searching…" text is awaited for up to 6 seconds. Before `done` is accepted, the window is read again. A late change is shown to the model up to twice. After a fresh short confirmation such as "Saved", that recheck comes after about 50 ms instead of 250 ms. An app that reverses itself later than that can still end as `done`, which is another reason to verify `controls`.

## Known gaps

- Only named controls are visible: the first 100 rows, with window chrome removed. Canvas, web-canvas and owner-drawn content needs look and coordinates.
- Controls scrolled out of view are not listed. The model may press PageDown, but the local model usually asks instead. Scroll the target into view first.
- `done` is the model's claim. Always check the returned `controls` or look once.
