// The one place that decides how a window is driven: as a web page, through UI Automation, or by
// what is on screen. A rule about one kind of window belongs here, not at the step that met it.
export const tidy=s=>String(s??'').normalize('NFKC').trim().replace(/\s+/g,' ')
export const norm=s=>tidy(s).toLowerCase()
export const secret=c=>c.password || c.isPassword || c.hasPassword || /password/i.test(c.inputType)
// An inferred label names an input that UIA left unnamed. It never replaces c.name.
export const titleOf=c=>c.name?.trim() ? c.name : c.label??c.name
export const protectedValue=c=>secret(c) || c.sensitive || c.isSensitive || c.protected || c.redacted || c.isRedacted ||
  c.value==='[redacted]' || c.type==='Edit' && /\bpassword\b/i.test(titleOf(c))
export const fresh=c=>!c.changed && !c.stale
export const writableDocument=(c,win)=>c.type==='Document' && !c.readOnly &&
  (c.writable===true || (/^notepad(?:\.exe)?$/i.test(win.app) && c.writable!==false))
export const captionRow=c=>['Window','Dialog'].includes(c.type) && !c.invoke && !c.invokable && !c.writable && !protectedValue(c)

export const appName=name=>norm(name).replace(/\.exe$/,'')
export const appAliases=new Map([['calculator','calc'],['calculatorapp','calc'],['edge','msedge'],
  ['microsoft edge','msedge'],['google chrome','chrome'],['file explorer','explorer']])
export const canonical=name=>appAliases.get(appName(name))??appName(name)
export const processName=w=>canonical(appName(w.app)==='applicationframehost'?w.contentApp:w.app??w.contentApp)
// Web content keeps the strict input rules. So does an app that was never identified.
export const browserApp=/^(?:chrome|msedge|msedgewebview2|firefox|brave|opera|vivaldi|chromium|arc|iexplore|librewolf|waterfox|zen|thorium|tor|palemoon|seamonkey|duckduckgo|comet|dia|atlas|electron)$/
export const webClass=/^(?:chrome_|cef|mozilla|ieframe|internet explorer|webview)/i
export const nativeApp=w=>!!processName(w) && !browserApp.test(processName(w)) && !webClass.test(w.className??'')
// Only a scan that saw the whole window can show that something is not there. One pane or region cannot.
export const cut=view=>!!(view.changed || view.pruned || view.timedOut || view.visibleCut || view.partial && view.visibleCut===undefined)
// Weaker than cut: rows that are only offscreen, or in a frame that cannot be read, are missing
// too. What is seen counts, but what is not seen proves nothing.
export const incomplete=view=>!!(cut(view) || view.partial || view.offscreenCut)
export const webDocument=(win,view)=>view.controls.some(c=>c.type==='Document' && !writableDocument(c,win))
export const nativeView=(win,view)=>!!view && nativeApp(win) && !cut(view) && !webDocument(win,view)

// Rows that every window has, whatever is inside it. They say nothing about its content.
export const frameRow=c=>captionRow(c) || c.type==='TitleBar' ||
  c.type==='Button' && /^(?:close|minimi[sz]e|maximi[sz]e|restore(?: down)?)$/.test(norm(c.name)) ||
  ['MenuBar','MenuItem','Button'].includes(c.type) && norm(c.name)==='system'
// web: a browser, a page inside an app, or an app that was never identified. The strict rules hold.
// vision: a whole view of a native window that shows its frame and nothing else.
// uia: any other native window. A view that is not whole never proves that rows are missing.
export function surfaceMode(win,view,{weak=false}={}) {
  if(!win || !view) return 'unread'
  if(!nativeApp(win) || webDocument(win,view)) return 'web'
  return !weak && !incomplete(view) && view.controls.every(c=>fresh(c) && frameRow(c)) ? 'vision' : 'uia'
}
