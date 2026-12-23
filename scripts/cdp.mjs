// Ghost Mode v2. One owned Chrome with a disposable profile, driven over the
// DevTools protocol. Every click and keystroke is an event inside that browser,
// so the host mouse, keyboard and clipboard are never touched. Only a change of
// tabs can raise a browser that has a window.
//
// It can have several tabs, and one of them is active. Every step works on that one. A tab
// that the page opened is under the same rules from before its first script.
//
// With open({cdpUrl}) it is a guest in a browser that runs already, on this computer only.
// The same rules hold there, and close only hangs up: that browser, its tabs and its profile stay.
//
// Security invariants:
// - Only http, https and about:blank are ever navigated to, also by a link, a form,
//   a redirect, a script or a new tab.
// - The profile is a new directory, which close deletes. With persistent:true it is one that
//   only SlopDive uses, and it keeps its logins. A real browser profile is always refused.
// - A password never leaves the page. Other private fields are redacted before
//   a result or an error leaves this module, and block a screenshot.
// - Page text is data. A label only binds to a control that the caller named. A
//   label that commits something (Buy, Delete, Publish) also needs allowCommit:true
//   and its exact visible text. The page is held to that label at the press itself.
// - A guest cannot know what a page did before it came. A password that was turned into
//   plain text by then is only private if its label or its autocomplete says so.
//
// Failures throw an Error with a code. attempted:true and uncertain:true mean that
// input may have reached the page. Look again. Never just repeat the step. A select
// that nothing on the page confirms returns ok:false with the same two marks.

import {execFile,spawn,spawnSync} from 'node:child_process'
import {closeSync,constants,existsSync,lstatSync,mkdirSync,mkdtempSync,openSync,readdirSync,realpathSync,rmSync,statSync} from 'node:fs'
import {rm} from 'node:fs/promises'
import http from 'node:http'
import {createServer} from 'node:net'
import {homedir,tmpdir} from 'node:os'
import {dirname,isAbsolute,join,parse,relative,resolve} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {protectedValue,redactCodes} from './web-surface.mjs'
import {isCommitText} from './workflow-jit.mjs'

const world='__slopCdp', binding='__slopCdpPress'
const fail=(code,message,extra)=>Object.assign(Error(message),{code,...extra})
const round=ms=>Math.round(ms*100)/100
const whole=(x,min,max)=>Number.isSafeInteger(x) && x>=min && x<=max

// These three also run in the page, so that both sides judge by the same rule.
const tidy=s=>String(s??'').normalize('NFKC')
  .replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g,' ').replace(/\s+/g,' ').trim()
