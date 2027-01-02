import {Fragment} from 'react'
import type {ContextSettings,Provider,Usage} from './domain'
import type {ContextView,Totals} from './agentTypes'
import type {Preferences} from './Settings'

export function ContextPreferences({provider,settings,update}:Preferences & {provider?:Provider}) {
  if(!provider?.model) return <small>Choose a provider and model in General first.</small>
  const id=provider.model
  const config=provider.contexts?.[id]??{}
  const set=(patch:ContextSettings)=>update({...settings,providers:settings.providers.map(p=>p.id!==provider.id?p:
    {...p,contexts:{...p.contexts,[id]:{...config,...patch}}})})
  const number=(key:'window'|'input'|'output'|'budget'|'percent'|'reserve'|'recent'|'summary',label:string,placeholder='Auto',min=1,max=100000000)=>
    <label>{label}<input type="number" min={min} max={max} step={1} defaultValue={config[key]} placeholder={placeholder}
      onInput={e=>{const field=e.currentTarget;if(field.validity.valid)set({[key]:field.value?field.valueAsNumber:undefined})}}
      onBlur={e=>{if(!e.currentTarget.validity.valid)e.currentTarget.value=String(config[key]??'')}}/></label>
  return <div className="context-options">
    <section>
      <h3>{provider.name} / {id}</h3>
      <small>These settings apply to this model. Share again to update paired devices.</small>
      <label>Tools<select value={config.mode??'all'} onChange={e=>set({mode:e.target.value as ContextSettings['mode']})}>
        <option value="all">All tools</option><option value="dynamic">Dynamic</option><option value="none">No tools</option>
      </select></label>
      <small>Dynamic starts with relevant tools and lets the model discover others. Permissions still apply.</small>
      <label>Measurement<select value={config.measurement??'auto'} onChange={e=>set({measurement:e.target.value as ContextSettings['measurement']})}>
        <option value="auto">Automatic</option><option value="estimate">Reported + estimate</option><option value="local">Local tokenizer</option>
      </select></label>
      <small>Local template counts remain estimates. Only compatible loopback servers receive tokenizer requests.</small>
    </section>
    <section>
      <h3>Limits · tokens</h3>
      <small>Leave blank for discovery. Use lower limits to match the running server. Output includes reasoning.</small>
      {number('window','Context window','Unknown')}
      {number('input','Maximum input')}
      {number('output','Maximum output')}
      {number('budget','Response budget')}
    </section>
    <section>
      <h3>Compaction</h3>
      <label>Automatic compaction<input type="checkbox" checked={config.auto!==false} onChange={e=>set({auto:e.target.checked})}/></label>
      <small>Summarize older turns before the prompt fills up. Original messages stay in this browser.</small>
      {number('percent','Reserve %','15',0,80)}
      {number('reserve','Reserve instead of %','Optional',0)}
      {number('recent','Recent history','Adaptive',0)}
      {number('summary','Summary output','Adaptive')}
      <label>Summary model<select value={config.summaryModel??''} onChange={e=>set({summaryModel:e.target.value})}>
        <option value="">Active model</option>
        {provider.models.filter(m=>m.id!==id).map(m=><option key={m.id}>{m.id}</option>)}
      </select></label>
      <small>Only choose an already running model on this provider. It receives conversation history without tools. Paired sessions use the active model.</small>
    </section>
  </div>
}

