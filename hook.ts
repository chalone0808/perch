#!/usr/bin/env bun
// Compatibility shim for hook commands installed before the src/ move. New installs point at
// src/hook.ts directly; both paths run the same dispatcher.
import './src/hook.ts'
