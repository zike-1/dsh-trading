import { useId, useState } from 'react'
import ui from './zt-ui.module.css'

export function ReportHint({ label, text }: { label: string; text: string }) {
  const id = useId()
  const [dismissed, setDismissed] = useState(false)
  return (
    <span className={ui.hint} onPointerLeave={() => setDismissed(false)}>
      <button type="button" className={ui.hintButton} aria-label={label} aria-describedby={id}
        onBlur={() => setDismissed(false)} onClick={() => setDismissed(false)}
        onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setDismissed(true) } }}>ⓘ</button>
      <span id={id} role="tooltip" className={ui.hintBubble} data-dismissed={dismissed}>{text}</span>
    </span>
  )
}
