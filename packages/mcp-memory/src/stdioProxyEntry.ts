#!/usr/bin/env node
// Bundle entry for dist/oc-memory-proxy.cjs — see stdioProxy.ts. Side effects live here only.
import { runStdioProxyMain } from './stdioProxy.js'

runStdioProxyMain()
