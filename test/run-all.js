// node --test spawns one child process per file for isolation, which breaks
// under this environment's Git-Bash/MSYS layer (it mis-builds the child
// process command line). Importing the test files directly, in one process,
// sidesteps that: node:test still registers and reports every test the same
// way, it just does not fork a subprocess to do it.
import "./registry.test.js";
import "./naming.test.js";
import "./playlist.test.js";
import "./backup.test.js";
import "./secrets.test.js";
import "./offsite.test.js";
import "./server.test.js";
import "./dirigera.test.js";
import "./ecowitt.test.js";
import "./smartbridge.test.js";
import "./run-polling-adapter.test.js";
import "./mdns.test.js";
import "./dns-adapter.test.js";
import "./log.test.js";
import "./display-fields.test.js";
import "./usb-windows-adapter.test.js";
import "./bluetooth-windows-adapter.test.js";
import "./proxy-adapter.test.js";
import "./decode-temperature-measurement.test.js";
import "./decode-weight-measurement.test.js";
import "./decode-bthome.test.js";
import "./decode-mibeacon.test.js";
import "./decode-atc-pvvx.test.js";
import "./ble-gatt-proxy-adapter.test.js";
import "./rf433-adapter.test.js";
import "./ble-ignore.test.js";
import "./identity-resolver.test.js";
import "./serial-ignore.test.js";
import "./serial-windows-adapter.test.js";
