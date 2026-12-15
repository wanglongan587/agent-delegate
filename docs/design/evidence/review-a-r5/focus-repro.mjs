// Run from packages/web after the Web build, using stdin so imports resolve from this directory.
// PowerShell: Get-Content -Raw -Encoding UTF8 ../../docs/design/evidence/review-a-r5/focus-repro.mjs | node --input-type=module
import { Window } from 'happy-dom'
import { act, createElement } from 'react'
const w=new Window({url:'http://localhost/?ui-preview=1',width:1440,height:900})
Object.assign(globalThis,{window:w,IS_REACT_ACT_ENVIRONMENT:true})
for(const k of ['document','location','history','sessionStorage','localStorage','HTMLElement','Element','Node','HTMLInputElement','HTMLTextAreaElement','HTMLButtonElement','Event','KeyboardEvent','MouseEvent','ResizeObserver']) Object.defineProperty(globalThis,k,{value:w[k],configurable:true,writable:true})
const {createRoot}=await import('react-dom/client')
const {KitchenSinkPreview}=await import('./dist/client/components/ui/KitchenSinkPreview.js')
const records=[]
const step=async(fn)=>act(async()=>{fn();await new Promise(r=>setTimeout(r,15))})
for(const which of ['drawer','popover','modal','popover-enter']){
 const container=document.createElement('div'); document.body.append(container)
 const root=createRoot(container)
 await step(()=>root.render(createElement(KitchenSinkPreview)))
 const tryKey=(key,ctrlKey=false)=>step(()=>document.activeElement.dispatchEvent(new w.KeyboardEvent('keydown',{key,ctrlKey,bubbles:true,cancelable:true})))
 const button=document.getElementById('ks-open-'+which.split('-')[0])
 const record=(action)=>{const el=document.activeElement;records.push({which,action,focus:el.id||el.getAttribute('aria-label')||el.tagName,cmd:!!document.getElementById('cmd-palette-input'),floating:!!document.querySelector('[data-floating-overlay="true"]'),modals:document.querySelectorAll('[aria-modal="true"]').length})}
 await step(()=>{button.focus();button.click()});record('open')
 await tryKey('k',true);record('Ctrl+K')
 await tryKey('Escape');record('Escape #1')
 if (which==='popover-enter') {
   await tryKey('Enter');record('Enter after Esc')
   records.at(-1).previewApprovedCommand=document.body.textContent.includes('cmd:approve-plan')
 } else {await tryKey('Escape');record('Escape #2')}
 await step(()=>root.unmount());container.remove()
}
console.log(JSON.stringify(records,null,2))
await w.close()
