; Homes every axis. G28 and the Home button run this file.
; Assumed moves: the endstops of the real machine are not known yet.
G21
G91                                         ; distances, not positions
G1 H1 Z300 W-300 F3000                      ; both tools clear of the sheet first
G1 H1 X-600 Y-800 U-600 V-800               ; each axis stops at its own endstop
G90
G1 X0 Y0 U0 V0                              ; front-left corner of the forming area
