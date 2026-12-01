import { ChevronRight16Regular } from '@fluentui/react-icons';
import type { ComponentProps, ReactNode } from 'react';

export function Disclosure({ label, title, children, className, ...props }: ComponentProps<'details'> & {
  label: ReactNode;
  title?: string;
}) {
  return <details className={className} {...props}>
    <summary className="disclosure-label" title={title}>
      <ChevronRight16Regular aria-hidden="true" /><span>{label}</span>
    </summary>
    {children}
  </details>;
}
