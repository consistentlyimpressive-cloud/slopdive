import assert from 'node:assert/strict'
import test from 'node:test'
import childProcess from 'node:child_process'
import {spawnSync} from 'node:child_process'
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {syncBuiltinESMExports} from 'node:module'
import {fileURLToPath} from 'node:url'
import {Controller} from '../scripts/controller.mjs'
import {StopWatch} from '../scripts/stop-watch.mjs'

// An in-memory Slop.exe. No native process, window or input is involved.
function native(reply) {
  const proc=new EventEmitter()
  proc.stdin=new PassThrough()
  proc.stdout=new PassThrough()
  proc.kill=()=>{}
  proc.send=packet=>{
    proc.stdout.write(JSON.stringify(packet)+'\n')
    if(packet.stopped) setImmediate(()=>proc.emit('close',0))
  }
  setImmediate(()=>proc.send({ready:true,displays:[]}))
  proc.stdin.on('data',chunk=>{
    if(chunk.toString()==='stop\n') return setImmediate(()=>proc.send({stopped:'finished'}))
    const actions=JSON.parse(chunk)
    setImmediate(()=>proc.send(reply?.(actions)??{completed:actions.length,foreground:1,results:actions.map(()=>({}))}))
  })
  return proc
}
function mocked(t,reply) {
  const children=[], controller=new Controller()
  const spawn=t.mock.method(childProcess,'spawn',(_,args)=>{
    assert.deepEqual(args,['--session'])
    children.push(native(reply))
    return children.at(-1)
  })
  syncBuiltinESMExports()
  t.after(async()=>{ await controller.stop(); spawn.mock.restore(); syncBuiltinESMExports() })
  return {controller,children}
}
const pauseId=r=>/"userSaidContinue":"([0-9a-f]+)"/.exec(r.instruction)?.[1]

for(const reason of ['escape','button']) test('no new session starts after '+reason+' until its ID lifts the pause',async t=>{
  const {controller,children}=mocked(t)
  const {session}=await controller.start()
  assert.ok(session)
  children[0].send({stopped:reason})
  await new Promise(r=>setTimeout(r,20))
  assert.equal(controller.activeSession,undefined)
  // The bug: this call used to begin another session.
  const refused=await controller.macro(undefined,{steps:[{op:'windows'}]})
  assert.equal(refused.stopped,reason)
  assert.equal(refused.session,undefined)
  assert.equal(children.length,1)
  assert.match(refused.instruction,reason==='escape' ? /pressed Escape/ : /clicked Stop/)
  for(const attempt of [()=>controller.start(),()=>controller.once([{op:'sequence',name:'center',title:'x'}]),
    ()=>controller.open('Notepad')]) assert.equal((await attempt()).stopped,reason)
  assert.equal(children.length,1)
  assert.equal(controller.resume(true),false)
  assert.equal(controller.resume(undefined),false)
  assert.equal(controller.resume(pauseId(refused)),true)
  assert.ok((await controller.start()).session)
  assert.equal(children.length,2)
})

test('Escape heard outside a session pauses, and ends a session that missed it',async t=>{
  const {controller,children}=mocked(t)
  await controller.start()
  controller.halt('escape')
  await new Promise(r=>setTimeout(r,20))
  assert.equal(controller.status,'escape')
  assert.equal((await controller.start()).stopped,'escape')
  assert.equal(children.length,1)
})

test('other endings do not pause',async t=>{
  const {controller,children}=mocked(t)
  await controller.start()
  await controller.stop()
  await controller.start()
  children[1].send({stopped:'display_changed'})
  await new Promise(r=>setTimeout(r,20))
  assert.equal(controller.halted,undefined)
  assert.ok((await controller.start()).session)
  // Between two sessions the status names the stop as well.
  await controller.stop()
  controller.halt('escape')
  assert.equal(controller.status,'escape')
})

test('the listener reports Escape, restarts after an exit and closes when unused',async()=>{
  const heard=[], children=[]
  const watch=new StopWatch(r=>heard.push(r),{start:()=>{
    const child=new EventEmitter()
    child.stdin=new PassThrough()
    child.stdout=new PassThrough()
    children.push(child)
    return child
  }})
  watch.arm()
  watch.arm()
  assert.equal(children.length,1)
  children[0].stdout.write('{"watching":true}\nnot json\n{"stopped":"escape"}\n')
  await new Promise(r=>setTimeout(r,10))
  assert.deepEqual(heard,['escape'])
  children[0].emit('exit',0)
  assert.equal(watch.active,false)
  watch.arm(15)
  assert.equal(children.length,2)
  await new Promise(r=>setTimeout(r,40))
  assert.equal(watch.active,false)
  assert.equal(children[1].stdin.writableEnded,true)
  // A call can outlast the normal time. Then only its end starts the clock.
  watch.arm(15)
  watch.arm(Infinity)
  await new Promise(r=>setTimeout(r,40))
  assert.equal(watch.active,true)
  watch.close()
  new StopWatch(()=>{},{start:()=>{ throw Error('denied') }}).arm()
})

