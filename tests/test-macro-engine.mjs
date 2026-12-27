import assert from 'node:assert/strict'
import test from 'node:test'
import {Controller,validate,snapshot,staleFeedback} from '../scripts/controller.mjs'
import {macroSchema,executeMacro,compileMacro,redactCard} from '../scripts/macro.mjs'
import {buildWebSurface} from '../scripts/web-surface.mjs'
import childProcess from 'node:child_process'
import {syncBuiltinESMExports} from 'node:module'

const button={type:'Button',name:'Save',x:10,y:15}
const edit={type:'Edit',name:'Email',value:'',x:5,y:10}
const click={op:'click',name:'Save'}
const fill={op:'fill',target:'Email',text:'abc'}
const path='C:\\work\\a b.txt'
const picker={op:'filePick',path,trigger:'Select files',ms:150}
function fixture(rows=[button]) {
  let next=0
  const assign=items=>items.map(c=>({...c,control:++next}))
  const f={calls:[],rows:assign(rows),fg:10,closed:0,reads:0,scans:0,dialog:assign([
    {...edit,name:'File name:',value:undefined},{...button,name:'Open'}
  ])}
  f.actions=op=>f.calls.flat().filter(a=>a.op===op)
  f.reader={read:async(view,c)=>{ f.reads++; return f.read?.(view,c) },close:()=>f.closed++}
  f.controller={async run(session,actions) {
    assert.equal(session,'session')
    validate(actions)
    f.calls.push(actions)
    const early=f.before?.(actions)
    if(early) return early
    const results=[]
    let shot
    for(const a of actions) {
      const win=a.window
      const rows=win===20?f.dialog:f.rows
      const c=rows.find(c=>c.control===a.control)
      if(a.control) assert.ok(c,'stale control '+a.control)
      let result={}
      switch(a.op) {
        case 'windows': result=f.windows??[{window:10,pid:7,title:'My Editor'},{window:20,pid:7,title:'Open'}]; break
        case 'launch': result={pid:7}; break
        case 'focus': f.fg=win; break
        case 'state':
          result={window:win,active:f.fg===win,pid:7,title:f.title,popup:win===10 && f.fg===20 && !f.noPopup?{window:20,pid:7,className:'#32770'}:null}
          break
        case 'settle':
          if(!f.native) return {completed:0,error:'unsupported'}
          for(const row of rows) row.control=++next
          result={settled:true,state:{window:win,pid:7,active:f.fg===win},ui:{window:win,controls:structuredClone(rows)}}
          break
        case 'value':
          if(!f.native) return {completed:0,error:'unsupported'}
          result={window:win,control:c.control,value:f.fullValue??c.value}
          break
        case 'setValue':
          if(!f.native) return {completed:0,error:'unsupported'}
          c.value=a.text
          result={window:win,control:c.control,value:c.value}
          break
        case 'ui':
          if(!a.control) {
            f.scans++
            f.onScan?.(rows)
            for(const row of rows) row.control=++next
          }
          result={window:win,controls:structuredClone(a.control?[c]:rows),partial:!!f.partial}
          break
        case 'click':
          if(a.frame) break
          f.onClick?.(c,win)
          if(c.name==='Select files') f.fg=20
          if(!f.blockToggle && c.toggle) c.toggle=c.toggle==='On'?'Off':'On'
          if(!f.blockToggle && typeof c.selected==='boolean') c.selected=!c.selected
          break
        case 'key':
          if(c?.type==='Document' && ['enter','tab'].includes(a.keys)) c.value+=a.keys==='enter'?'\n':'\t'
          if(a.keys==='escape' && win===20) f.fg=10
          if(a.keys==='enter' && win===20 && !f.stuck) f.fg=10
          if(a.keys==='backspace' && win!==20) c.value=''
          if(a.keys==='ctrl+end') f.append=true
          if(a.keys==='ctrl+a') f.append=false
          break
        case 'pasteText': c.value+=a.text; break
        case 'text':
          if(!f.hidden && win!==20) c.value=(f.append || c.type==='Document'?c.value:'')+(f.truncate?a.text.slice(0,-1):a.text)
          if(f.truncate) f.truncate--
          break
        case 'filePick': f.fg=10; result={closed:true}; break
        case 'shot':
          shot={window:win,frame:11,width:301,height:205,data:'anBlZw=='}
          if(a.png) result.png='capture.png'
          if(a.copyToClipboard) result.clipboardCopied=true
          break
        case 'scrollIntoView': c.offscreen=false; break
        case 'selectItem': return {completed:0,error:'SelectionItemPattern unavailable'}
        case 'move': case 'wait': case 'scroll': break
        default: assert.fail('unexpected '+a.op)
      }
      results.push(result)
    }
    return {foreground:f.fg,completed:actions.length,results,shot}
  }}
  f.exec=(steps,spec={},options={})=>executeMacro(f.controller,'session',{window:10,steps,...spec},
    {reader:f.reader,playbook:false,ensureLocalModel:async()=>({ok:false}),...options})
  return f
}
function success(r) { assert.equal(r.ok,true,r.error); assert.equal(r.verified,true) }

test('schema, preflight and operation limits prevent partial input',async()=>{
  assert.equal(macroSchema.properties.steps.maxItems,64)
  assert.equal(macroSchema.properties.ms.maximum,300000)
  const f=fixture()
  for(const steps of [Array(65).fill(click),[click,{op:'unknown'}],[click,{op:'key',keys:'bad key'}],
    [{op:'fill',name:'X'}],[{op:'toggle',target:'X'}],[{op:'filePick',files:['relative']}],
    [{op:'waitFor'}],[{op:'scroll',direction:'sideways'}],[{op:'assert',type:'fieldEquals',value:''}]])
    assert.equal((await f.exec(steps)).ok,false)
  for(const spec of [{ms:300001},{returnUi:1},{includeText:1},{titlePattern:'['},{verify:[{type:'unknown',value:'x'}]}])
    assert.equal((await f.exec([click],spec)).ok,false)
  assert.equal(f.calls.length,0)
})
test('blank macro filters are omitted and non-strings remain invalid',()=>{
  for(const filter of ['',' \t\n']) assert.equal(compileMacro({filter}).filterRe,undefined)
  for(const filter of [0,{},null]) assert.throws(()=>compileMacro({filter}),{code:'INVALID_FIELD',path:'macro.filter'})
})
test('windows lists without selecting, focusing or scanning a window',async()=>{
  assert.throws(()=>compileMacro({op:'windows'}),{hint:/command:"run"/})
  const f=fixture()
  const r=await executeMacro(f.controller,'session',{steps:[{op:'windows'}]},{format:'dense'})
  success(r)
  assert.equal(r.foreground,10)
  assert.deepEqual(r.windows.map(w=>w.window),[10,20])
  assert.match(r.dense,/windows .*My Editor/)
  assert.deepEqual(f.calls,[[{op:'windows'}]])
})
test('a missing title suggests the literal installed app, without launching it',async()=>{
  const f=fixture()
  const r=await executeMacro(f.controller,'session',{steps:[],titlePattern:'Spotify'})
  assert.match(r.error,/No matching window.*"op":"open","app":"Spotify"/)
  assert.equal(f.actions('open').length,0)
  for(const app of ['Spotify','Roblox Studio','DaVinci Resolve','Resolve']) compileMacro({steps:[{op:'open',app}]})
})
test('macro normalizes common field aliases and rejects conflicts',()=>{
  const {steps}=compileMacro({steps:[{op:'key',key:'ctrl+o'},{op:'waitStable',ms:900},{op:'shot',width:800}],shot:{maxWidth:900}})
  assert.deepEqual([steps[0].keys,steps[1].maxMs,steps[2].max,steps[3].max],['ctrl+o',900,800,900])
  for(const step of [{op:'key',keys:'tab',key:'enter'},{op:'shot',width:800,max:900},{op:'waitStable',ms:400,maxMs:600}])
    assert.throws(()=>compileMacro({steps:[step]}),/Conflicting/)
})
test('empty steps inspect an omitted untitled foreground without stealing focus or ignoring filters',async()=>{
  const f=fixture()
  f.windows=[]
  f.title=''
  const inspect=spec=>executeMacro(f.controller,'session',{steps:[],...spec})
  const r=await inspect()
  success(r)
  assert.equal(r.window,10)
  assert.equal(r.controls[0].name,'Save')
  for(const filter of [{pid:8},{titlePattern:'Editor'}])
    assert.match((await inspect(filter)).error,/No matching window/)
  f.before=([a])=>{ if(a.op==='state') f.fg=20 }
  assert.match((await inspect()).error,/No matching window/)
  assert.equal(f.actions('focus').length,0)
})
test('empty steps inspect cleanly with regex filter and report owned popups',async()=>{
  const f=fixture([{...button,name:'Publish Campaign'},{...button,control:4,name:'Adblock Extension'},{...edit,name:'Lifetime budget'}])
  const r=await f.exec([],{filter:'/publish|budget/i'})
  success(r)
  assert.equal(r.stepsExecuted,0)
  assert.deepEqual(r.controls.map(c=>c.name),['Publish Campaign','Lifetime budget'])
  f.fg=20
  const p=await f.exec([])
  assert.equal(p.ok,false)
  assert.equal(p.popup.window,20)
  assert.match(p.error,/Owned popup opened \(window 20\)/)
})
const frameClick={op:'click',frame:9,x:15,y:30}, pause={op:'wait',ms:1}
function frameDialog(rows=[],patch={},app='Editor') {
  const f=fixture([])
  f.windows=[{window:10,pid:7,app,title:'Editor'},{window:20,pid:7,app,title:'Options'}]
  f.dialog=rows
  f.before=actions=>{
    // The helper refuses a point in a window that is no longer in front.
    if(actions[0].op==='click' && actions[0].window===10) {
      if(f.fg===20) return {completed:0,foreground:20,error:'Focus changed.'}
      f.fg=20
    }
    if(f.fg===20 && actions.some(a=>a.op==='state' && a.window===10)) {
      const popup={window:20,pid:7,title:'Options',className:'#32770',...patch}
      return {completed:actions.length,foreground:f.fg,results:actions.map(a=>a.op==='state'?
        {window:10,pid:7,active:false,popup}:a.op==='ui'?{window:10,controls:[]}:{})}
    }
  }
  return f
}
test('owned dialog after frame input answers with its rows or one settled frame',async()=>{
  for(const tail of [[],[pause,pause],[{op:'shot'}],[pause,{op:'shot'}]]) {
    const f=frameDialog(), r=await f.exec([frameClick,...tail],{pid:7})
    success(r)
    assert.equal(r.window,20)
    assert.equal(r.title,'Options')
    assert.match(r.hint,/window 20/)
    assert.equal(r.stepsExecuted,1+tail.length)
    assert.equal(r.shot.window,20)
    // A picture right behind the click can still catch the parent. Then the dialog gets its own.
    assert.deepEqual(f.actions('shot').map(a=>a.window),tail.length===1 ? [10,20] : [20])
    if(tail.at(-1)?.op!=='shot') assert.equal(f.actions('shot')[0].settle,true)
    assert.equal(f.actions('click').length,1)
    assert.equal(f.actions('focus').length,0)
  }
  const f=frameDialog([button]), r=await f.exec([frameClick,pause,pause],{pid:7})
  success(r)
  assert.equal(r.controls[0].name,'Save')
  assert.equal(f.actions('shot').length,0)
  const quiet=frameDialog(), q=await quiet.exec([frameClick,pause,pause],{pid:7,returnUi:false})
  success(q)
  assert.equal(q.window,20)
  assert.equal(quiet.actions('shot').length,0)
})
test('owned dialog appearing during a settled shot replaces the parent picture',async()=>{
  const f=frameDialog(), before=f.before
  f.before=actions=>{
    if(actions[0].op==='click') return
    if(actions[0].op==='shot' && actions[0].window===10) {
      f.fg=20
      return {completed:0,error:'Window changed during settle.'}
    }
    return before(actions)
  }
  const r=await f.exec([frameClick,{op:'shot',settle:true}],{pid:7,returnUi:false},{format:'dense'})
  success(r)
  assert.match(r.dense,/^@w20 "Options".*ok=1.*frame=11/)
  assert.equal(r.shot.window,20)
  assert.equal(f.actions('click').length,1)
})
test('points meant for the parent never land in its dialog, and steps by name or key go on in it',async()=>{
  for(const waits of [[],[pause]]) {
    const f=frameDialog(), r=await f.exec([frameClick,...waits,frameClick,pause],{pid:7})
    assert.equal(r.ok,false)
    assert.equal(r.failedAt,1+waits.length)
    assert.ok(f.actions('click').every(a=>a.window===10))
    if(waits.length) {
      assert.equal(r.window,20)
      assert.equal(r.popup.window,20)
      assert.deepEqual(r.remaining,['click','wait'])
      assert.equal(r.resumeId,undefined)
      assert.equal(r.shot.window,20)
    }
    const named=frameDialog([button]), n=await named.exec([frameClick,...waits,click],{pid:7})
    success(n)
    assert.deepEqual(named.actions('click').map(a=>a.window),[10,20])
    // Enter still needs a dialog that names no commit.
    const enter=frameDialog([{...button,name:'Delete'}]), e=await enter.exec([frameClick,...waits,{op:'key',keys:'enter'}],{pid:7})
    assert.equal(e.ok,false)
    assert.equal(enter.actions('key').length,0)
  }
})
test('foreign, protected and browser popups stop before any dialog action',async()=>{
  for(const [patch,app] of [[{pid:8}],[{title:'Windows Security'}],[{title:'User Account Control'}],
    [{className:'Chrome_WidgetWin_1'}],[{},'chrome'],[{},'consent']]) {
    const f=frameDialog([],patch,app), r=await f.exec([frameClick,pause,pause],{pid:7})
    assert.equal(r.ok,false,JSON.stringify({patch,app}))
    assert.equal(r.window,10)
    assert.equal(f.calls.flat().some(a=>a.window===20),false)
    assert.equal(f.actions('shot').length,0)
  }
})
test('empty rows after input give one picture unless suppressed or already requested',async()=>{
  for(const [returnUi,explicit] of [[true,false],[false,false],[false,true]]) {
    const f=fixture([])
    f.windows=[{window:10,pid:7,app:'Editor',title:'Editor',bounds:{x:0,y:0,w:1200,h:800}}]
    const r=await f.exec([frameClick,pause,...explicit?[{op:'shot'}]:[]],{pid:7,returnUi})
    success(r)
    assert.equal(f.actions('shot').length,Number(returnUi || explicit))
    if(returnUi) assert.equal(f.actions('shot')[0].settle,true)
  }
})
test('stale screenshot refusal returns a new macro frame without replaying input',async()=>{
  for(const [returnUi,explicit] of [[true,false],[false,false],[false,true]]) {
    const f=fixture()
    f.before=([a])=>a.op==='click'?{completed:0,error:'Stale screenshot. Inspect a fresh window shot.'}:null
    const r=await f.exec([frameClick,...explicit?[{op:'shot'}]:[]],{pid:7,returnUi})
    assert.equal(r.ok,false)
    assert.match(r.error,/Stale screenshot/)
    assert.equal(r.completed,0)
    assert.equal(r.shot?.frame,returnUi || explicit?11:undefined)
    assert.equal(f.actions('click').length,1)
  }
})
test('stale run feedback is a single PID-guarded read after a definite refusal',async()=>{
  const result={completed:0,error:'Stale screenshot.'}, frame={window:10,frame:9}, target={window:10,pid:7}, calls=[]
  const send=async actions=>{
    calls.push(actions)
    return {completed:1,foreground:10,shot:{window:10,frame:12,data:'anBlZw=='}}
  }
  const r=await staleFeedback(result,[frameClick],frame,target,send)
  assert.equal(r.error,result.error)
  assert.equal(r.completed,0)
  assert.equal(r.shot.frame,12)
  for(const patch of [{attempted:true},{uncertain:true},{completed:1},{displayReset:true},{stopped:true}])
    await staleFeedback({...result,...patch},[frameClick],frame,target,send)
  await staleFeedback(result,[frameClick],frame,{window:20,pid:7},send)
  // An older number is only a slip: the latest picture is still good.
  await staleFeedback(result,[{...frameClick,frame:8}],frame,target,send)
  assert.deepEqual(calls,[[{op:'shot',window:10,taskPid:7,crop:'client',max:1024}]])
})
test('compact UI caps short text, preserves interactive controls and keeps full internal verification',async()=>{
  const paragraph='P'.repeat(65), heading='H'.repeat(64)
  const statuses=Array.from({length:16},(_,i)=>({type:'Text',name:'Status '+i}))
  const types=['Button','Edit','ComboBox','CheckBox','RadioButton','Hyperlink','TabItem','MenuItem',
    'ListItem','Slider','Spinner','SplitButton','Switch','TreeItem','DataItem','Document','Window','Dialog']
  const f=fixture([{type:'Text',name:paragraph},{type:'Text',name:heading},...statuses,
    ...types.map(type=>({type,name:type})),{type:'Pane',name:'Panel'},
    {...button,offscreen:true},{...edit,password:true},{...edit,isPassword:true,offscreen:true}])
  const compact=await f.exec([],{verify:[{type:'anyTextIncludes',value:paragraph}]})
  success(compact)
  assert.deepEqual(compact.controls.map(c=>c.name),[heading,...statuses.slice(0,14).map(c=>c.name),...types,'Save'])
  const full=await f.exec([],{includeText:true})
  success(full)
  assert.deepEqual(full.controls.map(c=>c.name),[paragraph,heading,...statuses.map(c=>c.name),...types,'Panel','Save'])
  const filtered=await f.exec([],{filter:'/^P{65}$|Status 15|Save|Email/i'})
  success(filtered)
  assert.deepEqual(filtered.controls.map(c=>c.name),[paragraph,'Status 15','Save'])
})
test('first scan exposes up to 60 named enabled offscreen controls and preserves visible rows',async()=>{
  const hidden={...edit,offscreen:true}
  const fields=['Card number','Expiration date','CVC','Cardholder name',...Array.from({length:55},(_,i)=>'Field '+i)]
  const f=fixture([
    ...['Text','Image','Group','Window','Dialog','Document'].map(type=>({...hidden,type,name:type})),
    {...hidden,name:'  '},{...hidden,enabled:false},{...hidden,disabled:true},{...hidden,password:true},
    ...fields.map(name=>({...hidden,name})),{...button,name:'Place Order',offscreen:true},
    {...hidden,name:'Overflow'},button
  ])
  const r=await f.exec([])
  success(r)
  assert.equal(f.scans,1)
  assert.deepEqual(r.controls.map(c=>c.name),[...fields,'Place Order','Save'])
  assert.ok(r.controls.slice(0,60).every(c=>c.offscreen===true))
  assert.deepEqual((await f.exec([],{filter:'/^Overflow$/i'})).controls.map(c=>c.name),['Overflow'])
})
test('includeText keeps prices, availability and controls in order, trimming consecutive duplicates only',async()=>{
  const text=name=>({type:'Text',name,offscreen:true})
  const f=fixture([{type:'Text',name:'  Products  '},{...button,name:'Apples',offscreen:true},
    text('  $2.50 '),text('$2.50'),text(' \n '),text('In stock'),{...button,name:'In stock'},
    {...text('Secret'),password:true},{...text('Decorative'),type:'Image'},
    {...button,name:'Oranges',offscreen:true},text('$2.50'),text('Sold out')])
  const compact=await f.exec([])
  success(compact)
  assert.deepEqual(compact.controls.map(c=>c.name),['Products','Apples','In stock','Oranges'])
  assert.equal('includeText' in f.actions('ui')[0],false)
  const full=await f.exec([],{includeText:true})
  success(full)
  assert.deepEqual(full.controls.map(c=>c.name),['Products','Apples','$2.50','In stock','In stock','Oranges','$2.50','Sold out'])
  assert.ok(full.controls[2].offscreen)
  assert.ok(full.controls.every(c=>!Object.values(c).includes(undefined)))
  const filtered=await f.exec([],{includeText:true,filter:'/2[.]50/i'})
  success(filtered)
  assert.deepEqual(filtered.controls.map(c=>c.name),['$2.50','$2.50','$2.50'])
})
test('includeText caps offscreen rows at 220 after deduplication without hiding later visible items',async()=>{
  const rows=Array.from({length:222},(_,i)=>({type:'Text',name:'Price '+i,offscreen:true}))
  const f=fixture([rows[0],...rows,button])
  const r=await f.exec([],{includeText:true})
  success(r)
  assert.deepEqual(r.controls.map(c=>c.name),[...rows.slice(0,220).map(c=>c.name),'Save'])
})
test('includeText reaches broad UI and settle only on capable controllers',async()=>{
  for(const flags of [{},{supportsV43:false},{supportsIncludeText:false}]) {
    const f=fixture()
    f.native=true
    Object.assign(f.controller,flags)
    success(await f.exec([{op:'click',control:1}],{includeText:true}))
    const [target,...broad]=f.actions('ui')
    assert.equal(target.control,1)
    assert.equal('includeText' in target,false)
    assert.ok(broad.length)
    if(flags.supportsV43!==false) assert.ok(f.actions('settle').length)
    for(const a of [...broad,...f.actions('settle')]) {
      if(flags.supportsV43===false || flags.supportsIncludeText===false) assert.equal('includeText' in a,false)
      else assert.equal(a.includeText,true)
    }
  }
})
test('broad page scans request 500 rows and absence checks account for offscreen matches',async()=>{
  const f=fixture([...Array.from({length:100},(_,i)=>({...button,name:'Action '+i})),{...edit,offscreen:true}])
  f.before=([,a])=>{ if(a?.op==='ui') f.partial=f.rows.length>(a.limit??60) }
  const wait={op:'waitFor',target:'Got it',absent:true,ms:50}
  const r=await f.exec([wait])
  success(r)
  assert.equal(r.partial,false)
  assert.equal(r.controls.length,101)
  assert.equal(f.actions('ui')[0].limit,500)
  f.rows.at(-1).name='Got it'
  assert.equal((await f.exec([wait])).ok,false)
  f.rows.at(-1).name='Other'
  f.rows.push(...Array.from({length:400},()=>({...button})))
  assert.equal((await f.exec([wait])).ok,false)
})
test('resolve by pid and title, focus, fuzzy UIA, compact output and all assertions',async()=>{
  const f=fixture([{...button,name:'Save changes now'},edit,{...edit,password:true,value:'secret'}])
  const r=await executeMacro(f.controller,'session',{pid:7,titlePattern:'editor$',steps:[
    {op:'click',target:'save changes',role:'Button'}, {...fill,role:'textbox'},
    {op:'assert',type:'titleIncludes',value:'EDITOR'}],verify:[
      {type:'controlExists',value:'Email'},{type:'controlAbsent',value:'Error'},
      {type:'fieldEquals',name:'Email',value:'abc'},{type:'anyTextIncludes',value:'bc'}
    ]},{reader:f.reader,playbook:false})
  success(r)
  assert.equal(r.window,10); assert.equal(r.title,'My Editor'); assert.equal(r.session,'session')
  assert.equal(r.stepsExecuted,3); assert.equal(r.uiaDirectHits,2); assert.equal(r.faraGroundCalls,0)
  assert.equal(f.actions('focus').length,1); assert.equal(r.controls.length,2)
  assert.equal(r.controls[1].value,'abc'); assert.equal(r.partial,false)
  assert.equal(f.actions('click')[1].editOnly,true); assert.equal(f.reads,0)
})
test('ComboBox uses plain click and one repair before Enter with fresh ID',async()=>{
  const f=fixture([{...edit,type:'ComboBox'}]); f.truncate=1
  const r=await f.exec([{...fill,enter:true,type:'ComboBox'}])
  success(r); assert.equal(r.repairs,1)
  assert.ok(f.actions('click').every(a=>!('editOnly' in a)))
  assert.deepEqual(f.actions('key').map(a=>a.keys),['ctrl+a','ctrl+a','backspace','enter'])
  assert.ok(f.actions('key').at(-1).control>f.actions('text').at(-1).control)
})
test('persistent mismatch never submits',async()=>{
  const f=fixture([edit]); f.truncate=2
  const r=await f.exec([{...fill,enter:true},click])
  assert.equal(r.ok,false); assert.equal(r.repairs,1); assert.equal(r.failedAt,0)
  assert.equal(f.actions('text').length,2); assert.ok(!f.actions('key').some(a=>a.keys==='enter'))
})
test('appends, clears and supports disabled read-back',async()=>{
  const f=fixture([{...edit,value:'old'}])
  success(await f.exec([{...fill,replace:false},{op:'assert',type:'fieldEquals',name:'Email',value:'oldabc'},
    {...fill,text:''},{...fill,verify:false}],{returnUi:false}))
  assert.equal(f.actions('key')[0].keys,'ctrl+end')
  assert.equal(f.reads,0)
})
test('lazy reader used for hidden values and cleaned up',async()=>{
  const f=fixture([{...edit,value:undefined}]); f.hidden=true; f.read=()=> 'abc'
  const r=await f.exec([fill],{verify:[{type:'anyTextIncludes',value:'abc'}]})
  success(r); assert.equal(f.reads,1); assert.equal(f.closed,1)
  f.read=()=>undefined
  assert.equal((await f.exec([fill])).ok,false)
})
test('toggle skips desired and verifies both selection and toggle state',async()=>{
  const f=fixture([{...button,toggle:'On'},{...button,name:'Option',selected:false}])
  const toggle={op:'toggle',name:'Save',on:true}
  success(await f.exec([toggle,{...toggle,on:false},{op:'toggle',target:'Option',desired:true}]))
  assert.equal(f.actions('click').length,2)
  f.blockToggle=true
  assert.match((await f.exec([toggle])).error,/Toggle state/)
})
test('toggle verifies a button renamed in place after one click, including a delayed rename',async()=>{
  for(const delayed of [false,true]) {
    const f=fixture([{...button,name:'Star',toggle:'Off'}])
    f.native=true
    if(delayed) {
      f.blockToggle=true
      f.onScan=([c])=>{ if(f.scans===2) Object.assign(c,{name:'Starred',toggle:'On'}) }
    } else f.onClick=c=>{ c.name='Starred' }
    const r=await f.exec([{op:'toggle',target:'Star',desired:true}])
    success(r)
    assert.equal(r.controls[0].name,'Starred')
    assert.equal(f.actions('click').length,1)
  }
})
test('toggle rename requires a unique live enabled same-type match in the desired state within 12px',async()=>{
  for(const change of [{x:button.x+13},{x:undefined},{type:'CheckBox'},{disabled:true},{offscreen:true},
    {stale:true},{toggle:'On'},{duplicate:true}]) {
    const f=fixture([{...button,name:'Star',toggle:'Off'}])
    f.native=true
    f.onClick=c=>{
      Object.assign(c,{name:'Starred'},change)
      if(change.duplicate) f.rows.push({...c,name:'Pinned',toggle:'On'})
    }
    const r=await f.exec([{op:'toggle',target:'Star',desired:true}])
    assert.match(r.error,/Cannot re-identify Button Star/)
    assert.equal(f.actions('click').length,1)
  }
})
test('click, toggle and hover prefer one exact interactive control over duplicate passive labels',async()=>{
  const target='Express Insured Shipping (2-3 business days)'
  for(const [op,type] of [['click','RadioButton'],['toggle','CheckBox'],['hover','Link']]) {
    const row={...button,name:target,selected:false}
    const f=fixture(['Text',type,'Image','Group'].map(type=>({...row,type}))); f.native=true
    let selected
    f.before=([a])=>{
      if(a.op===(op==='hover'?'move':'click')) selected=f.rows.find(c=>c.control===a.control)?.type
    }
    const r=await f.exec([{op,target,...(op==='toggle' && {desired:true})}],{allowLocalFara:false})
    success(r)
    assert.equal(r.uiaDirectHits,1)
    assert.equal(selected,type)
  }
})
test('duplicate labels respect explicit roles and keep interactive, unknown and fuzzy ties ambiguous',async()=>{
  const label={...button,type:'Text'}
  for(const other of [button,{...button,type:'RadioButton'},{...button,type:'Custom'}]) {
    const f=fixture([label,button,other])
    assert.match((await f.exec([click],{allowLocalFara:false})).error,/Ambiguous UIA target/)
    assert.equal(f.actions('click').length,0)
  }
  const f=fixture([button,label]); f.native=true
  let clicked
  f.onClick=c=>{ clicked=c.type }
  success(await f.exec([{...click,type:'Text'}]))
  assert.equal(clicked,'Text')
  const fuzzy=fixture([button,label].map(c=>({...c,name:'Save changes now'})))
  assert.match((await fuzzy.exec([{op:'click',target:'Save changes'}])).error,/Ambiguous UIA target/)
})
test('transient zero completion retries once with rebound IDs for click and fill',async()=>{
  for(const s of [click,fill]) {
    const f=fixture([button,edit])
    f.before=([a])=>a.op==='click' && f.actions('click').length===1 ? {completed:0,error:'stale'}:null
    success(await f.exec([s]))
    const clicks=f.actions('click')
    assert.equal(clicks.length,2); assert.notEqual(clicks[0].control,clicks[1].control)
  }
})
test('no third try and no replay after partial completion',async()=>{
  for(const n of [0,1]) {
    const f=fixture([edit])
    f.before=([a])=>a.op==='click'?{error:'failed',completed:n}:null
    assert.equal((await f.exec([fill])).ok,false)
    assert.equal(f.actions('click').length,n?1:2)
  }
})
test('physical stops abort input, native file picker and all follow-up scans',async()=>{
  for(const op of ['click','filePick','state']) {
    const f=fixture([button,{...button,name:'Select files'}])
    f.before=([a])=>a.op===op?{completed:0,stopped:'mouse moved'}:null
    const r=await f.exec([op==='filePick'?picker:click,click])
    assert.equal(r.ok,false); assert.equal(r.stopped,'mouse moved')
    assert.equal(f.closed,1); assert.equal(f.calls.at(-1)[0].op,op)
    if(op!=='state') assert.equal(f.actions(op).length,1)
  }
})
test('Fara only resolves ambiguous live candidates and receives no fill text',async()=>{
  const f=fixture([edit,{...edit,x:20},{...edit,enabled:false}])
  let calls=0
  const faraClient={infer:async({messages,grammar})=>{
    calls++
    assert.ok(!messages[1].content.includes('abc'))
    const {candidates}=JSON.parse(messages[1].content)
    assert.equal(candidates.length,2); assert.ok(grammar.includes('"'+candidates[1].id+'"'))
    return {raw:JSON.stringify({id:candidates[1].id})}
  }}
  const r=await f.exec([fill],{},{faraClient})
  success(r); assert.equal(calls,1); assert.equal(r.faraGroundCalls,1); assert.equal(f.rows[1].value,'abc')
  const missing=await f.exec([{...click,optional:true}],{},{faraClient})
  success(missing); assert.equal(calls,1)
})
test('disabled, offline and invalid Fara cannot select an arbitrary candidate',async()=>{
  const f=fixture([button,{...button,x:42}])
  let health=0
  const ensureLocalModel=async opts=>{health++; assert.equal(opts.autoStart,false); return {ok:false}}
  for(const allowLocalFara of [true,false]) assert.equal((await f.exec([click],{allowLocalFara},{ensureLocalModel})).ok,false)
  assert.equal(health,1)
  for(const raw of ['{"id":999}','{"id":0}','bad']) assert.equal((await f.exec([click],{},{faraClient:{infer:async()=>({raw})}})).ok,false)
  assert.equal(f.actions('click').length,0)
})
test('native file pick after trigger and no UI fallback on success',async()=>{
  const f=fixture([{...button,name:picker.trigger}])
  success(await f.exec([picker]))
  assert.deepEqual(f.actions('filePick'),[{op:'filePick',window:10,pid:7,path,ms:150}])
  assert.equal(f.actions('text').length,0)
})
test('native picker falls back on Window unavailable only before dispatch',async()=>{
  for(const attempted of [false,true]) {
    const f=fixture([{...button,name:picker.trigger}])
    f.before=([a])=>a.op==='filePick'?{completed:0,attempted,error:'Window unavailable. Refresh windows.'}:null
    const r=await f.exec([picker])
    if(attempted) assert.match(r.error,/Window unavailable/)
    else success(r)
    assert.equal(f.actions('filePick').length,1)
    assert.deepEqual(f.actions('text').map(a=>a.text),attempted?[]:[path])
    assert.equal(f.actions('key').filter(a=>a.keys==='enter').length,attempted?0:1)
  }
})
test('picker tolerates transient owner state and scan errors without resubmission',async()=>{
  const f=fixture()
  let polls=0, scans=0
  f.before=actions=>{
    if(actions[0].op!=='state' || !f.actions('filePick').length) return
    if(actions.length===1 && ++polls===1) return {completed:0,error:'Window unavailable'}
    if(actions.length===2 && ++scans===1) return {completed:1,error:'Window focus or popup changed. Inspect before continuing.'}
  }
  success(await f.exec([{op:'filePick',path},click],{pid:7}))
  assert.equal(polls,3)
  assert.equal(f.actions('filePick').length,1)
  assert.equal(f.actions('click').length,1)
  assert.equal(f.actions('text').length,0)
})
test('owned popup and foreground fallback with inaccessible Win32 value',async()=>{
  for(const noPopup of [false,true]) {
    const f=fixture([{...button,name:picker.trigger}]); f.noPopup=noPopup
    f.before=([a])=>a.op==='filePick'?{completed:0,error:'unsupported'}:null
    success(await f.exec([picker]))
    assert.equal(f.actions('text')[0].text,path); assert.equal(f.reads,1)
    const enter=f.actions('key').at(-1)
    assert.equal(enter.keys,'enter'); assert.equal(enter.window,20)
    assert.ok(enter.control>f.actions('text')[0].control)
  }
})
test('multi-file bypasses native and requires foreground restoration',async()=>{
  const f=fixture(); f.fg=20; f.stuck=true
  const r=await f.exec([{op:'filePick',files:[path,path+'2'],ms:60}])
  assert.match(r.error,/did not close/)
  assert.equal(f.actions('filePick').length,0)
  assert.equal(f.actions('text')[0].text,'"'+path+'" "'+path+'2"')
})
test('wait polls until match, supports absence, role, title and optional timeout',async()=>{
  const f=fixture([])
  f.onScan=rows=>{ if(f.scans===2) rows.push({...button}) }
  const r=await f.exec([{op:'waitFor',target:'save',role:'Button',title:'editor',ms:300},
    {op:'waitFor',name:'Nope',absent:true},{op:'waitFor',name:'Nope',ms:20,optional:true}])
  success(r); assert.equal(r.stepsExecuted,2)
  assert.equal((await f.exec([{op:'waitFor',name:'Save',absent:true,ms:20}])).ok,false)
})
test('ID selector survives UI refresh, guarded keys and frame-bound scroll',async()=>{
  const f=fixture([button,edit])
  const r=await f.exec([{op:'click',control:1},{op:'key',control:2,keys:'tab'},{op:'key',value:'escape'},
    {op:'scroll',direction:'up',amount:4},{op:'scroll',direction:'down'}],{returnUi:false})
  success(r); assert.deepEqual(r.controls,[])
  assert.equal(f.actions('key')[1].title,'My Editor')
  assert.deepEqual(f.actions('scroll').map(a=>[a.frame,a.x,a.y,a.dy]),[[11,150,102,-4],[11,150,102,3]])
})
test('scroll accepts four directions or wheel ticks and guards each repetition with a new frame',async()=>{
  const f=fixture()
  f.native=true
  let frame=10
  f.before=([a])=>a.op==='shot'?{completed:1,shot:{window:10,frame:++frame,width:301,height:205}}:null
  const r=await f.exec([{op:'scroll',direction:'up',times:6},{op:'scroll',direction:'down'},
    {op:'scroll',direction:'left',amount:4},{op:'scroll',direction:'right'},
    {op:'scroll',dy:720},{op:'scroll',dx:-3},{op:'scroll',dx:2,dy:-1,times:2}])
  success(r)
  assert.equal(r.stepsExecuted,7)
  const ticks=[...Array(6).fill([0,-3]),[0,3],[-4,0],[3,0],[0,720],[-3,0],[2,-1],[2,-1]]
  assert.deepEqual(f.actions('scroll').map(a=>[a.frame,a.x,a.y,a.dx??0,a.dy??0]),
    ticks.map(([dx,dy],i)=>[11+i,150,102,dx,dy]))
})
test('invalid scroll combinations and repeat counts fail before earlier input',async()=>{
  const f=fixture()
  for(const args of [{},{dx:0,dy:0},{dx:1001},{dy:-1001},{dy:1.5},{dy:'720'},{dy:1,amount:1},
    {direction:'up',dx:1},{direction:'down',dy:2},{dy:1,times:0},{dx:1,times:21},{dy:1,times:1.5}])
    assert.equal((await f.exec([click,{op:'scroll',...args}])).phase,'compile',JSON.stringify(args))
  assert.equal((await f.exec([click,{op:'scrollIntoView'}])).phase,'compile')
  assert.equal(f.calls.length,0)
  compileMacro({steps:[{op:'scroll',dx:-1000,dy:1000,times:20}]})
})
test('scrollIntoView accepts a name or bound ID, does nothing if visible, and never clicks',async()=>{
  for(const selector of [{target:'Email address'},{control:1}]) {
    const f=fixture([{type:'Edit',name:'Email address',offscreen:true}])
    f.native=true
    const step={op:'scrollIntoView',...selector}
    const r=await f.exec([step,step])
    success(r)
    assert.equal(r.stepsExecuted,2)
    assert.equal(f.actions('scrollIntoView').length,1)
    assert.notEqual(r.controls[0].control,f.actions('scrollIntoView')[0].control)
    assert.equal(r.controls[0].offscreen,false)
    assert.equal(f.actions('click').length,0)
  }
})
test('checkout targets wait for fresh bounds even if the first settled view still shows the label and offscreen field',async()=>{
  const target='Email address'
  for(const [step,action] of [[{op:'click',target},'click'],[{op:'fill',target,value:'abc'},'text'],
    [{op:'fillForm',fields:{[target]:'abc'}},'text'],[{op:'select',target:'Country',option:'Jordan'},'selectItem']]) {
    const name=step.target??target
    const f=fixture([{type:'Text',name,offscreen:true},{type:step.op==='select'?'ComboBox':'Edit',name,offscreen:true}])
    f.native=true
    let used
    f.before=actions=>{
      const [a]=actions
      for(const input of actions) if(input.op===action) used=f.rows.find(c=>c.control===input.control)
      if(a.op==='scrollIntoView') {
        assert.equal(a.control,f.rows[1].control)
        return {completed:1}
      }
      if(a.op==='selectItem') return {completed:1}
    }
    f.onScan=rows=>{
      if(f.scans===2) Object.assign(rows[1],{offscreen:false,x:41,y:67,value:''})
    }
    const r=await f.exec([step],{includeText:true,allowLocalFara:false})
    success(r)
    assert.equal(r.autoScrolls,1)
    assert.equal(f.actions('ui').at(-1).fresh,true)
    assert.equal(used,f.rows[1])
    assert.equal(used.y,67)
    assert.equal(f.actions(action).length,1)
    assert.notEqual(f.actions(action)[0].control,f.actions('scrollIntoView')[0].control)
  }
})
test('fieldEquals reveals a scrolled-away field once and reads its fresh ID for assert and verify',async()=>{
  const v={type:'fieldEquals',name:'Email address',value:'maya@example.test'}
  for(const inline of [true,false]) {
    const f=fixture([{type:'Edit',name:v.name,offscreen:true}])
    f.native=true
    f.fullValue=v.value
    const r=await f.exec(inline?[{op:'assert',...v}]:[],inline?{}:{verify:[v]})
    success(r)
    assert.equal(f.actions('scrollIntoView').length,1)
    assert.equal(f.actions('value').length,1)
    assert.equal(f.actions('value')[0].control,r.controls[0].control)
    assert.notEqual(f.actions('value')[0].control,f.actions('scrollIntoView')[0].control)
  }
  const f=fixture([{type:'Edit',name:v.name,value:v.value,offscreen:true}])
  success(await f.exec([{op:'assert',...v}]))
  assert.equal(f.actions('scrollIntoView').length,0)
})
test('fieldEquals verifies an earlier fill after wheel input removes the field value from UIA',async()=>{
  const f=fixture([{...edit,name:'Email address'}])
  f.native=true
  const value='maya@example.test'
  f.before=([a])=>{
    if(a.op==='scroll') {
      f.fullValue=f.rows[0].value
      Object.assign(f.rows[0],{offscreen:true,value:undefined})
    }
  }
  const r=await f.exec([{op:'fill',target:'Email address',value},{op:'scroll',dy:720},
    {op:'assert',type:'fieldEquals',name:'Email address',value}])
  success(r)
  assert.equal(r.stepsExecuted,3)
  assert.equal(f.actions('scrollIntoView').length,1)
  assert.equal(f.actions('value').length,1)
  assert.equal(r.controls[0].value,value)
})
test('fieldEquals never scrolls or reads ambiguous, password or redacted fields',async()=>{
  const hidden={type:'Edit',name:'Email',offscreen:true}
  for(const rows of [[hidden,hidden],...[{password:true},{isPassword:true},{sensitive:true},{redacted:true},
    {value:'[redacted]'}].map(flags=>[{...hidden,...flags}])]) {
    const f=fixture(rows)
    const r=await f.exec([{op:'assert',type:'fieldEquals',name:'Email',value:'private-value'}])
    assert.equal(r.ok,false)
    assert.equal(f.actions('scrollIntoView').length+f.actions('value').length+f.reads,0)
    if(rows.length===1) {
      assert.equal(r.failedChecks[0].value,'[redacted]')
      assert.ok(!JSON.stringify(r).includes('private-value'))
    }
  }
})
test('revealed card data is verified internally and redacted in results and failures',async()=>{
  for(const format of ['json','dense']) for(const matches of [true,false]) {
    const f=fixture([{type:'Edit',name:'Card number',offscreen:true}])
    f.native=true
    f.fullValue='4242 4242 4242 4242'
    const value=matches?'4242424242424242':'4111111111111111'
    const result=await f.exec([{op:'assert',type:'fieldEquals',name:'Card number',value}],{},{format})
    assert.equal(result.ok,matches)
    assert.equal(f.actions('scrollIntoView').length,1)
    assert.match(JSON.stringify(result),/\[redacted\]/)
    assert.doesNotMatch(JSON.stringify(result),/4242|41111111/)
  }
})
test('auto-scroll never redirects to a fuzzy replacement or a newly read-only editor',async()=>{
  for(const patch of [{name:'Email address'},{readOnly:true}]) {
    const f=fixture([{...edit,offscreen:true}])
    f.native=true
    f.before=([a])=>{ if(a.op==='settle') Object.assign(f.rows[0],patch) }
    const r=await f.exec([fill])
    assert.equal(r.ok,false)
    assert.equal(f.actions('scrollIntoView').length,1)
    assert.equal(f.actions('click').length+f.actions('text').length+f.actions('setValue').length,0)
  }
})
test('auto-scroll refreshes the ID before clicking by label or bound control',async()=>{
  for(const step of [click,{op:'click',control:1}]) {
    const f=fixture([{...button,offscreen:true},...(step.control?[{...button,x:50}]:[])])
    let clicked,scrollId
    f.before=([a])=>{ if(a.op==='scrollIntoView') scrollId=f.rows[0].control }
    f.onClick=c=>{ clicked=c }
    const r=await f.exec([step])
    success(r)
    assert.equal(r.autoScrolls,1)
    assert.equal(r.uiaDirectHits,1)
    assert.deepEqual(f.actions('scrollIntoView'),[{op:'scrollIntoView',window:10,control:scrollId}])
    assert.equal(f.actions('click').length,1)
    assert.equal(clicked,f.rows[0])
    assert.notEqual(f.actions('click')[0].control,scrollId)
    assert.equal(r.controls[0].name,'Save')
  }
})
test('auto-scroll handles form, targeted key, picker trigger and dropdown steps',async()=>{
  for(const [row,step,op] of [[edit,fill,'text'],[{...button,toggle:'Off'},{op:'toggle',name:'Save',on:true},'click'],
    [button,{op:'key',name:'Save',keys:'tab'},'key'],[{...button,name:picker.trigger},picker,'filePick'],
    [{type:'ComboBox',name:'Country'},select,'selectItem']]) {
    const f=fixture([{...row,offscreen:true}])
    f.native=true
    f.before=([a])=>a.op==='selectItem'?{completed:1}:null
    const r=await f.exec([step])
    success(r)
    assert.equal(r.autoScrolls,1)
    assert.equal(f.actions(op).length,1)
  }
})
test('auto-scroll prefers visible matches and skips ambiguous or unsafe offscreen controls',async()=>{
  const hidden={...button,offscreen:true}
  const f=fixture([hidden,{...button,name:'Save now'}])
  f.native=true
  const r=await f.exec([click])
  success(r)
  assert.equal(r.autoScrolls,0)
  assert.equal(f.actions('scrollIntoView').length,0)
  for(const rows of [[hidden,hidden],...[{password:true},{isPassword:true},{disabled:true},{enabled:false},
    {stale:true},{changed:true},{coordinateOnly:true}].map(flags=>[{...hidden,...flags}])]) {
    const blocked=fixture(rows)
    assert.match((await blocked.exec([click])).error,/Missing UIA target/)
    assert.equal(blocked.actions('scrollIntoView').length,0)
    assert.equal(blocked.actions('click').length,0)
  }
})
test('auto-scroll tries once per step even when the target stays offscreen or lacks the pattern',async()=>{
  for(const response of [{completed:1},{completed:0,error:'ScrollItemPattern unavailable'}]) {
    const f=fixture([{...button,offscreen:true}])
    f.native=true
    f.before=([a])=>a.op==='scrollIntoView'?response:null
    const r=await f.exec([{...click,optional:true},click])
    assert.match(r.error,/Missing UIA target/)
    assert.equal(r.failedAt,1)
    assert.equal(r.autoScrolls,2*response.completed)
    assert.equal(f.actions('scrollIntoView').length,2)
    assert.equal(f.actions('click').length,0)
  }
  const legacy=fixture([{...button,offscreen:true}])
  legacy.controller.supportsV43=false
  assert.match((await legacy.exec([click])).error,/Missing UIA target/)
  assert.equal(legacy.actions('scrollIntoView').length,0)
})
test('assertions fail closed for incomplete UI and aggregate failed checks',async()=>{
  const f=fixture(); f.partial=true
  const verify=[{type:'controlAbsent',value:'Error'},{type:'titleIncludes',value:'Other'}]
  const r=await f.exec([click],{verify})
  assert.equal(r.verified,false); assert.deepEqual(r.failedChecks,verify); assert.equal(r.partial,true)
  const s={op:'assert',...verify[0]}
  const failed=await f.exec([s,click])
  assert.equal(failed.failedAt,0); assert.deepEqual(failed.failedStep,s)
  assert.equal(f.actions('click').length,1)
})
test('deadline stops further actions and closes reader',async()=>{
  const f=fixture()
  const r=await f.exec([{op:'waitFor',name:'Never'},click],{ms:25})
  assert.equal(r.ok,false); assert.equal(f.closed,1); assert.equal(f.actions('click').length,0)
})

