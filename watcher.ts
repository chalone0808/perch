#!/usr/bin/env bun
// Compatibility shim: the old client's `perch update` restarts the watcher through this path.
// src/watcher.ts decides whether it was launched as the watcher or merely imported.
import './src/watcher.ts'
