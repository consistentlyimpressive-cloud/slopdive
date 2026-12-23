import {createHash,randomUUID} from 'node:crypto'
import {closeSync,fstatSync,lstatSync,mkdirSync,openSync,readFileSync,realpathSync,renameSync,unlinkSync,writeFileSync} from 'node:fs'
import {dirname,relative,resolve as absolute} from 'node:path'
import {protectedValue} from './web-surface.mjs'

// Bounded promotion cache, process-local unless a caller names a store file.
// Never retain the source macro or metadata.
const cache=new Map(), capacity=128, maxStoreBytes=2*1024*1024
// The most steps that one macro takes, so also the most that one workflow replays.
export const maxSteps=64
const fromDisk=new Set() // IDs loaded from a store and not verified again in this process.
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
const volatile=new Set(['verified','ok','params','values','timestamp','promoteAfter'])
// Start cold when the classification of a locked step changes.
const keyVersion=2
// Version 3 of the file adds structural bindings. A version 2 file still loads.
export const storeVersion=3
const key=meta=>digest([keyVersion,Object.entries(meta).filter(([k])=>!volatile.has(k)).sort()])
function remember(id,entry) {
  cache.set(id,entry)
  if(cache.size<=capacity) return
  const oldest=cache.keys().next().value
  cache.delete(oldest)
  fromDisk.delete(oldest)
}
const commit=/\b(?:place[\s-]*(?:an?[\s-]*)?order|confirm[\s-]*(?:order|pay(?:ment)?)|buy|purchase|pay|send|delete|remove|purge|transfer|submit|check[\s-]*out|publish|withdraw|donate|charge|authorize|erase|destroy|uninstall|post|share)(?:now)?\b|\u{1f5d1}/iu
// OCR confuses 1, l, i and I, reads O as 0, and can lose or add a space. Compare
// such text in one blurred spelling, so "De1ete" and "PlaceOrder" stay commits.
const blur=text=>text.toLowerCase().replace(/[1i|]/g,'l').replace(/0/g,'o')
const blurred=new RegExp(commit.source.replaceAll('i','l'),'iu')
const joined=new RegExp('^(?:'+blurred.source.replaceAll('\\b','')+')$|place(?:an?)?order|conflrmorder','iu')
export function isCommitText(name) {
  const text=String(name??'').normalize('NFKC').replace(/\p{Cf}/gu,'').replace(/[_\p{Pd}]/gu,'-')
  if(commit.test(text)) return true
  const words=text.replace(/([a-z0-9])([A-Z])/g,'$1 $2').replace(/([A-Z])([A-Z][a-z])/g,'$1 $2')
  const folded=blur(text)
  return blurred.test(folded) || words!==text && blurred.test(blur(words)) || joined.test(folded.replace(/[\s-]+/g,''))
}
// Keep the original public name as an alias.
export {isCommitText as isCommit}
// Reading a commit label is safe. Only a click can commit.
const reads=new Set(['assert','waitFor'])
// A visual check, or a step that waits on one, rests on a model's reading of
// pixels. It never proves a commit and never becomes part of a replay.
export const usesVisual=s=>[s,s?.when?.check??s?.when,s?.repeat?.until,s?.test,...Array.isArray(s?.checks)?s.checks:[]].some(c=>c?.type==='visual')
// Every commit needs an assertion between itself and a neighbouring commit. Its
// value is always a parameter, so the caller states the expected result.
export function commitsGuarded(steps) {
  let asserted=false,pending=false
  for(const s of steps) {
    if(s.op==='assert') { if(!usesVisual(s)) { asserted=true; pending=false } }
    else if(s.op==='click' && [s.target??s.name].flat().some(isCommitText)) {
      if(pending) return false
      pending=!asserted
      asserted=false
    }
  }
  return !pending
}
// Diagnostics for a warm replay: {hit,name,steps,tier}. The tier is memory or
// disk. Not enumerable, so a tag never changes an entry, a step list or a store.
const tag=(target,meta)=>Object.defineProperty(target,'jitMeta',{value:Object.freeze({hit:true,...meta})})
export const jitHit=target=>target?.jitMeta
const formats=new Set(['card16','expiry','phoneUS','dateDMY','dateMDY'])
const ops=new Set(['click','fill','select','toggle','fillForm','assert','waitFor','navigate','type'])
const slotFields={fill:'value',type:'text',select:'option',toggle:'desired',assert:'value',navigate:'url'}
const checks=new Set(['titleIncludes','controlExists','controlAbsent','fieldEquals','anyTextIncludes','textNear'])
const unsafe=c=>c.password || c.isPassword || c.sensitive || c.isSensitive || c.protected || c.hasPassword ||
  c.redacted || c.isRedacted || c.value==='[redacted]' ||
  c.disabled || c.enabled===false || c.truncated || c.stale || c.changed || c.coordinateOnly || /password/i.test(c.inputType)
