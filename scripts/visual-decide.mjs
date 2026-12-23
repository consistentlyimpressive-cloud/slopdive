// Opt-in visual questions about one small region, answered by gemini-decision-2.
// Every rule here runs before the first byte leaves the machine, and any doubt
// means no answer. An answer is evidence for a check. It never authorizes input.
import {createDecider,frameOf,withinCloudCap} from './decide.mjs'
import {AUTH_FIELD_RE,FINANCIAL_FIELD_RE,privateField,protectedValue,sanitizeText} from './web-surface.mjs'

const letters=[...'ABCDEFGHIJKLMNOP']
const int=(n,min=-2147483648)=>Number.isSafeInteger(n) && n>=min && n<=2147483647

export function cloudDecideEnabled(env=process.env) {
  return env?.SLOP_DECIDE==='cloud'
}

const basename=app=>typeof app==='string' ? app.trim().split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/,'').trim() : ''
const relaxedMode=env=>env?.SLOP_DECIDE_STRICT==='0'
export function appAllowedForCloud(app,env=process.env) {
  const list=String(env?.SLOP_DECIDE_APPS??'').split(',').map(s=>s.trim()).filter(Boolean)
  if(relaxedMode(env) && list.includes('*')) return true
  const name=basename(app)
  return !!name && list.map(basename).includes(name)
}

// Look through invisible characters, other digit scripts and typographic dashes.
const visible=text=>text.normalize('NFKC').replace(/\p{Cf}/gu,'')
  .replace(/\p{Nd}/gu,d=>d>='0' && d<='9'?d:'0').replace(/\p{Pd}/gu,'-').replace(/\s+/g,' ')
// Read api_key, api-key and apiKey as the words that they are.
const wordsOf=t=>t.replace(/[_-]+/g,' ').replace(/([\p{Ll}\d])(\p{Lu})/gu,'$1 $2').toLowerCase()

// What names a secret, beyond the fields that web-surface already knows.
const credential=new RegExp('\\b(?:'+[
  'pass ?(?:words?|codes?|phrases?|keys?)','pwd','pin ?(?:codes?|numbers?)','secrets?','tokens?','credentials?','bearer',
  'o?auth','authentication','authori[sz]ation','t?otp','[2m]fa','ssn','social security','(?:seed|recovery) phrase',
  '(?:api|private|access|secret|signing|encryption|recovery|license|ssh|master) ?keys?',
  '(?:backup|recovery|security|verification|access|login|confirmation|one ?time) ?codes?',
  '(?:credit|debit|payment|bank) ?cards?','card ?(?:numbers?|no|num|holder|details|security|expiry)','name on (?:the )?card',
  '(?:account|routing) numbers?'].join('|')+')\\b')
function namesSecret(text) {
  if(typeof text!=='string') return false
  const t=visible(text), words=wordsOf(t)
  return privateField(t) || privateField(words) || credential.test(words) ||
    [t.toLowerCase(),words].some(s=>AUTH_FIELD_RE.test(s) || FINANCIAL_FIELD_RE.test(s))
}

// Match the way that cards group their digits. Any long run of digits would also
// match the numbers along a ruler, so another grouping must pass the card checksum.
const card=/(?<!\d)(?:\d{13,19}|\d{4}[ .-]?\d{4}[ .-]?\d{4}[ .-]?\d{1,7}|\d{4}[ .-]?\d{6}[ .-]?\d{4,5})(?!\d)/
const longRun=/(?<!\d[ .-]?)[2-6](?:[ .-]?\d){12,18}(?![ .-]?\d)/g
const luhn=run=>[...run.replace(/\D/g,'')].reverse()
  .reduce((sum,d,i)=>sum+(i%2?[0,2,4,6,8,1,3,5,7,9][d]:+d),0)%10===0