test('zero completion refresh never reverses a toggle that already flipped',async()=>{
  const f=fixture([{...button,toggle:'Off'}])
  f.before=([a])=>{
    if(a.op==='click') { f.rows[0].toggle='On'; return {completed:0,error:'stale'} }
  }
  success(await f.exec([{op:'toggle',name:'Save',desired:true}]))
  assert.equal(f.actions('click').length,1)
})
test('native picker rejection and uncertain Open never replay submission',async()=>{
  for(const filePick of [{stage:'path'},{stage:'close',openAttempted:true}]) {
    const f=fixture([{...button,name:picker.trigger}])
    f.before=([a])=>a.op==='filePick'?{completed:0,filePick,error:'failed'}:null
    assert.equal((await f.exec([picker])).ok,false)
    assert.equal(f.actions('text').length,0)
  }
})
test('picker without trigger uses an already open dialog and rechecks its identity',async()=>{
  const f=fixture()
  f.fg=20
  f.dialog[1].name='Save'
  f.before=([a])=>a.op==='filePick'?{completed:0,error:'unsupported'}:null
  const r=await f.exec([{op:'filePick',path,ms:50}])
  assert.match(r.error,/Expected owned Open/)
  assert.equal(f.actions('text').length,0)
})
test('exact matching suppresses fuzzy hits, health check is lazy and startup opt-in',async()=>{
  const f=fixture([{...button,name:'Save Now'}])
  let health=0
  const ensureLocalModel=async opts=>{health++; assert.equal(opts.autoStart,true); return {ok:false}}
  const r=await f.exec([{...click,exact:true,optional:true}],{},{ensureLocalModel})
  success(r); assert.equal(f.actions('click').length,0); assert.equal(health,0)
  f.rows=[button,{...button,x:22}].map(c=>({...c}))
  success(await f.exec([{...click,optional:true}],{},{autoStart:true,ensureLocalModel}))
  assert.equal(health,1)
})

test('native picker waits through popup and inactive owner before scanning',async()=>{
  const f=fixture([edit])
  let polls=0, restored
  f.before=actions=>{
    if(!f.actions('filePick').length || actions[0].op!=='state') return
    if(actions.length>1) {
      assert.ok(performance.now()-restored>=55)
      return
    }
    polls++
    if(polls===3) restored=performance.now()
    return {completed:1,foreground:10,results:[{window:10,pid:7,active:polls!==2,popup:polls===1?{window:20}:null}]}
  }
  success(await f.exec([{op:'filePick',path},{op:'waitFor',name:'Email'},fill],{pid:7}))
  assert.equal(polls,3)
  assert.equal(f.actions('focus').length,0)
  assert.equal(f.rows[0].value,'abc')
})
test('native picker refocuses once after grace period and waits for recovery',async()=>{
  const f=fixture()
  let started, recovery=0
  f.before=([a])=>{
    if(a.op==='filePick') {
      started=performance.now()
      f.fg=30
      return {completed:1,results:[{closed:true}]}
    }
    if(a.op==='focus') assert.ok(performance.now()-started>=245)
    if(a.op==='state' && f.actions('focus').length && ++recovery<3)
      return {completed:1,foreground:30,results:[{window:10,pid:7,active:false}]}
  }
  success(await f.exec([{op:'filePick',path},click],{pid:7}))
  assert.deepEqual(f.actions('focus'),[{op:'focus',window:10}])
  assert.equal(f.actions('click').length,1)
})
test('picker resumes polling after a transient focus failure but rejects a changed owner',async()=>{
  const f=fixture()
  f.before=([a])=>{
    if(a.op==='filePick') {
      f.fg=30
      return {completed:1,results:[{closed:true}]}
    }
    if(a.op==='focus') {
      f.fg=10
      return {completed:0,error:'Windows did not switch focus. Inspect the window.'}
    }
  }
  const step={op:'filePick',path}
  success(await f.exec([step],{pid:7}))
  assert.equal(f.actions('focus').length,1)
  assert.equal(f.actions('filePick').length,1)
  const g=fixture()
  g.before=([a])=>{
    if(a.op==='state') return {completed:1,foreground:10,results:[{window:10,pid:8}]}
  }
  assert.match((await g.exec([step,click],{pid:7})).error,/File picker owner changed/)
  assert.equal(g.actions('focus').length,0)
  assert.equal(g.actions('click').length,0)
})
test('open reuses by title without an initial owner and scopes control bindings',async()=>{
  const f=fixture()
  f.fg=20
  const r=await executeMacro(f.controller,'session',{steps:[
    {op:'open',app:'writer',titlePattern:'editor$'},{op:'click',control:1},{op:'key',keys:'tab'},{op:'shot'}
  ]})
  success(r)
  assert.equal(r.stepsExecuted,4)
  assert.equal(f.actions('launch').length,0)
  assert.equal(f.actions('focus')[0].window,10)
  for(const op of ['key','click','shot']) assert.equal(f.actions(op)[0].window,10)
})
test('open and launch poll past popups and bind new owner for fill and shot',async()=>{
  for(const op of ['open','launch']) {
    const f=fixture([edit])
    f.windows=[{window:99,pid:7,title:'Writer',popup:{window:98}},{window:98,pid:7,title:'Writer'}]
    f.before=([a])=>{
      if(a.op==='windows' && f.actions('launch').length && f.actions('windows').length>=2)
        f.windows.push({window:30,pid:7,title:'Untitled',app:'Writer'})
    }
    const r=await executeMacro(f.controller,'session',{steps:[{op,app:'Writer.exe',ms:500},fill,{op:'shot'}]})
    success(r)
    assert.equal(r.window,30)
    assert.deepEqual(f.actions('launch'),[{op:'launch',app:'Writer.exe'}])
    assert.equal(f.actions('text')[0].window,30)
    assert.equal(r.shot.window,30)
    assert.equal(f.actions('windows').some(a=>a.pid),false,'reuse the resolved window title')
  }
})
test('launch always starts a process, open switches owner, missing title times out',async()=>{
  const f=fixture()
  f.windows=[{window:10,pid:7,title:'Editor'},{window:30,pid:7,title:'Browser'}]
  const r=await f.exec([{op:'launch',app:'Editor'},click,{op:'open',app:'Browser'},{op:'key',keys:'tab'}])
  success(r)
  assert.equal(f.actions('launch').length,1)
  assert.deepEqual(f.actions('focus').map(a=>a.window),[10,30])
  assert.equal(f.actions('key')[0].window,30)
  const failed=await f.exec([{op:'launch',app:'Editor',titlePattern:'missing',ms:30},click])
  assert.match(failed.error,/No matching window/)
  assert.equal(f.actions('click').length,1)
})
const chrome={op:'open',app:'chrome'}
const navigate={op:'navigate',url:'https://example.com',ms:1000}
const address={...edit,name:'Address and search bar',writable:true,focused:true}
test('navigate preflights URL, scheme, whitespace, malformed hosts and options before opening Chrome',async()=>{
  const f=fixture()
  const bad=['javascript:alert(1)','file:///C:/test','data:text/plain,hello','ftp://example.com','example.com',
    'http://','https://','https:///path','https://[bad','http://site:65536','https://x\\evil',
    'https://example.com/a b','\thttps://example.com','https://example.com\n','https://ex\rample.com',
    'https://x/\x00','https://x/\x7f','https://x/\x85','https://x/\u00a0','https://x/\ud800',42,
    'https://x/'.padEnd(2049,'x')]
  for(const s of [{op:'navigate'},...bad.map(url=>({...navigate,url})),{...navigate,newTab:1},
    ...[499,30001,500.5].map(ms=>({...navigate,ms}))]) {
    const r=await f.exec([chrome,s])
    assert.equal(r.phase,'compile')
    assert.equal(r.failedAt,1)
    assert.match(r.path,/^macro\.steps\[1\]\.(url|newTab|ms)$/)
  }
  assert.equal(f.calls.length,0)
  for(const [url,ms] of [['http://x',500],['https://x/'.padEnd(2048,'x'),30000],['https://example.com/a%20b?x=y#z',8000]])
    assert.doesNotThrow(()=>compileMacro({steps:[{op:'navigate',url,ms}]}))
})
function browserFixture() {
  const f=fixture([{...button,name:'Previous page'}])
  f.native=true
  f.windows=[{window:10,pid:7,app:'chrome',title:'Previous - Google Chrome'}]
  return f
}
test('navigate types once into the focused omnibox and waits for page content in either tab',async()=>{
  for(const newTab of [false,true]) {
    const f=browserFixture()
    let submitted=false,observations=0,barId
    f.before=actions=>{
      const [a,b]=actions
      if(a.keys==='ctrl+l' || a.keys==='ctrl+t') {
        f.rows=[{...edit,name:'Billing address'},{...address,value:'previous.example'}]
        if(newTab) f.windows[0].title='New Tab - Google Chrome'
      }
      if(a.op==='state' && !submitted) {
        assert.equal(b.scope,'window')
        assert.equal(b.includeText,undefined)
      }
      if(actions.some(k=>k.keys==='enter')) {
        barId=f.rows[1].control
        submitted=true
      }
      if(a.op==='settle' && submitted) {
        assert.equal(a.scope,'page')
        assert.equal(a.includeText,true)
        if(++observations===1) f.rows=[{...button,name:'Previous page'}]
        else {
          f.windows[0].title='Example Store - Google Chrome'
          if(observations===2) f.rows=[{...button,name:'Back'},{...address,focused:false}]
          else if(observations===3) f.rows=[{...button,name:'Back'},{...button,name:'Reload'}]
          else if(observations===4) f.rows=[{type:'Document',name:'Example Store'}]
          else f.rows=[{...button,name:'Add to cart'},{type:'Text',name:'Coffee beans'},
            {type:'Text',name:'$19.99',offscreen:true}]
        }
      }
    }
    const spec=newTab ? {scope:'window',includeText:true,filter:'/coffee|19[.]99|address/i'} : {includeText:true}
    const r=await f.exec([newTab?{...chrome,scope:'window'}:chrome,{...navigate,newTab}],spec)
    success(r)
    assert.equal(r.stepsExecuted,2)
    assert.equal(r.title,'Example Store - Google Chrome')
    assert.deepEqual(r.controls.map(c=>c.name),newTab?['Coffee beans','$19.99']:['Add to cart','Coffee beans','$19.99'])
    assert.equal(observations,5)
    assert.ok(Number.isSafeInteger(barId))
    const target={window:10,control:barId}
    assert.deepEqual(f.calls.flat().filter(a=>['key','text'].includes(a.op)),[
      {op:'key',window:10,keys:newTab?'ctrl+t':'ctrl+l',title:'Previous - Google Chrome'},
      {op:'key',...target,keys:'ctrl+a'},
      {op:'key',...target,keys:'backspace'},
      {op:'text',...target,text:navigate.url},
      {op:'key',...target,keys:'delete'},
      {op:'key',...target,keys:'enter'}
    ])
    assert.equal(f.actions('ui').length,1)
    for(const op of ['setValue','value','click','shot']) assert.equal(f.actions(op).length,0)
  }
})
test('navigate keeps page scope and filtered text on fallback scans while the document changes',async()=>{
  const f=browserFixture()
  let submitted=false,scans=0
  f.before=actions=>{
    const [a,b]=actions
    if(a.keys==='ctrl+l') f.rows=[{...address,name:'Search or enter web address'},{...edit}]
    if(actions.some(k=>k.keys==='enter')) submitted=true
    if(submitted && a.op==='settle') {
      assert.equal(a.scope,'page')
      assert.equal(a.includeText,true)
      return {completed:0,error:'unsupported'}
    }
    if(submitted && a.op==='state') {
      assert.equal(b.scope,'page')
      assert.equal(b.includeText,true)
      if(++scans<=2) return {completed:2,foreground:10,results:[{window:10,pid:7},{window:10,changed:true}]}
      f.title='Example'
      f.rows=[{type:'Document',name:'Shop'},{type:'Text',name:'In stock',offscreen:true}]
    }
  }
  const r=await f.exec([chrome,navigate],{scope:'window',includeText:true,filter:'stock'})
  success(r)
  assert.deepEqual(r.controls.map(c=>c.name),['In stock'])
  assert.ok(scans>2)
  assert.equal(f.actions('setValue').length,0)
  assert.equal(f.actions('key').filter(a=>a.keys==='enter').length,1)
})
test('navigate rejects ambiguous, unfocused, unrelated or ineligible edits before typing',async()=>{
  for(const mode of ['ambiguous','readOnly','password','offscreen','disabled','focus','unrelated']) {
    const f=browserFixture()
    f.before=([a])=>{
      if(a.keys==='ctrl+l') {
        f.rows=[{...address}]
        if(mode==='ambiguous') f.rows.push({...address})
        else if(mode==='focus') delete f.rows[0].focused
        else if(mode==='unrelated') f.rows[0].name='Billing address'
        else f.rows[0][mode]=true
      }
    }
    const r=await f.exec([chrome,navigate,click])
    assert.equal(r.ok,false)
    assert.equal(r.failedAt,1)
    assert.match(r.error,/focused writable address bar/)
    assert.deepEqual(f.actions('key').map(a=>a.keys),['ctrl+l'])
    for(const op of ['click','text','setValue']) assert.equal(f.actions(op).length,0)
  }
})
test('navigate never repeats a partially dispatched keyboard batch after focus loss',async()=>{
  const f=browserFixture()
  f.before=([a])=>{
    if(a.keys==='ctrl+l') f.rows=[{...address}]
    if(a.keys==='ctrl+a') return {completed:2,attempted:true,uncertain:true,error:'Requested control lost keyboard focus while typing.'}
  }
  const r=await f.exec([chrome,navigate,click])
  assert.equal(r.failedAt,1)
  assert.equal(r.uncertain,true)
  assert.equal(r.completed,2)
  assert.equal(f.actions('text').length,1)
  assert.equal(f.actions('click').length,0)
})
test('navigate times out on a lingering New Tab without repeating Enter or running later steps',async()=>{
  const f=browserFixture()
  f.before=([a])=>{
    if(a.keys==='ctrl+t') {
      f.windows[0].title='New Tab - Google Chrome'
      f.rows=[{...address}]
    }
    if(a.op==='settle' && f.actions('key').length) {
      assert.ok(a.ms<=500)
      f.rows=[{...button}]
    }
  }
  const r=await f.exec([chrome,{...navigate,newTab:true,ms:500},click])
  assert.equal(r.failedAt,1)
  assert.match(r.error,/Navigation did not settle/)
  assert.deepEqual(f.actions('key').map(a=>a.keys),['ctrl+t','ctrl+a','backspace','delete','enter'])
  assert.equal(f.actions('click').length,0)
})
test('shot defaults to client and returns native PNG and clipboard metadata',async()=>{
  const f=fixture()
  const shot={op:'shot',png:true,copyToClipboard:true,max:1024}
  const r=await f.exec([shot])
  success(r)
  assert.deepEqual(f.actions('shot'),[{...shot,window:10,crop:'client'}])
  assert.equal(r.png,'capture.png')
  assert.equal(r.clipboardCopied,true)
  assert.equal(r.shot.data,'anBlZw==')
})
test('shot limits JPEGs to 1024 by default, respects explicit max and leaves PNGs full-size',async()=>{
  const f=fixture()
  success(await f.exec([{op:'shot'},{op:'shot',max:1600},{op:'shot',png:true}]))
  const client={op:'shot',window:10,crop:'client'}
  assert.deepEqual(f.actions('shot'),[{...client,max:1024},{...client,max:1600},{...client,png:true}])
})
test('shot forwards grid only when requested for client and rectangle captures',async()=>{
  const f=fixture()
  const rect={op:'shot',x:1,y:2,w:300,h:200,grid:true}
  success(await f.exec([{op:'shot',grid:true},rect,{op:'shot',grid:false}]))
  const client={op:'shot',window:10,crop:'client',max:1024}
  assert.deepEqual(f.actions('shot'),[{...client,grid:true},{...rect,max:1024},client])
})
test('latest shot replaces previous metadata and omits crop and window for rectangles',async()=>{
  const f=fixture()
  const rect={op:'shot',x:0,y:-15,w:200,h:150}
  const r=await f.exec([{op:'shot',png:true,copyToClipboard:true},{op:'shot',crop:'full'},{...rect,crop:'client'}])
  success(r)
  assert.deepEqual(f.actions('shot').slice(1),[{op:'shot',window:10,crop:'full',max:1024},{...rect,max:1024}])
  assert.equal(r.png,undefined)
  assert.equal(r.clipboardCopied,undefined)
  assert.equal(r.shot.window,undefined)
})
test('new operations reject invalid steps before input',async()=>{
  const f=fixture()
  for(const s of [{op:'open'},{op:'launch',app:'Editor',titlePattern:'['},{op:'shot',x:0},
    {op:'select',target:'Country'},{op:'select',option:'Canada'},{op:'local'},{op:'local',goal:'Test',maxTurns:0},
    {op:'shot',crop:'full',png:true},{op:'shot',max:1},{op:'shot',grid:1},{op:'click',visual:''}])
    assert.equal((await f.exec([click,s])).ok,false)
  assert.equal(f.calls.length,0)
})