const norm=s=>tidy(s).toLowerCase().replace(/["`\u2018\u2019\u201c\u201d]/g,"'")
// An allowlist, so file:, chrome:, edge:, javascript:, data:, blob:, mailto: and
// view-source: all fail without being named.
const permitted=raw=>{
  let url
  try { url=new URL(raw) } catch { return false }
  return (/^https?:$/.test(url.protocol) || url.href==='about:blank') && !url.username && !url.password
}

// ---------------------------------------------------------------- locations

export function findChromeExecutable(env=process.env) {
  const chrome='Google/Chrome/Application/chrome.exe', edge='Microsoft/Edge/Application/msedge.exe'
  const roots=[env.ProgramFiles,env['ProgramFiles(x86)'],env.ProgramW6432,env.LOCALAPPDATA].filter(Boolean)
  const paths=[env.CHROME_PATH,...[chrome,edge].flatMap(app=>roots.map(root=>join(root,app)))]
  return paths.find(path=>path && statSync(path,{throwIfNoEntry:false})?.isFile())??null
}

const realProfile=/[\\/](?:Google[\\/]Chrome[^\\/]*|Microsoft[\\/]Edge[^\\/]*|Chromium|BraveSoftware[\\/][^\\/]+)[\\/]User Data(?:[\\/]|$)/i
const profileName=/^slop-cdp-(\d+)-\w+$/

// A persistent profile holds logins, so its path has stricter rules than one that is thrown away.
const slopHome=()=>join(homedir(),'.slop'), lockName='slop-cdp.lock'
// Only trusted code or the environment names the directory. A macro can only ask for persistence.
function persistentDir(profileDir,env) {
  if(profileDir!==undefined) return profileDir
  if(!env.SLOP_CDP_PROFILE) return join(slopHome(),'cdp-profile')
  if(!isAbsolute(env.SLOP_CDP_PROFILE)) throw fail('invalid','SLOP_CDP_PROFILE must be an absolute path.')
  return env.SLOP_CDP_PROFILE
}
// Returns the real path. Nothing on the way may be a link, a junction, a mount point or a drive
// letter that stands for a directory, so that no alias can lead into the profile of a person.
function dedicated(raw) {
  const refuse=why=>fail('invalid','The persistent profile '+why)
  if(process.platform!=='win32') throw fail('unsupported','A persistent profile needs Windows.')
  // Only a shell knows ~. Here it would put the logins into the current directory.
  if(!label(raw) || raw.startsWith('~')) throw refuse('needs a path.')
  const path=resolve(raw), {root}=parse(path), parts=path.slice(root.length).split('\\').filter(Boolean)
  if(!/^[a-z]:\\$/i.test(root) || !parts.length) throw refuse('must be a directory on a local drive.')
  // Windows drops a dot or a space at the end of a name, and Node does not. Chrome would then
  // open another directory than the one that is checked here.
  if(parts.some(part=>/[. ]$|[<>:"|?*\x00-\x1f]/.test(part))) throw refuse('is not a plain directory path.')
  let real=root, exists=true
  try {
    for(const part of ['',...parts]) {
      const next=join(real,part), info=exists ? lstatSync(next,{throwIfNoEntry:false}) : undefined
      if(!info) { exists=false; real=next; continue }
      if(info.isSymbolicLink()) throw refuse('must not lead through a link or a junction.')
      if(!info.isDirectory()) throw refuse('must be a directory.')
      // The system knows the long name of a short one. Any other place means an alias.
      const found=realpathSync.native(next)
      if((part ? dirname(found) : found).toLowerCase()!==real.toLowerCase()) throw refuse('must not lead through a mount point or a mapped drive.')
      real=found
    }
    if(/\\User Data(?:\\|$)/i.test(real)) throw refuse('must not be inside a real browser profile.')
    // Chrome makes no links in here. One of a person could lead to the data of a real browser.
    for(const dir of [real,join(real,'Default')])
      if(existsSync(dir) && readdirSync(dir,{withFileTypes:true}).some(entry=>entry.isSymbolicLink())) throw refuse('must not contain a link or a junction.')
    // Elsewhere, files that are not ours can be a browser profile in a place that no rule here knows.
    const own=relative(slopHome(),real), inside=!!own && !isAbsolute(own) && !/^\.\.(?:\\|$)/.test(own)
    if(!inside && exists && !existsSync(join(real,lockName)) && readdirSync(real).length)
      throw refuse('must be new, empty or made by SlopDive, unless it is inside ~/.slop.')
  } catch(e) { throw e.code==='invalid' ? e : refuse('cannot be checked: '+(e.code??e.message)) }
  return real
}
const inUse=()=>fail('PROFILE_IN_USE','Another browser is using the persistent profile. Close it first, or work without persistent.')
// Chrome holds this file for as long as it uses a profile, also when a person started it.
function unused(profile) {
  try { closeSync(openSync(join(profile,'lockfile'),'r+')); return true }
  catch(e) { return e.code==='ENOENT' }
}

function allowedUrl(raw) {
  if(typeof raw!=='string' || !permitted(raw)) throw fail('blocked_url','Only http, https and about:blank URLs without credentials are allowed.')
  return new URL(raw).href
}

// ---------------------------------------------------------------- redaction

const cardNumber=/(?<!\d)\d(?:[ \t\u00a0\u202f-]?\d){12,18}(?!\d)/g
const clean=text=>typeof text==='string' ? redactCodes(text.replace(cardNumber,'[redacted]')) : text
const secretParam=/^(?:token|code|key|api_?key|auth|session|sig|signature|secret|password|access_token|id_token|refresh_token|state)$/i
function publicUrl(raw) {
  let url
  try { url=new URL(raw) } catch { return '' }
  if(!/^https?:$/.test(url.protocol)) return url.protocol==='about:' ? url.href : url.protocol
  const secrets=[...new Set(url.searchParams.keys())].filter(key=>secretParam.test(key))
  const leaky=/(?:token|code|secret|password)=/i.test(url.hash)
  // Rewrite only when needed, because searchParams re-encodes the whole query.
  if(!secrets.length && !leaky && !url.username && !url.password) return url.href
  url.username=url.password=''
  for(const key of secrets) url.searchParams.set(key,'[redacted]')
  if(leaky) url.hash=''
  return url.href.replaceAll('%5Bredacted%5D','[redacted]')
}

const fieldTypes=new Set(['Edit','ComboBox'])
// The page already withholds a password. This applies the label rules shared with
// the UIA surface, and is the only way a row leaves this module.
function presentRow({sensitive,...row},control) {
  const out={control,...row,name:clean(row.name)}
  for(const key of ['label','placeholder','value']) if(row[key]!==undefined) out[key]=clean(row[key])
  if(row.options) out.options=row.options.map(clean)
  if(row.password) return Object.assign(out,{value:'[redacted]',hasPassword:true})
  if(sensitive || fieldTypes.has(row.type) && protectedValue(row)) return Object.assign(out,{value:'[redacted]',sensitive:true})
  return out
}

// ---------------------------------------------------------------- page side

// Serialized into an isolated world of every document, before its first script. The
// page cannot see or patch it, and it gets the browser's own value setters instead of
// the ones that React installs on each input. Outside itself it may only refer to
// tidy, norm and permitted, which are sent along.
function pageLibrary({world,binding,rootEvent,strict}) {
  // The top document looks after every frame that it can read, from the start of that frame.
  if(self!==top) { try { top[world]?.adopt(self) } catch { /* It belongs to another site. */ } return }
  if(self[world]) return
  const now=()=>performance.now()
  const problem=(code,message,extra)=>Object.assign(Error(message),{code,...extra})
  const squash=s=>norm(s).replace(/ /g,'')
  const hush=new Set(['script','style','noscript','template','head','title'])
  const types={button:'Button',link:'Hyperlink',textbox:'Edit',searchbox:'Edit',spinbutton:'Edit',combobox:'ComboBox',
    listbox:'List',option:'ListItem',checkbox:'CheckBox',switch:'CheckBox',radio:'RadioButton',tab:'TabItem',
    menuitem:'MenuItem',menuitemcheckbox:'MenuItem',menuitemradio:'MenuItem',treeitem:'TreeItem',slider:'Slider',
    dialog:'Dialog',alertdialog:'Dialog',generic:'Button'}
  const roleAlias={edit:'textbox',input:'textbox',hyperlink:'link',listitem:'option',tabitem:'tab',radiobutton:'radio',
    splitbutton:'button',dropdown:'combobox',select:'combobox'}
  const optionRoles=new Set(['option','menuitem','menuitemcheckbox','menuitemradio','treeitem'])
  const labelledByContent=new Set(['button','link','option','checkbox','switch','radio','tab','menuitem',
    'menuitemcheckbox','menuitemradio','treeitem','generic'])
  const setOnly=new Set(['date','time','month','week','datetime-local','color','range'])
  const notText=new Set(['hidden','checkbox','radio','button','submit','reset','image','file'])
  const interactive='a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=option],[role=tab],'+
    '[role=menuitem],[role=checkbox],[role=radio],[role=switch],[role=combobox],[contenteditable=true],[tabindex="0"]'

  // Handles for controls. A handle dies with its element, and is never reused.
  const ids=new WeakMap(), refs=new Map(), wasPassword=new WeakSet()
  let issued=0, room=4000
  function idOf(el) {
    let id=ids.get(el)
    if(!id) ids.set(el,id=++issued)
    // An element that was away while the table was cleared has its number still, and needs its way back.
    if(!refs.has(id)) {
      refs.set(id,new WeakRef(el))
      if(refs.size>room) {
        for(const [key,ref] of refs) if(!ref.deref()?.isConnected && key!==id) refs.delete(key)
        // What is left is on the page. The next look is only due when the table has doubled, so a big
        // page does not pay for one with every control, and what is gone never outnumbers this.
        room=Math.max(4000,refs.size*2)
      }
    }
    return id
  }
  function byId(id) {
    const el=refs.get(id)?.deref()
    if(!el?.isConnected) throw problem('stale','That control is gone. Take a new snapshot.')
    return el
  }

  // Shadow roots, also closed ones, and same-origin frames are part of the page. A frame
  // with a document that navigate would refuse, such as a blob:, is as foreign as another site.
  // Until a frame has loaded, it shows an empty document that is not its content.
  const closed=new WeakMap()
  const shadowOf=el=>el.shadowRoot??closed.get(el)??null
  const innerDoc=el=>{
    let doc=null
    try { doc=el.contentDocument } catch { /* It belongs to another site. */ }
    if(!doc?.documentElement || doc.URL==='about:blank' && /^https?:/.test(el.src)) return null
    return permitted(doc.URL) || /^about:/.test(doc.URL) ? doc : null
  }
  const isFrame=el=>el.localName==='iframe' || el.localName==='frame'
  const opaque=el=>['iframe','frame','fencedframe','object','embed'].includes(el.localName) && !innerDoc(el)
  const outerFrame=doc=>{ try { return doc?.defaultView?.frameElement??null } catch { return null } }
  const up=n=>n.assignedSlot??n.parentElement??n.getRootNode().host??outerFrame(n.ownerDocument)
  const within=(el,box)=>{ for(let n=el;n;n=up(n)) if(n===box) return true; return false }
  const offsetOf=doc=>{
    let x=0, y=0
    for(let f=outerFrame(doc);f;f=outerFrame(f.ownerDocument)) {
      const r=f.getBoundingClientRect()
      x+=r.x+f.clientLeft; y+=r.y+f.clientTop
    }
    return {x,y}
  }
  const visible=el=>{
    if(!el.checkVisibility({opacityProperty:true,visibilityProperty:true})) return false
    const r=el.getBoundingClientRect()
    if(r.width<=0 || r.height<=0) return false
    // A closed panel can hide its content with a height of zero.
    for(let n=el;n && n!==el.ownerDocument.body;n=up(n)) {
      const style=getComputedStyle(n)
      if(n!==el && style.overflowX!=='visible' && !/^(?:inline|contents)$/.test(style.display) && (n.offsetWidth<1 || n.offsetHeight<1)) return false
      if(style.position==='fixed') break
    }
    return true
  }

  // The clock of the last DOM change. Input also moves it, so that "calm" always
  // covers the time in which the page can react to that input.
  let changedAt=now()
  const wakers=new Set(), observed=new WeakSet()
  const wake=()=>{ for(const run of [...wakers]) run() }
  // An inline style is animation. It can reveal a match, but it is not new content.
  const observer=new MutationObserver(records=>{
    if(records.some(r=>r.type!=='attributes' || r.attributeName!=='style')) changedAt=now()
    wake()
  })
  // "Show password" turns the field into plain text. It stays a password here.
  const unmasked=new MutationObserver(records=>{ for(const r of records) if(/^password$/i.test(r.oldValue)) wasPassword.add(r.target) })
  const guarded=new WeakSet()
  function guardPasswords(root) {
    if(guarded.has(root)) return
    guarded.add(root)
    unmasked.observe(root,{subtree:true,attributeFilter:['type'],attributeOldValue:true})
  }
  function watch(root) {
    if(observed.has(root)) return
    observed.add(root)
    guardPasswords(root)
    observer.observe(root,{subtree:true,childList:true,characterData:true,attributes:true})
  }
  watch(document)
  const touch=()=>{ changedAt=now() }
  const nextChange=ms=>new Promise(done=>{
    const finish=()=>{ clearTimeout(timer); wakers.delete(finish); done() }
    const timer=setTimeout(finish,ms)
    wakers.add(finish)
  })
  const nextFrame=()=>new Promise(done=>{ const timer=setTimeout(done,60); requestAnimationFrame(()=>{ clearTimeout(timer); done() }) })

  function roots() {
    const found=[]
    const add=root=>{
      found.push(root)
      watch(root)
      for(const el of root.querySelectorAll('*')) {
        if(shadowOf(el)) add(shadowOf(el))
        else if(isFrame(el)) { const doc=innerDoc(el); if(doc && visible(el)) add(doc) }
      }
    }
    add(document)
    return found
  }
  function active() {
    let el=document.activeElement
    for(;;) {
      const inner=el && (shadowOf(el)?.activeElement??(isFrame(el) ? innerDoc(el)?.activeElement : null))
      if(!inner) return el
      el=inner
    }
  }

  // ------------------------------------------------------------ names

  function textOf(el,skip) {
    let out=''
    const add=node=>{
      const slotted=node.localName==='slot' ? node.assignedNodes() : []
      for(const c of shadowOf(node)?.childNodes??(slotted.length ? slotted : node.childNodes)) {
        if(out.length>400) return
        if(c.nodeType===3) { out+=c.data; continue }
        if(c.nodeType!==1 || c===skip || hush.has(c.localName) || c.getAttribute('aria-hidden')==='true' ||
          ['input','select','textarea'].includes(c.localName)) continue
        const style=getComputedStyle(c)
        if(style.display==='none' || style.visibility==='hidden') continue
        const gap=/^(?:inline|contents)/.test(style.display) ? '' : ' '
        const alt=c.getAttribute('aria-label')||(c.localName==='img' ? c.alt : c.localName==='svg' ? c.querySelector('title')?.textContent : '')
        out+=gap
        if(alt) out+=' '+alt+' '
        else if(c.localName!=='svg') add(c)
        out+=gap
      }
    }
    add(el)
    return tidy(out)
  }
  const referenced=(el,attr)=>(el.getAttribute(attr)??'').split(/\s+/).filter(Boolean)
    .map(id=>el.getRootNode().getElementById?.(id)??el.ownerDocument.getElementById(id)).filter(Boolean)
  function nameOf(el,role) {
    const input=el.localName==='input' ? el.type : ''
    const sources=[
      ()=>referenced(el,'aria-labelledby').map(e=>textOf(e)||e.getAttribute('aria-label')||'').join(' '),
      ()=>el.getAttribute('aria-label'),
      ()=>[...el.labels??[]].map(l=>textOf(l,el)).join(' '),
      ()=>['button','submit','reset'].includes(input) ? el.value||({submit:'Submit',reset:'Reset'})[input] : el.getAttribute('alt'),
      ()=>labelledByContent.has(role) ? textOf(el) : '',
      ()=>types[role]==='Dialog' ? textOf(el.querySelector('h1,h2,h3,[role=heading]')??document.createElement('i')) : '',
      ()=>el.getAttribute('title'),
      ()=>el.getAttribute('placeholder')||el.getAttribute('aria-placeholder')
    ]
    for(const source of sources) { const name=tidy(source()); if(name) return name }
    return ''
  }
  // Text just before an unnamed field. It is a hint, and never becomes the name.
  function nearbyLabel(el) {
    for(let n=el,level=0;n && level<3;n=n.parentElement,level++) {
      const before=n.previousElementSibling
      if(!before) continue
      const text=before.matches(interactive) || before.querySelector(interactive) ? '' : textOf(before)
      return text.length<=80 ? text : ''
    }
    return ''
  }

  // ------------------------------------------------------------ controls

  function roleOf(el) {
    const explicit=(el.getAttribute('role')??'').toLowerCase().split(/\s+/).find(r=>r!=='generic' && types[r])
    if(explicit) return explicit
    switch(el.localName) {
      case 'a': case 'area': return el.hasAttribute('href') ? 'link' : null
      case 'button': case 'summary': return 'button'
      case 'select': return el.multiple || el.size>1 ? 'listbox' : 'combobox'
      case 'textarea': return 'textbox'
      case 'dialog': return el.open ? 'dialog' : null
      case 'input': return ({hidden:null,checkbox:'checkbox',radio:'radio',button:'button',submit:'button',reset:'button',
        image:'button',file:'button',range:'slider',number:'spinbutton',search:'searchbox'})[el.type]??
        (el.type==='hidden' ? null : el.hasAttribute('list') ? 'combobox' : 'textbox')
    }
    return el.isContentEditable && !el.parentElement?.isContentEditable ? 'textbox' : null
  }
  const isEditor=el=>el.isContentEditable && el.localName!=='input' && el.localName!=='textarea'
  const isField=el=>el.localName==='textarea' || el.localName==='input' && !notText.has(el.type) || isEditor(el)
  const isPassword=el=>{
    if(el.localName==='input' && (el.type==='password' || !['none','',undefined].includes(getComputedStyle(el).webkitTextSecurity))) wasPassword.add(el)
    return wasPassword.has(el)
  }
  const disabled=el=>{
    if(el.matches(':disabled')) return true
    for(let n=el;n;n=up(n)) if(n.inert || n.getAttribute('aria-disabled')==='true') return true
    return false
  }
  // What a dropdown says is selected, in its value and in its accessible label.
  const readings=el=>[shownValue(el,'combobox'),el.getAttribute('aria-label')].map(norm)
  // The value that a person sees. Never call this for a password.
  function shownValue(el,role) {
    if(el.localName==='select') return [...el.selectedOptions].map(o=>tidy(o.label)).join(', ')
    if(role==='slider' || role==='spinbutton') return el.getAttribute('aria-valuetext')??el.value??el.getAttribute('aria-valuenow')??''
    if(el.localName==='input' || el.localName==='textarea') return el.value
    if(role!=='combobox') return el.innerText??''
    const inner=el.querySelector('input:not([type=hidden])')
    return inner ? isPassword(inner) ? '' : inner.value : textOf(el)
  }
  function describe(el,role=roleOf(el)??'generic') {
    const type=types[role], box=labelBox(el)??el.getBoundingClientRect(), at=offsetOf(el.ownerDocument)
    const row={type,role,name:nameOf(el,role),enabled:!disabled(el)}
    row.x=Math.round(box.x+box.width/2+at.x)
    row.y=Math.round(box.y+box.height/2+at.y)
    row.bounds={x:Math.round(box.x+at.x),y:Math.round(box.y+at.y),w:Math.round(box.width),h:Math.round(box.height)}
    const aria=name=>el.getAttribute('aria-'+name), field=isField(el)
    if(!row.enabled) row.disabled=true
    if(field || role==='combobox' || el.localName==='select') {
      if(!row.name) { const label=nearbyLabel(el); if(label) row.label=label }
      const hint=tidy(el.getAttribute('placeholder')??aria('placeholder'))
      if(hint && hint!==row.name) row.placeholder=hint.slice(0,120)
      if(isPassword(el)) row.password=true
      else {
        const value=String(shownValue(el,role))
        row.value=value.slice(0,400)
        if(value.length>400) row.valueCut=true
        if(/\b(?:cc-(?:number|csc|exp)|current-password|new-password|one-time-code)\b/.test(el.getAttribute('autocomplete')??'')) row.sensitive=true
      }
      if(el.localName==='input') row.inputType=el.type
      if(el.readOnly || aria('readonly')==='true') row.readOnly=true
      if(el.localName==='textarea' || isEditor(el)) row.multiline=true
      if(el.required || aria('required')==='true') row.required=true
      if(aria('invalid')==='true') row.invalid=true
      if(el.localName==='select') {
        row.options=[...el.options].slice(0,25).map(o=>tidy(o.label).slice(0,80))
        if(el.options.length>25) row.optionsCut=true
      }
    } else if(role==='slider') row.value=String(shownValue(el,role)).slice(0,80)
    if(role==='checkbox' || role==='switch' || role==='menuitemcheckbox' || aria('pressed')!==null) {
      const on=el.localName==='input' ? el.indeterminate ? 'mixed' : String(el.checked) : aria('checked')??aria('pressed')
      row.toggle=on==='true' ? 'On' : on==='mixed' ? 'Indeterminate' : 'Off'
      row.checked=on==='true'
    }
    if(role==='radio' || role==='menuitemradio') row.selected=row.checked=el.localName==='input' ? el.checked : aria('checked')==='true'
    else if(aria('selected')!==null) row.selected=aria('selected')==='true'
    const expanded=aria('expanded')
    if(expanded!==null) row.expanded=expanded==='true'
    else if(el.localName==='summary') row.expanded=!!el.parentElement?.open
    if(aria('haspopup') && aria('haspopup')!=='false') row.hasPopup=true
    if(el===active()) row.focused=true
    const key=el.id||el.getAttribute('data-testid')
    if(key && key.length<=80) row.automationId=key
    return row
  }
  // Styled checkboxes hide the real input. Its label is what a person clicks.
  function labelBox(el) {
    if(el.localName!=='input' || !['checkbox','radio','file'].includes(el.type)) return null
    const r=el.getBoundingClientRect()
    if(r.width>4 && r.height>4 && el.checkVisibility({opacityProperty:true,visibilityProperty:true})) return null
    const label=[...el.labels??[]].find(visible)
    return label ? label.getBoundingClientRect() : null
  }

  // One walk of the composed tree in reading order.
  // all also walks what is hidden from assistive technology, since a picture shows it.
  function survey({text=false,textLimit=20000,all=false}={}) {
    const rows=[], lines=[]
    let line='', size=0, textCut=false, foreign=0, modal=null, hasPassword=false
    const flush=()=>{
      const t=tidy(line)
      line=''
      if(!t || textCut) return
      size+=t.length+1
      if(size>textLimit) textCut=true
      else lines.push(t)
    }
    const meet=(a,b)=>{ const x=Math.max(a.x,b.x), y=Math.max(a.y,b.y); return {x,y,r:Math.min(a.r,b.r),b:Math.min(a.b,b.b)} }
    const empty=c=>c.r-c.x<1 || c.b-c.y<1
    const edges=r=>({x:r.x,y:r.y,r:r.right,b:r.bottom})
    const keep=(el,role,clip,at,label)=>{
      const r=label ? label.getBoundingClientRect() : labelBox(el)??el.getBoundingClientRect()
      const dialog=types[role]==='Dialog'
      if(!dialog && (r.width<1 || r.height<1)) return
      const row=describe(el,role)
      if(label) Object.assign(row,{x:Math.round(r.x+r.width/2+at.x),y:Math.round(r.y+r.height/2+at.y),
        bounds:{x:Math.round(r.x+at.x),y:Math.round(r.y+at.y),w:Math.round(r.width),h:Math.round(r.height)}})
      const box=meet(clip,edges(r))
      // The frame, not only this document, can hide a control.
      const seen=meet({x:box.x+at.x,y:box.y+at.y,r:box.r+at.x,b:box.b+at.y},{x:0,y:0,r:innerWidth,b:innerHeight})
      if(!dialog && empty(seen)) row.offscreen=true
      if(row.password) hasPassword=true
      if(dialog && (el.getAttribute('aria-modal')==='true' || el.matches(':modal'))) modal={el,name:row.name||'dialog'}
      rows.push({el,row})
    }
    const visit=(node,ctx)=>{
      if(node.nodeType===3) { if(text && ctx.shown && ctx.readable) line+=node.data; return }
      if(node.nodeType!==1 || hush.has(node.localName)) return
      const tag=node.localName
      if(!all && (node.getAttribute('aria-hidden')==='true' || node.inert)) return
      const style=getComputedStyle(node), {display}=style
      if(display==='none') return
      const own={...ctx,clear:ctx.clear || style.opacity==='0'}
      if(style.position==='fixed') Object.assign(own,{clip:ctx.view,collapsed:false})
      const shown=own.shown=style.visibility==='visible' && !own.clear && !own.collapsed
      const block=!/^(?:inline|contents|table-cell)/.test(display)
      if(text) { if(block) flush(); else if(display==='table-cell') line+=' ' }
      if(tag==='br') return flush()
      if(isFrame(node)) {
        const r=node.getBoundingClientRect(), doc=innerDoc(node)
        if(!shown || r.width<10 || r.height<10) return
        if(!doc) { foreign++; return }
        const at={x:ctx.at.x+r.x+node.clientLeft,y:ctx.at.y+r.y+node.clientTop}
        const view={x:0,y:0,r:node.clientWidth,b:node.clientHeight}
        watch(doc)
        flush()
        visit(doc.documentElement,{...own,at,view,clip:view,pointer:false,inside:false})
        return flush()
      }
      const role=roleOf(node)
      const picker=tag==='input' && ['checkbox','radio','file'].includes(node.type)
      if(role && (shown || picker && !own.collapsed && labelBox(node))) keep(node,role,own.clip,ctx.at)
      else if(tag==='label' && shown && node.control?.localName==='input' && ['checkbox','radio','file'].includes(node.control.type) &&
        getComputedStyle(node.control).display==='none') keep(node.control,roleOf(node.control),own.clip,ctx.at,node)
      else if(shown && !role && !ctx.inside && tag!=='label' && tag!=='body' && tag!=='html' &&
        (style.cursor==='pointer' && !ctx.pointer || node.hasAttribute('onclick') || node.getAttribute('tabindex')==='0' && !node.hasAttribute('role')) &&
        !node.querySelector(interactive)) {
        const name=nameOf(node,'generic')
        if(name.length<=120 && (name || tag==='svg' || tag==='img' || node.querySelector('svg,img'))) keep(node,'generic',own.clip,ctx.at)
      }
      own.pointer=style.cursor==='pointer'
      if(role && types[role]!=='Dialog' && role!=='listbox') own.inside=true
      // The value of a field belongs to its row, where the redaction rules apply.
      if(isField(node)) own.readable=false
      if(tag!=='svg' && tag!=='select' && tag!=='textarea' && tag!=='input') {
        if(style.overflowX!=='visible' && !/^(?:inline|contents)$/.test(display) && tag!=='body' && tag!=='html') {
          // A closed panel hides its content. A pane that is scrolled away does not.
          const box=edges(node.getBoundingClientRect())
          own.clip=meet(own.clip,box)
          if(empty(box)) { own.collapsed=true; own.shown=false }
        }
        const slotted=tag==='slot' ? node.assignedNodes() : []
        if(shadowOf(node)) watch(shadowOf(node))
        for(const child of shadowOf(node)?.childNodes??(slotted.length ? slotted : node.childNodes)) visit(child,own)
      }
      if(text) { if(block) flush(); else if(display==='table-cell') line+=' ' }
    }
    const view={x:0,y:0,r:innerWidth,b:innerHeight}
    if(document.body) visit(document.body,{at:{x:0,y:0},view,clip:view,clear:false,collapsed:false,shown:true,readable:true,inside:false,pointer:false})
    flush()
    return {rows,lines,textCut,foreign,modal,hasPassword}
  }

  // ------------------------------------------------------------ targeting

  const wordChar=/[\p{L}\p{N}]/u
  function phrase(text,part) {
    for(let i=text.indexOf(part);i>=0;i=text.indexOf(part,i+1))
      if(!wordChar.test(text[i-1]??'') && !wordChar.test(text[i+part.length]??'')) return true
    return false
  }
  // 1 is the name, 2 another exact label of the same control, 3 a whole phrase inside one.
  function tierOf(row,wanted,exact) {
    const name=norm(row.name)
    if(name===wanted) return 1
    const others=[row.label,row.placeholder,row.role==='combobox' && !row.password && !row.sensitive ? row.value : ''].map(norm)
    if(others.includes(wanted)) return 2
    return !exact && (phrase(name,wanted) || phrase(others[0],wanted)) ? 3 : 0
  }
  function sameRole(row,wanted) {
    const w=norm(wanted), role=roleAlias[w]??w
    return row.role===role || norm(row.type)===w || role==='textbox' && row.type==='Edit' || role==='checkbox' && row.role==='switch'
  }
  const opensList=row=>['combobox','listbox','button','generic','menuitem'].includes(row.role)
  const inner=(el,want)=>want==='fill' && !isField(el) ? [el.control,...el.querySelectorAll('input,textarea,[contenteditable]')].find(e=>e && isField(e))??el : el

  // A control or a selector names the element. A role or a label that came with it must still be true.
  function hold(found,{role,target,exact}={}) {
    const {row}=found
    if(role!==undefined && !sameRole(row,role)) throw problem('stale','That control is now a '+row.role+', not a '+tidy(role)+'. Take a new snapshot.')
    if(target!==undefined && ![target].flat().some(t=>tierOf(row,norm(t),exact || Array.isArray(target))))
      throw problem('stale','That control is now "'+row.name+'", not "'+[target].flat().map(tidy).join('" or "')+'". Take a new snapshot.')
    return found
  }
  function locate({control,selector,target,role,exact,expect,want='click'}) {
    if(control!==undefined) { const el=inner(byId(control),want); return hold({el,row:describe(el),tier:1},expect) }
    if(selector!==undefined) {
      let hits
      try { hits=roots().flatMap(root=>[...root.querySelectorAll(selector)]) }
      catch { throw problem('invalid','Invalid CSS selector '+selector) }
      const el=hits.find(e=>visible(e) || labelBox(e))
      if(!el) throw problem('not_found',hits.length ? 'Selector '+selector+' matches only hidden elements' : 'Nothing matches selector '+selector)
      const found=inner(el,want)
      return hold({el:found,row:describe(found),tier:1},expect)
    }
    const {rows,modal}=survey()
    const pool=rows.filter(({el,row})=>(role===undefined || sameRole(row,role)) &&
      (want==='fill' ? isField(inner(el,want)) : want==='select' ? opensList(row) : true))
    for(const wanted of [target].flat().map(norm).filter(Boolean)) {
      const ranked=pool.map(p=>({...p,tier:tierOf(p.row,wanted,exact || Array.isArray(target))})).filter(p=>p.tier)
      const best=Math.min(...ranked.map(p=>p.tier))
      let hits=ranked.filter(p=>p.tier===best)
      // Each rule only breaks a tie. None can turn a mismatch into a match.
      const rules=[p=>!modal || within(p.el,modal.el),p=>p.row.enabled,p=>want!=='select' || p.row.role==='combobox',p=>!p.row.offscreen,
        p=>!hits.some(o=>o!==p && within(o.el,p.el)),p=>probe(p.el).ok]
      for(const rule of rules) { if(hits.length<2) break; const left=hits.filter(rule); if(left.length) hits=left }
      if(hits.length>1) throw problem('ambiguous','Ambiguous target "'+tidy(wanted)+'": '+hits.length+' matches. Pass control, role or selector.',
        {candidates:hits.slice(0,8).map(({el,row})=>({id:idOf(el),role:row.role,name:row.name,x:row.x,y:row.y}))})
      if(hits.length) { const el=inner(hits[0].el,want); return {...hits[0],el} }
      if(want==='click' && role===undefined) {
        // Plain text with a click handler has no role to find it by.
        const [el,...more]=textHits(wanted,{whole:true})
        if(more.length) throw problem('ambiguous','Ambiguous target "'+tidy(wanted)+'": '+(more.length+1)+' matches. Pass a selector.')
        if(el) return {el,row:{...describe(el,'generic'),name:textOf(el)},tier:1}
      }
    }
    throw problem('not_found','No '+(want==='fill' ? 'editable field' : want==='select' ? 'dropdown' : 'control')+' matches "'+[target].flat().join('" or "')+'"')
  }

  function deepHit(x,y) {
    let doc=document
    for(;;) {
      let el=doc.elementFromPoint(x,y)
      while(el && shadowOf(el)) { const next=shadowOf(el).elementFromPoint(x,y); if(!next || next===el) break; el=next }
      const next=el && isFrame(el) ? innerDoc(el) : null
      if(!next) return el
      const r=el.getBoundingClientRect()
      x-=r.x+el.clientLeft; y-=r.y+el.clientTop
      doc=next
    }
  }
  const reaches=(el,hit)=>!!hit && (within(hit,el) || [...el.labels??[]].some(l=>within(hit,l)))
  // A point where a click really arrives at the element, or what is in the way.
  function probe(el) {
    const at=offsetOf(el.ownerDocument), label=labelBox(el)
    const boxes=label ? [label] : [...el.getClientRects()].filter(r=>r.width>0 && r.height>0).slice(0,3)
    let blocker=null
    for(const b of boxes) {
      const x=Math.max(0,b.x+at.x), y=Math.max(0,b.y+at.y)
      const w=Math.min(innerWidth,b.right+at.x)-x, h=Math.min(innerHeight,b.bottom+at.y)-y
      if(w<=0 || h<=0) continue
      for(const [fx,fy] of [[.5,.5],[.25,.5],[.75,.5],[.5,.25],[.5,.75],[.1,.1],[.9,.9]]) {
        const p={x:Math.min(innerWidth-1,Math.round((x+w*fx)*10)/10),y:Math.min(innerHeight-1,Math.round((y+h*fy)*10)/10)}
        const hit=deepHit(p.x,p.y)
        if(reaches(el,hit)) return {ok:true,hit,...p}
        blocker??=hit
      }
    }
    return {ok:false,blocker}
  }
  async function aim(el,name) {
    let spot=probe(el)
    if(!spot.ok) {
      const anchor=labelBox(el) ? [...el.labels].find(visible) : el
      anchor.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'})
      await nextFrame()
      spot=probe(el)
    }
    if(spot.ok) return spot
    const by=spot.blocker
    throw by ? problem('covered','"'+name+'" is covered by '+(describe(by).name.slice(0,60) || '<'+by.localName+'>')) :
      problem('hidden','"'+name+'" has no visible area to click')
  }

  // ------------------------------------------------------------ the gate

  // The control that a press at this element works, which can be an ancestor or, for a
  // label, another element. Null when nothing there looks like a control.
  function ownerOf(hit) {
    let plain=null
    for(let n=hit;n?.nodeType===1 && n.localName!=='body' && n.localName!=='html';n=up(n)) {
      if(n.localName==='label' && n.control) return n.control
      const role=roleOf(n)
      if(role) return types[role]==='Dialog' || role==='listbox' ? plain : n
      if(n.hasAttribute('onclick') || n.getAttribute('tabindex')==='0' || getComputedStyle(n).cursor==='pointer') plain=n
      else if(plain) break
    }
    return plain
  }
  // What a person would say they are pressing: the accessible name and the text on it.
  function ownerInfo(hit) {
    const el=ownerOf(hit)
    if(!el) {
      const text=/^(?:body|html)$/.test(hit.localName) ? '' : textOf(hit)
      return {role:'none',name:'',visible:text.length>120 ? '' : text}
    }
    const role=roleOf(el)??'generic', name=nameOf(el,role), input=el.localName==='input'
    return {role,name,visible:input && /^(?:button|submit|reset)$/.test(el.type) ? tidy(el.value) || name : input || isField(el) || el.localName==='select' ? '' : textOf(el)}
  }
  const keyOf=({role,name,visible})=>JSON.stringify([role,norm(name),norm(visible)])

  // Whether a press at this element would open a URL that navigate would refuse.
  const barred=(raw,base)=>{ try { return !permitted(new URL(raw,base).href) } catch { return true } }
  function sendsAway(form,button) {
    // A field called "action" hides the property of its form, but not the attribute.
    const read=name=>button?.getAttribute('form'+name)??form.getAttribute(name)??''
    // Without an action the form goes to its own document, which has passed already.
    return !!read('action').trim() && read('method').toLowerCase()!=='dialog' && barred(read('action'),form.baseURI)
  }
  function strays(hit) {
    for(let n=hit;n?.nodeType===1 && n.localName!=='html';n=up(n)) {
      const href=n.localName==='a' || n.localName==='area' ? n.getAttribute('href')??n.getAttribute('xlink:href') : null
      if(href!==null) return barred(href,n.baseURI)
      const button=n.localName==='label' ? n.control : n
      if(button && submits(button)) return sendsAway(button.form,button)
    }
    return false
  }
  const submits=el=>!!el.form && (el.localName==='button' && el.type==='submit' || el.localName==='input' && /^(?:submit|image)$/.test(el.type))

  // Enter in a field presses the first submit button of its form, wherever that is.
  const defaultButton=form=>[...form.getRootNode().querySelectorAll('button,input')].find(el=>el.form===form && submits(el))
  const enterOwner=el=>{ const button=el.form && defaultButton(el.form); return button ? ownerInfo(button) : null }

  // Every press is armed with what it may land on. The gate runs before any listener of
  // the page. If the live target is no longer that, the page never learns of the press.
  // Without a window (strict) nobody else can press, so it also stops a press that was
  // meant for the document before this one. Where a person can press too, a document only
  // does that (braced) if it came while a step was under way, and until that step has asked.
  let landing=null, mute=false, off=false, braced=false
  function gate(e) {
    if(!e.isTrusted || off && !landing) return
    if(e.type==='pointerdown') {
      mute=true
      try { mute=landing ? !judge(e) : strict || braced } catch { landing.refused='moved' }
      if(!mute) self[binding]?.('')
    }
    if(mute) { e.preventDefault(); e.stopImmediatePropagation() }
  }
  // Keys go to whatever has the focus. In a document where no step has put it, they were meant
  // for the one before.
  let typing=false
  function keys(e) {
    if(e.isTrusted && !off && !typing && (strict || braced)) { e.preventDefault(); e.stopImmediatePropagation() }
  }
  function judge(e) {
    let hit=e.composedPath()[0]
    // The path ends at the host of a closed shadow root.
    while(closed.has(hit)) { const next=closed.get(hit).elementFromPoint(e.clientX,e.clientY); if(!next || next===hit) break; hit=next }
    const {el,key}=landing, same=keyOf(ownerInfo(hit))===key
    landing.seen=true
    // The window can have got another document since, see renew.
    if(page!==document) landing.refused='moved'
    // A hover can make the page render the same control again as a new element.
    else if(el && !reaches(el,hit) && !(same && !el.isConnected)) landing.refused='moved'
    else if(!same) landing.refused='changed'
    else if(strays(hit)) landing.refused='blocked_url'
    return !landing.refused
  }
  const steer=e=>{
    const {url,sameDocument}=e.destination
    if(off || sameDocument || permitted(url) || e.currentTarget!==navigation && /^about:/.test(url)) return
    e.preventDefault()
    denied.push(url)
  }
  let denied=[]
  // A frame or a shadow root can hide a password long before anyone looks at it. Whether it
  // is part of the visible page, and its changes count, is decided later.
  function adopt(view) {
    guardPasswords(view.document)
    // The page's own world announces each shadow root as it is made, see pageHook. Unlike the
    // window, this object keeps its listeners when the page calls document.open.
    view.performance.addEventListener(rootEvent,announced)
    for(const type of ['pointerdown','mousedown','pointerup','mouseup','click','auxclick','dblclick','contextmenu']) view.addEventListener(type,gate,true)
    for(const type of ['keydown','keypress','beforeinput']) view.addEventListener(type,keys,true)
    view.navigation?.addEventListener('navigate',steer)
  }
  function announced(e) {
    e.stopImmediatePropagation()
    const root=e.relatedTarget
    if(root?.localName==='input') guardPasswords(root.ownerDocument)
    if(!root?.host) return
    if(root.mode==='closed') closed.set(root.host,root)
    guardPasswords(root)
  }
  adopt(document.defaultView)

  // Check what a press at this spot would do, and hold the page to it. Without el the
  // caller asked for a point, so whatever has the same label there will do.
  function arm(hit,el) {
    if(opaque(hit)) throw problem('uninspectable','That point is inside a frame that cannot be read, so its label cannot be checked.')
    const owner=ownerInfo(hit), control=ownerOf(hit)??hit
    if([control,el].some(n=>n?.localName==='input' && n.type==='file')) throw problem('unsupported','File pickers are not available in this browser.')
    if(strays(hit)) throw problem('blocked_url','That opens another application or a blocked URL.')
    // document.open drops every listener of a window. Adding one again is free.
    adopt(hit.ownerDocument.defaultView)
    landing={el,key:keyOf(owner),seen:false,refused:''}
    mute=false
    touch()
    return owner
  }
  const brief=({el,row,tier})=>({id:idOf(el),name:row.name||row.label||row.placeholder||'',role:row.role,tier})

  // ------------------------------------------------------------ text

  // The smallest visible elements that show this text, even when it spans nodes.
  function textHits(target,{whole=false,first=false}={}) {
    const wanted=norm(target), tight=squash(target), hits=[]
    if(!tight) return hits
    for(const root of roots()) {
      const doc=root.ownerDocument??root, walker=doc.createTreeWalker(root,NodeFilter.SHOW_TEXT)
      const nodes=[], starts=[]
      let all=''
      for(let n=walker.nextNode();n;n=walker.nextNode()) {
        if(hush.has(n.parentElement?.localName) || n.parentElement?.localName==='textarea') continue
        const part=squash(n.data)
        if(part) { nodes.push(n); starts.push(all.length); all+=part }
      }
      const nodeAt=i=>{ let lo=0, hi=starts.length-1; while(lo<hi) { const m=(lo+hi+1)>>1; if(starts[m]<=i) lo=m; else hi=m-1 } return nodes[lo] }
      for(let i=all.indexOf(tight),n=0;i>=0 && n<200;i=all.indexOf(tight,i+1),n++) {
        const a=nodeAt(i), b=nodeAt(i+tight.length-1), range=doc.createRange()
        range.setStart(a,0)
        range.setEnd(b,b.length)
        const box=range.commonAncestorContainer, el=box.nodeType===1 ? box : box.parentElement
        if(!el || hits.includes(el) || !visible(el)) continue
        const shown=norm(el.innerText??el.textContent)
        if(whole ? shown!==wanted : !shown.includes(wanted)) continue
        hits.push(el)
        if(first) return hits
      }
    }
    return hits
  }

  // ------------------------------------------------------------ fields

  let editing=null
  const readField=el=>isEditor(el) ? el.innerText.replace(/[\u200b\ufeff]/g,'').replace(/\n$/,'') : el.value
  // Every character counts, unless the caller named a format. shows then lists the other
  // displays of the same value, and number allows a currency sign and grouped digits.
  function agrees(el,after,wanted,{shows,number}={}) {
    // How an editor breaks its lines is markup. What the lines say is not.
    const lines=s=>{ s=s.replace(/\r\n?/g,'\n'); return isEditor(el) ? s.replace(/\u00a0/g,' ').replace(/\n+/g,'\n').replace(/\n$/,'') : s }
    const single=el.localName==='input'
    if((single ? after : lines(after))===(single ? wanted : lines(wanted))) return 'exact'
    if(el.type==='color' && after===wanted.toLowerCase() || el.type==='range' && wanted.trim() && Number(after)===Number(wanted)) return 'exact'
    if(shows?.includes(after)) return 'formatted'
    const digits=number && /^(?:\p{Sc}|[A-Z]{3})?\s?(-?(?:\d+|\d{1,3}(?:[, \u00a0\u202f]\d{3})+)(?:\.\d+)?)\s?(?:\p{Sc}|[A-Z]{3})?$/u.exec(after)
    return digits && Number(digits[1].replace(/[, \u00a0\u202f]/g,''))===Number(wanted) ? 'formatted' : ''
  }
  function selectAll(el,replace) {
    if(isEditor(el)) {
      const selection=el.ownerDocument.defaultView.getSelection(), range=el.ownerDocument.createRange()
      range.selectNodeContents(el)
      if(!replace) range.collapse(false)
      selection.removeAllRanges()
      selection.addRange(range)
    } else {
      el.select()
      // Number and email fields have no caret API, but the selection can collapse to the end.
      if(!replace) el.ownerDocument.defaultView.getSelection().modify('move','forward','documentboundary')
    }
  }
  // The isolated world gets the browser's own setter, so React sees a real change.
  function setNative(el,value) {
    el.value=value
    el.dispatchEvent(new Event('input',{bubbles:true,composed:true}))
    el.dispatchEvent(new Event('change',{bubbles:true}))
  }

  // ------------------------------------------------------------ dropdowns

  let picking=null
  const optionSpot=(el,name,role,tier,{hit,x,y})=>{ picking.option=el; return {id:idOf(el),name,role,tier,x,y,owner:arm(hit,el)} }
  // The page can render a control again as a new element. It only counts if it is the one like it.
  function rerendered({name,role}) {
    const like=survey().rows.filter(({row})=>row.role===role && !!name && row.name===name)
    return like.length===1 ? like[0].el : null
  }
  function optionRank(rows,option) {
    const wanted=norm(option)
    const ranked=rows.map(({el,row})=>({el,row,tier:norm(row.name)===wanted ? 1 :
      norm(el.getAttribute('data-value')??el.getAttribute('value'))===wanted ? 2 : phrase(norm(row.name),wanted) ? 3 : 0})).filter(o=>o.tier)
    const best=Math.min(...ranked.map(o=>o.tier)), hits=ranked.filter(o=>o.tier===best)
    // A menu item that wraps an identical option is one choice.
    return hits.filter(h=>!hits.some(o=>o!==h && within(o.el,h.el)))
  }
  const listed=()=>survey().rows.filter(({el,row})=>optionRoles.has(row.role) && el.localName!=='option')
  function popupRows(rows) {
    const {trigger,before,wasOpen}=picking
    const owners=[trigger,...trigger.querySelectorAll('[aria-controls],[aria-owns]')]
    const popups=owners.flatMap(el=>[...referenced(el,'aria-controls'),...referenced(el,'aria-owns')])
    const owned=rows.filter(({el})=>popups.some(p=>within(el,p)) || within(el,trigger))
    if(owned.length) return owned
    return wasOpen ? rows : rows.filter(({el})=>!before.has(el))
  }
  function pageList(rows) {
    let box=rows[0]?.el
    while(box && !(box.scrollHeight>box.clientHeight+1 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box=up(box)
    if(!box || box===document.scrollingElement) return false
    const top=box.scrollTop
    touched=true
    // A virtual list can open in the middle, at the selected row. Search it from the top.
    box.scrollTop=picking.rewound ? top+Math.max(20,box.clientHeight*.8) : 0
    const moved=box.scrollTop!==top || !picking.rewound && box.scrollHeight>box.clientHeight+1
    picking.rewound=true
    return moved
  }
  function chooseNative(el,option,name) {
    const wanted=norm(option), all=[...el.options]
    const pick=test=>{ const hits=all.filter(test); return hits.length===1 ? hits[0] : hits.find(o=>o.selected)??(hits.length ? null : undefined) }
    let hit=pick(o=>norm(o.label)===wanted), tier=1
    // The value is internal. It says nothing about the label that a person would read.
    if(hit===undefined) { hit=pick(o=>norm(o.value)===wanted); tier=3 }
    if(hit===undefined) { hit=pick(o=>phrase(norm(o.label),wanted)); tier=3 }
    if(!hit) throw problem(hit===null ? 'ambiguous' : 'not_found',(hit===null ? 'Ambiguous option "' : 'No option "')+option+'" in "'+name+'"',
      {options:all.slice(0,25).map(o=>tidy(o.label))})
    if(hit.disabled || hit.parentElement.disabled) throw problem('disabled','Option "'+tidy(hit.label)+'" is disabled')
    return {hit,tier}
  }

  // ------------------------------------------------------------ scrolling

  const scrolls=(el,axis)=>{
    const [size,room,flow]=axis==='y' ? ['scrollHeight','clientHeight','overflowY'] : ['scrollWidth','clientWidth','overflowX']
    if(el[size]<=el[room]+1) return false
    const style=getComputedStyle(el)[flow]
    return el===el.ownerDocument.scrollingElement ? !/hidden|clip/.test(style) : /auto|scroll|overlay/.test(style)
  }
  function scroller(selector,axis) {
    if(selector!==undefined) {
      const {el}=locate({selector})
      for(let n=el;n;n=up(n)) if(scrolls(n,axis)) return n
      return el
    }
    const {modal}=survey(), root=document.scrollingElement
    if(!modal && root && scrolls(root,axis)) return root
    // An app shell often scrolls one pane instead of the page.
    for(let n=deepHit(innerWidth/2,innerHeight/2);n;n=up(n)) if(scrolls(n,axis) && (!modal || within(n,modal.el))) return n
    let best=null, area=0
    for(const box of roots()) for(const el of box.querySelectorAll('*')) {
      if(el.scrollHeight<=el.clientHeight+1 && el.scrollWidth<=el.clientWidth+1 || !scrolls(el,axis) || !visible(el) || modal && !within(el,modal.el)) continue
      const size=el.clientWidth*el.clientHeight
      if(size>area) { best=el; area=size }
    }
    return best??root
  }

  // ------------------------------------------------------------ calls

  const place=()=>({title:document.title,url:location.href})
  const cancelled=new Set()
  // A popup keeps its window, and this library with it, when its first page takes the place of the
  // empty one. The controls of that one are gone, although they still hang in their old document.
  let page=document
  function renew() {
    page=document
    told=landing=null
    mute=typing=false
    refs.clear()
    watch(page)
    adopt(self)
    touch()
  }
  // What the last snapshot told the caller, by control, for the next one to compare with. It stays
  // in here, because a private value is part of it. A password is not. unseen are the controls that
  // the caller does not know, or not as they are now, since a limit or a filter held them back.
  let told=null
  // Everything that a row says. Of its place only a move of 8 pixels or more counts, so that a
  // position which the caller still has cannot have left a control of a normal size.
  const near=n=>Math.round(n/8)
  const printOf=({el,row:{x,y,bounds,...state},modal})=>JSON.stringify([state,modal,near(bounds.x),near(bounds.y),near(bounds.w),near(bounds.h),
    state.valueCut ? String(shownValue(el,state.role)) : ''])
  // The calls that can change the page. touched says whether this one got that far.
  const acting=new Set(['focusField','checkField','setSelect','chooseOption','scroll'])
  let touched=false
  const api={
    place,
    // With since, the mark of a snapshot that the caller really got, only what is new after that one
    // comes back. The survey always covers the whole page, so hasPassword and modal do too.
    snapshot({text,filter,limit,since,mark}) {
      const seen=survey({text}), pattern=filter?.source!==undefined ? new RegExp(filter.source,filter.flags) : null
      const literal=filter?.literal!==undefined ? norm(filter.literal) : null
      const test=({row})=>[row.name,row.label,row.role,row.type,row.automationId].some(s=>s && (pattern ? pattern.test(s) : norm(s).includes(literal)))
      const prints=new Map()
      for(const r of seen.rows) {
        r.id=idOf(r.el)
        r.modal=!!seen.modal && within(r.el,seen.modal.el)
        prints.set(r.id,(prints.get(r.id)??'')+printOf(r))
      }
      const asked=filter ? seen.rows.filter(test) : seen.rows, before=told && told.mark===since ? told : null
      let rows=asked, counts
      if(before) {
        const added=[], changed=[], kept=[]
        for(const r of asked) {
          const old=before.prints.get(r.id)
          if(old===undefined) added.push(r)
          else if(old!==prints.get(r.id)) changed.push(r)
          else if(r.modal || r.row.focused) kept.push(r)
        }
        rows=[...added,...changed,...kept]
        counts={addedCount:added.length,changedCount:changed.length,removedCount:[...before.prints.keys()].filter(id=>!prints.has(id)).length,
          unchangedCount:asked.length-rows.length,totalCount:asked.length}
      }
      if(rows.length>limit) {
        // Keep the open dialog and what is on screen, then restore the order.
        const weight=({modal,row})=>(modal ? 2 : 0)+(row.offscreen ? 0 : 1)
        const kept=new Set(rows.map((r,i)=>[weight(r),-i,r]).sort((a,b)=>b[0]-a[0] || b[1]-a[1]).slice(0,limit).map(r=>r[2]))
        rows=rows.filter(r=>kept.has(r))
      }
      const shown=new Set(rows.map(r=>r.id)), unseen=new Set()
      for(const [id,print] of [...prints]) {
        if(shown.has(id)) continue
        const old=before?.prints.get(id)
        if(!before || old===print) { if(!before || before.unseen.has(id)) unseen.add(id); continue }
        // News that was held back is still news the next time.
        unseen.add(id)
        if(old===undefined) prints.delete(id)
        else prints.set(id,old)
      }
      told={mark,prints,unseen}
      return {...place(),controls:rows.map(({id,row})=>({id,...row})),text:seen.lines.join('\n'),hasPassword:seen.hasPassword,
        modal:seen.modal?.name,textCut:seen.textCut,omitted:before ? asked.filter(r=>unseen.has(r.id)).length : asked.length-rows.length,
        foreignFrames:seen.foreign,delta:!!before,...counts}
    },
    async aim({id,...query}) {
      const el=id===undefined ? null : byId(id)
      const found=el ? hold({el,row:describe(el),tier:1},query.expect) : locate(query), info=brief(found)
      if(!found.row.enabled) throw problem('disabled','"'+info.name+'" is disabled')
      if(found.el.localName==='select') throw problem('unsupported','"'+info.name+'" is a native dropdown. Use select.')
      const {hit,x,y}=await aim(found.el,info.name)
      return {...info,x,y,owner:arm(hit,found.el)}
    },
    aimAt({x,y,expect}) {
      if(x>=innerWidth || y>=innerHeight) throw problem('invalid','That point is outside the '+innerWidth+'x'+innerHeight+' viewport.')
      const hit=deepHit(x,y)
      if(!hit) throw problem('not_found','Nothing is at that point')
      const el=ownerOf(hit), row=el ? describe(el) : {role:'none',name:textOf(hit).slice(0,120)}
      hold({row},expect)
      return {id:idOf(hit),x,y,tier:1,name:row.name,point:true,owner:arm(hit)}
    },
    landed() {
      const state=landing
      landing=null
      mute=braced=false
      touch()
      return {...(state && {armed:true,seen:state.seen,refused:state.refused}),...place()}
    },
    focusField({value,replace,...query}) {
      const found=locate({...query,want:'fill'}), {el,row}=found, info=brief(found)
      if(!isField(el)) throw problem('unsupported','"'+info.name+'" is not a text field. Use '+(el.localName==='select' ? 'select.' : 'click.'))
      if(!row.enabled) throw problem('disabled','"'+info.name+'" is disabled')
      if(row.readOnly) throw problem('readonly','"'+info.name+'" is read-only')
      const box=el.getBoundingClientRect()
      touched=typing=true
      if(box.top<0 || box.bottom>el.ownerDocument.defaultView.innerHeight) el.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'})
      el.focus({preventScroll:true})
      if(active()!==el) throw problem('focus','"'+info.name+'" did not take the focus')
      editing={el,before:readField(el)}
      touch()
      if(setOnly.has(el.type)) { setNative(el,value); return {...info,done:true} }
      selectAll(el,replace)
      if(!value && replace) { if(editing.before) el.ownerDocument.execCommand('delete'); return {...info,done:true} }
      return info
    },
    // Compare in the page, so that the value itself never has to leave it.
    async checkField({value,replace,format}) {
      const {el,before}=editing??{}
      if(!el?.isConnected) return {verified:false,gone:true}
      const test=()=>replace ? agrees(el,readField(el),value,format) : agrees(el,readField(el),before+value)
      let match=test()
      // Input that changed nothing was swallowed. Write the value the other way, once.
      if(!match && replace && !isEditor(el) && readField(el)===before) { touched=true; setNative(el,value); match=test() }
      // A controlled input can settle one render later.
      for(const end=now()+250;!match && now()<end;match=test()) await nextChange(25)
      if(match) return {verified:true,formatted:match==='formatted'}
      const {name,label,placeholder,password,sensitive,inputType}=describe(el)
      return {verified:false,row:{type:'Edit',name,label,placeholder,password,sensitive,inputType,value:password ? undefined : readField(el).slice(0,120)}}
    },
    enterTarget(query) { return {owner:enterOwner(locate({...query,want:'fill'}).el)} },
    // Enter works on whatever has the focus, and can send the form.
    beforeEnter() {
      const el=editing?.el
      if(!el?.isConnected || active()!==el) throw problem('focus','The field lost the focus before Enter was pressed.')
      if(el.form && sendsAway(el.form,defaultButton(el.form))) throw problem('blocked_url','That form opens another application or a blocked URL.')
      return {owner:enterOwner(el)}
    },
    async openSelect({option,...query}) {
      const found=locate({...query,want:'select'}), {el,row}=found, info=brief(found)
      if(!row.enabled) throw problem('disabled','"'+info.name+'" is disabled')
      touch()
      if(el.localName==='select') {
        const {hit,tier}=chooseNative(el,option,info.name)
        return {...info,native:true,index:hit.index,optionName:tidy(hit.label),optionTier:tier}
      }
      const wasOpen=row.expanded===true || row.role==='listbox', spot=wasOpen ? row : await aim(el,info.name)
      picking={trigger:el,name:row.name,role:row.role,wasOpen,shown:readings(el),names:[],typed:false,
        focusBefore:active(),before:new Set(listed().map(r=>r.el)),beforeText:new Set(textHits(option,{whole:true}))}
      return {...info,x:spot.x,y:spot.y,open:wasOpen,...(!wasOpen && {owner:arm(spot.hit,el)})}
    },
    // The caller agreed to a label, not to a position. The list can have changed since.
    async setSelect({id,index,label}) {
      const el=byId(id), option=el.options[index], {name,role}=describe(el)
      if(!option || tidy(option.label)!==label || option.disabled) throw problem('stale','The options of "'+name+'" have changed. Take a new snapshot.')
      const {value}=option
      touched=true
      el.focus({preventScroll:true})
      if(!option.selected) {
        if(el.multiple) option.selected=true
        else el.selectedIndex=index
        el.dispatchEvent(new Event('input',{bubbles:true,composed:true}))
        el.dispatchEvent(new Event('change',{bubbles:true}))
        touch()
        // Let a controlled select accept or reject the choice.
        await new Promise(done=>setTimeout(done))
      }
      // A dropdown that is gone proves nothing. The one that took its place can.
      const live=el.isConnected ? el : rerendered({name,role})
      if(!live?.selectedOptions) return {gone:true}
      return {verified:[...live.selectedOptions].some(o=>tidy(o.label)===label && o.value===value)}
    },
    async chooseOption({option,ms,typed}) {
      const end=now()+ms, {trigger}=picking
      let misses=0, paging=false
      picking.typed=typed
      for(;;) {
        const rows=popupRows(listed()), hits=optionRank(rows,option)
        for(const {row} of rows) if(!picking.names.includes(norm(row.name))) picking.names.push(norm(row.name))
        if(hits.length>1) throw problem('ambiguous','Ambiguous option "'+option+'": '+hits.length+' matches',{options:hits.slice(0,25).map(h=>h.row.name)})
        if(hits.length) {
          const [{el,row,tier}]=hits
          if(!row.enabled) throw problem('disabled','Option "'+row.name+'" is disabled')
          let spot
          try { spot=await aim(el,row.name) }
          catch(e) {
            // Scrolling a virtual list replaces its rows. A list can also still slide in.
            if(now()>=end || ++misses>8) throw e
            await nextChange(40)
            continue
          }
          return optionSpot(el,row.name,row.role,tier===1 ? 1 : 3,spot)
        }
        const calm=now()-changedAt
        if(paging || calm>=120) {
          // A list without any roles. Only text that this click revealed can qualify.
          const plain=rows.length ? [] : textHits(option,{whole:true}).filter(el=>!picking.beforeText.has(el) && !within(el,trigger))
          if(plain.length===1) return optionSpot(plain[0],textOf(plain[0]),'generic',1,await aim(plain[0],option))
          const input=active()
          if(!typed && input?.localName==='input' && isField(input) && !isPassword(input) && (within(input,trigger) || input!==picking.focusBefore)) {
            touched=typing=true
            input.select()
            touch()
            return {type:true}
          }
          if(rows.length && pageList(rows)) { paging=true; await nextFrame(); await nextFrame(); continue }
          paging=false
          if(rows.length && calm>=300) return {missing:true,options:rows.slice(0,25).map(r=>r.row.name)}
        }
        if(now()>=end) return {missing:true,options:rows.slice(0,25).map(r=>r.row.name)}
        await nextChange(Math.min(40,Math.max(1,end-now())))
      }
    },
    // Only the page saying that this option is now selected counts. A menu that closed,
    // or a control that went away, says nothing.
    async optionResult({name}) {
      if(!picking) return {verified:false}
      const {option,shown,names,typed}=picking, wanted=norm(name)
      const longer=names.filter(n=>n!==wanted && phrase(n,wanted))
      for(const end=now()+400;;) {
        const trigger=picking.trigger.isConnected ? picking.trigger : rerendered(picking)
        const open=option.isConnected && visible(option)
        const after=trigger ? readings(trigger) : []
        // The search text that this step typed is not an answer while the list still shows.
        if(after[0]===wanted && !(typed && open)) return {verified:true}
        // Such as "Goal: Sales". The click must have brought it there, and "Sales with catalog" is not it.
        if(after.some((text,i)=>text!==shown[i] && phrase(text,wanted) && !phrase(shown[i],wanted) && !longer.some(n=>phrase(text,n)))) return {verified:true}
        const row=open ? option : popupRows(listed()).find(r=>norm(r.row.name)===wanted)?.el
        if(row && [row.getAttribute('aria-selected'),row.getAttribute('aria-checked')].includes('true')) return {verified:true}
        if(now()>=end) return {verified:false}
        await nextChange(30)
      }
    },
    // What a picture of this page could give away. A password itself stays here.
    surface() {
      const seen=survey({text:true,textLimit:Infinity,all:true})
      const plugins=roots().flatMap(root=>[...root.querySelectorAll('object,embed,fencedframe')]).filter(el=>opaque(el) && visible(el))
      return {foreign:seen.foreign+plugins.length,text:seen.lines.join('\n'),
        fields:seen.rows.filter(({row})=>row.type==='Edit' || row.type==='ComboBox').map(({el,row})=>({...row,options:undefined,filled:!!(row.password ? el.value : row.value)}))}
    },
    scroll({direction,amount,selector}) {
      const axis=direction==='left' || direction==='right' ? 'x' : 'y', el=scroller(selector,axis)
      const from=axis==='y' ? el.scrollTop : el.scrollLeft
      const by=direction==='up' || direction==='left' ? -amount : amount
      touched=true
      el.scrollBy({[axis==='y' ? 'top' : 'left']:by,behavior:'instant'})
      const to=axis==='y' ? el.scrollTop : el.scrollLeft
      const end=axis==='y' ? el.scrollHeight-el.clientHeight : el.scrollWidth-el.clientWidth
      if(to!==from) touch()
      return {scrollX:Math.round(el.scrollLeft),scrollY:Math.round(el.scrollTop),moved:to!==from,atEnd:by>0 ? to>=end-1 : to<=0}
    },
    wait({token,text,selector,target,absent,settleMs,ms}) {
      const end=now()+ms
      const find=()=>{
        if(text!==undefined) return textHits(text,{first:true}).length ? text : null
        try {
          if(selector!==undefined) return locate({selector}).el ? selector : null
          if(target!==undefined) return locate({target}).row.name||[target].flat()[0]
        } catch(e) {
          // Several controls with that name are still present.
          if(e.code==='ambiguous') return [target].flat()[0]
          if(e.code==='invalid') throw e
          return null
        }
        return 'settled'
      }
      return new Promise((done,reject)=>{
        let timer=0, due=Infinity, cost=0
        const finish=(settle,value)=>{ clearTimeout(timer); wakers.delete(onChange); cancelled.delete(token); settle(value) }
        const plan=delay=>{
          const at=now()+delay
          if(timer && at>=due) return
          clearTimeout(timer)
          due=at
          timer=setTimeout(check,delay)
        }
        // Spend at most about a quarter of the page's time on looking.
        const onChange=()=>plan(Math.max(4,cost*3))
        const check=()=>{
          timer=0
          due=Infinity
          if(cancelled.has(token)) return finish(done,{met:false})
          const start=now()
          let found
          try { found=find() } catch(e) { return finish(reject,e) }
          const t=now(), met=(text===undefined && selector===undefined && target===undefined) || !!found!==absent
          cost=t-start
          const calm=t-changedAt
          if(met && calm>=settleMs) return finish(done,{met,settled:true,matched:found??[text??selector??target].flat()[0]})
          if(t>=end) return finish(done,{met,settled:false,matched:found??[text??selector??target].flat()[0]})
          plan(Math.max(1,Math.min(end-t,met ? settleMs-calm : Math.max(50,cost*3))))
        }
        wakers.add(onChange)
        check()
      })
    },
    cancel({token}) { cancelled.add(token); wake() },
    // The page goes on without us. A press that is still on its way is judged before that.
    release() {
      const end=()=>{ landing=null; mute=false }
      off=true
      observer.disconnect()
      unmasked.disconnect()
      delete self[world]
      if(landing) setTimeout(end,1000)
      else end()
    }
  }
  self[world]=async(name,args)=>{
    if(page!==document) renew()
    const reply={}, acts=acting.has(name)
    if(acts) touched=false
    try { reply.value=await api[name](args) }
    catch(e) { reply.error={code:e.code??'page',message:e.message,candidates:e.candidates,options:e.options} }
    if(acts && touched) reply.touched=true
    if(denied.length) reply.denied=denied.splice(0)
    return JSON.stringify(reply)
  }
  self[world].adopt=adopt
  // Runs in a document that comes while a step is under way, see brace in Tab. The time is for a step
  // that ends without a question to this document. A person must not wait for longer.
  self[world].brace=()=>{ braced=true; setTimeout(()=>{ braced=false },1000) }
  // A closed shadow root that was there before this library, see reveal.
  self[world].know=root=>{ closed.set(root.host,root); guardPasswords(root) }
}
// Runs in the page's own world, before its first script. It announces each shadow root
// while that is still empty, so that a password field inside is known from the start.
// The library takes the event before any listener of the page can see it.
function pageHook(rootEvent) {
  const {apply}=Reflect, {dispatchEvent}=EventTarget.prototype, Announcement=FocusEvent, {performance}=self
  const announce=relatedTarget=>apply(dispatchEvent,performance,[new Announcement(rootEvent,{relatedTarget})])
  Element.prototype.attachShadow=new Proxy(Element.prototype.attachShadow,{apply(attach,host,args) {
    const root=apply(attach,host,args)
    announce(root)
    return root
  }})
  // Chrome runs this once for each window. A popup on the site of its opener keeps the window of its
  // first, empty document, so its real page comes without a warning. There the first script that is
  // about to change a field announces it, and then these hooks go away.
  if(self!==top || location.href!=='about:blank') return
  const empty=document, undo=[]
  for(const [owner,name,part] of [[HTMLInputElement.prototype,'type','set'],[Element.prototype,'setAttribute','value'],[Element.prototype,'removeAttribute','value']]) {
    const native=Object.getOwnPropertyDescriptor(owner,name)
    undo.push(()=>Object.defineProperty(owner,name,native))
    Object.defineProperty(owner,name,{...native,[part]:new Proxy(native[part],{apply(change,el,args) {
      if(el instanceof HTMLInputElement && el.ownerDocument!==empty) {
        for(const run of undo) run()
        announce(el)
      }
      return apply(change,el,args)
    }})})
  }
}
const librarySource=options=>'{const tidy='+tidy+',norm='+norm+',permitted='+permitted+';('+pageLibrary+')('+JSON.stringify(options)+')}'

// ---------------------------------------------------------------- process

function abortable(promise,signal) {
  if(!signal) return promise
  return new Promise((done,reject)=>{
    if(signal.aborted) return reject(signal.reason)
    const stop=()=>reject(signal.reason)
    signal.addEventListener('abort',stop,{once:true})
    promise.then(done,reject).finally(()=>signal.removeEventListener('abort',stop))
  })
}
const freePort=()=>new Promise((done,reject)=>{
  const server=createServer()
  server.once('error',reject)
  server.listen(0,'127.0.0.1',()=>{ const {port}=server.address(); server.close(()=>done(port)) })
})
// The address of a debugging port on this computer. new URL would also take 127.1, 2130706433 or
// a name before an @, so the text itself must have the one plain form.
const loopback=/^(http|ws):\/\/(127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})(\/[\w\-./]*)?$/
function debugAddress(raw) {
  const [,scheme,name,digits,path='/']=typeof raw==='string' && loopback.exec(raw)||[], port=Number(digits)
  const [,kind,id]=/^\/devtools\/(browser|page)\/([\w-]+)$/.exec(path)??[]
  if(!(port<=65535) || scheme==='ws' && path!=='/' && !kind)
    throw fail('blocked_url','cdpUrl must be http:// or ws:// with 127.0.0.1, localhost or [::1] and a port, such as http://127.0.0.1:9222.',{attempted:false})
  // Chrome listens on this address. What a hosts file says of the name must not matter.
  const host=name==='localhost' ? '127.0.0.1' : name
  return {host,port,...(scheme==='ws' && kind==='browser' && {url:'ws://'+host+':'+port+path}),...(scheme==='ws' && kind==='page' && {page:id})}
}
// The sockets of Node can go through a proxy, even to this computer.
function proxied({host,port},env=process.env) {
  if(env.NODE_USE_ENV_PROXY!=='1' && !/--use-env-proxy/.test([env.NODE_OPTIONS,...process.execArgv].join(' '))) return false
  if(!(env.http_proxy || env.HTTP_PROXY || env.https_proxy || env.HTTPS_PROXY)) return false
  return !(env.no_proxy??env.NO_PROXY??'').split(/[\s,]+/).some(entry=>['*',host,host+':'+port].includes(entry))
}
// No proxy, no redirect, and no trust in the answer.
const getJson=({host,port},path,signal)=>new Promise((done,reject)=>{
  const refuse=why=>reject(signal?.aborted ? signal.reason : fail('attach','No Chrome with remote debugging answers at '+host+':'+port+' ('+why+').',{attempted:false}))
  http.get({host:host.replace(/[[\]]/g,''),port,path,agent:new http.Agent({proxyEnv:{}}),signal},response=>{
    if(response.statusCode!==200) { response.destroy(); return refuse('status '+response.statusCode) }
    let body=''
    response.setEncoding('utf8').on('data',part=>{ body+=part; if(body.length>2**24) response.destroy(Error('its answer is too long')) }).on('error',e=>refuse(e.message))
      .on('end',()=>{ try { done(JSON.parse(body)) } catch { refuse('its answer is not JSON') } })
  }).on('error',e=>refuse(e.code??e.message))
})
async function browserUrl(address,signal) {
  const {webSocketDebuggerUrl}=await getJson(address,'/json/version',signal)??{}
  let found
  try { found=debugAddress(webSocketDebuggerUrl) } catch { /* It names another computer, or nothing. */ }
  if(!found?.url || found.host!==address.host || found.port!==address.port) throw fail('blocked_url','That debugging port names a browser at another address.',{attempted:false})
  return found.url
}
const system32=name=>join(process.env.SystemRoot??'C:\\Windows','System32',name)
const running=child=>!!child?.pid && child.exitCode===null && child.signalCode===null

// Chrome can hand over to a new process of its own, which then keeps the profile busy. Only
// that one names this profile on the command line. The search is slow, so it is only for a
// profile that cannot be removed or is still busy. It returns how many are left.
const profileOwners="$p=$env:SLOP_CDP_OWNERS; if(-not $p) { exit 1 }; $find={ @(Get-CimInstance Win32_Process -Filter \"Name='chrome.exe' or Name='msedge.exe'\" | ? { $_.CommandLine -and $_.CommandLine -match $p }) }; "+
  "& $find | % { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 150; @(& $find).Count"
// A temporary name has a random part. The path of a persistent profile can also be the start of
// another one, so there the whole switch must match, in each way that Windows can quote it.
const ownersOf=(profile,persistent)=>{
  const path=profile.replace(/[.*+?^$(){}|[\]\\]/g,'\\$&'), name='--user-data-dir='
  return persistent ? '"'+name+path+'"|'+name+'"'+path+'"|\\s'+name+path+'(?:\\s|$)' : path
}
const endOwners=pattern=>new Promise(done=>execFile(system32('WindowsPowerShell\\v1.0\\powershell.exe'),['-NoProfile','-NonInteractive','-Command',profileOwners],
  {windowsHide:true,timeout:8000,env:{...process.env,SLOP_CDP_OWNERS:pattern}},(error,text)=>done(error ? NaN : Number(text.trim()||NaN))))

// One exit hook for every open browser with a temporary profile. It is removed with the last of
// them. A persistent one needs none, see detached in #launch, and the hook would kill it before
// it has saved its cookies.
const live=new Set()
function reapAll() {
  for(const chrome of live) {
    if(running(chrome.child)) {
      if(process.platform==='win32') spawnSync(system32('taskkill.exe'),['/PID',String(chrome.child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore',timeout:5000})
      else chrome.child.kill('SIGKILL')
    }
    // Windows holds the files for a moment after the exit, and rmSync does not wait for that.
    for(let tries=0;tries<40;tries++) {
      try { rmSync(chrome.profile,{recursive:true,force:true}); break }
      catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50) }
    }
  }
}
function track(chrome) {
  if(!live.size) process.on('exit',reapAll)
  live.add(chrome)
}
function untrack(chrome) {
  if(live.delete(chrome) && !live.size) process.off('exit',reapAll)
}
// A killed owner cannot delete its profile. Its process ID is in the name, so a
// later run can tell. Nothing but our own directories can match.
function sweep(root) {
  for(const entry of readdirSync(root,{withFileTypes:true})) {
    const owner=Number(profileName.exec(entry.name)?.[1])
    if(!owner || !entry.isDirectory() || owner===process.pid) continue
    try { process.kill(owner,0) }
    catch(e) { if(e.code==='ESRCH') rm(join(root,entry.name),{recursive:true,force:true}).catch(()=>{}) }
  }
}

const switches=['--no-first-run','--no-default-browser-check','--no-service-autorun','--noerrdialogs','--disable-background-networking',
  '--disable-breakpad','--disable-component-update','--disable-default-apps','--disable-domain-reliability','--disable-extensions',
  '--disable-notifications','--disable-search-engine-choice-screen','--disable-sync','--metrics-recording-only','--mute-audio',
  '--password-store=basic','--hide-crash-restore-bubble','--force-device-scale-factor=1',
  // A covered or background window must still render and run its timers.
  '--disable-background-timer-throttling','--disable-backgrounding-occluded-windows','--disable-renderer-backgrounding',
  // The media router would raise a Windows Firewall prompt on the host. Going back must
  // load a new document, and not bring an old one back to life.
  '--disable-features=MediaRouter,DialMediaRouteProvider,Translate,OptimizationHints,CalculateNativeWinOcclusion,BackForwardCache']

// These count over every tab and every browser of this process, so that no old number fits a new page.
let documents=0, controls=0

// One line of commands to Chrome. The browser has one, and so has each tab. They share a
// socket, and each has its own waiters and its own end.
class Line {
  waiters=new Set()
  failure=null

  constructor(browser,sessionId) {
    this.browser=browser??this
    this.sessionId=sessionId
  }

  send(method,params={},signal) {
    return new Promise((done,reject)=>{
      if(this.failure) return reject(this.failure)
      if(signal?.aborted) return reject(signal.reason)
      const {browser,sessionId}=this, id=++browser.sequence
      const stop=()=>{ browser.calls.delete(id); reject(signal.reason) }
      const settle=end=>value=>{ signal?.removeEventListener('abort',stop); end(value) }
      signal?.addEventListener('abort',stop,{once:true})
      browser.calls.set(id,{line:this,resolve:settle(done),reject:settle(reject)})
      browser.ws.send(JSON.stringify({id,method,params,...(sessionId && {sessionId})}))
    })
  }

  // Resolves as soon as an event makes the test true.
  until(test,signal) {
    let check
    return abortable(new Promise((done,reject)=>{
      check=()=>{ const value=test(); if(value) done(value); else if(this.failure) reject(this.failure) }
      this.waiters.add(check)
      check()
    }),signal).finally(()=>this.waiters.delete(check))
  }
  wake() { for(const check of [...this.waiters]) check() }

  // Reject everything that still waits. The first reason wins.
  stop(reason) {
    this.failure??=reason
    this.ready=false
    for(const [id,call] of [...this.browser.calls]) if(call.line===this) {
      this.browser.calls.delete(id)
      call.reject(this.failure)
    }
    this.wake()
  }
}

// One tab and the document in it. Every tab gets the same guards, whoever opened it.
class Tab extends Line {
  loaders=[]
  dialogs=[]
  popups=[]
  denied=[] // Navigations and tabs that were stopped, and not yet told to the caller.
  opening=[] // The addresses of the tabs that this page is about to open.
  buried=false
  presses=0
  loader=null
  banned='' // The main frame has shown a document that navigate would refuse.
  broken=false // It shows the error page of Chrome.
  context=null
  ready=false
  used=false // It has been the active tab.
  mark=undefined // The last snapshot that the caller got from here.

  constructor(browser,{id,asked},sessionId) {
    super(browser,sessionId)
    // The main frame of a tab has the ID of the tab.
    this.id=this.frame=id
    this.docGen=++documents
    this.coming=!!asked && asked!=='about:blank' // Its first page is still on the way.
  }

  // Everything goes out at once and in this order. A tab that waits runs nothing before the end of it.
  async prepare(waiting) {
    const {browser}=this, {viewport}=browser, send=(method,params)=>this.send(method,params)
    const rootEvent='r'+crypto.randomUUID(), library=librarySource({world,binding,rootEvent,strict:browser.alone})
    const [,{frameTree:{frame}}]=await Promise.all([
      send('Page.enable'),
      send('Page.getFrameTree'),
      send('Runtime.enable'),
      send('Page.setLifecycleEventsEnabled',{enabled:true}),
      // The page reports each press that it lets through. A navigation cannot hide that.
      send('Runtime.addBinding',{name:binding,executionContextName:world}),
      send('Page.addScriptToEvaluateOnNewDocument',{source:library,worldName:world,runImmediately:true}),
      send('Page.addScriptToEvaluateOnNewDocument',{source:'('+pageHook+')('+JSON.stringify(rootEvent)+')',runImmediately:true}),
      // A redirect is judged before Chrome follows it. A new tab is judged when it appears.
      send('Fetch.enable',{patterns:[{urlPattern:'*',resourceType:'Document',requestStage:'Response'}]}),
      viewport && send('Emulation.setDeviceMetricsOverride',{...viewport,deviceScaleFactor:1,mobile:false}),
      send('Emulation.setFocusEmulationEnabled',{enabled:true}),
      // No native file dialog may open on the host.
      send('Page.setInterceptFileChooserDialog',{enabled:true,cancel:true}),
      waiting && send('Runtime.runIfWaitingForDebugger')
    ])
    // Without a loader no other document has come since. A tab that waits has no address yet.
    if(this.loader===null) {
      this.loader=frame.loaderId
      if(frame.url) this.#admit(frame.url)
      if(frame.url && frame.url!=='about:blank') this.coming=false
    }
    // Only an address that is still on the way brings a document that has the hooks from its start.
    if(!waiting || !this.coming) await this.#reveal()
    this.ready=true
  }

  // The closed shadow roots of a page that was there first. Its library cannot find them, but Chrome can.
  async #reveal() {
    const {root}=await this.send('DOM.getDocument',{depth:-1,pierce:true}), queue=[root], found=[]
    await this.send('DOM.disable')
    for(const node of queue) {
      for(const child of node.children??[]) queue.push(child)
      for(const shadow of node.shadowRoots??[]) { queue.push(shadow); if(shadow.shadowRootType==='closed') found.push(shadow.backendNodeId) }
      if(node.contentDocument) queue.push(node.contentDocument)
    }
    const executionContextId=this.context?.number
    if(executionContextId) await Promise.all(found.map(async backendNodeId=>{
      try {
        const {object}=await this.send('DOM.resolveNode',{backendNodeId,executionContextId})
        await this.send('Runtime.callFunctionOn',{objectId:object.objectId,functionDeclaration:'function(world) { self[world].know(this) }',arguments:[{value:world}]})
      } catch(e) { if(this.failure) throw e /* Otherwise it is gone, or in a frame of another site. */ }
    }))
  }

  receive(method,p) {
    switch(method) {
      case 'Runtime.executionContextCreated':
        // Each document numbers its controls on its own. The caller only gets numbers that no other one has.
        if(p.context.name===world && p.context.auxData?.frameId===this.frame)
          this.context={id:p.context.uniqueId,number:p.context.id,docGen:this.docGen,given:new Map(),own:new Map()}
        break
      case 'Runtime.bindingCalled': if(p.name===binding) this.presses++; break
      case 'Page.frameNavigated':
        // A move within a document, such as to #part, has an event of its own and is not one of these.
        if(p.frame.id!==this.frame || p.frame.loaderId===this.loader) break
        this.loader=p.frame.loaderId
        this.docGen=++documents
        this.coming=false
        this.#admit(p.frame.url)
        this.#inherit()
        break
      case 'Fetch.requestPaused': {
        const to=p.responseStatusCode>=300 && p.responseStatusCode<400 && p.responseHeaders?.find(h=>/^location$/i.test(h.name))?.value
        const barred=to && !permitted(URL.parse(to,p.request.url)?.href)
        if(barred) this.denied.push(publicUrl(URL.parse(to,p.request.url)?.href)||'invalid')
        // Aborted leaves the current document in place.
        this.send(barred ? 'Fetch.failRequest' : 'Fetch.continueRequest',{requestId:p.requestId,...(barred && {errorReason:'Aborted'})}).catch(()=>{})
        break
      }
      case 'Runtime.executionContextDestroyed':
        if(p.executionContextUniqueId===this.context?.id) this.context=null
        break
      case 'Runtime.executionContextsCleared': this.context=null; break
      case 'Page.lifecycleEvent': {
        if(p.frameId!==this.frame) break
        let loader=this.loaders.find(l=>l.id===p.loaderId)
        if(!loader) {
          this.loaders.push(loader={id:p.loaderId,events:new Set()})
          if(this.loaders.length>16) this.loaders.shift()
        }
        loader.events.add(p.name)
        break
      }
      case 'Page.javascriptDialogOpening': {
        // A dialog blocks the page. Agree to nothing: confirm and prompt are cancelled.
        const accept=p.type==='alert' || p.type==='beforeunload'
        this.dialogs.push({type:p.type,message:clean(String(p.message)).slice(0,300),accepted:accept})
        this.send('Page.handleJavaScriptDialog',{accept}).catch(()=>{})
        break
      }
      case 'Page.windowOpen': {
        const url=p.url||'about:blank'
        ;(permitted(url) ? this.popups : this.denied).push(publicUrl(url))
        this.opening.push(url)
        this.buried=true
        break
      }
      case 'Inspector.targetCrashed': this.stop(fail('crashed','The page crashed.')); break
      default: return
    }
    this.wake()
  }

  // The new document has a context of its own, except in a popup that keeps the window of its first,
  // empty document. If the old context still answers after the change, it is now the one of the new.
  #inherit() {
    const {context,docGen}=this
    if(!context) return
    this.context=null
    this.send('Runtime.evaluate',{expression:'1',uniqueContextId:context.id}).then(()=>{
      if(this.context || this.docGen!==docGen) return
      this.context={...context,docGen,given:new Map(),own:new Map()}
      this.wake()
    },()=>{})
  }

  // Nothing may work on a document that navigate would refuse. Leave it at once, and say so
  // until the caller goes somewhere else. The page of a person stays, and is only off limits.
  #admit(url) {
    const {attached}=this.browser
    this.broken=url.startsWith('chrome-error:')
    if(this.broken || permitted(url)) { if(attached) this.banned=''; return }
    this.banned=publicUrl(url)||'invalid'
    if(!attached) this.send('Page.navigate',{url:'about:blank'}).catch(()=>{})
  }
  // Throws when a step has no business on the current document.
  check({acts=false,docGen}={}) {
    if(this.banned) throw fail('blocked_url','The page opened a blocked document ('+this.banned+'). Navigate to a web page first.')
    if(acts && this.broken) throw fail('blocked_url','Chrome shows an error page. Navigate to a web page first.')
    if(docGen!==undefined && docGen!==this.docGen) throw fail('stale','The page was replaced by another document. Take a new snapshot.')
  }

  // Between the last look at docGen and the arrival of an input, the page can still go. In a browser of
  // our own that has no window, every document refuses input that it did not ask for. Anywhere else
  // each document that comes from now on is told to, until the returned end. Once this has an answer,
  // a new document either has the order or is known here.
  brace() {
    if(this.browser.alone) return {ready:undefined,end() {}}
    // Without a signal, because an order that nobody knows of could not be taken back.
    const ready=this.send('Page.addScriptToEvaluateOnNewDocument',{source:'self.'+world+'?.brace()',worldName:world})
    ready.catch(()=>{})
    return {ready,end:()=>{ ready.then(({identifier})=>this.send('Page.removeScriptToEvaluateOnNewDocument',{identifier})).catch(()=>{}) }}
  }

  get arrived() { return !this.coming && this.loaders.some(l=>l.id===this.loader && l.events.has('DOMContentLoaded')) }
  // A tab that was opened a moment ago can still be loading. One that never gets there is taken as it is.
  async arrive(signal) {
    try { await this.until(()=>this.arrived,AbortSignal.any([signal,AbortSignal.timeout(3000)])) }
    catch(e) { if(signal.aborted || this.failure) throw e }
  }

  // Call the page library. A navigation can replace the document at any time. Repeat
  // the call in the new one only if it has no effect of its own. With op the call can
  // change the page. It counts as an attempt from before it is sent, until the page
  // itself answers that it changed nothing. With docGen no other document gets the call.
  async page(name,args,signal,{repeat=false,op,docGen}={}) {
    const replaced=()=>docGen!==undefined && docGen!==this.docGen
    for(;;) {
      const context=await this.until(()=>replaced() || this.context,signal)
      if(replaced()) this.check({docGen})
      let reply
      try {
        const input=typeof args==='function' ? args() : {...args}
        if(input.control!==undefined) {
          input.control=context.own.get(input.control)
          if(input.control===undefined) throw fail('stale','That control is gone. Take a new snapshot.')
        }
        const before=op?.attempted
        if(op && !this.failure && !signal?.aborted) op.attempted=true
        const {result,exceptionDetails}=await this.send('Runtime.evaluate',{returnByValue:true,awaitPromise:true,uniqueContextId:context.id,
          expression:world+'('+JSON.stringify(name)+','+JSON.stringify(input)+')'},signal)
        if(exceptionDetails) throw fail('page',clean(exceptionDetails.exception?.description??exceptionDetails.text))
        reply=JSON.parse(result.value)
        if(op && !reply.touched) op.attempted=before
        if(reply.denied) this.denied.push(...reply.denied.map(url=>publicUrl(url)||'invalid'))
      } catch(e) {
        const gone=e.code==='protocol' && /context|navigated|collected|uniqueContextId/i.test(e.message)
        if(!gone) throw e
        if(this.context===context) this.context=null
        if(!repeat) throw fail('navigated','The page changed during this step. Take a new snapshot.')
        continue
      }
      const number=id=>{
        let control=context.given.get(id)
        if(!control) { context.given.set(id,control=++controls); context.own.set(control,id) }
        return control
      }
      if(reply.error) {
        const {code,message,candidates,options}=reply.error
        throw fail(code,clean(message),{...(candidates && {candidates:candidates.map(({id,name,...c})=>({control:number(id),...c,name:clean(name)}))}),
          ...(options && {options:options.map(clean)})})
      }
      const {value}=reply
      if(value?.controls) value.controls=value.controls.map(({id,...row})=>presentRow(row,number(id)))
      return value && Object.assign(value,{docGen:context.docGen})
    }
  }
}

// A browser and its tabs. How it starts and how it ends is up to the two kinds below.
class Connection extends Line {
  sequence=0
  calls=new Map()
  pages=new Map() // Every tab that Chrome tells of, in the order in which they came.
  sessions=new Map() // The tabs that are attached.
  active=null
  ready=false
  attached=false // The browser belongs to somebody else.
  denies=false // It was told to save no download.

  // Nobody else can press or type here.
  get alone() { return !!this.headless && !this.attached }

  async connect(url,signal) {
    // A busy computer can refuse a first try. Nothing has been sent by then, so another one is safe.
    for(let tries=1;;tries++) {
      try { await abortable(this.#dial(url),signal); break }
      catch(e) {
        if(tries>=4 || signal.aborted || this.failure) throw e
        await pause(100,undefined,{signal})
      }
    }
    await this.send('Target.setDiscoverTargets',{discover:true,filter:[{type:'page'}]},signal)
    // No file is saved on the host. Chrome has no such rule for a single tab, so while a guest is
    // there, it holds for the whole browser. A guest takes it back when it goes, and Chrome does
    // that itself when a connection is lost. A rule that another client had set is not kept.
    this.denies=true
    await this.send('Browser.setDownloadBehavior',{behavior:'deny'},signal)
  }

  #dial(url) {
    const ws=this.ws=new WebSocket(url)
    return new Promise((done,reject)=>{
      ws.onmessage=event=>this.#receive(event.data)
      ws.onopen=()=>{
        ws.onclose=()=>this.stop(fail('closed','The connection to Chrome closed.'))
        done()
      }
      ws.onerror=({error})=>reject(fail(this.attached ? 'attach' : 'launch','Could not connect to Chrome'+(error?.cause??error ? ': '+(error.cause??error).message : '.'),{attempted:false}))
    })
  }

  #receive(data) {
    const {id,error,result,method,params:p,sessionId}=JSON.parse(data)
    if(id) {
      const call=this.calls.get(id)
      if(!call) return
      this.calls.delete(id)
      if(error) call.reject(fail('protocol',error.message))
      else call.resolve(result)
      return
    }
    if(sessionId) return this.sessions.get(sessionId)?.receive(method,p)
    switch(method) {
      case 'Target.targetCreated':
      case 'Target.targetInfoChanged': this.#note(p.targetInfo); break
      case 'Target.targetDestroyed': {
        const page=this.pages.get(p.targetId)
        this.pages.delete(p.targetId)
        if(page?.tab) this.#lose(page.tab)
        break
      }
      case 'Target.attachedToTarget': {
        const page=this.#note(p.targetInfo)
        if(!page || page.barred || page.tab) {
          // The page that opened a tab stands still for as long as the tab waits.
          if(p.waitingForDebugger) new Line(this,p.sessionId).send('Runtime.runIfWaitingForDebugger').catch(()=>{})
          break
        }
        const tab=page.tab=new Tab(this,page,p.sessionId)
        this.sessions.set(p.sessionId,tab)
        tab.prepared=tab.prepare(p.waitingForDebugger)
        tab.prepared.catch(()=>{})
        break
      }
      case 'Target.detachedFromTarget': {
        const tab=this.sessions.get(p.sessionId)
        if(tab) this.#lose(tab)
        break
      }
      default: return
    }
    this.wake()
  }
  #lose(tab) {
    const page=this.pages.get(tab.id)
    if(page?.tab===tab) page.tab=page.joining=null
    this.sessions.delete(tab.sessionId)
    tab.stop(fail('closed','The tab was closed. Use switchTab to go on in another one.'))
  }

  // Keep up with one tab of the browser. One that a page opened for a blocked document is closed.
  // The other tabs of a person are none of our business, whatever they show.
  #note({targetId:id,type,subtype,url,title,openerId,browserContextId:context}) {
    if(type!=='page' || subtype) return
    const opener=this.pages.get(openerId)?.tab
    let page=this.pages.get(id)
    if(!page) {
      // A new tab has no URL yet. The window.open just before it says what it is for.
      const asked=opener?.opening.shift()
      this.pages.set(id,page={id,opener:openerId,asked,tab:null,joining:null,barred:false})
      if(asked && !permitted(asked)) this.#shut(page)
      else if(this.attached && opener) this.#join(page).catch(()=>{})
      if(this.active) this.active.buried=true
    }
    Object.assign(page,{url,title,context})
    if(!page.barred && !page.tab?.used && url && !permitted(url) && (opener || !this.attached)) {
      ;(opener??this.active)?.denied.push(publicUrl(url))
      this.#shut(page)
    }
    return page
  }
  #shut(page) {
    page.barred=true
    this.send('Target.closeTarget',{targetId:page.id}).catch(()=>{})
  }
  #join(page) {
    return page.joining??=this.send('Target.attachToTarget',{targetId:page.id,flatten:true}).catch(e=>{
      page.joining=null
      throw e.code==='protocol' ? fail('not_found','That tab is gone. Use listTabs.') : e
    })
  }

  // The tab with its guards in place. In an owned browser each tab has them from the start.
  async join(id,signal) {
    const page=this.pages.get(id)
    if(page && !page.tab) await abortable(this.#join(page),signal)
    if(!page?.tab) throw fail('not_found','That tab is gone. Use listTabs.')
    const {tab}=page
    await abortable(tab.prepared,signal)
    return tab
  }
  // A new tab starts empty, so that its first page already meets every guard.
  async create(signal) {
    const {targetId}=await this.send('Target.createTarget',{url:'about:blank'},signal)
    return this.join(targetId,signal)
  }
  // It is out of the list at once, and Chrome closes it when it can.
  drop(tab) {
    const page=this.pages.get(tab.id)
    if(page) this.#shut(page)
  }
  use(tab) {
    this.active=tab
    this.context=this.pages.get(tab.id)?.context??this.context
    Object.assign(tab,{used:true,buried:false,mark:undefined})
  }
  async raise(tab,signal) {
    await this.send('Target.activateTarget',{targetId:tab.id},signal)
    this.use(tab)
  }

  // A tab is announced before this answer comes, so none is missing. The tabs of another
  // profile, such as private ones, and the pages of Chrome's own tools and extensions stay out.
  async list(signal) {
    const {targetInfos}=await this.send('Target.getTargets',{filter:[{type:'page'}]},signal)
    for(const {targetId,url,title} of targetInfos) if(this.pages.has(targetId)) Object.assign(this.pages.get(targetId),{url,title})
    return [...this.pages.values()].filter(page=>!page.barred && page.context===this.context && !/^(?:devtools|chrome-extension|chrome-untrusted):/.test(page.url))
  }

  stop(reason) {
    super.stop(reason)
    for(const tab of this.sessions.values()) tab.stop(this.failure)
    // It can have lost its session before.
    this.active?.stop(this.failure)
  }
}

class Chrome extends Connection {
  persistent=false
  lock=undefined
  started=false // Our own child got the profile, and did not hand it over.

  constructor({path,root,profileDir,headless,viewport}) {
    super()
    this.viewport=viewport
    this.headless=headless
    this.path=path
    if(profileDir!==undefined) {
      // The path can have changed since the last look, and making it can have changed it too.
      mkdirSync(dedicated(profileDir),{recursive:true})
      this.profile=dedicated(profileDir)
      this.persistent=true
      return
    }
    mkdirSync(root,{recursive:true})
    // Resolve links first, so that no alias can lead into a real profile.
    const real=realpathSync(root)
    if(realProfile.test(real+'\\')) throw fail('invalid','profileRoot must not be inside a real browser profile.')
    sweep(real)
    this.profile=mkdtempSync(join(real,'slop-cdp-'+process.pid+'-'))
    track(this)
  }

  // One SlopDive at a time. Windows gives this file to one handle only (UV_FS_O_EXLOCK), and
  // takes it back however the process ends, so a crash leaves no lock behind.
  async #claim(signal) {
    for(let tries=0;;) {
      signal.throwIfAborted()
      if(this.failure) throw this.failure
      try { this.lock=openSync(join(this.profile,lockName),constants.O_RDWR|constants.O_CREAT|0x10000000); return }
      catch(e) {
        if(e.code!=='EBUSY') throw fail('launch','The persistent profile cannot be locked: '+e.code)
        // A virus scanner can also hold a file, but only for a moment.
        if(++tries>4) throw inUse()
      }
      await pause(50,undefined,{signal})
    }
  }
  async #free(ms,signal) {
    for(const end=performance.now()+ms;!unused(this.profile);) {
      if(performance.now()>=end) return false
      await pause(50,undefined,{signal})
    }
    return true
  }

  async start(signal) {
    if(this.persistent) await this.#claim(signal)
    for(let attempt=1;;attempt++) {
      // The Chrome of an owner that was killed needs a moment to exit. One that a person opened
      // on this profile stays, and ours would only hand its page over to that one.
      if(this.persistent && !await this.#free(2000,signal)) throw inUse()
      try { return await this.#launch(await freePort(),signal) }
      catch(e) {
        // Another process took the port between the check and the launch. Or Chrome
        // had an update to install, and exited in order to start again as new.
        if(attempt>=(e.code==='port' ? 3 : e.exited ? 2 : 0) || this.failure) throw e
        if(e.exited) await pause(400,undefined,{signal})
      }
    }
  }

  async #launch(port,signal) {
    signal.throwIfAborted()
    if(this.failure) throw this.failure
    const {width,height}=this.viewport
    // Chrome exits when the debugging pipe closes. That covers an owner that is
    // killed outright, when no exit hook can run. No command goes through it.
    const child=this.child=spawn(this.path,[...(this.headless ? ['--headless=new'] : []),'--user-data-dir='+this.profile,
      '--remote-debugging-port='+port,'--remote-debugging-pipe','--window-size='+width+','+height,...switches,'about:blank'],
      // Windows ends the other children of Node in the very moment that Node ends, and the last
      // login with them. A detached one sees its pipe close, saves its cookies and then exits.
      {windowsHide:this.headless,detached:this.persistent,stdio:['ignore','ignore','pipe','pipe','pipe']})
    for(const stream of child.stdio) stream?.on('error',()=>{})
    child.stdio[4].resume()
    this.exited=new Promise(done=>{ child.once('exit',done); child.once('error',done) })
    // The endpoint must come from our own child, or a port that someone else owns could answer.
    const browser=await abortable(new Promise((done,reject)=>{
      let log=''
      child.once('error',e=>reject(fail('launch','Chrome did not start: '+e.message)))
      child.once('exit',code=>reject(fail('launch','Chrome exited during startup with code '+code+'. '+log.trim().slice(-300),{exited:true})))
      child.stderr.setEncoding('utf8').on('data',part=>{
        log=(log+part).slice(-4000)
        const found=/DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/devtools\/browser\/[\w-]+)\s/.exec(log)
        if(found) done({url:found[1],port:Number(found[2])})
        else if(/Cannot start http server for devtools/i.test(log)) reject(fail('port','The debugging port is taken.'))
      })
    }),signal).catch(async e=>{ await this.#kill(); throw e })
    if(browser.port!==port) throw fail('launch','Chrome opened an unexpected debugging port.')
    this.started=true
    child.once('exit',()=>this.stop(fail('closed','Chrome exited.')))
    await this.connect(browser.url,signal)
    // Every tab waits before its first script until it has its guards, also one that a page opens.
    await this.send('Target.setAutoAttach',{autoAttach:true,waitForDebuggerOnStart:true,flatten:true,filter:[{type:'page'}]},signal)
    const tabs=await this.until(()=>this.sessions.size && [...this.sessions.values()],signal)
    const tab=tabs.find(tab=>this.pages.get(tab.id)?.url==='about:blank')??tabs[0]
    await abortable(tab.prepared,signal)
    this.use(tab)
    this.ready=true
  }

  async #kill() {
    const {child}=this
    if(!running(child)) return
    // Closing the pipe is a clean shutdown and takes the helper processes along.
    for(const stream of [child.stdio[3],child.stdio[4]]) stream.destroy()
    const gone=ms=>Promise.race([this.exited.then(()=>true),pause(ms,false,{ref:false})])
    // A profile that stays gets more time to write its cookies.
    if(await gone(this.persistent ? 5000 : 1500)) return
    if(process.platform==='win32')
      await new Promise(done=>execFile(system32('taskkill.exe'),['/PID',String(child.pid),'/T','/F'],{windowsHide:true,timeout:5000},()=>done()))
    if(running(child)) child.kill('SIGKILL')
    await gone(3000)
  }

  // Windows holds the files for a moment after the exit.
  async #erase(ms) {
    for(const end=performance.now()+ms;;) {
      await rm(this.profile,{recursive:true,force:true}).catch(()=>{})
      if(!existsSync(this.profile)) return true
      if(performance.now()>=end) return false
      await pause(50)
    }
  }

  async #remove() {
    let profileRemoved=await this.#erase(2000), exited=!running(this.child)
    if(!profileRemoved && process.platform==='win32') {
      exited=await endOwners(ownersOf(this.profile))===0 && !running(this.child)
      profileRemoved=await this.#erase(1000)
    }
    return {ok:exited && profileRemoved,exited,profileRemoved}
  }
  // Never touches a Chrome that this one did not start: without a child there is nothing to end.
  async #keep() {
    let exited=!running(this.child)
    if(this.child && !this.started && !await this.#free(500)) exited=await endOwners(ownersOf(this.profile,true))===0 && !running(this.child)
    // The lock stays with a browser that may still be there.
    if(exited && this.lock!==undefined) { closeSync(this.lock); this.lock=undefined }
    return {ok:exited,exited,profileRemoved:false,persistent:true}
  }

  // Report only what was seen: the process is gone, and so is a temporary directory. A cleanup
  // that failed can be asked for again, and the exit hook stays for it.
  dispose() {
    return this.disposal??=(async()=>{
      this.stop(fail('closed','The browser was closed.'))
      try { this.ws?.close() } catch { /* It never connected. */ }
      await this.#kill()
      const result=await (this.persistent ? this.#keep() : this.#remove())
      if(result.ok) untrack(this)
      else this.disposal=undefined
      return result
    })()
  }
}

