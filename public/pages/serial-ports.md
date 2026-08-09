# Serial Ports

This machine's own local COM ports, friendly-named where possible --
built to answer one real, concrete annoyance: flashing one of several
physical `meterkast-proxy` ESP32 boards means first figuring out which COM
port Windows just assigned it, with a real, noisy virtual port cluttering
the list (this machine's own `Intel(R) Active Management Technology - SOL`,
COM3 -- present on many corporate laptops, will never be a real board).

No PowerShell, no native Node addon: the port list itself comes from
`reg query "HKLM\HARDWARE\DEVICEMAP\SERIALCOMM"` (a plain registry read,
always available, no friendly name); the friendly name next to it comes
from `wmic ... /format:csv` (Microsoft-deprecated and may not exist on a
future Windows -- best-effort enrichment only, so a port without a
friendly name still shows up, just with that column blank). Refreshes
automatically on load, no manual scan needed -- this is cheap, not a real
hub/cloud API call.

Click **Ignore** on a port you never want to see again (like the Intel SOL
one above) -- it moves into the collapsed "Ignored ports" section below,
where **Unignore** brings it back. This is completely separate from the
device playlist: a COM port is never a smart-home device this daemon
polls, and the blacklist lives in its own small `serial-ignore.toml` file
so a click here never touches `device-playlist.toml`'s own hand-annotated
content.

```datatable
{"serialPorts": true, "endpoint": "/serial-ports", "columns": ["comPort", "friendlyName", "devicePath"]}
```
