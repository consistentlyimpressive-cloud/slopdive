// Minimal valid examples per op, shared by command:"run" and command:"macro".
// Ops with the same valid example in both commands use `both`; ops whose fields
// differ keep separate `run` and `macro` examples. Every example must pass its
// matching validator.
export const opExamples = {
  // Identical valid example in run and macro:
  windows: {both:{op:'windows'}},
  launch: {both:{op:'launch',app:'Notepad'}},
  open: {both:{op:'open',app:'Notepad'}},
  wait: {both:{op:'wait',ms:200}},
  stroke: {both:{op:'stroke',frame:1,points:[[10,20],[100,20]]}},
  watch: {both:{op:'watch',frame:1,ms:500}},

  // Present in both run and macro, with different fields/idioms:
  activate: {run:{op:'activate',window:10,control:5},macro:{op:'activate',control:5}},
  click: {run:{op:'click',window:10,frame:1,x:10,y:20},macro:{op:'click',target:'Save'}},
  drag: {run:{op:'drag',frame:1,x:10,y:20,toX:200,toY:20},macro:{op:'drag',frame:1,x:10,y:20,dx:190,dy:0}},
  filePick: {run:{op:'filePick',window:10,pid:100,path:'C:\\a.txt'},macro:{op:'filePick',path:'C:\\a.txt'}},
  findVisual: {run:{op:'findVisual',window:10,text:'Save'},macro:{op:'findVisual',text:'Save'}},
  hover: {run:{op:'hover',frame:1,mark:1},macro:{op:'hover',target:'Menu'}},
  key: {run:{op:'key',window:10,keys:'ctrl+s'},macro:{op:'key',keys:'ctrl+s'}},
  moveRel: {run:{op:'moveRel',window:10,dx:10,dy:0},macro:{op:'moveRel',dx:10,dy:0}},
  ocr: {run:{op:'ocr',window:10},macro:{op:'ocr'}},
  pageText: {run:{op:'pageText',window:10},macro:{op:'pageText'}},
  reflex: {run:{op:'reflex',window:10,color:'red'},macro:{op:'reflex',color:'red'}},
  scroll: {run:{op:'scroll',frame:1,x:10,y:20,dy:3},macro:{op:'scroll',direction:'down',amount:3}},
  scrollIntoView: {run:{op:'scrollIntoView',window:10,control:5},macro:{op:'scrollIntoView',target:'Save'}},
  shot: {run:{op:'shot',window:10,crop:'client'},macro:{op:'shot',crop:'client'}},
  until: {
    run:{op:'until',window:10,title:'Save'},
    macro:{op:'until',test:{type:'controlExists',value:'Done'},maxIterations:3,body:[{op:'wait',ms:100}]}
  },
  waitStable: {run:{op:'waitStable',window:10},macro:{op:'waitStable'}},

  // Run-only ops:
  controls: {run:{op:'controls',window:10}},
  focus: {run:{op:'focus',window:10}},
  look: {run:{op:'look',window:10}},
  mark: {run:{op:'mark',window:10}},
  menu: {run:{op:'menu',window:10,x:10,y:20,title:'Copy'}},
  move: {run:{op:'move',window:10,frame:1,x:10,y:20}},
  observe: {run:{op:'observe',mode:'start',window:10}},
  pasteText: {run:{op:'pasteText',window:10,text:'hello'}},
  peek: {run:{op:'peek',window:10}},
  picker: {run:{op:'picker',window:10,keys:'ctrl+o',title:'Open',files:['C:\\a.txt']}},
  place: {run:{op:'place',window:10,mode:'maximize'}},
  remember: {run:{op:'remember',window:10,target:'btn',control:5}},
  see: {run:{op:'see',window:10}},
  selectItem: {run:{op:'selectItem',window:10,control:5,option:'US'}},
  settle: {run:{op:'settle',window:10}},
  setValue: {run:{op:'setValue',window:10,control:5,text:'hello'}},
  state: {run:{op:'state',window:10}},
  tap: {run:{op:'tap',frame:1,x:10,y:20}},
  text: {run:{op:'text',window:10,text:'hello'}},
  ui: {run:{op:'ui',window:10}},
  use: {run:{op:'use',window:10,target:'btn'}},
  value: {run:{op:'value',window:10,control:5}},

  // Macro-only ops:
  assert: {macro:{op:'assert',type:'controlExists',value:'Saved'}},
  branch: {macro:{op:'branch',test:{type:'controlExists',value:'OK'},then:[{op:'click',target:'OK'}]}},
  dismiss: {macro:{op:'dismiss',dialog:'Dialog',target:'Cancel'}},
  extract: {macro:{op:'extract',target:'Total',into:'total'}},
  fill: {macro:{op:'fill',target:'Email',value:'a@b.com'}},
  fillForm: {macro:{op:'fillForm',fields:{Email:'a@b.com'}}},
  ink: {macro:{op:'ink',frame:1,draw:'L 10,20 100,20'}},
  local: {macro:{op:'local',goal:'Click Save'}},
  navigate: {macro:{op:'navigate',url:'https://example.com'}},
  paste: {macro:{op:'paste',text:'hello'}},
  select: {macro:{op:'select',target:'Country',option:'US'}},
  tab: {macro:{op:'tab',action:'list'}},
  toggle: {macro:{op:'toggle',target:'Dark mode',desired:true}},
  type: {macro:{op:'type',text:'hello'}},
  waitFor: {macro:{op:'waitFor',target:'Done',ms:3000}},
  window: {macro:{op:'window',window:10}}
}

