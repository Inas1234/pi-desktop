import { LoaderCircle, X } from "lucide-react";
import { useEffect, useState } from "react";

import { qolDesktop } from "@/lib/qol-bridge";
import type { SessionSearchHit } from "@/lib/types";
import { errorMessage, relativeTime } from "@/lib/utils";
import { appStore } from "@/stores/app-store";

interface SessionSearchResultsProps {
  projectId: string;
  projectName: string;
  query: string;
  onClose: () => void;
}

/** Full-text matches for one project, paged by the Rust scanner's cursor. */
export function SessionSearchResults({
  projectId,
  projectName,
  query,
  onClose,
}: SessionSearchResultsProps) {
  const [hits, setHits] = useState<SessionSearchHit[]>([]);
  const [cursor, setCursor] = useState<number | null>(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function load(from: number, replace: boolean) {
    setLoading(true);
    setError(null);
    try {
      const page = await qolDesktop.searchSessions(projectId, query, from, 20);
      setHits((current) => (replace ? page.hits : [...current, ...page.hits]));
      setCursor(page.nextCursor);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setLoading(false);
    }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new query or project restarts the scan.
  useEffect(() => {
    setHits([]);
    setCursor(0);
    void load(0, true);
  }, [projectId, query]);

  return (
    <section className="message-search" aria-label="Message search results">
      <header>
        <span>
          Messages matching <strong>“{query}”</strong> in {projectName}
        </span>
        <button
          type="button"
          className="message-search-close"
          aria-label="Close message search"
          onClick={onClose}
        >
          <X size={12} aria-hidden />
        </button>
      </header>
      {error && (
        <p className="message-search-empty" data-tone="error" role="alert">
          <span aria-hidden>!</span> {error}
        </p>
      )}
      {!loading && !error && hits.length === 0 && cursor === null && (
        <p className="message-search-empty">No messages match.</p>
      )}
      {hits.map((hit) => (
        <button
          type="button"
          className="message-search-hit"
          key={hit.path}
          onClick={() => void appStore.openSession(projectId, hit.path)}
        >
          <strong>{hit.name || hit.preview || "Untitled chat"}</strong>
          <span>{hit.snippet}</span>
          <small>
            {hit.matchCount} match{hit.matchCount === 1 ? "" : "es"} · {relativeTime(hit.updatedAt)}
          </small>
        </button>
      ))}
      {loading ? (
        <div className="sidebar-loading">
          <LoaderCircle className="spin" size={12} /> Searching
        </div>
      ) : (
        cursor !== null &&
        !error && (
          <button
            type="button"
            className="session-more-results"
            onClick={() => void load(cursor, false)}
          >
            {hits.length ? "Search older chats" : "Keep searching"}
          </button>
        )
      )}
    </section>
  );
}
