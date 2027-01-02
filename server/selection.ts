import type {InputMessage,ContextSettings} from '../src/domain.ts'
import {Registry,type Registered} from './registry.ts'

const words=(text:string)=>new Set(text.toLowerCase().match(/[a-z0-9]{3,}/g)?.filter(w=>!['the','for','and','with','from','this','that','you','are','can'].includes(w)))
const group=(tool:Registered)=>tool.source==='mcp'?'mcp':tool.serverId==='native:filesystem'?
  (/^(read_file|list_directory|file_info|glob|grep)$/.test(tool.name)?'read':'edit'):
  tool.serverId==='native:execution'?'command':/^native:(fetch|search)$/.test(tool.serverId)?'web':'other'
const permitted=(tool:Registered)=>tool.enabled && !tool.error && tool.permission!=='deny'

export class Selection {
  mode:NonNullable<ContextSettings['mode']>
  private sticky=new Map<string,string>()
  private extra=new Set<string>()
  private discovery=new Registry()
  private available:()=>Registered[]
  constructor(mode:Selection['mode'],available:()=>Registered[]) {
    this.mode=mode
    this.available=available
    if(mode==='dynamic') this.discovery.attach('native:discovery','Tools',[{
      name:'discover_tools',description:'Find other permitted tools by keyword. Use activate with exact returned names to add up to six tools for the next step. No permissions change.',
      inputSchema:{type:'object',additionalProperties:false,properties:{
        query:{type:'string',maxLength:100},offset:{type:'integer',minimum:0,maximum:100000},
        activate:{type:'array',maxItems:6,items:{type:'string',maxLength:64}},
      }},
    }],async(_,args)=>{
      const tools=this.available().filter(permitted)
      const matches=tools.filter(t=>`${t.name} ${t.server} ${t.description}`.toLowerCase().includes(String(args.query??'').toLowerCase()))
      const start=Number(args.offset??0)
      for(const name of (args.activate??[]) as string[]) {
        if(this.extra.size<12 && tools.some(t=>t.name===name)) this.extra.add(name)
      }
      return {structuredContent:{matches:matches.slice(start,start+8).map(t=>({name:t.name,description:t.description.slice(0,140)})),
        total:matches.length,activated:tools.filter(t=>this.extra.has(t.name)).map(t=>t.name)}}
    },'builtin')
  }
  registry(tool:Registered,main:Registry) {return tool.serverId==='native:discovery'?this.discovery:main}
  select(history:InputMessage[],hasSkills=false) {
    const available=this.available().filter(permitted)
    const requested=history.filter(m=>m.role==='user').slice(-2).map(m=>m.content).join(' ').toLowerCase()
    const used=new Set(history.slice(-12).flatMap(m=>m.tool_calls?.map(c=>c.function.name)??[]))
    const keywords=words(requested)
    const edit=/\b(edit|write|patch|fix|create|modify|delete|move|copy|implement|refactor|rename|update)\b/.test(requested)
    const wanted:Record<string,boolean>={
      read:edit||/\b(workspace|files?|folders?|directory|project|code|read|grep|glob|list|repo|inspect)\b|\.[a-z]{1,5}\b/.test(requested),
      edit,command:/\b(run|execute|shell|cli|tests?|build|compile|terminal|command|debug|python|npm)\b/.test(requested),
      web:/\b(web|search|online|research|browse|fetch|latest|news|sources?|internet)\b|https?:/.test(requested),
    }
    const reasons:Record<string,string>={}
    const tools:Registered[]=[]
    if(this.mode!=='none') for(const t of available) {
      const category=group(t)
      const matched=['mcp','other'].includes(category) && [...words(`${t.server} ${t.originalName} ${t.description}`)].some(w=>keywords.has(w))
      const skillReason=t.serverId==='native:skills' ? (t.originalName==='load_skill'&&hasSkills?'approved skills':
        t.originalName==='draft_skill'&&/\b(skill|skills)\b/.test(requested)&&/\b(create|draft|write|make|new|change|update|edit|modify)\b/.test(requested)?'skill authoring':''):''
      const reason=this.mode==='all'?'all permitted':this.extra.has(t.name)?'activated':skillReason|| (t.serverId==='native:skills'?'':this.sticky.get(t.name)?'retained':
        used.has(t.name)?'recently used':wanted[category]?`${category} task`:matched?'keyword match':'')
      if(!reason || (matched && reason==='keyword match' && tools.length>=18)) continue
      this.sticky.set(t.name,reason)
      reasons[t.name]=reason
      tools.push(t)
    }
    const plain=/^(?:hello|hi|thanks|thank you|good (?:morning|evening)|(?:only )?(?:answer|respond|reply)|what (?:is|are)|explain|translate|summarize)\b/i.test(requested.trim())
    if(this.mode==='dynamic' && tools.length<available.length && (tools.length || !plain)) {
      tools.push(...this.discovery.available())
      reasons.discover_tools='find additional tools'
    }
    tools.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)
    return {tools,reasons,available:available.length,activated:tools.filter(t=>this.extra.has(t.name)).map(t=>t.name)}
  }
}
