// Local task mode. One request runs a short loop on one foreground window:
// scan named controls, let a local text model choose ONE action, check it here,
// perform it by control ID, wait for the UI to settle, repeat. The model never
// sees pixels, never acts outside this window and never chooses a risky commit
// (send, delete, pay, close...) or Enter unless the caller allowed that name.
import {setTimeout as pause} from 'node:timers/promises'
import {verifyAction,requiresFreshTarget} from './verify-action.mjs'
import {createRecovery} from './task-recovery.mjs'

// Byte-identical to the benchmarked prompt (overnight/llm/task/alias2.txt: the
// decode-lane alias.txt plus two rules; 66/68 vs 65/68 on the shared bench).
export const taskSystem='You operate one Windows app through Slop. Given the goal and controls, then updates, return exactly ONE next command:\nclick ID\nfill ID text\nkey keys\ndone\nask question\n\nIDs are uppercase letter codes. Copy only enabled IDs from the controls. Match names exactly. Never guess. Ask when the requested control is missing instead of choosing a similar option. Fill only Edit controls, directly, with unquoted literal text. Example: to type \"meet at noon\" in Edit ZZ, reply fill ZZ meet at noon\nFor lookup, fill just the identifier before submitting the search. To send a message, select the intended conversation first, fill the matching Edit, then press Return using key enter. Follow exact button requests. Reply done as soon as the requested result is visible.\nClick a CheckBox only to change it: leave it alone if it already has the requested On or Off state. Reply done only after every part of the goal is finished.'

export const taskSchema={
  type:'object',additionalProperties:false,required:['window','goal'],
  description:'Local loop on one foreground window. Preserve exact values in an ordinary goal. Check returned controls. On review, inspect the same window yourself before continuing. Never replay an uncertain write. A pending action needs exact authorization.',
  properties:{
    window:{type:'integer',minimum:1,maximum:2147483647},
    reviewImage:{type:'boolean',description:'On review, attach a fresh client screenshot for the current operator only when the task follows a guarded look of the same window. Never retries input.'},
    goal:{type:'string',minLength:1,maxLength:1000},
    allow:{type:'array',maxItems:16,items:{type:'string',minLength:1,maxLength:180},
      description:'Exact control names (or "enter") the local model may use even though they look like a commit: Send, Delete, Submit, Pay, Close... Omit for none.'},
    steps:{type:'integer',minimum:1,maximum:16,description:'Maximum model turns, default 8.'},
    ms:{type:'integer',minimum:1000,maximum:20000,description:'Total budget, default 15000.'}
  }
}

const risky=/\b(send|submit|delete|remove|erase|discard|clear|pay|payment|purchase|buy|checkout|check out|place order|order now|confirm|publish|post|share|sign out|sign off|log ?out|uninstall|install|reset|restore|transfer|close|quit|exit|empty|format|archive|block|report|unsubscribe|accept|agree|approve|reject|deny|overwrite|replace|upload|download|forward|reply|print|call|leave|kick|ban|unfriend|merge|deploy|run)\b/i
const actionKinds=new Set(['Button','SplitButton','MenuItem','Hyperlink'])
const keySet=['enter','tab','shift+tab','escape','space','up','down','left','right','home','end','pageup','pagedown']
const keyAlias={esc:'escape',return:'enter',arrowup:'up',arrowdown:'down',arrowleft:'left',arrowright:'right',pgup:'pageup',pgdn:'pagedown'}
const kinds=new Set(['Button','Edit','ComboBox','CheckBox','RadioButton','ListItem','TabItem','MenuItem','Hyperlink',
  'TreeItem','DataItem','SplitButton','Text','Spinner','Slider'])
const chrome=/^(Minimize|Maximize|Restore|Close)(\s|$)|^System( Menu Bar)?$/

export function code(n) {
  let s=''
  do {s=String.fromCharCode(65+n%26)+s;n=Math.floor(n/26)} while(n)
  return s.padStart(2,'A')
}
const clean=s=>s.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029"]/gu,c=>c==='"'?"'":' ').replace(/\s+/g,' ').trim()
const shortName=s=>{const c=clean(s);return c.length>96?c.slice(0,96).replace(/[\ud800-\udbff]$/,'')+'…':c}
const one=s=>typeof s==='string' && s.trim()===s && s.length>0 && !/[\x00-\x1f\x7f]/.test(s)

export function compileTask(spec) {
  const keys=spec && typeof spec==='object' && !Array.isArray(spec) ? Object.keys(spec) : null
  if(!keys || keys.some(k=>!Object.hasOwn(taskSchema.properties,k))) throw Error('Use task with window, goal and optional allow, steps and ms.')
  if(!Number.isInteger(spec.window) || spec.window<1) throw Error('Use the window ID of the foreground app.')
  if(spec.reviewImage!==undefined && typeof spec.reviewImage!=='boolean')throw Error('Use a boolean reviewImage.')
  if(!one(spec.goal) || spec.goal.length>1000) throw Error('Use a one-line goal of 1–1000 characters.')
  const allow=spec.allow??[]
  if(!Array.isArray(allow) || allow.length>16 || !allow.every(a=>one(a) && a.length<=180))
    throw Error('Use allow with up to 16 exact control names or "enter".')
  const steps=spec.steps??8, ms=spec.ms??15000
  if(!Number.isInteger(steps) || steps<1 || steps>16) throw Error('Use 1–16 steps.')
  if(!Number.isInteger(ms) || ms<1000 || ms>20000) throw Error('Use a 1000–20000 ms budget.')
  return {window:spec.window,goal:spec.goal,allow:new Set(allow.map(a=>a.toLowerCase())),steps,ms,
    ...(spec.reviewImage && {reviewImage:true})}
}

// Stable letter IDs per type+name+occurrence for the whole task, so the model's
// history stays valid and the server can reuse the cached prompt prefix.
// A web browser's own frame (tabs, toolbar, address bar, hover cards) is not
// the app the goal is about: typing or Enter there navigates away or sends a
// web search. When the window shows a browser address bar outside every
// Document, task mode sees only the page below it. Word, Electron apps and
// other windows without such an address bar keep every control.
const addressBar=/^(address and search bar|search or enter (an )?address|search with .{1,40} or enter address)$/i
const wrappers=new Set(['DataItem','ListItem','TreeItem']), inner=new Set(['Button','Hyperlink','CheckBox','RadioButton','SplitButton'])
const box=c=>{const b=c?.bounds;return b && [b.x,b.y,b.w,b.h].every(Number.isFinite) && b.w>0 && b.h>0 ? b : undefined}
const within=(c,b)=>Number.isInteger(c.x) && Number.isInteger(c.y) && c.x>=b.x && c.x<b.x+b.w && c.y>=b.y && c.y<b.y+b.h

