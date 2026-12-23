// Pure shot-pixel geometry. The macro owns conditions, frame selection and input.
// Angles increase clockwise on screen. Only the snapped brush centers are bounded.
const rad=Math.PI/180
const maxStrokes=64, maxPoints=64, maxCoord=100000
const fields={
  ellipse:['cx','cy','rx','ry','rot','fill','step','segments'],
  arc:['cx','cy','rx','ry','a0','a1'],
  bezier:['p','segments'],
  pill:['x','y','w','h','r','fill','step'],
  rect:['x','y','w','h','r','fill','step'],
  poly:['p','close','fill','step'],
  hatch:['x','y','w','h','angle','step','jitter'],
  path:['d']
}
const optional=new Set(['rot','fill','step','segments','r','close','angle','jitter'])

function invalid(path,message) {
  throw Object.assign(Error(message+' ('+path+')'),{code:'INVALID_STEP',path,phase:'compile'})
}
function object(value,path) {
  if(!value || typeof value!=='object' || Array.isArray(value)) invalid(path,'Expected an object')
  const proto=Object.getPrototypeOf(value)
  if(proto!==null && proto!==Object.prototype) invalid(path,'Expected a plain object')
}
function integer(value,min,max,path) {
  if(!Number.isInteger(value) || value<min || value>max) invalid(path,'Expected an integer in '+min+'..'+max)
}
function number(value,path) {
  if(!Number.isFinite(value) || Math.abs(value)>maxCoord) invalid(path,'Expected a finite number in -'+maxCoord+'..'+maxCoord)
}
function vertices(p,min,max,path) {
  if(!Array.isArray(p) || p.length<min || p.length>max) invalid(path,'Expected '+min+'..'+max+' points')
  for(let i=0;i<p.length;i++) {
    const at=path+'['+i+']'
    if(!Array.isArray(p[i]) || p[i].length!==2) invalid(at,'Expected an [x,y] pair')
    number(p[i][0],at+'[0]')
    number(p[i][1],at+'[1]')
  }
}

// Split only when another distinct point arrives. Every piece then has at
// least two different points, even when a closed outline ends on a seam.
function writer(strokes,{ms=28,gapMs=14,button='left'},w,h,path) {
  let points=[]
  function lift() {
    if(points.length<2) invalid(path,'Stroke needs two different points after rounding')
    if(strokes.length>=maxStrokes) invalid(path,'Ink exceeds 64 strokes. Split the step')
    strokes.push({points,ms,gapMs,button})
    points=[]
  }
  function point([u,v]) {
    const x=Math.round(u)+0, y=Math.round(v)+0 // normalize -0
    if(!(x>=0 && x<w && y>=0 && y<h)) invalid(path,'Point ['+x+','+y+'] is outside the frame')
    const prev=points.at(-1)
    if(prev && prev[0]===x && prev[1]===y) return
    if(points.length===maxPoints) {
      lift()
      points.push([...prev])
    }
    points.push([x,y])
  }
  function trace(p,close=false) {
    for(const vertex of p) point(vertex)
    if(close) point(p[0])
    lift()
  }
  return {point,lift,trace}
}

// Target 0.25 px chord error before rounding. Full ellipses include all four
// extrema in their local axes unless the caller specifies the segment count.
function arc(cx,cy,rx,ry,start,sweep,rot=0,segments) {
  const full=Math.abs(sweep)===360
  const count=Math.ceil(Math.abs(sweep)*rad/(2*Math.acos(1-.25/Math.max(1,rx,ry))))
  const n=segments ?? (full ? Math.max(8,4*Math.ceil(count/4)) : Math.max(1,count))
  const c=Math.cos(rot*rad), s=Math.sin(rot*rad), p=[]
  for(let i=0;i<=n;i++) {
    const a=(start+sweep*i/n)*rad, x=rx*Math.cos(a), y=ry*Math.sin(a)
    p.push([cx+x*c-y*s,cy+x*s+y*c])
  }
  if(full) p[n]=p[0]
  return p
}
function box(x,y,w,h,r) {
  if(!r) return [[x,y],[x+w,y],[x+w,y+h],[x,y+h]]
  return [...arc(x+w-r,y+r,r,r,-90,90),...arc(x+w-r,y+h-r,r,r,0,90),
    ...arc(x+r,y+h-r,r,r,90,90),...arc(x+r,y+r,r,r,180,90)]
}

// Append to an existing path. The linear interpolation error is at most
// max |B''| / (8 n^2). Keep the exact endpoint for relative commands.
function curve(p,segments,pen) {
  const [[x,y],[a,b],[c,d],end]=p
  const delta=Math.hypot(x-2*a+c,y-2*b+d)
  const k=end ? 6*Math.max(delta,Math.hypot(a-2*c+end[0],b-2*d+end[1])) : 2*delta
  const n=segments ?? Math.max(29,Math.ceil(Math.sqrt(k/2)))
  for(let i=1;i<n;i++) {
    const t=i/n, s=1-t
    // Evaluate relative to the start so constant coordinates stay exact,
    // including at a half-pixel where roundoff could create a false stroke.
    const u=end ? 3*t*s*s : 2*t*s, v=end ? 3*t*t*s : t*t
    pen.point([x+u*(a-x)+v*(c-x)+(end ? t**3*(end[0]-x) : 0),
      y+u*(b-y)+v*(d-y)+(end ? t**3*(end[1]-y) : 0)])
  }
  pen.point(p.at(-1))
}

