# ADAM Interface

Web interface, hosted on a Raspberry Pi, for a double-sided incremental sheet metal forming machine (mechatronics capstone). Replaces Duet Web Control for users.

**Status:** phases 1-3 of `docs/PLAN.md` work against a simulated Duet. It is installed on a real Pi (`adam.local`), but has not run with a real Duet; the machine is expected around late January 2027.

## Read first
- `docs/CONTEXT.md`: machine facts and requirements, as stated by the owner
- `docs/PLAN.md`: architecture, build phases, open questions, facts still to verify

## Rules set by the owner
- The Duet does all motion control. The Pi is only a bridge between users, files and the Duet.
- Do not reuse or fork Duet Web Control.
- Target a Pi 4B, but keep it light enough for a Pi 3.
- The camera must not stream or encode when nobody is watching.
- Anyone on the network may watch without logging in. A viewer limit protects the Pi (owner agreed it can exceed 4); operators and the HMI are never refused.
- G-code comes finished from a slicer on a PC. Do not build slicing here.
- The HMI is on hold; work on the web interface. It will be a separate page with only the controls and what is necessary: no camera, simulator or preview (`docs/PLAN.md`, phase 10).
- UI: clean, fairly minimal, easy to understand.
- Record important information in these files so any later session or agent can resume.

## Commands (Windows; on the Pi use `.venv/bin/python`)
- Demo with a simulated Duet: `.venv/Scripts/python -m adam --demo` (password `demo`, this computer only)
- Tests: `.venv/Scripts/python -m pytest -q -n 4`

## Code map
- `adam/duet.py` Duet HTTP client; `adam/fake_duet.py` simulated Duet
- `adam/finder.py` finds Duets on the network and stores the chosen one; `adam/camera.py` and `adam/web/camera.js` the camera view
- `adam/duet_config.py` limits and speeds from the Duet's `config.g`, for the simulation; its text may hold a password, so never store or send it
- `adam/control.py` every rule about what may be sent, by whom, when
- `adam/checker.py` G-code file check; raise `VERSION` when its rules change
- `adam/prepare.py` setup before a print and which collision result counts; `adam/web/print.js` that page
- `adam/part.py` the formed sheet from the tool path, `adam/web/part.js` its 3D view; `adam/preview.py` pictures of other files; `docs/cad-export.md` how the CAD becomes the 3D model
- `adam/library.py` stored files, print history and log; `adam/app.py` web server
- `adam/web/` plain HTML/CSS/JS. No build step, no Node, no CDN: it must work offline
- `adam/web/sim/` the Simulation page: `sim.js` scene and page, `gcode.js` G-code to positions, `precise.js` collision test on the real shapes (`collide.js` the simple one used while loading), `check.js` the same test for a whole file in a worker, `form.js` how the sheet bends (geometry only) and `sheet.js` drawing it, `guide.js` command list and examples, `model/` files made from the CAD by `tools/cad/export_sim.py` (never edit by hand). `docs/SIMULATION.md` explains it
- `site/` and `tools/build_site.py` the online simulator, published to GitHub Pages from `main`; it shares `adam/web/sim/` and `ui.js`, so keep both working
- `adam/homing.py` homing scripts for the model (defaults in `adam/homing/`); `adam/web/sim/cad.js` outlines, cut-open views and view cube
- `adam/durable.py` how files are stored so a power cut cannot damage them; use it for every file the service writes
- `adam/simulation.py` calibration of the 3D model, stored per machine in the data folder. `adam/web/vendor/three.js` is a bundled library
- `config/machine.toml` defaults for every machine; `config/local.toml` (untracked) or `ADAM_CONFIG` for one machine's values
- `install.sh` installs and updates a Pi; `deploy/` systemd unit and the `adam-interface` command; `docs/SETUP.md` the guide for people
- `adam/updates.py` update check and request; root does the work through `deploy/adam-interface-update.*`. `docs/DEVELOPMENT.md` describes the release flow

## Invariants
- Stop is never blocked by login, control, or an open dialog.
- The file check blocks what it cannot understand; it never guesses.
- One repository serves many machines: nothing specific to one machine is committed, and updates never touch its settings or data.
- Machines update from `main`, so `main` must always be fit to run. A version that does not start is rolled back; keep `/api/update` reporting `commit`, since `install.sh` relies on it.
- The web service has no admin rights. It may only leave a request file, whose contents root must never read.
- A print needs a current collision check for this file, setup and start position. Collisions it found can be accepted by typing the phrase, for that one check only; nothing else can. The test runs in the browser and the Pi only checks that the result belongs to them: say so, never that the Pi tested the shapes.
- What a collision result depends on must be part of the key in `adam/prepare.py`.
- The Simulation page never sends anything to the Duet. Its calibration changes the model only, not jog or file limits.
- One machine frame everywhere: zero at the front-left of the forming area on the clamp plate surface; right, back and up positive for both sides, so pressing down is negative Z.

## Keeping these files current
When a decision is made or an open question is answered, update `docs/PLAN.md` in the same change. Owner-stated facts go in `docs/CONTEXT.md`; do not mix in assumptions.
