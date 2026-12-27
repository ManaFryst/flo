import { sample } from './motion'

export function DemoCursor({ frame }: { frame: number }) {
  let x = 962, y = 583
  let hand = false
  if (frame >= 6 && frame < 14) {
    x = sample(frame - 6,[1005,986,969,962])
    y = sample(frame - 6,[420,488,557,583])
    hand = frame >= 9
  } else if (frame >= 63 && frame < 75) {
    x = sample(frame - 63,[962,869,683,589,496,403,310,124,31])
    y = 586 + (962 - x) * .015
  } else if (frame >= 152 && frame < 163) {
    y = sample(frame - 152,[590,520,435,250,165,95,48,28])
    hand = frame >= 159
  } else return null
  return <svg aria-hidden="true" className="pointer" viewBox="0 0 14 18"
    style={{ left: `${x / 10}%`, top: `${y / 6.25}%` }}>
    <path fill="white" stroke="black" d={hand
      ? 'M4 9V2a1.2 1.2 0 0 1 2.4 0v4q2-1 2.5.5 2-.5 2.3 1 2-.3 2 2L12 16H5L1 10Q0 7 4 9Z'
      : 'M0 0V12L3 10L5 14L7 13L5 9H9Z'}/>
  </svg>
}