const formats=[
  /(?<!\d[ -]?)\d{3}[ -]\d{2}[ -]\d{4}(?![ -]?\d)/, // Social security number
  /\b[A-Z]{2}\d{2}(?: ?[A-Z\d]{4}){3,7}(?: ?[A-Z\d]{1,3})?\b/, // IBAN
  /\b(?:sk|pk|rk)[-_][\w-]{8,}|\b(?:gh[oprsu]_|github_pat_|glpat-|xox[a-z]-|ya29\.)[\w-]{8,}|\b(?:AKIA|ASIA)[A-Z\d]{12,}|\bAIza[\w-]{20,}|\beyJ[\w-]{8,}/,
  /\b(?=[A-Za-z]*\d)(?=[a-z\d]*[A-Z])(?=[A-Z\d]*[a-z])[A-Za-z\d]{24,}\b|\b[a-fA-F\d]{32,}\b/, // Long random text
  // The native scan leaves password fields out, so also know their dots on screen.
  /(?:[\u2022\u25cf\u2219\u26ab\u2b24*] ?){4,}/]
// Digits on their own, also in groups. A price, a decimal, a date with slashes or
// a time is not such a run.
const digits=max=>new RegExp('(?<!\\d[ -]?|\\d[.,:/]|[$\u20ac\u00a3\u00a5] ?)\\d(?:[ -]?\\d){3,'+max+'}(?![ -]?\\d|[.,:/]\\d)','g')
const anyCode=digits(''), shortCode=digits(7)
const codePrompt=/\b(?:codes?|verif\w*|resend|one ?time|(?:sign|log)(?:ging|ing)? ?in)\b/
function sensitive(text) {
  if(typeof text!=='string') return false
  const t=visible(text)
  return namesSecret(text) || card.test(t) || (t.match(longRun)??[]).some(luhn) || formats.some(f=>f.test(t)) ||
    codePrompt.test(wordsOf(t)) && t.match(anyCode)!==null
}
// Nothing tells a one-time code from another number if there is little else to
// read. Withhold the region if such digits make up half of its text.
function mostlyCode(texts) {
  const count=(all,re)=>all.join('').match(re)?.length??0
  const seen=texts.map(visible), code=count(seen.flatMap(t=>t.match(shortCode)??[]),/\d/g)
  return code>0 && code*2>=count(seen,/[\p{L}\p{N}]/gu)
}
// An option can be a size or a speed, but not six to eight digits alone.
const bareCode=text=>/^\W*\d(?:[ -]?\d){5,7}\W*$/.test(visible(text))

const rectOf=r=>{
  const [x,y,w,h]=Array.isArray(r)?r:[r?.x??r?.left,r?.y??r?.top,r?.w??r?.width,r?.h??r?.height]
  return [x,y,w,h].every(Number.isFinite) && w>0 && h>0 ? {x,y,w,h} : undefined
}
const overlaps=(a,b)=>a.x<b.x+b.w && b.x<a.x+a.w && a.y<b.y+b.h && b.y<a.y+a.h
const contains=(a,b,pad=0)=>b.x>=a.x-pad && b.y>=a.y-pad && b.x+b.w<=a.x+a.w+pad && b.y+b.h<=a.y+a.h+pad

// A field can hold a secret under a label that is ordinary on a button.
function isProtected(c) {
  const labels=[c.name,c.label,c.ariaLabel,c.hint,c.placeholder,c.context,c.description,c.inputType]
  const editable=c.type==='Edit' || c.type==='ComboBox' || c.writable
  return c.password || c.isPassword || c.hasPassword || c.sensitive || c.isSensitive || c.protected ||
    c.redacted || c.isRedacted || c.value==='[redacted]' || namesSecret(c.automationId) ||
    [...labels,c.value].some(sensitive) || editable && protectedValue(c) ||
    labels.some(t=>typeof t==='string' && (editable?/\bcards?\b/:/^\W*cards?\W*$/).test(wordsOf(visible(t))))
}

