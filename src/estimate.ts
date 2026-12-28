// Linear density heuristic shared with the draft indicator. No tokenizer I/O.
export function estimate(text:string) {
  let size=0
  for(const ch of text) {
    const cp=ch.codePointAt(0)!
    if(cp>65535) size+=2
    else if(cp>127) size+=1.15
    else if(/[a-zA-Z ]/.test(ch)) size+=.24
    else if(/[0-9]/.test(ch)) size+=.36
    else size+=.52
  }
  return Math.ceil(size)
}
