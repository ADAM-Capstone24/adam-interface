# Update the simulation from the CAD

The simulation uses five files in `adam/web/sim/model/`. One command makes all of them from the CAD, so never edit them by hand.

| File | Contents |
|---|---|
| `machine.glb` | The machine as simple solid shapes, without tools or sheet. Used for collisions |
| `machine_look.glb` | The machine as it really looks, tidied so it draws fast. Used for drawing only |
| `tool_r3.glb`, `tool_r5.glb` | The tool rod with the 3 mm or the 5 mm tip in use |
| `kinematics.json` | What moves what, travel, pivots, zero point, tool mounts, sheet |

## Each time the CAD changes
You need Windows with SolidCraft, Python 3.11 or newer with numpy (`python -m pip install numpy`), and this repository.

1. Edit and **save** `ADAM_SIM.sc` in SolidCraft. The pose does not matter; the script moves everything home in its own copy. Leave `sheet_thickness` at 1 mm.
2. On a new branch, in the repository folder, run the script with the path to your file:

```powershell
python tools/cad/export_sim.py "C:\path\to\ADAM_SIM.sc"
```

3. Read what it prints. It lists every part it added without a rule or skipped. If something is wrong it says **STOPPED**, explains why, and writes nothing.
4. Commit the five files, open a pull request and merge it. Then press **System > Check for updates > Update now** on the Pi.

The CAD file itself is not stored here. Keep your own backup. This repository is public: `machine_look.glb` shows the real shapes of your parts to anyone.

## Add a part, for example to the calibration station
1. Put the part **inside the component it moves with**. That is all that decides how it moves:

| Component | Moves with |
|---|---|
| `frame` | nothing |
| `frame` > `CAL_STATION <1>` | nothing; every part here becomes its own shape, `frame_cal_<part name>` |
| `clamp` | nothing |
| `clamp_width` | the sliding bar |
| `top_y`, `top_x`, `top_z` | Y; Y and X; Y, X and Z |
| `bottom_v`, `bottom_u`, `bottom_w` | V; V and U; V, U and W |
| `box_door` | the electrical box door |

2. Give it a clear, unique name in plain letters.
3. Export. A part without a rule becomes one box of its outer size if it is at least 15 mm long. Elsewhere than the calibration station, smaller parts are skipped.

**Rings, L and U shapes:** one box around them would fill the opening and cause false collisions. Model them as separate bars, or add a rule with `shape = "boxes"` to `tools/cad/simplify.toml`, as `clamp_plate` does.

## The detailed look
`machine_look.glb` comes from the same run, so both looks always show the same CAD. It has the same nodes, nesting and pivots as `machine.glb`; its meshes are called `<node>_look_1`, `_look_2` and so on, one per colour, with the outlines in `<node>_look_lines`. Calibration station meshes are `frame_cal_look_N` and `frame_cal_look_lines`, so the station can be shifted on its own.

A new part appears in it by itself, in the colour of the group it moves with, if it is at least 6 mm long, or 20 mm on circuit boards and in the electrical box. Calibration station parts are always drawn. The rules are under `[look]` in `tools/cad/simplify.toml`. Aim for under 450,000 triangles and 16 MB; if it grows past that, raise the minimum sizes first, so that small screws go before anything else.

Some parts are filled or simplified in `ADAM_SIM.sc`, so that they are solid for simulation: the frame bars, actuator carriages and end blocks, Y motors, limit sensors and drivers. The detailed look draws their true shapes instead, from `tools/cad/real_shapes.npz`, which was taken once from the original CAD. This happens by itself, with no extra step:

- A plain 40 x 40 or 40 x 80 mm bar longer than 150 mm gets the real slotted profile at its own length, so new or resized frame bars work too.
- If you change one of the other parts in `ADAM_SIM.sc`, the export says so and draws it as it is in your CAD.
- The boxes in `machine.glb` never use these shapes.

Not drawn: tools and sheet, which the page adds itself, the clamps' small link plates, screws under the minimum size, small connectors and nuts in the electrical box, and the limit sensors' thin flags.

## Names that must stay the same
Renaming one of these stops the export, or changes how the part is drawn:

- The components in the table above, plus `top_tool`, `bottom_tool`, `sheet` and `toggle_01` to `toggle_32`
- The joints `X` `Y` `Z` `U` `V` `W`, `clamp_width`, `box_door`, `top_tool_offset`, `bottom_tool_offset`, `top_tool_flip`, `bottom_tool_flip`, and for each clamp `toggle_NN_bolted` and `toggle_NN_handle`
- `toggle_base` inside each clamp
- Part names used in `tools/cad/simplify.toml`. A renamed part is still exported, but as a plain box, and is listed as "added automatically"

## What comes from where

| To change | Edit |
|---|---|
| Position or size of a part, pivots, zero point | The CAD |
| Nominal travel of an axis | The joint's limits in the CAD |
| How a part is simplified, colours, home pose, tool tip sizes | `tools/cad/simplify.toml` |
| Explanations, sheet range, arm angle table, collision notes | `tools/cad/kinematics_base.json` |
| Measured travel and zero of a real machine | That machine's own settings, **not** these files |

Some shapes are written out in `simplify.toml` rather than read from the CAD: the clamp plate's bars, the simplified toggle clamp, and the gantry brackets, V carriages and W motor block that other parts pass closely. If you change those parts in the CAD, change them there too. The text in `limits_source` is also written by hand.

## Conventions
- Points and directions are in mm: X right, Y back, Z up, seen from the front of the machine.
- When loaded, `machine.glb` is in metres with Y up, as glTF expects. Its root node does the conversion; everything below that node is in mm with Z up.
- `cad = machine + origin_in_cad_mm`. Both sides share one zero.
- The file is exported at the `home` value of each axis. To move an axis, set its node's position along `direction` to `value - home`.
- The nodes are nested, so moving `top_y` also carries `top_x`, `top_z` and the tool mount.
- The door, the clamp arms and the clamp handles have their origin on their pivot, so they only need a rotation about the axis given in `kinematics.json`.
- No compression or other glTF extensions are used.
