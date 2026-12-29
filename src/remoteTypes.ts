export type RemoteView = {
  allowedModes:import('./modes').AgentMode[]
  revision:string
  version:string
  status:string
  connected:boolean
  enabled:boolean
  port:number
  url?:string
  code?:string
  peers:{
    id:string; name:string; dns:string; os:string; ips:string[]
    online:boolean; approved:boolean; last?:string; sessions:number
  }[]
  shared:{id:string; name:string}[]
}
