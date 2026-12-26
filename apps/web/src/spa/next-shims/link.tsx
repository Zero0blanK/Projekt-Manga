import { forwardRef, type AnchorHTMLAttributes, type MouseEvent } from 'react';
import { navigateTo, replaceTo } from './navigation';

export interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> {
  href: string | { pathname?: string; query?: Record<string, string | undefined>; hash?: string };
  replace?: boolean;
  scroll?: boolean;
  prefetch?: boolean;
}

function formatHref(href: LinkProps['href']): string {
  if (typeof href === 'string') return href;
  const pathname = href.pathname ?? '/';
  const params = new URLSearchParams();
  if (href.query) {
    for (const [k, v] of Object.entries(href.query)) {
      if (v !== undefined) params.set(k, v);
    }
  }
  const qs = params.toString();
  const hash = href.hash ? (href.hash.startsWith('#') ? href.hash : `#${href.hash}`) : '';
  return `${pathname}${qs ? `?${qs}` : ''}${hash}`;
}

const Link = forwardRef<HTMLAnchorElement, LinkProps>(function Link(
  { href, replace = false, scroll = true, prefetch: _prefetch, onClick, target, download, ...rest },
  ref,
) {
  const resolved = formatHref(href);
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      (target && target !== '_self') ||
      event.currentTarget.hasAttribute('download') ||
      new URL(event.currentTarget.href).origin !== window.location.origin
    ) {
      return;
    }
    event.preventDefault();
    if (replace) replaceTo(resolved, { scroll });
    else navigateTo(resolved, { scroll });
  };

  return (
    <a
      ref={ref}
      href={resolved}
      target={target}
      download={download}
      onClick={handleClick}
      {...rest}
    />
  );
});

export function useLinkStatus(): { pending: boolean } {
  return { pending: false };
}

export default Link;
