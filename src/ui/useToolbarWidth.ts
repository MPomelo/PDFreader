import { useLayoutEffect, useRef, useState } from 'react';

export function useToolbarWidth() {
  const toolbar = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(Infinity);
  useLayoutEffect(() => {
    const element = toolbar.current!;
    const measure = () => setWidth(element.clientWidth);
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [toolbar, width] as const;
}