// OCR can cut one number or label into several rows. Also read what stands side
// by side, from left to right, and then all of it together. Start a line at every
// box, so that a tall or tilted neighbor cannot come between two parts.
function readings(lines) {
  const rows=lines.map(line=>({text:line.text,box:rectOf(line.bounds)}))
  const beside=(a,b)=>Math.min(a.y+a.h,b.y+b.h)-Math.max(a.y,b.y)>.3*Math.min(a.h,b.h)
  const placed=rows.filter(r=>r.box).sort((a,b)=>a.box.y+a.box.h/2-b.box.y-b.box.h/2)
  const inLine=(from,all)=>all.filter(r=>beside(from.box,r.box)).sort((a,b)=>a.box.x-b.box.x)
  const join=all=>all.map(r=>r.text).join(' ')
  const across=placed.map(r=>inLine(r,placed))
  // Each box in one line only, in reading order.
  const page=rows.filter(r=>!r.box).map(r=>[r])
  for(let left=placed;left.length;) {
    const line=inLine(left[0],left)
    page.push(line)
    left=left.filter(r=>!line.includes(r))
  }
  const texts=rows.map(r=>r.text), order=page.map(join)
  return {texts,order,all:[...texts,...across.map(join),
    ...across.map(line=>join(line.filter(r=>!/\p{L}/u.test(r.text)))),texts.join(' '),order.join(' ')]}
}

// UIA works in screen pixels and a region in image pixels. The native reader can
// give the place of the same capture on screen. Do not take the region itself, or
// a place inside the crop, for one. Without it, no control is known to be outside.
const sameShape=(at,w,h)=>at.w>=w && at.h>=h && Math.abs(at.w*h-at.h*w)<=Math.max(at.w,at.h)*2
function screenOf({ocr},[x,y,w,h],scaled) {
  const at=rectOf(ocr.bounds)
  if(!at || at.x===x && at.y===y || at.x===0 && at.y===0) return
  if(scaled ? !sameShape(at,w,h) : (at.w!==w || at.h!==h)) return
  return ocr.lines.map(line=>rectOf(line.bounds)).every(box=>!box || contains(at,box,2)) ? at : undefined
}

// The native side reads and encodes one capture of exactly this region. Allow one
// pixel of rounding, and never an image of another size or shape.
const captureMax=1024
function shows(peek,image,[x,y,w,h],scaled) {
  const from=peek.source
  if(!(from?.x===x && from.y===y && from.w===w && from.h===h)) return false
  const at=scaled ? rectOf(peek.ocr?.bounds) : undefined
  const [sw,sh]=at && sameShape(at,w,h) ? [at.w,at.h] : [w,h]
  if(!withinCloudCap(sw,sh)) return false
  const scale=Math.min(1,captureMax/Math.max(sw,sh))
  const near=(n,size)=>int(n,1) && Math.abs(n-Math.max(1,Math.round(size*scale)))<=1
  return near(peek.width,sw) && near(peek.height,sh) && image.width===peek.width && image.height===peek.height
}

const literal=(text,max)=>text.length>0 && text.length<=max && !/[\x00-\x1f\x7f]/.test(text)
// An option is a string, or {id, when} with the description that the model reads.
function choicesOf(options) {
  if(!Array.isArray(options) || options.length<2 || options.length>letters.length) return
  const rows=Array.from(options,o=>typeof o==='string'?{id:o,when:o}:{id:o?.id,when:o?.when??o?.label??o?.name??o?.id})
  for(const o of rows) {
    if(!(typeof o.id==='string' && o.id || int(o.id))) return
    o.when=String(o.when).trim()
    if(!literal(o.when,200)) return
  }
  const unique=k=>new Set(rows.map(o=>o[k])).size===rows.length
  return unique('id') && unique('when') ? rows : undefined
}

// The local model never stands in for the cloud here. A cold one takes seconds.
const deciders=new WeakMap()
function deciderFor(env) {
  if(!deciders.has(env)) deciders.set(env,createDecider({env,sendLocal:async()=>{ throw Error('Cloud only') }}))
  return deciders.get(env)
}