const envelopeKeys = new Set(['session','finish','keepSession','finishOnSuccess','autoStart','format','resume','replace','jit'])

// Validated run actions that support pointer modifiers (Input.cs Chord).
const runModClick = '{"op":"click","window":10,"frame":1,"x":10,"y":20,"modifiers":"ctrl"}'
const runModDrag = '{"op":"drag","frame":1,"x":10,"y":20,"toX":200,"toY":20,"modifiers":"ctrl"}'
const runModScroll = '{"op":"scroll","frame":1,"x":10,"y":20,"dy":3,"modifiers":"ctrl"}'

// Near-miss map: {replace} names the real field/value; {custom} handles cross-op/command fixes.
const nearMisses = {
  run: {
    drag: {
      dx:{replace:'toX'}, dy:{replace:'toY'},
      x1:{replace:'x/y/toX/toY'}, y1:{replace:'x/y/toX/toY'},
      x2:{replace:'toX'}, y2:{replace:'toY'},
      from:{replace:'x/y/toX/toY'}, to:{replace:'x/y/toX/toY'},
      start:{replace:'x/y/toX/toY'}, end:{replace:'x/y/toX/toY'},
      points:{custom:ex=>'Use stroke for points, or '+ex},
      path:{custom:ex=>'Use stroke for points, or '+ex},
      mods:{replace:'modifiers'}, modifier:{replace:'modifiers'},
      duration:{replace:'ms'}, delay:{replace:'ms'}
    },
    click: {
      double:{replace:'count:2'}, doubleClick:{replace:'count:2'}, dblClick:{replace:'count:2'},
      mods:{replace:'modifiers'}, modifier:{replace:'modifiers'},
      target:{custom:ex=>'Use control or command:"macro" for target: '+ex},
      name:{custom:ex=>'Use control or command:"macro" for name: '+ex},
      label:{custom:ex=>'Use control or command:"macro" for label: '+ex},
      right:{replace:'button:"right"'}, rightClick:{replace:'button:"right"'},
      clicks:{replace:'count'}, duration:{replace:'hold'}, ms:{replace:'hold'}
    },
    scroll: {
      direction:{replace:'dx/dy'}, amount:{replace:'dx/dy'},
      deltaX:{replace:'dx'}, deltaY:{replace:'dy'}, delta:{replace:'dy'},
      mods:{replace:'modifiers'}, modifier:{replace:'modifiers'}
    },
    key: {
      value:{replace:'keys'}, combo:{replace:'keys'}, chord:{replace:'keys'}, shortcut:{replace:'keys'},
      target:{replace:'control'}, name:{replace:'control'},
      duration:{replace:'hold'}, ms:{replace:'hold'}
    },
    text: {value:{replace:'text'}, content:{replace:'text'}, target:{replace:'control'}, name:{replace:'control'}},
    pasteText: {value:{replace:'text'}, content:{replace:'text'}, target:{replace:'control'}, name:{replace:'control'}},
    activate: {target:{replace:'control'}, name:{replace:'control'}, label:{replace:'control'}, id:{replace:'control'}},
    move: {target:{replace:'control'}, name:{replace:'control'}, toX:{replace:'x'}, toY:{replace:'y'}},
    hover: {
      x:{custom:ex=>'Use op:"move" for x/y/control, or '+ex},
      y:{custom:ex=>'Use op:"move" for x/y/control, or '+ex},
      control:{custom:ex=>'Use op:"move" for x/y/control, or '+ex}
    },
    shot: {region:{replace:'x/y/w/h'}, rect:{replace:'x/y/w/h'}, bounds:{replace:'x/y/w/h'}, full:{replace:'crop:"full"'}},
    use: {mods:{replace:'modifiers'}, modifier:{replace:'modifiers'}, double:{replace:'count:2'}},
    selectItem: {value:{replace:'option'}, text:{replace:'option'}, item:{replace:'option'}, target:{replace:'control'}},
    setValue: {value:{replace:'text'}, target:{replace:'control'}, name:{replace:'control'}},
    scrollIntoView: {target:{replace:'control'}, name:{replace:'control'}},
    value: {target:{replace:'control'}, name:{replace:'control'}},
    wait: {duration:{replace:'ms'}, timeout:{replace:'ms'}, delay:{replace:'ms'}},
    waitStable: {timeout:{replace:'maxMs'}, quietMs:{replace:'stableMs'}},
    stroke: {duration:{replace:'ms'}},
    tap: {duration:{replace:'ms'}},
    open: {name:{replace:'app'}, exe:{replace:'app'}, path:{replace:'app'}, program:{replace:'app'}},
    launch: {name:{replace:'app'}, exe:{replace:'app'}, path:{replace:'app'}, program:{replace:'app'}},
    filePick: {file:{replace:'path'}, files:{replace:'path'}},
    picker: {path:{replace:'files'}, file:{replace:'files'}}
  },
  macro: {
    click: {
      modifiers:{custom:()=>'No modifiers in macro click; use command:"run" '+runModClick},
      mods:{custom:()=>'No modifiers in macro click; use command:"run" '+runModClick},
      modifier:{custom:()=>'No modifiers in macro click; use command:"run" '+runModClick},
      doubleClick:{replace:'double'}, dblClick:{replace:'double'},
      right:{replace:'button:"right"'}, rightClick:{replace:'button:"right"'},
      clicks:{replace:'count'}, duration:{replace:'hold'}, ms:{replace:'hold'}
    },
    drag: {
      modifiers:{custom:()=>'No modifiers in macro drag; use command:"run" '+runModDrag},
      mods:{custom:()=>'No modifiers in macro drag; use command:"run" '+runModDrag},
      modifier:{custom:()=>'No modifiers in macro drag; use command:"run" '+runModDrag},
      toX:{replace:'dx/dy'}, toY:{replace:'dx/dy'},
      x1:{replace:'x/y/dx/dy'}, y1:{replace:'x/y/dx/dy'},
      x2:{replace:'dx/dy'}, y2:{replace:'dx/dy'},
      from:{replace:'x/y/dx/dy'}, to:{replace:'x/y/dx/dy'},
      points:{custom:ex=>'Use stroke for points, or '+ex},
      path:{custom:ex=>'Use stroke for points, or '+ex},
      duration:{replace:'ms'}
    },
    scroll: {
      modifiers:{custom:()=>'No modifiers in macro scroll; use command:"run" '+runModScroll},
      mods:{custom:()=>'No modifiers in macro scroll; use command:"run" '+runModScroll},
      modifier:{custom:()=>'No modifiers in macro scroll; use command:"run" '+runModScroll},
      deltaX:{replace:'dx'}, deltaY:{replace:'dy'}, delta:{replace:'dy'},
      dir:{replace:'direction'}, ticks:{replace:'amount'}
    },
    activate: {target:{replace:'control'}, name:{replace:'control'}, label:{replace:'control'}, id:{replace:'control'}},
    fill: {val:{replace:'value'}, content:{replace:'value'}, field:{replace:'target'}, label:{replace:'target'}, submit:{replace:'enter'}},
    type: {
      value:{replace:'text'}, content:{replace:'text'},
      enter:{custom:ex=>'Use key "enter" or fill with enter:true, or '+ex}
    },
    paste: {content:{replace:'text'}},
    key: {
      modifiers:{replace:'keys (e.g. "ctrl+c")'}, mods:{replace:'keys (e.g. "ctrl+c")'},
      combo:{replace:'keys'}, chord:{replace:'keys'}, shortcut:{replace:'keys'},
      duration:{replace:'hold'}, ms:{replace:'hold'}
    },
    toggle: {value:{replace:'desired'}, state:{replace:'desired'}, label:{replace:'target'}},
    select: {item:{replace:'option'}, text:{replace:'option'}, choice:{replace:'option'}, label:{replace:'target'}},
    waitFor: {text:{replace:'target'}, label:{replace:'target'}, timeout:{replace:'ms'}, duration:{replace:'ms'}},
    wait: {timeout:{replace:'ms'}, duration:{replace:'ms'}, delay:{replace:'ms'}},
    shot: {region:{replace:'x/y/w/h'}, rect:{replace:'x/y/w/h'}, bounds:{replace:'x/y/w/h'}, full:{replace:'crop:"full"'}},
    open: {exe:{replace:'app'}, program:{replace:'app'}},
    launch: {exe:{replace:'app'}, program:{replace:'app'}},
    filePick: {file:{replace:'path'}},
    navigate: {href:{replace:'url'}, address:{replace:'url'}, link:{replace:'url'}},
    scrollIntoView: {label:{replace:'target'}, text:{replace:'target'}},
    hover: {label:{replace:'target'}, text:{replace:'target'}},
    extract: {label:{replace:'target'}, var:{replace:'into'}, as:{replace:'into'}},
    assert: {expected:{replace:'value'}, text:{replace:'value'}, target:{replace:'name'}, field:{replace:'name'}},
    tab: {mode:{replace:'action'}, cmd:{replace:'action'}, index:{replace:'target'}, id:{replace:'tabId'}}
  }
}

