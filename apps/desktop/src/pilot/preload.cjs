const { contextBridge, ipcRenderer } = require('electron')
function subscribe(topic) {
  return callback => {
    const listener = (_event, ...args) => callback(...args)
    ipcRenderer.on(topic, listener)
    return () => ipcRenderer.removeListener(topic, listener)
  }
}
if (location.hostname === 'clarvy-pilot' && location.protocol === 'app:' && window === window.top && process.isMainFrame !== false) {
  const call = op => (...args) => ipcRenderer.send('pilot:action', op, ...args)
  const bridge = location.pathname === '/ui/bar.html' ? {
    onState: subscribe('pilot:state'), onRecorder: subscribe('pilot:recorder'),
    mode: call('mode'), model: call('model'), send: call('send'), select: call('select'), voice: call('voice'), continuous: call('continuous'),
    audio: call('audio'), stop: call('stop'), close: call('close'), resize: call('resize'),
    drag: call('drag'), forget: call('forget'),
  } : { onOverlay: subscribe('pilot:overlay') }
  contextBridge.exposeInMainWorld('pilot', bridge)
}