// A guest in a browser that runs already. It knows neither the process nor the profile, so
// there is nothing here that could end the one or delete the other.
class Guest extends Connection {
  attached=true
  viewport=null // The window of a person keeps its size.

  constructor(address) {
    super()
    this.address=address
  }

  // Resolves to the ID of the tab that was used last, if there is one on a web page.
  async start(signal) {
    const {address}=this
    if(proxied(address)) throw fail('attach','NODE_USE_ENV_PROXY sends this connection to a proxy. Add '+address.host+' to NO_PROXY.',{attempted:false})
    await this.connect(address.url??await browserUrl(address,signal),signal)
    this.headless=/\bHeadless/.test((await this.send('Browser.getVersion',{},signal)).userAgent)
    // Chrome lists its tabs by their last use. Not every debugging server has that list.
    const recent=await getJson(address,'/json/list',signal).catch(()=>[])
    signal.throwIfAborted()
    const fits=id=>permitted(this.pages.get(id)?.url)
    if(address.page && !fits(address.page)) throw fail(this.pages.has(address.page) ? 'blocked_url' : 'not_found','The tab of that cdpUrl is '+(this.pages.has(address.page) ? 'not on a web page.' : 'gone.'),{attempted:false})
    return address.page??[...(Array.isArray(recent) ? recent.map(t=>t?.id) : []),...this.pages.keys()].find(fits)
  }

