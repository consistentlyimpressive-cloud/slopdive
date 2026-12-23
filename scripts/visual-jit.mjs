// App-relative recipes for apps without a useful UIA tree. A recipe holds window
// ratios, shortcuts and the names of its parameters. It never holds a typed value,
// a URL or a commit. The macro still owns the window, the frame and input.
import {createHash,randomUUID} from 'node:crypto'
import {closeSync,fstatSync,lstatSync,mkdirSync,openSync,readFileSync,realpathSync,renameSync,unlinkSync,writeFileSync} from 'node:fs'
import {dirname,relative,resolve} from 'node:path'
import {changesDocument,chord,destructiveKey} from './plan.mjs'
import {isCommitText,safeJitName,structuralBinding} from './workflow-jit.mjs'

// Version 2 has pixel-center ratios and tags the units of a drawing. A file of version 1 is a cold miss.
export const VISUAL_JIT_VERSION = 2

const maxSteps=32, maxDraw=4000, maxRatios=32768, maxSide=100000, promoteAfter=2
// How far the aspect ratio may be off for a replay, and for the same recipe to be learned again.
const replayGap=.25, sameGap=.05
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
const only=(o,...allowed)=>!!o && typeof o==='object' && !Array.isArray(o) && Object.keys(o).every(k=>allowed.includes(k))
const whole=(n,min,max)=>Number.isSafeInteger(n) && n>=min && n<=max
const round=(n,scale)=>Math.round(n*scale)/scale
// Ratios have 12 decimals. At any size up to maxSide that is far less than the slack, and the
// slack is less than the distance of any real fraction of a pixel from the next whole pixel.
const ratioScale=1e12, slack=1e-6
const need=(ok,message='Unsafe visual recipe')=>{ if(!ok) throw Error(message) }

// A clipped client shows only a part of the window, so a ratio of it would be of something else.
const validBounds=b=>!!b && !b.clipped && whole(b.w,1,maxSide) && whole(b.h,1,maxSide)
const range=(ok,message)=>{ if(!ok) throw RangeError(message) }
function sizeOf(w,h) {
  const size=w && typeof w==='object' ? w : {w,h}
  range(validBounds(size),'Expected the bounds w and h of a whole client in pixels')
  return size
}
// The slack undoes the rounding of a ratio that stands for exactly a whole pixel. Only the
// ratio 1 is past the last pixel.
const pixelAt=(ratio,side)=>Math.min(side-1,Math.floor(ratio*side+slack))
/** The ratios of the center of a pixel, as in Capture.Pair. The size is w,h or {w,h}. Throws for
 * a point outside of it. Moving the point to the edge would aim at something else. */
export function normalizePoint(x,y,w,h) {
  const size=sizeOf(w,h)
  range(Number.isFinite(x) && Number.isFinite(y) && x>=0 && y>=0 && x<size.w && y<size.h,'Point is outside the bounds')
  return {rx:(x+.5)/size.w,ry:(y+.5)/size.h}
}
/** The pixel that has these ratios. Throws for a ratio outside 0..1. */
export function denormalizePoint(rx,ry,w,h) {
  const size=sizeOf(w,h)
  range([rx,ry].every(n=>Number.isFinite(n) && n>=0 && n<=1),'Expected finite ratios in 0..1')
  return {x:pixelAt(rx,size.w),y:pixelAt(ry,size.h)}
}
const aspectOf=({w,h})=>round(w/h,100)
const gap=(a,b)=>Math.max(a,b)/Math.min(a,b)-1
const covers=(bounds,min)=>bounds.w>=min.w && bounds.h>=min.h

