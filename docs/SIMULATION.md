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
- **Commands and examples** explains the G-code commands and has programs to start from.
- **Clamps** opens or closes all clamps; click a clamp in the model for only that one. The panel sets the sheet, the rear clamp bar, the tools and the electrical box door.
- **Sheet size:** 430 to 450 mm wide and 65 to 450 mm deep. The rear clamp bar slides to the depth you enter; the front edge of the sheet stays where it is, so a shorter sheet leaves less room to form towards the back. A sheet wider than 450 mm is centred along X, and the 16 clamps at the left and right disappear from the picture and from the collision test. Other sizes are refused.

## The sheet takes shape
The sheet bends where the tools press while a program plays, when you drag the slider, and while following the machine (from the moment you open that view; **Flatten the sheet** starts again). **Sheet** at the top left looks at it from close by, and **Cut open** shows its profile. While it takes shape only the last part of the tool path is drawn; tick **Whole tool path while forming** for all of it.

It is geometry, not physics: a cell pushed by a tip stays there, metal beside the tip slopes down to it, and metal that was not touched is stretched evenly between the formed part and the clamps. Springback, thinning, tearing and forces are not in it, and walls steeper than 75 degrees are drawn less steep. It does not change the collision test. A sheet without side clamps is drawn as if it were still held at the left and right edges of the opening; a real one can lift or slide in there. The picture of a file on the Files page is simpler and leaves out the radius of the tip, so its walls can lie a few millimetres off from the simulator's.

## Coordinates
Zero is the front-left corner of the 300 x 300 mm forming area, on the clamp plate surface. X/U right, Y/V back and Z/W up are positive. The sheet lies on Z0. Pressing down is negative Z.

A program starts at X0 Y0 U0 V0 with both tools fully retracted.

## How far the tools stick out
Under **Sheet, clamp bar and tools**, set **Top tool sticks out** and **Bottom tool sticks out**: the distance from the end face of the holder to the tip. 94.4 mm is all the way in, because the hole in the CAD is 50 mm deep. The page accepts up to 139.4 mm, but past 120 mm less than 25 mm of the rod is held. That 25 mm is a rule of thumb, not a tested limit.

The setting and the chosen tip are kept on the Pi when you are logged in, otherwise only until the page closes. They move the tip in the model and in the collision test. They do not change anything on the Duet: after changing a tool, set its zero or offset there too. If the two do not match, the page says by how much.

## Limits, speeds and offsets from the Duet
Under **Limits, offsets and calibration**, choose which settings programs in the simulation follow:

- **Duet** (normal): what is active on the Duet now: travel (`M208`), speed (`M203`), acceleration (`M201`), jerk (`M566`) and offsets, including changes made after it started. It updates by itself while the machine is idle. The last values are kept on the Pi for when the machine is off.
- **config.g**: what the Duet will use after its next restart. The Pi reads `config.g` again about every 15 seconds while the machine is idle, with the files it calls and `config-override.g`. If it differs from what is active, the page lists the differences, so you can try an edited file before restarting the Duet. Offsets are still the active ones. Values set in a condition or a calculation cannot be worked out; the page names them and uses the active value.
- **CAD**: the travel from the CAD, full speed at once, and zero as if it was set with the tools as fitted. The online version always uses this.

Each move is slowed to what its axes allow, and the page says when that happens. `M201`, `M203` and `M566` inside a program count from that line on. The timing follows the Duet's planning closely but not exactly. The highest feed rate in the machine's settings (`max_feed`) also applies, because the file check uses it.

Values you measured and saved below it are used before either of these. In **Follow the machine** the model uses the Duet's machine positions, so offsets do not matter there.

## Homing
Homing works as on the Duet: `G28` runs `homeall.g`, and `G28 X` runs `homex.g`. The files are under **Homing scripts** on the page. Log in to change them; **Use default** goes back.

- `G1 H1 X-600` moves X until its endstop. The model takes that to be the end of the axis travel, so set the travel in the calibration. If the move is too short to get there, the page says so.
- `M98 P"homez.g"` inside `homeall.g` works. Conditions and variables (`if`, `var`, `{...}`) are not understood and are reported.
- The default scripts are assumed, because the real endstop positions are not known yet: both tools retract, then X, Y, U and V go to their low end and to zero.
- **Read from the Duet** copies the machine's own script into the page, so you can try it on the model before homing the machine. It needs a connected, idle Duet. Nothing is ever written to the Duet.

