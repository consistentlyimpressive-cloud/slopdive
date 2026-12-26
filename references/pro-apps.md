# Pro apps: build with data, check with Slop (v6.3.0)

Read this only for the app at hand. Large editors have their own text formats and scripts. One paste or one script builds what would take hundreds of clicks, and Slop then checks and refines the result. This needs no extra tool or MCP server.

1. Write the whole structure as text: a `.setting` graph, a Python script or a table.
2. Hand it over in one step, by clipboard or command line.
3. Look once with `shot`, read details with `zoom`, and correct single values by name or by frame.

Work on a copy or a new composition unless the user asked for a change in place. The clipboard belongs to the user, so say that you replace it.

## DaVinci Resolve: paste a Fusion node graph

Fusion copies nodes as text, a Lua table in the format of a `.setting` file. Paste such a table into the Nodes pane and the whole graph appears, with its links and values, in less than a second.

The shape is always `{ Tools = ordered() { Name = Type { Inputs = {...}, ViewInfo = OperatorInfo { Pos = { x, y } } }, ... } }`:

- A value is `Input { Value = 0.5, }`. A menu choice is `Input { Value = FuID { "Screen" }, }`.
- A link is `Input { SourceOp = "Background1", Source = "Output", }`. It belongs to the node that receives it.
- `Pos` is the place in the pane. Steps of 110 across and 33 down keep it readable.

This title has three branches (text with a glow, a drifting haze and a plate) that meet in two merges. Save it as `graph.setting`:

```lua
{
	Tools = ordered() {
		Plate = Background {
			Inputs = {
				UseFrameFormatSettings = Input { Value = 1, },
				TopLeftRed = Input { Value = 0.02, },
				TopLeftGreen = Input { Value = 0.03, },
				TopLeftBlue = Input { Value = 0.08, },
			},
			ViewInfo = OperatorInfo { Pos = { 0, 0 } },
		},
		Haze = FastNoise {
			Inputs = {
				UseFrameFormatSettings = Input { Value = 1, },
				Detail = Input { Value = 4, },
				Contrast = Input { Value = 1.4, },
				SeetheRate = Input { Value = 0.05, },
			},
			ViewInfo = OperatorInfo { Pos = { 110, -66 } },
		},
		HazeMerge = Merge {
			Inputs = {
				Background = Input { SourceOp = "Plate", Source = "Output", },
				Foreground = Input { SourceOp = "Haze", Source = "Output", },
				ApplyMode = Input { Value = FuID { "Screen" }, },
				Blend = Input { Value = 0.25, },
				PerformDepthMerge = Input { Value = 0, },
			},
			ViewInfo = OperatorInfo { Pos = { 110, 0 } },
		},
		Title = TextPlus {
			Inputs = {
				UseFrameFormatSettings = Input { Value = 1, },
				StyledText = Input { Value = "NIGHT DRIVE", },
				Font = Input { Value = "Open Sans", },
				Style = Input { Value = "Bold", },
				Size = Input { Value = 0.12, },
			},
			ViewInfo = OperatorInfo { Pos = { 220, -99 } },
		},
		TitleGlow = SoftGlow {
			Inputs = {
				Input = Input { SourceOp = "Title", Source = "Output", },
				Threshold = Input { Value = 0.2, },
				Gain = Input { Value = 1.2, },
				XGlowSize = Input { Value = 12, },
			},
			ViewInfo = OperatorInfo { Pos = { 220, -66 } },
		},
		TitleMerge = Merge {
			Inputs = {
				Background = Input { SourceOp = "HazeMerge", Source = "Output", },
				Foreground = Input { SourceOp = "TitleGlow", Source = "Output", },
				PerformDepthMerge = Input { Value = 0, },
			},
			ViewInfo = OperatorInfo { Pos = { 220, 0 } },
		},
	},
	ActiveTool = "TitleMerge"
}
```

Types and inputs differ between versions. To get the exact names, select a node of that kind, press Ctrl+C and read the clipboard as text. Copy the names from there. A misspelt input is dropped without a message. Leave out `MediaIn1` and `MediaOut1`, since the page has its own.