// The label rules of the workflow JIT: no commit, secret, personal data, URL or code,
// and no name of a private field.
const publicLabel=x=>typeof x==='string' && structuralBinding({type:'Text',label:x,automationId:'anchor'})!==null
const appName=x=>typeof x==='string' ? x.normalize('NFKC').split(/[\\/]/).at(-1).trim().toLowerCase().replace(/\.exe$/,'') : ''
const safeApp=x=>/^[\p{L}\d _.+()&'-]{1,64}$/u.test(x) && publicLabel(x)
const safeName=x=>safeJitName(x) && publicLabel(x)
const safeParam=x=>typeof x==='string' && /^[a-z]\w{0,31}$/i.test(x) && publicLabel(x)

const keyNames={pgup:'pageup',pgdn:'pagedown',arrowleft:'left',arrowright:'right',arrowup:'up',arrowdown:'down'}
// Only these are allowed: a tool or view shortcut, a function key, or a move of the cursor. Any other
// key can confirm or dismiss a dialog, press the focused button, delete, paste or spell out text.
// Alt and a letter can press a button too, and Ctrl+Alt types characters on many keyboards.
const allowedKeys=[/^ctrl\+(?:shift\+)?[a-z\d]$/,/^alt\+(?:\d|left|right)$/,/^(?:(?:alt|ctrl|shift)\+)?f(?:[1-9]|1[0-2])$/,
  /^(?:ctrl\+)?(?:shift\+)?(?:left|right|up|down|home|end|pageup|pagedown)$/]
// Save, close, quit and the clipboard. A terminal also reads Ctrl+J and Ctrl+M as Enter, and a
// text field reads Ctrl+H as Backspace. F4 closes, and F12 saves, opens or prints in Office.
const refusedKeys=/^ctrl\+(?:shift\+)?[swqcxvjmh]$|^(?:alt|ctrl)\+f4$|\+f12$/
// These change the document in a browser, but only the view, tool or layer in a creative app.
const safeKeys=/^(?:ctrl\+(?:[1-9]|t)|ctrl\+shift\+n|alt\+(?:left|right))$/
function safeChord(keys) {
  need(typeof keys==='string')
  const parts=chord(keys,true).toLowerCase().split('+').map(k=>k==='control'?'ctrl':keyNames[k]??k)
  const key=parts.pop(), mods=parts.sort(), name=[...mods,key].join('+')
  need(allowedKeys.some(allowed=>allowed.test(name)) && !refusedKeys.test(name) && !destructiveKey(name) &&
    (safeKeys.test(name) || !changesDocument(name)))
  return name
}

// The compact ink grammar, as groups of numbers: x and y are positions, w and h are
// sizes, s is a length and a is an angle. Only an angle does not scale.
const inkGroups={
  L:n=>n>=2 && n<=64 && Array(n).fill('xy'),
  D:n=>n>=1 && n<=32 && Array(n).fill('xy'),
  P:n=>n>=3 && n<=64 && Array(n).fill('xy'),
  B:n=>n===4 && Array(n).fill('xy'),
  E:n=>n>=2 && n<=3 && ['xy','wh','a'].slice(0,n),
  A:n=>n>=3 && n<=4 && ['xy','wh','aa','a'].slice(0,n),
  R:n=>n>=2 && n<=3 && ['xy','wh','s'].slice(0,n),
  H:n=>n===3 && ['xy','wh','as']
}
const numeric=/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i
const pathKinds={M:'xy',L:'xy',H:'x',V:'y',Q:'xyxy',C:'xyxyxy',Z:''}
// Relative commands become absolute, so every coordinate can be checked and scaled alone.
function parsePath(text) {
  const tokens=text.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|[a-z]|[^\s,]/gi), groups=[]
  let letter, at=[0,0], start=at
  for(let i=0;i<tokens.length;) {
    if(/^[a-z]$/i.test(tokens[i])) letter=tokens[i++]
    else need(letter && letter.toUpperCase()!=='Z')
    const code=letter.toUpperCase(), kinds=pathKinds[code], base=letter===code?[0,0]:at
    need(kinds!==undefined && (groups.length || code==='M'))
    const raw=tokens.slice(i,i+=kinds.length)
    need(raw.length===kinds.length && raw.every(t=>numeric.test(t)))
    const values=raw.map((t,n)=>Number(t)+base[kinds[n]==='x'?0:1])
    groups.push({letter:code,kinds,values})
    if(code==='Z') at=start
    else at=[kinds.includes('x')?values.at(kinds.endsWith('y')?-2:-1):at[0],kinds.includes('y')?values.at(-1):at[1]]
    if(code==='M') {
      start=at
      letter=letter==='M'?'L':'l' // More pairs after a moveto are lines.
    }
  }
  return groups
}
function parseDraw(draw) {
  need(typeof draw==='string' && draw.length<=maxRatios)
  const commands=draw.trim().replace(/;$/,'').split(';').map(text=>text.trim())
  need(commands.length<=32)
  return commands.map(text=>{
    if(/^m/i.test(text)) return {code:'M',groups:parsePath(text)}
    const code=text[0], rest=text.slice(1).trim().replace(/\s*,\s*/g,',').split(/\s+/)
    const kinds=Object.hasOwn(inkGroups,code) && inkGroups[code](rest.length)
    need(kinds)
    return {code,groups:rest.map((group,i)=>{
      const raw=group.split(',')
      need(raw.length===kinds[i].length && raw.every(t=>numeric.test(t)))
      return {kinds:kinds[i],values:raw.map(Number)}
    })}
  })
}
const formatDraw=(commands,map)=>commands.map(({code,groups})=>[...code==='M'?[]:[code],...groups.map(({letter,kinds,values})=>{
  const out=values.map((v,i)=>map(v,kinds[i],code))
  return letter ? [letter,...kinds.length>1?out.flatMap((v,i)=>i%2?[]:[v+','+out[i+1]]):out].join(' ') : out.join(',')
})].join(' ')).join('; ')
const sideOf=(kind,{w,h})=>kind==='s'?Math.min(w,h):'xw'.includes(kind)?w:h
const isPosition=kind=>'xy'.includes(kind)
// The units of a drawing are never guessed from its numbers, because "L 0,0 1,1" is valid in both.
// A macro draws in pixels of these bounds. Each axis has its own scale.
const normalizeDraw=(draw,bounds)=>formatDraw(parseDraw(draw),(v,kind)=>{
  if(kind==='a') return v
  const side=sideOf(kind,bounds)
  need(!isPosition(kind) || v>=0 && v<side)
  return round((isPosition(kind) ? v+.5 : v)/side,ratioScale)
})
// The canonical form of a drawing that is already in ratios.
function cleanDraw(draw,bounds) {
  const text=formatDraw(parseDraw(draw),(v,kind)=>{
    if(kind==='a') {
      need(Math.abs(v)<=720)
      return round(v,100)
    }
    const ratio=round(v,ratioScale)
    need(ratio>=0 && ratio<=1 && (ratio>0 || !'wh'.includes(kind)))
    return ratio
  })
  need(text.length<=maxRatios && denormalizeDraw(text,bounds).length<=maxDraw)
  return text
}
function denormalizeDraw(draw,bounds) {
  let width, box
  return formatDraw(parseDraw(draw),(v,kind,code)=>{
    if(kind==='a') return v
    const side=sideOf(kind,bounds)
    if(isPosition(kind)) return pixelAt(v,side)
    const pixels=Math.round(v*side+slack)
    if(kind==='s') return code==='R' ? Math.min(pixels,box/2) : Math.max(1,pixels) // A corner radius, or a hatch step.
    const size=Math.max(1,pixels)
    if(kind==='w') width=size
    else box=Math.min(width,size)
    return size
  })
}

