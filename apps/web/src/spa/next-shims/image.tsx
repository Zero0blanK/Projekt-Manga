import { forwardRef, type ImgHTMLAttributes } from 'react';
import { cn } from '@/lib/utils';

export interface ImageProps extends Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> {
  src: string | { src: string };
  alt: string;
  fill?: boolean;
  priority?: boolean;
  quality?: number;
  unoptimized?: boolean;
  placeholder?: string;
  blurDataURL?: string;
}

const Image = forwardRef<HTMLImageElement, ImageProps>(function Image(
  {
    src,
    alt,
    fill,
    priority,
    quality: _quality,
    unoptimized: _unoptimized,
    placeholder: _placeholder,
    blurDataURL: _blurDataURL,
    className,
    style,
    ...rest
  },
  ref,
) {
  const resolvedSrc = typeof src === 'string' ? src : src.src;
  return (
    <img
      ref={ref}
      src={resolvedSrc}
      alt={alt}
      loading={priority ? 'eager' : rest.loading}
      decoding="async"
      className={cn(fill && 'absolute inset-0 h-full w-full object-cover', className)}
      style={style}
      {...rest}
    />
  );
});

export default Image;
