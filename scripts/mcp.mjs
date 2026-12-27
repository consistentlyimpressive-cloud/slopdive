import { Controller, actionSchema, onJsonLines } from './controller.mjs'
import { StopWatch } from './stop-watch.mjs'
import { route, routingSchema } from './route.mjs'
import { planSchema } from './plan.mjs'
import { drawSchema } from './draw.mjs'
import { flowSchema } from './flow.mjs'
import { objectiveSchema } from './objective.mjs'
import { taskSchema } from './task.mjs'
import { lookupSchema } from './lookup.mjs'
import { hybridSchema } from './hybrid.mjs'
import { macroSchema, formatTiming, redactCard } from './macro.mjs'
import { workflowSchema } from './workflow.mjs'
import { routineFields } from './routines.mjs'

const control = new Controller()
const stopWatch = new StopWatch(reason=>{
  if(control.halted) return
  // Without a session there is nothing to end but the work that prepares one.
  if(!control.activeSession) inFlightAbort?.abort()
  control.halt(reason)
})
const VERSION='6.3.0'
const macroExample='{"command":"macro","keepSession":true,"macro":{"window":10,"scope":"window","steps":[]}}'
// diff takes true, false or "auto" everywhere.
const {type:_boolean,...diffNote}=actionSchema.properties.diff
const diffActions={...actionSchema,properties:{...actionSchema.properties,diff:{enum:[true,false,'auto'],...diffNote}}}
const legacyTool = {
  name:'desktop_legacy',
  description:`SlopDive ${VERSION} Windows desktop. Start with command:"macro" for UI Automation (UIA) and batched input.
Chrome Turbo opens Chrome, enters the URL in a new tab, waits for load and returns the page UI in one macro call.
{"command":"macro","keepSession":true,"macro":{"scope":"page","includeText":true,"steps":[{"op":"open","app":"chrome"},{"op":"navigate","url":"https://example.com","newTab":true}]}}
Set includeText:true inside macro to read all visible and offscreen product names, prices and stock badges in document order within one UIA scan (0 screenshots, 0 scrolling). Add filter to narrow results. Scan limits apply. Partial results cannot prove absence.
Use scope:"window" for apps and toolbars, steps:[] to inspect. Reuse the returned session across apps via open or launch. Always release with finish:true on the final macro or command:"stop" with session if stopping early. Omit keepSession for a single call.
Target visible and offscreen:true controls by name. Slop scrolls supported targets into view. Click by target with optional button:"right" or double:true. Hover then waitFor submenu items. Use {op:"wait",ms:200} for delays, {op:"key",keys:"ctrl+c"} for shortcuts, type at the caret, paste for Ctrl+V, fill with multiline:true for Win11 Notepad. Batch toggle, select, native filePick and verify.
Only take screenshots when needed. Leave max out: apps drawn as pictures then come sharper than the usual 1024. After shot with grid:true, use the returned frame in a macro click. Never pair this click with look. On Display reset with control retained, reinspect the same session with steps:[]. Never replay uncertain input. Halt on Esc or Stop. Pause for CAPTCHA or unexpected login/2FA. Use workflow only for explicitly requested local Fara tasks. Stay in Slop when requested.`,
  inputSchema:{
    type:'object', additionalProperties:false, required:['command'],
    properties:{
      command:{type:'string',description:'ALWAYS prefer macro (fast zero-screenshot UIA batching, auto-start/stop, multi-app switching via open/launch, right-click, double-click, keys, fill, select, filePick). Use macro for frame clicks and shots too. Avoid legacy workflow unless a local Fara server is explicitly requested.',enum:['macro','workflow','lookup','open','start','objective','task','routine','live','flow','draw','collect','run','stop','status','route','once']},
      macro:macroSchema,
      workflow:workflowSchema,
      autoStart:{type:'boolean',description:'Start the local model server if needed. Defaults to true for local steps and workflow, false for visual targeting.'},
      ...routineFields,
      lookup:lookupSchema,
      objective:objectiveSchema,
      task:{...taskSchema,properties:{...taskSchema.properties,hybrid:hybridSchema}},
      correction:{type:'object',additionalProperties:false,required:['ticket','name'],
        description:'With command task instead of task data. Confirm an offered final fill only after inspecting its exact changed label. Single use within 30 seconds.',
        properties:{ticket:{type:'string',pattern:'^[0-9a-f]{24}$'},name:{type:'string',minLength:1,maxLength:96}}},
      finishOnSuccess:{type:'boolean',description:'Release an auto-started macro on success, or release on workflow success or verified hybrid task or correction success. On escalation, reuse the active session for recovery or stop it before waiting.'},
      flow:flowSchema,
      feedback:{type:'string',enum:['auto','crop','summary','full'],description:'Auto and full work on snapshot runs too. End in see, shot or png, or a supported input for automatic see. On live runs auto sends changes only. Crop and summary need a live view.'},
      background:{type:'boolean',description:'Run or flow. Return a ticket immediately to plan while Slop works. Collect before more input.'},
      drawing:drawSchema,
      job:{type:'string',description:'Collect a single background ticket using the same session. Never replay a job.'},
      stream:{type:'boolean',description:'Open streams the foreground client to local Qwen3-VL by default. Use false with open or live to switch to snapshots for dialogs and window management.'},
      window:{type:'integer',minimum:1,description:'Live only. Attach to this foreground window after start. Omit once attached.'},
      fps:{type:'integer',minimum:10,maximum:30,description:'Target capture rate when opening or attaching. Default 15. Model throughput varies.'},
      history:{type:'integer',minimum:1,maximum:3,description:'Live only. Up to three distinct recent images, oldest first. Only the last can drive input.'},
      look:{type:'string',maxLength:320,description:'Open or live. Continuously evaluate this yes/no visual question locally. Open returns immediately. Live waits for a current answer.'},
      waitFor:{type:'boolean',description:'Live with look. Wait for the requested true or false answer on a current frame without taking action.'},
      ms:{type:'integer',minimum:0,maximum:20000,description:'Live only. Total wait budget in ms. Default 5000 for look, 10000 for react, otherwise 0.'},
      react:{type:'array',minItems:1,maxItems:4,description:'Live only. For each authorized step wait for a fresh visual match and click one uniquely enabled exact UI name. No automatic retries. Use only for reversible navigation.',
        items:{type:'object',additionalProperties:false,required:['when','click'],properties:{
          when:{type:'string',minLength:1,maxLength:320},click:{type:'string',minLength:1,maxLength:180}}}},
      app:{type:'string',description:'Only for command open. Reuse or launch the installed graphical application by executable name, activate it, and return a screenshot. No paths or arguments.'},
      routing:routingSchema,
      plan:planSchema,
      session:{type:'string',description:'Active session from start, open or a retained macro or workflow. Optional for macro, workflow and lookup. Required on objective, live, flow, draw, collect, run and stop.'},
      finish:{type:'boolean',description:'Release control after this foreground request or collection. New macros and workflows release by default. Use false to start and retain a session on the first batch, then true with that session on the last batch.'},
      keepSession:{type:'boolean',description:'Macro only. Set true to retain the session like finish:false. An explicit finish takes precedence.'},
      actions:{type:'array',maxItems:64,items:diffActions,description:'Up to 64 expanded actions. Start observes only. Use click + look only from a matching look or snapshot open. After shot, click without look. Put image watch last. Once is for center by exact title. Keyboard requires foreground window.'}
    }
  }
}
// Flatten the operation names once. The full per-operation constraints stay
// in compileMacro and the opt-in legacy schema.
const variants=macroSchema.properties.steps.items.oneOf
const opNames=variants.map(v=>v.properties.op.enum[0])
const fieldsOf=op=>variants.find(v=>v.properties.op.enum[0]===op)?.properties??{}
const int={type:'integer'}, bool={type:'boolean'}, str={type:'string'}
const region={type:'array',items:int}, options={type:'array',items:{}}, nested=options
const stepSchema={type:'object',required:['op'],properties:{
  op:{type:'string',enum:opNames},target:{anyOf:[str,int,{type:'array',items:str}]}, // A tab number or a control ID.
  exact:{type:'boolean'},control:{type:'integer'},
  fields:{type:'object',description:'Label: text, {value,format} or bool.'},
  type:str,
  value:{type:'string'},name:{type:'string'},ms:{type:'integer'},keys:{type:'string'},key:str,
  app:{type:'string'},url:{type:'string'},text:{type:'string'},
  format:str,
  desired:{type:'boolean'},enter:{type:'boolean'},
  button:str,double:{type:'boolean'},dx:{type:'integer'},dy:{type:'integer'},
  direction:fieldsOf('scroll').direction,amount:{type:'integer'},
  action:str,tabId:str,times:int,
  untilText:{type:'string'},
  // The rare allowOffscreen, background, find, hold, newTab, optional, output and verify are left out
  // here to save room, as are the values of format and button, the check of repeat, option, which is
  // the same as value, role, which is the same as type, and multiline, which a line break implies.
  // The engine still takes them. Advertised only while the macro engine accepts them too.
  stableFrames:fieldsOf('reflex').stableFrames,
  icon:str,
  visualFallback:bool,
  frame:{type:'integer'},points:{type:'array',items:{type:'array',items:{type:'integer'}}},x:{type:'integer'},y:{type:'integer'},
  // A shot takes true. A watch takes a time in ms.
  som:bool,settle:{anyOf:[bool,int]},diff:fieldsOf('shot').diff,diffPad:int,mark:int,gapMs:int,
  draw:{type:'string',description:'ink: E cx,cy rx,ry; L x,y x,y. Also A B H M P R.'},shapes:options,
  test:{type:'object'},maxIterations:int,body:nested,then:nested,else:nested,checks:nested,dialog:str,stableMs:int,maxMs:int,
  color:str,within:str,tol:int,unique:bool,region,options,
  when:{type:'object'},repeat:{type:'object',properties:{times:{type:'integer',maximum:25}}}
}}
const checkSchema=macroSchema.properties.verify.items
// The engine checks the full nested schemas, ranges and field combinations.
const [shotFlag,{properties:shotFields}]=macroSchema.properties.shot.anyOf
const plain=field=>field.type==='integer'?int:field.type==='array'?region:field
const plainShot={type:'object',properties:Object.fromEntries(Object.entries(shotFields).map(([k,v])=>[k,plain(v)]))}
// autoStart is listed once, beside macro.
const {autoStart:_,...macroFields}=macroSchema.properties
const frontierMacroSchema={type:'object',additionalProperties:false,properties:{...macroFields,
  window:int,pid:int,ms:int,titlePattern:str,includeText:bool,allowLocalFara:bool,returnUi:bool,dismiss:{type:'array',items:str},
  // A check also takes the ms, format, region and options of an assert step.
  verify:{type:'array',items:{type:'object',properties:{type:checkSchema.properties.type,value:str,name:str,control:int},required:checkSchema.required}},
  shot:{anyOf:[shotFlag,plainShot]},
  filter:str,fresh:bool,vjit:{type:'object'},uiRegion:region,cdpUrl:str,delta:bool,
  steps:{type:'array',maxItems:macroSchema.properties.steps.maxItems,items:stepSchema,description:'Commit by exact label after verified fills, never in repeat/until/visual. Visual: ask in value, region [x,y,w,h].'}
}}
const recovery={userSaidContinue:{type:'string'},format:{type:'string',enum:['dense','json']},resume:{type:'string',description:'One-time. Omit macro.'},
  replace:{type:'object',required:['op'],description:'First step.'},
  jit:{description:'Replay: params, no steps.',anyOf:[{type:'boolean'},{type:'object',properties:{name:{type:'string'},params:{type:'object'}}}]}}
