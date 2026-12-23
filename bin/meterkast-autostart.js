#!/usr/bin/env node
// Starts meterkastd when you sign in to Windows, via a Task Scheduler task
// for the current user (no admin rights needed):
//
//   npm run autostart -- install   create or update the task and start it now
//   npm run autostart -- restart   stop and start, e.g. after a playlist edit
//   npm run autostart -- stop      stop until restart or the next sign-in
//   npm run autostart -- remove    stop and delete the task
//   npm run autostart -- status    show the task and whether the daemon runs
//
// The task runs `meterkast-autostart.js run` in a hidden console: that
// starts the daemon the way `npm start` does, appends its output to
// meterkastd.log, and starts it again a minute after any exit.
//
// Stop-ScheduledTask alone only ends conhost and leaves node running, so
// stopping also ends the process tree below `run`. A daemon started by hand
// with `npm start` is left alone.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, openSync, closeSync } from "node:fs";
import { fileURLToPath } from "node:url";

const TASK_NAME = "meterkast-dns daemon";
const RESTART_DELAY_MS = 60_000;
const repoDir = fileURLToPath(new URL("..", import.meta.url));
const logPath = fileURLToPath(new URL("../meterkastd.log", import.meta.url));

function runDaemon() {
  const note = (text) => appendFileSync(logPath, `${new Date().toISOString()} autostart: ${text}\n`);
  note("starting meterkastd");
  const out = openSync(logPath, "a");
  const args = ["--env-file-if-exists=.env", "bin/meterkastd.js"];
  const child = spawn(process.execPath, args, { cwd: repoDir, stdio: ["ignore", out, out], windowsHide: true });
  closeSync(out);
  let ended = false;
  const again = (reason) => {
    if (ended) return; // "error" and "exit" can both fire
    ended = true;
    note(`${reason}, starting again in ${RESTART_DELAY_MS / 1000} s`);
    setTimeout(runDaemon, RESTART_DELAY_MS);
  };
  child.on("error", (error) => again(`could not start: ${error.message}`));
  child.on("exit", (code, signal) => again(`meterkastd exited (${signal ?? `code ${code}`})`));
}

// Values travel as environment variables, never spliced into the script.
function powershell(script) {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, MK_TASK: TASK_NAME, MK_REPO: repoDir },
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || "PowerShell failed").trim());
  return result.stdout.trim();
}

const FUNCTIONS = `
$ErrorActionPreference = 'Stop';
function Get-Runner {
  @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -like '*bin\\meterkast-autostart.js run*' }) }
function Stop-Daemon {
  Stop-ScheduledTask -TaskName $env:MK_TASK;
  foreach ($p in Get-Runner) { taskkill.exe /PID $p.ProcessId /T /F | Out-Null } }
function Test-Task { [bool](Get-ScheduledTask -TaskName $env:MK_TASK -ErrorAction SilentlyContinue) }
`;

const COMMANDS = {
  install: `
$me = "$env:USERDOMAIN\\$env:USERNAME";
$action = New-ScheduledTaskAction -Execute 'conhost.exe' -WorkingDirectory $env:MK_REPO -Argument '--headless node bin\\meterkast-autostart.js run';
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $me;
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1);
$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited;
if (Test-Task) { Stop-Daemon }
Register-ScheduledTask -TaskName $env:MK_TASK -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null;
Start-ScheduledTask -TaskName $env:MK_TASK;
'installed and started'`,
  restart: `
if (-not (Test-Task)) { throw 'not installed, run: npm run autostart -- install' }
Stop-Daemon; Start-ScheduledTask -TaskName $env:MK_TASK; 'restarted'`,
  stop: `if (Test-Task) { Stop-Daemon; 'stopped' } else { 'not installed' }`,
  remove: `
if (Test-Task) { Stop-Daemon; Unregister-ScheduledTask -TaskName $env:MK_TASK -Confirm:$false; 'removed' }
else { 'not installed' }`,
  status: `
if (-not (Test-Task)) { 'not installed' } else {
  $run = if (@(Get-Runner).Count) { 'running' } else { 'not running' };
  "installed, $run, last started $((Get-ScheduledTaskInfo -TaskName $env:MK_TASK).LastRunTime)" }`,
};

const command = process.argv[2];
if (command === "run") {
  runDaemon();
} else if (process.platform !== "win32") {
  console.error("autostart uses Windows Task Scheduler; elsewhere use e.g. a systemd unit for `npm start`");
  process.exitCode = 1;
} else if (!Object.hasOwn(COMMANDS, command ?? "")) {
  console.error(`Usage: npm run autostart -- ${Object.keys(COMMANDS).join(" | ")}`);
  process.exitCode = 1;
} else {
  try {
    console.log(`${TASK_NAME}: ${powershell(FUNCTIONS + COMMANDS[command])}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
