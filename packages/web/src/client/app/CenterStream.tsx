import type { ReactElement } from 'react';
import { CenterEditorialStream } from '../components/stream/CenterEditorialStream.js';

export function CenterStream({ className }: { readonly className?: string }): ReactElement {
  return <CenterEditorialStream className={className} />;
}
