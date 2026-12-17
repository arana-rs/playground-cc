// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { SameWidth } from '../src/components/SameWidth';
import { m } from '../src/paraglide/messages';

afterEach(cleanup);

describe('SameWidth', () => {
  it('shows the message in the current language and keeps every language hidden beside it', () => {
    const { container } = render(
      <button type="button">
        <SameWidth message={m.run} others={[m.stop]} />
      </button>,
    );
    expect(screen.getByRole('button', { name: 'Run' })).toBeDefined();
    const hidden = [...container.querySelectorAll('[aria-hidden="true"]')].map(
      (each) => each.textContent,
    );
    expect(hidden).toEqual(['Run', 'Ejecutar', 'Stop', 'Detener']);
  });
});