test('page scope defaults, window override, legacy scans and title reuse',async()=>{
  for(const scope of [undefined,'window']) {
    const f=fixture([edit])
    f.native=true
    f.title='Live title'
    const r=await f.exec([fill],scope?{scope}:{})
    success(r)
    assert.equal(r.title,f.title)
    assert.equal(f.actions('windows').length,0)
    for(const a of [...f.actions('ui'),...f.actions('settle')]) assert.equal(a.scope,scope??'page')
  }
  const f=fixture([edit])
  f.controller.supportsV43=false
  success(await f.exec([fill,fill]))
  assert.equal(f.actions('windows').length,1)
  assert.ok(f.actions('ui').every(a=>!('scope' in a)))
  assert.equal(f.actions('settle').length,0)
})

test('distinct fills and toggles share a settled snapshot and only wrong values are repaired',async()=>{
  const second={...fill,target:'City',text:'Amman'}
  const toggle={op:'toggle',target:'Save',desired:true}
  for(const truncate of [0,1,2]) {
    const f=fixture([edit,{...edit,name:'City'},{...button,toggle:'Off'}])
    f.native=true
    f.truncate=truncate
    const r=await f.exec([fill,toggle,second])
    success(r)
    assert.equal(r.stepsExecuted,3)
    assert.equal(r.repairs,truncate)
    assert.equal(f.actions('settle').length,truncate?2:1)
    assert.equal(f.scans,1)
    assert.deepEqual(f.actions('text').map(a=>a.text),['abc','Amman',...['abc','Amman'].slice(0,truncate)])
    assert.equal(f.rows[2].toggle,'On')
    assert.equal(f.rows[1].value,'Amman')
  }
})
test('repeated fields and Enter end the group, failed repair identifies the field',async()=>{
  const f=fixture([edit,{...edit,name:'City'}])
  f.native=true
  success(await f.exec([fill,{...fill,text:'d',replace:false},{...fill,target:'City',enter:true}]))
  assert.equal(f.rows[0].value,'abcd')
  assert.equal(f.actions('settle').length,4)
  f.before=([a])=>{ if(a.op==='settle') f.rows[1].value='wrong' }
  const r=await f.exec([fill,{...fill,target:'City'},click])
  assert.equal(r.failedAt,1)
  assert.match(r.error,/after repair/)
  assert.equal(r.repairs,1)
})
test('native setValue and cached native value avoid typing and legacy reader',async()=>{
  const f=fixture([{...edit,valueCut:true}])
  f.native=true
  const text='a long replacement value'
  const r=await f.exec([{...fill,text}],{verify:[{type:'fieldEquals',name:'Email',value:text}]})
  success(r)
  assert.equal(f.actions('setValue')[0].text,text)
  assert.equal(f.actions('value').length,1)
  assert.equal(f.actions('text').length,0)
  assert.equal(f.reads,0)
  assert.equal(r.controls[0].value,text)
})
test('native write rejection permits typing, physical stop or partial completion never replays',async()=>{
  const text='long enough to use setValue'
  for(const response of [{completed:0,error:'rejected'},{completed:0,error:'unsupported'},
    {completed:0,stopped:'mouse moved'},{completed:1,error:'uncertain'}]) {
    const f=fixture([edit])
    f.native=true
    f.before=([a])=>a.op==='setValue'?response:null
    const r=await f.exec([{...fill,text}])
    if(response.stopped || response.completed) {
      assert.equal(r.ok,false)
      assert.equal(f.actions('click').length,0)
    } else {
      success(r)
      assert.equal(f.actions('text')[0].text,text)
    }
  }
})
test('native value fallback only on unavailable support, never after a guard error',async()=>{
  const f=fixture([{...edit,value:undefined}])
  f.native=true
  f.hidden=true
  f.read=()=>fill.text
  f.before=([a])=>a.op==='value'?{completed:0,error:'unsupported'}:null
  success(await f.exec([fill]))
  assert.equal(f.reads,1)
  f.before=([a])=>a.op==='value'?{completed:0,error:'Password read-back refused'}:null
  assert.equal((await f.exec([fill])).ok,false)
  assert.equal(f.reads,1)
})

const select={op:'select',target:'Country',option:'Jordan',role:'ComboBox',ms:250}
test('native selectItem settles without popup clicks and forwards exact only when true',async()=>{
  const f=fixture([{type:'ComboBox',name:'Country'}])
  f.native=true
  f.before=([a])=>{
    if(a.op==='selectItem') {
      f.rows[0].value=a.option
      return {completed:1}
    }
  }
  const r=await f.exec([select,{...select,option:'Canada',exact:true}])
  success(r)
  assert.equal(r.controls[0].value,'Canada')
  assert.deepEqual(f.actions('selectItem'),[
    {op:'selectItem',window:10,control:4,option:'Jordan'},
    {op:'selectItem',window:10,control:5,option:'Canada',exact:true}])
  assert.equal(f.actions('click').length,0)
  assert.equal(f.actions('settle').length,2)
})
test('unavailable selection pattern permits a later native attempt, uncertain completion never replays',async()=>{
  const f=fixture([{type:'ComboBox',name:'Country'}])
  f.native=true
  f.before=([a])=>{
    if(a.op!=='selectItem') return
    if(f.actions('selectItem').length===1) throw Error('SelectionItemPattern unavailable')
    return {completed:1,error:'uncertain'}
  }
  f.onClick=c=>{
    if(c.name==='Country') f.rows.push({...button,type:'ListItem',name:'Jordan'})
    else f.rows.pop()
  }
  const r=await f.exec([select,select])
  assert.equal(r.failedAt,1)
  assert.match(r.error,/uncertain/)
  assert.equal(f.actions('selectItem').length,2)
  assert.equal(f.actions('click').length,2)
})
test('select waits for the in-page list and clicks its new option over existing text',async()=>{
  const f=fixture([{...button,type:'ComboBox',name:'Country'},{...button,type:'Text',name:'Jordan'}])
  f.native=true
  let picked
  f.onClick=c=>{
    if(c.name==='Country') f.rows.push({...button,type:'ListItem',name:'Jordan (JO)'})
    else { picked=c.type; f.rows.pop() }
  }
  const r=await f.exec([select])
  success(r)
  assert.equal(picked,'ListItem')
  assert.equal(r.stepsExecuted,1)
  assert.equal(f.actions('click').length,2)
})
test('select scans an owned popup without page scope and resumes on its owner',async()=>{
  const f=fixture([{...button,type:'ComboBox',name:'Country'},button])
  f.native=true
  f.dialog=[{...button,type:'MenuItem',name:'Jordan'}]
  f.onClick=c=>{
    if(c.name==='Country') f.fg=20
    if(c.name==='Jordan') f.fg=10
  }
  success(await f.exec([{...select,exact:true},click]))
  assert.deepEqual(f.actions('click').map(a=>a.window),[10,20,10])
  assert.equal(f.actions('ui').find(a=>a.window===20).scope,undefined)
})
test('a popup option with a commit label cannot satisfy a partial selection',async()=>{
  const f=fixture([{...button,type:'ComboBox',name:'Country'}])
  f.native=true
  f.dialog=[{...button,type:'MenuItem',name:'Jordan delivery ? Place order'}]
  f.onClick=()=>{ f.fg=20 }
  const r=await f.exec([{...select,option:'Jordan delivery'}])
  assert.match(r.error,/commit|exact label/i)
  assert.deepEqual(f.actions('click').map(a=>a.window),[10])
})
test('exact and optional select never click disabled or ambiguous options',async()=>{
  const f=fixture([{...button,type:'ComboBox',name:'Country'}])
  f.onClick=()=>f.rows.push({...button,name:'Jordan',enabled:false},{...button,name:'Jordan (JO)'})
  const r=await f.exec([{...select,ms:5,optional:true,exact:true}])
  success(r)
  assert.equal(r.stepsExecuted,0)
  assert.equal(f.actions('click').length,1)
})
test('optional select dismisses only its observed popup before continuing',async()=>{
  const f=fixture([{...button,type:'ComboBox',name:'Country'},button])
  f.native=true
  f.onClick=c=>{ if(c.name==='Country') f.fg=20 }
  const r=await f.exec([{...select,ms:5,optional:true},click])
  success(r)
  assert.equal(r.stepsExecuted,1)
  assert.deepEqual(f.actions('key'),[{op:'key',window:20,keys:'escape'}])
  assert.deepEqual(f.actions('click').map(a=>a.window),[10,10])
})
test('title conditions observe changed titles on legacy controllers',async()=>{
  const f=fixture()
  f.native=true
  f.onClick=()=>{ f.windows=[{window:10,pid:7,title:'Updated'}] }
  const r=await f.exec([click,{op:'waitFor',title:'Updated',ms:100}])
  success(r)
  assert.equal(r.title,'Updated')
})
test('local passes the session, deadline and files, refreshes and continues the macro',async()=>{
  const f=fixture([])
  f.native=true
  const runLocalSubgoal=async args=>{
    assert.equal(args.session,'session')
    assert.equal(args.window,10)
    assert.equal(args.goal,'Open the form')
    assert.equal(args.maxTurns,6)
    assert.equal(args.vision,false)
    assert.deepEqual(args.files,[path])
    assert.ok(!args.signal.aborted && args.deadline>performance.now())
    f.rows.push({...edit})
    return {ok:true,outcome:'done'}
  }
  const r=await f.exec([{op:'local',goal:'Open the form',files:[path]},fill],{},{runLocalSubgoal})
  success(r)
  assert.equal(r.faraGroundCalls,1)
  assert.equal(r.stepsExecuted,2)
  assert.equal(f.rows[0].value,'abc')
  assert.deepEqual(r.localSteps,[{index:0,ok:true,outcome:'done'}])
})
test('failed, stopped or unavailable local subgoals prevent further actions',async()=>{
  const f=fixture()
  const local={op:'local',goal:'Try it'}
  assert.equal((await f.exec([click,local])).ok,false)
  for(const result of [{ok:false,outcome:'blocked'},{ok:false,stopped:'mouse moved'}]) {
    const r=await f.exec([local,click],{},{runLocalSubgoal:async()=>result})
    assert.equal(r.ok,false)
    assert.equal(r.stopped,result.stopped)
  }
  assert.equal(f.actions('click').length,0)
})
test('playbook learns verified fuzzy matches, resolves aliases and evicts stale ones',async()=>{
  const f=fixture([{...button,name:'Save changes'}])
  f.native=true
  let alias,evictions=0
  const playbook={
    screenKey:title=>title.toLowerCase(),
    lookupAlias:()=>alias,
    recordAlias:(key,target,name,role)=>{ alias={key,target,name,role} },
    evictAlias:()=>{ evictions++; alias=null }
  }
  const step={...click,role:'Button'}
  success(await f.exec([step],{},{playbook}))
  assert.equal(alias,undefined,'dispatched input alone must not train the playbook')
  const verified={verify:[{type:'titleIncludes',value:'My Editor'}]}
  success(await f.exec([step],verified,{playbook}))
  assert.deepEqual(alias,{key:'my editor',target:'Save',name:'Save changes',role:'Button'})
  f.rows.push({...button,name:'Save document'})
  const r=await f.exec([step],{},{playbook})
  success(r)
  assert.equal(r.playbookHits,1)
  assert.equal(r.faraGroundCalls,0)
  f.rows[0].enabled=false
  const stale=await f.exec([step],verified,{playbook})
  success(stale)
  assert.equal(stale.playbookHits,0)
  assert.equal(evictions,1)
  assert.equal(alias.name,'Save document')
})
test('Tied Fara matches are reported but never learned',async()=>{
  const f=fixture([{...button,name:'Save changes'},{...button,name:'Save document'}])
  f.native=true
  let name
  const playbook={lookupAlias:()=>name,recordAlias:(_key,_target,actual)=>{ name=actual }}
  const faraClient={infer:async({messages})=>({raw:JSON.stringify({id:JSON.parse(messages[1].content).candidates[1].id})})}
  const failed=await f.exec([click],{verify:[{type:'controlExists',value:'Missing'}]},{playbook,faraClient})
  assert.equal(failed.ok,false)
  assert.equal(name,undefined)
  success(await f.exec([click],{},{playbook,faraClient}))
  assert.equal(name,undefined)
  const r=await f.exec([click],{},{playbook,faraClient})
  success(r)
  assert.equal(r.playbookHits,0)
  assert.equal(r.faraGroundCalls,1)
})

const visual={op:'click',visual:'blue icon'}

test('visual fallback handles expired control IDs and never retries a rejected frame click',async()=>{
  const f=fixture()
  f.before=([a])=>{
    if(a.op==='ui' && a.control===99) return {completed:0,error:'stale control'}
    if(a.op==='ocr') return {completed:1,foreground:10,results:[{lines:[{text:'Blue icon'}],partial:false}]}
    if(a.op==='click') return {completed:0,error:'stale frame'}
  }
  const faraClient={infer:async()=>({raw:'{"x":300,"y":204}'})}
  const r=await f.exec([{...visual,control:99,optional:true}],{},{faraClient})
  assert.match(r.error,/stale frame/)
  assert.deepEqual(f.actions('click'),[{op:'click',window:10,frame:11,x:300,y:204}])
})
test('visual click grounds only unmatched selectors and binds pixels to the client frame',async()=>{
  const f=fixture()
  f.before=([a])=>{
    if(a.op==='ocr') return {completed:1,foreground:10,results:[{lines:[{text:'Blue icon'}],partial:false}]}
  }
  const faraClient={infer:async({messages})=>{
    assert.equal(messages[1].content[0].image_url.url,'data:image/jpeg;base64,anBlZw==')
    assert.match(messages[1].content[1].text,/blue icon/)
    return {content:'{"x":0,"y":204}'}
  }}
  const r=await f.exec([{...visual,name:'Save'},visual,{...visual,target:'Missing'}],{},{faraClient})
  success(r)
  assert.equal(r.uiaDirectHits,1)
  assert.equal(r.faraGroundCalls,2)
  assert.deepEqual(f.actions('shot'),Array(2).fill({op:'shot',window:10,crop:'client',max:1024}))
  assert.deepEqual(f.actions('click').slice(1),Array(2).fill({op:'click',window:10,frame:11,x:0,y:204}))
})
test('visual click rejects malformed, fractional and out-of-frame coordinates',async()=>{
  const f=fixture()
  for(const raw of ['null','bad','{"x":-1,"y":0}','{"x":0,"y":205}','{"x":301,"y":0}',
    '{"x":1.5,"y":0}','{"x":"1","y":0}','{"x":1,"y":2,"frame":5}']) {
    const r=await f.exec([visual],{},{faraClient:{infer:async()=>({raw})}})
    assert.match(r.error,/coordinates/)
    assert.equal(r.faraGroundCalls,1)
  }
  assert.equal(f.actions('click').length,0)
})
test('visual click honors disabled, offline, startup and optional failure paths',async()=>{
  const f=fixture()
  let health=0
  const ensureLocalModel=async opts=>{health++; assert.equal(opts.autoStart,true); return {ok:false}}
  assert.match((await f.exec([visual],{allowLocalFara:false},{ensureLocalModel})).error,/disabled/)
  assert.equal(health,0)
  assert.match((await f.exec([visual],{autoStart:true},{ensureLocalModel})).error,/unavailable/)
  assert.equal(health,1)
  for(const options of [{},{faraClient:{infer:async()=>({raw:'null'})}},{faraClient:{infer:async()=>{throw Error('offline')}}}]) {
    const r=await f.exec([{...visual,optional:true}],{},options)
    success(r)
    assert.equal(r.stepsExecuted,0)
  }
  assert.equal(f.actions('click').length,0)
})
test('select retries Chrome owned-popup option with popup coordinates and accepts value/checked aliases',async()=>{
  const f=fixture([
    {type:'Text',name:'Label',x:60,y:80},
    {type:'ComboBox',name:'Label',value:'None',x:120,y:80},
    {type:'CheckBox',name:'Focus Mode',toggle:'Off',x:120,y:130}
  ])
  let picked=false
  f.before=([a])=>{
    if(a.op==='click' && a.control===f.rows[1].control && !f.rows.some(c=>c.name==='Engineering')) {
      f.rows.push({control:90,type:'ListItem',name:'None',selected:true,x:145,y:130},
        {control:91,type:'ListItem',name:'Engineering',selected:false,x:145,y:160})
      return
    }
    if(a.op==='click' && f.rows.find(c=>c.control===a.control)?.name==='Engineering')
      return {completed:0,error:'Point is outside the requested window or covered. Inspect owned popup window 999 before acting.'}
    if(a.op==='click' && a.popup===true) {
      assert.equal(a.control,undefined)
      assert.equal(a.x,145)
      assert.equal(a.y,160)
      picked=true
      f.rows=f.rows.filter(c=>c.type!=='ListItem')
      f.rows[1].value='Engineering'
      return {completed:1,foreground:10,results:[{ok:true}]}
    }
  }
  const r=await f.exec([
    {op:'select',target:'Label',value:'Engineering'},
    {op:'toggle',target:'Focus Mode',checked:true}
  ])
  success(r)
  assert.equal(picked,true)
  assert.equal(f.actions('selectItem').length,1)
  assert.equal(f.rows[1].value,'Engineering')
  assert.equal(f.rows[2].toggle,'On')
  assert.ok(f.actions('click').some(a=>a.popup===true && a.x===145 && a.y===160 && !('control' in a)))
})
test('settle recovers via live scan on transient Win32 focus-handoff error',async()=>{
  const f=fixture()
  let settledOnce=false
  f.before=([a])=>{
    if(a.op==='settle' && !settledOnce) {
      settledOnce=true
      return {completed:0,error:'Window focus or popup changed. Inspect before continuing.'}
    }
  }
  const r=await f.exec([{op:'click',target:'Save'}])
  success(r)
  assert.equal(settledOnce,true)
})
test('open prefers exact app process over foreground chat title mentioning the app',async()=>{
  const f=fixture()
  f.fg=10
  f.windows=[
    {window:10,pid:7,app:'T3 Code',title:'No project / Share Paused Spotify Song on Discord'},
    {window:30,pid:7,app:'Spotify',title:'NOKIA • Drake'}
  ]
  const r=await executeMacro(f.controller,'session',{steps:[{op:'open',app:'Spotify.exe'}]})
  success(r)
  assert.equal(r.window,30)
  assert.equal(f.actions('launch').length,0)
  const f2=fixture()
  f2.fg=10
  f2.windows=[{window:10,pid:1,app:'T3 Code',title:'No project / Share Paused Spotify Song on Discord'}]
  f2.before=([a])=>{
    if(a.op==='windows' && f2.actions('launch').length)
      f2.windows.push({window:40,pid:7,app:'Discord',title:'Friends - Discord'})
  }
  const r2=await executeMacro(f2.controller,'session',{steps:[{op:'open',app:'Discord',ms:300}]})
  success(r2)
  assert.equal(r2.window,40)
  assert.equal(f2.actions('launch').length,1)
})
test('click forwards right button and double-click count, and alt+f4 before launch skips settle',async()=>{
  const f=fixture([{...button,name:'NOKIA'}])
  f.native=true
  f.windows=[{window:10,pid:7,app:'Discord',title:'Friends - Discord'}]
  f.before=([a])=>{
    if(a.op==='key' && a.keys==='alt+f4') f.windows=[]
    if(a.op==='windows' && f.actions('launch').length)
      f.windows=[{window:30,pid:7,app:'Discord',title:'Friends - Discord'}]
  }
  const r=await f.exec([
    {op:'click',target:'NOKIA',button:'right'},
    {op:'click',target:'NOKIA',double:true},
    {op:'key',keys:'alt+f4'},
    {op:'launch',app:'Discord',ms:300}
  ])
  success(r)
  assert.equal(r.window,30)
  const clicks=f.actions('click')
  assert.equal(clicks[0].button,'right')
  assert.equal(clicks[1].count,2)
  assert.deepEqual(f.actions('settle').map(a=>a.window),[10,10,30])
})
test('filter accepts explicit regex flags and explicit window auto-focuses background targets',async()=>{
  const f=fixture([{...button,name:'Blue'},{...button,name:'Other'}])
  f.fg=99
  const r=await f.exec([],{filter:'/blue|direct messages/i'})
  success(r)
  assert.deepEqual(f.actions('focus'),[{op:'focus',window:10}])
  assert.deepEqual(r.controls.map(c=>c.name),['Blue'])
})