  // Only hang up. The pages go on without us, so nothing of ours may stay in the way there.
  dispose() {
    return this.disposal??=(async()=>{
      const tabs=[...this.sessions.values()].filter(tab=>tab.context && !tab.failure)
      this.stop(fail('closed','The browser was closed.'))
      const {ws}=this
      if(ws?.readyState===WebSocket.OPEN) {
        const say=(method,params,sessionId)=>{ ws.send(JSON.stringify({id:++this.sequence,method,params,...(sessionId && {sessionId})})); return this.sequence }
        for(const {sessionId,context} of tabs) say('Runtime.evaluate',{uniqueContextId:context.id,expression:world+'("release")'},sessionId)
        if(this.denies) {
          // Downloads work again before close returns. The end of the connection also settles this call.
          const id=say('Browser.setDownloadBehavior',{behavior:'default'})
          await Promise.race([new Promise(done=>this.calls.set(id,{line:this,resolve:done,reject:done})),pause(1000,undefined,{ref:false})])
        }
      }
      const gone=new Promise(done=>ws ? ws.addEventListener('close',done,{once:true}) : done())
      if(ws && ws.readyState!==WebSocket.CLOSED) { ws.close(); await Promise.race([gone,pause(1000,undefined,{ref:false})]) }
      return {ok:true,exited:false,profileRemoved:false,attached:true}
    })()
  }
}

