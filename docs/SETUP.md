# Set up a machine

Do this once per machine. Each machine gets its own Raspberry Pi, which runs its own copy of the interface with its own name, password and files.

You need:
- Raspberry Pi 4 (a Pi 3 should work, more slowly), its power supply, and a microSD card of 16 GB or more
- The GL.iNet router, connected to the internet
- A computer with an SD card reader

## 1. Router
1. Connect the router's WAN port to your internet connection and power it on.
2. Join its Wi-Fi from your computer. The default name and password are on the router's label.
3. Open http://192.168.8.1, choose an admin password, and set your own Wi-Fi name and password. Write them down for step 2.
4. Leave **AP Isolation** off for this network, and do not use the guest network. Either one can stop devices from seeing each other.

One router can serve several machines.

## 2. SD card
1. Install [Raspberry Pi Imager](https://www.raspberrypi.com/software/), version 2.0.6 or newer.
2. Choose your Pi model, then **Raspberry Pi OS (other) > Raspberry Pi OS Lite (64-bit)**, then your SD card. Everything on the card is erased.
3. Fill in the customisation pages:

| Setting | Value |
|---|---|
| Hostname | `adam-1` for the first machine, `adam-2` for the second, and so on. This becomes the web address, so it must be unique |
| Username and password | Your choice; used to log in to the Pi, not the web page |
| Wi-Fi | The router's Wi-Fi name and password, and your country |
| SSH | On, with password authentication |

4. Write the card, put it in the Pi and power it on. The first start takes a few minutes.

## 3. Install
On a computer joined to the router's Wi-Fi, open a terminal (PowerShell on Windows). Replace `pi` with the username you chose:

```
ssh pi@adam-1.local
```

Answer `yes` to the first question, then enter the Pi's password. Now run:

```
curl -fsSL https://raw.githubusercontent.com/ADAM-Capstone24/adam-interface/main/install.sh | sudo bash
```

It asks for:
- **Name** shown at the top of the page
- **Duet address.** Press Enter if there is no Duet yet: you get a simulated one to try everything with
- **Operator password**, needed to move the machine or run jobs. Watching needs no password

## 4. Open it
On any phone or computer on the same Wi-Fi, open **http://adam-1.local**. Type the `http://`, or the browser may search instead.

The interface starts by itself whenever the Pi has power.

## 5. Connect the Duet (when the machine is ready)
1. Connect the Duet to one of the router's LAN ports with an Ethernet cable. The Pi stays on the router's Wi-Fi, or uses another LAN port; there is no cable between the Pi and the Duet. If the router has no LAN port left and you want the Pi on a cable, add a small network switch. The expansion boards connect to the Duet's CAN socket, not to the router.
2. Open http://192.168.8.1, find the Duet in the **Clients** list, and reserve its IP address so that it never changes. Older router firmware has this under **Network > LAN**. Restart the Duet afterwards.
3. On the machine's web page, log in, take control, open **System** and press **Find Duet**. Press **Use** next to yours, and enter its password if it has one. If the search does not find it, use **Enter address**. From then on the Pi connects by itself, and refuses another Duet that answers at the same address.

   The Duet needs its network switched on in `config.g`: `M552 P0.0.0.0 S1` and `M586 P0 S1`. The address can also be set with `sudo adam-interface settings`, in the `[duet]` lines; the latest change counts.

4. **Before moving anything**, set this machine's measured limits with `sudo adam-interface settings`. The defaults are placeholders. Add one block per axis that differs:

```toml
[[axes]]
letter = "X"
min = 0
max = 295
```

5. Set a password on the Duet (`M551` in its `config.g`), then connect to it again under **System** with that password. Without one, anyone on the Wi-Fi can bypass this interface.

## 6. Camera (optional)
Plug a USB camera into the Pi and open the Control page. Nothing has to be set up. The camera must support MJPEG, as nearly all USB webcams do; the ribbon-cable Pi cameras are not supported.

It is on only while someone has the Control page open, and anyone on the network can watch, as with the rest of the page. Four people can watch at once (`max_viewers`); people who are logged in are never refused. Size and speed are under `[camera]` in the settings; the defaults are in `config/machine.toml`. The picture is passed on as it comes, so a larger one costs the Pi little but the network a lot: 1920 x 1080 at 15 pictures a second takes roughly 30 Mbit/s for each person watching. Keep the default 1280 x 720 on Wi-Fi, and use 1080p only with the Pi on a cable.

The camera also takes one photo at the start and one at the end of each print, shown under History. Photos of the newest 300 prints are kept.

## Update a machine
On the machine's web page, log in, take control, and open **System > Check for updates > Update now**. The Pi downloads the new version from GitHub, so the router needs internet access at that moment.

- It works only while the machine is idle.
- Settings, files and the password are kept. Everyone has to log in again.
- If the new version does not start, the previous one is put back and the page says so.
- If the power goes off during an update, the Pi puts the previous version back when it starts again. It may need internet for that. This protects updates made after this feature was installed.
- Each machine is updated on its own, so you can try a new version on one before the others.

## Everyday commands
Nothing here is needed day to day; the web page covers it. Run these on the Pi, over SSH:

| Command | What it does |
|---|---|
| `sudo adam-interface update` | The same as the Update button |
| `sudo adam-interface update my-branch` | Tries a test branch on this Pi. `update main` goes back |
| `sudo adam-interface settings` | Edits this machine's settings, then restarts |
| `sudo adam-interface password` | Changes the operator password |
| `adam-interface status` | Shows whether it is running |
| `adam-interface logs` | Shows recent messages |

Use the update command only between jobs. Unlike the button, it does not check whether the machine is busy.

## If something does not work

| Problem | Try |
|---|---|
| `adam-1.local` is not found | Check that you are on the router's Wi-Fi, then use the Pi's IP address from the router's Clients list. Some phones do not support `.local` names |
| The Pi is not in the Clients list | The Wi-Fi details in Imager were probably wrong. Write the card again, or connect the Pi to the router by Ethernet |
| SSH warns that the host identification changed | Expected after rewriting the card. Run `ssh-keygen -R adam-1.local`, then connect again |
| The page says the Duet is not reachable | Check its cable and its address in the router's Clients list |
| An update failed | The page shows why. For details, run `journalctl -u adam-interface-update` on the Pi |
| The page does not open | Run `adam-interface logs` on the Pi |

## Where things are on the Pi

| Path | Contents |
|---|---|
| `/opt/adam-interface` | The software. Replaced by updates; do not edit |
| `/etc/adam-interface/local.toml` | This machine's settings |
| `/var/lib/adam-interface` | Uploaded files, photos, log, `setup.json` (sheet), password (stored as a hash) and `calibration.json` for the 3D model |