const equals=(value,format)=>({type:'fieldEquals',name:'Email',value,...(format && {format})})
const card='4242424242424242'
const standardDisplays=[
  ...[' ','-','\u00a0','\u202f'].map(sep=>[card,Array(4).fill('4242').join(sep),'card16']),
  ['1228','12/28','expiry'],['2025550148','(202) 555-0148','phoneUS'],['2025550148','202-555-0148','phoneUS']
]
test('implicit canonical displays work in both directions for fill, inline assert and final fieldEquals',async()=>{
  for(const [raw,formatted] of standardDisplays) {
    for(const [text,actual] of [[raw,formatted],[formatted,raw]]) {
      const f=fixture([edit]); f.native=true
      f.before=([a])=>{ if(a.op==='settle') f.rows[0].value=actual }
      const r=await f.exec([{...fill,text,enter:true},{op:'assert',...equals(text)}],{verify:[equals(text)]})
      success(r)
      assert.equal(r.repairs,0)
      assert.equal(f.actions('text').length,1)
      assert.deepEqual(f.actions('key').map(a=>a.keys),['ctrl+a','enter'])
    }
  }
})
test('explicit formats generate only exact displays, with date order and country code preserved',async()=>{
  for(const [text,actual,format] of [...standardDisplays,['+12025550148','+1 (202) 555-0148','phoneUS'],
    ['2024-02-29','29.02.2024','dateDMY'],['2026-12-04','12/04/2026','dateMDY'],['2026-12-04','04-12-2026','dateDMY']]) {
    const f=fixture([edit]); f.native=true
    f.before=([a])=>{ if(a.op==='settle') f.rows[0].value=actual }
    const r=await f.exec([{...fill,text,format},{op:'assert',...equals(text,format)}],{verify:[equals(text,format)]})
    success(r)
    assert.equal(r.repairs,0)
  }
  for(const [value,actual,format] of [['+12025550148','1 (202) 555-0148','phoneUS'],
    ['2026-12-04','04/12/2026','dateMDY'],['2026-12-04','04/12/2026'],['1328','13/28'],
    [card,'4242-4242 4242-4242'],[card,'4242 4242 **** 4242'],['2025550148','202.555.0148'],['1228','12/28 ']]) {
    const f=fixture([{...edit,value:actual}])
    assert.equal((await f.exec([],{verify:[equals(value,format)]})).ok,false)
  }
})
test('explicit formats accept formatted intent for fill, assert and final verification',async()=>{
  for(const [actual,text,format] of [...standardDisplays,[card,'4242-4242 4242\u202f4242','card16'],
    ['4242-4242-4242-4242','4242 4242 4242 4242','card16'],
    ['+12025550148','+1 (202) 555-0148','phoneUS'],['+1 (202) 555-0148','+1 202-555-0148','phoneUS']]) {
    const f=fixture([edit]); f.native=true
    f.before=([a])=>{ if(a.op==='settle') f.rows[0].value=actual }
    const r=await f.exec([{...fill,text,format},{op:'assert',...equals(text,format)}],{verify:[equals(text,format)]})
    success(r)
    assert.equal(r.repairs,0)
  }
})
test('formatted intent rejects invalid structure, changed digits and gained or lost country codes',async()=>{
  for(const [text,format] of [['4242 4242 4242 424','card16'],['4242.4242.4242.4242','card16'],
    ['00/28','expiry'],['12/288','expiry'],['(202) 555-014','phoneUS'],['1 202-555-0148','phoneUS']])
    assert.throws(()=>compileMacro({steps:[{...fill,text,format}]}),e=>e.code==='INVALID_FORMAT')
  for(const [text,actual,format] of [['4242 4242 4242 4242',card.slice(0,-1)+'3','card16'],
    ['12/28','1229','expiry'],['+1 (202) 555-0148','2025550148','phoneUS'],['202-555-0148','+12025550148','phoneUS']]) {
    const f=fixture([edit]); f.native=true
    f.before=([a])=>{ if(a.op==='settle') f.rows[0].value=actual }
    const r=await f.exec([{...fill,text,format,enter:true}])
    assert.match(r.error,/Field value mismatch/)
    assert.equal(r.repairs,0)
    assert.equal(f.actions('key').some(a=>a.keys==='enter'),false)
  }
})
test('digit deletion, insertion, substitution and transposition never verify or submit',async()=>{
  for(const [text,display] of standardDisplays) {
    const wrong=[display.replace(/\d/,''),display+'1',display.replace(/\d/,'9'),display.replace(/(\d)(\d)/,'$2$1')]
    for(const actual of wrong) {
      const f=fixture([edit]); f.native=true
      f.before=([a])=>{ if(a.op==='settle') f.rows[0].value=actual }
      const r=await f.exec([{...fill,text,enter:true},click])
      assert.equal(r.ok,false)
      assert.match(r.error,/Field value mismatch/)
      assert.equal(r.repairs,0)
      assert.equal(f.actions('text').length,1)
      assert.equal(f.actions('key').some(a=>a.keys==='enter'),false)
    }
  }
})
test('settled formatted values are rechecked after another field is repaired',async()=>{
  const f=fixture([edit,{...edit,name:'City'}]); f.native=true
  f.before=([a])=>{
    if(a.op==='settle') {
      f.rows[0].value='12/28'
      if(f.actions('settle').length===1) f.rows[1].value='Amma'
    }
  }
  const r=await f.exec([{...fill,text:'1228'},{...fill,target:'City',text:'Amman'}])
  success(r)
  assert.equal(r.repairs,1)
  assert.deepEqual(f.actions('text').map(a=>a.text),['1228','Amman','Amman'])
})
test('delayed formatting gets a read-only second look and append mismatches never erase concurrent edits',async()=>{
  const f=fixture([edit]); f.native=true
  f.before=([a])=>{ if(a.op==='settle') f.rows[0].value=f.actions('settle').length===1?'12/2':'12/28' }
  success(await f.exec([{...fill,text:'1228',format:'expiry'}]))
  assert.equal(f.actions('text').length,1)
  const r=await f.exec([{...fill,replace:false}])
  assert.equal(r.ok,false)
  assert.equal(r.repairs,0)
  assert.equal(f.actions('key').at(-1).keys,'ctrl+end')
})
test('preflight tags invalid steps with paths and never starts input',async()=>{
  const f=fixture()
  for(const bad of [{op:'wait',ms:0},{op:'wait',ms:5001},{op:'wait',ms:2.5},{op:'wait'}, {op:'hover'},
    {op:'type',text:''},{op:'type',text:'a\nb'},{op:'type',text:'a\tb'},{op:'paste',text:''},
    {op:'paste',value:''},{op:'paste',value:'a',text:'b'},{op:'paste',text:'\ud800'},{op:'paste',value:'x\udfff'},
    {op:'paste',text:'x\0y'},{op:'paste',value:'a'.repeat(65537)},
    {...fill,text:'broken\rline'},{...fill,text:'x\ud800'},{...fill,text:'a\u0007b',multiline:true},
    {...fill,text:'abc\n',multiline:false},{...fill,value:'xyz'},{...fill,enter:true,verify:false},
    {...fill,format:'bogus'},{...fill,text:'1328',format:'expiry'},{...fill,text:'13/28',format:'expiry'},
    {...fill,text:card,format:'card16',replace:false},{...fill,text:card,format:'card16',verify:false},
    {...fill,text:'2026-02-29',format:'dateMDY'},{op:'assert',type:'controlExists',value:'Email',format:'expiry'},
    {op:'key',key:'enter',keys:'tab'},{op:'key',role:'Button',key:'enter'},{op:'key',key:'ctrl + v'},
    {...click,target:'Conflict'},{...click,type:'Edit',role:'Button'},{...click,double:true,count:1},
    {op:'toggle',target:'X',checked:true,desired:false},{...select,value:'Other'},{...select,option:'x'.repeat(321)},
    {...picker,files:[path+'2']},{op:'launch',app:'foo.exe --x'},{op:'window',window:10,titlePattern:'['},
    {op:'scroll'},{op:'wrong'},{...fill,text:'\\'.repeat(120000)}]) {
    const r=await f.exec([click,bad])
    assert.equal(r.ok,false,bad.op)
    assert.equal(r.failedAt,1)
    assert.equal(r.phase,'compile')
    assert.ok(r.code)
    assert.match(r.path,/^macro\.steps\[1\]\./)
    assert.equal(r.op,bad.op)
  }
  assert.equal(f.calls.length,0)
  assert.throws(()=>compileMacro({verify:[equals('123','card16')]}),e=>e.path==='macro.verify[0].value')
  assert.throws(()=>compileMacro({autoStart:false},{autoStart:true}),/Conflicting/)
  assert.throws(()=>compileMacro({steps:[{op:'oops'}]}),e=>e.code==='UNKNOWN_OP' && e.index===0 && e.hint.includes('hover'))
  const spec={steps:[{op:'key',key:'enter',keys:'enter'},{op:'paste'}, {...fill,value:fill.text}]}
  const copy=structuredClone(spec)
  assert.deepEqual(compileMacro(spec).steps.slice(0,2).map(s=>s.keys),['enter','ctrl+v'])
  assert.deepEqual(spec,copy)
})
test('file dialog exact Edit and ComboBox pair uses the inner Edit for fill and type only',async()=>{
  const inner={...edit,name:'File name:',focused:true}
  const combo={...inner,type:'ComboBox',name:' FILE  NAME: ',focused:false}
  const f=fixture([combo,inner]); f.native=true
  const r=await f.exec([{...fill,target:'File name:'},{op:'type',target:'File name:',text:'!'}])
  success(r)
  assert.equal(f.actions('click')[0].editOnly,true)
  assert.equal(f.rows[0].value,'')
  assert.equal(f.rows[1].value,'!')
  for(const rows of [[inner,inner],[combo,combo],[combo,inner,inner]]) {
    const ambiguous=fixture(rows)
    assert.match((await ambiguous.exec([{...fill,target:'File name:'}])).error,/Ambiguous/)
  }
  assert.match((await f.exec([{op:'click',target:'File name:'}])).error,/Ambiguous/)
})
test('file dialogs replace the default filename with keyboard input even for long paths',async()=>{
  for(const [title,className] of [['Choose a file','#32770'],['  SAVE AS  '],['Open']]) {
    const f=fixture([{...edit,name:'File name:',value:'old.txt'}]); f.native=true
    f.windows=[{window:10,pid:7,title,className}]
    success(await f.exec([{...fill,target:'File name:',text:path}]))
    assert.equal(f.actions('setValue').length,0)
    const batch=f.calls.find(actions=>actions[0].op==='click')
    assert.deepEqual(batch.map(a=>a.keys??a.op),['click','ctrl+a','backspace','text'])
    assert.equal(batch[3].text,path)
    assert.ok(batch.every(a=>a.control===batch[0].control))
  }
})
test('long fill with enter focuses and verifies before submitting to the fresh control',async()=>{
  const f=fixture([edit]); f.native=true
  success(await f.exec([{...fill,text:'long enough for a setter',enter:true}]))
  assert.equal(f.actions('setValue').length,0)
  assert.equal(f.actions('click').length,1)
  assert.equal(f.actions('key').at(-1).keys,'enter')
  assert.ok(f.actions('key').at(-1).control>f.actions('text')[0].control)
})

const doc={...edit,type:'Document',value:'old',focused:true}
test('Notepad Document and proven writable Documents preserve tabs, blank lines and final newline',async()=>{
  for(const [app,writable] of [['Notepad',undefined],['notepad.EXE',undefined],['Other',true]]) {
    for(const text of ['line\r\n\r\nend\t😀','one\ntwo\n','one\n'.repeat(40),'single line']) {
      const f=fixture([{...doc,writable}]); f.native=true
      f.windows=[{window:10,pid:7,app,title:'Untitled'}]
      const r=await f.exec([{...fill,text}],{verify:[equals(text)]})
      success(r)
      assert.equal(f.rows[0].value,text.replaceAll('\r\n','\n'))
      assert.equal(f.actions('setValue').length,0)
      assert.equal(f.actions('click').length,1)
      assert.equal(f.actions('key').filter(a=>a.keys==='enter').length,text.split('\n').length-1)
      assert.ok(f.actions('text').every(a=>a.text && !/[\t\r\n]/.test(a.text)))
      assert.ok([...f.actions('key'),...f.actions('text')].every(a=>a.control && a.window===10))
      assert.ok(f.calls.every(batch=>batch.length<=32))
    }
  }
})
test('Notepad Document and multiline Edit accept bare CR readback without losing blank lines',async()=>{
  const text='one\r\n\ntwo\n'
  for(const row of [doc,{...edit,multiline:true}]) {
    const f=fixture([row]); f.native=true
    f.windows=[{window:10,pid:7,app:'Notepad',title:'Untitled'}]
    f.before=([a])=>{ if(a.op==='settle') f.rows[0].value=f.rows[0].value.replaceAll('\n','\r') }
    const r=await f.exec([{...fill,text,multiline:true},{op:'assert',...equals(text)}],{verify:[equals('one\n\ntwo\n')]})
    success(r)
    assert.equal(f.rows[0].value,'one\r\rtwo\r')
    assert.equal(f.actions('settle').length,1)
    assert.equal((await f.exec([],{verify:[equals('one\ntwo\n')]})).ok,false)
  }
})
test('unproven browser Documents and read-only controls never receive replacement keys',async()=>{
  for(const [app,c] of [['msedge',doc],['chrome',{...doc,multiline:true}],['Notepad',{...doc,readOnly:true}],
    ['Notepad',{...doc,writable:false}],['Other',{...doc,writable:true,readOnly:true}]]) {
    const f=fixture([c]); f.windows=[{window:10,pid:7,app,title:'Notepad'}]
    const r=await f.exec([{...fill,multiline:true,text:'a\nb'}])
    assert.equal(r.code,'EDITOR_UNSUPPORTED')
    for(const op of ['click','key','text','setValue']) assert.equal(f.actions(op).length,0)
  }
})
test('multiline Edit uses direct setValue with LF, preserves spaces and never sends keyboard fallback',async()=>{
  for(const multiline of [true,undefined]) {
    const f=fixture([{...edit,multiline:true}]); f.native=true
    const text=' a\r\nb\t \n\n'
    f.before=([a])=>{ if(a.op==='settle') f.rows[0].value=' a\r\nb\t \r\n\r\n' }
    success(await f.exec([{...fill,text,...(multiline && {multiline})}],{verify:[equals(text)]}))
    assert.equal(f.actions('setValue')[0].text,' a\nb\t \n\n')
    assert.equal(f.actions('key').length,0)
  }
  for(const row of [edit,{...edit,multiline:false},{...edit,multiline:true}]) {
    const f=fixture([row])
    const r=await f.exec([{...fill,text:'a\nb',multiline:true}])
    assert.equal(r.ok,false)
    assert.equal(f.actions('setValue').length,row.multiline?1:0)
    assert.equal(f.actions('click').length,0)
    assert.equal(f.actions('key').length,0)
  }
})
test('hover prefers control, falls back to integer screen coordinates only on capability refusal and never clicks',async()=>{
  for(const mode of ['native','legacy','refused','thrown','uncertain']) {
    const f=fixture(); f.native=true
    if(mode==='legacy') f.controller.supportsMoveControl=false
    f.before=([a])=>{
      if(a.op!=='move' || !a.control) return
      if(mode==='thrown') throw Error('Unexpected field for move: control')
      if(mode==='refused' || mode==='uncertain') return {completed:0,error:'unsupported',attempted:mode==='uncertain'}
    }
    const r=await f.exec([{op:'hover',control:1}])
    if(mode==='uncertain') { assert.equal(r.ok,false); assert.equal(f.actions('move').length,1) }
    else {
      success(r)
      const move=f.actions('move').at(-1)
      if(mode==='native') assert.ok(move.control && !('x' in move))
      else assert.deepEqual(move,{op:'move',window:10,x:10,y:15})
    }
    assert.equal(f.actions('click').length,0)
  }
})
test('wait sends bare duration then observes original owner, without refocusing or intervening settle',async()=>{
  const f=fixture(); f.native=true
  success(await f.exec([{op:'hover',name:'Save',role:'Button',exact:true},{op:'wait',ms:1}]))
  assert.deepEqual(f.actions('wait'),[{op:'wait',ms:1}])
  assert.equal(f.scans,2)
  assert.equal(f.actions('settle').length,0)
  f.before=([a])=>{ if(a.op==='wait') f.fg=99 }
  assert.equal((await f.exec([{op:'wait',ms:5},click])).ok,false)
  assert.equal(f.actions('focus').length,0)
  assert.equal(f.actions('click').length,0)
})
test('paste sends literal code and large multiline values once each, bare paste keeps Ctrl+V',async()=>{
  const f=fixture([{...edit,type:'Document',focused:true,writable:true}])
  const code='<!doctype html>\n<script>const s=`${x}`</script>'
  const huge='😀\t\n'.repeat(16384)
  success(await f.exec([{op:'paste',text:code},{op:'paste',target:'Email',value:huge},{op:'paste'}]))
  const pastes=f.actions('pasteText')
  assert.deepEqual(pastes.map(a=>a.text),[code,huge])
  assert.ok(pastes.every(a=>a.window===10 && a.control>0))
  assert.equal(f.rows[0].value,code+huge)
  assert.deepEqual(f.actions('key').map(a=>a.keys),['ctrl+v'])
  assert.equal(f.actions('text').length,0)
  assert.equal(f.actions('click').length,0)
})
test('paste requires focus and a writable editor and never replays uncertain input',async()=>{
  for(const flags of [{focused:false},{readOnly:true},{writable:false},{isPassword:true}]) {
    const f=fixture([{...edit,focused:true,...flags}])
    assert.equal((await f.exec([{op:'paste',target:'Email',text:'abc'}])).ok,false)
    assert.equal(f.actions('pasteText').length,0)
  }
  const f=fixture([{...edit,focused:true}])
  f.before=([a])=>a.op==='pasteText' && {completed:0,attempted:true,uncertain:true,error:'Clipboard changed'}
  assert.equal((await f.exec([{op:'paste',value:'\t\n'},{op:'paste'}])).ok,false)
  assert.equal(f.actions('pasteText').length,1)
  assert.equal(f.actions('key').length,0)
  assert.equal(f.actions('text').length,0)
})
test('type points to paste for multiline and oversized text',()=>{
  for(const text of ['a\nb','x'.repeat(65537)])
    assert.throws(()=>compileMacro({steps:[{op:'type',text}]}),e=>e.hint?.includes('paste'))
})
const strokeKey=keys=>({op:'key',keys})
function keyboardFixture(rows=[],partial=true) {
  const f=fixture(rows)
  f.windows=[{window:10,pid:7,app:'Writer',title:'Draft'}]
  f.native=true
  f.partial=partial
  f.hidden=!rows.length
  const run=f.controller.run
  f.controller.run=async(session,actions)=>{
    const r=await run(session,actions)
    for(const item of r.results??[]) if(item?.ui) item.ui.partial=partial
    return r
  }
  return f
}
test('plain keys and a final Enter share a guarded request with one settle',async()=>{
  const f=keyboardFixture()
  const keys=['minus','2','period','3','enter']
  const r=await f.exec(keys.map(strokeKey),{returnUi:false})
  success(r)
  assert.equal(r.stepsExecuted,keys.length)
  assert.deepEqual(f.calls.filter(a=>a[0].op==='key').map(a=>a.map(k=>k.keys)),[keys])
  assert.equal(f.actions('settle').length,1)
  assert.equal(f.actions('ui').length,1)
  const g=keyboardFixture()
  success(await g.exec(['a','b','delete','c','d'].map(strokeKey)))
  assert.deepEqual(g.calls.filter(a=>a[0].op==='key').map(a=>a.length),[2,1,2])
  assert.equal(g.actions('key')[2].title,'Draft')
})
test('nothing shares a request with the space before it, which can open something',async()=>{
  const f=keyboardFixture()
  success(await f.exec(['a','shift+space','enter'].map(strokeKey)))
  assert.deepEqual(f.calls.filter(a=>a[0].op==='key').map(a=>a.map(k=>k.keys)),[['a','shift+space'],['enter']])
})
test('frame clicks allow a key burst without walking UIA or a guarded type on an unlisted field',async()=>{
  const keys=keyboardFixture()
  success(await keys.exec([frameClick,strokeKey('1'),strokeKey('2'),strokeKey('enter'),pause],{pid:7,returnUi:false}))
  assert.equal(keys.calls.filter(a=>a[0].op==='key').length,1)
  assert.equal(keys.calls.slice(0,keys.calls.findIndex(a=>a[0].op==='key')).flat().some(a=>a.op==='ui'),false)
  const f=keyboardFixture()
  const r=await f.exec([frameClick,{op:'type',text:'42'}],{pid:7})
  success(r)
  assert.equal(f.actions('text').length,1)
  assert.ok(r.unverified)
})
test('keyboard batches report only completed steps and never replay on focus loss or Escape',async()=>{
  for(const stop of [{error:'Focus changed.'},{stopped:'escape'}]) {
    const f=keyboardFixture()
    f.before=([a])=>a.op==='key'?{completed:2,...stop}:undefined
    const r=await f.exec(['1','2','3','enter'].map(strokeKey))
    assert.equal(r.ok,false)
    assert.equal(r.stepsExecuted,2)
    assert.equal(r.failedAt,2)
    assert.equal(r.completed,2)
    assert.equal(f.calls.filter(a=>a[0].op==='key').length,1)
    assert.ok(!r.resumeId)
  }
})
test('select-all and type share a packet, then Enter waits for field proof',async()=>{
  for(const exposed of [false,true]) {
    const f=keyboardFixture(exposed?[{...edit,focused:true,name:'Quantity'}]:[],!exposed)
    const r=await f.exec([strokeKey('alt+n'),strokeKey('ctrl+a'),{op:'type',text:'42'},strokeKey('enter')])
    const packet=f.calls.find(a=>a.some(k=>k.op==='text'))
    assert.deepEqual(packet?.map(a=>a.op),['key','text'],r.error)
    assert.equal(packet[0].title,'Draft')
    assert.equal(packet[0].keys,'ctrl+a')
    assert.equal(r.stepsExecuted,exposed?4:3)
    assert.equal(r.ok,exposed,r.error)
    assert.equal(f.actions('key').some(k=>k.keys==='enter'),exposed)
    if(!exposed) assert.ok(r.unverified)
  }
})
test('partial native typing requires a prior caret in this session, window and process',async()=>{
  const type={op:'type',text:'42'}
  const f=keyboardFixture()
  assert.equal((await f.exec([type])).ok,false)
  success(await f.exec([strokeKey('f2')]))
  const r=await f.exec([type])
  success(r)
  assert.ok(r.unverified)
  assert.equal(f.actions('text').length,1)
  for(const mismatch of [{session:'other'},{window:20},{pid:8}]) {
    const g=keyboardFixture()
    const caret={session:'session',window:10,pid:7,...mismatch}
    assert.equal((await g.exec([type],{},{caret})).ok,false)
    assert.equal(g.actions('text').length,0)
  }
})
test('caret placement cannot override a password, button, read-only editor or browser',async()=>{
  for(const row of [{...edit,isPassword:true},button,{...edit,readOnly:true},null]) {
    const f=keyboardFixture(row?[{...row,focused:true}]:[])
    if(!row) f.windows[0].app='chrome'
    const r=await f.exec([strokeKey('ctrl+a'),{op:'type',text:'42'}])
    assert.equal(r.ok,false)
    assert.equal(f.actions('text').length,0)
  }
})
test('type and paste use focused caret or explicit target, preserve selection and accept singular key',async()=>{
  const f=fixture([{...edit,focused:true}]); f.native=true
  const steps=[{op:'type',control:1,text:'new'},{op:'paste',target:'Email'},{op:'type',text:' '},{op:'paste'}]
  // Enter at a named field needs the same proof as Enter without one.
  success(await f.exec([...steps,{op:'assert',...equals(' ')},{op:'key',key:'enter',target:'Email'}]))
  assert.deepEqual(f.actions('text').map(a=>a.text),['new',' '])
  assert.deepEqual(f.actions('key').map(a=>a.keys),['ctrl+v','ctrl+v','enter'])
  assert.ok([...f.actions('key'),...f.actions('text')].every(a=>a.control && a.window===10))
  assert.equal(f.actions('click').length,0)
  assert.equal(f.actions('setValue').length,0)
  f.rows[0].focused=false
  for(const step of [{op:'type',text:'test'},{op:'paste',name:'Email'},{op:'key',target:'Email',key:'enter'}])
    assert.equal((await f.exec([step])).ok,false)
  assert.equal(f.actions('key').length,3)
  assert.equal(f.actions('text').length,2)
})
test('filtered output preserves explicit false and true flags for diagnosis',async()=>{
  const flags={offscreen:true,focused:false,writable:false,readOnly:true,disabled:true,truncated:false,valueCut:true,multiline:false}
  const f=fixture([{...edit,...flags}])
  const r=await f.exec([],{filter:'Email'})
  success(r)
  for(const [k,v] of Object.entries(flags)) assert.equal(r.controls[0][k],v)
})

const resetPair=(pid=7)=>({completed:2,displayReset:true,foreground:10,results:[
  {window:10,pid,active:true},{window:10,controls:[{...button,name:'Stale',control:999}]}]})
