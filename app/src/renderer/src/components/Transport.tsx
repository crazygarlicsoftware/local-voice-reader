import { useState } from 'react'
import type { Player } from '../hooks/usePlayer'

const RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]

export function Transport({
  player,
  chunkCount,
  disabled,
  onReset
}: {
  player: Player
  chunkCount: number
  disabled: boolean
  onReset: () => void
}): React.JSX.Element {
  // While dragging, show the pointer's position immediately but only call
  // seekTo (which triggers a synth fetch) once on release — calling it on
  // every pointer move would fire a request per chunk crossed while dragging.
  const [dragFrac, setDragFrac] = useState<number | null>(null)

  const fracFromEvent = (e: { clientX: number }, rect: DOMRect): number => {
    const raw = (e.clientX - rect.left) / rect.width
    return Math.max(0, Math.min(1, raw))
  }

  const onTrackPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (disabled || !chunkCount) return
    e.currentTarget.setPointerCapture(e.pointerId)
    setDragFrac(fracFromEvent(e, e.currentTarget.getBoundingClientRect()))
  }

  const onTrackPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (dragFrac === null) return
    setDragFrac(fracFromEvent(e, e.currentTarget.getBoundingClientRect()))
  }

  const onTrackPointerUp = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (dragFrac === null) return
    e.currentTarget.releasePointerCapture(e.pointerId)
    player.seekTo(Math.floor(dragFrac * chunkCount))
    setDragFrac(null)
  }

  const displayProgress = dragFrac ?? player.progress

  return (
    <footer className="transport">
      <div
        className={`progress-track ${dragFrac !== null ? 'dragging' : ''}`}
        onPointerDown={onTrackPointerDown}
        onPointerMove={onTrackPointerMove}
        onPointerUp={onTrackPointerUp}
        onPointerCancel={() => setDragFrac(null)}
        title="Click or drag to seek"
      >
        <div className="progress-fill" style={{ width: `${displayProgress * 100}%` }} />
      </div>
      <div className="transport-row">
        <div className="transport-left">
          <button className="skip" onClick={player.prev} disabled={disabled} title="Previous (←)">
            ⏮
          </button>
          <button
            className="play"
            onClick={player.toggle}
            disabled={disabled}
            title="Play/Pause (space)"
          >
            {player.buffering ? '…' : player.playing ? '⏸' : '▶'}
          </button>
          <button className="skip" onClick={player.next} disabled={disabled} title="Next (→)">
            ⏭
          </button>
          <span className="chunk-counter">
            {player.index + 1} / {chunkCount}
            {player.buffering && <em> generating…</em>}
          </span>
          <button className="skip" onClick={onReset} title="Clear this document and start over">
            ✕
          </button>
        </div>
        <div className="transport-right">
          <label>
            speed
            <select value={player.rate} onChange={(e) => player.setRate(Number(e.target.value))}>
              {RATES.map((r) => (
                <option key={r} value={r}>
                  {r}×
                </option>
              ))}
            </select>
          </label>
          <label>
            vol
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={player.volume}
              onChange={(e) => player.setVolume(Number(e.target.value))}
            />
          </label>
        </div>
      </div>
      {player.error && <div className="error-bar">{player.error}</div>}
    </footer>
  )
}
