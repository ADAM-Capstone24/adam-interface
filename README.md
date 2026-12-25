# adam-interface

Web interface for ADAM, a double-sided incremental sheet forming machine. It runs on a Raspberry Pi and talks to the machine's Duet 3 6XD, which does all motion control.

Watch the machine, jog and home it, upload G-code, have it checked, and run it.

> Tested against a simulated Duet only. The Stop button is a software stop; use the physical E-stop in an emergency.

## Try it without a machine
Needs Python 3.11 or newer. In PowerShell:

```powershell
python -m venv .venv
.venv\Scripts\python -m pip install -r requirements-dev.txt
.venv\Scripts\python -m adam --demo
```

Open http://localhost:8080 and log in with any name and the password `demo`.

## Use it with a Duet
1. Create `config/local.toml` with the Duet's address: a `[duet]` section containing `url` and, if set, `password`.
2. Run `python -m adam set-password` once to choose the operator password.
3. Run `python -m adam`.

Check every value marked PLACEHOLDER in `config/machine.toml` first.

Project background is in `docs/CONTEXT.md`, design and roadmap in `docs/PLAN.md`.
