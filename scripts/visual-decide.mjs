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
  if(![x,y,w,h].every(Number.isFinite)) return
  return Number.isFinite(x+w) && Number.isFinite(y+h) && x+w>x && y+h>y ? {x,y,w,h} : undefined
}
const overlaps=(a,b)=>a.x<b.x+b.w && b.x<a.x+a.w && a.y<b.y+b.h && b.y<a.y+a.h
const contains=(a,b,pad=0)=>b.x>=a.x-pad && b.y>=a.y-pad && b.x+b.w<=a.x+a.w+pad && b.y+b.h<=a.y+a.h+pad

// A field can hold a secret under a label that is ordinary on a button.
function isProtected(c) {
  const labels=[c.name,c.label,c.ariaLabel,c.hint,c.placeholder,c.context,c.description,c.inputType]
  const editable=c.type==='Edit' || c.type==='ComboBox' || c.writable
  return c.password || c.isPassword || c.hasPassword || typeof c.type==='string' && /password/i.test(c.type) ||
    c.sensitive || c.isSensitive || c.protected ||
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
  return ocr.lines.map(line=>rectOf(line?.bounds)).every(box=>!box || contains(at,box,2)) ? at : undefined
}

// The native side reads and encodes one capture of exactly this region. Allow one
// pixel of rounding, and never an image of another size or shape.
const captureMax=1024
function encodedSize(w,h) {
  const scale=Math.min(1,captureMax/Math.max(w,h))
  return [w,h].map(n=>Math.max(1,Math.round(n*scale)))
}
const reset=o=>o?.displayReset || o?.displayRecovered
const incomplete=o=>o?.ok===false || o?.complete===false || o?.timeout===true ||
  ['error','failed','partial','timedOut','cut','visibleCut','offscreenCut','changed','stale','truncated'].some(k=>o?.[k])
const refused=reason=>({ok:false,reason})
const labelsOf=c=>typeof c==='object' && c!==null ?
  [c.when,c.label,c.name,c.text,c.id,c.mark].filter(v=>v!=null).map(String) : [String(c)]
const sensitiveLabel=(text,strict)=>sensitive(text) || strict && bareCode(text)

// Do this part before even requesting pixels. Check it again with the capture
// so an intervening change to the scan cannot remove a veto.
function checkRequest({ui,question,options,region,window,strict,requireUi}) {
  if(reset(ui)) return refused('display-reset')
  if(!int(window,1)) return refused('capture-failed')
  if(!Array.isArray(region) || region.length!==4 || !Array.from(region).every(n=>int(n,0)) ||
    region[2]<16 || region[3]<16 || !withinCloudCap(region[2],region[3])) return refused('invalid-region')
  if(typeof strict!=='boolean' || typeof requireUi!=='boolean' || typeof question!=='string' ||
    options!=null && !Array.isArray(options)) return refused('invalid-input')
  if(sensitiveLabel(question,strict) || options?.some(o=>labelsOf(o).some(t=>sensitiveLabel(t,strict)))) return refused('sensitive-text')
  const controls=Array.isArray(ui?.controls)?Array.from(ui.controls):null
  const row=c=>c && typeof c==='object' && !Array.isArray(c)
  if(ui?.window!==undefined && ui.window!==window || strict && requireUi &&
    (!controls || incomplete(ui) || !controls.every(row))) return refused('ui-unavailable')
  const guarded=(controls??[]).filter(c=>row(c) && c.offscreen!==true && isProtected(c)).map(c=>rectOf(c.rect??c.bounds??c))
  const covers=area=>guarded.some(box=>!box || !area || overlaps(box,area))
  if(ui?.hasPassword || covers(rectOf(region))) return refused('protected-region')
  return {ok:true,covers:guarded.length ? covers : null}
}

/**
 * Screen one native peek before inference, independently of model selection,
 * credentials and app policy. expectedSize is the expected encoded [width,height]
 * (or {width,height}) for a frame whose pixels may map to a larger screen area.
 * Relaxed captures may lack UIA, OCR and source metadata. Known secrets still veto.
 */
