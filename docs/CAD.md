# Preparing the machine's 3D model

> **Replaced.** This was the first plan, for exporting from Onshape. The model is now made from SolidCraft with one command: see [cad-export.md](cad-export.md). Kept for its notes on tools and simple shapes.

The simulator moves the real CAD model from G-code positions. Export the whole machine as **one file, `machine.glb`**, from one Part Studio with one global origin. The name of each part says which group it belongs to, and the group says how it moves.

Tools are **not** in this file. They are added in the interface, see below.

## Name every part by its group

| Name starts with | Colour | Parts | Moves with |
|---|---|---|---|
| `frame_` | grey | Everything that never moves, except the sheet holder | nothing |
| `clamp_` | green | Sheet holder and clamps | nothing |
| `top_y_` | dark blue | X beam and all that is fixed to it | Y |
| `top_x_` | light blue | Z beam and all that is fixed to it | Y, X |
| `top_z_` | purple | What goes up and down with the tool: slide, tool holder, load cell | Y, X, Z |
| `bottom_v_` | red | U beam | V |
| `bottom_u_` | orange | W beam | V, U |
| `bottom_w_` | yellow | What goes up and down with the bottom tool | V, U, W |

Examples: `top_y_beam`, `top_y_motor_left`, `clamp_bar_front`.

Give all parts of a group exactly the same colour, and use that colour for no other group. It is the backup: if the export drops the names, the colours still tell the groups apart.

To decide where a part goes, ask: "if only this axis moves, does the part move?"

## Position when exporting
1. Pose the model with **all six axes at machine zero**: X0 Y0 Z0 U0 V0 W0. If that is awkward, any pose works as long as all six values are written down.
2. Best origin: X0 Y0 at the machine's zero corner, height 0 at the middle of the sheet.
3. Leave the tools and the sheet out of the export.

## Exporting from Onshape
1. Select all machine parts, right-click, **Export**.
2. Format **GLB**, resolution **Coarse**.
3. Leave **Y axis up** and **compression** off.
4. Save it as `machine.glb`.

**Send a rough version early,** even with only a few blocks per group. It shows whether names, colours, scale and direction survive the export, before the detailed work is done.

## Model it for speed
Drawing and collision checking want different things.

**Collisions: build from simple solid blocks.** The check wraps each part in a simple box or cylinder, so each part should already be close to one.
- **Do not merge a ring or an L into one part.** Wrapped in a box, a one-piece clamp ring has no opening, and every job would "collide". Model it as four bars that touch. The same goes for the frame and for C- or L-shaped brackets.
- Keep touching parts as separate parts (in Onshape, **New** rather than **Add**).
- Cover a motor, a rail with its carriage, or a cable chain with one plain block of its outer size.
- When unsure, make a shape slightly too big, never too small.
- Aim for about 5-20 parts per group. The bars around the clamp opening and the tool holders deserve true dimensions; the outer frame does not.

**Drawing: few curved surfaces.** Phones and laptops draw this live, and curves cost the most.
- Leave out screws, nuts, washers, belts, cables, threads, engraved text, small holes and small fillets.
- Model an extrusion as a plain bar, without its slots.
- Aim for under 5 MB in total.

## Tools
The gantries stay the same while tools change, so tools are a list in the interface, not CAD. The simulator draws each one from its numbers, which is also more exact for collisions than a mesh.

The model needs one fixed **mounting point** per side: the place where every tool seats, on the axis of the tool holder. A tool is then described from that point:

| Value | Meaning |
|---|---|
| Name | "Ball 10 mm, short" |
| Tip shape | Ball or flat |
| Tip diameter | mm |
| Shank diameter | mm |
| Length | mm, from the mounting point to the tip. **This is what gives each tool its own zero** |

A tool with an unusual shape can still get its own GLB later.

## Also needed, in text
| What | Example |
|---|---|
| The pose in the file, if not all zero | X0 Y0 Z40 U0 V0 W40 |
| Positive direction of each axis, standing in front | X+ right, Y+ back, Z+ up |
| Travel of each axis | X 0 to 300 |
| Top and bottom mounting points at that pose, from the global origin | X 0, Y 0, height 95 |
| Where the sheet sits: height, and clamp opening | height 0, 300 x 300 mm |
