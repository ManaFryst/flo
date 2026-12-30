import type {MediaModes,MediaRef,Model} from '../src/domain.ts'
import {digest} from './measurement.ts'
import {check,type Files} from './persistence.ts'
import type {MediaStore} from './media.ts'

type Policy={auto?:Record<string,{image:boolean;video:boolean}>; manual?:Record<string,MediaModes>}
// Only discovery and explicit host settings can grant support. Run bodies
// never establish capabilities, even if the client supplies model metadata.
export class MediaPolicy {
  private files:Files
  private policies:Record<string,Policy>
  constructor(files:Files) {
    this.files=files
    this.policies=files.read('media-models',{})
  }
  private save(key:string,change:Policy) {
    const next={...this.policies,[key]:{...this.policies[key],...change}}
    this.files.save('media-models',next)
    this.policies=next
  }
  discover(url:string,models:Model[]) {
    this.save(digest(url),{auto:Object.fromEntries(models.map(m=>[digest(m.id),{image:!!m.image,video:!!m.video}]))})
  }
  configure(url:string,provider:string,modes:Record<string,MediaModes>) {
    check(typeof provider==='string' && modes && typeof modes==='object' && !Array.isArray(modes))
    const manual=Object.fromEntries(Object.entries(modes).map(([id,value])=>{
      check(value && typeof value==='object' && Object.entries(value).every(([kind,mode])=>
        ['image','video'].includes(kind) && ['auto','enabled','disabled'].includes(mode)))
      return [digest(id),value]
    }))
    this.save(digest([url,provider]),{manual})
  }
  model(url:string,provider:string,model:Model):Model {
    const key=digest(model.id)
    const auto=this.policies[digest(url)]?.auto?.[key]
    const manual=this.policies[digest([url,provider])]?.manual?.[key]
    const enabled=(kind:'image'|'video')=>manual?.[kind]==='enabled'||(manual?.[kind]!=='disabled'&&auto?.[kind]===true)
    return {...model,image:enabled('image'),video:enabled('video')}
  }
}

export function attachments(store:MediaStore,owner:string,model:Model,items:MediaRef[],current:boolean) {
  check(Array.isArray(items)&&items.length<=5,'Too many attachments.')
  const media:MediaRef[]=[],notes:string[]=[]
  let images=0,videos=0
  for(const item of items) {
    check(typeof item?.hash==='string' && /^[a-f0-9]{64}$/.test(item.hash),'Invalid attachment reference.')
    const ref=store.lookup(item.hash,owner)
    if(!ref) {
      check(!current,'Attachment unavailable. Remove it or attach it again.')
      notes.push('[Attachment unavailable]')
      continue
    }
    const video=ref.type.startsWith('video/')
    check(video?++videos<=1:++images<=4,'Limit: four images and one video per message.')
    if(video?model.video:model.image) media.push(ref)
    else {
      check(!current,`${video?'Video':'Image'} input is disabled for this model.`)
      notes.push(video?'[Video omitted]':'[Image omitted]')
    }
  }
  return {media,notes}
}