Object.assign(legacyTool.inputSchema.properties,recovery)
const envelopeFields=['session','finish','keepSession','finishOnSuccess','autoStart',...Object.keys(recovery)]
// Some clients show steps as a list of unknown, so the text alone must be enough to start.
const tool={name:'desktop',description:`SlopDive ${VERSION}. Start macro{scope:"window",steps:[{op:"open",app:"Notepad"}]} or read {pid,includeText:true,steps:[]}. Use fillForm{fields}, click{target}, assert. No rows: shot som+settle, mark. Hover or scroll with frame,x,y. Moving: reflex{color,times} within canvas. Repeat shots: diff:"auto". Web: backend:"cdp", persistent keeps logins, or cdpUrl. End with finish:true or stop. Never replay uncertain input.`,
  inputSchema:{type:'object',additionalProperties:false,required:['command'],properties:{
    command:{type:'string',enum:['macro','run','stop','status']},macro:frontierMacroSchema,
    actions:{type:'array',maxItems:64,items:{type:'object',required:['op'],properties:{op:actionSchema.properties.op}}},
    session:{type:'string'},finish:{type:'boolean'},keepSession:{type:'boolean'},finishOnSuccess:{type:'boolean'},autoStart:{type:'boolean'},...recovery
  }}}

// Static syntax, never instructions derived from a title or screen text. Offer
// only once per session, including when the first image follows a window lookup.
function shortcuts(m,r) {
  if(r.inspection && !m.guided && !r.error && !r.skipped && !r.stopped) {
    m.guided=true
    r.shortcuts='Names only. Target every key.'
    return
  }
  if (!r.shot?.data || r.error || r.skipped || r.stopped || r.live || !r.shot.window) return
  if (r.shot.guide==='after-effects' && !m.ae) {
    m.ae=m.guided=true
    r.shortcuts={
      app:'After Effects', use:'Examples only. Use the latest parent frame and verify each result.',
      newCompWithFiles:['multi 450 ctrl+i Import File|FOLDER|FILE1|FILE2','peek 1440','key ctrl+n','dialog Composition Settings','viewDialog'],
      fitWidthAndModes:['select Xname Y1,Y2,Y3','key alt+home','key ctrl+alt+shift+h','ready 150','key ctrl+shift+a','menus Xmode Y1 LABEL|Y2 LABEL|Y3 LABEL','shot'],
      verify:'Alt+Home only for requested zero starts. Check In and exact menu labels.'
    }
  }
}
// Only trim the MCP presentation, after metering. Preserve raw controller
// results, all failures, unknown state and the IDs required for guarded input.
function compactSuccess(r) {
  if(r.error || r.skipped || r.rejected || (r.stopped && r.stopped!=='finished')) return
  if(r.shot?.guide===null) delete r.shot.guide
  if(Array.isArray(r.controls)) for(const c of r.controls) {
    if(c.x!==undefined && c.y!==undefined) delete c.bounds
    if(c.focused===false) delete c.focused
    if(c.toggle===null) delete c.toggle
    if(c.selected===null) delete c.selected
  }
  if(r.shot && Array.isArray(r.controls) && r.shot.window===r.foreground) {
    // Look has one verified foreground client. All geometry is in its JPEG.
    delete r.foreground
    delete r.shot.bounds
    delete r.displays
    delete r.idleSeconds
  }
  if(r.results?.length===0) delete r.results
  for(const result of r.results??[]) {
    if(result?.hint===null) delete result.hint
    if(result?.popup===null) delete result.popup
    if(Array.isArray(result?.controls)) for(const c of result.controls) {
      // Regular ui retains the original physical centers and usable IDs.
      // The new full physical rectangles are for look's projection only.
      if(c.x!==undefined && c.y!==undefined) delete c.bounds
      if(c.focused===false) delete c.focused
      if(c.toggle===null) delete c.toggle
      if(c.selected===null) delete c.selected
    }
  }
  if(r.objective) {
    delete r.objective.steps
    delete r.objective.retries
    delete r.objective.checks
    delete r.objective.ms
  }
  if(r.timing) {
    for(const k of ['plans','afterImageMs','flows','flowSteps','flowInputs','objectives','objectiveSteps',
      'objectiveInputs','objectiveChecks','objectiveBatches','shapes','drawingInputs','crops','overlapMs'])
      if(r.timing[k]===0 && !(k==='objectiveInputs' && r.timing.objectives)) delete r.timing[k]
  }
}
// The final totals of a released session, shared by @timing and status.
const timingKeys=['sessionMs','slopMs','betweenMs','requests','actions','images']
const totals=t=>Object.fromEntries(timingKeys.map(k=>[k,Math.max(0,Math.round(Number(t[k])||0))]))
const timed=r=>Number.isFinite(r.timing?.sessionMs)
function content(r,full=false) {
  if(!full) compactSuccess(r)
  const blocks = []
  if (r.history) for (const item of r.history) {
    blocks.push({type:'image',mimeType:'image/jpeg',data:item.data})
    delete item.data
  }
  for (const key of ['peek','preview','shot']) if (r[key]?.data) {
    const {data,mimeType='image/jpeg',...meta} = r[key]
    r[key] = meta
    blocks.push({type:'image',mimeType,data})
  }
  if (r.stopped && r.stopped !== 'finished') r.instruction = (control.haltNote ?? 'Control ended. Halt this task. Do not restart or switch input tools.')+(r.browserCleanup ? ' '+r.instruction : '')
  let text
  if(!full && typeof r.dense==='string') {
    // Only the header carries opaque tokens. Consume complete quoted spans
    // so a title containing 'session=' cannot opt itself out of redaction.
    const [header,...rows]=r.dense.split('\n')
    const safe=header.replace(/(?:session|resume)="[a-zA-Z0-9_-]+"|"(?:\\.|[^"\\])*"/g,
      part=>part.startsWith('"')?redactCard('dense',part):part)
    // The formatter runs before this request is metered. Its own timing row
    // gives way to the final totals. Page text can never start a row with @.
    text=[safe,...rows.filter(line=>!timed(r) || !line.startsWith('@timing ')).map(line=>redactCard('dense',line)),
      ...(timed(r)?[formatTiming(totals(r.timing))]:[])].join('\n')
  } else text=JSON.stringify(r,redactCard)
  blocks.unshift({type:'text',text})
  return {content:blocks,isError:Boolean(r.error || r.rejected || r.skipped || r.ok===false || (r.stopped && r.stopped !== 'finished'))}
}
// The engine suggests the closest macro field. An envelope field that was put
// inside macro needs a different correction.
function macroErrorHint(r) {
  const field=r?.code==='UNKNOWN_FIELD' && /^macro\.(\w+)$/.exec(r.path)?.[1]
  if(field && envelopeFields.includes(field)) {
    const tip='Put "'+field+'" beside "macro", not inside it. Example: '+macroExample
    r.hint=tip
    if(typeof r.error==='string' && !r.error.includes('Example:')) {
      r.error=r.error.includes('beside "macro"') ? r.error+' Example: '+macroExample : r.error.replace(/\.?$/,'. '+tip)
    }
  }
}
// Monotonic, per-session counters only. No screenshots, text, or event log.
// Gaps include transport, scheduling and human or model time.
let inFlight, inFlightAbort, meter, background
function measure(args,r,started) {
  const now=performance.now()
  if ((args.command==='start' || args.command==='open' || (args.command==='macro' && !args.session)) && r.session)
    meter={id:r.session,start:started,last:started,between:0,requests:0,plans:0,actions:0,bytes:0,images:0,
      shapes:0,drawingInputs:0,crops:0,overlapMs:0,afterImageMs:0,flows:0,flowSteps:0,flowInputs:0,
      objectives:0,objectiveSteps:0,objectiveInputs:0,objectiveChecks:0,objectiveBatches:0}
  if (!meter || (r.session??args.session)!==meter.id) return
  const m=meter
  shortcuts(m,r)
  const gap=Math.max(0,started-m.last)
  if(m.awaitingReview) m.hybrid.reviewGapMs+=Math.round(gap)
  m.awaitingReview=!!r.task?.handoff
  const overlap=Math.min(gap,r.overlapMs??0)
  m.between+=gap-overlap
  m.overlapMs+=overlap
  if (m.lastImage) m.afterImageMs+=gap
  m.lastImage=!!(r.shot?.data || r.preview?.data || r.peek?.data)
  m.shapes+=r.drawing?.completedShapes??0
  m.drawingInputs+=r.drawing?.inputs??0
  if (r.flow) {m.flows++;m.flowSteps+=r.flow.steps.length;m.flowInputs+=r.flow.inputs}
  if (r.objective) {
    m.objectives++
    m.objectiveSteps+=r.completed
    m.objectiveInputs+=r.objective.inputs
    m.objectiveChecks+=r.objective.checks
    m.objectiveBatches+=r.objective.batches??0
  }
  if (r.preview?.data) {m.images++;m.crops++}
  m.last=now
  m.requests++
  if (args.plan!==undefined) m.plans++
  m.actions+=r.stepsExecuted??r.completed??0
  if(r.task?.mode==='hybrid'){
    const h=m.hybrid??={plans:0,localCalls:0,verified:0,handoffs:0,modelMs:0,localMs:0,reviewGapMs:0,corrections:0}
    h.localMs+=r.task.ms
    if(r.task.localRecoveries) h.localRecoveries=(h.localRecoveries??0)+r.task.localRecoveries
    if(args.correction)h.corrections++
    h.plans++
    h.localCalls+=r.task.turns
    h.verified+=r.task.verified
    h.modelMs+=r.task.modelMs
    if(r.task.handoff) h.handoffs++
  }
  m.bytes+=Buffer.byteLength(JSON.stringify(args))
  if (r.peek?.data) m.images++
  if (r.shot?.data) m.images++
  m.images+=r.history?.length??0
  if (r.stopped) {
    const sessionMs=Math.round(now-m.start), betweenMs=Math.round(m.between)
    r.timing={...r.timing,requests:m.requests,plans:m.plans,actions:m.actions,images:m.images,argumentBytes:m.bytes,...(m.hybrid && {hybrid:m.hybrid}),
      sessionMs,slopMs:sessionMs-betweenMs,betweenMs,afterImageMs:Math.round(m.afterImageMs),
      flows:m.flows,flowSteps:m.flowSteps,flowInputs:m.flowInputs,
      objectives:m.objectives,objectiveSteps:m.objectiveSteps,objectiveInputs:m.objectiveInputs,
      objectiveChecks:m.objectiveChecks,objectiveBatches:m.objectiveBatches,
      shapes:m.shapes,drawingInputs:m.drawingInputs,crops:m.crops,overlapMs:Math.round(m.overlapMs)}
    control.lastTiming=totals(r.timing)
    meter=undefined
  }
}
function validateMacroEnvelope(args) {
  const flags=['finish','keepSession','finishOnSuccess','autoStart']
  const extra=Object.keys(args).filter(k=>!['command','macro','vjit',...envelopeFields].includes(k))
  if(extra.length){
    const fields=extra.map(k=>JSON.stringify(k)).join('/')
    if(extra.includes('app'))
      throw Error('Put '+fields+' inside "macro". Use an open step for "app": {"command":"macro","keepSession":true,"macro":{"scope":"window","steps":[{"op":"open","app":"Notepad"}]}}')
    if(extra.every(k=>Object.hasOwn(macroSchema.properties,k)))
      throw Error('Put '+fields+' inside "macro": '+macroExample)
    throw Error('Unexpected top-level macro option '+fields+'. Example: '+macroExample)
  }
  if('format' in args && !['dense','json'].includes(args.format)) throw Error('Use format "dense" or "json".')
  if('resume' in args && (typeof args.resume!=='string' || !args.resume || !args.session)) throw Error('Use a resume ID with its retained session.')
  if('replace' in args && (!args.resume || typeof args.replace?.op!=='string')) throw Error('Use one replacement step with resume.')
  if(!args.resume && (!args.macro || typeof args.macro!=='object' || Array.isArray(args.macro)))
    throw Error('Expected a "macro" object. Example: '+macroExample)
  if('vjit' in args && (!args.vjit || typeof args.vjit!=='object' || Array.isArray(args.vjit))) throw Error('Use vjit:{"name":"grade"} with steps, or add params to replay it.')
  if('session' in args && (typeof args.session!=='string' || !args.session))throw Error('Expected an active session ID.')
  for(const key of flags)if(key in args && typeof args[key]!=='boolean')throw Error(key+' must be boolean.')
}
async function call(id, args) {
  const started=performance.now()
  let ownsGate=false
  function claim(){
    if(inFlight !== undefined)throw Error('Concurrent batches are not queued.')
    inFlight=id
    inFlightAbort=new AbortController()
    ownsGate=true
  }
  try {
    // Release comes first. No stray option of another command may keep a session open.
    if(args.command==='stop') {
      if(!control.activeSession && control.halted && !args.session) return content({stopped:control.halted})
      const stopId=args.session ?? control.activeSession
      if(typeof stopId!=='string' || !stopId) throw Error('Missing session.')
      const r=await control.stop(stopId) // Also after a session that had already ended.
      if(background?.session===stopId) background=undefined
      if(inFlight===undefined) measure({command:'stop',session:stopId},r,started)
      if(r.browserCleanup) Object.assign(r,{ok:false,instruction:'The browser of this session is not fully cleaned up. Repeat command:"stop" with this session.'})
      return content(r)
    }
    // Nothing but the user lifts a stop by the user. Not a new session, nor a retry.
    if(args.userSaidContinue!==undefined) {
      const {userSaidContinue,...rest}=args
      control.resume(userSaidContinue)
      args=rest
    }
    if(control.halted && args.command!=='status') return content({completed:0,stopped:control.halted})
    if(args.command!=='status') stopWatch.arm(Infinity)
    if(args.command==='macro'){
      claim()
      const owned=args.session===undefined && control.activeSession && background?.session!==control.activeSession ? control.activeSession : args.session
      if(background && owned===background.session)throw Error('Collect the active job before running a macro.')
      let r
      try{validateMacroEnvelope(args)}
      catch(err){r=await control.rejectMacro(owned,err,args.finish)}
      if(!r){
        const {macro,finish,keepSession,finishOnSuccess,autoStart,format,resume,replace,jit,vjit}=args
        r=await control.macro(owned,macro,{finish,keepSession,finishOnSuccess,autoStart,format:format??'dense',resume,replace,jit,...(vjit && {vjit}),signal:inFlightAbort.signal})
      }
      macroErrorHint(r)
      measure(owned===args.session ? args : {...args,session:owned},r,started)
      if(!owned && !r.session)r.timing={requests:1,actions:r.stepsExecuted??0,images:r.shot?.data?1:0,slopMs:Math.round(performance.now()-started),...r.timing}
      return content(r,args.format==='json')
    }
    // Status always returns JSON, whatever the format.
    const formatted=args.format!==undefined && args.command!=='status'
    if(args.macro!==undefined || args.resume!==undefined || args.replace!==undefined || args.jit!==undefined || args.vjit!==undefined || formatted)throw Error('Use macro options only with command macro. Example: '+macroExample)
    if(args.keepSession!==undefined)throw Error('Use boolean keepSession only with command macro. Example: '+macroExample)
    if(args.command!=='workflow' && args.workflow!==undefined)throw Error('Use workflow options only with command workflow.')
    if(args.autoStart!==undefined && (!['run','workflow'].includes(args.command) || typeof args.autoStart!=='boolean'))
      throw Error('Use boolean autoStart only with command macro, run or workflow.')
    if(args.command!=='lookup' && args.lookup!==undefined)throw Error('Use lookup options only with command lookup.')
    const objective=args.command==='objective'
    if(!objective && args.objective!==undefined) throw Error('Use objective with a session, objective and optional finish only.')
    const task=args.command==='task'
    const wf=args.command==='workflow'
    if(!task && args.correction!==undefined)
      throw Error('Use correction only with command task.')
    if(!task && !wf && args.finishOnSuccess!==undefined)
      throw Error('Use finishOnSuccess only with command task, macro or workflow.')
    if(!task && args.task!==undefined) throw Error('Use task with a session, task and optional finish only.')
    if (args.command === 'status') return content({status:control.status,...(control.halted && {paused:true,instruction:control.haltNote}),version:VERSION,...(control.lastTiming && {timing:control.lastTiming})})
    if (args.command === 'route') {
      if (args.actions || args.finish) throw Error('Route takes no desktop actions.')
      return content(route(args.routing,control.status==='active' || control.status==='stopping'))
    }
    claim()
    if(wf){
      if(!args.workflow || Object.keys(args).some(k=>!['command','session','workflow','finish','finishOnSuccess','autoStart'].includes(k)) ||
          ('session' in args && (typeof args.session!=='string' || !args.session)) ||
          (args.finish!==undefined && typeof args.finish!=='boolean') ||
          (args.finishOnSuccess!==undefined && typeof args.finishOnSuccess!=='boolean'))
        throw Error('Use workflow with workflow options and optional session, boolean finish, finishOnSuccess or autoStart.')
      const options={finish:args.finish,finishOnSuccess:args.finishOnSuccess,autoStart:args.autoStart,signal:inFlightAbort.signal}
      const r=await control.workflow(args.session,args.workflow,options)
      if(args.session)measure(args,r,started)
      else r.timing={requests:1,images:r.shot?.data?1:0,slopMs:Math.round(performance.now()-started)}
      return content(r)
    }
    if(args.command==='lookup'){
      if(!args.lookup || Object.keys(args).some(k=>!['command','session','lookup'].includes(k)) ||
          ('session' in args && (typeof args.session!=='string' || !args.session)))
        throw Error('Use lookup with its options and optionally an active session.')
      const r=await control.lookup(args.session,args.lookup)
      if(args.session)measure(args,r,started)
      else r.timing={requests:1,images:r.shot?.data?1:0,slopMs:Math.round(performance.now()-started)}
      return content(r)
    }
    if(objective && (!args.session || !args.objective ||
       Object.keys(args).some(k=>!['command','session','objective','finish'].includes(k)))) {
      const r={completed:0,error:'Use objective with a session, objective and optional finish only.',
        rejected:'No actions ran. Correct the request before retrying.'}
      // An invalid envelope still honors an explicit release for its own
      // idle session. Never interrupt an in-flight batch or a retained job.
      if(args.finish===true && args.session && !background)
        Object.assign(r,await control.stop(args.session))
      measure(args,r,started)
      return content(r)
    }
    if(task && (!args.session || (args.correction===undefined ? !args.task : args.task!==undefined) ||
       (args.finishOnSuccess!==undefined && (typeof args.finishOnSuccess!=='boolean' ||
         args.finish!==undefined || (!args.task?.hybrid && !args.correction))) ||
       Object.keys(args).some(k=>!['command','session','task','correction','finish','finishOnSuccess'].includes(k)))) {
      const r={completed:0,error:'Use task with a session, task or correction and optional finish or hybrid finishOnSuccess.',
        rejected:'No actions ran. Correct the request before retrying.'}
      if(args.finish===true && args.session && !background)
        Object.assign(r,await control.stop(args.session))
      measure(args,r,started)
      return content(r)
    }
    if(args.command==='routine') return content(await control.routine(args))
    if(Object.keys(routineFields).some(k=>Object.hasOwn(args,k)))
      throw Error('Use routine fields with command routine only.')
    const opening=args.command==='open'
    const live=args.command==='live'
    const flow=args.command==='flow'
    if (flow && (!args.flow || !args.session || Object.keys(args).some(k=>!['command','session','flow','feedback','background','finish'].includes(k))))
      throw Error('Flow requires session and flow, with optional background, feedback and finish.')
    if ((!flow && args.flow!==undefined) || (!flow && args.command!=='run' && ((!live && args.feedback!==undefined) || args.background!==undefined)) ||
        (args.background && args.finish)) throw Error('Use background with run or flow. Finish a background job on collect.')
    const draw=args.command==='draw',collect=args.command==='collect'
    if (background && args.session===background.session && args.finish && (!collect || background.job!==args.job))
      throw Error('Finish the active job with its own collect ticket or stop the session.')
    if (draw || collect) {
      const allowed=['command','session','finish',draw?'drawing':'job']
      if (!args.session || !args[draw?'drawing':'job'] || Object.keys(args).some(k=>!allowed.includes(k)) ||
          (args.drawing?.background && args.finish)) throw Error('Use draw with drawing or collect with job and a session. Finish on collect for background jobs.')
    } else if (args.drawing!==undefined || args.job!==undefined) throw Error('Drawing fields require draw or collect.')
    if (live && (!args.session || args.actions!==undefined || args.routing!==undefined))
      throw Error('Live requires a session and no actions or routing.')
    if ((!live && ['history','window','ms','react','waitFor'].some(k=>args[k]!==undefined)) ||
        (!opening && !live && (args.stream!==undefined || args.look!==undefined || args.fps!==undefined)))
      throw Error('Invalid live options for this command.')
    if (opening && (args.actions!==undefined || args.session!==undefined || args.routing!==undefined))
      throw Error('Use open with an app and optional live settings or finish.')
    if (!opening && args.app!==undefined) throw Error('Use app with command open.')
    if (args.command!=='run' && args.plan!==undefined) throw Error('Plan requires run with a session.')
    if (args.command === 'once') return content(await control.once(args.actions))
    if (!opening && !live && !flow && !objective && !task && !draw && !collect && args.command !== 'start' && args.command !== 'run') throw Error('Unknown command.')
    if (args.finish !== undefined && typeof args.finish !== 'boolean') throw Error('finish must be boolean.')
    const implicitRun=args.command==='run' && args.session===undefined
    const startingRun=implicitRun && !control.activeSession
    if(startingRun) {
      if(args.autoStart===false) throw Error('Missing session.')
      const started=await control.start()
      if(!started.session) return content(started)
      args={...args,session:started.session}
    } else if(implicitRun) args={...args,session:control.activeSession}
    let r
    try {
      r = objective ? await control.objective(args.session,args.objective)
        : task ? await control.task(args.session,args.task,args.correction)
        : flow ? await control.flow(args.session,args.flow,args)
        : draw ? await control.draw(args.session,args.drawing) : collect ? await control.collect(args.session,args.job)
        : opening ? await control.open(args.app,args) : live ? await control.live(args.session,args) : args.command === 'start'
        ? await control.start(args.actions)
        : await control.run(args.session,args.actions,args.plan,args)
    } catch (err) {
      r = {error:err.message}
    } finally {
      // Never let an invalid start or a stale token stop a different connection.
      const token = args.command === 'start' || opening ? r?.session : args.session
      const verified=args.finishOnSuccess===true && r?.task?.mode==='hybrid' && r.task.outcome==='done' &&
        r.task.verified===r.task.total && !r.task.uncertainWrite && !r.error && !r.skipped
      if ((args.finish || verified) && token && !r?.stopped) {
        const closed = await control.stop(token)
        if (r) Object.assign(r,closed)
      }
    }
    if(implicitRun && !background && args.session===control.activeSession && !r.stopped) r.session=args.session
    measure(startingRun ? {...args,command:'start'} : args,r,started)
    if (r.job && r.collect) background={id,session:args.session,job:r.job}
    else if (r.stopped || r.session || (collect && background?.job===args.job && background.session===args.session)) background=undefined
    if (r.stopped) delete r.session
    return content(r)
  } catch (err) {
    return content({error:err.message})
  } finally {
    if (ownsGate) { inFlight = undefined; inFlightAbort = undefined }
    // The agent may think for a while before its next call. Keep listening for Escape.
    if(control.halted) stopWatch.close()
    else if(inFlight===undefined && args.command!=='status' && (args.command!=='stop' || stopWatch.active))
      stopWatch.arm(args.finish===true || args.command==='stop' ? 30_000 : undefined)
  }
}
function send(obj) { process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...obj}).replace(/\u2028/g,'\\u2028').replace(/\u2029/g,'\\u2029')+'\n') }
async function receive(line) {
  let msg
  try { msg = JSON.parse(line) } catch {
    send({id:null,error:{code:-32700,message:'Parse error'}})
    return
  }
  const {id,method,params={}} = msg ?? {}
  if(params===null || typeof params!=='object' || Array.isArray(params)){
    if(id!==undefined)send({id,error:{code:-32602,message:'Expected params to be a non-null object.'}})
    return
  }
  if (id === undefined) {
    if (method === 'notifications/cancelled') {
      if (inFlight !== undefined && inFlight===params.requestId) {
        inFlightAbort?.abort()
        await control.stop(undefined,true)
      }
      else if (background && background.id===params.requestId) await control.stop(background.session,true)
    }
    return
  }
  switch (method) {
    case 'initialize': {
      const versions = ['2025-11-25','2025-06-18','2025-03-26','2024-11-05']
      const protocolVersion = versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0]
      send({id,result:{protocolVersion,capabilities:{tools:{}},serverInfo:{name:'slop',version:VERSION}}})
      break
    }
    case 'ping': send({id,result:{}}); break
    case 'tools/list': send({id,result:{tools:process.env.SLOP_LEGACY==='1'?[tool,legacyTool]:[tool]}}); break
    case 'tools/call':
      if (params.name !== tool.name && !(process.env.SLOP_LEGACY==='1' && params.name===legacyTool.name)) send({id,error:{code:-32602,message:'Unknown tool'}})
      else send({id,result:await call(id,params.arguments || {})})
      break
    default: send({id,error:{code:-32601,message:'Method not found'}})
  }
}
let ending = false
async function finish() {
  if (ending) return
  ending = true
  stopWatch.close()
  await control.stop()
  // Let outstanding loopback fetch handles drain on Windows. Synchronous
  // exit during undici cleanup can double-close a libuv async handle.
  process.stdin.pause()
  process.exitCode=0
  setTimeout(()=>process.exit(0),1500).unref()
}
onJsonLines(process.stdin,line=>{ if(!ending) receive(line).catch(finish) },finish)
process.stdout.on('error',finish)
process.on('SIGINT',finish)
process.on('SIGTERM',finish)
