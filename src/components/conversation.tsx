import { elementScroll, useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, LoaderCircle, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { CustomMessage } from "@/components/custom-message";
import { preloadMarkdown } from "@/components/lazy-markdown";
import { MessageActions } from "@/components/message-actions";
import { MessageItem } from "@/components/message-item";
import { ToolCard } from "@/components/tool-card";
import { Button } from "@/components/ui/button";
import { lastAssistantId } from "@/lib/message-actions";
import { prefersReducedMotion } from "@/lib/motion";
import type { ProjectRecord, ProjectRuntime, TranscriptItem } from "@/lib/types";
import { appStore } from "@/stores/app-store";

/**
 * Distance from the bottom, in px, within which the transcript follows the tail and the
 * jump-to-latest control stays hidden.
 */
const PIN_THRESHOLD = 32;
/** Space above the first row (clears the floating workspace header) and below the last. */
const TRANSCRIPT_PADDING_START = 58;
const TRANSCRIPT_PADDING_END = 24;
/** Jumps longer than this many viewports snap instead of smooth-scrolling through rows. */
const SMOOTH_JUMP_VIEWPORTS = 2.5;

const SKELETON_LINES: Array<{ kind: "label" | "line" | "card"; width?: string }> = [
  { kind: "label" },
  { kind: "line", width: "46%" },
  { kind: "label" },
  { kind: "line", width: "88%" },
  { kind: "line", width: "72%" },
  { kind: "card" },
  { kind: "line", width: "64%" },
];

function sessionChangeLabel(runtime: ProjectRuntime): string {
  const pending = runtime.sessionTransitionPending;
  if (!pending) return "Opening session";
  if (runtime.isSettled) return pending.kind === "new" ? "Opening new session" : "Opening session";
  return pending.kind === "new"
    ? "New session queued — finishing the current response"
    : "Session switch queued — finishing the current response";
}

export function Conversation({
  project,
  runtime,
  showReasoning,
}: {
  project: ProjectRecord;
  runtime: ProjectRuntime;
  showReasoning: boolean;
}) {
  const sessionChanging = Boolean(runtime.sessionSwitchingTo || runtime.sessionTransitionPending);

  useEffect(() => {
    void preloadMarkdown().catch(() => undefined);
  }, []);

  if (runtime.messages.length > 0) {
    // Mounted per hydrated transcript, so every session opens pinned to its latest message
    // with fresh measurements.
    return <Transcript project={project} runtime={runtime} showReasoning={showReasoning} />;
  }

  if (sessionChanging) {
    return (
      <div className="conversation-skeleton" role="status">
        <p>
          <LoaderCircle className="spin" size={13} /> {sessionChangeLabel(runtime)}...
        </p>
        {SKELETON_LINES.map((line, index) => (
          <span
            className="skeleton-line"
            data-kind={line.kind}
            style={line.width ? { width: line.width } : undefined}
            // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder rows
            key={index}
            aria-hidden="true"
          />
        ))}
      </div>
    );
  }

  return (
    <div className="conversation-empty">
      <div className="empty-prompt">pi@{project.name}:~$</div>
      <h1>
        ready for input<span className="terminal-caret">_</span>
      </h1>
      <p>
        Connected to <strong>{project.name}</strong>. Describe a task, ask about the codebase, or
        enter a Pi command.
      </p>
      <div className="empty-hints">
        <span>
          <kbd>&gt;</kbd> review this project
        </span>
        <span>
          <kbd>&gt;</kbd> find and fix a bug
        </span>
        <span>
          <kbd>&gt;</kbd> plan a feature
        </span>
      </div>
    </div>
  );
}

function Transcript({
  project,
  runtime,
  showReasoning,
}: {
  project: ProjectRecord;
  runtime: ProjectRuntime;
  showReasoning: boolean;
}) {
  const parentRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const lastScrollTop = useRef(0);
  const pinnedRef = useRef(true);
  const jumping = useRef(false);
  const lastTotalSize = useRef(0);
  const [pinned, setPinnedState] = useState(true);
  const messages = runtime.messages;
  const sessionChanging = Boolean(runtime.sessionSwitchingTo || runtime.sessionTransitionPending);
  const latestAssistantId = useMemo(() => lastAssistantId(messages), [messages]);
  const idle = runtime.isSettled && !runtime.isStreaming && !sessionChanging;

  // Keyed by transcript id (not index) so measured heights survive older pages being
  // prepended. The callback stays referentially stable: the virtualizer recomputes every
  // measurement whenever its identity changes.
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const getItemKey = useCallback((index: number) => messagesRef.current[index]?.id ?? index, []);

  // The virtualizer owns scroll anchoring, and every correction it makes is an instant
  // scroll write, never an animation:
  // - `anchorTo: "end"` holds the reading position, by row id, when an older page is
  //   prepended, and follows rows that resize at the tail.
  // - `directDomUpdates` writes row offsets and the container height in the same task as
  //   that scroll write, so a correction never paints out of step with its rows and a
  //   growing row does not re-render the transcript. "position" mode avoids promoting
  //   every row to its own compositor layer.
  // - `initialOffset` renders the tail first instead of the head of the session.
  const virtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement: () => parentRef.current,
    getItemKey,
    estimateSize: (index) => (messages[index]?.type === "tool" ? 46 : 96),
    overscan: 8,
    paddingStart: TRANSCRIPT_PADDING_START,
    paddingEnd: TRANSCRIPT_PADDING_END,
    initialOffset: Number.MAX_SAFE_INTEGER,
    anchorTo: "end",
    scrollEndThreshold: PIN_THRESHOLD,
    directDomUpdates: true,
    directDomUpdatesMode: "position",
    scrollToFn: (offset, options, instance) => {
      // Grow the container before scrolling: the virtualizer corrects the offset ahead of
      // writing the new height, and the browser would clamp the scroll to the old extent.
      const content = contentRef.current;
      if (content) content.style.height = `${instance.getTotalSize()}px`;
      elementScroll(offset, options, instance);
    },
    onChange: (instance) => {
      // Rows also resize outside a React commit (a window resize re-wrapping text, late
      // measurement, an expanding tool card). The virtualizer judges "at the end" from a
      // scroll offset that can be a frame stale, so the pin is re-asserted here, after it
      // has written the new container height.
      const total = instance.getTotalSize();
      if (total === lastTotalSize.current) return;
      lastTotalSize.current = total;
      const scroller = parentRef.current;
      if (scroller && pinnedRef.current && !jumping.current) {
        scroller.scrollTop = scroller.scrollHeight;
      }
    },
  });
  const setContent = useCallback(
    (node: HTMLDivElement | null) => {
      contentRef.current = node;
      virtualizer.containerRef(node);
    },
    [virtualizer],
  );

  // Rows appended to a live transcript enter once. The hydrated session, prepended history
  // and rows the virtualizer remounts while scrolling must not animate.
  const entering = useRef(new Set<string>());
  const processed = useRef<TranscriptItem[] | null>(null);
  if (processed.current !== messages) {
    const previous = processed.current;
    processed.current = messages;
    const appended =
      previous !== null &&
      previous.length > 0 &&
      messages.length > previous.length &&
      messages[0].id === previous[0].id &&
      messages[previous.length - 1].id === previous[previous.length - 1].id;
    if (appended) {
      for (let index = previous.length; index < messages.length; index += 1) {
        entering.current.add(messages[index].id);
      }
    } else if (previous !== null && messages[0]?.id !== previous[0]?.id) {
      entering.current.clear();
    }
  }

  function setPinned(value: boolean) {
    pinnedRef.current = value;
    setPinnedState(value);
  }

  // While pinned, land exactly on the tail after every transcript commit (new rows,
  // streamed text). Declared after the virtualizer so its layout work has already run.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run for each new transcript snapshot
  useLayoutEffect(() => {
    const scroller = parentRef.current;
    if (scroller && pinnedRef.current && !jumping.current) {
      scroller.scrollTop = scroller.scrollHeight;
    }
  }, [messages]);

  // The viewport itself resizing (a growing composer, a resized window) is not a
  // transcript change, so nothing above re-anchors it.
  useEffect(() => {
    const scroller = parentRef.current;
    if (!scroller || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (pinnedRef.current && !jumping.current) scroller.scrollTop = scroller.scrollHeight;
    });
    observer.observe(scroller);
    return () => observer.disconnect();
  }, []);

  function trackScroll() {
    const element = parentRef.current;
    if (!element) return;
    const top = element.scrollTop;
    const distance = element.scrollHeight - top - element.clientHeight;
    const movedUp = top < lastScrollTop.current - 1;
    lastScrollTop.current = top;
    // Any upward move off the tail releases the pin at once, so a slow scroll is never
    // pulled back; rows growing underneath (distance rises, offset does not fall) keep it.
    if (movedUp && distance > 1) {
      jumping.current = false;
      setPinned(false);
    } else if (distance <= PIN_THRESHOLD && !jumping.current) {
      setPinned(true);
    }
    if (top < 80 && runtime.hasOlder && !runtime.historyLoading) {
      void appStore.loadOlder(project.id);
    }
  }

  function jumpToLatest() {
    const element = parentRef.current;
    if (!element) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    const land = () => {
      if (!jumping.current) return;
      jumping.current = false;
      setPinned(true);
      element.scrollTop = element.scrollHeight;
    };
    jumping.current = true;
    // Smooth only for short hops over a quiet transcript; never while tokens stream.
    const smooth =
      !runtime.isStreaming &&
      distance > 1 &&
      distance <= element.clientHeight * SMOOTH_JUMP_VIEWPORTS &&
      "onscrollend" in window &&
      typeof element.scrollTo === "function" &&
      !prefersReducedMotion();
    if (!smooth) {
      land();
      return;
    }
    setPinnedState(true);
    element.addEventListener("scrollend", land, { once: true });
    element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
  }

  return (
    <div className="conversation-region">
      <div
        ref={parentRef}
        className="conversation-scroll"
        aria-busy={sessionChanging}
        onScroll={trackScroll}
      >
        <div ref={setContent} className="conversation-virtual">
          {virtualizer.getVirtualItems().map((row) => {
            const item = messages[row.index];
            return (
              <div
                ref={virtualizer.measureElement}
                data-index={row.index}
                data-enter={entering.current.has(item.id) || undefined}
                data-tight={
                  (item.type === "tool" && messages[row.index + 1]?.type === "tool") || undefined
                }
                className="conversation-row"
                key={row.key}
                onAnimationEnd={(event) => {
                  if (event.animationName === "row-enter") entering.current.delete(item.id);
                }}
              >
                {item.type === "message" && (
                  <>
                    <MessageItem message={item} showReasoning={showReasoning} />
                    <MessageActions
                      projectId={project.id}
                      message={item}
                      isLastAssistant={item.id === latestAssistantId}
                      idle={idle}
                    />
                  </>
                )}
                {item.type === "tool" && <ToolCard tool={item} />}
                {item.type === "custom" && <CustomMessage message={item} />}
                {item.type === "notice" && <div className={`notice ${item.tone}`}>{item.text}</div>}
              </div>
            );
          })}
        </div>
      </div>
      {runtime.warning && (
        <div className="protocol-warning">
          {runtime.warning}
          <Button variant="ghost" size="sm" onClick={() => window.location.reload()}>
            <RotateCcw size={13} /> Resync
          </Button>
        </div>
      )}
      {(sessionChanging || runtime.historyLoading) && (
        <div className="history-loading" role="status">
          <LoaderCircle className="spin" size={13} />{" "}
          {sessionChanging ? sessionChangeLabel(runtime) : "Loading earlier messages"}
        </div>
      )}
      {!pinned && (
        <Button
          className="jump-latest"
          size="icon"
          aria-label="Jump to latest"
          onClick={jumpToLatest}
        >
          <ArrowDown size={14} />
        </Button>
      )}
    </div>
  );
}
