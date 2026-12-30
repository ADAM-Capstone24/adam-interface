# The Simulation page

A 3D model of the machine that runs in your browser. It never moves the real machine.

## Use it
- **G-code:** write or open a program and press **Run in 3D**. Play, pause or drag the slider, and click a line number to jump to it. **Save to Files** sends it through the normal file check, so it can run on the machine.
- **Live machine:** the model follows the positions the Duet reports.
- **Sheet, clamps and tools:** mount a sheet, set its size, open clamps (all, or click one), move the sliding bar, flip a tool, slide it in its holder, open the electrical box.

## Coordinates
Zero is the front-left corner of the 300 x 300 mm forming area, on the clamp plate surface. X/U right, Y/V back and Z/W up are positive. The sheet lies on Z0. Pressing down is negative Z.

A program starts, and `G28` goes, to X0 Y0 U0 V0 with both tools fully retracted. The real homing positions are not known yet.

## What the collision test covers
Both gantries and tools against the frame, clamps, sheet edges, electrical box, calibration station and each other, every 2 mm along the program. Shapes are simplified.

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
