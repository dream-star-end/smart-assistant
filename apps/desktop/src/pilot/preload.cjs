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
    editing: call('editing'), send: call('send'), voice: call('voice'),
    audio: call('audio'), stop: call('stop'), close: call('close'), resize: call('resize'),
    drag: call('drag'),
  } : { onOverlay: subscribe('pilot:overlay') }
  contextBridge.exposeInMainWorld('pilot', bridge)
}
