#!/usr/bin/env bun
// Compatibility shim. Installs updated in place still invoke this path (the `perch` wrapper and
// the old watcher's restart), and older hook files may too. The client lives in src/.
import './src/perch.ts'
