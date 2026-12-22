import { Icon } from "../ui/Icon";
import { useAiOverview, useTicketAiState } from "./request";
import { SimilarTickets } from "./Similar";

export function AiRailLock({ ticketKey }: { ticketKey: string }) {
  const { overview } = useAiOverview();
  const { state, setOverride, busy } = useTicketAiState(ticketKey);
  if (!overview || !state || !state.matchedWord) return null;

  if (state.allowed && state.overridden) {
    return (
      <section className="ai-rail-lock" aria-label="AI for this ticket">
        <p className="lock">
          <Icon name="check" />
          <span>AI is on for this ticket.</span>
        </p>
        <button
          type="button"
          className="linkbtn"
          disabled={busy}
          onClick={() => void setOverride(false)}
        >
          Turn off for this ticket
        </button>
      </section>
    );
  }

  if (!state.allowed) {
    return (
      <section className="ai-rail-lock" aria-label="AI for this ticket">
        <p className="lock">
          <Icon name="lock" />
          <span>{state.reason ?? "AI is off for this ticket."}</span>
        </p>
        <button
          type="button"
          className="btn sm"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void setOverride(true)}
        >
          Turn on for this ticket
        </button>
      </section>
    );
  }
  return null;
}

export function AiRailSimilar({
  ticketKey,
  updated,
  messageCount,
  onOpenTicket,
}: {
  ticketKey: string;
  updated: number;
  messageCount: number;
  onOpenTicket?: (key: string) => void;
}) {
  return (
    <SimilarTickets
      ticketKey={ticketKey}
      updated={updated}
      messageCount={messageCount}
      onOpenTicket={onOpenTicket}
    />
  );
}