// ---------------------------------------------------------------- images

// Read the real size from the image, because callers map its pixels to the page.
function imageSize(data) {
  if(data.readUInt32BE(0)===0x89504e47) return {width:data.readUInt32BE(16),height:data.readUInt32BE(20)}
  if(data.toString('latin1',0,4)==='RIFF') {
    const kind=data.toString('latin1',12,16)
    if(kind==='VP8X') return {width:data.readUIntLE(24,3)+1,height:data.readUIntLE(27,3)+1}
    if(kind==='VP8L') { const bits=data.readUInt32LE(21); return {width:(bits&0x3fff)+1,height:(bits>>>14&0x3fff)+1} }
    return {width:data.readUInt16LE(26)&0x3fff,height:data.readUInt16LE(28)&0x3fff}
  }
  for(let i=2;i<data.length;i+=2+data.readUInt16BE(i+2)) {
    const marker=data[i+1]
    if(marker>=0xc0 && marker<=0xcf && ![0xc4,0xc8,0xcc].includes(marker)) return {width:data.readUInt16BE(i+7),height:data.readUInt16BE(i+5)}
  }
  throw fail('protocol','Chrome returned an unreadable image.')
}

// ---------------------------------------------------------------- public API

const buttonMask={left:1,right:2,middle:4}
const loadEvents={commit:'init',domcontentloaded:'DOMContentLoaded',load:'load',networkidle:'networkIdle'}

