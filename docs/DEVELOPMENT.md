# Develop on a computer, update the machines

```
your computer  --push-->  GitHub (main)  --Update button-->  each Pi
```

Machines install whatever is on `main`. Nothing changes on a machine until someone presses **Update now** there.

## Make a change
1. Start from the latest version, on a new branch:

```
git switch main
git pull
git switch -c my-change
```

2. Work against the simulated Duet at http://localhost:8080 (password `demo`):

```powershell
.venv\Scripts\python -m adam --demo
```

Changes to files in `adam/web/` appear when you reload the page. Restart the command after changing Python files.

3. Run the tests:

```powershell
.venv\Scripts\python -m pytest -q -n 4
```

4. Commit, push, and open a pull request. **Merge it only when you would run it on a real machine.**

## Change the 3D model
Edit the CAD, run one command, and merge the result like any other change. See [cad-export.md](cad-export.md) for the steps and [SIMULATION.md](SIMULATION.md) for how the page works.

## Update the 3D library
Rarely needed. `adam/web/vendor/three.js` is three.js bundled into one file, so machines need no build step. To rebuild it, on a computer with Node, put these lines in `entry.js`:

```js
export * from "three";
export { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
export { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
```

Then run `npm i three esbuild` and `npx esbuild entry.js --bundle --minify --format=esm --outfile=three.js`.

## Release it
1. Merge the pull request into `main`.
2. On one machine's page: **System > Check for updates > Update now**. Try it there first.
3. Do the same on the other machines.

To try a branch on a Pi before merging, run `sudo adam-interface update my-change` on it over SSH, and `sudo adam-interface update main` to go back.

## Undo a release
A version that does not start is undone automatically. If it starts but misbehaves, revert its pull request on GitHub, merge the revert, and update again.

## Who can change `main`
An update runs code from `main` with admin rights on every Pi. Protect the branch on GitHub (Settings > Branches) so that changes need a pull request, and keep write access to people you trust.