const stepFields={
  relClick:['rx','ry','anchorText','button','double'],
  relDrag:['rx','ry','toRx','toRy','ms','gapMs','button'],
  key:['keys'],
  type:['param'],
  waitStable:['stableMs','maxMs'],
  wait:['ms'],
  ink:['draw','units','ms','gapMs','button']
}
// A step without one of these would do something else, so it cannot just lose the field.
const binding=['when','repeat','hold','count','enter','optional','control','target','name','mark','visual','visualFallback','intent','region','title']
// A field that is not part of a recipe is left out, but a commit or a secret in it still rejects the recipe.
function scan(value) {
  if(typeof value==='string') need(!value || publicLabel(value))
  else if(value && typeof value==='object') for(const [key,item] of Object.entries(value)) {
    need(Array.isArray(value) || publicLabel(key))
    scan(item)
  }
}
const scanOthers=(object,known)=>scan(Object.fromEntries(Object.entries(object).filter(([k])=>!known.includes(k))))
function cleanStep(s,bounds) {
  need(s && typeof s==='object' && Object.hasOwn(stepFields,s.op) && !binding.some(k=>s[k]))
  scanOthers(s,['op',...stepFields[s.op]])
  const out={op:s.op}
  const ratio=(...keys)=>{
    for(const key of keys) {
      need(typeof s[key]==='number' && s[key]>=0 && s[key]<=1)
      out[key]=round(s[key],ratioScale)
    }
  }
  const optional=(key,valid)=>{
    if(s[key]===undefined) return
    need(valid(s[key]))
    out[key]=s[key]
  }
  const button=()=>optional('button',x=>['left','right','middle'].includes(x))
  const timing=max=>{
    optional('ms',x=>whole(x,1,max))
    optional('gapMs',x=>whole(x,0,200))
  }
  switch(s.op) {
    case 'relClick':
      ratio('rx','ry')
      optional('anchorText',publicLabel)
      button()
      optional('double',x=>typeof x==='boolean')
      break
    case 'relDrag':
      ratio('rx','ry','toRx','toRy')
      need(out.rx!==out.toRx || out.ry!==out.toRy)
      timing(20000)
      button()
      break
    case 'key': out.keys=safeChord(s.keys); break
    case 'type':
      need(safeParam(s.param))
      out.param=s.param
      break
    case 'waitStable':
      optional('stableMs',x=>whole(x,40,1000))
      optional('maxMs',x=>whole(x,100,15000))
      need((out.stableMs??140)<(out.maxMs??2500))
      break
    case 'wait':
      need(typeof s.ms==='number')
      out.ms=Math.min(5000,Math.max(0,Math.round(s.ms)))
      break
    case 'ink':
      need([undefined,'px','norm'].includes(s.units))
      out.draw=cleanDraw(s.units==='norm' ? s.draw : normalizeDraw(s.draw,bounds),bounds)
      out.units='norm'
      timing(5000)
      button()
  }
  return out
}
function cleanAspect(x,bounds) {
  const [w,h]=x===undefined ? [bounds.w,bounds.h] : typeof x==='string' && /^\d{1,5}:\d{1,5}$/.test(x) ? x.split(':').map(Number) : [x,1]
  need(typeof w==='number' && w>0 && h>0)
  const aspect=aspectOf({w,h})
  need(aspect>=.1 && aspect<=10)
  return aspect
}

