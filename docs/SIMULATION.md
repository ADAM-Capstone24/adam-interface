# The Simulation page

A 3D model of the machine that runs in your browser. It never moves the real machine.

## Use it
- **Command line:** type G-code in the box under the model and press Enter. The model runs it from where the program ends, and the line is added to the **Program** on the right. Lines sent while the model moves wait their turn. A line that is not understood is not added. The line stays in the box, so **Send** runs it again. The up arrow brings back earlier lines, and **Undo** removes the last one from the program.
- **Home**, at the top left of the model, runs the homing script and adds `G28` to the program. See Homing below.
- **Program:** edit or delete lines freely, then press **Run from start**. It is remembered in your browser. Play, pause or drag the slider, and click a line number in the results to jump to it.
- **Saved files:** open a file from Files, or run one after the program with `M98 P"part.gcode"`. The folder, capitals and extension do not matter. Afterwards the positioning mode, units and feed rate return to what they were.
- **Save to Files** sends the program through the normal file check, so it can run on the machine. Files called with M98 are copied into it, because the file check does not allow M98.
- **Follow the machine:** the model copies the positions the Duet reports, to watch a job from anywhere. The axes must be homed first. It also works with the simulated Duet.
- **View:** click a face of the cube to look from that side, **Angle** for the normal view, **Fit** to bring the whole machine back. **Cut open** removes part of the machine at the plane you set; cut parts are hatched. It changes the picture only, not the collision test.
- **Clamps** opens or closes all clamps; click a clamp in the model for only that one. The panel sets the sheet, the rear clamp bar, the tools and the electrical box door.

## Coordinates
Zero is the front-left corner of the 300 x 300 mm forming area, on the clamp plate surface. X/U right, Y/V back and Z/W up are positive. The sheet lies on Z0. Pressing down is negative Z.

A program starts at X0 Y0 U0 V0 with both tools fully retracted.

## Homing
Homing works as on the Duet: `G28` runs `homeall.g`, and `G28 X` runs `homex.g`. The files are under **Homing scripts** on the page. Log in to change them; **Use default** goes back.

- `G1 H1 X-600` moves X until its endstop. The model takes that to be the end of the axis travel, so set the travel in the calibration. If the move is too short to get there, the page says so.
- `M98 P"homez.g"` inside `homeall.g` works. Conditions and variables (`if`, `var`, `{...}`) are not understood and are reported.
- The default scripts are assumed, because the real endstop positions are not known yet: both tools retract, then X, Y, U and V go to their low end and to zero.
- **Read from the Duet** copies the machine's own script into the page, so you can try it on the model before homing the machine. It needs a connected, idle Duet. Nothing is ever written to the Duet.

Changed scripts are kept on that Pi in `/var/lib/adam-interface/homing/`, and updates do not touch them. The defaults are in `adam/homing/`.

These scripts move the model only. On the real machine, **Home all** on the Control page sends `G28`, and the Duet runs the scripts in its own `sys` folder.

## The two looks
The page draws the machine with its real shapes (`machine_look.glb`, about 13 MB) and keeps the simple boxes (`machine.glb`) hidden for the collision test. The boxes show first and are replaced once the detailed file has loaded. A part that touches something gets a red haze in the size of its box. On a slow device, turn off **Detailed look**; the choice is remembered in that browser. The drawing is done by the device showing the page, not the Pi.

The detailed look leaves out wires, very small parts, small connectors in the electrical box and the small link plates of the clamps. Its clamp tips do not follow the sheet thickness (at most 0.5 mm).

## What the collision test covers
Both gantries and tools against the frame, clamps, sheet edges, electrical box, calibration station and each other, every 2 mm along the program. Shapes are simplified.

Within one gantry, parts that touch over the whole travel, such as a carriage on its rail, are ignored. Any other contact counts.

The real carriages have grease nipples and a sensor tab that stick out up to 9 mm past their simple shape. The test does not see those, so leave that much room.

It does not cover the sheet being formed, springback, screws, limit sensors, cables or lost steps. It is separate from the file check, which still does not test collisions.

## Set it to match the real machine
Open **Calibration of this machine**, type what you measured and save. You need to be logged in.

| Value | What to enter |
|---|---|
| Starts at, Ends at | What the axis reads at each end of its real travel. The model cannot move past these |
| Zero shift | With the axis reading 0, how far the tool really is from the zero described above. Right, back and up are positive |
| Calibration station | How far the real station is from its place in the CAD |

Example: with Z at 0 the top tool is really 0.4 mm above the clamp plate. Enter a Z zero shift of `0.4`.

Empty boxes use the CAD values. The values are kept on that Pi in `/var/lib/adam-interface/calibration.json`, so each machine has its own and updates do not change them. To copy them to another machine, copy that file.

They change the model only. The limits for jogging and the file check are in the machine's settings (`sudo adam-interface settings`), and the Duet has its own.

## Update the model after a CAD change
1. Export from the CAD with one command: [cad-export.md](cad-export.md).
2. Run the tests. They check that the files fit together.
3. Merge into `main`, then press **System > Check for updates > Update now** on each Pi.

New parts need no change to the page, as long as they are inside a group it already knows.
