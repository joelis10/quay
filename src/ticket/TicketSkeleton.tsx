import { forwardRef, type CSSProperties } from "react";
import "../styles/skeleton.css";

/**
 * Outline placeholders for a ticket that isn't cached yet, laid out like the
 * real page so nothing jumps when it arrives. `--i` staggers the soft pulse
 * from top to bottom. `still` stops the pulse (for example after an error).
 */

function O({
  i,
  w,
  h,
  className,
}: {
  i: number;
  w?: number | string;
  h?: number;
  className?: string;
}) {
  return (
    <span
      className={"tk-o" + (className ? ` ${className}` : "")}
      style={{ "--i": i, width: w, height: h } as CSSProperties}
    />
  );
}

/** Title placeholder for the header's first row. */
export function TicketTitleSkeleton() {
  return (
    <span className="tk-skel skel-show tk-title-skel" aria-hidden="true">
      <O i={0} w="min(420px, 60%)" h={14} />
    </span>
  );
}

/** Status, priority, assignee, type and quick actions in the header's second row. */
export function TicketFieldsSkeleton() {
  return (
    <span className="tk-skel skel-show tk-fields-skel" aria-hidden="true">
      {[108, 116, 150, 122, 132].map((w, i) => (
        <O key={i} i={i + 1} w={w} h={28} className="pill" />
      ))}
    </span>
  );
}

const MESSAGE_LINES = [
  [86, 64],
  [72, 90, 48],
  [58, 76],
];

function MessageOutlines({ from }: { from: number }) {
  return (
    <>
      {MESSAGE_LINES.map((lines, m) => (
        <div
          key={m}
          className="tk-o box tk-msg-skel"
          style={{ "--i": from + m * 2 } as CSSProperties}
        >
          <div className="tk-msg-skel-h">
            <O i={from + m * 2} w={24} h={24} className="round" />
            <O i={from + m * 2} w={128} h={12} />
            <span className="spacer" />
            <O i={from + m * 2} w={64} h={10} />
          </div>
          <div className="tk-msg-skel-b">
            {lines.map((w, l) => (
              <O key={l} i={from + 1 + m * 2} w={`${w}%`} h={12} />
            ))}
          </div>
        </div>
      ))}
    </>
  );
}

/**
 * Message outlines for a ticket shown from the cache before its first full
 * fetch, when its comments haven't arrived yet.
 */
export const TicketMessagesSkeleton = forwardRef<HTMLDivElement>(
  function TicketMessagesSkeleton(_props, ref) {
    return (
      <div
        ref={ref}
        className="msgs tk-msgs-skel tk-skel skel-show"
        aria-busy="true"
        aria-label="Loading comments"
        role="status"
      >
        <MessageOutlines from={0} />
      </div>
    );
  },
);

export function TicketBodySkeleton({ still }: { still?: boolean }) {
  return (
    <div
      className={"tk-body docked tk-skel skel-show" + (still ? " still" : "")}
      aria-busy={still ? undefined : true}
      aria-label="Loading ticket"
      role="status"
    >
      <div className="flow">
        <div className="tk-o box tk-desc-skel" style={{ "--i": 2 } as CSSProperties}>
          <O i={2} w={84} h={10} />
          <O i={3} w="92%" h={12} />
          <O i={3} w="78%" h={12} />
          <O i={4} w="64%" h={12} />
        </div>
        <div className="tk-act-skel">
          <O i={5} w={62} h={14} />
          <span className="spacer" />
          <O i={5} w={196} h={28} className="pill" />
          <O i={5} w={82} h={28} className="pill" />
        </div>
        <MessageOutlines from={6} />
        {/* Docked at the bottom like the real composer. */}
        <div className="composer-dock">
          <div className="tk-o box tk-composer-skel" style={{ "--i": 12 } as CSSProperties} />
        </div>
      </div>
      <aside className="rail tk-rail-skel">
        <section>
          <O i={2} w={56} h={14} />
          <div className="tk-dl-skel">
            {[70, 52, 46, 46, 60, 40, 64].map((w, r) => (
              <span className="tk-dl-skel-row" key={r}>
                <O i={3 + r} w={64} h={10} />
                <O i={3 + r} w={`${w}%`} h={12} />
              </span>
            ))}
          </div>
        </section>
        <section>
          <O i={10} w={110} h={14} />
          <div className="tk-o box tk-tempo-skel" style={{ "--i": 11 } as CSSProperties} />
        </section>
      </aside>
    </div>
  );
}