/** Return a clean copy with only the recipe fields, or null if anything in the recipe is unsafe.
 * aspectBucket is a number (w/h) or "W:H". An ink drawing is in pixels of minBounds, unless it
 * has units:'norm', as every drawing in the result does. */
export function sanitizeVisualRecipe(recipe) {
  try {
    const r=JSON.parse(JSON.stringify(recipe)) // Plain data. A getter cannot change its answer after the check.
    need(r && typeof r==='object' && Array.isArray(r.steps) && r.steps.length && r.steps.length<=maxSteps && validBounds(r.minBounds))
    scanOthers(r,['name','app','aspectBucket','steps'])
    const app=appName(r.app), {w,h}=r.minBounds
    need(safeName(r.name) && safeApp(app))
    const aspectBucket=cleanAspect(r.aspectBucket,{w,h})
    const steps=r.steps.map(s=>cleanStep(s,{w,h}))
    const params=[...new Set(steps.flatMap(s=>s.op==='type'?[s.param]:[]))]
    need(r.params===undefined || Array.isArray(r.params) && r.params.every(safeParam) && params.every(p=>r.params.includes(p)))
    return {name:r.name,app,aspectBucket,minBounds:{w,h},steps,...(params.length && {params})}
  } catch { return null }
}

// A run can also be recorded with the frame clicks and drags that the macro executed.
function relativeStep(s,bounds) {
  need(s?.op!=='ink' || s.units===undefined || s.units==='px') // A run is always in pixels.
  if(!['click','drag'].includes(s?.op) || s.x===undefined) return s
  const {op,x,y,dx,dy,...rest}=s, {rx,ry}=normalizePoint(x,y,bounds)
  if(op==='click') return {...rest,op:'relClick',rx,ry}
  const to=normalizePoint(x+(dx??0),y+(dy??0),bounds)
  return {...rest,op:'relDrag',rx,ry,toRx:to.rx,toRy:to.ry}
}

