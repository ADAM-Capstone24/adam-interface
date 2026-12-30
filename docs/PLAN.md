# Plan

**Status: in use since 2026-12-25.** Phases 1-3 are built against a simulated Duet.

## Architecture

```
Browsers         --\
                    >-- HTTP + WebSocket --> Pi: adam-interface --> HTTP rr_* --> Duet 3 6XD --> motors
HMI touchscreen ---/                          |                                   (runs job from its SD card)
                                              +-- file library, SQLite log, camera
```

| # | Decision | Reason |
|---|---|---|
| 1 | Duet in standalone mode over Ethernet, not SBC mode | Matches the intended wiring; the Duet does not depend on the Pi |
| 2 | Upload the whole job to the Duet SD card, then start it there; never stream moves | A Pi crash or Wi-Fi dropout does not starve a running job |
| 3 | Only the Pi backend talks to the Duet | One poller regardless of user count; one place for permissions, limits and logging |
| 4 | Backend: Python, FastAPI, SQLite | Light, and approachable for a mechatronics team |
| 5 | Frontend: plain HTML, CSS and JavaScript modules, no build step (replaces the Svelte proposal) | Nothing to compile or keep updated once stable; the Pi needs only Python |
| 6 | 3D preview and simulation run in the user's browser (three.js, Web Worker) | Keeps 3D load off the Pi |
| 7 | File validation runs on the Pi, streamed line by line | Must not be bypassable by a client |
| 8 | HMI is a separate lightweight page from the same backend | Shared logic, small footprint |
| 9 | Machine dimensions, limits and axis map live in one config file | Usable by jogging, validation and simulation alike |
| 10 | A fake Duet server is part of the repo | Development and tests without the machine |
| 11 | Simplified CAD files live in the repository and are made by one script; what was measured on a machine lives on its Pi | A CAD update reaches every Pi through the normal update and cannot overwrite a machine's calibration |
| 12 | The simulation draws and tests collisions on the real shapes; boxes stand in while it loads | Detail costs little on the viewer's device (measured on one PC, not on a phone); a 48 m path was checked in about 1 s, so boxes are not needed for speed. The owner agreed on 2026-12-29 to publish this model; asked for the real shapes the same day; the full CAD stays off GitHub |
| 13 | Homing scripts for the simulation are kept on the Pi with the Duet's file names; the real ones stay on the Duet's SD card, which is only read | The owner wants homing to work as on the Duet (2026-12-29). The Duet does all motion control, so the Pi must not own the real scripts |
| 14 | The simulator is also published on GitHub Pages as a static site, built from the same files | The owner wants others to practise with a link (2026-12-29). No server to run, nothing connects to a machine, and it stays the same as the Pi's page |
| 15 | The simulation follows the Duet's live object model (travel, speed, acceleration, jerk, offsets). `config.g` is read as well, for changes that are not active yet | The live state includes `config-override.g` and later changes. The owner wants the config file followed when it changes (2026-12-29), and an edited file only counts after a restart. The last values are kept in `duet.json` for when the machine is off |
| 16 | Everything stored is forced onto the card before it counts as saved, and an update cut off by a power loss is undone at the next start | Owner's request of 2026-12-29. The owner does not want a backup option |
| 17 | The Duet is searched for and chosen on the System page, never connected to on its own. The choice is in `duet-link.json`, with the board's unique ID | It moves a machine, so a person decides. The service cannot write the settings file; whichever was changed last counts |
| 18 | Camera: a USB camera that makes JPEG pictures itself, read with `v4l2-ctl`, passed on over a WebSocket where the page asks for each picture | Nothing is encoded on the Pi, slow viewers skip pictures, and a frozen picture is noticed. No full screen button, because Stop must stay visible |
| 19 | The collision check before a print runs in the operator's browser; the Pi keeps the result and refuses a print without a clear, current one | The owner made it mandatory (2026-12-29). The Pi has no Node, and Python is far too slow for a long file. A result counts only for that file, that setup (sheet, tools, calibration, Duet offsets and travel, model and code version) and a start from where the tools are, to 0.5 mm. The Pi cannot verify the geometry itself: somebody with the operator password could send a false result |
| 20 | Sheet and tools are one setup, used by the Simulation page and the page before a print (`setup.json` and the tools in `calibration.json`) | The owner wants the machine, the simulation and the G-code compared before a print. One copy cannot disagree with itself |
| 21 | A file's main picture is the formed sheet, worked out from the tool path during the file check | Owner's request of 2026-12-29. The G-code is always there, a CAD file of the part is not. It shows no springback, thinning or tip radius |
| 22 | One photo at the start and one at the end of a print, for the newest 300 prints | Wanted by the owner if it stays light: about 100 MB at most, and the camera runs for a few seconds only |
| 23 | One page width, side margin and set of control sizes for every page (top of `style.css`) | The owner asked for a more professional look (2026-12-29); pages used to jump sideways between tabs |
| 24 | Collisions can be accepted for one print by typing PRINT ANYWAY on the page before it (changes decision 19's first version) | Owner's request of 2026-12-30: a warning the person has to acknowledge, not a dead end. It covers one collision check of one file, so another setup or start position asks again. It is written to the log and the print history. A missing or outdated check, homing, travel and tool offsets cannot be accepted |
| 25 | In the simulator the sheet is formed as the tools move, by geometry only (`adam/web/sim/form.js`) | Owner's request of 2026-12-30: roughly what to expect, no finite elements, no springback. A 2 mm grid: cells a tip pushed stay there, cells beside it follow a 75 degree cone at most, untouched metal is stretched evenly to the clamps. Measured in Node on one computer: 21,000 pushes (a 45 mm deep part) in 0.2 s, 240,000 lines in 2.4 s. It runs in the browser and costs the Pi nothing |
| 26 | Sheet sizes: width 430 to 450 mm with all clamps, above 450 mm without the 16 side clamps; depth 65 to 450 mm, with the rear bar following. Kept as `sheet.allowed` in `tools/cad/kinematics_base.json` | Owner's request of 2026-12-30. 450 is the owner's. 430 is what the side clamps need to stand fully on the sheet, measured in the CAD; 65 is where the bar stops in the CAD, because the front and rear clamp arms meet; the owner wants the slider to be the only limit. 10,000 mm only catches typing mistakes. In the CAD nothing fixed crosses the sheet's height at the left or right, at any length |

## The link with the Duet
- The Pi starts every exchange over HTTP; the Duet never calls the Pi. The Pi asks for the state every 0.4 s while a page is open or a job runs, otherwise every 2 s, and sends commands and files over the same link.
- One reading feeds the Control page and the 3D model, so they cannot disagree.
- From the Duet: positions, homed axes, status, job progress, sensors, axis limits, offsets, and homing scripts on request. To the Duet: jog, home, stop, job files and job control.
- An offset is taken as machine position minus user position while idle, so its sign needs no assumption.
- Not on the Duet, so entered on the Pi: tool stick-out, sheet, clamps, rear bar.
- From `config.g` only travel, speed, acceleration and jerk are kept (`adam/duet_config.py`). It may hold the Duet's password, so its text is never stored or sent to a page. Steps, currents and endstops are not used.
- Cables: the 6XD has one Ethernet socket and goes to a router LAN port. The Pi joins the same router, by Wi-Fi or a second port. The 1XD boards connect to the 6XD by CAN, not to the network.

## Control and safety
- The hardwired E-stop is the safety function. Software stop (M112) is a convenience and must be labelled as such.
- One operator holds control at a time; other users watch. Anyone can press stop, without holding control.
- Viewers: 10 by default (`max_viewers`). Status updates are cheap; video is the real cost, so the camera gets its own limit. Logged-in operators and the HMI are never refused.
- One shared operator password; the name entered at login goes in the log. No separate admin role yet.
- Jog in fixed steps first. Any hold-to-jog must use short bounded moves that end if the connection drops.
- No jogging while a job runs or axes are unhomed (homing/recovery exceptions to be designed).
- Force limits that protect the machine must act on the Duet or in hardware, not via the Pi.
- Duet gets its own password; otherwise anyone on the subnetwork can bypass this interface.
- Tailscale on the Pi only. No router port forwarding.

## File checks
1. Parse: units, positioning mode, unknown or disallowed commands
2. Every move inside axis limits, feed rates within limits
3. Top/bottom tool relationship: minimum gap versus sheet thickness
4. Tool, gantry, clamp and frame collisions: done in the browser, required before a print (decision 19). The smallest space between the tips is shown next to the sheet thickness, as a hint only, since the space on a steep wall is smaller than the sheet

Results are pass / warning / blocked, with line numbers. A check applies to one exact file (hash) and config version.

## Phases
1. **Foundation: done.** Backend, simulated Duet, live status, viewer limit, control lock
2. **Control: done.** Homing, jogging, stop and reset, action log. No free-form G-code console, on purpose: it would bypass the jog limits
3. **Files: done.** Upload, library, checks 1-2, send to Duet, start / pause / resume / cancel, progress
4. **Deployment: done.** Installer, service, updates from the web page with rollback. Installed on a real Pi (`adam.local`) on 2026-12-25. The Update button itself has not yet been used on a real Pi. Tailscale guide still to do
5. **File gallery and print history: done.** Pictures drawn during the file check; each print's result recorded from the Duet's status
6. **Digital twin** (see below)
   1. **3D view, Sandbox and live view: first version done**, with the owner's CAD, a collision test in the browser and per-machine calibration (`docs/SIMULATION.md`)
   2. **Tools tab:** list of tools and which one is fitted on each side. The Simulation page has its own simple tool choice for now
   3. **Collision check before a print: done**, with the setup page (`#/print/<file>`). Tried with the simulated Duet only. Tool gap (check 3) is shown but does not block
   4. **Measured by the machine:** later the machine measures sheet thickness and positions before a print and saves them on the Duet, as globals or a file. The Pi then reads them and the setup page compares them, in place of the boxes an operator ticks now
   5. The real calibration values, once the machine is measured
7. **Camera: built**, on demand and with its own viewer limit. Tested with a pretend camera only; no real USB camera yet
8. **Load recording per job** (live values already show if the Duet reports them)
9. **Commissioning** on the real machine, late January 2027
10. **HMI page** (on hold until the screen exists; still to be built). A separate small page from the same backend, at its own address, made for touch:
    - Has: status, Stop, positions, jog, home, job progress with pause / resume / cancel, and messages from the Duet
    - Has not: camera, simulation, previews, uploads, settings. It must not load their code either
    - To decide: whether it needs the password, and whether a job can be started there

"Done" means tested against the simulated Duet only.

## Digital twin
One model, three uses. The model and G-code reader are shared, so the three cannot disagree.

- **Before a print:** every upload is checked for collisions in the browser that uploaded it, and again from the machine's position on the page before a print. The Pi enforces the result (decision 19). **Show** opens the simulator at the exact place.
- **During a print:** the view follows the positions the Duet reports, about twice a second, smoothed in between. It runs roughly half a second behind and shows reported, not measured, positions.
- **Sandbox:** runs wholly in the browser. It never sends anything to the machine and needs no login or control. The only way out is saving to Files, where the normal check applies.

**Machine model:** one `machine.glb` with one origin. Part name prefixes give the moving group, with colours as backup. `tools/cad/export_sim.py` makes it (`docs/cad-export.md`).

**Tools (proposed, not built):** each tool has a tip shape, tip and shank diameter, and a length from a fixed mounting point. The operator picks the fitted tool on each side; a print cannot start until both are confirmed, and the history records them.
- G-code gives tip positions, so one file works with any tool length. The length difference has to be applied as an offset by the Duet, which does all motion control.
- Candidate: one Duet tool that holds both the Z and the W offset, set by the interface before a print. To verify on the real Duet, including the sign, before it may move the machine.
- Tip diameter is different: the slicer's path depends on it. A file made for another diameter gives a wrong part, so the diameter should be compared, not corrected.
- `G10` and `T` commands inside files stay blocked or flagged, so a file cannot change the offsets.

Collision rules: tool against tool must keep at least the sheet thickness; tools may touch the sheet; everything else must keep a safety margin. A pass covers the modelled geometry only, not sheet springback, lost steps, or a wrong zero position.

Drawing happens on the user's device. The live view is for the web page, not the HMI, unless the Pi proves fast enough.

## Verified facts
- 6XD: 6 external step/dir/enable drivers with fault inputs, none on board; Ethernet; CAN-FD expansion; RRF 3.4+. ([Duet hardware overview](https://docs.duet3d.com/Duet3D_hardware/Hardware_overview))
- HTTP API covers connect, G-code, replies, object model, upload with CRC32, file listing. Session keys need RRF 3.5-b4+; earlier versions allow one session per IP. The firmware can return 503 when low on memory. ([RRF wiki](https://github.com/Duet3D/RepRapFirmware/wiki/HTTP-requests))
- Forum report: on a standalone 6XD with active-low external drivers, queued moves could re-enable drivers after M112. Reported fixed in 3.5, with a backport planned for 3.4.7. Confirm firmware version and test. ([thread](https://forum.duet3d.com/topic/33989/movement-after-m112-e-stop))

## To verify
- The simulation assumes the Duet restores G90/G91, units and feed rate after an M98 file. Confirm on the real Duet.
- Z and W limits in `config/machine.toml` changed from 0..80 to -80..60 and -105..40, to match the zero on the clamp plate. The Duet's `config.g` must use the same zero and directions.
- The camera on a real Pi: the picture itself, the load on the Pi and the Wi-Fi with several viewers.
- Find Duet with a real Duet. It searches the 254 addresses next to the Pi's own, which fits the GL.iNet router.
- How much of the tool rod must stay in the holder, and how it is clamped. The CAD hole is 50 mm deep, so a tool cannot go in further than drawn (94.4 mm out). The page warns past 120 mm out, which is a guess.
- That the real Duet reports `speed`, `acceleration` and `jerk` per axis in mm/min, mm/s² and mm/min, as its documentation says.
- That the real Duet reports `min`, `max`, `machinePosition` and `userPosition` per axis as the simulated one does, with tool offsets included in the difference.
- Power loss: tested by killing the update at its worst moment on a computer, not yet by unplugging a Pi.
- Load cells: no built-in HX711/ADS1220 support was found in RRF; analog amplifier or reading on the Pi are candidates.
- How RRF applies feed rate to combined XYZ + UVW moves.
- What M37 simulation does and does not check. Assume it is no substitute for our checks.
- Exact expansion board model and driver mapping.
- Upload speed to the Duet for realistic file sizes.

- File check speed on a Pi. Measured about 100,000 lines/s on the development PC; a Pi will be slower.
- Everything in `config/machine.toml` marked PLACEHOLDER.
- `pause.g`, `resume.g`, `cancel.g`, `stop.g` and homing macros on the Duet must retract both tools safely. The interface relies on them.

## File size estimate
Depth steps of 25 microns over 80 mm are 3,200 loops. At 0.6-1.2 m per loop and 0.5-2 mm per move that is 1-8 million lines, 30-230 MB. If 25 microns were also the spacing along the path, files would reach gigabytes. The upload limit is 500 MB.

## Open questions
1. Sensor PCB: does its output go to the Duet or the Pi, and as what signal? Display only, or stop on overload?
2. Do both tools run from one G-code file with X Y Z U V W on shared lines? Files using separate motion systems (M596/M606) are currently blocked.
3. What does the E-stop cut?
4. A sample file from the slicer, to test the checker against. If it names the tool radius or sheet thickness in comments, the setup page can compare them.
5. RRF version, expansion board model, and `config.g` when it exists.
6. Real travel limits and feed limits. Axis directions are settled (see `CONTEXT.md`); the CAD is `ADAM_SIM.sc` on the owner's computer.
7. Calibration station: which parts are missing, which points the tools touch, and how its sensors are read.
8. A command line for the real machine, like the one in the simulation? It was left out on purpose so far (phase 2). It would need the same limits as jogging on every line.
9. Where each axis homes. The simulation's default homing scripts assume endstops at the low end of X, Y, U and V and at the retracted end of Z and W.
