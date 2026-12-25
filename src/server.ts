#!/usr/bin/env node
import { start } from './mcp.js'
import { errorJSON } from './api.js'

start(process.argv.slice(2)).catch((error) => {
  console.error(errorJSON(error))
  process.exitCode = 1
})
