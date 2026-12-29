# adam-interface

Web interface for ADAM, a double-sided incremental sheet forming machine. It runs on a Raspberry Pi and talks to the machine's Duet 3 6XD, which does all motion control.

Watch the machine, jog and home it, upload G-code, have it checked, and run it. Try G-code on a 3D model of the machine first ([docs/SIMULATION.md](docs/SIMULATION.md)).

> Tested against a simulated Duet only. The Stop button is a software stop; use the physical E-stop in an emergency.

## Install on a Raspberry Pi
On a Pi running Raspberry Pi OS Lite (64-bit):

```
curl -fsSL https://raw.githubusercontent.com/ADAM-Capstone24/adam-interface/main/install.sh | sudo bash
```

Then open `http://<the Pi's hostname>.local` on the same network. Run it on as many Pis as you like: each is independent and keeps its own settings.

**Starting from nothing?** [docs/SETUP.md](docs/SETUP.md) covers the router, SD card, install, Duet connection, updates and troubleshooting.

## Try it on your own computer
No Pi or machine needed, just Python 3.11 or newer. In PowerShell:

```powershell
git clone https://github.com/ADAM-Capstone24/adam-interface.git
cd adam-interface
python -m venv .venv
.venv\Scripts\python -m pip install -r requirements-dev.txt
.venv\Scripts\python -m adam --demo
```

Open http://localhost:8080 and log in with any name and the password `demo`.

## Update and develop
Machines update from their own web page (**System > Update now**) to whatever is on `main`. [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) explains the path from a change on your computer to the machines.

Project background is in `docs/CONTEXT.md`, design and roadmap in `docs/PLAN.md`.