export function checkVisualPrivacy({ui=null,peek=null,question='',options=null,region=null,window=null,
  strict=true,requireUi=true,expectedSize=null}={}) {
  if(reset(peek) || reset(peek?.ocr)) return refused('display-reset')
  const request=checkRequest({ui,question,options,region,window,strict,requireUi})
  if(!request.ok) return request
  if(!peek?.data || peek.error || peek.skipped || peek.stopped || peek.window!==window) return refused('capture-failed')
  if(peek.hasPassword || peek.ocr?.hasPassword) return refused('protected-region')
  if(strict && peek.strict!==true) return refused('unverified-capture')
  let image
  try { image=frameOf(peek.data) } catch { return refused('invalid-crop') }
  if(!image.cloudSize) return refused('invalid-crop')
  const [x,y,w,h]=region, {source:from,ocr,width,height}=peek
  if((strict || from!=null) && !(from?.x===x && from.y===y && from.w===w && from.h===h)) return refused('crop-mismatch')
  const scaled=expectedSize!=null, at=scaled && rectOf(ocr?.bounds)
  const [sw,sh]=at && sameShape(at,w,h) ? [at.w,at.h] : [w,h]
  const matches=([ew,eh])=>int(ew,1) && int(eh,1) && Math.abs(width-ew)<=1 && Math.abs(height-eh)<=1
  if(image.width!==width || image.height!==height || !withinCloudCap(sw,sh) || !matches(encodedSize(sw,sh)) ||
    scaled && !matches(Array.isArray(expectedSize)?expectedSize:[expectedSize.width??expectedSize.w,expectedSize.height??expectedSize.h]))
    return refused('crop-mismatch')

  // Only a finished reading can establish that the captured pixels contain no text.
  const lines=Array.isArray(ocr?.lines)?Array.from(ocr.lines):null
  const readable=line=>typeof line?.text==='string'
  if(strict && (!lines || incomplete(ocr) || !lines.every(line=>readable(line) && !incomplete(line)))) return refused('unverified-text')
  const {texts,order,all}=readings(strict?lines:(lines??[]).filter(readable))
  if(all.some(sensitive) || mostlyCode(texts) || mostlyCode(order)) return refused('sensitive-text')
  if(request.covers?.(lines && screenOf(peek,region,scaled))) return refused('protected-region')
  return {ok:true,reason:null,ocrText:texts.join('\n')}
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
    const strict=!relaxedMode(env), place=Array.isArray(region)?[...region]:null
    const privacy={ui,question:ask,options,region:place,window,strict,requireUi:true}
    const before=checkRequest(privacy)
    if(!before.ok) return none(before.reason)
    let r
    try { r=await run({op:'peek',window,...(frame?{frame}:{}),region:[...place],max:captureMax,...(strict && {strict:true})}) }
    catch { /* Reported below, without the details of the exception. */ }
    if(signal?.aborted) return none('cancelled')
    const peek=r?.peek && {...r.peek}
    // After a reset, even one that ended well, the pixels and the scan can differ.
    if(reset(r) || reset(peek)) return none('display-reset')
    if(r?.error || r?.skipped || r?.stopped) return none('capture-failed')
    const at=frame && rectOf(peek?.ocr?.bounds)
    const expectedSize=at && sameShape(at,place[2],place[3]) ? encodedSize(at.w,at.h) : null
    const checked=checkVisualPrivacy({...privacy,peek,expectedSize})
    if(!checked.ok) return none(checked.reason)

    // A letter stands for each option, so an id is never sent.
    const items=choices?.map((o,i)=>({id:letters[i],when:o.when}))
    const {check}=typeof decider==='function'?{check:decider}:decider??deciderFor(env)
    const result=await check({image:Buffer.from(peek.data?.data??peek.data,'base64'),region:place,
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
  const raw=typeof c==='string'?c:String(c?.when??c?.label??c?.name??c?.text??'')
  if(labelsOf(c).some(t=>sensitiveLabel(t,!relaxed))) return null
  const text=sanitizeText(raw,typeof c==='string'?200:140,false)
  if(text!==raw && sensitiveLabel(text,!relaxed)) return null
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
