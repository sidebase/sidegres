#!/usr/bin/env node
import { reexecWithLargerStack } from './stack.ts'

// Before loading the CLI: on success this process is replaced.
reexecWithLargerStack()
await import('./cli.ts')