export const short=(n:number)=>n<1000?String(n):`${+(n/1000).toFixed(1)}k`
const fmt=(n?:number)=>n===undefined?'Unavailable':n.toLocaleString()
const totals=(t:Totals)=>`${t.requests} requests · ${fmt(t.input)} in / ${fmt(t.output)} out${t.partial?' · partial':''}`
function UsageDetails({u}:{u?:Usage}) {
  return <dl>{Object.entries({Input:u?.input,Output:u?.output,'Cached input':u?.cached,'Uncached (derived)':u?.uncached,
    'Cache writes':u?.creation,Reasoning:u?.reasoning,'Non-reasoning (derived)':u?.visible,'Reported total':u?.total}).map(([k,v])=>
      <Fragment key={k}><dt>{k}</dt><dd>{fmt(v)}</dd></Fragment>)}</dl>
}
export function ContextDetails({view:v,compact}:{view:ContextView;compact?:()=>void}) {
  const cp=v.checkpoint
  const latest=v.attempts.filter(t=>t.status==='complete').at(-1)
  return <>
    <h3>Context · {v.count.source}</h3>
    <dl>
      <dt>Current</dt><dd>~{fmt(v.count.tokens)}{v.window?` · ${(100*v.count.tokens/v.window).toFixed(1)}%`:''}</dd>
      <dt>Window</dt><dd>{fmt(v.window)} · {v.source}</dd>
      <dt>Input budget</dt><dd>{fmt(v.hard)}</dd>
      <dt>Input remaining</dt><dd>{v.hard?`~${fmt(Math.max(0,v.hard-v.count.tokens))}`:'Unavailable'}</dd>
      <dt>Input limit</dt><dd>{fmt(v.input)}</dd>
      <dt>Output limit</dt><dd>{fmt(v.maximum)}</dd>
      <dt>Output budget</dt><dd>{fmt(v.output)}{v.outputControlled===false?' · reserved only':''}</dd>
      <dt>Local template</dt><dd>{v.tokenizer?'Measured · approximate':'Unavailable or off'}</dd>
      <dt>Reasoning</dt><dd>{v.reasoning?'Supported':'Unknown'}</dd>
      <dt>Cache telemetry</dt><dd>{v.cache?'Reported':'Unknown'}</dd>
      <dt>Reserved</dt><dd>{v.hard?fmt(v.reserve):'Unavailable'}</dd>
      <dt>Threshold</dt><dd>{fmt(v.threshold)}</dd>
      <dt>Until threshold</dt><dd>{v.threshold?`~${fmt(Math.max(0,v.threshold-v.count.tokens))}`:'Unavailable'}</dd>
      <dt>Automatic</dt><dd>{v.auto?'On':'Off'}</dd>
      <dt>Tools</dt><dd>{v.mode} · {v.selected.length} selected / {v.available} permitted · {fmt(v.schemaBytes)} bytes</dd>
    </dl>
    {v.skills && <details><summary>Skills · {v.skills.listed.length} listed / {v.skills.loaded.length} loaded</summary>
      <dl><dt>Listed</dt><dd>{v.skills.listed.join(', ') || 'None'}</dd>
        <dt>Loaded</dt><dd>{v.skills.loaded.join(', ') || 'None'}</dd></dl>
    </details>}
    {compact && <button type="button" onClick={compact}>Compact now</button>}
    <details><summary>Estimated request breakdown</summary>
      <small>Approximate categories for the request, before its reply. Boundaries may overlap.</small>
      <dl>{Object.entries(v.breakdown).map(([k,n])=><Fragment key={k}><dt>{k}</dt><dd>~{fmt(n)}</dd></Fragment>)}</dl>
      {v.selected.map(name=><div key={name}>{name} · {v.reasons[name]}</div>)}
    </details>
    {cp && <details><summary>Checkpoint · {cp.reason}</summary>
      <p>{new Date(cp.time).toLocaleString()} · {cp.model} · messages 1–{cp.covered}, {cp.retained} retained</p>
      <p>{cp.before.source} {fmt(cp.before.tokens)} → {cp.after.source} {fmt(cp.after.tokens)}</p>
      <pre>{cp.text}</pre><UsageDetails u={cp.usage}/>
    </details>}
    <h3>Reported usage · latest completed request</h3>
    <UsageDetails u={latest?.usage}/>
    <dl><dt>Run</dt><dd>{totals(v.run)}</dd><dt>Conversation</dt><dd>{totals(v.session)}</dd></dl>
    {v.attempts.map((a,i)=><details key={i}>
      <summary>{i+1}. {a.kind} · {a.status} · {fmt(a.usage?.input)} in / {fmt(a.usage?.output)} out</summary>
      <p>{a.model} · {a.count.source} {fmt(a.count.tokens)} · generic {fmt(a.count.generic)} · local {fmt(a.count.local)}</p>
      <p>First text {fmt(a.first)} ms · elapsed {fmt(a.elapsed)} ms</p>
      <pre>{JSON.stringify({usage:a.usage?.raw,timings:a.usage?.timings},null,2)}</pre>
    </details>)}
  </>
}
