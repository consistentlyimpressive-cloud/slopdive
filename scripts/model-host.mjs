import http from 'node:http'
import {spawn} from 'node:child_process'
import {statSync} from 'node:fs'
import {homedir} from 'node:os'
import {resolve,join,dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {setTimeout as sleep} from 'node:timers/promises'

const workspace=fileURLToPath(new URL('../../',import.meta.url))
const original=join(homedir(),'.t3','scratch','2026-11-24-i-want-money-making-ideas-a23f259b')
const isFile=path=>statSync(path,{throwIfNoEntry:false})?.isFile()===true
const localAgent=new http.Agent({keepAlive:true,maxFreeSockets:2})
const failure=(code,message)=>Object.assign(Error(message),{code})

// Only the local model receives private observations. Do not follow redirects
// or rely on DNS to resolve localhost.
function endpoint(options) {
  const env=options.env??process.env
  const url=new URL(options.baseUrl??env.SLOP_FARA_BASE_URL??('http://127.0.0.1:'+(env.SLOP_FARA_PORT??8090)))
  if (url.protocol!=='http:' || !['127.0.0.1','localhost','[::1]'].includes(url.hostname) ||
      url.username || url.password || !['/','/v1','/v1/'].includes(url.pathname) ||
      url.search || url.hash || url.port==='0') throw TypeError('Expected a loopback HTTP model URL')
  if (url.hostname==='localhost') url.hostname='127.0.0.1'
  return url.origin
}

const alias=env=>env.SLOP_FARA_ALIAS ?? (env.SLOP_FARA_MODEL?.endsWith('.gguf') ? undefined : env.SLOP_FARA_MODEL) ?? 'slop-task'

// Mirror the Fara9 branch of overnight/llm/task-model.ps1. Resolve relative
// to this module or the known source tree, never search PATH or an arbitrary
// working directory for executables when running from an installed skill.
export function discoverFaraConfig(options={}) {
  const env=options.env??process.env
  const root=resolve(options.root??env.SLOP_FARA_ROOT??
    (isFile(join(workspace,'overnight/llm/task-model.ps1')) ? workspace : original))
  const baseUrl=endpoint(options),url=new URL(baseUrl)
  const exePath=resolve(root,options.exePath??env.SLOP_FARA_EXE??'overnight/llm/serve/llama/llama-server.exe')
  const modelPath=resolve(root,options.modelPath??env.SLOP_FARA_MODEL_PATH??
    (env.SLOP_FARA_MODEL?.endsWith('.gguf') ? env.SLOP_FARA_MODEL : 'overnight/roster/fara9/Fara1.5-9B-Q4_K_M.gguf'))
  const mmprojPath=resolve(root,options.mmprojPath??env.SLOP_FARA_MMPROJ??'overnight/roster/fara9/mmproj-Fara1.5-9B-f16.gguf')
  const model=options.model??alias(env)
  const args=['-m',modelPath,'--alias',model,'-ngl',env.SLOP_FARA_GPU_LAYERS??'99',
    '-c',env.SLOP_FARA_CTX??'16384','-np','2','-fa','on',
    '--host',url.hostname==='[::1]'?'::1':url.hostname,'--port',url.port||'80',
    '--reasoning','off','--cache-ram',env.SLOP_FARA_CACHE_RAM??'0','--offline','--no-ui','--fit','off','--ctx-checkpoints',env.SLOP_FARA_CTX_CHECKPOINTS??'0',
    '--jinja','--load-mode','none','-b','512','-ub','256','--mmproj',mmprojPath,
    '--image-min-tokens',env.SLOP_FARA_IMAGE_MIN_TOKENS??'1024',
    '--cache-prompt','--cache-type-k',env.SLOP_FARA_CACHE_K??'f16','--cache-type-v',env.SLOP_FARA_CACHE_V??'f16']
  return {baseUrl,model,exePath,modelPath,mmprojPath,args}
}

const expired=()=>Object.assign(failure('ETIMEDOUT','Local model deadline exceeded'),{name:'TimeoutError'})
// One absolute budget across serialization, socket acquisition, upload, all
// response chunks and parsing. A socket inactivity timeout misses trickle feeds.
function request(url,{agent,signal,end,body,stream}) {
  signal?.throwIfAborted()
  if (!(end>performance.now())) throw expired()
  const payload=body && Buffer.from(JSON.stringify(body))
  signal?.throwIfAborted()
  const left=end-performance.now()
  if (!(left>0)) throw expired()
  if (left>2147483647) throw RangeError('Invalid model timeout')
  return new Promise((resolve,reject)=>{
    const req=http.request(url,{agent,method:payload?'POST':'GET',
      headers:payload?{'content-type':'application/json','content-length':payload.length}:{}},res=>{
      const chunks=[]
      const events=res.statusCode===200 && stream
      let bytes=0
      res.on('error',finish)
      res.on('data',chunk=>{
        bytes+=chunk.length
        if (bytes>2**20) return stop(failure('EMSGSIZE','Model response exceeds 1 MiB'))
        if(events){
          try{events.write(chunk)}catch(error){stop(error)}
        }else chunks.push(chunk)
      })
      res.on('end',()=>{
        const status=res.statusCode
        if (status!==200) return finish(Object.assign(failure('HTTP_'+status,'Model HTTP '+status),{status}))
        if(events){
          try{finish(null,events.end())}catch(error){finish(error)}
          return
        }
        let data
        try {data=JSON.parse(Buffer.concat(chunks).toString('utf8'))}
        catch {return finish(failure('EBADJSON','Invalid model JSON'))}
        finish(null,data)
      })
    })
    const timer=setTimeout(()=>stop(expired()),Math.ceil(left))
    const abort=()=>stop(signal.reason)
    function finish(error,data) {
      clearTimeout(timer)
      signal?.removeEventListener('abort',abort)
      if (signal?.aborted) return reject(signal.reason)
      if (performance.now()>=end) return reject(expired())
      if (error) reject(error)
      else resolve(data)
    }
    function stop(error) {
      req.res?.destroy()
      finish(error)
      req.destroy()
    }
    req.on('error',finish)
    signal?.addEventListener('abort',abort,{once:true})
    req.end(payload)
  })
}

function completionEvents(onDelta,signal,end){
  const decoder=new TextDecoder('utf-8',{fatal:true})
  let pending='',content='',stopped=false,done=false,metrics={}
  const invalid=()=>failure('EBADSSE','Invalid completion event')
  function event(block){
    const lines=block.split(/\r?\n/).filter(line=>line && !line.startsWith(':'))
    if(!lines.length)return
    if(done || lines.some(line=>!line.startsWith('data:')))throw invalid()
    const data=lines.map(line=>line.slice(5).trimStart()).join('\n')
    if(data==='[DONE]' && stopped){done=true;return}
    if(stopped)throw invalid()
    let e
    try{e=JSON.parse(data)}catch{throw invalid()}
    if(!e || typeof e!=='object' || Array.isArray(e) ||
      (e.stop!==undefined && typeof e.stop!=='boolean') ||
      (typeof e.content!=='string' && !(e.stop && e.content===undefined)))throw invalid()
    if(e.error || e.truncated || e.stopped_limit || e.stop_type==='limit')
      throw failure('INCOMPLETE','Incomplete model prediction')
    if(e.timings)metrics={...metrics,...e.timings}
    stopped=e.stop===true
    if(e.content){
      content+=e.content
      onDelta?.(e.content)
    }
  }
  return {
    write(chunk){
      const blocks=(pending+decoder.decode(chunk,{stream:true})).split(/\r?\n\r?\n/)
      pending=blocks.pop()
      for(const block of blocks){
        signal.throwIfAborted()
        if(performance.now()>=end)throw expired()
        event(block)
      }
    },
    end(){
      if(!stopped || !content.trim() || (pending+decoder.decode()).trim())
        throw failure('INCOMPLETE','Incomplete completion stream')
      return {content,timings:metrics}
    }
  }
}

export async function checkHealth(options={}) {
  const {timeoutMs=750,agent=localAgent,signal}=options
  const baseUrl=endpoint(options)
  const end=performance.now()+timeoutMs
  try {
    const data=await request(baseUrl+'/health',{agent,signal,end})
    if (data?.status!=='ok' && data?.status!=='ready' && data?.ok!==true)
      return {ok:false,baseUrl,status:200,code:'UNHEALTHY'}
    // The legacy text-only Slop9 launcher uses the same port and alias.
    // Enable this check once per session before sending private images.
    if (options.verifyModel) {
      const expected=discoverFaraConfig(options).modelPath
      const props=await request(baseUrl+'/props',{agent,signal,end})
      const canonical=path=>process.platform==='win32' ? resolve(path).toLowerCase() : resolve(path)
      if (typeof props?.model_path!=='string' || canonical(props.model_path)!==canonical(expected))
        return {ok:false,baseUrl,status:200,code:'WRONG_MODEL',error:'Unexpected model on loopback'}
    }
    return {ok:true,baseUrl,status:200}
  } catch (error) {
    signal?.throwIfAborted()
    return {ok:false,baseUrl,status:error.status,code:error.code??'UNAVAILABLE',error:error.message}
  }
}

const managed=new Map()
function launch(config,start) {
  const {exePath,args,baseUrl}=config
  const child=start(exePath,args,{windowsHide:true,stdio:'ignore',shell:false,cwd:dirname(exePath)})
  const kill=()=>{
    if (!child.killed && child.exitCode==null && child.signalCode==null) child.kill()
  }
  const closed=new Promise(resolve=>child.once('close',resolve))
  const host={pid:child.pid,async stop(){
    if (managed.get(baseUrl)!==host) return
    child.ref()
    kill()
    await closed
  }}
  managed.set(baseUrl,host)
  process.once('exit',kill)
  child.once('error',error=>{host.error=error})
  child.once('close',(code,signal)=>{
    host.error??=failure('MODEL_EXIT','llama-server exited ('+(signal??code)+')')
    process.removeListener('exit',kill)
    managed.delete(baseUrl)
  })
  // Do not keep a CLI alive solely to maintain the model. The exit hook
  // terminates only the server spawned by this process.
  child.unref()
  return host
}

/**
 * An existing listener is never replaced or stopped. Only the caller that
 * launched a new host receives stop(). Other callers may observe it warming.
 * timeoutMs covers the initial check and cold loading of both GGUF files.
 * Each health probe has its own short deadline within that budget.
 */
export async function ensureLocalModel(options={}) {
  const {autoStart=false,signal,timeoutMs=180_000,healthTimeoutMs=750,pollMs=250}=options
  const baseUrl=endpoint(options)
  if (![timeoutMs,healthTimeoutMs,pollMs].every(n=>Number.isFinite(n) && n>=0 && n<=2147483647) ||
      pollMs<1 || healthTimeoutMs<1) throw RangeError('Invalid startup timers')
  const end=performance.now()+timeoutMs
  const health=()=>checkHealth({...options,baseUrl,timeoutMs:Math.min(healthTimeoutMs,end-performance.now())})
  const failed=(code,error,extra)=>({ok:false,baseUrl,started:false,code,error,...extra})
  let host,started=false
  try {
    const initial=await health()
    signal?.throwIfAborted()
    if (initial.ok || !autoStart) return {...initial,started:false}
    const warming=managed.get(baseUrl)
    if (initial.code==='ECONNREFUSED' && !warming) {
      const config=discoverFaraConfig(options)
      const missing=[config.exePath,config.modelPath,config.mmprojPath].filter(path=>!isFile(path))
      if (missing.length) return failed('MISSING_FILES','Missing llama-server or Fara weights',{missing})
      if (performance.now()>=end) return failed('ETIMEDOUT','Model startup timed out')
      host=launch(config,options.spawn??spawn)
    } else if (initial.status!==503 && (!warming || initial.status)) {
      return {...initial,started:false}
    }
    // HTTP 503 usually means another process is loading weights. Wait for
    // it instead of competing for the port and a second VRAM allocation.
    while (performance.now()<end) {
      const owner=host??warming
      if (owner?.error) throw owner.error
      await sleep(Math.min(pollMs,Math.max(1,end-performance.now())),undefined,{signal})
      if (owner?.error) throw owner.error
      const status=await health()
      signal?.throwIfAborted()
      if (owner?.error) throw owner.error
      if (status.ok) {
        started=!!host
        return host ? {...status,started,pid:host.pid,stop:host.stop} : {...status,started}
      }
      if (status.status && status.status!==503) return {...status,started:false}
    }
    return failed('ETIMEDOUT','Model startup timed out')
  } catch (error) {
    signal?.throwIfAborted()
    return failed(error.code??'START_FAILED',error.message)
  } finally {
    if (host && !started) await host.stop()
  }
}

function timings(data,wallMs) {
  const t=data.timings??{},usage=data.usage??{}
  const cached_n=t.cached_n??t.cache_n??usage.prompt_tokens_details?.cached_tokens??null
  const prompt_n=t.prompt_n??(Number.isFinite(usage.prompt_tokens) ? usage.prompt_tokens-(cached_n??0) : null)
  return {prompt_ms:t.prompt_ms??null,predicted_ms:t.predicted_ms??null,prompt_n,cached_n,
    predicted_n:t.predicted_n??usage.completion_tokens??null,wallMs}
}

// Pass client.infer directly to runWorkflow. deadline is an absolute
// performance.now() value; timeoutMs and workflow ctx.ms are durations.
export function createFaraClient(options={}) {
  const baseUrl=endpoint(options),model=options.model??alias(options.env??process.env)
  const agent=new http.Agent({keepAlive:true,maxSockets:2,maxFreeSockets:2})
  const lifetime=new AbortController()
  async function completeStream(body,onDelta,ctx={}){
    const start=performance.now()
    const signal=AbortSignal.any([lifetime.signal,options.signal,ctx.signal,body.signal].filter(Boolean))
    const end=Math.min(ctx.deadline??Infinity,body.deadline??Infinity,options.deadline??Infinity,
      start+Math.min(ctx.ms??Infinity,ctx.timeoutMs??Infinity,body.timeoutMs??Infinity,options.timeoutMs??15000))
    const grammar=body.grammar??options.grammar
    if(typeof body.prompt!=='string' || !body.prompt.trim() ||
       (grammar!=null && (typeof grammar!=='string' || !grammar.trim())))throw TypeError('Invalid prompt or grammar')
    const data=await request(baseUrl+'/completion',{agent,signal,end,stream:completionEvents(onDelta,signal,end),body:{
      prompt:body.prompt,grammar,stop:body.stop,temperature:body.temperature??0,
      n_predict:body.n_predict??body.max_tokens??body.maxTokens??options.maxTokens??256,
      stream:true,cache_prompt:true,id_slot:body.id_slot??ctx.id_slot??options.id_slot??0
    }})
    signal.throwIfAborted()
    const t=timings(data,performance.now()-start)
    const cachedTokens=t.cached_n,promptTokens=t.prompt_n
    const total=Number.isFinite(cachedTokens) && Number.isFinite(promptTokens) && cachedTokens+promptTokens
    return {content:data.content,raw:data.content,timings:{...data.timings,...t},cachedTokens,promptTokens,
      hitPct:total>0?Math.round(100*cachedTokens/total):null,promptMs:t.prompt_ms,decodeMs:t.predicted_ms}
  }
  async function infer(body,ctx={}) {
    if(body.stream===true && typeof body.prompt==='string' && !body.messages)
      return completeStream(body,ctx.onDelta,ctx)
    const start=performance.now()
    const signal=AbortSignal.any([lifetime.signal,options.signal,ctx.signal,body.signal].filter(Boolean))
    signal.throwIfAborted()
    const end=Math.min(ctx.deadline??Infinity,body.deadline??Infinity,options.deadline??Infinity,
      start+Math.min(ctx.ms??Infinity,ctx.timeoutMs??Infinity,body.timeoutMs??Infinity,options.timeoutMs??15000))
    const grammar=body.grammar??options.grammar
    // Keep consecutive turns on the same llama-server KV cache by default.
    const id_slot=body.id_slot??ctx.id_slot??options.id_slot??0
    if (!Array.isArray(body.messages) || !body.messages.length ||
        (grammar!=null && (typeof grammar!=='string' || !grammar.trim()))) throw TypeError('Invalid messages or grammar')
    const data=await request(baseUrl+'/v1/chat/completions',{agent,signal,end,body:{
      model,messages:body.messages,temperature:0,cache_prompt:true,id_slot,chat_template_kwargs:{enable_thinking:false},
      max_tokens:body.max_tokens??body.maxTokens??options.maxTokens??256,grammar,stream:false
    }})
    signal.throwIfAborted()
    const choice=data?.choices?.[0],raw=choice?.message?.content
    if (choice?.finish_reason!=='stop' || typeof raw!=='string' || !raw.trim())
      throw failure('INCOMPLETE','Incomplete model prediction')
    const now=performance.now()
    if (now>=end) throw expired()
    return {raw,content:raw,usage:data.usage,timings:timings(data,now-start)}
  }
  function close() {
    lifetime.abort()
    agent.destroy()
  }
  return {baseUrl,model,infer,chat:infer,completeStream,close}
}

// Small navigation targets benefit from detail. Avoid sending full desktop
// resolution for routine transitions. The stock server floors image tokens
// at 1024, so smaller images mainly reduce capture and transport overhead.
export function recommendCapturePreset(taskKind) {
  switch (taskKind) {
    case 'type': case 'verify': return {max:768,quality:72}
    case 'dialog': case 'file_pick': return {max:960,quality:80}
    case 'teams': case 'web': case 'navigate': return {max:1280,quality:82}
    case 'ocr': case 'read': case 'dense': return {max:1600,quality:90}
    default: return {max:1024,quality:78}
  }
}