// UI Automation traverses breadth-first. In a grid this can put every button
// after every cell, so adjacency in the result list says nothing about a row.
// Infer a display hint only for one aligned column of repeated actions with
// one distinct, non-overlapping leading cell per button. Never use the hint
// as a native control name, a click coordinate or an allow-list entry.
function labelRows(rows) {
  const columns=new Map()
  for(const r of rows) if(actionKinds.has(r.type)) {
    const key=r.type+'\0'+r.name
    if(!columns.has(key)) columns.set(key,[])
    columns.get(key).push(r)
  }
  for(const buttons of columns.values()) {
    if(buttons.length<2 || buttons.some(b=>!b.box || !within(b,b.box) || b.cut)) continue
    if(buttons.some(b=>Math.abs(b.x-buttons[0].x)>Math.max(3,b.box.w/4))) continue
    const cells=buttons.map(b=>{
      const aligned=rows.filter(r=>r.type==='DataItem' && r.box && r.box.x+r.box.w<=b.box.x+1 &&
        b.y>=r.box.y && b.y<r.box.y+r.box.h).sort((a,z)=>a.box.x-z.box.x)
      const first=aligned[0]
      if(!first || first.cut || first.name.length>48 || first.name===b.name ||
         (aligned[1] && first.box.x+first.box.w>aligned[1].box.x+1) ||
         buttons.some(o=>o!==b && o.y>=first.box.y && o.y<first.box.y+first.box.h)) return
      return first
    })
    if(cells.some(c=>!c || Math.abs(c.box.x-cells[0].box.x)>3) ||
       new Set(cells.map(c=>c.name.toLowerCase())).size!==cells.length) continue
    for(const [i,b] of buttons.entries()) {
      b.context=cells[i].name
      // If the table sorts, keep the letter ID on the record rather than
      // reusing it for a different record that moved into its old slot.
      b.key=b.type+'\0'+b.name+'\0row\0'+b.context
    }
  }
}
export function webPage(controls) {
  const docs=controls.filter(c=>c?.type==='Document' && box(c)).map(box)
  const bar=controls.find(c=>c?.type==='Edit' && typeof c.name==='string' && addressBar.test(c.name.trim()) &&
    Number.isInteger(c.y) && !docs.some(b=>within(c,b)))
  if(!bar) return
  let page
  for(const b of docs) if(b.y>bar.y && (!page || b.w*b.h>page.w*page.h)) page=b
  if(page) return page
  // Chromium builds the page tree lazily: until it exists, hide the frame
  // down to the bottom of the address bar and report the page as missing.
  const top=box(bar)?bar.bounds.y+bar.bounds.h:bar.y+1
  return {x:-1e9,y:top,w:2e9,h:2e9,missing:true}
}

export function createView() {
  const ids=new Map()
  let next=3
  return function view(r,typed) {
    const seen=new Map(),rows=[],page=webPage(r.controls)
    for(const c of r.controls) {
      if(!c || typeof c.name!=='string' || !kinds.has(c.type) || typeof c.control!=='number') continue
      if(page && !within(c,page)) continue
      const name=shortName(c.name)
      if(!name || chrome.test(name)) continue
      const base=c.type+'\0'+name, n=(seen.get(base)??0)+1
      seen.set(base,n)
      const key=base+'\0'+n
      const editable=c.type==='Edit' || c.type==='ComboBox'
      const value=editable && typeof c.value==='string' ? c.value : typed.get(key)
      rows.push({key,control:c.control,type:c.type,name,enabled:c.enabled!==false,focused:c.focused===true,box:box(c),
        ...(c.truncated || c.name.length>96 ? {cut:true}:{}),
        ...(Number.isInteger(c.x) && Number.isInteger(c.y) && {x:c.x,y:c.y}),
        ...(typeof c.toggle==='string' && {toggle:c.toggle}),...(typeof c.selected==='boolean' && {selected:c.selected}),
        ...(value!==undefined && {value}),...(editable && {observed:typeof c.value==='string',fillable:c.enabled!==false && c.readOnly!==true,
          long:c.multiline===true || c.valueCut===true})})
    }
    // Drop a Text label when an actionable control has the same name, and a
    // table cell or list row that only wraps a same-named button or link: a
    // click on the cell's center can miss the button inside it.
    const named=new Set(rows.filter(r=>r.type!=='Text').map(r=>r.name.toLowerCase()))
    const wraps=r=>wrappers.has(r.type) && r.box && rows.some(o=>o!==r && inner.has(o.type) && o.name===r.name && within(o,r.box))
    const filtered=rows.filter(r=>(r.type!=='Text' || !named.has(r.name.toLowerCase())) && !wraps(r))
    const kept=filtered.slice(0,100)
    if(filtered.length===kept.length && !r.partial) labelRows(kept)
    for(const r of rows) delete r.box
    for(const r of kept) {
      if(!ids.has(r.key)) ids.set(r.key,code(next++))
      r.id=ids.get(r.key)
    }
    return {title:r.title,rows:kept,byId:new Map(kept.map(r=>[r.id,r])),...(page?.missing && {pageMissing:true}),
      ...(filtered.length>kept.length && {limited:true})}
  }
}
const shown=v=>{const c=clean(v);return c.length>60?c.slice(0,60)+'…':c}
export const line=r=>`${r.id} ${r.type} "${r.name}${r.context?' '+r.context:''}"${r.enabled?'':' disabled'}`+
  `${r.value!==undefined?' value "'+shown(r.value)+'"':''}${r.toggle?' '+r.toggle:''}${r.focused?' focused':''}${r.selected?' selected':''}`
export const render=v=>`Window "${clean(v.title??'')}"\nControls:\n${v.rows.map(line).join('\n')}`
const state=r=>line(r)
const signature=v=>(v.title??'')+'\n'+v.rows.map(state).join('\n')

export function delta(before,after) {
  const old=new Map(before.rows.map(r=>[r.key,r])), now=new Map(after.rows.map(r=>[r.key,r]))
  const changed=[],added=[],removed=[]
  for(const r of after.rows) {
    const o=old.get(r.key)
    if(!o) added.push(r)
    else if(state(o)!==state(r)) changed.push(r)
  }
  for(const r of before.rows) if(!now.has(r.key)) removed.push(r.id)
  const title=before.title!==after.title
  // A new screen (a wizard step, another page): list every control, so one
  // that kept its ID, such as Next, is not mistaken for gone.
  if(changed.length+added.length>24 || removed.length>=2 && added.length>=2 && removed.length+added.length>=after.rows.length/2)
    return 'Result: ok. '+render(after)
  const parts=[]
  if(title) parts.push(`Window title "${clean(after.title??'')}".`)
  if(changed.length) parts.push('Changes: '+changed.map(line).join('; ')+'.')
  if(added.length) parts.push('New: '+added.map(line).join('; ')+'.')
  if(removed.length) parts.push('Removed: '+removed.join(', ')+'.')
  if(after.complete!==false && !after.limited && canAdvance(after) && after.rows.filter(r=>r.fillable).length===1 &&
     changed.some(r=>r.type==='Edit' && r.observed && r.value && r.value!==old.get(r.key).value && !lookup.test(r.name)))
    parts.push('This field is complete. Keep its value. Continue to the next step for remaining fields.')
  return 'Result: ok. '+(parts.length?parts.join(' '):'No visible change.')
}

// Narrow decoding to what can run now: enabled IDs, enabled Edits, known keys.
export function grammar(v,blocked=new Set()) {
  const enabled=v.rows.filter(r=>r.enabled && r.type!=='Text')
  const edits=enabled.filter(r=>r.fillable && !r.long && !blocked.has(r.key))
  const options=['"key " keys','"done"','"ask " text'],rules=['text ::= [^\\t\\r\\n ] [^\\r\\n]*',
    'keys ::= '+keySet.map(k=>JSON.stringify(k)).join(' | ')]
  if(enabled.length) {options.push('"click " id');rules.push('id ::= '+enabled.map(r=>JSON.stringify(r.id)).join(' | '))}
  if(edits.length) {options.push('"fill " edit " " text');rules.push('edit ::= '+edits.map(r=>JSON.stringify(r.id)).join(' | '))}
  return 'root ::= '+options.join(' | ')+'\n'+rules.join('\n')+'\n'
}

