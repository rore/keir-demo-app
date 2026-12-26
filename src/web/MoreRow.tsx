import type { ReactNode } from "react";
// One quiet row that says what is inside before it is opened.
export function MoreRow({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  return <details className="more-row"><summary><strong>{title}</strong><span>{hint}</span></summary>{children}</details>;
}