const rolePattern=/^(?:button|splitbutton|radiobutton|checkbox|edit|textbox|input|combobox|listitem|menuitem|tabitem|hyperlink|link|document|text)$/i
const card=/\d(?:[\s-]?\d){12,18}/
// Cards, phone and account numbers, and email addresses are never static labels.
const personal=/\d(?:[\s().,_/·-]*\d){6,}|[^\s@]+@[^\s@]+\.[^\s@]+/
// CVCs, one-time codes, expiries, API keys and labelled passwords. A match only
// means that the workflow is not learned.
const secretLike=/^\s*(?:\d{3,8}|\d{1,2}\s*[/-]\s*\d{2,4})\s*$|\b(?:[spr]k[-_]|gh[opsu]_|xox[a-z]-|AKIA|eyJ)[\w-]{8,}|(?=[\w+/=-]*\d)(?=[\w+/=-]*[a-z])[\w+/=-]{20,}|\b(?:password|passcode|pin|otp|token|secret|api[\s_-]?key|bearer)\s*[:=]\s*\S/i
// A code inside a longer label, such as "Use code 482 913" or "Visa ending in 4242".
const codeLike=/(?<!\d)(?:\d{5,8}|\d{3}[ -]\d{3})(?!\d)|\b(?:code|otp|pin|cvc|cvv|csc|passcode|password|token|key)\b\W{0,3}(?:is\W{1,3})?(?=[\w-]*\d)[\w-]{3,}|(?:\bend(?:s|ing)(?: in| with)?|[*x•●·]{2,})\s?\d{3,4}\b/i
// Look through invisible characters, other digit scripts and typographic dashes.
const visible=x=>x.normalize('NFKC').replace(/\p{Cf}/gu,'').replace(/\p{Nd}/gu,d=>d>='0' && d<='9'?d:'0').replace(/\p{Pd}/gu,'-')
const secretText=t=>personal.test(t) || secretLike.test(t)
const confidential=x=>secretText(visible(x))
// Check every literal, including generated slot keys and labels read from disk.
// A navigation URL belongs in the caller's parameters, never in a template.
const urlLike=/\/\/|\b(?:https?|file|ftp|mailto|data|javascript|blob):|\bwww\.|\b[\w-]+(?:\.[\w-]+)+[/:#]|\b[\w-]+\.(?:com|net|org|io|dev|app|test|example|invalid|local|edu|gov|co\.uk)\b/i
const queryLike=/\?\S|[^\s=]\s*=\s*\S|%(?:25)*(?:3f|3d|2f|3a)/i
const credentialLike=/\b(?:bearer\s+\S+|(?:access[_ -]?token|refresh[_ -]?token|session(?:[_ -]?id)?|client[_ -]?secret|authorization|cookie)\s*[:=]\s*\S)|\b[a-f\d]{32,}\b/i
function staticLabel(x) {
  if(typeof x!=='string' || !x.trim() || x.length>320 || /[\x00-\x1f]|\$\{/.test(x)) return false
  const t=visible(x)
  return !secretText(t) && !codeLike.test(t) && !urlLike.test(t) && !queryLike.test(t) && !credentialLike.test(t)
}
// A name reaches the store only inside a hash, but a short hash is easy to reverse.
export const safeJitName=x=>typeof x==='string' && /^[\w.-]{1,64}$/.test(x) && !confidential(x)
const selectorFields=['name','automationId','landmark']
const hashed=/^[0-9a-f]{40,64}$/
const aidHash=raw=>createHash('sha256').update('slop-jit-aid-v2:').update(raw).digest('hex')
const fingerprint=(hit,field)=>typeof hit[field]==='string' && hit[field] ?
  (field==='automationId'?aidHash:digest)(hit[field]) : undefined
const same=(hit,field,hash)=>!hash || fingerprint(hit,field)===hash
// The store key is a hash of the identity, so it must not hold anything confidential.
const factsOf=meta=>Object.entries(meta).filter(([k])=>!volatile.has(k))
const privateFacts=facts=>card.test(visible(JSON.stringify(facts))) ||
  facts.some(([,v])=>v!=null && !hashed.test(v) && confidential(typeof v==='string'?v:JSON.stringify(v)??''))

// promoteAfter:1 promotes the first verified run. The default needs two identical runs.
export function recordVerifiedMacro(meta,steps,bound=[],{promoteAfter=meta?.promoteAfter??2}={}) {
  if(meta?.verified!==true || meta.ok===false || meta.unverified || !Array.isArray(steps) || !steps.length ||
    steps.length>maxSteps || !Array.isArray(bound) || !Number.isSafeInteger(promoteAfter) || promoteAfter<1) return null
  // Only caller-supplied static labels may enter the template in clear text.
  // Provider names, automation IDs and landmarks can echo form values.
  const values=new Set(), entered=new Set()
  for(const s of steps) {
    if(!s || typeof s!=='object' || usesVisual(s)) return null
    for(const v of [s.value,s.text,s.option,s.url,...Object.values(s.fields??{})]) {
      const raw=v?.value??v
      if(typeof raw!=='string' || !raw) continue
      values.add(raw)
      if(['fill','type','select','fillForm'].includes(s.op)) entered.add(raw.toLowerCase())
    }
  }
  // Even a hash can reveal a short value, so an echo rejects the whole macro.
  const contains=(text,v)=>v.length>=(/^\d+$/.test(v)?3:4) && text.includes(v)
  const needles=[...values].map(v=>v.toLowerCase())
  const echoes=x=>typeof x==='string' && needles.some(v=>v===x.toLowerCase() || contains(x.toLowerCase(),v))
  const safeLabel=x=>staticLabel(x) && !echoes(x)
  // An identity that carries an entered value could never match another run.
  const facts=factsOf(meta), identity=JSON.stringify(facts)
  if(privateFacts(facts) ||
    [...entered].some(v=>contains(identity.toLowerCase(),JSON.stringify(v).slice(1,-1)))) return null
  const template=[],keys=new Set(['controls'])
  // A label reused by a later step needs its own value, never the first one.
  const slot=(i,key,field,rest)=>{
    const unique=keys.has(key) || /^step\d/.test(key)?'step'+i+(field===key?'.'+field:''):key
    keys.add(unique)
    return {field,...(unique!==field && {key:unique}),...rest}
  }
  for(const [i,s] of steps.entries()) {
    if(!ops.has(s.op) ||
      s.when || s.repeat || s.visual || s.control || s.optional || s.verify===false || s.replace===false || s.enter ||
      s.button && s.button!=='left' || s.count>1 || s.double || s.hold || s.absent || s.title || s.frame || unsafe(s)) return null
    const hits=bound.filter(b=>b?.step===i)
    // A label that was only seen on screen has no control to bind to again.
    if(hits.some(h=>unsafe(h) || h.source || h.type!=null && !(typeof h.type==='string' && rolePattern.test(h.type)) ||
      !isHash(h.automationId) && h.automationId && !staticLabel(h.automationId) ||
      [h.landmark,h.actual].some(x=>x && !staticLabel(x)) ||
      echoes(h.automationId) || echoes(h.landmark))) return null
    const hit=s.op==='fillForm'?{}:hits[0]??{}
    const name=s.target??s.name
    if(name!=null && !safeLabel(name) || s.op==='assert' && s.name!=null && !safeLabel(s.name)) return null
    const locked=!reads.has(s.op) && (isCommitText(name) || isCommitText(hit.actual))
    if(locked && (s.op!=='click' || s.visualFallback || !name || hit.actual!=null && hit.actual!==name)) return null
    const role=s.role??(s.op==='assert'?undefined:s.type)
    if(role!=null && (typeof role!=='string' || !rolePattern.test(role))) return null
    const selector={type:hit.type??undefined,automationId:fingerprint(hit,'automationId'),landmark:fingerprint(hit,'landmark')}
    const step={op:s.op}
    if(role) step.role=role
    if(s.format!=null) {
      if(!formats.has(s.format)) return null
      step.format=s.format
    }
    if(s.op==='assert') {
      if(!checks.has(s.type)) return null
      step.type=s.type
      if(s.name) step.name=s.name
    } else if(name) {
      step.target=name
      // waitFor accepts part of a label. Keep that, or a replay could never match.
      if(s.op!=='waitFor' || s.exact===true) step.exact=true
    }
    else if(['click','fill','toggle','select','waitFor'].includes(s.op)) return null
    if(s.ms!==undefined) {
      if(!Number.isSafeInteger(s.ms) || s.ms<1 || s.ms>300000) return null
      step.ms=s.ms
    }
    for(const flag of ['multiline','newTab','visualFallback']) if(typeof s[flag]==='boolean') step[flag]=s[flag]
    const slots=[]
    if(s.op==='fillForm') {
      if(!s.fields || Array.isArray(s.fields) || !Object.keys(s.fields).length) return null
      for(const [field,v] of Object.entries(s.fields)) {
        if(!safeLabel(field) || isCommitText(field) || v?.format!=null && !formats.has(v.format) ||
          !['boolean','string'].includes(typeof (v?.value??v))) return null
        const row=hits.find(h=>h.requested===field)
        if(row && (isCommitText(row.actual) || echoes(row.actual))) return null
        const selector=row && Object.fromEntries([['type',row.type],['name',fingerprint(row,'actual')],
          ['automationId',fingerprint(row,'automationId')],['landmark',fingerprint(row,'landmark')]].filter(([,v])=>v))
        slots.push(slot(i,field,field,{format:v?.format,boolean:typeof v==='boolean',...(selector && {selector})}))
      }
    } else {
      const field=slotFields[s.op]
      if(field) slots.push(slot(i,s.op==='assert'?'step'+i:name??'step'+i,field,{boolean:s.op==='toggle'}))
    }
    if(slots.some(x=>x.key!==undefined && !staticLabel(x.key))) return null
    template.push({step,selector,locked,slots})
  }
  const id=key(meta),prior=cache.get(id)
  const repeated=!!prior && digest(prior.template)===digest(template), runs=repeated?prior.runs+1:1
  const entry={template,runs,promoted:runs>=promoteAfter || repeated && prior.promoted}
  cache.delete(id)
  fromDisk.delete(id)
  remember(id,entry)
  return structuredClone(entry)
}

export function lookupCompiledMacro(meta) {
  const id=key(meta),entry=cache.get(id)
  if(!entry?.promoted) return null
  const name=meta.id??meta.name
  return tag(structuredClone(entry),{name:safeJitName(name)?name:'unnamed',
    steps:entry.template.length,tier:fromDisk.has(id)?'disk':'memory'})
}

function resolve(step,selector,locked,controls) {
  const pool=controls.filter(c=>c && !unsafe(c) && typeof c.name==='string' && c.name.trim() &&
    (!selector.type || selector.type===c.type) && same(c,'landmark',selector.landmark))
  const exact=pool.filter(c=>selector.name?same(c,'name',selector.name):c.name===step.target)
  const matches=exact.filter(c=>same(c,'automationId',selector.automationId))
  // A conflicting exact name vetoes recovery by ID. Only a unique, scoped
  // automation ID can recover a renamed non-commit control.
  const hits=!locked && !exact.length && selector.automationId ?
    pool.filter(c=>same(c,'automationId',selector.automationId)) : matches
  if(hits.length!==1 || locked && exact.length!==1 || !locked && isCommitText(hits[0].name))
    throw Error('Unsafe workflow binding')
  return hits[0]
}

export function instantiateCompiledMacro(entry,params={}) {
  if(!entry?.promoted) throw Error('Workflow not promoted')
  if(params.controls!==undefined && !Array.isArray(params.controls)) throw Error('Invalid workflow controls')
  const steps=entry.template.map(({step,selector,locked,slots},i)=>{
    const result={...step}
    if(step.op==='fillForm') result.fields=Object.create(null)
    for(const {field,key=field,format,boolean,selector} of slots) {
      const override='step'+i+(result.fields?'.'+field:'')
      const source=Object.hasOwn(params,override)?override:key
      if(!Object.hasOwn(params,source)) throw Error('Missing parameter '+key)
      const value=params[source]
      if(typeof value!==(boolean?'boolean':'string')) throw Error('Invalid parameter '+key)
      if(result.fields) {
        // A recorded control must still be the same one. Bind to its exact label.
        const label=selector && params.controls!==undefined?resolve({target:field},selector,false,params.controls).name:field
        if(Object.hasOwn(result.fields,label)) throw Error('Unsafe workflow binding')
        result.fields[label]=format?{value,format}:value
      } else result[field]=value
    }
    // The control that waitFor expects need not exist yet.
    if(step.target && step.op!=='waitFor' && params.controls!==undefined) {
      const hit=resolve(step,selector,locked || isCommitText(step.target),params.controls)
      result.target=hit.name
      if(hit.control) result.control=hit.control
    }
    return result
  })
  const {name='unnamed',tier='memory'}=jitHit(entry)??{}
  return tag(steps,{name,steps:steps.length,tier})
}

// Structural evidence. Beside the labels of a workflow, remember what each control
// was: its role, a hash of its automation ID, the scope and the label that the
// caller used. It is only a hint for a control that was renamed since. It never
// holds a value, a private field, a URL or a commit, and it never adds a step.
const structures=new Map(), scopes=new Set(['page','window'])
const roleAliases={textbox:'edit',input:'edit',link:'hyperlink'}
const roleOf=x=>typeof x==='string' && rolePattern.test(x.trim()) ? roleAliases[x.trim().toLowerCase()]??x.trim().toLowerCase() : undefined
const plain=x=>visible(x).trim().replace(/\s+/g,' ').toLowerCase()
const privateName=/\b(?:pass\s?(?:word|code|phrase|key)s?|pwd|pin|otp|cv[cv]2?|csc|ssn|secrets?|tokens?|cards?|codes?|cardnumber|securitycode|verificationcode|auth|credentials?|api\s?key)\b/i
// A framework can hand such an ID to another control on the next load.
const generatedId=/^:|:$|:r[\da-z]+:|^(?:ember|react|radix|headlessui|mui)[-:_]?|[\da-f]{8}-[\da-f]{4}|\d{4,}/i
const words=x=>x.replace(/([a-z\d])([A-Z])/g,'$1 $2').replace(/([A-Z])([A-Z][a-z])/g,'$1 $2').replace(/[\s_.-]+/g,' ')
function publicName(x) {
  if(!staticLabel(x) || isCommitText(x)) return false
  const name=words(visible(x))
  // protectedValue includes the shared private, auth and financial field rules.
  return !privateName.test(name) && !protectedValue({name}) && !isCommitText(name)
}
const publicId=x=>isHash(x) || typeof x==='string' && x.length<=256 && publicName(x) && !generatedId.test(x)
const publicControl=c=>!unsafe(c) && !c.source && !c.offscreen && !c.partial && !protectedValue(c) &&
  [c.name,c.label,c.ariaLabel,c.hint,c.placeholder,c.context,c.description,c.inputType].every(x=>x==null || x==='' || publicName(x))
const bindingFields=({step,role,scope,label,alias})=>role!==undefined && role===roleOf(role) &&
  Number.isSafeInteger(step) && step>=0 && step<maxSteps && (scope===undefined || scopes.has(scope)) &&
  publicName(label) && (alias===undefined || publicName(alias))

// Raw evidence and stored bindings have distinct shapes. Even an opaque ID
// consisting of exactly 64 hex digits must pass through the same hash.
export function structuralBinding(evidence) {
  if(!evidence || typeof evidence!=='object' || !publicControl(evidence)) return null
  const {step=0,scope,label,alias,automationId}=evidence, role=roleOf(evidence.role??evidence.type)
  if(!bindingFields({step,role,scope,label,alias}) || !publicId(automationId)) return null
  return {step,role,automationIdHash:aidHash(automationId),...(scope && {scope}),label,
    ...(alias!==undefined && plain(alias)!==plain(label) && {alias})}
}
const validBinding=b=>only(b,'step','role','automationIdHash','scope','label','alias') &&
  isHash(b.automationIdHash) && bindingFields(b) && (b.alias===undefined || plain(b.alias)!==plain(b.label))
const validStructure=e=>only(e,'bindings','runs','promoted') && isBoolean(e.promoted) && Number.isSafeInteger(e.runs) && e.runs>0 &&
  Array.isArray(e.bindings) && e.bindings.length>0 && e.bindings.length<=maxSteps && e.bindings.every(validBinding)
function rememberStructure(id,entry) {
  structures.delete(id)
  structures.set(id,entry)
  if(structures.size>capacity) structures.delete(structures.keys().next().value)
}
// Unsafe evidence is dropped, not stored. Two clean runs with the same evidence promote it.
export function recordBindings(meta,evidence=[],{promoteAfter=2}={}) {
  if(meta?.verified!==true || meta.ok===false || meta.unverified || !Array.isArray(evidence) || evidence.length>maxSteps*40 ||
    !Number.isSafeInteger(promoteAfter) || promoteAfter<1 || privateFacts(factsOf(meta))) return null
  const bindings=evidence.map(structuralBinding).filter(Boolean).slice(0,maxSteps)
  if(!bindings.length) return null
  const id=key(meta), prior=structures.get(id), repeated=!!prior && digest(prior.bindings)===digest(bindings)
  const runs=repeated?prior.runs+1:1, entry={bindings,runs,promoted:runs>=promoteAfter || repeated && prior.promoted}
  rememberStructure(id,entry)
  return structuredClone(entry)
}
export function lookupBindings(meta) {
  const entry=structures.get(key(meta))
  return entry?.promoted ? structuredClone(entry.bindings) : null
}
// Find the control that a binding described, after its label changed. The automation ID
// and the role must match exactly one control. Any doubt returns null: a rival that still
// has the old label, a private, disabled or unnamed control, another scope, or a commit
// on either side. The result is one of the given controls, never a guess.
export function healBinding(binding,controls,{scope,partial}={}) {
  const known=validBinding(binding)?binding:structuralBinding(binding)
  if(!known || !Array.isArray(controls) || partial || controls.partial || known.scope && scope && known.scope!==scope) return null
  // Count before checking eligibility. A disabled or stale duplicate is still
  // evidence that an automation ID or the original label is ambiguous.
  const rows=Array.from(controls), role=c=>roleOf(c.type??c.role)
  if(rows.some(c=>!c || typeof c!=='object' || c.partial)) return null
  const hits=rows.filter(c=>typeof c.automationId==='string' && aidHash(c.automationId)===known.automationIdHash)
  const [hit]=hits
  const expectedScope=known.scope??scope
  if(hits.length!==1 || role(hit)!==known.role || !publicControl(hit) || !publicId(hit.automationId) ||
    expectedScope && hit.scope && hit.scope!==expectedScope || !hit.name) return null
  const labels=[known.label,known.alias].filter(Boolean).map(plain)
  if(rows.some(c=>c!==hit && role(c)===known.role && [c.name,c.label].some(x=>typeof x==='string' && labels.includes(plain(x))))) return null
  return hit
}

// Optional disk store. It holds labels, parameter names and SHA-256 selector
// fingerprints, never a value. Files are untrusted: accept only a shape that
// recordVerifiedMacro can produce, recompute every commit lock, and require an
// assertion for each commit.
const only=(o,...allowed)=>!!o && typeof o==='object' && !Array.isArray(o) && Object.keys(o).every(k=>allowed.includes(k))
const optional=(x,test)=>x===undefined || test(x)
const isRole=x=>typeof x==='string' && rolePattern.test(x)
const isHash=x=>typeof x==='string' && /^[0-9a-f]{64}$/.test(x)
const isBoolean=x=>typeof x==='boolean'
const validSelector=s=>only(s,'type',...selectorFields) && optional(s.type,isRole) && selectorFields.every(k=>optional(s[k],isHash))
function validStep(row) {
  if(!only(row,'step','selector','locked','slots') || !Array.isArray(row.slots) || !validSelector(row.selector)) return false
  const {step:s,slots}=row
  if(!only(s,'op','role','format','type','name','target','exact','ms','multiline','newTab','visualFallback') || !ops.has(s.op)) return false
  const name=s.target??s.name, form=s.op==='fillForm', field=slotFields[s.op]
  if(!optional(s.role,isRole) || !optional(s.format,x=>formats.has(x)) || !optional(s.multiline,isBoolean) || !optional(s.newTab,isBoolean) ||
    !optional(s.visualFallback,isBoolean) || s.visualFallback!==undefined && s.op!=='click' ||
    !optional(s.ms,x=>Number.isSafeInteger(x) && x>0 && x<=300000) || (s.op==='assert'?!checks.has(s.type) || s.target!==undefined:s.type!==undefined || s.name!==undefined) ||
    !optional(name,staticLabel) || !optional(s.exact,x=>x===true) || s.op!=='waitFor' && (s.target!==undefined)!==(s.exact===true) ||
    ['click','fill','toggle','select','waitFor'].includes(s.op) && !s.target) return false
  if(row.locked!==(!reads.has(s.op) && isCommitText(name)) || row.locked && (s.op!=='click' || s.visualFallback)) return false
  return (form?slots.length>0 && slots.length<=40:slots.length===Number(!!field)) && slots.every(x=>
    only(x,'field','key','format','boolean','selector') && isBoolean(x.boolean) && optional(x.key,staticLabel) && optional(x.format,f=>formats.has(f)) &&
    optional(x.selector,validSelector) && (form?staticLabel(x.field) && !isCommitText(x.field):x.field===field && x.boolean===(s.op==='toggle')))
}
const validEntry=e=>only(e,'template','runs','promoted') && isBoolean(e.promoted) && Number.isSafeInteger(e.runs) && e.runs>0 &&
  Array.isArray(e.template) && e.template.length>0 && e.template.length<=maxSteps && e.template.every(validStep) && commitsGuarded(e.template.map(row=>row.step))
// Verify from the volume root down. Never let even mkdir traverse a junction.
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
    if(!info.isDirectory() || redirected(dir,info)) throw Error('Invalid workflow directory')
  }
  const info=statAt(path)
  if(info && (!info.isFile() || info.nlink!==1 || redirected(path,info))) throw Error('Invalid workflow store')
  return info
}
const sameFile=(a,b)=>b?.isFile() && b.nlink===1 && a.dev===b.dev && a.ino===b.ino
function replaceStore(path,data) {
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
    if(!sameFile(created,statAt(temp))) throw Error('Workflow temporary file changed')
    renameSync(temp,path)
  } catch(error) {
    try { if(!created || sameFile(created,storeFile(temp))) unlinkSync(temp) } catch {}
    throw error
  }
}

