// The divider between panes: drag it, or focus it and use the arrow keys
// (design/frontend-screens.md#desktop, design/memory-view.md#the-window).
import type { RefObject } from 'react';
import { m } from '../paraglide/messages';

/** The editor's share of the width, in percent: where it starts and how far it goes. */
export const EDITOR_START = 60;
export const EDITOR_MIN = 20;
export const EDITOR_MAX = 80;
/** How far one arrow key press moves the divider, in percent. */
export const DIVIDER_STEP = 5;

const clamp = (percent: number, min: number, max: number) => Math.min(max, Math.max(min, percent));

export function Divider({
  percent,
  onChange,
  area,
  orientation = 'vertical',
  min = EDITOR_MIN,
  max = EDITOR_MAX,
  label,
}: {
  /** The first pane's share of the container, in percent. */
  percent: number;
  onChange: (percent: number) => void;
  /** The element the two panes share, whose width or height the percent is of. */
  area: RefObject<HTMLElement | null>;
  orientation?: 'vertical' | 'horizontal';
  min?: number;
  max?: number;
  label?: string;
}) {
  const horizontal = orientation === 'horizontal';
  const moveTo = (clientX: number, clientY: number) => {
    const rect = area.current?.getBoundingClientRect();
    if (rect === undefined) return;
    if (horizontal) {
      if (rect.height === 0) return;
      onChange(clamp(((clientY - rect.top) / rect.height) * 100, min, max));
      return;
    }
    if (rect.width === 0) return;
    onChange(clamp(((clientX - rect.left) / rect.width) * 100, min, max));
  };
  return (
    // biome-ignore lint/a11y/useSemanticElements: a focusable separator with a value is the ARIA pattern for a resizer; <hr> cannot be one.
    <div
      role="separator"
      aria-orientation={orientation}
      aria-label={label ?? m.divider_label()}
      aria-valuenow={Math.round(percent)}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      className={
        horizontal
          ? 'h-1.5 w-full shrink-0 cursor-row-resize touch-none bg-border outline-none hover:bg-ring focus-visible:bg-ring'
          : 'w-1.5 shrink-0 cursor-col-resize touch-none bg-border outline-none hover:bg-ring focus-visible:bg-ring'
      }
      onPointerDown={(event) => {
        // Only the main button drags; the others keep their own meaning.
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          moveTo(event.clientX, event.clientY);
        }
      }}
      onKeyDown={(event) => {
        const keys: Record<string, number> = horizontal
          ? {
              ArrowUp: percent - DIVIDER_STEP,
              ArrowDown: percent + DIVIDER_STEP,
              Home: min,
              End: max,
            }
          : {
              ArrowLeft: percent - DIVIDER_STEP,
              ArrowRight: percent + DIVIDER_STEP,
              Home: min,
              End: max,
            };
        const next = keys[event.key];
        if (next === undefined) return;
        event.preventDefault();
        onChange(clamp(next, min, max));
      }}
    />
  );
}