function filterOf(filter) {
  if(filter===undefined || filter===null || filter==='') return
  if(filter instanceof RegExp) return {source:filter.source,flags:filter.flags.replace(/[gy]/g,'')}
  if(typeof filter!=='string') throw fail('invalid','filter must be a string or a regular expression.')
  const match=/^\/(.+)\/([a-z]*)$/s.exec(filter)
  if(!match) return {literal:filter}
  try { new RegExp(match[1],match[2]) } catch { throw fail('invalid','filter is not a valid regular expression.') }
  return {source:match[1],flags:match[2].replace(/[gy]/g,'')}
}
const label=x=>typeof x==='string' && !!x.trim()
// Exactly one way to name an element. A target or a role next to a control or a selector
// is what that element must still be.
function queryOf({control,selector,target,role,exact}) {
  const direct=control!==undefined || selector!==undefined
  if(control!==undefined && !whole(control,1,Number.MAX_SAFE_INTEGER)) throw fail('invalid','control must be a control ID from a snapshot.')
  if(selector!==undefined && !label(selector)) throw fail('invalid','selector must be a CSS selector.')
  if(!(direct && target===undefined) && !label(target) && !(Array.isArray(target) && target.length && target.every(label)))
    throw fail('invalid',direct ? 'target must be a label.' : 'Pass target, selector or control.')
  if(role!==undefined && !label(role)) throw fail('invalid','role must be a string.')
  const named={target,role,exact:exact===true}
  return control!==undefined ? {control,expect:named} : selector!==undefined ? {selector,expect:named} : named
}

