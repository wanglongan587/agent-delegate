import type { ReactElement } from 'react';
import { CenterEditorialStream } from '../features/thread-stream/index.js';

export function CenterStream({ className }: { readonly className?: string }): ReactElement {
  return <CenterEditorialStream className={className} />;
}