test('scan and waitFor discard one reset snapshot and pin the original PID without focusing',async()=>{
  for(const steps of [[],[{op:'waitFor',target:'Save',ms:200}]]) {
    const f=fixture()
    f.before=([a])=>{ if(a.op==='state' && f.actions('state').length===1) return resetPair() }
    const r=await f.exec(steps)
    success(r)
    assert.equal(r.controls[0].name,'Save')
    assert.equal(f.actions('state').length,2)
    assert.equal(r.displayRecovered,true)
    assert.equal(f.actions('focus').length,0)
  }
})
test('persistent reset, changed owner, popup, focus loss or physical stop cannot continue to input',async()=>{
  for(const mode of ['twice','pid','popup','focus','stop']) {
    const f=fixture()
    f.before=([a])=>{
      if(a.op!=='state') return
      if(mode==='twice' || f.actions('state').length===1) {
        if(mode==='stop') return {...resetPair(),stopped:'display_changed'}
        if(mode==='popup') f.fg=20
        if(mode==='focus') f.fg=99
        return resetPair(mode==='pid'?8:7)
      }
    }
    const r=await f.exec([{op:'waitFor',target:'Save',ms:150},click])
    assert.equal(r.ok,false)
    if(mode==='stop') assert.equal(r.stopped,'display_changed')
    if(mode==='popup') assert.equal(r.popup.window,20)
    assert.equal(f.actions('state').length,mode==='stop'?1:2)
    assert.equal(f.actions('click').length,0)
    assert.equal(f.actions('focus').length,0)
    assert.deepEqual(r.controls,[])
  }
})
test('recovered click and settle resets refresh observations and invalidate earlier screenshots',async()=>{
  for(const op of ['click','settle']) {
    const f=fixture(); f.native=true
    f.before=([a])=>{
      if(a.op===op) {
        f.rows[0].name='Done'
        return {completed:1,displayReset:true,displayRecovered:op==='click'}
      }
    }
    const r=await f.exec([{op:'shot',png:true},click],{verify:[{type:'controlExists',value:'Done'}]})
    success(r)
    assert.equal(r.shot,undefined)
    assert.equal(r.png,undefined)
    assert.equal(f.actions('click').length,1)
    assert.equal(f.scans,2)
    assert.equal(r.displayRecovered,true)
  }
})
test('unrecovered action resets do not replay input, repair, reuse controls or send dependent keys',async()=>{
  for(const [op,s] of [['click',click],['scroll',{op:'scroll',direction:'up'}],['setValue',{...fill,text:'a long replacement'}]]) {
    const f=fixture([button,edit]); f.native=true
    f.before=([a])=>{ if(a.op===op) return {completed:0,error:'stale',displayReset:true} }
    const r=await f.exec([s,{op:'key',key:'enter'}])
    assert.equal(r.ok,false)
    assert.equal(r.displayReset,true)
    assert.deepEqual(r.controls,[])
    assert.equal(f.actions(op).length,1)
    assert.equal(f.calls.at(-1)[0].op,op)
    assert.equal(f.actions('key').length,0)
  }
})
test('zero completion alone cannot authorize click, setValue, selection or file picker fallback',async()=>{
  for(const flags of [{attempted:true},{uncertain:true},{sent:true},{skipped:'guard'},{completed:1}]) {
    for(const [op,s,error] of [['click',click,'stale'],['setValue',{...fill,text:'a long replacement'},'unsupported'],
      ['selectItem',select,'SelectionItemPattern unavailable'],['filePick',{op:'filePick',path},'unsupported']]) {
      const f=fixture([button,edit,{type:'ComboBox',name:'Country'}]); f.native=true
      f.before=([a])=>{ if(a.op===op) return {completed:0,error,...flags} }
      const r=await f.exec([s])
      assert.equal(r.ok,false)
      assert.equal(f.actions(op).length,1)
      assert.equal(f.actions('click').length,op==='click'?1:0)
      assert.equal(f.actions('text').length,0)
    }
  }
})
test('attempted popup clicks, rejected native writes and transport errors cannot fall through to a new dispatch',async()=>{
  const f=fixture([{type:'ComboBox',name:'Country'}]); f.native=true
  f.onClick=()=>f.rows.push({...button,type:'ListItem',name:'Jordan'})
  f.before=([a])=>{
    if(a.op==='click' && f.actions('click').length===2)
      return {attempted:true,completed:0,error:'Point is outside the requested window or covered. Inspect owned popup window 999.'}
  }
  assert.equal((await f.exec([select])).ok,false)
  assert.equal(f.actions('click').length,2)
  for(const result of [{completed:0,error:'Control is disabled'},{completed:1,results:[{set:false}]},Error('rejected')]) {
    const g=fixture([edit]); g.native=true
    g.before=([a])=>{ if(a.op==='setValue') { if(result instanceof Error) throw result; return result } }
    assert.equal((await g.exec([{...fill,text:'a long replacement'}])).ok,false)
    assert.equal(g.actions('click').length,0)
  }
})
test('final close actions handle Window unavailable, clear old UI and never verify it',async()=>{
  for(const name of ['Close','Close Notepad','Yes','OK','No','Cancel',"Don't Save",'Don’t Save','Exit','Quit','alt+f4']) {
    const f=fixture([{...button,name},edit]); f.native=true
    const step=name==='alt+f4'?{op:'key',key:name}:{op:'click',target:name}
    f.before=([a])=>{ if(a.op==='settle') return {completed:0,error:'Window unavailable.'} }
    const r=await f.exec([step])
    success(r)
    assert.equal(r.windowClosed,true)
    assert.deepEqual(r.controls,[])
    assert.equal(f.actions('settle').length,1)
    const failed=await f.exec([step],{verify:[{type:'controlExists',value:'Email'}]})
    assert.equal(failed.ok,false)
    assert.equal(failed.windowClosed,true)
    assert.match(failed.error,/closed window/)
  }
})
test('only a final left click on a file dialog Save or Open button tolerates disappearance',async()=>{
  for(const [name,title,className,expected,mouse='left',next=false] of [
    ['Save','Choose a file','#32770',true],['Open','Open file',undefined,true],['Save','Save As',undefined,true],
    ['Open','Editor',undefined,false],['Save','Save As','#32770',false,'right'],['Open','Open','#32770',false,'left',true]]) {
    const f=fixture([{...button,name}]); f.native=true
    f.windows=[{window:10,pid:7,title,className}]
    f.before=([a])=>{ if(a.op==='settle') return {completed:0,error:'Window unavailable. Refresh windows.'} }
    const r=await f.exec([{op:'click',name,button:mouse},...(next?[{op:'key',key:'enter'}]:[])])
    assert.equal(r.ok,expected)
    assert.equal(!!r.windowClosed,expected)
    if(expected) assert.deepEqual(r.controls,[])
    else assert.match(r.error,/Window unavailable/)
    assert.equal(f.actions('key').length,0)
  }
})
test('close during fallback scan is tolerated only for a final close, and an owned save prompt still fails',async()=>{
  for(const [target,next] of [['Close',false],['Save',false],['Close',true]]) {
    const f=fixture([{...button,name:target}])
    f.before=([a])=>{ if(a.op==='state' && f.actions('click').length) throw Error('Window unavailable') }
    const r=await f.exec([{op:'click',target},...(next?[{op:'key',key:'enter'}]:[])])
    assert.equal(r.ok,target==='Close' && !next)
    assert.equal(f.actions('key').length,0)
  }
  const f=fixture()
  f.before=([a])=>{ if(a.op==='key') f.fg=20 }
  const r=await f.exec([{op:'key',keys:'alt+f4'}])
  assert.equal(r.ok,false)
  assert.equal(r.popup.window,20)
  assert.equal(f.actions('key').length,1)
})
test('window switch verifies PID and title, clears prior frame, changes scope and skips prior close settle',async()=>{
  const f=fixture([{...button,name:'Cancel'}]); f.native=true
  f.windows=[{window:10,pid:7,title:'A'},{window:30,pid:7,title:'Work'}]
  const step={op:'window',window:30,pid:7,titlePattern:'(?i)^work$',scope:'window'}
  const r=await f.exec([{op:'shot'},{op:'click',name:'Cancel'},step,{op:'key',key:'tab'}])
  success(r)
  assert.equal(r.window,30)
  assert.equal(r.shot,undefined)
  assert.equal(f.actions('launch').length,0)
  assert.equal(f.actions('key')[0].window,30)
  assert.ok(f.actions('settle').every(a=>a.window===30 && a.scope==='window'))
  for(const bad of [{pid:99},{titlePattern:'No match'},{window:999}]) {
    const g=fixture(); g.windows=f.windows
    assert.equal((await g.exec([{...step,...bad},click])).ok,false)
    assert.equal(g.actions('click').length,0)
    assert.equal(g.actions('focus').length,0)
  }
})
test('wrong initial PID or title never captures a clipboard shot, and document switches refresh shortcut title',async()=>{
  for(const spec of [{pid:8},{titlePattern:'wrong'}]) {
    const f=fixture()
    assert.equal((await f.exec([{op:'shot',copyToClipboard:true}],spec)).ok,false)
    assert.equal(f.actions('shot').length,0)
  }
  const f=fixture(); f.native=true
  f.before=([a])=>{ if(a.keys==='ctrl+tab') f.windows=[{window:10,pid:7,title:'Next tab'}] }
  success(await f.exec([{op:'key',key:'ctrl+tab'},{op:'key',key:'ctrl+v'}]))
  assert.equal(f.actions('key')[1].title,'Next tab')
})
test('friendly aliases and hosted content match the requested process without relaunching',async()=>{
  for(const [app,process] of [['calc','CalculatorApp.exe'],['calculator','calc'],['calc.exe','Calculator'],
    ['edge','msedge'],['Google Chrome','chrome.exe'],['chrome','chrome'],['explorer','explorer.exe'],
    ['File Explorer','Explorer'],['notepad','Notepad.exe'],['calculator','ApplicationFrameHost.exe']]) {
    const f=fixture(); f.native=true
    f.windows=[{window:10,pid:7,title:app,app:'Other'},{window:30,pid:7,title:'Work',app:process,
      ...(process==='ApplicationFrameHost.exe' && {contentApp:'CalculatorApp'})}]
    const r=await f.exec([{op:'open',app,ms:40},click])
    success(r)
    assert.equal(r.window,30)
    assert.equal(f.actions('launch').length,0)
    assert.equal(f.actions('click')[0].window,30)
  }
})
test('title and launch PID cannot override executable identity, ambiguous matches or stale launch windows',async()=>{
  for(const [app,step] of [['Notepad',{op:'open',app:'Discord',titlePattern:'Editor'}],
    ['chrome',{op:'open',app:'Spotify'}],['ApplicationFrameHost',{op:'open',app:'calc',titlePattern:'Editor'}],
    ['Notepad',{op:'launch',app:'Notepad'}]]) {
    const f=fixture()
    f.windows=[{window:10,pid:7,app,title:'Spotify - My Editor'}]
    const r=await f.exec([{...step,ms:10},{op:'key',key:'ctrl+v'}])
    assert.equal(r.ok,false)
    assert.equal(f.actions('key').length,0)
    assert.equal(f.actions('focus').length,0)
    assert.equal(f.actions('launch').length,1)
  }
  const f=fixture()
  f.windows=[30,40].map(window=>({window,pid:7,app:'chrome',title:'Work'}))
  const r=await f.exec([{op:'open',app:'chrome'},click])
  assert.equal(r.ok,false)
  assert.equal(r.candidates.length,2)
  assert.equal(f.actions('focus').length,0)
  assert.equal(f.actions('launch').length,0)
})

test('reset during stale-control refresh cancels the pending retry',async()=>{
  const f=fixture()
  f.before=([a])=>{
    if(a.op==='click') return {completed:0,error:'stale'}
    if(a.op==='state' && f.actions('state').length===2) return resetPair()
  }
  const r=await f.exec([click])
  assert.equal(r.ok,false)
  assert.equal(r.displayRecovered,true)
  assert.equal(f.actions('click').length,1)
})
test('fallback settle clears the first snapshot if the window closes during a later observation',async()=>{
  const f=fixture([{...button,name:'Close'},edit])
  f.before=([a])=>{ if(a.op==='state' && f.actions('state').length===3) return {completed:0,error:'Window unavailable. Refresh windows.'} }
  const r=await f.exec([{op:'click',target:'Close'}])
  success(r)
  assert.equal(r.windowClosed,true)
  assert.deepEqual(r.controls,[])
})
test('a recovered display during a write compares only fresh controls and cannot repair a mismatch',async()=>{
  for(const value of ['abc','wrong']) {
    const f=fixture([{...edit,value:'abc'}]); f.native=true
    f.before=actions=>{
      if(actions[0].op==='click') {
        f.rows[0].value=value
        return {completed:actions.length,displayReset:true,displayRecovered:true}
      }
    }
    const r=await f.exec([{...fill,enter:true}])
    assert.equal(r.ok,value==='abc')
    assert.equal(r.repairs,0)
    assert.equal(f.actions('text').length,1)
    assert.equal(f.actions('key').some(a=>a.keys==='enter'),value==='abc')
  }
})
test('title guard rejects wrong background owner before focusing or binding a control',async()=>{
  const f=fixture()
  f.fg=90
  const r=await f.exec([{op:'click',control:1}],{titlePattern:'Other'})
  assert.equal(r.ok,false)
  assert.equal(f.actions('focus').length,0)
  assert.equal(f.actions('ui').length,0)
  assert.equal(f.actions('click').length,0)
})
test('a background minimized owner is restored before binding IDs and focusing is never repeated',async()=>{
  const f=fixture(); f.native=true; f.fg=90
  f.before=([a])=>{
    if(a.op==='state' && f.fg!==10)
      return {completed:1,foreground:90,results:[{window:10,pid:7,minimized:true,active:false}]}
  }
  success(await f.exec([{op:'click',control:1}],{pid:7}))
  assert.deepEqual(f.calls.slice(0,3).map(batch=>batch[0].op),['state','focus','ui'])
  assert.equal(f.actions('focus').length,1)
})
test('exact unsupported Document cannot redirect a fill into another field or an alias',async()=>{
  const f=fixture([doc,{...edit,name:'Email address'}])
  const r=await f.exec([fill],{},{playbook:{lookupAlias:()=>({name:'Email address'})}})
  assert.equal(r.code,'EDITOR_UNSUPPORTED')
  assert.equal(f.actions('click').length,0)
})
test('waitFor requires complete exact names and the requested title for absence',async()=>{
  for(const step of [{name:'Save',exact:true},{name:'Missing',absent:true,title:'Wrong'}]) {
    const f=fixture([{...button,truncated:!!step.exact}])
    assert.equal((await f.exec([{op:'waitFor',...step,ms:5}])).ok,false)
  }
})
test('local workflow restrictions are preflighted before earlier actions',async()=>{
  const f=fixture()
  for(const opts of [{goal:'a\nb'},{maxTurns:31},{files:[path,path]},{files:['C:\\..\\bad.txt']}]) {
    const r=await f.exec([click,{op:'local',goal:'Test',...opts}],{},{runLocalSubgoal:async()=>({ok:true})})
    assert.equal(r.phase,'compile')
    assert.equal(r.failedAt,1)
  }
  assert.equal(f.calls.length,0)
})

test('controller path verifies auto-formatted cards without requiring literal native setter equality',async()=>{
  const f=fixture([edit]); f.native=true
  // Exercise the shipped adapter policy with only the in-memory run implementation.
  f.controller=Object.assign(Object.create(Controller.prototype),{run:f.controller.run})
  f.before=([a])=>{ if(a.op==='settle') f.rows[0].value='4242 4242 4242 4242' }
  const r=await f.exec([{...fill,text:card}],{verify:[equals(card)]})
  success(r)
  assert.equal(f.actions('setValue').length,0)
  assert.equal(f.actions('text').length,1)
  assert.equal(f.actions('text')[0].text,card)
  assert.equal(r.repairs,0)
})

import {formatDenseMacroResult} from '../scripts/macro.mjs'
import {recordVerifiedMacro,lookupCompiledMacro,instantiateCompiledMacro} from '../scripts/workflow-jit.mjs'

test('v5 refuses substitutions and digit changes and reports extra words',async()=>{
  for(const [target,name] of [['Remove item 3','Remove item 5'],['Billing street address','Shipping street address'],['Item 5','Item']]) {
    const f=fixture([{...button,name}])
    assert.equal((await f.exec([{op:'click',target}])).ok,false)
    assert.equal(f.actions('click').length,0)
  }
  const f=fixture([{...button,name:'Save changes'}])
  assert.deepEqual((await f.exec([click])).bound,[{step:0,requested:'Save',actual:'Save changes'}])
})
test('v5 commits require exact verified input and cannot repeat',async()=>{
  const f=fixture([edit,{...button,name:'Place Order'}])
  const order={op:'click',target:'Place Order'}
  for(const steps of [[{...order,target:'Place'}],[{...fill,verify:false},order],
    [{...order,repeat:{max:2,until:{type:'controlExists',value:'Done'}}}]]) {
    assert.equal((await f.exec(steps)).ok,false)
  }
  assert.equal(f.actions('click').some(a=>a.control===f.rows[1].control),false)
  success(await f.exec([fill,order]))
})
test('v5 form preflights every binding before editing',async()=>{
  const f=fixture([edit,{...edit,name:'Name'},{...edit,name:'Name'}])
  const r=await f.exec([{op:'fillForm',fields:{Email:'a',Name:'b'}}],{returnUi:false})
  assert.ok(r.candidates && r.controls.length)
  assert.equal(f.actions('text').length,0)
  assert.equal(f.actions('setValue').length,0)
})
test('v5 form batches normalized labels and radio with one settle',async()=>{
  const f=fixture([{...edit,name:'Email *'},{...edit,name:'Code (optional)'},{type:'RadioButton',name:'Express',selected:false}])
  f.native=true
  const r=await f.exec([{op:'fillForm',fields:{Email:'a',Code:'b',Express:true}}])
  success(r)
  assert.deepEqual(f.rows.map(c=>c.value??c.selected),['a','b',true])
  assert.equal(f.actions('settle').length,1)
  assert.equal(r.stepsExecuted,1)
})
test('v5 browser short values and formatted variants use setValue',async()=>{
  const f=fixture([edit,{...edit,name:'Expiry'}])
  f.native=true
  f.before=([a])=>a.op==='state'?{completed:2,foreground:10,results:[{window:10,pid:7,active:true,app:'chrome'}, {window:10,controls:structuredClone(f.rows)}]}:null
  success(await f.exec([{op:'fillForm',fields:{Email:'x',Expiry:{value:'1228',format:'expiry'}}}]))
  assert.equal(f.actions('setValue')[0].text,'x')
  assert.ok(f.actions('setValue')[1].acceptedValues.includes('12/28'))
})
test('v5 polling and geometry assertions include offscreen text and respect absence',async()=>{
  const f=fixture([{type:'Text',name:'Total',offscreen:true,rect:[1,2]}])
  f.onScan=rows=>{ if(f.scans===2) rows.push({type:'Text',name:'$22',offscreen:true,rect:[55,2]}) }
  success(await f.exec([{op:'assert',type:'anyTextIncludes',value:'$22',ms:400},
    {op:'assert',type:'textNear',name:'Total',value:'$22'},{op:'assert',type:'controlAbsent',value:'Other'}]))
  assert.equal((await f.exec([{op:'assert',type:'controlAbsent',value:'Total'}])).ok,false)
})
test('v5 extract, exact fallback, guard, repeat and resume metadata',async()=>{
  const f=fixture([{...edit,name:'Source',value:'abc'},edit,button])
  f.native=true
  f.onClick=()=>f.rows.push({type:'Text',name:'Done'})
  const r=await f.exec([{op:'extract',target:'Source',into:'v'},
    {op:'fill',target:'Email',value:'$'+'{v}',when:{check:{type:'controlExists',value:'Source'}}},
    {op:'click',target:['Missing','Save'],repeat:{max:2,until:{type:'controlExists',value:'Done'}}},
    {op:'click',target:'Missing'}])
  assert.equal(f.rows[1].value,'abc')
  assert.ok(r.resumeId && r.remainingSteps.length===1)
  assert.equal(r.failedAt,3)
  assert.throws(()=>compileMacro({steps:[{op:'click',target:'$'+'{v}'}]}))
})
test('v5 pixel and native steps skip all UIA scans and settles',async()=>{
  const f=fixture()
  f.before=([a])=>a.op==='shot'?null:{completed:1,foreground:10,results:[a.op==='ocr'?{lines:[]}:{ok:true}]}
  const steps=[{op:'click',frame:1,x:2,y:3},{op:'watch',frame:1,ms:100},{op:'ocr'},
    {op:'reflex',color:'#000000'},{op:'activate',control:1,background:true},{op:'pageText'},{op:'moveRel',dx:1,dy:2}]
  success(await f.exec(steps,{shot:{marks:true}}))
  assert.equal(f.actions('ui').length+f.actions('settle').length,0)
  assert.equal(f.actions('shot')[0].marks,true)
})
test('v5 literal dollar, regex rejection, aggregate errors and dense injection escaping',async()=>{
  const f=fixture([button,...Array.from({length:20},(_,i)=>({type:'Text',name:'Line '+i})),
    {type:'Text',name:'Order Total'},{type:'Text',name:'$1,802.96'}])
  assert.equal((await f.exec([],{filter:'$'})).controls.length,1)
  assert.throws(()=>compileMacro({filter:'/$/'}))
  assert.throws(()=>compileMacro({steps:[{...click,targt:'a'},{...click,nme:'a'}]}),e=>e.errors.length===2 && /Did you mean/.test(e.hint))
  const r=await f.exec([],{}, {format:'dense'})
  assert.ok(r.dense.includes('t "Order Total" ="$1,802.96"'))
  const text=formatDenseMacroResult({window:1,title:'a\nb',controls:[{...edit,control:40,name:'a\nb',offscreen:true}]})
  assert.equal(text.split('\n').length,3)
  assert.ok(text.includes('40 e^'))
})
test('v5 JIT promotes stable selectors without persisting values or healing commits',()=>{
  const meta={id:'checkout',verified:true},steps=[{...fill,text:'secret'},{op:'click',target:'Place Order'}]
  const bound=[{step:0,automationId:'email',type:'Edit',landmark:'Checkout'}]
  recordVerifiedMacro(meta,steps,bound)
  assert.equal(lookupCompiledMacro(meta),null)
  recordVerifiedMacro(meta,steps,bound)
  const entry=lookupCompiledMacro(meta)
  assert.ok(!JSON.stringify(entry).includes('secret'))
  assert.equal(instantiateCompiledMacro(entry,{Email:'new'})[0].value,'new')
  assert.throws(()=>instantiateCompiledMacro(entry,{Email:'new',controls:[{...edit,automationId:'email'},{...button,name:'Buy'}]}))
})
test('v5 dismiss acts only after a missing target or confirmed zero dispatch',async()=>{
  for(const attempted of [false,true]) {
    const f=fixture([button,{...button,name:'Accept Cookies'}])
    f.native=true
    let blocked=true
    f.before=([a])=>a.op==='click' && blocked && a.control===f.rows[0].control?
      {completed:0,attempted,error:'Control covered'}:null
    f.onClick=c=>{ if(c.name==='Accept Cookies') blocked=false }
    const r=await f.exec([click],{dismiss:['Accept Cookies']})
    assert.equal(r.ok,!attempted)
    assert.equal(f.actions('click').length,attempted?1:3)
  }
})
test('v5 mixed form selects and scrolls after verified visible edits',async()=>{
  const f=fixture([edit,{type:'ComboBox',name:'Country'},{...edit,name:'Postal',offscreen:true}])
  f.native=true
  f.before=([a])=>{
    if(a.op==='selectItem') {
      f.rows[1].value=a.option
      return {completed:1}
    }
  }
  success(await f.exec([{op:'fillForm',fields:{Postal:'123',Email:'a',Country:'Canada'}}]))
  assert.deepEqual(f.rows.map(c=>c.value),['a','Canada','123'])
  assert.equal(f.actions('scrollIntoView').length,1)
})
test('v5 binds an offscreen ID with explicit permission before scrolling',async()=>{
  const f=fixture([{...button,offscreen:true}])
  f.native=true
  success(await f.exec([{op:'click',control:1}]))
  assert.equal(f.actions('ui')[0].allowOffscreen,true)
  assert.equal(f.actions('scrollIntoView').length,1)
})
test('v5 rerender retry and unsettled native view avoid redundant scans',async()=>{
  const f=fixture()
  f.native=true
  f.before=([a])=>{
    if(a.op==='click' && f.actions('click').length===1) return {completed:0,error:'Control changed or left the screen'}
    if(a.op==='settle') return {completed:1,foreground:10,results:[{settled:false,state:{window:10,pid:7,active:true},ui:{window:10,controls:f.rows}}]}
  }
  success(await f.exec([click]))
  assert.equal(f.actions('click').length,2)
  assert.equal(f.scans,2)
})

test('v5 preflight validates nested fields, holds, regions and color budgets before writing',()=>{
  for(const bad of [
    {op:'fillForm',fields:{Email:{value:'x',verify:false}}},
    {op:'fillForm',fields:{Email:null}},
    {op:'fillForm',fields:{Email:123}},
    {op:'reflex',color:'red',tol:2},{op:'reflex',color:'blue',times:51},
    {op:'reflex',color:'blue',region:[0,0,1,0]},{op:'reflex',frame:5,x:12},
    {op:'reflex',color:'#111111',x:12,y:2},{op:'activate',control:1,action:'delete'},
    {op:'key',key:'a',hold:9},{op:'click',frame:3,x:1,y:2,hold:5001}
  ]) assert.throws(()=>compileMacro({steps:[fill,bad]}),e=>e.index===1)
  assert.throws(()=>validate([{op:'setValue',window:1,control:2,text:'a',acceptedValues:[42]}]))
  assert.throws(()=>compileMacro({steps:Array(64).fill(click),shot:true}))
})

test('v5 exact commits resist partial targets, ID-only clicks, repeated clicks and unverified fills',async()=>{
  for(const verb of ['Buy','Pay','Delete','Purge','Transfer','Place Order','Send','Publish','Submit','Purchase','Pay\u200b']) {
    const target=verb+' now'
    const f=fixture([edit,{...button,name:target}])
    f.native=true
    const action={op:'click',target}
    for(const steps of [[{op:'click',control:f.rows[1].control}],[{...action,target:'now'}],[{...action,double:true}],
      [{...action,hold:500}],[{...fill,verify:false},action],
      [{...action,repeat:{max:2,until:{type:'controlExists',value:'Done'}}}]]) {
      assert.equal((await f.exec(steps)).ok,false,verb)
    }
    assert.equal(f.actions('click').filter(a=>!a.editOnly).length,0)
    success(await f.exec([fill,action]))
  }
})

test('only explicit successful field verification clears prior edits until the next edit',async()=>{
  const f=fixture([{...edit,focused:true},{...button,name:'Submit'}])
  f.native=true
  const type={op:'type',text:'abc'}, check={op:'assert',...equals('abc')}, submit={op:'click',target:'Submit'}
  assert.match((await f.exec([type,submit])).error,/unverified.*fieldEquals/i)
  assert.equal((await f.exec([type],{verify:[equals('wrong')]})).unverified,true)
  assert.match((await f.exec([type,{...submit,when:equals('abc')}])).error,/unverified.*fieldEquals/i)
  assert.match((await f.exec([type,{...submit,double:true}])).error,/Commit requires exact label/)
  for(const step of [type,{op:'paste',text:'x'},{...fill,verify:false}])
    assert.match((await f.exec([type,check,step,submit])).error,/unverified.*fieldEquals/i)
  assert.equal(f.actions('click').filter(a=>!a.editOnly).length,0)
  success(await f.exec([type,check,submit]))
  const verified=await f.exec([],{verify:[equals('abc')]},{unverified:true})
  success(verified)
  assert.ok(!verified.unverified)
})

test('v5 form verifies browser display variants, empty input, radio, checkbox and combo',async()=>{
  const f=fixture(['Card','Expiry','Phone','Empty'].map(name=>({...edit,name})).concat(
    {type:'RadioButton',name:'Express',selected:false},{type:'CheckBox',name:'Gift',toggle:'Off'},
    {type:'ComboBox',name:'Country',value:''}))
  f.windows=[{window:10,pid:7,app:'chrome',title:'Checkout'}]
  f.native=true
  const variants=['4242 4242 4242 4242','12/28','(212) 555-0123','']
  f.before=([a])=>{
    if(a.op==='setValue') {
      const i=f.rows.findIndex(c=>c.control===a.control)
      if(i<3) assert.ok(a.acceptedValues.includes(variants[i]))
      f.rows[i].value=variants[i]
      return {completed:1}
    }
    if(a.op==='selectItem') {f.rows.at(-1).value=a.option;return {completed:1}}
  }
  const step={op:'fillForm',fields:{Card:'4242424242424242',Expiry:'1228',Phone:'2125550123',Empty:'',Express:true,Gift:true,Country:'Canada'}}
  success(await f.exec([step]))
  assert.equal(f.actions('setValue').length,4)
  assert.equal(f.rows[4].selected,true)
  assert.equal(f.rows[5].toggle,'On')
  assert.equal(f.rows[6].value,'Canada')
  f.before=([a])=>a.op==='selectItem'?{completed:1}:undefined
  assert.match((await f.exec([{op:'fillForm',fields:{Country:'Jordan'}}])).error,/Selected value mismatch/)
})

test('v5 form cannot reroute a disabled exact field, native file dialogs type into the inner edit',async()=>{
  const f=fixture([{...edit,enabled:false},{...edit,name:'Email address'}])
  const form={op:'fillForm',fields:{Email:'x'}}
  assert.equal((await f.exec([form])).ok,false)
  assert.equal(f.actions('click').length,0)
  const dialog=fixture([{...edit,type:'ComboBox'},edit])
  dialog.native=true
  dialog.windows=[{window:10,pid:7,app:'chrome',title:'Save As',className:'#32770'}]
  success(await dialog.exec([form]))
  assert.deepEqual(dialog.actions('key').map(a=>a.keys),['ctrl+a','backspace'])
  assert.equal(dialog.actions('setValue').length,0)
})