// The checks of the workflow JIT store. Verify from the volume root down, and
// never let even mkdir traverse a junction.
const statAt=path=>lstatSync(path,{throwIfNoEntry:false})
const redirected=(path,info)=>info.isSymbolicLink() || relative(path,realpathSync(path))!==''
function storeFile(path,create=false) {
  const parents=[]
  for(let dir=dirname(path);;dir=dirname(dir)) {
    parents.push(dir)
    if(dirname(dir)===dir) break
  }
  for(const dir of parents.reverse()) {
    let info=statAt(dir)
    if(!info) {
      if(!create) return
      mkdirSync(dir,{mode:0o700})
      info=lstatSync(dir)
    }
    if(!info.isDirectory() || redirected(dir,info)) throw Error('Invalid visual recipe directory')
  }
  const info=statAt(path)
  if(info && (!info.isFile() || info.nlink!==1 || redirected(path,info))) throw Error('Invalid visual recipe store')
  return info
}
const sameFile=(a,b)=>b?.isFile() && b.nlink===1 && a.dev===b.dev && a.ino===b.ino
const pause=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms)
// On Windows, a scanner or a reader can hold a file for a moment.
const busy=e=>['EPERM','EACCES','EBUSY'].includes(e.code)
function patiently(action) {
  for(let tries=0;;tries++) {
    try { return action() }
    catch(e) { if(!busy(e) || tries===8) throw e }
    pause(2+tries*4)
  }
}
// One writer at a time, in all processes. A change takes milliseconds, so an old lock is left
// from a crash. If a process loses its lock because it slept, held() stops it before it writes.
const lockStale=2000, lockWait=2500
function lockStore(path) {
  storeFile(path,true)
  const lock=path+'.lock', token=randomUUID(), deadline=performance.now()+lockWait
  const held=()=>{ try { return readFileSync(lock,'utf8')===token } catch { return false } }
  for(let tries=0,blocked=0;;tries++) {
    const old=statAt(lock)
    // Not a file of this store, so it is not ours to remove.
    if(old && (!old.isFile() || old.nlink>1)) throw Error('Invalid visual recipe lock')
    try {
      if(old && Math.abs(Date.now()-old.mtimeMs)>lockStale) unlinkSync(lock)
      const fd=openSync(lock,'wx',0o600)
      try { writeFileSync(fd,token) }
      catch(e) {
        unlinkSync(lock)
        throw e
      } finally { closeSync(fd) }
      return {held,release() { try { if(held()) patiently(()=>unlinkSync(lock)) } catch {} }}
    } catch(e) {
      const wait=['EEXIST','ENOENT'].includes(e.code) || busy(e) && ++blocked<=20
      if(!wait || performance.now()>=deadline) throw e
    }
    pause(1+Math.random()*Math.min(40,4+tries*2))
  }
}
function replaceStore(path,data,held) {
  storeFile(path,true)
  const temp=path+'.'+randomUUID()+'.tmp'
  // Start cleanup only after exclusive creation. A collision isn't our file.
  const fd=openSync(temp,'wx',0o600)
  let created
  try {
    try {
      created=fstatSync(fd)
      writeFileSync(fd,data)
    } finally { closeSync(fd) }
    storeFile(path)
    if(!sameFile(created,statAt(temp))) throw Error('Visual recipe temporary file changed')
    patiently(()=>{
      if(!held()) throw Error('Visual recipe lock lost')
      renameSync(temp,path)
    })
  } catch(error) {
    try { if(!created || sameFile(created,storeFile(temp))) unlinkSync(temp) } catch {}
    throw error
  }
}
// A stored recipe must be exactly what sanitizeVisualRecipe returns for it.
function validRecipe(row) {
  if(!row || typeof row!=='object') return false
  const {runs,...recipe}=row
  return whole(runs,promoteAfter,Number.MAX_SAFE_INTEGER) && JSON.stringify(sanitizeVisualRecipe(recipe))===JSON.stringify(recipe)
}
const validPending=row=>only(row,'name','app','aspectBucket','minBounds','digest') && safeName(row.name) &&
  safeApp(row.app) && appName(row.app)===row.app && typeof row.aspectBucket==='number' && row.aspectBucket>=.1 && row.aspectBucket<=10 &&
  only(row.minBounds,'w','h') && validBounds(row.minBounds) && typeof row.digest==='string' && /^[0-9a-f]{64}$/.test(row.digest)
