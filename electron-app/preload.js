// What the website can ask of the app: start Google sign-in in the browser, and use the cameras and
// the mixer plugged into this Mac (Camera Control → This Mac)
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('laApp', {
  signIn: () => ipcRenderer.invoke('la:sign-in'),
  mac: {
    state: venue => ipcRenderer.invoke('la:mac-state', venue),
    link: l => ipcRenderer.invoke('la:mac-link', l),
    kick: () => ipcRenderer.invoke('la:mac-kick'),
    preview: (venue, slotId) => ipcRenderer.invoke('la:mac-preview', venue, slotId),
    unlink: (venue, slotId, decline) => ipcRenderer.invoke('la:mac-unlink', venue, slotId, !!decline),
    onChange: cb => { ipcRenderer.on('la:mac-changed', () => cb()) },
  },
  // Long forms rendered on this Mac (Apply watermark on a 4K long form): start now, and this Mac's name
  render: {
    now: () => ipcRenderer.invoke('la:render-now'),
    device: () => ipcRenderer.invoke('la:render-device'),
  },
})
