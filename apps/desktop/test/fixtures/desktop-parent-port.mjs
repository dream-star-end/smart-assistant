// Stand-in for Electron's utilityProcess parentPort in the standalone Node
// first-turn test. Only the test runner imports this; never shipped in ASAR.
import { EventEmitter } from 'node:events'
const port = new EventEmitter()
port.postMessage = data => process.send(data)
process.on('message', data => port.emit('message', { data }))
process.parentPort = port