// One bad row means that something else wrote the file, so none of it is used. The
// digest finds damage and careless edits. It is not a signature. A writer may replace a damaged
// file, but not one that it could not read, so strict throws for an error of the file system.
function readStore(path,maxBytes,strict=false) {
  const empty={recipes:[],pending:[]}
  try {
    const info=storeFile(path)
    if(!info || info.size>maxBytes) return empty
    const fd=openSync(path,'r')
    let data
    try {
      const opened=fstatSync(fd)
      if(!sameFile(info,opened)) throw Object.assign(Error('Visual recipe store changed'),{code:'ESTALE'})
      if(opened.size>maxBytes) return empty
      data=JSON.parse(readFileSync(fd,'utf8'))
    } finally { closeSync(fd) }
    if(!only(data,'version','digest','recipes','pending') || data.version!==VISUAL_JIT_VERSION) return empty
    const {recipes,pending}=data
    return Array.isArray(recipes) && Array.isArray(pending) && data.digest===digest({recipes,pending}) &&
      recipes.every(validRecipe) && pending.every(validPending) ? {recipes,pending} : empty
  } catch(e) {
    if(strict && e.code) throw e
    return empty
  }
}

// What get returns. It cannot change, so compile can trust it without another read.
const snapshots=new WeakSet()
function freeze(value) {
  if(value && typeof value==='object') Object.values(Object.freeze(value)).forEach(freeze)
  return value
}
function snapshotOf({runs,...recipe}) {
  const {steps}=recipe, out=freeze({...structuredClone(recipe),anchors:steps.map(s=>s.anchorText??null),
    version:VISUAL_JIT_VERSION,digest:digest(recipe)})
  snapshots.add(out)
  return out
}
// The recipe that was learned at the closest aspect ratio.
const closest=(rows,name,app,aspect,limit)=>rows
  .filter(row=>row.name===name && row.app===app && gap(row.aspectBucket,aspect)<=limit)
  .sort((a,b)=>gap(a.aspectBucket,aspect)-gap(b.aspectBucket,aspect))[0]
// A run with one of these did not do all of its steps in full view.
const disqualified=['partial','clipped','private','disqualified']

/** Without a file, the store lives in this process only. With a file, nothing stays in memory: every
 * read is one read of the file, and every change happens under its lock. No method throws for a bad
 * file. An unusable one is a cold miss on read. A change that cannot be saved did not happen. */
