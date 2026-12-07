import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const { LibraryMoreMenu } = await import('@/components/library/library-more-menu');

describe('the library More menu', () => {
  it('leaves out what needs titles when the library is empty', async () => {
    const user = userEvent.setup();
    render(<LibraryMoreMenu library={[]} />);
    await user.click(screen.getByRole('button', { name: 'More library pages' }));
    await screen.findByRole('menuitem', { name: 'Bookmarks' });
    expect(screen.queryByRole('menuitem', { name: 'Upcoming releases' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Migrate a source' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Random title' })).toBeNull();
  });
});
