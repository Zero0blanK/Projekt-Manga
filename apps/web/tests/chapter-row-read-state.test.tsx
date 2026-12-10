import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ChapterRowText } from '@/components/manga-detail/chapter-row-text';

describe('chapter row progress', () => {
  it('shows how far into a started chapter the reader got', () => {
    const { container } = render(
      <ChapterRowText
        number={5}
        title="Chapter 5"
        read={false}
        progress={{ page: 7, total: 20 }}
      />,
    );
    expect(screen.getByText('Page 7 of 20')).toBeInTheDocument();
    const arc = container.querySelectorAll('circle')[1];
    const [filled, whole] = arc.getAttribute('stroke-dasharray')!.split(' ').map(Number);
    expect(filled / whole).toBeCloseTo(0.35);
  });

  it('falls back to the page alone when the page count is unknown', () => {
    render(
      <ChapterRowText number={6} title="Chapter 6" read={false} progress={{ page: 4, total: 0 }} />,
    );
    expect(screen.getByText('Page 4')).toBeInTheDocument();
  });
});
