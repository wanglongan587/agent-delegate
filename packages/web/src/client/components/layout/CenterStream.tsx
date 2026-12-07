import type { ReactElement } from 'react';
import { CenterEditorialStream } from '../stream/CenterEditorialStream.js';

export interface CenterStreamProps {
  readonly className?: string;
}

export function CenterStream({ className }: CenterStreamProps): ReactElement {
  return <CenterEditorialStream className={className} />;
}
