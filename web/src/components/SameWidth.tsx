import type { ReactNode } from 'react';
import { type Locale, locales } from '../paraglide/runtime';

/** A catalog message without inputs, as Paraglide generates it. */
export type Message = (inputs?: Record<string, never>, options?: { locale?: Locale }) => string;

/**
 * Shows `message` in the current language, followed by `suffix`, in the width of the widest of it
 * and `others` in every language, so the layout does not move when the language or the text
 * changes. The other texts are laid out in the same cell but hidden, so they are neither seen nor
 * read.
 */
export function SameWidth({
  message,
  others = [],
  suffix,
  className,
}: {
  message: Message;
  others?: readonly Message[];
  suffix?: ReactNode;
  className?: string;
}) {
  const texts = new Set(
    [message, ...others].flatMap((each) => locales.map((locale) => each({}, { locale }))),
  );
  const cell = 'col-start-1 row-start-1 inline-flex items-center gap-1.5';
  return (
    <span className={`inline-grid ${className ?? ''}`}>
      {[...texts].map((text) => (
        <span key={text} aria-hidden="true" className={`invisible ${cell}`}>
          {text}
          {suffix}
        </span>
      ))}
      <span className={cell}>
        {message()}
        {suffix}
      </span>
    </span>
  );
}