A short graph goes straight in with `{"op":"paste","text":"{ Tools = ordered() {…} }"}` after a click on an empty spot of the Nodes pane. For a long one, put the text on the clipboard in PowerShell.

```powershell
Get-Content -Raw .\graph.setting | Set-Clipboard
```

On the Fusion page, click an empty spot of the Nodes pane in the latest frame, then paste. Pasted nodes land there, and stay selected:

```json
{"command":"macro","session":"SESSION","macro":{"window":10,"steps":[{"op":"click","frame":7,"x":900,"y":860},{"op":"key","keys":"ctrl+v"}],"shot":{"settle":true}}}
```

Then check and refine:

- Count the nodes and read their names in a `zoom` of the pane. Nothing there means that another pane had the focus. If a name was taken, Fusion adds a number to the new one.
- Drag from the output of `TitleMerge` to `MediaOut1`, and look at the viewer.
- Click a node, then read the Inspector with `scope:"panel"` or `uiRegion`. Where it has rows, set a value with `fill` and check it with `fieldEquals`. Where it has none, click the field by frame, select all, type and press Tab.

```json
{"command":"macro","session":"SESSION","macro":{"window":10,"shot":{"zoom":[640,720,560,300]}}}
```

One Ctrl+Z takes back the whole paste. For a second version, change the text and paste again instead of editing node by node.

## Blender: run a script without the window

Blender runs Python with no window, so no input is needed at all:

```python
# build.py
import bpy, sys
out = sys.argv[sys.argv.index("--") + 1]
mat = bpy.data.materials.new("Accent")
mat.use_nodes = True
shader = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
shader.inputs["Base Color"].default_value = (0.9, 0.2, 0.1, 1)
for i in range(12):
    bpy.ops.mesh.primitive_cube_add(size=1, location=(i * 1.5, 0, 0.5))
    cube = bpy.context.object
    cube.name = f"Block_{i:02}"
    cube.data.materials.append(mat)
bpy.ops.wm.save_as_mainfile(filepath=out)
```

```powershell
blender --background --factory-startup --python-exit-code 1 --python .\build.py -- C:\work\blocks.blend
```

- The order counts. Name an existing `.blend` file before `--python`, and set `--python-exit-code` before it as well, or an error in the script still ends with 0.
- Render a small preview in the script and look at that file. Open the window only for what the user wants to see or adjust.
- Blender draws its own interface, so it has no UI Automation rows. In an open window, use `som:true`, `zoom` and shortcuts, with the pointer over the pane that should get the key.

## Excel and other spreadsheets: paste a table

Tabs and line breaks are cells. A whole table goes in with one paste:

```powershell
Import-Csv .\sales.csv | ConvertTo-Csv -Delimiter "`t" -NoTypeInformation | ForEach-Object { $_ -replace '"','' } | Set-Clipboard
```

(That form is for values without tabs, quotes or line breaks of their own.) Go to the first cell of an empty sheet, paste, and turn the range into a table:

```json
{"command":"macro","session":"SESSION","macro":{"window":10,"scope":"window","steps":[{"op":"key","keys":"ctrl+home"},{"op":"key","keys":"ctrl+v"},{"op":"wait","ms":200},{"op":"key","keys":"ctrl+t"}],"shot":{"settle":true}}}
```

- `ctrl+t` opens the Create Table dialog. Check its range before you confirm it by name.
- `ctrl+shift+l` toggles the filter, `alt+=` adds a sum, `ctrl+1` opens the cell format, and `ctrl+enter` fills the selection with what you type.
- Excel turns `00123` into 123 and `1-2` into a date. Set the columns to Text first, or import the CSV through Data > From Text/CSV.
- A cell that starts with `=`, `+`, `-` or `@` becomes a formula. Never paste such data from an untrusted source.
- For a file that nobody has open, write it with a library such as `openpyxl` and skip the window. Then open it once to check it.
