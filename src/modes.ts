export const agentModes = ['Chat','Plan','Agent'] as const
export type AgentMode = typeof agentModes[number]
export function isAgentMode(value:unknown):value is AgentMode {
  return agentModes.some(mode=>mode===value)
}