// Return the number of entries loaded. Entries learned in this process win, unless
// another process has since verified the same workflow more often.
// A missing, oversized or corrupt store is a cold start.
export function loadJitStore(path) {
  if(!path) return 0
  try {
    path=absolute(path)
    const info=storeFile(path)
    if(!info || info.size>maxStoreBytes) return 0
    const fd=openSync(path,'r')
    let data
    try {
      const opened=fstatSync(fd)
      if(!sameFile(info,opened) || opened.size>maxStoreBytes) return 0
      data=JSON.parse(readFileSync(fd,'utf8'))
    } finally { closeSync(fd) }
    if(![keyVersion,storeVersion].includes(data?.version) || !Array.isArray(data.entries)) return 0
    if(data.version===storeVersion && Array.isArray(data.bindings)) for(const row of data.bindings.slice(-capacity)) {
      if(!Array.isArray(row) || !isHash(row[0]) || !validStructure(row[1])) continue
      const known=structures.get(row[0])
      if(!known || row[1].runs>known.runs && digest(row[1].bindings)===digest(known.bindings)) rememberStructure(row[0],row[1])
    }
    const newer=([id,entry])=>{
      const known=cache.get(id)
      return !known || entry.runs>known.runs && digest(entry.template)===digest(known.template)
    }
    const rows=data.entries.slice(-capacity).filter(row=>Array.isArray(row) && isHash(row[0]) && validEntry(row[1]) && newer(row))
    const loaded=new Set(rows.map(([id])=>id)), learned=[...cache].filter(([id])=>!loaded.has(id))
    cache.clear()
    for(const [id] of rows) fromDisk.add(id)
    for(const [id,entry] of [...rows,...learned]) remember(id,entry)
    return rows.filter(([id])=>cache.has(id)).length
  } catch { return 0 }
}