Changed scripts are kept on that Pi in `/var/lib/adam-interface/homing/`, and updates do not touch them. The defaults are in `adam/homing/`.

These scripts move the model only. On the real machine, **Home all** on the Control page sends `G28`, and the Duet runs the scripts in its own `sys` folder.

## The two looks
The page draws the machine with its real shapes (`machine_look.glb`, about 13 MB) and tests collisions on the same shapes. The simple boxes (`machine.glb`) show first, and give the parts their names. A part that touches something turns red. On a slow device, turn off **Detailed look** to draw the boxes; collisions still use the real shapes, and the choice is remembered in that browser. The drawing is done by the device showing the page, not the Pi.

The detailed look leaves out wires, very small parts, small connectors in the electrical box and the small link plates of the clamps. Its clamp tips do not follow the sheet thickness (at most 0.5 mm).

## What the collision test covers
Both gantries and tools against the frame, clamps, sheet edges, electrical box, calibration station and each other. It uses the real shapes the page draws, down to single triangles, and is right to within about 1 mm: positions are rounded to 0.5 mm, curves in the model are off by up to 0.5 mm, and overlaps under 0.3 mm do not count.

- The whole program is checked in the background after each change, usually in about a second. What touches at the present position turns red at once.
- Until the detailed model has loaded, simple boxes are used and the page says so.
- Parts of one gantry that touch over the whole travel, such as a carriage on its rail, are ignored. So are the limit sensors inside a linear stage, because the CAD draws them overlapping with the tab that trips them. Any other contact counts.

It does not cover the sheet being formed, springback, cables, lost steps, the clamp link plates and the thin limit sensor flags. It is separate from the file check.

## Collisions before a print
A file is checked for collisions right after its upload, by the browser that uploaded it, and again on the page that **Print** opens, from where the tools are then. The clamps count as closed and the bar as pushed against the sheet. **Show** next to a collision opens the simulator at that place. The Pi refuses a print until the check is clear, and asks for a new one when the sheet, a tool, an offset or the start position changes. To print despite collisions, type PRINT ANYWAY in the red box on that page. It counts for that one check only, and the log and history show it.

The sheet and tools on the Simulation page are the same setup, so changing them there makes earlier checks outdated.

## Set it to match the real machine
Open **Limits, offsets and calibration**, type what you measured and save. You need to be logged in.

| Value | What to enter |
|---|---|
| Starts at, Ends at | What the axis reads at each end of its real travel. The model cannot move past these |
| Zero shift | With the axis reading 0, how far the tool really is from the zero described above. Right, back and up are positive |
| Calibration station | How far the real station is from its place in the CAD |

Example: with Z at 0 the top tool is really 0.4 mm above the clamp plate. Enter a Z zero shift of `0.4`.

Empty travel boxes use the Duet's or the CAD's values, whichever is chosen. The values are kept on that Pi in `/var/lib/adam-interface/calibration.json`, so each machine has its own and updates do not change them. To copy them to another machine, copy that file.

They change the model only. The limits for jogging and the file check are in the machine's settings (`sudo adam-interface settings`), and the Duet has its own.

## Update the model after a CAD change
1. Export from the CAD with one command: [cad-export.md](cad-export.md).
2. Run the tests. They check that the files fit together.
3. Merge into `main`, then press **System > Check for updates > Update now** on each Pi.

New parts need no change to the page, as long as they are inside a group it already knows.

## The online version
The same page also runs without a Pi, for anyone with the link: https://adam-capstone24.github.io/adam-interface/. It has no connection to any machine. Programs and homing scripts are kept in the visitor's own browser.

- GitHub publishes it from `main` by itself (`.github/workflows/simulator.yml`). This has to be switched on once: on GitHub, open **Settings > Pages** and set **Source** to **GitHub Actions**.
- `site/` holds the parts that differ from the Pi. `tools/build_site.py` puts the site together; only the files it lists are published.
- Try it on a computer: `python tools/build_site.py`, then `python -m http.server -d build/site`.
