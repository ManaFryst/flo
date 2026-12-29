import { memo, useEffect, useRef, useState } from 'react'
import type { Decision, Execution, Run, Trace } from './agentTypes'
import { Copy } from './Copy'
import './execution.css'
import {ContextDetails} from './Context'

type Decide = (approval: string, decision: Decision) => Promise<void>

const traceStatus: Record<Trace['status'], string> = {
  awaiting_approval: 'Awaiting approval',
  running: 'Running',
  completed: 'Completed',
  denied: 'Denied',
  failed: 'Failed',
  timed_out: 'Timed out',
  cancelled: 'Cancelled',
}

const runStatus: Record<Run['state'], string> = {
  generating: 'Generating',
  awaiting_approval: 'Awaiting approval',
  executing_tools: 'Running tools',
  completed: 'Completed',
  cancelled: 'Cancelled',
  failed: 'Failed',
  limit_reached: 'Limit reached',
  interrupted: 'Interrupted',
}

const decisions = [
  ['deny', 'Deny'],
  ['once', 'Allow once'],
  ['always', 'Always allow'],
] as const

function plain(value: unknown) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

function Approval({ id, decide, onceOnly }: { id: string; decide: Decide; onceOnly?: boolean }) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const submitted = useRef(false)

  async function submit(decision: Decision) {
    if (submitted.current) return
    submitted.current = true
    setPending(true)
    try {
      await decide(id, decision)
    } catch (error) {
      setError(error instanceof Error ? error.message : 'This approval is no longer available.')
    }
  }

  return error ? <div className="execution-error" role="alert">{error}</div> :
    <div className="actions" aria-busy={pending}>
      {decisions.filter(([decision]) => !onceOnly || decision !== 'always')
        .map(([decision, label]) => <button type="button" key={decision} disabled={pending}
          onClick={() => void submit(decision)}>{label}</button>)}
    </div>
}

function ExecutionOutput({ execution }: { execution: Execution }) {
  const { profile, state, stdout, stderr, exitCode, truncated, duration } = execution
  const outcome = state === 'completed' && exitCode
    ? exitCode === 127 && /: command not found\s*$/.test(stderr) ? 'command not found' : 'nonzero exit'
    : state.replaceAll('_', ' ')
  return <details className="execution-output">
    <summary>Execution output · {profile} · {outcome}{typeof exitCode === 'number' && ` · Exit code ${exitCode}`}</summary>
    {(duration !== undefined || truncated) && <div>
      {[duration !== undefined && `${duration} ms`, truncated && 'Output truncated'].filter(Boolean).join(' · ')}
    </div>}
    {'detail' in execution && typeof execution.detail === 'string' && <div>{execution.detail}</div>}
    {stdout && <><div>stdout</div><pre>{stdout}</pre></>}
    {stderr && <><div>stderr</div><pre>{stderr}</pre></>}
    {!stdout && !stderr && <div>{state === 'running' ? 'No output yet.' : 'No output.'}</div>}
  </details>
}

export const ToolTrace = memo(function ToolTrace({ trace, decide }: { trace: Trace; decide?: Decide }) {
  const { name, server, status, approval, duration, result, truncated, policy, execution, onceOnly } = trace
  const actionable = status === 'awaiting_approval' && approval && decide
  const argumentsText = plain(trace.arguments)
  const error = status === 'failed' || status === 'timed_out'
  return <div className="execution-trace">
    <div className="execution-tool">{server} · {name}</div>
    <div className={error ? 'execution-error' : undefined}>
      {traceStatus[status]}{duration !== undefined && ` · ${duration} ms`}{truncated && ' · Result truncated'}
    </div>
    {actionable ? <>
      <div>Permission required · Arguments</div>
      {policy && <div className="execution-policy">Policy: {policy}</div>}
      <Copy text={argumentsText} label="Copy arguments"/>
      <pre>{argumentsText}</pre>
      <Approval key={approval} id={approval} decide={decide} onceOnly={onceOnly}/>
    </> : argumentsText !== undefined && <details>
      <summary>Arguments</summary>
      <Copy text={argumentsText} label="Copy arguments"/>
      <pre>{argumentsText}</pre>
    </details>}
    {!actionable && policy && <details>
      <summary>Policy</summary>
      <div className="execution-policy">{policy}</div>
    </details>}
    {execution && <ExecutionOutput key={execution.id} execution={execution}/>}
    {result !== undefined && <details>
      <summary>{error ? 'Error details' : 'Result'}</summary>
      <div className="actions"><Copy text={result} label="Copy result"/></div>
      <pre>{result}</pre>
    </details>}
  </div>
})

export function RunInspector({ run, close, compact }: { run: Run; close: () => void; compact?:()=>void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const { inspector, usage } = run
  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])

  return <dialog className="run-inspector" ref={dialog} aria-label="Run inspector"
    onKeyDown={event => event.stopPropagation()} onCancel={event => { event.preventDefault(); close() }}>
    <div className="tools run-inspector-heading">
      <strong>Run inspector</strong>
      <button type="button" onClick={close}>Close ×</button>
    </div>
    <div className="run-inspector-body">
      <p>Conversation mode · {run.agentMode??'Agent'}</p>
      {run.context && <ContextDetails view={run.context} compact={compact}/>}
      <dl>
        <dt>Status</dt><dd>{runStatus[run.state]}</dd>
        <dt>Provider</dt><dd>{run.provider}</dd>
        <dt>Model</dt><dd>{run.model}</dd>
        <dt>Model iterations</dt><dd>{run.iterations}</dd>
        <dt>Tools executed</dt><dd>{run.executed}</dd>
        {inspector && <>
          <dt>Runtime</dt><dd>{inspector.runtime}</dd>
          <dt>Prompt</dt><dd>{inspector.prompt}</dd>
          <dt>Tools in request</dt><dd>{inspector.tools}</dd>
          <dt>Messages in request</dt><dd>{inspector.messages}</dd>
        </>}
      </dl>
      {!run.context && <><h3>Token usage · latest iteration</h3>
      {usage && (usage.input !== undefined || usage.output !== undefined || usage.reasoning !== undefined) ?
        <dl>
          {usage.input !== undefined && <><dt>Input</dt><dd>{usage.input}</dd></>}
          {usage.output !== undefined && <><dt>Output</dt><dd>{usage.output}</dd></>}
          {usage.reasoning !== undefined && <><dt>Reasoning</dt><dd>{usage.reasoning}</dd></>}
        </dl> : <p>No usage reported.</p>}</>}
      {inspector && <details>
        <summary>Provider request (redacted)</summary>
        <pre>{plain(inspector.request)}</pre>
      </details>}
    </div>
  </dialog>
}