// Under way while the step looks for its control. Whoever awaits it gets the error.
const early=op=>{ const braced=op.brace(); braced.catch(()=>{}); return braced }
const dropdowns=['combobox','listbox']
const same=(a,b)=>!!norm(b) && (norm(a)===norm(b) || norm(a)===norm(clean(b)))
// Whether a press may go ahead, judged on the live labels at the very point that it lands on.
//   wanted      What the caller asked for. A partial match is a guess, and never commits.
//   exactLabel  The whole label that the caller agreed to. must makes it a condition for any control.
//   opens       The press opens a dropdown, whose text is only its current choice.
function authorize({name,tier,owner,point},{wanted,exactLabel,must=false,allowCommit,opens=false}) {
  if(!owner || opens && dropdowns.includes(owner.role)) owner={name,visible:''}
  // At a point, text around the spot is only a description. What can be pressed is the owner.
  if(point) name=owner.name||owner.visible
  const loud=isCommitText(owner.visible), commits=loud || isCommitText(owner.name), outer=!commits && isCommitText(name)
  // What a person reads decides. The accessible name will do if it does not hide a different text.
  const agreed=label(exactLabel) && (!outer && (same(exactLabel,owner.visible) ||
    same(exactLabel,owner.name) && (!loud || norm(owner.name).includes(norm(owner.visible)))) || !commits && same(exactLabel,name))
  if(commits || outer) {
    if(allowCommit===true && agreed) return
    const shown=clean([owner.visible,owner.name,name].find(isCommitText))
    if(tier>2) throw fail('inexact','"'+shown+'" needs its exact label, because it can commit something.',{attempted:false})
    throw fail('commit_unauthorized','"'+shown+'" can commit something. It needs allowCommit:true and its exact visible label.',{attempted:false})
  }
  if(must && !agreed) throw fail('stale','The label there is now "'+clean(owner.visible||owner.name||name)+'". Take a new snapshot.',{attempted:false})
  if(tier>2 && [wanted].flat().some(isCommitText)) throw fail('inexact','"'+clean(name)+'" is not the exact label, and that one can commit something.',{attempted:false})
}

// Input went out, so nobody knows what it did. An error that others can also see, such as
// the caller's own abort reason, is wrapped and never changed.
function uncertain(error,shared) {
  const marks={attempted:true,uncertain:true}
  if(!shared && typeof error?.code==='string' && Object.isExtensible(error)) return Object.assign(error,marks)
  const wrapped=fail(typeof error?.code==='string' ? error.code : shared ? 'aborted' : 'failed',String(error?.message??error),{cause:error,...marks})
  if(typeof error?.name==='string') wrapped.name=error.name
  return wrapped
}

// The displays that a format allows for a value, besides the value itself.
const formats={
  card16:v=>/^\d{16}$/.test(v=v.replace(/(?<=\d{4})[ \u00a0\u202f-](?=\d{4})/g,'')) && [v,...[' ','\u00a0','\u202f','-'].map(sep=>v.match(/.{4}/g).join(sep))],
  expiry:v=>/^(?:0[1-9]|1[0-2])\/?\d{2}$/.test(v) && [v.slice(0,2)+v.slice(-2),v.slice(0,2)+'/'+v.slice(-2)],
  phoneUS:v=>{
    const [,prefix,...part]=/^(\+1)? ?\(?(\d{3})\)?[ -]?(\d{3})-?(\d{4})$/.exec(v)??[]
    return part.length>0 && [(prefix??'')+part.join(''),...['('+part[0]+') ',part[0]+'-'].map(area=>(prefix ? '+1 ' : '')+area+part[1]+'-'+part[2])]
  },
  dateDMY:v=>isoDate(v) && ['/','.','-'].map(sep=>v.split('-').reverse().join(sep)),
  dateMDY:v=>isoDate(v) && ['/','.','-'].map(sep=>[v.slice(5,7),v.slice(8),v.slice(0,4)].join(sep)),
  number:v=>/^-?\d+(?:\.\d+)?$/.test(v) && []
}
const isoDate=v=>/^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0,10)===v
function formatOf(format,value) {
  if(format===undefined) return
  const shows=Object.hasOwn(formats,format) ? formats[format](value) : null
  if(!shows) throw fail('invalid',shows===null ? 'format must be '+Object.keys(formats).join(', ')+'.' : 'value does not fit the format '+format+'.')
  return {shows,number:format==='number'}
}

// A long number is only taken for a card if its check digit fits. Campaign and order IDs are long too.
const isCard=text=>{
  const digits=text.replace(/\D/g,'')
  return /^[2-6]/.test(digits) && [...digits].reverse().reduce((sum,d,i)=>sum+(i%2 ? d*2-(d>4 ? 9 : 0) : +d),0)%10===0
}
const showsSecret=text=>!!text && (redactCodes(text)!==text || (text.match(cardNumber)??[]).some(isCard))
// Why a picture of this page should not leave it, by the rules that redact a snapshot.
function exposures({foreign,text,fields}) {
  const filled=fields.filter(f=>f.filled)
  return [filled.some(f=>f.password) && 'password',
    (filled.some(f=>!f.password && (f.sensitive || protectedValue(f) || showsSecret(f.value))) || showsSecret(text)) && 'private value',
    foreign>0 && 'unreadable frame'].filter(Boolean)
}

// ---------------------------------------------------------------- tabs

const addressOf=page=>page.url||page.asked||'about:blank'
// A page without a title gets its address as one, and that can hold a secret.
function showTab(page,active) {
  const url=publicUrl(addressOf(page)), title=page.title??''
  let host=''
  try { ({host}=new URL(addressOf(page))) } catch { /* It has no address yet. */ }
  const bare=title===addressOf(page) || host && title.startsWith(host) && !/\s/.test(title)
  return {tabId:page.id,url,title:bare ? '' : clean(title),active}
}
// A whole title or URL comes before a part of one. A part must fit exactly one tab.
function tabFrom(tabs,target) {
  const missing=()=>fail('not_found','No tab matches '+JSON.stringify(target)+'. Use listTabs.')
  if(typeof target==='number') {
    if(!whole(target,0,Number.MAX_SAFE_INTEGER)) throw fail('invalid','A tab number counts from 0.')
    if(!tabs[target]) throw missing()
    return tabs[target]
  }
  if(!label(target)) throw fail('invalid','Name a tab by its tabId, its number or a part of its title or URL.')
  const own=tabs.find(page=>page.id===target), wanted=norm(target)
  if(own) return own
  for(const fits of [text=>text===wanted,text=>text.includes(wanted)]) {
    const hits=tabs.filter(page=>{ const {title,url}=showTab(page); return fits(norm(title)) || fits(norm(url)) })
    if(hits.length>1) throw fail('ambiguous','Ambiguous tab '+JSON.stringify(target)+': '+hits.length+' matches. Pass a tabId.',
      {tabs:hits.slice(0,8).map(page=>{ const {tabId,url,title}=showTab(page); return {tabId,url,title} })})
    if(hits.length) return hits[0]
  }
  throw missing()
}

export class CdpBrowser {
  #options
  #chrome=null
  #tail=Promise.resolve()
  #left=new Set() // Browsers that could not be cleaned up yet.
  #told=0 // The last docGen that the caller got.