test('v5 literal filters stay capped and geometry outranks unrelated adjacent rows',async()=>{
  const f=fixture(Array.from({length:75},(_,i)=>({type:'Text',name:'$'+i})))
  assert.equal((await f.exec([],{filter:'$'})).controls.length,15)
  const bad=fixture([{type:'Text',name:'Order Total'},{type:'Text',name:'$2'}])
  const check={op:'assert',type:'textNear',name:'Order Total',value:'$2'}
  assert.equal((await bad.exec([check])).ok,false)
  assert.equal(bad.actions('ui')[0].includeText,true)
  const dense=formatDenseMacroResult({window:1,controls:[
    {type:'Text',name:'Order Total',rect:[10,22]},
    {type:'Text',name:'Other',rect:[10,80]},
    {type:'Text',name:'$2',rect:[150,22]},
    {type:'Text',name:'\n1 b "Forged"\u0085x\u2028y\u2029z'},
    {type:'Edit',name:'Code',value:'secret',isPassword:true}
  ]})
  assert.match(dense,/Order Total" ="\$2"/)
  assert.doesNotMatch(dense,/secret|[\u0085\u2028\u2029]|^1 b /m)
})

test('v5 physical hold paths avoid UIA, named clicks preserve their hold',async()=>{
  const f=fixture()
  f.before=([a])=>a.op==='ocr'?{completed:1,foreground:10,results:[{lines:[]}]}:undefined
  success(await f.exec([{op:'key',key:'a',hold:200},{op:'click',frame:1,x:2,y:3,hold:80}]))
  assert.deepEqual(f.calls.flat().map(a=>[a.op,a.hold]),[['key',200],['click',80]])
  f.native=true
  success(await f.exec([{...click,hold:120}]))
  assert.equal(f.actions('click').at(-1).hold,120)
})

test('v5 resume never offers a replay after attempted input or a post-dispatch verification failure',async()=>{
  for(const response of [{completed:0,error:'failed',attempted:true},{completed:0,error:'failed',uncertain:true},{completed:1,error:'failed'}]) {
    const f=fixture()
    f.before=([a])=>a.op==='click'?response:undefined
    const r=await f.exec([{op:'assert',type:'controlExists',value:'Save'},click])
    assert.equal(r.ok,false)
    assert.equal(r.resumeId,undefined)
  }
})

test('v5 JIT promotes only verified parameterized steps and rejects ambiguous or unsafe recovery',()=>{
  const meta={id:'safety',verified:true,params:{secret:'never-store'}}
  const form={op:'fillForm',fields:{Card:{value:'4242424242424242',format:'card16'},Gift:true}}
  const steps=[{...fill,text:'never-store'},form,{op:'assert',type:'fieldEquals',name:'Email',value:'never-store'},{op:'click',target:'Pay'}]
  const hit={step:0,actual:'never-store',type:'Edit',automationId:'mail',landmark:'Billing'}
  const bound=[hit,{step:3,type:'Button',automationId:'submit',actual:'Pay'}]
  assert.equal(recordVerifiedMacro({id:'unsafe'},steps,bound),null)
  assert.equal(recordVerifiedMacro(meta,steps,[{...hit,password:true}]),null)
  assert.equal(recordVerifiedMacro(meta,[{op:'click',target:'4242 4242 4242 4242'}]),null)
  recordVerifiedMacro(meta,steps,bound)
  recordVerifiedMacro(meta,steps,bound)
  const entry=lookupCompiledMacro(meta)
  assert.ok(entry.promoted)
  assert.doesNotMatch(JSON.stringify(entry),/never-store|4242424242424242/)
  const email={...edit,control:1,automationId:'mail',landmark:'Billing',name:'Contact address'}
  const pay={...button,control:2,automationId:'submit',name:'Pay'}
  const params={Email:'fresh',Card:'1234567812345678',Gift:false,step2:'fresh'}
  const instantiate=controls=>instantiateCompiledMacro(entry,{...params,controls})
  const replay=instantiate([email,pay])
  assert.equal(replay[0].target,'Contact address')
  assert.equal(replay[1].fields.Gift,false)
  assert.equal(replay[2].value,'fresh')
  assert.equal(replay[3].target,'Pay')
  assert.doesNotThrow(()=>compileMacro({steps:replay}))
  for(const controls of [[email,email,pay],[email,{...pay,name:'Pay now'}],[email,{...pay,automationId:'other'}],
    [{...email,landmark:'Shipping'},pay],[{...email,name:'Transfer'},pay],[{...email,disabled:true},pay]]) {
    assert.throws(()=>instantiate(controls))
  }
  assert.throws(()=>instantiateCompiledMacro(entry,{Email:'x',step1:'reuse',step2:'x'}))
})

test('v5 stale bindings report the exact failed step and fresh compact UI without running earlier actions',async()=>{
  const f=fixture()
  f.before=([a])=>a.control===99?{completed:0,error:'stale control'}:null
  const r=await f.exec([click,{op:'click',control:99}],{returnUi:false})
  assert.equal(r.failedAt,1)
  assert.equal(r.phase,'bind')
  assert.equal(r.stepsExecuted,0)
  assert.equal(r.controls[0].name,'Save')
  assert.equal(f.actions('click').length,0)
  assert.equal(r.resumeId,undefined)
})

test('v5 exact offscreen field wins over a fuzzy visible namesake',async()=>{
  const f=fixture([{...edit,offscreen:true},{...edit,name:'Email address'}])
  f.native=true
  success(await f.exec([fill]))
  assert.equal(f.actions('scrollIntoView').length,1)
  assert.deepEqual(f.rows.map(c=>c.value),['abc',''])
})

import {mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {formatTiming} from '../scripts/macro.mjs'

const named=(...names)=>names.map(name=>({...edit,name}))
const dispatched=f=>['setValue','text','click','key','selectItem'].flatMap(op=>f.actions(op)).length
function browser(rows) {
  const f=fixture(rows)
  f.native=true
  f.windows=[{window:10,pid:7,app:'chrome',title:'Checkout'}]
  f.before=([a])=>{
    if(a.op!=='selectItem') return
    f.rows.find(c=>c.control===a.control).value=a.option
    return {completed:1}
  }
  return f
}
test('checkout codes stay private in JSON, dense rows, MCP, snapshots and web surfaces',async t=>{
  const labels=['CVC','cvv','CVV2','CVC2','CID','Security Code','Card Security Code','Verification Code','PIN','Passcode','Security code (CVC)']
  const rows=named(...labels).map((c,i)=>({...c,value:i%2?'123':'424',bounds:{x:0,y:i*40,w:120,h:30}}))
  const plain={...edit,name:'Quantity',value:'123'}
  const f=browser([...rows,plain])
  const result=await f.exec([],{verify:[{type:'fieldEquals',name:'CVC',value:'424'}]})
  success(result)
  const check=controls=>assert.deepEqual(controls.map(c=>c.value),[...labels.map(()=>'[redacted]'),'123'])
  check(result.controls)
  check(JSON.parse(JSON.stringify(f.rows,redactCard)))
  assert.equal(redactCard('error','CVV2: 424, CVC "123"'),'CVV2: [redacted], CVC "[redacted]"')
  const dense=await browser(rows).exec([],{},{format:'dense'})
  success(dense)
  assert.equal(dense.dense.match(/\[redacted\]/g).length,labels.length)
  assert.doesNotMatch(dense.dense,/123|424/)
  const surface=buildWebSurface({controls:rows})
  assert.equal(surface.controls.length,rows.length)
  assert.ok(surface.controls.every(c=>!('value' in c) && !('verifyValue' in c)))
  const mock=t.mock.method(childProcess,'execFile',(_file,_args,_opts,done)=>done(null,JSON.stringify({ok:true,controls:f.rows})))
  syncBuiltinESMExports()
  t.after(()=>{mock.mock.restore();syncBuiltinESMExports()})
  check((await snapshot({pid:7})).controls)
})
test('failed writes and checks never echo the entered or observed security code',async()=>{
  for(const format of ['json','dense']) {
    const f=browser([{...edit,name:'CVC',value:'123'}])
    const assertCode={op:'assert',type:'fieldEquals',name:'CVC',value:'424'}
    const mismatch=await f.exec([assertCode],{},{format})
    assert.equal(mismatch.failedChecks[0].value,'[redacted]')
    assert.equal(mismatch.failedStep.value,'[redacted]')
    assert.doesNotMatch(mismatch.dense??JSON.stringify(mismatch.controls),/123|424/)
    f.before=([a])=>a.op==='setValue'?{completed:0,error:'Rejected 424, previous 123'}:undefined
    for(const step of [{op:'fill',target:'CVC',text:'424'},{op:'fillForm',fields:{CVC:{value:'424'}}}]) {
      const failed=await f.exec([step],{},{format})
      assert.equal(failed.error,'Rejected [redacted], previous [redacted]')
      assert.doesNotMatch(JSON.stringify(failed.failedStep),/123|424/)
      assert.equal(f.rows[0].value,'123')
    }
  }
})
test('PID targeting ignores Save card? and prefers the live session owner among matching windows',async()=>{
  const f=browser([button])
  const main=f.windows[0], bubble={window:30,pid:7,title:'Save card?',popup:true}
  f.windows=[bubble,main]
  const run=spec=>executeMacro(f.controller,'session',{pid:7,steps:[],...spec})
  const first=await run()
  success(first)
  assert.equal(first.window,10)
  const other={window:40,pid:7,title:'Other tab'}
  f.windows=[{...bubble,popup:false},other,main]
  const second=await run({steps:[click]})
  success(second)
  assert.equal(f.actions('click')[0].window,10)
  assert.deepEqual(f.actions('focus').map(a=>a.window),[10,10])
  f.windows=[{...main,pid:8},other,{...other,window:50}]
  const ambiguous=await run()
  assert.match(ambiguous.error,/Ambiguous window/)
  assert.deepEqual(ambiguous.candidates.map(w=>w.window),[40,50])
  f.windows=[{...main,popup:{window:30}},{...bubble,popup:false}]
  assert.match((await run()).error,/No matching window/)
  f.windows=[main,other]
  assert.equal((await run({titlePattern:'Other'})).window,40)
})
test('controlExists sees enabled offscreen controls without scrolling or accepting stale rows',async()=>{
  const name='Authorize PayPal', row={...button,name,offscreen:true}
  const check={type:'controlExists',value:name}
  const f=fixture([row])
  const r=await f.exec([{op:'assert',...check}],{verify:[check]},{format:'dense'})
  success(r)
  assert.match(r.dense,/b\^ "Authorize PayPal"/)
  assert.equal(f.actions('scrollIntoView').length,0)
  for(const patch of [{stale:true},{changed:true},{disabled:true},{enabled:false},{truncated:true},{isPassword:true}])
    assert.equal((await fixture([{...row,...patch}]).exec([],{verify:[check]})).ok,false)
})
test('waitFor untilText uses target matching and rejects conflicting selectors',async()=>{
  const wait={op:'waitFor',untilText:'Save',exact:true,ms:100}
  success(await fixture().exec([wait]))
  assert.equal((await fixture().exec([{...wait,untilText:'Sav',ms:10}])).ok,false)
  assert.throws(()=>compileMacro({steps:[{...wait,target:'Cancel'}]}),/Conflicting/)
})
test('fillForm reports only aliases after normalizing exact labels and required markers',async()=>{
  const f=browser(named('Email','Full name *','Postal code'))
  const r=await f.exec([{op:'fillForm',fields:{'  EMAIL ':'a','Full name':'Ari',ZIP:'123'}}],{},{format:'dense'})
  success(r)
  assert.deepEqual(r.bound,[{step:0,requested:'ZIP',actual:'Postal code'}])
  assert.deepEqual(r.dense.split('\n').filter(line=>line.startsWith('~')),['~ 0 "ZIP" "Postal code"'])
})
test('v5.1 form binds guessed checkout labels in one call and reports each one',async()=>{
  const labels=['Expiration date','Security code (CVC)','Apartment, suite, etc. (optional)','Postal code','Promo Code']
  const f=browser(named('Card number',...labels,'Street address','Billing address'))
  const fields={'Card number':'4242 4242 4242 4242',Expiration:'12/28',CVC:'424',Apt:'Suite 4B',ZIP:'94107',Promo:'RIG50'}
  const r=await f.exec([click,{op:'fillForm',fields}].slice(1))
  success(r)
  assert.deepEqual(f.rows.map(c=>c.value),[...Object.values(fields),'',''])
  assert.deepEqual(r.bound.sort((a,b)=>labels.indexOf(a.actual)-labels.indexOf(b.actual)),
    ['Expiration','CVC','Apt','ZIP','Promo'].map((requested,i)=>({step:0,requested,actual:labels[i]})))
  assert.equal(f.actions('settle').length,1)
})
test('v5.1 form vocabulary matches every documented variant in both directions',async()=>{
  for(const group of [['Expiration','Expiry','Exp date','Expiration date','Expiration date (MM/YY)','Expiry *'],
    ['CVC','CVV','Security code','Security code (CVC)','CVV / CVC'],
    ['Apt','Apartment','Suite','Unit','Apt #','Apartment, suite, etc.','Apt, suite, unit, building, floor, etc.'],
    ['ZIP','Zip code','Postal','Postal code','ZIP / Postal code'],['State','Province','State / Province','State/Province/Region'],
    ['Email','Email address','E-mail'],['Phone','Phone number','Telephone'],['Name on card','Cardholder','Cardholder name','Cardholder’s name'],
    ['Promo','Promo code','Coupon','Discount code','Coupon code'],['Street','Street address','Address line 1'],['Country','Country / Region']])
    for(const requested of group) for(const actual of group) {
      const f=browser(named(actual,'Unrelated'))
      const r=await f.exec([{op:'fillForm',fields:{[requested]:'x'}}])
      assert.equal(r.ok,true,requested+' -> '+actual+': '+r.error)
      assert.deepEqual(f.rows.map(c=>c.value),['x',''])
    }
  for(const [requested,actual] of [['Phone','Mobile'],['Mobile','Phone number'],['CVC','Card security code'],['ZIP','Billing postal code']])
    success(await browser(named(actual)).exec([{op:'fillForm',fields:{[requested]:'x'}}]))
})
test('v5.1 form never crosses opposing qualifiers, numbers or unknown words',async()=>{
  const pairs=[['Billing street address','Shipping street address'],['Billing ZIP','Shipping postal code'],['Billing ZIP','Delivery ZIP code'],
    ['Billing ZIP','Postal code'],['Shipping state','Province'],['Remove item 3','Remove item 5'],['Address line 1','Address line 2'],
    ['Street address','Address line 2'],['Apt','Address line 2'],['ZIP','ZIP 2'],['Home phone','Mobile phone'],['Expiration','Passport expiry'],
    ['CVC','Card number'],['Promo','Gift card code'],['Email','Confirm e-mail'],['State','Country'],['Region','State']]
  for(const [a,b] of [['First','Last'],['Old','New'],['Start','End'],['Min','Max'],['From','To'],['Billing','Shipping']])
    for(const [x,y] of [['email','email address'],['ZIP','postal code'],['expiration','expiry date'],['name','name']])
      pairs.push([a+' '+x,b+' '+y],[b+' '+x,a+' '+y])
  for(const [requested,actual] of pairs) {
    const f=browser(named(actual))
    const r=await f.exec([{op:'fillForm',fields:{[requested]:'x'}}])
    assert.equal(r.ok,false,requested+' -> '+actual)
    assert.equal(r.bound,undefined)
    assert.equal(dispatched(f),0)
  }
  const f=browser([{type:'CheckBox',name:'Remove item 5',toggle:'Off'}])
  assert.equal((await f.exec([{op:'fillForm',fields:{'Remove item 3':true}}])).ok,false)
  assert.equal(dispatched(f),0)
})
test('v5.1 form needs a clear winner and an unavailable field never redirects its value',async()=>{
  for(const [target,rows] of [['ZIP',named('ZIP code','Postal code')],['ZIP',named('Billing ZIP code','Shipping postal code')],
    ['Phone',named('Home phone','Work phone','Mobile phone')],['Expiration',named('Card expiry','Passport expiration')],
    ['ZIP',[{...edit,name:'Postal code',enabled:false},...named('Billing ZIP code')]],
    ['ZIP',[{...edit,name:'Postal code',readOnly:true},...named('ZIP code')]],
    ['CVC',[{...edit,name:'Security code',isPassword:true},...named('Card security code')]],
    ['ZIP',[{...edit,name:'Postal code',truncated:true}]]]) {
    const f=browser([...named('Email address'),...rows])
    const r=await f.exec([{op:'fillForm',fields:{Email:'a',[target]:'x'}}])
    assert.equal(r.error,'Missing or ambiguous form fields',target+' '+rows.map(c=>c.name))
    assert.equal(r.candidates.length,2)
    assert.equal(dispatched(f),0)
  }
  const f=browser(named('Billing ZIP code','Postal code','Mobile number','Phone number'))
  success(await f.exec([{op:'fillForm',fields:{'ZIP code':'1','Billing ZIP':'2',Phone:'3'}}]))
  assert.deepEqual(f.rows.map(c=>c.value),['2','1','','3'])
})
test('v5.1 form label parsing stays bounded on hostile page labels',async()=>{
  const f=browser([...named('mobile phone '.repeat(4000)+'x','street address line 1 '.repeat(4000)+'x'),edit])
  const start=performance.now()
  success(await f.exec([{op:'fillForm',fields:{Email:'a'}}]))
  success(await f.exec([{op:'fillForm',fields:{'E-mail address':'b'}}]))
  assert.ok(performance.now()-start<2000)
})
const combo=(name,value='')=>({type:'ComboBox',name,value})
test('v5.1 form shares one settle across edits, a selection and values already chosen',async()=>{
  const f=browser([...named('Email','City','ZIP'),combo('State'),combo('Country','United States')])
  const fields={Country:'United States',Email:'a',State:'California',City:'b',ZIP:'94107'}
  success(await f.exec([{op:'fillForm',fields}]))
  assert.deepEqual(f.rows.map(c=>c.value),['a','b','94107','California','United States'])
  assert.deepEqual(f.actions('selectItem').map(a=>a.option),['California'])
  assert.equal(f.actions('settle').length,1)
  const again=browser([combo('Country','United States')])
  success(await again.exec([{op:'fillForm',fields:{Country:'United States'}}]))
  assert.equal(dispatched(again)+again.actions('settle').length,0)
})
test('v5.1 form reads back every field sharing the settle',async()=>{
  for(const [name,error] of [['Email',/Field value mismatch after repair/],['State',/Selected value mismatch/],['Country',/Selected value mismatch/]]) {
    const f=browser([edit,combo('State'),combo('Country','Canada')])
    const select=f.before
    f.before=actions=>{
      if(actions[0].op==='settle') f.rows.find(c=>c.name===name).value='changed by page'
      return select(actions)
    }
    const r=await f.exec([{op:'fillForm',fields:{Email:'a',Country:'Canada',State:'Ontario'}}])
    assert.match(r.error??'',error,name)
    assert.equal(r.resumeId,undefined)
  }
})
test('v5.1 form settles between dependent selections and after toggles in request order',async()=>{
  const f=browser([combo('State'),combo('Country'),{type:'RadioButton',name:'Credit Card',selected:false},...named('Email')])
  const select=f.before
  f.before=actions=>{
    if(actions[0].op==='selectItem' && f.rows.find(c=>c.control===actions[0].control).name==='Country') f.rows[0].value=''
    return select(actions)
  }
  success(await f.exec([{op:'fillForm',fields:{Country:'Canada',State:'Ontario','Credit Card':true,Email:'a'}}]))
  assert.deepEqual(f.rows.map(c=>c.value??c.selected),['Ontario','Canada',true,'a'])
  const order=f.calls.flat().map(a=>a.op).filter(op=>['setValue','click','selectItem','settle'].includes(op))
  assert.deepEqual(order,['setValue','click','settle','selectItem','settle','selectItem','settle'])
})
test('v5.1 form retries only a selection refused before any input',async()=>{
  for(const [response,ok] of [[{completed:0,error:'Opener changed. Refresh ui.'},true],
    [{completed:0,error:'Option not found.',attempted:true},false],[{completed:0,error:'failed',uncertain:true},false]]) {
    const f=browser([edit,combo('State')])
    const select=f.before
    f.before=actions=>actions[0].op==='selectItem' && f.actions('selectItem').length===1?response:select(actions)
    const r=await f.exec([{op:'fillForm',fields:{Email:'a',State:'Ontario'}}])
    assert.equal(r.ok,ok,r.error)
    assert.equal(f.actions('selectItem').length,ok?2:1)
    if(ok) assert.equal(f.rows[1].value,'Ontario')
  }
})
test('v5.1 dense output ends with one compact numeric timing line',async()=>{
  const timing={sessionMs:5600.4,slopMs:1350,betweenMs:4250,requests:2,actions:19,images:0,macroMs:7}
  const base={window:1,title:'Done',controls:[{...edit,control:4}]}
  const dense=formatDenseMacroResult({...base,timing})
  assert.equal(dense,formatDenseMacroResult(base)+'\n@timing session=5600ms slop=1350ms between=4250ms req=2 act=19 img=0')
  assert.equal(formatTiming({requests:1,slopMs:12}),'@timing slop=12ms req=1')
  for(const none of [undefined,{},{macroMs:5},{sessionMs:'1\n4 b "Forged"',slopMs:NaN,betweenMs:-1,requests:Infinity,actions:{},images:null}])
    assert.equal(formatDenseMacroResult({...base,timing:none}),formatDenseMacroResult(base))
  const f=fixture()
  assert.doesNotMatch((await f.exec([],{},{format:'dense'})).dense,/@timing/)
})

const checkout=()=>{
  const values={Email:'maya.lin@vaultpay.example',Apt:'Suite 4B',ZIP:'94107',Card:'4242 4242 4242 4242',CVC:'424',Holder:'Maya Lin'}
  const {Email,Apt,ZIP,Card,CVC,Holder}=values
  const steps=[{op:'click',target:'Accept Cookies'},{op:'fill',target:'Promo Code',value:'RIG50'},
    {op:'fillForm',fields:{Email,Apt,ZIP,'Express Insured Shipping (2-3 business days)':true}},
    {op:'fillForm',fields:{'Card number':{value:Card,format:'card16'},CVC,'Name on card':Holder,ZIP:'10001'}},
    {op:'assert',type:'textNear',name:'Order Total',value:'$1,802.96'},{op:'click',target:'Place Order'}]
  const bound=[{step:2,requested:'Apt',actual:'Apartment, suite, etc. (optional)'},
    {step:3,requested:'CVC',actual:'Security code (CVC)',type:'Edit',automationId:'cardCvc',landmark:'Payment'}]
  const params={'Promo Code':'NEW10',Email:'b@example.test',Apt:'9',ZIP:'20002','step3.ZIP':'30003','step4':'$5.00',
    'Express Insured Shipping (2-3 business days)':true,'Card number':'5555 5555 5555 4444',CVC:'999','Name on card':'B'}
  return {steps,bound,params,secrets:[...Object.values(values),'RIG50','10001','1,802.96','Security code','cardCvc','Payment']}
}
test('v5.1 JIT parameterizes forms, promotes on request and revalidates recorded controls',()=>{
  const {steps,bound,params}=checkout(), meta={id:'one-run',verified:true}
  assert.equal(recordVerifiedMacro(meta,steps,bound).promoted,false)
  assert.equal(lookupCompiledMacro(meta),null)
  for(const promoteAfter of [0,-1,1.5,'1',null]) assert.equal(recordVerifiedMacro({id:'bad',verified:true},steps,bound,{promoteAfter}),null)
  const once={id:'once',verified:true}
  assert.equal(recordVerifiedMacro(once,steps,bound,{promoteAfter:1}).promoted,true)
  assert.equal(recordVerifiedMacro(once,steps,bound).promoted,true)
  assert.equal(recordVerifiedMacro({...once,promoteAfter:1},steps.slice(0,2)).runs,1)
  recordVerifiedMacro(once,steps,bound,{promoteAfter:1})
  const entry=lookupCompiledMacro(once), replay=instantiateCompiledMacro(entry,params)
  assert.deepEqual({...replay[2].fields},{Email:'b@example.test',Apt:'9',ZIP:'20002','Express Insured Shipping (2-3 business days)':true})
  assert.deepEqual(replay[3].fields['Card number'],{value:params['Card number'],format:'card16'})
  assert.equal(replay[3].fields.ZIP,'30003')
  assert.equal(replay[4].value,'$5.00')
  assert.doesNotThrow(()=>compileMacro({steps:replay}))
  const {['step3.ZIP']:_,...incomplete}=params
  assert.throws(()=>instantiateCompiledMacro(entry,incomplete),/Missing parameter step3.ZIP/)
  const cvc={...edit,name:'Security code (CVC)',automationId:'cardCvc',landmark:'Payment'}
  const page=[{...button,name:'Accept Cookies'},...named('Promo Code','Apartment, suite, etc. (optional)'),cvc,{...button,name:'Place Order'}]
  const swap=(...rows)=>[...page.filter(c=>c!==cvc),...rows]
  const forms=controls=>Object.keys(instantiateCompiledMacro(entry,{...params,controls})[3].fields)
  assert.deepEqual(forms(page),['Card number','Security code (CVC)','Name on card','ZIP'])
  assert.ok(forms(swap({...cvc,name:'Card code'})).includes('Card code'))
  for(const rows of [[],[cvc,cvc],[{...cvc,landmark:'Gift card'}],[{...cvc,automationId:'other'}],[{...cvc,isPassword:true}],
    [{...cvc,type:'ComboBox'}],[{...cvc,name:'Pay now'}],[{...cvc,name:'ZIP'}]])
    assert.throws(()=>forms(swap(...rows)),/Unsafe workflow binding/)
  assert.throws(()=>instantiateCompiledMacro(entry,{...params,controls:{}}),/Invalid workflow controls/)
})
test('v5.1 JIT refuses labels, selectors and identities that carry entered values',()=>{
  const meta={id:'leak',verified:true}, record=(steps,bound,m=meta)=>recordVerifiedMacro(m,steps,bound,{promoteAfter:1})
  const form={op:'fillForm',fields:{CVC:'424',Name:'Maya Lin'}}
  for(const target of ['maya@example.test','Call 212 555 0123','Card ending 4242','Hello MAYA LIN'])
    assert.equal(record([form,{op:'click',target}]),null,target)
  for(const row of [{actual:'424'},{actual:'maya lin'},{automationId:'user-maya lin'},{landmark:'424'},{actual:'Pay'},{type:'Custom'},{sensitive:true}])
    assert.equal(record([form],[{step:0,requested:'CVC',...row}]),null,JSON.stringify(row))
  assert.equal(record([form],[],{...meta,title:'Orders for Maya Lin'}),null)
  assert.equal(record([form],[],{...meta,goal:'Use 4242 4242 4242 4242'}),null)
  const url='https://shop.example/checkout'
  assert.ok(record([{op:'navigate',url},form,{op:'assert',type:'titleIncludes',value:'Checkout'}],[],{...meta,url,title:'Checkout'}))
})
test('v5.1 JIT store round-trips promoted forms with zero secrets and an atomic replace',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'slop-jit-')), path=join(dir,'nested','jit.json')
  let instance=0
  const process=()=>import('../scripts/workflow-jit.mjs?store='+(++instance))
  try {
    const {steps,bound,params,secrets}=checkout(), meta={app:'chrome',title:'VaultPay Checkout',verified:true}
    const [a,b]=[await process(),await process()]
    a.recordVerifiedMacro(meta,steps,bound,{promoteAfter:1})
    a.recordVerifiedMacro({id:'pending',verified:true},steps,bound)
    assert.equal(a.saveJitStore(),false)
    assert.equal(a.loadJitStore(),0)
    assert.equal(b.loadJitStore(path),0)
    assert.equal(a.saveJitStore(path),true)
    assert.equal(a.saveJitStore(path),true)
    assert.deepEqual(readdirSync(join(dir,'nested')),['jit.json'])
    const text=readFileSync(path,'utf8')
    for(const secret of [...secrets,'VaultPay','chrome']) assert.ok(!text.includes(secret),secret)
    assert.doesNotMatch(text,/@|\d{13,}(?![0-9a-f])/)
    assert.equal(b.loadJitStore(path),2)
    assert.deepEqual(b.instantiateCompiledMacro(b.lookupCompiledMacro(meta),params),a.instantiateCompiledMacro(a.lookupCompiledMacro(meta),params))
    // A run seen in an earlier process still counts towards promotion.
    assert.equal(b.lookupCompiledMacro({id:'pending'}),null)
    assert.equal(b.recordVerifiedMacro({id:'pending',verified:true},steps,bound).promoted,true)

    // Reject anything that record could not have written, entry by entry.
    const change=edit=>{ const data=JSON.parse(text); edit(data.entries[0][1],data); return JSON.stringify(data) }
    const step=(e,op)=>e.template.find(row=>row.step.op===op)
    for(const edit of [e=>step(e,'click').step.target='Delete account',e=>e.template.at(-1).locked=false,e=>step(e,'fill').step.value='x',
      e=>step(e,'fill').step.op='local',e=>step(e,'fill').step.exact=false,e=>step(e,'fillForm').slots[0].field='Pay now',
      e=>step(e,'fillForm').slots[0].value='x',e=>step(e,'fillForm').slots=[],e=>step(e,'fill').slots[0].field='target',
      e=>step(e,'fill').selector.automationId='raw',e=>step(e,'fill').step.target='a@example.test',e=>e.runs=0,(e,d)=>d.entries[0][0]='x']) {
      writeFileSync(path,change(edit))
      const next=await process()
      assert.equal(next.loadJitStore(path),1,String(edit))
      assert.equal(next.lookupCompiledMacro(meta),null)
    }
    for(const bad of ['','{','null','[]','{"version":2,"entries":[]}','{"version":1,"entries":{}}',' '.repeat(2*1024*1024+1)]) {
      writeFileSync(path,bad)
      assert.equal((await process()).loadJitStore(path),0)
    }
    // A failed replace reports false, keeps the target and leaves no temp file.
    assert.equal(a.saveJitStore(join(dir,'nested')),false)
    assert.equal(a.loadJitStore(join(dir,'nested')),0)
    assert.deepEqual(readdirSync(dir),['nested'])
  } finally { rmSync(dir,{recursive:true,force:true}) }
})

// Answers findVisual with a located point. Everything else reaches the fixture.
const found={found:true,source:'ocr',text:'Next level',x:120,y:44,w:80,h:20,frame:31,width:300,height:200,matches:1}
function canvas(hit,rows=[],...lines) {
  const f=fixture(rows)
  f.native=true
  // The native reader returns screen positions for every line.
  const read=(lines.length?lines:['Next level']).map((text,i)=>({text,x:80,y:34+60*i,bounds:{x:80,y:34+60*i,w:80,h:20}}))
  f.before=([a])=>['findVisual','ocr'].includes(a.op)?{completed:1,foreground:10,results:[a.op==='ocr'?{language:'en-US',bounds:{x:0,y:0,w:300,h:200},lines:read,partial:false}:structuredClone(hit)]}:undefined
  return f
}
const inputs=f=>f.calls.flat().filter(a=>!['windows','state','ui','settle','value','findVisual','ocr'].includes(a.op))
const visually={op:'click',target:'Next level',visualFallback:true}