// Consume the entire string, including separators. A failed match cannot
// skip an unsupported command and silently join two unrelated subpaths.
function svg(d,pen,path) {
  if(typeof d!=='string' || !d.length || d.length>4096) invalid(path,'Expected 1..4096 characters of path data')
  const numeric=/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y
  let i=0, cmd, current=[0,0], start, relative, comma
  function space() {
    while(i<d.length && /[ \t\r\n]/.test(d[i])) i++
  }
  function scalar(base) {
    if(comma && d[i]===',') { i++; space() }
    numeric.lastIndex=i
    const token=numeric.exec(d)
    if(!token) invalid(path,'Expected a path coordinate at character '+i)
    const value=Number(token[0])+(relative ? base : 0)
    number(value,path)
    comma=true
    i=numeric.lastIndex
    space()
    return value
  }
  const pair=()=>[scalar(current[0]),scalar(current[1])]
  space()
  if(i===d.length || !/[Mm]/.test(d[i])) invalid(path,'Expected M or m at the start of path data')
  while(i<d.length) {
    if(/[a-z]/i.test(d[i])) {
      const letter=d[i++]
      cmd=letter.toUpperCase()
      relative=cmd!==letter
      comma=false
      space()
    }
    if(!cmd) invalid(path,'Expected a path command at character '+i)
    if(cmd==='M') {
      if(start) pen.lift()
      start=current=pair()
      pen.point(current)
      cmd='L' // extra coordinate pairs after moveto are implicit lines
    } else if(cmd==='Z') {
      if(!start) invalid(path,'No open subpath to close')
      pen.point(start)
      current=start
      pen.lift()
      start=cmd=undefined
    } else {
      if(!start) pen.point(start=current) // a drawing command after Z
      if(cmd==='Q' || cmd==='C') {
        const p=cmd==='Q' ? [current,pair(),pair()] : [current,pair(),pair(),pair()]
        curve(p,undefined,pen)
        current=p.at(-1)
        continue
      }
      if(cmd==='H') current=[scalar(current[0]),current[1]]
      else if(cmd==='V') current=[current[0],scalar(current[1])]
      else if(cmd==='L') current=pair()
      else invalid(path,'Unsupported path command '+cmd)
      pen.point(current)
    }
  }
  if(start) pen.lift()
}

// A local turn test alone would also accept a pentagram. Only connect
// neighboring scanlines if the entire polygon lies to one side of each edge.
function convex(p) {
  let sign=0
  for(let i=0;i<p.length;i++) {
    const [x,y]=p[i], [u,v]=p[(i+1)%p.length]
    for(const [a,b] of p) {
      const cross=(u-x)*(b-y)-(v-y)*(a-x)
      if(sign*cross<0) return false
      if(cross) sign=Math.sign(cross)
    }
  }
  return !!sign
}

// Rotate the scan axes, intersect half-open edges, then pair crossings by
// the even-odd rule. Jitter moves a hatch within its own band before clipping.
function scan(p,angle,step,seed,join,pen,path) {
  const c=Math.cos(angle*rad), s=Math.sin(angle*rad)
  const q=angle ? p.map(([x,y])=>[x*c+y*s,y*c-x*s]) : p
  const ys=q.map(v=>v[1]), lo=Math.min(...ys), hi=Math.max(...ys)
  const rows=Math.ceil((hi-lo)/step-1e-10)
  if(rows<1 || rows>maxStrokes*maxPoints/2) invalid(path,'Invalid fill height or too many scanlines. Increase step')
  const pitch=(hi-lo)/rows, bands=new Array(rows)
  for(let i=0;i<rows;i++) {
    let offset=.5
    if(seed!==undefined) {
      seed=(Math.imul(seed,1664525)+1013904223)>>>0
      offset=.15+.7*seed/2**32
    }
    bands[i]={y:lo+pitch*(i+offset),xs:[]}
  }
  // Visit only the bands each edge spans. A large convex fill then needs
  // two crossings per row regardless of the number of outline segments.
  for(let j=0;j<q.length;j++) {
    const [x0,y0]=q[j], [x1,y1]=q[(j+1)%q.length]
    if(y0===y1) continue
    const from=Math.floor((Math.min(y0,y1)-lo)/pitch)
    const to=Math.min(rows,Math.ceil((Math.max(y0,y1)-lo)/pitch))
    for(let i=from;i<to;i++) {
      const {y,xs}=bands[i]
      if((y0<=y)!==(y1<=y)) xs.push(x0+(x1-x0)*(y-y0)/(y1-y0))
    }
  }
  let drawing=false
  for(let i=0;i<rows;i++) {
    const {y,xs}=bands[i]
    if(xs.length>2) xs.sort((a,b)=>a-b)
    else if(xs[0]>xs[1]) xs.reverse()
    for(let j=0;j<xs.length;j+=2) {
      const x=xs[j], u=xs[j+1]
      const a=[x*c-y*s,x*s+y*c], b=[u*c-y*s,u*s+y*c]
      if(Math.round(a[0])===Math.round(b[0]) && Math.round(a[1])===Math.round(b[1])) continue
      const reverse=join && i%2
      pen.point(reverse ? b : a)
      pen.point(reverse ? a : b)
      if(!join) pen.lift()
      drawing=true
    }
  }
  if(!drawing) invalid(path,'No nonempty scanlines')
  if(join) pen.lift()
}

