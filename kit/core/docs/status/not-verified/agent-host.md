# Agent host

Hermes: its scheduler and message delivery are not exercised by kit tests. Claude Code: one
real session through its driver in a clean room (`../verified/clean-room-autopilot-claude-code.md`); its
rate-limit stop is tested only against a stand-in. Codex: driver tested against a stand-in CLI and one small
real session (a one-file commit), no real autopilot job. OS timers: files and calendars checked by tests
(`systemd-analyze calendar`); one real systemd timer ran one job through the host runner with a placeholder agent CLI
(`../verified/host-runner-os-timers-systemd.md`); real launchd jobs ran a timed command and a kept-alive process on
macOS (`../verified/host-on-macos-launchd.md`). No real cron install has run a job yet, and no timer has started a real
agent session.
