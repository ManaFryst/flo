import type { ToolSpec } from './registry.ts'

const slug = {type:'string',minLength:1,maxLength:64,pattern:'^[a-z0-9]+(?:-[a-z0-9]+)*$'}

export const skillTools: ToolSpec[] = [
  {name:'load_skill',description:'Load an approved skill. Path defaults to SKILL.md; references are relative text file paths. Use the returned nextOffset as offset to page through long content.',
    inputSchema:{type:'object',additionalProperties:false,required:['name'],properties:{
      name:slug,path:{type:'string',minLength:1,maxLength:512},offset:{type:'integer',minimum:0},
    }}},
  {name:'draft_skill',description:'Create or fully replace an inactive skill draft for local review, including all instructions and references. This never approves or activates it.',
    inputSchema:{type:'object',additionalProperties:false,required:['name','description','instructions'],properties:{
      name:slug,description:{type:'string',minLength:1,maxLength:512},instructions:{type:'string',minLength:1},
      references:{type:'array',items:{type:'object',additionalProperties:false,required:['path','text'],
        properties:{path:{type:'string',minLength:1,maxLength:512},text:{type:'string'}}}},
    }}},
]

export function skillPage(item:{name:string;path:string;text:string;hash:string;localData:boolean}, offset:number, bytes:number) {
  const {name,path,text}=item
  const split=(index:number)=>index>0 && index<text.length &&
    text.charCodeAt(index-1)>=0xd800 && text.charCodeAt(index-1)<=0xdbff &&
    text.charCodeAt(index)>=0xdc00 && text.charCodeAt(index)<=0xdfff
  if (!Number.isSafeInteger(offset) || offset<0 || offset>text.length || split(offset)) throw new Error('Invalid skill offset.')
  let low=0, high=text.length-offset
  const result=(length:number)=>({name,path,text:text.slice(offset,offset+length),offset,
    nextOffset:offset+length<text.length?offset+length:null})
  // Include the normalizer's envelope and reserve room for escaping and redaction.
  const fits=(length:number)=>Buffer.byteLength(JSON.stringify({isError:false,structuredContent:result(length)})) <= bytes-256
  while(low<high) {
    const mid=Math.ceil((low+high)/2)
    if(fits(mid)) low=mid
    else high=mid-1
  }
  if(split(offset+low)) low--
  if(offset<text.length && low===0) throw new Error('Skill result limit is too small.')
  return result(low)
}