export function parseReply(text,v) {
  const t=String(text??'').trim()
  let m
  if(t==='done') return {op:'done'}
  if((m=/^ask (\S.{0,400})$/.exec(t))) return {op:'ask',question:m[1]}
  if((m=/^key (\S+)$/.exec(t))) {
    const k=keyAlias[m[1].toLowerCase()]??m[1].toLowerCase()
    if(!keySet.includes(k)) throw Error('The local model chose an unsupported key: '+m[1])
    return {op:'key',keys:k}
  }
  if((m=/^(click|fill) ([A-Z]{2,6})(?: (\S[^\r\n]{0,999}))?$/.exec(t))) {
    const row=v.byId.get(m[2])
    if(!row || !row.enabled || row.type==='Text') throw Error('The local model chose a missing or disabled control.')
    if(m[1]==='click' && m[3]===undefined) return {op:'click',row}
    if(m[1]==='fill' && m[3]!==undefined && row.fillable) return {op:'fill',row,text:m[3]}
  }
  throw Error('The local model returned an invalid action.')
}
// Every value the local model types must appear in the caller's goal. This
// stops invented text ("[blank]", guessed emails) without a cloud round trip.
const plain=s=>s.normalize('NFKC').toLowerCase().replace(/[\u2018\u2019]/g,"'").replace(/[\u201c\u201d]/g,'"').replace(/\s+/g,' ').trim()
export const fromGoal=(text,goal)=>plain(text).length>0 && plain(goal).includes(plain(text))
// The goal's own spelling wins: "nadia omar" becomes "Nadia Omar" when the goal
// says so. Undefined when the text is not in the goal at all.
export function goalText(text,goal) {
  const t=text.trim().replace(/\s+/g,' ')
  if(!t) return
  if(goal.replace(/\s+/g,' ').includes(t)) return t
  const pattern=t.split(' ').map(w=>w.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('\\s+')
  const m=new RegExp(pattern,'iu').exec(goal)
  if(m) return m[0].replace(/\s+/g,' ')
  return fromGoal(t,goal) ? t : undefined
}
export const isRisky=row=>actionKinds.has(row.type) && risky.test(row.name)
// Enter in a search or filter box only runs the lookup. Elsewhere it may send.
// An address or URL field navigates or submits a form, even a browser's
// "Address and search bar", so Enter there always needs allow.
const lookup=/\b(search|find|filter|query|look ?up|go to|jump to)\b/i, navigates=/\b(address|url|uri)\b/i
export const enterSafe=row=>!!row && (row.type==='Edit' || row.type==='ComboBox') && lookup.test(row.name) && !navigates.test(row.name)
// Only explicit record references are evidence. A number in a price, an edit,
// a search result or a piece of status prose is not the current record.
const refPattern=/\b(order|invoice|ticket|case|issue|record|request|shipment|booking|account|customer|project|job|task|reservation|transaction|claim|return|document)\b\s*(?:with\s+)?(?:(?:id|number|no)\b\.?\s*)?[:-]?\s*["'“]?#?\s*([a-z0-9]+(?:[./_-][a-z0-9]+)*)\b/gi
function recordRefs(text) {
  const refs=[]
  for(const m of text.matchAll(refPattern)) if(/\d/.test(m[2]))
    refs.push({kind:m[1].toLowerCase(),id:m[2].toLowerCase(),at:m.index,end:m.index+m[0].length})
  // A bare "#123" can also be a color or a channel. Only interpret this
  // shorthand next to a record operation, and still require a named detail.
  if(!refs.length && /\b(mark|resolve|ship|cancel|approve|refund|dispatch|reopen)\b/i.test(text))
    for(const m of text.matchAll(/#(\d+)\b/g)) refs.push({kind:'',id:m[1],at:m.index,end:m.index+m[0].length})
  return refs
}
const recordChange=/\b(mark|ship|dispatch|update|approve|reject|cancel|resolve|complete|archive|assign|unassign|fulfill?|reopen|refund|merge|set status|change status|save|apply|delete|submit|send|pay)\b/i
const statusButton=/^(?:set|change)\b.*\bstatus\b|^(?:shipped|resolved|completed|paid|closed|approved|cancelled|canceled)$/i
// For an explicit "mark ... as ..." request, a different status on the
// correct record is still a wrong action. Compare literal status words.
function markStatus(name) {
  const m=/\bmark(?:ed)?\b.*?\bas\s+["'“]?([\w-]+)/i.exec(name)
  return m?.[1].toLowerCase()
}
const openRecord=/^(view|open|details|show|inspect|edit)(?:\s|$)/i
const advance=/^(?:next|continue|proceed)(?:\s+step)?(?:\s*[>›→])?$/i
const canAdvance=v=>v.rows.some(r=>r.enabled && actionKinds.has(r.type) && advance.test(r.name))
// Detect explicit conflicts even for an unfamiliar record type. Require the same
// noun in the request and a standalone detail heading. Never use this to grant
// permission for a write. An exact return link is the only possible recovery.
const genericRef=/\b([a-z][a-z-]*)\s+(?:with\s+)?(?:(?:id|number|no)\b\.?\s*)?[:#]?\s*#?([a-z0-9]+(?:[./_-][a-z0-9]+)*)\b/gi
const returnLink=/^(?:go back|back|(?:back|return) to (?:the )?(?:overview|list|results|[a-z]+s)|browse all|show listing)$/i
const detailHeading=new RegExp('^'+genericRef.source+'[.:]?$','i')
function conflict(goal,v) {
  if(!/\d/.test(goal)) return
  const wanted=new Map()
  // A lookahead also catches "the widget with ID 412" after a filler word.
  for(const m of goal.matchAll(new RegExp('(?='+genericRef.source+')','gi'))) {
    if(!/\d/.test(m[2]) || /^(?:id|no|number|with|at|to|by|on|for|the|and|in|as|is)$/i.test(m[1])) continue
    const kind=m[1].toLowerCase()
    if(!wanted.has(kind)) wanted.set(kind,new Set())
    wanted.get(kind).add(m[2].toLowerCase())
  }
  if(!wanted.size) return
  for(const heading of v.rows.filter(r=>r.type==='Text' && !r.cut)) {
    const m=detailHeading.exec(heading.name)
    const ids=m && wanted.get(m[1].toLowerCase())
    if(!ids || ids.size===1 && ids.has(m[2].toLowerCase()) || !/\d/.test(m[2])) continue
    // "Volume 70" is a setting. Require an ID marker or a known record type.
    if(!recordRefs(heading.name).length && !/(?:#|\b(?:id|no|number)\b)/i.test(heading.name)) continue
    const back=v.rows.filter(r=>r.enabled && !r.cut && actionKinds.has(r.type) && returnLink.test(r.name) && !isRisky(r))
    const cleanView=v.complete && !v.limited && !v.rows.some(r=>r.fillable) && ids.size===1
    return {heading:heading.name,back:cleanView && back.length===1?back[0]:undefined}
  }
}
function boundRecord(v,row,ref,changing) {
  if(!v.complete || v.limited || row?.cut || !row) return false
  const matches=r=>(!ref.kind || r.kind===ref.kind) && r.id===ref.id
  const named=recordRefs(row.name)
  if(named.length && (named.length!==1 || !matches(named[0]))) return false
  if(row.context) {
    // The clickable control is still resolved by its native ID. Only use
    // geometry to select a row for navigation, never to authorize a commit.
    const refs=recordRefs(row.context)
    if(refs.length?refs.length!==1 || !matches(refs[0]):row.context.replace(/^#/,'').toLowerCase()!==ref.id) return false
    if(!changing) return true
  }
  if(v.rows.some(r=>r!==row && r.type===row.type && plain(r.name)===plain(row.name))) return false
  const headings=v.rows.filter(r=>r.type==='Text' && !r.cut).map(r=>r.name)
  if(v.title) headings.push(...v.title.split(/\s+[-–—|]\s+/))
  const records=headings.flatMap(title=>recordRefs(title).filter(r=>(!ref.kind || r.kind===ref.kind) && !r.at &&
    /^[.:"'”]?$/u.test(title.slice(r.end))))
  if(records.some(r=>!matches(r))) return false
  if(!ref.kind && new Set(records.map(r=>r.kind)).size!==1) return false
  return records.length>0 || named.length===1
}

function recordResult(v,before,ref,status) {
  if(!v.complete || v.limited || busy(v,before) || !changedContent(v,before)) return false
  const labels=v.rows.filter(r=>r.type==='Text' && !before.byId.has(r.id))
  let confirmedStatus=false
  for(const row of labels) {
    if(row.cut || /\b(error|failed|denied|unable|not|couldn't|cannot|unsuccessful)\b/i.test(row.name)) return false
    if(recordRefs(row.name).some(r=>(!ref.kind || r.kind===ref.kind) && r.id!==ref.id)) return false
    if(status && (markStatus(row.name)===status || plain(row.name)===status)) confirmedStatus=true
  }
  return !status || confirmedStatus
}

const describe=a=>a.op==='click'?{op:'click',type:a.row.type,name:a.row.name}:
  a.op==='fill'?{op:'fill',name:a.row.name,text:a.text}:a.op==='key'?{op:'key',keys:a.keys}:
  a.op==='ask'?{op:'ask',question:a.question}:{op:a.op}

// Exact serialization of task-model.ps1's stable.jinja. A completion includes
// every original user observation and every earlier assistant response.
const assistant='<|im_start|>assistant\n<think>\n\n</think>\n\n'
const frame=m=>(m.role==='assistant'?assistant:'<|im_start|>'+m.role+'\n')+m.content+'<|im_end|>\n'
const systemPrefix=frame({role:'system',content:taskSystem})+'<|im_start|>user\nGoal:'
const resident='http://127.0.0.1:8090'

// Recognize just the fixed-length grammar generated by hybrid.grounding.
// Every alternative has one word and no word contains a different word.
// An accepted stop spans the entire reply. In particular, an initial FILL
// or ON cannot end a multi-control review. ASK still decodes to normal EOS.
function batchTerminals(line) {
  const groups=line.split(' " "')
  if(groups.length<2||groups.length>12)return
  let results=['']
  for(const group of groups) {
    const single=/^\("(FILL|OPEN|SAVE|SELECT)" \| "ASK"\)$/.exec(group)
    const choices=single?[single[1]]:group==='("ON" | "OFF" | "ASK")'?['ON','OFF']:null
    if(!choices||results.length*choices.length>16)return
    results=results.flatMap(prefix=>choices.map(word=>prefix?prefix+' '+word:word))
  }
  return results
}

// llama.cpp returns a matched stop word separately. Stop only on a complete
// command with no legal continuation, saving the forced end-token pass.
function terminals(g,slot) {
  if(slot===1) return ['On','Off','flip','none']
  // A closed single-choice grammar needs no additional end token after a
  // complete unambiguous answer. Never stop on a substring of another choice
  // or apply single-word stops to field values, open text or batches.
  const line=g.match(/^root ::= ([^\r\n]{1,4096})\n?$/)?.[1]
  if(line){
    const batch=batchTerminals(line)
    if(batch)return batch
    const choices=(line.startsWith('(')&&line.endsWith(')')?line.slice(1,-1):line).split(' | ')
    if(choices.length>1 && choices.length<=64 && choices.includes('"ASK"') &&
       choices.every(s=>/^"[A-Za-z][A-Za-z0-9 &/-]{0,95}"$/.test(s))){
      const words=choices.map(s=>s.slice(1,-1))
      return words.filter((word,i)=>!words.some((other,j)=>i!==j&&other.includes(word)))
    }
  }
  const ids=g.match(/^id ::= (.+)$/m)?.[1].match(/[A-Z]+/g)??[]
  return ['done',...keySet.map(k=>'key '+k),
    ...ids.filter(id=>!ids.some(other=>other.length>id.length && other.startsWith(id))).map(id=>'click '+id)]
}

// Persistent Node hosts can expose modules without a global process.
export function localModel(base=globalThis.process?.env?.SLOP_TASK_MODEL||resident) {
  const url=new URL(base)
  if(url.protocol!=='http:' || !['127.0.0.1','localhost','[::1]'].includes(url.hostname))
    throw Error('The task model must be a local loopback endpoint.')
  const root=url.origin
  const native=async (fields,signal)=>{
    const r=await fetch(root+'/completion',{method:'POST',redirect:'error',headers:{'content-type':'application/json'},signal,
      body:JSON.stringify({temperature:0,cache_prompt:true,id_slot:0,...fields})})
    if(!r.ok) throw Error('The local task model failed with HTTP '+r.status+'.')
    return r.json()
  }
  // Only our bundled server has this template and stopping_word contract.
  // The discarded sample is never part of the next prompt or an action.
  let primed,primeMs
  return {
    base:root,
    ...(root===resident && {
      overlap:true,
      async supportsFreeform(signal) {
        // The vision model is only calibrated for planned actions. Never
        // dispatch a free-form proposal when the resident identity is unknown.
        const r=await fetch(root+'/props',{redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(1500)])})
        return r.ok && /(?:^|[\\/])Slop-9B-q40-head\.gguf$/i.test((await r.json()).model_path)
      },
      warm(signal,goal) {
        const prompt=systemPrefix+(goal?' '+goal+'\nWindow "':'')
        const at=performance.now()
        primed=native({prompt,n_predict:1},AbortSignal.any([signal,AbortSignal.timeout(1000)])).catch(()=>{}).then(()=>{
          primeMs=Math.round(performance.now()-at)
        })
        return primed
      }
    }),
    async ready(signal) {
      try {
        const r=await fetch(root+'/health',{redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(1500)])})
        return r.ok
      } catch {return false}
    },
    async complete(messages,grammarText,signal,ms,slot=0) {
      if(root===resident) {
        const timeout=AbortSignal.any([signal,AbortSignal.timeout(Math.max(200,ms))])
        const params={prompt:messages.map(frame).join('')+assistant,grammar:grammarText,id_slot:slot,n_predict:96}
        const stop=terminals(grammarText,slot)
        if(primed) {await primed;primed=undefined}
        const prefill=primeMs
        primeMs=undefined
        let j=await native({...params,stop},timeout)
        // A word inside a question or literal fill is not a complete action.
        // Re-evaluate without stops and require a real end of generation.
        const collision=j.stop_type==='word' && j.content && j.stop && !j.truncated
        if(collision) j=await native(params,timeout)
        const word=!collision && j.stop_type==='word' && j.content==='' && stop.includes(j.stopping_word)
        if(j.stop!==true || j.truncated || !word && j.stop_type!=='eos')
          throw Error('The local task model returned an incomplete action.')
        const text=word?j.stopping_word:j.content
        if(slot===1 && !stop.includes(text)) throw Error('The local task model returned an invalid switch state.')
        const timing=j.timings
        const valid=n=>typeof n==='number'&&Number.isFinite(n)&&n>=0
        return {text,tokens:timing?.predicted_n,cache:timing?.cache_n,prefill,
          ...(!collision&&valid(timing?.prompt_ms)&&valid(timing?.predicted_ms)&&{
            timing:{prefillMs:timing.prompt_ms,decodeMs:timing.predicted_ms}
          })}
      }
      const r=await fetch(root+'/v1/chat/completions',{method:'POST',redirect:'error',headers:{'content-type':'application/json'},
        signal:AbortSignal.any([signal,AbortSignal.timeout(Math.max(200,ms))]),
        body:JSON.stringify({model:'slop-task',messages,temperature:0,max_tokens:96,cache_prompt:true,id_slot:slot,
          grammar:grammarText,chat_template_kwargs:{enable_thinking:false}})})
      if(!r.ok) throw Error('The local task model failed with HTTP '+r.status+'.')
      const j=await r.json(), c=j.choices?.[0]
      if(c?.finish_reason!=='stop') throw Error('The local task model returned an incomplete action.')
      return {text:c.message?.content??'',tokens:j.usage?.completion_tokens}
    }
  }
}

// A switch click must match what the goal asks for that switch. The small
// model plans toggles poorly but answers this narrow question well (16/18 on
// held-out phrasings). It runs on slot 1, so the main conversation stays cached.
const intentSystem='Read the goal. Which final state does it ask for the named switch? Reply On, Off, flip (change it, whatever it is), or none (the goal does not mention this exact switch).'
const intentGrammar='root ::= "On" | "Off" | "flip" | "none"\n'
// Status text that means the app is still working on the last action.
// Only a short status that appeared after the action counts, never a static
// instruction such as "apply it when rendering is complete".
const busyText=/^.{0,30}(\.\.\.|…)$|^(loading|searching|rendering|processing|please wait|saving|working|updating|checking|connecting|uploading|downloading)\b.{0,30}$/i
export const busy=(v,before)=>{
  const old=new Set(before.rows.map(r=>r.key+'\0'+r.name))
  return v.rows.some(r=>r.type==='Text' && r.name.length<=40 && busyText.test(r.name) && !old.has(r.key+'\0'+r.name))
}

// A new control, value, selection or toggle is evidence beyond a transfer
// of focus. A disabled button alone may just be the start of a transition.
const changedContent=(v,before)=>v.complete && v.rows.some(r=>{
  const old=before.byId.get(r.id)
  return !old || r.toggle!==old.toggle || r.selected!==old.selected || r.value!==old.value
})
// Short, newly appeared completion messages only. "Saved searches", static
// instructions and intermediate steps keep the full late-change window.
const confirmation=/^(?:successfully )?(?:saved|applied|completed|finished|updated)(?: [a-z]+ly)?[.!]?$/i
const confirmed=(v,before)=>v.complete && !busy(v,before) &&
  v.rows.some(r=>r.type==='Text' && !before.byId.has(r.id) && r.name.length<=40 && confirmation.test(r.name))

// send(actions) performs one guarded Slop input batch; scan(actions) one
// read-only observation. Both resolve the raw helper reply.
export async function runTask(spec,{send,scan:read=send,watch,choose,model,signal,now=()=>performance.now()}) {
  const started=now(), end=started+spec.ms
  const info={turns:0,modelMs:0,scanMs:0,inputMs:0,scans:0}
  const out={completed:0,steps:[],task:info}
  const recovery=createRecovery(spec.goal)
  const review=(result)=>{
    out.steps.pop()
    info.outcome='review'
    info.review={code:result.code??'target-unverified',reason:result.reason,window:spec.window,
      inspect:'look',retry:false}
    if(result.uncertainWrite || recovery.hasWrite) info.uncertainWrite=true
  }
  const typed=new Map(), view=createView(), blocked=new Set(), toggled=new Set()
  const refs=recordRefs(spec.goal),recordTargets=new Set(refs.map(r=>r.kind+' '+r.id))
  const recordGoal=refs.length && recordChange.test(spec.goal),requestedStatus=markStatus(spec.goal)
  let recordBefore,recordStatus
  let v,last,feedback=0,messages,rechecked=0,opened,ahead
  const intents=new Map()
  async function intent(name) {
    if(!intents.has(name)) {
      const at=now()
      const r=await model.complete([{role:'system',content:intentSystem},{role:'user',content:`Goal: ${spec.goal}\nSwitch: "${name}"`}],
        intentGrammar,signal,Math.min(3000,left()),1)
      info.modelMs+=now()-at
      info.checks=(info.checks??0)+1
      await trace({t:Math.round(at-started),ms:Math.round(now()-at),intent:true})
      intents.set(name,r.text.trim())
    }
    return intents.get(name)
  }
  const left=()=>{
    if(signal.aborted) throw Error('Task stopped.')
    const ms=Math.floor(end-now())
    if(ms<1) throw Object.assign(Error('Task budget reached.'),{outcome:'limit'})
    return ms
  }
  const trace=async entry=>{
    const path=globalThis.process?.env?.SLOP_TASK_TRACE
    if(path) (await import('node:fs')).appendFileSync(path,JSON.stringify(entry)+'\n')
  }
  async function call(fn,actions,kind) {
    left()
    const at=now()
    const r=await fn(actions)
    info[kind]+=now()-at
    await trace({t:Math.round(at-started),ms:Math.round(now()-at),ops:actions.map(a=>a.op),error:r?.error,stopped:r?.stopped})
    if(r?.stopped) throw Object.assign(Error('Task stopped.'),{stopped:r.stopped})
    return r
  }
  // One guarded native choice. Any failure after it starts stops the task.
  async function choice(from,option) {
    const at=now()
    const c=await choose({window:spec.window,from,option,ms:Math.min(8000,left())})
    info.inputMs+=now()-at
    await trace({t:Math.round(at-started),ms:Math.round(now()-at),ops:['choose'],error:c?.error,stopped:c?.stopped})
    if(c?.stopped) throw Object.assign(Error('Task stopped.'),{stopped:c.stopped})
    if(c?.error || c?.completed!==1)
      throw Object.assign(Error('Native choice failed: '+(c?.error||'incomplete')+' Inspect the list before continuing.'),{outcome:'error'})
  }
  const owned=r=>{
    if(r.foreground!==spec.window)
      throw Object.assign(Error('Another window took the foreground. Inspect it before continuing.'),{outcome:'window',foreground:r.foreground})
  }
  async function scan() {
    const r=await call(read,[{op:'state',window:spec.window},{op:'ui',window:spec.window,limit:150,taskValues:true}],'scanMs')
    if(r?.error || r?.skipped || r?.completed!==2) throw Object.assign(Error(r?.error||r?.skipped||'Incomplete control scan.'),{outcome:'error'})
    owned(r)
    info.scans++
    const [st,ui]=r.results??[]
    if(ui?.window!==spec.window || !Array.isArray(ui.controls)) throw Object.assign(Error('Incomplete control scan.'),{outcome:'error'})
    const title=st?.title??ui.controls.find(c=>c?.type==='Window' && typeof c.name==='string')?.name
    return {...view({controls:ui.controls,title,partial:ui.partial || ui.changed},typed),complete:!ui.partial && !ui.changed}
  }
  // At most one read-only prediction. Retain the exact messages and legal
  // choices it used, never an action bound to a possibly stale control ID.
  function predict(after,history,source) {
    if(!model.overlap || ahead || info.turns>=spec.steps) return
    const next=[...history,{role:'user',content:delta(v,after)+'\nNext action?'}]
    const g=grammar(after,blocked),cancel=new AbortController(),start=now()
    const result=model.complete(next,g,AbortSignal.any([signal,cancel.signal]),Math.min(5000,left()))
      .then(reply=>({reply,work:now()-start,source}),()=>undefined)
    ahead={history:JSON.stringify(next),grammar:g,cancel,result}
  }
  // Events only wake a read. No events, hook unavailable or a missed change
  // in the gap between requests still lead to an actual foreground scan.
  async function waitChange(ms,fallback=ms) {
    const start=now(), maxMs=Math.min(Math.ceil(ms),left())
    if(watch) {
      const r=await watch({op:'taskWait',window:spec.window,quietMs:16,maxMs})
      if(r?.stopped) throw Object.assign(Error('Task stopped.'),{stopped:r.stopped})
      if(r?.error || r?.skipped || r?.completed!==1) throw Error(r?.error||r?.skipped||'Incomplete change check.')
      owned(r)
      const event=r.results?.[0]
      await trace({t:Math.round(start-started),ms:Math.round(now()-start),wait:'taskWait',maxMs,
        active:event?.active,changed:event?.changed,quiet:event?.quiet})
      if(event?.active) {
        if(event.quiet===false) await pause(Math.min(16,left()),undefined,{signal})
        return
      }
    }
    const wait=Math.ceil(fallback-(now()-start))
    if(wait>0) await pause(Math.min(wait,left()),undefined,{signal})
  }
  async function settle(before,action) {
    let latest=await scan()
    if(action?.op==='fill') {
      // A provider can lag behind the last input packet.
      if(!latest.complete || latest.byId.get(action.row.id)?.value!==action.text) {
        await pause(Math.min(15,left()),undefined,{signal})
        latest=await scan()
      }
    } else if(action && !busy(latest,before) && !changedContent(latest,before)) {
      // Ambiguous or incomplete: retain the original bounded backoff.
      const original=signature(before)
      let previous
      for(const wait of [25,45,70,110,160,220]) {
        await pause(Math.min(wait,left()),undefined,{signal})
        latest=await scan()
        const current=signature(latest)
        if(busy(latest,before) || (current!==original && current===previous)) break
        // A confirming scan follows this first change, so the model may start.
        if(previous===undefined && current!==original) predict(latest,messages,'confirmation')
        previous=current
      }
    }
    // Keep waiting while the app shows a busy status, up to 6 s.
    for(const until=now()+6000;busy(latest,before) && now()<until;) {
      await waitChange(Math.min(700,Math.max(1,until-now())),150)
      latest=await scan()
    }
    return latest
  }
  // Nothing ran: tell the model why and let it choose again, at most twice.
  function answer(reply,note,why) {
    out.steps.pop()
    if(++feedback>4) throw Object.assign(Error('Slop refused the local model\'s actions five times. Last: '+why),{outcome:'error'})
    messages.push({role:'assistant',content:reply},{role:'user',content:note+'\nNext action?'})
  }
  try {
    if(!await model.ready(signal))
      throw Object.assign(Error('The local task model is not running at '+model.base+'. Start it with overnight\\llm\\task-model.ps1 (see references/task.md).'),{outcome:'unavailable'})
    if(model.supportsFreeform && !await model.supportsFreeform(signal)){
      review({code:'plan-required',reason:'Use a guarded look and an explicit hybrid plan or verified objective. No input ran.'})
      info.ms=Math.round(now()-started)
      return out
    }
    model.warm?.(signal,spec.goal)
    v=await scan()
    // A fresh browser tab can show its frame before the page tree exists.
    for(const until=now()+2000;v.pageMissing && now()<until;) {
      await pause(Math.min(60,left()),undefined,{signal})
      v=await scan()
    }
    if(!v.rows.length) throw Object.assign(Error('No named controls in this window. Use look or a plan.'),{outcome:'error'})
    messages=[{role:'system',content:taskSystem},{role:'user',content:`Goal: ${spec.goal}\n`+render(v)}]
    for(let turn=0;;turn++) {
      if(turn>=spec.steps) throw Object.assign(Error('Step limit reached.'),{outcome:'limit'})
      const conflictNow=conflict(spec.goal,v)
      if(conflictNow && (!conflictNow.back || recordBefore)) {
        out.task.outcome='ask'
        out.task.question='The screen shows '+conflictNow.heading+'. Can you open the requested record?'
        break
      }
      const at=now(),g=conflictNow?'root ::= "click '+conflictNow.back.id+'" | "ask " text\ntext ::= [^\\r\\n]+\n':grammar(v,blocked)
      let guidance=''
      if(conflictNow) guidance='Wrong record. Use '+conflictNow.back.id+' to return to the list and locate the requested record.'
      else if(refs.length===1 && !recordBefore && v.complete && !v.limited) {
        const links=v.rows.filter(r=>r.enabled && actionKinds.has(r.type) && openRecord.test(r.name) &&
          !isRisky(r) && (r.context || recordRefs(r.name).length) && boundRecord(v,r,refs[0],false))
        if(links.length===1) guidance='The requested row has one matching navigation control: '+links[0].id+'. Open it to verify the detail.'
        // A model can mistake a mixed letter/number ID for another record.
        // Expose the exact match only when both identity and effect agree.
        // This hint grants no permission and never replaces the fresh scan.
        if(!links.length && requestedStatus && !recovery.hasWrite) {
          const matches=v.rows.filter(r=>r.enabled && actionKinds.has(r.type) && !r.context &&
            markStatus(r.name)===requestedStatus && boundRecord(v,r,refs[0],true) &&
            verifyAction({goal:spec.goal,view:v,action:{op:'click',row:r},allow:spec.allow,history:out.steps}).ok)
          if(matches.length===1) guidance='The current record matches the requested ID. The exact requested status control is '+matches[0].id+'.'
        }
      }
      if(guidance) messages.at(-1).content+='\n'+guidance
      left()
      // Consume early model work only after a successful input and fresh
      // scan produced the very same conversation and legal choices.
      let early,discarded=false
      if(ahead) {
        if(ahead.grammar===g && ahead.history===JSON.stringify(messages)) early=await ahead.result
        else {ahead.cancel.abort();discarded=true}
        ahead=undefined
      }
      const reply=early?.reply??await model.complete(messages,g,signal,Math.min(5000,left()))
      left()
      const ms=now()-at
      info.modelMs+=early?.work??ms
      await trace({t:Math.round(at-started),ms:Math.round(ms),model:reply.text,rows:v.rows.length,
        workMs:Math.round(early?.work??ms),ahead:early?.source,discarded,cache:reply.cache,prefill:reply.prefill,
        ...(globalThis.process?.env?.SLOP_TASK_PROMPTS && {prompt:messages.at(-1).content})})
      info.turns++
      const text=reply.text.trim(), action=parseReply(text,v)
      out.steps.push(describe(action))
      if(conflictNow && action.op!=='ask') {
        if(action.op!=='click' || action.row!==conflictNow.back) {
          out.task.outcome='ask'
          out.task.question='The screen shows '+conflictNow.heading+'. Can you open the requested record?'
          break
        }
        const fresh=await scan(),check=conflict(spec.goal,fresh)
        if(check?.back?.id!==action.row.id || signature(fresh)!==signature(v))
          throw Error('Record changed before returning to the list.')
        action.row=check.back
        v=fresh
      }
      if(action.op==='done') {
        if(last?.unselected) {
          review({code:'unselected-option',reason:'The list opened but the requested option has not been selected.'})
          break
        }
        // A late change (results loading, a new step) means the goal may not
        // be finished. Show it to the model once or twice before accepting.
        if(last) {
          // Prime the next task's public prefix as the quiet interval starts.
          // Never wait for it: a late change only pays one more prefill.
          model.warm?.(signal)
          // Count the model turn toward a short quiet interval only after
          // positive confirmation. Always scan again after the reply.
          if(last.confirmed && !rechecked) {
            const remaining=48-(now()-last.since)
            if(remaining>0) await waitChange(remaining)
          } else await pause(Math.min(250,left()),undefined,{signal})
          const later=await settle(v)
          if(signature(later)!==signature(v)) {
            if(rechecked>=2) {
              review({code:'unstable-result',reason:'The app continued changing after the completion check. Inspect it before continuing.'})
              v=later
              break
            }
            rechecked++
            out.steps.pop()
            messages.push({role:'assistant',content:text},{role:'user',content:delta(v,later)+'\nNext action?'})
            v=later
            continue
          }
          v=later
        } else if(recovery.done(v).ok) v=await scan()
        if(recordGoal && !recordBefore) {
          answer(text,'Result: no matching record action has run yet. Check the target and finish the requested change or ask.','premature done')
          continue
        }
        if(recordBefore && !recordResult(v,recordBefore,refs[0],recordStatus))
          throw Error('The record action ran but its result is unverified. Inspect the app before retrying.')
        const evidence=recovery.done(v)
        if(!evidence.ok) {review(evidence);break}
        out.task.outcome='done'
        break
      }
      if(action.op==='ask') {
        if(/^question[?.!]?$/i.test(action.question)) {
          action.question=conflictNow?'The screen shows '+conflictNow.heading+'. Can you open the requested record?':
            refs.length===1?'Which control belongs to '+(refs[0].kind||'record')+' '+refs[0].id+'?':
            'I could not identify a unique next action. Which control should I use?'
          out.steps.at(-1).question=action.question
        }
        out.task.outcome='ask';out.task.question=action.question;break
      }
      let row=action.row
      // A small model sometimes repeats the control type: "fill AF Edit Harbor".
      if(action.op==='fill' && !fromGoal(action.text,spec.goal)) {
        const rest=action.text.replace(new RegExp('^'+row.type+'\\s+','i'),'')
        if(rest!==action.text && fromGoal(rest,spec.goal)) action.text=rest
      }
      if(action.op==='fill') action.text=goalText(action.text,spec.goal)??action.text
      if(action.op==='fill' && !fromGoal(action.text,spec.goal)) {
        blocked.add(row.key)
        answer(text,'Result: refused. The goal gives no text for that field. Leave it.','text not in the goal')
        continue
      }
      if(action.op==='fill' && row.long) {
        blocked.add(row.key)
        answer(text,'Result: refused. That field holds long or multi-line text. Do not fill it.','long field')
        continue
      }
      let focused=v.rows.find(r=>r.focused && r.enabled)
      const space=action.op==='key' && action.keys==='space'
      const switchTarget=space?focused:action.op==='click'?row:undefined
      const checkbox=switchTarget?.type==='CheckBox'?switchTarget:undefined
      if(checkbox && toggled.has(checkbox.key)) {
        answer(text,'Result: refused. You already changed that switch. Leave it.','second toggle')
        continue
      }
      if(checkbox) {
        const row=checkbox
        if(!['On','Off'].includes(row.toggle) || row.cut) {
          review({code:'unknown-switch',reason:'The switch name or state is incomplete. Inspect it before changing it.'})
          break
        }
        const want=await intent(row.name)
        if(want==='none' || want===row.toggle) {
          // Name every visible switch that already matches, so the model moves on.
          const settled=[]
          for(const r of v.rows) if(r.type==='CheckBox' && r.enabled && (r.toggle==='On' || r.toggle==='Off')) {
            const w=await intent(r.name)
            if(w===r.toggle || w==='none') settled.push(`"${r.name}" ${r.toggle}`)
          }
          const why=want==='none'?`The goal does not ask to change "${row.name}".`:`"${row.name}" is already ${want}.`
          answer(text,`Result: refused. ${why} Leave it. These switches need no click: ${settled.join(', ')}.`,want==='none'?'switch not in the goal':'switch already set')
          continue
        }
      }
      if(action.op==='fill' && row.type==='Edit' && typed.has(row.key) && canAdvance(v) &&
        !lookup.test(row.name) && typed.get(row.key)!==action.text) {
        blocked.add(row.key)
        answer(text,'Result: refused. This field was already filled. Keep its value. Continue to the next step for remaining fields.','repeat edit')
        continue
      }
      if(space && !focused) {
        answer(text,'Result: refused. No visible control has focus. Choose an enabled control.','unverified focus')
        continue
      }
      const name=space && focused?focused.name:action.op==='key'?action.keys:row.name
      const commit=action.op==='key'?action.keys==='enter' && !enterSafe(focused) || space && !!focused && isRisky(focused):action.op==='click' && isRisky(row)
      if(commit && !spec.allow.has(name.toLowerCase())) {
        out.steps.pop()
        out.task.outcome='pending'
        out.task.pending=describe(action)
        break
      }
      const targetRow=row??focused
      const verify=()=>verifyAction({goal:spec.goal,view:v,action,focused,allow:spec.allow,history:out.steps.slice(0,-1)})
      const sensitive=requiresFreshTarget({action,focused})
      const initialCheck=verify()
      if(!initialCheck.ok) {review(initialCheck);break}
      const stableTarget=(view,r)=>{
        if(!view.complete || view.limited || !r || !targetRow || signature(view)!==signature(v)) return false
        // Unlike the compact model prompt, compare complete observed values.
        return view.rows.every((b,i)=>{
          const a=v.rows[i]
          return a && a.key===b.key && a.value===b.value && a.observed===b.observed &&
            a.long===b.long && a.cut===b.cut && a.fillable===b.fillable && a.focused===b.focused
        }) && (row || r.focused)
      }
      const activating=action.op==='click' || space
      const changing=commit || activating && targetRow && (recordChange.test(targetRow.name) ||
        actionKinds.has(targetRow.type) && statusButton.test(targetRow.name))
      const opening=activating && targetRow && actionKinds.has(targetRow.type) && openRecord.test(targetRow.name)
      if(refs.length && (changing || opening)) {
        if(changing && recordBefore) throw Error('A record action already ran. Check its result before another change.')
        const matches=(view,r)=>recordTargets.size===1 && boundRecord(view,r,refs[0],changing)
        const selectedStatus=markStatus(targetRow?.name??'')
        if(selectedStatus && requestedStatus && selectedStatus!==requestedStatus) {
          answer(text,'Result: refused. The status on that control differs from the requested status.','wrong status')
          continue
        }
        if(!matches(v,targetRow)) {
          answer(text,'Result: refused. Cannot verify the requested record on this control. Check the exact ID or ask.','unverified record')
          continue
        }
        // Control IDs are scan-local. Check again after inference and dispatch
        // only the fresh handle, never an old slot or a matching coordinate.
        const fresh=await scan(),current=fresh.byId.get(targetRow.id)
        if(!matches(fresh,current) || !stableTarget(fresh,current))
          throw Error('The target changed during verification. No record action ran.')
        if(row) row=action.row=current
        focused=fresh.rows.find(r=>r.focused && r.enabled)
        v=fresh
      } else if(sensitive || changing || checkbox) {
        const fresh=await scan(),current=fresh.byId.get(targetRow?.id)
        if(!stableTarget(fresh,current)){
          review({code:'target-changed',reason:'The target changed during verification. No action ran on this turn.'})
          break
        }
        if(row) row=action.row=current
        focused=fresh.rows.find(r=>r.focused && r.enabled)
        v=fresh
      }
      if(sensitive || changing || checkbox || refs.length && opening) {
        const finalCheck=verify()
        if(!finalCheck.ok) {review(finalCheck);break}
      }
      // Never submit twice: a commit that just ran and changed the app is done.
      if(commit && last?.commit===(row?.key??'enter') && !last.unchanged) {
        answer(text,`Result: refused. "${name}" already ran and the app changed. Do not repeat it. Reply done if the goal is finished.`,'repeated commit')
        continue
      }
      const same=last && JSON.stringify(describe(action))===JSON.stringify(last.action) && last.unchanged
      if(same) throw Object.assign(Error('The local model repeated an action that changed nothing.'),{outcome:'stuck'})
      if(action.op==='fill' && row.value===action.text) {
        out.steps.at(-1).already=true
        messages.push({role:'assistant',content:text},{role:'user',content:'Result: ok. The field already has that value.\nNext action?'})
        last={action:describe(action),unchanged:true}
        continue
      }
      const attempt={action,view:v,focused,commit,changing}
      const decision=recovery.before(attempt)
      if(!decision.ok) {review(decision);break}
      const target={window:spec.window,control:row?.control}
      // Fill sets the field: an existing short single-line value is selected first.
      const actions=action.op==='click'?[{op:'click',...target}]:
        action.op==='fill'?[{op:'click',...target,editOnly:true},
          ...(row.value?[{op:'key',...target,keys:'ctrl+home'},{op:'key',...target,keys:'ctrl+shift+end'}]:[]),
          {op:'text',...target,text:action.text}]:
        [{op:'key',window:spec.window,keys:action.keys,...(focused && {control:focused.control})}]
      // Plain edits and independent binary switches often change just the
      // value and focus. Never issue a second input while the first runs.
      const simpleSwitch=action.op==='click' && row.type==='CheckBox' && ['On','Off'].includes(row.toggle) &&
        v.rows.every(r=>r.enabled)
      if(model.overlap && (row?.type==='Edit' || simpleSwitch)) {
        const targetRow={...row,focused:true}
        if(action.op==='fill') targetRow.value=action.text
        if(simpleSwitch) targetRow.toggle=row.toggle==='On'?'Off':'On'
        const rows=v.rows.map(r=>r===row?targetRow:r.focused?{...r,focused:false}:r)
        predict({title:v.title,rows},[...messages,{role:'assistant',content:text}],'input')
      }
      let r,listNote=''
      try {r=await call(send,actions,'inputMs')}
      catch(e) {
        if(commit || changing || sensitive) info.uncertainWrite=true
        throw e
      }
      const outside=action.op==='click' && r?.completed===0 && /outside the requested window or covered/i.test(r.error??'')
      // A covered native target does not authorize a blind coordinate retry.
      // Re-resolve the same named option and point after the failed attempt.
      const retryOption=outside && !sensitive && !changing && !opening && !row.cut &&
        ['ListItem','MenuItem','TreeItem','DataItem'].includes(row.type)
      if(retryOption) {
        const fresh=await scan(),option=fresh.byId.get(row.id)
        if(!stableTarget(fresh,option) || option.x!==row.x || option.y!==row.y) {
          v=fresh
          review({code:'popup-changed',reason:'The popup changed after a covered click. Inspect the option before selecting it.'})
          break
        }
        v=fresh
        row=action.row=option
      }
      // Control IDs belong to one scan: find the opened combo box again by key.
      const combo=opened && v.rows.find(x=>x.key===opened.key && x.enabled)
      if(choose && action.op==='fill' && row.type==='ComboBox' && r?.completed===0 && /expected an editable field/i.test(r.error??'')) {
        // A drop-down list takes no text. Choose the exact goal value natively.
        await choice(row.name,action.text)
        r={completed:actions.length,foreground:spec.window}
      }
      else if(choose && retryOption && row.type==='ListItem' && combo) {
        // The list of a native combo box opened by the last click. Close it, then
        // let the guarded native choice open it and pick this exact item.
        const esc=await call(send,[{op:'key',window:spec.window,control:combo.control,keys:'escape'}],'inputMs')
        if(esc?.completed===0 && /lacks keyboard focus/i.test(esc.error??'') && row.x!==undefined)
          // A web drop-down keeps focus in the browser's own popup, and no
          // native list exists. Nothing ran: click the item in that popup.
          r=await call(send,[{op:'click',window:spec.window,x:row.x,y:row.y,popup:true}],'inputMs')
        else {
          if(esc?.completed!==1) throw Object.assign(Error(esc?.error||esc?.skipped||'Could not close the open list.'),{outcome:'error'})
          await choice(combo.name,row.name)
          r={completed:1,foreground:spec.window}
        }
      }
      else if(action.op==='fill' && row.type==='ComboBox' && r?.completed===1 && /lacks keyboard focus/i.test(r.error??'')) {
        // The click opened a web drop-down list. It takes no typing and keeps
        // focus in its own popup. Click the exact goal option there, or let the
        // model choose from the open list.
        const open=await scan()
        const options=open.rows.filter(x=>x.type==='ListItem' && x.enabled && plain(x.name)===plain(action.text))
        const item=options[0]
        if(!open.complete || open.limited || open.pageMissing || options.length>1 ||
           item && (item.cut || item.x===undefined || requiresFreshTarget({action:{op:'click',row:item}}))) {
          v=open
          review({code:'popup-unverified',reason:'The open list does not establish a unique safe option.'})
          break
        }
        if(item) {
          const pick=await call(send,[{op:'click',window:spec.window,x:item.x,y:item.y,popup:true}],'inputMs')
          // The combo was already opened, even if the option click failed.
          // Do not feed a zero-count second dispatch back as a safe retry.
          if(pick?.completed!==1 || pick.error || pick.skipped) {
            v=open
            review({code:'popup-failed',reason:'The list opened but the option click was not confirmed. Inspect the selection.'})
            break
          }
          r={...pick,completed:actions.length}
        }
        else {r={completed:actions.length,foreground:spec.window};listNote=' The list is open and takes no typing: click an option.'}
      }
      // A list that opened from a dropdown lives in an owned popup window. Retry
      // once as a guarded popup click at the scanned point; nothing ran yet.
      else if(retryOption && row.x!==undefined)
        r=await call(send,[{op:'click',window:spec.window,x:row.x,y:row.y,popup:true}],'inputMs')
      if(r?.error || r?.skipped || r?.completed!==(action.op==='click'?1:actions.length)) {
        const why=String(r?.error||r?.skipped||'The action did not complete.')
        if(r?.completed!==0) {
          if(commit || changing || sensitive) info.uncertainWrite=true
          throw Object.assign(Error(why),{outcome:'error'})
        }
        if(commit || changing || sensitive) {
          review({code:'failed-input',reason:'The app rejected the action. Inspect the current target before trying another input.'})
          break
        }
        recovery.failed(attempt)
        if(action.op==='fill') blocked.add(row.key)
        answer(text,'Result: failed. '+clean(why).slice(0,160),why)
        continue
      }
      // A combo that only opened is a click, not evidence of a field fill.
      if(listNote) {
        attempt.action={op:'click',row}
        out.steps[out.steps.length-1]=describe(attempt.action)
      }
      recovery.record(attempt)
      owned(r)
      out.completed++
      if(refs.length && changing) {
        recordBefore=v
        recordStatus=requestedStatus??markStatus(targetRow.name)
      }
      messages.push({role:'assistant',content:text})
      if(attempt.action.op==='fill') typed.set(row.key,action.text)
      if(checkbox) toggled.add(checkbox.key)
      opened=attempt.action.op==='click' && row.type==='ComboBox' ? row : undefined
      const after=await settle(v,action)
      const note=delta(v,after)+listNote
      last={action:describe(attempt.action),unselected:!!listNote,unchanged:note.endsWith('No visible change.'),since:now(),confirmed:confirmed(after,v),
        ...(commit && {commit:row?.key??'enter'})}
      messages.push({role:'user',content:note+'\nNext action?'})
      v=after
    }
  } catch(e) {
    out.task.outcome=e.outcome??(e.stopped || signal.aborted?'stopped':'error')
    out.error=e.message
    if(e.stopped) out.stopped=e.stopped
    if(e.foreground) out.foreground=e.foreground
  }
  ahead?.cancel.abort()
  if(recovery.hasWrite && info.outcome!=='done')info.uncertainWrite=true
  for(const k of ['modelMs','scanMs','inputMs']) info[k]=Math.round(info[k])
  info.ms=Math.round(now()-started)
  // Names only. The model's done is a claim: the caller verifies these rows.
  if(v && !out.stopped) out.controls=v.rows.slice(0,64).map(r=>({t:r.type,n:r.name,...(r.enabled?{}:{e:0}),
    ...(r.focused && {f:1}),...(r.toggle && {on:r.toggle==='On'?1:r.toggle==='Off'?0:'?'}),
    ...(typeof r.selected==='boolean' && {s:+r.selected}),
    ...(typed.has(r.key) && r.value===typed.get(r.key) && !r.long && {v:typed.get(r.key)})}))
  return out
}
