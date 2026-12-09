import { lazy, type ReactNode, Suspense } from "react";

type MarkdownBodyComponent = typeof import("@/components/markdown-body").MarkdownBody;

let loaded: MarkdownBodyComponent | null = null;
let pending: Promise<MarkdownBodyComponent> | null = null;

/**
 * Starts loading the Markdown renderer without rendering it. Called while a reply is still
 * streaming so the swap to parsed Markdown on completion happens in one commit, with no
 * Suspense fallback frame in between.
 */
export function preloadMarkdown(): Promise<MarkdownBodyComponent> {
  pending ??= import("@/components/markdown-body").then(
    (module) => {
      loaded = module.MarkdownBody;
      return loaded;
    },
    (error: unknown) => {
      pending = null;
      throw error;
    },
  );
  return pending;
}

const DeferredMarkdownBody = lazy(() =>
  preloadMarkdown().then((MarkdownBody) => ({ default: MarkdownBody })),
);

export function Markdown({ children, fallback }: { children: string; fallback: ReactNode }) {
  if (loaded) {
    const MarkdownBody = loaded;
    return <MarkdownBody>{children}</MarkdownBody>;
  }
  return (
    <Suspense fallback={fallback}>
      <DeferredMarkdownBody>{children}</DeferredMarkdownBody>
    </Suspense>
  );
}