/**
 * Ask one yes/no question, or one choice between 2 to 16 options, about a region.
 * The region is [x,y,w,h] in pixels of the frame, or of the client without one.
 * ok is true, false or null. null means that nothing was established, and the
 * reason says why. A choice is ok if one option was picked, and value is its id.
 * timeoutMs bounds the cloud request. This never throws.
 */
export async function evaluateVisualCheck({run,window,frame,app,ui,question,region,options,timeoutMs=1500,signal,env=process.env,decider}={}) {
  const start=performance.now()
  const none=(reason,{confidence=0,source='none',ms=Math.round(performance.now()-start)}={})=>
    ({ok:null,value:null,confidence,source,ms,reason})
  if(!cloudDecideEnabled(env) || !appAllowedForCloud(app,env)) return none('cloud-disabled',{ms:0})
  try {
    if(signal?.aborted) return none('cancelled')
    const ask=typeof question==='string'?question.trim():''
    const choices=options===undefined?undefined:choicesOf(options)
    if(typeof run!=='function' || !int(window,1) || frame!==undefined && !int(frame,1) || !int(timeoutMs,1) || timeoutMs>30000 ||
      !literal(ask,320) || options!==undefined && !choices) return none('invalid-input')
    if(!Array.isArray(region) || region.length!==4 || !Array.from(region).every(n=>int(n,0)) ||
      region[2]<16 || region[3]<16 || !withinCloudCap(region[2],region[3])) return none('invalid-region')
    const relaxed=relaxedMode(env)
    if(!relaxed && ([ask,...(choices??[]).flatMap(o=>[o.when,String(o.id)])].some(sensitive) ||
      choices?.some(o=>bareCode(o.when)))) return none('sensitive-text')

    const [x,y,w,h]=region, place=[x,y,w,h]
    let guarded=[]
    const covers=area=>guarded.some(box=>!box || overlaps(box,area))
    if(!relaxed) {
      // A scan that is cut or late can miss the one field that matters.
      if(!Array.isArray(ui?.controls) || ['error','partial','timedOut','visibleCut','changed','stale','truncated'].some(k=>ui[k]) ||
        ui.window!==undefined && ui.window!==window || !Array.from(ui.controls).every(c=>c && typeof c==='object')) return none('ui-unavailable')
      guarded=ui.controls.filter(c=>c.offscreen!==true && isProtected(c)).map(c=>rectOf(c.rect??c.bounds??c))
      // Test the plain numbers now, and the true place on screen after the capture.
      if(ui.hasPassword || covers({x,y,w,h})) return none('protected-region')
    }

    let r
    try { r=await run({op:'peek',window,...(frame?{frame}:{}),region:[x,y,w,h],max:captureMax,...(!relaxed && {strict:true})}) }
    catch { /* Reported below, without the details of the exception. */ }
    if(signal?.aborted) return none('cancelled')
    const peek=r?.peek
    // After a reset, even one that ended well, the pixels and the scan can differ.
    if([r,peek].some(o=>o?.displayReset || o?.displayRecovered)) return none('display-reset')
    if(!peek?.data || r.error || r.skipped || r.stopped || peek.error || peek.window!==window) return none('capture-failed')
    if(!relaxed && peek.strict!==true) return none('unverified-capture')
    let image
    try { image=frameOf(peek.data) } catch { return none('invalid-crop') }
    if(!image.cloudSize) return none('invalid-crop')
    if(!relaxed && !shows(peek,image,place,frame!==undefined)) return none('crop-mismatch')

    if(!relaxed) {
      // This is the text of the very pixels that would be sent. No text is a fact
      // only if the reader finished. An error or a cut reading never counts as one.
      const {ocr}=peek
      if(!Array.isArray(ocr?.lines) || ocr.partial || ocr.timedOut || ocr.error ||
        !Array.from(ocr.lines).every(line=>typeof line?.text==='string')) return none('unverified-text')
      const {texts,order,all}=readings(ocr.lines)
      if(all.some(sensitive) || mostlyCode(texts) || mostlyCode(order)) return none('sensitive-text')
      if(guarded.length) {
        const screen=screenOf(peek,place,frame!==undefined)
        if(!screen || covers(screen)) return none('protected-region')
      }
    }

    // A letter stands for each option, so an id is never sent.
    const items=choices?.map((o,i)=>({id:letters[i],when:o.when}))
    const {check}=typeof decider==='function'?{check:decider}:decider??deciderFor(env)
    const result=await check({image:image.image,region:place,
      questions:[{id:'check',ask,kind:items?'choice':'bool',...(items && {options:items})}],
      tier:'cloud',allowCloud:true,budgetMs:timeoutMs,signal})
    if(signal?.aborted) return none('cancelled')
    const answer=result?.answers?.[0], score=answer?.confidence
    const confidence=Number.isFinite(score) && score>=0 && score<=1?score:0
    if(answer?.source!=='cloud') return none(answer?.reason??'unavailable')
    const value=items?choices[letters.indexOf(answer.value)]?.id:answer.value
    if(!confidence || (items?value===undefined:typeof value!=='boolean'))
      return none(answer.reason??'unknown',{confidence,source:'cloud'})
    return {ok:items?true:value,value,confidence,source:'cloud',ms:Math.round(performance.now()-start)}
  } catch { return none(signal?.aborted?'cancelled':'unavailable') }
}