export function exampleFor(mode, op) {
  const entry = Object.hasOwn(opExamples, op) ? opExamples[op] : undefined
  return entry ? (entry.both ?? entry[mode]) : undefined
}

export function formatExample(mode, op) {
  const ex = exampleFor(mode, op)
  return ex ? JSON.stringify(ex) : undefined
}

export function appendAdvice(message, advice, maxLen = 205) {
  if (!advice) return message
  const sep = /[.!?]$/.test(message) ? ' ' : '. '
  const out = message + sep + advice
  return out.length <= maxLen ? out : message
}

export function withOpExample(message, mode, op, maxLen = 205) {
  if (!op || /["']?op["']?\s*:/.test(message)) return message
  const ex = formatExample(mode, op)
  return ex ? appendAdvice(message, 'Use ' + ex, maxLen) : message
}

export function tooManyStepsMessage(base, count, max = 64) {
  return base + ' Got ' + count + '; split into batches of at most ' + max + '.'
}

function editDistance(a, b) {
  let d = Array.from({length:b.length+1},(_,i)=>i)
  for (const c of a) {
    const next = [d[0]+1]
    for (let j = 0; j < b.length; j++) next.push(Math.min(next[j]+1, d[j+1]+1, d[j]+Number(c!==b[j])))
    d = next
  }
  return d.at(-1)
}

export function unknownFieldAdvice(mode, op, field, allowedFields = [], opts = {}) {
  const ex = op ? formatExample(mode, op) : undefined
  const hit = op ? nearMisses[mode]?.[op]?.[field] : undefined
  if (hit) {
    const text = hit.custom ? hit.custom(ex) : 'Use ' + hit.replace + (ex ? ': ' + ex : '')
    return {hint:text, suffix:text}
  }
  if (mode === 'macro') {
    if (opts.macroRoot && envelopeKeys.has(field)) {
      const text = 'Put "' + field + '" beside "macro", not inside it.'
      return {hint:text, suffix:text}
    }
    if (!opts.macroRoot && op) {
      if (opts.macroFields?.includes(field)) {
        const text = 'Put "' + field + '" on macro, not ' + op + (ex ? '. Use ' + ex : '.')
        return {hint:text, suffix:text}
      }
      if (envelopeKeys.has(field)) {
        const text = 'Put "' + field + '" beside "macro", not in ' + op + (ex ? '. Use ' + ex : '.')
        return {hint:text, suffix:text}
      }
    }
  }
  const candidates = allowedFields.filter(k => k !== 'op')
  const ranked = candidates.map(k => [k, editDistance(field, k)]).sort((a,b) => a[1] - b[1])
  const [best, dist] = ranked[0] ?? []
  if (best && dist <= 2 && dist < Math.max(field.length, best.length)) {
    const text = 'Did you mean ' + best + '?' + (ex ? ' Use ' + ex : '')
    return {hint:text, suffix:text}
  }
  if (ex) {
    const text = 'Use ' + ex
    return {hint:text, suffix:text}
  }
  return {hint:best ? 'Did you mean ' + best + '?' : undefined, suffix:undefined}
}
