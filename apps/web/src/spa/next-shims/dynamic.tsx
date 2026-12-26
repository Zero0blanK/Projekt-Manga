import { lazy, Suspense, type ComponentType, type ReactNode } from 'react';

type DynamicModule<P> = ComponentType<P> | { default: ComponentType<P> };

export default function dynamic<P extends object = Record<string, unknown>>(
  loader: () => Promise<DynamicModule<P>>,
  options?: { loading?: () => ReactNode; ssr?: boolean },
): ComponentType<P> {
  const LazyComponent = lazy(async () => {
    const mod = await loader();
    if (typeof mod === 'function') return { default: mod };
    return mod;
  });
  const Fallback = options?.loading;

  return function DynamicWrapper(props: P) {
    return (
      <Suspense fallback={Fallback ? <Fallback /> : null}>
        <LazyComponent {...props} />
      </Suspense>
    );
  };
}