test('v5.2 findVisual takes exactly one locator and rejects bad ones before any action',()=>{
  for(const step of [{text:'Start'},{text:'Start',frame:4,unique:true},{color:'red',tol:12,minArea:40},{color:'#00ff7a',region:[0,0,50,40]},{icon:'gear',window:10}])
    assert.deepEqual(compileMacro({steps:[{op:'findVisual',...step}]}).steps,[{op:'findVisual',...step}])
  for(const bad of [{},{region:[0,0,5,5]},{text:'a',color:'red'},{text:'a',icon:'gear'},{color:'red',icon:'gear'},{text:'a',color:'red',icon:'gear'},
    {text:' '},{text:5},{text:'x'.repeat(321)},{text:'a\nb'},{color:'mauve'},{icon:'../gear'},{color:'red',tol:2},{color:'red',minArea:1},{color:'red',region:[0,0,1,0]},
    {color:'red',region:[0,0,1]},{text:'a',unique:'yes'},{text:'a',frame:0},{text:'a',control:3},{text:'a',repeat:{max:2,until:{type:'controlExists',value:'Done'}}}])
    assert.throws(()=>compileMacro({steps:[click,{op:'findVisual',...bad}]}),e=>e.index===1 && e.op==='findVisual',JSON.stringify(bad))
  assert.throws(()=>compileMacro({steps:[{op:'findVisual',text:'a',color:'red'}]}),/exactly one of text, color or icon/)
})
test('v5.2 findVisual never scans or settles UIA and is reported in dense output',async()=>{
  const f=canvas(found)
  const step={op:'findVisual',color:'red',region:[0,0,300,200],tol:20}
  const r=await f.exec([step])
  success(r)
  assert.deepEqual(r.findVisual,found)
  assert.deepEqual(f.calls,[[{...step,window:10}]])
  const dense=(await f.exec([{op:'findVisual',text:'Start'}],{},{format:'dense'})).dense
  assert.ok(dense.split('\n').includes('findVisual '+JSON.stringify(found)),dense)
  assert.equal(f.scans+f.actions('settle').length,0)
  // A miss is an observation, not a failure, and it is not input either.
  const miss=canvas({found:false,ambiguous:true,matches:2,candidates:[{text:'Start\u2028',x:1,y:2}]})
  const m=await miss.exec([{op:'findVisual',text:'Start'},{op:'assert',type:'controlExists',value:'Gone'}],{},{format:'dense'})
  assert.equal(m.ok,false)
  assert.ok(m.resumeId)
  assert.match(m.dense,/^findVisual \{"found":false,"ambiguous":true.*Start\\u2028/m)
})
test('v5.2 visual fallback clicks one frame-bound match only when UIA is empty',async()=>{
  const f=canvas({...found,source:'ocr'})
  const r=await f.exec([{...visually,button:'right',hold:90}],{},{format:'dense'})
  success(r)
  assert.deepEqual(f.actions('findVisual'),[{op:'findVisual',window:10,text:'Next level',unique:true}])
  assert.deepEqual(f.actions('ocr'),[{op:'ocr',frame:31,x:0,y:4,w:300,h:80}])
  assert.deepEqual(inputs(f),[{op:'click',window:10,frame:31,x:120,y:44,button:'right',hold:90}])
  assert.deepEqual(r.bound,[{step:0,requested:'Next level',actual:'Next level',source:'ocr'}])
  assert.match(r.dense,/^~ 0 "Next level" "Next level" source="ocr"$/m)
  assert.equal(r.uiaDirectHits+r.faraGroundCalls,0)
  assert.equal(f.actions('settle').length,1)
  // The name alias works too, a missing source reads as OCR and unrelated rows do not block it.
  const named=canvas({...found,source:undefined},[button,{type:'Text',name:'Score'}])
  const n=await named.exec([{op:'click',name:'Next level',visualFallback:true}])
  success(n)
  assert.equal(n.bound[0].source,'ocr')
  // A UIA match always wins, and without the flag nothing is searched.
  const uia=canvas(found,[{...button,name:'Next level'}])
  success(await uia.exec([visually]))
  assert.equal(uia.actions('findVisual').length,0)
  assert.equal(uia.actions('click')[0].control>0,true)
  for(const step of [{op:'click',target:'Next level'},{...visually,visualFallback:false}]) {
    const off=canvas(found)
    assert.match((await off.exec([step])).error,/^Missing UIA target Next level$/)
    assert.equal(off.actions('findVisual').length+inputs(off).length,0)
  }
})
test('v5.2 visual fallback sends no input for an ambiguous, missing or unbound match',async()=>{
  const candidates=Array.from({length:12},(_,i)=>({text:'Next level',x:i,y:2}))
  for(const [hit,error] of [[{found:false,ambiguous:true,matches:12,candidates},/^Ambiguous visual match for Next level$/],
    [{...found,ambiguous:true,candidates},/^Ambiguous/],[{found:false,candidates:[]},/no unique visual match/],[{...found,frame:undefined},/no unique/],
    [{...found,x:undefined},/no unique/],[{...found,y:null},/no unique/],[{...found,found:'true'},/no unique/],[{...found,window:20},/no unique/],[null,/no unique/]]) {
    const f=canvas(hit)
    const r=await f.exec([visually])
    assert.equal(r.ok,false)
    assert.match(r.error,error,JSON.stringify(hit))
    assert.equal(r.candidates?.length,hit?.candidates?.length?10:undefined)
    assert.equal(r.bound,undefined)
    assert.equal(inputs(f).length,0)
    const skipped=await f.exec([{...visually,optional:true}])
    success(skipped)
    assert.equal(skipped.stepsExecuted,0)
    assert.equal(inputs(f).length,0)
    // Nothing was sent, so the failed step can be replaced and resumed.
    const later=await canvas(hit,[button]).exec([{op:'assert',type:'controlExists',value:'Save'},visually,click])
    assert.ok(later.resumeId)
    assert.deepEqual(later.remaining,['click','click'])
  }
  const broken=canvas(found)
  broken.before=([a])=>a.op==='findVisual'?{completed:0,error:'Local OCR unavailable'}:undefined
  assert.match((await broken.exec([visually])).error,/Local OCR unavailable/)
  assert.equal(inputs(broken).length,0)
  // A rejected frame click is final. It is never searched or sent again.
  const stale=canvas(found)
  const answer=stale.before
  stale.before=actions=>actions[0].op==='click'?{completed:0,error:'Stale screenshot'}:answer(actions)
  assert.match((await stale.exec([visually])).error,/Stale screenshot/)
  assert.equal(stale.actions('click').length+stale.actions('findVisual').length,2)
})
test('v5.2 visual fallback never clicks through a control that UIA lists but refuses',async()=>{
  const row={...button,name:'Next level'}
  for(const [rows,step] of [[[{...row,enabled:false}]],[[{...row,disabled:true}]],[[{...row,truncated:true}]],[[{...row,isPassword:true}]],[[{...row,stale:true}]],
    [[{...row,coordinateOnly:true}]],[[row,row]],[[{...row,offscreen:true},{...row,offscreen:true}]],[[row],{role:'CheckBox'}],[[{...row,name:'Next level locked'}],{exact:true}]]) {
    const f=canvas(found,rows)
    const r=await f.exec([{...visually,...step}])
    assert.equal(r.ok,false,JSON.stringify(rows))
    assert.match(r.error,/^(?:Missing|Ambiguous) UIA target/)
    success(await f.exec([{...visually,...step,optional:true}]))
    assert.equal(f.actions('findVisual').length+inputs(f).length,0,JSON.stringify(rows))
  }
})
test('v5.2 visual fallback is impossible for commits, whatever UIA or OCR reports',async()=>{
  const order={...button,name:'Place Order'}
  for(const label of ['Place Order','Place  an order','Buy','Pay $12','Send','Delete','Purge','Transfer','Checkout','Check out','Submit','Publish','Confirm order','Re\u200bmove','Pur\u00adchase'])
    for(const step of [{target:label},{name:label},{target:'Next',intent:label}])
      for(const rows of [[],[{...button,name:label}]]) {
        const f=canvas(found,rows)
        const r=await f.exec([click,{op:'click',...step,visualFallback:true}])
        assert.equal(r.ok,false,label)
        assert.equal(r.code,'INVALID_STEP')
        assert.match(r.error,/Commit requires an exact UIA label/)
        assert.equal(f.calls.length,0,label)
      }
  // The native match holds only the requested words. The line around them decides.
  for(const [target,text,line] of [['Order','Order','Place Order'],['now','now','Pay now'],['Order','Place Order','Order'],['Cancel','Cancel','Cancel Delete'],['or der','Order','PLACE ORDER $12']]) {
    const f=canvas({...found,text},[],'Order summary',line)
    const r=await f.exec([{op:'click',target,visualFallback:true}])
    assert.match(r.error,/^Commit requires an exact UIA label/,line)
    assert.equal(r.bound,undefined)
    assert.equal(inputs(f).length,0)
  }
  for(const lines of [['Previous level'],['']]) {
    const f=canvas(found,[],...lines)
    assert.match((await f.exec([visually])).error,/^Unconfirmed visual match/)
    assert.equal(inputs(f).length,0)
  }
  // Other lines may mention a commit, and the read stays inside the image.
  for(const [y,height,strip] of [[5,200,{y:0,h:45}],[195,200,{y:155,h:45}],[44,undefined,undefined]]) {
    const f=canvas({...found,y,height},[],'Delete save?','Next  Level')
    success(await f.exec([visually]))
    assert.deepEqual(f.actions('ocr'),[{op:'ocr',frame:31,...(strip && {x:0,w:300,...strip})}])
  }
  // Neither can it follow an unverified edit, repeat, or replace another selector.
  const f=canvas(found,[edit,order])
  const r=await f.exec([{...fill,verify:false},visually])
  assert.match(r.error,/Unverified prior fill/)
  assert.equal(f.actions('findVisual').length+f.actions('click').filter(a=>a.frame).length,0)
  for(const bad of [{...visually,repeat:{max:2,until:{type:'controlExists',value:'Done'}}},{...visually,target:['Next','Continue']},{...visually,control:3},
    {...visually,visual:'arrow'},{op:'click',intent:'go on',visualFallback:true},{op:'click',frame:3,x:1,y:2,visualFallback:true},{...visually,target:'a\nb'},
    {...visually,target:'x'.repeat(321)},{...visually,visualFallback:1},{...visually,op:'hover'},{...fill,visualFallback:true},{op:'toggle',target:'A',on:true,visualFallback:true}])
    assert.throws(()=>compileMacro({steps:[bad]}),JSON.stringify(bad))
})
test('v5.2 visual fallback runs before a dismissal and closing labels may end the window',async()=>{
  const f=canvas({found:false,candidates:[]},[{...button,name:'Accept Cookies'}])
  f.onClick=()=>{ f.before=canvas(found).before }
  success(await f.exec([visually],{dismiss:['Accept Cookies']}))
  assert.deepEqual(inputs(f).map(a=>a.frame),[undefined,31])
  const closing=canvas({...found,text:'Close'},[],'Close')
  const answer=closing.before
  closing.before=actions=>closing.actions('click').length && actions[0].op!=='click'?{completed:0,error:'Window unavailable. Refresh windows.'}:answer(actions)
  const r=await closing.exec([{...visually,target:'Close'}])
  assert.equal(r.ok,true,r.error)
  assert.equal(r.windowClosed,true)
})
test('v5.2 pixel steps keep the window title in the dense header',async()=>{
  const answers={pageText:{text:'Pulse',window:10},reflex:{clicked:1},findVisual:found,ocr:{lines:[]}}
  const native=(f,seen)=>([a])=>answers[a.op]?{completed:1,foreground:10,results:[answers[a.op]]}:seen?.(a)
  for(const step of [{op:'pageText'},{op:'reflex',color:'red'},{op:'findVisual',text:'Start'},{op:'ocr'}]) {
    const f=fixture()
    f.before=native(f)
    const r=await f.exec([step],{},{format:'dense'})
    success(r)
    assert.equal(r.title,'My Editor')
    assert.match(r.dense,/^@w10 "My Editor" page rows=0\/0 partial /)
    assert.deepEqual(f.calls.flat().map(a=>a.op),[step.op,'windows'])
    // JSON callers keep the exact native sequence.
    f.calls.length=0
    success(await f.exec([step]))
    assert.deepEqual(f.calls.flat().map(a=>a.op),[step.op])
  }
  // An observed title is reused. A state reply with pid and a windows lookup count too.
  for(const [spec,steps] of [[{},[{op:'assert',type:'controlExists',value:'Save'},{op:'pageText'}]],[{pid:7},[{op:'pageText'}]],[{titlePattern:'Known'},[{op:'pageText'}]]]) {
    const f=fixture()
    f.title='Known title'
    f.windows=[{window:10,pid:7,title:'Known title'}]
    f.before=native(f)
    const r=await executeMacro(f.controller,'session',{...(!spec.titlePattern && {window:10}),steps,...spec},{playbook:false,format:'dense'})
    success(r)
    assert.match(r.dense,/^@w10 "Known title" /)
    assert.equal(f.actions('windows').length,spec.titlePattern?1:0)
  }
  // The lookup is advisory. Its failure cannot fail finished work.
  const f=fixture()
  f.before=native(f,a=>a.op==='windows'?{completed:0,error:'Window unavailable.'}:undefined)
  const r=await f.exec([{op:'pageText'}],{},{format:'dense'})
  success(r)
  assert.equal(r.error,undefined)
  assert.match(r.dense,/^@w10 "" /)
})
test('v5.2 fresh bypasses the UI mirror for the first broad observation only',async()=>{
  const f=fixture()
  f.native=true
  success(await f.exec([{op:'click',control:1},click],{fresh:true}))
  const [target,first,...later]=f.calls.flat().filter(a=>['ui','settle'].includes(a.op))
  assert.equal(target.control,1)
  assert.equal('fresh' in target,false)
  assert.deepEqual([first.op,first.fresh],['ui',true])
  assert.ok(later.length && later.every(a=>!('fresh' in a)))
  // After an open the first observation is a settle.
  const opened=fixture()
  opened.native=true
  success(await executeMacro(opened.controller,'session',{fresh:true,steps:[{op:'window',window:10}]},{playbook:false}))
  assert.deepEqual(opened.calls.flat().filter(a=>['ui','settle'].includes(a.op)).map(a=>[a.op,a.fresh]),[['settle',true]])
  // A rejected first view does not use up the request.
  const unstable=fixture()
  unstable.before=actions=>unstable.actions('ui').length===1 && actions[1]?.op==='ui'?
    {completed:2,foreground:10,results:[{window:10,pid:7,active:true},{window:10,changed:true,controls:[]}]}:undefined
  success(await unstable.exec([],{fresh:true}))
  assert.deepEqual(unstable.actions('ui').map(a=>a.fresh),[true,true])
  for(const spec of [{},{fresh:false}]) {
    const plain=fixture()
    plain.native=true
    success(await plain.exec([click],spec))
    assert.ok(plain.calls.flat().every(a=>!('fresh' in a)))
  }
  const legacy=fixture()
  legacy.controller.supportsV43=false
  success(await legacy.exec([click],{fresh:true}))
  assert.ok(legacy.calls.flat().every(a=>!('fresh' in a)))
  assert.equal((await f.exec([click],{fresh:'yes'})).ok,false)
})

import {commitsGuarded,jitHit,loadJitStore,saveJitStore} from '../scripts/workflow-jit.mjs'
import {existsSync,mkdirSync} from 'node:fs'

const learn=(id,steps,bound)=>{
  const meta={id,verified:true}
  return recordVerifiedMacro(meta,steps,bound,{promoteAfter:1}) && lookupCompiledMacro(meta)
}
test('v5.2 JIT replays a full workflow with fresh values and reports the hit',async()=>{
  const text=name=>({type:'Text',name})
  const page=()=>{
    const f=browser([{...button,name:'Start order form'},...named('Email','City','ZIP'),combo('Country'),
      {type:'CheckBox',name:'Gift',toggle:'Off'},text('Step 2 of 3: Payment details'),text('Amount to pay'),text('$42.00'),{...button,name:'Pay'}])
    f.rows.forEach((c,i)=>Object.assign(c,{x:10,y:c.name==='$42.00'?10*(i-1):10*i}))
    f.rows.find(c=>c.name==='$42.00').x=60
    return f
  }
  const flow=(v,total)=>[{op:'click',target:'Start order form'},{op:'waitFor',target:'Payment details',ms:900},{op:'fill',target:'Email',value:v[0]},
    {op:'fillForm',fields:{City:v[1],ZIP:v[2],Gift:v[3]}},{op:'select',target:'Country',option:v[4]},
    {op:'assert',type:'textNear',name:'Amount to pay',value:total},{op:'waitFor',target:'Pay',exact:true},{op:'click',target:'Pay'}]
  const cold=page(), secrets=['maya@example.test','Hebron','90210','Jordan','$42.00']
  success(await cold.exec(flow([...secrets.slice(0,3),true,secrets[3]],secrets[4])))
  const entry=learn('order.form',flow([...secrets.slice(0,3),true,secrets[3]],secrets[4]))
  assert.deepEqual(jitHit(entry),{hit:true,name:'order.form',steps:8,tier:'memory'})
  for(const secret of secrets) assert.ok(!JSON.stringify(entry).includes(secret),secret)
  const params={Email:'b@example.test',City:'Amman',ZIP:'11118',Gift:false,Country:'Canada',step5:'$42.00'}
  const steps=instantiateCompiledMacro(entry,params)
  assert.deepEqual(steps.map(s=>s.op),flow([]).map(s=>s.op))
  assert.equal('exact' in steps[1],false)
  const warm=page()
  const r=await warm.exec(steps,{},{format:'dense'})
  success(r)
  assert.deepEqual(r.jitHit,{hit:true,name:'order.form',steps:8,tier:'memory'})
  assert.match(r.dense,/^jitHit \{"hit":true,"name":"order\.form","steps":8,"tier":"memory"\}$/m)
  assert.deepEqual(warm.rows.slice(1,5).map(c=>c.value),['b@example.test','Amman','11118','Canada'])
  assert.equal(warm.rows[5].toggle,'Off')
  // A wrong expected total stops before the commit.
  const wrong=page()
  const stopped=await wrong.exec(instantiateCompiledMacro(entry,{...params,step5:'$43.00'}))
  assert.equal(stopped.failedAt,5)
  assert.equal(wrong.actions('click').some(a=>a.control===wrong.rows.at(-1).control),false)
  for(const missing of Object.keys(params)) {
    const {[missing]:_,...rest}=params
    assert.throws(()=>instantiateCompiledMacro(entry,rest),/Missing parameter/)
  }
  // Neither the tag nor the diagnostics change what callers see or store.
  assert.deepEqual(Object.keys(entry).sort(),['promoted','runs','template'])
  assert.equal((await page().exec([{op:'click',target:'Start order form'}])).jitHit,undefined)
  assert.equal(jitHit(lookupCompiledMacro({id:'never seen'})),undefined)
  for(const id of ['two words','x'.repeat(65),undefined]) {
    const safe=learn(id,[{op:'click',target:'Open'}])
    assert.equal(jitHit(safe).name,'unnamed')
  }
  for(const id of ['maya@example.test','123456']) assert.equal(learn(id,[{op:'click',target:'Open'}]),null,id)
})
test('v5.2 JIT commits need an asserted value and never heal or fall back to pixels',async()=>{
  const pay={op:'click',target:'Pay'}, send={op:'click',target:'Send'}, total={op:'assert',type:'fieldEquals',name:'Email',value:'a'}
  for(const [steps,ok] of [[[pay],false],[[total,pay],true],[[pay,total],true],[[total,pay,send],false],[[pay,total,send],true],[[pay,send,total],false],
    [[click,{op:'waitFor',target:'Pay'}],true],[[{op:'click',name:'Pay'}],false],[[{op:'click',target:['Next','Pay']}],false]]) assert.equal(commitsGuarded(steps),ok,JSON.stringify(steps))
  const replay=instantiateCompiledMacro(learn('bare',[fill,pay]),{Email:'a'})
  const f=fixture([edit,{...button,name:'Pay'}])
  const r=await f.exec(replay)
  assert.equal(r.code,'JIT_UNGUARDED_COMMIT')
  assert.match(r.error,/expected assertion value/)
  assert.equal(f.calls.length,0)
  // An assertion passed with the replay is enough. An explicit macro is the caller's own.
  success(await f.exec(replay,{verify:[{type:'fieldEquals',name:'Email',value:'a'}]}))
  success(await f.exec([fill,pay]))
  const entry=learn('guarded',[total,pay],[{step:1,type:'Button',automationId:'pay',actual:'Pay'}])
  const heal=controls=>instantiateCompiledMacro(entry,{step0:'a',controls})
  const control={...button,name:'Pay',automationId:'pay'}
  assert.equal(heal([control])[1].target,'Pay')
  for(const rows of [[{...control,name:'Pay now'}],[{...control,automationId:'other'}],[control,control],[{...control,disabled:true}],[]])
    assert.throws(()=>heal(rows),/Unsafe workflow binding/)
  assert.equal(learn('pixels',[total,{...pay,visualFallback:true}]),null)
  assert.equal(learn('pixels',[visually],[{step:0,requested:'Next level',actual:'Next level',source:'ocr'}]),null)
  assert.equal(instantiateCompiledMacro(learn('pixels',[visually]))[0].visualFallback,true)
})
test('v5.2 JIT never learns or loads labels that look like secrets',async()=>{
  const labels=['424','123456','12/29','12 / 2029','sk-live-a8Zk29Qm10','ghp_16C7e42F292c6912E7','AKIAIOSFODNN7EXAMPLE','eyJhbGciOiJIUzI1NiJ9','a1b2c3d4e5f6a7b8c9d0e1','Password: hunter2',
    'API key = abc','maya@example.test','+1 212 555 0123']
  for(const target of labels) assert.equal(learn('secret',[{op:'click',target}]),null,target)
  for(const field of labels) assert.equal(learn('secret',[{op:'fillForm',fields:{[field]:'x'}}]),null,field)
  for(const target of ['7','Item 3','Skateboarding','Express Insured Shipping (2-3 business days)','Password','PIN:','Shipping: Express','quarterly-report.xlsx','10:30 AM'])
    assert.ok(learn('label',[{op:'click',target}]),target)
})
test('v5.2 JIT store treats corrupt, missing and tampered files as a cold start',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'slop-jit52-')), path=join(dir,'jit.json')
  let instance=0
  const process=()=>import('../scripts/workflow-jit.mjs?v52='+(++instance))
  try {
    const a=await process(), once={promoteAfter:1}
    const good={id:'good',verified:true}, bare={id:'bare',verified:true}
    const total={op:'assert',type:'textNear',name:'Order Total',value:'$1.00'}
    const steps=[{op:'waitFor',target:'Payment'},visually,{op:'fill',target:'Coupon',value:'RIG50'},total,{op:'click',target:'Place Order'}]
    assert.ok(a.recordVerifiedMacro(good,steps,[],once))
    assert.ok(a.recordVerifiedMacro(bare,[{op:'click',target:'Place Order'}],[],once))
    assert.equal(a.saveJitStore(path),true)
    const text=readFileSync(path,'utf8'), data=()=>JSON.parse(text)
    assert.equal(data().entries.length,1) // An unguarded commit never reaches the disk.
    for(const secret of ['RIG50','$1.00','good','bare']) assert.ok(!text.includes(secret),secret)
    const b=await process()
    assert.equal(b.loadJitStore(path),1)
    assert.deepEqual(b.jitHit(b.lookupCompiledMacro(good)),{hit:true,name:'good',steps:5,tier:'disk'})
    assert.equal(b.instantiateCompiledMacro(b.lookupCompiledMacro(good),{Coupon:'x',step3:'$2.00'}).jitMeta.tier,'disk')
    assert.equal(b.loadJitStore(path),0) // Loading again keeps the known entry.
    b.recordVerifiedMacro(good,steps)
    assert.equal(b.jitHit(b.lookupCompiledMacro(good)).tier,'memory')

    const row=(d,op)=>d.entries[0][1].template.find(x=>x.step.op===op)
    for(const edit of [d=>d.entries[0][1].template.splice(3,1),d=>row(d,'click').step.target='sk-live-a8Zk29Qm10',d=>row(d,'fill').slots[0].key='424',
      d=>row(d,'fill').step.value='RIG50',d=>row(d,'assert').step.value='$1.00',d=>d.entries[0][1].value='x',d=>row(d,'waitFor').step.exact=false,
      d=>row(d,'fill').step.visualFallback=true,d=>d.entries[0][1].template.at(-1).step.visualFallback=true,d=>d.entries[0][1].template.at(-1).locked=false,
      d=>row(d,'waitFor').locked=true,d=>d.entries[0][1].template[2]=null,d=>d.entries[0][1].template={},d=>d.entries[0]=null,d=>d.entries[0].reverse(),
      d=>d.entries[0][1]=JSON.parse('{"__proto__":{"promoted":true},"runs":1}')]) {
      const d=data()
      edit(d)
      // A valid neighbour still loads.
      d.entries.push(['0'.repeat(64),data().entries[0][1]])
      writeFileSync(path,JSON.stringify(d))
      const next=await process()
      assert.equal(next.loadJitStore(path),1,String(edit))
      assert.equal(next.lookupCompiledMacro(good),null,String(edit))
    }
    for(const bad of [text.slice(0,-20),'\u0000'.repeat(64),'{"version":1}','{"version":1,"entries":[1,null,[],{}]}','[]','5']) {
      writeFileSync(path,bad)
      const next=await process()
      next.recordVerifiedMacro(good,steps,[],once)
      assert.equal(next.loadJitStore(path),0)
      // What this process learned survives, and the next save repairs the file.
      assert.ok(next.lookupCompiledMacro(good))
      assert.equal(next.saveJitStore(path),true)
      assert.equal(readFileSync(path,'utf8'),text)
    }
    mkdirSync(join(dir,'folder'))
    for(const none of [undefined,'',join(dir,'missing.json'),join(dir,'folder')]) assert.equal(loadJitStore(none),0)
    assert.equal(saveJitStore(join(dir,'folder')),false)
    assert.deepEqual(readdirSync(dir).sort(),['folder','jit.json'])
  } finally { rmSync(dir,{recursive:true,force:true}) }
})

// Follows the native mirror. A broad `ui` without fresh repeats the last view for
// 2.5 s. Input drops that view, but a page change that raises no event does not.
function mirrored(rows,{seen,later,input,legacy}={}) {
  const f={calls:[],live:0,rows}
  let mirror=seen && {window:10,controls:seen}
  const view=()=>{ f.live++; later?.(rows,f); return mirror={window:10,controls:structuredClone(rows)} }
  const state={window:10,pid:7,title:'App',active:true,enabled:true}
  const controller={...(legacy && {supportsV43:false}),async run(session,actions) {
    validate(actions)
    f.calls.push(...actions)
    const results=actions.map(a=>{
      if(a.op==='windows') return [{window:10,pid:7,title:'App'}]
      if(a.op==='state') return state
      if(a.op==='settle') return {settled:true,state,ui:structuredClone(view())}
      if(a.op==='ui') return !a.fresh && !legacy && mirror?{...structuredClone(mirror),mirrorHit:true}:structuredClone(view())
      if(a.op==='wait') return {}
      mirror=undefined
      input?.(rows,a,f)
      return {ok:true}
    })
    return {completed:actions.length,foreground:10,results}
  }}
  f.clicks=()=>f.calls.filter(a=>a.op==='click').map(a=>a.control)
  f.scans=()=>f.calls.filter(a=>a.op==='ui').map(a=>a.fresh===true)
  f.exec=(steps,spec)=>executeMacro(controller,'session',{window:10,steps,...spec},{playbook:false})
  return f
}
const at=(name,control,extra)=>({type:'Button',name,control,x:10,y:20*control,...extra})
const gift=(toggle,extra)=>at('Gift',1,{type:'CheckBox',toggle,...extra})