function shape(s,path,pen) {
  object(s,path)
  const {kind,p,segments,step=6}=s
  if(typeof kind!=='string' || !Object.hasOwn(fields,kind)) invalid(path+'.kind','Unknown ink shape')
  for(const key of Object.keys(s)) {
    if(key!=='kind' && !fields[kind].includes(key)) invalid(path+'.'+key,'Unexpected field for '+kind)
  }
  for(const key of fields[kind]) {
    const value=s[key]
    if(key==='p' || key==='d' || value===undefined && optional.has(key)) continue
    const at=path+'.'+key
    if(key==='fill' || key==='close') {
      if(typeof value!=='boolean') invalid(at,'Expected a boolean')
    } else if(key==='segments') integer(value,kind==='ellipse'?3:1,64,at)
    else if(key==='jitter') integer(value,0,0xffffffff,at)
    else number(value,at)
  }
  if(step<1) invalid(path+'.step','Spacing must be at least one pixel')
  let outline, join=true
  if(kind==='path') return svg(s.d,pen,path+'.d')
  if(kind==='bezier') {
    vertices(p,3,4,path+'.p')
    pen.point(p[0])
    curve(p,segments,pen)
    return pen.lift()
  }
  if(kind==='poly') {
    vertices(p,s.fill?3:2,64,path+'.p')
    outline=p
    if(s.fill) join=convex(p)
  } else if(kind==='ellipse' || kind==='arc') {
    const {cx,cy,rx,ry,a0,a1}=s
    if(rx<=0 || ry<=0) invalid(path+(rx<=0?'.rx':'.ry'),'Radii must be positive')
    if(kind==='arc') {
      if(a1===a0 || Math.abs(a1-a0)>360) invalid(path+'.a1','Expected a nonzero sweep of at most 360 degrees')
      return pen.trace(arc(cx,cy,rx,ry,a0,a1-a0))
    }
    outline=arc(cx,cy,rx,ry,0,360,s.rot,segments)
  } else {
    const {x,y,w,h,r=kind==='pill'?Math.min(w,h)/2:0}=s
    if(w<=0 || h<=0) invalid(path+(w<=0?'.w':'.h'),'Dimensions must be positive')
    if(r<0 || r>Math.min(w,h)/2) invalid(path+'.r','Radius must fit the box')
    outline=box(x,y,w,h,r)
    if(kind==='hatch') return scan(outline,s.angle??45,step,s.jitter,false,pen,path)
  }
  if(s.fill) scan(outline,0,step,undefined,join,pen,path)
  pen.trace(outline,kind==='poly' ? s.close??!!s.fill : true)
}

function compile(step,bounds,path) {
  object(step,path)
  for(const key of Object.keys(step)) {
    if(!['op','frame','shapes','ms','gapMs','button','when'].includes(key)) invalid(path+'.'+key,'Unexpected ink field')
  }
  if(step.op!=='ink') invalid(path+'.op','Expected ink')
  if(step.when!==undefined) object(step.when,path+'.when')
  if(step.frame!==undefined) integer(step.frame,1,2147483647,path+'.frame')
  if(step.ms!==undefined) integer(step.ms,1,5000,path+'.ms')
  if(step.gapMs!==undefined) integer(step.gapMs,0,200,path+'.gapMs')
  if(step.button!==undefined && !['left','right','middle'].includes(step.button)) invalid(path+'.button','Expected left, right or middle')
  if(bounds!==undefined) {
    object(bounds,'bounds')
    for(const key of ['w','h']) integer(bounds[key],1,Number.MAX_SAFE_INTEGER,'bounds.'+key)
  }
  const w=Math.min(bounds?.w??Infinity,maxCoord+1), h=Math.min(bounds?.h??Infinity,maxCoord+1)
  const {shapes}=step, strokes=[]
  if(!Array.isArray(shapes) || !shapes.length || shapes.length>32) invalid(path+'.shapes','Expected 1..32 shapes')
  for(let i=0;i<shapes.length;i++) {
    const at=path+'.shapes['+i+']'
    shape(shapes[i],at,writer(strokes,step,w,h,at))
  }
  return strokes
}

/** Preflight the complete expansion and return the original macro step. */
export function validateInkStep(step,path='step') {
  compile(step,undefined,path)
  return step
}
/** Recheck against the current {w,h} if known. Each result is one press:
 * {points, ms, gapMs, button}. Frame/window binding belongs to the caller. */
export function compileInk(step,bounds) {
  return compile(step,bounds,'step')
}
