// React.lazy keeps a failed import failed for good, so "Try again" after a network blip would re-render the same error. Here a
// failed import is attempted again once the user asks for it (retryFailedImports, called by an error boundary's Try again), never
// on React's own re-renders; a successful load is kept as usual.
import { lazy, type ComponentProps, type ComponentType, type LazyExoticComponent } from 'react';

let epoch = 0;

/** The user asked to try again: the next render of a failed lazy component imports it afresh. */
export function retryFailedImports(): void {
  epoch++;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function retryLazy<T extends ComponentType<any>>(load: () => Promise<{ default: T }>): ComponentType<ComponentProps<T>> {
  let failed = false;
  const attempt = () =>
    load().catch((e: unknown) => {
      failed = true;
      throw e;
    });
  let current: LazyExoticComponent<T> = lazy(attempt);
  let made = epoch;
  return function RetryLazy(props: ComponentProps<T>) {
    if (failed && made !== epoch) {
      failed = false;
      made = epoch;
      current = lazy(attempt);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const C = current as unknown as ComponentType<any>;
    return <C {...props} />;
  };
}
