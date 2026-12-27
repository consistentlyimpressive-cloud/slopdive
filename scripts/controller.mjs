import { execFile, spawn } from 'node:child_process'
import {locateHint} from './fara.mjs'
import {prepareLookup,assistance} from './lookup.mjs'
import {imageRestricted} from './plan-check.mjs'
import {compileTask,runTask,localModel} from './task.mjs'
import {compileHybrid,runHybrid} from './hybrid.mjs'
import {compileWorkflow,rebindMovedClick,runWorkflow} from './workflow.mjs'
import * as macroMod from './macro.mjs'
import * as jitMod from './workflow-jit.mjs'
import {createWorkflowMemory} from './workflow-memory.mjs'
import {buildWebSurface,createSurfaceTracker,privateField,redactCodes} from './web-surface.mjs'
import {waitUntilSettled} from './fast-settle.mjs'
import {ensureLocalModel,createFaraClient,recommendCapturePreset} from './model-host.mjs'
import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { lstatSync, readFileSync, statSync } from 'node:fs'
import { win32 } from 'node:path'
import { compactControls, expandBatch as expandSequences, sequences } from './sequences.mjs'
import { runPlan, decision, compile, chord, changesDocument, destructiveKey, titleHint } from './plan.mjs'
import { LiveFeed, liveOptions } from './live.mjs'
import { compileFlow, executeFlow } from './flow.mjs'
import { compileObjective, executeObjective, verifyObjectiveCrop } from './objective.mjs'
import { routineRequest, executeRoutine } from './routines.mjs'
import { compileDrawing } from './draw.mjs'
import { appendAdvice, tooManyStepsMessage, unknownFieldAdvice, withOpExample } from './op-examples.mjs'

const binary = fileURLToPath(new URL('./Slop.exe', import.meta.url))
const macroBatch=Symbol('internal macro verification')
const macroKeyboard=Symbol('verified macro keyboard owner')
// Carries the token of the running macro. Only its own native jobs may start while it runs.
const macroOwner=Symbol('internal macro ownership')
const activeJob='Wait or collect the active job first. Concurrent input is not queued.'
const addressRe=/^(address and search bar|search or enter (an )?address|search with .{1,40} or enter address)$/i
const isAddressBar=c=>c?.type==='Edit' && addressRe.test(c.name?.trim()??'')
const visibleControl=c=>!c.offscreen && !c.isOffscreen && !c.hidden && c.visible!==false && c.isVisible!==false
const directControl=c=>Number.isSafeInteger(c?.control) && c.control>0 && visibleControl(c) &&
  c.enabled!==false && !c.disabled && !c.stale && !c.changed && !c.coordinateOnly