// Replace the store atomically. A failed write leaves the old file intact and
// returns false, because losing a cache must not fail a finished workflow. With
// meta, true also means that this one workflow is in the file, not only in memory.
export function saveJitStore(path,meta) {
  if(!path) return false
  const rows=[], kept=new Set()
  let bytes=64
  for(const [id,entry] of [...cache].reverse()) {
    const row=JSON.stringify([id,entry])
    const size=Buffer.byteLength(row)+1
    // One oversized entry must not push out the others.
    if(bytes+size>maxStoreBytes || !validEntry(JSON.parse(row)[1])) continue
    bytes+=size
    rows.unshift(row)
    kept.add(id)
  }
  // Bindings only help a workflow that is in the file too.
  const hints=[]
  for(const [id,entry] of structures) {
    const row=kept.has(id) && JSON.stringify([id,entry]), size=row?Buffer.byteLength(row)+1:Infinity
    if(bytes+size>maxStoreBytes || !validStructure(entry)) continue
    bytes+=size
    hints.push(row)
  }
  try {
    const data='{"version":'+storeVersion+',"entries":['+rows.join(',')+']'+(hints.length?',"bindings":['+hints.join(',')+']':'')+'}'
    replaceStore(absolute(path),data)
    return !meta || kept.has(key(meta))
  } catch { return false }
}