test('v5.2 mirror: a poll reads live rows, so it sees a change that raised no event',async()=>{
  const appear=(rows,f)=>{ if(f.live>2) rows[1]??=at('Done',2) }
  const leave=(rows,f)=>{ if(f.live>2) rows.splice(1) }
  const done={type:'controlExists',value:'Done',ms:900}, busy={type:'controlAbsent',value:'Loading',ms:900}
  for(const [rows,later,steps,spec] of [
    [[at('Save',1)],appear,[{op:'waitFor',target:'Done',ms:900}]],
    [[at('Save',1),at('Loading',2)],leave,[{op:'waitFor',target:'Loading',absent:true,ms:900}]],
    [[at('Save',1)],appear,[{op:'assert',...done}]],
    [[at('Save',1),at('Loading',2)],leave,[{op:'assert',...busy}]],
    [[at('Save',1)],appear,[],{verify:[done]}],
    [[at('Save',1),at('Loading',2)],leave,[],{verify:[busy]}],
    [[at('Save',1)],appear,[{op:'click',target:'Save'}],{verify:[done]}]
  ]) {
    const f=mirrored(rows,{later})
    const name=JSON.stringify([steps,spec])
    const r=await f.exec(steps,spec)
    assert.equal(r.ok,true,name+' '+r.error)
    assert.ok(f.live>2,name)
    // Only the scan that finds a click target may repeat rows.
    assert.ok(f.scans().slice(steps[0]?.op==='click'?1:0).every(Boolean),name)
  }
  // An app can publish the result of an action late.
  const late=mirrored([gift('Off')],{input:(rows,a,f)=>{ f.sent=f.live },later:(rows,f)=>{ if(f.sent!==undefined && f.live>f.sent+1) rows[0].toggle='On' }})
  success(await late.exec([{op:'toggle',target:'Gift',on:true}]))
  assert.deepEqual(late.clicks(),[1])
  assert.ok(late.scans().every(Boolean))
})
test('v5.2 mirror: repeated rows never satisfy a check, skip an input or approve a commit',async()=>{
  // The page moved on, but the first scan could still repeat what was there before.
  const paid=[at('Paid',1)], open=[at('Save',1)], exists={type:'controlExists',value:'Paid'}
  for(const [steps,spec] of [[[{op:'assert',...exists}]],[[],{verify:[exists]}],[[{op:'waitFor',target:'Paid',ms:60}]]]) {
    const f=mirrored(structuredClone(open),{seen:paid})
    assert.equal((await f.exec(steps,spec)).ok,false,JSON.stringify([steps,spec]))
  }
  const toggle=mirrored([gift('Off')],{seen:[gift('On')],input:rows=>{ rows[0].toggle='On' }})
  success(await toggle.exec([{op:'toggle',target:'Gift',on:true}]))
  assert.deepEqual(toggle.clicks(),[1])
  const guarded=mirrored(structuredClone(open),{seen:[at('Save',1),at('Paid',2)]})
  success(await guarded.exec([{op:'click',target:'Save',when:exists}]))
  assert.deepEqual(guarded.clicks(),[])
  const repeated=mirrored(structuredClone(open),{seen:paid,input:rows=>{ rows[0]=at('Paid',1) }})
  success(await repeated.exec([{op:'click',target:'Save',repeat:{max:2,until:exists}}]))
  assert.deepEqual(repeated.clicks(),[1])
  // A commit is chosen from live rows only. This one is disabled by now.
  const pay=mirrored([at('Pay',1,{enabled:false})],{seen:[at('Pay',1)]})
  assert.match((await pay.exec([{op:'click',target:'Pay'}])).error,/UIA target Pay/)
  assert.deepEqual(pay.clicks(),[])
  assert.ok(pay.scans().every(Boolean))
  // A step that sent nothing still rescans before the next pass.
  const idle=mirrored([at('Save',1)],{later:(rows,f)=>{ if(f.live>2) rows[0]=at('Paid',1) }})
  success(await idle.exec([{op:'click',target:'Next',optional:true,repeat:{max:5,until:exists}}]))
})
test('v5.2 mirror: a click may start from repeated rows, but a miss there is never final',async()=>{
  const page=()=>[at('Next',1),at('Skip',2)]
  const hit=mirrored(page(),{seen:page()})
  success(await hit.exec([{op:'click',target:'Next'}]))
  assert.deepEqual(hit.clicks(),[1])
  assert.equal(hit.scans()[0],false)
  for(const target of ['Next',['Continue','Next']])
    for(const seen of [[at('Old',9)],[],[at('Next',8),at('Next',9)]]) {
      const f=mirrored(page(),{seen})
      success(await f.exec([{op:'click',target}]))
      assert.deepEqual(f.clicks(),[1],JSON.stringify([target,seen]))
      assert.deepEqual(f.scans().slice(0,2),[false,true])
    }
  const gone=mirrored([at('Other',1)],{seen:[at('Old',9)]})
  assert.match((await gone.exec([{op:'click',target:'Next'}])).error,/^Missing UIA target Next/)
  assert.deepEqual(gone.clicks(),[])
  // Only a bare inspection can return repeated rows, and macro-level fresh stops that.
  const look=mirrored(page(),{seen:page()})
  success(await look.exec([]))
  success(await look.exec([],{fresh:true}))
  success(await look.exec([],{verify:[{type:'controlExists',value:'Next'}]}))
  assert.deepEqual(look.scans(),[false,true,true])
  // A helper that lies about a live scan cannot cause an endless rescan.
  const odd=fixture([button])
  odd.before=([,a])=>a?.op==='ui'?{completed:2,foreground:10,results:[{window:10,pid:7,active:true},{window:10,mirrorHit:true,controls:[]}]}:undefined
  assert.match((await odd.exec([{op:'click',target:'Next'}])).error,/Missing UIA target/)
  // An older helper rejects the field.
  const legacy=mirrored([at('Save',1)],{legacy:true,later:(rows,f)=>{ if(f.live>1) rows[1]??=at('Done',2) }})
  success(await legacy.exec([{op:'waitFor',target:'Done',ms:900}],{verify:[{type:'controlExists',value:'Done'}]}))
  assert.ok(legacy.calls.every(a=>!('fresh' in a)))
})

const ghost={op:'activate',control:1,background:true}
const ghostLane=reply=>{
  const f=fixture()
  f.before=([a])=>a.op==='activate'?{foreground:20,...reply}:undefined
  return f
}
test('v5.2 activate reports the pattern it used and stays one completed step',async()=>{
  const row={control:1,background:true,activated:true,pattern:'invoke',window:10}
  const f=ghostLane({completed:1,...row,results:[row]})
  const r=await f.exec([ghost],{},{format:'dense'})
  success(r)
  assert.equal(r.stepsExecuted,1)
  assert.deepEqual(r.activate,row)
  assert.equal(r.needsForeground,undefined)
  assert.ok(r.dense.split('\n').includes('activate '+JSON.stringify(row)),r.dense)
  assert.equal(f.actions('focus').length+f.actions('click').length,0)
  // An older helper without the field, or a control already in that state, is a success too.
  for(const old of [{control:1,background:true},{control:1,activated:true,unchanged:true,pattern:'toggle'}]) success(await ghostLane({completed:1,results:[old]}).exec([ghost]))
})
test('v5.2 activate that needs the foreground fails once, sends nothing else and can be replaced',async()=>{
  const row={control:1,background:true,activated:false,needsForeground:true}
  const skipped='No background pattern for this control. Focus the window and click it instead. Remaining actions skipped.'
  for(const [reply,error] of [
    [{completed:0,...row,skipped,results:[row]},skipped],
    [{completed:0,needsForeground:true,error:'InvokePattern unavailable'},'InvokePattern unavailable'],
    // Never trust the count alone.
    [{completed:1,results:[row]},'This control needs the foreground. Click it by name instead.']
  ]) {
    const f=ghostLane(reply)
    const r=await f.exec([{op:'assert',type:'controlExists',value:'Save'},ghost,click],{},{format:'dense'})
    assert.equal(r.ok,false)
    assert.equal(r.error,error)
    assert.equal(r.needsForeground,true)
    assert.deepEqual([r.failedAt,r.stepsExecuted],[1,1])
    assert.deepEqual(r.activate,row.background && reply.results?row:{control:1,activated:false,needsForeground:true})
    assert.match(r.dense,/^activate \{.*"activated":false.*"needsForeground":true/m)
    assert.ok(r.dense.includes('! "'+error))
    // No later step, no fallback click and no focus change.
    assert.equal(f.actions('activate').length,1)
    assert.equal(f.actions('click').length+f.actions('focus').length,0)
    if(reply.completed===0) assert.ok(r.resumeId,error)
  }
  // The same step after input that may have been sent is never offered again.
  const sent=await ghostLane({completed:0,...row,attempted:true,skipped,results:[row]}).exec([ghost,click])
  assert.equal(sent.resumeId,undefined)
  assert.equal(sent.ok,false)
})

test('v5.2 visual fallback rejects part of a longer word and reports the text it clicked',async()=>{
  for(const [target,text] of [['Save','Saved'],['Next','Next level'],['Log','Login'],['Level','Levels'],['Item 1','Item 12']]) {
    const f=canvas({...found,text},[],text)
    const r=await f.exec([{op:'click',target,visualFallback:true}])
    assert.match(r.error,/no unique visual match/,text)
    assert.equal(inputs(f).length,0)
    success(await f.exec([{op:'click',target,visualFallback:true,optional:true}]))
    assert.equal(inputs(f).length,0)
  }
  // Spacing, case and punctuation are how a reader renders the same words.
  for(const text of ['NEXT LEVEL','Nextlevel','[Next level]','Next level \u203a']) {
    const f=canvas({...found,text},[],text)
    const r=await f.exec([visually])
    success(r)
    assert.deepEqual(r.bound,[{step:0,requested:'Next level',actual:text,source:'ocr'}])
  }
})
test('v5.2 visual fallback fails closed when the line around a match cannot be read',async()=>{
  const line={text:'Next level',x:80,y:34,bounds:{x:80,y:34,w:80,h:20}}
  const reads=(...rows)=>{
    const f=canvas(found), answer=f.before
    f.before=([a])=>a.op==='ocr'?{completed:1,foreground:10,results:rows}:answer([a])
    return f
  }
  success(await reads({language:'en-US',bounds:{x:0,y:4,w:300,h:80},partial:false,lines:[line]}).exec([visually]))
  for(const rows of [[],[null],[{}],[{lines:null}],[{lines:'Next level'}],[{lines:{0:line}}],[{lines:[]}],[{lines:[null]}],[{lines:[{}]}],
    [{lines:[{text:5}]}],[{lines:[line,null]}],[{lines:[line,{text:undefined}]}],[{lines:[line],partial:true}],[{lines:[{...line,text:'Previous'}]}]]) {
    const f=reads(...rows)
    const r=await f.exec([visually])
    assert.match(r.error,/^Unconfirmed visual match for Next level$/,JSON.stringify(rows))
    assert.equal(r.bound,undefined)
    assert.equal(inputs(f).length,0,JSON.stringify(rows))
  }
  // An unreadable line is not a miss, so optional cannot turn it into a success.
  assert.equal((await reads({lines:[]}).exec([{...visually,optional:true}])).ok,false)
})
test('v5.2 visual fallback refuses a commit label that wraps onto two lines',async()=>{
  const line=(text,x,y,w=60)=>({text,x,y,bounds:{x,y,w,h:20}})
  const click=async(target,...lines)=>{
    const f=canvas({...found,text:target}), answer=f.before
    f.before=([a])=>a.op==='ocr'?{completed:1,foreground:10,results:[{lines,partial:false}]}:answer([a])
    return {r:await f.exec([{op:'click',target,visualFallback:true}]),sent:inputs(f).length}
  }
  for(const [target,...lines] of [['Order',line('Place',80,12),line('Order',80,34)],['Account',line('Delete',80,12),line('Account',78,34,70)],
    ['now',line('now',80,34),line('Pay',80,12)],['Order',{text:'Place'},{text:'Order'}]]) {
    const {r,sent}=await click(target,...lines)
    assert.match(r.error??'',/^Commit requires an exact UIA label/,JSON.stringify(lines))
    assert.equal(sent,0)
  }
  // A separate button nearby does not block an ordinary label.
  for(const other of [line('Delete',220,12),line('Delete',80,90),line('Cancel',80,12)]) {
    const {r,sent}=await click('Details',other,line('Details',80,34))
    success(r)
    assert.equal(sent,1)
  }
})

test('v5.2 JIT never learns a code, card or password inside a label, in any script',async()=>{
  const once={promoteAfter:1}
  for(const label of ['Use code 482913','Copy 482 913','G-482913','Your code is 4829','OTP 4829','Enter PIN 0042','CVC 123','Password hunter2','Token a1b2c3',
    'Visa ending in 4242','Card ends with 4242','Visa \u2022\u2022\u2022\u2022 4242','**** 4242','4242_4242_4242_4242','4242.4242.4242.4242','4242\u00b74242\u00b74242\u00b74242',
    '\u0664\u0662\u0664\u0662\u0664\u0662\u0664\u0662\u0664\u0662\u0664\u0662\u0664\u0662\u0664\u0662','\uff14\uff12\uff14\uff12\uff14\uff12\uff14\uff12\uff14\uff12\uff14\uff12',
    '4242\u200b4242\u200b4242\u200b4242','48\u200b29\u200b13','4242\u20134242\u20134242\u20134242','maya\u200b@example.test','maya\uff20example.test']) {
    for(const steps of [[{op:'click',target:label}],[{op:'fillForm',fields:{[label]:'x'}}],[{op:'waitFor',target:label}],[{op:'assert',type:'fieldEquals',name:label,value:'x'}]])
      assert.equal(learn('codes',steps),null,JSON.stringify(steps))
    // A checked value is a parameter, so only its place is kept.
    assert.ok(!JSON.stringify(learn('codes',[{op:'assert',type:'controlExists',value:label}])).includes(label),label)
    assert.equal(recordVerifiedMacro({id:'codes',verified:true},[{op:'click',target:'Open'}],[{step:0,type:'Button',actual:/\d{4}.?\d{4}|@|\uff20/.test(label)?label:'4242 4242 4242 4242'}],once),null,label)
  }
  // An identity is only stored as a hash, but a short secret is easy to find from its hash.
  for(const meta of [{id:'123'},{id:'4829'},{id:'maya@example.test'},{id:'a',titlePattern:'maya@example.test'},{id:'a',titlePattern:'123456'},{id:'a',titlePattern:'4242 4242 4242 4242'},
    {id:'a',titlePattern:'4242\u200b4242\u200b4242\u200b4242'},{id:'a',titlePattern:'Password: hunter2'}])
    assert.equal(recordVerifiedMacro({...meta,verified:true},[{op:'click',target:'Open'}],[],once),null,JSON.stringify(meta))
  assert.equal(recordVerifiedMacro({id:'a',titlePattern:'Invoice 731',verified:true},[{op:'fill',target:'Number',value:'731'}],[],once),null)
  assert.ok(recordVerifiedMacro({id:'a'.repeat(64),titlePattern:'^Checkout',scope:'page',verified:true},[{op:'click',target:'Open'}],[],once))
  for(const label of ['Pin code','Zip code','Code editor','Step 2 of 3','Page 12','Windows 11','Top 100','Keyboard','Form 1040','Monkey Island 2'])
    assert.ok(learn('plain',[{op:'click',target:label}]),label)
})
test('v5.2 JIT parameter names cannot collide with replay controls or step overrides',async()=>{
  const steps=[{op:'fill',target:'controls',value:'one'},{op:'fill',target:'step2',value:'two'},{op:'fill',target:'City',value:'three'}]
  const entry=learn('names',steps)
  const keys=entry.template.flatMap(row=>row.slots.map(s=>s.key??s.field))
  assert.deepEqual(keys,['step0','step1','City'])
  assert.deepEqual(instantiateCompiledMacro(entry,{step0:'a',step1:'b',City:'c'}).map(s=>s.value),['a','b','c'])
})
test('v5.2 JIT saves only what it reports, and one process never undoes another',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'slop-jit-saved-')), path=join(dir,'jit.json')
  let instance=0
  const process=()=>import('../scripts/workflow-jit.mjs?saved='+(++instance))
  const open=[{op:'click',target:'Open'}], pay=[{op:'click',target:'Pay'}]
  const meta=id=>({id,verified:true})
  try {
    const [a,b]=[await process(),await process()]
    a.recordVerifiedMacro(meta('open'),open)
    b.recordVerifiedMacro(meta('open'),open)
    b.recordVerifiedMacro(meta('pay'),pay)
    // True means that this workflow is in the file, not just that a file was written.
    assert.equal(b.saveJitStore(path,meta('pay')),false)
    assert.ok(existsSync(path))
    assert.equal(b.saveJitStore(path,meta('open')),true)
    assert.equal(b.saveJitStore(path,meta('never seen')),false)
    assert.equal(b.saveJitStore(path),true)
    assert.equal(b.saveJitStore(undefined,meta('open')),false)
    // Another process verifies the same workflow again and promotes it.
    b.recordVerifiedMacro(meta('open'),open)
    assert.equal(b.saveJitStore(path,meta('open')),true)
    // This process still holds the older count. Its save must not take the promotion back.
    a.loadJitStore(path)
    assert.ok(a.lookupCompiledMacro(meta('open')))
    a.recordVerifiedMacro(meta('other'),[{op:'click',target:'Other'}])
    assert.equal(a.saveJitStore(path,meta('other')),true)
    const c=await process()
    c.loadJitStore(path)
    assert.ok(c.lookupCompiledMacro(meta('open')))
    // A different flow learned here wins over the stored one.
    const d=await process()
    d.recordVerifiedMacro(meta('open'),[{op:'click',target:'Start'}],[],{promoteAfter:1})
    d.loadJitStore(path)
    assert.equal(d.instantiateCompiledMacro(d.lookupCompiledMacro(meta('open')),{})[0].target,'Start')
    // One workflow over the size limit is skipped. It cannot empty the store.
    const huge=Array.from({length:40},(_,i)=>({op:'fillForm',fields:Object.fromEntries(Array.from({length:240},(_,j)=>['Row '+i+' '+'field '.repeat(40)+j,'v'+'x'.repeat(8)]))}))
    d.recordVerifiedMacro(meta('huge'),huge,[],{promoteAfter:1})
    assert.ok(d.lookupCompiledMacro(meta('huge')))
    assert.ok(JSON.stringify(d.lookupCompiledMacro(meta('huge'))).length>2*1024*1024)
    assert.equal(d.saveJitStore(path,meta('huge')),false)
    assert.equal(d.saveJitStore(path,meta('open')),true)
    assert.ok(JSON.parse(readFileSync(path,'utf8')).entries.length>=1)
  } finally { rmSync(dir,{recursive:true,force:true}) }
})
test('a pause or picture after the step that closed the window is no failure',async()=>{
  for(const last of [{op:'wait',ms:1},{op:'shot'}]) {
    const f=fixture()
    let gone=false
    f.windows=[]
    f.before=actions=>{
      if(gone && actions.some(a=>a.op!=='windows')) return {completed:0,error:'Window unavailable. Refresh windows.',results:[]}
      if(actions.some(a=>a.op==='key')) { gone=true; return {completed:1,results:[{}],foreground:99} }
    }
    const r=await f.exec([{op:'key',keys:'alt+f4'},last])
    success(r)
    assert.equal(r.windowClosed,true)
    assert.equal(r.stepsExecuted,2)
  }
  // Only a step that was meant to close it excuses a missing window.
  const f=fixture()
  let gone=false
  f.windows=[]
  f.before=actions=>{
    if(gone && actions.some(a=>a.op!=='windows')) return {completed:0,error:'Window unavailable. Refresh windows.',results:[]}
    if(actions.some(a=>a.op==='key')) { gone=true; return {completed:1,results:[{}],foreground:99} }
  }
  assert.equal((await f.exec([{op:'key',keys:'ctrl+p'},{op:'wait',ms:1}])).ok,false)
})
test('a shortcut works in a window whose rows never hold still, Enter and named targets do not',async()=>{
  const restless=()=>{
    const f=fixture()
    f.before=actions=>actions.some(a=>a.op==='ui') ? {foreground:10,completed:actions.length,results:actions.map(a=>a.op==='ui'
      ? {window:10,controls:[],changed:true} : {window:10,active:true,pid:7})} : undefined
    return f
  }
  const f=restless()
  await f.exec([{op:'key',keys:'ctrl+p'}])
  assert.equal(f.actions('key').length,1)
  for(const step of [{op:'key',keys:'enter'},{op:'key',keys:'delete'},click]) {
    const g=restless(), r=await g.exec([step])
    assert.equal(r.ok,false)
    assert.equal(g.actions('key').length+g.actions('click').length,0)
  }
})
test('open finds a framed Store app by its title and never takes the desktop for a folder window',async()=>{
  const f=fixture()
  f.windows=[{window:10,pid:7,title:'Settings',className:'ApplicationFrameWindow',app:'ApplicationFrameHost',contentApp:'SystemSettings',contentPid:8}]
  success(await executeMacro(f.controller,'session',{steps:[{op:'open',app:'Settings'}]},{reader:f.reader,playbook:false}))
  assert.equal(f.actions('launch').length,0)
  const g=fixture()
  g.windows=[{window:10,pid:7,title:'Pictures - File Explorer',className:'CabinetWClass',app:'explorer'},
    {window:30,pid:7,title:'Program Manager',className:'Progman',app:'explorer'}]
  const r=await executeMacro(g.controller,'session',{steps:[{op:'open',app:'explorer'}]},{reader:g.reader,playbook:false})
  success(r)
  assert.equal(r.window,10)
})
test('open takes the folder window that Windows itself opens',async()=>{
  const f=fixture(), desktop={window:30,pid:7,title:'Program Manager',className:'Progman',app:'explorer'}
  f.windows=[desktop]
  f.before=actions=>{
    if(!actions.some(a=>a.op==='launch')) return
    f.windows=[desktop,{window:10,pid:7,title:'Home - File Explorer',className:'CabinetWClass',app:'explorer'}]
    return {completed:1,foreground:30,results:[{pid:99}]}
  }
  const r=await executeMacro(f.controller,'session',{steps:[{op:'open',app:'explorer'}]},{reader:f.reader,playbook:false})
  success(r)
  assert.equal(r.window,10)
})
test('a dialog of another process that blocks the window is named and never entered',async()=>{
  const f=fixture()
  f.before=actions=>({foreground:10,completed:actions.length,results:actions.map(a=>a.op==='ui' ? {window:10,controls:[]} :
    {window:10,active:true,enabled:false,pid:7,blocker:{window:44,pid:9,title:'Sign in'}})})
  const r=await f.exec([click])
  assert.equal(r.ok,false)
  assert.equal(r.candidates[0].window,44)
  assert.match(r.hint,/Window 44 of another process/)
  assert.equal(f.actions('click').length,0)
})
test('reading a window whose rows never hold still answers with a picture',async()=>{
  const f=fixture()
  f.before=actions=>actions.some(a=>a.op==='ui') ? {foreground:10,completed:actions.length,results:actions.map(a=>a.op==='ui'
    ? {window:10,controls:[],changed:true} : {window:10,active:true,pid:7})} : undefined
  const r=await f.exec([])
  success(r)
  assert.ok(r.shot)
  assert.match(r.hint,/keep changing/)
})

import {actionSchema} from '../scripts/controller.mjs'
import {opExamples,exampleFor} from '../scripts/op-examples.mjs'

test('every run and macro op has a valid example in opExamples that passes its validator',()=>{
  const runOps=actionSchema.properties.op.enum.filter(op=>op!=='sequence')
  const macroOps=macroSchema.properties.steps.items.oneOf.map(v=>v.properties.op.enum[0])
  for(const op of runOps) {
    const ex=exampleFor('run',op)
    assert.ok(ex,'missing run example for '+op)
    assert.equal(ex.op,op)
  }
  for(const op of macroOps) {
    const ex=exampleFor('macro',op)
    assert.ok(ex,'missing macro example for '+op)
    assert.equal(ex.op,op)
  }
  const dir=mkdtempSync(join(tmpdir(),'slop-op-ex-')), sampleFile=join(dir,'a.txt')
  writeFileSync(sampleFile,'ok')
  try {
    for(const [op,entry] of Object.entries(opExamples)) {
      const runEx=entry.both??entry.run
      if(runEx) {
        if(op==='see') validate([{op:'click',window:10,control:5},runEx])
        else if(op==='picker') validate([{...runEx,files:[sampleFile]}])
        else validate([runEx])
      }
      const macroEx=entry.both??entry.macro
      if(macroEx) {
        compileMacro(op==='tab' ? {backend:'cdp',steps:[macroEx]} : {steps:[macroEx]})
      }
    }
    // Also prove the run modifier examples suggested for macro click/drag/scroll pass validate.
    validate([{op:'click',window:10,frame:1,x:10,y:20,modifiers:'ctrl'}])
    validate([{op:'drag',frame:1,x:10,y:20,toX:200,toY:20,modifiers:'ctrl'}])
    validate([{op:'scroll',frame:1,x:10,y:20,dy:3,modifiers:'ctrl'}])
  } finally { rmSync(dir,{recursive:true,force:true}) }
})

test('run validation refusals show near-miss names, one valid example, step counts and no secret values',()=>{
  const check=(actions,start,mustMatch)=>{
    let err
    assert.throws(()=>validate(actions),e=>{ err=e; return true })
    assert.ok(err.message.startsWith(start),'expected prefix '+JSON.stringify(start)+' in '+err.message)
    assert.ok(err.message.length<=205,'message too long ('+err.message.length+'): '+err.message)
    for(const re of mustMatch) assert.match(err.message,re)
    return err
  }
  const dragEx=JSON.stringify(exampleFor('run','drag'))
  check([{op:'drag',frame:1,x:10,y:20,dx:190}],'Unexpected field for drag: dx',[/toX/,new RegExp(dragEx.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'))])
  check([{op:'drag',frame:1,points:[[10,20],[200,20]]}],'Unexpected field for drag: points',[/stroke/,new RegExp(dragEx.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'))])
  check([{op:'drag',frame:1,x1:10,y1:20,x2:200,y2:20}],'Unexpected field for drag: x1',[/toX/,new RegExp(dragEx.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'))])
  check([{op:'drag',frame:1,from:[10,20],to:[200,20]}],'Unexpected field for drag: from',[/toX/,new RegExp(dragEx.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'))])
  check([{op:'drag',frame:1,x:10,y:20,toX:200,toY:20,bogus:1}],'Unexpected field for drag: bogus',[new RegExp(dragEx.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'))])
  check([{op:'click',window:10,frame:1,x:10,y:20,double:true}],'Unexpected field for click: double',[/count:2/,/"op":"click"/])
  check([{op:'click',window:10,frame:1,x:10,y:20,mods:'ctrl'}],'Unexpected field for click: mods',[/modifiers/,/"op":"click"/])
  check([{op:'activate',window:10}],'Missing control for activate',[/"op":"activate","window":10,"control":5/])
  check([{op:'shot',window:10,som:true,grid:true}],'Use som separately from grid and marks.',[/"op":"shot"/])
  check([{op:'key',keys:'ctrl+s'}],'Missing window for key',[/"op":"key","window":10/])
  check(Array(70).fill({op:'wait',ms:10}),'Pass 1 to 64 actions to run.',[/Got 70/,/split/])
  const priv=check([{op:'text',window:10,text:'MyPassword!42',badField:'DoNotEchoMe'}],'Unexpected field for text: badField',[/"op":"text"/])
  assert.ok(!priv.message.includes('MyPassword!42') && !priv.message.includes('DoNotEchoMe'))
})

test('macro validation refusals show near-miss names, one valid example, split counts and no secret values',()=>{
  const check=(spec,code,start,mustMatch)=>{
    let err
    assert.throws(()=>compileMacro(spec),e=>{ err=e; return true })
    if(code) assert.equal(err.code,code)
    assert.ok(err.message.startsWith(start),'expected prefix '+JSON.stringify(start)+' in '+err.message)
    assert.ok(err.message.length<=205,'message too long ('+err.message.length+'): '+err.message)
    for(const re of mustMatch) assert.match(err.message,re)
    return err
  }
  check({steps:[{op:'activate',target:'Save'}]},'UNKNOWN_FIELD','Unexpected macro.steps[0].target',[/control/,/"op":"activate","control":5/])
  check({steps:[{op:'activate'}]},'INVALID_STEP','Missing control for activate',[/"op":"activate","control":5/])
  check({steps:[{op:'click',target:'Save',modifiers:'ctrl'}]},'UNKNOWN_FIELD','Unexpected macro.steps[0].modifiers',[/command:"run"/,/"modifiers":"ctrl"/])
  check({steps:[{op:'click',target:'Save',mods:'ctrl'}]},'UNKNOWN_FIELD','Unexpected macro.steps[0].mods',[/command:"run"/,/"modifiers":"ctrl"/])
  check({steps:[{op:'click',target:'Save',pid:1234}]},'UNKNOWN_FIELD','Unexpected macro.steps[0].pid',[/Put "pid" on macro/,/"op":"click","target":"Save"/])
  check({steps:[{op:'shot',som:true,grid:true}]},'INVALID_STEP','Use som separately from grid and marks',[/"op":"shot"/])
  check({steps:[{op:'shot',zoom:[0,0,100,100],diff:true}]},'INVALID_STEP','zoom shows a part of your last whole shot at full size. Omit diff',[/"op":"shot"/])
  check({steps:Array(70).fill({op:'click',target:'Save'})},'INVALID_FIELD','Invalid macro.steps, expected 0..64 items',[/Got 70/,/split/])
  check({steps:Array(64).fill({op:'click',target:'Save'}),shot:true},'INVALID_MACRO','Trailing shot exceeds 64 steps',[/Got 65/,/split/])
  check({steps:[{op:'until',test:{type:'controlExists',value:'Done'},maxIterations:3,body:Array(64).fill({op:'wait',ms:100})}]},
    'INVALID_MACRO','Expected up to 64 steps with the nested ones',[/Got 65/,/split/])
  check({steps:[{op:'branch',test:{type:'controlExists',value:'OK'},then:[{op:'activate'}]}]},
    'INVALID_STEP','Missing control for activate',[/"op":"activate","control":5/])
  check({keepSession:true},'UNKNOWN_FIELD','Unexpected macro.keepSession',[/Put "keepSession" beside "macro"/])
  const typo=check({steps:[{op:'click',targt:'Save'}]},'UNKNOWN_FIELD','Unexpected macro.steps[0].targt',[/Did you mean target\?/,/"op":"click","target":"Save"/])
  assert.match(typo.hint,/Did you mean target\?/)
  const priv=check({steps:[{op:'fill',target:'Password',value:'TopSecret!99',extraField:'NoEcho99'}]},
    'UNKNOWN_FIELD','Unexpected macro.steps[0].extraField',[/"op":"fill"/])
  assert.ok(!priv.message.includes('TopSecret!99') && !priv.message.includes('NoEcho99'))
  assert.ok(!(priv.hint??'').includes('TopSecret!99') && !(priv.hint??'').includes('NoEcho99'))
})