test('Escape during a clean ending still counts, and a session that is already over leaves the key to the listener',()=>{
  const script=`
    $a=[Reflection.Assembly]::LoadFile($env:SLOP_EXE); $any=[Reflection.BindingFlags]'Static,Instance,NonPublic,Public'
    $session=$a.GetType('Slop.Session'); $overlay=$a.GetType('Slop.Overlay'); $reason=$session.GetField('reason',$any)
    $key=[Runtime.InteropServices.Marshal]::AllocHGlobal(24)
    0..5 | % { [Runtime.InteropServices.Marshal]::WriteInt32($key,4*$_,0) }; [Runtime.InteropServices.Marshal]::WriteInt32($key,27)
    $press={ param($o) $overlay.GetMethod('OnKeyboard',$any).Invoke($o,@(0,[IntPtr]0x100,$key)).ToInt64() }
    $stop=[Delegate]::CreateDelegate([Action[string]],$session.GetMethod('Stop',$any))
    $ending=[Runtime.Serialization.FormatterServices]::GetUninitializedObject($overlay)
    $overlay.GetField('stop',$any).SetValue($ending,$stop)
    $session.GetMethod('Stop',$any).Invoke($null,@('finished')); $session.GetMethod('Stop',$any).Invoke($null,@('timeout'))
    $before=$reason.GetValue($null)
    $first=& $press $ending; $held=& $press $ending
    $over=[Runtime.Serialization.FormatterServices]::GetUninitializedObject($overlay)
    "$before $($reason.GetValue($null)) $first $held $(& $press $over)"`
  const r=spawnSync('powershell',['-NoProfile','-Command',script],{encoding:'utf8',timeout:30000,windowsHide:true,
    env:{...process.env,SLOP_EXE:fileURLToPath(new URL('../scripts/Slop.exe',import.meta.url))}})
  assert.equal(r.stdout.trim(),'finished escape 1 1 0',r.stderr)
})

// The whole server, with every child process replaced.
function server(messages) {
  const url=p=>JSON.stringify(new URL(p,import.meta.url).href)
  const bootstrap=`
    import childProcess from 'node:child_process'
    import {EventEmitter} from 'node:events'
    import {PassThrough} from 'node:stream'
    import {syncBuiltinESMExports} from 'node:module'
    let sessions=0
    const native=${native}
    childProcess.spawn=(_,args)=>{
      if(args[0]==='--watch-stop') {
        const child=new EventEmitter()
        child.stdin=new PassThrough(); child.stdout=new PassThrough()
        // Escape arrives when the first session is already over.
        if(!globalThis.pressed) { globalThis.pressed=true; setTimeout(()=>child.stdout.write('{"stopped":"escape"}\\n'),250) }
        return child
      }
      process.stderr.write('session '+ ++sessions+'\\n')
      return native()
    }
    syncBuiltinESMExports()
    const input=new PassThrough()
    Object.defineProperty(process,'stdin',{value:input})
    const all=${JSON.stringify(messages)}, answers=[]
    const write=process.stdout.write.bind(process.stdout)
    process.stdout.write=chunk=>{
      const reply=JSON.parse(chunk)
      answers.push(reply)
      write(chunk)
      next(JSON.parse(reply.result.content[0].text.match(/\\{.*\\}/s)?.[0]??'{}'))
      return true
    }
    let id=0
    function next(last) {
      const args=all[id]
      if(!args) return process.exit(0)
      if(args.userSaidContinue==='ID') args.userSaidContinue=/"userSaidContinue":"([0-9a-f]+)"/.exec(last.instruction)[1]
      const after=args.after??0
      delete args.after
      setTimeout(()=>input.write(JSON.stringify({jsonrpc:'2.0',id:++id,method:'tools/call',params:{name:'desktop',arguments:args}})+'\\n'),after)
    }
    await import(${url('../scripts/mcp.mjs')})
    next({})`
  const r=spawnSync(process.execPath,['--input-type=module','-e',bootstrap],{encoding:'utf8',timeout:15000,
    cwd:fileURLToPath(new URL('..',import.meta.url)),env:{...process.env,NODE_TEST_CONTEXT:''}})
  assert.equal(r.status,0,r.stderr)
  return {sessions:(r.stderr.match(/session \d/g)??[]).length,
    replies:r.stdout.trim().split('\n').map(x=>JSON.parse(x).result).map(x=>({error:x.isError,text:x.content[0].text}))}
}

test('Escape between two calls stops every later command, and a hardcoded flag does not help',()=>{
  const run={command:'run',actions:[{op:'windows'}],finish:true}
  const {sessions,replies}=server([run,{...run,after:500},{command:'macro',macro:{steps:[{op:'windows'}]},userSaidContinue:'yes'},
    {command:'status'},{command:'stop'},{command:'status'},{...run,userSaidContinue:'ID'}])
  assert.equal(replies.length,7)
  for(const i of [1,2,4]) {
    assert.equal(replies[i].error,true)
    assert.match(replies[i].text,/"stopped":"escape".*pressed Escape.*End your turn now/s)
  }
  assert.match(replies[3].text,/"paused":true/)
  assert.doesNotMatch(replies[6].text,/escape/i)
  assert.equal(sessions,2) // The first call, and the one that the user allowed.
})
