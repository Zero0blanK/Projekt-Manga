import { createRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { NavSearch } from '@/components/nav/nav-search';

describe('navigation search scope', () => {
  it('uses route-driven scope placeholders, submits source searches explicitly, and omits scope labels', () => {
    const onSubmitSourceSearch = vi.fn();
    render(
      <NavSearch
        inputRef={createRef<HTMLInputElement>()}
        search="target"
        onSearchChange={vi.fn()}
        scope="sources"
        shortcutLabel="Ctrl+K"
        open={false}
        onOpenChange={vi.fn()}
        results={[]}
        onSelect={vi.fn()}
        onSubmitSourceSearch={onSubmitSourceSearch}
      />,
    );

    const input = screen.getByRole('textbox', { name: 'Search sources' });
    expect(input).toHaveAttribute('placeholder', expect.stringContaining('Search sources…'));
    expect(input).toHaveAttribute('placeholder', expect.stringContaining('Ctrl+K'));
    expect(screen.queryByRole('button', { name: /Search scope:/ })).not.toBeInTheDocument();
    expect(screen.queryByText('Sources')).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSubmitSourceSearch).toHaveBeenCalledWith('target');
  });
});
