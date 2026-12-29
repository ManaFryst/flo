import {isAgentMode,type AgentMode} from '../src/modes.ts'
import type {Registered} from './registry.ts'
import {check} from './persistence.ts'

export function modeFor(value:unknown='Agent'):AgentMode {
  check(isAgentMode(value),'Unknown conversation mode.')
  return value
}

export const modeInstructions:Record<AgentMode,string>={
  Chat:'Chat mode: discuss questions and architecture. Use only read-only tools. Never change anything or execute commands. Direct development work to Agent mode. Only the user can switch modes.',
  Plan:'Plan mode: investigate and reply with a plan in chat. Never make persistent changes. Commands are offline, with a read-only snapshot and disposable /tmp. Only the user can switch modes.',
  Agent:'Agent mode: carry out the requested work within the available permissions. Only the user can switch modes.',
}

const reads=new Set(['read_file','list_directory','glob','grep','file_info'])
const commands=new Set(['exec_command','exec_status','exec_output','exec_cancel'])
export function permittedIn(mode:AgentMode,t:Registered,paired:boolean) {
  if(paired && (t.source!=='builtin'||!['native:filesystem','native:search','native:fetch'].includes(t.serverId))) return false
  if(mode==='Agent') return true
  if(t.source==='mcp') return t.readOnly===true
  switch(t.serverId) {
    case 'native:filesystem': return reads.has(t.name)
    case 'native:search': return t.name==='web_search'
    case 'native:fetch': return t.name==='web_fetch'
    case 'native:execution': return mode==='Plan' && commands.has(t.name)
    default: return false
  }
}