export function createVisualJitStore({file,maxEntries=128,maxBytes=1048576}={}) {
  need(whole(maxEntries,1,Number.MAX_SAFE_INTEGER) && whole(maxBytes,1,Number.MAX_SAFE_INTEGER),'Invalid visual recipe limits')
  const path=file ? resolve(file) : undefined
  let memory={recipes:[],pending:[]}
  const read=()=>path ? readStore(path,maxBytes) : memory
  function trim({recipes,pending}) {
    recipes=recipes.slice(-maxEntries)
    pending=pending.slice(-maxEntries)
    if(!path) return {recipes,pending}
    let bytes=160 // Room for the version and the digest.
    // Keep the newest rows. One oversized row must not push out the others.
    const fit=rows=>rows.toReversed().filter(row=>{
      const size=Buffer.byteLength(JSON.stringify(row))+1
      if(bytes+size>maxBytes) return false
      bytes+=size
      return true
    }).reverse()
    return {recipes:fit(recipes),pending:fit(pending)}
  }
  // Return the state after the change, or undefined if it could not be saved. A change that
  // returns the state it was given writes nothing.
  function mutate(change,create=false) {
    if(!path) return memory=trim(change(memory))
    let lock
    try {
      if(!create && !storeFile(path)) return change({recipes:[],pending:[]}) // Nothing to remove.
      lock=lockStore(path)
      const state=readStore(path,maxBytes,true), next=change(state)
      if(next===state) return state
      const body=trim(next)
      replaceStore(path,JSON.stringify({version:VISUAL_JIT_VERSION,digest:digest(body),...body}),lock.held)
      return body
    } catch { return undefined }
    finally { lock?.release() }
  }

  /** Call this when a macro failed, was partial or met something private, so that the next good run
   * is the first one again. A promoted recipe stays. True means that no pending run is left. */
  function recordFailure(name,where) {
    const app=appName(where?.app) // Without a known app, forget the name for every app.
    return !!mutate(state=>{
      const pending=state.pending.filter(row=>row.name!==name || app && row.app!==app)
      return pending.length<state.pending.length ? {...state,pending} : state
    })
  }

  // record(run) or record(name,run). count is the number of identical verified runs in a row, or 0
  // if the run was refused. A refused run also ends the row. promoted means that get finds it now.
  // Another verified run with other steps starts again, because the layout may have changed.
  // A first run leaves only a digest of its steps in the file.
  function record(key,given) {
    const run=(typeof key==='string' ? {...given,name:key} : key)??{}, {name,app,bounds,steps}=run
    let recipe
    try {
      need(run.verified===true && !disqualified.some(k=>run[k]) && validBounds(bounds) && Array.isArray(steps) && steps.length<=maxSteps)
      recipe=sanitizeVisualRecipe({name,app,aspectBucket:aspectOf(bounds),minBounds:{w:bounds.w,h:bounds.h},
        steps:steps.map(s=>relativeStep(s,bounds))})
    } catch {}
    if(!recipe) {
      recordFailure(name,{app})
      return {promoted:false,saved:false,count:0}
    }
    const {aspectBucket}=recipe, hash=digest(recipe.steps)
    let count=1, row
    const after=mutate(({recipes,pending})=>{
      const known=closest(recipes,name,recipe.app,aspectBucket,sameGap), first=closest(pending,name,recipe.app,aspectBucket,sameGap)
      const prior=known && digest(known.steps)===hash ? known : first?.digest===hash ? {...first,runs:1} : undefined
      count=(prior?.runs??0)+1
      if(prior) {
        // The steps worked at both sizes, so the smaller one is the limit.
        recipe.minBounds={w:Math.min(bounds.w,prior.minBounds.w),h:Math.min(bounds.h,prior.minBounds.h)}
        recipe.aspectBucket=prior.aspectBucket
      }
      recipes=recipes.filter(r=>r!==known)
      pending=pending.filter(r=>r!==first)
      row={...recipe,runs:count}
      if(count>=promoteAfter) recipes.push(row)
      else pending.push({name,app:recipe.app,aspectBucket:recipe.aspectBucket,minBounds:recipe.minBounds,digest:hash})
      return {recipes,pending}
    },true)
    const promoted=!!after?.recipes.includes(row)
    return {promoted,saved:!!path && promoted,count}
  }

  const fits=(recipe,bounds)=>covers(bounds,recipe.minBounds) && gap(recipe.aspectBucket,aspectOf(bounds))<=replayGap
  /** A frozen copy of the recipe that fits, or null. It also has anchors, with the anchorText or null
   * of each step, and the version and digest of the recipe. Give it to compile to use this very recipe. */
  function get(name,{app,bounds}={}) {
    if(!validBounds(bounds)) return null
    const row=closest(read().recipes.filter(recipe=>fits(recipe,bounds)),name,appName(app),aspectOf(bounds),replayGap)
    return row ? snapshotOf(row) : null
  }

  // Takes a name or a snapshot from get, which needs no other read. Returns macro steps, or null if
  // no recipe fits. Throws for a bad frame or parameter. The error never contains the value.
  function compile(source,{app,bounds,frame,params={}}={}) {
    const given=!!source && typeof source==='object'
    need(!given || snapshots.has(source),'Expected a name or a snapshot from get')
    const recipe=given ? source : get(source,{app,bounds})
    if(!recipe || given && !(validBounds(bounds) && fits(recipe,bounds) && (app===undefined || appName(app)===recipe.app))) return null
    const bind=()=>{
      need(whole(frame,1,2147483647),'A visual recipe needs a current frame')
      return {frame}
    }
    const value=param=>{
      need(params && Object.hasOwn(params,param),'Missing parameter '+param)
      const text=params[param]
      need(typeof text==='string' && text.length>0 && text.length<=65536 &&
        !/[\x00-\x1f\x7f-\x9f\u2028\u2029\ud800-\udfff]|\$\{/u.test(text),'Invalid parameter '+param)
      need(!isCommitText(text),'A visual recipe cannot type a commit in '+param)
      return text
    }
    return recipe.steps.map(({op,rx,ry,toRx,toRy,anchorText,units,...rest})=>{
      switch(op) {
        case 'relClick': return {op:'click',...bind(),...denormalizePoint(rx,ry,bounds),...rest}
        case 'relDrag': {
          const from=denormalizePoint(rx,ry,bounds), to=denormalizePoint(toRx,toRy,bounds)
          need(from.x!==to.x || from.y!==to.y,'The drag is shorter than a pixel at this size')
          return {op:'drag',...bind(),...from,dx:to.x-from.x,dy:to.y-from.y,...rest}
        }
        case 'ink': return {op,...bind(),...rest,draw:denormalizeDraw(rest.draw,bounds)}
        case 'type': return {op,text:value(rest.param)}
        case 'wait': return {op,ms:Math.max(1,rest.ms)} // The macro waits at least 1 ms.
        default: return {op,...rest}
      }
    })
  }

  function list({app}={}) {
    return read().recipes.filter(row=>app===undefined || row.app===appName(app)).map(({name,app,aspectBucket,minBounds,steps,params=[],runs})=>
      ({name,app,aspectBucket,minBounds:{...minBounds},steps:steps.length,params:[...params],runs}))
  }
  // Remove a recipe for every app and size. True means that it is gone, from the file too.
  function remove(name) {
    let found=false
    const after=mutate(state=>{
      const [recipes,pending]=[state.recipes,state.pending].map(rows=>rows.filter(row=>row.name!==name))
      found=recipes.length+pending.length<state.recipes.length+state.pending.length
      return found ? {recipes,pending} : state
    })
    return found && !!after
  }
  const clear=()=>!!mutate(()=>({recipes:[],pending:[]}))
  return {record,recordFailure,invalidatePending:recordFailure,get,compile,list,remove,clear}
}