// Check the label before truncation or adding coordinates. A center can locate
// an option but only a contained box in image pixels can vouch for its text.
function describe(c,region,relaxed) {
  const labels=typeof c==='string'?[c]:[c?.when,c?.label,c?.name,c?.text].filter(v=>v!=null).map(String)
  const raw=labels[0]??''
  if(!relaxed && labels.some(t=>sensitive(t) || bareCode(t))) return null
  const text=sanitizeText(raw,typeof c==='string'?200:140,false)
  if(!relaxed && text!==raw && (sensitive(text) || bareCode(text))) return null
  const [x,y,w,h]=region
  const box=rectOf(c?.rect??c?.bounds??c)
  const at=box?[box.x+box.w/2,box.y+box.h/2]:[c?.x,c?.y]
  const [left,top]=[(at[0]-x)/w,(at[1]-y)/h]
  const placed=c?.control===undefined && [left,top].every(n=>n>=0 && n<=1)
  // A UIA row has a control ID and coordinates in a different space.
  const named=relaxed || placed && box && contains({x,y,w,h},box)
  return [named && text,placed && 'centered '+Math.round(left*100)+'% from the left and '+Math.round(top*100)+'% from the top of the image']
    .filter(Boolean).join(', ')
}

/**
 * Pick the one of 2 to 16 look-alike candidates that the question describes. A
 * candidate is {id or mark, name, rect or x and y}, with pixels in the same space
 * as the region. Only relaxed mode accepts labels alone. The result adds the
 * index of the pick. Its value is the candidate's own id, its mark, its label,
 * or else its letter from A to P.
 */
export async function chooseCandidate({run,window,frame,app,ui,ask,candidates,region,timeoutMs=1500,signal,env=process.env,decider}={}) {
  const rows=Array.isArray(candidates)?Array.from(candidates):[]
  const relaxed=relaxedMode(env)
  const options=rows.map((c,i)=>({id:letters[i],when:describe(c,Array.isArray(region)?region:[],relaxed)}))
  if(options.some(o=>o.when===null) && !signal?.aborted && cloudDecideEnabled(env) && appAllowedForCloud(app,env))
    return {ok:null,value:null,confidence:0,source:'none',ms:0,reason:'sensitive-text'}
  const result=await evaluateVisualCheck({run,window,frame,app,ui,question:ask,region,options,timeoutMs,signal,env,decider})
  if(result.ok!==true) return result
  const index=letters.indexOf(result.value), pick=rows[index]
  return {...result,value:typeof pick==='string'?pick:pick?.id??pick?.mark??result.value,index}
}