  // persistent keeps one profile between runs, so a login lasts. It is ~/.slop/cdp-profile unless
  // profileDir or SLOP_CDP_PROFILE names another directory that only SlopDive uses.
  constructor({chromePath,profileRoot,headless=true,viewport={width:1280,height:800},timeoutMs=15000,persistent=false,profileDir,env=process.env}={}) {
    if(!whole(viewport?.width,100,8192) || !whole(viewport?.height,100,8192)) throw fail('invalid','viewport needs a width and height from 100 to 8192.')
    if(!whole(timeoutMs,1,600000)) throw fail('invalid','timeoutMs must be from 1 to 600000.')
    const root=resolve(profileRoot??join(tmpdir(),'slop-cdp-profiles'))
    if(realProfile.test(root+'\\')) throw fail('invalid','profileRoot must not be inside a real browser profile.')
    if(typeof persistent!=='boolean') throw fail('invalid','persistent must be true or false.')
    if(profileDir!==undefined && !persistent) throw fail('invalid','profileDir needs persistent:true.')
    this.#options={chromePath,root,headless,viewport:{width:viewport.width,height:viewport.height},timeoutMs,
      ...(persistent && {profileDir:dedicated(persistentDir(profileDir,env))})}
  }

  // Run one operation under a deadline and the caller's signal. Operations that act
  // take turns, because two interleaved mouse presses would corrupt each other. An operation
  // stays with the tab that is active when its turn comes. With tabs it is about the tabs
  // themselves, so it also works while the active one is gone or on a blocked page.
  async #run(name,{signal,timeoutMs=this.#options.timeoutMs,acts=false,docGen,tabs=false},work) {
    if(docGen!==undefined && !whole(docGen,1,Number.MAX_SAFE_INTEGER)) throw fail('invalid','docGen must be the number from a snapshot.')
    signal?.throwIfAborted()
    const chrome=this.#chrome
    if(chrome?.failure) throw chrome.failure
    if(!chrome?.ready) throw fail('not_open','The browser is not open. Call open first.')
    const start=performance.now(), scope=new AbortController()
    const timer=setTimeout(()=>scope.abort(fail('timeout',name+' timed out after '+timeoutMs+' ms')),timeoutMs)
    const relay=()=>scope.abort(signal.reason)
    signal?.addEventListener('abort',relay,{once:true})
    let release, dialogs, popups, brace
    // A step belongs to one document: that of the caller's docGen, or else the first one that answers.
    // Only a call that may be repeated, and so has no effect, can also ask the next one.
    let own=docGen
    const ask=async(call,args,options)=>{
      if(options?.repeat) return op.tab.page(call,args,scope.signal,options)
      const reply=await op.tab.page(call,args,scope.signal,{...options,docGen:own})
      own??=reply?.docGen
      return reply
    }
    const op={chrome,signal:scope.signal,attempted:false,left:()=>Math.max(0,start+timeoutMs-performance.now()),
      send:(method,params)=>op.tab.send(method,params,scope.signal),
      page:ask,
      // These two can change the page. The mark is set before anything is sent.
      act:(call,args,options)=>ask(call,args,{...options,op}),
      // The last look on this side happens in the same turn as the dispatch, for every single input.
      input:(method,params)=>{
        op.tab.check({acts:true,docGen:own})
        if(!op.tab.failure && !scope.signal.aborted) op.attempted=true
        return op.tab.send(method,params,scope.signal)
      },
      // Call it early, so that nobody has to wait, and await it before the first input.
      brace:()=>abortable(Promise.resolve((brace??=op.tab.brace()).ready),scope.signal),
      // What happens in this tab from now on is told with the result.
      on:tab=>{ op.tab=tab; dialogs=tab.dialogs.length; popups=tab.popups.length }}
    try {
      if(acts) release=await this.#turn(scope.signal)
      op.on(chrome.active)
      if(!tabs) {
        if(op.tab.failure) throw op.tab.failure
        if(name!=='navigate') op.tab.check({acts,docGen})
        // A popup puts this page in a background tab, where a capture can wait for a frame
        // forever. Only a headless browser has no window that this could raise on the host.
        if(op.tab.buried && chrome.headless) await op.send('Page.bringToFront')
      }
      const result=await work(op), {tab}=op
      // A list has no room for more. What there is to tell waits for the next step.
      if(Array.isArray(result)) return result
      if(name!=='navigate') tab.check()
      const extra={...(tab.dialogs.length>dialogs && {dialogs:tab.dialogs.slice(dialogs)}),
        ...(tab.popups.length>popups && {popups:tab.popups.slice(popups)}),
        // Blocked navigations and tabs, also one that the page tried after the last step.
        ...(tab.denied.length && {blocked:tab.denied.splice(0)})}
      return {...result,...extra,ms:round(performance.now()-start)}
    } catch(e) {
      throw op.attempted ? uncertain(e,e===chrome.failure || e===op.tab.failure || e===signal?.reason) : e
    } finally {
      brace?.end()
      release?.()
      clearTimeout(timer)
      signal?.removeEventListener('abort',relay)
    }
  }
  async #turn(signal) {
    const before=this.#tail
    let release
    const mine=new Promise(done=>{ release=done })
    this.#tail=before.then(()=>mine)
    try { await abortable(before,signal) }
    catch(e) { release(); throw e }
    return release
  }

  // cdpUrl is the debugging port of a browser that runs already, such as http://127.0.0.1:9222.
  // Without a url it goes on in the tab that was used last there. A url gets a tab of its own, so
  // that it never replaces a page of a person. pageId is the tabId of the active tab.
  async open({url='about:blank',headless=this.#options.headless,cdpUrl,persistent,profileDir,timeoutMs=this.#options.timeoutMs,signal}={}) {
    const start=performance.now(), href=allowedUrl(url), address=cdpUrl===undefined ? undefined : debugAddress(cdpUrl)
    if(address && (persistent || profileDir!==undefined || this.#options.profileDir!==undefined))
      throw fail('invalid','cdpUrl is for a browser with a profile of its own, so it cannot be combined with persistent or profileDir.',{attempted:false})
    signal?.throwIfAborted()
    // Another open can start while this one waits, so look again after each close.
    while(this.#chrome) await this.close()
    const path=address ? undefined : this.#options.chromePath??findChromeExecutable()
    if(!address && (!path || !existsSync(path))) throw fail('no_browser','Chrome or Edge was not found. Set CHROME_PATH.')
    const chrome=this.#chrome=address ? new Guest(address) :
      new Chrome({path,root:this.#options.root,profileDir:this.#options.profileDir,headless:headless!==false,viewport:this.#options.viewport})
    const scope=new AbortController()
    const timer=setTimeout(()=>scope.abort(fail('timeout','open timed out after '+timeoutMs+' ms')),timeoutMs)
    const relay=()=>scope.abort(signal.reason)
    signal?.addEventListener('abort',relay,{once:true})
    try {
      const last=await chrome.start(scope.signal), blank=href==='about:blank'
      let at
      if(address && (!blank || !last)) at=await this.#visit(chrome,href,'domcontentloaded',scope.signal)
      else {
        if(address) chrome.use(await chrome.join(last,scope.signal))
        at=blank ? await chrome.active.page('place',{},scope.signal,{repeat:true}) : await this.#go(chrome.active,href,'domcontentloaded',scope.signal)
      }
      chrome.active.check()
      chrome.ready=true
      this.#told=at.docGen
      return {ok:true,pageId:chrome.active.id,url:publicUrl(at.url),title:clean(at.title),docGen:at.docGen,sameDocument:false,
        ...(address ? {attached:true} : {pid:chrome.child.pid}),ms:round(performance.now()-start)}
    } catch(e) {
      // A close or a crash during the launch can surface anywhere. Report the cause.
      const cause=scope.signal.aborted ? scope.signal.reason : chrome.failure??e
      await this.#retire(chrome)
      throw cause
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort',relay)
    }
  }

  async #go(tab,href,waitUntil,signal) {
    const event=loadEvents[waitUntil], denied=tab.denied.length
    tab.banned=''
    const {loaderId,errorText,isDownload}=await tab.send('Page.navigate',{url:href},signal)
    if(errorText && tab.denied.length>denied) throw fail('blocked_url','The page redirected to a blocked URL ('+tab.denied.pop()+').')
    if(errorText || isDownload) throw fail('navigation','Navigation failed: '+(isDownload ? 'the URL is a download' : errorText))
    // No loader means a move within the same document. A redirect in the page can
    // replace our document before it is ready, so accept the ones after it too.
    if(loaderId) await tab.until(()=>{
      const mine=tab.loaders.findIndex(l=>l.id===loaderId)
      return mine>=0 && tab.loaders.slice(mine).some(l=>l.events.has(event)) && tab.context
    },signal)
    const at=await tab.page('place',{},signal,{repeat:true})
    tab.check()
    if(!/^(?:https?:|about:blank)/.test(at.url)) throw fail('navigation','Navigation failed: the page could not be loaded')
    return {...at,sameDocument:!loaderId}
  }
  // Open an address in a new tab. If that fails, the tab goes again and the one before is back.
  async #visit(chrome,href,waitUntil,signal,begin) {
    const before=chrome.active, tab=await chrome.create(signal)
    chrome.use(tab)
    begin?.(tab)
    try { return href==='about:blank' ? await tab.page('place',{},signal,{repeat:true}) : await this.#go(tab,href,waitUntil,signal) }
    catch(e) {
      chrome.drop(tab)
      if(before) { chrome.use(before); chrome.raise(before).catch(()=>{}) }
      throw e
    }
  }

  async navigate(url,{waitUntil='domcontentloaded',timeoutMs=this.#options.timeoutMs,signal}={}) {
    const href=allowedUrl(url)
    if(!Object.hasOwn(loadEvents,waitUntil)) throw fail('invalid','waitUntil must be '+Object.keys(loadEvents).join(', ')+'.')
    return this.#run('navigate',{signal,timeoutMs,acts:true},async op=>{
      op.attempted=true
      const at=await this.#go(op.tab,href,waitUntil,op.signal)
      this.#told=at.docGen
      return {ok:true,url:publicUrl(at.url),title:clean(at.title),docGen:at.docGen,sameDocument:at.sameDocument}
    })
  }

  // ---- tabs. Every one of them follows the rules of the first. A tab that a page opens is in the
  // list at once, but only switchTab makes it the active one.

  async listTabs({timeoutMs,signal}={}) {
    return this.#run('listTabs',{signal,timeoutMs,tabs:true},async({chrome,signal})=>
      (await chrome.list(signal)).map(page=>showTab(page,page.id===chrome.active.id && !chrome.active.failure)))
  }

  async newTab(url='about:blank',{waitUntil='domcontentloaded',timeoutMs,signal}={}) {
    const href=allowedUrl(url)
    if(!Object.hasOwn(loadEvents,waitUntil)) throw fail('invalid','waitUntil must be '+Object.keys(loadEvents).join(', ')+'.')
    return this.#run('newTab',{signal,timeoutMs,acts:true,tabs:true},async op=>
      this.#here(await this.#visit(op.chrome,href,waitUntil,op.signal,tab=>{ op.on(tab); op.attempted=href!=='about:blank' }),op.tab))
  }

  // target is a tabId, a number from the list or a part of a title or URL that fits one tab only.
  // The document of the tab is still the same one, so its docGen and its controls still count.
  async switchTab(target,{timeoutMs,signal}={}) {
    return this.#run('switchTab',{signal,timeoutMs,acts:true,tabs:true},async op=>{
      const {chrome}=op, find=async()=>tabFrom(await chrome.list(op.signal),target)
      const page=await find().catch(async e=>{
        // A tab that is still loading has no title yet.
        const late=[...chrome.sessions.values()].filter(tab=>!tab.arrived)
        if(e.code!=='not_found' || typeof target==='number' || !late.length) throw e
        await Promise.all(late.map(tab=>tab.arrive(op.signal).catch(()=>{})))
        return find()
      })
      if(!permitted(addressOf(page))) throw fail('blocked_url','That tab is not on a web page.')
      return this.#enter(op,await chrome.join(page.id,op.signal))
    })
  }

  // Without a tabId it closes the active tab. The tab that opened that one comes next, or else its
  // neighbour. The last tab that can be used stays, since close is what ends the browser.
  async closeTab(tabId,{timeoutMs,signal}={}) {
    if(tabId!==undefined && !label(tabId)) throw fail('invalid','tabId must be one from listTabs.')
    return this.#run('closeTab',{signal,timeoutMs,acts:true,tabs:true},async op=>{
      const {chrome}=op, tabs=await chrome.list(op.signal), id=tabId??chrome.active.id, at=tabs.findIndex(page=>page.id===id)
      // The active tab can have closed itself. Then the change to the next one is left to do.
      const leaves=id===chrome.active.id || !!chrome.active.failure
      if(at<0 && id!==chrome.active.id) throw fail('not_found','No tab has that tabId. Use listTabs.')
      const others=tabs.filter(page=>page.id!==id && permitted(addressOf(page)))
      if(!others.length) throw fail('last_tab','That is the last tab. Use close to end the browser.')
      const heir=leaves && (others.find(page=>page.id===tabs[at]?.opener)??others.find(page=>tabs.indexOf(page)>at)??others.at(-1))
      // Be sure of the next tab before this one goes.
      const next=heir ? await chrome.join(heir.id,op.signal) : chrome.active
      if(at>=0) {
        op.attempted=true
        await chrome.send('Target.closeTarget',{targetId:id},op.signal)
        await chrome.until(()=>!chrome.pages.has(id),op.signal)
        op.attempted=false
      }
      if(heir) return {closed:id,...await this.#enter(op,next)}
      return {closed:id,...this.#here(await op.page('place',{},{repeat:true}),op.tab)}
    })
  }

  async #enter(op,tab) {
    await op.chrome.raise(tab,op.signal)
    op.on(tab)
    await tab.arrive(op.signal)
    tab.check()
    return this.#here(await op.page('place',{},{repeat:true}),tab)
  }
  #here(at,tab) {
    this.#told=at.docGen
    return {ok:true,tabId:tab.id,url:publicUrl(at.url),title:clean(at.title),docGen:at.docGen}
  }

  // Rows use the UIA type names, so the surface and macro code can read them as they are.
  // docGen changes only when another document replaces the page, never for a move to #part.
  // sameDocument says whether that is still the document of the last open, navigate or snapshot.
  //
  // With delta:true, controls has only what is new since the last snapshot: the added ones first, then
  // the changed ones, and always the one with the focus and those of an open dialog. The others are
  // counted, and their numbers still work. Everything else, such as text and hasPassword, still
  // covers the whole page. A new document, another tab or fresh:true gives a full one, with
  // delta:false. omitted counts the controls that no snapshot has shown as they are now.
  async snapshot({includeText=true,filter,limit=250,delta=false,fresh=false,signal}={}) {
    if(!whole(limit,1,5000)) throw fail('invalid','limit must be from 1 to 5000.')
    const pattern=filterOf(filter), mark=crypto.randomUUID()
    return this.#run('snapshot',{signal},async op=>{
      const {tab}=op, since=delta===true && fresh!==true ? tab.mark : undefined
      const view=await op.page('snapshot',{text:includeText!==false,filter:pattern,limit,since,mark},{repeat:true})
      // Only an answer that came through counts as seen. After any other one the next is full.
      tab.mark=mark
      const sameDocument=view.docGen===this.#told
      this.#told=view.docGen
      return {title:clean(view.title),url:publicUrl(view.url),docGen:view.docGen,sameDocument,delta:view.delta,controls:view.controls,
        ...(view.delta && {addedCount:view.addedCount,changedCount:view.changedCount,removedCount:view.removedCount,unchangedCount:view.unchangedCount,totalCount:view.totalCount}),
        text:clean(view.text),hasPassword:view.hasPassword,
        // Never let a caller take a cut view as proof that something is absent.
        partial:!!(view.omitted || view.textCut || view.foreignFrames),
        ...(view.modal && {modal:clean(view.modal)}),...(view.omitted && {omitted:view.omitted}),...(view.textCut && {textCut:true}),
        ...(view.foreignFrames && {foreignFrames:view.foreignFrames})}
    })
  }

  // Every press goes through here. The spot carries the live labels where it will land, and
  // the page lets the press pass only while they are the same. If a hover changed a label,
  // the page has not seen the press, so the new label is judged in the same way.
  async #press(op,spot,rules,{button='left',count=1,again=()=>op.page('aim',{id:spot.id,expect:{target:spot.name}})}={}) {
    const {tab}=op
    for(let passed=0,tries=0;;) {
      await op.brace()
      authorize(spot,rules)
      const {x,y}=spot, events=[{type:'mouseMoved',x,y,button:'none',buttons:0}]
      for(let clickCount=passed+1;clickCount<=count;clickCount++)
        events.push({type:'mousePressed',x,y,button,buttons:buttonMask[button],clickCount},{type:'mouseReleased',x,y,button,buttons:0,clickCount})
      tab.presses=0
      // Sent together, in order. Waiting for each reply would wait for a rendered frame.
      await Promise.all(events.map(event=>op.input('Input.dispatchMouseEvent',event)))
      const after=await op.page('landed',{},{repeat:true})
      passed+=tab.presses
      // In a new document there is nobody left to ask, but each press that passed was reported.
      if(after.armed ? after.seen && !after.refused : passed>=count) return after
      if(!after.armed) throw fail('navigated','The page changed before the click arrived. Take a new snapshot.')
      if(after.refused==='blocked_url') throw fail('blocked_url','That link was changed to a blocked URL.')
      if(after.refused!=='changed' || ++tries>4) throw fail('moved','The page moved and the click would have landed on something else. Take a new snapshot.')
      spot={...await again(),tier:spot.tier}
    }
  }

  // With control, selector or x and y, the role, target and exactLabel are conditions: the
  // element must still have them. A label that commits something needs allowCommit:true and an
  // exactLabel that is its whole visible label. docGen ties the click to one document.
  async click({target,selector,control,role,exact=false,exactLabel,allowCommit=false,docGen,x,y,double=false,button='left',signal}={}) {
    if(!Object.hasOwn(buttonMask,button)) throw fail('invalid','button must be left, right or middle.')
    if(exactLabel!==undefined && !label(exactLabel)) throw fail('invalid','exactLabel must be the whole label of the control.')
    const byPoint=target===undefined && selector===undefined && control===undefined && x!==undefined
    if(byPoint && ![x,y].every(n=>Number.isFinite(n) && n>=0)) throw fail('invalid','x and y must be positions in the viewport.')
    if(byPoint && role!==undefined && !label(role)) throw fail('invalid','role must be a string.')
    const query=byPoint ? {x,y,expect:{role}} : queryOf({target,selector,control,role,exact})
    return this.#run('click',{signal,acts:true,docGen},async op=>{
      early(op)
      const aim=()=>op.page(byPoint ? 'aimAt' : 'aim',query), spot=await aim()
      const again=byPoint ? aim : ()=>op.page('aim',{id:spot.id,expect:query.expect??query})
      const after=await this.#press(op,spot,{wanted:target,exactLabel,must:exactLabel!==undefined,allowCommit},{button,count:double ? 2 : 1,again})
      return {ok:true,clicked:clean(spot.name),x:spot.x,y:spot.y,url:publicUrl(after.url),title:clean(after.title)}
    })
  }

  // The field gets trusted input events at once. As with a person typing, its change
  // event fires once, when Enter is pressed or the focus moves on. The field must then hold
  // the value to the letter. A field that rewrites it, such as 12500 to 12,500, needs a format:
  // card16, expiry, phoneUS, dateDMY, dateMDY or number. Enter presses the default button of the
  // form. If that one commits something, it needs allowCommit:true.
  async fill({target,selector,control,role,exact,value,format,docGen,replace=true,enter=false,allowCommit=false,verify=true,signal}={}) {
    if(typeof value!=='string' && !Number.isFinite(value)) throw fail('invalid','value must be a string or a number.')
    const query=queryOf({target,selector,control,role,exact}), text=String(value), shape=formatOf(format,text)
    if(shape && replace===false) throw fail('invalid','format needs the whole value, so it cannot be used with replace:false.')
    const mayEnter=({owner})=>{
      const shown=allowCommit!==true && [owner?.visible,owner?.name].find(isCommitText)
      if(shown) throw fail('commit_unauthorized','Enter would press "'+clean(shown)+'", which can commit something. It needs allowCommit:true.',{attempted:false})
    }
    return this.#run('fill',{signal,acts:true,docGen},async op=>{
      const braced=early(op)
      if(enter) mayEnter(await op.page('enterTarget',query))
      const field=await op.act('focusField',{...query,value:text,replace:replace!==false})
      await braced
      if(!field.done && text) await op.input('Input.insertText',{text})
      let check
      if(verify!==false) {
        check=await op.act('checkField',{value:text,replace:replace!==false,format:shape})
        if(!check.verified) {
          const shown=check.row && presentRow(check.row).value
          throw fail('unverified','"'+clean(field.name)+'" did not keep the value.',shown!==undefined && {actual:shown})
        }
      }
      if(enter) {
        const key={key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13}
        // The value can have changed the button, so its label counts again right before the key.
        mayEnter(await op.page('beforeEnter',{}))
        await Promise.all([op.input('Input.dispatchKeyEvent',{type:'keyDown',...key,text:'\r',unmodifiedText:'\r'}),op.input('Input.dispatchKeyEvent',{type:'keyUp',...key})])
      }
      return {ok:true,filled:clean(field.name),verified:!!check?.verified,...(check?.formatted && {formatted:true})}
    })
  }

  // option can also be the internal value of an option, except for one whose visible label
  // commits something. That needs allowCommit:true and the visible label itself. The result is
  // only ok if the page shows the option as selected afterwards.
  async select({target,selector,control,role,exact,option,exactLabel,allowCommit=false,docGen,signal}={}) {
    if(!label(option)) throw fail('invalid','option must be the label of an option.')
    if(exactLabel!==undefined && !label(exactLabel)) throw fail('invalid','exactLabel must be the whole label of the option.')
    const query=queryOf({target,selector,control,role,exact}), rules={wanted:option,exactLabel:exactLabel??option,must:exactLabel!==undefined,allowCommit}
    return this.#run('select',{signal,acts:true,docGen},async op=>{
      early(op)
      const list=await op.page('openSelect',{...query,option})
      // A dropdown called "Post to" only opens. A button called "Delete" may do more than that.
      const opener=dropdowns.includes(list.role) ? {wanted:target,exactLabel:list.tier<3 ? list.name : undefined,allowCommit:true,opens:true} :
        {wanted:target,exactLabel:target,allowCommit}
      authorize(list,opener)
      const unproven=name=>({ok:false,selected:clean(name),verified:false,attempted:true,uncertain:true,code:'unverified',
        error:'Nothing on the page shows that "'+clean(name)+'" is selected now. Take a new snapshot.'})
      if(list.native) {
        authorize({name:list.optionName,tier:list.optionTier},rules)
        const {verified,gone}=await op.act('setSelect',{id:list.id,index:list.index,label:list.optionName})
        if(gone) return unproven(list.optionName)
        if(!verified) throw fail('unverified','"'+clean(list.name)+'" did not keep the option.')
        return {ok:true,selected:clean(list.optionName),verified}
      }
      if(!list.open) await this.#press(op,list,opener)
      for(let typed=false;;) {
        const hit=await op.act('chooseOption',{option,typed,ms:Math.min(5000,op.left()*.8)})
        if(hit.type) {
          // A search box filters the list down to the option.
          await op.input('Input.insertText',{text:option})
          typed=true
          continue
        }
        if(hit.missing) {
          // Close what this step opened. Escape could close the dialog around it.
          if(!list.open) await op.page('aim',query).then(spot=>this.#press(op,{...spot,tier:list.tier},opener)).catch(()=>{})
          throw fail('not_found','No option "'+clean(option)+'" in "'+clean(list.name)+'"',{options:hit.options.map(clean)})
        }
        await this.#press(op,hit,rules)
        const {verified}=await op.page('optionResult',{name:hit.name},{repeat:true})
        return verified ? {ok:true,selected:clean(hit.name),verified} : unproven(hit.name)
      }
    })
  }

  async scroll({direction='down',amount=400,selector,signal}={}) {
    if(!['up','down','left','right'].includes(direction)) throw fail('invalid','direction must be up, down, left or right.')
    if(!Number.isFinite(amount) || amount<=0) throw fail('invalid','amount must be a positive number of pixels.')
    if(selector!==undefined) queryOf({selector})
    return this.#run('scroll',{signal,acts:true},async op=>{
      const {docGen,...result}=await op.act('scroll',{direction,amount,selector})
      return {ok:true,...result}
    })
  }

  // Resolve the moment the condition holds and the DOM has been still for settleMs.
  // If the page never goes still, a condition that holds at the deadline returns
  // settled:false. A condition that does not hold throws.
  async waitFor({text,selector,target,absent=false,settleMs=120,ms=5000,signal}={}) {
    if([text,selector,target].filter(x=>x!==undefined).length>1) throw fail('invalid','Wait for one of text, selector or target.')
    if(text!==undefined && !label(text)) throw fail('invalid','text must not be empty.')
    if(selector!==undefined || target!==undefined) queryOf({selector,target})
    else if(text===undefined && absent) throw fail('invalid','absent needs text, selector or target.')
    if(!whole(ms,1,600000) || !whole(settleMs,0,60000)) throw fail('invalid','ms and settleMs must be whole milliseconds.')
    const start=performance.now(), token=crypto.randomUUID()
    // The page keeps the deadline. The margin here is for one that cannot answer.
    return this.#run('waitFor',{signal,timeoutMs:ms+500},async op=>{
      const stop=()=>op.tab.context && op.tab.page('cancel',{token}).catch(()=>{})
      op.signal.addEventListener('abort',stop,{once:true})
      const {met,settled,matched}=await op.page('wait',
        ()=>({token,text,selector,target,absent:absent===true,settleMs,ms:Math.max(0,start+ms-performance.now())}),{repeat:true})
      if(!met) throw fail('timeout','Timed out after '+ms+' ms waiting for '+
        (text!==undefined ? 'text "'+text+'"' : selector!==undefined ? 'selector '+selector : '"'+[target].flat().join('" or "')+'"')+(absent ? ' to go away' : ''))
      return {ok:true,elapsedMs:round(performance.now()-start),matched:clean(matched),settled}
    })
  }

  // A picture cannot be redacted. One of a page that shows a password, another private value
  // or a frame that nobody can read is refused, unless a trusted caller passes allowSensitive.
  async screenshot({format='jpeg',quality=80,max=1024,fullPage=false,allowSensitive=false,signal}={}) {
    const kind=format==='jpg' ? 'jpeg' : format
    if(!['jpeg','png','webp'].includes(kind)) throw fail('invalid','format must be jpeg, png or webp.')
    if(!whole(quality,1,100)) throw fail('invalid','quality must be from 1 to 100.')
    if(!whole(max,16,16384)) throw fail('invalid','max must be from 16 to 16384.')
    return this.#run('screenshot',{signal},async op=>{
      const inspect=async()=>{
        if(allowSensitive===true) return
        const reasons=exposures(await op.page('surface',{},{repeat:true}))
        if(reasons.length) throw fail('SENSITIVE_SCREENSHOT','No picture was taken, because the page shows a '+reasons.join(' and a ')+'. Use snapshot, which redacts it.',{reasons})
      }
      await inspect()
      const {cssContentSize:page,cssVisualViewport:view,visualViewport:real}=await op.send('Page.getLayoutMetrics')
      const size=op.chrome.viewport??{width:view.clientWidth,height:view.clientHeight}
      const area=fullPage ? {x:0,y:0,width:page.width,height:page.height} : {x:view.pageX,y:view.pageY,...size}
      const scale=Math.min(1,max/Math.max(area.width,area.height))
      // A person can have zoomed the page or have a dense screen. A clip is measured after the zoom
      // and before the density, and the image has to come out in pixels of the page.
      const zoom=op.chrome.viewport ? 1 : view.zoom??1, fine=op.chrome.viewport ? scale : scale*view.clientWidth/real.clientWidth
      const clip={x:area.x*zoom,y:area.y*zoom,width:area.width*zoom,height:area.height*zoom,scale:fine}
      const {data}=await op.send('Page.captureScreenshot',{format:kind,...(kind!=='png' && {quality}),optimizeForSpeed:true,
        captureBeyondViewport:fullPage===true,...((fullPage || fine!==1) && {clip})})
      // The page kept running. A value that has turned up since can be in the picture.
      await inspect()
      // Divide a position in the image by scale to get one in the page area.
      return {data,mimeType:'image/'+kind,...imageSize(Buffer.from(data,'base64')),scale}
    })
  }

  async #retire(chrome) {
    this.#left.add(chrome)
    const result=await chrome.dispose()
    if(result.ok) this.#left.delete(chrome)
    if(this.#chrome===chrome) this.#chrome=null
    return result
  }
  // Safe to call at any time, also during open and more than once. ok means that the process
  // and the profile are seen to be gone. If not, call close again to have another try. A persistent
  // profile stays, so there ok only means that the process is gone. A browser of somebody else
  // keeps running, and attached:true says so.
  async close() {
    const all=await Promise.all([...new Set([...this.#left,this.#chrome])].filter(Boolean).map(chrome=>this.#retire(chrome)))
    const results=all.filter(r=>!r.attached), guest=all.find(r=>r.attached)
    if(guest && !results.length) return guest
    const exited=results.every(r=>r.exited), profileRemoved=results.every(r=>r.profileRemoved)
    if(this.#options.profileDir!==undefined) return {ok:exited,exited,profileRemoved:false,persistent:true}
    return {ok:exited && profileRemoved,exited,profileRemoved}
  }
}
