export type SkillItem = {
  name: string
  description: string
  hash: string
  status: 'approved' | 'disabled' | 'pending' | 'draft' | 'invalid'
  localData: boolean
  stale?: boolean
}

export type SkillReview = SkillItem & {
  files: {path: string; text: string}[]
  previous?: {path: string; text: string}[]
}