function isChromeLoading(controls,bar,top,app){
  // UIA coordinates are screen-relative. Prefer the address bar over any
  // Back/Forward buttons in the document, even when the window is moved.
  if(!bar && !/^(chrome|msedge|firefox|brave|vivaldi|opera)(\.exe)?$/i.test(app))return false
  const stops=controls.filter(c=>c.type==='Button' && c.enabled && /^stop$/i.test(c.name))
  if(!stops.length)return false
  // The lightweight taskState response can omit the window rectangle.
  top??=Math.min(...controls.map(c=>c.bounds?.y??Infinity))
  const inToolbar=c=>Number.isFinite(c.bounds?.y) && c.bounds.y>=top && c.bounds.y<=top+120
  return stops.some(c=>{
    if(!inToolbar(c))return false
    const y=c.bounds.y
    if(controls.some(d=>d.type==='Document' && d.bounds && y>=d.bounds.y && y<d.bounds.y+d.bounds.h))return false
    const alongside=peer=>inToolbar(peer) && Math.abs(peer.bounds.y-y)<=36
    if(bar)return alongside(bar)
    return controls.some(peer=>peer.type==='Button' && /^(back|forward)$/i.test(peer.name) && alongside(peer))
  })
}
const sensitiveParam=/^(?:token|code|key|api_key|apikey|auth|session|sig|signature|secret|password|access_token|id_token|state)$/i
function sanitizePageUrl(raw){
  if(typeof raw!=='string' || !raw.trim())return
  try{
    const value=raw.trim()
    const url=new URL(/^[a-z][\w+.-]*:\/\//i.test(value)?value:'https://'+value)
    if(!/^https?:$/.test(url.protocol) || url.origin.length>140)return
    url.username=url.password=''
    for(const key of new Set(url.searchParams.keys())){
      if(sensitiveParam.test(key))url.searchParams.set(key,'[redacted]')
    }
    if(/access_token|token|code/i.test(decodeURIComponent(url.hash)))url.hash=''
    return url.href.replaceAll('%5Bredacted%5D','[redacted]').slice(0,140)
  }catch{return undefined}
}

// JSON Lines is delimited by LF. readline also treats U+2028 and U+2029
// inside a JSON string as line endings, corrupting otherwise valid packets.
export function onJsonLines(stream,onLine,onEnd) {
  let rest=''
  stream.setEncoding('utf8')
  stream.on('data',chunk=>{
    const lines=(rest+chunk).split('\n')
    rest=lines.pop()
    for(const line of lines) onLine(line)
  })
  stream.once('end',()=>{
    if(rest) onLine(rest)
    onEnd?.()
  })
}

const operations = {
  reflex:'window frame x y color tol minArea region times ms unique untilText stableFrames', activate:'window control action background ms allowOffscreen', pageText:'window limit find', moveRel:'window dx dy',
  findVisual:'window frame text labels color icon region tol minArea unique limit',
  windows: 'title exact pid', launch: 'app', open:'app', focus: 'window frame x y', place: 'window mode x y w h',
  see:'window ms max',
  state:'window title', until:'window title ms any', observe:'window mode interval x y w h version after ms settle',
  remember:'window target control frame x y', use:'window target button count modifiers',
  look:'window title pid max limit locate', ui: 'window title limit control exact scope includeText allowOffscreen fresh region', controls:'window allowOffscreen', shot: 'window display frame x y w h max crop pad control png copyToClipboard grid marks som quality settle settleMs maxSettleMs minChangeMs diff diffPad zoom',
  waitStable:'window stableMs maxMs minChangeMs',
  scrollIntoView:'window control background allowOffscreen', selectItem:'window control option exact allowOffscreen background',
  value:'window control', setValue:'window control text acceptedValues allowOffscreen background', settle:'window quietMs ms scope limit includeText fresh',
  mark: 'window display x y w h frame control crop pad', ocr:'window display x y w h max frame control crop pad title language limit uncovered fresh',
  watch:'frame output ms settle crop pad language title limit max', wait: 'title ms window x y w h settle',
  picker: 'window keys title files ms settle multi', filePick: 'window pid path ms', menu: 'window frame x y title ms',
  peek:'window max frame region strict',
  hover:'window frame mark', move: 'x y window frame control mark', click: 'x y window frame mark button count modifiers control editOnly popup hold allowOffscreen requireActive',
  drag: 'x y toX toY window frame mark button modifiers ms gapMs requireActive', stroke:'points window frame button ms gapMs requireActive',
  tap:'x y window frame button ms gapMs requireActive', scroll: 'x y window frame modifiers dx dy',
  key: 'window keys control title hold', text: 'window text control', pasteText: 'window text control'
}
const numeric = 'window display limit x y w h max frame control count ms toX toY dx dy pad settle interval version after pid'.split(' ')
numeric.push('hold','quality','tol','minArea','times')
const targetName=/^[A-Za-z][A-Za-z0-9_.-]{0,31}$/
const placeModes=['bounds','maximize','minimize','restore']
const feedbackInputs=['click','key','text','pasteText','scroll','drag','stroke','tap','use']
const observerModes={start:'window interval x y w h',check:'window version',wait:'window after ms settle',status:'window',stop:''}
const required = {
  reflex:'window', findVisual:'window', activate:'window control', pageText:'window', moveRel:'window dx dy',
  observe:'mode', controls:'window', until:'window title', state:'window', remember:'window target', use:'window target',
  value:'window control', setValue:'window control text', settle:'window',
  scrollIntoView:'window control', selectItem:'window control option',
  launch: 'app', open:'app', see:'window', focus: 'window', place: 'window', ui: 'window', move: 'x y', click: 'x y',
  picker: 'window keys title files', filePick: 'window pid path', menu: 'window x y title',
  hover:'frame mark', drag: 'x y toX toY', stroke:'points', tap:'x y', scroll: 'x y', key: 'window keys', text: 'window text', pasteText: 'window text'
}
export const actionSchema = {
  type: 'object', additionalProperties: false, required: ['op'],
  properties: {
    op: {type:'string', enum:[...Object.keys(operations),'sequence']},
    scope:{type:'string',enum:['page','window','panel'],description:'For ui and settle, use page to exclude browser toolbars or window for the entire window. For ui, panel reads only the pane that has the focus.'},
    includeText:{type:'boolean',description:'For ui/settle, also include offscreen readable Text nodes in document order for zero-screenshot page reading.'},
    fresh:{type:'boolean',description:'For ui/settle, walk the live UI tree. For ocr, read live pixels.'},
    strict:{type:'boolean',description:'For peek, require the requested region to be fully visible.'},
    icon:{type:'string',description:'findVisual. A name saved by remember with frame, x and y in this session.'},
    labels:{type:'array',maxItems:20,items:{type:'string'},description:'findVisual. Locate several labels in one OCR pass and return the lines of the region. Use [] for the lines alone.'},
    quietMs:{type:'integer',minimum:0,maximum:60000,description:'For settle, how long the UI must remain unchanged in milliseconds. Defaults to 40.'},
    stableMs:{type:'integer',minimum:40,maximum:1000,description:'waitStable. How long the pixels must stay unchanged.'},
    maxMs:{type:'integer',minimum:100,maximum:15000,description:'waitStable. Longest total wait.'},
    settleMs:{type:'integer',minimum:40,maximum:1000,description:'shot with settle:true. How long the pixels must stay unchanged before the capture.'},
    maxSettleMs:{type:'integer',minimum:100,maximum:15000,description:'shot with settle:true. Longest wait before the capture.'},
    minChangeMs:{type:'integer',minimum:0,maximum:3000,description:'waitStable, or shot with settle:true. How long to wait for a first change.'},
    diff:{type:'boolean',description:'shot of a window. Return only the area that changed since your last shot of it, or no image if nothing did. Coordinates of the new frame are those of the crop. "auto" does the same.'},
    zoom:{type:'array',minItems:4,maxItems:4,items:{type:'integer',minimum:0},description:'shot of a window. Return the area [x,y,w,h] of your last whole shot at full resolution. That shot stays usable as fullFrame.'},
    diffPad:{type:'integer',minimum:0,maximum:300,description:'shot with diff. Pixels to keep around the change.'},
    path: {type:'string',minLength:1,maxLength:1000,description:'Existing absolute local file path for native filePick.'},
    locate:{type:'string',minLength:1,maxLength:320,description:'Optional on look. Suggest an unverified point on this JPEG from an exact accessible label or local Fara. Verify it visually before any input.'},
    files:{type:'array',minItems:1,maxItems:10,items:{type:'string'},description:'picker opens these existing absolute local files via a verified foreground Open or Import dialog. Pass window, keys (ctrl+i or ctrl+o), exact dialog title and files.'},
    name: {type:'string',enum:sequences,description:'Use op sequence. look alone or after one same-frame click in run returns a foreground client JPEG (max 1024) and up to 48 named controls. Optional exact title or window, pid, max, limit (1–64).'},
    fields:{type:'array',maxItems:10,items:{type:'object',additionalProperties:false,required:['control','text'],
      properties:{control:{type:'integer'},text:{type:'string'}}}},
    crop:{type:'string',enum:['client','full','changed']},
    output:{type:'string',enum:['shot','ocr','none','regions'],description:'watch output. Omit on shot.'},
    language:{type:'string',description:'Local OCR language, e.g. en-US or ar-SA.'},
    exact:{type:'boolean'},
    option:{type:'string',minLength:1,maxLength:320,description:'Option label for native selectItem.'},
    som:{type:'boolean'}, mark:{type:'integer',minimum:1,maximum:200}, gapMs:{type:'integer',minimum:0,maximum:200},
    grid:{type:'boolean',description:'For shot, draw a light pixel-coordinate grid onto the returned JPEG for zero-UIA visual grounding.'},
    any:{type:'boolean',description:'Until only. Several exact enabled matches satisfy the wait. Match steps still need one.'},
    multi:{type:'boolean',description:'Picker only. Submit 2–10 files from one folder in a single verified multi-select dialog.'},
    uncovered:{type:'boolean',description:'OCR only. Require the foreground client area to be fully visible.'},
    editOnly:{type:'boolean',description:'Only click an editable control by ID.'},
    requireActive:{type:'boolean',description:'For click, drag, stroke and tap. Refuse input unless the target window is active at the press.'},
    popup:{type:'boolean',description:'For click only. Require a separate, visible popup owned by the given foreground app window at the observed point.'},
    png:{type:'boolean',description:'Only for a requested screenshot file. In run, shot + window + crop client + png true saves the visible foreground client as a new full-size local PNG. Path in results.'},
    copyToClipboard:{type:'boolean',description:'Copy the captured shot or cropped region directly to the Windows clipboard for immediate Ctrl+V.'},
    ...Object.fromEntries(numeric.map(k => [k,{type:'integer'}])),
    settle:{type:['integer','boolean'],description:'shot takes true to capture once the pixels are stable. Other actions take a time in ms.'},
    after:{type:'integer',description:'Observe wait version. In a snapshot click + look pair only, optional click delay before observation in ms (0–5000).'},
    display:{type:'integer',description:'1-based monitor. For place bounds, x,y become work area offsets. Omit for absolute placement, restore, maximize and minimize.'},
    window:{type:'integer',description:'Window ID. 0 = sole windows or title wait match earlier in this batch. Final see can reuse the preceding input window. In run, key/text can reuse a plain left click or text window immediately before it.'},
    control:{type:'integer',description:'Live target from latest ui. Click or move (hover) with window and control alone, guard focus, recheck, or crop shot/ocr to it.'},
    watchControl:{type:'integer',description:'For clickWatch or keyWatch, observe the area of this separate result control.'},
    frame:{type:'integer',description:'Latest image ID. Use image pixels for pointer actions or shot with x/y/w/h to zoom. Shot with frame alone refreshes and omits an identical image.'},
    title:{type:'string',description:'menu picks one exact native popup label at x,y. With wait + window, require this exact foreground dialog in the same process. Omit title to wait for the parent. With key or state, require this exact window title; a key rechecks it just before pressing. Needed for ctrl+a, ctrl+x, delete, ctrl+backspace and close keys without a control.'},
    app:{type:'string',description:'Sole open action finds or launches an installed app by executable name, e.g. Discord, and returns its window image. launch always starts a process.'},
    ms:{type:'integer',description:'wait 0–5000 ms. For settle, use a deadline of 1–60000 ms (default 800). Prefer see after input to return when the screen changes.'},
    ...Object.fromEntries(['keys','text','modifiers'].map(k => [k,{type:'string'}])),
    hold:{type:'integer',minimum:10,maximum:5000}, marks:{type:'boolean'}, quality:{type:'integer',minimum:40,maximum:95}, allowOffscreen:{type:'boolean'}, background:{type:'boolean'}, acceptedValues:{type:'array',items:{type:'string'}},
    color:{type:'string'},tol:{type:'integer',minimum:4,maximum:80},minArea:{type:'integer',minimum:16,maximum:1000000},
    region:{type:'array',minItems:4,maxItems:4,items:{type:'integer',minimum:0},description:'[x,y,w,h] in pixels of the frame. For ui, in client pixels of the window.'},
    points:{type:'array',minItems:2,maxItems:64,items:{type:'array',minItems:2,maxItems:2,items:{type:'integer'}},description:'stroke. One press along 2 to 64 [x,y] points, in ms.'},
    times:{type:'integer',minimum:1,maximum:50},unique:{type:'boolean'},untilText:{type:'string'},
    stableFrames:{type:'integer',minimum:1,maximum:5,description:'reflex. Matching frames required before each click.'},
    action:{type:'string',enum:['auto','invoke','toggle','select','expand','collapse']},find:{type:'string'},
    button: {type:'string', enum:['left','right','middle']},
    target:{type:'string',pattern:targetName.source,description:'Session-local name for remember and use.'},
    mode: {type:'string', enum:[...placeModes,...Object.keys(observerModes)],description:'observe start, status, check version, wait after version, stop. place bounds, maximize, minimize, restore.'}
  }
}

const ranges = {
  count:[1,3], dx:[-1000,1000],dy:[-1000,1000],limit:[1,500],max:[128,4096],pad:[0,500],settle:[0,750],
  frame:[1,2147483647],control:[1,2147483647],window:[0,2147483647],display:[0,2147483647],
  pid:[1,2147483647],version:[1,2147483647],after:[1,2147483647],interval:[40,500],quietMs:[0,60000]
}
export const maxActions=64
const zoomMin=16
const wantsDiff=a=>a.diff===true || a.diff==='auto'
const isBox=(box,least)=>Array.isArray(box) && box.length===4 && Array.from(box).every((n,i)=>Number.isSafeInteger(n) && n>=(i<2 ? 0 : least) && n<=2147483647)
// Allow for the longest native default when no cap is given.
const stableDefault=15000
// What waitStable and a settled shot use without a value of their own.
const quietDefault=140, settleDefault=2500
// Normalize before validation, including the native batch generated by a macro.
export function actionAliases(a) {
  const pairs=a?.op==='shot' ? [['width','max'],['maxWidth','max']] :
    a?.op==='waitStable' ? [['ms','maxMs']] : a?.op==='key' ? [['key','keys']] : []
  for(const [alias,key] of pairs) if(alias in a) {
    if(key in a && a[key]!==a[alias]) throw Error('Conflicting '+key+' and '+alias)
    a={...a,[key]:a[alias]}
    delete a[alias]
  }
  return a
}
// The sequence helper expands at most 32 independent items per call. Validate
// the entire expansion before sending a single packet, including both halves.
function expandBatch(actions,displays) {
  if(!Array.isArray(actions) || actions.length>maxActions)
    throw Error(Array.isArray(actions) ? tooManyStepsMessage('Expected up to 64 actions.',actions.length,maxActions) : 'Expected up to 64 actions.')
  actions=actions.map(actionAliases)
  if(actions.length<=32) return expandSequences(actions,displays)
  return [...expandSequences(actions.slice(0,32),displays),...expandSequences(actions.slice(32),displays)]
}
export function validate(actions, starting=false, withExample=true) {
  if (!Array.isArray(actions) || actions.length > maxActions || (!starting && !actions.length))
    throw Error(Array.isArray(actions) && actions.length > maxActions
      ? tooManyStepsMessage('Pass 1 to 64 actions to run.',actions.length,maxActions)
      : 'Pass 1 to 64 actions to run.')
  if (JSON.stringify(actions).length > 240000) throw Error('Batch too large.')
  let lookup = false, peeked=false
  for (const [i,a] of actions.entries()) {
    const op = a?.op
    if (typeof op !== 'string' || !Object.hasOwn(operations,op)) throw Error('Unknown action at index ' + i)
    if (starting && !['windows','shot','look','ui','controls','ocr','mark','state','value','settle','waitStable'].includes(op) && !(op==='observe' && a.mode==='start'))
      throw Error('Start accepts only observation actions.')
    try {
    if(op==='look' && a.locate!==undefined && (typeof a.locate!=='string' || !a.locate.trim() || a.locate.length>320 || /[\x00-\x1f]/.test(a.locate)))
      throw Error('Use a single target description of 1 to 320 characters.')
    if(op==='look' && (actions.length!==1 || a.limit>64 || (a.title!==undefined &&
       (typeof a.title!=='string' || !a.title.trim() || a.window!==undefined))))
      throw Error('Use look alone or after one same-frame click in run with optional exact title or window, pid, max and limit up to 64.')
    if(op==='controls' && (i!==actions.length-1 || actions.slice(0,i).some(b=>!['windows','state'].includes(b.op))))
      throw Error('Inspect controls alone or after a window lookup and state.')
    if(i!==actions.length-1 && (op==='watch' && (!a.output||a.output==='shot') ||
       op==='shot' && actions.slice(i+1).some(b=>!['wait','windows','state','ui','waitStable','key','text'].includes(b?.op) ||
         b.frame!=null || b.window!=null && b.window!==a.window))) throw Error('Put shot last.')
    if (op==='open' && actions.length!==1) throw Error('Use open alone. Inspect its window before sending input.')
    if (op==='launch'||op==='open') validateApp(a.app)
    if (op==='see') {
      const prev=actions[i-1]
      if (i!==actions.length-1 || !feedbackInputs.includes(prev?.op) ||
          !a.window || a.window!==prev.window)
        throw Error('Use see last, immediately after click, key, text, pasteText, scroll, drag or use on the same positive window ID. For a separate observation use shot with window.')
      if (a.ms!==undefined && a.ms<150) throw Error('Use a see deadline of 150–5000 ms.')
    }
    if (op==='peek') {
      if (peeked || a.max>1440) throw Error('Use one peek up to 1440px.')
      if(a.window===undefined && a.frame===undefined) throw Error('Use peek with a window or frame.')
      peeked=true
    }
    if (op==='shot' && wantsDiff(a)) {
      // The change is measured on the whole client area, so nothing else can choose the area.
      const extra=['uncovered','lookupGuard','x','y','w','h','control','display','frame'].find(k=>k in a)
      if (extra) throw Error('Use diff:true on a whole window, not with '+extra+'.')
      if (a.window===undefined) throw Error('Use diff:true with a window.')
      const file=['png','copyToClipboard'].find(k=>a[k])
      if (file) throw Error('Use '+file+' on a whole shot. A diff has only what changed.')
    }
    if (op==='shot' && a.zoom!==undefined) {
      const extra=['diff','diffPad','png','copyToClipboard','x','y','w','h','control','pad','display','frame'].find(k=>k in a)
      if (extra) throw Error('Use zoom on a whole window, not with '+extra+'.')
      if (a.window===undefined || (a.crop??'client')!=='client') throw Error('Use zoom with a window and crop client.')
      if (!isBox(a.zoom,zoomMin)) throw Error('Expected zoom [x,y,w,h] in pixels of the last whole shot, at least '+zoomMin+' by '+zoomMin+'.')
    }
    if (op==='ui' && (a.region!==undefined || a.scope==='panel')) {
      if (a.control!==undefined) throw Error('Use region or panel scope without a control ID.')
      if (a.region!==undefined && !isBox(a.region,1)) throw Error('Expected region [x,y,w,h].')
    }
    if (op==='settle' && a.scope==='panel') throw Error('Use scope panel only with ui.')
    if (op==='tap' && a.window===undefined && a.frame===undefined) throw Error('A tap needs a window or a window frame.')
    const fields = operations[op].split(' ')
    for (const [k,v] of Object.entries(a)) {
      if (k === 'op') continue
      if (!fields.includes(k)) {
        const base = 'Unexpected field for ' + op + ': ' + k
        throw Error(withExample ? appendAdvice(base, unknownFieldAdvice('run', op, k, fields).suffix) : base)
      }
      if (op==='shot' && k==='diff' && v==='auto') continue
      const spec = k==='settle' ? {type:op==='shot'?'boolean':'integer'} : actionSchema.properties[k]
      if (spec.type === 'integer' ? !Number.isSafeInteger(v) : spec.type==='array' ? !Array.isArray(v) :
          typeof v !== spec.type || (spec.enum && !spec.enum.includes(v)))
        throw Error('Invalid ' + k + ' for ' + op)
      const range = k==='ms' && ['settle','activate'].includes(op) ? [1,60000] :
        k==='ms' && op==='reflex' ? [100,20000] :
        k==='ms' && op==='stroke' ? [1,5000] :
        k==='ms' && op==='tap' ? [1,50] : // The helper holds no longer than that. A long press is a click with hold.
        k==='limit' && op==='pageText' ? [1,32000] :
        op==='moveRel' && (k==='dx'||k==='dy') ? [-2147483648,2147483647] :
        spec.type==='integer' && spec.minimum!=null ? [spec.minimum,spec.maximum??Infinity] :
        k === 'ms' ? [['watch','observe','until'].includes(op)?50:['menu','picker','filePick'].includes(op)?100:0,op==='drag' ? 20000 : 5000] :
        k === 'w' || k === 'h' ? [op==='place' ? 48 : 1,16384] : op==='shot' && k==='settle' ? undefined : ranges[k]
      if (range && (v < range[0] || v > range[1])) throw Error('Out of range at action ' + (i+1) + ': ' + k)
      if (['x','y','toX','toY'].includes(k) && (v < (a.frame ? 0 : -100000) || v>100000))
        throw Error('Coordinate out of range at action ' + (i+1))
    }
    // Compare what the helper will use, so also a value against the default of the other one.
    if (op==='waitStable' && (a.stableMs??quietDefault)>=(a.maxMs??settleDefault)) throw Error('stableMs must be shorter than maxMs.')
    if (op==='shot') {
      const extra=['settleMs','maxSettleMs','minChangeMs'].find(k=>k in a)
      if (extra && a.settle!==true) throw Error('Use '+extra+' only with settle:true on shot.')
      if ('diffPad' in a && !wantsDiff(a)) throw Error('Use diffPad only with diff:true on shot.')
      if (a.settle===true && (a.settleMs??quietDefault)>=(a.maxSettleMs??settleDefault)) throw Error('settleMs must be shorter than maxSettleMs.')
    }
    let keys = required[op]?.split(' ') ?? []
    if (op==='focus' && ['frame','x','y'].some(k=>k in a)) {
      if (i!==0 || !a.window) throw Error('Use point focus first with an explicit window ID.')
      keys.push('frame','x','y')
    }
    if (a.window === 0 && !lookup) throw Error('window 0 requires a window lookup earlier in this batch.')
    if (op === 'windows' || (op === 'wait' && a.title)) lookup = true
    if (op==='place' && a.mode && !placeModes.includes(a.mode)) throw Error('Invalid place mode.')
    if (op==='observe') {
      if (!Object.hasOwn(observerModes,a.mode)) throw Error('Invalid observe mode.')
      const allowed=('op mode '+observerModes[a.mode]).split(' ')
      if (Object.keys(a).some(k=>!allowed.includes(k))) throw Error('Unexpected field for observe '+a.mode)
      if (a.mode==='start') {
        keys.push('window')
        if (['x','y','w','h'].some(k=>k in a)) keys.push('x','y','w','h')
        if (a.w*a.h>10000000) throw Error('Observer area exceeds 10 million pixels.')
      }
      if (a.mode==='check') keys.push('version')
      if (a.mode==='wait' && (a.settle??100)>=(a.ms??2000)) throw Error('Settle must be shorter than the observation deadline.')
    }
    if (op==='reflex' || op==='findVisual' || op==='peek') {
      if(a.color!==undefined && !/^(?:#[a-f0-9]{6}|blue|red|green|yellow|cyan|orange|purple|white)$/i.test(a.color))
        throw Error('Expected a named color or #RRGGBB.')
      if(op==='reflex' && !a.color) keys.push('frame','x','y')
      if(a.color && ('x' in a || 'y' in a)) throw Error('Choose a color or a frame seed, not both.')
      if(a.region && (a.region.length!==4 || Array.from(a.region).some((n,j)=>!Number.isSafeInteger(n) || n<(j<2?0:1) || n>2147483647)))
        throw Error('Expected region [x,y,w,h].')
    }
    if (op==='findVisual') {
      if(![a.text,a.labels,a.color,a.icon].some(v=>v!==undefined)) throw Error('Specify text, color or icon for findVisual.')
      if(a.labels && (a.labels.length>20 || a.text!==undefined || a.color!==undefined || a.icon!==undefined))
        throw Error('Use up to 20 labels without text, color or icon.')
      if(a.limit!==undefined && (!a.labels || a.limit>200)) throw Error('A findVisual limit needs labels and is at most 200.')
      if([a.text??[],a.labels??[]].flat().some(t=>typeof t!=='string' || !t.trim() || t.length>320 || /[\x00-\x1f\x7f-\x9f]|[\ud800-\udfff]/u.test(t)))
        throw Error('Use findVisual text of 1 to 320 characters on one line.')
      if(a.icon!==undefined && !targetName.test(a.icon)) throw Error('Use an icon name saved by remember.')
    }
    if(op==='stroke' && a.points) {
      const {minItems,maxItems}=actionSchema.properties.points, least=a.frame ? 0 : -100000
      if(a.points.length<minItems || a.points.length>maxItems || !Array.from(a.points).every(p=>Array.isArray(p) && p.length===2 && Array.from(p).every(Number.isSafeInteger)))
        throw Error('Use 2 to 64 integer [x,y] points for stroke.')
      if(a.points.flat().some(n=>n<least || n>100000)) throw Error('Coordinate out of range at action '+(i+1))
      if(a.points.every(([x,y])=>x===a.points[0][0] && y===a.points[0][1])) throw Error('A stroke needs two different points.')
    }
    if(a.acceptedValues && (!a.acceptedValues.length || a.acceptedValues.some(v=>typeof v!=='string')))
      throw Error('Expected acceptedValues to contain display strings.')
    if (op==='remember' || op==='use') {
      if (!targetName.test(a.target??'')) throw Error('Invalid target name.')
      if (op==='remember' && !a.control) keys.push('frame','x','y')
    }
    if ((op==='key' || op==='state') && a.title!==undefined && (!a.title.trim() || a.title.trim()!==a.title || a.title.length>512))
      throw Error('Use the exact window title of 1–512 characters.')
    if ((op==='until' || (op==='ui' && a.exact)) && (!a.title?.trim() || a.title.length>180))
      throw Error('Use an exact UI name of 1–180 characters.')
    if (op==='selectItem' && a.option!==undefined && (!a.option.trim() || a.option.length>actionSchema.properties.option.maxLength))
      throw Error('Use an option label of 1 to 320 characters.')
    const capture = ['shot','mark','ocr'].includes(op)
    if(a.mark!==undefined) {
      if(!a.frame || ['x','y','control','popup','editOnly','allowOffscreen'].some(k=>k in a))
        throw Error('Use mark with a frame and no coordinates or control.')
      keys=op==='drag'?['toX','toY']:[]
    }
    if (a.control !== undefined && !capture) {
      if (a.control <= 0 || a.title !== undefined || a.limit !== undefined ||
          a.frame !== undefined || a.x !== undefined || a.y !== undefined || (a.exact!==undefined && op!=='selectItem'))
        throw Error('Use a positive control ID with a window and no coordinates, frame or filters.')
      if (op === 'click' || op === 'move') keys = ['window']
    }
    if (a.editOnly && !a.control) throw Error('editOnly requires an observed edit control ID.')
    if (a.popup && (a.window===undefined || a.control || (a.count??1)!==1 || a.modifiers || (a.button??'left')!=='left'))
      throw Error('A popup click requires its parent window and a single left click at observed coordinates.')
    if (capture) {
      if(a.som && (a.grid || a.marks)) throw Error('Use som separately from grid and marks.')
      if (a.uncovered && (a.window===undefined || a.crop!=='client'))
        throw Error('Uncovered OCR requires a foreground client crop.')
      if (a.png && (starting || a.window===undefined || a.crop!=='client'))
        throw Error('PNG requires run with a foreground window and crop client.')
      const crop = ['x','y','w','h'].some(k => k in a)
      if (Number(crop || 'frame' in a) + Number('display' in a) + Number('window' in a) > 1)
        throw Error('Choose one shot target. Frame refresh and zoom reuse the previous target.')
      if (crop) keys.push('x','y','w','h')
      if (a.crop==='changed'||(a.crop||a.control||a.pad!==undefined) && a.window===undefined)
        throw Error('Client and control crops require a window. Use changed with watch.')
      if (a.pad!==undefined && !a.control) throw Error('Crop padding needs a control ID.')
      if (a.control && a.crop) throw Error('Choose a control or a window crop.')
    }
    if (op==='watch') {
      if (a.crop==='client'||(a.settle??0)>=(a.ms??2000)) throw Error('Watch requires changed/full and settle shorter than timeout.')
      if ((a.title||a.language||a.limit) && a.output!=='ocr') throw Error('Text filters need OCR output.')
    }
    // The native helper checks existence and rejects links immediately before submission.
    if (op==='filePick' && (typeof a.path!=='string' || a.path.length>actionSchema.properties.path.maxLength ||
        !/^[a-z]:[\\/]/i.test(a.path) || /["*?<>|\x00-\x1f\x7f-\x9f:]/.test(a.path.slice(2)) ||
        !win32.basename(a.path).trim() || /[\\/. ]$/.test(a.path)))
      throw Error('filePick requires an absolute local file path of up to 1000 characters.')
    if (op==='picker') {
      if (a.settle!==undefined && (a.settle<50 || a.settle>=(a.ms??4000)))
        throw Error('Picker settle must be at least 50 ms and shorter than its timeout.')
      if (!['ctrl+i','ctrl+o'].includes(a.keys?.toLowerCase()) || !a.title?.trim())
        throw Error('Picker needs ctrl+i or ctrl+o and the exact file dialog title.')
      if(!Array.isArray(a.files) || !a.files.length || a.files.length>10) throw Error('Choose 1 to 10 existing local files.')
      const seen=new Set()
      for (const f of a.files) {
        if(typeof f!=='string' || !/^[a-z]:[\\/]/i.test(f) || /["*?<>|\x00-\x1f\x7f-\x9f:]/.test(f.slice(2))
          || f.length>1000 || !statSync(f,{throwIfNoEntry:false})?.isFile())
          throw Error('Picker needs existing local files, one absolute path per item.')
        const key=win32.normalize(f).toLowerCase()
        if(seen.has(key)) throw Error('Duplicate picker file.')
        seen.add(key)
      }
      if (a.multi) {
        const dirs=new Set(a.files.map(f=>win32.dirname(f).replaceAll('/','\\').toLowerCase()))
        if(a.files.length<2 || dirs.size!==1) throw Error('Multi requires 2 to 10 distinct files in one folder.')
        const quoted=names=>names.map(f=>'"'+f+'"').join(' ').length
        if(quoted(a.files)>259 && (a.files[0].length-win32.basename(a.files[0]).length>259 ||
           quoted(a.files.map(f=>win32.basename(f)))>259))
          throw Error('Split files so the directory and quoted names each fit 259 characters.')
      }
    }
    if (op==='menu' && !a.title?.trim()) throw Error('Choose one exact menu item label.')
    if (op==='wait' && a.settle!==undefined && (a.window===undefined || a.w!==undefined || a.settle>=(a.ms??3000)))
      throw Error('Settle requires a foreground wait with a window and a longer timeout.')
    if (op==='wait' && ['x','y','w','h'].some(k=>k in a)) {
      if (a.title || a.w<48 || a.h<48) throw Error('Window geometry waits require bounds of at least 48 by 48 and no title.')
      keys.push('window','x','y','w','h')
    }
    if (op === 'text' && /[\x00-\x1f\x7f-\x9f]/.test(a.text)) throw Error('Send controls such as Enter or Tab with key.')
    if (op === 'pasteText' && a.text?.length>65536) throw Error('pasteText accepts up to 65536 UTF-16 code units.')
    if ((op === 'setValue' || op === 'pasteText') && /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(a.text))
      throw Error('Only carriage return, newline and tab are allowed as '+op+' control characters.')
    if (['text','setValue','pasteText'].includes(op) && /[\ud800-\udfff]/u.test(a.text)) throw Error('Invalid UTF-16 text.')
    if (op === 'key' && a.keys) {
      // Match the plan grammar before any earlier click can run. Native key
      // parsing also accepts padded tokens that evade exact shortcut checks.
      try { chord(a.keys,true) }
      catch { throw Error('Invalid key at action '+(i+1)+'. Use one key or chord without spaces, e.g. ctrl+f. Use text for literal characters.') }
    }
    if (op === 'scroll' && !a.dx && !a.dy) throw Error('Specify nonzero wheel ticks.')
    if (op === 'place' && (!a.mode || a.mode === 'bounds')) keys.push('x','y','w','h')
    for (const k of keys) if (a[k] === undefined || (a[k] === '' && !(op==='setValue' && k==='text'))) throw Error('Missing ' + k + ' for ' + op +
      (k==='window' && ['text','key'].includes(op) ? ' at action '+(i+1)+'. Specify the intended foreground window ID or use plan.window.' : ''))
    } catch (err) {
      if (withExample) err.message = withOpExample(err.message, 'run', op)
      throw err
    }
  }
}

function rememberTarget(s,rows) {
  const targets=rows.filter(w=>w?.window)
  if(!targets.length) { s.target=undefined; return }
  const [{window}]=targets
  const pid=targets.find(w=>w.pid)?.pid??(s.target?.window===window ? s.target.pid : undefined)
  s.target=targets.every(w=>w.window===window && !w.popup && (!w.pid || w.pid===pid)) ? {window,pid} : undefined
}

// Resolve only the public run shorthand, before validating the entire batch.
// Never use a cached foreground ID, carry a lookup (window 0), or infer across
// a wait, focus change, popup, or shortcut that could move the insertion point.
function bindRunWindows(batch,shot,full) {
  for (const [i,a] of batch.entries()) {
    if (!a || typeof a!=='object') continue
    if (shot?.window && a.frame && [shot.frame,full?.frame].includes(a.frame) &&
        ['move','hover','click','scroll','drag','stroke','tap','menu','focus','remember'].includes(a.op)) {
      if ('window' in a && a.window!==shot.window)
        throw Error('The frame belongs to another window. Inspect the intended window.')
      if (!('window' in a) && !a.popup && ['move','hover','click','scroll','drag','stroke','tap'].includes(a.op))
        batch[i]={...a,window:shot.window}
    }
    const prev=batch[i-1]
    if ('window' in a || !Number.isSafeInteger(prev?.window) || prev.window<1 || prev.popup) continue
    if (a.op==='see' && feedbackInputs.includes(prev.op)) {
      batch[i]={...a,window:prev.window}
      continue
    }
    if (a.op!=='text' && a.op!=='key') continue
    const click=prev.op==='click' && (prev.button??'left')==='left' && (prev.count??1)===1 && !prev.modifiers
    if (!click && prev.op!=='text') continue
    const bound={...a,window:prev.window}
    if (prev.control!==undefined) {
      // Preserve field focus, but never synthesize a destructive-key exemption.
      if ('control' in a && a.control!==prev.control)
        throw Error('Different control at action '+(i+1)+'. Specify its foreground window and verify focus.')
      if (!('control' in a)) {
        if (a.title!==undefined) throw Error('Specify the window on a titled key after a control, or target the focused control explicitly.')
        if (a.op==='key' && destructiveKey(a.keys))
          throw Error('For this shortcut, specify the focused control explicitly or give both window and the exact window title.')
        bound.control=prev.control
      }
    }
    batch[i]=bound
  }
  return batch
}

// A snapshot has no stream to diff. Reuse explicit observations or watch the
// final input locally. Preflight the extra action before dispatching any block.
function snapshotFeedback(actions,total=actions.length) {
  const last=actions.at(-1)
  if (['see','shot'].includes(last?.op) || (last?.op==='watch' && (!last.output || last.output==='shot'))) return
  if (!last?.window || !feedbackInputs.includes(last.op) || total>=maxActions)
    throw Error('End this snapshot batch with shot or see, or omit feedback.')
  actions.push({op:'see',window:last.window})
  validate(actions,false)
}

// findVisual can capture its own image, and then only that image can drive the
// next click. Its result names the frame but not the window. Clicks and keys
// add no result row, so never pair rows with actions by index.
function locatedFrame(actions,r) {
  const a=r.stopped || r.displayReset ? undefined : actions.slice(0,r.completed??0).findLast(a=>a.op==='findVisual')
  if(!a) return
  const found=r.findVisual ?? (Array.isArray(r.results) ? r.results.findLast(row=>typeof row?.found==='boolean') : undefined)
  const {frame,width,height,window}=found??{}
  if(Number.isSafeInteger(frame) && frame>0) return {frame,width,height,window:a.window || window}
}

// Only refresh the caller's last delivered window, pinned to its foreground
// process by the helper. Keep the refusal and its original dispatch evidence.
export async function staleFeedback(result,batch,frame,target,send) {
  if(!/^Stale screenshot/i.test(result.error) || result.completed!==0 || result.attempted || result.uncertain ||
     result.stopped || result.skipped || result.displayReset || result.shot || !target?.pid || !target.window ||
     target.window!==frame?.window || !batch.some(a=>a.frame===frame.frame) || batch.some(a=>a.window && a.window!==target.window)) return result
  const {window,pid}=target
  const read=await send([{op:'shot',window,taskPid:pid,crop:'client',max:Math.max(1024,Math.min(1920,frame.width??0))}])
  if(read.stopped || read.displayReset) return {...result,stopped:read.stopped,displayReset:read.displayReset}
  if(read.error || read.skipped || read.completed!==1 || read.foreground!==window || !read.shot?.data ||
     !read.shot.frame || read.shot.window!==window || read.shot.pid && read.shot.pid!==pid) return result
  return {...result,shot:read.shot,foreground:window,hint:'Inspect the fresh frame before choosing new coordinates.'}
}

// The latest native frame, if the caller has seen it.
const currentDelivered=s=>s.lastShot && s.lastDeliveredShot?.frame===s.lastShot.frame ? s.lastDeliveredShot : undefined
// The whole image that the latest one is a crop of. The helper vouches for it, and the caller has it.
const currentFull=s=>s.lastDeliveredFullShot && s.lastShot?.fullFrame===s.lastDeliveredFullShot.frame ? s.lastDeliveredFullShot : undefined
// What the helper still accepts at that older frame. Everything else reads the latest image.
const fullFrameOps=new Set(['click','drag','stroke','tap','move'])
// Whether a macro result gives the caller this frame: as its image, or with the places it found there.
const returnsFrame=(result,frame)=>['shot','findVisual','ocr','watch','reflex'].some(k=>result?.[k]?.frame===frame)
// The process and the whole view that a shot belongs to. A diff or a zoom names the view that it is a part of.
function viewOf({pid,width,height,bounds,cropBounds,zoomBounds=cropBounds,fullBounds}) {
  const crop=Array.isArray(zoomBounds) ? zoomBounds : undefined, full=Array.isArray(fullBounds) ? fullBounds : undefined
  if(!bounds) return [pid,width,height].join(' ')
  // The bounds of a diff can be those of the crop or of the whole view.
  const part=crop && full && Math.abs(bounds.w-crop[2])<=1 && Math.abs(bounds.h-crop[3])<=1
  return [pid,part ? bounds.x-crop[0] : bounds.x,part ? bounds.y-crop[1] : bounds.y,full?.[2]??bounds.w,full?.[3]??bounds.h].join(' ')
}

// The options that decide how a whole image looks. A crop between two different ones would mislead.
export const shotStyle=({max,quality,grid,marks,som}={})=>JSON.stringify([max??null,quality??null,!!grid,!!marks,!!som])

// The version of the running helper. An older one refuses the shot options that came later.
let sniffed
function helperVersion(proc,initial) {
  if(isVersion(initial?.version)) return initial.version
  // Windows keeps the file of a running program, so its version resource is that of this process.
  if(proc.spawnfile!==binary || !proc.pid) return
  try {
    const {mtimeMs,size}=statSync(binary)
    if(sniffed?.mtimeMs!==mtimeMs || sniffed.size!==size) {
      const file=readFileSync(binary), key=Buffer.from('ProductVersion\0','utf16le'), at=file.lastIndexOf(key)
      const text=at<0 ? '' : file.toString('utf16le',at+key.length,at+key.length+40)
      sniffed={mtimeMs,size,version:/^\0*(\d+(?:\.\d+)+)/.exec(text)?.[1]}
    }
    return sniffed.version
  } catch { return undefined }
}
const isVersion=v=>typeof v==='string' && /^\d+(?:\.\d+)*/.test(v)
export function versionAtLeast(version,least) {
  if(!isVersion(version)) return false
  const [a,b]=[version,least].map(v=>v.split('.').map(n=>parseInt(n,10)||0))
  for(let i=0;i<b.length;i++) if((a[i]??0)!==b[i]) return (a[i]??0)>b[i]
  return true
}

// What only a helper from 6.3.0 on understands. An older one could take such a field for something
// else or ignore it. A helper that does not tell its version decides for itself.
const newHelper='6.3.0'
function newPart(a) {
  if(a?.op==='tap') return 'A tap (a dot of ink)'
  if(a?.op==='shot') return a.zoom!==undefined ? 'zoom' : a.diff==='auto' ? 'diff:"auto"' : undefined
  if(a?.op==='ui') return a.scope==='panel' ? 'scope:"panel"' : a.region!==undefined ? 'A ui region' : undefined
}
function helperLacks(version,actions) {
  if(!isVersion(version) || versionAtLeast(version,newHelper)) return
  const [part]=actions.map(newPart).filter(Boolean)
  return part && part+' needs a native helper >= '+newHelper+', but Slop.exe '+version+' is running. The native helper must be rebuilt to >= '+newHelper+
    ': release this session, run build.ps1, then start again.'+(part==='diff:"auto"' ? ' Or omit diff.' : '')
}
// The same for a macro, as the actions that its steps would turn into. A dot of ink only shows once the
// drawing is compiled, so that one is found on its way to the helper.
function macroParts(spec) {
  const inside=steps=>steps.flatMap(s=>[s,...inside([...s?.body??[],...s?.then??[],...s?.else??[]])])
  return [{op:'ui',scope:spec.scope,region:spec.uiRegion},{...spec.shot,op:'shot'},...inside(spec.steps??[]).filter(s=>s?.op==='shot')]
}

function validateApp(name) {
  if (typeof name!=='string' || !/^[a-z0-9_][a-z0-9_. +()-]{0,119}$/i.test(name) || /[. ]$|\.exe | --/i.test(name))
    throw Error('Use a literal installed app name such as Discord or chrome.exe, without paths or arguments.')
}

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return {promise,resolve}
}

function redactRow(row) {
  if(row.value!=null) row.value=macroMod.displayValue(row)
  if(row.name) row.name=redactCodes(row.name)
  return row
}

// Read-only scan for hooks that run before a session exists. The one-shot
// helper never opens a session, draws the overlay, takes focus or sends input.
// Bad options throw. Everything else resolves, so a hook can ignore failures.
// The helper gives up after 3 s. Wait longer, so that its own error arrives.
export async function snapshot(opts={}) {
  if(!opts || typeof opts!=='object' || Array.isArray(opts)) throw Error('Expected snapshot options.')
  const {pid,title,scope,includeText=false,timeoutMs=5000,signal,...extra}=opts
  if(Object.keys(extra).length) throw Error('Unexpected snapshot option: '+Object.keys(extra)[0])
  if(pid!==undefined && title!==undefined) throw Error('Choose a snapshot pid or title.')
  if(pid!==undefined && (!Number.isSafeInteger(pid) || pid<1 || pid>2147483647)) throw Error('Invalid snapshot pid.')
  if(title!==undefined && (typeof title!=='string' || !title.trim() || title.length>512 || /[\x00-\x1f]/.test(title)))
    throw Error('Use a snapshot title of 1 to 512 characters.')
  if(scope!==undefined && !['page','window'].includes(scope)) throw Error('Use snapshot scope "page" or "window".')
  if(typeof includeText!=='boolean') throw Error('includeText must be boolean.')
  if(!Number.isSafeInteger(timeoutMs) || timeoutMs<100 || timeoutMs>30000) throw Error('Use a snapshot timeout of 100 to 30000 ms.')
  const cancelled={ok:false,error:'Snapshot cancelled.',code:'SNAPSHOT_CANCELLED'}
  if(signal?.aborted) return cancelled
  const args=['--snapshot']
  if(pid!==undefined) args.push('--pid',String(pid))
  if(title!==undefined) args.push('--title',title)
  if(scope) args.push('--scope',scope)
  if(includeText) args.push('--includeText')
  const {error,stdout}=await new Promise(done=>{
    execFile(binary,args,{windowsHide:true,encoding:'utf8',timeout:timeoutMs,maxBuffer:8388608,signal},
      (error,stdout)=>done({error,stdout}))
  })
  if(signal?.aborted) return cancelled
  let result
  try { result=JSON.parse(stdout.replace(/^\ufeff/,'')) } catch {}
  if(!result || typeof result!=='object' || Array.isArray(result) || (error && result.ok!==false))
    return error?.killed ? {ok:false,error:'Snapshot timed out or was too large.',code:'SNAPSHOT_TIMEOUT'} :
      {ok:false,error:'Snapshot unavailable. This needs Slop.exe 5.1.0 or later.',code:'SNAPSHOT_UNAVAILABLE'}
  // IDs belong to the helper that just exited. Another session could reuse the
  // same number for a different control, so callers must target by label.
  if(Array.isArray(result.controls)) result.controls=result.controls.map(({control,...row})=>{
    if(row.password || row.isPassword) delete row.value
    return redactRow(row)
  })
  if(result.error) result.error=macroMod.redactCard('error',result.error)
  return result
}

// Counters only, never arguments or results. Slop time is the session minus
// the gaps in which it waited for its caller.
function sessionTiming(m) {
  const sessionMs=Math.round(m.end-m.start), betweenMs=Math.min(sessionMs,Math.round(m.between))
  return {sessionMs,slopMs:sessionMs-betweenMs,betweenMs,requests:m.requests,actions:m.actions,images:m.images}
}

// Omit steps to replay a workflow under the same jit name, scope and title.
// A miss runs nothing. The compiled steps still pass every macro check.
// SLOP_JIT_PATH keeps learned workflows across processes. The store never holds
// a value. Load before each use, so concurrent hosts merge what they learned.
// Runs under node:test stay in memory, whatever the environment says.
const jitPath=()=>process.env.NODE_TEST_CONTEXT ? undefined : process.env.SLOP_JIT_PATH || undefined
function jitStore(method,...args) {
  const path=jitPath()
  if(!path) return
  try { return jitMod[method]?.(path,...args) } catch { return false }
}
// Both APIs take jit as true, "name" or {name,params}. Only params ask for a
// replay, so a name alone can never turn an inspection into input.
function jitOptions({jit,jitParams,vjit}) {
  if(vjit!==undefined || jit?.visual!==undefined) {
    if(jit!==undefined && vjit!==undefined) throw Error('Use jit or vjit, not both.')
    if(jitParams!==undefined) throw Error('Pass the params of a visual workflow inside it.')
    const given=vjit===undefined ? jit : vjit
    if(!given || typeof given!=='object' || Array.isArray(given)) throw Error('Use vjit:{name,params}.')
    const {visual=true,...workflow}=given
    if(visual!==true) throw Error('Use visual:true in jit, or leave it out.')
    return {jit:undefined,jitParams:undefined,vjit:workflow}
  }
  const usage='Use jit:true, a workflow name or {name,params}. Names have up to 64 letters, digits, dots, dashes or underscores and no account data.'
  if(jit && typeof jit==='object') {
    const {name=true,params,...extra}=jit
    if(Array.isArray(jit) || Object.keys(extra).length || name!==true && typeof name!=='string') throw Error(usage)
    if(params!==undefined && jitParams!==undefined) throw Error('Pass jit params once.')
    jit=name
    jitParams=params===undefined?jitParams:params
  }
  if(jit!==undefined && typeof jit!=='boolean' && !jitMod.safeJitName(jit)) throw Error(usage)
  if(jitParams!==undefined && (!jit || !jitParams || typeof jitParams!=='object' || Array.isArray(jitParams)))
    throw Error('Use a jit params object with a jit workflow.')
  return {jit,jitParams}
}
// A page of the Ghost Lane and a window never share a workflow. The key of a window stays as it was.
const jitMeta=(spec,jit)=>({id:jit===true?'default':jit,scope:spec.scope??'page',titlePattern:spec.titlePattern??'',
  ...(spec.backend==='cdp' && {backend:'cdp'})})
function replaySteps(spec,{jit,jitParams}) {
  const miss=(message,hint)=>{throw Object.assign(Error(message),{code:'JIT_MISS',hint})}
  if(spec.steps!==undefined) throw Error('Send steps to record a workflow, or jitParams without steps to replay one.')
  let entry
  jitStore('loadJitStore')
  try { entry=jitMod.lookupCompiledMacro?.(jitMeta(spec,jit)) } catch {}
  if(!entry) miss('No verified workflow to replay.','Send the full steps with jit until the result reports promoted.')
  if(jit===true && entry.template.some(row=>row.locked)) miss('Name the workflow to replay a commit.','Record and replay it with jit:"name".')
  const names=new Set(entry.template.flatMap(({step,slots},i)=>
    slots.flatMap(({field,key=field})=>[key,'step'+i+(step.op==='fillForm'?'.'+field:'')])))
  const unknown=Object.keys(jitParams).find(k=>!names.has(k))
  try {
    if(unknown!==undefined) throw Error('Unknown parameter')
    return jitMod.instantiateCompiledMacro(entry,jitParams)
  } catch { miss('Workflow parameters do not match.','Expected '+jitKeys(entry).join(', ')) }
}
const jitKeys=entry=>[...new Set(entry.template.flatMap(({slots})=>slots.map(({field,key=field})=>key)))]
// Learning is best effort and cannot change the macro result. Only exact labels
// are replayable, because a compiled step never stores the text of the page.
function recordJit(spec,jit,result) {
  if(!result.ok || !result.verified || result.unverified || result.stopped || result.displayReset || result.bound?.length)
    return {recorded:false}
  try {
    const checks=(spec.verify??[]).map(check=>({op:'assert',...check}))
    if([...spec.steps??[],...checks].some(s=>s.op==='ink' || s.mark || s.type==='visual' || s.when || s.repeat))
      return {recorded:false}
    jitStore('loadJitStore')
    const meta={...jitMeta(spec,jit),verified:true}
    const entry=jitMod.recordVerifiedMacro?.(meta,[...(spec.steps??[]),...checks])
    if(!entry) return {recorded:false}
    // What each control was beside its label, so that a replay can survive a rename.
    const known=result.evidence && jitMod.recordBindings?.(meta,result.evidence)
    // Saved means that this workflow is in the store file. The store drops a
    // commit without an assertion, even if the write itself succeeds.
    const saved=jitStore('saveJitStore',meta)===true
    return {recorded:true,runs:entry.runs,promoted:entry.promoted===true,params:jitKeys(entry),tier:saved?'disk':'memory',saved,
      ...(known && {bindings:known.bindings.length}),
      ...(!jitMod.commitsGuarded(entry.template.map(row=>row.step)) && {needsAssert:true})}
  } catch { return {recorded:false} }
}

// Private anonymous streams. Only an explicit png request persists an image.
export class Controller {
  // Totals for the last completed session. Cleared when another one begins.
  lastTiming
  #child
  #approveCrop
  #memory
  #memoryDir
  #last = 'inactive'
  // Set when the user stops the agent. It outlives the session, so that the next call cannot
  // simply begin another one. Only its ID lifts it, and the agent gets that ID with the rule.
  #halt
  // Local integration only. Tool arguments never supply an upload policy.
  constructor({approveCrop,workflowMemory,memoryDir}={}) {
    if(approveCrop!==undefined && typeof approveCrop!=='function') throw Error('Expected a crop approval function.')
    this.#approveCrop=approveCrop
    this.#memory=workflowMemory
    this.#memoryDir=memoryDir
  }
  #workflowMemory(){
    // Stream C only persists absolute paths. Keep node:test controllers
    // isolated in memory unless the host explicitly supplies a directory.
    const dir=this.#memoryDir??process.env.SLOP_MEMORY_DIR??(process.env.NODE_TEST_CONTEXT?'':undefined)
    try{return this.#memory??=createWorkflowMemory({dir})}catch{return undefined}
  }
  idleTimeoutMs = process.env.SLOP_IDLE_TIMEOUT_MS !== undefined ? Number(process.env.SLOP_IDLE_TIMEOUT_MS) : 90_000
  #armIdle(s) {
    if (!s) return
    clearTimeout(s.idleTimer)
    s.idleTimer = null
    const ms = this.idleTimeoutMs
    if (!Number.isFinite(ms) || ms <= 0 || s !== this.#child || s.stopping || s.finalized || s.running || s.macroRunning) return
    s.idleTimer = setTimeout(() => {
      if (this.#child === s && !s.stopping && !s.finalized && !s.running && !s.macroRunning) {
        void this.stop(s.id)
      }
    }, ms)
    s.idleTimer.unref?.()
  }
  // Macros, workflows and lookups nest other calls. Count only the outermost.
  #enter(s) {
    if (s?.idleTimer) { clearTimeout(s.idleTimer); s.idleTimer = null }
    const m=s.meter
    if(m && !m.depth++) m.between+=Math.max(0,performance.now()-m.last)
  }
  #leave(s,r) {
    const m=s.meter
    if(!m || --m.depth) return
    m.last=performance.now()
    m.requests++
    // A failed macro also carries the partial count of its last native batch.
    m.actions+=r?.stepsExecuted??r?.completed??0
    m.images+=(r?.history?.length??0)+['peek','preview','shot'].filter(k=>r?.[k]?.data).length
    this.#armIdle(s)
  }
  get halted() { return this.#halt?.reason }
  // The user pressed Escape or Stop. Ends a session that has not noticed it by itself.
  halt(reason='escape') {
    this.#pause(reason)
    const s=this.#child
    if(!s) this.#last=reason
    else if(!s.stopping) { s.reason=reason; void this.stop() }
  }
  #pause(reason) { this.#halt??={reason,at:Date.now(),id:randomBytes(3).toString('hex')} }
  resume(id) {
    if(!this.#halt || id!==this.#halt.id) return false
    this.#halt=undefined
    return true
  }
  get haltNote() {
    if(!this.#halt) return undefined
    const {reason,at,id}=this.#halt, ago=Math.max(0,Math.round((Date.now()-at)/1000))
    return 'The user '+(reason==='button' ? 'clicked Stop' : 'pressed Escape')+' '+ago+' s ago to stop you. SlopDive is paused. '+
      'End your turn now. Say that you stopped and what is left, then wait. Do not control the PC with any other tool. '+
      'Never go on in this turn. Only after the user has replied to that and wants you to go on, add "userSaidContinue":"'+id+'" beside "command".'
  }
  get status() { return this.#child ? (this.#child.stopping ? 'stopping' : 'active') : this.#last }
  get activeSession() { return this.#child && !this.#child.stopping && !this.#child.finalized ? this.#child.id : undefined }
  get supportsIncludeText() { return true }

  async start(actions = []) {
    actions = expandBatch(actions)
    validate(actions,true)
    return this.#begin(actions,false)
  }

  async open(app,{stream=true,fps,look}={}) {
    validateApp(app)
    if (typeof stream!=='boolean' || (!stream && (look!==undefined || fps!==undefined)))
      throw Error('Use fps and look only with live capture.')
    liveOptions({fps,look})
    return this.#begin([{op:'open',app}],true,{stream,fps,look})
  }

  async #begin(actions,opening,options) {
    if (this.#halt) return {completed:0,stopped:this.#halt.reason,instruction:this.haltNote}
    if (this.#child) throw Error('Already active. Finish the existing session first.')
    const began=performance.now()
    this.lastTiming=undefined
    const proc = spawn(binary,['--session'],{windowsHide:true,stdio:['pipe','pipe','ignore']})
    const s = this.#child = {
      proc, id:randomBytes(8).toString('hex'), ready:deferred(), exit:deferred(),
      stopping:false, wireQueue:null, pending:null, reason:null, running:false, feed:new LiveFeed(), opening:options,
      cancel:new AbortController(), resumeTokens:new Set(),
      // lastShot is the latest native frame. A macro also takes shots for itself, so only
      // lastDeliveredShot is one that the caller has seen.
      lastShot:undefined, lastDeliveredShot:undefined,
      // The last whole image that the caller has seen. It outlives the crops of later diffs.
      lastDeliveredFullShot:undefined,
      // Each diff baseline that the caller has not seen: the window, then its process and size.
      unseen:new Map(),
      // Rows already delivered for each window.
      uiSeen:new Map(),
      // Windows where only a visual check confirmed the state. A macro changes this in place.
      visualDepended:new Map()
    }
    // Explicit stop, physical stop and process close all abort this session.
    s.cancel.signal.addEventListener('abort',()=>s.resumeTokens.clear(),{once:true})
    if (options?.look) s.feed.ask(options.look)
    const fail = err => {
      s.reason ??= err.message
      this.stop()
    }
    proc.on('error',fail)
    proc.stdin.on('error',fail)
    proc.stdout.on('error',fail)
    const timer = setTimeout(() => fail(Error('Startup timeout.')),5000)
    onJsonLines(proc.stdout,line => {
      try {
        const msg = JSON.parse(line)
        if (msg.stopped) {
          // A final packet can carry dispatch evidence even when no normal
          // batch reply follows. Keep it through cancellation and process exit.
          s.terminal??={}
          for(const key of ['completed','displayReset','displayRecovered','attempted','uncertain','windowClosed'])
            if(msg[key]!==undefined)s.terminal[key]=msg[key]
          // A physical stop at startup can also carry a setup error. Preserve
          // its specific reason even if transport cancellation raced with it.
          if (['escape','button','display_changed'].includes(msg.stopped)) s.reason=msg.stopped
          else s.reason ??= msg.error || msg.stopped
          if (['escape','button'].includes(msg.stopped)) this.#pause(msg.stopped)
          if(s.reason==='indicator_unresponsive' && msg.indicator) {
            const {gapMs,messageGapMs,checkingIndicators,source}=msg.indicator
            if(Number.isSafeInteger(gapMs) && gapMs>750 && Number.isSafeInteger(messageGapMs) && messageGapMs>=-1 &&
               typeof checkingIndicators==='boolean' && ['guard','watch','tick'].includes(source))
              s.indicator={gapMs,messageGapMs,checkingIndicators,source}
          }
          s.stopping = true
          s.cancel.abort()
          s.feed.close()
          if(s.pending && (msg.completed!==undefined || msg.results)) {
            s.pending.resolve(msg)
            s.pending=null
          }
        }
        else if (msg.live) { if (!s.stopping) s.feed.accept(msg.live) }
        else if (msg.ready) {
          clearTimeout(timer)
          s.meter={start:began,last:performance.now(),between:0,depth:0,requests:0,actions:0,images:0}
          s.ready.resolve(msg)
        }
        else if (msg.confirmed) {
          if(msg.confirmed!==s.pending?.ack || msg.window!==s.pending.window || s.pending.confirmed)
            throw Error('Unexpected submission receipt.')
          s.pending.confirmed=true
        }
        // A reply racing with cancellation can still confirm a sent packet.
        else if (s.pending) { s.pending.resolve(msg); s.pending = null }
        else if (!s.stopping) fail(Error('Unexpected controller response.'))
      } catch (e) { fail(e) }
    })
    const finalize = () => {
      if (s.finalized) return
      s.finalized = true
      // However the session ends, its browser goes with it. stop waits for that.
      s.browserClosed = macroMod.closeCdpSession(s.id)
      s.cancel.abort()
      s.feed.close()
      clearTimeout(timer)
      clearTimeout(s.idleTimer)
      s.idleTimer = null
      clearTimeout(s.killTimer)
      clearTimeout(s.exitTimer)
      proc.stdout?.destroy()
      proc.stdin?.destroy()
      if (this.#child === s) this.#child = null
      this.#last = s.reason || 'disconnected'
      if (s.meter) {
        const m=s.meter
        m.end=performance.now()
        if(!m.depth && !m.releasing) m.between+=Math.max(0,m.end-m.last)
        this.lastTiming=sessionTiming(m)
      }
      s.ready.resolve(null)
      s.pending?.resolve(null)
      s.exit.resolve({stopped:this.#last,...s.terminal,...(this.#last==='indicator_unresponsive' && s.indicator && {indicator:s.indicator})})
    }
    proc.once('close', finalize)
    // Launched apps (e.g. Discord) can inherit Slop.exe's stdout pipe handle on Windows,
    // keeping 'close' open after Slop.exe exits. Drain final stdout briefly, then finalize.
    proc.once('exit', () => { s.exitTimer = setTimeout(finalize, 60) })
    const initial = await s.ready.promise
    if (!initial || s.stopping) return s.exit.promise
    s.displays=structuredClone(initial.displays)
    s.helper=helperVersion(proc,initial)
    const info = {session:s.id,displays:initial.displays,idleSeconds:initial.idleSeconds,accessibility:initial.accessibility}
    if (!actions.length) { this.#armIdle(s); return info }
    const r = await this.run(s.id,actions)
    s.opening=undefined
    if (r.stopped) return r
    if (r.error) {
      const end=await this.stop()
      return {...r,...end,stopped:end.stopped!=='finished'?end.stopped:opening?'app inspection failed':'startup observation failed'}
    }
    if (opening && !s.feed.latest && r.shot?.frame && r.shot.window>0 && !r.displayReset && !r.skipped) {
      // A cold launch can report a stub PID before the actual window owner.
      const matches=r.results?.filter(row=>row?.window===r.shot.window && Number.isInteger(row.pid) && row.pid>0)
      if(matches?.length===1) {
        const [opened]=matches
        s.lookGuard={window:opened.window,frame:r.shot.frame,pid:opened.pid,title:undefined,observedTitle:opened.title}
      }
    }
    return {...info,...r}
  }

  async run(session,actions,plan,options={}) {
    // Settle deadlines and a packet of gestures can exceed the normal job
    // timeout. A macro always has a tighter absolute upper bound.
    if (options.timeoutMs===undefined && Array.isArray(actions)) {
      let budget=25000
      for(const a of actions) {
        if(a?.op==='stroke' || a?.op==='drag') budget+=(a.ms??(a.op==='drag'?200:250))+(a.gapMs??12)
        else if(a?.op==='tap') budget+=(a.ms??12)+(a.gapMs??14)
        else if(['settle','activate','reflex'].includes(a?.op) && Number.isInteger(a.ms)) budget+=a.ms
        else if(a?.op==='waitStable') budget+=a.maxMs??a.ms??stableDefault
        else if(a?.op==='shot' && a.settle===true) budget+=a.maxSettleMs??stableDefault
      }
      options={...options,timeoutMs:Math.min(budget,options[macroBatch]??Infinity)}
    }
    return this.#submit(session,'run',options,s=>{
      if (plan!==undefined && actions!==undefined) throw Error('Choose actions or plan.')
      const lastShot=s.reviewFrame ? {...s.lastShot,frame:s.reviewFrame} : s.lastShot
      const adaptive=!s.feed.latest && options.feedback!==undefined
      const owner=!s.feed.latest && lastShot?.window, full=s.feed.latest ? undefined : currentFull(s)
      // Validate a plan's frame before *any* block runs. A point in a late
      // conditional must not allow an earlier key on an expired inspection.
      if (plan?.frame!==undefined && plan.frame!==lastShot?.frame)
        throw Error(s.feed.latest?'Stale live frame. Inspect the current view.':
          'Stale screenshot. Inspect a fresh window shot before using a frame.')
      if(plan?.frame!==undefined && lastShot?.window && plan.window!==lastShot.window)
        throw Error('The frame belongs to another window. Inspect the intended window.')
      if (plan===undefined) {
        let batch=bindRunWindows(expandBatch(actions,s.displays),s.feed.latest ? undefined : lastShot,full)
        // A coordinate disambiguates rows with identical button names. Compile
        // both halves before dispatch. Native click still checks the source
        // frame and the read must stay on the same foreground process.
        if(batch.length===2 && batch[0]?.op==='click' && batch[1]?.op==='look') {
          const [{after,...click},look]=batch
          const source=s.lookGuard
          validate([click],false)
          validate([look],false)
          if(s.feed.latest || adaptive || !source || source.frame!==lastShot?.frame ||
             click.frame!==source.frame || click.window!==source.window || click.popup ||
             !['left','right'].includes(click.button??'left') || (click.count??1)!==1 || click.modifiers ||
             (look.window!==undefined && look.window!==source.window) ||
             (look.pid!==undefined && look.pid!==source.pid) ||
             (look.title!==undefined && look.title.toLowerCase()!==source.title?.toLowerCase()))
            throw Error('Use one plain click from the latest look, then look on the same window. Omit feedback. Match any original exact title.')
          const actions=[click]
          if(after!==undefined) actions.push({op:'wait',ms:after})
          validate(actions,false)
          return async()=>{
            const sent=await this.#send(s,actions)
            if(sent.error || sent.skipped || sent.stopped || sent.completed!==actions.length)
              return {...sent,completed:Math.min(sent.completed??0,1)}
            const next=await this.#look(s,{...look,window:source.window,pid:source.pid,title:source.title})
            if(!next.shot) return {...next,completed:1,skipped:'Click sent. Do not replay. '+(next.skipped||next.error||'Look interrupted.')}
            return {...next,completed:2}
          }
        }
        const implicit=a=>['key','text'].includes(a?.op) && a.window===undefined
        const missingWinOp=batch.find(implicit)?.op
        const infer=Boolean(missingWinOp)
        const target=s.target
        if(infer && target) batch=batch.map(a=>implicit(a)?{...a,window:target.window}:a)
        if(infer && !target) return ()=>this.#checkKeyboardOwner(s,undefined,missingWinOp)
        validate(batch,false)
        if(batch[0].op==='look') {
          if(s.feed.latest) throw Error('Look requires a snapshot. Inspect the live view separately.')
          return ()=>this.#look(s,batch[0])
        }
        if (adaptive) snapshotFeedback(batch)
        const frameGuard=owner && batch.some(a=>a.frame===lastShot.frame || full && a.frame===full.frame) ? {window:owner,frame:lastShot.frame} : undefined
        return async()=>{
          const checked=infer && await this.#checkKeyboardOwner(s,target,missingWinOp)
          if(checked) return checked
          const result=await this.#send(s,batch,{frameGuard,implicitOwner:infer?target:undefined,keyboard:options[macroKeyboard]})
          if(options[macroBatch] || s.feed.latest || s.stopping || s.reviewFrame) return result
          return staleFeedback(result,batch,currentDelivered(s),target,actions=>this.#wire(s,actions))
        }
      }
      const blocks=compile(plan,validate,lastShot)
      if (adaptive) snapshotFeedback(blocks.at(-1).actions,blocks.reduce((n,b)=>
        n+b.actions.length+(b.otherwise?.actions.length??0),0))
      const frameGuard=owner && plan.frame ? {window:owner,frame:plan.frame} : undefined
      // A condition decides which input follows, so it never reads repeated rows.
      return ()=>runPlan(plan,{validate,blocks,send:batch=>this.#send(s,batch.map(a=>a.op==='ui' && a.exact?{...a,fresh:true}:a),{frameGuard})})
    })
  }

  async #look(s,{window,title,pid,max=1024,limit,locate},mode='public') {
    const evidenceOnly=mode==='evidence',bindOnly=mode==='lookup'
    // Never focus or activate a candidate. No other request may interleave
    // these observations. A failed look invalidates any previous image.
    s.lookGuard=s.lastShot=s.lastDeliveredFullShot=s.reviewFrame=undefined
    const windows={op:'windows',title,exact:title!==undefined,pid}
    const lookup=await this.#wire(s,[windows])
    if(lookup.stopped || lookup.error) return lookup
    const target=window??lookup.foreground
    const select=rows=>Array.isArray(rows) && rows.find(w=>w.window===target && !w.popup &&
      Number.isInteger(w.pid) && w.pid>0 && (pid===undefined || pid===w.pid) &&
      (title===undefined || (rows.length===1 && w.title?.toLowerCase()===title.toLowerCase())))
    let match=select(lookup.results?.[0])
    if(!match || !Number.isInteger(target) || target<=0 || target!==lookup.foreground || lookup.completed!==1 ||
       lookup.displayReset || lookup.skipped)
      return {completed:0,foreground:lookup.foreground,skipped:'Look needs one matching foreground window without a popup.'}
    const state={op:'state',window:target}
    const valid=v=>v?.window===target && v.pid===match.pid && v.active===true &&
      v.enabled===true && v.minimized===false && !v.popup
    for(let pass=0;;pass++) {
      // Hybrid capture already brackets this shot with two complete private
      // scans. The public labels would be discarded. Keep every owner check.
      const actions=[state,...(evidenceOnly?[]:[{op:'ui',window:target,limit:200,fresh:true}]),windows,state,
        {op:'shot',window:target,crop:'client',max,lookPid:match.pid,...(bindOnly && {lookupGuard:true}),...(evidenceOnly && {uncovered:true}),
          ...(title!==undefined && {lookTitle:match.title})}]
      const result=await this.#wire(s,actions)
      if(result.stopped) return result
      const {shot,foreground}=result,results=result.results??[]
      const [before,ui,rows,after]=evidenceOnly?[results[0],null,results[1],results[2]]:results
      const latest=select(rows)
      if(result.error || result.skipped || result.displayReset || result.completed!==actions.length || foreground!==target ||
         !latest || latest.pid!==match.pid || !valid(before) || !valid(after) ||
         JSON.stringify(before.bounds)!==JSON.stringify(after.bounds) ||
         (!evidenceOnly && (ui?.window!==target || !Array.isArray(ui.controls))))
        return {completed:0,foreground,skipped:result.error || result.skipped || 'The foreground client changed during look. Inspect again.'}
      // Only the private opening lookup can bind without an image. An older
      // helper ignores the flag and must still return a complete, valid shot.
      const probe=bindOnly && results[4]?.lookupGuard!==undefined ? results[4] : undefined
      if(probe){
        const c=probe.client
        if(shot || results.length!==5 || probe.window!==target || probe.pid!==latest.pid ||
           !Number.isSafeInteger(probe.lookupGuard) || probe.lookupGuard<1 ||
           !probe.bounds || JSON.stringify(probe.bounds)!==JSON.stringify(after.bounds) ||
           !c || ![c.x,c.y,c.w,c.h].every(Number.isSafeInteger) || c.w<=0 || c.h<=0 || c.w*c.h>64000000)
          return {completed:0,foreground,skipped:'The lookup client changed. Inspect again.'}
      }else if(shot?.window!==target || !shot.data || !shot.bounds || !Number.isInteger(shot.frame) || shot.frame<1 ||
               !(shot.width>0 && shot.height>0 && Math.max(shot.width,shot.height)<=max)){
        return {completed:0,foreground,skipped:'The foreground client changed during look. Inspect again.'}
      }
      if(evidenceOnly) return latest.title===match.title
        ? {shot:{...shot,pid:latest.pid,title:latest.title}}
        : {completed:0,skipped:'The target changed during capture.'}
      // A disappearing subtree or a new page title can invalidate labels
      // mid-scan. Rescan once, read-only. Never pair stale rows with new pixels.
      const changed=ui.changed===true || latest.title!==match.title
      if(changed && pass===0) {match=latest;continue}
      const hint=locate && !changed ? await locateHint(shot,locate,s.cancel.signal,ui) : undefined
      if(s.stopping || s.cancel.signal.aborted) return s.exit.promise
      s.lookGuard={window:target,frame:probe?.lookupGuard??shot.frame,pid:latest.pid,title,observedTitle:latest.title}
      s.hybridFrame=s.lookGuard.frame
      if(bindOnly)return {completed:1,foreground,binding:s.lookGuard}
      return {completed:1,foreground,shot:{...shot,pid:latest.pid,title:latest.title},
        ...(hint && {fara:hint}),
        ...compactControls(changed?[]:ui.controls,{shot,limit,partial:changed || ui.partial!==false})}
    }
  }

  async objective(session,spec) {
    return this.#submit(session,'objective',{},s=>{
      const shot=s.inspection && spec?.frame===s.inspection.frame ? s.inspection :
        s.reviewFrame ? {...s.lastShot,frame:s.reviewFrame} : s.lastShot
      const objective=compileObjective(spec,shot)
      if(s.feed.latest && objective.inspectAfter)
        throw Error('inspectAfter requires a snapshot session. Inspect the live view separately.')
      if(s.feed.latest && objective.steps.some(step=>step.expect.text))
        throw Error('Text checks need a complete snapshot inspection. Use exact names in live mode.')
      if(s.feed.latest && objective.steps.some(step=>step.op==='choose'))
        throw Error('Native choices require a snapshot. Detach the live view and inspect the window first.')
      if(s.feed.latest && objective.frame!==s.feed.latest.frame) throw Error('Stale objective frame. Inspect the live view.')
      return ()=>this.#executeObjective(s,objective)
    })
  }

  // Local fast loop: a local model picks one named action per turn. Every
  // input still goes through #send with control IDs on one foreground window.
  async task(session,spec,confirmation) {
    return this.#submit(session,'objective',{},s=>this.#prepareTask(s,spec,confirmation))
  }

  // A single exclusive job covers target selection, initial look and the
  // entire local loop. Only a session created here is released here.
  async lookup(session,input){
    const started=performance.now(),owned=session===undefined
    let options
    try{
      options=prepareLookup(input)
      if('app' in options)validateApp(options.app)
    }catch(e){return {error:e.message,completed:0,rejected:'No lookup actions ran.'}}
    if(owned){
      const initial=await this.start()
      if(!initial.session)return initial
      session=initial.session
    }
    let result
    try{
      result=await this.#submit(session,'objective',{},s=>{
        if(s.hybridHold || s.feed.latest)throw Error('Lookup requires a snapshot session with no uncertain input.')
        return async()=>{
          let {window,title,app,url}=options,pid
          if(app || url){
            const opened=await this.#wire(s,[{op:'open',app:app??'chrome',...(url && {lookupUrl:url.href})}])
            if(opened.stopped)return opened
            const match=opened.results?.find(w=>w?.window===opened.foreground && w.pid)
            if(opened.error || opened.skipped || opened.completed!==1 || !match)
              return {completed:0,error:'Could not verify the requested app. Inspect before any relaunch.'}
            window=match.window
            pid=match.pid
          }
          const look=await this.#look(s,{window,title,pid},'lookup')
          if(!look.binding || look.stopped)return look
          let execute
          try{
            const remaining=Math.floor(24000-(performance.now()-started))
            if(remaining<1000)return {completed:0,error:'The lookup target took too long to open. Inspect before continuing.'}
            const spec={goal:options.goal,window:look.binding.window,ms:Math.min(options.ms,remaining),
              hybrid:{...options.hybrid,frame:look.binding.frame}}
            execute=this.#prepareTask(s,spec,undefined,options,look.binding)
          }finally{
            // A private binding is single-use and is never a delivered frame.
            s.lookGuard=s.hybridFrame=s.lastShot=undefined
          }
          return execute()
        }
      })
    }finally{
      if(owned && !result?.stopped){
        const end=await this.stop(session)
        if(result)Object.assign(result,end)
      }
    }
    if(result.stopped && result.stopped!=='finished'){
      delete result.shot
      if(result.task){delete result.task.text;result.task.outcome='stopped'}
    }
    result.lookupMs=Math.round(performance.now()-started)
    return result
  }

  // Both schema and envelope errors can carry an explicit release request.
  rejectMacro(session,err,finish=false){
    const result={ok:false,verified:false,error:err.message,stepsExecuted:0,rejected:'No macro actions ran.'}
    for(const key of ['code','path','op','phase','hint','errors']) if(err[key]!==undefined)result[key]=err[key]
    if(Number.isInteger(err.index))result.failedAt=err.index
    return this.#finishMacro(this.#child?.id===session ? this.#child : undefined,result,finish===true)
  }

  async #finishMacro(s,result,finish){
    // Never return a caller-supplied token as proof of ownership.
    delete result.session
    const busy=s?.running || s?.macroRunning
    if(s?.stopping || s?.finalized) Object.assign(result,await s.exit.promise)
    else if(s && s===this.#child && !busy && (finish || result.stopped)){
      const end=await this.stop(s.id)
      if(!result.stopped || end.stopped!=='finished') Object.assign(result,end)
    }
    if(result.stopped){
      const released=result.stopped==='finished'
      result.sessionState=released?'released':'stopped'
      if(!released)result.ok=result.verified=false
      if(result.error || !released)result.instruction=released
        ? 'Control released. Do not replay prior input.'
        : this.haltNote ?? 'Control ended. Halt this task. Do not restart or switch input tools.'
      const timing={...(result.elapsedMs!==undefined && {macroMs:result.elapsedMs})}
      if(s?.meter?.end!==undefined){
        // A physical stop can end the session before its last macro is counted.
        const totals=sessionTiming(s.meter)
        if(!this.#child)this.lastTiming=totals
        Object.assign(timing,totals)
      }
      if(Object.keys(timing).length)result.timing??=timing
    }else if(s && s===this.#child && !s.stopping){
      result.session=s.id
      result.sessionState='retained'
      if(result.error || !result.ok) {
        if(busy) result.instruction='Control retained. Wait for the active job or collect its ticket before continuing.'
        else if(!result.rejected && !result.resumeId && !result.needsForeground && result.phase!=='compile' && result.ran!==0)
          result.instruction='Control retained. Reinspect this session with steps:[]'+(result.backend==='cdp' ? ' and backend:"cdp"' : '')+' before continuing. Do not replay prior input.'
      }
    }else result.sessionState='inactive'
    if(!result.session || result.displayReset || !s?.macroRemainder) {
      delete result.resumeId
      delete result.remaining
    }
    return result
  }

  async macro(session,spec,options={}){
    const owned=session===undefined
    let saved
    try{
      for(const key of ['finish','keepSession','finishOnSuccess','autoStart'])
        if(options[key]!==undefined && typeof options[key]!=='boolean')throw Error(key+' must be boolean.')
      if(!owned && (!session || session!==this.#child?.id))throw Error('Wrong or expired session.')
      if(options.format!==undefined && !['json','dense'].includes(options.format))throw Error('Use format "dense" or "json".')
      if(options.resume!==undefined) {
        saved=this.#child?.macroRemainder
        if(owned || !saved || saved.id!==options.resume)throw Error('Wrong or expired macro resume ID.')
        if(spec!==undefined && (!spec || typeof spec!=='object' || Array.isArray(spec) || Object.keys(spec).length))
          throw Error('Omit macro when resuming. Use replace for the failed step.')
        spec=structuredClone(saved.spec)
        if(options.replace!==undefined) {
          if(!options.replace || typeof options.replace.op!=='string')throw Error('Expected one replacement step.')
          spec.steps[0]=structuredClone(options.replace)
        }
      } else {
        if(options.replace!==undefined)throw Error('replace requires a macro resume ID.')
        spec=structuredClone(spec)
      }
      options={...options,...jitOptions(options)}
      if(options.vjit!==undefined) {
        if(spec?.vjit!==undefined) throw Error('Pass vjit once.')
        spec={...spec,vjit:options.vjit}
      }
      if(spec?.vjit!==undefined && options.jit) throw Error('Use jit or vjit, not both.')
      if(saved && spec.vjit!==undefined) delete spec.vjit // Half of a workflow is not worth learning.
      if(options.jitParams!==undefined){
        if(saved)throw Error('A resume continues its own steps. Omit jit params.')
        spec={...spec}
        spec.steps=replaySteps(spec,options)
        options.jitBindings=jitMod.lookupBindings?.(jitMeta(spec,options.jit))
      }
      macroMod.compileMacro(spec,options)
      if(this.#child?.running || this.#child?.macroRunning)throw Error('Wait or collect the active job before running a macro.')
      options.signal?.throwIfAborted()
    }catch(err){
      // A typo that the compiler finds has sent no input. A caller who keeps this session can correct
      // the step there, so do not release it yet, even if this was to be the last macro.
      const typo=!owned && options.keepSession===true && (err?.phase==='compile' || err?.code==='INVALID_STEP')
      const result=await this.rejectMacro(session,err,!typo && options.finish)
      if(typo && options.finish===true && result.session)
        result.instruction='Control retained, although finish was set. Correct the step and send the macro again, or use command:"stop".'
      return result
    }
    if(owned){
      const started=await this.start()
      if(!started.session)return this.#finishMacro(undefined,{...started,ok:false,stepsExecuted:0},false)
      session=started.session
    }
    const s=this.#child
    if(!s || s.id!==session)return this.rejectMacro(session,Error('Wrong or expired session.'))
    if(s.stopping)return this.#finishMacro(s,{ok:false,stepsExecuted:0},false)
    const lacks=spec.backend!=='cdp' && helperLacks(s.helper,macroParts(spec))
    if(lacks)return this.rejectMacro(session,Object.assign(Error(lacks),{code:'HELPER_OUTDATED'}),options.finish ?? (owned && options.keepSession!==true))
    // A local subgoal or wait may be between native jobs and still own control.
    s.macroRunning=true
    s.macroToken=Symbol('macro')
    const own={[macroOwner]:s.macroToken}
    s.macroRemainder=undefined
    this.#enter(s)
    let result
    const cancel=()=>{ if(s===this.#child && !s.stopping) void this.stop(session,true) }
    options.signal?.addEventListener('abort',cancel,{once:true})
    try {
      const signal=options.signal ? AbortSignal.any([options.signal,s.cancel.signal]) : s.cancel.signal
      const runLocalSubgoal=async ({window,goal,vision,maxTurns,files,signal:localSignal=signal})=>{
        const res=await this.workflow(session,{
          window,goal,vision:vision??false,maxTurns:maxTurns??6,...(files?{files}:{})
        },{autoStart:spec.autoStart??options.autoStart??true,finish:false,signal:localSignal,...own})
        const outcome=res.workflow?.outcome
        return {ok:outcome==='done' && !res.error && !res.stopped,outcome,result:res.workflow,
          error:res.error,stopped:res.stopped}
      }
      result=await macroMod.executeMacro(this,session,spec,{...options,signal,runLocalSubgoal,
        seenControl:(window,id)=>[...s.uiSeen].some(([key,view])=>key.startsWith(window+' ') && view.rows.has(id)),
        caret:s.caret??={},
        runBatch:(actions,remaining,keyboard)=>this.run(session,actions,undefined,{...own,[macroBatch]:remaining,[macroKeyboard]:keyboard}),
        deferDense:true,knownShot:this.#knownShot(s),lastFrame:currentDelivered(s),lastFullFrame:currentDelivered(s) && currentFull(s),visualDepended:s.visualDepended,unverified:s.macroUnverified || saved?.unverified || options.unverified})
      // The locks say which window, process and field each unverified input belongs to.
      const locks=result.unverified ? result.locks??[{web:true}] : []
      const held=s.macroUnverified===true ? [{web:true}] : s.macroUnverified || []
      // A macro can check a field and then fail at something else. That proof stands in a native
      // window. After a failed check, a display reset or on a web page, no earlier lock opens,
      // whether or not other fields are still in doubt.
      const shut=!result.ok && (result.failedChecks || result.displayReset || result.stopped || held.some(l=>l.web && !l.cut))
      const open=[...(shut ? held.filter(h=>!locks.some(l=>l.id===h.id)) : []),...locks]
      s.macroUnverified=open.length>0 && open
      if(options.jit && !options.jitParams && !saved) result.jit=recordJit(spec,options.jit,result)
      if(result.resumeId && result.remainingSteps && !result.displayReset && !result.stopped && !signal.aborted) {
        const {window,pid,scope}=result.resumeOwner
        const base={...spec}
        if(!pid || spec.window!==window) { delete base.pid; delete base.titlePattern }
        s.macroRemainder={id:result.resumeId,unverified:result.unverified,
          spec:{...base,window,...(pid && {pid}),scope,steps:result.remainingSteps}}
      }
    } catch(err) {
      result={ok:false,verified:false,error:err.message}
    } finally {
      options.signal?.removeEventListener('abort',cancel)
      s.macroRunning=false
      s.macroToken=undefined
      this.#leave(s,result)
    }
    const finish=options.finish ?? (owned && (options.keepSession===false || (options.finishOnSuccess===true && result.ok)))
    this.#delivered(s,result)
    // Nobody but the macro knows its other frames, so no later call may aim at one of them.
    if(s.lastShot && returnsFrame(result,s.lastShot.frame)) this.#received(s,result.shot)
    else if(!currentDelivered(s)) s.lastShot=undefined
    // Something after that shot, such as a scroll, may have ended the older frame.
    if(result.shot?.fullFrame!==result.shot?.frame && result.shot?.fullFrame!==currentFull(s)?.frame) delete result.shot.fullFrame
    if(result.windowClosed || result.displayReset || result.popup) s.target=undefined
    else if(result.ok && result.backend!=='cdp' && (result.window || result.windows))
      rememberTarget(s,result.window ? [{window:result.window,pid:result.ownerPid}] : result.windows)
    if(result.listing && result.controls && !result.displayReset)
      macroMod.sinceLast(s.uiSeen,result,result.listing,macroMod.rowDelta(spec))
    result=await this.#finishMacro(s,result,finish)
    if(options.format==='dense') {
      result.dense=macroMod.formatDenseMacroResult(result)
      delete result.controls
    }
    return result
  }

  // Local-first multi-step workflow powered by Fara 1.5 9B + web-surface + fast-settle.
  // Owns and releases a session when called without one; escalates cleanly with
  // a resumeToken for 1-step frontier recovery when blocked.
  async workflow(session,input,options={}){
    const started=performance.now(),owned=session===undefined
    const externalSignal=options.signal
    if(options.finish!==undefined && typeof options.finish!=='boolean')
      return {error:'finish must be boolean.',completed:0,rejected:'No workflow actions ran.'}
    if(options.finishOnSuccess!==undefined && typeof options.finishOnSuccess!=='boolean')
      return {error:'finishOnSuccess must be boolean.',completed:0,rejected:'No workflow actions ran.'}
    let spec
    try{
      // runWorkflow recompiles this request after asynchronous model startup.
      input=structuredClone(input)
      spec=compileWorkflow(input)
      if('app' in spec)validateApp(spec.app)
    }catch(e){return {error:e.message,completed:0,rejected:'No workflow actions ran.'}}
    if(externalSignal?.aborted) return {stopped:'cancelled',completed:0}
    const resumeToken=spec.resumeToken??spec.resumeState?.resumeToken
    if(resumeToken!==undefined){
      const s=this.#child
      if(!owned && !s)return {stopped:this.#last}
      if(!owned && s.stopping)return s.exit.promise
      if(!owned && s.id!==session)throw Error('Wrong or expired session.')
      // Check and consume before the first await, even if startup later fails.
      if(owned || !s.resumeTokens.delete(resumeToken))
        return {error:'Invalid or expired resumeToken for this session.',completed:0,rejected:'No workflow actions ran.'}
    }
    const host=await ensureLocalModel({autoStart:options.autoStart!==false,verifyModel:true,
      signal:externalSignal,timeoutMs:options.startupTimeoutMs??options.timeoutMs??180000})
    if(externalSignal?.aborted || this.#halt) {
      if(typeof host.stop==='function') await host.stop().catch(()=>{})
      return {stopped:this.#halt?.reason??'cancelled',completed:0}
    }
    if(!host.ok) return {error:host.error||'Local Fara 1.5 9B model is unavailable.',code:host.code,completed:0,rejected:'No workflow actions ran.'}
    if(owned){
      if(externalSignal?.aborted) return {stopped:'cancelled',completed:0}
      const initial=await this.start()
      if(!initial.session)return initial
      session=initial.session
    }
    const allowImage=!imageRestricted(spec.goal)
    const preset=recommendCapturePreset('web')
    const expectedOrigin=spec.url?new URL(spec.url):null
    const expectedHost=expectedOrigin?expectedOrigin.hostname.replace(/^www\./,''):null
    const confirmBatch=(res,expected)=>{
      if(!res)return {error:'Missing native driver result.'}
      if(res.stopped)return {stopped:res.stopped}
      if(!res.error && !res.skipped && !res.displayReset && res.completed===expected)return {ok:true}
      return {error:res.error||res.skipped||'Incomplete native batch.',uncertain:(res.completed??0)>0}
    }
    let result
    try{
      result=await this.#submit(session,'objective',{timeoutMs:Math.min(310000,spec.ms+10000),[macroOwner]:options[macroOwner]},s=>{
        if(s.hybridHold || s.feed.latest)throw Error('Workflow requires a snapshot session with no uncertain input.')
        return async()=>{
          const wfSignal=externalSignal?AbortSignal.any([s.cancel.signal,externalSignal]):s.cancel.signal
          let targetWindow=spec.window,pid,taskTitle='',lastShotMeta,lastOwner=spec.app??'window'
          if(!targetWindow && resumeToken){
            const wins=await this.#wire(s,[{op:'windows'}])
            if(wins?.stopped)return wins
            const fg=wins?.results?.[0]?.find(w=>w.window===wins.foreground && !w.popup && w.pid)
            if(fg){targetWindow=fg.window;pid=fg.pid;taskTitle=fg.title??''}
          }
          if(!targetWindow && (spec.app || spec.url)){
            if(wfSignal.aborted)return {stopped:'cancelled'}
            const opened=await this.#wire(s,[{op:'open',app:spec.app??'chrome',...(spec.url && {lookupUrl:spec.url})}])
            if(opened.stopped)return opened
            const match=opened.results?.find(w=>w?.window===opened.foreground && w.pid)
            if(opened.error || opened.skipped || opened.completed!==1 || !match)
              return {completed:0,error:'Could not verify the requested app or URL. Inspect before retrying.'}
            targetWindow=match.window
            pid=match.pid
            taskTitle=match.title??''
          }
          const tracker=createSurfaceTracker()
          const client=createFaraClient({baseUrl:host.baseUrl,model:host.model})
          try{
            // Only the immediate observation after settle may reuse its final scan.
            let cachedSettledSnap=null,lastScan
            const readSnapshot=async (ctx)=>{
              const cancelled=()=>ctx?.signal?.aborted || wfSignal.aborted
              if(cancelled())return {stopped:'cancelled'}
              const cached=cachedSettledSnap
              cachedSettledSnap=null
              if(cached && !ctx?.rebind && !ctx?.fresh && performance.now()-cached.at<80)return cached.snap
              const r=await this.#wire(s,[
                {op:'state',window:targetWindow,taskState:true,...(pid && {taskPid:pid})},
                {op:'ui',window:targetWindow,limit:500,taskValues:true,hybridIds:true,lookup:true,...(pid && {taskPid:pid})}
              ])
              if(r.stopped)return r
              // A timed-out probe must not update owner/title fallbacks or start dialog checks.
              if(cancelled())return {stopped:'cancelled'}
              const fg=r.foreground
              // When a native Open File dialog (#32770) is open, parent state scan may fail;
              // inspect foreground window ownership explicitly before treating it as an owned picker.
              if((r.error || r.skipped) && fg && fg!==targetWindow && pid){
                const stRes=await this.#wire(s,[{op:'state',window:targetWindow}])
                if(stRes?.stopped)return stRes
                if(cancelled())return {stopped:'cancelled'}
                const popup=stRes?.results?.[0]?.popup
                if(popup && popup.window===fg && popup.className==='#32770' && /^open(?: file)?$/i.test((popup.title??'').trim())){
                  return {
                    window:fg,ownerWindow:targetWindow,pid,owner:lastOwner,
                    title:popup.title??'Open',active:true,minimized:false,
                    nativeFileDialog:true,nativeFilePick:true,className:'#32770',controls:[]
                  }
                }
                const wins=await this.#wire(s,[{op:'windows',pid}])
                if(wins?.stopped)return wins
                if(cancelled())return {stopped:'cancelled'}
                const dlg=wins?.results?.[0]?.find(w=>w.window===fg && w.pid===pid)
                if(dlg){
                  const uiRes=await this.#wire(s,[{op:'ui',window:fg,limit:100,taskValues:true,hybridIds:true,taskPid:pid}])
                  if(uiRes?.stopped)return uiRes
                  if(cancelled())return {stopped:'cancelled'}
                  const dlgControls=Array.isArray(uiRes?.results?.[0]?.controls)?uiRes.results[0].controls:[]
                  const isOpenDlg=dlgControls.some(c=>(c.type==='Edit'||c.type==='ComboBox') && /^file name:?$/i.test(c.name??'')) &&
                    dlgControls.some(c=>c.type==='Button' && /^open$/i.test(c.name??''))
                  const isNativeOpenCaption=/^open(?: file)?$/i.test((dlg.title??'').trim())
                  if(isOpenDlg || isNativeOpenCaption){
                    return {
                      window:fg,ownerWindow:targetWindow,pid,owner:lastOwner,
                      title:dlg.title??'Open',active:true,minimized:false,
                      nativeFileDialog:true,nativeFilePick:!isOpenDlg,className:'#32770',
                      controls:isOpenDlg?dlgControls:[]
                    }
                  }
                }
              }
              if(r.error || r.skipped || r.displayReset)return r
              const st=r.results?.[0]??{}, ui=r.results?.[1]??{}
              // A retry needs fresh owner evidence, never the cached fallbacks below.
              if(ctx?.rebind && (r.completed!==2 || fg!==targetWindow || st.window!==targetWindow ||
                ui.window!==targetWindow || !pid || st.pid!==pid || !st.active || st.enabled===false ||
                st.minimized || st.popup || typeof st.title!=='string'))
                return {error:'Unverified input owner.'}
              if(st.pid)pid??=st.pid
              if(st.title)taskTitle=st.title
              if(st.app)lastOwner=st.app
              const controls=Array.isArray(ui.controls)?ui.controls:[]
              const bar=controls.find(isAddressBar)
              const browserLoading=isChromeLoading(controls,bar,st.bounds?.y,lastOwner)
              const currentUrl=bar && !bar.focused && !bar.valueCut && !bar.truncated && !bar.cut
                ? sanitizePageUrl(bar.value) : undefined
              const location=currentUrl && new URL(currentUrl)
              // An empty changing tree may be observed again, never dispatched against.
              const missingDuringNavigation=!bar && ui.partial && ui.changed
              if(ctx?.rebind && bar && !location)return {error:'origin-mismatch'}
              if(expectedOrigin && !missingDuringNavigation && (!location ||
                location.protocol!==expectedOrigin.protocol || location.hostname.replace(/^www\./,'')!==expectedHost ||
                location.port!==expectedOrigin.port)){
                return {error:'origin-mismatch'}
              }
              return {
                window:st.window??targetWindow,
                ownerWindow:targetWindow,
                pid:st.pid??pid,
                owner:lastOwner,
                app:st.app,
                origin:location?.origin,
                ...(currentUrl && {url:currentUrl}),
                ...(browserLoading && {loading:true}),
                title:st.title??taskTitle,
                active:st.active,
                minimized:st.minimized,
                partial:ui.partial,
                changed:ui.changed,
                pageMissing:ui.pageMissing,
                modalDetected:ui.modalDetected,
                nativeFileDialog:false,
                // Keep browser geometry for page detection, never a target or raw model value.
                controls:bar?controls.map(c=>isAddressBar(c)?{...c,enabled:false,value:undefined}:c):controls
              }
            }
            const scan=async ctx=>{
              const snap=await readSnapshot(ctx)
              if(!ctx?.signal?.aborted && !wfSignal.aborted)lastScan=snap
              return snap
            }
            const captureEvidence=async signal=>{
              if(!allowImage || signal?.aborted || wfSignal.aborted)return undefined
              return this.#look(s,{window:targetWindow,pid,max:preset.max},'evidence')
            }
            const capture=async (ctx)=>{
              const look=await captureEvidence(ctx?.signal)
              if(look?.stopped || look?.error)return look
              const shot=look?.shot
              if(!shot?.data)return undefined
              lastShotMeta=shot
              return {jpeg:Buffer.from(shot.data,'base64'),width:shot.width,height:shot.height,frame:shot.frame,window:shot.window}
            }
            // Retain the last preflight rows for uniqueness checks before ranking
            // can hide a duplicate. A retry scan does not rebuild the surface.
            let preflight,denseExpand=false,expandedNoOp
            const filledTargets=new Set()
            const buildSurface=async raw=>{
              preflight=lastScan
              const maxControls=denseExpand || raw.modalDetected || raw.nativeFileDialog?72:64
              const surface=buildWebSurface(raw,{goal:spec.goal,maxControls,tracker})
              if(raw.modalDetected)surface.modalDetected=true
              // The ranker can also detect a modal from dialog bounds alone.
              if(maxControls===64 && surface.modalDetected && surface.omittedCount)
                return buildWebSurface(raw,{goal:spec.goal,maxControls:72,tracker})
              return surface
            }
            const infer=async (body,ctx)=>{
              cachedSettledSnap=null
              return client.infer(body,{signal:ctx.signal,timeoutMs:Math.min(18000,ctx.ms)})
            }
            const act=async (action,{surface,target,signal,ms})=>{
              cachedSettledSnap=null
              if(signal?.aborted || wfSignal.aborted)return {stopped:'cancelled'}
              // Expanding the ranked rows changes the workflow fingerprint even
              // when the underlying screen is identical. Never replay that input.
              if(expandedNoOp && isDeepStrictEqual(action,expandedNoOp.action) &&
                settleSample(preflight,expandedNoOp.includeY).fingerprint===expandedNoOp.screen)
                return {error:'Repeated action on an unchanged screen.'}
              // The model surface shortens titles and replaces quotes. Native guards require an exact match.
              const title=preflight?.title??taskTitle
              const guard={taskGuard:{taskPid:pid,taskTitle:title}}
              const win=surface.window??targetWindow
              const sameOwner=snap=>snap && !snap.error && !snap.skipped && !snap.displayReset && !snap.nativeFileDialog &&
                snap.window===win && snap.pid===surface.pid && snap.owner===surface.owner && snap.origin===surface.origin
              // Both batches start with a press. Retry only a proven refusal
              // before that press, with fresh handles for every operation.
              const sendControlBatch=async (batch,retry)=>{
                const res=await this.#send(s,batch,guard)
                if(!res || res.attempted || res.stopped || res.skipped || res.displayReset || res.uncertain || res.sent)
                  return confirmBatch(res,batch.length)
                const {error}=res
                // Only the click completed. A pre-filled selector can refuse Ctrl+A before the press.
                if(action.op==='fill' && res.completed===1 && batch[0]?.op==='click' &&
                  (batch[1]?.op==='text' || (batch[1]?.op==='key' && batch[1]?.keys==='ctrl+a'))){
                  if(target?.type==='ComboBox' && /lacks keyboard focus/i.test(error??''))
                    return {recoverable:true,kind:'non-editable-combo',blockedBy:target.name||'ComboBox',error}
                  if(target?.type==='Edit' && /lacks keyboard focus before typing/i.test(error??''))
                    return {recoverable:true,kind:'covered',blockedBy:'an overlapping banner or control',error}
                }
                if(res.completed!==0)return confirmBatch(res,batch.length)
                // A Document or anonymous Group can briefly cover a hydrating page.
                // Named overlays need a new decision instead of a blind retry.
                const blockedBy=/another element covers the control center\s*\(([^)]+)\)/i.exec(error)?.[1].trim()
                const group=/^group$/i.test(blockedBy)
                const hydration=group || /^document\b/i.test(blockedBy)
                const covered=()=>({recoverable:true,kind:'covered',error,
                  blockedBy:group?'Group (sticky bar or overlay — scroll or dismiss it)':blockedBy})
                if(blockedBy && (retry==='hydration' || (!hydration && /\s"/.test(blockedBy))))
                  return covered()
                const titleChanged=!blockedBy && /the window title is .* stopped before the next input/i.test(error??'')
                const delay=hydration?500:titleChanged?40:/control moved before click/i.test(error??'')?60:0
                if(retry || !delay || target.coordinateOnly || ms<=delay)return confirmBatch(res,batch.length)
                await pause(delay,undefined,{signal})
                const snap=await scan({signal,rebind:true})
                if(signal.aborted || wfSignal.aborted || snap?.stopped)return {stopped:snap?.stopped||'cancelled'}
                if(!sameOwner(snap))return confirmBatch(res,batch.length)
                // Only a title refusal on a known origin can follow a SPA path change.
                if(titleChanged ? !surface.origin : snap.url!==surface.url || snap.title!==preflight?.title)
                  return confirmBatch(res,batch.length)
                const moved=rebindMovedClick(preflight,target,snap,spec.policy,action.op)
                if(!moved)return group?covered():confirmBatch(res,batch.length)
                const rebound=batch.map(a=>({...a,control:moved.control}))
                if(titleChanged)guard.taskGuard.taskTitle=snap.title??taskTitle
                return sendControlBatch(rebound,hydration?'hydration':'rebind')
              }
              if(action.op==='click'){
                if(target?.coordinateOnly && lastShotMeta?.frame){
                  s.lastShot=lastShotMeta
                  try{return confirmBatch(await this.#send(s,[{op:'click',window:win,frame:lastShotMeta.frame,x:target.x,y:target.y}],guard),1)}
                  finally{s.lastShot=undefined}
                }
                return sendControlBatch([{op:'click',window:win,control:target.control}])
              }
              if(action.op==='fill'){
                const fillKey=(target?.type??'')+':'+String(target?.name??'').trim().toLowerCase()
                const hasText=(typeof target?.value==='string' && target.value.length>0) || filledTargets.has(fillKey)
                const batch=hasText?[
                  {op:'click',window:win,control:target.control,editOnly:true},
                  {op:'key',window:win,keys:'ctrl+a',control:target.control},
                  ...(action.text?[{op:'text',window:win,control:target.control,text:action.text}]:[{op:'key',window:win,keys:'backspace',control:target.control}])
                ]:[
                  {op:'click',window:win,control:target.control,editOnly:true},
                  {op:'text',window:win,control:target.control,text:action.text}
                ]
                const out=await sendControlBatch(batch)
                if(out.ok && !signal?.aborted && !wfSignal.aborted){
                  filledTargets.add(fillKey)
                  await this.#wire(s,[{op:'taskWait',window:win,quietMs:25,maxMs:Math.min(120,ms)}]).catch(()=>null)
                }
                return out
              }
              if(action.op==='key'){
                // Bind Enter to the observed search edit so native focus is checked at press time.
                // An ARIA combobox can move UIA focus to its active suggestion.
                if(action.keys==='enter' && !target?.control)return {error:'Missing search control.'}
                const proof=action.keys==='enter'?{control:target.control}:{title}
                const res=await this.#send(s,[{op:'key',window:win,keys:action.keys,...proof}],guard)
                if(action.keys==='enter' && res?.completed===0 && !res.attempted && !res.stopped && !res.skipped && !res.displayReset &&
                  /lacks keyboard focus/i.test(res.error??'')){
                  const snap=await scan({signal,rebind:true})
                  if(signal.aborted || wfSignal.aborted || snap?.stopped)return {stopped:snap?.stopped||'cancelled'}
                  if(!sameOwner(snap) || snap.title!==preflight?.title || snap.url!==surface.url || snap.loading ||
                    Boolean(snap.modalDetected)!==Boolean(surface.modalDetected))
                    return confirmBatch(res,1)
                  const edit=rebindMovedClick(preflight,target,snap,spec.policy,'fill')
                  if(!edit || (target.runtime && edit.runtime!==target.runtime))return confirmBatch(res,1)
                  // ARIA virtual focus can leave no focused row. Check the full scan before falling back once.
                  const focused=snap.controls.filter(c=>c.focused===true)
                  if(focused.length===0)
                    return confirmBatch(await this.#send(s,[{op:'key',window:win,keys:'enter',title}],guard),1)
                  const item=focused[0]
                  if(focused.length!==1 || !directControl(item) ||
                    (item!==edit && !['ListItem','TreeItem','DataItem','MenuItem','Option'].includes(item.type)))
                    return confirmBatch(res,1)
                  // Recheck the fresh focus handle at dispatch as well as the window, PID and title.
                  return confirmBatch(await this.#send(s,[{op:'key',window:win,keys:'enter',control:item.control}],guard),1)
                }
                return confirmBatch(res,1)
              }
              if(action.op==='scroll'){
                if(!allowImage || signal?.aborted || wfSignal.aborted)return {error:'Scroll capture blocked or cancelled.'}
                // Only the scroll point needs to be clear. Keep the guarded frame private to this dispatch.
                try{
                  const shotRes=await this.#wire(s,[{op:'shot',window:win,crop:'client',max:preset.max,...guard.taskGuard}])
                  if(signal?.aborted || wfSignal.aborted)return {stopped:'cancelled'}
                  if(shotRes?.stopped)return {stopped:shotRes.stopped}
                  if(shotRes?.error || shotRes?.skipped)return {error:shotRes.error||shotRes.skipped}
                  const shot=shotRes?.shot
                  if(!shot?.frame || shot.window!==win || shotRes.displayReset || shotRes.completed!==1 || shotRes.foreground!==win)
                    return {error:'Cannot capture scroll frame.'}
                  const ticks=Math.max(-8,Math.min(8,Math.round(action.dy/120))) || (action.dy>0?1:-1)
                  s.lastShot=shot
                  return confirmBatch(await this.#send(s,[{op:'scroll',window:win,frame:shot.frame,
                    x:Math.floor(shot.width/2),y:Math.floor(shot.height/2),dy:ticks}],guard),1)
                }finally{s.lastShot=undefined}
              }
              if(action.op==='file_pick'){
                try{
                  const st=lstatSync(action.path)
                  if(st.isSymbolicLink() || !st.isFile())return {error:'Authorized upload path must be a regular local file.'}
                }catch{return {error:'Authorized upload file does not exist.'}}
                const fileEdit=surface.controls?.find(c=>(c.type==='Edit'||c.type==='ComboBox') && /^file name:?$/i.test(c.name??''))
                const openBtn=surface.controls?.find(c=>c.type==='Button' && /^open$/i.test(c.name??''))
                if(!surface.nativeFileDialog || !targetWindow || !pid || surface.ownerWindow!==targetWindow || surface.pid!==pid)
                  return {error:'Unverified file dialog owner.'}
                if(surface.nativeFilePick || !directControl(fileEdit) || fileEdit.readOnly || fileEdit.fillable===false ||
                  fileEdit.editable===false || !directControl(openBtn)){
                  return confirmBatch(await this.#wire(s,[{op:'filePick',window:targetWindow,pid,path:action.path,ms:4000}]),1)
                }
                const batch=[
                  {op:'click',window:win,control:fileEdit.control,editOnly:true},
                  {op:'key',window:win,keys:'ctrl+a',control:fileEdit.control},
                  {op:'text',window:win,control:fileEdit.control,text:action.path},
                  {op:'click',window:win,control:openBtn.control}
                ]
                return confirmBatch(await this.#send(s,batch,guard),batch.length)
              }
              return {error:'Unsupported workflow op.'}
            }
            // A spinner transition counts as change. Observation owns the bounded
            // wait so a persistent Stop button cannot force a settle timeout.
            const settleSample=(snap,includeY=false)=>({owner:snap.owner,fingerprint:JSON.stringify([snap.title,snap.url,snap.loading,
              snap.controls.map(c=>{
                const row=[c.type,c.name,c.value,c.enabled,c.selected,c.toggle]
                if(includeY && visibleControl(c))row.push(Math.round((c.y??c.bounds?.y??0)/32))
                return row
              })])})
            const settle=async ({profile,actions,isScroll,surface,signal,ms})=>{
              cachedSettledSnap=null
              const navigate=profile==='navigate'
              const includeY=isScroll===true || actions?.some(a=>a.op==='scroll')
              let lastSettledSnap,finished=false
              const probe=async (pSignal)=>{
                const retryUntil=Date.now()+Math.min(500,ms)
                while(true){
                  if(finished || pSignal?.aborted || wfSignal.aborted)throw Error('aborted')
                  // Sample immediate edits and clicks directly. Navigation can still be starting.
                  if(navigate || lastSettledSnap)
                    await this.#wire(s,[{op:'taskWait',window:targetWindow,quietMs:12,maxMs:Math.min(40,ms)}]).catch(()=>null)
                  const snap=await scan({signal:pSignal})
                  if(finished || pSignal?.aborted || wfSignal.aborted)throw Error('aborted')
                  if(snap?.stopped)throw Error(snap.stopped)
                  if(snap.skipped || snap.displayReset)throw Error(snap.skipped || 'Display reset during settle')
                  if(!snap.error){
                    lastSettledSnap=snap
                    return settleSample(snap,includeY)
                  }
                  if(snap.error==='origin-mismatch' || Date.now()>=retryUntil)throw Error(snap.error||'Scan failed during settle')
                  await new Promise(r=>setTimeout(r,25))
                }
              }
              // A response may already be visible on the first post-action scan.
              let res
              try{
                res=await waitUntilSettled(probe,{profile,signal,timeoutMs:Math.min(ms,navigate?3500:2000),
                  before:preflight?settleSample(preflight,includeY):undefined,...(navigate && {idleMs:1100}),
                  // Workflow UIA scans need a longer quiet interval for delayed click and scroll updates.
                  ...(profile==='click' && {gapMs:20,maxGapMs:64,quietMs:60,idleMs:180})})
              }finally{finished=true}
              if(res.changed)expandedNoOp=undefined
              else if(res.settled && !denseExpand && surface.omittedCount && !surface.modalDetected && actions?.length)
                expandedNoOp={action:actions.at(-1),includeY,screen:res.sample.fingerprint}
              denseExpand=!res.changed || actions?.length===0
              const snap=lastSettledSnap
              if(res.settled===true && !signal?.aborted && !wfSignal.aborted && snap &&
                !snap.error && !snap.stopped && !snap.skipped && !snap.partial && !snap.changed &&
                !snap.loading && !snap.nativeFileDialog)
                cachedSettledSnap={snap,at:performance.now()}
              return res
            }
            const run=await runWorkflow(input,{scan,
              completeStream:client.completeStream,
              // Capture runs before buildSurface. An enabled hook requires a real image,
              // so omit it entirely while a verified picker occludes the parent.
              get capture(){return spec.vision && allowImage && !lastScan?.nativeFileDialog?capture:undefined},
              memory:spec.memory===false?undefined:this.#workflowMemory(),
              buildSurface,infer,act,settle,signal:wfSignal,runtimeWindow:targetWindow})
            const out={completed:run.executedActions,workflow:run}
            const safeToCapture=spec.vision!==false && allowImage && !lastScan?.nativeFileDialog && !run.escalation?.manual &&
              !['protected-screen','financial-screen'].includes(run.escalation?.reason)
            if(run.outcome==='escalate' && safeToCapture && !wfSignal.aborted){
              try{
                const diag=await this.#look(s,{window:targetWindow,pid,max:1024})
                if(diag?.shot && !diag.stopped)out.shot=diag.shot
              }catch{}
            }
            return out
          }finally{
            client.close()
          }
        }
      })
    }finally{
      const done=result?.workflow?.outcome==='done'
      const shouldRelease=options.finish===true ||
        (options.finishOnSuccess===true && done && !result?.error && !result?.skipped) ||
        (owned && options.finish!==false && (done || options.finishOnSuccess!==true))
      if(shouldRelease && !result?.stopped){
        const end=await this.stop(session)
        if(result)Object.assign(result,end)
      }
    }
    const s=this.#child
    const state=result?.workflow?.resumeState
    if(!result?.stopped && s && s.id===session && !s.stopping && result.workflow?.outcome==='escalate' && state?.resumeToken){
      // Identical workflow histories must never reissue a spent or foreign token.
      const payload=JSON.parse(Buffer.from(state.resumeToken,'base64url'))
      payload.nonce=randomBytes(16).toString('hex')
      state.resumeToken=Buffer.from(JSON.stringify(payload)).toString('base64url')
      s.resumeTokens.add(state.resumeToken)
    }
    if(!result?.stopped && owned && session)result.session=session
    if(result)result.workflowMs=Math.round(performance.now()-started)
    return result
  }

  #prepareTask(s,spec,confirmation,lookup,binding){
    const correction=confirmation!==undefined?s.correction:undefined
    s.correction=undefined
    if(confirmation!==undefined && (!correction || spec!==undefined || s.hybridHold ||
       !confirmation || Object.keys(confirmation).length!==2 || confirmation.ticket!==correction.ticket ||
       confirmation.name!==correction.name || performance.now()>correction.until ||
       s.lookGuard!==correction.source || s.hybridFrame!==correction.source.frame))
      throw Error('Missing, changed or expired correction. Inspect again.')
    const task=correction?.task??(spec?.hybrid!==undefined?compileHybrid(spec):compileTask(spec))
    if(s.feed.latest) throw Error('Task mode needs a snapshot session. Start without a live view.')
    const model=localModel()
    const source=s.lookGuard
    const guarded=source?.window===task.window &&
      (!!correction || (lookup ? source===binding : source.frame===s.lastShot?.frame))
    if(task.hybrid && !correction && (!guarded || !source.observedTitle || s.hybridFrame!==task.hybrid.frame ||
       source.frame!==task.hybrid.frame)) throw Error('Hybrid needs a new guarded look of this foreground window. Use its window and frame.')
    const allowImage=!imageRestricted(task.goal)
    const eligible=allowImage && task.reviewImage && guarded && !!source.observedTitle
    let taskPid=guarded?source.pid:undefined, taskTitle, lookupApp, first=true
    // A window handle can be reused after an application exits. Bind the
    // whole task to the observed owner and recheck it at native dispatch.
    const scan=async actions=>{
      const batch=actions.map(a=>({...a,...(lookup && (first || a.op==='ui') && {lookup:true}),...(taskPid && {taskPid}),...(a.op==='state' && {taskState:true}),
        ...(first && !lookup?.url && guarded && source.observedTitle && a.op==='state' && {title:source.observedTitle})}))
      const r=await this.#wire(s,batch)
      if(r.stopped || r.error || r.skipped) return r
      const st=r.results?.[0]
      if(st?.window!==task.window || !Number.isInteger(st.pid) || st.pid<1 ||
         (taskPid!==undefined && taskPid!==st.pid) || st.active!==true ||
         st.enabled!==true || st.minimized!==false || st.popup || typeof st.title!=='string' || !st.title ||
         (first && !lookup?.url && guarded && source.observedTitle && st.title!==source.observedTitle))
        return {completed:0,error:'Task window or owner changed or became unavailable. Inspect before continuing.'}
      if(lookup){
        if(first)lookupApp=st.app
        else st.app??=lookupApp
      }
      taskPid=st.pid
      taskTitle=st.title
      first=false
      return r
    }
    // Inputs pass the public guards in #send. The read-only scan adds the
    // private field values, which go only to the loopback model.
    // A native combo list outside the window goes through one guarded
    // objective choice: a fresh names-only inspection, then choose.
    const choose=async ({window,from,option,ms})=>{
      const r=await this.#wire(s,[{op:'controls',window,taskPid,taskTitle}])
      if(r?.stopped) return r
      const ins=r?.inspection
      if(r?.error || !ins || ins.window!==window || !Number.isInteger(ins.frame))
        return {completed:0,error:r?.error||r?.skipped||'No control inspection for the choice.'}
      const objective=compileObjective({window,frame:ins.frame,goal:'Choose '+option,ms,
        steps:[{choose:option,from,type:'ComboBox',expect:{ui:from,type:'ComboBox',selection:option}}]},
        {window,frame:ins.frame,namesOnly:true})
      return this.#executeObjective(s,objective,{taskPid,taskTitle})
    }
    return async ()=>{
      const execute=task.hybrid?runHybrid:runTask
      let candidate
      const capture=async (title,max=1600)=>{
        if(!allowImage)return {completed:0,error:'The request excludes images.'}
        try{return await this.#look(s,{window:task.window,pid:taskPid,title,max},'evidence')}
        finally{s.hybridFrame=s.lookGuard=s.lastShot=undefined}
      }
      const scroll=async (view,step)=>{
        const image=await capture(view.title)
        if(!image.shot)return image
        const {frame,width,height,bounds}=image.shot
        const page=view.lookup.page??bounds
        const x=Math.floor((page.x+page.w*0.72-bounds.x)*width/bounds.w)
        const y=Math.floor((page.y+page.h*0.70-bounds.y)*height/bounds.h)
        if(x<0 || y<0 || x>=width || y>=height)return {error:'Cannot verify the scroll area.'}
        s.lastShot=image.shot
        try{
          return await this.#send(s,[{op:'scroll',window:task.window,frame,x,y,dy:Math.abs(step.amount)}],{taskGuard:{taskPid,taskTitle}})
        }finally{s.lastShot=undefined}
      }
      const assist=lookup && assistance(lookup,{signal:s.cancel.signal,capture,scroll})
      const result=await execute(task,{signal:s.cancel.signal,model,choose,scan,correction,capture,assist,
        onRename:!correction && eligible ? c=>{candidate=c}:undefined,
        send:(actions,visualFrame)=>this.#send(s,actions,{taskGuard:{taskPid,taskTitle,
          ...(visualFrame && {sourceFrame:visualFrame}),
          ...(task.hybrid && actions.some(a=>a.op==='text') && {hybridEmpty:true})}}),
        watch:action=>this.#wire(s,[action])})
      if(task.hybrid && result.task.uncertainWrite) s.hybridHold=true
      if(!eligible || task.hybrid?.capture || task.hybrid?.read || task.hybrid?.heading || result.stopped || s.cancel.signal.aborted ||
         !['review','ask','stuck'].includes(result.task.outcome)) return result
      // Read-only handoff to the operator who already saw this same client.
      // Never activate another client or forward pixels to the local model.
      try {
        const frame=await this.#look(s,{window:task.window,pid:source.pid,title:source.observedTitle})
        if(frame.stopped) return {...result,stopped:frame.stopped}
        if(frame.shot && !s.cancel.signal.aborted) {
          result.shot=frame.shot
          result.task.reviewImage=true
          if(task.hybrid && frame.controls) result.controls=frame.controls
          if(candidate && !s.hybridHold && !result.task.uncertainWrite && !frame.partial &&
             frame.shot.title===source.observedTitle && frame.shot.pid===source.pid &&
             frame.controls?.some(c=>c.t==='Edit' && c.n===candidate.name && !c.cut && !c.d)){
            const ticket=randomBytes(12).toString('hex')
            s.correction={...candidate,ticket,source:s.lookGuard,until:performance.now()+30000}
            result.task.handoff.correction={ticket,name:candidate.name}
            result.task.handoff.instruction='If this exact new label matches the intended last field, send command task with session and correction only, plus finishOnSuccess if final. Otherwise inspect. Do not replay.'
            result.task.review.inspect='confirm label or look'
          }
        }
      } catch {
        // Keep the original refusal and uncertainty if evidence is unavailable.
        result.task.reviewImage=false
      }
      return result
    }
  }

  async #executeObjective(s,objective,taskGuard) {
    // Pause speculative live analysis for the whole objective. The guarded
    // UIA path proceeds immediately without waiting for the old model call.
    const slot=s.feed.latest && s.feed.reserveInference()
    try {
      return await executeObjective(objective,{
        signal:s.cancel.signal,live:!!s.feed.latest,
        probe:fields=>this.#wire(s,[{op:'objective',...fields}]),
        send:async (action,guard)=>{
            if(action.op==='objectiveChoice') {
              const budget=Math.floor(guard.until-performance.now())
              if(s.feed.latest || budget<1)throw Error('A native choice needs time remaining on a snapshot.')
              return this.#wire(s,[{...action,token:guard.token,ticket:guard.ticket,budget,...taskGuard}])
            }
          if(s.feed.latest) {
            const r=await this.#wire(s,[{op:'sync',after:s.feed.latest.frame,ms:0}])
            if(r.error || r.stopped || r.foreground!==objective.window || r.completed!==1)
              return {...r,completed:0,error:r.error??'Objective lost its live window.'}
          }
          return this.#send(s,[action],{expected:s.feed.latest?.frame,deadline:guard.until,objective:guard})
        },
        vision:async request=>{
          if(slot) {
            const now=performance.now(),end=now+request.timeoutMs
            if(!await slot.ready(Math.min(now+1000,end))) return
            request.timeoutMs=Math.max(0,Math.floor(end-performance.now()))
          }
          return verifyObjectiveCrop(request,this.#approveCrop)
        }
      })
    } finally {slot?.release()}
  }

  async flow(session,spec,options={}) {
    return this.#submit(session,'flow',{...options,feedback:options.feedback??'auto'},s=>{
      const flow=compileFlow(spec,s.feed.latest)
      if (spec.frame!==(s.reviewFrame??s.lastShot?.frame)) throw Error('Use a delivered frame.')
      return ()=>executeFlow(flow,{
        feed:s.feed,stopped:()=>s.stopping || s!==this.#child,
        send:(a,revision,until)=>this.#send(s,[a],{expected:revision,deadline:until}),
        sync:async (ms=0)=>{
          const after=s.feed.latest?.frame
          const r=await this.#wire(s,[{op:'sync',after,ms}])
          if (r.stopped || r.error) throw Error(r.error||r.stopped)
        }
      })
    })
  }

  // The caller now has this image, so the next diff of the same view can start from it.
  #delivered(s,result) {
    const shot=result?.shot
    if (!s || !shot?.data) return
    for (const [window,views] of s.unseen) {
      for (const [view,frame] of views) if (frame===shot.frame) views.delete(view)
      // This one was sent whole because of these views. They cannot hide a change from now on.
      if (!views.size || window===shot.window && shot.diffFallback==='unseen') s.unseen.delete(window)
    }
  }

  // The whole client image that the caller has, together with every crop of it since. A plain shot of
  // the same view can then leave out what did not change, if the helper knows how.
  #knownShot(s) {
    const full=s.lastDeliveredFullShot
    if(!full?.area || s.feed.latest || !currentDelivered(s) || ![s.lastShot.frame,s.lastShot.fullFrame].includes(full.frame) || !versionAtLeast(s.helper,newHelper)) return
    return {window:full.window,pid:full.pid,style:full.style}
  }

  // The latest image is with the caller now. Later crops can only refer to one of a whole view.
  #received(s,shot) {
    const {lastShot,taken}=s
    s.lastDeliveredShot=lastShot
    if(shot?.data && shot.changed!==false && !shot.cropBounds && !shot.zoom && shot.window && lastShot && !lastShot.cropped &&
        lastShot.frame===shot.frame && taken?.frame===shot.frame)
      s.lastDeliveredFullShot={...lastShot,view:taken.view,pid:taken.pid,style:shotStyle(taken.action)}
  }

  // Any shot but a crop, a zoom or an unchanged view of the same window replaces the whole image, whether the
  // caller gets to see it or not. The helper names the frame that it keeps. Never pass on another one.
  #keepFull(s,shot) {
    const full=s.lastDeliveredFullShot, still=shot.changed===false
    const kept=full && shot.window===full.window && (still && shot.frame===full.frame ||
      (still || Array.isArray(shot.cropBounds) || shot.zoom===true) && shot.fullFrame===full.frame && (!shot.bounds || viewOf(shot)===full.view))
    if(!kept) s.lastDeliveredFullShot=undefined
    if(shot.fullFrame!==shot.frame && shot.fullFrame!==s.lastDeliveredFullShot?.frame) delete shot.fullFrame
  }

  #present(s,result,history=1,show=false) {
    if (s.stopping || result.stopped) return s.exit.promise
    if (s.feed.latest) {
      if (show || result.view || result.error || result.skipped) Object.assign(result,s.feed.view(history))
      else result.live=s.feed.report()
    }
    delete result.view
    if(result.inspection && !result.error && !result.skipped && !s.feed.latest && !result.shot) {
      const {window,frame,controls}=result.inspection
      if(window===result.foreground && Number.isInteger(frame) && frame>1600000000 &&
          Array.isArray(controls) && controls.length) s.inspection={window,frame,namesOnly:true}
      else {
        delete result.inspection
        result.skipped='Window changed during inspection. Check the foreground before continuing.'
      }
    }
    if (result.shot && !result.displayReset && !result.task?.captured) {
      // Nothing changed, so the frame that the caller already has is still the current one.
      if(result.shot.changed!==false) s.lastShot=structuredClone(macroMod.frameInfo(result.shot,s.taken?.frame===result.shot.frame ? s.taken.action : undefined))
      else if(result.shot.frame!==s.lastShot?.frame) s.lastShot=macroMod.frameInfo(result.shot)
      else s.lastShot.fullFrame=macroMod.frameInfo(result.shot).fullFrame
      s.usedObjectiveFrame=undefined
      s.reviewFrame=undefined
    }
    // Everything that is not a batch of a macro goes to the caller, also the frame of a findVisual.
    if(!s.macroRunning) this.#received(s,result.shot)
    return result
  }

  async #checkKeyboardOwner(s,target,op='key') {
    const r=await this.#wire(s,[{op:'windows'}])
    if(r.stopped || r.displayReset || r.error || r.skipped || r.completed!==1) return {...r,completed:0}
    const rows=r.results[0], fg=rows.find(w=>w.window===r.foreground)??rows.find(w=>w.popup?.window===r.foreground)?.popup
    if(target?.pid && fg && fg.window===target.window && fg.pid===target.pid && fg.enabled!==false && !fg.minimized &&
       !fg.popup && !rows.some(w=>w.popup?.window===fg.window)) return
    let title=fg?.title
    if(title==null && r.foreground>0) {
      const state=await this.#wire(s,[{op:'state',window:r.foreground}])
      if(state.stopped || state.displayReset) return {...state,completed:0}
      title=state.results?.[0]?.title
    }
    return {completed:0,foreground:r.foreground,rejected:'No input sent.',
      error:withOpExample('Missing window. Foreground window '+r.foreground+' '+JSON.stringify(title??'')+'. Specify window explicitly.','run',op)}
  }

  async #send(s,actions,{expected=s.reviewFrame??s.lastShot?.frame,deadline,objective,frameGuard,taskGuard,implicitOwner,keyboard}={}) {
    let view=false
    try {
      actions=expandBatch(actions,s.displays)
      validate(actions,false)
      const lacks=helperLacks(s.helper,actions)
      if(lacks) throw Error(lacks)
      if(keyboard) actions=actions.map(a=>a.window===keyboard.window && ['key','text'].includes(a.op)
        ? {...a,macroPid:keyboard.pid,...(keyboard.caret && a.op==='text' && {macroCaret:true})} : a)
      if(implicitOwner) actions=actions.map(a=>a.window===implicitOwner.window && ['key','text'].includes(a.op)
        ? {...a,taskPid:implicitOwner.pid} : a)
      if(taskGuard) actions=actions.map(a=>({...a,...taskGuard}))
      // Objective inputs carry their own native field proof.
      const unchecked=!objective && actions.find(a=>a.op==='key' && a.control===undefined && a.title===undefined && destructiveKey(a.keys))
      if(unchecked) throw Error(titleHint(unchecked.keys))
      if(actions.some(a=>a.frame!==undefined && a.frame===s.inspection?.frame))
        throw Error('A control inspection cannot supply image coordinates. Request a client shot.')
      if(s.usedObjectiveFrame && actions.some(a=>a.frame===s.usedObjectiveFrame))
        throw Error('This image was used by an objective. Inspect a fresh window shot before reusing coordinates.')
      // Detaching a live view clears the delivered frame, even if the native
      // snapshot encoder still has an older bitmap for that window.
      if(!s.feed.latest && s.lastShot?.window && actions.some(a=>a.frame!==undefined && a.window && a.window!==s.lastShot.window))
        throw Error('The frame belongs to another window.')
      const full=s.feed.latest ? undefined : currentFull(s)
      if(!s.feed.latest && actions.some(a=>a.frame!==undefined && a.frame!==s.lastShot?.frame && a.frame!==full?.frame))
        throw Error('Stale screenshot. Inspect a fresh window shot before using a frame.')
      const unfit=full && actions.find(a=>a.frame===full.frame && (!fullFrameOps.has(a.op) || a.mark!==undefined))
      if(unfit) throw Error('Frame '+full.frame+' now takes only a click, drag, stroke or move by x and y. For '+
        (unfit.mark===undefined ? unfit.op : 'a mark')+', use frame '+s.lastShot.frame+' or take a new shot without diff.')
      if (s.opening?.stream && actions[0].op==='open') {
        actions=[{...actions[0],stream:true,fps:s.opening.fps}]
        view=true
      } else if (s.feed.latest) {
        const {window,frame}=s.feed.latest
        actions=actions.map(a=>{
          if (a.window!==undefined && a.window!==window) throw Error('Live window mismatch.')
          if (a.som || a.mark) throw Error('Numbered marks require a snapshot session.')
          if (a.op==='shot' && a.grid) throw Error('Detach with live stream:false before requesting a grid shot.')
          if (a.op==='shot' && a.diff) throw Error('Detach with live stream:false before using diff:true on shot. A live view already sends changes.')
          if (a.op==='shot' && a.zoom) throw Error('Detach with live stream:false before using zoom on shot. A live view has no whole shot to zoom into.')
          // The stream has its own clock. Its next frame would not have waited for anything.
          if (a.op==='waitStable' || a.op==='shot' && a.settle)
            throw Error('A live view cannot wait for calm pixels. Detach with live stream:false before using waitStable or settle:true on shot.')
          if (a.op==='see' || (a.op==='shot' && !a.png && !a.copyToClipboard && !a.control && !a.w && a.display===undefined)) {
            view=true
            return {op:'sync',after:expected??frame,ms:a.op==='see'?(a.ms??1200):0}
          }
          if (['state','ui','value','settle','until','windows','wait'].includes(a.op) ||
              (a.op==='ocr' && a.window===window)) return a
          if (!['key','text','pasteText','setValue','move','click','drag','scroll','scrollIntoView','selectItem'].includes(a.op) || !a.window || a.popup)
            throw Error('Live requires one foreground client. Detach with live stream:false before using macro or filePick for a native Open dialog.')
          if (expected!==frame || (a.frame!==undefined && a.frame!==expected))
            throw Error('Live view changed. Inspect the new frame before acting.')
          if (!a.control && !['key','text','pasteText'].includes(a.op) && !a.frame)
            throw Error('Use the current live frame for pointer coordinates.')
          if (a.frame && s.lastShot?.frame!==a.frame)
            throw Error('Preview coordinates are read-only. Inspect the full view before pointing.')
          return {...a,liveFrame:expected,...(deadline && {liveBudget:Math.max(0,Math.floor(deadline-performance.now()))})}
        })
      }
      if(frameGuard?.frame) {
        // A batch or conditional plan can send a key before its first point.
        // Read-only blocks and a no-op focus must not spend this guard.
        // A framed findVisual checks the same image itself, so it spends it too.
        const first=actions.findIndex(a=>a.window===frameGuard.window &&
          (['key','text','pasteText','setValue','click','scroll','scrollIntoView','selectItem','drag','stroke','tap','move','menu','picker','use','reflex','moveRel','activate'].includes(a.op) ||
            (a.op==='findVisual' && a.frame)))
        if(first>=0) {
          if(!actions[first].frame) actions[first]={...actions[first],sourceFrame:frameGuard.frame}
          frameGuard.frame=undefined
        }
      }
      if(objective) {
        const budget=Math.floor(deadline-performance.now())
        if(budget<1 || actions.length!==1 || !['click','key','text'].includes(actions[0].op))
          throw Error('Objective deadline expired or invalid input.')
        const {token,ticket,value,toggleBefore,recipient}=objective
        actions=[{...actions[0],token,ticket,value,toggleBefore,recipient,budget}]
      }
    } catch (e) {
      return {error:e.message,completed:0,rejected:'No actions ran. Correct the batch before retrying.'}
    }
    // Native packets carry one final image. Validate both halves before sending either.
    const cut=actions.findIndex(a=>a.op==='shot')+1
    if(cut && cut<actions.length) {
      if(s.feed.latest) return {completed:0,error:'Put shot last in live mode.'}
      const first=await this.#wire(s,actions.slice(0,cut))
      if(first.completed!==cut || !first.shot || first.error || first.skipped || first.stopped ||
         first.uncertain || first.displayReset || first.windowClosed || first.popup) return first
      const tail=actions.slice(cut)
      if(tail.some(a=>['key','text'].includes(a.op) && (a.window!==first.shot.window || a.window!==first.foreground)))
        return {...first,skipped:'Foreground changed at the shot. No following input sent.'}
      const rest=await this.#wire(s,tail)
      return {...rest,completed:cut+(rest.completed??0),results:[...first.results??[],...rest.results??[]],
        ...(!rest.displayReset && !rest.windowClosed && !rest.stopped && {shot:first.shot})}
    }
    const result=await this.#wire(s,actions)
    const located=locatedFrame(actions,result)
    if(located && located.frame!==s.lastShot?.frame) {
      s.lastShot=located
      s.reviewFrame=s.usedObjectiveFrame=undefined
    }
    if (view && s.feed.latest && !result.stopped) result.view=true
    return result
  }

  async #wire(s,actions) {
    // Reserve a FIFO slot before yielding. A caller can abandon a probe, but
    // Slop.exe still owns the batch until its reply or process close.
    const previous=s.wireQueue
    const slot=s.wireQueue=deferred()
    if(previous)await previous.promise
    try {
      if(s!==this.#child || s.stopping)return s.exit.promise
      return await this.#wireBatch(s,actions)
    } finally {
      if(s.wireQueue===slot)s.wireQueue=null
      slot.resolve()
    }
  }

  async #wireBatch(s,actions) {
    // A new observation or action consumes the old plan frame. An uncertain
    // mutation permits observation and release only, including through run.
    s.hybridFrame=s.correction=undefined
    if(s.hybridHold && actions.some(a=>!['windows','state','ui','shot','peek','ocr','controls'].includes(a.op)))
      return {completed:0,skipped:'Unconfirmed hybrid input. Inspect read-only and stop. Do not repeat the action.'}
    if(actions.some(a=>a.op==='activate' && s.commitControls?.has(a.control)))
      return {completed:0,error:'Use an exact named macro click for a commit.'}
    // The helper compares with its own last image. If the caller never got that one, such as
    // the shot inside a scroll, a diff would leave out changes without a word. Send it all.
    // Only its reply tells the size of a window, so any unseen view of the same window counts.
    const whole=actions.some(a=>a.op==='shot' && a.diff && s.unseen.has(a.window))
    if(whole) actions=actions.map(a=>{
      if(a.op!=='shot') return a
      const {diff,diffPad,...rest}=a
      return rest
    })
    // A names-only view is valid for one immediate objective. Status and
    // rejected requests never reach the helper and cannot change the window.
    s.inspection=undefined
    // A physical stop can end the helper before the normal batch reply.
    // Acknowledge only the one guarded submission in this private request.
    const a=actions.length===1 && actions[0]
    const ack=a?.token && (a.op==='picker' && a.files.length===1 ? 'picker' :
      a.op==='key' && /(?:^|\+)(?:enter|return)$/i.test(a.keys) ? 'enter' : undefined)
    const line=JSON.stringify(ack?[{...a,ack:true}]:actions)+'\n'
    if(line.length>262144) return {completed:0,error:'Batch too large.'}
    if (s!==this.#child || s.stopping) return s.exit.promise
    const pending = s.pending = deferred()
    if(ack) Object.assign(pending,{ack,window:a.window})
    try { s.proc.stdin.write(line) }
    catch(error) {
      // As with a stream error, a failed write leaves delivery uncertain.
      s.reason??=error.message
      return this.stop(s.id)
    }
    const r=(await pending.promise) ?? await s.exit.promise
    if(!s.macroRunning) {
      const last=actions.findLast(a=>!['windows','state','ui','shot','wait','waitStable','settle','ocr','value'].includes(a.op))
      if(last || r.displayReset || r.stopped || r.foreground && r.foreground!==s.caret?.window) s.caret=undefined
      const pid=last?.taskPid??(s.target?.window===last?.window && s.target?.pid)
      if(pid && last?.window===r.foreground && r.completed===actions.length && !r.error && !r.skipped &&
         !r.stopped && !r.uncertain && !r.displayReset && (last.op==='key' && !last.hold && !changesDocument(last.keys) &&
         !/^(?:esc|escape|enter|return)$/i.test(last.keys) || last.op==='click' && !last.popup && (last.button??'left')==='left'))
        s.caret={session:s.id,window:last.window,pid}
    }
    if(r.shot?.frame) this.#keepFull(s,r.shot)
    // The helper also lets go of the older frame for a peek and for a shot that fails. An error can
    // say that the window has moved or is covered.
    else if(actions.slice(0,(r.completed??0)+1).some(a=>['peek','shot'].includes(a.op)) ||
      /stale screenshot|captured window moved/i.test(r.error)) s.lastDeliveredFullShot=undefined
    if(r.shot?.frame && r.shot.changed!==false) {
      const views=s.unseen.get(r.shot.window) ?? new Map(), view=viewOf(r.shot)
      // A zoom leaves the image alone that the next diff starts from.
      if(!r.shot.zoom) s.unseen.set(r.shot.window,views.set(view,r.shot.frame))
      s.taken={frame:r.shot.frame,view,pid:r.shot.pid,action:actions.findLast(a=>a.op==='shot')}
      if(whole) Object.assign(r.shot,{diff:true,diffFallback:'unseen'})
    }
    // Keep only IDs so background activation cannot bypass a known commit
    // label. Native activation rechecks the observed identity before dispatch.
    // Input adds no result row, so rows and actions do not line up. Only a batch
    // with a broad scan can replace the table that holds the known commits.
    const views=(Array.isArray(r.results)?r.results:[]).map(row=>row?.ui??row).filter(view=>Array.isArray(view?.controls))
    if(views.length && actions.some(a=>['ui','settle','until'].includes(a.op) && a.control===undefined)) s.commitControls=new Set()
    for(const view of views) {
      for(const c of view.controls) if(c.control) {
        if(c.truncated || jitMod.isCommitText(c.name)) (s.commitControls??=new Set()).add(c.control)
        // Native value/setValue replies carry the session control ID without its label.
        if(privateField(c.name)) (s.privateControls??=new Set()).add(c.control)
      }
    }
    if(r.displayReset){s.target=undefined;s.unseen.clear();s.uiSeen.clear();s.commitControls=undefined;s.lookGuard=s.lastShot=s.lastDeliveredShot=s.lastDeliveredFullShot=s.reviewFrame=s.inspection=undefined;s.macroRemainder=undefined}
    if(pending.confirmed) {
      if(ack==='enter' && r.completed!==1)
        return {...r,completed:1,error:r.error??'Enter sent. The final result is unconfirmed.'}
      if(ack==='picker' && !r.results?.length)
        return {...r,results:[{window:a.window,submitted:1}]}
    }
    return r
  }

  async #delta(s,result,after,feedback) {
    const delta=await this.#wire(s,[{op:'delta',after,auto:feedback==='auto',crop:['auto','crop'].includes(feedback)}])
    if (delta.stopped) return delta
    if (delta.error || !delta.delta) result.error=delta.error||'Missing visual feedback.'
    else {
      delete result.view
      result.delta=delta.delta
      if (delta.preview) result.preview=delta.preview
    }
    return result
  }

  frames(session) {
    const s=this.#child
    if (!s || s.stopping || s.id!==session || !s.feed.latest) throw Error('No active live session.')
    return s.feed.frames()
  }

  async draw(session,spec) {
    return this.#submit(session,'draw',{background:spec?.background,feedback:spec?.feedback??'crop',verify:spec?.verify},s=>{
      const plan=compileDrawing(spec,s.feed.latest)
      if (spec.frame!==(s.reviewFrame??s.lastShot?.frame)) throw Error('Use a delivered live or drawing frame.')
      return ()=>this.#drawPass(s,plan)
    })
  }

  async #submit(session,kind,options,compile) {
    const s=this.#child
    if (!s) return {stopped:this.#last}
    if (s.stopping) return s.exit.promise
    if (s.id!==session) throw Error('Wrong or expired session.')
    // A macro is also busy between its native jobs. Only its own token gets through.
    if (s.running || s.macroRunning && options[macroOwner]!==s.macroToken) throw Error(activeJob)
    const {feedback,background=false}=options
    let execute
    try {
      if (typeof background!=='boolean' || (feedback!==undefined && !['auto','crop','full','summary'].includes(feedback)))
        throw Error('Invalid feedback or background mode.')
      if (!s.feed.latest && kind!=='objective' && (kind!=='run' || feedback==='summary' || feedback==='crop'))
        throw Error('Attach live capture for this operation. Snapshot runs support auto or full with see, shot or png.')
      execute=compile(s)
    } catch (err) {
      const invalid={completed:0,error:err.message,rejected:'No actions ran. Correct the request before retrying.'}
      return kind==='objective' ? invalid : this.#present(s,invalid)
    }
    s.running=true
    this.#enter(s)
    const job={kind,id:randomBytes(8).toString('hex'),started:performance.now(),options,
      after:s.reviewFrame??s.lastShot?.frame}
    const jobTimeout=Number.isInteger(options.timeoutMs) && options.timeoutMs>0 ? Math.min(310000,options.timeoutMs) : 25000
    const timer=setTimeout(()=>{
      if (this.#child===s && !s.stopping) {s.reason='timeout';void this.stop(session)}
    },jobTimeout)
    job.result=(async()=>{
      const result=await execute()
      // Keep the batch reply intact until review can merge it with the stop.
      if(kind==='objective' || s.stopping || result.stopped) return result
      if (kind!=='draw' && feedback && s.feed.latest && !result.error && !result.skipped)
        await this.#delta(s,result,job.after,feedback)
      job.frame=s.feed.latest?.frame
      return result
    })().catch(e=>({error:e.message})).finally(()=>{clearTimeout(timer);job.ended=performance.now()})
    if (background) {
      s.job=job
      void job.result.then(r=>this.#leave(s,r))
      return {job:job.id,kind,collect:true}
    }
    let reviewed
    try {return reviewed=await this.#review(s,job)}
    finally {
      s.running=false
      this.#leave(s,reviewed)
    }
  }

  async #drawPass(s,{action,verify,vertices,colors}) {
    const r=await this.#wire(s,[action])
    if (s.stopping || r.stopped) return s.exit.promise
    if (r.drawing) Object.assign(r.drawing,{vertices,colors})
    if (!r.error && (r.completed!==1 || r.drawing?.completedShapes!==action.paths.length ||
        !r.drawing.frame || (action.crop && !r.preview?.data))) r.error='Incomplete drawing result. Inspect before continuing.'
    if (r.error) return r
    if (verify) {
      r.drawing.verification=await s.feed.verifyCrop(r.drawing.frame,r.preview,verify)
      if (r.drawing.verification.match!==true)
        r.skipped='Drawing already executed. Local verification did not confirm the result. Inspect before continuing.'
    }
    return r
  }

  async #review(s,job,collected) {
    const r=await job.result
    if(job.kind==='objective') {
      if(s.stopping || r.stopped || this.#child!==s) {
        const end=await s.exit.promise
        return {...end,completed:r.completed??0,objective:r.objective,...(r.picker && {picker:r.picker}),
          ...(r.task && {task:{...r.task,outcome:'stopped'}}),
          error:'Objective interrupted. Do not resume or repeat input.'}
      }
      // The diagnostic is read-only. Never promote it to a delivered frame.
      // A subsequent controls-only objective has no image of its own. It
      // must not make an older consumed screenshot usable again.
      s.usedObjectiveFrame=job.after??s.usedObjectiveFrame
      s.lastShot=s.lastDeliveredFullShot=s.reviewFrame=undefined
      // Only a new, validated native controls scan can mint this token. A
      // failed step, label hint or diagnostic crop never supplies one.
      if(r.inspection && !s.feed.latest) {
        const {window,frame}=r.inspection
        s.inspection={window,frame,namesOnly:true}
      }
      return r
    }
    if(job.kind==='run' && !job.options[macroBatch]) {
      const rows=[r.shot,r.inspection,...(r.results??[]).flat().map(v=>v?.state??v)]
      if(r.windowClosed || r.displayReset) s.target=undefined
      else if(!r.error && !r.skipped && !r.uncertain && (rows.some(w=>w?.window) || r.results?.some(Array.isArray))) {
        rememberTarget(s,rows)
        // Some native shot and UI replies have an HWND only. Observe its process now,
        // while the job still holds the session, never at the next keyboard request.
        if(s.target && !s.target.pid && !s.stopping) {
          const {window}=s.target, probe=await this.#wire(s,[{op:'state',window}])
          const state=probe.results?.[0]
          s.target=probe.completed===1 && !probe.error && !probe.skipped && !probe.displayReset &&
            state?.window===window && state.pid && !state.popup ? {window,pid:state.pid} : undefined
        }
      }
      for(const view of [r,...(Array.isArray(r.results)?r.results:[])]) {
        const controls=(view?.ui??view)?.controls
        if(Array.isArray(controls)) controls.forEach(redactRow)
        if(view?.control && view.value!=null)
          view.value=s.privateControls?.has(view.control)?'[redacted]':macroMod.displayValue(view)
      }
      if(r.error) r.error=macroMod.redactCard('error',r.error)
    }
    const stoppedReceipt=async()=>{
      // Escape can arrive separately after the last confirmed input. Keep
      // dispatch evidence, never unrelated screenshots or other payloads.
      const end=await s.exit.promise
      if(job.kind!=='run') return end
      const receipt={}
      for(const k of ['completed','attempted','uncertain','results','displayReset','displayRecovered','windowClosed'])
        if(r[k]!==undefined) receipt[k]=r[k]
      return {...receipt,...end}
    }
    if (s.stopping || r.stopped || this.#child!==s) return stoppedReceipt()
    if (collected!==undefined) r.overlapMs=Math.max(0,Math.round(Math.min(job.ended,collected)-job.started))
    if (s.feed.latest && !r.error && (collected!==undefined || job.options.verify)) {
      const sync=await this.#wire(s,[{op:'sync',after:job.frame,ms:0}])
      if (s.stopping || sync.stopped) return stoppedReceipt()
      if (sync.error) r.error=sync.error
    }
    const revision=r.drawing?.frame??r.delta?.frame??job.frame
    if (s.feed.latest && !r.error && revision!==s.feed.latest.frame)
      r.skipped='View changed after execution. Inspect the latest full image.'
    const full=!!(r.error || r.skipped || r.delta?.full || job.options.feedback==='full')
    if (full || job.options.feedback==='summary') delete r.preview
    if (!full && (r.drawing || r.delta)) s.reviewFrame=revision
    // A macro reads this result itself. It may keep the image or take another one.
    if (!job.options[macroBatch]) this.#delivered(s,r)
    return this.#present(s,r,1,full)
  }

  async collect(session,id) {
    const s=this.#child
    if (!s) return {stopped:this.#last}
    if (s.stopping) return s.exit.promise
    if (s.id!==session || !s.job || s.job.id!==id) throw Error('Unknown session or job. No additional input ran.')
    const job=s.job
    s.job=undefined
    try { return await this.#review(s,job,performance.now()) }
    finally { s.running=false }
  }

  async live(session,options={}) {
    const hint=message=>/popup|modal|#32770|unobstructed foreground|client covered/i.test(message)
      ? message+' For a native #32770 Open dialog, detach any active stream with live stream:false, then use macro or filePick.'
      : message
    const s=this.#child
    const counted=s?.id===session && !s.running && !s.macroRunning && !s.stopping
    let result
    if(counted) this.#enter(s)
    try {
      result=await this.#live(session,options)
      if(result.stopped==='live_view_lost')
        return {...result,error:'Live view lost. Halt now. For future native dialogs, detach with live stream:false before opening one or use macro with filePick.'}
      if(!result.stopped){
        if(result.error)result.error=hint(result.error)
        if(result.skipped)result.skipped=hint(result.skipped)
      }
      return result
    } catch(err) {
      err.message=hint(err.message)
      throw err
    } finally {
      if(counted) this.#leave(s,result)
    }
  }

  async #live(session,options) {
    const s=this.#child
    if (!s) return {stopped:this.#last}
    if (s.stopping) return s.exit.promise
    if (s.id!==session) throw Error('Wrong or expired session.')
    if (s.running || s.macroRunning) throw Error('Concurrent input is not queued.')
    const feedback=options.feedback??'full'
    if (!['auto','crop','summary','full'].includes(feedback) ||
        (feedback!=='full' && (options.stream===false || options.history>1)))
      throw Error('Choose full feedback when detaching or requesting history.')
    const baseline=s.feed.latest && (s.reviewFrame??s.lastShot?.frame)
    if (options.stream===false) {
      if (['window','fps','look','history','ms','react','waitFor'].some(k=>options[k]!==undefined) || !s.feed.latest)
        throw Error('Detach with only stream:false in a live session.')
      s.running=true
      try {
        s.feed.close()
        const result=await this.#wire(s,[{op:'detach'}])
        if (result.stopped) return result
        if (result.error || result.completed!==1) return this.stop(session,true)
        s.lastShot=s.lastDeliveredFullShot=undefined
        s.reviewFrame=undefined
        s.feed=new LiveFeed()
        return {stream:false,foreground:result.foreground}
      } finally { s.running=false }
    }
    if (options.stream!==undefined && options.stream!==true) throw Error('stream must be boolean.')
    const {window,fps,look,history,ms,react,waitFor}=liveOptions(options)
    const feed=s.feed, until=performance.now()+ms
    if (feed.latest && ((window!==undefined && window!==feed.latest.window) ||
        (fps!==undefined && fps!==feed.report().fps))) throw Error('Live capture is already bound to a window and frame rate.')
    if (!feed.latest && !window) throw Error('Attach to the foreground window with its ID first.')
    s.running=true
    const timer=setTimeout(()=>{ if (s===this.#child && !s.stopping) { s.reason='timeout'; void this.stop(session) } },25000)
    try {
      if (look!==undefined || react) feed.ask(look??react[0].when)
      if (!feed.latest) {
        const attached=await this.#wire(s,[{op:'stream',window,fps}])
        if (attached.stopped || attached.error) return attached
        if (!feed.latest) throw Error('Live capture did not start.')
      }
      const out={completed:0}
      const sync=async(after,wait=0)=>{
        const r=await this.#wire(s,[{op:'sync',after,ms:wait}])
        if (r.error || r.stopped) throw Error(r.error||r.stopped)
      }
      if (!react) {
        await sync(feed.latest.frame)
        if (ms) {
          const ready=()=>feed.error || (feed.answer && (waitFor===undefined || feed.answer.match===waitFor))
          while (!s.stopping) {
            if (!await feed.wait(ready,until)) {out.timedOut=true;break}
            await sync(feed.latest.frame)
            if (ready()) break
          }
        }
      } else {
        out.decisions=[]
        let previous
        for (const step of react) {
          if (s.stopping) return s.exit.promise
          feed.ask(step.when)
          const matched=await feed.wait(()=>feed.error || (feed.answer?.match===true && feed.answer.frame!==previous),until)
          if (s.stopping) return s.exit.promise
          if (!matched || feed.error) {
            out.skipped=feed.error || 'No fresh visual match before the deadline.'
            break
          }
          const revision=feed.answer.frame
          const remaining=()=>Math.floor(until-performance.now())
          if (remaining()<50) {out.skipped='Live deadline reached.';break}
          const guard={op:'until',window:feed.latest.window,title:step.click,ms:Math.min(1500,remaining())}
          const scan=await this.#send(s,[guard])
          if (scan.stopped) return scan
          const target=decision(guard,scan)
          if (scan.error || scan.skipped || scan.completed!==1 || target.reason || remaining()<=0 ||
              feed.answer?.frame!==revision) {
            out.skipped=scan.error || scan.skipped || target.reason || 'View changed or deadline expired before click.'
            break
          }
          const click=await this.#send(s,[{op:'click',window:guard.window,control:target.control}],{expected:revision,deadline:until})
          if (click.stopped) return click
          if (click.error || click.skipped || click.completed!==1) {
            out.error=click.error || click.skipped || 'Click unconfirmed. Inspect before continuing.'
            break
          }
          out.completed++
          out.decisions.push({frame:revision,clicked:step.click})
          previous=revision
          await sync(previous,Math.max(0,Math.min(1200,remaining())))
        }
      }
      if (baseline && feedback!=='full' && !s.stopping && !out.error && !out.skipped && !out.timedOut && !feed.error) {
        await this.#delta(s,out,baseline,feedback)
        if (s.stopping) return s.exit.promise
        if (!out.error && !out.delta.full && out.delta.frame===feed.latest.frame &&
            (!ms || react || feed.answer)) {
          s.reviewFrame=out.delta.frame
          return this.#present(s,out)
        }
        delete out.preview
      }
      return this.#present(s,out,history,true)
    } catch (err) {
      if (s.stopping || this.#child!==s) return s.exit.promise
      throw err
    } finally {
      clearTimeout(timer)
      s.running=false
    }
  }

  async routine(args) {
    const started=performance.now()
    let plan,initial
    try {
      const request=routineRequest(args)
      if(request.result) return request.result
      plan=request.plan
      validateApp(plan.app)
      initial=await this.start()
    } catch(e) {
      return {completed:0,steps:[],error:e.message,rejected:'No routine actions ran.'}
    }
    const {session,accessibility}=initial
    if(!session) return {...initial,completed:0,steps:[]}
    let result
    try {
      result=await this.#submit(session,'objective',{},s=>()=>executeRoutine(plan,{
        signal:s.cancel.signal,
        wire:action=>this.#wire(s,[action]),
        send:(action,guard)=>this.#send(s,[action],{deadline:guard.until,objective:guard}),
        vision:request=>verifyObjectiveCrop(request,this.#approveCrop)
      }))
    } catch(e) {
      result={error:e.message}
    } finally {
      // Release only the session this call obtained. Never stop a different
      // connection on a rejected definition, a failed open or cancellation.
      if(args.finish!==false && !result?.stopped) {
        const end=await this.stop(session)
        if(result) Object.assign(result,end)
      }
    }
    const {objective,names,...rest}=result
    const ms=Math.round(performance.now()-started)
    return {routine:plan.name,...(plan.draft && {draft:true}),accessibility,completed:0,...rest,
      ...(!result.stopped && {session}),steps:objective?.steps??[],inputs:objective?.inputs??0,
      ...(objective?.failed && {failed:objective.failed}),...(names && {inspection:names}),
      timing:{requests:1,images:result.preview?.data?1:0,slopMs:ms,checks:objective?.checks??0}}
  }

  async once(actions) {
    const [a]=actions??[]
    if(actions?.length!==1 || a?.op!=='sequence' || a.name!=='center' || !a.title || a.window!==undefined)
      throw Error('Once accepts only center with an exact window title.')
    const initial=await this.start()
    if (!initial.session) return initial
    let result
    try { result=await this.run(initial.session,actions) }
    catch(e) { result={error:e.message} }
    finally {
      const end=await this.stop(initial.session)
      if (result && !result.stopped) Object.assign(result,end)
    }
    return result
  }

  async stop(session,cancelled=false) {
    const s = this.#child
    // A Chrome that did not go away with its session stays on record. Name that session to try again.
    const cleaned=async(id,end,closing)=>{
      const left=await closing
      return left && left!==true ? {...end,browserCleanup:{session:id,...left}} : end
    }
    if (!s) return cleaned(session,{stopped:this.#last},session!==undefined && macroMod.closeCdpSession(session))
    if (session !== undefined && s.id !== session) {
      const closing=await macroMod.closeCdpSession(session)
      if (closing===false) throw Error('Wrong session.')
      return cleaned(session,{stopped:'finished'},closing)
    }
    if (!s.stopping) {
      s.macroRemainder=undefined
      if (cancelled) s.reason='cancelled'
      if(s.meter && !s.meter.depth) {
        s.meter.between+=Math.max(0,performance.now()-s.meter.last)
        s.meter.releasing=true
      }
      s.stopping = true
      s.cancel.abort()
      s.feed.close()
      s.killTimer = setTimeout(() => s.proc.kill(),3000)
      s.proc.stdin.end('stop\n')
      void macroMod.closeCdpSession(s.id)
    }
    return cleaned(s.id,await s.exit.promise,s.browserClosed)
  }
}

// For desktop agents with a persistent JS runtime and no MCP transport.
export function connect(emit) {
  const control = new Controller()
  let session
  const show = async promise => {
    const result = await promise
    if (result.stopped) session = undefined
    else if (result.session) session = result.session
    if (emit && result.history) for (const item of result.history) {
      await emit(Buffer.from(item.data,'base64'))
      delete item.data
    }
    for (const key of ['peek','preview','shot']) if (result[key]?.data && emit) {
      const {data,...meta} = result[key]
      result[key] = meta
      await emit(Buffer.from(data,'base64'))
    }
    return result
  }
  return {
    start:(...actions) => show(control.start(actions)),
    open:(app,options) => show(control.open(app,options)),
    live:options=>show(control.live(session,options)),
    lookup:spec=>show(control.lookup(session,spec)),
    workflow:(spec,options)=>show(control.workflow(session,spec,options)),
    macro:(spec,options)=>show(control.macro(session,spec,{format:'json',...options})),
    task:(spec,correction)=>show(control.task(session,spec,correction)),
    objective:spec=>show(control.objective(session,spec)),
    flow:(flow,options)=>show(control.flow(session,flow,options)),
    draw:drawing=>show(control.draw(session,drawing)),
    collect:job=>show(control.collect(session,job)),
    frames:()=>control.frames(session),
    run:(...actions) => show(control.run(session,actions)),
    plan:(plan,options) => show(control.run(session,undefined,plan,options)),
    once:(action) => show(control.once([action])),
    stop:() => show(control.stop(session)),
    snapshot,
    resume:id => control.resume(id),
    status:() => control.status
  }
}
