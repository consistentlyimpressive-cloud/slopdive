import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { onJsonLines } from './controller.mjs'

const binary=fileURLToPath(new URL('./Slop.exe',import.meta.url))
const launch=()=>spawn(binary,['--watch-stop'],{windowsHide:true,stdio:['pipe','pipe','ignore']})

// A session hears Escape by itself. This listener also hears it between sessions, while
// the agent thinks, and backs up a session whose own keyboard hook Windows removed.
export class StopWatch {
  #child
  #timer
  constructor(onStop,{start=launch}={}) { this.onStop=onStop; this.start=start }
  get active() { return Boolean(this.#child) }
  // Listen for this long after the last use, or without an end while a call runs.
  arm(ms=120_000) {
    clearTimeout(this.#timer)
    if(ms!==Infinity) {
      this.#timer=setTimeout(()=>this.close(),ms)
      this.#timer.unref?.()
    }
    if(this.#child) return
    let child
    try { child=this.start() } catch { return }
    this.#child=child
    const gone=()=>{ if(this.#child===child) this.#child=undefined }
    child.once('error',gone)
    child.once('exit',gone)
    child.stdin.on('error',()=>{})
    child.unref?.()
    child.stdin.unref?.()
    child.stdout.unref?.()
    onJsonLines(child.stdout,line=>{
      try { if(this.#child===child && JSON.parse(line).stopped==='escape') this.onStop('escape') } catch {}
    })
  }
  close() {
    clearTimeout(this.#timer)
    const child=this.#child
    this.#child=undefined
    if(!child) return
    child.stdin.end()
    // It ends with its input. Never leave a keyboard hook behind if it does not.
    const kill=setTimeout(()=>{ try { child.kill() } catch {} },2000)
    kill.unref?.()
    child.once('exit',()=>clearTimeout(kill))
  }
}
