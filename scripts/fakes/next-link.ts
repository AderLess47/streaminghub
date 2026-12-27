/** Minimaler `next/link`-Ersatz für serverseitige Render-Tests. */
import { createElement, type ReactNode } from "react";

export default function Link(props: {
  href: string;
  children?: ReactNode;
  [key: string]: unknown;
}) {
  const { href, children, ...rest } = props;
  return createElement("a", { href, ...rest }, children);
}
